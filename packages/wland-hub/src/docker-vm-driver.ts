import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { getDefaultGuestArch } from './platform.js';
import {
  BaseOciContainerVmDriver,
  type VmDriverOptions,
} from './vm-driver.js';

const execFileAsync = promisify(execFile);

export type DockerExecFn = (args: string[], timeoutMs?: number) => Promise<string>;

export interface DockerVmDriverOptions extends VmDriverOptions {
  /** CLI binary name: 'docker' (default) or 'podman'. */
  cliBin?: 'docker' | 'podman';
  /** Optional runner override for unit testing. */
  execCli?: DockerExecFn;
}

/**
 * Cross-platform Docker / Podman OCI container driver.
 * Used as optional fallback backend on Windows (e.g., corporate machines with Docker Desktop/Podman
 * or CI runners) and primary container driver on Linux hosts.
 */
export class DockerVmDriver extends BaseOciContainerVmDriver {
  readonly runtime: 'docker' | 'podman';
  readonly cliBin: 'docker' | 'podman';
  protected readonly stopCommandArgs = ['stop', '-t', '5'] as const;
  protected readonly removeCommandArgs = ['rm', '-f'] as const;
  private readonly execCliFn: DockerExecFn;

  constructor(options: DockerVmDriverOptions = {}) {
    super({
      ...options,
      guestArch: options.guestArch ?? getDefaultGuestArch(),
    });
    this.cliBin = options.cliBin ?? 'docker';
    this.runtime = this.cliBin;
    this.execCliFn =
      options.execCli ??
      (async (args, timeoutMs = 60_000) => {
        const { stdout } = await execFileAsync(this.cliBin, args, {
          env: this.env(),
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        });
        return stdout;
      });
  }

  protected getContainerCliBin(): string {
    return this.cliBin;
  }

  protected execContainerCli(args: string[], timeoutMs?: number): Promise<string> {
    return this.execCliFn(args, timeoutMs);
  }

  buildContainerRunArgs(): string[] {
    const args = [
      'run',
      '-d',
      '--name',
      this.vmName,
      '--cap-add',
      'NET_ADMIN',
      '--cpus',
      String(this.cpus),
      '--memory',
      this.memory,
      '--shm-size',
      this.shmSize,
      '-p',
      `127.0.0.1:${this.displayPort}:48080`,
      '-p',
      `127.0.0.1:${this.launcherPort}:48081`,
      '-v',
      `${this.workspaceDir}:/workspace`,
      '-v',
      `${this.appsDir}:/opt/hi0-apps`,
      '-v',
      `${this.userStateDir}:/var/lib/hi0-state`,
      ...this.buildSharedContainerEnvArgs({ defaultChromiumLodpi: 'auto' }),
    ];
    if (this.launcherToken) {
      args.push('-v', `${this.getLauncherSecretDirPath()}:/run/hi0-launcher-secrets:ro`);
    }

    for (const folder of this.linkedFolders) {
      if (!folder.hostPath || !folder.mountName || !existsSync(folder.hostPath)) continue;
      args.push(
        '-v',
        `${folder.hostPath}:/projects/${folder.mountName}${folder.readOnly ? ':ro' : ''}`,
      );
    }

    args.push(this.image);
    return args;
  }

  async ensureSystemStarted(): Promise<void> {
    if (this.localMode) return;
    try {
      await this.execCliFn(['info', '--format', '{{.ServerVersion}}'], 12_000);
    } catch (err) {
      throw new Error(
        `${this.cliBin === 'podman' ? 'Podman' : 'Docker'} 引擎未运行，请先启动后重试：${(err as Error).message}`,
      );
    }
  }

  async loadImageArchive(tarPath: string): Promise<void> {
    if (this.localMode) return;
    await this.execCliFn(['load', '-i', tarPath], 300_000);
  }

  async isVmRunning(): Promise<boolean> {
    if (this.localMode) {
      return (await this.fetchGuestHealth()) !== null;
    }
    try {
      const out = await this.execCliFn(
        ['inspect', '--format', '{{.State.Running}}', this.vmName],
        10_000,
      );
      return out.trim().toLowerCase() === 'true';
    } catch {
      return false;
    }
  }

  async inspectRunningMappedPorts(): Promise<{ displayPort: number; launcherPort: number } | null> {
    if (this.localMode) {
      return { displayPort: this.displayPort, launcherPort: this.launcherPort };
    }
    try {
      const out = await this.execCliFn(['inspect', this.vmName], 10_000);
      const parsed = JSON.parse(out) as Array<{
        State?: { Running?: boolean };
        NetworkSettings?: {
          Ports?: Record<string, Array<{ HostPort?: string }> | null>;
        };
      }>;
      const entry = parsed[0];
      if (!entry?.State?.Running) return null;
      const ports = entry.NetworkSettings?.Ports;
      const displayPort = Number(ports?.['48080/tcp']?.[0]?.HostPort ?? 0);
      const launcherPort = Number(ports?.['48081/tcp']?.[0]?.HostPort ?? 0);
      if (displayPort > 0 && launcherPort > 0) {
        return { displayPort, launcherPort };
      }
      return null;
    } catch {
      return null;
    }
  }
}
