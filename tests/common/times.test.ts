// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const path = '/times.txt';
fs.writeFileSync(path, 'data');

suite('Times', () => {
	test('negative times are before the epoch', async () => {
		for (const time of [-1.5, '-1.5', new Date(-1500)]) {
			fs.utimesSync(path, 1, 1);
			fs.utimesSync(path, time, time);
			const stats = fs.statSync(path);
			assert.equal(stats.atimeMs, -1500);
			assert.equal(stats.mtimeMs, -1500);
			assert.equal(stats.mtime.toISOString(), '1969-12-31T23:59:58.500Z');
			assert.equal(fs.statSync(path, { bigint: true }).mtimeNs, -1_500_000_000n);
		}

		await fs.promises.utimes(path, -2, -3);
		const stats = await fs.promises.stat(path);
		assert.equal(stats.atimeMs, -2000);
		assert.equal(stats.mtimeMs, -3000);
	});

	test('UTIME_NOW and UTIME_OMIT', async () => {
		const { UTIME_NOW, UTIME_OMIT } = fs.constants;
		assert.equal(UTIME_NOW, Symbol.for('nodejs.fs.UTIME_NOW'));
		assert.equal(UTIME_OMIT, Symbol.for('nodejs.fs.UTIME_OMIT'));
		assert.equal(fs.promises.constants.UTIME_NOW, UTIME_NOW);

		const fd = fs.openSync(path, 'r+');
		await using handle = await fs.promises.open(path, 'r+');

		type Time = number | symbol;
		const setters: Record<string, (atime: Time, mtime: Time) => unknown> = {
			utimesSync: (atime, mtime) => fs.utimesSync(path, atime, mtime),
			lutimesSync: (atime, mtime) => fs.lutimesSync(path, atime, mtime),
			futimesSync: (atime, mtime) => fs.futimesSync(fd, atime, mtime),
			utimes: (atime, mtime) => promisify(fs.utimes)(path, atime, mtime),
			lutimes: (atime, mtime) => promisify(fs.lutimes)(path, atime, mtime),
			futimes: (atime, mtime) => promisify(fs.futimes)(fd, atime, mtime),
			'promises.utimes': (atime, mtime) => fs.promises.utimes(path, atime, mtime),
			'promises.lutimes': (atime, mtime) => fs.promises.lutimes(path, atime, mtime),
			'FileHandle.utimes': (atime, mtime) => handle.utimes(atime, mtime),
		};

		for (const [name, set] of Object.entries(setters)) {
			const start = Date.now() - 1000;

			await set(1, 2);
			await set(UTIME_OMIT, 3);
			let stats = fs.statSync(path);
			assert.deepEqual([stats.atimeMs, stats.mtimeMs], [1000, 3000], name);

			await set(4, UTIME_OMIT);
			stats = fs.statSync(path);
			assert.deepEqual([stats.atimeMs, stats.mtimeMs], [4000, 3000], name);

			await setTimeout(10);
			await set(UTIME_OMIT, UTIME_OMIT);
			const unchanged = fs.statSync(path);
			assert.deepEqual([unchanged.atimeMs, unchanged.mtimeMs, unchanged.ctimeMs], [4000, 3000, stats.ctimeMs], name);

			await set(UTIME_NOW, UTIME_OMIT);
			stats = fs.statSync(path);
			assert(stats.atimeMs >= start, name);
			assert.equal(stats.mtimeMs, 3000, name);

			await set(5, UTIME_NOW);
			stats = fs.statSync(path);
			assert.equal(stats.atimeMs, 5000, name);
			assert(stats.mtimeMs >= start, name);
		}

		fs.closeSync(fd);
	});
});
