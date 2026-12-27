// SPDX-License-Identifier: LGPL-3.0-or-later
// This needs to be in a separate file to avoid circular dependencies
import { withErrno } from 'kerium';
import { warn } from 'kerium/log';
import type { Bound } from 'utilium';
import type * as fs from '../node/index.js';
import type * as path from '../path.js';
import { join, resolve } from '../path.js';
import type { Handle } from '../vfs/file.js';
import type * as xattr from '../vfs/xattr.js';
import type { Credentials, CredentialsInit } from './credentials.js';
import { createCredentials } from './credentials.js';
import type { FileSystem } from './filesystem.js';
import { MountTable } from './mounts.js';

/**
 * Symbol used for context branding
 * @internal @hidden
 */
const kIsContext = Symbol('ZenFSContext');

/**
 * A context used for FS operations
 * @category Contexts
 */
export interface FSContext {
	/** Brand */
	readonly [kIsContext]: boolean;

	/** The unique ID of the context */
	readonly id: number;

	/** The absolute root path of the context */
	root: string;

	/** The current working directory of the context */
	pwd: string;

	/** The credentials of the context, used for access checks */
	readonly credentials: Credentials;

	/** Permission bits cleared from the mode of newly created files and directories */
	umask: number;

	/**
	 * Whether a backslash in a path is an ordinary character, like on POSIX systems, instead of a separator
	 * @default false
	 */
	literalBackslashes: boolean;

	/** A map of open file descriptors to their handles */
	readonly descriptors: Map<number, Handle>;

	/** The parent context, if any. */
	readonly parent: FSContext | null;

	/** The child contexts */
	readonly children: FSContext[];

	/** The mount table for this context */
	mounts: MountTable;
}

export function isContext(obj: unknown): obj is FSContext {
	return typeof obj === 'object' && obj !== null && kIsContext in obj;
}

export function assertContext(ctx: unknown): asserts ctx is FSContext {
	if (!isContext(ctx)) throw warn(withErrno('EINVAL', 'Invalid context provided'));
}

/**
 * maybe an FS context
 */
export type V_Context = unknown;

/**
 * Allows you to restrict operations to a specific root path and set of credentials.
 * @category Contexts
 */
export interface BoundContext extends FSContext {
	fs: Bound<typeof fs, FSContext> & { promises: Bound<typeof fs.promises, FSContext>; xattr: Bound<typeof xattr, FSContext> };

	/** Path functions, bound to the context */
	path: Bound<typeof path, FSContext>;

	/** Creates a new child context with this context as the parent */
	bind(init: ContextInit): BoundContext;

	/** The parent context, if any. */
	parent: FSContext;
}

/**
 * @category Contexts
 */
export interface ContextInit {
	/** The root, inside the parent's root */
	root?: string;
	pwd?: string;
	credentials?: CredentialsInit;
	umask?: number;
	/** Whether a backslash in a path is an ordinary character instead of a separator, which is inherited from the parent by default */
	literalBackslashes?: boolean;
	/** The mount table, which is copied. It is shared with the parent by default. */
	mounts?: Readonly<Record<string, FileSystem>> | ReadonlyMap<string, FileSystem>;
}

/**
 * The default/global context.
 * @internal @hidden
 * @category Contexts
 */
export const defaultContext: FSContext = {
	[kIsContext]: true,
	id: 1,
	root: '/',
	pwd: '/',
	credentials: createCredentials({ uid: 0, gid: 0 }),
	umask: 0o022,
	literalBackslashes: false,
	descriptors: new Map(),
	parent: null,
	children: [],
	mounts: new MountTable(),
};

export function contextOf($: unknown): FSContext {
	return isContext($) ? $ : defaultContext;
}

/** Clears the permission bits of `mode` that are set in the context's umask. */
export function applyUmask($: unknown, mode: number): number {
	return mode & ~(contextOf($).umask & 0o777);
}

// 1 is reserved for the global/default context
let _nextId = 2;

/** Throws `EPERM` if `parent` may not give a child context `credentials`, since only root can raise them */
function assertCanSetCredentials(parent: Credentials, credentials: Credentials): void {
	if (parent.euid === 0) return;

	const uids = [parent.uid, parent.euid, parent.suid];
	const gids = [parent.gid, parent.egid, parent.sgid];

	if (
		[credentials.uid, credentials.euid, credentials.suid].every(uid => uids.includes(uid))
		&& [credentials.gid, credentials.egid, credentials.sgid].every(gid => gids.includes(gid))
		&& credentials.groups.every(gid => parent.groups.includes(gid))
	)
		return;

	throw withErrno('EPERM', 'Only root can give a context different credentials');
}

/**
 * Create a blank FS Context
 * @internal
 * @category Contexts
 *
 * This exists so that `kIsContext` is not exported and to make sure the context is "secure".
 */
export function createChildContext(parent: FSContext, init: ContextInit = {}): FSContext & { parent: FSContext } {
	assertContext(parent);

	const { pwd = parent.pwd, umask = parent.umask, literalBackslashes = parent.literalBackslashes, mounts } = init;

	const inner = resolve('/', init.root ?? '/');
	const root = inner == '/' ? parent.root : join(parent.root, inner);

	const credentials = createCredentials(init.credentials ?? structuredClone(parent.credentials));
	assertCanSetCredentials(parent.credentials, credentials);

	const ctx: FSContext & { parent: FSContext } = {
		[kIsContext]: true,
		id: _nextId++,
		root,
		pwd,
		credentials,
		umask,
		literalBackslashes,
		descriptors: new Map(),
		parent: parent,
		children: [],
		mounts: mounts ? new MountTable(mounts) : parent.mounts,
	};

	Object.defineProperties(ctx, {
		id: { configurable: false, writable: false },
		credentials: { configurable: false, writable: false },
		descriptors: { configurable: false, writable: false },
		parent: { configurable: false, writable: false },
		children: { configurable: false, writable: false },
	});

	return ctx;
}
