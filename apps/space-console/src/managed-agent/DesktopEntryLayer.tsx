import { ChevronRight, LayoutGrid } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { AppIcon } from '../AppIcon';
import { formatAppTitle, isDesktopGuiApp, type GuestAppInfo } from '../app-catalog';
import type { QuickLookOriginRect } from '../components/SpaceQuickLookOverlay';
import { GlassCard } from '../components/liquid-glass/glass-card';
import type { GlassOptics } from '../components/liquid-glass/glass-layer';
import { useI18n, type MessageKey } from '../i18n';
import {
  buildOutputThumbUrl,
  isImageOutputItem,
  normalizeWorkspaceRel,
} from '../lib/outputs-model';
import {
  deliverableMicroBadge,
  indexOutputsBySession,
  isSubstantiveTask,
  resolveTaskDisplayTitle,
  selectTaskThumbDeliverables,
} from '../lib/task-history-model';
import { formatClockTime } from '../native-apps/activity-helpers';
import type { LiveActivityHierarchy, LiveWorkspaceOutput } from '../types/activity';
import { ChromeButton, InertLayer } from '../ui';
import { PlacementMenu } from './PlacementMenu';
import type { ManagedSessionSummary } from './types';
import './desktop-entries.css';

export interface DesktopEntryLayerProps {
  visible: boolean;
  /** Softly recedes whenever full-screen panels, Launchpad, overview, or maximized windows cover the desktop. */
  receded?: boolean;
  /** When false, retires the static Historical Tasks desktop card while keeping the Apps launcher card intact. */
  showTasksCard?: boolean;
  wallpaperTone: 'light' | 'dark';
  /** Changes whenever the active wallpaper switches so WebGL2 Liquid Glass refreshes its backdrop snapshot. */
  wallpaperKey?: string;
  sessions?: readonly ManagedSessionSummary[];
  liveHierarchies?: readonly LiveActivityHierarchy[];
  outputs: readonly LiveWorkspaceOutput[];
  unseenOutputsCount: number;
  apps: readonly GuestAppInfo[];
  onOpenTaskHistory: (sessionId?: string | null) => void;
  onOpenOutputItem?: (
    relPath: string,
    siblings: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  onOpenLaunchpad: () => void;
  onLaunchApp?: (app: GuestAppInfo) => void;
}

export type DesktopCardId = 'tasks' | 'apps';
type DesktopCardPresetSlot = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
export interface CardPoint {
  x: number;
  y: number;
}
export type DesktopCardsLayout = Record<DesktopCardId, CardPoint>;

const DESKTOP_CARD_PRESET_ORDER: readonly DesktopCardPresetSlot[] = [
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
];

const DESKTOP_CARD_PRESET_LABEL_KEY: Record<DesktopCardPresetSlot, MessageKey> = {
  'top-left': 'managed.widgets.slot.topLeft',
  'top-right': 'managed.widgets.slot.topRight',
  'bottom-left': 'managed.widgets.slot.bottomLeft',
  'bottom-right': 'managed.widgets.slot.bottomRight',
};

export const DESKTOP_CARDS_LAYOUT_KEY = 'hi0.desktopCards.layout.v1';

const CARD_WIDTH = 296;
const DEFAULT_CARD_HEIGHT: Record<DesktopCardId, number> = {
  tasks: 214,
  apps: 132,
};
export const DEFAULT_DESKTOP_CARDS_LAYOUT: DesktopCardsLayout = {
  tasks: { x: 26, y: 52 },
  apps: { x: 26, y: 278 },
};

const EDGE_MARGIN_X = 16;
const TOP_SAFE_Y = 48;
const BOTTOM_SAFE_Y = 92;
const STACK_GAP = 12;
const SNAP_THRESHOLD = 10;
const DRAG_THRESHOLD_PX = 6;

const EXCLUDED_CLUSTER_APP_IDS = new Set([
  'wallpapers',
  'launchpad',
  '__hi0_launcher__',
  'launcher',
  '__hi0_settings__',
  'settings',
  'system-settings',
  'footclient',
  'foot-server',
  'org.codeberg.dnkl.footclient',
  'org-codeberg-dnkl-footclient',
  'org.codeberg.dnkl.foot-server',
  'org-codeberg-dnkl-foot-server',
]);

/**
 * Pure crystal Liquid Glass optics (zero muddy inner darkening passes, pure bezel refraction + white specular rim).
 */
const LIQUID_CARD_OPTICS_BASE: GlassOptics = {
  bendMode: 'bezel',
  bendDepth: 0.26,
  refraction: 2.25,
  dispersion: 0.45,
  saturation: 1.5,
  light: 0,
  inner: 0,
  reflection: 0,
  fresnel: 0,
  caustic: 0,
  rim: 0,
  mirror: 0,
  cursorLight: false,
  borderWidth: 0.85,
  outlineWidth: 0.5,
};

const LIQUID_CARD_OPTICS_DARK: GlassOptics = {
  ...LIQUID_CARD_OPTICS_BASE,
  rimShine: 0.68,
  tintColor: '#0f172a',
  borderColor: '#ffffff',
  borderAlpha: 0.42,
  outlineColor: '#000000',
  outlineAlpha: 0.24,
  dark: {
    tintColor: '#0f172a',
    tint: 0.72,
    borderColor: '#ffffff',
    borderAlpha: 0.42,
    outlineColor: '#000000',
    outlineAlpha: 0.24,
  },
};

const LIQUID_CARD_OPTICS_LIGHT: GlassOptics = {
  ...LIQUID_CARD_OPTICS_BASE,
  dispersion: 0.5,
  rimShine: 0.92,
  tintColor: '#ffffff',
  borderColor: '#0f172a',
  borderAlpha: 0.46,
  outlineColor: '#000000',
  outlineAlpha: 0.12,
};

export interface DesktopRecentTaskCardItem {
  id: string;
  sessionId: string | null;
  title: string;
  status: 'running' | 'delivered' | 'error' | 'idle';
  updatedAt: number;
  outputs: LiveWorkspaceOutput[];
}

function normalizeClusterAppId(app: GuestAppInfo): string {
  const clean = app.id.trim().toLowerCase().replace(/\.desktop$/, '');
  if (
    clean === 'foot' ||
    clean === 'terminal' ||
    clean === 'x-terminal-emulator' ||
    clean === 'org.codeberg.dnkl.foot' ||
    clean === 'org-codeberg-dnkl-foot' ||
    clean.endsWith('.foot') ||
    clean.endsWith('-foot')
  ) {
    return 'foot';
  }
  if (
    clean === 'chromium' ||
    clean === 'chromium-browser' ||
    clean === 'org.chromium.chromium' ||
    clean === 'org-chromium-chromium'
  ) {
    return 'chromium';
  }
  return clean;
}

export function selectDesktopClusterApps(
  apps: readonly GuestAppInfo[],
): GuestAppInfo[] {
  const byCanonical = new Map<string, GuestAppInfo>();
  for (const app of apps) {
    if (!app.installed || !isDesktopGuiApp(app)) continue;
    const rawId = app.id.trim().toLowerCase().replace(/\.desktop$/, '');
    if (
      !rawId ||
      EXCLUDED_CLUSTER_APP_IDS.has(rawId) ||
      rawId.endsWith('.footclient') ||
      rawId.endsWith('-footclient') ||
      rawId.endsWith('.foot-server') ||
      rawId.endsWith('-foot-server')
    ) {
      continue;
    }
    const canonical = normalizeClusterAppId(app);
    const existing = byCanonical.get(canonical);
    if (!existing) {
      byCanonical.set(canonical, app);
    } else if (
      (app.running && !existing.running) ||
      (app.kind === 'builtin' && existing.kind !== 'builtin')
    ) {
      byCanonical.set(canonical, { ...app, running: Boolean(app.running || existing.running) });
    }
  }

  return Array.from(byCanonical.values()).sort((a, b) => {
    const aNorm = normalizeClusterAppId(a);
    const bNorm = normalizeClusterAppId(b);
    const rank = (id: string) => (id === 'chromium' ? 0 : id === 'foot' ? 1 : 2);
    const rDiff = rank(aNorm) - rank(bNorm);
    if (rDiff !== 0) return rDiff;
    if (Boolean(a.running) !== Boolean(b.running)) return a.running ? -1 : 1;
    return (a.title || a.id).localeCompare(b.title || b.id);
  });
}

/**
 * Selects up to 3 most recent substantive tasks for the Desktop Liquid Glass "历史任务" card.
 * Prioritizes tasks with real execution / deliverables and falls back gracefully to recent sessions or external runs.
 */
export function selectDesktopRecentTasks(
  sessions: readonly ManagedSessionSummary[],
  outputs: readonly LiveWorkspaceOutput[],
  liveHierarchies: readonly LiveActivityHierarchy[],
  fallbackUntitled: string,
  limit = 3,
): DesktopRecentTaskCardItem[] {
  const outputsBySession = indexOutputsBySession(outputs);
  const candidates: Array<DesktopRecentTaskCardItem & { priority: number }> = [];

  for (const sess of sessions) {
    const linked = outputsBySession.get(sess.id) ?? [];
    const substantive = isSubstantiveTask(sess, linked);
    const isLive =
      sess.status === 'running' ||
      sess.status === 'waiting_question' ||
      sess.status === 'waiting_human';
    const status: DesktopRecentTaskCardItem['status'] = isLive
      ? 'running'
      : sess.status === 'error'
        ? 'error'
        : linked.length > 0
          ? 'delivered'
          : 'idle';
    const priority = isLive ? 4 : linked.length > 0 ? 3 : substantive ? 2 : 0;
    if (priority === 0) continue;

    candidates.push({
      id: `managed:${sess.id}`,
      sessionId: sess.id,
      title: resolveTaskDisplayTitle(sess, linked, fallbackUntitled),
      status,
      updatedAt: sess.updatedAt || sess.createdAt || 0,
      outputs: linked,
      priority,
    });
  }

  // Include external MCP runs if present and not already represented by a managed session
  const knownSessionIds = new Set(sessions.map((s) => s.id));
  for (const h of liveHierarchies) {
    if (h.sessionId && knownSessionIds.has(h.sessionId)) continue;
    const isRunning = h.turnStatus === 'running';
    const matchedOutputs = h.sessionId ? (outputsBySession.get(h.sessionId) ?? []) : [];
    const title = h.traceTitle?.trim() || h.turnTitle?.trim() || fallbackUntitled;
    candidates.push({
      id: `ext:${h.traceId}:${h.turnId || '0'}`,
      sessionId: null,
      title,
      status: isRunning ? 'running' : matchedOutputs.length > 0 ? 'delivered' : 'idle',
      updatedAt: h.turnStartedAt || 0,
      outputs: matchedOutputs,
      priority: isRunning ? 4 : matchedOutputs.length > 0 ? 3 : 1,
    });
  }

  return candidates
    .sort((a, b) => {
      if ((a.status === 'running') !== (b.status === 'running')) {
        return a.status === 'running' ? -1 : 1;
      }
      if ((a.outputs.length > 0) !== (b.outputs.length > 0)) {
        return a.outputs.length > 0 ? -1 : 1;
      }
      return b.updatedAt - a.updatedAt;
    })
    .slice(0, limit)
    .map(({ priority: _p, ...rest }) => rest);
}

export function clampDesktopCardPosition(
  pos: CardPoint,
  size: { w: number; h: number },
  viewport: { w: number; h: number },
): CardPoint {
  const maxX = Math.max(EDGE_MARGIN_X, viewport.w - size.w - EDGE_MARGIN_X);
  const maxY = Math.max(TOP_SAFE_Y, viewport.h - size.h - BOTTOM_SAFE_Y);
  return {
    x: Math.round(Math.min(maxX, Math.max(EDGE_MARGIN_X, pos.x))),
    y: Math.round(Math.min(maxY, Math.max(TOP_SAFE_Y, pos.y))),
  };
}

export function snapDesktopCardPosition(
  raw: CardPoint,
  size: { w: number; h: number },
  sibling: CardPoint,
  siblingSize: { w: number; h: number },
  viewport: { w: number; h: number },
): CardPoint {
  let { x, y } = clampDesktopCardPosition(raw, size, viewport);

  const snapX = [
    sibling.x,
    sibling.x + siblingSize.w - size.w,
    sibling.x + siblingSize.w + STACK_GAP,
    sibling.x - size.w - STACK_GAP,
    DEFAULT_DESKTOP_CARDS_LAYOUT.tasks.x,
  ];
  for (const target of snapX) {
    if (Math.abs(x - target) <= SNAP_THRESHOLD) {
      x = target;
      break;
    }
  }

  const snapY = [
    sibling.y,
    sibling.y + siblingSize.h - size.h,
    sibling.y + siblingSize.h + STACK_GAP,
    sibling.y - size.h - STACK_GAP,
    DEFAULT_DESKTOP_CARDS_LAYOUT.tasks.y,
  ];
  for (const target of snapY) {
    if (Math.abs(y - target) <= SNAP_THRESHOLD) {
      y = target;
      break;
    }
  }

  return clampDesktopCardPosition({ x, y }, size, viewport);
}

export function resolveDesktopCardOverlap(
  layout: DesktopCardsLayout,
  sizes: Record<DesktopCardId, { w: number; h: number }>,
  viewport: { w: number; h: number },
  anchor: DesktopCardId = 'tasks',
): DesktopCardsLayout {
  const mover: DesktopCardId = anchor === 'tasks' ? 'apps' : 'tasks';
  const aPos = clampDesktopCardPosition(layout[anchor], sizes[anchor], viewport);
  const mPos = clampDesktopCardPosition(layout[mover], sizes[mover], viewport);
  const aSize = sizes[anchor];
  const mSize = sizes[mover];

  const overlapX = aPos.x < mPos.x + mSize.w && mPos.x < aPos.x + aSize.w;
  const overlapY = aPos.y < mPos.y + mSize.h && mPos.y < aPos.y + aSize.h;
  if (!overlapX || !overlapY) {
    if (
      aPos.x === layout[anchor].x &&
      aPos.y === layout[anchor].y &&
      mPos.x === layout[mover].x &&
      mPos.y === layout[mover].y
    ) {
      return layout;
    }
    return { ...layout, [anchor]: aPos, [mover]: mPos };
  }

  const maxY = Math.max(TOP_SAFE_Y, viewport.h - mSize.h - BOTTOM_SAFE_Y);
  const maxX = Math.max(EDGE_MARGIN_X, viewport.w - mSize.w - EDGE_MARGIN_X);

  let nextMover: CardPoint;
  const belowY = aPos.y + aSize.h + STACK_GAP;
  const aboveY = aPos.y - mSize.h - STACK_GAP;
  const rightX = aPos.x + aSize.w + STACK_GAP;
  const leftX = aPos.x - mSize.w - STACK_GAP;

  if (belowY <= maxY) {
    nextMover = { x: mPos.x, y: belowY };
  } else if (aboveY >= TOP_SAFE_Y) {
    nextMover = { x: mPos.x, y: aboveY };
  } else if (rightX <= maxX) {
    nextMover = { x: rightX, y: aPos.y };
  } else if (leftX >= EDGE_MARGIN_X) {
    nextMover = { x: leftX, y: aPos.y };
  } else {
    nextMover = mPos;
  }

  return {
    ...layout,
    [anchor]: aPos,
    [mover]: clampDesktopCardPosition(nextMover, mSize, viewport),
  };
}

export function computeDesktopCardPresetPosition(
  preset: DesktopCardPresetSlot,
  size: { w: number; h: number },
  viewport: { w: number; h: number },
): CardPoint {
  const insetX = EDGE_MARGIN_X + 10;
  const topY = TOP_SAFE_Y + 4;
  const raw: CardPoint =
    preset === 'top-left'
      ? { x: insetX, y: topY }
      : preset === 'top-right'
        ? { x: viewport.w - size.w - insetX, y: topY }
        : preset === 'bottom-left'
          ? { x: insetX, y: viewport.h - size.h - BOTTOM_SAFE_Y }
          : { x: viewport.w - size.w - insetX, y: viewport.h - size.h - BOTTOM_SAFE_Y };
  return clampDesktopCardPosition(raw, size, viewport);
}

export function resolveDesktopCardPresetLayout(
  layout: DesktopCardsLayout,
  cardId: DesktopCardId,
  preset: DesktopCardPresetSlot,
  sizes: Record<DesktopCardId, { w: number; h: number }>,
  viewport: { w: number; h: number },
): DesktopCardsLayout {
  const nextPoint = computeDesktopCardPresetPosition(preset, sizes[cardId], viewport);
  const candidate: DesktopCardsLayout = {
    ...layout,
    [cardId]: nextPoint,
  };
  return resolveDesktopCardOverlap(candidate, sizes, viewport, cardId);
}

function readPersistedLayout(): DesktopCardsLayout {
  if (typeof window === 'undefined') return DEFAULT_DESKTOP_CARDS_LAYOUT;
  try {
    const raw = window.localStorage.getItem(DESKTOP_CARDS_LAYOUT_KEY);
    if (!raw) return DEFAULT_DESKTOP_CARDS_LAYOUT;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    const okPoint = (p: unknown): p is CardPoint =>
      Boolean(
        p &&
          typeof p === 'object' &&
          typeof (p as CardPoint).x === 'number' &&
          Number.isFinite((p as CardPoint).x) &&
          typeof (p as CardPoint).y === 'number' &&
          Number.isFinite((p as CardPoint).y),
      );
    // Migrate seamlessly from previous `outputs` key -> `tasks` key
    const tasksPt = parsed?.tasks ?? parsed?.outputs;
    const appsPt = parsed?.apps;
    if (okPoint(tasksPt) && okPoint(appsPt)) {
      const vp = { w: window.innerWidth, h: window.innerHeight };
      return {
        tasks: clampDesktopCardPosition(
          tasksPt,
          { w: CARD_WIDTH, h: DEFAULT_CARD_HEIGHT.tasks },
          vp,
        ),
        apps: clampDesktopCardPosition(
          appsPt,
          { w: CARD_WIDTH, h: DEFAULT_CARD_HEIGHT.apps },
          vp,
        ),
      };
    }
  } catch {
    // Ignore storage read errors
  }
  return DEFAULT_DESKTOP_CARDS_LAYOUT;
}

function persistLayout(layout: DesktopCardsLayout): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DESKTOP_CARDS_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // Ignore storage quota errors
  }
}

