/**
 * Single-direction cross-layer contracts for Hi0's $0-LLM script watchers,
 * cursor probe receipts, proactive quiet-hours (DND) delivery gate, and
 * notification delivery intents.
 */

import { z } from 'zod';

export const WATCHER_KINDS = ['prompt_schedule', 'script_watcher'] as const;
export type WatcherKind = (typeof WATCHER_KINDS)[number];
export const WatcherKindSchema = z.enum(WATCHER_KINDS);

export const PROACTIVE_DELIVERY_INTENTS = ['update', 'final', 'waiting_on_you'] as const;
export type ProactiveDeliveryIntent = (typeof PROACTIVE_DELIVERY_INTENTS)[number];
export const ProactiveDeliveryIntentSchema = z.enum(PROACTIVE_DELIVERY_INTENTS);

export const DEFAULT_WATCHER_SLEEP_AFTER_DAYS = 14;
export const MAX_WATCHER_SCRIPT_LINES = 80;
export const MAX_WATCHER_SCRIPT_CHARS = 8_000;
export const DEFAULT_PROACTIVE_DND_START_HOUR = 22;
export const DEFAULT_PROACTIVE_DND_END_HOUR = 8;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const WATCHER_KIND_SET: ReadonlySet<string> = new Set(WATCHER_KINDS);
const PROACTIVE_INTENT_SET: ReadonlySet<string> = new Set(PROACTIVE_DELIVERY_INTENTS);

export function isWatcherKind(raw: unknown): raw is WatcherKind {
  return typeof raw === 'string' && WATCHER_KIND_SET.has(raw);
}

export function isProactiveDeliveryIntent(raw: unknown): raw is ProactiveDeliveryIntent {
  return typeof raw === 'string' && PROACTIVE_INTENT_SET.has(raw);
}

export function countWatcherScriptLines(script: string): number {
  if (!script) return 0;
  return script.split(/\r?\n/).length;
}

export interface ZeroTokenScriptWatcherSpecDto {
  id: string;
  name: string;
  cron: string;
  script: string;
  cursor: string;
  enabled: boolean;
  sleepAfterDays: number;
  lastInteractionAt: number;
  urgent: boolean;
}

export const ZeroTokenScriptWatcherSpecDtoSchema: z.ZodType<ZeroTokenScriptWatcherSpecDto> = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(160),
    cron: z.string().min(1).max(128),
    script: z
      .string()
      .min(1)
      .max(MAX_WATCHER_SCRIPT_CHARS)
      .refine((src) => countWatcherScriptLines(src) <= MAX_WATCHER_SCRIPT_LINES, {
        message: `watcher probe script must be <= ${MAX_WATCHER_SCRIPT_LINES} lines`,
      }),
    cursor: z.string().max(4_000),
    enabled: z.boolean(),
    sleepAfterDays: z.number().int().positive().max(365),
    lastInteractionAt: z.number().finite().nonnegative(),
    urgent: z.boolean(),
  });

export interface WatcherProbeReceiptDto {
  changed: boolean;
  nextCursor: string;
  summary?: string;
}

export const WatcherProbeReceiptDtoSchema: z.ZodType<WatcherProbeReceiptDto> = z.object({
  changed: z.boolean(),
  nextCursor: z.string().max(4_000),
  summary: z.string().max(1_000).optional(),
});

export interface ProactiveDndConfigDto {
  enabled: boolean;
  startHour: number;
  endHour: number;
  timezone?: string;
}

export const DEFAULT_PROACTIVE_DND_CONFIG: Readonly<ProactiveDndConfigDto> = Object.freeze({
  enabled: true,
  startHour: DEFAULT_PROACTIVE_DND_START_HOUR,
  endHour: DEFAULT_PROACTIVE_DND_END_HOUR,
});

export const ProactiveDndConfigDtoSchema: z.ZodType<ProactiveDndConfigDto> = z.object({
  enabled: z.boolean(),
  startHour: z.number().int().min(0).max(23),
  endHour: z.number().int().min(0).max(23),
  timezone: z.string().min(1).max(100).optional(),
});

function clampHour(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const rounded = Math.trunc(raw);
  if (rounded < 0 || rounded > 23) return fallback;
  return rounded;
}

export function normalizeProactiveDndConfig(
  raw?: Partial<ProactiveDndConfigDto> | null,
): ProactiveDndConfigDto {
  const input = raw && typeof raw === 'object' ? raw : {};
  const normalized: ProactiveDndConfigDto = {
    enabled: input.enabled !== false,
    startHour: clampHour(input.startHour, DEFAULT_PROACTIVE_DND_START_HOUR),
    endHour: clampHour(input.endHour, DEFAULT_PROACTIVE_DND_END_HOUR),
  };
  if (typeof input.timezone === 'string' && input.timezone.trim().length > 0) {
    normalized.timezone = input.timezone.trim().slice(0, 100);
  }
  return normalized;
}

/**
 * Evaluates whether a 24-hour clock hour (`0..23`) falls within the configured DND quiet window.
 * Supports both overnight windows (e.g. `22..8`) and same-day windows (e.g. `13..15`).
 */
export function isHourInProactiveDndWindow(hour: number, config: ProactiveDndConfigDto): boolean {
  if (!config.enabled) return false;
  if (!Number.isFinite(hour) || hour < 0 || hour > 23) return false;
  const h = Math.trunc(hour);
  if (config.startHour === config.endHour) return false;
  if (config.startHour > config.endHour) {
    return h >= config.startHour || h < config.endHour;
  }
  return h >= config.startHour && h < config.endHour;
}

/**
 * Returns true when a watcher has exceeded its idle `sleepAfterDays` threshold without user interaction.
 */
export function isWatcherIdleAsleep(
  spec: Pick<ZeroTokenScriptWatcherSpecDto, 'sleepAfterDays' | 'lastInteractionAt'>,
  nowMs = Date.now(),
): boolean {
  const days =
    Number.isFinite(spec.sleepAfterDays) && spec.sleepAfterDays > 0
      ? spec.sleepAfterDays
      : DEFAULT_WATCHER_SLEEP_AFTER_DAYS;
  if (!Number.isFinite(spec.lastInteractionAt)) return false;
  return nowMs - spec.lastInteractionAt >= days * MS_PER_DAY;
}

export function normalizeZeroTokenScriptWatcherSpec(
  raw: Partial<ZeroTokenScriptWatcherSpecDto> &
    Pick<ZeroTokenScriptWatcherSpecDto, 'id' | 'name' | 'cron' | 'script'>,
  nowMs = Date.now(),
): ZeroTokenScriptWatcherSpecDto {
  const sleepDays =
    typeof raw.sleepAfterDays === 'number' &&
    Number.isFinite(raw.sleepAfterDays) &&
    raw.sleepAfterDays >= 1
      ? Math.min(365, Math.round(raw.sleepAfterDays))
      : DEFAULT_WATCHER_SLEEP_AFTER_DAYS;
  const lastInteractionAt =
    typeof raw.lastInteractionAt === 'number' &&
    Number.isFinite(raw.lastInteractionAt) &&
    raw.lastInteractionAt >= 0
      ? raw.lastInteractionAt
      : nowMs;
  return {
    id: raw.id.trim(),
    name: raw.name.trim(),
    cron: raw.cron.trim(),
    script: raw.script,
    cursor: typeof raw.cursor === 'string' ? raw.cursor : '',
    enabled: raw.enabled !== false,
    sleepAfterDays: sleepDays,
    lastInteractionAt,
    urgent: raw.urgent === true,
  };
}
