/**
 * Single-direction cross-layer contracts for Hi0's five-area provenance-gated personal memory
 * subsystem (`packages/hi0-managed-agent/src/memory/*`, `packages/wland-hub`, and `apps/space-console`).
 */

import { z } from 'zod';

export const HI0_MEMORY_AREAS = [
  'about',
  'preferences',
  'people',
  'routines',
  'lessons',
] as const;

export type Hi0MemoryArea = (typeof HI0_MEMORY_AREAS)[number];
export const Hi0MemoryAreaSchema = z.enum(HI0_MEMORY_AREAS);

export const HI0_MEMORY_ENTRY_STATUSES = ['active', 'archived'] as const;
export type Hi0MemoryEntryStatus = (typeof HI0_MEMORY_ENTRY_STATUSES)[number];
export const Hi0MemoryEntryStatusSchema = z.enum(HI0_MEMORY_ENTRY_STATUSES);

export const HI0_MEMORY_APPROVAL_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type Hi0MemoryApprovalStatus = (typeof HI0_MEMORY_APPROVAL_STATUSES)[number];
export const Hi0MemoryApprovalStatusSchema = z.enum(HI0_MEMORY_APPROVAL_STATUSES);

export const HI0_MEMORY_SOURCE_CHANNELS = [
  'owner_direct',
  'background',
  'im',
  'proactive',
] as const;
export type Hi0MemorySourceChannel = (typeof HI0_MEMORY_SOURCE_CHANNELS)[number];
export const Hi0MemorySourceChannelSchema = z.enum(HI0_MEMORY_SOURCE_CHANNELS);

export const HI0_MEMORY_MAX_BODY_CHARS = 4_000;
export const HI0_MEMORY_MAX_SUPPORT_QUOTE_CHARS = 400;
export const HI0_MEMORY_MAX_SLUG_CHARS = 96;
export const HI0_MEMORY_MAX_TOTAL_BYTES = 256 * 1024;

const HIDDEN_MEMORY_UNICODE_RE =
  /[\u200B-\u200F\uFEFF\u202A-\u202E\u2066-\u2069]|\uDB40[\uDC00-\uDC7F]/g;

const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

const MEMORY_AREA_SET: ReadonlySet<string> = new Set(HI0_MEMORY_AREAS);

/**
 * Strips invisible zero-width characters, bidirectional override controls, and Unicode Tag
 * code points (U+E0000..U+E007F) to block stealth prompt injection in memory entries.
 */
export function stripHiddenMemoryUnicode(raw: string): string {
  return raw.replace(HIDDEN_MEMORY_UNICODE_RE, '');
}

export function isHi0MemoryArea(raw: unknown): raw is Hi0MemoryArea {
  return typeof raw === 'string' && MEMORY_AREA_SET.has(raw);
}

export function normalizeHi0MemoryArea(
  raw: unknown,
  fallback: Hi0MemoryArea = 'about',
): Hi0MemoryArea {
  if (typeof raw !== 'string') return fallback;
  const cleaned = stripHiddenMemoryUnicode(raw).trim().toLowerCase();
  return MEMORY_AREA_SET.has(cleaned) ? (cleaned as Hi0MemoryArea) : fallback;
}

export function normalizeHi0MemorySlug(raw: string): string {
  const cleaned = stripHiddenMemoryUnicode(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.slice(0, HI0_MEMORY_MAX_SLUG_CHARS);
}

export function isValidMemoryExpiryIso(raw: string): boolean {
  if (!ISO_DATE_PREFIX_RE.test(raw)) return false;
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return false;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed);
}

const IsoExpirySchema = z
  .string()
  .min(10)
  .max(40)
  .refine(isValidMemoryExpiryIso, { message: 'expiresAt must be a valid ISO-8601 date or timestamp' });

export interface Hi0MemoryEntryDto {
  id: string;
  area: Hi0MemoryArea;
  slug: string;
  body: string;
  supportQuote: string;
  sourceMessageId: string;
  pinned: boolean;
  expiresAt: string | null;
  replacedBySlug: string | null;
  status: Hi0MemoryEntryStatus;
  updatedAt: number;
}

