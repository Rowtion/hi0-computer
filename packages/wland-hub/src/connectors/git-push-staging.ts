import { constants as fsConstants, type Stats } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ConnectorHttpError } from './connector-http.js';

export const DEFAULT_MAX_STAGED_FILES = 50_000;
export const DEFAULT_MAX_STAGED_BYTES = 256 * 1024 * 1024;
export const DEFAULT_STAGING_COPY_CONCURRENCY = 12;
const MAX_GIT_NESTING_DEPTH = 16;
const STREAM_HIGH_WATER_MARK = 64 * 1024;

function toAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const message =
    typeof signal?.reason === 'string' && signal.reason.trim().length > 0
      ? signal.reason
      : 'Git push staging aborted.';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

/**
 * Security Gate (P0): Async pre-flight verification that `hostRepoDir` and `dotGitPath`
 * are real directories inside the workspace, rejecting `.git` symlinks, plain `gitdir:`
 * redirect files, `.git/commondir` escapes, `.git/objects/info/alternates`, and `.git/config`
 * symlinks before any token is minted or staging begins.
 */
export async function validateWorkspaceGitDirectory(
  hostRepoDir: string,
  dotGitPath: string,
): Promise<void> {
  const repoDirStat = await lstatOrNull(hostRepoDir);
  if (!repoDirStat || repoDirStat.isSymbolicLink() || !repoDirStat.isDirectory()) {
    throw new ConnectorHttpError(
      'UNSAFE_GIT_DIRECTORY',
      403,
      'Refusing git push: target repository path must be a real directory inside /workspace.',
    );
  }
  const dotGitStat = await lstatOrNull(dotGitPath);
  if (!dotGitStat || dotGitStat.isSymbolicLink() || !dotGitStat.isDirectory()) {
    throw new ConnectorHttpError(
      'UNSAFE_GIT_DIRECTORY',
      403,
      'Refusing git push: repository .git must be a real directory inside /workspace (symlinks and gitdir redirect files are forbidden).',
    );
  }
  const commonDirStat = await lstatOrNull(join(dotGitPath, 'commondir'));
  if (commonDirStat) {
    throw new ConnectorHttpError(
      'UNSAFE_GIT_DIRECTORY',
      403,
      'Refusing git push: .git/commondir redirects are forbidden inside untrusted workspaces.',
    );
  }
  const alternatesStat = await lstatOrNull(join(dotGitPath, 'objects', 'info', 'alternates'));
  if (alternatesStat) {
    throw new ConnectorHttpError(
      'UNSAFE_GIT_DIRECTORY',
      403,
      'Refusing git push: .git/objects/info/alternates redirects are forbidden inside untrusted workspaces.',
    );
  }
  const gitConfigStat = await lstatOrNull(join(dotGitPath, 'config'));
  if (gitConfigStat && gitConfigStat.isSymbolicLink()) {
    throw new ConnectorHttpError(
      'UNSAFE_GIT_DIRECTORY',
      403,
      'Refusing git push: .git/config must not be a symbolic link.',
    );
  }
}

export interface StageQuotaState {
  stagedFiles: number;
  stagedBytes: number;
  pendingBytes: number;
  maxStagedFiles: number;
  maxStagedBytes: number;
}

/**
 * Opens `srcFile` with `O_RDONLY | O_NOFOLLOW`, verifies it is a regular file, enforces
 * `maxStagedFiles` and `maxStagedBytes` across concurrent workers, and streams bytes into
 * a `0o600` destination handle without hardlinking or buffering entire packfiles in memory.
 */
