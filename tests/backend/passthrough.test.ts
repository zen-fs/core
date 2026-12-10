// SPDX-License-Identifier: LGPL-3.0-or-later
import { fs, PassthroughFS } from '@zenfs/core';
import assert from 'node:assert/strict';
import * as nodeFS from 'node:fs';
import { tmpdir } from 'node:os';
import { after, suite, test } from 'node:test';
import { setupLogs } from '@zenfs/devel/tests/logs';
setupLogs();

const prefix = nodeFS.mkdtempSync(tmpdir() + '/zenfs-passthrough-');
const passthrough = new PassthroughFS(nodeFS, prefix);
fs.mount('/passthrough', passthrough);

suite('Passthrough', () => {
	test('truncating a file truncates the host file', async () => {
		fs.writeFileSync('/passthrough/sync', 'hello world');
		const fd = fs.openSync('/passthrough/sync', 'r+');
		fs.ftruncateSync(fd, 3);
		fs.closeSync(fd);
		assert.equal(nodeFS.readFileSync(prefix + '/sync', 'utf8'), 'hel');

		await fs.promises.writeFile('/passthrough/async', 'hello world');
		await using handle = await fs.promises.open('/passthrough/async', 'r+');
		await handle.truncate(3);
		await handle.close();
		assert.equal(nodeFS.readFileSync(prefix + '/async', 'utf8'), 'hel');
	});

	test('touch only changes the metadata given', async () => {
		nodeFS.writeFileSync(prefix + '/touched', 'hello world', { mode: 0o640 });

		passthrough.touchSync('/touched', { size: 5 });
		await passthrough.touch('/touched', { size: 3 });
		await passthrough.touch('/touched', { mode: 0o100600 });

		const { mode, size } = nodeFS.statSync(prefix + '/touched');
		assert.equal(size, 3);
		assert.equal(mode & 0o7777, 0o600);
	});

	after(() => nodeFS.rmSync(prefix, { recursive: true }));
});
