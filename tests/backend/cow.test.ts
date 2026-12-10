// SPDX-License-Identifier: LGPL-3.0-or-later
import { CopyOnWriteFS, InMemoryStore, Journal, StoreFS } from '@zenfs/core';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { setupLogs } from '@zenfs/devel/tests/logs';
setupLogs();

const size = 1 << 20;

const options = { mode: 0o644, uid: 0, gid: 0 };

suite('CopyOnWrite', () => {
	test('Truncating a base-layer file does not copy up the bytes it discards #313', async () => {
		const readable = new StoreFS(new InMemoryStore(undefined, 'ro'));
		await readable.ready();
		await readable.createFile('/big', options);
		await readable.write('/big', new Uint8Array(size).fill(0x41), 0);

		const writable = new StoreFS(new InMemoryStore(undefined, 'rw'));
		await writable.ready();

		const fs = new CopyOnWriteFS(readable, writable);
		await fs.touch('/big', { ...(await fs.stat('/big')), size: 4 });

		assert.equal((await fs.stat('/big')).size, 4);

		await using tx = writable.transaction();
		const data = (await tx.get((await writable.stat('/big')).data))!;

		assert.equal(data.byteLength, 4);
		assert.equal(data.buffer.byteLength, 4);
	});

	test('inode numbers are bigints', () => {
		const readable = new StoreFS(new InMemoryStore(undefined, 'ro'));
		readable.readySync();
		readable.createFileSync('/file', options);

		const fs = new CopyOnWriteFS(readable, new StoreFS(new InMemoryStore(undefined, 'rw')));
		fs.readySync();

		assert.equal(typeof fs.statSync('/file').ino, 'bigint');
		assert.equal(typeof fs.createFileSync('/new', options).ino, 'bigint');
	});

	test('journals keep paths with newlines and spaces', () => {
		const journal = new Journal();
		journal.add('delete', '/new\nline');
		journal.add('delete', '/with space');

		const parsed = new Journal().fromString(journal.toString());
		assert(parsed.isDeleted('/new\nline'));
		assert(parsed.isDeleted('/with space'));
		assert(!parsed.isDeleted('/new'));
	});

	test('version 0 journals can be read', () => {
		const journal = new Journal().fromString('#journal@v0\ndelete /a\ndelete /with space');
		assert(journal.isDeleted('/a'));
		assert(journal.isDeleted('/with space'));
	});
});
