// SPDX-License-Identifier: LGPL-3.0-or-later
// Utilities and shared data

import type * as fs from 'node:fs';
import type { FSContext, V_Context } from '../context.js';
import type { FileSystem } from '../internal/filesystem.js';
import type { InodeLike } from '../internal/inode.js';
import type { Mount, MountOptions } from '../internal/mounts.js';

import { Errno, Exception, UV, withErrno, type ExceptionExtra } from 'kerium';
import { alert, crit, debug, err, info, notice, warn } from 'kerium/log';
import { InMemory } from '../backends/memory.js';
import { size_max } from '../constants.js';
import { contextOf } from '../internal/contexts.js';
import { withExceptionContext } from '../internal/error.js';
import { assertWritable } from '../internal/inode.js';
import { join, resolve } from '../path.js';
import { normalizePath } from '../utils.js';
import { cacheOf, caches, VCache } from './vcache.js';

// Set a default root.
mount('/', InMemory.create({ label: 'root' }));

/**
 * Mounts the file system at `mountPoint`.
 * @category Backends and Configuration
 * @internal
 */
export function mount(this: V_Context, mountPoint: string, fs: FileSystem, options?: MountOptions): void {
	const $ = contextOf(this);
	if (mountPoint[0] != '/') mountPoint = '/' + mountPoint;

	mountPoint = resolve.call($, mountPoint);
	if ($.mounts.has(mountPoint)) throw err(withErrno('EINVAL', 'Mount point is already in use: ' + mountPoint));

	fs._mountPoint = mountPoint;
	$.mounts.set(mountPoint, fs, options);
	caches.getOrInsertComputed(fs.uuid, () => new VCache(fs));
	info(`Mounted ${fs.name} on ${mountPoint}`);
	debug(`${fs.name} attributes: ${[...fs.attributes].map(([k, v]) => (v !== undefined && v !== null ? k + '=' + v : k)).join(', ')}`);
}

/**
 * Write cached changes to a file system, then sync the file system itself.
 * @internal @hidden
 */
export async function flush(fs: FileSystem): Promise<void> {
	await caches.get(fs.uuid)?.sync();
	await fs.sync();
}

/** Get rid of what is cached of a file system, unless it is still mounted somewhere else */
function clearCache($: FSContext, fs: FileSystem): void {
	if (!$.mounts.values().some(({ uuid }) => uuid == fs.uuid)) caches.delete(fs.uuid);
}

/**
 * Unmounts the file system at `mountPoint`.
 * Changes are written first, and like Linux a failure to write them is logged and does not stop the unmount.
 * @category Backends and Configuration
 */
export async function umount(this: V_Context, mountPoint: string): Promise<void> {
	const $ = contextOf(this);
	if (mountPoint[0] != '/') mountPoint = '/' + mountPoint;

	mountPoint = resolve.call(this, mountPoint);
	const fs = $.mounts.get(mountPoint);
	if (!fs) {
		warn(mountPoint + ' is already unmounted');
		return;
	}

	try {
		await flush(fs);
	} catch (e) {
		crit(`Failed to flush ${mountPoint} while unmounting: ${Error.isError(e) ? e.message : String(e)}`);
	}
	$.mounts.delete(mountPoint);
	clearCache($, fs);
	notice('Unmounted ' + mountPoint);
}

/**
 * Unmounts the file system at `mountPoint`.
 * If changes can not be written synchronously, they are written in the background and failures can only be logged.
 * @category Backends and Configuration
 */
export function umountSync(this: V_Context, mountPoint: string): void {
	const $ = contextOf(this);
	if (mountPoint[0] != '/') mountPoint = '/' + mountPoint;

	mountPoint = resolve.call(this, mountPoint);
	const fs = $.mounts.get(mountPoint);
	if (!fs) {
		warn(mountPoint + ' is already unmounted');
		return;
	}

	$.mounts.delete(mountPoint);

	try {
		caches.get(fs.uuid)?.syncSync();
		fs.syncSync();
		clearCache($, fs);
	} catch {
		warn(`Could not flush to ${mountPoint} synchronously.`);
		flush(fs)
			.then(
				() => info('Synced all changes to ' + mountPoint),
				(e: unknown) => crit(`Failed to flush ${mountPoint} after unmounting: ${Error.isError(e) ? e.message : String(e)}`),
			)
			.finally(() => clearCache($, fs));
	}

	notice('Unmounted ' + mountPoint);
}

/**
 * @internal @hidden
 */
export interface ResolvedMount {
	fs: FileSystem;
	cache: VCache;
	path: string;
	mountPoint: string;
	mount: Mount;
	root: string;
}

