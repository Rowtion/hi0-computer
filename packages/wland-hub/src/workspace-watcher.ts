import { existsSync, watch, type FSWatcher } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';

const MAX_SCAN_ENTRIES = 600;
const MAX_SCAN_DEPTH = 3;
const STAT_CONCURRENCY = 16;
const MAX_WORKSPACE_DIFF_ENTRIES = 24;

const IGNORED_OUTPUT_DIRS = new Set([
  'node_modules',
  '__pycache__',
  'venv',
  'env',
  'site-packages',
  'dist',
  'build',
]);

type WorkspaceSnapshotMap = Map<string, { mtimeMs: number; size: number }>;

export async function snapshotWorkspaceTree(
  workspaceDir: string | undefined,
): Promise<WorkspaceSnapshotMap> {
  const map: WorkspaceSnapshotMap = new Map();
  if (!workspaceDir) return map;
  let scanned = 0;
  const fileJobs: Array<{ absPath: string; relPath: string }> = [];

  const walk = async (absDir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH || scanned >= MAX_SCAN_ENTRIES) return;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirWalks: Array<Promise<void>> = [];
    for (const ent of entries) {
      if (scanned >= MAX_SCAN_ENTRIES) break;
      if (ent.name.startsWith('.')) continue;
      if (ent.isDirectory()) {
        if (IGNORED_OUTPUT_DIRS.has(ent.name)) continue;
        scanned += 1;
        if (depth < MAX_SCAN_DEPTH && scanned < MAX_SCAN_ENTRIES) {
          subdirWalks.push(walk(join(absDir, ent.name), posix.join(relPrefix, ent.name), depth + 1));
        }
      } else if (ent.isFile()) {
        scanned += 1;
        fileJobs.push({
          absPath: join(absDir, ent.name),
          relPath: posix.join('/workspace', relPrefix, ent.name),
        });
      }
    }
    if (subdirWalks.length > 0) {
      await Promise.all(subdirWalks);
    }
  };

  await Promise.all([
    walk(join(workspaceDir, 'out'), 'out', 0),
    walk(join(workspaceDir, 'downloads'), 'downloads', 0),
  ]);

  if (fileJobs.length > 0) {
    let nextIdx = 0;
    const workerCount = Math.min(STAT_CONCURRENCY, fileJobs.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx;
        if (idx >= fileJobs.length) return;
        nextIdx = idx + 1;
        const job = fileJobs[idx]!;
        try {
          const st = await stat(job.absPath);
          map.set(job.relPath, { mtimeMs: Math.round(st.mtimeMs), size: st.size });
        } catch {
          // Ignore transient files
        }
      }
    });
    await Promise.all(workers);
  }

  return map;
}

export function diffWorkspaceTree(
  before: WorkspaceSnapshotMap,
  after: WorkspaceSnapshotMap,
): string[] {
  const changed: Array<{ path: string; mtimeMs: number }> = [];
  for (const [path, info] of after.entries()) {
    const prev = before.get(path);
    if (!prev || prev.mtimeMs !== info.mtimeMs || prev.size !== info.size) {
      changed.push({ path, mtimeMs: info.mtimeMs });
    }
  }
  changed.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return changed.slice(0, MAX_WORKSPACE_DIFF_ENTRIES).map((item) => item.path);
}

/**
 * Normalizes a raw tool target path into a canonical `/workspace/out/...` or
 * `/workspace/downloads/...` path for targeted `stat` checks, or returns `null`
 * if the path is invalid, escapes `/workspace`, or falls outside `out`/`downloads`.
 */
export function normalizeWorkspaceOutputPath(
  rawPath: string,
  options?: { defaultOutPrefix?: boolean },
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;

  const slashed = trimmed.replace(/\\/g, '/');
  let rel: string;
  if (slashed.startsWith('/workspace/')) {
    rel = slashed.slice('/workspace/'.length);
  } else if (slashed === '/workspace' || slashed.startsWith('/')) {
    return null;
  } else {
    const stripped = slashed.replace(/^(?:\.\/)+/, '');
    if (!stripped) return null;
    rel = options?.defaultOutPrefix ? `out/${stripped}` : stripped;
  }

  const rawSegments = rel.split('/');
  if (rawSegments.some((seg) => seg === '..')) return null;

  const normalized = posix.normalize(`/workspace/${rel}`).replace(/\/+$/, '');
  if (!normalized.startsWith('/workspace/out/') && !normalized.startsWith('/workspace/downloads/')) {
    return null;
  }
  return normalized;
}

