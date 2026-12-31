import { execFile } from 'node:child_process';
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { LiveVoiceModel } from '@hi0/protocol';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import { sendApiError } from '../api-error.js';
import type { MacAppUpdater } from '../app-updater.js';
import type { ArtifactService } from '../artifacts/artifact-service.js';
import type { HostConnectorVault } from '../connectors/connector-vault.js';
import type { DevPortProxyManager } from '../dev-port-proxy.js';
import type { HostEgressProxy } from '../egress-proxy.js';
import { runDoctor, type DoctorReport, type Hi0CliDeps } from '../hi0-cli.js';
import type { ManagedAgentHost } from '../managed-agent-host.js';
import {
  normalizeAllowedDomains,
  normalizeNetworkEgressMode,
  type NetworkEgressApplyStatus,
  type NetworkEgressMode,
  type NetworkEgressPolicy,
} from '../network-egress.js';
import { openExternalUrlOnHost, resolvePlatformLogsDir } from '../platform.js';
import {
  DEFAULT_PROXY_BYPASS,
  redactProxyCredentials,
  testProxyConnection,
  validateProxyUrl,
  type ProxyConnectionTestResult,
  type RuntimeProxyMode,
  type TestProxyConnectionOptions,
} from '../proxy-fetch.js';
import { redactSecretText, redactStructuredValue } from '../redaction.js';
import type { RuntimeBootstrapManager } from '../runtime-bootstrap.js';
import type { ShadowCompositor } from '../shadow-compositor.js';
import type { SpaceConfigManager, SpaceState } from '../space-config.js';
import {
  executeUninstall,
  inspectUninstallPlan,
  type UninstallerDeps,
  type UninstallOptions,
} from '../uninstaller.js';
import {
  checkForHi0Update,
  CURRENT_HI0_VERSION,
  DEFAULT_RELEASES_PAGE_URL,
  parseAllowedExternalHostUrl,
} from '../update-checker.js';
import type { VmStatus } from '../vm-driver.js';
import {
  exportWorkspaceBackupArchive,
  getWorkspaceBackupSummary,
  inspectWorkspaceBackupArchive,
  MAX_BACKUP_ARCHIVE_BYTES,
  restoreWorkspaceBackupArchive,
  WorkspaceBackupError,
  type WorkspaceBackupDeps,
} from '../workspace-backup.js';

const execFileAsync = promisify(execFile);

const MAX_WALLPAPER_BYTES = 35 * 1024 * 1024;
const DEFAULT_BINARY_BODY_TIMEOUT_MS = 60_000;
const DOCTOR_TIMEOUT_MS = 12_000;
const SUPPORT_BUNDLE_LOG_FILES = ['hi0-shell.log', 'hi0-hub.log'] as const;
const MAX_SUPPORT_LOG_TAIL_BYTES = 64 * 1024;

interface SupportBundleLogEntry {
  file: string;
  available: boolean;
  truncated?: boolean;
  bytesRead?: number;
  totalBytes?: number;
  tail: string | null;
  note?: string;
}

function anonymizeSupportBundleText(text: string, homeDir?: string): string {
  let out = redactSecretText(text);
  const candidateHomes = [homeDir?.trim(), homedir().trim()].filter(
    (h): h is string => Boolean(h && h.length > 1 && h !== '/'),
  );
  for (const h of candidateHomes) {
    const clean = h.replace(/[\\/]+$/, '');
    if (clean.length > 1) {
      out = out.split(clean).join('~');
    }
  }
  out = out
    .replace(/\/Users\/[^/\s"']+(?=\/|$)/g, '~')
    .replace(/\/home\/[^/\s"']+(?=\/|$)/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+(?=\\|$)/g, '%USERPROFILE%');
  return out;
}

function readRedactedLogTail(
  logsDir: string,
  fileName: string,
  homeDir?: string,
): SupportBundleLogEntry {
  const filePath = join(logsDir, fileName);
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return {
        file: fileName,
        available: false,
        tail: null,
        note: `${fileName} is not a regular file`,
      };
    }
    const totalBytes = st.size;
    const readLen = Math.min(totalBytes, MAX_SUPPORT_LOG_TAIL_BYTES);
    const startOffset = Math.max(0, totalBytes - readLen);
    const truncated = startOffset > 0;
    let rawText = '';
    if (readLen > 0) {
      fd = openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(readLen);
      let filled = 0;
      while (filled < readLen) {
        const n = readSync(fd, buf, filled, readLen - filled, startOffset + filled);
        if (n <= 0) break;
        filled += n;
      }
      rawText = buf.subarray(0, filled).toString('utf8');
      if (truncated) {
        const firstNewline = rawText.indexOf('\n');
        if (firstNewline >= 0 && firstNewline < rawText.length - 1) {
          rawText = rawText.slice(firstNewline + 1);
        }
      }
    }
    return {
      file: fileName,
      available: true,
      truncated,
      bytesRead: readLen,
      totalBytes,
      tail: anonymizeSupportBundleText(rawText, homeDir),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const note =
      code === 'ENOENT'
        ? `${fileName} not found in logs directory`
        : `${fileName} unavailable (${code || 'read error'})`;
    return {
      file: fileName,
      available: false,
      tail: null,
      note,
    };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}
const WALLPAPER_MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.gif': 'image/gif',
};
const WALLPAPER_EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/gif': '.gif',
};

/**
 * Inspect leading magic bytes of an uploaded wallpaper payload so spoofed HTML/SVG/JS
 * payloads declared as `image/*` are rejected before touching disk.
 */
export function detectWallpaperImageMime(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: GIF87a / GIF89a
  const gifSig = buf.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  // ISOBMFF (AVIF / HEIC): bytes 4..8 === 'ftyp', brand at bytes 8..12 (or compatible brands)
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const majorBrand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    const boxSize = Math.min(buf.length, Math.max(12, buf.readUInt32BE(0)));
    const brands = new Set<string>([majorBrand]);
    for (let off = 16; off + 4 <= boxSize && off < 64; off += 4) {
      brands.add(buf.subarray(off, off + 4).toString('ascii').toLowerCase());
    }
    if (brands.has('avif') || brands.has('avis')) {
      return 'image/avif';
    }
    if (
      brands.has('heic') ||
      brands.has('heix') ||
      brands.has('hevc') ||
      brands.has('hevx') ||
      brands.has('mif1') ||
      brands.has('msf1')
    ) {
      return 'image/heic';
    }
  }
  return null;
}

function findCurrentWallpaper(wallpaperDir: string | null): {
  path: string;
  mime: string;
  mtimeMs: number;
} | null {
  if (!wallpaperDir || !existsSync(wallpaperDir)) return null;
  for (const name of readdirSync(wallpaperDir)) {
    if (!/^current\.(jpg|jpeg|png|webp|avif|heic|gif)$/i.test(name)) continue;
    const ext = extname(name).toLowerCase();
    const mime = WALLPAPER_MIME_BY_EXT[ext];
    if (!mime) continue;
    const full = join(wallpaperDir, name);
    const st = statSync(full);
    if (st.isFile()) {
      return { path: full, mime, mtimeMs: st.mtimeMs };
    }
  }
  return null;
}

function clearWallpapers(wallpaperDir: string): void {
  if (!existsSync(wallpaperDir)) return;
  for (const name of readdirSync(wallpaperDir)) {
    if (/^current\.(jpg|jpeg|png|webp|avif|heic|gif)$/i.test(name)) {
      unlinkSync(join(wallpaperDir, name));
    }
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Payload exceeds maximum size');
  }
}

class RequestTimeoutError extends Error {
  constructor() {
    super('Upload timed out before completing');
  }
}

function readBinaryBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = DEFAULT_BINARY_BODY_TIMEOUT_MS,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.pause();
      reject(err);
    };

    const resetTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          fail(new RequestTimeoutError());
        }, timeoutMs);
        timer.unref?.();
      }
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      resetTimer();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        fail(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onAborted = () => {
      fail(new Error('Upload stream aborted'));
    };

    const onClose = () => {
      if (!settled) {
        fail(new Error('Upload stream closed prematurely'));
      }
    };

    resetTimer();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

export type OnboardingSceneId = 'office' | 'dev' | 'research' | 'creative3d';

export interface SharedWallpaperPhoto {
  id: string;
  author: string;
  src: string;
  w: number;
  h: number;
}

export type SharedWallpaperSelection =
  | { kind: 'random' }
  | { kind: 'preset'; id: string }
  | { kind: 'photo'; photo: SharedWallpaperPhoto }
  | { kind: 'custom' };

export interface SharedWallpaperState {
  selection: SharedWallpaperSelection;
  activePhoto?: SharedWallpaperPhoto | null;
  fallbackPresetId?: string | null;
  updatedAt: number;
}

const VALID_BUILTIN_WALLPAPER_IDS = new Set([
  'abyss-sea',
  'alpine-mist',
  'amber-dusk',
  'forest-veil',
  'paper-morning',
  'glacier-silk',
  'solid-light',
  'solid-dark',
]);

function normalizeSharedWallpaperPhoto(raw: unknown): SharedWallpaperPhoto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 64) : '';
  const author = typeof obj.author === 'string' ? obj.author.trim().slice(0, 120) : '';
  const src = typeof obj.src === 'string' ? obj.src.trim().slice(0, 120) : '';
  const w = typeof obj.w === 'number' && Number.isFinite(obj.w) && obj.w > 0 ? Math.round(obj.w) : 0;
  const h = typeof obj.h === 'number' && Number.isFinite(obj.h) && obj.h > 0 ? Math.round(obj.h) : 0;
  if (!id || !author || !src || w <= 0 || h <= 0) return null;
  return { id, author, src, w, h };
}