/**
 * @internal @hidden
 */
export interface ResolvedPath extends ResolvedMount {
	/** The real, absolute path */
	fullPath: string;
	/** Stats */
	stats?: InodeLike;
}

/**
 * Throws `EROFS` if entries can not be changed through the mount, or `EBUSY` if the path is where something is mounted
 * @internal @hidden
 */
export function assertEntryWritable({ fs, mount, path }: ResolvedMount, extra?: ExceptionExtra): void {
	if (path == mount.prefix) throw UV('EBUSY', extra);
	assertWritable(fs, undefined, extra, mount);
}

/**
 * The most symbolic links followed while resolving one path, like Linux's `MAXSYMLINKS`
 * @internal @hidden
 */
export const maxSymlinks = 40;

/**
 * Splits a path into the stack of components a resolution walk pops from, so the first component is last.
 * @internal @hidden
 */
export function walkComponents(path: string): string[] {
	return path
		.split('/')
		.filter(p => p)
		.reverse();
}

/**
 * What is being resolved, for walking a path one component at a time
 * @internal @hidden
 */
export interface Walk {
	/** The path being resolved, for errors */
	original: string;
	/** Whether a symbolic link as the last component is returned instead of followed */
	preserveSymlinks?: boolean;
	extra?: ExceptionExtra;
}

/**
 * Gets the internal `FileSystem` for the path, then returns it along with the path relative to the FS' root
 * @internal @hidden
 */
export function resolveMount(path: string, ctx: V_Context, extra?: ExceptionExtra): ResolvedMount {
	const { root, mounts } = contextOf(ctx);
	const _exceptionContext = { path, ...extra };
	path = normalizePath.call(ctx, join(root, path), true);
	path = resolve.call(ctx, path);
	const mount = mounts.mountOf(path);
	if (!mount) throw alert(new Exception(Errno.EIO, 'No file system for ' + path));

	const { fs, path: mountPoint, prefix } = mount;
	path = path.slice(mountPoint.length > 1 ? mountPoint.length : 0); // Resolve the path relative to the mount point
	const case_fold = fs.attributes.get('case_fold');
	if (case_fold === 'lower') path = path.toLowerCase();
	if (case_fold === 'upper') path = path.toUpperCase();
	if (path == '/') path = '';
	path = (prefix == '/' ? path : prefix + path) || '/';

	return { fs: withExceptionContext(fs, _exceptionContext), cache: cacheOf(fs), path, mountPoint, mount, root };
}

/**
 * @internal @hidden
 */
export function _statfs<const T extends boolean>(fs: FileSystem, bigint?: T): T extends true ? fs.BigIntStatsFs : fs.StatsFs {
	const md = fs.usage();
	const bs = md.blockSize || 4096;
	const type = bigint ? BigInt : Number;

	return {
		type: type(fs.type),
		bsize: type(bs),
		frsize: type(bs),
		ffree: type(md.freeNodes || size_max),
		files: type(md.totalNodes || size_max),
		bavail: type(Math.floor(md.freeSpace / bs)),
		bfree: type(Math.floor(md.freeSpace / bs)),
		blocks: type(Math.floor(md.totalSpace / bs)),
	} as T extends true ? fs.BigIntStatsFs : fs.StatsFs;
}

/**
 * Changes the root to `path`, which is inside the current root.
 * Open files stay open, and the paths of those inside the new root become relative to it.
 * @category Backends and Configuration
 */
export function chroot(this: V_Context, path: string) {
	const $ = contextOf(this);
	if ($.credentials.euid !== 0) throw withErrno('EPERM', 'Can not chroot() as non-root user');

	const inner = resolve('/', path);
	if (inner == '/') return;

	for (const handle of $.descriptors.values()) {
		if (handle.path != inner && !handle.path.startsWith(inner + '/')) continue;
		(handle as { path: string }).path = handle.path.slice(inner.length) || '/';
	}

	$.root = join($.root, inner);
}

export type FileContents = ArrayBufferView | string;

/**
 * @internal @hidden Used for the internal `_open` functions
 */
export interface OpenOptions {
	flag: fs.OpenMode;
	mode?: fs.Mode | null;
	/**
	 * If true, do not resolve symlinks
	 */
	preserveSymlinks?: boolean;
	/**
	 * If true, allows opening directories
	 */
	allowDirectory?: boolean;
}

export interface MkdirOptions {
	mode?: number;
	recursive?: boolean;
}

export interface ReaddirOptions {
	recursive?: boolean;
}
