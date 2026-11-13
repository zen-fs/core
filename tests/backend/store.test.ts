// SPDX-License-Identifier: LGPL-3.0-or-later
import { InMemoryStore, Inode, StoreFS, SyncMapTransaction, type InodeLike } from '@zenfs/core';
import { S_IFDIR, S_IFREG } from '@zenfs/core/constants';
import { DirType } from '@zenfs/core/vfs/dir';
import { setupLogs } from '@zenfs/devel/tests/logs';
import { withErrno } from 'kerium';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { encodeUTF8 } from 'utilium';
setupLogs();

const fs = new StoreFS(new InMemoryStore(0x100000, 'test'));
await fs.ready();

/** Creates a store with JSON directory listings, as written by versions before #235 */
function legacyStore(): InMemoryStore {
	const store = new InMemoryStore(0x100000, 'legacy');
	const json = (listing: Record<string, number>) => encodeUTF8(JSON.stringify(listing));
	const inode = (init: Partial<InodeLike>) => {
		const { buffer, byteOffset, byteLength } = new Inode(init);
		return new Uint8Array(buffer, byteOffset, byteLength);
	};

	store.set(0, inode({ ino: 0, data: 1, mode: S_IFDIR | 0o777, nlink: 1 }));
	store.set(1, json({ 'file.txt': 2, dir: 4 }));
	store.set(2, inode({ ino: 2, data: 3, mode: S_IFREG | 0o644, nlink: 1, size: 5 }));
	store.set(3, encodeUTF8('hello'));
	store.set(4, inode({ ino: 4, data: 5, mode: S_IFDIR | 0o755, nlink: 1 }));
	store.set(5, json({}));
	return store;
}

/** Reads the type of each entry of a binary directory listing */
function listingTypes(data: Uint8Array): number[] {
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const types = [];
	for (let i = 0, offset = 5; i < view.getUint32(1, true); i++) {
		types.push(view.getUint8(offset + 8));
		offset += 11 + view.getUint16(offset + 9, true);
	}
	return types;
}

