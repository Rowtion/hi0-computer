import { useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowUpRight,
  CalendarClock,
  Clock,
  Lock,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  Button,
  IconButton,
  InlineConfirm,
  Input,
  Select,
  Textarea,
  useLiveAnnouncer,
  type SelectOption,
} from '../ui';
import { useI18n } from '../i18n';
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

const CRON_PRESETS = [
  { expr: '0 8 * * 1-5', labelKey: 'activity.queue.scheduleForm.presetWeekdays8' },
  { expr: '0 9 * * *', labelKey: 'activity.queue.scheduleForm.presetDaily9' },
  { expr: '0 * * * *', labelKey: 'activity.queue.scheduleForm.presetHourly' },
  { expr: '0 9 * * 1', labelKey: 'activity.queue.scheduleForm.presetMonday9' },
] as const;

function getDefaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function toDatetimeLocalValue(ms: number | null | undefined, timezone?: string): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const tz = timezone?.trim();
  if (tz) {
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
      // Fall back to browser local timezone below if custom timezone string is incomplete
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
  const { t, tp, formatDate } = useI18n();
  const { announce } = useLiveAnnouncer();
  const [activeTab, setActiveTab] = useState<'queue' | 'schedules'>('queue');
  const [refreshing, setRefreshing] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<string | null>(null);
  const [deleteTaskError, setDeleteTaskError] = useState<string | null>(null);
  const taskDeleteReturnFocusRef = useRef<HTMLButtonElement | null>(null);
  const [confirmDeleteScheduleId, setConfirmDeleteScheduleId] = useState<string | null>(null);
  const [deleteScheduleError, setDeleteScheduleError] = useState<string | null>(null);
  const scheduleDeleteReturnFocusRef = useRef<HTMLButtonElement | null>(null);

  // Queue form state
  const [queueTitle, setQueueTitle] = useState('');
  const [queuePrompt, setQueuePrompt] = useState('');
  const [queuePriority, setQueuePriority] = useState<ManagedTaskPriority>('MEDIUM');
  const [queueRunAt, setQueueRunAt] = useState('');

  // Schedule form state
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [schedTitle, setSchedTitle] = useState('');
  const [schedPrompt, setSchedPrompt] = useState('');
  const [schedPriority, setSchedPriority] = useState<ManagedTaskPriority>('MEDIUM');
  const [schedType, setSchedType] = useState<ManagedTaskScheduleType>('cron');
  const [schedRunAt, setSchedRunAt] = useState('');
  const [schedCron, setSchedCron] = useState('0 8 * * 1-5');
  const [schedTimezone, setSchedTimezone] = useState(() => getDefaultTimezone());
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
    setFormError(null);
    const prompt = queuePrompt.trim();
    if (!prompt) {
      setFormError(t('activity.queue.validationPrompt'));
      return;
    }
    const scheduledFor = queueRunAt.trim() ? parseDatetimeLocalValue(queueRunAt) : null;
    if (queueRunAt.trim() && scheduledFor === null) {
      setFormError(t('activity.queue.validationRunAt'));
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
    setSchedCron('0 8 * * 1-5');
    setSchedTimezone(getDefaultTimezone());
    setSchedMisfire('coalesce');
    setFormError(null);
  };

  const startEditSchedule = (sched: ManagedTaskSchedule) => {
    setActiveTab('schedules');
    setEditingScheduleId(sched.id);
    setSchedTitle(sched.title);
    setSchedPrompt(sched.prompt);
    setSchedPriority(sched.priority);
    setSchedType(sched.scheduleType);
    setSchedRunAt(toDatetimeLocalValue(sched.scheduledFor, sched.timezone || getDefaultTimezone()));
    setSchedCron(sched.cronExpression || '0 8 * * 1-5');
    setSchedTimezone(sched.timezone || getDefaultTimezone());
    setSchedMisfire(sched.misfirePolicy);
    setFormError(null);
  };

  const handleScheduleSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    setFormError(null);
    const prompt = schedPrompt.trim();
    if (!prompt) {
      setFormError(t('activity.queue.validationPrompt'));
      return;
    }
    if (schedType === 'once') {
      const scheduledFor = parseDatetimeLocalValue(schedRunAt, schedTimezone.trim() || 'UTC');
      if (scheduledFor === null) {
        setFormError(t('activity.queue.validationRunAt'));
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
              timezone: schedTimezone.trim() || 'UTC',
              misfirePolicy: schedMisfire,
            })
          : await onCreateSchedule({
              title: schedTitle.trim() || undefined,
              prompt,
              priority: schedPriority,
              scheduleType: 'once',
              scheduledFor,
              timezone: schedTimezone.trim() || 'UTC',
              misfirePolicy: schedMisfire,
            });
        if (res) resetScheduleForm();
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const cronExpr = schedCron.trim();
    if (!cronExpr) {
      setFormError(t('activity.queue.validationCron'));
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
            timezone: schedTimezone.trim() || 'UTC',
            misfirePolicy: schedMisfire,
          })
        : await onCreateSchedule({
            title: schedTitle.trim() || undefined,
            prompt,
            priority: schedPriority,
            scheduleType: 'cron',
            cronExpression: cronExpr,
            timezone: schedTimezone.trim() || 'UTC',
            misfirePolicy: schedMisfire,
          });
      if (res) resetScheduleForm();
    } finally {
      setSubmitting(false);
    }
  };

  const activeError = formError || lastError;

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
                setFormError(null);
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
                setFormError(null);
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
        </div>
      </header>

      {blockedByHumanLock ? (
        <div className="hi0-qs-banner hi0-qs-banner--lock" role="status">
          <Lock size={14} aria-hidden="true" />
          <span>{t('activity.queue.humanLockBanner')}</span>
        </div>
      ) : null}

      {activeError ? (
        <div className="hi0-qs-banner hi0-qs-banner--error" role="alert">
          <XCircle size={14} aria-hidden="true" />
          <span>{activeError}</span>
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
                            aria-expanded={confirmDeleteTaskId === task.id}
                            title={t('activity.queue.delete')}
                            data-action="delete-queued-task"
                            onClick={(ev) => {
                              taskDeleteReturnFocusRef.current = ev.currentTarget;
                              setDeleteTaskError(null);
                              setConfirmDeleteTaskId((prev) =>
                                prev === task.id ? null : task.id,
                              );
                            }}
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
                      {task.error ? <span className="hi0-qs-card__error">{task.error}</span> : null}
                    </div>

                    <InlineConfirm
                      open={confirmDeleteTaskId === task.id}
                      title={t('activity.queue.deleteTaskConfirmTitle', { title: task.title })}
                      description={t('activity.queue.deleteTaskConfirmWarning')}
                      cancelLabel={t('common.cancel')}
                      confirmLabel={t('activity.queue.deleteTaskConfirmAction')}
                      confirmLoadingLabel={t('activity.queue.deleting')}
                      confirmIcon={<Trash2 size={13} aria-hidden="true" />}
                      confirmDataAction="confirm-delete-queued-task"
                      loading={isBusy}
                      error={confirmDeleteTaskId === task.id ? deleteTaskError : null}
                      returnFocusRef={taskDeleteReturnFocusRef}
                      onCancel={() => {
                        setConfirmDeleteTaskId(null);
                        setDeleteTaskError(null);
                      }}
                      onConfirm={() => {
                        if (isBusy) return;
                        void runWithBusy(task.id, async () => {
                          setDeleteTaskError(null);
                          try {
                            const ok = await onDeleteQueuedTask(task.id);
                            if (!ok) {
                              const errMsg = t('activity.queue.deleteTaskError');
                              setDeleteTaskError(errMsg);
                              announce(errMsg, { politeness: 'assertive' });
                              return;
                            }
                            setConfirmDeleteTaskId(null);
                            announce(
                              t('activity.queue.taskDeletedAnnounce', { title: task.title }),
                              { politeness: 'polite' },
                            );
                          } catch {
                            const errMsg = t('activity.queue.deleteTaskError');
                            setDeleteTaskError(errMsg);
                            announce(errMsg, { politeness: 'assertive' });
                          }
                        });
                      }}
                    />
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="hi0-qs-body">
          <form className="hi0-qs-form" onSubmit={(ev) => void handleScheduleSubmit(ev)}>
            <div className="hi0-qs-form__head">
              <span className="hi0-qs-form__title">
                {editingScheduleId
                  ? t('activity.queue.scheduleForm.editTitle')
                  : t('activity.queue.scheduleForm.newTitle')}
              </span>
              {editingScheduleId ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="hi0-qs-btn"
                  onClick={resetScheduleForm}
                >
                  {t('activity.queue.scheduleForm.cancelEdit')}
                </Button>
              ) : null}
            </div>

            <div className="hi0-qs-form__grid">
              <div className="hi0-qs-field hi0-qs-field--wide">
                <Textarea
                  label={t('activity.queue.form.promptLabel')}
                  className="hi0-qs-textarea"
                  rows={2}
                  value={schedPrompt}
                  onChange={(ev) => setSchedPrompt(ev.target.value)}
                  placeholder={t('activity.queue.form.promptPlaceholder')}
                  required
                />
              </div>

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
                <div className="hi0-qs-field hi0-qs-field--wide">
                  <Input
                    label={t('activity.queue.scheduleForm.cronLabel')}
                    type="text"
                    className="hi0-qs-input hi0-qs-input--mono"
                    value={schedCron}
                    onChange={(ev) => setSchedCron(ev.target.value)}
                    placeholder={t('activity.queue.scheduleForm.cronPlaceholder')}
                    required
                  />
                  <div className="hi0-qs-presets">
                    {CRON_PRESETS.map((preset) => (
                      <Button
                        key={preset.expr}
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="hi0-qs-preset-chip"
                        data-active={schedCron.trim() === preset.expr ? 'true' : 'false'}
                        onClick={() => setSchedCron(preset.expr)}
                      >
                        {t(preset.labelKey)}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : (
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
              )}

              <div className="hi0-qs-field">
                <Input
                  label={t('activity.queue.scheduleForm.timezoneLabel')}
                  type="text"
                  className="hi0-qs-input hi0-qs-input--mono"
                  value={schedTimezone}
                  onChange={(ev) => setSchedTimezone(ev.target.value)}
                />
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
            </div>

            <div className="hi0-qs-form__footer">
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
                          {sched.scheduleType === 'cron'
                            ? `${sched.cronExpression ?? ''} · ${sched.timezone}`
                            : `${t('activity.queue.scheduleForm.typeOnce')} · ${sched.timezone}`}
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
                          aria-expanded={confirmDeleteScheduleId === sched.id}
                          title={t('activity.queue.delete')}
                          data-action="delete-schedule"
                          onClick={(ev) => {
                            scheduleDeleteReturnFocusRef.current = ev.currentTarget;
                            setDeleteScheduleError(null);
                            setConfirmDeleteScheduleId((prev) =>
                              prev === sched.id ? null : sched.id,
                            );
                          }}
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

                    <InlineConfirm
                      open={confirmDeleteScheduleId === sched.id}
                      title={t('activity.queue.deleteScheduleConfirmTitle', { title: sched.title })}
                      description={t('activity.queue.deleteScheduleConfirmWarning')}
                      cancelLabel={t('common.cancel')}
                      confirmLabel={t('activity.queue.deleteScheduleConfirmAction')}
                      confirmLoadingLabel={t('activity.queue.deleting')}
                      confirmIcon={<Trash2 size={13} aria-hidden="true" />}
                      confirmDataAction="confirm-delete-schedule"
                      loading={isBusy}
                      error={confirmDeleteScheduleId === sched.id ? deleteScheduleError : null}
                      returnFocusRef={scheduleDeleteReturnFocusRef}
                      onCancel={() => {
                        setConfirmDeleteScheduleId(null);
                        setDeleteScheduleError(null);
                      }}
                      onConfirm={() => {
                        if (isBusy) return;
                        void runWithBusy(sched.id, async () => {
                          setDeleteScheduleError(null);
                          try {
                            const ok = await onDeleteSchedule(sched.id);
                            if (!ok) {
                              const errMsg = t('activity.queue.deleteScheduleError');
                              setDeleteScheduleError(errMsg);
                              announce(errMsg, { politeness: 'assertive' });
                              return;
                            }
                            setConfirmDeleteScheduleId(null);
                            announce(
                              t('activity.queue.scheduleDeletedAnnounce', { title: sched.title }),
                              { politeness: 'polite' },
                            );
                          } catch {
                            const errMsg = t('activity.queue.deleteScheduleError');
                            setDeleteScheduleError(errMsg);
                            announce(errMsg, { politeness: 'assertive' });
                          }
                        });
                      }}
                    />
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
