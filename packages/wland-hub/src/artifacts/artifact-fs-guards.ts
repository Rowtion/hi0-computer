import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { realpathCanonical, realpathCanonicalAsync } from '../platform.js';
import { assertSafeSharedAncestors, assertSafeSharedAncestorsAsync } from '../space-config.js';

const DB_FILE_SUFFIXES = ['', '-wal', '-shm'] as const;

export function assertArtifactDbFilesSafeSync(dir: string): void {
  for (const suffix of DB_FILE_SUFFIXES) {
    assertFileNotSymlinkOrDirSync(join(dir, `data.db${suffix}`), `data.db${suffix}`);
  }
}

export async function checkArtifactDbFilesSafeAsync(dir: string): Promise<boolean> {
  let hasDb = false;
  for (const suffix of DB_FILE_SUFFIXES) {
    const exists = await assertFileNotSymlinkOrDirAsync(join(dir, `data.db${suffix}`), `data.db${suffix}`);
    if (suffix === '') hasDb = exists;
  }
  return hasDb;
}

export function resolveSafeArtifactDirSync(rawDir: string | null): string | null {
  if (!rawDir) return null;
  try {
    const resolved = resolve(rawDir);
    const lst = lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const dirReal = realpathCanonical(resolved);
    assertSafeSharedAncestors(dirReal, dirReal, false);
    return dirReal;
  } catch {
    return null;
  }
}

export async function resolveSafeArtifactDirAsync(rawDir: string | null): Promise<string | null> {
  if (!rawDir) return null;
  try {
    const resolved = resolve(rawDir);
    const lst = await lstat(resolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const dirReal = await realpathCanonicalAsync(resolved);
    await assertSafeSharedAncestorsAsync(dirReal, dirReal, false);
    return dirReal;
  } catch {
    return null;
  }
}

export function assertFileNotSymlinkOrDirSync(filePath: string, label: string): boolean {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || lst.isDirectory()) {
      throw Object.assign(new Error(`Refusing symlink or directory for ${label}.`), {
        code: 'ELOOP',
      });
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

async function assertFileNotSymlinkOrDirAsync(
  filePath: string,
  label: string,
): Promise<boolean> {
  try {
    const lst = await lstat(filePath);
    if (lst.isSymbolicLink() || lst.isDirectory()) {
      throw Object.assign(new Error(`Refusing symlink or directory for ${label}.`), {
        code: 'ELOOP',
      });
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

export function writeNewFileNoFollowSync(filePath: string, data: Buffer, mode = 0o644): void {
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags, mode);
  try {
    let offset = 0;
    while (offset < data.byteLength) {
      offset += writeSync(fd, data, offset, data.byteLength - offset);
    }
  } finally {
    closeSync(fd);
  }
}

export function atomicWriteNoFollowSync(
  dir: string,
  filePath: string,
  data: Buffer,
  label: string,
  mode = 0o600,
): void {
  assertFileNotSymlinkOrDirSync(filePath, label);
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeNewFileNoFollowSync(tmp, data, mode);
    assertSafeSharedAncestors(dir, dir, false);
    assertFileNotSymlinkOrDirSync(filePath, label);
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}
