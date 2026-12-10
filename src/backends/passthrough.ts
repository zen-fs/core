// SPDX-License-Identifier: LGPL-3.0-or-later
import { debug, err } from 'kerium/log';
import type { BigIntStats } from 'node:fs';
import type { CreationOptions, UsageInfo } from '../internal/filesystem.js';
import { FileSystem } from '../internal/filesystem.js';
import { isDirectory, type InodeLike } from '../internal/inode.js';
import type { NodeFS } from '../node/types.js';
import type { Backend } from './backend.js';

/** Converts the stats of a host file, keeping its exact inode number */
function inodeOf(stats: BigIntStats): InodeLike {
	const ms = (ns: bigint) => Number(ns) / 1e6;
	return {
		ino: stats.ino,
		size: Number(stats.size),
		mode: Number(stats.mode),
		nlink: Number(stats.nlink),
		uid: Number(stats.uid),
		gid: Number(stats.gid),
		rdev: Number(stats.rdev),
		atimeMs: ms(stats.atimeNs),
		mtimeMs: ms(stats.mtimeNs),
		ctimeMs: ms(stats.ctimeNs),
		birthtimeMs: ms(stats.birthtimeNs),
	};
}

/**
 * Passthrough backend options
 * @category Backends and Configuration
 */
export interface PassthroughOptions {
	fs: NodeFS;
	prefix: string;
}

export class PassthroughFS extends FileSystem {
	public constructor(
		public readonly nodeFS: NodeFS,
		public readonly prefix: string,
	) {
		super(0x6e6f6465, 'nodefs');
	}

	public usage(): UsageInfo {
		const info = this.nodeFS.statfsSync(this.prefix);
		return {
			totalSpace: info.bsize * info.blocks,
			freeSpace: info.bsize * info.bfree,
		};
	}

	public path(path: string): string {
		return this.prefix + path;
	}

	public async rename(oldPath: string, newPath: string): Promise<void> {
		await this.nodeFS.promises.rename(this.path(oldPath), this.path(newPath));
	}

	public renameSync(oldPath: string, newPath: string): void {
		this.nodeFS.renameSync(this.path(oldPath), this.path(newPath));
	}

	public async stat(path: string): Promise<InodeLike> {
		return inodeOf(await this.nodeFS.promises.stat(this.path(path), { bigint: true }));
	}

	public statSync(path: string): InodeLike {
		return inodeOf(this.nodeFS.statSync(this.path(path), { bigint: true }));
	}

	/**
	 * Applies the mode, owner and size in `metadata` to the host file.
	 * @privateRemarks
	 * Timestamps should be updated by the underlying file system.
	 */
	public async touch(path: string, metadata: Partial<InodeLike>): Promise<void> {
		const { mode, uid, gid, size } = metadata;
		const target = this.path(path);
		if (mode !== undefined) await this.nodeFS.promises.chmod(target, mode);
		if (uid !== undefined || gid !== undefined) {
			try {
				await this.nodeFS.promises.chown(target, uid ?? -1, gid ?? -1);
			} catch (error: any) {
				err('Failed to chown passthrough file: ' + error.message);
			}
		}
		if (size !== undefined && (await this.nodeFS.promises.stat(target)).size != size) await this.nodeFS.promises.truncate(target, size);
	}

	/**
	 * Applies the mode, owner and size in `metadata` to the host file.
	 * @privateRemarks
	 * Timestamps should be updated by the underlying file system.
	 */
	public touchSync(path: string, metadata: Partial<InodeLike>): void {
		const { mode, uid, gid, size } = metadata;
		const target = this.path(path);
		if (mode !== undefined) this.nodeFS.chmodSync(target, mode);
		if (uid !== undefined || gid !== undefined) {
			try {
				this.nodeFS.chownSync(target, uid ?? -1, gid ?? -1);
			} catch (error: any) {
				err('Failed to chown passthrough file: ' + error.message);
			}
		}
		if (size !== undefined && this.nodeFS.statSync(target).size != size) this.nodeFS.truncateSync(target, size);
	}

