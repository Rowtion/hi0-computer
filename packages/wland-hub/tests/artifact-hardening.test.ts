import assert from 'node:assert/strict';
import type * as FsTypes from 'node:fs';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import type * as net from 'node:net';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as vm from 'node:vm';
import { WebSocket } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import { ArtifactBackendSupervisor } from '../src/artifacts/artifact-backend-supervisor.js';
import { createArtifactHubRouteHandler } from '../src/artifacts/artifact-hub-routes.js';
import { executeArtifactMcpTool } from '../src/artifacts/artifact-mcp.js';
import { injectArtifactRuntime } from '../src/artifacts/artifact-runtime-client.js';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { ArtifactStore, ArtifactStoreError } from '../src/artifacts/artifact-store.js';
import { normalizeHostBrowserUserUrl } from '../src/host-browser-routes.js';
import { createHubServer } from '../src/server.js';

async function connectLocal(port: number): Promise<{ socket: net.Socket; initialData: Buffer }> {
  const socket = createConnection({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  return { socket, initialData: Buffer.alloc(0) };
}

function extractInjectedScript(html: string): string {
  const m = /<script data-hi0-runtime="1">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m?.[1], 'Expected injected <script data-hi0-runtime="1"> block');
  return m[1];
}

interface FakeEventSourceInstance {
  url: string;
  closed: boolean;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onerror: (() => void) | null;
  close: () => void;
}

interface RuntimeHarnessResult {
  eventSources: FakeEventSourceInstance[];
  postedMessages: Array<{ data: unknown; targetOrigin: string }>;
  timers: Array<{ id: number; delay: number; fn: () => void; cleared: boolean }>;
  fetchCalls: Array<{ url: string; init?: { method?: string; body?: string; headers?: Record<string, string> } }>;
  windowObj: Record<string, unknown>;
  fireWindowEvent: (type: string, event: Record<string, unknown>) => void;
  runTimer: (index: number) => void;
}

function createRuntimeHarness(opts: {
  referrer?: string;
  locationOrigin?: string;
  ancestorOrigins?: string[];
  version?: number;
  capabilities?: Record<string, unknown>;
  allowedParentOrigins?: string[];
  fetchResponse?: (url: string, init?: { body?: string }) => { ok: boolean; status: number; body: unknown };
}): RuntimeHarnessResult {
  const html = injectArtifactRuntime('<!doctype html><html><head></head><body><div>app</div></body></html>', {
    artifactId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
    version: opts.version ?? 1,
    apiBase: '/a/aaaaaaaaaaaaaaaaaaaaaaaaaa/_api',
    pageToken: 'tok-test-123',
    capabilities: opts.capabilities ?? { artifact: {} },
    theme: 'dark',
    ...(opts.allowedParentOrigins ? { allowedParentOrigins: opts.allowedParentOrigins } : {}),
  });
  const script = extractInjectedScript(html);

  const eventSources: FakeEventSourceInstance[] = [];
  const postedMessages: Array<{ data: unknown; targetOrigin: string }> = [];
  const timers: Array<{ id: number; delay: number; fn: () => void; cleared: boolean }> = [];
  const fetchCalls: Array<{ url: string; init?: { method?: string; body?: string; headers?: Record<string, string> } }> = [];
  const windowListeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();

  class FakeEventSource implements FakeEventSourceInstance {
    readonly url: string;
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(url: string) {
      this.url = url;
      eventSources.push(this);
    }

    close(): void {
      this.closed = true;
    }
  }

  const fakeParent = {
    postMessage(data: unknown, targetOrigin: string) {
      postedMessages.push({ data: JSON.parse(JSON.stringify(data)), targetOrigin: String(targetOrigin) });
    },
  };

  const setTimeoutFake = (fn: () => void, delay = 0): number => {
    const id = timers.length + 1;
    timers.push({ id, delay: Number(delay), fn, cleared: false });
    return id;
  };
  const clearTimeoutFake = (id: number): void => {
    const found = timers.find((t) => t.id === id);
    if (found) found.cleared = true;
  };

  const locationObj: Record<string, unknown> = {
    origin: opts.locationOrigin ?? 'http://aaaaaaaaaaaaaaaaaaaaaaaaaa.a.localhost:49210',
    href: `${opts.locationOrigin ?? 'http://aaaaaaaaaaaaaaaaaaaaaaaaaa.a.localhost:49210'}/a/aaaaaaaaaaaaaaaaaaaaaaaaaa/`,
    ...(opts.ancestorOrigins ? { ancestorOrigins: opts.ancestorOrigins } : {}),
  };

  const windowObj: Record<string, unknown> = {
    parent: fakeParent,
    location: locationObj,
    innerWidth: 400,
    innerHeight: 300,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
      const arr = windowListeners.get(type) ?? [];
      arr.push(fn);
      windowListeners.set(type, arr);
    },
    getComputedStyle() {
      return { display: 'block', visibility: 'visible', position: 'static' };
    },
  };

  const documentObj = {
    readyState: 'complete',
    referrer: opts.referrer ?? '',
    documentElement: {
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      appendChild() {},
    },
    body: { children: [] as unknown[] },
    querySelectorAll: () => [],
    addEventListener: () => undefined,
  };

  const fetchFake = async (
    url: string,
    init?: { method?: string; body?: string; headers?: Record<string, string> },
  ) => {
    fetchCalls.push({ url, init });
    const res = opts.fetchResponse
      ? opts.fetchResponse(url, init)
      : { ok: true, status: 200, body: { ok: true, version: (opts.version ?? 1) + 1 } };
    const text = JSON.stringify(res.body);
    return {
      ok: res.ok,
      status: res.status,
      text: async () => text,
      json: async () => res.body,
    };
  };

  const sandbox: Record<string, unknown> = {
    window: windowObj,
    document: documentObj,
    EventSource: FakeEventSource,
    URL,
    Headers,
    Set,
    Map,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    Math,
    Date,
    Error,
    Promise,
    encodeURIComponent,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    requestAnimationFrame: () => 0,
    fetch: fetchFake,
    console,
  };

  vm.runInNewContext(script, sandbox);

  return {
    eventSources,
    postedMessages,
    timers,
    fetchCalls,
    windowObj,
    fireWindowEvent(type: string, event: Record<string, unknown>) {
      for (const fn of windowListeners.get(type) ?? []) {
        fn(event);
      }
    },
    runTimer(index: number) {
      const t = timers[index];
      assert.ok(t, `Timer at index ${index} missing`);
      assert.equal(t.cleared, false, `Timer at index ${index} was cleared`);
      t.fn();
    },
  };
}