function cleanOutputDisplayTitle(item: LiveWorkspaceOutput): string {
  const explicit = item.title?.trim();
  if (explicit) return explicit;
  return item.name.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.[^.]+$/, '') || item.name;
}

/**
 * Native Hi0 Desktop Crystal Liquid Glass Cards (independently draggable across the wallpaper):
 * 1. "历史任务" Card — Recent 3 tasks with inline one-click Quick Look preview thumbnails/chips.
 * 2. "应用" Card — Installed app launcher + Launchpad entry.
 */
export function DesktopEntryLayer({
  visible,
  receded = false,
  showTasksCard = true,
  wallpaperTone,
  wallpaperKey = '',
  sessions = [],
  liveHierarchies = [],
  outputs,
  unseenOutputsCount,
  apps,
  onOpenTaskHistory,
  onOpenOutputItem,
  onOpenLaunchpad,
  onLaunchApp,
}: DesktopEntryLayerProps) {
  const { t, tp, locale } = useI18n();
  const navRef = useRef<HTMLElement | null>(null);
  const cardSlotRefs = useRef<Record<DesktopCardId, HTMLDivElement | null>>({
    tasks: null,
    apps: null,
  });
  const [layout, setLayout] = useState<DesktopCardsLayout>(() => {
    const initial = readPersistedLayout();
    if (
      !showTasksCard &&
      initial.apps.x === DEFAULT_DESKTOP_CARDS_LAYOUT.apps.x &&
      initial.apps.y === DEFAULT_DESKTOP_CARDS_LAYOUT.apps.y
    ) {
      const vp =
        typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0
          ? { w: window.innerWidth, h: window.innerHeight }
          : { w: 1280, h: 820 };
      return {
        ...initial,
        apps: computeDesktopCardPresetPosition(
          'top-right',
          { w: CARD_WIDTH, h: DEFAULT_CARD_HEIGHT.apps },
          vp,
        ),
      };
    }
    return initial;
  });
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const [draggingId, setDraggingId] = useState<DesktopCardId | null>(null);
  const [placementMenuCardId, setPlacementMenuCardId] = useState<DesktopCardId | null>(null);
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});
  const placementTriggerRefs = useRef<Record<DesktopCardId, HTMLButtonElement | null>>({
    tasks: null,
    apps: null,
  });
  const activePlacementTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (receded && placementMenuCardId !== null) {
      setPlacementMenuCardId(null);
    }
  }, [receded, placementMenuCardId]);

  const suppressClickUntilRef = useRef(0);
  const dragSessionRef = useRef<{
    id: DesktopCardId;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    originX: number;
    originY: number;
    sizes: Record<DesktopCardId, { w: number; h: number }>;
    viewport: { w: number; h: number };
    moved: boolean;
    rafId: number;
    pending: CardPoint | null;
    lastPoint: CardPoint | null;
  } | null>(null);

  const pingCardGlass = useCallback((id?: DesktopCardId) => {
    if (typeof window === 'undefined') return;
    if (id) {
      const host = cardSlotRefs.current[id]?.querySelector('[data-glass-host]');
      host?.dispatchEvent(new Event('glass-measure'));
      return;
    }
    const root = navRef.current;
    if (!root) return;
    for (const host of root.querySelectorAll('[data-glass-host]')) {
      host.dispatchEvent(new Event('glass-measure'));
    }
  }, []);

  // Re-capture WebGL2 Liquid Glass backdrop whenever wallpaper or theme changes
  useEffect(() => {
    if (!visible || receded || typeof window === 'undefined') return;
    const raf = window.requestAnimationFrame(() => pingCardGlass());
    const t1 = window.setTimeout(() => pingCardGlass(), 220);
    const t2 = window.setTimeout(() => pingCardGlass(), 720);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [visible, receded, wallpaperTone, wallpaperKey, pingCardGlass]);

  // Guarantee Tasks & Apps cards never overlap (including after migrating shorter saved layouts
  // from localStorage or when the Historical Tasks card grows as new tasks arrive).
  useEffect(() => {
    if (!visible || typeof window === 'undefined') return;
    const tasksEl = cardSlotRefs.current.tasks;
    const appsEl = cardSlotRefs.current.apps;
    if (!tasksEl || !appsEl) return;

    const resolveLayout = () => {
      if (dragSessionRef.current?.moved) return;
      const tasksH = tasksEl.offsetHeight;
      const appsH = appsEl.offsetHeight;
      if (!tasksH || !appsH) return;
      const vp = { w: window.innerWidth, h: window.innerHeight };
      const sizes: Record<DesktopCardId, { w: number; h: number }> = {
        tasks: { w: tasksEl.offsetWidth || CARD_WIDTH, h: tasksH },
        apps: { w: appsEl.offsetWidth || CARD_WIDTH, h: appsH },
      };
      setLayout((prev) => {
        const next = resolveDesktopCardOverlap(prev, sizes, vp, 'tasks');
        if (
          next.tasks.x === prev.tasks.x &&
          next.tasks.y === prev.tasks.y &&
          next.apps.x === prev.apps.x &&
          next.apps.y === prev.apps.y
        ) {
          return prev;
        }
        return next;
      });
      window.requestAnimationFrame(() => pingCardGlass());
    };

    resolveLayout();
    const raf = window.requestAnimationFrame(resolveLayout);
    if (typeof ResizeObserver === 'undefined') {
      return () => window.cancelAnimationFrame(raf);
    }
    const ro = new ResizeObserver(resolveLayout);
    ro.observe(tasksEl);
    ro.observe(appsEl);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [visible, pingCardGlass]);

  // Keep dragged cards safely inside viewport bounds on window resize
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      const vp = { w: window.innerWidth, h: window.innerHeight };
      setLayout((prev) => {
        const tasksEl = cardSlotRefs.current.tasks;
        const appEl = cardSlotRefs.current.apps;
        const next: DesktopCardsLayout = {
          tasks: clampDesktopCardPosition(
            prev.tasks,
            {
              w: tasksEl?.offsetWidth || CARD_WIDTH,
              h: tasksEl?.offsetHeight || DEFAULT_CARD_HEIGHT.tasks,
            },
            vp,
          ),
          apps: clampDesktopCardPosition(
            prev.apps,
            {
              w: appEl?.offsetWidth || CARD_WIDTH,
              h: appEl?.offsetHeight || DEFAULT_CARD_HEIGHT.apps,
            },
            vp,
          ),
        };
        if (
          next.tasks.x === prev.tasks.x &&
          next.tasks.y === prev.tasks.y &&
          next.apps.x === prev.apps.x &&
          next.apps.y === prev.apps.y
        ) {
          return prev;
        }
        return next;
      });
      window.requestAnimationFrame(() => pingCardGlass());
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [pingCardGlass]);

  const recentTasks = useMemo(
    () =>
      selectDesktopRecentTasks(
        sessions,
        outputs,
        liveHierarchies,
        t('activity.managed.untitled'),
        3,
      ),
    [sessions, outputs, liveHierarchies, t],
  );

  const allDesktopApps = useMemo(() => selectDesktopClusterApps(apps), [apps]);

  const getCurrentCardSizes = useCallback((): Record<DesktopCardId, { w: number; h: number }> => {
    const measure = (id: DesktopCardId) => {
      const el = cardSlotRefs.current[id];
      return {
        w: el?.offsetWidth || CARD_WIDTH,
        h: el?.offsetHeight || DEFAULT_CARD_HEIGHT[id],
      };
    };
    return { tasks: measure('tasks'), apps: measure('apps') };
  }, []);

  // Global window pointer listeners while a drag session is active
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const flushMove = () => {
      const sess = dragSessionRef.current;
      if (!sess || !sess.pending) return;
      sess.rafId = 0;
      const nextPoint = sess.pending;
      sess.pending = null;
      if (sess.lastPoint && sess.lastPoint.x === nextPoint.x && sess.lastPoint.y === nextPoint.y) {
        return;
      }
      sess.lastPoint = nextPoint;
      const slotEl = cardSlotRefs.current[sess.id];
      if (slotEl) {
        const tx = nextPoint.x - sess.originX;
        const ty = nextPoint.y - sess.originY;
        slotEl.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(1.018)`;
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      const sess = dragSessionRef.current;
      if (!sess || ev.pointerId !== sess.pointerId) return;
      const dx = ev.clientX - sess.startClientX;
      const dy = ev.clientY - sess.startClientY;
      if (!sess.moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        sess.moved = true;
        setDraggingId(sess.id);
      }
      const siblingId: DesktopCardId = sess.id === 'tasks' ? 'apps' : 'tasks';
      const snapped = snapDesktopCardPosition(
        { x: sess.originX + dx, y: sess.originY + dy },
        sess.sizes[sess.id],
        layoutRef.current[siblingId],
        sess.sizes[siblingId],
        sess.viewport,
      );
      sess.pending = snapped;
      if (!sess.rafId) {
        sess.rafId = window.requestAnimationFrame(flushMove);
      }
    };

    const finishDrag = (ev: PointerEvent) => {
      const sess = dragSessionRef.current;
      if (!sess || ev.pointerId !== sess.pointerId) return;
      if (sess.rafId) {
        window.cancelAnimationFrame(sess.rafId);
        sess.rafId = 0;
      }
      const finalId = sess.id;
      const didMove = sess.moved;
      const finalPoint = sess.pending ?? sess.lastPoint;
      const cachedSizes = sess.sizes;
      const cachedViewport = sess.viewport;
      const slotEl = cardSlotRefs.current[finalId];
      if (slotEl) {
        slotEl.style.transform = '';
      }
      dragSessionRef.current = null;
      setDraggingId(null);

      if (didMove) {
        suppressClickUntilRef.current = performance.now() + 220;
        const baseLayout = finalPoint
          ? { ...layoutRef.current, [finalId]: finalPoint }
          : layoutRef.current;
        const siblingId: DesktopCardId = finalId === 'tasks' ? 'apps' : 'tasks';
        const nextLayout = resolveDesktopCardOverlap(
          baseLayout,
          cachedSizes,
          cachedViewport,
          siblingId,
        );
        setLayout(nextLayout);
        persistLayout(nextLayout);
        window.requestAnimationFrame(() => pingCardGlass());
        window.setTimeout(() => pingCardGlass(), 140);
      }
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
    return () => {
      const sess = dragSessionRef.current;
      if (sess) {
        if (sess.rafId) {
          window.cancelAnimationFrame(sess.rafId);
        }
        const slotEl = cardSlotRefs.current[sess.id];
        if (slotEl) {
          slotEl.style.transform = '';
        }
        dragSessionRef.current = null;
      }
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
    };
  }, [pingCardGlass]);

  const beginCardDrag = useCallback(
    (id: DesktopCardId) => (ev: ReactPointerEvent<HTMLDivElement>) => {
      if (ev.button !== 0 || receded) return;
      dragSessionRef.current = {
        id,
        pointerId: ev.pointerId,
        startClientX: ev.clientX,
        startClientY: ev.clientY,
        originX: layoutRef.current[id].x,
        originY: layoutRef.current[id].y,
        sizes: getCurrentCardSizes(),
        viewport:
          typeof window !== 'undefined'
            ? { w: window.innerWidth, h: window.innerHeight }
            : { w: 1440, h: 900 },
        moved: false,
        rafId: 0,
        pending: null,
        lastPoint: null,
      };
    },
    [receded, getCurrentCardSizes],
  );

  const isClickSuppressed = () =>
    typeof performance !== 'undefined' && performance.now() < suppressClickUntilRef.current;

  const handleSelectCardPreset = useCallback(
    (cardId: DesktopCardId, preset: DesktopCardPresetSlot) => {
      const vp =
        typeof window !== 'undefined'
          ? { w: window.innerWidth, h: window.innerHeight }
          : { w: 1440, h: 900 };
      const nextLayout = resolveDesktopCardPresetLayout(
        layoutRef.current,
        cardId,
        preset,
        getCurrentCardSizes(),
        vp,
      );
      setLayout(nextLayout);
      persistLayout(nextLayout);
      if (typeof window !== 'undefined') {
        window.requestAnimationFrame(() => pingCardGlass());
        window.setTimeout(() => pingCardGlass(), 140);
      }
    },
    [getCurrentCardSizes, pingCardGlass],
  );

  const handleResetCardPositions = useCallback(() => {
    const vp =
      typeof window !== 'undefined'
        ? { w: window.innerWidth, h: window.innerHeight }
        : { w: 1440, h: 900 };
    const nextLayout = resolveDesktopCardOverlap(
      DEFAULT_DESKTOP_CARDS_LAYOUT,
      getCurrentCardSizes(),
      vp,
      'tasks',
    );
    setLayout(nextLayout);
    persistLayout(nextLayout);
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => pingCardGlass());
      window.setTimeout(() => pingCardGlass(), 140);
    }
  }, [getCurrentCardSizes, pingCardGlass]);

  const resolveActiveCardPreset = (cardId: DesktopCardId): DesktopCardPresetSlot | null => {
    const vp =
      typeof window !== 'undefined'
        ? { w: window.innerWidth, h: window.innerHeight }
        : { w: 1440, h: 900 };
    const size = getCurrentCardSizes()[cardId];
    const pt = layout[cardId];
    for (const preset of DESKTOP_CARD_PRESET_ORDER) {
      const target = computeDesktopCardPresetPosition(preset, size, vp);
      if (Math.abs(pt.x - target.x) <= 24 && Math.abs(pt.y - target.y) <= 24) {
        return preset;
      }
    }
    return null;
  };

  if (!visible) return null;

  const historyTitle = t('activity.historyPanel.title');
  const appsLabel = t('managed.sidebar.tabApps');
  const launchpadLabel = t('dock.launchpad');
  const hasMoreApps = allDesktopApps.length > 4;
  const visibleApps = hasMoreApps ? allDesktopApps.slice(0, 3) : allDesktopApps.slice(0, 4);
  const glassTint = wallpaperTone === 'light' ? 0.85 : 0.72;
  const glassOptics = wallpaperTone === 'light' ? LIQUID_CARD_OPTICS_LIGHT : LIQUID_CARD_OPTICS_DARK;

  const activeTasksPreset =
    placementMenuCardId === 'tasks' ? resolveActiveCardPreset('tasks') : null;
  const activeAppsPreset =
    placementMenuCardId === 'apps' ? resolveActiveCardPreset('apps') : null;

  const markThumbFailed = (relPath: string) => {
    setFailedThumbs((prev) => (prev[relPath] ? prev : { ...prev, [relPath]: true }));
  };

  return (
    <InertLayer
      as="nav"
      active={Boolean(receded)}
      ref={navRef}
      className="hi0-dentry-layer"
      aria-label={t('managed.desktopEntries.aria')}
      data-wallpaper-tone={wallpaperTone}
      data-receded={receded ? 'true' : undefined}
    >
      {/* Card 1: Historical Tasks — Recent 3 Tasks with Instant Preview Thumbs on Crystal Liquid Glass */}
      {showTasksCard ? (
      <div
        ref={(el) => {
          cardSlotRefs.current.tasks = el;
        }}
        className="hi0-dcard-slot"
        data-glass-skip=""
        data-card-id="tasks"
        data-dragging={draggingId === 'tasks' ? 'true' : undefined}
        style={{ left: `${layout.tasks.x}px`, top: `${layout.tasks.y}px` }}
        onPointerDown={beginCardDrag('tasks')}
      >
        <GlassCard
          tint={glassTint}
          blur={1.6}
          disabled={receded}
          optics={glassOptics}
          className="hi0-dcard hi0-dcard--tasks"
          data-entry="tasks"
          data-has-tasks={recentTasks.length > 0 ? 'true' : 'false'}
          data-unseen={unseenOutputsCount > 0 ? 'true' : undefined}
        >
          <div className="hi0-dcard__head-row">
            <button
              type="button"
              className="hi0-dcard__head"
              data-action="open-tasks"
              aria-label={historyTitle}
              onClick={() => {
                if (isClickSuppressed()) return;
                onOpenTaskHistory(null);
              }}
            >
              <span className="hi0-dcard__title-group">
                <span className="hi0-dcard__title">{historyTitle}</span>
                {unseenOutputsCount > 0 ? (
                  <span className="hi0-dcard__count tabular-nums" data-unseen="true">
                    {unseenOutputsCount > 99 ? '99+' : unseenOutputsCount}
                  </span>
                ) : null}
              </span>
              <ChevronRight
                size={14}
                strokeWidth={2}
                className="hi0-dcard__chev"
                aria-hidden="true"
              />
            </button>
            <ChromeButton
              ref={(el) => {
                placementTriggerRefs.current.tasks = el;
                if (placementMenuCardId === 'tasks') {
                  activePlacementTriggerRef.current = el;
                }
              }}
              type="button"
              className="hi0-dcard__move-btn"
              data-action="move-card-position"
              data-card-id="tasks"
              data-open={placementMenuCardId === 'tasks' || undefined}
              aria-label={t('managed.desktopEntries.moveCardAria', { card: historyTitle })}
              aria-haspopup="menu"
              aria-expanded={placementMenuCardId === 'tasks'}
              aria-controls={
                placementMenuCardId === 'tasks' ? 'hi0-dcard-placement-tasks' : undefined
              }
              title={t('managed.desktopEntries.moveCardAria', { card: historyTitle })}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                if (isClickSuppressed()) return;
                activePlacementTriggerRef.current = placementTriggerRefs.current.tasks;
                setPlacementMenuCardId((prev) => (prev === 'tasks' ? null : 'tasks'));
              }}
            >
              <LayoutGrid size={12} strokeWidth={1.9} aria-hidden="true" />
            </ChromeButton>
          </div>

          <PlacementMenu
            id="hi0-dcard-placement-tasks"
            open={placementMenuCardId === 'tasks'}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setPlacementMenuCardId(null);
            }}
            triggerRef={activePlacementTriggerRef}
            ariaLabel={t('managed.desktopEntries.moveCardAria', { card: historyTitle })}
            columns={2}
            className="hi0-dcard__placement-menu"
            itemClassName="hi0-dcard__placement-item"
            items={[
              ...DESKTOP_CARD_PRESET_ORDER.map((preset) => ({
                id: preset,
                label: t(DESKTOP_CARD_PRESET_LABEL_KEY[preset]),
                checked: activeTasksPreset === preset,
                dataSlot: preset,
                onSelect: () => handleSelectCardPreset('tasks', preset),
              })),
              {
                id: 'reset',
                label: t('managed.desktopEntries.resetPosition'),
                fullWidth: true,
                dataAction: 'reset-card-position',
                onSelect: handleResetCardPositions,
              },
            ]}
          />

          {recentTasks.length > 0 ? (
            <div className="hi0-dcard__tasks" role="list" aria-label={historyTitle}>
              {recentTasks.map((task) => {
                const thumbs = selectTaskThumbDeliverables(task.outputs, 3);
                const clock = task.updatedAt ? formatClockTime(task.updatedAt, false) : '';

                return (
                  <div
                    key={task.id}
                    role="listitem"
                    className="hi0-dcard__task"
                    data-status={task.status}
                  >
                    <button
                      type="button"
                      className="hi0-dcard__task-main"
                      aria-label={t('activity.historyPanel.openTaskAria', { title: task.title })}
                      onClick={() => {
                        if (isClickSuppressed()) return;
                        onOpenTaskHistory(task.sessionId);
                      }}
                    >
                      <span
                        className="hi0-dcard__task-dot"
                        data-status={task.status}
                        aria-hidden="true"
                      />
                      <span className="hi0-dcard__task-copy">
                        <span className="hi0-dcard__task-title">{task.title}</span>
                        <span className="hi0-dcard__task-meta">
                          {clock ? <span>{clock}</span> : null}
                          {task.outputs.length > 0 ? (
                            <span className="hi0-dcard__task-count tabular-nums">
                              {tp('activity.run.deliverables', task.outputs.length)}
                            </span>
                          ) : null}
                        </span>
                      </span>
                    </button>

                    {thumbs.length > 0 ? (
                      <div className="hi0-dcard__task-thumbs">
                        {thumbs.map((outItem) => {
                          const rel = normalizeWorkspaceRel(outItem.path);
                          const title = cleanOutputDisplayTitle(outItem);
                          const showImage = isImageOutputItem(outItem) && !failedThumbs[rel];
                          const badge = deliverableMicroBadge(outItem.name);
                          return (
                            <button
                              key={rel}
                              type="button"
                              className="hi0-dcard__thumb-chip"
                              data-kind={showImage ? 'image' : badge.kind}
                              title={title}
                              aria-label={`${t('activity.historyPanel.previewAction')}: ${title}`}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                if (isClickSuppressed()) return;
                                if (onOpenOutputItem) {
                                  const rect = ev.currentTarget.getBoundingClientRect();
                                  onOpenOutputItem(rel, task.outputs, {
                                    left: rect.left,
                                    top: rect.top,
                                    width: rect.width,
                                    height: rect.height,
                                  });
                                } else {
                                  onOpenTaskHistory(task.sessionId);
                                }
                              }}
                            >
                              {showImage ? (
                                <img
                                  src={buildOutputThumbUrl(
                                    outItem.previewPath || rel,
                                    outItem.mtimeMs,
                                    140,
                                  )}
                                  alt=""
                                  loading="lazy"
                                  draggable={false}
                                  onError={() => markThumbFailed(rel)}
                                />
                              ) : (
                                <span className="hi0-dcard__thumb-pill" data-kind={badge.kind}>
                                  <span className="hi0-dcard__thumb-ext">{badge.ext}</span>
                                  <span className="hi0-dcard__thumb-name">{title}</span>
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <button
              type="button"
              className="hi0-dcard__tasks-empty"
              onClick={() => {
                if (isClickSuppressed()) return;
                onOpenTaskHistory(null);
              }}
            >
              {t('activity.historyPanel.desktopCardEmpty')}
            </button>
          )}
        </GlassCard>
      </div>
      ) : null}

      {/* Card 2: Apps / Launchpad on Crystal Liquid Glass (Draggable) */}
      <div
        ref={(el) => {
          cardSlotRefs.current.apps = el;
        }}
        className="hi0-dcard-slot"
        data-glass-skip=""
        data-card-id="apps"
        data-dragging={draggingId === 'apps' ? 'true' : undefined}
        style={{ left: `${layout.apps.x}px`, top: `${layout.apps.y}px` }}
        onPointerDown={beginCardDrag('apps')}
      >
        <GlassCard
          tint={glassTint}
          blur={1.6}
          disabled={receded}
          optics={glassOptics}
          className="hi0-dcard hi0-dcard--apps"
          data-entry="apps"
        >
          <div className="hi0-dcard__head-row">
            <button
              type="button"
              className="hi0-dcard__head"
              data-action="open-launchpad"
              aria-label={t('managed.desktopCard.openAppsAria', {
                apps: appsLabel,
                launchpad: launchpadLabel,
              })}
              onClick={() => {
                if (isClickSuppressed()) return;
                onOpenLaunchpad();
              }}
            >
              <span className="hi0-dcard__title-group">
                <span className="hi0-dcard__title">{appsLabel}</span>
              </span>
              <ChevronRight
                size={14}
                strokeWidth={2}
                className="hi0-dcard__chev"
                aria-hidden="true"
              />
            </button>
            <ChromeButton
              ref={(el) => {
                placementTriggerRefs.current.apps = el;
                if (placementMenuCardId === 'apps') {
                  activePlacementTriggerRef.current = el;
                }
              }}
              type="button"
              className="hi0-dcard__move-btn"
              data-action="move-card-position"
              data-card-id="apps"
              data-open={placementMenuCardId === 'apps' || undefined}
              aria-label={t('managed.desktopEntries.moveCardAria', { card: appsLabel })}
              aria-haspopup="menu"
              aria-expanded={placementMenuCardId === 'apps'}
              aria-controls={
                placementMenuCardId === 'apps' ? 'hi0-dcard-placement-apps' : undefined
              }
              title={t('managed.desktopEntries.moveCardAria', { card: appsLabel })}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                if (isClickSuppressed()) return;
                activePlacementTriggerRef.current = placementTriggerRefs.current.apps;
                setPlacementMenuCardId((prev) => (prev === 'apps' ? null : 'apps'));
              }}
            >
              <LayoutGrid size={12} strokeWidth={1.9} aria-hidden="true" />
            </ChromeButton>
          </div>

          <PlacementMenu
            id="hi0-dcard-placement-apps"
            open={placementMenuCardId === 'apps'}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setPlacementMenuCardId(null);
            }}
            triggerRef={activePlacementTriggerRef}
            ariaLabel={t('managed.desktopEntries.moveCardAria', { card: appsLabel })}
            columns={2}
            className="hi0-dcard__placement-menu"
            itemClassName="hi0-dcard__placement-item"
            items={[
              ...DESKTOP_CARD_PRESET_ORDER.map((preset) => ({
                id: preset,
                label: t(DESKTOP_CARD_PRESET_LABEL_KEY[preset]),
                checked: activeAppsPreset === preset,
                dataSlot: preset,
                onSelect: () => handleSelectCardPreset('apps', preset),
              })),
              {
                id: 'reset',
                label: t('managed.desktopEntries.resetPosition'),
                fullWidth: true,
                dataAction: 'reset-card-position',
                onSelect: handleResetCardPositions,
              },
            ]}
          />

          <div className="hi0-dcard__apps-grid">
            {visibleApps.map((app) => {
              const title = formatAppTitle(app, locale);
              return (
                <button
                  key={app.id}
                  type="button"
                  className="hi0-dcard__app"
                  data-app={app.id}
                  data-running={app.running ? 'true' : undefined}
                  title={title}
                  onClick={() => {
                    if (isClickSuppressed()) return;
                    if (onLaunchApp) {
                      onLaunchApp(app);
                    } else {
                      onOpenLaunchpad();
                    }
                  }}
                >
                  <span className="hi0-dcard__app-icon" aria-hidden="true">
                    <AppIcon app={app} size={36} />
                    {app.running ? <span className="hi0-dcard__app-pip" /> : null}
                  </span>
                  <span className="hi0-dcard__app-name">{title}</span>
                </button>
              );
            })}

            {hasMoreApps || visibleApps.length === 0 ? (
              <button
                type="button"
                className="hi0-dcard__app hi0-dcard__app--more"
                aria-label={launchpadLabel}
                onClick={() => {
                  if (isClickSuppressed()) return;
                  onOpenLaunchpad();
                }}
              >
                <span className="hi0-dcard__app-more-plate" aria-hidden="true">
                  <LayoutGrid size={17} strokeWidth={1.85} />
                </span>
                <span className="hi0-dcard__app-name">{launchpadLabel}</span>
              </button>
            ) : null}
          </div>
        </GlassCard>
      </div>
    </InertLayer>
  );
}
