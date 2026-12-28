// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Mode, PathLike } from 'node:fs';
import type { FileTime } from '../node/types.js';
import type { V_Context } from '../internal/contexts.js';
import type { MkdirOptions, OpenOptions, ReaddirOptions, ResolvedPath } from './shared.js';

import { rethrow, setUVMessage, UV, type Exception, type ExceptionExtra } from 'kerium';
import { decodeUTF8 } from 'utilium';
import * as constants from '../constants.js';
import { applyUmask, contextOf } from '../internal/contexts.js';
import { assertRemovable, assertSearchable, assertWritable, hasAccess, isDirectory, isSymbolicLink, type InodeLike } from '../internal/inode.js';
import { basename, dirname, join, parse, resolve as resolvePath } from '../path.js';
import { absolute, hasParentReference, normalizeMode, normalizePath, normalizeTime } from '../utils.js';
import { checkAccess, resolveFullWalk } from './config.js';
import { type Dirent, ifToDt } from './dir.js';
import { Handle } from './file.js';
import * as flags from './flags.js';
import { assertEntryWritable, maxSymlinks, resolveMount, walkComponents, type Walk } from './shared.js';
import { cacheOf } from './vcache.js';
import { emitChange } from './watchers.js';

/**
 * Resolves the mount and real path for a path.
 * Additionally, any stats fetched will be returned for de-duplication
 * @internal @hidden
 */
export async function resolve($: V_Context, path: string, preserveSymlinks?: boolean, extra?: ExceptionExtra): Promise<ResolvedPath> {
	path = absolute.call($, path);
	if (hasParentReference(path)) return await resolve($, await applyParentReference($, path, extra), preserveSymlinks, extra);

	/* Try to resolve it directly. If this works,
	that means we don't need to perform any resolution for parent directories. */
	let isLink = false;
	if (!resolveFullWalk)
		try {
			const resolved = resolveMount(path, $);

			const stats = await resolved.cache.stat(resolved.path);

			if (!isSymbolicLink(stats) || preserveSymlinks) {
				return { ...resolved, fullPath: path, stats };
			}

			isLink = true;
		} catch {
			// Go the long way
		}

	const direct = isLink && (await followDirect($, dirname(path), await readlink.call($, path)));
	if (direct) return { ...resolveMount(direct.path, $), fullPath: direct.path, stats: direct.stats };

	const walk: Walk = { original: path, preserveSymlinks, extra };
	if (path == '/') return await resolveWalk($, walk, '/', await statReal($, '/'), []);

	const parent = await resolve($, dirname(path), false, extra);
	if (parent.stats) return await resolveWalk($, walk, parent.fullPath, parent.stats, [basename(path)]);

	const fullPath = join(parent.fullPath, basename(path));
	return { ...resolveMount(fullPath, $), fullPath };
}

/**
 * Applies the first `..` in a path to the real directory before it.
 */
async function applyParentReference($: V_Context, path: string, extra?: ExceptionExtra): Promise<string> {
	const parts = path.split('/');
	const index = parts.indexOf('..');
	const { fullPath, stats } = await resolve($, parts.slice(0, index).join('/') || '/', false, extra);
	const $ex = { syscall: 'stat', path, ...extra };
	if (!stats) throw UV('ENOENT', $ex);
	if (!isDirectory(stats)) throw UV('ENOTDIR', $ex);
	return [dirname(fullPath), ...parts.slice(index + 1)].join('/');
}

/**
 * Resolves each `..` in a path against the real parent, without following a symbolic link as the last component.
 * @category VFS
 * @internal @hidden
 */
export async function resolveParentReferences($: V_Context, path: string): Promise<string> {
	if (!hasParentReference(path)) return path;
	if (basename(path) == '..') return (await resolve($, path)).fullPath;
	return join((await resolve($, dirname(path))).fullPath, basename(path));
}

async function statReal($: V_Context, real: string): Promise<InodeLike> {
	const { cache, path } = resolveMount(real, $);
	return await cache.stat(path);
}

/**
 * Resolves a symbolic link's target in one lookup, when it has no `..` and no symbolic links along it.
 */
