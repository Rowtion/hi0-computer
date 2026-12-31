import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ActivityStreamEvent } from '../src/activity.js';
import { InputArbiter } from '../src/arbiter.js';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { createMcpActionRunner } from '../src/mcp-action-runner.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { OsUserManager } from '../src/users.js';

const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';
const MAX_OUTPUT_TAIL_CHARS = 16_000;
const MAX_TAIL_CHARS = 6_000;

function localPythonSpawnSpec(runnerPyCode: string, _cwd: string) {
  return {
    command: PYTHON_BIN,
    args: ['-u', '-c', runnerPyCode],
    env: process.env,
  };
}

function createRunnerFixture(
  tmp: string,
  dispatcher: CodeModeDispatcher,
  onActivityEvent: (ev: ActivityStreamEvent) => void,
) {
  const shellRuns = new ShellRunRegistry();
  const fakeMcpRuntime = {
    callTool: async () => ({
      ok: true,
      epoch: 0,
      controlState: 'AGENT_CONTROL' as const,
      data: {},
    }),
  };
  const { runMcpTool } = createMcpActionRunner({
    autoYieldOnAgentTask: false,
    workspaceDir: tmp,
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    osUsers: new OsUserManager(),
    shellRuns,
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
    outputOwners: new Map(),
    activityLog: [],
    activeCodeModeAborts: new Set(),
    getMcpRuntime: () =>
      fakeMcpRuntime as unknown as ReturnType<
        typeof import('../src/mcp-runtime.js').createMcpRuntime
      >,
    getShadow: () => undefined,
    getSessionTracker: () => null,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: tmp,
      defaultSpaceDir: tmp,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
    getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    getOrCreateCodeModeDispatcher: () => dispatcher,
    recordMcpClient: () => 'test-client',
    listOutputsWithOwners: async () => [],
    findLinkedFolderForHostPath: () => ({ approved: false }),
    requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
    isFolderApprovalTakeoverActive: () => false,
    setFolderApprovalTakeoverActive: () => {},
    hasPendingFolderLinkRequests: () => false,
    cancelAllPendingFolderLinkRequests: () => {},
    getLastHumanClientId: () => 'human',
    setLastHumanClientId: () => {},
    clearExternalAgentIdleTimer: () => {},
    incrementActiveExternalAgentTools: () => {},
    decrementActiveExternalAgentTools: () => 0,
    scheduleExternalAgentIdleYield: () => {},
    nextSeq: () => 1,
    makeStateEvent: () => ({
      type: 'session.state',
      seq: 1,
      state: 'AGENT_CONTROL',
      epoch: 0,
      controllerClientId: null,
      locked: false,
    }),
    broadcastControlEvent: () => {},
    broadcastActivityEvent: onActivityEvent,
  });
  return { runMcpTool, dispose: () => shellRuns.dispose() };
}

