import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import {
  createConnectorSubsystem,
  GitHubAppConnector,
  HostConnectorVault,
  SlackSocketConnector,
  TelegramPollingConnector,
  type ConnectorErrorEvent,
  type ConnectorErrorReporter,
  type ConnectorRuntimeHealth,
} from '../src/connectors/index.js';
import type { ManagedAgentHost } from '../src/managed-agent-host.js';
import { createConnectorRouteController } from '../src/routes/connector-routes.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

const SAMPLE_XAPP = 'xapp-1-A0123456789-1760000000000-abcdef0123456789abcdef0123456789';
const SAMPLE_XOXB = 'xoxb-123456789012-1234567890123-abcdefghij1234567890abcd';
const SAMPLE_TG_TOKEN = '7788990011:AAH_SecretTelegramBotToken_0123456789abcdef';
const SAMPLE_GH_TOKEN = 'ghs_SecretGitHubInstallToken1234567890abcdef';

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-connector-telemetry-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function makeVault(prefix: string): { vault: HostConnectorVault; dataDir: string; masterKey: Buffer } {
  const dataDir = makeTempDir(prefix);
  const masterKey = randomBytes(32);
  const vault = new HostConnectorVault({ dataDir, masterKey });
  return { vault, dataDir, masterKey };
}

function makeRsaPem(): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return privateKey;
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

