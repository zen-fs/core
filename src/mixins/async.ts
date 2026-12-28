// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import type { Semaphore } from 'kerium/locks';
import { debug, err, warn } from 'kerium/log';
import { AsyncQueue } from 'utilium/async-queue';
import { S_IFDIR, S_IFREG } from '../constants.js';
import type { CacheOption, CreationOptions, FileSystem, StreamOptions } from '../internal/filesystem.js';
import { cacheSize, configureCache } from '../internal/filesystem.js';
import { isDirectory, type InodeLike } from '../internal/inode.js';
import { join } from '../path.js';
import { AsyncCache } from './async_cache.js';
import { _asyncFSKeys, type _SyncFSKeys, type AsyncFSMethods, type Mixin } from './shared.js';

/**
 * @internal
 * @category Internals
 */
export type AsyncOperation = {
	[K in keyof AsyncFSMethods]: [K, ...Parameters<FileSystem[K]>];
}[keyof AsyncFSMethods];

/**
 * @internal
 * @category Internals
 */
export interface AsyncMixin extends Pick<FileSystem, Exclude<_SyncFSKeys, 'existsSync'>> {
	/** Restrict how many files are loaded into the cache at once @internal @protected */
	_cacheSemaphore?: Semaphore;

	/** Used for synchronous operations. @internal @protected */
	_cache?: AsyncCache;

	ready(): Promise<void>;

	sync(): Promise<void>;
}

/**
 * Whether the stack of `error` has a patched method or `key`'s sync method below the innermost patched method.
 */
function isInLoop(key: string, error: Error = new Error()): boolean {
	return new RegExp(`__patched__[^]*(__patched__|\\b${key}Sync\\b)`).test(error.stack ?? '');
}

/**
 * Whether the stack has a queued replay below the innermost patched method.
 */
function isReplay(): boolean {
	return /__patched__[^]*__replay__/.test(new Error().stack ?? '');
}

function errorMessage(error: unknown): string {
	return Error.isError(error) ? error.message : String(error);
}

/**
 * Async() implements synchronous methods on an asynchronous file system
 *
 * Synchronous methods use a cache of the file system, and changes they make are sent to the backend in the background.
 * Every file's metadata is cached when the file system is ready, along with as much data as the `cache` option allows.
 * Data is evicted when the cache is full, least recently used first.
 * Reading data that is not cached throws `EAGAIN` and loads it in the background.
 * Reading all of a file asynchronously also caches its data.
 * Disabling the cache makes synchronous methods throw `ENOTSUP`.
 * @category Internals
 */
