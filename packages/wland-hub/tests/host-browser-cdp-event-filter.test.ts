import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  HOST_BROWSER_HANDLED_CDP_EVENT_METHODS,
  shouldDropIgnoredRawCdpEventFrame,
} from '../src/host-browser-cdp-filter.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';

interface CdpSentRecord {
  id: number;
  method: string;
  sessionId?: string;
  params?: Record<string, unknown>;
}

const nativeJsonParse = JSON.parse;

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function createMockHostBrowser() {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-cdp-filter-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as AddressInfo).port;

  const cdpSent: CdpSentRecord[] = [];
  let activeSocket: WsSocket | null = null;
  let targetCounter = 0;

  wss.on('connection', (ws) => {
    activeSocket = ws;
    ws.on('message', (raw) => {
      const msg = nativeJsonParse(raw.toString('utf8')) as CdpSentRecord;
      cdpSent.push(msg);

      if (msg.method === 'Target.getTargets') {
        const infos = [];
        for (let i = 1; i <= Math.max(1, targetCounter); i += 1) {
          infos.push({
            targetId: `T${i}`,
            type: 'page',
            title: `Tab ${i}`,
            url: 'https://example.com/',
          });
        }
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: infos } }));
        return;
      }
      if (msg.method === 'Target.createTarget') {
        targetCounter += 1;
        const tid = `T${targetCounter}`;
        const sid = `S${targetCounter}`;
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: sid,
              targetInfo: {
                targetId: tid,
                type: 'page',
                title: `Tab ${targetCounter}`,
                url: String(msg.params?.url ?? 'https://example.com/'),
                attached: true,
              },
              waitingForDebugger: false,
            },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? 'T1');
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `S-${tid}` } }));
        return;
      }
      if (msg.method === 'Page.getNavigationHistory') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              currentIndex: 0,
              entries: [{ id: 1, url: 'https://example.com/', title: 'Tab 1' }],
            },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    viewport: { width: 1280, height: 800, dpr: 1 },
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => {
      targetCounter = 1;
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 42002,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => true,
        stop: async () => undefined,
        onExit: () => () => undefined,
      };
    },
  });

  return {
    root,
    wss,
    cdpSent,
    getSocket: () => activeSocket,
    mgr,
    cleanup: async () => {
      await mgr.stop();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('HOST_BROWSER_HANDLED_CDP_EVENT_METHODS stays synchronized with every case in HostBrowserManager.handleCdpEvent', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const managerSource = readFileSync(join(here, '../src/host-browser-manager.ts'), 'utf8');
  const startIdx = managerSource.indexOf('private handleCdpEvent(');
  assert.ok(startIdx >= 0, 'Expected handleCdpEvent in host-browser-manager.ts');
  const nextMethodIdx = managerSource.indexOf('private neutralizeForbiddenTarget(', startIdx);
  assert.ok(nextMethodIdx > startIdx, 'Expected neutralizeForbiddenTarget after handleCdpEvent');

  const handleCdpEventBody = managerSource.slice(startIdx, nextMethodIdx);
  const caseMethods = [...handleCdpEventBody.matchAll(/^\s*case\s+'([^']+)'\s*:/gm)].map(
    (m) => m[1]!,
  );

  assert.equal(caseMethods.length, 22, 'Expected exactly 22 handled CDP event cases');
  assert.equal(
    new Set(HOST_BROWSER_HANDLED_CDP_EVENT_METHODS).size,
    HOST_BROWSER_HANDLED_CDP_EVENT_METHODS.length,
    'Allowlist must not contain duplicates',
  );
  assert.deepEqual(
    [...HOST_BROWSER_HANDLED_CDP_EVENT_METHODS].sort(),
    [...new Set(caseMethods)].sort(),
    'HOST_BROWSER_HANDLED_CDP_EVENT_METHODS must match handleCdpEvent switch cases exactly',
  );
});

