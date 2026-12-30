import type { GoogleContextPruningMode, GoogleContextPruningPolicy } from './google-context-pruner.js';

const hasOwn = Object.prototype.hasOwnProperty;

export const MAX_INCREMENTAL_ITEMS = 4_096;

export interface ResolvedGoogleContextPruningPolicy {
  pruningMode: GoogleContextPruningMode;
  keepRecentTurns: number;
  turnEpochSize: number;
  softTrimThresholdChars: number;
  hardClearThresholdChars: number;
  softTrimToolResultMaxChars: number;
  softTrimCallArgMaxChars: number;
  maxRetainedScreenshots: number;
  policyKey: string;
}

export function resolveGoogleContextPruningPolicy(
  policy: GoogleContextPruningPolicy | undefined,
): ResolvedGoogleContextPruningPolicy {
  const pruningMode: GoogleContextPruningMode =
    policy?.pruningMode === 'sliding' ? 'sliding' : 'epoch';
  const keepRecentTurns =
    typeof policy?.keepRecentTurns === 'number' && Number.isFinite(policy.keepRecentTurns)
      ? Math.max(1, Math.floor(policy.keepRecentTurns))
      : 3;
  const turnEpochSize =
    typeof policy?.turnEpochSize === 'number' && Number.isFinite(policy.turnEpochSize)
      ? Math.max(1, Math.floor(policy.turnEpochSize))
      : keepRecentTurns;
  const softTrimThresholdChars = Math.max(
    1_000,
    Math.floor(policy?.softTrimThresholdChars ?? 24_000),
  );
  const hardClearThresholdChars = Math.max(
    softTrimThresholdChars,
    Math.floor(policy?.hardClearThresholdChars ?? 80_000),
  );
  const softTrimToolResultMaxChars = Math.max(
    256,
    Math.floor(policy?.softTrimToolResultMaxChars ?? 4_000),
  );
  const softTrimCallArgMaxChars = Math.max(
    256,
    Math.floor(policy?.softTrimCallArgMaxChars ?? 6_000),
  );
  const maxRetainedScreenshots =
    policy?.maxRetainedScreenshots !== undefined
      ? Math.max(0, Math.floor(policy.maxRetainedScreenshots))
      : 3;
  const policyKey = `${pruningMode}|${keepRecentTurns}|${turnEpochSize}|${softTrimThresholdChars}|${hardClearThresholdChars}|${softTrimToolResultMaxChars}|${softTrimCallArgMaxChars}|${maxRetainedScreenshots}`;
  return {
    pruningMode,
    keepRecentTurns,
    turnEpochSize,
    softTrimThresholdChars,
    hardClearThresholdChars,
    softTrimToolResultMaxChars,
    softTrimCallArgMaxChars,
    maxRetainedScreenshots,
    policyKey,
  };
}

interface FoldedScreenshotCacheEntry {
  item: unknown;
  stripped: number;
  charsDelta: number;
}

export interface GoogleContextPruningIncrementalState {
  policyKey: string;
  itemCount: number;
  itemFingerprints: number[];
  turnStartIndices: number[];
  toolScreenshotIndices: number[];
  itemChars: number[];
  cachedItemCharsCount: number;
  cachedItemCharsSum: number;
  prefixEndIndex: number;
  prefixPass2Ran: boolean;
  prefixPass3Ran: boolean;
  prefixItems: unknown[] | null;
  prefixStrippedImages: number;
  prefixPass1CharsDelta: number;
  prefixSoftTrimmedToolResults: number;
  prefixSoftTrimmedCallArgs: number;
  prefixPass2SavedChars: number;
  prefixHardClearedToolResults: number;
  prefixPass3SavedChars: number;
  foldedByIndex: Map<number, FoldedScreenshotCacheEntry>;
  cacheHits: number;
  cacheMisses: number;
}

export function createGoogleContextPruningState(): GoogleContextPruningIncrementalState {
  return {
    policyKey: '',
    itemCount: 0,
    itemFingerprints: [],
    turnStartIndices: [],
    toolScreenshotIndices: [],
    itemChars: [],
    cachedItemCharsCount: 0,
    cachedItemCharsSum: 0,
    prefixEndIndex: -1,
    prefixPass2Ran: false,
    prefixPass3Ran: false,
    prefixItems: null,
    prefixStrippedImages: 0,
    prefixPass1CharsDelta: 0,
    prefixSoftTrimmedToolResults: 0,
    prefixSoftTrimmedCallArgs: 0,
    prefixPass2SavedChars: 0,
    prefixHardClearedToolResults: 0,
    prefixPass3SavedChars: 0,
    foldedByIndex: new Map(),
    cacheHits: 0,
    cacheMisses: 0,
  };
}

export function resetGoogleContextPruningState(
  state: GoogleContextPruningIncrementalState,
  policyKey: string,
): void {
  state.policyKey = policyKey;
  state.itemCount = 0;
  state.itemFingerprints.length = 0;
  state.turnStartIndices.length = 0;
  state.toolScreenshotIndices.length = 0;
  state.itemChars.length = 0;
  state.cachedItemCharsCount = 0;
  state.cachedItemCharsSum = 0;
  state.prefixEndIndex = -1;
  state.prefixPass2Ran = false;
  state.prefixPass3Ran = false;
  state.prefixItems = null;
  state.prefixStrippedImages = 0;
  state.prefixPass1CharsDelta = 0;
  state.prefixSoftTrimmedToolResults = 0;
  state.prefixSoftTrimmedCallArgs = 0;
  state.prefixPass2SavedChars = 0;
  state.prefixHardClearedToolResults = 0;
  state.prefixPass3SavedChars = 0;
  state.foldedByIndex.clear();
}