export function Async<const T extends abstract new (...args: any[]) => FileSystem>(FS: T): Mixin<T, AsyncMixin> {
	abstract class AsyncFS extends FS implements AsyncMixin {
		/** Backend updates made by sync methods, whose first failure is thrown by the next `sync` */
		private queue = new AsyncQueue();

		/** The async methods before patching, which do not update the cache */
		private _unpatched = {} as AsyncFSMethods;

		protected _async(thunk: () => Promise<unknown>) {
			this.queue.defer(async function __replay__() {
				await thunk();
			});
		}

		private _isInitialized: boolean = false;
		/** Tracks how many updates to the cache we skipped during initialization */
		private _skippedCacheUpdates: number = 0;

		/** The size limit of the cache in bytes, or `false` if it is disabled */
		private _cacheSize: number | false = Infinity;

		/** The cache used for synchronous operations, once it has been created by `ready` */
		_cache?: AsyncCache;

		/** Files whose data is being loaded into the cache */
		private _loading = new Map<string, Promise<void>>();

		/** Changes the size of the cache, evicting data if it shrinks. Enabling a disabled cache loads it at the next `ready`. */
		public [configureCache](option: CacheOption): void {
			const size = cacheSize(option);
			this._cacheSize = size;

			if (size === false) {
				this._cache = undefined;
				this._isInitialized = false;
			} else if (this._cache) this._cache.maxSize = size;
		}

		public constructor(...args: any[]) {
			super(...args);
			this.queue.addEventListener('error', event => {
				const { error } = event as ErrorEvent;
				err('Async: deferred backend update failed: ' + errorMessage(error));
				if (Error.isError(error) && error.stack) debug(error.stack);
			});
			this._patchAsync();
		}

		public async ready(): Promise<void> {
			await super.ready();
			if (this._isInitialized || this._cacheSize === false) return;
			await this.queue.settled();

			const cache = new AsyncCache(this._cacheSize);
			await this._preload(cache, '/', { reserved: 0 });
			this._cache = cache;
			debug(`Skipped ${this._skippedCacheUpdates} updates to the cache during initialization`);
			this._isInitialized = true;
		}

		/**
		 * Caches the metadata of `path` and everything in it, and the data of files while there is room.
		 * @param space Bytes reserved for data being loaded, since files are loaded concurrently
		 */
		private async _preload(cache: AsyncCache, path: string, space: { reserved: number }): Promise<void> {
			const stats = await this._unpatched.stat(path);
			cache.add(path, stats);

			if (isDirectory(stats)) {
				const names = await this._unpatched.readdir(path);
				await Promise.all(names.map(name => this._preload(cache, join(path, name), space)));
				return;
			}

			if (!stats.size || cache.totalSize + space.reserved + stats.size > cache.maxSize) return;
			space.reserved += stats.size;
			try {
				using _ = (await this._cacheSemaphore?.get()) || { [Symbol.dispose]() {} };
				const version = cache.version(path);
				const data = new Uint8Array(stats.size);
				await this._unpatched.read(path, data, 0, stats.size);
				cache.load(path, data, version);
			} finally {
				space.reserved -= stats.size;
			}
		}

		/** Loads a file's data into the cache in the background, after queued changes are written */
		private _load(path: string): void {
			if (this._loading.has(path)) return;

			const load = async () => {
				await this.queue.settled();
				const cache = this._cache;
				if (!cache?.hasPath(path)) return;
				const version = cache.version(path);
				const { size } = cache.stat(path);
				const data = new Uint8Array(size);
				await this._unpatched.read(path, data, 0, size);
				cache.load(path, data, version);
			};

			const promise = load()
				.catch((error: unknown) => void warn(`Async: failed to load ${path}: ${errorMessage(error)}`))
				.finally(() => this._loading.delete(path));
			this._loading.set(path, promise);
		}

		protected checkSync(): asserts this is { _cache: AsyncCache } {
			if (this._cacheSize === false) throw withErrno('ENOTSUP', 'The cache for synchronous operations is disabled for this file system');
			if (!this._isInitialized || !this._cache) throw withErrno('EAGAIN', 'The cache for synchronous operations has not been loaded yet');
		}

		public renameSync(oldPath: string, newPath: string): void {
			this.checkSync();
			this._cache.rename(oldPath, newPath);
			this._async(() => this._unpatched.rename(oldPath, newPath));
		}

		public statSync(path: string): InodeLike {
			this.checkSync();
			return this._cache.stat(path);
		}

		public touchSync(path: string, metadata: InodeLike): void {
			this.checkSync();
			this._cache.touch(path, metadata);
			this._async(() => this._unpatched.touch(path, metadata));
		}

		public createFileSync(path: string, options: CreationOptions): InodeLike {
			this.checkSync();
			const inode = this._cache.create(path, options, S_IFREG);
			this._async(() => this._unpatched.createFile(path, options));
			return inode;
		}

		public unlinkSync(path: string): void {
			this.checkSync();
			this._cache.remove(path, false);
			this._async(() => this._unpatched.unlink(path));
		}

		public rmdirSync(path: string): void {
			this.checkSync();
			this._cache.remove(path, true);
			this._async(() => this._unpatched.rmdir(path));
		}

		public mkdirSync(path: string, options: CreationOptions): InodeLike {
			this.checkSync();
			const inode = this._cache.create(path, options, S_IFDIR);
			this._async(() => this._unpatched.mkdir(path, options));
			return inode;
		}

		public readdirSync(path: string): string[] {
			this.checkSync();
			return this._cache.readdir(path);
		}

		public linkSync(srcpath: string, dstpath: string): void {
			this.checkSync();
			this._cache.link(srcpath, dstpath);
			this._async(() => this._unpatched.link(srcpath, dstpath));
		}

		public async sync(): Promise<void> {
			await this.queue.settled();
			this.queue.throwIfError();
		}

		/** Note this can only report failures of queued operations that have already finished */
		public syncSync(): void {
			this.checkSync();
			this.queue.throwIfError();
		}

		public existsSync(path: string): boolean {
			this.checkSync();
			return this._cache.hasPath(path);
		}

		/** Throws `EAGAIN` and loads the data in the background if it is not cached */
		public readSync(path: string, buffer: Uint8Array, start: number, end: number): number {
			this.checkSync();
			const count = this._cache.read(path, buffer, start, end);
			if (count !== undefined) return count;

			if (this._cache.stat(path).size > this._cache.maxSize) throw withErrno('ENOTSUP', 'The file is larger than the cache');
			this._load(path);
			throw withErrno('EAGAIN', 'The data is not cached and is being loaded');
		}

		public writeSync(path: string, buffer: Uint8Array, offset: number): number {
			this.checkSync();
			const data = buffer.slice();
			this._cache.write(path, data, offset);
			this._async(() => this._unpatched.write(path, data, offset));
			return data.byteLength;
		}

		public streamWrite(path: string, options: StreamOptions): WritableStream {
			const writer = super.streamWrite(path, options).getWriter();
			let position = options.start ?? 0;

			return new WritableStream({
				write: async (chunk: Uint8Array, controller) => {
					try {
						await writer.write(chunk);
					} catch (error) {
						controller.error(error);
						return;
					}
					if (this._isInitialized) this._cache?.write(path, chunk, position);
					position += chunk.byteLength;
				},
				close: () => writer.close(),
				abort: reason => writer.abort(reason),
			});
		}

		/** @internal @protected */
		_cacheSemaphore?: Semaphore;

		/** Applies a change made by an async method to the cache */
		// oxlint-disable-next-line no-unused-private-class-members
		private _apply(key: (typeof _asyncFSKeys)[number], args: any[], result: unknown): void {
			const cache = this._cache!;
			switch (key) {
				case 'rename':
					return cache.rename(args[0], args[1]);
				case 'touch':
					return cache.touch(args[0], args[1]);
				case 'createFile':
				case 'mkdir':
					return cache.add(args[0], result as InodeLike);
				case 'unlink':
					return cache.remove(args[0], false);
				case 'rmdir':
					return cache.remove(args[0], true);
				case 'link':
					return cache.link(args[0], args[1]);
				case 'write':
					return cache.write(args[0], (args[1] as Uint8Array).subarray(0, result as number), args[2]);
			}
		}

		/**
		 * @internal
		 * Patch all async methods to wait for queued operations,
		 * and methods that change the file system to also update the cache unless called from themselves (either sync or async)
		 */
		private _patchAsync(): void {
			const reads = ['read', 'readdir', 'stat', 'exists', 'sync', 'ioctl'];

			for (const key of _asyncFSKeys) {
				// TS does not narrow the union based on the key
				const originalMethod = this[key].bind(this) as (...args: unknown[]) => Promise<unknown>;

				const fn = async function __patched__(this: AsyncFS, ...args: unknown[]) {
					if (this.queue.size && !isReplay()) await this.queue.settled();

					const cache = key == 'read' && this._isInitialized ? this._cache : undefined;
					const version = cache?.hasPath(args[0] as string) ? cache.version(args[0] as string) : undefined;

					const result = await originalMethod(...args);

					if (version !== undefined && !args[2])
						cache!.fill(args[0] as string, (args[1] as Uint8Array).subarray(0, result as number), version);

					if (reads.includes(key) || isInLoop(key)) return result;

					if (!this._isInitialized || !this._cache) {
						this._skippedCacheUpdates++;
						return result;
					}

					try {
						this._apply(key, args, result);
					} catch (e: any) {
						if (isInLoop(key, e)) return result;
						e.message += ' (Out of sync!)';
						throw err(e);
					}
					return result;
				};

				Object.defineProperty(fn, 'name', { get: () => key });

				(this._unpatched as any)[key] = originalMethod;
				(this as any)[key] = fn;
			}

			debug(`Async: patched ${_asyncFSKeys.length} methods`);
		}
	}

	return AsyncFS;
}
