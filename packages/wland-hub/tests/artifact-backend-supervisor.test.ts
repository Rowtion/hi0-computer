import assert from 'node:assert/strict';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import * as net from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { ArtifactBackendSupervisor } from '../src/artifacts/artifact-backend-supervisor.js';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function getAllocatedPorts(supervisor: ArtifactBackendSupervisor): Set<number> {
  return (supervisor as unknown as { allocatedPorts: Set<number> }).allocatedPorts;
}

async function connectLocal(port: number): Promise<{ socket: net.Socket; initialData: Buffer }> {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  return { socket, initialData: Buffer.alloc(0) };
}

test('proxyRequest returns HTTP 504 within configured timeout when backend never sends headers', async () => {
  const sockets: net.Socket[] = [];
  const hungBackend = createHttpServer((_req, _res) => {
    // Intentionally accept connection and never write headers or body.
  });
  await new Promise<void>((r) => hungBackend.listen(0, '127.0.0.1', () => r()));
  const backendPort = (hungBackend.address() as net.AddressInfo).port;

  const supervisor = new ArtifactBackendSupervisor({
    requestTimeoutMs: 120,
    responseTimeoutMs: 120,
    isContainerOnline: () => true,
    execInContainer: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    openGuestTunnel: async () => {
      const tunnel = await connectLocal(backendPort);
      sockets.push(tunnel.socket);
      return tunnel;
    },
  });

  const proxyServer = createHttpServer((req, res) => {
    void supervisor.proxyRequest(
      req,
      res,
      'hung-art',
      1,
      { entry: 'server.py', runtime: 'python' },
      req.url ?? '/',
    );
  });
  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  try {
    const start = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/slow`);
    const elapsed = Date.now() - start;
    assert.equal(res.status, 504);
    const body = (await res.json()) as { ok: boolean; code: string; error: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'gateway_timeout');
    assert.ok(elapsed < 1_500, `Expected fast 504 timeout, got ${elapsed}ms`);

    // Tunnel socket used for the hung request must be destroyed.
    const requestSocket = sockets[sockets.length - 1];
    assert.ok(requestSocket);
    assert.equal(requestSocket.destroyed, true);
  } finally {
    await supervisor.stopAll();
    proxyServer.close();
    hungBackend.close();
  }
});

test('proxyRequest destroys upstream tunnel and settles cleanly when backend stalls mid-response body', async () => {
  const sockets: net.Socket[] = [];
  const stalledBodyBackend = createHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '100' });
    res.write('partial');
    // Intentionally never end the response.
  });
  await new Promise<void>((r) => stalledBodyBackend.listen(0, '127.0.0.1', () => r()));
  const backendPort = (stalledBodyBackend.address() as net.AddressInfo).port;

  const supervisor = new ArtifactBackendSupervisor({
    requestTimeoutMs: 1_000,
    responseTimeoutMs: 120,
    isContainerOnline: () => true,
    execInContainer: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    openGuestTunnel: async () => {
      const tunnel = await connectLocal(backendPort);
      sockets.push(tunnel.socket);
      return tunnel;
    },
  });

  let pendingProxy: Promise<void> = Promise.resolve();
  const proxyServer = createHttpServer((req, res) => {
    pendingProxy = supervisor.proxyRequest(
      req,
      res,
      'stall-body-art',
      1,
      { entry: 'server.py', runtime: 'python' },
      req.url ?? '/',
    );
  });
  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  try {
    const start = Date.now();
    await assert.rejects(async () => {
      const res = await fetch(`http://127.0.0.1:${proxyPort}/stream`);
      await res.text();
    });
    await pendingProxy;
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1_500, `Expected fast response timeout, got ${elapsed}ms`);

    const requestSocket = sockets[sockets.length - 1];
    assert.ok(requestSocket);
    assert.equal(requestSocket.destroyed, true);
  } finally {
    await supervisor.stopAll();
    proxyServer.close();
    stalledBodyBackend.close();
  }
});

