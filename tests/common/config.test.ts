// SPDX-License-Identifier: LGPL-3.0-or-later
import {
	configure,
	configureSingleSync,
	configureSync,
	defaultContext,
	fs,
	InMemory,
	resolveMountConfig,
	SingleBuffer,
	type Backend,
} from '@zenfs/core';
import { Errno } from 'kerium';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

const AsyncBackend = {
	name: 'AsyncBackend',
	options: {},
	async create() {
		await Promise.resolve();
		return InMemory.create({ label: 'async-backend' });
	},
} satisfies Backend;

suite('Sync configuration', () => {
	test('configureSingleSync mounts root synchronously', () => {
		configureSingleSync({ backend: InMemory, label: 'sync-root' });
		assert.equal(defaultContext.mounts.get('/')?.label, 'sync-root');

		fs.writeFileSync('/sync-file', 'sync');
		assert.equal(fs.readFileSync('/sync-file', 'utf8'), 'sync');
	});

	test('configureSync mounts additional directories', () => {
		configureSync({
			mounts: {
				tmp: { backend: InMemory, label: 'sync-tmp' },
			},
		});

		assert.ok(defaultContext.mounts.has('/tmp'));
		fs.writeFileSync('/tmp/sync.txt', 'ok');
		assert.equal(fs.readFileSync('/tmp/sync.txt', 'utf8'), 'ok');

		fs.umountSync('/tmp');
		fs.rmSync('/tmp', { recursive: true, force: true });
	});

	test('configureSync rejects asynchronous backends', () => {
		assert.throws(
			() =>
				configureSync({
					mounts: { '/': { backend: AsyncBackend } },
				}),
			{ errno: Errno.EAGAIN },
		);
	});

	test('configureSingleSync works with SingleBuffer', () => {
		const buffer = new ArrayBuffer(0x20000);
		configureSingleSync({ backend: SingleBuffer, buffer });

		fs.writeFileSync('/sb.txt', 'single-buffer');
		assert.equal(fs.readFileSync('/sb.txt', 'utf8'), 'single-buffer');
	});
});

/** A backend whose options are all file systems */
const Nested = {
	name: 'Nested',
	options: {},
	create() {
		return InMemory.create({ label: 'nested' });
	},
} satisfies Backend;

suite('Configuration', () => {
	test('a failed configuration of / keeps the current root', async () => {
		fs.writeFileSync('/kept', 'root');

		await assert.rejects(configure({ mounts: { '/': { backend: InMemory, maxSize: 'nonsense' } } }), { code: 'EINVAL' });
		assert.equal(fs.readFileSync('/kept', 'utf8'), 'root');

		assert.throws(() => configureSync({ mounts: { '/': { backend: InMemory, maxSize: 'nonsense' } } }), { code: 'EINVAL' });
		assert.equal(fs.readFileSync('/kept', 'utf8'), 'root');
	});

	test('configuration objects are not changed', async () => {
		const inner = { backend: InMemory };
		const outer = { backend: Nested, inner };
		await resolveMountConfig(outer);
		assert.equal(outer.inner, inner);

		const mountConfig = { backend: InMemory };
		await configure({ caseFold: 'lower', mounts: { '/unchanged': mountConfig } });
		assert.deepEqual(mountConfig, { backend: InMemory });

		await fs.umount('/unchanged');
		fs.rmdirSync('/unchanged');
	});

	test('sibling file systems in a configuration do not count toward the depth limit', async () => {
		const config = { backend: Nested, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['fs' + i, InMemory])) };
		await assert.doesNotReject(resolveMountConfig(config));
	});
});
