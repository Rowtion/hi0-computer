import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';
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
import {
  createMcpPresentController,
  HI0_MCP_PRESENT_RESOURCE_URI,
  HI0_MCP_PRESENT_RPC_TOOL_NAME,
  HI0_MCP_PRESENT_TOOL_NAME,
  HI0_PRESENT_TOOL_DEFINITION,
  injectHi0BridgeIntoHtml,
  McpPresentGrantStore,
  sanitizeStudioScriptPath,
} from '../src/mcp-present.js';
import { searchCodeModeRecipes } from '../src/code-mode-recipes.js';
import { HI0_PYTHON_STUDIO_SDK_SOURCE } from '../src/studio-sdk-runtime.js';
import { createHubServer } from '../src/server.js';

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
    enableStudioApps: true,
  });

  try {
    // Register a test agent user (human-confirmed)
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'antigravity-test', displayName: 'Antigravity Test' }),
    });
    assert.equal(regRes.status, 200);

    // 1. Non-UI MCP client keeps exact 4 Code Mode tools with zero _meta.ui noise
    const plainInit = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': plainSid },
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
      headers: { 'Content-Type': 'application/json' },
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

    // tools/list includes _meta.ui, Antigravity aux_pane + global entrypoints, and 3 app-only tools
    const uiToolsRes = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid },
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
    assert.equal(toolsByName.size, 9);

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
    // Deliverable Studios always render inline in chat; right-side pane stays dedicated to Live Desktop
    assert.deepEqual(toolsByName.get(HI0_MCP_PRESENT_TOOL_NAME)?._meta?.ui, {
      resourceUri: HI0_MCP_PRESENT_RESOURCE_URI,
    });
    assert.equal(toolsByName.get(HI0_MCP_PRESENT_TOOL_NAME)?._meta?.['com.google.antigravity/ui'], undefined);
    assert.equal(toolsByName.get('hi0_screenshot')?._meta, undefined);
    // Keep hi0_search without aux_pane so Antigravity (which deduplicates aux_pane per tool name)
    // never opens duplicate "Hi0 Computer" side-pane tabs alongside hi0_execute.
    assert.equal(toolsByName.get('hi0_search')?._meta, undefined);

    for (const hiddenName of [
      'hi0_app_frame',
      'hi0_app_control',
      'hi0_app_input',
      HI0_MCP_PRESENT_RPC_TOOL_NAME,
    ]) {
      assert.deepEqual(toolsByName.get(hiddenName)?._meta?.ui, { visibility: ['app'] });
    }

    // 3. resources/list and resources/read serve both single-file MCP App HTML bundles with connectDomains + frameDomains CSP
    const resList = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid },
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
    const presentDescriptor = resListBody.result.resources.find(
      (r) => r.uri === HI0_MCP_PRESENT_RESOURCE_URI,
    );
    assert.ok(presentDescriptor);
    assert.equal(presentDescriptor.mimeType, MCP_APP_MIME_TYPE);
    assert.ok(
      presentDescriptor._meta?.ui?.csp?.connectDomains?.includes(`http://127.0.0.1:${hub.port}`),
    );
    assert.ok(
      presentDescriptor._meta?.ui?.csp?.frameDomains?.includes(`http://127.0.0.1:${hub.port}`),
    );

    const resRead = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid },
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

    const presentRead = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 130,
        method: 'resources/read',
        params: { uri: HI0_MCP_PRESENT_RESOURCE_URI },
      }),
    });
    const presentReadBody = (await presentRead.json()) as {
      result: {
        contents: Array<{
          uri: string;
          mimeType: string;
          text: string;
          _meta?: { ui?: { csp?: { connectDomains?: string[] } } };
        }>;
      };
    };
    const presentContent = presentReadBody.result.contents[0];
    assert.equal(presentContent?.uri, HI0_MCP_PRESENT_RESOURCE_URI);
    assert.equal(presentContent?.mimeType, MCP_APP_MIME_TYPE);
    assert.ok(presentContent.text.startsWith('<!doctype html>'));
    assert.ok(Buffer.byteLength(presentContent.text, 'utf8') < 10 * 1024 * 1024);
    assert.match(presentContent.text, /sandbox="allow-scripts allow-forms allow-downloads"/i);
    assert.match(presentContent.text, /id="p-btn-undo"/);
    assert.match(presentContent.text, /id="p-btn-redo"/);
    assert.doesNotMatch(presentContent.text, /allow-same-origin/i);
    assert.doesNotMatch(presentContent.text, /<script[^>]+src=/i);
    assert.ok(
      presentContent._meta?.ui?.csp?.connectDomains?.includes(`http://127.0.0.1:${hub.port}`),
    );

    // 4. Entrypoint launch hi0_execute({}) delivers scoped viewer grant ONLY in _meta, NEVER in content
    const launchRes = await fetch(`${hub.url}/mcp?user=antigravity-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid },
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

    // 6. /ws/mcp-viewer rejects missing/bad token, accepts sandboxed Origin: null with valid token,
    //    while /ws/control still strictly rejects Origin: null
    const noTokenRejection = await waitWsFailure(viewerMeta.wsUrl, { Origin: 'null' });
    assert.equal(noTokenRejection, 403);

    const controlNullOrigin = await waitWsFailure(
      `ws://127.0.0.1:${hub.port}/ws/control`,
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
      headers: { 'Mcp-Session-Id': uiSid },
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
    enableStudioApps: true,
  });

  try {
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'claude-desktop', displayName: 'Claude Desktop' }),
    });
    assert.equal(regRes.status, 200);

    const initRes = await fetch(`${hub.url}/mcp?user=claude-desktop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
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
    assert.equal(toolsByName.size, 9);

    // Inline hosts MUST NOT attach UI to high-frequency hi0_execute
    const execTool = toolsByName.get('hi0_execute');
    assert.equal(execTool?._meta, undefined);
    assert.equal(execTool?.inputSchema?.required?.includes('code'), true);

    // Inline hosts attach inline live view to hi0_screenshot + human_takeover, and present-card to hi0_present
    assert.deepEqual(toolsByName.get('hi0_screenshot')?._meta?.ui, {
      resourceUri: HI0_MCP_APP_RESOURCE_URI,
    });
    assert.equal(toolsByName.get('hi0_screenshot')?._meta?.['com.google.antigravity/ui'], undefined);
    assert.deepEqual(toolsByName.get('human_takeover')?._meta?.ui, {
      resourceUri: HI0_MCP_APP_RESOURCE_URI,
    });
    assert.deepEqual(toolsByName.get(HI0_MCP_PRESENT_TOOL_NAME)?._meta?.ui, {
      resourceUri: HI0_MCP_PRESENT_RESOURCE_URI,
    });

    // Zero-arg hi0_execute({}) is NOT a live-viewer entrypoint on inline-only hosts
    const emptyExecRes = await fetch(`${hub.url}/mcp?user=claude-desktop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'codex', displayName: 'Codex' }),
    });
    assert.equal(regCodex.status, 200);

    const oaiInitRes = await fetch(`${hub.url}/mcp?user=codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': oaiSid },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': oaiSid },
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

test('hi0_present Open Deliverable Studio: inline card, frame proxy, window.hi0 injection, desktop pane isolation, reveal/open-desktop, and revocation', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-present-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  writeFileSync(
    join(wsDir, 'out', 'preview.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#2563eb"/></svg>',
    'utf8',
  );

  const customHtml = '<!doctype html><html><head><title>Custom Studio</title></head><body><h1>Agent Studio</h1></body></html>';
  const binaryAsset = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00]);
  const backendServer = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      const payload = JSON.stringify({ ok: true });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(customHtml) });
      res.end(customHtml);
      return;
    }
    if (req.method === 'GET' && req.url === '/model.glb') {
      res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Content-Length': binaryAsset.length });
      res.end(binaryAsset);
      return;
    }
    if (req.method === 'POST' && req.url === '/api/update') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { angle?: number };
      const payload = JSON.stringify({ ok: true, angle: body.angle ?? 62 });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolveListen) => {
    backendServer.listen(0, '127.0.0.1', () => resolveListen());
  });
  const backendPort = (backendServer.address() as net.AddressInfo).port;

  const devPortProxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => 0,
    openTunnel: async (guestPort: number) =>
      new Promise((resolveTunnel, rejectTunnel) => {
        const socket = net.createConnection({ host: '127.0.0.1', port: guestPort });
        socket.once('connect', () => resolveTunnel({ socket, initialData: Buffer.alloc(0) }));
        socket.once('error', rejectTunnel);
      }),
  });

  const revealedArgs: string[][] = [];
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    devPortProxy,
    initialControlState: 'AGENT_CONTROL',
    enableStudioApps: true,
    openInFinder: async (args) => {
      revealedArgs.push(args);
    },
  });

  try {
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'antigravity-present', displayName: 'Antigravity Present' }),
    });
    assert.equal(regRes.status, 200);

    const initRes = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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

    // 1. Path traversal imagePath is safely confined
    const traversalRes = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: HI0_MCP_PRESENT_TOOL_NAME,
          arguments: { title: 'Traversal Check', imagePath: '../../etc/passwd' },
        },
      }),
    });
    const traversalBody = (await traversalRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { previewDataUrl?: string; previewNote?: string; hasApp: boolean };
      };
    };
    assert.equal(traversalBody.result.isError, false);
    assert.equal(traversalBody.result.structuredContent.previewDataUrl, undefined);
    assert.match(traversalBody.result.structuredContent.previewNote ?? '', /not found/i);
    assert.equal(traversalBody.result.structuredContent.hasApp, false);

    // 2. Reserved internal container port is rejected
    const reservedRes = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: HI0_MCP_PRESENT_TOOL_NAME,
          arguments: { title: 'Bad Port', app: { port: 48080 } },
        },
      }),
    });
    const reservedBody = (await reservedRes.json()) as { result: { isError: boolean } };
    assert.equal(reservedBody.result.isError, true);

    // 3. Open Live Desktop WS first, call hi0_present(app={port}), and verify it stays strictly inline
    // without hijacking the right-side Live Desktop pane
    const entryRes = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const entryBody = (await entryRes.json()) as {
      result: { _meta?: { 'hi0/viewer'?: { wsUrl: string; token: string } } };
    };
    const viewerMeta = entryBody.result._meta?.['hi0/viewer'];
    assert.ok(viewerMeta?.wsUrl && viewerMeta?.token);

    const wsClient = await connectWs(`${viewerMeta.wsUrl}?token=${viewerMeta.token}`, { Origin: 'null' });
    const receivedPresentMsgs: Array<Record<string, unknown>> = [];
    wsClient.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        const parsed = JSON.parse(String(data)) as Record<string, unknown>;
        if (parsed.type === 'present') receivedPresentMsgs.push(parsed);
      } catch {
        // ignore
      }
    });
    try {
      const presentRes = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: HI0_MCP_PRESENT_TOOL_NAME,
            arguments: {
              title: 'Phone Stand CAD Studio',
              subtitle: 'Custom Agent WebGL + Blender 5.1',
              imagePath: '/workspace/out/preview.svg',
              files: [{ path: '/workspace/out/preview.svg', title: 'Preview SVG', sizeBytes: 123 }],
              app: { port: backendPort, path: '/' },
            },
          },
        }),
      });
      const presentBody = (await presentRes.json()) as {
        result: {
          isError: boolean;
          content: Array<{ type: string; text?: string }>;
          structuredContent: {
            id: string;
            kind: string;
            previewDataUrl?: string;
            hasApp: boolean;
            openUrl?: string;
            files?: Array<{ path: string; sizeBytes?: number }>;
          };
          _meta?: {
            ui?: { resourceUri?: string };
            'ui/resourceUri'?: string;
            'hi0/present'?: { httpUrl: string; frameUrl: string; token: string; port: number };
            'hi0/viewer'?: { wsUrl: string; token: string };
          };
        };
      };
      assert.equal(presentBody.result.isError, false);
      assert.equal(presentBody.result.structuredContent.kind, 'app');
      assert.equal(presentBody.result.structuredContent.hasApp, true);
      assert.ok(presentBody.result.structuredContent.id.startsWith('pres_'));
      assert.ok(presentBody.result.structuredContent.previewDataUrl?.startsWith('data:image/svg+xml;base64,'));
      assert.ok((presentBody.result.structuredContent.files?.[0]?.sizeBytes ?? 0) > 20);
      assert.equal(presentBody.result._meta?.ui?.resourceUri, HI0_MCP_PRESENT_RESOURCE_URI);
      assert.equal(presentBody.result._meta?.['ui/resourceUri'], HI0_MCP_PRESENT_RESOURCE_URI);

      // Verify hi0_present is logged in /api/activity for observability
      const actRes = await fetch(`${hub.url}/api/activity`);
      const actBody = (await actRes.json()) as {
        entries?: Array<{ tool: string; summary: string; status: string }>;
      };
      const presentAct = actBody.entries?.find((e) => e.tool === 'hi0_present');
      assert.ok(presentAct, 'hi0_present call should appear in /api/activity');
      assert.equal(presentAct.status, 'ok');
      assert.match(presentAct.summary, /Phone Stand CAD Studio/);

      // Verify hi0_present_rpc hydrate fallback recovers frameUrl + token strictly in UI `_meta['hi0/present']`
      const hydrateRes = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 41,
          method: 'tools/call',
          params: {
            name: HI0_MCP_PRESENT_RPC_TOOL_NAME,
            arguments: {
              kind: 'hydrate',
              payload: { presentationId: presentBody.result.structuredContent.id },
            },
          },
        }),
      });
      const hydrateBody = (await hydrateRes.json()) as {
        result: {
          isError: boolean;
          content: Array<{ text?: string }>;
          structuredContent: { ok: boolean; data?: { frameUrl?: string; token?: string; port?: number } };
          _meta?: { 'hi0/present'?: { frameUrl?: string; token?: string; port?: number } };
        };
      };
      assert.equal(hydrateBody.result.isError, false);
      assert.equal(hydrateBody.result.structuredContent.ok, true);
      assert.equal(hydrateBody.result.structuredContent.data?.token, undefined);
      assert.equal(hydrateBody.result.structuredContent.data?.frameUrl, undefined);
      assert.equal(
        hydrateBody.result._meta?.['hi0/present']?.frameUrl,
        presentBody.result._meta?.['hi0/present']?.frameUrl,
      );
      assert.equal(
        hydrateBody.result._meta?.['hi0/present']?.token,
        presentBody.result._meta?.['hi0/present']?.token,
      );
      assert.equal(
        JSON.stringify(hydrateBody.result.content).includes(
          presentBody.result._meta?.['hi0/present']?.token ?? '__missing__',
        ),
        false,
        'hydrate must never leak presentToken into model-visible content',
      );

      // Verify inline SEP-1865 host (e.g. Cursor / Claude) gets ui://hi0/present-card.html on tools/call _meta
      const cursorInit = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            clientInfo: { name: 'cursor-vscode' },
            capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
          },
        }),
      });
      const cursorSid = cursorInit.headers.get('mcp-session-id')!;
      const cursorPresentRes = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': cursorSid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 43,
          method: 'tools/call',
          params: {
            name: HI0_MCP_PRESENT_TOOL_NAME,
            arguments: { title: 'Cursor Inline Studio', app: { port: backendPort, path: '/' } },
          },
        }),
      });
      const cursorPresentBody = (await cursorPresentRes.json()) as {
        result: {
          isError: boolean;
          _meta?: { ui?: { resourceUri?: string }; 'ui/resourceUri'?: string; 'hi0/viewer'?: unknown };
        };
      };
      assert.equal(cursorPresentBody.result.isError, false);
      assert.equal(cursorPresentBody.result._meta?.ui?.resourceUri, HI0_MCP_PRESENT_RESOURCE_URI);
      assert.equal(cursorPresentBody.result._meta?.['ui/resourceUri'], HI0_MCP_PRESENT_RESOURCE_URI);
      assert.equal(cursorPresentBody.result._meta?.['hi0/viewer'], undefined);

      const presentMeta = presentBody.result._meta?.['hi0/present'];
      assert.ok(presentMeta?.token && presentMeta.token.length >= 32);
      assert.equal(presentMeta.port, backendPort);
      assert.equal(presentMeta.frameUrl, `${hub.url}/api/mcp-app-proxy/frame/${presentMeta.token}/`);

      const modelText = JSON.stringify(presentBody.result.content);
      assert.equal(modelText.includes(presentMeta.token), false, 'presentToken must never leak to LLM content');
      assert.equal(modelText.includes('data:image/svg+xml;base64,'), false, 'previewDataUrl must not bloat LLM content');

      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        receivedPresentMsgs.length,
        0,
        'hi0_present must not push Studio payloads into the dedicated Live Desktop pane',
      );

      // 4. Token-scoped frame proxy serves HTML with injected <base> + window.hi0 bridge, binary assets, and relative JSON POST
      const badFrame = await fetch(`${hub.url}/api/mcp-app-proxy/frame/forged-token-0000000000000000/`);
      assert.equal(badFrame.status, 403);

      // Verify ?__hi0_theme=light pre-stamps light theme in <head> while stripping __hi0_theme before upstream guest request
      const okHtmlRes = await fetch(`${presentMeta.frameUrl}?__hi0_theme=light`, { headers: { Origin: 'null' } });
      assert.equal(okHtmlRes.status, 200);
      assert.equal(okHtmlRes.headers.get('access-control-allow-origin'), '*');
      const htmlText = await okHtmlRes.text();
      assert.ok(htmlText.includes(`<base href="/api/mcp-app-proxy/frame/${presentMeta.token}/">`));
      assert.ok(htmlText.includes('explicitTheme="light"'));
      assert.ok(htmlText.includes('window.hi0=hi0'));
      assert.ok(htmlText.includes('setHistoryState'));
      assert.ok(htmlText.includes('saveKitState'));
      assert.ok(htmlText.includes('onCommand'));
      assert.ok(htmlText.includes('<h1>Agent Studio</h1>'));

      // Verify /__hi0/state persists tuned Studio Kit state and injects initialKitState on next HTML load
      const saveStateRes = await fetch(`${hub.url}/api/mcp-app-proxy/frame/${presentMeta.token}/__hi0/state`, {
        method: 'POST',
        headers: { Origin: 'null', 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: { scale: 88, mode: 'light', grid: false }, stageView: '4:5' }),
      });
      assert.equal(saveStateRes.status, 200);
      assert.deepEqual(await saveStateRes.json(), { ok: true });

      const readStateRes = await fetch(`${hub.url}/api/mcp-app-proxy/frame/${presentMeta.token}/__hi0/state`, {
        headers: { Origin: 'null' },
      });
      assert.equal(readStateRes.status, 200);
      const readStateBody = (await readStateRes.json()) as {
        ok: boolean;
        data?: { state?: Record<string, unknown>; stageView?: string };
      };
      assert.equal(readStateBody.ok, true);
      assert.deepEqual(readStateBody.data?.state, { scale: 88, mode: 'light', grid: false });
      assert.equal(readStateBody.data?.stageView, '4:5');

      const hydratedHtml = await (await fetch(presentMeta.frameUrl, { headers: { Origin: 'null' } })).text();
      assert.ok(hydratedHtml.includes('"scale":88'));
      assert.ok(hydratedHtml.includes('"stageView":"4:5"'));

      const okBinRes = await fetch(`${hub.url}/api/mcp-app-proxy/frame/${presentMeta.token}/model.glb`);
      assert.equal(okBinRes.status, 200);
      assert.equal(okBinRes.headers.get('content-type'), 'model/gltf-binary');
      assert.deepEqual(Buffer.from(await okBinRes.arrayBuffer()), binaryAsset);

      // Built-in offline Hi0 Studio Kit CSS + JS served straight from Hub under /__hi0/
      const kitCssRes = await fetch(`${hub.url}/api/mcp-app-proxy/frame/${presentMeta.token}/__hi0/studio.css`);
      assert.equal(kitCssRes.status, 200);
      assert.match(kitCssRes.headers.get('content-type') ?? '', /^text\/css\b/i);
      const kitCss = await kitCssRes.text();
      assert.ok(kitCss.includes('.hi0-studio') && kitCss.includes('.hi0-caption'));
      assert.ok(kitCss.includes('.hi0-pill-indicator') && kitCss.includes('.hi0-select-wrap'));
      assert.equal(kitCss.includes('backdrop-filter'), false, 'Studio Kit chrome must stay pure matte without blur');

      const kitJsRes = await fetch(`${hub.url}/api/mcp-app-proxy/frame/${presentMeta.token}/__hi0/studio.js`);
      assert.equal(kitJsRes.status, 200);
      assert.match(kitJsRes.headers.get('content-type') ?? '', /^text\/javascript\b/i);
      const kitJs = await kitJsRes.text();
      assert.ok(kitJs.includes('window.hi0.kit'));
      assert.ok(kitJs.includes('setHistoryState') && kitJs.includes('onCommand'));
      assert.ok(kitJs.includes('c.accent === true') && kitJs.includes('dblclick'));

      const okApiRes = await fetch(`${hub.url}/api/mcp-app-proxy/frame/${presentMeta.token}/api/update`, {
        method: 'POST',
        headers: { Origin: 'null', 'Content-Type': 'application/json' },
        body: JSON.stringify({ angle: 68 }),
      });
      assert.equal(okApiRes.status, 200);
      assert.deepEqual(await okApiRes.json(), { ok: true, angle: 68 });

      // 5. Health, Finder reveal confinement, and hi0_present_rpc fallback
      const okHealth = await fetch(`${hub.url}/api/mcp-app-proxy/health`, {
        headers: { Origin: 'null', 'X-Hi0-Present-Token': presentMeta.token },
      });
      assert.equal(okHealth.status, 200);

      const badReveal = await fetch(`${hub.url}/api/mcp-app-proxy/reveal`, {
        method: 'POST',
        headers: { Origin: 'null', 'Content-Type': 'application/json', 'X-Hi0-Present-Token': presentMeta.token },
        body: JSON.stringify({ path: '../../etc/passwd' }),
      });
      assert.equal(badReveal.status, 404);
      assert.equal(revealedArgs.length, 0);

      const okReveal = await fetch(`${hub.url}/api/mcp-app-proxy/reveal`, {
        method: 'POST',
        headers: { Origin: 'null', 'Content-Type': 'application/json', 'X-Hi0-Present-Token': presentMeta.token },
        body: JSON.stringify({ path: '/workspace/out/preview.svg' }),
      });
      assert.equal(okReveal.status, 200);
      assert.equal(revealedArgs.length, 1);
      assert.equal(revealedArgs[0]?.[0], '-R');
      assert.ok(revealedArgs[0]?.[1]?.endsWith('preview.svg'));

      const badRpcRes = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: HI0_MCP_PRESENT_RPC_TOOL_NAME,
            arguments: { presentToken: 'bad-token-0000000000', kind: 'health' },
          },
        }),
      });
      const badRpcBody = (await badRpcRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      assert.equal(badRpcBody.result.isError, true);
      assert.match(badRpcBody.result.content[0]?.text ?? '', /INVALID_PRESENT_TOKEN/);

      // 6. DELETE /mcp revokes presentToken across frame proxy & RPC
      const delRes = await fetch(`${hub.url}/mcp`, {
        method: 'DELETE',
        headers: { 'Mcp-Session-Id': sid },
      });
      assert.equal(delRes.status, 204);

      const revokedFrame = await fetch(presentMeta.frameUrl);
      assert.equal(revokedFrame.status, 403);
      const revokedHealth = await fetch(`${hub.url}/api/mcp-app-proxy/health`, {
        headers: { Origin: 'null', 'X-Hi0-Present-Token': presentMeta.token },
      });
      assert.equal(revokedHealth.status, 403);

      // Hydrate must also reject revoked presentation sessions
      const revokedHydrateRes = await fetch(`${hub.url}/mcp?user=antigravity-present`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': cursorSid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 44,
          method: 'tools/call',
          params: {
            name: HI0_MCP_PRESENT_RPC_TOOL_NAME,
            arguments: {
              kind: 'hydrate',
              payload: { presentationId: presentBody.result.structuredContent.id },
            },
          },
        }),
      });
      const revokedHydrateBody = (await revokedHydrateRes.json()) as {
        result: { isError: boolean; structuredContent: { status?: number } };
      };
      assert.equal(revokedHydrateBody.result.isError, true);
      assert.equal(revokedHydrateBody.result.structuredContent.status, 403);
    } finally {
      wsClient.close();
    }
  } finally {
    await hub.close();
    await new Promise<void>((resolveClose) => backendServer.close(() => resolveClose()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('DevPortProxyManager falls back cleanly on legacy 501 CONNECT for both JSON and raw HTTP frame proxying', async () => {
  let tunnelAttempts = 0;
  let jsonFallbacks = 0;
  let httpFallbacks = 0;
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => 17700,
    openTunnel: async () => {
      tunnelAttempts += 1;
      throw new Error("Tunnel handshake rejected: HTTP/1.0 501 Unsupported method ('CONNECT')");
    },
    requestGuestJsonFallback: async (guestPort, opts) => {
      jsonFallbacks += 1;
      return {
        ok: true,
        status: 200,
        data: { ok: true, guestPort, method: opts.method, path: opts.path, body: opts.body },
      };
    },
    requestGuestHttpFallback: async (guestPort, opts) => {
      httpFallbacks += 1;
      return {
        ok: true,
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from(`<html><body>port=${guestPort} path=${opts.path}</body></html>`),
      };
    },
  });

  const r1 = await proxy.requestGuestJson(8765, { method: 'GET', path: '/health' });
  assert.equal(r1.ok, true);
  assert.equal(tunnelAttempts, 1);
  assert.equal(jsonFallbacks, 1);

  const r2 = await proxy.requestGuestHttp(8765, { method: 'GET', path: '/index.html' });
  assert.equal(r2.ok, true);
  assert.equal(r2.contentType, 'text/html; charset=utf-8');
  assert.ok(r2.body.toString('utf8').includes('port=8765'));
  assert.equal(tunnelAttempts, 1);
  assert.equal(httpFallbacks, 1);

  const matched = searchCodeModeRecipes('blender 3d 工作室 微调', 3, { enableStudioApps: true });
  assert.ok(matched.some((r) => r.id === 'deliverable_studio'));
  assert.equal(HI0_PRESENT_TOOL_DEFINITION.inputSchema.properties.files.items.properties.sizeBytes.type, 'number');
  const injected = injectHi0BridgeIntoHtml('<html><head><base href="/custom/"></head><body>ok</body></html>', '/api/mcp-app-proxy/frame/abc/');
  assert.equal((injected.match(/<base\b/gi) ?? []).length, 1);
  assert.ok(injected.includes('window.hi0=hi0'));

  const pyCheck = execFileSync(
    'python3',
    [
      '-c',
      'import json, os, sys, time; ns={"json":json,"os":os,"time":time}; exec(sys.stdin.read(), ns); assert hasattr(ns["studio"],"serve_http") and hasattr(ns["studio"],"serve_dir"); print("OK")',
    ],
    { input: HI0_PYTHON_STUDIO_SDK_SOURCE, encoding: 'utf8' },
  );
  assert.equal(pyCheck.trim(), 'OK');
});

test('Scale-to-Zero studio lifecycle: confined scriptPath, LRU eviction, idle sweep, and Click-to-Wake', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-studio-s2z-'));
  mkdirSync(join(wsDir, '.hi0-studios', 's1'), { recursive: true });
  mkdirSync(join(wsDir, '.hi0-studios', 's2'), { recursive: true });
  mkdirSync(join(wsDir, '.hi0-studios', 's3'), { recursive: true });
  writeFileSync(join(wsDir, '.hi0-studios', 's1', 'server.py'), '# s1\n');
  writeFileSync(join(wsDir, '.hi0-studios', 's2', 'server.py'), '# s2\n');
  writeFileSync(join(wsDir, '.hi0-studios', 's3', 'server.py'), '# s3\n');

  try {
    // Path confinement checks
    assert.equal(
      sanitizeStudioScriptPath(wsDir, '/workspace/.hi0-studios/s1/server.py'),
      '/workspace/.hi0-studios/s1/server.py',
    );
    assert.equal(sanitizeStudioScriptPath(wsDir, '../../etc/passwd'), undefined);
    assert.equal(sanitizeStudioScriptPath(wsDir, '/tmp/evil.py'), undefined);
    assert.equal(sanitizeStudioScriptPath(wsDir, '/workspace/.hi0-studios/s1/server.py;rm'), undefined);

    const stoppedPorts: number[] = [];
    const wokenPorts: number[] = [];
    const runningPorts = new Set<number>([8801, 8802, 8803]);

    const grantStore = new McpPresentGrantStore();
    const ctrl = createMcpPresentController({
      devPortProxy: {
        resolveGuestBackendPort: async ({ port }) => port ?? null,
        requestGuestJson: async () => ({ ok: false, status: 502 }),
        requestGuestHttp: async (port) =>
          runningPorts.has(port)
            ? { ok: true, status: 200, contentType: 'application/json', body: Buffer.from('{"ok":true}') }
            : { ok: false, status: 502, contentType: 'text/plain', body: Buffer.from('offline'), error: 'offline' },
      },
      grantStore,
      getWorkspaceDir: () => wsDir,
      getHttpOrigin: () => 'http://127.0.0.1:17700',
      readJsonBody: async () => ({}),
      idleTimeoutMs: 60_000,
      maxActiveStudios: 2,
      stopStudioBackend: async ({ port }) => {
        stoppedPorts.push(port);
        runningPorts.delete(port);
      },
      wakeStudioBackend: async ({ port, scriptPath }) => {
        assert.ok(scriptPath.startsWith('/workspace/.hi0-studios/'));
        wokenPorts.push(port);
        runningPorts.add(port);
        return { ok: true };
      },
    });

    try {
      const r1 = await ctrl.handlePresentToolCall(
        { title: 'Studio 1', app: { port: 8801, scriptPath: '/workspace/.hi0-studios/s1/server.py' } },
        { sessionKey: 'sess-1', userId: 'u1' },
      );
      const token1 = (r1._meta?.['hi0/present'] as { token: string; canWake?: boolean }).token;
      assert.equal((r1._meta?.['hi0/present'] as { canWake?: boolean }).canWake, true);

      await new Promise((r) => setTimeout(r, 10));
      await ctrl.handlePresentToolCall(
        { title: 'Studio 2', app: { port: 8802, scriptPath: '/workspace/.hi0-studios/s2/server.py' } },
        { sessionKey: 'sess-1', userId: 'u1' },
      );
      assert.equal(stoppedPorts.length, 0);

      await new Promise((r) => setTimeout(r, 10));
      // 3rd studio triggers LRU eviction of oldest studio (8801)
      await ctrl.handlePresentToolCall(
        { title: 'Studio 3', app: { port: 8803, scriptPath: '/workspace/.hi0-studios/s3/server.py' } },
        { sessionKey: 'sess-1', userId: 'u1' },
      );
      assert.deepEqual(stoppedPorts, [8801]);
      assert.equal(runningPorts.has(8801), false);

      // Click-to-Wake revives evicted Studio 1 (and evicts next oldest 8802 to preserve LRU cap!)
      const wakeRes = await ctrl.handlePresentRpcToolCall({ presentToken: token1, kind: 'wake' });
      assert.equal(wakeRes.isError, false);
      assert.equal((wakeRes.structuredContent.data as { woke?: boolean })?.woke, true);
      assert.deepEqual(wokenPorts, [8801]);
      assert.equal(runningPorts.has(8801), true);
      assert.deepEqual(stoppedPorts, [8801, 8802]);

      // Manual Close (sleep) stops backend immediately while preserving grant for Click-to-Wake reopen
      const sleepRes = await ctrl.handlePresentRpcToolCall({ presentToken: token1, kind: 'sleep' });
      assert.equal(sleepRes.isError, false);
      assert.equal(runningPorts.has(8801), false);
      assert.equal(ctrl.listActiveStudios().some((s) => s.port === 8801), false);

      const reopenRes = await ctrl.handlePresentRpcToolCall({ presentToken: token1, kind: 'wake' });
      assert.equal(reopenRes.isError, false);
      assert.equal((reopenRes.structuredContent.data as { woke?: boolean })?.woke, true);
      assert.equal(runningPorts.has(8801), true);

      // Idle sweep stops all remaining studios when clock advances past idleTimeoutMs
      const swept = ctrl.sweepIdleStudios(Date.now() + 120_000);
      assert.equal(swept, 2);
      assert.equal(ctrl.listActiveStudios().length, 0);
    } finally {
      ctrl.dispose();
    }
  } finally {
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
    assert.ok(!html.includes('<html lang="en">'), 'Live desktop HTML must not hardcode lang="en" over host locale');
    assert.ok(html.includes('visibilitychange'), 'Live desktop UI must pause hidden-tab polling');
    assert.ok(!html.includes('id="activity-card"'), 'Live desktop UI must remove stale debug activity-card');

    const presentRes = readHi0McpAppResourceByUri(HI0_MCP_PRESENT_RESOURCE_URI, 'http://127.0.0.1:17799', {
      enableStudioApps: true,
    });
    const presentHtml = presentRes?.contents?.[0]?.text ?? '';
    assert.ok(presentHtml.includes('visibilitychange'), 'Present card must sleep hidden tabs');

    // Studio HTML bridge injection must include dark/light scrollbar & color-scheme hygiene CSS
    const injectedStudio = injectHi0BridgeIntoHtml(
      '<!doctype html><html><head></head><body>ok</body></html>',
      '/api/mcp-app-proxy/frame/tok/',
      { initialTheme: 'dark' },
    );
    assert.ok(injectedStudio.includes('data-hi0-frame-hygiene'));
    assert.ok(injectedStudio.includes('color-scheme:dark'));
    assert.ok(injectedStudio.includes('::-webkit-scrollbar'));

    // Verify McpPresentController invokes reconcileOrphanedStudios cleanly with activePorts
    const orphanCalls: Array<{ activePorts: number[]; idleTimeoutMs: number; maxActiveStudios: number }> = [];
    const orphanCtrl = createMcpPresentController({
      devPortProxy: {
        resolveGuestBackendPort: async ({ port }) => port ?? null,
        requestGuestJson: async () => ({ ok: true, status: 200 }),
        requestGuestHttp: async () => ({
          ok: true,
          status: 200,
          contentType: 'application/json',
          body: Buffer.from('{"ok":true}'),
        }),
      },
      grantStore: new McpPresentGrantStore(),
      getWorkspaceDir: () => undefined,
      getHttpOrigin: () => 'http://127.0.0.1:17799',
      readJsonBody: async () => ({}),
      idleTimeoutMs: 60_000,
      maxActiveStudios: 3,
      reconcileOrphanedStudios: async (opts) => {
        orphanCalls.push(opts);
        return 2;
      },
    });
    try {
      const reaped = await orphanCtrl.reconcileOrphans(true);
      assert.equal(reaped, 2);
      assert.equal(orphanCalls.length, 1);
      assert.equal(orphanCalls[0]?.maxActiveStudios, 3);
    } finally {
      orphanCtrl.dispose();
    }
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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'antigravity-embed', displayName: 'Antigravity Embed' }),
    });
    assert.equal(regRes.status, 200);

    const initRes = await fetch(`${hub.url}/mcp?user=antigravity-embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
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
    // Connect via 127.0.0.1 with explicit Host header because Windows OS DNS does not resolve *.localhost
    // (Chromium/WebView2 resolves *.localhost natively per RFC 6761).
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

    // 6. Connecting /ws/control?clientId=mcp-console registers liveViewerOpen
    const controlWs = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/control?clientId=mcp-console`, {
      headers: { Origin: `http://hi0.localhost:${hub.port}` },
    });
    await new Promise<void>((resolve, reject) => {
      controlWs.once('open', () => resolve());
      controlWs.once('error', reject);
    });
    try {
      const searchRes = await fetch(`${hub.url}/mcp?user=antigravity-embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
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

test('P1-9 & P1-11: quick-launch dock works in Idle/Takeover, and inline/readonly users refresh Live Desktop grants', async () => {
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
    // 1. Register Claude Desktop (inline) and a readonly user
    const claudeReg = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'claude-desktop', displayName: 'Claude Desktop' }),
    });
    assert.equal(claudeReg.status, 200);
    const claudeUser = (await claudeReg.json()) as { token: string };

    const roReg = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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

    // P1-11: Readonly user refreshes viewer grant via refresh_grant AND empty-code hi0_execute({}) on Antigravity,
    // while still blocked from shell execution and interactive control actions!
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
      result: { isError: boolean; _meta?: { 'hi0/viewer'?: { token: string } } };
    };
    assert.equal(roRefreshBody.result.isError, false);
    assert.ok((roRefreshBody.result._meta?.['hi0/viewer']?.token ?? '').length >= 32);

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

test('Studio Apps are gated OFF by default while keeping 4-tool Code Mode and Live Desktop MCP App', async () => {
  const prevFlag = process.env.HI0_ENABLE_STUDIO_APPS;
  delete process.env.HI0_ENABLE_STUDIO_APPS;
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-studio-gate-off-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  try {
    await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'agy-default', displayName: 'Antigravity Default' }),
    });

    const initRes = await fetch(`${hub.url}/mcp?user=agy-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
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
    assert.equal(names.includes(HI0_MCP_PRESENT_TOOL_NAME), false);
    assert.equal(names.includes(HI0_MCP_PRESENT_RPC_TOOL_NAME), false);

    // resources/list includes live-desktop.html but hides present-card.html
    const resList = await fetch(`${hub.url}/mcp?user=agy-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} }),
    });
    const resListBody = (await resList.json()) as { result: { resources: Array<{ uri: string }> } };
    assert.equal(
      resListBody.result.resources.some((r) => r.uri === HI0_MCP_APP_RESOURCE_URI),
      true,
    );
    assert.equal(
      resListBody.result.resources.some((r) => r.uri === HI0_MCP_PRESENT_RESOURCE_URI),
      false,
    );

    // resources/read allows live-desktop.html and refuses present-card.html
    const readLive = await fetch(`${hub.url}/mcp?user=agy-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: HI0_MCP_PRESENT_RESOURCE_URI },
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
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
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
    for (const toolName of [HI0_MCP_PRESENT_TOOL_NAME, HI0_MCP_PRESENT_RPC_TOOL_NAME]) {
      const blockedMcp = await fetch(`${hub.url}/mcp?user=agy-default`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: toolName, arguments: { title: 'Blocked' } },
        }),
      });
      const blockedBody = (await blockedMcp.json()) as {
        result: { isError: boolean; content: Array<{ text?: string }> };
      };
      assert.equal(blockedBody.result.isError, true);
      assert.match(blockedBody.result.content[0]?.text ?? '', /Studio Apps are disabled/);
    }

    const blockedRest = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-User': 'agy-default' },
      body: JSON.stringify({ tool: HI0_MCP_PRESENT_TOOL_NAME, input: { title: 'Blocked' } }),
    });
    assert.equal(blockedRest.status, 400);

    // Studio HTTP endpoints return 404 when disabled
    const healthRes = await fetch(`${hub.url}/api/mcp-app-proxy/health`);
    assert.equal(healthRes.status, 404);
    const openStudioRes = await fetch(`${hub.url}/api/space/studios/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studioId: 'demo' }),
    });
    assert.equal(openStudioRes.status, 404);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
    if (prevFlag !== undefined) {
      process.env.HI0_ENABLE_STUDIO_APPS = prevFlag;
    } else {
      delete process.env.HI0_ENABLE_STUDIO_APPS;
    }
  }
});
