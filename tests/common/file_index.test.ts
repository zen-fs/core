// SPDX-License-Identifier: LGPL-3.0-or-later
import { Index, IndexFS, Inode, type InodeJSON } from '@zenfs/core';
import { withErrno } from 'kerium';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

/** Build an index with `n` file entries, using IDs 2..2n+1 */
function buildIndex(n: number): Index {
	const index = new Index();
	index.set('/', new Inode({ ino: 0n, data: 1n, mode: 0o40755, nlink: 1 }));
	for (let i = 0; i < n; i++) {
		const ino = BigInt(2 * i + 2);
		index.set(`/f${i}`, new Inode({ ino, data: ino + 1n, mode: 0o100644, nlink: 1 }));
	}
	return index;
}

/** Calls `fn` with `depth` extra frames on the stack */
function atDepth<T>(depth: number, fn: () => T): T {
	return depth > 0 ? atDepth(depth - 1, fn) : fn();
}

suite('Index', () => {
	test('_alloc returns an unused ID', () => {
		const index = buildIndex(10);
		assert.equal(index._alloc(), 22n);
	});

	test('_alloc does not re-use IDs', () => {
		const index = buildIndex(10);
		const ids = new Set<bigint>();

		for (let i = 0; i < 100; i++) {
			const id = index._alloc();
			assert.equal(index.getByID(id), undefined, `\`_alloc\` returned in-use ID ${id}`);
			assert(!ids.has(id), `\`_alloc\` returned duplicate ID ${id}`);
			ids.add(id);
		}
	});

	test('loads indexes with numeric IDs #233', () => {
		const index = Index.parse(
			JSON.stringify({
				version: 1,
				entries: {
					'/': { ino: 7, mode: 0o40755, nlink: 1 },
					'/file': { ino: 5, data: 6, mode: 0o100644, nlink: 1 },
				},
			}),
		);
		assert.equal(index.get('/')!.ino, 0n);
		assert.equal(index.get('/file')!.ino, 5n);
		assert.equal(index.get('/file')!.data, 6n);
		assert.equal(index.toJSON().entries['/file'].ino, 5);
	});

	test('directoryEntries follows set and delete', () => {
		const index = buildIndex(2);
		index.set('/dir', new Inode({ ino: 10n, data: 11n, mode: 0o40755, nlink: 1 }));
		index.set('/dir/a', new Inode({ ino: 12n, data: 13n, mode: 0o100644, nlink: 1 }));
		index.set('/dir/a', new Inode({ ino: 14n, data: 15n, mode: 0o100644, nlink: 1 }));
		index.delete('/f0');
		index.delete('/f0');

		assert.deepEqual(index.directoryEntries('/'), { f1: 4n, dir: 10n });
		assert.deepEqual(index.directoryEntries('/dir'), { a: 14n });
		assert.deepEqual(
			index.directories(),
			new Map([
				['/', { f1: 4n, dir: 10n }],
				['/dir', { a: 14n }],
			]),
		);

		index.delete('/dir/a');
		assert.deepEqual(index.directoryEntries('/dir'), {});

		index.clear();
		index.set('/', new Inode({ ino: 0n, data: 1n, mode: 0o40755, nlink: 1 }));
		assert.deepEqual(index.directoryEntries('/'), {});
	});

	test('_alloc works with a large index #312', () => {
		const index = buildIndex(100_000);
		assert.equal(index._alloc(), 200_002n);
	});

	test('_alloc works with a large index and a deep stack #312', () => {
		const index = buildIndex(60_000);
		assert.equal(
			atDepth(1000, () => index._alloc()),
			120_002n,
		);
	});

	test('entries without a data ID get unique ones beyond 32 bits', () => {
		const withoutData = (inode: Inode): InodeJSON => ({ ...inode.toJSON(), data: undefined });
		const entries: Record<string, InodeJSON> = { '/': withoutData(new Inode({ ino: 0n, mode: 0o40755, nlink: 1 })) };
		for (let i = 0; i < 1000; i++) entries[`/f${i}`] = withoutData(new Inode({ ino: BigInt(i + 1), mode: 0o100644, nlink: 1 }));

		const index = new Index().fromJSON({ version: 1, entries });
		const ids = new Set(Array.from(index.values(), inode => inode.data));
		assert.equal(ids.size, index.size);
		assert(ids.values().some(id => id > 0xffff_ffffn));
	});
});

suite('IndexFS', () => {
	class DirectoryRejectingFS extends IndexFS {
		public readonly created: string[] = [];

		public constructor() {
			super(0, 'test', buildIndex(0));
		}

		protected _create(path: string, inode: Inode): Promise<void> {
			return Promise.try(() => this._createSync(path, inode));
		}

		protected _createSync(path: string, inode: Inode): void {
			if (inode.mode & 0o40000) throw withErrno('EIO');
			this.created.push(path);
		}

		protected async remove(): Promise<void> {}
		protected removeSync(): void {}
		public read(): Promise<number> {
			return Promise.resolve(0);
		}
		public readSync(): number {
			return 0;
		}
		public write(): Promise<number> {
			return Promise.resolve(0);
		}
		public writeSync(): number {
			return 0;
		}
	}

	test('files and directories are created in the backend, and removed from the index if that fails', async () => {
		const fs = new DirectoryRejectingFS();
		const options = { mode: 0o755, uid: 0, gid: 0 };

		await fs.createFile('/file', options);
		assert.deepEqual(fs.created, ['/file']);

		await assert.rejects(fs.mkdir('/dir', options), { code: 'EIO' });
		assert.throws(() => fs.mkdirSync('/dir', options), { code: 'EIO' });
		assert(!fs.index.has('/dir'));
	});

	test('created inodes are not the index entries', () => {
		const fs = new DirectoryRejectingFS();
		const inode = fs.createFileSync('/file', { mode: 0o644, uid: 0, gid: 0 });
		inode.size = 10;
		assert.equal(fs.index.get('/file')!.size, 0);
	});
});
