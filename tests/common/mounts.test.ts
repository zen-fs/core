// SPDX-License-Identifier: LGPL-3.0-or-later
import { Async, bindContext, configure, defaultContext, fs, InMemory, InMemoryStore, Readonly, StoreFS, sync } from '@zenfs/core';
import { withErrno } from 'kerium';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, suite, test } from 'node:test';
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

suite('Mounting part of a file system', () => {
	let shared: StoreFS;

	beforeEach(() => {
		shared = new StoreFS(new InMemoryStore());
		shared.readySync();
		for (const path of ['/whole', '/part']) fs.mkdirSync(path);
		fs.mount('/whole', shared);
		fs.mkdirSync('/whole/deep/dir', { recursive: true });
		fs.writeFileSync('/whole/deep/dir/file', 'data');
	});

	afterEach(async () => {
		for (const path of ['/part', '/whole']) {
			await fs.umount(path);
			fs.rmSync(path, { recursive: true });
		}
	});

	test('a directory', async () => {
		fs.mount('/part', shared, { prefix: '/deep/dir' });
		assert.deepEqual(fs.readdirSync('/part'), ['file']);
		assert.equal(await fs.promises.readFile('/part/file', 'utf8'), 'data');
		assert.equal(fs.statSync('/part/file').ino, fs.statSync('/whole/deep/dir/file').ino);
		assert.equal(fs.lstatSync('/part').ino, fs.statSync('/whole/deep/dir').ino);
		assert.equal((await fs.promises.lstat('/part')).ino, fs.statSync('/whole/deep/dir').ino);

		const fd = fs.openSync('/part/file', 'r+');
		fs.writeSync(fd, 'DA');
		assert.equal(fs.readFileSync('/whole/deep/dir/file', 'utf8'), 'DAta');
		fs.closeSync(fd);

		assert.equal(fs.mkdirSync('/part/x/y', { recursive: true }), '/part/x');
		assert.equal(await fs.promises.mkdir('/part/z/y', { recursive: true }), '/part/z');
		assert.equal(fs.mkdirSync('/part', { recursive: true }), undefined);
		assert.deepEqual(fs.readdirSync('/whole/deep/dir'), ['file', 'x', 'z']);

		fs.symlinkSync('../file', '/part/x/link');
		assert.equal(fs.realpathSync('/part/x/link'), '/part/file');
		assert.deepEqual(fs.readdirSync('/part/..'), fs.readdirSync('/'));
		fs.renameSync('/part/file', '/part/x/moved');
		assert(fs.existsSync('/whole/deep/dir/x/moved'));
	});

	test('a file', () => {
		fs.writeFileSync('/target', 'hidden');
		fs.mount('/target', shared, { prefix: 'deep/dir/file' });
		assert.equal(fs.readFileSync('/target', 'utf8'), 'data');
		fs.appendFileSync('/target', '!');
		assert.equal(fs.readFileSync('/whole/deep/dir/file', 'utf8'), 'data!');
		assert.throws(() => fs.unlinkSync('/target'), { code: 'EBUSY' });
		fs.umountSync('/target');
		assert.equal(fs.readFileSync('/target', 'utf8'), 'hidden');
		fs.unlinkSync('/target');
	});

	test('a mount point can not be removed or renamed', async () => {
		fs.mount('/part', shared, { prefix: '/deep/dir' });
		assert.throws(() => fs.rmdirSync('/part'), { code: 'EBUSY' });
		await assert.rejects(fs.promises.rmdir('/part'), { code: 'EBUSY' });
		assert.throws(() => fs.renameSync('/part', '/whole/other'), { code: 'EBUSY' });
		await assert.rejects(fs.promises.rename('/whole/deep/dir/file', '/part'), { code: 'EBUSY' });
		assert.deepEqual(fs.readdirSync('/whole/deep'), ['dir']);
	});

	test('unmounting one keeps what is open through another', async () => {
		fs.mount('/part', shared, { prefix: '/deep/dir' });
		const fd = fs.openSync('/whole/deep/dir/file', 'r+');
		await fs.umount('/part');
		fs.writeSync(fd, 'new!');
		assert.equal(fs.readFileSync('/whole/deep/dir/file', 'utf8'), 'new!');
		fs.closeSync(fd);
	});

	test('context mount tables can be copied', () => {
		fs.mount('/part', shared, { prefix: '/deep/dir', readonly: true });
		const context = bindContext({ mounts: defaultContext.mounts });
		assert.notEqual(context.mounts, defaultContext.mounts);
		assert.deepEqual(context.fs.readdirSync('/part'), ['file']);
		assert.throws(() => context.fs.unlinkSync('/part/file'), { code: 'EROFS' });

		fs.umountSync.call(context, '/part');
		assert.deepEqual(context.fs.readdirSync('/part'), []);
		assert.deepEqual(fs.readdirSync('/part'), ['file']);
	});

	test('a directory can be the root', async () => {
		const context = bindContext({ mounts: { '/': InMemory.create({}) } });
		context.mounts.set('/', shared, { prefix: '/deep/dir' });
		assert.deepEqual(context.fs.readdirSync('/'), ['file']);
		assert.deepEqual(await context.fs.promises.readdir('/'), ['file']);
		assert.equal(context.fs.statSync('/').ino, fs.statSync('/whole/deep/dir').ino);
		assert.equal(context.fs.readFileSync('/file', 'utf8'), 'data');
	});

	test('setting a file system directly mounts all of it', () => {
		defaultContext.mounts.set('/part', shared);
		assert.equal(defaultContext.mounts.get('/part'), shared);
		assert.deepEqual(defaultContext.mounts.getAt('/part'), { path: '/part', fs: shared, prefix: '/', readonly: false });
		assert.deepEqual(fs.readdirSync('/part'), ['deep']);
	});
});

