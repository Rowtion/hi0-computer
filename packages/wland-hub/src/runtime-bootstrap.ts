import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open as fsOpen } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import {
  getDefaultGuestArch,
  getHostPlatform,
  type GuestArch,
  type HostPlatform,
  type VmRuntimeKind,
} from './platform.js';
import type { EngineDiagnostics } from './vm-driver.js';

export type RuntimeBootstrapPhase =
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

export type RuntimeBootstrapErrorCode =
  | 'CONTAINER_CLI_MISSING'
  | 'ENGINE_START_FAILED'
  | 'MANIFEST_FETCH_FAILED'
  | 'DOWNLOAD_FAILED'
  | 'CHECKSUM_MISMATCH'
  | 'IMPORT_FAILED'
  | 'VM_START_FAILED';

export interface RuntimeImageManifest {
  image: string;
  arch?: string;
  format?: 'oci' | 'wsl-rootfs';
  version?: string;
  url: string;
  mirrors?: string[];
  sizeBytes?: number;
  sha256?: string;
  compression?: 'none' | 'gzip';
  createdAt?: string;
  platforms?: Record<string, Partial<RuntimeImageManifest>>;
}

export interface RuntimeBootstrapSnapshot {
  phase: RuntimeBootstrapPhase;
  image: string;
  ready: boolean;
  hostPlatform: HostPlatform;
  hostArch: string;
  runtimeEngine: VmRuntimeKind;
  runtimeImageFormat: 'oci' | 'wsl-rootfs';
  guestArch: GuestArch;
  needsReboot: boolean;
  containerCliInstalled: boolean | null;
  imagePresent: boolean | null;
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
  updatedAt: number;
}

export interface InstalledRuntimeImageState {
  image: string;
  arch: string;
  format: 'oci' | 'wsl-rootfs';
  version: string | null;
  sha256: string | null;
  importedAt: string;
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
  readonly imageFormat?: 'oci' | 'wsl-rootfs';
  checkContainerCli(): Promise<boolean>;
  getEngineDiagnostics?(): Promise<EngineDiagnostics>;
  ensureSystemStarted(): Promise<void>;
  hasImage(imageRef?: string): Promise<boolean>;
  loadImageArchive(tarPath: string): Promise<void>;
  ensureRunning(): Promise<{ vmRunning: boolean; waylandReady: boolean }>;
  /** Optional reset hook used after upgrading an existing local runtime image so the running container is recreated. */
  reset?(): Promise<{ vmRunning: boolean; waylandReady: boolean }>;
}

export interface RuntimeBootstrapManagerOptions {
  driver: RuntimeBootstrapDriver;
  cacheDir: string;
  /** Default public Cloudflare R2 manifest URL (override via HI0_RUNTIME_MANIFEST_URL). */
  manifestUrl?: string;
  /** Optional direct archive URL (skips manifest fetch; override via HI0_RUNTIME_TARBALL_URL). */
  directTarballUrl?: string;
  /** Optional expected SHA-256 when using directTarballUrl. */
  directTarballSha256?: string;
  /** Optional custom fetch implementation for unit tests. */
  fetchFn?: typeof fetch;
  /** Optional download idle-stall timeout in ms (defaults to 30000ms). */
  stallTimeoutMs?: number;
  /** Whether to check remote manifest freshness when a local image already exists (offline-safe). */
  checkRemoteFreshness?: boolean;
  /** Timeout in ms for offline-safe remote manifest freshness check (defaults to 5000ms). */
  freshnessCheckTimeoutMs?: number;
  /** Optional status change listener for logging / push events. */
  onChange?: (snapshot: RuntimeBootstrapSnapshot) => void;
}

