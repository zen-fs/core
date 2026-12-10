// SPDX-License-Identifier: LGPL-3.0-or-later
import { withErrno } from 'kerium';
import type { CreationOptions, FileSystem } from '../internal/filesystem.js';
import type { InodeLike } from '../internal/inode.js';
import type { Mixin } from './shared.js';

/**
 * @internal
 */
export interface ReadonlyMixin {
	rename(oldPath: string, newPath: string): Promise<never>;
	renameSync(oldPath: string, newPath: string): never;
	createFile(path: string, options: CreationOptions): Promise<never>;
	createFileSync(path: string, options: CreationOptions): never;
	unlink(path: string): Promise<never>;
	unlinkSync(path: string): never;
	rmdir(path: string): Promise<never>;
	rmdirSync(path: string): never;
	mkdir(path: string, options: CreationOptions): Promise<never>;
	mkdirSync(path: string, options: CreationOptions): never;
	link(target: string, link: string): Promise<never>;
	linkSync(target: string, link: string): never;
	touch(path: string, metadata: Partial<InodeLike>): Promise<never>;
	touchSync(path: string, metadata: Partial<InodeLike>): never;
	sync(): Promise<void>;
	syncSync(): void;
	write(path: string, buffer: Uint8Array, offset: number): Promise<never>;
	writeSync(path: string, buffer: Uint8Array, offset: number): never;
}

/**
 * Implements the non-readonly methods to throw `EROFS`
 * @category Internals
 */
/* eslint-disable @typescript-eslint/require-await */
export function Readonly<T extends abstract new (...args: any[]) => FileSystem>(FS: T): Mixin<T, ReadonlyMixin> {
	abstract class ReadonlyFS extends FS {
		public constructor(...args: any[]) {
			super(...args);
			this.attributes.set('no_write');
		}

		public async rename(): Promise<never> {
			throw withErrno('EROFS');
		}

		public renameSync(): never {
			throw withErrno('EROFS');
		}

		public async createFile(): Promise<never> {
			throw withErrno('EROFS');
		}

		public createFileSync(): never {
			throw withErrno('EROFS');
		}

		public async unlink(): Promise<never> {
			throw withErrno('EROFS');
		}

		public unlinkSync(): never {
			throw withErrno('EROFS');
		}

		public async rmdir(): Promise<never> {
			throw withErrno('EROFS');
		}

		public rmdirSync(): never {
			throw withErrno('EROFS');
		}

		public async mkdir(): Promise<never> {
			throw withErrno('EROFS');
		}

		public mkdirSync(): never {
			throw withErrno('EROFS');
		}

		public async link(): Promise<never> {
			throw withErrno('EROFS');
		}

		public linkSync(): never {
			throw withErrno('EROFS');
		}

		public async touch(): Promise<never> {
			throw withErrno('EROFS');
		}

		public touchSync(): never {
			throw withErrno('EROFS');
		}

		public async sync(): Promise<void> {}

		public syncSync(): void {}

		public async write(): Promise<never> {
			throw withErrno('EROFS');
		}

		public writeSync(): never {
			throw withErrno('EROFS');
		}

		public streamWrite(): never {
			throw withErrno('EROFS');
		}
	}
	return ReadonlyFS;
}
/* eslint-enable @typescript-eslint/require-await */
