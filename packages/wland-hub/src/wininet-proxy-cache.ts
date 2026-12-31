import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

const WININET_INTERNET_SETTINGS_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const WININET_PROXY_CACHE_TTL_MS = 5_000;
const WININET_REG_QUERY_TIMEOUT_MS = 1_500;

export interface WindowsWinInetProxySettings {
  proxyEnable: boolean;
  proxyServer: string;
  proxyOverride: string;
}

export interface WindowsWinInetReaderOverrides {
  platform?: NodeJS.Platform;
  readSettings?: (env: NodeJS.ProcessEnv) => WindowsWinInetProxySettings | null;
  readSettingsAsync?: (env: NodeJS.ProcessEnv) => Promise<WindowsWinInetProxySettings | null>;
  now?: () => number;
  ttlMs?: number;
}

interface WinInetProxyCacheEntry {
  settings: WindowsWinInetProxySettings | null;
  expiresAt: number;
}

let winInetProxyCache: WinInetProxyCacheEntry | null = null;
let winInetProxyRefreshInFlight: Promise<WindowsWinInetProxySettings | null> | null = null;
let winInetProxyCacheGeneration = 0;
let winInetReaderOverrides: WindowsWinInetReaderOverrides | null = null;

/**
 * Invalidates the cached WinINET proxy settings and advances the cache generation so any
 * in-flight async registry read cannot repopulate the cleared cache.
 */
export function invalidateWindowsWinInetProxyCache(): void {
  winInetProxyCacheGeneration += 1;
  winInetProxyCache = null;
  winInetProxyRefreshInFlight = null;
}

/**
 * Overrides the Windows WinINET registry reader, platform check, clock, or cache TTL for unit tests.
 * Pass `null` to restore production defaults. Always clears the cached WinINET entry.
 */
export function setWindowsWinInetProxyReaderForTests(
  overrides: WindowsWinInetReaderOverrides | null,
): void {
  winInetReaderOverrides = overrides;
  invalidateWindowsWinInetProxyCache();
}

/**
 * Parses `reg.exe query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"`
 * output into structured WinINET proxy settings.
 */
export function parseWindowsRegQueryOutput(stdout: string): WindowsWinInetProxySettings {
  let proxyEnable = false;
  let proxyServer = '';
  let proxyOverride = '';

  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s+(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_(?:DWORD|SZ|EXPAND_SZ)\s*(.*)$/i.exec(
      rawLine,
    );
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const value = (match[2] ?? '').trim();
    if (key === 'proxyenable') {
      const parsed = Number.parseInt(value, 0);
      proxyEnable = Number.isFinite(parsed) && parsed !== 0;
    } else if (key === 'proxyserver') {
      proxyServer = value;
    } else if (key === 'proxyoverride') {
      proxyOverride = value;
    }
  }

  return { proxyEnable, proxyServer, proxyOverride };
}