export function normalizeSharedWallpaperState(raw: unknown): SharedWallpaperState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const sel = obj.selection;
  if (!sel || typeof sel !== 'object' || Array.isArray(sel)) return null;
  const selObj = sel as Record<string, unknown>;
  const kind = selObj.kind;
  let selection: SharedWallpaperSelection | null = null;
  if (kind === 'random') {
    selection = { kind: 'random' };
  } else if (kind === 'custom') {
    selection = { kind: 'custom' };
  } else if (kind === 'preset' && typeof selObj.id === 'string' && VALID_BUILTIN_WALLPAPER_IDS.has(selObj.id)) {
    selection = { kind: 'preset', id: selObj.id };
  } else if (kind === 'photo') {
    const photo = normalizeSharedWallpaperPhoto(selObj.photo);
    if (photo) selection = { kind: 'photo', photo };
  }
  if (!selection) return null;
  const activePhoto = normalizeSharedWallpaperPhoto(obj.activePhoto);
  const fallbackPresetId =
    typeof obj.fallbackPresetId === 'string' && VALID_BUILTIN_WALLPAPER_IDS.has(obj.fallbackPresetId)
      ? obj.fallbackPresetId
      : null;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
      ? Math.round(obj.updatedAt)
      : Date.now();
  return {
    selection,
    activePhoto: activePhoto ?? null,
    fallbackPresetId,
    updatedAt,
  };
}

export interface ExternalAgentAccessStatus {
  enabled: boolean;
  endpoint: string;
  cliAvailable: boolean;
  provisionedClients: string[];
  detectedClients: string[];
  installedSkills: string[];
  removedClients?: string[];
  removedSkills?: string[];
  hostSyncSkippedReason?: string | null;
}

export interface SystemPreferences {
  language: string;
  externalAgentAccess?: boolean;
  resourceQuotaMode?: 'auto' | 'manual';
  resourceQuota: {
    cpuCores: number;
    memoryGb: number;
  };
  network: {
    mode: NetworkEgressMode;
    allowedDomains: string[];
    followHostProxy: boolean;
    cnMirror: boolean;
    proxyMode?: RuntimeProxyMode;
    proxyUrl?: string;
    proxyBypass?: string;
  };
  scenes: OnboardingSceneId[];
  wallpaper?: SharedWallpaperState | null;
  theme?: 'light' | 'dark';
  themePreference?: 'light' | 'dark' | 'system';
  liveVoice?: {
    voice?: string;
    model?: LiveVoiceModel;
    orbDefaultInteraction?: 'voice' | 'text';
    subtitles?: {
      visible: boolean;
      fontSizePx: number;
      color: string;
      placement: 'top' | 'bottom';
    };
  } | null;
}

export function normalizeNetworkPrefs(
  value: unknown,
  fallback: SystemPreferences['network'],
): SystemPreferences['network'] {
  if (!value || typeof value !== 'object') {
    const fallbackProxyMode: RuntimeProxyMode =
      fallback.proxyMode === 'custom' || fallback.proxyMode === 'off' || fallback.proxyMode === 'system'
        ? fallback.proxyMode
        : 'system';
    return {
      ...fallback,
      allowedDomains: [...fallback.allowedDomains],
      proxyMode: fallbackProxyMode,
      proxyUrl: typeof fallback.proxyUrl === 'string' ? fallback.proxyUrl.trim() : '',
      proxyBypass:
        typeof fallback.proxyBypass === 'string'
          ? fallback.proxyBypass.trim()
          : DEFAULT_PROXY_BYPASS,
    };
  }
  const raw = value as Record<string, unknown>;
  const hasExplicitProxyMode =
    raw.proxyMode === 'system' || raw.proxyMode === 'custom' || raw.proxyMode === 'off';
  const fallbackProxyMode: RuntimeProxyMode =
    fallback.proxyMode === 'custom' || fallback.proxyMode === 'off' || fallback.proxyMode === 'system'
      ? fallback.proxyMode
      : 'system';
  const proxyMode: RuntimeProxyMode = hasExplicitProxyMode
    ? (raw.proxyMode as RuntimeProxyMode)
    : typeof raw.followHostProxy === 'boolean' && fallback.proxyMode === undefined
      ? raw.followHostProxy
        ? 'system'
        : 'off'
      : fallbackProxyMode;
  const followHostProxy = hasExplicitProxyMode
    ? proxyMode === 'system'
    : typeof raw.followHostProxy === 'boolean'
      ? raw.followHostProxy
      : fallback.followHostProxy;
  const proxyUrl =
    typeof raw.proxyUrl === 'string'
      ? raw.proxyUrl.trim()
      : typeof fallback.proxyUrl === 'string'
        ? fallback.proxyUrl.trim()
        : '';
  const proxyBypass =
    typeof raw.proxyBypass === 'string'
      ? raw.proxyBypass.trim()
      : typeof fallback.proxyBypass === 'string'
        ? fallback.proxyBypass.trim()
        : DEFAULT_PROXY_BYPASS;

  return {
    mode: normalizeNetworkEgressMode(raw.mode, fallback.mode),
    allowedDomains:
      raw.allowedDomains !== undefined
        ? normalizeAllowedDomains(raw.allowedDomains)
        : [...fallback.allowedDomains],
    followHostProxy,
    cnMirror: typeof raw.cnMirror === 'boolean' ? raw.cnMirror : fallback.cnMirror,
    proxyMode,
    proxyUrl,
    proxyBypass,
  };
}

type ProxyAuthAction = 'keep' | 'replace' | 'clear';

interface ProxyAuthInput {
  action: ProxyAuthAction;
  username?: string;
  password?: string;
}

type SanitizedNetworkPrefs = SystemPreferences['network'] & {
  proxyHasAuth: boolean;
  proxyUsername?: string;
};

type SanitizedSystemPreferences = Omit<SystemPreferences, 'network'> & {
  network: SanitizedNetworkPrefs;
};

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripProxyUrlUserinfo(rawUrl: string): string {
  return rawUrl.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@/i, '$1');
}

