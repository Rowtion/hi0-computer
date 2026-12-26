import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyHubReadinessPatch,
  applyHubStatusPayload,
  getHubStatusSnapshot,
  isWaylandSystemWaking,
  refreshHubStatus,
} from '../src/stores/hub-status-store';

test('cold-boot pushed runtime.readiness sets readinessLoaded and enables isWaylandSystemWaking before /api/status arrives', () => {
  const initial = getHubStatusSnapshot();
  assert.equal(initial.loaded, false);
  assert.equal(initial.readinessLoaded, false);
  assert.equal(
    isWaylandSystemWaking({
      statusLoaded: initial.loaded,
      readinessLoaded: initial.readinessLoaded,
      vmRunning: initial.vmRunning,
      waylandReady: initial.waylandReady,
      bootstrapPhase: initial.bootstrapPhase,
    }),
    false,
  );

  applyHubReadinessPatch({
    vm: { vmRunning: true, waylandReady: false, lifecycleState: 'running' },
    bootstrap: {
      phase: 'starting_vm',
      ready: false,
      percent: 45,
      needsReboot: false,
      error: null,
      errorCode: null,
    },
  });

  const afterColdPush = getHubStatusSnapshot();
  assert.equal(afterColdPush.loaded, false, 'full /api/status has not arrived yet');
  assert.equal(afterColdPush.readinessLoaded, true, 'pushed runtime.readiness marks readinessLoaded');
  assert.equal(
    isWaylandSystemWaking({
      statusLoaded: afterColdPush.loaded,
      readinessLoaded: afterColdPush.readinessLoaded,
      vmRunning: afterColdPush.vmRunning,
      waylandReady: afterColdPush.waylandReady,
      bootstrapPhase: afterColdPush.bootstrapPhase,
    }),
    true,
  );
});

function resetStoreBaseline(): void {
  applyHubStatusPayload({
    ok: true,
    control: { state: 'AGENT_CONTROL', epoch: 1, locked: false },
    vm: {
      vmRunning: false,
      waylandReady: false,
      lifecycleState: 'stopped',
      firewallActive: false,
      blockedCidrs: [],
      workspaceDir: '',
      resources: null,
      gpu: null,
      apps: [],
    },
    bootstrap: {
      phase: 'starting_vm',
      ready: false,
      needsReboot: false,
      error: null,
      errorCode: null,
    },
  });
}

