import {
  GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
  type GeminiLiveStageExtras,
} from '@hi0/managed-agent';
import type { WorkspaceOutputItem } from '../activity.js';
import { isExplicitPrivacyTakeoverActive, type ArbiterSnapshot } from '../arbiter.js';
import { withTimeoutOrNull } from '../async-timeout.js';
import type { ManagedAgentHost } from '../managed-agent-host.js';
import {
  isBlankOrNewTabPageUrl,
  type LiveReflexHostBrowserLike,
} from '../managed-live-reflex.js';
import { redactSecretText } from '../redaction.js';
import type { ShadowCompositor } from '../shadow-compositor.js';
import type { CdpTarget } from '../vm-driver.js';
import type { ActiveCanvasAppState, CanvasCardRef } from './live-ui-synthesis-bridge.js';

export interface LiveStageExtrasSourceDeps {
  host: ManagedAgentHost;
  arbiter?: {
    getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
  };
  getShadow?: () => ShadowCompositor | undefined;
  hostBrowser?: LiveReflexHostBrowserLike | null;
  listRecentOutputs?: () => readonly WorkspaceOutputItem[] | Promise<readonly WorkspaceOutputItem[]>;
  getUiLanguage?: () => string | null | undefined;
  getApproximateLocation?: () => string | null | undefined;
  stageExtrasCdpTimeoutMs?: number;
}

export async function buildLiveStageOpenWindows(
  deps: LiveStageExtrasSourceDeps,
  canvasApp?: ActiveCanvasAppState | null,
  canvasCards?: readonly CanvasCardRef[],
  prefetchedHostBrowserTargets?: readonly CdpTarget[],
): Promise<NonNullable<GeminiLiveStageExtras['openWindows']>> {
  const cdpTimeoutMs = Math.max(50, deps.stageExtrasCdpTimeoutMs ?? 600);
  const observeBlocked = isExplicitPrivacyTakeoverActive(deps.arbiter);
  const shadow = observeBlocked ? undefined : deps.getShadow?.();
  const rawWindows = shadow ? shadow.windows() : [];
  const visibleWaylandCount = rawWindows.filter(
    (w) => !w.hidden && !w.minimized && w.width > 0 && w.height > 0,
  ).length;
  const hostBrowserForeground =
    !observeBlocked &&
    Boolean(deps.hostBrowser?.isRunning()) &&
    (deps.hostBrowser?.shouldPreferForDesktopScreenshot
      ? deps.hostBrowser.shouldPreferForDesktopScreenshot(visibleWaylandCount)
      : visibleWaylandCount === 0);

  const openWindows = rawWindows
    .filter((w) => !w.hidden)
    .slice(0, 12)
    .map((w, idx) => ({
      ...(w.appId ? { appId: w.appId } : {}),
      ...(w.title ? { title: redactSecretText(w.title).slice(0, 140) } : {}),
      active: !hostBrowserForeground && !canvasApp && idx === 0 && !w.minimized,
    }));

  if (!observeBlocked && deps.hostBrowser?.isRunning()) {
    const targets =
      prefetchedHostBrowserTargets !== undefined
        ? prefetchedHostBrowserTargets
        : ((await withTimeoutOrNull(
            deps.hostBrowser.cdpTargets({ timeoutMs: cdpTimeoutMs }).catch(() => []),
            cdpTimeoutMs + 50,
          )) ?? []);
    const pageTargets = targets.filter(
      (t) =>
        t.type === 'page' &&
        !t.url.startsWith('devtools://') &&
        !t.url.startsWith('chrome-extension://') &&
        !isBlankOrNewTabPageUrl(t.url),
    );
    for (let i = 0; i < Math.min(4, pageTargets.length); i += 1) {
      const pt = pageTargets[i]!;
      const cleanTitle = redactSecretText(pt.title || pt.url).slice(0, 140);
      const entry = {
        appId: 'chromium',
        ...(cleanTitle ? { title: cleanTitle } : {}),
        active: !canvasApp && hostBrowserForeground && i === 0,
      };
      if (hostBrowserForeground && i === 0) {
        openWindows.unshift(entry);
      } else {
        openWindows.push(entry);
      }
    }
  }

  if (canvasCards && canvasCards.length > 0) {
    const seenCardIds = new Set<string>();
    for (const card of [...canvasCards].reverse()) {
      if (!card.outputId || seenCardIds.has(card.outputId)) continue;
      seenCardIds.add(card.outputId);
      const isPrimary = canvasApp?.outputId === card.outputId;
      const suffix = isPrimary && canvasApp?.lastEvent ? ` — ${canvasApp.lastEvent}` : '';
      openWindows.unshift({
        appId: card.kind === 'html' ? 'hi0-interactive-app' : 'hi0-canvas-card',
        title: redactSecretText(`[id=${card.outputId}] ${card.title}${suffix}`).slice(0, 180),
        active: isPrimary,
      });
    }
  } else if (canvasApp) {
    const appSummary = canvasApp.lastEvent
      ? `[id=${canvasApp.outputId}] ${canvasApp.title} — ${canvasApp.lastEvent}`
      : `[id=${canvasApp.outputId}] ${canvasApp.title}`;
    openWindows.unshift({
      appId: canvasApp.kind === 'html' ? 'hi0-interactive-app' : 'hi0-canvas-card',
      title: redactSecretText(appSummary).slice(0, 180),
      active: true,
    });
  }

  return openWindows.slice(0, 12);
}

