import { randomBytes } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import type { FxToolResult } from 'libfx';
import { lstatOrNull, runWithConcurrency } from './runtime-utils.js';
import { MAX_TOOL_RESULT_BYTES } from './sandbox-kernel-tools.js';

export const TOOL_RESULT_INLINE_MAX_BYTES = MAX_TOOL_RESULT_BYTES;
export const TOOL_RESULTS_REL_DIR = '.hi0/tool-results';
const TOOL_RESULTS_CONTAINER_DIR = '/workspace/.hi0/tool-results';
const MAX_SPILL_PREVIEW_CHARS = 2_000;

const MAX_SPILL_FILES_PER_SPACE = 50;
const MAX_SPILL_TOTAL_BYTES_PER_SPACE = 50 * 1024 * 1024;
const MAX_SPILL_FILE_AGE_MS = 24 * 60 * 60 * 1000;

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

export interface EnforceToolResultSpillCapOptions {
  toolName: string;
  executionId?: string;
  workspaceDir?: string;
  maxBytes?: number;
}

function sanitizeSpillId(rawId: string): string {
  const cleaned = rawId
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 96);
  return cleaned || `spill_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

function sliceSafeUtf16(str: string, maxUnits: number): string {
  if (str.length <= maxUnits) return str;
  if (maxUnits <= 0) return '';
  const code = str.charCodeAt(maxUnits - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return str.slice(0, maxUnits - 1);
  }
  return str.slice(0, maxUnits);
}

/**
 * Return a bounded UTF-8 preview snippet of a serialized JSON payload.
 * Never claims to be complete JSON; always paired with `truncated: true` and `spilledTo`.
 */
function buildSpillPreview(rawJson: string, maxChars = MAX_SPILL_PREVIEW_CHARS): string {
  if (rawJson.length <= maxChars) return rawJson;
  return `${sliceSafeUtf16(rawJson, maxChars)}...`;
}

/**
 * Type guard recognizing a structured `ToolResultSpillDescriptor` produced either
 * by the guest Code Mode SDK or by the host hub / driver.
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

/**
 * Ensure a `ToolResultSpillDescriptor`'s JSON representation never exceeds `maxBytes` UTF-8 bytes,
 * shortening `preview` (and, if still necessary, `hint`) while preserving valid UTF-16 pairs.
 */
export function fitSpillDescriptorToByteBudget(
  descriptor: ToolResultSpillDescriptor,
  maxBytes: number = TOOL_RESULT_INLINE_MAX_BYTES,
): { descriptor: ToolResultSpillDescriptor; serialized: string } {
  const initialSerialized = JSON.stringify(descriptor);
  if (Buffer.byteLength(initialSerialized, 'utf8') <= maxBytes) {
    return { descriptor, serialized: initialSerialized };
  }

  let lo = 0;
  let hi = descriptor.preview.length;
  let bestPreview = '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidatePreview =
      mid === 0
        ? ''
        : mid < descriptor.preview.length
          ? `${sliceSafeUtf16(descriptor.preview, mid)}...`
          : descriptor.preview;
    const candidate: ToolResultSpillDescriptor = {
      ...descriptor,
      preview: candidatePreview,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      bestPreview = candidatePreview;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  let fitted: ToolResultSpillDescriptor = {
    ...descriptor,
    preview: bestPreview,
  };
  let serialized = JSON.stringify(fitted);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return { descriptor: fitted, serialized };
  }

  // Pathological fallback: even with empty preview, hint pushed past maxBytes.
  let hintLo = 0;
  let hintHi = descriptor.hint.length;
  let bestHint = '';
  while (hintLo <= hintHi) {
    const mid = Math.floor((hintLo + hintHi) / 2);
    const candidateHint = sliceSafeUtf16(descriptor.hint, mid);
    const candidate: ToolResultSpillDescriptor = {
      ...fitted,
      hint: candidateHint,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      bestHint = candidateHint;
      hintLo = mid + 1;
    } else {
      hintHi = mid - 1;
    }
  }

  fitted = { ...fitted, hint: bestHint };
  serialized = JSON.stringify(fitted);
  return { descriptor: fitted, serialized };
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

function isFxToolResult(value: unknown): value is FxToolResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return rec.type === 'libfx.tool-result' && typeof rec.text === 'string';
}

function tryParseSpillDescriptorJson(rawText: string): ToolResultSpillDescriptor | null {
  const trimmed = rawText.trimStart();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(rawText);
    return isToolResultSpillDescriptor(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function buildDriverSpillRunId(toolName: string, executionId?: string): string {
  const suffix = randomBytes(4).toString('hex');
  if (executionId && executionId.trim()) {
    return `${toolName}_${executionId.trim().slice(0, 48)}_${suffix}`;
  }
  return `${toolName}_${Date.now().toString(36)}_${suffix}`;
}

/**
 * Enforce the 48 KiB (`TOOL_RESULT_INLINE_MAX_BYTES`) inline UTF-8 cap on any host tool return value
 * inside `ManagedFxDriver`. Payloads at or below the cap pass through unchanged with zero disk I/O.
 * Oversized payloads spill unmodified to `.hi0/tool-results/` while preserving `FxToolResult` metadata
 * (`type: 'libfx.tool-result'`, `images`, `isError`) and never double-spilling existing descriptors.
 */
export async function enforceToolResultSpillCap(
  result: unknown,
  options: EnforceToolResultSpillCapOptions,
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? TOOL_RESULT_INLINE_MAX_BYTES;

  if (
    result === undefined ||
    result === null ||
    typeof result === 'boolean' ||
    typeof result === 'number'
  ) {
    return result;
  }

  if (typeof result === 'string') {
    const byteLen = Buffer.byteLength(result, 'utf8');
    if (byteLen <= maxBytes) {
      return result;
    }
    const existingDescriptor = tryParseSpillDescriptorJson(result);
    if (existingDescriptor) {
      return fitSpillDescriptorToByteBudget(existingDescriptor, maxBytes).serialized;
    }
    const descriptor = await spillJsonPayloadToWorkspace(result, {
      workspaceDir: options.workspaceDir,
      runId: buildDriverSpillRunId(options.toolName, options.executionId),
      totalBytes: byteLen,
    });
    return fitSpillDescriptorToByteBudget(descriptor, maxBytes).serialized;
  }

  if (isFxToolResult(result)) {
    const byteLen = Buffer.byteLength(result.text, 'utf8');
    if (byteLen <= maxBytes) {
      return result;
    }
    const existingDescriptor = tryParseSpillDescriptorJson(result.text);
    if (existingDescriptor) {
      return {
        ...result,
        text: fitSpillDescriptorToByteBudget(existingDescriptor, maxBytes).serialized,
      };
    }
    const descriptor = await spillJsonPayloadToWorkspace(result.text, {
      workspaceDir: options.workspaceDir,
      runId: buildDriverSpillRunId(options.toolName, options.executionId),
      totalBytes: byteLen,
    });
    return {
      ...result,
      text: fitSpillDescriptorToByteBudget(descriptor, maxBytes).serialized,
    };
  }

  if (isToolResultSpillDescriptor(result)) {
    const serialized = JSON.stringify(result);
    if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
      return result;
    }
    return fitSpillDescriptorToByteBudget(result, maxBytes).descriptor;
  }

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(result);
  } catch {
    return result;
  }
  if (serialized === undefined) {
    return result;
  }
  const byteLen = Buffer.byteLength(serialized, 'utf8');
  if (byteLen <= maxBytes) {
    return result;
  }

  const descriptor = await spillJsonPayloadToWorkspace(serialized, {
    workspaceDir: options.workspaceDir,
    runId: buildDriverSpillRunId(options.toolName, options.executionId),
    totalBytes: byteLen,
  });
  return fitSpillDescriptorToByteBudget(descriptor, maxBytes).descriptor;
}