test('HIGH-05: failed or timed-out stopArtifact quarantines port until container-side probe confirms free, while preserving BLK-02 epoch fence', async () => {
  const backendServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>((r) => backendServer.listen(0, '127.0.0.1', () => r()));
  const backendPort = (backendServer.address() as net.AddressInfo).port;

  let vmOnline = true;
  let killMode: 'ok' | 'fail' | 'hang' = 'ok';
  const occupiedPorts = new Set<number>();
  const probedPorts: number[] = [];
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });

  const supervisor = new ArtifactBackendSupervisor({
    killTimeoutMs: 60,
    sweepIntervalMs: 60_000,
    epochFence: arbiter,
    isContainerOnline: () => vmOnline,
    execInContainer: async (cmd) => {
      if (cmd.includes('HI0_PORT_FREE')) {
        const portMatch = /\b(19\d{3})\b/.exec(cmd);
        const port = portMatch ? Number(portMatch[1]) : 0;
        probedPorts.push(port);
        if (occupiedPorts.has(port)) {
          return { exitCode: 1, stdout: '', stderr: 'port occupied' };
        }
        return { exitCode: 0, stdout: 'HI0_PORT_FREE\n', stderr: '' };
      }
      if (cmd.includes('kill -TERM')) {
        if (killMode === 'fail') {
          return { exitCode: 1, stdout: '', stderr: 'Process still alive after SIGKILL' };
        }
        if (killMode === 'hang') {
          await new Promise<never>(() => undefined);
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    openGuestTunnel: async () => connectLocal(backendPort),
  });

  try {
    // 1. Start art-a on 19100, then fail stopArtifact -> 19100 MUST be quarantined (not reused!)
    const a = await supervisor.ensureStarted('art-a', 1, { entry: 'server.py', runtime: 'python' });
    assert.equal(a.port, 19100);
    occupiedPorts.add(19100);
    killMode = 'fail';
    await assert.rejects(() => supervisor.stopArtifact('art-a'), /Failed to kill|still alive/i);
    assert.deepEqual(supervisor.getQuarantinedPorts(), [19100]);

    // 2. Subsequent allocation for art-b MUST skip quarantined 19100 and pick 19101
    killMode = 'ok';
    const b = await supervisor.ensureStarted('art-b', 1, { entry: 'server.py', runtime: 'python' });
    assert.equal(b.port, 19101);

    // 3. Timed-out stopArtifact on art-b MUST also quarantine 19101
    occupiedPorts.add(19101);
    killMode = 'hang';
    await assert.rejects(() => supervisor.stopArtifact('art-b'), /timed out/i);
    assert.deepEqual(supervisor.getQuarantinedPorts().sort((x, y) => x - y), [19100, 19101]);

    // 4. Container-side probe sees 19100 & 19101 still occupied -> stay quarantined
    killMode = 'ok';
    const reclaimedBusy = await supervisor.reclaimQuarantinedPorts();
    assert.deepEqual(reclaimedBusy, []);
    assert.deepEqual(supervisor.getQuarantinedPorts().sort((x, y) => x - y), [19100, 19101]);
    assert.ok(probedPorts.includes(19100) && probedPorts.includes(19101));

    // 5. Offline container MUST NOT reclaim quarantined ports even if zombie exited
    occupiedPorts.delete(19100);
    vmOnline = false;
    assert.deepEqual(await supervisor.reclaimQuarantinedPorts(), []);
    assert.ok(supervisor.getQuarantinedPorts().includes(19100));

    // 6. Once container is online and probe confirms 19100 is free, 19100 is reclaimed & reusable
    vmOnline = true;
    const reclaimedFree = await supervisor.reclaimQuarantinedPorts();
    assert.deepEqual(reclaimedFree, [19100]);
    assert.deepEqual(supervisor.getQuarantinedPorts(), [19101]);

    const c = await supervisor.ensureStarted('art-c', 1, { entry: 'server.py', runtime: 'python' });
    assert.equal(c.port, 19100);

    // 7. Startup rollback failure after launch ALSO quarantines port instead of returning to pool
    let rollbackLaunched = false;
    const rollbackSupervisor = new ArtifactBackendSupervisor({
      startupWaitMs: 40,
      killTimeoutMs: 40,
      isContainerOnline: () => true,
      execInContainer: async (cmd) => {
        if (cmd.includes('setsid')) {
          rollbackLaunched = true;
        } else if (rollbackLaunched && cmd.includes('kill -TERM')) {
          return { exitCode: 1, stdout: '', stderr: 'rollback kill failed' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      openGuestTunnel: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    try {
      await assert.rejects(
        () =>
          rollbackSupervisor.ensureStarted('rollback-art', 1, {
            entry: 'server.py',
            runtime: 'python',
          }),
        /did not accept connections in time/i,
      );
      assert.deepEqual(rollbackSupervisor.getQuarantinedPorts(), [19100]);
      assert.equal(rollbackSupervisor.allocatedPorts.size, 0);
    } finally {
      await rollbackSupervisor.stopAll();
    }

    // 8. BLK-02 epoch fence still enforced after quarantine hardening
    const beforeEpoch = arbiter.getSnapshot().epoch;
    arbiter.takeover('human-1', { locked: true });
    await assert.rejects(
      () =>
        supervisor.ensureStarted(
          'art-c',
          1,
          { entry: 'server.py', runtime: 'python' },
          { expectedEpoch: beforeEpoch },
        ),
      /STALE_EPOCH/,
    );
  } finally {
    await supervisor.stopAll();
    backendServer.close();
  }
});

test('MED-02: publishAsync enforces baseVersion optimistic concurrency across store, Hub route, MCP tool, and self-publish', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-med02-occ-'));
  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    getPreviewOrigin: () => 'http://127.0.0.1:41999',
    getTheme: () => 'dark',
  });

  try {
    // 1. Initial publish creates v1 without needing baseVersion
    const v1 = await service.store.publishAsync({
      title: 'OCC App',
      html: '<!doctype html><html><body>v1</body></html>',
      capabilities: { artifact: {} },
    });
    const id = v1.artifact.id;
    assert.equal(v1.version.n, 1);

    // 2. Updating existing artifact WITHOUT baseVersion MUST reject with conflict
    await assert.rejects(
      () =>
        service.store.publishAsync({
          id,
          html: '<!doctype html><html><body>silent overwrite</body></html>',
        }),
      (err: unknown) =>
        err instanceof ArtifactStoreError &&
        err.code === 'conflict' &&
        /baseVersion/i.test(err.message),
    );

    // 3. Updating existing artifact with non-positive/invalid baseVersion rejects with conflict
    await assert.rejects(
      () =>
        service.store.publishAsync({
          id,
          baseVersion: 0,
          html: '<!doctype html><html><body>bad base</body></html>',
        }),
      (err: unknown) => err instanceof ArtifactStoreError && err.code === 'conflict',
    );

    // 4. Two concurrent updates with baseVersion: 1 -> exactly one wins (v2), one conflicts
    const race = await Promise.allSettled([
      service.store.publishAsync({
        id,
        baseVersion: 1,
        html: '<!doctype html><html><body>winner</body></html>',
      }),
      service.store.publishAsync({
        id,
        baseVersion: 1,
        html: '<!doctype html><html><body>loser</body></html>',
      }),
    ]);
    const won = race.filter((r) => r.status === 'fulfilled');
    const lost = race.filter((r) => r.status === 'rejected');
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.equal(won[0]!.value.version.n, 2);
    assert.ok(lost[0]!.reason instanceof ArtifactStoreError);
    assert.equal((lost[0]!.reason as ArtifactStoreError).code, 'conflict');

    // 5. Stale baseVersion: 1 against v2 rejects with conflict
    await assert.rejects(
      () =>
        service.store.publishAsync({
          id,
          baseVersion: 1,
          html: '<!doctype html><html><body>stale</body></html>',
        }),
      (err: unknown) => err instanceof ArtifactStoreError && err.code === 'conflict',
    );

    // 6. POST /api/artifacts route enforces baseVersion and returns HTTP 409 on missing/stale baseVersion
    const callHubRoute = async (body: Record<string, unknown>) => {
      let status = 0;
      let payload: Record<string, unknown> = {};
      const handler = createArtifactHubRouteHandler({
        service,
        readJsonBody: async () => body,
        sendJson: (_res, code, data) => {
          status = code;
          payload = data as Record<string, unknown>;
        },
      });
      await handler(
        { method: 'POST' } as never,
        {} as never,
        new URL('http://127.0.0.1:41999/api/artifacts'),
        true,
      );
      return { status, payload };
    };

    const routeMissing = await callHubRoute({ id, html: '<!doctype html><html><body>no base</body></html>' });
    assert.equal(routeMissing.status, 409);
    assert.equal(routeMissing.payload.code, 'conflict');

    const routeOk = await callHubRoute({
      id,
      baseVersion: 2,
      html: '<!doctype html><html><body>v3 via route</body></html>',
    });
    assert.equal(routeOk.status, 200);
    assert.equal((routeOk.payload.version as { n: number }).n, 3);

    // 7. MCP hi0_artifact_publish rejects missing baseVersion on update and succeeds when baseVersion matches
    const mcpMissing = await executeArtifactMcpTool(
      service,
      'hi0_artifact_publish',
      { id, html: '<!doctype html><html><body>mcp missing base</body></html>' },
      { agentName: 'test-agent' },
    );
    assert.equal(mcpMissing.ok, false);
    assert.match(mcpMissing.error ?? '', /baseVersion/i);

    const mcpOk = await executeArtifactMcpTool(
      service,
      'hi0_artifact_publish',
      { id, baseVersion: 3, html: '<!doctype html><html><body>v4 via mcp</body></html>' },
      { agentName: 'test-agent' },
    );
    assert.equal(mcpOk.ok, true);
    assert.equal((mcpOk.data as { version: number }).version, 4);

    // 8. HTTP POST /_api/publish enforces baseVersion (409 on missing, 200 on matching)
    const previewServer = createHttpServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!service.http.handleHttp(req, res, u)) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => previewServer.listen(0, '127.0.0.1', () => r()));
    const previewPort = (previewServer.address() as net.AddressInfo).port;
    try {
      const token = service.store.mintPageToken(id);
      const selfMissing = await fetch(`http://127.0.0.1:${previewPort}/a/${id}/_api/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ t: token, html: '<!doctype html><html><body>no base</body></html>' }),
      });
      assert.equal(selfMissing.status, 409);
      const selfOk = await fetch(`http://127.0.0.1:${previewPort}/a/${id}/_api/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          t: token,
          baseVersion: 4,
          html: '<!doctype html><html><body>v5 via self-publish</body></html>',
        }),
      });
      assert.equal(selfOk.status, 200);
      assert.equal(((await selfOk.json()) as { version: number }).version, 5);
    } finally {
      previewServer.close();
    }
  } finally {
    service.db.closeAll();
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('MED-02: restoreVersion swaps via temp backup and rolls back cleanly if rename into finalDir fails', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-med02-restore-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const v1 = await store.publishAsync({
      title: 'Atomic Restore',
      html: '<!doctype html><html><body>version-1-good</body></html>',
    });
    const id = v1.artifact.id;
    await store.publishAsync({
      id,
      baseVersion: 1,
      html: '<!doctype html><html><body>version-2-bad</body></html>',
    });

    // Simulate a pre-existing v3 directory on disk (e.g. partial prior artifact dir)
    const artDir = store.getArtifactDir(id)!;
    const finalV3Dir = join(artDir, 'v3');
    mkdirSync(finalV3Dir, { recursive: true });
    writeFileSync(join(finalV3Dir, 'index.html'), 'sentinel-preexisting-v3', 'utf8');
    const finalV3Real = realpathSync(finalV3Dir);

    // Inject failure on the second rename (stageDir -> finalDir) AFTER finalDir -> backupDir succeeds
    const fsCjs = createRequire(import.meta.url)('node:fs') as typeof FsTypes;
    const origRenameSync = fsCjs.renameSync;
    let backupMoved = false;
    let injectedFailure = false;
    fsCjs.renameSync = ((oldPath: FsTypes.PathLike, newPath: FsTypes.PathLike) => {
      const src = String(oldPath);
      const dst = String(newPath);
      if ((src === finalV3Dir || src === finalV3Real) && dst.includes('.v3-backup-')) {
        backupMoved = true;
        return origRenameSync(oldPath, newPath);
      }
      if (backupMoved && !injectedFailure && (dst === finalV3Dir || dst === finalV3Real)) {
        injectedFailure = true;
        throw Object.assign(new Error('Simulated EIO during swap into finalDir'), { code: 'EIO' });
      }
      return origRenameSync(oldPath, newPath);
    }) as typeof FsTypes.renameSync;
    syncBuiltinESMExports();

    try {
      assert.throws(() => store.restoreVersion(id, 1, { agent: 'user' }), /Simulated EIO during swap/);
    } finally {
      fsCjs.renameSync = origRenameSync;
      syncBuiltinESMExports();
    }

    assert.equal(backupMoved, true, 'Expected existing finalDir to be moved to temp backup instead of rmSync');
    assert.equal(injectedFailure, true, 'Expected swap failure to have been injected');
    assert.equal(existsSync(finalV3Dir), true, 'finalDir MUST NEVER be left missing after failed swap');
    assert.equal(
      readFileSync(join(finalV3Dir, 'index.html'), 'utf8'),
      'sentinel-preexisting-v3',
      'finalDir contents MUST be rolled back intact from backupDir',
    );
    const leakedTempDirs = readdirSync(artDir).filter((name) => name.startsWith('.v3-'));
    assert.deepEqual(leakedTempDirs, [], `Expected zero leaked staging/backup dirs, got: ${leakedTempDirs.join(', ')}`);

    // Subsequent restore without injected failure swaps cleanly and removes backupDir
    const restored = store.restoreVersion(id, 1, { agent: 'user' });
    assert.equal(restored.version.n, 3);
    assert.match(readFileSync(join(finalV3Dir, 'index.html'), 'utf8'), /version-1-good/);
    assert.deepEqual(
      readdirSync(artDir).filter((name) => name.startsWith('.v3-')),
      [],
    );
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('MED-03: artifact-runtime-client reconnects SSE unconditionally with exponential backoff, advances version, and enforces strict parent postMessage origin', async () => {
  // 1. Static check: injected runtime MUST contain zero wildcard "*" postMessage targets
  const injectedHtml = injectArtifactRuntime('<!doctype html><html><head></head><body></body></html>', {
    artifactId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
    version: 1,
    apiBase: '/a/aaaaaaaaaaaaaaaaaaaaaaaaaa/_api',
    pageToken: 'tok-123',
    capabilities: { artifact: {} },
    theme: 'dark',
  });
  const scriptSrc = extractInjectedScript(injectedHtml);
  assert.equal(
    /postMessage\s*\([\s\S]*?["']\*["']\s*\)/.test(scriptSrc),
    false,
    'Injected runtime must never call postMessage(..., "*")',
  );

  // 2. Zero listeners registered: SSE still connects, reconnects with exponential backoff, advances version, and stops on pagehide
  const h1 = createRuntimeHarness({
    referrer: 'http://127.0.0.1:1108/console',
    locationOrigin: 'http://aaaaaaaaaaaaaaaaaaaaaaaaaa.a.localhost:49210',
    version: 1,
  });

  // Initial hi0-artifact-ready uses strict referrer origin (never "*")
  assert.equal(h1.postedMessages.length >= 1, true);
  assert.deepEqual(h1.postedMessages[0], {
    data: { type: 'hi0-artifact-ready', artifactId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa', version: 1 },
    targetOrigin: 'http://127.0.0.1:1108',
  });

  // SSE starts unconditionally even with zero dbListeners/versionListeners
  assert.equal(h1.eventSources.length, 1);
  assert.match(h1.eventSources[0]!.url, /[?&]v=1(?:&|$)/);

  // Trigger two consecutive errors -> exponential backoff (1000ms -> 2000ms)
  h1.eventSources[0]!.onerror?.();
  assert.equal(h1.eventSources[0]!.closed, true);
  const reconnectTimer1 = h1.timers.find((t) => !t.cleared && t.delay >= 1000);
  assert.ok(reconnectTimer1, 'Expected first SSE reconnect timer even with zero listeners');
  assert.equal(reconnectTimer1.delay, 1000);
  reconnectTimer1.fn();

  assert.equal(h1.eventSources.length, 2);
  h1.eventSources[1]!.onerror?.();
  const reconnectTimer2 = h1.timers.find((t) => t !== reconnectTimer1 && !t.cleared && t.delay >= 1000);
  assert.ok(reconnectTimer2, 'Expected second SSE reconnect timer');
  assert.equal(reconnectTimer2.delay, 2000);
  reconnectTimer2.fn();

  assert.equal(h1.eventSources.length, 3);
  // Successful open resets backoff; version update advances CFG.version / lastSeenVersion
  h1.eventSources[2]!.onopen?.();
  h1.eventSources[2]!.onmessage?.({ data: JSON.stringify({ version: 2 }) });

  const versionMsgs = h1.postedMessages.filter(
    (m) => (m.data as { type?: string }).type === 'hi0-artifact-version-updated',
  );
  assert.equal(versionMsgs.length, 1);
  assert.deepEqual(versionMsgs[0], {
    data: { type: 'hi0-artifact-version-updated', artifactId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa', version: 2 },
    targetOrigin: 'http://127.0.0.1:1108',
  });
  assert.equal(((h1.windowObj.hi0 as { hot: { version: number } }).hot).version, 2);

  // Duplicate v=2 notification must NOT replay
  h1.eventSources[2]!.onmessage?.({ data: JSON.stringify({ version: 2 }) });
  assert.equal(
    h1.postedMessages.filter((m) => (m.data as { type?: string }).type === 'hi0-artifact-version-updated').length,
    1,
  );

  // Disconnect after open -> backoff resets to 1000ms AND reconnected EventSource carries v=2 (not stale v=1!)
  h1.eventSources[2]!.onerror?.();
  const reconnectTimer3 = h1.timers[h1.timers.length - 1]!;
  assert.equal(reconnectTimer3.delay, 1000);
  reconnectTimer3.fn();
  assert.equal(h1.eventSources.length, 4);
  assert.match(h1.eventSources[3]!.url, /[?&]v=2(?:&|$)/);

  // Self-publish forwards updated baseVersion: 2 and advances version on response
  const artCap = await (h1.windowObj.hi0 as { use: (cap: string) => Promise<{ publish: (html: string) => Promise<{ version: number }> }> }).use('artifact');
  await artCap.publish('<html><body>v3</body></html>');
  assert.equal(h1.fetchCalls.length, 1);
  assert.equal(JSON.parse(h1.fetchCalls[0]!.init!.body!).baseVersion, 2);

  // pagehide closes SSE and stops any reconnects
  h1.fireWindowEvent('pagehide', {});
  assert.equal(h1.eventSources[3]!.closed, true);
  h1.eventSources[3]!.onerror?.();
  assert.equal(h1.eventSources.length, 4);

  // 3. Untrusted external referrer is rejected; falls back to window.location.origin (never evil origin or "*")
  const hEvil = createRuntimeHarness({
    referrer: 'https://evil.example/phish',
    locationOrigin: 'http://aaaaaaaaaaaaaaaaaaaaaaaaaa.a.localhost:49210',
  });
  assert.equal(hEvil.postedMessages.length, 1);
  assert.equal(hEvil.postedMessages[0]!.targetOrigin, 'http://aaaaaaaaaaaaaaaaaaaaaaaaaa.a.localhost:49210');

  // 4. Opaque null origin with empty referrer fails closed (does not call postMessage at all)
  const hOpaque = createRuntimeHarness({
    referrer: '',
    locationOrigin: 'null',
  });
  assert.equal(hOpaque.postedMessages.length, 0);
});

test('MED-03: Hub rejects ?sessionToken= on standard /api/* HTTP endpoints while preserving headers, SSE, WS, and /?sessionToken= handoff', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-med03-api-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  try {
    const qs = `sessionToken=${encodeURIComponent(hub.sessionToken)}`;

    // 1. Standard /api/* HTTP endpoints MUST reject ?sessionToken= with 401
    for (const path of ['/api/managed/status', '/api/artifacts', '/api/control/state']) {
      const res = await fetch(`${hub.url}${path}?${qs}`);
      assert.equal(res.status, 401, `Expected 401 for GET ${path}?sessionToken=...`);
    }
    const postApiRes = await fetch(`${hub.url}/api/artifacts?${qs}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Should Fail', html: '<html><body>no</body></html>' }),
    });
    assert.equal(postApiRes.status, 401, 'Expected 401 for POST /api/artifacts?sessionToken=...');

    // POST to an SSE route with ?sessionToken= must also be rejected (only GET EventSource allowed)
    const postSseRes = await fetch(`${hub.url}/api/managed/events?${qs}`, { method: 'POST' });
    assert.equal(postSseRes.status, 401);

    // 2. Header auth still works on /api/*
    const hdrRes = await fetch(`${hub.url}/api/managed/status`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(hdrRes.status, 200);

    // 3. Explicit SSE EventSource endpoints still accept GET ?sessionToken=
    for (const ssePath of ['/api/managed/events', '/api/managed/desktop/events']) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(`${hub.url}${ssePath}?${qs}`, (res) => {
          const code = res.statusCode ?? 0;
          res.destroy();
          resolve(code);
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 200, `Expected 200 for SSE GET ${ssePath}?sessionToken=...`);
    }

    // 4. WebSocket upgrades still accept ?sessionToken=
    const ws = new WebSocket(`${hub.url.replace(/^http/, 'ws')}/ws/control?${qs}`, {
      headers: { Origin: hub.url },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.close();

    // 5. One-time native-shell cookie handoff GET /?sessionToken= still issues 302 + HttpOnly cookie
    const handoff = await fetch(`${hub.url}/?${qs}`, { redirect: 'manual' });
    assert.equal(handoff.status, 302);
    assert.equal(handoff.headers.get('location'), '/');
    assert.match(handoff.headers.get('set-cookie') ?? '', /hi0_session=/);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Post-merge polish: bare *.devport.localhost omnibar alias normalizes to http://', () => {
  const allowDevPort = {
    isAllowedLoopbackUrl: (u: URL) =>
      u.protocol === 'http:' && u.hostname.endsWith('.devport.localhost') && u.port === '1108',
  };
  assert.deepEqual(normalizeHostBrowserUserUrl('myapp.devport.localhost:1108/app', allowDevPort), {
    ok: true,
    url: 'http://myapp.devport.localhost:1108/app',
  });
  assert.equal(normalizeHostBrowserUserUrl('myapp.hi0.localhost:1108/app', allowDevPort).ok, false);
});