export const DEFAULT_RUNTIME_MANIFEST_URL = 'https://dl.hi0.app/runtime/v1/manifest.json';
export const RUNTIME_IMAGE_STATE_FILENAME = 'runtime-image-state.json';
export const MIN_RECOMMENDED_RUNTIME_VERSION = '1.1.0';
export const APPLE_CONTAINER_RELEASES_URL = 'https://github.com/apple/container/releases';
export const WSL2_INSTALL_DOCS_URL = 'https://learn.microsoft.com/windows/wsl/install';
export const DOCKER_DOWNLOAD_URL = 'https://www.docker.com/products/docker-desktop/';
export const PODMAN_DOWNLOAD_URL = 'https://podman-desktop.io/';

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

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise());
    stream.on('error', rejectPromise);
  });
  return hash.digest('hex');
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = header.match(/\/(\d+)$/);
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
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
  expected: { image: string; arch: string; format: 'oci' | 'wsl-rootfs' },
  minVersionWithoutMarker: string = MIN_RECOMMENDED_RUNTIME_VERSION,
): boolean {
  const remoteVer = remote.version?.trim() || '';
  const remoteSha = remote.sha256?.trim().toLowerCase() || '';

  if (
    installed &&
    installed.image === expected.image &&
    installed.arch === expected.arch &&
    installed.format === expected.format
  ) {
    const installedVer = installed.version?.trim() || '';
    const installedSha = installed.sha256?.trim().toLowerCase() || '';
    if (remoteVer && installedVer && compareRuntimeVersions(remoteVer, installedVer) < 0) {
      return false;
    }
    if (remoteSha && installedSha) {
      return remoteSha !== installedSha;
    }
    if (remoteVer && installedVer) {
      return compareRuntimeVersions(remoteVer, installedVer) > 0;
    }
    if (remoteSha && !installedSha && remoteVer && compareRuntimeVersions(remoteVer, minVersionWithoutMarker) >= 0) {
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

export class RuntimeBootstrapManager {
  private readonly driver: RuntimeBootstrapDriver;
  private readonly cacheDir: string;
  private readonly defaultManifestUrl: string;
  private readonly directTarballUrl?: string;
  private readonly directTarballSha256?: string;
  private readonly fetchFn: typeof fetch;
  private readonly stallTimeoutMs: number;
  private readonly checkRemoteFreshness: boolean;
  private readonly freshnessCheckTimeoutMs: number;
  private readonly onChange?: (snapshot: RuntimeBootstrapSnapshot) => void;

  private state: RuntimeBootstrapSnapshot;
  private inflight: Promise<RuntimeBootstrapSnapshot> | null = null;
  private activeAbortController: AbortController | null = null;
  private runGeneration = 0;
  private vmReconfiguring = false;

  constructor(options: RuntimeBootstrapManagerOptions) {
    this.driver = options.driver;
    this.cacheDir = options.cacheDir;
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
    this.fetchFn = options.fetchFn ?? fetch;
    this.stallTimeoutMs =
      typeof options.stallTimeoutMs === 'number' && options.stallTimeoutMs > 0
        ? options.stallTimeoutMs
        : 30_000;
    const isNodeTestRunner =
      process.execArgv.includes('--test') || Boolean(process.env.NODE_TEST_CONTEXT);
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
      this.driver.runtime ?? (hostPlatform === 'win32' ? 'wsl2' : 'apple-container');
    const runtimeImageFormat: 'oci' | 'wsl-rootfs' =
      this.driver.imageFormat ?? (runtimeEngine === 'wsl2' ? 'wsl-rootfs' : 'oci');
    const guestArch: GuestArch = this.driver.guestArch ?? getDefaultGuestArch();
    const persistedImageState = this.readInstalledImageState();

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
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      etaSec: null,
      sourceUrl: null,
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
      updatedAt: Date.now(),
    };
  }

  getSnapshot(): RuntimeBootstrapSnapshot {
    return { ...this.state };
  }

  getImageStatePath(): string {
    return join(this.cacheDir, RUNTIME_IMAGE_STATE_FILENAME);
  }

  readInstalledImageState(): InstalledRuntimeImageState | null {
    const statePath = this.getImageStatePath();
    if (!existsSync(statePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<InstalledRuntimeImageState>;
      if (
        typeof parsed.image !== 'string' ||
        typeof parsed.arch !== 'string' ||
        (parsed.format !== 'oci' && parsed.format !== 'wsl-rootfs')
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

  private patch(updates: Partial<RuntimeBootstrapSnapshot>): void {
    this.state = {
      ...this.state,
      ...updates,
      updatedAt: Date.now(),
    };
    this.onChange?.(this.getSnapshot());
  }

  cancel(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort(new Error('Bootstrap cancelled'));
      this.activeAbortController = null;
    }
  }

  setVmReconfiguring(active: boolean): void {
    this.vmReconfiguring = active;
    if (active && this.state.phase === 'ready') {
      this.patch({
        phase: 'starting_vm',
        ready: false,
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
    this.cancel();
    this.runGeneration += 1;
    this.vmReconfiguring = false;
    this.patch({
      phase: 'idle',
      ready: false,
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
    });
    return this.getSnapshot();
  }

  reconcileVmStatus(vmStatus: { vmRunning: boolean; waylandReady: boolean }): void {
    if (this.inflight || this.vmReconfiguring) return;
    if (
      vmStatus.vmRunning &&
      vmStatus.waylandReady &&
      (this.state.phase === 'starting_vm' ||
        (this.state.phase === 'error' && this.state.errorCode === 'VM_START_FAILED'))
    ) {
      this.patch({
        phase: 'ready',
        ready: true,
        imagePresent: true,
        percent: 100,
        error: null,
        errorCode: null,
        canRetry: false,
      });
      return;
    }
    if (this.state.phase === 'ready' && (!vmStatus.vmRunning || !vmStatus.waylandReady)) {
      this.patch({
        phase: 'error',
        ready: false,
        error: vmStatus.vmRunning
          ? '隔离桌面显示服务暂时离线，请点击重试恢复。'
          : '隔离容器已意外停止，请点击重试恢复。',
        errorCode: 'VM_START_FAILED',
        canRetry: true,
      });
    }
  }

  async start(opts: RuntimeBootstrapStartOptions = {}): Promise<RuntimeBootstrapSnapshot> {
    if (this.inflight) {
      if (!opts.forceRetry) {
        return this.inflight;
      }
      // Abort a stalled/active run before starting a fresh retry
      this.cancel();
      await this.inflight.catch(() => undefined);
    }
    if (this.state.phase === 'ready' && !opts.forceRetry) {
      return this.getSnapshot();
    }
    const gen = ++this.runGeneration;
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

    // 1. Check container/VM engine availability
    const diag: EngineDiagnostics = this.driver.getEngineDiagnostics
      ? await this.driver.getEngineDiagnostics()
      : { available: await this.driver.checkContainerCli() };
    const hasCli = diag.available;
    if (isStale()) return this.getSnapshot();
    const engineLabel = engineDisplayName(this.state.runtimeEngine);
    this.patch({ containerCliInstalled: hasCli, needsReboot: Boolean(diag.needsReboot) });
    if (!hasCli) {
      this.patch({
        phase: 'need_container_cli',
        error: diag.message || `未检测到 ${engineLabel} 隔离引擎，请先安装后再继续。`,
        errorCode: 'CONTAINER_CLI_MISSING',
        canRetry: true,
      });
      return this.getSnapshot();
    }

    // 2. Ensure container/VM engine is started & initialized
    this.patch({ phase: 'starting_engine' });
    try {
      await this.driver.ensureSystemStarted();
    } catch (err) {
      this.patch({
        phase: 'error',
        error: `启动 ${engineLabel} 引擎失败：${(err as Error).message}`,
        errorCode: 'ENGINE_START_FAILED',
        canRetry: true,
      });
      return this.getSnapshot();
    }
    if (isStale()) return this.getSnapshot();

    // 3. Check local image presence & offline-safe remote manifest freshness
    const imageExists = await this.driver.hasImage(this.driver.image);
    if (isStale()) return this.getSnapshot();
    this.patch({ imagePresent: imageExists });

    let preFetchedManifest: RuntimeImageManifest | null = null;
    let needsImageImport = !imageExists;
    let upgradingExistingImage = false;

    if (imageExists && this.checkRemoteFreshness && !this.directTarballUrl) {
      const installedState = this.readInstalledImageState();
      try {
        const remoteManifest = await this.resolveManifest(
          opts,
          signal,
          this.freshnessCheckTimeoutMs,
        );
        if (isStale()) return this.getSnapshot();
        if (
          isRuntimeImageOutdated(installedState, remoteManifest, {
            image: this.driver.image,
            arch: this.state.guestArch,
            format: this.state.runtimeImageFormat,
          })
        ) {
          preFetchedManifest = remoteManifest;
          needsImageImport = true;
          upgradingExistingImage = true;
        } else if (installedState) {
          this.patch({
            installedImageVersion: installedState.version,
            installedImageSha256: installedState.sha256,
          });
        }
      } catch {
        // Offline-safe: if remote manifest is unreachable and local image exists, boot local image.
      }
    }

    if (needsImageImport) {
      // 4. Resolve manifest & download runtime archive with HTTP Range resume
      let manifest: RuntimeImageManifest;
      if (preFetchedManifest) {
        manifest = preFetchedManifest;
      } else {
        try {
          manifest = await this.resolveManifest(opts, signal);
        } catch (err) {
          if (isStale()) return this.getSnapshot();
          this.patch({
            phase: 'error',
            error: `无法获取运行环境清单：${(err as Error).message}`,
            errorCode: 'MANIFEST_FETCH_FAILED',
            canRetry: true,
          });
          return this.getSnapshot();
        }
      }
      if (isStale()) return this.getSnapshot();

      const mirrors = (manifest.mirrors ?? []).filter(
        (u): u is string => typeof u === 'string' && u.trim().length > 0,
      );
      const primary = manifest.url?.trim() || '';
      const rawUrls = opts.cnMirror && mirrors.length > 0 ? [...mirrors, primary] : [primary, ...mirrors];
      const candidateUrls = Array.from(new Set(rawUrls.filter((u) => u.length > 0)));
      if (candidateUrls.length === 0) {
        this.patch({
          phase: 'error',
          error: '运行环境清单中缺少有效下载地址。',
          errorCode: 'MANIFEST_FETCH_FAILED',
          canRetry: true,
        });
        return this.getSnapshot();
      }

      mkdirSync(this.cacheDir, { recursive: true });
      const stem = sanitizeFileStem(`${manifest.image || this.driver.image}-${manifest.arch || 'arm64'}`);
      const isGzip =
        manifest.compression === 'gzip' ||
        /\.tar\.gz($|\?)/i.test(manifest.url) ||
        /\.tgz($|\?)/i.test(manifest.url);
      const partPath = join(this.cacheDir, `${stem}.${isGzip ? 'tar.gz' : 'tar'}.part`);
      const tarPath = join(this.cacheDir, `${stem}.tar`);

      // Disk space preflight before downloading a multi-hundred-MB archive
      if (manifest.sizeBytes && manifest.sizeBytes > 0) {
        try {
          const fsStats = statfsSync(this.cacheDir);
          const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
          const existingPartBytes = existsSync(partPath) ? statSync(partPath).size : 0;
          const requiredBytes = Math.round(manifest.sizeBytes * (isGzip ? 2.5 : 1.3)) - existingPartBytes;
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

      const readPartProgressBytes = (): number => {
        const metaPath = `${partPath}.chunks.json`;
        if (existsSync(metaPath)) {
          try {
            const saved = JSON.parse(readFileSync(metaPath, 'utf8')) as {
              totalBytes?: number;
              chunkSize?: number;
              done?: number[];
            };
            if (
              typeof saved.totalBytes === 'number' &&
              saved.totalBytes > 0 &&
              typeof saved.chunkSize === 'number' &&
              saved.chunkSize > 0 &&
              Array.isArray(saved.done)
            ) {
              let bytes = 0;
              for (const idx of saved.done) {
                if (Number.isInteger(idx) && idx >= 0) {
                  const start = idx * saved.chunkSize;
                  const end = Math.min(saved.totalBytes - 1, start + saved.chunkSize - 1);
                  if (end >= start) bytes += end - start + 1;
                }
              }
              return bytes;
            }
          } catch {
            // Fall back to raw file size below
          }
        }
        return existsSync(partPath) ? statSync(partPath).size : 0;
      };

      let downloaded = false;
      let lastDownloadError: Error | null = null;
      const MAX_URL_AUTO_RESUMES = 4;
      for (const url of candidateUrls) {
        if (isStale()) return this.getSnapshot();
        for (let attempt = 1; attempt <= MAX_URL_AUTO_RESUMES; attempt += 1) {
          if (isStale() || signal.aborted) break;
          const beforeBytes = readPartProgressBytes();
          try {
            const usedParallel = await this.tryDownloadParallel(url, partPath, manifest.sizeBytes ?? 0, signal);
            if (!usedParallel) {
              await this.downloadWithResume(url, partPath, manifest.sizeBytes ?? 0, signal);
            }
            downloaded = true;
            break;
          } catch (err) {
            lastDownloadError = err as Error;
            if (signal.aborted || isStale()) break;
            const afterBytes = readPartProgressBytes();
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
      if (manifest.sha256 && manifest.sha256.trim().length > 0) {
        this.patch({ phase: 'verifying', speedBps: 0, etaSec: null });
        const actualSha = (await computeFileSha256(partPath)).toLowerCase();
        const expectedSha = manifest.sha256.trim().toLowerCase();
        if (actualSha !== expectedSha) {
          try {
            rmSync(partPath, { force: true });
          } catch {
            // Ignore cleanup failure
          }
          this.patch({
            phase: 'error',
            downloadedBytes: 0,
            percent: 0,
            error: '镜像完整性校验失败（SHA-256 不匹配），已清除损坏缓存，请点击重试。',
            errorCode: 'CHECKSUM_MISMATCH',
            canRetry: true,
          });
          return this.getSnapshot();
        }
      }

      // 6. Decompress (if gzip) & import into Apple container image store
      this.patch({ phase: 'importing', speedBps: 0, etaSec: null, percent: 100 });
      let importInputPath = partPath;
      let createdDecompressedTar = false;
      try {
        if (isGzip) {
          await pipeline(createReadStream(partPath), createGunzip(), createWriteStream(tarPath));
          importInputPath = tarPath;
          createdDecompressedTar = true;
        }
        await this.driver.loadImageArchive(importInputPath);
        const persisted = this.writeInstalledImageState(manifest);
        this.patch({
          imagePresent: true,
          installedImageVersion: persisted.version,
          installedImageSha256: persisted.sha256,
        });
      } catch (err) {
        this.patch({
          phase: 'error',
          error: `导入隔离桌面镜像失败：${(err as Error).message}`,
          errorCode: 'IMPORT_FAILED',
          canRetry: true,
        });
        return this.getSnapshot();
      } finally {
        if (createdDecompressedTar) {
          try {
            rmSync(tarPath, { force: true });
          } catch {
            // Ignore
          }
        }
        if (this.state.imagePresent) {
          try {
            rmSync(partPath, { force: true });
          } catch {
            // Ignore
          }
        }
      }
    }

    if (isStale()) return this.getSnapshot();

    // 7. Boot isolated micro-VM and wait for Wayland display readiness
    //    When upgrading an existing image in place, recreate the container via reset() if supported.
    this.patch({ phase: 'starting_vm', speedBps: 0, etaSec: null });
    try {
      const vmStatus =
        upgradingExistingImage && this.driver.reset
          ? await this.driver.reset()
          : await this.driver.ensureRunning();
      if (!vmStatus.vmRunning) {
        throw new Error('容器未能进入运行态');
      }
      if (!vmStatus.waylandReady) {
        throw new Error('隔离桌面显示服务尚未就绪，请点击重试');
      }
      this.patch({
        phase: 'ready',
        ready: true,
        imagePresent: true,
        percent: 100,
        error: null,
        errorCode: null,
        canRetry: false,
      });
      return this.getSnapshot();
    } catch (err) {
      this.patch({
        phase: 'error',
        error: `启动隔离桌面失败：${(err as Error).message}`,
        errorCode: 'VM_START_FAILED',
        canRetry: true,
      });
      return this.getSnapshot();
    }
  }

  private async resolveManifest(
    opts: RuntimeBootstrapStartOptions,
    signal: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<RuntimeImageManifest> {
    const targetArch = this.state.guestArch;
    const targetFormat = this.state.runtimeImageFormat;
    if (this.directTarballUrl) {
      return {
        image: this.driver.image,
        arch: targetArch,
        format: targetFormat,
        url: this.directTarballUrl,
        ...(this.directTarballSha256 ? { sha256: this.directTarballSha256 } : {}),
      };
    }

    const manifestUrl = opts.manifestUrl?.trim() || this.defaultManifestUrl;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal =
      typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal]) : signal;
    const res = await this.fetchFn(manifestUrl, {
      headers: { Accept: 'application/json' },
      signal: combinedSignal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} (${manifestUrl})`);
    }
    const parsed = (await res.json()) as Partial<RuntimeImageManifest>;
    let chosen: Partial<RuntimeImageManifest> = parsed;
    if (parsed?.platforms && typeof parsed.platforms === 'object') {
      const candidates = [
        `linux/${targetArch}:${targetFormat}`,
        `${targetArch}:${targetFormat}`,
        `linux/${targetArch}`,
        targetArch,
      ];
      for (const key of candidates) {
        const entry = parsed.platforms[key];
        if (entry && typeof entry.url === 'string' && entry.url.trim().length > 0) {
          chosen = { ...parsed, ...entry };
          break;
        }
      }
    }
    if (!chosen || typeof chosen.url !== 'string' || chosen.url.trim().length === 0) {
      throw new Error(`清单格式无效，缺少 ${targetArch} (${targetFormat}) 对应 url 字段`);
    }
    return {
      image: chosen.image || this.driver.image,
      arch: chosen.arch || targetArch,
      format: chosen.format ?? targetFormat,
      version: chosen.version,
      url: chosen.url.trim(),
      mirrors: Array.isArray(chosen.mirrors) ? chosen.mirrors : [],
      sizeBytes: typeof chosen.sizeBytes === 'number' && chosen.sizeBytes > 0 ? chosen.sizeBytes : undefined,
      sha256: typeof chosen.sha256 === 'string' ? chosen.sha256.trim() : undefined,
      compression: chosen.compression === 'gzip' ? 'gzip' : 'none',
      createdAt: chosen.createdAt,
    };
  }

  /**
   * High-throughput 6-way parallel HTTP Range downloader with per-chunk resume state.
   * Returns true if parallel download succeeded, or false to fall back to single-stream downloadWithResume.
   */
  private async tryDownloadParallel(
    url: string,
    partPath: string,
    manifestSizeBytes: number,
    outerSignal: AbortSignal,
  ): Promise<boolean> {
    const MIN_PARALLEL_BYTES = 16 * 1024 * 1024;
    const CHUNK_SIZE = 8 * 1024 * 1024;
    const CONCURRENCY = 6;
    const MAX_CHUNK_RETRIES = 6;
    const chunkStallTimeoutMs = Math.min(this.stallTimeoutMs, 25_000);

    if (manifestSizeBytes < MIN_PARALLEL_BYTES || outerSignal.aborted) {
      return false;
    }

    // Probe server Range support via HEAD
    let totalBytes = manifestSizeBytes;
    try {
      const headCtrl = new AbortController();
      const headTimer = setTimeout(() => headCtrl.abort(), 8_000);
      const onAbort = () => headCtrl.abort();
      outerSignal.addEventListener('abort', onAbort, { once: true });
      try {
        const headRes = await this.fetchFn(url, { method: 'HEAD', signal: headCtrl.signal });
        if (!headRes.ok) return false;
        const acceptRanges = (headRes.headers.get('accept-ranges') || '').toLowerCase();
        const headerLen = Number(headRes.headers.get('content-length') || 0);
        if (!acceptRanges.includes('bytes')) return false;
        if (headerLen > 0) totalBytes = headerLen;
        if (totalBytes < MIN_PARALLEL_BYTES) return false;
      } finally {
        clearTimeout(headTimer);
        outerSignal.removeEventListener('abort', onAbort);
      }
    } catch {
      return false;
    }

    const totalChunks = Math.ceil(totalBytes / CHUNK_SIZE);
    const metaPath = `${partPath}.chunks.json`;
    const completedSet = new Set<number>();

    if (existsSync(partPath) && existsSync(metaPath)) {
      try {
        const saved = JSON.parse(readFileSync(metaPath, 'utf8')) as {
          totalBytes?: number;
          chunkSize?: number;
          done?: number[];
        };
        if (
          saved.totalBytes === totalBytes &&
          saved.chunkSize === CHUNK_SIZE &&
          Array.isArray(saved.done) &&
          statSync(partPath).size === totalBytes
        ) {
          for (const idx of saved.done) {
            if (Number.isInteger(idx) && idx >= 0 && idx < totalChunks) {
              completedSet.add(idx);
            }
          }
        }
      } catch {
        // Start fresh if metadata is corrupted
      }
    }

    const saveMeta = () => {
      try {
        writeFileSync(
          metaPath,
          JSON.stringify({ totalBytes, chunkSize: CHUNK_SIZE, done: [...completedSet] }),
          'utf8',
        );
      } catch {
        // Non-fatal
      }
    };

    const chunkByteLength = (idx: number) => {
      const start = idx * CHUNK_SIZE;
      const end = Math.min(totalBytes - 1, start + CHUNK_SIZE - 1);
      return end - start + 1;
    };

    let completedBytes = 0;
    for (const idx of completedSet) {
      completedBytes += chunkByteLength(idx);
    }

    if (completedSet.size === totalChunks && existsSync(partPath) && statSync(partPath).size === totalBytes) {
      try {
        rmSync(metaPath, { force: true });
      } catch {
        // Ignore
      }
      this.patch({
        phase: 'downloading',
        sourceUrl: url,
        downloadedBytes: totalBytes,
        totalBytes,
        percent: 100,
        speedBps: 0,
        etaSec: 0,
      });
      return true;
    }

    // Prepare target file sized to totalBytes
    const openExisting = completedSet.size > 0 && existsSync(partPath) && statSync(partPath).size === totalBytes;
    const fh = await fsOpen(partPath, openExisting ? 'r+' : 'w+');
    try {
      if (!openExisting) {
        await fh.truncate(totalBytes);
        completedSet.clear();
        completedBytes = 0;
        saveMeta();
      }

      const pendingChunks: number[] = [];
      for (let i = 0; i < totalChunks; i += 1) {
        if (!completedSet.has(i)) pendingChunks.push(i);
      }

      const inFlightBytes = new Map<number, number>();
      let windowStartMs = Date.now();
      let windowStartBytes = completedBytes;
      let lastEmitMs = 0;

      const emitProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastEmitMs < 160) return;
        let currentTotal = completedBytes;
        for (const v of inFlightBytes.values()) currentTotal += v;
        if (currentTotal > totalBytes) currentTotal = totalBytes;
        const elapsedSec = Math.max(0.05, (now - windowStartMs) / 1000);
        const speedBps = Math.max(0, Math.round((currentTotal - windowStartBytes) / elapsedSec));
        const remaining = totalBytes > currentTotal ? totalBytes - currentTotal : 0;
        const etaSec = speedBps > 0 ? Math.ceil(remaining / speedBps) : null;
        const percent = Math.min(100, Math.round((currentTotal / totalBytes) * 100));
        this.patch({
          phase: 'downloading',
          sourceUrl: url,
          downloadedBytes: currentTotal,
          totalBytes,
          percent,
          speedBps,
          etaSec,
        });
        lastEmitMs = now;
        if (now - windowStartMs >= 3_000) {
          windowStartMs = now;
          windowStartBytes = currentTotal;
        }
      };

      emitProgress(true);

      let cursor = 0;
      let fatalError: Error | null = null;
      const runAbort = new AbortController();
      const onOuterAbort = () => runAbort.abort(outerSignal.reason ?? new Error('Download aborted'));
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });

      const downloadOneChunk = async (chunkIdx: number): Promise<void> => {
        const start = chunkIdx * CHUNK_SIZE;
        const end = Math.min(totalBytes - 1, start + CHUNK_SIZE - 1);
        const expectedLen = end - start + 1;

        for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt += 1) {
          if (runAbort.signal.aborted) throw new Error('下载已取消');
          inFlightBytes.set(chunkIdx, 0);
          const chunkCtrl = new AbortController();
          const onRunAbort = () => chunkCtrl.abort();
          runAbort.signal.addEventListener('abort', onRunAbort, { once: true });
          let stallTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
            chunkCtrl.abort(new Error('分片下载超时'));
          }, chunkStallTimeoutMs);

          try {
            const res = await this.fetchFn(url, {
              headers: { Range: `bytes=${start}-${end}` },
              signal: chunkCtrl.signal,
            });
            if (res.status !== 206 || !res.body) {
              await res.body?.cancel().catch(() => undefined);
              throw new Error(`Range HTTP ${res.status}`);
            }
            const reader = (res.body as ReadableStream<Uint8Array>).getReader();
            let offset = start;
            let written = 0;
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || value.byteLength === 0) continue;
                if (stallTimer) clearTimeout(stallTimer);
                stallTimer = setTimeout(() => {
                  chunkCtrl.abort(new Error('分片数据停滞超时'));
                }, chunkStallTimeoutMs);
                await fh.write(value, 0, value.byteLength, offset);
                offset += value.byteLength;
                written += value.byteLength;
                inFlightBytes.set(chunkIdx, written);
                emitProgress();
              }
            } finally {
              try {
                reader.releaseLock();
              } catch {
                // Ignore
              }
            }
            if (written !== expectedLen) {
              throw new Error(`分片长度不完整 (${written}/${expectedLen})`);
            }
            inFlightBytes.delete(chunkIdx);
            completedSet.add(chunkIdx);
            completedBytes += expectedLen;
            saveMeta();
            emitProgress();
            return;
          } catch (err) {
            inFlightBytes.delete(chunkIdx);
            if (runAbort.signal.aborted || attempt >= MAX_CHUNK_RETRIES) {
              throw err instanceof Error ? err : new Error(String(err));
            }
            await new Promise((r) => setTimeout(r, 350 * attempt));
          } finally {
            if (stallTimer) clearTimeout(stallTimer);
            runAbort.signal.removeEventListener('abort', onRunAbort);
          }
        }
      };

      try {
        const workerCount = Math.min(CONCURRENCY, pendingChunks.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (!fatalError && !runAbort.signal.aborted) {
              const nextPos = cursor;
              if (nextPos >= pendingChunks.length) break;
              cursor += 1;
              const chunkIdx = pendingChunks[nextPos];
              try {
                await downloadOneChunk(chunkIdx);
              } catch (err) {
                if (!fatalError) {
                  fatalError = err instanceof Error ? err : new Error(String(err));
                  runAbort.abort(fatalError);
                }
                break;
              }
            }
          }),
        );
      } finally {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }

      if (fatalError) {
        throw fatalError;
      }

      emitProgress(true);
      try {
        rmSync(metaPath, { force: true });
      } catch {
        // Ignore
      }
      return true;
    } finally {
      await fh.close().catch(() => undefined);
    }
  }

  private async downloadWithResume(
    url: string,
    partPath: string,
    manifestSizeBytes: number,
    outerSignal: AbortSignal,
  ): Promise<void> {
    // If an incomplete parallel-chunk preallocated file exists, reset it before single-stream resume
    // so we never send an invalid Range: bytes=totalBytes- (HTTP 416) or accept sparse uninitialized holes.
    const parallelMetaPath = `${partPath}.chunks.json`;
    if (existsSync(parallelMetaPath)) {
      rmSync(parallelMetaPath, { force: true });
      rmSync(partPath, { force: true });
    }

    let existingBytes = 0;
    if (existsSync(partPath)) {
      const st = statSync(partPath);
      existingBytes = st.size;
      if (manifestSizeBytes > 0 && existingBytes === manifestSizeBytes) {
        this.patch({
          phase: 'downloading',
          sourceUrl: url,
          downloadedBytes: existingBytes,
          totalBytes: manifestSizeBytes,
          percent: 100,
          speedBps: 0,
          etaSec: 0,
        });
        return;
      }
      if (manifestSizeBytes > 0 && existingBytes > manifestSizeBytes) {
        rmSync(partPath, { force: true });
        existingBytes = 0;
      }
    }

    const headers: Record<string, string> = {};
    if (existingBytes > 0) {
      headers.Range = `bytes=${existingBytes}-`;
    }

    this.patch({
      phase: 'downloading',
      sourceUrl: url,
      downloadedBytes: existingBytes,
      totalBytes: manifestSizeBytes,
      percent: manifestSizeBytes > 0 ? Math.min(99, Math.round((existingBytes / manifestSizeBytes) * 100)) : 0,
    });

    const reqController = new AbortController();
    const onOuterAbort = () => reqController.abort(outerSignal.reason ?? new Error('Download aborted'));
    if (outerSignal.aborted) {
      throw new Error('下载已取消');
    }
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });

    let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      reqController.abort(new Error(`连接超时（${Math.round(this.stallTimeoutMs / 1000)}s）`));
    }, this.stallTimeoutMs);

    let res: Response;
    try {
      res = await this.fetchFn(url, { headers, signal: reqController.signal });
      if (res.status === 416 && existingBytes > 0) {
        rmSync(partPath, { force: true });
        existingBytes = 0;
        res = await this.fetchFn(url, { signal: reqController.signal });
      }
    } finally {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    }

    if (!res.ok && res.status !== 206) {
      outerSignal.removeEventListener('abort', onOuterAbort);
      throw new Error(`HTTP ${res.status}`);
    }

    const isPartial = res.status === 206 && existingBytes > 0;
    const writeStartOffset = isPartial ? existingBytes : 0;
    const contentLength = Number(res.headers.get('content-length') || 0);
    const rangeTotal = parseContentRangeTotal(res.headers.get('content-range'));
    const totalBytes =
      rangeTotal ??
      (manifestSizeBytes > 0
        ? manifestSizeBytes
        : contentLength > 0
          ? writeStartOffset + contentLength
          : 0);

    if (!res.body) {
      outerSignal.removeEventListener('abort', onOuterAbort);
      throw new Error('响应流为空');
    }

    const fileStream = createWriteStream(partPath, {
      flags: isPartial ? 'a' : 'w',
      highWaterMark: 1024 * 1024,
    });

    let downloaded = writeStartOffset;
    let windowStartMs = Date.now();
    let windowStartBytes = downloaded;
    let lastEmitMs = 0;

    const nodeReadable = Readable.fromWeb(
      res.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
    );

    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          if (stallTimer) clearTimeout(stallTimer);
          nodeReadable.unpipe(fileStream);
          nodeReadable.destroy();
          fileStream.destroy();
          rejectPromise(err);
        };
        const resetStallTimer = () => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            const timeoutErr = new Error(
              `下载停滞超时（超过 ${Math.round(this.stallTimeoutMs / 1000)}s 未收到数据）`,
            );
            reqController.abort(timeoutErr);
            fail(timeoutErr);
          }, this.stallTimeoutMs);
        };
        const onReqAbort = () => {
          const reason =
            reqController.signal.reason instanceof Error
              ? reqController.signal.reason
              : new Error('下载已中止');
          fail(reason);
        };
        reqController.signal.addEventListener('abort', onReqAbort, { once: true });
        resetStallTimer();

        nodeReadable.on('data', (chunk: Buffer | Uint8Array) => {
          resetStallTimer();
          downloaded += chunk.byteLength;
          const now = Date.now();
          if (now - lastEmitMs >= 160 || (totalBytes > 0 && downloaded >= totalBytes)) {
            const elapsedSec = Math.max(0.05, (now - windowStartMs) / 1000);
            const speedBps = Math.round((downloaded - windowStartBytes) / elapsedSec);
            const remaining = totalBytes > downloaded ? totalBytes - downloaded : 0;
            const etaSec = speedBps > 0 && totalBytes > 0 ? Math.ceil(remaining / speedBps) : null;
            const percent =
              totalBytes > 0 ? Math.min(100, Math.round((downloaded / totalBytes) * 100)) : 0;
            this.patch({
              downloadedBytes: downloaded,
              totalBytes,
              percent,
              speedBps,
              etaSec,
            });
            lastEmitMs = now;
            if (now - windowStartMs >= 3_000) {
              windowStartMs = now;
              windowStartBytes = downloaded;
            }
          }
        });
        nodeReadable.on('error', (err) => fail(err as Error));
        fileStream.on('error', (err) => fail(err as Error));
        fileStream.on('finish', () => {
          if (settled) return;
          settled = true;
          if (stallTimer) clearTimeout(stallTimer);
          reqController.signal.removeEventListener('abort', onReqAbort);
          resolvePromise();
        });
        nodeReadable.pipe(fileStream);
      });
    } catch (err) {
      nodeReadable.destroy();
      fileStream.destroy();
      throw err;
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      outerSignal.removeEventListener('abort', onOuterAbort);
    }

    if (totalBytes > 0 && downloaded < totalBytes) {
      throw new Error(`下载未完成（${downloaded}/${totalBytes} 字节）`);
    }

    this.patch({
      downloadedBytes: downloaded,
      totalBytes: totalBytes || downloaded,
      percent: 100,
      speedBps: 0,
      etaSec: 0,
    });
  }
}
