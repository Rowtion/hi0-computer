import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const EXPECTED_APPLE_TEAM_ID = 'DCPB7FM7QK';
export const EXPECTED_BUNDLE_IDENTIFIER = 'app.hi0.space';
export const EXPECTED_WINDOWS_SIGNER_SUBJECT_PATTERNS: readonly RegExp[] = [
  /\bCN=Hi0\b/i,
  /\bO=Rowtion\b/i,
  /\bCN=Rowtion\b/i,
];
export const HI0_GITHUB_RELEASES_URL = 'https://github.com/Rowtion/hi0-computer/releases';

const ALLOWED_UPDATE_INITIAL_HOSTS = new Set(['dl.hi0.app']);
const ALLOWED_UPDATE_REDIRECT_HOSTS = new Set([
  'dl.hi0.app',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export type AppUpdatePhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'ready_to_restart'
  | 'applying'
  | 'error';

export interface AppUpdateSnapshot {
  phase: AppUpdatePhase;
  targetVersion: string | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  stagedAppPath: string | null;
  error: string | null;
  updatedAt: number;
}

export interface StartAppUpdateOptions {
  version: string;
  url: string;
  sha256?: string | null;
  sizeBytes?: number | null;
}

export interface MacAppUpdaterOptions {
  cacheDir: string;
  targetAppPath?: string | null;
  shellPid?: number | null;
  platform?: NodeJS.Platform;
  expectedTeamId?: string;
  expectedBundleId?: string;
  fetchFn?: typeof fetch;
  execFileFn?: (
    file: string,
    args: string[],
    opts?: { timeout?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  spawnDetachedFn?: (scriptPath: string) => void;
  stallTimeoutMs?: number;
  /** Verify Windows Authenticode signature before staging installer (default: true on win32). */
  verifyWindowsAuthenticode?: boolean;
  /** Optional pinned Windows Authenticode SignerCertificate.Subject substring or RegExp. */
  expectedWindowsSignerSubject?: string | RegExp | null;
  /** Optional pinned Windows Authenticode SignerCertificate.Thumbprint (SHA-1 hex). */
  expectedWindowsSignerThumbprint?: string | null;
  /** Optional handoff file path written for win-shell to spawn apply-update.ps1 outside its Job Object on QuitForUpdate. */
  windowsUpdateHandoffFile?: string | null;
  /** Delay before falling back to direct spawn if win-shell does not consume handoff file (ms, default: 2500; 0 disables fallback). */
  windowsUpdateHandoffFallbackMs?: number;
}

export function isAllowedUpdateDownloadUrl(
  rawUrl: string,
  options?: { allowRedirectHosts?: boolean },
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_UPDATE_INITIAL_HOSTS.has(host)) return true;
  if (options?.allowRedirectHosts && ALLOWED_UPDATE_REDIRECT_HOSTS.has(host)) return true;
  if (
    host === 'github.com' &&
    /^\/rowtion\/hi0(?:-computer)?\/releases\/download\//i.test(parsed.pathname)
  ) {
    return true;
  }
  return false;
}

export function isValidSelfUpdateTargetApp(
  targetPath: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): targetPath is string {
  if (!targetPath) return false;
  const normalized = resolve(targetPath);
  if (platform === 'darwin') {
    if (!normalized.endsWith('.app')) return false;
    // Never try to overwrite a read-only DMG mount or macOS App Translocation mount
    if (normalized.startsWith('/Volumes/') || normalized.includes('/AppTranslocation/')) {
      return false;
    }
    return existsSync(join(normalized, 'Contents', 'Info.plist'));
  }
  if (platform === 'win32') {
    return existsSync(join(normalized, 'Hi0.exe')) && existsSync(join(normalized, 'runtime'));
  }
  return false;
}

export function verifyWindowsInstallerSfx(exePath: string): void {
  const size = statSync(exePath).size;
  if (size < 64) {
    throw new Error('Downloaded Windows installer is truncated');
  }
  const fd = openSync(exePath, 'r');
  try {
    const header = Buffer.alloc(2);
    readSync(fd, header, 0, 2, 0);
    if (header[0] !== 0x4d || header[1] !== 0x5a) {
      throw new Error('Downloaded Windows installer is not a valid PE executable');
    }
    // Scan up to the trailing 64 KB backwards so Authenticode / SignPath PKCS#7
    // signatures appended after the HI0SFX01 trailer validate cleanly.
    const scanLen = Math.min(size, 65_536);
    const scanStart = size - scanLen;
    const tail = Buffer.alloc(scanLen);
    readSync(fd, tail, 0, scanLen, scanStart);
    const magic = Buffer.from('HI0SFX01', 'ascii');
    let searchFrom = scanLen - 8;
    while (searchFrom >= 16) {
      const idx = tail.lastIndexOf(magic, searchFrom);
      if (idx < 16) break;
      const trailerStart = idx - 16;
      const trailerFilePos = scanStart + trailerStart;
      const offset = Number(tail.readBigUInt64LE(trailerStart));
      const len = Number(tail.readBigUInt64LE(trailerStart + 8));
      if (
        Number.isFinite(offset) &&
        Number.isFinite(len) &&
        offset > 0 &&
        len > 0 &&
        offset + len === trailerFilePos
      ) {
        return;
      }
      searchFrom = idx - 1;
    }
    throw new Error('Downloaded Windows installer is missing a valid HI0SFX01 payload trailer');
  } finally {
    closeSync(fd);
  }
}

function escapePsSingle(value: string): string {
  return value.replace(/'/g, "''");
}

export function buildWindowsApplyUpdateScript(params: {
  stagedExePath: string;
  targetInstallDir: string;
  stagingRootDir: string;
  shellPid: number | null;
}): string {
  const staged = escapePsSingle(params.stagedExePath);
  const targetDir = escapePsSingle(params.targetInstallDir);
  const stagingRoot = escapePsSingle(params.stagingRootDir);
  const pid =
    typeof params.shellPid === 'number' && Number.isInteger(params.shellPid) && params.shellPid > 1
      ? params.shellPid
      : 0;

  return [
    '$ErrorActionPreference = "SilentlyContinue"',
    `$shellPid = ${pid}`,
    `$stagedExe = '${staged}'`,
    `$targetDir = '${targetDir}'`,
    `$stagingRoot = '${stagingRoot}'`,
    'if ($shellPid -gt 1) {',
    '  for ($i = 0; $i -lt 120; $i++) {',
    '    if (-not (Get-Process -Id $shellPid -ErrorAction SilentlyContinue)) { break }',
    '    Start-Sleep -Milliseconds 100',
    '  }',
    '}',
    'if (Test-Path $stagedExe) {',
    "  $cleanTargetDir = $targetDir.TrimEnd('\\', '/')",
    '  $argList = @(\'/S\', (\'/D="\' + $cleanTargetDir + \'"\'), \'--relaunch\')',
    '  try {',
    '    Start-Process -FilePath $stagedExe -ArgumentList $argList -Verb RunAs -Wait -ErrorAction Stop',
    '  } catch {',
    '    # User cancelled UAC or elevation failed; leave existing install intact',
    '  }',
    '}',
    'if (Test-Path $stagingRoot) { Remove-Item -Recurse -Force $stagingRoot -ErrorAction SilentlyContinue }',
    'if ($PSCommandPath -and (Test-Path $PSCommandPath)) { Remove-Item -Force $PSCommandPath -ErrorAction SilentlyContinue }',
  ].join('\r\n');
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildMacAtomicSwapScript(params: {
  stagedAppPath: string;
  targetAppPath: string;
  stagingRootDir: string;
  shellPid: number | null;
}): string {
  const staged = shellQuote(params.stagedAppPath);
  const target = shellQuote(params.targetAppPath);
  const backup = shellQuote(`${params.targetAppPath}.hi0-prev`);
  const targetDir = shellQuote(dirname(params.targetAppPath));
  const stagingRoot = shellQuote(params.stagingRootDir);
  const pid =
    typeof params.shellPid === 'number' && Number.isInteger(params.shellPid) && params.shellPid > 1
      ? String(params.shellPid)
      : '';

  return `#!/bin/sh
set -u
SHELL_PID=${shellQuote(pid)}
STAGED=${staged}
TARGET=${target}
BACKUP=${backup}
TARGET_DIR=${targetDir}
STAGING_ROOT=${stagingRoot}

# Wait up to 15 seconds for the running Hi0 app to exit cleanly
if [ -n "$SHELL_PID" ]; then
  i=0
  while [ "$i" -lt 150 ]; do
    if ! kill -0 "$SHELL_PID" 2>/dev/null; then
      break
    fi
    sleep 0.1
    i=$((i + 1))
  done
fi

if [ ! -d "$STAGED" ]; then
  exit 1
fi

if [ -w "$TARGET_DIR" ] && [ -w "$TARGET" ]; then
  rm -rf "$BACKUP"
  if mv "$TARGET" "$BACKUP"; then
    if mv "$STAGED" "$TARGET"; then
      rm -rf "$BACKUP"
    else
      mv "$BACKUP" "$TARGET" 2>/dev/null || true
      exit 1
    fi
  else
    exit 1
  fi
else
  /usr/bin/osascript - "$STAGED" "$TARGET" "$BACKUP" <<'APPLESCRIPT' || exit 1
on run argv
  set qStaged to quoted form of (item 1 of argv)
  set qTarget to quoted form of (item 2 of argv)
  set qBackup to quoted form of (item 3 of argv)
  do shell script "rm -rf " & qBackup & " && mv " & qTarget & " " & qBackup & " && (mv " & qStaged & " " & qTarget & " && rm -rf " & qBackup & " || (mv " & qBackup & " " & qTarget & "; exit 1))" with administrator privileges
end run
APPLESCRIPT
fi

rm -rf "$STAGING_ROOT" 2>/dev/null || true
/usr/bin/open -n "$TARGET" --args --show-window >/dev/null 2>&1 || true
rm -f "$0" 2>/dev/null || true
`;
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise());
    stream.on('error', rejectPromise);
  });
  return hash.digest('hex').toLowerCase();
}

async function defaultExecFile(
  file: string,
  args: string[],
  opts?: { timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, args, {
    timeout: opts?.timeout ?? 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

function defaultSpawnDetached(scriptPath: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.unref();
    return;
  }
  const child = spawn('/bin/sh', [scriptPath], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

export class MacAppUpdater {
  private readonly cacheDir: string;
  private readonly targetAppPath: string | null;
  private readonly shellPid: number | null;
  private readonly platform: NodeJS.Platform;
  private readonly expectedTeamId: string;
  private readonly expectedBundleId: string;
  private readonly fetchFn: typeof fetch;
  private readonly execFileFn: NonNullable<MacAppUpdaterOptions['execFileFn']>;
  private readonly hasCustomExecFileFn: boolean;
  private readonly spawnDetachedFn: NonNullable<MacAppUpdaterOptions['spawnDetachedFn']>;
  private readonly stallTimeoutMs: number;
  private readonly verifyWindowsAuthenticode: boolean;
  private readonly expectedWindowsSignerSubject: string | RegExp | null;
  private readonly expectedWindowsSignerThumbprint: string | null;
  private readonly windowsUpdateHandoffFile: string | null;
  private readonly windowsUpdateHandoffFallbackMs: number;
  private inFlight: Promise<AppUpdateSnapshot> | null = null;
  private stagingRootDir: string | null = null;
  private snapshot: AppUpdateSnapshot;

  constructor(options: MacAppUpdaterOptions) {
    this.cacheDir = options.cacheDir;
    this.targetAppPath =
      options.targetAppPath !== undefined
        ? options.targetAppPath
        : process.env.HI0_APP_BUNDLE_PATH?.trim() || null;
    const rawPid =
      options.shellPid !== undefined
        ? options.shellPid
        : process.env.HI0_SHELL_PID
          ? Number(process.env.HI0_SHELL_PID)
          : null;
    this.shellPid =
      typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 1 ? rawPid : null;
    this.platform = options.platform ?? process.platform;
    this.expectedTeamId = options.expectedTeamId ?? EXPECTED_APPLE_TEAM_ID;
    this.expectedBundleId = options.expectedBundleId ?? EXPECTED_BUNDLE_IDENTIFIER;
    this.fetchFn = options.fetchFn ?? fetch;
    this.execFileFn = options.execFileFn ?? defaultExecFile;
    this.hasCustomExecFileFn = Boolean(options.execFileFn);
    this.spawnDetachedFn =
      options.spawnDetachedFn ?? ((scriptPath) => defaultSpawnDetached(scriptPath, this.platform));
    this.stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
    this.verifyWindowsAuthenticode = options.verifyWindowsAuthenticode ?? this.platform === 'win32';
    this.expectedWindowsSignerSubject =
      options.expectedWindowsSignerSubject !== undefined
        ? options.expectedWindowsSignerSubject
        : (process.env.HI0_WINDOWS_SIGNER_SUBJECT?.trim() || null);
    this.expectedWindowsSignerThumbprint =
      options.expectedWindowsSignerThumbprint !== undefined
        ? (options.expectedWindowsSignerThumbprint?.trim().toUpperCase() || null)
        : (process.env.HI0_WINDOWS_SIGNER_THUMBPRINT?.trim().toUpperCase() || null);
    this.windowsUpdateHandoffFile =
      options.windowsUpdateHandoffFile !== undefined
        ? options.windowsUpdateHandoffFile?.trim() || null
        : this.platform === 'win32'
          ? process.env.HI0_WIN_UPDATE_HANDOFF_FILE?.trim() || null
          : null;
    this.windowsUpdateHandoffFallbackMs =
      typeof options.windowsUpdateHandoffFallbackMs === 'number' &&
      options.windowsUpdateHandoffFallbackMs >= 0
        ? options.windowsUpdateHandoffFallbackMs
        : 2_500;
    this.snapshot = {
      phase: 'idle',
      targetVersion: null,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      stagedAppPath: null,
      error: null,
      updatedAt: Date.now(),
    };
  }

  canSelfUpdate(): boolean {
    return isValidSelfUpdateTargetApp(this.targetAppPath, this.platform);
  }

  getSnapshot(): AppUpdateSnapshot {
    return { ...this.snapshot };
  }

  private update(patch: Partial<AppUpdateSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      updatedAt: Date.now(),
    };
  }

  startDownload(opts: StartAppUpdateOptions): AppUpdateSnapshot {
    if (this.inFlight) {
      return this.getSnapshot();
    }
    if (
      this.snapshot.phase === 'ready_to_restart' &&
      this.snapshot.targetVersion === opts.version &&
      this.snapshot.stagedAppPath &&
      existsSync(this.snapshot.stagedAppPath)
    ) {
      return this.getSnapshot();
    }
    this.update({
      phase: 'downloading',
      targetVersion: opts.version,
      downloadedBytes: 0,
      totalBytes: opts.sizeBytes ?? 0,
      percent: 0,
      speedBps: 0,
      stagedAppPath: null,
      error: null,
    });
    this.inFlight = this.runDownloadAndVerify(opts).finally(() => {
      this.inFlight = null;
    });
    return this.getSnapshot();
  }

  async downloadAndStage(opts: StartAppUpdateOptions): Promise<AppUpdateSnapshot> {
    if (!this.inFlight) {
      this.startDownload(opts);
    }
    return this.inFlight ?? this.getSnapshot();
  }

  private async downloadFile(url: string, destPath: string, expectedSize: number): Promise<void> {
    const controller = new AbortController();
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const resetTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        controller.abort(new Error(`Update download stalled after ${this.stallTimeoutMs}ms`));
      }, this.stallTimeoutMs);
    };

    resetTimer();
    let res: Response | null = null;
    let currentUrl = url;
    const MAX_REDIRECTS = 5;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const candidate = await this.fetchFn(currentUrl, {
          redirect: 'manual',
          signal: controller.signal,
        });
        if (
          candidate.status === 301 ||
          candidate.status === 302 ||
          candidate.status === 303 ||
          candidate.status === 307 ||
          candidate.status === 308
        ) {
          const location = candidate.headers.get('location');
          if (!location) {
            throw new Error(`HTTP ${candidate.status} redirect missing Location header`);
          }
          const resolvedNext = new URL(location, currentUrl).toString();
          if (!isAllowedUpdateDownloadUrl(resolvedNext, { allowRedirectHosts: true })) {
            throw new Error(`Update redirect points to disallowed host: ${new URL(resolvedNext).hostname}`);
          }
          currentUrl = resolvedNext;
          resetTimer();
          continue;
        }
        res = candidate;
        break;
      }
      if (!res) {
        throw new Error('Too many redirects while downloading update');
      }
    } catch (err) {
      if (stallTimer) clearTimeout(stallTimer);
      throw err;
    }

    if (!res.ok || !res.body) {
      if (stallTimer) clearTimeout(stallTimer);
      throw new Error(`HTTP ${res.status} while downloading update`);
    }

    const headerLen = Number(res.headers.get('content-length') || 0);
    const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : expectedSize;
    const writer = createWriteStream(destPath);
    const reader = res.body.getReader();
    const startedAt = Date.now();
    let downloadedBytes = 0;
    let lastReportAt = 0;

    try {
      for (;;) {
        resetTimer();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        downloadedBytes += value.byteLength;
        if (!writer.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            writer.once('drain', resolveDrain);
            writer.once('error', rejectDrain);
          });
        }
        const now = Date.now();
        if (now - lastReportAt >= 120 || (totalBytes > 0 && downloadedBytes >= totalBytes)) {
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
          const percent = totalBytes > 0 ? Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100)) : 0;
          this.update({
            phase: 'downloading',
            downloadedBytes,
            totalBytes,
            percent,
            speedBps: Math.round(downloadedBytes / elapsedSec),
          });
          lastReportAt = now;
        }
      }
      await new Promise<void>((resolveEnd, rejectEnd) => {
        writer.end(() => resolveEnd());
        writer.once('error', rejectEnd);
      });
    } catch (err) {
      writer.destroy();
      rmSync(destPath, { force: true });
      throw err;
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      reader.releaseLock();
    }
  }

  private async verifyWindowsInstallerSignature(exePath: string): Promise<void> {
    const escaped = escapePsSingle(exePath);
    let stdout = '';
    let stderr = '';
    let execErr: unknown = null;
    try {
      const res = await this.execFileFn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$sig = Get-AuthenticodeSignature -FilePath '${escaped}'; if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) { Write-Output ('INVALID:' + $sig.Status); exit 1 }; Write-Output ('VALID:' + $sig.SignerCertificate.Thumbprint + '|' + $sig.SignerCertificate.Subject)`,
        ],
        { timeout: 30_000 },
      );
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err) {
      execErr = err;
      const errObj = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
      stdout = typeof errObj?.stdout === 'string' ? errObj.stdout : '';
      stderr = typeof errObj?.stderr === 'string' ? errObj.stderr : '';
    }

    const trimmed = stdout.trim();
    if (!execErr && trimmed.startsWith('VALID:')) {
      const payload = trimmed.slice('VALID:'.length).trim();
      const pipeIdx = payload.indexOf('|');
      const thumbprint = pipeIdx >= 0 ? payload.slice(0, pipeIdx).trim().toUpperCase() : '';
      const subject = (pipeIdx >= 0 ? payload.slice(pipeIdx + 1) : payload).trim();

      const subjectMatches = this.expectedWindowsSignerSubject
        ? typeof this.expectedWindowsSignerSubject === 'string'
          ? subject.toLowerCase().includes(this.expectedWindowsSignerSubject.toLowerCase())
          : this.expectedWindowsSignerSubject.test(subject)
        : EXPECTED_WINDOWS_SIGNER_SUBJECT_PATTERNS.some((re) => re.test(subject));
      if (!subject || !subjectMatches) {
        throw new Error(
          `Windows installer Authenticode signer subject is untrusted (${subject || 'empty'}). Automatic in-app installation was blocked for security.`,
        );
      }

      if (this.expectedWindowsSignerThumbprint) {
        if (!thumbprint || thumbprint !== this.expectedWindowsSignerThumbprint) {
          throw new Error(
            `Windows installer Authenticode signer thumbprint mismatch (got ${thumbprint || 'none'}). Automatic in-app installation was blocked for security.`,
          );
        }
      }
      return;
    }

    const combined = `${trimmed}\n${stderr.trim()}\n${execErr instanceof Error ? execErr.message : ''}`;
    const invalidMatch = combined.match(/INVALID:([A-Za-z0-9_ -]+)/);
    const status = invalidMatch?.[1]?.trim() || trimmed || 'Unknown';
    if (/NotSigned/i.test(status)) {
      throw new Error(
        `Windows installer is not Authenticode-signed (NotSigned), so automatic in-app installation is blocked for security. Please download and run the installer manually from GitHub Releases (${HI0_GITHUB_RELEASES_URL}).`,
      );
    }
    throw new Error(
      `Windows installer Authenticode signature verification failed (${status}). Automatic in-app installation was blocked; please download and run the installer manually from GitHub Releases (${HI0_GITHUB_RELEASES_URL}).`,
    );
  }

  private async verifyStagedBundle(stagedAppPath: string): Promise<void> {
    if (!existsSync(join(stagedAppPath, 'Contents', 'Info.plist'))) {
      throw new Error('Staged update is missing Contents/Info.plist');
    }

    // 1. Strict deep Apple code signature verification
    await this.execFileFn('codesign', ['--verify', '--deep', '--strict', stagedAppPath], {
      timeout: 60_000,
    });

    // 2. Pin exact Bundle Identifier and Apple Developer Team Identifier (anchored per-line)
    const { stdout, stderr } = await this.execFileFn('codesign', ['-dvv', stagedAppPath], {
      timeout: 20_000,
    });
    const combined = `${stdout}\n${stderr}`;
    const expectedIdRe = new RegExp(`^Identifier=${escapeRegExp(this.expectedBundleId)}$`, 'm');
    const expectedTeamRe = new RegExp(`^TeamIdentifier=${escapeRegExp(this.expectedTeamId)}$`, 'm');
    if (!expectedIdRe.test(combined)) {
      throw new Error(`Unexpected update bundle identifier (expected ${this.expectedBundleId})`);
    }
    if (!expectedTeamRe.test(combined)) {
      throw new Error(`Unexpected update Apple Team ID (expected ${this.expectedTeamId})`);
    }

    // 3. Verify Apple Gatekeeper / Notarization acceptance
    await this.execFileFn('spctl', ['-a', '-vvv', '-t', 'exec', stagedAppPath], {
      timeout: 30_000,
    });
  }

  private async runDownloadAndVerify(opts: StartAppUpdateOptions): Promise<AppUpdateSnapshot> {
    if (!this.canSelfUpdate()) {
      this.update({
        phase: 'error',
        error: 'In-app self-update is only available from an installed Hi0 Computer app.',
      });
      return this.getSnapshot();
    }
    if (!isAllowedUpdateDownloadUrl(opts.url)) {
      this.update({
        phase: 'error',
        error: 'Update download URL is not on an allowed Hi0 release host.',
      });
      return this.getSnapshot();
    }

    if (this.platform === 'win32') {
      return this.runWindowsDownloadAndVerify(opts);
    }

    const updatesDir = join(this.cacheDir, 'updates');
    mkdirSync(updatesDir, { recursive: true });
    const safeVersion = opts.version.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'latest';
    const dmgPath = join(updatesDir, `Hi0-${safeVersion}.dmg`);
    const partPath = `${dmgPath}.part`;

    let mountDir: string | null = null;
    let stagingDir: string | null = null;

    try {
      // Reuse cached DMG if exact expected SHA-256 already matches
      let needDownload = true;
      if (opts.sha256 && existsSync(dmgPath)) {
        const existingSha = await computeFileSha256(dmgPath);
        if (existingSha === opts.sha256.toLowerCase()) {
          needDownload = false;
          const size = statSync(dmgPath).size;
          this.update({
            phase: 'verifying',
            downloadedBytes: size,
            totalBytes: size,
            percent: 100,
            speedBps: 0,
          });
        } else {
          rmSync(dmgPath, { force: true });
        }
      }

      if (needDownload) {
        rmSync(partPath, { force: true });
        await this.downloadFile(opts.url, partPath, opts.sizeBytes ?? 0);
        const finalSize = statSync(partPath).size;
        this.update({
          phase: 'verifying',
          downloadedBytes: finalSize,
          totalBytes: finalSize,
          percent: 100,
          speedBps: 0,
        });

        if (opts.sha256) {
          const actualSha = await computeFileSha256(partPath);
          if (actualSha !== opts.sha256.toLowerCase()) {
            rmSync(partPath, { force: true });
            throw new Error(
              `Update checksum mismatch (expected ${opts.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
            );
          }
        }
        renameSync(partPath, dmgPath);
      }

      // Mount DMG read-only and copy Hi0.app to clean staging directory
      mountDir = mkdtempSync(join(tmpdir(), 'hi0-dmg-mount-'));
      stagingDir = mkdtempSync(join(tmpdir(), 'hi0-app-stage-'));
      const stagedAppPath = join(stagingDir, 'Hi0.app');

      await this.execFileFn(
        'hdiutil',
        ['attach', '-nobrowse', '-readonly', '-mountpoint', mountDir, dmgPath],
        { timeout: 60_000 },
      );

      try {
        const mountedAppPath = join(mountDir, 'Hi0.app');
        if (!existsSync(mountedAppPath)) {
          throw new Error('Downloaded DMG does not contain Hi0.app');
        }
        await this.execFileFn('ditto', [mountedAppPath, stagedAppPath], { timeout: 60_000 });
      } finally {
        await this.execFileFn('hdiutil', ['detach', mountDir, '-force'], { timeout: 20_000 }).catch(
          () => null,
        );
        rmSync(mountDir, { recursive: true, force: true });
        mountDir = null;
      }

      // Verify Apple Developer ID signature, Team ID, Bundle ID, and Notarization
      await this.verifyStagedBundle(stagedAppPath);

      // Clean any previous unused staging folder
      if (this.stagingRootDir && this.stagingRootDir !== stagingDir) {
        rmSync(this.stagingRootDir, { recursive: true, force: true });
      }
      this.stagingRootDir = stagingDir;
      // Remove downloaded DMG archive once app bundle is verified and staged
      rmSync(dmgPath, { force: true });

      this.update({
        phase: 'ready_to_restart',
        stagedAppPath,
        percent: 100,
        speedBps: 0,
        error: null,
      });
      return this.getSnapshot();
    } catch (err) {
      rmSync(partPath, { force: true });
      if (mountDir) {
        await this.execFileFn('hdiutil', ['detach', mountDir, '-force'], { timeout: 15_000 }).catch(
          () => null,
        );
        rmSync(mountDir, { recursive: true, force: true });
      }
      if (stagingDir) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
      const message = err instanceof Error ? err.message : String(err);
      this.update({
        phase: 'error',
        speedBps: 0,
        stagedAppPath: null,
        error: message,
      });
      return this.getSnapshot();
    }
  }

  private async runWindowsDownloadAndVerify(opts: StartAppUpdateOptions): Promise<AppUpdateSnapshot> {
    const expectedSha = opts.sha256?.trim().toLowerCase() ?? '';
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
      this.update({
        phase: 'error',
        speedBps: 0,
        stagedAppPath: null,
        error: 'Windows self-update requires a verified SHA-256 digest in release manifest.',
      });
      return this.getSnapshot();
    }

    const updatesDir = join(this.cacheDir, 'updates');
    mkdirSync(updatesDir, { recursive: true });
    const safeVersion = opts.version.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'latest';
    const cachedExePath = join(updatesDir, `Hi0-${safeVersion}-win-setup.exe`);
    const partPath = `${cachedExePath}.part`;
    let stagingDir: string | null = null;

    try {
      let needDownload = true;
      if (existsSync(cachedExePath)) {
        const existingSha = await computeFileSha256(cachedExePath);
        if (existingSha === expectedSha) {
          needDownload = false;
          const size = statSync(cachedExePath).size;
          this.update({
            phase: 'verifying',
            downloadedBytes: size,
            totalBytes: size,
            percent: 100,
            speedBps: 0,
          });
        } else {
          rmSync(cachedExePath, { force: true });
        }
      }

      if (needDownload) {
        rmSync(partPath, { force: true });
        await this.downloadFile(opts.url, partPath, opts.sizeBytes ?? 0);
        const finalSize = statSync(partPath).size;
        this.update({
          phase: 'verifying',
          downloadedBytes: finalSize,
          totalBytes: finalSize,
          percent: 100,
          speedBps: 0,
        });
        const actualSha = await computeFileSha256(partPath);
        if (actualSha !== expectedSha) {
          rmSync(partPath, { force: true });
          throw new Error(
            `Update checksum mismatch (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
          );
        }
        renameSync(partPath, cachedExePath);
      }

      verifyWindowsInstallerSfx(cachedExePath);
      if (this.verifyWindowsAuthenticode && (process.platform === 'win32' || this.hasCustomExecFileFn)) {
        await this.verifyWindowsInstallerSignature(cachedExePath);
      }

      stagingDir = mkdtempSync(join(tmpdir(), 'hi0-win-update-stage-'));
      const stagedExePath = join(stagingDir, `Hi0-${safeVersion}-setup.exe`);
      renameSync(cachedExePath, stagedExePath);

      if (this.stagingRootDir && this.stagingRootDir !== stagingDir) {
        rmSync(this.stagingRootDir, { recursive: true, force: true });
      }
      this.stagingRootDir = stagingDir;

      this.update({
        phase: 'ready_to_restart',
        stagedAppPath: stagedExePath,
        percent: 100,
        speedBps: 0,
        error: null,
      });
      return this.getSnapshot();
    } catch (err) {
      rmSync(partPath, { force: true });
      if (stagingDir) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
      const message = err instanceof Error ? err.message : String(err);
      this.update({
        phase: 'error',
        speedBps: 0,
        stagedAppPath: null,
        error: message,
      });
      return this.getSnapshot();
    }
  }

  applyUpdateAndRestart(): AppUpdateSnapshot {
    if (!this.canSelfUpdate() || !this.targetAppPath) {
      throw new Error('In-app self-update is not available for this runtime');
    }
    if (
      this.snapshot.phase !== 'ready_to_restart' ||
      !this.snapshot.stagedAppPath ||
      !existsSync(this.snapshot.stagedAppPath) ||
      !this.stagingRootDir
    ) {
      throw new Error('No verified staged update is ready to apply');
    }

    const scriptDir = mkdtempSync(join(tmpdir(), 'hi0-apply-'));
    if (this.platform === 'win32') {
      const scriptPath = join(scriptDir, 'apply-update.ps1');
      const script = buildWindowsApplyUpdateScript({
        stagedExePath: this.snapshot.stagedAppPath,
        targetInstallDir: this.targetAppPath,
        stagingRootDir: this.stagingRootDir,
        shellPid: this.shellPid,
      });
      writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8');
      if (this.windowsUpdateHandoffFile) {
        const handoffPath = this.windowsUpdateHandoffFile;
        mkdirSync(dirname(handoffPath), { recursive: true });
        const tmpHandoff = `${handoffPath}.tmp.${process.pid}`;
        writeFileSync(
          tmpHandoff,
          JSON.stringify({
            scriptPath,
            shellPid: this.shellPid,
            stagedExePath: this.snapshot.stagedAppPath,
            targetInstallDir: this.targetAppPath,
            createdAt: Date.now(),
          }),
          'utf8',
        );
        renameSync(tmpHandoff, handoffPath);
        if (this.windowsUpdateHandoffFallbackMs > 0) {
          const timer = setTimeout(() => {
            try {
              if (!existsSync(handoffPath)) return;
              const raw = JSON.parse(readFileSync(handoffPath, 'utf8')) as {
                scriptPath?: unknown;
              };
              if (raw.scriptPath !== scriptPath) return;
              rmSync(handoffPath, { force: true });
              this.spawnDetachedFn(scriptPath);
            } catch {
              // Ignore fallback error if handoff was concurrently consumed
            }
          }, this.windowsUpdateHandoffFallbackMs);
          timer.unref();
        }
      } else {
        this.spawnDetachedFn(scriptPath);
      }
    } else {
      const scriptPath = join(scriptDir, 'apply-update.sh');
      const script = buildMacAtomicSwapScript({
        stagedAppPath: this.snapshot.stagedAppPath,
        targetAppPath: this.targetAppPath,
        stagingRootDir: this.stagingRootDir,
        shellPid: this.shellPid,
      });
      writeFileSync(scriptPath, script, 'utf8');
      chmodSync(scriptPath, 0o700);
      this.spawnDetachedFn(scriptPath);
    }
    this.update({
      phase: 'applying',
      error: null,
    });
    return this.getSnapshot();
  }
}
