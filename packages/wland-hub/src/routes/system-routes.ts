import { execFile } from 'node:child_process';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import type { AppIconStore } from '../app-icons.js';
import type { MacAppUpdater } from '../app-updater.js';
import {
  buildCapabilityPackViews,
  CAPABILITY_PRESETS,
  computeRecommendedQuota,
  findCapabilityPack,
  isCapabilityPackId,
  resolveCapabilitySelection,
  type CapabilityPackId,
  type GuestCapabilityState,
} from '../capability-packs.js';
import type { DevPortProxyManager } from '../dev-port-proxy.js';
import type { HostDockerRelayManager } from '../docker-relay.js';
import type { HostEgressProxy } from '../egress-proxy.js';
import type { HostFsRelayManager } from '../hostfs-relay.js';
import type {
  NetworkEgressApplyStatus,
  NetworkEgressMode,
  NetworkEgressPolicy,
  NetworkEgressRefresher,
} from '../network-egress.js';
import { getDefaultGuestArch, openExternalUrlOnHost, type GuestArch } from '../platform.js';
import type { RuntimeBootstrapManager } from '../runtime-bootstrap.js';
import type { ShadowCompositor } from '../shadow-compositor.js';
import type { SpaceConfigManager, SpaceState } from '../space-config.js';
import {
  buildStoreCatalogView,
  collectRequiredCapabilities,
  computeCapabilitiesInUse,
  findStoreItem,
  resolveStoreItemArtifact,
  STORE_CATEGORIES,
} from '../store-registry.js';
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
import type { GuestAppInfo, VmStatus } from '../vm-driver.js';

const execFileAsync = promisify(execFile);

const MAX_WALLPAPER_BYTES = 35 * 1024 * 1024;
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