suite('Read-only mounts', () => {
	let shared: StoreFS;

	beforeEach(() => {
		shared = new StoreFS(new InMemoryStore());
		shared.readySync();
		for (const path of ['/writable', '/readonly']) fs.mkdirSync(path);
		fs.mount('/writable', shared);
		fs.mkdirSync('/writable/dir');
		fs.writeFileSync('/writable/file', 'data');
		fs.xattr.setSync('/writable/file', 'user.name', 'value');
	});

	afterEach(() => {
		for (const path of ['/writable', '/readonly']) {
			fs.umountSync(path);
			fs.rmdirSync(path);
		}
	});

	const changes: Record<string, [sync: () => unknown, async: () => Promise<unknown>]> = {
		open: [() => fs.openSync('/readonly/file', 'r+'), () => fs.promises.open('/readonly/file', 'r+')],
		create: [() => fs.writeFileSync('/readonly/new', ''), () => fs.promises.writeFile('/readonly/new', '')],
		truncate: [() => fs.truncateSync('/readonly/file'), () => fs.promises.truncate('/readonly/file')],
		mkdir: [() => fs.mkdirSync('/readonly/new'), () => fs.promises.mkdir('/readonly/new')],
		rmdir: [() => fs.rmdirSync('/readonly/dir'), () => fs.promises.rmdir('/readonly/dir')],
		unlink: [() => fs.unlinkSync('/readonly/file'), () => fs.promises.unlink('/readonly/file')],
		rename: [() => fs.renameSync('/readonly/file', '/readonly/new'), () => fs.promises.rename('/readonly/file', '/readonly/new')],
		link: [() => fs.linkSync('/readonly/file', '/readonly/new'), () => fs.promises.link('/readonly/file', '/readonly/new')],
		symlink: [() => fs.symlinkSync('file', '/readonly/new'), () => fs.promises.symlink('file', '/readonly/new')],
		chmod: [() => fs.chmodSync('/readonly/file', 0o600), () => fs.promises.chmod('/readonly/file', 0o600)],
		chown: [() => fs.chownSync('/readonly/file', 1, 1), () => fs.promises.chown('/readonly/file', 1, 1)],
		utimes: [() => fs.utimesSync('/readonly/file', 1, 1), () => fs.promises.utimes('/readonly/file', 1, 1)],
		access: [() => fs.accessSync('/readonly/file', fs.constants.W_OK), () => fs.promises.access('/readonly/file', fs.constants.W_OK)],
		'xattr.set': [() => fs.xattr.setSync('/readonly/file', 'user.name', 'other'), () => fs.xattr.set('/readonly/file', 'user.name', 'other')],
		'xattr.remove': [() => fs.xattr.removeSync('/readonly/file', 'user.name'), () => fs.xattr.remove('/readonly/file', 'user.name')],
	};

	async function assertUnchangeable(): Promise<void> {
		for (const [name, [sync, async]] of Object.entries(changes)) {
			assert.throws(sync, { code: 'EROFS' }, name);
			await assert.rejects(async, { code: 'EROFS' }, name);
		}
		assert.throws(() => fs.mkdirSync('/readonly/dir'), { code: 'EEXIST' });
		await assert.rejects(fs.promises.mkdir('/readonly/dir'), { code: 'EEXIST' });
		assert.equal(fs.readFileSync('/readonly/file', 'utf8'), 'data');
		assert.deepEqual(fs.readdirSync('/readonly'), ['dir', 'file']);
		fs.accessSync('/readonly/file', fs.constants.R_OK);
	}

	test('nothing changes through a read-only mount', async () => {
		fs.mount('/readonly', shared, { readonly: true });
		await assertUnchangeable();

		const { atimeMs } = fs.statSync('/writable/file');
		await setTimeout(2);
		fs.readFileSync('/readonly/file');
		assert.equal(fs.statSync('/writable/file').atimeMs, atimeMs);

		fs.writeFileSync('/writable/file', 'changed');
		assert.equal(fs.readFileSync('/readonly/file', 'utf8'), 'changed');
	});

	test('nothing changes on a file system with `no_write`', async () => {
		fs.mount('/readonly', shared);
		shared.attributes.set('no_write');
		await assertUnchangeable();
		shared.attributes.delete('no_write');
	});

	test('a mount can become read-only', () => {
		fs.mount('/readonly', shared);
		const fd = fs.openSync('/readonly/file', 'r+');
		defaultContext.mounts.getAt('/readonly')!.readonly = true;
		assert.throws(() => fs.writeSync(fd, 'x'), { code: 'EROFS' });
		assert.throws(() => fs.fchmodSync(fd, 0o600), { code: 'EROFS' });
		fs.closeSync(fd);
		assert.equal(fs.readFileSync('/writable/file', 'utf8'), 'data');
	});
});
