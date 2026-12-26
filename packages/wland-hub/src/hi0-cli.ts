#!/usr/bin/env node
import { execFile } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_HI0_HUB_PORT, DEFAULT_HI0_HUB_URL } from '@hi0/protocol';
import {
  HOST_MCP_CLIENT_IDS,
  HostMcpRegistry,
  isHostMcpClientId,
  type HostMcpClientId,
  type HostMcpClientStatus,
} from './host-mcp.js';
import { getDefaultBaseDataDir, type VmRuntimeKind } from './platform.js';
import { runOperationalCliCommand } from './hi0-cli-ops.js';
import { OsUserManager } from './users.js';
import {
  executeUninstall,
  inspectUninstallPlan,
  type UninstallerDeps,
  type UninstallOptions,
  type UninstallPlan,
  type UninstallResult,
} from './uninstaller.js';
import { CURRENT_HI0_VERSION } from './update-checker.js';
import {
  generateUpdateSigningKeyPair,
  signReleaseManifest,
} from './update-signature.js';
import { resolveVmRuntimeKind } from './vm-driver-factory.js';

const execFileAsync = promisify(execFile);

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  detail: string;
  advice?: string;
  code?: string;
  params?: Record<string, string | number | boolean>;
  meta?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  runtimeKind: VmRuntimeKind;
  hubUrl: string;
  checks: DoctorCheckItem[];
  clients: {
    detected: number;
    connected: number;
    items: HostMcpClientStatus[];
  };
}

export interface SkillInstallTargetResult {
  targetDir: string;
  status: 'installed' | 'dry_run' | 'skipped' | 'error';
  filesCopied: string[];
  reason?: string;
}

export interface InitClientResult {
  id: HostMcpClientId;
  name: string;
  status: 'configured' | 'already_connected' | 'dry_run' | 'error';
  configPath: string;
  endpoint: string;
  error?: string;
}

export interface InitReport {
  ok: boolean;
  dryRun: boolean;
  hubUrl: string;
  clients: InitClientResult[];
  skills: SkillInstallTargetResult[];
  warnings: string[];
}

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface Hi0CliDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  hubUrl?: string;
  stdioCommand?: string;
  stdioScriptPath?: string;
  skillSourceDir?: string | null;
  pathExists?: (p: string) => boolean;
  fetchFn?: typeof fetch;
  execFn?: (file: string, args: string[], timeoutMs?: number) => Promise<ExecResult>;
  baseDataDir?: string;
  workspaceDir?: string | null;
  appBundlePath?: string | null;
  shellPid?: number | null;
  spawnDetachedCleanupFn?: UninstallerDeps['spawnDetachedCleanupFn'];
  stdoutWrite?: (chunk: string) => void;
  stderrWrite?: (chunk: string) => void;
  signal?: AbortSignal;
  sseIdleTimeoutMs?: number;
  sseReconnectDelayMs?: number;
}

const DEFAULT_HUB_URL = DEFAULT_HI0_HUB_URL;

function defaultExecFn(file: string, args: string[], timeoutMs = 5_000): Promise<ExecResult> {
  return execFileAsync(file, args, { timeout: timeoutMs, windowsHide: true })
    .then(({ stdout, stderr }) => ({
      ok: true,
      stdout: String(stdout ?? '').trim(),
      stderr: String(stderr ?? '').trim(),
    }))
    .catch((err: unknown) => {
      const e = err as { stdout?: string; stderr?: string; message?: string; code?: string };
      return {
        ok: false,
        stdout: String(e?.stdout ?? '').trim(),
        stderr: String(e?.stderr ?? '').trim(),
        error: e?.code === 'ENOENT' ? `${file} not found in PATH` : (e?.message ?? String(err)),
      };
    });
}

export function normalizeHubUrl(raw?: string): string {
  const value = (raw ?? '').trim() || DEFAULT_HUB_URL;
  return value.replace(/\/+$/, '');
}

export function resolveBundledSkillSourceDir(override?: string | null): string | null {
  if (override !== undefined) {
    if (!override) return null;
    const candidate = resolve(override);
    return existsSync(join(candidate, 'SKILL.md')) ? candidate : null;
  }
  const envDir = process.env.HI0_SKILL_SOURCE_DIR?.trim();
  if (envDir && existsSync(join(envDir, 'SKILL.md'))) {
    return resolve(envDir);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../../skills/hi0-computer'),
    resolve(here, '../../skills/hi0-computer'),
    resolve(here, '../skills/hi0-computer'),
    resolve(process.cwd(), 'skills/hi0-computer'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'SKILL.md'))) {
      return dir;
    }
  }
  return null;
}

export function resolveStdioScriptPath(override?: string): string {
  if (override?.trim()) return resolve(override.trim());
  const envPath =
    process.env.HI0_MCP_STDIO_PATH?.trim() || process.env.HI0_STDIO_SCRIPT_PATH?.trim();
  if (envPath) return resolve(envPath);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../mcp-server/dist/stdio.js'),
    resolve(here, '../../../packages/mcp-server/dist/stdio.js'),
    resolve(process.cwd(), 'packages/mcp-server/dist/stdio.js'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0];
}

function parseNodeMajor(rawVersion: string): number {
  const m = rawVersion.trim().replace(/^v/i, '').match(/^(\d+)/);
  return m ? Number(m[1]) : 0;
}