async function followDirect($: V_Context, real: string, target: string): Promise<{ path: string; stats: InodeLike } | undefined> {
	if (target.split('/').includes('..')) return;
	const path = resolvePath.call($, real, target);
	const stats = await statReal($, path).catch(() => undefined);
	if (stats && !isSymbolicLink(stats)) return { path, stats };
}

/**
 * Resolves the `pending` components, last first, from the real directory `real`.
 * Symbolic links are followed before the components after them, so `..` always applies to a real parent.
 */
async function resolveWalk($: V_Context, walk: Walk, real: string, stats: InodeLike, pending: string[]): Promise<ResolvedPath> {
	const { preserveSymlinks, extra } = walk;
	const $ex = { syscall: 'stat', path: walk.original, ...extra };
	let links = 0;

	while (pending.length) {
		const name = pending.pop()!;
		if (!isDirectory(stats)) throw UV('ENOTDIR', $ex);
		if (name == '.') continue;

		if (name == '..') {
			real = dirname(real);
			stats = await statReal($, real);
			continue;
		}

		assertSearchable($, stats, $ex);

		const next = join(real, name);
		const resolved = resolveMount(next, $);
		const nextStats = await resolved.cache.stat(resolved.path).catch((e: Exception) => {
			if (e.code == 'ENOENT') return;
			throw setUVMessage(Object.assign(e, { syscall: 'stat', path: next, ...extra }));
		});

		if (!nextStats) {
			if (pending.includes('..')) throw UV('ENOENT', $ex);
			const fullPath = join(next, ...pending.reverse());
			return { ...resolveMount(fullPath, $), fullPath };
		}

		if (!isSymbolicLink(nextStats) || (preserveSymlinks && !pending.length)) {
			real = next;
			stats = nextStats;
			continue;
		}

		if (++links > maxSymlinks) throw UV('ELOOP', $ex);
		const target = await readlink.call($, next);
		const direct = await followDirect($, real, target);
		if (direct) {
			real = direct.path;
			stats = direct.stats;
			continue;
		}

		pending.push(...walkComponents(target));
		if (!target.startsWith('/')) continue;
		real = '/';
		stats = await statReal($, real);
	}

	return { ...resolveMount(real, $), fullPath: real, stats };
}

/**
 * Opens a file. This helper handles the complexity of file flags.
 * @internal
 */
export async function open($: V_Context, path: PathLike, opt: OpenOptions): Promise<Handle> {
	path = normalizePath.call($, path);
	const mode = normalizeMode(opt.mode, 0o666),
		flag = flags.parse(opt.flag);

	const $ex = { syscall: 'open', path };
	// oxlint-disable-next-line prefer-const
	let { fs, cache, path: resolved, stats, mount } = await resolve($, path, opt.preserveSymlinks, $ex);

	if (!stats) {
		if (!(flag & constants.O_CREAT)) throw UV('ENOENT', $ex);
		assertWritable(fs, undefined, $ex, mount);

		// Create the file
		const parentPath = dirname(resolved);
		const parentStats = await cache.stat(parentPath, $ex);
		if (checkAccess && !hasAccess($, parentStats, constants.W_OK | constants.X_OK)) throw UV('EACCES', 'open', dirname(path));

		if (!isDirectory(parentStats)) throw UV('ENOTDIR', 'open', dirname(path));

		if (!opt.allowDirectory && isDirectory({ mode })) throw UV('EISDIR', 'open', path);

		// Serialize entry creation with other operations on the parent directory
		using _ = await cache.lock(parentPath, 'rw', parentStats);

		stats = await cache.stat(resolved).catch(() => undefined);

		if (!stats) {
			const { euid: uid, egid: gid } = contextOf($).credentials;

			const inode = await fs.createFile(resolved, {
				mode: applyUmask($, mode),
				uid: parentStats.mode & constants.S_ISUID ? parentStats.uid : uid,
				gid: parentStats.mode & constants.S_ISGID ? parentStats.gid : gid,
			});

			emitChange($, 'rename', path);

			return new Handle($, path, resolved, flag, cache.ref(resolved, inode), mount);
		}
	}

	if (flag & (constants.O_WRONLY | constants.O_RDWR | constants.O_TRUNC)) assertWritable(fs, stats, $ex, mount);
	if (checkAccess && !hasAccess($, stats, flags.toMode(flag))) throw UV('EACCES', $ex);
	if (flag & constants.O_EXCL) throw UV('EEXIST', $ex);
	if (!opt.allowDirectory && isDirectory(stats)) throw UV('EISDIR', 'open', path);

	const handle = new Handle($, path, resolved, flag, cache.ref(resolved, stats), mount);

	if (flag & constants.O_TRUNC) await handle.truncate(0);

	return handle;
}

