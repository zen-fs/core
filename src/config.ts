// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Backend, BackendConfiguration, FilesystemOf, SharedConfig } from './backends/backend.js';

import { log, withErrno } from 'kerium';
import { checkOptions, isBackend, isBackendConfig } from './backends/backend.js';
import { defaultContext } from './internal/contexts.js';
import { createCredentials } from './internal/credentials.js';
import { configureCache, FileSystem } from './internal/filesystem.js';
import { exists, mkdir, stat } from './node/promises.js';
import { existsSync, mkdirSync, statSync } from './node/sync.js';
import { _setVFSConfig } from './vfs/config.js';
import { flush, mount, umount, umountSync } from './vfs/shared.js';

/**
 * Update the configuration of a file system.
 * @category Backends and Configuration
 */
export function configureFileSystem(fs: FileSystem, config: SharedConfig): void {
	if (config.cache !== undefined) fs[configureCache]?.(config.cache);
	if (config.caseFold) fs.attributes.set('case_fold', config.caseFold);
}

/**
 * Configuration for a specific mount point
 * @category Backends and Configuration
 */
export type MountConfiguration<T extends Backend> = FilesystemOf<T> | BackendConfiguration<T> | T;

function isMountConfig<T extends Backend>(arg: unknown): arg is MountConfiguration<T> {
	return isBackendConfig(arg) || isBackend(arg) || arg instanceof FileSystem;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return typeof (value as PromiseLike<unknown>)?.then == 'function';
}

/**
 * Retrieve a file system with `configuration`.
 * @category Backends and Configuration
 * @see MountConfiguration
 */
export async function resolveMountConfig<T extends Backend>(configuration: MountConfiguration<T>, _depth = 0): Promise<FilesystemOf<T>> {
	if (typeof configuration !== 'object' || configuration == null) {
		throw log.err(withErrno('EINVAL', 'Invalid options on mount configuration'));
	}

	if (!isMountConfig(configuration)) {
		throw log.err(withErrno('EINVAL', 'Invalid mount configuration'));
	}

	if (configuration instanceof FileSystem) {
		await configuration.ready();
		return configuration;
	}

	configuration = isBackend(configuration) ? ({ backend: configuration } as BackendConfiguration<T>) : { ...configuration };

	for (const [key, value] of Object.entries(configuration)) {
		if (key == 'backend') continue;
		if (!isMountConfig(value)) continue;

		log.info('Resolving nested mount configuration: ' + key);

		if (_depth > 10) {
			throw log.err(withErrno('EINVAL', 'Invalid configuration, too deep and possibly infinite'));
		}

		(configuration as Record<string, FileSystem>)[key] = await resolveMountConfig(value, _depth + 1);
	}

	const { backend } = configuration;

	if (typeof backend.isAvailable == 'function' && !(await backend.isAvailable(configuration))) {
		throw log.err(withErrno('EPERM', 'Backend not available: ' + backend.name));
	}

	checkOptions(backend, configuration);
	const mount = (await backend.create(configuration)) as FilesystemOf<T>;
	configureFileSystem(mount, configuration);
	await mount.ready();
	return mount;
}

/**
 * @experimental
 * Retrieve a file system with `configuration`.
 * @category Backends and Configuration
 * @see MountConfiguration
 */
export function resolveMountConfigSync<T extends Backend>(configuration: MountConfiguration<T>, _depth = 0): FilesystemOf<T> {
	if (typeof configuration !== 'object' || configuration == null) {
		throw log.err(withErrno('EINVAL', 'Invalid options on mount configuration'));
	}

	if (!isMountConfig(configuration)) {
		throw log.err(withErrno('EINVAL', 'Invalid mount configuration'));
	}

	if (configuration instanceof FileSystem) {
		configuration.readySync();
		return configuration;
	}

	configuration = isBackend(configuration) ? ({ backend: configuration } as BackendConfiguration<T>) : { ...configuration };

	for (const [key, value] of Object.entries(configuration)) {
		if (key == 'backend') continue;
		if (!isMountConfig(value)) continue;

		log.info('Resolving nested mount configuration: ' + key);

		if (_depth > 10) {
			throw log.err(withErrno('EINVAL', 'Invalid configuration, too deep and possibly infinite'));
		}

		(configuration as Record<string, FileSystem>)[key] = resolveMountConfigSync(value, _depth + 1);
	}

	const { backend } = configuration;

	if (typeof backend.isAvailable == 'function') {
		const available = backend.isAvailable(configuration);
		if (isThenable(available)) {
			throw log.err(withErrno('EAGAIN', 'Backend availability check would block: ' + backend.name));
		}
		if (!available) {
			throw log.err(withErrno('EPERM', 'Backend not available: ' + backend.name));
		}
	}

	checkOptions(backend, configuration);
	const mountFs = backend.create(configuration);
	if (isThenable(mountFs)) {
		throw log.err(withErrno('EAGAIN', 'Backend initialization would block: ' + backend.name));
	}
	const resolved = mountFs as FilesystemOf<T>;
	configureFileSystem(resolved, configuration);
	resolved.readySync();
	return resolved;
}

