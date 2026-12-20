import './managed-stage.css';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  ArrowUp,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  ImagePlus,
  Mic,
  MicOff,
  Minus,
  Plus,
  Settings,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ViewportObstacleBox } from '../components/spatial-browser-canvas';
import { useI18n } from '../i18n';
import { AgentAvatar } from './AgentAvatar';
import { LiveVoiceOutputSurface } from './LiveVoiceOutputSurface';
import { ManagedMarkdown } from './ManagedMarkdown';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import {
  DEFAULT_ORB_STYLE,
  perceivedLuma,
  resolveThemeAwareOrbStyle,
  type AgentOrbStyle,
} from './orb-style';
import type {
  ManagedInputMode,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedSidecarStreamEntry,
  ManagedStreamingTurnState,
  ManagedToolTrace,
  ManagedTurnHeartbeat,
} from './types';
import type { ManagedPromptImageAttachment } from './useManagedAgent';
import {
  resolveVisibleDualTrackCaptions,
  useLiveDuplexVoice,
  type LiveVoiceCaption,
  type LiveVoiceStageSource,
  type LiveVoiceStatus,
  type LiveVoiceTurnTranscript,
  type LiveVoiceVisualOutput,
  type PreferredLiveVoiceModel,
} from './useLiveDuplexVoice';
import { resolveZeroOrbState, ZeroSpiritOrb, type ZeroOrbState } from './ZeroSpiritOrb';

export type SpiritOrbStage = 'orb' | 'voice' | 'capsule' | 'panel';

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

const RAIL_STORAGE_KEY = 'hi0.spiritOrb.rail';
const LEGACY_ANCHOR_STORAGE_KEY = 'hi0.spiritOrb.anchor';

const MORPH_SPRING = {
  type: 'spring' as const,
  stiffness: 260,
  damping: 28,
  mass: 0.85,
};

