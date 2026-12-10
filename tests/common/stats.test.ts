// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs } from '@zenfs/core';
import { BigIntStats } from '@zenfs/core/node/stats.js';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

suite('Stats', () => {
	test('Stats.from copies stats-like values', () => {
		fs.writeFileSync('/stats.txt', 'data');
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

		assert.equal(fs.Stats.from({}).mode, fs.constants.S_IFREG | 0o644);
	});

	test('nanosecond timestamps keep fractions of a millisecond', () => {
		fs.writeFileSync('/ns.txt', 'data');
		fs.utimesSync('/ns.txt', 1.00025, 1.00025);
		const stats = fs.statSync('/ns.txt');
		assert.equal(stats.mtimeNs, 1_000_250_000n);
		assert.equal(BigIntStats.from(stats).mtimeNs, 1_000_000_000n);
	});

	test('statfs reports whole blocks', () => {
		fs.writeFileSync('/statfs.txt', 'data');
		const stats = fs.statfsSync('/');
		assert(Number.isInteger(stats.blocks) && Number.isInteger(stats.bfree) && Number.isInteger(stats.bavail));
		assert.equal(fs.statfsSync('/', { bigint: true }).bfree, BigInt(stats.bfree));
	});
});
