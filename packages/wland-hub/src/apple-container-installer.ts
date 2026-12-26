import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeFileSha256,
  createHttpsReleaseUrlValidator,
  downloadSingleStream,
} from './download-manager.js';
import { VerifiedInstallerRunner } from './installer-state-machine.js';
import { execHostCommand } from './platform.js';

export const APPLE_CONTAINER_VERSION = '1.7.1';
export const APPLE_CONTAINER_PKG_FILENAME = `container-${APPLE_CONTAINER_VERSION}-installer-signed.pkg`;
export const APPLE_CONTAINER_PKG_MIRROR_URL = `https://dl.hi0.app/deps/apple-container/${APPLE_CONTAINER_PKG_FILENAME}`;
export const APPLE_CONTAINER_PKG_UPSTREAM_URL = `https://github.com/apple/container/releases/download/${APPLE_CONTAINER_VERSION}/${APPLE_CONTAINER_PKG_FILENAME}`;
export const APPLE_CONTAINER_PKG_SHA256 =
  'b6739caf3d47ca53a78f1a7edf32521420a75c7941838c3cefa75f30b80f5a97';
export const APPLE_CONTAINER_PKG_SIZE_BYTES = 169_630_704;

export const APPLE_CONTAINER_KERNEL_ARCHIVE_FILENAME = 'vmlinux-6.18.56-208-debug.tar.gz';
export const APPLE_CONTAINER_KERNEL_MIRROR_URL = `https://dl.hi0.app/deps/apple-container/${APPLE_CONTAINER_KERNEL_ARCHIVE_FILENAME}`;
export const APPLE_CONTAINER_KERNEL_ARCHIVE_SHA256 =
  '50a837a894142f20d3aff6625cc0cead66aded2f6673e510724058f8e7f7bc5d';
export const APPLE_CONTAINER_KERNEL_BINARY_NAME = 'vmlinux-6.18.56-208-debug';
export const APPLE_CONTAINER_KERNEL_BINARY_SHA256 =
  '98a1005f8cc395e99b85775b9dce2b239190520b102bf549f4225104dcd7f511';

const isAllowedAppleContainerDownloadUrl = createHttpsReleaseUrlValidator(
  /^\/apple\/container\/releases\/download\//i,
);

export type AppleContainerInstallPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'opened'
  | 'error';

export interface AppleContainerInstallSnapshot {
  phase: AppleContainerInstallPhase;
  version: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  sourceUrl: string | null;
  pkgPath: string | null;
  error: string | null;
  updatedAt: number;
}

export interface AppleContainerInstallerOptions {
  cacheDir: string;
  version?: string;
  pkgFilename?: string;
  mirrorUrl?: string;
  upstreamUrl?: string;
  expectedSha256?: string;
  expectedSizeBytes?: number;
  fetchFn?: typeof fetch;
  openPkgFn?: (pkgPath: string) => Promise<void>;
  stallTimeoutMs?: number;
  minParallelBytes?: number;
  chunkSizeBytes?: number;
  parallelConcurrency?: number;
}

export interface AppleContainerKernelMirrorOptions {
  homeDir?: string;
  mirrorUrl?: string;
  expectedArchiveSha256?: string;
  binaryName?: string;
  expectedBinarySha256?: string;
  fetchFn?: typeof fetch;
  extractTarGzFn?: (archivePath: string, targetDir: string, signal?: AbortSignal) => Promise<void>;
  runContainer: (args: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<string>;
  signal?: AbortSignal;
}

async function defaultOpenPkg(pkgPath: string): Promise<void> {
  await execHostCommand('open', [pkgPath], { timeout: 15_000 });
}

async function defaultExtractTarGz(
  archivePath: string,
  targetDir: string,
  signal?: AbortSignal,
): Promise<void> {
  await execHostCommand('tar', ['-xzf', archivePath, '-C', targetDir], {
    timeout: 30_000,
    signal,
  });
}

export class AppleContainerInstaller {
  private readonly runner: VerifiedInstallerRunner<AppleContainerInstallSnapshot>;

