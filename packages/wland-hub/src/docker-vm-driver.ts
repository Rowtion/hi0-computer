import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getDefaultGuestArch } from './platform.js';
import {
  BaseHttpGuestVmDriver,
  type GuestExecSpec,
  type GuestPythonSpawnOptions,
  type VmDriverOptions,
} from './vm-driver.js';
import { buildGuestCapLockedUserExecArgs } from './vm-exec-security.js';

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
export class DockerVmDriver extends BaseHttpGuestVmDriver {
  readonly runtime: 'docker' | 'podman';
  readonly cliBin: 'docker' | 'podman';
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
    ];
    if (this.launcherToken) {
      args.push('-v', `${this.getLauncherSecretDirPath()}:/run/hi0-launcher-secrets:ro`);
    }

    if (typeof process.getuid === 'function') {
      args.push('-e', `HI0_HOST_UID=${process.getuid()}`);
    }
    if (typeof process.getgid === 'function') {
      args.push('-e', `HI0_HOST_GID=${process.getgid()}`);
    }
    args.push('-e', `HI0_CHROMIUM_LODPI=${(process.env.HI0_CHROMIUM_LODPI || 'auto').trim() || 'auto'}`);
    if (this.egressPolicy) {
      args.push(
        '-e',
        `HI0_EGRESS_MODE=${this.egressPolicy.mode}`,
        '-e',
        `HI0_EGRESS_ALLOWED_DOMAINS=${this.egressPolicy.allowedDomains.join(',')}`,
      );
    }
    for (const entry of this.buildEgressProxyEnvEntries()) {
      args.push('-e', entry);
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

  async checkContainerCli(): Promise<boolean> {
    if (this.localMode) return true;
    try {
      await this.execCliFn(['--version'], 8_000);
      return true;
    } catch {
      return false;
    }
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

  async hasImage(imageRef = this.image): Promise<boolean> {
    if (this.localMode) return true;
    try {
      const out = await this.execCliFn(['image', 'inspect', imageRef], 10_000);
      const parsed = JSON.parse(out) as unknown[];
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return false;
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

  protected async ensureGuestStartedUnlocked(): Promise<void> {
    const wasRunning = await this.isVmRunning();
    let already = wasRunning;
    if (already) {
      const mapped = await this.inspectRunningMappedPorts();
      if (
        !mapped ||
        mapped.displayPort !== this.displayPort ||
        mapped.launcherPort !== this.launcherPort
      ) {
        already = false;
      }
    }
    if (already) {
      const hostMountIdPath = join(this.appsDir, '.hi0-mount-id');
      if (existsSync(hostMountIdPath)) {
        try {
          const expectedId = readFileSync(hostMountIdPath, 'utf8').trim();
          const guestId = (
            await this.execCliFn(['exec', this.vmName, 'cat', '/opt/hi0-apps/.hi0-mount-id'], 8_000)
          ).trim();
          if (expectedId && guestId !== expectedId) {
            already = false;
          }
        } catch {
          already = false;
        }
      }
    }
    if (already && !this.hasPersistedLauncherToken) {
      const existingHealth = await this.fetchGuestHealth();
      if (existingHealth === null) {
        already = false;
      }
    }
    if (wasRunning && !already) {
      try {
        await this.execCliFn(['stop', '-t', '5', this.vmName], 15_000);
      } catch {
        // Ignore
      }
    }
    if (!already) {
      try {
        await this.execCliFn(['rm', '-f', this.vmName], 15_000);
      } catch {
        // Ignore
      }
      this.rotateLauncherToken();
      this.writeLauncherSecretFile();
      await this.refreshEgressProxyEndpoint();
      try {
        await this.execCliFn(this.buildContainerRunArgs(), 60_000);
      } catch (err) {
        this.cleanupLauncherSecretFile();
        throw err;
      }
    }
  }

  protected async stopAndRemoveGuestUnlocked(): Promise<void> {
    this.cleanupLauncherSecretFile();
    try {
      await this.execCliFn(['stop', '-t', '5', this.vmName], 20_000);
    } catch {
      // Ignore
    }
    try {
      await this.execCliFn(['rm', '-f', this.vmName], 15_000);
    } catch {
      // Ignore
    }
  }

  protected async removeStoppedGuestUnlocked(): Promise<void> {
    try {
      await this.execCliFn(['rm', '-f', this.vmName], 15_000);
    } catch {
      // Ignore
    }
  }

  protected buildShellExecSpec(command: string, resolvedCwd: string): GuestExecSpec {
    return {
      command: this.cliBin,
      args: [
        'exec',
        '-u',
        'root',
        '-w',
        resolvedCwd,
        this.vmName,
        ...buildGuestCapLockedUserExecArgs(['/bin/bash', '-lc', command]),
      ],
      env: this.env(),
    };
  }

  protected buildGuestPythonExecSpec(pyScript: string, arg: string): GuestExecSpec {
    return {
      command: this.cliBin,
      args: [
        'exec',
        '-u',
        'root',
        this.vmName,
        ...buildGuestCapLockedUserExecArgs(['python3', '-c', pyScript, arg]),
      ],
      env: this.env(),
    };
  }

  buildGuestPythonSpawnSpec(
    pythonArgs: readonly string[],
    options?: GuestPythonSpawnOptions,
  ): GuestExecSpec {
    const args = ['exec'];
    if (options?.interactive !== false) {
      args.push('-i');
    }
    const targetUser = options?.user ?? 'root';
    const defaultCwd = targetUser === 'root' ? '/' : '/workspace';
    args.push('-u', 'root', '-w', options?.cwd || defaultCwd, this.vmName);
    if (targetUser === 'root') {
      args.push('python3', '-I', ...pythonArgs);
    } else {
      args.push(...buildGuestCapLockedUserExecArgs(['python3', ...pythonArgs]));
    }
    return {
      command: this.cliBin,
      args,
      env: this.env(),
    };
  }
}