test('proxyRequest settles cleanly and evicts backend when backend drops connection or aborts mid-response', async () => {
  let mode: 'drop-before-headers' | 'abort-mid-body' = 'drop-before-headers';
  const rawServer = net.createServer((socket) => {
    socket.once('data', () => {
      if (mode === 'drop-before-headers') {
        socket.destroy();
      } else {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\nhello');
        setTimeout(() => socket.destroy(), 20);
      }
    });
  });
  await new Promise<void>((r) => rawServer.listen(0, '127.0.0.1', () => r()));
  const rawPort = (rawServer.address() as net.AddressInfo).port;

  const commands: string[] = [];
  const supervisor = new ArtifactBackendSupervisor({
    requestTimeoutMs: 1_000,
    responseTimeoutMs: 1_000,
    isContainerOnline: () => true,
    execInContainer: async (cmd) => {
      commands.push(cmd);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    openGuestTunnel: async () => connectLocal(rawPort),
  });

  let pendingProxy: Promise<void> = Promise.resolve();
  const proxyServer = createHttpServer((req, res) => {
    pendingProxy = supervisor.proxyRequest(
      req,
      res,
      'crash-art',
      1,
      { entry: 'server.py', runtime: 'python' },
      req.url ?? '/',
    );
  });
  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  try {
    // 1. Backend drops connection before sending headers
    mode = 'drop-before-headers';
    const res1 = await fetch(`http://127.0.0.1:${proxyPort}/crash1`);
    assert.equal(res1.status, 502);
    await pendingProxy;
    assert.equal(supervisor.getStatus('crash-art').running, false);
    assert.equal(getAllocatedPorts(supervisor).size, 0);

    // 2. Backend sends headers + partial body then aborts mid-response
    mode = 'abort-mid-body';
    await assert.rejects(async () => {
      const res2 = await fetch(`http://127.0.0.1:${proxyPort}/crash2`);
      await res2.text();
    });
    await pendingProxy;
    assert.equal(supervisor.getStatus('crash-art').running, false);
    assert.equal(getAllocatedPorts(supervisor).size, 0);
    assert.ok(commands.some((c) => c.includes('kill -TERM')));
  } finally {
    await supervisor.stopAll();
    proxyServer.close();
    rawServer.close();
  }
});

test('proxyRequest settles cleanly when incoming req emits an error', async () => {
  const backendServer = createHttpServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => backendServer.listen(0, '127.0.0.1', () => r()));
  const backendPort = (backendServer.address() as net.AddressInfo).port;

  const supervisor = new ArtifactBackendSupervisor({
    requestTimeoutMs: 1_000,
    responseTimeoutMs: 1_000,
    isContainerOnline: () => true,
    execInContainer: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    openGuestTunnel: async () => connectLocal(backendPort),
  });

  try {
    const fakeReq = new PassThrough() as unknown as IncomingMessage;
    fakeReq.method = 'POST';
    fakeReq.headers = { 'content-type': 'application/json' };
    const fakeRes = new PassThrough() as unknown as ServerResponse;
    (fakeRes as unknown as { headersSent: boolean }).headersSent = false;
    (fakeRes as unknown as { writeHead: () => ServerResponse }).writeHead = () => fakeRes;

    const proxyPromise = supervisor.proxyRequest(
      fakeReq,
      fakeRes,
      'req-err-art',
      1,
      { entry: 'server.py', runtime: 'python' },
      '/upload',
    );

    // Emit client request error after startup/tunneling begins
    setTimeout(() => {
      fakeReq.emit('error', new Error('client stream aborted'));
    }, 30);

    await proxyPromise;
    // Healthy backend should NOT be evicted due to a client-side req error.
    assert.equal(supervisor.getStatus('req-err-art').running, true);
  } finally {
    await supervisor.stopAll();
    backendServer.close();
  }
});

