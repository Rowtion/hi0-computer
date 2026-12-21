import {
  AppWindow,
  ArrowLeft,
  Check,
  ChevronRight,
  ExternalLink,
  FolderOutput,
  Layers,
  LayoutGrid,
  MessageSquare,
  PanelLeft,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Sliders,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AppIcon } from '../AppIcon';
import { formatAppTitle, isDesktopGuiApp, type GuestAppInfo } from '../app-catalog';
import { OutputFileIcon } from '../components/OutputFileIcon';
import { useI18n, type LocaleId, type MessageKey } from '../i18n';
import { extractFileExtension } from '../lib/file-types';
import {
  buildOutputThumbUrl,
  buildSnippetCacheKey,
  canFetchTextSnippet,
  deliverableBoardKind,
  deliverableKindMeta,
  fetchOutputSnippetsConcurrently,
  getCachedSnippet,
  isImageOutputItem,
  normalizeWorkspaceRel,
} from '../lib/outputs-model';
import { formatByteSize, parseDelimitedRows } from '../native-apps/activity-helpers';
import type { LiveWorkspaceOutput } from '../types/activity';
import { Badge, Button, EmptyState, Input, SegmentedControl, Tooltip } from '../ui';
import type { ManagedSessionStatus, ManagedSessionSummary } from './types';
import { deleteManagedSession, renameManagedSession } from './useManagedAgent';
import './desktop-sidebar.css';

export type DesktopSidebarTab = 'outputs' | 'sessions' | 'apps';
export type DesktopSidebarView = 'home' | DesktopSidebarTab;

export interface DesktopEdgeSidebarProps {
  visible: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  outputs: readonly LiveWorkspaceOutput[];
  unseenOutputsCount: number;
  apps: readonly GuestAppInfo[];
  sessions: readonly ManagedSessionSummary[];
  activeSessionId: string | null;
  widgetCount: number;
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
  return rawId.trim().toLowerCase().replace(/\.desktop$/, '');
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
      const preferIncomingBase =
        existing.kind !== 'builtin' && normalizedApp.kind === 'builtin';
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
      const hay = [
        sess.title,
        sess.lastMessagePreview ?? '',
        sess.model,
        sess.provider,
      ]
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

export function formatOutputCardTitle(
  item: Pick<LiveWorkspaceOutput, 'name' | 'title'>,
): string {
  const explicit = item.title?.trim();
  if (explicit) return explicit;
  const ext = extractFileExtension(item.name);
  const stem = (ext ? item.name.slice(0, -ext.length) : item.name).trim();
  if (!stem) return item.name;
  const spaced = stem.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!spaced) return item.name;
  if (/^[a-z0-9\s]+$/.test(spaced)) {
    return spaced.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  }
  return spaced;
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

export function resolveCommittedRenameTitle(
  draft: string,
  previousTitle: string,
): string | null {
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

export function DesktopEdgeSidebar({
  visible,
  open,
  onOpenChange,
  outputs,
  unseenOutputsCount,
  apps,
  sessions,
  activeSessionId,
  widgetCount,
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
}: DesktopEdgeSidebarProps) {
  const { t, locale } = useI18n();
  const baseId = useId();
  const hasExplicitTabMode = controlledTab !== undefined || defaultTab !== undefined;
  const [uncontrolledView, setUncontrolledView] = useState<DesktopSidebarView>(
    () => controlledTab ?? defaultTab ?? 'home',
  );
  const currentView: DesktopSidebarView = controlledTab ?? uncontrolledView;
  const currentTab: DesktopSidebarTab =
    currentView === 'home' ? 'outputs' : currentView;

  const [appQuery, setAppQuery] = useState(defaultAppQuery);
  const [sessionQuery, setSessionQuery] = useState(defaultSessionQuery);
  const [snippets, setSnippets] = useState<Record<string, string>>({});
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});
  const [optimisticTitles, setOptimisticTitles] = useState<Record<string, string>>({});
  const [stashPulsing, setStashPulsing] = useState(false);
  const lastStashPulseSeqRef = useRef(stashPulseSeq);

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

