import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null | undefined)?.code === 'ENOENT';
}

export function atomicWriteFile(filePath: string, data: string | Buffer, mode?: number): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, data, { flag: 'wx', ...(mode ? { mode } : {}) });
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch (cleanupErr) {
      console.warn(`[artifact-store] Failed to remove temp file ${tmp}:`, cleanupErr);
    }
    throw err;
  }
}

export async function atomicWriteFileAsync(
  filePath: string,
  data: string | Buffer,
  mode?: number,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, data, { flag: 'wx', ...(mode ? { mode } : {}) });
    await rename(tmp, filePath);
  } catch (err) {
    try {
      await rm(tmp, { force: true });
    } catch (cleanupErr) {
      console.warn(`[artifact-store] Failed to remove temp file ${tmp}:`, cleanupErr);
    }
    throw err;
  }
}

/**
 * Atomically replace `finalDir` with `stageDirReal` via a temporary backup directory so
 * `finalDir` is never deleted before the replacement is committed. If promoting `stageDirReal`
 * fails, `backupDir` is rolled back into `finalDir`.
 */
export function atomicSwapDirectorySync(
  stageDirReal: string,
  finalDir: string,
  parentDirReal: string,
  versionNum: number,
): void {
  let hasExistingFinal = false;
  try {
    lstatSync(finalDir);
    hasExistingFinal = true;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  let backupDir: string | null = null;
  if (hasExistingFinal) {
    backupDir = resolve(
      parentDirReal,
      `.v${versionNum}-backup-${randomBytes(4).toString('hex')}`,
    );
    renameSync(finalDir, backupDir);
  }

  try {
    renameSync(stageDirReal, finalDir);
  } catch (swapErr) {
    if (backupDir) {
      try {
        renameSync(backupDir, finalDir);
      } catch (rollbackErr) {
        console.warn(
          `[artifact-store] Failed to roll back ${backupDir} -> ${finalDir}:`,
          rollbackErr,
        );
      }
    }
    throw swapErr;
  }

  if (backupDir) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.warn(`[artifact-store] Failed to clean backup dir ${backupDir}:`, cleanupErr);
    }
  }
}

/**
 * Async variant of `atomicSwapDirectorySync` for `publishAsync`.
 */
export async function atomicSwapDirectoryAsync(
  stageDir: string,
  finalDir: string,
  parentDir: string,
  versionNum: number,
): Promise<void> {
  let hasExistingFinal = false;
  try {
    await lstat(finalDir);
    hasExistingFinal = true;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  let backupDir: string | null = null;
  if (hasExistingFinal) {
    backupDir = resolve(
      parentDir,
      `.v${versionNum}-backup-${randomBytes(4).toString('hex')}`,
    );
    await rename(finalDir, backupDir);
  }

  try {
    await rename(stageDir, finalDir);
  } catch (swapErr) {
    if (backupDir) {
      try {
        await rename(backupDir, finalDir);
      } catch (rollbackErr) {
        console.warn(
          `[artifact-store] Failed to roll back ${backupDir} -> ${finalDir}:`,
          rollbackErr,
        );
      }
    }
    throw swapErr;
  }

  if (backupDir) {
    try {
      await rm(backupDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.warn(`[artifact-store] Failed to clean backup dir ${backupDir}:`, cleanupErr);
    }
  }
}

/**
 * Enforce optimistic concurrency when updating an existing artifact that already has version > 0.
 */
export function assertUpdateBaseVersion(
  id: string,
  latestVersion: number,
  baseVersion: number | undefined,
  createConflictError: (message: string) => Error,
): void {
  if (latestVersion <= 0) return;
  if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 1) {
    throw createConflictError(
      `Updating existing artifact "${id}" (currently at v${latestVersion}) requires baseVersion: ${latestVersion}. Read latest version and pass baseVersion before publishing.`,
    );
  }
  if (baseVersion !== latestVersion) {
    throw createConflictError(
      `Artifact "${id}" is at v${latestVersion}, not baseVersion v${baseVersion}. Read latest version before publishing.`,
    );
  }
}