/**
 * An object mapping mount points to backends
 * @category Backends and Configuration
 */
export interface ConfigMounts {
	[K: string]: Backend;
}

/**
 * Configuration
 * @category Backends and Configuration
 */
export interface Configuration<T extends ConfigMounts> extends SharedConfig {
	/**
	 * An object mapping mount points to mount configuration
	 */
	mounts: { [K in keyof T]: MountConfiguration<T[K]> };

	/**
	 * The uid to use
	 * @default 0
	 */
	uid: number;

	/**
	 * The gid to use
	 * @default 0
	 */
	gid: number;

	/**
	 * Whether to automatically create some directories (e.g. /tmp)
	 * @default false
	 */
	defaultDirectories: boolean;

	/**
	 * If true, disables *all* permissions checking.
	 *
	 * This can increase performance.
	 * @default false
	 */
	disableAccessChecks: boolean;

	/**
	 * If true, path resolution always walks each directory in a path, checking search permission on each.
	 * This is more correct but can be much slower.
	 * @default false
	 */
	resolveFullWalk: boolean;

	/**
	 * Configurations options for the log.
	 */
	log: log.Configuration;
}

/**
 * Configures ZenFS with single mount point /
 * @category Backends and Configuration
 */
export async function configureSingle<T extends Backend>(configuration: MountConfiguration<T>): Promise<void> {
	if (!isMountConfig(configuration)) {
		throw new TypeError('Invalid single mount point configuration');
	}

	const resolved = await resolveMountConfig(configuration);
	await umount('/');
	mount('/', resolved);
}

/**
 * @experimental
 * Configures ZenFS with single mount point /
 * @category Backends and Configuration
 */
export function configureSingleSync<T extends Backend>(configuration: MountConfiguration<T>): void {
	if (!isMountConfig(configuration)) {
		throw new TypeError('Invalid single mount point configuration');
	}

	const resolved = resolveMountConfigSync(configuration);
	umountSync('/');
	mount('/', resolved);
}

/**
 * Like `fs.mount`, but it also creates missing directories.
 * @privateRemarks
 * This is implemented as a separate function to avoid a circular dependency between vfs/shared.ts and other vfs layer files.
 * @internal
 */
async function mountWithMkdir(path: string, fs: FileSystem): Promise<void> {
	if (path == '/') {
		mount(path, fs);
		return;
	}

	const stats = await stat(path).catch(() => null);
	if (!stats) {
		await mkdir(path, { recursive: true });
	} else if (!stats.isDirectory()) {
		throw withErrno('ENOTDIR', 'Missing directory at mount point: ' + path);
	}
	mount(path, fs);
}

/**
 * Like `fs.mount`, but it also creates missing directories.
 * @privateRemarks
 * This is implemented as a separate function to avoid a circular dependency between vfs/shared.ts and other vfs layer files.
 * @internal
 */
function mountWithMkdirSync(path: string, fs: FileSystem): void {
	if (path == '/') {
		mount(path, fs);
		return;
	}

	let stats: { isDirectory(): boolean } | null = null;
	try {
		stats = statSync(path);
	} catch (error: any) {
		if (error?.code != 'ENOENT') throw error;
	}

	if (!stats) {
		mkdirSync(path, { recursive: true });
	} else if (!stats.isDirectory()) {
		throw withErrno('ENOTDIR', 'Missing directory at mount point: ' + path);
	}
	mount(path, fs);
}

const _defaultDirectories = ['/tmp', '/var', '/etc'];

/**
 * Converts a mount configuration for a backend to one that inherits the shared options of `configuration`.
 */
