import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';
import { HostEgressProxy } from '../src/egress-proxy.js';
import {
  attachServerErrorGuard,
  attachTunnelHandoffGuard,
  consumeTunnelHandoffError,
  formatEmitterError,
  guardProxySocket,
  listenServerSafely,
  logEmitterError,
  registerProcessFaultHandlers,
  spawnDetachedSafely,
  type StructuredEmitterErrorLog,
} from '../src/emitter-lifecycle.js';
import {
  attachManagedLiveWebSocketUpgrade,
  type ManagedLiveWebSocketDeps,
} from '../src/managed-live-ws.js';
import { killProcessTree } from '../src/platform.js';
import { createHubServer } from '../src/server.js';
import { createWorkspacePreviewController } from '../src/workspace-preview.js';

function captureConsoleErrors(): {
  lines: string[];
  parsed: () => StructuredEmitterErrorLog[];
  restore: () => void;
} {
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  return {
    lines,
    parsed: () =>
      lines
        .filter((line) => line.startsWith('[hi0-hub][emitter-error] '))
        .map((line) => JSON.parse(line.slice('[hi0-hub][emitter-error] '.length)) as StructuredEmitterErrorLog),
    restore: () => {
      console.error = origError;
    },
  };
}

function makeErrnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

class FakeDestroyableSocket extends PassThrough {
  destroyCount = 0;
  override destroy(error?: Error): this {
    this.destroyCount += 1;
    return super.destroy(error);
  }
}

test('formatEmitterError and logEmitterError emit sanitized structured diagnostics', () => {
  const logs: string[] = [];
  const err = makeErrnoError('ECONNRESET', 'socket hang up\nwith newline');
  const entry = logEmitterError(
    { subsystem: 'egress-proxy', operation: 'connect.client-socket', detail: 'source=browser' },
    err,
    (line) => logs.push(line),
  );
  assert.deepEqual(entry, {
    subsystem: 'egress-proxy',
    operation: 'connect.client-socket',
    code: 'ECONNRESET',
    message: 'socket hang up with newline',
    detail: 'source=browser',
  });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].startsWith('[hi0-hub][emitter-error] '), true);
  assert.deepEqual(JSON.parse(logs[0].slice('[hi0-hub][emitter-error] '.length)), entry);

  const nonError = formatEmitterError({ subsystem: 'hub', operation: 'test' }, 'plain failure');
  assert.equal(nonError.code, null);
  assert.equal(nonError.message, 'plain failure');
});

