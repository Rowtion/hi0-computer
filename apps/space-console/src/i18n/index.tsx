import { useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import zhHans from './locales/zh-Hans';
import en from './locales/en';
import type zhHansSettings from './locales/zh-Hans/settings.json';
import {
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  SUPPORTED_LOCALES,
  detectBrowserLocale,
  normalizeLocale,
  type LocaleId,
  type LocaleOption,
  type MessageDict,
  type MessageVars,
} from './types';
import { detectClientHostOs, type ClientHostOs } from '../lib/host-platform';
import { hubFetch } from '../lib/hub-auth';

export {
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  SUPPORTED_LOCALES,
  detectBrowserLocale,
  normalizeLocale,
  type LocaleId,
  type LocaleOption,
  type MessageDict,
  type MessageVars,
};

export type EagerMessageKey = keyof typeof zhHans;
export type SettingsMessageKey = keyof typeof zhHansSettings;
export type MessageKey = EagerMessageKey;
export type SettingsScopedMessageKey = EagerMessageKey | SettingsMessageKey;
export type I18nNamespace = 'settings';

const STORAGE_KEY = 'hi0.locale';

// Bundle core, desktop, and apps locales statically into the local desktop app so main-desktop
// language switching is instant (0ms) and works 100% offline. Heavy settings dictionaries load
// lazily on demand via loadI18nNamespace('settings') when SettingsModal opens.
const DICTIONARIES: Record<LocaleId, Record<string, string>> = {
  'zh-Hans': { ...zhHans },
  en: { ...en },
};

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
};

type NamespaceLoaderOverride = (
  namespace: I18nNamespace,
  locale: LocaleId,
) => Promise<{ default: Record<string, string> }>;

let namespaceLoaderOverride: NamespaceLoaderOverride | null = null;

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
let localeTransitionSeq = 0;
let pendingLocale: LocaleId | null = null;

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

function collectMissingNamespaces(locale: LocaleId): I18nNamespace[] {
  const missing: I18nNamespace[] = [];
  for (const ns of requestedNamespaces) {
    if (!loadedNamespaces[locale].has(ns)) {
      missing.push(ns);
    }
  }
  return missing;
}

function commitLocaleTransition(
  target: LocaleId,
  options: { writeStorage: boolean },
): void {
  updateSnapshot({ locale: target, loading: false });
  syncEnvironmentLocale(target, options.writeStorage);
}

/**
 * Shared locale-transition helper used by setLocale(), cross-tab storage sync, and
 * host-suggested locale hints. Loads all requested lazy namespaces for `target` before
 * committing `currentSnapshot.locale`, and uses a monotonic request token so an older
 * async namespace load can never overwrite a newer locale selection.
 */
function transitionLocale(
  target: LocaleId,
  options: { writeStorage: boolean },
): Promise<{ locale: LocaleId; committed: boolean }> {
  const token = ++localeTransitionSeq;
  const missing = collectMissingNamespaces(target);
  if (missing.length === 0) {
    pendingLocale = null;
    commitLocaleTransition(target, options);
    return Promise.resolve({ locale: target, committed: true });
  }

  pendingLocale = target;
  return Promise.all(missing.map((ns) => loadI18nNamespace(ns, target)))
    .then(() => {
      if (token !== localeTransitionSeq) {
        return { locale: currentSnapshot.locale, committed: false };
      }
      pendingLocale = null;
      commitLocaleTransition(target, options);
      return { locale: target, committed: true };
    })
    .catch((err) => {
      if (token === localeTransitionSeq) {
        pendingLocale = null;
      }
      throw err;
    });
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
  if (target !== (pendingLocale ?? currentSnapshot.locale)) {
    void transitionLocale(target, { writeStorage: false }).catch(() => {
      // Non-fatal if lazy namespace chunk fails during host hint sync
    });
  }
  return target;
}

