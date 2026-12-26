import type { LocaleId, MessageKey } from '../i18n';

export type RecurrenceFrequency = 'hourly' | 'daily' | 'weekly' | 'monthly';

export interface VisualRecurrenceState {
  frequency: RecurrenceFrequency;
  /** Minute of the hour (0-59), used directly for hourly and derived from time for other frequencies */
  minute: number;
  /** 24-hour HH:MM string used for daily, weekly, and monthly */
  time: string;
  /** Cron day-of-week values (0 = Sun, 1 = Mon, ..., 6 = Sat) */
  weekdays: number[];
  /** Day of month (1-31) for monthly schedules */
  dayOfMonth: number;
}

export interface TimezoneOption {
  id: string;
  offsetLabel: string;
  offsetMinutes: number;
  displayLabel: string;
  shortLabel: string;
  searchText: string;
}

interface ParsedCronField {
  values: ReadonlySet<number>;
  wildcard: boolean;
}

interface ParsedCronExpression {
  raw: string;
  minutes: ParsedCronField;
  hours: ParsedCronField;
  daysOfMonth: ParsedCronField;
  months: ParsedCronField;
  daysOfWeek: ParsedCronField;
}

const MONTH_ALIASES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_ALIASES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const CRON_MACROS: Readonly<Record<string, string>> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const WEEKDAY_SHORT_TO_NUM: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** Display order Monday -> Sunday for weekday toggle buttons */
export const WEEKDAY_ORDER: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

const FALLBACK_TIMEZONES: readonly string[] = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Toronto',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Amsterdam',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Australia/Sydney',
  'Pacific/Auckland',
];

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

export function getDefaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isValidTimezone(timezone: string): boolean {
  const tz = timezone.trim();
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function getShortTimezoneLabel(timezone: string): string {
  const tz = timezone.trim();
  if (!tz) return 'UTC';
  if (tz.toUpperCase() === 'UTC' || tz.toUpperCase() === 'ETC/UTC') return 'UTC';
  const parts = tz.split('/');
  const city = parts[parts.length - 1] ?? tz;
  return city.replace(/_/g, ' ');
}

function getTimezoneOffsetInfo(
  timezone: string,
  refDate: Date,
): { offsetLabel: string; offsetMinutes: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      timeZoneName: 'shortOffset',
      hour: '2-digit',
    }).formatToParts(refDate);
    const tzName = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
    if (tzName === 'GMT' || tzName === 'UTC') {
      return { offsetLabel: 'UTC+0', offsetMinutes: 0 };
    }
    const match = tzName.match(/^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/);
    if (match) {
      const sign = match[1] === '-' ? -1 : 1;
      const hours = Number(match[2]);
      const mins = match[3] ? Number(match[3]) : 0;
      const offsetMinutes = sign * (hours * 60 + mins);
      const formatted =
        mins > 0 ? `UTC${match[1]}${hours}:${pad2(mins)}` : `UTC${match[1]}${hours}`;
      return { offsetLabel: formatted, offsetMinutes };
    }
  } catch {
    // Fallback below
  }
  return { offsetLabel: 'UTC+0', offsetMinutes: 0 };
}

let cachedTimezoneOptions: TimezoneOption[] | null = null;

export function getSupportedTimezoneOptions(refDate: Date = new Date()): readonly TimezoneOption[] {
  if (cachedTimezoneOptions) return cachedTimezoneOptions;

  let rawZones: string[] = [];
  try {
    const intlWithSupported = Intl as typeof Intl & {
      supportedValuesOf?: (key: string) => string[];
    };
    if (typeof intlWithSupported.supportedValuesOf === 'function') {
      rawZones = intlWithSupported.supportedValuesOf('timeZone');
    }
  } catch {
    rawZones = [];
  }

  const seen = new Set<string>();
  const combined: string[] = [];
  const addZone = (z: string) => {
    const trimmed = z.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    combined.push(trimmed);
  };

  addZone('UTC');
  addZone(getDefaultTimezone());
  for (const z of rawZones.length > 0 ? rawZones : FALLBACK_TIMEZONES) {
    addZone(z);
  }

  cachedTimezoneOptions = combined.map((id) => {
    const { offsetLabel, offsetMinutes } = getTimezoneOffsetInfo(id, refDate);
    const shortLabel = getShortTimezoneLabel(id);
    const displayLabel = `${id} (${offsetLabel})`;
    const searchText = `${id} ${shortLabel} ${offsetLabel}`.toLowerCase();
    return {
      id,
      offsetLabel,
      offsetMinutes,
      displayLabel,
      shortLabel,
      searchText,
    };
  });

  return cachedTimezoneOptions;
}

