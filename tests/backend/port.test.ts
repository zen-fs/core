// SPDX-License-Identifier: LGPL-3.0-or-later
import type { InMemoryStore, StoreFS } from '@zenfs/core';
import {
	InMemory,
	Inode,
	Port,
	PortFS,
	RPC,
	attachFS,
	configure,
	configureSingle,
	detachFS,
	fs,
	resolveMountConfig,
	resolveRemoteMount,
} from '@zenfs/core';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, mock, suite, test } from 'node:test';
import { MessageChannel, Worker } from 'node:worker_threads';
import { setupLogs } from '@zenfs/devel/tests/logs';
setupLogs();

// Tests a mis-configured `Port` using a MessageChannel

const timeoutChannel = new MessageChannel();
timeoutChannel.port2.unref();

await suite('Timeout', () => {
	test('Misconfiguration', async () => {
		const configured = configure({
			mounts: {
				'/tmp-timeout': { backend: InMemory, label: 'tmp' },
				'/port': { backend: Port, port: timeoutChannel.port1, timeout: 100 },
			},
		});

		await assert.rejects(configured, { code: 'ETIMEDOUT' });
	});

	test('Remote not attached', async () => {
		const configured = configureSingle({ backend: Port, port: timeoutChannel.port1, timeout: 100 });

		await assert.rejects(configured, { code: 'ETIMEDOUT' });
	});

	after(() => {
		timeoutChannel.port1.unref();
	});
});

// Test configuration

const configPort = new Worker(import.meta.dirname + '/config.worker.js');
await once(configPort, 'online');

suite('Remote FS with resolveRemoteMount', () => {
	const content = 'FS is in a port';

	test('Configuration', async () => {
		await configureSingle({ backend: Port, port: configPort, timeout: 1000 });
	});

	test('Write', async () => {
		await fs.promises.writeFile('/test', content);
	});

	test('Read', async () => {
		assert.equal(await fs.promises.readFile('/test', 'utf8'), content);
	});

	after(async () => {
		await configPort.terminate();
		configPort.unref();
	});
});

// Test using a message channel

const channel = new MessageChannel(),
	content = 'FS is in a port';
let tmpfs: StoreFS<InMemoryStore>;

await suite('FS with MessageChannel', () => {
	test('configuration', async () => {
		tmpfs = await resolveMountConfig({ backend: InMemory, label: 'tmp' });
		attachFS(channel.port2, tmpfs);
		await configureSingle({ backend: Port, port: channel.port1, cache: false, timeout: 1000 });
	});

	test('write', async () => {
		await fs.promises.writeFile('/test', content);
	});

	test('remote content', async () => {
		fs.mount('/tmp', tmpfs);
		assert.equal(fs.readFileSync('/tmp/test', 'utf8'), content);
		await fs.umount('/tmp');
	});

	test('read', async () => {
		assert.equal(await fs.promises.readFile('/test', 'utf8'), content);
	});

	test('readFileSync should throw', () => {
		assert.throws(() => fs.readFileSync('/test', 'utf8'), { code: 'ENOTSUP' });
	});

	after(() => {
		channel.port1.close();
		channel.port2.close();
		channel.port1.unref();
		channel.port2.unref();
	});
});

// Test using a worker

const remotePort = new Worker(import.meta.dirname + '/remote.worker.js');

await suite('Remote FS', () => {
	const content = 'FS is in a port';

	test('Configuration', async () => {
		await configureSingle({ backend: Port, port: remotePort, timeout: 1000 });
	});

	test('Write', async () => {
		await fs.promises.writeFile('/test', content);
	});

	test('Read', async () => {
		assert.equal(await fs.promises.readFile('/test', 'utf8'), content);
	});

	after(async () => {
		await remotePort.terminate();
		remotePort.unref();
	});
});

/** Connected objects that are treated as WebSockets */
function socketPair(): [WebSocket, WebSocket] {
	class Socket extends EventTarget {
		public peer?: Socket;

		public send(data: string): void {
			queueMicrotask(() => this.peer!.dispatchEvent(new MessageEvent('message', { data })));
		}
	}

	Object.setPrototypeOf(Socket.prototype, WebSocket.prototype);

	const local = new Socket();
	const remote = new Socket();
	local.peer = remote;
	remote.peer = local;
	return [local as unknown as WebSocket, remote as unknown as WebSocket];
}

suite('JSON-encoded messages', () => {
	test('Buffers are sent as their data', async () => {
		const [local, remote] = socketPair();
		await resolveRemoteMount(remote, { backend: InMemory });
		const portFS = new PortFS(local, 1000);
		await portFS.ready();

		await portFS.createFile('/file', { mode: 0o644, uid: 0, gid: 0 });
		assert.equal(await portFS.write('/file', Buffer.from('data'), 0), 4);

		const data = new Uint8Array(4);
		await portFS.read('/file', data, 0, 4);
		assert.deepEqual(data, new TextEncoder().encode('data'));
	});

	test('touch only changes the metadata given', async () => {
		const [local, remote] = socketPair();
		const remoteFS = await resolveRemoteMount(remote, { backend: InMemory });
		const portFS = new PortFS(local, 1000);
		await portFS.ready();

		await portFS.createFile('/touched', { mode: 0o100640, uid: 5, gid: 6 });
		await portFS.touch('/touched', { size: 3 });

		const { mode, uid, gid, size } = await remoteFS.stat('/touched');
		assert.deepEqual({ mode, uid, gid, size }, { mode: 0o100640, uid: 5, gid: 6, size: 3 });

		const inode = new Inode(await portFS.stat('/touched'));
		inode.attributes.set('user.test', new TextEncoder().encode('value'));
		await portFS.touch('/touched', inode);
		assert.deepEqual((await remoteFS.stat('/touched')).attributes?.get('user.test'), new TextEncoder().encode('value'));
	});

	test('detachFS stops handling requests', async () => {
		const [local, remote] = socketPair();
		const remoteFS = await resolveMountConfig({ backend: InMemory });
		attachFS(remote, remoteFS);
		detachFS(remote, remoteFS);
		await assert.rejects(new PortFS(local, 100).ready(), { code: 'ETIMEDOUT' });

		const { port1, port2 } = new MessageChannel();
		attachFS(port2, remoteFS);
		detachFS(port2, remoteFS);
		await assert.rejects(new PortFS(port1, 100).ready(), { code: 'ETIMEDOUT' });
		port1.close();
	});

	test('removed handlers are not called', () => {
		const [socket] = socketPair();
		const port = RPC.fromWebSocket(socket);
		const handler = mock.fn();
		port.addHandler(handler);
		port.removeHandler(handler);
		socket.dispatchEvent(new MessageEvent('message', { data: RPC.encodeMessage({ _zenfs: true, id: '', method: 'sync', stack: '' }) }));
		assert.equal(handler.mock.callCount(), 0);
	});
});
