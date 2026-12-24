import {
  AppWindow,
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  FileCode2,
  FileText,
  FolderOutput,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  MessageSquare,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Sliders,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AppIcon } from '../AppIcon';
import { formatAppTitle, isDesktopGuiApp, type GuestAppInfo } from '../app-catalog';
import { useI18n, type LocaleId, type MessageKey } from '../i18n';
import { extractFileExtension } from '../lib/file-types';
import {
  buildOutputThumbUrl,
  deliverableBoardKind,
  isImageOutputItem,
  normalizeWorkspaceRel,
} from '../lib/outputs-model';
import type { LiveWorkspaceOutput } from '../types/activity';
import { Button, EmptyState, Input, SegmentedControl, Tooltip } from '../ui';
import type { ManagedSessionStatus, ManagedSessionSummary } from './types';
import type { DesktopWidgetItem } from './useDesktopCustomization';
import { deleteManagedSession, renameManagedSession } from './useManagedAgent';
import './desktop-sidebar.css';

export type DesktopSidebarTab = 'outputs' | 'sessions' | 'apps';
export type DesktopSidebarView = 'home' | DesktopSidebarTab;
export type DesktopWidgetPresetKind = 'clock-card' | 'system-stats' | 'quick-apps';

export interface DesktopEdgeSidebarProps {
  visible: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Smoothly tucks the collapsed top-edge Notch when top banners or live voice subtitles own top-center. */
  notchTucked?: boolean;
  outputs: readonly LiveWorkspaceOutput[];
  unseenOutputsCount: number;
  apps: readonly GuestAppInfo[];
  sessions: readonly ManagedSessionSummary[];
  activeSessionId: string | null;
  widgetCount: number;
  /** Currently mounted desktop wallpaper cards so the Bento Dashboard reflects live toggle state. */
  desktopWidgets?: readonly DesktopWidgetItem[];
  onTogglePresetWidget?: (preset: DesktopWidgetPresetKind) => void;
  onRequestCustomWidget?: () => void;
  hasUpdateAvailable?: boolean;
  defaultTab?: DesktopSidebarTab;
  tab?: DesktopSidebarTab;
  onTabChange?: (tab: DesktopSidebarTab) => void;
  defaultSessionQuery?: string;
  defaultAppQuery?: string;
  defaultEditingSessionId?: string | null;
  defaultConfirmDeleteSessionId?: string | null;
  onOpenOutputsBoard: () => void;
  onOpenOutputItem: (relPath: string, siblings: LiveWorkspaceOutput[]) => void;
  onLaunchApp: (app: GuestAppInfo) => void;
  onClearWidgets: () => void;
  onSelectSession: (sessionId: string) => void;
  onOpenSessionPanel?: (sessionId: string) => void;
  onCreateNewSession: () => void;
  onRenameSession?: (sessionId: string, title: string) => Promise<unknown> | void;
  onDeleteSession?: (sessionId: string) => Promise<unknown> | void;
  onOpenAgentSettings: () => void;
  onOpenSystemSettings: () => void;
  /** Live active browser canvas recovery state (prevents minimized/collapsed pages from vanishing). */
  activeBrowserTabCount?: number;
  browserCanvasMinimized?: boolean;
  browserOverviewActive?: boolean;
  activeBrowserTitles?: readonly string[];
  onResumeBrowserCanvas?: () => void;
  /** Open Wayland desktop application windows underneath Fullscreen Web Overview for 1-click bidirectional switching. */
  activeWaylandWindowCount?: number;
  activeWaylandTitles?: readonly string[];
  onSwitchToWaylandDesktop?: () => void;
  /** Recently stashed deliverable info + monotonic pulse sequence for left-edge stash feedback. */
  stashedDeliverableTitle?: string | null;
  stashPulseSeq?: number;
  onRestoreStashedDeliverable?: () => void;
  /** Optional legacy compatibility callbacks kept so existing callers typecheck cleanly */
  onLaunchBrowser?: () => void;
  onLaunchTerminal?: () => void;
  onOpenLaunchpad?: () => void;
  onOpenWallpapers?: () => void;
}

const EXCLUDED_SIDEBAR_APP_IDS = new Set([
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

function stripDesktopSuffix(rawId: string): string {
  return rawId
    .trim()
    .toLowerCase()
    .replace(/\.desktop$/, '');
}

function isExcludedSidebarAppId(rawId: string): boolean {
  const cleanId = stripDesktopSuffix(rawId);
  if (!cleanId || EXCLUDED_SIDEBAR_APP_IDS.has(cleanId)) return true;
  return (
    cleanId.endsWith('.footclient') ||
    cleanId.endsWith('-footclient') ||
    cleanId.endsWith('.foot-server') ||
    cleanId.endsWith('-foot-server')
  );
}

function resolveCanonicalSidebarAppId(app: GuestAppInfo, rawId: string): string {
  const cleanId = stripDesktopSuffix(rawId);
  if (
    cleanId === 'foot' ||
    cleanId === 'terminal' ||
    cleanId === 'x-terminal-emulator' ||
    cleanId === 'org.codeberg.dnkl.foot' ||
    cleanId === 'org-codeberg-dnkl-foot' ||
    cleanId.endsWith('.foot') ||
    cleanId.endsWith('-foot') ||
    (app.wmAppIds ?? []).some((w) => w.trim().toLowerCase() === 'foot') ||
    (app.title ?? '').trim().toLowerCase() === 'foot'
  ) {
    return 'foot';
  }
  if (
    cleanId === 'chromium' ||
    cleanId === 'chromium-browser' ||
    cleanId === 'org.chromium.chromium' ||
    cleanId === 'org-chromium-chromium'
  ) {
    return 'chromium';
  }
  return cleanId;
}

export function isActiveManagedSessionStatus(status: ManagedSessionStatus): boolean {
  return status === 'running' || status === 'waiting_question' || status === 'waiting_human';
}

export function deduplicateSidebarApps(apps: readonly GuestAppInfo[]): GuestAppInfo[] {
  const byCanonicalId = new Map<string, GuestAppInfo>();
  for (const app of apps) {
    if (!isDesktopGuiApp(app) || app.installed === false) continue;
    const rawId = app.id.trim().toLowerCase();
    if (isExcludedSidebarAppId(rawId)) continue;
    const canonicalId = resolveCanonicalSidebarAppId(app, rawId);
    const normalizedApp =
      canonicalId === 'foot' || canonicalId === 'chromium' ? { ...app, id: canonicalId } : app;
    const existing = byCanonicalId.get(canonicalId);
    if (!existing) {
      byCanonicalId.set(canonicalId, normalizedApp);
    } else {
      const preferIncomingBase = existing.kind !== 'builtin' && normalizedApp.kind === 'builtin';
      const base = preferIncomingBase ? normalizedApp : existing;
      const running = existing.running || normalizedApp.running;
      const pid =
        (existing.running ? existing.pid : null) ??
        (normalizedApp.running ? normalizedApp.pid : null) ??
        existing.pid ??
        normalizedApp.pid;
      byCanonicalId.set(canonicalId, {
        ...base,
        running,
        pid,
      });
    }
  }

  return Array.from(byCanonicalId.values()).sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    return 0;
  });
}

