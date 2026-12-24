import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { realpath as realpathAsync } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';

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
  const xdgData =
    options?.xdgDataHome ?? process.env.XDG_DATA_HOME ?? join(home, '.local', 'share');
  return join(xdgData, 'hi0');
}

export function getHostAppConfigDir(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  appData?: string;
  xdgConfigHome?: string;
}): string {
  const platform = options?.platform ?? process.platform;
  const home = options?.homeDir ?? homedir();
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support');
  }
  if (platform === 'win32') {
    return options?.appData ?? process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
  }
  return options?.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? join(home, '.config');
}

export function buildHostToolEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== 'darwin') {
    return { ...baseEnv };
  }
  const currentPath = baseEnv.PATH ?? '';
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const missingDirs = ['/opt/homebrew/bin', '/usr/local/bin'].filter(
    (dir) => !pathEntries.includes(dir),
  );
  const nextPath =
    missingDirs.length === 0
      ? currentPath
      : currentPath
        ? `${missingDirs.join(delimiter)}${delimiter}${currentPath}`
        : missingDirs.join(delimiter);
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
export const UNSAFE_DIRECT_OPEN_EXT_RE =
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
    return buf.replaceAll('\u0000', '').replace(/\r\n/g, '\n');
  }
  if (buf.length === 0) return '';
  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le').replaceAll('\u0000', '').replace(/\r\n/g, '\n');
  }
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8').replaceAll('\u0000', '').replace(/\r\n/g, '\n');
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
      return buf.toString('utf16le').replaceAll('\u0000', '').replace(/\r\n/g, '\n');
    }
    // Pure non-ASCII CJK UTF-16LE (zero ASCII chars) is almost always invalid UTF-8
    try {
      const strictUtf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      return strictUtf8
        .replace(/^\uFEFF/, '')
        .replaceAll('\u0000', '')
        .replace(/\r\n/g, '\n');
    } catch {
      return buf.toString('utf16le').replaceAll('\u0000', '').replace(/\r\n/g, '\n');
    }
  }
  return buf
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .replaceAll('\u0000', '')
    .replace(/\r\n/g, '\n');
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

export function killProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
): void {
  const pid = child.pid;
  if (platform === 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      // Fallback below
    }
    try {
      child.kill();
    } catch {
      // Ignore
    }
    return;
  }
  try {
    child.kill('SIGTERM');
    const forceTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }, 1500);
    forceTimer.unref();
  } catch {
    // Ignore
  }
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

export function getAppSupportDir(home: string): string {
  const isDefaultHome = home === homedir();
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support');
  }
  if (process.platform === 'win32') {
    return (isDefaultHome && process.env.APPDATA) || join(home, 'AppData', 'Roaming');
  }
  return (isDefaultHome && process.env.XDG_CONFIG_HOME) || join(home, '.config');
}

export function getXdgConfigDir(home: string): string {
  const isDefaultHome = home === homedir();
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
