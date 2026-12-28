import type { InputArbiter } from '../arbiter.js';
import type { RedactRect } from '../redaction.js';

export interface ObservedNodeRecord {
  ref: string;
  channel: 'cdp' | 'atspi';
  role: string;
  tag?: string;
  name: string;
  text: string;
  href?: string;
  value?: string;
  inputType?: string;
  attrName?: string;
  checked?: boolean;
  selected?: boolean;
  disabled?: boolean;
  inViewport?: boolean;
  redacted?: boolean;
  actions?: string[];
  atspiPath?: number[];
  windowKey?: string;
  x?: number;
  y?: number;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

export interface SnapshotRecord {
  epoch: number;
  channel: 'cdp' | 'atspi';
  scopeKey: string;
  captureId?: string;
  targetId?: string;
  cdpPort?: number;
  windowKey?: string;
  appName?: string;
  nodes: Map<string, ObservedNodeRecord>;
}

export interface StaticFrameCacheEntry<T = string> {
  digest: string;
  payload: T;
  captureId: string;
  cachedAt: number;
}

export type ElementTokenValidationResult =
  | {
      ok: true;
      snapshotId: string;
      captureId: string;
      ref: string;
      node: ObservedNodeRecord;
    }
  | {
      ok: false;
      code: 'stale_element_token' | 'screenshot_context_missing';
      reason: string;
      invalidated_snapshot_ids: string[];
    };

export interface IsolatedWorldEntry {
  contextId: number;
  epoch: number;
  installedHelpers: Set<string>;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

const MAX_SNAPSHOTS = 64;
const MAX_LATEST_SCOPES = 128;
const MAX_LAST_CLICK_REFS = 256;
const MAX_ISOLATED_WORLDS = 64;
const MAX_SENSITIVE_WINDOWS = 64;
const MAX_INVALIDATED_SNAPSHOT_IDS = 128;
const MAX_ELEMENT_TOKENS = 2_048;
const MAX_STATIC_FRAMES = 32;

export function createGuiSnapshotStore(deps: {
  arbiter: InputArbiter;
  getShadowWindowKeys: () => string[];
}) {
  const snapshots = new Map<string, SnapshotRecord>();
  const sensitiveDesktopRectsByWindow = new Map<string, { epoch: number; rects: RedactRect[] }>();
  const isolatedWorlds = new Map<string, IsolatedWorldEntry>();
  const latestSnapByScope = new Map<string, string>();
  const lastClickAtByRef = new Map<string, number>();
  const staticFrameCacheByScope = new Map<string, StaticFrameCacheEntry>();
  const elementTokens = new Map<
    string,
    { snapshotId: string; captureId: string; scopeKey: string; epoch: number; ref: string; consumed: boolean }
  >();
  const invalidatedSnapshotIds: string[] = [];
  let snapSeq = 0;
  let captureSeq = 0;

  function recordInvalidatedSnapshotId(sid: string): void {
    if (!sid) return;
    if (!invalidatedSnapshotIds.includes(sid)) {
      invalidatedSnapshotIds.push(sid);
      while (invalidatedSnapshotIds.length > MAX_INVALIDATED_SNAPSHOT_IDS) {
        invalidatedSnapshotIds.shift();
      }
    }
  }

  function nextSnapshotId(): string {
    snapSeq += 1;
    return `s${snapSeq}`;
  }

  function nextCaptureId(): string {
    captureSeq += 1;
    const epoch = deps.arbiter.getSnapshot().epoch;
    return `cap_${epoch}_${captureSeq}`;
  }

  function recordSnapshot(snapId: string, record: SnapshotRecord): string {
    const captureId = record.captureId ?? nextCaptureId();
    const enriched: SnapshotRecord = { ...record, captureId };
    setBoundedMap(snapshots, snapId, enriched, MAX_SNAPSHOTS);
    setBoundedMap(latestSnapByScope, record.scopeKey, snapId, MAX_LATEST_SCOPES);
    for (const ref of record.nodes.keys()) {
      const token = `et_${captureId}_${ref}`;
      setBoundedMap(
        elementTokens,
        token,
        {
          snapshotId: snapId,
          captureId,
          scopeKey: record.scopeKey,
          epoch: record.epoch,
          ref,
          consumed: false,
        },
        MAX_ELEMENT_TOKENS,
      );
    }
    return captureId;
  }

  function issueElementToken(snapId: string, ref: string): string | null {
    const rec = snapshots.get(snapId);
    if (!rec || !rec.captureId || !rec.nodes.has(ref)) return null;
    const token = `et_${rec.captureId}_${ref}`;
    if (!elementTokens.has(token)) {
      setBoundedMap(
        elementTokens,
        token,
        {
          snapshotId: snapId,
          captureId: rec.captureId,
          scopeKey: rec.scopeKey,
          epoch: rec.epoch,
          ref,
          consumed: false,
        },
        MAX_ELEMENT_TOKENS,
      );
    }
    return token;
  }

  /**
   * Fail-closed one-shot `capture_id` / `element_token` validation (Tier 2):
   * Rejects missing, replayed (consumed), invalidated, or cross-epoch tokens cleanly.
   */
  function validateElementToken(
    rawToken: string | null | undefined,
    options?: { consume?: boolean; requireCaptureId?: string },
  ): ElementTokenValidationResult {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token) {
      return {
        ok: false,
        code: 'screenshot_context_missing',
        reason: 'Element token is required to act on observed visual elements',
        invalidated_snapshot_ids: [...invalidatedSnapshotIds],
      };
    }
    const meta = elementTokens.get(token);
    if (!meta) {
      return {
        ok: false,
        code: 'stale_element_token',
        reason: 'Unknown or evicted element token; capture a fresh snapshot first',
        invalidated_snapshot_ids: [...invalidatedSnapshotIds],
      };
    }
    if (options?.requireCaptureId && meta.captureId !== options.requireCaptureId) {
      return {
        ok: false,
        code: 'stale_element_token',
        reason: `Element token belongs to ${meta.captureId}, not requested ${options.requireCaptureId}`,
        invalidated_snapshot_ids: [...invalidatedSnapshotIds],
      };
    }
    if (meta.consumed) {
      return {
        ok: false,
        code: 'stale_element_token',
        reason: 'One-shot element token was already consumed by an earlier action',
        invalidated_snapshot_ids: [...invalidatedSnapshotIds],
      };
    }
    const currentEpoch = deps.arbiter.getSnapshot().epoch;
    if (meta.epoch !== currentEpoch) {
      recordInvalidatedSnapshotId(meta.snapshotId);
      return {
        ok: false,
        code: 'stale_element_token',
        reason: `Snapshot epoch ${meta.epoch} is behind current arbiter epoch ${currentEpoch}`,
        invalidated_snapshot_ids: [...invalidatedSnapshotIds],
      };
    }
    const snap = snapshots.get(meta.snapshotId);
    if (!snap || snap.captureId !== meta.captureId) {
      recordInvalidatedSnapshotId(meta.snapshotId);
      return {
        ok: false,
        code: 'stale_element_token',
        reason: 'Referenced snapshot has been invalidated by a newer UI mutation',
        invalidated_snapshot_ids: [...invalidatedSnapshotIds],
      };
    }
    const node = snap.nodes.get(meta.ref);
    if (!node) {
      return {
        ok: false,
        code: 'stale_element_token',
        reason: `Element ref ${meta.ref} no longer present in snapshot ${meta.snapshotId}`,
        invalidated_snapshot_ids: [...invalidatedSnapshotIds],
      };
    }
    if (options?.consume !== false) {
      meta.consumed = true;
    }
    return {
      ok: true,
      snapshotId: meta.snapshotId,
      captureId: meta.captureId,
      ref: meta.ref,
      node,
    };
  }