test('16 MiB stdout flood emits <= 4 stdout frames and preserves exact final 6,000 chars', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-stream-cap-flood-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    // Warm up persistent dispatcher/zygote first
    const warm = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: 'print("warm")',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(warm.ok, true);

    const expectedTail = Array.from(
      { length: MAX_TAIL_CHARS },
      (_, i) => String.fromCharCode(65 + (i % 26)),
    ).join('');

    const stdoutChunks: string[] = [];
    const res = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import sys
tail = "".join(chr(65 + (i % 26)) for i in range(${MAX_TAIL_CHARS}))
payload = (b"x" * (16 * 1024 * 1024 - ${MAX_TAIL_CHARS})) + tail.encode("ascii")
sys.stdout.buffer.write(payload)
sys.stdout.buffer.flush()
`,
      onOutputChunk: (stream, chunk) => {
        if (stream === 'stdout') stdoutChunks.push(chunk);
      },
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });

    assert.equal(res.ok, true, `Unexpected failure: ${res.stderrTail}`);
    assert.equal(res.exitCode, 0);
    assert.ok(
      stdoutChunks.length >= 2 && stdoutChunks.length <= 4,
      `Expected 2..4 stdout frames, got ${stdoutChunks.length}`,
    );
    assert.match(stdoutChunks[stdoutChunks.length - 1]!, /\.\.\.\[truncated \d+ bytes\]\.\.\./);
    assert.equal(
      res.stdoutTail.slice(-MAX_TAIL_CHARS),
      expectedTail,
      'stdoutTail must end with the exact final 6,000 characters',
    );
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('multi-byte UTF-8 split across read boundaries and near-threshold streams preserve exact final 6,000 chars', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-stream-cap-utf8-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    // Case 1: Large stream with 3-byte CJK + 4-byte emoji misaligned across 64 KiB boundaries
    const unit = '中🚀文😀'; // 14 UTF-8 bytes, 6 UTF-16 code units
    const resUtf8 = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import sys
# Offset by 1 byte to force multi-byte characters across 64 KiB and 24 KiB boundaries
out = ("A" + "中🚀文😀" * 40000).encode("utf-8")
sys.stdout.buffer.write(out)
sys.stdout.buffer.flush()
sys.stderr.buffer.write(("B" + "界🔥测✨" * 20000).encode("utf-8"))
sys.stderr.buffer.flush()
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });

    assert.equal(resUtf8.ok, true);
    const fullStdout = 'A' + unit.repeat(40000);
    const fullStderr = 'B' + '界🔥测✨'.repeat(20000);
    assert.equal(resUtf8.stdoutTail.slice(-MAX_TAIL_CHARS), fullStdout.slice(-MAX_TAIL_CHARS));
    assert.equal(resUtf8.stderrTail.slice(-MAX_TAIL_CHARS), fullStderr.slice(-MAX_TAIL_CHARS));
    assert.ok(!resUtf8.stdoutTail.slice(-MAX_TAIL_CHARS).includes('\ufffd'));
    assert.ok(!resUtf8.stderrTail.slice(-MAX_TAIL_CHARS).includes('\ufffd'));

    // Case 2: Slightly over 64 KiB live budget (65,536 + 128 bytes) must NOT put truncation marker inside final 6,000 chars
    const resNear = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import sys
s = "".join(chr(97 + (i % 26)) for i in range(65536 + 128))
sys.stdout.buffer.write(s.encode("ascii"))
sys.stdout.buffer.flush()
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(resNear.ok, true);
    const expectedNear = Array.from({ length: 65536 + 128 }, (_, i) =>
      String.fromCharCode(97 + (i % 26)),
    ).join('');
    assert.equal(resNear.stdoutTail.slice(-MAX_TAIL_CHARS), expectedNear.slice(-MAX_TAIL_CHARS));
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('normal small script streams live chunks promptly with no truncation notice', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-stream-cap-small-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    const timestamps: number[] = [];
    const chunks: string[] = [];
    const res = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import sys, time
sys.stdout.write("step-1\\n")
sys.stdout.flush()
time.sleep(0.15)
sys.stdout.write("step-2\\n")
sys.stdout.flush()
`,
      onOutputChunk: (stream, chunk) => {
        if (stream === 'stdout') {
          timestamps.push(Date.now());
          chunks.push(chunk);
        }
      },
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.stdoutTail, 'step-1\nstep-2');
    assert.ok(chunks.length >= 2, `Expected live incremental chunks, got ${chunks.length}`);
    assert.ok(timestamps[1]! - timestamps[0]! >= 80, 'First chunk should arrive before second sleep finishes');
    assert.ok(!res.stdoutTail.includes('[truncated'));
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('EXIT_PREFIX arrives after final truncated tail frame on both zero and non-zero exit', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-stream-cap-exit-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    for (const exitCode of [0, 42]) {
      const marker = `FINAL_MARKER_${exitCode}_END`;
      const res = await dispatcher.execute({
        language: 'python',
        cwd: tmp,
        timeoutMs: 15_000,
        code: `
import sys
sys.stdout.buffer.write(b"z" * (2 * 1024 * 1024) + b"${marker}\\n")
sys.stdout.buffer.flush()
sys.exit(${exitCode})
`,
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
      });
      assert.equal(res.exitCode, exitCode);
      assert.equal(res.ok, exitCode === 0);
      assert.ok(
        res.stdoutTail.endsWith(marker),
        `Expected stdoutTail to end with ${marker} for exitCode=${exitCode}`,
      );
    }
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('secret tokens in live head, across chunk boundaries, and in tail ring buffer are redacted and activity.chunk stays bounded', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-stream-cap-redact-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  const activityEvents: ActivityStreamEvent[] = [];
  const fixture = createRunnerFixture(tmp, dispatcher, (ev) => activityEvents.push(ev));
  try {
    const headSecret = 'sk-proj-HEADSECRET1234567890abcdef123456';
    const splitPrefix = 'sk-proj-SPLITBOUNDARY';
    const splitSuffix = '9876543210fedcba987654';
    const splitSecret = splitPrefix + splitSuffix;
    const tailSecret = 'sk-proj-TAILSECRET55556666777788889999aa';

    const res = await fixture.runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        code: `
import sys, time
# 1. Secret in live head + secret split across chunk boundary
sys.stdout.write("head=${headSecret}\\n")
sys.stdout.write("split=${splitPrefix}")
sys.stdout.flush()
time.sleep(0.05)
sys.stdout.write("${splitSuffix}\\n")
sys.stdout.flush()
# 2. Flood 2 MiB to trigger guest stream truncation and host 100ms burst window
sys.stdout.buffer.write(b"M" * (2 * 1024 * 1024))
# 3. Secret inside the final tail ring buffer
sys.stdout.write("\\ntail=${tailSecret}\\n")
sys.stdout.flush()
`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );

    assert.equal(res.ok, true, JSON.stringify(res));
    const data = res.data as { stdoutTail?: string; stderrTail?: string };
    const stdoutTail = data.stdoutTail ?? '';

    // Verify no unredacted secrets in stdoutTail
    assert.ok(!stdoutTail.includes(headSecret), 'headSecret leaked in stdoutTail');
    assert.ok(!stdoutTail.includes(splitSecret), 'splitSecret leaked in stdoutTail');
    assert.ok(!stdoutTail.includes(tailSecret), 'tailSecret leaked in stdoutTail');
    assert.match(stdoutTail, /tail=\[redacted\]/i);

    // Verify all activity.chunk broadcasts are redacted and bounded <= MAX_OUTPUT_TAIL_CHARS & <= 64 KiB
    const chunkEvents = activityEvents.filter(
      (ev): ev is Extract<ActivityStreamEvent, { type: 'activity.chunk' }> =>
        ev.type === 'activity.chunk',
    );
    assert.ok(chunkEvents.length > 0, 'Expected at least one activity.chunk event');

    for (const ev of chunkEvents) {
      assert.ok(
        ev.chunk.length <= MAX_OUTPUT_TAIL_CHARS,
        `activity.chunk exceeded MAX_OUTPUT_TAIL_CHARS: ${ev.chunk.length}`,
      );
      const serializedBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
      assert.ok(
        serializedBytes <= 64 * 1024,
        `Serialized activity.chunk payload exceeded 64 KiB: ${serializedBytes}`,
      );
      assert.ok(!ev.chunk.includes(headSecret), 'headSecret leaked in activity.chunk');
      assert.ok(!ev.chunk.includes(splitSecret), 'splitSecret leaked in activity.chunk');
      assert.ok(!ev.chunk.includes(tailSecret), 'tailSecret leaked in activity.chunk');
    }
  } finally {
    fixture.dispose();
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('host pendingOut and pendingErr clamp bursty multi-chunk broadcasts within 100 ms flush window', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-stream-cap-host-clamp-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  const activityEvents: ActivityStreamEvent[] = [];
  const fixture = createRunnerFixture(tmp, dispatcher, (ev) => activityEvents.push(ev));
  try {
    // Emit 60 KiB on stdout and 60 KiB on stderr rapidly within a single 100ms flush window
    const res = await fixture.runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        code: `
import sys
sys.stdout.buffer.write(b"O" * 60000 + b"OUT_END\\n")
sys.stdout.buffer.flush()
sys.stderr.buffer.write(b"E" * 60000 + b"ERR_END\\n")
sys.stderr.buffer.flush()
`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );

    assert.equal(res.ok, true);
    const chunkEvents = activityEvents.filter(
      (ev): ev is Extract<ActivityStreamEvent, { type: 'activity.chunk' }> =>
        ev.type === 'activity.chunk',
    );
    const outChunks = chunkEvents.filter((e) => e.stream === 'stdout');
    const errChunks = chunkEvents.filter((e) => e.stream === 'stderr');
    assert.ok(outChunks.length > 0);
    assert.ok(errChunks.length > 0);

    for (const ev of chunkEvents) {
      assert.ok(
        ev.chunk.length <= MAX_OUTPUT_TAIL_CHARS,
        `Expected chunk <= ${MAX_OUTPUT_TAIL_CHARS}, got ${ev.chunk.length}`,
      );
    }
    assert.ok(outChunks[outChunks.length - 1]!.chunk.endsWith('OUT_END\n'));
    assert.ok(errChunks[errChunks.length - 1]!.chunk.endsWith('ERR_END\n'));
  } finally {
    fixture.dispose();
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
