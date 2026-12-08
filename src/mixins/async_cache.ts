// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import type { CreationOptions } from '../internal/filesystem.js';
import { Inode, isDirectory, type InodeLike } from '../internal/inode.js';
import LRU from 'utilium/lru';
import { basename, dirname, join } from '../path.js';

/** A file or directory in the cache. Hard links share one node. */
interface CacheNode {
	inode: Inode;
	/** The names in a directory */
	children?: Set<string>;
	/** Changes whenever the data changes, so a load that started before a change is discarded */
	version: number;
}

/**
 * The metadata and data of an asynchronous file system, for synchronous operations.
 * Metadata is always kept. File data is kept up to `maxSize` bytes, and the least recently used is evicted first.
 * Changes are checked like a file system would, so they can be rejected before being sent to the backend.
 * @internal
 */
export class AsyncCache extends LRU<CacheNode, Uint8Array> {
	protected readonly nodes = new Map<string, CacheNode>();

	/** The largest inode number seen, so new files get unused ones */
	#lastIno = 0n;

	public constructor(maxSize: number = Infinity) {
		super(maxSize, data => data.byteLength);
	}

	protected node(path: string): CacheNode {
		const node = this.nodes.get(path);
		if (!node) throw withErrno('ENOENT');
		return node;
	}

	protected dir(path: string): CacheNode & { children: Set<string> } {
		const node = this.node(path);
		if (!node.children) throw withErrno('ENOTDIR');
		return node as CacheNode & { children: Set<string> };
	}

	protected insert(path: string, node: CacheNode): void {
		if (path != '/') this.dir(dirname(path)).children.add(basename(path));
		this.nodes.set(path, node);
		if (node.inode.ino > this.#lastIno) this.#lastIno = node.inode.ino;
	}

	public hasPath(path: string): boolean {
		return this.nodes.has(path);
	}

	public stat(path: string): Inode {
		return new Inode(this.node(path).inode);
	}

	public readdir(path: string): string[] {
		return Array.from(this.dir(path).children);
	}

	/** The version of a file's data, for discarding loads that started before a change */
	public version(path: string): number {
		return this.node(path).version;
	}

	/**
	 * Adds a file or directory with metadata from the backend, replacing an existing one.
	 * The data of a file is not cached until it is loaded.
	 */
	public add(path: string, metadata: InodeLike): void {
		const existing = this.nodes.get(path);
		if (existing) this.delete(existing);
		const node: CacheNode = { inode: new Inode(metadata), version: (existing?.version ?? 0) + 1 };
		if (isDirectory(metadata)) node.children = existing?.children ?? new Set();
		else if (!metadata.size) this.set(node, new Uint8Array());
		this.insert(path, node);
	}

	/**
	 * Creates a file or directory, with an inode number no other cached file has.
	 * @param type `S_IFREG` or `S_IFDIR`
	 */
	public create(path: string, options: CreationOptions, type: number): Inode {
		this.dir(dirname(path));
		if (this.nodes.has(path)) throw withErrno('EEXIST');
		const inode = new Inode({ ...options, mode: options.mode | type, ino: this.#lastIno + 1n, size: 0, nlink: 1 });
		this.add(path, inode);
		return new Inode(inode);
	}

	/** Stores data loaded from the backend, unless it changed since `version` */
	public load(path: string, data: Uint8Array, version: number): void {
		const node = this.nodes.get(path);
		if (node?.version !== version || isDirectory(node.inode)) return;
		this.set(node, data);
	}

	/** Stores a copy of data read from the backend if it is all of a file's uncached data and the file has not changed since `version` */
	public fill(path: string, data: Uint8Array, version: number): void {
		const node = this.nodes.get(path);
		if (node?.version !== version || node.children || this.has(node)) return;
		if (data.byteLength != node.inode.size || data.byteLength > this.maxSize) return;
		this.set(node, data.slice());
	}

	/**
	 * Copies `[start, end)` of a file into `buffer`.
	 * @returns The number of bytes read, or `undefined` if the data is not cached
	 */
	public read(path: string, buffer: Uint8Array, start: number, end: number): number | undefined {
		const node = this.node(path);
		if (node.children) throw withErrno('EISDIR');
		const data = this.get(node);
		if (!data) return;
		const chunk = data.subarray(start, end);
		buffer.set(chunk);
		return chunk.byteLength;
	}

	/** Writes to a file. If its data is not cached, only its size changes unless the write replaces all of it. */
	public write(path: string, buffer: Uint8Array, offset: number): void {
		const node = this.node(path);
		if (node.children) throw withErrno('EISDIR');
		node.version++;

		const end = offset + buffer.byteLength;
		const data = this.peek(node);
		const size = Math.max(node.inode.size, end);
		node.inode.size = size;

		if (!data) {
			if (offset == 0 && end == size) this.set(node, buffer.slice());
			return;
		}

		const updated = end > data.byteLength ? new Uint8Array(size) : data;
		if (updated != data) updated.set(data);
		updated.set(buffer, offset);
		this.set(node, updated);
	}

	public touch(path: string, metadata: Partial<InodeLike>): void {
		const node = this.node(path);
		const { size } = node.inode;
		node.inode.update(metadata);
		if (node.inode.size == size) return;

		node.version++;
		const data = this.peek(node);
		if (!data) return;
		const resized = new Uint8Array(node.inode.size);
		resized.set(data.subarray(0, node.inode.size));
		this.set(node, resized);
	}

	/** Removes a file, or an empty directory if `directory` is set */
	public remove(path: string, directory: boolean): void {
		const node = this.node(path);
		if (directory && !node.children) throw withErrno('ENOTDIR');
		if (!directory && node.children) throw withErrno('EISDIR');
		if (node.children?.size) throw withErrno('ENOTEMPTY');

		this.nodes.delete(path);
		this.dir(dirname(path)).children.delete(basename(path));
		if (node.inode.nlink > 1) node.inode.nlink--;
		else this.delete(node);
	}

	public link(target: string, link: string): void {
		const node = this.node(target);
		if (node.children) throw withErrno('EPERM');
		this.dir(dirname(link));
		if (this.nodes.has(link)) throw withErrno('EEXIST');
		node.inode.nlink++;
		this.insert(link, node);
	}

	/** Moves a file or directory, replacing a file or empty directory at `newPath` */
	public rename(oldPath: string, newPath: string): void {
		const node = this.node(oldPath);
		this.dir(dirname(newPath));
		if (oldPath == newPath) return;
		if (node.children && (newPath + '/').startsWith(oldPath + '/')) throw withErrno('EINVAL');

		const existing = this.nodes.get(newPath);
		if (existing) {
			if (node.children && !existing.children) throw withErrno('ENOTDIR');
			if (!node.children && existing.children) throw withErrno('EISDIR');
			this.remove(newPath, !!existing.children);
		}

		this.dir(dirname(oldPath)).children.delete(basename(oldPath));
		this.dir(dirname(newPath)).children.add(basename(newPath));

		const moved: [string, CacheNode][] = [];
		const collect = (path: string, node: CacheNode) => {
			moved.push([path, node]);
			for (const name of node.children ?? []) collect(join(path, name), this.nodes.get(join(path, name))!);
		};
		collect(oldPath, node);

		for (const [path] of moved) this.nodes.delete(path);
		for (const [path, node] of moved) this.nodes.set(newPath + path.slice(oldPath.length), node);
	}
}
