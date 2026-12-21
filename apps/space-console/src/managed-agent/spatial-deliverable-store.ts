import { useSyncExternalStore } from 'react';
import {
  compileStreamingHi0Ui,
  resolveInlineHi0UiScopeKey,
  type Hi0UiDocument,
} from './intelligent-ui-compiler';
import type { LiveVoiceStageSource } from './useLiveDuplexVoice';

export const SPATIAL_DELIVERABLE_CARD_ID = '__hi0_deliverable__';

export interface SpatialDeliverableItem {
  outputId: string;
  scopeKey: string;
  kind: 'hi0-ui' | 'html';
  title?: string;
  rawText: string;
  rawHi0UiCode: string;
  document: Hi0UiDocument | null;
  html?: string;
  previewUrl?: string;
  synthesizing: boolean;
  streaming: boolean;
  final: boolean;
  sessionId: string | null;
  savedOutputPath?: string;
  sources: readonly LiveVoiceStageSource[];
  updatedAt: number;
}

const HI0_UI_FENCE_RE = /```(?:hi0-ui|hi0ui)[ \t]*\r?\n([\s\S]*?)(?:```|$)/i;

export function extractHi0UiCodeFromDeliverableText(rawText: string): {
  foundFence: boolean;
  rawCode: string;
  fenceClosed: boolean;
} {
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

let activeDeliverable: SpatialDeliverableItem | null = null;
let lastStashedDeliverable: SpatialDeliverableItem | null = null;
let stashPulseSeq = 0;
let cachedStageSources: readonly LiveVoiceStageSource[] = [];
let liveCanvasActivity: LiveCanvasActivityState = IDLE_LIVE_ACTIVITY;
const dismissedOutputIds = new Set<string>();
const listeners = new Set<() => void>();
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
    title: event.title.trim().slice(0, 80) || 'Interactive App',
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
  activeDeliverable = restored;
  updateStashedSnapshot(null, false);
  emitChange();
  return restored;
}

export function getSpatialDeliverable(): SpatialDeliverableItem | null {
  return activeDeliverable;
}

export function updateSpatialDeliverableSources(
  sources: readonly LiveVoiceStageSource[],
): void {
  cachedStageSources = sources;
  if (!activeDeliverable || activeDeliverable.kind === 'html') return;
  activeDeliverable = {
    ...activeDeliverable,
    sources,
  };
  emitChange();
}

export interface UpsertLiveDeliverableInput {
  outputId: string;
  kind?: 'hi0-ui' | 'html';
  title?: string;
  text?: string;
  delta?: string;
  html?: string;
  previewUrl?: string;
  status?: string;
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
  const trimmedHtml = typeof input.html === 'string' && input.html.trim() ? input.html : '';
  const trimmedPreviewUrl =
    typeof input.previewUrl === 'string' && input.previewUrl.trim() ? input.previewUrl.trim() : '';
  const resolvedKind: 'hi0-ui' | 'html' =
    input.kind === 'html' || trimmedHtml.length > 0 || trimmedPreviewUrl.length > 0
      ? 'html'
      : input.kind === 'hi0-ui'
        ? 'hi0-ui'
        : (prevForId?.kind ?? 'hi0-ui');

  if (resolvedKind === 'html') {
    const resolvedHtml = trimmedHtml || prevForId?.html || '';
    const resolvedPreviewUrl = trimmedPreviewUrl || prevForId?.previewUrl || '';
    const hasReadyHtml = Boolean(resolvedHtml || resolvedPreviewUrl);
    const isSynthesizingHtml =
      input.status === 'synthesizing' || (!input.final && !hasReadyHtml);
    if (!isSynthesizingHtml && !hasReadyHtml) {
      return null;
    }
    const resolvedTitle = input.title?.trim() || prevForId?.title;
    const resolvedSavedPath = input.savedOutputPath?.trim() || prevForId?.savedOutputPath;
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
      sessionId: input.sessionId ?? prevForId?.sessionId ?? null,
      ...(resolvedSavedPath ? { savedOutputPath: resolvedSavedPath } : {}),
      sources: [],
      updatedAt: input.updatedAt ?? Date.now(),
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

  if (extracted.rawCode) {
    const compiled = compileStreamingHi0Ui(extracted.rawCode, {
      fenceClosed: input.final || extracted.fenceClosed,
    });
    if (compiled.ok && compiled.document) {
      compiledDoc = compiled.document;
      isStreaming = !input.final || compiled.streaming;
    }
  }

  const resolvedTitle =
    input.title?.trim() ||
    compiledDoc?.title?.trim() ||
    prevForId?.title;

  const scopeKey = compiledDoc
    ? resolveInlineHi0UiScopeKey(compiledDoc, `spatial:${outputId}`)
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
    updatedAt: input.updatedAt ?? Date.now(),
  };
}

