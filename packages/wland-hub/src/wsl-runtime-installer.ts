import { rmSync } from 'node:fs';
import { createHttpsReleaseUrlValidator } from './download-manager.js';
import { VerifiedInstallerRunner } from './installer-state-machine.js';
import {
  WSL2_MODERN_MSI_GITHUB_URL,
  WSL2_MODERN_MSI_MIRROR_URL,
  WSL2_MODERN_MSI_SHA256,
  WSL2_MODERN_MSI_SIZE_BYTES,
} from './wsl-vm-driver.js';

export const WSL2_MODERN_MSI_VERSION = '2.7.14.0';
export const WSL2_MODERN_MSI_FILENAME = `wsl-${WSL2_MODERN_MSI_VERSION}-x64.msi`;

const isAllowedWslDownloadUrl = createHttpsReleaseUrlValidator(
  /^\/microsoft\/wsl\/releases\/download\//i,
);

export type WslInstallPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'done'
  | 'needs_reboot'
  | 'error';

export interface WslInstallSnapshot {
  phase: WslInstallPhase;
  version: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  sourceUrl: string | null;
  msiPath: string | null;
  needsReboot: boolean;
  error: string | null;
  updatedAt: number;
}

export interface WslMsiInstallResult {
  ok: boolean;
  needsReboot: boolean;
  output: string;
}

export interface WslRuntimeInstallerOptions {
  cacheDir: string;
  version?: string;
  msiFilename?: string;
  mirrorUrl?: string;
  upstreamUrl?: string;
  expectedSha256?: string;
  expectedSizeBytes?: number;
  fetchFn?: typeof fetch;
  installMsiFn: (msiPath: string) => Promise<WslMsiInstallResult>;
  stallTimeoutMs?: number;
  minParallelBytes?: number;
  chunkSizeBytes?: number;
  parallelConcurrency?: number;
}

export class WslRuntimeInstaller {
  private readonly installMsiFn: (msiPath: string) => Promise<WslMsiInstallResult>;
  private readonly runner: VerifiedInstallerRunner<WslInstallSnapshot>;

  constructor(options: WslRuntimeInstallerOptions) {
    this.installMsiFn = options.installMsiFn;
    this.runner = new VerifiedInstallerRunner<WslInstallSnapshot>({
      cacheDir: options.cacheDir,
      filename: options.msiFilename ?? WSL2_MODERN_MSI_FILENAME,
      version: options.version ?? WSL2_MODERN_MSI_VERSION,
      mirrorUrl: options.mirrorUrl ?? WSL2_MODERN_MSI_MIRROR_URL,
      upstreamUrl: options.upstreamUrl ?? WSL2_MODERN_MSI_GITHUB_URL,
      expectedSha256: options.expectedSha256 ?? WSL2_MODERN_MSI_SHA256,
      expectedSizeBytes: options.expectedSizeBytes ?? WSL2_MODERN_MSI_SIZE_BYTES,
      fetchFn: options.fetchFn,
      stallTimeoutMs: options.stallTimeoutMs,
      minParallelBytes: options.minParallelBytes,
      chunkSizeBytes: options.chunkSizeBytes,
      parallelConcurrency: options.parallelConcurrency,
      validateRedirectUrl: isAllowedWslDownloadUrl,
      label: 'WSL 2 installer',
      defaultErrorMessage: 'Failed to install WSL 2 runtime',
      initialExtra: { msiPath: null, needsReboot: false },
      startExtra: { needsReboot: false },
      onCacheVerifying: (msiPath) => ({ msiPath }),
      onDownloaded: async (msiPath, update) => {
        update({
          phase: 'installing',
          msiPath,
          percent: 100,
          speedBps: 0,
          error: null,
        });
        const res = await this.installMsiFn(msiPath);
        if (res.ok) {
          rmSync(msiPath, { force: true });
          update({
            phase: res.needsReboot ? 'needs_reboot' : 'done',
            msiPath: null,
            needsReboot: Boolean(res.needsReboot),
            error: null,
          });
          return;
        }
        update({
          phase: 'error',
          msiPath,
          needsReboot: false,
          error: res.output || 'WSL 2 installation failed',
        });
      },
    });
  }

  getSnapshot(): WslInstallSnapshot {
    return this.runner.getSnapshot();
  }

  startInstall(): WslInstallSnapshot {
    return this.runner.startInstall();
  }

  async installAndWait(): Promise<WslInstallSnapshot> {
    return this.runner.installAndWait();
  }
}
