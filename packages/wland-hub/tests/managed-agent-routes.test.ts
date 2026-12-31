import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ManagedSessionStore, type FxToolResult } from '@hi0/managed-agent';
import type { ManagedSessionEvent } from '@hi0/protocol';
import {
  convertMcpToolResponseToFxResult,
  createDurableManagedAgentBackend,
} from '../src/managed-agent-host.js';
import { McpViewerGrantStore } from '../src/mcp-app.js';
import { createHubServer } from '../src/server.js';
import type { VmStatus } from '../src/vm-driver.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-managed-routes-${prefix}-`));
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

// Valid 1x1 PNG
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function makeMockVmStatus(workspaceDir: string): VmStatus {
  return {
    runtime: 'apple-container',
    vmName: 'hi0-test-mock-vm',
    image: 'hi0-runtime:v1',
    guestArch: 'arm64',
    vmRunning: true,
    waylandReady: false,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir,
    apps: [{ id: 'foot', title: 'Foot Terminal', installed: true, preinstalled: true, running: false, pid: null }],
  };
}

async function openSseReader(url: string, headers: Record<string, string>) {
  const events: ManagedSessionEvent[] = [];
  const comments: string[] = [];
  let buffer = '';

  const conn = await new Promise<{
    statusCode: number;
    contentType: string;
    destroy: () => void;
  }>((resolveConn, rejectConn) => {
    const req = httpRequest(url, { method: 'GET', headers }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith(':')) {
              comments.push(line);
            } else if (line.startsWith('data:')) {
              const rawJson = line.slice(5).trim();
              if (rawJson) {
                events.push(JSON.parse(rawJson) as ManagedSessionEvent);
              }
            }
          }
        }
      });
      resolveConn({
        statusCode: res.statusCode ?? 0,
        contentType: String(res.headers['content-type'] ?? ''),
        destroy: () => {
          res.destroy();
          req.destroy();
        },
      });
    });
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
        rejectConn(err);
      }
    });
    req.end();
  });

  async function waitForEvent(
    predicate: (ev: ManagedSessionEvent) => boolean,
    timeoutMs = 8_000,
  ): Promise<ManagedSessionEvent> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = events.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(
      `Timed out waiting for SSE event; saw: ${events.map((e) => e.type).join(', ')}`,
    );
  }

  return {
    ...conn,
    events,
    comments,
    waitForEvent,
  };
}

