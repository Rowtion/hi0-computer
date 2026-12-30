import { randomBytes } from 'node:crypto';
import {
  constants as fsConstants,
  existsSync,
  promises as fsp,
  renameSync,
  rmSync,
  type Dirent,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { VmLifecycleError } from './vm-lifecycle-error.js';

function isPathInsideOrEqual(candidate: string, root: string): boolean {
  const normCandidate = resolve(candidate);
  const normRoot = resolve(root);
  if (normCandidate === normRoot) return true;
  const rel = relative(normRoot, normCandidate);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const REFLINK_FALLBACK_ERROR_CODES = new Set(['ENOTSUP', 'EXDEV', 'ENOSYS', 'EPERM', 'EINVAL']);
const DEFAULT_COPY_CONCURRENCY = 16;

interface ReflinkProbeState {
  mode: 'unknown' | 'supported' | 'unsupported';
  pending: Promise<void> | null;
}

async function copyFileWithReflink(
  srcPath: string,
  destPath: string,
  copyFileImpl: typeof fsp.copyFile = fsp.copyFile,
  reflinkState?: ReflinkProbeState,
): Promise<void> {
  if (reflinkState) {
    while (reflinkState.mode === 'unknown' && reflinkState.pending) {
      await reflinkState.pending;
    }
    if (reflinkState.mode === 'unsupported') {
      await copyFileImpl(srcPath, destPath);
      return;
    }
    if (reflinkState.mode === 'unknown') {
      let resolveProbe!: () => void;
      const probePromise = new Promise<void>((res) => {
        resolveProbe = res;
      });
      reflinkState.pending = probePromise;
      let probeResolved = false;
      const finishProbe = (): void => {
        if (!probeResolved) {
          probeResolved = true;
          reflinkState.pending = null;
          resolveProbe();
        }
      };
      try {
        await copyFileImpl(srcPath, destPath, fsConstants.COPYFILE_FICLONE);
        reflinkState.mode = 'supported';
        finishProbe();
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code && REFLINK_FALLBACK_ERROR_CODES.has(code)) {
          reflinkState.mode = 'unsupported';
          finishProbe();
          await copyFileImpl(srcPath, destPath);
          return;
        }
        finishProbe();
        throw err;
      }
    }
  }

  try {
    await copyFileImpl(srcPath, destPath, fsConstants.COPYFILE_FICLONE);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code && REFLINK_FALLBACK_ERROR_CODES.has(code)) {
      if (reflinkState) {
        reflinkState.mode = 'unsupported';
      }
      await copyFileImpl(srcPath, destPath);
      return;
    }
    throw err;
  }
}