export function upsertSpatialDeliverableFromLiveOutput(
  input: UpsertLiveDeliverableInput,
): SpatialDeliverableItem | null {
  const outputId = input.outputId.trim();
  if (!outputId) return activeDeliverable;

  // If the user stashed a synthesizing card to work on something else, keep updating the
  // stashed snapshot silently in the background (without popping it over their current window)
  // so restoring it from the sidebar opens the completed deliverable!
  if (dismissedOutputIds.has(outputId)) {
    if (lastStashedDeliverable && lastStashedDeliverable.outputId === outputId) {
      const updatedStashed = buildUpdatedDeliverable(input, outputId, lastStashedDeliverable);
      if (updatedStashed) {
        updateStashedSnapshot(updatedStashed, input.final && !lastStashedDeliverable.final);
      }
    }
    return activeDeliverable;
  }

  const prevForId =
    activeDeliverable && activeDeliverable.outputId === outputId ? activeDeliverable : null;
  const nextDeliverable = buildUpdatedDeliverable(input, outputId, prevForId);
  if (!nextDeliverable) {
    return activeDeliverable;
  }

  activeDeliverable = nextDeliverable;
  emitChange();
  return activeDeliverable;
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
  const extracted = extractHi0UiCodeFromDeliverableText(input.markdown);
  if (!extracted.foundFence) {
    return activeDeliverable;
  }
  const outputId = `turn_iui_${input.turnKey}`;
  if (dismissedOutputIds.has(outputId)) {
    return activeDeliverable;
  }
  return upsertSpatialDeliverableFromLiveOutput({
    outputId,
    text: input.markdown,
    final: input.final,
    sessionId: input.sessionId,
  });
}

export function markSpatialDeliverableSaved(outputId: string, savedOutputPath: string): void {
  if (!activeDeliverable || activeDeliverable.outputId !== outputId) return;
  activeDeliverable = {
    ...activeDeliverable,
    savedOutputPath,
  };
  emitChange();
}

function isUnfinishedSynthesizingDeliverable(item: SpatialDeliverableItem | null): boolean {
  if (!item) return false;
  return Boolean(
    item.synthesizing && !item.final && !item.document && !item.html && !item.previewUrl,
  );
}

/**
 * Cleanly removes an unfinished synthesizing skeleton (e.g. when Live Voice is turned off or the user
 * cancels generation mid-build) so a half-baked loading card never stays stuck on screen,
 * while preserving any completed/playable deliverable untouched.
 */
export function abortUnfinishedSpatialDeliverable(outputId?: string): boolean {
  let changed = false;
  if (
    activeDeliverable &&
    (!outputId || activeDeliverable.outputId === outputId) &&
    isUnfinishedSynthesizingDeliverable(activeDeliverable)
  ) {
    dismissedOutputIds.add(activeDeliverable.outputId);
    activeDeliverable = null;
    changed = true;
    emitChange();
  }
  if (
    lastStashedDeliverable &&
    (!outputId || lastStashedDeliverable.outputId === outputId) &&
    isUnfinishedSynthesizingDeliverable(lastStashedDeliverable)
  ) {
    dismissedOutputIds.add(lastStashedDeliverable.outputId);
    updateStashedSnapshot(null, false);
    changed = true;
  }
  if (changed && liveCanvasActivity.phase === 'synthesizing') {
    setLiveCanvasActivity({ phase: 'idle' });
  }
  return changed;
}

export function dismissSpatialDeliverable(outputId?: string): void {
  const targetId = outputId ?? activeDeliverable?.outputId;
  if (targetId) {
    dismissedOutputIds.add(targetId);
  }
  if (!activeDeliverable) return;
  if (!outputId || activeDeliverable.outputId === outputId) {
    const stashed = activeDeliverable;
    activeDeliverable = null;
    updateStashedSnapshot(stashed, true);
    emitChange();
  }
}

export function resetSpatialDeliverableForTest(): void {
  activeDeliverable = null;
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

export function useSpatialDeliverable(): SpatialDeliverableItem | null {
  return useSyncExternalStore(
    subscribeSpatialDeliverable,
    getSpatialDeliverable,
    getSpatialDeliverable,
  );
}