function isDemoBlockedSystemRoute(method: string, pathname: string): boolean {
  if (method === 'PUT' && pathname === '/api/wallpaper/state') return true;
  if (method === 'POST' && pathname === '/api/wallpaper') return true;
  if (method === 'DELETE' && pathname === '/api/wallpaper') return true;
  if (method === 'POST' && pathname === '/api/store/install') return true;
  if (method === 'DELETE' && pathname === '/api/store/app') return true;
  if (method === 'DELETE' && pathname === '/api/system/egress/violations') return true;
  if (method === 'POST' && pathname === '/api/system/open-external') return true;
  if (method === 'GET' && pathname === '/api/system/uninstall-plan') return true;
  if (method === 'POST' && pathname === '/api/system/uninstall') return true;
  if (method === 'POST' && pathname === '/api/capabilities/install') return true;
  if (method === 'POST' && pathname === '/api/capabilities/uninstall') return true;
  if (method === 'DELETE' && pathname === '/api/capabilities') return true;
  return false;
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

async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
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

export interface SystemPreferences {
  language: string;
  resourceQuota: {
    cpuCores: number;
    memoryGb: number;
  };
  network: {
    mode: NetworkEgressMode;
    allowedDomains: string[];
    followHostProxy: boolean;
    cnMirror: boolean;
  };
  scenes: OnboardingSceneId[];
  wallpaper?: SharedWallpaperState | null;
}

export function createSystemRouteHandler(deps: {
  demoMode: boolean;
  wallpaperDir: string | null;
  preferencesStorePath: string | null;
  hostCpuCores: number;
  hostMemoryGb: number;
  iconStore: AppIconStore;
  appUpdater: MacAppUpdater;
  checkForUpdate?: typeof checkForHi0Update;
  egressProxy: HostEgressProxy | null;
  egressRefresher: NetworkEgressRefresher;
  spaceConfig: SpaceConfigManager | null;
  bootstrap?: RuntimeBootstrapManager;
  shadow?: ShadowCompositor;
  dockerRelay: HostDockerRelayManager;
  hostFsRelay: HostFsRelayManager;
  devPortProxy: DevPortProxyManager;
  recentMcpClients: Map<string, number>;
  vm?: {
    guestArch?: GuestArch;
    status: () => Promise<VmStatus>;
    getEnvironment?: () => Promise<Record<string, unknown>>;
    getCapabilities?: () => Promise<{
      ok: boolean;
      packs?: GuestCapabilityState[];
      enabledIds?: string[];
      error?: string;
    }>;
    installCapabilities?: (ids: string[]) => Promise<{
      ok: boolean;
      installed?: string[];
      failedId?: string;
      packs?: GuestCapabilityState[];
      enabledIds?: string[];
      error?: string;
    }>;
    uninstallCapability?: (id: string) => Promise<{
      ok: boolean;
      removed?: string;
      packs?: GuestCapabilityState[];
      enabledIds?: string[];
      error?: string;
    }>;
    installApp: (
      app: string,
      pkg?: string,
      options?: {
        extraPackages?: string[];
        kind?: string;
        artifactUrl?: string;
        artifactSha256?: string;
      },
    ) => Promise<{ ok: boolean; error?: string }>;
    uninstallApp?: (
      id: string,
    ) => Promise<{ ok: boolean; uninstalled?: string; apps?: GuestAppInfo[]; error?: string }>;
    setTheme?: (theme: 'light' | 'dark') => Promise<Record<string, unknown>>;
  };
  getSystemPreferences: () => SystemPreferences;
  saveSystemPreferences: (next: SystemPreferences) => void;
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
  invalidateAppsCache: () => void;
  extractEnvPythonPackages: (
    envInfo: Record<string, unknown> | null,
  ) => Array<{ name: string; version: string }>;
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
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  sendDemoModeLocked: (res: ServerResponse) => void;
}) {
  let uninstallInFlight = false;

  return async function handleSystemRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (deps.demoMode && isDemoBlockedSystemRoute(req.method ?? 'GET', url.pathname)) {
      deps.sendDemoModeLocked(res);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/wallpaper') {
      const current = findCurrentWallpaper(deps.wallpaperDir);
      const updatedAt = current ? Math.round(current.mtimeMs) : null;
      const wallpaperState = deps.getSystemPreferences().wallpaper ?? null;
      deps.sendJson(res, 200, {
        ok: true,
        hasCustom: Boolean(current),
        url: updatedAt !== null ? `/api/wallpaper/current?v=${updatedAt}` : null,
        updatedAt,
        state: wallpaperState,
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
        const body = await readBinaryBody(req, MAX_WALLPAPER_BYTES);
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
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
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

    if (req.method === 'GET' && url.pathname === '/api/store/catalog') {
      const [vmStatus, envInfo] = await Promise.all([
        deps.vm ? deps.vm.status().catch(() => null) : Promise.resolve(null),
        deps.vm?.getEnvironment ? deps.vm.getEnvironment().catch(() => null) : Promise.resolve(null),
      ]);
      const apps = vmStatus?.apps ?? [];
      const installedPythonPackages = deps.extractEnvPythonPackages(envInfo).map((p) => p.name);
      const items = buildStoreCatalogView({
        apps,
        installedPythonPackages,
      });
      deps.sendJson(res, 200, {
        ok: true,
        categories: STORE_CATEGORIES,
        items,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/store/install') {
      const body = (await deps.readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
      const item = findStoreItem(itemId);
      if (!item) {
        deps.sendJson(res, 404, { ok: false, error: `Unknown store item: ${itemId || '(empty)'}` });
        return true;
      }
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
      const errors: string[] = [];
      let clientAborted = false;
      const onReqClose = () => {
        if (!res.writableEnded) {
          clientAborted = true;
        }
      };
      req.once('close', onReqClose);
      const installedCapabilities: CapabilityPackId[] = [];
      const requiredCaps = collectRequiredCapabilities(item);
      if (requiredCaps.length > 0 && deps.vm?.getCapabilities) {
        const capState = await deps.vm
          .getCapabilities()
          .catch(() => ({ ok: false, packs: [] as GuestCapabilityState[] }));
        const installedCapSet = new Set(
          (capState.packs ?? []).filter((p) => p.installed).map((p) => p.id),
        );
        const missingCaps = requiredCaps.filter((cid) => !installedCapSet.has(cid));
        if (missingCaps.length > 0) {
          if (body.autoInstallCapabilities === false) {
            deps.sendJson(res, 409, {
              ok: false,
              code: 'CAPABILITIES_REQUIRED',
              error: `Required capability packs must be enabled first: ${missingCaps.map((cid) => findCapabilityPack(cid)?.title ?? cid).join(', ')}`,
              missingCapabilities: missingCaps.map((cid) => findCapabilityPack(cid)).filter(Boolean),
            });
            return true;
          }
          if (deps.vm.installCapabilities) {
            const capRes = await deps.vm.installCapabilities(missingCaps);
            if (!capRes.ok) {
              deps.sendJson(res, 500, {
                ok: false,
                error:
                  capRes.error ??
                  `Failed to install required capabilities: ${missingCaps.join(', ')}`,
              });
              return true;
            }
            installedCapabilities.push(...missingCaps);
          }
        }
      }

      if (
        item.kind === 'apt' ||
        item.kind === 'deb-url' ||
        item.kind === 'tarball' ||
        item.kind === 'local-service'
      ) {
        if (!deps.vm || !item.appId) {
          deps.sendJson(res, 501, { ok: false, error: 'App installer unavailable' });
          return true;
        }
        const artifact = resolveStoreItemArtifact(
          item,
          deps.vm.guestArch ?? getDefaultGuestArch(),
        );
        const instRes = await deps.vm.installApp(item.appId, item.pkg, {
          extraPackages: item.extraPackages,
          kind: item.kind,
          artifactUrl: artifact.artifactUrl,
          artifactSha256: artifact.artifactSha256,
        });
        if (!instRes.ok) {
          deps.sendJson(res, 500, { ok: false, error: instRes.error ?? 'Failed to install Linux app' });
          return true;
        }
      } else if (item.kind === 'builtin') {
        // Preinstalled in base runtime image
      } else if (item.kind === 'bundle') {
        if (item.bundleAppIds?.length) {
          for (const subId of item.bundleAppIds) {
            if (clientAborted) break;
            const subItem = findStoreItem(subId);
            if (!subItem) continue;
            if (
              (subItem.kind === 'apt' ||
                subItem.kind === 'deb-url' ||
                subItem.kind === 'tarball' ||
                subItem.kind === 'local-service') &&
              subItem.appId &&
              deps.vm
            ) {
              const subArtifact = resolveStoreItemArtifact(
                subItem,
                deps.vm.guestArch ?? getDefaultGuestArch(),
              );
              const r = await deps.vm.installApp(subItem.appId, subItem.pkg, {
                extraPackages: subItem.extraPackages,
                kind: subItem.kind,
                artifactUrl: subArtifact.artifactUrl,
                artifactSha256: subArtifact.artifactSha256,
              });
              if (!r.ok) errors.push(`${subItem.title}: ${r.error ?? 'failed'}`);
            }
          }
        }
        if (!clientAborted && item.aptPackages?.length && deps.vm) {
          for (const pkg of item.aptPackages) {
            if (clientAborted) break;
            const r = await deps.vm.installApp(pkg, pkg);
            if (!r.ok) errors.push(`${pkg}: ${r.error ?? 'failed'}`);
          }
        }
      }

      req.off('close', onReqClose);
      if (clientAborted || res.writableEnded) {
        return true;
      }

      if (errors.length > 0) {
        deps.sendJson(res, 500, { ok: false, error: errors.join('; ') });
        return true;
      }

      deps.invalidateAppsCache();
      const [vmStatus, envInfo] = await Promise.all([
        deps.vm ? deps.vm.status().catch(() => null) : Promise.resolve(null),
        deps.vm?.getEnvironment ? deps.vm.getEnvironment().catch(() => null) : Promise.resolve(null),
      ]);
      const apps = vmStatus?.apps ?? [];
      const items = buildStoreCatalogView({
        apps,
        installedPythonPackages: deps.extractEnvPythonPackages(envInfo).map((p) => p.name),
      });

      deps.sendJson(res, 200, {
        ok: true,
        itemId: item.id,
        appId: item.appId ?? null,
        installedCapabilities,
        apps,
        categories: STORE_CATEGORIES,
        items,
      });
      return true;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/store/app') {
      if (!deps.vm) {
        deps.sendJson(res, 501, { ok: false, error: 'VM driver not configured' });
        return true;
      }
      let targetId = url.searchParams.get('id')?.trim() ?? '';
      if (!targetId) {
        const body = (await deps.readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        targetId =
          typeof body.appId === 'string'
            ? body.appId.trim()
            : typeof body.itemId === 'string'
              ? body.itemId.trim()
              : typeof body.id === 'string'
                ? body.id.trim()
                : '';
      }
      const item = findStoreItem(targetId);
      const appId = item?.appId ?? targetId;
      if (!appId) {
        deps.sendJson(res, 400, { ok: false, error: 'Missing app id' });
        return true;
      }
      const resUninstall = deps.vm.uninstallApp
        ? await deps.vm.uninstallApp(appId)
        : { ok: false, error: 'App uninstall unavailable' };
      if (!resUninstall.ok) {
        deps.sendJson(res, 400, { ok: false, error: resUninstall.error ?? 'Failed to uninstall app' });
        return true;
      }
      deps.invalidateAppsCache();
      deps.iconStore.invalidate(appId);
      const [vmStatus, envInfo] = await Promise.all([
        deps.vm.status().catch(() => null),
        deps.vm.getEnvironment ? deps.vm.getEnvironment().catch(() => null) : Promise.resolve(null),
      ]);
      const apps = vmStatus?.apps ?? resUninstall.apps ?? [];
      const items = buildStoreCatalogView({
        apps,
        installedPythonPackages: deps.extractEnvPythonPackages(envInfo).map((p) => p.name),
      });
      deps.sendJson(res, 200, { ok: true, appId, apps, categories: STORE_CATEGORIES, items });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/store/export') {
      const [vmStatus, envInfo] = await Promise.all([
        deps.vm ? deps.vm.status().catch(() => null) : Promise.resolve(null),
        deps.vm?.getEnvironment ? deps.vm.getEnvironment().catch(() => null) : Promise.resolve(null),
      ]);
      const apps = vmStatus?.apps ?? [];
      const manifest = {
        schema: 'hi0.space-manifest.v1',
        exportedAt: new Date().toISOString(),
        resources: deps.getAppliedQuota(),
        linuxApps: apps
          .filter((a) => (a.kind === 'catalog' || a.kind === 'desktop') && a.installed)
          .map((a) => ({ id: a.id, title: a.title })),
        pythonPackages: deps.extractEnvPythonPackages(envInfo).map((p) =>
          p.version ? `${p.name}==${p.version}` : p.name,
        ),
      };
      deps.sendJson(res, 200, { ok: true, manifest });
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
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
      deps.egressProxy?.clearViolations();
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
      if (deps.demoMode || skipOutboundCheck) {
        deps.sendJson(res, 200, {
          ok: true,
          demoMode: deps.demoMode || undefined,
          currentVersion: CURRENT_HI0_VERSION,
          latestVersion: CURRENT_HI0_VERSION,
          updateAvailable: false,
          canSelfUpdate: deps.demoMode ? false : deps.appUpdater.canSelfUpdate(),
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
      const result = await checkForHi0Update({ force });
      deps.sendJson(res, 200, {
        ...result,
        canSelfUpdate: deps.appUpdater.canSelfUpdate(),
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/update-status') {
      deps.sendJson(res, 200, {
        ok: true,
        canSelfUpdate: deps.demoMode ? false : deps.appUpdater.canSelfUpdate(),
        updater: deps.appUpdater.getSnapshot(),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/update-download') {
      if (deps.demoMode || !deps.appUpdater.canSelfUpdate()) {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'In-app self-update is only supported in an installed Hi0 Computer app',
        });
        return true;
      }
      await deps.readJsonBody(req);
      const checkFn = deps.checkForUpdate ?? checkForHi0Update;
      const updateOpts = { forAutoApply: true, allowUnsignedFallback: false } as const;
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
      if (process.env.HI0_UPDATE_PUBLIC_KEY?.trim() && latest.signatureVerified !== true) {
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
      });
      deps.sendJson(res, 200, { ok: true, updater });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/update-apply') {
      if (deps.demoMode || !deps.appUpdater.canSelfUpdate()) {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'In-app self-update is only supported in an installed Hi0 Computer app',
        });
        return true;
      }
      try {
        const updater = deps.appUpdater.applyUpdateAndRestart();
        deps.sendJson(res, 200, { ok: true, updater });
      } catch (err) {
        deps.sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/uninstall-plan') {
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
      try {
        const plan = await inspectUninstallPlan(deps.buildUninstallerDeps());
        deps.sendJson(res, 200, { ok: true, plan });
      } catch (err) {
        deps.sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/uninstall') {
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
      if (uninstallInFlight) {
        deps.sendJson(res, 409, { ok: false, error: 'Uninstall is already in progress' });
        return true;
      }
      const body = await deps.readJsonBody(req);
      if (body.confirm !== true) {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'Explicit confirm: true is required to uninstall Hi0 Computer',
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
            deps.egressRefresher.sync({ mode: 'all', allowedDomains: [] });
            deps.shadow?.disconnect();
            await Promise.allSettled([
              deps.dockerRelay.stop(),
              deps.hostFsRelay.stop(),
              deps.devPortProxy.close(),
            ]);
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
        deps.sendJson(res, result.ok ? 200 : 500, {
          ok: result.ok,
          result,
          ...(result.errors.length > 0 ? { error: result.errors.join('; ') } : {}),
        });
      } catch (err) {
        deps.sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        uninstallInFlight = false;
        if (!willQuit && !uninstallOpts.dryRun) {
          deps.bootstrap?.setVmReconfiguring?.(false);
        }
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/preferences') {
      deps.sendJson(res, 200, {
        ok: true,
        demoMode: deps.demoMode,
        persisted: Boolean(deps.preferencesStorePath && existsSync(deps.preferencesStorePath)),
        preferences: deps.getSystemPreferences(),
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

      const nextNetwork = deps.normalizeNetworkPrefs(body.network, currentPrefs.network);
      const networkChanged =
        nextNetwork.mode !== currentPrefs.network.mode ||
        nextNetwork.allowedDomains.join(',') !== currentPrefs.network.allowedDomains.join(',');

      if (
        deps.demoMode &&
        (nextCpu !== currentPrefs.resourceQuota.cpuCores ||
          nextMem !== currentPrefs.resourceQuota.memoryGb ||
          networkChanged)
      ) {
        deps.sendDemoModeLocked(res);
        return true;
      }

      const nextScenes = deps.normalizeScenes(body.scenes, currentPrefs.scenes);
      const localeChanged = nextLang !== currentPrefs.language;

      deps.saveSystemPreferences({
        ...currentPrefs,
        language: nextLang,
        resourceQuota: { cpuCores: nextCpu, memoryGb: nextMem },
        network: nextNetwork,
        scenes: nextScenes,
      });

      if (localeChanged) {
        deps.onLocaleChanged?.({ locale: nextLang, source: 'preferences' });
      }

      const egressStatus = networkChanged
        ? await deps.applyAndRecordEgressPolicy({
            mode: nextNetwork.mode,
            allowedDomains: nextNetwork.allowedDomains,
          })
        : deps.getLastEgressStatus();

      deps.sendJson(res, 200, {
        ok: true,
        preferences: deps.getSystemPreferences(),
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

    if (req.method === 'GET' && url.pathname === '/api/capabilities') {
      const [guestCaps, vmStatus] = await Promise.all([
        deps.vm?.getCapabilities
          ? deps.vm
              .getCapabilities()
              .catch(() => ({ ok: false, packs: [] as GuestCapabilityState[] }))
          : Promise.resolve({ ok: false, packs: [] as GuestCapabilityState[] }),
        deps.vm ? deps.vm.status().catch(() => null) : Promise.resolve(null),
      ]);
      const inUse = computeCapabilitiesInUse(vmStatus?.apps ?? []);
      const packs = buildCapabilityPackViews(guestCaps.packs ?? [], inUse);
      const enabledIds = packs.filter((p) => p.installed).map((p) => p.id);
      const maxMem = Math.max(4, Math.floor(deps.hostMemoryGb * 0.75));
      const recommendedQuota = computeRecommendedQuota(enabledIds, [], {
        maxCpuCores: deps.hostCpuCores,
        maxMemoryGb: maxMem,
      });
      deps.sendJson(res, 200, {
        ok: true,
        packs,
        presets: CAPABILITY_PRESETS,
        enabledIds,
        recommendedQuota,
        currentQuota: deps.getSystemPreferences().resourceQuota,
        appliedQuota: deps.getAppliedQuota(),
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

    if (req.method === 'POST' && url.pathname === '/api/capabilities/install') {
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
      if (!deps.vm?.installCapabilities) {
        deps.sendJson(res, 501, { ok: false, error: 'Capability pack manager unavailable' });
        return true;
      }
      const body = (await deps.readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const rawIds: string[] = [];
      if (typeof body.id === 'string' && body.id.trim()) rawIds.push(body.id.trim());
      if (Array.isArray(body.ids)) {
        for (const v of body.ids) {
          if (typeof v === 'string' && v.trim()) rawIds.push(v.trim());
        }
      }
      const rawPresetIds: string[] = [];
      if (typeof body.presetId === 'string' && body.presetId.trim()) {
        rawPresetIds.push(body.presetId.trim());
      }
      if (Array.isArray(body.presetIds)) {
        for (const v of body.presetIds) {
          if (typeof v === 'string' && v.trim()) rawPresetIds.push(v.trim());
        }
      }
      const resolved = resolveCapabilitySelection({ ids: rawIds, presetIds: rawPresetIds });
      if (resolved.unknown.length > 0) {
        deps.sendJson(res, 400, {
          ok: false,
          error: `Unknown capability pack or preset: ${resolved.unknown.join(', ')}`,
        });
        return true;
      }
      if (resolved.ids.length === 0) {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'Provide at least one capability id or presetId',
        });
        return true;
      }

      const instRes = await deps.vm.installCapabilities(resolved.ids);
      const maxMem = Math.max(4, Math.floor(deps.hostMemoryGb * 0.75));
      const recommendedQuota = computeRecommendedQuota(resolved.ids, rawPresetIds, {
        maxCpuCores: deps.hostCpuCores,
        maxMemoryGb: maxMem,
      });

      const currentPrefs = deps.getSystemPreferences();
      if (instRes.ok && body.applyRecommendedQuota === true && recommendedQuota) {
        const nextCpu = Math.max(currentPrefs.resourceQuota.cpuCores, recommendedQuota.cpuCores);
        const nextMem = Math.max(currentPrefs.resourceQuota.memoryGb, recommendedQuota.memoryGb);
        if (
          nextCpu !== currentPrefs.resourceQuota.cpuCores ||
          nextMem !== currentPrefs.resourceQuota.memoryGb
        ) {
          deps.saveSystemPreferences({
            ...currentPrefs,
            resourceQuota: { cpuCores: nextCpu, memoryGb: nextMem },
          });
        }
      }

      const vmStatus = deps.vm ? await deps.vm.status().catch(() => null) : null;
      const inUse = computeCapabilitiesInUse(vmStatus?.apps ?? []);
      const packs = buildCapabilityPackViews(instRes.packs ?? [], inUse);
      const enabledIds = packs.filter((p) => p.installed).map((p) => p.id);

      deps.sendJson(res, instRes.ok ? 200 : 500, {
        ok: instRes.ok,
        ...(instRes.error ? { error: instRes.error } : {}),
        ...(instRes.failedId ? { failedId: instRes.failedId } : {}),
        installed: instRes.installed ?? [],
        packs,
        presets: CAPABILITY_PRESETS,
        enabledIds,
        recommendedQuota,
        currentQuota: deps.getSystemPreferences().resourceQuota,
        appliedQuota: deps.getAppliedQuota(),
        restartRequired: deps.isQuotaRestartRequired(),
      });
      return true;
    }

    if (
      (req.method === 'POST' && url.pathname === '/api/capabilities/uninstall') ||
      (req.method === 'DELETE' && url.pathname === '/api/capabilities')
    ) {
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
      if (!deps.vm?.uninstallCapability) {
        deps.sendJson(res, 501, { ok: false, error: 'Capability pack manager unavailable' });
        return true;
      }
      const body =
        req.method === 'POST'
          ? ((await deps.readJsonBody(req).catch(() => ({}))) as Record<string, unknown>)
          : ({} as Record<string, unknown>);
      const packId = (
        (typeof body.id === 'string' ? body.id : '') ||
        url.searchParams.get('id') ||
        ''
      ).trim();
      const force = body.force === true || url.searchParams.get('force') === 'true';
      if (!packId || !isCapabilityPackId(packId)) {
        deps.sendJson(res, 400, {
          ok: false,
          error: `Unknown capability pack: ${packId || '(empty)'}`,
        });
        return true;
      }
      const vmStatus = deps.vm ? await deps.vm.status().catch(() => null) : null;
      const inUse = computeCapabilitiesInUse(vmStatus?.apps ?? []);
      const dependents = inUse[packId] ?? [];
      if (dependents.length > 0 && !force) {
        deps.sendJson(res, 409, {
          ok: false,
          code: 'CAPABILITY_IN_USE',
          error: `Installed apps depend on this capability pack: ${dependents.join(', ')}`,
          inUseBy: dependents,
        });
        return true;
      }
      const rmRes = await deps.vm.uninstallCapability(packId);
      const packs = buildCapabilityPackViews(rmRes.packs ?? [], inUse);
      const enabledIds = packs.filter((p) => p.installed).map((p) => p.id);
      deps.sendJson(res, rmRes.ok ? 200 : 500, {
        ok: rmRes.ok,
        ...(rmRes.error ? { error: rmRes.error } : {}),
        removed: rmRes.removed ?? null,
        packs,
        presets: CAPABILITY_PRESETS,
        enabledIds,
        currentQuota: deps.getSystemPreferences().resourceQuota,
        appliedQuota: deps.getAppliedQuota(),
        restartRequired: deps.isQuotaRestartRequired(),
      });
      return true;
    }

    return false;
  };
}
