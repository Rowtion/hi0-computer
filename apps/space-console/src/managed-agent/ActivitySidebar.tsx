import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ControlState } from '@hi0/protocol';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronRight,
  Clock,
  CornerUpLeft,
  FileText,
  FolderOpen,
  History,
  Lightbulb,
  Loader2,
  MoreHorizontal,
  MoreVertical,
  PauseCircle,
  Pencil,
  PlayCircle,
  RotateCw,
  Search,
  SquareTerminal,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { NeedsYouTray } from '../agent-island/NeedsYouTray';
import type { QuickLookOriginRect } from '../components/quick-look-helpers';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { formatClockTime } from '../native-apps/activity-helpers';
import type { BlockedAgentNotice, LiveWorkspaceOutput } from '../types/activity';
import {
  Button,
  ChromeButton,
  DropdownMenu,
  IconButton,
  InertLayer,
  Input,
  Select,
  Textarea,
} from '../ui';
import {
  markActivityScheduledTaskRun,
  removeActivityScheduledTask,
  setActivitySidebarOpen,
  toggleActivityScheduledTask,
  toggleActivitySidebarOpen,
  upsertActivityScheduledTask,
  type ActivityCardIconKind,
  type ActivityDetailStepItem,
  type ActivityScheduledCadence,
  type ActivityScheduledTaskItem,
  type ActivityStepGlyph,
  type ActivityTaskCardItem,
} from './activity-sidebar-store';
import type { ManagedSessionDetail } from './types';
import { fetchManagedSessionDetail } from './useManagedAgent';
import './activity-sidebar.css';

export type ActivitySidebarView =
  | { kind: 'home' }
  | { kind: 'task-detail'; taskKey: string }
  | { kind: 'scheduled-list' }
  | { kind: 'scheduled-edit'; scheduleId: string };

export interface ActivitySidebarProps {
  visible: boolean;
  receded?: boolean;
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  initialView?: ActivitySidebarView;
  requestedFocus?: { taskKey?: string | null; seq: number } | null;
  cards: readonly ActivityTaskCardItem[];
  scheduledTasks?: readonly ActivityScheduledTaskItem[];
  sessionDetails?: Readonly<Record<string, ManagedSessionDetail>>;
  controlState: ControlState;
  controlLocked?: boolean;
  takeoverReason?: string | null;
  blockedNotice?: BlockedAgentNotice | null;
  onDismissBlocked?: () => void;
  onHandback?: () => void;
  onUnlockHuman?: () => void;
  onAnswerQuestion?: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string | null,
  ) => Promise<unknown> | void;
  onAskAboutTask: (card: ActivityTaskCardItem) => void;
  onRunScheduledTask?: (item: ActivityScheduledTaskItem) => void;
  onModifyScheduleInChat?: (item: ActivityScheduledTaskItem) => void;
  onOpenOutputItem?: (
    relPath: string,
    siblings: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
}

function renderCardStatusIcon(kind: ActivityCardIconKind) {
  switch (kind) {
    case 'running':
      return <Loader2 size={18} strokeWidth={1.9} className="hi0-m3-spin" aria-hidden="true" />;
    case 'error':
      return <AlertCircle size={18} strokeWidth={1.9} aria-hidden="true" />;
    case 'document':
      return <FileText size={18} strokeWidth={1.85} aria-hidden="true" />;
    case 'search':
      return <Search size={18} strokeWidth={1.85} aria-hidden="true" />;
    case 'check':
    default:
      return <Check size={18} strokeWidth={2} aria-hidden="true" />;
  }
}

function renderStepGlyph(glyph: ActivityStepGlyph) {
  switch (glyph) {
    case 'terminal':
      return <SquareTerminal size={17.5} strokeWidth={1.75} aria-hidden="true" />;
    case 'document':
      return <FileText size={17.5} strokeWidth={1.75} aria-hidden="true" />;
    case 'search':
      return <Search size={17.5} strokeWidth={1.75} aria-hidden="true" />;
    case 'workspace':
      return <FolderOpen size={17.5} strokeWidth={1.75} aria-hidden="true" />;
    case 'memory':
      return <UserCheck size={17.5} strokeWidth={1.75} aria-hidden="true" />;
    case 'thought':
    default:
      return <Lightbulb size={17.5} strokeWidth={1.75} aria-hidden="true" />;
  }
}

export function formatActivityRelativeTime(
  timestampMs: number,
  nowMs: number,
  t: (key: never, params?: Record<string, string | number>) => string,
  isScheduledRun = false,
): string {
  const safeAt = timestampMs > 0 ? timestampMs : nowMs;
  const diffSec = Math.max(0, Math.floor((nowMs - safeAt) / 1000));
  let rel: string;
  if (diffSec < 60) {
    rel = t('activitySidebar.relJustNow' as never);
  } else if (diffSec < 3600) {
    rel = t('activitySidebar.relMinutesAgo' as never, {
      count: Math.max(1, Math.floor(diffSec / 60)),
    });
  } else if (diffSec < 86400) {
    rel = t('activitySidebar.relHoursAgo' as never, {
      count: Math.max(1, Math.floor(diffSec / 3600)),
    });
  } else {
    rel = t('activitySidebar.relDaysAgo' as never, {
      count: Math.max(1, Math.floor(diffSec / 86400)),
    });
  }
  if (isScheduledRun) {
    return t('activitySidebar.lastRunPrefix' as never, { time: rel });
  }
  return rel;
}