export function groupSidebarSessions(
  sessions: readonly ManagedSessionSummary[],
  query = '',
): { active: ManagedSessionSummary[]; recent: ManagedSessionSummary[] } {
  const q = query.trim().toLowerCase();
  const active: ManagedSessionSummary[] = [];
  const recent: ManagedSessionSummary[] = [];

  const sorted = [...sessions].sort(
    (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0),
  );

  for (const sess of sorted) {
    if (q) {
      const hay = [sess.title, sess.lastMessagePreview ?? '', sess.model, sess.provider]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) continue;
    }
    if (isActiveManagedSessionStatus(sess.status)) {
      active.push(sess);
    } else {
      recent.push(sess);
    }
  }

  return { active, recent };
}

export function formatOutputCardTitle(item: Pick<LiveWorkspaceOutput, 'name' | 'title'>): string {
  const explicit = item.title?.trim();
  if (explicit) return explicit;
  const ext = extractFileExtension(item.name);
  const stem = (ext ? item.name.slice(0, -ext.length) : item.name)
    .replace(/^\d{4}-\d{2}-\d{2}[-_\s]+/, '')
    .trim();
  if (!stem) return item.name;
  const spaced = stem.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!spaced) return item.name;
  if (/^[a-z0-9\s]+$/.test(spaced)) {
    return spaced.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  }
  return spaced;
}

export type SidebarOutputKind = 'app' | 'doc' | 'data' | 'code' | 'image' | 'file';

const SIDEBAR_CODE_EXT_RE =
  /^\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|sh|zsh|bash|css|scss|sql|yaml|yml|toml|c|cpp|h|java|swift)$/i;

export function resolveSidebarOutputKind(item: LiveWorkspaceOutput): SidebarOutputKind {
  if (isImageOutputItem(item)) return 'image';
  const boardKind = deliverableBoardKind(item.name);
  if (boardKind === 'web') return 'app';
  if (boardKind === 'data') return 'data';
  if (SIDEBAR_CODE_EXT_RE.test(extractFileExtension(item.name))) return 'code';
  if (boardKind === 'doc') return 'doc';
  return 'file';
}

export interface CollapsedSidebarOutput {
  readonly item: LiveWorkspaceOutput;
  readonly displayTitle: string;
  readonly kind: SidebarOutputKind;
  readonly duplicateCount: number;
}

/**
 * Collapses repeated runs of identically-titled deliverables (e.g. 3 saved copies of "中国象棋")
 * into a single clean sidebar row pointing to the latest file, preserving an unobtrusive `×N` count.
 */
export function collapseSidebarOutputs(
  sortedItems: readonly LiveWorkspaceOutput[],
): CollapsedSidebarOutput[] {
  const result: CollapsedSidebarOutput[] = [];
  const indexByKey = new Map<string, number>();

  for (const item of sortedItems) {
    const displayTitle = formatOutputCardTitle(item);
    const kind = resolveSidebarOutputKind(item);
    const key = `${kind}:${displayTitle.toLowerCase()}`;
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      const prev = result[existingIdx]!;
      result[existingIdx] = {
        ...prev,
        duplicateCount: prev.duplicateCount + 1,
      };
    } else {
      indexByKey.set(key, result.length);
      result.push({
        item,
        displayTitle,
        kind,
        duplicateCount: 1,
      });
    }
  }

  return result;
}

export function cleanMessagePreview(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatSidebarRelativeTime(
  tsMs: number | undefined,
  locale: LocaleId,
  tFn: (key: MessageKey, params?: Record<string, string | number>) => string,
  nowMs = Date.now(),
): string {
  if (!tsMs || !Number.isFinite(tsMs) || tsMs <= 0) return '';
  const deltaSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (deltaSec < 45) return tFn('managed.sidebar.timeJustNow');
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return tFn('managed.sidebar.timeMinutesAgo', { count: Math.max(1, mins) });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return tFn('managed.sidebar.timeHoursAgo', { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return tFn('managed.sidebar.timeDaysAgo', { count: days });
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
    }).format(new Date(tsMs));
  } catch {
    return '';
  }
}

export interface SidebarSessionInteractionState {
  editingSessionId: string | null;
  editingDraft: string;
  confirmDeleteSessionId: string | null;
}

export type SidebarSessionInteractionAction =
  | { type: 'start_rename'; sessionId: string; currentTitle: string }
  | { type: 'change_draft'; draft: string }
  | { type: 'cancel_rename' }
  | { type: 'finish_rename' }
  | { type: 'arm_delete'; sessionId: string }
  | { type: 'cancel_delete' }
  | { type: 'confirm_delete' }
  | { type: 'reset' };

export function reduceSidebarSessionInteraction(
  state: SidebarSessionInteractionState,
  action: SidebarSessionInteractionAction,
): SidebarSessionInteractionState {
  switch (action.type) {
    case 'start_rename':
      return {
        editingSessionId: action.sessionId,
        editingDraft: action.currentTitle,
        confirmDeleteSessionId: null,
      };
    case 'change_draft':
      return { ...state, editingDraft: action.draft };
    case 'cancel_rename':
    case 'finish_rename':
      return { ...state, editingSessionId: null, editingDraft: '' };
    case 'arm_delete':
      return {
        editingSessionId: null,
        editingDraft: '',
        confirmDeleteSessionId: action.sessionId,
      };
    case 'cancel_delete':
    case 'confirm_delete':
      return { ...state, confirmDeleteSessionId: null };
    case 'reset':
      return {
        editingSessionId: null,
        editingDraft: '',
        confirmDeleteSessionId: null,
      };
  }
}

export function resolveCommittedRenameTitle(draft: string, previousTitle: string): string | null {
  const next = draft.replace(/\s+/g, ' ').trim();
  const prev = previousTitle.replace(/\s+/g, ' ').trim();
  if (!next || next === prev) return null;
  return next;
}

function sessionStatusLabel(
  status: ManagedSessionStatus,
  tFn: (key: MessageKey) => string,
): string | null {
  switch (status) {
    case 'running':
      return tFn('managed.sidebar.statusRunning');
    case 'waiting_question':
    case 'waiting_human':
      return tFn('managed.sidebar.statusWaiting');
    case 'error':
      return tFn('managed.sidebar.statusError');
    case 'cancelled':
      return tFn('managed.sidebar.statusCancelled');
    default:
      return null;
  }
}

