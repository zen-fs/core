// SPDX-License-Identifier: LGPL-3.0-or-later
import { bindContext, configure, fs, InMemory } from '@zenfs/core';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { canary } from 'utilium';

fs.mkdirSync('/ctx');
const context = bindContext({ root: '/ctx' });
const ctx = context.fs;

suite('Context', () => {
	test('create a file', () => {
		ctx.writeFileSync('/example.txt', 'not in real root!');
		assert.deepEqual(fs.readdirSync('/'), ['ctx']);
		assert(fs.readdirSync('/ctx').includes('example.txt'));
	});

	test('linking', async () => {
		await ctx.promises.symlink('/example.txt', '/link');
		assert.equal(await ctx.promises.readlink('link', 'utf8'), '/example.txt');
		assert.equal(await fs.promises.readlink('/ctx/link'), '/example.txt');
		assert.deepEqual(await ctx.promises.readFile('/link', 'utf-8'), await fs.promises.readFile('/ctx/example.txt', 'utf-8'));

		// The symlink should only work inside the chroot /ctx
		assert.throws(() => fs.readFileSync('/ctx/link'));
	});

	test('path resolution', async () => {
		// Correct/normal
		assert.equal(ctx.realpathSync('/'), '/');
		assert.equal(ctx.realpathSync('example.txt'), '/example.txt');
		assert.equal(ctx.realpathSync('../link'), '/example.txt');
		assert.equal(await ctx.promises.realpath('/../link'), '/example.txt');

		assert.equal(fs.realpathSync('/ctx/link'), '/example.txt');
	});

	test('break-out fails', () => {
		assert.notDeepEqual(ctx.readdirSync('/../../../'), ['ctx']);
	});

	test('watch should consider context', async () => {
		let lastFile: string | null = null,
			events = 0;
		const watcher = ctx.promises.watch('/', { recursive: true });

		const silence = canary();
		const promise = (async () => {
			for await (const event of watcher) {
				lastFile = event.filename;
				if (++events == 2) return;
			}
		})();
		silence();
		await ctx.promises.writeFile('/xpto.txt', 'in real root');
		assert.equal(lastFile, 'xpto.txt');
		await ctx.promises.unlink('/xpto.txt');
		assert.equal(lastFile, 'xpto.txt');
		await watcher.return!();
		await promise;
	});

	test('Path resolution of / with context root and mount point being the same #226', async () => {
		await configure({
			mounts: { '/bananas': InMemory },
		});

		const bananas = bindContext({ root: '/bananas' });

		fs.writeFileSync('/bananas/yellow', 'true');

		assert.deepEqual(bananas.fs.readdirSync('/'), ['yellow']);
	});

	test('Different working directory #263', () => {
		ctx.mkdirSync('/test');
		context.pwd = '/test';

		assert.equal(ctx.realpathSync('.'), '/test');
	});

	test('globSync should keep the context', () => {
		ctx.mkdirSync('/globbed');
		ctx.writeFileSync('/globbed/inside.txt', 'in the context');

		fs.mkdirSync('/globbed');
		fs.writeFileSync('/globbed/outside.txt', 'not in the context');

		const results = ctx.globSync('**/*.txt', { cwd: '/' });
		assert(results.includes('globbed/inside.txt'), 'should match files in the context root');
		assert(!results.includes('globbed/outside.txt'), 'should not match files outside the context root');
	});

	test('glob should keep the context', async () => {
		const results = await Array.fromAsync(ctx.promises.glob('**/*.txt', { cwd: '/' }));

		assert(results.includes('globbed/inside.txt'));
		assert(!results.includes('globbed/outside.txt'), 'should not match files outside the context root');
	});

	test('glob resolves a relative cwd against the context', () => {
		const { pwd } = context;
		context.pwd = '/';

		assert.deepEqual(ctx.globSync('*', { cwd: '/globbed' }), ['inside.txt']);
		assert.deepEqual(ctx.globSync('*', { cwd: 'globbed' }), ['inside.txt']);

		context.pwd = pwd;
	});

	test('glob defaults cwd to the working directory of the context', () => {
		const { pwd } = context;
		context.pwd = '/globbed';

		assert.deepEqual(ctx.globSync('*'), ['inside.txt']);

		context.pwd = pwd;
	});

	test('copyFileSync should keep the context #307', () => {
		ctx.writeFileSync('/source.txt', 'not in real root!');
		ctx.copyFileSync('/source.txt', '/copy.txt');

		assert.equal(ctx.readFileSync('/copy.txt', 'utf-8'), 'not in real root!');
		assert(fs.readdirSync('/ctx').includes('copy.txt'));
	});

	test('bindContext should resolve root relative to the parent context', () => {
		fs.mkdirSync('/secure/inner', { recursive: true });
		fs.mkdirSync('/outside');
		const secure = bindContext({ root: '/secure' });

		assert.equal(secure.bind({ root: '/inner' }).root, '/secure/inner');
		assert.equal(secure.bind({ root: '../../inner' }).root, '/secure/inner');
		assert.equal(secure.bind({}).root, '/secure');
		assert.throws(() => secure.bind({ root: '/outside' }), { code: 'ENOENT' });
		assert.throws(() => bindContext({ root: '/missing' }), { code: 'ENOENT' });
	});

	test('only root can give a bound context different credentials', () => {
		const user = bindContext({ credentials: { uid: 333, gid: 333 } });

		assert.throws(() => user.bind({ credentials: { uid: 0, gid: 0 } }), { code: 'EPERM' });
		assert.throws(() => user.bind({ credentials: { uid: 500, gid: 333 } }), { code: 'EPERM' });
		assert.throws(() => user.bind({ credentials: { uid: 333, gid: 333, groups: [0] } }), { code: 'EPERM' });
		assert.equal(user.bind({ credentials: { uid: 333, gid: 333 } }).credentials.uid, 333);
		assert.equal(user.bind({}).credentials.uid, 333);
	});

	test('only an effective uid of 0 can chroot', () => {
		fs.mkdirSync('/chroot/inner', { recursive: true });
		const rootGroup = bindContext({ root: '/chroot', credentials: { uid: 1000, gid: 0 } });
		assert.throws(() => fs.chroot.call(rootGroup, '/inner'), { code: 'EPERM' });

		const root = bindContext({ root: '/chroot' });
		fs.chroot.call(root, '/inner');
		assert.equal(root.root, '/chroot/inner');
	});

	test('chroot stays inside the current root', () => {
		fs.mkdirSync('/jail/jailbreak', { recursive: true });
		const jail = bindContext({ root: '/jail' });
		fs.chroot.call(jail, '../jailbreak');
		assert.equal(jail.root, '/jail/jailbreak');
	});

	test('chroot keeps open files usable', () => {
		fs.mkdirSync('/opened/inner', { recursive: true });
		const opened = bindContext({ root: '/opened' });
		const fd = opened.fs.openSync('/inner/file', 'w');

		fs.chroot.call(opened, '/inner');
		opened.fs.writeSync(fd, 'data');
		opened.fs.closeSync(fd);
		assert.equal(opened.fs.readFileSync('/file', 'utf8'), 'data');
	});

	test('umask is inherited by children', () => {
		const parent = bindContext({ umask: 0o027 });
		assert.equal(parent.bind({}).umask, 0o027);
		assert.equal(parent.bind({ umask: 0o077 }).umask, 0o077);
	});

	test('the default umask gives the same modes as Node', async () => {
		fs.mkdirSync('/defaults');
		const defaults = bindContext({ root: '/defaults' });
		assert.equal(defaults.umask, 0o022);

		defaults.fs.writeFileSync('/file', '');
		assert.equal(defaults.fs.statSync('/file').mode & 0o7777, 0o644);

		defaults.fs.mkdirSync('/dir');
		assert.equal(defaults.fs.statSync('/dir').mode & 0o7777, 0o755);

		const stream = defaults.fs.createWriteStream('/stream');
		await new Promise<void>((resolve, reject) => stream.end('data', (error?: Error | null) => (error ? reject(error) : resolve())));
		assert.equal(defaults.fs.statSync('/stream').mode & 0o7777, 0o644);
	});

	test('umask applies to created files and directories', async () => {
		fs.mkdirSync('/masked');
		const masked = bindContext({ root: '/masked', umask: 0o027 });

		masked.fs.writeFileSync('/sync.txt', '', { mode: 0o666 });
		assert.equal(masked.fs.statSync('/sync.txt').mode & 0o7777, 0o640);

		await masked.fs.promises.writeFile('/async.txt', '', { mode: 0o666 });
		assert.equal(masked.fs.statSync('/async.txt').mode & 0o7777, 0o640);

		masked.fs.mkdirSync('/a/b', { recursive: true, mode: 0o777 });
		assert.equal(masked.fs.statSync('/a').mode & 0o7777, 0o750);
		assert.equal(masked.fs.statSync('/a/b').mode & 0o7777, 0o750);

		await masked.fs.promises.mkdir('/c', 0o1777);
		assert.equal(masked.fs.statSync('/c').mode & 0o7777, 0o1750);

		masked.fs.symlinkSync('/sync.txt', '/link');
		assert.equal(masked.fs.lstatSync('/link').mode & 0o7777, 0o777);

		masked.fs.chmodSync('/sync.txt', 0o666);
		assert.equal(masked.fs.statSync('/sync.txt').mode & 0o7777, 0o666);
	});

	test('backslashes separate components unless they are literal', async () => {
		fs.mkdirSync('/backslashes/a', { recursive: true });
		const windows = bindContext({ root: '/backslashes' });
		const posix = bindContext({ root: '/backslashes', literalBackslashes: true });
		assert.equal(posix.bind({}).literalBackslashes, true);
		assert.equal(windows.literalBackslashes, false);

		windows.fs.writeFileSync('a\\b', 'separated');
		posix.fs.writeFileSync('a\\b', 'literal');
		assert.deepEqual(posix.fs.readdirSync('/').sort(), ['a', 'a\\b']);
		assert.equal(posix.fs.readFileSync('/a/b', 'utf8'), 'separated');
		assert.equal(await posix.fs.promises.readFile('/a\\b', 'utf8'), 'literal');
		assert.equal(await windows.fs.promises.readFile('/a\\b', 'utf8'), 'separated');

		posix.fs.symlinkSync('a\\b', '/link');
		assert.equal(posix.fs.readlinkSync('/link'), 'a\\b');
		assert.equal(posix.fs.readFileSync('/link', 'utf8'), 'literal');
		assert.equal(posix.fs.realpathSync('/link'), '/a\\b');

		posix.fs.renameSync('/a\\b', '/c\\d');
		assert.deepEqual(posix.fs.globSync('c*'), ['c\\d']);
		assert.match(posix.fs.mkdtempSync('/x\\'), /^\/x\\/);
		posix.fs.rmSync('/c\\d');
		assert.equal(posix.fs.existsSync('/c\\d'), false);
	});
});