  function peekStaticFrame(
    scopeKey: string,
    digest: string,
    maxAgeMs?: number,
  ): StaticFrameCacheEntry | null {
    const existing = staticFrameCacheByScope.get(scopeKey);
    if (!existing) return null;
    if (
      typeof maxAgeMs === 'number' &&
      maxAgeMs > 0 &&
      Date.now() - existing.cachedAt > maxAgeMs
    ) {
      staticFrameCacheByScope.delete(scopeKey);
      return null;
    }
    if (existing.digest === digest) {
      return existing;
    }
    return null;
  }

  function invalidateStaticFrames(scopePrefix?: string): void {
    if (!scopePrefix) {
      staticFrameCacheByScope.clear();
      return;
    }
    const isNamespacePrefix = scopePrefix.endsWith(':');
    for (const key of staticFrameCacheByScope.keys()) {
      if (
        isNamespacePrefix
          ? key.startsWith(scopePrefix)
          : key === scopePrefix || key.startsWith(`${scopePrefix}|`)
      ) {
        staticFrameCacheByScope.delete(key);
      }
    }
  }

  /**
   * Static-frame cache reuse (Tier 2): when the frame digest for `scopeKey` is unchanged,
   * returns the cached payload (`hit: true`) without re-encoding or regenerating tokens.
   */
  function getOrRecordStaticFrame(
    scopeKey: string,
    digest: string,
    createPayload: () => string,
    options?: { captureId?: string; maxAgeMs?: number },
  ): { hit: boolean; entry: StaticFrameCacheEntry } {
    const existing = staticFrameCacheByScope.get(scopeKey);
    const expired =
      existing !== undefined &&
      typeof options?.maxAgeMs === 'number' &&
      options.maxAgeMs > 0 &&
      Date.now() - existing.cachedAt > options.maxAgeMs;
    if (existing && !expired && existing.digest === digest) {
      return { hit: true, entry: existing };
    }
    const entry: StaticFrameCacheEntry = {
      digest,
      payload: createPayload(),
      captureId: options?.captureId ?? nextCaptureId(),
      cachedAt: Date.now(),
    };
    setBoundedMap(staticFrameCacheByScope, scopeKey, entry, MAX_STATIC_FRAMES);
    return { hit: false, entry };
  }