function clampNum(val: number, min: number, max: number): number {
  if (max < min) return (min + max) / 2;
  return Math.max(min, Math.min(max, val));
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

export interface SpiritOrbDockProps {
  visible: boolean;
  configured: boolean;
  /** Whether a top banner (Needs You / Handoff / External MCP Dynamic Island) is currently occupying top-center. */
  topBannerVisible?: boolean;
  orbStyle?: AgentOrbStyle | null;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  streaming: ManagedStreamingTurnState | null;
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
  liveVoiceModel?: PreferredLiveVoiceModel;
  liveTurnTranscript?: LiveVoiceTurnTranscript | null;
  liveVisualOutput?: LiveVoiceVisualOutput | null;
  liveStageSources?: readonly LiveVoiceStageSource[];
  onToggleLiveVoice?: () => void;
  onToggleLiveVoiceModel?: () => void;
  onClearLiveOutput?: () => void;
  onObstacleRectChange?: (rect: ViewportObstacleBox | null) => void;
  initialStage?: SpiritOrbStage;
  requestedStage?: { stage: SpiritOrbStage; seq: number } | null;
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
}

export function SpiritOrbDock({
  visible,
  configured,
  topBannerVisible = false,
  orbStyle,
  session,
  streaming,
  lastError,
  liveActivityTail,
  heartbeat,
  sidecarStream,
  pendingDecisionsCount = 0,
  liveVoiceActive: controlledLiveVoiceActive,
  voiceLevel: controlledVoiceLevel,
  liveVoiceStatus: controlledLiveVoiceStatus,
  liveCaption: controlledLiveCaption,
  liveUserCaption: controlledLiveUserCaption,
  liveAssistantCaption: controlledLiveAssistantCaption,
  liveVoiceError: controlledLiveVoiceError,
  liveVoiceModel: controlledLiveVoiceModel,
  liveTurnTranscript: controlledLiveTurnTranscript,
  liveVisualOutput: controlledLiveVisualOutput,
  liveStageSources: controlledLiveStageSources,
  onToggleLiveVoice,
  onToggleLiveVoiceModel,
  onClearLiveOutput,
  onObstacleRectChange,
  initialStage = 'orb',
  requestedStage,
  onStageChange,
  onDismissSidecar,
  onSendPrompt,
  onCancel,
  onAnswerQuestion,
  onCreateNewSession,
  onOpenFullActivitySession,
  onOpenAgentSettings,
}: SpiritOrbDockProps) {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();

  const [stage, setStageState] = useState<SpiritOrbStage>(initialStage);
  const setStage = useCallback(
    (next: SpiritOrbStage | ((prev: SpiritOrbStage) => SpiritOrbStage)) => {
      setStageState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (resolved !== prev) {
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
  const [runningMode, setRunningMode] = useState<'ask' | 'steer'>('ask');
  const [dismissedSidecarId, setDismissedSidecarId] = useState<string | null>(null);
  const [pendingImages, setPendingImages] = useState<
    Array<ManagedPromptImageAttachment & { previewUrl: string; name: string }>
  >([]);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const capsuleInputRef = useRef<HTMLInputElement>(null);
  const panelInputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originCenterX: number;
    originCenterY: number;
    moved: boolean;
  } | null>(null);
  const lastAutoOpenedTurnKeyRef = useRef<string | null>(null);
  const lastRequestedSeqRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewport(getViewportSize());
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (!requestedStage || requestedStage.seq === lastRequestedSeqRef.current) return;
    lastRequestedSeqRef.current = requestedStage.seq;
    setStage(requestedStage.stage);
  }, [requestedStage, setStage]);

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

  const liveVoice = useLiveDuplexVoice({
    sessionId: session?.id ?? null,
    configured,
    onOpenAgentSettings,
  });

  useEffect(() => {
    if (!visible && liveVoice.active) {
      liveVoice.stop();
    }
  }, [liveVoice, visible]);

  const effectiveLiveVoiceActive = controlledLiveVoiceActive ?? liveVoice.active;
  const effectiveVoiceLevel = controlledVoiceLevel ?? liveVoice.voiceLevel;
  const effectiveLiveVoiceStatus: LiveVoiceStatus =
    controlledLiveVoiceStatus ??
    (effectiveLiveVoiceActive && liveVoice.status === 'idle' ? 'listening' : liveVoice.status);
  const effectiveLiveCaption =
    controlledLiveCaption !== undefined ? controlledLiveCaption : liveVoice.caption;
  const hasExplicitDualProps =
    controlledLiveUserCaption !== undefined || controlledLiveAssistantCaption !== undefined;
  const effectiveUserCaption = hasExplicitDualProps
    ? (controlledLiveUserCaption ?? null)
    : controlledLiveCaption !== undefined
      ? null
      : liveVoice.userCaption;
  const effectiveAssistantCaption = hasExplicitDualProps
    ? (controlledLiveAssistantCaption ?? null)
    : controlledLiveCaption !== undefined
      ? null
      : liveVoice.assistantCaption;
  const resolvedLiveTracks = resolveVisibleDualTrackCaptions({
    userCaption: effectiveUserCaption,
    assistantCaption: effectiveAssistantCaption,
    fallbackCaption: effectiveLiveCaption,
  });
  const effectiveLiveVoiceError =
    controlledLiveVoiceError !== undefined ? controlledLiveVoiceError : liveVoice.error;
  const effectiveLiveVoiceModel: PreferredLiveVoiceModel =
    controlledLiveVoiceModel ??
    (liveVoice.activeModel === 'gemini-live-1'
      ? 'gemini-live-1'
      : liveVoice.activeModel === 'gemini-live-duplex-1'
        ? 'gemini-live-duplex-1'
        : liveVoice.preferredModel);
  const effectiveTurnTranscript =
    controlledLiveTurnTranscript !== undefined
      ? controlledLiveTurnTranscript
      : liveVoice.turnTranscript;
  const effectiveLiveOutput =
    controlledLiveVisualOutput !== undefined ? controlledLiveVisualOutput : liveVoice.liveOutput;
  const effectiveLiveSources = controlledLiveStageSources ?? liveVoice.liveSources;
  const [dismissedVoiceError, setDismissedVoiceError] = useState<string | null>(null);
  const voiceAutoStartedByOrbRef = useRef(false);
  const lastAutoOpenedLiveOutputIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!effectiveLiveVoiceError) {
      setDismissedVoiceError(null);
    }
  }, [effectiveLiveVoiceError]);

  useEffect(() => {
    if (
      effectiveTurnTranscript?.userText ||
      effectiveTurnTranscript?.assistantText ||
      effectiveLiveOutput
    ) {
      voiceAutoStartedByOrbRef.current = false;
    }
  }, [
    effectiveLiveOutput,
    effectiveTurnTranscript?.assistantText,
    effectiveTurnTranscript?.userText,
  ]);

  // Automatically reveal the Voice & Streaming Output Surface when structured output streams in
  useEffect(() => {
    if (!visible || !effectiveLiveOutput || !effectiveLiveOutput.text.trim()) return;
    if (lastAutoOpenedLiveOutputIdRef.current === effectiveLiveOutput.outputId) return;
    lastAutoOpenedLiveOutputIdRef.current = effectiveLiveOutput.outputId;
    if (stage === 'orb' || stage === 'capsule') {
      setStage('voice');
    }
  }, [effectiveLiveOutput, setStage, stage, visible]);

  const handleClearLiveOutput = useCallback(() => {
    if (onClearLiveOutput) {
      onClearLiveOutput();
      return;
    }
    liveVoice.clearLiveOutput();
  }, [liveVoice, onClearLiveOutput]);

  const handleToggleVoice = useCallback(() => {
    voiceAutoStartedByOrbRef.current = false;
    setDismissedVoiceError(null);
    if (onToggleLiveVoice) {
      onToggleLiveVoice();
      return;
    }
    liveVoice.toggle();
  }, [liveVoice, onToggleLiveVoice]);

  const stopAutoStartedIdleVoiceIfUnused = useCallback(() => {
    if (
      voiceAutoStartedByOrbRef.current &&
      effectiveLiveVoiceActive &&
      !effectiveTurnTranscript?.userText &&
      !effectiveTurnTranscript?.assistantText &&
      !effectiveLiveOutput
    ) {
      voiceAutoStartedByOrbRef.current = false;
      if (onToggleLiveVoice) {
        onToggleLiveVoice();
      } else {
        liveVoice.stop();
      }
    }
  }, [
    effectiveLiveOutput,
    effectiveLiveVoiceActive,
    effectiveTurnTranscript?.assistantText,
    effectiveTurnTranscript?.userText,
    liveVoice,
    onToggleLiveVoice,
  ]);

  const handleSwitchToTextCapsule = useCallback(() => {
    stopAutoStartedIdleVoiceIfUnused();
    setStage('capsule');
  }, [setStage, stopAutoStartedIdleVoiceIfUnused]);

  const handleToggleVoiceModel = useCallback(() => {
    if (onToggleLiveVoiceModel) {
      onToggleLiveVoiceModel();
      return;
    }
    liveVoice.togglePreferredModel();
  }, [liveVoice, onToggleLiveVoiceModel]);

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
      setOrbHovered(false);
    }, 150);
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
    (stage === 'voice' || stage === 'capsule' || stage === 'panel') &&
    (draft.trim().length > 0 || pendingImages.length > 0 || composerFocused);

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
    Boolean(liveReflexTool && liveReflexTool.status === 'completed') &&
    session?.status !== 'running';
  const effectiveTransientError =
    transientStepError ||
    Boolean(liveReflexTool && liveReflexTool.status === 'error') ||
    Boolean(!effectiveLiveVoiceActive && visibleVoiceError);

  const isLiveVoiceSpeaking =
    effectiveLiveVoiceActive && effectiveLiveVoiceStatus === 'speaking';

  const orbVisualState: ZeroOrbState = useMemo(
    () =>
      resolveZeroOrbState({
        sessionStatus: session?.status ?? null,
        isRunning: session?.status === 'running' || liveReflexRunning,
        hasError: Boolean(lastError && !isRunning),
        transientError: effectiveTransientError,
        needsYou: needsYouActive,
        isComposing,
        isSpeaking: isLiveVoiceSpeaking,
        liveVoiceActive: effectiveLiveVoiceActive,
        activeToolName:
          runningTool?.toolName ??
          heartbeat?.activeToolName ??
          (liveReflexRunning ? liveReflexTool?.name : null) ??
          null,
        activeToolInputPreview: runningTool?.inputPreview ?? heartbeat?.detail ?? null,
        heartbeatPhase: heartbeat?.phase ?? null,
      }),
    [
      effectiveLiveVoiceActive,
      effectiveTransientError,
      heartbeat?.activeToolName,
      heartbeat?.detail,
      heartbeat?.phase,
      isComposing,
      isLiveVoiceSpeaking,
      isRunning,
      lastError,
      liveReflexRunning,
      liveReflexTool?.name,
      needsYouActive,
      runningTool?.inputPreview,
      runningTool?.toolName,
      session?.status,
    ],
  );

  const messages = useMemo(
    () =>
      session && 'messages' in session && Array.isArray(session.messages) ? session.messages : [],
    [session],
  );

  const panelSidecarEntries = useMemo<readonly ManagedSidecarStreamEntry[]>(() => {
    if (sidecarEntries.length === 0) return [];
    return sidecarEntries.filter(
      (sc) =>
        !messages.some(
          (m) =>
            m.queryId === sc.queryId ||
            m.id === `mmsg_ask_a_${sc.queryId}` ||
            m.id === `mmsg_ask_u_${sc.queryId}`,
        ),
    );
  }, [messages, sidecarEntries]);

  const latestAssistantMsg = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'assistant') return messages[i];
    }
    return null;
  }, [messages]);

  const assistantMessageCount = useMemo(
    () => messages.filter((m) => m.role === 'assistant').length,
    [messages],
  );

  // Preserve completed Managed Session / background worker deliverables on `LiveVoiceOutputSurface`
  // while keeping historical messages from before opening `stage="voice"` unobtrusive.
  const [voiceBaselineMsgId, setVoiceBaselineMsgId] = useState<string | null>(() =>
    !isRunning ? (latestAssistantMsg?.id ?? null) : null,
  );
  const [dismissedVoiceTurnMsgId, setDismissedVoiceTurnMsgId] = useState<string | null>(null);
  const [activeTurnStartedAt, setActiveTurnStartedAt] = useState<number>(() =>
    isRunning ? Date.now() : 0,
  );
  const [completedTurnTimestampById, setCompletedTurnTimestampById] = useState<
    Record<string, number>
  >({});
  const prevStageForVoiceRef = useRef<SpiritOrbStage>(stage);
  const prevIsRunningRef = useRef<boolean>(isRunning);
  const prevLatestAssistantIdRef = useRef<string | null>(latestAssistantMsg?.id ?? null);

  useEffect(() => {
    const prevStage = prevStageForVoiceRef.current;
    prevStageForVoiceRef.current = stage;
    if (prevStage !== 'voice' && stage === 'voice' && !isRunning) {
      setVoiceBaselineMsgId(latestAssistantMsg?.id ?? null);
    }
  }, [isRunning, latestAssistantMsg?.id, stage]);

  useEffect(() => {
    const wasRunning = prevIsRunningRef.current;
    prevIsRunningRef.current = isRunning;
    if (!wasRunning && isRunning) {
      setActiveTurnStartedAt(Date.now());
      setDismissedVoiceTurnMsgId(null);
    }
  }, [isRunning]);

  useEffect(() => {
    const curId = latestAssistantMsg?.id ?? null;
    const prevId = prevLatestAssistantIdRef.current;
    prevLatestAssistantIdRef.current = curId;
    if (curId && curId !== prevId) {
      const ts = Date.now();
      setCompletedTurnTimestampById((prev) => ({ ...prev, [curId]: ts }));
    }
  }, [latestAssistantMsg?.id]);

  const activeVoiceTurnKey = `turn:${streaming?.sessionId ?? session?.id ?? 'active'}:${assistantMessageCount + 1}`;
  const completedVoiceTurnOutput = useMemo(() => {
    if (
      !latestAssistantMsg ||
      !latestAssistantMsg.text?.trim() ||
      latestAssistantMsg.id === voiceBaselineMsgId ||
      latestAssistantMsg.id === dismissedVoiceTurnMsgId
    ) {
      return null;
    }
    const updatedAt =
      completedTurnTimestampById[latestAssistantMsg.id] ??
      latestAssistantMsg.createdAt ??
      Math.max(activeTurnStartedAt, 1);
    return {
      key: `turn:${session?.id ?? 'active'}:${assistantMessageCount}`,
      messageId: latestAssistantMsg.id,
      markdown: latestAssistantMsg.text,
      updatedAt,
    };
  }, [
    activeTurnStartedAt,
    assistantMessageCount,
    completedTurnTimestampById,
    dismissedVoiceTurnMsgId,
    latestAssistantMsg,
    session?.id,
    voiceBaselineMsgId,
  ]);

  // Auto-dock side panel when a substantive Markdown answer arrives (without yanking out of active Voice/Output surface!)
  useEffect(() => {
    if (!visible || stage === 'voice') return;
    const streamText = streaming?.text?.trim() ?? '';
    if (isRunning && streamText.length > 120 && stage !== 'panel') {
      const key = `${session?.id ?? 's'}:stream:${messages.length}`;
      if (lastAutoOpenedTurnKeyRef.current !== key) {
        lastAutoOpenedTurnKeyRef.current = key;
        setStage('panel');
      }
      return;
    }
    if (!isRunning && latestAssistantMsg?.text && latestAssistantMsg.text.trim().length > 80) {
      const key = `${session?.id ?? 's'}:msg:${latestAssistantMsg.id}`;
      if (lastAutoOpenedTurnKeyRef.current === null) {
        lastAutoOpenedTurnKeyRef.current = key;
      } else if (lastAutoOpenedTurnKeyRef.current !== key && stage !== 'panel') {
        lastAutoOpenedTurnKeyRef.current = key;
        setStage('panel');
      }
    }
  }, [
    isRunning,
    latestAssistantMsg,
    messages.length,
    session?.id,
    setStage,
    stage,
    streaming?.text,
    visible,
  ]);

  // Focus input when morphing to capsule or panel
  useEffect(() => {
    if (!visible) return;
    if (stage === 'capsule') {
      requestAnimationFrame(() => capsuleInputRef.current?.focus());
    } else if (stage === 'panel') {
      requestAnimationFrame(() => {
        if (bodyScrollRef.current) {
          bodyScrollRef.current.scrollTop = bodyScrollRef.current.scrollHeight;
        }
        panelInputRef.current?.focus();
      });
    } else {
      setComposerFocused(false);
    }
  }, [stage, visible]);

  // Auto-scroll panel body on streaming or sidecar updates
  useLayoutEffect(() => {
    if (stage !== 'panel' || !bodyScrollRef.current) return;
    const el = bodyScrollRef.current;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    if (nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    stage,
    messages.length,
    streaming?.text,
    streaming?.thought,
    activeTools.length,
    latestSidecar?.answer,
    sidecarEntries.length,
  ]);

  // Global Cmd+J / Ctrl+J toggle anywhere on desktop
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 'j') {
        ev.preventDefault();
        if (ev.shiftKey) {
          setStage((prev) => (prev === 'panel' ? 'orb' : 'panel'));
          return;
        }
        setStage((prev) => {
          if (prev === 'orb') return 'capsule';
          if (prev === 'capsule' && !draft.trim()) return 'orb';
          return prev;
        });
        return;
      }
      if (
        ev.key === 'Escape' &&
        !ev.defaultPrevented &&
        (stage === 'voice' || stage === 'capsule' || stage === 'panel')
      ) {
        if (document.querySelector('[role="dialog"]')) return;
        ev.preventDefault();
        if (stage === 'voice') {
          stopAutoStartedIdleVoiceIfUnused();
        }
        setStage('orb');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [draft, setStage, stage, stopAutoStartedIdleVoiceIfUnused, visible]);

  // Click outside on bare desktop collapses `capsule` -> `orb` cleanly
  useEffect(() => {
    if (stage !== 'capsule') return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target || !rootRef.current) return;
      if (rootRef.current.contains(target)) return;
      setStage('orb');
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [setStage, stage]);

  const appendImageFiles = useCallback((files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => f.type.startsWith('image/')).slice(0, 4);
    for (const file of list) {
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const commaIdx = result.indexOf(',');
        const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
        if (!base64) return;
        setPendingImages((prev) => [
          ...prev.slice(-3),
          {
            mimeType: file.type || 'image/png',
            data: base64,
            previewUrl: result,
            name: file.name || 'image.png',
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
  }, []);

  const handlePaste = useCallback(
    (ev: React.ClipboardEvent) => {
      const items = ev.clipboardData?.items;
      if (!items) return;
      const imgFiles: File[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imgFiles.push(f);
        }
      }
      if (imgFiles.length > 0) {
        ev.preventDefault();
        appendImageFiles(imgFiles);
      }
    },
    [appendImageFiles],
  );

  const submitWithMode = useCallback(
    (overrideMode?: ManagedInputMode) => {
      if (!configured) {
        onOpenAgentSettings();
        return;
      }
      const trimmed = draft.trim();
      if (!trimmed && pendingImages.length === 0) return;

      const imgs = pendingImages.map(({ mimeType, data }) => ({ mimeType, data }));
      setDraft('');
      setPendingImages([]);

      const resolvedMode: ManagedInputMode =
        overrideMode ?? (isRunning ? runningMode : 'prompt');
      const forceNew =
        !isRunning && stage === 'capsule' && Boolean(session && messages.length > 0);

      setDismissedSidecarId(null);
      void onSendPrompt(trimmed || t('managed.orb.imagePromptFallback'), resolvedMode, {
        ...(forceNew ? { forceNewSession: true } : { sessionId: session?.id ?? null }),
        ...(imgs.length > 0 ? { images: imgs } : {}),
      });

      // Keep capsule open on non-interrupting sidecar `ask` so the live reply streams right above/in-place;
      // collapse to unobtrusive Spirit Orb for main stage tasks / steer so the desktop stays clear.
      if (stage === 'capsule' && resolvedMode !== 'ask') {
        setStage('orb');
      }
    },
    [
      configured,
      draft,
      isRunning,
      messages.length,
      onOpenAgentSettings,
      onSendPrompt,
      pendingImages,
      runningMode,
      session,
      setStage,
      stage,
      t,
    ],
  );

  const handleSubmit = useCallback(
    (ev?: React.FormEvent) => {
      ev?.preventDefault();
      submitWithMode();
    },
    [submitWithMode],
  );

  const safePoint = useMemo(
    () => resolveSafeRailPoint(rail, viewport, { topIslandVisible: topBannerVisible }),
    [rail, topBannerVisible, viewport],
  );

  const hasRichVoiceCanvas = Boolean(
    (effectiveLiveOutput && effectiveLiveOutput.text.trim()) ||
      (isRunning &&
        ((streaming?.text?.trim()?.length ?? 0) > 0 ||
          activeTools.length > 0 ||
          Boolean(streaming?.thought))) ||
      (!isRunning && completedVoiceTurnOutput) ||
      (latestSidecar && (latestSidecar.answer || latestSidecar.status === 'streaming')) ||
      pendingQuestion ||
      (lastError && !isRunning),
  );

  // Report occupied floating rect to stage so Spatial Overview Canvas `Fit All` stays 100% clear
  // across size changes, AnimatePresence child swaps, and 240ms CSS `left`/`top` anchor transitions.
  useLayoutEffect(() => {
    if (!onObstacleRectChange) return;
    if (!visible || stage === 'orb') {
      onObstacleRectChange(null);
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
        onObstacleRectChange(null);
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
    completedVoiceTurnOutput?.key,
    effectiveLiveOutput?.outputId,
    hasRichVoiceCanvas,
    onObstacleRectChange,
    rail.edge,
    rail.ratio,
    stage,
    viewport.height,
    viewport.width,
    visible,
  ]);

  const handleOrbPointerDown = (ev: React.PointerEvent<HTMLButtonElement>) => {
    if (ev.button !== 0) return;
    ev.currentTarget.setPointerCapture(ev.pointerId);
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
    const st = dragStateRef.current;
    if (!st || st.pointerId !== ev.pointerId) return;
    const dx = ev.clientX - st.startX;
    const dy = ev.clientY - st.startY;
    if (!st.moved && Math.hypot(dx, dy) < 6) return;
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
      setDragOffset(null);
      setDismissedVoiceError(null);
      if (configured && !effectiveLiveVoiceActive) {
        voiceAutoStartedByOrbRef.current = true;
        if (onToggleLiveVoice) {
          onToggleLiveVoice();
        } else {
          void liveVoice.start();
        }
      } else {
        voiceAutoStartedByOrbRef.current = false;
      }
      setStage('voice');
      return;
    }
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
    dragStateRef.current = null;
    setDragOffset(null);
  };

  if (!visible) {
    return null;
  }

  const panelSide = safePoint.panelSide;

  const hoverStatusSummary = needsYouActive
    ? t('managed.status.waitingQuestion')
    : runningTool
      ? `${runningTool.toolName}${liveActivityTail?.[0] ? ` · ${liveActivityTail[0]}` : ''}`
      : heartbeat?.activeToolName
        ? `${heartbeat.activeToolName}${heartbeat.detail ? ` · ${heartbeat.detail}` : ''}`
        : streaming?.thought
          ? streaming.thought.replace(/\s+/g, ' ').trim().slice(-56)
          : isRunning
            ? t('managed.stage.thinking')
            : t('managed.orb.hoverWakeHint');

  const capsuleWidth = Math.min(436, Math.max(280, viewport.width - 32));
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

  const voiceTargetWidth = hasRichVoiceCanvas
    ? safePoint.horizontalAlign === 'center'
      ? 660
      : 560
    : 520;
  const voiceWidth = Math.min(voiceTargetWidth, Math.max(300, viewport.width - 32));
  const voiceLeft =
    safePoint.horizontalAlign === 'left'
      ? ORB_EDGE_MARGIN_PX
      : safePoint.horizontalAlign === 'right'
        ? Math.max(16, viewport.width - voiceWidth - ORB_EDGE_MARGIN_PX)
        : clampNum(
            safePoint.x - voiceWidth / 2,
            16,
            Math.max(16, viewport.width - voiceWidth - 16),
          );
  const voiceStyle: React.CSSProperties =
    safePoint.verticalZone === 'bottom'
      ? {
          left: `${Math.round(voiceLeft)}px`,
          bottom: `${ORB_EDGE_MARGIN_PX}px`,
          width: `${Math.round(voiceWidth)}px`,
        }
      : {
          left: `${Math.round(voiceLeft)}px`,
          top: `${ORB_TOP_CLEARANCE_PX}px`,
          width: `${Math.round(voiceWidth)}px`,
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

  const dockPositionStyle: React.CSSProperties | undefined =
    stage === 'orb'
      ? {
          left: `${Math.round(safePoint.x - ORB_RADIUS_PX)}px`,
          top: `${Math.round(safePoint.y - ORB_RADIUS_PX)}px`,
        }
      : stage === 'voice'
        ? voiceStyle
        : stage === 'capsule'
          ? capsuleStyle
          : undefined;

  const showCapsuleSidecarCard =
    stage === 'capsule' &&
    Boolean(latestSidecar && latestSidecar.queryId !== dismissedSidecarId);

  const showLiveCaptionStrip = effectiveLiveVoiceActive || Boolean(visibleVoiceError);

  const renderLiveCaptionStrip = (variant: 'orb' | 'capsule' | 'panel') => {
    if (!showLiveCaptionStrip) return null;
    const isError = !effectiveLiveVoiceActive && Boolean(visibleVoiceError);
    const { userTrack, assistantTrack, primaryTrack, isDualTrack } = resolvedLiveTracks;
    const showDual = !isError && isDualTrack && Boolean(userTrack && assistantTrack);

    const activeSingleCaption = primaryTrack;
    const speakerLabel = isError
      ? t('managed.status.error')
      : activeSingleCaption?.speaker === 'user'
        ? t('managed.voice.youBadge')
        : activeSingleCaption?.speaker === 'milestone'
          ? t('managed.voice.workerBadge')
          : t('managed.voice.agentBadge');
    const captionText = isError
      ? visibleVoiceError!
      : activeSingleCaption?.text ||
        (effectiveLiveVoiceStatus === 'connecting'
          ? t('managed.voice.connecting')
          : effectiveLiveVoiceStatus === 'speaking'
            ? t('managed.voice.speaking')
            : t('managed.voice.listening'));

    const controlsNode = isError ? (
      liveVoice.errorCode === 'gemini_api_key_required' ? (
        <button
          type="button"
          className="hi0-spirit-live-caption__cta"
          onClick={onOpenAgentSettings}
        >
          {t('managed.voice.configureKey')}
        </button>
      ) : (
        <button
          type="button"
          className="hi0-spirit-live-caption__mute"
          aria-label={t('common.close')}
          onClick={() => setDismissedVoiceError(visibleVoiceError)}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )
    ) : (
      <div className="hi0-spirit-live-caption__controls">
        <button
          type="button"
          className="hi0-spirit-live-caption__model"
          data-model={effectiveLiveVoiceModel}
          onClick={handleToggleVoiceModel}
          aria-label={t('managed.voice.switchModelAria')}
          title={
            effectiveLiveVoiceModel === 'gemini-live-1'
              ? t('managed.voice.modelLiveHint')
              : t('managed.voice.modelDuplexHint')
          }
        >
          {effectiveLiveVoiceModel === 'gemini-live-1'
            ? t('managed.voice.modelLive1')
            : t('managed.voice.modelDuplex1')}
        </button>
        <button
          type="button"
          className="hi0-spirit-live-caption__mute"
          onClick={handleToggleVoice}
          aria-label={t('managed.voice.stopAria')}
          title={t('managed.voice.stopAria')}
        >
          <MicOff size={12} aria-hidden="true" />
        </button>
      </div>
    );

    return (
      <div
        className={`hi0-spirit-live-caption hi0-spirit-live-caption--${variant}${
          showDual ? ' hi0-spirit-live-caption--dual' : ''
        }`}
        data-status={isError ? 'error' : effectiveLiveVoiceStatus}
        data-speaker={activeSingleCaption?.speaker ?? 'assistant'}
        data-dual-track={showDual ? 'true' : undefined}
        data-placement={variant === 'orb' ? safePoint.tooltipPlacement : undefined}
        data-halign={variant === 'orb' ? safePoint.horizontalAlign : undefined}
        data-vzone={variant === 'orb' ? safePoint.verticalZone : undefined}
        role="status"
        aria-live="polite"
      >
        {showDual && assistantTrack && userTrack ? (
          <>
            <div className="hi0-spirit-live-caption__tracks">
              <div
                className="hi0-spirit-live-caption__track"
                data-track="assistant"
                data-final={assistantTrack.final ? 'true' : undefined}
              >
                <span
                  className="hi0-spirit-live-caption__dot"
                  data-track-dot="assistant"
                  style={
                    effectiveLiveVoiceActive &&
                    !reducedMotion &&
                    effectiveLiveVoiceStatus === 'speaking'
                      ? { transform: `scale(${(1 + effectiveVoiceLevel * 0.4).toFixed(3)})` }
                      : undefined
                  }
                  aria-hidden="true"
                />
                <span
                  className="hi0-spirit-live-caption__badge"
                  data-speaker={assistantTrack.speaker}
                >
                  {assistantTrack.speaker === 'milestone'
                    ? t('managed.voice.workerBadge')
                    : t('managed.voice.agentBadge')}
                </span>
                <span className="hi0-spirit-live-caption__text">{assistantTrack.text}</span>
              </div>
              <div
                className="hi0-spirit-live-caption__track"
                data-track="user"
                data-final={userTrack.final ? 'true' : undefined}
              >
                <span
                  className="hi0-spirit-live-caption__dot"
                  data-track-dot="user"
                  style={
                    effectiveLiveVoiceActive && !reducedMotion
                      ? { transform: `scale(${(1 + effectiveVoiceLevel * 0.4).toFixed(3)})` }
                      : undefined
                  }
                  aria-hidden="true"
                />
                <span className="hi0-spirit-live-caption__badge" data-speaker="user">
                  {t('managed.voice.youBadge')}
                </span>
                <span className="hi0-spirit-live-caption__text">{userTrack.text}</span>
              </div>
            </div>
            {controlsNode}
          </>
        ) : (
          <>
            <span
              className="hi0-spirit-live-caption__dot"
              style={
                effectiveLiveVoiceActive && !reducedMotion
                  ? { transform: `scale(${(1 + effectiveVoiceLevel * 0.45).toFixed(3)})` }
                  : undefined
              }
              aria-hidden="true"
            />
            <span
              className="hi0-spirit-live-caption__badge"
              data-speaker={isError ? 'error' : (activeSingleCaption?.speaker ?? 'assistant')}
            >
              {speakerLabel}
            </span>
            <span className="hi0-spirit-live-caption__text">{captionText}</span>
            {controlsNode}
          </>
        )}
      </div>
    );
  };

  return (
    <>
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
        data-edge={rail.edge}
        data-anchor={safePoint.anchor}
        data-vzone={safePoint.verticalZone}
        data-halign={safePoint.horizontalAlign}
        data-panel-side={panelSide}
        data-dragging={Boolean(dragOffset)}
        data-live-voice={effectiveLiveVoiceActive ? 'true' : undefined}
        style={dockPositionStyle}
      >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hi0-spirit-dock__file-input"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(ev) => {
          if (ev.target.files && ev.target.files.length > 0) {
            appendImageFiles(ev.target.files);
            ev.target.value = '';
          }
        }}
      />

      {/* Rolling live single-line transcript caption bar on resting Spirit Orb when Live Voice is active */}
      {stage === 'orb' && showLiveCaptionStrip && !dragOffset
        ? renderLiveCaptionStrip('orb')
        : null}

      {/* Hover-only single-line matte status tooltip on resting Orb (zero always-on live-pill pileup) */}
      {stage === 'orb' && orbHovered && !dragOffset && !showLiveCaptionStrip ? (
        <div
          className="hi0-spirit-dock__hover-tip"
          data-placement={safePoint.tooltipPlacement}
          data-halign={safePoint.horizontalAlign}
          data-vzone={safePoint.verticalZone}
          data-interactive={isRunning ? 'true' : undefined}
          role="tooltip"
          onPointerEnter={scheduleHoverOpen}
          onPointerLeave={scheduleHoverClose}
        >
          <span
            className="hi0-spirit-dock__hover-dot"
            data-state={orbVisualState}
            aria-hidden="true"
          />
          <span className="hi0-spirit-dock__hover-text">{hoverStatusSummary}</span>
          {isRunning ? (
            <button
              type="button"
              className="hi0-spirit-dock__hover-stop"
              onClick={(ev) => {
                ev.stopPropagation();
                void onCancel();
              }}
              aria-label={t('managed.stage.stop')}
              title={t('managed.stage.stop')}
            >
              <Square size={9.5} fill="currentColor" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Inline non-interrupting Sidecar Q&A reply and/or Live Voice transcript strip above Capsule */}
      {(showCapsuleSidecarCard && latestSidecar) || (stage === 'capsule' && showLiveCaptionStrip) ? (
        <div className="hi0-spirit-dock__overhead">
          {stage === 'capsule' && showLiveCaptionStrip ? renderLiveCaptionStrip('capsule') : null}
          {showCapsuleSidecarCard && latestSidecar ? (
            <div className="hi0-spirit-sidecar" data-status={latestSidecar.status}>
              <div className="hi0-spirit-sidecar__head">
                <span className="hi0-spirit-sidecar__badge">{t('managed.duplex.sidecarBadge')}</span>
                <span className="hi0-spirit-sidecar__q">{latestSidecar.question}</span>
                <button
                  type="button"
                  className="hi0-spirit-sidecar__close"
                  aria-label={t('common.close')}
                  onClick={() => {
                    setDismissedSidecarId(latestSidecar.queryId);
                    onDismissSidecar?.(latestSidecar.queryId);
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
              <div className="hi0-spirit-sidecar__body">
                {latestSidecar.status === 'failed' ? (
                  <span className="hi0-spirit-sidecar__err">
                    {latestSidecar.error || t('managed.status.error')}
                  </span>
                ) : latestSidecar.answer ? (
                  <ManagedMarkdown text={latestSidecar.answer} />
                ) : (
                  <span className="hi0-spirit-sidecar__pending">{t('managed.stage.thinking')}</span>
                )}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Single continuous morphing shell: Orb <-> Quick Capsule <-> Side-Docked Panel */}
      <motion.section
        layout={!reducedMotion && !dragOffset && stage !== 'orb'}
        className={`hi0-spirit-shell hi0-spirit-shell--${stage}`}
        data-stage={stage}
        data-tone={isLightOrb ? 'light' : 'dark'}
        data-busy={isRunning}
        aria-label="Hi0 Agent"
        style={
          stage === 'orb' && dragOffset
            ? { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
            : stage === 'capsule'
              ? { backgroundColor: resolvedOrbStyle.bodyColor }
              : undefined
        }
        initial={false}
        animate={{
          borderRadius: stage === 'orb' ? 999 : stage === 'capsule' ? 26 : 18,
        }}
        transition={reducedMotion ? { duration: 0.14 } : MORPH_SPRING}
      >
        <AnimatePresence mode="wait" initial={false}>
          {stage === 'orb' ? (
            <motion.button
              key="spirit-orb"
              type="button"
              className="hi0-spirit-orb-btn"
              aria-label={t('managed.orb.wakeAria')}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.88 }}
              animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.88 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              onPointerEnter={scheduleHoverOpen}
              onPointerLeave={scheduleHoverClose}
              onFocus={scheduleHoverOpen}
              onBlur={scheduleHoverClose}
              onPointerDown={handleOrbPointerDown}
              onPointerMove={handleOrbPointerMove}
              onPointerUp={handleOrbPointerUp}
              onPointerCancel={handleOrbPointerCancel}
            >
              <ZeroSpiritOrb
                state={orbVisualState}
                orbStyle={resolvedOrbStyle}
                hovered={orbHovered}
                voiceLevel={effectiveVoiceLevel}
                liveVoiceActive={effectiveLiveVoiceActive}
              />
            </motion.button>
          ) : stage === 'voice' ? (
            <motion.div
              key="spirit-voice"
              className="hi0-spirit-voice-wrap"
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
            >
              <LiveVoiceOutputSurface
                configured={configured}
                orbVisualState={orbVisualState}
                orbStyle={resolvedOrbStyle}
                liveVoiceActive={effectiveLiveVoiceActive}
                liveVoiceStatus={effectiveLiveVoiceStatus}
                voiceLevel={effectiveVoiceLevel}
                liveVoiceModel={effectiveLiveVoiceModel}
                voiceError={visibleVoiceError}
                voiceErrorCode={liveVoice.errorCode}
                userCaption={effectiveUserCaption}
                assistantCaption={effectiveAssistantCaption}
                turnTranscript={effectiveTurnTranscript}
                liveOutput={effectiveLiveOutput}
                liveSources={effectiveLiveSources}
                isRunning={isRunning}
                sessionId={session?.id ?? null}
                activeTurnKey={activeVoiceTurnKey}
                activeTurnStartedAt={activeTurnStartedAt}
                completedTurnOutput={completedVoiceTurnOutput}
                activeTools={activeTools}
                streaming={streaming}
                latestSidecar={latestSidecar}
                pendingQuestion={pendingQuestion}
                lastError={lastError}
                draft={draft}
                runningMode={runningMode}
                pendingImages={pendingImages}
                onDraftChange={setDraft}
                onRunningModeChange={setRunningMode}
                onRemovePendingImage={(idx) =>
                  setPendingImages((prev) => prev.filter((_, i) => i !== idx))
                }
                onAttachImageClick={() => fileInputRef.current?.click()}
                onPasteImage={handlePaste}
                onSubmitText={handleSubmit}
                onComposerFocusChange={setComposerFocused}
                onToggleVoice={handleToggleVoice}
                onToggleVoiceModel={handleToggleVoiceModel}
                onSwitchToTextCapsule={handleSwitchToTextCapsule}
                onClearLiveOutput={handleClearLiveOutput}
                onDismissCompletedTurnOutput={(msgId) => setDismissedVoiceTurnMsgId(msgId)}
                onDismissVoiceError={() => setDismissedVoiceError(visibleVoiceError)}
                onCancelTask={() => void onCancel()}
                onAnswerQuestion={onAnswerQuestion}
                onOpenFullSession={onOpenFullActivitySession}
                onOpenAgentSettings={onOpenAgentSettings}
                onCollapseToOrb={() => setStage('orb')}
              />
            </motion.div>
          ) : stage === 'capsule' ? (
            <motion.form
              key="spirit-capsule"
              className="hi0-spirit-capsule"
              onSubmit={handleSubmit}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
            >
              <button
                type="button"
                className="hi0-spirit-capsule__orb"
                onClick={() => setStage('orb')}
                aria-label={t('managed.orb.collapseAria')}
                title={t('managed.orb.collapseAria')}
              >
                <AgentAvatar orbStyle={resolvedOrbStyle} />
              </button>

              {pendingImages.length > 0 ? (
                <div className="hi0-spirit-capsule__imgs">
                  {pendingImages.map((img, idx) => (
                    <span key={`${img.name}-${idx}`} className="hi0-spirit-capsule__img-chip">
                      <img src={img.previewUrl} alt="" />
                      <button
                        type="button"
                        onClick={() =>
                          setPendingImages((prev) => prev.filter((_, i) => i !== idx))
                        }
                        aria-label={t('common.close')}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}

              {configured ? (
                <input
                  ref={capsuleInputRef}
                  type="text"
                  className="hi0-spirit-capsule__input"
                  value={draft}
                  onFocus={() => setComposerFocused(true)}
                  onBlur={() => setComposerFocused(false)}
                  onChange={(ev) => setDraft(ev.target.value)}
                  onPaste={handlePaste}
                  placeholder={
                    isRunning
                      ? runningMode === 'ask'
                        ? t('managed.duplex.askPlaceholder')
                        : t('managed.duplex.steerPlaceholder')
                      : t('managed.orb.askPlaceholder')
                  }
                  aria-label={t('managed.orb.askPlaceholder')}
                />
              ) : (
                <button
                  type="button"
                  className="hi0-spirit-capsule__unconfigured"
                  onClick={onOpenAgentSettings}
                >
                  <Settings size={14} aria-hidden="true" />
                  <span>{t('managed.stage.connectModelHint')}</span>
                </button>
              )}

              <div className="hi0-spirit-capsule__actions">
                {configured && isRunning ? (
                  <div
                    className="hi0-spirit-duplex-switch"
                    role="group"
                    aria-label={t('managed.duplex.modeAria')}
                  >
                    <button
                      type="button"
                      className="hi0-spirit-duplex-switch__btn"
                      data-mode-option="ask"
                      data-active={runningMode === 'ask'}
                      aria-pressed={runningMode === 'ask'}
                      title={t('managed.duplex.askHint')}
                      onClick={() => setRunningMode('ask')}
                    >
                      {t('managed.duplex.ask')}
                    </button>
                    <button
                      type="button"
                      className="hi0-spirit-duplex-switch__btn"
                      data-mode-option="steer"
                      data-active={runningMode === 'steer'}
                      aria-pressed={runningMode === 'steer'}
                      title={t('managed.duplex.steerHint')}
                      onClick={() => setRunningMode('steer')}
                    >
                      {t('managed.duplex.steer')}
                    </button>
                  </div>
                ) : null}

                {configured ? (
                  <button
                    type="button"
                    className="hi0-spirit-capsule__icon-btn"
                    onClick={() => fileInputRef.current?.click()}
                    aria-label={t('managed.orb.attachImage')}
                    title={t('managed.orb.attachImage')}
                  >
                    <ImagePlus size={15} aria-hidden="true" />
                  </button>
                ) : null}

                <button
                  type="button"
                  className="hi0-spirit-capsule__icon-btn hi0-spirit-voice-btn"
                  data-active={effectiveLiveVoiceActive}
                  aria-pressed={effectiveLiveVoiceActive}
                  onClick={handleToggleVoice}
                  aria-label={
                    effectiveLiveVoiceActive
                      ? t('managed.voice.stopAria')
                      : t('managed.voice.startAria')
                  }
                  title={
                    effectiveLiveVoiceActive
                      ? t('managed.voice.stopAria')
                      : t('managed.voice.startAria')
                  }
                >
                  {effectiveLiveVoiceActive ? (
                    <MicOff size={15} aria-hidden="true" />
                  ) : (
                    <Mic size={15} aria-hidden="true" />
                  )}
                </button>

                {configured && isRunning ? (
                  <button
                    type="button"
                    className="hi0-spirit-capsule__stop-btn"
                    onClick={() => void onCancel()}
                    aria-label={t('managed.stage.stop')}
                    title={t('managed.stage.stop')}
                  >
                    <Square size={10.5} fill="currentColor" aria-hidden="true" />
                  </button>
                ) : null}

                {draft.trim().length > 0 || pendingImages.length > 0 ? (
                  <button
                    type="submit"
                    className="hi0-spirit-capsule__send-btn"
                    data-send-mode={isRunning ? runningMode : 'prompt'}
                    aria-label={
                      isRunning
                        ? runningMode === 'ask'
                          ? t('managed.duplex.ask')
                          : t('managed.duplex.steer')
                        : t('managed.stage.run')
                    }
                  >
                    <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                ) : messages.length > 0 || isRunning ? (
                  <button
                    type="button"
                    className="hi0-spirit-capsule__icon-btn"
                    onClick={() => setStage('panel')}
                    aria-label={t('managed.orb.openPanel')}
                    title={t('managed.orb.openPanel')}
                  >
                    {safePoint.verticalZone === 'top' ? (
                      <ChevronDown size={16} aria-hidden="true" />
                    ) : (
                      <ChevronUp size={16} aria-hidden="true" />
                    )}
                  </button>
                ) : null}
              </div>
            </motion.form>
          ) : (
            <motion.div
              key="spirit-panel"
              className="hi0-spirit-panel"
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18 }}
            >
              <header className="hi0-spirit-panel__header">
                <div className="hi0-spirit-panel__identity">
                  <span className="hi0-spirit-panel__avatar">
                    <AgentAvatar orbStyle={resolvedOrbStyle} />
                  </span>
                  <div className="hi0-spirit-panel__titles">
                    <strong className="hi0-spirit-panel__name">Hi0</strong>
                    <span className="hi0-spirit-panel__status" data-busy={isRunning}>
                      <span className="hi0-spirit-panel__dot" aria-hidden="true" />
                      <span>
                        {isRunning
                          ? runningTool?.toolName ||
                            heartbeat?.activeToolName ||
                            t('managed.stage.thinking')
                          : t('managed.orb.ready')}
                      </span>
                    </span>
                  </div>
                </div>

                <div className="hi0-spirit-panel__tools">
                  <button
                    type="button"
                    className="hi0-spirit-panel__tool-btn hi0-spirit-voice-btn"
                    data-active={effectiveLiveVoiceActive}
                    aria-pressed={effectiveLiveVoiceActive}
                    onClick={handleToggleVoice}
                    aria-label={
                      effectiveLiveVoiceActive
                        ? t('managed.voice.stopAria')
                        : t('managed.voice.startAria')
                    }
                    title={
                      effectiveLiveVoiceActive
                        ? t('managed.voice.stopAria')
                        : t('managed.voice.startAria')
                    }
                  >
                    {effectiveLiveVoiceActive ? (
                      <MicOff size={14} aria-hidden="true" />
                    ) : (
                      <Mic size={14} aria-hidden="true" />
                    )}
                  </button>
                  <button
                    type="button"
                    className="hi0-spirit-panel__tool-btn"
                    onClick={() => void onCreateNewSession()}
                    aria-label={t('managed.orb.newSession')}
                    title={t('managed.orb.newSession')}
                  >
                    <Plus size={15} aria-hidden="true" />
                  </button>
                  {session ? (
                    <button
                      type="button"
                      className="hi0-spirit-panel__tool-btn"
                      onClick={() => onOpenFullActivitySession(session.id)}
                      aria-label={t('managed.stage.fullSession')}
                      title={t('managed.stage.fullSession')}
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="hi0-spirit-panel__tool-btn"
                    onClick={() => setStage('orb')}
                    aria-label={t('managed.orb.collapseAria')}
                    title={t('managed.orb.collapseAria')}
                  >
                    <Minus size={16} aria-hidden="true" />
                  </button>
                </div>
              </header>

              <div ref={bodyScrollRef} className="hi0-spirit-panel__body">
                {messages.length === 0 && !isRunning && panelSidecarEntries.length === 0 ? (
                  <div className="hi0-spirit-panel__empty">
                    <p>{t('managed.orb.emptyHint')}</p>
                  </div>
                ) : null}

                {messages.map((msg) => (
                  <article
                    key={msg.id}
                    className={`hi0-spirit-msg hi0-spirit-msg--${msg.role}`}
                  >
                    {msg.role === 'user' ? (
                      <div className="hi0-spirit-msg__user-bubble">{msg.text}</div>
                    ) : (
                      <div className="hi0-spirit-msg__assistant">
                        {msg.toolTraces && msg.toolTraces.length > 0 ? (
                          <div className="hi0-spirit-msg__traces">
                            {msg.toolTraces.map((tr) => (
                              <span
                                key={tr.callId}
                                className="hi0-spirit-trace-chip"
                                data-status={tr.status}
                              >
                                {tr.toolName === 'shell' ? (
                                  <Terminal size={11} aria-hidden="true" />
                                ) : (
                                  <Wrench size={11} aria-hidden="true" />
                                )}
                                <span>{tr.toolName}</span>
                              </span>
                            ))}
                          </div>
                        ) : null}
                        {msg.text ? <ManagedMarkdown text={msg.text} /> : null}
                      </div>
                    )}
                  </article>
                ))}

                {isRunning && streaming ? (
                  <article className="hi0-spirit-msg hi0-spirit-msg--assistant">
                    <div className="hi0-spirit-msg__assistant">
                      {activeTools.length > 0 ? (
                        <div className="hi0-spirit-msg__traces">
                          {activeTools.map((tr) => (
                            <span
                              key={tr.callId}
                              className="hi0-spirit-trace-chip"
                              data-status={tr.status}
                            >
                              {tr.toolName === 'shell' ? (
                                <Terminal size={11} aria-hidden="true" />
                              ) : (
                                <Wrench size={11} aria-hidden="true" />
                              )}
                              <span>{tr.toolName}</span>
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {streaming.thought && !streaming.text ? (
                        <div className="hi0-spirit-msg__thought">
                          {streaming.thought.slice(-220)}
                        </div>
                      ) : null}
                      {streaming.text ? <ManagedMarkdown text={streaming.text} /> : null}
                    </div>
                  </article>
                ) : null}

                {panelSidecarEntries.map((sc) => (
                  <article
                    key={sc.queryId}
                    className="hi0-spirit-sidecar hi0-spirit-sidecar--inline"
                    data-status={sc.status}
                  >
                    <div className="hi0-spirit-sidecar__head">
                      <span className="hi0-spirit-sidecar__badge">
                        {t('managed.duplex.sidecarBadge')}
                      </span>
                      <span className="hi0-spirit-sidecar__q">{sc.question}</span>
                    </div>
                    <div className="hi0-spirit-sidecar__body">
                      {sc.status === 'failed' ? (
                        <span className="hi0-spirit-sidecar__err">
                          {sc.error || t('managed.status.error')}
                        </span>
                      ) : sc.answer ? (
                        <ManagedMarkdown text={sc.answer} />
                      ) : (
                        <span className="hi0-spirit-sidecar__pending">
                          {t('managed.stage.thinking')}
                        </span>
                      )}
                    </div>
                  </article>
                ))}

                {lastError && !isRunning ? (
                  <div className="hi0-spirit-panel__error" role="alert">
                    {lastError}
                  </div>
                ) : null}
              </div>

              <footer className="hi0-spirit-panel__footer">
                {pendingQuestion ? (
                  <div className="hi0-spirit-panel__question">
                    <ManagedQuestionCard
                      request={pendingQuestion}
                      inline
                      onAnswer={(reqId, answers) => onAnswerQuestion(reqId, answers, 'answered')}
                      onDecline={(reqId) => onAnswerQuestion(reqId, {}, 'declined')}
                    />
                  </div>
                ) : null}

                {pendingImages.length > 0 ? (
                  <div className="hi0-spirit-panel__imgs">
                    {pendingImages.map((img, idx) => (
                      <span key={`${img.name}-${idx}`} className="hi0-spirit-capsule__img-chip">
                        <img src={img.previewUrl} alt="" />
                        <button
                          type="button"
                          onClick={() =>
                            setPendingImages((prev) => prev.filter((_, i) => i !== idx))
                          }
                          aria-label={t('common.close')}
                        >
                          <X size={10} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                {configured && isRunning ? (
                  <div className="hi0-spirit-panel__duplex-bar">
                    <div
                      className="hi0-spirit-duplex-switch hi0-spirit-duplex-switch--panel"
                      role="group"
                      aria-label={t('managed.duplex.modeAria')}
                    >
                      <button
                        type="button"
                        className="hi0-spirit-duplex-switch__btn"
                        data-mode-option="ask"
                        data-active={runningMode === 'ask'}
                        aria-pressed={runningMode === 'ask'}
                        onClick={() => setRunningMode('ask')}
                      >
                        {t('managed.duplex.ask')}
                      </button>
                      <button
                        type="button"
                        className="hi0-spirit-duplex-switch__btn"
                        data-mode-option="steer"
                        data-active={runningMode === 'steer'}
                        aria-pressed={runningMode === 'steer'}
                        onClick={() => setRunningMode('steer')}
                      >
                        {t('managed.duplex.steer')}
                      </button>
                    </div>
                    <span className="hi0-spirit-panel__duplex-hint">
                      {runningMode === 'ask'
                        ? t('managed.duplex.askHint')
                        : t('managed.duplex.steerHint')}
                    </span>
                  </div>
                ) : null}

                {showLiveCaptionStrip ? renderLiveCaptionStrip('panel') : null}

                <form className="hi0-spirit-panel__composer" onSubmit={handleSubmit}>
                  <textarea
                    ref={panelInputRef}
                    rows={1}
                    className="hi0-spirit-panel__textarea"
                    value={draft}
                    onFocus={() => setComposerFocused(true)}
                    onBlur={() => setComposerFocused(false)}
                    onChange={(ev) => setDraft(ev.target.value)}
                    onPaste={handlePaste}
                    onKeyDown={(ev) => {
                      if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                        ev.preventDefault();
                        handleSubmit();
                      }
                    }}
                    placeholder={
                      isRunning
                        ? runningMode === 'ask'
                          ? t('managed.duplex.askPlaceholder')
                          : t('managed.duplex.steerPlaceholder')
                        : t('managed.orb.askPlaceholder')
                    }
                    aria-label={t('managed.orb.askPlaceholder')}
                  />
                  <div className="hi0-spirit-panel__composer-btns">
                    <button
                      type="button"
                      className="hi0-spirit-panel__attach-btn"
                      onClick={() => fileInputRef.current?.click()}
                      aria-label={t('managed.orb.attachImage')}
                      title={t('managed.orb.attachImage')}
                    >
                      <ImagePlus size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="hi0-spirit-panel__attach-btn hi0-spirit-voice-btn"
                      data-active={effectiveLiveVoiceActive}
                      aria-pressed={effectiveLiveVoiceActive}
                      onClick={handleToggleVoice}
                      aria-label={
                        effectiveLiveVoiceActive
                          ? t('managed.voice.stopAria')
                          : t('managed.voice.startAria')
                      }
                      title={
                        effectiveLiveVoiceActive
                          ? t('managed.voice.stopAria')
                          : t('managed.voice.startAria')
                      }
                    >
                      {effectiveLiveVoiceActive ? (
                        <MicOff size={15} aria-hidden="true" />
                      ) : (
                        <Mic size={15} aria-hidden="true" />
                      )}
                    </button>
                    {isRunning ? (
                      <button
                        type="button"
                        className="hi0-spirit-panel__stop-btn"
                        onClick={() => void onCancel()}
                        aria-label={t('managed.stage.stop')}
                        title={t('managed.stage.stop')}
                      >
                        <Square size={11} fill="currentColor" aria-hidden="true" />
                      </button>
                    ) : null}
                    <button
                      type="submit"
                      className="hi0-spirit-panel__send-btn"
                      data-send-mode={isRunning ? runningMode : 'prompt'}
                      disabled={!draft.trim() && pendingImages.length === 0 && configured}
                      aria-label={
                        isRunning
                          ? runningMode === 'ask'
                            ? t('managed.duplex.ask')
                            : t('managed.duplex.steer')
                          : t('managed.stage.run')
                      }
                    >
                      <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
                    </button>
                  </div>
                </form>
              </footer>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.section>
      </div>
    </>
  );
}
