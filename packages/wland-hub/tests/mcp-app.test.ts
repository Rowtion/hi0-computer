import assert from 'node:assert/strict';
import { mkdtempSync, promises as fsPromises, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import { FRAME_EVENT, FRAME_FEATURE } from '../src/display-mux.js';
import {
  createMcpAppLiveController,
  detectMcpAppHostProfile,
  HI0_MCP_APP_RESOURCE_URI,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  McpViewerGrantStore,
  readHi0McpAppResourceByUriAsync,
} from '../src/mcp-app.js';
import { createHubServer, type VmController } from '../src/server.js';
import {
  applyDocumentTheme,
  applyHostStyleVariables,
  MCP_APP_PROTOCOL_VERSION,
  McpAppClient,
  type McpUiHostContext,
  type MessageHostWindow,
  type MessagePostTarget,
} from '../mcp-app-ui/mcp-app-client.js';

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

test('Single-stack MCP Apps: SEP-1865 negotiation, zero hidden polling tools, slim iframe embedUrl, and grant revocation', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-app-'));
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
      [
        'hi0_search',
        'hi0_execute',
        'hi0_screenshot',
        'human_takeover',
        'hi0_artifact_publish',
        'hi0_artifact_read',
        'hi0_artifact_check',
        'hi0_artifact_data',
      ],
    );
    assert.equal(plainToolsBody.result.tools.some((t) => t._meta !== undefined), false);

    // 2. MCP Apps host (Antigravity) advertises io.modelcontextprotocol/ui capability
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
      result: { capabilities: { extensions?: Record<string, { mimeTypes?: string[] }> } };
    };
    assert.deepEqual(uiInitBody.result.capabilities.extensions?.[MCP_APP_EXTENSION_ID]?.mimeTypes, [
      MCP_APP_MIME_TYPE,
    ]);

    // Single-stack tools/list has strictly 4 tools (zero hidden hi0_app_frame / hi0_app_control / hi0_app_input!)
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
    assert.deepEqual(
      [...toolsByName.keys()],
      [
        'hi0_search',
        'hi0_execute',
        'hi0_screenshot',
        'human_takeover',
        'hi0_artifact_publish',
        'hi0_artifact_read',
        'hi0_artifact_check',
        'hi0_artifact_data',
      ],
    );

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

    // 3. resources/read serves slim single-stack iframe Live Desktop HTML (no /ws/mcp-viewer, no Canvas2D)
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
    const appDescriptor = resListBody.result.resources.find((r) => r.uri === HI0_MCP_APP_RESOURCE_URI);
    assert.ok(appDescriptor);
    assert.equal(appDescriptor.mimeType, MCP_APP_MIME_TYPE);
    assert.ok(appDescriptor._meta?.ui?.csp?.frameDomains?.includes(`http://127.0.0.1:${hub.port}`));
    const statusRes = await fetch(`${hub.url}/api/status`, { headers: authHeaders });
    const statusBody = (await statusRes.json()) as { previewOrigin?: string };
    assert.ok(statusBody.previewOrigin, 'Hub /api/status must expose isolated previewOrigin');
    assert.ok(
      appDescriptor._meta?.ui?.csp?.frameDomains?.includes(statusBody.previewOrigin),
      'MCP App CSP frameDomains must include isolated previewOrigin for Quick Look HTML iframes',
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
      result: { contents: Array<{ uri: string; mimeType: string; text: string }> };
    };
    const appContent = resReadBody.result.contents[0];
    assert.equal(appContent?.uri, HI0_MCP_APP_RESOURCE_URI);
    assert.equal(appContent?.mimeType, MCP_APP_MIME_TYPE);
    assert.ok(appContent.text.startsWith('<!doctype html>'));
    assert.match(appContent.text, /id="console-frame"/i);
    assert.match(appContent.text, /embed-desktop/);
    assert.equal(appContent.text.includes('/ws/mcp-viewer'), false);
    assert.equal(appContent.text.includes('hi0_app_frame'), false);
    assert.doesNotMatch(appContent.text, /<script[^>]+src=/i);

    // 4. Entrypoint launch hi0_execute({}) delivers scoped viewerToken + embedUrl ONLY in _meta, NEVER in content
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
        _meta?: { 'hi0/viewer'?: { httpUrl: string; embedUrl: string; token: string; canControl: boolean } };
      };
    };
    assert.equal(launchBody.result.isError, false);
    assert.equal(launchBody.result.structuredContent?.mode, 'live_viewer');
    const viewerMeta = launchBody.result._meta?.['hi0/viewer'];
    assert.ok(viewerMeta?.token && viewerMeta.token.length >= 32);
    assert.equal(viewerMeta.httpUrl, `http://127.0.0.1:${hub.port}`);
    assert.equal(
      viewerMeta.embedUrl,
      `http://127.0.0.1:${hub.port}/embed-desktop?embed=1&mcp=1&token=${encodeURIComponent(viewerMeta.token)}`,
    );
    assert.equal(viewerMeta.canControl, true);
    assert.equal(JSON.stringify(launchBody.result.content).includes(viewerMeta.token), false);

    // 5. Retired /ws/mcp-viewer endpoint is gone (rejected)
    const retiredWs = await waitWsFailure(
      `ws://127.0.0.1:${hub.port}/ws/mcp-viewer?token=${viewerMeta.token}`,
      { Origin: 'null' },
    );
    assert.ok(retiredWs !== undefined);

    // 6. Viewer token works on whitelisted /api/status & /api/control/* (takeover + handback),
    //    while strictly denied (403) on host-admin routes!
    const statusWithViewer = await fetch(`${hub.url}/api/status`, {
      headers: { 'X-Hi0-Viewer-Token': viewerMeta.token },
    });
    assert.equal(statusWithViewer.status, 200);

    const clientsWithViewer = await fetch(`${hub.url}/api/mcp/clients`, {
      headers: { 'X-Hi0-Viewer-Token': viewerMeta.token },
    });
    assert.equal(clientsWithViewer.status, 403);

    const epochBefore = hub.arbiter.getSnapshot().epoch;
    const takeOverRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Viewer-Token': viewerMeta.token },
      body: JSON.stringify({ locked: true }),
    });
    assert.equal(takeOverRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().epoch, epochBefore + 1);

    const handBackRes = await fetch(`${hub.url}/api/control/handback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Viewer-Token': viewerMeta.token },
      body: JSON.stringify({}),
    });
    assert.equal(handBackRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().state, 'AGENT_CONTROL');
    assert.equal(hub.arbiter.getSnapshot().epoch, epochBefore + 2);

    // 7. DELETE /mcp revokes viewer grant token immediately
    const delRes = await fetch(`${hub.url}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': uiSid, ...mcpAuth },
    });
    assert.equal(delRes.status, 204);

    const afterRevoke = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Viewer-Token': viewerMeta.token },
      body: JSON.stringify({ locked: true }),
    });
    assert.equal(afterRevoke.status, 401);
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
      clientInfo: { name: 'ChatGPT' },
      capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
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
    const claudeJson = (await regRes.json()) as { token?: string };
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
            extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
          },
        },
      }),
    });
    const sid = initRes.headers.get('mcp-session-id')!;

    const listRes = await fetch(`${hub.url}/mcp?user=claude-desktop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...claudeAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listBody = (await listRes.json()) as {
      result: { tools: Array<{ name: string; inputSchema?: { required?: string[] }; _meta?: Record<string, unknown> }> };
    };
    const toolsByName = new Map(listBody.result.tools.map((t) => [t.name, t]));
    assert.equal(toolsByName.size, 8);
    assert.equal(toolsByName.get('hi0_execute')?._meta, undefined);
    assert.equal(toolsByName.get('hi0_execute')?.inputSchema?.required?.includes('code'), true);
    assert.deepEqual(toolsByName.get('hi0_screenshot')?._meta?.ui, { resourceUri: HI0_MCP_APP_RESOURCE_URI });
    assert.deepEqual(toolsByName.get('human_takeover')?._meta?.ui, { resourceUri: HI0_MCP_APP_RESOURCE_URI });

    // OpenAI ChatGPT / Codex host gets global + thread entrypoints on hi0_execute
    const regCodex = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'codex', displayName: 'ChatGPT · Codex' }),
    });
    const codexJson = (await regCodex.json()) as { token?: string };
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
            extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
          },
        },
      }),
    });
    const oaiSid = oaiInitRes.headers.get('mcp-session-id')!;

    const oaiListRes = await fetch(`${hub.url}/mcp?user=codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': oaiSid, ...codexAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} }),
    });
    const oaiListBody = (await oaiListRes.json()) as {
      result: { tools: Array<{ name: string; title?: string; _meta?: Record<string, unknown> }> };
    };
    const oaiTools = new Map(oaiListBody.result.tools.map((t) => [t.name, t]));
    assert.equal(oaiTools.size, 8);
    assert.equal(oaiTools.get('hi0_execute')?.title, 'Hi0 Computer');
    const oaiEntrypoints = (
      oaiTools.get('hi0_execute')?._meta?.['openai/ui'] as { entrypoints?: Array<{ type: string }> }
    )?.entrypoints;
    assert.deepEqual(
      oaiEntrypoints?.map((e) => e.type),
      ['global', 'thread'],
    );
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('McpViewerGrantStore issues, validates with timing-safe match, preserves canControl, and revokes by session', () => {
  const store = new McpViewerGrantStore();
  const rw = store.issue('s1', 'codex', true);
  const ro = store.issue('s2', 'ro-bot', false);

  assert.equal(store.validate(rw.token)?.canControl, true);
  assert.equal(store.validate(ro.token)?.canControl, false);
  assert.equal(store.validate('forged-token-0123456789abcdef'), null);

  store.revokeSession('s1');
  assert.equal(store.validate(rw.token), null);
  assert.equal(store.validate(ro.token)?.userId, 'ro-bot');
});

