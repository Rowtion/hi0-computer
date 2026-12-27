import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { proxyFetch } from './proxy-fetch.js';
import { verifyReleaseManifestSignature } from './update-signature.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version?: string };

export const CURRENT_HI0_VERSION =
  (process.env.HI0_APP_VERSION ?? pkg.version ?? '0.4.0').trim();
export const DEFAULT_UPDATE_MANIFEST_URL =
  'https://dl.hi0.dev/releases/latest.json';
export const DEFAULT_RELEASES_API_URL =
  'https://api.github.com/repos/Rowtion/hi0-computer/releases?per_page=8';
export const DEFAULT_RELEASES_PAGE_URL =
  'https://github.com/Rowtion/hi0-computer/releases/latest';

/**
 * Statically pinned production Ed25519 release manifest public key(s) (base64 raw/SPKI or PEM).
 * Supports multiple keys so clients can verify manifests across signing key rotations.
 */
const STATIC_DEFAULT_UPDATE_PUBLIC_KEYS: readonly string[] = [];

function loadBuildPinnedUpdatePublicKeys(): string[] {
  try {
    const raw = readFileSync(new URL('./pinned-update-keys.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { keys?: unknown } | unknown;
    const list =
      parsed && typeof parsed === 'object' && Array.isArray((parsed as { keys?: unknown }).keys)
        ? ((parsed as { keys: unknown[] }).keys.filter((k): k is string => typeof k === 'string'))
        : Array.isArray(parsed)
          ? parsed.filter((k): k is string => typeof k === 'string')
          : [];
    return normalizePublicKeyList(list);
  } catch {
    return [];
  }
}

function normalizePublicKeyList(
  input: string | readonly string[] | null | undefined,
): string[] {
  if (!input) return [];
  const rawList = typeof input === 'string' ? [input] : input;
  const out: string[] = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const normalized =
      trimmed.includes('BEGIN PUBLIC KEY') && trimmed.includes('\\n')
        ? trimmed.replace(/\\n/g, '\n')
        : trimmed;
    const pemRe = /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g;
    let matchedPem = false;
    let m: RegExpExecArray | null;
    while ((m = pemRe.exec(normalized)) !== null) {
      matchedPem = true;
      out.push(m[0].trim());
    }
    const remainder = matchedPem ? normalized.replace(pemRe, '') : normalized;
    for (const part of remainder.split(',')) {
      const key = part.trim();
      if (key) out.push(key);
    }
  }
  return Array.from(new Set(out));
}

/**
 * Pinned production Ed25519 release manifest public key(s) (base64 raw/SPKI or PEM).
 * Combines statically pinned keys with keys injected at release build time via
 * `HI0_UPDATE_PUBLIC_KEY` into `dist/pinned-update-keys.json`.
 * Supports multiple keys so clients can verify manifests across signing key rotations.
 */
export const DEFAULT_UPDATE_PUBLIC_KEYS: readonly string[] = Object.freeze(
  normalizePublicKeyList([
    ...STATIC_DEFAULT_UPDATE_PUBLIC_KEYS,
    ...loadBuildPinnedUpdatePublicKeys(),
  ]),
);

export function hasConfiguredUpdatePublicKeys(
  explicitKeys?: string | readonly string[] | null,
): boolean {
  if (explicitKeys !== undefined) {
    return normalizePublicKeyList(explicitKeys).length > 0;
  }
  return (
    normalizePublicKeyList(process.env.HI0_UPDATE_PUBLIC_KEY).length > 0 ||
    normalizePublicKeyList(DEFAULT_UPDATE_PUBLIC_KEYS).length > 0
  );
}

const ALLOWED_EXTERNAL_EXACT_HOSTS = new Set([
  'auth.openai.com',
  'chatgpt.com',
  'accounts.x.ai',
  'x.ai',
  'hi0.dev',
  'www.hi0.dev',
  'dl.hi0.dev',
  'hi0.app',
]);

/**
 * Validates URLs permitted to open in the host default browser via
 * `/api/system/open-external` (OAuth providers + official Hi0 releases/site).
 */
export function parseAllowedExternalHostUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_EXTERNAL_EXACT_HOSTS.has(host) || host.endsWith('.hi0.app')) {
    return parsed;
  }
  if (host === 'github.com' && /^\/rowtion\/hi0(?:-computer)?(\/|$)/i.test(parsed.pathname)) {
    return parsed;
  }
  return null;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
}

