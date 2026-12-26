import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_HI0_HUB_PORT } from '@hi0/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import { DisplayMux, FRAME_FEATURE } from '../src/display-mux.js';
import { HostEgressProxy } from '../src/egress-proxy.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import { HostMcpRegistry } from '../src/host-mcp.js';
import { createHubServer, type VmController } from '../src/server.js';
import {
  resolveStartupMappedPorts,
  startHubWithDeferredPorts,
  type StartupMappedPortDriver,
} from '../src/startup-orchestrator.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

function encodeFeatureFrame(id = 4): Buffer {
  const b = Buffer.alloc(9);
  b[0] = FRAME_FEATURE;
  b.writeUInt32LE(id, 1);
  b.writeUInt32LE(0, 5);
  return b;
}

async function getClosedLoopbackPort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test('WslVmDriver.probeLauncherPort fails closed loopback ports within 200ms and passes 200ms cap to TCP probe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-fast-probe-'));
  try {
    const closedPort = await getClosedLoopbackPort();
    const driver = new WslVmDriver({
      baseDataDir: dir,
      displayPort: closedPort + 1,
      launcherPort: closedPort,
      execWsl: async () => ({ stdout: '', stderr: '' }),
    });

    const t0 = performance.now();
    const result = await driver.inspectRunningMappedPorts();
    const elapsedMs = performance.now() - t0;

    assert.equal(result, null);
    assert.ok(
      elapsedMs < 1000,
      `closed loopback port probe should fail well under 1500ms HTTP timeout (took ${elapsedMs.toFixed(1)}ms)`,
    );

    // Verify TCP pre-check receives 200ms timeout and skips /health fetch when closed
    const recordedTimeouts: number[] = [];
    const driverWithTimeoutProbe = new WslVmDriver({
      baseDataDir: dir,
      displayPort: closedPort + 1,
      launcherPort: closedPort,
      execWsl: async () => ({ stdout: '', stderr: '' }),
      probeTcpPort: async (_port, timeoutMs) => {
        recordedTimeouts.push(timeoutMs);
        return false;
      },
    });
    const res2 = await driverWithTimeoutProbe.inspectRunningMappedPorts();
    assert.equal(res2, null);
    assert.deepEqual(recordedTimeouts, [200]);

    // Verify open loopback port succeeds end-to-end (TCP connect -> /health)
    let expectedToken = '';
    const healthSrv = createHttpServer((req, res) => {
      const tok = req.headers['x-hi0-launcher-token'];
      if (expectedToken && tok !== expectedToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => healthSrv.listen(0, '127.0.0.1', resolve));
    const addr = healthSrv.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      const liveDriver = new WslVmDriver({
        baseDataDir: dir,
        displayPort: 28080,
        launcherPort: addr.port,
        audioPort: 28082,
        execWsl: async () => ({ stdout: '', stderr: '' }),
      });
      expectedToken = liveDriver.getLauncherToken();
      const livePorts = await liveDriver.inspectRunningMappedPorts();
      assert.deepEqual(livePorts, {
        displayPort: 28080,
        launcherPort: addr.port,
        audioPort: 28082,
      });
    } finally {
      await new Promise<void>((resolve) => healthSrv.close(() => resolve()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DisplayMux.setUpstreamWsUrl switches upstream target cleanly without disconnecting active viewers', async () => {
  const upstreamA = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const upstreamB = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const muxServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });

  await Promise.all([
    new Promise<void>((r) => upstreamA.once('listening', r)),
    new Promise<void>((r) => upstreamB.once('listening', r)),
    new Promise<void>((r) => muxServer.once('listening', r)),
  ]);

  const portA = (upstreamA.address() as { port: number }).port;
  const portB = (upstreamB.address() as { port: number }).port;
  const muxPort = (muxServer.address() as { port: number }).port;

  let aConnections = 0;
  let bConnections = 0;
  upstreamA.on('connection', (ws) => {
    aConnections += 1;
    ws.send(encodeFeatureFrame(101), { binary: true });
  });
  upstreamB.on('connection', (ws) => {
    bConnections += 1;
    ws.send(encodeFeatureFrame(202), { binary: true });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${portA}/ws`,
    canForwardInput: () => true,
  });
  muxServer.on('connection', (ws) => {
    mux.attachViewer(ws, 'viewer-1');
  });

  const viewer = new WebSocket(`ws://127.0.0.1:${muxPort}/ws`);
  const receivedFeatureIds: number[] = [];
  let viewerClosed = false;
  viewer.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    if (buf.length >= 9 && buf[0] === FRAME_FEATURE) {
      receivedFeatureIds.push(buf.readUInt32LE(1));
    }
  });
  viewer.on('close', () => {
    viewerClosed = true;
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for upstreamA frame')), 2000);
      const check = () => {
        if (receivedFeatureIds.includes(101)) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });

    assert.equal(aConnections, 1);
    assert.equal(bConnections, 0);

    // No-op when called with identical URL
    mux.setUpstreamWsUrl(`ws://127.0.0.1:${portA}/ws`);
    assert.equal(aConnections, 1);

    // Switch to upstreamB while viewer is attached
    mux.setUpstreamWsUrl(`ws://127.0.0.1:${portB}/ws`);

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for upstreamB frame')), 2000);
      const check = () => {
        if (receivedFeatureIds.includes(202)) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });

    assert.equal(bConnections, 1);
    assert.equal(viewerClosed, false, 'active viewer must remain connected across setUpstreamWsUrl');
    assert.equal(viewer.readyState, WebSocket.OPEN);
  } finally {
    viewer.close();
    mux.close();
    await Promise.all([
      new Promise<void>((r) => muxServer.close(() => r())),
      new Promise<void>((r) => upstreamA.close(() => r())),
      new Promise<void>((r) => upstreamB.close(() => r())),
    ]);
  }
});

