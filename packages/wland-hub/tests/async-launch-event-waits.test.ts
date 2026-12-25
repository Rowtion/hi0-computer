import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import type { HeadlessWindow } from 'wland/headless';
import { InputArbiter } from '../src/arbiter.js';
import {
  createMcpRuntime,
  type McpVmController,
  waitForLaunchedWindow,
} from '../src/mcp-runtime.js';
import { ShadowCompositor } from '../src/shadow-compositor.js';

function makeWindow(overrides: Partial<HeadlessWindow> = {}): HeadlessWindow {
  return {
    key: '1:10',
    conn: 1,
    surface: 10,
    appId: 'foot',
    title: 'Terminal',
    x: 100,
    y: 40,
    width: 900,
    height: 600,
    focused: true,
    minimized: false,
    hidden: false,
    maximized: false,
    order: 1,
    minW: 0,
    minH: 0,
    maxW: 0,
    maxH: 0,
    ...overrides,
  } as HeadlessWindow;
}

interface ShadowInternals {
  headless: { windows: () => HeadlessWindow[]; dispose: () => void } | null;
  synced: boolean;
  commitSeq: number;
  lastCommitAt: number;
  windowChangeWaiters: Set<() => void>;
  commitWaiters: Set<() => void>;
}

function createConnectedTestShadow(initialWindows: HeadlessWindow[] = []) {
  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:0/unused',
    idleDisconnectMs: 0,
  });
  let windows = [...initialWindows];
  const internals = shadow as unknown as ShadowInternals;
  internals.headless = {
    windows: () => windows,
    dispose: () => undefined,
  };
  internals.synced = true;

  const emitWindowsChange = (nextWindows: HeadlessWindow[]) => {
    windows = [...nextWindows];
    if (internals.windowChangeWaiters.size > 0) {
      const list = Array.from(internals.windowChangeWaiters);
      internals.windowChangeWaiters.clear();
      for (const wake of list) wake();
    }
  };

  const emitCommit = () => {
    internals.commitSeq += 1;
    internals.lastCommitAt = Date.now();
    if (internals.commitWaiters.size > 0) {
      const list = Array.from(internals.commitWaiters);
      internals.commitWaiters.clear();
      for (const wake of list) wake();
    }
  };

  return { shadow, internals, emitWindowsChange, emitCommit };
}

test('ShadowCompositor.waitForWindow wakes immediately on window change and cleans up waiters', async () => {
  const { shadow, internals, emitWindowsChange } = createConnectedTestShadow([]);
  try {
    setTimeout(() => {
      emitWindowsChange([makeWindow({ key: '1:20', appId: 'libreoffice-writer', title: 'Doc' })]);
    }, 15);

    const t0 = performance.now();
    const win = await shadow.waitForWindow('libreoffice-writer', 2000);
    const elapsedMs = performance.now() - t0;

    assert.ok(win, 'Expected window to be found');
    assert.equal(win.key, '1:20');
    assert.ok(
      elapsedMs < 100,
      `Expected immediate event-driven wakeup (<100ms, avoiding 120ms poll), got ${elapsedMs.toFixed(1)}ms`,
    );
    assert.equal(internals.windowChangeWaiters.size, 0, 'windowChangeWaiters should be empty after wakeup');

    // Timeout path should also clean up waiter references
    const missing = await shadow.waitForWindow('nonexistent-app', 30);
    assert.equal(missing, undefined);
    assert.equal(internals.windowChangeWaiters.size, 0, 'windowChangeWaiters should be empty after timeout');
  } finally {
    shadow.disconnect();
  }
});

test('ShadowCompositor.waitForSettle wakes on commit events without 60ms polling and cleans up waiters', async () => {
  const { shadow, internals, emitCommit } = createConnectedTestShadow([]);
  try {
    // Emit a commit at 10ms, then stay quiet for 25ms -> should settle around ~35ms (well below a 60ms poll tick + quietMs)
    setTimeout(() => emitCommit(), 10);

    const t0 = performance.now();
    const settled = await shadow.waitForSettle(25, 1000);
    const elapsedMs = performance.now() - t0;

    assert.equal(settled, true);
    assert.ok(
      elapsedMs >= 28 && elapsedMs < 95,
      `Expected event-driven settle around ~35ms, got ${elapsedMs.toFixed(1)}ms`,
    );
    assert.equal(internals.commitWaiters.size, 0, 'commitWaiters should be empty after settle');

    // Timeout path when commits keep arriving faster than quietMs should return false and clean up waiters
    const interval = setInterval(() => emitCommit(), 10);
    try {
      const timedOut = await shadow.waitForSettle(80, 45);
      assert.equal(timedOut, false);
      assert.equal(internals.commitWaiters.size, 0, 'commitWaiters should be empty after timeout');
    } finally {
      clearInterval(interval);
    }
  } finally {
    shadow.disconnect();
  }
});

