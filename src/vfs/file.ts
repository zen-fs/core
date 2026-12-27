// SPDX-License-Identifier: LGPL-3.0-or-later
import { UV, withErrno } from 'kerium';
import { warn } from 'kerium/log';
import * as c from '../constants.js';
import type { V_Context } from '../context.js';
import { contextOf } from '../internal/contexts.js';
import type { FileSystem, StreamOptions } from '../internal/filesystem.js';
import {
	_chmod,
	_chown,
	assertCanChown,
	assertOwner,
	assertWritable,
	InodeFlags,
	isBlockDevice,
	isCharacterDevice,
	type InodeLike,
} from '../internal/inode.js';
import type { Mount } from '../internal/mounts.js';
import '../polyfills.js';
import { validateFD } from '../utils.js';
import { cacheOf } from './vcache.js';
import type { VNode } from './vnode.js';

/** Default bytes per chunk for streamed reads, matching Node's default stream `highWaterMark` */
const streamChunkSize = 0x10000;

/**
 * @internal
 */
export class Handle {
	/** Current position */
	protected _position: number = 0;

	/**
	 * Get the current file position.
	 *
	 * We emulate the following bug mentioned in the Node documentation:
	 *
	 * On Linux, positional writes don't work when the file is opened in append mode.
	 * The kernel ignores the position argument and always appends the data to the end of the file.
	 * @returns The current file position.
	 */
	public get position(): number {
		return this.flag & c.O_APPEND ? this.inode.size : this._position;
	}

	public set position(value: number) {
		this._position = value;
	}

	/**
	 * The inode for the file. This is shared between all handles for the file via the vnode.
	 */
	public get inode(): InodeLike {
		return this.vnode.inode;
	}

	public get fs(): FileSystem {
		return this.vnode.fs;
	}

	/**
	 * Whether the file has changes which have not been written to the FS
	 */
	protected get dirty(): boolean {
		return this.vnode.dirty;
	}

	/**
	 * Whether the file is open or closed
	 */
	protected closed: boolean = false;

	/** How many descriptors refer to this open file */
	protected refs: number = 1;

	/** Take another reference to the open file */
	public ref(): this {
		if (this.closed) throw UV('EBADF', 'dup', this.path);
		this.refs++;
		return this;
	}

	public get isClosed(): boolean {
		return this.closed;
	}

	/**
	 * Creates a file handle for the vnode.
	 */
	public constructor(
		public readonly context: V_Context,
		public readonly path: string,
		public readonly internalPath: string,
		public readonly flag: number,
		public readonly vnode: VNode,
		public readonly mount?: Mount,
	) {}

	protected get _isSync(): boolean {
		return !!(this.flag & c.O_SYNC || this.inode.flags! & InodeFlags.Sync || this.fs.attributes.has('sync'));
	}

	/**
	 * Throws `EROFS` if the file system or the mount is read-only, where only the data of devices can be changed.
	 * @internal
	 */
	public assertWritable(syscall: string, data?: boolean): void {
		assertWritable(this.fs, data ? this.inode : undefined, { syscall, path: this.path }, this.mount);
	}

	/**
	 * Changes the type of the file, which is how special files like symbolic links are created.
	 * @internal
	 */
	public _setType(type: number): void {
		if (this.closed) throw UV('EBADF', 'chmod', this.path);
		this.vnode.metadataDirty = true;
		this.inode.mode = (this.inode.mode & ~c.S_IFMT) | (type & c.S_IFMT);
	}

	public [Symbol.dispose](): void {
		this.closeSync();
	}

	public syncSync(): void {
		if (this.closed) throw UV('EBADF', 'sync', this.path);

		if (!this.dirty) return;

		using _ = this.vnode.lockSync('rw');
		this.vnode.syncSync();
	}

	/**
	 * Default implementation maps to `syncSync`.
	 */
	public datasyncSync(): void {
		return this.syncSync();
	}

	/**
	 * Reports a failure to write cached changes while closing.
	 * Only handles that can write throw it, since the changes may not be theirs.
	 */
	protected closeFailed(error: unknown): void {
		if (this.flag & (c.O_WRONLY | c.O_RDWR)) throw error;
		warn(`Failed to write cached changes to ${this.path}: ${Error.isError(error) ? error.message : String(error)}`);
	}

	/** The handle is closed even if writing cached changes fails */
	public closeSync(): void {
		if (this.closed) throw UV('EBADF', 'close', this.path);
		try {
			this.syncSync();
		} catch (error) {
			this.closeFailed(error);
		} finally {
			if (--this.refs <= 0) this.disposeSync(true);
		}
	}

