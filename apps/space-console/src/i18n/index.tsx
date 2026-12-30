import { useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import type zhHans from './locales/zh-Hans';
import type zhHansArtifacts from './locales/zh-Hans/artifacts.json';
import type zhHansSettings from './locales/zh-Hans/settings.json';
import {
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  SUPPORTED_LOCALES,
  detectBrowserLocale,
  normalizeLocale,
  type LocaleId,
  type LocaleOption,
  type MessageVars,
} from './types';
import { detectClientHostOs, type ClientHostOs } from '../lib/host-platform';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';

export {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  normalizeLocale,
  type LocaleId,
  type MessageVars,
};

export type MessageKey = keyof typeof zhHans | keyof typeof zhHansSettings | keyof typeof zhHansArtifacts;
export type I18nNamespace = 'settings' | 'artifacts';

const STORAGE_KEY = 'hi0.locale';

// Base locale catalogs (core, desktop, apps) load dynamically on demand so cold start only
// downloads the active locale, while heavy settings/artifacts namespaces remain lazy via
// loadI18nNamespace().
const DICTIONARIES: Record<LocaleId, Record<string, string>> = {
  'zh-Hans': {},
  en: {},
};

const loadedLocales = new Set<LocaleId>();
const inflightLocaleLoads = new Map<LocaleId, Promise<void>>();

const LOCALE_LOADERS: Record<LocaleId, () => Promise<{ default: Record<string, string> }>> = {
  'zh-Hans': () => import('./locales/zh-Hans'),
  en: () => import('./locales/en'),
};

const BASE_LOCALE_FILES = ['core.json', 'desktop.json', 'apps.json'] as const;

function hydrateLocaleSyncInNode(locale: LocaleId): void {
  if (loadedLocales.has(locale)) return;
  const getBuiltinModule = (
    globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }
  ).process?.getBuiltinModule;
  if (typeof getBuiltinModule !== 'function') return;
  try {
    const fs = getBuiltinModule('node:fs') as {
      readFileSync: (path: string, enc: 'utf8') => string;
    };
    const path = getBuiltinModule('node:path') as {
      dirname: (p: string) => string;
      join: (...parts: string[]) => string;
    };
    const url = getBuiltinModule('node:url') as {
      fileURLToPath: (u: string) => string;
    };
    const localeDir = path.join(path.dirname(url.fileURLToPath(import.meta.url)), 'locales', locale);
    for (const file of BASE_LOCALE_FILES) {
      const parsed = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8')) as Record<
        string,
        string
      >;
      Object.assign(DICTIONARIES[locale], parsed);
    }
    loadedLocales.add(locale);
  } catch {
    // Non-fatal outside Node source tree
  }
}

export async function loadLocale(locale?: LocaleId): Promise<void> {
  const target = locale ?? currentSnapshot.locale;
  if (loadedLocales.has(target)) return;

  const existing = inflightLocaleLoads.get(target);
  if (existing) return existing;

  const loader = LOCALE_LOADERS[target];
  if (!loader) return;

  const promise = loader()
    .then((mod) => {
      const dict = mod.default;
      if (dict && typeof dict === 'object') {
        Object.assign(DICTIONARIES[target], dict);
      }
      loadedLocales.add(target);
      updateSnapshot({});
    })
    .finally(() => {
      inflightLocaleLoads.delete(target);
    });

  inflightLocaleLoads.set(target, promise);
  return promise;
}

const loadedNamespaces: Record<LocaleId, Set<I18nNamespace>> = {
  'zh-Hans': new Set(),
  en: new Set(),
};

const requestedNamespaces = new Set<I18nNamespace>();
const inflightNamespaceLoads = new Map<string, Promise<void>>();

const NAMESPACE_LOADERS: Record<
  I18nNamespace,
  Record<LocaleId, () => Promise<{ default: Record<string, string> }>>
> = {
  settings: {
    en: () => import('./locales/en/settings.json'),
    'zh-Hans': () => import('./locales/zh-Hans/settings.json'),
  },
  artifacts: {
    en: () => import('./locales/en/artifacts.json'),
    'zh-Hans': () => import('./locales/zh-Hans/artifacts.json'),
  },
};

