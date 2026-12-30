import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { realpath as realpathAsync } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import { spawnDetachedSafely } from './emitter-lifecycle.js';

const execFileAsync = promisify(execFile);

export type HostPlatform = 'darwin' | 'win32' | 'linux';
export type GuestArch = 'arm64' | 'amd64';
export type VmRuntimeKind = 'apple-container' | 'wsl2' | 'docker' | 'podman';

export function getHostPlatform(platform: NodeJS.Platform = process.platform): HostPlatform {
  if (platform === 'darwin') return 'darwin';
  if (platform === 'win32') return 'win32';
  return 'linux';
}

export function getDefaultGuestArch(
  arch: string = process.arch,
  platform: NodeJS.Platform = process.platform,
): GuestArch {
  const norm = arch.trim().toLowerCase();
  if (norm === 'arm64' || norm === 'aarch64') return 'arm64';
  if (norm === 'x64' || norm === 'amd64' || norm === 'x86_64') return 'amd64';
  return platform === 'darwin' ? 'arm64' : 'amd64';
}

export function getDefaultBaseDataDir(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  localAppData?: string;
  xdgDataHome?: string;
}): string {
  const platform = options?.platform ?? process.platform;
  const home = options?.homeDir ?? homedir();
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Hi0');
  }
  if (platform === 'win32') {
    const localAppData =
      options?.localAppData ?? process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    return join(localAppData, 'Hi0');
  }
  const xdgData = options?.xdgDataHome ?? process.env.XDG_DATA_HOME ?? join(home, '.local', 'share');
  return join(xdgData, 'hi0');
}

export function resolvePlatformLogsDir(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  localAppData?: string;
  xdgDataHome?: string;
}): string {
  const platform = options?.platform ?? process.platform;
  const home = options?.homeDir ?? homedir();
  if (platform === 'darwin') {
    return join(home, 'Library', 'Logs', 'Hi0');
  }
  if (platform === 'win32') {
    const localAppData =
      options?.localAppData ?? process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    const primary = join(localAppData, 'Hi0', 'logs');
    if (existsSync(primary)) return primary;
    const legacy = join(localAppData, 'Hi0Computer', 'logs');
    if (existsSync(legacy)) return legacy;
    return primary;
  }
  const xdgData = options?.xdgDataHome ?? process.env.XDG_DATA_HOME ?? join(home, '.local', 'share');
  return join(xdgData, 'hi0-computer', 'logs');
}

export function buildHostToolEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== 'darwin') {
    return { ...baseEnv };
  }
  const currentPath = baseEnv.PATH ?? '';
  const pathSep = ':';
  const pathEntries = currentPath.split(pathSep).filter(Boolean);
  const missingDirs = ['/opt/homebrew/bin', '/usr/local/bin'].filter(
    (dir) => !pathEntries.includes(dir),
  );
  const nextPath =
    missingDirs.length === 0
      ? currentPath
      : currentPath
        ? `${missingDirs.join(pathSep)}${pathSep}${currentPath}`
        : missingDirs.join(pathSep);
  return {
    ...baseEnv,
    PATH: nextPath,
  };
}

/**
 * Normalize a host path for prefix/equality comparisons.
 * On Windows and macOS (default case-insensitive APFS/HFS+), fold case so
 * uppercase path variants cannot bypass sensitive-root or containment checks.
 */
