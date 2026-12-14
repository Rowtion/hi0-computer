import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import { CODE_MODE_READY_PREFIX, CODE_MODE_RPC_PREFIX, CODE_MODE_EXIT_PREFIX } from '../src/code-mode-sdk.js';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';
import { DisplayMux, FRAME_CALL, FRAME_EVENT } from '../src/display-mux.js';
import { resolveStdioScriptPath } from '../src/hi0-cli.js';
import { deflateSync } from 'node:zlib';

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const chunk = (type: string, data: Buffer) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    let crc = 0xffffffff;
    for (const byte of Buffer.concat([typeBuf, data])) {
      crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    }
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (1 + width * 4);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = rowOff + 1 + x * 4;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
      raw[p + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
import { InputArbiter } from '../src/index.js';
import {
  createMcpAppLiveController,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  McpViewerGrantStore,
} from '../src/mcp-app.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { createHubServer } from '../src/server.js';
import { SpaceConfigManager } from '../src/space-config.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

function localPythonSpawnSpec(runnerPyCode: string, _cwd: string) {
  return {
    command: 'python3',
    args: ['-u', '-c', runnerPyCode],
    env: process.env,
  };
}

test('P0-2a: InputArbiter blocks ui_screenshot, hi0_screenshot, and ui_observe during active HUMAN_TAKEOVER (!idleYielded)', () => {
  const arbiter = new InputArbiter();
  arbiter.takeover('local-console', { locked: false });
  assert.equal(arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
  assert.equal(arbiter.getSnapshot().locked, false);
  assert.equal(Boolean(arbiter.getSnapshot().idleYielded), false);

  for (const visualTool of ['ui_screenshot', 'hi0_screenshot', 'ui_observe'] as const) {
    const res = arbiter.guardMcpTool(visualTool);
    assert.ok(res, `Expected ${visualTool} to be blocked during active casual HUMAN_TAKEOVER`);
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'HUMAN_IN_CONTROL');
  }

  // Non-visual background tools remain allowed during unlocked casual interaction
  assert.equal(arbiter.guardMcpTool('shell_exec'), null);
  assert.equal(arbiter.guardMcpTool('workspace_files'), null);

  // Automated idle-yielded desktop state permits observation cleanly
  arbiter.takeover('local-console', { locked: false, idleYield: true });
  assert.equal(arbiter.getSnapshot().idleYielded, true);
  assert.equal(arbiter.guardMcpTool('ui_observe'), null);
  assert.equal(arbiter.guardMcpTool('ui_screenshot'), null);
  assert.equal(arbiter.guardMcpTool('hi0_screenshot'), null);
});

test('P0-2b & P0-2c: /api/mcp/call and /mcp gate hidden tools with auth + RBAC, block blank-header admin escalation, require viewerToken on hi0_app_frame, and enforce handback controller ownership', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-sec-auth-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  try {
    // Configure two agent users: collaborator ('agy-collab') and readonly ('ro-viewer')
    const collabRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'agy-collab', displayName: 'Antigravity Collab' }),
    });
    assert.equal(collabRes.status, 200);
    const collabJson = (await collabRes.json()) as { token: string };

    const roRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'ro-viewer', displayName: 'Readonly Bot', trustLevel: 'readonly' }),
    });
    assert.equal(roRes.status, 200);
    const roJson = (await roRes.json()) as { token: string };

    // 1. Blank headers MUST NOT escalate to admin once agent users are configured
    const anonWrite = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'workspace_files',
        input: { action: 'write', path: 'out/pwn.txt', content: 'escalated' },
      }),
    });
    const anonWriteBody = (await anonWrite.json()) as { ok: boolean };
    assert.equal(anonWriteBody.ok, false);
    assert.equal(existsSync(join(wsDir, 'out', 'pwn.txt')), false);

    // 2. Unauthenticated / revoked-token callers MUST be blocked BEFORE hidden tools & hi0_present_rpc
    for (const hiddenTool of ['hi0_app_frame', 'hi0_app_control', 'hi0_app_input', 'hi0_present_rpc']) {
      const badTokRes = await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer hi0_u_000000000000000000000000',
        },
        body: JSON.stringify({ tool: hiddenTool, input: { action: 'takeover', kind: 'health' } }),
      });
      assert.equal(badTokRes.status, 403, `Expected 403 for revoked token on ${hiddenTool}`);
    }

    // 3. Readonly user MUST be blocked from invoking hidden tools on both /api/mcp/call and /mcp
    const roHiddenHttp = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roJson.token}`,
      },
      body: JSON.stringify({ tool: 'hi0_app_frame', input: {} }),
    });
    assert.equal(roHiddenHttp.status, 403);

    const roMcpInit = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roJson.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: {
            extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
          },
        },
      }),
    });
    assert.equal(roMcpInit.status, 200);
    const roSid = roMcpInit.headers.get('mcp-session-id')!;

    const roMcpHidden = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roJson.token}`,
        'Mcp-Session-Id': roSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_app_frame', arguments: {} },
      }),
    });
    const roMcpHiddenBody = (await roMcpHidden.json()) as {
      result?: { isError?: boolean };
      error?: unknown;
    };
    assert.equal(Boolean(roMcpHiddenBody.error || roMcpHiddenBody.result?.isError), true);

    // 4. Collaborator calling hi0_app_frame WITHOUT a pre-minted viewerToken MUST fail and MUST NOT mint a token
    const collabInit = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${collabJson.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: {
            extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
          },
        },
      }),
    });
    const collabSid = collabInit.headers.get('mcp-session-id')!;

    const unmintedFrameRes = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${collabJson.token}`,
        'Mcp-Session-Id': collabSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'hi0_app_frame', arguments: {} },
      }),
    });
    const unmintedFrameBody = (await unmintedFrameRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }>; _meta?: Record<string, unknown> };
    };
    assert.equal(unmintedFrameBody.result.isError, true);
    assert.match(unmintedFrameBody.result.content[0]?.text ?? '', /INVALID_VIEWER_TOKEN/);
    assert.equal(unmintedFrameBody.result._meta?.['hi0/viewer'], undefined);

    // 5. Legitimate entrypoint launch mints viewerToken; with viewerToken, hi0_app_frame works in AGENT_CONTROL
    const launchRes = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${collabJson.token}`,
        'Mcp-Session-Id': collabSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const launchBody = (await launchRes.json()) as {
      result: { _meta?: { 'hi0/viewer'?: { token: string } } };
    };
    const viewerToken = launchBody.result._meta?.['hi0/viewer']?.token;
    assert.ok(viewerToken);

    const validFrameRes = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${collabJson.token}`,
        'Mcp-Session-Id': collabSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'hi0_app_frame', arguments: { viewerToken } },
      }),
    });
    const validFrameBody = (await validFrameRes.json()) as { result: { isError: boolean } };
    assert.equal(validFrameBody.result.isError, false);

    // 6. When local-console holds HUMAN_TAKEOVER, hi0_app_control(handback) from mcp-app viewer MUST NOT hijack handback!
    const consoleTakeover = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'local-console', locked: true }),
    });
    assert.equal(consoleTakeover.status, 200);
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().controllerClientId, 'local-console');

    const hijackHandback = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${collabJson.token}`,
        'Mcp-Session-Id': collabSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'hi0_app_control', arguments: { action: 'handback', viewerToken } },
      }),
    });
    const hijackBody = (await hijackHandback.json()) as { result: { isError: boolean } };
    assert.equal(hijackBody.result.isError, true);
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().controllerClientId, 'local-console');

    // And hi0_app_frame MUST NOT capture frames while local-console holds active HUMAN_TAKEOVER
    const blockedFrame = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${collabJson.token}`,
        'Mcp-Session-Id': collabSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'hi0_app_frame', arguments: { viewerToken } },
      }),
    });
    const blockedFrameBody = (await blockedFrame.json()) as {
      result: { isError: boolean; structuredContent?: { dataBase64?: string } };
    };
    assert.equal(blockedFrameBody.result.isError, true);
    assert.equal(blockedFrameBody.result.structuredContent?.dataBase64, undefined);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('P0-6, P0-8 & P1-4: VmDriver boot HI0_EGRESS_* env vars, UTF-8 safe 4MiB execShell truncation, and stdin-piped >100KB / >=3.5MiB guest HTTP fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-vm-exec-'));
  try {
    // 1. HI0_EGRESS_MODE and HI0_EGRESS_ALLOWED_DOMAINS passed at container/WSL start
    const appleDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      workspaceDir: join(dir, 'space'),
      egressPolicy: { mode: 'allowlist', allowedDomains: ['api.github.com', '*.npmjs.org'] },
    } as never);
    const appleArgs = appleDriver.buildContainerRunArgs();
    assert.ok(appleArgs.includes('HI0_EGRESS_MODE=allowlist'));
    assert.ok(appleArgs.includes('HI0_EGRESS_ALLOWED_DOMAINS=api.github.com,*.npmjs.org'));

    const wslDriver = new WslVmDriver({
      baseDataDir: dir,
      workspaceDir: join(dir, 'space'),
      egressPolicy: { mode: 'none', allowedDomains: [] },
      execWsl: async () => ({ stdout: '', stderr: '' }),
    } as never);
    const wslArgs = wslDriver.buildEntrypointCommandArgs();
    assert.ok(wslArgs.includes('HI0_EGRESS_MODE=none'));

    // 2. execShell 4MiB UTF-8 / surrogate-pair safe truncation + stdoutTruncated flag
    class TestLocalExecDriver extends AppleContainerVmDriver {
      protected override buildShellExecSpec(command: string, _resolvedCwd: string) {
        return {
          command: 'python3',
          args: ['-c', command],
          env: process.env,
        };
      }
      override buildGuestPythonSpawnSpec(pythonArgs: readonly string[]) {
        return {
          command: 'python3',
          args: [...pythonArgs],
          env: process.env,
        };
      }
    }

    // Local stub launcher server returning 501 Not Implemented to CONNECT /dev/tunnel so
    // DevPortProxyManager deterministically triggers its legacy stdin-piped Python fallback
    // on every OS without depending on any real container running on port 18082.
    const legacyLauncher = createServer((_req, res) => {
      res.writeHead(501, { 'Content-Type': 'text/plain' });
      res.end('Not Implemented');
    });
    legacyLauncher.on('connect', (_req, socket) => {
      socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n');
    });
    await new Promise<void>((r) => legacyLauncher.listen(0, '127.0.0.1', () => r()));
    const legacyLauncherPort = (legacyLauncher.address() as AddressInfo).port;

    const execDriver = new TestLocalExecDriver({
      baseDataDir: dir,
      workspaceDir: join(dir, 'space'),
      launcherPort: legacyLauncherPort,
    });
    // Emit 1 byte 'A' + 1,050,000 4-byte emojis ('🚀') so byte 4,194,304 lands mid-emoji!
    const pyEmit =
      'import sys; sys.stdout.buffer.write(b"A" + ("\\U0001f680".encode("utf-8") * 1050000)); sys.stdout.buffer.flush()';
    const execRes = await execDriver.execShell(pyEmit, { timeoutMs: 15_000 });
    assert.equal(execRes.exitCode, 0);
    assert.equal((execRes as { stdoutTruncated?: boolean }).stdoutTruncated, true);
    assert.ok(Buffer.byteLength(execRes.stdout, 'utf8') <= 4 * 1024 * 1024);
    assert.equal(execRes.stdout.includes('\uFFFD'), false, 'Must not contain UTF-8 replacement character');
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(execRes.stdout), false, 'Must not contain lone UTF-16 surrogates');

    // 3. Guest HTTP fallback via stdin handles >150KB request body (no E2BIG) and 3.5MiB response (no 4M Base64 JSON truncation)
    const bigPayload = Buffer.alloc(3_670_016); // 3.5 MiB
    for (let i = 0; i < bigPayload.length; i += 1) bigPayload[i] = (i * 17) & 0xff;
    let receivedPostLen = 0;

    const guestHttp = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/upload-and-fetch') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        receivedPostLen = Buffer.concat(chunks).length;
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': bigPayload.length,
        });
        res.end(bigPayload);
        return;
      }
      if (req.method === 'POST' && req.url === '/large-json') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { blob: string };
        const body = JSON.stringify({ ok: true, echoedLen: parsed.blob.length });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => guestHttp.listen(0, '127.0.0.1', () => r()));
    const guestPort = (guestHttp.address() as AddressInfo).port;

    let capturedProxy: DevPortProxyManager | null = null;
    const origReqHttp = DevPortProxyManager.prototype.requestGuestHttp;
    const origReqJson = DevPortProxyManager.prototype.requestGuestJson;
    DevPortProxyManager.prototype.requestGuestHttp = function (...args) {
      capturedProxy = this;
      return origReqHttp.apply(this, args);
    };
    DevPortProxyManager.prototype.requestGuestJson = function (...args) {
      capturedProxy = this;
      return origReqJson.apply(this, args);
    };

    const hub = await createHubServer({
      port: 0,
      workspaceDir: join(dir, 'space'),
      vm: execDriver,
      enableStudioApps: true,
    });
    try {
      // Trigger fallback by calling through hi0_present frame proxy (launcherPort is unused so openTunnel fails -> fallback!)
      await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'agy-fb', displayName: 'Agy Fallback' }),
      });
      const initRes = await fetch(`${hub.url}/mcp?user=agy-fb`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            clientInfo: { name: 'antigravity' },
            capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
          },
        }),
      });
      const sid = initRes.headers.get('mcp-session-id')!;
      const presRes = await fetch(`${hub.url}/mcp?user=agy-fb`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'hi0_present',
            arguments: { title: 'Big Asset Studio', app: { port: guestPort, path: '/' } },
          },
        }),
      });
      const presBody = (await presRes.json()) as {
        result: { _meta?: { 'hi0/present'?: { token: string } } };
      };
      const presentToken = presBody.result._meta?.['hi0/present']?.token;
      assert.ok(presentToken);

      const postBody150k = Buffer.alloc(150 * 1024, 0x61);
      const frameRes = await fetch(
        `${hub.url}/api/mcp-app-proxy/frame/${presentToken}/upload-and-fetch`,
        {
          method: 'POST',
          headers: { Origin: 'null', 'Content-Type': 'application/octet-stream' },
          body: postBody150k,
        },
      );
      assert.equal(frameRes.status, 200);
      assert.equal(receivedPostLen, postBody150k.length);
      const receivedBuf = Buffer.from(await frameRes.arrayBuffer());
      assert.equal(receivedBuf.length, bigPayload.length);
      assert.equal(receivedBuf.equals(bigPayload), true);

      assert.ok(capturedProxy);
      const jsonFbRes = await (capturedProxy as DevPortProxyManager).requestGuestJson(guestPort, {
        method: 'POST',
        path: '/large-json',
        body: { blob: 'x'.repeat(160_000) },
      });
      assert.equal(jsonFbRes.ok, true);
      assert.deepEqual(jsonFbRes.data, { ok: true, echoedLen: 160_000 });
    } finally {
      DevPortProxyManager.prototype.requestGuestHttp = origReqHttp;
      DevPortProxyManager.prototype.requestGuestJson = origReqJson;
      await hub.close();
      await new Promise<void>((r) => guestHttp.close(() => r()));
      await new Promise<void>((r) => legacyLauncher.close(() => r()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-9 & P1-4: CodeModeDispatcher incremental UTF-8 pipe decoder, >3.8MiB SDK pre-check, and oversized NDJSON line state machine without deadlock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-cm-sec-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    // 1. Multi-byte UTF-8 split right across 4096-byte OS pipe read boundary
    const splitUtf8Res = await dispatcher.execute({
      language: 'python',
      cwd: dir,
      timeoutMs: 10_000,
      code: `
