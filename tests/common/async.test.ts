// SPDX-License-Identifier: LGPL-3.0-or-later
import { Async, configureCache, InMemoryStore, StoreFS, type CacheOption } from '@zenfs/core';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';

class AsyncMemory extends Async(StoreFS) {}

const options = { mode: 0o644, uid: 0, gid: 0 };

async function create(cache?: CacheOption, setup?: (fs: AsyncMemory) => Promise<void>): Promise<AsyncMemory> {
	const fs = new AsyncMemory(new InMemoryStore());
	fs.checkRootSync();
	await setup?.(fs);
	if (cache !== undefined) fs[configureCache]!(cache);
	await fs.ready();
	return fs;
}

/** Writes a file through the backend before the cache is loaded */
async function writeFile(fs: AsyncMemory, path: string, data: Uint8Array): Promise<void> {
	await fs.createFile(path, options);
	await fs.write(path, data, 0);
}

function readSync(fs: AsyncMemory, path: string): Uint8Array {
	const buffer = new Uint8Array(fs.statSync(path).size);
	fs.readSync(path, buffer, 0, buffer.byteLength);
	return buffer;
}

suite('Async()', () => {
	test('sync operations are sent to the backend once', async () => {
		const fs = await create();

		fs.mkdirSync('/dir', { ...options, mode: 0o755 });
		fs.rmdirSync('/dir');
		fs.createFileSync('/file', options);
		fs.writeSync('/file', new Uint8Array([1, 2, 3]), 0);
		await fs.sync();

		assert.deepEqual(await fs.readdir('/'), ['file']);
		const data = new Uint8Array(3);
		await fs.read('/file', data, 0, 3);
		assert.deepEqual(data, new Uint8Array([1, 2, 3]));
	});

	test('async operations see queued sync operations', async () => {
		const fs = await create();

		fs.mkdirSync('/dir', { mode: 0o755, uid: 0, gid: 0 });
		assert.equal((await fs.stat('/dir')).mode & 0o777, 0o755);
		fs.rmdirSync('/dir');
		assert.equal(await fs.exists('/dir'), false);
	});

	test('sync reports a queued operation that failed', async () => {
		class FailingWrites extends AsyncMemory {
			public write(): Promise<never> {
				return Promise.reject(new Error('backend write failed'));
			}
		}

		const fs = new FailingWrites(new InMemoryStore());
		fs.checkRootSync();
		await fs.ready();

		fs.createFileSync('/file', options);
		fs.writeSync('/file', new Uint8Array([1, 2, 3]), 0);

		await assert.rejects(fs.sync(), { message: 'backend write failed' });
		await fs.sync();
		assert.deepEqual(await fs.readdir('/'), ['file']);
	});

	test('async changes are reflected by sync methods', async () => {
		const fs = await create();

		await fs.mkdir('/dir', options);
		await fs.createFile('/dir/file', options);
		await fs.write('/dir/file', new Uint8Array([4, 5]), 0);
		await fs.rename('/dir', '/moved');

		assert.deepEqual(fs.readdirSync('/'), ['moved']);
		assert.deepEqual(readSync(fs, '/moved/file'), new Uint8Array([4, 5]));
		assert.equal(fs.existsSync('/dir/file'), false);
	});

	test('renaming a directory moves everything in it', async () => {
		const fs = await create();

		fs.mkdirSync('/a', options);
		fs.mkdirSync('/a/b', options);
		fs.createFileSync('/a/b/file', options);
		fs.writeSync('/a/b/file', new Uint8Array([1]), 0);
		fs.renameSync('/a', '/c');

		assert.deepEqual(readSync(fs, '/c/b/file'), new Uint8Array([1]));
		assert.equal(fs.existsSync('/a'), false);
		assert.throws(() => fs.renameSync('/c', '/c/b/d'), { code: 'EINVAL' });

		await fs.sync();
		assert.deepEqual(await fs.readdir('/c/b'), ['file']);
	});

	test('hard links share data', async () => {
		const fs = await create();

		fs.createFileSync('/file', options);
		fs.linkSync('/file', '/link');
		fs.writeSync('/link', new Uint8Array([7]), 0);

		assert.deepEqual(readSync(fs, '/file'), new Uint8Array([7]));
		assert.equal(fs.statSync('/file').nlink, 2);
		fs.unlinkSync('/file');
		assert.deepEqual(readSync(fs, '/link'), new Uint8Array([7]));
	});

	test('the least recently used data is evicted when the cache is full', async () => {
		const fs = await create(10, async fs => {
			await writeFile(fs, '/a', new Uint8Array(4).fill(1));
			await writeFile(fs, '/b', new Uint8Array(4).fill(2));
		});

		assert.deepEqual(readSync(fs, '/a'), new Uint8Array(4).fill(1));
		fs.createFileSync('/c', options);
		fs.writeSync('/c', new Uint8Array(4).fill(3), 0);

		assert.deepEqual(readSync(fs, '/a'), new Uint8Array(4).fill(1));
		assert.deepEqual(readSync(fs, '/c'), new Uint8Array(4).fill(3));
		assert.throws(() => readSync(fs, '/b'), { code: 'EAGAIN' });

		await fs.sync();
		await setTimeout(0);
		assert.deepEqual(readSync(fs, '/b'), new Uint8Array(4).fill(2));
	});

	test('the cache is only filled up to its size when loading', async () => {
		const fs = await create(6, async fs => {
			for (const name of ['a', 'b', 'c']) await writeFile(fs, '/' + name, new Uint8Array(4));
		});

		let cached = 0;
		for (const name of ['a', 'b', 'c']) {
			try {
				readSync(fs, '/' + name);
				cached++;
			} catch (e: any) {
				assert.equal(e.code, 'EAGAIN');
			}
		}
		assert.equal(cached, 1);
	});

	test('writes do not fail when the cache is full', async () => {
		const fs = await create('8 B');

		fs.createFileSync('/big', options);
		fs.writeSync('/big', new Uint8Array(16).fill(5), 0);
		assert.equal(fs.statSync('/big').size, 16);
		assert.throws(() => readSync(fs, '/big'), { code: 'ENOTSUP' });

		await fs.sync();
		const data = new Uint8Array(16);
		await fs.read('/big', data, 0, 16);
		assert.deepEqual(data, new Uint8Array(16).fill(5));
	});

	test('a partial write to data that is not cached keeps it uncached', async () => {
		const fs = await create(undefined, async fs => {
			await writeFile(fs, '/a', new Uint8Array(4).fill(1));
			await writeFile(fs, '/b', new Uint8Array(4).fill(2));
		});
		readSync(fs, '/a');
		fs[configureCache]!(4);

		fs.writeSync('/b', new Uint8Array([9]), 1);
		assert.throws(() => readSync(fs, '/b'), { code: 'EAGAIN' });

		await fs.sync();
		await setTimeout(0);
		assert.deepEqual(readSync(fs, '/b'), new Uint8Array([2, 9, 2, 2]));
	});

	test('shrinking the cache evicts data', async () => {
		const fs = await create(undefined, async fs => {
			await writeFile(fs, '/a', new Uint8Array(4));
			await writeFile(fs, '/b', new Uint8Array(4));
		});

		readSync(fs, '/a');
		fs[configureCache]!(4);
		assert.throws(() => readSync(fs, '/b'), { code: 'EAGAIN' });
		readSync(fs, '/a');
	});

	test('reading all of a file asynchronously caches it', async () => {
		const fs = await create(undefined, async fs => {
			await writeFile(fs, '/a', new Uint8Array(4).fill(1));
			await writeFile(fs, '/b', new Uint8Array(4).fill(2));
		});
		readSync(fs, '/a');
		fs[configureCache]!(4);

		const data = new Uint8Array(8);
		assert.equal(await fs.read('/b', data, 0, 8), 4);
		data.fill(0);

		assert.deepEqual(readSync(fs, '/b'), new Uint8Array(4).fill(2));
		assert.throws(() => readSync(fs, '/a'), { code: 'EAGAIN' });
	});

	test('an asynchronous read is not cached if the file changes during it', async () => {
		const fs = await create(undefined, async fs => {
			await writeFile(fs, '/a', new Uint8Array(4).fill(1));
			await writeFile(fs, '/b', new Uint8Array(4).fill(2));
		});
		readSync(fs, '/a');
		fs[configureCache]!(4);

		const read = fs.read('/b', new Uint8Array(4), 0, 4);
		fs.writeSync('/b', new Uint8Array([9]), 0);
		await read;

		assert.throws(() => readSync(fs, '/b'), { code: 'EAGAIN' });
		await fs.sync();
		await setTimeout(0);
		assert.deepEqual(readSync(fs, '/b'), new Uint8Array([9, 2, 2, 2]));
	});

	test('async writes do not keep every byte in the cache #322', async () => {
		const fs = await create('1 MiB');

		fs.createFileSync('/small', options);
		fs.writeSync('/small', new Uint8Array([1, 2, 3]), 0);

		const shard = new Uint8Array(256 * 1024).fill(7);
		for (let i = 0; i < 16; i++) {
			await fs.createFile(`/shard-${i}`, options);
			await fs.write(`/shard-${i}`, shard, 0);
			assert(fs._cache && fs._cache.totalSize <= 1048576);
		}

		let cached = 0;
		for (let i = 0; i < 16; i++) {
			try {
				readSync(fs, `/shard-${i}`);
				cached++;
			} catch (e: any) {
				assert.equal(e.code, 'EAGAIN');
			}
		}
		assert(cached > 0 && cached <= 4, `${cached} shards are cached`);
		assert.deepEqual(readSync(fs, '/shard-15'), shard);

		assert.equal(fs.statSync('/small').size, 3);
		try {
			readSync(fs, '/small');
		} catch (e: any) {
			assert.equal(e.code, 'EAGAIN');
			await fs.sync();
			await setTimeout(0);
		}
		assert.deepEqual(readSync(fs, '/small'), new Uint8Array([1, 2, 3]));
	});

	test('sync methods throw when the cache is disabled', async () => {
		const fs = await create(false);
		assert.throws(() => fs.statSync('/'), { code: 'ENOTSUP' });
		await fs.createFile('/file', options);
		assert.equal(await fs.exists('/file'), true);
	});
});