export async function readlink(this: V_Context, path: PathLike): Promise<string> {
	path = normalizePath.call(this, path);

	const $ex = { syscall: 'readlink', path };
	const { fs, stats, path: resolved } = await resolve(this, path, true, $ex);

	if (!stats) throw UV('ENOENT', $ex);
	if (checkAccess && !hasAccess(this, stats, constants.R_OK)) throw UV('EACCES', $ex);
	if (!isSymbolicLink(stats)) throw UV('EINVAL', $ex);
	const size = stats.size;
	const data = new Uint8Array(size);
	return decodeUTF8(data.subarray(0, await fs.read(resolved, data, 0, size)));
}

export async function mkdir(this: V_Context, path: PathLike, options: MkdirOptions = {}): Promise<string | void> {
	const original = normalizePath.call(this, path);
	const { euid: uid, egid: gid } = contextOf(this).credentials;
	const { recursive } = options;
	const mode = applyUmask(this, options.mode ?? 0o777);

	const $ex = { syscall: 'mkdir', path: original };

	if (recursive && hasParentReference(original)) return await mkdirEach.call(this, original, options.mode);

	const { fullPath: realParent } = await resolve(this, dirname(original), false, $ex);
	const { fs, cache, path: target, mount } = resolveMount(join(realParent, basename(original)), this, $ex);

	const followed = realParent != dirname(original);

	let firstCreated: string | undefined;

	const __create = async (path: string, resolved: string): Promise<InodeLike> => {
		const parentPath = dirname(resolved);

		const parent =
			recursive && resolved != mount.prefix && parentPath != mount.prefix
				? await __create(dirname(path), parentPath)
				: await cache.stat(parentPath, $ex);

		using _ = await cache.lock(parentPath, 'rw', parent);

		if (recursive) {
			const existing = await cache.stat(resolved).catch(() => null);

			if (existing) {
				const stats = isSymbolicLink(existing) ? (await resolve(this, path, false, $ex)).stats : existing;

				if (!stats) throw UV('ENOENT', $ex);
				if (!isDirectory(stats)) throw UV(resolved == target ? 'EEXIST' : 'ENOTDIR', $ex);
				return existing;
			}

			// Node reports the link itself with ENOTDIR here, while `mkdirSync` reports the requested path with ENOENT
			if (followed && (await fs.exists(join(parentPath, basename(path))))) throw UV('ENOTDIR', 'mkdir', path);
		}

		if (checkAccess && !hasAccess(this, parent, constants.W_OK | constants.X_OK)) throw UV('EACCES', 'mkdir', path);

		if (mount.readonly || fs.attributes.has('no_write')) throw UV((await fs.exists(resolved)) ? 'EEXIST' : 'EROFS', 'mkdir', path);

		const inode = await fs
			.mkdir(resolved, {
				mode,
				uid: parent.mode & constants.S_ISUID ? parent.uid : uid,
				gid: parent.mode & constants.S_ISGID ? parent.gid : gid,
			})
			.catch(rethrow({ syscall: 'mkdir', path }));

		if (recursive) firstCreated ??= path;
		emitChange(this, 'rename', path);
		return inode;
	};

	await __create(original, target);
	return firstCreated;
}

/**
 * Creates a directory, returning `false` if there is already a directory at `path`.
 */
async function mkdirOnce(this: V_Context, path: string, mode?: number): Promise<boolean> {
	try {
		await mkdir.call(this, path, { mode });
		return true;
	} catch (e: any) {
		if (e.code != 'EEXIST' || !isDirectory(await stat.call(this, path, false))) throw e;
		return false;
	}
}

/**
 * Recursively creates a directory one path at a time, so a `..` after a missing directory applies to that directory once it exists.
 * @returns The first directory created
 */