export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

/**
 * Standard SemVer 2.0 comparison supporting prereleases:
 * 0.1.0-alpha.1 < 0.1.0-alpha.2 < 0.1.0-beta.1 < 0.1.0 < 0.2.0
 */
export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return aRaw.localeCompare(bRaw);
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    if (typeof ai === 'number' && typeof bi === 'number') return ai - bi;
    if (typeof ai === 'number') return -1;
    if (typeof bi === 'number') return 1;
    return ai.localeCompare(bi);
  }
  return 0;
}

export interface UpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  prerelease: boolean;
  releaseName: string | null;
  releaseUrl: string;
  downloadUrl: string;
  sha256?: string | null;
  sizeBytes?: number | null;
  canSelfUpdate?: boolean;
  signatureVerified?: boolean;
  source?: 'manifest' | 'github-api';
  publishedAt: string | null;
  notes: string | null;
  checkedAt: number;
  error?: string;
}

export interface Hi0ReleasePlatformArtifact {
  url?: string;
  sha256?: string;
  sizeBytes?: number;
}

export interface Hi0ReleaseManifest {
  version?: string;
  releaseName?: string;
  prerelease?: boolean;
  releaseUrl?: string;
  publishedAt?: string;
  notes?: string;
  platforms?: Record<string, Hi0ReleasePlatformArtifact>;
  signatureAlg?: string;
  signature?: string;
}

interface GithubReleaseAsset {
  name?: string;
  browser_download_url?: string;
}

interface GithubReleaseItem {
  tag_name?: string;
  name?: string;
  draft?: boolean;
  prerelease?: boolean;
  html_url?: string;
  published_at?: string;
  body?: string;
  assets?: GithubReleaseAsset[];
}

const CACHE_TTL_MS = 30 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 6000;
let cachedResult: UpdateCheckResult | null = null;

export function clearUpdateCheckCache() {
  cachedResult = null;
}

export function selectReleaseDownloadAsset(
  assets: readonly GithubReleaseAsset[] | undefined,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  linuxPackageFormat?: 'appimage' | 'tarball',
): GithubReleaseAsset | undefined {
  if (!Array.isArray(assets) || assets.length === 0) return undefined;
  const valid = assets.filter(
    (a): a is { name: string; browser_download_url: string } =>
      typeof a?.name === 'string' &&
      typeof a?.browser_download_url === 'string' &&
      a.browser_download_url.startsWith('https://'),
  );
  if (platform === 'win32') {
    const isArm64 = arch === 'arm64';
    const archRe = isArm64 ? /arm64/i : /(x64|amd64|x86_64)/i;
    return (
      valid.find((a) => archRe.test(a.name) && /\.(exe|msi)$/i.test(a.name)) ??
      valid.find((a) => /\.(exe|msi)$/i.test(a.name) && !/arm64/i.test(a.name)) ??
      valid.find((a) => archRe.test(a.name) && /\.zip$/i.test(a.name))
    );
  }
  if (platform === 'darwin') {
    const isArm64 = arch === 'arm64';
    return (
      valid.find((a) => /\.dmg$/i.test(a.name) && (isArm64 ? /arm64/i.test(a.name) : !/arm64/i.test(a.name))) ??
      valid.find((a) => /\.dmg$/i.test(a.name))
    );
  }
  const isArm64 = arch === 'arm64';
  const archRe = isArm64 ? /(arm64|aarch64)/i : /(x64|amd64|x86_64)/i;
  if (linuxPackageFormat === 'appimage') {
    return (
      valid.find((a) => archRe.test(a.name) && /\.appimage$/i.test(a.name)) ??
      valid.find((a) => /\.appimage$/i.test(a.name) && !(!isArm64 && /(arm64|aarch64)/i.test(a.name)))
    );
  }
  if (linuxPackageFormat === 'tarball') {
    return (
      valid.find((a) => archRe.test(a.name) && /\.(tar\.gz|tgz|tar)$/i.test(a.name)) ??
      valid.find((a) => /\.(tar\.gz|tgz|tar)$/i.test(a.name) && !(!isArm64 && /(arm64|aarch64)/i.test(a.name)))
    );
  }
  return (
    valid.find((a) => archRe.test(a.name) && /\.appimage$/i.test(a.name)) ??
    valid.find((a) => archRe.test(a.name) && /\.(tar\.gz|tgz|tar)$/i.test(a.name)) ??
    valid.find((a) => /\.appimage$/i.test(a.name)) ??
    valid.find((a) => /\.(tar\.gz|tgz|tar)$/i.test(a.name))
  );
}