const pluralRulesCache = new Map<LocaleId, Intl.PluralRules>();

interface I18nSnapshot {
  locale: LocaleId;
  version: number;
  loading: boolean;
}

function readStoredLocale(): LocaleId | null {
  if (typeof window === 'undefined') return null;
  try {
    return normalizeLocale(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

function resolveInitialLocale(): LocaleId {
  const stored = readStoredLocale();
  if (stored) return stored;
  return detectBrowserLocale();
}

let hubPersistedLocale: LocaleId | null = null;

let currentSnapshot: I18nSnapshot = {
  locale: resolveInitialLocale(),
  version: 0,
  loading: false,
};

const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function updateSnapshot(patch: Partial<I18nSnapshot>): void {
  currentSnapshot = {
    ...currentSnapshot,
    ...patch,
    version: currentSnapshot.version + 1,
  };
  emitChange();
}

function syncEnvironmentLocale(locale: LocaleId, writeStorage = true): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
  if (typeof window !== 'undefined') {
    if (writeStorage) {
      try {
        window.localStorage.setItem(STORAGE_KEY, locale);
      } catch {
        // Ignore storage errors
      }
    }
    try {
      const nativeBridge = (window as Window & { hi0Native?: { setLocale?: (loc: string) => void } }).hi0Native;
      nativeBridge?.setLocale?.(locale);
    } catch {
      // Non-fatal if shell bridge does not support setLocale
    }
  }
}

/**
 * Decide whether an IDE/MCP host-supplied locale hint (e.g. `?locale=en` or `hi0-mcp-host-context`)
 * should apply. Never overrides an explicit user-saved or Hub-persisted Hi0 locale, and never lets
 * an English-only host IDE fallback clobber a Chinese browser/OS environment before preferences save.
 */
export function shouldApplyHostSuggestedLocale(opts: {
  suggestedLocale: string | null | undefined;
  hasStoredLocale: boolean;
  hasHubPersistedLocale: boolean;
  browserLocale?: LocaleId | null;
}): LocaleId | null {
  const normalized = normalizeLocale(opts.suggestedLocale);
  if (!normalized) return null;
  if (opts.hasHubPersistedLocale || opts.hasStoredLocale) {
    return null;
  }
  if (normalized === 'en' && opts.browserLocale === 'zh-Hans') {
    return null;
  }
  return normalized;
}

/**
 * Apply a host-supplied locale hint in MCP embed mode without writing to `localStorage` or
 * overriding explicit Hi0 user/Hub language preferences.
 */
export function applyHostSuggestedLocale(rawLocale: string | null | undefined): LocaleId | null {
  const target = shouldApplyHostSuggestedLocale({
    suggestedLocale: rawLocale,
    hasStoredLocale: readStoredLocale() !== null,
    hasHubPersistedLocale: hubPersistedLocale !== null,
    browserLocale: detectBrowserLocale(),
  });
  if (!target) return null;
  if (target !== currentSnapshot.locale) {
    const needsLoad = !loadedLocales.has(target);
    updateSnapshot({ locale: target, loading: needsLoad });
    syncEnvironmentLocale(target, false);
    const pendingLoads: Promise<void>[] = [];
    if (needsLoad) {
      pendingLoads.push(loadLocale(target));
    }
    for (const ns of requestedNamespaces) {
      if (!loadedNamespaces[target].has(ns)) {
        pendingLoads.push(loadI18nNamespace(ns, target));
      }
    }
    if (pendingLoads.length > 0) {
      void Promise.all(pendingLoads)
        .catch(() => undefined)
        .finally(() => {
          if (currentSnapshot.locale === target && currentSnapshot.loading) {
            updateSnapshot({ loading: false });
          }
        });
    }
  }
  return target;
}

export async function loadI18nNamespace(
  namespace: I18nNamespace,
  locale?: LocaleId,
): Promise<void> {
  requestedNamespaces.add(namespace);
  const target = locale ?? currentSnapshot.locale;
  if (loadedNamespaces[target].has(namespace)) return;

  const cacheKey = `${target}:${namespace}`;
  const existing = inflightNamespaceLoads.get(cacheKey);
  if (existing) return existing;

  const loader = NAMESPACE_LOADERS[namespace]?.[target];
  if (!loader) return;

  const promise = loader()
    .then((mod) => {
      const dict = mod.default;
      if (dict && typeof dict === 'object') {
        Object.assign(DICTIONARIES[target], dict);
      }
      loadedNamespaces[target].add(namespace);
      updateSnapshot({});
    })
    .finally(() => {
      inflightNamespaceLoads.delete(cacheKey);
    });

  inflightNamespaceLoads.set(cacheKey, promise);
  return promise;
}

export function useI18nNamespace(namespace: I18nNamespace): boolean {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const loaded = loadedNamespaces[snap.locale].has(namespace);

  useEffect(() => {
    if (!loadedNamespaces[snap.locale].has(namespace)) {
      void loadI18nNamespace(namespace, snap.locale);
    }
  }, [namespace, snap.locale]);

  return loaded;
}

export function getLocale(): LocaleId {
  return currentSnapshot.locale;
}

export async function setLocale(
  next: LocaleId | string,
  options?: { persist?: boolean; syncStorage?: boolean },
): Promise<LocaleId> {
  const normalized = normalizeLocale(next) ?? DEFAULT_LOCALE;
  const writeStorage = options?.syncStorage ?? true;

  const pendingLoads: Promise<void>[] = [];
  if (!loadedLocales.has(normalized)) {
    hydrateLocaleSyncInNode(normalized);
  }
  if (!loadedLocales.has(normalized)) {
    pendingLoads.push(loadLocale(normalized));
  }
  if (requestedNamespaces.size > 0) {
    for (const ns of requestedNamespaces) {
      if (!loadedNamespaces[normalized].has(ns)) {
        pendingLoads.push(loadI18nNamespace(ns, normalized));
      }
    }
  }
  if (pendingLoads.length > 0) {
    await Promise.all(pendingLoads);
  }

  updateSnapshot({ locale: normalized, loading: false });
  syncEnvironmentLocale(normalized, writeStorage);

  if (options?.persist) {
    hubPersistedLocale = normalized;
    if (typeof fetch === 'function') {
      void hubMutate('/api/system/preferences', {
        method: 'PUT',
        json: { language: normalized },
      });
    }
  }

  return normalized;
}

const WIN_EXPLORER_LABEL: Record<LocaleId, string> = {
  'zh-Hans': '文件资源管理器',
  en: 'File Explorer',
};

const LINUX_FOLDER_LABEL: Record<LocaleId, string> = {
  'zh-Hans': '文件夹',
  en: 'Folder',
};

export function adaptTextForHostOs(
  text: string,
  locale: LocaleId,
  hostOsOverride?: ClientHostOs,
): string {
  const hostOs = hostOsOverride ?? detectClientHostOs();
  if (hostOs === 'macos') return text;
  let out = text;
  if (out.includes('⇧⌘')) {
    out = out.replace(/⇧⌘/g, 'Ctrl+Shift+');
  }
  if (out.includes('⌘')) {
    out = out.replace(/⌘/g, 'Ctrl+');
  }
  if (out.includes('访达') || out.includes('Finder')) {
    const fileManager =
      hostOs === 'windows'
        ? WIN_EXPLORER_LABEL[locale] ?? 'File Explorer'
        : LINUX_FOLDER_LABEL[locale] ?? 'Folder';
    out = out.replace(/访达|Finder/g, fileManager);
  }
  if (out.includes('macOS 钥匙串') || out.includes('macOS Keychain')) {
    if (hostOs === 'windows') {
      out = out
        .replace(/macOS 钥匙串/g, 'Windows 凭据保护')
        .replace(/macOS Keychain/g, 'Windows DPAPI');
    } else {
      out = out
        .replace(/macOS 钥匙串/g, '系统凭据存储')
        .replace(/macOS Keychain/g, 'System Keyring');
    }
  }
  return out;
}

function interpolate(template: string, vars?: MessageVars, locale: LocaleId = DEFAULT_LOCALE): string {
  const rendered = !vars
    ? template
    : template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
        const val = vars[name];
        return val === undefined || val === null ? '' : String(val);
      });
  return adaptTextForHostOs(rendered, locale);
}