function assertNotSymlink(targetPath: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${targetPath}`);
    }
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ENOENT') return;
    throw err;
  }
}

function assertAncestorsNotSymlink(rootDir: string, targetPath: string): void {
  const absRoot = resolve(rootDir);
  let cursor = resolve(targetPath);
  while (cursor.length > absRoot.length && cursor.startsWith(absRoot)) {
    assertNotSymlink(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function copySkillDirRecursive(
  srcDir: string,
  destDir: string,
  relPrefix = '',
): string[] {
  assertNotSymlink(destDir);
  mkdirSync(destDir, { recursive: true });
  const copied: string[] = [];
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      copied.push(...copySkillDirRecursive(srcPath, destPath, relPath));
    } else if (entry.isFile()) {
      assertNotSymlink(destPath);
      copyFileSync(srcPath, destPath);
      copied.push(relPath);
    }
  }
  return copied;
}

export function resolveSkillInstallTargets(
  homeDir: string,
  options?: { includeClaude?: boolean; includeCodex?: boolean; pathExists?: (p: string) => boolean },
): string[] {
  const checkExists = options?.pathExists ?? existsSync;
  const targets = [join(homeDir, '.agents', 'skills', 'hi0-computer')];
  const claudeRoot = join(homeDir, '.claude');
  if (options?.includeClaude || checkExists(claudeRoot)) {
    targets.push(join(claudeRoot, 'skills', 'hi0-computer'));
  }
  const codexRoot = join(homeDir, '.codex');
  if (options?.includeCodex || checkExists(codexRoot)) {
    targets.push(join(codexRoot, 'skills', 'hi0-computer'));
  }
  return targets;
}

export function installHi0Skill(options: {
  sourceDir: string | null;
  homeDir: string;
  includeClaude?: boolean;
  includeCodex?: boolean;
  dryRun?: boolean;
  pathExists?: (p: string) => boolean;
}): SkillInstallTargetResult[] {
  const targets = resolveSkillInstallTargets(options.homeDir, {
    includeClaude: options.includeClaude,
    includeCodex: options.includeCodex,
    pathExists: options.pathExists,
  });
  if (!options.sourceDir || !existsSync(join(options.sourceDir, 'SKILL.md'))) {
    return targets.map((targetDir) => ({
      targetDir,
      status: 'error',
      filesCopied: [],
      reason: 'Bundled skills/hi0-computer/SKILL.md not found',
    }));
  }

  const results: SkillInstallTargetResult[] = [];
  for (const targetDir of targets) {
    if (options.dryRun) {
      results.push({
        targetDir,
        status: 'dry_run',
        filesCopied: ['SKILL.md', 'references/sdk-and-recipes.md'],
      });
      continue;
    }
    try {
      assertAncestorsNotSymlink(options.homeDir, targetDir);
      const filesCopied = copySkillDirRecursive(options.sourceDir, targetDir);
      results.push({
        targetDir,
        status: 'installed',
        filesCopied,
      });
    } catch (err) {
      results.push({
        targetDir,
        status: 'error',
        filesCopied: [],
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

export function removeHi0Skills(homeDir: string): {
  removed: string[];
  errors: Array<{ targetDir: string; error: string }>;
} {
  const candidates = [
    join(homeDir, '.agents', 'skills', 'hi0-computer'),
    join(homeDir, '.claude', 'skills', 'hi0-computer'),
    join(homeDir, '.codex', 'skills', 'hi0-computer'),
  ];
  const removed: string[] = [];
  const errors: Array<{ targetDir: string; error: string }> = [];
  for (const targetDir of candidates) {
    let st;
    try {
      st = lstatSync(targetDir);
    } catch (err) {
      if ((err as { code?: string })?.code === 'ENOENT') continue;
      errors.push({ targetDir, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    try {
      assertAncestorsNotSymlink(homeDir, targetDir);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to remove symlinked skill directory: ${targetDir}`);
      }
      rmSync(targetDir, { recursive: true, force: true });
      removed.push(targetDir);
    } catch (err) {
      errors.push({ targetDir, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { removed, errors };
}

async function checkVmRuntime(
  runtimeKind: VmRuntimeKind,
  execFn: (file: string, args: string[], timeoutMs?: number) => Promise<ExecResult>,
): Promise<DoctorCheckItem> {
  if (runtimeKind === 'apple-container') {
    const ver = await execFn('container', ['--version'], 5_000);
    if (!ver.ok) {
      return {
        id: 'vm-runtime',
        label: 'VM Runtime (Apple container)',
        status: 'fail',
        detail: ver.error || 'Apple container CLI not installed',
        advice: 'Install Apple container (brew install --cask container) or open Hi0 Computer to run guided setup.',
        code: 'vm_apple_not_installed',
        params: { runtime: 'Apple container' },
      };
    }
    const imgs = await execFn('container', ['image', 'ls'], 5_000);
    const hasImage = imgs.ok && /hi0-runtime/i.test(imgs.stdout);
    const versionLine = ver.stdout.split(/\r?\n/)[0] || 'installed';
    if (!imgs.ok) {
      return {
        id: 'vm-runtime',
        label: 'VM Runtime (Apple container)',
        status: 'warn',
        detail: `${versionLine} (container daemon not running yet)`,
        advice: 'Run `container system start` or launch Hi0 Computer.',
        code: 'vm_apple_daemon_stopped',
        params: { runtime: 'Apple container', version: versionLine },
      };
    }
    if (!hasImage) {
      return {
        id: 'vm-runtime',
        label: 'VM Runtime (Apple container)',
        status: 'warn',
        detail: `${versionLine} — hi0-runtime image not pulled yet`,
        advice: 'Launch Hi0 Computer once to download the hi0-runtime Linux image automatically.',
        code: 'vm_apple_image_missing',
        params: { runtime: 'Apple container', version: versionLine },
      };
    }
    return {
      id: 'vm-runtime',
      label: 'VM Runtime (Apple container)',
      status: 'pass',
      detail: `${versionLine}, hi0-runtime image ready`,
      code: 'vm_apple_ready',
      params: { runtime: 'Apple container', version: versionLine },
    };
  }

  if (runtimeKind === 'wsl2') {
    const st = await execFn('wsl.exe', ['--status'], 5_000);
    if (!st.ok) {
      return {
        id: 'vm-runtime',
        label: 'VM Runtime (WSL 2)',
        status: 'fail',
        detail: st.error || 'WSL 2 not available',
        advice: 'Run `wsl --install` or launch Hi0 Computer on Windows for guided WSL 2 setup.',
        code: 'vm_wsl2_unavailable',
        params: { runtime: 'WSL 2' },
      };
    }
    const list = await execFn('wsl.exe', ['-l', '-q'], 5_000);
    const hasDistro = list.ok && /(?:hi0-computer|hi0computer)/i.test(list.stdout.replace(/\0/g, ''));
    return hasDistro
      ? {
          id: 'vm-runtime',
          label: 'VM Runtime (WSL 2)',
          status: 'pass',
          detail: 'WSL 2 ready, Hi0Computer distro imported',
          code: 'vm_wsl2_ready',
          params: { runtime: 'WSL 2' },
        }
      : {
          id: 'vm-runtime',
          label: 'VM Runtime (WSL 2)',
          status: 'warn',
          detail: 'WSL 2 available, Hi0Computer distro not imported yet',
          advice: 'Launch Hi0 Computer once to import the Linux runtime distro.',
          code: 'vm_wsl2_distro_missing',
          params: { runtime: 'WSL 2' },
        };
  }

  const bin = runtimeKind === 'podman' ? 'podman' : 'docker';
  const ver = await execFn(bin, ['--version'], 5_000);
  if (!ver.ok) {
    return {
      id: 'vm-runtime',
      label: `VM Runtime (${bin})`,
      status: 'fail',
      detail: ver.error || `${bin} CLI not installed`,
      advice: `Install ${bin} or set HI0_VM_RUNTIME to an available backend.`,
      code: 'vm_cli_not_installed',
      params: { runtime: bin, bin },
    };
  }
  const info = await execFn(bin, ['info'], 5_000);
  const versionLine = ver.stdout.split(/\r?\n/)[0] || 'installed';
  if (!info.ok) {
    return {
      id: 'vm-runtime',
      label: `VM Runtime (${bin})`,
      status: 'warn',
      detail: `${versionLine} (daemon not reachable)`,
      advice: `Start the ${bin} daemon and re-run \`hi0 doctor\`.`,
      code: 'vm_cli_daemon_unreachable',
      params: { runtime: bin, bin, version: versionLine },
    };
  }
  return {
    id: 'vm-runtime',
    label: `VM Runtime (${bin})`,
    status: 'pass',
    detail: `${versionLine}, daemon reachable`,
    code: 'vm_cli_ready',
    params: { runtime: bin, bin, version: versionLine },
  };
}

async function checkHubStatus(
  hubUrl: string,
  fetchFn: typeof fetch,
): Promise<DoctorCheckItem> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_500);
  try {
    const res = await fetchFn(`${hubUrl}/api/status`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        id: 'hub-health',
        label: 'Hi0 Computer Hub',
        status: 'fail',
        detail: `HTTP ${res.status} from ${hubUrl}/api/status`,
        advice: `Check whether another process is occupying port ${DEFAULT_HI0_HUB_PORT}, or restart Hi0 Computer.`,
        code: 'hub_http_error',
        params: { status: res.status, hubUrl, port: DEFAULT_HI0_HUB_PORT },
      };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      control?: { state?: string; locked?: boolean };
      vmRunning?: boolean;
      waylandReady?: boolean;
      runtimeKind?: string;
    };
    const controlState = data.control?.state ?? 'unknown';
    const vmRunning = Boolean(data.vmRunning);
    const waylandReady = Boolean(data.waylandReady);
    if (!vmRunning || !waylandReady) {
      return {
        id: 'hub-health',
        label: 'Hi0 Computer Hub',
        status: 'warn',
        detail: `Reachable at ${hubUrl} (control=${controlState}, vmRunning=${vmRunning}, waylandReady=${waylandReady})`,
        advice: 'Wait for desktop boot to complete or check the Hi0 Computer window.',
        code: 'hub_booting',
        params: { hubUrl, controlState, vmRunning, waylandReady },
        meta: { controlState, vmRunning, waylandReady },
      };
    }
    return {
      id: 'hub-health',
      label: 'Hi0 Computer Hub',
      status: 'pass',
      detail: `Running at ${hubUrl} (control=${controlState}, Wayland ready)`,
      code: 'hub_ready',
      params: { hubUrl, controlState },
      meta: { controlState, vmRunning, waylandReady },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      id: 'hub-health',
      label: 'Hi0 Computer Hub',
      status: 'warn',
      detail: `Not running at ${hubUrl} (${msg})`,
      advice: 'Launch Hi0.app or run `pnpm hub:start` before connecting MCP clients.',
      code: 'hub_unreachable',
      params: { hubUrl },
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runDoctor(deps: Hi0CliDeps = {}): Promise<DoctorReport> {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const nodeVersion = deps.nodeVersion ?? process.version;
  const homeDir = deps.homeDir ?? homedir();
  const env = deps.env ?? process.env;
  const hubUrl = normalizeHubUrl(deps.hubUrl ?? env.HI0_HUB_URL);
  const fetchFn = deps.fetchFn ?? fetch;
  const execFn = deps.execFn ?? defaultExecFn;
  const checkExists = deps.pathExists ?? existsSync;
  const runtimeKind = resolveVmRuntimeKind({
    runtime: env.HI0_VM_RUNTIME,
    platform,
  });

  const checks: DoctorCheckItem[] = [];

  // 1. Node.js
  const major = parseNodeMajor(nodeVersion);
  checks.push(
    major >= 22
      ? {
          id: 'node-version',
          label: 'Node.js',
          status: 'pass',
          detail: `${nodeVersion} (>= 22 required)`,
          code: 'node_ok',
          params: { version: nodeVersion, minMajor: 22 },
        }
      : {
          id: 'node-version',
          label: 'Node.js',
          status: 'fail',
          detail: `${nodeVersion} is older than Node.js 22`,
          advice: 'Install Node.js >= 22 (e.g. via fnm, nvm, or nodejs.org).',
          code: 'node_too_old',
          params: { version: nodeVersion, minMajor: 22 },
        },
  );

  // 2. VM runtime + 3. Hub health (parallel)
  const [vmCheck, hubCheck] = await Promise.all([
    checkVmRuntime(runtimeKind, execFn),
    checkHubStatus(hubUrl, fetchFn),
  ]);
  checks.push(vmCheck, hubCheck);

  // 4. Host MCP clients
  const registry = new HostMcpRegistry({
    homeDir,
    hubUrl,
    stdioCommand: deps.stdioCommand ?? process.execPath,
    stdioScriptPath: resolveStdioScriptPath(deps.stdioScriptPath),
    pathExists: checkExists,
  });
  const allClients = registry.listClients();
  const detectedClients = allClients.filter((c) => c.detected);
  const connectedClients = allClients.filter((c) => c.connected);
  const disconnectedDetected = detectedClients.filter((c) => !c.connected);

  if (detectedClients.length === 0) {
    checks.push({
      id: 'mcp-clients',
      label: 'MCP Clients',
      status: 'warn',
      detail: 'No supported AI MCP clients detected on this machine',
      advice: `Configure any Streamable HTTP MCP client manually with URL ${hubUrl}/mcp.`,
      code: 'mcp_none_detected',
      params: { hubUrl },
    });
  } else if (connectedClients.length === 0) {
    const names = detectedClients.map((c) => c.name).join(', ');
    checks.push({
      id: 'mcp-clients',
      label: 'MCP Clients',
      status: 'warn',
      detail: `${detectedClients.length} detected (${names}), 0 connected`,
      advice: 'Run `pnpm hi0 init` (or open Settings -> AI Apps & Connections in Hi0 Computer) to connect them.',
      code: 'mcp_none_connected',
      params: { detected: detectedClients.length, names },
    });
  } else if (disconnectedDetected.length > 0) {
    const names = connectedClients.map((c) => c.name).join(', ');
    const missingIds = disconnectedDetected.map((c) => c.id).join(', ');
    checks.push({
      id: 'mcp-clients',
      label: 'MCP Clients',
      status: 'pass',
      detail: `${connectedClients.length}/${detectedClients.length} detected connected (${names})`,
      advice: `Unconnected detected clients: ${missingIds}. Run \`pnpm hi0 init\` to add them.`,
      code: 'mcp_partial_connected',
      params: {
        connected: connectedClients.length,
        detected: detectedClients.length,
        names,
        missingIds,
      },
    });
  } else {
    const names = connectedClients.map((c) => c.name).join(', ');
    checks.push({
      id: 'mcp-clients',
      label: 'MCP Clients',
      status: 'pass',
      detail: `${connectedClients.length}/${detectedClients.length} detected connected (${names})`,
      code: 'mcp_all_connected',
      params: {
        connected: connectedClients.length,
        detected: detectedClients.length,
        names,
      },
    });
  }

  // 5. Hi0 Computer Agent Skill
  const skillTargets = resolveSkillInstallTargets(homeDir, { pathExists: checkExists });
  const installedTargets = skillTargets.filter((dir) => checkExists(join(dir, 'SKILL.md')));
  if (installedTargets.length === skillTargets.length && installedTargets.length > 0) {
    const paths = installedTargets.join(', ');
    checks.push({
      id: 'agent-skill',
      label: 'Hi0 Computer Skill',
      status: 'pass',
      detail: `Installed at ${paths}`,
      code: 'skill_installed',
      params: { paths },
    });
  } else {
    const missing = skillTargets.filter((dir) => !checkExists(join(dir, 'SKILL.md')));
    const missingPaths = missing.join(', ');
    checks.push({
      id: 'agent-skill',
      label: 'Hi0 Computer Skill',
      status: 'warn',
      detail:
        installedTargets.length > 0
          ? `Partially installed (missing: ${missingPaths})`
          : 'Not installed in ~/.agents/skills/hi0-computer',
      advice: 'Run `pnpm hi0 init` (or `npx skills add Rowtion/hi0-computer`) to install the Code Mode skill.',
      code: installedTargets.length > 0 ? 'skill_partial' : 'skill_missing',
      params: installedTargets.length > 0 ? { missing: missingPaths } : {},
    });
  }

  const ok = !checks.some((c) => c.status === 'fail');
  return {
    ok,
    version: CURRENT_HI0_VERSION,
    platform,
    arch,
    runtimeKind,
    hubUrl,
    checks,
    clients: {
      detected: detectedClients.length,
      connected: connectedClients.length,
      items: allClients,
    },
  };
}

export interface RunInitOptions {
  clients?: string[];
  noSkill?: boolean;
  skillOnly?: boolean;
  force?: boolean;
  dryRun?: boolean;
}

export function runInit(options: RunInitOptions = {}, deps: Hi0CliDeps = {}): InitReport {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? homedir();
  const env = deps.env ?? process.env;
  const hubUrl = normalizeHubUrl(deps.hubUrl ?? env.HI0_HUB_URL);
  const checkExists = deps.pathExists ?? existsSync;
  const dryRun = Boolean(options.dryRun);
  const warnings: string[] = [];

  const baseDataDir =
    deps.baseDataDir ?? env.HI0_DATA_DIR ?? getDefaultBaseDataDir({ platform, homeDir });
  const osUsers = new OsUserManager({
    storePath: dryRun ? null : join(baseDataDir, 'users.json'),
  });

  const registry = new HostMcpRegistry({
    homeDir,
    hubUrl,
    stdioCommand: deps.stdioCommand ?? process.execPath,
    stdioScriptPath: resolveStdioScriptPath(deps.stdioScriptPath),
    pathExists: checkExists,
    getClientToken: (uid) => osUsers.get(uid)?.token,
  });

  const clientResults: InitClientResult[] = [];
  let selectedIds: HostMcpClientId[] = [];

  if (!options.skillOnly) {
    if (options.clients && options.clients.length > 0) {
      const invalid: string[] = [];
      for (const raw of options.clients) {
        const clean = raw.trim().toLowerCase();
        if (!clean) continue;
        if (!isHostMcpClientId(clean)) {
          invalid.push(raw);
        } else if (!selectedIds.includes(clean)) {
          selectedIds.push(clean);
        }
      }
      if (invalid.length > 0) {
        throw new Error(
          `Unknown client id(s): ${invalid.join(', ')}. Supported: ${HOST_MCP_CLIENT_IDS.join(', ')}`,
        );
      }
    } else {
      selectedIds = registry
        .listClients()
        .filter((c) => c.detected)
        .map((c) => c.id);
      if (selectedIds.length === 0) {
        warnings.push(
          `No MCP clients auto-detected. Pass --clients <id> (e.g. --clients claude-code,codex,cursor,gemini-cli) or point your client to ${hubUrl}/mcp.`,
        );
      }
    }

    for (const id of selectedIds) {
      const current = registry.getClient(id);
      if (!current) continue;
      if (current.connected && !options.force) {
        clientResults.push({
          id,
          name: current.name,
          status: 'already_connected',
          configPath: current.configPath,
          endpoint: current.endpoint,
        });
        continue;
      }
      if (dryRun) {
        clientResults.push({
          id,
          name: current.name,
          status: 'dry_run',
          configPath: current.configPath,
          endpoint: current.endpoint,
        });
        continue;
      }
      try {
        const osUser = osUsers.resolveOrCreate(id, 'mcp-host');
        const installed = registry.install(id, { token: osUser.token });
        clientResults.push({
          id,
          name: installed.client.name,
          status: 'configured',
          configPath: installed.client.configPath,
          endpoint: installed.client.endpoint,
        });
      } catch (err) {
        clientResults.push({
          id,
          name: current.name,
          status: 'error',
          configPath: current.configPath,
          endpoint: current.endpoint,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const skillResults = options.noSkill
    ? []
    : installHi0Skill({
        sourceDir: resolveBundledSkillSourceDir(deps.skillSourceDir),
        homeDir,
        includeClaude: selectedIds.includes('claude-code'),
        includeCodex: selectedIds.includes('codex'),
        dryRun,
        pathExists: checkExists,
      });

  const hasClientError = clientResults.some((c) => c.status === 'error');
  const hasSkillError = skillResults.some((s) => s.status === 'error');

  return {
    ok: !hasClientError && !hasSkillError,
    dryRun,
    hubUrl,
    clients: clientResults,
    skills: skillResults,
    warnings,
  };
}

export function formatDoctorReport(report: DoctorReport, verbose = false): string {
  const lines: string[] = [];
  lines.push(
    `Hi0 Computer Doctor v${report.version} (${report.platform}/${report.arch}, runtime=${report.runtimeKind})`,
  );
  lines.push('');

  for (const check of report.checks) {
    const icon = check.status === 'pass' ? '✔' : check.status === 'warn' ? '⚠' : '✖';
    lines.push(`  ${icon} ${check.label}: ${check.detail}`);
    if (check.advice && (check.status !== 'pass' || verbose)) {
      lines.push(`      → ${check.advice}`);
    }
  }

  if (verbose) {
    const detected = report.clients.items.filter((c) => c.detected || c.connected);
    if (detected.length > 0) {
      lines.push('');
      lines.push('  Detected MCP Clients:');
      for (const c of detected) {
        const tag = c.connected ? 'connected' : 'not connected';
        lines.push(`    - ${c.name} (${c.id}): ${tag} [${c.transport}] ${c.configPath}`);
      }
    }
  }

  const fails = report.checks.filter((c) => c.status === 'fail').length;
  const warns = report.checks.filter((c) => c.status === 'warn').length;
  lines.push('');
  lines.push(
    fails > 0
      ? `Result: ${fails} error(s), ${warns} warning(s).`
      : warns > 0
        ? `Result: ready with ${warns} warning(s).`
        : 'Result: all checks passed.',
  );
  return lines.join('\n');
}

export function formatInitReport(report: InitReport): string {
  const lines: string[] = [];
  const header = report.dryRun ? 'Hi0 Computer Init (dry run)' : 'Hi0 Computer Init';
  lines.push(`${header} — Hub: ${report.hubUrl}`);
  lines.push('');

  if (report.clients.length > 0) {
    lines.push('  MCP Clients:');
    for (const c of report.clients) {
      const icon = c.status === 'error' ? '✖' : c.status === 'already_connected' ? '•' : '✔';
      const label =
        c.status === 'configured'
          ? 'configured'
          : c.status === 'already_connected'
            ? 'already connected'
            : c.status === 'dry_run'
              ? 'would configure'
              : `error: ${c.error ?? 'unknown'}`;
      lines.push(`    ${icon} ${c.name} (${c.id}): ${label} → ${c.configPath}`);
    }
  }

  if (report.skills.length > 0) {
    if (report.clients.length > 0) lines.push('');
    lines.push('  Agent Skill (hi0-computer):');
    for (const s of report.skills) {
      const icon = s.status === 'error' ? '✖' : '✔';
      const label =
        s.status === 'installed'
          ? `installed (${s.filesCopied.length} files)`
          : s.status === 'dry_run'
            ? 'would install'
            : `error: ${s.reason ?? 'unknown'}`;
      lines.push(`    ${icon} ${label} → ${s.targetDir}`);
    }
  }

  for (const w of report.warnings) {
    lines.push('');
    lines.push(`  ⚠ ${w}`);
  }

  lines.push('');
  lines.push(
    report.dryRun
      ? 'Dry run complete — no files were modified.'
      : 'Done. Restart your MCP client if it was already open, then run `pnpm hi0 doctor` to verify.',
  );
  return lines.join('\n');
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatUninstallReport(
  plan: UninstallPlan,
  result: UninstallResult,
  requiresConfirmation = false,
): string {
  const lines: string[] = [];
  const modeLabel = result.dryRun
    ? requiresConfirmation
      ? 'preview (pass --yes to execute)'
      : 'dry run'
    : 'completed';
  lines.push(`Hi0 Computer Uninstall — ${modeLabel} (${plan.platform}, runtime=${plan.runtimeKind})`);
  lines.push('');

  lines.push('  Detected footprints:');
  lines.push(
    `    • Containers / VM: ${plan.containers.length > 0 ? plan.containers.join(', ') : 'none'}`,
  );
  if (plan.runtimeKind !== 'wsl2') {
    lines.push(
      `    • Runtime images: ${plan.images.length > 0 ? plan.images.join(', ') : 'none'}`,
    );
  }
  lines.push(
    `    • MCP client entries: ${
      plan.connectedMcpClients.length > 0
        ? plan.connectedMcpClients.map((c) => c.name).join(', ')
        : 'none'
    }`,
  );
  lines.push(
    `    • Installed skills: ${
      plan.installedSkillDirs.length > 0 ? plan.installedSkillDirs.join(', ') : 'none'
    }`,
  );
  const existingData = plan.appDataPaths.filter((p) => p.exists);
  lines.push(
    `    • App data & caches: ${existingData.length} location(s) (${formatBytes(plan.estimatedAppDataBytes)})`,
  );
  if (plan.workspaceDir) {
    const wsMeta = plan.workspaceProtectedReason
      ? `protected — ${plan.workspaceProtectedReason}`
      : plan.workspaceExists
        ? formatBytes(plan.workspaceBytes)
        : 'not found';
    lines.push(`    • Workspace: ${plan.workspaceDir} (${wsMeta})`);
  }
  if (plan.appBundlePath) {
    lines.push(`    • Desktop app bundle: ${plan.appBundlePath}`);
  }

  lines.push('');
  lines.push('  Actions:');
  for (const step of result.steps) {
    const icon =
      step.status === 'error'
        ? '✖'
        : step.status === 'skipped'
          ? '•'
          : step.status === 'dry_run'
            ? '◦'
            : '✔';
    lines.push(`    ${icon} [${step.id}] ${step.detail}`);
  }

  if (result.appleContainerUninstallCommand) {
    lines.push('');
    lines.push(
      `  Optional: to also remove Apple's container CLI itself, run:\n    ${result.appleContainerUninstallCommand}`,
    );
  }

  lines.push('');
  if (requiresConfirmation) {
    lines.push(
      'No files were deleted. Re-run with `--yes` to clean up (add `--all` to also stop Apple container engine and trash Hi0.app).',
    );
  } else if (result.dryRun) {
    lines.push('Dry run complete — no files were modified.');
  } else if (!result.ok) {
    lines.push(`Completed with ${result.errors.length} error(s).`);
  } else {
    lines.push('Hi0 Computer cleanup complete.');
  }
  return lines.join('\n');
}

export function formatHelpText(): string {
  return [
    `Hi0 Computer CLI v${CURRENT_HI0_VERSION}`,
    '',
    'Usage:',
    '  Operational commands (authenticated against local Hi0 Hub):',
    '  hi0 run <prompt> [--wait] [--title <title>] [--provider <id>] [--model <id>] [--mode <mode>] [--priority <level>] [--max-steps <n>] [--max-spend <usd>] [--timeout <ms>] [--url <hubUrl>] [--token <token>] [--json]',
    '      Create a managed agent session and run a task (add --wait to stream until completion).',
    '',
    '  hi0 sessions list [--limit <n>] [--url <hubUrl>] [--token <token>] [--json]',
    '  hi0 sessions get <sessionId> [--url <hubUrl>] [--token <token>] [--json]',
    '  hi0 sessions cancel <sessionId> [--url <hubUrl>] [--token <token>] [--json]',
    '      List, inspect, or cancel managed agent sessions.',
    '',
    '  hi0 logs [sessionId] [--follow|-f] [--after-seq <n>] [--timeout <ms>] [--url <hubUrl>] [--token <token>] [--json]',
    '      Replay or live-stream managed agent SSE events (NDJSON with --json).',
    '',
    '  hi0 queue list [--url <hubUrl>] [--token <token>] [--json]',
    '  hi0 queue add <prompt> [--title <title>] [--session <id>] [--priority <URGENT|HIGH|MEDIUM|LOW>] [--at <iso|ms>] [--paused] [--url <hubUrl>] [--token <token>] [--json]',
    '  hi0 queue pause|resume|cancel <taskId> [--url <hubUrl>] [--token <token>] [--json]',
    '      Inspect and manage the Hub task queue.',
    '',
    '  hi0 schedule list [--url <hubUrl>] [--token <token>] [--json]',
    '  hi0 schedule add <prompt> [--cron "<expr>"] [--at <iso|ms>] [--tz <iana>] [--title <title>] [--session <id>] [--priority <level>] [--misfire <coalesce|skip>] [--paused] [--url <hubUrl>] [--token <token>] [--json]',
    '  hi0 schedule pause|resume|cancel <scheduleId> [--url <hubUrl>] [--token <token>] [--json]',
    '      Inspect and manage one-shot or recurring cron schedules.',
    '',
    '  hi0 upload <filePath> [--name <filename>] [--url <hubUrl>] [--token <token>] [--json]',
    '      Stream a local file into the Hi0 workspace via POST /api/space/upload.',
    '',
    '  Setup & maintenance commands:',
    '  hi0 doctor [--url <hubUrl>] [--verbose] [--json] [--strict]',
    '      Diagnose Node.js, VM runtime, Hub health, connected MCP clients, and Agent Skill.',
    '',
    '  hi0 init [--url <hubUrl>] [--clients <id1,id2>] [--force] [--no-skill] [--skill-only] [--dry-run] [--json]',
    '      Auto-configure detected MCP clients (Claude Code, Codex, Cursor, Antigravity, Gemini CLI, ...)',
    '      and install the official hi0-computer Code Mode Agent Skill.',
    '',
    '  hi0 status [--url <hubUrl>] [--json]',
    '      Show live Hub status and connected MCP clients.',
    '',
    '  hi0 skills list [--json]',
    '  hi0 skills get [hi0-computer|sdk-and-recipes] [--full]',
    '      Inspect or print the version-matched bundled Agent Skill to stdout.',
    '',
    '  hi0 update keygen [--private-key <path>] [--json]',
    '  hi0 update sign <manifest.json> --private-key <path> [--out <path>]',
    '      Generate Ed25519 release signing keys or sign a latest.json update manifest.',
    '',
    '  hi0 uninstall [--yes] [--all] [--dry-run] [--keep-runtime] [--keep-mcp] [--keep-data] [--remove-workspace] [--stop-engine] [--remove-app] [--external-uninstall] [--json]',
    '      Cleanly remove Hi0 containers, runtime images, MCP configs, skills, and app caches.',
    '      Runs in preview mode unless --yes is passed.',
    '',
    'Auth resolution order: --token -> HI0_HUB_SESSION_TOKEN -> <dataDir>/hub-session.token (0600)',
    `Supported client IDs: ${HOST_MCP_CLIENT_IDS.join(', ')}`,
  ].join('\n');
}

export interface ParsedCliArgs {
  command: string;
  positionals: string[];
  url?: string;
  token?: string;
  clients?: string[];
  json: boolean;
  verbose: boolean;
  strict: boolean;
  noSkill: boolean;
  skillOnly: boolean;
  full: boolean;
  force: boolean;
  dryRun: boolean;
  yes: boolean;
  all: boolean;
  keepRuntime: boolean;
  keepMcp: boolean;
  keepData: boolean;
  removeWorkspace: boolean;
  stopEngine: boolean;
  removeApp: boolean;
  externalUninstall: boolean;
  privateKey?: string;
  outPath?: string;
  wait: boolean;
  follow: boolean;
  afterSeq?: number;
  name?: string;
  title?: string;
  provider?: string;
  model?: string;
  mode?: string;
  priority?: string;
  limit?: number;
  sessionId?: string;
  cron?: string;
  scheduledFor?: string;
  timezone?: string;
  misfirePolicy?: string;
  paused: boolean;
  maxSteps?: number;
  maxSpendUsd?: number;
  timeoutMs?: number;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const result: ParsedCliArgs = {
    command: 'help',
    positionals: [],
    json: false,
    verbose: false,
    strict: false,
    noSkill: false,
    skillOnly: false,
    full: false,
    force: false,
    dryRun: false,
    yes: false,
    all: false,
    keepRuntime: false,
    keepMcp: false,
    keepData: false,
    removeWorkspace: false,
    stopEngine: false,
    removeApp: false,
    externalUninstall: false,
    wait: false,
    follow: false,
    paused: false,
  };

  let positionalSet = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('-')) {
      if (!positionalSet) {
        result.command = arg.toLowerCase();
        positionalSet = true;
      } else {
        result.positionals.push(arg);
      }
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      result.command = 'help';
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      result.command = 'version';
      continue;
    }
    if (arg === '--json') {
      result.json = true;
      continue;
    }
    if (arg === '--verbose') {
      result.verbose = true;
      continue;
    }
    if (arg === '--strict') {
      result.strict = true;
      continue;
    }
    if (arg === '--no-skill') {
      result.noSkill = true;
      continue;
    }
    if (arg === '--skill-only') {
      result.skillOnly = true;
      continue;
    }
    if (arg === '--full') {
      result.full = true;
      continue;
    }
    if (arg === '--wait') {
      result.wait = true;
      continue;
    }
    if (arg === '--follow' || arg === '-f') {
      result.follow = true;
      continue;
    }
    if (arg === '--paused') {
      result.paused = true;
      continue;
    }
    if (arg === '--token' && argv[i + 1]) {
      result.token = argv[++i];
      continue;
    }
    if (arg.startsWith('--token=')) {
      result.token = arg.slice('--token='.length);
      continue;
    }
    if (arg === '--after-seq' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) result.afterSeq = Math.floor(n);
      continue;
    }
    if (arg.startsWith('--after-seq=')) {
      const n = Number(arg.slice('--after-seq='.length));
      if (Number.isFinite(n) && n >= 0) result.afterSeq = Math.floor(n);
      continue;
    }
    if (arg === '--name' && argv[i + 1]) {
      result.name = argv[++i];
      continue;
    }
    if (arg.startsWith('--name=')) {
      result.name = arg.slice('--name='.length);
      continue;
    }
    if (arg === '--title' && argv[i + 1]) {
      result.title = argv[++i];
      continue;
    }
    if (arg.startsWith('--title=')) {
      result.title = arg.slice('--title='.length);
      continue;
    }
    if (arg === '--provider' && argv[i + 1]) {
      result.provider = argv[++i];
      continue;
    }
    if (arg.startsWith('--provider=')) {
      result.provider = arg.slice('--provider='.length);
      continue;
    }
    if (arg === '--model' && argv[i + 1]) {
      result.model = argv[++i];
      continue;
    }
    if (arg.startsWith('--model=')) {
      result.model = arg.slice('--model='.length);
      continue;
    }
    if (arg === '--mode' && argv[i + 1]) {
      result.mode = argv[++i];
      continue;
    }
    if (arg.startsWith('--mode=')) {
      result.mode = arg.slice('--mode='.length);
      continue;
    }
    if (arg === '--priority' && argv[i + 1]) {
      result.priority = argv[++i];
      continue;
    }
    if (arg.startsWith('--priority=')) {
      result.priority = arg.slice('--priority='.length);
      continue;
    }
    if (arg === '--limit' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) result.limit = Math.floor(n);
      continue;
    }
    if (arg.startsWith('--limit=')) {
      const n = Number(arg.slice('--limit='.length));
      if (Number.isFinite(n) && n > 0) result.limit = Math.floor(n);
      continue;
    }
    if ((arg === '--session' || arg === '--session-id') && argv[i + 1]) {
      result.sessionId = argv[++i];
      continue;
    }
    if (arg.startsWith('--session=')) {
      result.sessionId = arg.slice('--session='.length);
      continue;
    }
    if (arg.startsWith('--session-id=')) {
      result.sessionId = arg.slice('--session-id='.length);
      continue;
    }
    if (arg === '--cron' && argv[i + 1]) {
      result.cron = argv[++i];
      continue;
    }
    if (arg.startsWith('--cron=')) {
      result.cron = arg.slice('--cron='.length);
      continue;
    }
    if ((arg === '--at' || arg === '--scheduled-for') && argv[i + 1]) {
      result.scheduledFor = argv[++i];
      continue;
    }
    if (arg.startsWith('--at=')) {
      result.scheduledFor = arg.slice('--at='.length);
      continue;
    }
    if (arg.startsWith('--scheduled-for=')) {
      result.scheduledFor = arg.slice('--scheduled-for='.length);
      continue;
    }
    if ((arg === '--tz' || arg === '--timezone') && argv[i + 1]) {
      result.timezone = argv[++i];
      continue;
    }
    if (arg.startsWith('--tz=')) {
      result.timezone = arg.slice('--tz='.length);
      continue;
    }
    if (arg.startsWith('--timezone=')) {
      result.timezone = arg.slice('--timezone='.length);
      continue;
    }
    if ((arg === '--misfire' || arg === '--misfire-policy') && argv[i + 1]) {
      result.misfirePolicy = argv[++i];
      continue;
    }
    if (arg.startsWith('--misfire=')) {
      result.misfirePolicy = arg.slice('--misfire='.length);
      continue;
    }
    if (arg.startsWith('--misfire-policy=')) {
      result.misfirePolicy = arg.slice('--misfire-policy='.length);
      continue;
    }
    if (arg === '--max-steps' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) result.maxSteps = Math.floor(n);
      continue;
    }
    if (arg.startsWith('--max-steps=')) {
      const n = Number(arg.slice('--max-steps='.length));
      if (Number.isFinite(n) && n > 0) result.maxSteps = Math.floor(n);
      continue;
    }
    if (arg === '--max-spend' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) result.maxSpendUsd = n;
      continue;
    }
    if (arg.startsWith('--max-spend=')) {
      const n = Number(arg.slice('--max-spend='.length));
      if (Number.isFinite(n) && n > 0) result.maxSpendUsd = n;
      continue;
    }
    if (arg === '--timeout' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) result.timeoutMs = Math.floor(n);
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      const n = Number(arg.slice('--timeout='.length));
      if (Number.isFinite(n) && n > 0) result.timeoutMs = Math.floor(n);
      continue;
    }
    if (arg === '--private-key' && argv[i + 1]) {
      result.privateKey = argv[++i];
      continue;
    }
    if (arg.startsWith('--private-key=')) {
      result.privateKey = arg.slice('--private-key='.length);
      continue;
    }
    if (arg === '--out' && argv[i + 1]) {
      result.outPath = argv[++i];
      continue;
    }
    if (arg.startsWith('--out=')) {
      result.outPath = arg.slice('--out='.length);
      continue;
    }
    if (arg === '--force') {
      result.force = true;
      continue;
    }
    if (arg === '--dry-run') {
      result.dryRun = true;
      continue;
    }
    if (arg === '--yes' || arg === '-y') {
      result.yes = true;
      continue;
    }
    if (arg === '--all') {
      result.all = true;
      continue;
    }
    if (arg === '--keep-runtime') {
      result.keepRuntime = true;
      continue;
    }
    if (arg === '--keep-mcp') {
      result.keepMcp = true;
      continue;
    }
    if (arg === '--keep-data') {
      result.keepData = true;
      continue;
    }
    if (arg === '--remove-workspace') {
      result.removeWorkspace = true;
      continue;
    }
    if (arg === '--stop-engine') {
      result.stopEngine = true;
      continue;
    }
    if (arg === '--remove-app') {
      result.removeApp = true;
      continue;
    }
    if (arg === '--external-uninstall') {
      result.externalUninstall = true;
      continue;
    }
    if (arg === '--url' && argv[i + 1]) {
      result.url = argv[++i];
      continue;
    }
    if (arg.startsWith('--url=')) {
      result.url = arg.slice('--url='.length);
      continue;
    }
    if ((arg === '--clients' || arg === '--client') && argv[i + 1]) {
      const next = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      result.clients = [...(result.clients ?? []), ...next];
      continue;
    }
    if (arg.startsWith('--clients=')) {
      const next = arg.slice('--clients='.length).split(',').map((s) => s.trim()).filter(Boolean);
      result.clients = [...(result.clients ?? []), ...next];
      continue;
    }
  }
  return result;
}

export async function runCli(
  argv: readonly string[],
  deps: Hi0CliDeps = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const parsed = parseCliArgs(argv);
  const mergedDeps: Hi0CliDeps = {
    ...deps,
    ...(parsed.url ? { hubUrl: parsed.url } : {}),
  };

  if (parsed.command === 'version') {
    return { exitCode: 0, stdout: `hi0-computer ${CURRENT_HI0_VERSION}\n`, stderr: '' };
  }
  if (parsed.command === 'help') {
    return { exitCode: 0, stdout: `${formatHelpText()}\n`, stderr: '' };
  }

  const operationalResult = await runOperationalCliCommand(parsed, {
    platform: mergedDeps.platform,
    homeDir: mergedDeps.homeDir,
    env: mergedDeps.env,
    hubUrl: normalizeHubUrl(mergedDeps.hubUrl ?? mergedDeps.env?.HI0_HUB_URL ?? process.env.HI0_HUB_URL),
    baseDataDir: mergedDeps.baseDataDir,
    fetchFn: mergedDeps.fetchFn,
    stdoutWrite: mergedDeps.stdoutWrite,
    stderrWrite: mergedDeps.stderrWrite,
    signal: mergedDeps.signal,
    sseIdleTimeoutMs: mergedDeps.sseIdleTimeoutMs,
    sseReconnectDelayMs: mergedDeps.sseReconnectDelayMs,
  });
  if (operationalResult !== null) {
    return operationalResult;
  }

  if (parsed.command === 'doctor' || parsed.command === 'status') {
    const report = await runDoctor(mergedDeps);
    const hasWarn = report.checks.some((c) => c.status === 'warn');
    const exitCode = !report.ok || (parsed.strict && hasWarn) ? 1 : 0;
    const out = parsed.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${formatDoctorReport(report, parsed.verbose || parsed.command === 'status')}\n`;
    return { exitCode, stdout: out, stderr: '' };
  }

  if (parsed.command === 'init' || parsed.command === 'install') {
    try {
      const report = runInit(
        {
          clients: parsed.clients,
          noSkill: parsed.noSkill,
          skillOnly: parsed.skillOnly,
          force: parsed.force,
          dryRun: parsed.dryRun,
        },
        mergedDeps,
      );
      const out = parsed.json
        ? `${JSON.stringify(report, null, 2)}\n`
        : `${formatInitReport(report)}\n`;
      return { exitCode: report.ok ? 0 : 1, stdout: out, stderr: '' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { exitCode: 1, stdout: '', stderr: `${message}\n` };
    }
  }

  if (parsed.command === 'skills' || parsed.command === 'skill') {
    const sub = (parsed.positionals[0] ?? 'list').toLowerCase();
    const skillDir = mergedDeps.skillSourceDir ?? resolveBundledSkillSourceDir();
    if (!skillDir || !existsSync(join(skillDir, 'SKILL.md'))) {
      return { exitCode: 1, stdout: '', stderr: 'Bundled skills/hi0-computer/SKILL.md not found\n' };
    }
    const refPath = join(skillDir, 'references', 'sdk-and-recipes.md');
    const available = [
      {
        name: 'hi0-computer',
        version: CURRENT_HI0_VERSION,
        path: join(skillDir, 'SKILL.md'),
        hasReferences: existsSync(refPath),
      },
      ...(existsSync(refPath)
        ? [{ name: 'sdk-and-recipes', version: CURRENT_HI0_VERSION, path: refPath, hasReferences: false }]
        : []),
    ];
    if (sub === 'list') {
      if (parsed.json) {
        return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, version: CURRENT_HI0_VERSION, skills: available }, null, 2)}\n`, stderr: '' };
      }
      const lines = [
        `Hi0 Computer Bundled Skills (v${CURRENT_HI0_VERSION}):`,
        '  hi0-computer      Discovery stub for Code Mode MCP (pass --full to include SDK & recipes)',
        ...(existsSync(refPath) ? ['  sdk-and-recipes   Full hi0 Python/JS SDK & recipe reference'] : []),
        '',
        'Install via skills.sh: npx skills add Rowtion/hi0-computer',
      ];
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
    }
    if (sub === 'get') {
      const target = (parsed.positionals[1] ?? 'hi0-computer').toLowerCase();
      if (target === 'sdk-and-recipes' || target === 'sdk' || target === 'recipes') {
        if (!existsSync(refPath)) {
          return { exitCode: 1, stdout: '', stderr: 'Bundled references/sdk-and-recipes.md not found\n' };
        }
        return { exitCode: 0, stdout: `${readFileSync(refPath, 'utf8').trimEnd()}\n`, stderr: '' };
      }
      if (target === 'hi0-computer' || target === 'core' || target === 'default') {
        const parts = [readFileSync(join(skillDir, 'SKILL.md'), 'utf8').trimEnd()];
        if (parsed.full && existsSync(refPath)) {
          parts.push(readFileSync(refPath, 'utf8').trimEnd());
        }
        return { exitCode: 0, stdout: `${parts.join('\n\n---\n\n')}\n`, stderr: '' };
      }
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Unknown skill: ${target}. Available: ${available.map((s) => s.name).join(', ')}\n`,
      };
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Unknown skills subcommand: ${sub}. Use "hi0 skills list" or "hi0 skills get [hi0-computer] [--full]".\n`,
    };
  }

  if (parsed.command === 'update') {
    const sub = (parsed.positionals[0] ?? '').toLowerCase();
    if (sub === 'keygen') {
      const kp = generateUpdateSigningKeyPair();
      if (parsed.privateKey) {
        const keyPath = resolve(parsed.privateKey);
        mkdirSync(dirname(keyPath), { recursive: true });
        writeFileSync(keyPath, kp.privateKeyPem, { encoding: 'utf8', mode: 0o600 });
        try {
          chmodSync(keyPath, 0o600);
        } catch {
          // Windows does not enforce POSIX chmod
        }
        const out = parsed.json
          ? `${JSON.stringify({ ok: true, privateKeyPath: keyPath, publicKeyBase64: kp.publicKeyBase64 }, null, 2)}\n`
          : `Private key written to ${keyPath} (mode 0600)\nPublic key (HI0_UPDATE_PUBLIC_KEY): ${kp.publicKeyBase64}\n`;
        return { exitCode: 0, stdout: out, stderr: '' };
      }
      const out = parsed.json
        ? `${JSON.stringify({ ok: true, publicKeyBase64: kp.publicKeyBase64, privateKeyPem: kp.privateKeyPem }, null, 2)}\n`
        : `Public key (HI0_UPDATE_PUBLIC_KEY): ${kp.publicKeyBase64}\n\n${kp.privateKeyPem}`;
      return { exitCode: 0, stdout: out, stderr: '' };
    }
    if (sub === 'sign') {
      const manifestArg = parsed.positionals[1];
      if (!manifestArg) {
        return { exitCode: 1, stdout: '', stderr: 'Missing manifest path: hi0 update sign <manifest.json> --private-key <path>\n' };
      }
      if (!parsed.privateKey) {
        return { exitCode: 1, stdout: '', stderr: 'Missing --private-key <path>\n' };
      }
      try {
        const manifestPath = resolve(manifestArg);
        const keyPem = readFileSync(resolve(parsed.privateKey), 'utf8');
        const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        const signed = signReleaseManifest(rawManifest, keyPem);
        const outFile = resolve(parsed.outPath ?? manifestPath);
        writeFileSync(outFile, `${JSON.stringify(signed, null, 2)}\n`, 'utf8');
        const out = parsed.json
          ? `${JSON.stringify({ ok: true, path: outFile, signatureAlg: signed.signatureAlg, signature: signed.signature }, null, 2)}\n`
          : `Signed ${outFile} (ed25519)\n`;
        return { exitCode: 0, stdout: out, stderr: '' };
      } catch (err) {
        return { exitCode: 1, stdout: '', stderr: `${err instanceof Error ? err.message : String(err)}\n` };
      }
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Unknown update subcommand: ${sub || '(none)'}. Use "hi0 update keygen" or "hi0 update sign".\n`,
    };
  }

  if (parsed.command === 'uninstall' || parsed.command === 'clean') {
    const requiresConfirmation = !parsed.dryRun && !parsed.yes;
    const effectiveDryRun = parsed.dryRun || requiresConfirmation;
    const uninstallerDeps: UninstallerDeps = {
      platform: mergedDeps.platform,
      homeDir: mergedDeps.homeDir,
      env: mergedDeps.env,
      baseDataDir: mergedDeps.baseDataDir,
      workspaceDir: mergedDeps.workspaceDir,
      hubUrl: mergedDeps.hubUrl,
      stdioCommand: mergedDeps.stdioCommand,
      stdioScriptPath: mergedDeps.stdioScriptPath ?? resolveStdioScriptPath(),
      appBundlePath: mergedDeps.appBundlePath,
      shellPid: mergedDeps.shellPid,
      execFn: mergedDeps.execFn,
      spawnDetachedCleanupFn: mergedDeps.spawnDetachedCleanupFn,
    };
    const uninstallOptions: UninstallOptions = {
      removeRuntime: !parsed.keepRuntime,
      removeMcpAndSkills: !parsed.keepMcp,
      removeAppData: !parsed.keepData,
      removeWorkspace: parsed.removeWorkspace,
      stopContainerEngine: parsed.stopEngine || parsed.all,
      removeAppBundle: parsed.removeApp || parsed.all,
      externalUninstall: parsed.externalUninstall,
      dryRun: effectiveDryRun,
    };
    const plan = await inspectUninstallPlan(uninstallerDeps, {
      externalUninstall: parsed.externalUninstall,
    });
    const result = await executeUninstall(uninstallOptions, uninstallerDeps);
    const out = parsed.json
      ? `${JSON.stringify({ ok: result.ok, dryRun: effectiveDryRun, requiresConfirmation, plan, result }, null, 2)}\n`
      : `${formatUninstallReport(plan, result, requiresConfirmation)}\n`;
    return { exitCode: result.ok ? 0 : 1, stdout: out, stderr: '' };
  }

  return {
    exitCode: 1,
    stdout: '',
    stderr: `Unknown command: ${parsed.command}\n\n${formatHelpText()}\n`,
  };
}

// Run when invoked directly as a CLI entrypoint
const isMainModule =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const abortController = new AbortController();
  const onSigint = () => {
    abortController.abort();
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigint);

  runCli(process.argv.slice(2), {
    stdoutWrite: (chunk) => {
      process.stdout.write(chunk);
    },
    stderrWrite: (chunk) => {
      process.stderr.write(chunk);
    },
    signal: abortController.signal,
  })
    .then(({ exitCode, stdout, stderr }) => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigint);
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
      process.exitCode = exitCode;
    })
    .catch((err) => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigint);
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