function readWindowsWinInetProxyFromRegistryAsync(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WindowsWinInetProxySettings | null> {
  const sysRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows';
  const regExe = win32.join(sysRoot, 'System32', 'reg.exe');
  return new Promise((resolve) => {
    try {
      execFile(
        regExe,
        ['query', WININET_INTERNET_SETTINGS_KEY],
        {
          encoding: 'utf8',
          timeout: WININET_REG_QUERY_TIMEOUT_MS,
          windowsHide: true,
        },
        (error, stdout) => {
          if (error || typeof stdout !== 'string') {
            resolve(null);
            return;
          }
          try {
            resolve(parseWindowsRegQueryOutput(stdout));
          } catch {
            resolve(null);
          }
        },
      );
    } catch {
      resolve(null);
    }
  });
}

function startWinInetProxyRefresh(
  env: NodeJS.ProcessEnv,
): Promise<WindowsWinInetProxySettings | null> {
  if (winInetProxyRefreshInFlight) {
    return winInetProxyRefreshInFlight;
  }
  const generation = winInetProxyCacheGeneration;
  const now = winInetReaderOverrides?.now ?? Date.now;
  const ttlMs = winInetReaderOverrides?.ttlMs ?? WININET_PROXY_CACHE_TTL_MS;
  const syncOverride = winInetReaderOverrides?.readSettings;
  const asyncReader =
    winInetReaderOverrides?.readSettingsAsync ??
    (syncOverride
      ? async (targetEnv: NodeJS.ProcessEnv) => syncOverride(targetEnv)
      : readWindowsWinInetProxyFromRegistryAsync);

  const refreshPromise = (async (): Promise<WindowsWinInetProxySettings | null> => {
    let settings: WindowsWinInetProxySettings | null = null;
    try {
      settings = await asyncReader(env);
    } catch {
      settings = null;
    }
    if (generation === winInetProxyCacheGeneration) {
      winInetProxyCache = {
        settings,
        expiresAt: now() + Math.max(0, ttlMs),
      };
    }
    return settings;
  })();

  winInetProxyRefreshInFlight = refreshPromise;
  void refreshPromise.finally(() => {
    if (winInetProxyRefreshInFlight === refreshPromise) {
      winInetProxyRefreshInFlight = null;
    }
  });
  return refreshPromise;
}

export async function getCachedWindowsWinInetProxySettingsAsync(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WindowsWinInetProxySettings | null> {
  const effectivePlatform = winInetReaderOverrides?.platform ?? process.platform;
  if (effectivePlatform !== 'win32') {
    return null;
  }
  const now = winInetReaderOverrides?.now ?? Date.now;
  const currentTime = now();
  if (winInetProxyCache) {
    if (currentTime < winInetProxyCache.expiresAt) {
      return winInetProxyCache.settings;
    }
    // Stale-while-revalidate: return cached value immediately and coalesce a background refresh.
    void startWinInetProxyRefresh(env);
    return winInetProxyCache.settings;
  }
  // Cold cache: await the single-flight async read so the first request honors active system proxies.
  return startWinInetProxyRefresh(env);
}

export async function hasActiveWindowsWinInetProxyAsync(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const settings = await getCachedWindowsWinInetProxySettingsAsync(env);
  return Boolean(settings && settings.proxyEnable && settings.proxyServer.trim());
}

export function getCachedWindowsWinInetProxySettings(
  env: NodeJS.ProcessEnv = process.env,
): WindowsWinInetProxySettings | null {
  const effectivePlatform = winInetReaderOverrides?.platform ?? process.platform;
  if (effectivePlatform !== 'win32') {
    return null;
  }
  const now = winInetReaderOverrides?.now ?? Date.now;
  const ttlMs = winInetReaderOverrides?.ttlMs ?? WININET_PROXY_CACHE_TTL_MS;
  const currentTime = now();
  if (winInetProxyCache && currentTime < winInetProxyCache.expiresAt) {
    return winInetProxyCache.settings;
  }
  // Preserve synchronous test override hook behavior when `readSettings` is explicitly supplied.
  if (winInetReaderOverrides?.readSettings && !winInetReaderOverrides.readSettingsAsync) {
    let settings: WindowsWinInetProxySettings | null = null;
    try {
      settings = winInetReaderOverrides.readSettings(env);
    } catch {
      settings = null;
    }
    winInetProxyCache = {
      settings,
      expiresAt: currentTime + Math.max(0, ttlMs),
    };
    return settings;
  }
  // Never block the event loop with synchronous registry queries in production; warm or refresh asynchronously.
  void startWinInetProxyRefresh(env);
  return winInetProxyCache ? winInetProxyCache.settings : null;
}

/**
 * Translates Windows WinINET `ProxyOverride` rules (semicolon-separated, with optional scheme
 * prefixes and `<local>`) into a comma-separated bypass list compatible with `isNoProxyMatch`.
 */
export function translateWindowsProxyOverride(proxyOverrideRaw?: string | null): string {
  if (!proxyOverrideRaw || !proxyOverrideRaw.trim()) return '';
  const entries: string[] = [];
  for (const rawPart of proxyOverrideRaw.split(/[;,]/)) {
    let part = rawPart.trim();
    if (!part) continue;
    if (part.toLowerCase() === '<local>') {
      entries.push('<local>');
      continue;
    }
    part = part.replace(/^(?:https?|wss?|ftp):\/\//i, '');
    part = part.replace(/\/\*?$/, '').trim();
    if (part) {
      entries.push(part);
    }
  }
  return entries.join(',');
}

function parseHttpOrHttpsProxyUrl(rawProxy: string): string | null {
  const trimmed = rawProxy.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let proxyParsed: URL;
  try {
    proxyParsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (
    (proxyParsed.protocol !== 'http:' && proxyParsed.protocol !== 'https:') ||
    !proxyParsed.hostname
  ) {
    return null;
  }
  return proxyParsed.toString();
}

export function parseWindowsProxyServerForScheme(
  proxyServerRaw: string,
  isSecure: boolean,
): string | null {
  const trimmed = proxyServerRaw.trim();
  if (!trimmed) return null;

  const parts = trimmed
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;

  const isPerScheme = parts.some((part) => /^[a-z][a-z0-9+.-]*=/i.test(part));
  if (isPerScheme) {
    const targetScheme = isSecure ? 'https' : 'http';
    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx <= 0) continue;
      const scheme = part.slice(0, eqIdx).trim().toLowerCase();
      const endpoint = part.slice(eqIdx + 1).trim();
      if (scheme === targetScheme && endpoint) {
        return parseHttpOrHttpsProxyUrl(endpoint);
      }
    }
    return null;
  }

  return parseHttpOrHttpsProxyUrl(parts[0]!);
}
