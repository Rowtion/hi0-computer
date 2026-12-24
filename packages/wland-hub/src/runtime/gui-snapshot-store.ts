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
  targetId?: string;
  cdpPort?: number;
  windowKey?: string;
  appName?: string;
  nodes: Map<string, ObservedNodeRecord>;
}

export interface IsolatedWorldEntry {
  contextId: number;
  epoch: number;
  installedHelpers: Set<string>;
}

export function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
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

export function createGuiSnapshotStore(deps: {
  arbiter: InputArbiter;
  getShadowWindowKeys: () => string[];
}) {
  const snapshots = new Map<string, SnapshotRecord>();
  const sensitiveDesktopRectsByWindow = new Map<string, { epoch: number; rects: RedactRect[] }>();
  const isolatedWorlds = new Map<string, IsolatedWorldEntry>();
  const latestSnapByScope = new Map<string, string>();
  const lastClickAtByRef = new Map<string, number>();
  let snapSeq = 0;

  function nextSnapshotId(): string {
    snapSeq += 1;
    return `s${snapSeq}`;
  }

  function recordSnapshot(snapId: string, record: SnapshotRecord): void {
    setBoundedMap(snapshots, snapId, record, MAX_SNAPSHOTS);
    setBoundedMap(latestSnapByScope, record.scopeKey, snapId, MAX_LATEST_SCOPES);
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
    }
    for (const [sid, rec] of snapshots.entries()) {
      if (rec.scopeKey === scopeKey) {
        snapshots.delete(sid);
      }
    }
    latestSnapByScope.delete(scopeKey);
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
    for (const [sid, rec] of snapshots.entries()) {
      const portMatches = rec.cdpPort === cdpPort;
      if (
        rec.channel === 'cdp' &&
        portMatches &&
        (!targetId || rec.targetId === targetId || !rec.targetId)
      ) {
        snapshots.delete(sid);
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
    recordSnapshot,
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
