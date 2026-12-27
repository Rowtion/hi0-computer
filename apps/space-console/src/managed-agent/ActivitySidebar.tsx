import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ControlState } from '@hi0/protocol';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  CornerUpLeft,
  FileText,
  History,
  Image as ImageIcon,
  Layers,
  Loader2,
  MoreHorizontal,
  MoreVertical,
  PauseCircle,
  Pencil,
  PlayCircle,
  RotateCw,
  Search,
  Square,
  Table2,
  Trash2,
} from 'lucide-react';
import { ActivityTimeline } from '../agent-island/ActivityTimeline';
import { NeedsYouTray } from '../agent-island/NeedsYouTray';
import type { QuickLookOriginRect } from '../components/quick-look-helpers';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { classifyWorkspaceFile } from '../lib/file-types';
import { isImageOutputItem, normalizeWorkspaceRel } from '../lib/outputs-model';
import type { BlockedAgentNotice, LiveWorkspaceOutput } from '../types/activity';
import {
  Button,
  ChromeButton,
  DropdownMenu,
  IconButton,
  InertLayer,
  Input,
  Popover,
  Select,
  Textarea,
  Tooltip,
} from '../ui';
import {
  markActivityScheduledTaskRun,
  removeActivityScheduledTask,
  setActivitySidebarOpen,
  toggleActivityScheduledTask,
  toggleActivitySidebarOpen,
  upsertActivityScheduledTask,
  type ActivityCardIconKind,
  type ActivityScheduledCadence,
  type ActivityScheduledTaskItem,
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
  onStopTask?: (sessionId: string) => void;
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

const noopFormatDate = (d: Date | number) => new Date(d).toLocaleDateString();

type EditableTimeCadence = Exclude<ActivityScheduledCadence, 'custom'>;

interface ScheduleFormBaseline {
  title: string;
  prompt: string;
  cadence: ActivityScheduledCadence;
  timeOfDay: string;
  minuteOfHour: number;
  daysOfWeek: number[];
  monthlyDay: number;
  yearlyMonth: number;
  yearlyDay: number;
  runDate: string;
  endDate: string | null;
}

function getLocalTodayParts(nowMs = Date.now()): {
  year: number;
  month: number;
  day: number;
  iso: string;
} {
  const d = new Date(nowMs);
  const year = d.getFullYear();
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, iso };
}

function getDaysInCalendarMonth(year: number, month1: number): number {
  return new Date(year, month1, 0).getDate();
}

function maxDaysForYearlyMonth(month1: number): number {
  // Leap-year aware max days when picking month+day without year (Feb allows up to 29)
  return getDaysInCalendarMonth(2028, month1);
}

