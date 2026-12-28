import './managed-stage.css';
import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  FileText,
  Keyboard,
  Mic,
  Paperclip,
  Plus,
  Settings,
  Square,
  X,
} from 'lucide-react';
import React, {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import type { ViewportObstacleBox } from '../components/spatial-browser-canvas';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { lazyWithReload } from '../lib/lazy-with-reload';
import { ChromeButton, InertLayer, Textarea, useLiveAnnouncer } from '../ui';
import {
  BOOTSTRAP_TRY_MISSIONS,
  DAWN_ABYSS_GREETING_BEAT_MS,
  DAWN_ABYSS_VOICE_FALLBACK_TIMEOUT_MS,
  DAWN_REVEAL_DURATION_MS,
  DOCKED_QUIET_PAUSE_MS,
  hasCompletedBootstrapFirstTurn,
  resolveBootstrapCapsuleSubmitAction,
  resolveBootstrapEscapeAction,
  shouldTriggerDawnReveal,
  type VoiceBootstrapPhase,
} from '../onboarding/voice-bootstrap-state';
import { ensureScenicWallpaperLoaded, getWallpaperState, nextRandomWallpaper } from '../wallpapers';
import {
  resolveSubtitleDisplayPalette,
  useLiveSubtitleStyle,
  useOrbDefaultInteraction,
  type LiveSubtitleStyle,
} from './live-subtitle-style';
import type {
  LiveVoiceRuntimeController,
  LiveVoiceRuntimeState,
} from './LiveVoiceRuntimeBridge';
import type { LiveVoiceDesktopSpawnedInfo } from './useLiveDuplexVoice';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import {
  DEFAULT_ORB_STYLE,
  perceivedLuma,
  resolveThemeAwareOrbStyle,
  type AgentOrbStyle,
} from './orb-style';
import {
  extractHi0UiCodeFromDeliverableText,
  upsertSpatialDeliverableFromTurnText,
  useSpatialDeliverables,
} from './spatial-deliverable-store';
import type {
  ManagedInputMode,
  ManagedMessage,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedSidecarStreamEntry,
  ManagedStreamingTurnState,
  ManagedToolTrace,
  ManagedTurnHeartbeat,
} from './types';
import {
  useManagedSessionSidecar,
  useManagedSessionStreaming,
  type ManagedPromptImageAttachment,
} from './useManagedAgent';
import {
  shouldOrbDockHandleDragTarget,
  useWorkspaceAttachments,
} from './workspace-attachments';
import {
  createVoiceLevelChannel,
  type LiveVoiceCaption,
  type LiveVoiceStageSource,
  type LiveVoiceStartOptions,
  type LiveVoiceStatus,
  type LiveVoiceTurnTranscript,
  type LiveVoiceVisualOutput,
  type PreferredLiveVoiceModel,
} from './live-voice-preferences';
import { resolveZeroOrbState, ZeroSpiritOrb, type ZeroOrbState } from './ZeroSpiritOrb';
import {
  disposePreUnlockedAudioContext,
  preUnlockAudioContext,
} from './live-audio-preunlock';
import { getRegisteredLiveVoiceRuntimeBridge } from './live-voice-bridge-registry';

const LazyLiveVoiceRuntimeBridge = lazyWithReload(() =>
  import('./LiveVoiceRuntimeBridge').then((m) => ({ default: m.LiveVoiceRuntimeBridge })),
);

const INITIAL_LIVE_VOICE_STATE: LiveVoiceRuntimeState = {
  active: false,
  status: 'idle',
  voiceLevelChannel: createVoiceLevelChannel(0),
  hasAssistantCaption: false,
  turnTranscript: null,
  error: null,
  errorCode: null,
  playbackBlocked: false,
  silentMode: false,
  recentToolCall: null,
  liveActivityPhase: 'idle',
  bootstrapSignal: {
    identitySavedAt: null,
    dawnAppliedAt: null,
    userInteractionCount: 0,
    assistantTurnCompletedCount: 0,
    micDeniedAt: null,
  },
};

type QueuedVoiceCommand =
  | { type: 'prepareBootstrapAudio'; opts?: { silent?: boolean } }
  | { type: 'prewarmMic'; opts?: { force?: boolean; ttlMs?: number } }
  | {
      type: 'start';
      overrideModel?: PreferredLiveVoiceModel;
      startOpts?: LiveVoiceStartOptions;
    }
  | { type: 'toggle' }
  | { type: 'launchBootstrapMission'; instruction: string; label?: string }
  | { type: 'completeBootstrap' }
  | { type: 'sendBootstrapProgress'; ready: boolean }
  | {
      type: 'sendBootstrapStageCue';
      cue: 'ready' | 'quiet_pause' | 'mission_running';
      mission?: string;
    };

export type SpiritOrbStage = 'orb' | 'capsule' | 'panel';

export type SpiritOrbEdge = 'left' | 'right' | 'top' | 'bottom';

export type SpiritOrbAnchor =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right';

export const SPIRIT_ORB_MAGNETIC_ANCHORS: readonly SpiritOrbAnchor[] = [
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
] as const;

export interface SpiritOrbRailPosition {
  edge: SpiritOrbEdge;
  /** Normalized [0..1] coordinate along the rail (x/vw for top/bottom, y/vh for left/right). */
  ratio: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export const DEFAULT_ORB_RAIL: SpiritOrbRailPosition = {
  edge: 'bottom',
  ratio: 0.5,
};

export const ORB_DIAMETER_PX = 62;
export const ORB_RADIUS_PX = ORB_DIAMETER_PX / 2;
export const ORB_EDGE_MARGIN_PX = 18;
/** Minimum vertical clearance from top of screen so maximized window `— □ ×` controls & browser tabs are NEVER covered. */
export const ORB_TOP_CLEARANCE_PX = 60;
export const ORB_CORNER_INSET_PX = 56;
export const ORB_TOP_RIGHT_CONTROLS_INSET_PX = 168;
export const ORB_TOP_LEFT_TRIGGER_INSET_PX = 76;
/** Top-center Dynamic Island exclusion half-width (`|x - vw/2| >= 220px` on top rail). */
export const ORB_TOP_ISLAND_EXCLUSION_HALF_PX = 220;
/** Cooldown after collapsing `capsule`/`panel` -> `orb` so stray click/pointer release cannot accidentally start Live Voice. */
export const ORB_COLLAPSE_VOICE_GUARD_MS = 400;

/**
 * Pure guard for `.hi0-spirit-orb-btn` `onClick`:
 * Mouse/touch pointer clicks are handled exclusively by `handleOrbPointerDown` + `handleOrbPointerUp`
 * (which verify `pointerdown` started on the orb and did not drag). Any stray mouse `click` (`detail > 0`)
 * arriving without a matching `pointerdown` (e.g., height-jump click-through when `capsule` collapses to `orb`)
 * is rejected. Only authentic keyboard activation (`detail === 0`) outside the collapse cooldown in a visible tab passes.
 */
export function shouldOrbClickToggleVoice(opts: {
  detail: number;
  handledByPointer: boolean;
  nowMs: number;
  guardUntilMs: number;
  documentHidden: boolean;
  liveVoiceActive: boolean;
  allowPointerClick?: boolean;
}): boolean {
  if (opts.handledByPointer) return false;
  if (opts.detail > 0 && !opts.allowPointerClick) return false;
  if (opts.nowMs < opts.guardUntilMs) return false;
  if (opts.documentHidden && !opts.liveVoiceActive) return false;
  return true;
}

/**
 * Decouples resting-orb default click preference (`orbDefaultInteraction === 'text'`)
 * from explicit Live Voice controls (explicit mic button and voice alert retry).
 */
export function resolveOrbPrimaryAction(opts: {
  effectiveLiveVoiceActive: boolean;
  isBootstrapActive: boolean;
  configured: boolean;
  orbDefaultInteraction: 'voice' | 'text';
}): 'capsule' | 'toggle-voice' {
  if (
    !opts.effectiveLiveVoiceActive &&
    !opts.isBootstrapActive &&
    opts.configured &&
    opts.orbDefaultInteraction === 'text'
  ) {
    return 'capsule';
  }
  return 'toggle-voice';
}

/**
 * Only capture remote (submitted-in-another-window) turns for ephemeral overhead display
 * when this window is actively visible and focused — never in idle background/side-pane tabs.
 */
export function shouldObserveRemoteTurnInWindow(opts: {
  visibilityState?: string;
  hasFocus?: boolean;
}): boolean {
  return opts.visibilityState === 'visible' && opts.hasFocus === true;
}

const RAIL_STORAGE_KEY = 'hi0.spiritOrb.rail';
const LEGACY_ANCHOR_STORAGE_KEY = 'hi0.spiritOrb.anchor';

function clampNum(val: number, min: number, max: number): number {
  if (max < min) return (min + max) / 2;
  return Math.max(min, Math.min(max, val));
}

function normalizeStageInput(raw: SpiritOrbStage | 'voice' | undefined): SpiritOrbStage {
  if (raw === 'capsule' || raw === 'panel') return 'capsule';
  return 'orb';
}

function getViewportSize(): ViewportSize {
  if (typeof window === 'undefined') {
    return { width: 1440, height: 900 };
  }
  return {
    width: Math.max(360, window.innerWidth || 1440),
    height: Math.max(320, window.innerHeight || 900),
  };
}

export function anchorToRailPosition(anchor: SpiritOrbAnchor): SpiritOrbRailPosition {
  switch (anchor) {
    case 'top-left':
      return { edge: 'left', ratio: 0 };
    case 'top-center':
      return { edge: 'top', ratio: 0.5 };
    case 'top-right':
      return { edge: 'right', ratio: 0 };
    case 'bottom-left':
      return { edge: 'bottom', ratio: 0 };
    case 'bottom-center':
      return { edge: 'bottom', ratio: 0.5 };
    case 'bottom-right':
      return { edge: 'bottom', ratio: 1 };
  }
}

export function resolveSafeRailPoint(
  rail: SpiritOrbRailPosition,
  viewport: ViewportSize,
  opts?: { topIslandVisible?: boolean },
): {
  x: number;
  y: number;
  safeRatio: number;
  panelSide: 'left' | 'right';
  verticalZone: 'top' | 'bottom';
  horizontalAlign: 'left' | 'center' | 'right';
  anchor: SpiritOrbAnchor;
  tooltipPlacement: 'top' | 'bottom' | 'left' | 'right';
} {
  const vw = Math.max(360, viewport.width);
  const vh = Math.max(320, viewport.height);
  const rawRatio = Number.isFinite(rail.ratio) ? clampNum(rail.ratio, 0, 1) : 0.5;
  const topIslandVisible = opts?.topIslandVisible ?? true;

  let x: number;
  let y: number;
  let safeRatio: number;

  if (rail.edge === 'left') {
    x = ORB_EDGE_MARGIN_PX + ORB_RADIUS_PX;
    const minY = ORB_TOP_CLEARANCE_PX + ORB_RADIUS_PX;
    const maxY = Math.max(minY, vh - ORB_EDGE_MARGIN_PX - ORB_RADIUS_PX);
    y = clampNum(rawRatio * vh, minY, maxY);
    safeRatio = clampNum(y / vh, 0, 1);
  } else if (rail.edge === 'right') {
    x = vw - ORB_EDGE_MARGIN_PX - ORB_RADIUS_PX;
    const minY = ORB_TOP_CLEARANCE_PX + ORB_RADIUS_PX;
    const maxY = Math.max(minY, vh - ORB_EDGE_MARGIN_PX - ORB_RADIUS_PX);
    y = clampNum(rawRatio * vh, minY, maxY);
    safeRatio = clampNum(y / vh, 0, 1);
  } else if (rail.edge === 'top') {
    y = ORB_TOP_CLEARANCE_PX + ORB_RADIUS_PX;
    const minX = Math.max(ORB_CORNER_INSET_PX, ORB_TOP_LEFT_TRIGGER_INSET_PX) + ORB_RADIUS_PX;
    const maxX = Math.max(
      minX,
      vw - Math.max(ORB_CORNER_INSET_PX, ORB_TOP_RIGHT_CONTROLS_INSET_PX) - ORB_RADIUS_PX,
    );
    x = clampNum(rawRatio * vw, minX, maxX);
    const centerX = vw / 2;

    if (topIslandVisible && Math.abs(x - centerX) < ORB_TOP_ISLAND_EXCLUSION_HALF_PX) {
      const leftCandidate = centerX - ORB_TOP_ISLAND_EXCLUSION_HALF_PX;
      const rightCandidate = centerX + ORB_TOP_ISLAND_EXCLUSION_HALF_PX;
      const leftValid = leftCandidate >= minX;
      const rightValid = rightCandidate <= maxX;

      if (leftValid && rightValid) {
        x = rawRatio * vw <= centerX ? leftCandidate : rightCandidate;
      } else if (leftValid) {
        x = leftCandidate;
      } else if (rightValid) {
        x = rightCandidate;
      }
    }
    safeRatio = clampNum(x / vw, 0, 1);
  } else {
    y = vh - ORB_EDGE_MARGIN_PX - ORB_RADIUS_PX;
    const minX = ORB_EDGE_MARGIN_PX + ORB_RADIUS_PX;
    const maxX = Math.max(minX, vw - ORB_EDGE_MARGIN_PX - ORB_RADIUS_PX);
    x = clampNum(rawRatio * vw, minX, maxX);
    safeRatio = clampNum(x / vw, 0, 1);
  }

  const verticalZone: 'top' | 'bottom' = y < vh * 0.5 ? 'top' : 'bottom';
  const horizontalAlign: 'left' | 'center' | 'right' =
    x < vw * 0.34 ? 'left' : x > vw * 0.66 ? 'right' : 'center';
  const panelSide: 'left' | 'right' = horizontalAlign === 'left' ? 'left' : 'right';
  const anchor: SpiritOrbAnchor =
    verticalZone === 'top'
      ? horizontalAlign === 'left'
        ? 'top-left'
        : horizontalAlign === 'right'
          ? 'top-right'
          : 'top-center'
      : horizontalAlign === 'left'
        ? 'bottom-left'
        : horizontalAlign === 'right'
          ? 'bottom-right'
          : 'bottom-center';

  const tooltipPlacement: 'top' | 'bottom' | 'left' | 'right' =
    verticalZone === 'top'
      ? horizontalAlign === 'left'
        ? 'right'
        : horizontalAlign === 'right'
          ? 'left'
          : 'bottom'
      : 'top';

  return {
    x,
    y,
    safeRatio,
    panelSide,
    verticalZone,
    horizontalAlign,
    anchor,
    tooltipPlacement,
  };
}

export interface MagneticAnchorTarget {
  anchor: SpiritOrbAnchor;
  rail: SpiritOrbRailPosition;
  x: number;
  y: number;
}

export function resolveMagneticAnchorPoints(
  viewport: ViewportSize,
  opts?: { topIslandVisible?: boolean },
): MagneticAnchorTarget[] {
  const topIslandVisible = opts?.topIslandVisible ?? false;
  return SPIRIT_ORB_MAGNETIC_ANCHORS.map((anchor) => {
    const rail = anchorToRailPosition(anchor);
    const pt = resolveSafeRailPoint(rail, viewport, { topIslandVisible });
    return {
      anchor,
      rail: { edge: rail.edge, ratio: Number(pt.safeRatio.toFixed(4)) },
      x: pt.x,
      y: pt.y,
    };
  });
}

export function resolveRailForMagneticAnchor(
  anchor: SpiritOrbAnchor,
  viewport: ViewportSize,
  opts?: { topIslandVisible?: boolean },
): MagneticAnchorTarget {
  const targets = resolveMagneticAnchorPoints(viewport, opts);
  return (
    targets.find((t) => t.anchor === anchor) ??
    targets.find((t) => t.anchor === 'bottom-center') ??
    targets[0]!
  );
}

export function snapPointToMagneticAnchor(
  clientX: number,
  clientY: number,
  viewport: ViewportSize,
  opts?: { topIslandVisible?: boolean },
): MagneticAnchorTarget {
  const targets = resolveMagneticAnchorPoints(viewport, opts);
  let best = targets.find((t) => t.anchor === 'bottom-center') ?? targets[0]!;
  let bestDist = Infinity;
  for (const target of targets) {
    const dist = Math.hypot(clientX - target.x, clientY - target.y);
    if (dist < bestDist) {
      bestDist = dist;
      best = target;
    }
  }
  return best;
}

export function snapPointToSafeEdgeRail(
  clientX: number,
  clientY: number,
  viewport: ViewportSize,
): SpiritOrbRailPosition {
  const vw = Math.max(360, viewport.width);
  const vh = Math.max(320, viewport.height);
  const ratioX = clampNum(clientX / vw, 0, 1);
  const ratioY = clampNum(clientY / vh, 0, 1);

  const candidates: SpiritOrbRailPosition[] = [
    { edge: 'bottom', ratio: ratioX },
    { edge: 'left', ratio: ratioY },
    { edge: 'right', ratio: ratioY },
    { edge: 'top', ratio: ratioX },
  ];

  let best: SpiritOrbRailPosition = DEFAULT_ORB_RAIL;
  let bestDist = Infinity;

  for (const cand of candidates) {
    const pt = resolveSafeRailPoint(cand, viewport);
    const dist = Math.hypot(clientX - pt.x, clientY - pt.y);
    if (dist < bestDist) {
      bestDist = dist;
      best = { edge: cand.edge, ratio: Number(pt.safeRatio.toFixed(4)) };
    }
  }

  return best;
}

export function inferRunningInputMode(text: string): 'ask' | 'steer' {
  const clean = text.trim();
  if (!clean) return 'ask';
  if (
    /[?？]$/.test(clean) ||
    /^(?:what|how|where|why|which|who|status|progress|is\s+it|are\s+you|did\s+it|can\s+you\s+tell|做到哪|什么情况|进度|现在在|多少|为什么|怎么|完成了吗|还在)/i.test(
      clean,
    )
  ) {
    return 'ask';
  }
  return 'steer';
}

export const LONG_PASTE_CHAR_THRESHOLD = 240;
export const LONG_PASTE_LINE_THRESHOLD = 4;

/**
 * Collapses multi-paragraph or long plain-text pastes into a compact removable chip inside
 * the single-row `Ask Hi0...` capsule so users can type a concise instruction alongside
 * large pasted passages, then let the whole prompt evaporate cleanly upon Enter.
 */
export function shouldCollapsePastedTextToChip(rawText: string): boolean {
  const normalized = rawText.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return false;
  if (normalized.length >= LONG_PASTE_CHAR_THRESHOLD) return true;
  return normalized.split('\n').length >= LONG_PASTE_LINE_THRESHOLD;
}

export type ManagedActivityMessageKey =
  | 'managed.stage.thinking'
  | 'managed.activity.craftingUi'
  | 'managed.activity.searching'
  | 'managed.activity.browsing'
  | 'managed.activity.runningCommand'
  | 'managed.activity.workingFiles'
  | 'managed.activity.checkingTime'
  | 'managed.activity.updatingWorkspace'
  | 'managed.activity.checkingMemory'
  | 'managed.activity.working';

/**
 * Translates internal agent/runtime tool names (e.g. `quick_web_search`, `synthesize_intelligent_ui`)
 * into calm human-readable activity phrases so users never see raw snake_case identifiers.
 */
export function formatManagedActivityLabel(
  toolName: string | null | undefined,
  t: (key: ManagedActivityMessageKey) => string,
): string {
  const clean = (toolName ?? '').trim().toLowerCase();
  if (!clean) return t('managed.stage.thinking');
  if (/(?:synthesize_intelligent_ui|intelligent_ui|deliverable|artifact)/.test(clean)) {
    return t('managed.activity.craftingUi');
  }
  if (/(?:web_search|quick_web_search|search_web|google_search|^search$)/.test(clean)) {
    return t('managed.activity.searching');
  }
  if (/(?:open_url|browser|web_fetch|fetch_url|navigate|cdp|page)/.test(clean)) {
    return t('managed.activity.browsing');
  }
  if (/(?:shell|bash|terminal|exec|command|process|code)/.test(clean)) {
    return t('managed.activity.runningCommand');
  }
  if (/(?:workspace_files|read_file|write_file|edit_file|list_dir|glob|grep|file|output)/.test(clean)) {
    return t('managed.activity.workingFiles');
  }
  if (/(?:current_time|clock|date)/.test(clean)) {
    return t('managed.activity.checkingTime');
  }
  if (/(?:configure_system|desktop|wallpaper|widget|stage_control|subtitle|voice)/.test(clean)) {
    return t('managed.activity.updatingWorkspace');
  }
  if (/(?:memory|profile|recall)/.test(clean)) {
    return t('managed.activity.checkingMemory');
  }
  return t('managed.activity.working');
}

const TEXT_RECEIPT_MAX_CHARS = 180;

function formatSubtitleReceiptText(raw: string): { text: string; truncated: boolean } {
  const stripped = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/(^|[\s([{"'「（])_([^_\n]+?)_(?=$|[\s.,!?;:)\]}"'」）])/g, '$1$2')
    .replace(/[*~`]+/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return { text: '', truncated: false };
  if (stripped.length <= TEXT_RECEIPT_MAX_CHARS) {
    return { text: stripped, truncated: false };
  }
  const slice = stripped.slice(0, TEXT_RECEIPT_MAX_CHARS);
  const sentenceEnd = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
  );
  if (sentenceEnd >= Math.floor(TEXT_RECEIPT_MAX_CHARS * 0.45)) {
    return { text: slice.slice(0, sentenceEnd + 1).trim(), truncated: true };
  }
  return { text: `${slice.trimEnd()}…`, truncated: true };
}

export function formatCompactElapsedClock(elapsedSeconds: number): string {
  const safe = Math.max(0, Math.floor(elapsedSeconds));
  const mins = Math.floor(safe / 60);
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function readPersistedRail(): SpiritOrbRailPosition {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_ORB_RAIL };
    const storedAnchor = localStorage.getItem(LEGACY_ANCHOR_STORAGE_KEY);
    if (
      storedAnchor &&
      (SPIRIT_ORB_MAGNETIC_ANCHORS as readonly string[]).includes(storedAnchor)
    ) {
      return anchorToRailPosition(storedAnchor as SpiritOrbAnchor);
    }
    const raw = localStorage.getItem(RAIL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SpiritOrbRailPosition> | null;
      if (
        parsed &&
        (parsed.edge === 'left' ||
          parsed.edge === 'right' ||
          parsed.edge === 'top' ||
          parsed.edge === 'bottom') &&
        typeof parsed.ratio === 'number' &&
        Number.isFinite(parsed.ratio)
      ) {
        const vp = getViewportSize();
        const pt = resolveSafeRailPoint(
          { edge: parsed.edge, ratio: clampNum(parsed.ratio, 0, 1) },
          vp,
          { topIslandVisible: false },
        );
        return snapPointToMagneticAnchor(pt.x, pt.y, vp, { topIslandVisible: false }).rail;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return { ...DEFAULT_ORB_RAIL };
}

function writePersistedRail(rail: SpiritOrbRailPosition, anchor?: SpiritOrbAnchor): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RAIL_STORAGE_KEY, JSON.stringify(rail));
      if (anchor) {
        localStorage.setItem(LEGACY_ANCHOR_STORAGE_KEY, anchor);
      }
    }
  } catch {
    // Ignore storage errors
  }
}

const EMPTY_SPIRIT_MESSAGES: readonly ManagedMessage[] = [];

export interface SpiritOrbDockHandle {
  /** Pre-unlocks WebAudio & starts 12s mic prewarm synchronously inside a click gesture before async key verification. */
  prepareBootstrapAudio: (opts?: { silent?: boolean }) => void;
  /** Cancels any pre-unlocked audio/mic prewarm if async key verification fails. */
  cancelBootstrapAudioPrep: () => void;
  /** Synchronously unlocks audio, prewarms mic (unless silent), and starts bootstrap live voice in the single SpiritOrbDock. */
  startBootstrapVoice: (opts?: { silent?: boolean; skipLiveVoice?: boolean }) => void;
  /** Deterministically launches a try-me mission via the Live WS server (dispatches worker FIRST, then notifies voice). */
  launchBootstrapMission: (instruction: string, label?: string) => boolean;
  /** Marks first-boot awakening complete on the active Live Voice hook & WS so reconnects never re-enter bootstrap. */
  completeBootstrap: () => void;
  /** Stops active bootstrap voice and clears bootstrap mode when returning to Hi0Onboarding for recovery. */
  stopBootstrapVoice: () => void;
}

export interface SpiritOrbDockProps {
  visible: boolean;
  /** Elevates the Spirit Orb above centered modal overlays (Settings, Launcher, QuickLook) so it stays interactive as itself. */
  aboveOverlay?: boolean;
  /** Decorative hero position on First-Boot Act 1 so the single WebGL Spirit Orb rests above the greeting and awakens in-place. */
  onboardingHeroSlot?: { centerX: number; centerY: number } | null;
  /** Disconnect active live voice only when the host/shell itself is offline or blocked (NOT when browsing Outputs/Settings/QuickLook). */
  suspendVoice?: boolean;
  configured: boolean;
  /** Single-orb first-boot voice awakening phase managed by App.tsx. */
  bootstrapPhase?: VoiceBootstrapPhase;
  /** Whether the underlying isolated VM/container runtime is ready for desktop dawn reveal. */
  bootstrapRuntimeReady?: boolean;
  /** Real bootstrap progress percentage (0-100) shown on the 1px SVG ring if runtime isn't ready after turn 1. */
  bootstrapRuntimePercent?: number;
  /** Called when the single SpiritOrbDock transitions bootstrap phases (e.g. abyss -> revealing -> docked_missions). */
  onBootstrapPhaseChange?: (phase: VoiceBootstrapPhase) => void;
  /** Called when bootstrap finishes or is dismissed (persists completion & strips ?onboarding=1 while keeping live voice alive). */
  onCompleteVoiceBootstrap?: () => void;
  /** Called when Escape is pressed during `abyss` before the runtime is ready, returning to Hi0Onboarding without marking setup done. */
  onAbortVoiceBootstrapToOnboarding?: () => void;
  /** Called when a user clicks one of the 3 docked try-me mission capsules. */
  onLaunchBootstrapMission?: (prompt: string, label: string) => void;
  /** Imperative handle ref allowing Hi0Onboarding to start voice synchronously in its click handler. */
  dockHandleRef?: React.RefObject<SpiritOrbDockHandle | null>;
  /** Whether a top banner (Needs You / Handoff / External MCP Dynamic Island) is currently occupying top-center. */
  topBannerVisible?: boolean;
  /** True while the Top Workspace Strip execution popover / Mission Control overview is expanded (fades out subtitles to prevent overlap). */
  subtitleSuppressed?: boolean;
  /** Wallpaper luminance tone for frameless empty-desktop subtitle legibility. */
  wallpaperTone?: 'light' | 'dark';
  /** True when open windows, browser tabs, or panels sit behind the subtitle area. */
  backdropOccluded?: boolean;
  /** Unique key for the currently open Artifact Workbench (`<id>:<previewUrl>`) so new Artifacts fold an empty capsule cleanly. */
  artifactStageKey?: string | null;
  /** When true, suppresses the overhead thinking pill because the full Task Window is open on canvas. */
  suppressOverheadThinkingPill?: boolean;
  /** When provided, converges text interaction strictly to the Right IM Venue instead of morphing the Voice Orb into a duplicate bottom text capsule or showing top text-mode subtitles. */
  onOpenTextVenue?: (prefillDraft?: string) => void;
  /** True while the Right IM Venue panel is open (shifts voice subtitles cleanly clear of the panel). */
  companionOpen?: boolean;
  /** Screen edge where the Right IM Venue panel is docked (`'right'` by default). */
  companionSide?: 'left' | 'right';
  orbStyle?: AgentOrbStyle | null;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  /** Persistent `main` session ID for Live Voice anchoring so switching Task Desktops never splits voice/text memory. */
  voiceSessionId?: string | null;
  streaming?: ManagedStreamingTurnState | null;
  lastError: string | null;
  liveActivityTail?: readonly string[];
  heartbeat?: ManagedTurnHeartbeat | null;
  sidecarStream?: ManagedSidecarStreamEntry | readonly ManagedSidecarStreamEntry[] | null;
  pendingDecisionsCount?: number;
  liveVoiceActive?: boolean;
  voiceLevel?: number;
  liveVoiceStatus?: LiveVoiceStatus;
  liveCaption?: LiveVoiceCaption | null;
  liveUserCaption?: LiveVoiceCaption | null;
  liveAssistantCaption?: LiveVoiceCaption | null;
  liveVoiceError?: string | null;
  liveAudioPlaybackBlocked?: boolean;
  onResumeBlockedAudio?: () => Promise<boolean> | void;
  liveVoiceModel?: PreferredLiveVoiceModel;
  liveTurnTranscript?: LiveVoiceTurnTranscript | null;
  liveVisualOutput?: LiveVoiceVisualOutput | null;
  liveStageSources?: readonly LiveVoiceStageSource[];
  subtitleStyle?: LiveSubtitleStyle;
  useSubtitlePortal?: boolean;
  onToggleLiveVoice?: () => void;
  onLiveVoiceActiveChange?: (active: boolean) => void;
  onLiveVoiceTurnTranscriptChange?: (transcript: LiveVoiceTurnTranscript | null) => void;
  onLiveDesktopSpawned?: (info: LiveVoiceDesktopSpawnedInfo) => void;
  onToggleLiveVoiceModel?: () => void;
  onClearLiveOutput?: () => void;
  onObstacleRectChange?: (rect: ViewportObstacleBox | null) => void;
  initialStage?: SpiritOrbStage | 'voice';
  requestedStage?: { stage: SpiritOrbStage | 'voice'; seq: number; prefillDraft?: string } | null;
  /** Monotonically incremented sequence number to trigger starting a Gemini Live voice session (e.g. from onboarding). */
  autoStartVoiceSeq?: number;
  onStageChange?: (stage: SpiritOrbStage) => void;
  onDismissSidecar?: (queryId?: string) => void;
  onSendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    opts?: {
      sessionId?: string | null;
      forceNewSession?: boolean;
      images?: readonly ManagedPromptImageAttachment[];
    },
  ) => Promise<unknown> | void;
  onCancel: () => Promise<unknown> | void;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
  ) => Promise<unknown> | void;
  onCreateNewSession: () => Promise<unknown> | void;
  onOpenFullActivitySession: (sessionId: string) => void;
  onOpenAgentSettings: () => void;
  onOpenSystemSettings?: () => void;
}

export function SpiritOrbDock({
  visible,
  aboveOverlay = false,
  onboardingHeroSlot = null,
  suspendVoice = false,
  configured,
  bootstrapPhase = 'inactive',
  bootstrapRuntimeReady = true,
  bootstrapRuntimePercent = 100,
  onBootstrapPhaseChange,
  onCompleteVoiceBootstrap,
  onAbortVoiceBootstrapToOnboarding,
  onLaunchBootstrapMission,
  dockHandleRef,
  topBannerVisible = false,
  subtitleSuppressed = false,
  wallpaperTone,
  backdropOccluded = false,
  artifactStageKey = null,
  suppressOverheadThinkingPill = false,
  onOpenTextVenue,
  companionOpen = false,
  companionSide = 'right',
  orbStyle,
  session,
  voiceSessionId,
  streaming: streamingProp,
  lastError,
  heartbeat,
  sidecarStream: sidecarStreamProp,
  pendingDecisionsCount = 0,
  liveVoiceActive: controlledLiveVoiceActive,
  voiceLevel: controlledVoiceLevel,
  liveVoiceStatus: controlledLiveVoiceStatus,
  liveCaption: controlledLiveCaption,
  liveUserCaption: controlledLiveUserCaption,
  liveAssistantCaption: controlledLiveAssistantCaption,
  liveVoiceError: controlledLiveVoiceError,
  liveAudioPlaybackBlocked: controlledLiveAudioPlaybackBlocked,
  onResumeBlockedAudio,
  subtitleStyle: controlledSubtitleStyle,
  useSubtitlePortal = true,
  onToggleLiveVoice,
  onLiveVoiceActiveChange,
  onLiveVoiceTurnTranscriptChange,
  onLiveDesktopSpawned,
  onObstacleRectChange,
  initialStage = 'orb',
  requestedStage,
  autoStartVoiceSeq = 0,
  onStageChange,
  onDismissSidecar,
  onSendPrompt,
  onCancel,
  onAnswerQuestion,
  onCreateNewSession: _onCreateNewSession,
  onOpenFullActivitySession,
  onOpenAgentSettings,
  onOpenSystemSettings: _onOpenSystemSettings,
}: SpiritOrbDockProps) {
  const { t, locale, formatNumber } = useI18n();
  const dormantTipId = useId();
  const reducedMotion = useReducedMotion();
  const storeStreaming = useManagedSessionStreaming(
    streamingProp === undefined ? (session?.id ?? null) : null,
  );
  const streaming = streamingProp !== undefined ? streamingProp : storeStreaming;
  const storeSidecar = useManagedSessionSidecar(
    sidecarStreamProp === undefined ? (session?.id ?? null) : null,
  );
  const sidecarStream = sidecarStreamProp !== undefined ? sidecarStreamProp : storeSidecar;
  const spatialDeliverables = useSpatialDeliverables();
  const orbDefaultInteraction = useOrbDefaultInteraction();
  const isBootstrapActive = bootstrapPhase !== 'inactive';
  const isOnboardingHero = Boolean(onboardingHeroSlot && !isBootstrapActive);
  const effectiveBackdropOccluded = backdropOccluded || spatialDeliverables.length > 0;

  const [stage, setStageState] = useState<SpiritOrbStage>(() =>
    normalizeStageInput(initialStage),
  );
  const setStage = useCallback(
    (next: SpiritOrbStage | ((prev: SpiritOrbStage) => SpiritOrbStage)) => {
      setStageState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (resolved !== prev) {
          if (resolved === 'orb' && (prev === 'capsule' || prev === 'panel')) {
            orbVoiceGuardUntilRef.current = Date.now() + ORB_COLLAPSE_VOICE_GUARD_MS;
          }
          onStageChange?.(resolved);
        }
        return resolved;
      });
    },
    [onStageChange],
  );

  const [rail, setRail] = useState<SpiritOrbRailPosition>(() => readPersistedRail());
  const [viewport, setViewport] = useState<ViewportSize>(() => getViewportSize());
  const [orbHovered, setOrbHovered] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const [draft, setDraft] = useState('');
  const [dismissedSidecarId, setDismissedSidecarId] = useState<string | null>(null);
  const {
    pendingImages,
    pendingFiles,
    hasUploadingFiles,
    hasFailedAttachments,
    failedAttachmentNames,
    ingestFiles: ingestWorkspaceFiles,
    retryImage,
    retryFile,
    removeImage,
    removeFile,
    clearAttachments,
  } = useWorkspaceAttachments();
  const [pendingSnippets, setPendingSnippets] = useState<
    Array<{ id: string; text: string; charCount: number; preview: string }>
  >([]);
  const [thinkingClockMs, setThinkingClockMs] = useState<number>(() => Date.now());
  const [fileDropActive, setFileDropActive] = useState(false);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number } | null>(null);
  const [sentBubble, setSentBubble] = useState<{
    id: string;
    text: string;
    attachmentCount: number;
    delivered: boolean;
  } | null>(null);
  const [dismissedReplyKey, setDismissedReplyKey] = useState<string | null>(null);
  const [replyHovered, setReplyHovered] = useState(false);
  const [docVisible, setDocVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  );
  const [pendingLocalSubmit, setPendingLocalSubmit] = useState<{
    baselineMsgId: string;
    submittedAt: number;
    sessionId: string | null;
  } | null>(null);
  const [trackedTurnBySession, setTrackedTurnBySession] = useState<
    Record<string, { baselineMsgId: string; origin: 'local' | 'remote'; startedAt: number }>
  >({});

  const rootRef = useRef<HTMLDivElement>(null);
  const capsuleInputRef = useRef<HTMLTextAreaElement>(null);
  const pendingCapsuleFocusRef = useRef(false);
  const focusCapsuleInput = useCallback((moveCaretToEnd = false) => {
    const el = capsuleInputRef.current;
    if (!el || !el.isConnected) return false;
    el.focus({ preventScroll: true });
    if (moveCaretToEnd) {
      const len = el.value.length;
      try {
        el.setSelectionRange(len, len);
      } catch {
        // Ignore selection errors on unsupported elements
      }
    }
    return typeof document !== 'undefined' && document.activeElement === el;
  }, []);
  const attachCapsuleInputRef = useCallback(
    (node: HTMLTextAreaElement | null) => {
      capsuleInputRef.current = node;
      if (node && pendingCapsuleFocusRef.current) {
        pendingCapsuleFocusRef.current = false;
        const focused = focusCapsuleInput(true);
        if (!focused && typeof window !== 'undefined') {
          window.requestAnimationFrame(() => {
            focusCapsuleInput(true);
          });
        }
      }
    },
    [focusCapsuleInput],
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [abyssComposerOpen, setAbyssComposerOpen] = useState(false);
  const sentBubbleDeliveredTimerRef = useRef<number | null>(null);
  const sentBubbleClearTimerRef = useRef<number | null>(null);
  const replyAutoFadeTimerRef = useRef<number | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originCenterX: number;
    originCenterY: number;
    moved: boolean;
  } | null>(null);
  const handledOrbClickByPointerRef = useRef(false);
  const orbVoiceGuardUntilRef = useRef<number>(0);
  const lastRequestedSeqRef = useRef<number | null>(null);
  const lastCompositionEndAtRef = useRef<number | null>(null);
  const suppressNextLineBreakUntilRef = useRef<number>(0);
  const deliveredHi0UiMsgIdsRef = useRef<Set<string>>(new Set());

  const handleCompositionEnd = useCallback((ev: React.CompositionEvent) => {
    lastCompositionEndAtRef.current = ev.nativeEvent.timeStamp;
  }, []);

  const isImeConfirmKeyDown = useCallback((ev: React.KeyboardEvent): boolean => {
    if (ev.nativeEvent.isComposing || ev.nativeEvent.keyCode === 229) {
      return true;
    }
    const lastEnd = lastCompositionEndAtRef.current;
    return lastEnd !== null && Math.abs(ev.nativeEvent.timeStamp - lastEnd) < 50;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewport(getViewportSize());
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const syncVisibility = () => setDocVisible(document.visibilityState === 'visible');
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => document.removeEventListener('visibilitychange', syncVisibility);
  }, []);

  useEffect(() => {
    if (!requestedStage || requestedStage.seq === lastRequestedSeqRef.current) return;
    lastRequestedSeqRef.current = requestedStage.seq;
    const nextStage = normalizeStageInput(requestedStage.stage);
    if (nextStage === 'capsule' && onOpenTextVenue && bootstrapPhase === 'inactive') {
      onOpenTextVenue(requestedStage.prefillDraft);
      return;
    }
    setStage(nextStage);
    if (requestedStage.prefillDraft !== undefined) {
      setDraft(requestedStage.prefillDraft);
    }
    if (typeof window !== 'undefined' && nextStage === 'capsule') {
      pendingCapsuleFocusRef.current = true;
      if (capsuleInputRef.current) {
        window.requestAnimationFrame(() => {
          if (focusCapsuleInput(true)) {
            pendingCapsuleFocusRef.current = false;
          }
        });
      }
    }
  }, [bootstrapPhase, focusCapsuleInput, onOpenTextVenue, requestedStage, setStage]);

  const [docTheme, setDocTheme] = useState<'light' | 'dark'>(() =>
    typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-theme') === 'dark'
      ? 'dark'
      : 'light',
  );

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const sync = () =>
      setDocTheme(
        document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
      );
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => obs.disconnect();
  }, []);

  const resolvedOrbStyle = useMemo(
    () => resolveThemeAwareOrbStyle(orbStyle ?? DEFAULT_ORB_STYLE, docTheme),
    [docTheme, orbStyle],
  );
  const isLightOrb = perceivedLuma(resolvedOrbStyle.bodyColor) > 0.55;

  const [voiceRuntimeMounted, setVoiceRuntimeMounted] = useState(
    () =>
      Boolean(controlledLiveVoiceActive || autoStartVoiceSeq > 0 || bootstrapPhase !== 'inactive'),
  );
  const [VoiceRuntimeBridge] = useState(
    () => getRegisteredLiveVoiceRuntimeBridge() ?? LazyLiveVoiceRuntimeBridge,
  );
  const [liveVoiceState, setLiveVoiceState] = useState<LiveVoiceRuntimeState>(
    INITIAL_LIVE_VOICE_STATE,
  );
  const voiceControllerRef = useRef<LiveVoiceRuntimeController | null>(null);
  const preUnlockedAudioCtxRef = useRef<AudioContext | null>(null);
  const pendingVoiceCommandsRef = useRef<QueuedVoiceCommand[]>([]);

  useEffect(() => {
    return () => {
      disposePreUnlockedAudioContext(preUnlockedAudioCtxRef);
    };
  }, []);

  useEffect(() => {
    if (controlledLiveVoiceActive || autoStartVoiceSeq > 0 || bootstrapPhase !== 'inactive') {
      setVoiceRuntimeMounted(true);
    }
  }, [autoStartVoiceSeq, bootstrapPhase, controlledLiveVoiceActive]);

  const handleVoiceBridgeReady = useCallback((controller: LiveVoiceRuntimeController) => {
    const queued = pendingVoiceCommandsRef.current.splice(0);
    for (const cmd of queued) {
      switch (cmd.type) {
        case 'prepareBootstrapAudio':
          controller.prepareBootstrapAudio(cmd.opts);
          break;
        case 'prewarmMic':
          controller.prewarmMic(cmd.opts);
          break;
        case 'start':
          void controller.start(cmd.overrideModel, cmd.startOpts);
          break;
        case 'toggle':
          controller.toggle();
          break;
        case 'launchBootstrapMission':
          controller.launchBootstrapMission(cmd.instruction, cmd.label);
          break;
        case 'completeBootstrap':
          controller.completeBootstrap();
          break;
        case 'sendBootstrapProgress':
          controller.sendBootstrapProgress(cmd.ready);
          break;
        case 'sendBootstrapStageCue':
          controller.sendBootstrapStageCue(cmd.cue, cmd.mission);
          break;
      }
    }
  }, []);

  const livePrepareBootstrapAudio = useCallback((opts?: { silent?: boolean }) => {
    const controller = voiceControllerRef.current;
    if (controller) {
      controller.prepareBootstrapAudio(opts);
      return;
    }
    if (opts?.silent) {
      disposePreUnlockedAudioContext(preUnlockedAudioCtxRef);
    } else {
      preUnlockAudioContext(preUnlockedAudioCtxRef);
    }
    pendingVoiceCommandsRef.current.push({ type: 'prepareBootstrapAudio', opts });
    setVoiceRuntimeMounted(true);
  }, []);

  const liveCancelBootstrapAudioPrep = useCallback(() => {
    pendingVoiceCommandsRef.current = pendingVoiceCommandsRef.current.filter(
      (cmd) => cmd.type !== 'prepareBootstrapAudio',
    );
    const controller = voiceControllerRef.current;
    if (controller) {
      controller.cancelBootstrapAudioPrep();
    } else {
      disposePreUnlockedAudioContext(preUnlockedAudioCtxRef);
    }
  }, []);

  const livePrewarmMic = useCallback((opts?: { force?: boolean; ttlMs?: number }) => {
    const controller = voiceControllerRef.current;
    if (controller) {
      controller.prewarmMic(opts);
      return;
    }
    pendingVoiceCommandsRef.current.push({ type: 'prewarmMic', opts });
    setVoiceRuntimeMounted(true);
  }, []);

  const liveCancelPrewarmMic = useCallback(() => {
    pendingVoiceCommandsRef.current = pendingVoiceCommandsRef.current.filter(
      (cmd) => cmd.type !== 'prewarmMic',
    );
    voiceControllerRef.current?.cancelPrewarmMic();
  }, []);

  const liveStartVoice = useCallback(
    async (overrideModel?: PreferredLiveVoiceModel, startOpts?: LiveVoiceStartOptions) => {
      const controller = voiceControllerRef.current;
      if (controller) {
        await controller.start(overrideModel, startOpts);
        return;
      }
      if (startOpts?.silent) {
        disposePreUnlockedAudioContext(preUnlockedAudioCtxRef);
      } else {
        preUnlockAudioContext(preUnlockedAudioCtxRef);
      }
      pendingVoiceCommandsRef.current.push({ type: 'start', overrideModel, startOpts });
      setVoiceRuntimeMounted(true);
    },
    [],
  );

  const liveStopVoice = useCallback(() => {
    pendingVoiceCommandsRef.current = pendingVoiceCommandsRef.current.filter(
      (cmd) =>
        cmd.type !== 'start' &&
        cmd.type !== 'toggle' &&
        cmd.type !== 'prewarmMic' &&
        cmd.type !== 'prepareBootstrapAudio',
    );
    disposePreUnlockedAudioContext(preUnlockedAudioCtxRef);
    voiceControllerRef.current?.stop();
  }, []);

  const liveToggleVoice = useCallback(() => {
    const controller = voiceControllerRef.current;
    if (controller) {
      controller.toggle();
      return;
    }
    preUnlockAudioContext(preUnlockedAudioCtxRef);
    pendingVoiceCommandsRef.current.push({ type: 'toggle' });
    setVoiceRuntimeMounted(true);
  }, []);

  const liveResumeBlockedAudio = useCallback(async () => {
    const controller = voiceControllerRef.current;
    if (!controller) return false;
    return controller.resumeBlockedAudio();
  }, []);

  const liveSendTextTurn = useCallback(
    (text: string, opts?: { muteReplyAudio?: boolean }) => {
      const controller = voiceControllerRef.current;
      if (!controller) return false;
      return controller.sendTextTurn(text, opts);
    },
    [],
  );

  const liveLaunchBootstrapMission = useCallback((instruction: string, label?: string) => {
    if (!instruction.trim()) return false;
    const controller = voiceControllerRef.current;
    if (controller) {
      return controller.launchBootstrapMission(instruction, label);
    }
    pendingVoiceCommandsRef.current.push({ type: 'launchBootstrapMission', instruction, label });
    setVoiceRuntimeMounted(true);
    return true;
  }, []);

  const liveCompleteBootstrap = useCallback(() => {
    const controller = voiceControllerRef.current;
    if (controller) {
      controller.completeBootstrap();
      return;
    }
    if (voiceRuntimeMounted) {
      pendingVoiceCommandsRef.current.push({ type: 'completeBootstrap' });
    }
  }, [voiceRuntimeMounted]);

  const liveSendBootstrapProgress = useCallback((ready: boolean) => {
    const controller = voiceControllerRef.current;
    if (controller) {
      return controller.sendBootstrapProgress(ready);
    }
    if (voiceRuntimeMounted) {
      pendingVoiceCommandsRef.current.push({ type: 'sendBootstrapProgress', ready });
    }
    return false;
  }, [voiceRuntimeMounted]);

  const liveSendBootstrapStageCue = useCallback(
    (cue: 'ready' | 'quiet_pause' | 'mission_running', mission?: string) => {
      const controller = voiceControllerRef.current;
      if (controller) {
        return controller.sendBootstrapStageCue(cue, mission);
      }
      if (voiceRuntimeMounted) {
        pendingVoiceCommandsRef.current.push({ type: 'sendBootstrapStageCue', cue, mission });
      }
      return false;
    },
    [voiceRuntimeMounted],
  );

  const liveVoice = useMemo(
    () => ({
      ...liveVoiceState,
      prepareBootstrapAudio: livePrepareBootstrapAudio,
      cancelBootstrapAudioPrep: liveCancelBootstrapAudioPrep,
      prewarmMic: livePrewarmMic,
      cancelPrewarmMic: liveCancelPrewarmMic,
      start: liveStartVoice,
      stop: liveStopVoice,
      toggle: liveToggleVoice,
      resumeBlockedAudio: liveResumeBlockedAudio,
      sendTextTurn: liveSendTextTurn,
      launchBootstrapMission: liveLaunchBootstrapMission,
      completeBootstrap: liveCompleteBootstrap,
      sendBootstrapProgress: liveSendBootstrapProgress,
      sendBootstrapStageCue: liveSendBootstrapStageCue,
    }),
    [
      liveVoiceState,
      livePrepareBootstrapAudio,
      liveCancelBootstrapAudioPrep,
      livePrewarmMic,
      liveCancelPrewarmMic,
      liveStartVoice,
      liveStopVoice,
      liveToggleVoice,
      liveResumeBlockedAudio,
      liveSendTextTurn,
      liveLaunchBootstrapMission,
      liveCompleteBootstrap,
      liveSendBootstrapProgress,
      liveSendBootstrapStageCue,
    ],
  );

  const storedSubtitleStyle = useLiveSubtitleStyle();
  const effectiveSubtitleStyle = controlledSubtitleStyle ?? storedSubtitleStyle;
  const isAbyssOrRevealing = bootstrapPhase === 'abyss' || bootstrapPhase === 'revealing';
  const bootstrapSubtitleStyle = useMemo<LiveSubtitleStyle>(
    () =>
      isAbyssOrRevealing
        ? { ...effectiveSubtitleStyle, visible: true, placement: 'top' }
        : effectiveSubtitleStyle,
    [effectiveSubtitleStyle, isAbyssOrRevealing],
  );

  // First-boot single-orb voice awakening progression state (zero blind 4.2s timers)
  const [bootstrapFirstTurnDone, setBootstrapFirstTurnDone] = useState(false);
  const [bootstrapGreetingBeatElapsed, setBootstrapGreetingBeatElapsed] = useState(false);
  const [bootstrapSkipLiveVoice, setBootstrapSkipLiveVoice] = useState(false);
  const [bootstrapVoiceFallbackReady, setBootstrapVoiceFallbackReady] = useState(false);
  const bootstrapHasSpokenRef = useRef(false);
  const bootstrapDawnTriggeredRef = useRef(false);
  const bootstrapQuietPauseSentRef = useRef(false);
  const lastSentBootstrapReadyRef = useRef<boolean | null>(null);

  useImperativeHandle(
    dockHandleRef,
    () => ({
      prepareBootstrapAudio: (opts?: { silent?: boolean }) => {
        livePrepareBootstrapAudio(opts);
      },
      cancelBootstrapAudioPrep: () => {
        liveCancelBootstrapAudioPrep();
      },
      startBootstrapVoice: (opts?: { silent?: boolean; skipLiveVoice?: boolean }) => {
        const silent = Boolean(opts?.silent);
        const skipLiveVoice = Boolean(opts?.skipLiveVoice);
        bootstrapHasSpokenRef.current = false;
        bootstrapDawnTriggeredRef.current = false;
        bootstrapQuietPauseSentRef.current = false;
        lastSentBootstrapReadyRef.current = null;
        setBootstrapFirstTurnDone(false);
        setBootstrapGreetingBeatElapsed(false);
        setAbyssComposerOpen(silent || skipLiveVoice);
        setBootstrapSkipLiveVoice(skipLiveVoice);
        setBootstrapVoiceFallbackReady(skipLiveVoice);
        setStage('orb');
        if (skipLiveVoice) {
          liveCancelBootstrapAudioPrep();
          return;
        }
        if (!silent) {
          livePrewarmMic({ force: true, ttlMs: 6_000 });
        }
        void liveStartVoice(undefined, {
          bootstrap: true,
          locale: locale === 'zh-Hans' ? 'zh-Hans' : 'en',
          silent,
        });
      },
      launchBootstrapMission: (instruction: string, label?: string) =>
        liveLaunchBootstrapMission(instruction, label),
      completeBootstrap: () => liveCompleteBootstrap(),
      stopBootstrapVoice: () => {
        liveCompleteBootstrap();
        liveStopVoice();
      },
    }),
    [
      liveCancelBootstrapAudioPrep,
      liveCompleteBootstrap,
      liveLaunchBootstrapMission,
      livePrepareBootstrapAudio,
      livePrewarmMic,
      liveStartVoice,
      liveStopVoice,
      locale,
      setStage,
    ],
  );

  // Reset per-run bootstrap refs whenever leaving bootstrap mode and notify Live WS so reconnects never replay greeting
  const prevBootstrapPhaseRef = useRef<VoiceBootstrapPhase>(bootstrapPhase);
  useEffect(() => {
    const prevPhase = prevBootstrapPhaseRef.current;
    prevBootstrapPhaseRef.current = bootstrapPhase;
    if (bootstrapPhase === 'inactive') {
      if (prevPhase !== 'inactive') {
        liveVoice.completeBootstrap();
      }
      bootstrapHasSpokenRef.current = false;
      bootstrapDawnTriggeredRef.current = false;
      bootstrapQuietPauseSentRef.current = false;
      lastSentBootstrapReadyRef.current = null;
      setBootstrapFirstTurnDone(false);
      setBootstrapGreetingBeatElapsed(false);
      setAbyssComposerOpen(false);
      setBootstrapSkipLiveVoice(false);
      setBootstrapVoiceFallbackReady(false);
    } else if (bootstrapPhase === 'abyss') {
      bootstrapDawnTriggeredRef.current = false;
      bootstrapQuietPauseSentRef.current = false;
      lastSentBootstrapReadyRef.current = null;
      setStage('orb');
      // Preload & decode the 4K scenic wallpaper immediately behind the dark veil at t=0ms
      // so the Act 2 (`revealing`) dawn crossfade never pops in an unloaded backdrop mid-fade.
      const sel = getWallpaperState().prefs.selection;
      if (sel.kind === 'preset' && sel.id === 'solid-dark') {
        void nextRandomWallpaper().catch(() => undefined);
      } else {
        void ensureScenicWallpaperLoaded().catch(() => undefined);
      }
    }
  }, [bootstrapPhase, liveCompleteBootstrap, setStage]);

  // Report real runtime readiness to the Live Voice backend during abyss awakening (deduplicated)
  useEffect(() => {
    if (bootstrapPhase !== 'abyss' || !liveVoice.active) return;
    if (lastSentBootstrapReadyRef.current === bootstrapRuntimeReady) return;
    if (liveSendBootstrapProgress(bootstrapRuntimeReady)) {
      lastSentBootstrapReadyRef.current = bootstrapRuntimeReady;
    }
  }, [bootstrapPhase, bootstrapRuntimeReady, liveSendBootstrapProgress, liveVoice.active]);

  // Track opening speech start & first-turn completion (used for the subtle runtime progress ring when
  // cold-booting a container, and for the smooth mid-greeting dawn transition once `runtimeReady` is true).
  const [bootstrapSpeechStarted, setBootstrapSpeechStarted] = useState(false);
  useEffect(() => {
    if (bootstrapPhase !== 'abyss') {
      setBootstrapSpeechStarted(false);
      return;
    }
    if (
      liveVoice.status === 'speaking' ||
      liveVoice.hasAssistantCaption ||
      liveVoice.bootstrapSignal.assistantTurnCompletedCount >= 1
    ) {
      bootstrapHasSpokenRef.current = true;
      setBootstrapSpeechStarted(true);
    }
    if (
      hasCompletedBootstrapFirstTurn({
        phase: bootstrapPhase,
        status: liveVoice.status,
        hasSpoken: bootstrapHasSpokenRef.current,
        assistantTurnCompletedCount: liveVoice.bootstrapSignal.assistantTurnCompletedCount,
      })
    ) {
      if (liveVoice.bootstrapSignal.assistantTurnCompletedCount >= 1) {
        setBootstrapFirstTurnDone(true);
      } else {
        const settleTimer = window.setTimeout(() => {
          setBootstrapFirstTurnDone(true);
        }, 420);
        return () => window.clearTimeout(settleTimer);
      }
    }
  }, [
    bootstrapPhase,
    liveVoice.hasAssistantCaption,
    liveVoice.bootstrapSignal.assistantTurnCompletedCount,
    liveVoice.status,
  ]);

  // Let the dark-abyss awakening breathe for ~3.2s after speech starts, then unveil smoothly mid-greeting
  // as soon as the isolated computer (`bootstrapRuntimeReady`) is ready without interrupting ongoing speech.
  useEffect(() => {
    if (bootstrapPhase !== 'abyss' || !bootstrapSpeechStarted) {
      setBootstrapGreetingBeatElapsed(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setBootstrapGreetingBeatElapsed(true);
    }, DAWN_ABYSS_GREETING_BEAT_MS);
    return () => window.clearTimeout(timer);
  }, [bootstrapPhase, bootstrapSpeechStarted]);

  // Allow non-speech dawn reveal immediately in no-voice mode or on Live Voice error,
  // or after a bounded startup timeout if Live Voice never starts speaking during `abyss`.
  const hasBootstrapVoiceError =
    Boolean(controlledLiveVoiceError !== undefined ? controlledLiveVoiceError : liveVoice.error) ||
    liveVoice.status === 'error';
  useEffect(() => {
    if (bootstrapPhase !== 'abyss') return;
    if (bootstrapSkipLiveVoice || hasBootstrapVoiceError) {
      setBootstrapVoiceFallbackReady(true);
      return;
    }
    if (bootstrapSpeechStarted) return;
    const timer = window.setTimeout(() => {
      setBootstrapVoiceFallbackReady(true);
    }, DAWN_ABYSS_VOICE_FALLBACK_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [bootstrapPhase, bootstrapSkipLiveVoice, bootstrapSpeechStarted, hasBootstrapVoiceError]);

  // Gate Act 1 (`abyss`) -> Act 2 (`revealing`) on runtimeReady + opening greeting beat (or voice fallback)
  useEffect(() => {
    if (bootstrapDawnTriggeredRef.current) return;
    const readyForDawn = shouldTriggerDawnReveal({
      phase: bootstrapPhase,
      runtimeReady: bootstrapRuntimeReady,
      greetingBeatElapsed: bootstrapGreetingBeatElapsed,
      firstTurnCompleted: bootstrapFirstTurnDone,
      identitySaved: liveVoice.bootstrapSignal.identitySavedAt !== null,
      dawnApplied: liveVoice.bootstrapSignal.dawnAppliedAt !== null,
      voiceFallbackReady: bootstrapVoiceFallbackReady,
    });
    if (!readyForDawn) return;
    bootstrapDawnTriggeredRef.current = true;

    // Ensure a crisp scenic wallpaper is loaded behind the veil (avoid revealing a pure-black solid-dark backdrop)
    if (liveVoice.bootstrapSignal.dawnAppliedAt === null) {
      const sel = getWallpaperState().prefs.selection;
      if (sel.kind === 'preset' && sel.id === 'solid-dark') {
        void nextRandomWallpaper().catch(() => undefined);
      } else {
        void ensureScenicWallpaperLoaded().catch(() => undefined);
      }
    }

    onBootstrapPhaseChange?.('revealing');
  }, [
    bootstrapFirstTurnDone,
    bootstrapGreetingBeatElapsed,
    bootstrapPhase,
    bootstrapRuntimeReady,
    bootstrapVoiceFallbackReady,
    liveVoice.bootstrapSignal.dawnAppliedAt,
    liveVoice.bootstrapSignal.identitySavedAt,
    onBootstrapPhaseChange,
  ]);

  // Transition Act 2 (`revealing`) -> Act 3 (`docked_missions`) once the 900ms veil & orb-dock animation finishes
  useEffect(() => {
    if (bootstrapPhase !== 'revealing') return;
    const durationMs = reducedMotion ? 140 : DAWN_REVEAL_DURATION_MS;
    const timer = window.setTimeout(() => {
      onBootstrapPhaseChange?.('docked_missions');
    }, durationMs);
    return () => window.clearTimeout(timer);
  }, [bootstrapPhase, onBootstrapPhaseChange, reducedMotion]);

  // In `docked_missions`, gently cue the agent only after 6.5s of mutual quiet
  useEffect(() => {
    if (bootstrapPhase !== 'docked_missions' || !liveVoice.active || bootstrapQuietPauseSentRef.current) {
      return;
    }
    if (liveVoice.status === 'speaking') return;
    const timer = window.setTimeout(() => {
      if (bootstrapQuietPauseSentRef.current) return;
      bootstrapQuietPauseSentRef.current = true;
      liveSendBootstrapStageCue('quiet_pause');
    }, DOCKED_QUIET_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [bootstrapPhase, liveSendBootstrapStageCue, liveVoice.active, liveVoice.status]);

  const handleBootstrapExitAction = useCallback(() => {
    const action = resolveBootstrapEscapeAction({
      bootstrapPhase,
      bootstrapRuntimeReady,
    });
    if (action === 'return_to_onboarding') {
      onAbortVoiceBootstrapToOnboarding?.();
      return;
    }
    onCompleteVoiceBootstrap?.();
  }, [
    bootstrapPhase,
    bootstrapRuntimeReady,
    onAbortVoiceBootstrapToOnboarding,
    onCompleteVoiceBootstrap,
  ]);

  // Escape key collapses an optionally opened abyss typing box first in voice mode,
  // returns to Hi0Onboarding if pressed during `abyss` before runtime readiness,
  // or exits bootstrap cleanly while keeping live voice online once ready.
  useEscapeLayer(isBootstrapActive, ESCAPE_LAYER_PRIORITY.VOICE_BOOTSTRAP, () => {
    if (
      bootstrapPhase === 'abyss' &&
      abyssComposerOpen &&
      !liveVoice.silentMode &&
      !bootstrapSkipLiveVoice &&
      liveVoice.bootstrapSignal.micDeniedAt === null
    ) {
      capsuleInputRef.current?.blur();
      setAbyssComposerOpen(false);
      return true;
    }
    handleBootstrapExitAction();
    return true;
  });

  // Open & focus the unified bottom composer automatically only in silent abyss mode or when mic is denied
  useEffect(() => {
    if (
      bootstrapPhase === 'abyss' &&
      (liveVoice.silentMode || liveVoice.bootstrapSignal.micDeniedAt !== null)
    ) {
      setAbyssComposerOpen(true);
      requestAnimationFrame(() => capsuleInputRef.current?.focus());
    }
  }, [bootstrapPhase, liveVoice.bootstrapSignal.micDeniedAt, liveVoice.silentMode]);

  useEffect(() => {
    if (suspendVoice && !isBootstrapActive && liveVoice.active) {
      liveStopVoice();
    }
  }, [isBootstrapActive, liveStopVoice, liveVoice.active, suspendVoice]);

  const lastHandledAutoStartVoiceSeqRef = useRef<number>(autoStartVoiceSeq);
  useEffect(() => {
    if (
      autoStartVoiceSeq > 0 &&
      autoStartVoiceSeq !== lastHandledAutoStartVoiceSeqRef.current &&
      !suspendVoice &&
      visible
    ) {
      lastHandledAutoStartVoiceSeqRef.current = autoStartVoiceSeq;
      if (!liveVoice.active) {
        void liveStartVoice();
      }
    }
  }, [autoStartVoiceSeq, liveStartVoice, liveVoice.active, suspendVoice, visible]);

  const effectiveLiveVoiceActive = controlledLiveVoiceActive ?? liveVoice.active;
  const onLiveVoiceActiveChangeRef = useRef(onLiveVoiceActiveChange);
  onLiveVoiceActiveChangeRef.current = onLiveVoiceActiveChange;
  const onLiveVoiceTurnTranscriptChangeRef = useRef(onLiveVoiceTurnTranscriptChange);
  onLiveVoiceTurnTranscriptChangeRef.current = onLiveVoiceTurnTranscriptChange;

  useEffect(() => {
    onLiveVoiceActiveChange?.(effectiveLiveVoiceActive);
  }, [effectiveLiveVoiceActive, onLiveVoiceActiveChange]);

  useEffect(() => {
    onLiveVoiceTurnTranscriptChange?.(
      effectiveLiveVoiceActive ? liveVoiceState.turnTranscript : null,
    );
  }, [
    effectiveLiveVoiceActive,
    liveVoiceState.turnTranscript,
    onLiveVoiceTurnTranscriptChange,
  ]);

  useEffect(
    () => () => {
      onLiveVoiceActiveChangeRef.current?.(false);
    },
    [],
  );

  useEffect(
    () => () => {
      onLiveVoiceTurnTranscriptChangeRef.current?.(null);
    },
    [],
  );
  const liveVoiceLevelChannel =
    controlledVoiceLevel === undefined ? liveVoice.voiceLevelChannel : undefined;
  const initialClusterVoiceLevel =
    controlledVoiceLevel !== undefined
      ? Number.isFinite(controlledVoiceLevel)
        ? Math.max(0, Math.min(1, controlledVoiceLevel))
        : 0
      : liveVoice.voiceLevelChannel.current;

  useEffect(() => {
    if (!effectiveLiveVoiceActive || stage !== 'orb' || !liveVoiceLevelChannel) return;
    const applyLevel = (level: number) => {
      const el = orbClusterRef.current;
      if (!el) return;
      const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
      el.style.setProperty('--hi0-voice-level', clamped.toFixed(3));
    };
    applyLevel(liveVoiceLevelChannel.current);
    return liveVoiceLevelChannel.subscribe(applyLevel);
  }, [effectiveLiveVoiceActive, liveVoiceLevelChannel, stage]);
  const effectiveLiveVoiceStatus: LiveVoiceStatus =
    controlledLiveVoiceStatus ??
    (effectiveLiveVoiceActive && liveVoice.status === 'idle' ? 'listening' : liveVoice.status);
  const hasExplicitDualProps =
    controlledLiveUserCaption !== undefined || controlledLiveAssistantCaption !== undefined;
  const controlledSubtitleOverrides = hasExplicitDualProps
    ? {
        userCaption: controlledLiveUserCaption ?? null,
        assistantCaption: controlledLiveAssistantCaption ?? null,
        fallbackCaption: controlledLiveCaption ?? null,
      }
    : controlledLiveCaption !== undefined
      ? {
          userCaption: null,
          assistantCaption: null,
          fallbackCaption: controlledLiveCaption,
        }
      : {};
  const effectiveLiveVoiceError =
    controlledLiveVoiceError !== undefined ? controlledLiveVoiceError : liveVoice.error;
  const effectivePlaybackBlocked =
    controlledLiveAudioPlaybackBlocked ?? liveVoice.playbackBlocked;
  const handleResumeBlockedAudio = useCallback(() => {
    if (onResumeBlockedAudio) {
      void onResumeBlockedAudio();
      return;
    }
    void liveVoice.resumeBlockedAudio();
  }, [liveVoice, onResumeBlockedAudio]);
  const [dismissedVoiceError, setDismissedVoiceError] = useState<string | null>(null);
  const [voiceWakePulseSeq, setVoiceWakePulseSeq] = useState<number>(() =>
    effectiveLiveVoiceActive ? 1 : 0,
  );
  const prevEffectiveVoiceActiveRef = useRef<boolean>(effectiveLiveVoiceActive);

  useEffect(() => {
    if (effectiveLiveVoiceActive && !prevEffectiveVoiceActiveRef.current) {
      setVoiceWakePulseSeq((prev) => prev + 1);
    }
    prevEffectiveVoiceActiveRef.current = effectiveLiveVoiceActive;
  }, [effectiveLiveVoiceActive]);

  useEffect(() => {
    if (!effectiveLiveVoiceError) {
      setDismissedVoiceError(null);
    }
  }, [effectiveLiveVoiceError]);

  const handleToggleVoice = useCallback(() => {
    if (typeof document !== 'undefined' && document.hidden && !effectiveLiveVoiceActive) {
      return;
    }
    setDismissedVoiceError(null);
    if (isBootstrapActive) {
      // During first-boot awakening, clicking the orb wakes/unmutes voice if silent or inactive,
      // or toggles voice cleanly without collapsing into a desktop text capsule.
      if (!effectiveLiveVoiceActive || liveVoice.silentMode) {
        livePrewarmMic({ force: true, ttlMs: 6_000 });
        void liveStartVoice(undefined, {
          bootstrap: true,
          locale: locale === 'zh-Hans' ? 'zh-Hans' : 'en',
          silent: false,
        });
        return;
      }
      liveVoice.toggle();
      return;
    }
    if (!configured) {
      onOpenAgentSettings();
      return;
    }
    if (onToggleLiveVoice) {
      onToggleLiveVoice();
      return;
    }
    liveVoice.toggle();
  }, [
    configured,
    effectiveLiveVoiceActive,
    isBootstrapActive,
    livePrewarmMic,
    liveStartVoice,
    liveVoice,
    locale,
    onOpenAgentSettings,
    onToggleLiveVoice,
  ]);

  const handleOrbPrimaryAction = useCallback(() => {
    if (
      resolveOrbPrimaryAction({
        effectiveLiveVoiceActive,
        isBootstrapActive,
        configured,
        orbDefaultInteraction,
      }) === 'capsule'
    ) {
      if (onOpenTextVenue && !isBootstrapActive) {
        onOpenTextVenue();
        return;
      }
      setStage('capsule');
      return;
    }
    handleToggleVoice();
  }, [
    configured,
    effectiveLiveVoiceActive,
    handleToggleVoice,
    isBootstrapActive,
    onOpenTextVenue,
    orbDefaultInteraction,
    setStage,
  ]);

  const isRunning =
    session?.status === 'running' ||
    session?.status === 'waiting_question' ||
    session?.status === 'waiting_human';
  const pendingQuestion = session?.pendingQuestion ?? null;

  const activeTools: readonly ManagedToolTrace[] = streaming?.tools ?? [];
  const runningTool = useMemo(
    () => [...activeTools].reverse().find((tr) => tr.status === 'running') ?? null,
    [activeTools],
  );

  // Brief (~1.5s) `> <` wince reaction when a tool step errors mid-turn so the orb visibly reacts before self-healing
  const [transientStepError, setTransientStepError] = useState(false);
  const seenErroredToolIdsRef = useRef<Set<string>>(new Set());
  const transientErrTimerRef = useRef<number | null>(null);
  const hoverLeaveTimerRef = useRef<number | null>(null);
  const orbClusterRef = useRef<HTMLDivElement | null>(null);
  const orbBtnRef = useRef<HTMLButtonElement | null>(null);

  const scheduleHoverOpen = useCallback(() => {
    if (hoverLeaveTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
    setOrbHovered(true);
  }, []);

  const scheduleHoverClose = useCallback(() => {
    if (hoverLeaveTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(hoverLeaveTimerRef.current);
    }
    if (typeof window === 'undefined') {
      setOrbHovered(false);
      return;
    }
    hoverLeaveTimerRef.current = window.setTimeout(() => {
      hoverLeaveTimerRef.current = null;
      if (
        typeof document !== 'undefined' &&
        orbClusterRef.current?.contains(document.activeElement)
      ) {
        return;
      }
      setOrbHovered(false);
    }, 160);
  }, []);

  useEffect(() => {
    const seen = seenErroredToolIdsRef.current;
    let newlyFailed = false;
    for (const tr of activeTools) {
      if ((tr.status === 'failed' || tr.isError) && !seen.has(tr.callId)) {
        seen.add(tr.callId);
        newlyFailed = true;
      }
    }
    if (!newlyFailed || typeof window === 'undefined') return;
    setTransientStepError(true);
    if (transientErrTimerRef.current !== null) {
      window.clearTimeout(transientErrTimerRef.current);
    }
    transientErrTimerRef.current = window.setTimeout(() => {
      transientErrTimerRef.current = null;
      setTransientStepError(false);
    }, 1_550);
  }, [activeTools]);

  useEffect(
    () => () => {
      if (typeof window !== 'undefined') {
        if (transientErrTimerRef.current !== null) {
          window.clearTimeout(transientErrTimerRef.current);
        }
        if (hoverLeaveTimerRef.current !== null) {
          window.clearTimeout(hoverLeaveTimerRef.current);
        }
        if (sentBubbleDeliveredTimerRef.current !== null) {
          window.clearTimeout(sentBubbleDeliveredTimerRef.current);
        }
        if (sentBubbleClearTimerRef.current !== null) {
          window.clearTimeout(sentBubbleClearTimerRef.current);
        }
        if (replyAutoFadeTimerRef.current !== null) {
          window.clearTimeout(replyAutoFadeTimerRef.current);
        }
      }
    },
    [],
  );

  const sidecarEntries = useMemo<readonly ManagedSidecarStreamEntry[]>(() => {
    if (!sidecarStream) return [];
    const list = Array.isArray(sidecarStream) ? sidecarStream : [sidecarStream];
    return list.filter(
      (entry): entry is ManagedSidecarStreamEntry =>
        Boolean(entry && (!entry.sessionId || !session?.id || entry.sessionId === session.id)),
    );
  }, [session?.id, sidecarStream]);

  const latestSidecar =
    sidecarEntries.length > 0 ? sidecarEntries[sidecarEntries.length - 1] : null;

  const isComposing =
    (stage === 'capsule' || stage === 'panel') &&
    (draft.trim().length > 0 ||
      pendingImages.length > 0 ||
      pendingFiles.length > 0 ||
      pendingSnippets.length > 0 ||
      composerFocused);

  const needsYouActive =
    Boolean(pendingQuestion) ||
    session?.status === 'waiting_question' ||
    session?.status === 'waiting_human' ||
    pendingDecisionsCount > 0;

  const visibleVoiceError =
    effectiveLiveVoiceError && effectiveLiveVoiceError !== dismissedVoiceError
      ? effectiveLiveVoiceError
      : null;

  const liveReflexTool = liveVoice.recentToolCall;
  const liveReflexRunning =
    Boolean(liveReflexTool && liveReflexTool.status === 'started') &&
    session?.status !== 'running';
  const liveCanvasActivityPhase = liveVoice.liveActivityPhase ?? 'idle';
  const liveCanvasWorking =
    effectiveLiveVoiceActive &&
    (liveCanvasActivityPhase === 'browsing' || liveCanvasActivityPhase === 'synthesizing');
  const liveVoiceWorking =
    effectiveLiveVoiceActive && (liveReflexRunning || isRunning || liveCanvasWorking);
  const liveEffectiveToolName = liveReflexRunning
    ? liveReflexTool?.name ?? null
    : liveCanvasActivityPhase === 'synthesizing'
      ? 'synthesize_intelligent_ui'
      : liveCanvasActivityPhase === 'browsing'
        ? 'open_url_or_app'
        : null;
  const effectiveTransientError =
    transientStepError ||
    Boolean(liveReflexTool && liveReflexTool.status === 'error') ||
    Boolean(!effectiveLiveVoiceActive && visibleVoiceError);

  const isLiveVoiceSpeaking =
    effectiveLiveVoiceActive && effectiveLiveVoiceStatus === 'speaking';

  const orbVisualState: ZeroOrbState = useMemo(
    () =>
      resolveZeroOrbState({
        configured: configured || isBootstrapActive || isOnboardingHero,
        sessionStatus: session?.status ?? null,
        isRunning: session?.status === 'running' || liveReflexRunning || liveCanvasWorking,
        hasError: Boolean(lastError && !isRunning),
        transientError: effectiveTransientError,
        needsYou: needsYouActive,
        isComposing,
        isSpeaking: isLiveVoiceSpeaking,
        liveVoiceActive: effectiveLiveVoiceActive,
        activeToolName:
          runningTool?.toolName ??
          heartbeat?.activeToolName ??
          liveEffectiveToolName ??
          null,
        activeToolInputPreview:
          runningTool?.inputPreview ??
          heartbeat?.detail ??
          (liveReflexRunning ? liveReflexTool?.detail : null) ??
          null,
        heartbeatPhase: heartbeat?.phase ?? null,
      }),
    [
      configured,
      isBootstrapActive,
      isOnboardingHero,
      effectiveLiveVoiceActive,
      effectiveTransientError,
      heartbeat?.activeToolName,
      heartbeat?.detail,
      heartbeat?.phase,
      isComposing,
      isLiveVoiceSpeaking,
      isRunning,
      lastError,
      liveCanvasWorking,
      liveEffectiveToolName,
      liveReflexRunning,
      liveReflexTool?.detail,
      needsYouActive,
      runningTool?.inputPreview,
      runningTool?.toolName,
      session?.status,
    ],
  );

  const messages = useMemo(
    () =>
      session && 'messages' in session && Array.isArray(session.messages)
        ? session.messages
        : EMPTY_SPIRIT_MESSAGES,
    [session],
  );

  const latestAssistantMsg = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'assistant') return messages[i];
    }
    return null;
  }, [messages]);

  const activeSessionKey = session?.id ?? '__default__';

  // Bind pending local submissions to the resolved session ID, and observe remote active turns
  // ONLY when this window is actively visible & focused (never in idle background/side-pane tabs).
  useEffect(() => {
    if (pendingLocalSubmit && session?.id) {
      const targetSid = session.id;
      const preTurnAssistantId =
        pendingLocalSubmit.baselineMsgId !== '__none__'
          ? pendingLocalSubmit.baselineMsgId
          : latestAssistantMsg && (latestAssistantMsg.createdAt ?? 0) < pendingLocalSubmit.submittedAt - 2_000
            ? latestAssistantMsg.id
            : '__none__';

      setTrackedTurnBySession((prev) => {
        const existing = prev[targetSid];
        if (
          existing &&
          existing.origin === 'local' &&
          existing.startedAt === pendingLocalSubmit.submittedAt
        ) {
          if (existing.baselineMsgId === '__none__' && preTurnAssistantId !== '__none__') {
            return {
              ...prev,
              [targetSid]: {
                ...existing,
                baselineMsgId: preTurnAssistantId,
              },
            };
          }
          return prev;
        }
        return {
          ...prev,
          [targetSid]: {
            baselineMsgId: preTurnAssistantId,
            origin: 'local',
            startedAt: pendingLocalSubmit.submittedAt,
          },
        };
      });

      const completedFresh =
        !isRunning &&
        Boolean(latestAssistantMsg?.id) &&
        latestAssistantMsg!.id !== preTurnAssistantId &&
        (preTurnAssistantId !== '__none__' ||
          (latestAssistantMsg!.createdAt ?? 0) >= pendingLocalSubmit.submittedAt - 2_000);
      if (completedFresh || (!isRunning && Boolean(lastError))) {
        setPendingLocalSubmit(null);
      }
      return;
    }

    if (isRunning && session?.id) {
      const targetSid = session.id;
      const canObserveRemote =
        typeof document === 'undefined'
          ? true
          : shouldObserveRemoteTurnInWindow({
              visibilityState: document.visibilityState,
              hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : true,
            });
      if (!canObserveRemote) return;
      setTrackedTurnBySession((prev) => {
        if (prev[targetSid]) return prev;
        return {
          ...prev,
          [targetSid]: {
            baselineMsgId: latestAssistantMsg?.id ?? '__none__',
            origin: 'remote',
            startedAt: Date.now(),
          },
        };
      });
    }
  }, [isRunning, lastError, latestAssistantMsg, pendingLocalSubmit, session?.id]);

  // Safety timeout: clear orphaned `pendingLocalSubmit` if a submit failed silently before switching to running
  useEffect(() => {
    if (!pendingLocalSubmit || typeof window === 'undefined') return;
    if (isRunning) return;
    const timer = window.setTimeout(() => {
      setPendingLocalSubmit((prev) =>
        prev && prev.submittedAt === pendingLocalSubmit.submittedAt ? null : prev,
      );
    }, 15_000);
    return () => window.clearTimeout(timer);
  }, [isRunning, pendingLocalSubmit]);

  const activeTurnTrack = session?.id ? trackedTurnBySession[session.id] ?? null : null;

  const isFreshCompletedMsg = useMemo(() => {
    if (!latestAssistantMsg?.id) return false;
    if (activeTurnTrack) {
      if (latestAssistantMsg.id === activeTurnTrack.baselineMsgId) return false;
      if (
        activeTurnTrack.baselineMsgId === '__none__' &&
        typeof latestAssistantMsg.createdAt === 'number' &&
        latestAssistantMsg.createdAt > 0 &&
        latestAssistantMsg.createdAt < activeTurnTrack.startedAt - 2_000
      ) {
        return false;
      }
      return true;
    }
    if (pendingLocalSubmit) {
      if (latestAssistantMsg.id === pendingLocalSubmit.baselineMsgId) return false;
      if (
        pendingLocalSubmit.baselineMsgId === '__none__' &&
        typeof latestAssistantMsg.createdAt === 'number' &&
        latestAssistantMsg.createdAt > 0 &&
        latestAssistantMsg.createdAt < pendingLocalSubmit.submittedAt - 2_000
      ) {
        return false;
      }
      return true;
    }
    return false;
  }, [activeTurnTrack, latestAssistantMsg, pendingLocalSubmit]);

  const canDisplayLiveTurnInWindow = useMemo(() => {
    if (activeTurnTrack || pendingLocalSubmit) return true;
    if (typeof document === 'undefined') return true;
    return shouldObserveRemoteTurnInWindow({
      visibilityState: document.visibilityState,
      hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : true,
    });
  }, [activeTurnTrack, pendingLocalSubmit]);

  // Forward structured ```hi0-ui deliverables produced by text turns (`⌘K`) directly onto the Spatial Canvas
  useEffect(() => {
    if (!visible || !canDisplayLiveTurnInWindow) return;
    const streamText = streaming?.text?.trim() ?? '';
    if (isRunning && streamText && extractHi0UiCodeFromDeliverableText(streamText).foundFence) {
      const turnKey = `${session?.id ?? 'active'}:${messages.length}`;
      upsertSpatialDeliverableFromTurnText({
        turnKey,
        sessionId: session?.id ?? null,
        markdown: streamText,
        final: false,
      });
      return;
    }

    if (
      !isRunning &&
      isFreshCompletedMsg &&
      latestAssistantMsg?.id &&
      latestAssistantMsg.text &&
      !deliveredHi0UiMsgIdsRef.current.has(latestAssistantMsg.id)
    ) {
      if (extractHi0UiCodeFromDeliverableText(latestAssistantMsg.text).foundFence) {
        deliveredHi0UiMsgIdsRef.current.add(latestAssistantMsg.id);
        const turnKey = `${session?.id ?? 'active'}:${Math.max(0, messages.length - 1)}`;
        upsertSpatialDeliverableFromTurnText({
          turnKey,
          sessionId: session?.id ?? null,
          markdown: latestAssistantMsg.text,
          final: true,
        });
      }
    }
  }, [
    canDisplayLiveTurnInWindow,
    isFreshCompletedMsg,
    isRunning,
    latestAssistantMsg,
    messages.length,
    session?.id,
    streaming?.text,
    visible,
  ]);

  const deliverableOpenedTurnKeyRef = useRef<string | null>(null);
  const currentTurnDeliverableKey = `${activeSessionKey}:${activeTurnTrack?.startedAt ?? pendingLocalSubmit?.submittedAt ?? messages.length}`;
  useEffect(() => {
    if (spatialDeliverables.length > 0) {
      deliverableOpenedTurnKeyRef.current = currentTurnDeliverableKey;
    }
  }, [currentTurnDeliverableKey, spatialDeliverables.length]);

  // De-emphasized chat history: never auto-pop a scrollable chatbox panel on text turns.
  // Instead, present the current turn's concise answer as a frameless subtitle-grade receipt at the top of the stage
  // (sharing Live Voice's exact subtitle visual language; rich details live in the browser tab or Artifact Workbench).
  const ephemeralReply = useMemo(() => {
    if (
      !visible ||
      isOnboardingHero ||
      effectiveLiveVoiceActive ||
      stage === 'panel' ||
      isBootstrapActive
    ) {
      return null;
    }
    const streamText = streaming?.text?.trim() ?? '';
    if (isRunning && streamText && canDisplayLiveTurnInWindow) {
      if (extractHi0UiCodeFromDeliverableText(streamText).foundFence) return null;
      const key = `${activeSessionKey}:stream:${messages.length}`;
      if (dismissedReplyKey === key) return null;
      return { key, text: streamText, streaming: true, error: false };
    }
    if (!isRunning && lastError && (activeTurnTrack || pendingLocalSubmit)) {
      const key = `${activeSessionKey}:err:${lastError}`;
      if (dismissedReplyKey === key) return null;
      return { key, text: lastError, streaming: false, error: true };
    }

    if (!isRunning && isFreshCompletedMsg && latestAssistantMsg?.text?.trim()) {
      if (extractHi0UiCodeFromDeliverableText(latestAssistantMsg.text).foundFence) return null;
      if (deliveredHi0UiMsgIdsRef.current.has(latestAssistantMsg.id)) return null;
      const key = `${activeSessionKey}:msg:${latestAssistantMsg.id}`;
      if (dismissedReplyKey === key) return null;
      return {
        key,
        text: latestAssistantMsg.text.trim(),
        streaming: false,
        error: false,
      };
    }
    return null;
  }, [
    activeSessionKey,
    activeTurnTrack,
    canDisplayLiveTurnInWindow,
    dismissedReplyKey,
    effectiveLiveVoiceActive,
    isBootstrapActive,
    isOnboardingHero,
    isFreshCompletedMsg,
    isRunning,
    lastError,
    latestAssistantMsg,
    messages.length,
    pendingLocalSubmit,
    stage,
    streaming?.text,
    visible,
  ]);

  // Gently auto-fade completed subtitle receipts while visible & unhovered (paused on hover/focus)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (replyAutoFadeTimerRef.current !== null) {
      window.clearTimeout(replyAutoFadeTimerRef.current);
      replyAutoFadeTimerRef.current = null;
    }
    if (
      !docVisible ||
      !ephemeralReply ||
      ephemeralReply.streaming ||
      ephemeralReply.error ||
      replyHovered ||
      composerFocused
    ) {
      return;
    }
    const targetKey = ephemeralReply.key;
    const autoFadeMs = effectiveBackdropOccluded ? 8_000 : 12_000;
    replyAutoFadeTimerRef.current = window.setTimeout(() => {
      replyAutoFadeTimerRef.current = null;
      setDismissedReplyKey(targetKey);
    }, autoFadeMs);
    return () => {
      if (replyAutoFadeTimerRef.current !== null) {
        window.clearTimeout(replyAutoFadeTimerRef.current);
        replyAutoFadeTimerRef.current = null;
      }
    };
  }, [composerFocused, docVisible, effectiveBackdropOccluded, ephemeralReply, replyHovered]);

  // Smoothly fold an empty open capsule back into the resting Spirit Orb when a Browser or Artifact
  // opens on stage (even if another window was already open behind it) so the composer never covers
  // the newly revealed window or Artifact cards.
  const prevBackdropOccludedRef = useRef(effectiveBackdropOccluded);
  const prevArtifactStageKeyRef = useRef(artifactStageKey);
  useEffect(() => {
    const wasOccluded = prevBackdropOccludedRef.current;
    prevBackdropOccludedRef.current = effectiveBackdropOccluded;
    const prevArtifactKey = prevArtifactStageKeyRef.current;
    prevArtifactStageKeyRef.current = artifactStageKey;
    const newlyOccluded = !wasOccluded && effectiveBackdropOccluded;
    const artifactOpenedOrChanged = Boolean(artifactStageKey && artifactStageKey !== prevArtifactKey);
    if (
      (newlyOccluded || artifactOpenedOrChanged) &&
      stage === 'capsule' &&
      !draft.trim() &&
      pendingImages.length === 0 &&
      pendingFiles.length === 0 &&
      pendingSnippets.length === 0
    ) {
      capsuleInputRef.current?.blur();
      setStage('orb');
    }
  }, [
    artifactStageKey,
    draft,
    effectiveBackdropOccluded,
    pendingFiles.length,
    pendingImages.length,
    pendingSnippets.length,
    setStage,
    stage,
  ]);

  // Focus input when morphing to capsule (arms ref callback for AnimatePresence mode="wait")
  useEffect(() => {
    if (!visible) return;
    if (stage === 'capsule') {
      pendingCapsuleFocusRef.current = true;
      if (capsuleInputRef.current) {
        requestAnimationFrame(() => {
          if (focusCapsuleInput(true)) {
            pendingCapsuleFocusRef.current = false;
          }
        });
      }
    } else {
      pendingCapsuleFocusRef.current = false;
      setComposerFocused(false);
    }
  }, [focusCapsuleInput, stage, visible]);

  useEscapeLayer(
    visible && !isOnboardingHero && !isBootstrapActive && stage === 'capsule' && composerFocused,
    ESCAPE_LAYER_PRIORITY.ACTIVITY + 5,
    () => {
      capsuleInputRef.current?.blur();
      setStage('orb');
    },
  );

  useEscapeLayer(
    visible && !isOnboardingHero && (stage === 'capsule' || Boolean(ephemeralReply) || orbHovered),
    ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK,
    () => {
      if (orbHovered) {
        setOrbHovered(false);
      }
      if (ephemeralReply) {
        setDismissedReplyKey(ephemeralReply.key);
      }
      if (stage === 'capsule') {
        capsuleInputRef.current?.blur();
        setStage('orb');
      }
    },
  );

  // Global Cmd+K / Ctrl+K (and Cmd+J / Ctrl+J) toggle for unified single-layer composer
  useEffect(() => {
    if (!visible || isOnboardingHero) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const keyLower = ev.key.toLowerCase();
      if (
        (ev.metaKey || ev.ctrlKey) &&
        !ev.altKey &&
        (keyLower === 'k' || keyLower === 'j')
      ) {
        if (document.querySelector('[role="dialog"]')) return;
        ev.preventDefault();
        if (!configured) {
          onOpenAgentSettings();
          return;
        }
        if (bootstrapPhase === 'abyss') {
          setAbyssComposerOpen((prev) => {
            const next = !prev;
            if (next) {
              requestAnimationFrame(() => capsuleInputRef.current?.focus());
            }
            return next;
          });
          return;
        }
        if (onOpenTextVenue) {
          onOpenTextVenue();
          return;
        }
        setStage((prev) => {
          if (prev === 'orb') return 'capsule';
          if (prev === 'capsule' && !draft.trim() && pendingSnippets.length === 0) return 'orb';
          return 'capsule';
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    bootstrapPhase,
    configured,
    draft,
    isOnboardingHero,
    onOpenTextVenue,
    onOpenAgentSettings,
    pendingSnippets.length,
    setStage,
    visible,
  ]);

  // Click outside on desktop (or clicking into a cross-origin Artifact iframe when draft is empty)
  // collapses `capsule` -> `orb` cleanly (blurs input & arms voice cooldown guard)
  useEffect(() => {
    if (stage !== 'capsule') return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target || !rootRef.current) return;
      if (rootRef.current.contains(target)) return;
      capsuleInputRef.current?.blur();
      setStage('orb');
    };
    const onWindowBlur = () => {
      if (
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLIFrameElement &&
        !draft.trim()
      ) {
        capsuleInputRef.current?.blur();
        setStage('orb');
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [draft, setStage, stage]);

  const ingestIncomingFiles = useCallback(
    (files: FileList | File[], opts?: { expandIfRestingOrb?: boolean }) => {
      const { acceptedCount } = ingestWorkspaceFiles(files);
      if (
        acceptedCount > 0 &&
        opts?.expandIfRestingOrb &&
        stage === 'orb' &&
        !effectiveLiveVoiceActive
      ) {
        setStage('capsule');
      }
    },
    [effectiveLiveVoiceActive, ingestWorkspaceFiles, setStage, stage],
  );

  useEffect(() => {
    if (!visible || !configured || typeof window === 'undefined') return;
    let dragDepth = 0;
    const hasDraggedFiles = (ev: DragEvent): boolean =>
      Boolean(ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files'));

    const clearFileDropState = () => {
      dragDepth = 0;
      setFileDropActive(false);
    };

    const onDragEnter = (ev: DragEvent) => {
      if (!hasDraggedFiles(ev)) return;
      if (!shouldOrbDockHandleDragTarget(ev.target)) {
        clearFileDropState();
        return;
      }
      ev.preventDefault();
      dragDepth += 1;
      setFileDropActive(true);
    };
    const onDragOver = (ev: DragEvent) => {
      if (!hasDraggedFiles(ev)) return;
      if (!shouldOrbDockHandleDragTarget(ev.target)) {
        clearFileDropState();
        return;
      }
      ev.preventDefault();
      if (ev.dataTransfer) {
        ev.dataTransfer.dropEffect = 'copy';
      }
      setFileDropActive(true);
    };
    const onDragLeave = (ev: DragEvent) => {
      if (!hasDraggedFiles(ev)) return;
      if (!shouldOrbDockHandleDragTarget(ev.target)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 || ev.relatedTarget === null) {
        clearFileDropState();
      }
    };
    const onDrop = (ev: DragEvent) => {
      if (!hasDraggedFiles(ev)) return;
      if (!shouldOrbDockHandleDragTarget(ev.target)) {
        clearFileDropState();
        return;
      }
      ev.preventDefault();
      clearFileDropState();
      if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
        ingestIncomingFiles(ev.dataTransfer.files, { expandIfRestingOrb: true });
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    window.addEventListener('drop', clearFileDropState, true);
    window.addEventListener('dragend', clearFileDropState, true);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('drop', clearFileDropState, true);
      window.removeEventListener('dragend', clearFileDropState, true);
    };
  }, [configured, ingestIncomingFiles, visible]);

  const handlePaste = useCallback(
    (ev: React.ClipboardEvent) => {
      const items = ev.clipboardData?.items;
      const pastedFiles: File[] = [];
      if (items) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (item && item.kind === 'file') {
            const f = item.getAsFile();
            if (f) pastedFiles.push(f);
          }
        }
      }
      if (pastedFiles.length > 0) {
        ev.preventDefault();
        ingestIncomingFiles(pastedFiles);
        return;
      }
      if (stage === 'capsule') {
        const plainText = ev.clipboardData?.getData('text/plain') ?? '';
        if (shouldCollapsePastedTextToChip(plainText)) {
          ev.preventDefault();
          const normalized = plainText.replace(/\r\n?/g, '\n').trim();
          const snippetId = `paste_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          const preview = normalized.replace(/\s+/g, ' ').slice(0, 160);
          setPendingSnippets((prev) => [
            ...prev.slice(-3),
            {
              id: snippetId,
              text: normalized,
              charCount: normalized.length,
              preview,
            },
          ]);
        }
      }
    },
    [ingestIncomingFiles, stage],
  );

  const submitWithMode = useCallback(
    (overrideMode?: ManagedInputMode) => {
      if (!configured) {
        onOpenAgentSettings();
        return;
      }
      if (hasUploadingFiles || hasFailedAttachments) return;
      const readyFiles = pendingFiles.filter((f) => !f.uploading && f.status !== 'error');
      const trimmed = draft.trim();
      const snippets = pendingSnippets;
      if (
        !trimmed &&
        pendingImages.length === 0 &&
        readyFiles.length === 0 &&
        snippets.length === 0
      ) {
        return;
      }

      const imgs = pendingImages.map(({ mimeType, data }) => ({ mimeType, data }));
      const attachedPaths = [
        ...readyFiles.map((f) => f.path),
        ...pendingImages.map((img) => img.workspacePath).filter((p): p is string => Boolean(p)),
      ];
      setDraft('');
      clearAttachments();
      setPendingSnippets([]);

      if (
        bootstrapPhase === 'abyss' &&
        resolveBootstrapCapsuleSubmitAction({ liveVoiceActive: liveVoice.active }) ===
          'live_text_turn' &&
        trimmed &&
        imgs.length === 0 &&
        attachedPaths.length === 0 &&
        snippets.length === 0
      ) {
        if (liveVoice.sendTextTurn(trimmed, { muteReplyAudio: liveVoice.silentMode })) {
          return;
        }
      }

      const resolvedMode: ManagedInputMode =
        overrideMode ?? (isRunning ? inferRunningInputMode(trimmed) : 'prompt');

      const submittedAt = Date.now();
      const baselineMsgId = latestAssistantMsg?.id ?? '__none__';
      setPendingLocalSubmit({
        baselineMsgId,
        submittedAt,
        sessionId: session?.id ?? null,
      });
      if (session?.id) {
        const sid = session.id;
        setTrackedTurnBySession((prev) => ({
          ...prev,
          [sid]: {
            baselineMsgId,
            origin: 'local',
            startedAt: submittedAt,
          },
        }));
      }
      setDismissedSidecarId(null);
      setDismissedReplyKey(null);
      const joinedSnippets =
        snippets.length > 0
          ? snippets
              .map((s) => `<pasted_text chars="${s.charCount}">\n${s.text}\n</pasted_text>`)
              .join('\n\n')
          : '';
      const baseText =
        trimmed && joinedSnippets
          ? `${trimmed}\n\n${joinedSnippets}`
          : trimmed ||
            joinedSnippets ||
            (imgs.length > 0
              ? t('managed.orb.imagePromptFallback')
              : t('managed.orb.filePromptFallback'));
      const finalPromptText =
        attachedPaths.length > 0
          ? `${baseText}\n\n[Workspace input files: ${attachedPaths.join(', ')}]`
          : baseText;

      // Launch brief upward-floating delivered bubble feedback right off the capsule/orb, then evaporate
      if (stage !== 'panel') {
        const bubbleId = `sent_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const totalSnippetChars = snippets.reduce((sum, item) => sum + item.charCount, 0);
        const bubbleLabel =
          trimmed ||
          (snippets.length > 0
            ? t('managed.orb.pastedTextChip', { count: formatNumber(totalSnippetChars) })
            : readyFiles.length > 0
              ? readyFiles.map((f) => f.name).join(', ')
              : t('managed.orb.imagePromptFallback'));
        if (typeof window !== 'undefined') {
          if (sentBubbleDeliveredTimerRef.current !== null) {
            window.clearTimeout(sentBubbleDeliveredTimerRef.current);
          }
          if (sentBubbleClearTimerRef.current !== null) {
            window.clearTimeout(sentBubbleClearTimerRef.current);
          }
        }
        setSentBubble({
          id: bubbleId,
          text: bubbleLabel,
          attachmentCount: imgs.length + readyFiles.length + (trimmed ? snippets.length : 0),
          delivered: false,
        });
        if (typeof window !== 'undefined') {
          sentBubbleDeliveredTimerRef.current = window.setTimeout(() => {
            sentBubbleDeliveredTimerRef.current = null;
            setSentBubble((prev) =>
              prev && prev.id === bubbleId ? { ...prev, delivered: true } : prev,
            );
          }, 180);
          sentBubbleClearTimerRef.current = window.setTimeout(() => {
            sentBubbleClearTimerRef.current = null;
            setSentBubble((prev) => (prev && prev.id === bubbleId ? null : prev));
          }, 1050);
        }
      }

      void onSendPrompt(finalPromptText, resolvedMode, {
        sessionId: session?.id ?? null,
        ...(imgs.length > 0 ? { images: imgs } : {}),
      });
      if (
        bootstrapPhase === 'abyss' &&
        resolveBootstrapCapsuleSubmitAction({ liveVoiceActive: liveVoice.active }) ===
          'prompt_and_exit_abyss'
      ) {
        onCompleteVoiceBootstrap?.();
      }
    },
    [
      bootstrapPhase,
      clearAttachments,
      configured,
      draft,
      hasFailedAttachments,
      hasUploadingFiles,
      isRunning,
      latestAssistantMsg?.id,
      liveVoice,
      onCompleteVoiceBootstrap,
      onOpenAgentSettings,
      onSendPrompt,
      pendingFiles,
      pendingImages,
      pendingSnippets,
      session,
      stage,
      t,
    ],
  );

  const handleSubmit = useCallback(
    (ev?: React.SubmitEvent<HTMLFormElement>) => {
      ev?.preventDefault();
      submitWithMode();
    },
    [submitWithMode],
  );

  const effectiveRail = useMemo<SpiritOrbRailPosition>(
    () => (isBootstrapActive ? { edge: 'bottom', ratio: 0.5 } : rail),
    [isBootstrapActive, rail],
  );

  const safePoint = useMemo(
    () => resolveSafeRailPoint(effectiveRail, viewport, { topIslandVisible: topBannerVisible }),
    [effectiveRail, topBannerVisible, viewport],
  );

  // Report occupied floating rect (including resting `62×62` Spirit Orb!) so `100vw × 100vh`
  // full-screen Spatial Overview Canvas `Fit All` always clears the Orb cleanly.
  useLayoutEffect(() => {
    if (!onObstacleRectChange) return;
    if (!visible || isOnboardingHero) {
      onObstacleRectChange(null);
      return;
    }
    if (stage === 'orb' && !pendingQuestion) {
      const restingHalfW =
        configured && !isBootstrapActive && !effectiveLiveVoiceActive ? 77 : ORB_RADIUS_PX;
      onObstacleRectChange({
        left: Math.round(safePoint.x - restingHalfW),
        top: Math.round(safePoint.y - ORB_RADIUS_PX),
        right: Math.round(safePoint.x + restingHalfW),
        bottom: Math.round(safePoint.y + ORB_RADIUS_PX),
      });
      return;
    }
    const el = rootRef.current;
    if (!el) {
      onObstacleRectChange(null);
      return;
    }
    const syncRect = () => {
      const bounds = el.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) {
        onObstacleRectChange({
          left: Math.round(safePoint.x - ORB_RADIUS_PX),
          top: Math.round(safePoint.y - ORB_RADIUS_PX),
          right: Math.round(safePoint.x + ORB_RADIUS_PX),
          bottom: Math.round(safePoint.y + ORB_RADIUS_PX),
        });
        return;
      }
      onObstacleRectChange({
        left: Math.round(bounds.left),
        top: Math.round(bounds.top),
        right: Math.round(bounds.right),
        bottom: Math.round(bounds.bottom),
      });
    };
    syncRect();
    const onTransitionEnd = () => syncRect();
    el.addEventListener('transitionend', onTransitionEnd);
    const settleTimer =
      typeof window !== 'undefined' ? window.setTimeout(syncRect, 260) : null;
    const ro =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncRect) : null;
    if (ro) {
      ro.observe(el);
      const shellEl = el.querySelector('.hi0-spirit-shell');
      if (shellEl) ro.observe(shellEl);
    }
    return () => {
      el.removeEventListener('transitionend', onTransitionEnd);
      if (settleTimer !== null && typeof window !== 'undefined') {
        window.clearTimeout(settleTimer);
      }
      ro?.disconnect();
    };
  }, [
    configured,
    effectiveLiveVoiceActive,
    isBootstrapActive,
    isOnboardingHero,
    onObstacleRectChange,
    pendingQuestion,
    rail.edge,
    rail.ratio,
    safePoint.x,
    safePoint.y,
    stage,
    viewport.height,
    viewport.width,
    visible,
  ]);

  const handleOrbPointerDown = (ev: React.PointerEvent<HTMLButtonElement>) => {
    if (ev.button !== 0) return;
    if (Date.now() < orbVoiceGuardUntilRef.current) {
      return;
    }
    handledOrbClickByPointerRef.current = false;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    // Pre-acquire macOS CoreAudio mic stream on pointerdown (~150-250ms before click release)
    // so opening syllables spoken right after clicking are never clipped; cancelled immediately on drag.
    if (
      !effectiveLiveVoiceActive &&
      configured &&
      !onToggleLiveVoice &&
      resolveOrbPrimaryAction({
        effectiveLiveVoiceActive,
        isBootstrapActive,
        configured,
        orbDefaultInteraction,
      }) === 'toggle-voice'
    ) {
      liveVoice.prewarmMic();
    }
    dragStateRef.current = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      originCenterX: safePoint.x,
      originCenterY: safePoint.y,
      moved: false,
    };
  };

  const handleOrbPointerMove = (ev: React.PointerEvent<HTMLButtonElement>) => {
    if (isAbyssOrRevealing) return;
    const st = dragStateRef.current;
    if (!st || st.pointerId !== ev.pointerId) return;
    const dx = ev.clientX - st.startX;
    const dy = ev.clientY - st.startY;
    if (!st.moved && Math.hypot(dx, dy) < 6) return;
    if (!st.moved) {
      liveVoice.cancelPrewarmMic();
    }
    st.moved = true;
    setDragOffset({ x: dx, y: dy });
  };

  const handleOrbPointerUp = (ev: React.PointerEvent<HTMLButtonElement>) => {
    const st = dragStateRef.current;
    if (!st || st.pointerId !== ev.pointerId) return;
    dragStateRef.current = null;
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    }
    if (!st.moved) {
      handledOrbClickByPointerRef.current = true;
      setDragOffset(null);
      if (Date.now() >= orbVoiceGuardUntilRef.current) {
        handleOrbPrimaryAction();
      }
      return;
    }
    handledOrbClickByPointerRef.current = true;
    const dropX = st.originCenterX + (ev.clientX - st.startX);
    const dropY = st.originCenterY + (ev.clientY - st.startY);
    const currentVp = getViewportSize();
    setViewport(currentVp);
    const snapped = snapPointToMagneticAnchor(dropX, dropY, currentVp, {
      topIslandVisible: topBannerVisible,
    });
    setRail(snapped.rail);
    writePersistedRail(snapped.rail, snapped.anchor);
    setDragOffset(null);
  };

  const handleOrbPointerCancel = () => {
    liveVoice.cancelPrewarmMic();
    dragStateRef.current = null;
    setDragOffset(null);
  };

  const handleOrbClick = (ev: React.MouseEvent<HTMLButtonElement>) => {
    const handledByPointer = handledOrbClickByPointerRef.current;
    handledOrbClickByPointerRef.current = false;
    if (
      !shouldOrbClickToggleVoice({
        detail: ev.detail,
        handledByPointer,
        nowMs: Date.now(),
        guardUntilMs: orbVoiceGuardUntilRef.current,
        documentHidden: typeof document !== 'undefined' ? document.hidden : false,
        liveVoiceActive: effectiveLiveVoiceActive,
        allowPointerClick: isAbyssOrRevealing,
      })
    ) {
      return;
    }
    handleOrbPrimaryAction();
  };

  const showOverheadSidecarCard =
    !isOnboardingHero &&
    stage !== 'panel' &&
    Boolean(latestSidecar && latestSidecar.queryId !== dismissedSidecarId) &&
    !(effectiveBackdropOccluded && latestSidecar?.status === 'completed');

  const { announce } = useLiveAnnouncer();
  const lastAnnouncedSidecarKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!showOverheadSidecarCard || !latestSidecar) {
      if (!latestSidecar) {
        lastAnnouncedSidecarKeyRef.current = null;
      }
      return;
    }

    if (latestSidecar.status === 'failed') {
      const key = `${latestSidecar.queryId}:failed`;
      if (lastAnnouncedSidecarKeyRef.current === key) return;
      lastAnnouncedSidecarKeyRef.current = key;
      announce(latestSidecar.error || t('managed.status.error'), {
        politeness: 'assertive',
        dedupeKey: `sidecar:error:${latestSidecar.queryId}`,
      });
      return;
    }

    const trimmedAnswer = latestSidecar.answer?.trim() ?? '';
    if (latestSidecar.status === 'completed' && trimmedAnswer) {
      const key = `${latestSidecar.queryId}:completed`;
      if (lastAnnouncedSidecarKeyRef.current === key) return;
      lastAnnouncedSidecarKeyRef.current = key;
      announce(trimmedAnswer, {
        politeness: 'polite',
        dedupeKey: `sidecar:answer:${latestSidecar.queryId}`,
      });
    }
  }, [
    announce,
    latestSidecar?.answer,
    latestSidecar?.error,
    latestSidecar?.queryId,
    latestSidecar?.status,
    showOverheadSidecarCard,
    t,
  ]);

  const showCapsuleAttachments =
    stage === 'capsule' &&
    (pendingImages.length > 0 || pendingFiles.length > 0 || pendingSnippets.length > 0);

  const [liveWorkingStartedAt, setLiveWorkingStartedAt] = useState<number | null>(null);
  useEffect(() => {
    if (!liveVoiceWorking) {
      setLiveWorkingStartedAt(null);
      return;
    }
    setLiveWorkingStartedAt((prev) => prev ?? liveReflexTool?.startedAt ?? Date.now());
  }, [liveReflexTool?.startedAt, liveVoiceWorking]);

  const showTextOverheadThinkingPill =
    !effectiveLiveVoiceActive &&
    !ephemeralReply &&
    !sentBubble &&
    !showOverheadSidecarCard &&
    Boolean(activeTurnTrack || pendingLocalSubmit) &&
    (isRunning || Boolean(pendingLocalSubmit));

  const showLiveOverheadThinkingPill =
    liveVoiceWorking && !ephemeralReply && !showOverheadSidecarCard;

  // Replaced by the unified stage/window AgentPointerOverlay cursor so the bottom Spirit Orb
  // stays clean without a redundant gray status capsule floating overhead.
  const showOverheadThinkingPill = false;
  void showTextOverheadThinkingPill;
  void showLiveOverheadThinkingPill;
  void suppressOverheadThinkingPill;

  const thinkingStartedAt =
    pendingLocalSubmit?.submittedAt ??
    activeTurnTrack?.startedAt ??
    (liveReflexRunning ? liveReflexTool?.startedAt : null) ??
    liveWorkingStartedAt ??
    null;

  // Clear `sentBubble` early as soon as reply tokens begin streaming so output feels instantaneous
  useEffect(() => {
    if (!sentBubble) return;
    if (ephemeralReply) {
      if (typeof window !== 'undefined') {
        if (sentBubbleDeliveredTimerRef.current !== null) {
          window.clearTimeout(sentBubbleDeliveredTimerRef.current);
          sentBubbleDeliveredTimerRef.current = null;
        }
        if (sentBubbleClearTimerRef.current !== null) {
          window.clearTimeout(sentBubbleClearTimerRef.current);
          sentBubbleClearTimerRef.current = null;
        }
      }
      setSentBubble(null);
    }
  }, [ephemeralReply, sentBubble]);

  // Lightweight 1Hz elapsed clock ONLY while the overhead thinking pill is visible
  useEffect(() => {
    if (!showOverheadThinkingPill || typeof window === 'undefined') return;
    setThinkingClockMs(Date.now());
    const timer = window.setInterval(() => setThinkingClockMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [showOverheadThinkingPill]);

  const resolvedVoiceSessionId =
    voiceSessionId !== undefined ? voiceSessionId : (session?.id ?? null);

  const voiceRuntimeBridgeNode = voiceRuntimeMounted ? (
    <Suspense fallback={null}>
      <VoiceRuntimeBridge
        sessionId={resolvedVoiceSessionId}
        configured={configured}
        onOpenAgentSettings={onOpenAgentSettings}
        onDesktopSpawned={onLiveDesktopSpawned}
        controllerRef={voiceControllerRef}
        preUnlockedAudioCtxRef={preUnlockedAudioCtxRef}
        onStateChange={setLiveVoiceState}
        onReady={handleVoiceBridgeReady}
        visible={visible}
        ambientProps={{
          active: effectiveLiveVoiceActive && !isAbyssOrRevealing,
          status: effectiveLiveVoiceStatus,
          voiceLevel: controlledVoiceLevel,
          voiceLevelChannel: liveVoiceLevelChannel,
          originX: safePoint.x + (dragOffset?.x ?? 0),
          originY:
            bootstrapPhase === 'abyss'
              ? Math.round(viewport.height * 0.5)
              : safePoint.y + (dragOffset?.y ?? 0),
          anchor: safePoint.anchor,
          wakePulseSeq: voiceWakePulseSeq,
          docTheme: isAbyssOrRevealing ? 'dark' : docTheme,
          usePortal: useSubtitlePortal,
        }}
        subtitleProps={
          visible
            ? {
                active: effectiveLiveVoiceActive,
                style: bootstrapSubtitleStyle,
                docTheme: isAbyssOrRevealing ? 'dark' : docTheme,
                wallpaperTone: isAbyssOrRevealing ? 'dark' : wallpaperTone,
                backdropOccluded: isAbyssOrRevealing ? false : effectiveBackdropOccluded,
                ...controlledSubtitleOverrides,
                topBannerVisible: isAbyssOrRevealing ? false : topBannerVisible,
                hiddenByTopPopover: isAbyssOrRevealing ? false : subtitleSuppressed,
                orbAnchor: safePoint.anchor,
                companionOpen: isAbyssOrRevealing ? false : companionOpen,
                companionSide,
                extraBottomOffsetPx:
                  showOverheadThinkingPill &&
                  effectiveLiveVoiceActive &&
                  safePoint.verticalZone === 'bottom'
                    ? 40
                    : 0,
                usePortal: useSubtitlePortal,
              }
            : {
                active: effectiveLiveVoiceActive,
                style: effectiveSubtitleStyle,
                docTheme,
                wallpaperTone,
                backdropOccluded: effectiveBackdropOccluded,
                ...controlledSubtitleOverrides,
                topBannerVisible,
                hiddenByTopPopover: subtitleSuppressed,
                orbAnchor: safePoint.anchor,
                companionOpen,
                companionSide,
                usePortal: useSubtitlePortal,
              }
        }
      />
    </Suspense>
  ) : null;

  const activeTextReceipt = useMemo(() => {
    // When converged text interaction lives in the Right IM Venue, NEVER pop a floating truncated
    // top text banner over the desktop or drawer — text replies live cleanly in the IM stream.
    if (onOpenTextVenue) {
      return null;
    }
    if (showOverheadSidecarCard && latestSidecar) {
      const isErr = latestSidecar.status === 'failed';
      const raw = isErr
        ? latestSidecar.error || t('managed.status.error')
        : latestSidecar.answer?.trim() || t('managed.stage.thinking');
      const formatted = isErr ? { text: raw, truncated: false } : formatSubtitleReceiptText(raw);
      if (!formatted.text) return null;
      return {
        kind: 'sidecar' as const,
        key: `sidecar:${latestSidecar.queryId}`,
        text: formatted.text,
        truncated: formatted.truncated,
        streaming: latestSidecar.status !== 'completed' && latestSidecar.status !== 'failed',
        error: isErr,
        onDismiss: () => {
          setDismissedSidecarId(latestSidecar.queryId);
          onDismissSidecar?.(latestSidecar.queryId);
        },
      };
    }
    if (ephemeralReply) {
      const formatted = ephemeralReply.error
        ? { text: ephemeralReply.text, truncated: false }
        : formatSubtitleReceiptText(ephemeralReply.text);
      if (!formatted.text) return null;
      return {
        kind: 'reply' as const,
        key: ephemeralReply.key,
        text: formatted.text,
        truncated: formatted.truncated,
        streaming: ephemeralReply.streaming,
        error: ephemeralReply.error,
        onDismiss: () => setDismissedReplyKey(ephemeralReply.key),
      };
    }
    return null;
  }, [ephemeralReply, latestSidecar, onDismissSidecar, onOpenTextVenue, showOverheadSidecarCard, t]);

  if (!visible) {
    return voiceRuntimeBridgeNode;
  }

  const panelSide = safePoint.panelSide;

  const capsuleWidth = Math.min(520, Math.max(280, viewport.width - 32));
  const capsuleLeft =
    safePoint.horizontalAlign === 'left'
      ? ORB_EDGE_MARGIN_PX
      : safePoint.horizontalAlign === 'right'
        ? Math.max(16, viewport.width - capsuleWidth - ORB_EDGE_MARGIN_PX)
        : clampNum(
            safePoint.x - capsuleWidth / 2,
            16,
            Math.max(16, viewport.width - capsuleWidth - 16),
          );
  const capsuleStyle: React.CSSProperties =
    safePoint.verticalZone === 'bottom'
      ? {
          left: `${Math.round(capsuleLeft)}px`,
          bottom: `${ORB_EDGE_MARGIN_PX}px`,
        }
      : {
          left: `${Math.round(capsuleLeft)}px`,
          top: `${ORB_TOP_CLEARANCE_PX}px`,
        };

  const magneticSnapTargets =
    stage === 'orb' && dragOffset
      ? resolveMagneticAnchorPoints(viewport, { topIslandVisible: topBannerVisible })
      : null;
  const activeSnapAnchor =
    stage === 'orb' && dragOffset
      ? snapPointToMagneticAnchor(
          safePoint.x + dragOffset.x,
          safePoint.y + dragOffset.y,
          viewport,
          { topIslandVisible: topBannerVisible },
        ).anchor
      : null;

  // Anchor-invariant dock coordinates: identical across `orb` and `capsule` stages so
  // clicking the keyboard trigger never shifts `.hi0-spirit-dock` horizontally or swaps `top` <-> `bottom`.
  const dockAnchorStyle: React.CSSProperties = (() => {
    const horizontal: React.CSSProperties =
      safePoint.horizontalAlign === 'left'
        ? { left: `${Math.round(Math.max(ORB_EDGE_MARGIN_PX, safePoint.x - ORB_RADIUS_PX))}px` }
        : safePoint.horizontalAlign === 'right'
          ? {
              right: `${Math.round(Math.max(ORB_EDGE_MARGIN_PX, viewport.width - safePoint.x - ORB_RADIUS_PX))}px`,
            }
          : {
              left: `${Math.round(
                clampNum(
                  safePoint.x,
                  capsuleWidth / 2 + 16,
                  Math.max(capsuleWidth / 2 + 16, viewport.width - capsuleWidth / 2 - 16),
                ),
              )}px`,
            };
    const vertical: React.CSSProperties =
      safePoint.verticalZone === 'bottom'
        ? {
            bottom: `${Math.round(Math.max(ORB_EDGE_MARGIN_PX, viewport.height - safePoint.y - ORB_RADIUS_PX))}px`,
          }
        : {
            top: `${Math.round(Math.max(ORB_TOP_CLEARANCE_PX, safePoint.y - ORB_RADIUS_PX))}px`,
          };
    return { ...horizontal, ...vertical };
  })();

  const dockPositionStyle: React.CSSProperties | undefined =
    isOnboardingHero && onboardingHeroSlot
      ? {
          left: `${Math.round(onboardingHeroSlot.centerX - ORB_RADIUS_PX)}px`,
          top: `${Math.round(onboardingHeroSlot.centerY - ORB_RADIUS_PX)}px`,
        }
      : dockAnchorStyle;

  const activeHumanToolName =
    runningTool?.toolName || heartbeat?.activeToolName || liveEffectiveToolName;
  const baseHumanActivityLabel = formatManagedActivityLabel(activeHumanToolName, t);
  const liveActivityDetail =
    liveReflexRunning && liveReflexTool?.detail ? liveReflexTool.detail : null;
  const humanActivityLabel = liveActivityDetail
    ? `${baseHumanActivityLabel} · ${liveActivityDetail}`
    : baseHumanActivityLabel;
  const thinkingElapsedSec =
    showOverheadThinkingPill && thinkingStartedAt
      ? Math.max(0, Math.floor((thinkingClockMs - thinkingStartedAt) / 1000))
      : 0;

  const bubbleLiftDir = safePoint.verticalZone === 'top' ? -1 : 1;

  const microKeyboardSide: 'left' | 'right' =
    safePoint.horizontalAlign === 'right' ? 'left' : 'right';

  const showBootstrapProgressRing =
    bootstrapPhase === 'abyss' &&
    !bootstrapRuntimeReady &&
    (bootstrapFirstTurnDone ||
      bootstrapSkipLiveVoice ||
      Boolean(visibleVoiceError) ||
      bootstrapVoiceFallbackReady);
  const clampedBootstrapPercent = Math.max(
    4,
    Math.min(99, Math.round(bootstrapRuntimePercent || 0)),
  );
  const ringRadius = 35;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashOffset = ringCircumference * (1 - clampedBootstrapPercent / 100);

  const readyAttachmentCount =
    pendingImages.length +
    pendingFiles.filter((f) => !f.uploading).length +
    pendingSnippets.length;
  const canSubmitComposer =
    configured &&
    !pendingFiles.some((f) => f.uploading) &&
    (draft.trim().length > 0 || readyAttachmentCount > 0);

  const shellTransformOrigin = `${safePoint.horizontalAlign} ${safePoint.verticalZone === 'top' ? 'top' : 'bottom'}`;

  const renderNativeCapsuleForm = () => (
    <m.form
      key="spirit-capsule"
      className="hi0-spirit-capsule hi0-spirit-capsule--m3 arc-ui"
      data-hi0-scope="dark-obsidian"
      data-hi0-theme="dark"
      style={{ transformOrigin: shellTransformOrigin }}
      onSubmit={handleSubmit}
      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.94, y: 6 }}
      animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
      exit={
        reducedMotion
          ? { opacity: 0, transition: { duration: 0.08 } }
          : { opacity: 0, scale: 0.94, y: 6, transition: { duration: 0.12, ease: [0.4, 0, 1, 1] } }
      }
      transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
    >
      <div className="hi0-spirit-capsule__well">
        {configured ? (
          <Textarea
            ref={attachCapsuleInputRef}
            label={t('managed.orb.askPlaceholder')}
            hideLabel
            rows={1}
            className="hi0-spirit-capsule__input"
            value={draft}
            onFocus={() => setComposerFocused(true)}
            onBlur={() => setComposerFocused(false)}
            onChange={(ev) => {
              const nextVal = ev.target.value;
              if (
                Date.now() < suppressNextLineBreakUntilRef.current &&
                /^[\r\n]+$/.test(nextVal)
              ) {
                return;
              }
              setDraft(nextVal);
            }}
            onBeforeInput={(ev) => {
              if (
                Date.now() < suppressNextLineBreakUntilRef.current &&
                (ev.data === '\n' || ev.data === '\r' || ev.data === null)
              ) {
                ev.preventDefault();
              }
            }}
            onCompositionEnd={handleCompositionEnd}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && !ev.shiftKey) {
                ev.preventDefault();
                if (isImeConfirmKeyDown(ev)) {
                  return;
                }
                suppressNextLineBreakUntilRef.current = Date.now() + 120;
                handleSubmit();
              }
            }}
            onPaste={handlePaste}
            placeholder={
              isRunning ? t('managed.orb.runningPlaceholder') : t('managed.orb.askPlaceholder')
            }
            aria-label={t('managed.orb.askPlaceholder')}
          />
        ) : (
          <ChromeButton
            type="button"
            className="hi0-spirit-capsule__unconfigured"
            onClick={onOpenAgentSettings}
          >
            <Settings size={14} aria-hidden="true" />
            <span>{t('managed.stage.connectModelHint')}</span>
          </ChromeButton>
        )}
      </div>

      <div className="hi0-spirit-capsule__bar">
        <div className="hi0-spirit-capsule__bar-left">
          {configured ? (
            <ChromeButton
              type="button"
              className="hi0-spirit-capsule__add-btn"
              onClick={() => fileInputRef.current?.click()}
              aria-label={t('managed.orb.attachFile')}
              title={t('managed.orb.attachFile')}
            >
              <Plus size={16} strokeWidth={2} aria-hidden="true" />
            </ChromeButton>
          ) : null}
        </div>

        <div className="hi0-spirit-capsule__bar-right">
          {configured ? (
            <ChromeButton
              type="button"
              className="hi0-spirit-capsule__voice-btn"
              data-action="switch-to-voice"
              aria-label={t('managed.orb.switchToVoiceAria')}
              title={t('managed.orb.switchToVoiceAria')}
              onClick={() => {
                preUnlockAudioContext(preUnlockedAudioCtxRef);
                capsuleInputRef.current?.blur();
                setStage('orb');
                if (!effectiveLiveVoiceActive) {
                  handleToggleVoice();
                }
              }}
            >
              <Mic size={15} strokeWidth={1.9} aria-hidden="true" />
            </ChromeButton>
          ) : null}

          {configured && isRunning ? (
            <ChromeButton
              type="button"
              className="hi0-spirit-capsule__stop-btn hi0-spirit-capsule__stop-btn--pill"
              onClick={() => void onCancel()}
              aria-label={t('managed.stage.stop')}
              title={t('managed.stage.stop')}
            >
              <Square size={10} fill="currentColor" aria-hidden="true" />
              <span>{t('managed.stage.stop')}</span>
            </ChromeButton>
          ) : null}

          {configured && (!isRunning || canSubmitComposer) ? (
            <ChromeButton
              type="submit"
              className="hi0-spirit-capsule__send-btn"
              data-ready={canSubmitComposer ? 'true' : 'false'}
              disabled={!canSubmitComposer}
              aria-label={t('managed.stage.run')}
              title={t('managed.stage.run')}
            >
              <ArrowUp size={16} strokeWidth={2.3} aria-hidden="true" />
            </ChromeButton>
          ) : null}
        </div>
      </div>
    </m.form>
  );

  const textReceiptDockBottom = effectiveBackdropOccluded && safePoint.verticalZone === 'bottom';
  const textReceiptStyle: React.CSSProperties = textReceiptDockBottom
    ? { bottom: stage === 'capsule' ? '128px' : '82px' }
    : {
        top: `${
          safePoint.anchor === 'top-center'
            ? 132
            : topBannerVisible
              ? 70
              : effectiveBackdropOccluded
                ? 16
                : 54
        }px`,
      };
  const textReceiptPalette = resolveSubtitleDisplayPalette(effectiveSubtitleStyle, docTheme, {
    wallpaperTone,
    backdropOccluded: effectiveBackdropOccluded,
  });
  const textReceiptFontSizePx = effectiveBackdropOccluded
    ? Math.min(effectiveSubtitleStyle.fontSizePx, 20)
    : effectiveSubtitleStyle.fontSizePx;

  const textReceiptNode = activeTextReceipt ? (
    <div
      className="hi0-spirit-text-receipt"
      data-occluded={effectiveBackdropOccluded ? 'true' : undefined}
      data-placement={textReceiptDockBottom ? 'bottom' : 'top'}
      data-tone={
        textReceiptPalette.scrimTone !== 'none'
          ? textReceiptPalette.scrimTone
          : (wallpaperTone ?? docTheme)
      }
      data-streaming={activeTextReceipt.streaming ? 'true' : undefined}
      data-error={activeTextReceipt.error ? 'true' : undefined}
      role={activeTextReceipt.error ? 'alert' : 'region'}
      aria-label={t('managed.receipt.regionAria')}
      style={textReceiptStyle}
      onPointerEnter={() => setReplyHovered(true)}
      onPointerLeave={() => setReplyHovered(false)}
      onFocus={() => setReplyHovered(true)}
      onBlur={() => setReplyHovered(false)}
    >
      <div className="hi0-spirit-text-receipt__pill">
        <p
          className="hi0-spirit-text-receipt__text"
          style={{
            fontSize: `${textReceiptFontSizePx}px`,
            ...(activeTextReceipt.error
              ? {}
              : {
                  color: textReceiptPalette.primaryColor,
                  textShadow: textReceiptPalette.textShadow,
                }),
          }}
        >
          {activeTextReceipt.text}
        </p>
        {activeTextReceipt.truncated && !activeTextReceipt.streaming && session?.id ? (
          <ChromeButton
            type="button"
            className="hi0-spirit-text-receipt__more"
            onClick={() => {
              activeTextReceipt.onDismiss();
              onOpenFullActivitySession(session.id);
            }}
          >
            {t('managed.receipt.viewDetails')}
          </ChromeButton>
        ) : null}
        <ChromeButton
          type="button"
          className="hi0-spirit-text-receipt__close"
          aria-label={t('common.close')}
          onClick={activeTextReceipt.onDismiss}
        >
          <X size={12} aria-hidden="true" />
        </ChromeButton>
      </div>
    </div>
  ) : null;

  return (
    <>
      {/* Lazy Live Voice runtime + Full-Viewport Ambient Overlay & Independent Frameless Subtitles */}
      {voiceRuntimeBridgeNode}

      {/* Unified Frameless Top Subtitle Receipt for Text Mode (mirrors Live Voice subtitles, zero chatbox) */}
      {textReceiptNode
        ? useSubtitlePortal && typeof document !== 'undefined' && document.body
          ? createPortal(textReceiptNode, document.body)
          : textReceiptNode
        : null}

      {/* Act 2 (`abyss`) bottom controls: pure distraction-free voice stage by default (`[ ⌨ ]  进入桌面`), expanding on demand into the exact unified `.hi0-spirit-capsule` */}
      {(bootstrapPhase === 'abyss' || bootstrapPhase === 'revealing') && stage === 'orb' ? (
        <div
          className="hi0-spirit-dock hi0-spirit-dock--abyss-capsule"
          data-stage="capsule"
          data-abyss-capsule={bootstrapPhase === 'revealing' ? 'exiting' : 'open'}
          data-hi0-theme="dark"
          style={capsuleStyle}
          aria-hidden={bootstrapPhase === 'revealing' ? 'true' : undefined}
        >
          {showBootstrapProgressRing ? (
            <div className="hi0-spirit-bootstrap-status" role="status" aria-live="polite">
              {t('onboarding.voice.runtimePreparing', { percent: clampedBootstrapPercent })}
            </div>
          ) : null}
          {abyssComposerOpen ? (
            <section
              className="hi0-spirit-shell hi0-spirit-shell--capsule"
              data-stage="capsule"
              data-tone="dark"
              style={{ borderRadius: 24 }}
              aria-label={t('managed.orb.askPlaceholder')}
            >
              {renderNativeCapsuleForm()}
            </section>
          ) : null}
          <div className="hi0-spirit-abyss-actions">
            {!abyssComposerOpen ? (
              <ChromeButton
                type="button"
                className="hi0-spirit-abyss-kbd-btn"
                data-action="open-abyss-composer"
                aria-label={t('managed.orb.typeTriggerAria')}
                title={t('managed.orb.typeTriggerAria')}
                onClick={() => {
                  pendingCapsuleFocusRef.current = true;
                  setAbyssComposerOpen(true);
                  if (capsuleInputRef.current) {
                    requestAnimationFrame(() => focusCapsuleInput(true));
                  }
                }}
              >
                <Keyboard size={15} strokeWidth={1.85} aria-hidden="true" />
              </ChromeButton>
            ) : null}
            {onCompleteVoiceBootstrap || onAbortVoiceBootstrapToOnboarding ? (
              <ChromeButton
                type="button"
                className="hi0-spirit-bootstrap-exit"
                onClick={handleBootstrapExitAction}
              >
                {t('onboarding.voice.continueToDesktop')}
              </ChromeButton>
            ) : null}
          </div>
        </div>
      ) : null}

      {magneticSnapTargets ? (
        <div className="hi0-spirit-snap-guides" aria-hidden="true">
          {magneticSnapTargets.map((target) => (
            <span
              key={target.anchor}
              className="hi0-spirit-snap-target"
              data-anchor={target.anchor}
              data-nearest={String(target.anchor === activeSnapAnchor)}
              style={{
                left: `${Math.round(target.x - ORB_RADIUS_PX)}px`,
                top: `${Math.round(target.y - ORB_RADIUS_PX)}px`,
              }}
            />
          ))}
        </div>
      ) : null}

      <div
        ref={rootRef}
        className="hi0-spirit-dock"
        data-stage={stage}
        data-above-overlay={aboveOverlay ? 'true' : undefined}
        data-onboarding-hero={isOnboardingHero ? 'true' : undefined}
        data-bootstrap-phase={bootstrapPhase !== 'inactive' ? bootstrapPhase : undefined}
        data-configured={configured ? 'true' : 'false'}
        data-edge={effectiveRail.edge}
        data-anchor={safePoint.anchor}
        data-vzone={safePoint.verticalZone}
        data-halign={safePoint.horizontalAlign}
        data-panel-side={panelSide}
        data-dragging={Boolean(dragOffset)}
        data-live-voice={effectiveLiveVoiceActive ? 'true' : undefined}
        style={dockPositionStyle}
        aria-hidden={isOnboardingHero ? 'true' : undefined}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hi0-spirit-dock__file-input"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(ev) => {
            if (ev.target.files && ev.target.files.length > 0) {
              ingestIncomingFiles(ev.target.files);
              ev.target.value = '';
            }
          }}
        />

        {fileDropActive ? (
          <div
            className="hi0-spirit-drop-banner"
            data-placement={safePoint.verticalZone === 'top' ? 'bottom' : 'top'}
            role="status"
          >
            <Paperclip size={13} aria-hidden="true" />
            <span>{t('managed.orb.dropHint')}</span>
          </div>
        ) : stage === 'orb' && (pendingFiles.length > 0 || pendingImages.length > 0) ? (
          <div
            className="hi0-spirit-drop-banner hi0-spirit-drop-banner--staged"
            data-placement={safePoint.verticalZone === 'top' ? 'bottom' : 'top'}
            role="status"
          >
            <FileText size={12.5} aria-hidden="true" />
            <span>
              {t('managed.orb.stagedInWorkspace', {
                count: pendingFiles.length + pendingImages.length,
              })}
            </span>
            <ChromeButton
              type="button"
              className="hi0-spirit-drop-banner__clear"
              aria-label={t('common.close')}
              onClick={() => {
                clearAttachments();
              }}
            >
              <X size={11} aria-hidden="true" />
            </ChromeButton>
          </div>
        ) : null}

        {/* Blocking human-in-the-loop question card above resting Orb or unified Capsule when `ask_user_question` fires */}
        {!isOnboardingHero && (stage === 'orb' || stage === 'capsule') && pendingQuestion ? (
          <div
            className="hi0-spirit-dock__orb-question"
            data-placement={safePoint.verticalZone === 'top' ? 'bottom' : 'top'}
            data-halign={safePoint.horizontalAlign}
          >
            <ManagedQuestionCard
              request={pendingQuestion}
              onAnswer={(reqId, answers) => onAnswerQuestion(reqId, answers, 'answered')}
              onDecline={(reqId) => onAnswerQuestion(reqId, {}, 'declined')}
            />
          </div>
        ) : null}

        {/* One-click audio unlock CTA when browser autoplay policy blocks remote WebRTC playback */}
        {stage === 'orb' && effectiveLiveVoiceActive && effectivePlaybackBlocked && !dragOffset ? (
          <div
            className="hi0-spirit-dock__voice-alert hi0-spirit-dock__voice-alert--audio-unlock"
            data-placement={safePoint.verticalZone === 'top' ? 'bottom' : 'top'}
            data-halign={safePoint.horizontalAlign}
            role="alert"
          >
            <span className="hi0-spirit-dock__voice-alert-text">
              {t('managed.voice.audioBlockedHint')}
            </span>
            <ChromeButton
              type="button"
              className="hi0-spirit-live-caption__cta"
              onClick={handleResumeBlockedAudio}
            >
              {t('managed.voice.enableAudio')}
            </ChromeButton>
          </div>
        ) : null}

        {/* Hardware mic/key error toast ONLY when voice connection failed (visible across orb & capsule dock stages) */}
        {!effectiveLiveVoiceActive && visibleVoiceError && !dragOffset ? (
          <div
            className="hi0-spirit-dock__voice-alert"
            data-placement={safePoint.verticalZone === 'top' ? 'bottom' : 'top'}
            data-halign={safePoint.horizontalAlign}
            role="alert"
          >
            <span className="hi0-spirit-dock__voice-alert-text">{visibleVoiceError}</span>
            {liveVoice.errorCode === 'gemini_api_key_required' ? (
              <ChromeButton
                type="button"
                className="hi0-spirit-live-caption__cta"
                onClick={onOpenAgentSettings}
              >
                {t('managed.voice.configureKey')}
              </ChromeButton>
            ) : (
              <>
                <ChromeButton
                  type="button"
                  className="hi0-spirit-live-caption__cta"
                  onClick={handleToggleVoice}
                >
                  {t('managed.voice.retry')}
                </ChromeButton>
                {isBootstrapActive &&
                (onCompleteVoiceBootstrap || onAbortVoiceBootstrapToOnboarding) ? (
                  <ChromeButton
                    type="button"
                    className="hi0-spirit-live-caption__cta"
                    onClick={handleBootstrapExitAction}
                  >
                    {t('onboarding.voice.continueToDesktop')}
                  </ChromeButton>
                ) : null}
                <ChromeButton
                  type="button"
                  className="hi0-spirit-live-caption__mute"
                  aria-label={t('common.close')}
                  onClick={() => setDismissedVoiceError(visibleVoiceError)}
                >
                  <X size={12} aria-hidden="true" />
                </ChromeButton>
              </>
            )}
          </div>
        ) : null}

        {/* Weightless Overhead Stack: Staged Attachments & Sent Bubble */}
        {showOverheadThinkingPill ||
        showCapsuleAttachments ||
        (sentBubble && stage !== 'panel') ? (
          <div
            className="hi0-spirit-dock__overhead arc-ui"
            data-hi0-scope="dark-obsidian"
            data-hi0-theme="dark"
            data-placement={safePoint.verticalZone === 'top' ? 'bottom' : 'top'}
            data-halign={safePoint.horizontalAlign}
          >
            <AnimatePresence>
              {showOverheadThinkingPill ? (
                <m.div
                  key="spirit-thinking-pill"
                  className="hi0-spirit-thinking-pill"
                  role="status"
                  aria-live="polite"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: bubbleLiftDir * 6 }}
                  animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: bubbleLiftDir * -4 }}
                  transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                >
                  <span className="hi0-spirit-thinking-pill__dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="hi0-spirit-thinking-pill__label">{humanActivityLabel}</span>
                  {thinkingElapsedSec >= 2 ? (
                    <span className="hi0-spirit-thinking-pill__clock tabular-nums">
                      {formatCompactElapsedClock(thinkingElapsedSec)}
                    </span>
                  ) : null}
                </m.div>
              ) : null}
            </AnimatePresence>

            {showCapsuleAttachments ? (
              <div className="hi0-spirit-capsule__attachments">
                {pendingImages.map((img) => {
                  const isError = img.status === 'error';
                  const isUploading = img.status === 'uploading';
                  if (isError) {
                    return (
                      <span
                        key={img.id}
                        className="hi0-spirit-file-chip hi0-spirit-file-chip--error"
                        data-status="error"
                        data-error="true"
                        title={img.errorMessage}
                      >
                        <AlertTriangle
                          size={11.5}
                          aria-hidden="true"
                          className="hi0-spirit-file-chip__err-icon"
                        />
                        <span className="hi0-spirit-file-chip__name">{img.name}</span>
                        <ChromeButton
                          type="button"
                          className="hi0-spirit-file-chip__retry"
                          aria-label={t('managed.attachment.retryAria', { name: img.name })}
                          onClick={() => retryImage(img.id)}
                        >
                          {t('managed.attachment.retry')}
                        </ChromeButton>
                        <ChromeButton
                          type="button"
                          onClick={() => removeImage(img.id)}
                          aria-label={t('activity.managed.removeAttachmentAria')}
                        >
                          <X size={10} />
                        </ChromeButton>
                      </span>
                    );
                  }
                  return (
                    <span
                      key={img.id}
                      className="hi0-spirit-capsule__img-chip"
                      data-status={img.status}
                      data-uploading={isUploading ? 'true' : undefined}
                      title={img.workspacePath || img.name}
                    >
                      {img.previewUrl ? <img src={img.previewUrl} alt="" /> : null}
                      <ChromeButton
                        type="button"
                        onClick={() => removeImage(img.id)}
                        aria-label={t('activity.managed.removeAttachmentAria')}
                      >
                        <X size={10} />
                      </ChromeButton>
                    </span>
                  );
                })}
                {pendingSnippets.map((snippet) => (
                  <span
                    key={snippet.id}
                    className="hi0-spirit-file-chip hi0-spirit-file-chip--snippet"
                    title={snippet.preview}
                  >
                    <FileText size={11.5} aria-hidden="true" />
                    <span className="hi0-spirit-file-chip__name tabular-nums">
                      {t('managed.orb.pastedTextChip', {
                        count: formatNumber(snippet.charCount),
                      })}
                    </span>
                    <ChromeButton
                      type="button"
                      onClick={() =>
                        setPendingSnippets((prev) => prev.filter((item) => item.id !== snippet.id))
                      }
                      aria-label={t('common.close')}
                    >
                      <X size={10} />
                    </ChromeButton>
                  </span>
                ))}
                {pendingFiles.map((file) => {
                  const isError = file.status === 'error';
                  return (
                    <span
                      key={file.id}
                      className={
                        isError
                          ? 'hi0-spirit-file-chip hi0-spirit-file-chip--error'
                          : 'hi0-spirit-file-chip'
                      }
                      data-status={file.status}
                      data-uploading={file.uploading ? 'true' : undefined}
                      data-error={isError ? 'true' : undefined}
                      title={isError ? file.errorMessage : file.path}
                    >
                      {isError ? (
                        <AlertTriangle
                          size={11.5}
                          aria-hidden="true"
                          className="hi0-spirit-file-chip__err-icon"
                        />
                      ) : (
                        <FileText size={11.5} aria-hidden="true" />
                      )}
                      <span className="hi0-spirit-file-chip__name">{file.name}</span>
                      {isError ? (
                        <ChromeButton
                          type="button"
                          className="hi0-spirit-file-chip__retry"
                          aria-label={t('managed.attachment.retryAria', { name: file.name })}
                          onClick={() => retryFile(file.id)}
                        >
                          {t('managed.attachment.retry')}
                        </ChromeButton>
                      ) : null}
                      <ChromeButton
                        type="button"
                        onClick={() => removeFile(file.id)}
                        aria-label={t('activity.managed.removeAttachmentAria')}
                      >
                        <X size={10} />
                      </ChromeButton>
                    </span>
                  );
                })}
                {hasFailedAttachments ? (
                  <p className="hi0-spirit-attachments__error-caption" role="alert">
                    {failedAttachmentNames.length === 1
                      ? t('managed.attachment.uploadFailedCaption', {
                          name: failedAttachmentNames[0]!,
                        })
                      : t('managed.attachment.uploadFailedCaptionMultiple', {
                          count: failedAttachmentNames.length,
                        })}
                  </p>
                ) : null}
              </div>
            ) : null}

            {/* Upward-floating Sent & Delivered Bubble feedback right off the capsule/orb */}
            <AnimatePresence>
              {sentBubble && stage !== 'panel' ? (
                <m.div
                  key={sentBubble.id}
                  className="hi0-spirit-sent-bubble"
                  data-delivered={sentBubble.delivered ? 'true' : 'false'}
                  role="status"
                  aria-live="polite"
                  aria-label={t('managed.orb.deliveredAria')}
                  initial={
                    reducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, y: bubbleLiftDir * 16, scale: 0.92 }
                  }
                  animate={
                    reducedMotion
                      ? { opacity: 1 }
                      : { opacity: 1, y: 0, scale: 1 }
                  }
                  exit={
                    reducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, y: bubbleLiftDir * -26, scale: 0.96 }
                  }
                  transition={
                    reducedMotion
                      ? { duration: 0.14 }
                      : {
                          y: { type: 'spring', stiffness: 360, damping: 28, mass: 0.72 },
                          scale: { type: 'spring', stiffness: 380, damping: 28, mass: 0.7 },
                          opacity: { duration: 0.24, ease: [0.22, 1, 0.36, 1] },
                        }
                  }
                >
                  <span className="hi0-spirit-sent-bubble__text">{sentBubble.text}</span>
                  {sentBubble.attachmentCount > 0 ? (
                    <span className="hi0-spirit-sent-bubble__count tabular-nums">
                      +{sentBubble.attachmentCount}
                    </span>
                  ) : null}
                  <span
                    className="hi0-spirit-sent-bubble__check"
                    data-delivered={sentBubble.delivered ? 'true' : 'false'}
                    aria-hidden="true"
                  >
                    <Check size={11.5} strokeWidth={2.6} />
                  </span>
                </m.div>
              ) : null}
            </AnimatePresence>
          </div>
        ) : null}

        {/* Act 3 (`docked_missions`): 3 lightweight try-me mission pills with staggered float-in & smooth dismiss */}
        <AnimatePresence initial={false}>
          {bootstrapPhase === 'docked_missions' && stage === 'orb' ? (
            <div
              key="spirit-bootstrap-missions-anchor"
              className="hi0-spirit-bootstrap-missions"
            >
              <m.div
                className="hi0-spirit-bootstrap-missions__inner"
                role="group"
                aria-label={t('onboarding.voice.bubbleEarnings')}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0 }}
                exit={
                  reducedMotion
                    ? { opacity: 0, transition: { duration: 0.12 } }
                    : { opacity: 0, y: 6, scale: 0.98, transition: { duration: 0.18, ease: [0.4, 0, 0.2, 1] } }
                }
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              >
                {BOOTSTRAP_TRY_MISSIONS.map((mission, idx) => {
                  const label = t(mission.labelKey);
                  const prompt = t(mission.promptKey);
                  return (
                    <m.div
                      key={mission.id}
                      className="hi0-spirit-bootstrap-mission-slot"
                      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.96 }}
                      animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                      transition={
                        reducedMotion
                          ? { duration: 0.12 }
                          : { duration: 0.34, delay: idx * 0.055, ease: [0.22, 1, 0.36, 1] }
                      }
                    >
                      <ChromeButton
                        type="button"
                        className="hi0-spirit-bootstrap-mission-pill"
                        data-mission-id={mission.id}
                        onClick={() => {
                          onLaunchBootstrapMission?.(prompt, label);
                        }}
                      >
                        <span>{label}</span>
                      </ChromeButton>
                    </m.div>
                  );
                })}
                <m.div
                  className="hi0-spirit-bootstrap-mission-slot"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                  animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
                  transition={
                    reducedMotion
                      ? { duration: 0.12 }
                      : { duration: 0.3, delay: BOOTSTRAP_TRY_MISSIONS.length * 0.055, ease: [0.22, 1, 0.36, 1] }
                  }
                >
                  <ChromeButton
                    type="button"
                    className="hi0-spirit-bootstrap-missions__close"
                    aria-label={t('onboarding.voice.dismissMissionsAria')}
                    title={t('onboarding.voice.dismissMissionsAria')}
                    onClick={() => onCompleteVoiceBootstrap?.()}
                  >
                    <X size={13} aria-hidden="true" />
                  </ChromeButton>
                </m.div>
              </m.div>
            </div>
          ) : null}
        </AnimatePresence>

        {/* Pure Sculptural Spirit Orb <-> Unified Single-Layer Text Composer (`⌘K`) */}
        <div
          className="hi0-spirit-orb-stage-transform"
          data-onboarding-hero={isOnboardingHero ? 'true' : undefined}
          data-bootstrap-phase={bootstrapPhase !== 'inactive' ? bootstrapPhase : undefined}
          data-hi0-theme={isAbyssOrRevealing ? 'dark' : undefined}
        >
        <m.section
          className={`hi0-spirit-shell hi0-spirit-shell--${stage}`}
          data-stage={stage}
          data-tone={isAbyssOrRevealing ? 'dark' : isLightOrb ? 'light' : 'dark'}
          data-busy={isRunning}
          aria-label={t('managed.orb.agentAria')}
          style={
            stage === 'orb' && dragOffset && !isAbyssOrRevealing
              ? { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
              : undefined
          }
        >
          <AnimatePresence initial={false}>
            {stage === 'orb' ? (
              <m.div
                ref={orbClusterRef}
                key="spirit-orb-cluster"
                className="hi0-spirit-orb-cluster"
                data-dormant={!configured ? 'true' : undefined}
                data-live-voice={effectiveLiveVoiceActive ? 'true' : undefined}
                data-voice-status={effectiveLiveVoiceActive ? effectiveLiveVoiceStatus : undefined}
                style={
                  effectiveLiveVoiceActive
                    ? ({
                        '--hi0-voice-level': initialClusterVoiceLevel.toFixed(3),
                        transformOrigin: shellTransformOrigin,
                      } as React.CSSProperties)
                    : { transformOrigin: shellTransformOrigin }
                }
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.88 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
                exit={
                  reducedMotion
                    ? { opacity: 0, transition: { duration: 0.08 } }
                    : { opacity: 0, scale: 0.88, transition: { duration: 0.12, ease: [0.4, 0, 1, 1] } }
                }
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                onPointerEnter={scheduleHoverOpen}
                onPointerLeave={scheduleHoverClose}
              >
                {orbHovered &&
                !isOnboardingHero &&
                !dragOffset &&
                !visibleVoiceError &&
                !isAbyssOrRevealing &&
                !isBootstrapActive &&
                !pendingQuestion &&
                !showOverheadSidecarCard &&
                !ephemeralReply &&
                !showOverheadThinkingPill &&
                !showCapsuleAttachments &&
                !sentBubble &&
                !fileDropActive &&
                !liveVoice.playbackBlocked &&
                !configured ? (
                  <div
                    id={dormantTipId}
                    className="hi0-spirit-dock__hover-tip"
                    role="tooltip"
                    data-placement={safePoint.tooltipPlacement}
                    data-halign={safePoint.horizontalAlign}
                  >
                    <span
                      className="hi0-spirit-dock__hover-dot"
                      data-state="dormant"
                      aria-hidden="true"
                    />
                    <span className="hi0-spirit-dock__hover-text">
                      {t('managed.orb.dormantHoverHint')}
                    </span>
                  </div>
                ) : null}

                {showBootstrapProgressRing ? (
                  <svg
                    className="hi0-spirit-bootstrap-ring"
                    viewBox="0 0 76 76"
                    aria-hidden="true"
                  >
                    <circle
                      className="hi0-spirit-bootstrap-ring__track"
                      cx="38"
                      cy="38"
                      r={ringRadius}
                      fill="none"
                      strokeWidth="1"
                    />
                    <circle
                      className="hi0-spirit-bootstrap-ring__arc"
                      cx="38"
                      cy="38"
                      r={ringRadius}
                      fill="none"
                      strokeWidth="1"
                      strokeLinecap="round"
                      strokeDasharray={ringCircumference}
                      strokeDashoffset={ringDashOffset}
                      transform="rotate(-90 38 38)"
                    />
                  </svg>
                ) : null}

                <ChromeButton
                  ref={orbBtnRef}
                  type="button"
                  className="hi0-spirit-orb-btn"
                  tabIndex={isOnboardingHero ? -1 : undefined}
                  aria-pressed={configured ? effectiveLiveVoiceActive : undefined}
                  aria-describedby={
                    !configured && orbHovered && !dragOffset && !visibleVoiceError
                      ? dormantTipId
                      : undefined
                  }
                  aria-label={
                    !configured
                      ? t('managed.orb.dormantWakeAria')
                      : effectiveLiveVoiceActive
                        ? t('managed.orb.voiceToggleOffAria')
                        : t('managed.orb.wakeAria')
                  }
                  onFocus={scheduleHoverOpen}
                  onBlur={scheduleHoverClose}
                  onPointerDown={handleOrbPointerDown}
                  onPointerMove={handleOrbPointerMove}
                  onPointerUp={handleOrbPointerUp}
                  onPointerCancel={handleOrbPointerCancel}
                  onClick={handleOrbClick}
                >
                  <ZeroSpiritOrb
                    state={orbVisualState}
                    orbStyle={resolvedOrbStyle}
                    hovered={orbHovered}
                    voiceLevel={controlledVoiceLevel}
                    voiceLevelChannel={liveVoiceLevelChannel}
                    liveVoiceActive={effectiveLiveVoiceActive}
                    voiceWakePulse={voiceWakePulseSeq}
                    backdropOccluded={effectiveBackdropOccluded}
                    renderScale={isAbyssOrRevealing ? 2.5 : 1}
                    darkSurface={isAbyssOrRevealing}
                  />
                </ChromeButton>

                {/* Hover-revealed micro-satellite control: Keyboard (`⌘K`) on right; left slot reserved for video */}
                {!dragOffset && !isBootstrapActive && !isOnboardingHero ? (
                  <InertLayer
                    active={!orbHovered}
                    fallbackFocusRef={orbBtnRef}
                    className="hi0-spirit-orb-satellites"
                  >
                    {configured ? (
                      <ChromeButton
                        type="button"
                        className="hi0-spirit-orb-kbd-trigger"
                        data-hi0-scope="dark-obsidian"
                        data-hi0-theme="dark"
                        data-satellite="keyboard"
                        data-side={microKeyboardSide}
                        data-slot="0"
                        data-visible={String(orbHovered)}
                        aria-label={t('managed.orb.typeTriggerAria')}
                        title={t('managed.orb.typeTriggerAria')}
                        onFocus={scheduleHoverOpen}
                        onBlur={scheduleHoverClose}
                        onPointerDown={(ev) => ev.stopPropagation()}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (onOpenTextVenue) {
                            onOpenTextVenue();
                            return;
                          }
                          setStage('capsule');
                        }}
                      >
                        <Keyboard size={15} strokeWidth={1.8} aria-hidden="true" />
                      </ChromeButton>
                    ) : null}
                  </InertLayer>
                ) : null}
              </m.div>
            ) : (
              renderNativeCapsuleForm()
            )}
          </AnimatePresence>
        </m.section>
        </div>
      </div>
    </>
  );
}
