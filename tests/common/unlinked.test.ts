// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

function read(fd: number): string {
	const buffer = new Uint8Array(100);
	return new TextDecoder().decode(buffer.subarray(0, fs.readSync(fd, buffer, 0, 100, 0)));
}

suite('Open files without a path', () => {
	test('unlinkSync', () => {
		fs.writeFileSync('/file', 'data');
		const fd = fs.openSync('/file', 'r+');
		fs.unlinkSync('/file');
		assert.equal(read(fd), 'data');

		fs.writeFileSync('/file', 'another');
		fs.writeSync(fd, 'more data');
		fs.fsyncSync(fd);
		assert.equal(read(fd), 'more data');
		fs.closeSync(fd);
		assert.equal(fs.readFileSync('/file', 'utf8'), 'another');
	});

	test('unlink', async () => {
		await fs.promises.writeFile('/async', 'data');
		await using handle = await fs.promises.open('/async', 'r+');
		await fs.promises.unlink('/async');
		await fs.promises.writeFile('/async', 'another');
		await handle.write('more', 0);
		await handle.sync();
		assert.equal(await handle.readFile('utf8'), 'more');
		assert.equal(await fs.promises.readFile('/async', 'utf8'), 'another');
	});

	test('renameSync', () => {
		fs.writeFileSync('/from', 'from');
		fs.writeFileSync('/to', 'to');
		const from = fs.openSync('/from', 'r+');
		const to = fs.openSync('/to', 'r+');
		fs.renameSync('/from', '/to');
		assert.equal(read(to), 'to');
		fs.writeSync(to, 'lost', 0);
		fs.writeSync(from, 'kept', 0);
		fs.closeSync(from);
		fs.closeSync(to);
		assert.equal(fs.readFileSync('/to', 'utf8'), 'kept');
	});

	test('rename', async () => {
		await fs.promises.writeFile('/from', 'from');
		await fs.promises.writeFile('/to', 'to');
		await using to = await fs.promises.open('/to', 'r+');
		await fs.promises.rename('/from', '/to');
		assert.equal(await to.readFile('utf8'), 'to');
		await to.write('lost', 0);
		await to.sync();
		assert.equal(await fs.promises.readFile('/to', 'utf8'), 'from');
	});

	test('with another link', () => {
		fs.writeFileSync('/first', 'data');
		const fd = fs.openSync('/first', 'r+');
		fs.linkSync('/first', '/second');
		fs.unlinkSync('/first');
		fs.writeSync(fd, 'both', 0);
		fs.closeSync(fd);
		assert.equal(fs.readFileSync('/second', 'utf8'), 'both');
	});
});