test('waitForLaunchedWindow wakes immediately on window change and skips preferNewUntil when alreadyRunning without args', async () => {
  const existingWin = makeWindow({ key: '1:10', appId: 'foot', title: 'Terminal' });
  const { shadow, internals, emitWindowsChange } = createConnectedTestShadow([existingWin]);

  try {
    // 1. Reused-window launch (alreadyRunning: true, no forwarded args) returns immediately without 1100ms delay
    const t0 = performance.now();
    const reused = await waitForLaunchedWindow(shadow, 'terminal', undefined, 3500, {
      beforeKeys: new Set([existingWin.key]),
      alreadyRunning: true,
    });
    const reusedMs = performance.now() - t0;

    assert.ok(reused);
    assert.equal(reused.key, existingWin.key);
    assert.ok(
      reusedMs < 50,
      `Expected immediate reused-window return (<50ms, skipping 1100ms grace), got ${reusedMs.toFixed(1)}ms`,
    );

    // 2. Fresh launch wakes immediately when onWindowsChange delivers the new window
    setTimeout(() => {
      emitWindowsChange([
        existingWin,
        makeWindow({ key: '1:30', appId: 'gimp', title: 'GNU Image Manipulation Program' }),
      ]);
    }, 15);

    const t1 = performance.now();
    const launched = await waitForLaunchedWindow(shadow, 'gimp', undefined, 3500, {
      beforeKeys: new Set([existingWin.key]),
      alreadyRunning: false,
    });
    const launchedMs = performance.now() - t1;

    assert.ok(launched);
    assert.equal(launched.key, '1:30');
    assert.ok(
      launchedMs < 100,
      `Expected immediate wakeup on window change (<100ms), got ${launchedMs.toFixed(1)}ms`,
    );
    assert.equal(internals.windowChangeWaiters.size, 0);
  } finally {
    shadow.disconnect();
  }
});

test('app_launch fails early with WAYLAND_INCOMPATIBLE when background crash watcher records an issue', async () => {
  const { shadow } = createConnectedTestShadow([]);
  const arbiter = new InputArbiter();
  let issueAvailable = false;
  let getLaunchIssuesCalls = 0;

  const mockVmStatus = {
    runtime: 'apple-container' as const,
    vmName: 'hi0-space',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir: '/workspace',
    apps: [
      {
        id: 'fake-x11',
        title: 'Fake X11 App',
        preinstalled: false,
        installed: true,
        running: false,
        pid: null,
      },
    ],
  };

  const mockVm: McpVmController = {
    status: async () => mockVmStatus,
    ensureRunning: async () => mockVmStatus,
    reset: async () => mockVmStatus,
    launchApp: async (app) => {
      // Simulate async guest launch: returns ok: true immediately, background watcher records issue at 40ms
      setTimeout(() => {
        issueAvailable = true;
      }, 40);
      return { ok: true, app, pid: 4321, alreadyRunning: false };
    },
    getLaunchIssues: async (app) => {
      getLaunchIssuesCalls += 1;
      if (!issueAvailable) return [];
      return [
        {
          code: 'WAYLAND_INCOMPATIBLE',
          app: app ?? 'fake-x11',
          title: 'Fake X11 App',
          error: 'Fake X11 App requires X11 (Hi0 is pure Wayland).',
          reason: 'QXcbConnection: Could not connect to display',
          suggestion: 'Use a Wayland-native alternative.',
          exitCode: 1,
          detectedAt: Date.now() / 1000,
        },
      ];
    },
  };

  try {
    const runtime = createMcpRuntime({ arbiter, vm: mockVm, shadow });
    const t0 = performance.now();
    const res = await runtime.executeTool('app_launch', { app: 'fake-x11' });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'ACTION_BLOCKED');
    assert.equal(
      (res.error?.details as Record<string, unknown> | undefined)?.reasonCode,
      'WAYLAND_INCOMPATIBLE',
    );
    assert.ok(getLaunchIssuesCalls >= 1, 'Expected vm.getLaunchIssues to be checked');
    assert.ok(
      elapsedMs < 1000,
      `Expected early WAYLAND_INCOMPATIBLE failure (<1000ms instead of 3500ms timeout), got ${elapsedMs.toFixed(1)}ms`,
    );
  } finally {
    shadow.disconnect();
  }
});