test('HostEgressProxy.start single-flight guard deduplicates concurrent start() and ensureContainerGatewayListener(127.0.0.1)', async () => {
  const proxy = new HostEgressProxy({
    host: '127.0.0.1',
    port: 0,
    getPolicy: () => ({ mode: 'allowlist', allowedDomains: [] }),
  });

  try {
    const [s1, s2, gw] = await Promise.all([
      proxy.start(),
      proxy.start(),
      proxy.ensureContainerGatewayListener('127.0.0.1'),
    ]);

    assert.equal(s1.port, s2.port);
    assert.equal(s1.url, s2.url);
    assert.equal(gw.port, s1.port);
    assert.equal(gw.url, s1.url);
    assert.equal(gw.hostGatewayIp, '127.0.0.1');
  } finally {
    await proxy.stop();
  }
});

test('createHubServer runs egress startup tasks concurrently and does not block on slow reapOrphanedHostBrowser, while HostBrowserManager awaits reap before launching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-concurrent-startup-'));
  let inFlight = 0;
  let maxInFlight = 0;

  const baseProxy = new HostEgressProxy({
    host: '127.0.0.1',
    port: 0,
    getPolicy: () => ({ mode: 'allowlist', allowedDomains: [] }),
  });
  const origStart = baseProxy.start.bind(baseProxy);
  const origStartBrowser = baseProxy.startBrowserListener.bind(baseProxy);

  baseProxy.start = async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 60));
    inFlight -= 1;
    return origStart();
  };
  baseProxy.startBrowserListener = async (port?: number) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 60));
    inFlight -= 1;
    return origStartBrowser(port);
  };

  let releaseReap!: () => void;
  let reapCompleted = false;
  const reapGate = new Promise<void>((resolve) => {
    releaseReap = resolve;
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
    egressProxy: baseProxy,
    reapOrphanedHostBrowserImpl: async () => {
      await reapGate;
      reapCompleted = true;
      return { foundPidFile: true, reapedPid: 99999, removedLocks: ['SingletonLock'] };
    },
  });

  try {
    assert.equal(
      reapCompleted,
      false,
      'createHubServer must return without waiting for slow background reapOrphanedHostBrowser',
    );
    assert.ok(
      maxInFlight >= 2,
      `egress startup tasks must run concurrently (observed maxInFlight=${maxInFlight})`,
    );

    // Verify HostBrowserManager awaits waitForProfileReady before invoking launchImpl
    const events: string[] = [];
    let releaseProfileReady!: () => void;
    const profileReadyPromise = new Promise<void>((resolve) => {
      releaseProfileReady = () => {
        events.push('reap-finished');
        resolve();
      };
    });

    const browserManager = new HostBrowserManager({
      profileDir: join(dir, 'profile'),
      downloadsDir: join(dir, 'downloads'),
      egressProxy: baseProxy,
      binary: { path: '/fake/chrome', name: 'Fake Chrome', kind: 'chrome', source: 'platform' },
      waitForProfileReady: () => profileReadyPromise,
      launchImpl: async () => {
        events.push('launch-called');
        throw new Error('stop-after-launch-assertion');
      },
    });

    const startPromise = browserManager.ensureStarted();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(events, [], 'launchImpl must not run before waitForProfileReady settles');

    releaseProfileReady();
    await assert.rejects(() => startPromise, /stop-after-launch-assertion/);
    assert.deepEqual(events, ['reap-finished', 'launch-called']);
  } finally {
    releaseReap();
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveStartupMappedPorts allocates fallback display, launcher, and audio ports concurrently without collisions', async () => {
  let inFlight = 0;
  let maxInFlight = 0;

  const stubVm: StartupMappedPortDriver = {
    displayPort: 18080,
    launcherPort: 18081,
    audioPort: 18082,
    async inspectRunningMappedPorts() {
      return null;
    },
    getCachedVmRunning() {
      return false;
    },
    setMappedPorts() {},
  };

  const resolved = await resolveStartupMappedPorts({
    vm: stubVm,
    hubPort: 1108,
    preferredDisplayPort: 18080,
    preferredLauncherPort: 18081,
    preferredAudioPort: 18082,
    findPort: async (preferred) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      return preferred;
    },
  });

  assert.equal(maxInFlight, 3, 'all 3 fallback port allocations must run concurrently');
  assert.equal(resolved.displayPort, 18080);
  assert.equal(resolved.launcherPort, 18081);
  assert.equal(resolved.audioPort, 18082);
  assert.equal(resolved.running, false);
  assert.equal(resolved.autoAssigned, false);
});

