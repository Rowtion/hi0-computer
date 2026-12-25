import { createRequire } from 'node:module';
import { proxyFetch } from './proxy-fetch.js';
import { verifyReleaseManifestSignature } from './update-signature.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version?: string };

export const CURRENT_HI0_VERSION =
  (process.env.HI0_APP_VERSION ?? pkg.version ?? '0.4.0').trim();
export const DEFAULT_UPDATE_MANIFEST_URL =
  'https://dl.hi0.app/releases/latest.json';
export const DEFAULT_RELEASES_API_URL =
  'https://api.github.com/repos/Rowtion/hi0-computer/releases?per_page=8';
export const DEFAULT_RELEASES_PAGE_URL =
  'https://github.com/Rowtion/hi0-computer/releases/latest';

const ALLOWED_EXTERNAL_EXACT_HOSTS = new Set([
  'auth.openai.com',
  'chatgpt.com',
  'accounts.x.ai',
  'x.ai',
  'hi0.app',
  'www.hi0.app',
  'dl.hi0.app',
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
  if (ALLOWED_EXTERNAL_EXACT_HOSTS.has(host)) {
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
let cachedResult: UpdateCheckResult | null = null;

export function clearUpdateCheckCache() {
  cachedResult = null;
}

export function selectReleaseDownloadAsset(
  assets: readonly GithubReleaseAsset[] | undefined,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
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
  return (
    valid.find((a) => archRe.test(a.name) && /\.appimage$/i.test(a.name)) ??
    valid.find((a) => archRe.test(a.name) && /\.tar\.gz$/i.test(a.name)) ??
    valid.find((a) => /\.appimage$/i.test(a.name)) ??
    valid.find((a) => /\.tar\.gz$/i.test(a.name)) ??
    valid.find((a) => /\.(appimage|deb|tar\.gz)$/i.test(a.name))
  );
}

function parseManifestUpdateResult(
  manifest: Hi0ReleaseManifest,
  currentVersion: string,
  now: number,
  platform: NodeJS.Platform,
  arch: string,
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
  const platformKey = `${platform}-${arch}`;
  const artifact =
    manifest.platforms?.[platformKey] ??
    (platform === 'darwin' ? manifest.platforms?.['darwin-arm64'] : undefined);
  const downloadUrl =
    typeof artifact?.url === 'string' && artifact.url.startsWith('https://')
      ? artifact.url.trim()
      : releaseUrl;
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
    ...(isUnsignedWindows ? { canSelfUpdate: false } : {}),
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
  /** Optional Ed25519 public key (base64 raw/SPKI or PEM). Defaults to HI0_UPDATE_PUBLIC_KEY env when set. */
  publicKey?: string | null;
  /**
   * Reject unsigned manifests when a publicKey is configured.
   * Defaults to `true` whenever a public key is configured (fail-closed against signature-stripping downgrades).
   */
  requireSignature?: boolean;
  /**
   * Allow fallback to the unsigned GitHub Releases API when the signed manifest is unavailable.
   * Defaults to `false` when `requireSignature` is true (or `forAutoApply` is true).
   */
  allowUnsignedFallback?: boolean;
  /** When true (auto-download/auto-apply), disallows unsigned GitHub API fallback. */
  forAutoApply?: boolean;
} = {}): Promise<UpdateCheckResult> {
  const currentVersion = (options.currentVersion ?? CURRENT_HI0_VERSION).trim().replace(/^v/i, '');
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const configuredPublicKey =
    options.publicKey !== undefined
      ? (options.publicKey?.trim() || null)
      : (process.env.HI0_UPDATE_PUBLIC_KEY?.trim() || null);
  const requireSignature =
    options.requireSignature !== undefined
      ? Boolean(options.requireSignature)
      : Boolean(configuredPublicKey);
  const allowUnsignedFallback =
    options.allowUnsignedFallback !== undefined
      ? Boolean(options.allowUnsignedFallback)
      : !requireSignature && !options.forAutoApply;
  const now = Date.now();
  if (
    !options.force &&
    !options.manifestUrl &&
    !options.apiUrl &&
    !options.fetchImpl &&
    !options.publicKey &&
    !options.requireSignature &&
    !options.forAutoApply &&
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
  const manifestUrl =
    options.manifestUrl ??
    (options.apiUrl ? null : (configuredMirrorManifestUrl ?? DEFAULT_UPDATE_MANIFEST_URL));
  const apiUrl = options.apiUrl ?? DEFAULT_RELEASES_API_URL;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);

  try {
    let raw: unknown = null;
    let lastHttpStatus: number | null = null;

    if (manifestUrl) {
      try {
        const mRes = await fetchFn(manifestUrl, {
          headers: {
            Accept: 'application/json',
            'User-Agent': `Hi0-Computer/${currentVersion}`,
          },
          signal: controller.signal,
        });
        if (mRes.ok) {
          const mJson = (await mRes.json()) as unknown;
          if (mJson && typeof mJson === 'object' && !Array.isArray(mJson)) {
            const manifestObj = mJson as Hi0ReleaseManifest;
            let signatureVerified = false;
            if (configuredPublicKey) {
              const hasSig = typeof manifestObj.signature === 'string' && manifestObj.signature.trim().length > 0;
              if (hasSig || requireSignature) {
                const verification = verifyReleaseManifestSignature(
                  manifestObj as unknown as Record<string, unknown>,
                  configuredPublicKey,
                );
                if (!verification.valid) {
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
                    error: `Release manifest signature rejected: ${verification.reason || 'verification failed'}`,
                  };
                }
                signatureVerified = true;
              }
            }
            const parsed = parseManifestUpdateResult(
              manifestObj,
              currentVersion,
              now,
              platform,
              arch,
            );
            if (parsed) {
              parsed.signatureVerified = signatureVerified;
              parsed.source = 'manifest';
              if (
                !options.manifestUrl &&
                !options.apiUrl &&
                !options.fetchImpl &&
                !options.publicKey &&
                !options.forAutoApply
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
          }
        } else {
          lastHttpStatus = mRes.status;
        }
      } catch {
        // Fall through to GitHub Releases API fallback (when allowed)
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
          error: `Release manifest unavailable${lastHttpStatus ? ` (HTTP ${lastHttpStatus})` : ''}; unsigned GitHub Releases API fallback is disallowed`,
        };
      }
      const res = await fetchFn(apiUrl, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Hi0-Computer/${currentVersion}`,
        },
        signal: controller.signal,
      });
      if (!res.ok) {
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
          error: `GitHub API HTTP ${res.status}${lastHttpStatus ? ` (manifest HTTP ${lastHttpStatus})` : ''}`,
        };
      }
      raw = (await res.json()) as unknown;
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
    const matchedAsset = selectReleaseDownloadAsset(latest.assets, platform, arch);
    const downloadUrl = matchedAsset?.browser_download_url ?? releaseUrl;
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
      ...(isUnsignedWindows ? { canSelfUpdate: false } : {}),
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
    if (!options.manifestUrl && !options.apiUrl && !options.fetchImpl) cachedResult = result;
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
  } finally {
    clearTimeout(timeout);
  }
}
