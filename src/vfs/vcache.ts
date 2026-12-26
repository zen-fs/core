// SPDX-License-Identifier: LGPL-3.0-or-later
import type { LockMode, LockRelease } from 'kerium/locks';
import { setUVMessage, type ExceptionExtra } from 'kerium';
import { err } from 'kerium/log';
import type { UUID } from 'node:crypto';
import { withoutExceptionContext } from '../internal/error.js';
import type { FileSystem } from '../internal/filesystem.js';
import type { InodeLike } from '../internal/inode.js';
import '../polyfills.js';
import { VNode } from './vnode.js';

/**
 * The VFS-level cache of vnodes for a single file system. Modeled after Linux's dcache/icache.
 *
 * Vnodes are keyed by inode number, so hard links share a vnode.
 * A vnode stays cached while it is referenced or dirty, and is evicted otherwise.
 * @category VFS
 * @todo Add LRU or something to limit memory usage
 */
export class VCache {
	protected byIno = new Map<bigint, VNode>();
	protected byPath = new Map<string, VNode>();

	public constructor(public readonly fs: FileSystem) {}

	/** Get the vnode for a path, if one is cached. Note paths are relative to the FS root, not the VFS root */
	public get(path: string): VNode | undefined {
		return this.byPath.get(path);
	}

	/**
	 * Get or create the vnode for `path`, incrementing its reference count.
	 * Callers must `unref` the vnode when done with it.
	 */
	public ref(path: string, inode: InodeLike): VNode {
		let node = this.byIno.get(inode.ino);

		if (node && node.inode.nlink === node.paths.size && !node.paths.has(path))
			err(
				`vcache.ref: vnode for ${this.fs.label || this.fs.uuid}:${inode.ino} has an nlink of ${node.inode.nlink} but referenced by more paths [#314]`,
			);

		if (!node) {
			node = new VNode(this.fs, path, inode);
			this.byIno.set(inode.ino, node);
		} else {
			node.paths.add(path);
			if (!node.dirty && inode !== node.inode) Object.assign(node.inode, inode);
		}

		this.byPath.set(path, node);
		node.refs++;
		return node;
	}

	/** Release a reference to a vnode, evicting it if it is unreferenced and clean */
	public unref(node: VNode): void {
		node.refs--;
		if (node.refs > 0 || node.dirty) return;
		this.evict(node);
	}

	protected evict(node: VNode): void {
		if (this.byIno.get(node.ino) === node) this.byIno.delete(node.ino);
		for (const path of node.paths) this.byPath.delete(path);
	}

	/** Update cached paths for a rename. Handles directories, whose descendants' paths change too */
	public rename(oldPath: string, newPath: string): void {
		if (this.byPath.get(oldPath) === this.byPath.get(newPath)) return;
		this.remove(newPath);

		for (const [path, node] of this.byPath) {
			if (path != oldPath && !path.startsWith(oldPath + '/')) continue;

			const moved = newPath + path.slice(oldPath.length);
			this.byPath.delete(path);
			this.byPath.set(moved, node);
			node.paths.delete(path);
			node.paths.add(moved);
		}
	}

	/** Add a path for a newly created hard link, if the target is cached */
	public link(targetPath: string, linkPath: string): void {
		const node = this.byPath.get(targetPath);
		if (!node) return;
		node.paths.add(linkPath);
		this.byPath.set(linkPath, node);
	}

	/** Remove a path for an unlink/rmdir. The vnode is kept if other paths (hard links) refer to it */
	public remove(path: string): void {
		const node = this.byPath.get(path);
		if (!node) return;

		this.byPath.delete(path);
		node.paths.delete(path);

		if (node.paths.size) return;
		if (node.refs && node.inode.nlink <= 1) {
			node.markRemoved();
			// Another file can have the same number from now on
			this.byIno.delete(node.ino);
		}
		if (!node.refs) this.evict(node);
	}

	/** Sync all dirty vnodes to the backend */
	public async sync(): Promise<void> {
		for (const node of this.byIno.values()) {
			if (!node.dirty) continue;
			using _ = await node.lock('rw');
			await node.sync();
			if (!node.refs) this.evict(node);
		}
	}

	/** Sync all dirty vnodes to the backend synchronously */
	public syncSync(): void {
		for (const node of this.byIno.values()) {
			if (!node.dirty) continue;
			using _ = node.lockSync('rw');
			node.syncSync();
			if (!node.refs) this.evict(node);
		}
	}

	/** Get the inode for a path, preferring the cached vnode since it may have unsynced changes */
	public async stat(path: string, extra?: ExceptionExtra): Promise<InodeLike> {
		try {
			return this.get(path)?.inode ?? (await this.fs.stat(path));
		} catch (e: any) {
			throw extra ? setUVMessage(Object.assign(e, extra)) : e;
		}
	}

	/** Synchronous version of {@link stat} */
	public statSync(path: string, extra?: ExceptionExtra): InodeLike {
		try {
			return this.get(path)?.inode ?? this.fs.statSync(path);
		} catch (e: any) {
			throw extra ? setUVMessage(Object.assign(e, extra)) : e;
		}
	}

	/**
	 * Ref and lock the vnode for a path, usually a parent directory during a namespace operation.
	 * The returned release function unlocks and unrefs the vnode.
	 * If `inode` is not provided and the vnode is not cached, the backend is `stat`ed.
	 */
	public async lock(path: string, mode: LockMode, inode?: InodeLike): Promise<LockRelease> {
		inode ??= await this.stat(path);
		const node = this.ref(path, inode);
		const unlock = await node.lock(mode);

		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			unlock();
			this.unref(node);
		};
		release[Symbol.dispose] = release;
		return release;
	}

	/** Synchronous version of {@link lock} */
	public lockSync(path: string, mode: LockMode, inode?: InodeLike): LockRelease {
		inode ??= this.statSync(path);
		const node = this.ref(path, inode);

		let unlock: LockRelease;
		try {
			unlock = node.lockSync(mode);
		} catch (e) {
			this.unref(node);
			throw e;
		}

		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			unlock();
			this.unref(node);
		};
		release[Symbol.dispose] = release;
		return release;
	}
}

/**
 * All vnode caches, keyed by file system UUID.
 * Keyed by UUID rather than the `FileSystem` object because `resolveMount`
 * wraps file systems in a new exception-context proxy on every call.
 * @category VFS
 * @internal
 */
export const caches = new Map<UUID, VCache>();

/**
 * Get the vnode cache for a file system, creating it if needed.
 * @category VFS
 * @internal
 */
export function cacheOf(fs: FileSystem): VCache {
	return caches.getOrInsertComputed(fs.uuid, () => new VCache(withoutExceptionContext(fs)));
}