function mixHash(h: number, v: number): number {
  return Math.imul(h ^ v, 0x01000193);
}

function hashStringSlice(
  h1: number,
  h2: number,
  s: string,
  start: number,
  end: number,
): [number, number] {
  for (let i = start; i < end; i += 1) {
    const c = s.charCodeAt(i);
    h1 = mixHash(h1, c);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return [h1, h2];
}

function hashValueTwoLane(
  value: unknown,
  h1: number,
  h2: number,
  depth: number,
): [number, number] {
  if (depth > 6) return [mixHash(h1, 0xfe), mixHash(h2, 0xfe)];
  if (value === null) return [mixHash(h1, 1), mixHash(h2, 1)];
  if (value === undefined) return [mixHash(h1, 2), mixHash(h2, 2)];
  const t = typeof value;
  if (t === 'string') {
    const s = value as string;
    const len = s.length;
    h1 = mixHash(h1, 3);
    h1 = mixHash(h1, len);
    h2 = mixHash(h2, len ^ 0x55aa);
    if (len <= 512) {
      return hashStringSlice(h1, h2, s, 0, len);
    }
    [h1, h2] = hashStringSlice(h1, h2, s, 0, 128);
    [h1, h2] = hashStringSlice(h1, h2, s, len - 128, len);
    const p20 = Math.floor(len * 0.2);
    const p40 = Math.floor(len * 0.4);
    const p60 = Math.floor(len * 0.6);
    const p80 = Math.floor(len * 0.8);
    [h1, h2] = hashStringSlice(h1, h2, s, p20, Math.min(len, p20 + 32));
    [h1, h2] = hashStringSlice(h1, h2, s, p40, Math.min(len, p40 + 32));
    [h1, h2] = hashStringSlice(h1, h2, s, p60, Math.min(len, p60 + 32));
    [h1, h2] = hashStringSlice(h1, h2, s, p80, Math.min(len, p80 + 32));
    return [h1, h2];
  }
  if (t === 'number') {
    const n = value as number;
    return [mixHash(mixHash(h1, 4), n | 0), mixHash(h2, Math.floor(n * 1000) | 0)];
  }
  if (t === 'boolean') {
    const b = value ? 6 : 5;
    return [mixHash(h1, b), mixHash(h2, b)];
  }
  if (Array.isArray(value)) {
    h1 = mixHash(h1, 7);
    h1 = mixHash(h1, value.length);
    h2 = mixHash(h2, value.length);
    for (let i = 0; i < value.length; i += 1) {
      [h1, h2] = hashValueTwoLane(value[i], h1, h2, depth + 1);
    }
    return [h1, h2];
  }
  if (t === 'object') {
    h1 = mixHash(h1, 8);
    const rec = value as Record<string, unknown>;
    for (const k in rec) {
      if (!hasOwn.call(rec, k)) continue;
      [h1, h2] = hashStringSlice(h1, h2, k, 0, k.length);
      [h1, h2] = hashValueTwoLane(rec[k], h1, h2, depth + 1);
    }
    return [h1, h2];
  }
  return [mixHash(h1, 9), mixHash(h2, 9)];
}

export function fingerprintPruningItem(item: unknown): number {
  const [h1, h2] = hashValueTwoLane(item, 0x811c9dc5, 0x9e3779b9, 0);
  return (h1 >>> 0) * 2097152 + (h2 >>> 11);
}

export function validateIncrementalPruningState(
  state: GoogleContextPruningIncrementalState,
  rawItems: readonly unknown[],
  policyKey: string,
): number {
  let prefixValid =
    state.policyKey === policyKey &&
    state.itemCount > 0 &&
    rawItems.length >= state.itemCount;
  if (prefixValid) {
    for (let i = 0; i < state.itemCount; i += 1) {
      if (fingerprintPruningItem(rawItems[i]) !== state.itemFingerprints[i]) {
        prefixValid = false;
        break;
      }
    }
  }
  if (prefixValid) {
    state.cacheHits += 1;
    return state.itemCount;
  }
  resetGoogleContextPruningState(state, policyKey);
  state.cacheMisses += 1;
  return 0;
}

export function savePrunedPrefixSnapshot(
  state: GoogleContextPruningIncrementalState,
  protectedStartIndex: number,
  finalItems: readonly unknown[],
  snapshot: {
    pass2Ran: boolean;
    pass3Ran: boolean;
    strippedImages: number;
    pass1CharsDelta: number;
    softTrimmedToolResults: number;
    softTrimmedCallArgs: number;
    pass2SavedChars: number;
    hardClearedToolResults: number;
    pass3SavedChars: number;
  },
): void {
  state.prefixEndIndex = protectedStartIndex;
  state.prefixPass2Ran = snapshot.pass2Ran;
  state.prefixPass3Ran = snapshot.pass3Ran;
  state.prefixItems = finalItems.slice(0, protectedStartIndex);
  state.prefixStrippedImages = snapshot.strippedImages;
  state.prefixPass1CharsDelta = snapshot.pass1CharsDelta;
  state.prefixSoftTrimmedToolResults = snapshot.softTrimmedToolResults;
  state.prefixSoftTrimmedCallArgs = snapshot.softTrimmedCallArgs;
  state.prefixPass2SavedChars = snapshot.pass2SavedChars;
  state.prefixHardClearedToolResults = snapshot.hardClearedToolResults;
  state.prefixPass3SavedChars = snapshot.pass3SavedChars;
}