	public async unlink(path: string): Promise<void> {
		await this.nodeFS.promises.unlink(this.path(path));
	}

	public unlinkSync(path: string): void {
		this.nodeFS.unlinkSync(this.path(path));
	}

	public async mkdir(path: string, options: CreationOptions): Promise<InodeLike> {
		await this.nodeFS.promises.mkdir(this.path(path), options);
		return await this.stat(path);
	}

	public mkdirSync(path: string, options: CreationOptions): InodeLike {
		this.nodeFS.mkdirSync(this.path(path), options);
		return this.statSync(path);
	}

	public async readdir(path: string): Promise<string[]> {
		return await this.nodeFS.promises.readdir(this.path(path));
	}

	public readdirSync(path: string): string[] {
		return this.nodeFS.readdirSync(this.path(path));
	}

	public async createFile(path: string, options: CreationOptions): Promise<InodeLike> {
		if (isDirectory(options)) {
			await this.nodeFS.promises.mkdir(this.path(path), { mode: options.mode });
		} else {
			await using handle = await this.nodeFS.promises.open(this.path(path), 'wx');
			await handle.close();
		}

		return await this.stat(path);
	}

	public createFileSync(path: string, options: CreationOptions): InodeLike {
		if (isDirectory(options)) {
			this.nodeFS.mkdirSync(this.path(path), { mode: options.mode });
		} else {
			const fd = this.nodeFS.openSync(this.path(path), 'wx');
			this.nodeFS.closeSync(fd);
		}
		return this.statSync(path);
	}

	public async rmdir(path: string): Promise<void> {
		await this.nodeFS.promises.rmdir(this.path(path));
	}

	public rmdirSync(path: string): void {
		this.nodeFS.rmdirSync(this.path(path));
	}

	public async sync(): Promise<void> {
		debug('unnecessary sync() on Passthrough');
	}

	public syncSync(): void {
		debug('unnecessary sync() on Passthrough');
	}

	public async link(target: string, link: string): Promise<void> {
		await this.nodeFS.promises.link(this.path(target), this.path(link));
	}

	public linkSync(target: string, link: string): void {
		this.nodeFS.linkSync(this.path(target), this.path(link));
	}

	public async read(path: string, buffer: Uint8Array, start: number, end: number): Promise<number> {
		await using handle = await this.nodeFS.promises.open(this.path(path), 'r');
		const { bytesRead } = await handle.read(buffer, 0, end - start, start);
		return bytesRead;
	}

	public readSync(path: string, buffer: Uint8Array, start: number, end: number): number {
		const fd = this.nodeFS.openSync(this.path(path), 'r');
		try {
			return this.nodeFS.readSync(fd, buffer, 0, end - start, start);
		} finally {
			this.nodeFS.closeSync(fd);
		}
	}

	public async write(path: string, buffer: Uint8Array, offset: number): Promise<number> {
		await using handle = await this.nodeFS.promises.open(this.path(path), 'r+');
		const { bytesWritten } = await handle.write(buffer, 0, buffer.byteLength, offset);
		return bytesWritten;
	}

	public writeSync(path: string, buffer: Uint8Array, offset: number): number {
		const fd = this.nodeFS.openSync(this.path(path), 'r+');
		try {
			return this.nodeFS.writeSync(fd, buffer, 0, buffer.byteLength, offset);
		} finally {
			this.nodeFS.closeSync(fd);
		}
	}
}

const _Passthrough = {
	name: 'Passthrough',
	options: {
		fs: { type: 'object', required: true },
		prefix: { type: 'string', required: true },
	},
	create({ fs, prefix }: PassthroughOptions) {
		return new PassthroughFS(fs, prefix);
	},
} as const satisfies Backend<PassthroughFS, PassthroughOptions>;

type _Passthrough = typeof _Passthrough;

/**
 * A file system that passes through to another FS
 * @category Backends and Configuration
 */
export interface Passthrough extends _Passthrough {}

/**
 * A file system that passes through to another FS
 */
export const Passthrough: Passthrough = _Passthrough;
