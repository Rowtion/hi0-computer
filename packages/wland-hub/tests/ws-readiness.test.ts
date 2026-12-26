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
import { createHubServer, type VmController } from '../src/server.ts';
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

test('Hub /ws/control broadcasts runtime.readiness when stagedUpdateReady and stagedUpdateVersion change', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-staged-update-'));
  const bootstrapListeners = new Set<(snap: RuntimeBootstrapSnapshot) => void>();

  let currentBootstrapSnap: RuntimeBootstrapSnapshot = {
    phase: 'ready',
    ready: true,
    image: 'hi0-runtime:v1',
    hostPlatform: 'linux',
    hostArch: 'x64',
    runtimeEngine: 'docker',
    runtimeImageFormat: 'oci',
    guestArch: 'amd64',
    needsReboot: false,
    containerCliInstalled: true,
    imagePresent: true,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 100,
    speedBps: 0,
    etaSec: null,
    sourceUrl: null,
    containerDownloadUrl: 'https://example.invalid',
    error: null,
    errorCode: null,
    canRetry: false,
    backgroundUpdateStatus: 'idle',
    stagedUpdateReady: false,
    stagedUpdateVersion: null,
    stagedUpdateSha256: null,
    updatedAt: Date.now(),
  };

  const emitBootstrap = (patch: Partial<RuntimeBootstrapSnapshot>) => {
    currentBootstrapSnap = {
      ...currentBootstrapSnap,
      ...patch,
      updatedAt: Date.now(),
    };
    for (const listener of bootstrapListeners) {
      listener(currentBootstrapSnap);
    }
  };

  const mockBootstrap = {
    getSnapshot: () => currentBootstrapSnap,
    subscribe: (listener: (snap: RuntimeBootstrapSnapshot) => void) => {
      bootstrapListeners.add(listener);
      return () => {
        bootstrapListeners.delete(listener);
      };
    },
    start: async () => currentBootstrapSnap,
  } as unknown as RuntimeBootstrapManager;

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmpDir,
    baseDataDir: tmpDir,
    bootstrap: mockBootstrap,
  });

  try {
    const conn = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );

    try {
      const first = await conn.nextJson();
      assert.equal(first.type, 'session.state');

      const initialReadiness = await conn.nextJson();
      assert.equal(initialReadiness.type, 'runtime.readiness');
      assert.equal((initialReadiness.bootstrap as Record<string, unknown>).stagedUpdateReady, false);
      assert.equal((initialReadiness.bootstrap as Record<string, unknown>).stagedUpdateVersion, null);

      const stagedPromise = conn.nextJson(
        (m) =>
          m.type === 'runtime.readiness' &&
          (m.bootstrap as Record<string, unknown> | undefined)?.stagedUpdateReady === true,
      );
      emitBootstrap({
        backgroundUpdateStatus: 'staged',
        stagedUpdateReady: true,
        stagedUpdateVersion: '0.4.1',
      });
      const stagedEvent = await stagedPromise;
      assert.equal((stagedEvent.bootstrap as Record<string, unknown>).stagedUpdateReady, true);
      assert.equal((stagedEvent.bootstrap as Record<string, unknown>).stagedUpdateVersion, '0.4.1');

      // Deduplication: emitting identical staged state must not send a duplicate event
      const countBeforeDup = conn.messages.length;
      emitBootstrap({
        backgroundUpdateStatus: 'staged',
        stagedUpdateReady: true,
        stagedUpdateVersion: '0.4.1',
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(conn.messages.length, countBeforeDup);

      // Clearing staged update after restart broadcasts stagedUpdateReady: false
      const clearedPromise = conn.nextJson(
        (m) =>
          m.type === 'runtime.readiness' &&
          (m.bootstrap as Record<string, unknown> | undefined)?.stagedUpdateReady === false,
      );
      emitBootstrap({
        backgroundUpdateStatus: 'up_to_date',
        stagedUpdateReady: false,
        stagedUpdateVersion: null,
      });
      const clearedEvent = await clearedPromise;
      assert.equal((clearedEvent.bootstrap as Record<string, unknown>).stagedUpdateReady, false);
      assert.equal((clearedEvent.bootstrap as Record<string, unknown>).stagedUpdateVersion, null);
    } finally {
      conn.close();
    }
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