	/**
	 * Cleans up. This will *not* sync the file data to the FS
	 */
	protected disposeSync(force?: boolean): void {
		if (this.closed) throw UV('EBADF', 'close', this.path);
		if (this.dirty && !force) throw UV('EBUSY', 'close', this.path);

		this.closed = true;
		cacheOf(this.fs).unref(this.vnode);
	}

	public truncateSync(length: number): void {
		if (length < 0) throw UV('EINVAL', 'truncate', this.path);
		if (this.closed) throw UV('EBADF', 'truncate', this.path);
		if (!(this.flag & c.O_WRONLY || this.flag & c.O_RDWR)) throw UV('EBADF', 'truncate', this.path);
		this.assertWritable('truncate', true);
		if (this.inode.flags! & InodeFlags.Immutable) throw UV('EPERM', 'truncate', this.path);

		using _ = this.vnode.lockSync('rw');
		this.vnode.truncate(length);

		if (this._isSync) this.vnode.syncSync();
	}

	/**
	 * Write buffer to the file.
	 * @param buffer Uint8Array containing the data to write to the file.
	 * @param offset Offset in the buffer to start reading data from.
	 * @param length The amount of bytes to write to the file.
	 * @param position Offset from the beginning of the file where this data should be written.
	 * If position is null, the data will be written at the current position, which is then advanced.
	 * @returns bytes written
	 */
	public writeSync(buffer: Uint8Array, offset: number = 0, length: number = buffer.byteLength - offset, position?: number | null): number {
		if (this.closed) throw UV('EBADF', 'write', this.path);
		if (!(this.flag & c.O_WRONLY || this.flag & c.O_RDWR)) throw UV('EBADF', 'write', this.path);
		this.assertWritable('write', true);
		if (this.inode.flags! & InodeFlags.Immutable) throw UV('EPERM', 'write', this.path);

		using _ = this.vnode.lockSync('rw');

		const slice = buffer.subarray(offset, offset + length);
		const start = position ?? this.position;

		const count = this.vnode.writeSync(slice, start);
		if (position == null) this._position = start + count;

		if (this._isSync) this.vnode.syncSync();
		return count;
	}

	/**
	 * Read data from the file.
	 * @param buffer The buffer that the data will be written to.
	 * @param offset The offset within the buffer where writing will start.
	 * @param length An integer specifying the number of bytes to read.
	 * @param position An integer specifying where to begin reading from in the file.
	 * If position is null, data will be read from the current file position, which is then advanced.
	 * @returns number of bytes written
	 */
	public readSync(buffer: ArrayBufferView, offset: number = 0, length: number = buffer.byteLength - offset, position?: number | null): number {
		if (this.closed) throw UV('EBADF', 'read', this.path);
		if (this.flag & c.O_WRONLY) throw UV('EBADF', 'read', this.path);

		using _ = this.vnode.lockSync('ro');

		if (!(this.inode.flags! & InodeFlags.NoAtime) && !this.fs.attributes.has('no_atime') && !this.mount?.readonly) {
			this.vnode.metadataDirty = true;
			this.inode.atimeMs = Date.now();
		}

		const start = position ?? this._position;
		let end = start + length;
		if (!isCharacterDevice(this.inode) && !isBlockDevice(this.inode) && end > this.inode.size) {
			end = start + Math.max(this.inode.size - start, 0);
		}
		const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		const count = this.vnode.readSync(uint8.subarray(offset, offset + length), start, end);
		if (position == null) this._position = start + count;
		if (this._isSync) this.vnode.syncSync();
		return count;
	}

	public chmodSync(mode: number): void {
		if (this.closed) throw UV('EBADF', 'chmod', this.path);
		this.assertWritable('chmod');
		assertOwner(this.context, this.inode, { syscall: 'chmod', path: this.path });
		using _ = this.vnode.lockSync('rw');
		this.vnode.metadataDirty = true;
		_chmod(this.context, this.inode, mode);
		if (this._isSync) this.vnode.syncSync();
	}

	public chownSync(uid: number, gid: number): void {
		if (this.closed) throw UV('EBADF', 'chown', this.path);
		this.assertWritable('chown');
		assertCanChown(this.context, this.inode, uid, gid, { syscall: 'chown', path: this.path });
		using _ = this.vnode.lockSync('rw');
		this.vnode.metadataDirty = true;
		_chown(this.inode, uid, gid);
		if (this._isSync) this.vnode.syncSync();
	}

	/**
	 * Change the file timestamps of the file.
	 * @param atime in milliseconds, or `undefined` to leave it unchanged
	 * @param mtime in milliseconds, or `undefined` to leave it unchanged
	 */
	public utimesSync(atime: number | undefined, mtime: number | undefined): void {
		if (this.closed) throw UV('EBADF', 'utimes', this.path);
		if (atime === undefined && mtime === undefined) return;
		this.assertWritable('utimes');
		assertOwner(this.context, this.inode, { syscall: 'utimes', path: this.path });

		using _ = this.vnode.lockSync('rw');
		this.vnode.metadataDirty = true;
		if (atime !== undefined) this.inode.atimeMs = atime;
		if (mtime !== undefined) this.inode.mtimeMs = mtime;
		if (this._isSync) this.vnode.syncSync();
	}

