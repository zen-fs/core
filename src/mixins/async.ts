// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import type { Semaphore } from 'kerium/locks';
import { crit, debug, err } from 'kerium/log';
import { AsyncQueue } from 'utilium/async-queue';
import { InMemory, type InMemoryStore } from '../backends/memory.js';
import { StoreFS } from '../backends/store/fs.js';
import type { CacheOption, CreationOptions, FileSystem, StreamOptions } from '../internal/filesystem.js';
import { configureCache } from '../internal/filesystem.js';
import { isDirectory, type InodeLike } from '../internal/inode.js';
import type { IoctlContext } from '../internal/ioctl.js';
import { join } from '../path.js';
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
	/** Restrict how many files can be copied across at once @internal @protected */
	_crossCopySemaphore?: Semaphore;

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

/**
 * Async() implements synchronous methods on an asynchronous file system
 *
 * An in-memory file system is used as a cache, which is configured with the `cache` option.
 * Disabling it makes synchronous methods throw `ENOTSUP`.
 *
 * Synchronous methods on an asynchronous FS are implemented by performing operations over the in-memory copy,
 * while asynchronously pipelining them to the backing store.
 * During loading, the contents of the async file system are preloaded into the synchronous store.
 * @category Internals
 */
export function Async<const T extends abstract new (...args: any[]) => FileSystem>(FS: T): Mixin<T, AsyncMixin> {
	abstract class AsyncFS extends FS implements AsyncMixin {
		/** Backend updates made by sync methods, whose first failure is thrown by the next `sync` */
		private queue = new AsyncQueue();

		/** The async methods before patching, which do not update the sync cache */
		private _unpatched = {} as AsyncFSMethods;

		protected _async(thunk: () => Promise<unknown>) {
			this.queue.defer(async function __replay__() {
				await thunk();
			});
		}

		private _isInitialized: boolean = false;
		/** Tracks how many updates to the sync. cache we skipped during initialization */
		private _skippedCacheUpdates: number = 0;

		/** The size limit of the cache, `true` for no limit, or `false` if it is disabled */
		private _cacheOption: string | number | boolean = true;

		private _cache?: StoreFS<InMemoryStore>;

		private _createCache(): StoreFS<InMemoryStore> {
			const maxSize = typeof this._cacheOption == 'boolean' ? undefined : this._cacheOption;
			return InMemory.create({ label: 'cache:' + (this.label || this.name), maxSize });
		}

		/** The cache used for synchronous operations, if it is enabled */
		protected get _sync(): StoreFS<InMemoryStore> | undefined {
			if (this._cacheOption === false) return;
			return (this._cache ??= this._createCache());
		}

		/** Replaces the cache, which is loaded by the next `ready` */
		public [configureCache](option: CacheOption): void {
			const normalized = option || false;
			if (normalized === this._cacheOption) return;
			this._cacheOption = normalized;
			this._cache = normalized === false ? undefined : this._createCache();
			this._isInitialized = false;
		}

		public constructor(...args: any[]) {
			super(...args);
			this.queue.addEventListener('error', event => {
				const { error } = event as ErrorEvent;
				const isError = Error.isError(error);
				err('Async: deferred backend update failed: ' + (isError ? error.message : String(error)));
				if (isError && error.stack) debug(error.stack);
			});
			this._patchAsync();
		}

		public async ready(): Promise<void> {
			await super.ready();
			const cache = this._sync;
			if (this._isInitialized || !cache) return;
			await this.queue.settled();

			await cache.ready();

			// optimization: for 2 storeFS', we copy at a lower abstraction level.
			if (this instanceof StoreFS) {
				const sync = cache.transaction();
				const async = this.transaction();

				const promises = [];
				for (const key of await async.keys()) {
					promises.push(async.get(key).then(data => sync.setSync(key, data!)));
				}

				await Promise.all(promises);
				sync.commitSync();

				this._isInitialized = true;
				return;
			}

			try {
				await this.crossCopy('/');
				debug(`Skipped ${this._skippedCacheUpdates} updates to the sync cache during initialization`);
				this._isInitialized = true;
			} catch (e: any) {
				this._isInitialized = false;
				throw crit(e);
			}
		}

		protected checkSync(): asserts this is { _sync: StoreFS<InMemoryStore> } {
			if (!this._sync) throw withErrno('ENOTSUP', 'The cache for synchronous operations is disabled for this file system');
			if (!this._isInitialized) throw withErrno('EAGAIN', 'The cache for synchronous operations has not been loaded yet');
		}

		public renameSync(oldPath: string, newPath: string): void {
			this.checkSync();
			this._sync.renameSync(oldPath, newPath);
			this._async(() => this._unpatched.rename(oldPath, newPath));
		}

		public statSync(path: string): InodeLike {
			this.checkSync();
			return this._sync.statSync(path);
		}

		public touchSync(path: string, metadata: InodeLike): void {
			this.checkSync();
			this._sync.touchSync(path, metadata);
			this._async(() => this._unpatched.touch(path, metadata));
		}

		public createFileSync(path: string, options: CreationOptions): InodeLike {
			this.checkSync();
			const result = this._sync.createFileSync(path, options);
			this._async(() => this._unpatched.createFile(path, options));
			return result;
		}

		public unlinkSync(path: string): void {
			this.checkSync();
			this._sync.unlinkSync(path);
			this._async(() => this._unpatched.unlink(path));
		}

		public rmdirSync(path: string): void {
			this.checkSync();
			this._sync.rmdirSync(path);
			this._async(() => this._unpatched.rmdir(path));
		}

		public mkdirSync(path: string, options: CreationOptions): InodeLike {
			this.checkSync();
			const result = this._sync.mkdirSync(path, options);
			this._async(() => this._unpatched.mkdir(path, options));
			return result;
		}

		public readdirSync(path: string): string[] {
			this.checkSync();
			return this._sync.readdirSync(path);
		}

		public linkSync(srcpath: string, dstpath: string): void {
			this.checkSync();
			this._sync.linkSync(srcpath, dstpath);
			this._async(() => this._unpatched.link(srcpath, dstpath));
		}

		public async sync(): Promise<void> {
			this._sync?.syncSync();
			await this.queue.settled();
			this.queue.throwIfError();
		}

		/** Note this can only report failures of queued operations that have already finished */
		public syncSync(): void {
			this.checkSync();
			this._sync.syncSync();
			this.queue.throwIfError();
		}

		public existsSync(path: string): boolean {
			this.checkSync();
			return this._sync.existsSync(path);
		}

		public readSync(path: string, buffer: Uint8Array, offset: number, end: number): number {
			this.checkSync();
			return this._sync.readSync(path, buffer, offset, end);
		}

		public writeSync(path: string, buffer: Uint8Array, offset: number): number {
			this.checkSync();
			const count = this._sync.writeSync(path, buffer, offset);
			const written = buffer.subarray(0, count);
			this._async(() => this._unpatched.write(path, written, offset));
			return count;
		}

		public ioctlSync(context: IoctlContext, command: number, ...args: any[]) {
			this.checkSync();
			return this._sync.ioctlSync(context, command, ...args);
		}

		public streamWrite(path: string, options: StreamOptions): WritableStream {
			this.checkSync();
			const sync = this._sync.streamWrite(path, options).getWriter();
			const async = super.streamWrite(path, options).getWriter();

			return new WritableStream({
				async write(chunk, controller) {
					await Promise.all([sync.write(chunk), async.write(chunk)]).catch(controller.error.bind(controller));
				},
				async close() {
					await Promise.all([sync.close(), async.close()]);
				},
				async abort(reason) {
					await Promise.all([sync.abort(reason), async.abort(reason)]);
				},
			});
		}

		/** @internal @protected */
		_crossCopySemaphore?: Semaphore;

		/** @internal */
		protected async crossCopy(path: string): Promise<void> {
			const cache = this._sync;
			if (!cache) return;
			const stats = await this.stat(path);
			if (!isDirectory(stats)) {
				using _ = (await this._crossCopySemaphore?.get()) || { [Symbol.dispose]() {} };
				cache.createFileSync(path, stats);
				const buffer = new Uint8Array(stats.size);
				await this.read(path, buffer, 0, stats.size);
				cache.writeSync(path, buffer, 0);
				cache.touchSync(path, stats);
				return;
			}
			if (path !== '/') {
				cache.mkdirSync(path, stats);
				cache.touchSync(path, stats);
			}
			const promises = [];
			for (const file of await this.readdir(path)) {
				promises.push(this.crossCopy(join(path, file)));
			}
			await Promise.all(promises);
		}

		/**
		 * @internal
		 * Patch all async methods to wait for queued operations,
		 * and methods that change the file system to also call their synchronous counterparts unless called from themselves (either sync or async)
		 */
		private _patchAsync(): void {
			const reads = ['read', 'readdir', 'stat', 'exists'];

			for (const key of _asyncFSKeys) {
				// TS does not narrow the union based on the key
				const originalMethod = this[key].bind(this) as (...args: unknown[]) => Promise<unknown>;

				const fn = async function __patched__(this: AsyncFS, ...args: unknown[]) {
					if (this.queue.size && !isReplay()) await this.queue.settled();

					const result = await originalMethod(...args);

					if (reads.includes(key) || isInLoop(key)) return result;

					if (!this._isInitialized) {
						this._skippedCacheUpdates++;
						return result;
					}

					try {
						// @ts-expect-error 2556 - The type of `args` is not narrowed
						this._sync?.[`${key}Sync`]?.(...args);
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