test('listenServerSafely rejects on EADDRINUSE and keeps persistent error listener post-bind', async () => {
  const logs: string[] = [];
  const logger = (line: string) => logs.push(line);

  const blocker = net.createServer();
  await listenServerSafely(
    blocker,
    0,
    '127.0.0.1',
    { subsystem: 'test-net', operation: 'blocker-server' },
    { logger },
  );
  const addr = blocker.address() as net.AddressInfo;

  try {
    const conflicting = net.createServer();
    await assert.rejects(
      () =>
        listenServerSafely(
          conflicting,
          addr.port,
          '127.0.0.1',
          { subsystem: 'test-net', operation: 'conflict-server' },
          { logger },
        ),
      (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE',
    );
    assert.ok(
      logs.some((l) => l.includes('"operation":"conflict-server.bind"') && l.includes('"code":"EADDRINUSE"')),
    );

    // Post-bind runtime error must be handled by the persistent listener without throwing
    blocker.emit('error', makeErrnoError('EMFILE', 'too many open files'));
    assert.ok(
      logs.some((l) => l.includes('"operation":"blocker-server"') && l.includes('"code":"EMFILE"')),
    );
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

test('attachServerErrorGuard guards WebSocketServer runtime errors', async () => {
  const logs: string[] = [];
  const wss = new WebSocketServer({ noServer: true });
  attachServerErrorGuard(
    wss,
    { subsystem: 'hub-server', operation: 'wss.control' },
    { logger: (line) => logs.push(line) },
  );

  wss.emit('error', makeErrnoError('EPIPE', 'broken pipe on wss'));
  assert.equal(logs.length, 1);
  const parsed = JSON.parse(logs[0].slice('[hi0-hub][emitter-error] '.length)) as StructuredEmitterErrorLog;
  assert.equal(parsed.subsystem, 'hub-server');
  assert.equal(parsed.operation, 'wss.control');
  assert.equal(parsed.code, 'EPIPE');

  await new Promise<void>((resolve) => wss.close(() => resolve()));
});

test('guardProxySocket logs once, destroys socket and linked peer, and absorbs repeated errors', () => {
  const logs: string[] = [];
  const client = new FakeDestroyableSocket();
  const upstream = new FakeDestroyableSocket();
  let onErrorCalls = 0;

  const guard = guardProxySocket(
    client,
    { subsystem: 'dev-port-proxy', operation: 'portless-upgrade.client-socket' },
    {
      logger: (line) => logs.push(line),
      onError: () => {
        onErrorCalls += 1;
        throw new Error('callback error should not block cleanup');
      },
    },
  );
  guard.setPeer(upstream);

  client.emit('error', makeErrnoError('ECONNRESET', 'client reset'));
  client.emit('error', makeErrnoError('EPIPE', 'second error after reset'));

  assert.equal(logs.length, 1);
  assert.equal(onErrorCalls, 1);
  assert.equal(client.destroyed, true);
  assert.equal(upstream.destroyed, true);
});

test('guardProxySocket destroys peer on errorless close by default and respects destroyPeerOnClose and dispose', async () => {
  const client = new FakeDestroyableSocket();
  const upstream = new FakeDestroyableSocket();
  let onCloseCalls = 0;

  const guard = guardProxySocket(
    client,
    { subsystem: 'egress-proxy', operation: 'connect.client-socket' },
    {
      peer: upstream,
      onClose: () => {
        onCloseCalls += 1;
      },
    },
  );
  assert.ok(guard);

  const clientClosed = new Promise<void>((resolve) => client.once('close', () => resolve()));
  client.destroy();
  await clientClosed;
  assert.equal(onCloseCalls, 1);
  assert.equal(upstream.destroyed, true);

  // destroyPeerOnClose: false preserves peer on errorless close
  const reqStream = new FakeDestroyableSocket();
  const upReqStream = new FakeDestroyableSocket();
  guardProxySocket(
    reqStream,
    { subsystem: 'egress-proxy', operation: 'http-forward.client-request' },
    { peer: upReqStream, destroyPeerOnClose: false },
  );
  const reqClosed = new Promise<void>((resolve) => reqStream.once('close', () => resolve()));
  reqStream.destroy();
  await reqClosed;
  assert.equal(upReqStream.destroyed, false);

  // dispose() detaches close listener so peer is not destroyed
  const sockA = new FakeDestroyableSocket();
  const sockB = new FakeDestroyableSocket();
  const disposableGuard = guardProxySocket(
    sockA,
    { subsystem: 'egress-proxy', operation: 'connect.disposable' },
    { peer: sockB },
  );
  disposableGuard.dispose();
  const sockAClosed = new Promise<void>((resolve) => sockA.once('close', () => resolve()));
  sockA.destroy();
  await sockAClosed;
  assert.equal(sockB.destroyed, false);
});

test('spawnDetachedSafely attaches error listener before unref and handles ENOENT/EACCES without crashing', async () => {
  const logs: string[] = [];
  const callOrder: string[] = [];

  class FakeChild extends EventEmitter {
    override once(event: string | symbol, listener: (...args: unknown[]) => void): this {
      if (event === 'error') callOrder.push('once:error');
      return super.once(event, listener);
    }
    unref(): this {
      callOrder.push('unref');
      return this;
    }
  }

  const fakeChild = new FakeChild();
  const mockSpawn = ((_cmd: string, _args: readonly string[], _opts: SpawnOptions) =>
    fakeChild as unknown as ChildProcess) as typeof import('node:child_process').spawn;

  spawnDetachedSafely(
    'missing-helper.exe',
    ['--flag'],
    { detached: true, stdio: 'ignore', spawnFn: mockSpawn, logger: (line) => logs.push(line) },
    { subsystem: 'hub-server', operation: 'mcp-client-open.exe' },
  );

  assert.deepEqual(callOrder, ['once:error', 'unref']);

  fakeChild.emit('error', makeErrnoError('EACCES', 'permission denied'));
  assert.equal(logs.length, 1);
  const parsed = JSON.parse(logs[0].slice('[hi0-hub][emitter-error] '.length)) as StructuredEmitterErrorLog;
  assert.equal(parsed.subsystem, 'hub-server');
  assert.equal(parsed.operation, 'mcp-client-open.exe');
  assert.equal(parsed.code, 'EACCES');

  // Real non-existent binary triggers async ENOENT from libuv without crashing process
  let realErrorCode: string | null = null;
  await new Promise<void>((resolve) => {
    spawnDetachedSafely(
      '/nonexistent-hi0-test-binary-does-not-exist',
      [],
      {
        detached: true,
        stdio: 'ignore',
        logger: (line) => logs.push(line),
        onError: (err) => {
          realErrorCode = (err as NodeJS.ErrnoException).code ?? null;
          resolve();
        },
      },
      { subsystem: 'app-updater', operation: 'spawn-test' },
    );
  });
  assert.equal(realErrorCode, 'ENOENT');
});

test('registerProcessFaultHandlers logs uncaughtException/unhandledRejection and triggers fatal shutdown on uncaughtException', () => {
  const fakeProcess = new EventEmitter();
  const logs: string[] = [];
  const fatalCalls: Array<{ message: string; origin: string }> = [];

  const unregister = registerProcessFaultHandlers(fakeProcess, {
    logger: (line) => logs.push(line),
    onFatalException: (err, origin) => {
      fatalCalls.push({ message: err.message, origin });
    },
  });

  fakeProcess.emit('unhandledRejection', makeErrnoError('ETIMEDOUT', 'promise timed out'));
  assert.equal(fatalCalls.length, 0);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes('"operation":"process.unhandledRejection"'));

  fakeProcess.emit('uncaughtException', makeErrnoError('ERR_FATAL', 'unexpected boom'), 'uncaughtException');
  assert.equal(fatalCalls.length, 1);
  assert.deepEqual(fatalCalls[0], { message: 'unexpected boom', origin: 'uncaughtException' });
  assert.equal(logs.length, 2);
  assert.ok(logs[1].includes('"operation":"process.uncaughtException"'));

  unregister();
  assert.equal(fakeProcess.listenerCount('uncaughtException'), 0);
  assert.equal(fakeProcess.listenerCount('unhandledRejection'), 0);
});

test('createHubServer rejects startup cleanly on EADDRINUSE bind failure', async () => {
  const occupied = net.createServer();
  await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  const occupiedPort = (occupied.address() as net.AddressInfo).port;
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-hub-bind-err-'));
  const captured = captureConsoleErrors();

  try {
    await assert.rejects(
      () =>
        createHubServer({
          port: occupiedPort,
          host: '127.0.0.1',
          baseDataDir: tmpDir,
          workspaceDir: tmpDir,
        }),
      (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE',
    );
    const entries = captured.parsed();
    assert.ok(
      entries.some(
        (e) => e.subsystem === 'hub-server' && e.operation === 'http-server.bind' && e.code === 'EADDRINUSE',
      ),
    );
  } finally {
    captured.restore();
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HostEgressProxy guards post-bind server errors and socket/stream errors in handleConnect, handleUpgrade, and handleHttpForward', async () => {
  const captured = captureConsoleErrors();
  let releaseDns!: () => void;
  const dnsGate = new Promise<void>((resolve) => {
    releaseDns = resolve;
  });

  const proxy = new HostEgressProxy({
    host: '127.0.0.1',
    port: 0,
    browserPort: 0,
    getPolicy: () => ({ mode: 'allowlist', allowedDomains: ['example.com'] }),
    lookupImpl: async () => {
      await dnsGate;
      return [{ address: '93.184.216.34', family: 4 }];
    },
  });
  proxy.setBrowserLoopbackAllow(() => true);

  await proxy.start();
  await proxy.startBrowserListener();

  try {
    // 1. Post-bind runtime error events on container and browser listeners must not crash
    const containerServer = (proxy as unknown as { server: HttpServer }).server;
    const browserServer = (proxy as unknown as { browserServer: HttpServer }).browserServer;
    containerServer.emit('error', makeErrnoError('ECONNABORTED', 'container listener fault'));
    browserServer.emit('error', makeErrnoError('ECONNABORTED', 'browser listener fault'));

    // 2. Inject clientSocket error during handleConnect while awaiting async DNS resolution
    const connectClient = new FakeDestroyableSocket();
    const connectPromise = (
      proxy as unknown as {
        handleConnect: (
          req: IncomingMessage,
          sock: FakeDestroyableSocket,
          head: Buffer,
          source: 'container' | 'browser',
        ) => Promise<void>;
      }
    ).handleConnect(
      { url: 'example.com:443', headers: {} } as IncomingMessage,
      connectClient,
      Buffer.alloc(0),
      'container',
    );
    connectClient.emit('error', makeErrnoError('ECONNRESET', 'client dropped mid-dns'));
    releaseDns();
    await connectPromise;
    assert.equal(connectClient.destroyed, true);

    // 3. Inject clientSocket error during handleUpgrade
    const upgradeClient = new FakeDestroyableSocket();
    await (
      proxy as unknown as {
        handleUpgrade: (
          req: IncomingMessage,
          sock: FakeDestroyableSocket,
          head: Buffer,
          source: 'container' | 'browser',
        ) => Promise<void>;
      }
    ).handleUpgrade(
      {
        url: 'http://5173.hi0.localhost:1/',
        headers: { host: '5173.hi0.localhost:1', upgrade: 'websocket' },
        rawHeaders: ['Host', '5173.hi0.localhost:1', 'Upgrade', 'websocket'],
      } as unknown as IncomingMessage,
      upgradeClient,
      Buffer.alloc(0),
      'browser',
    );
    upgradeClient.emit('error', makeErrnoError('ECONNRESET', 'upgrade client reset'));
    assert.equal(upgradeClient.destroyed, true);

    // 4. Inject upRes stream error during handleHttpForward while piping
    let serverResSocket: net.Socket | null = null;
    const upstreamHttp = createHttpServer((_req, res) => {
      serverResSocket = res.socket;
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
      res.write('partial');
      setTimeout(() => {
        serverResSocket?.destroy(new Error('forced upstream reset'));
      }, 20);
    });
    await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', resolve));
    const upPort = (upstreamHttp.address() as net.AddressInfo).port;

    try {
      const proxyPort = proxy.getBrowserPort()!;
      await new Promise<void>((resolve) => {
        const sock = net.connect(proxyPort, '127.0.0.1', () => {
          sock.write(
            `GET http://127.0.0.1:${upPort}/stream HTTP/1.1\r\nHost: 127.0.0.1:${upPort}\r\nConnection: close\r\n\r\n`,
          );
        });
        sock.resume();
        sock.on('error', () => resolve());
        sock.on('close', () => resolve());
      });
    } finally {
      await new Promise<void>((resolve) => upstreamHttp.close(() => resolve()));
    }

    const entries = captured.parsed();
    assert.ok(entries.some((e) => e.subsystem === 'egress-proxy' && e.operation === 'container-listener'));
    assert.ok(entries.some((e) => e.subsystem === 'egress-proxy' && e.operation === 'browser-listener'));
    assert.ok(entries.some((e) => e.subsystem === 'egress-proxy' && e.operation === 'connect.client-socket'));
  } finally {
    captured.restore();
    await proxy.stop();
  }
});

test('workspace-preview keeps persistent error listener post-bind and stays alive', async () => {
  const captured = captureConsoleErrors();
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-preview-err-'));
  writeFileSync(join(tmpDir, 'index.html'), '<h1>ok</h1>', 'utf8');

  const controller = createWorkspacePreviewController({
    getWorkspaceDir: () => tmpDir,
  });

  try {
    const info = await controller.start();
    assert.ok(info.port > 0);

    // Emit runtime error on the bound preview server — must log and stay alive
    const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
    const previewServer = handles.find(
      (h): h is HttpServer =>
        typeof h === 'object' &&
        h !== null &&
        typeof (h as HttpServer).address === 'function' &&
        ((h as HttpServer).address() as net.AddressInfo | null)?.port === info.port,
    );
    assert.ok(previewServer, 'Expected to locate bound workspace-preview HTTP server');
    previewServer.emit('error', makeErrnoError('ECONNRESET', 'preview runtime fault'));

    const entries = captured.parsed();
    assert.ok(
      entries.some(
        (e) => e.subsystem === 'workspace-preview' && e.operation === 'http-server' && e.code === 'ECONNRESET',
      ),
    );
  } finally {
    captured.restore();
    await controller.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DevPortProxyManager guards startHostForward server/sockets and handlePortlessUpgrade sockets', async () => {
  const captured = captureConsoleErrors();
  let releaseTunnel!: () => void;
  const tunnelGate = new Promise<void>((resolve) => {
    releaseTunnel = resolve;
  });

  const createdUpstreams: FakeDestroyableSocket[] = [];
  const manager = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => 4317,
    fetchGuestPorts: async () => [
      {
        port: 5173,
        bind: '0.0.0.0',
        protocol: 'tcp',
        pid: 1234,
        process: 'vite',
        cmdline: 'vite --port 5173',
        suggestedName: 'vite',
      },
    ],
    openTunnel: async () => {
      await tunnelGate;
      const up = new FakeDestroyableSocket();
      createdUpstreams.push(up);
      return { socket: up as unknown as net.Socket, initialData: Buffer.alloc(0) };
    },
  });

  try {
    // 1. startHostForward: post-bind server error & client socket error while awaiting openTunnel
    const started = await manager.startHostForward(5173, 0);
    assert.equal(started.ok, true);
    assert.ok(started.hostPort);

    const forwardsMap = (
      manager as unknown as { forwards: Map<number, { server: net.Server }> }
    ).forwards;
    const forwardEntry = forwardsMap.get(started.hostPort)!;
    forwardEntry.server.emit('error', makeErrnoError('EMFILE', 'forward server fault'));

    // Connect a client and reset it before openTunnel resolves
    const rawClient = net.connect(started.hostPort, '127.0.0.1');
    await new Promise<void>((resolve) => rawClient.once('connect', resolve));
    rawClient.resetAndDestroy();

    // 2. handlePortlessUpgrade: clientSocket error while awaiting openTunnel
    const upgradeClient = new FakeDestroyableSocket();
    const upgradePromise = manager.handlePortlessUpgrade(
      {
        method: 'GET',
        url: '/ws',
        headers: { host: '5173.hi0.localhost:4317', origin: 'http://5173.hi0.localhost:4317' },
        rawHeaders: ['Host', '5173.hi0.localhost:4317'],
      } as unknown as IncomingMessage,
      upgradeClient,
      Buffer.alloc(0),
      { label: '5173', directPort: 5173 },
    );
    upgradeClient.emit('error', makeErrnoError('ECONNRESET', 'portless client dropped'));
    releaseTunnel();
    await upgradePromise;
    assert.equal(upgradeClient.destroyed, true);

    // Wait a tick for startHostForward openTunnel rejection/cleanup to settle
    await new Promise((r) => setTimeout(r, 30));

    // 3. handlePortlessUpgrade: upstream error after tunnel opens destroys both sockets
    const upgradeClient2 = new FakeDestroyableSocket();
    await manager.handlePortlessUpgrade(
      {
        method: 'GET',
        url: '/ws',
        headers: { host: '5173.hi0.localhost:4317', origin: 'http://5173.hi0.localhost:4317' },
        rawHeaders: ['Host', '5173.hi0.localhost:4317'],
      } as unknown as IncomingMessage,
      upgradeClient2,
      Buffer.alloc(0),
      { label: '5173', directPort: 5173 },
    );
    const upstream2 = createdUpstreams[createdUpstreams.length - 1];
    assert.ok(upstream2);
    upstream2.emit('error', makeErrnoError('EPIPE', 'upstream broken pipe'));
    assert.equal(upstream2.destroyed, true);
    assert.equal(upgradeClient2.destroyed, true);

    const entries = captured.parsed();
    assert.ok(entries.some((e) => e.subsystem === 'dev-port-proxy' && e.operation === 'host-forward-server'));
    assert.ok(
      entries.some((e) => e.subsystem === 'dev-port-proxy' && e.operation === 'portless-upgrade.client-socket'),
    );
    assert.ok(
      entries.some((e) => e.subsystem === 'dev-port-proxy' && e.operation === 'portless-upgrade.upstream-socket'),
    );
  } finally {
    captured.restore();
    await manager.close();
  }
});

test('attachManagedLiveWebSocketUpgrade guards raw upgrade sockets without crashing httpServer', async () => {
  const captured = captureConsoleErrors();
  const httpServer = createHttpServer();

  const minimalDeps = {
    getServerPort: () => 4317,
    authenticateRequest: () => null,
  } as unknown as ManagedLiveWebSocketDeps;

  const controller = attachManagedLiveWebSocketUpgrade(httpServer, minimalDeps);

  try {
    const rawSocket = new FakeDestroyableSocket();
    httpServer.emit(
      'upgrade',
      { url: '/api/managed/live', headers: {} } as IncomingMessage,
      rawSocket,
      Buffer.alloc(0),
    );
    rawSocket.emit('error', makeErrnoError('ECONNRESET', 'raw live upgrade reset'));
    assert.equal(rawSocket.destroyed, true);

    const entries = captured.parsed();
    assert.ok(
      entries.some(
        (e) => e.subsystem === 'managed-live-ws' && e.operation === 'upgrade-socket' && e.code === 'ECONNRESET',
      ),
    );
  } finally {
    captured.restore();
    await controller.close();
  }
});

test('killProcessTree handles missing taskkill binary asynchronously on win32 without crashing', async () => {
  if (process.platform === 'win32') return;
  const captured = captureConsoleErrors();
  const fakeChild = {
    pid: 999_999,
    kill: () => true,
  } as unknown as ChildProcess;

  try {
    killProcessTree(fakeChild, 'win32');
    // Wait for async libuv ENOENT event from spawning non-existent `taskkill` on Linux/macOS
    await new Promise((r) => setTimeout(r, 150));

    const entries = captured.parsed();
    assert.ok(
      entries.some(
        (e) =>
          e.subsystem === 'platform' &&
          e.operation === 'kill-process-tree-taskkill' &&
          e.code === 'ENOENT',
      ),
    );
  } finally {
    captured.restore();
  }
});

test('openGuestTcpTunnel keeps a zero-gap error guard across promise resolution for fast ECONNRESET and EPIPE faults', async () => {
  // Mock guest_launcher.py CONNECT server that accepts CONNECT and writes HTTP 200.
  const mockLauncher = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    });
    sock.on('error', () => sock.destroy());
  });
  await new Promise<void>((r) => mockLauncher.listen(0, '127.0.0.1', r));
  const launcherPort = (mockLauncher.address() as net.AddressInfo).port;

  const uncaughtErrors: Error[] = [];
  const onUncaught = (err: Error) => {
    uncaughtErrors.push(err);
  };
  process.on('uncaughtException', onUncaught);

  const manager = new DevPortProxyManager({
    getLauncherPort: () => launcherPort,
    getHubPort: () => 4317,
    fetchGuestPorts: async () => [
      {
        port: 5173,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 555,
        process: 'vite',
        cmdline: 'vite',
        suggestedName: 'handoff',
      },
    ],
  });

  try {
    // 1. Direct openTunnel: immediately after promise resolves and BEFORE any caller attaches an
    //    error listener, socket must still have the temporary handoff guard attached.
    const { socket: sockReset } = await manager.openTunnel(5173);
    assert.ok(
      sockReset.listenerCount('error') >= 1,
      'Expected temporary handoff error guard to remain attached after openTunnel resolves',
    );
    sockReset.emit('error', makeErrnoError('ECONNRESET', 'fast post-handshake reset'));
    assert.equal(sockReset.destroyed, true);
    const resetErr = consumeTunnelHandoffError(sockReset);
    assert.equal((resetErr as NodeJS.ErrnoException | null)?.code, 'ECONNRESET');

    // 2. Same check for EPIPE before caller attaches a listener, and verify automatic handoff
    //    removal when a caller attaches its own error listener.
    const { socket: sockPipe } = await manager.openTunnel(5173);
    sockPipe.emit('error', makeErrnoError('EPIPE', 'fast post-handshake broken pipe'));
    assert.equal(sockPipe.destroyed, true);
    const pipeErr = consumeTunnelHandoffError(sockPipe);
    assert.equal((pipeErr as NodeJS.ErrnoException | null)?.code, 'EPIPE');

    // 3. Normal handoff: once caller attaches its own error listener, the temporary guard detaches.
    const { socket: sockNormal } = await manager.openTunnel(5173);
    assert.equal(sockNormal.listenerCount('error'), 1);
    const seenByCaller: Error[] = [];
    sockNormal.on('error', (err) => {
      seenByCaller.push(err);
    });
    assert.equal(
      sockNormal.listenerCount('error'),
      1,
      'Temporary handoff guard must detach automatically when caller attaches its own error listener',
    );
    sockNormal.emit('error', makeErrnoError('ECONNRESET', 'runtime error after handoff'));
    assert.equal(seenByCaller.length, 1);
    assert.equal(consumeTunnelHandoffError(sockNormal), null);
    sockNormal.destroy();

    // 4. Simulated microtask-gap error surfaced cleanly by handlePortlessUpgrade (returns 502)
    const upgradeManager = new DevPortProxyManager({
      getLauncherPort: () => launcherPort,
      getHubPort: () => 4317,
      fetchGuestPorts: async () => [
        {
          port: 5173,
          bind: '127.0.0.1',
          protocol: 'tcp',
          pid: 556,
          process: 'vite',
          cmdline: 'vite',
          suggestedName: 'handoff-upgrade',
        },
      ],
      openTunnel: async () => {
        const up = new FakeDestroyableSocket();
        attachTunnelHandoffGuard(up);
        // Emit ECONNRESET synchronously before returning (simulating pre-microtask error)
        up.emit('error', makeErrnoError('ECONNRESET', 'pre-microtask reset'));
        return { socket: up as unknown as net.Socket, initialData: Buffer.alloc(0) };
      },
    });
    try {
      const clientSock = new FakeDestroyableSocket();
      const chunks: string[] = [];
      clientSock.write = ((chunk: string | Uint8Array) => {
        chunks.push(Buffer.from(chunk).toString('latin1'));
        return true;
      }) as typeof clientSock.write;
      await upgradeManager.handlePortlessUpgrade(
        {
          method: 'GET',
          url: '/ws',
          headers: { host: '5173.hi0.localhost:4317', origin: 'http://5173.hi0.localhost:4317' },
          rawHeaders: ['Host', '5173.hi0.localhost:4317'],
        } as unknown as IncomingMessage,
        clientSock,
        Buffer.alloc(0),
        { label: '5173', directPort: 5173 },
      );
      assert.equal(clientSock.destroyed, true);
      assert.match(chunks.join(''), /502 Bad Gateway/);
    } finally {
      await upgradeManager.close();
    }

    assert.equal(
      uncaughtErrors.length,
      0,
      `Expected zero unhandled EventEmitter errors, got: ${uncaughtErrors.map((e) => e.message).join('; ')}`,
    );
  } finally {
    process.off('uncaughtException', onUncaught);
    await manager.close();
    await new Promise<void>((r) => mockLauncher.close(() => r()));
  }
});