	public async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}

	public async sync(): Promise<void> {
		if (this.closed) throw UV('EBADF', 'sync', this.path);

		if (!this.dirty) return;

		using _ = await this.vnode.lock('rw');
		await this.vnode.sync();
	}

	/**
	 * Default implementation maps to `sync`.
	 */
	public datasync(): Promise<void> {
		return this.sync();
	}

	/** The handle is closed even if writing cached changes fails */
	public async close(): Promise<void> {
		if (this.closed) throw UV('EBADF', 'close', this.path);
		try {
			await this.sync();
		} catch (error) {
			this.closeFailed(error);
		} finally {
			if (--this.refs <= 0) this.dispose(true);
		}
	}

	/**
	 * Cleans up. This will *not* sync the file data to the FS
	 */
	protected dispose(force?: boolean): void {
		if (this.closed) throw UV('EBADF', 'close', this.path);
		if (this.dirty && !force) throw UV('EBUSY', 'close', this.path);

		this.closed = true;
		cacheOf(this.fs).unref(this.vnode);
	}

	public stat(): InodeLike {
		if (this.closed) throw UV('EBADF', 'stat', this.path);

		return this.inode;
	}

	public async truncate(length: number): Promise<void> {
		if (length < 0) throw UV('EINVAL', 'truncate', this.path);
		if (this.closed) throw UV('EBADF', 'truncate', this.path);
		if (!(this.flag & c.O_WRONLY || this.flag & c.O_RDWR)) throw UV('EBADF', 'truncate', this.path);
		this.assertWritable('truncate', true);
		if (this.inode.flags! & InodeFlags.Immutable) throw UV('EPERM', 'truncate', this.path);

		using _ = await this.vnode.lock('rw');
		this.vnode.truncate(length);

		if (this._isSync) await this.vnode.sync();
	}

	/**
	 * Write buffer to the file.
	 * @param buffer Uint8Array containing the data to write to the file.
	 * @param offset Offset in the buffer to start reading data from.
	 * @param length The amount of bytes to write to the file.
	 * @param position Offset from the beginning of the file where this data should be written.
	 * If position is null, the data will be written at the current position, which is then advanced.
	 * @returns bytes written
	 */
	public async write(
		buffer: Uint8Array,
		offset: number = 0,
		length: number = buffer.byteLength - offset,
		position?: number | null,
	): Promise<number> {
		if (this.closed) throw UV('EBADF', 'write', this.path);
		if (!(this.flag & c.O_WRONLY || this.flag & c.O_RDWR)) throw UV('EBADF', 'write', this.path);
		this.assertWritable('write', true);
		if (this.inode.flags! & InodeFlags.Immutable) throw UV('EPERM', 'write', this.path);

		using _ = await this.vnode.lock('rw');

		const slice = buffer.subarray(offset, offset + length);
		const start = position ?? this.position;

		const count = await this.vnode.write(slice, start);
		if (position == null) this._position = start + count;

		if (this._isSync) await this.vnode.sync();
		return count;
	}

	/**
	 * Read data from the file.
	 * @param buffer The buffer that the data will be written to.
	 * @param offset The offset within the buffer where writing will start.
	 * @param length An integer specifying the number of bytes to read.
	 * @param position An integer specifying where to begin reading from in the file.
	 * If position is null, data will be read from the current file position, which is then advanced.
	 * @returns number of bytes written
	 */
	public async read(
		buffer: ArrayBufferView,
		offset: number = 0,
		length: number = buffer.byteLength - offset,
		position?: number | null,
	): Promise<number> {
		if (this.closed) throw UV('EBADF', 'read', this.path);
		if (this.flag & c.O_WRONLY) throw UV('EBADF', 'read', this.path);

		using _ = await this.vnode.lock('ro');

		if (!(this.inode.flags! & InodeFlags.NoAtime) && !this.fs.attributes.has('no_atime') && !this.mount?.readonly) {
			this.vnode.metadataDirty = true;
			this.inode.atimeMs = Date.now();
		}

		const start = position ?? this._position;
		let end = start + length;
		if (!isCharacterDevice(this.inode) && !isBlockDevice(this.inode) && end > this.inode.size) {
			end = start + Math.max(this.inode.size - start, 0);
		}
		const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		const count = await this.vnode.read(uint8.subarray(offset, offset + length), start, end);
		if (position == null) this._position = start + count;
		if (this._isSync) await this.vnode.sync();
		return count;
	}

	public async chmod(mode: number): Promise<void> {
		if (this.closed) throw UV('EBADF', 'chmod', this.path);
		this.assertWritable('chmod');
		assertOwner(this.context, this.inode, { syscall: 'chmod', path: this.path });
		using _ = await this.vnode.lock('rw');
		this.vnode.metadataDirty = true;
		_chmod(this.context, this.inode, mode);
		if (this._isSync) await this.vnode.sync();
	}

	public async chown(uid: number, gid: number): Promise<void> {
		if (this.closed) throw UV('EBADF', 'chown', this.path);
		this.assertWritable('chown');
		assertCanChown(this.context, this.inode, uid, gid, { syscall: 'chown', path: this.path });
		using _ = await this.vnode.lock('rw');
		this.vnode.metadataDirty = true;
		_chown(this.inode, uid, gid);
		if (this._isSync) await this.vnode.sync();
	}

	/**
	 * Change the file timestamps of the file.
	 * @param atime in milliseconds, or `undefined` to leave it unchanged
	 * @param mtime in milliseconds, or `undefined` to leave it unchanged
	 */
	public async utimes(atime: number | undefined, mtime: number | undefined): Promise<void> {
		if (this.closed) throw UV('EBADF', 'utimes', this.path);
		if (atime === undefined && mtime === undefined) return;
		this.assertWritable('utimes');
		assertOwner(this.context, this.inode, { syscall: 'utimes', path: this.path });

		using _ = await this.vnode.lock('rw');
		this.vnode.metadataDirty = true;
		if (atime !== undefined) this.inode.atimeMs = atime;
		if (mtime !== undefined) this.inode.mtimeMs = mtime;
		if (this._isSync) await this.vnode.sync();
	}

	/**
	 * Create a stream for reading the file from `start`, or from the current position (which is then advanced) if not given.
	 */
	public streamRead(options: StreamOptions): ReadableStream {
		if (this.closed) throw UV('EBADF', 'streamRead', this.path);

		const handle = this;
		const { chunkSize = streamChunkSize } = options;
		let position = options.start;
		let remaining = options.end === undefined ? Infinity : options.end - (options.start ?? 0);

		return new ReadableStream({
			async pull(controller) {
				const size = Math.min(chunkSize, remaining);
				const buffer = new Uint8Array(Math.max(size, 0));
				const bytesRead = size > 0 ? await handle.read(buffer, 0, size, position ?? null) : 0;

				if (!bytesRead) {
					controller.close();
					return;
				}

				if (position !== undefined) position += bytesRead;
				remaining -= bytesRead;
				controller.enqueue(buffer.subarray(0, bytesRead));
			},
			type: 'bytes',
		});
	}

	/**
	 * Create a stream for writing the file at `start`, or at the current position (which is then advanced) if not given.
	 * Chunks are written to the vnode's cache, then synced when the stream is closed.
	 * @todo Don't repeat ourselves with the implementation in `FileSystem`
	 */
	public streamWrite(options: StreamOptions): WritableStream {
		if (this.closed) throw UV('EBADF', 'write', this.path);
		if (this.inode.flags! & InodeFlags.Immutable) throw UV('EPERM', 'write', this.path);
		this.assertWritable('write', true);

		const handle = this;
		const { vnode } = this;
		let position = options.start;
		return new WritableStream<Uint8Array>({
			async write(chunk, controller) {
				try {
					for (let written = 0; written < chunk.byteLength;) {
						const count = await handle.write(chunk, written, chunk.byteLength - written, position ?? null);
						if (!count) throw UV('EIO', 'write', handle.path);
						written += count;
						if (position !== undefined) position += count;
					}
				} catch (error) {
					controller.error(error);
				}
			},
			async close() {
				using _ = await vnode.lock('rw');
				await vnode.sync();
			},
		});
	}
}

// descriptors

/**
 * Give an open file a descriptor
 * @internal @hidden
 */
export function toFD(file: Handle, $: V_Context = file.context): number {
	const map = contextOf($).descriptors;
	let fd = 0;
	while (map.has(fd)) fd++;
	map.set(fd, file);
	return fd;
}

/**
 * @internal @hidden
 */
export function fromFD($: V_Context, fd: number): Handle {
	validateFD(fd);
	const map = contextOf($).descriptors;
	const value = map.get(fd);
	if (!value) throw withErrno('EBADF');
	return value;
}

export function deleteFD($: V_Context, fd: number): boolean {
	return contextOf($).descriptors.delete(fd);
}

/**
 * Give an open file another descriptor
 * @internal @hidden
 */
export function dupFD($: V_Context, fd: number): number {
	return toFD(fromFD($, fd).ref(), $);
}