async function startWsServer(): Promise<{
  wss: WebSocketServer;
  wsUrl: string;
  getLatestClient: () => WebSocket | null;
}> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let latestClient: WebSocket | null = null;
  wss.on('connection', (client) => {
    latestClient = client;
  });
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
  return {
    wss,
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    getLatestClient: () => latestClient,
  };
}

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sendImpl: (data: string, cb?: (err?: Error) => void) => void;

  constructor(sendImpl: (data: string, cb?: (err?: Error) => void) => void) {
    super();
    this.sendImpl = sendImpl;
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.sendImpl(data, cb);
  }

  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  terminate(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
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

describe('Connector error telemetry and post-dispatch checkpointing', () => {
  it('SlackSocketConnector records dispatch and reply errors, redacts secrets, clears dedup keys on pre-handoff failure, and invokes default warning logger', async () => {
    const { wss, wsUrl, getLatestClient } = await startWsServer();
    const { vault } = makeVault('slack-dispatch');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      allowedChannels: ['C01ENG'],
      secrets: { xappToken: SAMPLE_XAPP, xoxbToken: SAMPLE_XOXB },
    });

    const recordedEvents: ConnectorErrorEvent[] = [];
    const onError: ConnectorErrorReporter = (ev) => {
      recordedEvents.push(ev);
    };

    let taskAttempts = 0;
    let shouldFailTask = true;
    let shouldFailReply = false;

    const slack = new SlackSocketConnector({
      vault,
      onError,
      onInboundTask: async (task) => {
        taskAttempts += 1;
        if (shouldFailTask) {
          throw new Error(`Downstream failure with token ${SAMPLE_XOXB}`);
        }
        return { replyText: `Ack: ${task.text}` };
      },
      fetchImpl: (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith('/apps.connections.open')) {
          return new Response(JSON.stringify({ ok: true, url: wsUrl }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/chat.postMessage')) {
          if (shouldFailReply) {
            return new Response(
              JSON.stringify({ ok: false, error: `channel_not_found ${SAMPLE_XAPP}` }),
              { status: 500, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ ok: true, channel: 'C01ENG', ts: '1700000001.000200' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    closers.push(() => slack.close());

    const clientConnected = new Promise<void>((resolve) => wss.once('connection', () => resolve()));
    await slack.connectSocketMode();
    await clientConnected;
    const serverClient = getLatestClient();
    assert.ok(serverClient);

    const frame = JSON.stringify({
      envelope_id: 'env_retry_1',
      type: 'events_api',
      payload: {
        event_id: 'EvRetry1',
        event: {
          type: 'app_mention',
          user: 'U_HUMAN',
          channel: 'C01ENG',
          ts: '1700000001.000100',
          text: '<@U_BOT> run diagnostics',
        },
      },
    });

    // 1. First delivery fails before handoff -> recorded, redacted, and dedup keys evicted
    serverClient.send(frame);
    await waitForCondition(() => recordedEvents.length === 1);

    const snapAfterDispatchErr = vault.getPublicSnapshot().slack;
    assert.equal(snapAfterDispatchErr.lastErrorCode, 'SLACK_DISPATCH_FAILED');
    assert.ok(snapAfterDispatchErr.lastError?.includes('Downstream failure'));
    assert.equal(snapAfterDispatchErr.lastError?.includes(SAMPLE_XOXB), false);
    assert.ok(typeof snapAfterDispatchErr.lastErrorAt === 'number');
    assert.equal(snapAfterDispatchErr.consecutiveErrors, 1);
    assert.equal(snapAfterDispatchErr.dispatchErrorCount, 1);
    assert.equal(slack.isSocketConnected(), true, 'WebSocket loop must stay healthy');

    // 2. Redelivering the exact same envelope_id + event_id succeeds now that dedup keys were cleared,
    //    but autoReply postThreadReply fails -> recorded, redacted, and dedup keys are NOT cleared.
    shouldFailTask = false;
    shouldFailReply = true;
    serverClient.send(frame);
    await waitForCondition(() => recordedEvents.length === 2);

    assert.equal(taskAttempts, 2, 'cleared dedup keys must allow redelivery after pre-handoff failure');
    const snapAfterReplyErr = vault.getPublicSnapshot().slack;
    assert.equal(snapAfterReplyErr.lastErrorCode, 'SLACK_API_ERROR');
    assert.equal(snapAfterReplyErr.lastError?.includes(SAMPLE_XAPP), false);
    assert.equal(snapAfterReplyErr.dispatchErrorCount, 2);

    // 3. Redelivering again after handoff succeeded must be deduplicated
    serverClient.send(frame);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(taskAttempts, 2, 'post-handoff reply failure must not re-run handed-off task');
  });

  it('SlackSocketConnector catches failing socket.send during ACK, records transport error, and schedules reconnect', async () => {
    const { vault } = makeVault('slack-ack-fail');
    vault.setSlackConnection({
      botUserId: 'U_BOT',
      secrets: { xappToken: SAMPLE_XAPP, xoxbToken: SAMPLE_XOXB },
    });

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    closers.push(async () => {
      console.warn = origWarn;
    });

    let openCount = 0;
    let createdSockets = 0;
    let firstFakeSocket: FakeWebSocket | null = null;

    const slack = new SlackSocketConnector({
      vault,
      autoReconnect: true,
      reconnectDelayMs: 25,
      reconnectJitterRatio: 0,
      fetchImpl: (async () => {
        openCount += 1;
        return new Response(JSON.stringify({ ok: true, url: `ws://mock.local/${openCount}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
      createWebSocket: () => {
        createdSockets += 1;
        const isFirst = createdSockets === 1;
        const sock = new FakeWebSocket((_data, cb) => {
          if (isFirst) {
            throw new Error(`WebSocket is not open (${SAMPLE_XAPP})`);
          }
          cb?.();
        });
        if (isFirst) {
          firstFakeSocket = sock;
        }
        queueMicrotask(() => sock.emit('open'));
        return sock as unknown as WebSocket;
      },
    });
    closers.push(() => slack.close());

    await slack.connectSocketMode();
    assert.ok(firstFakeSocket);
    assert.equal(slack.isSocketConnected(), true);

    // Deliver a frame while socket.send throws -> must not throw out of listener
    assert.doesNotThrow(() => {
      (firstFakeSocket as FakeWebSocket).emit(
        'message',
        JSON.stringify({
          envelope_id: 'env_broken_send',
          type: 'events_api',
          payload: { event_id: 'EvBroken1', event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1.1', text: 'hi' } },
        }),
      );
    });

    const snap = vault.getPublicSnapshot().slack;
    assert.equal(snap.lastErrorCode, 'SLACK_WS_ACK_FAILED');
    assert.ok(snap.lastError?.includes('WebSocket is not open'));
    assert.equal(snap.lastError?.includes(SAMPLE_XAPP), false);
    assert.ok(warnings.some((line) => line.includes('[hi0-connector:slack]') && !line.includes(SAMPLE_XAPP)));

    // Reconnect must be scheduled and open a second connection
    await waitForCondition(() => openCount >= 2 && createdSockets >= 2, 1_500);
    assert.equal(vault.getPublicSnapshot().slack.consecutiveErrors, 0, 'consecutiveErrors resets after reconnect open');
  });

  it('TelegramPollingConnector holds lastUpdateOffset on dispatch failure, retries on next poll, and records 401 polling stop', async () => {
    const { vault } = makeVault('tg-checkpoint');
    vault.setTelegramConnection({
      botId: 7788990011,
      botUsername: 'hi0_test_bot',
      allowedChatIds: ['123456'],
      secrets: { botToken: SAMPLE_TG_TOKEN },
    });

    const events: ConnectorErrorEvent[] = [];
    const processedTexts: string[] = [];
    let failUpdate11 = true;

    const makeUpdate = (id: number, text: string) => ({
      update_id: id,
      message: {
        message_id: id,
        from: { id: 999, is_bot: false, username: 'alice' },
        chat: { id: 123456, type: 'private' },
        text,
      },
    });

    let pollCall = 0;
    const offsetsSeen: number[] = [];

    const tg = new TelegramPollingConnector({
      vault,
      pollTimeoutSec: 0,
      backoffInitialMs: 25,
      onError: (ev) => events.push(ev),
      onInboundTask: async (task) => {
        if (task.updateId === 11 && failUpdate11) {
          throw new Error(`Agent host busy for ${SAMPLE_TG_TOKEN}`);
        }
        processedTexts.push(`${task.updateId}:${task.text}`);
      },
      fetchImpl: (async (_input: unknown, init?: RequestInit) => {
        pollCall += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { offset?: number };
        offsetsSeen.push(body.offset ?? 0);

        if (pollCall === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [makeUpdate(10, 'first'), makeUpdate(11, 'second'), makeUpdate(12, 'third')],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (pollCall === 2) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [makeUpdate(11, 'second'), makeUpdate(12, 'third')],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // Poll 3 (used by startPolling): simulate revoked bot token (HTTP 401)
        return new Response(
          JSON.stringify({ ok: false, description: `Unauthorized token ${SAMPLE_TG_TOKEN}` }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    closers.push(() => tg.close());

    // 1. Poll 1: update 10 succeeds, update 11 fails, update 12 succeeds -> offset must stop at 11!
    const tick1 = await tg.pollUpdatesOnce({ timeoutSec: 0 });
    assert.equal(tick1.nextOffset, 11);
    assert.equal(vault.getPublicSnapshot().telegram.lastUpdateOffset, 11);
    assert.deepEqual(processedTexts, ['10:first', '12:third']);

    const snapAfterFail = vault.getPublicSnapshot().telegram;
    assert.equal(snapAfterFail.lastErrorCode, 'TELEGRAM_DISPATCH_FAILED');
    assert.equal(snapAfterFail.lastError?.includes(SAMPLE_TG_TOKEN), false);
    assert.equal(snapAfterFail.consecutiveErrors, 1);
    assert.equal(snapAfterFail.dispatchErrorCount, 1);

    // 2. Poll 2: update 11 retries and succeeds, update 12 is deduplicated -> offset advances to 13!
    failUpdate11 = false;
    const tick2 = await tg.pollUpdatesOnce({ timeoutSec: 0 });
    assert.equal(offsetsSeen[1], 11);
    assert.equal(tick2.nextOffset, 13);
    assert.equal(vault.getPublicSnapshot().telegram.lastUpdateOffset, 13);
    assert.deepEqual(processedTexts, ['10:first', '12:third', '11:second']);
    assert.equal(vault.getPublicSnapshot().telegram.consecutiveErrors, 0);

    // 3. startPolling hits HTTP 401 -> records fatal auth stop and stops polling loop
    tg.startPolling();
    await waitForCondition(() => !tg.isPollingActive(), 2_000);
    const snapAfter401 = vault.getPublicSnapshot().telegram;
    assert.equal(snapAfter401.pollingActive, false);
    assert.equal(snapAfter401.lastErrorCode, 'TELEGRAM_POLL_FAILED');
    assert.equal(snapAfter401.lastError?.includes(SAMPLE_TG_TOKEN), false);
    assert.ok(events.some((ev) => ev.operation === 'poll.auth_stopped' && ev.fatal === true));
  });

  it('GitHubAppConnector defers lastEtag & seenNotificationIds on sync/async callback errors, backs off on transient poller failures, and stops on 401', async () => {
    const { vault } = makeVault('gh-checkpoint');
    vault.setGitHubConnection({
      appId: 42,
      appSlug: 'hi0-bot',
      installationId: 99,
      allowedRepos: ['acme/demo'],
      secrets: { pem: makeRsaPem() },
    });

    const events: ConnectorErrorEvent[] = [];
    const receivedNotificationIds: string[] = [];
    let failAsyncListener = true;
    const sentIfNoneMatch: Array<string | null> = [];

    const gh = new GitHubAppConnector({
      vault,
      pollerBackoffMaxMs: 500,
      onError: (ev) => events.push(ev),
      onInboundNotifications: (items) => {
        for (const item of items) {
          receivedNotificationIds.push(item.id);
        }
      },
      fetchImpl: (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/access_tokens')) {
          return new Response(
            JSON.stringify({
              token: SAMPLE_GH_TOKEN,
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const headers = new Headers(init?.headers);
        sentIfNoneMatch.push(headers.get('if-none-match'));
        return new Response(
          JSON.stringify([
            {
              id: 'notif-101',
              reason: 'mention',
              subject: { title: 'Fix bug', url: 'https://api.github.com/repos/acme/demo/issues/7', type: 'Issue' },
              repository: { full_name: 'acme/demo' },
            },
          ]),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json', etag: '"etag-v2"' },
          },
        );
      }) as typeof fetch,
    });
    closers.push(async () => gh.close());

    gh.subscribeNotifications(async () => {
      if (failAsyncListener) {
        throw new Error(`Async listener exploded with ${SAMPLE_GH_TOKEN}`);
      }
    });

    // 1. Poll 1: async listener rejects -> error recorded, lastEtag NOT persisted, seenNotificationIds NOT updated
    const res1 = await gh.pollNotificationsOnce();
    assert.equal(res1.status, 200);
    assert.equal(res1.etag, null);
    assert.equal(vault.getPublicSnapshot().github.lastEtag, null);
    assert.equal(vault.getPublicSnapshot().github.lastErrorCode, 'GITHUB_NOTIFICATION_LISTENER_FAILED');
    assert.equal(vault.getPublicSnapshot().github.lastError?.includes(SAMPLE_GH_TOKEN), false);
    assert.equal(vault.getPublicSnapshot().github.dispatchErrorCount, 1);
    assert.equal(vault.getPublicSnapshot().github.consecutiveErrors, 1);

    // 2. Poll 2: listener succeeds -> notification is retried, lastEtag persisted, consecutiveErrors cleared
    failAsyncListener = false;
    const res2 = await gh.pollNotificationsOnce();
    assert.equal(sentIfNoneMatch[1], null, 'failed dispatch must not advance If-None-Match');
    assert.equal(res2.etag, '"etag-v2"');
    assert.equal(vault.getPublicSnapshot().github.lastEtag, '"etag-v2"');
    assert.equal(vault.getPublicSnapshot().github.consecutiveErrors, 0);
    assert.deepEqual(receivedNotificationIds, ['notif-101', 'notif-101']);

    // 3. startPoller exponential backoff on transient 503 followed by automatic stop on 401
    const pollTimestamps: number[] = [];
    let pollerCalls = 0;
    const backoffVault = makeVault('gh-backoff').vault;
    backoffVault.setGitHubConnection({
      appId: 43,
      appSlug: 'hi0-backoff',
      installationId: 100,
      allowedRepos: ['acme/demo'],
      secrets: { pem: makeRsaPem() },
    });

    const pollerEvents: ConnectorErrorEvent[] = [];
    const ghPoller = new GitHubAppConnector({
      vault: backoffVault,
      pollerBackoffMaxMs: 400,
      onError: (ev) => pollerEvents.push(ev),
      fetchImpl: (async (input: unknown) => {
        const url = String(input);
        if (url.includes('/access_tokens')) {
          return new Response(
            JSON.stringify({
              token: SAMPLE_GH_TOKEN,
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        pollerCalls += 1;
        pollTimestamps.push(Date.now());
        if (pollerCalls <= 2) {
          return new Response(JSON.stringify({ message: 'Service Unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ message: `Bad credentials ${SAMPLE_GH_TOKEN}` }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    closers.push(async () => ghPoller.close());

    ghPoller.startPoller(25);
    await waitForCondition(() => pollerCalls >= 3, 2_000);

    // Wait briefly to confirm 401 permanently stopped the poller
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pollerCalls, 3, 'HTTP 401 must permanently stop GitHub poller');

    const gap1 = pollTimestamps[1]! - pollTimestamps[0]!;
    const gap2 = pollTimestamps[2]! - pollTimestamps[1]!;
    assert.ok(gap2 > gap1, `expected exponential backoff (gap2=${gap2}ms > gap1=${gap1}ms)`);
    assert.equal(backoffVault.getPublicSnapshot().github.consecutiveErrors, 3);
    assert.equal(backoffVault.getPublicSnapshot().github.lastError?.includes(SAMPLE_GH_TOKEN), false);
    assert.ok(pollerEvents.some((ev) => ev.statusCode === 401 && ev.fatal === true));
  });

  it('bindManagedAgentHost records reply failures, GET /api/connectors/status exposes redacted telemetry, and vault.enc.json never persists errors to disk', async () => {
    const dataDir = makeTempDir('status-endpoint');
    const masterKey = randomBytes(32);

    const events: ConnectorErrorEvent[] = [];
    const subsystem = createConnectorSubsystem({
      dataDir,
      masterKey,
      onError: (ev) => events.push(ev),
      fetchImpl: (async (input: unknown) => {
        const url = String(input);
        if (url.includes('/chat.postMessage')) {
          return new Response(
            JSON.stringify({ ok: false, error: `slack_reply_boom ${SAMPLE_XOXB}` }),
            { status: 500, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/sendMessage')) {
          return new Response(
            JSON.stringify({ ok: false, description: `tg_reply_boom ${SAMPLE_TG_TOKEN}` }),
            { status: 500, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    closers.push(() => subsystem.close());

    subsystem.vault.setSlackConnection({
      botUserId: 'U_BOT',
      allowedChannels: ['C01ENG'],
      secrets: { xappToken: SAMPLE_XAPP, xoxbToken: SAMPLE_XOXB },
    });
    subsystem.vault.setTelegramConnection({
      botId: 7788990011,
      botUsername: 'hi0_test_bot',
      allowedChatIds: ['123456'],
      secrets: { botToken: SAMPLE_TG_TOKEN },
    });
    subsystem.vault.setGitHubConnection({
      appId: 77,
      appSlug: 'hi0-status',
      installationId: 88,
      allowedRepos: ['acme/demo'],
      secrets: { pem: makeRsaPem() },
    });

    // Bind a minimal mock ManagedAgentHost that emits turn.completed events for Slack and Telegram
    const listeners = new Set<(ev: { type: string; sessionId: string; error?: string; cancelled?: boolean }) => void>();
    const fakeHost = {
      subscribeEvents: (fn: (ev: { type: string; sessionId: string; error?: string; cancelled?: boolean }) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      getSession: (sessionId: string) => {
        if (sessionId === 'sess-slack') {
          return {
            id: 'sess-slack',
            title: 'Slack hello [slack:C01ENG:1700000000.000100]',
            messages: [{ role: 'assistant', text: 'Done!' }],
          };
        }
        if (sessionId === 'sess-tg') {
          return {
            id: 'sess-tg',
            title: 'Telegram hi [telegram:123456]',
            messages: [{ role: 'assistant', text: 'Done!' }],
          };
        }
        return null;
      },
      isConfigured: () => true,
      listSessions: () => ({ sessions: [] }),
      createSession: () => ({ id: 'sess-new' }),
      submitInput: async () => undefined,
    } as unknown as ManagedAgentHost;

    subsystem.bindManagedAgentHost(fakeHost);

    for (const listener of listeners) {
      listener({ type: 'turn.completed', sessionId: 'sess-slack' });
      listener({ type: 'turn.completed', sessionId: 'sess-tg' });
    }

    await waitForCondition(() => events.length >= 2, 2_000);

    // Mount connector routes and query GET /api/connectors/status
    const routes = createConnectorRouteController({
      connectors: subsystem,
      getHubHttpOrigin: () => 'http://127.0.0.1:0',
      isTrustedHubSession: () => true,
      readJsonBody: async () => ({}),
      sendJson: (res, status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      },
    });

    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      void routes.handleRequest(req, res, url);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const statusRes = await fetch(`http://127.0.0.1:${addr.port}/api/connectors/status`);
    assert.equal(statusRes.status, 200);
    const rawBody = await statusRes.text();
    assert.equal(rawBody.includes(SAMPLE_XOXB), false, 'status response must redact Slack xoxb token');
    assert.equal(rawBody.includes(SAMPLE_XAPP), false, 'status response must redact Slack xapp token');
    assert.equal(rawBody.includes(SAMPLE_TG_TOKEN), false, 'status response must redact Telegram token');

    const body = JSON.parse(rawBody) as {
      ok: boolean;
      github: ConnectorRuntimeHealth & { connected: boolean };
      slack: ConnectorRuntimeHealth & { connected: boolean };
      telegram: ConnectorRuntimeHealth & { connected: boolean };
    };
    assert.equal(body.ok, true);
    assert.equal(body.slack.connected, true);
    assert.equal(body.slack.lastErrorCode, 'SLACK_API_ERROR');
    assert.equal(body.slack.dispatchErrorCount, 1);
    assert.equal(body.slack.consecutiveErrors, 1);
    assert.ok(typeof body.slack.lastErrorAt === 'number');

    assert.equal(body.telegram.connected, true);
    assert.equal(body.telegram.lastErrorCode, 'TELEGRAM_API_ERROR');
    assert.equal(body.telegram.dispatchErrorCount, 1);
    assert.equal(body.telegram.consecutiveErrors, 1);
    assert.ok(typeof body.telegram.lastErrorAt === 'number');

    assert.equal(body.github.connected, true);
    assert.equal(body.github.lastError, null);
    assert.equal(body.github.consecutiveErrors, 0);
    assert.equal(body.github.dispatchErrorCount, 0);

    // Verify vault.enc.json on disk NEVER persists runtime error fields and reloads cleanly with AAD
    const vaultPath = subsystem.vault.getVaultPaths().vaultFilePath;
    assert.ok(vaultPath);
    const diskText = readFileSync(vaultPath, 'utf8');
    assert.equal(diskText.includes('lastError'), false, 'runtime error telemetry must never be persisted to disk');
    assert.equal(diskText.includes('consecutiveErrors'), false);
    assert.equal(diskText.includes('dispatchErrorCount'), false);

    const reloaded = new HostConnectorVault({ dataDir, masterKey });
    assert.equal(reloaded.getPublicSnapshot().slack.connected, true);
    assert.equal(reloaded.getPublicSnapshot().slack.lastError, null);
  });
});
