export type HostPlatform = 'darwin' | 'win32' | 'linux';
export type GuestArch = 'arm64' | 'amd64';
export type VmRuntimeKind = 'apple-container' | 'wsl2' | 'docker' | 'podman';
export type RuntimeImageFormat = 'oci' | 'wsl-rootfs' | 'wsl-vhdx';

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

export type RuntimeBackgroundUpdateStatus =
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
