import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync, type FSWatcher } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import type { ActivityEntry, HubServerEvent } from '@hi0/protocol';
import {
  createCoalescedOutputsLister,
  diffWorkspaceTree,
  snapshotWorkspaceTree,
  statWorkspaceTargetPath,
  WorkspaceChangeWatcher,
  type ActivityStreamEvent,
} from '../src/activity.js';
import { InputArbiter } from '../src/arbiter.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { createManagedAgentHost } from '../src/managed-agent-host.js';
import { createMcpActionRunner } from '../src/mcp-action-runner.js';
import type { createMcpRuntime } from '../src/mcp-runtime.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { OsUserManager } from '../src/users.js';

function createFakeFsWatcher() {
  const emitter = new EventEmitter();
  let closed = false;
  const watcher = Object.assign(emitter, {
    close() {
      closed = true;
    },
    ref() {
      return watcher;
    },
    unref() {
      return watcher;
    },
    [Symbol.asyncIterator]: undefined as unknown,
  }) as unknown as FSWatcher & { isClosed: () => boolean };
  Object.defineProperty(watcher, 'isClosed', { value: () => closed });
  return watcher;
}

function makeBaseRunnerDeps(
  tmp: string,
  overrides: Partial<Parameters<typeof createMcpActionRunner>[0]> & {
    executeTool?: (tool: string, input: Record<string, unknown>) => Promise<unknown>;
  } = {},
) {
  const controlEvents: HubServerEvent[] = [];
  const activityEvents: ActivityStreamEvent[] = [];
  const activityLog: ActivityEntry[] = [];
  const outputOwners = new Map<string, { userId: string; displayName: string; color: string }>();
  const fakeMcpRuntime = {
    executeTool:
      overrides.executeTool ??
      (async () => ({
        ok: true,
        data: { ok: true },
        epoch: 0,
        controlState: 'AGENT_CONTROL' as const,
        disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
      })),
  };

  const { executeTool: _exec, ...rest } = overrides;
  const runner = createMcpActionRunner({
    autoYieldOnAgentTask: false,
    workspaceDir: tmp,
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    osUsers: new OsUserManager(),
    shellRuns: new ShellRunRegistry(),
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
    outputOwners,
    activityLog,
    activeCodeModeAborts: new Set(),
    getMcpRuntime: () => fakeMcpRuntime as unknown as ReturnType<typeof createMcpRuntime>,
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
    getOrCreateCodeModeDispatcher: () => null,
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
    nextSeq: () => controlEvents.length + 1,
    makeStateEvent: () => ({
      type: 'session.state',
      seq: 1,
      state: 'AGENT_CONTROL',
      epoch: 0,
      controllerClientId: null,
      locked: false,
    }),
    broadcastControlEvent: (ev) => controlEvents.push(ev),
    broadcastActivityEvent: (ev) => activityEvents.push(ev),
    hasActivitySubscribers: () => true,
    ...rest,
  });

  return { runner, controlEvents, activityEvents, activityLog, outputOwners };
}