function inheritConfig<T extends Backend>(mountConfig: MountConfiguration<T>, configuration: SharedConfig): MountConfiguration<T> {
	const config = isBackend(mountConfig) ? ({ backend: mountConfig } as BackendConfiguration<T>) : mountConfig;
	if (!isBackendConfig(config)) return config;
	return { ...config, cache: config.cache ?? configuration.cache, caseFold: config.caseFold ?? configuration.caseFold };
}

/**
 * Configures ZenFS with `configuration`
 * @category Backends and Configuration
 * @see Configuration
 */
export async function configure<T extends ConfigMounts>(configuration: Partial<Configuration<T>>): Promise<void> {
	Object.assign(
		defaultContext.credentials,
		createCredentials({
			uid: configuration.uid || 0,
			gid: configuration.gid || 0,
		}),
	);

	_setVFSConfig({
		checkAccess: !configuration.disableAccessChecks,
		resolveFullWalk: !!configuration.resolveFullWalk,
	});

	if (configuration.log) log.configure(configuration.log);

	/** File systems configured from their mount configuration, which the global configuration does not override */
	const configured = new Set<FileSystem>();

	if (configuration.mounts) {
		// sort to make sure any root replacement is done first
		for (const [_point, mountConfig] of Object.entries(configuration.mounts).sort(([a], [b]) => (a.length > b.length ? 1 : -1))) {
			const point = _point.startsWith('/') ? _point : '/' + _point;

			const config = inheritConfig(mountConfig, configuration);

			const fs = await resolveMountConfig(config);
			if (isBackendConfig(config)) configured.add(fs);
			if (point == '/') await umount('/');
			await mountWithMkdir(point, fs);
		}
	}

	for (const fs of defaultContext.mounts.values()) {
		if (configured.has(fs)) continue;
		configureFileSystem(fs, configuration);
		if (fs[configureCache] && configuration.cache !== undefined) await fs.ready();
	}

	if (configuration.defaultDirectories) {
		for (const dir of _defaultDirectories) {
			if (await exists(dir)) {
				const stats = await stat(dir);
				if (!stats.isDirectory()) log.warn('Default directory exists but is not a directory: ' + dir);
			} else await mkdir(dir);
		}
	}
}

/**
 * @experimental
 * Configures ZenFS with `configuration`
 * @category Backends and Configuration
 * @see Configuration
 */
export function configureSync<T extends ConfigMounts>(configuration: Partial<Configuration<T>>): void {
	Object.assign(
		defaultContext.credentials,
		createCredentials({
			uid: configuration.uid || 0,
			gid: configuration.gid || 0,
		}),
	);

	_setVFSConfig({
		checkAccess: !configuration.disableAccessChecks,
		resolveFullWalk: !!configuration.resolveFullWalk,
	});

	if (configuration.log) log.configure(configuration.log);

	/** File systems configured from their mount configuration, which the global configuration does not override */
	const configured = new Set<FileSystem>();

	if (configuration.mounts) {
		for (const [_point, mountConfig] of Object.entries(configuration.mounts).sort(([a], [b]) => (a.length > b.length ? 1 : -1))) {
			const point = _point.startsWith('/') ? _point : '/' + _point;

			const config = inheritConfig(mountConfig, configuration);

			const fs = resolveMountConfigSync(config);
			if (isBackendConfig(config)) configured.add(fs);
			if (point == '/') umountSync('/');
			mountWithMkdirSync(point, fs);
		}
	}

	for (const fs of defaultContext.mounts.values()) {
		if (!configured.has(fs)) configureFileSystem(fs, configuration);
	}

	if (configuration.defaultDirectories) {
		for (const dir of _defaultDirectories) {
			if (existsSync(dir)) {
				const stats = statSync(dir);
				if (!stats.isDirectory()) log.warn('Default directory exists but is not a directory: ' + dir);
				continue;
			}
			mkdirSync(dir);
		}
	}
}

/**
 * Write cached changes to every mounted file system and sync them.
 * Every file system is synced even if one fails, then the first failure is thrown.
 * @category Backends and Configuration
 */
export async function sync(): Promise<void> {
	let error: Error | undefined;
	for (const [mountPoint, fs] of defaultContext.mounts) {
		try {
			await flush(fs);
		} catch (e) {
			log.err(`Failed to sync ${mountPoint}: ${Error.isError(e) ? e.message : String(e)}`);
			error ??= Error.isError(e) ? e : new Error(String(e));
		}
	}
	if (error) throw error;
}
