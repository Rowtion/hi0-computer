import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyHubReadinessPatch,
  applyHubStatusPayload,
  getHubStatusSnapshot,
  refreshHubStatus,
} from '../src/stores/hub-status-store';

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

test('applyHubReadinessPatch populates runtimeEngine and containerDownloadUrl on a fresh snapshot and falls back when omitted', () => {
  resetStoreBaseline();
  assert.equal(getHubStatusSnapshot().bootstrapIssue, null);

  applyHubReadinessPatch({
    bootstrap: {
      phase: 'need_container_cli',
      ready: false,
      percent: 0,
      needsReboot: false,
      error: 'WSL2 is not installed',
      errorCode: 'CONTAINER_CLI_MISSING',
      runtimeEngine: 'wsl2',
      containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
    },
  });

  const issue = getHubStatusSnapshot().bootstrapIssue;
  assert.deepEqual(issue, {
    phase: 'need_container_cli',
    runtimeEngine: 'wsl2',
    needsReboot: false,
    error: 'WSL2 is not installed',
    errorCode: 'CONTAINER_CLI_MISSING',
    containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
  });

  // Subsequent push omitting metadata (e.g. older hub) preserves prior runtimeEngine and containerDownloadUrl
  applyHubReadinessPatch({
    bootstrap: {
      phase: 'need_container_cli',
      ready: false,
      percent: 0,
      needsReboot: true,
      error: 'Reboot required to finish WSL2 setup',
      errorCode: 'WSL_REBOOT_REQUIRED',
    },
  });

  assert.deepEqual(getHubStatusSnapshot().bootstrapIssue, {
    phase: 'need_container_cli',
    runtimeEngine: 'wsl2',
    needsReboot: true,
    error: 'Reboot required to finish WSL2 setup',
    errorCode: 'WSL_REBOOT_REQUIRED',
    containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
  });
});

test('applyHubStatusPayload hydrates missing runtimeEngine and containerDownloadUrl from data.bootstrap when preservePushedReadiness is true', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'http://127.0.0.1:4190' },
  };

  let resolveFetch!: (res: Response) => void;
  let markFetchStarted!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    markFetchStarted = resolve;
  });
  globalThis.fetch = (() => {
    markFetchStarted();
    return new Promise<Response>((res) => {
      resolveFetch = res;
    });
  }) as typeof fetch;

  try {
    resetStoreBaseline();
    assert.equal(getHubStatusSnapshot().bootstrapIssue, null);

    // 1. Start an initial /api/status poll
    const inflightPoll = refreshHubStatus();
    await fetchStarted;

    // 2. While /api/status is in flight, an older hub pushes need_container_cli without runtimeEngine or containerDownloadUrl
    applyHubReadinessPatch({
      bootstrap: {
        phase: 'need_container_cli',
        ready: false,
        percent: 0,
        needsReboot: true,
        error: 'Reboot required',
        errorCode: 'WSL_REBOOT_REQUIRED',
      },
    });
    assert.deepEqual(getHubStatusSnapshot().bootstrapIssue, {
      phase: 'need_container_cli',
      runtimeEngine: undefined,
      needsReboot: true,
      error: 'Reboot required',
      errorCode: 'WSL_REBOOT_REQUIRED',
      containerDownloadUrl: undefined,
    });

    // 3. Stale /api/status resolves with metadata in data.bootstrap
    resolveFetch(
      new Response(
        JSON.stringify({
          ok: true,
          vm: {
            vmRunning: false,
            waylandReady: false,
            lifecycleState: 'stopped',
          },
          bootstrap: {
            phase: 'starting_vm',
            ready: false,
            needsReboot: false,
            error: null,
            errorCode: null,
            runtimeEngine: 'wsl2',
            containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await inflightPoll;

    // Pushed phase/needsReboot/error/errorCode are preserved while missing metadata is hydrated
    const afterHttp = getHubStatusSnapshot();
    assert.equal(afterHttp.bootstrapPhase, 'need_container_cli');
    assert.deepEqual(afterHttp.bootstrapIssue, {
      phase: 'need_container_cli',
      runtimeEngine: 'wsl2',
      needsReboot: true,
      error: 'Reboot required',
      errorCode: 'WSL_REBOOT_REQUIRED',
      containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test('applyHubStatusPayload preserves pushed runtimeEngine and containerDownloadUrl when already present during preservePushedReadiness', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'http://127.0.0.1:4190' },
  };

  let resolveFetch!: (res: Response) => void;
  let markFetchStarted!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    markFetchStarted = resolve;
  });
  globalThis.fetch = (() => {
    markFetchStarted();
    return new Promise<Response>((res) => {
      resolveFetch = res;
    });
  }) as typeof fetch;

  try {
    resetStoreBaseline();

    const inflightPoll = refreshHubStatus();
    await fetchStarted;

    applyHubReadinessPatch({
      bootstrap: {
        phase: 'need_container_cli',
        ready: false,
        percent: 0,
        needsReboot: false,
        error: 'WSL2 missing',
        errorCode: 'CONTAINER_CLI_MISSING',
        runtimeEngine: 'wsl2',
        containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
      },
    });

    resolveFetch(
      new Response(
        JSON.stringify({
          ok: true,
          vm: {
            vmRunning: false,
            waylandReady: false,
            lifecycleState: 'stopped',
          },
          bootstrap: {
            phase: 'starting_vm',
            ready: false,
            needsReboot: false,
            runtimeEngine: 'docker',
            containerDownloadUrl: 'https://www.docker.com/products/docker-desktop/',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await inflightPoll;

    assert.deepEqual(getHubStatusSnapshot().bootstrapIssue, {
      phase: 'need_container_cli',
      runtimeEngine: 'wsl2',
      needsReboot: false,
      error: 'WSL2 missing',
      errorCode: 'CONTAINER_CLI_MISSING',
      containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});
