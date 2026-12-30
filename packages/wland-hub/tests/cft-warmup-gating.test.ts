import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CFT_PINNED_VERSION,
  type CftInstallSnapshot,
  type CftInstallerLike,
} from '../src/cft-installer.js';
import type {
  RuntimeBootstrapManager,
  RuntimeBootstrapSnapshot,
} from '../src/runtime-bootstrap.js';
import { createHubServer } from '../src/server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function makeBootstrapSnapshot(
  overrides: Partial<RuntimeBootstrapSnapshot> = {},
): RuntimeBootstrapSnapshot {
  return {
    phase: 'idle',
    ready: false,
    vmPaused: false,
    image: 'hi0-runtime:test',
    progressPercent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    speedBps: 0,
    message: '',
    error: null,
    updatedAt: Date.now(),
    ...overrides,
  } as RuntimeBootstrapSnapshot;
}

function makeFakeBootstrap(initial: Partial<RuntimeBootstrapSnapshot> = {}) {
  let snapshot = makeBootstrapSnapshot(initial);
  const listeners = new Set<(snap: RuntimeBootstrapSnapshot) => void>();
  let startCalls = 0;

  const emit = (patch: Partial<RuntimeBootstrapSnapshot>) => {
    snapshot = { ...snapshot, ...patch, updatedAt: Date.now() };
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const bootstrap = {
    getSnapshot: () => snapshot,
    start: async () => {
      startCalls += 1;
      emit({ phase: 'downloading', ready: false });
      return snapshot;
    },
    subscribe: (listener: (snap: RuntimeBootstrapSnapshot) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as RuntimeBootstrapManager;

  return {
    bootstrap,
    emit,
    getStartCalls: () => startCalls,
  };
}

function makeCftSnapshot(overrides: Partial<CftInstallSnapshot> = {}): CftInstallSnapshot {
  return {
    phase: 'idle',
    version: CFT_PINNED_VERSION,
    cftPlatform: 'linux64',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    sourceUrl: null,
    binaryPath: null,
    error: null,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeFakeCftInstaller(
  impl?: () => Promise<CftInstallSnapshot>,
): { installer: CftInstallerLike; getEnsureCalls: () => number } {
  let ensureCalls = 0;
  const readySnap = makeCftSnapshot({
    phase: 'ready',
    percent: 100,
    binaryPath: '/tmp/fake-cft/chrome',
  });
  const installer: CftInstallerLike = {
    getSnapshot: () => (ensureCalls > 0 ? readySnap : makeCftSnapshot()),
    getInstalledBinaryPath: () => (ensureCalls > 0 ? readySnap.binaryPath : null),
    ensureInstalled: () => {
      ensureCalls += 1;
      return impl ? impl() : Promise.resolve(readySnap);
    },
  };
  return { installer, getEnsureCalls: () => ensureCalls };
}

test('POST /api/system/bootstrap/start defers CfT warmup until bootstrap reaches ready (unpaused) and runs once across pause/resume', async () => {
  const fakeBootstrap = makeFakeBootstrap({ phase: 'idle', ready: false, vmPaused: false });
  const fakeCft = makeFakeCftInstaller();

  const hub = await createHubServer({
    port: 0,
    bootstrap: fakeBootstrap.bootstrap,
    cftInstaller: fakeCft.installer,
    hostBrowser: null,
  });

  try {
    assert.equal(fakeCft.getEnsureCalls(), 0, 'CfT warmup must not start while bootstrap is idle');

    const res = await fetch(`${hub.url}/api/system/bootstrap/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.equal(fakeBootstrap.getStartCalls(), 1);
    assert.equal(
      fakeCft.getEnsureCalls(),
      0,
      'POST /api/system/bootstrap/start must not invoke cftInstaller.ensureInstalled() in parallel',
    );

    fakeBootstrap.emit({ phase: 'downloading', ready: false });
    assert.equal(fakeCft.getEnsureCalls(), 0, 'CfT warmup must not start during downloading phase');

    fakeBootstrap.emit({ phase: 'verifying', ready: false });
    assert.equal(fakeCft.getEnsureCalls(), 0, 'CfT warmup must not start during verifying phase');

    fakeBootstrap.emit({ phase: 'importing', ready: false });
    assert.equal(fakeCft.getEnsureCalls(), 0, 'CfT warmup must not start during importing phase');

    fakeBootstrap.emit({ phase: 'starting_vm', ready: false });
    assert.equal(fakeCft.getEnsureCalls(), 0, 'CfT warmup must not start during starting_vm phase');

    // Ready while VM is paused should still wait until VM is unpaused
    fakeBootstrap.emit({ phase: 'ready', ready: true, vmPaused: true });
    assert.equal(fakeCft.getEnsureCalls(), 0, 'CfT warmup must not start while VM is paused');

    // Unpaused ready transition triggers CfT warmup once
    fakeBootstrap.emit({ phase: 'ready', ready: true, vmPaused: false });
    assert.equal(fakeCft.getEnsureCalls(), 1, 'CfT warmup must trigger once bootstrap is ready and unpaused');

    // Subsequent pause and resume must not trigger duplicate CfT warmup
    fakeBootstrap.emit({ phase: 'ready', ready: true, vmPaused: true });
    fakeBootstrap.emit({ phase: 'ready', ready: true, vmPaused: false });
    assert.equal(
      fakeCft.getEnsureCalls(),
      1,
      'CfT warmup must not start duplicate downloads across VM pause/resume cycles',
    );
  } finally {
    await hub.close();
  }
});

test('createHubServer triggers CfT warmup immediately without blocking when bootstrap is already ready or absent', async () => {
  // Case 1: bootstrap already ready & unpaused
  let resolveDeferred1!: (snap: CftInstallSnapshot) => void;
  const deferred1 = new Promise<CftInstallSnapshot>((resolve) => {
    resolveDeferred1 = resolve;
  });
  const readyBootstrap = makeFakeBootstrap({ phase: 'ready', ready: true, vmPaused: false });
  const cft1 = makeFakeCftInstaller(() => deferred1);

  const hub1 = await createHubServer({
    port: 0,
    bootstrap: readyBootstrap.bootstrap,
    cftInstaller: cft1.installer,
    hostBrowser: null,
  });
  try {
    assert.equal(cft1.getEnsureCalls(), 1, 'CfT warmup must trigger immediately when bootstrap is already ready');
    readyBootstrap.emit({ phase: 'ready', ready: true, vmPaused: true });
    readyBootstrap.emit({ phase: 'ready', ready: true, vmPaused: false });
    assert.equal(cft1.getEnsureCalls(), 1, 'CfT warmup must not re-trigger after pause/resume');
  } finally {
    resolveDeferred1(makeCftSnapshot({ phase: 'ready', percent: 100 }));
    await hub1.close();
  }

  // Case 2: no bootstrap manager configured
  let resolveDeferred2!: (snap: CftInstallSnapshot) => void;
  const deferred2 = new Promise<CftInstallSnapshot>((resolve) => {
    resolveDeferred2 = resolve;
  });
  const cft2 = makeFakeCftInstaller(() => deferred2);

  const hub2 = await createHubServer({
    port: 0,
    cftInstaller: cft2.installer,
    hostBrowser: null,
  });
  try {
    assert.equal(cft2.getEnsureCalls(), 1, 'CfT warmup must trigger immediately when no bootstrap manager is configured');
  } finally {
    resolveDeferred2(makeCftSnapshot({ phase: 'ready', percent: 100 }));
    await hub2.close();
  }
});

test('CfT warmup respects HI0_CFT_AUTO_INSTALL=0, HI0_HOST_BROWSER_BIN, and HI0_HOST_BROWSER_PREFER_SYSTEM=1 opt-out flags', async () => {
  const cases: Array<{ name: string; envPatch: Record<string, string> }> = [
    { name: 'HI0_CFT_AUTO_INSTALL=0', envPatch: { HI0_CFT_AUTO_INSTALL: '0' } },
    { name: 'HI0_HOST_BROWSER_BIN', envPatch: { HI0_HOST_BROWSER_BIN: '/usr/bin/google-chrome' } },
    { name: 'HI0_HOST_BROWSER_PREFER_SYSTEM=1', envPatch: { HI0_HOST_BROWSER_PREFER_SYSTEM: '1' } },
  ];

  for (const tc of cases) {
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(tc.envPatch)) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }

    const fakeBootstrap = makeFakeBootstrap({ phase: 'idle', ready: false, vmPaused: false });
    const fakeCft = makeFakeCftInstaller();
    let hub: Awaited<ReturnType<typeof createHubServer>> | null = null;
    try {
      hub = await createHubServer({
        port: 0,
        bootstrap: fakeBootstrap.bootstrap,
        cftInstaller: fakeCft.installer,
        hostBrowser: null,
      });
      fakeBootstrap.emit({ phase: 'ready', ready: true, vmPaused: false });
      assert.equal(
        fakeCft.getEnsureCalls(),
        0,
        `CfT warmup must be skipped when ${tc.name} is set`,
      );
    } finally {
      await hub?.close();
      for (const [key, prev] of saved.entries()) {
        if (prev === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = prev;
        }
      }
    }
  }
});

test('CfT warmup rejection logs a warning and does not crash or block hub server', async () => {
  const fakeBootstrap = makeFakeBootstrap({ phase: 'idle', ready: false, vmPaused: false });
  const fakeCft = makeFakeCftInstaller(() => Promise.reject(new Error('simulated offline failure')));
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  let hub: Awaited<ReturnType<typeof createHubServer>> | null = null;
  try {
    hub = await createHubServer({
      port: 0,
      bootstrap: fakeBootstrap.bootstrap,
      cftInstaller: fakeCft.installer,
      hostBrowser: null,
    });
    fakeBootstrap.emit({ phase: 'ready', ready: true, vmPaused: false });
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(fakeCft.getEnsureCalls(), 1);
    assert.ok(
      warnings.some(
        (line) =>
          line.includes('[hi0-hub] Chrome for Testing warmup warning:') &&
          line.includes('simulated offline failure'),
      ),
      `Expected warmup warning to be logged, got: ${JSON.stringify(warnings)}`,
    );

    const statusRes = await fetch(`${hub.url}/api/status`);
    assert.equal(statusRes.status, 200);
  } finally {
    console.warn = origWarn;
    await hub?.close();
  }
});

test('CLI auto-bootstrap does not invoke cftInstaller.ensureInstalled() before bootstrap completes', () => {
  const cliSource = readFileSync(join(__dirname, '..', 'src', 'cli.ts'), 'utf8');
  assert.doesNotMatch(
    cliSource,
    /cftInstaller\?\.\s*ensureInstalled\s*\(/,
    'cli.ts must not eagerly call cftInstaller.ensureInstalled() before bootstrap reaches ready',
  );
});