  // Clear ephemeral inline edit/delete states (and return drill-down to 3-section home) when drawer closes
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

  // Lazily load concise text/CSV snippets for visible doc & data cards when Outputs section/tab is open
  useEffect(() => {
    if (!visible || !open || (currentView !== 'outputs' && currentView !== 'home')) return;
    const signal = { cancelled: false };
    const candidates = sortedFileOutputs
      .filter((item) => canFetchTextSnippet(item.name))
      .slice(0, 12);

    const immediate: Record<string, string> = {};
    const toFetch: LiveWorkspaceOutput[] = [];
    for (const item of candidates) {
      const rel = normalizeWorkspaceRel(item.path);
      const key = buildSnippetCacheKey(rel, item.mtimeMs);
      const cached = getCachedSnippet(rel, item.mtimeMs);
      if (cached !== undefined) {
        immediate[key] = cached;
      } else {
        toFetch.push(item);
      }
    }
    if (Object.keys(immediate).length > 0) {
      setSnippets((prev) => ({ ...prev, ...immediate }));
    }
    if (toFetch.length === 0) return;

    void fetchOutputSnippetsConcurrently(
      toFetch,
      (cacheKey, _rel, text) => {
        setSnippets((prev) => ({ ...prev, [cacheKey]: text }));
      },
      signal,
      3,
    );
    return () => {
      signal.cancelled = true;
    };
  }, [visible, open, currentView, sortedFileOutputs]);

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
        if (document.querySelector('[role="dialog"]')) return;
        ev.preventDefault();
        onOpenChange(!open);
        return;
      }
      if (ev.key === 'Escape' && open) {
        if (document.querySelector('[role="dialog"]')) return;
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
        ev.preventDefault();
        onOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    onOpenChange,
    open,
    visible,
    interaction.editingSessionId,
    interaction.confirmDeleteSessionId,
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
      void Promise.resolve(handler(sess.id, committed)).catch(() => {
        setOptimisticTitles((prev) => {
          const next = { ...prev };
          delete next[sess.id];
          return next;
        });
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

  const orderedHomeSessions = useMemo(
    () => [...groupedSessions.active, ...groupedSessions.recent],
    [groupedSessions.active, groupedSessions.recent],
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
  const showSidebarActiveCanvasCard =
    (activeBrowserTabCount > 0 && Boolean(onResumeBrowserCanvas)) ||
    (activeWaylandWindowCount > 0 && Boolean(onSwitchToWaylandDesktop)) ||
    (Boolean(stashedDeliverableTitle) && Boolean(onRestoreStashedDeliverable));

  const renderOutputCardItem = (item: LiveWorkspaceOutput, compact = false) => {
    const rel = normalizeWorkspaceRel(item.path);
    const kind = deliverableBoardKind(item.name);
    const kindMeta = deliverableKindMeta(kind, t);
    const displayTitle = formatOutputCardTitle(item);
    const ext = extractFileExtension(item.name).replace(/^\./, '').toUpperCase();
    const isImg = isImageOutputItem(item) && !failedThumbs[rel];
    const cacheKey = buildSnippetCacheKey(rel, item.mtimeMs);
    const snippet =
      snippets[cacheKey] ??
      (canFetchTextSnippet(item.name) ? getCachedSnippet(rel, item.mtimeMs) : undefined);
    const miniSheet =
      kind === 'data' && snippet
        ? parseDelimitedRows(
            snippet,
            extractFileExtension(item.name) === '.tsv' ? '\t' : ',',
            3,
          ).map((row) => row.slice(0, 3))
        : null;
    const ts = item.mtimeMs || item.createdAtMs || 0;
    const relTime = formatSidebarRelativeTime(ts, locale, t);
    const sizeLabel = item.size > 0 ? formatByteSize(item.size) : '';
    const statsParts = compact ? [relTime || sizeLabel].filter(Boolean) : [sizeLabel, relTime].filter(Boolean);

    return (
      <li key={item.path}>
        <button
          type="button"
          className="hi0-dsidebar__out-card"
          data-output-kind={kind}
          data-compact={compact ? 'true' : undefined}
          data-action="open-output-card"
          title={`${displayTitle} (${item.name})`}
          onClick={() => {
            onOpenChange(false);
            onOpenOutputItem(item.path, sortedFileOutputs);
          }}
        >
          <div className="hi0-dsidebar__out-stage">
            {isImg ? (
              <img
                src={buildOutputThumbUrl(item.previewPath || item.path, item.mtimeMs, 520)}
                alt={displayTitle}
                loading="lazy"
                decoding="async"
                draggable={false}
                className="hi0-dsidebar__out-img"
                onError={() => setFailedThumbs((prev) => ({ ...prev, [rel]: true }))}
              />
            ) : kind === 'web' ? (
              <div className="hi0-dsidebar__out-web" aria-hidden="true">
                <div className="hi0-dsidebar__out-web-bar">
                  <span className="hi0-dsidebar__out-web-dot" />
                  <span className="hi0-dsidebar__out-web-dot" />
                  <span className="hi0-dsidebar__out-web-dot" />
                  <span className="hi0-dsidebar__out-web-file">{item.name}</span>
                </div>
                <div className="hi0-dsidebar__out-web-canvas">
                  <OutputFileIcon name={item.name} size={18} />
                  <div className="hi0-dsidebar__out-web-blocks">
                    <span className="hi0-dsidebar__out-web-block hi0-dsidebar__out-web-block--wide" />
                    <span className="hi0-dsidebar__out-web-block" />
                    <span className="hi0-dsidebar__out-web-block" />
                  </div>
                </div>
              </div>
            ) : kind === 'data' ? (
              <div className="hi0-dsidebar__out-paper" aria-hidden="true">
                <div className="hi0-dsidebar__out-paper-head">
                  <span className="hi0-dsidebar__out-paper-file">{item.name}</span>
                  <span className="hi0-dsidebar__out-paper-ext">{ext || 'DATA'}</span>
                </div>
                <div className="hi0-dsidebar__out-grid">
                  {(miniSheet && miniSheet.length > 0
                    ? miniSheet
                    : [
                        ['', '', ''],
                        ['', '', ''],
                        ['', '', ''],
                      ]
                  ).map((row, ri) => (
                    <div key={ri} className="hi0-dsidebar__out-grid-row">
                      {[0, 1, 2].map((ci) => (
                        <span key={ci} className="hi0-dsidebar__out-grid-cell">
                          {miniSheet && miniSheet.length > 0 ? (
                            row[ci] || '—'
                          ) : (
                            <span className="hi0-dsidebar__out-grid-bar" />
                          )}
                        </span>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="hi0-dsidebar__out-paper" aria-hidden="true">
                <div className="hi0-dsidebar__out-paper-head">
                  <span className="hi0-dsidebar__out-paper-file">{item.name}</span>
                  <span className="hi0-dsidebar__out-paper-ext">{ext || 'DOC'}</span>
                </div>
                {snippet ? (
                  <div className="hi0-dsidebar__out-lines">
                    {snippet
                      .split(/\r?\n/)
                      .map((l) => l.replace(/^#+\s*/, '').trim())
                      .filter(Boolean)
                      .slice(0, compact ? 2 : 3)
                      .map((line, li) => (
                        <span key={li} className="hi0-dsidebar__out-line-text">
                          {line}
                        </span>
                      ))}
                  </div>
                ) : (
                  <div className="hi0-dsidebar__out-rules">
                    <span className="hi0-dsidebar__out-rule hi0-dsidebar__out-rule--title" />
                    <span className="hi0-dsidebar__out-rule" />
                    <span className="hi0-dsidebar__out-rule hi0-dsidebar__out-rule--mid" />
                    {!compact ? (
                      <span className="hi0-dsidebar__out-rule hi0-dsidebar__out-rule--short" />
                    ) : null}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="hi0-dsidebar__out-body">
            <span className="hi0-dsidebar__out-title">{displayTitle}</span>
            <div className="hi0-dsidebar__out-meta">
              <span className="hi0-dsidebar__kind-pill" data-kind={kind}>
                <OutputFileIcon name={item.name} size={11} />
                <span>{kindMeta.label}</span>
              </span>
              {statsParts.length > 0 ? (
                <span className="hi0-dsidebar__out-stats tabular-nums">
                  {statsParts.join(' · ')}
                </span>
              ) : null}
            </div>
          </div>
        </button>
      </li>
    );
  };

  const renderSessionCard = (sess: ManagedSessionSummary, compactRow = false) => {
    const isSelected = sess.id === activeSessionId;
    const isEditing = interaction.editingSessionId === sess.id;
    const isConfirmingDelete = interaction.confirmDeleteSessionId === sess.id;
    const resolvedTitle =
      (optimisticTitles[sess.id] && sess.title !== optimisticTitles[sess.id]
        ? optimisticTitles[sess.id]
        : sess.title?.trim()) || t('activity.managed.untitled');
    const preview = cleanMessagePreview(sess.lastMessagePreview);
    const statusText = sessionStatusLabel(sess.status, t);
    const relTime = formatSidebarRelativeTime(
      sess.updatedAt || sess.createdAt,
      locale,
      t,
    );
    const renameInputId = `${baseId}-rename-${sess.id}`;

    return (
      <li key={sess.id}>
        <div
          className="hi0-dsidebar__session-card"
          data-session-id={sess.id}
          data-status={sess.status}
          data-compact={compactRow ? 'true' : undefined}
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
                  {compactRow ? (
                    statusText ? (
                      <span
                        className="hi0-dsidebar__session-status-tag"
                        data-status={sess.status}
                      >
                        {statusText}
                      </span>
                    ) : relTime ? (
                      <span className="hi0-dsidebar__session-time hi0-dsidebar__session-time--inline tabular-nums">
                        {relTime}
                      </span>
                    ) : null
                  ) : null}
                </span>

                {!compactRow && preview ? (
                  <span className="hi0-dsidebar__session-preview">{preview}</span>
                ) : null}

                {!compactRow ? (
                  <span className="hi0-dsidebar__session-meta">
                    <span className="hi0-dsidebar__session-tags">
                      {statusText ? (
                        <span
                          className="hi0-dsidebar__session-status-tag"
                          data-status={sess.status}
                        >
                          {statusText}
                        </span>
                      ) : null}
                      {sess.model ? (
                        <span className="hi0-dsidebar__session-model">{sess.model}</span>
                      ) : null}
                    </span>
                    {relTime ? (
                      <span className="hi0-dsidebar__session-time tabular-nums">{relTime}</span>
                    ) : null}
                  </span>
                ) : null}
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

  return (
    <>
      {/* Quiet Edge Handle when collapsed — keeps Day-0 desktop clean; pulses softly when an output stashes into Outputs */}
      {!open ? (
        <div className="hi0-edge-dock-cluster">
          <Tooltip content={`${t('managed.sidebar.openAria')} (⌘B)`}>
            <button
              type="button"
              className="hi0-edge-trigger"
              data-stash-pulse={stashPulsing ? 'true' : undefined}
              onClick={() => onOpenChange(true)}
              aria-label={t('managed.sidebar.openAria')}
            >
              <PanelLeft size={15} aria-hidden="true" />
              {badgeCount > 0 ? (
                <span className="hi0-edge-trigger__badge tabular-nums" aria-hidden="true">
                  {badgeCount > 9 ? '9+' : badgeCount}
                </span>
              ) : null}
            </button>
          </Tooltip>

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
              <span className="hi0-edge-canvas-pill__text">
                {stashedDeliverableTitle}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Backdrop click catcher when drawer is open */}
      {open ? (
        <div
          className="hi0-edge-backdrop"
          aria-hidden="true"
          onClick={() => onOpenChange(false)}
        />
      ) : null}

      <aside
        className="hi0-edge-sidebar hi0-dsidebar"
        data-open={open}
        data-view={currentView}
        aria-label={t('managed.sidebar.aria')}
        aria-hidden={!open || undefined}
        inert={!open ? true : undefined}
      >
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
                    label: t('managed.sidebar.tabSessions'),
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
          ) : currentView !== 'home' ? (
            <button
              type="button"
              className="hi0-dsidebar__back-btn"
              data-action="back-to-home"
              onClick={() => handleSetView('home')}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>
                {currentView === 'apps'
                  ? t('managed.sidebar.tabApps')
                  : currentView === 'sessions'
                    ? t('managed.sidebar.tabSessions')
                    : t('managed.sidebar.tabOutputs')}
              </span>
            </button>
          ) : (
            <div className="hi0-dsidebar__brand">
              <span className="hi0-dsidebar__brand-mark" aria-hidden="true" />
              <span className="hi0-dsidebar__brand-name">Hi0</span>
            </div>
          )}

          <Tooltip content={`${t('common.close')} (Esc)`}>
            <button
              type="button"
              className="hi0-dsidebar__close"
              onClick={() => onOpenChange(false)}
              aria-label={t('common.close')}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </Tooltip>
        </header>

        <div className="hi0-dsidebar__body">
          {currentView === 'home' ? (
            <div className="hi0-dsidebar__home" data-sidebar-layout="unified-three-section">
              {showSidebarActiveCanvasCard ? (
                <section
                  className="hi0-dsidebar__active-canvas-wrap"
                  data-sidebar-section="active-canvas"
                  aria-label={t('managed.sidebar.activeCanvasTitle')}
                >
                  {activeBrowserTabCount > 0 && onResumeBrowserCanvas ? (
                    <button
                      type="button"
                      className="hi0-dsidebar__active-canvas-card"
                      data-action="resume-active-canvas"
                      onClick={() => {
                        onOpenChange(false);
                        onResumeBrowserCanvas();
                      }}
                    >
                      <span className="hi0-dsidebar__active-canvas-icon" aria-hidden="true">
                        <LayoutGrid size={14} strokeWidth={1.9} />
                      </span>
                      <span className="hi0-dsidebar__active-canvas-copy">
                        <span className="hi0-dsidebar__active-canvas-title">
                          {t('managed.sidebar.activeCanvasTitle')}
                        </span>
                        <span className="hi0-dsidebar__active-canvas-sub tabular-nums">
                          {t('managed.sidebar.activeCanvasPages', { count: activeBrowserTabCount })}
                          {activeBrowserTitles[0] ? ` · ${activeBrowserTitles[0]}` : ''}
                        </span>
                      </span>
                      <span className="hi0-dsidebar__active-canvas-cta">
                        {t('managed.sidebar.resumeCanvas')}
                      </span>
                    </button>
                  ) : null}

                  {activeWaylandWindowCount > 0 && onSwitchToWaylandDesktop ? (
                    <button
                      type="button"
                      className="hi0-dsidebar__active-canvas-card"
                      data-action="switch-wayland-desktop-sidebar"
                      onClick={() => {
                        onOpenChange(false);
                        onSwitchToWaylandDesktop();
                      }}
                    >
                      <span className="hi0-dsidebar__active-canvas-icon" aria-hidden="true">
                        <AppWindow size={14} strokeWidth={1.9} />
                      </span>
                      <span className="hi0-dsidebar__active-canvas-copy">
                        <span className="hi0-dsidebar__active-canvas-title">
                          {t('managed.sidebar.activeDesktopAppsTitle')}
                        </span>
                        <span className="hi0-dsidebar__active-canvas-sub tabular-nums">
                          {activeWaylandTitles.length > 0
                            ? activeWaylandTitles.join(' · ')
                            : t('managed.sidebar.switchToDesktopCount', {
                                count: activeWaylandWindowCount,
                              })}
                        </span>
                      </span>
                      <span className="hi0-dsidebar__active-canvas-cta">
                        {t('menu.app.switchToWindow')}
                      </span>
                    </button>
                  ) : null}

                  {stashedDeliverableTitle && onRestoreStashedDeliverable ? (
                    <button
                      type="button"
                      className="hi0-dsidebar__active-canvas-card hi0-dsidebar__active-canvas-card--deliverable"
                      data-action="restore-deliverable-sidebar"
                      onClick={() => {
                        onOpenChange(false);
                        onRestoreStashedDeliverable();
                      }}
                    >
                      <span className="hi0-dsidebar__active-canvas-icon" aria-hidden="true">
                        <Layers size={14} strokeWidth={1.9} />
                      </span>
                      <span className="hi0-dsidebar__active-canvas-copy">
                        <span className="hi0-dsidebar__active-canvas-title">
                          {stashedDeliverableTitle}
                        </span>
                        <span className="hi0-dsidebar__active-canvas-sub">
                          {t('managed.sidebar.restoreDeliverable')}
                        </span>
                      </span>
                      <span className="hi0-dsidebar__active-canvas-cta">
                        {t('managed.sidebar.resumeCanvas')}
                      </span>
                    </button>
                  ) : null}
                </section>
              ) : null}

              {/* Section 1 (Primary): Outputs Visual Thumbnail Cards matching SpaceOutputsBoard */}
              <section
                className="hi0-dsidebar__section hi0-dsidebar__section--grow"
                data-sidebar-section="outputs"
                aria-label={t('managed.sidebar.tabOutputs')}
              >
                <div className="hi0-dsidebar__section-head">
                  <button
                    type="button"
                    className="hi0-dsidebar__section-title-btn"
                    data-action="open-outputs-board"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenOutputsBoard();
                    }}
                  >
                    <span>{t('managed.sidebar.tabOutputs')}</span>
                    {sortedFileOutputs.length > 0 ? (
                      <span className="hi0-dsidebar__group-count tabular-nums">
                        {sortedFileOutputs.length}
                      </span>
                    ) : null}
                    {unseenOutputsCount > 0 ? (
                      <span className="hi0-dsidebar__tab-pill tabular-nums">
                        +{unseenOutputsCount}
                      </span>
                    ) : null}
                  </button>

                  <button
                    type="button"
                    className="hi0-dsidebar__section-link"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenOutputsBoard();
                    }}
                  >
                    <span>{t('managed.sidebar.openBoardShort')}</span>
                    <ExternalLink size={11.5} aria-hidden="true" />
                  </button>
                </div>

                {sortedFileOutputs.length === 0 ? (
                  <button
                    type="button"
                    className="hi0-dsidebar__outputs-empty-card"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenOutputsBoard();
                    }}
                  >
                    <FolderOutput size={17} strokeWidth={1.65} aria-hidden="true" />
                    <span>{t('managed.sidebar.noOutputs')}</span>
                  </button>
                ) : (
                  <ul className="hi0-dsidebar__gallery hi0-dsidebar__gallery--grid">
                    {sortedFileOutputs.slice(0, 8).map((item) => renderOutputCardItem(item, true))}
                  </ul>
                )}
              </section>

              <div className="hi0-dsidebar__divider" role="separator" />

              {/* Section 2 (De-emphasized): Quiet Recent Sessions (ask the Agent directly or drill in if needed) */}
              <section
                className="hi0-dsidebar__section hi0-dsidebar__section--quiet"
                data-sidebar-section="sessions"
                aria-label={t('managed.sidebar.tabSessions')}
              >
                <div className="hi0-dsidebar__section-head">
                  <span className="hi0-dsidebar__section-title">
                    {t('managed.sidebar.tabSessions')}
                    {activeTotalCount > 0 ? (
                      <span className="hi0-dsidebar__tab-dot" aria-hidden="true" />
                    ) : null}
                  </span>
                  <div className="hi0-dsidebar__section-tools">
                    {orderedHomeSessions.length > 3 ? (
                      <button
                        type="button"
                        className="hi0-dsidebar__section-link"
                        data-action="drill-sessions"
                        onClick={() => handleSetView('sessions')}
                      >
                        {t('managed.sidebar.viewAllCount', { count: orderedHomeSessions.length })}
                      </button>
                    ) : null}
                    <Tooltip content={t('managed.orb.newSession')}>
                      <button
                        type="button"
                        className="hi0-dsidebar__section-icon-btn"
                        data-action="new-session"
                        aria-label={t('managed.orb.newSession')}
                        onClick={() => {
                          onOpenChange(false);
                          onCreateNewSession();
                        }}
                      >
                        <Plus size={13.5} aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </div>
                </div>

                {orderedHomeSessions.length === 0 ? (
                  <button
                    type="button"
                    className="hi0-dsidebar__quiet-new-row"
                    data-action="new-session-empty"
                    onClick={() => {
                      onOpenChange(false);
                      onCreateNewSession();
                    }}
                  >
                    <Plus size={13} aria-hidden="true" />
                    <span>{t('managed.orb.newSession')}</span>
                  </button>
                ) : (
                  <ul className="hi0-dsidebar__session-list hi0-dsidebar__session-list--compact">
                    {orderedHomeSessions.slice(0, 3).map((sess) => renderSessionCard(sess, true))}
                  </ul>
                )}
              </section>

              {widgetCount > 0 ? (
                <div className="hi0-dsidebar__widget-bar" data-action="widget-reset-bar">
                  <span className="hi0-dsidebar__widget-count tabular-nums">
                    {t('managed.sidebar.activeWidgets', { count: widgetCount })}
                  </span>
                  <Button variant="secondary" size="sm" onClick={() => onClearWidgets()}>
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>{t('managed.sidebar.resetCleanDesktop')}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          ) : currentView === 'outputs' ? (
            <div className="hi0-dsidebar__panel" data-tab-panel="outputs">
              <button
                type="button"
                className="hi0-dsidebar__top-action"
                data-action="open-outputs-board"
                onClick={() => {
                  onOpenChange(false);
                  onOpenOutputsBoard();
                }}
              >
                <FolderOutput
                  size={14}
                  className="hi0-dsidebar__top-action-icon"
                  aria-hidden="true"
                />
                <span className="hi0-dsidebar__top-action-label">
                  {t('managed.sidebar.openOutputsBoard')}
                </span>
                {sortedFileOutputs.length > 0 ? (
                  <Badge tone="neutral" size="sm" className="tabular-nums">
                    {sortedFileOutputs.length}
                  </Badge>
                ) : null}
                <ExternalLink
                  size={13}
                  className="hi0-dsidebar__top-action-icon"
                  aria-hidden="true"
                />
              </button>

              {sortedFileOutputs.length === 0 ? (
                <div className="hi0-dsidebar__empty-wrap">
                  <EmptyState
                    icon={<FolderOutput size={22} strokeWidth={1.6} />}
                    title={t('managed.sidebar.noOutputs')}
                  />
                </div>
              ) : (
                <ul className="hi0-dsidebar__gallery hi0-dsidebar__gallery--grid">
                  {sortedFileOutputs.slice(0, 24).map((item) => renderOutputCardItem(item, false))}
                </ul>
              )}
            </div>
          ) : currentView === 'apps' ? (
            <div className="hi0-dsidebar__panel" data-tab-panel="apps">
              {dedupedApps.length > 6 ? (
                <div className="hi0-dsidebar__search-box">
                  <Search
                    size={13.5}
                    className="hi0-dsidebar__search-glyph"
                    aria-hidden="true"
                  />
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
                          className="hi0-dsidebar__app-item"
                          data-app-id={app.id}
                          data-running={app.running || undefined}
                          onClick={() => {
                            onOpenChange(false);
                            onLaunchApp(app);
                          }}
                        >
                          <span className="hi0-dsidebar__app-icon">
                            <AppIcon app={app} size={24} />
                          </span>
                          <span className="hi0-dsidebar__app-title">{title}</span>
                          {app.running ? (
                            <span className="hi0-dsidebar__app-running">
                              <span
                                className="hi0-dsidebar__app-dot"
                                aria-hidden="true"
                              />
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
                <div className="hi0-dsidebar__widget-bar" data-action="widget-reset-bar">
                  <span className="hi0-dsidebar__widget-count tabular-nums">
                    {t('managed.sidebar.activeWidgets', { count: widgetCount })}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => onClearWidgets()}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>{t('managed.sidebar.resetCleanDesktop')}</span>
                  </Button>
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

                <div className="hi0-dsidebar__new-session-wrap">
                  <Button
                    variant="secondary"
                    size="md"
                    className="hi0-dsidebar__new-session-btn"
                    data-action="new-session"
                    onClick={() => {
                      onOpenChange(false);
                      onCreateNewSession();
                    }}
                  >
                    <Plus size={14} aria-hidden="true" />
                    <span>{t('managed.orb.newSession')}</span>
                  </Button>
                </div>
              </div>

              {sessions.length === 0 ? (
                <div className="hi0-dsidebar__empty-wrap">
                  <EmptyState
                    icon={<MessageSquare size={22} strokeWidth={1.6} />}
                    title={t('managed.orb.emptyHint')}
                  />
                </div>
              ) : groupedSessions.active.length === 0 &&
                groupedSessions.recent.length === 0 ? (
                <div className="hi0-dsidebar__empty-wrap">
                  <EmptyState
                    icon={<Search size={20} strokeWidth={1.6} />}
                    title={t('managed.sidebar.noSessionsMatch')}
                  />
                </div>
              ) : (
                <>
                  {groupedSessions.active.length > 0 ? (
                    <section
                      className="hi0-dsidebar__group"
                      data-session-group="active"
                      aria-label={t('managed.sidebar.sessionsActive')}
                    >
                      <div className="hi0-dsidebar__group-head">
                        <span className="hi0-dsidebar__group-title">
                          {t('managed.sidebar.sessionsActive')}
                        </span>
                        <span className="hi0-dsidebar__group-count tabular-nums">
                          {groupedSessions.active.length}
                        </span>
                      </div>
                      <ul className="hi0-dsidebar__session-list">
                        {groupedSessions.active.map((s) => renderSessionCard(s, false))}
                      </ul>
                    </section>
                  ) : null}

                  {groupedSessions.recent.length > 0 ? (
                    <section
                      className="hi0-dsidebar__group"
                      data-session-group="recent"
                      aria-label={t('managed.sidebar.sessionsRecent')}
                    >
                      <div className="hi0-dsidebar__group-head">
                        <span className="hi0-dsidebar__group-title">
                          {t('managed.sidebar.sessionsRecent')}
                        </span>
                        <span className="hi0-dsidebar__group-count tabular-nums">
                          {groupedSessions.recent.length}
                        </span>
                      </div>
                      <ul className="hi0-dsidebar__session-list">
                        {groupedSessions.recent.map((s) => renderSessionCard(s, false))}
                      </ul>
                    </section>
                  ) : null}
                </>
              )}
            </div>
          )}
        </div>

        {/* Section 3: Clean Bottom Bar — strictly 2 entries in unified 3-section mode: Apps Launcher + Settings */}
        <footer className="hi0-dsidebar__footer" data-sidebar-section="bottom-bar">
          {!hasExplicitTabMode ? (
            <button
              type="button"
              className="hi0-dsidebar__foot-btn hi0-dsidebar__foot-btn--apps"
              data-action="open-apps-launcher"
              data-active={currentView === 'apps' ? 'true' : undefined}
              onClick={() => handleSetView(currentView === 'apps' ? 'home' : 'apps')}
            >
              <AppWindow size={14} aria-hidden="true" />
              <span>{t('managed.sidebar.tabApps')}</span>
              {dedupedApps.some((a) => a.running) ? (
                <span className="hi0-dsidebar__app-dot" aria-hidden="true" />
              ) : null}
              <ChevronRight size={12.5} className="hi0-dsidebar__foot-chevron" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="hi0-dsidebar__foot-btn"
              data-action="open-agent-settings"
              onClick={() => {
                onOpenChange(false);
                onOpenAgentSettings();
              }}
            >
              <Sliders size={14} aria-hidden="true" />
              <span>{t('managed.sidebar.agentSettings')}</span>
            </button>
          )}
          <button
            type="button"
            className="hi0-dsidebar__foot-btn"
            data-action="open-system-settings"
            onClick={() => {
              onOpenChange(false);
              onOpenSystemSettings();
            }}
          >
            <Settings size={14} aria-hidden="true" />
            <span>{t('catalog.app.settings')}</span>
            {hasUpdateAvailable ? (
              <span className="hi0-dsidebar__update-dot" aria-hidden="true" />
            ) : null}
          </button>
        </footer>
      </aside>
    </>
  );
}
