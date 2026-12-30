/**
 * Canonical IETF BCP 47 language tags for Hi0 Computer (EN + Simplified Chinese).
 * Uses script subtag (zh-Hans) and pure W3C Autonyms —
 * strictly decoupled from country/region labels and country flags.
 */
export type LocaleId = 'zh-Hans' | 'en';

export interface LocaleOption {
  id: LocaleId;
  /** Pure W3C Autonym — language name in its own native script, never tied to country/flag. */
  autonym: string;
}

export const SUPPORTED_LOCALES: readonly LocaleOption[] = [
  { id: 'zh-Hans', autonym: '简体中文' },
  { id: 'en', autonym: 'English' },
] as const;

export const DEFAULT_LOCALE: LocaleId = 'en';
export const FALLBACK_LOCALE: LocaleId = 'en';

export function normalizeLocale(value: unknown): LocaleId | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/_/g, '-');
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('zh')) return 'zh-Hans';
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  return null;
}

export function detectBrowserLocale(): LocaleId {
  if (typeof navigator === 'undefined') return DEFAULT_LOCALE;
  const candidates: string[] = [];
  if (Array.isArray(navigator.languages)) {
    candidates.push(...navigator.languages);
  }
  if (typeof navigator.language === 'string') {
    candidates.push(navigator.language);
  }
  for (const tag of candidates) {
    const matched = normalizeLocale(tag);
    if (matched) return matched;
  }
  return FALLBACK_LOCALE;
}

export type MessageVars = Record<string, string | number | boolean | null | undefined>;