export function normalizeComparablePath(
  inputPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const nfc = inputPath.normalize('NFC');
  if (platform === 'win32') {
    let norm = nfc.replace(/\//g, '\\').replace(/\\+$/, '');
    // Preserve drive root trailing backslash (e.g. "c:\")
    if (/^[a-zA-Z]:$/.test(norm)) {
      norm += '\\';
    }
    return norm.toLowerCase();
  }
  const norm = nfc.replace(/\/+$/, '') || '/';
  return platform === 'darwin' ? norm.toLowerCase() : norm;
}

export function isPathEqualOrInside(
  candidatePath: string,
  rootPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const cand = normalizeComparablePath(candidatePath, platform);
  const root = normalizeComparablePath(rootPath, platform);
  if (cand === root) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return cand.startsWith(prefix);
}

export function isWindowsDriveRoot(inputPath: string): boolean {
  return /^[a-zA-Z]:[\\/]*$/.test(inputPath.trim());
}

/**
 * Executable / script / bundle / launcher extensions that must NEVER be launched
 * directly by host OS from Space ("reveal" in file manager instead), regardless of
 * whether the target is a regular file or a macOS bundle directory (e.g. `.app`).
 */
const UNSAFE_DIRECT_OPEN_EXT_RE =
  /\.(sh|bash|zsh|command|tool|terminal|inetloc|webloc|fileloc|app|dmg|pkg|mpkg|xip|deb|appimage|run|bin|exe|msi|msix|bat|cmd|com|cpl|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|url|pif|scr|reg|scpt|scptd|applescript|workflow|action|osax|prefpane|qlgenerator|saver|wdgt|plugin|bundle|kext|jar|desktop|appref-ms|gadget|inf|msc|msp|mst|ocx|dll|dylib|so)$/i;

export function isUnsafeDirectOpenFile(filePath: string): boolean {
  return UNSAFE_DIRECT_OPEN_EXT_RE.test(filePath.toLowerCase());
}

/**
 * Check whether a Space target (file OR directory) must never be opened/executed
 * directly by the host OS. On macOS, `.app`, `.workflow`, `.action`, `.pkg`, `.scptd`,
 * and any directory containing `Contents/Info.plist` are executable bundles despite
 * `statSync(path).isFile() === false`.
 */
export function isUnsafeDirectOpenTarget(
  targetPath: string,
  isFile: boolean,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (isUnsafeDirectOpenFile(targetPath)) return true;
  if (!isFile && platform === 'darwin') {
    try {
      if (existsSync(join(targetPath, 'Contents', 'Info.plist'))) return true;
    } catch {
      // Ignore stat errors
    }
  }
  return false;
}

/**
 * Decode stdout/stderr from `wsl.exe`, which emits UTF-16LE on older Windows builds
 * (or when WSL_UTF8=1 is not honored by a subcommand) and UTF-8 on newer builds.
 */
export function decodeWslOutput(buf: Buffer | string): string {
  if (typeof buf === 'string') {
    return buf.replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  }
  if (buf.length === 0) return '';
  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  }
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  }
  // Heuristic for BOM-less UTF-16LE (including CJK text with only sparse ASCII punctuation/newlines):
  // Valid UTF-8 text from wsl.exe never contains NUL bytes; UTF-16LE has 0x00 in odd byte positions for any ASCII char.
  if (buf.length % 2 === 0) {
    let oddNul = 0;
    let evenNul = 0;
    const sampleLen = Math.min(buf.length, 512);
    for (let i = 0; i < sampleLen; i += 2) {
      if (buf[i] === 0) evenNul += 1;
      if (buf[i + 1] === 0) oddNul += 1;
    }
    if (oddNul > 0 && evenNul === 0) {
      return buf.toString('utf16le').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
    }
    // Pure non-ASCII CJK UTF-16LE (zero ASCII chars) is almost always invalid UTF-8
    try {
      const strictUtf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      return strictUtf8.replace(/^\uFEFF/, '').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
    } catch {
      return buf.toString('utf16le').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
    }
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
}

