import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { DockerVmDriver } from '../src/docker-vm-driver.ts';
import {
  RuntimeBootstrapManager,
  type RuntimeBootstrapDriver,
  type RuntimeBootstrapSnapshot,
} from '../src/runtime-bootstrap.ts';
import {
  createHubServer,
  extractBootstrapReadiness,
  sameBootstrapReadiness,
  type VmController,
} from '../src/server.ts';
import { type VmStatus } from '../src/vm-driver.ts';

function connectWs(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  nextJson: (
    predicate?: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const allMessages: Array<Record<string, unknown>> = [];
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate?: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
    }> = [];

    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        allMessages.push(parsed);
        const idx = waiters.findIndex((w) => !w.predicate || w.predicate(parsed));
        if (idx >= 0) {
          const [waiter] = waiters.splice(idx, 1);
          waiter!.resolve(parsed);
        } else {
          queue.push(parsed);
        }
      } catch {
        // Ignore non-JSON frames
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        messages: allMessages,
        nextJson: (predicate, timeoutMs = 3_000) => {
          const queuedIdx = queue.findIndex((m) => !predicate || predicate(m));
          if (queuedIdx >= 0) {
            return Promise.resolve(queue.splice(queuedIdx, 1)[0]!);
          }
          return new Promise<Record<string, unknown>>((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error('Timed out waiting for WebSocket JSON message'));
            }, timeoutMs);
            waiters.push({
              predicate,
              resolve: (msg) => {
                clearTimeout(timer);
                res(msg);
              },
            });
          });
        },
        close: () => {
          try {
            ws.close();
          } catch {
            // Ignore
          }
        },
      });
    });

    ws.once('error', reject);
  });
}

function makeVmStatus(overrides: Partial<VmStatus> = {}): VmStatus {
  return {
    runtime: 'docker',
    vmName: 'hi0-computer',
    image: 'hi0-runtime:v1',
    guestArch: 'amd64',
    vmRunning: false,
    waylandReady: false,
    lifecycleState: 'stopped',
    firewallActive: false,
    blockedCidrs: [],
    workspaceDir: '/tmp/workspace',
    apps: [],
    ...overrides,
  };
}

class TestGuestVmDriver extends DockerVmDriver {
  protected override async fetchGuestHealth(): Promise<{
    waylandReady: boolean;
    firewallActive: boolean;
    blockedCidrs: string[];
    apps: [];
  } | null> {
    return {
      waylandReady: true,
      firewallActive: true,
      blockedCidrs: [],
      apps: [],
    };
  }

  emitStatusForTest(status: VmStatus): VmStatus {
    return this.recordCachedStatus(status);
  }
}

test('RuntimeBootstrapManager.subscribe supports multiple listeners, error isolation, and unsubscribe', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-bootstrap-sub-'));
  try {
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'docker',
      guestArch: 'amd64',
      checkContainerCli: async () => true,
      ensureSystemStarted: async () => {},
      hasImage: async () => true,
      loadImageArchive: async () => {},
      ensureRunning: async () => makeVmStatus({ vmRunning: true, waylandReady: true, lifecycleState: 'running' }),
    };

    const onChangePhases: string[] = [];
    const manager = new RuntimeBootstrapManager({
      driver,
      cacheDir: tmpDir,
      onChange: (snap) => onChangePhases.push(snap.phase),
    });

    const listener1Phases: string[] = [];
    const listener2Phases: string[] = [];

    const unsub1 = manager.subscribe((snap) => {
      listener1Phases.push(snap.phase);
      throw new Error('listener boom');
    });
    const unsub2 = manager.subscribe((snap) => {
      listener2Phases.push(snap.phase);
    });

    manager.resetToIdle({ imagePresent: true, containerCliInstalled: true });
    assert.deepEqual(onChangePhases, ['idle']);
    assert.deepEqual(listener1Phases, ['idle']);
    assert.deepEqual(listener2Phases, ['idle']);

    unsub1();
    manager.reconcileVmStatus({ vmRunning: true, waylandReady: true, lifecycleState: 'running' });
    manager.setVmReconfiguring(true);
    manager.resetToIdle({ imagePresent: false, containerCliInstalled: true });
    assert.deepEqual(listener1Phases, ['idle']);
    assert.deepEqual(listener2Phases, ['idle', 'idle']);

    unsub2();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver.onStatusChange notifies multiple listeners on ensureRunning transition and updates peekCachedStatus', async () => {
  const driver = new TestGuestVmDriver({ localMode: true });
  assert.equal(driver.peekCachedStatus(), null);

  const seen1: boolean[] = [];
  const seen2: boolean[] = [];

  const unsub1 = driver.onStatusChange((status) => {
    seen1.push(status.waylandReady);
    throw new Error('boom');
  });
  const unsub2 = driver.onStatusChange((status) => {
    seen2.push(status.waylandReady);
  });

  driver.emitStatusForTest(makeVmStatus({ vmRunning: true, waylandReady: false, lifecycleState: 'running' }));
  assert.equal(driver.peekCachedStatus()?.waylandReady, false);

  const readyStatus = await driver.ensureRunning();
  assert.equal(readyStatus.waylandReady, true);
  assert.equal(driver.peekCachedStatus()?.waylandReady, true);
  assert.deepEqual(seen1, [false, true]);
  assert.deepEqual(seen2, [false, true]);

  unsub1();
  driver.emitStatusForTest(makeVmStatus({ vmRunning: false, waylandReady: false, lifecycleState: 'paused' }));
  assert.deepEqual(seen1, [false, true]);
  assert.deepEqual(seen2, [false, true, false]);
  unsub2();
});