/**
 * Performs a single targeted `stat` call for a normalized `/workspace/out/...`
 * or `/workspace/downloads/...` path, returning the normalized path if it exists.
 */
export async function statWorkspaceTargetPath(
  workspaceDir: string | undefined,
  normalizedWorkspacePath: string,
  options?: { filesOnly?: boolean },
): Promise<string | null> {
  if (!workspaceDir) return null;
  const rel = normalizedWorkspacePath.slice('/workspace/'.length);
  if (!rel) return null;
  try {
    const st = await stat(join(workspaceDir, rel));
    if (options?.filesOnly && !st.isFile()) return null;
    return normalizedWorkspacePath;
  } catch {
    return null;
  }
}

export type WorkspaceWatchFn = (
  filename: string,
  options: { recursive?: boolean; persistent?: boolean },
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => FSWatcher;

export interface WorkspaceChangeWatcherOptions {
  hasActivitySubscribers?: () => boolean;
  watchFn?: WorkspaceWatchFn;
  snapshotWorkspaceTree?: typeof snapshotWorkspaceTree;
  statWorkspaceTargetPath?: typeof statWorkspaceTargetPath;
  settleMs?: number;
  maxEvents?: number;
  idleTtlMs?: number;
  idleSweepIntervalMs?: number;
}

export type WorkspaceChangeWatermark =
  | {
      mode: 'watcher';
      wsRoot: string;
      key: string;
      startSeq: number;
      generation: number;
      startedAtMs: number;
    }
  | {
      mode: 'fallback';
      wsRoot: string;
      key: string;
      beforePromise: Promise<WorkspaceSnapshotMap>;
      startedAtMs: number;
    };

interface RecordedWatchEvent {
  seq: number;
  path: string;
}

interface WatchedWorkspaceState {
  key: string;
  wsRoot: string;
  areaWatchers: Partial<Record<'out' | 'downloads', FSWatcher>>;
  rootWatcher: FSWatcher | null;
  events: RecordedWatchEvent[];
  seq: number;
  overflowedSeq: number;
  generation: number;
  degraded: boolean;
  lastUsedAtMs: number;
  lastFallbackSnapshot: WorkspaceSnapshotMap | null;
}

const DEFAULT_SETTLE_MS = process.platform === 'darwin' ? 25 : 15;
const DEFAULT_MAX_EVENTS = 2048;
const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const WATCH_AREAS = ['out', 'downloads'] as const;

function normalizeWatchedAreaEventPath(
  area: 'out' | 'downloads',
  rawFilename: string | Buffer | null | undefined,
): string | null | undefined {
  if (rawFilename === null || rawFilename === undefined) return undefined;
  const text = Buffer.isBuffer(rawFilename) ? rawFilename.toString('utf8') : String(rawFilename);
  const slashed = text.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!slashed) return null;
  const segments = slashed.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (seg === '..' || seg.startsWith('.') || IGNORED_OUTPUT_DIRS.has(seg)) {
      return null;
    }
  }
  return normalizeWorkspaceOutputPath(posix.join(area, ...segments));
}

function isEnoentError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === 'ENOENT',
  );
}

export class WorkspaceChangeWatcher {
  private readonly workspaces = new Map<string, WatchedWorkspaceState>();
  private readonly inflightSnapshots = new Map<string, Promise<WorkspaceSnapshotMap>>();
  private readonly hasActivitySubscribers: () => boolean;
  private readonly watchFn: WorkspaceWatchFn;
  private readonly takeSnapshot: typeof snapshotWorkspaceTree;
  private readonly checkTargetPath: typeof statWorkspaceTargetPath;
  private readonly settleMs: number;
  private readonly maxEvents: number;
  private readonly idleTtlMs: number;
  private readonly idleSweepIntervalMs: number;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(options?: WorkspaceChangeWatcherOptions) {
    this.hasActivitySubscribers = options?.hasActivitySubscribers ?? (() => true);
    this.watchFn =
      options?.watchFn ??
      ((filename, watchOptions, listener) => watch(filename, watchOptions, listener));
    this.takeSnapshot = options?.snapshotWorkspaceTree ?? snapshotWorkspaceTree;
    this.checkTargetPath = options?.statWorkspaceTargetPath ?? statWorkspaceTargetPath;
    this.settleMs = Math.max(0, options?.settleMs ?? DEFAULT_SETTLE_MS);
    this.maxEvents = Math.max(1, options?.maxEvents ?? DEFAULT_MAX_EVENTS);
    this.idleTtlMs = Math.max(1, options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS);
    this.idleSweepIntervalMs = Math.max(
      10,
      options?.idleSweepIntervalMs ?? Math.min(30_000, Math.max(1_000, Math.floor(this.idleTtlMs / 2))),
    );
  }

