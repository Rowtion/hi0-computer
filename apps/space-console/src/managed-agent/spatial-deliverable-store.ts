import { useSyncExternalStore } from 'react';
import { t } from '../i18n';
import {
  getRegisteredHi0UiCompiler,
  type RegisteredHi0UiCompiler,
} from './hi0-ui-compiler-registry';
import type { Hi0UiDocument, StreamingHi0UiCompiler } from './intelligent-ui-compiler';
import type { LiveVoiceStageSource } from './live-voice-preferences';

const SPATIAL_DELIVERABLE_CARD_ID = '__hi0_deliverable__';
const MAX_SPATIAL_DELIVERABLES = 6;
const SPATIAL_COMPILE_THROTTLE_MS = 64;

export function makeSpatialDeliverableCardId(outputId: string): string {
  return `${SPATIAL_DELIVERABLE_CARD_ID}:${outputId}`;
}

type SpatialSynthesisPhase =
  | 'generating'
  | 'validating'
  | 'repairing'
  | 'revalidating';

type SpatialSynthesisMilestone = 'markup' | 'styles' | 'logic';

export interface SpatialDeliverableItem {
  outputId: string;
  scopeKey: string;
  kind: 'hi0-ui' | 'html' | 'image';
  title?: string;
  rawText: string;
  rawHi0UiCode: string;
  document: Hi0UiDocument | null;
  html?: string;
  previewUrl?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  synthesizing: boolean;
  streaming: boolean;
  final: boolean;
  synthesisPhase?: SpatialSynthesisPhase;
  synthesisMilestone?: SpatialSynthesisMilestone;
  synthesisChars?: number;
  synthesisAttempt?: number;
  sessionId: string | null;
  savedOutputPath?: string;
  sources: readonly LiveVoiceStageSource[];
  startedAt: number;
  updatedAt: number;
}