export async function buildLiveStageExtras(
  deps: LiveStageExtrasSourceDeps,
  canvasApp?: ActiveCanvasAppState | null,
  canvasCards?: readonly CanvasCardRef[],
): Promise<GeminiLiveStageExtras> {
  const cdpTimeoutMs = Math.max(50, deps.stageExtrasCdpTimeoutMs ?? 600);
  const observeBlocked = isExplicitPrivacyTakeoverActive(deps.arbiter);
  const [hostBrowserTargets, rawOutputs] = await Promise.all([
    !observeBlocked && deps.hostBrowser?.isRunning()
      ? withTimeoutOrNull(
          deps.hostBrowser.cdpTargets({ timeoutMs: cdpTimeoutMs }).catch(() => []),
          cdpTimeoutMs + 50,
        ).then((targets) => targets ?? [])
      : Promise.resolve<readonly CdpTarget[] | undefined>(undefined),
    (async () => (await deps.listRecentOutputs?.()) ?? [])(),
  ]);
  const openWindows = await buildLiveStageOpenWindows(
    deps,
    canvasApp,
    canvasCards,
    hostBrowserTargets,
  );
  const seenOutNames = new Set<string>();
  const recentOutputs: Array<{ path: string; name: string }> = [];
  for (const item of rawOutputs) {
    if (recentOutputs.length >= 6) break;
    const rawName = (item.name || item.path.split('/').pop() || '').trim();
    if (!rawName) continue;
    const cleanRel = item.path.replace(/^\/?workspace\/(?:out\/)?/i, '').replace(/^\/+/, '');
    const segments = cleanRel.split('/').filter(Boolean);
    const displayName =
      segments.length >= 2 && /\.(?:js|mjs|cjs|ts|tsx|jsx|css|map)$/i.test(rawName)
        ? segments[0]!
        : rawName;
    const key = displayName.toLowerCase();
    if (seenOutNames.has(key)) continue;
    seenOutNames.add(key);
    recentOutputs.push({ path: displayName, name: displayName });
  }
  const userContextBlock = deps.host.getUserContextBlock?.(deps.getUiLanguage?.()) || '';
  const approximateLocation = deps.getApproximateLocation?.()?.trim() || '';

  const recentConversationTurns: Array<{ role: 'user' | 'model'; text: string }> = [];
  try {
    const existingMain = deps.host
      .listSessions(100)
      .sessions.find((sess) => sess.sessionKind === 'main');
    const recentMsgs = existingMain
      ? deps.host.listRecentMessages
        ? deps.host.listRecentMessages(existingMain.id, 10)
        : (deps.host.getSession(existingMain.id)?.messages?.slice(-10) ?? [])
      : [];
    if (recentMsgs.length > 0) {
      for (const msg of recentMsgs) {
        const text = typeof msg.text === 'string' ? msg.text.replace(/\s+/g, ' ').trim() : '';
        if (!text) continue;
        if (msg.role === 'user' || msg.role === 'assistant') {
          recentConversationTurns.push({
            role: msg.role === 'assistant' ? 'model' : 'user',
            text: text.slice(0, 480),
          });
        }
      }
    }
  } catch {
    // Non-fatal
  }

  return {
    openWindows,
    ...(recentOutputs.length > 0 ? { recentOutputs } : {}),
    ...(userContextBlock ? { userContextBlock } : {}),
    ...(approximateLocation ? { approximateLocation } : {}),
    ...(recentConversationTurns.length > 0 ? { recentConversationTurns } : {}),
  };
}

const MAX_ROLLING_MIC_CLIP_BYTES = 30 * GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ * 2;
const DEFAULT_TRANSCRIPT_DEDUPE_WINDOW_MS = 12_000;

/**
 * Bounded 30-second rolling PCM16 microphone audio ring buffer for Agent DSP audio snapshots.
 */
export class RollingMicAudioBuffer {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;