test('throwing from execInContainer during ensureStarted releases port for reuse', async () => {
  const backendServer = createHttpServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((r) => backendServer.listen(0, '127.0.0.1', () => r()));
  const backendPort = (backendServer.address() as net.AddressInfo).port;

  let shouldFailLaunch = true;
  const supervisor = new ArtifactBackendSupervisor({
    isContainerOnline: () => true,
    execInContainer: async (cmd) => {
      if (cmd.includes('setsid') && shouldFailLaunch) {
        throw new Error('VM exec exploded');
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    openGuestTunnel: async () => connectLocal(backendPort),
  });

  try {
    await assert.rejects(
      () => supervisor.ensureStarted('leak-art', 1, { entry: 'server.py', runtime: 'python' }),
      /VM exec exploded/,
    );
    assert.equal(supervisor.getStatus('leak-art').running, false);
    assert.equal(getAllocatedPorts(supervisor).size, 0);

    shouldFailLaunch = false;
    const started = await supervisor.ensureStarted('leak-art', 1, {
      entry: 'server.py',
      runtime: 'python',
    });
    assert.equal(started.port, 19100);
    assert.equal(getAllocatedPorts(supervisor).size, 1);
  } finally {
    await supervisor.stopAll();
    backendServer.close();
  }
});

test('stopArtifact and stopAll cancel in-flight ensureStarted and release port only after killPidFile completes', async () => {
  const backendServer = createHttpServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((r) => backendServer.listen(0, '127.0.0.1', () => r()));
  const backendPort = (backendServer.address() as net.AddressInfo).port;

  // Subcase 1: stopArtifact while launch execInContainer is in flight
  const launchStarted = createDeferred<void>();
  const releaseLaunch = createDeferred<void>();
  const teardownKillStarted = createDeferred<void>();
  const releaseTeardownKill = createDeferred<void>();
  let launchCount = 0;
  let teardownKillCount = 0;

  const supervisor1 = new ArtifactBackendSupervisor({
    isContainerOnline: () => true,
    execInContainer: async (cmd) => {
      if (cmd.includes('setsid')) {
        launchCount += 1;
        launchStarted.resolve();
        await releaseLaunch.promise;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (launchCount > 0 && cmd.includes('kill -TERM')) {
        teardownKillCount += 1;
        teardownKillStarted.resolve();
        await releaseTeardownKill.promise;
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    openGuestTunnel: async () => connectLocal(backendPort),
  });

  try {
    const startPromise = supervisor1.ensureStarted('race-stop', 1, {
      entry: 'server.py',
      runtime: 'python',
    });
    await launchStarted.promise;
    assert.equal(getAllocatedPorts(supervisor1).size, 1);

    const stopPromise = supervisor1.stopArtifact('race-stop');
    releaseLaunch.resolve();

    // Wait until killPidFile is actively running during cancellation teardown
    await teardownKillStarted.promise;
    // Port MUST still be allocated until killPidFile finishes
    assert.equal(getAllocatedPorts(supervisor1).size, 1);

    releaseTeardownKill.resolve();
    await stopPromise;
    await assert.rejects(() => startPromise, /stopped during startup|cancelled/i);

    assert.equal(teardownKillCount, 1);
    assert.equal(supervisor1.getStatus('race-stop').running, false);
    assert.equal(getAllocatedPorts(supervisor1).size, 0);
  } finally {
    await supervisor1.stopAll();
  }

  // Subcase 2: stopAll while waitUntilListening is polling
  const waitStarted = createDeferred<void>();
  let killAfterLaunch = 0;
  let launched2 = false;
  const supervisor2 = new ArtifactBackendSupervisor({
    startupWaitMs: 5_000,
    isContainerOnline: () => true,
    execInContainer: async (cmd) => {
      if (cmd.includes('setsid')) {
        launched2 = true;
      } else if (launched2 && cmd.includes('kill -TERM')) {
        killAfterLaunch += 1;
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    openGuestTunnel: async () => {
      waitStarted.resolve();
      throw new Error('ECONNREFUSED');
    },
  });

  try {
    const start2 = supervisor2.ensureStarted('race-stopall', 1, {
      entry: 'server.py',
      runtime: 'python',
    });
    await waitStarted.promise;

    await supervisor2.stopAll();
    await assert.rejects(() => start2, /stopped during startup|cancelled/i);
    assert.equal(killAfterLaunch, 1);
    assert.equal(supervisor2.getStatus('race-stopall').running, false);
    assert.equal(getAllocatedPorts(supervisor2).size, 0);
  } finally {
    await supervisor2.stopAll();
    backendServer.close();
  }
});

test('stopArtifact propagates killPidFile errors after freeing port and stopAll skips exec when VM is offline', async () => {
  const backendServer = createHttpServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((r) => backendServer.listen(0, '127.0.0.1', () => r()));
  const backendPort = (backendServer.address() as net.AddressInfo).port;

  let vmOnline = true;
  let failKill = false;
  let execCalls = 0;
  const supervisor = new ArtifactBackendSupervisor({
    isContainerOnline: () => vmOnline,
    execInContainer: async (cmd) => {
      execCalls += 1;
      if (failKill && cmd.includes('kill -TERM')) {
        throw new Error('kill exec failed');
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    openGuestTunnel: async () => connectLocal(backendPort),
  });

  try {
    await supervisor.ensureStarted('err-kill', 1, { entry: 'server.py', runtime: 'python' });
    failKill = true;
    await assert.rejects(() => supervisor.stopArtifact('err-kill'), /kill exec failed/);
    assert.equal(supervisor.getStatus('err-kill').running, false);
    assert.equal(getAllocatedPorts(supervisor).size, 0);

    // Start again, then mark VM offline and verify stopAll finishes without calling execInContainer
    failKill = false;
    await supervisor.ensureStarted('offline-stop', 1, { entry: 'server.py', runtime: 'python' });
    const callsBeforeStopAll = execCalls;
    vmOnline = false;
    await supervisor.stopAll();
    assert.equal(execCalls, callsBeforeStopAll);
    assert.equal(getAllocatedPorts(supervisor).size, 0);
  } finally {
    backendServer.close();
  }
});

test('ensureStarted for version 2 while version 1 is starting cancels version 1 and resolves with version 2', async () => {
  const backendServer = createHttpServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((r) => backendServer.listen(0, '127.0.0.1', () => r()));
  const backendPort = (backendServer.address() as net.AddressInfo).port;

  const v1LaunchStarted = createDeferred<void>();
  const releaseV1Launch = createDeferred<void>();
  const events: string[] = [];

  const supervisor = new ArtifactBackendSupervisor({
    isContainerOnline: () => true,
    execInContainer: async (cmd) => {
      if (cmd.includes('HI0_ARTIFACT_VERSION=1')) {
        events.push('launch-v1');
        v1LaunchStarted.resolve();
        await releaseV1Launch.promise;
      } else if (cmd.includes('HI0_ARTIFACT_VERSION=2')) {
        events.push('launch-v2');
      } else if (cmd.includes('kill -TERM')) {
        events.push('kill');
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    openGuestTunnel: async () => connectLocal(backendPort),
  });

  try {
    const v1Promise = supervisor.ensureStarted('ver-art', 1, {
      entry: 'server.py',
      runtime: 'python',
    });
    await v1LaunchStarted.promise;

    const v2Promise = supervisor.ensureStarted('ver-art', 2, {
      entry: 'server.py',
      runtime: 'python',
    });
    releaseV1Launch.resolve();

    await assert.rejects(() => v1Promise, /superseded|stopped|cancelled/i);
    const v2Record = await v2Promise;
    assert.equal(v2Record.version, 2);
    assert.equal(supervisor.getStatus('ver-art').running, true);
    assert.equal(supervisor.getStatus('ver-art').version, 2);
    assert.equal(getAllocatedPorts(supervisor).size, 1);

    const launchV1Idx = events.indexOf('launch-v1');
    const launchV2Idx = events.indexOf('launch-v2');
    assert.ok(launchV1Idx >= 0 && launchV2Idx > launchV1Idx);
    assert.ok(events.slice(launchV1Idx + 1, launchV2Idx).includes('kill'));
  } finally {
    await supervisor.stopAll();
    backendServer.close();
  }
});

test('sweepIdle skips backend while HTTP request is in flight and stops it after completion and idle window', async () => {
  const requestReceived = createDeferred<void>();
  const releaseResponse = createDeferred<void>();

  const slowBackend = createHttpServer((_req, res) => {
    requestReceived.resolve();
    void releaseResponse.promise.then(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => slowBackend.listen(0, '127.0.0.1', () => r()));
  const backendPort = (slowBackend.address() as net.AddressInfo).port;

  const supervisor = new ArtifactBackendSupervisor({
    minIdleSleepMs: 60,
    sweepIntervalMs: 60_000,
    isContainerOnline: () => true,
    execInContainer: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    openGuestTunnel: async () => connectLocal(backendPort),
  });

  const proxyServer = createHttpServer((req, res) => {
    void supervisor.proxyRequest(
      req,
      res,
      'idle-art',
      1,
      { entry: 'server.py', runtime: 'python', idleSleepSec: 0.06 },
      req.url ?? '/',
    );
  });
  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  try {
    const fetchPromise = fetch(`http://127.0.0.1:${proxyPort}/long-job`);
    await requestReceived.promise;

    // Wait longer than the 60ms idle window while the request is still active
    await new Promise((r) => setTimeout(r, 90));
    await supervisor.sweepIdle();
    assert.equal(supervisor.getStatus('idle-art').running, true);

    // Finish the request and verify it succeeded cleanly
    releaseResponse.resolve();
    const res = await fetchPromise;
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean };
    assert.equal(json.ok, true);

    // Now let the idle window elapse with zero active requests
    await new Promise((r) => setTimeout(r, 90));
    await supervisor.sweepIdle();
    assert.equal(supervisor.getStatus('idle-art').running, false);
    assert.equal(getAllocatedPorts(supervisor).size, 0);
  } finally {
    await supervisor.stopAll();
    proxyServer.close();
    slowBackend.close();
  }
});

test('waitUntilListening bounds stalled openGuestTunnel calls to startupWaitMs and DevPortProxyManager forwards timeoutMs', async () => {
  const observedTimeouts: Array<number | undefined> = [];
  const supervisor = new ArtifactBackendSupervisor({
    startupWaitMs: 180,
    isContainerOnline: () => true,
    execInContainer: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    openGuestTunnel: async (_port, timeoutMs) => {
      observedTimeouts.push(timeoutMs);
      // Stall indefinitely (never resolves)
      return await new Promise<never>(() => undefined);
    },
  });

  try {
    const start = Date.now();
    await assert.rejects(
      () => supervisor.ensureStarted('stall-art', 1, { entry: 'server.py', runtime: 'python' }),
      /did not accept connections in time/i,
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 800, `waitUntilListening exceeded startupWaitMs budget: ${elapsed}ms`);
    assert.ok(observedTimeouts.length >= 1);
    assert.ok(
      observedTimeouts[0] !== undefined && observedTimeouts[0] <= 180,
      `Expected timeoutMs <= 180, got ${observedTimeouts[0]}`,
    );
    assert.equal(getAllocatedPorts(supervisor).size, 0);
  } finally {
    await supervisor.stopAll();
  }

  // Verify DevPortProxyManager.openTunnel forwards optional timeoutMs to openTunnelOverride
  const forwardedTimeouts: Array<number | undefined> = [];
  const proxyManager = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => 0,
    openTunnel: async (_guestPort, timeoutMs) => {
      forwardedTimeouts.push(timeoutMs);
      const pair = new PassThrough() as unknown as net.Socket;
      return { socket: pair, initialData: Buffer.alloc(0) };
    },
  });
  await proxyManager.openTunnel(19100, 321);
  assert.deepEqual(forwardedTimeouts, [321]);
});
