// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import { parseBytes } from 'utilium';
import type { UsageInfo } from '../internal/filesystem.js';
import { size_max } from '../constants.js';
import type { Backend } from './backend.js';
import { StoreFS } from './store/fs.js';
import { SyncMapTransaction, type SyncMapStore } from './store/map.js';
import type { StoreFlag } from './store/store.js';

/** Bytes counted for each key, in addition to its data */
const keySize = 8;

/**
 * A simple in-memory store.
 * Data is kept and read as views, and grows with spare capacity so appending is cheap.
 * Writes that would take it past `maxSize` throw `ENOSPC`.
 * @category Stores and Transactions
 */
export class InMemoryStore extends Map<bigint, Uint8Array> implements SyncMapStore {
	public readonly flags: readonly StoreFlag[] = ['partial'];

	public readonly name: string = 'tmpfs';

	/** `TMPFS_MAGIC` */
	public readonly type: number = 0x01021994;

	/** Buffers allocated by the store, whose spare capacity it can grow into */
	#owned = new WeakSet<ArrayBufferLike>();

	#bytes = 0;

	public constructor(
		public readonly maxSize: number = size_max,
		public readonly label?: string,
	) {
		super();
	}

	public get(id: bigint, offset: number = 0, end?: number): Uint8Array | undefined {
		return super.get(id)?.subarray(offset, end);
	}

	/**
	 * Accounts for a change in size, throwing `ENOSPC` if the store would exceed `maxSize`.
	 * @param previous The size of the existing data, or `undefined` for a new key
	 */
	#resize(previous: number | undefined, size: number): void {
		const bytes = this.#bytes + size - (previous ?? -keySize);
		if (bytes > this.maxSize && bytes > this.#bytes) throw withErrno('ENOSPC');
		this.#bytes = bytes;
	}

	public set(id: bigint, data: Uint8Array, offset?: number): this {
		const previous = super.get(id)?.byteLength;

		if (offset === undefined) {
			this.#resize(previous, data.byteLength);
			return super.set(id, data);
		}

		const existing = super.get(id) ?? new Uint8Array();
		const end = offset + data.byteLength;

		if (previous !== undefined && end <= existing.byteLength) {
			existing.set(data, offset);
			return this;
		}

		this.#resize(previous, end);

		let grown: Uint8Array;
		if (this.#owned.has(existing.buffer) && end <= existing.buffer.byteLength - existing.byteOffset) {
			grown = new Uint8Array(existing.buffer, existing.byteOffset, end);
			grown.fill(0, existing.byteLength, offset);
		} else {
			grown = new Uint8Array(new ArrayBuffer(Math.max(end, existing.byteLength * 2)), 0, end);
			this.#owned.add(grown.buffer);
			grown.set(existing);
		}
		grown.set(data, offset);
		return super.set(id, grown);
	}

	public delete(id: bigint): boolean {
		const previous = super.get(id)?.byteLength;
		if (previous === undefined) return false;
		this.#bytes -= previous + keySize;
		return super.delete(id);
	}

	public clear(): void {
		this.#bytes = 0;
		super.clear();
	}

	public async sync(): Promise<void> {}

	public transaction(): SyncMapTransaction {
		return new SyncMapTransaction(this);
	}

	/** The size of the stored data, in bytes, with each key counted as 8 bytes */
	public get bytes(): number {
		return this.#bytes;
	}

	public usage(): UsageInfo {
		return {
			totalSpace: this.maxSize,
			freeSpace: this.maxSize - this.bytes,
		};
	}
}

/**
 * Options for an in-memory backend
 * @category Backends and Configuration
 */
export interface InMemoryOptions {
	/**
	 * The maximum size of the store, in bytes or as a size like `512 MiB`, where units are powers of 1024.
	 * Defaults to 4 GiB.
	 */
	maxSize?: number | string;

	/** The label to use for the store and file system */
	label?: string;
}

function parseMaxSize(maxSize: number | string | undefined): number | undefined {
	if (typeof maxSize != 'string') return maxSize;
	const bytes = parseBytes(maxSize);
	if (bytes === null) throw withErrno('EINVAL', 'Invalid maxSize: ' + maxSize);
	return Number(bytes);
}

const _InMemory = {
	name: 'InMemory',
	options: {
		maxSize: { type: ['number', 'string'], required: false },
		label: { type: 'string', required: false },
	},
	create({ maxSize, label }: InMemoryOptions) {
		const fs = new StoreFS(new InMemoryStore(parseMaxSize(maxSize), label));
		fs.checkRootSync();
		return fs;
	},
} as const satisfies Backend<StoreFS<InMemoryStore>, InMemoryOptions>;
type _InMemory = typeof _InMemory;
/**
 * A backend that uses an in-memory store for storing data
 * @category Backends and Configuration
 */
export interface InMemory extends _InMemory {}

/**
 * A simple in-memory file system backed by an InMemoryStore.
 * Files are not persisted across page loads.
 * @category Backends and Configuration
 */
export const InMemory: InMemory = _InMemory;