export const Hi0MemoryEntryDtoSchema: z.ZodType<Hi0MemoryEntryDto> = z.object({
  id: z.string().min(1).max(128),
  area: Hi0MemoryAreaSchema,
  slug: z.string().min(1).max(HI0_MEMORY_MAX_SLUG_CHARS),
  body: z.string().min(1).max(HI0_MEMORY_MAX_BODY_CHARS),
  supportQuote: z.string().min(1).max(HI0_MEMORY_MAX_SUPPORT_QUOTE_CHARS),
  sourceMessageId: z.string().min(1).max(128),
  pinned: z.boolean(),
  expiresAt: IsoExpirySchema.nullable(),
  replacedBySlug: z.string().min(1).max(HI0_MEMORY_MAX_SLUG_CHARS).nullable(),
  status: Hi0MemoryEntryStatusSchema,
  updatedAt: z.number().finite().nonnegative(),
});

export interface Hi0PendingMemoryApprovalDto {
  approvalId: string;
  area: Hi0MemoryArea;
  slug: string;
  body: string;
  supportQuote: string;
  sourceMessageId: string;
  sourceChannel: Hi0MemorySourceChannel;
  pinned: boolean;
  expiresAt: string | null;
  reason?: string;
  status: Hi0MemoryApprovalStatus;
  createdAt: number;
  decidedAt?: number | null;
}

export const Hi0PendingMemoryApprovalDtoSchema: z.ZodType<Hi0PendingMemoryApprovalDto> = z.object({
  approvalId: z.string().min(1).max(128),
  area: Hi0MemoryAreaSchema,
  slug: z.string().min(1).max(HI0_MEMORY_MAX_SLUG_CHARS),
  body: z.string().min(1).max(HI0_MEMORY_MAX_BODY_CHARS),
  supportQuote: z.string().min(1).max(HI0_MEMORY_MAX_SUPPORT_QUOTE_CHARS),
  sourceMessageId: z.string().min(1).max(128),
  sourceChannel: Hi0MemorySourceChannelSchema,
  pinned: z.boolean(),
  expiresAt: IsoExpirySchema.nullable(),
  reason: z.string().max(400).optional(),
  status: Hi0MemoryApprovalStatusSchema,
  createdAt: z.number().finite().nonnegative(),
  decidedAt: z.number().finite().nonnegative().nullable().optional(),
});

export interface Hi0MemorySettingsDto {
  sensitiveMemoryEnabled: boolean;
  maxTotalBytes: number;
  frozenSnapshotEnabled: boolean;
}

export const DEFAULT_HI0_MEMORY_SETTINGS: Readonly<Hi0MemorySettingsDto> = Object.freeze({
  sensitiveMemoryEnabled: false,
  maxTotalBytes: HI0_MEMORY_MAX_TOTAL_BYTES,
  frozenSnapshotEnabled: true,
});

export const Hi0MemorySettingsDtoSchema: z.ZodType<Hi0MemorySettingsDto> = z.object({
  sensitiveMemoryEnabled: z.boolean(),
  maxTotalBytes: z.number().int().positive().max(HI0_MEMORY_MAX_TOTAL_BYTES),
  frozenSnapshotEnabled: z.boolean(),
});

export function normalizeHi0MemorySettings(raw: unknown): Hi0MemorySettingsDto {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_HI0_MEMORY_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  const rawMaxBytes =
    typeof obj.maxTotalBytes === 'number' && Number.isFinite(obj.maxTotalBytes)
      ? Math.round(obj.maxTotalBytes)
      : HI0_MEMORY_MAX_TOTAL_BYTES;
  return {
    sensitiveMemoryEnabled: obj.sensitiveMemoryEnabled === true,
    maxTotalBytes: Math.max(1024, Math.min(HI0_MEMORY_MAX_TOTAL_BYTES, rawMaxBytes)),
    frozenSnapshotEnabled: obj.frozenSnapshotEnabled !== false,
  };
}

export interface Hi0MemoryRecallSummaryDto {
  recalledCount: number;
  updateCheckCount: number;
  historySnippetCount: number;
  expandedQuota: boolean;
  precheckHints: string[];
  areasMatched: Hi0MemoryArea[];
  elapsedMs: number;
}

export const Hi0MemoryRecallSummaryDtoSchema: z.ZodType<Hi0MemoryRecallSummaryDto> = z.object({
  recalledCount: z.number().int().nonnegative(),
  updateCheckCount: z.number().int().nonnegative(),
  historySnippetCount: z.number().int().nonnegative(),
  expandedQuota: z.boolean(),
  precheckHints: z.array(z.string().min(1).max(400)).max(32),
  areasMatched: z.array(Hi0MemoryAreaSchema).max(HI0_MEMORY_AREAS.length),
  elapsedMs: z.number().finite().nonnegative(),
});
