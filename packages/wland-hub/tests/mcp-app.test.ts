import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  detectMcpAppHostProfile,
  HI0_MCP_APP_RESOURCE_URI,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  McpViewerGrantStore,
} from '../src/mcp-app.js';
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
      ['hi0_search', 'hi0_execute', 'hi0_screenshot', 'human_takeover'],
    );
    assert.equal(
      plainToolsBody.result.tools.some((t) => t._meta !== undefined),
      false,
    );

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
      ['hi0_search', 'hi0_execute', 'hi0_screenshot', 'human_takeover'],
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
    const appDescriptor = resListBody.result.resources.find(
      (r) => r.uri === HI0_MCP_APP_RESOURCE_URI,
    );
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
        _meta?: {
          'hi0/viewer'?: { httpUrl: string; embedUrl: string; token: string; canControl: boolean };
        };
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

    const handBackRes = await fetch(`${hub.url}/api/control/handback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Viewer-Token': viewerMeta.token },
      body: JSON.stringify({}),
    });
    assert.equal(handBackRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().state, 'AGENT_CONTROL');
    assert.equal(hub.arbiter.getSnapshot().epoch, epochBefore + 1);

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
      result: {
        tools: Array<{
          name: string;
          inputSchema?: { required?: string[] };
          _meta?: Record<string, unknown>;
        }>;
      };
    };
    const toolsByName = new Map(listBody.result.tools.map((t) => [t.name, t]));
    assert.equal(toolsByName.size, 4);
    assert.equal(toolsByName.get('hi0_execute')?._meta, undefined);
    assert.equal(toolsByName.get('hi0_execute')?.inputSchema?.required?.includes('code'), true);
    assert.deepEqual(toolsByName.get('hi0_screenshot')?._meta?.ui, {
      resourceUri: HI0_MCP_APP_RESOURCE_URI,
    });
    assert.deepEqual(toolsByName.get('human_takeover')?._meta?.ui, {
      resourceUri: HI0_MCP_APP_RESOURCE_URI,
    });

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
    assert.equal(oaiTools.size, 4);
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
  assert.notEqual(
    rotated.token,
    first.token,
    'Grant should rotate once remaining TTL <= reuseMargin',
  );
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
