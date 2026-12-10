// SPDX-License-Identifier: LGPL-3.0-or-later
import { constants, promises } from '@zenfs/core';
import assert from 'node:assert/strict';
import type { FileHandle } from 'node:fs/promises';
import { after, suite, test } from 'node:test';
import { wait } from 'utilium';

const content = 'The cake is a lie',
	appended = '\nAnother lie';

const handle: FileHandle = await promises.open('./test.txt', 'ws+');

suite('FileHandle', () => {
	test('writeFile', async () => {
		await handle.writeFile(content);
		await handle.sync();
	});

	test('readFile', async () => {
		assert.equal(await promises.readFile('./test.txt', 'utf8'), content);
	});

	test('appendFile', async () => {
		await handle.appendFile(appended);
	});

	test('readFile after appendFile', async () => {
		assert.equal(await promises.readFile('./test.txt', { encoding: 'utf8' }), content + appended);
	});

	test('truncate', async () => {
		await handle.truncate(5);
		assert.equal(await promises.readFile('./test.txt', { encoding: 'utf8' }), content.slice(0, 5));
	});

	test('stat', async () => {
		const stats = await handle.stat();
		assert(stats.isFile());
	});

	test('chmod', async () => {
		await handle.chmod(constants.S_IRUSR | constants.S_IWUSR);
		const stats = await handle.stat();
		assert(stats.mode & constants.S_IRUSR);
		assert(stats.mode & constants.S_IWUSR);
	});

	test('chmod ignores file type bits', async () => {
		await handle.chmod(constants.S_IFDIR | 0o755);
		assert.equal((await handle.stat()).mode, constants.S_IFREG | 0o755);

		await promises.chmod('./test.txt', constants.S_IFLNK | 0o600);
		assert.equal((await promises.lstat('./test.txt')).mode, constants.S_IFREG | 0o600);
	});

	test('chown', async () => {
		await handle.chown(1234, 5678);
		const stats = await handle.stat();
		assert.equal(stats.uid, 1234);
		assert.equal(stats.gid, 5678);
	});

	test('readLines', async () => {
		await promises.writeFile('./lines.txt', 'first line\nsecond line\nthird line');
		await using source = await promises.open('./lines.txt');

		using rl = source.readLines();

		const lines: string[] = [];
		rl.on('line', (line: string) => lines.push(line));

		await wait(50);

		assert.deepEqual(lines, ['first line', 'second line', 'third line']);
	});
});

after(() => handle.close());