const HI0_UI_FENCE_RE = /```(?:hi0-ui|hi0ui)[ \t]*\r?\n([\s\S]*?)(?:```|$)/i;
const HI0_UI_FENCE_OPEN_RE = /```(?:hi0-ui|hi0ui)[ \t]*\r?\n/iy;
const HI0_UI_FENCE_LOOKBACK_CHARS = 32;
const MAX_INCREMENTAL_FENCE_TURNS = 32;

interface ExtractedHi0UiCode {
  foundFence: boolean;
  rawCode: string;
  fenceClosed: boolean;
}

const EMPTY_EXTRACTED_HI0_UI: ExtractedHi0UiCode = Object.freeze({
  foundFence: false,
  rawCode: '',
  fenceClosed: false,
});

interface IncrementalFenceScanState {
  lastRawText: string;
  lastLength: number;
  lastFirstCode: number;
  lastMidCode: number;
  lastEndCode: number;
  lastResult: ExtractedHi0UiCode;
  scannedOffset: number;
  leadingWsOffset: number;
  leadingNonWsChar: string | null;
  fenceOpenIndex: number;
  fenceContentStart: number;
  fenceCloseIndex: number;
}

function createIncrementalFenceScanState(): IncrementalFenceScanState {
  return {
    lastRawText: '',
    lastLength: 0,
    lastFirstCode: -1,
    lastMidCode: -1,
    lastEndCode: -1,
    lastResult: EMPTY_EXTRACTED_HI0_UI,
    scannedOffset: 0,
    leadingWsOffset: 0,
    leadingNonWsChar: null,
    fenceOpenIndex: -1,
    fenceContentStart: -1,
    fenceCloseIndex: -1,
  };
}

function isMonotonicAppend(state: IncrementalFenceScanState, rawText: string): boolean {
  const prevLen = state.lastLength;
  if (prevLen === 0) return true;
  if (rawText.length < prevLen) return false;
  if (rawText.charCodeAt(0) !== state.lastFirstCode) return false;
  if (rawText.charCodeAt(prevLen - 1) !== state.lastEndCode) return false;
  if (prevLen > 2 && rawText.charCodeAt(prevLen >> 1) !== state.lastMidCode) return false;
  return true;
}

function scanIncrementalFenceState(
  state: IncrementalFenceScanState,
  rawText: string,
  metrics?: { scannedChars: number },
): ExtractedHi0UiCode {
  if (rawText === state.lastRawText) {
    return state.lastResult;
  }

  const len = rawText.length;
  if (len === 0) {
    state.lastRawText = '';
    state.lastLength = 0;
    state.lastFirstCode = -1;
    state.lastMidCode = -1;
    state.lastEndCode = -1;
    state.lastResult = EMPTY_EXTRACTED_HI0_UI;
    state.scannedOffset = 0;
    state.leadingWsOffset = 0;
    state.leadingNonWsChar = null;
    state.fenceOpenIndex = -1;
    state.fenceContentStart = -1;
    state.fenceCloseIndex = -1;
    return EMPTY_EXTRACTED_HI0_UI;
  }

  if (!isMonotonicAppend(state, rawText)) {
    state.scannedOffset = 0;
    state.leadingWsOffset = 0;
    state.leadingNonWsChar = null;
    state.fenceOpenIndex = -1;
    state.fenceContentStart = -1;
    state.fenceCloseIndex = -1;
  }

  // 1. Incrementally scan only newly appended text (plus a small lookback window for split fences)
  //    until an opening ```hi0-ui / ```hi0ui fence is detected.
  if (state.fenceOpenIndex === -1) {
    let scanStart = Math.max(0, state.scannedOffset - HI0_UI_FENCE_LOOKBACK_CHARS);
    // If scanStart lands inside horizontal whitespace before a newline, step back past it
    // so a fence header with unusually long trailing spaces/tabs still matches.
    if (scanStart > 0 && (rawText.charCodeAt(scanStart) === 32 || rawText.charCodeAt(scanStart) === 9)) {
      let wsBack = scanStart;
      while (wsBack > 0 && (rawText.charCodeAt(wsBack - 1) === 32 || rawText.charCodeAt(wsBack - 1) === 9)) {
        wsBack -= 1;
      }
      scanStart = Math.max(0, wsBack - 12);
    }

    if (metrics) {
      metrics.scannedChars += len - scanStart;
    }

    let searchPos = rawText.indexOf('```', scanStart);
    while (searchPos !== -1) {
      HI0_UI_FENCE_OPEN_RE.lastIndex = searchPos;
      const openMatch = HI0_UI_FENCE_OPEN_RE.exec(rawText);
      if (openMatch) {
        state.fenceOpenIndex = searchPos;
        state.fenceContentStart = searchPos + openMatch[0].length;
        state.scannedOffset = state.fenceContentStart;
        break;
      }
      searchPos = rawText.indexOf('```', searchPos + 3);
    }
    if (state.fenceOpenIndex === -1) {
      state.scannedOffset = len;
    }
  }

  let result: ExtractedHi0UiCode | null = null;

  // 2. If an opening fence was found, incrementally look for its closing ``` marker.
  if (state.fenceOpenIndex !== -1) {
    if (state.fenceCloseIndex === -1) {
      const closeSearchStart = Math.max(state.fenceContentStart, state.scannedOffset - 2);
      if (metrics) {
        metrics.scannedChars += Math.max(0, len - closeSearchStart);
      }
      const closeIdx = rawText.indexOf('```', closeSearchStart);
      if (closeIdx !== -1) {
        state.fenceCloseIndex = closeIdx;
      }
      state.scannedOffset = len;
    }

    if (state.fenceCloseIndex !== -1) {
      const inner = rawText.slice(state.fenceContentStart, state.fenceCloseIndex).trim();
      const fenceClosed = state.fenceCloseIndex + 3 - state.fenceOpenIndex > 12;
      result = {
        foundFence: true,
        rawCode: inner,
        fenceClosed,
      };
    } else {
      const inner = rawText.slice(state.fenceContentStart).trim();
      // Match `extractHi0UiCodeFromDeliverableText` which trims trailing whitespace/newlines first:
      // an unclosed fence header with only trailing whitespace after `\n` does not match yet.
      if (inner.length > 0) {
        result = {
          foundFence: true,
          rawCode: inner,
          fenceClosed: false,
        };
      }
    }
  }

  // 3. Fallback: leading JSON object syntax (`{...}`) without a markdown fence.
  if (!result) {
    if (state.leadingNonWsChar === null) {
      let i = state.leadingWsOffset;
      while (i < len) {
        const ch = rawText[i]!;
        if (ch.charCodeAt(0) > 32 && !/\s/.test(ch)) {
          state.leadingNonWsChar = ch;
          break;
        }
        i += 1;
      }
      state.leadingWsOffset = i;
    }

    if (state.leadingNonWsChar === '{') {
      const trimmed = rawText.trim();
      result = {
        foundFence: true,
        rawCode: trimmed,
        fenceClosed: trimmed.endsWith('}'),
      };
    } else {
      result = EMPTY_EXTRACTED_HI0_UI;
    }
  }

  state.lastRawText = rawText;
  state.lastLength = len;
  state.lastFirstCode = rawText.charCodeAt(0);
  state.lastMidCode = len > 2 ? rawText.charCodeAt(len >> 1) : -1;
  state.lastEndCode = rawText.charCodeAt(len - 1);
  state.lastResult = result;
  return result;
}

const incrementalFenceStatesByTurnKey = new Map<string, IncrementalFenceScanState>();

/**
 * Incrementally detects ` ```hi0-ui ` / ` ```hi0ui ` fences or leading `{...}` JSON deliverables
 * for a streaming turn key in O(delta) per flush (O(L) total across a turn of length L).
 */
export function detectHi0UiFenceIncremental(
  turnKey: string,
  rawText: string,
  metrics?: { scannedChars: number },
): ExtractedHi0UiCode {
  let state = incrementalFenceStatesByTurnKey.get(turnKey);
  if (!state) {
    if (incrementalFenceStatesByTurnKey.size >= MAX_INCREMENTAL_FENCE_TURNS) {
      const oldestKey = incrementalFenceStatesByTurnKey.keys().next().value;
      if (oldestKey !== undefined) {
        incrementalFenceStatesByTurnKey.delete(oldestKey);
      }
    }
    state = createIncrementalFenceScanState();
    incrementalFenceStatesByTurnKey.set(turnKey, state);
  }
  return scanIncrementalFenceState(state, rawText, metrics);
}