export function isI18nNamespaceLoaded(
  namespace: I18nNamespace,
  locale?: LocaleId,
): boolean {
  const target = locale ?? currentSnapshot.locale;
  return loadedNamespaces[target].has(namespace);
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

  const loader = namespaceLoaderOverride
    ? () => namespaceLoaderOverride!(namespace, target)
    : NAMESPACE_LOADERS[namespace]?.[target];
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

export async function preloadLocale(locale: LocaleId): Promise<MessageDict> {
  return DICTIONARIES[locale] ?? DICTIONARIES[FALLBACK_LOCALE];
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

  const { locale: activeLocale, committed } = await transitionLocale(normalized, { writeStorage });

  if (committed && options?.persist) {
    hubPersistedLocale = normalized;
    if (typeof fetch === 'function') {
      void hubFetch('/api/system/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: normalized }),
      }).catch(() => {
        // Non-fatal while booting or offline
      });
    }
  }

  return activeLocale;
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
 * Translate a strongly typed eager message key using the active locale.
 * Fallback order: active locale -> English -> zh-Hans -> key.
 */
export function t(key: EagerMessageKey, vars?: MessageVars, localeOverride?: LocaleId): string {
  const locale = localeOverride ?? currentSnapshot.locale;
  const raw = lookupRaw(key, locale) ?? key;
  return interpolate(raw, vars, locale);
}

/**
 * Translate a key from the lazy `settings` namespace (or an eager key).
 * Callers must ensure the `settings` namespace is loaded via `loadI18nNamespace('settings')`,
 * `useI18nNamespace('settings')`, or `useI18n('settings')`.
 */
export function tSettings(
  key: SettingsScopedMessageKey,
  vars?: MessageVars,
  localeOverride?: LocaleId,
): string {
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

export function formatRelativeTime(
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

export interface I18nContextValue<K extends string = EagerMessageKey> {
  locale: LocaleId;
  loading: boolean;
  locales: readonly LocaleOption[];
  setLocale: (next: LocaleId | string, options?: { persist?: boolean }) => Promise<LocaleId>;
  t: (key: K, vars?: MessageVars) => string;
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

export function useI18n(): I18nContextValue<EagerMessageKey>;
export function useI18n(namespace: 'settings'): I18nContextValue<SettingsScopedMessageKey>;
export function useI18n(
  namespace?: I18nNamespace,
): I18nContextValue<EagerMessageKey> | I18nContextValue<SettingsScopedMessageKey> {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (namespace && !loadedNamespaces[snap.locale].has(namespace)) {
      void loadI18nNamespace(namespace, snap.locale);
    }
  }, [namespace, snap.locale]);

  const boundSetLocale = useCallback(
    (next: LocaleId | string, options?: { persist?: boolean }) => setLocale(next, options),
    [],
  );

  return useMemo<I18nContextValue<SettingsScopedMessageKey>>(
    () => ({
      locale: snap.locale,
      loading: snap.loading,
      locales: SUPPORTED_LOCALES,
      setLocale: boundSetLocale,
      t: (key, vars) => tSettings(key, vars, snap.locale),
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

export function handleLocaleStorageEvent(
  ev: Pick<StorageEvent, 'key' | 'newValue'>,
): Promise<LocaleId | null> {
  if (ev.key !== STORAGE_KEY) return Promise.resolve(null);
  const synced = normalizeLocale(ev.newValue);
  if (!synced || synced === (pendingLocale ?? getLocale())) {
    return Promise.resolve(null);
  }
  return transitionLocale(synced, { writeStorage: false }).then((res) => res.locale);
}

export function __i18nTestHooks(): {
  resetLazyNamespaces: () => void;
  setNamespaceLoader: (override: NamespaceLoaderOverride | null) => void;
} {
  return {
    resetLazyNamespaces: () => {
      requestedNamespaces.clear();
      inflightNamespaceLoads.clear();
      loadedNamespaces.en.clear();
      loadedNamespaces['zh-Hans'].clear();
      DICTIONARIES.en = { ...en };
      DICTIONARIES['zh-Hans'] = { ...zhHans };
      pendingLocale = null;
      localeTransitionSeq += 1;
    },
    setNamespaceLoader: (override) => {
      namespaceLoaderOverride = override;
    },
  };
}

export function I18nProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const initial = getLocale();
    syncEnvironmentLocale(initial, false);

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
      void handleLocaleStorageEvent(ev).catch(() => {
        // Non-fatal if lazy namespace chunk fails during storage sync
      });
    };
    window.addEventListener('storage', onStorage);

    return () => {
      cancelled = true;
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return <>{children}</>;
}