  constructor(options: AppleContainerInstallerOptions) {
    const openPkgFn = options.openPkgFn ?? defaultOpenPkg;
    this.runner = new VerifiedInstallerRunner<AppleContainerInstallSnapshot>({
      cacheDir: options.cacheDir,
      filename: options.pkgFilename ?? APPLE_CONTAINER_PKG_FILENAME,
      version: options.version ?? APPLE_CONTAINER_VERSION,
      mirrorUrl: options.mirrorUrl ?? APPLE_CONTAINER_PKG_MIRROR_URL,
      upstreamUrl: options.upstreamUrl ?? APPLE_CONTAINER_PKG_UPSTREAM_URL,
      expectedSha256: options.expectedSha256 ?? APPLE_CONTAINER_PKG_SHA256,
      expectedSizeBytes: options.expectedSizeBytes ?? APPLE_CONTAINER_PKG_SIZE_BYTES,
      fetchFn: options.fetchFn,
      stallTimeoutMs: options.stallTimeoutMs,
      minParallelBytes: options.minParallelBytes,
      chunkSizeBytes: options.chunkSizeBytes,
      parallelConcurrency: options.parallelConcurrency,
      validateRedirectUrl: isAllowedAppleContainerDownloadUrl,
      label: 'Apple Container installer',
      initialExtra: { pkgPath: null },
      onCacheVerifying: (pkgPath) => ({ pkgPath }),
      onDownloaded: async (pkgPath, update) => {
        await openPkgFn(pkgPath);
        update({ phase: 'opened', pkgPath, percent: 100, speedBps: 0, error: null });
      },
    });
  }

  getSnapshot(): AppleContainerInstallSnapshot {
    return this.runner.getSnapshot();
  }

  startInstall(): AppleContainerInstallSnapshot {
    return this.runner.startInstall();
  }

  async installAndOpen(): Promise<AppleContainerInstallSnapshot> {
    return this.runner.installAndWait();
  }
}

export async function ensureAppleContainerKernelFromMirror(
  options: AppleContainerKernelMirrorOptions,
): Promise<{ installed: boolean; skipped: boolean }> {
  options.signal?.throwIfAborted();
  const homeDir = options.homeDir ?? homedir();
  const defaultKernelLink = join(
    homeDir,
    'Library',
    'Application Support',
    'com.apple.container',
    'kernels',
    'default.kernel-arm64',
  );
  if (existsSync(defaultKernelLink)) {
    return { installed: false, skipped: true };
  }

  const mirrorUrl = options.mirrorUrl ?? APPLE_CONTAINER_KERNEL_MIRROR_URL;
  const expectedArchiveSha256 = (
    options.expectedArchiveSha256 ?? APPLE_CONTAINER_KERNEL_ARCHIVE_SHA256
  ).toLowerCase();
  const binaryName = options.binaryName ?? APPLE_CONTAINER_KERNEL_BINARY_NAME;
  const expectedBinarySha256 = (
    options.expectedBinarySha256 ?? APPLE_CONTAINER_KERNEL_BINARY_SHA256
  ).toLowerCase();
  const fetchFn = options.fetchFn ?? fetch;
  const extractTarGzFn = options.extractTarGzFn ?? defaultExtractTarGz;

  const workDir = mkdtempSync(join(tmpdir(), 'hi0-apple-kernel-'));
  try {
    const archivePath = join(workDir, APPLE_CONTAINER_KERNEL_ARCHIVE_FILENAME);
    const streamRes = await downloadSingleStream({
      url: mirrorUrl,
      destPath: archivePath,
      fetchFn,
      stallTimeoutMs: 30_000,
      signal: options.signal,
      validateRedirectUrl: isAllowedAppleContainerDownloadUrl,
      maxRedirects: 5,
    });

    const archiveSha =
      streamRes.sha256 && statSync(archivePath).size === streamRes.downloadedBytes
        ? streamRes.sha256
        : await computeFileSha256(archivePath);
    if (archiveSha !== expectedArchiveSha256) {
      throw new Error(
        `Kernel archive checksum mismatch (expected ${expectedArchiveSha256.slice(0, 12)}, got ${archiveSha.slice(0, 12)})`,
      );
    }

    options.signal?.throwIfAborted();
    await extractTarGzFn(archivePath, workDir, options.signal);
    const extractedBinaryPath = join(workDir, binaryName);
    if (!existsSync(extractedBinaryPath)) {
      throw new Error(`Extracted kernel binary missing: ${binaryName}`);
    }

    const binarySha = await computeFileSha256(extractedBinaryPath);
    if (binarySha !== expectedBinarySha256) {
      throw new Error(
        `Kernel binary checksum mismatch (expected ${expectedBinarySha256.slice(0, 12)}, got ${binarySha.slice(0, 12)})`,
      );
    }

    options.signal?.throwIfAborted();
    await options.runContainer(
      ['system', 'kernel', 'set', '--binary', extractedBinaryPath, '--arch', 'arm64', '--force'],
      30_000,
      options.signal,
    );
    return { installed: true, skipped: false };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
