import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ActivityEntry, ActivityStreamEvent } from '../src/activity.js';
import { InputArbiter } from '../src/arbiter.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { createManagedAgentHost } from '../src/managed-agent-host.js';
import { ShellRunRegistry, type ShellStreamEvent } from '../src/shell-stream.js';
import { OsUserManager } from '../src/users.js';

function createTestHost(options?: {
  execShell?: (
    command: string,
    opts?: { onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string; cwd: string; user: 'guiuser' }>;
  onActivityEvent?: (ev: ActivityStreamEvent) => void;
  shellRuns?: ShellRunRegistry;
}) {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'hi0-single-pass-redact-'));
  let seq = 0;
  const activityLog: ActivityEntry[] = [];
  const shellRuns = options?.shellRuns ?? new ShellRunRegistry({ flushIntervalMs: 5 });

  const host = createManagedAgentHost({
    workspaceDir,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: workspaceDir,
      defaultSpaceDir: workspaceDir,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
    getSessionTracker: () => null,
    listOutputsWithOwners: async () => [],
    recordMcpClient: () => 'hi0-builtin',
    getLastHumanClientId: () => 'human',
    setLastHumanClientId: () => {},
    settleExternalAgentIdle: () => false,
    runMcpTool: async () => ({
      ok: true,
      data: {},
      epoch: 0,
      controlState: 'AGENT_CONTROL',
      disposition: { delivery: 'confirmed', retry: 'safe' },
    }),
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    makeStateEvent: () => ({
      type: 'session.state',
      seq: 1,
      state: 'AGENT_CONTROL',
      epoch: 0,
      controllerClientId: null,
      locked: false,
    }),
    broadcastControlEvent: () => {},
    broadcastActivityEvent: (ev) => options?.onActivityEvent?.(ev),
    activityLog,
    osUsers: new OsUserManager(),
    shellRuns,
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => workspaceDir }),
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    defaultBackendHooks: {
      turnExecutor: async () => ({ text: 'ok' }),
    },
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test-vm',
        image: 'hi0-runtime:v1',
        guestArch: 'arm64',
        vmRunning: true,
        waylandReady: false,
        firewallActive: true,
        blockedCidrs: [],
        workspaceDir,
        apps: [],
      }),
      execShell:
        options?.execShell ??
        (async () => ({
          exitCode: 0,
          stdout: '',
          stderr: '',
          cwd: '/workspace',
          user: 'guiuser' as const,
        })),
    },
  });

  return {
    host,
    activityLog,
    shellRuns,
    cleanup: () => {
      shellRuns.dispose();
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

test('recordKernelToolActivity redacts cross-chunk secrets once with preRedacted and flushes trailing buffered text on done', async () => {
  const activityEvents: ActivityStreamEvent[] = [];
  const shellEvents: ShellStreamEvent[] = [];
  const appendChunkCalls: Array<{
    stream: 'stdout' | 'stderr';
    chunk: string;
    preRedacted?: boolean;
  }> = [];

  const shellRuns = new ShellRunRegistry({
    flushIntervalMs: 5,
    onEvent: (ev) => shellEvents.push(ev),
  });
  const origAppendChunk = shellRuns.appendChunk.bind(shellRuns);
  shellRuns.appendChunk = (runId, stream, rawChunk, opts) => {
    appendChunkCalls.push({ stream, chunk: rawChunk, preRedacted: opts?.preRedacted });
    return origAppendChunk(runId, stream, rawChunk, opts);
  };

  const { host, activityLog, cleanup } = createTestHost({
    shellRuns,
    onActivityEvent: (ev) => activityEvents.push(ev),
    execShell: async (_cmd, opts) => {
      // Split secret across two stdout chunks, plus trailing held-back non-secret prefix
      opts?.onChunk?.('stdout', 'start ghp_1234567890abc');
      opts?.onChunk?.('stdout', 'defghij1234567890abcd mid sk-proj-tail');
      // Also verify stderr has its own independent redactor & flushes on done
      opts?.onChunk?.('stderr', 'err sk-ant-api03-abcdef');
      opts?.onChunk?.('stderr', 'ghijklmnopqrstuvwxyz123456 end');
      return {
        exitCode: 0,
        stdout: 'start ghp_1234567890abcdefghij1234567890abcd mid sk-proj-tail',
        stderr: 'err sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456 end',
        cwd: '/workspace',
        user: 'guiuser',
      };
    },
  });

  try {
    const shellTool = host.tools.find((t) => t.name === 'shell');
    assert.ok(shellTool, 'Expected kernel shell tool');

    await shellTool.execute(
      { command: 'echo kernel-secret-test' },
      { sessionId: 'sess_kernel_1', executionId: 'exec_kernel_1', signal: new AbortController().signal },
    );

    assert.ok(appendChunkCalls.length > 0, 'Expected shellRuns.appendChunk to be called');
    for (const call of appendChunkCalls) {
      assert.equal(call.preRedacted, true, 'recordKernelToolActivity must pass { preRedacted: true }');
      assert.doesNotMatch(call.chunk, /ghp_1234567890/);
      assert.doesNotMatch(call.chunk, /sk-ant-api03-abcdef/);
    }

    const stdoutChunks = activityEvents
      .filter((e): e is Extract<ActivityStreamEvent, { type: 'activity.chunk' }> =>
        e.type === 'activity.chunk' && e.stream === 'stdout',
      )
      .map((e) => e.chunk)
      .join('');
    const stderrChunks = activityEvents
      .filter((e): e is Extract<ActivityStreamEvent, { type: 'activity.chunk' }> =>
        e.type === 'activity.chunk' && e.stream === 'stderr',
      )
      .map((e) => e.chunk)
      .join('');

    assert.equal(stdoutChunks, 'start [redacted] mid sk-proj-tail');
    assert.equal(stderrChunks, 'err [redacted] end');

    const shellDone = shellEvents.find((e) => e.type === 'shell.done');
    assert.ok(shellDone && shellDone.type === 'shell.done');
    assert.doesNotMatch(shellDone.run.output, /ghp_1234567890/);
    assert.doesNotMatch(shellDone.run.output, /sk-ant-api03-abcdef/);
    assert.match(shellDone.run.output, /start \[redacted\] mid /);
    assert.match(shellDone.run.output, /err \[redacted\] end/);
    assert.match(shellDone.run.output, /sk-proj-tail/);

    assert.equal(activityLog.length, 1);
    assert.doesNotMatch(activityLog[0]!.outputTail, /ghp_1234567890/);
    assert.match(activityLog[0]!.outputTail, /sk-proj-tail/);
  } finally {
    cleanup();
  }
});

test('scrubInMemoryText invalidates cached provider key list immediately after updateProviderConfig, upsertCustomProfile, and deleteProvider', async () => {
  const { host, cleanup } = createTestHost();
  const keyA = 'custom-provider-secret-alpha-999111';
  const keyB = 'custom-provider-secret-beta-888222';
  const keyCustom = 'custom-relay-secret-gamma-777333';

  try {
    const session = host.createSession({ title: 'Cache Invalidation Test' });

    // 1. Prime cache when no keys are configured
    host.appendLiveMessage?.(session.id, { role: 'user', text: `before ${keyA}` });
    let detail = host.getSession(session.id);
    assert.ok(detail);
    assert.equal(detail.messages[0]?.text, `before ${keyA}`);

    // 2. updateProviderConfig sets keyA -> cache must invalidate immediately
    await host.updateProviderConfig({ provider: 'openai', apiKey: keyA });
    host.appendLiveMessage?.(session.id, { role: 'user', text: `with keyA ${keyA}` });
    detail = host.getSession(session.id);
    assert.ok(detail);
    assert.equal(detail.messages[1]?.text, 'with keyA [REDACTED]');

    // 3. updateProviderConfig rotates keyA -> keyB -> keyB redacted, keyA no longer redacted
    await host.updateProviderConfig({ provider: 'openai', apiKey: keyB });
    host.appendLiveMessage?.(session.id, { role: 'user', text: `rotated ${keyA} and ${keyB}` });
    detail = host.getSession(session.id);
    assert.ok(detail);
    assert.equal(detail.messages[2]?.text, `rotated ${keyA} and [REDACTED]`);

    // 4. upsertCustomProfile adds keyCustom -> cache must invalidate immediately
    const upserted = await host.upsertCustomProfile({
      label: 'Test Relay',
      protocol: 'openai-chat-completions',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: keyCustom,
    });
    host.appendLiveMessage?.(session.id, { role: 'user', text: `relay ${keyCustom}` });
    detail = host.getSession(session.id);
    assert.ok(detail);
    assert.equal(detail.messages[3]?.text, 'relay [REDACTED]');

    // 5. deleteProvider removes custom profile -> keyCustom is no longer redacted
    await host.deleteProvider(upserted.profile.id);
    host.appendLiveMessage?.(session.id, { role: 'user', text: `after delete ${keyCustom}` });
    detail = host.getSession(session.id);
    assert.ok(detail);
    assert.equal(detail.messages[4]?.text, `after delete ${keyCustom}`);

    // 6. clearApiKey clears keyB -> keyB is no longer redacted
    await host.updateProviderConfig({ provider: 'openai', clearApiKey: true });
    host.appendLiveMessage?.(session.id, { role: 'user', text: `after clear ${keyB}` });
    detail = host.getSession(session.id);
    assert.ok(detail);
    assert.equal(detail.messages[5]?.text, `after clear ${keyB}`);
  } finally {
    cleanup();
  }
});