export async function copySafeFileNoFollow(
  srcFile: string,
  dstFile: string,
  quota: StageQuotaState,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw toAbortError(signal);
  }
  const noFollowFlag =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let srcHandle: FileHandle;
  try {
    srcHandle = await open(srcFile, fsConstants.O_RDONLY | noFollowFlag);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        'Refusing git push: symlink detected inside repository .git metadata.',
      );
    }
    throw err;
  }

  let dstHandle: FileHandle | null = null;
  let handlesOwnedByStreams = false;
  let reservedSize = 0;
  let fileStreamedBytes = 0;
  try {
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    const st = await srcHandle.stat();
    if (!st.isFile()) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        'Refusing git push: non-regular file detected inside repository .git metadata.',
      );
    }
    quota.stagedFiles += 1;
    if (quota.stagedFiles > quota.maxStagedFiles) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        413,
        'Refusing git push: repository .git metadata exceeds safe host staging limit.',
      );
    }
    if (quota.stagedBytes + quota.pendingBytes + st.size > quota.maxStagedBytes) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        413,
        'Refusing git push: repository .git metadata exceeds safe host staging limit.',
      );
    }
    reservedSize = st.size;
    quota.pendingBytes += reservedSize;

    dstHandle = await open(
      dstFile,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC,
      0o600,
    );

    const srcStream = srcHandle.createReadStream({
      highWaterMark: STREAM_HIGH_WATER_MARK,
      autoClose: true,
    });
    const dstStream = dstHandle.createWriteStream({
      highWaterMark: STREAM_HIGH_WATER_MARK,
      autoClose: true,
    });
    handlesOwnedByStreams = true;

    const byteCounter = new Transform({
      highWaterMark: STREAM_HIGH_WATER_MARK,
      transform(chunk: Buffer, _encoding, callback) {
        const chunkLen = chunk.length;
        const prevStreamed = fileStreamedBytes;
        fileStreamedBytes += chunkLen;
        quota.stagedBytes += chunkLen;
        if (prevStreamed < reservedSize) {
          const covered = Math.min(chunkLen, reservedSize - prevStreamed);
          quota.pendingBytes -= covered;
        }
        if (quota.stagedBytes > quota.maxStagedBytes) {
          callback(
            new ConnectorHttpError(
              'UNSAFE_GIT_DIRECTORY',
              413,
              'Refusing git push: repository .git metadata exceeds safe host staging limit.',
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    });

    await pipeline(srcStream, byteCounter, dstStream, signal ? { signal } : {});
    if (process.platform !== 'win32') {
      await chmod(dstFile, 0o600);
    }
  } finally {
    if (fileStreamedBytes < reservedSize) {
      quota.pendingBytes -= reservedSize - fileStreamedBytes;
    }
    if (!handlesOwnedByStreams) {
      try {
        if (dstHandle) {
          await dstHandle.close();
        }
      } finally {
        await srcHandle.close();
      }
    }
  }
}

export interface StageIsolatedBareGitDirOptions {
  dotGitPath: string;
  stagedGitDir: string;
  signal?: AbortSignal;
  maxStagedFiles?: number;
  maxStagedBytes?: number;
  copyConcurrency?: number;
}

export interface StageIsolatedBareGitDirResult {
  stagedFiles: number;
  stagedBytes: number;
}

/**
 * Security Gate (P0-2): Stages a host-private bare mirror of ONLY `HEAD`, `packed-refs`,
 * `refs/`, and `objects/` using async `fs/promises` + bounded-concurrency streaming with
 * `O_NOFOLLOW` confinement, then writes a fresh host-owned minimal `config` (`0o600`).
 * Never reads `/workspace/.git/config` or `/workspace/.git/hooks`.
 */
export async function stageIsolatedBareGitDir(
  options: StageIsolatedBareGitDirOptions,
): Promise<StageIsolatedBareGitDirResult> {
  const {
    dotGitPath,
    stagedGitDir,
    signal,
    maxStagedFiles = DEFAULT_MAX_STAGED_FILES,
    maxStagedBytes = DEFAULT_MAX_STAGED_BYTES,
    copyConcurrency = DEFAULT_STAGING_COPY_CONCURRENCY,
  } = options;

  const boundedConcurrency = Math.max(1, Math.floor(copyConcurrency));
  const stageController = new AbortController();
  const quota: StageQuotaState = {
    stagedFiles: 0,
    stagedBytes: 0,
    pendingBytes: 0,
    maxStagedFiles,
    maxStagedBytes,
  };

  let firstError: unknown = null;
  const recordFailure = (err: unknown): void => {
    if (firstError === null) {
      firstError = err;
    }
    if (!stageController.signal.aborted) {
      stageController.abort(err);
    }
  };

  const onExternalAbort = (): void => {
    recordFailure(toAbortError(signal));
  };
  if (signal) {
    if (signal.aborted) {
      throw toAbortError(signal);
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const throwIfStopped = (): void => {
    if (firstError !== null) {
      throw firstError;
    }
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    if (stageController.signal.aborted) {
      throw toAbortError(stageController.signal);
    }
  };

  const inFlight = new Set<Promise<void>>();
  const scheduleFileCopy = async (srcFile: string, dstFile: string): Promise<void> => {
    throwIfStopped();
    while (inFlight.size >= boundedConcurrency) {
      await Promise.race(inFlight);
      throwIfStopped();
    }
    const task = copySafeFileNoFollow(srcFile, dstFile, quota, stageController.signal)
      .catch((err) => {
        recordFailure(err);
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  const copySafeTreeNoFollow = async (
    srcDir: string,
    dstDir: string,
    depth = 0,
  ): Promise<void> => {
    throwIfStopped();
    if (depth > MAX_GIT_NESTING_DEPTH) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        'Refusing git push: excessive nesting inside repository .git directory.',
      );
    }
    const st = await lstatOrNull(srcDir);
    if (!st) return;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        'Refusing git push: symlink or invalid entry detected inside repository .git directory.',
      );
    }
    await mkdir(dstDir, { recursive: true, mode: 0o700 });
    const entries = await readdir(srcDir);
    for (const entry of entries) {
      throwIfStopped();
      if (entry === 'alternates' && srcDir.endsWith(join('objects', 'info'))) {
        throw new ConnectorHttpError(
          'UNSAFE_GIT_DIRECTORY',
          403,
          'Refusing git push: .git/objects/info/alternates redirects are forbidden.',
        );
      }
      const childSrc = join(srcDir, entry);
      const childDst = join(dstDir, entry);
      const childStat = await lstatOrNull(childSrc);
      if (!childStat) continue;
      if (childStat.isSymbolicLink()) {
        throw new ConnectorHttpError(
          'UNSAFE_GIT_DIRECTORY',
          403,
          'Refusing git push: symlink detected inside repository .git directory.',
        );
      }
      if (childStat.isDirectory()) {
        await copySafeTreeNoFollow(childSrc, childDst, depth + 1);
      } else if (childStat.isFile()) {
        await scheduleFileCopy(childSrc, childDst);
      } else {
        throw new ConnectorHttpError(
          'UNSAFE_GIT_DIRECTORY',
          403,
          'Refusing git push: non-regular file detected inside repository .git metadata.',
        );
      }
    }
  };

  try {
    await mkdir(stagedGitDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await chmod(stagedGitDir, 0o700);
    }

    for (const topFile of ['HEAD', 'packed-refs']) {
      throwIfStopped();
      const src = join(dotGitPath, topFile);
      const st = await lstatOrNull(src);
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new ConnectorHttpError(
          'UNSAFE_GIT_DIRECTORY',
          403,
          `Refusing git push: invalid .git/${topFile} entry.`,
        );
      }
      await scheduleFileCopy(src, join(stagedGitDir, topFile));
    }

    await copySafeTreeNoFollow(join(dotGitPath, 'refs'), join(stagedGitDir, 'refs'));
    await copySafeTreeNoFollow(join(dotGitPath, 'objects'), join(stagedGitDir, 'objects'));

    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }
    throwIfStopped();

    const configPath = join(stagedGitDir, 'config');
    await writeFile(
      configPath,
      '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n',
      { mode: 0o600 },
    );
    if (process.platform !== 'win32') {
      await chmod(configPath, 0o600);
    }

    return {
      stagedFiles: quota.stagedFiles,
      stagedBytes: quota.stagedBytes,
    };
  } catch (err) {
    recordFailure(err);
    throw firstError ?? err;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (!stageController.signal.aborted) {
      stageController.abort();
    }
    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }
  }
}
