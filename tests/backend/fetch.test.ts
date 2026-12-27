// SPDX-License-Identifier: LGPL-3.0-or-later
import { constants, CopyOnWrite, Fetch, FetchFS, Index, Inode, InMemory, configureSingle, defaultContext, fs, resolveMountConfig } from '@zenfs/core';
import { setupLogs } from '@zenfs/devel/tests/logs';
import { data } from '@zenfs/devel/tests/setup';
import { decodeUTF8 } from 'utilium';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, suite, test } from 'node:test';
import { Worker } from 'node:worker_threads';

setupLogs();

const server = new Worker(join(import.meta.dirname, 'fetch.worker.js'));

const [port] = await once(server, 'message');

const baseUrl = 'http://localhost:' + port;

const indexPath = '/.index.json';

const defaultEntries = readdirSync(data);

await configureSingle({
	backend: Fetch,
	cache: false,
	remoteWrite: true,
	baseUrl,
	index: baseUrl + indexPath,
});

suite('Fetch with caching disabled', () => {
	test('Read and write file', async () => {
		await fs.promises.writeFile('/example', 'test');

		const contents = await fs.promises.readFile('/example', 'utf8');

		assert.equal(contents, 'test');
	});

	test('Make new directory', async () => {
		await fs.promises.mkdir('/duck');
		const stats = await fs.promises.stat('/duck');
		assert(stats.isDirectory());
	});

	test('Read directory', async () => {
		const entries = await fs.promises.readdir('/');

		assert.deepEqual(entries, [...defaultEntries, 'example', 'duck']);
	});

	test('Uncached synchronous operations throw', () => {
		assert.throws(() => fs.readFileSync('/x.txt', 'utf8'), { code: 'EAGAIN' });
	});
});

suite('CopyOnWrite over uncached Fetch #301', () => {
	test('Overwriting a base-layer file does not need a synchronous copy-up read', async () => {
		const readable = await resolveMountConfig({ backend: Fetch, cache: false, baseUrl, index: baseUrl + indexPath });

		fs.mount('/cow', await resolveMountConfig({ backend: CopyOnWrite, readable, writable: InMemory.create({}) }));

		// `w+` truncates first, so none of the base file survives and nothing has to be read from it
		fs.writeFileSync('/cow/49chars.txt', 'replaced');

		assert.equal(fs.readFileSync('/cow/49chars.txt', 'utf8'), 'replaced');
		assert.equal(fs.statSync('/cow/49chars.txt').size, 8);
	});

	test('Partially overwriting an uncached base-layer file still throws', () => {
		const fd = fs.openSync('/cow/a.js', 'r+');
		fs.writeSync(fd, 'x', 0);

		// The bytes the write leaves alone have to be copied up, which `Fetch` can not do synchronously.
		// Writes go through the vnode cache, so this surfaces when the handle is flushed rather than at `write`.
		assert.throws(() => fs.fsyncSync(fd), { code: 'EAGAIN' });
	});

	test('Contents follow the size across the layers #313', async () => {
		await fs.promises.truncate('/cow/a1.js', 4);
		assert.equal(await fs.promises.readFile('/cow/a1.js', 'utf8'), '// C');

		await fs.promises.truncate('/cow/a1.js', 10);
		assert.equal(await fs.promises.readFile('/cow/a1.js', 'utf8'), '// C\0\0\0\0\0\0');
	});
});

suite('Fetch URLs', () => {
	test('names can have characters that are special in URLs', async () => {
		const names = ['with\\x2dbackslash', 'a#b', 'a?b', '100%', 'with space', 'ünï'];
		const requested = new Set<string>();

		const names_server = createServer((request, response) => {
			requested.add(decodeURIComponent(request.url!));
			response.end('data');
		}).listen(0);
		await once(names_server, 'listening');

		const index = new Index();
		index.set('/', new Inode({ ino: 0n, mode: constants.S_IFDIR | 0o755 }));
		for (const [i, name] of names.entries()) index.set('/' + name, new Inode({ ino: BigInt(i + 1), mode: constants.S_IFREG | 0o644, size: 4 }));

		await Fetch.create({ baseUrl: `http://localhost:${(names_server.address() as AddressInfo).port}/base`, index: index.toJSON() });
		names_server.close();
		assert.deepEqual(requested, new Set(names.map(name => '/base/' + name)));
	});
});

suite('Fetch caching up front', () => {
	test('downloads are limited', async () => {
		let active = 0,
			most = 0;
		const slow_server = createServer((_, response) => {
			most = Math.max(most, ++active);
			setTimeout(() => {
				active--;
				response.end('data');
			}, 5);
		}).listen(0);
		await once(slow_server, 'listening');

		const index = new Index();
		index.set('/', new Inode({ ino: 0n, mode: constants.S_IFDIR | 0o755 }));
		for (let i = 1; i <= 20; i++) index.set('/file' + i, new Inode({ ino: BigInt(i), mode: constants.S_IFREG | 0o644, size: 4 }));

		const { port } = slow_server.address() as AddressInfo;
		const fetched = await Fetch.create({ baseUrl: `http://localhost:${port}/`, index: index.toJSON(), maxDownloads: 4 });
		slow_server.close();

		assert.equal(most, 4);
		const data = new Uint8Array(4);
		fetched.readSync('/file20', data, 0, 4);
		assert.equal(decodeUTF8(data), 'data');
	});
});

suite('Fetch deferred changes', () => {
	test('sync reports a change that failed', async () => {
		const index = new Index();
		index.set('/', new Inode({ ino: 0n, mode: constants.S_IFDIR | 0o755 }));
		const unreachable = new FetchFS(index, 'http://localhost:1', {}, true);
		unreachable.createFileSync('/file', { mode: 0o644, uid: 0, gid: 0 });

		await assert.rejects(unreachable.sync(), { code: 'EREMOTEIO' });
		await unreachable.sync();
	});
});

after(async () => {
	await defaultContext.mounts.get('/')!.sync();
	await server.terminate();
	server.unref();
});
