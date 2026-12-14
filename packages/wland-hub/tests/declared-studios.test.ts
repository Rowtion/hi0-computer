import assert from 'node:assert/strict';
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';
import {
  computeStudioId,
  DeclaredStudiosStore,
  extractStudioIdFromPath,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
} from '../src/index.js';
import { HI0_MCP_PRESENT_RPC_TOOL_NAME } from '../src/mcp-present.js';
import { createHubServer } from '../src/server.js';

test('DeclaredStudiosStore deduplicates by scriptPath+entryPath, tracks presentationIds, blocks symlinks, and hides deleted scripts', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-studios-store-'));
  const studioDir = join(root, '.hi0-studios', 'leica');
  const outDir = join(root, 'out');
  mkdirSync(studioDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const scriptFile = join(studioDir, 'server.py');
  writeFileSync(scriptFile, 'print("ok")\n', 'utf8');
  writeFileSync(join(outDir, 'cover.png'), 'png', 'utf8');
  writeFileSync(join(outDir, 'leica.blend'), 'blend', 'utf8');

  try {
    const store = new DeclaredStudiosStore({ getSpaceDir: () => root });
    const rec1 = store.upsertStudio(
      {
        presentationId: 'pres_first',
        title: 'Leica Studio v1',
        port: 8798,
        entryPath: '/en',
        healthPath: '/health',
        scriptPath: '/workspace/.hi0-studios/leica/server.py',
        imagePath: '/workspace/out/cover.png',
        files: [{ path: '/workspace/out/leica.blend', title: 'Leica Scene' }],
      },
      {
        owner: { userId: 'agent-1', displayName: 'Claude', color: '#1868c4' },
        now: 1_000,
        wsRoot: root,
      },
    );
    assert.ok(rec1);
    const expectedId = computeStudioId({
      port: 8798,
      entryPath: '/en',
      scriptPath: '/workspace/.hi0-studios/leica/server.py',
    });
    assert.equal(rec1.studioId, expectedId);
    assert.equal(extractStudioIdFromPath(rec1.path), expectedId);
    assert.equal(extractStudioIdFromPath(rec1.relPath), expectedId);

    // Re-presenting same script+entry updates title & updatedAtMs while keeping createdAtMs and both presentationIds
    const rec2 = store.upsertStudio(
      {
        presentationId: 'pres_second',
        title: 'Leica M3 Studio',
        port: 8799,
        entryPath: '/en',
        healthPath: '/health',
        scriptPath: '/workspace/.hi0-studios/leica/server.py',
      },
      { now: 2_500, wsRoot: root },
    );
    assert.ok(rec2);
    assert.equal(rec2.studioId, expectedId);
    assert.equal(rec2.createdAtMs, 1_000);
    assert.equal(rec2.updatedAtMs, 2_500);
    assert.equal(rec2.port, 8799);
    assert.deepEqual(rec2.presentationIds, ['pres_first', 'pres_second']);

    // Reload from disk in a fresh store instance
    const reloaded = new DeclaredStudiosStore({ getSpaceDir: () => root });
    assert.equal(reloaded.findByPresentationId('pres_first')?.studioId, expectedId);
    assert.equal(reloaded.findByPresentationId('pres_second')?.title, 'Leica M3 Studio');

    const listed = reloaded.list(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.kind, 'studio');
    assert.equal(listed[0]?.previewPath, 'out/cover.png');
    assert.equal(listed[0]?.revealPath, 'out/leica.blend');

    // Deleting the underlying script hides the dead entry from Outputs Board
    rmSync(scriptFile, { force: true });
    assert.equal(reloaded.list(root).length, 0);

    // Restore script and verify remove() clears registry without deleting disk script
    writeFileSync(scriptFile, 'print("restored")\n', 'utf8');
    assert.equal(reloaded.list(root).length, 1);
    assert.equal(reloaded.remove(`/workspace/__studio__/${expectedId}`), true);
    assert.equal(existsSync(scriptFile), true);
    assert.equal(reloaded.list(root).length, 0);

    // Planted symlink at studios.json is refused
    const outside = join(tmpdir(), `hi0-studios-victim-${Date.now()}.json`);
    writeFileSync(outside, '{"untouched":true}', 'utf8');
    try {
      rmSync(join(root, '.hi0', 'studios.json'), { force: true });
      symlinkSync(outside, join(root, '.hi0', 'studios.json'));
      const symStore = new DeclaredStudiosStore({ getSpaceDir: () => root });
      symStore.upsertStudio({
        presentationId: 'pres_sym',
        title: 'Blocked',
        port: 8800,
        entryPath: '/',
        healthPath: '/health',
      });
      assert.equal(existsSync(outside), true);
    } finally {
      rmSync(outside, { force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('End-to-end Hub: hi0_present enters Outputs Board, survives Hub restart via hydrate & Quick Look wake, and serves container-local Studio Kit', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-hub-studio-board-'));
  const studioDir = join(wsDir, '.hi0-studios', 'synth');
  const outDir = join(wsDir, 'out');
  mkdirSync(studioDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'cover.png'), 'fakepng', 'utf8');
  writeFileSync(join(outDir, 'track.wav'), 'fakewav', 'utf8');

  let backendOnline = true;
  const backend = http.createServer((req, res) => {
    if (!backendOnline) {
      req.socket.destroy();
      return;
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head></head><body><h1>Synth Studio</h1></body></html>');
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = (backend.address() as net.AddressInfo).port;
  const scriptHostPath = join(studioDir, 'server.py');
  writeFileSync(scriptHostPath, '# synth studio\n', 'utf8');

  const makeProxy = () =>
    new DevPortProxyManager({
      getLauncherPort: () => null,
      getHubPort: () => 0,
      openTunnel: async (guestPort: number) =>
        new Promise((resolveTunnel, rejectTunnel) => {
          if (!backendOnline) {
            rejectTunnel(new Error('ECONNREFUSED'));
            return;
          }
          const socket = net.createConnection({ host: '127.0.0.1', port: guestPort });
          socket.once('connect', () => resolveTunnel({ socket, initialData: Buffer.alloc(0) }));
          socket.once('error', rejectTunnel);
        }),
    });

  let wakeCalls = 0;
  const makeVmMock = () => ({
    status: async () => ({
      backend: 'apple-container' as const,
      state: 'running' as const,
      containerName: 'test',
      waylandSocketReady: true,
      launcherReady: true,
    }),
    execShell: async (cmd: string) => {
      if (cmd.includes('hi0-studio-wake-')) {
        wakeCalls += 1;
        backendOnline = true;
        return { exitCode: 0, stdout: '{"ok":true}\n', stderr: '', timedOut: false };
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  });

  const proxy1 = makeProxy();
  const hub1 = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: wsDir,
    devPortProxy: proxy1,
    vm: makeVmMock() as never,
    initialControlState: 'AGENT_CONTROL',
    enableStudioApps: true,
  });

  let presId = '';
  let studioPath = '';

  try {
    await fetch(`${hub1.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'studio-agent', displayName: 'Studio Agent' }),
    });
    const initRes = await fetch(`${hub1.url}/mcp?user=studio-agent`, {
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

    const presRes = await fetch(`${hub1.url}/mcp?user=studio-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'hi0_present',
          arguments: {
            title: 'Synthwave Studio',
            app: {
              port: backendPort,
              path: '/en',
              scriptPath: '/workspace/.hi0-studios/synth/server.py',
            },
            imagePath: '/workspace/out/cover.png',
            files: [
              { path: '/workspace/out/track.wav', title: 'Synthwave Master WAV' },
              { path: '/workspace/.hi0-studios/synth/server.py', title: 'Internal Script' },
            ],
          },
        },
      }),
    });
    const presBody = (await presRes.json()) as {
      result: { structuredContent: { id: string; openUrl?: string } };
    };
    presId = presBody.result.structuredContent.id;
    assert.ok(presId.startsWith('pres_'));
    assert.equal(
      presBody.result.structuredContent.openUrl,
      `http://synth.hi0.localhost:${new URL(hub1.url).port}/en`,
      'hi0_present must assign readable *.hi0.localhost openUrl instead of raw token URL',
    );

    // Verify container-local Studio Kit assets & sitecustomize.py were synced into workspace/.hi0/studio-kit/
    const kitDir = join(wsDir, '.hi0', 'studio-kit');
    assert.equal(existsSync(join(kitDir, 'studio.css')), true);
    assert.equal(existsSync(join(kitDir, 'studio.js')), true);
    assert.equal(existsSync(join(kitDir, 'sitecustomize.py')), true);

    // Verify Outputs Board lists BOTH the Studio App AND the deliverable WAV (excluding internal .hi0-studios script)
    const actRes = await fetch(`${hub1.url}/api/activity`);
    const actBody = (await actRes.json()) as {
      recentOutputs: Array<{ path: string; kind?: string; title?: string; previewPath?: string; revealPath?: string }>;
    };
    const studioItem = actBody.recentOutputs.find((o) => o.kind === 'studio');
    const wavItem = actBody.recentOutputs.find((o) => o.path === '/workspace/out/track.wav');
    const internalItem = actBody.recentOutputs.find((o) => o.path.includes('.hi0-studios/'));
    assert.ok(studioItem, 'Studio App should appear in recentOutputs');
    assert.equal(studioItem.title, 'Synthwave Studio');
    assert.equal(studioItem.previewPath, 'out/cover.png');
    assert.equal(studioItem.revealPath, 'out/track.wav');
    assert.ok(wavItem, 'Attached deliverable WAV should enter Outputs Board');
    assert.equal(internalItem, undefined, 'Internal studio script must not clutter Outputs Board');
    studioPath = studioItem.path;
  } finally {
    await hub1.close();
    await proxy1.close();
  }

  // Simulate Hi0.app restart + sleeping container Studio backend!
  backendOnline = false;
  const proxy2 = makeProxy();
  const hub2 = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: wsDir,
    devPortProxy: proxy2,
    vm: makeVmMock() as never,
    initialControlState: 'AGENT_CONTROL',
    enableStudioApps: true,
  });

  try {
    // 1. Chat card re-hydrates historical presentationId after Hub restart with zero INVALID_PRESENT_TOKEN!
    await fetch(`${hub2.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'studio-agent', displayName: 'Studio Agent' }),
    });
    const init2 = await fetch(`${hub2.url}/mcp?user=studio-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
    const sid2 = init2.headers.get('mcp-session-id')!;

    const hydrateRes = await fetch(`${hub2.url}/mcp?user=studio-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid2 },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: HI0_MCP_PRESENT_RPC_TOOL_NAME,
          arguments: { kind: 'hydrate', payload: { presentationId: presId } },
        },
      }),
    });
    const hydrateBody = (await hydrateRes.json()) as {
      result: {
        isError: boolean;
        content: Array<{ text?: string }>;
        structuredContent: { ok: boolean; data?: { token?: string; frameUrl?: string; canWake?: boolean } };
        _meta?: { 'hi0/present'?: { token: string; frameUrl: string; canWake?: boolean } };
      };
    };
    assert.equal(hydrateBody.result.isError, false);
    assert.equal(hydrateBody.result.structuredContent.ok, true);
    assert.equal(hydrateBody.result.structuredContent.data?.canWake, true);
    // P0-5: token & tokenized frameUrl MUST stay exclusively in UI `_meta['hi0/present']`, NEVER model-visible content/structuredContent
    assert.equal(hydrateBody.result.structuredContent.data?.token, undefined);
    assert.equal(hydrateBody.result.structuredContent.data?.frameUrl, undefined);
    const rehydratedMeta = hydrateBody.result._meta?.['hi0/present'];
    assert.ok(rehydratedMeta?.token && rehydratedMeta.token.length >= 32);
    assert.ok(rehydratedMeta?.frameUrl.includes(`/api/mcp-app-proxy/frame/${rehydratedMeta.token}`));
    assert.equal(JSON.stringify(hydrateBody.result.content).includes(rehydratedMeta.token), false);

    // P0-5: Different user MUST be blocked from hydrating another user's persisted Studio presentation
    await fetch(`${hub2.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'other-agent', displayName: 'Other Agent' }),
    });
    const otherInit = await fetch(`${hub2.url}/mcp?user=other-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
        },
      }),
    });
    const otherSid = otherInit.headers.get('mcp-session-id')!;
    const crossUserHydrateRes = await fetch(`${hub2.url}/mcp?user=other-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': otherSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: HI0_MCP_PRESENT_RPC_TOOL_NAME,
          arguments: { kind: 'hydrate', payload: { presentationId: presId } },
        },
      }),
    });
    const crossUserHydrateBody = (await crossUserHydrateRes.json()) as {
      result: { isError: boolean; structuredContent: { status?: number }; _meta?: Record<string, unknown> };
    };
    assert.equal(crossUserHydrateBody.result.isError, true);
    assert.equal(crossUserHydrateBody.result.structuredContent.status, 403);
    assert.equal(crossUserHydrateBody.result._meta?.['hi0/present'], undefined);

    // 2. Direct Portless browser visit (`Host: synth.hi0.localhost:<port>`) after restart auto-wakes sleeping Studio and serves Studio Kit!
    assert.equal(backendOnline, false);
    const hub2Port = Number(new URL(hub2.url).port);
    const getWithPortlessHost = (reqPath: string): Promise<{ status: number; text: string }> =>
      new Promise((resolveReq, rejectReq) => {
        const r = http.get(
          {
            host: '127.0.0.1',
            port: hub2Port,
            path: reqPath,
            agent: false,
            headers: { Host: `synth.hi0.localhost:${hub2Port}`, Connection: 'close' },
          },
          (resp) => {
            const chunks: Buffer[] = [];
            resp.on('data', (c: Buffer) => chunks.push(c));
            resp.on('end', () =>
              resolveReq({
                status: resp.statusCode ?? 0,
                text: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        r.on('error', rejectReq);
      });

    const portlessCss = await getWithPortlessHost('/__hi0/studio.css');
    assert.equal(portlessCss.status, 200);
    const portlessHtml = await getWithPortlessHost('/en');
    assert.equal(portlessHtml.status, 200);
    assert.equal(backendOnline, true, 'Portless Studio URL must auto-wake sleeping Studio backend');
    assert.ok(portlessHtml.text.includes('window.hi0'), 'Portless Studio HTML must inject window.hi0 bridge');

    // 3. Standalone Hi0.app Quick Look POST /api/space/studios/open auto-wakes sleeping backend and serves injected HTML!
    backendOnline = false;
    const openRes = await fetch(`${hub2.url}/api/space/studios/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: studioPath }),
    });
    assert.equal(openRes.status, 200);
    const openBody = (await openRes.json()) as {
      ok: boolean;
      woke: boolean;
      frameUrl: string;
      revealPath?: string;
    };
    assert.equal(openBody.ok, true);
    assert.equal(openBody.woke, true);
    assert.equal(wakeCalls, 2);
    assert.equal(openBody.revealPath, 'out/track.wav');

    assert.ok(
      openBody.frameUrl.startsWith('/api/mcp-app-proxy/frame/'),
      'P1-14c: Quick Look frameUrl must be a relative same-Hub path so CSP works on 127.0.0.1, localhost, and hi0.localhost',
    );
    const frameHtml = await (await fetch(new URL(openBody.frameUrl, hub2.url).toString())).text();
    assert.match(frameHtml, /window\.hi0=hi0/);
    assert.match(frameHtml, /Synth Studio/);

    // 3. Verify sitecustomize.py serves /__hi0/studio.css & /__hi0/studio.js on a direct Python BaseHTTPRequestHandler
    const pyServer = spawn(
      'python3',
      [
        '-u',
        '-c',
        [
          'import http.server',
          'class H(http.server.BaseHTTPRequestHandler):',
          '    def do_GET(self):',
          '        self.send_response(404); self.end_headers()',
          '    def log_message(self, *a): pass',
          's = http.server.HTTPServer(("127.0.0.1", 0), H)',
          'print(s.server_address[1], flush=True)',
          's.handle_request()',
          's.handle_request()',
        ].join('\n'),
      ],
      {
        env: { ...process.env, PYTHONPATH: join(wsDir, '.hi0', 'studio-kit') },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const directPort = await new Promise<number>((resolvePort, rejectPort) => {
      pyServer.stdout.once('data', (chunk: Buffer) => {
        resolvePort(Number(chunk.toString('utf8').trim()));
      });
      pyServer.once('error', rejectPort);
    });
    const cssDirect = await fetch(`http://127.0.0.1:${directPort}/__hi0/studio.css`);
    assert.equal(cssDirect.status, 200);
    assert.match(cssDirect.headers.get('content-type') ?? '', /text\/css/);
    const jsDirect = await fetch(`http://127.0.0.1:${directPort}/__hi0/studio.js`);
    assert.equal(jsDirect.status, 200);
    assert.match(jsDirect.headers.get('content-type') ?? '', /javascript/);
    pyServer.kill('SIGTERM');

    // 4. DELETE /api/outputs removes Studio card from Outputs Board
    const delOut = await fetch(
      `${hub2.url}/api/outputs?path=${encodeURIComponent(studioPath)}`,
      { method: 'DELETE' },
    );
    assert.equal(delOut.status, 200);
    const delBody = (await delOut.json()) as {
      ok: boolean;
      removed: boolean;
      recentOutputs: Array<{ kind?: string }>;
    };
    assert.equal(delBody.removed, true);
    assert.equal(delBody.recentOutputs.some((o) => o.kind === 'studio'), false);
  } finally {
    await hub2.close();
    await proxy2.close();
    backend.closeAllConnections?.();
    await new Promise<void>((r) => backend.close(() => r()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('P1-12: DeclaredStudiosStore persists and reloads custom slug across restarts', () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-studio-slug-'));
  try {
    const store1 = new DeclaredStudiosStore({ getSpaceDir: () => wsDir });
    const rec = store1.upsertStudio({
      presentationId: 'pres_slug_1',
      slug: 'my-custom-alias',
      title: 'Completely Different Title',
      port: 8765,
      entryPath: '/',
      healthPath: '/health',
    });
    assert.equal(rec?.slug, 'my-custom-alias');

    const store2 = new DeclaredStudiosStore({ getSpaceDir: () => wsDir });
    const reloaded = store2.findBySlug('my-custom-alias');
    assert.ok(reloaded, 'Custom slug must survive studios.json reload');
    assert.equal(reloaded.slug, 'my-custom-alias');
    assert.equal(reloaded.port, 8765);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});
