import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ArchiveChecksumMismatchError,
  verifyAndDecompressArchiveToFile,
} from './archive-stream.js';
import {
  computeFileSha256,
  downloadParallelRanges,
  downloadSingleStream,
  inspectDownloadPartState,
  readChunkMetadata,
  removeFileWithRetry,
  renameFileWithRetry,
  type DownloadParallelRangesResult,
} from './download-manager.js';
import { proxyFetch } from './proxy-fetch.js';
import {
  getDefaultGuestArch,
  getHostPlatform,
  type GuestArch,
  type HostPlatform,
  type VmRuntimeKind,
} from './platform.js';
import {
  type EngineDiagnostics,
  type RuntimeImageFormat,
  type RuntimeImageImportTransaction,
} from './vm-driver.js';

type RuntimeBootstrapPhase =
  | 'idle'
  | 'checking'
  | 'need_container_cli'
  | 'starting_engine'
  | 'downloading'
  | 'verifying'
  | 'importing'
  | 'starting_vm'
  | 'ready'
  | 'error';

type RuntimeBootstrapErrorCode =
  | 'CONTAINER_CLI_MISSING'
  | 'ENGINE_START_FAILED'
  | 'MANIFEST_FETCH_FAILED'
  | 'DOWNLOAD_FAILED'
  | 'CHECKSUM_MISMATCH'
  | 'IMPORT_FAILED'
  | 'VM_START_FAILED';

type RuntimeArchiveCompression = 'none' | 'gzip' | 'zstd';

export interface RuntimeImageManifest {
  image: string;
  arch?: string;
  format?: RuntimeImageFormat;
  version?: string;
  url: string;
  /** Optional relative local archive filename when loaded from a bundled offline directory. */
  file?: string;
  mirrors?: string[];
  sizeBytes?: number;
  /** Uncompressed VHDX/image size in bytes (used for disk preflight on wsl-vhdx imports). */
  uncompressedSizeBytes?: number;
  sha256?: string;
  compression?: RuntimeArchiveCompression;
  createdAt?: string;
  platforms?: Record<string, Partial<RuntimeImageManifest>>;
}

interface BundledRuntimeImageSpec {
  archivePath: string;
  manifest: RuntimeImageManifest;
  compression: RuntimeArchiveCompression;
  isGzip: boolean;
}

type RuntimeBackgroundUpdateStatus =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'staged'
  | 'up_to_date'
  | 'error';

export interface RuntimeBootstrapSnapshot {
  phase: RuntimeBootstrapPhase;
  image: string;
  ready: boolean;
  vmPaused?: boolean;
  hostPlatform: HostPlatform;
  hostArch: string;
  runtimeEngine: VmRuntimeKind;
  runtimeImageFormat: RuntimeImageFormat;
  guestArch: GuestArch;
  needsReboot: boolean;
  containerCliInstalled: boolean | null;
  imagePresent: boolean | null;
  bundledImageAvailable?: boolean;
  sourceKind?: 'bundled' | 'remote' | 'local' | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  etaSec: number | null;
  sourceUrl: string | null;
  containerDownloadUrl: string;
  error: string | null;
  errorCode: RuntimeBootstrapErrorCode | null;
  canRetry: boolean;
  installedImageVersion?: string | null;
  installedImageSha256?: string | null;
  backgroundUpdateStatus?: RuntimeBackgroundUpdateStatus;
  stagedUpdateReady?: boolean;
  stagedUpdateVersion?: string | null;
  stagedUpdateSha256?: string | null;
  updatedAt: number;
}

export interface InstalledRuntimeImageState {
  image: string;
  arch: string;
  format: RuntimeImageFormat;
  version: string | null;
  sha256: string | null;
  importedAt: string;
}

export interface StagedRuntimeUpdateState {
  image: string;
  arch: string;
  format: RuntimeImageFormat;
  version: string | null;
  sha256: string;
  archiveFilename: string;
  sizeBytes: number | null;
  uncompressedSizeBytes?: number | null;
  compression: RuntimeArchiveCompression;
  stagedAt: string;
  failedImportAttempts?: number;
}

export interface RuntimeBootstrapStartOptions {
  cnMirror?: boolean;
  manifestUrl?: string;
  forceRetry?: boolean;
}

export interface RuntimeBootstrapDriver {
  readonly image: string;
  readonly runtime?: VmRuntimeKind;
  readonly guestArch?: GuestArch;
  readonly imageFormat?: RuntimeImageFormat;
  /** Optional runtime check for whether direct VHDX in-place import is supported (false on legacy Win10 WSL kernels or WSL < 0.67.6). */
  supportsVhdxImport?(): boolean;
  /** Optional hook to disable VHDX import for the remainder of the session after an import failure. */
  disableVhdxImportForSession?(): void;
  /** When true, `loadImageArchive` accepts `.tar.gz` and `.vhdx.gz` directly without pre-extracting in cacheDir. */
  readonly supportsGzipArchive?: boolean;
  /** When true, `loadImageArchive` accepts `.tar.zst` directly without pre-extracting to `.tar`. */
  readonly supportsZstdArchive?: boolean;
  /** When true, `loadImageArchive` already swaps to a fresh instance atomically so post-upgrade `reset()` is unnecessary. */
  readonly swapsInstanceOnImport?: boolean;
  checkContainerCli(): Promise<boolean>;
  getEngineDiagnostics?(): Promise<EngineDiagnostics>;
  isEngineKnownActive?(): boolean;
  invalidateProbeCache?(opts?: { keepEngine?: boolean }): void;
  ensureSystemStarted(signal?: AbortSignal): Promise<void>;
  hasImage(imageRef?: string): Promise<boolean>;
  loadImageArchive(tarPath: string, signal?: AbortSignal): Promise<void>;
  /** Optional two-phase import that stages a new image without retiring the prior instance until commit(). */
  stageImageArchive?(
    tarPath: string,
    signal?: AbortSignal,
    options?: { expectedSha256?: string },
  ): Promise<RuntimeImageImportTransaction>;
  isPaused?: () => boolean;
  ensureRunning(): Promise<{ vmRunning: boolean; waylandReady: boolean }>;
  /** Optional reset hook used after upgrading an existing local runtime image so the running container is recreated. */
  reset?(): Promise<{ vmRunning: boolean; waylandReady: boolean }>;
}

export interface RuntimeBootstrapManagerOptions {
  driver: RuntimeBootstrapDriver;
  cacheDir: string;
  /** Optional bundled offline runtime image directory (e.g. `Hi0.app/Contents/Resources/runtime/images`). */
  bundledImageDir?: string;
  /** Optional explicit bundled offline runtime image archive path (`.tar` or `.tar.gz`). */
  bundledImagePath?: string;
  /** Default public Cloudflare R2 manifest URL (override via HI0_RUNTIME_MANIFEST_URL). */
  manifestUrl?: string;
  /** Optional direct archive URL (skips manifest fetch; override via HI0_RUNTIME_TARBALL_URL). */
  directTarballUrl?: string;
  /** Optional expected SHA-256 when using directTarballUrl. */
  directTarballSha256?: string;
  /** Optional custom fetch implementation for unit tests. */
  fetchFn?: typeof fetch;
  /** Optional download & redirect URL allowlist validator (defaults to official Hi0 HTTPS release/CDN hosts; override only in tests using local mock servers). */
  validateDownloadUrl?: (url: string) => boolean;
  /** Optional download idle-stall timeout in ms (defaults to 30000ms). */
  stallTimeoutMs?: number;
  /** Whether to check remote manifest freshness when a local image already exists (offline-safe). */
  checkRemoteFreshness?: boolean;
  /** Timeout in ms for offline-safe remote manifest freshness check (defaults to 5000ms). */
  freshnessCheckTimeoutMs?: number;
  /** Optional status change listener for logging / push events. */
  onChange?: (snapshot: RuntimeBootstrapSnapshot) => void;
}

const DEFAULT_RUNTIME_MANIFEST_URL = 'https://dl.hi0.dev/runtime/v1/manifest.json';

const ALLOWED_RUNTIME_DOWNLOAD_HOSTS = new Set([
  'dl.hi0.dev',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function isAllowedRuntimeDownloadUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_RUNTIME_DOWNLOAD_HOSTS.has(host)) return true;
  if (
    host === 'github.com' &&
    /^\/rowtion\/hi0(?:-computer)?\/releases\/download\//i.test(parsed.pathname)
  ) {
    return true;
  }
  return false;
}
export const RUNTIME_IMAGE_STATE_FILENAME = 'runtime-image-state.json';
export const STAGED_RUNTIME_UPDATE_FILENAME = 'runtime-staged-update.json';
const MAX_STAGED_IMPORT_ATTEMPTS = 2;
const MIN_RECOMMENDED_RUNTIME_VERSION = '1.1.0';
export const APPLE_CONTAINER_RELEASES_URL = 'https://github.com/apple/container/releases';
const WSL2_INSTALL_DOCS_URL = 'https://learn.microsoft.com/windows/wsl/install';
const DOCKER_DOWNLOAD_URL = 'https://www.docker.com/products/docker-desktop/';
const PODMAN_DOWNLOAD_URL = 'https://podman-desktop.io/';

function defaultEngineDownloadUrl(runtime: VmRuntimeKind): string {
  switch (runtime) {
    case 'wsl2':
      return WSL2_INSTALL_DOCS_URL;
    case 'docker':
      return DOCKER_DOWNLOAD_URL;
    case 'podman':
      return PODMAN_DOWNLOAD_URL;
    default:
      return APPLE_CONTAINER_RELEASES_URL;
  }
}

function engineDisplayName(runtime: VmRuntimeKind): string {
  switch (runtime) {
    case 'wsl2':
      return 'WSL2';
    case 'docker':
      return 'Docker';
    case 'podman':
      return 'Podman';
    default:
      return 'Apple container';
  }
}

function sanitizeFileStem(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'hi0-runtime';
}