test('McpViewerGrantStore preserves predecessor during rotation grace window, revokes on downgrade/session delete, and live-desktop pushes rotated tokens', async () => {
  // Short TTL (200ms), reuseMargin (160ms -> rotates after 40ms), grace window (120ms)
  const store = new McpViewerGrantStore(200, 160, 120);
  const first = store.issue('s-rot', 'antigravity', true);
  await new Promise((r) => setTimeout(r, 50));

  const rotated = store.issue('s-rot', 'antigravity', true);
  assert.notEqual(rotated.token, first.token, 'Grant should rotate once remaining TTL <= reuseMargin');
  assert.ok(store.validate(rotated.token), 'New rotated grant must be valid');
  assert.ok(
    store.validate(first.token),
    'Predecessor grant must remain valid during bounded rotation grace window',
  );

  // Explicit revokeSession must invalidate BOTH active and grace-window predecessor tokens
  store.revokeSession('s-rot');
  assert.equal(store.validate(rotated.token), null);
  assert.equal(store.validate(first.token), null);

  // Permission downgrade (canControl: true -> false) must revoke predecessor immediately (no grace)
  const rw = store.issue('s-down', 'antigravity', true);
  const ro = store.issue('s-down', 'antigravity', false);
  assert.equal(store.validate(rw.token), null);
  assert.equal(store.validate(ro.token)?.canControl, false);

  // live-desktop.ts must track embeddedToken, push rotated viewerToken to embeddedOrigin, and handle hi0-mcp-token-expired
  const liveDesktopSrc = readFileSync(
    new URL('../mcp-app-ui/live-desktop.ts', import.meta.url),
    'utf8',
  );
  assert.match(liveDesktopSrc, /embeddedToken/);
  assert.match(liveDesktopSrc, /viewerToken:\s*embeddedToken/);
  assert.match(liveDesktopSrc, /hi0-mcp-token-expired/);
  assert.match(liveDesktopSrc, /window\.addEventListener\('focus'/);
});

function createMockPostMessageHarness() {
  const listeners = new Set<(ev: MessageEvent) => void>();
  const postedToParent: unknown[] = [];

  const win: MessageHostWindow = {
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };

  const parentWindow: MessagePostTarget = {
    postMessage(message: unknown) {
      postedToParent.push(message);
    },
  };

  const emitMessage = (data: unknown, source: unknown = parentWindow) => {
    const ev = { data, source } as MessageEvent;
    for (const listener of [...listeners]) {
      listener(ev);
    }
  };

  return { win, parentWindow, postedToParent, emitMessage, listeners };
}

test('McpAppClient performs SEP-1865 ui/initialize handshake, correlates JSON-RPC requests, replies to ping, and dispatches notifications', async () => {
  const { win, parentWindow, postedToParent, emitMessage, listeners } = createMockPostMessageHarness();
  const client = new McpAppClient(
    { name: 'Hi0 Computer', version: '0.3.4' },
    { availableDisplayModes: ['inline', 'fullscreen'] },
    { autoResize: false, requestTimeoutMs: 500, win, parentWindow },
  );

  const toolResults: Array<Record<string, unknown>> = [];
  const contextChanges: McpUiHostContext[] = [];
  client.ontoolresult = (res) => toolResults.push(res);
  client.onhostcontextchanged = (ctx) => contextChanges.push(ctx);

  // 1. ui/initialize handshake
  const connectPromise = client.connect();
  assert.equal(postedToParent.length, 1);
  const initReq = postedToParent[0] as {
    jsonrpc: string;
    id: number;
    method: string;
    params: {
      protocolVersion: string;
      appInfo: { name: string; version: string };
      appCapabilities: { availableDisplayModes?: string[] };
    };
  };
  assert.equal(initReq.jsonrpc, '2.0');
  assert.equal(initReq.method, 'ui/initialize');
  assert.equal(initReq.params.protocolVersion, MCP_APP_PROTOCOL_VERSION);
  assert.equal(initReq.params.protocolVersion, '2026-01-26');
  assert.deepEqual(initReq.params.appInfo, { name: 'Hi0 Computer', version: '0.3.4' });
  assert.deepEqual(initReq.params.appCapabilities, {
    availableDisplayModes: ['inline', 'fullscreen'],
  });

  emitMessage({
    jsonrpc: '2.0',
    id: initReq.id,
    result: {
      protocolVersion: '2026-01-26',
      hostInfo: { name: 'antigravity-host', version: '1.0.0' },
      hostCapabilities: { serverTools: { listChanged: true }, openLinks: {} },
      hostContext: {
        theme: 'dark',
        locale: 'en-US',
        styles: { variables: { '--color-background-primary': '#0b0e13' } },
      },
    },
  });

  await connectPromise;
  assert.deepEqual(postedToParent[1], {
    jsonrpc: '2.0',
    method: 'ui/notifications/initialized',
  });
  assert.deepEqual(client.getHostCapabilities(), {
    serverTools: { listChanged: true },
    openLinks: {},
  });
  assert.equal(client.getHostContext()?.theme, 'dark');
  assert.equal(client.getHostContext()?.locale, 'en-US');

  // 2. Concurrent JSON-RPC request correlation (out-of-order responses) + error handling
  const toolCallPromise = client.callServerTool({ name: 'hi0_execute', arguments: {} });
  const openLinkPromise = client.openLink({ url: 'https://hi0.dev' });
  const errCallPromise = client.callServerTool({ name: 'missing_tool', arguments: {} });

  const toolReq = postedToParent[2] as { id: number; method: string; params: unknown };
  const linkReq = postedToParent[3] as { id: number; method: string; params: unknown };
  const errReq = postedToParent[4] as { id: number; method: string; params: unknown };
  assert.equal(toolReq.method, 'tools/call');
  assert.deepEqual(toolReq.params, { name: 'hi0_execute', arguments: {} });
  assert.equal(linkReq.method, 'ui/open-link');
  assert.deepEqual(linkReq.params, { url: 'https://hi0.dev' });

  // Respond out of order: openLink first, then errCall, then toolCall
  emitMessage({ jsonrpc: '2.0', id: linkReq.id, result: { isError: false } });
  emitMessage({
    jsonrpc: '2.0',
    id: errReq.id,
    error: { code: -32602, message: 'Unknown tool' },
  });
  emitMessage({
    jsonrpc: '2.0',
    id: toolReq.id,
    result: { _meta: { 'hi0/viewer': { token: 'tok-123' } } },
  });

  assert.deepEqual(await openLinkPromise, { isError: false });
  assert.deepEqual(await toolCallPromise, { _meta: { 'hi0/viewer': { token: 'tok-123' } } });
  await assert.rejects(errCallPromise, (err: Error & { code?: number }) => {
    assert.equal(err.message, 'Unknown tool');
    assert.equal(err.code, -32602);
    return true;
  });

  // 3. Incoming ping request replies with empty result
  emitMessage({ jsonrpc: '2.0', id: 'host-ping-1', method: 'ping', params: {} });
  assert.deepEqual(postedToParent[5], {
    jsonrpc: '2.0',
    id: 'host-ping-1',
    result: {},
  });

  // 4. Incoming tool-result and partial host-context-changed notifications
  emitMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { _meta: { 'hi0/viewer': { httpUrl: 'http://127.0.0.1:9999', token: 'abc' } } },
  });
  assert.equal(toolResults.length, 1);
  assert.deepEqual(toolResults[0], {
    _meta: { 'hi0/viewer': { httpUrl: 'http://127.0.0.1:9999', token: 'abc' } },
  });

  emitMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: {
      theme: 'light',
      styles: { variables: { '--color-text-primary': '#111318' } },
    },
  });
  assert.equal(contextChanges.length, 1);
  assert.equal(contextChanges[0]?.theme, 'light');
  // Merged hostContext preserves earlier locale and existing style variables
  assert.equal(client.getHostContext()?.theme, 'light');
  assert.equal(client.getHostContext()?.locale, 'en-US');
  assert.deepEqual(client.getHostContext()?.styles?.variables, {
    '--color-background-primary': '#0b0e13',
    '--color-text-primary': '#111318',
  });

  // 5. Messages from non-parent sources (e.g. console-frame) or non-JSON-RPC payloads are ignored
  const countBeforeNoise = postedToParent.length;
  const foreignIframe = {};
  emitMessage({ jsonrpc: '2.0', id: 'spoof-ping', method: 'ping' }, foreignIframe);
  emitMessage(
    { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { spoofed: true } },
    foreignIframe,
  );
  emitMessage({ type: 'hi0-mcp-console-ready' }, parentWindow);
  assert.equal(postedToParent.length, countBeforeNoise);
  assert.equal(toolResults.length, 1);

  client.close();
  assert.equal(listeners.size, 0);
});