function sidebarOutputKindLabel(kind: SidebarOutputKind, tFn: (key: MessageKey) => string): string {
  switch (kind) {
    case 'app':
      return tFn('managed.sidebar.kindApp');
    case 'doc':
      return tFn('managed.sidebar.kindDoc');
    case 'data':
      return tFn('managed.sidebar.kindData');
    case 'code':
      return tFn('managed.sidebar.kindCode');
    case 'image':
      return tFn('managed.sidebar.kindImage');
    default:
      return tFn('managed.sidebar.kindFile');
  }
}

function renderSidebarOutputGlyph(kind: SidebarOutputKind) {
  switch (kind) {
    case 'app':
      return <Layers size={14.5} strokeWidth={1.9} aria-hidden="true" />;
    case 'data':
      return <Table2 size={14.5} strokeWidth={1.9} aria-hidden="true" />;
    case 'code':
      return <FileCode2 size={14.5} strokeWidth={1.9} aria-hidden="true" />;
    case 'image':
      return <ImageIcon size={14.5} strokeWidth={1.9} aria-hidden="true" />;
    default:
      return <FileText size={14.5} strokeWidth={1.9} aria-hidden="true" />;
  }
}

export function DesktopEdgeSidebar({
  visible,
  open,
  onOpenChange,
  notchTucked = false,
  outputs,
  unseenOutputsCount,
  apps,
  sessions,
  activeSessionId,
  widgetCount,
  desktopWidgets = [],
  onTogglePresetWidget,
  onRequestCustomWidget,
  hasUpdateAvailable = false,
  defaultTab,
  tab: controlledTab,
  onTabChange,
  defaultSessionQuery = '',
  defaultAppQuery = '',
  defaultEditingSessionId = null,
  defaultConfirmDeleteSessionId = null,
  onOpenOutputsBoard,
  onOpenOutputItem,
  onLaunchApp,
  onClearWidgets,
  onSelectSession,
  onOpenSessionPanel,
  onCreateNewSession,
  onRenameSession,
  onDeleteSession,
  onOpenAgentSettings,
  onOpenSystemSettings,
  activeBrowserTabCount = 0,
  browserCanvasMinimized = false,
  browserOverviewActive = false,
  activeBrowserTitles = [],
  onResumeBrowserCanvas,
  activeWaylandWindowCount = 0,
  activeWaylandTitles = [],
  onSwitchToWaylandDesktop,
  stashedDeliverableTitle = null,
  stashPulseSeq = 0,
  onRestoreStashedDeliverable,
  onOpenLaunchpad,
}: DesktopEdgeSidebarProps) {
  const { t, locale } = useI18n();
  const baseId = useId();
  const hasExplicitTabMode = controlledTab !== undefined || defaultTab !== undefined;
  const [uncontrolledView, setUncontrolledView] = useState<DesktopSidebarView>(
    () => controlledTab ?? defaultTab ?? 'home',
  );
  const currentView: DesktopSidebarView = controlledTab ?? uncontrolledView;
  const currentTab: DesktopSidebarTab = currentView === 'home' ? 'outputs' : currentView;

  const [appQuery, setAppQuery] = useState(defaultAppQuery);
  const [sessionQuery, setSessionQuery] = useState(defaultSessionQuery);
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});
  const [optimisticTitles, setOptimisticTitles] = useState<Record<string, string>>({});
  const [stashPulsing, setStashPulsing] = useState(false);
  const [notchNow, setNotchNow] = useState<Date>(() => new Date());
  const lastStashPulseSeqRef = useRef(stashPulseSeq);

  useEffect(() => {
    if (!visible || typeof window === 'undefined') return;
    setNotchNow(new Date());
    const timer = window.setInterval(() => setNotchNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, [visible]);

  useEffect(() => {
    if (stashPulseSeq <= 0 || stashPulseSeq === lastStashPulseSeqRef.current) return;
    lastStashPulseSeqRef.current = stashPulseSeq;
    setStashPulsing(true);
    if (typeof window === 'undefined') return;
    const timer = window.setTimeout(() => {
      setStashPulsing(false);
    }, 1_450);
    return () => window.clearTimeout(timer);
  }, [stashPulseSeq]);

  const [interaction, setInteraction] = useState<SidebarSessionInteractionState>(() => {
    const targetSess = defaultEditingSessionId
      ? sessions.find((s) => s.id === defaultEditingSessionId)
      : null;
    return {
      editingSessionId: defaultEditingSessionId,
      editingDraft: targetSess?.title ?? '',
      confirmDeleteSessionId: defaultConfirmDeleteSessionId,
    };
  });

  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const skipNextBlurCommitRef = useRef(false);
  const notchTriggerRef = useRef<HTMLButtonElement | null>(null);
  const dashboardPanelRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(open);

  // Move focus into Bento Dashboard on open, trap Tab inside while open, and restore focus to Top Notch on close
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (open && !wasOpenRef.current) {
      const raf = window.requestAnimationFrame(() => {
        const panel = dashboardPanelRef.current;
        if (!panel) return;
        const firstFocusable = panel.querySelector<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        (firstFocusable ?? panel).focus();
      });
      wasOpenRef.current = true;
      return () => window.cancelAnimationFrame(raf);
    }
    if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      notchTriggerRef.current?.focus();
    }
    return undefined;
  }, [open]);

  useEffect(() => {
    if (!open || !visible || typeof window === 'undefined') return;
    const onTabKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Tab') return;
      const panel = dashboardPanelRef.current;
      if (!panel) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (ev.shiftKey) {
        if (!active || !panel.contains(active) || active === first) {
          ev.preventDefault();
          last.focus();
        }
      } else if (!active || !panel.contains(active) || active === last) {
        ev.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onTabKeyDown, true);
    return () => window.removeEventListener('keydown', onTabKeyDown, true);
  }, [open, visible]);

  const handleSetView = useCallback(
    (next: DesktopSidebarView) => {
      if (controlledTab === undefined) {
        setUncontrolledView(next);
      }
      if (next !== 'home') {
        onTabChange?.(next);
      }
      setInteraction((prev) => reduceSidebarSessionInteraction(prev, { type: 'reset' }));
    },
    [controlledTab, onTabChange],
  );

  const handleSetTab = useCallback(
    (next: DesktopSidebarTab) => {
      handleSetView(next);
    },
    [handleSetView],
  );

  // Clear ephemeral inline edit/delete states (and return drill-down to home) when drawer closes
  useEffect(() => {
    if (!open) {
      setInteraction((prev) =>
        prev.editingSessionId || prev.confirmDeleteSessionId
          ? reduceSidebarSessionInteraction(prev, { type: 'reset' })
          : prev,
      );
      if (!hasExplicitTabMode && controlledTab === undefined) {
        setUncontrolledView('home');
      }
    }
  }, [controlledTab, hasExplicitTabMode, open]);

  // Focus inline rename input when entering rename mode
  useEffect(() => {
    if (interaction.editingSessionId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [interaction.editingSessionId]);

  const sortedFileOutputs = useMemo(
    () =>
      outputs
        .filter((item) => !item.isDirectory)
        .slice()
        .sort((a, b) => (b.mtimeMs || b.createdAtMs || 0) - (a.mtimeMs || a.createdAtMs || 0)),
    [outputs],
  );

  const collapsedOutputs = useMemo(
    () => collapseSidebarOutputs(sortedFileOutputs),
    [sortedFileOutputs],
  );

  const dedupedApps = useMemo(() => deduplicateSidebarApps(apps), [apps]);

  const filteredApps = useMemo(() => {
    const q = appQuery.trim().toLowerCase();
    if (!q) return dedupedApps;
    return dedupedApps.filter((app) => {
      const localized = formatAppTitle(app, locale).toLowerCase();
      const rawTitle = (app.title ?? '').toLowerCase();
      return (
        localized.includes(q) ||
        rawTitle.includes(q) ||
        app.id.toLowerCase().includes(q) ||
        (app.category?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [dedupedApps, appQuery, locale]);

  const groupedSessions = useMemo(
    () => groupSidebarSessions(sessions, sessionQuery),
    [sessions, sessionQuery],
  );

  const activeTotalCount = useMemo(
    () => sessions.filter((s) => isActiveManagedSessionStatus(s.status)).length,
    [sessions],
  );

  // Global Cmd+B / Ctrl+B sidebar toggle & Escape close (cancelling inline delete/rename first)
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (
        (ev.metaKey || ev.ctrlKey) &&
        !ev.shiftKey &&
        !ev.altKey &&
        ev.key.toLowerCase() === 'b'
      ) {
        if (document.querySelector('[role="dialog"]:not(#hi0-bento-workspace)')) return;
        ev.preventDefault();
        onOpenChange(!open);
        return;
      }
      if (ev.key === 'Escape' && open) {
        if (document.querySelector('[role="dialog"]:not(#hi0-bento-workspace)')) return;
        if (interaction.editingSessionId) {
          ev.preventDefault();
          skipNextBlurCommitRef.current = true;
          setInteraction((prev) =>
            reduceSidebarSessionInteraction(prev, { type: 'cancel_rename' }),
          );
          return;
        }
        if (interaction.confirmDeleteSessionId) {
          ev.preventDefault();
          setInteraction((prev) =>
            reduceSidebarSessionInteraction(prev, { type: 'cancel_delete' }),
          );
          return;
        }
        if (!hasExplicitTabMode && currentView !== 'home') {
          ev.preventDefault();
          handleSetView('home');
          return;
        }
        ev.preventDefault();
        onOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    currentView,
    handleSetView,
    hasExplicitTabMode,
    interaction.confirmDeleteSessionId,
    interaction.editingSessionId,
    onOpenChange,
    open,
    visible,
  ]);

  const commitInlineRename = useCallback(
    (sess: ManagedSessionSummary, draft: string) => {
      const prevTitle = optimisticTitles[sess.id] ?? sess.title ?? '';
      const committed = resolveCommittedRenameTitle(draft, prevTitle);
      setInteraction((prev) => reduceSidebarSessionInteraction(prev, { type: 'finish_rename' }));
      if (!committed) return;
      setOptimisticTitles((prev) => ({ ...prev, [sess.id]: committed }));
      const handler =
        onRenameSession ?? ((id: string, nextTitle: string) => renameManagedSession(id, nextTitle));
      const clearOptimistic = () => {
        setOptimisticTitles((prev) => {
          if (!(sess.id in prev)) return prev;
          const next = { ...prev };
          delete next[sess.id];
          return next;
        });
      };
      void Promise.resolve(handler(sess.id, committed))
        .then((result) => {
          // Clear local optimistic title once server settles (or rolls back cleanly on null/false failure)
          if (result === null || result === false || result !== undefined) {
            clearOptimistic();
          }
        })
        .catch(() => {
          clearOptimistic();
        });
    },
    [onRenameSession, optimisticTitles],
  );

  const executeConfirmedDelete = useCallback(
    (sessionId: string) => {
      setInteraction((prev) => reduceSidebarSessionInteraction(prev, { type: 'confirm_delete' }));
      const handler = onDeleteSession ?? ((id: string) => deleteManagedSession(id));
      void Promise.resolve(handler(sessionId)).catch(() => {
        // Handled by caller/store
      });
    },
    [onDeleteSession],
  );

  if (!visible) {
    return null;
  }

  const badgeCount = unseenOutputsCount + (hasUpdateAvailable ? 1 : 0);
  const showMinimizedCanvasPill =
    !open && browserCanvasMinimized && activeBrowserTabCount > 0 && Boolean(onResumeBrowserCanvas);
  const showWaylandSwitchPill =
    !open &&
    !showMinimizedCanvasPill &&
    browserOverviewActive &&
    activeWaylandWindowCount > 0 &&
    Boolean(onSwitchToWaylandDesktop);
  const showStashedDeliverablePill =
    !open &&
    !showMinimizedCanvasPill &&
    !showWaylandSwitchPill &&
    activeBrowserTabCount === 0 &&
    Boolean(stashedDeliverableTitle) &&
    Boolean(onRestoreStashedDeliverable);
  const showSidebarActiveCanvasStrip =
    (activeBrowserTabCount > 0 && Boolean(onResumeBrowserCanvas)) ||
    (activeWaylandWindowCount > 0 && Boolean(onSwitchToWaylandDesktop)) ||
    (Boolean(stashedDeliverableTitle) && Boolean(onRestoreStashedDeliverable));

  const renderOutputRow = (entry: CollapsedSidebarOutput) => {
    const { item, displayTitle, kind, duplicateCount } = entry;
    const rel = normalizeWorkspaceRel(item.path);
    const isRealImage = kind === 'image' && !failedThumbs[rel];
    const kindLabel = sidebarOutputKindLabel(kind, t);
    const ts = item.mtimeMs || item.createdAtMs || 0;
    const relTime = formatSidebarRelativeTime(ts, locale, t);
    const metaParts = [
      kindLabel,
      relTime,
      duplicateCount > 1 ? t('managed.sidebar.duplicateCount', { count: duplicateCount }) : '',
    ].filter(Boolean);

    return (
      <li key={item.path}>
        <button
          type="button"
          className="hi0-dsidebar__out-row"
          data-output-kind={kind}
          data-action="open-output-card"
          title={`${displayTitle} (${item.name})`}
          onClick={() => {
            onOpenChange(false);
            onOpenOutputItem(item.path, sortedFileOutputs);
          }}
        >
          <span className="hi0-dsidebar__out-glyph" data-kind={kind}>
            {isRealImage ? (
              <img
                src={buildOutputThumbUrl(item.previewPath || item.path, item.mtimeMs, 160)}
                alt={displayTitle}
                loading="lazy"
                decoding="async"
                draggable={false}
                className="hi0-dsidebar__out-thumb"
                onError={() => setFailedThumbs((prev) => ({ ...prev, [rel]: true }))}
              />
            ) : (
              renderSidebarOutputGlyph(kind)
            )}
          </span>

          <span className="hi0-dsidebar__out-copy">
            <span className="hi0-dsidebar__out-title">{displayTitle}</span>
            <span className="hi0-dsidebar__out-meta tabular-nums">{metaParts.join(' · ')}</span>
          </span>

          <ArrowUpRight
            size={13}
            strokeWidth={1.9}
            className="hi0-dsidebar__row-arrow"
            aria-hidden="true"
          />
        </button>
      </li>
    );
  };

  const renderSessionRow = (sess: ManagedSessionSummary) => {
    const isSelected = sess.id === activeSessionId;
    const isEditing = interaction.editingSessionId === sess.id;
    const isConfirmingDelete = interaction.confirmDeleteSessionId === sess.id;
    const resolvedTitle =
      (optimisticTitles[sess.id] && sess.title !== optimisticTitles[sess.id]
        ? optimisticTitles[sess.id]
        : sess.title?.trim()) || t('activity.managed.untitled');
    const preview = cleanMessagePreview(sess.lastMessagePreview);
    const statusText = sessionStatusLabel(sess.status, t);
    const relTime = formatSidebarRelativeTime(sess.updatedAt || sess.createdAt, locale, t);
    const renameInputId = `${baseId}-rename-${sess.id}`;

    return (
      <li key={sess.id}>
        <div
          className="hi0-dsidebar__session-row"
          data-session-id={sess.id}
          data-status={sess.status}
          data-selected={isSelected || undefined}
          data-editing={isEditing || undefined}
          data-confirming-delete={isConfirmingDelete || undefined}
        >
          {isEditing ? (
            <div className="hi0-dsidebar__rename-box">
              <span
                className="hi0-dsidebar__status-dot"
                data-status={sess.status}
                aria-hidden="true"
              />
              <label className="hi0-dsidebar-sr-only" htmlFor={renameInputId}>
                {t('managed.sidebar.renameSessionAria')}
              </label>
              <input
                ref={renameInputRef}
                id={renameInputId}
                type="text"
                className="hi0-dsidebar__rename-input"
                data-action="rename-session-input"
                value={interaction.editingDraft}
                onChange={(ev) =>
                  setInteraction((prev) =>
                    reduceSidebarSessionInteraction(prev, {
                      type: 'change_draft',
                      draft: ev.target.value,
                    }),
                  )
                }
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter') {
                    ev.preventDefault();
                    ev.stopPropagation();
                    skipNextBlurCommitRef.current = true;
                    commitInlineRename(sess, interaction.editingDraft);
                  } else if (ev.key === 'Escape') {
                    ev.preventDefault();
                    ev.stopPropagation();
                    skipNextBlurCommitRef.current = true;
                    setInteraction((prev) =>
                      reduceSidebarSessionInteraction(prev, { type: 'cancel_rename' }),
                    );
                  }
                }}
                onBlur={() => {
                  if (skipNextBlurCommitRef.current) {
                    skipNextBlurCommitRef.current = false;
                    return;
                  }
                  commitInlineRename(sess, interaction.editingDraft);
                }}
              />
            </div>
          ) : (
            <>
              <button
                type="button"
                className="hi0-dsidebar__session-hit"
                data-action="select-session"
                onClick={() => {
                  onOpenChange(false);
                  onSelectSession(sess.id);
                  onOpenSessionPanel?.(sess.id);
                }}
              >
                <span className="hi0-dsidebar__session-top">
                  <span
                    className="hi0-dsidebar__status-dot"
                    data-status={sess.status}
                    aria-hidden="true"
                  />
                  <span className="hi0-dsidebar__session-title">{resolvedTitle}</span>
                  {statusText ? (
                    <span className="hi0-dsidebar__session-status-tag" data-status={sess.status}>
                      {statusText}
                    </span>
                  ) : relTime ? (
                    <span className="hi0-dsidebar__session-time tabular-nums">{relTime}</span>
                  ) : null}
                </span>

                {preview ? <span className="hi0-dsidebar__session-preview">{preview}</span> : null}
              </button>

              <div className="hi0-dsidebar__session-actions">
                {isConfirmingDelete ? (
                  <>
                    <button
                      type="button"
                      className="hi0-dsidebar__confirm-btn"
                      data-action="confirm-delete-session"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        executeConfirmedDelete(sess.id);
                      }}
                    >
                      <Check size={11.5} aria-hidden="true" />
                      <span>{t('managed.sidebar.confirmDelete')}</span>
                    </button>
                    <Tooltip content={t('common.cancel')}>
                      <button
                        type="button"
                        className="hi0-dsidebar__icon-action"
                        data-action="cancel-delete-session"
                        aria-label={t('common.cancel')}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setInteraction((prev) =>
                            reduceSidebarSessionInteraction(prev, { type: 'cancel_delete' }),
                          );
                        }}
                      >
                        <X size={12.5} aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </>
                ) : (
                  <>
                    <Tooltip content={t('managed.sidebar.renameSessionAria')}>
                      <button
                        type="button"
                        className="hi0-dsidebar__icon-action"
                        data-action="rename-session"
                        aria-label={t('managed.sidebar.renameSessionAria')}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          skipNextBlurCommitRef.current = false;
                          setInteraction((prev) =>
                            reduceSidebarSessionInteraction(prev, {
                              type: 'start_rename',
                              sessionId: sess.id,
                              currentTitle: resolvedTitle,
                            }),
                          );
                        }}
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </button>
                    </Tooltip>
                    <Tooltip content={t('managed.sidebar.deleteSessionAria')}>
                      <button
                        type="button"
                        className="hi0-dsidebar__icon-action hi0-dsidebar__icon-action--danger"
                        data-action="delete-session"
                        aria-label={t('managed.sidebar.deleteSessionAria')}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setInteraction((prev) =>
                            reduceSidebarSessionInteraction(prev, {
                              type: 'arm_delete',
                              sessionId: sess.id,
                            }),
                          );
                        }}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </li>
    );
  };

  const notchTimeStr = notchNow.toLocaleTimeString(locale === 'zh-Hans' ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  return (
    <>
      {/* Liquid-Cutout Waterfall Dynamic Island Notch (morphs seamlessly into expanded waterfall sheet) */}
      <div
        className="hi0-edge-dock-cluster hi0-top-notch-shell"
        data-open={open ? 'true' : 'false'}
        data-tucked={notchTucked && !open ? 'true' : undefined}
      >
        <button
          ref={notchTriggerRef}
          type="button"
          className="hi0-edge-trigger hi0-top-notch"
          data-open={open ? 'true' : 'false'}
          data-stash-pulse={stashPulsing ? 'true' : undefined}
          data-unseen={badgeCount > 0 ? 'true' : undefined}
          aria-expanded={open}
          aria-controls="hi0-bento-workspace"
          aria-label={t('managed.sidebar.openAria')}
          onClick={() => onOpenChange(!open)}
        >
          <span className="hi0-top-notch__dot" aria-hidden="true" />
          <span className="hi0-top-notch__time tabular-nums">{notchTimeStr}</span>
          {badgeCount > 0 ? (
            <span
              className="hi0-edge-trigger__badge hi0-top-notch__badge tabular-nums"
              aria-hidden="true"
            >
              +{badgeCount > 9 ? '9' : badgeCount}
            </span>
          ) : null}
        </button>

        {showMinimizedCanvasPill ? (
          <button
            type="button"
            className="hi0-edge-canvas-pill"
            data-action="resume-minimized-canvas"
            aria-label={t('managed.sidebar.stashedPillAria')}
            title={
              activeBrowserTitles.length > 0
                ? activeBrowserTitles.join(' · ')
                : t('managed.sidebar.activeCanvasTitle')
            }
            onClick={() => onResumeBrowserCanvas?.()}
          >
            <LayoutGrid size={13} strokeWidth={1.9} aria-hidden="true" />
            <span className="hi0-edge-canvas-pill__text tabular-nums">
              {t('managed.sidebar.activeCanvasPages', { count: activeBrowserTabCount })}
            </span>
          </button>
        ) : showWaylandSwitchPill ? (
          <button
            type="button"
            className="hi0-edge-canvas-pill"
            data-action="switch-to-wayland-desktop"
            aria-label={t('managed.sidebar.activeDesktopAppsTitle')}
            title={
              activeWaylandTitles.length > 0
                ? activeWaylandTitles.join(' · ')
                : t('managed.sidebar.activeDesktopAppsTitle')
            }
            onClick={() => onSwitchToWaylandDesktop?.()}
          >
            <AppWindow size={13} strokeWidth={1.9} aria-hidden="true" />
            <span className="hi0-edge-canvas-pill__text tabular-nums">
              {activeWaylandWindowCount === 1 && activeWaylandTitles[0]
                ? t('managed.sidebar.switchToDesktopApp', { title: activeWaylandTitles[0] })
                : t('managed.sidebar.switchToDesktopCount', { count: activeWaylandWindowCount })}
            </span>
          </button>
        ) : showStashedDeliverablePill ? (
          <button
            type="button"
            className="hi0-edge-canvas-pill"
            data-action="restore-stashed-deliverable"
            aria-label={t('managed.sidebar.restoreDeliverable')}
            title={stashedDeliverableTitle ?? t('managed.sidebar.restoreDeliverable')}
            onClick={() => onRestoreStashedDeliverable?.()}
          >
            <Layers size={13} strokeWidth={1.9} aria-hidden="true" />
            <span className="hi0-edge-canvas-pill__text">{stashedDeliverableTitle}</span>
          </button>
        ) : null}
      </div>

      {/* Subtle backdrop scrim when Waterfall Dynamic Island is expanded */}
      {open ? (
        <div className="hi0-edge-backdrop" aria-hidden="true" onClick={() => onOpenChange(false)} />
      ) : null}

      <aside
        ref={dashboardPanelRef}
        id="hi0-bento-workspace"
        role={open ? 'dialog' : undefined}
        aria-modal={open ? true : undefined}
        tabIndex={open ? -1 : undefined}
        className="hi0-edge-sidebar hi0-dsidebar hi0-bento-dash"
        data-open={open}
        data-view={currentView}
        aria-label={t('managed.sidebar.aria')}
        aria-hidden={!open || undefined}
        inert={!open ? true : undefined}
      >
        <div className="hi0-dsidebar__inner">
          {hasExplicitTabMode || currentView !== 'home' ? (
            <header className="hi0-dsidebar__header">
              {hasExplicitTabMode ? (
                <div className="hi0-dsidebar__seg-wrap">
                  <SegmentedControl
                    className="hi0-dsidebar__seg"
                    label={t('managed.sidebar.tabsAria')}
                    value={currentTab}
                    onValueChange={(val) => handleSetTab(val as DesktopSidebarTab)}
                    options={[
                      {
                        value: 'outputs',
                        label: t('managed.sidebar.tabOutputs'),
                        accessory:
                          unseenOutputsCount > 0 ? (
                            <span className="hi0-dsidebar__tab-pill tabular-nums">
                              {unseenOutputsCount}
                            </span>
                          ) : undefined,
                      },
                      {
                        value: 'sessions',
                        label: t('managed.sidebar.historyAction'),
                        accessory:
                          activeTotalCount > 0 ? (
                            <span className="hi0-dsidebar__tab-dot" aria-hidden="true" />
                          ) : undefined,
                      },
                      {
                        value: 'apps',
                        label: t('managed.sidebar.tabApps'),
                      },
                    ]}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  className="hi0-dsidebar__back-btn"
                  data-action="back-to-home"
                  onClick={() => handleSetView('home')}
                >
                  <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
                  <span>
                    {currentView === 'apps'
                      ? t('managed.sidebar.tabApps')
                      : currentView === 'sessions'
                        ? t('managed.sidebar.historyAction')
                        : t('managed.sidebar.tabOutputs')}
                  </span>
                </button>
              )}

              <div className="hi0-dsidebar__header-actions">
                <button
                  type="button"
                  className="hi0-dsidebar__close"
                  onClick={() => onOpenChange(false)}
                  aria-label={t('common.close')}
                  title={`${t('common.close')} (Esc)`}
                >
                  <X size={14} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
            </header>
          ) : null}

          <div className="hi0-dsidebar__body">
            {currentView === 'home' ? (
              <div
                className="hi0-dsidebar__home hi0-bento-dash__home"
                data-sidebar-layout="waterfall-island"
              >
                {/* Live Stage Strip (only shown when active pages / Wayland windows / stashed card exist) */}
                {showSidebarActiveCanvasStrip ? (
                  <section
                    className="hi0-dsidebar__live-strip"
                    data-sidebar-section="active-canvas"
                    aria-label={t('managed.sidebar.activeCanvasTitle')}
                  >
                    {activeBrowserTabCount > 0 && onResumeBrowserCanvas ? (
                      <button
                        type="button"
                        className="hi0-dsidebar__live-pill"
                        data-action="resume-active-canvas"
                        onClick={() => {
                          onOpenChange(false);
                          onResumeBrowserCanvas();
                        }}
                      >
                        <span className="hi0-dsidebar__live-dot" aria-hidden="true" />
                        <span className="hi0-dsidebar__live-label">
                          {activeBrowserTitles[0] || t('managed.sidebar.activeCanvasTitle')}
                        </span>
                        <span className="hi0-dsidebar__live-meta tabular-nums">
                          {t('managed.sidebar.activeCanvasPages', { count: activeBrowserTabCount })}
                        </span>
                        <ArrowUpRight size={12} strokeWidth={2} aria-hidden="true" />
                      </button>
                    ) : null}

                    {activeWaylandWindowCount > 0 && onSwitchToWaylandDesktop ? (
                      <button
                        type="button"
                        className="hi0-dsidebar__live-pill"
                        data-action="switch-wayland-desktop-sidebar"
                        onClick={() => {
                          onOpenChange(false);
                          onSwitchToWaylandDesktop();
                        }}
                      >
                        <AppWindow size={13} strokeWidth={1.9} aria-hidden="true" />
                        <span className="hi0-dsidebar__live-label">
                          {activeWaylandTitles[0] || t('managed.sidebar.activeDesktopAppsTitle')}
                        </span>
                        <ArrowUpRight size={12} strokeWidth={2} aria-hidden="true" />
                      </button>
                    ) : null}

                    {stashedDeliverableTitle && onRestoreStashedDeliverable ? (
                      <button
                        type="button"
                        className="hi0-dsidebar__live-pill"
                        data-action="restore-deliverable-sidebar"
                        onClick={() => {
                          onOpenChange(false);
                          onRestoreStashedDeliverable();
                        }}
                      >
                        <Layers size={13} strokeWidth={1.9} aria-hidden="true" />
                        <span className="hi0-dsidebar__live-label">{stashedDeliverableTitle}</span>
                        <ArrowUpRight size={12} strokeWidth={2} aria-hidden="true" />
                      </button>
                    ) : null}
                  </section>
                ) : null}

                {/* Zone 1: Outputs › (with small corner Settings gear button) */}
                <section
                  className="hi0-island-zone"
                  data-sidebar-section="outputs"
                  aria-label={t('managed.sidebar.tabOutputs')}
                >
                  <div className="hi0-island-zone__head">
                    <button
                      type="button"
                      className="hi0-island-zone__title-btn"
                      data-action="open-outputs-board"
                      title={t('managed.sidebar.openOutputsBoard')}
                      onClick={() => {
                        onOpenChange(false);
                        onOpenOutputsBoard();
                      }}
                    >
                      <span>{t('managed.sidebar.tabOutputs')}</span>
                      {collapsedOutputs.length > 0 ? (
                        <span className="hi0-dsidebar__count tabular-nums">
                          {collapsedOutputs.length}
                        </span>
                      ) : null}
                      {unseenOutputsCount > 0 ? (
                        <span className="hi0-dsidebar__tab-pill tabular-nums">
                          +{unseenOutputsCount}
                        </span>
                      ) : null}
                      <ChevronRight
                        size={14}
                        strokeWidth={2}
                        className="hi0-dsidebar__section-arrow"
                        aria-hidden="true"
                      />
                    </button>

                    <button
                      type="button"
                      className="hi0-island-gear-btn"
                      data-action="open-system-settings"
                      aria-label={t('catalog.app.settings')}
                      title={t('catalog.app.settings')}
                      onClick={() => {
                        onOpenChange(false);
                        onOpenSystemSettings();
                      }}
                    >
                      <Settings size={15} strokeWidth={1.85} aria-hidden="true" />
                      {hasUpdateAvailable ? (
                        <span className="hi0-island-gear-btn__dot" aria-hidden="true" />
                      ) : null}
                    </button>
                  </div>

                  {collapsedOutputs.length === 0 ? (
                    <p className="hi0-island-empty-caption">{t('managed.sidebar.noOutputs')}</p>
                  ) : (
                    <ul className="hi0-dsidebar__out-list hi0-bento-out-grid">
                      {collapsedOutputs.slice(0, 6).map((entry) => renderOutputRow(entry))}
                    </ul>
                  )}
                </section>

                {/* Zone 2: Launchpad-Style Large App Icons + Direct Launchpad Entry */}
                {dedupedApps.length > 0 ? (
                  <section
                    className="hi0-island-zone hi0-island-zone--divider"
                    data-sidebar-section="apps"
                    aria-label={t('managed.sidebar.tabApps')}
                  >
                    <div className="hi0-island-zone__head">
                      <button
                        type="button"
                        className="hi0-island-zone__title-btn"
                        data-action="open-apps-launcher"
                        onClick={() => {
                          if (onOpenLaunchpad) {
                            onOpenChange(false);
                            onOpenLaunchpad();
                          } else {
                            handleSetView('apps');
                          }
                        }}
                      >
                        <span>{t('managed.sidebar.tabApps')}</span>
                        <ChevronRight
                          size={14}
                          strokeWidth={2}
                          className="hi0-dsidebar__section-arrow"
                          aria-hidden="true"
                        />
                      </button>
                    </div>

                    <ul className="hi0-island-app-grid">
                      {dedupedApps.slice(0, 8).map((app) => {
                        const title = formatAppTitle(app, locale);
                        return (
                          <li key={app.id} className="hi0-island-app-cell">
                            <button
                              type="button"
                              className="hi0-island-app-tile"
                              data-app-id={app.id}
                              data-running={app.running || undefined}
                              title={title}
                              onClick={() => {
                                onOpenChange(false);
                                onLaunchApp(app);
                              }}
                            >
                              <span className="hi0-island-app-tile__icon">
                                <AppIcon app={app} size={48} />
                              </span>
                              <span className="hi0-island-app-tile__name">{title}</span>
                              {app.running ? (
                                <span
                                  className="hi0-dsidebar__app-dot"
                                  aria-label={t('managed.sidebar.appRunning')}
                                />
                              ) : null}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ) : null}
              </div>
            ) : currentView === 'outputs' ? (
              <div className="hi0-dsidebar__panel" data-tab-panel="outputs">
                <button
                  type="button"
                  className="hi0-dsidebar__top-link"
                  data-action="open-outputs-board"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenOutputsBoard();
                  }}
                >
                  <FolderOutput size={14} aria-hidden="true" />
                  <span className="hi0-dsidebar__top-link-label">
                    {t('managed.sidebar.openOutputsBoard')}
                  </span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>

                {collapsedOutputs.length === 0 ? (
                  <div className="hi0-dsidebar__empty-wrap">
                    <EmptyState
                      icon={<FolderOutput size={22} strokeWidth={1.6} />}
                      title={t('managed.sidebar.noOutputs')}
                    />
                  </div>
                ) : (
                  <ul className="hi0-dsidebar__out-list">
                    {collapsedOutputs.slice(0, 30).map((entry) => renderOutputRow(entry))}
                  </ul>
                )}
              </div>
            ) : currentView === 'apps' ? (
              <div className="hi0-dsidebar__panel" data-tab-panel="apps">
                {dedupedApps.length > 6 ? (
                  <div className="hi0-dsidebar__search-box">
                    <Search size={13.5} className="hi0-dsidebar__search-glyph" aria-hidden="true" />
                    <Input
                      label={t('managed.sidebar.searchAppsLabel')}
                      hideLabel
                      type="search"
                      className="hi0-dsidebar__search-input"
                      placeholder={t('managed.sidebar.searchAppsPlaceholder')}
                      value={appQuery}
                      onChange={(ev) => setAppQuery(ev.target.value)}
                    />
                    {appQuery ? (
                      <Tooltip content={t('common.close')}>
                        <button
                          type="button"
                          className="hi0-dsidebar__search-clear"
                          aria-label={t('common.close')}
                          onClick={() => setAppQuery('')}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      </Tooltip>
                    ) : null}
                  </div>
                ) : null}

                {dedupedApps.length === 0 ? (
                  <div className="hi0-dsidebar__empty-wrap">
                    <EmptyState
                      icon={<AppWindow size={22} strokeWidth={1.6} />}
                      title={t('managed.sidebar.noApps')}
                    />
                  </div>
                ) : filteredApps.length === 0 ? (
                  <div className="hi0-dsidebar__empty-wrap">
                    <EmptyState
                      icon={<Search size={20} strokeWidth={1.6} />}
                      title={t('managed.sidebar.noAppsMatch')}
                    />
                  </div>
                ) : (
                  <ul className="hi0-dsidebar__app-list">
                    {filteredApps.map((app) => {
                      const title = formatAppTitle(app, locale);
                      return (
                        <li key={app.id}>
                          <button
                            type="button"
                            className="hi0-dsidebar__app-row"
                            data-app-id={app.id}
                            data-running={app.running || undefined}
                            onClick={() => {
                              onOpenChange(false);
                              onLaunchApp(app);
                            }}
                          >
                            <span className="hi0-dsidebar__app-row-icon">
                              <AppIcon app={app} size={20} />
                            </span>
                            <span className="hi0-dsidebar__app-row-title">{title}</span>
                            {app.running ? (
                              <span className="hi0-dsidebar__app-running">
                                <span className="hi0-dsidebar__app-dot" aria-hidden="true" />
                                <span>{t('managed.sidebar.appRunning')}</span>
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {widgetCount > 0 ? (
                  <div className="hi0-dsidebar__widget-strip" data-action="widget-reset-bar">
                    <span className="hi0-dsidebar__widget-count tabular-nums">
                      {t('managed.sidebar.activeWidgets', { count: widgetCount })}
                    </span>
                    <button
                      type="button"
                      className="hi0-dsidebar__widget-reset"
                      onClick={() => onClearWidgets()}
                    >
                      <RotateCcw size={11.5} strokeWidth={2} aria-hidden="true" />
                      <span>{t('managed.sidebar.resetCleanDesktop')}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="hi0-dsidebar__panel" data-tab-panel="sessions">
                <div className="hi0-dsidebar__sessions-toolbar">
                  {sessions.length > 3 ? (
                    <div className="hi0-dsidebar__search-box">
                      <Search
                        size={13.5}
                        className="hi0-dsidebar__search-glyph"
                        aria-hidden="true"
                      />
                      <Input
                        label={t('managed.sidebar.searchSessionsLabel')}
                        hideLabel
                        type="search"
                        className="hi0-dsidebar__search-input"
                        placeholder={t('managed.sidebar.searchSessionsPlaceholder')}
                        value={sessionQuery}
                        onChange={(ev) => setSessionQuery(ev.target.value)}
                      />
                      {sessionQuery ? (
                        <Tooltip content={t('common.close')}>
                          <button
                            type="button"
                            className="hi0-dsidebar__search-clear"
                            aria-label={t('common.close')}
                            onClick={() => setSessionQuery('')}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      ) : null}
                    </div>
                  ) : null}

                  <Button
                    variant="secondary"
                    size="sm"
                    className="hi0-dsidebar__new-session-btn"
                    data-action="new-session"
                    onClick={() => {
                      onOpenChange(false);
                      onCreateNewSession();
                    }}
                  >
                    <Plus size={13.5} aria-hidden="true" />
                    <span>{t('managed.orb.newSession')}</span>
                  </Button>
                </div>

                {sessions.length === 0 ? (
                  <div className="hi0-dsidebar__empty-wrap">
                    <EmptyState
                      icon={<MessageSquare size={22} strokeWidth={1.6} />}
                      title={t('managed.orb.emptyHint')}
                    />
                  </div>
                ) : groupedSessions.active.length === 0 && groupedSessions.recent.length === 0 ? (
                  <div className="hi0-dsidebar__empty-wrap">
                    <EmptyState
                      icon={<Search size={20} strokeWidth={1.6} />}
                      title={t('managed.sidebar.noSessionsMatch')}
                    />
                  </div>
                ) : (
                  <div className="hi0-dsidebar__session-groups">
                    {groupedSessions.active.length > 0 ? (
                      <section
                        className="hi0-dsidebar__group"
                        data-session-group="active"
                        aria-label={t('managed.sidebar.sessionsActive')}
                      >
                        <div className="hi0-dsidebar__section-head">
                          <span className="hi0-dsidebar__section-label">
                            {t('managed.sidebar.sessionsActive')}
                          </span>
                          <span className="hi0-dsidebar__count tabular-nums">
                            {groupedSessions.active.length}
                          </span>
                        </div>
                        <ul className="hi0-dsidebar__session-list">
                          {groupedSessions.active.map((s) => renderSessionRow(s))}
                        </ul>
                      </section>
                    ) : null}

                    {groupedSessions.recent.length > 0 ? (
                      <section
                        className="hi0-dsidebar__group"
                        data-session-group="recent"
                        aria-label={t('managed.sidebar.sessionsRecent')}
                      >
                        <div className="hi0-dsidebar__section-head">
                          <span className="hi0-dsidebar__section-label">
                            {t('managed.sidebar.sessionsRecent')}
                          </span>
                          <span className="hi0-dsidebar__count tabular-nums">
                            {groupedSessions.recent.length}
                          </span>
                        </div>
                        <ul className="hi0-dsidebar__session-list">
                          {groupedSessions.recent.map((s) => renderSessionRow(s))}
                        </ul>
                      </section>
                    ) : null}
                  </div>
                )}
              </div>
            )}
          </div>

          {hasExplicitTabMode ? (
            <footer className="hi0-dsidebar__footer" data-sidebar-section="bottom-bar">
              <button
                type="button"
                className="hi0-dsidebar__foot-ghost"
                data-action="open-agent-settings"
                onClick={() => {
                  onOpenChange(false);
                  onOpenAgentSettings();
                }}
              >
                <Sliders size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>{t('managed.sidebar.agentSettings')}</span>
              </button>

              <button
                type="button"
                className="hi0-dsidebar__foot-ghost hi0-dsidebar__foot-ghost--full"
                data-action="open-system-settings"
                onClick={() => {
                  onOpenChange(false);
                  onOpenSystemSettings();
                }}
              >
                <Settings size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>{t('catalog.app.settings')}</span>
                {hasUpdateAvailable ? (
                  <span className="hi0-dsidebar__update-dot" aria-hidden="true" />
                ) : null}
                <ChevronRight
                  size={13}
                  strokeWidth={1.9}
                  className="hi0-dsidebar__foot-chevron"
                  aria-hidden="true"
                />
              </button>
            </footer>
          ) : null}
        </div>
      </aside>
    </>
  );
}
