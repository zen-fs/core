// SPDX-License-Identifier: LGPL-3.0-or-later
import { setUVMessage, UV, type Exception } from 'kerium';
import type { BoundContext, ContextInit, FSContext, V_Context } from './internal/contexts.js';
import { contextOf, createChildContext } from './internal/contexts.js';
import * as fs from './node/index.js';
import { getPromisified, setPromisified } from './node/utils.js';
import * as path from './path.js';
import * as xattr from './vfs/xattr.js';

export type { BoundContext, ContextInit, FSContext, V_Context };

/**
 * A map of all contexts.
 * @internal
 * @category Contexts
 */
export const boundContexts = new Map<number, BoundContext>();

/**
 * Binds each function in a module to a context, leaving classes unbound so their static members are kept.
 * @todo explore whether we can bind classes if needed.
 */
function bindModule<T extends object>(module: T, ctx: V_Context): T {
	return Object.fromEntries(
		Object.entries(module).map(([key, value]) => [
			key,
			typeof value == 'function' && !/^class\b/.test(Function.prototype.toString.call(value)) ? value.bind(ctx) : value,
		]),
	) as T;
}

/**
 * Allows you to restrict operations to a specific root path and set of credentials.
 * The root is inside the current root, and the credentials are copied from the current context unless they are given.
 * Only root can give a context different credentials.
 * @category Contexts
 */
export function bindContext(this: V_Context, init: ContextInit = {}): BoundContext {
	const ctx = createChildContext(contextOf(this), init);

	let stats: fs.Stats;
	try {
		stats = fs.statSync.call<FSContext, [string], fs.Stats>(ctx, '/');
	} catch (error) {
		throw setUVMessage(Object.assign(error as Exception, { syscall: 'chroot', path: ctx.root }));
	}
	if (!stats.isDirectory()) throw UV('ENOTDIR', { syscall: 'chroot', path: ctx.root });

	const boundFS = bindModule(fs, ctx);
	boundFS.realpath.native = boundFS.realpath;
	boundFS.realpathSync.native = boundFS.realpathSync;
	for (const [name, value] of Object.entries(fs)) {
		const promisified = getPromisified(value);
		if (promisified) setPromisified(boundFS[name as keyof typeof boundFS], promisified.bind(ctx));
	}

	const bound = Object.assign(ctx, {
		fs: {
			...boundFS,
			Utf8Stream: fs.Utf8Stream._withContext(ctx),
			promises: bindModule(fs.promises, ctx),
			xattr: bindModule(xattr, ctx),
		},
		path: bindModule(path, ctx),
		bind: (init: ContextInit) => {
			const child = bindContext.call(ctx, init);
			ctx.children.push(child);
			return child;
		},
	}) satisfies BoundContext;

	boundContexts.set(ctx.id, bound);

	return bound;
}
