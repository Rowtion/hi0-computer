import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { MAX_TOOL_RESULT_BYTES } from '@hi0/managed-agent';

export const TOOL_RESULT_INLINE_MAX_BYTES = MAX_TOOL_RESULT_BYTES;
export const TOOL_RESULTS_REL_DIR = '.hi0/tool-results';
export const TOOL_RESULTS_CONTAINER_DIR = '/workspace/.hi0/tool-results';
export const MAX_SPILL_PREVIEW_CHARS = 2_000;

export const MAX_SPILL_FILES_PER_SPACE = 50;
export const MAX_SPILL_TOTAL_BYTES_PER_SPACE = 50 * 1024 * 1024;
export const MAX_SPILL_FILE_AGE_MS = 24 * 60 * 60 * 1000;

const PRUNE_FS_CONCURRENCY = 16;
const SPILL_PRUNE_THROTTLE_MS = 1_000;
const SPILL_PRUNE_BURST_THRESHOLD = 16;

export interface ToolResultSpillDescriptor {
  truncated: true;
  spilledTo: string;
  totalBytes: number;
  preview: string;
  hint: string;
}

export interface SpillJsonPayloadOptions {
  workspaceDir?: string;
  runId: string;
  totalBytes?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxAgeMs?: number;
}

function sanitizeSpillId(rawId: string): string {
  const cleaned = rawId
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 96);
  return cleaned || `spill_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

/**
 * Return a bounded UTF-8 preview snippet of a serialized JSON payload.
 * Never claims to be complete JSON; always paired with `truncated: true` and `spilledTo`.
 */
export function buildSpillPreview(rawJson: string, maxChars = MAX_SPILL_PREVIEW_CHARS): string {
  if (rawJson.length <= maxChars) return rawJson;
  return `${rawJson.slice(0, maxChars)}...`;
}

/**
 * Type guard recognizing a structured `ToolResultSpillDescriptor` produced either
 * by the guest Code Mode SDK or by the host hub.
 */
export function isToolResultSpillDescriptor(value: unknown): value is ToolResultSpillDescriptor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.truncated === true &&
    typeof obj.spilledTo === 'string' &&
    obj.spilledTo.length > 0 &&
    typeof obj.totalBytes === 'number' &&
    Number.isFinite(obj.totalBytes) &&
    typeof obj.preview === 'string' &&
    typeof obj.hint === 'string'
  );
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await fsPromises.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/**
 * Ensure `.hi0/tool-results` exists under `workspaceDir` without following symlinks.
 */
async function ensureSafeSpillDir(workspaceDir: string): Promise<string | null> {
  try {
    const hi0Dir = join(workspaceDir, '.hi0');
    let hi0Stat = await lstatOrNull(hi0Dir);
    if (!hi0Stat) {
      await fsPromises.mkdir(hi0Dir, { recursive: true });
      hi0Stat = await fsPromises.lstat(hi0Dir);
    }
    if (hi0Stat.isSymbolicLink() || !hi0Stat.isDirectory()) return null;

    const spillDir = join(hi0Dir, 'tool-results');
    let spillStat = await lstatOrNull(spillDir);
    if (!spillStat) {
      await fsPromises.mkdir(spillDir, { recursive: true });
      spillStat = await fsPromises.lstat(spillDir);
    }
    if (spillStat.isSymbolicLink() || !spillStat.isDirectory()) return null;

    return spillDir;
  } catch {
    return null;
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex;
        nextIndex += 1;
        await worker(items[idx]!);
      }
    }),
  );
}

/**
 * Rotate/prune old spill files in `<workspaceDir>/.hi0/tool-results/` so
 * oversized tool payloads never exhaust container or host disk space.
 */
export async function pruneToolResultSpillDir(
  spillDir: string,
  options?: {
    keepFileName?: string;
    keepFileNames?: ReadonlySet<string>;
    maxFiles?: number;
    maxTotalBytes?: number;
    maxAgeMs?: number;
    nowMs?: number;
  },
): Promise<void> {
  const maxFiles = Math.max(1, options?.maxFiles ?? MAX_SPILL_FILES_PER_SPACE);
  const maxTotalBytes = Math.max(1024, options?.maxTotalBytes ?? MAX_SPILL_TOTAL_BYTES_PER_SPACE);
  const maxAgeMs = Math.max(0, options?.maxAgeMs ?? MAX_SPILL_FILE_AGE_MS);
  const nowMs = options?.nowMs ?? Date.now();
  const keepFileName = options?.keepFileName;
  const keepFileNames = options?.keepFileNames;

  try {
    const dirStat = await lstatOrNull(spillDir);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    const entries = await fsPromises.readdir(spillDir, { withFileTypes: true });
    const candidates = entries.filter((ent) => ent.isFile() && ent.name.endsWith('.json'));
    const files: Array<{ name: string; fullPath: string; mtimeMs: number; size: number }> = [];

    await runWithConcurrency(candidates, PRUNE_FS_CONCURRENCY, async (ent) => {
      const fullPath = join(spillDir, ent.name);
      try {
        const lst = await fsPromises.lstat(fullPath);
        if (lst.isSymbolicLink() || !lst.isFile()) return;
        files.push({
          name: ent.name,
          fullPath,
          mtimeMs: lst.mtimeMs,
          size: lst.size,
        });
      } catch {
        // Ignore transient/vanished files
      }
    });

    const isKeptFile = (name: string): boolean =>
      (keepFileName !== undefined && name === keepFileName) ||
      (keepFileNames !== undefined && keepFileNames.has(name));

    // Sort kept files first, then newest first so explicitly protected files
    // count toward maxFiles/maxTotalBytes quotas rather than inflating them.
    files.sort((a, b) => {
      const aKept = isKeptFile(a.name) ? 1 : 0;
      const bKept = isKeptFile(b.name) ? 1 : 0;
      if (aKept !== bKept) return bKept - aKept;
      return b.mtimeMs - a.mtimeMs;
    });

    const toDelete: string[] = [];
    let keptCount = 0;
    let keptBytes = 0;
    for (const f of files) {
      const isKept = isKeptFile(f.name);
      const expired = maxAgeMs > 0 && nowMs - f.mtimeMs > maxAgeMs;
      const overCount = keptCount >= maxFiles;
      const overBytes = keptBytes + f.size > maxTotalBytes && keptCount > 0;

      if (!isKept && (expired || overCount || overBytes)) {
        toDelete.push(f.fullPath);
        continue;
      }

      keptCount += 1;
      keptBytes += f.size;
    }

    await runWithConcurrency(toDelete, PRUNE_FS_CONCURRENCY, async (fullPath) => {
      try {
        await fsPromises.rm(fullPath, { force: true });
      } catch {
        // Non-fatal cleanup error
      }
    });
  } catch {
    // Non-fatal rotation error
  }
}

interface SpillPruneCoordinator {
  inFlight: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
  pendingSpills: number;
  lastPruneAtMs: number;
  pendingKeepFileNames: Set<string>;
  activeKeepFileNames: Set<string> | null;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxAgeMs?: number;
  throttleMs: number;
  burstThreshold: number;
}

const pruneCoordinators = new Map<string, SpillPruneCoordinator>();

function trimKeepFileNames(keepFileNames: Set<string>, maxFiles?: number): void {
  const limit = Math.max(1, maxFiles ?? MAX_SPILL_FILES_PER_SPACE);
  while (keepFileNames.size > limit) {
    const oldest = keepFileNames.values().next().value;
    if (oldest === undefined) break;
    keepFileNames.delete(oldest);
  }
}

function scheduleCoordinatorTimer(
  key: string,
  state: SpillPruneCoordinator,
  delayMs: number,
): void {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  const timer = setTimeout(() => {
    if (pruneCoordinators.get(key) !== state) return;
    state.timer = null;
    if (state.inFlight) return;
    if (state.dirty) {
      startCoordinatorPrune(key, state);
    } else {
      pruneCoordinators.delete(key);
    }
  }, Math.max(0, delayMs));
  timer.unref?.();
  state.timer = timer;
}

function startCoordinatorPrune(key: string, state: SpillPruneCoordinator): void {
  if (state.inFlight) return;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }

  trimKeepFileNames(state.pendingKeepFileNames, state.maxFiles);
  const keepFileNames = new Set(state.pendingKeepFileNames);
  state.pendingKeepFileNames.clear();
  state.activeKeepFileNames = keepFileNames;
  state.dirty = false;
  state.pendingSpills = 0;

  const maxFiles = state.maxFiles;
  const maxTotalBytes = state.maxTotalBytes;
  const maxAgeMs = state.maxAgeMs;
  state.maxFiles = undefined;
  state.maxTotalBytes = undefined;
  state.maxAgeMs = undefined;

  const run = pruneToolResultSpillDir(key, {
    keepFileNames,
    maxFiles,
    maxTotalBytes,
    maxAgeMs,
  })
    .catch(() => {
      // Non-fatal background prune error
    })
    .finally(() => {
      if (pruneCoordinators.get(key) !== state) return;
      state.activeKeepFileNames = null;
      state.inFlight = null;
      state.lastPruneAtMs = Date.now();

      if (state.dirty) {
        if (state.pendingSpills >= state.burstThreshold) {
          startCoordinatorPrune(key, state);
        } else {
          scheduleCoordinatorTimer(key, state, state.throttleMs);
        }
      } else if (state.throttleMs > 0) {
        scheduleCoordinatorTimer(key, state, state.throttleMs);
      } else {
        pruneCoordinators.delete(key);
      }
    });

  state.inFlight = run;
}

/**
 * Schedule an asynchronous, single-flight prune for `spillDir` with dirty-flag
 * coalescing, an `.unref()` throttle timer, and burst-threshold bypass.
 */
export function scheduleToolResultSpillPrune(
  spillDir: string,
  options?: {
    keepFileName?: string;
    maxFiles?: number;
    maxTotalBytes?: number;
    maxAgeMs?: number;
    throttleMs?: number;
    burstThreshold?: number;
  },
): void {
  const key = resolve(spillDir);
  let state = pruneCoordinators.get(key);
  if (!state) {
    state = {
      inFlight: null,
      timer: null,
      dirty: false,
      pendingSpills: 0,
      lastPruneAtMs: 0,
      pendingKeepFileNames: new Set(),
      activeKeepFileNames: null,
      throttleMs: SPILL_PRUNE_THROTTLE_MS,
      burstThreshold: SPILL_PRUNE_BURST_THRESHOLD,
    };
    pruneCoordinators.set(key, state);
  }

  state.dirty = true;
  state.pendingSpills += 1;
  if (options?.maxFiles !== undefined) state.maxFiles = options.maxFiles;
  if (options?.maxTotalBytes !== undefined) state.maxTotalBytes = options.maxTotalBytes;
  if (options?.maxAgeMs !== undefined) state.maxAgeMs = options.maxAgeMs;
  if (
    options?.throttleMs !== undefined &&
    Number.isFinite(options.throttleMs) &&
    options.throttleMs >= 0
  ) {
    state.throttleMs = options.throttleMs;
  }
  if (
    options?.burstThreshold !== undefined &&
    Number.isFinite(options.burstThreshold) &&
    options.burstThreshold >= 1
  ) {
    state.burstThreshold = Math.floor(options.burstThreshold);
  }
  if (options?.keepFileName) {
    state.pendingKeepFileNames.delete(options.keepFileName);
    state.pendingKeepFileNames.add(options.keepFileName);
    state.activeKeepFileNames?.add(options.keepFileName);
  }
  trimKeepFileNames(state.pendingKeepFileNames, state.maxFiles);

  if (state.inFlight) {
    return;
  }

  const now = Date.now();
  const elapsed = state.lastPruneAtMs > 0 ? now - state.lastPruneAtMs : Number.POSITIVE_INFINITY;
  const hitBurst = state.pendingSpills >= state.burstThreshold;

  if (hitBurst || elapsed >= state.throttleMs) {
    startCoordinatorPrune(key, state);
  } else if (!state.timer) {
    scheduleCoordinatorTimer(key, state, state.throttleMs - elapsed);
  }
}

async function flushCoordinator(key: string): Promise<void> {
  while (true) {
    const state = pruneCoordinators.get(key);
    if (!state) return;

    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }

    if (state.inFlight) {
      await state.inFlight;
      continue;
    }

    if (state.dirty) {
      startCoordinatorPrune(key, state);
      if (state.inFlight) {
        await state.inFlight;
      }
      continue;
    }

    pruneCoordinators.delete(key);
    return;
  }
}

/**
 * Cancel deferred throttle timers and await all active or pending background
 * prunes for a specific `spillDir` (or all tracked directories if omitted).
 */
export async function flushToolResultSpillPrunes(spillDir?: string): Promise<void> {
  if (spillDir !== undefined) {
    await flushCoordinator(resolve(spillDir));
    return;
  }
  while (pruneCoordinators.size > 0) {
    const keys = Array.from(pruneCoordinators.keys());
    await Promise.all(keys.map((key) => flushCoordinator(key)));
  }
}

/**
 * Write a complete, unmodified JSON string to `<workspaceDir>/.hi0/tool-results/<runId>.json`
 * (falling back to a temp directory only when no workspace directory is available),
 * schedule background pruning in that directory, and return a compact structured descriptor.
 */
export async function spillJsonPayloadToWorkspace(
  rawJson: string,
  options: SpillJsonPayloadOptions,
): Promise<ToolResultSpillDescriptor> {
  const totalBytes =
    typeof options.totalBytes === 'number' &&
    Number.isSafeInteger(options.totalBytes) &&
    options.totalBytes >= 0
      ? options.totalBytes
      : Buffer.byteLength(rawJson, 'utf8');
  const fileName = `${sanitizeSpillId(options.runId)}.json`;

  let spillDir: string | null = null;
  let spilledTo: string;

  if (options.workspaceDir && options.workspaceDir.trim()) {
    spillDir = await ensureSafeSpillDir(options.workspaceDir);
    spilledTo = posix.join(TOOL_RESULTS_CONTAINER_DIR, fileName);
  } else {
    spillDir = join(tmpdir(), 'hi0-tool-results');
    try {
      await fsPromises.mkdir(spillDir, { recursive: true });
    } catch {
      spillDir = null;
    }
    spilledTo = spillDir ? join(spillDir, fileName) : posix.join(TOOL_RESULTS_CONTAINER_DIR, fileName);
  }

  if (spillDir) {
    const targetPath = join(spillDir, fileName);
    let tmpPath: string | null = null;
    try {
      tmpPath = join(spillDir, `.${fileName}.${randomBytes(6).toString('hex')}.tmp`);
      await fsPromises.writeFile(tmpPath, rawJson, { encoding: 'utf8', flag: 'wx' });
      await fsPromises.rename(tmpPath, targetPath);
      tmpPath = null;
      scheduleToolResultSpillPrune(spillDir, {
        keepFileName: fileName,
        maxFiles: options.maxFiles,
        maxTotalBytes: options.maxTotalBytes,
        maxAgeMs: options.maxAgeMs,
      });
    } catch {
      if (tmpPath) {
        try {
          await fsPromises.rm(tmpPath, { force: true });
        } catch {
          // Ignore cleanup error
        }
      }
    }
  }

  return {
    truncated: true,
    spilledTo,
    totalBytes,
    preview: buildSpillPreview(rawJson),
    hint: `Full unmodified JSON payload (${totalBytes} bytes) saved to ${spilledTo}. Read slices with read_file or inspect with hi0_execute.`,
  };
}
