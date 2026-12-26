// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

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
});