suite('StoreFS', () => {
	test('write updates inode metadata atomically #286', async () => {
		await fs.createFile('/example.json', { mode: 0o644, uid: 0, gid: 0 });
		const before = await fs.stat('/example.json');

		// Write without a following touch(), like an interrupted VFS flush
		const data = encodeUTF8('{"json":true}');
		await fs.write('/example.json', data, 0);

		const after = await fs.stat('/example.json');
		assert.equal(after.size, data.byteLength);
		assert(after.mtimeMs >= before.mtimeMs);
	});

	test('writeSync updates inode metadata atomically #286', () => {
		fs.createFileSync('/example-sync.json', { mode: 0o644, uid: 0, gid: 0 });

		const data = encodeUTF8('{"sync":true}');
		fs.writeSync('/example-sync.json', data, 0);

		const stats = fs.statSync('/example-sync.json');
		assert.equal(stats.size, data.byteLength);
	});

	test('write does not resurrect truncated data', async () => {
		await fs.createFile('/truncated.txt', { mode: 0o644, uid: 0, gid: 0 });

		await fs.write('/truncated.txt', encodeUTF8('a'.repeat(100)), 0);
		await fs.touch('/truncated.txt', { size: 5 });

		// A small write within the truncated size must not restore the old length from the data blob
		await fs.write('/truncated.txt', encodeUTF8('bbb'), 0);

		const stats = await fs.stat('/truncated.txt');
		assert.equal(stats.size, 5);
	});

	suite('Directory listing upgrade #235', () => {
		for (const sync of [false, true]) {
			test(sync ? 'readySync' : 'ready', async () => {
				const store = legacyStore();
				const legacyFS = new StoreFS(store);
				if (sync) legacyFS.readySync();
				else await legacyFS.ready();

				for (const id of [1, 5]) assert.notEqual(store.get(id)![0], '{'.charCodeAt(0));
				assert.deepEqual(listingTypes(store.get(1)!), [DirType.REG, DirType.DIR]);

				assert.deepEqual(await legacyFS.readdir('/'), ['file.txt', 'dir']);
				assert.deepEqual(legacyFS.readdirSync('/dir'), []);
				assert.equal((await legacyFS.stat('/file.txt')).size, 5);

				await legacyFS.rename('/file.txt', '/dir/moved.txt');
				assert.deepEqual(await legacyFS.readdir('/dir'), ['moved.txt']);
				assert.deepEqual(listingTypes(store.get(5)!), [DirType.REG]);
			});
		}
	});

	test('writes and resizes fail instead of zero-filling missing data', async () => {
		const store = new InMemoryStore(0x100000, 'missing-data');
		const missing = new StoreFS(store);
		await missing.ready();

		await missing.createFile('/file', { mode: 0o644, uid: 0, gid: 0 });
		await missing.write('/file', encodeUTF8('hello world'), 0);
		store.delete((await missing.stat('/file')).data);

		await assert.rejects(missing.write('/file', encodeUTF8('X'), 0), { code: 'ENODATA' });
		assert.throws(() => missing.writeSync('/file', encodeUTF8('X'), 0), { code: 'ENODATA' });
		await assert.rejects(missing.touch('/file', { size: 3 }), { code: 'ENODATA' });
		assert.throws(() => missing.touchSync('/file', { size: 3 }), { code: 'ENODATA' });
		assert.equal((await missing.stat('/file')).size, 11);

		await missing.createFile('/empty', { mode: 0o644, uid: 0, gid: 0 });
		store.delete((await missing.stat('/empty')).data);
		missing.writeSync('/empty', encodeUTF8('ok'), 0);
		assert.equal((await missing.stat('/empty')).size, 2);
	});

	test('a failed operation restores what it changed', async () => {
		class FailingDelete extends InMemoryStore {
			failures = 0;

			public delete(id: number): boolean {
				if (this.failures-- > 0) throw new Error('delete failed');
				return super.delete(id);
			}
		}

		const store = new FailingDelete(0x100000, 'rollback');
		const rollback = new StoreFS(store);
		await rollback.ready();
		rollback.createFileSync('/file', { mode: 0o644, uid: 0, gid: 0 });

		store.failures = 1;
		assert.throws(() => rollback.unlinkSync('/file'), { message: 'delete failed' });
		assert.deepEqual(rollback.readdirSync('/'), ['file']);

		store.failures = 1;
		await assert.rejects(rollback.unlink('/file'), { message: 'delete failed' });
		assert.deepEqual(await rollback.readdir('/'), ['file']);
		assert.equal((await rollback.stat('/file')).size, 0);
	});

	test('aborting restores a key that was removed and then set again', () => {
		const original = encodeUTF8('original');
		const store = new InMemoryStore(0x100000, 'abort');
		store.set(100, original);

		const tx = new StoreFS(store).transaction();
		tx.removeSync(100);
		tx.setSync(100, encodeUTF8('replacement'));
		tx.abortSync();

		assert.deepEqual(store.get(100), original);
	});

	suite('Atomic stores', () => {
		/** Fails the next `conflicts` commits with a conflict, and treats the keys in `uncached` as cache misses */
		class AtomicStore extends InMemoryStore {
			public commits = 0;
			public conflicts = 0;
			public misses = 0;
			public readonly uncached = new Set<number>();

			public constructor() {
				super(0x100000, 'atomic');
				Object.defineProperty(this, 'flags', { value: ['atomic'] });
			}

			public get(id: number): Uint8Array | undefined {
				if (!this.uncached.has(id)) return super.get(id);
				this.misses++;
				throw withErrno('EAGAIN');
			}

			/** Changes are kept in the transaction until it is committed */
			public transaction(): SyncMapTransaction {
				const store = this;
				const changes = new Map<number, Uint8Array | undefined>();
				return Object.assign(new SyncMapTransaction(this), {
					getSync: (id: number) => (changes.has(id) ? changes.get(id) : store.get(id)),
					setSync: (id: number, data: Uint8Array) => void changes.set(id, data),
					removeSync: (id: number) => void changes.set(id, undefined),
					commitSync() {
						store.commits++;
						if (store.conflicts-- > 0) throw withErrno('ESTALE');
						for (const [id, data] of changes) {
							if (data) store.set(id, data);
							else store.delete(id);
						}
					},
					abortSync() {},
				});
			}
		}

		test('operations are run again after a conflict', async () => {
			const store = new AtomicStore();
			const atomic = new StoreFS(store);
			await atomic.ready();

			store.commits = 0;
			store.conflicts = 2;
			atomic.createFileSync('/file', { mode: 0o644, uid: 0, gid: 0 });
			assert.equal(store.commits, 3);
			assert.deepEqual(atomic.readdirSync('/'), ['file']);
		});

		test('cache misses are not treated as conflicts', async () => {
			const store = new AtomicStore();
			const atomic = new StoreFS(store);
			await atomic.ready();

			atomic.createFileSync('/file', { mode: 0o644, uid: 0, gid: 0 });
			atomic.writeSync('/file', encodeUTF8('hello'), 0);
			store.uncached.add(atomic.statSync('/file').data);

			assert.throws(() => atomic.writeSync('/file', encodeUTF8('X'), 0), { code: 'EAGAIN' });
			assert.equal(store.misses, 1);
		});
	});
});
