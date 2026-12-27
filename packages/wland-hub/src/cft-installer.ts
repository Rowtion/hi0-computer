import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import {
  computeFileSha256,
  downloadParallelRanges,
  downloadSingleStream,
  type DownloadProgressInfo,
} from './download-manager.js';
import { proxyFetch } from './proxy-fetch.js';

const execFileAsync = promisify(execFile);

export type CftPlatform =
  | 'mac-arm64'
  | 'mac-x64'
  | 'win64'
  | 'win32'
  | 'linux64'
  | 'linux-arm64';

export const CFT_PINNED_VERSION = '159.0.8154.107';
export const CFT_UPSTREAM_BASE_URL = 'https://storage.googleapis.com/chrome-for-testing-public';
export const CFT_FALLBACK_MIRROR_BASE_URL = 'https://cdn.npmmirror.com/binaries/chrome-for-testing';

/**
 * Official Google Chrome for Testing SHA-256 digests for `CFT_PINNED_VERSION`.
 * Every download (from Google official storage or public fallback mirror) is strictly
 * SHA-256 verified before extraction so third-party mirrors can never serve tampered bytes.
 */
export const CFT_EXPECTED_SHA256: Readonly<Record<CftPlatform, string>> = {
  'mac-arm64': 'fc62ec5f509e67da3e354f9ca1b65621965120fb7aa4dfa7e40521586b18351a',
  'mac-x64': '922ce038d97d8280ec79fe32cd64c96177673ec1633350345d68a2cc733a9ebf',
  win64: '7eac7362d6c9208bcc0add657aa0ea3db41d04f053c8315fed47e0fd36503b99',
  win32: '0752bcda494b115701c7a3116c07cb2adf3098e411f5a1273c03ca2741ea92b8',
  linux64: '76051ef38b0273029d6593f9a6667e626dc7b7ae1651d036c62986782777bc6c',
  'linux-arm64': '622b5569caf0799a88ce7bea5c962c885f2bf61f9519d2e51dae33c9a9f5b2d4',
};

export type CftInstallPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'ready'
  | 'error';

export interface CftInstallSnapshot {
  phase: CftInstallPhase;
  version: string;
  cftPlatform: CftPlatform | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  sourceUrl: string | null;
  binaryPath: string | null;
  error: string | null;
  updatedAt: number;
}

export interface CftInstallerLike {
  getSnapshot(): CftInstallSnapshot;
  getInstalledBinaryPath(): string | null;
  ensureInstalled(): Promise<CftInstallSnapshot>;
}

export interface CftInstallerOptions {
  cacheDir?: string;
  version?: string;
  /** Optional enterprise/private mirror override tried before Google official storage. */
  customMirrorBaseUrl?: string | null;
  upstreamBaseUrl?: string;
  /** Public community fallback mirror (defaults to npmmirror; pass `null` to disable). */
  fallbackMirrorBaseUrl?: string | null;
  expectedSha256ByPlatform?: Partial<Record<CftPlatform, string>>;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fetchFn?: typeof fetch;
  extractZipFn?: (zipPath: string, destDir: string, platform: NodeJS.Platform) => Promise<void>;
  stallTimeoutMs?: number;
  minParallelBytes?: number;
  chunkSizeBytes?: number;
  parallelConcurrency?: number;
}

export function isCftAutoInstallDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.HI0_CFT_AUTO_INSTALL?.trim().toLowerCase();
  return raw === '0' || raw === 'false' || raw === 'off' || raw === 'no';
}

export function resolveCftPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): CftPlatform | null {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'mac-arm64' : arch === 'x64' ? 'mac-x64' : null;
  }
  if (platform === 'win32') {
    if (arch === 'ia32') return 'win32';
    if (arch === 'x64' || arch === 'arm64') return 'win64';
    return null;
  }
  if (platform === 'linux') {
    if (arch === 'arm64') return 'linux-arm64';
    if (arch === 'x64') return 'linux64';
    return null;
  }
  return null;
}

export function resolveCftRelativeBinaryPath(cftPlatform: CftPlatform): readonly string[] {
  switch (cftPlatform) {
    case 'mac-arm64':
      return [
        'chrome-mac-arm64',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing',
      ];
    case 'mac-x64':
      return [
        'chrome-mac-x64',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing',
      ];
    case 'win64':
      return ['chrome-win64', 'chrome.exe'];
    case 'win32':
      return ['chrome-win32', 'chrome.exe'];
    case 'linux64':
      return ['chrome-linux64', 'chrome'];
    case 'linux-arm64':
      return ['chrome-linux-arm64', 'chrome'];
  }
}