test('McpAppClient rejects pending JSON-RPC requests on timeout and on close()', async () => {
  // Timeout test
  const h1 = createMockPostMessageHarness();
  const c1 = new McpAppClient(
    { name: 'Hi0 Computer', version: '0.3.4' },
    {},
    { autoResize: false, requestTimeoutMs: 30, win: h1.win, parentWindow: h1.parentWindow },
  );
  await assert.rejects(c1.connect(), /timed out/);
  assert.equal(h1.listeners.size, 0, 'Listener must be cleaned up when connect() fails');

  // Close rejection test
  const h2 = createMockPostMessageHarness();
  const c2 = new McpAppClient(
    { name: 'Hi0 Computer', version: '0.3.4' },
    {},
    { autoResize: false, requestTimeoutMs: 5_000, win: h2.win, parentWindow: h2.parentWindow },
  );
  const connectPromise = c2.connect();
  const initReq = h2.postedToParent[0] as { id: number };
  h2.emitMessage({
    jsonrpc: '2.0',
    id: initReq.id,
    result: { hostCapabilities: { serverTools: {} }, hostContext: {} },
  });
  await connectPromise;

  const pendingCall = c2.callServerTool({ name: 'hi0_execute', arguments: {} });
  c2.close();
  await assert.rejects(pendingCall, /McpAppClient closed/);
});

