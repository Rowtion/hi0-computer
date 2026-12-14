import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { searchCodeModeRecipes } from '../src/code-mode-recipes.js';
import { InputArbiter } from '../src/index.js';
import {
  createMcpAppLiveController,
  detectMcpAppHostProfile,
  HI0_MCP_APP_RESOURCE_URI,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  McpViewerGrantStore,
  readHi0McpAppResourceByUri,
} from '../src/mcp-app.js';
import { createHubServer } from '../src/server.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';

function waitWsFailure(url: string, headers?: Record<string, string>): Promise<number | string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('Timed out waiting for WebSocket failure'));
    }, 4000);
    ws.once('open', () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error(`Expected WS rejection, but connected: ${url}`));
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      resolve(err.message);
    });
  });
}

interface BufferedWs {
  ws: WebSocket;
  nextJson: (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}

function connectWs(url: string, headers?: Record<string, string>): Promise<BufferedWs> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];

    ws.on('message', (raw) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      const idx = waiters.findIndex((w) => w.predicate(parsed));
      if (idx >= 0) {
        const [waiter] = waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      } else {
        queue.push(parsed);
      }
    });

    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out connecting WS: ${url}`));
    }, 4000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve({
        ws,
        nextJson: (predicate, timeoutMs = 4000) => {
          const queuedIdx = queue.findIndex(predicate);
          if (queuedIdx >= 0) {
            const [hit] = queue.splice(queuedIdx, 1);
            return Promise.resolve(hit);
          }
          return new Promise((resolveMsg, rejectMsg) => {
            const waitTimer = setTimeout(() => {
              const i = waiters.findIndex((w) => w.resolve === resolveMsg);
              if (i >= 0) waiters.splice(i, 1);
              rejectMsg(new Error('Timed out waiting for WS JSON message'));
            }, timeoutMs);
            waiters.push({ predicate, resolve: resolveMsg, timer: waitTimer });
          });
        },
        close: () => ws.close(),
      });
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`WS rejected with HTTP ${res.statusCode}`));
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test('MCP Apps SEP-1865 negotiation, token isolation, WS viewer stream, and takeover fencing', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-app-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // Register a test agent user (human-confirmed)
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'antigravity-test', displayName: 'Antigravity Test' }),
    });
    assert.equal(regRes.status, 200);
    const regJson = (await regRes.json()) as { token?: string };
    assert.ok(regJson.token);
    const mcpAuth = { Authorization: `Bearer ${regJson.token}` };

    // 1. Non-UI MCP client keeps exact 4 Code Mode tools with zero _meta.ui noise
    const plainInit = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'plain-cli' },
          capabilities: {},
        },
      }),
    });
    assert.equal(plainInit.status, 200);
    const plainSid = plainInit.headers.get('mcp-session-id')!;
    const plainInitBody = (await plainInit.json()) as {
      result: { capabilities: Record<string, unknown> };
    };
    assert.equal(plainInitBody.result.capabilities.extensions, undefined);

    const plainToolsRes = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': plainSid, ...mcpAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const plainToolsBody = (await plainToolsRes.json()) as {
      result: { tools: Array<{ name: string; _meta?: unknown }> };
    };
    assert.deepEqual(
      plainToolsBody.result.tools.map((t) => t.name),
      ['hi0_search', 'hi0_execute', 'hi0_screenshot', 'human_takeover'],
    );
    assert.equal(
      plainToolsBody.result.tools.some((t) => t._meta !== undefined),
      false,
    );

    // 2. MCP Apps host advertises io.modelcontextprotocol/ui capability
    const uiInit = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity-ui' },
          capabilities: {
            extensions: {
              [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
            },
          },
        },
      }),
    });
    assert.equal(uiInit.status, 200);
    const uiSid = uiInit.headers.get('mcp-session-id')!;
    const uiInitBody = (await uiInit.json()) as {
      result: {
        capabilities: {
          extensions?: Record<string, { mimeTypes?: string[] }>;
        };
      };
    };
    assert.deepEqual(uiInitBody.result.capabilities.extensions?.[MCP_APP_EXTENSION_ID]?.mimeTypes, [
      MCP_APP_MIME_TYPE,
    ]);

    // tools/list includes _meta.ui, Antigravity aux_pane + global entrypoints, and 3 app-only tools (7 total; Studio removed)
    const uiToolsRes = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid, ...mcpAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }),
    });
    const uiToolsBody = (await uiToolsRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          title?: string;
          inputSchema?: { required?: string[] };
          _meta?: Record<string, unknown>;
        }>;
      };
    };
    const toolsByName = new Map(uiToolsBody.result.tools.map((t) => [t.name, t]));
    assert.equal(toolsByName.size, 7);

    const execTool = toolsByName.get('hi0_execute');
    assert.equal(execTool?.title, 'Hi0 Computer');
    assert.equal(execTool?.inputSchema?.required?.includes('code') ?? false, false);
    assert.deepEqual(execTool?._meta?.ui, { resourceUri: HI0_MCP_APP_RESOURCE_URI });
    assert.equal(execTool?._meta?.['ui/resourceUri'], HI0_MCP_APP_RESOURCE_URI);
    const agyEntrypoints = (
      execTool?._meta?.['com.google.antigravity/ui'] as {
        entrypoints?: Array<{ type: string; title: string }>;
      }
    )?.entrypoints;
    assert.deepEqual(
      agyEntrypoints?.map((e) => e.type),
      ['aux_pane', 'global'],
    );

    assert.deepEqual(toolsByName.get('human_takeover')?._meta?.ui, {
      resourceUri: HI0_MCP_APP_RESOURCE_URI,
    });
    assert.equal(toolsByName.get('hi0_screenshot')?._meta, undefined);
    assert.equal(toolsByName.get('hi0_search')?._meta, undefined);

    for (const hiddenName of ['hi0_app_frame', 'hi0_app_control', 'hi0_app_input']) {
      assert.deepEqual(toolsByName.get(hiddenName)?._meta?.ui, { visibility: ['app'] });
    }

    // 3. resources/list and resources/read serve single-file Live Desktop MCP App HTML bundle with connectDomains + frameDomains CSP
    const resList = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid, ...mcpAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'resources/list', params: {} }),
    });
    const resListBody = (await resList.json()) as {
      result: {
        resources: Array<{
          uri: string;
          mimeType: string;
          _meta?: { ui?: { csp?: { connectDomains?: string[]; frameDomains?: string[] } } };
        }>;
      };
    };
    const appDescriptor = resListBody.result.resources.find(
      (r) => r.uri === HI0_MCP_APP_RESOURCE_URI,
    );
    assert.ok(appDescriptor);
    assert.equal(appDescriptor.mimeType, MCP_APP_MIME_TYPE);
    assert.ok(
      appDescriptor._meta?.ui?.csp?.connectDomains?.includes(`ws://127.0.0.1:${hub.port}`),
    );
    assert.ok(
      appDescriptor._meta?.ui?.csp?.frameDomains?.includes(`http://127.0.0.1:${hub.port}`),
    );
    assert.equal(
      resListBody.result.resources.some((r) => r.uri === 'ui://hi0/present-card.html'),
      false,
    );

    const resRead = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'resources/read',
        params: { uri: HI0_MCP_APP_RESOURCE_URI },
      }),
    });
    const resReadBody = (await resRead.json()) as {
      result: {
        contents: Array<{
          uri: string;
          mimeType: string;
          text: string;
          _meta?: { ui?: { csp?: { connectDomains?: string[] } } };
        }>;
      };
    };
    const appContent = resReadBody.result.contents[0];
    assert.equal(appContent?.uri, HI0_MCP_APP_RESOURCE_URI);
    assert.equal(appContent?.mimeType, MCP_APP_MIME_TYPE);
    assert.ok(appContent.text.startsWith('<!doctype html>'));
    assert.ok(Buffer.byteLength(appContent.text, 'utf8') < 10 * 1024 * 1024);
    assert.match(appContent.text, /id="console-frame"/i);
    assert.doesNotMatch(appContent.text, /<script[^>]+src=/i);
    assert.ok(appContent._meta?.ui?.csp?.connectDomains?.includes(`http://127.0.0.1:${hub.port}`));

    // 4. Entrypoint launch hi0_execute({}) delivers scoped viewer grant ONLY in _meta, NEVER in content
    const launchRes = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const launchBody = (await launchRes.json()) as {
      result: {
        isError: boolean;
        content: Array<{ type: string; text?: string }>;
        structuredContent?: { mode?: string };
        _meta?: { 'hi0/viewer'?: { wsUrl: string; httpUrl: string; token: string } };
      };
    };
    assert.equal(launchBody.result.isError, false);
    assert.equal(launchBody.result.structuredContent?.mode, 'live_viewer');
    const viewerMeta = launchBody.result._meta?.['hi0/viewer'];
    assert.ok(viewerMeta?.token && viewerMeta.token.length >= 32);
    assert.equal(viewerMeta.wsUrl, `ws://127.0.0.1:${hub.port}/ws/mcp-viewer`);
    assert.equal(viewerMeta.httpUrl, `http://127.0.0.1:${hub.port}`);
    assert.equal(
      JSON.stringify(launchBody.result.content).includes(viewerMeta.token),
      false,
      'Viewer grant token must never leak into model-visible content',
    );

    // 5. Mutating app-only tools reject missing/forged viewerToken (prevents prompt-injected LLM calls)
    const badCtrlRes = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'hi0_app_control', arguments: { action: 'takeover' } },
      }),
    });
    const badCtrlBody = (await badCtrlRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(badCtrlBody.result.isError, true);
    assert.match(badCtrlBody.result.content[0]?.text ?? '', /INVALID_VIEWER_TOKEN/);

    // Input rejected while in AGENT_CONTROL even with valid token
    const gatedInputRes = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: {
          name: 'hi0_app_input',
          arguments: { kind: 'click', x: 100, y: 100, viewerToken: viewerMeta.token },
        },
      }),
    });
    const gatedInputBody = (await gatedInputRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(gatedInputBody.result.isError, true);
    assert.match(gatedInputBody.result.content[0]?.text ?? '', /TAKEOVER_REQUIRED/);

    // Valid token allows takeover & handback with epoch fencing
    const epochBefore = hub.arbiter.getSnapshot().epoch;
    const takeOverRes = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: {
          name: 'hi0_app_control',
          arguments: { action: 'takeover', viewerToken: viewerMeta.token },
        },
      }),
    });
    const takeOverBody = (await takeOverRes.json()) as { result: { isError: boolean } };
    assert.equal(takeOverBody.result.isError, false);
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().locked, true);

    const handBackRes = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 18,
        method: 'tools/call',
        params: {
          name: 'hi0_app_control',
          arguments: { action: 'handback', viewerToken: viewerMeta.token },
        },
      }),
    });
    const handBackBody = (await handBackRes.json()) as { result: { isError: boolean } };
    assert.equal(handBackBody.result.isError, false);
    assert.equal(hub.arbiter.getSnapshot().state, 'AGENT_CONTROL');
    assert.equal(hub.arbiter.getSnapshot().epoch, epochBefore + 1);

    // 6. /ws/mcp-viewer rejects missing/bad token and untrusted cross-origin, accepts sandboxed Origin: null with valid token,
    //    while /ws/control still strictly rejects Origin: null
    const noTokenRejection = await waitWsFailure(viewerMeta.wsUrl, { Origin: 'null' });
    assert.equal(noTokenRejection, 403);

    const evilViewerOrigin = await waitWsFailure(`${viewerMeta.wsUrl}?token=${viewerMeta.token}`, {
      Origin: 'https://evil.example',
    });
    assert.equal(evilViewerOrigin, 403);

    const controlNullOrigin = await waitWsFailure(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: 'null' },
    );
    assert.equal(controlNullOrigin, 403);

    const client = await connectWs(`${viewerMeta.wsUrl}?token=${viewerMeta.token}`, {
      Origin: 'null',
    });
    try {
      const initialStateMsg = await client.nextJson((m) => m.type === 'state');
      assert.equal(
        (initialStateMsg.state as { controlState?: string }).controlState,
        'AGENT_CONTROL',
      );

      // Sending input while AGENT_CONTROL fails closed
      const errPromise = client.nextJson((m) => m.type === 'error');
      client.ws.send(JSON.stringify({ type: 'input', kind: 'click', x: 50, y: 50 }));
      const errMsg = await errPromise;
      assert.match(String(errMsg.error ?? ''), /TAKEOVER_REQUIRED/);

      // Takeover over WS transitions arbiter and pushes updated state
      const takeStatePromise = client.nextJson(
        (m) =>
          m.type === 'state' &&
          (m.state as { controlState?: string })?.controlState === 'HUMAN_TAKEOVER',
      );
      client.ws.send(JSON.stringify({ type: 'takeover' }));
      await takeStatePromise;
      assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');

      // Pin / unpin window over WS keeps pinnedWindowId synced cleanly
      const unpinPromise = client.nextJson(
        (m) => m.type === 'state' && (m.state as { pinnedWindowId?: string | null })?.pinnedWindowId === null,
      );
      client.ws.send(JSON.stringify({ type: 'pin_window', windowId: null }));
      await unpinPromise;

      // Handback over WS returns AGENT_CONTROL and bumps epoch
      const epochBeforeWsHandback = hub.arbiter.getSnapshot().epoch;
      const backStatePromise = client.nextJson(
        (m) =>
          m.type === 'state' &&
          (m.state as { controlState?: string })?.controlState === 'AGENT_CONTROL',
      );
      client.ws.send(JSON.stringify({ type: 'handback' }));
      await backStatePromise;
      assert.equal(hub.arbiter.getSnapshot().epoch, epochBeforeWsHandback + 1);
    } finally {
      client.close();
    }

    // 7. DELETE /mcp revokes viewer grant token
    const delRes = await fetch(`${hub.url}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': uiSid, ...mcpAuth },
    });
    assert.equal(delRes.status, 204);

    const revokedRejection = await waitWsFailure(
      `${viewerMeta.wsUrl}?token=${viewerMeta.token}`,
      { Origin: 'null' },
    );
    assert.equal(revokedRejection, 403);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('MCP Apps host profile routing distinguishes Antigravity, OpenAI (ChatGPT/Codex), and inline-only hosts (Claude Desktop)', async () => {
  assert.equal(detectMcpAppHostProfile(undefined), 'none');
  assert.equal(
    detectMcpAppHostProfile({
      clientInfo: { name: 'antigravity-desktop' },
      capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
    }),
    'antigravity',
  );
  assert.equal(
    detectMcpAppHostProfile({
      clientInfo: { name: 'agy' },
      capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
    }),
    'antigravity',
  );
  assert.equal(
    detectMcpAppHostProfile({
      clientInfo: { name: 'custom-ide' },
      capabilities: {
        extensions: {
          [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
          'com.google.antigravity/ui': {},
        },
      },
    }),
    'antigravity',
  );
  assert.equal(
    detectMcpAppHostProfile({
      clientInfo: { name: 'ChatGPT' },
      capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
    }),
    'openai',
  );
  assert.equal(
    detectMcpAppHostProfile({
      clientInfo: { name: 'codex-desktop' },
      capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
    }),
    'openai',
  );
  assert.equal(
    detectMcpAppHostProfile({
      clientInfo: { name: 'custom-openai-host' },
      capabilities: {
        extensions: {
          [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
          'openai/ui': {},
        },
      },
    }),
    'openai',
  );
  assert.equal(
    detectMcpAppHostProfile({
      clientInfo: { name: 'claude-desktop' },
      capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
    }),
    'inline',
  );

  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-inline-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'claude-desktop', displayName: 'Claude Desktop' }),
    });
    assert.equal(regRes.status, 200);
    const claudeJson = (await regRes.json()) as { token?: string };
    assert.ok(claudeJson.token);
    const claudeAuth = { Authorization: `Bearer ${claudeJson.token}` };

    const initRes = await fetch(`${hub.url}/mcp?user=claude-desktop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...claudeAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'claude-desktop' },
          capabilities: {
            extensions: {
              [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
            },
          },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id')!;

    const listRes = await fetch(`${hub.url}/mcp?user=claude-desktop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...claudeAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listBody = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema?: { required?: string[] };
          _meta?: Record<string, unknown>;
        }>;
      };
    };
    const toolsByName = new Map(listBody.result.tools.map((t) => [t.name, t]));
    assert.equal(toolsByName.size, 7);

    // Inline hosts MUST NOT attach UI to high-frequency hi0_execute
    const execTool = toolsByName.get('hi0_execute');
    assert.equal(execTool?._meta, undefined);
    assert.equal(execTool?.inputSchema?.required?.includes('code'), true);

    // Inline hosts attach inline live view to hi0_screenshot + human_takeover
    assert.deepEqual(toolsByName.get('hi0_screenshot')?._meta?.ui, {
      resourceUri: HI0_MCP_APP_RESOURCE_URI,
    });
    assert.equal(toolsByName.get('hi0_screenshot')?._meta?.['com.google.antigravity/ui'], undefined);
    assert.deepEqual(toolsByName.get('human_takeover')?._meta?.ui, {
      resourceUri: HI0_MCP_APP_RESOURCE_URI,
    });

    // Zero-arg hi0_execute({}) is NOT a live-viewer entrypoint on inline-only hosts
    const emptyExecRes = await fetch(`${hub.url}/mcp?user=claude-desktop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...claudeAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const emptyExecBody = (await emptyExecRes.json()) as {
      result: { isError: boolean; structuredContent?: { mode?: string } };
    };
    assert.equal(emptyExecBody.result.isError, true);
    assert.notEqual(emptyExecBody.result.structuredContent?.mode, 'live_viewer');

    // OpenAI ChatGPT.app / Codex session gets @openai/mcp-extensions global + thread entrypoints on hi0_execute
    const regCodex = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'codex', displayName: 'Codex' }),
    });
    assert.equal(regCodex.status, 200);
    const codexJson = (await regCodex.json()) as { token?: string };
    assert.ok(codexJson.token);
    const codexAuth = { Authorization: `Bearer ${codexJson.token}` };

    const oaiInitRes = await fetch(`${hub.url}/mcp?user=codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...codexAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 20,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'ChatGPT' },
          capabilities: {
            extensions: {
              [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
            },
          },
        },
      }),
    });
    assert.equal(oaiInitRes.status, 200);
    const oaiSid = oaiInitRes.headers.get('mcp-session-id')!;

    const oaiListRes = await fetch(`${hub.url}/mcp?user=codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': oaiSid, ...codexAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} }),
    });
    const oaiListBody = (await oaiListRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          title?: string;
          inputSchema?: { required?: string[] };
          _meta?: Record<string, unknown>;
        }>;
      };
    };
    const oaiTools = new Map(oaiListBody.result.tools.map((t) => [t.name, t]));
    const oaiExec = oaiTools.get('hi0_execute');
    assert.equal(oaiExec?.title, 'Hi0 Computer');
    assert.equal(oaiExec?.inputSchema?.required?.includes('code') ?? false, false);
    assert.deepEqual(oaiExec?._meta?.ui, { resourceUri: HI0_MCP_APP_RESOURCE_URI });
    const oaiEntrypoints = (
      oaiExec?._meta?.['openai/ui'] as { entrypoints?: Array<{ type: string; title: string }> }
    )?.entrypoints;
    assert.deepEqual(
      oaiEntrypoints?.map((e) => e.type),
      ['global', 'thread'],
    );
    assert.equal(oaiTools.get('hi0_search')?._meta, undefined);
    assert.equal(oaiTools.get('hi0_screenshot')?._meta, undefined);
    assert.deepEqual(oaiTools.get('human_takeover')?._meta?.ui, {
      resourceUri: HI0_MCP_APP_RESOURCE_URI,
    });

    // Zero-arg hi0_execute({}) launches the Live Viewer cleanly on OpenAI hosts too
    const oaiLaunchRes = await fetch(`${hub.url}/mcp?user=codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': oaiSid, ...codexAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const oaiLaunchBody = (await oaiLaunchRes.json()) as {
      result: {
        isError: boolean;
        structuredContent?: { mode?: string };
        _meta?: { 'hi0/viewer'?: { token?: string } };
      };
    };
    assert.equal(oaiLaunchBody.result.isError, false);
    assert.equal(oaiLaunchBody.result.structuredContent?.mode, 'live_viewer');
    assert.ok((oaiLaunchBody.result._meta?.['hi0/viewer']?.token ?? '').length >= 32);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Live Desktop side pane: named AI cursor streaming, headless activity console snapshot, and 0ms first-click WS takeover queue', async () => {
  const arbiter = new InputArbiter('AGENT_CONTROL');
  const grantStore = new McpViewerGrantStore();
  const pointerCalls: Array<{ action: string; x?: number; y?: number }> = [];

  const mockShadow = {
    isConnected: () => true,
    ensureConnected: async () => undefined,
    getViewport: () => ({ width: 1280, height: 800 }),
    getStageSnapshot: () => ({
      windows: [
        {
          key: 'win-calc',
          title: 'LibreOffice Calc',
          appId: 'libreoffice-calc',
          x: 80,
          y: 60,
          width: 960,
          height: 640,
          focused: true,
          maximized: false,
          minimized: false,
          order: 1,
        },
      ],
    }),
    getCommitSeq: () => 7,
    captureActiveWindowJpeg: () => ({
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      width: 960,
      height: 640,
      offsetX: 80,
      offsetY: 60,
      windowId: 'win-calc',
      title: 'LibreOffice Calc',
      appId: 'libreoffice-calc',
      commitSeq: 7,
    }),
    pointerAction: async (p: { action: string; x?: number; y?: number }) => {
      pointerCalls.push({ action: p.action, x: p.x, y: p.y });
    },
    typeText: async () => undefined,
    windowAction: async () => true,
  };

  let activePhase = 'Filling Q4 revenue model';
  const liveCtrl = createMcpAppLiveController({
    arbiter,
    shadow: mockShadow as never,
    grantStore,
    getHttpOrigin: () => 'http://127.0.0.1:17799',
    getActivePhase: () => activePhase,
    getActivitySnapshot: () => ({
      liveActivity: {
        actionId: 'act_1',
        agentName: 'Antigravity',
        agentColor: '#2bc268',
        tool: 'hi0_execute',
        status: 'running',
        phase: activePhase,
        summary: 'Generating Q4 model',
        language: 'python',
        outputTail: 'Wrote 48 formulas to Q4_Model.xlsx',
        startedAt: Date.now() - 1800,
      },
      recentActivities: [],
    }),
    performHumanTakeover: (clientId, locked) => {
      arbiter.takeover(clientId, { locked: locked ?? true });
    },
    performHumanHandback: async (clientId) => {
      arbiter.handback(clientId);
      return { clipboardCleared: true };
    },
  });

  const wsServer = createServer();
  const { WebSocketServer } = await import('ws');
  const wss = new WebSocketServer({ server: wsServer });
  wss.on('connection', (sock, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const grant = grantStore.validate(u.searchParams.get('token') ?? undefined);
    if (!grant) {
      sock.close(1008, 'Forbidden');
      return;
    }
    liveCtrl.attachWebSocket(sock, grant);
  });
  await new Promise<void>((r) => wsServer.listen(0, '127.0.0.1', () => r()));
  const wsPort = (wsServer.address() as net.AddressInfo).port;

  const grant = grantStore.issue('sess-live', 'antigravity-user');
  const client = await connectWs(`ws://127.0.0.1:${wsPort}/ws/mcp-viewer?token=${grant.token}`);
  try {
    const initMsg = await client.nextJson((m) => m.type === 'state');
    const initState = initMsg.state as {
      liveActivity?: { agentName: string; outputTail?: string };
      activePhase?: string;
    };
    assert.equal(initState.liveActivity?.agentName, 'Antigravity');
    assert.match(initState.liveActivity?.outputTail ?? '', /Q4_Model\.xlsx/);

    const cursorPromise = client.nextJson((m) => m.type === 'cursor');
    liveCtrl.notifyAgentCursor({
      x: 300,
      y: 220,
      width: 80,
      height: 28,
      kind: 'click',
      windowKey: 'win-calc',
      agentName: 'Antigravity',
      agentColor: '#2bc268',
      label: 'Clicking cell B12',
    });
    const cursorMsg = (await cursorPromise) as {
      cursor: { x: number; y: number; agentName: string; label: string; kind: string };
    };
    assert.equal(cursorMsg.cursor.x, 340);
    assert.equal(cursorMsg.cursor.y, 234);
    assert.equal(cursorMsg.cursor.agentName, 'Antigravity');
    assert.equal(cursorMsg.cursor.label, 'Clicking cell B12');
    assert.equal(cursorMsg.cursor.kind, 'click');

    const updatedCursorPromise = client.nextJson(
      (m) => m.type === 'cursor' && (m.cursor as { label?: string })?.label === 'Formatting currency totals',
    );
    activePhase = 'Formatting currency totals';
    liveCtrl.updateAgentCursorLabel('Formatting currency totals');
    await updatedCursorPromise;

    const takeoverStatePromise = client.nextJson(
      (m) => m.type === 'state' && (m.state as { controlState?: string })?.controlState === 'HUMAN_TAKEOVER',
    );
    client.ws.send(JSON.stringify({ type: 'takeover' }));
    client.ws.send(JSON.stringify({ type: 'input', kind: 'mouse_down', x: 240, y: 180 }));
    client.ws.send(JSON.stringify({ type: 'input', kind: 'mouse_up', x: 240, y: 180 }));
    await takeoverStatePromise;
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.deepEqual(pointerCalls, [
      { action: 'down', x: 240, y: 180 },
      { action: 'up', x: 240, y: 180 },
    ]);

    const humanSnap = await liveCtrl.buildStateSnapshot();
    assert.equal(humanSnap.cursor, null);
  } finally {
    client.close();
    liveCtrl.closeAll();
    wss.close();
    await new Promise<void>((r) => wsServer.close(() => r()));
  }
});