async function mkdirEach(this: V_Context, path: string, mode?: number): Promise<string | undefined> {
	try {
		return (await mkdirOnce.call(this, path, mode)) ? path : undefined;
	} catch (e: any) {
		if (e.code != 'ENOENT' || path == '/') throw e;
	}
	const first = await mkdirEach.call(this, dirname(path), mode);
	return (await mkdirOnce.call(this, path, mode)) ? (first ?? path) : first;
}

export async function readdir(this: V_Context, path: PathLike, options: ReaddirOptions = {}): Promise<Dirent[]> {
	path = normalizePath.call(this, path);

	const $ex = { syscall: 'scandir', path };
	const { fs, cache, path: resolved, stats } = await resolve(this, path, false, $ex);

	if (!stats) throw UV('ENOENT', $ex);

	if (checkAccess && !hasAccess(this, stats, constants.R_OK)) throw UV('EACCES', $ex);

	if (!isDirectory(stats)) throw UV('ENOTDIR', $ex);

	let entries: string[];
	{
		using _ = await cache.lock(resolved, 'ro', stats);
		entries = await fs.readdir(resolved);
	}

	const values: Dirent[] = [];
	const addEntry = async (entry: string) => {
		const entryStats = await cache.stat(join(resolved, entry), $ex).catch((e: Exception) => {
			if (e.code == 'ENOENT') return;
			throw e;
		});

		if (!entryStats) return;

		values.push({ ino: entryStats.ino, type: ifToDt(entryStats.mode), path: entry, name: basename(entry) });

		if (!options.recursive || !isDirectory(entryStats)) return;

		const children = await fs.readdir(join(resolved, entry));
		for (const child of children) await addEntry(join(entry, child));
	};
	await Promise.all(entries.map(addEntry));
	return values;
}

export async function rename(this: V_Context, oldPath: PathLike, newPath: PathLike): Promise<void> {
	oldPath = normalizePath.call(this, oldPath);
	newPath = normalizePath.call(this, newPath);
	const $ex = { syscall: 'rename', path: oldPath, dest: newPath };
	const src = await resolve(this, oldPath, true, $ex);
	const dst = await resolve(this, newPath, true, $ex);

	if (src.fs.uuid !== dst.fs.uuid) throw UV('EXDEV', $ex);
	// A directory can not be moved inside itself
	if (dst.path.startsWith(src.path + '/')) throw UV('EINVAL', $ex);
	if (!src.stats) throw UV('ENOENT', $ex);
	for (const entry of [src, dst]) assertEntryWritable(entry, $ex);

	const srcDir = dirname(src.path);
	const dstDir = dirname(dst.path);

	const oldParent = await src.cache.stat(srcDir, $ex);
	const newParent = await src.cache.stat(dstDir, $ex);
	const newStats = await src.cache.stat(dst.path, $ex).catch((e: Exception) => {
		if (e.code == 'ENOENT') return null;
		throw e;
	});

	assertRemovable(this, oldParent, src.stats, $ex);
	if (newStats) assertRemovable(this, newParent, newStats, $ex);
	if (checkAccess && !hasAccess(this, newParent, constants.W_OK | constants.X_OK)) throw UV('EACCES', $ex);
	if (checkAccess && isDirectory(src.stats) && srcDir != dstDir && !hasAccess(this, src.stats, constants.W_OK)) throw UV('EACCES', $ex);

	if (newStats && !isDirectory(src.stats) && isDirectory(newStats)) throw UV('EISDIR', $ex);
	if (newStats && isDirectory(src.stats) && !isDirectory(newStats)) throw UV('ENOTDIR', $ex);

	// Lock both parent directories, ordered by inode number to avoid ABBA deadlocks (like Linux's `lock_two_nondirectories`)
	const parents: [string, InodeLike][] = [
		[srcDir, oldParent],
		[dstDir, newParent],
	];
	if (oldParent.ino > newParent.ino) parents.reverse();

	using _first = await src.cache.lock(parents[0][0], 'rw', parents[0][1]);
	using _second = oldParent.ino == newParent.ino ? null : await src.cache.lock(parents[1][0], 'rw', parents[1][1]);

	if (newStats?.ino != src.stats.ino) await src.cache.get(dst.path)?.prepareRemoval(dst.path);
	await src.fs.rename(src.path, dst.path);
	src.cache.rename(src.path, dst.path);

	emitChange(this, 'rename', oldPath);
	emitChange(this, 'rename', newPath);
}

