import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowUpRight,
  Calendar,
  CalendarClock,
  ChevronRight,
  Clock,
  Lock,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import {
  Button,
  DisclosureButton,
  IconButton,
  Input,
  OverlayDialog,
  Select,
  Textarea,
  ToggleButton,
  type SelectOption,
} from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { formatUserError } from '../lib/error-format';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { TimezoneCombobox } from './TimezoneCombobox';
import {
  WEEKDAY_ORDER,
  buildCronFromVisual,
  computeNextCronRuns,
  formatRecurrenceSummary,
  formatRunPreviewDateTime,
  formatScheduleRuleChip,
  getDefaultTimezone,
  getShortTimezoneLabel,
  isValidCronExpression,
  isValidTimezone,
  parseCronToVisual,
  type RecurrenceFrequency,
  type VisualRecurrenceState,
} from './schedule-recurrence';
import type {
  ManagedQueuedTask,
  ManagedScheduleMisfirePolicy,
  ManagedTaskPriority,
  ManagedTaskSchedule,
  ManagedTaskScheduleType,
} from '../managed-agent/types';

interface ManagedQueueScheduleViewProps {
  queuedTasks: readonly ManagedQueuedTask[];
  schedules: readonly ManagedTaskSchedule[];
  blockedByHumanLock: boolean;
  lastError: string | null;
  onRefresh: () => Promise<unknown>;
  onEnqueueTask: (input: {
    title?: string;
    prompt: string;
    priority?: ManagedTaskPriority;
    scheduledFor?: number | null;
  }) => Promise<ManagedQueuedTask | null>;
  onUpdateQueuedTask: (
    taskId: string,
    patch: {
      title?: string;
      prompt?: string;
      priority?: ManagedTaskPriority;
      status?: 'queued' | 'paused' | 'cancelled';
      scheduledFor?: number | null;
    },
  ) => Promise<ManagedQueuedTask | null>;
  onDeleteQueuedTask: (taskId: string) => Promise<boolean>;
  onCreateSchedule: (input: {
    title?: string;
    prompt: string;
    priority?: ManagedTaskPriority;
    scheduleType: ManagedTaskScheduleType;
    scheduledFor?: number | null;
    cronExpression?: string | null;
    timezone?: string;
    misfirePolicy?: ManagedScheduleMisfirePolicy;
  }) => Promise<ManagedTaskSchedule | null>;
  onUpdateSchedule: (
    scheduleId: string,
    patch: {
      title?: string;
      prompt?: string;
      priority?: ManagedTaskPriority;
      scheduleType?: ManagedTaskScheduleType;
      scheduledFor?: number | null;
      cronExpression?: string | null;
      timezone?: string;
      misfirePolicy?: ManagedScheduleMisfirePolicy;
      status?: 'active' | 'paused' | 'cancelled';
    },
  ) => Promise<ManagedTaskSchedule | null>;
  onDeleteSchedule: (scheduleId: string) => Promise<boolean>;
  onOpenSession?: (sessionId: string) => void;
}

const PRIORITIES: readonly ManagedTaskPriority[] = ['URGENT', 'HIGH', 'MEDIUM', 'LOW'];

const FREQUENCIES: readonly { value: RecurrenceFrequency; labelKey: MessageKey }[] = [
  { value: 'hourly', labelKey: 'activity.queue.scheduleForm.freqHourly' },
  { value: 'daily', labelKey: 'activity.queue.scheduleForm.freqDaily' },
  { value: 'weekly', labelKey: 'activity.queue.scheduleForm.freqWeekly' },
  { value: 'monthly', labelKey: 'activity.queue.scheduleForm.freqMonthly' },
];

const DEFAULT_VISUAL_RECURRENCE: VisualRecurrenceState = {
  frequency: 'weekly',
  minute: 0,
  time: '08:00',
  weekdays: [1, 2, 3, 4, 5],
  dayOfMonth: 1,
};

const DEFAULT_CRON = buildCronFromVisual(DEFAULT_VISUAL_RECURRENCE);