function formatTime12Hour(time24: string): string {
  const [hRaw, mRaw] = time24.split(':');
  const hour24 = Number(hRaw);
  const minute = Number(mRaw);
  if (!Number.isInteger(hour24) || !Number.isInteger(minute)) return '8:30 AM';
  const period = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, '0')} ${period}`;
}

function formatMinuteSlot(minute: number): string {
  return `:${String(Math.max(0, Math.min(59, minute))).padStart(2, '0')}`;
}

function formatPlainDateDisplay(
  iso: string,
  fmtDate: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string = noopFormatDate,
): string {
  const parts = iso.split('-');
  if (parts.length !== 3) return iso;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return iso;
  return fmtDate(new Date(year, month - 1, day, 12, 0, 0), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function inferTimeOfDayFromText(text: string): string {
  const m = text.match(/(?:(上午|早上|凌晨|下午|晚上|傍晚)\s*)?(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*(am|pm))?/i);
  if (!m) return '08:30';
  const cnPeriod = m[1] ?? '';
  let hour = Number(m[2]);
  const minute = Number(m[3]);
  const enPeriod = (m[4] ?? '').toLowerCase();
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return '08:30';
  }
  if ((enPeriod === 'pm' || cnPeriod === '下午' || cnPeriod === '晚上' || cnPeriod === '傍晚') && hour < 12) {
    hour += 12;
  } else if ((enPeriod === 'am' || cnPeriod === '凌晨') && hour === 12) {
    hour = 0;
  }
  if (hour < 0 || hour > 23) return '08:30';
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function inferDaysOfWeekFromText(text: string): number[] {
  const found = new Set<number>();
  const cnMap: Record<string, number> = {
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    日: 7,
    天: 7,
  };
  for (const m of text.matchAll(/(?:周|星期)([一二三四五六日天])/g)) {
    const d = cnMap[m[1]!];
    if (d) found.add(d);
  }
  const enPatterns: Array<[RegExp, number]> = [
    [/\bmon(?:day)?\b/i, 1],
    [/\btue(?:s(?:day)?)?\b/i, 2],
    [/\bwed(?:nesday)?\b/i, 3],
    [/\bthu(?:r(?:s(?:day)?)?)?\b/i, 4],
    [/\bfri(?:day)?\b/i, 5],
    [/\bsat(?:urday)?\b/i, 6],
    [/\bsun(?:day)?\b/i, 7],
  ];
  for (const [re, dow] of enPatterns) {
    if (re.test(text)) found.add(dow);
  }
  return found.size > 0 ? [...found].sort((a, b) => a - b) : [1, 3, 5];
}

function deriveScheduleBaseline(
  item: ActivityScheduledTaskItem,
  nowMs: number,
): ScheduleFormBaseline {
  const today = getLocalTodayParts(nowMs);
  const timeOfDay = item.timeOfDay ?? inferTimeOfDayFromText(item.scheduleText);
  const minuteOfHour = item.minuteOfHour ?? 0;
  const daysOfWeek =
    item.daysOfWeek && item.daysOfWeek.length > 0
      ? [...item.daysOfWeek].sort((a, b) => a - b)
      : inferDaysOfWeekFromText(item.scheduleText);
  const monthlyDay =
    item.cadence === 'monthly' && item.dayOfMonth !== undefined ? item.dayOfMonth : 1;
  const yearlyMonth = item.monthOfYear ?? today.month;
  const yearlyDay =
    item.cadence === 'yearly' && item.dayOfMonth !== undefined
      ? Math.min(item.dayOfMonth, maxDaysForYearlyMonth(yearlyMonth))
      : Math.min(today.day, maxDaysForYearlyMonth(yearlyMonth));
  const runDate = item.runDate ?? today.iso;
  const endDate = item.endDate ?? null;
  return {
    title: item.title,
    prompt: item.prompt,
    cadence: item.cadence,
    timeOfDay,
    minuteOfHour,
    daysOfWeek,
    monthlyDay,
    yearlyMonth,
    yearlyDay,
    runDate,
    endDate,
  };
}

function DarkCalendarDatePicker({
  fieldName,
  rowLabel,
  value,
  allowNever = false,
  neverLabel,
  nowMs,
  onSelectDate,
}: {
  fieldName: 'run-date' | 'end-date';
  rowLabel: string;
  value: string | null;
  allowNever?: boolean;
  neverLabel?: string;
  nowMs: number;
  onSelectDate: (nextIso: string | null) => void;
}) {
  const { formatDate, t } = useI18n();
  const today = useMemo(() => getLocalTodayParts(nowMs), [nowMs]);
  const [open, setOpen] = useState(false);

  const parsedAnchor = useMemo(() => {
    if (value) {
      const [yStr, mStr] = value.split('-');
      const y = Number(yStr);
      const m = Number(mStr);
      if (Number.isInteger(y) && Number.isInteger(m) && m >= 1 && m <= 12) {
        return { year: y, month: m };
      }
    }
    return { year: today.year, month: today.month };
  }, [today.month, today.year, value]);

  const [cursorYear, setCursorYear] = useState(parsedAnchor.year);
  const [cursorMonth, setCursorMonth] = useState(parsedAnchor.month);

  useEffect(() => {
    if (open) {
      setCursorYear(parsedAnchor.year);
      setCursorMonth(parsedAnchor.month);
    }
  }, [open, parsedAnchor.month, parsedAnchor.year]);

  const displayValue =
    value === null
      ? (neverLabel ?? t('activitySidebar.endDateNever'))
      : formatPlainDateDisplay(value, formatDate);

  const monthTitle = useMemo(
    () =>
      formatDate(new Date(cursorYear, cursorMonth - 1, 1, 12, 0, 0), {
        year: 'numeric',
        month: 'long',
      }),
    [cursorMonth, cursorYear, formatDate],
  );

  const weekdayHeaders = useMemo(
    () => [
      t('activitySidebar.weekdayTiny1'),
      t('activitySidebar.weekdayTiny2'),
      t('activitySidebar.weekdayTiny3'),
      t('activitySidebar.weekdayTiny4'),
      t('activitySidebar.weekdayTiny5'),
      t('activitySidebar.weekdayTiny6'),
      t('activitySidebar.weekdayTiny7'),
    ],
    [t],
  );

  const calendarCells = useMemo(() => {
    const firstJsDow = new Date(cursorYear, cursorMonth - 1, 1).getDay();
    const leadingBlanks = firstJsDow === 0 ? 6 : firstJsDow - 1; // Monday-first grid
    const totalDays = getDaysInCalendarMonth(cursorYear, cursorMonth);
    const cells: Array<{ key: string; day: number | null; iso: string | null }> = [];
    for (let b = 0; b < leadingBlanks; b += 1) {
      cells.push({ key: `blank_${b}`, day: null, iso: null });
    }
    for (let d = 1; d <= totalDays; d += 1) {
      const iso = `${String(cursorYear).padStart(4, '0')}-${String(cursorMonth).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      cells.push({ key: iso, day: d, iso });
    }
    return cells;
  }, [cursorMonth, cursorYear]);

  const stepMonth = (delta: number) => {
    let nextM = cursorMonth + delta;
    let nextY = cursorYear;
    if (nextM < 1) {
      nextM = 12;
      nextY -= 1;
    } else if (nextM > 12) {
      nextM = 1;
      nextY += 1;
    }
    setCursorYear(nextY);
    setCursorMonth(nextM);
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <ChromeButton
          className="hi0-m3-sched-edit__inline-trigger"
          data-field={fieldName}
          aria-label={`${rowLabel}: ${displayValue}`}
        >
          <span>{displayValue}</span>
          <ChevronDown size={15} strokeWidth={1.9} aria-hidden="true" />
        </ChromeButton>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="hi0-m3-cal arc-ui"
          data-hi0-scope="dark-obsidian"
          data-hi0-theme="dark"
          align="end"
          sideOffset={6}
          collisionPadding={12}
        >
          {allowNever ? (
            <>
              <ChromeButton
                className="hi0-m3-cal__never"
                data-action="select-end-date-never"
                data-selected={value === null ? 'true' : 'false'}
                onClick={() => {
                  onSelectDate(null);
                  setOpen(false);
                }}
              >
                <span className="hi0-m3-cal__never-check" aria-hidden="true">
                  {value === null ? <Check size={14} strokeWidth={2.2} /> : null}
                </span>
                <span>{neverLabel ?? t('activitySidebar.endDateNever')}</span>
              </ChromeButton>
              <div className="hi0-m3-menu__sep" aria-hidden="true" />
            </>
          ) : null}

          <div className="hi0-m3-cal__nav">
            <span className="hi0-m3-cal__month-label">{monthTitle}</span>
            <div className="hi0-m3-cal__nav-btns">
              <IconButton
                size="sm"
                variant="ghost"
                aria-label={t('activitySidebar.calendarPrevMonthAria')}
                data-action="calendar-prev-month"
                onClick={() => stepMonth(-1)}
              >
                <ChevronLeft size={15} strokeWidth={2} aria-hidden="true" />
              </IconButton>
              <IconButton
                size="sm"
                variant="ghost"
                aria-label={t('activitySidebar.calendarNextMonthAria')}
                data-action="calendar-next-month"
                onClick={() => stepMonth(1)}
              >
                <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
              </IconButton>
            </div>
          </div>

          <div className="hi0-m3-cal__weekdays" aria-hidden="true">
            {weekdayHeaders.map((wd, idx) => (
              <span key={idx} className="hi0-m3-cal__weekday">
                {wd}
              </span>
            ))}
          </div>

          <div className="hi0-m3-cal__grid">
            {calendarCells.map((cell) =>
              cell.day === null || cell.iso === null ? (
                <span key={cell.key} className="hi0-m3-cal__blank" aria-hidden="true" />
              ) : (
                <ChromeButton
                  key={cell.key}
                  className="hi0-m3-cal__day"
                  data-date={cell.iso}
                  data-selected={value === cell.iso ? 'true' : 'false'}
                  data-today={today.iso === cell.iso ? 'true' : 'false'}
                  aria-label={formatPlainDateDisplay(cell.iso, formatDate)}
                  onClick={() => {
                    onSelectDate(cell.iso);
                    setOpen(false);
                  }}
                >
                  {cell.day}
                </ChromeButton>
              ),
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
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
  const suppressCloseAutoFocusRef = useRef(false);
  return (
    <DropdownMenu.Root modal={false}>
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
          data-hi0-scope="dark-obsidian"
          data-hi0-theme="dark"
          align="end"
          sideOffset={6}
          collisionPadding={12}
          onCloseAutoFocus={(e) => {
            if (suppressCloseAutoFocusRef.current) {
              suppressCloseAutoFocusRef.current = false;
              e.preventDefault();
            }
          }}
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
            onSelect={() => {
              suppressCloseAutoFocusRef.current = true;
              onModifyInChat(item);
            }}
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
  onStopTask,
  onRunScheduledTask,
  onModifyScheduleInChat,
  onOpenOutputItem,
}: ActivitySidebarProps) {
  const { formatDate, t } = useI18n();
  const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const hydratedSessionsRef = useRef<Set<string>>(new Set());
  const lastFocusSeqRef = useRef<number | null>(requestedFocus?.seq ?? null);
  const suppressMenuCloseFocusRef = useRef(false);

  const [view, setView] = useState<ActivitySidebarView>(() =>
    initialView.kind === 'task-detail' ? { kind: 'home' } : initialView,
  );
  const [navDirection, setNavDirection] = useState<'initial' | 'forward' | 'backward'>('initial');
  const [sheetMounted, setSheetMounted] = useState(open);
  const sheetCloseTimerRef = useRef<number | null>(null);
  const [expandedTaskKey, setExpandedTaskKey] = useState<string | null>(() =>
    initialView.kind === 'task-detail' ? initialView.taskKey : null,
  );
  const [expandedTraceKeys, setExpandedTraceKeys] = useState<Record<string, boolean>>({});
  const [collapsingTaskKeys, setCollapsingTaskKeys] = useState<Record<string, true>>({});
  const collapseTimersRef = useRef<Map<string, number>>(new Map());
  const [nowMs, setNowMs] = useState(() => Date.now());

  const navigateView = useCallback((nextView: ActivitySidebarView) => {
    setView((prev) => {
      const depthOf = (v: ActivitySidebarView): number =>
        v.kind === 'scheduled-edit' ? 2 : v.kind === 'scheduled-list' ? 1 : 0;
      const prevDepth = depthOf(prev);
      const nextDepth = depthOf(nextView);
      if (nextDepth > prevDepth) {
        setNavDirection('forward');
      } else if (nextDepth < prevDepth) {
        setNavDirection('backward');
      }
      return nextView;
    });
  }, []);

  const scheduleCardCollapse = useCallback((cardKey: string) => {
    if (
      typeof window === 'undefined' ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }
    const existing = collapseTimersRef.current.get(cardKey);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    setCollapsingTaskKeys((prev) => (prev[cardKey] ? prev : { ...prev, [cardKey]: true }));
    const timer = window.setTimeout(() => {
      collapseTimersRef.current.delete(cardKey);
      setCollapsingTaskKeys((prev) => {
        if (!prev[cardKey]) return prev;
        const next = { ...prev };
        delete next[cardKey];
        return next;
      });
    }, 220);
    collapseTimersRef.current.set(cardKey, timer);
  }, []);

  const cancelCardCollapse = useCallback((cardKey: string) => {
    if (typeof window !== 'undefined') {
      const existing = collapseTimersRef.current.get(cardKey);
      if (existing !== undefined) {
        window.clearTimeout(existing);
        collapseTimersRef.current.delete(cardKey);
      }
    }
    setCollapsingTaskKeys((prev) => {
      if (!prev[cardKey]) return prev;
      const next = { ...prev };
      delete next[cardKey];
      return next;
    });
  }, []);

  const handleToggleTaskExpand = useCallback(
    (cardKey: string) => {
      setExpandedTaskKey((prev) => {
        if (prev === cardKey) {
          scheduleCardCollapse(cardKey);
          return null;
        }
        if (prev !== null) {
          scheduleCardCollapse(prev);
        }
        cancelCardCollapse(cardKey);
        return cardKey;
      });
    },
    [cancelCardCollapse, scheduleCardCollapse],
  );

  // Coordinate smooth exit transition before unmounting the floating Hark card stream
  useEffect(() => {
    if (open) {
      if (sheetCloseTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(sheetCloseTimerRef.current);
        sheetCloseTimerRef.current = null;
      }
      setNavDirection('initial');
      setSheetMounted(true);
      return;
    }
    if (!sheetMounted) return;
    if (
      typeof window === 'undefined' ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      setSheetMounted(false);
      return;
    }
    sheetCloseTimerRef.current = window.setTimeout(() => {
      sheetCloseTimerRef.current = null;
      setSheetMounted(false);
      setNavDirection('initial');
    }, 170);
    return () => {
      if (sheetCloseTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(sheetCloseTimerRef.current);
        sheetCloseTimerRef.current = null;
      }
    };
  }, [open, sheetMounted]);

  useEffect(
    () => () => {
      if (typeof window !== 'undefined') {
        if (sheetCloseTimerRef.current !== null) {
          window.clearTimeout(sheetCloseTimerRef.current);
        }
        for (const tId of collapseTimersRef.current.values()) {
          window.clearTimeout(tId);
        }
        collapseTimersRef.current.clear();
      }
    },
    [],
  );

  // Initial draft state for in-sidebar Scheduled Task Detail / Edit view (also covers SSR initialView='scheduled-edit')
  const initialEditItem =
    initialView.kind === 'scheduled-edit'
      ? (scheduledTasks.find((s) => s.id === initialView.scheduleId) ?? null)
      : null;
  const initialBaseline = initialEditItem
    ? deriveScheduleBaseline(initialEditItem, nowMs)
    : null;

  const [editBaseline, setEditBaseline] = useState<ScheduleFormBaseline | null>(initialBaseline);
  const [editTitle, setEditTitle] = useState(() => initialBaseline?.title ?? '');
  const [editPrompt, setEditPrompt] = useState(() => initialBaseline?.prompt ?? '');
  const [editCadence, setEditCadence] = useState<ActivityScheduledCadence>(
    () => initialBaseline?.cadence ?? 'daily',
  );
  const [editTimeOfDay, setEditTimeOfDay] = useState(
    () => initialBaseline?.timeOfDay ?? '08:30',
  );
  const [editMinuteOfHour, setEditMinuteOfHour] = useState(
    () => initialBaseline?.minuteOfHour ?? 0,
  );
  const [editDaysOfWeek, setEditDaysOfWeek] = useState<number[]>(
    () => initialBaseline?.daysOfWeek ?? [1, 3, 5],
  );
  const [editMonthlyDay, setEditMonthlyDay] = useState(
    () => initialBaseline?.monthlyDay ?? 1,
  );
  const [editYearlyMonth, setEditYearlyMonth] = useState(
    () => initialBaseline?.yearlyMonth ?? getLocalTodayParts(nowMs).month,
  );
  const [editYearlyDay, setEditYearlyDay] = useState(
    () => initialBaseline?.yearlyDay ?? getLocalTodayParts(nowMs).day,
  );
  const [editRunDate, setEditRunDate] = useState(
    () => initialBaseline?.runDate ?? getLocalTodayParts(nowMs).iso,
  );
  const [editEndDate, setEditEndDate] = useState<string | null>(
    () => initialBaseline?.endDate ?? null,
  );

  const handleSetOpen = useCallback(
    (nextOpen: boolean) => {
      if (onOpenChange) {
        onOpenChange(nextOpen);
      } else {
        setActivitySidebarOpen(nextOpen);
      }
      if (!nextOpen && typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          toggleBtnRef.current?.focus({ preventScroll: true });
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
  }, [onOpenChange, open]);

  // Honor external request to open ActivitySidebar (optionally focused on a specific task card expanded in-place)
  useEffect(() => {
    if (!requestedFocus || requestedFocus.seq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = requestedFocus.seq;
    setNavDirection('initial');
    setView({ kind: 'home' });
    if (requestedFocus.taskKey) {
      cancelCardCollapse(requestedFocus.taskKey);
    }
    setExpandedTaskKey(requestedFocus.taskKey ?? null);
    if (!open) {
      handleSetOpen(true);
    }
  }, [cancelCardCollapse, handleSetOpen, open, requestedFocus]);

  // Refresh relative timestamps once every 30s while open
  useEffect(() => {
    if (!visible || !open || typeof window === 'undefined') return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open, visible]);

  // Keyboard shortcut ⌘B / Ctrl+B toggles the Hark left floating card stream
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

  // Lazily hydrate ManagedSessionDetail for visible cards when open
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

  const formatWeekdayList = useCallback(
    (days: readonly number[]): string =>
      [...days]
        .sort((a, b) => a - b)
        .map((d) => t(`activitySidebar.weekday${d}` as never))
        .join(', '),
    [t],
  );

  const formatStructuredScheduleText = useCallback(
    (params: {
      cadence: EditableTimeCadence;
      timeOfDay: string;
      minuteOfHour: number;
      daysOfWeek: readonly number[];
      monthlyDay: number;
      yearlyMonth: number;
      yearlyDay: number;
      runDate: string;
      endDate: string | null;
    }): string => {
      const timeLabel = formatTime12Hour(params.timeOfDay);
      let base: string;
      switch (params.cadence) {
        case 'once':
          return t('activitySidebar.summaryOnce', {
            date: formatPlainDateDisplay(params.runDate, formatDate),
            time: timeLabel,
          });
        case 'hourly':
          base = t('activitySidebar.summaryHourly', {
            minute: formatMinuteSlot(params.minuteOfHour),
          });
          break;
        case 'daily':
          base = t('activitySidebar.summaryDaily', { time: timeLabel });
          break;
        case 'weekly':
          base = t('activitySidebar.summaryWeekly', {
            days: formatWeekdayList(params.daysOfWeek),
            time: timeLabel,
          });
          break;
        case 'monthly':
          base = t('activitySidebar.summaryMonthly', {
            day: t('activitySidebar.monthlyDayValue', { day: params.monthlyDay }),
            time: timeLabel,
          });
          break;
        case 'yearly':
          base = t('activitySidebar.summaryYearly', {
            month: t(`activitySidebar.month${params.yearlyMonth}` as never),
            day: params.yearlyDay,
            time: timeLabel,
          });
          break;
      }
      if (params.endDate) {
        return t('activitySidebar.summaryUntil', {
          base,
          endDate: formatPlainDateDisplay(params.endDate, formatDate),
        });
      }
      return base;
    },
    [formatDate, formatWeekdayList, t],
  );

  const resolveScheduleSummary = useCallback(
    (item: ActivityScheduledTaskItem): string => {
      if (item.scheduleText.trim()) return item.scheduleText.trim();
      if (item.cadence !== 'custom') {
        const b = deriveScheduleBaseline(item, nowMs);
        return formatStructuredScheduleText({
          cadence: item.cadence,
          timeOfDay: b.timeOfDay,
          minuteOfHour: b.minuteOfHour,
          daysOfWeek: b.daysOfWeek,
          monthlyDay: b.monthlyDay,
          yearlyMonth: b.yearlyMonth,
          yearlyDay: b.yearlyDay,
          runDate: b.runDate,
          endDate: b.endDate,
        });
      }
      return t('activitySidebar.upcomingSingleFallback');
    },
    [formatStructuredScheduleText, nowMs, t],
  );

  const populateScheduleDraft = useCallback(
    (item: ActivityScheduledTaskItem) => {
      const base = deriveScheduleBaseline(item, Date.now());
      setEditBaseline(base);
      setEditTitle(base.title);
      setEditPrompt(base.prompt);
      setEditCadence(base.cadence);
      setEditTimeOfDay(base.timeOfDay);
      setEditMinuteOfHour(base.minuteOfHour);
      setEditDaysOfWeek(base.daysOfWeek);
      setEditMonthlyDay(base.monthlyDay);
      setEditYearlyMonth(base.yearlyMonth);
      setEditYearlyDay(base.yearlyDay);
      setEditRunDate(base.runDate);
      setEditEndDate(base.endDate);
    },
    [],
  );

  // Sync edit form whenever view enters a different scheduled-edit target
  const activeEditId = view.kind === 'scheduled-edit' ? view.scheduleId : null;
  const lastPopulatedIdRef = useRef<string | null>(initialEditItem?.id ?? null);
  useEffect(() => {
    if (!activeEditId) {
      lastPopulatedIdRef.current = null;
      return;
    }
    if (lastPopulatedIdRef.current === activeEditId) return;
    const found = scheduledTasks.find((item) => item.id === activeEditId);
    if (found) {
      lastPopulatedIdRef.current = activeEditId;
      populateScheduleDraft(found);
    }
  }, [activeEditId, populateScheduleDraft, scheduledTasks]);

  const handleEscape = useCallback(() => {
    if (view.kind === 'scheduled-edit') {
      navigateView({ kind: 'scheduled-list' });
      return;
    }
    if (view.kind === 'scheduled-list' || view.kind === 'task-detail') {
      navigateView({ kind: 'home' });
      return;
    }
    if (expandedTaskKey !== null) {
      scheduleCardCollapse(expandedTaskKey);
      setExpandedTaskKey(null);
      return;
    }
    handleSetOpen(false);
  }, [expandedTaskKey, handleSetOpen, navigateView, scheduleCardCollapse, view.kind]);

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
      { value: 'once', label: t('activitySidebar.cadenceOnce') },
      { value: 'hourly', label: t('activitySidebar.cadenceHourly') },
      { value: 'daily', label: t('activitySidebar.cadenceDaily') },
      { value: 'weekly', label: t('activitySidebar.cadenceWeekly') },
      { value: 'monthly', label: t('activitySidebar.cadenceMonthly') },
      { value: 'yearly', label: t('activitySidebar.cadenceYearly') },
    ],
    [t],
  );

  const timeSlotOptions = useMemo(() => {
    const slots = new Set<string>();
    for (let h = 0; h < 24; h += 1) {
      for (const m of [0, 30]) {
        slots.add(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
      }
    }
    if (editTimeOfDay) slots.add(editTimeOfDay);
    return [...slots]
      .sort()
      .map((val) => ({ value: val, label: formatTime12Hour(val) }));
  }, [editTimeOfDay]);

  const hourlyMinuteOptions = useMemo(() => {
    const mins = new Set<number>([0, 15, 30, 45]);
    mins.add(editMinuteOfHour);
    return [...mins]
      .sort((a, b) => a - b)
      .map((m) => ({ value: String(m), label: formatMinuteSlot(m) }));
  }, [editMinuteOfHour]);

  const monthlyDayOptions = useMemo(
    () =>
      Array.from({ length: 31 }, (_, i) => {
        const d = i + 1;
        return {
          value: String(d),
          label: t('activitySidebar.monthlyDayValue', { day: d }),
        };
      }),
    [t],
  );

  const yearlyMonthOptions = useMemo(
    () =>
      Array.from({ length: 12 }, (_, i) => {
        const m = i + 1;
        return {
          value: String(m),
          label: t(`activitySidebar.month${m}` as never),
        };
      }),
    [t],
  );

  const yearlyDayOptions = useMemo(() => {
    const maxDay = maxDaysForYearlyMonth(editYearlyMonth);
    return Array.from({ length: maxDay }, (_, i) => {
      const d = i + 1;
      return { value: String(d), label: String(d) };
    });
  }, [editYearlyMonth]);

  const weekdayItems = useMemo(
    () =>
      [1, 2, 3, 4, 5, 6, 7].map((dow) => ({
        dow,
        label: t(`activitySidebar.weekday${dow}` as never),
      })),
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
        navigateView(remaining > 0 ? { kind: 'scheduled-list' } : { kind: 'home' });
      }
    },
    [navigateView, scheduledTasks.length, view],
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

  const activeScheduleItem =
    view.kind === 'scheduled-edit'
      ? (scheduledTasks.find((s) => s.id === view.scheduleId) ?? null)
      : null;

  // Floating smoked-dark task card: collapses to Icon + Title + Relative Time, and expands IN-PLACE on click with chromeless ActivityTimeline
  const renderTaskCardRow = (card: ActivityTaskCardItem, cardIdx = 0) => {
    const isExpanded = expandedTaskKey === card.key;
    const isCollapsing = !isExpanded && Boolean(collapsingTaskKeys[card.key]);
    const showDetailDrawer = isExpanded || isCollapsing;
    const relativeTimeLabel = formatActivityRelativeTime(
      card.latestActivityAt,
      nowMs,
      t as (key: never, params?: Record<string, string | number>) => string,
      card.isScheduledRun,
    );
    const activeRunningPhaseTitle = (() => {
      if (card.status !== 'running') return '';
      // When expanded, the live running phase is already shown inside the timeline below;
      // avoid duplicating the exact same sentence in the card header subtitle.
      if (isExpanded && card.hierarchy.phases.length > 0) return '';
      const activePhase =
        card.hierarchy.phases.find((p) => p.status === 'running') ??
        card.hierarchy.phases[card.hierarchy.phases.length - 1];
      const raw = activePhase?.title?.trim() || card.hierarchy.turnTitle?.trim() || '';
      return raw && raw !== card.title ? raw : '';
    })();
    const subtitle = activeRunningPhaseTitle || relativeTimeLabel;
    const cardNeedsYou =
      Boolean(card.pendingQuestion) ||
      (card.status === 'running' && (isAwaitingHuman || Boolean(activeBlockedNotice)));
    const featuredDeliverables = (() => {
      if (!showDetailDrawer || card.outputs.length === 0) return [];
      const scratchRe = /^(?:test(?:_bridge)?\.txt|_probe_api\.txt|tmp[_-].*)$/i;
      const nonScratch = card.outputs.filter(
        (o) => !o.isDirectory && !scratchRe.test(o.name || o.path.split('/').pop() || ''),
      );
      const pool = nonScratch.length > 0 ? nonScratch : card.outputs.filter((o) => !o.isDirectory);
      const seen = new Set<string>();
      const deduped: LiveWorkspaceOutput[] = [];
      for (const item of pool) {
        const rel = normalizeWorkspaceRel(item.path);
        if (!rel || seen.has(rel)) continue;
        seen.add(rel);
        deduped.push(item);
      }
      // When a task published interactive Artifact(s), surface ONLY the published Artifact(s)
      // so intermediate workspace source modules (textures.js, audio.js, etc.) never hijack the deliverable slot.
      const publishedArtifacts = deduped.filter((item) =>
        normalizeWorkspaceRel(item.path).startsWith('artifact:'),
      );
      if (publishedArtifacts.length > 0) {
        return publishedArtifacts.slice(0, 3);
      }
      // While still running, do not prematurely hoist intermediate source modules into the top deliverable strip.
      if (card.status === 'running') {
        return [];
      }
      return deduped.slice(0, 3);
    })();

    return (
      <div
        key={card.key}
        className="hi0-m3-task-card hi0-m3-task-card--expandable"
        data-task-key={card.key}
        data-status={card.status}
        data-expanded={isExpanded ? 'true' : 'false'}
        style={{ '--hi0-card-idx': Math.min(cardIdx, 6) } as React.CSSProperties}
      >
        <div className="hi0-m3-task-card__head">
          <ChromeButton
            className="hi0-m3-task-card__main"
            data-action="open-task-detail"
            data-task-key={card.key}
            aria-expanded={isExpanded}
            onClick={() => handleToggleTaskExpand(card.key)}
          >
            <span className="hi0-m3-task-card__icon" aria-hidden="true">
              {renderCardStatusIcon(card.iconKind)}
            </span>
            <span className="hi0-m3-task-card__copy">
              <span className="hi0-m3-task-card__title" title={card.title}>
                {card.title}
              </span>
              <span className="hi0-m3-task-card__sub">{subtitle}</span>
            </span>
          </ChromeButton>

          {card.status === 'running' && card.sessionId && onStopTask ? (
            <Tooltip content={t('activitySidebar.stopTask')}>
              <IconButton
                size="sm"
                variant="ghost"
                className="hi0-m3-activity-overflow-icon"
                aria-label={t('activitySidebar.stopTask')}
                data-action="stop-running-task"
                onClick={(ev) => {
                  ev.stopPropagation();
                  onStopTask(card.sessionId!);
                }}
              >
                <Square size={12} strokeWidth={2.2} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          ) : null}

          {isExpanded ? (
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <IconButton
                  size="sm"
                  variant="ghost"
                  className="hi0-m3-activity-overflow-icon"
                  aria-label={t('activitySidebar.taskMenuAria')}
                  data-action="task-detail-menu"
                >
                  <MoreHorizontal size={16} strokeWidth={2} aria-hidden="true" />
                </IconButton>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className="hi0-m3-menu arc-ui"
                  data-hi0-scope="dark-obsidian"
                  data-hi0-theme="dark"
                  align="end"
                  sideOffset={6}
                  collisionPadding={12}
                  onCloseAutoFocus={(e) => {
                    if (suppressMenuCloseFocusRef.current) {
                      suppressMenuCloseFocusRef.current = false;
                      e.preventDefault();
                    }
                  }}
                >
                  <DropdownMenu.Item
                    className="hi0-m3-menu__item"
                    data-action="ask-about-task"
                    onSelect={() => {
                      suppressMenuCloseFocusRef.current = true;
                      onAskAboutTask(card);
                    }}
                  >
                    <CornerUpLeft size={16} strokeWidth={1.9} aria-hidden="true" />
                    <span>{t('activitySidebar.askAboutTask')}</span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          ) : null}
        </div>

        {showDetailDrawer ? (
          <div
            className="hi0-m3-detail-collapse"
            data-collapsing={isCollapsing ? 'true' : undefined}
            aria-hidden={isCollapsing ? 'true' : undefined}
          >
            <div className="hi0-m3-detail-collapse__inner">
              <div className="hi0-m3-detail-stream">
                {cardNeedsYou ? (
                  <NeedsYouTray
                    pendingQuestion={card.pendingQuestion}
                    onAnswerQuestion={
                      onAnswerQuestion
                        ? (reqId, answers, action) =>
                            onAnswerQuestion(reqId, answers, action, card.sessionId)
                        : undefined
                    }
                    awaitingHuman={card.status === 'running' && isAwaitingHuman}
                    takeoverReason={card.status === 'running' ? takeoverReason : null}
                    onHandback={onHandback ?? (() => undefined)}
                    blockedNotice={card.status === 'running' ? activeBlockedNotice : null}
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

                {featuredDeliverables.length > 0 && onOpenOutputItem ? (
                  <div className="hi0-m3-deliverables" data-role="card-deliverables">
                    {featuredDeliverables.map((item) => {
                      const rel = normalizeWorkspaceRel(item.path);
                      const isArtifact = rel.startsWith('artifact:');
                      const isImg = !isArtifact && isImageOutputItem(item);
                      const cls = isArtifact ? null : classifyWorkspaceFile(item.name || rel);
                      const isInteractiveWeb = isArtifact || cls?.deliverableKind === 'web';
                      const isData = !isArtifact && cls?.deliverableKind === 'data';
                      const isCode = !isArtifact && cls?.deliverableKind === 'code';
                      const label = item.title?.trim() || item.name || rel.split('/').pop() || rel;
                      return (
                        <ChromeButton
                          key={rel}
                          className="hi0-m3-deliverable-chip"
                          data-action="open-card-deliverable"
                          data-path={rel}
                          title={label}
                          onClick={() => onOpenOutputItem(rel, card.outputs)}
                        >
                          <span className="hi0-m3-deliverable-icon" aria-hidden="true">
                            {isInteractiveWeb ? (
                              <Layers size={14} strokeWidth={1.85} />
                            ) : isImg ? (
                              <ImageIcon size={14} strokeWidth={1.85} />
                            ) : isData ? (
                              <Table2 size={14} strokeWidth={1.85} />
                            ) : isCode ? (
                              <Code2 size={14} strokeWidth={1.85} />
                            ) : (
                              <FileText size={14} strokeWidth={1.85} />
                            )}
                          </span>
                          <span className="hi0-m3-deliverable-title">{label}</span>
                          <ArrowUpRight
                            size={13}
                            strokeWidth={1.9}
                            className="hi0-m3-deliverable-arrow"
                            aria-hidden="true"
                          />
                        </ChromeButton>
                      );
                    })}
                  </div>
                ) : null}

                {(() => {
                  const phaseCount = card.hierarchy.phases.length;
                  const canCollapseTrace =
                    featuredDeliverables.length > 0 &&
                    card.status !== 'running' &&
                    phaseCount > 0;
                  const traceOpen = !canCollapseTrace || Boolean(expandedTraceKeys[card.key]);
                  return (
                    <>
                      {canCollapseTrace ? (
                        <ChromeButton
                          type="button"
                          className="hi0-m3-trace-toggle"
                          data-action="toggle-card-trace"
                          data-open={traceOpen ? 'true' : 'false'}
                          aria-expanded={traceOpen}
                          onClick={() =>
                            setExpandedTraceKeys((prev) => ({
                              ...prev,
                              [card.key]: !prev[card.key],
                            }))
                          }
                        >
                          <ChevronRight
                            size={13}
                            strokeWidth={2}
                            className="hi0-m3-trace-toggle__chev"
                            aria-hidden="true"
                          />
                          <span>
                            {t('activitySidebar.traceToggle' as never, { count: phaseCount })}
                          </span>
                        </ChromeButton>
                      ) : null}
                      {traceOpen ? (
                        <ActivityTimeline
                          key={`${card.key}:${card.hierarchy.traceId}:${card.hierarchy.turnId}`}
                          variant="compact"
                          embedded
                          hierarchy={card.hierarchy}
                          entries={card.entries}
                          layoutGroupId={`hi0-sidebar-${card.key}`}
                          maxPhases={64}
                          onOpenOutput={(rawPath) => {
                            const rel = normalizeWorkspaceRel(rawPath);
                            onOpenOutputItem?.(rel, card.outputs);
                          }}
                        />
                      ) : null}
                    </>
                  );
                })()}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const renderScheduledRow = (item: ActivityScheduledTaskItem, rowIdx = 0) => {
    const summary = resolveScheduleSummary(item);
    return (
      <div
        key={item.id}
        className="hi0-m3-sched-card"
        data-scheduled-id={item.id}
        data-enabled={item.enabled ? 'true' : 'false'}
        style={{ '--hi0-card-idx': Math.min(rowIdx, 6) } as React.CSSProperties}
      >
        <ChromeButton
          className="hi0-m3-sched-card__main"
          data-action="open-scheduled-edit"
          onClick={() => {
            populateScheduleDraft(item);
            navigateView({ kind: 'scheduled-edit', scheduleId: item.id });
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

  const toggleAriaLabel = open
    ? t('activitySidebar.closeAria')
    : runningCards.length >= 2
      ? t('activitySidebar.triggerRunningMultiAria', {
          count: runningCards.length,
          title: runningCards[0]!.title,
        })
      : primaryRunningCard
        ? t('activitySidebar.triggerRunningAria', { title: primaryRunningCard.title })
        : t('activitySidebar.triggerAria');

  const shouldRenderSheet = open || sheetMounted;
  const isSheetClosing = !open && sheetMounted;

  return (
    <InertLayer active={receded}>
      {/* Fixed-position Hark top-left toggle button: stays anchored in place, highlights when open, ZERO clock/time */}
      <Tooltip content={toggleAriaLabel}>
        <ChromeButton
          ref={toggleBtnRef}
          className="hi0-m3-activity-trigger arc-ui"
          data-hi0-scope="dark-obsidian"
          data-hi0-theme="dark"
          data-side="left"
          data-open={open ? 'true' : 'false'}
          data-action={open ? 'close-activity-sidebar' : 'open-activity-sidebar'}
          data-running={primaryRunningCard ? 'true' : undefined}
          data-needs-you={needsYou ? 'true' : undefined}
          data-receded={receded ? 'true' : undefined}
          aria-expanded={open}
          aria-label={toggleAriaLabel}
          onClick={handleToggleOpen}
        >
          <History
            size={17}
            strokeWidth={2}
            className="hi0-m3-activity-trigger__icon"
            aria-hidden="true"
          />
          {!open && runningCards.length >= 2 ? (
            <span className="hi0-m3-activity-trigger__count tabular-nums" aria-hidden="true">
              {runningCards.length}
            </span>
          ) : primaryRunningCard && !open ? (
            <span className="hi0-m3-activity-trigger__dot" aria-hidden="true" />
          ) : null}
        </ChromeButton>
      </Tooltip>

      {/* Transparent card stream floating directly below the fixed highlighted button */}
      {shouldRenderSheet ? (
        <aside
          className="hi0-m3-activity-sheet arc-ui"
          data-hi0-scope="dark-obsidian"
          data-hi0-theme="dark"
          data-side="left"
          aria-label={t('activitySidebar.title')}
          data-receded={receded ? 'true' : undefined}
          data-closing={isSheetClosing ? 'true' : undefined}
          data-nav-dir={navDirection}
          data-view={view.kind}
          onContextMenu={(ev) => ev.stopPropagation()}
        >
          {/* View 2: Floating Scheduled Tasks List Card (`已排定的任务` grouped under `已启用` / `已暂停`) */}
          {view.kind === 'scheduled-list' ? (
            <div key="view-scheduled-list" className="hi0-hark-surface-card">
              <header className="hi0-m3-activity-header hi0-m3-activity-header--subview">
                <IconButton
                  size="md"
                  variant="secondary"
                  className="hi0-m3-activity-tonal-icon"
                  aria-label={t('activitySidebar.backAria')}
                  data-action="back-to-activity-home"
                  onClick={() => navigateView({ kind: 'home' })}
                >
                  <ArrowLeft size={17} strokeWidth={2} aria-hidden="true" />
                </IconButton>

                <h2 className="hi0-m3-activity-header__title">
                  {t('activitySidebar.scheduledTitle')}
                </h2>
              </header>

              <div className="hi0-m3-activity-body">
                {enabledSchedules.length > 0 ? (
                  <section className="hi0-m3-activity-section" data-section="scheduled-enabled">
                    <h3 className="hi0-m3-activity-section__label">
                      {t('activitySidebar.scheduledEnabled')}
                    </h3>
                    <div className="hi0-m3-activity-list">
                      {enabledSchedules.map((item, idx) => renderScheduledRow(item, idx))}
                    </div>
                  </section>
                ) : null}

                {pausedSchedules.length > 0 ? (
                  <section className="hi0-m3-activity-section" data-section="scheduled-paused">
                    <h3 className="hi0-m3-activity-section__label">
                      {t('activitySidebar.scheduledPaused')}
                    </h3>
                    <div className="hi0-m3-activity-list">
                      {pausedSchedules.map((item, idx) =>
                        renderScheduledRow(item, enabledSchedules.length + idx),
                      )}
                    </div>
                  </section>
                ) : null}

                {scheduledTasks.length === 0 ? (
                  <div className="hi0-m3-activity-empty">
                    {t('activitySidebar.scheduledEmpty')}
                  </div>
                ) : null}
              </div>
            </div>
          ) : view.kind === 'scheduled-edit' && activeScheduleItem ? (
            /* View 4: Floating Scheduled Task Edit Card (Gemini `频率` 6-cadence picker + Fixed Read-Only `自定义`) */
            (() => {
              const isFixedCustom = activeScheduleItem.cadence === 'custom';
              const base =
                editBaseline ?? deriveScheduleBaseline(activeScheduleItem, nowMs);
              const timeCadence: EditableTimeCadence =
                editCadence === 'custom' ? 'daily' : editCadence;
              const isScheduleDirty =
                !isFixedCustom &&
                (editCadence !== base.cadence ||
                  editTimeOfDay !== base.timeOfDay ||
                  editMinuteOfHour !== base.minuteOfHour ||
                  editDaysOfWeek.join(',') !== base.daysOfWeek.join(',') ||
                  editMonthlyDay !== base.monthlyDay ||
                  editYearlyMonth !== base.yearlyMonth ||
                  editYearlyDay !== base.yearlyDay ||
                  editRunDate !== base.runDate ||
                  editEndDate !== base.endDate);
              const isDirty =
                editTitle.trim() !== base.title ||
                editPrompt.trim() !== base.prompt ||
                isScheduleDirty;
              const canSave =
                isDirty && editTitle.trim().length > 0 && editPrompt.trim().length > 0;

              const formattedDaysSummary = formatWeekdayList(editDaysOfWeek);

              return (
                <div
                  key={`view-scheduled-edit-${activeScheduleItem.id}`}
                  className="hi0-hark-surface-card"
                >
                  <header className="hi0-m3-activity-header hi0-m3-activity-header--subview">
                    <IconButton
                      size="md"
                      variant="secondary"
                      className="hi0-m3-activity-tonal-icon"
                      aria-label={t('activitySidebar.backAria')}
                      data-action="back-to-scheduled-list"
                      onClick={() => navigateView({ kind: 'scheduled-list' })}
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
                            rows={5}
                            value={editPrompt}
                            onChange={(ev) => setEditPrompt(ev.target.value)}
                          />
                        </div>
                      </div>

                      <div className="hi0-m3-sched-edit__group">
                        <span className="hi0-m3-sched-edit__label">
                          {t('activitySidebar.editFrequencyLabel')}
                        </span>

                        {isFixedCustom ? (
                          <div
                            className="hi0-m3-sched-edit__freq-card"
                            data-cadence="custom"
                            data-fixed-custom="true"
                          >
                            <div className="hi0-m3-sched-edit__freq-row">
                              <span className="hi0-m3-sched-edit__freq-title">
                                {t('activitySidebar.editRepeatLabel')}
                              </span>
                              <span
                                className="hi0-m3-sched-edit__freq-static"
                                data-field="repeat-custom-static"
                              >
                                {t('activitySidebar.cadenceCustom')}
                              </span>
                            </div>
                            <div className="hi0-m3-sched-edit__freq-divider" aria-hidden="true" />
                            <p
                              className="hi0-m3-sched-edit__custom-rule"
                              data-field="custom-rule-static"
                            >
                              {activeScheduleItem.scheduleText.trim() ||
                                t('activitySidebar.upcomingSingleFallback')}
                            </p>
                          </div>
                        ) : (
                          <div className="hi0-m3-sched-edit__freq-stack">
                            <div
                              className="hi0-m3-sched-edit__freq-card"
                              data-cadence={timeCadence}
                            >
                              <div className="hi0-m3-sched-edit__freq-row">
                                <span className="hi0-m3-sched-edit__freq-title">
                                  {t('activitySidebar.editRepeatLabel')}
                                </span>
                                <div
                                  className="hi0-m3-sched-edit__inline-select"
                                  data-field="repeat"
                                >
                                  <Select
                                    label={t('activitySidebar.editRepeatLabel')}
                                    hideLabel
                                    size="sm"
                                    options={cadenceOptions}
                                    value={timeCadence}
                                    onValueChange={(nextValue) =>
                                      setEditCadence(nextValue as EditableTimeCadence)
                                    }
                                  />
                                </div>
                              </div>

                              {timeCadence === 'once' ? (
                                <>
                                  <div
                                    className="hi0-m3-sched-edit__freq-divider"
                                    aria-hidden="true"
                                  />
                                  <div className="hi0-m3-sched-edit__freq-row">
                                    <span className="hi0-m3-sched-edit__freq-title">
                                      {t('activitySidebar.editDateLabel')}
                                    </span>
                                    <DarkCalendarDatePicker
                                      fieldName="run-date"
                                      rowLabel={t('activitySidebar.editDateLabel')}
                                      value={editRunDate}
                                      nowMs={nowMs}
                                      onSelectDate={(iso) => {
                                        if (iso) setEditRunDate(iso);
                                      }}
                                    />
                                  </div>
                                </>
                              ) : null}

                              {timeCadence === 'hourly' ? (
                                <>
                                  <div
                                    className="hi0-m3-sched-edit__freq-divider"
                                    aria-hidden="true"
                                  />
                                  <div className="hi0-m3-sched-edit__freq-row">
                                    <span className="hi0-m3-sched-edit__freq-title">
                                      {t('activitySidebar.editHourlyMinuteLabel')}
                                    </span>
                                    <div
                                      className="hi0-m3-sched-edit__inline-select"
                                      data-field="minute"
                                    >
                                      <Select
                                        label={t('activitySidebar.editHourlyMinuteLabel')}
                                        hideLabel
                                        size="sm"
                                        options={hourlyMinuteOptions}
                                        value={String(editMinuteOfHour)}
                                        onValueChange={(val) =>
                                          setEditMinuteOfHour(Number(val))
                                        }
                                      />
                                    </div>
                                  </div>
                                </>
                              ) : null}

                              {timeCadence === 'weekly' ? (
                                <>
                                  <div
                                    className="hi0-m3-sched-edit__freq-divider"
                                    aria-hidden="true"
                                  />
                                  <div className="hi0-m3-sched-edit__freq-row">
                                    <span className="hi0-m3-sched-edit__freq-title">
                                      {t('activitySidebar.editDaysLabel')}
                                    </span>
                                    <DropdownMenu.Root>
                                      <DropdownMenu.Trigger asChild>
                                        <ChromeButton
                                          className="hi0-m3-sched-edit__inline-trigger"
                                          data-field="days-of-week"
                                          aria-label={`${t('activitySidebar.editDaysLabel')}: ${formattedDaysSummary}`}
                                        >
                                          <span className="hi0-m3-sched-edit__inline-trigger-text">
                                            {formattedDaysSummary}
                                          </span>
                                          <ChevronDown
                                            size={15}
                                            strokeWidth={1.9}
                                            aria-hidden="true"
                                          />
                                        </ChromeButton>
                                      </DropdownMenu.Trigger>
                                      <DropdownMenu.Portal>
                                        <DropdownMenu.Content
                                          className="hi0-m3-menu arc-ui"
                                          data-hi0-scope="dark-obsidian"
                                          data-hi0-theme="dark"
                                          align="end"
                                          sideOffset={6}
                                          collisionPadding={12}
                                        >
                                          {weekdayItems.map((wd) => {
                                            const checked = editDaysOfWeek.includes(wd.dow);
                                            const isLastSelected =
                                              checked && editDaysOfWeek.length === 1;
                                            return (
                                              <DropdownMenu.CheckboxItem
                                                key={wd.dow}
                                                className="hi0-m3-menu__item hi0-m3-menu__item--check"
                                                checked={checked}
                                                disabled={isLastSelected}
                                                data-weekday={wd.dow}
                                                onSelect={(ev) => ev.preventDefault()}
                                                onCheckedChange={(nextChecked) => {
                                                  setEditDaysOfWeek((prev) => {
                                                    if (nextChecked === true) {
                                                      return prev.includes(wd.dow)
                                                        ? prev
                                                        : [...prev, wd.dow].sort((a, b) => a - b);
                                                    }
                                                    if (prev.length <= 1) return prev;
                                                    return prev.filter((d) => d !== wd.dow);
                                                  });
                                                }}
                                              >
                                                <span
                                                  className="hi0-m3-menu__check-slot"
                                                  aria-hidden="true"
                                                >
                                                  <DropdownMenu.ItemIndicator>
                                                    <Check size={14} strokeWidth={2.2} />
                                                  </DropdownMenu.ItemIndicator>
                                                </span>
                                                <span>{wd.label}</span>
                                              </DropdownMenu.CheckboxItem>
                                            );
                                          })}
                                        </DropdownMenu.Content>
                                      </DropdownMenu.Portal>
                                    </DropdownMenu.Root>
                                  </div>
                                </>
                              ) : null}

                              {timeCadence === 'monthly' ? (
                                <>
                                  <div
                                    className="hi0-m3-sched-edit__freq-divider"
                                    aria-hidden="true"
                                  />
                                  <div className="hi0-m3-sched-edit__freq-row">
                                    <span className="hi0-m3-sched-edit__freq-title">
                                      {t('activitySidebar.editDayOfMonthLabel')}
                                    </span>
                                    <div
                                      className="hi0-m3-sched-edit__inline-select"
                                      data-field="day-of-month"
                                    >
                                      <Select
                                        label={t('activitySidebar.editDayOfMonthLabel')}
                                        hideLabel
                                        size="sm"
                                        options={monthlyDayOptions}
                                        value={String(editMonthlyDay)}
                                        onValueChange={(val) =>
                                          setEditMonthlyDay(Number(val))
                                        }
                                      />
                                    </div>
                                  </div>
                                </>
                              ) : null}

                              {timeCadence === 'yearly' ? (
                                <>
                                  <div
                                    className="hi0-m3-sched-edit__freq-divider"
                                    aria-hidden="true"
                                  />
                                  <div className="hi0-m3-sched-edit__freq-row">
                                    <span className="hi0-m3-sched-edit__freq-title">
                                      {t('activitySidebar.editMonthLabel')}
                                    </span>
                                    <div
                                      className="hi0-m3-sched-edit__inline-select"
                                      data-field="month-of-year"
                                    >
                                      <Select
                                        label={t('activitySidebar.editMonthLabel')}
                                        hideLabel
                                        size="sm"
                                        options={yearlyMonthOptions}
                                        value={String(editYearlyMonth)}
                                        onValueChange={(val) => {
                                          const nextMonth = Number(val);
                                          setEditYearlyMonth(nextMonth);
                                          setEditYearlyDay((prevDay) =>
                                            Math.min(prevDay, maxDaysForYearlyMonth(nextMonth)),
                                          );
                                        }}
                                      />
                                    </div>
                                  </div>
                                  <div
                                    className="hi0-m3-sched-edit__freq-divider"
                                    aria-hidden="true"
                                  />
                                  <div className="hi0-m3-sched-edit__freq-row">
                                    <span className="hi0-m3-sched-edit__freq-title">
                                      {t('activitySidebar.editDayOfMonthLabel')}
                                    </span>
                                    <div
                                      className="hi0-m3-sched-edit__inline-select"
                                      data-field="yearly-day"
                                    >
                                      <Select
                                        label={t('activitySidebar.editDayOfMonthLabel')}
                                        hideLabel
                                        size="sm"
                                        options={yearlyDayOptions}
                                        value={String(editYearlyDay)}
                                        onValueChange={(val) =>
                                          setEditYearlyDay(Number(val))
                                        }
                                      />
                                    </div>
                                  </div>
                                </>
                              ) : null}

                              {timeCadence !== 'hourly' ? (
                                <>
                                  <div
                                    className="hi0-m3-sched-edit__freq-divider"
                                    aria-hidden="true"
                                  />
                                  <div className="hi0-m3-sched-edit__freq-row">
                                    <span className="hi0-m3-sched-edit__freq-title">
                                      {t('activitySidebar.editTimeLabel')}
                                    </span>
                                    <div
                                      className="hi0-m3-sched-edit__inline-select"
                                      data-field="time"
                                    >
                                      <Select
                                        label={t('activitySidebar.editTimeLabel')}
                                        hideLabel
                                        size="sm"
                                        options={timeSlotOptions}
                                        value={editTimeOfDay}
                                        onValueChange={setEditTimeOfDay}
                                      />
                                    </div>
                                  </div>
                                </>
                              ) : null}
                            </div>

                            {timeCadence !== 'once' ? (
                              <div
                                className="hi0-m3-sched-edit__end-card"
                                data-section="end-date-card"
                              >
                                <div className="hi0-m3-sched-edit__freq-row">
                                  <span className="hi0-m3-sched-edit__freq-title">
                                    {t('activitySidebar.editEndDateLabel')}
                                  </span>
                                  <DarkCalendarDatePicker
                                    fieldName="end-date"
                                    rowLabel={t('activitySidebar.editEndDateLabel')}
                                    value={editEndDate}
                                    allowNever
                                    neverLabel={t('activitySidebar.endDateNever')}
                                    nowMs={nowMs}
                                    onSelectDate={setEditEndDate}
                                  />
                                </div>
                              </div>
                            ) : null}
                          </div>
                        )}
                      </div>
                    </div>

                    <footer className="hi0-m3-sched-edit__footer">
                      <Button
                        size="md"
                        variant="ghost"
                        data-action="cancel-scheduled-edit"
                        onClick={() => navigateView({ kind: 'scheduled-list' })}
                      >
                        {t('activitySidebar.cancelEdit')}
                      </Button>
                      <Button
                        size="md"
                        variant="primary"
                        disabled={!canSave}
                        data-action="save-scheduled-edit"
                        onClick={() => {
                          if (isFixedCustom) {
                            upsertActivityScheduledTask({
                              id: activeScheduleItem.id,
                              title: editTitle.trim(),
                              prompt: editPrompt.trim(),
                              cadence: 'custom',
                              scheduleText: activeScheduleItem.scheduleText,
                              enabled: activeScheduleItem.enabled,
                            });
                          } else {
                            const nextScheduleText = formatStructuredScheduleText({
                              cadence: timeCadence,
                              timeOfDay: editTimeOfDay,
                              minuteOfHour: editMinuteOfHour,
                              daysOfWeek: editDaysOfWeek,
                              monthlyDay: editMonthlyDay,
                              yearlyMonth: editYearlyMonth,
                              yearlyDay: editYearlyDay,
                              runDate: editRunDate,
                              endDate: editEndDate,
                            });
                            upsertActivityScheduledTask({
                              id: activeScheduleItem.id,
                              title: editTitle.trim(),
                              prompt: editPrompt.trim(),
                              cadence: timeCadence,
                              scheduleText: nextScheduleText,
                              timeOfDay: editTimeOfDay,
                              minuteOfHour: editMinuteOfHour,
                              daysOfWeek: editDaysOfWeek,
                              dayOfMonth:
                                timeCadence === 'yearly' ? editYearlyDay : editMonthlyDay,
                              monthOfYear: editYearlyMonth,
                              runDate: editRunDate,
                              endDate: editEndDate,
                              enabled: activeScheduleItem.enabled,
                            });
                          }
                          navigateView({ kind: 'scheduled-list' });
                        }}
                      >
                        {t('activitySidebar.saveEdit')}
                      </Button>
                    </footer>
                  </div>
                </div>
              );
            })()
          ) : (
            /* View 1: Transparent Hark Floating Card Stream (Individual Smoked-Dark Cards Over Wallpaper) */
            (() => {
              let streamIdx = 0;
              const needsYouIdx = needsYou ? streamIdx++ : 0;
              const upcomingIdx = scheduledTasks.length > 0 ? streamIdx++ : 0;
              const runningStartIdx = streamIdx;
              const earlierStartIdx = runningStartIdx + runningCards.length;

              return (
                <div key="view-home" className="hi0-hark-card-stream">
                  {needsYou ? (
                    <div
                      className="hi0-hark-surface-card hi0-hark-surface-card--padded"
                      style={{ '--hi0-card-idx': needsYouIdx } as React.CSSProperties}
                    >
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
                    </div>
                  ) : null}

                  {/* Floating Card: `即将开始` (`Upcoming` scheduled tasks summary) */}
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
                      <ChromeButton
                        className="hi0-m3-task-card hi0-m3-task-card--upcoming"
                        data-section="upcoming"
                        data-action="open-scheduled-list"
                        style={{ '--hi0-card-idx': upcomingIdx } as React.CSSProperties}
                        onClick={() => navigateView({ kind: 'scheduled-list' })}
                      >
                        <span className="hi0-m3-task-card__icon" aria-hidden="true">
                          <Clock size={19} strokeWidth={1.85} />
                        </span>
                        <span className="hi0-m3-task-card__copy">
                          <span className="hi0-m3-task-card__eyebrow">
                            {t('activitySidebar.sectionUpcoming')}
                          </span>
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
                    );
                  })() : null}

                  {/* Floating Smoked-Dark Task Cards (Running + Earlier) */}
                  {runningCards.map((card, idx) =>
                    renderTaskCardRow(card, runningStartIdx + idx),
                  )}
                  {earlierCards.map((card, idx) =>
                    renderTaskCardRow(card, earlierStartIdx + idx),
                  )}

                  {cards.length === 0 && scheduledTasks.length === 0 ? (
                    <div
                      className="hi0-hark-surface-card hi0-m3-activity-empty"
                      style={{ '--hi0-card-idx': 0 } as React.CSSProperties}
                    >
                      {t('activitySidebar.emptyTitle')}
                    </div>
                  ) : null}
                </div>
              );
            })()
          )}
        </aside>
      ) : null}
    </InertLayer>
  );
});