export async function copyDirectoryTreeSafe(
  srcDir: string,
  destDir: string,
  options: {
    skipPaths?: readonly string[];
    maxBytes?: number;
    usedBytesRef?: { total: number };
    concurrency?: number;
    copyFile?: typeof fsp.copyFile;
  } = {},
): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  try {
    await fsp.lstat(srcDir);
  } catch {
    return;
  }
  const resolvedSrcRoot = resolve(srcDir);
  const skipResolved = (options.skipPaths ?? []).map((p) => resolve(p));
  const needsByteTracking = options.maxBytes !== undefined || options.usedBytesRef !== undefined;
  const usedBytesRef = options.usedBytesRef ?? { total: 0 };
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_COPY_CONCURRENCY));
  const copyFileImpl = options.copyFile ?? fsp.copyFile;
  const reflinkState: ReflinkProbeState = { mode: 'unknown', pending: null };
  const inFlight = new Set<Promise<void>>();
  let firstError: unknown = null;

  const scheduleFileCopy = async (srcPath: string, destPath: string): Promise<void> => {
    while (inFlight.size >= concurrency && !firstError) {
      await Promise.race(inFlight);
    }
    if (firstError) return;
    const task = copyFileWithReflink(srcPath, destPath, copyFileImpl, reflinkState)
      .catch((err) => {
        if (!firstError) {
          firstError = err;
        }
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  const walk = async (currentSrc: string, currentDest: string): Promise<void> => {
    if (firstError) return;
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(currentSrc, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (firstError) return;
      const srcPath = join(currentSrc, entry.name);
      if (skipResolved.length > 0) {
        const resolvedSrc = resolve(srcPath);
        if (skipResolved.some((skip) => resolvedSrc === skip || isPathInsideOrEqual(resolvedSrc, skip))) {
          continue;
        }
      }
      let isSymlink = entry.isSymbolicLink();
      let isDir = !isSymlink && entry.isDirectory();
      let isFile = !isSymlink && !isDir && entry.isFile();
      let fileSize = 0;

      const typeKnown =
        isSymlink ||
        isDir ||
        isFile ||
        entry.isBlockDevice() ||
        entry.isCharacterDevice() ||
        entry.isFIFO() ||
        entry.isSocket();

      if (!typeKnown || needsByteTracking) {
        let lst: Awaited<ReturnType<typeof fsp.lstat>>;
        try {
          lst = await fsp.lstat(srcPath);
        } catch {
          continue;
        }
        isSymlink = lst.isSymbolicLink();
        isDir = !isSymlink && lst.isDirectory();
        isFile = !isSymlink && !isDir && lst.isFile();
        fileSize = lst.size;
      }

      const destPath = join(currentDest, entry.name);
      if (isSymlink) {
        // Preserve relative symlinks whose target remains strictly within `srcDir`
        // (e.g. `node_modules/.bin/*`, `pnpm`, Python `venv`), while stripping any
        // absolute or outside-root symlinks to prevent host path exfiltration / loops.
        let linkTarget: string;
        try {
          linkTarget = await fsp.readlink(srcPath);
        } catch {
          continue;
        }
        if (!linkTarget || isAbsolute(linkTarget)) {
          continue;
        }
        const resolvedTarget = resolve(dirname(srcPath), linkTarget);
        if (!isPathInsideOrEqual(resolvedTarget, resolvedSrcRoot)) {
          continue;
        }
        try {
          await fsp.symlink(linkTarget, destPath);
        } catch {
          // Best-effort symlink copy on filesystems without symlink permissions
        }
        continue;
      }
      if (isDir) {
        await fsp.mkdir(destPath, { recursive: true });
        await walk(srcPath, destPath);
      } else if (isFile) {
        if (needsByteTracking) {
          usedBytesRef.total += fileSize;
          if (options.maxBytes !== undefined && usedBytesRef.total > options.maxBytes) {
            throw new VmLifecycleError(
              'Checkpoint storage budget reached while copying host directories. Delete older checkpoints or exclude workspace files.',
              'SNAPSHOT_STORAGE_LIMIT_REACHED',
              400,
            );
          }
        }
        await scheduleFileCopy(srcPath, destPath);
      }
    }
  };

  try {
    await walk(srcDir, destDir);
  } catch (err) {
    if (!firstError) {
      firstError = err;
    }
  } finally {
    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }
  }
  if (firstError) {
    throw firstError;
  }
}

export interface StagedDirectoryRestore {
  swap?: () => void;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

export async function restoreDirectoryTreeStaged(
  snapshotSourceDir: string,
  targetDir: string,
  options?: {
    concurrency?: number;
    copyFile?: typeof fsp.copyFile;
    deferSwap?: boolean;
  },
): Promise<StagedDirectoryRestore> {
  const resolvedTarget = resolve(targetDir);
  const parent = dirname(resolvedTarget);
  await fsp.mkdir(parent, { recursive: true });
  const token = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const stagedDir = join(parent, `.hi0-restore-stage-${token}`);
  const backupDir = join(parent, `.hi0-restore-backup-${token}`);
  let swapped = false;
  let hadExisting = false;
  let committed = false;
  let rolledBack = false;

  try {
    await copyDirectoryTreeSafe(snapshotSourceDir, stagedDir, options);
  } catch (err) {
    try {
      await fsp.rm(stagedDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }

  const swap = (): void => {
    if (swapped) return;
    if (committed || rolledBack) {
      throw new Error('Cannot swap a finalized staged directory restore');
    }
    try {
      if (existsSync(resolvedTarget)) {
        hadExisting = true;
        renameSync(resolvedTarget, backupDir);
      }
      renameSync(stagedDir, resolvedTarget);
      swapped = true;
    } catch (err) {
      try {
        rmSync(stagedDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
      if (hadExisting && !existsSync(resolvedTarget) && existsSync(backupDir)) {
        try {
          renameSync(backupDir, resolvedTarget);
        } catch {
          // Ignore rollback failure
        }
      }
      throw err;
    }
  };

  if (!options?.deferSwap) {
    swap();
  }

  return {
    swap,
    commit: async () => {
      if (!swapped || committed || rolledBack) return;
      committed = true;
      if (existsSync(backupDir)) {
        try {
          await fsp.rm(backupDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    },
    rollback: async () => {
      if (committed || rolledBack) return;
      if (!swapped) {
        rolledBack = true;
        try {
          await fsp.rm(stagedDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
        return;
      }
      if (hadExisting && !existsSync(backupDir)) {
        return;
      }
      rolledBack = true;
      try {
        await fsp.rm(resolvedTarget, { recursive: true, force: true });
      } catch {
        // Ignore
      }
      if (hadExisting && existsSync(backupDir)) {
        try {
          renameSync(backupDir, resolvedTarget);
        } catch {
          // Ignore
        }
      }
    },
  };
}