export function resolveDefaultCftCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
): string {
  const override = env.HI0_CFT_CACHE_DIR?.trim();
  if (override) return override;
  if (platform === 'win32') {
    const localAppData =
      env.LOCALAPPDATA?.trim() ||
      env.LocalAppData?.trim() ||
      win32.join(homeDir, 'AppData', 'Local');
    return win32.join(localAppData, 'Hi0', 'runtime', 'cft');
  }
  return posix.join(homeDir, '.hi0', 'runtime', 'cft');
}

export function buildCftInstallDir(
  cacheDir: string,
  version: string,
  cftPlatform: CftPlatform,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathImpl = platform === 'win32' ? win32 : posix;
  return pathImpl.join(cacheDir, version, cftPlatform);
}

export function buildCftBinaryPath(
  cacheDir: string,
  version: string,
  cftPlatform: CftPlatform,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathImpl = platform === 'win32' ? win32 : posix;
  return pathImpl.join(
    buildCftInstallDir(cacheDir, version, cftPlatform, platform),
    ...resolveCftRelativeBinaryPath(cftPlatform),
  );
}

export function buildCftDownloadUrls(options: {
  version: string;
  cftPlatform: CftPlatform;
  customMirrorBaseUrl?: string | null;
  upstreamBaseUrl?: string;
  fallbackMirrorBaseUrl?: string | null;
}): string[] {
  const filename = `chrome-${options.cftPlatform}.zip`;
  const urls: string[] = [];
  const pushUrl = (base: string | null | undefined) => {
    const clean = typeof base === 'string' ? base.trim().replace(/\/+$/, '') : '';
    if (!clean) return;
    const candidate = `${clean}/${options.version}/${options.cftPlatform}/${filename}`;
    if (!urls.includes(candidate)) {
      urls.push(candidate);
    }
  };
  // 1. Optional enterprise/private mirror explicitly configured via HI0_CFT_MIRROR_URL
  pushUrl(options.customMirrorBaseUrl);
  // 2. Official Google Storage bucket (primary — Hi0 never hosts or redistributes CfT binaries)
  pushUrl(options.upstreamBaseUrl ?? CFT_UPSTREAM_BASE_URL);
  // 3. Public CN community mirror fallback (strictly SHA-256 verified against Google official digest)
  const fallback =
    options.fallbackMirrorBaseUrl === undefined
      ? CFT_FALLBACK_MIRROR_BASE_URL
      : options.fallbackMirrorBaseUrl;
  pushUrl(fallback);
  return urls;
}

export function resolveInstalledCftBinary(options?: {
  cacheDir?: string;
  version?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  existsSyncImpl?: (p: string) => boolean;
}): { path: string; version: string; cftPlatform: CftPlatform } | null {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const env = options?.env ?? process.env;
  const cftPlatform = resolveCftPlatform(platform, arch);
  if (!cftPlatform) return null;
  const version = options?.version ?? env.HI0_CFT_VERSION?.trim() ?? CFT_PINNED_VERSION;
  const home = options?.homeDir ?? homedir();
  const cacheDir = options?.cacheDir ?? resolveDefaultCftCacheDir(env, platform, home);
  const check = options?.existsSyncImpl ?? existsSync;
  const binPath = buildCftBinaryPath(cacheDir, version, cftPlatform, platform);
  if (!check(binPath)) return null;
  return { path: binPath, version, cftPlatform };
}

function isAllowedCftUrl(rawUrl: string, allowedHosts: ReadonlySet<string>): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    // Allow loopback HTTP strictly for local integration tests; require HTTPS for remote hosts.
    const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (u.protocol === 'http:' && !isLoopback) return false;
    return allowedHosts.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Resolves the Windows inbox bsdtar binary (`%SystemRoot%\System32\tar.exe`) so
 * ZIP extraction is immune to GNU `tar` (Git for Windows / MSYS2 / Cygwin / MinGW)
 * preceding `System32` in `PATH`. Falls back to bare `tar` if `tar.exe` is absent.
 */