describe('wland-hub Managed Agent Host & /api/managed/* REST + SSE routes', () => {
  it('enforces Hub session auth on /api/managed/* (401 unauthenticated, invalid token rejected)', async () => {
    const baseDataDir = makeTempDir('auth-data');
    const workspaceDir = makeTempDir('auth-ws');
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentHooks: {
        oauthDriver: {
          start: async () => ({
            flowId: 'flow_grok_device_test',
            mode: 'device' as const,
            verificationUrl: 'https://accounts.x.ai/device',
            url: 'https://accounts.x.ai/device',
            authUrl: 'https://accounts.x.ai/device',
            userCode: 'HI0-DEVICE',
            intervalMs: 5_000,
            expiresAt: Date.now() + 300_000,
          }),
          complete: async () => ({
            status: 'authorized' as const,
            accountLabel: 'grok-plan',
          }),
        },
      },
    });
    closers.push(() => hub.close());

    // Unauthenticated -> 401
    const unauthStatus = await fetch(`${hub.url}/api/managed/status`);
    assert.equal(unauthStatus.status, 401);

    const unauthSse = await fetch(`${hub.url}/api/managed/events`);
    assert.equal(unauthSse.status, 401);

    // Invalid viewer token -> 401
    const fakeViewerStore = new McpViewerGrantStore();
    const fakeViewer = fakeViewerStore.issue('ext-sess', 'admin', true);
    const badViewerRes = await fetch(`${hub.url}/api/managed/status`, {
      headers: { 'X-Hi0-Viewer-Token': fakeViewer.token },
    });
    assert.equal(badViewerRes.status, 401);

    // Valid Hub session token -> 200
    const okRes = await fetch(`${hub.url}/api/managed/status`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as { ok: boolean; configured: boolean };
    assert.equal(body.ok, true);
    assert.equal(body.configured, false);

    // Cookie exchange (`/api/auth/session`) + query `?sessionToken=` auth on SSE also work
    const cookieRes = await fetch(`${hub.url}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: hub.sessionToken }),
    });
    assert.equal(cookieRes.status, 200);
    const setCookie = cookieRes.headers.get('set-cookie') ?? '';
    const cookieHeader = setCookie.split(';')[0] ?? '';
    assert.match(cookieHeader, /^hi0_session=/);

    const viaCookie = await fetch(`${hub.url}/api/managed/status`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(viaCookie.status, 200);

    // Grok Device OAuth flow (start -> userCode -> complete -> logout)
    const grokStart = await fetch(`${hub.url}/api/managed/oauth/start`, {
      method: 'POST',
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ providerId: 'grok' }),
    });
    assert.equal(grokStart.status, 200);
    const grokStartJson = (await grokStart.json()) as {
      ok: boolean;
      flowId: string;
      mode: string;
      userCode: string;
      verificationUrl: string;
    };
    assert.equal(grokStartJson.mode, 'device');
    assert.ok(grokStartJson.userCode.length > 0);
    assert.match(grokStartJson.verificationUrl, /^https:\/\//);

    const grokDone = await fetch(`${hub.url}/api/managed/oauth/complete`, {
      method: 'POST',
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ flowId: grokStartJson.flowId }),
    });
    assert.equal(grokDone.status, 200);
    const grokDoneJson = (await grokDone.json()) as {
      status: string;
      config: { activeProvider: string; oauthConnected: boolean };
    };
    assert.equal(grokDoneJson.status, 'authorized');
    assert.equal(grokDoneJson.config.activeProvider, 'grok');
    assert.equal(grokDoneJson.config.oauthConnected, true);
  });

  it('manages provider presets, masks API keys, probes connections, and runs OAuth start/complete/logout', async () => {
    const baseDataDir = makeTempDir('providers-data');
    const workspaceDir = makeTempDir('providers-ws');

    // Local port:0 mock provider HTTP server for POST /api/managed/providers/models & /test (2-stage)
    let receivedAuthHeader = '';
    let receivedMessagesCount = 0;
    const mockProviderServer: Server = createServer(async (req, res) => {
      receivedAuthHeader = String(req.headers['x-api-key'] || req.headers.authorization || '');
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-fable-5-2' }],
          }),
        );
        return;
      }
      if (req.url === '/v1/messages' && req.method === 'POST') {
        receivedMessagesCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_test_1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'hi' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockProviderServer.listen(0, '127.0.0.1', r));
    closers.push(
      () =>
        new Promise<void>((resolveClose) => {
          mockProviderServer.close(() => resolveClose());
        }),
    );
    const providerPort = (mockProviderServer.address() as { port: number }).port;

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentHooks: {
        oauthDriver: {
          start: async () => ({
            flowId: 'flow_codex_pkce_test',
            mode: 'pkce' as const,
            url: 'https://auth.openai.com/oauth/authorize?state=flow_codex_pkce_test',
            authUrl: 'https://auth.openai.com/oauth/authorize?state=flow_codex_pkce_test',
          }),
          complete: async () => ({
            status: 'authorized' as const,
            accountLabel: 'codex-plan',
          }),
        },
      },
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // 1. List 14 December 2026 presets & query /api/managed/catalog
    const presetsRes = await fetch(`${hub.url}/api/managed/providers`, { headers: authHeaders });
    assert.equal(presetsRes.status, 200);
    const presetsBody = (await presetsRes.json()) as {
      ok: boolean;
      presets: Array<{ id: string; defaultModel: string }>;
      customProfiles: Array<{ id: string }>;
      configured: boolean;
    };
    assert.equal(presetsBody.ok, true);
    assert.equal(presetsBody.presets.length, 14);
    assert.equal(
      presetsBody.presets.find((p) => p.id === 'anthropic')?.defaultModel,
      'claude-sonnet-5-5',
    );
    assert.equal(presetsBody.presets.find((p) => p.id === 'zai')?.defaultModel, 'glm-5.4');
    assert.equal(
      presetsBody.presets.find((p) => p.id === 'moonshot')?.defaultModel,
      'kimi-k3.1-pro',
    );
    assert.equal(presetsBody.presets.find((p) => p.id === 'qwen')?.defaultModel, 'qwen4-max');

    const catalogRes = await fetch(`${hub.url}/api/managed/catalog`, { headers: authHeaders });
    assert.equal(catalogRes.status, 200);
    const catalogJson = (await catalogRes.json()) as {
      ok: boolean;
      catalogModels: Array<{ id: string; contextWindow?: number }>;
    };
    assert.equal(catalogJson.ok, true);
    assert.ok(catalogJson.catalogModels.some((m) => m.id === 'claude-sonnet-5-5'));

    // 2. Save Anthropic config & ensure raw secret is NEVER exposed
    const rawSecret = 'sk-ant-super-secret-value-9988';
    const saveRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'anthropic',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        model: 'claude-sonnet-5-5',
        apiKey: rawSecret,
        effortMode: 'medium',
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveText = await saveRes.text();
    assert.equal(saveText.includes(rawSecret), false, 'Raw API key must never appear in response');
    const saveJson = JSON.parse(saveText) as {
      ok: boolean;
      configured: boolean;
      config: { hasApiKey: boolean; maskedApiKey?: string; effortMode: string };
    };
    assert.equal(saveJson.configured, true);
    assert.equal(saveJson.config.hasApiKey, true);
    assert.match(saveJson.config.maskedApiKey ?? '', /^sk-a••••9988$/);
    assert.equal(saveJson.config.effortMode, 'medium');

    // 3. Live model list discovery (`POST /api/managed/providers/models`) + 2-stage connection & 1-token inference test (`POST /api/managed/providers/test`)
    const modelsRes = await fetch(`${hub.url}/api/managed/providers/models`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ provider: 'anthropic' }),
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as {
      ok: boolean;
      models: string[];
      modelInfos: Array<{ id: string; contextWindow?: number; reasoning?: boolean }>;
    };
    assert.equal(modelsJson.ok, true);
    assert.deepEqual(modelsJson.models, ['claude-sonnet-5-5', 'claude-fable-5-2']);
    assert.equal(modelsJson.modelInfos[0]?.contextWindow, 1_000_000);

    const testRes = await fetch(`${hub.url}/api/managed/providers/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ provider: 'anthropic' }),
    });
    assert.equal(testRes.status, 200);
    const testJson = (await testRes.json()) as {
      ok: boolean;
      latencyMs: number;
      provider: string;
      providerId: string;
      verifiedModel: string;
      stage: string;
      models: string[];
      config: { configuredProviders: Record<string, { lastLatencyMs?: number; models?: string[] }> };
    };
    assert.equal(testJson.ok, true);
    assert.equal(testJson.provider, 'anthropic');
    assert.equal(testJson.providerId, 'anthropic');
    assert.equal(testJson.verifiedModel, 'claude-sonnet-5-5');
    assert.equal(testJson.stage, 'inference');
    assert.ok(testJson.latencyMs >= 1);
    assert.equal(receivedAuthHeader, rawSecret);
    assert.ok(receivedMessagesCount >= 1);
    assert.ok((testJson.config.configuredProviders.anthropic?.lastLatencyMs ?? 0) >= 1);
    assert.deepEqual(testJson.config.configuredProviders.anthropic?.models, [
      'claude-sonnet-5-5',
      'claude-fable-5-2',
    ]);

    // 3b. CC Switch Multi-Relay Custom Profiles (`POST /api/managed/providers/profiles` + `DELETE /api/managed/providers/:id`)
    const relaySecret = 'sk-relay-hk-secret-token-4455';
    const createProfileRes = await fetch(`${hub.url}/api/managed/providers/profiles`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        label: 'Claude HK Relay',
        protocol: 'anthropic-messages',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        model: 'claude-fable-5-2',
        apiKey: relaySecret,
        setActive: true,
      }),
    });
    assert.equal(createProfileRes.status, 200);
    const createProfileRaw = await createProfileRes.text();
    assert.equal(createProfileRaw.includes(relaySecret), false);
    const createProfileJson = JSON.parse(createProfileRaw) as {
      ok: boolean;
      profile: { id: string; protocol: string; label: string };
      config: { activeProvider: string };
    };
    assert.equal(createProfileJson.ok, true);
    assert.equal(createProfileJson.profile.id, 'custom:claude-hk-relay');
    assert.equal(createProfileJson.profile.protocol, 'anthropic-messages');
    assert.equal(createProfileJson.config.activeProvider, 'custom:claude-hk-relay');

    const relayTestRes = await fetch(`${hub.url}/api/managed/providers/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ provider: 'custom:claude-hk-relay' }),
    });
    assert.equal(relayTestRes.status, 200);
    const relayTestJson = (await relayTestRes.json()) as {
      ok: boolean;
      stage: string;
      verifiedModel: string;
    };
    assert.equal(relayTestJson.ok, true);
    assert.equal(relayTestJson.stage, 'inference');
    assert.equal(relayTestJson.verifiedModel, 'claude-fable-5-2');

    // Delete custom relay profile via `DELETE /api/managed/providers/:id` -> falls back activeProvider to 'anthropic'
    const delProfileRes = await fetch(
      `${hub.url}/api/managed/providers/${encodeURIComponent('custom:claude-hk-relay')}`,
      {
        method: 'DELETE',
        headers: authHeaders,
      },
    );
    assert.equal(delProfileRes.status, 200);
    const delProfileJson = (await delProfileRes.json()) as {
      ok: boolean;
      deleted: boolean;
      config: { activeProvider: string };
      customProfiles: unknown[];
    };
    assert.equal(delProfileJson.ok, true);
    assert.equal(delProfileJson.deleted, true);
    assert.equal(delProfileJson.config.activeProvider, 'anthropic');
    assert.equal(delProfileJson.customProfiles.length, 0);

    // 4. OAuth PKCE start -> complete -> logout
    const oauthStartRes = await fetch(`${hub.url}/api/managed/oauth/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ provider: 'codex' }),
    });
    assert.equal(oauthStartRes.status, 200);
    const oauthStart = (await oauthStartRes.json()) as {
      ok: boolean;
      flowId: string;
      mode: string;
      authUrl: string;
    };
    assert.equal(oauthStart.ok, true);
    assert.equal(oauthStart.mode, 'pkce');
    assert.match(oauthStart.authUrl, /^https:\/\//);

    const oauthCompleteRes = await fetch(`${hub.url}/api/managed/oauth/complete`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        flowId: oauthStart.flowId,
        callbackUrl: 'http://localhost:1455/auth/callback?code=mock_code',
      }),
    });
    assert.equal(oauthCompleteRes.status, 200);
    const oauthComplete = (await oauthCompleteRes.json()) as {
      ok: boolean;
      status: string;
      config: { activeProvider: string; oauthConnected: boolean };
    };
    assert.equal(oauthComplete.status, 'authorized');
    assert.equal(oauthComplete.config.activeProvider, 'codex');
    assert.equal(oauthComplete.config.oauthConnected, true);

    const oauthLogoutRes = await fetch(`${hub.url}/api/managed/oauth/logout`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ provider: 'codex' }),
    });
    assert.equal(oauthLogoutRes.status, 200);
    const oauthLogout = (await oauthLogoutRes.json()) as {
      ok: boolean;
      config: { oauthConnected: boolean };
    };
    assert.equal(oauthLogout.config.oauthConnected, false);
  });

  it('streams SSE events + heartbeats, replays afterSeq, and handles steer, followup, ask_user_questions answer, and cancel', async () => {
    const baseDataDir = makeTempDir('sse-data');
    const workspaceDir = makeTempDir('sse-ws');

    const observedSteers: string[] = [];

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedSseHeartbeatMs: 110,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          if (ctx.text === 'ask-me') {
            ctx.emitThoughtDelta('Need user preference before proceeding.');
            const decision = await ctx.askQuestions([
              {
                id: 'framework',
                question: 'Which chart library should we use?',
                options: [
                  { id: 'svg', label: 'Pure SVG' },
                  { id: 'canvas', label: 'Canvas 2D' },
                ],
              },
            ]);
            const picked = String(decision.answers.framework ?? decision.action);
            ctx.emitTextDelta(`Selected: ${picked}`);
            return { stopReason: 'end_turn' };
          }

          if (ctx.text === 'steerable-turn') {
            ctx.emitTextDelta('Working step 1... ');
            await new Promise((r) => setTimeout(r, 400));
            observedSteers.push(...ctx.consumeSteers());
            ctx.emitTextDelta(`Steers=[${observedSteers.join('|')}]`);
            return { stopReason: 'end_turn' };
          }

          if (ctx.text === 'hang-until-cancel') {
            await new Promise<void>((_, reject) => {
              ctx.signal.addEventListener(
                'abort',
                () => reject(new Error('Aborted')),
                { once: true },
              );
            });
            return;
          }

          ctx.emitTextDelta(`Echo: ${ctx.text}`);
          return { stopReason: 'end_turn' };
        },
      },
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Create session (verifying wrun_<hex> ID compatibility with libfx durable-world)
    const createRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Interactive Stage Run' }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      ok: boolean;
      session: { id: string; title: string };
    };
    const sessionId = created.session.id;
    assert.match(sessionId, /^wrun_[0-9a-f]{24}$/);

    // Connect live SSE stream
    const sse = await openSseReader(
      `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(sessionId)}`,
      { 'X-Hi0-Session-Token': hub.sessionToken },
    );
    assert.equal(sse.statusCode, 200);
    assert.match(sse.contentType, /text\/event-stream/);

    // Poll up to 1500ms to confirm `: ping` heartbeat arrives even on loaded CI runners
    const pingDeadline = Date.now() + 1500;
    while (!sse.comments.some((c) => c.includes('ping')) && Date.now() < pingDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(
      sse.comments.some((c) => c.includes('ping')),
      `Expected SSE heartbeat ": ping", saw: ${sse.comments.join(', ')}`,
    );

    // 1. Question pause -> POST /answer resume
    const askPromptRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'ask-me' }),
      },
    );
    assert.equal(askPromptRes.status, 200);

    const askedEv = (await sse.waitForEvent((e) => e.type === 'question.asked')) as Extract<
      ManagedSessionEvent,
      { type: 'question.asked' }
    >;
    assert.equal(askedEv.question.questions[0]?.id, 'framework');

    const answerRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/answer`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          requestId: askedEv.question.requestId,
          action: 'answered',
          answers: { framework: 'Pure SVG' },
        }),
      },
    );
    assert.equal(answerRes.status, 200);

    const firstTurnDone = await sse.waitForEvent((e) => e.type === 'turn.completed');
    assert.ok(firstTurnDone.seq > askedEv.seq);

    // 2. Mid-turn steer + queued followup
    const steerStartRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'steerable-turn' }),
      },
    );
    assert.equal(steerStartRes.status, 200);

    await sse.waitForEvent(
      (e) => e.type === 'text.delta' && e.delta.includes('Working step 1'),
    );

    const steerRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/steer`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Use dark palette' }),
      },
    );
    assert.equal(steerRes.status, 200);

    const followupRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'followup-check', mode: 'followup' }),
      },
    );
    assert.equal(followupRes.status, 200);
    const followupJson = (await followupRes.json()) as { mode: string };
    assert.equal(followupJson.mode, 'followup');

    await sse.waitForEvent((e) => e.type === 'steer.accepted');
    await sse.waitForEvent(
      (e) => e.type === 'text.delta' && e.delta.includes('Echo: followup-check'),
    );

    // Verify afterSeq replay on a second SSE client
    const replaySse = await openSseReader(
      `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(sessionId)}&afterSeq=${firstTurnDone.seq}`,
      { 'X-Hi0-Session-Token': hub.sessionToken },
    );
    await replaySse.waitForEvent((e) => e.type === 'steer.accepted');
    assert.ok(replaySse.events.every((e) => e.seq > firstTurnDone.seq));
    replaySse.destroy();

    // 3. Cancel active turn
    await fetch(`${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'hang-until-cancel' }),
    });
    const cancelRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/cancel`,
      {
        method: 'POST',
        headers: authHeaders,
      },
    );
    assert.equal(cancelRes.status, 200);
    await sse.waitForEvent(
      (e) => e.type === 'turn.failed' && e.code === 'CANCELLED',
    );

    sse.destroy();

    // 4. Fetch session detail & delete session
    const detailRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}`,
      { headers: authHeaders },
    );
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      session: { messages: Array<{ role: string; text: string }> };
    };
    assert.ok(detailJson.session.messages.some((m) => m.text.includes('Selected: Pure SVG')));

    const delRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE', headers: authHeaders },
    );
    assert.equal(delRes.status, 200);

    const afterDelRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}`,
      { headers: authHeaders },
    );
    assert.equal(afterDelRes.status, 404);
  });

  it('bridges 6+5 hybrid tools in-process with multimodal screenshot FxToolResult, Dynamic Island activity tracking, and HUMAN_IN_CONTROL lock', async () => {
    const baseDataDir = makeTempDir('bridge-data');
    const workspaceDir = makeTempDir('bridge-ws');

    let shellCommandsRun: string[] = [];
    let screenshotResultRef: unknown = null;

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      // Start in unlocked Idle just like production Pure Stage
      initialControlState: 'HUMAN_TAKEOVER',
      initialControlLocked: false,
      autoYieldOnAgentTask: true,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
        ensureRunning: async () => makeMockVmStatus(workspaceDir),
        launchApp: async () => ({ ok: true, app: 'chromium', pid: 4242 }),
        reset: async () => makeMockVmStatus(workspaceDir),
        execShell: async (cmd, opts) => {
          shellCommandsRun.push(cmd);
          opts?.onChunk?.('stdout', 'built report successfully\n');
          return { exitCode: 0, stdout: 'built report successfully\n', stderr: '', cwd: '/workspace', user: 'guiuser' };
        },
      },
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          const byName = Object.fromEntries(ctx.tools.map((t) => [t.name, t]));
          const toolCtx = {
            signal: ctx.signal,
            executionId: 'call_hybrid_1',
            sessionId: ctx.sessionId,
          };

          // 1. Write deliverable via sandbox kernel write_file
          await byName.write_file!.execute(
            { path: 'out/summary.md', content: '# Executive Summary\nAll green.\n' },
            { ...toolCtx, executionId: 'call_write_1' },
          );

          // 2. Run container shell via sandbox kernel shell
          await byName.shell!.execute(
            { command: 'ls -la /workspace/out' },
            { ...toolCtx, executionId: 'call_shell_1' },
          );

          // 3. Publish deliverable via Whole-Computer hi0_present (passing both path & outputs must deduplicate!)
          const presentRes = await byName.hi0_present!.execute(
            {
              path: '/workspace/out/summary.md',
              title: 'Executive Summary',
              outputs: [{ path: '/workspace/out/summary.md', title: 'Executive Summary' }],
              openOnStage: true,
            },
            { ...toolCtx, executionId: 'call_present_1' },
          );
          assert.equal(typeof presentRes, 'string');
          assert.equal(
            (JSON.parse(presentRes as string) as { presented: unknown[] }).presented.length,
            1,
          );

          // 4. Query computer state via Whole-Computer hi0_search
          const searchOut = await byName.hi0_search!.execute(
            { query: 'report', includeSdk: false },
            { ...toolCtx, executionId: 'call_search_1' },
          );
          screenshotResultRef = searchOut;

          ctx.emitTextDelta('Completed 6+5 hybrid workflow.');
          return { stopReason: 'end_turn' };
        },
      },
    });
    closers.push(() => hub.close());

    // Verify all hybrid tools (6 kernel + 5 whole-computer + shared capabilities + desktop/connectors/settings) are registered on ManagedAgentHost
    assert.deepEqual(
      hub.managedAgentHost.tools.map((t) => t.name),
      [
        'read_file',
        'glob_files',
        'grep_files',
        'edit_file',
        'write_file',
        'shell',
        'hi0_search',
        'hi0_execute',
        'hi0_screenshot',
        'human_takeover',
        'hi0_present',
        'get_current_time',
        'calculate',
        'quick_web_search',
        'timer_and_reminder',
        'stage_control',
        'clipboard',
        'notes_and_todos',
        'recall_history',
        'remember_preference',
        'open_url_or_app',
        'browser_action',
        'desktop_input',
        'browser_script',
        'synthesize_intelligent_ui',
        'orb_appearance',
        'desktop_customize',
        'connector_search_tools',
        'connector_read',
        'connector_call',
        'hi0_system_settings',
        'hi0_artifact_publish',
        'hi0_artifact_read',
        'hi0_artifact_check',
        'hi0_artifact_data',
        'hi0_artifact_data_read',
      ],
    );

    // Verify convertMcpToolResponseToFxResult converts both hi0_screenshot and hi0_execute(includeScreenshot: true)
    // base64 payloads into libfx's `{ type: 'libfx.tool-result', text, images }` without leaking base64 into text!
    const convertedShot = (await convertMcpToolResponseToFxResult('hi0_screenshot', {
      ok: true,
      epoch: 1,
      controlState: 'AGENT_CONTROL',
      data: {
        mimeType: 'image/png',
        width: 1280,
        height: 800,
        dataBase64: TINY_PNG_BASE64,
      },
      disposition: { delivery: 'confirmed', retry: 'safe' },
    })) as FxToolResult;
    assert.equal(convertedShot.type, 'libfx.tool-result');
    assert.equal(convertedShot.images.length, 1);
    assert.equal(convertedShot.images[0]?.mimeType, 'image/png');
    assert.equal((convertedShot.images[0] as { data?: string })?.data, TINY_PNG_BASE64);
    assert.equal(convertedShot.text.includes(TINY_PNG_BASE64), false);

    const convertedExec = (await convertMcpToolResponseToFxResult('hi0_execute', {
      ok: true,
      epoch: 1,
      controlState: 'AGENT_CONTROL',
      data: {
        result: { ok: true },
        screenshotMimeType: 'image/jpeg',
        screenshotBase64: TINY_PNG_BASE64,
      },
      disposition: { delivery: 'confirmed', retry: 'safe' },
    })) as FxToolResult;
    assert.equal(convertedExec.type, 'libfx.tool-result');
    assert.equal(convertedExec.images.length, 1);
    assert.equal(convertedExec.images[0]?.mimeType, 'image/jpeg');
    assert.equal(convertedExec.text.includes(TINY_PNG_BASE64), false);

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Run full Managed Agent turn from unlocked Idle stage
    const sess = hub.managedAgentHost.createSession({ title: 'Hybrid Stage Run' });
    const sse = await openSseReader(
      `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(sess.id)}`,
      { 'X-Hi0-Session-Token': hub.sessionToken },
    );

    const promptRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sess.id)}/prompt`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Generate and present summary' }),
      },
    );
    assert.equal(promptRes.status, 200);
    await sse.waitForEvent((e) => e.type === 'turn.completed');
    sse.destroy();

    assert.deepEqual(shellCommandsRun, ['ls -la /workspace/out']);
    assert.equal(typeof screenshotResultRef, 'string');

    // Verify Outputs Board received the deliverable from hi0_present
    const outputsRes = await fetch(`${hub.url}/api/outputs`, { headers: authHeaders });
    const outputsJson = (await outputsRes.json()) as {
      outputs: Array<{ path: string; title: string }>;
    };
    assert.equal(outputsJson.outputs.length, 1);
    assert.equal(outputsJson.outputs[0]?.path, '/workspace/out/summary.md');
    assert.equal(outputsJson.outputs[0]?.title, 'Executive Summary');

    // Verify ActivityTracker recorded kernel + whole-computer milestones for Dynamic Island & StageLiveStreamStrip
    const activityRes = await fetch(`${hub.url}/api/activity`, { headers: authHeaders });
    const activityJson = (await activityRes.json()) as {
      entries: Array<{ summary: string; status: string; client: string }>;
    };
    assert.ok(
      activityJson.entries.some((e) => e.summary.includes('write_file out/summary.md')),
      'Expected write_file milestone in ActivityTracker',
    );
    assert.ok(
      activityJson.entries.some((e) => e.summary.includes('shell ls -la /workspace/out')),
      'Expected shell milestone in ActivityTracker',
    );
    assert.ok(
      activityJson.entries.some((e) => e.summary.includes('Present deliverable: Executive Summary')),
      'Expected hi0_present milestone in ActivityTracker',
    );

    // Finally, lock human takeover and confirm BOTH kernel and whole-computer tools fail closed with HUMAN_IN_CONTROL
    hub.arbiter.takeover('local-console', { locked: true });
    const byName = Object.fromEntries(hub.managedAgentHost.tools.map((t) => [t.name, t]));
    const lockedKernel = (await byName.write_file!.execute(
      { path: 'out/blocked.md', content: 'nope' },
      { signal: new AbortController().signal, executionId: 'c_lock_1', sessionId: sess.id },
    )) as FxToolResult;
    assert.equal(lockedKernel.isError, true);
    assert.match(lockedKernel.text, /HUMAN_IN_CONTROL/);

    const lockedWhole = (await byName.hi0_search!.execute(
      { query: 'blocked' },
      { signal: new AbortController().signal, executionId: 'c_lock_2', sessionId: sess.id },
    )) as FxToolResult;
    assert.equal(lockedWhole.isError, true);
    assert.match(lockedWhole.text, /HUMAN_IN_CONTROL/);
  });

  it('renames sessions via PATCH /api/managed/sessions/:id, emits session.updated, and enforces auth & CSRF headers on PATCH and POST /ask', async () => {
    const baseDataDir = makeTempDir('rename-data');
    const workspaceDir = makeTempDir('rename-ws');
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    const created = hub.managedAgentHost.createSession({ title: 'Draft Exploration' });
    const sessionPath = `/api/managed/sessions/${encodeURIComponent(created.id)}`;

    // 1. Unauthenticated requests -> 401
    const unauthPatch = await fetch(`${hub.url}${sessionPath}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Nope' }),
    });
    assert.equal(unauthPatch.status, 401);

    const unauthAsk = await fetch(`${hub.url}${sessionPath}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'status?' }),
    });
    assert.equal(unauthAsk.status, 401);

    // 2. Spoofed Host, cross-site Origin, and Sec-Fetch-Site: cross-site -> 403
    const sendRawHttp = (
      method: string,
      path: string,
      headers: Record<string, string>,
      body: string,
    ) =>
      new Promise<number>((resolveStatus, rejectErr) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: hub.port,
            method,
            path,
            headers: {
              ...headers,
              'Content-Length': String(Buffer.byteLength(body)),
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on('error', rejectErr);
        req.end(body);
      });

    for (const [method, path] of [
      ['PATCH', sessionPath],
      ['POST', `${sessionPath}/ask`],
    ] as const) {
      const payload = JSON.stringify({ title: 'Spoofed', text: 'status?' });
      assert.equal(
        await sendRawHttp(
          method,
          path,
          { ...authHeaders, Host: 'evil.example.com' },
          payload,
        ),
        403,
      );
      assert.equal(
        await sendRawHttp(
          method,
          path,
          { ...authHeaders, Origin: 'https://evil.example.com' },
          payload,
        ),
        403,
      );
      assert.equal(
        await sendRawHttp(
          method,
          path,
          { ...authHeaders, 'Sec-Fetch-Site': 'cross-site' },
          payload,
        ),
        403,
      );
    }

    // 3. Empty title -> 400; unknown session -> 404
    const emptyPatch = await fetch(`${hub.url}${sessionPath}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ title: '   ' }),
    });
    assert.equal(emptyPatch.status, 400);

    const missingPatch = await fetch(
      `${hub.url}/api/managed/sessions/wrun_000000000000000000000000`,
      {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ title: 'Valid' }),
      },
    );
    assert.equal(missingPatch.status, 404);

    // 4. Valid PATCH renames session in SQLite and emits monotonic `session.updated` on SSE
    const sse = await openSseReader(
      `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(created.id)}`,
      { 'X-Hi0-Session-Token': hub.sessionToken },
    );

    const patchRes = await fetch(`${hub.url}${sessionPath}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ title: '  Q4 Financial Audit  ' }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as {
      ok: boolean;
      session: { id: string; title: string };
    };
    assert.equal(patchJson.ok, true);
    assert.equal(patchJson.session.title, 'Q4 Financial Audit');

    const updatedEv = await sse.waitForEvent(
      (ev) => ev.type === 'session.updated' && ev.session.title === 'Q4 Financial Audit',
    );
    assert.equal(updatedEv.sessionId, created.id);
    sse.destroy();

    const getRes = await fetch(`${hub.url}${sessionPath}`, { headers: authHeaders });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as { session: { title: string } };
    assert.equal(getJson.session.title, 'Q4 Financial Audit');
  });

  it('runs concurrent full-duplex sidecar ask (<300ms) + turn.heartbeat over durable SQLite + libfx while a 2s worker tool finishes uninterrupted', async () => {
    const baseDataDir = makeTempDir('duplex-data');
    const workspaceDir = makeTempDir('duplex-ws');

    const readMockJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    };

    const writeMockOpenAiSse = (
      res: ServerResponse,
      opts: {
        contentChunks?: string[];
        toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
      },
    ) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      const id = `cmpl_${Date.now()}`;
      const emitDelta = (delta: Record<string, unknown>, finishReason: string | null = null) => {
        res.write(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      };
      emitDelta({ role: 'assistant' });
      for (const part of opts.contentChunks ?? []) {
        emitDelta({ content: part });
      }
      if (opts.toolCalls && opts.toolCalls.length > 0) {
        opts.toolCalls.forEach((tc, index) => {
          emitDelta({
            tool_calls: [
              {
                index,
                id: tc.id,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.arguments),
                },
              },
            ],
          });
        });
        emitDelta({}, 'tool_calls');
      } else {
        emitDelta({}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    };

    let workerCalls = 0;
    let lastSidecarText = '';
    let lastSidecarHasImage = false;
    let lastSidecarHasTools = true;

    const mockLlmServer: Server = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const body = await readMockJson(req);
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        const flatParts: string[] = [];
        let sawImage = false;
        for (const m of msgs) {
          if (!m || typeof m !== 'object') continue;
          const c = (m as { content?: unknown }).content;
          if (typeof c === 'string') flatParts.push(c);
          else if (Array.isArray(c)) {
            for (const block of c) {
              if (!block || typeof block !== 'object') continue;
              const b = block as Record<string, unknown>;
              if (b.type === 'text' && typeof b.text === 'string') flatParts.push(b.text);
              if (b.type === 'image_url') sawImage = true;
            }
          }
        }
        const joined = flatParts.join('\n');

        if (joined.includes('<live_execution_snapshot>')) {
          lastSidecarText = joined;
          lastSidecarHasImage = sawImage;
          lastSidecarHasTools = Array.isArray(body.tools) && body.tools.length > 0;
          writeMockOpenAiSse(res, {
            contentChunks: [
              'Active marker: PHASE_ALPHA_4921 ',
              'and file STEP_FILE_7711 (stage frame ok).',
            ],
          });
          return;
        }

        workerCalls += 1;
        if (workerCalls === 1) {
          writeMockOpenAiSse(res, {
            contentChunks: ['Starting 2s container pipeline.'],
            toolCalls: [
              {
                id: 'call_pipeline_1',
                name: 'shell',
                arguments: { command: 'python3 /workspace/pipeline.py' },
              },
            ],
          });
          return;
        }

        writeMockOpenAiSse(res, {
          contentChunks: ['Pipeline finished with 0 interruption.'],
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => mockLlmServer.listen(0, '127.0.0.1', r));
    closers.push(
      () =>
        new Promise<void>((resolveClose) => {
          mockLlmServer.close(() => resolveClose());
        }),
    );
    const llmPort = (mockLlmServer.address() as { port: number }).port;

    let shellStartedResolve!: () => void;
    const shellStartedPromise = new Promise<void>((r) => {
      shellStartedResolve = r;
    });
    let shellAborted = false;

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
        ensureRunning: async () => makeMockVmStatus(workspaceDir),
        launchApp: async () => ({ ok: true, app: 'foot', pid: 1001 }),
        reset: async () => makeMockVmStatus(workspaceDir),
        execShell: async (_cmd, opts) => {
          opts?.signal?.addEventListener(
            'abort',
            () => {
              shellAborted = true;
            },
            { once: true },
          );
          opts?.onChunk?.('stdout', 'STDOUT_MARKER=PHASE_ALPHA_4921\n');
          mkdirSync(join(workspaceDir, 'out'), { recursive: true });
          writeFileSync(
            join(workspaceDir, 'out', 'live-marker.txt'),
            'STEP_FILE_7711_IN_PROGRESS\n',
            'utf8',
          );
          shellStartedResolve();
          await new Promise((r) => setTimeout(r, 1_900));
          return {
            exitCode: 0,
            stdout: 'STDOUT_MARKER=PHASE_ALPHA_4921\nDONE\n',
            stderr: '',
            cwd: '/workspace',
            user: 'guiuser',
          };
        },
      },
      managedAgentBackend: (ctx) =>
        createDurableManagedAgentBackend(ctx, {
          heartbeatIntervalMs: 90,
          hooks: {
            captureStageFrame: async () => ({
              mimeType: 'image/png',
              data: TINY_PNG_BASE64,
            }),
          },
        }),
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Configure local OpenAI mock provider
    const cfgRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'openai',
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        model: 'gpt-5.4',
        apiKey: 'sk-duplex-route-key',
        effortMode: 'low',
      }),
    });
    assert.equal(cfgRes.status, 200);

    const createRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Duplex Live Verification' }),
    });
    assert.equal(createRes.status, 201);
    const { session } = (await createRes.json()) as { session: { id: string } };
    const sessionPath = `/api/managed/sessions/${encodeURIComponent(session.id)}`;

    // Warm up sidecar WASM agent once so the mid-tool latency measurement tests pure duplex execution
    const warmupRes = await fetch(`${hub.url}${sessionPath}/ask`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Ready?', includeStageFrame: false }),
    });
    assert.equal(warmupRes.status, 200);

    const sse = await openSseReader(
      `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(session.id)}`,
      { 'X-Hi0-Session-Token': hub.sessionToken },
    );

    // 1. Start 1.9s primary worker turn
    const promptRes = await fetch(`${hub.url}${sessionPath}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Run multi-phase pipeline' }),
    });
    assert.equal(promptRes.status, 200);

    await shellStartedPromise;

    // 2. Confirm `turn.heartbeat` fires during the 1.9s silent tool execution
    const heartbeatEv = (await sse.waitForEvent(
      (ev) => ev.type === 'turn.heartbeat' && ev.phase === 'executing_tool',
    )) as Extract<ManagedSessionEvent, { type: 'turn.heartbeat' }>;
    assert.equal(heartbeatEv.activeToolName, 'shell');
    assert.match(heartbeatEv.detail ?? '', /PHASE_ALPHA_4921/);

    // 3. Fire concurrent POST /api/managed/sessions/:id/ask mid-tool (<300ms!)
    const askT0 = Date.now();
    const askRes = await fetch(`${hub.url}${sessionPath}/ask`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: '现在做到哪一步了？' }),
    });
    const askLatency = Date.now() - askT0;
    assert.equal(askRes.status, 200);
    assert.ok(askLatency < 300, `Expected POST /ask < 300ms, got ${askLatency}ms`);

    const askJson = (await askRes.json()) as {
      ok: boolean;
      mode: string;
      queryId: string;
      answer: string;
      durationMs: number;
      activeTurnId?: string;
    };
    assert.equal(askJson.ok, true);
    assert.equal(askJson.mode, 'ask');
    assert.ok(askJson.activeTurnId);
    assert.match(askJson.answer, /PHASE_ALPHA_4921/);
    assert.match(askJson.answer, /STEP_FILE_7711/);

    // Verify live stdout, recently written workspace file, and stage image reached the tool-free sidecar LLM
    assert.equal(lastSidecarHasTools, false);
    assert.equal(lastSidecarHasImage, true);
    assert.match(lastSidecarText, /PHASE_ALPHA_4921/);
    assert.match(lastSidecarText, /STEP_FILE_7711_IN_PROGRESS/);

    // Also verify autoRouteAsk on POST /prompt routes pure status question to 'ask' while running!
    const autoAskRes = await fetch(`${hub.url}${sessionPath}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'what is the current progress?', autoRouteAsk: true }),
    });
    assert.equal(autoAskRes.status, 200);
    const autoAskJson = (await autoAskRes.json()) as { mode: string; answer?: string };
    assert.equal(autoAskJson.mode, 'ask');
    assert.match(autoAskJson.answer ?? '', /PHASE_ALPHA_4921/);

    await sse.waitForEvent(
      (ev) => ev.type === 'sidecar.completed' && ev.queryId === askJson.queryId,
    );

    // 4. Primary worker turn finishes cleanly with 0 interruption
    const completedEv = (await sse.waitForEvent(
      (ev) => ev.type === 'turn.completed',
    )) as Extract<ManagedSessionEvent, { type: 'turn.completed' }>;
    assert.equal(shellAborted, false);
    assert.match(completedEv.message?.text ?? '', /Pipeline finished with 0 interruption/);
    sse.destroy();

    const detailRes = await fetch(`${hub.url}${sessionPath}`, { headers: authHeaders });
    const detailJson = (await detailRes.json()) as {
      session: {
        status: string;
        messages: Array<{ role: string; text: string; mode?: string; sidecar?: boolean }>;
      };
    };
    assert.equal(detailJson.session.status, 'idle');
    assert.ok(
      detailJson.session.messages.some(
        (m) => m.sidecar === true && m.mode === 'ask' && m.text.includes('PHASE_ALPHA_4921'),
      ),
    );
    assert.ok(
      detailJson.session.messages.some(
        (m) => !m.sidecar && m.text.includes('Pipeline finished with 0 interruption'),
      ),
    );
  });

  it('replays exact concatenated thought and text output on mid-turn SSE reconnect and fans out shared serialized SSE frames across subscribers', async () => {
    const baseDataDir = makeTempDir('sse-coalesce-data');
    const workspaceDir = makeTempDir('sse-coalesce-ws');

    const expectedThoughtTokens = Array.from({ length: 12 }, (_, i) => `think_${i} `);
    const expectedTextTokens = Array.from({ length: 24 }, (_, i) => `token_${i} `);
    const expectedThought = expectedThoughtTokens.join('');
    const expectedText = expectedTextTokens.join('');

    let releaseSecondHalf!: () => void;
    const secondHalfGate = new Promise<void>((resolveGate) => {
      releaseSecondHalf = resolveGate;
    });
    let markFirstHalfSent!: () => void;
    const firstHalfSent = new Promise<void>((resolveSent) => {
      markFirstHalfSent = resolveSent;
    });

    const mockFetch: typeof fetch = async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const pushChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
            const chunk = {
              id: 'chatcmpl_reconnect',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta, finish_reason: finishReason }],
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          };

          // First half: thought + first 12 text tokens
          for (const t of expectedThoughtTokens) {
            pushChunk({ reasoning_content: t });
          }
          for (const t of expectedTextTokens.slice(0, 12)) {
            pushChunk({ content: t });
          }
          markFirstHalfSent();

          // Wait until client disconnects and reconnects mid-turn
          await secondHalfGate;

          // Second half: remaining 12 text tokens + stop
          for (const t of expectedTextTokens.slice(12)) {
            pushChunk({ content: t });
          }
          pushChunk({}, 'stop');
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentBackend: (ctx) =>
        createDurableManagedAgentBackend(ctx, {
          fetchImpl: mockFetch,
          deltaCoalesceWindowMs: 40,
          deltaCoalesceMaxBytes: 2048,
        }),
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    const cfgRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        activeProvider: 'openai',
        provider: 'openai',
        model: 'gpt-6.3-astra',
        baseUrl: 'https://mock-reconnect.hi0.invalid/v1',
        apiKey: 'sk-test-reconnect-1234567890',
      }),
    });
    assert.equal(cfgRes.status, 200);

    const createRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Mid-Turn Reconnect' }),
    });
    assert.equal(createRes.status, 201);
    const { session } = (await createRes.json()) as { session: { id: string } };

    // Connect 3 live SSE subscribers (2 default + 1 namedEvents) to verify shared frame serialization
    const sse1 = await openSseReader(
      `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(session.id)}`,
      { 'X-Hi0-Session-Token': hub.sessionToken },
    );
    const sse2 = await openSseReader(
      `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(session.id)}`,
      { 'X-Hi0-Session-Token': hub.sessionToken },
    );
    const sse3Named = await openSseReader(
      `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(session.id)}&namedEvents=1`,
      { 'X-Hi0-Session-Token': hub.sessionToken },
    );

    // Spy on JSON.stringify for broadcast ManagedSessionEvent objects during fan-out
    const origStringify = JSON.stringify;
    const stringifyCountsBySeq = new Map<number, number>();
    JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
      if (
        value &&
        typeof value === 'object' &&
        'seq' in value &&
        typeof (value as { seq?: unknown }).seq === 'number' &&
        'sessionId' in value &&
        (value as { sessionId?: unknown }).sessionId === session.id
      ) {
        const seq = (value as { seq: number }).seq;
        stringifyCountsBySeq.set(seq, (stringifyCountsBySeq.get(seq) ?? 0) + 1);
      }
      return (origStringify as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify;

    try {
      const promptRes = await fetch(
        `${hub.url}/api/managed/sessions/${encodeURIComponent(session.id)}/prompt`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ text: 'Stream thought and text' }),
        },
      );
      assert.equal(promptRes.status, 200);

      // Wait for turn.started and first half of tokens to be emitted
      const turnStarted = await sse1.waitForEvent((ev) => ev.type === 'turn.started');
      await firstHalfSent;

      // Disconnect sse1 mid-turn right after turn.started (before or mid-deltas)
      const reconnectAfterSeq = turnStarted.seq;
      sse1.destroy();

      // Reconnect with afterSeq mid-turn (must flush any pending coalesced deltas before replay)
      const reconnected = await openSseReader(
        `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(session.id)}&afterSeq=${reconnectAfterSeq}`,
        { 'X-Hi0-Session-Token': hub.sessionToken },
      );

      // Release second half of stream
      releaseSecondHalf();

      await Promise.all([
        sse2.waitForEvent((ev) => ev.type === 'turn.completed'),
        sse3Named.waitForEvent((ev) => ev.type === 'turn.completed'),
        reconnected.waitForEvent((ev) => ev.type === 'turn.completed'),
      ]);

      // Verify exact concatenated thought and text on reconnected client (no missing or duplicated substrings)
      const reconnectedThought = reconnected.events
        .filter((e): e is Extract<ManagedSessionEvent, { type: 'thought.delta' }> => e.type === 'thought.delta')
        .map((e) => e.delta)
        .join('');
      const reconnectedText = reconnected.events
        .filter((e): e is Extract<ManagedSessionEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.delta)
        .join('');
      assert.equal(reconnectedThought, expectedThought);
      assert.equal(reconnectedText, expectedText);

      // Verify strictly monotonic seq on reconnected client
      for (let i = 1; i < reconnected.events.length; i += 1) {
        assert.ok(reconnected.events[i - 1]!.seq < reconnected.events[i]!.seq);
      }

      // Verify sse2 and sse3Named both received the exact full output
      const sse2Text = sse2.events
        .filter((e): e is Extract<ManagedSessionEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.delta)
        .join('');
      const sse3Text = sse3Named.events
        .filter((e): e is Extract<ManagedSessionEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.delta)
        .join('');
      assert.equal(sse2Text, expectedText);
      assert.equal(sse3Text, expectedText);

      // Verify shared SSE frame serialization: turn.completed was fanned out to 3 active subscribers
      // (sse2, sse3Named, reconnected) but serialized via JSON.stringify only ONCE!
      const completedEvent = sse2.events.find((e) => e.type === 'turn.completed');
      assert.ok(completedEvent);
      assert.equal(
        stringifyCountsBySeq.get(completedEvent.seq),
        1,
        `Expected shared SSE frame to call JSON.stringify once across 3 subscribers, got ${stringifyCountsBySeq.get(completedEvent.seq)}`,
      );

      sse2.destroy();
      sse3Named.destroy();
      reconnected.destroy();
    } finally {
      JSON.stringify = origStringify;
    }
  });

  it('supports single-request POST /api/managed/sessions with initial prompt or ask, validates bad payloads without creating orphan sessions, and returns slim ManagedSessionSummary + userMessage from POST /prompt', async () => {
    const baseDataDir = makeTempDir('single-req-data');
    const workspaceDir = makeTempDir('single-req-ws');
    let persistedBeforeTurn = false;
    let hubRef: Awaited<ReturnType<typeof createHubServer>> | null = null;

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          // Verify the session and user message are already persisted before turn execution
          const detailRes = await fetch(
            `${hubRef!.url}/api/managed/sessions/${encodeURIComponent(ctx.sessionId)}`,
            { headers: { 'X-Hi0-Session-Token': hubRef!.sessionToken } },
          );
          if (detailRes.ok) {
            const detailBody = (await detailRes.json()) as {
              session?: { messages?: Array<{ role: string; text: string }> };
            };
            persistedBeforeTurn = Boolean(
              detailBody.session?.messages?.some(
                (m) => m.role === 'user' && m.text === ctx.text,
              ),
            );
          }
          ctx.emitTextDelta('Atomic ');
          ctx.emitTextDelta('response!');
          return { text: 'Atomic response!', stopReason: 'end_turn' };
        },
        sidecarExecutor: async (ctx) => {
          ctx.emitDelta('Instant sidecar answer.');
          return { answer: 'Instant sidecar answer.' };
        },
      },
    });
    hubRef = hub;
    closers.push(() => hub.close());

    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };

    // 1. Validation errors must return 400 and create 0 orphan sessions
    const conflictRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: { text: 'Hi' }, ask: { text: 'What?' } }),
    });
    assert.equal(conflictRes.status, 400);
    assert.equal(((await conflictRes.json()) as { code?: string }).code, 'CONFLICTING_INITIAL_ACTION');

    const emptyPromptRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: { text: '   ' } }),
    });
    assert.equal(emptyPromptRes.status, 400);
    assert.equal(((await emptyPromptRes.json()) as { code?: string }).code, 'EMPTY_PROMPT');

    const emptyAskRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ ask: { text: '' } }),
    });
    assert.equal(emptyAskRes.status, 400);
    assert.equal(((await emptyAskRes.json()) as { code?: string }).code, 'EMPTY_QUESTION');

    const badModeRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: { text: 'Hello', mode: 'invalid_mode' } }),
    });
    assert.equal(badModeRes.status, 400);
    assert.equal(((await badModeRes.json()) as { code?: string }).code, 'INVALID_INPUT_MODE');

    const listAfterInvalid = (await (
      await fetch(`${hub.url}/api/managed/sessions`, { headers: authHeaders })
    ).json()) as { sessions?: Array<{ id: string }> } | Array<{ id: string }>;
    const orphanCount = Array.isArray(listAfterInvalid)
      ? listAfterInvalid.length
      : (listAfterInvalid.sessions?.length ?? -1);
    assert.equal(orphanCount, 0, 'Invalid requests must not create orphan sessions');

    // 2. Open SSE before single-request prompt submission
    const sse = await openSseReader(`${hub.url}/api/managed/events`, {
      'X-Hi0-Session-Token': hub.sessionToken,
    });
    closers.push(async () => sse.destroy());

    // 3. Single-request create + prompt
    const createPromptRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        prompt: { text: 'Run atomic startup turn', mode: 'auto' },
      }),
    });
    assert.equal(createPromptRes.status, 201);
    const createPromptJson = (await createPromptRes.json()) as {
      ok: boolean;
      accepted: boolean;
      mode: string;
      session: {
        id: string;
        status: string;
        messages?: unknown;
      };
      userMessage?: { id: string; role: string; text: string };
    };
    assert.equal(createPromptJson.ok, true);
    assert.equal(createPromptJson.accepted, true);
    assert.equal(createPromptJson.mode, 'prompt');
    assert.equal(createPromptJson.session.messages, undefined);
    assert.equal(createPromptJson.userMessage?.role, 'user');
    assert.equal(createPromptJson.userMessage?.text, 'Run atomic startup turn');

    const completedEv = (await sse.waitForEvent(
      (ev) => ev.type === 'turn.completed' && ev.sessionId === createPromptJson.session.id,
    )) as Extract<ManagedSessionEvent, { type: 'turn.completed' }>;
    assert.equal(persistedBeforeTurn, true);
    assert.equal(completedEv.message?.text, 'Atomic response!');

    // 4. Subsequent POST /api/managed/sessions/:id/prompt returns slim ManagedSessionSummary + userMessage
    const secondPromptRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(createPromptJson.session.id)}/prompt`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Follow-up turn', mode: 'prompt' }),
      },
    );
    assert.equal(secondPromptRes.status, 200);
    const secondPromptJson = (await secondPromptRes.json()) as {
      ok: boolean;
      accepted: boolean;
      session: { id: string; messages?: unknown };
      userMessage?: { id: string; role: string; text: string };
    };
    assert.equal(secondPromptJson.ok, true);
    assert.equal(secondPromptJson.accepted, true);
    assert.equal(secondPromptJson.session.messages, undefined);
    assert.equal(secondPromptJson.userMessage?.role, 'user');
    assert.equal(secondPromptJson.userMessage?.text, 'Follow-up turn');
    await sse.waitForEvent(
      (ev) =>
        ev.type === 'turn.completed' &&
        ev.sessionId === createPromptJson.session.id &&
        ev.seq > completedEv.seq,
    );

    // Explicit GET /api/managed/sessions/:id still returns full ManagedSessionDetail
    const detailRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(createPromptJson.session.id)}`,
      { headers: authHeaders },
    );
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      ok: boolean;
      session: { messages: Array<{ role: string; text: string }> };
    };
    assert.ok(Array.isArray(detailJson.session.messages));
    assert.ok(
      detailJson.session.messages.some((m) => m.role === 'user' && m.text === 'Follow-up turn'),
    );

    // 5. Single-request create + ask returns slim ManagedSessionSummary
    const createAskRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        ask: { text: 'Quick sidecar question?' },
      }),
    });
    assert.equal(createAskRes.status, 201);
    const createAskJson = (await createAskRes.json()) as {
      ok: boolean;
      accepted: boolean;
      mode: string;
      queryId: string;
      answer: string;
      session: { id: string; messages?: unknown };
    };
    assert.equal(createAskJson.ok, true);
    assert.equal(createAskJson.accepted, true);
    assert.equal(createAskJson.mode, 'ask');
    assert.ok(createAskJson.queryId);
    assert.equal(createAskJson.answer, 'Instant sidecar answer.');
    assert.equal(createAskJson.session.messages, undefined);
  });

  it('clears the Gemini key vault and public config on DELETE /api/managed/providers/gemini', async () => {
    const baseDataDir = makeTempDir('gemini-delete-data');
    const workspaceDir = makeTempDir('gemini-delete-ws');
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // 1. Save Gemini API key via managed providers config -> DELETE clears both SQLite row and vault
    const putRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'gemini',
        apiKey: 'AIza-inert-test-placeholder-000000',
        setActive: true,
      }),
    });
    assert.equal(putRes.status, 200);

    const vaultBeforeRes = await fetch(`${hub.url}/api/gemini/key`, { headers: authHeaders });
    assert.equal(vaultBeforeRes.status, 200);
    const vaultBeforeJson = (await vaultBeforeRes.json()) as { configured: boolean };
    assert.equal(vaultBeforeJson.configured, true);

    const delRes = await fetch(`${hub.url}/api/managed/providers/gemini`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as {
      ok: boolean;
      deleted: boolean;
      configured: boolean;
      config: {
        activeProvider: string;
        configuredProviders: Record<string, { hasApiKey?: boolean } | undefined>;
      };
    };
    assert.equal(delJson.ok, true);
    assert.equal(delJson.deleted, true);
    assert.equal(delJson.configured, false);
    assert.equal(Boolean(delJson.config.configuredProviders.gemini?.hasApiKey), false);
    assert.equal(delJson.config.configuredProviders.gemini, undefined);
    assert.notEqual(delJson.config.activeProvider, 'gemini');

    const vaultAfterRes = await fetch(`${hub.url}/api/gemini/key`, { headers: authHeaders });
    assert.equal(vaultAfterRes.status, 200);
    const vaultAfterJson = (await vaultAfterRes.json()) as { configured: boolean };
    assert.equal(vaultAfterJson.configured, false);

    // 2. Save Gemini API key via /api/gemini/key -> DELETE /api/managed/providers/gemini clears vault cleanly
    const vaultPutRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        apiKey: 'AIza-inert-test-placeholder-000001',
        validate: false,
      }),
    });
    assert.equal(vaultPutRes.status, 200);

    const delSecondRes = await fetch(`${hub.url}/api/managed/providers/gemini`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delSecondRes.status, 200);
    const delSecondJson = (await delSecondRes.json()) as {
      ok: boolean;
      deleted: boolean;
      config: {
        configuredProviders: Record<string, { hasApiKey?: boolean } | undefined>;
      };
    };
    assert.equal(delSecondJson.ok, true);
    assert.equal(delSecondJson.deleted, true);
    assert.equal(delSecondJson.config.configuredProviders.gemini, undefined);

    const vaultFinalRes = await fetch(`${hub.url}/api/gemini/key`, { headers: authHeaders });
    assert.equal(vaultFinalRes.status, 200);
    const vaultFinalJson = (await vaultFinalRes.json()) as { configured: boolean };
    assert.equal(vaultFinalJson.configured, false);

    // 3. Deleting again when already cleared reports deleted: false
    const delAbsentRes = await fetch(`${hub.url}/api/managed/providers/gemini`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delAbsentRes.status, 200);
    const delAbsentJson = (await delAbsentRes.json()) as { deleted: boolean };
    assert.equal(delAbsentJson.deleted, false);
  });

  it('persists per-turn and cumulative usage/cost estimates and supports budget cap creation and PATCH updates', async () => {
    const baseDataDir = makeTempDir('usage-budget-data');
    const workspaceDir = makeTempDir('usage-budget-ws');
    let turnNumber = 0;

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          turnNumber += 1;
          if (turnNumber === 1) {
            ctx.emitTextDelta('First turn completed.');
            return {
              text: 'First turn completed.',
              usage: { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 1_000 },
              estimatedCostUsd: 0.0603,
            };
          }
          // Turn 2 returns partial usage on cancellation
          return {
            text: 'Stopped early.',
            stopReason: 'cancelled',
            usage: { inputTokens: 2_000, outputTokens: 500 },
            estimatedCostUsd: 0.0135,
          };
        },
      },
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Configure provider so turns can run
    const cfgRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        activeProvider: 'anthropic',
        model: 'claude-sonnet-5-5',
        apiKey: 'sk-ant-test-usage-budget-0001',
      }),
    });
    assert.equal(cfgRes.status, 200);

    // Create session with initial budget caps
    const createRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Usage & Budget Session',
        budget: { maxSteps: 10, maxSpendUsd: 0.5 },
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      session: { id: string; budget?: { maxSteps?: number; maxSpendUsd?: number } };
    };
    assert.deepEqual(created.session.budget, { maxSteps: 10, maxSpendUsd: 0.5 });

    // Open SSE and run turn 1 + turn 2
    const sse = await openSseReader(`${hub.url}/api/managed/events`, {
      'X-Hi0-Session-Token': hub.sessionToken,
    });
    closers.push(async () => sse.destroy());

    const t1 = await fetch(`${hub.url}/api/managed/sessions/${created.session.id}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Run step 1' }),
    });
    assert.equal(t1.status, 200);
    const done1 = await sse.waitForEvent(
      (ev) => ev.sessionId === created.session.id && ev.type === 'turn.completed',
    );
    assert.equal(done1.type, 'turn.completed');
    assert.deepEqual(done1.usage, { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 1_000 });
    assert.equal(done1.estimatedCostUsd, 0.0603);

    const t2 = await fetch(`${hub.url}/api/managed/sessions/${created.session.id}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Run step 2' }),
    });
    assert.equal(t2.status, 200);
    await sse.waitForEvent(
      (ev) =>
        ev.sessionId === created.session.id &&
        ev.type === 'turn.completed' &&
        ev.seq > done1.seq,
    );

    // Fetch session detail and verify cumulative totals + per-message usage
    const detailRes = await fetch(`${hub.url}/api/managed/sessions/${created.session.id}`, {
      headers: authHeaders,
    });
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      session: {
        usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number };
        estimatedCostUsd?: number;
        stepCount?: number;
        budget?: { maxSteps?: number; maxSpendUsd?: number };
        messages: Array<{
          role: string;
          usage?: { inputTokens: number; outputTokens: number };
          estimatedCostUsd?: number;
        }>;
      };
    };
    assert.deepEqual(detailJson.session.usage, {
      inputTokens: 12_000,
      outputTokens: 2_500,
      cacheReadTokens: 1_000,
    });
    assert.equal(detailJson.session.estimatedCostUsd, 0.0738);
    const assistantMsgs = detailJson.session.messages.filter((m) => m.role === 'assistant');
    assert.equal(assistantMsgs.length, 2);
    assert.equal(assistantMsgs[0]?.estimatedCostUsd, 0.0603);
    assert.equal(assistantMsgs[1]?.estimatedCostUsd, 0.0135);

    // PATCH budget caps (raise maxSteps, clear maxSpendUsd)
    const patchRes = await fetch(`${hub.url}/api/managed/sessions/${created.session.id}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ budget: { maxSteps: 25, maxSpendUsd: null } }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as {
      session: { budget?: { maxSteps?: number; maxSpendUsd?: number } };
    };
    assert.deepEqual(patched.session.budget, { maxSteps: 25 });

    // Invalid budget rejected with 400
    const badPatchRes = await fetch(`${hub.url}/api/managed/sessions/${created.session.id}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ budget: { maxSteps: -5 } }),
    });
    assert.equal(badPatchRes.status, 400);
  });

  it('gates sidecar screenshot capture by vision capability, emits sidecar.started before capture resolves, and persists back-to-back sidecar Q&A in deterministic order', async () => {
    let askCounter = 0;
    const llmServer = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        for await (const c of req) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        const messages = Array.isArray(body.messages) ? body.messages : [];
        let promptText = '';
        for (const m of messages) {
          if (!m || typeof m !== 'object') continue;
          const content = (m as { content?: unknown }).content;
          if (typeof content === 'string') {
            promptText += content;
          } else if (Array.isArray(content)) {
            for (const block of content) {
              if (block && typeof block === 'object' && (block as { type?: string }).type === 'text') {
                promptText += String((block as { text?: string }).text ?? '');
              }
            }
          }
        }
        askCounter += 1;
        const tag = promptText.includes('SECOND_Q')
          ? 'ANSWER_TWO'
          : promptText.includes('FIRST_Q')
            ? 'ANSWER_ONE'
            : `ANSWER_${askCounter}`;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: `cmpl_${askCounter}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: `cmpl_${askCounter}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: tag }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: `cmpl_${askCounter}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => llmServer.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => llmServer.close(() => r())));
    const llmAddr = llmServer.address();
    if (!llmAddr || typeof llmAddr === 'string') {
      throw new Error('Expected TCP address for mock LLM server');
    }
    const llmPort = llmAddr.port;

    let captureCalls = 0;
    let captureResolved = false;
    let releaseCapture: (() => void) | null = null;
    let holdNextCapture = false;

    const tmpRoot = mkdtempSync(join(tmpdir(), 'hi0-sidecar-vision-gate-'));
    const baseDataDir = join(tmpRoot, 'data');
    const workspaceDir = join(tmpRoot, 'workspace');
    mkdirSync(baseDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    closers.push(async () => {
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentBackend: (ctx) =>
        createDurableManagedAgentBackend(ctx, {
          hooks: {
            captureStageFrame: async () => {
              captureCalls += 1;
              if (holdNextCapture) {
                holdNextCapture = false;
                await new Promise<void>((r) => {
                  releaseCapture = r;
                });
              }
              captureResolved = true;
              return {
                mimeType: 'image/png',
                data: TINY_PNG_BASE64,
              };
            },
          },
        }),
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // 1. Non-vision model (`deepseek-v4-pro`) -> zero captureStageFrame invocations
    const nvCfgRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'deepseek',
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        model: 'deepseek-v4-pro',
        apiKey: 'sk-deepseek-nonvision',
        effortMode: 'low',
      }),
    });
    assert.equal(nvCfgRes.status, 200);

    const nvCreateRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Sidecar Non-Vision Gate Test' }),
    });
    assert.equal(nvCreateRes.status, 201);
    const { session: nvSession } = (await nvCreateRes.json()) as { session: { id: string } };

    const nvAskRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(nvSession.id)}/ask`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Non-vision status check?' }),
      },
    );
    assert.equal(nvAskRes.status, 200);
    assert.equal(captureCalls, 0, 'Non-vision model must trigger zero captureStageFrame calls');

    // 2. Vision-capable model (`gpt-5.4`) -> emits sidecar.started before slow capture resolves
    //    and persists rapid back-to-back completions in deterministic query order
    const visionDataDir = join(tmpRoot, 'data-vision');
    mkdirSync(visionDataDir, { recursive: true });
    const visionHub = await createHubServer({
      port: 0,
      baseDataDir: visionDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentBackend: (ctx) =>
        createDurableManagedAgentBackend(ctx, {
          hooks: {
            captureStageFrame: async () => {
              captureCalls += 1;
              if (holdNextCapture) {
                holdNextCapture = false;
                await new Promise<void>((r) => {
                  releaseCapture = r;
                });
              }
              captureResolved = true;
              return {
                mimeType: 'image/png',
                data: TINY_PNG_BASE64,
              };
            },
          },
        }),
    });
    closers.push(() => visionHub.close());

    const visionHeaders = {
      'X-Hi0-Session-Token': visionHub.sessionToken,
      'Content-Type': 'application/json',
    };

    const vCfgRes = await fetch(`${visionHub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: visionHeaders,
      body: JSON.stringify({
        provider: 'openai',
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        model: 'gpt-5.4',
        apiKey: 'sk-openai-vision',
        effortMode: 'low',
      }),
    });
    assert.equal(vCfgRes.status, 200);

    const createRes = await fetch(`${visionHub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: visionHeaders,
      body: JSON.stringify({ title: 'Sidecar Vision Gate Test' }),
    });
    assert.equal(createRes.status, 201);
    const { session } = (await createRes.json()) as { session: { id: string } };
    const sessionPath = `/api/managed/sessions/${encodeURIComponent(session.id)}`;

    const sse = await openSseReader(
      `${visionHub.url}/api/managed/events?sessionId=${encodeURIComponent(session.id)}`,
      { 'X-Hi0-Session-Token': visionHub.sessionToken },
    );

    holdNextCapture = true;
    captureResolved = false;
    const visionAskPromise = fetch(`${visionHub.url}${sessionPath}/ask`, {
      method: 'POST',
      headers: visionHeaders,
      body: JSON.stringify({ text: 'FIRST_Q: what is visible?' }),
    });

    const startedEv = await sse.waitForEvent(
      (ev) => ev.type === 'sidecar.started' && ev.question.includes('FIRST_Q'),
    );
    assert.equal(startedEv.type, 'sidecar.started');
    assert.equal(
      captureResolved,
      false,
      'sidecar.started must arrive over SSE before captureStageFrame resolves',
    );

    // Wait briefly for captureStageFrame to register releaseCapture, then release it
    for (let i = 0; i < 40 && !releaseCapture; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseCapture, 'Expected vision model to invoke captureStageFrame');
    (releaseCapture as () => void)();

    const firstAskRes = await visionAskPromise;
    assert.equal(firstAskRes.status, 200, await firstAskRes.clone().text());
    assert.equal(captureCalls, 1);

    // 3. Fire a second rapid back-to-back sidecar question and verify deterministic persisted order
    const secondAskRes = await fetch(`${visionHub.url}${sessionPath}/ask`, {
      method: 'POST',
      headers: visionHeaders,
      body: JSON.stringify({ text: 'SECOND_Q: follow up?' }),
    });
    assert.equal(secondAskRes.status, 200);
    sse.destroy();

    const detailRes = await fetch(`${visionHub.url}${sessionPath}`, { headers: visionHeaders });
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      session: {
        messages: Array<{ role: string; text: string; sidecar?: boolean }>;
      };
    };
    const sidecarMsgs = detailJson.session.messages.filter((m) => m.sidecar === true);
    assert.equal(sidecarMsgs.length, 4, 'Expected 2 user+assistant sidecar pairs persisted');
    assert.deepEqual(
      sidecarMsgs.map((m) => `${m.role}:${m.text}`),
      [
        'user:FIRST_Q: what is visible?',
        'assistant:ANSWER_ONE',
        'user:SECOND_Q: follow up?',
        'assistant:ANSWER_TWO',
      ],
    );
  });

  it('GET /api/status calls lightweight isConfigured() instead of getStatus()', async () => {
    const dataDir = makeTempDir('status-is-configured-data');
    const workspaceDir = makeTempDir('status-is-configured-ws');

    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
    });
    closers.push(() => hub.close());

    const origGetStatus = hub.managedAgentHost.getStatus.bind(hub.managedAgentHost);
    const origIsConfigured = hub.managedAgentHost.isConfigured.bind(hub.managedAgentHost);
    let getStatusCalls = 0;
    let isConfiguredCalls = 0;

    hub.managedAgentHost.getStatus = () => {
      getStatusCalls += 1;
      return origGetStatus();
    };
    hub.managedAgentHost.isConfigured = () => {
      isConfiguredCalls += 1;
      return origIsConfigured();
    };

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // 1. Unconfigured: GET /api/status calls isConfigured() only
    const resBefore = await fetch(`${hub.url}/api/status`, { headers: authHeaders });
    assert.equal(resBefore.status, 200);
    const jsonBefore = (await resBefore.json()) as { ok: boolean; agentConfigured: boolean };
    assert.equal(jsonBefore.ok, true);
    assert.equal(jsonBefore.agentConfigured, false);
    assert.equal(isConfiguredCalls, 1);
    assert.equal(getStatusCalls, 0);

    // 2. Configured: GET /api/status still calls isConfigured() only and reports true
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-api03-status-check-1234567890',
      model: 'claude-sonnet-4-6',
      setActive: true,
    });
    isConfiguredCalls = 0;
    getStatusCalls = 0;

    const resAfter = await fetch(`${hub.url}/api/status`, { headers: authHeaders });
    assert.equal(resAfter.status, 200);
    const jsonAfter = (await resAfter.json()) as { ok: boolean; agentConfigured: boolean };
    assert.equal(jsonAfter.ok, true);
    assert.equal(jsonAfter.agentConfigured, true);
    assert.equal(isConfiguredCalls, 1);
    assert.equal(getStatusCalls, 0);

    // 3. Full status endpoint GET /api/managed/status still calls getStatus()
    const fullStatusRes = await fetch(`${hub.url}/api/managed/status`, { headers: authHeaders });
    assert.equal(fullStatusRes.status, 200);
    assert.equal(getStatusCalls, 1);
  });

  it('GET /api/managed/sessions/search supports FTS5 BM25, CJK/substring fallback, clamping, empty queries, and centered snippets', async () => {
    const dataDir = makeTempDir('sessions-search-data');
    const workspaceDir = makeTempDir('sessions-search-ws');

    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      hostBrowser: null,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Seed sessions and messages via host.appendLiveMessage
    const s1 = hub.managedAgentHost.createSession({ title: 'Fix hub crash on startup' });
    const s2 = hub.managedAgentHost.createSession({ title: 'Migrate local cache DB' });
    const s3 = hub.managedAgentHost.createSession({ title: 'Tokyo travel notes' });

    const longPrefix = 'Background diagnostic log line showing normal boot behavior without errors. '.repeat(6);
    assert.ok(hub.managedAgentHost.appendLiveMessage);
    hub.managedAgentHost.appendLiveMessage(s1.id, {
      role: 'assistant',
      text: `${longPrefix}Resolved the SQLite lock timeout by enabling WAL mode and setting busy_timeout = 5000.`,
    });
    hub.managedAgentHost.appendLiveMessage(s2.id, {
      role: 'user',
      text: 'Seeing SQLite lock errors when two workers write concurrently. SQLite lock reproduced twice.',
    });
    hub.managedAgentHost.appendLiveMessage(s3.id, {
      role: 'user',
      text: '请帮我查询东京酒店预订信息，编号 #ERR-9941/alpha。',
    });

    // 1. Empty and whitespace-only queries return empty items without error
    const emptyRes = await fetch(`${hub.url}/api/managed/sessions/search?q=%20%20`, {
      headers: authHeaders,
    });
    assert.equal(emptyRes.status, 200);
    const emptyJson = (await emptyRes.json()) as {
      ok: boolean;
      query: string;
      items: unknown[];
      hasMore: boolean;
    };
    assert.deepEqual(emptyJson, { ok: true, query: '', items: [], hasMore: false });

    // 2. BM25 full-text match returns both sessions and centers the late-match snippet
    const ftsRes = await fetch(`${hub.url}/api/managed/sessions/search?q=SQLite+lock`, {
      headers: authHeaders,
    });
    assert.equal(ftsRes.status, 200);
    const ftsJson = (await ftsRes.json()) as {
      ok: boolean;
      query: string;
      hasMore: boolean;
      items: Array<{
        sessionId: string;
        sessionTitle: string;
        messageId: string;
        role: string;
        snippet: string;
      }>;
    };
    assert.equal(ftsJson.ok, true);
    assert.equal(ftsJson.query, 'SQLite lock');
    assert.equal(ftsJson.hasMore, false);
    assert.equal(ftsJson.items.length, 2);
    const s1Hit = ftsJson.items.find((item) => item.sessionId === s1.id);
    assert.ok(s1Hit, 'Expected match from s1');
    assert.equal(s1Hit.sessionTitle, 'Fix hub crash on startup');
    assert.match(s1Hit.snippet, /SQLite lock/i);
    assert.ok(s1Hit.snippet.startsWith('…'), 'Expected centered snippet with leading ellipsis');
    assert.ok(s1Hit.snippet.length <= 260);

    // 3. limit clamping and hasMore: limit=0 clamps to 1 (hasMore=true since 2 hits exist); limit=99 clamps to 50
    const clampLowRes = await fetch(
      `${hub.url}/api/managed/sessions/search?q=SQLite+lock&limit=0`,
      { headers: authHeaders },
    );
    assert.equal(clampLowRes.status, 200);
    const clampLowJson = (await clampLowRes.json()) as { items: unknown[]; hasMore: boolean };
    assert.equal(clampLowJson.items.length, 1);
    assert.equal(clampLowJson.hasMore, true);

    const clampHighRes = await fetch(
      `${hub.url}/api/managed/sessions/search?q=SQLite+lock&limit=99&days=999`,
      { headers: authHeaders },
    );
    assert.equal(clampHighRes.status, 200);
    const clampHighJson = (await clampHighRes.json()) as {
      ok: boolean;
      items: unknown[];
      hasMore: boolean;
    };
    assert.equal(clampHighJson.ok, true);
    assert.equal(clampHighJson.items.length, 2);
    assert.equal(clampHighJson.hasMore, false);

    // 3b. Overflow pagination across >12 hits and 50-item server cap
    const s4 = hub.managedAgentHost.createSession({ title: 'Rollout log' });
    for (let i = 1; i <= 52; i += 1) {
      hub.managedAgentHost.appendLiveMessage(s4.id, {
        role: 'assistant',
        text: `Canary rollout checkpoint ${i} succeeded.`,
      });
    }
    const page12Res = await fetch(
      `${hub.url}/api/managed/sessions/search?q=checkpoint&limit=12`,
      { headers: authHeaders },
    );
    assert.equal(page12Res.status, 200);
    const page12Json = (await page12Res.json()) as {
      ok: boolean;
      items: unknown[];
      hasMore: boolean;
    };
    assert.equal(page12Json.ok, true);
    assert.equal(page12Json.items.length, 12);
    assert.equal(page12Json.hasMore, true);

    const page50Res = await fetch(
      `${hub.url}/api/managed/sessions/search?q=checkpoint&limit=99`,
      { headers: authHeaders },
    );
    assert.equal(page50Res.status, 200);
    const page50Json = (await page50Res.json()) as {
      ok: boolean;
      items: unknown[];
      hasMore: boolean;
    };
    assert.equal(page50Json.ok, true);
    assert.equal(page50Json.items.length, 50);
    assert.equal(page50Json.hasMore, true);

    // 4. CJK search works via CJK 2-gram FTS5 tokenization
    const cjkRes = await fetch(
      `${hub.url}/api/managed/sessions/search?q=${encodeURIComponent('东京酒店')}`,
      { headers: authHeaders },
    );
    assert.equal(cjkRes.status, 200);
    const cjkJson = (await cjkRes.json()) as {
      ok: boolean;
      items: Array<{ sessionId: string; snippet: string }>;
    };
    assert.equal(cjkJson.items.length, 1);
    assert.equal(cjkJson.items[0]!.sessionId, s3.id);
    assert.ok(cjkJson.items[0]!.snippet.includes('东京酒店'));

    // 5. Substring/punctuation fallback works when FTS5 tokenization does not match directly
    const subRes = await fetch(
      `${hub.url}/api/managed/sessions/search?q=${encodeURIComponent('#ERR-9941/alpha')}`,
      { headers: authHeaders },
    );
    assert.equal(subRes.status, 200);
    const subJson = (await subRes.json()) as {
      ok: boolean;
      items: Array<{ sessionId: string; snippet: string }>;
    };
    assert.equal(subJson.items.length, 1);
    assert.equal(subJson.items[0]!.sessionId, s3.id);
    assert.ok(subJson.items[0]!.snippet.includes('#ERR-9941/alpha'));
  });

  it('bounds hot-path reads in interact, appendLiveMessage, POST /prompt, POST /steer, POST /ask, and POST /interact without calling getSessionDetail', async () => {
    const baseDataDir = makeTempDir('bounded-hot-paths-data');
    const workspaceDir = makeTempDir('bounded-hot-paths-ws');

    let releaseTurn: (() => void) | null = null;
    let turnReleased = false;
    const releaseTurnNow = () => {
      turnReleased = true;
      releaseTurn?.();
    };

    const writeSse = (res: ServerResponse, content: string) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(
        `data: ${JSON.stringify({ id: 'chatcmpl_mock', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'gpt-5.4', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: 'chatcmpl_mock', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'gpt-5.4', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    };

    const mockLlmServer = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString('utf8');
        if (rawBody.includes('Status check?') || rawBody.includes('<live_execution_snapshot>')) {
          writeSse(res, 'Sidecar answer: running smoothly.');
          return;
        }
        if (!turnReleased) {
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
        }
        writeSse(res, 'Done!');
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));
    const llmPort = (mockLlmServer.address() as { port: number }).port;

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
    });

    try {
      const authHeaders = {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      };

      const cfgRes = await fetch(`${hub.url}/api/managed/providers/config`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: `http://127.0.0.1:${llmPort}/v1`,
          model: 'gpt-5.4',
          apiKey: 'sk-bounded-hot-path-test-key',
          effortMode: 'low',
        }),
      });
      assert.equal(cfgRes.status, 200);

      const mainSummary = hub.managedAgentHost.getOrCreateMainSession();
      assert.equal((mainSummary as unknown as { messages?: unknown }).messages, undefined);

      // Spy on ManagedSessionStore.prototype.getSessionDetail to ensure hot paths never call it
      const origGetSessionDetail = ManagedSessionStore.prototype.getSessionDetail;
      let getSessionDetailCalls = 0;
      ManagedSessionStore.prototype.getSessionDetail = function (...args) {
        getSessionDetailCalls += 1;
        return origGetSessionDetail.apply(this, args);
      };

      try {
        // 1. appendLiveMessage deduplicates within 4s using bounded listRecentMessages(2)
        hub.managedAgentHost.appendLiveMessage?.(mainSummary.id, {
          role: 'user',
          text: 'Voice hello world',
          channel: 'voice',
        });
        hub.managedAgentHost.appendLiveMessage?.(mainSummary.id, {
          role: 'user',
          text: 'Voice hello world',
          channel: 'voice',
        });
        assert.equal(getSessionDetailCalls, 0, 'appendLiveMessage must not call getSessionDetail');

        // 2. POST /api/managed/interact returns slim ManagedSessionSummary and avoids getSessionDetail
        const interactRes = await fetch(`${hub.url}/api/managed/interact`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            text: 'Hello Hi0 from interact',
            channel: 'orb',
          }),
        });
        assert.equal(interactRes.status, 200);
        const interactJson = (await interactRes.json()) as {
          ok: boolean;
          session: { id: string; messages?: unknown };
          userMessage?: { id: string; text: string };
        };
        assert.equal(interactJson.ok, true);
        assert.equal(interactJson.session.messages, undefined);
        assert.equal(interactJson.userMessage?.text, 'Hello Hi0 from interact');
        assert.equal(getSessionDetailCalls, 0, 'POST /interact must not call getSessionDetail');

        // 3. POST /steer while running returns slim ManagedSessionSummary + userMessage
        const steerRes = await fetch(
          `${hub.url}/api/managed/sessions/${encodeURIComponent(mainSummary.id)}/steer`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ text: 'Adjust course slightly' }),
          },
        );
        assert.equal(steerRes.status, 200);
        const steerJson = (await steerRes.json()) as {
          ok: boolean;
          mode: string;
          session: { id: string; messages?: unknown };
          userMessage?: { id: string; text: string; mode?: string };
        };
        assert.equal(steerJson.ok, true);
        assert.equal(steerJson.mode, 'steer');
        assert.equal(steerJson.session.messages, undefined);
        assert.equal(steerJson.userMessage?.text, 'Adjust course slightly');
        assert.equal(getSessionDetailCalls, 0, 'POST /steer must not call getSessionDetail');

        // 4. POST /ask while running returns slim ManagedSessionSummary
        const askRes = await fetch(
          `${hub.url}/api/managed/sessions/${encodeURIComponent(mainSummary.id)}/ask`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ text: 'Status check?' }),
          },
        );
        assert.equal(askRes.status, 200);
        const askJson = (await askRes.json()) as {
          ok: boolean;
          mode: string;
          session: { id: string; messages?: unknown };
        };
        assert.equal(askJson.ok, true);
        assert.equal(askJson.mode, 'ask');
        assert.equal(askJson.session.messages, undefined);
        assert.equal(getSessionDetailCalls, 0, 'POST /ask must not call getSessionDetail');

        releaseTurnNow();
      } finally {
        ManagedSessionStore.prototype.getSessionDetail = origGetSessionDetail;
      }

      // 5. Explicit GET /api/managed/sessions/:id still returns full ManagedSessionDetail
      // and confirms deduplicated live message (only 1 'Voice hello world')
      const detailRes = await fetch(
        `${hub.url}/api/managed/sessions/${encodeURIComponent(mainSummary.id)}`,
        { headers: authHeaders },
      );
      assert.equal(detailRes.status, 200);
      const detailJson = (await detailRes.json()) as {
        ok: boolean;
        session: { messages: Array<{ role: string; text: string }> };
      };
      assert.ok(Array.isArray(detailJson.session.messages));
      const voiceDupCount = detailJson.session.messages.filter(
        (m) => m.text === 'Voice hello world',
      ).length;
      assert.equal(voiceDupCount, 1, '4-second appendLiveMessage deduplication must be preserved');
    } finally {
      releaseTurnNow();
      await hub.close();
      await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
      rmSync(baseDataDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