export async function openPathInHostFileManager(
  targetPath: string,
  options: {
    mode: 'reveal' | 'open';
    isFile: boolean;
    platform?: NodeJS.Platform;
    execFn?: typeof execFileAsync;
  },
): Promise<'reveal' | 'open'> {
  const platform = options.platform ?? process.platform;
  const run = options.execFn ?? execFileAsync;
  const isUnsafe = isUnsafeDirectOpenTarget(targetPath, options.isFile, platform);
  const shouldReveal = isUnsafe || (options.isFile && options.mode === 'reveal');
  const effectiveMode: 'reveal' | 'open' = shouldReveal ? 'reveal' : 'open';

  if (platform === 'darwin') {
    const args = shouldReveal ? ['-R', targetPath] : [targetPath];
    await run('open', args, { timeout: 5_000 });
    return args[0] === '-R' ? 'reveal' : 'open';
  }

  if (platform === 'win32') {
    const winPath = targetPath.replace(/\//g, '\\');
    if (shouldReveal) {
      // explorer.exe often exits with code 1 even when it successfully opens the folder & selects the file
      try {
        await run('explorer.exe', [`/select,${winPath}`], { timeout: 5_000 });
      } catch (err) {
        const code = (err as { code?: number | string })?.code;
        if (code !== 1) throw err;
      }
      return 'reveal';
    }
    if (!options.isFile) {
      try {
        await run('explorer.exe', [winPath], { timeout: 5_000 });
      } catch (err) {
        const code = (err as { code?: number | string })?.code;
        if (code !== 1) throw err;
      }
      return 'open';
    }
    // Safe non-executable file open without invoking cmd.exe shell parsing
    await run('rundll32.exe', ['url.dll,FileProtocolHandler', winPath], { timeout: 5_000 });
    return 'open';
  }

  // Linux fallback
  const linuxTarget = shouldReveal ? dirname(targetPath) : targetPath;
  await run('xdg-open', [linuxTarget], { timeout: 5_000 });
  return effectiveMode;
}

export async function openExternalUrlOnHost(
  url: string,
  options?: { platform?: NodeJS.Platform; execFn?: typeof execFileAsync },
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error('Invalid external URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed external URL protocol: ${parsed.protocol}`);
  }
  const safeUrl = parsed.toString();
  const platform = options?.platform ?? process.platform;
  const run = options?.execFn ?? execFileAsync;
  if (platform === 'darwin') {
    await run('open', [safeUrl], { timeout: 5_000 });
    return;
  }
  if (platform === 'win32') {
    await run('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl], { timeout: 5_000 });
    return;
  }
  await run('xdg-open', [safeUrl], { timeout: 5_000 });
}

export interface KillProcessTreeOptions {
  /** Whether the child was spawned with `detached: true` on POSIX (has its own process group). */
  detached?: boolean;
  /** Grace period in ms between SIGTERM and SIGKILL on POSIX, or taskkill fallback timeout on win32 (default: 1500). */
  graceMs?: number;
  /** Optional spawn override for testing win32 taskkill behavior. */
  spawnFn?: typeof spawn;
  /** Optional environment override for resolving %SystemRoot% on win32. */
  env?: NodeJS.ProcessEnv;
  /** Optional logger override for structured spawn error diagnostics. */
  logger?: (message: string) => void;
}

export function killProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
  options?: KillProcessTreeOptions,
): void {
  const pid = child.pid;
  if (platform === 'win32' && typeof pid === 'number' && pid > 0) {
    const isChildAlive = (): boolean => child.exitCode === null && child.signalCode === null;
    const graceMs = Math.max(0, options?.graceMs ?? 1500);
    const env = options?.env ?? process.env;
    const sysRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
    const taskkillBin = win32.join(sysRoot, 'System32', 'taskkill.exe');

    let fallbackTriggered = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const detachChildExit = (): void => {
      if (typeof child.off === 'function') {
        child.off('exit', onChildExit);
      } else if (typeof child.removeListener === 'function') {
        child.removeListener('exit', onChildExit);
      }
    };

    const clearFallbackTimer = (): void => {
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      detachChildExit();
    };

    const onChildExit = (): void => {
      clearFallbackTimer();
    };

    const triggerFallbackKill = (): void => {
      if (fallbackTriggered) return;
      fallbackTriggered = true;
      clearFallbackTimer();
      if (!isChildAlive()) return;
      try {
        child.kill();
      } catch {
        // Ignore
      }
    };

    try {
      const taskkillProc = spawnDetachedSafely(
        taskkillBin,
        ['/PID', String(pid), '/T', '/F'],
        {
          stdio: 'ignore',
          windowsHide: true,
          spawnFn: options?.spawnFn,
          logger: options?.logger,
          onError: () => {
            triggerFallbackKill();
          },
        },
        {
          subsystem: 'platform',
          operation: 'kill-process-tree-taskkill',
          detail: `pid=${pid}`,
        },
      );

      if (taskkillProc.exitCode !== null || taskkillProc.signalCode !== null) {
        if (taskkillProc.exitCode !== 0 || taskkillProc.signalCode !== null) {
          triggerFallbackKill();
        }
        return;
      }

      if (isChildAlive()) {
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null;
          triggerFallbackKill();
        }, graceMs);
        fallbackTimer.unref();
        child.once('exit', onChildExit);
      }

      taskkillProc.once('exit', (code, signal) => {
        clearFallbackTimer();
        if ((code !== 0 || signal !== null) && isChildAlive()) {
          triggerFallbackKill();
        }
      });
    } catch {
      triggerFallbackKill();
    }
    return;
  }

  const sendPosixSignal = (signal: NodeJS.Signals): void => {
    if (options?.detached && typeof pid === 'number' && pid > 0) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fall back to signaling the direct child if process-group signaling fails
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Ignore
    }
  };

  sendPosixSignal('SIGTERM');
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const graceMs = Math.max(0, options?.graceMs ?? 1500);
  const forceTimer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    sendPosixSignal('SIGKILL');
  }, graceMs);
  forceTimer.unref();

  child.once('exit', () => {
    clearTimeout(forceTimer);
  });
}