export function formatTimezoneDisplayLabel(timezone: string, refDate: Date = new Date()): string {
  const tz = timezone.trim();
  if (!tz) return '';
  if (!isValidTimezone(tz)) return tz;
  const { offsetLabel } = getTimezoneOffsetInfo(tz, refDate);
  return `${tz} (${offsetLabel})`;
}

function parseFieldValue(
  token: string,
  min: number,
  max: number,
  aliases?: Readonly<Record<string, number>>,
  allowSevenAsZero = false,
): number {
  const upper = token.trim().toUpperCase();
  if (!upper) {
    throw new Error('Empty field value.');
  }
  if (aliases && upper in aliases) {
    return aliases[upper]!;
  }
  if (!/^\d+$/.test(upper)) {
    throw new Error(`Invalid field token "${token}".`);
  }
  let num = Number(upper);
  if (allowSevenAsZero && num === 7) {
    num = 0;
  }
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Value "${token}" out of range [${min}, ${max}].`);
  }
  return num;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  aliases?: Readonly<Record<string, number>>,
  allowSevenAsZero = false,
): ParsedCronField {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Field must not be empty.');
  }
  const wildcard = trimmed === '*';
  const values = new Set<number>();
  const parts = trimmed.split(',');

  for (const part of parts) {
    const piece = part.trim();
    if (!piece) {
      throw new Error(`Malformed list in "${raw}".`);
    }
    const slashParts = piece.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid step syntax "${piece}".`);
    }
    const rangePart = slashParts[0]!;
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        throw new Error(`Invalid step "${stepStr}".`);
      }
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`Step must be positive in "${piece}".`);
      }
    }

    if (rangePart === '*') {
      for (let v = min; v <= max; v += step) {
        values.add(v);
      }
      continue;
    }

    if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) {
        throw new Error(`Invalid range "${rangePart}".`);
      }
      const start = parseFieldValue(bounds[0]!, min, max, aliases, false);
      const rawEnd = bounds[1]!.trim().toUpperCase();
      const end =
        allowSevenAsZero && rawEnd === '7'
          ? 7
          : parseFieldValue(bounds[1]!, min, max, aliases, false);
      if (end < start) {
        throw new Error(`Range end precedes start in "${rangePart}".`);
      }
      for (let v = start; v <= end; v += step) {
        values.add(allowSevenAsZero && v === 7 ? 0 : v);
      }
      continue;
    }

    const single = parseFieldValue(rangePart, min, max, aliases, allowSevenAsZero);
    if (stepStr !== undefined) {
      for (let v = single; v <= max; v += step) {
        values.add(v);
      }
    } else {
      values.add(single);
    }
  }

  if (values.size === 0) {
    throw new Error(`Field "${raw}" matched no values.`);
  }

  return { values, wildcard };
}

