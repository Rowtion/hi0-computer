import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppleContainerVmDriver, type GuestExecSpec } from '../src/vm-driver.js';
import {
  buildGuestShellKillArgv,
  buildGuestTrackedShellArgv,
  getGuestShellPgidFilePath,
  isValidShellExecToken,
} from '../src/vm-exec-security.js';

const LOCAL_SETSID_BIN =
  process.platform === 'linux'
    ? existsSync('/usr/bin/setsid')
      ? '/usr/bin/setsid'
      : existsSync('/bin/setsid')
        ? '/bin/setsid'
        : null
    : null;

const PYTHON_SETSID_SHIM = [
  'import os, sys',
  'try:',
  '    os.setsid()',
  'except PermissionError:',
  '    pid = os.fork()',
  '    if pid > 0:',
  '        _, status = os.waitpid(pid, 0)',
  '        if os.WIFEXITED(status):',
  '            sys.exit(os.WEXITSTATUS(status))',
  '        sys.exit(128 + os.WTERMSIG(status))',
  '    os.setsid()',
  'os.execvp(sys.argv[1], sys.argv[1:])',
].join('\n');

const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';

function toLocalSetsidSpec(argv: string[]): GuestExecSpec {
  if (argv[0] === 'setsid' && argv[1] === '-w') {
    if (LOCAL_SETSID_BIN) {
      return {
        command: LOCAL_SETSID_BIN,
        args: argv.slice(1),
        env: process.env,
      };
    }
    return {
      command: PYTHON_BIN,
      args: ['-c', PYTHON_SETSID_SHIM, ...argv.slice(2)],
      env: process.env,
    };
  }
  return {
    command: argv[0]!,
    args: argv.slice(1),
    env: process.env,
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForFile(filePath: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function waitForPidDead(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Expected PID ${pid} to terminate within ${timeoutMs}ms`);
}

class LocalTrackedGuestDriver extends AppleContainerVmDriver {
  readonly pgidDir: string;
  readonly seenTokens: string[] = [];
  readonly killTokens: string[] = [];

  constructor(baseDataDir: string, pgidDir: string) {
    super({ baseDataDir, workspaceDir: join(baseDataDir, 'space') });
    this.pgidDir = pgidDir;
  }

  protected override buildShellExecSpec(
    command: string,
    _resolvedCwd: string,
    execToken?: string,
  ): GuestExecSpec {
    assert.ok(execToken, 'Expected execShell to pass a unique execToken');
    this.seenTokens.push(execToken);
    const argv = buildGuestTrackedShellArgv(command, execToken, this.pgidDir);
    return toLocalSetsidSpec(argv);
  }

  protected override buildShellKillExecSpec(execToken: string): GuestExecSpec {
    this.killTokens.push(execToken);
    const argv = buildGuestShellKillArgv(execToken, this.pgidDir);
    return {
      command: argv[0]!,
      args: argv.slice(1),
      env: process.env,
    };
  }
}

test(
  'execShell assigns unique tokens, tracks PGID during execution, preserves stdin/streaming, and cleans up PGID file on normal exit',
  { skip: process.platform === 'win32' ? 'POSIX /bin/sh & setsid required' : false },
  async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-shell-normal-'));
  const pgidDir = join(dir, 'pgids');
  const driver = new LocalTrackedGuestDriver(dir, pgidDir);
  try {
    const streamed: Array<{ stream: 'stdout' | 'stderr'; chunk: string }> = [];
    const res1 = await driver.execShell(
      `cat; ls "${pgidDir}"/*.pgid >/dev/null 2>&1 && echo "HAS_PGID_FILE"; echo "err-line" >&2`,
      {
        stdin: 'hello-stdin\n',
        timeoutMs: 5_000,
        onChunk: (stream, chunk) => streamed.push({ stream, chunk }),
      },
    );
    assert.equal(res1.exitCode, 0);
    assert.match(res1.stdout, /hello-stdin/);
    assert.match(res1.stdout, /HAS_PGID_FILE/);
    assert.match(res1.stderr, /err-line/);
    assert.ok(streamed.some((c) => c.stream === 'stdout' && c.chunk.includes('hello-stdin')));
    assert.ok(streamed.some((c) => c.stream === 'stderr' && c.chunk.includes('err-line')));

    const token1 = driver.seenTokens[0]!;
    assert.equal(isValidShellExecToken(token1), true);
    assert.equal(existsSync(getGuestShellPgidFilePath(token1, pgidDir)), false, 'PGID file must be removed on normal exit');
    assert.equal(driver.killTokens.length, 0);

    const res2 = await driver.execShell('exit 7', { timeoutMs: 5_000 });
    assert.equal(res2.exitCode, 7);
    const token2 = driver.seenTokens[1]!;
    assert.notEqual(token1, token2, 'Each execShell call must receive a unique token');
    assert.equal(existsSync(getGuestShellPgidFilePath(token2, pgidDir)), false, 'PGID file must be removed on non-zero exit');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'execShell timeout escalates SIGTERM to SIGKILL on guest process group and cleans up descendants and PGID file',
  { skip: process.platform === 'win32' ? 'POSIX /bin/sh & setsid required' : false },
  async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-shell-timeout-'));
  const pgidDir = join(dir, 'pgids');
  const childPidFile = join(dir, 'child.pid');
  const driver = new LocalTrackedGuestDriver(dir, pgidDir);
  let sleeperPid: number | null = null;
  try {
    // Background subshell traps SIGTERM to ensure SIGKILL escalation terminates it
    const cmd = [
      `(trap '' TERM; echo "$$" > "${childPidFile}"; exec sleep 30) &`,
      'wait',
    ].join(' ');
    const execPromise = driver.execShell(cmd, { timeoutMs: 600 });

    const pidText = await waitForFile(childPidFile, 3_000);
    sleeperPid = Number(pidText);
    assert.ok(Number.isInteger(sleeperPid) && sleeperPid > 1);
    assert.equal(isPidAlive(sleeperPid), true);

    const res = await execPromise;
    assert.equal(res.exitCode, 124);
    assert.match(res.stderr, /Command timed out after 600ms/);
    assert.equal(driver.killTokens.length, 1);
    assert.equal(driver.killTokens[0], driver.seenTokens[0]);

    await waitForPidDead(sleeperPid, 3_000);
    const pgidFile = getGuestShellPgidFilePath(driver.seenTokens[0]!, pgidDir);
    const deadline = Date.now() + 2_000;
    while (existsSync(pgidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(pgidFile), false, 'PGID file must be removed after timeout cleanup');
  } finally {
    if (sleeperPid && isPidAlive(sleeperPid)) {
      try {
        process.kill(sleeperPid, 'SIGKILL');
      } catch {
        // Ignore
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'execShell AbortSignal terminates guest process group, resolves with exit code 130, and cleans up PGID file',
  { skip: process.platform === 'win32' ? 'POSIX /bin/sh & setsid required' : false },
  async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-shell-abort-'));
  const pgidDir = join(dir, 'pgids');
  const childPidFile = join(dir, 'abort-child.pid');
  const driver = new LocalTrackedGuestDriver(dir, pgidDir);
  let sleeperPid: number | null = null;
  try {
    const controller = new AbortController();
    const cmd = `sleep 30 & echo "$!" > "${childPidFile}"; wait`;
    const execPromise = driver.execShell(cmd, {
      timeoutMs: 10_000,
      signal: controller.signal,
    });

    const pidText = await waitForFile(childPidFile, 3_000);
    sleeperPid = Number(pidText);
    assert.ok(Number.isInteger(sleeperPid) && sleeperPid > 1);
    assert.equal(isPidAlive(sleeperPid), true);

    controller.abort();
    const res = await execPromise;
    assert.equal(res.exitCode, 130);
    assert.match(res.stderr, /Job cancelled/);
    assert.equal(driver.killTokens.length, 1);
    assert.equal(driver.killTokens[0], driver.seenTokens[0]);

    await waitForPidDead(sleeperPid, 3_000);
    const pgidFile = getGuestShellPgidFilePath(driver.seenTokens[0]!, pgidDir);
    const deadline = Date.now() + 2_000;
    while (existsSync(pgidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(pgidFile), false, 'PGID file must be removed after abort cleanup');
  } finally {
    if (sleeperPid && isPidAlive(sleeperPid)) {
      try {
        process.kill(sleeperPid, 'SIGKILL');
      } catch {
        // Ignore
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'execShell post-kill fallback timer destroys stdio pipes and settles with 124/130 when grandchild holds stdout/stderr open',
  { skip: process.platform === 'win32' ? 'POSIX /bin/sh & sleep required' : false },
  async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-shell-fallback-'));
  const leakedPids: number[] = [];

  class LeakyPipeDriver extends AppleContainerVmDriver {
    constructor(baseDataDir: string) {
      super({ baseDataDir, workspaceDir: join(baseDataDir, 'space') });
      this.shellPostKillGraceMs = 200;
    }

    protected override buildShellExecSpec(command: string): GuestExecSpec {
      return {
        command: PYTHON_BIN,
        args: ['-c', command],
        env: process.env,
      };
    }

    protected override buildShellKillExecSpec(): GuestExecSpec {
      // Simulate a case where the direct child dies but a detached grandchild still holds stdout/stderr open
      return {
        command: '/bin/sh',
        args: ['-c', 'exit 0'],
        env: process.env,
      };
    }
  }

  const driver = new LeakyPipeDriver(dir);
  try {
    // 1. Timeout fallback settlement -> exit code 124
    const timeoutPidFile = join(dir, 'leaky-timeout.pid');
    const pyLeaky = (pidFile: string) =>
      [
        'import subprocess, sys, time',
        `p = subprocess.Popen(["sleep", "30"], start_new_session=True, stdout=sys.stdout, stderr=sys.stderr)`,
        `open(${JSON.stringify(pidFile)}, "w").write(str(p.pid))`,
        'sys.stdout.write("partial-out\\n"); sys.stdout.flush()',
        'time.sleep(30)',
      ].join('\n');

    const startTimeout = Date.now();
    const timeoutRes = await driver.execShell(pyLeaky(timeoutPidFile), { timeoutMs: 500 });
    const timeoutElapsed = Date.now() - startTimeout;
    if (existsSync(timeoutPidFile)) {
      leakedPids.push(Number(readFileSync(timeoutPidFile, 'utf8').trim()));
    }
    assert.equal(timeoutRes.exitCode, 124);
    assert.match(timeoutRes.stdout, /partial-out/);
    assert.match(timeoutRes.stderr, /Command timed out after 500ms/);
    assert.ok(
      timeoutElapsed < 4_000,
      `Expected post-kill fallback settlement well before sleeper finishes, took ${timeoutElapsed}ms`,
    );

    // 2. Abort fallback settlement -> exit code 130
    const abortPidFile = join(dir, 'leaky-abort.pid');
    const controller = new AbortController();
    const abortPromise = driver.execShell(pyLeaky(abortPidFile), {
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    const abortPidText = await waitForFile(abortPidFile, 3_000);
    leakedPids.push(Number(abortPidText));

    const startAbort = Date.now();
    controller.abort();
    const abortRes = await abortPromise;
    const abortElapsed = Date.now() - startAbort;
    assert.equal(abortRes.exitCode, 130);
    assert.match(abortRes.stderr, /Job cancelled/);
    assert.ok(
      abortElapsed < 3_000,
      `Expected abort post-kill fallback settlement within bounded grace window, took ${abortElapsed}ms`,
    );
  } finally {
    for (const pid of leakedPids) {
      if (Number.isInteger(pid) && pid > 1 && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildGuestShellKillArgv validates PGID > 1 and rejects invalid tokens safely', () => {
  assert.throws(() => buildGuestTrackedShellArgv('echo hi', '../escape'), /Invalid shell execution token/);
  assert.throws(() => buildGuestShellKillArgv('bad;token'), /Invalid shell execution token/);
  assert.throws(() => buildGuestShellKillArgv(''), /Invalid shell execution token/);

  const dir = mkdtempSync(join(tmpdir(), 'hi0-shell-pgid-val-'));
  try {
    const invalidContents = ['0', '1', '-1', '-9999', '01', 'abc', '123;rm -rf /', ''];
    for (let i = 0; i < invalidContents.length; i += 1) {
      const token = `deadbeef${String(i).padStart(8, '0')}`;
      const pgidFile = getGuestShellPgidFilePath(token, dir);
      writeFileSync(pgidFile, `${invalidContents[i]}\n`, 'utf8');
      const argv = buildGuestShellKillArgv(token, dir);
      assert.equal(argv[0], '/bin/sh');
      if (process.platform !== 'win32') {
        execFileSync(argv[0]!, argv.slice(1), { stdio: 'ignore', timeout: 5_000 });
        assert.equal(existsSync(pgidFile), false, `Corrupt PGID file (${invalidContents[i]}) should be removed`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
