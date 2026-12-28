import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { release } from 'node:os';
import { join, win32 } from 'node:path';
import {
  decodeWslOutput,
  execHostCommand,
  killProcessTree,
  type HostCommandError,
  type HostCommandOptions,
} from './platform.js';

export interface WindowsWslRuntimePrecheck {
  hasModernWsl: boolean;
  hasLegacyWin10Kernel: boolean;
  modernWslExePath?: string;
}

export type WslRuntimePrecheckFn = () => Promise<WindowsWslRuntimePrecheck>;

export type WslHostExecFileFn = (
  file: string,
  args: readonly string[],
  options?: HostCommandOptions,
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

export interface ExecWslOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  execFileFn?: WslHostExecFileFn;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown };
  return e.name === 'AbortError' || e.code === 'ABORT_ERR';
}

export function isWslBinaryPath(file: string): boolean {
  const normalized = file.trim().toLowerCase();
  return (
    normalized === 'wsl.exe' ||
    normalized.endsWith('\\wsl.exe') ||
    normalized.endsWith('/wsl.exe')
  );
}

export function resolveModernWslBinary(env: NodeJS.ProcessEnv = process.env): string {
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const modernDir = join(programFiles, 'WSL');
  const modernWsl = join(modernDir, 'wsl.exe');
  const modernSvc = join(modernDir, 'wslservice.exe');
  if (existsSync(modernWsl) && existsSync(modernSvc)) {
    return modernWsl;
  }
  return 'wsl.exe';
}

export async function execWslCommand(
  wslBin: string,
  args: readonly string[],
  options: ExecWslOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const signal = options.signal;
  const baseEnv = options.env ?? process.env;
  const execFileFn = options.execFileFn ?? execHostCommand;

  try {
    const { stdout, stderr } = await execFileFn(wslBin, args, {
      env: { ...baseEnv, WSL_UTF8: '1' },
      timeout: timeoutMs,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      encoding: 'buffer',
      windowsHide: true,
      signal,
    });
    return {
      stdout: decodeWslOutput(stdout),
      stderr: decodeWslOutput(stderr),
    };
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      throw err;
    }
    const hostErr = err as HostCommandError | undefined;
    if (hostErr?.timedOut) {
      const wrapped = new Error(
        `wsl.exe timed out after ${timeoutMs}ms (${args.join(' ')})`,
      ) as HostCommandError;
      wrapped.code = hostErr.code ?? 'ETIMEDOUT';
      wrapped.killed = hostErr.killed ?? true;
      wrapped.timedOut = true;
      wrapped.stdout = hostErr.stdout !== undefined ? decodeWslOutput(hostErr.stdout) : '';
      wrapped.stderr = hostErr.stderr !== undefined ? decodeWslOutput(hostErr.stderr) : '';
      throw wrapped;
    }
    if (hostErr && (hostErr.stdout !== undefined || hostErr.stderr !== undefined)) {
      const stdout = hostErr.stdout !== undefined ? decodeWslOutput(hostErr.stdout) : '';
      const stderr = hostErr.stderr !== undefined ? decodeWslOutput(hostErr.stderr) : '';
      const wrapped = new Error(
        stderr.trim() ||
          stdout.trim() ||
          `wsl.exe exited with code ${hostErr.code ?? 1} (${args.join(' ')})`,
      ) as Error & {
        stdout?: string;
        stderr?: string;
        code?: number | string | null;
        signal?: NodeJS.Signals | null;
      };
      wrapped.stdout = stdout;
      wrapped.stderr = stderr;
      wrapped.code = hostErr.code ?? 1;
      if (hostErr.signal !== undefined) {
        wrapped.signal = hostErr.signal;
      }
      throw wrapped;
    }
    throw err;
  }
}

export async function defaultExecWsl(
  wslBin: string,
  args: string[],
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return execWslCommand(wslBin, args, { timeoutMs, signal });
}

function resolveSystem32Binary(subpaths: string | readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  const sysRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows';
  const parts = Array.isArray(subpaths) ? subpaths : [subpaths];
  return win32.join(sysRoot, 'System32', ...parts);
}