function parseCronExpression(expr: string): ParsedCronExpression {
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error('Schedule expression must not be empty.');
  }
  const expanded = CRON_MACROS[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Expected 5 fields; got ${fields.length}.`);
  }

  return {
    raw: trimmed,
    minutes: parseCronField(fields[0]!, 0, 59),
    hours: parseCronField(fields[1]!, 0, 23),
    daysOfMonth: parseCronField(fields[2]!, 1, 31),
    months: parseCronField(fields[3]!, 1, 12, MONTH_ALIASES),
    daysOfWeek: parseCronField(fields[4]!, 0, 6, DOW_ALIASES, true),
  };
}

export function isValidCronExpression(expr: string): boolean {
  try {
    parseCronExpression(expr);
    return true;
  } catch {
    return false;
  }
}

function parseTimeHHMM(time: string): { hour: number; minute: number } {
  const match = time.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return { hour: 8, minute: 0 };
  const hour = Math.min(23, Math.max(0, Number(match[1])));
  const minute = Math.min(59, Math.max(0, Number(match[2])));
  return { hour, minute };
}

function formatWeekdaysForCron(days: readonly number[]): string {
  const unique = Array.from(new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)));
  if (unique.length === 0) return '1-5';
  unique.sort((a, b) => a - b);
  if (unique.length === 7) return '*';
  if (
    unique.length === 5 &&
    unique[0] === 1 &&
    unique[1] === 2 &&
    unique[2] === 3 &&
    unique[3] === 4 &&
    unique[4] === 5
  ) {
    return '1-5';
  }
  return unique.join(',');
}

export function buildCronFromVisual(state: VisualRecurrenceState): string {
  if (state.frequency === 'hourly') {
    const min = Math.min(59, Math.max(0, Math.floor(state.minute)));
    return `${min} * * * *`;
  }
  const { hour, minute } = parseTimeHHMM(state.time);
  if (state.frequency === 'daily') {
    return `${minute} ${hour} * * *`;
  }
  if (state.frequency === 'weekly') {
    const dow = formatWeekdaysForCron(state.weekdays);
    return `${minute} ${hour} * * ${dow}`;
  }
  const dom = Math.min(31, Math.max(1, Math.floor(state.dayOfMonth)));
  return `${minute} ${hour} ${dom} * *`;
}

export function parseCronToVisual(expr: string): VisualRecurrenceState | null {
  let parsed: ParsedCronExpression;
  try {
    parsed = parseCronExpression(expr);
  } catch {
    return null;
  }

  // Only standard expressions spanning all months map to the visual builder
  if (!parsed.months.wildcard) return null;

  // Must have a single minute
  if (parsed.minutes.values.size !== 1) return null;
  const minute = Array.from(parsed.minutes.values)[0]!;

  // Hourly: "<min> * * * *"
  if (parsed.hours.wildcard && parsed.daysOfMonth.wildcard && parsed.daysOfWeek.wildcard) {
    return {
      frequency: 'hourly',
      minute,
      time: `08:${pad2(minute)}`,
      weekdays: [1, 2, 3, 4, 5],
      dayOfMonth: 1,
    };
  }

  // Daily / Weekly / Monthly require a single hour
  if (parsed.hours.values.size !== 1) return null;
  const hour = Array.from(parsed.hours.values)[0]!;
  const time = `${pad2(hour)}:${pad2(minute)}`;

  // Daily: "<min> <hour> * * *"
  if (parsed.daysOfMonth.wildcard && parsed.daysOfWeek.wildcard) {
    return {
      frequency: 'daily',
      minute,
      time,
      weekdays: [1, 2, 3, 4, 5],
      dayOfMonth: 1,
    };
  }

  // Weekly: "<min> <hour> * * <days>"
  if (parsed.daysOfMonth.wildcard && !parsed.daysOfWeek.wildcard) {
    const weekdays = Array.from(parsed.daysOfWeek.values).sort((a, b) => a - b);
    if (weekdays.length === 7) {
      return {
        frequency: 'daily',
        minute,
        time,
        weekdays: [1, 2, 3, 4, 5],
        dayOfMonth: 1,
      };
    }
    return {
      frequency: 'weekly',
      minute,
      time,
      weekdays,
      dayOfMonth: 1,
    };
  }

  // Monthly: "<min> <hour> <day> * *"
  if (!parsed.daysOfMonth.wildcard && parsed.daysOfWeek.wildcard && parsed.daysOfMonth.values.size === 1) {
    const dayOfMonth = Array.from(parsed.daysOfMonth.values)[0]!;
    return {
      frequency: 'monthly',
      minute,
      time,
      weekdays: [1, 2, 3, 4, 5],
      dayOfMonth,
    };
  }

  return null;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    if (formatterCache.size > 64) {
      formatterCache.clear();
    }
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

function getZonedParts(epochMs: number, formatter: Intl.DateTimeFormat): ZonedParts {
  const parts = formatter.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;
  for (const p of parts) {
    switch (p.type) {
      case 'year':
        year = Number(p.value);
        break;
      case 'month':
        month = Number(p.value);
        break;
      case 'day':
        day = Number(p.value);
        break;
      case 'hour':
        hour = Number(p.value) % 24;
        break;
      case 'minute':
        minute = Number(p.value);
        break;
      case 'weekday':
        dayOfWeek = WEEKDAY_SHORT_TO_NUM[p.value] ?? 0;
        break;
    }
  }
  return { year, month, day, hour, minute, dayOfWeek };
}

function matchesDay(parsed: ParsedCronExpression, day: number, dayOfWeek: number): boolean {
  const domMatch = parsed.daysOfMonth.values.has(day);
  const dowMatch = parsed.daysOfWeek.values.has(dayOfWeek);
  if (!parsed.daysOfMonth.wildcard && !parsed.daysOfWeek.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

function findNextOccurrence(
  parsed: ParsedCronExpression,
  formatter: Intl.DateTimeFormat,
  afterMs: number,
): number | null {
  const MINUTE_MS = 60_000;
  const MAX_SPAN_MS = 5 * 366 * 24 * 60 * MINUTE_MS;
  let cursor = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const limit = cursor + MAX_SPAN_MS;

  while (cursor <= limit) {
    const z = getZonedParts(cursor, formatter);

    if (!parsed.months.values.has(z.month)) {
      const stepMinutes = z.day <= 26 ? 12 * 60 : Math.max(1, 60 - z.minute);
      cursor += stepMinutes * MINUTE_MS;
      continue;
    }

    if (!matchesDay(parsed, z.day, z.dayOfWeek)) {
      if (z.hour < 22) {
        const stepMinutes = (22 - z.hour) * 60 - z.minute;
        cursor += Math.max(1, stepMinutes) * MINUTE_MS;
      } else {
        cursor += Math.max(1, 60 - z.minute) * MINUTE_MS;
      }
      continue;
    }

    if (!parsed.hours.values.has(z.hour)) {
      const stepMinutes = Math.max(1, 60 - z.minute);
      cursor += stepMinutes * MINUTE_MS;
      continue;
    }

    if (!parsed.minutes.values.has(z.minute)) {
      cursor += MINUTE_MS;
      continue;
    }

    return cursor;
  }

  return null;
}

/**
 * Computes the next `count` occurrence timestamps (ms) for a 5-field schedule expression
 * in the given timezone. Returns an empty array if the expression or timezone is invalid.
 */
export function computeNextCronRuns(
  expr: string,
  timezone: string,
  count = 3,
  afterMs: number = Date.now(),
): number[] {
  const tz = timezone.trim();
  if (!isValidTimezone(tz)) return [];
  let parsed: ParsedCronExpression;
  try {
    parsed = parseCronExpression(expr);
  } catch {
    return [];
  }

  const formatter = getZonedFormatter(tz);
  const runs: number[] = [];
  let cursor = afterMs;
  for (let i = 0; i < count; i += 1) {
    const next = findNextOccurrence(parsed, formatter, cursor);
    if (next === null) break;
    runs.push(next);
    cursor = next;
  }
  return runs;
}

function formatClockTime(hour: number, minute: number, locale: LocaleId): string {
  const ref = new Date(Date.UTC(2026, 0, 1, hour, minute));
  try {
    return new Intl.DateTimeFormat(locale === 'zh-Hans' ? 'zh-CN' : 'en-US', {
      timeZone: 'UTC',
      hour: locale === 'zh-Hans' ? '2-digit' : 'numeric',
      minute: '2-digit',
      hour12: locale !== 'zh-Hans',
    }).format(ref);
  } catch {
    return `${pad2(hour)}:${pad2(minute)}`;
  }
}

export function formatRunPreviewDateTime(
  ms: number,
  timezone: string,
  locale: LocaleId,
): string {
  const tz = isValidTimezone(timezone) ? timezone.trim() : 'UTC';
  const lang = locale === 'zh-Hans' ? 'zh-CN' : 'en-US';
  try {
    const datePart = new Intl.DateTimeFormat(lang, {
      timeZone: tz,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    }).format(new Date(ms));
    const timePart = new Intl.DateTimeFormat(lang, {
      timeZone: tz,
      hour: locale === 'zh-Hans' ? '2-digit' : 'numeric',
      minute: '2-digit',
      hour12: locale !== 'zh-Hans',
    }).format(new Date(ms));
    return `${datePart} · ${timePart}`;
  } catch {
    return new Date(ms).toISOString();
  }
}

const WEEKDAY_LONG_KEYS: Readonly<Record<number, MessageKey>> = {
  0: 'activity.queue.weekday.long.0',
  1: 'activity.queue.weekday.long.1',
  2: 'activity.queue.weekday.long.2',
  3: 'activity.queue.weekday.long.3',
  4: 'activity.queue.weekday.long.4',
  5: 'activity.queue.weekday.long.5',
  6: 'activity.queue.weekday.long.6',
};

const WEEKDAY_SHORT_KEYS: Readonly<Record<number, MessageKey>> = {
  0: 'activity.queue.weekday.short.0',
  1: 'activity.queue.weekday.short.1',
  2: 'activity.queue.weekday.short.2',
  3: 'activity.queue.weekday.short.3',
  4: 'activity.queue.weekday.short.4',
  5: 'activity.queue.weekday.short.5',
  6: 'activity.queue.weekday.short.6',
};

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

/**
 * Formats a recurring 5-field schedule expression into a plain-language summary
 * without exposing raw cron syntax.
 */
export function formatRecurrenceSummary(
  expr: string | null | undefined,
  locale: LocaleId,
  t: TranslateFn,
): string {
  const trimmed = expr?.trim() ?? '';
  if (!trimmed) {
    return t('activity.queue.summary.custom');
  }
  const visual = parseCronToVisual(trimmed);
  if (!visual) {
    return t('activity.queue.summary.custom');
  }

  if (visual.frequency === 'hourly') {
    if (visual.minute === 0) {
      return t('activity.queue.summary.hourlyTop');
    }
    return t('activity.queue.summary.hourlyAt', { minute: pad2(visual.minute) });
  }

  const { hour, minute } = parseTimeHHMM(visual.time);
  const timeText = formatClockTime(hour, minute, locale);

  if (visual.frequency === 'daily') {
    return t('activity.queue.summary.daily', { time: timeText });
  }

  if (visual.frequency === 'monthly') {
    return t('activity.queue.summary.monthly', { day: visual.dayOfMonth, time: timeText });
  }

  // Weekly
  const days = [...visual.weekdays].sort((a, b) => a - b);
  const isWeekdays =
    days.length === 5 &&
    days[0] === 1 &&
    days[1] === 2 &&
    days[2] === 3 &&
    days[3] === 4 &&
    days[4] === 5;
  if (isWeekdays) {
    return t('activity.queue.summary.weekdays', { time: timeText });
  }
  const isWeekends = days.length === 2 && days[0] === 0 && days[1] === 6;
  if (isWeekends) {
    return t('activity.queue.summary.weekends', { time: timeText });
  }
  if (days.length === 1) {
    const dayKey = WEEKDAY_LONG_KEYS[days[0]!];
    const dayName = dayKey ? t(dayKey) : String(days[0]);
    return t('activity.queue.summary.weeklySingle', { day: dayName, time: timeText });
  }
  const ordered = WEEKDAY_ORDER.filter((d) => days.includes(d));
  const sep = locale === 'zh-Hans' ? '、' : ', ';
  const dayList = ordered
    .map((d) => {
      const key = WEEKDAY_SHORT_KEYS[d];
      return key ? t(key) : String(d);
    })
    .join(sep);
  return t('activity.queue.summary.weeklyMulti', { days: dayList, time: timeText });
}

export function formatScheduleRuleChip(
  scheduleType: 'once' | 'cron',
  cronExpression: string | null | undefined,
  timezone: string | null | undefined,
  locale: LocaleId,
  t: TranslateFn,
): string {
  const tzShort = getShortTimezoneLabel(timezone || 'UTC');
  if (scheduleType === 'once') {
    return `${t('activity.queue.scheduleForm.typeOnce')} · ${tzShort}`;
  }
  const summary = formatRecurrenceSummary(cronExpression, locale, t);
  return `${summary} · ${tzShort}`;
}