export interface HostCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  encoding?: 'utf8' | 'buffer';
  windowsHide?: boolean;
  stdin?: string | Buffer;
  killGraceMs?: number;
  detached?: boolean;
  signal?: AbortSignal;
}

export interface HostCommandError extends Error {
  code?: number | string | null;
  signal?: NodeJS.Signals | null;
  killed?: boolean;
  timedOut?: boolean;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}

export function execHostCommand(
  file: string,
  args: readonly string[],
  options: HostCommandOptions & { encoding: 'buffer' },
): Promise<{ stdout: Buffer; stderr: Buffer }>;
export function execHostCommand(
  file: string,
  args?: readonly string[],
  options?: HostCommandOptions & { encoding?: 'utf8' },
): Promise<{ stdout: string; stderr: string }>;
export function execHostCommand(
  file: string,
  args?: readonly string[],
  options?: HostCommandOptions,
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;
export function execHostCommand(
  file: string,
  args: readonly string[] = [],
  options: HostCommandOptions = {},
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const toAbortError = (reason: unknown): Error =>
    reason instanceof Error
      ? reason
      : Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
          code: 'ABORT_ERR',
        });

  if (options.signal?.aborted) {
    return Promise.reject(toAbortError(options.signal.reason));
  }

  const timeoutMs = options.timeout ?? 60_000;
  const maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024;
  const encoding = options.encoding ?? 'utf8';
  const hasStdin = options.stdin !== undefined;
  const useDetached = options.detached ?? process.platform !== 'win32';

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: options.windowsHide ?? true,
      detached: useDetached,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const decodeOutput = (chunks: Buffer[]): string | Buffer => {
      const combined = Buffer.concat(chunks);
      return encoding === 'buffer' ? combined : combined.toString('utf8');
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      killProcessTree(child, process.platform, {
        detached: useDetached,
        graceMs: options.killGraceMs,
      });
      child.unref();
      rejectPromise(toAbortError(options.signal?.reason));
    };

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      options.signal?.removeEventListener('abort', onAbort);
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        killProcessTree(child, process.platform, {
          detached: useDetached,
          graceMs: options.killGraceMs,
        });
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();

        const timeoutErr = new Error(
          `Command "${file}" timed out after ${timeoutMs}ms`,
        ) as HostCommandError;
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.killed = true;
        timeoutErr.timedOut = true;
        timeoutErr.stdout = decodeOutput(stdoutChunks);
        timeoutErr.stderr = decodeOutput(stderrChunks);
        rejectPromise(timeoutErr);
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout?.on('error', () => {
      // Ignore stream errors after timeout destroy
    });
    child.stderr?.on('error', () => {
      // Ignore stream errors after timeout destroy
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (stdoutBytes < maxBuffer) {
        const remaining = maxBuffer - stdoutBytes;
        stdoutChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        stdoutBytes += Math.min(chunk.length, remaining);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (stderrBytes < maxBuffer) {
        const remaining = maxBuffer - stderrBytes;
        stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        stderrBytes += Math.min(chunk.length, remaining);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const rawStdout = Buffer.concat(stdoutChunks);
      const rawStderr = Buffer.concat(stderrChunks);
      const stdout = encoding === 'buffer' ? rawStdout : rawStdout.toString('utf8');
      const stderr = encoding === 'buffer' ? rawStderr : rawStderr.toString('utf8');

      if (code !== 0) {
        const msg =
          rawStderr.toString('utf8').trim() ||
          rawStdout.toString('utf8').trim() ||
          `Command "${file}" exited with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`;
        const wrapped = new Error(msg) as HostCommandError;
        wrapped.code = typeof code === 'number' ? code : 1;
        wrapped.signal = signal;
        wrapped.stdout = stdout;
        wrapped.stderr = stderr;
        rejectPromise(wrapped);
        return;
      }

      resolvePromise({ stdout, stderr });
    });

    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore async EPIPE if the child exits before draining all stdin
      });
      if (typeof options.stdin === 'string') {
        child.stdin.end(options.stdin, 'utf8');
      } else {
        child.stdin.end(options.stdin);
      }
    }
  });
}

export function findExecutableOnPath(
  names: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  checkExists: (p: string) => boolean = existsSync,
): string | null {
  const rawPath = env.PATH ?? env.Path ?? '';
  if (!rawPath) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = rawPath
    .split(sep)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const exts =
    platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
      : [''];

  for (const dir of dirs) {
    for (const name of names) {
      const hasExt = platform === 'win32' && /\.[a-z0-9]+$/i.test(name);
      if (hasExt || platform !== 'win32') {
        const candidate = join(dir, name);
        if (checkExists(candidate)) return candidate;
      } else {
        for (const ext of exts) {
          const candidate = join(dir, `${name}${ext}`);
          if (checkExists(candidate)) return candidate;
        }
      }
    }
  }
  return null;
}