test('Hub /ws/control sends initial runtime.readiness snapshot, broadcasts deduplicated transitions, and cleans up on close', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-readiness-'));
  const vmListeners = new Set<(status: VmStatus) => void>();
  let currentVmStatus = makeVmStatus({ vmRunning: true, waylandReady: false, lifecycleState: 'running' });

  const emitVm = (next: VmStatus) => {
    currentVmStatus = next;
    for (const listener of vmListeners) {
      listener(next);
    }
  };

  const vm: VmController = {
    status: async () => currentVmStatus,
    peekCachedStatus: () => currentVmStatus,
    onStatusChange: (listener) => {
      vmListeners.add(listener);
      return () => {
        vmListeners.delete(listener);
      };
    },
    ensureRunning: async () => {
      const next = makeVmStatus({ vmRunning: true, waylandReady: true, lifecycleState: 'running' });
      emitVm(next);
      return next;
    },
    launchApp: async () => ({ ok: true, launched: 'test', apps: [] }),
    reset: async () => currentVmStatus,
  };

  const bootstrapDriver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    runtime: 'docker',
    guestArch: 'amd64',
    checkContainerCli: async () => true,
    ensureSystemStarted: async () => {},
    hasImage: async () => true,
    loadImageArchive: async () => {},
    ensureRunning: async () => vm.ensureRunning(),
  };

  const bootstrap = new RuntimeBootstrapManager({
    driver: bootstrapDriver,
    cacheDir: join(tmpDir, 'cache'),
  });

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmpDir,
    baseDataDir: tmpDir,
    vm,
    bootstrap,
  });

  try {
    assert.equal(vmListeners.size, 1);

    const conn = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );

    try {
      // Initial connection sends session.state followed immediately by runtime.readiness
      const first = await conn.nextJson();
      assert.equal(first.type, 'session.state');

      const second = await conn.nextJson();
      assert.equal(second.type, 'runtime.readiness');
      assert.deepEqual(second.vm, {
        vmRunning: true,
        waylandReady: false,
        lifecycleState: 'running',
      });
      assert.equal((second.bootstrap as Record<string, unknown>).phase, 'idle');
      assert.equal((second.bootstrap as Record<string, unknown>).ready, false);
      assert.equal((second.bootstrap as Record<string, unknown>).runtimeEngine, 'docker');
      assert.equal(
        typeof (second.bootstrap as Record<string, unknown>).containerDownloadUrl,
        'string',
      );
      assert.ok(
        ((second.bootstrap as Record<string, unknown>).containerDownloadUrl as string).length > 0,
      );

      // Deduplication: emitting identical VM status should NOT broadcast another frame
      const countBeforeDup = conn.messages.length;
      emitVm(makeVmStatus({ vmRunning: true, waylandReady: false, lifecycleState: 'running' }));
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(conn.messages.length, countBeforeDup);

      // Transition waylandReady false -> true via ensureRunning() broadcasts immediately
      const t0 = Date.now();
      const readyEventPromise = conn.nextJson(
        (m) =>
          m.type === 'runtime.readiness' &&
          (m.vm as Record<string, unknown> | undefined)?.waylandReady === true,
      );
      await vm.ensureRunning();
      const readyEvent = await readyEventPromise;
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 200, `Expected immediate readiness push, got ${elapsedMs}ms`);
      assert.deepEqual(readyEvent.vm, {
        vmRunning: true,
        waylandReady: true,
        lifecycleState: 'running',
      });

      // Bootstrap transition broadcasts updated bootstrap readiness
      const bootEventPromise = conn.nextJson(
        (m) =>
          m.type === 'runtime.readiness' &&
          (m.bootstrap as Record<string, unknown> | undefined)?.ready === true,
      );
      await bootstrap.start();
      const bootEvent = await bootEventPromise;
      assert.equal((bootEvent.bootstrap as Record<string, unknown>).phase, 'ready');
      assert.equal((bootEvent.bootstrap as Record<string, unknown>).ready, true);
      assert.equal((bootEvent.bootstrap as Record<string, unknown>).percent, 100);
    } finally {
      conn.close();
    }

    // Reconnecting client receives the latest readiness snapshot immediately after session.state
    const reconnectConn = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );
    try {
      const first = await reconnectConn.nextJson();
      assert.equal(first.type, 'session.state');
      const second = await reconnectConn.nextJson();
      assert.equal(second.type, 'runtime.readiness');
      assert.deepEqual(second.vm, {
        vmRunning: true,
        waylandReady: true,
        lifecycleState: 'running',
      });
      assert.equal((second.bootstrap as Record<string, unknown>).ready, true);
    } finally {
      reconnectConn.close();
    }
  } finally {
    await hub.close();
    assert.equal(vmListeners.size, 0, 'Hub close should unsubscribe VM status listener');
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractBootstrapReadiness preserves runtimeEngine and containerDownloadUrl from RuntimeBootstrapSnapshot', () => {
  const snap: RuntimeBootstrapSnapshot = {
    phase: 'need_container_cli',
    image: 'hi0-runtime:v1',
    ready: false,
    hostPlatform: 'win32',
    hostArch: 'x64',
    runtimeEngine: 'wsl2',
    runtimeImageFormat: 'wsl-rootfs',
    guestArch: 'amd64',
    needsReboot: true,
    containerCliInstalled: false,
    imagePresent: false,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    etaSec: null,
    sourceUrl: null,
    containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
    error: 'WSL2 needs a reboot',
    errorCode: 'CONTAINER_CLI_MISSING',
    canRetry: true,
    updatedAt: Date.now(),
  };

  assert.deepEqual(extractBootstrapReadiness(snap), {
    phase: 'need_container_cli',
    ready: false,
    percent: 0,
    needsReboot: true,
    error: 'WSL2 needs a reboot',
    errorCode: 'CONTAINER_CLI_MISSING',
    runtimeEngine: 'wsl2',
    containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
  });
});

