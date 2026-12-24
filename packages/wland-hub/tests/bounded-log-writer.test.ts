import assert from 'node:assert/strict';
import { fstatSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { ErrorCode, ToolResponse } from '@hi0/protocol';
import {
  BoundedAsyncLogWriter,
  createGuestShellJobManager,
  MAX_BG_LOG_FILE_BYTES,
} from '../src/runtime/guest-shell-jobs.js';
import type { ShellExecResult } from '../src/vm-driver.js';

function makeOk<T>(data: T): ToolResponse<T> {
  return {
    ok: true,
    epoch: 1,
    controlState: 'AGENT_CONTROL',
    disposition: { delivery: 'confirmed', retry: 'safe' },
    data,
  };
}

function makeFail(code: ErrorCode, message: string): ToolResponse<never> {
  return {
    ok: false,
    epoch: 1,
    controlState: 'AGENT_CONTROL',
    disposition: { delivery: 'not_delivered', retry: 'safe' },
    error: { code, message },
  };
}

test('BoundedAsyncLogWriter: writes queued chunks, ignores post-close appends, and closes fd once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-log-writer-close-'));
  const filePath = join(dir, 'job.log');
  try {
    const fd = openSync(filePath, 'w', 0o600);
    const writer = new BoundedAsyncLogWriter(fd);
    writer.append('line-1\n');
    writer.append('');
    writer.append('line-2\n');
    writer.close();
    // Double close and post-close append must be safe no-ops
    writer.close();
    writer.append('line-after-close\n');
    await writer.flush();

    assert.equal(readFileSync(filePath, 'utf8'), 'line-1\nline-2\n');
    assert.throws(() => fstatSync(fd), /EBADF/, 'Expected file descriptor to be closed after flush');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BoundedAsyncLogWriter: enforces 8 MiB cap with truncation marker and drops subsequent writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-log-writer-cap-'));
  const filePath = join(dir, 'capped.log');
  try {
    const fd = openSync(filePath, 'w', 0o600);
    const writer = new BoundedAsyncLogWriter(fd);
    const oneMiB = 'A'.repeat(1024 * 1024);

    // Write 9 MiB (exceeds 8 MiB cap on the 9th chunk)
    for (let i = 0; i < 9; i++) {
      writer.append(oneMiB);
    }
    // Subsequent writes after cap must be ignored
    writer.append('SHOULD_NOT_APPEAR\n');
    writer.close();
    await writer.flush();

    const content = readFileSync(filePath, 'utf8');
    const marker = '\n... [log file capped at 8 MiB]\n';
    assert.equal(Buffer.byteLength(content, 'utf8'), MAX_BG_LOG_FILE_BYTES);
    assert.equal(content.includes('SHOULD_NOT_APPEAR'), false);
    assert.equal(content.includes(marker), false);

    // Now test crossing the 8 MiB boundary mid-chunk -> emits truncation marker
    const overflowPath = join(dir, 'overflow.log');
    const fd2 = openSync(overflowPath, 'w', 0o600);
    const writer2 = new BoundedAsyncLogWriter(fd2);
    for (let i = 0; i < 7; i++) {
      writer2.append(oneMiB);
    }
    // Remaining is 1 MiB; write 1.5 MiB to trigger the slice + marker path
    writer2.append('B'.repeat(Math.floor(1.5 * 1024 * 1024)));
    writer2.append('DROPPED_TAIL\n');
    writer2.close();
    await writer2.flush();

    const overflowContent = readFileSync(overflowPath, 'utf8');
    assert.equal(
      Buffer.byteLength(overflowContent, 'utf8'),
      MAX_BG_LOG_FILE_BYTES + Buffer.byteLength(marker, 'utf8'),
    );
    assert.ok(overflowContent.endsWith(marker), 'Expected 8 MiB cap marker at end of truncated log');
    assert.equal(overflowContent.includes('DROPPED_TAIL'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createGuestShellJobManager: background job writes log file and closes writer on cancel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bg-job-log-'));
  try {
    const manager = createGuestShellJobManager({
      resolveWorkspaceRoot: async () => dir,
    });

    let resolveExec!: (val: ShellExecResult) => void;
    let capturedSignal: AbortSignal | undefined;

    const startRes = await manager.executeShellTool({
      execShell: async (_cmd, opts) => {
        capturedSignal = opts?.signal;
        opts?.onChunk?.('stdout', 'hello from bg job\n');
        return new Promise<ShellExecResult>((resolve) => {
          resolveExec = resolve;
        });
      },
      input: { command: 'echo hi', background: true },
      makeOk,
      makeFail,
    });

    assert.equal(startRes.ok, true);
    const { jobId, logPath } = startRes.data as { jobId: string; logPath: string };
    assert.equal(jobId, 'job-1');

    const cancelRes = await manager.executeShellTool({
      execShell: async () => ({ exitCode: 0, stdout: '', stderr: '', cwd: '/workspace', user: 'guiuser' }),
      input: { jobAction: 'cancel', jobId },
      makeOk,
      makeFail,
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(capturedSignal?.aborted, true);

    resolveExec({ exitCode: 130, stdout: 'hello from bg job\n', stderr: 'Job cancelled', cwd: '/workspace', user: 'guiuser' });
    await new Promise((r) => setTimeout(r, 50));

    const logContent = readFileSync(join(dir, 'out', 'logs', basename(logPath)), 'utf8');
    assert.match(logContent, /\$ echo hi/);
    assert.match(logContent, /hello from bg job/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
