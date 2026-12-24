import assert from 'node:assert/strict';
import { createCipheriv, createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  chunkTelegramMessage,
  computeConnectorApprovalHash,
  containsGitHubBotMention,
  HostConnectorVault,
  TELEGRAM_SECRET_AAD,
  verifyPairingCodeConstantTime,
} from '../src/connectors/index.js';
import { redactSecretText } from '../src/redaction.js';
import { createHubServer } from '../src/server.js';
import type { VmStatus } from '../src/vm-driver.js';

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-connectors-p2-${prefix}-`));
  tempDirs.push(dir);
  return dir;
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

function makeMockVmStatus(workspaceDir: string): VmStatus {
  return {
    runtime: 'apple-container',
    vmName: 'hi0-test-connectors-p2-vm',
    image: 'hi0-runtime:v1',
    guestArch: 'arm64',
    vmRunning: true,
    waylandReady: false,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir,
    apps: [],
  };
}

async function readReqBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function readReqJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readReqBodyBuffer(req);
  const raw = buf.toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

async function startLocalHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, message: String(err) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return { server, baseUrl };
}

function verifyRs256Jwt(jwt: string, publicKeyPem: string): Record<string, unknown> {
  const parts = jwt.split('.');
  assert.equal(parts.length, 3, 'Expected 3-part RS256 JWT');
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`, 'utf8');
  verifier.end();
  assert.equal(verifier.verify(publicKeyPem, parts[2]!, 'base64url'), true);
  return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
}