export function resolveWindowsTarExecutable(
  env: NodeJS.ProcessEnv = process.env,
  existsSyncImpl: (p: string) => boolean = existsSync,
): string {
  const sysRoot =
    env.SystemRoot?.trim() ||
    env.SYSTEMROOT?.trim() ||
    env.WINDIR?.trim() ||
    env.windir?.trim() ||
    'C:\\Windows';
  const candidate = win32.join(sysRoot, 'System32', 'tar.exe');
  return existsSyncImpl(candidate) ? candidate : 'tar';
}

async function defaultExtractZip(
  zipPath: string,
  destDir: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  if (platform === 'darwin') {
    // `ditto -xk` preserves Apple code signatures, symlinks, and .app bundle metadata without quarantine.
    await execFileAsync('ditto', ['-xk', zipPath, destDir], { timeout: 120_000 });
    return;
  }
  if (platform === 'win32') {
    const tarExe = resolveWindowsTarExecutable(env);
    await execFileAsync(tarExe, ['-xf', zipPath, '-C', destDir], {
      timeout: 180_000,
      windowsHide: true,
    });
    return;
  }
  await execFileAsync('unzip', ['-q', '-o', zipPath, '-d', destDir], { timeout: 120_000 });
}

/**
 * Manages pinned, Google-signed Chrome for Testing binaries downloaded on demand
 * from Google's official storage bucket (`storage.googleapis.com`) with SHA-256-verified
 * fallback to the public `npmmirror` community mirror. Hi0 does not host or redistribute
 * Chrome binaries.
 */
export class CftInstaller implements CftInstallerLike {
  private readonly cacheDir: string;
  private readonly version: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cftPlatform: CftPlatform | null;
  private readonly customMirrorBaseUrl: string | null;
  private readonly upstreamBaseUrl: string;
  private readonly fallbackMirrorBaseUrl: string | null;
  private readonly expectedSha256ByPlatform: Partial<Record<CftPlatform, string>>;
  private readonly fetchFn: typeof fetch;
  private readonly extractZipFn: (
    zipPath: string,
    destDir: string,
    platform: NodeJS.Platform,
  ) => Promise<void>;
  private readonly stallTimeoutMs: number;
  private readonly minParallelBytes: number;
  private readonly chunkSizeBytes: number;
  private readonly parallelConcurrency: number;
  private readonly allowedHosts: Set<string>;
  private inFlight: Promise<CftInstallSnapshot> | null = null;
  private snapshot: CftInstallSnapshot;

  constructor(options: CftInstallerOptions = {}) {
    const env = options.env ?? process.env;
    this.env = env;
    this.platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    this.cftPlatform = resolveCftPlatform(this.platform, arch);
    this.version = options.version?.trim() || env.HI0_CFT_VERSION?.trim() || CFT_PINNED_VERSION;
    const home = options.homeDir ?? homedir();
    this.cacheDir = options.cacheDir ?? resolveDefaultCftCacheDir(env, this.platform, home);

    const envMirrorRaw = (env.HI0_CFT_MIRROR_URL ?? env.HI0_CFT_MIRROR_BASE_URL)?.trim();
    const envDisablesFallback =
      envMirrorRaw !== undefined &&
      ['0', 'false', 'off', 'none'].includes(envMirrorRaw.toLowerCase());

    this.customMirrorBaseUrl =
      options.customMirrorBaseUrl !== undefined
        ? options.customMirrorBaseUrl?.trim() || null
        : envMirrorRaw && !envDisablesFallback
          ? envMirrorRaw
          : null;
    this.upstreamBaseUrl = options.upstreamBaseUrl?.trim() || CFT_UPSTREAM_BASE_URL;
    this.fallbackMirrorBaseUrl =
      options.fallbackMirrorBaseUrl !== undefined
        ? options.fallbackMirrorBaseUrl?.trim() || null
        : envDisablesFallback
          ? null
          : CFT_FALLBACK_MIRROR_BASE_URL;
    this.expectedSha256ByPlatform =
      options.expectedSha256ByPlatform ??
      (this.version === CFT_PINNED_VERSION ? CFT_EXPECTED_SHA256 : {});
    this.fetchFn = options.fetchFn ?? proxyFetch;
    this.extractZipFn =
      options.extractZipFn ??
      ((zipPath, destDir, platform) => defaultExtractZip(zipPath, destDir, platform, this.env));
    this.stallTimeoutMs = options.stallTimeoutMs ?? 20_000;
    this.minParallelBytes = options.minParallelBytes ?? 16 * 1024 * 1024;
    this.chunkSizeBytes = options.chunkSizeBytes ?? 8 * 1024 * 1024;
    this.parallelConcurrency = Math.max(1, options.parallelConcurrency ?? 6);

    this.allowedHosts = new Set(['storage.googleapis.com', 'cdn.npmmirror.com']);
    for (const raw of [
      this.customMirrorBaseUrl,
      this.upstreamBaseUrl,
      this.fallbackMirrorBaseUrl,
    ]) {
      if (!raw) continue;
      try {
        this.allowedHosts.add(new URL(raw).hostname.toLowerCase());
      } catch {
        // Ignore malformed custom URL; rejected at download time
      }
    }

    const existingPath = this.getInstalledBinaryPath();
    this.snapshot = {
      phase: existingPath ? 'ready' : 'idle',
      version: this.version,
      cftPlatform: this.cftPlatform,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: existingPath ? 100 : 0,
      speedBps: 0,
      sourceUrl: null,
      binaryPath: existingPath,
      error: null,
      updatedAt: Date.now(),
    };
  }