function lookupRaw(key: string, locale: LocaleId): string | undefined {
  if (!loadedLocales.has(locale)) {
    hydrateLocaleSyncInNode(locale);
  }
  const primary = DICTIONARIES[locale];
  if (primary && Object.prototype.hasOwnProperty.call(primary, key)) {
    return primary[key];
  }
  const fallbackEn = DICTIONARIES[FALLBACK_LOCALE];
  if (fallbackEn && Object.prototype.hasOwnProperty.call(fallbackEn, key)) {
    return fallbackEn[key];
  }
  const fallbackZh = DICTIONARIES[DEFAULT_LOCALE];
  if (fallbackZh && Object.prototype.hasOwnProperty.call(fallbackZh, key)) {
    return fallbackZh[key];
  }
  return undefined;
}

/**
 * Translate a strongly typed message key using the active locale.
 * Fallback order: active locale -> English -> zh-Hans -> key.
 */
export function t(key: MessageKey, vars?: MessageVars, localeOverride?: LocaleId): string {
  const locale = localeOverride ?? currentSnapshot.locale;
  const raw = lookupRaw(key, locale) ?? key;
  return interpolate(raw, vars, locale);
}

/**
 * Translate a dynamic string key (for catalog/record keys) with fallback text.
 */
export function tDynamic(key: string, fallback: string, vars?: MessageVars, localeOverride?: LocaleId): string {
  const locale = localeOverride ?? currentSnapshot.locale;
  const raw = lookupRaw(key, locale) ?? fallback;
  return interpolate(raw, vars, locale);
}