function isUrlMatchingLinuxFormat(urlStr: string, format: 'appimage' | 'tarball'): boolean {
  let pathname = urlStr.toLowerCase();
  try {
    pathname = new URL(urlStr).pathname.toLowerCase();
  } catch {
    // Use raw string fallback
  }
  if (format === 'appimage') return pathname.endsWith('.appimage');
  return pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz') || pathname.endsWith('.tar');
}

function parseManifestUpdateResult(
  manifest: Hi0ReleaseManifest,
  currentVersion: string,
  now: number,
  platform: NodeJS.Platform,
  arch: string,
  linuxPackageFormat?: 'appimage' | 'tarball',
  windowsPackageFormat?: 'installer' | 'portable',
): UpdateCheckResult | null {
  if (!manifest || typeof manifest.version !== 'string' || !parseSemver(manifest.version)) {
    return null;
  }
  const latestVersion = manifest.version.trim().replace(/^v/i, '');
  const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
  const releaseUrl =
    typeof manifest.releaseUrl === 'string' && manifest.releaseUrl.trim()
      ? manifest.releaseUrl.trim()
      : DEFAULT_RELEASES_PAGE_URL;
  const isPortableWindows = platform === 'win32' && windowsPackageFormat === 'portable';
  const platformKey = `${platform}-${arch}`;
  const formatSpecificArtifact =
    platform === 'linux' && linuxPackageFormat
      ? (manifest.platforms?.[`${platformKey}-${linuxPackageFormat}`] ??
        (linuxPackageFormat === 'tarball'
          ? manifest.platforms?.[`${platformKey}-tar`]
          : undefined))
      : undefined;
  const artifact = isPortableWindows
    ? undefined
    : (formatSpecificArtifact ??
      manifest.platforms?.[platformKey] ??
      (platform === 'darwin' ? manifest.platforms?.['darwin-arm64'] : undefined));
  const downloadUrl =
    typeof artifact?.url === 'string' && artifact.url.startsWith('https://')
      ? artifact.url.trim()
      : releaseUrl;
  const isMismatchedLinuxFormat =
    platform === 'linux' &&
    Boolean(linuxPackageFormat) &&
    (downloadUrl === releaseUrl || !isUrlMatchingLinuxFormat(downloadUrl, linuxPackageFormat!));
  const sha256 =
    typeof artifact?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(artifact.sha256.trim())
      ? artifact.sha256.trim().toLowerCase()
      : null;
  const sizeBytes =
    typeof artifact?.sizeBytes === 'number' && Number.isFinite(artifact.sizeBytes) && artifact.sizeBytes > 0
      ? Math.round(artifact.sizeBytes)
      : null;
  const notesRaw = typeof manifest.notes === 'string' ? manifest.notes.trim() : '';
  const notes = notesRaw ? (notesRaw.length > 600 ? `${notesRaw.slice(0, 597)}...` : notesRaw) : null;
  const isUnsignedWindows =
    platform === 'win32' &&
    !process.env.HI0_WINDOWS_SIGNER_SUBJECT?.trim() &&
    !process.env.HI0_WINDOWS_SIGNER_THUMBPRINT?.trim();
  return {
    ok: true,
    currentVersion,
    latestVersion,
    updateAvailable,
    ...(isUnsignedWindows || isPortableWindows || isMismatchedLinuxFormat ? { canSelfUpdate: false } : {}),
    prerelease: Boolean(manifest.prerelease),
    releaseName:
      typeof manifest.releaseName === 'string' && manifest.releaseName.trim()
        ? manifest.releaseName.trim()
        : `v${latestVersion}`,
    releaseUrl,
    downloadUrl,
    sha256,
    sizeBytes,
    publishedAt: typeof manifest.publishedAt === 'string' ? manifest.publishedAt : null,
    notes,
    checkedAt: now,
  };
}