test('applyDocumentTheme and applyHostStyleVariables update documentElement attributes and CSS variables', () => {
  const attrs = new Map<string, string>();
  const props = new Map<string, string>();
  const mockRoot = {
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    style: {
      colorScheme: '',
      setProperty(key: string, value: string) {
        props.set(key, value);
      },
    },
  };

  const prevDocument = globalThis.document;
  Object.defineProperty(globalThis, 'document', {
    value: { documentElement: mockRoot },
    configurable: true,
    writable: true,
  });

  try {
    applyDocumentTheme('light');
    assert.equal(attrs.get('data-theme'), 'light');
    assert.equal(mockRoot.style.colorScheme, 'light');

    applyHostStyleVariables({
      '--color-background-primary': '#ffffff',
      '--color-text-primary': '#111318',
      '--color-border-primary': undefined,
    });
    assert.equal(props.get('--color-background-primary'), '#ffffff');
    assert.equal(props.get('--color-text-primary'), '#111318');
    assert.equal(props.has('--color-border-primary'), false);
  } finally {
    Object.defineProperty(globalThis, 'document', {
      value: prevDocument,
      configurable: true,
      writable: true,
    });
  }
});

test('Bundled mcp-app-live.html stays under 30 KB without @modelcontextprotocol/ext-apps bloat', () => {
  const htmlPath = new URL('../dist/mcp-app-live.html', import.meta.url);
  const html = readFileSync(htmlPath, 'utf8');
  const sizeBytes = Buffer.byteLength(html, 'utf8');
  assert.ok(
    sizeBytes < 30 * 1024,
    `Expected dist/mcp-app-live.html to be under 30 KB, got ${(sizeBytes / 1024).toFixed(1)} KB (${sizeBytes} bytes)`,
  );
  assert.match(html, /ui\/initialize/);
  assert.match(html, /2026-01-26/);
});