function getPluralRules(locale: LocaleId): Intl.PluralRules {
  let cached = pluralRulesCache.get(locale);
  if (!cached) {
    cached = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, cached);
  }
  return cached;
}

/**
 * Plural-aware translation powered by native Intl.PluralRules (supports Russian one/few/many/other, etc.).
 * Looks up `${baseKey}_${category}`, then `${baseKey}_other`, then `${baseKey}`.
 */
export function tp(
  baseKey: string,
  count: number,
  vars?: MessageVars,
  localeOverride?: LocaleId,
): string {
  const locale = localeOverride ?? currentSnapshot.locale;
  const category = getPluralRules(locale).select(count);
  const raw =
    lookupRaw(`${baseKey}_${category}`, locale) ??
    lookupRaw(`${baseKey}_other`, locale) ??
    lookupRaw(baseKey, locale) ??
    baseKey;
  return interpolate(raw, { count, ...vars }, locale);
}

export function formatDate(
  value: Date | number,
  options?: Intl.DateTimeFormatOptions,
  localeOverride?: LocaleId,
): string {
  const locale = localeOverride ?? currentSnapshot.locale;
  try {
    return new Intl.DateTimeFormat(locale, options).format(value);
  } catch {
    return new Date(value).toLocaleDateString();
  }
}

export function formatTime(
  value: Date | number,
  options?: Intl.DateTimeFormatOptions,
  localeOverride?: LocaleId,
): string {
  const locale = localeOverride ?? currentSnapshot.locale;
  try {
    return new Intl.DateTimeFormat(locale, options ?? { hour: '2-digit', minute: '2-digit' }).format(value);
  } catch {
    return new Date(value).toLocaleTimeString();
  }
}

export function formatNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  localeOverride?: LocaleId,
): string {
  const locale = localeOverride ?? currentSnapshot.locale;
  try {
    return new Intl.NumberFormat(locale, options).format(value);
  } catch {
    return String(value);
  }
}