test('shouldDropIgnoredRawCdpEventFrame drops ignored leading-method Buffers and passes all allowlisted methods and edge cases', () => {
  // All 22 allowlisted methods must never be dropped
  for (const method of HOST_BROWSER_HANDLED_CDP_EVENT_METHODS) {
    const compact = Buffer.from(JSON.stringify({ method, params: {}, sessionId: 'S1' }), 'utf8');
    assert.equal(
      shouldDropIgnoredRawCdpEventFrame(compact),
      false,
      `Allowlisted method ${method} must pass pre-filter`,
    );
    const spaced = Buffer.from(`{ "method" : "${method}" , "params" : {} }`, 'utf8');
    assert.equal(
      shouldDropIgnoredRawCdpEventFrame(spaced),
      false,
      `Whitespace-padded allowlisted method ${method} must pass pre-filter`,
    );
  }

  // Ignored methods in standard leading-"method" layout must be dropped
  const ignoredMethods = [
    'Network.dataReceived',
    'Network.requestWillBeSentExtraInfo',
    'Network.responseReceivedExtraInfo',
    'Network.loadingFinished',
    'Network.resourceChangedPriority',
    'DOM.documentUpdated',
    'Page.domContentEventFired',
    'Runtime.executionContextCreated',
  ];
  for (const method of ignoredMethods) {
    assert.equal(
      shouldDropIgnoredRawCdpEventFrame(
        Buffer.from(JSON.stringify({ method, params: { requestId: '1' }, sessionId: 'S1' }), 'utf8'),
      ),
      true,
      `Ignored method ${method} must be dropped`,
    );
    assert.equal(
      shouldDropIgnoredRawCdpEventFrame(Buffer.from(JSON.stringify({ method }), 'utf8')),
      true,
      `Ignored method ${method} without params must be dropped`,
    );
  }

  // id-keyed command responses must fall through
  assert.equal(
    shouldDropIgnoredRawCdpEventFrame(Buffer.from(JSON.stringify({ id: 1, result: {} }), 'utf8')),
    false,
  );
  assert.equal(
    shouldDropIgnoredRawCdpEventFrame(
      Buffer.from(JSON.stringify({ id: 2, error: { code: -32000, message: 'err' } }), 'utf8'),
    ),
    false,
  );

  // Non-Buffer frames (Buffer[], ArrayBuffer, string) must always fall through
  const ignoredRaw = JSON.stringify({ method: 'Network.dataReceived', params: {} });
  const ignoredBuf = Buffer.from(ignoredRaw, 'utf8');
  assert.equal(
    shouldDropIgnoredRawCdpEventFrame([ignoredBuf.subarray(0, 12), ignoredBuf.subarray(12)]),
    false,
    'Multi-chunk Buffer[] frame must fall through',
  );
  const ab = ignoredBuf.buffer.slice(ignoredBuf.byteOffset, ignoredBuf.byteOffset + ignoredBuf.byteLength);
  assert.equal(shouldDropIgnoredRawCdpEventFrame(ab), false, 'ArrayBuffer frame must fall through');
  assert.equal(shouldDropIgnoredRawCdpEventFrame(ignoredRaw), false, 'string frame must fall through');

  // Non-standard key ordering must fall through
  assert.equal(
    shouldDropIgnoredRawCdpEventFrame(
      Buffer.from(JSON.stringify({ params: {}, method: 'Network.dataReceived' }), 'utf8'),
    ),
    false,
  );
  assert.equal(
    shouldDropIgnoredRawCdpEventFrame(
      Buffer.from(JSON.stringify({ sessionId: 'S1', method: 'Network.loadingFinished', params: {} }), 'utf8'),
    ),
    false,
  );

  // Escaped method name must fall through
  assert.equal(
    shouldDropIgnoredRawCdpEventFrame(
      Buffer.from('{"method":"Network.data\\u0052eceived","params":{}}', 'utf8'),
    ),
    false,
  );

  // Non-object JSON, leading whitespace, and method names extending beyond 96 bytes must fall through
  assert.equal(shouldDropIgnoredRawCdpEventFrame(Buffer.from('[1,2,3]', 'utf8')), false);
  assert.equal(shouldDropIgnoredRawCdpEventFrame(Buffer.from('"not-an-object"', 'utf8')), false);
  assert.equal(
    shouldDropIgnoredRawCdpEventFrame(Buffer.from(' {"method":"Network.dataReceived"}', 'utf8')),
    false,
  );
  assert.equal(
    shouldDropIgnoredRawCdpEventFrame(
      Buffer.from(JSON.stringify({ method: `Domain.${'x'.repeat(100)}`, params: {} }), 'utf8'),
    ),
    false,
  );
});