function toDatetimeLocalValue(ms: number | null | undefined, timezone?: string): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const tz = timezone?.trim();
  if (tz && isValidTimezone(tz)) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(new Date(ms));
      const byType = new Map(parts.map((p) => [p.type, p.value]));
      const y = byType.get('year');
      const m = byType.get('month');
      const d = byType.get('day');
      const h = byType.get('hour');
      const min = byType.get('minute');
      if (y && m && d && h && min) {
        return `${y}-${m}-${d}T${h}:${min}`;
      }
    } catch {
      // Fall back to browser local timezone below
    }
  }
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseDatetimeLocalValue(raw: string, timezone?: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const tz = timezone?.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (tz && match) {
    if (!isValidTimezone(tz)) return null;
    try {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const hour = Number(match[4]);
      const minute = Number(match[5]);
      const second = match[6] ? Number(match[6]) : 0;
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
      const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
      let guess = desiredAsUtc;
      for (let i = 0; i < 2; i += 1) {
        const parts = fmt.formatToParts(new Date(guess));
        const byType = new Map(parts.map((p) => [p.type, Number(p.value)]));
        const zonedAsUtc = Date.UTC(
          byType.get('year') ?? year,
          (byType.get('month') ?? month) - 1,
          byType.get('day') ?? day,
          byType.get('hour') ?? hour,
          byType.get('minute') ?? minute,
          byType.get('second') ?? second,
        );
        guess += desiredAsUtc - zonedAsUtc;
      }
      return Number.isFinite(guess) ? guess : null;
    } catch {
      return null;
    }
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatDateTime(
  ms: number | null | undefined,
  formatDate: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string,
): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  return formatDate(ms, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ManagedQueueScheduleView({
  queuedTasks,
  schedules,
  blockedByHumanLock,
  lastError,
  onRefresh,
  onEnqueueTask,
  onUpdateQueuedTask,
  onDeleteQueuedTask,
  onCreateSchedule,
  onUpdateSchedule,
  onDeleteSchedule,
  onOpenSession,
}: ManagedQueueScheduleViewProps) {
  const { locale, t, tp, formatDate } = useI18n();
  const drawerTitleId = useId();
  const advancedPanelId = useId();
  const drawerContentRef = useRef<HTMLDivElement | null>(null);

  const [activeTab, setActiveTab] = useState<'queue' | 'schedules'>('queue');
  const [refreshing, setRefreshing] = useState(false);
  const [queueFormError, setQueueFormError] = useState<string | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});

  // Queue form state
  const [queueTitle, setQueueTitle] = useState('');
  const [queuePrompt, setQueuePrompt] = useState('');
  const [queuePriority, setQueuePriority] = useState<ManagedTaskPriority>('MEDIUM');
  const [queueRunAt, setQueueRunAt] = useState('');

  // Schedule drawer state
  const [scheduleDrawerOpen, setScheduleDrawerOpen] = useState(false);
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [schedTitle, setSchedTitle] = useState('');
  const [schedPrompt, setSchedPrompt] = useState('');
  const [schedPriority, setSchedPriority] = useState<ManagedTaskPriority>('MEDIUM');
  const [schedType, setSchedType] = useState<ManagedTaskScheduleType>('cron');
  const [schedRunAt, setSchedRunAt] = useState('');
  const [schedCron, setSchedCron] = useState(DEFAULT_CRON);
  const [visualState, setVisualState] = useState<VisualRecurrenceState>(DEFAULT_VISUAL_RECURRENCE);
  const [isCustomCron, setIsCustomCron] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [schedTimezone, setSchedTimezone] = useState(() => getDefaultTimezone());
  const [timezoneTouched, setTimezoneTouched] = useState(false);
  const [schedMisfire, setSchedMisfire] = useState<ManagedScheduleMisfirePolicy>('coalesce');

  const priorityOptions = useMemo<SelectOption[]>(
    () => PRIORITIES.map((p) => ({ value: p, label: t(`activity.queue.priority.${p}`) })),
    [t],
  );

  const scheduleTypeOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'cron', label: t('activity.queue.scheduleForm.typeCron') },
      { value: 'once', label: t('activity.queue.scheduleForm.typeOnce') },
    ],
    [t],
  );

  const misfirePolicyOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'coalesce', label: t('activity.queue.scheduleForm.misfireCoalesce') },
      { value: 'skip', label: t('activity.queue.scheduleForm.misfireSkip') },
    ],
    [t],
  );

  const hourlyMinuteOptions = useMemo<SelectOption[]>(() => {
    const standard = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
    const set = new Set<number>(standard);
    if (visualState.minute >= 0 && visualState.minute <= 59) {
      set.add(visualState.minute);
    }
    return Array.from(set)
      .sort((a, b) => a - b)
      .map((m) => ({ value: String(m), label: `:${String(m).padStart(2, '0')}` }));
  }, [visualState.minute]);

  const dayOfMonthOptions = useMemo<SelectOption[]>(
    () =>
      Array.from({ length: 31 }, (_, i) => {
        const day = i + 1;
        return { value: String(day), label: String(day) };
      }),
    [],
  );

  const activeQueueCount = useMemo(
    () =>
      queuedTasks.filter(
        (item) =>
          item.status === 'queued' || item.status === 'paused' || item.status === 'running',
      ).length,
    [queuedTasks],
  );

  const activeScheduleCount = useMemo(
    () => schedules.filter((item) => item.status === 'active' || item.status === 'paused').length,
    [schedules],
  );

  const formattedLastError = useMemo(() => {
    if (!lastError) return null;
    return formatUserError(lastError, {
      locale,
      fallbackMessage: t('activity.queue.errorFallback'),
    });
  }, [lastError, locale, t]);

  const timezoneValid = useMemo(() => isValidTimezone(schedTimezone), [schedTimezone]);
  const timezoneInlineError =
    timezoneTouched && !timezoneValid ? t('activity.queue.validationTimezone') : null;

  const cronValid = useMemo(() => isValidCronExpression(schedCron), [schedCron]);

  const upcomingRuns = useMemo(() => {
    if (!scheduleDrawerOpen || schedType !== 'cron') return [];
    if (!cronValid || !timezoneValid) return [];
    return computeNextCronRuns(schedCron, schedTimezone, 3);
  }, [scheduleDrawerOpen, schedType, cronValid, timezoneValid, schedCron, schedTimezone]);

  const previewSummary = useMemo(() => {
    const base = formatRecurrenceSummary(schedCron, locale, t);
    const tzShort = timezoneValid ? getShortTimezoneLabel(schedTimezone) : '';
    return tzShort ? `${base} (${tzShort})` : base;
  }, [schedCron, locale, t, timezoneValid, schedTimezone]);

  const runWithBusy = async (id: string, fn: () => Promise<unknown>) => {
    setBusyIds((prev) => ({ ...prev, [id]: true }));
    try {
      await fn();
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleEnqueueSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    setQueueFormError(null);
    const prompt = queuePrompt.trim();
    if (!prompt) {
      setQueueFormError(t('activity.queue.validationPrompt'));
      return;
    }
    const scheduledFor = queueRunAt.trim() ? parseDatetimeLocalValue(queueRunAt) : null;
    if (queueRunAt.trim() && scheduledFor === null) {
      setQueueFormError(t('activity.queue.validationRunAt'));
      return;
    }
    setSubmitting(true);
    try {
      const created = await onEnqueueTask({
        title: queueTitle.trim() || undefined,
        prompt,
        priority: queuePriority,
        scheduledFor,
      });
      if (created) {
        setQueueTitle('');
        setQueuePrompt('');
        setQueuePriority('MEDIUM');
        setQueueRunAt('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const resetScheduleForm = () => {
    setEditingScheduleId(null);
    setSchedTitle('');
    setSchedPrompt('');
    setSchedPriority('MEDIUM');
    setSchedType('cron');
    setSchedRunAt('');
    setVisualState(DEFAULT_VISUAL_RECURRENCE);
    setSchedCron(DEFAULT_CRON);
    setIsCustomCron(false);
    setAdvancedOpen(false);
    setSchedTimezone(getDefaultTimezone());
    setTimezoneTouched(false);
    setSchedMisfire('coalesce');
    setDrawerError(null);
  };

  const closeScheduleDrawer = () => {
    setScheduleDrawerOpen(false);
    resetScheduleForm();
  };

  const openNewScheduleDrawer = () => {
    resetScheduleForm();
    setActiveTab('schedules');
    setScheduleDrawerOpen(true);
  };

  const startEditSchedule = (sched: ManagedTaskSchedule) => {
    const tz = sched.timezone || getDefaultTimezone();
    const expr = sched.cronExpression || DEFAULT_CRON;
    const parsedVisual = parseCronToVisual(expr);
    setEditingScheduleId(sched.id);
    setSchedTitle(sched.title);
    setSchedPrompt(sched.prompt);
    setSchedPriority(sched.priority);
    setSchedType(sched.scheduleType);
    setSchedRunAt(toDatetimeLocalValue(sched.scheduledFor, tz));
    setSchedCron(expr);
    if (parsedVisual) {
      setVisualState(parsedVisual);
      setIsCustomCron(false);
      setAdvancedOpen(false);
    } else {
      setVisualState(DEFAULT_VISUAL_RECURRENCE);
      setIsCustomCron(true);
      setAdvancedOpen(true);
    }
    setSchedTimezone(tz);
    setTimezoneTouched(false);
    setSchedMisfire(sched.misfirePolicy);
    setDrawerError(null);
    setScheduleDrawerOpen(true);
  };

  const updateVisualRecurrence = (next: VisualRecurrenceState) => {
    setVisualState(next);
    setIsCustomCron(false);
    setSchedCron(buildCronFromVisual(next));
  };

  const handleToggleWeekday = (day: number) => {
    const exists = visualState.weekdays.includes(day);
    let nextDays: number[];
    if (exists) {
      if (visualState.weekdays.length <= 1) return;
      nextDays = visualState.weekdays.filter((d) => d !== day);
    } else {
      nextDays = [...visualState.weekdays, day].sort((a, b) => a - b);
    }
    updateVisualRecurrence({
      ...visualState,
      frequency: 'weekly',
      weekdays: nextDays,
    });
  };

  const handleAdvancedCronChange = (raw: string) => {
    setSchedCron(raw);
    const parsed = parseCronToVisual(raw);
    if (parsed) {
      setVisualState(parsed);
      setIsCustomCron(false);
    } else {
      setIsCustomCron(true);
    }
  };

  const handleScheduleSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    setDrawerError(null);
    setTimezoneTouched(true);

    const prompt = schedPrompt.trim();
    if (!prompt) {
      setDrawerError(t('activity.queue.validationPrompt'));
      return;
    }

    const tz = schedTimezone.trim();
    if (!isValidTimezone(tz)) {
      setDrawerError(t('activity.queue.validationTimezone'));
      return;
    }

    if (schedType === 'once') {
      const scheduledFor = parseDatetimeLocalValue(schedRunAt, tz);
      if (scheduledFor === null) {
        setDrawerError(t('activity.queue.validationRunAt'));
        return;
      }
      setSubmitting(true);
      try {
        const res = editingScheduleId
          ? await onUpdateSchedule(editingScheduleId, {
              title: schedTitle.trim() || undefined,
              prompt,
              priority: schedPriority,
              scheduleType: 'once',
              scheduledFor,
              cronExpression: null,
              timezone: tz,
              misfirePolicy: schedMisfire,
            })
          : await onCreateSchedule({
              title: schedTitle.trim() || undefined,
              prompt,
              priority: schedPriority,
              scheduleType: 'once',
              scheduledFor,
              timezone: tz,
              misfirePolicy: schedMisfire,
            });
        if (res) {
          closeScheduleDrawer();
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const cronExpr = schedCron.trim();
    if (!cronExpr || !isValidCronExpression(cronExpr)) {
      setDrawerError(t('activity.queue.validationCron'));
      return;
    }

    setSubmitting(true);
    try {
      const res = editingScheduleId
        ? await onUpdateSchedule(editingScheduleId, {
            title: schedTitle.trim() || undefined,
            prompt,
            priority: schedPriority,
            scheduleType: 'cron',
            scheduledFor: null,
            cronExpression: cronExpr,
            timezone: tz,
            misfirePolicy: schedMisfire,
          })
        : await onCreateSchedule({
            title: schedTitle.trim() || undefined,
            prompt,
            priority: schedPriority,
            scheduleType: 'cron',
            cronExpression: cronExpr,
            timezone: tz,
            misfirePolicy: schedMisfire,
          });
      if (res) {
        closeScheduleDrawer();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="hi0-qs-view">
      <header className="hi0-qs-header">
        <div className="hi0-qs-header__titles">
          <h1 className="hi0-qs-header__title">{t('activity.queue.title')}</h1>
          <p className="hi0-qs-header__sub">{t('activity.queue.subtitle')}</p>
        </div>
        <div className="hi0-qs-header__actions">
          <div className="hi0-qs-tabs" role="tablist" aria-label={t('activity.queue.title')}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              role="tab"
              aria-selected={activeTab === 'queue'}
              className="hi0-qs-tab"
              data-active={activeTab === 'queue' ? 'true' : 'false'}
              onClick={() => {
                setActiveTab('queue');
                setQueueFormError(null);
              }}
            >
              <Clock size={13.5} aria-hidden="true" />
              <span>{t('activity.queue.tabQueue')}</span>
              {activeQueueCount > 0 ? (
                <span className="hi0-qs-tab__badge tabular-nums">{activeQueueCount}</span>
              ) : null}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              role="tab"
              aria-selected={activeTab === 'schedules'}
              className="hi0-qs-tab"
              data-active={activeTab === 'schedules' ? 'true' : 'false'}
              onClick={() => {
                setActiveTab('schedules');
                setQueueFormError(null);
              }}
            >
              <CalendarClock size={13.5} aria-hidden="true" />
              <span>{t('activity.queue.tabSchedules')}</span>
              {activeScheduleCount > 0 ? (
                <span className="hi0-qs-tab__badge tabular-nums">{activeScheduleCount}</span>
              ) : null}
            </Button>
          </div>

          <IconButton
            type="button"
            variant="ghost"
            size="sm"
            className="hi0-qs-icon-btn"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            aria-label={t('activity.queue.refresh')}
            title={t('activity.queue.refresh')}
          >
            <RefreshCw
              size={14}
              className={refreshing ? 'hi0-qs-spin' : undefined}
              aria-hidden="true"
            />
          </IconButton>

          <Button
            type="button"
            variant="primary"
            size="sm"
            className="hi0-qs-btn hi0-qs-btn--primary"
            data-testid="new-schedule-btn"
            onClick={openNewScheduleDrawer}
          >
            <Plus size={14} aria-hidden="true" />
            <span>{t('activity.queue.newScheduleAction')}</span>
          </Button>
        </div>
      </header>

      {blockedByHumanLock ? (
        <div className="hi0-qs-banner hi0-qs-banner--lock" role="status">
          <Lock size={14} aria-hidden="true" />
          <span>{t('activity.queue.humanLockBanner')}</span>
        </div>
      ) : null}

      {queueFormError ? (
        <div className="hi0-qs-banner hi0-qs-banner--error" role="alert">
          <XCircle size={14} className="hi0-qs-banner__icon" aria-hidden="true" />
          <div className="hi0-qs-banner__content">
            <span>{queueFormError}</span>
          </div>
        </div>
      ) : formattedLastError ? (
        <div
          className="hi0-qs-banner hi0-qs-banner--error"
          role="alert"
          data-testid="queue-error-banner"
        >
          <XCircle size={14} className="hi0-qs-banner__icon" aria-hidden="true" />
          <div className="hi0-qs-banner__content">
            <span>{formattedLastError.message}</span>
            <TechnicalDetailsDisclosure compact details={formattedLastError.technicalDetail} />
          </div>
        </div>
      ) : null}

      {activeTab === 'queue' ? (
        <div className="hi0-qs-body">
          <form className="hi0-qs-form" onSubmit={(ev) => void handleEnqueueSubmit(ev)}>
            <div className="hi0-qs-form__head">
              <span className="hi0-qs-form__title">{t('activity.queue.form.addTitle')}</span>
            </div>

            <div className="hi0-qs-form__grid">
              <div className="hi0-qs-field hi0-qs-field--wide">
                <Textarea
                  label={t('activity.queue.form.promptLabel')}
                  className="hi0-qs-textarea"
                  rows={2}
                  value={queuePrompt}
                  onChange={(ev) => setQueuePrompt(ev.target.value)}
                  placeholder={t('activity.queue.form.promptPlaceholder')}
                  required
                />
              </div>

              <div className="hi0-qs-field">
                <Input
                  label={t('activity.queue.form.titleLabel')}
                  type="text"
                  className="hi0-qs-input"
                  value={queueTitle}
                  onChange={(ev) => setQueueTitle(ev.target.value)}
                  placeholder={t('activity.queue.form.titlePlaceholder')}
                />
              </div>

              <div className="hi0-qs-field">
                <Select
                  label={t('activity.queue.form.priorityLabel')}
                  className="hi0-qs-select"
                  size="sm"
                  value={queuePriority}
                  options={priorityOptions}
                  onValueChange={(val) => setQueuePriority(val as ManagedTaskPriority)}
                />
              </div>

              <div className="hi0-qs-field">
                <Input
                  label={t('activity.queue.form.runAfterLabel')}
                  type="datetime-local"
                  className="hi0-qs-input"
                  value={queueRunAt}
                  onChange={(ev) => setQueueRunAt(ev.target.value)}
                />
              </div>
            </div>

            <div className="hi0-qs-form__footer">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                className="hi0-qs-btn hi0-qs-btn--primary"
                disabled={submitting}
              >
                <Plus size={14} aria-hidden="true" />
                <span>
                  {submitting
                    ? t('activity.queue.form.submitting')
                    : t('activity.queue.form.enqueueAction')}
                </span>
              </Button>
            </div>
          </form>

          {queuedTasks.length === 0 ? (
            <div className="hi0-qs-empty">
              <p className="hi0-qs-empty__title">{t('activity.queue.empty')}</p>
              <p className="hi0-qs-empty__hint">{t('activity.queue.emptyHint')}</p>
            </div>
          ) : (
            <div className="hi0-qs-list">
              {queuedTasks.map((task) => {
                const isBusy = Boolean(busyIds[task.id]);
                const canReprioritize = task.status === 'queued' || task.status === 'paused';
                const canCancel = task.status === 'queued' || task.status === 'paused';
                const canDelete = task.status !== 'running';
                const formattedTaskError = task.error
                  ? formatUserError(task.error, {
                      locale,
                      fallbackMessage: t('activity.queue.taskErrorFallback'),
                    })
                  : null;

                return (
                  <article
                    key={task.id}
                    className="hi0-qs-card"
                    data-status={task.status}
                    data-priority={task.priority}
                  >
                    <div className="hi0-qs-card__top">
                      <div className="hi0-qs-card__badges">
                        {canReprioritize ? (
                          <Select
                            label={t('activity.queue.reprioritizeAria')}
                            hideLabel
                            size="sm"
                            className="hi0-qs-priority-select"
                            data-priority={task.priority}
                            value={task.priority}
                            disabled={isBusy}
                            options={priorityOptions}
                            onValueChange={(val) => {
                              const nextPriority = val as ManagedTaskPriority;
                              void runWithBusy(task.id, () =>
                                onUpdateQueuedTask(task.id, { priority: nextPriority }),
                              );
                            }}
                          />
                        ) : (
                          <span className="hi0-qs-pill" data-priority={task.priority}>
                            {t(`activity.queue.priority.${task.priority}`)}
                          </span>
                        )}

                        <span className="hi0-qs-status" data-status={task.status}>
                          {t(`activity.queue.status.${task.status}`)}
                        </span>
                      </div>

                      <div className="hi0-qs-card__actions">
                        {task.status === 'queued' ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="hi0-qs-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void runWithBusy(task.id, () =>
                                onUpdateQueuedTask(task.id, { status: 'paused' }),
                              )
                            }
                          >
                            <Pause size={12.5} aria-hidden="true" />
                            <span>{t('activity.queue.pause')}</span>
                          </Button>
                        ) : null}

                        {task.status === 'paused' ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="hi0-qs-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void runWithBusy(task.id, () =>
                                onUpdateQueuedTask(task.id, { status: 'queued' }),
                              )
                            }
                          >
                            <Play size={12.5} aria-hidden="true" />
                            <span>{t('activity.queue.resume')}</span>
                          </Button>
                        ) : null}

                        {canCancel ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="hi0-qs-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void runWithBusy(task.id, () =>
                                onUpdateQueuedTask(task.id, { status: 'cancelled' }),
                              )
                            }
                          >
                            <XCircle size={12.5} aria-hidden="true" />
                            <span>{t('activity.queue.cancel')}</span>
                          </Button>
                        ) : null}

                        {task.sessionId && onOpenSession ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="hi0-qs-btn"
                            onClick={() => onOpenSession(task.sessionId!)}
                          >
                            <span>{t('activity.queue.openSession')}</span>
                            <ArrowUpRight size={12.5} aria-hidden="true" />
                          </Button>
                        ) : null}

                        {canDelete ? (
                          <IconButton
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="hi0-qs-icon-btn hi0-qs-icon-btn--danger"
                            disabled={isBusy}
                            aria-label={t('activity.queue.delete')}
                            title={t('activity.queue.delete')}
                            onClick={() =>
                              void runWithBusy(task.id, () => onDeleteQueuedTask(task.id))
                            }
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </IconButton>
                        ) : null}
                      </div>
                    </div>

                    <h2 className="hi0-qs-card__title">{task.title}</h2>
                    {task.prompt !== task.title ? (
                      <p className="hi0-qs-card__prompt">{task.prompt}</p>
                    ) : null}

                    {formattedTaskError ? (
                      <div className="hi0-qs-card__error-box" role="alert">
                        <span className="hi0-qs-card__error">{formattedTaskError.message}</span>
                        <TechnicalDetailsDisclosure
                          compact
                          details={formattedTaskError.technicalDetail}
                        />
                      </div>
                    ) : null}

                    <div className="hi0-qs-card__meta">
                      <span>
                        {t('activity.queue.queuedAt', {
                          time: formatDateTime(task.queuedAt, formatDate),
                        })}
                      </span>
                      {task.scheduledFor ? (
                        <span>
                          {t('activity.queue.scheduledFor', {
                            time: formatDateTime(task.scheduledFor, formatDate),
                          })}
                        </span>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="hi0-qs-body">
          {schedules.length === 0 ? (
            <div className="hi0-qs-empty">
              <p className="hi0-qs-empty__title">{t('activity.queue.schedulesEmpty')}</p>
              <p className="hi0-qs-empty__hint">{t('activity.queue.schedulesEmptyHint')}</p>
            </div>
          ) : (
            <div className="hi0-qs-list">
              {schedules.map((sched) => {
                const isBusy = Boolean(busyIds[sched.id]);
                const canPause = sched.status === 'active';
                const canResume = sched.status === 'paused';
                const canCancel = sched.status === 'active' || sched.status === 'paused';
                const ruleSummary = formatScheduleRuleChip(
                  sched.scheduleType,
                  sched.cronExpression,
                  sched.timezone,
                  locale,
                  t,
                );

                return (
                  <article
                    key={sched.id}
                    className="hi0-qs-card"
                    data-status={sched.status}
                    data-priority={sched.priority}
                  >
                    <div className="hi0-qs-card__top">
                      <div className="hi0-qs-card__badges">
                        <span className="hi0-qs-pill" data-priority={sched.priority}>
                          {t(`activity.queue.priority.${sched.priority}`)}
                        </span>
                        <span className="hi0-qs-status" data-status={sched.status}>
                          {t(`activity.queue.scheduleStatus.${sched.status}`)}
                        </span>
                        <span className="hi0-qs-rule-chip">
                          <Calendar size={12} aria-hidden="true" />
                          <span>{ruleSummary}</span>
                        </span>
                      </div>

                      <div className="hi0-qs-card__actions">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="hi0-qs-btn"
                          disabled={isBusy}
                          onClick={() => startEditSchedule(sched)}
                        >
                          <Pencil size={12.5} aria-hidden="true" />
                          <span>{t('activity.queue.edit')}</span>
                        </Button>

                        {canPause ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="hi0-qs-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void runWithBusy(sched.id, () =>
                                onUpdateSchedule(sched.id, { status: 'paused' }),
                              )
                            }
                          >
                            <Pause size={12.5} aria-hidden="true" />
                            <span>{t('activity.queue.pause')}</span>
                          </Button>
                        ) : null}

                        {canResume ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="hi0-qs-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void runWithBusy(sched.id, () =>
                                onUpdateSchedule(sched.id, { status: 'active' }),
                              )
                            }
                          >
                            <Play size={12.5} aria-hidden="true" />
                            <span>{t('activity.queue.resume')}</span>
                          </Button>
                        ) : null}

                        {canCancel ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="hi0-qs-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void runWithBusy(sched.id, () =>
                                onUpdateSchedule(sched.id, { status: 'cancelled' }),
                              )
                            }
                          >
                            <XCircle size={12.5} aria-hidden="true" />
                            <span>{t('activity.queue.cancel')}</span>
                          </Button>
                        ) : null}

                        <IconButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="hi0-qs-icon-btn hi0-qs-icon-btn--danger"
                          disabled={isBusy}
                          aria-label={t('activity.queue.delete')}
                          title={t('activity.queue.delete')}
                          onClick={() =>
                            void runWithBusy(sched.id, () => onDeleteSchedule(sched.id))
                          }
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </IconButton>
                      </div>
                    </div>

                    <h2 className="hi0-qs-card__title">{sched.title}</h2>
                    {sched.prompt !== sched.title ? (
                      <p className="hi0-qs-card__prompt">{sched.prompt}</p>
                    ) : null}

                    <div className="hi0-qs-card__meta">
                      {sched.nextRunAt ? (
                        <span>
                          {t('activity.queue.nextRun', {
                            time: formatDateTime(sched.nextRunAt, formatDate),
                          })}
                        </span>
                      ) : null}
                      {sched.lastRunAt ? (
                        <span>
                          {t('activity.queue.lastRun', {
                            time: formatDateTime(sched.lastRunAt, formatDate),
                          })}
                        </span>
                      ) : null}
                      <span>{tp('activity.queue.runCount', sched.runCount)}</span>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      <OverlayDialog
        open={scheduleDrawerOpen}
        onOpenChange={(next) => {
          if (!next) closeScheduleDrawer();
        }}
        aria-labelledby={drawerTitleId}
        onOpenAutoFocus={(ev) => {
          ev.preventDefault();
          const firstField =
            drawerContentRef.current?.querySelector<HTMLElement>('textarea') ??
            drawerContentRef.current?.querySelector<HTMLElement>('input, button');
          firstField?.focus({ preventScroll: true });
        }}
        asChild
      >
        <div
          className="hi0-qs-drawer-backdrop arc-ui"
          onMouseDown={(ev) => {
            if (ev.target === ev.currentTarget) {
              closeScheduleDrawer();
            }
          }}
        >
          <div
            ref={drawerContentRef}
            className="hi0-qs-drawer"
            data-testid="schedule-drawer"
          >
            <div className="hi0-qs-drawer__header">
              <h2 id={drawerTitleId} className="hi0-qs-drawer__title">
                {editingScheduleId
                  ? t('activity.queue.scheduleForm.editTitle')
                  : t('activity.queue.scheduleForm.newTitle')}
              </h2>
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('activity.queue.scheduleForm.closeDrawer')}
                onClick={closeScheduleDrawer}
              >
                <X size={16} aria-hidden="true" />
              </IconButton>
            </div>

            <form
              className="hi0-qs-drawer__form"
              onSubmit={(ev) => void handleScheduleSubmit(ev)}
            >
              <div className="hi0-qs-drawer__body">
                {drawerError ? (
                  <div className="hi0-qs-banner hi0-qs-banner--error" role="alert">
                    <XCircle size={14} className="hi0-qs-banner__icon" aria-hidden="true" />
                    <div className="hi0-qs-banner__content">
                      <span>{drawerError}</span>
                    </div>
                  </div>
                ) : null}

                <div className="hi0-qs-field">
                  <Textarea
                    label={t('activity.queue.form.promptLabel')}
                    className="hi0-qs-textarea"
                    rows={3}
                    value={schedPrompt}
                    onChange={(ev) => setSchedPrompt(ev.target.value)}
                    placeholder={t('activity.queue.form.promptPlaceholder')}
                    required
                  />
                </div>

                <div className="hi0-qs-drawer__row hi0-qs-drawer__row--title-priority">
                  <div className="hi0-qs-field">
                    <Input
                      label={t('activity.queue.form.titleLabel')}
                      type="text"
                      className="hi0-qs-input"
                      value={schedTitle}
                      onChange={(ev) => setSchedTitle(ev.target.value)}
                      placeholder={t('activity.queue.form.titlePlaceholder')}
                    />
                  </div>

                  <div className="hi0-qs-field">
                    <Select
                      label={t('activity.queue.form.priorityLabel')}
                      className="hi0-qs-select"
                      size="sm"
                      value={schedPriority}
                      options={priorityOptions}
                      onValueChange={(val) => setSchedPriority(val as ManagedTaskPriority)}
                    />
                  </div>
                </div>

                <div className="hi0-qs-field">
                  <Select
                    label={t('activity.queue.scheduleForm.typeLabel')}
                    className="hi0-qs-select"
                    size="sm"
                    value={schedType}
                    options={scheduleTypeOptions}
                    onValueChange={(val) => setSchedType(val as ManagedTaskScheduleType)}
                  />
                </div>

                {schedType === 'cron' ? (
                  <>
                    <div className="hi0-qs-field">
                      <span className="hi0-qs-field__label">
                        {t('activity.queue.scheduleForm.repeatLabel')}
                      </span>
                      <div
                        className="hi0-qs-freq-group"
                        role="group"
                        aria-label={t('activity.queue.scheduleForm.repeatLabel')}
                      >
                        {FREQUENCIES.map((freq) => {
                          const active = !isCustomCron && visualState.frequency === freq.value;
                          return (
                            <ToggleButton
                              key={freq.value}
                              pressed={active}
                              className="hi0-qs-freq-btn"
                              data-active={active ? 'true' : 'false'}
                              onClick={() =>
                                updateVisualRecurrence({
                                  ...visualState,
                                  frequency: freq.value,
                                })
                              }
                            >
                              {t(freq.labelKey)}
                            </ToggleButton>
                          );
                        })}
                      </div>
                    </div>

                    {!isCustomCron && visualState.frequency === 'hourly' ? (
                      <div className="hi0-qs-field">
                        <Select
                          label={t('activity.queue.scheduleForm.minuteLabel')}
                          className="hi0-qs-select"
                          size="sm"
                          value={String(visualState.minute)}
                          options={hourlyMinuteOptions}
                          onValueChange={(val) =>
                            updateVisualRecurrence({
                              ...visualState,
                              frequency: 'hourly',
                              minute: Number(val),
                            })
                          }
                        />
                      </div>
                    ) : null}

                    {!isCustomCron && visualState.frequency === 'daily' ? (
                      <div className="hi0-qs-field">
                        <Input
                          label={t('activity.queue.scheduleForm.timeLabel')}
                          type="time"
                          className="hi0-qs-input tabular-nums"
                          value={visualState.time}
                          onChange={(ev) =>
                            updateVisualRecurrence({
                              ...visualState,
                              frequency: 'daily',
                              time: ev.target.value || '08:00',
                            })
                          }
                        />
                      </div>
                    ) : null}

                    {!isCustomCron && visualState.frequency === 'weekly' ? (
                      <div className="hi0-qs-drawer__row hi0-qs-drawer__row--days-time">
                        <div className="hi0-qs-field">
                          <span className="hi0-qs-field__label">
                            {t('activity.queue.scheduleForm.daysLabel')}
                          </span>
                          <div
                            className="hi0-qs-weekdays"
                            role="group"
                            aria-label={t('activity.queue.scheduleForm.daysLabel')}
                          >
                            {WEEKDAY_ORDER.map((day) => {
                              const active = visualState.weekdays.includes(day);
                              return (
                                <ToggleButton
                                  key={day}
                                  pressed={active}
                                  className="hi0-qs-weekday-pill"
                                  data-active={active ? 'true' : 'false'}
                                  aria-label={t(
                                    `activity.queue.weekday.long.${day}` as MessageKey,
                                  )}
                                  onClick={() => handleToggleWeekday(day)}
                                >
                                  {t(`activity.queue.weekday.letter.${day}` as MessageKey)}
                                </ToggleButton>
                              );
                            })}
                          </div>
                        </div>

                        <div className="hi0-qs-field hi0-qs-field--time">
                          <Input
                            label={t('activity.queue.scheduleForm.timeLabel')}
                            type="time"
                            className="hi0-qs-input tabular-nums"
                            value={visualState.time}
                            onChange={(ev) =>
                              updateVisualRecurrence({
                                ...visualState,
                                frequency: 'weekly',
                                time: ev.target.value || '08:00',
                              })
                            }
                          />
                        </div>
                      </div>
                    ) : null}

                    {!isCustomCron && visualState.frequency === 'monthly' ? (
                      <div className="hi0-qs-drawer__row hi0-qs-drawer__row--equal">
                        <div className="hi0-qs-field">
                          <Select
                            label={t('activity.queue.scheduleForm.dayOfMonthLabel')}
                            className="hi0-qs-select"
                            size="sm"
                            value={String(visualState.dayOfMonth)}
                            options={dayOfMonthOptions}
                            onValueChange={(val) =>
                              updateVisualRecurrence({
                                ...visualState,
                                frequency: 'monthly',
                                dayOfMonth: Number(val),
                              })
                            }
                          />
                        </div>
                        <div className="hi0-qs-field">
                          <Input
                            label={t('activity.queue.scheduleForm.timeLabel')}
                            type="time"
                            className="hi0-qs-input tabular-nums"
                            value={visualState.time}
                            onChange={(ev) =>
                              updateVisualRecurrence({
                                ...visualState,
                                frequency: 'monthly',
                                time: ev.target.value || '08:00',
                              })
                            }
                          />
                        </div>
                      </div>
                    ) : null}

                    <TimezoneCombobox
                      label={t('activity.queue.scheduleForm.timezoneLabel')}
                      value={schedTimezone}
                      error={timezoneInlineError}
                      onChange={(nextTz) => {
                        setSchedTimezone(nextTz);
                        setTimezoneTouched(true);
                      }}
                    />

                    <div className="hi0-qs-preview" data-testid="upcoming-runs-preview">
                      <div className="hi0-qs-preview__head">
                        <span className="hi0-qs-preview__title">
                          {t('activity.queue.scheduleForm.upcomingRunsTitle')}
                        </span>
                        <span className="hi0-qs-preview__summary">{previewSummary}</span>
                      </div>
                      {upcomingRuns.length > 0 ? (
                        <ul className="hi0-qs-preview__list tabular-nums">
                          {upcomingRuns.map((ts) => (
                            <li key={ts} className="hi0-qs-preview__item">
                              <span className="hi0-qs-preview__dot" aria-hidden="true" />
                              <span>{formatRunPreviewDateTime(ts, schedTimezone, locale)}</span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="hi0-qs-preview__empty">
                          {t('activity.queue.scheduleForm.upcomingRunsUnavailable')}
                        </p>
                      )}
                    </div>

                    <div className="hi0-qs-field">
                      <Select
                        label={t('activity.queue.scheduleForm.misfireLabel')}
                        className="hi0-qs-select"
                        size="sm"
                        value={schedMisfire}
                        options={misfirePolicyOptions}
                        onValueChange={(val) =>
                          setSchedMisfire(val as ManagedScheduleMisfirePolicy)
                        }
                      />
                    </div>

                    <div className="hi0-qs-advanced">
                      <DisclosureButton
                        expanded={advancedOpen}
                        controlsId={advancedPanelId}
                        aria-label={t('activity.queue.scheduleForm.advancedToggle')}
                        className="hi0-qs-advanced__toggle"
                        onClick={() => setAdvancedOpen((prev) => !prev)}
                      >
                        <ChevronRight
                          size={14}
                          className="hi0-qs-advanced__chevron"
                          data-open={advancedOpen ? 'true' : 'false'}
                          aria-hidden="true"
                        />
                        <span>{t('activity.queue.scheduleForm.advancedToggle')}</span>
                      </DisclosureButton>

                      {advancedOpen ? (
                        <div id={advancedPanelId} className="hi0-qs-advanced__panel">
                          {isCustomCron ? (
                            <p className="hi0-qs-advanced__notice">
                              {t('activity.queue.scheduleForm.advancedCustomNotice')}
                            </p>
                          ) : null}
                          <Input
                            label={t('activity.queue.scheduleForm.cronLabel')}
                            type="text"
                            className="hi0-qs-input hi0-qs-input--mono tabular-nums"
                            value={schedCron}
                            onChange={(ev) => handleAdvancedCronChange(ev.target.value)}
                            placeholder={t('activity.queue.scheduleForm.cronPlaceholder')}
                          />
                          {!cronValid ? (
                            <p className="hi0-qs-field__error" role="alert">
                              {t('activity.queue.validationCron')}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="hi0-qs-field">
                      <Input
                        label={t('activity.queue.form.runAfterLabel')}
                        type="datetime-local"
                        className="hi0-qs-input"
                        value={schedRunAt}
                        onChange={(ev) => setSchedRunAt(ev.target.value)}
                        required
                      />
                    </div>

                    <TimezoneCombobox
                      label={t('activity.queue.scheduleForm.timezoneLabel')}
                      value={schedTimezone}
                      error={timezoneInlineError}
                      onChange={(nextTz) => {
                        setSchedTimezone(nextTz);
                        setTimezoneTouched(true);
                      }}
                    />

                    <div className="hi0-qs-field">
                      <Select
                        label={t('activity.queue.scheduleForm.misfireLabel')}
                        className="hi0-qs-select"
                        size="sm"
                        value={schedMisfire}
                        options={misfirePolicyOptions}
                        onValueChange={(val) =>
                          setSchedMisfire(val as ManagedScheduleMisfirePolicy)
                        }
                      />
                    </div>
                  </>
                )}
              </div>

              <div className="hi0-qs-drawer__footer">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="hi0-qs-btn"
                  onClick={closeScheduleDrawer}
                >
                  {t('activity.queue.scheduleForm.cancelEdit')}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  className="hi0-qs-btn hi0-qs-btn--primary"
                  disabled={submitting}
                >
                  <CalendarClock size={14} aria-hidden="true" />
                  <span>
                    {submitting
                      ? t('activity.queue.form.submitting')
                      : editingScheduleId
                        ? t('activity.queue.scheduleForm.saveAction')
                        : t('activity.queue.scheduleForm.createAction')}
                  </span>
                </Button>
              </div>
            </form>
          </div>
        </div>
      </OverlayDialog>
    </div>
  );
}
