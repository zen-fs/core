// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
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
});