export function getAppSupportDir(
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const isDefaultHome = home === homedir();
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support');
  }
  if (platform === 'win32') {
    return (isDefaultHome && process.env.APPDATA) || join(home, 'AppData', 'Roaming');
  }
  return (isDefaultHome && process.env.XDG_CONFIG_HOME) || join(home, '.config');
}

export function realpathCanonical(targetPath: string): string {
  return typeof realpathSync.native === 'function'
    ? realpathSync.native(targetPath)
    : realpathSync(targetPath);
}

export function realpathCanonicalAsync(targetPath: string): Promise<string> {
  return realpathAsync(targetPath);
}

export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let back = 0;
  while (back < 3 && back < buf.length && (buf[buf.length - 1 - back]! & 0xc0) === 0x80) {
    back += 1;
  }
  const leadIdx = buf.length - 1 - back;
  if (leadIdx < 0) return Buffer.alloc(0);
  const lead = buf[leadIdx]!;
  if ((lead & 0x80) === 0) {
    return back === 0 ? buf : buf.subarray(0, leadIdx + 1);
  }
  let expectedLen = 0;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf.subarray(0, leadIdx);

  const actualLen = buf.length - leadIdx;
  return actualLen < expectedLen ? buf.subarray(0, leadIdx) : buf;
}

function findAnsiSequenceEnd(text: string, escIdx: number): number {
  const nextIdx = escIdx + 1;
  if (nextIdx >= text.length) return text.length;
  const nextCode = text.charCodeAt(nextIdx);
  // CSI: ESC [ <params/intermediates 0x20-0x3F>* <final 0x40-0x7E>
  if (nextCode === 0x5b /* '[' */) {
    let i = nextIdx + 1;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c >= 0x20 && c <= 0x3f) {
        i += 1;
        continue;
      }
      if (c >= 0x40 && c <= 0x7e) {
        return i + 1;
      }
      return i;
    }
    return text.length;
  }
  // OSC: ESC ] ... (BEL or ESC \)
  if (nextCode === 0x5d /* ']' */) {
    let i = nextIdx + 1;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x07 /* BEL */) {
        return i + 1;
      }
      if (c === 0x1b && i + 1 < text.length && text.charCodeAt(i + 1) === 0x5c /* '\\' */) {
        return i + 2;
      }
      i += 1;
    }
    return text.length;
  }
  // Charset designation: ESC ( / ) / * / + <final>
  if (nextCode === 0x28 || nextCode === 0x29 || nextCode === 0x2a || nextCode === 0x2b) {
    return Math.min(text.length, escIdx + 3);
  }
  // 2-byte ESC sequence (e.g. ESC M, ESC 7, ESC \)
  if (nextCode >= 0x30 && nextCode <= 0x7e) {
    return escIdx + 2;
  }
  return nextIdx;
}

export function appendRing(existing: string, chunk: string, maxChars: number): string {
  if (!chunk) return existing;
  if (maxChars <= 0) return '';
  const combined = existing + chunk;
  if (combined.length <= maxChars) return combined;

  let start = combined.length - maxChars;
  if (start > 0) {
    const escIdx = combined.lastIndexOf('\x1b', start - 1);
    if (escIdx !== -1) {
      const seqEnd = findAnsiSequenceEnd(combined, escIdx);
      if (seqEnd > start) {
        start = Math.min(seqEnd, combined.length);
      }
    }
  }
  while (start < combined.length) {
    const code = combined.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start += 1;
    } else {
      break;
    }
  }
  return combined.slice(start);
}

/**
 * Normalize a Windows host path into a clean absolute Windows path suitable for
 * `mount -t drvfs <winPath> <linuxTarget>` inside WSL2.
 */
export function normalizeWindowsDrivePath(hostPath: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(hostPath)) {
    return win32.resolve(hostPath);
  }
  const resolved = resolve(hostPath);
  return resolved.replace(/\//g, '\\');
}

export function resolveWindowsSystem32Path(
  subpaths: string | readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const sysRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows';
  const parts = Array.isArray(subpaths) ? subpaths : [subpaths];
  return win32.join(sysRoot, 'System32', ...parts);
}