test('applyHubReadinessPatch updates waylandReady immediately and is idempotent', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'http://127.0.0.1:4190' },
  };
  let refreshDone!: () => void;
  const refreshSettled = new Promise<void>((resolve) => {
    refreshDone = resolve;
  });
  // Stub fetch so post-ready metadata refresh does not hit the network in this test
  globalThis.fetch = (async () => {
    refreshDone();
    return new Response(JSON.stringify({ ok: false }), { status: 200 });
  }) as typeof fetch;

  try {
    resetStoreBaseline();
    assert.equal(getHubStatusSnapshot().waylandReady, false);

    applyHubReadinessPatch({
      vm: { vmRunning: true, waylandReady: true, lifecycleState: 'running' },
      bootstrap: {
        phase: 'ready',
        ready: true,
        percent: 100,
        needsReboot: false,
        error: null,
        errorCode: null,
      },
    });

    const afterPush = getHubStatusSnapshot();
    assert.equal(afterPush.vmRunning, true);
    assert.equal(afterPush.waylandReady, true);
    assert.equal(afterPush.vmLifecycleState, 'running');
    assert.equal(afterPush.bootstrapPhase, 'ready');
    assert.equal(afterPush.bootstrapIssue, null);

    // Identical patch must be a no-op (snapshot reference unchanged)
    applyHubReadinessPatch({
      vm: { vmRunning: true, waylandReady: true, lifecycleState: 'running' },
      bootstrap: {
        phase: 'ready',
        ready: true,
        percent: 100,
        needsReboot: false,
        error: null,
        errorCode: null,
      },
    });
    assert.strictEqual(getHubStatusSnapshot(), afterPush);

    // Wait for the triggered post-ready refresh to settle before restoring global fetch
    await refreshSettled;
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test('out-of-order HTTP /api/status response cannot overwrite a newer waylandReady: true push and triggers post-ready metadata refresh', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'http://127.0.0.1:4190' },
  };

  let fetchCallCount = 0;
  let resolveFirstFetch!: (res: Response) => void;
  let resolveSecondFetch!: (res: Response) => void;
  let markFirstStarted!: () => void;
  const firstFetchStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  const secondFetchStarted = new Promise<void>((resolve) => {
    globalThis.fetch = (() => {
      fetchCallCount += 1;
      if (fetchCallCount === 1) {
        markFirstStarted();
        return new Promise<Response>((res) => {
          resolveFirstFetch = res;
        });
      }
      resolve();
      return new Promise<Response>((res) => {
        resolveSecondFetch = res;
      });
    }) as typeof fetch;
  });

  try {
    resetStoreBaseline();

    // 1. Start HTTP /api/status poll while VM is not yet ready
    const firstPoll = refreshHubStatus();
    await firstFetchStarted;
    assert.equal(fetchCallCount, 1);

    // 2. While HTTP #1 is in flight, WS pushes waylandReady: true
    applyHubReadinessPatch({
      vm: { vmRunning: true, waylandReady: true, lifecycleState: 'running' },
      bootstrap: {
        phase: 'ready',
        ready: true,
        percent: 100,
        needsReboot: false,
        error: null,
        errorCode: null,
      },
    });
    assert.equal(getHubStatusSnapshot().waylandReady, true);

    // 3. Stale HTTP #1 finally resolves with waylandReady: false + partial metadata
    resolveFirstFetch(
      new Response(
        JSON.stringify({
          ok: true,
          vm: {
            vmRunning: true,
            waylandReady: false,
            lifecycleState: 'running',
            firewallActive: true,
            workspaceDir: '/Users/test/space',
          },
          bootstrap: {
            phase: 'starting_vm',
            ready: false,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await firstPoll;

    // Stale HTTP response must NOT regress waylandReady or bootstrapPhase,
    // while non-readiness telemetry (workspaceDir, firewallActive) is applied.
    const afterStaleHttp = getHubStatusSnapshot();
    assert.equal(afterStaleHttp.waylandReady, true);
    assert.equal(afterStaleHttp.bootstrapPhase, 'ready');
    assert.equal(afterStaleHttp.firewallActive, true);
    assert.equal(afterStaleHttp.workspaceDir, '/Users/test/space');

    // 4. Because waylandReady flipped true while HTTP #1 was in flight, a fresh post-ready
    // /api/status refresh is automatically triggered.
    await secondFetchStarted;
    assert.equal(fetchCallCount, 2);

    resolveSecondFetch(
      new Response(
        JSON.stringify({
          ok: true,
          vm: {
            vmRunning: true,
            waylandReady: true,
            lifecycleState: 'running',
            firewallActive: true,
            workspaceDir: '/Users/test/space',
            resources: {
              cpuCores: 4,
              memoryTotalMb: 4096,
              memoryAvailableMb: 2048,
              diskTotalGb: 64,
              diskFreeGb: 40,
            },
          },
          bootstrap: {
            phase: 'ready',
            ready: true,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await new Promise((r) => setTimeout(r, 15));

    const afterFreshHttp = getHubStatusSnapshot();
    assert.equal(afterFreshHttp.waylandReady, true);
    assert.equal(afterFreshHttp.resources?.cpuCores, 4);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test('fresh HTTP /api/status started after push reconciles waylandReady back to false when disconnected', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'http://127.0.0.1:4190' },
  };

  try {
    resetStoreBaseline();

    // Seed ready state via HTTP + push
    applyHubStatusPayload({
      ok: true,
      vm: { vmRunning: true, waylandReady: true, lifecycleState: 'running' },
    });
    assert.equal(getHubStatusSnapshot().waylandReady, true);

    // Subsequent HTTP poll started after any push reports VM stopped
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          vm: { vmRunning: false, waylandReady: false, lifecycleState: 'stopped' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    await refreshHubStatus();
    assert.equal(getHubStatusSnapshot().vmRunning, false);
    assert.equal(getHubStatusSnapshot().waylandReady, false);
    assert.equal(getHubStatusSnapshot().vmLifecycleState, 'stopped');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test('waylandReady flip to true aborts pending slow /api/status and hydrates metadata immediately without waiting', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'http://127.0.0.1:4190' },
  };

  let fetchCallCount = 0;
  let firstRequestAborted = false;
  let markFirstStarted!: () => void;
  const firstFetchStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let markSecondStarted!: () => void;
  const secondFetchStarted = new Promise<void>((resolve) => {
    markSecondStarted = resolve;
  });

  globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
    fetchCallCount += 1;
    if (fetchCallCount === 1) {
      markFirstStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          firstRequestAborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    markSecondStarted();
    return Promise.resolve(
      new Response(
        JSON.stringify({
          ok: true,
          vm: {
            vmRunning: true,
            waylandReady: true,
            lifecycleState: 'running',
            workspaceDir: '/Users/test/cold-ready',
            resources: {
              cpuCores: 8,
              memoryTotalMb: 8192,
              memoryAvailableMb: 4096,
              diskTotalGb: 128,
              diskFreeGb: 90,
            },
          },
          bootstrap: { phase: 'ready', ready: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
  }) as typeof fetch;

  try {
    resetStoreBaseline();

    // Start slow pre-ready /api/status that never resolves unless aborted
    const slowPoll = refreshHubStatus();
    await firstFetchStarted;
    assert.equal(fetchCallCount, 1);

    // Push waylandReady: true while slowPoll is still pending
    applyHubReadinessPatch({
      vm: { vmRunning: true, waylandReady: true, lifecycleState: 'running' },
      bootstrap: {
        phase: 'ready',
        ready: true,
        percent: 100,
        needsReboot: false,
        error: null,
        errorCode: null,
      },
    });

    // Fresh metadata fetch starts immediately without waiting for slowPoll
    await secondFetchStarted;
    assert.equal(fetchCallCount, 2);
    assert.equal(firstRequestAborted, true, 'stale pre-ready /api/status request should be aborted');

    await slowPoll;
    await new Promise((r) => setTimeout(r, 15));

    const snap = getHubStatusSnapshot();
    assert.equal(snap.waylandReady, true);
    assert.equal(snap.workspaceDir, '/Users/test/cold-ready');
    assert.equal(snap.resources?.cpuCores, 8);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});