export async function link(this: V_Context, target: PathLike, link: PathLike): Promise<void> {
	target = normalizePath.call(this, target);
	link = normalizePath.call(this, link);

	const $ex = { syscall: 'link', path: target, dest: link };
	const { fs, cache, path: resolved } = await resolve(this, target, true, $ex);
	const dst = await resolve(this, link, true, $ex);

	if (fs.uuid != dst.fs.uuid) throw UV('EXDEV', $ex);

	const stats = await cache.stat(resolved, $ex);

	if (checkAccess) {
		if (!hasAccess(this, stats, constants.R_OK)) throw UV('EACCES', $ex);

		const dirStats = await cache.stat(dirname(resolved), $ex);
		if (!hasAccess(this, dirStats, constants.R_OK)) throw UV('EACCES', $ex);

		const destStats = await cache.stat(dirname(dst.path), $ex);
		if (!hasAccess(this, destStats, constants.W_OK)) throw UV('EACCES', $ex);
	}

	assertWritable(dst.fs, undefined, $ex, dst.mount);

	using _ = await cache.lock(dirname(dst.path), 'rw');
	await fs.link(resolved, dst.path);
	cache.link(resolved, dst.path);
}

export async function stat(this: V_Context, path: PathLike, lstat: boolean): Promise<InodeLike> {
	path = normalizePath.call(this, path);

	const extra = { syscall: lstat ? 'lstat' : 'stat', path };

	let stats: InodeLike | undefined;
	if (!lstat) stats = (await resolve(this, path, false, extra)).stats;
	else {
		const { base, dir } = parse(path);
		const parent = await resolve(this, dir, false, extra);
		if (parent.stats && isDirectory(parent.stats)) assertSearchable(this, parent.stats, extra);
		const { root, mounts } = contextOf(this);
		const mounted = base ? mounts.getAt(join(root, parent.fullPath, base)) : undefined;
		const fs = mounted?.fs ?? parent.fs;
		const target = mounted?.prefix ?? join(parent.path, base);
		stats = await cacheOf(fs).stat(target).catch(rethrow(extra));
	}

	if (!stats) throw UV('ENOENT', extra);

	return stats;
}

/**
 * Opens a handle for changing metadata, which does not need read or write access to the file.
 */
async function _openMetadata($: V_Context, path: string, syscall: string, noFollow?: boolean): Promise<Handle> {
	const { fullPath, cache, path: resolved, stats, mount } = await resolve($, path, noFollow, { syscall });
	if (!stats) throw UV('ENOENT', syscall, path);
	return new Handle($, fullPath, resolved, constants.O_RDONLY, cache.ref(resolved, stats), mount);
}

export async function chmod(this: V_Context, path: PathLike, mode: Mode, noFollow?: boolean): Promise<void> {
	path = normalizePath.call(this, path);
	const numMode = normalizeMode(mode, -1);
	if (numMode < 0) throw UV('EINVAL', 'chmod', path);
	await using handle = await _openMetadata(this, path, 'chmod', noFollow);
	await handle.chmod(numMode);
	emitChange(this, 'change', handle.path);
}

export async function chown(this: V_Context, path: PathLike, uid: number, gid: number, noFollow?: boolean): Promise<void> {
	path = normalizePath.call(this, path);
	await using handle = await _openMetadata(this, path, 'chown', noFollow);
	await handle.chown(uid, gid);
	emitChange(this, 'change', handle.path);
}

export async function utimes(this: V_Context, path: PathLike, atime: FileTime, mtime: FileTime, noFollow?: boolean): Promise<void> {
	path = normalizePath.call(this, path);
	const times = [normalizeTime(atime), normalizeTime(mtime)] as const;
	await using handle = await _openMetadata(this, path, 'utimes', noFollow);
	await handle.utimes(...times);
	emitChange(this, 'change', handle.path);
}
