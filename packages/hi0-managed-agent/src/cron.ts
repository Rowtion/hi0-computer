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

interface ParsedCronField {
  values: ReadonlySet<number>;
  wildcard: boolean;
}

export interface ParsedCronExpression {
  raw: string;
  minutes: ParsedCronField;
  hours: ParsedCronField;
  daysOfMonth: ParsedCronField;
  months: ParsedCronField;
  daysOfWeek: ParsedCronField;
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
    throw new Error(`Empty cron field value.`);
  }
  if (aliases && upper in aliases) {
    return aliases[upper]!;
  }
  if (!/^\d+$/.test(upper)) {
    throw new Error(`Invalid cron field token "${token}".`);
  }
  let num = Number(upper);
  if (allowSevenAsZero && num === 7) {
    num = 0;
  }
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Cron value "${token}" out of range [${min}, ${max}].`);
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
    throw new Error('Cron field must not be empty.');
  }

  const wildcard = trimmed === '*';
  const values = new Set<number>();
  const parts = trimmed.split(',');

  for (const part of parts) {
    const piece = part.trim();
    if (!piece) {
      throw new Error(`Malformed cron list in "${raw}".`);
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
        throw new Error(`Invalid step value "${stepStr}" in "${piece}".`);
      }
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`Cron step must be positive in "${piece}".`);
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
        throw new Error(`Invalid range syntax "${rangePart}".`);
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
    throw new Error(`Cron field "${raw}" matched no values.`);
  }

  return { values, wildcard };
}

export function isValidIanaTimezone(timezone: string): boolean {
  const tz = timezone.trim();
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimezone(timezone?: string | null): string {
  const raw = typeof timezone === 'string' ? timezone.trim() : '';
  if (!raw) {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }
  if (!isValidIanaTimezone(raw)) {
    throw new Error(`Invalid IANA timezone: "${raw}".`);
  }
  return raw;
}

export function parseCronExpression(expr: string): ParsedCronExpression {
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error('Cron expression must not be empty.');
  }
  const expanded = CRON_MACROS[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Cron expression must have 5 fields (minute hour day-of-month month day-of-week); got ${fields.length}.`,
    );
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

/**
 * Computes the next epoch timestamp (ms) strictly after `afterMs` matching `expr`
 * in the given IANA `timezone`. Searches up to 5 years ahead (covering leap years).
 */
export function computeNextCronRunAt(
  expr: string,
  timezone = 'UTC',
  afterMs: number = Date.now(),
): number {
  const parsed = parseCronExpression(expr);
  const tz = normalizeTimezone(timezone);
  const formatter = getZonedFormatter(tz);

  const MINUTE_MS = 60_000;
  const MAX_SPAN_MS = 5 * 366 * 24 * 60 * MINUTE_MS;
  let cursor = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const limit = cursor + MAX_SPAN_MS;

  while (cursor <= limit) {
    const z = getZonedParts(cursor, formatter);

    if (!parsed.months.values.has(z.month)) {
      // Safe jump: if not near month-end, jump 12h; otherwise jump to next hour
      const stepMinutes = z.day <= 26 ? 12 * 60 : Math.max(1, 60 - z.minute);
      cursor += stepMinutes * MINUTE_MS;
      continue;
    }

    if (!matchesDay(parsed, z.day, z.dayOfWeek)) {
      // Stay safely inside day boundaries across DST transitions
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

  throw new Error(`No matching cron occurrence found within 5 years for "${expr}" (${tz}).`);
}