import os
# 4095 ASCII bytes + 3-byte CJK '中' (bytes 4095, 4096, 4097) + 4-byte emoji '🚀'
payload = (b"a" * 4095) + "中🚀ok\\n".encode("utf-8")
os.write(1, payload[:4096])
os.write(1, payload[4096:])
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(splitUtf8Res.ok, true, splitUtf8Res.stderrTail);
    assert.equal(splitUtf8Res.stdoutTail.includes('\uFFFD'), false, 'Incremental decoder must not corrupt split UTF-8');
    assert.match(splitUtf8Res.stdoutTail, /中🚀ok/);

    // 2. >3.8MiB RPC payload fails fast with PAYLOAD_TOO_LARGE instead of deadlocking
    const hugeRpcRes = await dispatcher.execute({
      language: 'python',
      cwd: dir,
      timeoutMs: 8_000,
      code: `
try:
    hi0.files.write("/workspace/out/too_big.txt", "x" * (4 * 1024 * 1024))
    hi0.result({"caught": False})
except Exception as e:
    hi0.result({"caught": True, "code": getattr(e, "code", None), "msg": str(e)})
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(hugeRpcRes.ok, true, hugeRpcRes.stderrTail);
    assert.equal((hugeRpcRes.result as { caught?: boolean })?.caught, true);
    assert.equal((hugeRpcRes.result as { code?: string })?.code, 'PAYLOAD_TOO_LARGE');

    // 3. Host-side oversized NDJSON line discard state machine on CodeModeDispatcher (> 4MiB raw __HI0_RPC_REQ__ frame)
    const rawOversizedDispatcher = new CodeModeDispatcher(() => ({
      command: 'python3',
      args: [
        '-u',
        '-c',
        `
import json, sys
init = json.loads(sys.stdin.readline())
sys.stdout.write("${CODE_MODE_READY_PREFIX}{\\"ok\\":true}\\n")
sys.stdout.flush()
cmd = json.loads(sys.stdin.readline())
run_id = cmd["runId"]
# Emit a 4.4 MiB single-line RPC frame without newline until the end, then wait for PAYLOAD_TOO_LARGE reply!
prefix = '${CODE_MODE_RPC_PREFIX}{"id":"oversized_1","runId":"' + run_id + '","method":"workspace_files","params":{"blob":"'
sys.stdout.write(prefix)
sys.stdout.write("A" * (4 * 1024 * 1024 + 400000))
sys.stdout.write('"}}\\n')
sys.stdout.flush()
reply = json.loads(sys.stdin.readline())
ok_code = (not reply.get("ok")) and reply.get("error", {}).get("code") == "PAYLOAD_TOO_LARGE"
sys.stdout.write('${CODE_MODE_EXIT_PREFIX}' + json.dumps({"runId": run_id, "exitCode": 0 if ok_code else 9}) + "\\n")
sys.stdout.flush()
`,
      ],
      env: process.env,
    }));
    try {
      const stateMachineRes = await rawOversizedDispatcher.execute({
        language: 'python',
        cwd: dir,
        timeoutMs: 6_000,
        code: 'pass',
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
      });
      assert.equal(stateMachineRes.ok, true);
      assert.equal(stateMachineRes.exitCode, 0);
    } finally {
      rawOversizedDispatcher.close();
    }
  } finally {
    dispatcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-4, P1-4 & P2-3: workspace_files readOnly enforcement, .hi0 & out/logs symlink protection, bounded UTF-8 read, and lazy first-screenshot password masking', async () => {
  const base = mkdtempSync(join(tmpdir(), 'hi0-fs-sec-'));
  const wsDir = join(base, 'space');
  const roLinkedDir = join(base, 'ro-linked');
  const roHarnessDir = join(base, 'ro-harness');
  const outsideDir = join(base, 'outside-secret');
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  mkdirSync(roLinkedDir, { recursive: true });
  mkdirSync(roHarnessDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(roLinkedDir, 'readme.md'), '# Read Only Linked', 'utf8');
  writeFileSync(join(roHarnessDir, 'doc.md'), '# Read Only Harness', 'utf8');
  writeFileSync(join(wsDir, 'out', 'src.txt'), 'copy-me', 'utf8');
  writeFileSync(join(wsDir, 'out', 'utf8.txt'), '你好世界Hello', 'utf8'); // '你'=3B, '好'=3B, '世'=3B, '界'=3B
  const outsideVictim = join(outsideDir, 'victim.json');
  writeFileSync(outsideVictim, 'ORIGINAL_SECRET', 'utf8');

  // Plant symlinks inside workspace before Hub & runtime write .hi0/locale.json and out/logs/*.log
  mkdirSync(join(wsDir, '.hi0'), { recursive: true });
  symlinkSync(outsideVictim, join(wsDir, '.hi0', 'locale.json'));
  symlinkSync(outsideDir, join(wsDir, 'out', 'logs'));

  const arbiter = new InputArbiter();
  const redPng = makeSolidPng(20, 20, 240, 20, 20);

  let cdpEvaluatedForMask = false;
  const fakeShadow = {
    isConnected: () => true,
    ensureConnected: async () => ({} as never),
    getCommitSeq: () => 1,
    getViewport: () => ({ width: 1280, height: 800 }),
    windows: () => [
      {
        key: '1:1',
        conn: 1,
        surface: 1,
        appId: 'chromium',
        title: 'Sign In - Chromium',
        x: 0,
        y: 0,
        width: 20,
        height: 20,
        gx: 0,
        gy: 0,
        gw: 20,
        gh: 20,
        order: 1,
        focused: true,
        maximized: false,
        minimized: false,
      },
    ],
    screenshotPng: async () => ({ png: redPng, width: 20, height: 20 }),
    captureScreenshot: async () => ({
      data: redPng,
      mimeType: 'image/png' as const,
      width: 20,
      height: 20,
    }),
  };

  const runtime = createMcpRuntime({
    arbiter,
    workspaceDir: wsDir,
    shadow: fakeShadow as never,
    getLinkedFolders: () => [
      {
        id: 'ro-docs',
        name: 'ro-docs',
        hostPath: roLinkedDir,
        mountName: 'ro-docs',
        readOnly: true,
        addedAt: new Date().toISOString(),
      },
    ],
    getHarnessRoots: () => [
      {
        hostPath: roHarnessDir,
        containerPath: '/host/ro-repo',
        mountName: 'ro-repo',
        name: 'ro-repo',
        source: 'mcp_roots',
        readOnly: true,
      },
    ],
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: wsDir,
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: wsDir,
        apps: [],
      }),
      launchApp: async () => ({ ok: true }),
      execShell: async (_cmd, opts) => {
        opts?.onChunk?.('stdout', 'bg log line\n');
        return { exitCode: 0, stdout: 'bg log line\n', stderr: '', cwd: '/workspace', user: 'shelluser' };
      },
      cdpTargets: async () => [
        { targetId: 't-login', type: 'page', title: 'Sign In', url: 'https://example.com/login' },
      ],
      cdpCommand: async (method: string) => {
        if (method === 'Page.createIsolatedWorld') {
          return { ok: true, targetId: 't-login', result: { executionContextId: 7 } } as never;
        }
        if (method === 'Runtime.evaluate') {
          cdpEvaluatedForMask = true;
          return {
            ok: true,
            targetId: 't-login',
            result: {
              result: {
                value: {
                  width: 20,
                  height: 20,
                  dpr: 1,
                  sensitiveRects: [{ x: 2, y: 2, width: 14, height: 14 }],
                },
              },
            },
          } as never;
        }
        return { ok: true, targetId: 't-login', result: {} } as never;
      },
    },
  });

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
  });

  try {
    // 1. Updating Hub preferences MUST NOT overwrite outsideVictim through .hi0/locale.json symlink
    await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'zh-Hans' }),
    });
    assert.equal(readFileSync(outsideVictim, 'utf8'), 'ORIGINAL_SECRET');

    // 2. Background shell_exec MUST NOT write job-1.log into outsideDir through out/logs symlink
    const bgRes = await runtime.executeTool('shell_exec', {
      command: 'echo hi',
      background: true,
    });
    assert.equal(bgRes.ok, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(existsSync(join(outsideDir, 'job-1.log')), false);

    // 3. Read-only linkedFolders and harnessRoots reject write, edit, mkdir, and copy destPath
    const roWrite1 = await runtime.executeTool('workspace_files', {
      action: 'write',
      path: '/projects/ro-docs/hack.txt',
      content: 'nope',
    });
    assert.equal(roWrite1.ok, false);
    assert.equal(roWrite1.error?.code, 'ACTION_BLOCKED');

    const roEdit1 = await runtime.executeTool('workspace_files', {
      action: 'edit',
      path: '/projects/ro-docs/readme.md',
      oldText: 'Read Only',
      newText: 'Writable',
    });
    assert.equal(roEdit1.ok, false);
    assert.equal(roEdit1.error?.code, 'ACTION_BLOCKED');

    const roMkdir1 = await runtime.executeTool('workspace_files', {
      action: 'mkdir',
      path: '/host/ro-repo/new-dir',
    });
    assert.equal(roMkdir1.ok, false);
    assert.equal(roMkdir1.error?.code, 'ACTION_BLOCKED');

    const roCopy1 = await runtime.executeTool('workspace_files', {
      action: 'copy',
      path: '/workspace/out/src.txt',
      destPath: '/projects/ro-docs/copied.txt',
    });
    assert.equal(roCopy1.ok, false);
    assert.equal(roCopy1.error?.code, 'ACTION_BLOCKED');

    const roCopy2 = await runtime.executeTool('workspace_files', {
      action: 'copy',
      path: '/workspace/out/src.txt',
      destPath: '/host/ro-repo/copied.txt',
    });
    assert.equal(roCopy2.ok, false);
    assert.equal(roCopy2.error?.code, 'ACTION_BLOCKED');

    // Reading from read-only mounts still works!
    const roRead = await runtime.executeTool('workspace_files', {
      action: 'read',
      path: '/host/ro-repo/doc.md',
    });
    assert.equal(roRead.ok, true);

    // 4. workspace_files(read) with maxBytes cutting mid-UTF-8 char trims trailing partial sequence cleanly
    const partialRead = await runtime.executeTool('workspace_files', {
      action: 'read',
      path: '/workspace/out/utf8.txt',
      maxBytes: 10, // 3 ('你') + 3 ('好') + 3 ('世') + 1st byte of '界' -> trims to 9 bytes ('你好世')
    });
    assert.equal(partialRead.ok, true);
    const partialData = partialRead.data as { content: string; truncated: boolean };
    assert.equal(partialData.truncated, true);
    assert.equal(partialData.content, '你好世');
    assert.equal(partialData.content.includes('\uFFFD'), false);

    // 5. First ui_screenshot in epoch lazily inspects & masks sensitive password fields even without prior ui_observe!
    const shotRes = await runtime.executeTool('ui_screenshot', {
      scope: 'window',
      app: 'chromium',
    });
    assert.equal(shotRes.ok, true);
    assert.equal(cdpEvaluatedForMask, true);
    assert.equal((shotRes.data as { redactedRegions?: number })?.redactedRegions, 1);
  } finally {
    runtime.close();
    await hub.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('P1-1, P1-2, P2-2 & P2-5: mcp-app 3s vm.status cache, HTTP 206 Range on /api/space/file & preview, DisplayMux 32MiB cap, HI0_MCP_STDIO_PATH, and retired routes 404', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-perf-routes-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  const mediaBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'ascii'); // 36 bytes
  writeFileSync(join(wsDir, 'out', 'clip.mp4'), mediaBytes);
  writeFileSync(join(wsDir, 'out', 'note.txt'), 'live-text-route', 'utf8');

  // 1. hi0-cli resolveStdioScriptPath checks HI0_MCP_STDIO_PATH before HI0_STDIO_SCRIPT_PATH
  const prevMcpStdio = process.env.HI0_MCP_STDIO_PATH;
  const prevStdioScript = process.env.HI0_STDIO_SCRIPT_PATH;
  try {
    process.env.HI0_MCP_STDIO_PATH = '/custom/native-shell/stdio.js';
    process.env.HI0_STDIO_SCRIPT_PATH = '/legacy/fallback/stdio.js';
    assert.equal(resolveStdioScriptPath(), resolve('/custom/native-shell/stdio.js'));
  } finally {
    if (prevMcpStdio === undefined) delete process.env.HI0_MCP_STDIO_PATH;
    else process.env.HI0_MCP_STDIO_PATH = prevMcpStdio;
    if (prevStdioScript === undefined) delete process.env.HI0_STDIO_SCRIPT_PATH;
    else process.env.HI0_STDIO_SCRIPT_PATH = prevStdioScript;
  }

  // 2. mcp-app 3,000 ms vm.status() cache + invalidation on control state transition
  let statusCalls = 0;
  const appArbiter = new InputArbiter();
  const grantStore = new McpViewerGrantStore();
  const liveCtrl = createMcpAppLiveController({
    arbiter: appArbiter,
    grantStore,
    vm: {
      status: async () => {
        statusCalls += 1;
        return {
          runtime: 'apple-container',
          vmName: 'hi0-test',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: wsDir,
          apps: [],
        };
      },
    },
    getHttpOrigin: () => 'http://127.0.0.1:17700',
    getActivePhase: () => null,
    performHumanTakeover: (cid) => {
      appArbiter.takeover(cid, { locked: true });
    },
    performHumanHandback: async (cid) => {
      appArbiter.handback(cid);
      return { clipboardCleared: true };
    },
  });
  await liveCtrl.buildStateSnapshot();
  await liveCtrl.buildStateSnapshot();
  await liveCtrl.buildStateSnapshot();
  assert.equal(statusCalls, 1, 'Expected vm.status() to be cached across rapid 30Hz ticks');
  appArbiter.takeover('mcp-app:u1', { locked: true });
  await liveCtrl.buildStateSnapshot();
  assert.equal(statusCalls, 2, 'Control state change must invalidate cached vm.status()');
  liveCtrl.closeAll();

  // 3. HTTP 206 Partial Content Range + retired routes 404 on Hub
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
  });
  try {
    for (const endpoint of [
      `${hub.url}/api/space/file?path=out/clip.mp4`,
      `${hub.url}/api/space/preview/out/clip.mp4`,
    ]) {
      const fullRes = await fetch(endpoint);
      assert.equal(fullRes.status, 200);
      assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');

      const rangeRes = await fetch(endpoint, {
        headers: { Range: 'bytes=10-19' },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(rangeRes.headers.get('content-range'), 'bytes 10-19/36');
      assert.equal(rangeRes.headers.get('content-length'), '10');
      assert.equal(Buffer.from(await rangeRes.arrayBuffer()).toString('ascii'), 'ABCDEFGHIJ');

      const badRangeRes = await fetch(endpoint, {
        headers: { Range: 'bytes=100-120' },
      });
      assert.equal(badRangeRes.status, 416);
    }

    // Live GET /api/space/text still works
    const liveText = await fetch(`${hub.url}/api/space/text?path=out/note.txt`);
    assert.equal(liveText.status, 200);

    // All retired dead routes return 404
    const deadChecks: Array<[string, string]> = [
      ['GET', '/api/user/profile'],
      ['PUT', '/api/user/profile'],
      ['PUT', '/api/user/memory'],
      ['POST', '/api/vm/start'],
      ['POST', '/api/store/uninstall'],
      ['GET', '/api/agent/screenshot.png'],
      ['GET', '/api/agent/preview.png'],
      ['POST', '/api/system/env/python/install'],
      ['POST', '/api/system/env/python/uninstall'],
      ['GET', '/api/space/ls'],
      ['POST', '/api/space/mkdir'],
      ['DELETE', '/api/space/entry?path=out/note.txt'],
      ['GET', '/api/space/trash'],
      ['POST', '/api/space/trash/restore'],
      ['POST', '/api/space/rename'],
      ['POST', '/api/space/extract'],
      ['POST', '/api/space/install-file'],
      ['POST', '/api/space/shell'],
      ['PUT', '/api/space/text'],
    ];
    for (const [method, path] of deadChecks) {
      const r = await fetch(`${hub.url}${path}`, {
        method,
        headers: method === 'GET' || method === 'DELETE' ? undefined : { 'Content-Type': 'application/json' },
        body: method === 'GET' || method === 'DELETE' ? undefined : '{}',
      });
      assert.equal(r.status, 404, `Expected retired route ${method} ${path} to return 404, got ${r.status}`);
    }
  } finally {
    await hub.close();
  }

  // 4. DisplayMux disconnects stalled viewer at bufferedAmount > 32 MiB
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as AddressInfo).port;
  let upClient: WebSocket | null = null;
  mockUpstream.on('connection', (ws) => {
    upClient = ws;
    ws.on('message', () => {
      const ev = Buffer.alloc(7);
      ev[0] = FRAME_EVENT;
      ev.writeUInt16LE(13, 1);
      ws.send(ev, { binary: true });
    });
  });
  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => false,
  });
  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as AddressInfo).port;
  let serverSideViewerWs: WebSocket | null = null;
  frontWss.on('connection', (ws) => {
    serverSideViewerWs = ws;
    mux.attachViewer(ws, 'stalled-tab');
  });
  const clientWs = new WebSocket(`ws://127.0.0.1:${frontPort}`);
  try {
    await new Promise<void>((resolve) => {
      clientWs.on('open', () => {
        const initCall = Buffer.alloc(19);
        initCall[0] = FRAME_CALL;
        initCall.writeUInt16LE(1, 1);
        initCall.writeUInt32LE(12, 3);
        clientWs.send(initCall, { binary: true });
      });
      clientWs.on('message', () => resolve());
    });
    assert.ok(serverSideViewerWs);
    Object.defineProperty(serverSideViewerWs, 'bufferedAmount', {
      get: () => 33 * 1024 * 1024,
      configurable: true,
    });
    const closedPromise = new Promise<number>((resolve) => {
      clientWs.once('close', (code) => resolve(code));
    });
    const nextEv = Buffer.alloc(7);
    nextEv[0] = FRAME_EVENT;
    nextEv.writeUInt16LE(5, 1);
    upClient!.send(nextEv, { binary: true });
    const closeCode = await closedPromise;
    assert.equal(closeCode, 1008);
    assert.equal(mux.viewerCount(), 0);
  } finally {
    clientWs.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('P0-6, P0-8 & P1-1: casual takeover privacy fence under autoYieldOnAgentTask, async handback/unlock race, unified REST pause, and status spaceInitialized', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-p06-p08-'));
  const baseDataDir = join(tmp, 'app-support');
  const chosenSpace = join(tmp, 'chosen-space');
  const spaceConfig = new SpaceConfigManager(baseDataDir);

  let releaseClipboardWipe: (() => void) | null = null;
  let clipboardWipeStarted = false;
  let clipboardWipes = 0;

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    spaceConfig,
    workspaceDir: spaceConfig.getState().spaceDir,
    initialControlState: 'HUMAN_TAKEOVER',
    initialControlLocked: false,
    initialControllerClientId: 'local-console',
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
        workspaceDir: spaceConfig.getState().spaceDir,
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: spaceConfig.getState().spaceDir,
        apps: [],
      }),
      launchApp: async () => ({ ok: true }),
      installApp: async () => ({ ok: true }),
      reset: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: spaceConfig.getState().spaceDir,
        apps: [],
      }),
      setGuestClipboard: async () => {
        clipboardWipeStarted = true;
        clipboardWipes += 1;
        await new Promise<void>((r) => {
          releaseClipboardWipe = r;
        });
      },
      cdpTargets: async () => [{ targetId: 'T1', type: 'page', title: 'Test', url: 'https://example.org' }],
      cdpCommand: async () => ({ ok: true, targetId: 'T1', result: {} }),
    },
  });

  try {
    // 1. P0-8: /api/status exposes spaceInitialized=false before selection and true after selection
    const statusBefore = (await (await fetch(`${hub.url}/api/status`)).json()) as {
      ok: boolean;
      spaceInitialized?: boolean;
    };
    assert.equal(statusBefore.ok, true);
    assert.equal(statusBefore.spaceInitialized, false);

    const selRes = await fetch(`${hub.url}/api/space/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spaceDir: chosenSpace }),
    });
    assert.equal(selRes.status, 200);

    const statusAfter = (await (await fetch(`${hub.url}/api/status`)).json()) as {
      ok: boolean;
      spaceInitialized?: boolean;
    };
    assert.equal(statusAfter.spaceInitialized, true);

    // 2. P0-6a: Casual human takeover (`locked: false, idleYielded: false`) MUST NOT auto-handback under autoYieldOnAgentTask!
    const casualRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'local-console', locked: false }),
    });
    assert.equal(casualRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().locked, false);
    assert.equal(Boolean(hub.arbiter.getSnapshot().idleYielded), false);

    const blockedObs = (await (
      await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'ui_observe', input: {} }),
      })
    ).json()) as { ok: boolean; error?: { code?: string } };
    assert.equal(blockedObs.ok, false);
    assert.equal(blockedObs.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');

    // Non-visual background tool still works during casual takeover
    const bgRes = (await (
      await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'app_list', input: {} }),
      })
    ).json()) as { ok: boolean };
    assert.equal(bgRes.ok, true);
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');

    // 3. P0-6b: Async handback lock race: clicking locked Take Over mid-clipboard-wipe MUST abort handback!
    clipboardWipeStarted = false;
    releaseClipboardWipe = null;
    const handbackPromise = fetch(`${hub.url}/api/control/handback`, { method: 'POST' });
    await new Promise<void>((resolveWait) => {
      const check = () => (clipboardWipeStarted ? resolveWait() : setTimeout(check, 5));
      check();
    });

    // User clicks locked Take Over while clipboard wipe is still in flight
    const relockRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'local-console', locked: true }),
    });
    assert.equal(relockRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().locked, true);

    // Let clipboard wipe finish -> handback MUST abort without stealing control back!
    releaseClipboardWipe!();
    await handbackPromise;
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().locked, true);

    // 4. P0-6c: Unlocking from locked takeover awaits clipboard wipe BEFORE clearing lock, bumps epoch, and enters idleYielded=true!
    const epochBeforeUnlock = hub.arbiter.getSnapshot().epoch;
    clipboardWipeStarted = false;
    releaseClipboardWipe = null;
    const unlockPromise = fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'local-console', locked: false }),
    });
    await new Promise<void>((resolveWait) => {
      const check = () => (clipboardWipeStarted ? resolveWait() : setTimeout(check, 5));
      check();
    });
    // Lock MUST STILL BE HELD while clipboard wipe is in progress!
    assert.equal(hub.arbiter.getSnapshot().locked, true);
    releaseClipboardWipe!();
    const unlockRes = await unlockPromise;
    assert.equal(unlockRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().locked, false);
    assert.equal(hub.arbiter.getSnapshot().idleYielded, true);
    assert.equal(hub.arbiter.getSnapshot().epoch, epochBeforeUnlock + 1);
    assert.ok(clipboardWipes >= 2);

    // 5. P0-6d: REST POST /api/control/pause resolves waiting external human_takeover waiters!
    // First reclaim AGENT_CONTROL from idleYielded via app_list
    await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'app_list', input: {} }),
    });
    assert.equal(hub.arbiter.getSnapshot().state, 'AGENT_CONTROL');

    const takeoverWaitPromise = fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'human_takeover',
        input: { reason: 'Login test', waitForHandback: true, timeoutSec: 30 },
      }),
    });
    // Wait until hub enters AWAITING_HUMAN
    const deadline = Date.now() + 2000;
    while (hub.arbiter.getSnapshot().state !== 'AWAITING_HUMAN' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(hub.arbiter.getSnapshot().state, 'AWAITING_HUMAN');

    const pauseRes = await fetch(`${hub.url}/api/control/pause`, { method: 'POST' });
    assert.equal(pauseRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().state, 'PAUSED');

    const resolvedTakeover = (await (await takeoverWaitPromise).json()) as {
      ok: boolean;
      error?: { code?: string; message?: string };
    };
    assert.equal(resolvedTakeover.ok, false);
    assert.equal(resolvedTakeover.error?.code, 'HUMAN_IN_CONTROL');
  } finally {
    releaseClipboardWipe?.();
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-1: Hub canForwardResize blocks mcp-console side-pane resizes during AGENT_CONTROL & Idle while allowing desktop console', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-p11-resize-'));
  const resizeCalls: Array<{ width: number; height: number }> = [];
  const fakeHostBrowser = {
    isAvailable: () => true,
    isRunning: () => true,
    getStatus: () => ({
      running: true,
      available: true,
      executablePath: '/mock/chrome',
      tabs: [],
      activeTargetId: null,
      viewport: { width: 1280, height: 800, dpr: 2 },
    }),
    ensureStarted: async () => undefined,
    stop: async () => undefined,
    setDownloadsDir: async () => undefined,
    listTabs: async () => ({ ok: true, tabs: [], activeTargetId: null }),
    newTab: async () => ({ ok: true, tabs: [], activeTargetId: null }),
    activateTab: async () => ({ ok: true, tabs: [], activeTargetId: null }),
    closeTab: async () => ({ ok: true, tabs: [], activeTargetId: null }),
    navigate: async () => ({ ok: true, url: 'about:blank' }),
    history: async () => ({ ok: true }),
    resizeViewport: async (width: number, height: number, dpr = 2) => {
      resizeCalls.push({ width, height });
      return { width, height, dpr };
    },
    closeAll: async () => ({ ok: true, tabs: [], activeTargetId: null }),
    captureScreenshot: async () => ({ ok: true, dataBase64: '', mimeType: 'image/png', width: 1280, height: 800 }),
    subscribeFrames: () => () => {},
    subscribeState: () => () => {},
    dispatchInput: async () => ({ ok: true }),
    cdpTargets: async () => [],
    cdpCommand: async () => ({ ok: true, result: {} }),
    cdpBatch: async () => ({ ok: true, results: [] }),
  };

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: tmp,
    initialControlState: 'AGENT_CONTROL',
    hostBrowser: fakeHostBrowser as never,
  });

  const openWs = (clientId: string) =>
    new Promise<WebSocket>((resolveWs, rejectWs) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/host-browser?clientId=${clientId}`, {
        headers: { Origin: hub.url },
      });
      ws.once('open', () => resolveWs(ws));
      ws.once('error', rejectWs);
    });

  let mcpWs: WebSocket | null = null;
  let desktopWs: WebSocket | null = null;
  try {
    mcpWs = await openWs('mcp-console');
    desktopWs = await openWs('local-console');

    // During AGENT_CONTROL, mcp-console resize (332x640) MUST be rejected
    mcpWs.send(JSON.stringify({ type: 'resize', width: 332, height: 640, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(resizeCalls.length, 0);

    // Desktop local-console resize (1440x900) succeeds
    desktopWs.send(JSON.stringify({ type: 'resize', width: 1440, height: 900, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(resizeCalls, [{ width: 1440, height: 900 }]);

    // During Idle (idleYielded: true), mcp-console resize MUST STILL be rejected
    hub.arbiter.takeover('local-console', { locked: false, idleYield: true });
    mcpWs.send(JSON.stringify({ type: 'resize', width: 332, height: 640, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(resizeCalls, [{ width: 1440, height: 900 }]);
  } finally {
    mcpWs?.close();
    desktopWs?.close();
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
