// SPDX-License-Identifier: LGPL-3.0-or-later
import { Async, configure, defaultContext, fs, InMemory, InMemoryStore, Readonly, StoreFS, sync } from '@zenfs/core';
import { withErrno } from 'kerium';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { decodeUTF8 } from 'utilium';

suite('Mounts', () => {
	test('Mount in nested directory', async () => {
		await configure({
			mounts: {
				'/nested/dir': InMemory,
			},
		});

		assert.deepEqual(fs.readdirSync('/'), ['nested']);
		assert.deepEqual(fs.readdirSync('/nested'), ['dir']);

		// cleanup
		await fs.umount('/nested/dir');
		fs.rmSync('/nested', { recursive: true, force: true });
	});

	test('lstat of a mount point is the mounted root #326', async () => {
		await configure({ mounts: { '/mounted': InMemory } });

		await fs.promises.utimes('/mounted', 1, 1);
		assert.equal(fs.statSync('/mounted').mtimeMs, 1000);
		assert.equal(fs.lstatSync('/mounted').mtimeMs, 1000);
		assert.equal((await fs.promises.lstat('/mounted')).mtimeMs, 1000);

		await fs.umount('/mounted');
		fs.rmdirSync('/mounted');
	});

	test('sync writes cached changes to the file system', async () => {
		await configure({ mounts: { '/synced': InMemory } });
		const backend = defaultContext.mounts.get('/synced')!;

		await using handle = await fs.promises.open('/synced/file', 'w');
		await handle.write('hello');
		const backendData = () => {
			const data = new Uint8Array(5);
			backend.readSync('/file', data, 0, 5);
			return decodeUTF8(data);
		};
		assert.notEqual(backendData(), 'hello');

		await sync();
		assert.equal(backendData(), 'hello');

		await handle.close();
		await fs.umount('/synced');
		fs.rmdirSync('/synced');
	});

	test('umount waits for queued writes and still unmounts if they fail', async () => {
		let attempted = false;
		class FailingWrites extends Async(StoreFS) {
			_sync = InMemory.create({ label: 'sync' });
			public async write(): Promise<never> {
				await setTimeout(5);
				attempted = true;
				throw new Error('backend write failed');
			}
		}

		const failing = new FailingWrites(new InMemoryStore());
		failing.checkRootSync();
		await failing.ready();
		fs.mkdirSync('/failing');
		fs.mount('/failing', failing);

		fs.writeFileSync('/failing/file', 'data');

		await fs.umount('/failing');
		assert(attempted);
		assert(!defaultContext.mounts.has('/failing'));
		fs.rmdirSync('/failing');
	});

	test('read-only file systems can be synced and unmounted', async () => {
		class ReadonlyMemory extends Readonly(StoreFS) {}

		const store = new InMemoryStore();
		new StoreFS(store).checkRootSync();
		fs.mkdirSync('/readonly');
		fs.mount('/readonly', new ReadonlyMemory(store));

		await sync();
		await fs.umount('/readonly');
		fs.mkdirSync('/readonly-sync');
		fs.mount('/readonly-sync', new ReadonlyMemory(store));
		fs.umountSync('/readonly-sync');

		fs.rmdirSync('/readonly');
		fs.rmdirSync('/readonly-sync');
	});

	test('changes to read-only file systems fail at once', async () => {
		class ReadonlyMemory extends Readonly(StoreFS) {}

		const store = new InMemoryStore();
		const writable = new StoreFS(store);
		writable.checkRootSync();
		writable.createFileSync('/file', { mode: 0o644, uid: 0, gid: 0 });
		writable.writeSync('/file', new TextEncoder().encode('data'), 0);
		const readonly = new ReadonlyMemory(store);
		readonly.readySync();
		fs.mkdirSync('/readonly-changes');
		fs.mount('/readonly-changes', readonly);

		const path = '/readonly-changes/file';
		assert.throws(() => fs.writeFileSync(path, 'changed'), { code: 'EROFS' });
		assert.throws(() => fs.openSync(path, 'r+'), { code: 'EROFS' });
		assert.throws(() => fs.openSync('/readonly-changes/new', 'w'), { code: 'EROFS' });
		assert.throws(() => fs.truncateSync(path), { code: 'EROFS' });
		assert.throws(() => fs.chmodSync(path, 0o600), { code: 'EROFS' });
		assert.throws(() => fs.utimesSync(path, 1, 1), { code: 'EROFS' });
		await assert.rejects(fs.promises.appendFile(path, 'changed'), { code: 'EROFS' });
		await assert.rejects(fs.promises.chown(path, 1, 1), { code: 'EROFS' });

		assert.equal(fs.readFileSync(path, 'utf8'), 'data');
		assert.equal(fs.statSync(path).mode, fs.constants.S_IFREG | 0o644);

		await fs.umount('/readonly-changes');
		fs.rmdirSync('/readonly-changes');
	});

	test('a failed flush is reported by the closing writer, not readers', async () => {
		let failing = false;
		class Flaky extends StoreFS {
			public writeSync(path: string, data: Uint8Array, offset: number): number {
				if (failing) throw withErrno('EIO');
				return super.writeSync(path, data, offset);
			}
		}

		const flaky = new Flaky(new InMemoryStore());
		flaky.readySync();
		fs.mkdirSync('/flaky');
		fs.mount('/flaky', flaky);
		fs.writeFileSync('/flaky/file', 'old');

		failing = true;
		const fd = fs.openSync('/flaky/file', 'r+');
		fs.writeSync(fd, 'new');
		assert.throws(() => fs.closeSync(fd), { code: 'EIO' });
		assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
		assert.equal(fs.readFileSync('/flaky/file', 'utf8'), 'new');
		assert.equal(await fs.promises.readFile('/flaky/file', 'utf8'), 'new');

		failing = false;
		await sync();
		const stored = new Uint8Array(3);
		flaky.readSync('/file', stored, 0, 3);
		assert.equal(decodeUTF8(stored), 'new');

		await fs.umount('/flaky');
		fs.rmdirSync('/flaky');
	});

	test('umountSync logs a failed background flush instead of rejecting', async () => {
		class AsyncOnly extends StoreFS {
			public writeSync(): never {
				throw withErrno('EAGAIN');
			}
			public write(): Promise<never> {
				return Promise.reject(new Error('backend write failed'));
			}
		}

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);

		const asyncOnly = new AsyncOnly(new InMemoryStore());
		asyncOnly.checkRootSync();
		fs.mkdirSync('/async-only');
		fs.mount('/async-only', asyncOnly);

		const handle = await fs.promises.open('/async-only/file', 'w');
		await handle.write('data');
		fs.umountSync('/async-only');
		assert(!defaultContext.mounts.has('/async-only'));

		await setTimeout(10);
		process.off('unhandledRejection', onUnhandled);
		assert.deepEqual(unhandled, []);
		fs.rmdirSync('/async-only');
	});

	test('Race conditions', async () => {
		await configure({
			mounts: {
				one: InMemory,
				two: InMemory,
				three: InMemory,
				four: InMemory,
			},
		});

		assert.equal(defaultContext.mounts.size, 5); // 4 + default `/` mount
		assert.equal(fs.readdirSync('/').length, 4);
	});
});