function encodeDisplayFeature(id = 4): Buffer {
  const b = Buffer.alloc(9);
  b[0] = FRAME_FEATURE;
  b.writeUInt32LE(id, 1);
  b.writeUInt32LE(0, 5);
  return b;
}

function encodeDisplayEvent(op: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const b = Buffer.alloc(7 + payload.length);
  b[0] = FRAME_EVENT;
  b.writeUInt16LE(op, 1);
  b.writeUInt32LE(payload.length, 3);
  payload.copy(b, 7);
  return b;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out opening WS: ${url}`));
    }, 4000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function closeWs(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.close();
  });
}

test('createMcpAppLiveController exposes activeGrantCount for unexpired grants without conflating with live sockets', () => {
  const grantStore = new McpViewerGrantStore();
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  const live = createMcpAppLiveController({
    arbiter,
    grantStore,
    getHttpOrigin: () => 'http://127.0.0.1:43100',
  });

  assert.equal(live.activeGrantCount(), 0);
  assert.equal('activeViewerCount' in live, false);

  live.buildViewerMeta('sess-1', 'codex', true);
  assert.equal(live.activeGrantCount(), 1);

  live.revokeSession('sess-1');
  assert.equal(live.activeGrantCount(), 0);
});

test('Live viewer WebSockets (not unexpired grants) control liveViewerOpen, ShadowCompositor idle disconnect, and takeover teardown', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-live-ws-'));

  // Fake upstream wlandr WebSocket server that immediately sends a synced v2 frame
  const upstreamSockets = new Set<WebSocket>();
  const upstreamWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
  const upstreamAddr = upstreamWss.address();
  const upstreamPort = typeof upstreamAddr === 'object' && upstreamAddr ? upstreamAddr.port : 0;
  upstreamWss.on('connection', (sock) => {
    upstreamSockets.add(sock);
    sock.on('close', () => {
      upstreamSockets.delete(sock);
    });
    // Send FEATURE + SYNCED (op 13) so DisplayMux and ShadowCompositor complete sync
    sock.send(Buffer.concat([encodeDisplayFeature(4), encodeDisplayEvent(13)]));
  });

  const stubVm: VmController = {
    async status() {
      return {
        runtime: 'apple-container' as const,
        vmName: 'hi0-test',
        image: 'hi0-test:latest',
        workspaceDir: wsDir,
        vmRunning: true,
        waylandReady: true,
        wlandrPort: upstreamPort,
        launcherPort: 0,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async launchApp() {
      return { ok: true };
    },
    async reset() {
      return this.status();
    },
    async execShell() {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        cwd: '/workspace',
        user: 'guiuser' as const,
      };
    },
  };

  const idleDisconnectMs = 300;
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    upstreamDisplayWsUrl: `ws://127.0.0.1:${upstreamPort}/ws`,
    initialControlState: 'AGENT_CONTROL',
    shadowIdleDisconnectMs: idleDisconnectMs,
    hostBrowser: null,
    vm: stubVm,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'live-viewer-test', displayName: 'Live Viewer Test' }),
    });
    assert.equal(regRes.status, 200);
    const { token: userToken } = (await regRes.json()) as { token?: string };
    assert.ok(userToken);
    const mcpAuth = { Authorization: `Bearer ${userToken}` };

    const initRes = await fetch(`${hub.url}/mcp?user=live-viewer-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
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
    assert.equal(initRes.status, 200);
    const uiSid = initRes.headers.get('mcp-session-id')!;

    // 1. Mint a 60-minute viewer grant WITHOUT opening any viewer WebSocket
    const launchRes = await fetch(`${hub.url}/mcp?user=live-viewer-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': uiSid, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const launchBody = (await launchRes.json()) as {
      result: { _meta?: { 'hi0/viewer'?: { token: string } } };
    };
    const viewerToken = launchBody.result._meta?.['hi0/viewer']?.token;
    assert.ok(viewerToken && viewerToken.length >= 32);

    const checkLiveViewerOpen = async (): Promise<boolean> => {
      const res = await hub.runMcpTool('hi0_search', {}, { userId: 'live-viewer-test' });
      assert.equal(res.ok, true);
      return Boolean((res.data as { liveViewerOpen?: boolean } | undefined)?.liveViewerOpen);
    };

    // With only an unexpired grant and zero open sockets, liveViewerOpen must be false.
    // hi0_search also connects ShadowCompositor -> DisplayMux opens upstream wlandr.
    assert.equal(await checkLiveViewerOpen(), false);
    await waitForCondition(() => upstreamSockets.size === 1, 2000, 'upstream wlandr connect');

    // ShadowCompositor must disconnect after idleDisconnectMs and DisplayMux must close upstream wlandr
    await waitForCondition(
      () => upstreamSockets.size === 0,
      2000,
      'ShadowCompositor idle disconnect and upstream wlandr close',
    );

    // Reconnect ShadowCompositor and verify human takeover disconnects it immediately despite the unexpired grant
    assert.equal(await checkLiveViewerOpen(), false);
    await waitForCondition(() => upstreamSockets.size === 1, 2000, 'upstream wlandr reconnect');

    const takeoverRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ locked: true }),
    });
    assert.equal(takeoverRes.status, 200);
    await waitForCondition(
      () => upstreamSockets.size === 0,
      1000,
      'immediate ShadowCompositor disconnect on takeover',
    );

    // Hand back to AGENT_CONTROL for socket-liveness checks
    const handbackRes = await fetch(`${hub.url}/api/control/handback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({}),
    });
    assert.equal(handbackRes.status, 200);

    // 2. Opening a viewer /ws/control socket keeps liveViewerOpen true and ShadowCompositor busy past idleDisconnectMs
    const controlWs = await openWs(
      `ws://127.0.0.1:${hub.port}/ws/control?viewerToken=${encodeURIComponent(viewerToken)}`,
    );
    try {
      assert.equal(await checkLiveViewerOpen(), true);
      await waitForCondition(() => upstreamSockets.size === 1, 2000, 'upstream connect with /ws/control');

      // Wait longer than 2x idleDisconnectMs — ShadowCompositor must stay connected while viewer socket is open
      await new Promise((r) => setTimeout(r, idleDisconnectMs * 2 + 80));
      assert.equal(
        upstreamSockets.size,
        1,
        'ShadowCompositor and upstream wlandr must remain connected while viewer /ws/control socket is open',
      );
    } finally {
      await closeWs(controlWs);
    }

    // Closing the viewer /ws/control socket restores liveViewerOpen=false and idle disconnect
    await waitForCondition(() => upstreamSockets.size === 0, 2000, 'idle disconnect after /ws/control close');
    assert.equal(await checkLiveViewerOpen(), false);
    await waitForCondition(
      () => upstreamSockets.size === 0,
      2000,
      'idle disconnect after post-close hi0_search',
    );

    // Grant must still be valid for reconnect after socket close
    const statusAfterControlClose = await fetch(`${hub.url}/api/status`, {
      headers: { 'X-Hi0-Viewer-Token': viewerToken },
    });
    assert.equal(statusAfterControlClose.status, 200);

    // 3. Opening a viewer /ws/display socket also keeps liveViewerOpen true and ShadowCompositor busy
    const displayWs = await openWs(
      `ws://127.0.0.1:${hub.port}/ws/display?viewerToken=${encodeURIComponent(viewerToken)}`,
    );
    try {
      assert.equal(await checkLiveViewerOpen(), true);
      await waitForCondition(() => upstreamSockets.size === 1, 2000, 'upstream connect with /ws/display');

      await new Promise((r) => setTimeout(r, idleDisconnectMs * 2 + 80));
      assert.equal(
        upstreamSockets.size,
        1,
        'Upstream wlandr must remain connected while viewer /ws/display socket is open',
      );
    } finally {
      await closeWs(displayWs);
    }

    // Closing /ws/display restores liveViewerOpen=false and ShadowCompositor idle disconnect
    await waitForCondition(() => upstreamSockets.size === 0, 2000, 'idle disconnect after /ws/display close');
    assert.equal(await checkLiveViewerOpen(), false);
    await waitForCondition(
      () => upstreamSockets.size === 0,
      2000,
      'idle disconnect after post-display-close hi0_search',
    );

    // Grant remains valid for reconnecting a fresh viewer /ws/display socket
    const reconnectDisplayWs = await openWs(
      `ws://127.0.0.1:${hub.port}/ws/display?viewerToken=${encodeURIComponent(viewerToken)}`,
    );
    try {
      assert.equal(await checkLiveViewerOpen(), true);
    } finally {
      await closeWs(reconnectDisplayWs);
    }
    await waitForCondition(() => upstreamSockets.size === 0, 2000, 'idle disconnect after reconnect close');
    assert.equal(await checkLiveViewerOpen(), false);
  } finally {
    await hub.close();
    for (const sock of upstreamSockets) {
      sock.terminate();
    }
    await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('readHi0McpAppResourceByUriAsync caches HTML across repeated reads, reloads on change, and returns null when removed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-mcp-app-cache-'));
  const htmlPath = join(dir, 'custom-live.html');
  const prevEnv = process.env.HI0_MCP_APP_HTML;
  try {
    writeFileSync(htmlPath, '<!doctype html><html><body>v1</body></html>', 'utf8');
    process.env.HI0_MCP_APP_HTML = htmlPath;

    const readFileSpy = t.mock.method(fsPromises, 'readFile');

    const first = await readHi0McpAppResourceByUriAsync(
      HI0_MCP_APP_RESOURCE_URI,
      'http://127.0.0.1:1108',
    );
    assert.ok(first);
    assert.equal(first.contents[0]?.text, '<!doctype html><html><body>v1</body></html>');
    assert.equal(readFileSpy.mock.callCount(), 1);

    // Repeated read hits in-memory cache without re-reading file contents
    const second = await readHi0McpAppResourceByUriAsync(
      HI0_MCP_APP_RESOURCE_URI,
      'http://127.0.0.1:1108',
    );
    assert.ok(second);
    assert.equal(second.contents[0]?.text, '<!doctype html><html><body>v1</body></html>');
    assert.equal(readFileSpy.mock.callCount(), 1);

    // Changing content size triggers cache reload
    writeFileSync(htmlPath, '<!doctype html><html><body>v2-updated</body></html>', 'utf8');
    const third = await readHi0McpAppResourceByUriAsync(
      HI0_MCP_APP_RESOURCE_URI,
      'http://127.0.0.1:1108',
    );
    assert.ok(third);
    assert.equal(third.contents[0]?.text, '<!doctype html><html><body>v2-updated</body></html>');
    assert.equal(readFileSpy.mock.callCount(), 2);

    // Changing mtimeMs with identical byte size also triggers cache reload
    writeFileSync(htmlPath, '<!doctype html><html><body>v3-updated</body></html>', 'utf8');
    const future = new Date(Date.now() + 10_000);
    utimesSync(htmlPath, future, future);
    const fourth = await readHi0McpAppResourceByUriAsync(
      HI0_MCP_APP_RESOURCE_URI,
      'http://127.0.0.1:1108',
    );
    assert.ok(fourth);
    assert.equal(fourth.contents[0]?.text, '<!doctype html><html><body>v3-updated</body></html>');
    assert.equal(readFileSpy.mock.callCount(), 3);

    // Removing the file evicts the cache and returns null
    rmSync(htmlPath);
    const missing = await readHi0McpAppResourceByUriAsync(
      HI0_MCP_APP_RESOURCE_URI,
      'http://127.0.0.1:1108',
    );
    assert.equal(missing, null);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.HI0_MCP_APP_HTML;
    } else {
      process.env.HI0_MCP_APP_HTML = prevEnv;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