function extractProxyUrlParts(rawProxyUrl?: string): {
  cleanUrl: string;
  hasAuth: boolean;
  username: string;
  password: string;
} {
  const trimmed = typeof rawProxyUrl === 'string' ? rawProxyUrl.trim() : '';
  if (!trimmed) {
    return { cleanUrl: '', hasAuth: false, username: '', password: '' };
  }
  try {
    const parsed = new URL(trimmed);
    const hasAuth = Boolean(parsed.username || parsed.password);
    const username = parsed.username ? safeDecodeURIComponent(parsed.username) : '';
    const password = parsed.password ? safeDecodeURIComponent(parsed.password) : '';
    const cleanUrl = hasAuth ? stripProxyUrlUserinfo(trimmed) : trimmed;
    return { cleanUrl, hasAuth, username, password };
  } catch {
    const stripped = stripProxyUrlUserinfo(trimmed);
    return {
      cleanUrl: stripped,
      hasAuth: stripped !== trimmed,
      username: '',
      password: '',
    };
  }
}

function hasRedactedPlaceholderCredentials(rawProxyUrl: string): boolean {
  const trimmed = rawProxyUrl.trim();
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i.exec(trimmed);
  if (!match) return false;
  const rawUserinfo = match[1] ?? '';
  if (rawUserinfo.includes('***') || safeDecodeURIComponent(rawUserinfo).includes('***')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const user = safeDecodeURIComponent(parsed.username);
    const pass = safeDecodeURIComponent(parsed.password);
    return user.includes('***') || pass.includes('***');
  } catch {
    return false;
  }
}

function parseProxyAuthInput(raw: unknown): ProxyAuthInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.action !== 'keep' && obj.action !== 'replace' && obj.action !== 'clear') {
    return null;
  }
  return {
    action: obj.action,
    ...(typeof obj.username === 'string' ? { username: obj.username } : {}),
    ...(typeof obj.password === 'string' ? { password: obj.password } : {}),
  };
}

function formatProxyUrlWithCredentials(
  baseUrl: string,
  username: string,
  password: string,
): string {
  const cleanBase = stripProxyUrlUserinfo(baseUrl.trim());
  if (!cleanBase) return '';
  if (!username && !password) {
    return cleanBase;
  }
  let parsed: URL;
  try {
    parsed = new URL(cleanBase);
  } catch {
    return cleanBase;
  }
  parsed.username = username;
  parsed.password = password;
  let formatted = parsed.toString();
  if (
    parsed.pathname === '/' &&
    !parsed.search &&
    !parsed.hash &&
    !cleanBase.endsWith('/') &&
    formatted.endsWith('/')
  ) {
    formatted = formatted.slice(0, -1);
  }
  return formatted;
}

function sanitizeSystemPreferencesForResponse(
  prefs: SystemPreferences,
): SanitizedSystemPreferences {
  const parts = extractProxyUrlParts(prefs.network?.proxyUrl);
  return {
    ...prefs,
    network: {
      ...prefs.network,
      proxyUrl: parts.cleanUrl,
      proxyHasAuth: parts.hasAuth,
      ...(parts.hasAuth && parts.username ? { proxyUsername: parts.username } : {}),
    },
  };
}

function resolveSubmittedProxyUrl(
  submitted: unknown,
  savedProxyUrl?: string,
  submittedAuth?: unknown,
): { ok: true; proxyUrl: string } | { ok: false; category: 'invalid_url'; message: string } {
  const saved = typeof savedProxyUrl === 'string' ? savedProxyUrl.trim() : '';
  const auth = parseProxyAuthInput(submittedAuth);

  if (typeof submitted === 'string' && hasRedactedPlaceholderCredentials(submitted)) {
    return {
      ok: false,
      category: 'invalid_url',
      message:
        'Proxy URL cannot contain redacted placeholder credentials (***). Enter the host URL without embedded credentials and use the Username/Password fields instead.',
    };
  }

  const hasSubmittedUrl = typeof submitted === 'string';
  const trimmed = hasSubmittedUrl ? submitted.trim() : '';

  if (!auth) {
    if (!hasSubmittedUrl) {
      return { ok: true, proxyUrl: saved };
    }
    if (!trimmed) {
      return { ok: true, proxyUrl: '' };
    }
    const submittedParts = extractProxyUrlParts(trimmed);
    if (submittedParts.hasAuth) {
      return { ok: true, proxyUrl: trimmed };
    }
    const savedParts = extractProxyUrlParts(saved);
    if (savedParts.hasAuth) {
      return {
        ok: true,
        proxyUrl: formatProxyUrlWithCredentials(trimmed, savedParts.username, savedParts.password),
      };
    }
    return { ok: true, proxyUrl: trimmed };
  }

  const baseUrl = hasSubmittedUrl ? trimmed : extractProxyUrlParts(saved).cleanUrl;
  if (!baseUrl) {
    return { ok: true, proxyUrl: '' };
  }

  if (auth.action === 'clear') {
    return { ok: true, proxyUrl: stripProxyUrlUserinfo(baseUrl) };
  }

  if (auth.action === 'replace') {
    const nextUser = (auth.username ?? '').trim();
    const nextPass = auth.password ?? '';
    return {
      ok: true,
      proxyUrl: formatProxyUrlWithCredentials(baseUrl, nextUser, nextPass),
    };
  }

  // auth.action === 'keep'
  const savedParts = extractProxyUrlParts(saved);
  if (!savedParts.hasAuth) {
    return { ok: true, proxyUrl: stripProxyUrlUserinfo(baseUrl) };
  }
  const keptUser =
    auth.username !== undefined ? auth.username.trim() : savedParts.username;
  return {
    ok: true,
    proxyUrl: formatProxyUrlWithCredentials(baseUrl, keptUser, savedParts.password),
  };
}

export async function saveCustomWallpaperFromBuffer(
  wallpaperDir: string,
  body: Buffer,
): Promise<{
  urlPath: string;
  updatedAt: number;
  state: SharedWallpaperState;
  detectedMime: string;
}> {
  if (body.length === 0) {
    throw new Error('Empty image payload');
  }
  if (body.length > MAX_WALLPAPER_BYTES) {
    throw new PayloadTooLargeError();
  }
  const detectedMime = detectWallpaperImageMime(body);
  if (!detectedMime) {
    throw new Error('Invalid image payload: file signature does not match a supported image format');
  }
  const safeExt = WALLPAPER_EXT_BY_MIME[detectedMime] ?? '.png';
  mkdirSync(wallpaperDir, { recursive: true });
  clearWallpapers(wallpaperDir);
  let finalDest = join(wallpaperDir, `current${safeExt}`);
  writeFileSync(finalDest, body);

  if (safeExt === '.heic') {
    const jpgDest = join(wallpaperDir, 'current.jpg');
    try {
      await execFileAsync(
        'sips',
        ['-s', 'format', 'jpeg', '-s', 'formatOptions', '90', '-Z', '3200', finalDest, '--out', jpgDest],
        { timeout: 15_000 },
      );
      if (existsSync(jpgDest)) {
        unlinkSync(finalDest);
        finalDest = jpgDest;
      }
    } catch {
      // Fall back to keeping original HEIC if sips is unavailable
    }
  }

  const updatedAt = Math.round(statSync(finalDest).mtimeMs);
  const urlPath = `/api/wallpaper/current?v=${updatedAt}`;
  const state: SharedWallpaperState = {
    selection: { kind: 'custom' },
    activePhoto: null,
    updatedAt,
  };
  return { urlPath, updatedAt, state, detectedMime };
}