function readSidecarSha256(archivePath: string): string | undefined {
  const shaFile = `${archivePath}.sha256`;
  if (!existsSync(shaFile)) return undefined;
  try {
    const raw = readFileSync(shaFile, 'utf8').trim();
    const token = raw.split(/\s+/)[0]?.trim().toLowerCase() ?? '';
    return /^[a-f0-9]{64}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

function isValidRuntimeImageFormat(value: unknown): value is RuntimeImageFormat {
  return value === 'oci' || value === 'wsl-rootfs' || value === 'wsl-vhdx';
}

function isWslImageFormat(format: RuntimeImageFormat): boolean {
  return format === 'wsl-vhdx' || format === 'wsl-rootfs';
}

function getPreferredFormats(targetFormat: RuntimeImageFormat): RuntimeImageFormat[] {
  if (targetFormat === 'wsl-vhdx') {
    return ['wsl-vhdx', 'wsl-rootfs'];
  }
  return [targetFormat];
}

function resolveArchiveCompression(
  filePathOrUrl: string,
  compression?: string,
): RuntimeArchiveCompression {
  if (compression === 'zstd') return 'zstd';
  if (compression === 'gzip') return 'gzip';
  if (compression === 'none') return 'none';
  if (/\.(?:tar\.zst|tzst|vhdx\.zst)(?:\.part)?(?:$|\?)/i.test(filePathOrUrl)) return 'zstd';
  if (/\.(?:tar\.gz|tgz|vhdx\.gz)(?:\.part)?(?:$|\?)/i.test(filePathOrUrl)) return 'gzip';
  return 'none';
}

function archiveExtensionForCompression(
  compression: RuntimeArchiveCompression,
  isVhdx = false,
): string {
  if (isVhdx) {
    if (compression === 'zstd') return 'vhdx.zst';
    if (compression === 'gzip') return 'vhdx.gz';
    return 'vhdx';
  }
  if (compression === 'zstd') return 'tar.zst';
  if (compression === 'gzip') return 'tar.gz';
  return 'tar';
}

function selectManifestPlatformEntry(
  parsed: Partial<RuntimeImageManifest>,
  targetArch: GuestArch,
  targetFormat: RuntimeImageFormat,
): Partial<RuntimeImageManifest> {
  if (parsed?.platforms && typeof parsed.platforms === 'object') {
    const candidates: string[] = [];
    for (const fmt of getPreferredFormats(targetFormat)) {
      candidates.push(`linux/${targetArch}:${fmt}`, `${targetArch}:${fmt}`);
    }
    candidates.push(`linux/${targetArch}`, targetArch);
    for (const key of candidates) {
      const entry = parsed.platforms[key];
      if (entry && typeof entry === 'object') {
        return { ...parsed, ...entry };
      }
    }
  }
  return parsed;
}

function defaultBundledImageSearchDirs(): string[] {
  const dirs: string[] = [];
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // Bundled layout: runtime/packages/wland-hub/dist -> runtime/images
    dirs.push(resolve(here, '../../../images'));
  } catch {
    // Ignore fileURLToPath failure
  }
  try {
    // Standalone Node layout: runtime/node -> runtime/images
    dirs.push(resolve(dirname(process.execPath), 'images'));
  } catch {
    // Ignore execPath failure
  }
  return Array.from(new Set(dirs));
}

/**
 * Discovers a bundled offline runtime image archive shipped inside the macOS `.app` or
 * Windows installer (`runtime/images/`), enabling zero-network first boot without external CDN storage.
 */
export function discoverBundledRuntimeImage(opts: {
  image: string;
  arch: GuestArch;
  format: RuntimeImageFormat;
  bundledImageDir?: string;
  bundledImagePath?: string;
  searchDefaultDirs?: boolean;
}): BundledRuntimeImageSpec | null {
  const trySingleArchive = (
    archivePath: string,
    manifestHint?: Partial<RuntimeImageManifest>,
  ): BundledRuntimeImageSpec | null => {
    const full = resolve(archivePath);
    if (!existsSync(full)) return null;
    try {
      const st = statSync(full);
      if (!st.isFile() || st.size <= 0) return null;
      const compression = resolveArchiveCompression(full, manifestHint?.compression);
      const isGzip = compression === 'gzip';
      const sha256 =
        (typeof manifestHint?.sha256 === 'string' && manifestHint.sha256.trim()) ||
        readSidecarSha256(full);
      const fileName = basename(full);
      const inferredFormat: RuntimeImageFormat =
        manifestHint?.format ??
        (/\.vhdx(?:\.(?:gz|zst))?$/i.test(fileName)
          ? 'wsl-vhdx'
          : opts.format === 'wsl-vhdx' && /-rootfs\.(?:tar(?:\.(?:gz|zst))?|tgz|tzst)$/i.test(fileName)
            ? 'wsl-rootfs'
            : opts.format);
      const uncompressedSizeBytes =
        typeof manifestHint?.uncompressedSizeBytes === 'number' && manifestHint.uncompressedSizeBytes > 0
          ? manifestHint.uncompressedSizeBytes
          : undefined;
      return {
        archivePath: full,
        compression,
        isGzip,
        manifest: {
          image: manifestHint?.image || opts.image,
          arch: manifestHint?.arch || opts.arch,
          format: inferredFormat,
          version: manifestHint?.version,
          url: `bundled://${fileName}`,
          file: fileName,
          sizeBytes: st.size,
          ...(uncompressedSizeBytes ? { uncompressedSizeBytes } : {}),
          ...(sha256 ? { sha256 } : {}),
          compression,
          createdAt: manifestHint?.createdAt,
        },
      };
    } catch {
      return null;
    }
  };

  if (opts.bundledImagePath?.trim()) {
    const explicit = resolve(opts.bundledImagePath.trim());
    const parentDir = dirname(explicit);
    let hint: Partial<RuntimeImageManifest> | undefined;
    const manifestPath = join(parentDir, 'manifest.json');
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<RuntimeImageManifest>;
        hint = selectManifestPlatformEntry(parsed, opts.arch, opts.format);
      } catch {
        // Ignore malformed sidecar manifest
      }
    }
    const found = trySingleArchive(explicit, hint);
    if (found) return found;
  }

  const dirs: string[] = [];
  if (opts.bundledImageDir?.trim()) {
    dirs.push(resolve(opts.bundledImageDir.trim()));
  }
  if (opts.searchDefaultDirs !== false) {
    dirs.push(...defaultBundledImageSearchDirs());
  }

  const safeDashStem = opts.image.replace(/[:/]+/g, '-').replace(/^-+|-+$/g, '') || 'hi0-runtime';
  const safeUnderStem = sanitizeFileStem(opts.image);
  const stems = Array.from(new Set([safeDashStem, safeUnderStem, 'hi0-runtime-v1', 'hi0-runtime']));

  for (const dir of Array.from(new Set(dirs))) {
    if (!dir || !existsSync(dir)) continue;

    // 1. Prefer manifest.json in the bundled directory for exact version & SHA-256 verification
    const manifestPath = join(dir, 'manifest.json');
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<RuntimeImageManifest>;
        for (const candidateFormat of getPreferredFormats(opts.format)) {
          const chosen = selectManifestPlatformEntry(parsed, opts.arch, candidateFormat);
          const candidates: string[] = [];
          if (typeof chosen.file === 'string' && chosen.file.trim()) {
            candidates.push(basename(chosen.file.trim()));
          }
          if (typeof chosen.url === 'string' && chosen.url.trim()) {
            try {
              const u = new URL(chosen.url.trim());
              const b = basename(u.pathname);
              if (b) candidates.push(b);
            } catch {
              const b = basename(chosen.url.trim());
              if (b) candidates.push(b);
            }
          }
          for (const name of Array.from(new Set(candidates))) {
            const found = trySingleArchive(join(dir, name), chosen);
            if (found) return found;
          }
        }
      } catch {
        // Fall back to filename probing below
      }
    }

    // 2. Fallback to conventional bundled filenames
    const names: string[] = [];
    for (const stem of stems) {
      if (opts.format === 'wsl-vhdx') {
        names.push(
          `${stem}-${opts.arch}.vhdx.zst`,
          `${stem}-${opts.arch}.vhdx.gz`,
          `${stem}-${opts.arch}.vhdx`,
          `${stem}-${opts.arch}-rootfs.tar.zst`,
          `${stem}-${opts.arch}-rootfs.tar.gz`,
          `${stem}-${opts.arch}-rootfs.tgz`,
          `${stem}-${opts.arch}-rootfs.tar`,
        );
      } else if (opts.format === 'wsl-rootfs') {
        names.push(
          `${stem}-${opts.arch}-rootfs.tar.zst`,
          `${stem}-${opts.arch}-rootfs.tar.gz`,
          `${stem}-${opts.arch}-rootfs.tgz`,
          `${stem}-${opts.arch}-rootfs.tar`,
        );
      } else {
        names.push(
          `${stem}-${opts.arch}.tar.zst`,
          `${stem}-${opts.arch}.tar.gz`,
          `${stem}-${opts.arch}.tgz`,
          `${stem}-${opts.arch}.tar`,
        );
      }
    }
    for (const name of names) {
      const found = trySingleArchive(join(dir, name));
      if (found) return found;
    }
  }

  return null;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name || '未知错误';
  }
  if (typeof err === 'string') {
    return err.trim() || '未知错误';
  }
  if (err === null || err === undefined) {
    return '未知错误';
  }
  if (
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    const msg = (err as { message: string }).message.trim();
    if (msg) return msg;
  }
  const str = String(err);
  return str && str !== '[object Object]' ? str : '未知错误';
}

export function computeRuntimeDiskPreflightBytes(params: {
  sizeBytes: number;
  uncompressedSizeBytes?: number;
  format?: RuntimeImageFormat;
  isGzip?: boolean;
  compression?: RuntimeArchiveCompression;
  supportsGzipArchive?: boolean;
  supportsZstdArchive?: boolean;
  upgradingExistingImage: boolean;
  runtimeEngine: VmRuntimeKind;
  existingPartBytes: number;
}): number {
  const {
    sizeBytes,
    uncompressedSizeBytes,
    format,
    isGzip,
    compression,
    supportsGzipArchive,
    supportsZstdArchive,
    upgradingExistingImage,
    runtimeEngine,
    existingPartBytes,
  } = params;
  const effectiveCompression: RuntimeArchiveCompression =
    compression ?? (isGzip ? 'gzip' : 'none');
  const isCompressed = effectiveCompression !== 'none';
  const supportsDirectImport =
    effectiveCompression === 'gzip'
      ? Boolean(supportsGzipArchive)
      : effectiveCompression === 'zstd'
        ? Boolean(supportsZstdArchive)
        : true;
  const remainingDownloadBytes = Math.max(0, sizeBytes - existingPartBytes);
  const isSideBySideWslUpgrade = upgradingExistingImage && runtimeEngine === 'wsl2';

  if (format === 'wsl-vhdx' || (typeof uncompressedSizeBytes === 'number' && uncompressedSizeBytes > 0)) {
    // Verified `.vhdx.gz` is stream-decompressed directly into `<staged>/ext4.vhdx` and registered in place.
    // Side-by-side upgrades keep the existing active VHDX on disk while writing the new staged VHDX.
    const rawVhdxBytes =
      typeof uncompressedSizeBytes === 'number' && uncompressedSizeBytes > 0
        ? uncompressedSizeBytes
        : effectiveCompression === 'zstd'
          ? Math.round(sizeBytes * 3.0)
          : effectiveCompression === 'gzip'
            ? Math.round(sizeBytes * 2.5)
            : sizeBytes;
    const vhdxHeadroomMultiplier = isSideBySideWslUpgrade ? 1.3 : 1.15;
    return remainingDownloadBytes + Math.round(rawVhdxBytes * vhdxHeadroomMultiplier);
  }

  if (isCompressed && supportsDirectImport) {
    // Direct/streaming compressed archive import avoids writing an uncompressed `.tar` file to disk.
    // Side-by-side WSL2 upgrades keep the active VHDX while staging the new VHDX concurrently.
    const importHeadroomMultiplier = isSideBySideWslUpgrade ? 3.0 : 1.2;
    return remainingDownloadBytes + Math.round(sizeBytes * importHeadroomMultiplier);
  }
  if (!isCompressed && isSideBySideWslUpgrade) {
    return remainingDownloadBytes + Math.round(sizeBytes * 1.3);
  }
  const expandMultiplier =
    effectiveCompression === 'zstd' ? 3.0 : effectiveCompression === 'gzip' ? 2.5 : 1.3;
  return Math.max(0, Math.round(sizeBytes * expandMultiplier) - existingPartBytes);
}

export function compareRuntimeVersions(a: string, b: string): number {
  const parse = (raw: string): number[] =>
    raw
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]!
      .split('.')
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) && n >= 0 ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

export function isRuntimeImageOutdated(
  installed: InstalledRuntimeImageState | null,
  remote: RuntimeImageManifest,
  expected: { image: string; arch: string; format: RuntimeImageFormat },
  minVersionWithoutMarker: string = MIN_RECOMMENDED_RUNTIME_VERSION,
): boolean {
  const remoteVer = remote.version?.trim() || '';
  const remoteSha = remote.sha256?.trim().toLowerCase() || '';
  const effectiveRemoteFormat = remote.format ?? expected.format;

  if (
    installed &&
    installed.image === expected.image &&
    installed.arch === expected.arch &&
    (installed.format === effectiveRemoteFormat ||
      (isWslImageFormat(installed.format) && isWslImageFormat(effectiveRemoteFormat)))
  ) {
    const installedVer = installed.version?.trim() || '';
    const installedSha = installed.sha256?.trim().toLowerCase() || '';
    if (remoteVer && installedVer && compareRuntimeVersions(remoteVer, installedVer) < 0) {
      return false;
    }
    if (installed.format === effectiveRemoteFormat && remoteSha && installedSha) {
      return remoteSha !== installedSha;
    }
    if (remoteVer && installedVer) {
      return compareRuntimeVersions(remoteVer, installedVer) > 0;
    }
    if (
      installed.format === effectiveRemoteFormat &&
      remoteSha &&
      !installedSha &&
      remoteVer &&
      compareRuntimeVersions(remoteVer, minVersionWithoutMarker) >= 0
    ) {
      return true;
    }
    return false;
  }

  // Legacy local image with no runtime-image-state.json (e.g. v0.2.2 -> v0.3.0 upgrade):
  // trigger automatic refresh once a >= minVersionWithoutMarker (1.1.0+) hardened image is published.
  if (remoteVer && compareRuntimeVersions(remoteVer, minVersionWithoutMarker) >= 0) {
    return true;
  }
  return false;
}

