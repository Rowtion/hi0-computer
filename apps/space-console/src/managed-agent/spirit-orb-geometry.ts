import { useSyncExternalStore } from 'react';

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

export type SpiritOrbAnchorMessageKey =
  | 'managed.orb.anchor.topLeft'
  | 'managed.orb.anchor.topCenter'
  | 'managed.orb.anchor.topRight'
  | 'managed.orb.anchor.bottomLeft'
  | 'managed.orb.anchor.bottomCenter'
  | 'managed.orb.anchor.bottomRight';

export const SPIRIT_ORB_ANCHOR_LABEL_KEYS: Record<SpiritOrbAnchor, SpiritOrbAnchorMessageKey> = {
  'top-left': 'managed.orb.anchor.topLeft',
  'top-center': 'managed.orb.anchor.topCenter',
  'top-right': 'managed.orb.anchor.topRight',
  'bottom-left': 'managed.orb.anchor.bottomLeft',
  'bottom-center': 'managed.orb.anchor.bottomCenter',
  'bottom-right': 'managed.orb.anchor.bottomRight',
};

const SPIRIT_ORB_ANCHOR_GRID: readonly (readonly SpiritOrbAnchor[])[] = [
  ['top-left', 'top-center', 'top-right'],
  ['bottom-left', 'bottom-center', 'bottom-right'],
];

/**
 * Resolves the next magnetic dock anchor when navigating the 2x3 anchor grid with arrow keys.
 * Wraps horizontally within the active row and vertically between top and bottom rows.
 * Returns `null` for non-arrow keys.
 */
export function resolveNextMagneticAnchorForArrowKey(
  current: SpiritOrbAnchor,
  key: string,
): SpiritOrbAnchor | null {
  let row = 1;
  let col = 1;
  for (let r = 0; r < SPIRIT_ORB_ANCHOR_GRID.length; r += 1) {
    const c = SPIRIT_ORB_ANCHOR_GRID[r]!.indexOf(current);
    if (c !== -1) {
      row = r;
      col = c;
      break;
    }
  }
  const rowCount = SPIRIT_ORB_ANCHOR_GRID.length;
  const colCount = SPIRIT_ORB_ANCHOR_GRID[0]!.length;

  switch (key) {
    case 'ArrowLeft':
      return SPIRIT_ORB_ANCHOR_GRID[row]![(col + colCount - 1) % colCount]!;
    case 'ArrowRight':
      return SPIRIT_ORB_ANCHOR_GRID[row]![(col + 1) % colCount]!;
    case 'ArrowUp':
      return SPIRIT_ORB_ANCHOR_GRID[(row + rowCount - 1) % rowCount]![col]!;
    case 'ArrowDown':
      return SPIRIT_ORB_ANCHOR_GRID[(row + 1) % rowCount]![col]!;
    default:
      return null;
  }
}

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

export function clampNum(val: number, min: number, max: number): number {
  if (max < min) return (min + max) / 2;
  return Math.max(min, Math.min(max, val));
}

export function normalizeStageInput(raw: SpiritOrbStage | 'voice' | undefined): SpiritOrbStage {
  if (raw === 'capsule' || raw === 'panel') return 'capsule';
  return 'orb';
}

export function getViewportSize(): ViewportSize {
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

export function formatSubtitleReceiptText(raw: string): { text: string; truncated: boolean } {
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

const persistedRailListeners = new Set<() => void>();
let cachedRailSnapshot: SpiritOrbRailPosition = { ...DEFAULT_ORB_RAIL };
let inMemoryRailFallback: SpiritOrbRailPosition | null = null;
let storageWriteFailed = false;
let windowStorageListenerAttached = false;

function notifyPersistedRailListeners(): void {
  for (const listener of persistedRailListeners) {
    listener();
  }
}

function handleWindowRailStorageEvent(event: StorageEvent): void {
  if (
    event.key !== null &&
    event.key !== RAIL_STORAGE_KEY &&
    event.key !== LEGACY_ANCHOR_STORAGE_KEY
  ) {
    return;
  }
  storageWriteFailed = false;
  notifyPersistedRailListeners();
}

function subscribePersistedOrbRail(listener: () => void): () => void {
  persistedRailListeners.add(listener);
  if (
    !windowStorageListenerAttached &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener('storage', handleWindowRailStorageEvent);
    windowStorageListenerAttached = true;
  }
  return () => {
    persistedRailListeners.delete(listener);
    if (
      persistedRailListeners.size === 0 &&
      windowStorageListenerAttached &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('storage', handleWindowRailStorageEvent);
      windowStorageListenerAttached = false;
    }
  };
}

function getPersistedOrbRailSnapshot(): SpiritOrbRailPosition {
  const next = readPersistedRail();
  if (cachedRailSnapshot.edge === next.edge && cachedRailSnapshot.ratio === next.ratio) {
    return cachedRailSnapshot;
  }
  cachedRailSnapshot = next;
  return cachedRailSnapshot;
}

export function usePersistedOrbRail(): SpiritOrbRailPosition {
  return useSyncExternalStore(
    subscribePersistedOrbRail,
    getPersistedOrbRailSnapshot,
    () => DEFAULT_ORB_RAIL,
  );
}

export function readPersistedRail(): SpiritOrbRailPosition {
  try {
    if (typeof localStorage === 'undefined') {
      return inMemoryRailFallback ? { ...inMemoryRailFallback } : { ...DEFAULT_ORB_RAIL };
    }
    if (storageWriteFailed && inMemoryRailFallback) {
      return { ...inMemoryRailFallback };
    }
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
    if (inMemoryRailFallback) {
      return { ...inMemoryRailFallback };
    }
  }
  return { ...DEFAULT_ORB_RAIL };
}

export function writePersistedRail(rail: SpiritOrbRailPosition, anchor?: SpiritOrbAnchor): void {
  const normalizedRail: SpiritOrbRailPosition = {
    edge: rail.edge,
    ratio: Number.isFinite(rail.ratio) ? clampNum(rail.ratio, 0, 1) : 0.5,
  };
  inMemoryRailFallback = anchor ? anchorToRailPosition(anchor) : normalizedRail;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RAIL_STORAGE_KEY, JSON.stringify(normalizedRail));
      if (anchor) {
        localStorage.setItem(LEGACY_ANCHOR_STORAGE_KEY, anchor);
      } else {
        localStorage.removeItem(LEGACY_ANCHOR_STORAGE_KEY);
      }
      storageWriteFailed = false;
    }
  } catch {
    storageWriteFailed = true;
  }
  notifyPersistedRailListeners();
}