test('MCP App live viewer pushes frames immediately via ShadowCompositor.onCommit and renders screen-bound intent pill without stale debug card', async () => {
  const arbiter = new InputArbiter('AGENT_CONTROL');
  const grantStore = new McpViewerGrantStore();
  let commitSeq = 1;
  const commitListeners = new Set<(seq: number) => void>();

  const fakeShadow = {
    isConnected: () => true,
    ensureConnected: async () => undefined,
    getViewport: () => ({ width: 1280, height: 800 }),
    getCommitSeq: () => commitSeq,
    onCommit: (fn: (seq: number) => void) => {
      commitListeners.add(fn);
      return () => {
        commitListeners.delete(fn);
      };
    },
    getStageSnapshot: () => ({
      viewport: { width: 1280, height: 800 },
      focusedKey: 'win-browser',
      commitSeq,
      windows: [
        {
          key: 'win-browser',
          appId: 'chromium',
          title: 'GitHub Trending',
          x: 0,
          y: 0,
          width: 1280,
          height: 800,
          focused: true,
          minimized: false,
          maximized: true,
          order: 0,
          commitSeq,
        },
      ],
    }),
    captureActiveWindowJpegAsync: async () => ({
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      width: 1280,
      height: 800,
      offsetX: 0,
      offsetY: 0,
      windowId: 'win-browser',
      title: 'GitHub Trending',
      appId: 'chromium',
      commitSeq,
    }),
    pointerAction: async () => ({ ok: true }),
    typeText: async () => ({ ok: true }),
    windowAction: async () => ({ ok: true }),
  };

  let activePhase = 'Browsing GitHub Trending';
  const launchedApps: string[] = [];
  const liveCtrl = createMcpAppLiveController({
    arbiter,
    shadow: fakeShadow as unknown as ShadowCompositor,
    grantStore,
    getHttpOrigin: () => 'http://127.0.0.1:17799',
    getActivePhase: () => activePhase,
    performHumanTakeover: (clientId, locked) => arbiter.takeover(clientId, { locked: locked ?? true }),
    performHumanHandback: async (clientId) => {
      arbiter.handback(clientId);
      return { clipboardCleared: true };
    },
    launchQuickApp: async (appId) => {
      launchedApps.push(appId);
      return { ok: true };
    },
  });

  const wsServer = createServer();
  const { WebSocketServer } = await import('ws');
  const wss = new WebSocketServer({ server: wsServer });
  wss.on('connection', (sock, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const grant = grantStore.validate(u.searchParams.get('token') ?? undefined);
    if (!grant) {
      sock.close(1008, 'Forbidden');
      return;
    }
    liveCtrl.attachWebSocket(sock, grant);
  });
  await new Promise<void>((r) => wsServer.listen(0, '127.0.0.1', () => r()));
  const wsPort = (wsServer.address() as net.AddressInfo).port;

  const grant = grantStore.issue('sess-commit', 'antigravity-user');
  const client = await connectWs(`ws://127.0.0.1:${wsPort}/ws/mcp-viewer?token=${grant.token}`);
  try {
    // Wait for initial frame_meta (commitSeq=1)
    await client.nextJson((m) => m.type === 'frame_meta' && m.commitSeq === 1);
    assert.equal(commitListeners.size, 1, 'Live WS viewer must subscribe to ShadowCompositor.onCommit');

    // Wait past MIN_FRAME_INTERVAL_MS then emit commit=2 and confirm immediate push (<120ms, beating 180ms heartbeat!)
    await new Promise((r) => setTimeout(r, 35));
    const t0 = Date.now();
    commitSeq = 2;
    for (const fn of commitListeners) fn(commitSeq);
    await client.nextJson((m) => m.type === 'frame_meta' && m.commitSeq === 2);
    assert.ok(Date.now() - t0 < 120, 'Commit event must push frame immediately instead of waiting for heartbeat');

    // notifyStateChanged() must immediately push updated phase without waiting for 180ms poll heartbeat
    const tPhase = Date.now();
    activePhase = 'Reading Hacker News front page';
    liveCtrl.notifyStateChanged();
    await client.nextJson(
      (m) =>
        m.type === 'state' &&
        (m.state as { activePhase?: string } | undefined)?.activePhase ===
          'Reading Hacker News front page',
    );
    assert.ok(Date.now() - tPhase < 120, 'notifyStateChanged must push phase updates immediately');

    // Quick-launch app whitelist via hidden control tool
    const okLaunch = await liveCtrl.handleHiddenToolCall(
      'hi0_app_control',
      { action: 'launch_app', appId: 'chromium', viewerToken: grant.token },
      { sessionKey: 'sess-commit', userId: 'antigravity-user' },
    );
    assert.equal(okLaunch.isError, false);
    assert.deepEqual(launchedApps, ['chromium']);

    const badLaunch = await liveCtrl.handleHiddenToolCall(
      'hi0_app_control',
      { action: 'launch_app', appId: 'rm -rf /', viewerToken: grant.token },
      { sessionKey: 'sess-commit', userId: 'antigravity-user' },
    );
    assert.equal(badLaunch.isError, true);

    const res = readHi0McpAppResourceByUri(HI0_MCP_APP_RESOURCE_URI, 'http://127.0.0.1:17799');
    const html = res?.contents?.[0]?.text ?? '';
    assert.ok(html.includes('id="screen-intent"'), 'Live desktop UI must include screen-bound intent pill');
    assert.ok(html.includes('id="live-console"'), 'Live desktop UI must include active live console viewport');
    assert.ok(html.includes('id="idle-stage"'), 'Live desktop UI must include calm idle stage');
    assert.ok(html.includes('data-quick-app="chromium"'), 'Idle stage must include quick-launch dock');
    assert.ok(!html.includes('data-quick-app="nautilus"'), 'Idle stage must remove nautilus Files quick-launch button');
    assert.ok(!html.includes('<html lang="en">'), 'Live desktop HTML must not hardcode lang="en" over host locale');
    assert.ok(html.includes('visibilitychange'), 'Live desktop UI must pause hidden-tab polling');
    assert.ok(!html.includes('id="activity-card"'), 'Live desktop UI must remove stale debug activity-card');
  } finally {
    client.close();
    liveCtrl.closeAll();
    wss.close();
    await new Promise<void>((r) => wsServer.close(() => r()));
  }
});