function readPartProgressBytes(partPath: string, chunksMetaPath: string): number {
  const meta = readChunkMetadata(chunksMetaPath);
  if (meta) {
    return meta.completedBytes;
  }
  return existsSync(partPath) ? statSync(partPath).size : 0;
}

export class RuntimeBootstrapManager {
  private readonly driver: RuntimeBootstrapDriver;
  private readonly cacheDir: string;
  private readonly bundledImageDir?: string;
  private readonly bundledImagePath?: string;
  private readonly searchDefaultBundledDirs: boolean;
  private readonly defaultManifestUrl: string;
  private readonly directTarballUrl?: string;
  private readonly directTarballSha256?: string;
  private readonly fetchFn: typeof fetch;
  private readonly validateDownloadUrl: (url: string) => boolean;
  private readonly stallTimeoutMs: number;
  private readonly checkRemoteFreshness: boolean;
  private readonly freshnessCheckTimeoutMs: number;
  private readonly onChange?: (snapshot: RuntimeBootstrapSnapshot) => void;
  private readonly listeners = new Set<(snapshot: RuntimeBootstrapSnapshot) => void>();

  private state: RuntimeBootstrapSnapshot;
  private inflight: Promise<RuntimeBootstrapSnapshot> | null = null;
  private activeAbortController: AbortController | null = null;
  private runGeneration = 0;
  private startRequestSeq = 0;
  private vmReconfiguring = false;
  private vhdxDisabledForSession = false;
  private backgroundUpdateAbortController: AbortController | null = null;
  private backgroundUpdatePromise: Promise<void> | null = null;
  private backgroundUpdateGeneration = 0;
  private readonly failedStagedImportSha256s = new Set<string>();

  constructor(options: RuntimeBootstrapManagerOptions) {
    this.driver = options.driver;
    this.cacheDir = options.cacheDir;
    this.bundledImageDir =
      options.bundledImageDir !== undefined
        ? options.bundledImageDir.trim() || undefined
        : process.env.HI0_BUNDLED_RUNTIME_IMAGE_DIR?.trim() || undefined;
    this.bundledImagePath =
      options.bundledImagePath !== undefined
        ? options.bundledImagePath.trim() || undefined
        : process.env.HI0_BUNDLED_RUNTIME_IMAGE_PATH?.trim() || undefined;
    this.defaultManifestUrl =
      options.manifestUrl?.trim() ||
      process.env.HI0_RUNTIME_MANIFEST_URL?.trim() ||
      DEFAULT_RUNTIME_MANIFEST_URL;
    this.directTarballUrl =
      options.directTarballUrl?.trim() || process.env.HI0_RUNTIME_TARBALL_URL?.trim() || undefined;
    this.directTarballSha256 =
      options.directTarballSha256?.trim() ||
      process.env.HI0_RUNTIME_TARBALL_SHA256?.trim() ||
      undefined;
    this.fetchFn = options.fetchFn ?? proxyFetch;
    const configuredAllowedOrigins = new Set<string>();
    for (const candidate of [
      this.directTarballUrl,
      this.defaultManifestUrl,
      process.env.HI0_UPDATE_MIRROR_URL?.trim(),
    ]) {
      if (!candidate) continue;
      try {
        const parsed = new URL(candidate);
        if (
          parsed.protocol === 'https:' &&
          !parsed.username &&
          !parsed.password &&
          parsed.hostname.toLowerCase() !== '127.0.0.1' &&
          parsed.hostname.toLowerCase() !== 'localhost' &&
          parsed.hostname.toLowerCase() !== '[::1]'
        ) {
          configuredAllowedOrigins.add(parsed.origin.toLowerCase());
        }
      } catch {
        // Ignore malformed URL here; start() surfaces validation error normally
      }
    }
    this.validateDownloadUrl =
      options.validateDownloadUrl ??
      ((rawUrl: string) => {
        if (isAllowedRuntimeDownloadUrl(rawUrl)) return true;
        if (configuredAllowedOrigins.size === 0) return false;
        try {
          const parsed = new URL(rawUrl.trim());
          return (
            parsed.protocol === 'https:' &&
            !parsed.username &&
            !parsed.password &&
            configuredAllowedOrigins.has(parsed.origin.toLowerCase())
          );
        } catch {
          return false;
        }
      });
    this.stallTimeoutMs =
      typeof options.stallTimeoutMs === 'number' && options.stallTimeoutMs > 0
        ? options.stallTimeoutMs
        : 30_000;
    const isNodeTestRunner =
      process.execArgv.includes('--test') || Boolean(process.env.NODE_TEST_CONTEXT);
    this.searchDefaultBundledDirs =
      options.bundledImageDir !== '' &&
      options.bundledImagePath !== '' &&
      (!isNodeTestRunner || Boolean(this.bundledImageDir || this.bundledImagePath));
    const envSkipFreshness =
      process.env.HI0_SKIP_RUNTIME_FRESHNESS_CHECK === '1' ||
      process.env.HI0_SKIP_RUNTIME_FRESHNESS_CHECK?.toLowerCase() === 'true';
    const hasExplicitRemoteSource = Boolean(
      options.fetchFn ||
        options.manifestUrl?.trim() ||
        process.env.HI0_RUNTIME_MANIFEST_URL?.trim(),
    );
    this.checkRemoteFreshness =
      options.checkRemoteFreshness ??
      (!envSkipFreshness && (!isNodeTestRunner || hasExplicitRemoteSource));
    this.freshnessCheckTimeoutMs =
      typeof options.freshnessCheckTimeoutMs === 'number' && options.freshnessCheckTimeoutMs > 0
        ? options.freshnessCheckTimeoutMs
        : 5_000;
    this.onChange = options.onChange;

    const hostPlatform = getHostPlatform();
    const runtimeEngine: VmRuntimeKind =
      this.driver.runtime ??
      (hostPlatform === 'win32'
        ? 'wsl2'
        : hostPlatform === 'darwin'
          ? 'apple-container'
          : 'docker');
    const runtimeImageFormat: RuntimeImageFormat =
      this.driver.imageFormat ?? (runtimeEngine === 'wsl2' ? 'wsl-vhdx' : 'oci');
    const guestArch: GuestArch = this.driver.guestArch ?? getDefaultGuestArch();
    const persistedImageState = this.readInstalledImageState();
    const persistedStagedUpdate = this.readMatchingStagedUpdateState(
      this.driver.image,
      guestArch,
      runtimeImageFormat,
    );
    const bundledSpec = discoverBundledRuntimeImage({
      image: this.driver.image,
      arch: guestArch,
      format: runtimeImageFormat,
      bundledImageDir: this.bundledImageDir,
      bundledImagePath: this.bundledImagePath,
      searchDefaultDirs: this.searchDefaultBundledDirs,
    });

    this.state = {
      phase: 'idle',
      image: this.driver.image,
      ready: false,
      hostPlatform,
      hostArch: process.arch,
      runtimeEngine,
      runtimeImageFormat,
      guestArch,
      needsReboot: false,
      containerCliInstalled: null,
      imagePresent: null,
      bundledImageAvailable: Boolean(bundledSpec),
      sourceKind: bundledSpec ? 'bundled' : null,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      etaSec: null,
      sourceUrl: bundledSpec ? bundledSpec.manifest.url : null,
      containerDownloadUrl: defaultEngineDownloadUrl(runtimeEngine),
      error: null,
      errorCode: null,
      canRetry: false,
      ...(persistedImageState
        ? {
            installedImageVersion: persistedImageState.version,
            installedImageSha256: persistedImageState.sha256,
          }
        : {}),
      backgroundUpdateStatus: persistedStagedUpdate ? 'staged' : 'idle',
      stagedUpdateReady: Boolean(persistedStagedUpdate),
      stagedUpdateVersion: persistedStagedUpdate?.version ?? null,
      stagedUpdateSha256: persistedStagedUpdate?.sha256 ?? null,
      updatedAt: Date.now(),
    };
  }

  private resolveBundledImage(): BundledRuntimeImageSpec | null {
    return discoverBundledRuntimeImage({
      image: this.driver.image,
      arch: this.state.guestArch,
      format: this.state.runtimeImageFormat,
      bundledImageDir: this.bundledImageDir,
      bundledImagePath: this.bundledImagePath,
      searchDefaultDirs: this.searchDefaultBundledDirs,
    });
  }

  getSnapshot(): RuntimeBootstrapSnapshot {
    return { ...this.state };
  }

  waitForBackgroundUpdate(): Promise<void> {
    return this.backgroundUpdatePromise ?? Promise.resolve();
  }

  getImageStatePath(): string {
    return join(this.cacheDir, RUNTIME_IMAGE_STATE_FILENAME);
  }

  getStagedUpdateStatePath(): string {
    return join(this.cacheDir, STAGED_RUNTIME_UPDATE_FILENAME);
  }

  readStagedUpdateState(): StagedRuntimeUpdateState | null {
    const statePath = this.getStagedUpdateStatePath();
    if (!existsSync(statePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<StagedRuntimeUpdateState>;
      const sha256 = typeof parsed.sha256 === 'string' ? parsed.sha256.trim().toLowerCase() : '';
      const archiveFilename =
        typeof parsed.archiveFilename === 'string' ? parsed.archiveFilename.trim() : '';
      const isSafeFilename =
        archiveFilename.length > 0 &&
        !archiveFilename.includes('/') &&
        !archiveFilename.includes('\\') &&
        !archiveFilename.includes('..');
      if (
        typeof parsed.image !== 'string' ||
        typeof parsed.arch !== 'string' ||
        !isValidRuntimeImageFormat(parsed.format) ||
        !sha256 ||
        !isSafeFilename
      ) {
        return null;
      }
      return {
        image: parsed.image,
        arch: parsed.arch,
        format: parsed.format,
        version:
          typeof parsed.version === 'string' && parsed.version.trim()
            ? parsed.version.trim()
            : null,
        sha256,
        archiveFilename,
        sizeBytes:
          typeof parsed.sizeBytes === 'number' && parsed.sizeBytes > 0 ? parsed.sizeBytes : null,
        ...(typeof parsed.uncompressedSizeBytes === 'number' && parsed.uncompressedSizeBytes > 0
          ? { uncompressedSizeBytes: parsed.uncompressedSizeBytes }
          : {}),
        compression:
          parsed.compression === 'gzip' || parsed.compression === 'zstd'
            ? parsed.compression
            : 'none',
        stagedAt:
          typeof parsed.stagedAt === 'string' ? parsed.stagedAt : new Date(0).toISOString(),
        failedImportAttempts:
          typeof parsed.failedImportAttempts === 'number' &&
          Number.isInteger(parsed.failedImportAttempts) &&
          parsed.failedImportAttempts > 0
            ? parsed.failedImportAttempts
            : 0,
      };
    } catch {
      return null;
    }
  }

  private isCompatibleFormat(stagedFormat: RuntimeImageFormat, targetFormat: RuntimeImageFormat): boolean {
    if (stagedFormat === targetFormat) return true;
    return targetFormat === 'wsl-vhdx' && stagedFormat === 'wsl-rootfs';
  }

  private readMatchingStagedUpdateState(
    image: string,
    arch: string,
    format: RuntimeImageFormat,
  ): StagedRuntimeUpdateState | null {
    const staged = this.readStagedUpdateState();
    if (!staged) return null;
    if (staged.image !== image || staged.arch !== arch || !this.isCompatibleFormat(staged.format, format)) {
      return null;
    }
    const archivePath = join(this.cacheDir, staged.archiveFilename);
    if (!existsSync(archivePath)) {
      return null;
    }
    return staged;
  }

  private writeStagedUpdateState(record: StagedRuntimeUpdateState): void {
    mkdirSync(this.cacheDir, { recursive: true });
    const statePath = this.getStagedUpdateStatePath();
    const tmpPath = `${statePath}.tmp.${process.pid}`;
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, statePath);
  }

