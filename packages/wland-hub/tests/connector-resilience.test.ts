import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import {
  ConnectorHttpError,
  createConnectorSubsystem,
  fetchWithConnectorTimeout,
  GitHubAppConnector,
  HostConnectorVault,
  SlackSocketConnector,
  TelegramPollingConnector,
} from '../src/connectors/index.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-connector-resilience-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function makeVault(prefix: string): HostConnectorVault {
  return new HostConnectorVault({
    dataDir: makeTempDir(prefix),
    masterKey: randomBytes(32),
  });
}

function makeRsaPem(): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return privateKey;
}

function makeAbortAwareHangFetch(
  onAbort?: (signal: AbortSignal) => void,
): typeof fetch {
  return ((_input: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted) {
        onAbort?.(sig);
        reject(sig.reason ?? new Error('aborted'));
        return;
      }
      sig?.addEventListener(
        'abort',
        () => {
          onAbort?.(sig);
          reject(sig.reason ?? new Error('aborted'));
        },
        { once: true },
      );
    })) as typeof fetch;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
}

async function startWsServer(): Promise<{ wss: WebSocketServer; wsUrl: string }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close(() => resolve());
      }),
  );
  return { wss, wsUrl: `ws://127.0.0.1:${addr.port}` };
}

async function startStalledUpgradeServer(): Promise<{ server: HttpServer; wsUrl: string }> {
  const upgradeSockets = new Set<import('node:stream').Duplex>();
  const server = createHttpServer((_req, _res) => {
    // Intentionally never respond
  });
  server.on('upgrade', (_req, socket) => {
    // Intentionally stall WebSocket upgrade handshake without replying
    upgradeSockets.add(socket);
    socket.once('close', () => upgradeSockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const sock of upgradeSockets) {
          sock.destroy();
        }
        upgradeSockets.clear();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return { server, wsUrl: `ws://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Connector timeout helper and resilient reconnect behavior', () => {
  it('fetchWithConnectorTimeout aborts hung requests with redacted 504 ConnectorHttpError and preserves caller AbortSignal', async () => {
    const sampleToken = 'xoxb-1234567890-1234567890123-SecretTokenValue123456';
    let abortedByTimeout = false;

    await assert.rejects(
      () =>
        fetchWithConnectorTimeout(
          makeAbortAwareHangFetch(() => {
            abortedByTimeout = true;
          }),
          'https://example.invalid/test',
          { method: 'GET' },
          {
            timeoutMs: 30,
            label: `Request with ${sampleToken}`,
            errorCode: 'TEST_TIMEOUT',
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ConnectorHttpError);
        assert.equal(err.code, 'TEST_TIMEOUT');
        assert.equal(err.statusCode, 504);
        assert.ok(!err.message.includes(sampleToken), 'secret token must be redacted');
        return true;
      },
    );
    assert.equal(abortedByTimeout, true);

    // Caller AbortSignal cancels immediately before the long fallback timeout
    const callerAc = new AbortController();
    const started = Date.now();
    setTimeout(() => callerAc.abort(new Error('caller cancelled')), 15);
    await assert.rejects(
      () =>
        fetchWithConnectorTimeout(
          makeAbortAwareHangFetch(),
          'https://example.invalid/cancel',
          { method: 'GET' },
          {
            timeoutMs: 5_000,
            signal: callerAc.signal,
            label: 'Cancellable request',
          },
        ),
      (err: unknown) => {
        assert.ok(!(err instanceof ConnectorHttpError), 'caller abort must not become 504 timeout');
        assert.match(err instanceof Error ? err.message : String(err), /caller cancelled/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 1_000, 'caller abort must return immediately');
  });

  it('aborts hung fetchImpl with 504 timeout across Slack, GitHub, and Telegram connectors while honoring caller AbortSignal', async () => {
    const sampleXapp = 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789';
    const sampleXoxb = 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd';
    const sampleTgToken = '7788990011:AAH_SecretTelegramBotToken_0123456789abcdef';

    // 1. Slack
    const slackVault = makeVault('slack-timeout');
    slackVault.setSlackConnection({
      allowedChannels: ['C12345'],
      secrets: { xappToken: sampleXapp, xoxbToken: sampleXoxb },
    });
    const slack = new SlackSocketConnector({
      vault: slackVault,
      fetchImpl: makeAbortAwareHangFetch(),
      httpTimeoutMs: 30,
    });
    closers.push(() => slack.close());

    await assert.rejects(
      () => slack.postThreadReply({ channel: 'C12345', text: 'hello' }),
      (err: unknown) => err instanceof ConnectorHttpError && err.statusCode === 504,
    );

    const slackCallerAc = new AbortController();
    setTimeout(() => slackCallerAc.abort(new Error('slack caller cancel')), 10);
    const slackLongTimeout = new SlackSocketConnector({
      vault: slackVault,
      fetchImpl: makeAbortAwareHangFetch(),
      httpTimeoutMs: 5_000,
    });
    closers.push(() => slackLongTimeout.close());
    await assert.rejects(
      () => slackLongTimeout.readThreadMessages({
        channel: 'C12345',
        threadTs: '1700000000.000100',
        signal: slackCallerAc.signal,
      }),
      /slack caller cancel/,
    );

    // 2. GitHub (including signal propagation from githubRepoFetch -> mintInstallationToken)
    const ghVault = makeVault('gh-timeout');
    ghVault.setGitHubConnection({
      appId: 42,
      appSlug: 'hi0-test',
      installationId: 99,
      allowedRepos: ['acme/demo'],
      secrets: { pem: makeRsaPem() },
    });
    const gh = new GitHubAppConnector({
      vault: ghVault,
      fetchImpl: makeAbortAwareHangFetch(),
      httpTimeoutMs: 30,
    });
    closers.push(async () => gh.close());

    await assert.rejects(
      () => gh.listInstallations(),
      (err: unknown) => err instanceof ConnectorHttpError && err.statusCode === 504,
    );

    const ghUrlsAborted: string[] = [];
    const ghCallerAc = new AbortController();
    setTimeout(() => ghCallerAc.abort(new Error('github caller cancel')), 15);
    const ghLongTimeout = new GitHubAppConnector({
      vault: ghVault,
      fetchImpl: ((url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              ghUrlsAborted.push(String(url));
              reject(init.signal?.reason ?? new Error('aborted'));
            },
            { once: true },
          );
        })) as typeof fetch,
      httpTimeoutMs: 5_000,
    });
    closers.push(async () => ghLongTimeout.close());
    await assert.rejects(
      () => ghLongTimeout.fetchIssueOrPrContext('acme/demo', 7, { signal: ghCallerAc.signal }),
      /github caller cancel/,
    );
    assert.ok(
      ghUrlsAborted.some((u) => u.includes('/access_tokens')),
      'githubRepoFetch must forward caller signal into mintInstallationToken',
    );

    // 3. Telegram
    const tgVault = makeVault('tg-timeout');
    tgVault.setTelegramConnection({
      botId: 7788990011,
      botUsername: 'hi0_test_bot',
      allowedChatIds: ['123456'],
      secrets: { botToken: sampleTgToken },
    });
    const tg = new TelegramPollingConnector({
      vault: tgVault,
      fetchImpl: makeAbortAwareHangFetch(),
      httpTimeoutMs: 30,
      pollTimeoutSec: 0,
    });
    closers.push(() => tg.close());

    await assert.rejects(
      () => tg.sendMessage({ chatId: '123456', text: 'hello' }),
      (err: unknown) => err instanceof ConnectorHttpError && err.statusCode === 504,
    );

    const tgCallerAc = new AbortController();
    setTimeout(() => tgCallerAc.abort(new Error('telegram caller cancel')), 10);
    const tgLongTimeout = new TelegramPollingConnector({
      vault: tgVault,
      fetchImpl: makeAbortAwareHangFetch(),
      httpTimeoutMs: 5_000,
      pollTimeoutSec: 0,
    });
    closers.push(() => tgLongTimeout.close());
    await assert.rejects(
      () => tgLongTimeout.verifyBotToken(undefined, tgCallerAc.signal),
      /telegram caller cancel/,
    );
  });

  it('SlackSocketConnector retries multiple consecutive failed apps.connections.open attempts with increasing backoff until succeeding', async () => {
    const { wsUrl } = await startWsServer();
    const vault = makeVault('slack-backoff');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      secrets: {
        xappToken: 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789',
        xoxbToken: 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd',
      },
    });

    const attemptTimes: number[] = [];
    const slack = new SlackSocketConnector({
      vault,
      autoReconnect: true,
      reconnectDelayMs: 30,
      reconnectMaxDelayMs: 500,
      reconnectJitterRatio: 0,
      fetchImpl: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith('/apps.connections.open')) {
          attemptTimes.push(Date.now());
          if (attemptTimes.length <= 3) {
            return new Response(JSON.stringify({ ok: false, error: 'service_unavailable' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ ok: true, url: wsUrl }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    closers.push(() => slack.close());

    // Initial boot attempt fails -> scheduleReconnect retries 3 times with backoff 30ms, 60ms, 120ms
    await assert.rejects(() => slack.connectSocketMode(), /service_unavailable/);
    slack.scheduleReconnect(new Error('service_unavailable'));

    await waitForCondition(() => slack.isSocketConnected(), 2_000);
    assert.equal(attemptTimes.length, 4, 'Expected 1 initial failure + 3 retries (4th succeeds)');

    const gap1 = attemptTimes[1]! - attemptTimes[0]!;
    const gap2 = attemptTimes[2]! - attemptTimes[1]!;
    const gap3 = attemptTimes[3]! - attemptTimes[2]!;
    assert.ok(gap2 > gap1, `Expected second backoff (${gap2}ms) > first backoff (${gap1}ms)`);
    assert.ok(gap3 > gap2, `Expected third backoff (${gap3}ms) > second backoff (${gap2}ms)`);
  });

  it('SlackSocketConnector times out a stalled WebSocket handshake, terminates the socket, and triggers reconnect scheduling', async () => {
    const stalled = await startStalledUpgradeServer();
    const healthy = await startWsServer();
    const vault = makeVault('slack-handshake-timeout');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      secrets: {
        xappToken: 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789',
        xoxbToken: 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd',
      },
    });

    let openCalls = 0;
    let firstSocketTerminated = false;
    const slack = new SlackSocketConnector({
      vault,
      autoReconnect: true,
      wsHandshakeTimeoutMs: 40,
      reconnectDelayMs: 25,
      reconnectJitterRatio: 0,
      createWebSocket: (url) => {
        const ws = new WebSocket(url);
        if (openCalls === 1) {
          const origTerminate = ws.terminate.bind(ws);
          ws.terminate = () => {
            firstSocketTerminated = true;
            return origTerminate();
          };
        }
        return ws;
      },
      fetchImpl: (async () => {
        openCalls += 1;
        const wsUrl = openCalls === 1 ? stalled.wsUrl : healthy.wsUrl;
        return new Response(JSON.stringify({ ok: true, url: wsUrl }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    closers.push(() => slack.close());

    await assert.rejects(
      () => slack.connectSocketMode(),
      (err: unknown) =>
        err instanceof ConnectorHttpError &&
        err.code === 'SLACK_WS_HANDSHAKE_TIMEOUT' &&
        err.statusCode === 504,
    );
    assert.equal(firstSocketTerminated, true, 'stalled handshake socket must be terminated');

    // Reconnect should have been scheduled automatically and succeed on the healthy server
    await waitForCondition(() => slack.isSocketConnected(), 2_000);
    assert.equal(openCalls, 2);
  });

  it('SlackSocketConnector handles post-open WebSocket error events without uncaught exceptions', async () => {
    const { wsUrl } = await startWsServer();
    const vault = makeVault('slack-post-open-error');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      secrets: {
        xappToken: 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789',
        xoxbToken: 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd',
      },
    });

    let capturedSocket: WebSocket | null = null;
    const slack = new SlackSocketConnector({
      vault,
      autoReconnect: false,
      createWebSocket: (url) => {
        capturedSocket = new WebSocket(url);
        return capturedSocket;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, url: wsUrl }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    closers.push(() => slack.close());

    await slack.connectSocketMode();
    assert.ok(capturedSocket, 'expected socket instance');
    assert.equal(slack.isSocketConnected(), true);

    // Emit multiple post-open 'error' events; with persistent listener none should throw uncaught
    assert.doesNotThrow(() => {
      capturedSocket!.emit('error', new Error('transient ECONNRESET #1'));
      capturedSocket!.emit('error', new Error('transient ECONNRESET #2'));
    });
  });

  it('SlackSocketConnector stops reconnect retries on permanent auth errors and on disconnect', async () => {
    const vault = makeVault('slack-stop-retries');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      secrets: {
        xappToken: 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789',
        xoxbToken: 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd',
      },
    });

    let openCalls = 0;
    const slack = new SlackSocketConnector({
      vault,
      autoReconnect: true,
      reconnectDelayMs: 20,
      reconnectJitterRatio: 0,
      fetchImpl: (async () => {
        openCalls += 1;
        return new Response(JSON.stringify({ ok: false, error: 'token_revoked' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    closers.push(() => slack.close());

    await assert.rejects(() => slack.connectSocketMode(), /token_revoked/);
    slack.scheduleReconnect(new Error('token_revoked'));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(openCalls, 1, 'permanent auth error token_revoked must not schedule retries');

    // Transient error followed by disconnectSocket must cancel scheduled retry immediately
    let transientCalls = 0;
    const slack2 = new SlackSocketConnector({
      vault,
      autoReconnect: true,
      reconnectDelayMs: 40,
      reconnectJitterRatio: 0,
      fetchImpl: (async () => {
        transientCalls += 1;
        return new Response(JSON.stringify({ ok: false, error: 'internal_error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    closers.push(() => slack2.close());

    slack2.scheduleReconnect(new Error('internal_error'));
    await slack2.disconnectSocket();
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(transientCalls, 0, 'disconnectSocket must cancel pending reconnect timer');
  });

  it('SlackSocketConnector absorbs late post-teardown error events after terminate and synchronous close throw', async () => {
    const { wsUrl } = await startWsServer();
    const vault = makeVault('slack-teardown-late-error');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      secrets: {
        xappToken: 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789',
        xoxbToken: 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd',
      },
    });

    // Case 1: socket.close() throws synchronously during teardown
    const throwingSockets: WebSocket[] = [];
    const slack1 = new SlackSocketConnector({
      vault,
      autoReconnect: false,
      createWebSocket: (url) => {
        const ws = new WebSocket(url);
        throwingSockets.push(ws);
        return ws;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, url: wsUrl }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    closers.push(() => slack1.close());

    await slack1.connectSocketMode();
    const throwingSocket = throwingSockets[0];
    assert.ok(throwingSocket);
    throwingSocket.close = () => {
      throw new Error('sync close failure');
    };
    await slack1.disconnectSocket();
    assert.doesNotThrow(() => {
      throwingSocket.emit('error', new Error('late async error after sync close throw'));
    });

    // Case 2: socket.close() hangs until 400ms fallbackTimer calls terminate()
    const stalledCloseSockets: WebSocket[] = [];
    let terminatedByFallback = false;
    const slack2 = new SlackSocketConnector({
      vault,
      autoReconnect: false,
      createWebSocket: (url) => {
        const ws = new WebSocket(url);
        stalledCloseSockets.push(ws);
        return ws;
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, url: wsUrl }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    closers.push(() => slack2.close());

    await slack2.connectSocketMode();
    const stalledCloseSocket = stalledCloseSockets[0];
    assert.ok(stalledCloseSocket);
    const origTerminate = stalledCloseSocket.terminate.bind(stalledCloseSocket);
    stalledCloseSocket.close = () => {
      // Simulate socket that ignores close() so fallbackTimer terminates it
    };
    stalledCloseSocket.terminate = () => {
      terminatedByFallback = true;
      return origTerminate();
    };
    await slack2.disconnectSocket();
    assert.equal(terminatedByFallback, true, 'fallback timer must terminate hung socket');
    assert.doesNotThrow(() => {
      stalledCloseSocket.emit('error', new Error('late async error after terminate'));
    });
  });

  it('SlackSocketConnector ignores stale close events from a previous socket generation during reconnect', async () => {
    const { wsUrl } = await startWsServer();
    const vault = makeVault('slack-stale-close-gen');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      secrets: {
        xappToken: 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789',
        xoxbToken: 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd',
      },
    });

    const sockets: WebSocket[] = [];
    let openCalls = 0;
    const slack = new SlackSocketConnector({
      vault,
      autoReconnect: true,
      reconnectDelayMs: 25,
      reconnectJitterRatio: 0,
      createWebSocket: (url) => {
        const ws = new WebSocket(url);
        sockets.push(ws);
        return ws;
      },
      fetchImpl: (async () => {
        openCalls += 1;
        return new Response(JSON.stringify({ ok: true, url: wsUrl }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    closers.push(() => slack.close());

    await slack.connectSocketMode();
    assert.equal(sockets.length, 1);
    const firstSocket = sockets[0]!;

    // Trigger a manual reconnect (generation 2); firstSocket is torn down while this.closing is false.
    await slack.connectSocketMode();
    assert.equal(sockets.length, 2);
    assert.equal(openCalls, 2);
    assert.equal(slack.isSocketConnected(), true);

    // Emit a late stale close event on the old socket; it must not drop runtime state or schedule a 3rd connect.
    firstSocket.emit('close', 1006, Buffer.alloc(0));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(openCalls, 2, 'stale close event must not schedule competing reconnect');
    assert.equal(slack.isSocketConnected(), true, 'active generation must remain connected');
  });

  it('SlackSocketConnector propagates pre-open permanent auth error to close handler and stops reconnect retries', async () => {
    const { wsUrl } = await startWsServer();
    const vault = makeVault('slack-preopen-auth-error');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      secrets: {
        xappToken: 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789',
        xoxbToken: 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd',
      },
    });

    let openCalls = 0;
    const slack = new SlackSocketConnector({
      vault,
      autoReconnect: true,
      reconnectDelayMs: 20,
      reconnectJitterRatio: 0,
      createWebSocket: () => {
        // Fake pre-open failure that emits a permanent auth error followed by close
        const ws = Object.assign(new EventEmitter(), {
          readyState: WebSocket.CONNECTING as number,
          close() {
            this.readyState = WebSocket.CLOSED;
          },
          terminate() {
            this.readyState = WebSocket.CLOSED;
          },
        }) as unknown as WebSocket;
        queueMicrotask(() => {
          ws.emit('error', new Error('Unexpected server response: token_revoked'));
          ws.emit('close', 1006, Buffer.alloc(0));
        });
        return ws;
      },
      fetchImpl: (async () => {
        openCalls += 1;
        return new Response(JSON.stringify({ ok: true, url: wsUrl }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    closers.push(() => slack.close());

    await assert.rejects(() => slack.connectSocketMode(), /token_revoked/);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(openCalls, 1, 'permanent pre-open auth error must prevent reconnect scheduling');
  });

  it('SlackSocketConnector aborts a stalled WebSocket handshake immediately via AbortSignal without scheduling reconnect', async () => {
    const stalled = await startStalledUpgradeServer();
    const healthy = await startWsServer();
    const vault = makeVault('slack-handshake-abort');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      secrets: {
        xappToken: 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789',
        xoxbToken: 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd',
      },
    });

    let openCalls = 0;
    let terminated = false;
    const stalledSockets: WebSocket[] = [];
    const slack = new SlackSocketConnector({
      vault,
      autoReconnect: true,
      wsHandshakeTimeoutMs: 5_000,
      reconnectDelayMs: 25,
      reconnectJitterRatio: 0,
      createWebSocket: (url) => {
        const ws = new WebSocket(url);
        if (openCalls === 1) {
          stalledSockets.push(ws);
          const origTerminate = ws.terminate.bind(ws);
          ws.terminate = () => {
            terminated = true;
            return origTerminate();
          };
        }
        return ws;
      },
      fetchImpl: (async () => {
        openCalls += 1;
        const url = openCalls === 1 ? stalled.wsUrl : healthy.wsUrl;
        return new Response(JSON.stringify({ ok: true, url }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    closers.push(() => slack.close());

    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort(new Error('caller cancelled handshake')), 25);

    await assert.rejects(
      () => slack.connectSocketMode(ac.signal),
      (err: unknown) =>
        err instanceof ConnectorHttpError &&
        err.code === 'SLACK_SOCKET_ABORTED' &&
        err.statusCode === 499,
    );
    assert.ok(Date.now() - started < 1_000, 'handshake abort must return immediately');
    assert.equal(terminated, true, 'aborted handshake socket must be terminated');
    const stalledSocket = stalledSockets[0];
    assert.ok(stalledSocket);
    assert.doesNotThrow(() => {
      stalledSocket.emit('error', new Error('late async error after handshake abort'));
    });

    // Wait past reconnectDelayMs to confirm abort did not schedule a reconnect
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(openCalls, 1, 'aborted handshake must not schedule reconnect');

    // Verify normal handshake removes abort listener on long-lived signal
    const longLivedAc = new AbortController();
    let removeCalls = 0;
    const origRemove = longLivedAc.signal.removeEventListener.bind(longLivedAc.signal);
    longLivedAc.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
      removeCalls += 1;
      return origRemove(...args);
    }) as AbortSignal['removeEventListener'];

    await slack.connectSocketMode(longLivedAc.signal);
    assert.equal(slack.isSocketConnected(), true);
    assert.ok(removeCalls >= 1, 'abort listener must be cleaned up after handshake settles');
  });

  it('createConnectorSubsystem schedules Slack reconnect retries when boot-time connectSocketMode fails', async () => {
    const { wsUrl } = await startWsServer();
    const dataDir = makeTempDir('boot-slack-retry');
    const masterKey = randomBytes(32);

    // Pre-populate vault with Slack credentials
    const seedVault = new HostConnectorVault({ dataDir, masterKey });
    seedVault.setSlackConnection({
      botUserId: 'U_BOOT_BOT',
      secrets: {
        xappToken: 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789',
        xoxbToken: 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd',
      },
    });

    let openAttempts = 0;
    const subsystem = createConnectorSubsystem({
      dataDir,
      masterKey,
      autoConnectSlackOnBoot: true,
      slackReconnectDelayMs: 25,
      slackReconnectJitterRatio: 0,
      fetchImpl: (async () => {
        openAttempts += 1;
        if (openAttempts === 1) {
          return new Response(JSON.stringify({ ok: false, error: 'temporary_outage' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true, url: wsUrl }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    closers.push(() => subsystem.close());

    await waitForCondition(() => subsystem.slack.isSocketConnected(), 2_000);
    assert.equal(openAttempts, 2, 'boot-time failure must schedule retry and connect on 2nd attempt');
  });

  it('GitHubAppConnector.startPoller skips overlapping ticks while a poll is pending and aborts cleanly on stopPoller', async () => {
    const vault = makeVault('gh-poller-overlap');
    vault.setGitHubConnection({
      appId: 101,
      appSlug: 'hi0-bot',
      installationId: 500,
      allowedRepos: [],
      secrets: { pem: makeRsaPem() },
    });

    let pollRequestsStarted = 0;
    let abortedOnStop = false;
    let releaseFirstPoll: (() => void) | null = null;

    const gh = new GitHubAppConnector({
      vault,
      httpTimeoutMs: 5_000,
      fetchImpl: ((_input: unknown, init?: RequestInit) => {
        pollRequestsStarted += 1;
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortedOnStop = true;
              reject(init.signal?.reason ?? new Error('aborted'));
            },
            { once: true },
          );
          if (pollRequestsStarted === 1) {
            releaseFirstPoll = () => {
              resolve(
                new Response(JSON.stringify([]), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json', etag: '"etag-1"' },
                }),
              );
            };
          }
        });
      }) as typeof fetch,
    });
    closers.push(async () => gh.close());

    gh.startPoller(20);
    // Wait long enough for 4+ ticks while the first request is still pending
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(pollRequestsStarted, 1, 'overlapping ticks must be skipped while first poll is pending');

    // Complete first poll -> next tick should start a second poll
    releaseFirstPoll!();
    await waitForCondition(() => pollRequestsStarted === 2, 1_000);

    // Calling stopPoller() must abort the active in-flight second poll
    gh.stopPoller();
    await waitForCondition(() => abortedOnStop, 1_000);
    assert.equal(abortedOnStop, true);
  });

  it('TelegramPollingConnector.startPolling recovers from a stalled getUpdates call and resumes polling', async () => {
    const vault = makeVault('tg-stalled-recovery');
    vault.setTelegramConnection({
      botId: 7788990011,
      botUsername: 'hi0_test_bot',
      allowedChatIds: ['123456'],
      secrets: { botToken: '7788990011:AAH_SecretTelegramBotToken_0123456789abcdef' },
    });

    let getUpdatesCalls = 0;
    let receivedText = '';

    const tg = new TelegramPollingConnector({
      vault,
      pollTimeoutSec: 0,
      httpTimeoutMs: 40,
      backoffInitialMs: 25,
      onInboundTask: async (task) => {
        receivedText = task.text;
      },
      fetchImpl: ((input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/getUpdates')) {
          getUpdatesCalls += 1;
          if (getUpdatesCalls === 1) {
            // First poll stalls until aborted by connector timeout budget
            return makeAbortAwareHangFetch()(input as RequestInfo, init);
          }
          if (getUpdatesCalls === 2) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  ok: true,
                  result: [
                    {
                      update_id: 10,
                      message: {
                        message_id: 55,
                        from: { id: 999, is_bot: false, username: 'alice' },
                        chat: { id: 123456, type: 'private' },
                        text: 'recovered after stall',
                      },
                    },
                  ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              ),
            );
          }
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true, result: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }));
      }) as typeof fetch,
    });
    closers.push(() => tg.close());

    tg.startPolling();
    await waitForCondition(() => receivedText === 'recovered after stall', 2_000);
    assert.ok(getUpdatesCalls >= 2, 'polling loop must recover after stalled getUpdates timeout');
    await tg.stopPolling();
  });
});