export function createSystemRouteHandler(deps: {
  baseDataDir?: string | null;
  wallpaperDir: string | null;
  preferencesStorePath: string | null;
  getConnectorVault?: () => HostConnectorVault | null;
  getArtifactService?: () => ArtifactService | null;
  getManagedAgentHost?: () => ManagedAgentHost | null;
  hostCpuCores: number;
  hostMemoryGb: number;
  appUpdater: MacAppUpdater;
  checkForUpdate?: typeof checkForHi0Update;
  runDoctor?: typeof runDoctor;
  getDoctorDeps?: () => Hi0CliDeps;
  doctorTimeoutMs?: number;
  binaryBodyTimeoutMs?: number;
  logsDir?: string | null;
  egressProxy: HostEgressProxy | null;
  spaceConfig: SpaceConfigManager | null;
  bootstrap?: RuntimeBootstrapManager;
  shadow?: ShadowCompositor;
  devPortProxy: DevPortProxyManager;
  recentMcpClients: Map<string, number>;
  vm?: {
    status: () => Promise<VmStatus>;
    getEnvironment?: () => Promise<Record<string, unknown>>;
    setTheme?: (theme: 'light' | 'dark') => Promise<Record<string, unknown>>;
  };
  getSystemPreferences: () => SystemPreferences;
  saveSystemPreferences: (next: SystemPreferences) => void;
  getExternalAgentAccessStatus?: () => Promise<ExternalAgentAccessStatus> | ExternalAgentAccessStatus;
  setExternalAgentAccess?: (enabled: boolean) => Promise<ExternalAgentAccessStatus> | ExternalAgentAccessStatus;
  getThemeState?: () => {
    theme: 'light' | 'dark' | null;
    preference: 'light' | 'dark' | 'system' | null;
  };
  normalizeLanguage: (value: unknown, fallback: string) => string;
  normalizeNetworkPrefs: (
    value: unknown,
    fallback: SystemPreferences['network'],
  ) => SystemPreferences['network'];
  normalizeScenes: (value: unknown, fallback: OnboardingSceneId[]) => OnboardingSceneId[];
  getAppliedQuota: () => { cpuCores: number; memoryGb: number };
  getLastEgressStatus: () => NetworkEgressApplyStatus;
  isQuotaRestartRequired: () => boolean;
  applyAndRecordEgressPolicy: (policy: NetworkEgressPolicy) => Promise<NetworkEgressApplyStatus>;
  testProxyConnection?: (opts: TestProxyConnectionOptions) => Promise<ProxyConnectionTestResult>;
  buildUninstallerDeps: () => UninstallerDeps;
  abortActiveCodeModeRuns: () => void;
  setCurrentSpaceState: (next: SpaceState) => void;
  broadcastWallpaperChanged?: (payload: {
    hasCustom: boolean;
    url: string | null;
    updatedAt: number | null;
    state: SharedWallpaperState | null;
  }) => void;
  onThemeChanged?: (payload: {
    theme: 'light' | 'dark';
    preference: 'light' | 'dark' | 'system';
    source: string;
  }) => Promise<void> | void;
  onLocaleChanged?: (payload: { locale: string; source: string }) => void;
  normalizeLiveVoicePrefs?: (
    raw: unknown,
    fallback: SystemPreferences['liveVoice'],
  ) => NonNullable<SystemPreferences['liveVoice']>;
  onLiveVoiceChanged?: (payload: {
    voice?: string;
    model?: LiveVoiceModel;
    orbDefaultInteraction?: 'voice' | 'text';
    subtitles?: {
      visible: boolean;
      fontSizePx: number;
      color: string;
      placement: 'top' | 'bottom';
    };
    source: string;
  }) => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
}) {
  let uninstallInFlight = false;
  let backupRestoreInFlight = false;
  let doctorInFlight: Promise<DoctorReport> | null = null;
  const binaryBodyTimeoutMs =
    typeof deps.binaryBodyTimeoutMs === 'number' &&
    Number.isFinite(deps.binaryBodyTimeoutMs) &&
    deps.binaryBodyTimeoutMs > 0
      ? deps.binaryBodyTimeoutMs
      : DEFAULT_BINARY_BODY_TIMEOUT_MS;

  const buildBackupDeps = (): WorkspaceBackupDeps => ({
    baseDataDir: deps.baseDataDir ?? null,
    preferencesStorePath: deps.preferencesStorePath,
    getSystemPreferences: deps.getSystemPreferences,
    saveSystemPreferences: deps.saveSystemPreferences,
    normalizeLanguage: deps.normalizeLanguage,
    normalizeNetworkPrefs: deps.normalizeNetworkPrefs,
    normalizeScenes: deps.normalizeScenes,
    normalizeLiveVoicePrefs: deps.normalizeLiveVoicePrefs,
    applyAndRecordEgressPolicy: deps.applyAndRecordEgressPolicy,
    onThemeChanged: deps.onThemeChanged,
    onLocaleChanged: deps.onLocaleChanged,
    getConnectorVault: deps.getConnectorVault,
    getArtifactService: deps.getArtifactService,
    getManagedAgentHost: deps.getManagedAgentHost,
  });

  const executeDoctorWithTimeout = (): Promise<DoctorReport> => {
    if (doctorInFlight) {
      return doctorInFlight;
    }

    const controller = new AbortController();
    const doctorFn = deps.runDoctor ?? runDoctor;
    const baseDoctorDeps = deps.getDoctorDeps?.() ?? {};
    const doctorDeps: Hi0CliDeps = {
      ...baseDoctorDeps,
      signal: baseDoctorDeps.signal
        ? AbortSignal.any([baseDoctorDeps.signal, controller.signal])
        : controller.signal,
    };

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutMs = deps.doctorTimeoutMs ?? DOCTOR_TIMEOUT_MS;

    const runPromise = Promise.resolve().then(() => doctorFn(doctorDeps));
    // Absorb late rejections if the timeout wins Promise.race.
    runPromise.catch(() => {});

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const timeoutErr = new Error('Doctor diagnostics timed out');
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, timeoutMs);
    });

    const inFlight = Promise.race([runPromise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
      if (doctorInFlight === inFlight) {
        doctorInFlight = null;
      }
    });

    doctorInFlight = inFlight;
    return inFlight;
  };

  return async function handleSystemRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (req.method === 'GET' && url.pathname === '/api/wallpaper') {
      const current = findCurrentWallpaper(deps.wallpaperDir);
      const updatedAt = current ? Math.round(current.mtimeMs) : null;
      const prefs = deps.getSystemPreferences();
      const wallpaperState = prefs.wallpaper ?? null;
      const themeState = deps.getThemeState?.();
      deps.sendJson(res, 200, {
        ok: true,
        hasCustom: Boolean(current),
        url: updatedAt !== null ? `/api/wallpaper/current?v=${updatedAt}` : null,
        updatedAt,
        state: wallpaperState,
        theme: themeState?.theme ?? prefs.theme ?? null,
        themePreference: themeState?.preference ?? prefs.themePreference ?? null,
      });
      return true;
    }

    if (req.method === 'PUT' && url.pathname === '/api/wallpaper/state') {
      const body = (await deps.readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const normalized = normalizeSharedWallpaperState({
        ...body,
        updatedAt: Date.now(),
      });
      if (!normalized) {
        deps.sendJson(res, 400, { ok: false, error: 'Invalid wallpaper state' });
        return true;
      }
      const currentPrefs = deps.getSystemPreferences();
      deps.saveSystemPreferences({
        ...currentPrefs,
        wallpaper: normalized,
      });
      const current = findCurrentWallpaper(deps.wallpaperDir);
      const updatedAt = current ? Math.round(current.mtimeMs) : null;
      const urlPath = updatedAt !== null ? `/api/wallpaper/current?v=${updatedAt}` : null;
      deps.broadcastWallpaperChanged?.({
        hasCustom: Boolean(current),
        url: urlPath,
        updatedAt,
        state: normalized,
      });
      deps.sendJson(res, 200, {
        ok: true,
        hasCustom: Boolean(current),
        url: urlPath,
        updatedAt,
        state: normalized,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/wallpaper/current') {
      const current = findCurrentWallpaper(deps.wallpaperDir);
      if (!current) {
        deps.sendJson(res, 404, { ok: false, error: 'No custom wallpaper' });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': current.mime,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'no-store',
      });
      pipeline(createReadStream(current.path), res, () => {});
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/wallpaper') {
      if (!deps.wallpaperDir) {
        deps.sendJson(res, 501, { ok: false, error: 'Wallpaper storage not configured' });
        return true;
      }
      const rawMime = String(req.headers['content-type'] ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      const declaredMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
      const ext = WALLPAPER_EXT_BY_MIME[declaredMime];
      if (!ext) {
        deps.sendJson(res, 400, { ok: false, error: 'Unsupported image format' });
        return true;
      }
      try {
        const body = await readBinaryBody(req, MAX_WALLPAPER_BYTES, binaryBodyTimeoutMs);
        if (body.length === 0) {
          deps.sendJson(res, 400, { ok: false, error: 'Empty image payload' });
          return true;
        }
        const detectedMime = detectWallpaperImageMime(body);
        if (!detectedMime) {
          deps.sendJson(res, 400, {
            ok: false,
            error: 'Invalid image payload: file signature does not match a supported image format',
          });
          return true;
        }
        if (detectedMime !== declaredMime) {
          deps.sendJson(res, 400, {
            ok: false,
            error: `Image Content-Type mismatch: declared ${declaredMime} but detected ${detectedMime}`,
          });
          return true;
        }
        const safeExt = WALLPAPER_EXT_BY_MIME[detectedMime] ?? ext;
        mkdirSync(deps.wallpaperDir, { recursive: true });
        clearWallpapers(deps.wallpaperDir);
        let finalDest = join(deps.wallpaperDir, `current${safeExt}`);
        writeFileSync(finalDest, body);

        if (safeExt === '.heic') {
          const jpgDest = join(deps.wallpaperDir, 'current.jpg');
          try {
            await execFileAsync(
              'sips',
              ['-s', 'format', 'jpeg', '-s', 'formatOptions', '90', '-Z', '3200', finalDest, '--out', jpgDest],
              { timeout: 15_000 },
            );
            if (existsSync(jpgDest)) {
              unlinkSync(finalDest);
              finalDest = jpgDest;
            }
          } catch {
            // Fall back to keeping original HEIC if sips is unavailable
          }
        }

        const updatedAt = Math.round(statSync(finalDest).mtimeMs);
        const urlPath = `/api/wallpaper/current?v=${updatedAt}`;
        const nextWpState: SharedWallpaperState = {
          selection: { kind: 'custom' },
          activePhoto: null,
          updatedAt,
        };
        const currentPrefs = deps.getSystemPreferences();
        deps.saveSystemPreferences({
          ...currentPrefs,
          wallpaper: nextWpState,
        });
        deps.broadcastWallpaperChanged?.({
          hasCustom: true,
          url: urlPath,
          updatedAt,
          state: nextWpState,
        });
        deps.sendJson(res, 200, {
          ok: true,
          hasCustom: true,
          url: urlPath,
          updatedAt,
          state: nextWpState,
        });
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          deps.sendJson(res, 413, { ok: false, error: 'Wallpaper exceeds 35 MB limit' });
          return true;
        }
        if (err instanceof RequestTimeoutError) {
          res.setHeader('Connection', 'close');
          deps.sendJson(res, 408, { ok: false, error: 'Upload timed out before completing.' });
          return true;
        }
        deps.sendJson(res, 500, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/wallpaper') {
      if (!deps.wallpaperDir) {
        deps.sendJson(res, 501, { ok: false, error: 'Wallpaper storage not configured' });
        return true;
      }
      clearWallpapers(deps.wallpaperDir);
      const currentPrefs = deps.getSystemPreferences();
      const nextWpState =
        currentPrefs.wallpaper?.selection.kind === 'custom'
          ? { selection: { kind: 'random' as const }, activePhoto: null, updatedAt: Date.now() }
          : (currentPrefs.wallpaper ?? null);
      if (nextWpState !== (currentPrefs.wallpaper ?? null)) {
        deps.saveSystemPreferences({
          ...currentPrefs,
          wallpaper: nextWpState,
        });
      }
      deps.broadcastWallpaperChanged?.({
        hasCustom: false,
        url: null,
        updatedAt: null,
        state: nextWpState,
      });
      deps.sendJson(res, 200, {
        ok: true,
        hasCustom: false,
        url: null,
        updatedAt: null,
        state: nextWpState,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/open-external') {
      try {
        const body = await deps.readJsonBody(req);
        const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
        const parsed = parseAllowedExternalHostUrl(rawUrl);
        if (!parsed) {
          deps.sendJson(res, 400, { ok: false, error: 'Unsupported external URL' });
          return true;
        }
        await openExternalUrlOnHost(parsed.toString());
        deps.sendJson(res, 200, { ok: true });
      } catch (err) {
        deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/doctor') {
      try {
        const report = await executeDoctorWithTimeout();
        deps.sendJson(res, 200, report);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes('timed out') ? 504 : 500;
        deps.sendJson(res, status, { ok: false, error: msg });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/support-bundle') {
      try {
        const doctorDeps = deps.getDoctorDeps?.() ?? {};
        const report = await executeDoctorWithTimeout();
        const logsDir =
          deps.logsDir ?? resolvePlatformLogsDir({ homeDir: doctorDeps.homeDir });
        const logs: Record<string, SupportBundleLogEntry> = {};
        for (const fileName of SUPPORT_BUNDLE_LOG_FILES) {
          logs[fileName] = readRedactedLogTail(logsDir, fileName, doctorDeps.homeDir);
        }
        const generatedAt = new Date().toISOString();
        const fileTimestamp = generatedAt.replace(/[:.]/g, '-');
        const bundle = {
          ok: true,
          schemaVersion: 1,
          generatedAt,
          redacted: true,
          doctor: redactStructuredValue(report, {
            sensitiveKeyPattern: /(?:token|secret|password|passwd|api[_-]?key|authorization|cookie)/i,
            scrubString: (val) => anonymizeSupportBundleText(val, doctorDeps.homeDir),
          }),
          logs,
        };
        const payload = `${JSON.stringify(bundle, null, 2)}\n`;
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="hi0-support-bundle-${fileTimestamp}.json"`,
          'Cache-Control': 'no-store',
        });
        res.end(payload);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes('timed out') ? 504 : 500;
        deps.sendJson(res, status, { ok: false, error: redactSecretText(msg) });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/backup/summary') {
      try {
        const summary = getWorkspaceBackupSummary(buildBackupDeps());
        deps.sendJson(res, 200, { ok: true, ...summary });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.sendJson(res, 500, { ok: false, error: redactSecretText(msg) });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/backup/export') {
      try {
        const { filename, archive, manifest } = exportWorkspaceBackupArchive(buildBackupDeps());
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Content-Length': String(archive.length),
          'X-Hi0-Backup-Created-At': manifest.createdAt,
          'X-Hi0-Backup-App-Version': manifest.appVersion,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(archive);
      } catch (err) {
        if (err instanceof WorkspaceBackupError) {
          sendApiError(deps.sendJson, res, err.status, {
            errorCode: err.code,
            error: err.message,
            retryable: err.status >= 500,
          });
          return true;
        }
        const msg = err instanceof Error ? err.message : String(err);
        sendApiError(deps.sendJson, res, 500, {
          errorCode: 'BACKUP_EXPORT_FAILED',
          error: redactSecretText(msg),
          retryable: true,
        });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/backup/inspect') {
      try {
        const archiveBuf = await readBinaryBody(req, MAX_BACKUP_ARCHIVE_BYTES, binaryBodyTimeoutMs);
        const inspection = inspectWorkspaceBackupArchive(archiveBuf);
        deps.sendJson(res, 200, { ok: true, ...inspection });
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendApiError(deps.sendJson, res, 413, {
            errorCode: 'ARCHIVE_TOO_LARGE',
            error: 'Backup archive exceeds the maximum allowed size.',
            retryable: false,
          });
          return true;
        }
        if (err instanceof RequestTimeoutError) {
          res.setHeader('Connection', 'close');
          sendApiError(deps.sendJson, res, 408, {
            errorCode: 'UPLOAD_TIMEOUT',
            error: 'Backup archive upload timed out before completing.',
            retryable: true,
          });
          return true;
        }
        if (err instanceof WorkspaceBackupError) {
          sendApiError(deps.sendJson, res, err.status, {
            errorCode: err.code,
            error: err.message,
            retryable: err.status >= 500,
          });
          return true;
        }
        const msg = err instanceof Error ? err.message : String(err);
        sendApiError(deps.sendJson, res, 400, {
          errorCode: 'BACKUP_INSPECT_FAILED',
          error: redactSecretText(msg),
          retryable: false,
        });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/backup/restore') {
      let archiveBuf: Buffer;
      try {
        archiveBuf = await readBinaryBody(req, MAX_BACKUP_ARCHIVE_BYTES, binaryBodyTimeoutMs);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendApiError(deps.sendJson, res, 413, {
            errorCode: 'ARCHIVE_TOO_LARGE',
            error: 'Backup archive exceeds the maximum allowed size.',
            retryable: false,
          });
          return true;
        }
        if (err instanceof RequestTimeoutError) {
          res.setHeader('Connection', 'close');
          sendApiError(deps.sendJson, res, 408, {
            errorCode: 'UPLOAD_TIMEOUT',
            error: 'Backup archive upload timed out before completing.',
            retryable: true,
          });
          return true;
        }
        const msg = err instanceof Error ? err.message : String(err);
        sendApiError(deps.sendJson, res, 400, {
          errorCode: 'BACKUP_UPLOAD_FAILED',
          error: redactSecretText(msg),
          retryable: true,
        });
        return true;
      }

      if (backupRestoreInFlight) {
        sendApiError(deps.sendJson, res, 409, {
          errorCode: 'RESTORE_IN_PROGRESS',
          error: 'A workspace restore is already in progress.',
          retryable: true,
        });
        return true;
      }
      backupRestoreInFlight = true;
      try {
        const result = await restoreWorkspaceBackupArchive(archiveBuf, buildBackupDeps());
        deps.sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        if (err instanceof WorkspaceBackupError) {
          sendApiError(deps.sendJson, res, err.status, {
            errorCode: err.code,
            error: err.message,
            retryable: err.status >= 500,
          });
          return true;
        }
        const msg = err instanceof Error ? err.message : String(err);
        sendApiError(deps.sendJson, res, 500, {
          errorCode: 'BACKUP_RESTORE_FAILED',
          error: redactSecretText(msg),
          retryable: true,
        });
      } finally {
        backupRestoreInFlight = false;
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/egress/proxy') {
      deps.sendJson(res, 200, {
        ok: true,
        proxy: deps.egressProxy
          ? deps.egressProxy.getStatus()
          : { running: false, port: null, url: null, violationCount: 0, totalViolations: 0 },
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/egress/violations') {
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : undefined;
      deps.sendJson(res, 200, {
        ok: true,
        violations: deps.egressProxy ? deps.egressProxy.getViolations(limit) : [],
        totalViolations: deps.egressProxy ? deps.egressProxy.getStatus().totalViolations : 0,
      });
      return true;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/system/egress/violations') {
      deps.egressProxy?.clearViolations();
      deps.sendJson(res, 200, { ok: true });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/egress/ledger') {
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 80;
      const rawAction = url.searchParams.get('action')?.trim();
      const action =
        rawAction === 'allowed' || rawAction === 'blocked' ? rawAction : undefined;
      const rawSource = url.searchParams.get('source')?.trim();
      const source =
        rawSource === 'container' || rawSource === 'browser' ? rawSource : undefined;
      deps.sendJson(res, 200, {
        ok: true,
        entries: deps.egressProxy
          ? deps.egressProxy.getLedger({ limit, action, source })
          : [],
        counts: deps.egressProxy
          ? deps.egressProxy.getLedgerCounts()
          : { total: 0, allowed: 0, blocked: 0 },
      });
      return true;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/system/egress/ledger') {
      deps.egressProxy?.clearLedger();
      deps.sendJson(res, 200, { ok: true });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/theme') {
      const body = (await deps.readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const theme: 'light' | 'dark' = body.theme === 'light' ? 'light' : 'dark';
      const preference: 'light' | 'dark' | 'system' =
        body.preference === 'light' || body.preference === 'dark' || body.preference === 'system'
          ? body.preference
          : theme;
      const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'console';
      const curPrefs = deps.getSystemPreferences();
      if (curPrefs.theme !== theme || curPrefs.themePreference !== preference) {
        deps.saveSystemPreferences({
          ...curPrefs,
          theme,
          themePreference: preference,
        });
      }
      try {
        await deps.onThemeChanged?.({ theme, preference, source });
      } catch {
        // Non-fatal: continue syncing VM theme even if host browser is not running
      }
      if (deps.vm?.setTheme) {
        const result = await deps.vm.setTheme(theme);
        deps.sendJson(res, 200, { ok: true, ...result, theme, preference });
      } else {
        deps.sendJson(res, 200, { ok: true, theme, preference, synced: false });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/env') {
      if (!deps.vm?.getEnvironment) {
        deps.sendJson(res, 200, {
          ok: true,
          python: {
            executable: 'python3',
            version: '',
            pipAvailable: false,
            uvAvailable: false,
            venvs: [],
            packages: [],
          },
          cliTools: [],
          services: [],
          systemPackageCount: 0,
        });
        return true;
      }
      const env = await deps.vm.getEnvironment();
      deps.sendJson(res, env.ok === false ? 502 : 200, env);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/update-check') {
      const force = url.searchParams.get('force') === '1';
      const skipOutboundCheck =
        !force &&
        (process.env.HI0_DISABLE_UPDATE_CHECK === '1' ||
          process.env.CI === 'true' ||
          process.env.GITHUB_ACTIONS === 'true');
      if (skipOutboundCheck) {
        deps.sendJson(res, 200, {
          ok: true,
          currentVersion: CURRENT_HI0_VERSION,
          latestVersion: CURRENT_HI0_VERSION,
          updateAvailable: false,
          canSelfUpdate: deps.appUpdater.canSelfUpdate(),
          prerelease: false,
          releaseName: null,
          releaseUrl: DEFAULT_RELEASES_PAGE_URL,
          downloadUrl: DEFAULT_RELEASES_PAGE_URL,
          sha256: null,
          sizeBytes: null,
          publishedAt: null,
          notes: null,
          checkedAt: Date.now(),
        });
        return true;
      }
      const linuxPackageFormat = deps.appUpdater.getLinuxTargetFormat?.();
      const windowsPackageFormat = deps.appUpdater.getWindowsTargetFormat?.();
      const checkFn = deps.checkForUpdate ?? checkForHi0Update;
      const result = await checkFn({
        force,
        ...(linuxPackageFormat ? { linuxPackageFormat } : {}),
        ...(windowsPackageFormat === 'portable' ? { windowsPackageFormat } : {}),
      });
      deps.sendJson(res, 200, {
        ...result,
        canSelfUpdate: deps.appUpdater.canSelfUpdate() && result.canSelfUpdate !== false,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/update-status') {
      deps.sendJson(res, 200, {
        ok: true,
        canSelfUpdate: deps.appUpdater.canSelfUpdate(),
        updater: deps.appUpdater.getSnapshot(),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/update-download') {
      if (!deps.appUpdater.canSelfUpdate()) {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'In-app self-update is only supported in an installed Hi0 Computer app',
        });
        return true;
      }
      await deps.readJsonBody(req);
      const checkFn = deps.checkForUpdate ?? checkForHi0Update;
      const linuxPackageFormat = deps.appUpdater.getLinuxTargetFormat?.();
      const updateOpts = {
        forAutoApply: true,
        allowUnsignedFallback: false,
        ...(linuxPackageFormat ? { linuxPackageFormat } : {}),
      } as const;
      let latest = await checkFn({ force: false, ...updateOpts });
      if (!latest.ok || !latest.updateAvailable || !latest.latestVersion || !latest.downloadUrl) {
        latest = await checkFn({ force: true, ...updateOpts });
      }
      if (!latest.ok || !latest.updateAvailable || !latest.latestVersion || !latest.downloadUrl) {
        deps.sendJson(res, 400, {
          ok: false,
          error: latest.error || 'No newer version available',
        });
        return true;
      }
      if (latest.source === 'github-api') {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'Unsigned GitHub Releases API fallback cannot be used for automatic in-app update',
        });
        return true;
      }
      if (latest.canSelfUpdate === false) {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'No compatible self-update package format is published for this installation',
        });
        return true;
      }
      if (latest.signatureVerified !== true) {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'Release manifest signature verification failed; automatic update blocked',
        });
        return true;
      }

      const updater = deps.appUpdater.startDownload({
        version: latest.latestVersion,
        url: latest.downloadUrl,
        sha256: latest.sha256 ?? null,
        sizeBytes: latest.sizeBytes ?? null,
        signatureVerified: latest.signatureVerified === true,
      });
      deps.sendJson(res, 200, { ok: true, updater });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/shell-pid') {
      const body = (await deps.readJsonBody(req)) as { shellPid?: unknown };
      const pid = body?.shellPid;
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) {
        deps.sendJson(res, 400, { ok: false, error: 'shellPid must be an integer greater than 1' });
        return true;
      }
      deps.appUpdater.setShellPid?.(pid);
      deps.sendJson(res, 200, { ok: true, shellPid: pid });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/update-apply') {
      if (!deps.appUpdater.canSelfUpdate()) {
        sendApiError(deps.sendJson, res, 400, {
          errorCode: 'UPDATE_UNSUPPORTED_RUNTIME',
          error: 'In-app self-update is only supported in an installed Hi0 Computer app',
          retryable: false,
        });
        return true;
      }
      try {
        const updater = deps.appUpdater.applyUpdateAndRestart();
        deps.sendJson(res, 200, { ok: true, updater });
      } catch (err) {
        const notReady =
          err instanceof Error && /no verified staged update/i.test(err.message);
        sendApiError(deps.sendJson, res, notReady ? 400 : 500, {
          errorCode: notReady ? 'UPDATE_NOT_READY' : 'UPDATE_APPLY_FAILED',
          error: notReady
            ? 'No verified update is ready to apply'
            : 'Failed to apply the staged update',
          retryable: !notReady,
          cause: err,
          context: 'POST /api/system/update-apply',
        });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/uninstall-plan') {
      try {
        const plan = await inspectUninstallPlan(deps.buildUninstallerDeps());
        deps.sendJson(res, 200, { ok: true, plan });
      } catch (err) {
        sendApiError(deps.sendJson, res, 500, {
          errorCode: 'UNINSTALL_PLAN_FAILED',
          error: 'Failed to inspect local uninstall plan',
          retryable: true,
          cause: err,
          context: 'GET /api/system/uninstall-plan',
        });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/uninstall') {
      if (uninstallInFlight) {
        sendApiError(deps.sendJson, res, 409, {
          errorCode: 'UNINSTALL_IN_PROGRESS',
          error: 'Uninstall is already in progress',
          retryable: true,
        });
        return true;
      }
      const body = await deps.readJsonBody(req);
      if (body.confirm !== true) {
        sendApiError(deps.sendJson, res, 400, {
          errorCode: 'UNINSTALL_CONFIRM_REQUIRED',
          error: 'Explicit confirm: true is required to uninstall Hi0 Computer',
          retryable: false,
        });
        return true;
      }
      const uninstallOpts: UninstallOptions = {
        removeRuntime: typeof body.removeRuntime === 'boolean' ? body.removeRuntime : true,
        removeMcpAndSkills:
          typeof body.removeMcpAndSkills === 'boolean' ? body.removeMcpAndSkills : true,
        removeAppData: typeof body.removeAppData === 'boolean' ? body.removeAppData : true,
        removeWorkspace: body.removeWorkspace === true,
        stopContainerEngine: body.stopContainerEngine === true,
        removeAppBundle: body.removeAppBundle === true,
        dryRun: body.dryRun === true,
      };
      uninstallInFlight = true;
      let willQuit = false;
      try {
        if (!uninstallOpts.dryRun) {
          deps.bootstrap?.setVmReconfiguring?.(true);
          deps.abortActiveCodeModeRuns();
          if (uninstallOpts.removeRuntime) {
            deps.shadow?.disconnect();
            await Promise.allSettled([deps.devPortProxy.close()]);
          }
        }
        const result = await executeUninstall(uninstallOpts, deps.buildUninstallerDeps());
        willQuit = result.willQuit;
        if (!uninstallOpts.dryRun) {
          if (uninstallOpts.removeRuntime) {
            deps.bootstrap?.resetToIdle?.({ imagePresent: false });
          }
          if (uninstallOpts.removeMcpAndSkills) {
            deps.recentMcpClients.clear();
          }
          if (uninstallOpts.removeAppData && deps.spaceConfig) {
            deps.setCurrentSpaceState(deps.spaceConfig.getState());
          }
        }
        if (result.ok) {
          deps.sendJson(res, 200, {
            ok: true,
            result,
          });
        } else {
          sendApiError(deps.sendJson, res, 500, {
            errorCode: 'UNINSTALL_PARTIAL_FAILURE',
            error: 'Some components could not be removed',
            retryable: true,
            cause: result.errors.join('; ') || 'Uninstall returned ok=false',
            context: 'POST /api/system/uninstall',
            extra: { result },
          });
        }
      } catch (err) {
        sendApiError(deps.sendJson, res, 500, {
          errorCode: 'UNINSTALL_FAILED',
          error: 'Failed to execute uninstall',
          retryable: true,
          cause: err,
          context: 'POST /api/system/uninstall',
        });
      } finally {
        uninstallInFlight = false;
        if (!willQuit && !uninstallOpts.dryRun) {
          deps.bootstrap?.setVmReconfiguring?.(false);
        }
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/external-agent-access') {
      if (!deps.getExternalAgentAccessStatus) {
        deps.sendJson(res, 501, { ok: false, error: 'External Agent Access management not configured' });
        return true;
      }
      const status = await deps.getExternalAgentAccessStatus();
      deps.sendJson(res, 200, {
        ok: true,
        ...status,
      });
      return true;
    }

    if (req.method === 'PUT' && url.pathname === '/api/system/external-agent-access') {
      if (!deps.setExternalAgentAccess) {
        deps.sendJson(res, 501, { ok: false, error: 'External Agent Access management not configured' });
        return true;
      }
      const body = (await deps.readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      if (typeof body.enabled !== 'boolean') {
        deps.sendJson(res, 400, { ok: false, error: 'Body must include boolean "enabled"' });
        return true;
      }
      const result = await deps.setExternalAgentAccess(body.enabled);
      deps.sendJson(res, 200, {
        ok: true,
        ...result,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/preferences') {
      deps.sendJson(res, 200, {
        ok: true,
        persisted: Boolean(deps.preferencesStorePath && existsSync(deps.preferencesStorePath)),
        preferences: sanitizeSystemPreferencesForResponse(deps.getSystemPreferences()),
        appliedQuota: deps.getAppliedQuota(),
        egressStatus: deps.getLastEgressStatus(),
        restartRequired: deps.isQuotaRestartRequired(),
        limits: {
          maxCpuCores: deps.hostCpuCores,
          maxMemoryGb: Math.max(4, Math.floor(deps.hostMemoryGb * 0.75)),
          hostCpuCores: deps.hostCpuCores,
          hostMemoryGb: deps.hostMemoryGb,
        },
      });
      return true;
    }

    if (req.method === 'PUT' && url.pathname === '/api/system/preferences') {
      const currentPrefs = deps.getSystemPreferences();
      const body = (await deps.readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const nextLang = deps.normalizeLanguage(body.language, currentPrefs.language);
      const hasExplicitQuota =
        Boolean(
          body.resourceQuota &&
            typeof body.resourceQuota === 'object' &&
            !Array.isArray(body.resourceQuota) &&
            (typeof (body.resourceQuota as Record<string, unknown>).cpuCores === 'number' ||
              typeof (body.resourceQuota as Record<string, unknown>).memoryGb === 'number'),
        );
      const quotaIn = (body.resourceQuota && typeof body.resourceQuota === 'object'
        ? body.resourceQuota
        : {}) as Record<string, unknown>;
      const maxMem = Math.max(4, Math.floor(deps.hostMemoryGb * 0.75));
      const nextCpu =
        typeof quotaIn.cpuCores === 'number' && Number.isFinite(quotaIn.cpuCores)
          ? Math.max(1, Math.min(deps.hostCpuCores, Math.round(quotaIn.cpuCores)))
          : currentPrefs.resourceQuota.cpuCores;
      const nextMem =
        typeof quotaIn.memoryGb === 'number' && Number.isFinite(quotaIn.memoryGb)
          ? Math.max(2, Math.min(maxMem, Math.round(quotaIn.memoryGb)))
          : currentPrefs.resourceQuota.memoryGb;

      const rawNetwork =
        body.network && typeof body.network === 'object' && !Array.isArray(body.network)
          ? (body.network as Record<string, unknown>)
          : null;
      const shouldResolveProxyUrl = Boolean(
        rawNetwork && (typeof rawNetwork.proxyUrl === 'string' || rawNetwork.proxyAuth !== undefined),
      );
      let effectiveNetworkInput: unknown = body.network;
      if (rawNetwork && shouldResolveProxyUrl) {
        const resolvedProxy = resolveSubmittedProxyUrl(
          rawNetwork.proxyUrl,
          currentPrefs.network.proxyUrl,
          rawNetwork.proxyAuth,
        );
        if (!resolvedProxy.ok) {
          deps.sendJson(res, 400, {
            ok: false,
            error: redactProxyCredentials(resolvedProxy.message),
            category: resolvedProxy.category,
          });
          return true;
        }
        effectiveNetworkInput = {
          ...rawNetwork,
          proxyUrl: resolvedProxy.proxyUrl,
        };
      }
      const nextNetwork = deps.normalizeNetworkPrefs(effectiveNetworkInput, currentPrefs.network);
      const proxyFieldTouched = Boolean(
        rawNetwork &&
          (rawNetwork.proxyMode !== undefined ||
            rawNetwork.proxyUrl !== undefined ||
            rawNetwork.proxyBypass !== undefined ||
            rawNetwork.proxyAuth !== undefined),
      );
      if (proxyFieldTouched && nextNetwork.proxyMode === 'custom') {
        const validation = validateProxyUrl(nextNetwork.proxyUrl ?? '');
        if (!validation.ok) {
          deps.sendJson(res, 400, {
            ok: false,
            error: redactProxyCredentials(validation.message),
            category: validation.category,
          });
          return true;
        }
      }
      const networkChanged =
        nextNetwork.mode !== currentPrefs.network.mode ||
        nextNetwork.allowedDomains.join(',') !== currentPrefs.network.allowedDomains.join(',');

      const nextScenes = deps.normalizeScenes(body.scenes, currentPrefs.scenes);
      const localeChanged = nextLang !== currentPrefs.language;
      const hasLiveVoiceBody =
        body.liveVoice !== undefined &&
        body.liveVoice !== null &&
        typeof body.liveVoice === 'object' &&
        !Array.isArray(body.liveVoice);
      const nextLiveVoice =
        hasLiveVoiceBody && deps.normalizeLiveVoicePrefs
          ? deps.normalizeLiveVoicePrefs(body.liveVoice, currentPrefs.liveVoice)
          : currentPrefs.liveVoice;

      const hasExternalAccessBody = typeof body.externalAgentAccess === 'boolean';
      const nextExternalAccess = hasExternalAccessBody
        ? (body.externalAgentAccess as boolean)
        : (currentPrefs.externalAgentAccess !== false);
      const externalAccessChanged =
        hasExternalAccessBody && nextExternalAccess !== (currentPrefs.externalAgentAccess !== false);

      deps.saveSystemPreferences({
        ...currentPrefs,
        language: nextLang,
        externalAgentAccess: nextExternalAccess,
        resourceQuotaMode: hasExplicitQuota ? 'manual' : (currentPrefs.resourceQuotaMode ?? 'auto'),
        resourceQuota: { cpuCores: nextCpu, memoryGb: nextMem },
        network: nextNetwork,
        scenes: nextScenes,
        ...(nextLiveVoice ? { liveVoice: nextLiveVoice } : {}),
      });

      if (externalAccessChanged) {
        await deps.setExternalAgentAccess?.(nextExternalAccess);
      }

      if (localeChanged) {
        deps.onLocaleChanged?.({ locale: nextLang, source: 'preferences' });
      }
      if (hasLiveVoiceBody && nextLiveVoice) {
        deps.onLiveVoiceChanged?.({
          ...nextLiveVoice,
          source: 'preferences',
        });
      }

      const egressStatus = networkChanged
        ? await deps.applyAndRecordEgressPolicy({
            mode: nextNetwork.mode,
            allowedDomains: nextNetwork.allowedDomains,
          })
        : deps.getLastEgressStatus();

      deps.sendJson(res, 200, {
        ok: true,
        preferences: sanitizeSystemPreferencesForResponse(deps.getSystemPreferences()),
        appliedQuota: deps.getAppliedQuota(),
        egressStatus,
        restartRequired: deps.isQuotaRestartRequired(),
        limits: {
          maxCpuCores: deps.hostCpuCores,
          maxMemoryGb: maxMem,
          hostCpuCores: deps.hostCpuCores,
          hostMemoryGb: deps.hostMemoryGb,
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/network/proxy-test') {
      const body = (await deps.readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const savedNetwork = deps.getSystemPreferences().network;
      const rawMode = body.proxyMode;
      const mode: RuntimeProxyMode =
        rawMode === 'system' || rawMode === 'custom' || rawMode === 'off'
          ? rawMode
          : savedNetwork.proxyMode === 'custom' ||
              savedNetwork.proxyMode === 'off' ||
              savedNetwork.proxyMode === 'system'
            ? savedNetwork.proxyMode
            : 'system';
      const resolvedProxy = resolveSubmittedProxyUrl(
        body.proxyUrl,
        savedNetwork.proxyUrl,
        body.proxyAuth,
      );
      if (!resolvedProxy.ok) {
        deps.sendJson(res, 200, {
          ok: false,
          mode,
          usedProxy: false,
          latencyMs: 0,
          category: resolvedProxy.category,
          message: redactProxyCredentials(resolvedProxy.message),
        });
        return true;
      }
      const proxyUrl = resolvedProxy.proxyUrl;
      const bypass =
        typeof body.proxyBypass === 'string'
          ? body.proxyBypass.trim()
          : (savedNetwork.proxyBypass ?? DEFAULT_PROXY_BYPASS);
      const runProxyTest = deps.testProxyConnection ?? testProxyConnection;
      const result = await runProxyTest({
        mode,
        proxyUrl,
        bypass,
      });
      deps.sendJson(res, 200, {
        ...result,
        ...(result.message ? { message: redactProxyCredentials(result.message) } : {}),
        ...(result.detail ? { detail: redactProxyCredentials(result.detail) } : {}),
      });
      return true;
    }

    return false;
  };
}