test('/embed-desktop gates Space Console framing behind viewerToken while keeping / locked and allowing hi0.localhost', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-embed-desktop-'));
  const staticDir = join(tmp, 'static');
  const wsDir = join(tmp, 'workspace');
  mkdirSync(staticDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>Space Console</body></html>', 'utf8');

  const hub = await createHubServer({
    port: 0,
    staticDir,
    workspaceDir: wsDir,
    baseDataDir: join(tmp, 'data'),
  });
  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. Plain / remains locked against framing
    const rootRes = await fetch(`${hub.url}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(rootRes.headers.get('content-security-policy'), "frame-ancestors 'none'");

    // 2. /embed-desktop rejects missing or bogus token with 403 + DENY
    const missingRes = await fetch(`${hub.url}/embed-desktop`);
    assert.equal(missingRes.status, 403);
    assert.equal(missingRes.headers.get('x-frame-options'), 'DENY');
    const badRes = await fetch(`${hub.url}/embed-desktop?token=bogus`);
    assert.equal(badRes.status, 403);

    // 3. Register test user and issue a real viewer grant via MCP initialize + hi0_execute entrypoint
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'antigravity-embed', displayName: 'Antigravity Embed' }),
    });
    assert.equal(regRes.status, 200);
    const regJson = (await regRes.json()) as { token?: string };
    assert.ok(regJson.token);
    const mcpAuth = { Authorization: `Bearer ${regJson.token}` };

    const initRes = await fetch(`${hub.url}/mcp?user=antigravity-embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity', version: '1.0' },
          capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
        },
      }),
    });
    const sid = initRes.headers.get('mcp-session-id') ?? '';
    assert.ok(sid);

    const launchRes = await fetch(`${hub.url}/mcp?user=antigravity-embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const launchBody = (await launchRes.json()) as {
      result?: { _meta?: { 'hi0/viewer'?: { token?: string } } };
    };
    const token = launchBody.result?._meta?.['hi0/viewer']?.token ?? '';
    assert.ok(token.length > 10);

    // 4. Valid viewerToken serves Space Console HTML without X-Frame-Options: DENY
    const embedRes = await fetch(`${hub.url}/embed-desktop?embed=1&mcp=1&token=${encodeURIComponent(token)}`);
    assert.equal(embedRes.status, 200);
    assert.equal(embedRes.headers.get('x-frame-options'), null);
    assert.equal(embedRes.headers.get('cache-control'), 'no-store');
    assert.equal(embedRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(await embedRes.text(), /Space Console/);

    // 5. hi0.localhost:<port> is accepted as a trusted Hub Host and Origin
    const hi0OriginStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: hub.port,
          path: '/api/status',
          method: 'GET',
          headers: {
            Host: `hi0.localhost:${hub.port}`,
            Origin: `http://hi0.localhost:${hub.port}`,
          },
        },
        (res) => {
          res.resume();
          res.once('end', () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.once('error', rejectStatus);
      req.end();
    });
    assert.equal(hi0OriginStatus, 200);

    // 6. Connecting /ws/control?clientId=mcp-console with viewerToken registers liveViewerOpen
    const controlWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/ws/control?clientId=mcp-console&viewerToken=${encodeURIComponent(token)}`,
      {
        headers: { Origin: `http://hi0.localhost:${hub.port}` },
      },
    );
    await new Promise<void>((resolve, reject) => {
      controlWs.once('open', () => resolve());
      controlWs.once('error', reject);
    });
    try {
      const searchRes = await fetch(`${hub.url}/mcp?user=antigravity-embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...mcpAuth },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'hi0_search', arguments: { includeSdk: false } },
        }),
      });
      const searchBody = (await searchRes.json()) as {
        result?: { content?: Array<{ text?: string }> };
      };
      const parsed = JSON.parse(searchBody.result?.content?.[0]?.text ?? '{}') as {
        data?: { liveViewerOpen?: boolean };
      };
      assert.equal(parsed.data?.liveViewerOpen, true);
    } finally {
      controlWs.close();
    }
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-9, P1-11 & P1-3: quick-launch dock works in Idle/Takeover, and readonly viewers get canControl:false + blocked control/input over /ws/mcp-viewer', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-mcp-p1-9-11-'));
  const launchedApps: string[] = [];
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: tmp,
    hostBrowser: null,
    initialControlState: 'HUMAN_TAKEOVER',
    initialControlLocked: false,
    autoYieldOnAgentTask: true,
    vm: {
      runtime: 'apple-container',
      vmName: 'test-vm',
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: tmp,
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: tmp,
        apps: [],
      }),
      launchApp: async (app) => {
        launchedApps.push(app);
        return { ok: true };
      },
      installApp: async () => ({ ok: true }),
      reset: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: tmp,
        apps: [],
      }),
    },
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. Register Claude Desktop (inline) and a readonly user
    const claudeReg = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'claude-desktop', displayName: 'Claude Desktop' }),
    });
    assert.equal(claudeReg.status, 200);
    const claudeUser = (await claudeReg.json()) as { token: string };

    const roReg = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'ro-user', displayName: 'RO User', trustLevel: 'readonly' }),
    });
    assert.equal(roReg.status, 200);
    const roUser = (await roReg.json()) as { token: string };

    const claudeInit = await fetch(`${hub.url}/mcp?user=claude-desktop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${claudeUser.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'claude-desktop' },
          capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
        },
      }),
    });
    const claudeSid = claudeInit.headers.get('mcp-session-id')!;

    // P1-11: Claude Desktop (`inline`) refreshes Live Desktop grant via hi0_app_control(refresh_grant)
    const refreshRes = await fetch(`${hub.url}/mcp?user=claude-desktop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${claudeUser.token}`,
        'Mcp-Session-Id': claudeSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_app_control', arguments: { action: 'refresh_grant' } },
      }),
    });
    const refreshBody = (await refreshRes.json()) as {
      result: {
        isError: boolean;
        content: Array<{ text?: string }>;
        _meta?: { 'hi0/viewer'?: { token: string; wsUrl: string } };
      };
    };
    assert.equal(refreshBody.result.isError, false);
    const viewerToken = refreshBody.result._meta?.['hi0/viewer']?.token ?? '';
    assert.ok(viewerToken.length >= 32);
    assert.equal(JSON.stringify(refreshBody.result.content).includes(viewerToken), false);

    // P1-9: Quick-launch idle dock MUST succeed during Idle (idleYielded: true) AND owning viewer takeover
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().idleYielded, true);
    const launchIdleRes = await fetch(`${hub.url}/mcp?user=claude-desktop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${claudeUser.token}`,
        'Mcp-Session-Id': claudeSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'hi0_app_control',
          arguments: { action: 'launch_app', appId: 'chromium', viewerToken },
        },
      }),
    });
    const launchIdleBody = (await launchIdleRes.json()) as { result: { isError: boolean } };
    assert.equal(launchIdleBody.result.isError, false);
    assert.deepEqual(launchedApps, ['chromium']);

    // P1-11 & P1-3: Readonly user refreshes viewer grant (canControl: false) while blocked from shell execution,
    // interactive control actions, and /ws/mcp-viewer takeover/input/launch!
    const roInit = await fetch(`${hub.url}/mcp?user=ro-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roUser.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
        },
      }),
    });
    const roSid = roInit.headers.get('mcp-session-id')!;

    const roRefreshRes = await fetch(`${hub.url}/mcp?user=ro-user`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roUser.token}`,
        'Mcp-Session-Id': roSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'hi0_app_control', arguments: { action: 'refresh_grant' } },
      }),
    });
    const roRefreshBody = (await roRefreshRes.json()) as {
      result: { isError: boolean; _meta?: { 'hi0/viewer'?: { token: string; wsUrl: string; canControl?: boolean } } };
    };
    assert.equal(roRefreshBody.result.isError, false);
    const roViewer = roRefreshBody.result._meta?.['hi0/viewer'];
    assert.ok((roViewer?.token ?? '').length >= 32);
    assert.equal(roViewer?.canControl, false);

    // P1-3: Readonly viewer WS receives error when attempting takeover or launch_app
    const roWs = await connectWs(`${roViewer!.wsUrl}?token=${roViewer!.token}`, { Origin: 'null' });
    try {
      await roWs.nextJson((m) => m.type === 'state');
      const errP = roWs.nextJson((m) => m.type === 'error');
      roWs.ws.send(JSON.stringify({ type: 'takeover' }));
      const errMsg = await errP;
      assert.match(String(errMsg.error ?? ''), /read-only|READ_ONLY|permission/i);
    } finally {
      roWs.close();
    }

    const roEmptyExecRes = await fetch(`${hub.url}/mcp?user=ro-user`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roUser.token}`,
        'Mcp-Session-Id': roSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const roEmptyExecBody = (await roEmptyExecRes.json()) as {
      result: { isError: boolean; structuredContent?: { mode?: string } };
    };
    assert.equal(roEmptyExecBody.result.isError, false);
    assert.equal(roEmptyExecBody.result.structuredContent?.mode, 'live_viewer');

    const roCodeExecRes = await fetch(`${hub.url}/mcp?user=ro-user`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roUser.token}`,
        'Mcp-Session-Id': roSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: { code: 'print("pwn")' } },
      }),
    });
    const roCodeExecBody = (await roCodeExecRes.json()) as { result: { isError: boolean } };
    assert.equal(roCodeExecBody.result.isError, true);

    const roTakeoverRes = await fetch(`${hub.url}/mcp?user=ro-user`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roUser.token}`,
        'Mcp-Session-Id': roSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'hi0_app_control', arguments: { action: 'takeover' } },
      }),
    });
    const roTakeoverBody = (await roTakeoverRes.json()) as {
      result?: { isError?: boolean };
      error?: unknown;
    };
    assert.equal(Boolean(roTakeoverBody.error || roTakeoverBody.result?.isError), true);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Old Studio Apps are completely removed while keeping 4-tool Code Mode and Live Desktop MCP App', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-studio-removed-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'agy-default', displayName: 'Antigravity Default' }),
    });
    const regJson = (await regRes.json()) as { token?: string };
    assert.ok(regJson.token);
    const mcpAuth = { Authorization: `Bearer ${regJson.token}` };

    const initRes = await fetch(`${hub.url}/mcp?user=agy-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: {
            extensions: {
              [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
            },
          },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id')!;
    const initBody = (await initRes.json()) as {
      result: {
        instructions?: string;
        capabilities?: { extensions?: Record<string, { mimeTypes?: string[] }> };
      };
    };
    assert.deepEqual(initBody.result.capabilities?.extensions?.[MCP_APP_EXTENSION_ID]?.mimeTypes, [
      MCP_APP_MIME_TYPE,
    ]);
    assert.equal(initBody.result.instructions?.includes('hi0_present'), false);
    assert.equal(initBody.result.instructions?.includes('hi0.studio.serve_http'), false);

    // tools/list exposes 4 Code Mode tools + 3 Live Desktop viewer tools, with zero Studio tools
    const listRes = await fetch(`${hub.url}/mcp?user=agy-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...mcpAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listBody = (await listRes.json()) as {
      result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
    };
    const names = listBody.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'hi0_search',
      'hi0_execute',
      'hi0_screenshot',
      'human_takeover',
      'hi0_app_frame',
      'hi0_app_control',
      'hi0_app_input',
    ]);
    assert.equal(names.includes('hi0_present'), false);
    assert.equal(names.includes('hi0_present_rpc'), false);

    // resources/list includes live-desktop.html and omits present-card.html
    const resList = await fetch(`${hub.url}/mcp?user=agy-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...mcpAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} }),
    });
    const resListBody = (await resList.json()) as { result: { resources: Array<{ uri: string }> } };
    assert.equal(
      resListBody.result.resources.some((r) => r.uri === HI0_MCP_APP_RESOURCE_URI),
      true,
    );
    assert.equal(
      resListBody.result.resources.some((r) => r.uri === 'ui://hi0/present-card.html'),
      false,
    );

    // resources/read allows live-desktop.html and refuses present-card.html
    const readLive = await fetch(`${hub.url}/mcp?user=agy-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: HI0_MCP_APP_RESOURCE_URI },
      }),
    });
    const readLiveBody = (await readLive.json()) as { result?: { contents?: unknown[] } };
    assert.equal(readLiveBody.result?.contents?.length, 1);

    const readPresent = await fetch(`${hub.url}/mcp?user=agy-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: 'ui://hi0/present-card.html' },
      }),
    });
    const readPresentBody = (await readPresent.json()) as { error?: { code: number } };
    assert.equal(readPresentBody.error?.code, -32002);

    // hi0_search omits deliverable_studio recipe and hi0.studio.* SDK docs
    const defaultRecipes = searchCodeModeRecipes('blender 3d 工作室 微调');
    assert.equal(
      defaultRecipes.some((r) => r.id === 'deliverable_studio'),
      false,
    );
    const searchRes = await fetch(`${hub.url}/mcp?user=agy-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'hi0_search', arguments: { query: 'studio poster 3d' } },
      }),
    });
    const searchBody = (await searchRes.json()) as {
      result: { isError: boolean; content: Array<{ text?: string }> };
    };
    assert.equal(searchBody.result.isError, false);
    const searchText = searchBody.result.content[0]?.text ?? '';
    assert.equal(searchText.includes('deliverable_studio'), false);
    assert.equal(searchText.includes('hi0.studio.serve_http'), false);

    // Direct calls to hi0_present / hi0_present_rpc are cleanly rejected on both /mcp and /api/mcp/call
    for (const toolName of ['hi0_present', 'hi0_present_rpc']) {
      const blockedMcp = await fetch(`${hub.url}/mcp?user=agy-default`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...mcpAuth },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: toolName, arguments: { title: 'Blocked' } },
        }),
      });
      const blockedBody = (await blockedMcp.json()) as {
        result?: { isError?: boolean };
        error?: unknown;
      };
      assert.equal(Boolean(blockedBody.error || blockedBody.result?.isError), true);
    }

    const blockedRest = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpAuth },
      body: JSON.stringify({ tool: 'hi0_present', input: { title: 'Blocked' } }),
    });
    assert.equal(blockedRest.status, 400);

    // Studio HTTP endpoints return 404
    const healthRes = await fetch(`${hub.url}/api/mcp-app-proxy/health`, { headers: authHeaders });
    assert.equal(healthRes.status, 404);
    const openStudioRes = await fetch(`${hub.url}/api/space/studios/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ studioId: 'demo' }),
    });
    assert.equal(openStudioRes.status, 404);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});
