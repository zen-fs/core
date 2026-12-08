// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno, type Exception } from 'kerium';
import type * as fs from 'node:fs';
import type { Worker as NodeWorker } from 'node:worker_threads';
import type { OptionalTuple } from 'utilium';
import { contextOf, type V_Context } from './internal/contexts.js';
import { invalidArgumentType, outOfRange } from './node/utils.js';
import type { AbsolutePath } from './path.js';

export type Callback<Args extends unknown[] = [], NoError = null> = (e: Exception | NoError, ...args: OptionalTuple<Args>) => unknown;

/**
 * Normalizes a mode
 * @param def default
 * @internal
 */
export function normalizeMode(mode: unknown, def?: number): number {
	if (typeof mode == 'number') return mode;

	if (typeof mode == 'string') {
		const parsed = parseInt(mode, 8);
		if (!isNaN(parsed)) {
			return parsed;
		}
	}

	if (typeof def == 'number') return def;

	throw withErrno('EINVAL', 'Invalid mode: ' + mode?.toString());
}

/**
 * The largest valid file descriptor, since Node validates them as 32-bit signed integers
 * @internal @hidden
 */
const fd_max = 0x7fffffff;

/**
 * Checks that `fd` is an integer in the range Node accepts for a file descriptor, with the errors Node's native validation throws.
 * @internal
 */
export function validateFD(fd: unknown): asserts fd is number {
	if (typeof fd != 'number') throw invalidArgumentType('fd', 'number', fd);
	if (!Number.isInteger(fd)) throw outOfRange('fd', 'an integer', fd, false);
	if (fd < 0 || fd > fd_max) throw outOfRange('fd', `>= 0 && <= ${fd_max}`, fd, false);
}

/**
 * Normalizes a time to milliseconds since the epoch.
 * Note numbers and numeric strings are seconds, like Node's `toUnixTimestamp`.
 * @internal
 */
export function normalizeTime(time: fs.TimeLike): number {
	// Dates are already in milliseconds
	if (time instanceof Date) return time.getTime();

	const seconds = Number(time);

	if (!Number.isFinite(seconds)) throw withErrno('EINVAL', 'Invalid time.');

	// Negative times mean "now"
	return seconds < 0 ? Date.now() : seconds * 1000;
}

/**
 * Makes a path absolute, keeping each `..` that follows a component so it can be resolved against the real parent.
 * @internal
 */
export function absolute(this: V_Context, path: string): AbsolutePath {
	const parts: string[] = [];
	for (const part of (path.startsWith('/') ? path : contextOf(this).pwd + '/' + path).split('/')) {
		if (!part || part == '.' || (part == '..' && !parts.length)) continue;
		parts.push(part);
	}
	return `/${parts.join('/')}`;
}

/**
 * Whether a path has a `..` component
 * @internal
 */
export function hasParentReference(path: string): boolean {
	return /(^|\/)\.\.(\/|$)/.test(path);
}

/**
 * Normalizes a path.
 * Each `..` that follows a component is kept, since it applies to the real parent once symbolic links are resolved.
 * @internal
 */
export function normalizePath(this: V_Context, p: fs.PathLike, noResolve: boolean = false): string {
	if (typeof p == 'number') throw invalidArgumentType('path', ['string', 'Buffer', 'URL'], p);
	if (p instanceof URL) {
		if (p.protocol != 'file:') throw withErrno('EINVAL', 'URLs must use the file: protocol');
		p = p.pathname;
	}
	p = p.toString();
	if (p.startsWith('file://')) p = p.slice('file://'.length);
	if (p.includes('\x00')) throw withErrno('EINVAL', 'Path can not contain null character');
	if (p.length == 0) throw withErrno('EINVAL', 'Path can not be empty');
	p = p.replaceAll(/[/\\]+/g, '/');

	// Note: PWD is not resolved here, it is resolved later.
	return noResolve ? p : absolute.call(this, p);
}

/**
 * Normalizes options
 * @param options options to normalize
 * @param encoding default encoding
 * @param flag default flag
 * @param mode default mode
 * @internal
 */
export function normalizeOptions(
	options: fs.WriteFileOptions | (fs.EncodingOption & { flag?: fs.OpenMode }) | undefined,
	encoding: BufferEncoding | null = 'utf8',
	flag: string,
	mode: number = 0,
): fs.ObjectEncodingOptions & { flag: string; mode: number } {
	if (typeof options != 'object' || options === null) {
		return {
			encoding: typeof options == 'string' ? options : (encoding ?? null),
			flag,
			mode,
		};
	}

	return {
		encoding: typeof options?.encoding == 'string' ? options.encoding : (encoding ?? null),
		flag: typeof options?.flag == 'string' ? options.flag : flag,
		mode: normalizeMode('mode' in options ? options?.mode : null, mode),
	};
}

export async function waitOnline(worker: NodeWorker): Promise<void> {
	const online = Promise.withResolvers<void>();
	setTimeout(() => online.reject(withErrno('ETIMEDOUT')), 500);
	worker.on('online', online.resolve);
	await online.promise;
}