  function getInvalidatedSnapshotIds(): string[] {
    return [...invalidatedSnapshotIds];
  }

  function recordLastClickAt(ref: string, atMs: number): void {
    setBoundedMap(lastClickAtByRef, ref, atMs, MAX_LAST_CLICK_REFS);
  }

  function recordIsolatedWorld(
    key: string,
    value: { contextId: number; epoch: number; installedHelpers?: Set<string> },
  ): void {
    setBoundedMap(
      isolatedWorlds,
      key,
      {
        contextId: value.contextId,
        epoch: value.epoch,
        installedHelpers: value.installedHelpers ?? new Set<string>(),
      },
      MAX_ISOLATED_WORLDS,
    );
  }

  function recordWindowSensitiveRects(windowKey: string, epoch: number, rects: RedactRect[]): void {
    setBoundedMap(
      sensitiveDesktopRectsByWindow,
      windowKey,
      { epoch, rects },
      MAX_SENSITIVE_WINDOWS,
    );
  }

  function hasInspectedSensitiveWindow(windowKey: string, epoch: number): boolean {
    const existing = sensitiveDesktopRectsByWindow.get(windowKey);
    return Boolean(existing && existing.epoch === epoch);
  }

  function collectShadowSensitiveRects(
    scope: 'desktop' | 'window',
    winKey?: string,
    winBounds?: { x: number; y: number; width: number; height: number },
  ): RedactRect[] {
    const currentEpoch = deps.arbiter.getSnapshot().epoch;
    const activeKeys = new Set(deps.getShadowWindowKeys());
    const rects: RedactRect[] = [];
    for (const [k, rec] of sensitiveDesktopRectsByWindow.entries()) {
      if (rec.epoch !== currentEpoch || (activeKeys.size > 0 && !activeKeys.has(k))) {
        sensitiveDesktopRectsByWindow.delete(k);
        continue;
      }
      if (scope === 'window' && winKey && k !== winKey) continue;
      for (const r of rec.rects) {
        if (scope === 'window' && winBounds) {
          rects.push({
            x: r.x - winBounds.x,
            y: r.y - winBounds.y,
            width: r.width,
            height: r.height,
          });
        } else {
          rects.push(r);
        }
      }
    }
    return rects;
  }

  function invalidateScopeSnapshots(scopeKey: string): void {
    const prevId = latestSnapByScope.get(scopeKey);
    if (prevId) {
      snapshots.delete(prevId);
      recordInvalidatedSnapshotId(prevId);
    }
    for (const [sid, rec] of snapshots.entries()) {
      if (rec.scopeKey === scopeKey) {
        snapshots.delete(sid);
        recordInvalidatedSnapshotId(sid);
      }
    }
    latestSnapByScope.delete(scopeKey);
    invalidateStaticFrames(scopeKey);
  }

  function invalidateIsolatedWorlds(targetId?: string, cdpPort?: number): void {
    const portTag = cdpPort === undefined ? 'pipe' : String(cdpPort);
    for (const key of isolatedWorlds.keys()) {
      const prefix = `${portTag}:`;
      if (!key.startsWith(prefix)) continue;
      if (!targetId || key === `${prefix}${targetId}` || key === `${prefix}default`) {
        isolatedWorlds.delete(key);
      }
    }
  }

  function invalidateCdpSnapshots(targetId?: string, cdpPort?: number): void {
    invalidateIsolatedWorlds(targetId, cdpPort);
    const portTag = cdpPort === undefined ? 'pipe' : String(cdpPort);
    if (targetId) {
      invalidateStaticFrames(`cdp:${portTag}:${targetId}`);
      invalidateStaticFrames(`cdp:${portTag}:default`);
    } else {
      invalidateStaticFrames(`cdp:${portTag}:`);
    }
    for (const [sid, rec] of snapshots.entries()) {
      const portMatches = rec.cdpPort === cdpPort;
      if (
        rec.channel === 'cdp' &&
        portMatches &&
        (!targetId || rec.targetId === targetId || !rec.targetId)
      ) {
        snapshots.delete(sid);
        recordInvalidatedSnapshotId(sid);
        if (latestSnapByScope.get(rec.scopeKey) === sid) {
          latestSnapByScope.delete(rec.scopeKey);
        }
      }
    }
  }

  return {
    snapshots,
    isolatedWorlds,
    latestSnapByScope,
    lastClickAtByRef,
    nextSnapshotId,
    nextCaptureId,
    recordSnapshot,
    issueElementToken,
    validateElementToken,
    peekStaticFrame,
    getOrRecordStaticFrame,
    invalidateStaticFrames,
    getInvalidatedSnapshotIds,
    recordLastClickAt,
    recordIsolatedWorld,
    recordWindowSensitiveRects,
    hasInspectedSensitiveWindow,
    collectShadowSensitiveRects,
    invalidateScopeSnapshots,
    invalidateIsolatedWorlds,
    invalidateCdpSnapshots,
  };
}