function ScheduledTaskOverflowMenu({
  item,
  ariaLabel,
  onRunNow,
  onTogglePause,
  onModifyInChat,
  onDelete,
}: {
  item: ActivityScheduledTaskItem;
  ariaLabel: string;
  onRunNow: (item: ActivityScheduledTaskItem) => void;
  onTogglePause: (item: ActivityScheduledTaskItem) => void;
  onModifyInChat: (item: ActivityScheduledTaskItem) => void;
  onDelete: (item: ActivityScheduledTaskItem) => void;
}) {
  const { t } = useI18n();
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <IconButton
          size="md"
          variant="ghost"
          aria-label={ariaLabel}
          data-action="scheduled-task-menu"
          onClick={(ev) => ev.stopPropagation()}
        >
          <MoreVertical size={17} strokeWidth={1.9} aria-hidden="true" />
        </IconButton>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="hi0-m3-menu arc-ui"
          align="end"
          sideOffset={6}
          collisionPadding={12}
        >
          <DropdownMenu.Item
            className="hi0-m3-menu__item"
            data-action="schedule-run-now"
            onSelect={() => onRunNow(item)}
          >
            <RotateCw size={16} strokeWidth={1.85} aria-hidden="true" />
            <span>{t('activitySidebar.scheduleRunNow')}</span>
          </DropdownMenu.Item>

          <DropdownMenu.Item
            className="hi0-m3-menu__item"
            data-action="schedule-toggle-pause"
            onSelect={() => onTogglePause(item)}
          >
            {item.enabled ? (
              <PauseCircle size={16} strokeWidth={1.85} aria-hidden="true" />
            ) : (
              <PlayCircle size={16} strokeWidth={1.85} aria-hidden="true" />
            )}
            <span>
              {item.enabled
                ? t('activitySidebar.schedulePause')
                : t('activitySidebar.scheduleResume')}
            </span>
          </DropdownMenu.Item>

          <DropdownMenu.Item
            className="hi0-m3-menu__item"
            data-action="schedule-modify-in-chat"
            onSelect={() => onModifyInChat(item)}
          >
            <Pencil size={16} strokeWidth={1.85} aria-hidden="true" />
            <span>{t('activitySidebar.scheduleModifyInChat')}</span>
          </DropdownMenu.Item>

          <DropdownMenu.Separator className="hi0-m3-menu__sep" />

          <DropdownMenu.Item
            className="hi0-m3-menu__item"
            data-tone="danger"
            data-action="schedule-delete"
            onSelect={() => onDelete(item)}
          >
            <Trash2 size={16} strokeWidth={1.85} aria-hidden="true" />
            <span>{t('activitySidebar.scheduleDelete')}</span>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export const ActivitySidebar = memo(function ActivitySidebar({
  visible,
  receded = false,
  open,
  onOpenChange,
  initialView = { kind: 'home' },
  requestedFocus = null,
  cards,
  scheduledTasks = [],
  sessionDetails,
  controlState,
  controlLocked = false,
  takeoverReason = null,
  blockedNotice = null,
  onDismissBlocked,
  onHandback,
  onUnlockHuman,
  onAnswerQuestion,
  onAskAboutTask,
  onRunScheduledTask,
  onModifyScheduleInChat,
  onOpenOutputItem,
}: ActivitySidebarProps) {
  const { t } = useI18n();
  const emblemGradId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const hydratedSessionsRef = useRef<Set<string>>(new Set());
  const lastFocusSeqRef = useRef<number | null>(requestedFocus?.seq ?? null);

  const [view, setView] = useState<ActivitySidebarView>(initialView);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Draft state for in-sidebar Scheduled Task Detail / Edit view
  const [editTitle, setEditTitle] = useState('');
  const [editPrompt, setEditPrompt] = useState('');
  const [editCadence, setEditCadence] = useState<ActivityScheduledCadence>('daily');
  const [editScheduleText, setEditScheduleText] = useState('');

  const handleSetOpen = useCallback(
    (nextOpen: boolean) => {
      if (onOpenChange) {
        onOpenChange(nextOpen);
      } else {
        setActivitySidebarOpen(nextOpen);
      }
      if (typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          if (nextOpen) {
            closeBtnRef.current?.focus({ preventScroll: true });
          } else {
            triggerRef.current?.focus({ preventScroll: true });
          }
        });
      }
    },
    [onOpenChange],
  );

  const handleToggleOpen = useCallback(() => {
    const nextOpen = !open;
    if (onOpenChange) {
      onOpenChange(nextOpen);
    } else {
      toggleActivitySidebarOpen();
    }
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        if (nextOpen) {
          closeBtnRef.current?.focus({ preventScroll: true });
        } else {
          triggerRef.current?.focus({ preventScroll: true });
        }
      });
    }
  }, [onOpenChange, open]);

  // Honor external request to open ActivitySidebar (optionally focused on a specific task)
  useEffect(() => {
    if (!requestedFocus || requestedFocus.seq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = requestedFocus.seq;
    if (requestedFocus.taskKey) {
      setView({ kind: 'task-detail', taskKey: requestedFocus.taskKey });
    } else {
      setView({ kind: 'home' });
    }
    if (!open) {
      handleSetOpen(true);
    }
  }, [handleSetOpen, open, requestedFocus]);

  // Refresh relative timestamps once every 30s while open
  useEffect(() => {
    if (!visible || !open || typeof window === 'undefined') return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open, visible]);

  // Keyboard shortcut ⌘B / Ctrl+B toggles the Activity sidebar
  useEffect(() => {
    if (!visible || receded || typeof window === 'undefined') return;
    const isEditableTarget = (node: EventTarget | null): boolean => {
      if (!(node instanceof HTMLElement)) return false;
      const tag = node.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (node.isContentEditable) return true;
      return Boolean(node.closest('input, textarea, select, [contenteditable="true"]'));
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.repeat) return;
      if (!(ev.metaKey || ev.ctrlKey) || ev.altKey || ev.shiftKey) return;
      if (ev.key.toLowerCase() !== 'b') return;
      if (isEditableTarget(ev.target) || isEditableTarget(document.activeElement)) return;
      if (
        (ev.target instanceof Element &&
          ev.target.closest('[role="dialog"], .hi0-launcher, .hi0-ctx-menu, .hi0-m3-menu')) ||
        (document.activeElement instanceof Element &&
          document.activeElement.closest(
            '[role="dialog"], .hi0-launcher, .hi0-ctx-menu, .hi0-m3-menu',
          ))
      ) {
        return;
      }
      ev.preventDefault();
      handleToggleOpen();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleToggleOpen, receded, visible]);

  // Lazily hydrate ManagedSessionDetail for visible cards when sidebar is open
  useEffect(() => {
    if (!visible || !open || cards.length === 0 || typeof window === 'undefined') return;
    let count = 0;
    for (const card of cards) {
      if (!card.sessionId) continue;
      if (sessionDetails && sessionDetails[card.sessionId]) continue;
      if (hydratedSessionsRef.current.has(card.sessionId)) continue;
      hydratedSessionsRef.current.add(card.sessionId);
      void fetchManagedSessionDetail(card.sessionId);
      count += 1;
      if (count >= 12) break;
    }
  }, [cards, open, sessionDetails, visible]);

  const resolveScheduleSummary = useCallback(
    (item: ActivityScheduledTaskItem): string => {
      if (item.scheduleText.trim()) return item.scheduleText.trim();
      if (item.cadence === 'hourly') return t('activitySidebar.cadenceSummaryHourly');
      if (item.cadence === 'weekly') return t('activitySidebar.cadenceSummaryWeekly');
      if (item.cadence === 'daily') return t('activitySidebar.cadenceSummaryDaily');
      return t('activitySidebar.upcomingSingleFallback');
    },
    [t],
  );

  const populateScheduleDraft = useCallback(
    (item: ActivityScheduledTaskItem) => {
      setEditTitle(item.title);
      setEditPrompt(item.prompt);
      setEditCadence(item.cadence);
      setEditScheduleText(resolveScheduleSummary(item));
    },
    [resolveScheduleSummary],
  );

  // Sync edit form whenever view enters scheduled-edit
  useEffect(() => {
    if (view.kind !== 'scheduled-edit') return;
    const found = scheduledTasks.find((item) => item.id === view.scheduleId);
    if (found) {
      populateScheduleDraft(found);
    }
  }, [populateScheduleDraft, scheduledTasks, view]);

  const handleEscape = useCallback(() => {
    if (view.kind === 'scheduled-edit') {
      setView({ kind: 'scheduled-list' });
      return;
    }
    if (view.kind === 'scheduled-list' || view.kind === 'task-detail') {
      setView({ kind: 'home' });
      return;
    }
    handleSetOpen(false);
  }, [handleSetOpen, view.kind]);

  useEscapeLayer(visible && open && !receded, ESCAPE_LAYER_PRIORITY.ACTIVITY - 10, handleEscape);

  const runningCards = useMemo(
    () => cards.filter((c) => c.status === 'running'),
    [cards],
  );
  const earlierCards = useMemo(
    () => cards.filter((c) => c.status !== 'running'),
    [cards],
  );
  const enabledSchedules = useMemo(
    () => scheduledTasks.filter((s) => s.enabled),
    [scheduledTasks],
  );
  const pausedSchedules = useMemo(
    () => scheduledTasks.filter((s) => !s.enabled),
    [scheduledTasks],
  );

  const cadenceOptions = useMemo(
    () => [
      { value: 'daily', label: t('activitySidebar.cadenceDaily') },
      { value: 'hourly', label: t('activitySidebar.cadenceHourly') },
      { value: 'weekly', label: t('activitySidebar.cadenceWeekly') },
      { value: 'custom', label: t('activitySidebar.cadenceCustom') },
    ],
    [t],
  );

  const handleRunScheduleNow = useCallback(
    (item: ActivityScheduledTaskItem) => {
      markActivityScheduledTaskRun(item.id);
      onRunScheduledTask?.(item);
    },
    [onRunScheduledTask],
  );

  const handleToggleSchedulePause = useCallback((item: ActivityScheduledTaskItem) => {
    toggleActivityScheduledTask(item.id);
  }, []);

  const handleModifySchedule = useCallback(
    (item: ActivityScheduledTaskItem) => {
      onModifyScheduleInChat?.(item);
    },
    [onModifyScheduleInChat],
  );

  const handleDeleteSchedule = useCallback(
    (item: ActivityScheduledTaskItem) => {
      removeActivityScheduledTask(item.id);
      if (view.kind === 'scheduled-edit' && view.scheduleId === item.id) {
        const remaining = scheduledTasks.length - 1;
        setView(remaining > 0 ? { kind: 'scheduled-list' } : { kind: 'home' });
      }
    },
    [scheduledTasks.length, view],
  );

  if (!visible) return null;

  const primaryRunningCard = runningCards[0] ?? null;
  const isAwaitingHuman = controlState === 'AWAITING_HUMAN';
  const activeBlockedNotice =
    blockedNotice && controlState === 'HUMAN_TAKEOVER' ? blockedNotice : null;
  const pendingQuestion =
    primaryRunningCard?.pendingQuestion ??
    cards.find((c) => c.pendingQuestion)?.pendingQuestion ??
    null;
  const needsYou =
    Boolean(pendingQuestion) || isAwaitingHuman || Boolean(activeBlockedNotice);

  // When closed, render the clean, self-explanatory Material Design 3 `活动记录` trigger pill
  if (!open) {
    return (
      <InertLayer active={receded}>
        <ChromeButton
          ref={triggerRef}
          className="hi0-m3-activity-trigger"
          data-action="open-activity-sidebar"
          data-running={primaryRunningCard ? 'true' : undefined}
          data-needs-you={needsYou ? 'true' : undefined}
          data-receded={receded ? 'true' : undefined}
          aria-expanded={false}
          aria-label={
            primaryRunningCard
              ? t('activitySidebar.triggerRunningAria', { title: primaryRunningCard.title })
              : t('activitySidebar.triggerAria')
          }
          onClick={handleToggleOpen}
        >
          {primaryRunningCard ? (
            <Loader2
              size={15.5}
              strokeWidth={2}
              className="hi0-m3-activity-trigger__icon hi0-m3-spin"
              aria-hidden="true"
            />
          ) : (
            <History
              size={15.5}
              strokeWidth={1.9}
              className="hi0-m3-activity-trigger__icon"
              aria-hidden="true"
            />
          )}
          <span className="hi0-m3-activity-trigger__label">
            {t('activitySidebar.triggerLabel')}
          </span>
          {primaryRunningCard ? (
            <>
              <span className="hi0-m3-activity-trigger__sep" aria-hidden="true" />
              <span className="hi0-m3-activity-trigger__summary">
                {primaryRunningCard.title}
              </span>
            </>
          ) : null}
        </ChromeButton>
      </InertLayer>
    );
  }

  const activeTaskCard =
    view.kind === 'task-detail'
      ? (cards.find((c) => c.key === view.taskKey) ?? null)
      : null;

  const activeScheduleItem =
    view.kind === 'scheduled-edit'
      ? (scheduledTasks.find((s) => s.id === view.scheduleId) ?? null)
      : null;

  const renderTaskCardRow = (card: ActivityTaskCardItem) => {
    const subtitle = formatActivityRelativeTime(
      card.latestActivityAt,
      nowMs,
      t as (key: never, params?: Record<string, string | number>) => string,
      card.isScheduledRun,
    );
    return (
      <ChromeButton
        key={card.key}
        className="hi0-m3-task-card"
        data-action="open-task-detail"
        data-task-key={card.key}
        data-status={card.status}
        onClick={() => setView({ kind: 'task-detail', taskKey: card.key })}
      >
        <span className="hi0-m3-task-card__icon" aria-hidden="true">
          {renderCardStatusIcon(card.iconKind)}
        </span>
        <span className="hi0-m3-task-card__copy">
          <span className="hi0-m3-task-card__title">{card.title}</span>
          <span className="hi0-m3-task-card__sub">{subtitle}</span>
        </span>
        {card.isScheduledRun ? (
          <ChevronRight
            size={16}
            strokeWidth={1.9}
            className="hi0-m3-task-card__chev"
            aria-hidden="true"
          />
        ) : null}
      </ChromeButton>
    );
  };

  const renderStepRow = (step: ActivityDetailStepItem, taskOutputs: LiveWorkspaceOutput[]) => {
    const clock = formatClockTime(step.timestampMs, false) || '';
    const timeLabel =
      step.repeatCount > 1 && clock
        ? t('activitySidebar.stepRepeated', { time: clock, count: step.repeatCount })
        : clock;

    if (step.outputPath && onOpenOutputItem) {
      const outputRel = step.outputPath;
      return (
        <ChromeButton
          key={step.id}
          className="hi0-m3-step hi0-m3-step--clickable"
          data-action="open-step-deliverable"
          onClick={(ev) => {
            const rect = ev.currentTarget.getBoundingClientRect();
            onOpenOutputItem(outputRel, taskOutputs, {
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
            });
          }}
        >
          <span className="hi0-m3-step__glyph" aria-hidden="true">
            {renderStepGlyph(step.glyph)}
          </span>
          <span className="hi0-m3-step__body">
            <span className="hi0-m3-step__text">{step.text}</span>
            {timeLabel ? <span className="hi0-m3-step__time">{timeLabel}</span> : null}
          </span>
        </ChromeButton>
      );
    }

    return (
      <div key={step.id} className="hi0-m3-step" role="listitem">
        <span className="hi0-m3-step__glyph" aria-hidden="true">
          {renderStepGlyph(step.glyph)}
        </span>
        <span className="hi0-m3-step__body">
          <span className="hi0-m3-step__text">{step.text}</span>
          {timeLabel ? <span className="hi0-m3-step__time">{timeLabel}</span> : null}
        </span>
      </div>
    );
  };

  const renderScheduledRow = (item: ActivityScheduledTaskItem) => {
    const summary = resolveScheduleSummary(item);
    return (
      <div
        key={item.id}
        className="hi0-m3-sched-card"
        data-scheduled-id={item.id}
        data-enabled={item.enabled ? 'true' : 'false'}
      >
        <ChromeButton
          className="hi0-m3-sched-card__main"
          data-action="open-scheduled-edit"
          onClick={() => {
            populateScheduleDraft(item);
            setView({ kind: 'scheduled-edit', scheduleId: item.id });
          }}
        >
          <span className="hi0-m3-task-card__icon" aria-hidden="true">
            <Clock size={19} strokeWidth={1.85} />
          </span>
          <span className="hi0-m3-task-card__copy">
            <span className="hi0-m3-task-card__title">{item.title}</span>
            {summary ? <span className="hi0-m3-task-card__sub">{summary}</span> : null}
          </span>
          <ChevronRight
            size={16}
            strokeWidth={1.9}
            className="hi0-m3-task-card__chev"
            aria-hidden="true"
          />
        </ChromeButton>

        <ScheduledTaskOverflowMenu
          item={item}
          ariaLabel={`${t('activitySidebar.scheduleMenuAria')}: ${item.title}`}
          onRunNow={handleRunScheduleNow}
          onTogglePause={handleToggleSchedulePause}
          onModifyInChat={handleModifySchedule}
          onDelete={handleDeleteSchedule}
        />
      </div>
    );
  };

  return (
    <InertLayer
      as="aside"
      active={receded}
      className="hi0-m3-activity-sheet arc-ui"
      aria-label={t('activitySidebar.title')}
      data-receded={receded ? 'true' : undefined}
      data-view={view.kind}
      onContextMenu={(ev) => ev.stopPropagation()}
    >
      {/* View 2: In-Sidebar Task Detail (`←  Title  ⋯  ×` + clean step timeline + `↩ 就任务提问`) */}
      {view.kind === 'task-detail' && activeTaskCard ? (
        <>
          <header className="hi0-m3-activity-header hi0-m3-activity-header--subview">
            <IconButton
              size="md"
              variant="secondary"
              className="hi0-m3-activity-tonal-icon"
              aria-label={t('activitySidebar.backAria')}
              data-action="back-to-activity-home"
              onClick={() => setView({ kind: 'home' })}
            >
              <ArrowLeft size={17} strokeWidth={2} aria-hidden="true" />
            </IconButton>

            <h2 className="hi0-m3-activity-header__title" title={activeTaskCard.title}>
              {activeTaskCard.title}
            </h2>

            <div className="hi0-m3-activity-header__actions">
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <IconButton
                    size="md"
                    variant="ghost"
                    className="hi0-m3-activity-overflow-icon"
                    aria-label={t('activitySidebar.taskMenuAria')}
                    data-action="task-detail-menu"
                  >
                    <MoreHorizontal size={17} strokeWidth={2} aria-hidden="true" />
                  </IconButton>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    className="hi0-m3-menu arc-ui"
                    align="end"
                    sideOffset={6}
                    collisionPadding={12}
                  >
                    <DropdownMenu.Item
                      className="hi0-m3-menu__item"
                      data-action="ask-about-task"
                      onSelect={() => onAskAboutTask(activeTaskCard)}
                    >
                      <CornerUpLeft size={16} strokeWidth={1.9} aria-hidden="true" />
                      <span>{t('activitySidebar.askAboutTask')}</span>
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              <IconButton
                ref={closeBtnRef}
                size="md"
                variant="ghost"
                aria-label={t('activitySidebar.closeAria')}
                data-action="close-activity-sidebar"
                onClick={() => handleSetOpen(false)}
              >
                <X size={18} strokeWidth={1.9} aria-hidden="true" />
              </IconButton>
            </div>
          </header>

          <div className="hi0-m3-activity-body">
            <div className="hi0-m3-timeline" role="list">
              {activeTaskCard.steps.map((step) =>
                renderStepRow(step, activeTaskCard.outputs),
              )}
            </div>
          </div>
        </>
      ) : view.kind === 'scheduled-list' ? (
        /* View 3: Scheduled Tasks List (`已排定的任务` grouped under `已启用` / `已暂停`) */
        <>
          <header className="hi0-m3-activity-header hi0-m3-activity-header--subview">
            <IconButton
              size="md"
              variant="secondary"
              className="hi0-m3-activity-tonal-icon"
              aria-label={t('activitySidebar.backAria')}
              data-action="back-to-activity-home"
              onClick={() => setView({ kind: 'home' })}
            >
              <ArrowLeft size={17} strokeWidth={2} aria-hidden="true" />
            </IconButton>

            <h2 className="hi0-m3-activity-header__title">
              {t('activitySidebar.scheduledTitle')}
            </h2>

            <div className="hi0-m3-activity-header__actions">
              <IconButton
                ref={closeBtnRef}
                size="md"
                variant="ghost"
                aria-label={t('activitySidebar.closeAria')}
                data-action="close-activity-sidebar"
                onClick={() => handleSetOpen(false)}
              >
                <X size={18} strokeWidth={1.9} aria-hidden="true" />
              </IconButton>
            </div>
          </header>

          <div className="hi0-m3-activity-body">
            {enabledSchedules.length > 0 ? (
              <section className="hi0-m3-activity-section" data-section="scheduled-enabled">
                <h3 className="hi0-m3-activity-section__label">
                  {t('activitySidebar.scheduledEnabled')}
                </h3>
                <div className="hi0-m3-activity-list">
                  {enabledSchedules.map((item) => renderScheduledRow(item))}
                </div>
              </section>
            ) : null}

            {pausedSchedules.length > 0 ? (
              <section className="hi0-m3-activity-section" data-section="scheduled-paused">
                <h3 className="hi0-m3-activity-section__label">
                  {t('activitySidebar.scheduledPaused')}
                </h3>
                <div className="hi0-m3-activity-list">
                  {pausedSchedules.map((item) => renderScheduledRow(item))}
                </div>
              </section>
            ) : null}

            {scheduledTasks.length === 0 ? (
              <div className="hi0-m3-activity-empty">
                {t('activitySidebar.scheduledEmpty')}
              </div>
            ) : null}
          </div>
        </>
      ) : view.kind === 'scheduled-edit' && activeScheduleItem ? (
        /* View 4: Scheduled Task Detail / Edit (`Title` pill, `计划`, `频率` card, `取消` + `保存`) */
        (() => {
          const baseSummary = resolveScheduleSummary(activeScheduleItem);
          const isDirty =
            editTitle.trim() !== activeScheduleItem.title ||
            editPrompt.trim() !== activeScheduleItem.prompt ||
            editCadence !== activeScheduleItem.cadence ||
            editScheduleText.trim() !== baseSummary;
          const canSave =
            isDirty && editTitle.trim().length > 0 && editPrompt.trim().length > 0;

          return (
            <>
              <header className="hi0-m3-activity-header hi0-m3-activity-header--subview">
                <IconButton
                  size="md"
                  variant="secondary"
                  className="hi0-m3-activity-tonal-icon"
                  aria-label={t('activitySidebar.backAria')}
                  data-action="back-to-scheduled-list"
                  onClick={() => setView({ kind: 'scheduled-list' })}
                >
                  <ArrowLeft size={17} strokeWidth={2} aria-hidden="true" />
                </IconButton>

                <span className="hi0-m3-activity-header__title" />

                <div className="hi0-m3-activity-header__actions">
                  <ScheduledTaskOverflowMenu
                    item={activeScheduleItem}
                    ariaLabel={`${t('activitySidebar.scheduleMenuAria')}: ${activeScheduleItem.title}`}
                    onRunNow={handleRunScheduleNow}
                    onTogglePause={handleToggleSchedulePause}
                    onModifyInChat={handleModifySchedule}
                    onDelete={handleDeleteSchedule}
                  />

                  <IconButton
                    ref={closeBtnRef}
                    size="md"
                    variant="ghost"
                    aria-label={t('activitySidebar.closeAria')}
                    data-action="close-activity-sidebar"
                    onClick={() => handleSetOpen(false)}
                  >
                    <X size={18} strokeWidth={1.9} aria-hidden="true" />
                  </IconButton>
                </div>
              </header>

              <div className="hi0-m3-sched-edit">
                <div className="hi0-m3-sched-edit__scroll">
                  <div className="hi0-m3-sched-edit__title-field">
                    <Input
                      label={t('activitySidebar.editTitleAria')}
                      hideLabel
                      value={editTitle}
                      onChange={(ev) => setEditTitle(ev.target.value)}
                    />
                  </div>

                  <div className="hi0-m3-sched-edit__group">
                    <span className="hi0-m3-sched-edit__label">
                      {t('activitySidebar.editPlanLabel')}
                    </span>
                    <div className="hi0-m3-sched-edit__plan-field">
                      <Textarea
                        label={t('activitySidebar.editPlanLabel')}
                        hideLabel
                        rows={6}
                        value={editPrompt}
                        onChange={(ev) => setEditPrompt(ev.target.value)}
                      />
                    </div>
                  </div>

                  <div className="hi0-m3-sched-edit__group">
                    <span className="hi0-m3-sched-edit__label">
                      {t('activitySidebar.editFrequencyLabel')}
                    </span>
                    <div className="hi0-m3-sched-edit__freq-card">
                      <div className="hi0-m3-sched-edit__freq-head">
                        <span className="hi0-m3-sched-edit__freq-title">
                          {t('activitySidebar.editRepeatLabel')}
                        </span>
                        <div className="hi0-m3-sched-edit__freq-select">
                          <Select
                            label={t('activitySidebar.editRepeatLabel')}
                            hideLabel
                            size="sm"
                            options={cadenceOptions}
                            value={editCadence}
                            onValueChange={(nextValue) => {
                              const nextCad = nextValue as ActivityScheduledCadence;
                              setEditCadence(nextCad);
                              if (nextCad === 'hourly') {
                                setEditScheduleText(t('activitySidebar.cadenceSummaryHourly'));
                              } else if (nextCad === 'daily') {
                                setEditScheduleText(t('activitySidebar.cadenceSummaryDaily'));
                              } else if (nextCad === 'weekly') {
                                setEditScheduleText(t('activitySidebar.cadenceSummaryWeekly'));
                              } else if (
                                editScheduleText === t('activitySidebar.cadenceSummaryHourly') ||
                                editScheduleText === t('activitySidebar.cadenceSummaryDaily') ||
                                editScheduleText === t('activitySidebar.cadenceSummaryWeekly')
                              ) {
                                setEditScheduleText(
                                  activeScheduleItem.scheduleText.trim() ||
                                    t('activitySidebar.upcomingSingleFallback'),
                                );
                              }
                            }}
                          />
                        </div>
                      </div>
                      <div className="hi0-m3-sched-edit__freq-divider" aria-hidden="true" />
                      <div className="hi0-m3-sched-edit__rule-field">
                        <Textarea
                          label={t('activitySidebar.editScheduleRuleAria')}
                          hideLabel
                          rows={4}
                          value={editScheduleText}
                          onChange={(ev) => {
                            setEditScheduleText(ev.target.value);
                            if (editCadence !== 'custom') {
                              setEditCadence('custom');
                            }
                          }}
                        />
                      </div>
                    </div>
                  </div>
                </div>

                <footer className="hi0-m3-sched-edit__footer">
                  <Button
                    size="md"
                    variant="ghost"
                    data-action="cancel-scheduled-edit"
                    onClick={() => setView({ kind: 'scheduled-list' })}
                  >
                    {t('activitySidebar.cancelEdit')}
                  </Button>
                  <Button
                    size="md"
                    variant="primary"
                    disabled={!canSave}
                    data-action="save-scheduled-edit"
                    onClick={() => {
                      upsertActivityScheduledTask({
                        id: activeScheduleItem.id,
                        title: editTitle.trim(),
                        prompt: editPrompt.trim(),
                        cadence: editCadence,
                        scheduleText: editScheduleText.trim(),
                        enabled: activeScheduleItem.enabled,
                      });
                      setView({ kind: 'scheduled-list' });
                    }}
                  >
                    {t('activitySidebar.saveEdit')}
                  </Button>
                </footer>
              </div>
            </>
          );
        })()
      ) : (
        /* View 1: Root `活动记录` Home (Hero + `即将开始` grouped card + `更早` minimalist 2-line task cards) */
        <>
          <header className="hi0-m3-activity-header">
            <h2 className="hi0-m3-activity-header__title">{t('activitySidebar.title')}</h2>
            <IconButton
              ref={closeBtnRef}
              size="md"
              variant="ghost"
              aria-label={t('activitySidebar.closeAria')}
              data-action="close-activity-sidebar"
              onClick={() => handleSetOpen(false)}
            >
              <X size={18} strokeWidth={1.9} aria-hidden="true" />
            </IconButton>
          </header>

          <div className="hi0-m3-activity-body">
            <div className="hi0-m3-activity-hero">
              <span className="hi0-m3-activity-hero__emblem" aria-hidden="true">
                <svg width="38" height="38" viewBox="0 0 38 38" fill="none">
                  <defs>
                    <linearGradient id={emblemGradId} x1="4" y1="4" x2="34" y2="34">
                      <stop offset="0%" stopColor="var(--md-sys-color-primary)" />
                      <stop offset="55%" stopColor="var(--md-sys-color-secondary)" />
                      <stop offset="100%" stopColor="var(--md-sys-color-tertiary)" />
                    </linearGradient>
                  </defs>
                  <path
                    d="M19 2C19.6 11.2 26.8 18.4 36 19C26.8 19.6 19.6 26.8 19 36C18.4 26.8 11.2 19.6 2 19C11.2 18.4 18.4 11.2 19 2Z"
                    fill={`url(#${emblemGradId})`}
                  />
                </svg>
              </span>
              <span className="hi0-m3-activity-hero__name">Hi0</span>
              <span className="hi0-m3-activity-hero__status">
                {needsYou
                  ? t('activitySidebar.statusNeedsYou')
                  : primaryRunningCard
                    ? t('activitySidebar.statusWorking')
                    : t('activitySidebar.statusStandby')}
              </span>
            </div>

            {needsYou ? (
              <NeedsYouTray
                pendingQuestion={pendingQuestion}
                onAnswerQuestion={
                  onAnswerQuestion
                    ? (reqId, answers, action) =>
                        onAnswerQuestion(
                          reqId,
                          answers,
                          action,
                          primaryRunningCard?.sessionId ?? null,
                        )
                    : undefined
                }
                awaitingHuman={isAwaitingHuman}
                takeoverReason={takeoverReason}
                onHandback={onHandback ?? (() => undefined)}
                blockedNotice={activeBlockedNotice}
                controlLocked={controlLocked}
                onResolveBlockedNotice={() => {
                  onDismissBlocked?.();
                  if (controlLocked) {
                    (onUnlockHuman ?? onHandback)?.();
                  } else {
                    onHandback?.();
                  }
                }}
                onDismissBlocked={onDismissBlocked ?? (() => undefined)}
              />
            ) : null}

            {/* Section: `即将开始` (`Upcoming` grouped scheduled tasks summary card) */}
            {scheduledTasks.length > 0 ? (() => {
              const lead = enabledSchedules[0] ?? scheduledTasks[0]!;
              const extraCount = Math.max(0, scheduledTasks.length - 1);
              const subText =
                extraCount > 0
                  ? t('activitySidebar.upcomingMore', { count: extraCount })
                  : lead.enabled
                    ? resolveScheduleSummary(lead)
                    : t('activitySidebar.scheduledPaused');

              return (
                <section className="hi0-m3-activity-section" data-section="upcoming">
                  <h3 className="hi0-m3-activity-section__label">
                    {t('activitySidebar.sectionUpcoming')}
                  </h3>
                  <ChromeButton
                    className="hi0-m3-task-card hi0-m3-task-card--outlined"
                    data-action="open-scheduled-list"
                    onClick={() => setView({ kind: 'scheduled-list' })}
                  >
                    <span className="hi0-m3-task-card__icon" aria-hidden="true">
                      <Clock size={19} strokeWidth={1.85} />
                    </span>
                    <span className="hi0-m3-task-card__copy">
                      <span className="hi0-m3-task-card__title">{lead.title}</span>
                      <span className="hi0-m3-task-card__sub">{subText}</span>
                    </span>
                    <ChevronRight
                      size={16}
                      strokeWidth={1.9}
                      className="hi0-m3-task-card__chev"
                      aria-hidden="true"
                    />
                  </ChromeButton>
                </section>
              );
            })() : null}

            {/* Section: `正在进行` (Running tasks, if any) */}
            {runningCards.length > 0 ? (
              <section className="hi0-m3-activity-section" data-section="in-progress">
                <h3 className="hi0-m3-activity-section__label">
                  {t('activitySidebar.sectionInProgress')}
                </h3>
                <div className="hi0-m3-activity-list">
                  {runningCards.map((card) => renderTaskCardRow(card))}
                </div>
              </section>
            ) : null}

            {/* Section: `更早` (Earlier minimalist 2-line task cards) */}
            {earlierCards.length > 0 ? (
              <section className="hi0-m3-activity-section" data-section="earlier">
                <h3 className="hi0-m3-activity-section__label">
                  {t('activitySidebar.sectionEarlier')}
                </h3>
                <div className="hi0-m3-activity-list">
                  {earlierCards.map((card) => renderTaskCardRow(card))}
                </div>
              </section>
            ) : null}

            {cards.length === 0 && scheduledTasks.length === 0 ? (
              <div className="hi0-m3-activity-empty">{t('activitySidebar.emptyTitle')}</div>
            ) : null}
          </div>
        </>
      )}
    </InertLayer>
  );
});
