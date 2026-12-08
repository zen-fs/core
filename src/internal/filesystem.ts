// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import type { UUID } from 'node:crypto';
import { parseBytes, type ConstMap } from 'utilium';
import type { InodeLike } from './inode.js';
import type { IoctlContext } from './ioctl.js';
import { ioctl_default_ops_async, ioctl_default_ops_sync } from './ioctl.js';

/**
 * Usage information about a file system
 * @category Internals
 * @internal
 */
export interface UsageInfo {
	/**
	 * The total space
	 */
	totalSpace: number;

	/**
	 * The available space
	 */
	freeSpace: number;

	/**
	 * The optimal block size to use with the file system
	 * @default 4096
	 */
	blockSize?: number;

	/**
	 * Total number of nodes available
	 */
	totalNodes?: number;

	/**
	 * Number of free nodes available
	 */
	freeNodes?: number;
}

export type CaseFold = 'upper' | 'lower';

/**
 * Attributes that control how the file system interacts with the VFS.
 * No options are set by default.
 * @category Internals
 * @internal
 */
export interface FileSystemAttributes {
	/**
	 * Currently unused. In the future, this will disable caching.
	 * Analogous to `S_DAX` on every file.
	 */
	no_cache: void;

	/**
	 * If set, the file system should not be written to.
	 * This should be set for read-only file systems.
	 * Note this does NOT trigger EROFS errors;
	 * writes will silently be dropped.
	 */
	no_write: void;

	/**
	 * The FS is using the default implementation for `streamRead`
	 * @internal
	 */
	default_stream_read: void;

	/**
	 * The FS is using the default implementation for `streamWrite`
	 * @internal
	 */
	default_stream_write: void;

	/**
	 * Do not update access times.
	 */
	no_atime: void;

	/**
	 * Ignore suid and sgid bits.
	 * @todo Implement
	 * @experimental
	 */
	no_suid: void;

	/**
	 * Writes are synced at once
	 * @experimental
	 */
	sync: void;

	/**
	 * If set, the VFS layer will convert paths to lower/upper case.
	 */
	case_fold?: CaseFold;
}

/**
 * Options used when creating files and directories.
 * This weird naming and such is to preserve backward compatibility.
 * @category Internals
 * @internal
 */
export interface CreationOptions extends Readonly<Partial<InodeLike>> {
	/**
	 * The uid to create the file.
	 * This is ignored if the FS supports setuid and the setuid bit is set
	 */
	readonly uid: number;

	/**
	 * The gid to create the file.
	 * This is ignored if the FS supports setgid and the setgid bit is set
	 */
	readonly gid: number;

	/**
	 * The mode to create the file with.
	 */
	readonly mode: number;
}

/**
 * Options for streaming operations
 * @category Internals
 * @internal
 */
export interface StreamOptions {
	start?: number;
	end?: number;
	autoClose?: boolean;
	chunkSize?: number;
}

/** Default bytes per chunk for streamed reads, matching Node's default stream `highWaterMark` */
const defaultChunkSize = 0x10000;

/**
 * How a file system caches data: `true` to cache without a limit, a size like `512 MiB` (or a number of bytes) to limit it, or a falsy value to disable it.
 * @category Backends and Configuration
 */
export type CacheOption = boolean | string | number | null;

/**
 * The method a file system implements to have its cache configured with the `cache` option.
 * @category Backends and Configuration
 */
export const configureCache: unique symbol = Symbol('configureCache');

/**
 * The size limit in bytes for a cache option, `Infinity` for no limit, or `false` if the cache is disabled.
 * @internal
 */
export function cacheSize(option: CacheOption): number | false {
	if (!option) return false;
	if (option === true) return Infinity;
	if (typeof option == 'number') return option;
	const bytes = parseBytes(option);
	if (bytes === null) throw withErrno('EINVAL', 'Invalid cache size: ' + option);
	return Number(bytes);
}

/**
 * Provides a consistent and easy to use internal API.
 * Default implementations for `exists` and `existsSync` are included.
 * If you are extending this class, note that every path is an absolute path and all arguments are present.
 * @category Internals
 * @internal
 */
export abstract class FileSystem {
	public label?: string;

	/** Configures the file system's cache, if it has one */
	public [configureCache]?(option: CacheOption): void;

	/**
	 * The last place this file system was mounted
	 * @internal @protected
	 */
	_mountPoint?: string;

	/**
	 * The UUID of the file system.
	 * @privateRemarks This is only used by `ioctl`
	 * @internal @protected
	 */
	_uuid: UUID = crypto.randomUUID();

	public get uuid(): UUID {
		return this._uuid;
	}

	/**
	 * @see FileSystemAttributes
	 */
	public readonly attributes = new Map() as ConstMap<FileSystemAttributes> & Map<string, any>;

	public constructor(
		/**
		 * A unique ID for this kind of file system.
		 * Currently unused internally, but could be used for partition tables or something
		 */
		public readonly type: number,

		/**
		 * The name for this file system.
		 * For example, tmpfs for an in memory one
		 */
		public readonly name: string,
	) {
		if (this.streamRead === FileSystem.prototype.streamRead) this.attributes.set('default_stream_read');
		if (this.streamWrite === FileSystem.prototype.streamWrite) this.attributes.set('default_stream_write');
	}

	public toString(): string {
		return `${this.name} ${this.label ? JSON.stringify(this.label) : ''} (${this._mountPoint ? 'mounted on ' + this._mountPoint : 'unmounted'})`;
	}

	/**
	 * Default implementation.
	 * @todo Implement
	 * @experimental
	 */
	public usage(): UsageInfo {
		return {
			totalSpace: 0,
			freeSpace: 0,
		};
	}