test('installTargetSecurityFence sends Network.enable with zero buffer limits', async () => {
  const harness = await createMockHostBrowser();
  try {
    await harness.mgr.newTab('https://example.com/');
    await waitFor(() => harness.cdpSent.some((c) => c.method === 'Network.enable'));

    const networkEnableCalls = harness.cdpSent.filter((c) => c.method === 'Network.enable');
    assert.ok(networkEnableCalls.length >= 1, 'Expected at least one Network.enable command');
    for (const cmd of networkEnableCalls) {
      assert.deepEqual(cmd.params, {
        maxPostDataSize: 0,
        maxTotalBufferSize: 0,
        maxResourceBufferSize: 0,
      });
    }
  } finally {
    await harness.cleanup();
  }
});

test('handleWsMessage skips JSON.parse for ignored CDP events while preserving all 22 handled events, id responses, non-Buffer frames, key orderings, and network diagnostics', async () => {
  const harness = await createMockHostBrowser();
  try {
    const tabsResp = await harness.mgr.newTab('https://example.com/');
    const targetId = tabsResp.activeTabId ?? tabsResp.tabs[0]!.targetId;
    const expectedSessionId = `S${targetId.replace(/^T/, '')}`;
    await waitFor(() =>
      harness.cdpSent.some(
        (c) => c.method === 'Network.enable' && c.sessionId === expectedSessionId,
      ),
    );

    const sessionId = expectedSessionId;
    const ws = harness.getSocket()!;
    assert.ok(ws, 'Expected active mock CDP WebSocket');

    const mgrInternal = harness.mgr as unknown as {
      handleWsMessage: (raw: Buffer | ArrayBuffer | Buffer[] | string) => void;
      handleCdpEvent: (method: string, params: Record<string, unknown>, sid?: string) => void;
    };

    const origJsonParse = JSON.parse;
    let parseCalls: string[] = [];
    const withParseSpy = async (fn: () => Promise<void> | void) => {
      parseCalls = [];
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        if (typeof args[0] === 'string') {
          parseCalls.push(args[0]);
        }
        return origJsonParse(...args);
      }) as typeof JSON.parse;
      try {
        await fn();
      } finally {
        JSON.parse = origJsonParse;
      }
    };

    // 1. Ignored Network.* events must skip JSON.parse completely
    const ignoredEvents = [
      { method: 'Network.dataReceived', params: { requestId: 'r1', dataLength: 4096 }, sessionId },
      {
        method: 'Network.requestWillBeSentExtraInfo',
        params: { requestId: 'r1', headers: { accept: '*/*' } },
        sessionId,
      },
      {
        method: 'Network.responseReceivedExtraInfo',
        params: { requestId: 'r1', statusCode: 200, headers: { 'content-type': 'application/json' } },
        sessionId,
      },
      { method: 'Network.loadingFinished', params: { requestId: 'r1', encodedDataLength: 4096 }, sessionId },
      {
        method: 'Network.resourceChangedPriority',
        params: { requestId: 'r1', newPriority: 'High' },
        sessionId,
      },
    ];

    await withParseSpy(async () => {
      for (const evt of ignoredEvents) {
        ws.send(JSON.stringify(evt));
      }
      // Send a trailing handled Network.requestWillBeSent as a synchronization barrier on the socket
      ws.send(
        JSON.stringify({
          method: 'Network.requestWillBeSent',
          params: {
            requestId: 'req-ok',
            type: 'Fetch',
            request: { url: 'https://example.com/api/data', method: 'GET' },
          },
          sessionId,
        }),
      );
      ws.send(
        JSON.stringify({
          method: 'Network.responseReceived',
          params: {
            requestId: 'req-ok',
            type: 'Fetch',
            response: { url: 'https://example.com/api/data', status: 200, statusText: 'OK' },
          },
          sessionId,
        }),
      );
      ws.send(
        JSON.stringify({
          method: 'Network.requestWillBeSent',
          params: {
            requestId: 'req-fail',
            type: 'XHR',
            request: { url: 'https://example.com/api/broken', method: 'POST' },
          },
          sessionId,
        }),
      );
      ws.send(
        JSON.stringify({
          method: 'Network.loadingFailed',
          params: {
            requestId: 'req-fail',
            type: 'XHR',
            errorText: 'net::ERR_CONNECTION_REFUSED',
          },
          sessionId,
        }),
      );

      await waitFor(() => harness.mgr.getNetworkLogs({ targetId }).entries.length >= 2);
    });

    for (const evt of ignoredEvents) {
      assert.equal(
        parseCalls.some((text) => text.includes(`"${evt.method}"`)),
        false,
        `Ignored event ${evt.method} must skip JSON.parse`,
      );
    }

    const netLogs = harness.mgr.getNetworkLogs({ targetId });
    assert.equal(netLogs.entries.length, 2);
    const okEntry = netLogs.entries.find((e) => e.requestId === 'req-ok');
    assert.ok(okEntry);
    assert.equal(okEntry.url, 'https://example.com/api/data');
    assert.equal(okEntry.method, 'GET');
    assert.equal(okEntry.status, 200);
    assert.equal(okEntry.statusText, 'OK');
    assert.equal(okEntry.resourceType, 'Fetch');
    assert.equal(okEntry.ok, true);

    const failEntry = netLogs.entries.find((e) => e.requestId === 'req-fail');
    assert.ok(failEntry);
    assert.equal(failEntry.url, 'https://example.com/api/broken');
    assert.equal(failEntry.method, 'POST');
    assert.equal(failEntry.resourceType, 'XHR');
    assert.equal(failEntry.failed, true);
    assert.equal(failEntry.errorText, 'net::ERR_CONNECTION_REFUSED');

    // 2. All 22 handled CDP event methods pass the pre-filter and invoke handleCdpEvent with zero false drops
    const dispatchedMethods: string[] = [];
    const origHandleCdpEvent = mgrInternal.handleCdpEvent.bind(harness.mgr);
    mgrInternal.handleCdpEvent = (method, params, sid) => {
      dispatchedMethods.push(method);
      if (method === 'Page.screencastFrame') return; // avoid needing JPEG payload here
      origHandleCdpEvent(method, params, sid);
    };
    try {
      await withParseSpy(() => {
        for (const method of HOST_BROWSER_HANDLED_CDP_EVENT_METHODS) {
          // Use minimal payload without screencast ackId so Page.screencastFrame also exercises
          // the post-screencast-precheck path through handleCdpEvent.
          const buf = Buffer.from(JSON.stringify({ method, params: {}, sessionId }), 'utf8');
          mgrInternal.handleWsMessage(buf);
        }
      });
    } finally {
      mgrInternal.handleCdpEvent = origHandleCdpEvent;
    }

    assert.deepEqual(
      dispatchedMethods,
      [...HOST_BROWSER_HANDLED_CDP_EVENT_METHODS],
      'Every one of the 22 allowlisted CDP events must pass the pre-filter and reach handleCdpEvent',
    );
    assert.equal(parseCalls.length, 22, 'All 22 allowlisted events must reach JSON.parse');

    // 3. id-keyed command responses, Buffer[] frames, ArrayBuffer frames, and non-standard key orderings
    //    must always fall through to JSON.parse
    await withParseSpy(() => {
      // id-keyed command response
      mgrInternal.handleWsMessage(Buffer.from(JSON.stringify({ id: 999999, result: { ok: true } }), 'utf8'));

      // Multi-chunk Buffer[] frame (even for an ignored method)
      const chunked = Buffer.from(JSON.stringify({ method: 'Network.dataReceived', params: {} }), 'utf8');
      mgrInternal.handleWsMessage([chunked.subarray(0, 10), chunked.subarray(10)]);

      // ArrayBuffer frame (even for an ignored method)
      const abBuf = Buffer.from(JSON.stringify({ method: 'Network.loadingFinished', params: {} }), 'utf8');
      const ab = abBuf.buffer.slice(abBuf.byteOffset, abBuf.byteOffset + abBuf.byteLength);
      mgrInternal.handleWsMessage(ab);

      // Non-standard key ordering (params before method)
      mgrInternal.handleWsMessage(
        Buffer.from(JSON.stringify({ params: {}, method: 'Network.resourceChangedPriority' }), 'utf8'),
      );
    });

    assert.equal(
      parseCalls.length,
      4,
      'id response, Buffer[], ArrayBuffer, and non-standard key ordering must all fall through to JSON.parse',
    );
  } finally {
    await harness.cleanup();
  }
});
