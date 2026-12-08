// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { BigIntStats } from '@zenfs/core/node/stats.js';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

suite('Stats', () => {
	test('Stats.isStats', () => {
		fs.writeFileSync('/stats.txt', 'data');
		const stats = fs.statSync('/stats.txt');
		const bigintStats = fs.statSync('/stats.txt', { bigint: true });

		assert.equal(fs.Stats.isStats(stats), true);
		assert.equal(fs.Stats.isStats(bigintStats), true);
		assert.equal(bigintStats instanceof fs.Stats, false);

		assert.equal(fs.Stats.isStats({ ...stats }), false);
		assert.equal(fs.Stats.isStats(fs.statfsSync('/')), false);
		assert.equal(fs.Stats.isStats(null), false);
		assert.equal(fs.Stats.isStats(fs.Stats), false);
	});

	test('Stats.from copies stats-like values', () => {
		const stats = fs.statSync('/stats.txt');

		const copy = fs.Stats.from(stats);
		assert(copy instanceof fs.Stats);
		assert.notEqual(copy, stats);
		assert.deepEqual(copy.toJSON(), stats.toJSON());

		const bigint = BigIntStats.from(stats);
		assert(bigint instanceof BigIntStats);
		assert.equal(bigint.size, 4n);
		assert.equal(bigint.mode, BigInt(stats.mode));

		const partial = fs.Stats.from({ size: 10, mode: fs.constants.S_IFDIR | 0o755 });
		assert.equal(partial.size, 10);
		assert(partial.isDirectory());
	});
});