test('startHubWithDeferredPorts binds httpServer before inspectRunningMappedPorts finishes, updates vm/muxes before bootstrap.start(), and runs external sync after bootstrap.start()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-deferred-ports-'));
  const events: string[] = [];

  let releaseInspect!: (ports: { displayPort: number; launcherPort: number; audioPort: number } | null) => void;
  const inspectPromise = new Promise<{ displayPort: number; launcherPort: number; audioPort: number } | null>(
    (resolve) => {
      releaseInspect = resolve;
    },
  );

  const vm: StartupMappedPortDriver & VmController = {
    displayPort: 18080,
    launcherPort: 18081,
    audioPort: 18082,
    inspectRunningMappedPorts: () => inspectPromise,
    getCachedVmRunning: () => undefined,
    setMappedPorts(d, l, a) {
      this.displayPort = d;
      this.launcherPort = l;
      if (a !== undefined) this.audioPort = a;
      events.push(`vm.setMappedPorts:${d},${l},${a}`);
    },
    async status() {
      return {
        runtime: 'docker',
        vmName: 'test-vm',
        image: 'hi0-runtime:v1',
        vmRunning: false,
        waylandReady: false,
        firewallActive: false,
        blockedCidrs: [],
        workspaceDir: dir,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async reset() {
      return this.status();
    },
    async launchApp() {
      return { ok: true };
    },
    async execShell() {
      return { exitCode: 0, stdout: '', stderr: '', cwd: '/workspace', user: 'guiuser' };
    },
  };

  let boundUrl = '';
  let wrappedHub: Awaited<ReturnType<typeof createHubServer>> | null = null;
  let releaseHealthCheck!: () => void;
  const serverBound = new Promise<void>((resolve) => {
    releaseHealthCheck = resolve;
  });

  const orchestrationPromise = startHubWithDeferredPorts({
    cloudLocal: false,
    port: DEFAULT_HI0_HUB_PORT,
    preferredDisplayPort: 18080,
    preferredLauncherPort: 18081,
    preferredAudioPort: 18082,
    vm,
    shouldAutoBootstrap: true,
    disableMcpAutosync: false,
    bootstrap: {
      async start() {
        events.push(`bootstrap.start:display=${vm.displayPort},launcher=${vm.launcherPort},audio=${vm.audioPort}`);
        return { phase: 'ready', image: 'hi0-runtime:v1', ready: true };
      },
    },
    hubOptions: {
      port: 0,
      host: '127.0.0.1',
      baseDataDir: dir,
      hostHomeDir: join(dir, 'home'),
      workspaceDir: dir,
      hostBrowser: null,
      vm,
    },
    createHubServerImpl: async (opts) => {
      const hub = await createHubServer(opts);
      boundUrl = hub.url;
      wrappedHub = hub;
      const origSetDisplay = hub.setUpstreamDisplayWsUrl;
      const origSetAudio = hub.setUpstreamAudioWsUrl;
      const origSync = hub.syncExternalAgentAccess;
      hub.setUpstreamDisplayWsUrl = (nextUrl: string) => {
        events.push(`displayMux.setUpstreamWsUrl:${nextUrl}`);
        origSetDisplay(nextUrl);
      };
      hub.setUpstreamAudioWsUrl = (nextUrl: string) => {
        events.push(`audioMux.setUpstreamWsUrl:${nextUrl}`);
        origSetAudio(nextUrl);
      };
      hub.syncExternalAgentAccess = (enabledOverride?: boolean) => {
        events.push('hub.syncExternalAgentAccess');
        return origSync(enabledOverride);
      };
      releaseHealthCheck();
      return hub;
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    // 1. Wait for HTTP server to bind BEFORE inspectRunningMappedPorts resolves!
    await serverBound;
    const healthRes = await fetch(`${boundUrl}/api/health`);
    assert.equal(healthRes.status, 200, 'HTTP server must serve /api/health while port inspection is still pending');
    assert.equal(
      events.some((e) => e.startsWith('bootstrap.start')),
      false,
      'bootstrap.start() must not run before inspectRunningMappedPorts completes',
    );

    // 2. Now resolve inspectRunningMappedPorts with non-default live ports
    releaseInspect({ displayPort: 28080, launcherPort: 28081, audioPort: 28082 });

    const { externalSyncDone } = await orchestrationPromise;
    await externalSyncDone;

    // 3. Verify strict ordering: vm + displayMux + audioMux updated -> bootstrap.start() -> async syncExternalAgentAccess()
    const vmIdx = events.indexOf('vm.setMappedPorts:28080,28081,28082');
    const dispIdx = events.indexOf('displayMux.setUpstreamWsUrl:ws://127.0.0.1:28080/ws');
    const audioIdx = events.indexOf('audioMux.setUpstreamWsUrl:ws://127.0.0.1:28082/ws');
    const bootIdx = events.indexOf('bootstrap.start:display=28080,launcher=28081,audio=28082');
    const syncIdx = events.indexOf('hub.syncExternalAgentAccess');

    assert.ok(vmIdx >= 0, 'vm.setMappedPorts must be called');
    assert.ok(dispIdx >= 0, 'displayMux.setUpstreamWsUrl must be called');
    assert.ok(audioIdx >= 0, 'audioMux.setUpstreamWsUrl must be called');
    assert.ok(bootIdx > vmIdx && bootIdx > dispIdx && bootIdx > audioIdx, 'ports and muxes must update before bootstrap.start()');
    assert.ok(syncIdx > bootIdx, 'syncExternalAgentAccess must run asynchronously after bootstrap.start()');
  } finally {
    if (wrappedHub) {
      await (wrappedHub as Awaited<ReturnType<typeof createHubServer>>).close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cold startup validates persisted osUsers tokens immediately on listen and syncExternalAgentAccess scans HOST_MCP_CLIENT_IDS only once', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-single-scan-sync-'));
  const baseDataDir = join(tmp, 'data');
  const hostHomeDir = join(tmp, 'home');
  mkdirSync(baseDataDir, { recursive: true });
  mkdirSync(join(hostHomeDir, '.claude'), { recursive: true });

  // Pre-seed a persisted external MCP user token before Hub starts
  const persistedToken = 'hi0_u_persisted_startup_token_123456';
  writeFileSync(
    join(baseDataDir, 'users.json'),
    JSON.stringify({
      version: 1,
      users: [
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          role: 'agent',
          source: 'mcp-host',
          color: '#3b82f6',
          token: persistedToken,
          createdAt: Date.now(),
          lastSeenAt: null,
          actionCount: 0,
        },
      ],
    }),
    'utf8',
  );

  const listClientsSpy = t.mock.method(HostMcpRegistry.prototype, 'listClients');
  const listClientsAsyncSpy = t.mock.method(HostMcpRegistry.prototype, 'listClientsAsync');
  const provisionSpy = t.mock.method(HostMcpRegistry.prototype, 'provisionDetectedClients');

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    hostHomeDir,
    hostBrowser: null,
  });

  try {
    // 1. createHubServer() itself performs ZERO HOST_MCP_CLIENT_IDS scans on startup
    assert.equal(listClientsSpy.mock.callCount(), 0);
    assert.equal(listClientsAsyncSpy.mock.callCount(), 0);
    assert.equal(provisionSpy.mock.callCount(), 0);

    // 2. Persisted osUsers token authenticates /mcp IMMEDIATELY after listen (before syncExternalAgentAccess)
    const initRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${persistedToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-code' } },
      }),
    });
    assert.equal(initRes.status, 200, 'persisted osUsers token must validate immediately upon listen');

    // 3. syncExternalAgentAccess() scans HOST_MCP_CLIENT_IDS exactly ONCE (via provisionDetectedClients, zero listClients calls)
    const syncRes = hub.syncExternalAgentAccess();
    assert.equal(syncRes.enabled, true);
    assert.ok(syncRes.detectedClients.includes('claude-code'));
    assert.ok(syncRes.provisionedClients.includes('claude-code'));
    assert.equal(existsSync(join(hostHomeDir, '.claude.json')), true);
    const claudeCfg = JSON.parse(readFileSync(join(hostHomeDir, '.claude.json'), 'utf8')) as {
      mcpServers?: { hi0?: { headers?: { Authorization?: string } } };
    };
    assert.equal(claudeCfg.mcpServers?.hi0?.headers?.Authorization, `Bearer ${persistedToken}`);

    assert.equal(provisionSpy.mock.callCount(), 1, 'provisionDetectedClients must scan HOST_MCP_CLIENT_IDS once');
    assert.equal(listClientsSpy.mock.callCount(), 0, 'collectExternalAgentAccessSnapshot must reuse provisionDetectedClients scan without rescanning');
    assert.equal(listClientsAsyncSpy.mock.callCount(), 0, 'startup must not run a separate syncOsUsersWithHostMcpClients scan');
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('createHubServer wires non-null container egress endpoint to VM even when detectContainerHostGatewayIp returns null during concurrent startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-egress-fallback-'));
  let receivedEndpoint: { hostGatewayIp: string; port: number; url: string } | null = null;
  const fallbackRuntime = process.platform === 'darwin' ? 'wsl2' : 'apple-container';

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
    hostBrowser: null,
    vm: {
      runtime: fallbackRuntime,
      setEgressProxyEndpoint(ep) {
        receivedEndpoint = ep;
      },
      async status() {
        return {
          runtime: fallbackRuntime,
          vmName: 'test-vm',
          image: 'hi0-runtime:v1',
          vmRunning: false,
          waylandReady: false,
          firewallActive: false,
          blockedCidrs: [],
          workspaceDir: dir,
          apps: [],
        };
      },
      async ensureRunning() {
        return this.status();
      },
      async reset() {
        return this.status();
      },
      async launchApp() {
        return { ok: true };
      },
      async execShell() {
        return { exitCode: 0, stdout: '', stderr: '', cwd: '/workspace', user: 'guiuser' };
      },
    },
  });

  try {
    assert.ok(receivedEndpoint !== null, 'vm.setEgressProxyEndpoint must receive the bound egress endpoint');
    const ep = receivedEndpoint as { hostGatewayIp: string; port: number; url: string };
    assert.equal(ep.hostGatewayIp, '127.0.0.1');
    assert.ok(ep.port > 0);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