  recordChunk(rawPcm: Buffer | Uint8Array | string): void {
    const buf =
      typeof rawPcm === 'string'
        ? Buffer.from(rawPcm.replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, ''), 'base64')
        : Buffer.isBuffer(rawPcm)
          ? rawPcm
          : Buffer.from(rawPcm.buffer, rawPcm.byteOffset, rawPcm.byteLength);
    const aligned = buf.byteLength & ~1;
    if (aligned <= 0) return;
    const copy = Buffer.from(buf.subarray(0, aligned));
    this.chunks.push(copy);
    this.totalBytes += copy.byteLength;
    while (this.totalBytes > MAX_ROLLING_MIC_CLIP_BYTES && this.chunks.length > 1) {
      const evicted = this.chunks.shift();
      if (evicted) this.totalBytes -= evicted.byteLength;
    }
  }

  sliceRecentSeconds(seconds: number): Buffer {
    if (this.totalBytes <= 0 || this.chunks.length === 0) {
      return Buffer.alloc(0);
    }
    const clampedSec = Math.max(1, Math.min(30, seconds));
    const wantedBytes = Math.min(
      this.totalBytes,
      (Math.round(clampedSec * GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ) * 2) & ~1,
    );
    const full =
      this.chunks.length === 1
        ? this.chunks[0]!
        : Buffer.concat(this.chunks, this.totalBytes);
    const startOffset = Math.max(0, full.byteLength - wantedBytes) & ~1;
    return full.subarray(startOffset);
  }
}

/**
 * Tracks recently persisted user/assistant voice transcript lines to avoid duplicate
 * timeline entries within a short deduplication window.
 */
export class LiveTranscriptDeduper {
  private lastUserText = '';
  private lastUserAt = 0;
  private lastAssistantText = '';
  private lastAssistantAt = 0;
  private readonly windowMs: number;

  constructor(windowMs = DEFAULT_TRANSCRIPT_DEDUPE_WINDOW_MS) {
    this.windowMs = windowMs;
  }

  shouldPersistUser(text: string, now = Date.now()): boolean {
    if (text === this.lastUserText && now - this.lastUserAt < this.windowMs) {
      return false;
    }
    this.lastUserText = text;
    this.lastUserAt = now;
    return true;
  }

  shouldPersistAssistant(text: string, now = Date.now()): boolean {
    if (text === this.lastAssistantText && now - this.lastAssistantAt < this.windowMs) {
      return false;
    }
    this.lastAssistantText = text;
    this.lastAssistantAt = now;
    return true;
  }

  reset(): void {
    this.lastUserText = '';
    this.lastUserAt = 0;
    this.lastAssistantText = '';
    this.lastAssistantAt = 0;
  }
}

/**
 * Extracts a safe, secret-redacted 48-character detail preview for live `tool.call` telemetry.
 */
export function formatLiveToolCallDetail(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const a = args as Record<string, unknown>;
  let rawDetail = '';
  if (typeof a.query === 'string' && a.query.trim()) {
    rawDetail = a.query.trim();
  } else if (Array.isArray(a.queries)) {
    const firstQ = a.queries.find(
      (q): q is string => typeof q === 'string' && q.trim().length > 0,
    );
    if (firstQ) rawDetail = firstQ.trim();
  }
  if (!rawDetail) {
    const rawUrl =
      typeof a.url === 'string' && a.url.trim()
        ? a.url.trim()
        : Array.isArray(a.urls)
          ? a.urls
              .find((u): u is string => typeof u === 'string' && u.trim().length > 0)
              ?.trim() ?? ''
          : '';
    if (rawUrl) {
      try {
        const parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
        rawDetail = parsed.hostname.replace(/^www\./, '');
      } catch {
        rawDetail = rawUrl;
      }
    } else if (typeof a.app === 'string' && a.app.trim()) {
      rawDetail = a.app.trim();
    } else if (typeof a.title === 'string' && a.title.trim()) {
      rawDetail = a.title.trim();
    } else if (typeof a.goal === 'string' && a.goal.trim()) {
      rawDetail = a.goal.trim();
    } else if (typeof a.instruction === 'string' && a.instruction.trim()) {
      rawDetail = a.instruction.trim();
    } else if (typeof a.text === 'string' && a.text.trim()) {
      rawDetail = a.text.trim();
    } else if (Array.isArray(a.keys) && a.keys.length > 0) {
      rawDetail = `keys:${a.keys.slice(0, 6).join(',')}${
        typeof a.repeat === 'number' && a.repeat > 1 ? `x${a.repeat}` : ''
      }`;
    } else if (typeof a.key === 'string' && a.key.trim()) {
      rawDetail = `key:${a.key.trim()}`;
    } else if (typeof a.action === 'string' && a.action.trim()) {
      rawDetail = `action:${a.action.trim()}`;
    }
  }
  return rawDetail
    ? redactSecretText(rawDetail).replace(/\s+/g, ' ').trim().slice(0, 48)
    : '';
}