export function extractHi0UiCodeFromDeliverableText(rawText: string): ExtractedHi0UiCode {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { foundFence: false, rawCode: '', fenceClosed: false };
  }

  const fenceMatch = HI0_UI_FENCE_RE.exec(trimmed);
  if (fenceMatch) {
    const fullMatch = fenceMatch[0] ?? '';
    const inner = (fenceMatch[1] ?? '').trim();
    const fenceClosed = /```\s*$/.test(fullMatch) && fullMatch.length > 12;
    return {
      foundFence: true,
      rawCode: inner,
      fenceClosed,
    };
  }

  if (trimmed.startsWith('{')) {
    return {
      foundFence: true,
      rawCode: trimmed,
      fenceClosed: trimmed.endsWith('}'),
    };
  }

  return { foundFence: false, rawCode: '', fenceClosed: false };
}

export interface LiveCanvasActivityState {
  phase: 'idle' | 'browsing' | 'synthesizing';
  activeUrls: readonly string[];
  activeTabIds: readonly string[];
  updatedAt: number;
}

const IDLE_LIVE_ACTIVITY: LiveCanvasActivityState = {
  phase: 'idle',
  activeUrls: [],
  activeTabIds: [],
  updatedAt: 0,
};

let activeDeliverables: readonly SpatialDeliverableItem[] = [];
let lastStashedDeliverable: SpatialDeliverableItem | null = null;
let stashPulseSeq = 0;
let cachedStageSources: readonly LiveVoiceStageSource[] = [];
let liveCanvasActivity: LiveCanvasActivityState = IDLE_LIVE_ACTIVITY;
const dismissedOutputIds = new Set<string>();
const pendingCompileTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastCompileAtByOutputId = new Map<string, number>();
const streamingCompilersByOutputId = new Map<string, StreamingHi0UiCompiler>();
const listeners = new Set<() => void>();

function getOrCreateStreamingCompiler(
  outputId: string,
  compilerModule: RegisteredHi0UiCompiler,
): StreamingHi0UiCompiler {
  let compiler = streamingCompilersByOutputId.get(outputId);
  if (!compiler) {
    compiler = compilerModule.createStreamingHi0UiCompiler();
    streamingCompilersByOutputId.set(outputId, compiler);
  }
  return compiler;
}

function clearPendingCompileTimer(outputId: string): void {
  const timer = pendingCompileTimers.get(outputId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingCompileTimers.delete(outputId);
  }
}

function clearAllPendingCompileTimers(): void {
  for (const timer of pendingCompileTimers.values()) {
    clearTimeout(timer);
  }
  pendingCompileTimers.clear();
  lastCompileAtByOutputId.clear();
  streamingCompilersByOutputId.clear();
}

let compilerLoadPromise: Promise<void> | null = null;

function ensureHi0UiCompilerLoaded(): ReturnType<typeof getRegisteredHi0UiCompiler> {
  const existing = getRegisteredHi0UiCompiler();
  if (existing) return existing;
  if (!compilerLoadPromise) {
    compilerLoadPromise = import('./intelligent-ui-compiler')
      .then(() => {
        compilerLoadPromise = null;
        const outputIds = new Set<string>();
        for (const item of activeDeliverables) {
          if (item.kind === 'hi0-ui' && item.rawHi0UiCode) {
            outputIds.add(item.outputId);
          }
        }
        if (lastStashedDeliverable?.kind === 'hi0-ui' && lastStashedDeliverable.rawHi0UiCode) {
          outputIds.add(lastStashedDeliverable.outputId);
        }
        for (const outputId of outputIds) {
          flushDeferredDeliverableCompile(outputId, { includeFinal: true });
        }
      })
      .catch(() => {
        compilerLoadPromise = null;
      });
  }
  return null;
}

function flushDeferredDeliverableCompile(
  outputId: string,
  opts?: { includeFinal?: boolean },
): void {
  pendingCompileTimers.delete(outputId);

  const compiler = ensureHi0UiCompilerLoaded();
  if (!compiler) return;

  const compileItem = (current: SpatialDeliverableItem): SpatialDeliverableItem | null => {
    if ((!opts?.includeFinal && current.final) || current.kind !== 'hi0-ui' || !current.rawHi0UiCode) {
      return null;
    }
    const extracted = extractHi0UiCodeFromDeliverableText(current.rawText);
    const code = extracted.rawCode || current.rawHi0UiCode;
    if (!code) return null;
    const fenceClosed = current.final || extracted.fenceClosed;
    const compiled = getOrCreateStreamingCompiler(outputId, compiler).compile(code, { fenceClosed });
    if (current.final) {
      lastCompileAtByOutputId.delete(outputId);
      streamingCompilersByOutputId.delete(outputId);
    } else {
      lastCompileAtByOutputId.set(outputId, Date.now());
    }
    if (!compiled.ok || !compiled.document) {
      return null;
    }
    const resolvedTitle = current.title || compiled.document.title?.trim();
    const scopeKey = compiler.resolveInlineHi0UiScopeKey(compiled.document, `spatial:${outputId}`);
    return {
      ...current,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      scopeKey,
      rawHi0UiCode: code,
      document: compiled.document,
      synthesizing: false,
      streaming: !current.final || compiled.streaming,
      updatedAt: Date.now(),
    };
  };

  if (dismissedOutputIds.has(outputId)) {
    if (lastStashedDeliverable && lastStashedDeliverable.outputId === outputId) {
      const updatedStashed = compileItem(lastStashedDeliverable);
      if (updatedStashed) {
        updateStashedSnapshot(updatedStashed, false);
      }
    }
    return;
  }

  const idx = activeDeliverables.findIndex((item) => item.outputId === outputId);
  if (idx < 0) return;
  const current = activeDeliverables[idx];
  if (!current) return;
  const updated = compileItem(current);
  if (!updated) return;

  const next = activeDeliverables.slice();
  next[idx] = updated;
  activeDeliverables = next;
  emitChange();
}

function scheduleDeferredDeliverableCompile(outputId: string, delayMs: number): void {
  if (pendingCompileTimers.has(outputId)) return;
  const timer = setTimeout(() => {
    flushDeferredDeliverableCompile(outputId);
  }, Math.max(1, delayMs));
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }
  pendingCompileTimers.set(outputId, timer);
}
const activityListeners = new Set<() => void>();
const stashListeners = new Set<() => void>();

export interface SpatialAppEvent {
  outputId: string;
  title: string;
  summary: string;
  important?: boolean;
  timestamp: number;
}

const appEventListeners = new Set<(ev: SpatialAppEvent) => void>();
const cancelListeners = new Set<(outputId: string) => void>();

export function requestCancelSpatialDeliverable(outputId: string): void {
  const cleanId = outputId.trim();
  if (!cleanId) return;
  for (const listener of cancelListeners) {
    listener(cleanId);
  }
}

export function subscribeSpatialDeliverableCancel(
  listener: (outputId: string) => void,
): () => void {
  cancelListeners.add(listener);
  return () => {
    cancelListeners.delete(listener);
  };
}

export function publishSpatialAppEvent(event: Omit<SpatialAppEvent, 'timestamp'>): void {
  const cleanSummary = event.summary.replace(/\s+/g, ' ').trim().slice(0, 220);
  if (!cleanSummary) return;
  const payload: SpatialAppEvent = {
    outputId: event.outputId,
    title: event.title.trim().slice(0, 80) || t('managed.deliverable.fallbackAppTitle'),
    summary: cleanSummary,
    ...(event.important ? { important: true } : {}),
    timestamp: Date.now(),
  };
  for (const listener of appEventListeners) {
    listener(payload);
  }
}

export function subscribeSpatialAppEvents(
  listener: (ev: SpatialAppEvent) => void,
): () => void {
  appEventListeners.add(listener);
  return () => {
    appEventListeners.delete(listener);
  };
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function emitActivityChange(): void {
  for (const listener of activityListeners) {
    listener();
  }
}

function emitStashChange(): void {
  for (const listener of stashListeners) {
    listener();
  }
}

export function getLiveCanvasActivity(): LiveCanvasActivityState {
  return liveCanvasActivity;
}

export function setLiveCanvasActivity(next: {
  phase: 'idle' | 'browsing' | 'synthesizing';
  activeUrls?: readonly string[];
  activeTabIds?: readonly string[];
  updatedAt?: number;
}): void {
  const urls = next.activeUrls ? Array.from(new Set(next.activeUrls)) : [];
  const tabIds = next.activeTabIds ? Array.from(new Set(next.activeTabIds)) : [];
  if (
    next.phase === 'idle' &&
    liveCanvasActivity.phase === 'idle' &&
    liveCanvasActivity.activeUrls.length === 0 &&
    liveCanvasActivity.activeTabIds.length === 0
  ) {
    return;
  }
  liveCanvasActivity = {
    phase: next.phase,
    activeUrls: next.phase === 'idle' ? [] : urls,
    activeTabIds: next.phase === 'idle' ? [] : tabIds,
    updatedAt: next.updatedAt ?? Date.now(),
  };
  emitActivityChange();
}

export function subscribeLiveCanvasActivity(listener: () => void): () => void {
  activityListeners.add(listener);
  return () => {
    activityListeners.delete(listener);
  };
}

export function useLiveCanvasActivity(): LiveCanvasActivityState {
  return useSyncExternalStore(
    subscribeLiveCanvasActivity,
    getLiveCanvasActivity,
    getLiveCanvasActivity,
  );
}

export interface StashedDeliverableSnapshot {
  item: SpatialDeliverableItem | null;
  pulseSeq: number;
}

let stashedSnapshot: StashedDeliverableSnapshot = { item: null, pulseSeq: 0 };

function updateStashedSnapshot(nextItem: SpatialDeliverableItem | null, bumpPulse = false): void {
  lastStashedDeliverable = nextItem;
  if (bumpPulse) {
    stashPulseSeq += 1;
  }
  stashedSnapshot = {
    item: lastStashedDeliverable,
    pulseSeq: stashPulseSeq,
  };
  emitStashChange();
}

export function getStashedDeliverableSnapshot(): StashedDeliverableSnapshot {
  return stashedSnapshot;
}

export function subscribeStashedDeliverable(listener: () => void): () => void {
  stashListeners.add(listener);
  return () => {
    stashListeners.delete(listener);
  };
}

export function useStashedDeliverable(): StashedDeliverableSnapshot {
  return useSyncExternalStore(
    subscribeStashedDeliverable,
    getStashedDeliverableSnapshot,
    getStashedDeliverableSnapshot,
  );
}

export function restoreStashedDeliverable(): SpatialDeliverableItem | null {
  if (!lastStashedDeliverable) return null;
  const restored = lastStashedDeliverable;
  dismissedOutputIds.delete(restored.outputId);
  const exists = activeDeliverables.some((item) => item.outputId === restored.outputId);
  if (!exists) {
    const next = [...activeDeliverables, restored];
    if (next.length > MAX_SPATIAL_DELIVERABLES) {
      next.splice(0, next.length - MAX_SPATIAL_DELIVERABLES);
    }
    activeDeliverables = next;
  }
  updateStashedSnapshot(null, false);
  emitChange();
  return restored;
}

export function getSpatialDeliverables(): readonly SpatialDeliverableItem[] {
  return activeDeliverables;
}

export function getSpatialDeliverable(): SpatialDeliverableItem | null {
  return activeDeliverables.length > 0
    ? (activeDeliverables[activeDeliverables.length - 1] ?? null)
    : null;
}

export function updateSpatialDeliverableSources(
  sources: readonly LiveVoiceStageSource[],
): void {
  cachedStageSources = sources;
  if (activeDeliverables.length === 0) return;
  let changed = false;
  const next = activeDeliverables.map((item) => {
    // Only backfill sources onto the latest active hi0-ui card if it is still streaming or has no explicit sources yet
    if (
      item.kind === 'hi0-ui' &&
      (item.streaming || item.synthesizing || item.sources.length === 0)
    ) {
      changed = true;
      return { ...item, sources };
    }
    return item;
  });
  if (changed) {
    activeDeliverables = next;
    emitChange();
  }
}

export function updateSpatialDeliverableIntrinsicSize(
  outputId: string,
  naturalWidth: number,
  naturalHeight: number,
): void {
  if (
    !Number.isFinite(naturalWidth) ||
    !Number.isFinite(naturalHeight) ||
    naturalWidth <= 0 ||
    naturalHeight <= 0
  ) {
    return;
  }
  const w = Math.round(naturalWidth);
  const h = Math.round(naturalHeight);
  let changed = false;
  const next = activeDeliverables.map((item) => {
    if (item.outputId !== outputId) return item;
    if (item.naturalWidth === w && item.naturalHeight === h) return item;
    changed = true;
    return { ...item, naturalWidth: w, naturalHeight: h };
  });
  if (changed) {
    activeDeliverables = next;
    emitChange();
  }
}

export interface UpsertLiveDeliverableInput {
  outputId: string;
  kind?: 'hi0-ui' | 'html' | 'image';
  title?: string;
  text?: string;
  delta?: string;
  html?: string;
  previewUrl?: string;
  status?: string;
  phase?: SpatialSynthesisPhase;
  milestone?: SpatialSynthesisMilestone;
  charsReceived?: number;
  attempt?: number;
  final: boolean;
  sessionId?: string | null;
  savedOutputPath?: string;
  sources?: readonly LiveVoiceStageSource[];
  updatedAt?: number;
}

function buildUpdatedDeliverable(
  input: UpsertLiveDeliverableInput,
  outputId: string,
  prevForId: SpatialDeliverableItem | null,
): SpatialDeliverableItem | null {
  const now = input.updatedAt ?? Date.now();
  // Reset elapsed timer when a completed card begins an in-place refinement (`status: 'synthesizing'`)
  const startedAt =
    input.status === 'synthesizing' && (!prevForId || prevForId.final)
      ? now
      : (prevForId?.startedAt ?? now);
  const trimmedHtml = typeof input.html === 'string' && input.html.trim() ? input.html : '';
  const trimmedPreviewUrl =
    typeof input.previewUrl === 'string' && input.previewUrl.trim() ? input.previewUrl.trim() : '';
  const resolvedKind: 'hi0-ui' | 'html' | 'image' =
    input.kind === 'image'
      ? 'image'
      : input.kind === 'html' || trimmedHtml.length > 0 || trimmedPreviewUrl.length > 0
        ? 'html'
        : input.kind === 'hi0-ui'
          ? 'hi0-ui'
          : (prevForId?.kind ?? 'hi0-ui');

  if (resolvedKind === 'image') {
    const resolvedPreviewUrl = trimmedPreviewUrl || prevForId?.previewUrl || '';
    if (!resolvedPreviewUrl) return null;
    const resolvedTitle = input.title?.trim() || prevForId?.title;
    const resolvedSavedPath = input.savedOutputPath?.trim() || prevForId?.savedOutputPath;
    return {
      outputId,
      scopeKey: prevForId?.scopeKey ?? `spatial:${outputId}`,
      kind: 'image',
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      rawText: '',
      rawHi0UiCode: '',
      document: null,
      previewUrl: resolvedPreviewUrl,
      ...(prevForId?.naturalWidth ? { naturalWidth: prevForId.naturalWidth } : {}),
      ...(prevForId?.naturalHeight ? { naturalHeight: prevForId.naturalHeight } : {}),
      synthesizing: false,
      streaming: false,
      final: true,
      sessionId: input.sessionId ?? prevForId?.sessionId ?? null,
      ...(resolvedSavedPath ? { savedOutputPath: resolvedSavedPath } : {}),
      sources: [],
      startedAt,
      updatedAt: now,
    };
  }

  if (resolvedKind === 'html') {
    const resolvedHtml = trimmedHtml || prevForId?.html || '';
    const htmlChanged = Boolean(trimmedHtml && trimmedHtml !== prevForId?.html);
    const resolvedPreviewUrl =
      trimmedPreviewUrl || (htmlChanged ? '' : prevForId?.previewUrl || '');
    const hasReadyHtml = Boolean(resolvedHtml || resolvedPreviewUrl);
    const isSynthesizingHtml =
      input.status === 'synthesizing' ||
      input.status === 'streaming' ||
      (!input.final && !hasReadyHtml);
    if (!isSynthesizingHtml && !hasReadyHtml) {
      return null;
    }
    const resolvedTitle = input.title?.trim() || prevForId?.title;
    const resolvedSavedPath =
      input.savedOutputPath?.trim() || (htmlChanged ? undefined : prevForId?.savedOutputPath);
    const isFreshStart = input.status === 'synthesizing';
    const nextPhase = input.final
      ? undefined
      : isFreshStart
        ? input.phase
        : (input.phase ?? prevForId?.synthesisPhase);
    const nextMilestone = input.final
      ? undefined
      : isFreshStart
        ? input.milestone
        : input.phase && input.phase !== prevForId?.synthesisPhase
          ? input.milestone
          : (input.milestone ?? prevForId?.synthesisMilestone);
    const nextChars = input.final
      ? undefined
      : isFreshStart
        ? 0
        : typeof input.charsReceived === 'number'
          ? input.charsReceived
          : prevForId?.synthesisChars;
    const nextAttempt = input.final
      ? undefined
      : isFreshStart
        ? 1
        : typeof input.attempt === 'number'
          ? input.attempt
          : prevForId?.synthesisAttempt;
    return {
      outputId,
      scopeKey: prevForId?.scopeKey ?? `spatial:${outputId}`,
      kind: 'html',
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      rawText: resolvedHtml,
      rawHi0UiCode: '',
      document: null,
      ...(resolvedHtml ? { html: resolvedHtml } : {}),
      ...(resolvedPreviewUrl ? { previewUrl: resolvedPreviewUrl } : {}),
      synthesizing: Boolean(!hasReadyHtml && !input.final),
      streaming: !input.final,
      final: input.final,
      ...(nextPhase ? { synthesisPhase: nextPhase } : {}),
      ...(nextMilestone ? { synthesisMilestone: nextMilestone } : {}),
      ...(typeof nextChars === 'number' ? { synthesisChars: nextChars } : {}),
      ...(typeof nextAttempt === 'number' ? { synthesisAttempt: nextAttempt } : {}),
      sessionId: input.sessionId ?? prevForId?.sessionId ?? null,
      ...(resolvedSavedPath ? { savedOutputPath: resolvedSavedPath } : {}),
      sources: [],
      startedAt,
      updatedAt: now,
    };
  }

  const combinedText =
    typeof input.text === 'string' && input.text.length > 0
      ? input.text
      : prevForId
        ? `${prevForId.rawText}${input.delta ?? ''}`
        : (input.delta ?? '');

  const isSynthesizingStatus =
    input.status === 'synthesizing' ||
    (!input.final && !combinedText.trim() && Boolean(input.title || prevForId?.synthesizing));

  const extracted = extractHi0UiCodeFromDeliverableText(combinedText);

  // Guardrail: reject plain-markdown chat snippets that contain neither `synthesizing` status nor `hi0-ui` spec
  if (!isSynthesizingStatus && !extracted.foundFence && !prevForId?.document) {
    return null;
  }

  let compiledDoc: Hi0UiDocument | null = prevForId?.document ?? null;
  let isStreaming = !input.final;
  let deferredCompileDelayMs: number | null = null;

  if (extracted.rawCode) {
    const mustCompileNow =
      input.final || extracted.fenceClosed || !prevForId?.document;
    const rawCodeChanged = extracted.rawCode !== prevForId?.rawHi0UiCode;
    const lastCompileAt = lastCompileAtByOutputId.get(outputId) ?? 0;
    const elapsed = Date.now() - lastCompileAt;

    if (mustCompileNow || (rawCodeChanged && elapsed >= SPATIAL_COMPILE_THROTTLE_MS)) {
      clearPendingCompileTimer(outputId);
      const compiler = ensureHi0UiCompilerLoaded();
      if (compiler) {
        const compiled = getOrCreateStreamingCompiler(outputId, compiler).compile(extracted.rawCode, {
          fenceClosed: input.final || extracted.fenceClosed,
        });
        if (input.final) {
          lastCompileAtByOutputId.delete(outputId);
          streamingCompilersByOutputId.delete(outputId);
        } else {
          lastCompileAtByOutputId.set(outputId, Date.now());
        }
        if (compiled.ok && compiled.document) {
          compiledDoc = compiled.document;
          isStreaming = !input.final || compiled.streaming;
        }
      }
    } else if (rawCodeChanged) {
      deferredCompileDelayMs = Math.max(1, SPATIAL_COMPILE_THROTTLE_MS - elapsed);
    }
  } else if (input.final) {
    clearPendingCompileTimer(outputId);
    lastCompileAtByOutputId.delete(outputId);
    streamingCompilersByOutputId.delete(outputId);
  }

  if (deferredCompileDelayMs !== null) {
    scheduleDeferredDeliverableCompile(outputId, deferredCompileDelayMs);
  }

  const resolvedTitle =
    input.title?.trim() ||
    compiledDoc?.title?.trim() ||
    prevForId?.title;

  const activeCompiler = getRegisteredHi0UiCompiler();
  const scopeKey = compiledDoc && activeCompiler
    ? activeCompiler.resolveInlineHi0UiScopeKey(compiledDoc, `spatial:${outputId}`)
    : (prevForId?.scopeKey ?? `spatial:${outputId}`);

  const resolvedSources =
    input.sources && input.sources.length > 0
      ? input.sources
      : prevForId && prevForId.sources.length > 0
        ? prevForId.sources
        : cachedStageSources;

  const resolvedSavedPath =
    input.savedOutputPath?.trim() || prevForId?.savedOutputPath;

  return {
    outputId,
    scopeKey,
    kind: 'hi0-ui',
    ...(resolvedTitle ? { title: resolvedTitle } : {}),
    rawText: combinedText,
    rawHi0UiCode: extracted.rawCode || prevForId?.rawHi0UiCode || '',
    document: compiledDoc,
    synthesizing: Boolean(!compiledDoc && !input.final),
    streaming: isStreaming,
    final: input.final,
    sessionId: input.sessionId ?? prevForId?.sessionId ?? null,
    ...(resolvedSavedPath ? { savedOutputPath: resolvedSavedPath } : {}),
    sources: resolvedSources,
    startedAt,
    updatedAt: now,
  };
}

export function upsertSpatialDeliverableFromLiveOutput(
  input: UpsertLiveDeliverableInput,
): SpatialDeliverableItem | null {
  const outputId = input.outputId.trim();
  if (!outputId) return getSpatialDeliverable();

  // If the user stashed a synthesizing card to work on something else, keep updating the
  // stashed snapshot silently in the background so restoring it opens the completed deliverable!
  if (dismissedOutputIds.has(outputId)) {
    if (lastStashedDeliverable && lastStashedDeliverable.outputId === outputId) {
      const updatedStashed = buildUpdatedDeliverable(input, outputId, lastStashedDeliverable);
      if (updatedStashed) {
        updateStashedSnapshot(updatedStashed, input.final && !lastStashedDeliverable.final);
      }
    }
    return getSpatialDeliverable();
  }

  const existingIdx = activeDeliverables.findIndex((item) => item.outputId === outputId);
  const prevForId = existingIdx >= 0 ? (activeDeliverables[existingIdx] ?? null) : null;
  const nextDeliverable = buildUpdatedDeliverable(input, outputId, prevForId);
  if (!nextDeliverable) {
    return getSpatialDeliverable();
  }

  if (existingIdx >= 0) {
    const next = activeDeliverables.slice();
    next[existingIdx] = nextDeliverable;
    activeDeliverables = next;
  } else {
    const next = [...activeDeliverables, nextDeliverable];
    if (next.length > MAX_SPATIAL_DELIVERABLES) {
      // Evict oldest completed card first so in-progress parallel builds are never dropped
      const evictIdx = next.findIndex((item) => item.final && !item.synthesizing);
      const [evicted] = next.splice(evictIdx >= 0 ? evictIdx : 0, 1);
      if (evicted) {
        clearPendingCompileTimer(evicted.outputId);
        lastCompileAtByOutputId.delete(evicted.outputId);
        streamingCompilersByOutputId.delete(evicted.outputId);
      }
    }
    activeDeliverables = next;
  }

  const visibleStateChanged =
    !prevForId ||
    prevForId.kind !== nextDeliverable.kind ||
    prevForId.document !== nextDeliverable.document ||
    prevForId.title !== nextDeliverable.title ||
    prevForId.scopeKey !== nextDeliverable.scopeKey ||
    prevForId.html !== nextDeliverable.html ||
    prevForId.previewUrl !== nextDeliverable.previewUrl ||
    prevForId.synthesizing !== nextDeliverable.synthesizing ||
    prevForId.streaming !== nextDeliverable.streaming ||
    prevForId.final !== nextDeliverable.final ||
    prevForId.synthesisPhase !== nextDeliverable.synthesisPhase ||
    prevForId.synthesisMilestone !== nextDeliverable.synthesisMilestone ||
    prevForId.synthesisChars !== nextDeliverable.synthesisChars ||
    prevForId.synthesisAttempt !== nextDeliverable.synthesisAttempt ||
    prevForId.sources !== nextDeliverable.sources ||
    prevForId.savedOutputPath !== nextDeliverable.savedOutputPath ||
    prevForId.startedAt !== nextDeliverable.startedAt;

  if (visibleStateChanged) {
    emitChange();
  }
  return nextDeliverable;
}

/**
 * Surfaces any structured ```hi0-ui deliverable emitted by a text prompt turn (`⌘K`) onto the Spatial Canvas,
 * while ignoring plain conversational markdown messages.
 */
export function upsertSpatialDeliverableFromTurnText(input: {
  turnKey: string;
  sessionId: string | null;
  markdown: string;
  final: boolean;
}): SpatialDeliverableItem | null {
  const extracted = detectHi0UiFenceIncremental(input.turnKey, input.markdown);
  if (!extracted.foundFence) {
    return getSpatialDeliverable();
  }
  const outputId = `turn_iui_${input.turnKey}`;
  if (dismissedOutputIds.has(outputId)) {
    return getSpatialDeliverable();
  }
  return upsertSpatialDeliverableFromLiveOutput({
    outputId,
    text: input.markdown,
    final: input.final,
    sessionId: input.sessionId,
  });
}

export function markSpatialDeliverableSaved(outputId: string, savedOutputPath: string): void {
  const idx = activeDeliverables.findIndex((item) => item.outputId === outputId);
  if (idx < 0) return;
  const next = activeDeliverables.slice();
  next[idx] = {
    ...next[idx]!,
    savedOutputPath,
  };
  activeDeliverables = next;
  emitChange();
}

function isUnfinishedSynthesizingDeliverable(item: SpatialDeliverableItem | null): boolean {
  if (!item) return false;
  return Boolean(
    item.synthesizing && !item.final && !item.document && !item.html && !item.previewUrl,
  );
}

/**
 * Cleanly removes unfinished synthesizing skeletons (for a specific `outputId` on cancel,
 * or all unfinished items when Live Voice turns off) while preserving completed deliverables untouched.
 */
export function abortUnfinishedSpatialDeliverable(outputId?: string): boolean {
  if (outputId) {
    clearPendingCompileTimer(outputId);
    lastCompileAtByOutputId.delete(outputId);
    streamingCompilersByOutputId.delete(outputId);
  }
  let changed = false;
  const remaining: SpatialDeliverableItem[] = [];
  for (const item of activeDeliverables) {
    if ((!outputId || item.outputId === outputId) && isUnfinishedSynthesizingDeliverable(item)) {
      clearPendingCompileTimer(item.outputId);
      lastCompileAtByOutputId.delete(item.outputId);
      streamingCompilersByOutputId.delete(item.outputId);
      dismissedOutputIds.add(item.outputId);
      changed = true;
    } else {
      remaining.push(item);
    }
  }
  if (changed) {
    activeDeliverables = remaining;
    emitChange();
  }

  if (
    lastStashedDeliverable &&
    (!outputId || lastStashedDeliverable.outputId === outputId) &&
    isUnfinishedSynthesizingDeliverable(lastStashedDeliverable)
  ) {
    clearPendingCompileTimer(lastStashedDeliverable.outputId);
    lastCompileAtByOutputId.delete(lastStashedDeliverable.outputId);
    streamingCompilersByOutputId.delete(lastStashedDeliverable.outputId);
    dismissedOutputIds.add(lastStashedDeliverable.outputId);
    updateStashedSnapshot(null, false);
    changed = true;
  }

  const stillSynthesizing = activeDeliverables.some((item) => item.synthesizing || item.streaming);
  if (changed && !stillSynthesizing && liveCanvasActivity.phase === 'synthesizing') {
    setLiveCanvasActivity({ phase: 'idle' });
  }
  return changed;
}

export function dismissSpatialDeliverable(outputId?: string): void {
  if (outputId) {
    clearPendingCompileTimer(outputId);
    lastCompileAtByOutputId.delete(outputId);
    streamingCompilersByOutputId.delete(outputId);
    dismissedOutputIds.add(outputId);
    const idx = activeDeliverables.findIndex((item) => item.outputId === outputId);
    if (idx < 0) return;
    const stashed = activeDeliverables[idx]!;
    activeDeliverables = activeDeliverables.filter((item) => item.outputId !== outputId);
    updateStashedSnapshot(stashed, true);
    emitChange();
    return;
  }
  clearAllPendingCompileTimers();
  if (activeDeliverables.length === 0) return;
  const last = activeDeliverables[activeDeliverables.length - 1] ?? null;
  for (const item of activeDeliverables) {
    dismissedOutputIds.add(item.outputId);
  }
  activeDeliverables = [];
  if (last) {
    updateStashedSnapshot(last, true);
  }
  emitChange();
}

export function resetSpatialDeliverableForTest(): void {
  clearAllPendingCompileTimers();
  incrementalFenceStatesByTurnKey.clear();
  activeDeliverables = [];
  cachedStageSources = [];
  liveCanvasActivity = IDLE_LIVE_ACTIVITY;
  dismissedOutputIds.clear();
  stashPulseSeq = 0;
  updateStashedSnapshot(null, false);
  emitActivityChange();
  emitChange();
}

export function subscribeSpatialDeliverable(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSpatialDeliverables(): readonly SpatialDeliverableItem[] {
  return useSyncExternalStore(
    subscribeSpatialDeliverable,
    getSpatialDeliverables,
    getSpatialDeliverables,
  );
}