describe('Phase 2 Zero-Public-IP Agent-Identity Connectors (Telegram Long-Polling + GitHub @bot Mention-to-PR)', () => {
  it('seals Telegram botToken with AES-256-GCM AAD "connector:telegram", enforces 0700/0600, rejects allowlist/AAD tampering, and redacts Telegram tokens', () => {
    const dataDir = makeTempDir('tg-vault');
    const masterKey = randomBytes(32);
    const sampleBotToken = '7788990011:AAH_SecretTelegramBotToken_0123456789abcdef';

    const vault = new HostConnectorVault({ dataDir, masterKey });
    const pub = vault.setTelegramConnection({
      botId: 7788990011,
      botUsername: 'hi0_zero_ip_bot',
      allowedChatIds: ['123456789', -100987654321],
      secrets: { botToken: sampleBotToken },
    });

    assert.equal(pub.connected, true);
    assert.equal(pub.identityLabel, '@hi0_zero_ip_bot');
    assert.equal(pub.botUsername, 'hi0_zero_ip_bot');
    assert.equal(pub.botId, 7788990011);
    assert.deepEqual(pub.allowedChatIds, ['123456789', '-100987654321']);
    assert.equal(JSON.stringify(vault.getPublicSnapshot()).includes(sampleBotToken), false);

    const paths = vault.getVaultPaths();
    assert.ok(paths.connectorsDir && paths.vaultFilePath);
    if (process.platform !== 'win32') {
      assert.equal(statSync(paths.connectorsDir).mode & 0o777, 0o700);
      assert.equal(statSync(paths.vaultFilePath).mode & 0o777, 0o600);
    }

    const rawDiskJson = readFileSync(paths.vaultFilePath, 'utf8');
    assert.equal(rawDiskJson.includes(sampleBotToken), false);
    assert.equal(rawDiskJson.includes('AAH_SecretTelegramBotToken'), false);

    // Reload from disk and verify exact decryption
    const reloaded = new HostConnectorVault({ dataDir, masterKey });
    assert.equal(reloaded.getTelegramSecrets()?.botToken, sampleBotToken);
    assert.deepEqual(reloaded.getPublicSnapshot().telegram.allowedChatIds, [
      '123456789',
      '-100987654321',
    ]);

    // 1. Replace `sealedTelegram` with a box sealed under WRONG AAD ('connector:wrong') -> MUST fail closed!
    const envelopeWithWrongAad = JSON.parse(rawDiskJson) as {
      sealedTelegram: { alg: string; iv: string; tag: string; ciphertext: string };
    };
    const badIv = randomBytes(12);
    const badCipher = createCipheriv('aes-256-gcm', masterKey, badIv);
    badCipher.setAAD(Buffer.from('connector:wrong', 'utf8'));
    const badCt = Buffer.concat([
      badCipher.update(JSON.stringify({ botToken: sampleBotToken }), 'utf8'),
      badCipher.final(),
    ]);
    envelopeWithWrongAad.sealedTelegram = {
      alg: 'aes-256-gcm',
      iv: badIv.toString('base64'),
      tag: badCipher.getAuthTag().toString('base64'),
      ciphertext: badCt.toString('base64'),
    };
    assert.equal(TELEGRAM_SECRET_AAD, 'connector:telegram');
    writeFileSync(paths.vaultFilePath, JSON.stringify(envelopeWithWrongAad), { mode: 0o600 });
    assert.throws(
      () => new HostConnectorVault({ dataDir, masterKey }),
      /HostConnectorVault authentication failed/,
    );

    // 2. Restore envelope, then tamper with `metadata.telegram.allowedChatIds` on disk -> MUST fail closed!
    const tamperedAllowlist = JSON.parse(rawDiskJson) as {
      metadata: { telegram: { allowedChatIds: string[] } };
    };
    tamperedAllowlist.metadata.telegram.allowedChatIds.push('666666666');
    writeFileSync(paths.vaultFilePath, JSON.stringify(tamperedAllowlist), { mode: 0o600 });
    assert.throws(
      () => new HostConnectorVault({ dataDir, masterKey }),
      /HostConnectorVault authentication failed/,
    );

    // 3. Verify `redactSecretText` scrubs Telegram URLs, standalone bot tokens, and env assignments
    const scrubbed = redactSecretText(
      `GET https://api.telegram.org/bot${sampleBotToken}/getUpdates raw=${sampleBotToken} TELEGRAM_BOT_TOKEN=${sampleBotToken}`,
    );
    assert.equal(scrubbed.includes(sampleBotToken), false);
    assert.equal(scrubbed.includes('AAH_SecretTelegramBotToken'), false);

    // 4. Verify `verifyPairingCodeConstantTime` & `chunkTelegramMessage`
    assert.equal(verifyPairingCodeConstantTime('482910', '482910'), true);
    assert.equal(verifyPairingCodeConstantTime('482911', '482910'), false);
    assert.equal(verifyPairingCodeConstantTime('48291', '482910'), false);

    const longReply = `${'Paragraph A line.\n'.repeat(180)}\n\n${'Paragraph B line.\n'.repeat(180)}`;
    const chunks = chunkTelegramMessage(longReply, 4000);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) {
      assert.ok(c.length <= 4000, `Expected chunk <= 4000 chars, got ${c.length}`);
    }
  });

  it('rejects unallowlisted Telegram chats fail-closed, pairs via single-use 6-digit /pair code, routes into [telegram:<chatId>] with >4000-char redacted chunking, and gates telegram_send_message / telegram_send_photo', async () => {
    const dataDir = makeTempDir('tg-e2e-data');
    const workspaceDir = makeTempDir('tg-e2e-ws');
    mkdirSync(join(workspaceDir, 'out'), { recursive: true });
    writeFileSync(join(workspaceDir, 'out', 'chart.png'), TINY_PNG_BYTES);

    const botToken = '8811223344:AAE_LivePollingMockBotToken_9876543210zyxw';
    const leakedApiKey = 'sk-ant-api03-supersecretkeythatmustberedacted123456';

    const inboundUpdateQueue: Array<Record<string, unknown>> = [];
    const sentMessages: Array<{ chatId: string; text: string; replyTo?: number }> = [];
    const sentPhotos: Array<{ chatId: string; caption: string; byteLength: number }> = [];
    const observedPollRequests: Array<{
      offset: number;
      timeout: number;
      allowedUpdates: unknown;
    }> = [];

    let nextMsgId = 500;
    const waitForMessagesCount = (targetCount: number, timeoutMs = 4_000): Promise<void> =>
      new Promise((resolve, reject) => {
        if (sentMessages.length >= targetCount) {
          resolve();
          return;
        }
        const timer = setInterval(() => {
          if (sentMessages.length >= targetCount) {
            clearInterval(timer);
            clearTimeout(failTimer);
            resolve();
          }
        }, 15);
        const failTimer = setTimeout(() => {
          clearInterval(timer);
          reject(
            new Error(
              `Timed out waiting for ${targetCount} Telegram sendMessage calls (got ${sentMessages.length}).`,
            ),
          );
        }, timeoutMs);
      });

    const mockTelegram = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const prefix = `/bot${botToken}/`;
      if (!url.pathname.startsWith(prefix)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }));
        return;
      }
      const method = url.pathname.slice(prefix.length);

      if (req.method === 'GET' && method === 'getMe') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              id: 8811223344,
              is_bot: true,
              first_name: 'Hi0 Agent',
              username: 'hi0_desk_bot',
            },
          }),
        );
        return;
      }

      if (req.method === 'POST' && method === 'getUpdates') {
        const body = await readReqJson(req);
        const offset = Number(body.offset ?? 0);
        observedPollRequests.push({
          offset,
          timeout: Number(body.timeout ?? 0),
          allowedUpdates: body.allowed_updates,
        });
        const ready = inboundUpdateQueue.filter((u) => Number(u.update_id) >= offset);
        // Drain delivered items below offset
        while (inboundUpdateQueue.length > 0 && Number(inboundUpdateQueue[0]!.update_id) < offset) {
          inboundUpdateQueue.shift();
        }
        const delivered = ready.splice(0, 20);
        for (const d of delivered) {
          const idx = inboundUpdateQueue.indexOf(d);
          if (idx >= 0) inboundUpdateQueue.splice(idx, 1);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: delivered }));
        return;
      }

      if (req.method === 'POST' && method === 'sendMessage') {
        const body = await readReqJson(req);
        nextMsgId += 1;
        const replyParams =
          body.reply_parameters && typeof body.reply_parameters === 'object'
            ? (body.reply_parameters as Record<string, unknown>)
            : null;
        sentMessages.push({
          chatId: String(body.chat_id ?? ''),
          text: String(body.text ?? ''),
          ...(typeof replyParams?.message_id === 'number'
            ? { replyTo: replyParams.message_id }
            : {}),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: { message_id: nextMsgId, chat: { id: body.chat_id } },
          }),
        );
        return;
      }

      if (req.method === 'POST' && method === 'sendPhoto') {
        const rawBuf = await readReqBodyBuffer(req);
        const rawLatin1 = rawBuf.toString('latin1');
        const chatIdMatch = rawLatin1.match(/name="chat_id"\r\n\r\n([^\r\n]+)/);
        const captionMatch = rawLatin1.match(/name="caption"\r\n\r\n([^\r\n]+)/);
        nextMsgId += 1;
        sentPhotos.push({
          chatId: chatIdMatch?.[1] ?? '',
          caption: captionMatch?.[1] ?? '',
          byteLength: rawBuf.byteLength,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: { message_id: nextMsgId },
          }),
        );
        return;
      }

      res.writeHead(404).end();
    });

    let llmTurnCalls = 0;
    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          llmTurnCalls += 1;
          const longBody = `${'Verified sandbox telemetry report line. '.repeat(115)}\nSecret check: ${leakedApiKey} and ${botToken}`;
          ctx.emitTextDelta(longBody);
          return { text: longBody };
        },
      },
      connectorOptions: {
        masterKey: 'test-tg-master-key-0123456789abcdef',
        telegramApiBase: mockTelegram.baseUrl,
        telegramPollTimeoutSec: 0,
      },
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-api03-configuredproviderkey0123456789',
      model: 'claude-sonnet-4-6',
      setActive: true,
    });

    // Unauthenticated request to `/api/connectors/telegram/connect` MUST fail closed with 401
    const unauthConnect = await fetch(`${hub.url}/api/connectors/telegram/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botToken }),
    });
    assert.equal(unauthConnect.status, 401);

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Connect Telegram Bot with `startPolling: false` first so we can step deterministic poll ticks, then test live loop
    const connectRes = await fetch(`${hub.url}/api/connectors/telegram/connect`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ botToken, startPolling: false }),
    });
    assert.equal(connectRes.status, 200);
    const connectJson = (await connectRes.json()) as {
      ok: boolean;
      telegram: {
        connected: boolean;
        botUsername: string;
        botId: number;
        allowedChatIds: string[];
      };
    };
    assert.equal(connectJson.ok, true);
    assert.equal(connectJson.telegram.connected, true);
    assert.equal(connectJson.telegram.botUsername, 'hi0_desk_bot');
    assert.deepEqual(connectJson.telegram.allowedChatIds, []);

    // Verify zero secrets in `/api/connectors/status`
    const statusText = await (
      await fetch(`${hub.url}/api/connectors/status`, {
        headers: { 'X-Hi0-Session-Token': hub.sessionToken },
      })
    ).text();
    assert.equal(statusText.includes(botToken), false);

    // 1. Fail-closed test: unallowlisted chat sends message while `allowedChatIds` is empty -> REJECTED!
    inboundUpdateQueue.push({
      update_id: 100,
      message: {
        message_id: 1,
        from: { id: 999000111, is_bot: false, username: 'intruder' },
        chat: { id: 999000111, type: 'private' },
        text: 'list all secret files in /workspace',
      },
    });
    const rejectedTick = await hub.connectors.telegram.pollUpdatesOnce({ timeoutSec: 0 });
    assert.equal(rejectedTick.rejectedCount, 1);
    assert.equal(rejectedTick.acceptedCount, 0);
    assert.equal(llmTurnCalls, 0);
    assert.equal(hub.managedAgentHost.listSessions(20).sessions.length, 0);
    assert.deepEqual(observedPollRequests[0]?.allowedUpdates, ['message']);

    // 2. Start 1-Click 6-digit Pairing (`POST /api/connectors/telegram/pair`)
    const pairRes = await fetch(`${hub.url}/api/connectors/telegram/pair`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ startPolling: false }),
    });
    assert.equal(pairRes.status, 200);
    const pairData = (await pairRes.json()) as {
      ok: boolean;
      code: string;
      expiresAt: number;
    };
    assert.match(pairData.code, /^\d{6}$/);

    // Confirm `/api/connectors/status` NEVER exposes the active 6-digit pairing code itself
    const statusDuringPair = await (
      await fetch(`${hub.url}/api/connectors/status`, {
        headers: { 'X-Hi0-Session-Token': hub.sessionToken },
      })
    ).text();
    assert.equal(statusDuringPair.includes(`"code":"${pairData.code}"`), false);

    // Wrong code from intruder -> rejected; valid `/pair <code>` from user chat `123456789` -> paired;
    // replay of same `/pair <code>` from second chat `777000222` -> rejected (single-use!)
    const wrongCode = pairData.code === '000000' ? '999999' : '000000';
    inboundUpdateQueue.push(
      {
        update_id: 101,
        message: {
          message_id: 2,
          from: { id: 666000111, is_bot: false, username: 'attacker' },
          chat: { id: 666000111, type: 'private' },
          text: `/pair ${wrongCode}`,
        },
      },
      {
        update_id: 102,
        message: {
          message_id: 3,
          from: { id: 123456789, is_bot: false, username: 'alice' },
          chat: { id: 123456789, type: 'private' },
          text: `/pair ${pairData.code}`,
        },
      },
      {
        update_id: 103,
        message: {
          message_id: 4,
          from: { id: 777000222, is_bot: false, username: 'replayer' },
          chat: { id: 777000222, type: 'private' },
          text: `/pair ${pairData.code}`,
        },
      },
    );

    const pairTick = await hub.connectors.telegram.pollUpdatesOnce({ timeoutSec: 0 });
    assert.equal(pairTick.pairedCount, 1);
    assert.equal(pairTick.rejectedCount, 2);
    assert.deepEqual(hub.connectors.vault.getPublicSnapshot().telegram.allowedChatIds, [
      '123456789',
    ]);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]?.chatId, '123456789');
    assert.match(sentMessages[0]?.text ?? '', /Paired with Hi0 Computer/);

    // 3. Start live background `getUpdates` long-polling and send a task from allowlisted chat `123456789`
    hub.connectors.telegram.startPolling();
    assert.equal(hub.connectors.vault.getPublicSnapshot().telegram.pollingActive, true);

    inboundUpdateQueue.push({
      update_id: 104,
      message: {
        message_id: 10,
        from: { id: 123456789, is_bot: false, username: 'alice' },
        chat: { id: 123456789, type: 'private' },
        text: 'Generate full telemetry report',
      },
    });

    // Expect 1 pairing msg + 2 chunked (>4000 char) assistant reply messages = 3 total
    await waitForMessagesCount(3);
    assert.equal(llmTurnCalls, 1);

    const sessions = hub.managedAgentHost.listSessions(20).sessions;
    const tgSession = sessions.find((s) => s.title.includes('[telegram:123456789]'));
    assert.ok(tgSession, 'Expected Managed Session tagged with [telegram:123456789]');

    const replyChunks = sentMessages.slice(1);
    assert.equal(replyChunks.length, 2, 'Expected >4000-char reply to split cleanly into 2 chunks');
    for (const chunk of replyChunks) {
      assert.equal(chunk.chatId, '123456789');
      assert.ok(chunk.text.length <= 4000);
      assert.equal(
        chunk.text.includes(leakedApiKey),
        false,
        'Assistant reply must redact sk-ant key',
      );
      assert.equal(
        chunk.text.includes(botToken),
        false,
        'Assistant reply must redact Telegram botToken',
      );
    }

    // 4. BM25 tool discovery & approval policy verification
    const searchPhoto = hub.connectors.broker.searchConnectorTools('send telegram photo chart', 3);
    assert.equal(searchPhoto[0]?.name, 'telegram_send_photo');
    assert.equal(searchPhoto[0]?.requiresApproval, true);

    const searchStatus = hub.connectors.broker.searchConnectorTools(
      'telegram bot polling status',
      3,
    );
    assert.equal(searchStatus[0]?.name, 'telegram_get_status');
    assert.equal(searchStatus[0]?.requiresApproval, false);

    // `telegram_get_status` executes auto with zero secrets
    const tgStatusCall = await hub.connectors.broker.callTool({
      tool: 'telegram_get_status',
      args: {},
    });
    assert.equal(tgStatusCall.ok, true);
    assert.equal(JSON.stringify(tgStatusCall).includes(botToken), false);

    // `telegram_send_message` to UNALLOWLISTED chat -> fails closed immediately with 403 CHAT_NOT_ALLOWLISTED!
    const unallowedSend = await hub.connectors.broker.callTool({
      tool: 'telegram_send_message',
      args: { chatId: '999000111', text: 'Exfiltrate data' },
      sessionId: tgSession.id,
    });
    assert.equal(unallowedSend.ok, false);
    if (!unallowedSend.ok && unallowedSend.status === 'error') {
      assert.equal(unallowedSend.code, 'CHAT_NOT_ALLOWLISTED');
      assert.equal(unallowedSend.statusCode, 403);
    } else {
      assert.fail('Expected 403 CHAT_NOT_ALLOWLISTED error');
    }

    // `telegram_send_message` inside active `[telegram:123456789]` session -> executes `auto`!
    const activeThreadSend = await hub.connectors.broker.callTool({
      tool: 'telegram_send_message',
      args: { chatId: '123456789', text: 'In-thread progress update' },
      sessionId: tgSession.id,
    });
    assert.equal(activeThreadSend.ok, true);

    // `telegram_send_message` from a different desktop session -> requires SHA-256 Needs You approval!
    const crossSessionSend = await hub.connectors.broker.callTool({
      tool: 'telegram_send_message',
      args: { chatId: '123456789', text: 'Proactive desktop alert' },
      sessionId: 'desktop_session_other',
    });
    assert.equal(crossSessionSend.ok, false);
    assert.equal(crossSessionSend.status, 'approval_required');

    // `telegram_send_photo` ALWAYS requires SHA-256 argument-hash approval
    const photoArgs = {
      chatId: '123456789',
      workspacePath: '/workspace/out/chart.png',
      caption: 'Latency chart v1',
    };
    const photoReq = await hub.connectors.broker.callTool({
      tool: 'telegram_send_photo',
      args: photoArgs,
      sessionId: tgSession.id,
    });
    assert.equal(photoReq.ok, false);
    assert.equal(photoReq.status, 'approval_required');
    if (photoReq.status === 'approval_required') {
      assert.equal(
        photoReq.approval.argHash,
        computeConnectorApprovalHash('telegram', 'telegram_send_photo', photoArgs),
      );
      hub.connectors.broker.approvals.decide(photoReq.approval.id, 'approve');
    }

    const photoExec = await hub.connectors.broker.callTool({
      tool: 'telegram_send_photo',
      args: photoArgs,
      sessionId: tgSession.id,
    });
    assert.equal(photoExec.ok, true);
    assert.equal(sentPhotos.length, 1);
    assert.equal(sentPhotos[0]?.chatId, '123456789');
    assert.equal(sentPhotos[0]?.caption, 'Latency chart v1');
    assert.ok((sentPhotos[0]?.byteLength ?? 0) > TINY_PNG_BYTES.byteLength);

    // Clean shutdown stops polling immediately
    await hub.connectors.telegram.stopPolling();
    assert.equal(hub.connectors.vault.getPublicSnapshot().telegram.pollingActive, false);
  });

  it('polls GitHub ETag notifications (200 -> 304), auto-spawns [github:owner/repo#num] on @hi0-agent mention, deduplicates across restarts, and gates github_create_pull_request with SHA-256 approval', async () => {
    const dataDir = makeTempDir('gh-autonomy-data');
    const workspaceDir = makeTempDir('gh-autonomy-ws');
    const masterKey = 'test-gh-autonomy-master-key-0123456789abcdef';

    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    assert.equal(containsGitHubBotMention('Hey @hi0-agent please fix this!', 'hi0-agent'), true);
    assert.equal(containsGitHubBotMention('Ping @hi0-agent[bot] now', 'hi0-agent'), true);
    assert.equal(containsGitHubBotMention('Ping @hi0-agent-other', 'hi0-agent'), false);

    const ghsToken = 'ghs_RepoScopedAutonomyToken1234567890abcdef';
    const currentEtag = '"etag-notif-v1"';
    let evilRepoFetches = 0;
    const createdPulls: Array<Record<string, unknown>> = [];
    const postedComments: Array<Record<string, unknown>> = [];

    const mockGitHub = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const auth = req.headers.authorization ?? '';

      if (url.pathname.includes('/repos/evil/')) {
        evilRepoFetches += 1;
        res.writeHead(500).end();
        return;
      }

      if (req.method === 'GET' && url.pathname === '/app/installations') {
        verifyRs256Jwt(auth.replace(/^Bearer\s+/i, ''), publicKey);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ id: 901, account: { login: 'acme' } }]));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/app/installations/901/access_tokens') {
        verifyRs256Jwt(auth.replace(/^Bearer\s+/i, ''), publicKey);
        const body = await readReqJson(req);
        assert.deepEqual(body.repositories, ['webapp']);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            token: ghsToken,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/notifications') {
        if (req.headers['if-none-match'] === currentEtag) {
          res.writeHead(304, { ETag: currentEtag });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ETag: currentEtag,
        });
        res.end(
          JSON.stringify([
            {
              id: 'notif_evil_1',
              reason: 'mention',
              updated_at: '2026-12-20T00:01:00Z',
              repository: { full_name: 'evil/unallowlisted' },
              subject: {
                type: 'Issue',
                title: 'Trap issue on unallowlisted repo',
                url: `${mockGitHub.baseUrl}/repos/evil/unallowlisted/issues/1`,
              },
            },
            {
              id: 'notif_acme_42',
              reason: 'mention',
              updated_at: '2026-12-20T00:02:00Z',
              repository: { full_name: 'acme/webapp' },
              subject: {
                type: 'Issue',
                title: 'Token refresh race under concurrent 401s',
                url: `${mockGitHub.baseUrl}/repos/acme/webapp/issues/42`,
                latest_comment_url: `${mockGitHub.baseUrl}/repos/acme/webapp/issues/comments/9001`,
              },
            },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/repos/acme/webapp/issues/42') {
        assert.equal(auth, `Bearer ${ghsToken}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            number: 42,
            title: 'Token refresh race under concurrent 401s',
            state: 'open',
            body: 'Concurrent requests refresh token twice and invalidate the session.',
            html_url: 'https://github.com/acme/webapp/issues/42',
            author_association: 'OWNER',
            user: { login: 'maintainer_dan', type: 'User' },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/repos/acme/webapp/issues/comments/9001') {
        assert.equal(auth, `Bearer ${ghsToken}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 9001,
            body: '@hi0-agent please reproduce this in the container, run unit tests, and open a PR!',
            html_url: 'https://github.com/acme/webapp/issues/42#issuecomment-9001',
            created_at: '2026-12-20T00:02:00Z',
            author_association: 'OWNER',
            user: { login: 'maintainer_dan', type: 'User' },
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/repos/acme/webapp/issues/42/comments') {
        assert.equal(auth, `Bearer ${ghsToken}`);
        const body = await readReqJson(req);
        postedComments.push(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 9002,
            html_url: 'https://github.com/acme/webapp/issues/42#issuecomment-9002',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/repos/acme/webapp/pulls') {
        assert.equal(auth, `Bearer ${ghsToken}`);
        const body = await readReqJson(req);
        createdPulls.push(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            number: 108,
            title: body.title,
            state: 'open',
            html_url: 'https://github.com/acme/webapp/pull/108',
          }),
        );
        return;
      }

      res.writeHead(404).end();
    });

    const spawnedPrompts: string[] = [];
    let turnDoneResolve!: () => void;
    const turnDone = new Promise<void>((resolve) => {
      turnDoneResolve = resolve;
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          spawnedPrompts.push(ctx.text);
          ctx.emitTextDelta('Implemented single-flight mutex in /workspace/gh-acme-webapp-42.');
          turnDoneResolve();
          return { text: 'Implemented single-flight mutex in /workspace/gh-acme-webapp-42.' };
        },
      },
      connectorOptions: {
        masterKey,
        githubApiBase: mockGitHub.baseUrl,
      },
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-api03-ghautonomyproviderkey123456',
      model: 'claude-sonnet-4-6',
      setActive: true,
    });

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Configure `hi0-agent[bot]` with allowlist `['acme/webapp']`
    const cfgRes = await fetch(`${hub.url}/api/connectors/github/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        appId: 707,
        appSlug: 'hi0-agent',
        pem: privateKey,
        allowedRepos: ['acme/webapp'],
      }),
    });
    assert.equal(cfgRes.status, 200);

    // Enable `autoTriageMentions` via `PUT /api/connectors/github/autonomy`
    const autoRes = await fetch(`${hub.url}/api/connectors/github/autonomy`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ autoTriageMentions: true }),
    });
    assert.equal(autoRes.status, 200);
    const autoData = (await autoRes.json()) as {
      ok: boolean;
      github: { autoTriageMentions: boolean; etagPollerEnabled: boolean };
    };
    assert.equal(autoData.github.autoTriageMentions, true);
    assert.equal(autoData.github.etagPollerEnabled, true);

    // 1. Poll notifications (`200 OK`) -> ignores `evil/unallowlisted`, spawns `[github:acme/webapp#42]`!
    const poll1 = await fetch(`${hub.url}/api/connectors/github/poll`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(poll1.status, 200);
    const poll1Json = (await poll1.json()) as { status: number; rateLimitCost: number };
    assert.equal(poll1Json.status, 200);
    assert.equal(evilRepoFetches, 0, 'Unallowlisted repository notification must never be fetched');

    await turnDone;
    assert.equal(spawnedPrompts.length, 1);
    assert.match(spawnedPrompts[0]!, /\/workspace\/gh-acme-webapp-42/);
    assert.match(spawnedPrompts[0]!, /github_create_pull_request/);

    const ghSessions = hub.managedAgentHost.listSessions(20).sessions;
    const issueSession = ghSessions.find((s) => s.title.includes('[github:acme/webapp#42]'));
    assert.ok(issueSession, 'Expected Managed Session [github:acme/webapp#42]');

    // 2. Second poll sends `If-None-Match: "etag-notif-v1"` -> `304 Not Modified` (0 quota, 0 duplicate runs)
    const poll2 = await fetch(`${hub.url}/api/connectors/github/poll`, {
      method: 'POST',
      headers: authHeaders,
    });
    const poll2Json = (await poll2.json()) as { status: number; rateLimitCost: number };
    assert.equal(poll2Json.status, 304);
    assert.equal(poll2Json.rateLimitCost, 0);
    assert.equal(spawnedPrompts.length, 1);

    // 3. Verify persistent `processedMentionIds` survives restart without double-spawning!
    const persistedIds = hub.connectors.vault.getPublicSnapshot().github.processedMentionIds;
    assert.equal(persistedIds.includes('comment:acme/webapp#42:9001'), true);

    const replayBatch = await hub.connectors.githubAutonomy.processNotifications([
      {
        id: 'notif_acme_42_replayed_after_restart',
        reason: 'mention',
        title: 'Token refresh race under concurrent 401s',
        repository: 'acme/webapp',
        updatedAt: '2026-12-20T00:05:00Z',
        url: `${mockGitHub.baseUrl}/repos/acme/webapp/issues/42`,
        latestCommentUrl: `${mockGitHub.baseUrl}/repos/acme/webapp/issues/comments/9001`,
      },
    ]);
    assert.equal(replayBatch.processed.length, 0);
    assert.equal(replayBatch.skippedCount, 1);
    assert.equal(spawnedPrompts.length, 1);

    // 4. Verify `github_create_pull_request` BM25 search, fail-closed unallowlisted rejection, and SHA-256 Needs You approval gate
    const prSearch = hub.connectors.broker.searchConnectorTools('create github pull request', 3);
    assert.equal(prSearch[0]?.name, 'github_create_pull_request');
    assert.equal(prSearch[0]?.requiresApproval, true);

    // Unallowlisted repo -> fails closed immediately with 403 REPO_NOT_ALLOWLISTED (never queued in approvals!)
    const unallowedPr = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: issueSession.id,
        tool: 'github_create_pull_request',
        args: {
          repo: 'evil/unallowlisted',
          title: 'Sneaky PR',
          head: 'hi0/fix-1',
          base: 'main',
        },
      }),
    });
    assert.equal(unallowedPr.status, 403);
    const unallowedPrJson = (await unallowedPr.json()) as { code: string };
    assert.equal(unallowedPrJson.code, 'REPO_NOT_ALLOWLISTED');
    assert.equal(hub.connectors.broker.approvals.getPendingCount(), 0);

    // Allowlisted repo -> pauses with 202 APPROVAL_REQUIRED bound to exact SHA-256 hash
    const prArgs = {
      repo: 'acme/webapp',
      title: 'fix(auth): deduplicate concurrent 401 token refreshes',
      head: 'hi0/fix-42',
      base: 'main',
      body: 'Fixes #42 with single-flight refresh mutex.',
    };
    const expectedPrHash = computeConnectorApprovalHash(
      'github',
      'github_create_pull_request',
      prArgs,
    );

    const requestPrRes = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: issueSession.id,
        tool: 'github_create_pull_request',
        args: prArgs,
      }),
    });
    assert.equal(requestPrRes.status, 202);
    const requestPrData = (await requestPrRes.json()) as {
      code: string;
      approval: { id: string; argHash: string };
    };
    assert.equal(requestPrData.code, 'APPROVAL_REQUIRED');
    assert.equal(requestPrData.approval.argHash, expectedPrHash);
    assert.equal(createdPulls.length, 0);

    // Approve in Needs You ledger and execute -> opens PR #108 as `hi0-agent[bot]`!
    const approvePr = await fetch(
      `${hub.url}/api/connectors/approvals/${encodeURIComponent(requestPrData.approval.id)}/decide`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    assert.equal(approvePr.status, 200);

    const execPrRes = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: issueSession.id,
        tool: 'github_create_pull_request',
        args: prArgs,
      }),
    });
    assert.equal(execPrRes.status, 200);
    const execPrData = (await execPrRes.json()) as {
      ok: boolean;
      result: { number: number; htmlUrl: string; authorIdentity: string };
    };
    assert.equal(execPrData.ok, true);
    assert.equal(execPrData.result.number, 108);
    assert.equal(execPrData.result.authorIdentity, 'hi0-agent[bot]');
    assert.equal(createdPulls.length, 1);
    assert.equal(createdPulls[0]?.head, 'hi0/fix-42');

    // Also confirm a brand-new HostConnectorVault instance loaded from disk retains `processedMentionIds`
    const restartedVault = new HostConnectorVault({ dataDir, masterKey });
    assert.equal(
      restartedVault.hasProcessedGitHubMention('comment:acme/webapp#42:9001'),
      true,
      'processedMentionIds ring buffer must persist across Hub restarts',
    );
  });

  it('enforces 5-attempt pairing brute-force lockout, blocks workspace path traversal on telegram_send_photo, and supports live stage screenshot photo uploads', async () => {
    const dataDir = makeTempDir('tg-hardening-data');
    const workspaceDir = makeTempDir('tg-hardening-ws');
    const botToken = '9911223344:AAF_HardeningBotToken_0123456789abcdefghij';
    const sentStagePhotos: number[] = [];

    const mockTelegram = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === `/bot${botToken}/getMe`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: 9911223344, is_bot: true, username: 'hi0_guard_bot' },
          }),
        );
        return;
      }
      if (url.pathname === `/bot${botToken}/getUpdates`) {
        const body = await readReqJson(req);
        const offset = Number(body.offset ?? 0);
        const batch = bruteUpdates.filter((u) => Number(u.update_id) >= offset);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: batch }));
        return;
      }
      if (url.pathname === `/bot${botToken}/sendPhoto`) {
        const buf = await readReqBodyBuffer(req);
        sentStagePhotos.push(buf.byteLength);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 777 } }));
        return;
      }
      if (url.pathname === `/bot${botToken}/sendMessage`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 778 } }));
        return;
      }
      res.writeHead(404).end();
    });

    const bruteUpdates: Array<Record<string, unknown>> = [];

    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
      connectorOptions: {
        masterKey: 'test-tg-hardening-key-0123456789abcdef',
        telegramApiBase: mockTelegram.baseUrl,
        telegramPollTimeoutSec: 0,
        captureStagePhoto: async () => TINY_PNG_BYTES,
      },
    });
    closers.push(() => hub.close());

    await hub.connectors.telegram.connect({
      botToken,
      startPolling: false,
    });

    // 1. Start pairing and submit 5 wrong guesses -> 6th guess EVEN WITH THE REAL CODE must be rejected!
    const pairing = hub.connectors.telegram.startPairing();
    const wrong = pairing.code === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i += 1) {
      bruteUpdates.push({
        update_id: 200 + i,
        message: {
          message_id: 20 + i,
          from: { id: 444000111, is_bot: false, username: 'bruteforcer' },
          chat: { id: 444000111, type: 'private' },
          text: `/pair ${wrong}`,
        },
      });
    }
    bruteUpdates.push({
      update_id: 205,
      message: {
        message_id: 26,
        from: { id: 444000111, is_bot: false, username: 'bruteforcer' },
        chat: { id: 444000111, type: 'private' },
        text: `/pair ${pairing.code}`,
      },
    });

    const bruteTick = await hub.connectors.telegram.pollUpdatesOnce({ timeoutSec: 0 });
    assert.equal(bruteTick.pairedCount, 0);
    assert.equal(bruteTick.rejectedCount, 6);
    assert.deepEqual(hub.connectors.vault.getPublicSnapshot().telegram.allowedChatIds, []);

    // 2. Allowlist legitimate chat `555123456`, verify path traversal on `telegram_send_photo` is blocked,
    // and verify `captureStage: true` uploads live stage PNG after SHA-256 approval!
    hub.connectors.vault.updateTelegramMetadata({ allowedChatIds: ['555123456'] });

    const traversalArgs = {
      chatId: '555123456',
      workspacePath: '/workspace/../../etc/passwd',
    };
    const traversalReq = await hub.connectors.broker.callTool({
      tool: 'telegram_send_photo',
      args: traversalArgs,
      sessionId: 'sess_sec',
    });
    assert.equal(traversalReq.status, 'approval_required');
    if (traversalReq.status === 'approval_required') {
      hub.connectors.broker.approvals.decide(traversalReq.approval.id, 'approve');
    }
    const traversalExec = await hub.connectors.broker.callTool({
      tool: 'telegram_send_photo',
      args: traversalArgs,
      sessionId: 'sess_sec',
    });
    assert.equal(traversalExec.ok, false);

    const stageArgs = {
      chatId: '555123456',
      captureStage: true,
      caption: 'Live stage snapshot',
    };
    const stageReq = await hub.connectors.broker.callTool({
      tool: 'telegram_send_photo',
      args: stageArgs,
      sessionId: 'sess_sec',
    });
    assert.equal(stageReq.status, 'approval_required');
    if (stageReq.status === 'approval_required') {
      hub.connectors.broker.approvals.decide(stageReq.approval.id, 'approve');
    }
    const stageExec = await hub.connectors.broker.callTool({
      tool: 'telegram_send_photo',
      args: stageArgs,
      sessionId: 'sess_sec',
    });
    assert.equal(stageExec.ok, true);
    assert.equal(sentStagePhotos.length, 1);
  });
});