export async function checkForHi0Update(options: {
  currentVersion?: string;
  force?: boolean;
  manifestUrl?: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Target Linux installation format (`appimage` or `tarball`) when resolving in-app update assets. */
  linuxPackageFormat?: 'appimage' | 'tarball';
  /** Target Windows installation format (`installer` or `portable`); portable builds fall back to `releaseUrl`. */
  windowsPackageFormat?: 'installer' | 'portable';
  /**
   * Optional Ed25519 public key or list of pinned keys (base64 raw/SPKI or PEM).
   * Falls back to `HI0_UPDATE_PUBLIC_KEY` env override when set, otherwise `DEFAULT_UPDATE_PUBLIC_KEYS`.
   */
  publicKey?: string | readonly string[] | null;
  /**
   * Reject unsigned manifests when a publicKey is configured (always `true` when `forAutoApply` is `true`).
   * Defaults to `true` whenever a public key is configured (fail-closed against signature-stripping downgrades).
   */
  requireSignature?: boolean;
  /**
   * Allow fallback to the unsigned GitHub Releases API when the signed manifest is unavailable.
   * Always `false` when `forAutoApply` is `true`; otherwise defaults to `!requireSignature`.
   */
  allowUnsignedFallback?: boolean;
  /** When true (auto-download/auto-apply), requires a valid Ed25519 signature and disallows unsigned fallback. */
  forAutoApply?: boolean;
  /** Per-request timeout in milliseconds for each outbound fetch (defaults to 6000 ms). */
  requestTimeoutMs?: number;
} = {}): Promise<UpdateCheckResult> {
  const currentVersion = (options.currentVersion ?? CURRENT_HI0_VERSION).trim().replace(/^v/i, '');
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const configuredPublicKeys: string[] =
    options.publicKey !== undefined
      ? normalizePublicKeyList(options.publicKey)
      : (() => {
          const envKeys = normalizePublicKeyList(process.env.HI0_UPDATE_PUBLIC_KEY);
          return envKeys.length > 0 ? envKeys : normalizePublicKeyList(DEFAULT_UPDATE_PUBLIC_KEYS);
        })();
  const forAutoApply = Boolean(options.forAutoApply);
  const requireSignature = forAutoApply
    ? true
    : options.requireSignature !== undefined
      ? Boolean(options.requireSignature)
      : configuredPublicKeys.length > 0;
  const allowUnsignedFallback = forAutoApply
    ? false
    : options.allowUnsignedFallback !== undefined
      ? Boolean(options.allowUnsignedFallback)
      : !requireSignature;
  const now = Date.now();
  if (
    !options.force &&
    !options.manifestUrl &&
    !options.apiUrl &&
    !options.fetchImpl &&
    !options.linuxPackageFormat &&
    options.windowsPackageFormat !== 'portable' &&
    options.publicKey === undefined &&
    !options.requireSignature &&
    !forAutoApply &&
    options.allowUnsignedFallback === undefined &&
    cachedResult &&
    cachedResult.ok &&
    cachedResult.currentVersion === currentVersion &&
    now - cachedResult.checkedAt < CACHE_TTL_MS
  ) {
    return cachedResult;
  }

  const fetchFn = options.fetchImpl ?? proxyFetch;
  const configuredMirrorManifestUrl = (() => {
    const rawMirror = process.env.HI0_UPDATE_MIRROR_URL?.trim();
    if (!rawMirror) return null;
    try {
      const parsed = new URL(rawMirror);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
      const basePath = parsed.pathname.replace(/\/+$/, '');
      parsed.pathname = `${basePath}/releases/latest.json`;
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return null;
    }
  })();
  const manifestUrls: string[] = options.manifestUrl
    ? [options.manifestUrl]
    : options.apiUrl
      ? []
      : configuredMirrorManifestUrl && configuredMirrorManifestUrl !== DEFAULT_UPDATE_MANIFEST_URL
        ? [configuredMirrorManifestUrl, DEFAULT_UPDATE_MANIFEST_URL]
        : [DEFAULT_UPDATE_MANIFEST_URL];
  const apiUrl = options.apiUrl ?? DEFAULT_RELEASES_API_URL;
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === 'number' &&
    Number.isFinite(options.requestTimeoutMs) &&
    options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  const withRequestTimeout = async <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      return await run(controller.signal);
    } finally {
      clearTimeout(timeout);
    }
  };

  try {
    let raw: unknown = null;
    let lastHttpStatus: number | null = null;
    let lastManifestAborted = false;

    for (const manifestUrl of manifestUrls) {
      try {
        const manifestAttempt = await withRequestTimeout(async (signal) => {
          const mRes = await fetchFn(manifestUrl, {
            headers: {
              Accept: 'application/json',
              'User-Agent': `Hi0-Computer/${currentVersion}`,
            },
            signal,
          });
          if (!mRes.ok) {
            return { ok: false as const, status: mRes.status };
          }
          const mJson = (await mRes.json()) as unknown;
          return { ok: true as const, json: mJson };
        });

        if (!manifestAttempt.ok) {
          lastHttpStatus = manifestAttempt.status;
          lastManifestAborted = false;
          continue;
        }

        lastManifestAborted = false;
        const mJson = manifestAttempt.json;
        if (mJson && typeof mJson === 'object' && !Array.isArray(mJson)) {
          const manifestObj = mJson as Hi0ReleaseManifest;
          let signatureVerified = false;
          const hasSig = typeof manifestObj.signature === 'string' && manifestObj.signature.trim().length > 0;
          if (configuredPublicKeys.length > 0) {
            if (hasSig || requireSignature) {
              let lastReason = 'verification failed';
              for (const key of configuredPublicKeys) {
                const verification = verifyReleaseManifestSignature(
                  manifestObj as unknown as Record<string, unknown>,
                  key,
                );
                if (verification.valid) {
                  signatureVerified = true;
                  break;
                }
                if (verification.reason) {
                  lastReason = verification.reason;
                }
              }
              if (!signatureVerified) {
                return {
                  ok: false,
                  currentVersion,
                  latestVersion: null,
                  updateAvailable: false,
                  prerelease: false,
                  releaseName: null,
                  releaseUrl: DEFAULT_RELEASES_PAGE_URL,
                  downloadUrl: DEFAULT_RELEASES_PAGE_URL,
                  sha256: null,
                  sizeBytes: null,
                  signatureVerified: false,
                  publishedAt: null,
                  notes: null,
                  checkedAt: now,
                  error: `Release manifest signature rejected: ${lastReason}`,
                };
              }
            }
          } else if (requireSignature) {
            return {
              ok: false,
              currentVersion,
              latestVersion: null,
              updateAvailable: false,
              prerelease: false,
              releaseName: null,
              releaseUrl: DEFAULT_RELEASES_PAGE_URL,
              downloadUrl: DEFAULT_RELEASES_PAGE_URL,
              sha256: null,
              sizeBytes: null,
              signatureVerified: false,
              publishedAt: null,
              notes: null,
              checkedAt: now,
              error: 'Release manifest signature rejected: no pinned Ed25519 update public key is configured',
            };
          }
          if (forAutoApply && !signatureVerified) {
            return {
              ok: false,
              currentVersion,
              latestVersion: null,
              updateAvailable: false,
              prerelease: false,
              releaseName: null,
              releaseUrl: DEFAULT_RELEASES_PAGE_URL,
              downloadUrl: DEFAULT_RELEASES_PAGE_URL,
              sha256: null,
              sizeBytes: null,
              signatureVerified: false,
              publishedAt: null,
              notes: null,
              checkedAt: now,
              error: 'Release manifest signature verification required for automatic update',
            };
          }
          const parsed = parseManifestUpdateResult(
            manifestObj,
            currentVersion,
            now,
            platform,
            arch,
            options.linuxPackageFormat,
            options.windowsPackageFormat,
          );
          if (parsed) {
            parsed.signatureVerified = signatureVerified;
            parsed.source = 'manifest';
            if (
              !options.manifestUrl &&
              !options.apiUrl &&
              !options.fetchImpl &&
              !options.linuxPackageFormat &&
              options.windowsPackageFormat !== 'portable' &&
              options.publicKey === undefined &&
              !forAutoApply
            ) {
              cachedResult = parsed;
            }
            return parsed;
          }
        } else if (Array.isArray(mJson)) {
          if (!allowUnsignedFallback) {
            return {
              ok: false,
              currentVersion,
              latestVersion: null,
              updateAvailable: false,
              prerelease: false,
              releaseName: null,
              releaseUrl: DEFAULT_RELEASES_PAGE_URL,
              downloadUrl: DEFAULT_RELEASES_PAGE_URL,
              sha256: null,
              sizeBytes: null,
              signatureVerified: false,
              publishedAt: null,
              notes: null,
              checkedAt: now,
              error: 'Signed release manifest required; unsigned GitHub API payload rejected',
            };
          }
          raw = mJson;
          break;
        }
      } catch (err) {
        lastManifestAborted = (err as Error)?.name === 'AbortError';
        // Move to next manifest candidate or GitHub Releases API fallback (when allowed)
      }
    }

    if (raw === null) {
      if (!allowUnsignedFallback) {
        return {
          ok: false,
          currentVersion,
          latestVersion: null,
          updateAvailable: false,
          prerelease: false,
          releaseName: null,
          releaseUrl: DEFAULT_RELEASES_PAGE_URL,
          downloadUrl: DEFAULT_RELEASES_PAGE_URL,
          sha256: null,
          sizeBytes: null,
          signatureVerified: false,
          publishedAt: null,
          notes: null,
          checkedAt: now,
          error: lastManifestAborted
            ? 'Timeout'
            : `Release manifest unavailable${lastHttpStatus ? ` (HTTP ${lastHttpStatus})` : ''}; unsigned GitHub Releases API fallback is disallowed`,
        };
      }
      const apiAttempt = await withRequestTimeout(async (signal) => {
        const res = await fetchFn(apiUrl, {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `Hi0-Computer/${currentVersion}`,
          },
          signal,
        });
        if (!res.ok) {
          return { ok: false as const, status: res.status };
        }
        const json = (await res.json()) as unknown;
        return { ok: true as const, json };
      });
      if (!apiAttempt.ok) {
        return {
          ok: false,
          currentVersion,
          latestVersion: null,
          updateAvailable: false,
          prerelease: false,
          releaseName: null,
          releaseUrl: DEFAULT_RELEASES_PAGE_URL,
          downloadUrl: DEFAULT_RELEASES_PAGE_URL,
          sha256: null,
          sizeBytes: null,
          publishedAt: null,
          notes: null,
          checkedAt: now,
          error: `GitHub API HTTP ${apiAttempt.status}${lastHttpStatus ? ` (manifest HTTP ${lastHttpStatus})` : ''}`,
        };
      }
      raw = apiAttempt.json;
    }

    const list: GithubReleaseItem[] = Array.isArray(raw) ? raw : [];
    const candidates = list
      .filter((item) => item && !item.draft && typeof item.tag_name === 'string' && parseSemver(item.tag_name))
      .sort((a, b) => compareSemver(b.tag_name ?? '', a.tag_name ?? ''));

    const latest = candidates[0] ?? null;
    if (!latest || !latest.tag_name) {
      const result: UpdateCheckResult = {
        ok: true,
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        prerelease: false,
        releaseName: null,
        releaseUrl: DEFAULT_RELEASES_PAGE_URL,
        downloadUrl: DEFAULT_RELEASES_PAGE_URL,
        sha256: null,
        sizeBytes: null,
        publishedAt: null,
        notes: null,
        checkedAt: now,
      };
      if (!options.manifestUrl && !options.apiUrl && !options.fetchImpl) cachedResult = result;
      return result;
    }

    const latestVersion = latest.tag_name.trim().replace(/^v/i, '');
    const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
    const releaseUrl =
      typeof latest.html_url === 'string' && latest.html_url.trim()
        ? latest.html_url.trim()
        : DEFAULT_RELEASES_PAGE_URL;
    const isPortableWindows = platform === 'win32' && options.windowsPackageFormat === 'portable';
    const matchedAsset = isPortableWindows
      ? undefined
      : selectReleaseDownloadAsset(
          latest.assets,
          platform,
          arch,
          options.linuxPackageFormat,
        );
    const downloadUrl = matchedAsset?.browser_download_url ?? releaseUrl;
    const isMismatchedLinuxAsset =
      platform === 'linux' && Boolean(options.linuxPackageFormat) && !matchedAsset;
    const notesRaw = typeof latest.body === 'string' ? latest.body.trim() : '';
    const notes = notesRaw ? (notesRaw.length > 600 ? `${notesRaw.slice(0, 597)}...` : notesRaw) : null;

    const isUnsignedWindows =
      platform === 'win32' &&
      !process.env.HI0_WINDOWS_SIGNER_SUBJECT?.trim() &&
      !process.env.HI0_WINDOWS_SIGNER_THUMBPRINT?.trim();
    const result: UpdateCheckResult = {
      ok: true,
      currentVersion,
      latestVersion,
      updateAvailable,
      ...(isUnsignedWindows || isPortableWindows || isMismatchedLinuxAsset ? { canSelfUpdate: false } : {}),
      prerelease: Boolean(latest.prerelease),
      releaseName: typeof latest.name === 'string' && latest.name.trim() ? latest.name.trim() : `v${latestVersion}`,
      releaseUrl,
      downloadUrl,
      sha256: null,
      sizeBytes: null,
      signatureVerified: false,
      source: 'github-api',
      publishedAt: typeof latest.published_at === 'string' ? latest.published_at : null,
      notes,
      checkedAt: now,
    };
    if (!options.manifestUrl && !options.apiUrl && !options.fetchImpl && options.windowsPackageFormat !== 'portable') {
      cachedResult = result;
    }
    return result;
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      prerelease: false,
      releaseName: null,
      releaseUrl: DEFAULT_RELEASES_PAGE_URL,
      downloadUrl: DEFAULT_RELEASES_PAGE_URL,
      sha256: null,
      sizeBytes: null,
      publishedAt: null,
      notes: null,
      checkedAt: now,
      error: (err as Error)?.name === 'AbortError' ? 'Timeout' : (err as Error)?.message || 'Network error',
    };
  }
}