  getSnapshot(): CftInstallSnapshot {
    return { ...this.snapshot };
  }

  getInstalledBinaryPath(): string | null {
    if (!this.cftPlatform) return null;
    const binPath = buildCftBinaryPath(this.cacheDir, this.version, this.cftPlatform, this.platform);
    return existsSync(binPath) ? binPath : null;
  }

  private update(patch: Partial<CftInstallSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      updatedAt: Date.now(),
    };
  }

  async ensureInstalled(): Promise<CftInstallSnapshot> {
    const existing = this.getInstalledBinaryPath();
    if (existing) {
      this.update({
        phase: 'ready',
        percent: 100,
        binaryPath: existing,
        error: null,
      });
      return this.getSnapshot();
    }

    if (!this.cftPlatform) {
      this.update({
        phase: 'error',
        error: `Chrome for Testing is unsupported on ${this.platform}/${process.arch}`,
      });
      return this.getSnapshot();
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    this.inFlight = this.doInstall(this.cftPlatform).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doInstall(cftPlatform: CftPlatform): Promise<CftInstallSnapshot> {
    const versionRoot = join(this.cacheDir, this.version);
    const targetDir = buildCftInstallDir(this.cacheDir, this.version, cftPlatform, this.platform);
    const expectedBinPath = buildCftBinaryPath(
      this.cacheDir,
      this.version,
      cftPlatform,
      this.platform,
    );
    mkdirSync(versionRoot, { recursive: true });

    const zipPath = join(versionRoot, `chrome-${cftPlatform}.zip`);
    const chunksMetaPath = `${zipPath}.chunks.json`;
    const expectedSha = this.expectedSha256ByPlatform[cftPlatform]?.trim().toLowerCase() || null;
    const urls = buildCftDownloadUrls({
      version: this.version,
      cftPlatform,
      customMirrorBaseUrl: this.customMirrorBaseUrl,
      upstreamBaseUrl: this.upstreamBaseUrl,
      fallbackMirrorBaseUrl: this.fallbackMirrorBaseUrl,
    });
    const cleanFallbackBase = this.fallbackMirrorBaseUrl?.replace(/\/+$/, '') || null;

    let lastError = 'No download URLs configured for Chrome for Testing';
    let downloadedFrom: string | null = null;

    for (const url of urls) {
      if (!isAllowedCftUrl(url, this.allowedHosts)) {
        lastError = `Rejected non-allowlisted CfT download URL: ${url}`;
        continue;
      }

      const isPublicFallbackMirror = Boolean(
        cleanFallbackBase &&
          url.startsWith(`${cleanFallbackBase}/`) &&
          !url.startsWith(`${this.upstreamBaseUrl.replace(/\/+$/, '')}/`),
      );
      if (isPublicFallbackMirror && !expectedSha) {
        lastError = `Skipped public fallback mirror without pinned SHA-256: ${url}`;
        continue;
      }

      this.update({
        phase: 'downloading',
        sourceUrl: url,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
        error: null,
      });

      try {
        const validateRedirectUrl = (nextUrl: string) => isAllowedCftUrl(nextUrl, this.allowedHosts);
        const onProgress = (info: DownloadProgressInfo) => {
          const pct =
            info.totalBytes > 0
              ? Math.min(99, Math.round((info.downloadedBytes / info.totalBytes) * 100))
              : 0;
          this.update({
            phase: 'downloading',
            downloadedBytes: info.downloadedBytes,
            totalBytes: info.totalBytes,
            percent: pct,
            speedBps: info.speedBps,
          });
        };

        let inlineSha256: string | undefined;
        let inlineDownloadedBytes = 0;

        const parallelRes = await downloadParallelRanges({
          url,
          destPath: zipPath,
          fetchFn: this.fetchFn,
          stallTimeoutMs: this.stallTimeoutMs,
          minParallelBytes: this.minParallelBytes,
          chunkSizeBytes: this.chunkSizeBytes,
          concurrency: this.parallelConcurrency,
          maxChunkRetries: 6,
          validateRedirectUrl,
          onProgress,
        });

        if (parallelRes.completed) {
          inlineSha256 = parallelRes.sha256;
          inlineDownloadedBytes = parallelRes.downloadedBytes;
        } else {
          const streamRes = await downloadSingleStream({
            url,
            destPath: zipPath,
            fetchFn: this.fetchFn,
            stallTimeoutMs: this.stallTimeoutMs,
            resume: true,
            validateRedirectUrl,
            onProgress,
          });
          inlineSha256 = streamRes.sha256;
          inlineDownloadedBytes = streamRes.downloadedBytes;
        }

        if (expectedSha) {
          this.update({ phase: 'verifying', percent: 99 });
          const actualSha =
            inlineSha256 && statSync(zipPath).size === inlineDownloadedBytes
              ? inlineSha256
              : await computeFileSha256(zipPath);
          if (actualSha !== expectedSha) {
            rmSync(zipPath, { force: true });
            rmSync(chunksMetaPath, { force: true });
            lastError = `SHA-256 mismatch from ${url}: expected ${expectedSha}, got ${actualSha}`;
            continue;
          }
        }

        rmSync(chunksMetaPath, { force: true });
        downloadedFrom = url;
        break;
      } catch (err) {
        rmSync(zipPath, { force: true });
        rmSync(chunksMetaPath, { force: true });
        lastError = `${url}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (!downloadedFrom) {
      this.update({
        phase: 'error',
        error: `Failed to download Chrome for Testing ${this.version}: ${lastError}`,
      });
      return this.getSnapshot();
    }

    let stagingDir: string | null = null;
    try {
      this.update({ phase: 'extracting', percent: 99, sourceUrl: downloadedFrom });
      stagingDir = mkdtempSync(join(versionRoot, `.cft-${cftPlatform}-`));
      await this.extractZipFn(zipPath, stagingDir, this.platform);

      const stagedBin = join(stagingDir, ...resolveCftRelativeBinaryPath(cftPlatform));
      if (!existsSync(stagedBin)) {
        throw new Error(`Extracted archive missing expected binary (${stagedBin})`);
      }

      if (this.platform !== 'win32') {
        try {
          chmodSync(stagedBin, 0o755);
        } catch {
          // Non-fatal if already executable
        }
      }

      rmSync(targetDir, { recursive: true, force: true });
      renameSync(stagingDir, targetDir);
      stagingDir = null;

      writeFileSync(
        join(targetDir, '.ready.json'),
        JSON.stringify(
          {
            version: this.version,
            cftPlatform,
            sourceUrl: downloadedFrom,
            installedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      );

      // Reclaim archive disk space (~160 MB) immediately once verified & extracted.
      rmSync(zipPath, { force: true });
      rmSync(chunksMetaPath, { force: true });
      this.pruneOldVersions();

      this.update({
        phase: 'ready',
        percent: 100,
        binaryPath: expectedBinPath,
        error: null,
      });
      return this.getSnapshot();
    } catch (err) {
      if (stagingDir) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
      rmSync(zipPath, { force: true });
      rmSync(chunksMetaPath, { force: true });
      this.update({
        phase: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
      return this.getSnapshot();
    }
  }

  private pruneOldVersions(): void {
    try {
      for (const entry of readdirSync(this.cacheDir)) {
        if (entry === this.version || entry.startsWith('.')) continue;
        rmSync(join(this.cacheDir, entry), { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup
    }
  }
}