  private clearStagedUpdateFiles(staged?: StagedRuntimeUpdateState | null): void {
    const metaPath = this.getStagedUpdateStatePath();
    const existing = staged ?? this.readStagedUpdateState();
    if (existing?.archiveFilename) {
      const archivePath = join(this.cacheDir, existing.archiveFilename);
      try {
        rmSync(archivePath, { force: true });
        rmSync(`${archivePath}.part`, { force: true });
        rmSync(`${archivePath}.part.chunks.json`, { force: true });
        rmSync(`${archivePath}.chunks.json`, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
    try {
      rmSync(metaPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
  }

  readInstalledImageState(): InstalledRuntimeImageState | null {
    const statePath = this.getImageStatePath();
    if (!existsSync(statePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<InstalledRuntimeImageState>;
      if (
        typeof parsed.image !== 'string' ||
        typeof parsed.arch !== 'string' ||
        !isValidRuntimeImageFormat(parsed.format)
      ) {
        return null;
      }
      return {
        image: parsed.image,
        arch: parsed.arch,
        format: parsed.format,
        version: typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null,
        sha256: typeof parsed.sha256 === 'string' && parsed.sha256.trim() ? parsed.sha256.trim().toLowerCase() : null,
        importedAt: typeof parsed.importedAt === 'string' ? parsed.importedAt : new Date(0).toISOString(),
      };
    } catch {
      return null;
    }
  }

  private writeInstalledImageState(manifest: RuntimeImageManifest): InstalledRuntimeImageState {
    const record: InstalledRuntimeImageState = {
      image: manifest.image || this.driver.image,
      arch: manifest.arch || this.state.guestArch,
      format: manifest.format ?? this.state.runtimeImageFormat,
      version: manifest.version?.trim() || null,
      sha256: manifest.sha256?.trim().toLowerCase() || null,
      importedAt: new Date().toISOString(),
    };
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      const statePath = this.getImageStatePath();
      const tmpPath = `${statePath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      renameSync(tmpPath, statePath);
    } catch {
      // Non-fatal: image is already imported into the container engine
    }
    return record;
  }

  subscribe(listener: (snapshot: RuntimeBootstrapSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private patch(updates: Partial<RuntimeBootstrapSnapshot>): void {
    this.state = {
      ...this.state,
      ...updates,
      updatedAt: Date.now(),
    };
    const snapshot = this.getSnapshot();
    this.onChange?.(snapshot);
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors so one failing listener cannot break bootstrap transitions
      }
    }
  }

  private cancelBackgroundUpdate(): void {
    this.backgroundUpdateGeneration += 1;
    if (this.backgroundUpdateAbortController) {
      this.backgroundUpdateAbortController.abort(new Error('Background update cancelled'));
      this.backgroundUpdateAbortController = null;
    }
  }

  cancel(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort(new Error('Bootstrap cancelled'));
      this.activeAbortController = null;
    }
    this.cancelBackgroundUpdate();
  }

  setVmReconfiguring(active: boolean): void {
    this.vmReconfiguring = active;
    if (active && this.state.phase === 'ready') {
      this.patch({
        phase: 'starting_vm',
        ready: false,
        vmPaused: false,
        error: null,
        errorCode: null,
        canRetry: false,
      });
    }
  }

  resetToIdle(opts?: {
    imagePresent?: boolean | null;
    containerCliInstalled?: boolean | null;
  }): RuntimeBootstrapSnapshot {
    this.startRequestSeq += 1;
    this.cancel();
    this.runGeneration += 1;
    this.vmReconfiguring = false;
    const staged = this.readMatchingStagedUpdateState(
      this.driver.image,
      this.state.guestArch,
      this.state.runtimeImageFormat,
    );
    this.patch({
      phase: 'idle',
      ready: false,
      vmPaused: false,
      needsReboot: false,
      containerCliInstalled:
        opts?.containerCliInstalled !== undefined
          ? opts.containerCliInstalled
          : this.state.containerCliInstalled,
      imagePresent: opts?.imagePresent !== undefined ? opts.imagePresent : false,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      etaSec: null,
      sourceUrl: null,
      error: null,
      errorCode: null,
      canRetry: false,
      backgroundUpdateStatus: staged ? 'staged' : 'idle',
      stagedUpdateReady: Boolean(staged),
      stagedUpdateVersion: staged?.version ?? null,
      stagedUpdateSha256: staged?.sha256 ?? null,
    });
    return this.getSnapshot();
  }

  reconcileVmStatus(vmStatus: {
    vmRunning: boolean;
    waylandReady: boolean;
    lifecycleState?: string;
  }): void {
    if (this.inflight || this.vmReconfiguring) return;
    if (vmStatus.lifecycleState === 'paused') {
      if (
        this.state.phase === 'starting_vm' ||
        (this.state.phase === 'error' && this.state.errorCode === 'VM_START_FAILED')
      ) {
        this.patch({
          phase: 'ready',
          ready: true,
          vmPaused: true,
          imagePresent: true,
          percent: 100,
          error: null,
          errorCode: null,
          canRetry: false,
        });
      } else if (this.state.phase === 'ready' && !this.state.vmPaused) {
        this.patch({
          vmPaused: true,
        });
      }
      return;
    }
    if (vmStatus.vmRunning && vmStatus.waylandReady) {
      if (
        this.state.phase === 'starting_vm' ||
        (this.state.phase === 'error' && this.state.errorCode === 'VM_START_FAILED')
      ) {
        this.patch({
          phase: 'ready',
          ready: true,
          vmPaused: false,
          imagePresent: true,
          percent: 100,
          error: null,
          errorCode: null,
          canRetry: false,
        });
        return;
      }
      if (this.state.phase === 'ready' && this.state.vmPaused === true) {
        this.patch({
          vmPaused: false,
        });
        return;
      }
    }
    if (this.state.phase === 'ready' && (!vmStatus.vmRunning || !vmStatus.waylandReady)) {
      this.patch({
        phase: 'error',
        ready: false,
        vmPaused: false,
        error: vmStatus.vmRunning
          ? '隔离桌面显示服务暂时离线，请点击重试恢复。'
          : '隔离容器已意外停止，请点击重试恢复。',
        errorCode: 'VM_START_FAILED',
        canRetry: true,
      });
    }
  }

  async start(opts: RuntimeBootstrapStartOptions = {}): Promise<RuntimeBootstrapSnapshot> {
    const requestSeq = opts.forceRetry ? ++this.startRequestSeq : this.startRequestSeq;

    while (true) {
      if (this.inflight) {
        if (!opts.forceRetry) {
          return this.inflight;
        }
        // Abort a stalled/active run before starting a fresh retry
        const pendingInflight = this.inflight;
        this.cancel();
        await pendingInflight.catch(() => undefined);
        if (requestSeq !== this.startRequestSeq) {
          return this.inflight ?? this.getSnapshot();
        }
        continue;
      }

      if (this.state.phase === 'ready' && !opts.forceRetry) {
        return this.getSnapshot();
      }

      if (this.backgroundUpdatePromise) {
        const pendingBackgroundUpdate = this.backgroundUpdatePromise;
        this.cancelBackgroundUpdate();
        await pendingBackgroundUpdate.catch(() => undefined);
        if (requestSeq !== this.startRequestSeq) {
          return this.inflight ?? this.getSnapshot();
        }
        continue;
      }

      break;
    }

    if (requestSeq !== this.startRequestSeq) {
      return this.inflight ?? this.getSnapshot();
    }

    if (opts.forceRetry) {
      this.driver.invalidateProbeCache?.();
    }
    const gen = ++this.runGeneration;
    if (this.activeAbortController) {
      this.activeAbortController.abort(new Error('Bootstrap superseded'));
      this.activeAbortController = null;
    }
    const controller = new AbortController();
    this.activeAbortController = controller;
    const job = this.run(opts, controller.signal, gen).finally(() => {
      if (this.inflight === job) {
        this.inflight = null;
      }
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    });
    this.inflight = job;
    return job;
  }

  private async run(
    opts: RuntimeBootstrapStartOptions,
    signal: AbortSignal,
    gen: number,
  ): Promise<RuntimeBootstrapSnapshot> {
    const isStale = () => signal.aborted || gen !== this.runGeneration;
    let pendingImport: {
      tx: RuntimeImageImportTransaction;
      manifest: RuntimeImageManifest;
      source: 'staged' | 'bundled' | 'remote';
      stagedUpdate?: StagedRuntimeUpdateState;
      remotePartPath?: string;
      remoteChunksMetaPath?: string;
    } | null = null;
    const rollbackPendingImport = async (): Promise<void> => {
      if (!pendingImport) return;
      const toRollback = pendingImport.tx;
      pendingImport = null;
      try {
        await toRollback.rollback();
      } catch {
        // Best-effort rollback so caller still observes primary failure or cancellation
      }
    };
    try {
      try {
      if (this.state.phase !== 'need_container_cli') {
        this.patch({
          phase: 'checking',
          ready: false,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 0,
          error: null,
          errorCode: null,
          canRetry: false,
          speedBps: 0,
          etaSec: null,
        });
      }

      const engineLabel = engineDisplayName(this.state.runtimeEngine);

      // 1. Check container/VM engine availability
      let diag: EngineDiagnostics;
      try {
        diag = this.driver.getEngineDiagnostics
          ? await this.driver.getEngineDiagnostics()
          : { available: await this.driver.checkContainerCli() };
      } catch (err) {
        if (isStale()) return this.getSnapshot();
        this.patch({
          phase: 'error',
          ready: false,
          error: `检测 ${engineLabel} 引擎失败：${formatErrorMessage(err)}`,
          errorCode: 'ENGINE_START_FAILED',
          canRetry: true,
          speedBps: 0,
          etaSec: null,
        });
        return this.getSnapshot();
      }
      const hasCli = diag.available;
      if (isStale()) return this.getSnapshot();
      const rawSyncedFormat: RuntimeImageFormat =
        this.driver.imageFormat ??
        (this.state.runtimeEngine === 'wsl2'
          ? this.driver.supportsVhdxImport?.() === false
            ? 'wsl-rootfs'
            : this.state.runtimeImageFormat
          : this.state.runtimeImageFormat);
      const syncedFormat: RuntimeImageFormat =
        rawSyncedFormat === 'wsl-vhdx' &&
        (this.vhdxDisabledForSession || this.driver.supportsVhdxImport?.() === false)
          ? 'wsl-rootfs'
          : rawSyncedFormat;
      this.patch({
        containerCliInstalled: hasCli,
        needsReboot: Boolean(diag.needsReboot),
        ...(syncedFormat !== this.state.runtimeImageFormat ? { runtimeImageFormat: syncedFormat } : {}),
      });
      if (!hasCli) {
        this.patch({
          phase: 'need_container_cli',
          error: diag.message || `未检测到 ${engineLabel} 隔离引擎，请先安装后再继续。`,
          errorCode: 'CONTAINER_CLI_MISSING',
          canRetry: true,
        });
        return this.getSnapshot();
      }

      // 2 & 3. Ensure container/VM engine is started & check local image presence.
      // When the engine is already active (or on WSL2 where `--list --quiet` does not depend on
      // `--set-default-version 2`), overlap both read-only checks in parallel.
      this.patch({ phase: 'starting_engine' });
      let imageExists: boolean;
      const canOverlapImageCheck =
        Boolean(this.driver.isEngineKnownActive?.()) || this.state.runtimeEngine === 'wsl2';
      if (canOverlapImageCheck) {
        const [engineRes, imageRes] = await Promise.allSettled([
          this.driver.ensureSystemStarted(signal),
          this.driver.hasImage(this.driver.image),
        ]);
        if (isStale()) return this.getSnapshot();
        if (engineRes.status === 'rejected') {
          this.patch({
            phase: 'error',
            ready: false,
            error: `启动 ${engineLabel} 引擎失败：${formatErrorMessage(engineRes.reason)}`,
            errorCode: 'ENGINE_START_FAILED',
            canRetry: true,
            speedBps: 0,
            etaSec: null,
          });
          return this.getSnapshot();
        }
        if (imageRes.status === 'rejected') {
          this.patch({
            phase: 'error',
            ready: false,
            error: `检查本地运行环境镜像失败：${formatErrorMessage(imageRes.reason)}`,
            errorCode: 'ENGINE_START_FAILED',
            canRetry: true,
            speedBps: 0,
            etaSec: null,
          });
          return this.getSnapshot();
        }
        imageExists = imageRes.value;
      } else {
        try {
          await this.driver.ensureSystemStarted(signal);
        } catch (err) {
          if (isStale()) return this.getSnapshot();
          this.patch({
            phase: 'error',
            ready: false,
            error: `启动 ${engineLabel} 引擎失败：${formatErrorMessage(err)}`,
            errorCode: 'ENGINE_START_FAILED',
            canRetry: true,
            speedBps: 0,
            etaSec: null,
          });
          return this.getSnapshot();
        }
        if (isStale()) return this.getSnapshot();

        try {
          imageExists = await this.driver.hasImage(this.driver.image);
        } catch (err) {
          if (isStale()) return this.getSnapshot();
          this.patch({
            phase: 'error',
            ready: false,
            error: `检查本地运行环境镜像失败：${formatErrorMessage(err)}`,
            errorCode: 'ENGINE_START_FAILED',
            canRetry: true,
            speedBps: 0,
            etaSec: null,
          });
          return this.getSnapshot();
        }
      }
      if (isStale()) return this.getSnapshot();
      const bundledImage = this.resolveBundledImage();
      this.patch({
        imagePresent: imageExists,
        bundledImageAvailable: Boolean(bundledImage),
        sourceKind: bundledImage ? 'bundled' : imageExists ? 'local' : null,
      });

    let useBundledForImport = false;
    let needsImageImport = !imageExists;
    let upgradingExistingImage = false;
    let appliedStagedUpdate = false;

    if (bundledImage) {
      if (!imageExists) {
        useBundledForImport = true;
        needsImageImport = true;
      } else {
        const installedState = this.readInstalledImageState();
        if (
          isRuntimeImageOutdated(installedState, bundledImage.manifest, {
            image: this.driver.image,
            arch: this.state.guestArch,
            format: this.state.runtimeImageFormat,
          })
        ) {
          useBundledForImport = true;
          needsImageImport = true;
          upgradingExistingImage = true;
        } else if (installedState) {
          this.patch({
            installedImageVersion: installedState.version,
            installedImageSha256: installedState.sha256,
          });
        }
      }
    }

    // 3b. If local image exists and a staged update is pending in cacheDir, re-verify SHA-256 and import it
    //     with zero network requests. Corrupted or mismatched staged archives are deleted immediately and
    //     never block the existing local image from booting.
    if (imageExists && existsSync(this.getStagedUpdateStatePath())) {
      const staged = this.readStagedUpdateState();
      const installedState = this.readInstalledImageState();
      const matchesTarget =
        staged !== null &&
        staged.image === this.driver.image &&
        staged.arch === this.state.guestArch &&
        this.isCompatibleFormat(staged.format, this.state.runtimeImageFormat);
      const stagedArchivePath = staged ? join(this.cacheDir, staged.archiveFilename) : '';

      if (!staged || !matchesTarget || !existsSync(stagedArchivePath)) {
        this.clearStagedUpdateFiles(staged);
        this.clearStagedUpdateSnapshot();
      } else if (
        installedState &&
        installedState.image === staged.image &&
        installedState.arch === staged.arch &&
        installedState.format === staged.format &&
        installedState.sha256 &&
        installedState.sha256 === staged.sha256
      ) {
        // Already applied in an earlier run; clean up leftover staged files and boot local image
        this.clearStagedUpdateFiles(staged);
        this.clearStagedUpdateSnapshot({
          installedImageVersion: installedState.version,
          installedImageSha256: installedState.sha256,
        });
      } else if ((staged.failedImportAttempts ?? 0) >= MAX_STAGED_IMPORT_ATTEMPTS) {
        // Staged archive already exhausted its import retry budget; clear it and boot local image
        this.failedStagedImportSha256s.add(staged.sha256);
        this.clearStagedUpdateFiles(staged);
        this.clearStagedUpdateSnapshot();
      } else {
        const { needsPreDecompress, canFuseVerify } = this.getFusedVerifyMode(
          staged.compression,
          staged.sha256,
        );
        let standaloneVerified = false;
        if (!canFuseVerify) {
          this.patch({ phase: 'verifying', speedBps: 0, etaSec: null });
          let actualSha = '';
          try {
            actualSha = (await computeFileSha256(stagedArchivePath)).toLowerCase();
          } catch {
            actualSha = '';
          }
          if (isStale()) return this.getSnapshot();
          standaloneVerified = Boolean(actualSha && actualSha === staged.sha256);
        }

        if (!canFuseVerify && !standaloneVerified) {
          // Corrupted or tampered staged archive: delete immediately and fall back to local image
          this.clearStagedUpdateFiles(staged);
          this.clearStagedUpdateSnapshot();
        } else {
          this.patch({ phase: 'importing', speedBps: 0, etaSec: null, percent: 100 });
          const stem = sanitizeFileStem(`${staged.image}-${staged.arch}`);
          const decompressedPath = join(
            this.cacheDir,
            `${stem}.staged.${staged.format === 'wsl-vhdx' ? 'vhdx' : 'tar'}`,
          );
          let importSucceeded = false;
          let shouldClearStaged = false;
          try {
            const stagedManifest: RuntimeImageManifest = {
              image: staged.image,
              arch: staged.arch,
              format: staged.format,
              version: staged.version ?? undefined,
              sha256: staged.sha256,
              url: stagedArchivePath,
              compression: staged.compression,
              sizeBytes: staged.sizeBytes ?? undefined,
              ...(staged.uncompressedSizeBytes
                ? { uncompressedSizeBytes: staged.uncompressedSizeBytes }
                : {}),
            };
            const { tx } = await this.prepareAndImportArchive({
              archivePath: stagedArchivePath,
              decompressedPath,
              compression: staged.compression,
              needsPreDecompress,
              expectedSha256: canFuseVerify ? staged.sha256 : undefined,
              signal,
            });
            if (tx) {
              pendingImport = { tx, manifest: stagedManifest, source: 'staged', stagedUpdate: staged };
              upgradingExistingImage = true;
              appliedStagedUpdate = true;
            } else {
              importSucceeded = true;
              const persisted = this.writeInstalledImageState(stagedManifest);
              upgradingExistingImage = true;
              appliedStagedUpdate = true;
              this.clearStagedUpdateSnapshot({
                imagePresent: true,
                installedImageVersion: persisted.version,
                installedImageSha256: persisted.sha256,
              });
            }
          } catch (err) {
            if (isStale()) return this.getSnapshot();
            if (err instanceof ArchiveChecksumMismatchError) {
              // Corrupted or tampered staged archive detected during fused verify-decompress:
              // delete immediately and fall back to booting the local image.
              shouldClearStaged = true;
              this.clearStagedUpdateSnapshot();
            } else {
              const nextFailedAttempts = (staged.failedImportAttempts ?? 0) + 1;
              let persistedRetryState = false;
              if (nextFailedAttempts < MAX_STAGED_IMPORT_ATTEMPTS) {
                try {
                  this.writeStagedUpdateState({ ...staged, failedImportAttempts: nextFailedAttempts });
                  persistedRetryState = true;
                } catch {
                  persistedRetryState = false;
                }
              }
              if (persistedRetryState) {
                this.patch({
                  phase: 'error',
                  ready: false,
                  error: `导入隔离桌面镜像失败：${formatErrorMessage(err)}`,
                  errorCode: 'IMPORT_FAILED',
                  canRetry: true,
                  speedBps: 0,
                  etaSec: null,
                });
                return this.getSnapshot();
              }
              // Retry budget exhausted (or retry state could not be persisted):
              // clear staged files, remember the failing digest, and fall back to booting the local image.
              this.failedStagedImportSha256s.add(staged.sha256);
              shouldClearStaged = true;
              this.clearStagedUpdateSnapshot();
            }
          } finally {
            if (importSucceeded || shouldClearStaged) {
              this.clearStagedUpdateFiles(staged);
            }
          }
        }
      }
    }

    if (needsImageImport && useBundledForImport && bundledImage) {
      // Offline zero-download path: verify & import bundled archive shipped inside the app package.
      const manifest = bundledImage.manifest;
      const totalBytes = manifest.sizeBytes ?? 0;
      this.patch({
        sourceKind: 'bundled',
        sourceUrl: manifest.url,
        downloadedBytes: totalBytes,
        totalBytes,
        percent: 100,
        speedBps: 0,
        etaSec: 0,
      });

      const expectedSha = manifest.sha256?.trim().toLowerCase() || '';
      const { needsPreDecompress, canFuseVerify } = this.getFusedVerifyMode(
        bundledImage.compression,
        expectedSha,
      );

      if (expectedSha && !canFuseVerify) {
        this.patch({ phase: 'verifying', speedBps: 0, etaSec: null });
        const actualSha = (await computeFileSha256(bundledImage.archivePath)).toLowerCase();
        if (isStale()) return this.getSnapshot();
        if (actualSha !== expectedSha) {
          return this.failChecksumMismatch(
            '内置运行环境镜像完整性校验失败（SHA-256 不匹配），请重新下载安装包。',
          );
        }
      }
      if (isStale()) return this.getSnapshot();

      this.patch({ phase: 'importing', speedBps: 0, etaSec: null, percent: 100 });
      mkdirSync(this.cacheDir, { recursive: true });
      const stem = sanitizeFileStem(
        `${manifest.image || this.driver.image}-${manifest.arch || this.state.guestArch}`,
      );
      const decompressedPath = join(
        this.cacheDir,
        `${stem}.bundled.${manifest.format === 'wsl-vhdx' ? 'vhdx' : 'tar'}`,
      );
      try {
        const { tx } = await this.prepareAndImportArchive({
          archivePath: bundledImage.archivePath,
          decompressedPath,
          compression: bundledImage.compression,
          needsPreDecompress,
          expectedSha256: canFuseVerify ? expectedSha : undefined,
          signal,
        });
        if (tx) {
          pendingImport = { tx, manifest, source: 'bundled' };
        } else {
          const persisted = this.writeInstalledImageState(manifest);
          this.patch({
            imagePresent: true,
            installedImageVersion: persisted.version,
            installedImageSha256: persisted.sha256,
          });
        }
      } catch (err) {
        if (isStale()) return this.getSnapshot();
        if (err instanceof ArchiveChecksumMismatchError) {
          return this.failChecksumMismatch(
            '内置运行环境镜像完整性校验失败（SHA-256 不匹配），请重新下载安装包。',
          );
        }
        this.patch({
          phase: 'error',
          ready: false,
          error: `导入内置隔离桌面镜像失败：${formatErrorMessage(err)}`,
          errorCode: 'IMPORT_FAILED',
          canRetry: true,
          speedBps: 0,
          etaSec: null,
        });
        return this.getSnapshot();
      }
    } else if (needsImageImport) {
      let attemptedVhdxRootfsFallback = false;
      let preResolvedManifest: RuntimeImageManifest | null = null;
      for (;;) {
        this.patch({ sourceKind: 'remote' });
        // 4. Resolve manifest & download runtime archive with HTTP Range resume
        let manifest: RuntimeImageManifest;
        if (preResolvedManifest) {
          manifest = preResolvedManifest;
          preResolvedManifest = null;
        } else {
          try {
            manifest = await this.resolveManifest(opts, signal);
          } catch (err) {
            if (isStale()) return this.getSnapshot();
            this.patch({
              phase: 'error',
              ready: false,
              error: `无法获取运行环境清单：${formatErrorMessage(err)}`,
              errorCode: 'MANIFEST_FETCH_FAILED',
              canRetry: true,
              speedBps: 0,
              etaSec: null,
            });
            return this.getSnapshot();
          }
          if (isStale()) return this.getSnapshot();
        }

      const mirrors = (manifest.mirrors ?? [])
        .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        .map((u) => u.trim());
      const primary = manifest.url?.trim() || '';
      const rawUrls = opts.cnMirror && mirrors.length > 0 ? [...mirrors, primary] : [primary, ...mirrors];
      const candidateUrls = Array.from(
        new Set(rawUrls.filter((u) => u.length > 0 && this.validateDownloadUrl(u))),
      );
      if (candidateUrls.length === 0) {
        this.patch({
          phase: 'error',
          error: '运行环境清单中缺少有效下载地址。',
          errorCode: 'MANIFEST_FETCH_FAILED',
          canRetry: true,
        });
        return this.getSnapshot();
      }

      try {
        mkdirSync(this.cacheDir, { recursive: true });
      } catch (err) {
        if (isStale()) return this.getSnapshot();
        this.patch({
          phase: 'error',
          ready: false,
          error: `无法创建镜像缓存目录：${formatErrorMessage(err)}`,
          errorCode: 'DOWNLOAD_FAILED',
          canRetry: true,
          speedBps: 0,
          etaSec: null,
        });
        return this.getSnapshot();
      }
      const stem = sanitizeFileStem(`${manifest.image || this.driver.image}-${manifest.arch || 'arm64'}`);
      const isVhdx =
        manifest.format === 'wsl-vhdx' || /\.vhdx(?:\.(?:gz|zst))?($|\?)/i.test(manifest.url);
      const compression = resolveArchiveCompression(manifest.url, manifest.compression);
      const partPath = join(
        this.cacheDir,
        `${stem}.${archiveExtensionForCompression(compression, isVhdx)}.part`,
      );
      const chunksMetaPath = `${partPath}.chunks.json`;
      const decompressedPath = join(this.cacheDir, `${stem}.${isVhdx ? 'vhdx' : 'tar'}`);
      const supportsGzipArchive = Boolean(this.driver.supportsGzipArchive);
      const supportsZstdArchive = Boolean(this.driver.supportsZstdArchive);

      // Disk space preflight before downloading a multi-hundred-MB archive
      if (manifest.sizeBytes && manifest.sizeBytes > 0) {
        try {
          const fsStats = statfsSync(this.cacheDir);
          const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
          const existingPartBytes = existsSync(partPath) ? statSync(partPath).size : 0;
          const requiredBytes = computeRuntimeDiskPreflightBytes({
            sizeBytes: manifest.sizeBytes,
            uncompressedSizeBytes: manifest.uncompressedSizeBytes,
            format: manifest.format,
            compression,
            supportsGzipArchive,
            supportsZstdArchive,
            upgradingExistingImage,
            runtimeEngine: this.state.runtimeEngine,
            existingPartBytes,
          });
          if (Number.isFinite(freeBytes) && freeBytes > 0 && requiredBytes > freeBytes) {
            const needGb = (Math.max(requiredBytes, manifest.sizeBytes) / (1024 * 1024 * 1024)).toFixed(1);
            const freeGb = (freeBytes / (1024 * 1024 * 1024)).toFixed(1);
            this.patch({
              phase: 'error',
              error: `磁盘剩余空间不足（当前可用 ${freeGb} GB，至少需要约 ${needGb} GB），请清理空间后重试。`,
              errorCode: 'DOWNLOAD_FAILED',
              canRetry: true,
            });
            return this.getSnapshot();
          }
        } catch {
          // Ignore statfs failures on virtual/unsupported filesystems
        }
      }

      const expectedSha = manifest.sha256?.trim().toLowerCase() || '';
      const { needsPreDecompress, canFuseVerify } = this.getFusedVerifyMode(
        compression,
        expectedSha,
      );
      let downloaded = false;
      let verifiedCachedPart = false;
      let deferredCachedPartVerify = false;
      let inlineSha256: string | undefined;
      let inlineDownloadedBytes = 0;
      let lastDownloadError: Error | null = null;

      // Reuse an already-downloaded and SHA-256-verified cached archive on retry without network fetches.
      // Consult shared chunk completion metadata first so incomplete pre-allocated parallel `.part`
      // files skip hashing and resume directly, while corrupt/stale metadata is cleared cleanly.
      const partState = inspectDownloadPartState(partPath, manifest.sizeBytes ?? 0);
      if (partState.status === 'invalid_metadata') {
        try {
          rmSync(partPath, { force: true });
          rmSync(chunksMetaPath, { force: true });
        } catch {
          // Ignore cleanup failure
        }
      } else if (
        expectedSha &&
        (partState.status === 'completed_parallel' || partState.status === 'completed_single')
      ) {
        if (canFuseVerify) {
          this.patch({
            downloadedBytes: partState.partSize,
            totalBytes: manifest.sizeBytes || partState.partSize,
            percent: 100,
            speedBps: 0,
            etaSec: null,
          });
          downloaded = true;
          verifiedCachedPart = true;
          deferredCachedPartVerify = true;
        } else {
          try {
            this.patch({
              phase: 'verifying',
              downloadedBytes: partState.partSize,
              totalBytes: manifest.sizeBytes || partState.partSize,
              percent: 100,
              speedBps: 0,
              etaSec: null,
            });
            const existingSha = (await computeFileSha256(partPath)).toLowerCase();
            if (isStale()) return this.getSnapshot();
            if (existingSha === expectedSha) {
              downloaded = true;
              verifiedCachedPart = true;
            } else if (
              partState.status === 'completed_parallel' ||
              (manifest.sizeBytes && partState.partSize === manifest.sizeBytes)
            ) {
              try {
                rmSync(partPath, { force: true });
                rmSync(chunksMetaPath, { force: true });
              } catch {
                // Ignore cleanup failure
              }
            }
          } catch {
            // Fall back to download loop below
          }
        }
      }

      const MAX_URL_AUTO_RESUMES = 4;
      if (!downloaded) {
        for (const url of candidateUrls) {
          if (isStale()) return this.getSnapshot();
          for (let attempt = 1; attempt <= MAX_URL_AUTO_RESUMES; attempt += 1) {
            if (isStale() || signal.aborted) break;
            const beforeBytes = readPartProgressBytes(partPath, chunksMetaPath);
            try {
              inlineSha256 = undefined;
              inlineDownloadedBytes = 0;
              const parallelRes = await this.tryDownloadParallel(url, partPath, manifest.sizeBytes ?? 0, signal);
              if (parallelRes.completed) {
                inlineSha256 = parallelRes.sha256;
                inlineDownloadedBytes = parallelRes.downloadedBytes;
              } else {
                const streamRes = await this.downloadWithResume(url, partPath, manifest.sizeBytes ?? 0, signal);
                inlineSha256 = streamRes.sha256;
                inlineDownloadedBytes = streamRes.downloadedBytes;
              }
              downloaded = true;
              break;
            } catch (err) {
              lastDownloadError = err as Error;
              if (signal.aborted || isStale()) break;
              const afterBytes = readPartProgressBytes(partPath, chunksMetaPath);
              const madeProgress = afterBytes > beforeBytes;
              // Silently auto-resume on transient mid-stream EOF/disconnects when progress was made
              // (or once when there is no alternate mirror to fail over to).
              if (attempt < MAX_URL_AUTO_RESUMES && (madeProgress || (candidateUrls.length === 1 && attempt === 1))) {
                await new Promise((r) => setTimeout(r, 400 * attempt));
                continue;
              }
              break;
            }
          }
          if (downloaded) break;
        }
      }

      if (isStale()) return this.getSnapshot();
      if (!downloaded) {
        this.patch({
          phase: 'error',
          error: `镜像下载中断：${lastDownloadError?.message ?? '网络连接异常'}（支持断点续传）`,
          errorCode: 'DOWNLOAD_FAILED',
          canRetry: true,
          speedBps: 0,
          etaSec: null,
        });
        return this.getSnapshot();
      }

      // 5. Verify SHA-256 checksum
      if (expectedSha && !verifiedCachedPart) {
        this.patch({ phase: 'verifying', speedBps: 0, etaSec: null });
        let actualSha: string;
        try {
          if (inlineSha256 && statSync(partPath).size === inlineDownloadedBytes) {
            actualSha = inlineSha256;
          } else {
            actualSha = (await computeFileSha256(partPath)).toLowerCase();
          }
        } catch (err) {
          if (isStale()) return this.getSnapshot();
          this.patch({
            phase: 'error',
            ready: false,
            downloadedBytes: 0,
            percent: 0,
            error: `镜像完整性校验失败：${formatErrorMessage(err)}`,
            errorCode: 'CHECKSUM_MISMATCH',
            canRetry: true,
            speedBps: 0,
            etaSec: null,
          });
          return this.getSnapshot();
        }
        if (isStale()) return this.getSnapshot();
        if (actualSha !== expectedSha) {
          try {
            rmSync(partPath, { force: true });
            rmSync(chunksMetaPath, { force: true });
          } catch {
            // Ignore cleanup failure
          }
          return this.failChecksumMismatch(
            '镜像完整性校验失败（SHA-256 不匹配），已清除损坏缓存，请点击重试。',
          );
        }
      }

      // 6. Decompress (if compressed and driver does not accept that format directly) & import into container/VM store
      this.patch({ phase: 'importing', speedBps: 0, etaSec: null, percent: 100 });
      let importSucceeded = false;
      let shouldRetryWithRootfs = false;
      try {
        const { tx } = await this.prepareAndImportArchive({
          archivePath: partPath,
          decompressedPath,
          compression,
          needsPreDecompress,
          expectedSha256: deferredCachedPartVerify ? expectedSha : undefined,
          signal,
        });
        if (tx) {
          pendingImport = {
            tx,
            manifest,
            source: 'remote',
            remotePartPath: partPath,
            remoteChunksMetaPath: chunksMetaPath,
          };
        } else {
          importSucceeded = true;
          const persisted = this.writeInstalledImageState(manifest);
          this.patch({
            imagePresent: true,
            installedImageVersion: persisted.version,
            installedImageSha256: persisted.sha256,
          });
        }
      } catch (err) {
        if (isStale()) return this.getSnapshot();
        if (err instanceof ArchiveChecksumMismatchError) {
          try {
            rmSync(partPath, { force: true });
            rmSync(chunksMetaPath, { force: true });
          } catch {
            // Ignore cleanup failure
          }
          return this.failChecksumMismatch(
            '镜像完整性校验失败（SHA-256 不匹配），已清除损坏缓存，请点击重试。',
          );
        }
        if (
          !attemptedVhdxRootfsFallback &&
          !signal.aborted &&
          this.state.runtimeEngine === 'wsl2' &&
          isVhdx &&
          !this.directTarballUrl
        ) {
          try {
            rmSync(partPath, { force: true });
            rmSync(chunksMetaPath, { force: true });
          } catch {
            // Ignore cleanup failure
          }
          this.vhdxDisabledForSession = true;
          this.driver.disableVhdxImportForSession?.();
          let fallbackManifest: RuntimeImageManifest | null = null;
          try {
            fallbackManifest = await this.resolveManifest(opts, signal, 15_000, {
              strictFormat: 'wsl-rootfs',
            });
          } catch {
            fallbackManifest = null;
          }
          if (isStale()) return this.getSnapshot();
          if (fallbackManifest) {
            attemptedVhdxRootfsFallback = true;
            preResolvedManifest = fallbackManifest;
            shouldRetryWithRootfs = true;
            this.patch({
              runtimeImageFormat: 'wsl-rootfs',
              sourceUrl: null,
              downloadedBytes: 0,
              totalBytes: 0,
              percent: 0,
              speedBps: 0,
              etaSec: null,
            });
          }
        }
        if (!shouldRetryWithRootfs) {
          this.patch({
            phase: 'error',
            ready: false,
            error: `导入隔离桌面镜像失败：${formatErrorMessage(err)}`,
            errorCode: 'IMPORT_FAILED',
            canRetry: true,
            speedBps: 0,
            etaSec: null,
          });
          return this.getSnapshot();
        }
      } finally {
        if (importSucceeded) {
          try {
            rmSync(partPath, { force: true });
            rmSync(chunksMetaPath, { force: true });
          } catch {
            // Ignore
          }
        }
      }
      if (shouldRetryWithRootfs) {
        continue;
      }
      break;
      }
    }

    if (isStale()) return this.getSnapshot();

    // 7. Boot isolated micro-VM and wait for Wayland display readiness
    //    When upgrading an existing image in place, recreate the container via reset() if supported,
    //    unless the driver already swaps instances atomically during loadImageArchive().
    this.patch({ phase: 'starting_vm', speedBps: 0, etaSec: null });
    try {
      if (!opts.forceRetry && !upgradingExistingImage && !pendingImport && this.driver.isPaused?.()) {
        this.patch({
          phase: 'ready',
          ready: true,
          vmPaused: true,
          imagePresent: true,
          percent: 100,
          error: null,
          errorCode: null,
          canRetry: false,
        });
        return this.getSnapshot();
      }
      const vmStatus =
        upgradingExistingImage && this.driver.reset && !this.driver.swapsInstanceOnImport
          ? await this.driver.reset()
          : await this.driver.ensureRunning();
      if (isStale()) return this.getSnapshot();
      if (!vmStatus.vmRunning) {
        throw new Error('容器未能进入运行态');
      }
      if (!vmStatus.waylandReady) {
        throw new Error('隔离桌面显示服务尚未就绪，请点击重试');
      }
      let committedUpdates: Partial<RuntimeBootstrapSnapshot> = {};
      if (pendingImport) {
        const committed = pendingImport;
        pendingImport = null;
        const persisted = this.writeInstalledImageState(committed.manifest);
        if (committed.source === 'staged' && committed.stagedUpdate) {
          this.clearStagedUpdateFiles(committed.stagedUpdate);
        } else if (committed.source === 'remote') {
          try {
            if (committed.remotePartPath) {
              rmSync(committed.remotePartPath, { force: true });
            }
            if (committed.remoteChunksMetaPath) {
              rmSync(committed.remoteChunksMetaPath, { force: true });
            }
          } catch {
            // Ignore cleanup failure
          }
        }
        try {
          await committed.tx.commit();
        } catch {
          // Best-effort old distro retirement after new distro is already ready
        }
        committedUpdates = {
          installedImageVersion: persisted.version,
          installedImageSha256: persisted.sha256,
          ...(committed.source === 'staged'
            ? {
                backgroundUpdateStatus: 'idle' as const,
                stagedUpdateReady: false,
                stagedUpdateVersion: null,
                stagedUpdateSha256: null,
              }
            : {}),
        };
      }
      this.patch({
        phase: 'ready',
        ready: true,
        vmPaused: false,
        imagePresent: true,
        percent: 100,
        error: null,
        errorCode: null,
        canRetry: false,
        ...committedUpdates,
      });
      if (
        imageExists &&
        !useBundledForImport &&
        !bundledImage &&
        !appliedStagedUpdate &&
        this.checkRemoteFreshness &&
        !this.directTarballUrl
      ) {
        this.startBackgroundFreshnessCheck(opts);
      }
      return this.getSnapshot();
    } catch (err) {
      const failedPending = pendingImport;
      await rollbackPendingImport();
      if (isStale()) return this.getSnapshot();
      if (failedPending?.source === 'staged' && failedPending.stagedUpdate) {
        // Staged update failed to boot: blacklist failing digest, clear staged files,
        // and attempt to boot the restored prior local distro to avoid an upgrade boot loop.
        this.failedStagedImportSha256s.add(failedPending.stagedUpdate.sha256);
        this.clearStagedUpdateFiles(failedPending.stagedUpdate);
        this.clearStagedUpdateSnapshot();
        try {
          const fallbackStatus = await this.driver.ensureRunning();
          if (isStale()) return this.getSnapshot();
          if (fallbackStatus.vmRunning && fallbackStatus.waylandReady) {
            this.patch({
              phase: 'ready',
              ready: true,
              vmPaused: false,
              imagePresent: true,
              percent: 100,
              error: null,
              errorCode: null,
              canRetry: false,
            });
            return this.getSnapshot();
          }
        } catch {
          if (isStale()) return this.getSnapshot();
        }
      }
      this.patch({
        phase: 'error',
        ready: false,
        error: `启动隔离桌面失败：${formatErrorMessage(err)}`,
        errorCode: 'VM_START_FAILED',
        canRetry: true,
        speedBps: 0,
        etaSec: null,
      });
      return this.getSnapshot();
    }
      } catch (err) {
        await rollbackPendingImport();
        if (isStale()) return this.getSnapshot();
        const fallbackErrorCode: RuntimeBootstrapErrorCode =
          this.state.phase === 'downloading'
            ? 'DOWNLOAD_FAILED'
            : this.state.phase === 'verifying'
              ? 'CHECKSUM_MISMATCH'
              : this.state.phase === 'importing'
                ? 'IMPORT_FAILED'
                : this.state.phase === 'starting_vm'
                  ? 'VM_START_FAILED'
                  : 'ENGINE_START_FAILED';
        this.patch({
          phase: 'error',
          ready: false,
          error: `初始化运行环境时发生意外错误：${formatErrorMessage(err)}`,
          errorCode: fallbackErrorCode,
          canRetry: true,
          speedBps: 0,
          etaSec: null,
        });
        return this.getSnapshot();
      }
    } finally {
      await rollbackPendingImport();
    }
  }

  private async resolveManifest(
    opts: RuntimeBootstrapStartOptions,
    signal: AbortSignal,
    timeoutMs = 15_000,
    options?: { strictFormat?: RuntimeImageFormat },
  ): Promise<RuntimeImageManifest> {
    const targetArch = this.state.guestArch;
    const rawTargetFormat = options?.strictFormat ?? this.state.runtimeImageFormat;
    const targetFormat: RuntimeImageFormat =
      rawTargetFormat === 'wsl-vhdx' &&
      (this.vhdxDisabledForSession || this.driver.supportsVhdxImport?.() === false)
        ? 'wsl-rootfs'
        : rawTargetFormat;
    if (this.directTarballUrl) {
      const inferredDirectFormat: RuntimeImageFormat =
        /\.vhdx(?:\.(?:gz|zst))?($|\?)/i.test(this.directTarballUrl)
          ? 'wsl-vhdx'
          : targetFormat === 'wsl-vhdx' &&
              /\.(?:tar(?:\.(?:gz|zst))?|tgz|tzst)($|\?)/i.test(this.directTarballUrl)
            ? 'wsl-rootfs'
            : targetFormat;
      return {
        image: this.driver.image,
        arch: targetArch,
        format: inferredDirectFormat,
        url: this.directTarballUrl,
        compression: resolveArchiveCompression(this.directTarballUrl),
        ...(this.directTarballSha256 ? { sha256: this.directTarballSha256 } : {}),
      };
    }

    const manifestUrl = opts.manifestUrl?.trim() || this.defaultManifestUrl;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = AbortSignal.any([signal, timeoutSignal]);
    const res = await this.fetchFn(manifestUrl, {
      headers: { Accept: 'application/json' },
      signal: combinedSignal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} (${manifestUrl})`);
    }
    const parsed = (await res.json()) as Partial<RuntimeImageManifest>;
    let chosen: Partial<RuntimeImageManifest> | undefined = parsed;
    if (parsed?.platforms && typeof parsed.platforms === 'object') {
      const candidates: string[] = [];
      for (const fmt of getPreferredFormats(targetFormat)) {
        candidates.push(`linux/${targetArch}:${fmt}`, `${targetArch}:${fmt}`);
      }
      candidates.push(`linux/${targetArch}`, targetArch);
      let matchedPlatform = false;
      for (const key of candidates) {
        const entry = parsed.platforms[key];
        if (entry && typeof entry.url === 'string' && entry.url.trim().length > 0) {
          chosen = { ...parsed, ...entry };
          matchedPlatform = true;
          break;
        }
      }
      if (options?.strictFormat && !matchedPlatform) {
        chosen = undefined;
      }
    }
    if (!chosen || typeof chosen.url !== 'string' || chosen.url.trim().length === 0) {
      throw new Error(`清单格式无效，缺少 ${targetArch} (${targetFormat}) 对应 url 字段`);
    }
    const resolvedPrimaryUrl = chosen.url.trim();
    if (!this.validateDownloadUrl(resolvedPrimaryUrl)) {
      throw new Error(`清单中的下载地址不受信任：${resolvedPrimaryUrl}`);
    }
    const allowedMirrors = Array.isArray(chosen.mirrors)
      ? chosen.mirrors
          .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
          .map((m) => m.trim())
          .filter((m) => this.validateDownloadUrl(m))
      : [];
    const resolvedFormat: RuntimeImageFormat = isValidRuntimeImageFormat(chosen.format)
      ? chosen.format
      : /\.vhdx(?:\.(?:gz|zst))?($|\?)/i.test(resolvedPrimaryUrl)
        ? 'wsl-vhdx'
        : targetFormat === 'wsl-vhdx' &&
            /\.(?:tar(?:\.(?:gz|zst))?|tgz|tzst)($|\?)/i.test(resolvedPrimaryUrl)
          ? 'wsl-rootfs'
          : targetFormat;
    if (options?.strictFormat && resolvedFormat !== options.strictFormat) {
      throw new Error(`清单中缺少 ${targetArch} (${options.strictFormat}) 对应镜像条目`);
    }
    return {
      image: chosen.image || this.driver.image,
      arch: chosen.arch || targetArch,
      format: resolvedFormat,
      version: chosen.version,
      url: resolvedPrimaryUrl,
      mirrors: allowedMirrors,
      sizeBytes: typeof chosen.sizeBytes === 'number' && chosen.sizeBytes > 0 ? chosen.sizeBytes : undefined,
      uncompressedSizeBytes:
        typeof chosen.uncompressedSizeBytes === 'number' && chosen.uncompressedSizeBytes > 0
          ? chosen.uncompressedSizeBytes
          : undefined,
      sha256: typeof chosen.sha256 === 'string' ? chosen.sha256.trim() : undefined,
      compression: resolveArchiveCompression(resolvedPrimaryUrl, chosen.compression),
      createdAt: chosen.createdAt,
    };
  }

  private failChecksumMismatch(error: string): RuntimeBootstrapSnapshot {
    this.patch({
      phase: 'error',
      downloadedBytes: 0,
      percent: 0,
      error,
      errorCode: 'CHECKSUM_MISMATCH',
      canRetry: true,
      speedBps: 0,
      etaSec: null,
    });
    return this.getSnapshot();
  }

  private clearStagedUpdateSnapshot(extra?: Partial<RuntimeBootstrapSnapshot>): void {
    this.patch({
      backgroundUpdateStatus: 'idle',
      stagedUpdateReady: false,
      stagedUpdateVersion: null,
      stagedUpdateSha256: null,
      ...extra,
    });
  }

  private getFusedVerifyMode(compression: RuntimeArchiveCompression, expectedSha: string): {
    needsPreDecompress: boolean;
    canFuseVerify: boolean;
  } {
    const needsPreDecompress =
      (compression === 'gzip' && !this.driver.supportsGzipArchive) ||
      (compression === 'zstd' && !this.driver.supportsZstdArchive);
    const canFuseVerify =
      Boolean(expectedSha) && (needsPreDecompress || Boolean(this.driver.stageImageArchive));
    return { needsPreDecompress, canFuseVerify };
  }

  private async prepareAndImportArchive(opts: {
    archivePath: string;
    decompressedPath: string;
    compression: RuntimeArchiveCompression;
    needsPreDecompress: boolean;
    expectedSha256?: string;
    signal: AbortSignal;
  }): Promise<{ tx?: RuntimeImageImportTransaction }> {
    let importInputPath = opts.archivePath;
    let createdDecompressedFile = false;
    try {
      if (opts.needsPreDecompress) {
        createdDecompressedFile = true;
        await verifyAndDecompressArchiveToFile({
          archivePath: opts.archivePath,
          outputPath: opts.decompressedPath,
          compression: opts.compression as 'gzip' | 'zstd',
          expectedSha256: opts.expectedSha256,
          signal: opts.signal,
        });
        importInputPath = opts.decompressedPath;
      }
      if (this.driver.stageImageArchive) {
        const tx = await this.driver.stageImageArchive(
          importInputPath,
          opts.signal,
          opts.expectedSha256 && !opts.needsPreDecompress
            ? { expectedSha256: opts.expectedSha256 }
            : undefined,
        );
        return { tx };
      }
      await this.driver.loadImageArchive(importInputPath, opts.signal);
      return {};
    } finally {
      if (createdDecompressedFile) {
        try {
          rmSync(opts.decompressedPath, { force: true });
        } catch {
          // Ignore cleanup failure
        }
      }
    }
  }

  private async tryDownloadParallel(
    url: string,
    partPath: string,
    manifestSizeBytes: number,
    outerSignal: AbortSignal,
  ): Promise<DownloadParallelRangesResult> {
    return downloadParallelRanges({
      url,
      destPath: partPath,
      fetchFn: this.fetchFn,
      stallTimeoutMs: this.stallTimeoutMs,
      signal: outerSignal,
      expectedSizeBytes: manifestSizeBytes,
      minParallelBytes: 16 * 1024 * 1024,
      chunkSizeBytes: 8 * 1024 * 1024,
      concurrency: 6,
      maxChunkRetries: 6,
      matchUrlInMeta: false,
      validateRedirectUrl: this.validateDownloadUrl,
      maxRedirects: 5,
      onProgress: ({ downloadedBytes, totalBytes, speedBps, etaSec }) => {
        const percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
        this.patch({
          phase: 'downloading',
          sourceUrl: url,
          downloadedBytes,
          totalBytes,
          percent,
          speedBps,
          etaSec,
        });
      },
    });
  }

  private async downloadWithResume(
    url: string,
    partPath: string,
    manifestSizeBytes: number,
    outerSignal: AbortSignal,
  ): Promise<{ downloadedBytes: number; sha256?: string }> {
    const res = await downloadSingleStream({
      url,
      destPath: partPath,
      fetchFn: this.fetchFn,
      stallTimeoutMs: this.stallTimeoutMs,
      signal: outerSignal,
      expectedSizeBytes: manifestSizeBytes,
      resume: true,
      validateRedirectUrl: this.validateDownloadUrl,
      maxRedirects: 5,
      onProgress: ({ downloadedBytes, totalBytes, speedBps, etaSec }) => {
        const percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
        this.patch({
          phase: 'downloading',
          sourceUrl: url,
          downloadedBytes,
          totalBytes,
          percent,
          speedBps,
          etaSec,
        });
      },
    });
    if (res.totalBytes > 0 && res.downloadedBytes < res.totalBytes) {
      throw new Error(`下载未完成（${res.downloadedBytes}/${res.totalBytes} 字节）`);
    }
    this.patch({
      downloadedBytes: res.downloadedBytes,
      totalBytes: res.totalBytes || res.downloadedBytes,
      percent: 100,
      speedBps: 0,
      etaSec: 0,
    });
    return {
      downloadedBytes: res.downloadedBytes,
      ...(res.sha256 ? { sha256: res.sha256 } : {}),
    };
  }

  private startBackgroundFreshnessCheck(opts: RuntimeBootstrapStartOptions): void {
    this.cancelBackgroundUpdate();
    const bgGen = ++this.backgroundUpdateGeneration;
    const controller = new AbortController();
    this.backgroundUpdateAbortController = controller;
    const job = this.runBackgroundFreshnessCheck(opts, controller.signal, bgGen).finally(() => {
      if (this.backgroundUpdatePromise === job) {
        this.backgroundUpdatePromise = null;
      }
      if (this.backgroundUpdateAbortController === controller) {
        this.backgroundUpdateAbortController = null;
      }
    });
    this.backgroundUpdatePromise = job;
  }

  private async runBackgroundFreshnessCheck(
    opts: RuntimeBootstrapStartOptions,
    signal: AbortSignal,
    bgGen: number,
  ): Promise<void> {
    const isBgStale = () => signal.aborted || bgGen !== this.backgroundUpdateGeneration;
    const restoreOrIdle = (status: RuntimeBackgroundUpdateStatus) => {
      if (isBgStale()) return;
      const existing = this.readMatchingStagedUpdateState(
        this.driver.image,
        this.state.guestArch,
        this.state.runtimeImageFormat,
      );
      if (existing) {
        this.patch({
          backgroundUpdateStatus: 'staged',
          stagedUpdateReady: true,
          stagedUpdateVersion: existing.version,
          stagedUpdateSha256: existing.sha256,
        });
      } else {
        this.patch({
          backgroundUpdateStatus: status,
          stagedUpdateReady: false,
          stagedUpdateVersion: null,
          stagedUpdateSha256: null,
        });
      }
    };

    try {
      this.patch({ backgroundUpdateStatus: 'checking' });
      const installedState = this.readInstalledImageState();
      let remoteManifest: RuntimeImageManifest;
      try {
        remoteManifest = await this.resolveManifest(opts, signal, this.freshnessCheckTimeoutMs);
      } catch {
        // Offline-safe: silently ignore remote manifest failures in background
        restoreOrIdle('idle');
        return;
      }
      if (isBgStale()) return;

      if (
        !isRuntimeImageOutdated(installedState, remoteManifest, {
          image: this.driver.image,
          arch: this.state.guestArch,
          format: this.state.runtimeImageFormat,
        })
      ) {
        if (installedState) {
          this.patch({
            installedImageVersion: installedState.version,
            installedImageSha256: installedState.sha256,
          });
        }
        restoreOrIdle('up_to_date');
        return;
      }

      const expectedSha = remoteManifest.sha256?.trim().toLowerCase() || '';
      if (!expectedSha || this.failedStagedImportSha256s.has(expectedSha)) {
        // Never stage an archive without a cryptographic SHA-256 digest,
        // and avoid immediately re-staging a digest whose import already failed.
        restoreOrIdle('idle');
        return;
      }

      const existingStaged = this.readMatchingStagedUpdateState(
        this.driver.image,
        this.state.guestArch,
        this.state.runtimeImageFormat,
      );
      if (existingStaged && existingStaged.sha256 === expectedSha) {
        this.patch({
          backgroundUpdateStatus: 'staged',
          stagedUpdateReady: true,
          stagedUpdateVersion: existingStaged.version,
          stagedUpdateSha256: existingStaged.sha256,
        });
        return;
      }

      const mirrors = (remoteManifest.mirrors ?? [])
        .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        .map((u) => u.trim());
      const primary = remoteManifest.url?.trim() || '';
      const rawUrls =
        opts.cnMirror && mirrors.length > 0 ? [...mirrors, primary] : [primary, ...mirrors];
      const candidateUrls = Array.from(
        new Set(rawUrls.filter((u) => u.length > 0 && this.validateDownloadUrl(u))),
      );
      if (candidateUrls.length === 0) {
        restoreOrIdle('idle');
        return;
      }

      try {
        mkdirSync(this.cacheDir, { recursive: true });
      } catch {
        restoreOrIdle('error');
        return;
      }

      const targetArch = remoteManifest.arch || this.state.guestArch;
      const targetFormat = remoteManifest.format ?? this.state.runtimeImageFormat;
      const stem = sanitizeFileStem(`${remoteManifest.image || this.driver.image}-${targetArch}`);
      const isVhdx =
        targetFormat === 'wsl-vhdx' || /\.vhdx(?:\.(?:gz|zst))?($|\?)/i.test(remoteManifest.url);
      const compression = resolveArchiveCompression(remoteManifest.url, remoteManifest.compression);
      const ext = archiveExtensionForCompression(compression, isVhdx);
      const stagedFilename = `${stem}.staged.${ext}`;
      const stagedPath = join(this.cacheDir, stagedFilename);
      const partPath = `${stagedPath}.part`;
      const chunksMetaPath = `${partPath}.chunks.json`;
      const supportsGzipArchive = Boolean(this.driver.supportsGzipArchive);
      const supportsZstdArchive = Boolean(this.driver.supportsZstdArchive);

      // Disk space preflight before downloading a background update
      if (remoteManifest.sizeBytes && remoteManifest.sizeBytes > 0) {
        try {
          const fsStats = statfsSync(this.cacheDir);
          const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
          const existingPartBytes = existsSync(partPath) ? statSync(partPath).size : 0;
          const requiredBytes = computeRuntimeDiskPreflightBytes({
            sizeBytes: remoteManifest.sizeBytes,
            uncompressedSizeBytes: remoteManifest.uncompressedSizeBytes,
            format: targetFormat,
            compression,
            supportsGzipArchive,
            supportsZstdArchive,
            upgradingExistingImage: true,
            runtimeEngine: this.state.runtimeEngine,
            existingPartBytes,
          });
          if (Number.isFinite(freeBytes) && freeBytes > 0 && requiredBytes > freeBytes) {
            restoreOrIdle('error');
            return;
          }
        } catch {
          // Ignore statfs failures on virtual/unsupported filesystems
        }
      }

      if (isBgStale()) return;
      this.patch({ backgroundUpdateStatus: 'downloading' });

      let downloaded = false;
      let inlineSha256: string | undefined;
      let inlineDownloadedBytes = 0;
      const MAX_URL_AUTO_RESUMES = 4;
      for (const url of candidateUrls) {
        if (isBgStale()) return;
        for (let attempt = 1; attempt <= MAX_URL_AUTO_RESUMES; attempt += 1) {
          if (isBgStale()) return;
          const beforeBytes = readPartProgressBytes(partPath, chunksMetaPath);
          try {
            inlineSha256 = undefined;
            inlineDownloadedBytes = 0;
            const parallelRes = await downloadParallelRanges({
              url,
              destPath: partPath,
              fetchFn: this.fetchFn,
              stallTimeoutMs: this.stallTimeoutMs,
              signal,
              expectedSizeBytes: remoteManifest.sizeBytes ?? 0,
              minParallelBytes: 16 * 1024 * 1024,
              chunkSizeBytes: 8 * 1024 * 1024,
              concurrency: 6,
              maxChunkRetries: 6,
              matchUrlInMeta: false,
              validateRedirectUrl: this.validateDownloadUrl,
              maxRedirects: 5,
            });
            if (parallelRes.completed) {
              inlineSha256 = parallelRes.sha256;
              inlineDownloadedBytes = parallelRes.downloadedBytes;
            } else {
              const res = await downloadSingleStream({
                url,
                destPath: partPath,
                fetchFn: this.fetchFn,
                stallTimeoutMs: this.stallTimeoutMs,
                signal,
                expectedSizeBytes: remoteManifest.sizeBytes ?? 0,
                resume: true,
                validateRedirectUrl: this.validateDownloadUrl,
                maxRedirects: 5,
              });
              if (res.totalBytes > 0 && res.downloadedBytes < res.totalBytes) {
                throw new Error(`Incomplete background download (${res.downloadedBytes}/${res.totalBytes})`);
              }
              inlineSha256 = res.sha256;
              inlineDownloadedBytes = res.downloadedBytes;
            }
            downloaded = true;
            break;
          } catch {
            if (isBgStale()) return;
            const afterBytes = readPartProgressBytes(partPath, chunksMetaPath);
            const madeProgress = afterBytes > beforeBytes;
            if (
              attempt < MAX_URL_AUTO_RESUMES &&
              (madeProgress || (candidateUrls.length === 1 && attempt === 1))
            ) {
              await new Promise((r) => setTimeout(r, 400 * attempt));
              continue;
            }
            break;
          }
        }
        if (downloaded) break;
      }

      if (isBgStale()) return;
      if (!downloaded) {
        restoreOrIdle('error');
        return;
      }

      this.patch({ backgroundUpdateStatus: 'verifying' });
      let actualSha = '';
      try {
        if (inlineSha256 && statSync(partPath).size === inlineDownloadedBytes) {
          actualSha = inlineSha256;
        } else {
          actualSha = (await computeFileSha256(partPath)).toLowerCase();
        }
      } catch {
        actualSha = '';
      }
      if (isBgStale()) return;

      if (!actualSha || actualSha !== expectedSha) {
        try {
          rmSync(partPath, { force: true });
          rmSync(chunksMetaPath, { force: true });
        } catch {
          // Ignore cleanup failure
        }
        restoreOrIdle('error');
        return;
      }

      // Atomically promote verified .part file to staged archive and write metadata
      const previousArchiveFilename = existingStaged?.archiveFilename ?? null;
      await renameFileWithRetry(partPath, stagedPath);
      try {
        await removeFileWithRetry(chunksMetaPath);
      } catch {
        // Ignore cleanup failure
      }

      const stagedRecord: StagedRuntimeUpdateState = {
        image: remoteManifest.image || this.driver.image,
        arch: targetArch,
        format: targetFormat,
        version: remoteManifest.version?.trim() || null,
        sha256: expectedSha,
        archiveFilename: stagedFilename,
        sizeBytes: remoteManifest.sizeBytes ?? statSync(stagedPath).size,
        ...(remoteManifest.uncompressedSizeBytes
          ? { uncompressedSizeBytes: remoteManifest.uncompressedSizeBytes }
          : {}),
        compression,
        stagedAt: new Date().toISOString(),
      };
      this.writeStagedUpdateState(stagedRecord);

      if (previousArchiveFilename && previousArchiveFilename !== stagedFilename) {
        try {
          rmSync(join(this.cacheDir, previousArchiveFilename), { force: true });
        } catch {
          // Ignore cleanup failure
        }
      }

      if (isBgStale()) return;
      this.patch({
        backgroundUpdateStatus: 'staged',
        stagedUpdateReady: true,
        stagedUpdateVersion: stagedRecord.version,
        stagedUpdateSha256: stagedRecord.sha256,
      });
    } catch {
      restoreOrIdle('error');
    }
  }
}