export function formatDuration(
  ms: number | undefined,
  options?: { running?: boolean },
  localeOverride?: LocaleId,
): string {
  const running = Boolean(options?.running);
  const locale = localeOverride ?? currentSnapshot.locale;
  const formatUnit = (value: number, unit: 'millisecond' | 'second' | 'minute', fractionDigits = 0): string =>
    formatNumber(
      value,
      {
        style: 'unit',
        unit,
        unitDisplay: 'narrow',
        minimumFractionDigits: fractionDigits,
        maximumFractionDigits: fractionDigits,
      },
      locale,
    );

  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    return running ? formatUnit(0, 'second', 1) : '';
  }
  if (running && ms < 100) {
    return formatUnit(0, 'second', 1);
  }
  if (ms < 1000) {
    return running
      ? formatUnit(ms / 1000, 'second', 1)
      : formatUnit(Math.max(1, Math.round(ms)), 'millisecond', 0);
  }
  const sec = ms / 1000;
  if (sec < 60) {
    return formatUnit(sec, 'second', 1);
  }
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  if (rem === 60) {
    return `${formatUnit(min + 1, 'minute', 0)} ${formatUnit(0, 'second', 0)}`;
  }
  return `${formatUnit(min, 'minute', 0)} ${formatUnit(rem, 'second', 0)}`;
}

function formatRelativeTime(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  options?: Intl.RelativeTimeFormatOptions,
  localeOverride?: LocaleId,
): string {
  const locale = localeOverride ?? currentSnapshot.locale;
  try {
    return new Intl.RelativeTimeFormat(locale, options ?? { numeric: 'auto' }).format(value, unit);
  } catch {
    return `${value} ${unit}`;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): I18nSnapshot {
  return currentSnapshot;
}

export interface I18nContextValue {
  locale: LocaleId;
  loading: boolean;
  locales: readonly LocaleOption[];
  setLocale: (next: LocaleId | string, options?: { persist?: boolean }) => Promise<LocaleId>;
  t: (key: MessageKey, vars?: MessageVars) => string;
  tDynamic: (key: string, fallback: string, vars?: MessageVars) => string;
  tp: (baseKey: string, count: number, vars?: MessageVars) => string;
  formatDate: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
  formatTime: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  formatDuration: (ms: number | undefined, options?: { running?: boolean }) => string;
  formatRelativeTime: (
    value: number,
    unit: Intl.RelativeTimeFormatUnit,
    options?: Intl.RelativeTimeFormatOptions,
  ) => string;
}

export function useI18n(): I18nContextValue {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const boundSetLocale = useCallback(
    (next: LocaleId | string, options?: { persist?: boolean }) => setLocale(next, options),
    [],
  );

  return useMemo<I18nContextValue>(
    () => ({
      locale: snap.locale,
      loading: snap.loading,
      locales: SUPPORTED_LOCALES,
      setLocale: boundSetLocale,
      t: (key, vars) => t(key, vars, snap.locale),
      tDynamic: (key, fallback, vars) => tDynamic(key, fallback, vars, snap.locale),
      tp: (baseKey, count, vars) => tp(baseKey, count, vars, snap.locale),
      formatDate: (value, options) => formatDate(value, options, snap.locale),
      formatTime: (value, options) => formatTime(value, options, snap.locale),
      formatNumber: (value, options) => formatNumber(value, options, snap.locale),
      formatDuration: (ms, options) => formatDuration(ms, options, snap.locale),
      formatRelativeTime: (value, unit, options) => formatRelativeTime(value, unit, options, snap.locale),
    }),
    [snap.locale, snap.loading, snap.version, boundSetLocale],
  );
}

export function I18nProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const initial = getLocale();
    syncEnvironmentLocale(initial, false);
    if (!loadedLocales.has(initial)) {
      void loadLocale(initial);
    }

    let cancelled = false;
    void hubFetch('/api/system/preferences', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; persisted?: boolean; preferences?: { language?: string } } | null) => {
        if (cancelled || !data?.ok || data.persisted === false) return;
        const serverLocale = normalizeLocale(data.preferences?.language);
        if (serverLocale) {
          hubPersistedLocale = serverLocale;
          if (serverLocale !== getLocale()) {
            void setLocale(serverLocale, { persist: false, syncStorage: true });
          } else {
            syncEnvironmentLocale(serverLocale, true);
          }
        }
      })
      .catch(() => {
        // Ignore while booting
      });

    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== STORAGE_KEY) return;
      const synced = normalizeLocale(ev.newValue);
      if (synced && synced !== getLocale()) {
        void setLocale(synced, { persist: false, syncStorage: false });
      }
    };
    window.addEventListener('storage', onStorage);

    return () => {
      cancelled = true;
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return <>{children}</>;
}