  get activeWorkspaceCount(): number {
    return this.workspaces.size;
  }

  get activeHandleCount(): number {
    let count = 0;
    for (const state of this.workspaces.values()) {
      if (state.areaWatchers.out) count += 1;
      if (state.areaWatchers.downloads) count += 1;
      if (state.rootWatcher) count += 1;
    }
    return count;
  }

  private ensureIdleTimer(): void {
    if (this.closed || this.idleTimer || this.workspaces.size === 0) return;
    this.idleTimer = setInterval(() => {
      this.sweepIdleWorkspaces();
    }, this.idleSweepIntervalMs);
    this.idleTimer.unref?.();
  }

  private stopIdleTimerIfEmpty(): void {
    if (this.workspaces.size === 0 && this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  sweepIdleWorkspaces(nowMs = Date.now()): number {
    if (!this.hasActivitySubscribers()) {
      const count = this.workspaces.size;
      this.closeAll();
      return count;
    }
    let closedCount = 0;
    for (const [key, state] of this.workspaces.entries()) {
      if (nowMs - state.lastUsedAtMs >= this.idleTtlMs) {
        this.closeStateHandles(state);
        this.workspaces.delete(key);
        closedCount += 1;
      }
    }
    this.stopIdleTimerIfEmpty();
    return closedCount;
  }

  private closeStateHandles(state: WatchedWorkspaceState): void {
    for (const area of WATCH_AREAS) {
      const handle = state.areaWatchers[area];
      if (handle) {
        state.areaWatchers[area] = undefined;
        try {
          handle.close();
        } catch {
          // Ignore close errors
        }
      }
    }
    if (state.rootWatcher) {
      const handle = state.rootWatcher;
      state.rootWatcher = null;
      try {
        handle.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  private markDegraded(state: WatchedWorkspaceState): void {
    state.degraded = true;
    state.generation += 1;
    this.closeStateHandles(state);
  }

  private recordEvent(state: WatchedWorkspaceState, normalizedPath: string): void {
    state.seq += 1;
    state.events.push({ seq: state.seq, path: normalizedPath });
    if (state.events.length > this.maxEvents) {
      const excess = state.events.length - this.maxEvents;
      const dropped = state.events.splice(0, excess);
      const lastDropped = dropped[dropped.length - 1];
      if (lastDropped && lastDropped.seq > state.overflowedSeq) {
        state.overflowedSeq = lastDropped.seq;
      }
    }
  }

  private attachAreaWatcher(state: WatchedWorkspaceState, area: 'out' | 'downloads'): boolean {
    if (state.degraded || state.areaWatchers[area]) return !state.degraded;
    const areaDir = join(state.wsRoot, area);
    if (!existsSync(areaDir)) {
      return false;
    }
    try {
      const handle = this.watchFn(areaDir, { recursive: true, persistent: false }, (_eventType, filename) => {
        if (state.degraded) return;
        const normalized = normalizeWatchedAreaEventPath(area, filename);
        if (normalized === undefined) {
          state.seq += 1;
          state.overflowedSeq = state.seq;
          return;
        }
        if (normalized) {
          this.recordEvent(state, normalized);
        }
      });
      handle.on('error', () => {
        this.markDegraded(state);
      });
      state.areaWatchers[area] = handle;
      return true;
    } catch (err) {
      if (isEnoentError(err)) {
        return false;
      }
      this.markDegraded(state);
      return false;
    }
  }

  private attachRootWatcherForMissingAreas(state: WatchedWorkspaceState): void {
    if (state.degraded || state.rootWatcher) return;
    const missingAny = WATCH_AREAS.some((area) => !state.areaWatchers[area]);
    if (!missingAny) return;
    if (!existsSync(state.wsRoot)) {
      this.markDegraded(state);
      return;
    }
    try {
      const handle = this.watchFn(
        state.wsRoot,
        { recursive: false, persistent: false },
        (_eventType, filename) => {
          if (state.degraded) return;
          const name =
            filename === null || filename === undefined
              ? ''
              : (Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename)).trim();
          if (name === 'out' || name === 'downloads') {
            if (!state.areaWatchers[name] && this.attachAreaWatcher(state, name)) {
              state.seq += 1;
              state.overflowedSeq = state.seq;
              if (WATCH_AREAS.every((area) => Boolean(state.areaWatchers[area])) && state.rootWatcher) {
                try {
                  state.rootWatcher.close();
                } catch {
                  // Ignore close errors
                }
                state.rootWatcher = null;
              }
            }
          }
        },
      );
      handle.on('error', () => {
        this.markDegraded(state);
      });
      state.rootWatcher = handle;
    } catch {
      this.markDegraded(state);
    }
  }

  private getOrCreateState(wsRoot: string): WatchedWorkspaceState {
    const key = resolve(wsRoot);
    let state = this.workspaces.get(key);
    if (!state) {
      state = {
        key,
        wsRoot,
        areaWatchers: {},
        rootWatcher: null,
        events: [],
        seq: 0,
        overflowedSeq: 0,
        generation: 1,
        degraded: false,
        lastUsedAtMs: Date.now(),
        lastFallbackSnapshot: null,
      };
      this.workspaces.set(key, state);
      this.ensureIdleTimer();
    } else {
      state.lastUsedAtMs = Date.now();
    }

    if (!state.degraded) {
      for (const area of WATCH_AREAS) {
        if (!state.areaWatchers[area]) {
          this.attachAreaWatcher(state, area);
        }
      }
      if (!state.degraded && WATCH_AREAS.some((area) => !state.areaWatchers[area])) {
        this.attachRootWatcherForMissingAreas(state);
      }
    }
    return state;
  }

  takeSingleFlightSnapshot(
    wsRoot: string | undefined,
    snapshotOverride?: typeof snapshotWorkspaceTree,
  ): Promise<WorkspaceSnapshotMap> {
    if (!wsRoot) return Promise.resolve(new Map());
    const key = resolve(wsRoot);
    const existing = this.inflightSnapshots.get(key);
    if (existing) return existing;
    const fn = snapshotOverride ?? this.takeSnapshot;
    const pending = Promise.resolve()
      .then(() => fn(wsRoot))
      .catch(() => new Map<string, { mtimeMs: number; size: number }>())
      .finally(() => {
        if (this.inflightSnapshots.get(key) === pending) {
          this.inflightSnapshots.delete(key);
        }
      });
    this.inflightSnapshots.set(key, pending);
    return pending;
  }

  captureWatermark(
    wsRoot: string | undefined,
    options?: { snapshotWorkspaceTree?: typeof snapshotWorkspaceTree },
  ): WorkspaceChangeWatermark | null {
    if (this.closed || !wsRoot || !this.hasActivitySubscribers()) {
      return null;
    }
    const startedAtMs = Date.now();
    const state = this.getOrCreateState(wsRoot);
    if (state.degraded) {
      return {
        mode: 'fallback',
        wsRoot,
        key: state.key,
        beforePromise: this.takeSingleFlightSnapshot(wsRoot, options?.snapshotWorkspaceTree),
        startedAtMs,
      };
    }
    return {
      mode: 'watcher',
      wsRoot,
      key: state.key,
      startSeq: state.seq,
      generation: state.generation,
      startedAtMs,
    };
  }

  async resolveDiff(
    watermark: WorkspaceChangeWatermark | null,
    options?: {
      snapshotWorkspaceTree?: typeof snapshotWorkspaceTree;
      statWorkspaceTargetPath?: typeof statWorkspaceTargetPath;
    },
  ): Promise<string[]> {
    if (!watermark || !this.hasActivitySubscribers()) {
      return [];
    }

    const snapshotFn = options?.snapshotWorkspaceTree ?? this.takeSnapshot;
    const statFn = options?.statWorkspaceTargetPath ?? this.checkTargetPath;

    if (watermark.mode === 'fallback') {
      const before = await watermark.beforePromise;
      const after = await this.takeSingleFlightSnapshot(watermark.wsRoot, snapshotFn);
      const state = this.workspaces.get(watermark.key);
      if (state) {
        state.lastFallbackSnapshot = after;
        state.lastUsedAtMs = Date.now();
      }
      return diffWorkspaceTree(before, after);
    }

    if (this.settleMs > 0) {
      await new Promise((r) => setTimeout(r, this.settleMs));
    }

    const state = this.workspaces.get(watermark.key);
    const needsFallback =
      !state ||
      state.degraded ||
      state.generation !== watermark.generation ||
      state.overflowedSeq > watermark.startSeq;

    if (needsFallback) {
      const after = await this.takeSingleFlightSnapshot(watermark.wsRoot, snapshotFn);
      const baseline = state?.lastFallbackSnapshot;
      if (state) {
        state.lastFallbackSnapshot = after;
        state.lastUsedAtMs = Date.now();
      }
      if (baseline) {
        return diffWorkspaceTree(baseline, after);
      }
      const recent: Array<{ path: string; mtimeMs: number }> = [];
      const cutoffMs = watermark.startedAtMs - 1_000;
      for (const [path, info] of after.entries()) {
        if (info.mtimeMs >= cutoffMs) {
          recent.push({ path, mtimeMs: info.mtimeMs });
        }
      }
      recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return recent.slice(0, MAX_WORKSPACE_DIFF_ENTRIES).map((item) => item.path);
    }

    state.lastUsedAtMs = Date.now();
    const latestSeqByPath = new Map<string, number>();
    for (let i = state.events.length - 1; i >= 0; i -= 1) {
      const ev = state.events[i]!;
      if (ev.seq <= watermark.startSeq) break;
      if (!latestSeqByPath.has(ev.path)) {
        latestSeqByPath.set(ev.path, ev.seq);
      }
    }

    if (latestSeqByPath.size === 0) {
      return [];
    }

    const orderedCandidates = Array.from(latestSeqByPath.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([p]) => p);

    const verified: string[] = [];
    let cursor = 0;
    while (cursor < orderedCandidates.length && verified.length < MAX_WORKSPACE_DIFF_ENTRIES) {
      const remaining = MAX_WORKSPACE_DIFF_ENTRIES - verified.length;
      const batchSize = Math.min(STAT_CONCURRENCY, remaining, orderedCandidates.length - cursor);
      const batch = orderedCandidates.slice(cursor, cursor + batchSize);
      cursor += batchSize;
      const results = await Promise.all(
        batch.map(async (candidate) => {
          try {
            return await statFn(watermark.wsRoot, candidate, { filesOnly: true });
          } catch {
            return null;
          }
        }),
      );
      for (const path of results) {
        if (path) {
          verified.push(path);
          if (verified.length >= MAX_WORKSPACE_DIFF_ENTRIES) break;
        }
      }
    }
    return verified;
  }

  closeWorkspace(wsRoot: string | undefined): void {
    if (!wsRoot) return;
    const key = resolve(wsRoot);
    const state = this.workspaces.get(key);
    if (!state) return;
    this.closeStateHandles(state);
    this.workspaces.delete(key);
    this.stopIdleTimerIfEmpty();
  }

  closeAll(): void {
    for (const state of this.workspaces.values()) {
      this.closeStateHandles(state);
    }
    this.workspaces.clear();
    this.stopIdleTimerIfEmpty();
  }

  close(): void {
    this.closed = true;
    this.closeAll();
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

export function createCoalescedOutputsLister<T>(
  listFn: (wsRoot: string | undefined, limit?: number) => Promise<T>,
): (wsRoot: string | undefined, limit?: number) => Promise<T>;
export function createCoalescedOutputsLister<T>(
  listFn: (wsRoot: string | undefined, limit?: number) => Promise<T> | T,
): (wsRoot: string | undefined, limit?: number) => Promise<T> | T;
export function createCoalescedOutputsLister<T>(
  listFn: (wsRoot: string | undefined, limit?: number) => Promise<T> | T,
): (wsRoot: string | undefined, limit?: number) => Promise<T> | T {
  const inflight = new Map<string, Promise<T>>();
  return (wsRoot: string | undefined, limit?: number): Promise<T> | T => {
    const key = `${wsRoot ? resolve(wsRoot) : ''}:${limit ?? 120}`;
    const existing = inflight.get(key);
    if (existing) return existing;
    const result = listFn(wsRoot, limit);
    if (result && typeof (result as Promise<T>).then === 'function') {
      const pending = (result as Promise<T>).finally(() => {
        if (inflight.get(key) === pending) {
          inflight.delete(key);
        }
      });
      inflight.set(key, pending);
      return pending;
    }
    return result;
  };
}