	public async ready(): Promise<void> {}
	public readySync(): void {
		if (this.ready !== FileSystem.prototype.ready) throw withErrno('EAGAIN');
	}

	public abstract rename(oldPath: string, newPath: string): Promise<void>;
	public abstract renameSync(oldPath: string, newPath: string): void;

	public abstract stat(path: string): Promise<InodeLike>;
	public abstract statSync(path: string): InodeLike;

	/** Modify metadata. */
	public abstract touch(path: string, metadata: Partial<InodeLike>): Promise<void>;

	/** Modify metadata. */
	public abstract touchSync(path: string, metadata: Partial<InodeLike>): void;

	/**
	 * Create the file at `path` with the given options.
	 */
	public abstract createFile(path: string, options: CreationOptions): Promise<InodeLike>;

	/**
	 * Create the file at `path` with the given options.
	 */
	public abstract createFileSync(path: string, options: CreationOptions): InodeLike;

	public abstract unlink(path: string): Promise<void>;
	public abstract unlinkSync(path: string): void;

	// Directory operations

	public abstract rmdir(path: string): Promise<void>;
	public abstract rmdirSync(path: string): void;

	public abstract mkdir(path: string, options: CreationOptions): Promise<InodeLike>;
	public abstract mkdirSync(path: string, options: CreationOptions): InodeLike;

	public abstract readdir(path: string): Promise<string[]>;
	public abstract readdirSync(path: string): string[];

	/**
	 * Test whether or not `path` exists.
	 */
	public async exists(path: string): Promise<boolean> {
		try {
			await this.stat(path);
			return true;
		} catch (e: any) {
			return e.code != 'ENOENT';
		}
	}

	/**
	 * Test whether or not `path` exists.
	 */
	public existsSync(path: string): boolean {
		try {
			this.statSync(path);
			return true;
		} catch (e: any) {
			return e.code != 'ENOENT';
		}
	}

	public abstract link(target: string, link: string): Promise<void>;
	public abstract linkSync(target: string, link: string): void;

	public abstract sync(): Promise<void>;
	public abstract syncSync(): void;

	/**
	 * Reads `[start, end)` of a file into the start of `buffer`.
	 * Returns the number of bytes read, which is less than `end - start` at the end of the file or when a device has less to give.
	 */
	public abstract read(path: string, buffer: Uint8Array, start: number, end: number): Promise<number>;

	/**
	 * Reads `[start, end)` of a file into the start of `buffer`.
	 * Returns the number of bytes read, which is less than `end - start` at the end of the file or when a device has less to give.
	 */
	public abstract readSync(path: string, buffer: Uint8Array, start: number, end: number): number;

	/**
	 * Writes `buffer` to a file at `offset`.
	 * Returns the number of bytes written, which is less than `buffer.byteLength` only when a device takes less.
	 */
	public abstract write(path: string, buffer: Uint8Array, offset: number): Promise<number>;

	/**
	 * Writes `buffer` to a file at `offset`.
	 * Returns the number of bytes written, which is less than `buffer.byteLength` only when a device takes less.
	 */
	public abstract writeSync(path: string, buffer: Uint8Array, offset: number): number;

	/**
	 * Read a file using a stream.
	 * @privateRemarks The default implementation of `streamRead` uses "chunked" `read`s
	 */
	public streamRead(path: string, options: StreamOptions): ReadableStream {
		const { chunkSize = defaultChunkSize } = options;
		let offset = options.start ?? 0;
		let end = options.end;

		return new ReadableStream({
			pull: async controller => {
				end ??= (await this.stat(path)).size;

				if (offset >= end) {
					controller.close();
					return;
				}

				const buffer = new Uint8Array(Math.min(chunkSize, end - offset));
				const count = await this.read(path, buffer, offset, offset + buffer.byteLength);
				offset += count;
				if (count) controller.enqueue(buffer.subarray(0, count));

				if (!count || offset >= end) controller.close();
			},
			type: 'bytes',
		});
	}

	/**
	 * Write a file using stream.
	 * @privateRemarks The default implementation of `streamWrite` uses "chunked" `write`s
	 */
	public streamWrite(path: string, options: StreamOptions): WritableStream {
		let position = options.start ?? 0;
		return new WritableStream<Uint8Array>({
			write: async (chunk, controller) => {
				try {
					const { size } = await this.stat(path);
					for (let written = 0; written < chunk.byteLength;) {
						const count = await this.write(path, chunk.subarray(written), position + written);
						if (!count) throw withErrno('EIO', 'Write made no progress');
						written += count;
					}
					position += chunk.byteLength;
					await this.touch(path, { mtimeMs: Date.now(), size: Math.max(size, position) });
				} catch (error) {
					controller.error(error);
				}
			},
		});
	}

	/** @internal */
	public async ioctl(context: IoctlContext, command: number, ...args: any[]): Promise<any> {
		// eslint-disable-next-line @typescript-eslint/unbound-method
		const cmd = ioctl_default_ops_async[command as keyof typeof ioctl_default_ops_async];
		if (!cmd) throw withErrno('ENOTTY');
		return await (cmd as any)(context, ...args);
	}

	/** @internal */
	public ioctlSync(context: IoctlContext, command: number, ...args: any[]): any {
		// eslint-disable-next-line @typescript-eslint/unbound-method
		const cmd = ioctl_default_ops_sync[command as keyof typeof ioctl_default_ops_sync];
		if (!cmd) throw withErrno('ENOTTY');
		return (cmd as any)(context, ...args);
	}
}