function queryWindowsRegistryKeyExists(
  keyPath: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 4_000,
): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const child = spawn(resolveSystem32Binary('reg.exe', env), ['query', keyPath], {
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      resolvePromise(false);
    }, timeoutMs);
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(false);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(code === 0);
    });
  });
}

/**
 * Inspect whether modern WSL2 (`WslService` MSI/MSIX) or legacy Windows 10 WSL2 kernel
 * is installed WITHOUT spawning `wsl.exe`.
 *
 * Why: on Windows 11 24H2/25H2, calling `C:\Windows\System32\wsl.exe --status` when DISM
 * enabled the inbox WSL feature but modern WSL 2 MSI/MSIX is not yet installed causes
 * `wsl.exe` itself to pop up a visible elevated Windows Terminal window saying
 * "Press any key to install Windows Subsystem for Linux" (bypassing `windowsHide: true`).
 */
export async function detectWindowsWslRuntime(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WindowsWslRuntimePrecheck> {
  if (process.platform !== 'win32') {
    return { hasModernWsl: true, hasLegacyWin10Kernel: false };
  }
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const modernDir = join(programFiles, 'WSL');
  const modernSvc = join(modernDir, 'wslservice.exe');
  const modernExe = join(modernDir, 'wsl.exe');
  if (existsSync(modernSvc)) {
    return {
      hasModernWsl: true,
      hasLegacyWin10Kernel: false,
      modernWslExePath: existsSync(modernExe) ? modernExe : undefined,
    };
  }
  const hasWslServiceReg = await queryWindowsRegistryKeyExists(
    'HKLM\\SYSTEM\\CurrentControlSet\\Services\\WslService',
    env,
  );
  if (hasWslServiceReg) {
    return {
      hasModernWsl: true,
      hasLegacyWin10Kernel: false,
      modernWslExePath: existsSync(modernExe) ? modernExe : undefined,
    };
  }
  // Legacy Windows 10 (< build 22000) inbox WSL2 kernel (`wsl_update_x64.msi`)
  const buildMatch = release().match(/^\d+\.\d+\.(\d+)/);
  const osBuild = buildMatch ? Number(buildMatch[1]) : 0;
  const legacyKernel = resolveSystem32Binary(['lxss', 'tools', 'kernel'], env);
  const hasLegacyWin10Kernel = osBuild > 0 && osBuild < 22000 && existsSync(legacyKernel);
  return {
    hasModernWsl: false,
    hasLegacyWin10Kernel,
  };
}

export interface WslWorkspacePerformanceAdvisory {
  isDrvfs: boolean;
  severity: 'info' | 'warn';
  slowdownFactorEstimate: number;
  recommendedExt4WorkDir: string;
  message: string;
}

const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WSL_MNT_DRVFS_RE = /^\/mnt\/[a-z](?:\/|$)/i;
const WIN_UNC_PATH_RE = /^\\\\[^\\]+\\/;

/**
 * Evaluate whether a workspace path is served via Windows WSL2 `drvfs` (9P),
 * where heavy package-install/build workloads run ~8.4x slower than native ext4.
 * Non-blocking advisory consumed by diagnostics & UI hints.
 */
export function evaluateWslWorkspacePerformanceAdvisory(
  workspacePath: string,
): WslWorkspacePerformanceAdvisory {
  const clean = workspacePath.trim();
  const isDrvfs =
    WIN_DRIVE_PATH_RE.test(clean) ||
    WSL_MNT_DRVFS_RE.test(clean) ||
    WIN_UNC_PATH_RE.test(clean);
  if (!isDrvfs) {
    return {
      isDrvfs: false,
      severity: 'info',
      slowdownFactorEstimate: 1,
      recommendedExt4WorkDir: '/home/agent/work',
      message: 'Workspace is on native Linux ext4 storage.',
    };
  }
  return {
    isDrvfs: true,
    severity: 'warn',
    slowdownFactorEstimate: 8.4,
    recommendedExt4WorkDir: '/home/agent/work',
    message:
      'Workspace is mounted over Windows drvfs (~8.4x slower for large builds). Package caches are offloaded to native WSL2 ext4 (/var/cache/hi0-ext4); use /home/agent/work for heavy compilation.',
  };
}