test('sameBootstrapReadiness detects changes in runtimeEngine and containerDownloadUrl', () => {
  const base = {
    phase: 'need_container_cli',
    ready: false,
    percent: 0,
    needsReboot: false,
    error: null,
    errorCode: null,
    runtimeEngine: 'wsl2' as const,
    containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
  };

  assert.equal(sameBootstrapReadiness(base, { ...base }), true);
  assert.equal(sameBootstrapReadiness(base, { ...base, runtimeEngine: 'docker' }), false);
  assert.equal(sameBootstrapReadiness(base, { ...base, runtimeEngine: undefined }), false);
  assert.equal(
    sameBootstrapReadiness(base, {
      ...base,
      containerDownloadUrl: 'https://www.docker.com/products/docker-desktop/',
    }),
    false,
  );
  assert.equal(
    sameBootstrapReadiness(base, { ...base, containerDownloadUrl: undefined }),
    false,
  );
});

test('Hub /ws/control emits runtimeEngine and containerDownloadUrl on wsl2 need_container_cli push', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-readiness-wsl2-'));
  const bootstrapDriver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    runtime: 'wsl2',
    guestArch: 'amd64',
    checkContainerCli: async () => false,
    ensureSystemStarted: async () => {},
    hasImage: async () => false,
    loadImageArchive: async () => {},
    ensureRunning: async () => makeVmStatus({ runtime: 'wsl2' }),
  };

  const bootstrap = new RuntimeBootstrapManager({
    driver: bootstrapDriver,
    cacheDir: join(tmpDir, 'cache'),
  });

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmpDir,
    baseDataDir: tmpDir,
    bootstrap,
  });

  try {
    const conn = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );

    try {
      await conn.nextJson((m) => m.type === 'session.state');
      const initialReadiness = await conn.nextJson((m) => m.type === 'runtime.readiness');
      assert.equal((initialReadiness.bootstrap as Record<string, unknown>).runtimeEngine, 'wsl2');

      const missingCliPromise = conn.nextJson(
        (m) =>
          m.type === 'runtime.readiness' &&
          (m.bootstrap as Record<string, unknown> | undefined)?.phase === 'need_container_cli',
      );
      await bootstrap.start();
      const missingCliEvent = await missingCliPromise;
      const boot = missingCliEvent.bootstrap as Record<string, unknown>;
      assert.equal(boot.phase, 'need_container_cli');
      assert.equal(boot.runtimeEngine, 'wsl2');
      assert.equal(
        boot.containerDownloadUrl,
        bootstrap.getSnapshot().containerDownloadUrl,
      );
    } finally {
      conn.close();
    }
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
