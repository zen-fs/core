// SPDX-License-Identifier: LGPL-3.0-or-later
import { resolve } from '../path.js';
import type { FileSystem } from './filesystem.js';

/**
 * @category Backends and Configuration
 */
export interface MountOptions {
	/**
	 * The path on the file system of what is mounted, which can be a file.
	 * @default '/'
	 */
	prefix?: string;

	/**
	 * Whether changes through this mount throw `EROFS`. Other mounts of the same file system are not affected.
	 * @default false
	 */
	readonly?: boolean;
}

/**
 * A file system, or a part of one, that is mounted somewhere
 * @category Backends and Configuration
 */
export interface Mount {
	/** Where it is mounted, regardless of the root of the context */
	readonly path: string;
	readonly fs: FileSystem;
	/** The path on the file system of what is mounted */
	readonly prefix: string;
	/** Changing this also affects files that are already open */
	readonly: boolean;
}

/** Whether `path` is `directory` or inside of it */
function isInside(path: string, directory: string): boolean {
	return directory == '/' || (path.startsWith(directory) && (path.length == directory.length || path[directory.length] == '/'));
}

/**
 * The file systems that are mounted, by path.
 * @category Contexts
 */
export class MountTable extends Map<string, FileSystem> {
	protected readonly byPath = new Map<string, Mount>();

	/** Every mount, where the ones inside of others come first */
	protected sorted?: Mount[];

	/** @param init The mounts to start with. The options of another `MountTable` are copied. */
	public constructor(init: Readonly<Record<string, FileSystem>> | ReadonlyMap<string, FileSystem> = {}) {
		super();
		for (const [path, fs] of init instanceof Map ? init : Object.entries(init)) {
			this.set(path, fs, init instanceof MountTable ? init.getAt(path) : undefined);
		}
	}

	public override set(path: string, fs: FileSystem, { prefix = '/', readonly = false }: MountOptions = {}): this {
		this.byPath.set(path, { path, fs, prefix: resolve('/', prefix), readonly });
		this.sorted = undefined;
		return super.set(path, fs);
	}

	public override delete(path: string): boolean {
		this.byPath.delete(path);
		this.sorted = undefined;
		return super.delete(path);
	}

	public override clear(): void {
		this.byPath.clear();
		this.sorted = undefined;
		super.clear();
	}

	/** Get what is mounted at exactly `path` */
	public getAt(path: string): Mount | undefined {
		return this.byPath.get(path);
	}

	/** Get the mount that `path` is on */
	public mountOf(path: string): Mount | undefined {
		this.sorted ??= [...this.byPath.values()].sort((a, b) => b.path.length - a.path.length);
		for (const mount of this.sorted) if (isInside(path, mount.path)) return mount;
	}
}