async function waitForDoneCount(
  activityEvents: ActivityStreamEvent[],
  expected: number,
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (
    Date.now() < deadline &&
    activityEvents.filter((e) => e.type === 'activity.done').length < expected
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('read-only shell_exec and managed shell with connected subscribers run 0 snapshots, 0 stat calls, and skip listOutputsWithOwners', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-watcher-ro-'));
  mkdirSync(join(tmp, 'out'), { recursive: true });
  mkdirSync(join(tmp, 'downloads'), { recursive: true });
  for (let i = 0; i < 40; i += 1) {
    writeFileSync(join(tmp, 'out', `existing-${i}.txt`), `data-${i}`);
  }

  let snapshotCalls = 0;
  let statCalls = 0;
  let listOutputsCalls = 0;
  const watcher = new WorkspaceChangeWatcher({
    hasActivitySubscribers: () => true,
    settleMs: 12,
    snapshotWorkspaceTree: async (dir) => {
      snapshotCalls += 1;
      return snapshotWorkspaceTree(dir);
    },
    statWorkspaceTargetPath: async (dir, target, opts) => {
      statCalls += 1;
      return statWorkspaceTargetPath(dir, target, opts);
    },
  });

  const { runner, controlEvents, activityEvents } = makeBaseRunnerDeps(tmp, {
    workspaceWatcher: watcher,
    listOutputsWithOwners: async () => {
      listOutputsCalls += 1;
      return [];
    },
    snapshotWorkspaceTree: async (dir) => {
      snapshotCalls += 1;
      return snapshotWorkspaceTree(dir);
    },
    statWorkspaceTargetPath: async (dir, target, opts) => {
      statCalls += 1;
      return statWorkspaceTargetPath(dir, target, opts);
    },
  });

  const hostActivityEvents: ActivityStreamEvent[] = [];
  let hostListOutputsCalls = 0;
  let hostSeq = 0;
  const host = createManagedAgentHost({
    baseDataDir: tmp,
    workspaceDir: tmp,
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    osUsers: new OsUserManager(),
    shellRuns: new ShellRunRegistry(),
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
    outputOwners: new Map(),
    activityLog: [],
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
        workspaceDir: tmp,
        apps: [],
      }),
      execShell: async () => ({
        exitCode: 0,
        stdout: 'read-only-output',
        stderr: '',
        cwd: '/workspace',
        user: 'guiuser' as const,
      }),
    },
    getSessionTracker: () => null,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: tmp,
      defaultSpaceDir: tmp,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
    listOutputsWithOwners: async () => {
      hostListOutputsCalls += 1;
      return [];
    },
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
      hostSeq += 1;
      return hostSeq;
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
    broadcastActivityEvent: (ev) => hostActivityEvents.push(ev),
    hasActivitySubscribers: () => true,
    workspaceWatcher: watcher,
    snapshotWorkspaceTree: async (dir) => {
      snapshotCalls += 1;
      return snapshotWorkspaceTree(dir);
    },
    statWorkspaceTargetPath: async (dir, target, opts) => {
      statCalls += 1;
      return statWorkspaceTargetPath(dir, target, opts);
    },
  });

  try {
    await runner.runMcpTool(
      'shell_exec',
      { command: 'ls -la /workspace/out' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    await waitForDoneCount(activityEvents, 1);

    const shellTool = host.tools.find((t) => t.name === 'shell')!;
    await shellTool.execute(
      { command: 'pwd' },
      { sessionId: 'sess_ro', executionId: 'exec_ro', signal: new AbortController().signal },
    );
    await waitForDoneCount(hostActivityEvents, 1);

    assert.equal(snapshotCalls, 0, 'Read-only opaque commands must issue 0 snapshotWorkspaceTree calls');
    assert.equal(statCalls, 0, 'Read-only opaque commands must issue 0 fs.stat() calls');
    assert.equal(listOutputsCalls, 0, 'Read-only MCP shell_exec must skip listOutputsWithOwners');
    assert.equal(hostListOutputsCalls, 0, 'Read-only managed shell must skip listOutputsWithOwners in finalizeDone');
    assert.equal(controlEvents.filter((e) => e.type === 'action.result').length, 1);
  } finally {
    watcher.close();
    await host.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('opaque shell writes/overwrites/renames report exact paths (capped at 24), ignore hidden/ignored dirs, attribute owners, and deliver recentOutputs', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-watcher-writes-'));
  mkdirSync(join(tmp, 'out', 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(tmp, 'downloads'), { recursive: true });
  writeFileSync(join(tmp, 'out', 'existing.txt'), 'v1');

  let snapshotCalls = 0;
  let statCalls = 0;
  const mockOutputs = [
    {
      path: '/workspace/out/created.txt',
      name: 'created.txt',
      area: 'out' as const,
      size: 5,
      mtimeMs: Date.now(),
      isDirectory: false,
    },
  ];

  const watcher = new WorkspaceChangeWatcher({
    hasActivitySubscribers: () => true,
    settleMs: 15,
    snapshotWorkspaceTree: async (dir) => {
      snapshotCalls += 1;
      return snapshotWorkspaceTree(dir);
    },
    statWorkspaceTargetPath: async (dir, target, opts) => {
      statCalls += 1;
      return statWorkspaceTargetPath(dir, target, opts);
    },
  });

  const { runner, activityEvents, outputOwners } = makeBaseRunnerDeps(tmp, {
    workspaceWatcher: watcher,
    listOutputsWithOwners: async () => mockOutputs,
    snapshotWorkspaceTree: async (dir) => {
      snapshotCalls += 1;
      return snapshotWorkspaceTree(dir);
    },
    statWorkspaceTargetPath: async (dir, target, opts) => {
      statCalls += 1;
      return statWorkspaceTargetPath(dir, target, opts);
    },
    executeTool: async (_tool, input) => {
      const cmd = String(input.command ?? '');
      if (cmd === 'write-mixed') {
        writeFileSync(join(tmp, 'out', 'created.txt'), 'hello');
        writeFileSync(join(tmp, 'out', 'existing.txt'), 'v2-overwritten');
        writeFileSync(join(tmp, 'downloads', 'dl-tmp.bin'), 'tmp');
        renameSync(join(tmp, 'downloads', 'dl-tmp.bin'), join(tmp, 'downloads', 'final.bin'));
        // Hidden & ignored dirs must not be reported
        writeFileSync(join(tmp, 'out', '.hidden.txt'), 'secret');
        writeFileSync(join(tmp, 'out', 'node_modules', 'pkg', 'index.js'), 'ignored');
      } else if (cmd === 'write-30') {
        for (let i = 0; i < 30; i += 1) {
          writeFileSync(join(tmp, 'out', `batch-${String(i).padStart(2, '0')}.txt`), `n=${i}`);
        }
      }
      return {
        ok: true,
        data: { exitCode: 0 },
        epoch: 0,
        controlState: 'AGENT_CONTROL' as const,
        disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
      };
    },
  });

  try {
    await runner.runMcpTool(
      'shell_exec',
      { command: 'write-mixed' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    await waitForDoneCount(activityEvents, 1);

    const done1 = activityEvents.find(
      (e): e is Extract<ActivityStreamEvent, { type: 'activity.done' }> => e.type === 'activity.done',
    )!;
    const diff1 = done1.entry.workspaceDiff ?? [];
    assert.ok(diff1.includes('/workspace/out/created.txt'), `Missing created.txt in ${JSON.stringify(diff1)}`);
    assert.ok(diff1.includes('/workspace/out/existing.txt'), `Missing existing.txt in ${JSON.stringify(diff1)}`);
    assert.ok(diff1.includes('/workspace/downloads/final.bin'), `Missing final.bin in ${JSON.stringify(diff1)}`);
    assert.ok(!diff1.some((p) => p.includes('.hidden')), `Hidden file must be ignored: ${JSON.stringify(diff1)}`);
    assert.ok(!diff1.some((p) => p.includes('node_modules')), `node_modules must be ignored: ${JSON.stringify(diff1)}`);
    assert.ok(outputOwners.has('/workspace/out/created.txt'));
    assert.ok(outputOwners.has('/workspace/downloads/final.bin'));
    assert.deepEqual(done1.recentOutputs, mockOutputs);
    assert.equal(snapshotCalls, 0);
    assert.ok(statCalls <= 5, `Expected O(K) targeted stat calls, got ${statCalls}`);

    // Cap at 24 newest paths when 30 files are written
    await runner.runMcpTool(
      'shell_exec',
      { command: 'write-30' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    await waitForDoneCount(activityEvents, 2);
    const doneEvents = activityEvents.filter(
      (e): e is Extract<ActivityStreamEvent, { type: 'activity.done' }> => e.type === 'activity.done',
    );
    assert.equal(doneEvents[1]?.entry.workspaceDiff?.length, 24, 'workspaceDiff must be capped at 24 newest paths');
    assert.equal(snapshotCalls, 0);
  } finally {
    watcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('known-path workspace_files write and ui_screenshot emit in <5ms during concurrent slow opaque shell burst', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-decoupled-lanes-'));
  mkdirSync(join(tmp, 'out'), { recursive: true });

  const deferredSnaps: Array<() => void> = [];
  const slowFallbackWatcher = new WorkspaceChangeWatcher({
    hasActivitySubscribers: () => true,
    watchFn: () => {
      throw Object.assign(new Error('simulated ENOSPC'), { code: 'ENOSPC' });
    },
    snapshotWorkspaceTree: () =>
      new Promise((resolve) => {
        deferredSnaps.push(() => resolve(new Map()));
      }),
  });

  const { runner, controlEvents, activityEvents } = makeBaseRunnerDeps(tmp, {
    workspaceWatcher: slowFallbackWatcher,
    snapshotWorkspaceTree: () =>
      new Promise((resolve) => {
        deferredSnaps.push(() => resolve(new Map()));
      }),
    executeTool: async (tool, input) => {
      if (tool === 'workspace_files' && input.action === 'write') {
        const rel = String(input.path ?? '').replace(/^\/?workspace\//, '');
        writeFileSync(join(tmp, rel), String(input.content ?? ''));
        return {
          ok: true,
          data: { path: `/workspace/${rel}` },
          epoch: 0,
          controlState: 'AGENT_CONTROL' as const,
          disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
        };
      }
      if (tool === 'ui_screenshot') {
        const saveAs = String(input.saveAs ?? 'shot.png');
        writeFileSync(join(tmp, 'out', saveAs), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return {
          ok: true,
          data: { savedPath: `/workspace/out/${saveAs}`, width: 100, height: 100, mimeType: 'image/png' },
          epoch: 0,
          controlState: 'AGENT_CONTROL' as const,
          disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
        };
      }
      return {
        ok: true,
        data: { exitCode: 0 },
        epoch: 0,
        controlState: 'AGENT_CONTROL' as const,
        disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
      };
    },
  });

  try {
    // Launch 3 opaque shell calls whose fallback snapshots stay pending
    await Promise.all([
      runner.runMcpTool('shell_exec', { command: 'echo 1' }, { userId: 'admin', trustedInternalAdmin: true }),
      runner.runMcpTool('shell_exec', { command: 'echo 2' }, { userId: 'admin', trustedInternalAdmin: true }),
      runner.runMcpTool('shell_exec', { command: 'echo 3' }, { userId: 'admin', trustedInternalAdmin: true }),
    ]);

    // Single-flight coalescing: all 3 opaque starts share 1 in-flight pre-snapshot!
    assert.equal(deferredSnaps.length, 1, 'Overlapping fallback snapshots must coalesce single-flight');

    // Measure known-path workspace_files write + ui_screenshot while opaque jobs are blocked
    const t0 = performance.now();
    await runner.runMcpTool(
      'workspace_files',
      { action: 'write', path: 'out/fast.txt', content: 'fast' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    await runner.runMcpTool(
      'ui_screenshot',
      { saveAs: 'fast-shot.png' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    await waitForDoneCount(activityEvents, 2);
    const fastLaneMs = performance.now() - t0;

    assert.ok(
      fastLaneMs < 50,
      `Expected fast-lane writes to emit immediately without waiting for blocked opaque shells, took ${fastLaneMs.toFixed(2)}ms`,
    );
    const emittedResultIds = controlEvents
      .filter((e): e is Extract<HubServerEvent, { type: 'action.result' }> => e.type === 'action.result')
      .map((e) => e.actionId);
    assert.deepEqual(emittedResultIds.sort(), ['act_4', 'act_5']);

    // Release pending fallback snapshots so all 3 opaque shells also complete cleanly
    while (deferredSnaps.length > 0) deferredSnaps.shift()!();
    const afterDeadline = Date.now() + 2_000;
    while (Date.now() < afterDeadline && activityEvents.filter((e) => e.type === 'activity.done').length < 5) {
      while (deferredSnaps.length > 0) deferredSnaps.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(activityEvents.filter((e) => e.type === 'activity.done').length, 5);
  } finally {
    slowFallbackWatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('watcher error and ring buffer overflow trigger single-flight snapshotWorkspaceTree fallback without dropping events', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-watcher-fallback-'));
  mkdirSync(join(tmp, 'out'), { recursive: true });
  mkdirSync(join(tmp, 'downloads'), { recursive: true });

  // 1. Mid-flight watcher error -> automatic single-flight fallback
  const fakeWatchers: Array<{ handle: ReturnType<typeof createFakeFsWatcher>; listener: (ev: string, fn: string | Buffer | null) => void }> = [];
  let errorFallbackSnapshots = 0;
  const errWatcher = new WorkspaceChangeWatcher({
    hasActivitySubscribers: () => true,
    settleMs: 5,
    watchFn: (_dir, _opts, listener) => {
      const handle = createFakeFsWatcher();
      fakeWatchers.push({ handle, listener });
      return handle;
    },
    snapshotWorkspaceTree: async (dir) => {
      errorFallbackSnapshots += 1;
      return snapshotWorkspaceTree(dir);
    },
  });

  // 2. Ring buffer overflow (maxEvents = 2) -> automatic single-flight fallback, then healthy resume
  const overflowWatchers: Array<{ handle: ReturnType<typeof createFakeFsWatcher>; listener: (ev: string, fn: string | Buffer | null) => void }> = [];
  let overflowFallbackSnapshots = 0;
  const overflowWatcher = new WorkspaceChangeWatcher({
    hasActivitySubscribers: () => true,
    settleMs: 5,
    maxEvents: 2,
    watchFn: (_dir, _opts, listener) => {
      const handle = createFakeFsWatcher();
      overflowWatchers.push({ handle, listener });
      return handle;
    },
    snapshotWorkspaceTree: async (dir) => {
      overflowFallbackSnapshots += 1;
      return snapshotWorkspaceTree(dir);
    },
  });

  try {
    const wmErr = errWatcher.captureWatermark(tmp);
    assert.equal(wmErr?.mode, 'watcher');
    writeFileSync(join(tmp, 'out', 'after-error.txt'), 'recovered');
    fakeWatchers[0]!.handle.emit('error', new Error('simulated EIO'));

    const errDiff = await errWatcher.resolveDiff(wmErr);
    assert.ok(errDiff.includes('/workspace/out/after-error.txt'), `Expected fallback diff to recover file, got ${JSON.stringify(errDiff)}`);
    assert.equal(errorFallbackSnapshots, 1);
    assert.equal(errWatcher.activeHandleCount, 0, 'Errored watcher handles must be closed');

    const wmOverflow = overflowWatcher.captureWatermark(tmp);
    assert.equal(wmOverflow?.mode, 'watcher');
    writeFileSync(join(tmp, 'out', 'overflow-file.txt'), 'burst');
    // Emit 4 events into maxEvents=2 ring buffer -> overflows past startSeq
    overflowWatchers[0]!.listener('rename', 'a.txt');
    overflowWatchers[0]!.listener('rename', 'b.txt');
    overflowWatchers[0]!.listener('rename', 'c.txt');
    overflowWatchers[0]!.listener('rename', 'overflow-file.txt');

    const overflowDiff = await overflowWatcher.resolveDiff(wmOverflow);
    assert.ok(
      overflowDiff.includes('/workspace/out/overflow-file.txt'),
      `Expected overflow fallback to recover file, got ${JSON.stringify(overflowDiff)}`,
    );
    assert.equal(overflowFallbackSnapshots, 1);

    // Next command after overflow resumes normal watcher mode without snapshot fallback
    const wmAfterOverflow = overflowWatcher.captureWatermark(tmp);
    assert.equal(wmAfterOverflow?.mode, 'watcher');
    writeFileSync(join(tmp, 'out', 'post-overflow.txt'), 'ok');
    overflowWatchers[0]!.listener('rename', 'post-overflow.txt');
    const postDiff = await overflowWatcher.resolveDiff(wmAfterOverflow);
    assert.deepEqual(postDiff, ['/workspace/out/post-overflow.txt']);
    assert.equal(overflowFallbackSnapshots, 1, 'Healthy watcher must not run extra fallback snapshots after overflow passes');
  } finally {
    errWatcher.close();
    overflowWatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('watcher lifecycle closes handles on subscriber disconnect, space switch, idle TTL, and shutdown, and coalesces overlapping listOutputsWithOwners', async () => {
  const tmpA = mkdtempSync(join(tmpdir(), 'hi0-watcher-life-a-'));
  const tmpB = mkdtempSync(join(tmpdir(), 'hi0-watcher-life-b-'));
  mkdirSync(join(tmpA, 'out'), { recursive: true });
  mkdirSync(join(tmpA, 'downloads'), { recursive: true });
  mkdirSync(join(tmpB, 'out'), { recursive: true });
  mkdirSync(join(tmpB, 'downloads'), { recursive: true });

  const handles: Array<ReturnType<typeof createFakeFsWatcher>> = [];
  let hasSubscribers = true;
  const watcher = new WorkspaceChangeWatcher({
    hasActivitySubscribers: () => hasSubscribers,
    idleTtlMs: 50,
    idleSweepIntervalMs: 5_000,
    watchFn: () => {
      const h = createFakeFsWatcher();
      handles.push(h);
      return h;
    },
  });

  try {
    // Open watchers for space A and space B
    assert.ok(watcher.captureWatermark(tmpA));
    assert.ok(watcher.captureWatermark(tmpB));
    assert.equal(watcher.activeWorkspaceCount, 2);
    assert.equal(watcher.activeHandleCount, 4);

    // Space switch: close space A
    watcher.closeWorkspace(tmpA);
    assert.equal(watcher.activeWorkspaceCount, 1);
    assert.equal(watcher.activeHandleCount, 2);
    assert.equal(handles[0]!.isClosed(), true);
    assert.equal(handles[1]!.isClosed(), true);

    // Idle TTL expiration closes space B
    const closedIdle = watcher.sweepIdleWorkspaces(Date.now() + 100);
    assert.equal(closedIdle, 1);
    assert.equal(watcher.activeHandleCount, 0);
    assert.equal(handles[2]!.isClosed(), true);
    assert.equal(handles[3]!.isClosed(), true);

    // Re-open space A then disconnect all subscribers
    assert.ok(watcher.captureWatermark(tmpA));
    assert.equal(watcher.activeHandleCount, 2);
    hasSubscribers = false;
    watcher.closeAll();
    assert.equal(watcher.activeHandleCount, 0);
    assert.equal(watcher.captureWatermark(tmpA), null, 'Headless mode must not attach watchers');

    // Coalescing overlapping listOutputsWithOwners calls per workspace
    let underlyingCalls = 0;
    let release!: () => void;
    const coalesced = createCoalescedOutputsLister(async (wsRoot) => {
      underlyingCalls += 1;
      await new Promise<void>((r) => {
        release = r;
      });
      return [{ path: `${wsRoot}/out/a.txt` }];
    });
    const p1 = coalesced(tmpA, 120);
    const p2 = coalesced(tmpA, 120);
    assert.equal(p1, p2, 'Overlapping listOutputsWithOwners calls for same workspace must share one promise');
    assert.equal(underlyingCalls, 1);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, r2);
  } finally {
    watcher.close();
    rmSync(tmpA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(tmpB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('benchmark: 600-file workspace opaque burst achieves >=10x reduction in stat calls and post-action latency', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-bench-opaque-600-'));
  const outDir = join(tmp, 'out');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(join(tmp, 'downloads'), { recursive: true });
  for (let i = 0; i < 600; i += 1) {
    writeFileSync(join(outDir, `file-${String(i).padStart(4, '0')}.txt`), `payload-${i}`);
  }

  const watcher = new WorkspaceChangeWatcher({
    hasActivitySubscribers: () => true,
    settleMs: 20,
  });

  try {
    // Baseline ("before"): 10-call burst of dual snapshotWorkspaceTree serialized on postActionEmitChain
    const tBaseStart = performance.now();
    let baselineStatCalls = 0;
    let chain = Promise.resolve();
    for (let i = 0; i < 10; i += 1) {
      const beforePromise = snapshotWorkspaceTree(tmp);
      chain = chain.then(async () => {
        const before = await beforePromise;
        const after = await snapshotWorkspaceTree(tmp);
        diffWorkspaceTree(before, after);
        baselineStatCalls += before.size + after.size;
      });
    }
    await chain;
    const baselineBurstMs = performance.now() - tBaseStart;

    // Optimized ("after"): 10-call burst (8 read-only + 2 single-file writes) using WorkspaceChangeWatcher + decoupled lanes
    let optimizedStatCalls = 0;
    let optimizedSnapshotCalls = 0;
    const { runner, activityEvents } = makeBaseRunnerDeps(tmp, {
      workspaceWatcher: watcher,
      snapshotWorkspaceTree: async (dir) => {
        optimizedSnapshotCalls += 1;
        return snapshotWorkspaceTree(dir);
      },
      statWorkspaceTargetPath: async (dir, target, opts) => {
        optimizedStatCalls += 1;
        return statWorkspaceTargetPath(dir, target, opts);
      },
      executeTool: async (_tool, input) => {
        const cmd = String(input.command ?? '');
        if (cmd.startsWith('write:')) {
          writeFileSync(join(outDir, `${cmd.slice(6)}.txt`), 'new-content');
        }
        return {
          ok: true,
          data: { exitCode: 0 },
          epoch: 0,
          controlState: 'AGENT_CONTROL' as const,
          disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
        };
      },
    });

    // Warm up watcher handle once
    watcher.captureWatermark(tmp);

    const tOptStart = performance.now();
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        runner.runMcpTool(
          'shell_exec',
          { command: idx < 2 ? `write:burst-${idx}` : `read-${idx}` },
          { userId: 'admin', trustedInternalAdmin: true },
        ),
      ),
    );
    await waitForDoneCount(activityEvents, 10);
    const optimizedBurstMs = performance.now() - tOptStart;

    console.log(
      `[bench:opaque-burst-600] baselineStatCalls=${baselineStatCalls} baselineBurstMs=${baselineBurstMs.toFixed(2)} optimizedStatCalls=${optimizedStatCalls} optimizedBurstMs=${optimizedBurstMs.toFixed(2)} statReduction=${(baselineStatCalls / Math.max(1, optimizedStatCalls)).toFixed(1)}x latencyReduction=${(baselineBurstMs / Math.max(0.1, optimizedBurstMs)).toFixed(1)}x`,
    );

    const doneEvents = activityEvents.filter(
      (e): e is Extract<ActivityStreamEvent, { type: 'activity.done' }> => e.type === 'activity.done',
    );
    assert.ok(
      doneEvents.some((e) => e.entry.workspaceDiff?.includes('/workspace/out/burst-0.txt')),
      'Expected burst-0.txt in workspaceDiff',
    );
    assert.ok(
      doneEvents.some((e) => e.entry.workspaceDiff?.includes('/workspace/out/burst-1.txt')),
      'Expected burst-1.txt in workspaceDiff',
    );
    assert.equal(optimizedSnapshotCalls, 0, 'Optimized opaque burst must perform 0 full tree walks');
    assert.ok(
      baselineStatCalls >= optimizedStatCalls * 10,
      `Expected >=10x stat reduction (baseline=${baselineStatCalls}, optimized=${optimizedStatCalls})`,
    );
    assert.ok(
      baselineBurstMs >= optimizedBurstMs * 10,
      `Expected >=10x burst latency reduction (baseline=${baselineBurstMs.toFixed(2)}ms, optimized=${optimizedBurstMs.toFixed(2)}ms)`,
    );
  } finally {
    watcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
