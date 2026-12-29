import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { ArtifactBackendSupervisor } from '../src/artifacts/artifact-backend-supervisor.js';
import { ArtifactStore, ArtifactStoreError } from '../src/artifacts/artifact-store.js';
import { buildZipArchive, renderUrlQrSvg } from '../src/artifacts/index.js';
import { createHubServer } from '../src/server.js';

test('Unified Artifact Platform e2e: isolated preview runtime, PageToken auth, DB/Assets/Export/LAN Share, and external+builtin MCP tools (VM offline)', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-e2e-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });
  const sessionHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

  try {
    // Register collaborator & readonly external agents
    const regCollab = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sessionHeaders },
      body: JSON.stringify({ id: 'claude-code-test', name: 'Claude Code Test' }),
    });
    const collabToken = ((await regCollab.json()) as { token: string }).token;

    const regReadonly = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sessionHeaders },
      body: JSON.stringify({ id: 'readonly-bot', name: 'Readonly Bot', readonly: true }),
    });
    const readonlyToken = ((await regReadonly.json()) as { token: string }).token;

    const callExternalMcp = async (
      token: string,
      tool: string,
      args: Record<string, unknown>,
    ) => {
      const res = await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ tool, input: args }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    // 1. Readonly agent is blocked from hi0_artifact_publish by RBAC
    const readonlyPub = await callExternalMcp(readonlyToken, 'hi0_artifact_publish', {
      title: 'Should Fail',
      html: '<html><body>No</body></html>',
    });
    assert.equal(readonlyPub.body.ok, false);

    // 2. External collaborator publishes a React TSX artifact directly without Linux VM running
    const pubRes = await callExternalMcp(collabToken, 'hi0_artifact_publish', {
      title: 'Sales Dashboard',
      tsx: `import React from 'react';
export default function App() {
  return <main><h1>Quarterly Revenue</h1><p>Offline React TSX works!</p></main>;
}`,
      capabilities: { db: {}, assets: {}, downloads: true, comments: {} },
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.body.ok, true);
    const pubData = pubRes.body.data as { id: string; version: number; url: string };
    assert.ok(pubData.id);
    assert.equal(pubData.version, 1);
    assert.match(pubData.url, /^http:\/\/[a-z2-7]{26}\.a\.localhost:\d+\/a\/[a-z2-7]{26}\/$/);
    // Must be on its own dedicated per-artifact origin, NEVER the Hub origin!
    assert.notEqual(new URL(pubData.url).origin, new URL(hub.url).origin);

    const previewOrigin = new URL(pubData.url).origin;

    // 2b. Dedicated per-artifact subdomain enforces cross-artifact isolation & WebGPU/WASM CSP
    const otherArtId = pubData.id.startsWith('a') ? `b${pubData.id.slice(1)}` : `a${pubData.id.slice(1)}`;
    const crossMismatchStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const parsed = new URL(pubData.url);
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: parsed.port,
          path: `/a/${pubData.id}/`,
          method: 'GET',
          headers: { Host: `${otherArtId}.a.localhost:${parsed.port}` },
        },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        },
      );
      req.on('error', rejectStatus);
      req.end();
    });
    assert.equal(crossMismatchStatus, 403, 'Subdomain host mismatch must be rejected with 403');

    // 3. Offline libraries served directly from isolated preview origin
    const reactLibRes = await fetch(`${previewOrigin}/__hi0_libs/react.js`);
    assert.equal(reactLibRes.status, 200);
    assert.match(reactLibRes.headers.get('content-type') ?? '', /javascript/);
    assert.equal(reactLibRes.headers.get('access-control-allow-origin'), '*');
    const compatThreeRes = await fetch(`${previewOrigin}/a/_libs/esm-three.mjs`);
    assert.equal(compatThreeRes.status, 200);

    // 4. Cross-origin CORS fetch MUST NOT receive PageToken; real document navigation DOES inject frozen dual-alias runtime & WebGPU/WASM CSP
    const corsPageRes = await fetch(pubData.url);
    assert.equal(corsPageRes.status, 200);
    const corsHtml = await corsPageRes.text();
    assert.equal(corsHtml.includes('data-hi0-runtime'), false);

    const { pageHtml, pageHeaders } = await new Promise<{
      pageHtml: string;
      pageHeaders: Record<string, string | string[] | undefined>;
    }>((resolveHtml, rejectHtml) => {
      const parsed = new URL(pubData.url);
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: parsed.port,
          path: parsed.pathname + parsed.search,
          method: 'GET',
          headers: {
            Host: parsed.host,
            'Sec-Fetch-Mode': 'navigate',
          },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () =>
            resolveHtml({
              pageHtml: Buffer.concat(chunks).toString('utf8'),
              pageHeaders: res.headers,
            }),
          );
        },
      );
      req.on('error', rejectHtml);
      req.end();
    });
    assert.match(String(pageHeaders['content-security-policy'] ?? ''), /'wasm-unsafe-eval'/);
    assert.match(String(pageHeaders['content-security-policy'] ?? ''), /worker-src/);
    assert.match(String(pageHeaders['permissions-policy'] ?? ''), /fullscreen=/);
    assert.match(pageHtml, /Object\.freeze\(apiRoot\)/);
    assert.match(pageHtml, /window\.hi0/);
    assert.match(pageHtml, /window\.claude/);
    const tokenMatch = /"token":"([0-9a-f.]+)"/.exec(pageHtml);
    assert.ok(tokenMatch && tokenMatch[1], 'Expected injected PageToken in artifact HTML');
    const pageToken = tokenMatch[1];

    // 5. Runtime DB API enforces PageToken (403 without token, 200 with valid PageToken)
    const noTokDb = await fetch(`${previewOrigin}/a/${pubData.id}/_api/db`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'set', path: 'metrics/q1', data: { rev: 100 } }),
    });
    assert.equal(noTokDb.status, 403);

    const withTokDb = await fetch(`${previewOrigin}/a/${pubData.id}/_api/db`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: pageToken, op: 'set', path: 'metrics/q1', data: { rev: 420 } }),
    });
    assert.equal(withTokDb.status, 200);

    // 6. Built-in Managed Agent shares the exact same store via hi0_artifact_data & hi0_artifact_check
    const dataRead = await hub.runMcpTool(
      'hi0_artifact_data',
      { id: pubData.id, op: 'get', path: 'metrics/q1' },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(dataRead.ok, true);
    assert.equal(
      ((dataRead.data as { doc?: { data?: { rev?: number } } }).doc?.data?.rev),
      420,
    );

    const checkRes = await hub.runMcpTool(
      'hi0_artifact_check',
      { id: pubData.id, mode: 'verify' },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(checkRes.ok, true);

    // 7. On-demand capability guide via hi0_artifact_read
    const guideRes = await callExternalMcp(collabToken, 'hi0_artifact_read', {
      guide: ['db', 'backend', 'libs'],
    });
    assert.equal(guideRes.body.ok, true);
    const guideText = ((guideRes.body.data as { guide?: string }).guide ?? '');
    assert.match(guideText, /window\.hi0\.use/);
    assert.match(guideText, /\/__hi0_libs\//);

    // 8. Trusted Hub Console API: list, export standalone HTML, export ZIP
    const listRes = await fetch(`${hub.url}/api/artifacts`, { headers: sessionHeaders });
    const listBody = (await listRes.json()) as {
      ok: boolean;
      artifacts: Array<{ id: string; dbDocs: number }>;
    };
    assert.equal(listBody.ok, true);
    assert.equal(listBody.artifacts.find((a) => a.id === pubData.id)?.dbDocs, 1);

    const expHtmlRes = await fetch(`${hub.url}/api/artifacts/${pubData.id}/export?format=html`, {
      headers: sessionHeaders,
    });
    assert.equal(expHtmlRes.status, 200);
    const expHtml = await expHtmlRes.text();
    assert.match(expHtml, /<!doctype html>/i);
    assert.match(expHtml, /420/); // Frozen offline DB snapshot embedded!

    const expZipRes = await fetch(`${hub.url}/api/artifacts/${pubData.id}/export?format=zip`, {
      headers: sessionHeaders,
    });
    assert.equal(expZipRes.status, 200);
    const zipBuf = Buffer.from(await expZipRes.arrayBuffer());
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, 'Expected ZIP local file header signature');

    // 9. P2 Zero-cloud LAN Share toggle + QR SVG + isolated guest comment
    const lanOnRes = await fetch(`${hub.url}/api/artifacts/${pubData.id}/lan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sessionHeaders },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(lanOnRes.status, 200);
    const lanOnBody = (await lanOnRes.json()) as {
      ok: boolean;
      lan: { shared: boolean; port?: number; token?: string; primaryUrl?: string; qrSvg?: string };
    };
    assert.equal(lanOnBody.ok, true);
    if (lanOnBody.lan.shared && lanOnBody.lan.port && lanOnBody.lan.token) {
      assert.match(lanOnBody.lan.qrSvg ?? '', /^<svg[\s\S]*<\/svg>$/);

      // Guest fetches LAN viewer shell & sandboxed page via loopback on LAN server port
      const lanBase = `http://127.0.0.1:${lanOnBody.lan.port}`;
      const lanBadTok = await fetch(`${lanBase}/badtoken/`);
      assert.equal(lanBadTok.status, 404);

      const lanShell = await fetch(`${lanBase}/${lanOnBody.lan.token}/`);
      assert.equal(lanShell.status, 200);
      const shellHtml = await lanShell.text();
      const pageSrcMatch = /src="(\/p\/[a-f0-9]+\/)"/.exec(shellHtml);
      assert.ok(pageSrcMatch && pageSrcMatch[1], 'Expected sandboxed /p/<pageKey>/ iframe in LAN viewer shell');

      const lanPage = await fetch(`${lanBase}${pageSrcMatch[1]}`);
      assert.equal(lanPage.status, 200);
      const lanHtml = await lanPage.text();
      assert.match(lanHtml, /"readOnly":true/);

      // Guest leaves an isolated visitor comment
      const guestCommentRes = await fetch(`${lanBase}/${lanOnBody.lan.token}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authorName: 'Phone Guest', text: 'Looks great on mobile!' }),
      });
      assert.equal(guestCommentRes.status, 200);

      // Agent reading comments via MCP MUST NOT receive the untrusted guest note
      const agentRead = await callExternalMcp(collabToken, 'hi0_artifact_read', {
        id: pubData.id,
        includeComments: true,
      });
      const agentComments = (agentRead.body.data as { comments?: unknown[] }).comments ?? [];
      assert.equal(agentComments.length, 0);

      // Stop LAN share cleanly
      const lanOffRes = await fetch(`${hub.url}/api/artifacts/${pubData.id}/lan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sessionHeaders },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(lanOffRes.status, 200);
    }
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('P2 Headless Scale-to-Zero VM backend supervisor starts, proxies HTTP via guest tunnel, and stops cleanly', async () => {
  // Start a local echo HTTP server simulating the in-VM Python/Node backend
  const mockBackend = createHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url, method: req.method }));
  });
  await new Promise<void>((r) => mockBackend.listen(0, '127.0.0.1', () => r()));
  const backendAddr = mockBackend.address() as net.AddressInfo;

  const commands: string[] = [];
  const supervisor = new ArtifactBackendSupervisor({
    isContainerOnline: () => true,
    execInContainer: async (cmd) => {
      commands.push(cmd);
      return { exitCode: 0, stdout: '12345\n', stderr: '' };
    },
    openGuestTunnel: async () => {
      const sock = net.createConnection({ host: '127.0.0.1', port: backendAddr.port });
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', () => resolve());
        sock.once('error', reject);
      });
      return { socket: sock, initialData: Buffer.alloc(0) };
    },
  });

  // Spin up a tiny wrapper server that delegates to supervisor.proxyRequest
  const proxyServer = createHttpServer((req, res) => {
    void supervisor.proxyRequest(
      req,
      res,
      'demo-art',
      1,
      { entry: 'server.py', runtime: 'python', idleSleepSec: 120 },
      req.url ?? '/',
    );
  });
  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/process?x=1`, {
      method: 'POST',
      body: JSON.stringify({ hello: 'world' }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; path: string; method: string };
    assert.equal(json.ok, true);
    assert.equal(json.path, '/process?x=1');
    assert.equal(json.method, 'POST');
    assert.equal(supervisor.getStatus('demo-art').running, true);
    assert.ok(commands.some((c) => c.includes('setsid') && c.includes('server.py')));

    await supervisor.stopArtifact('demo-art');
    assert.equal(supervisor.getStatus('demo-art').running, false);
    assert.ok(commands.some((c) => c.includes('kill -TERM')));
  } finally {
    await supervisor.stopAll();
    proxyServer.close();
    mockBackend.close();
  }
});

test('Pure-Node ZIP builder and QR SVG encoder produce valid output with zero external deps', () => {
  const zip = buildZipArchive([
    { name: 'hello.txt', data: Buffer.from('Hello Hi0 Artifacts!', 'utf8') },
    { name: 'nested/data.json', data: Buffer.from('{"ok":true}', 'utf8') },
  ]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  // Local header: 30 bytes + filename len (9) -> compressed payload
  const method = zip.readUInt16LE(8);
  const compSize = zip.readUInt32LE(18);
  const nameLen = zip.readUInt16LE(26);
  const payload = zip.subarray(30 + nameLen, 30 + nameLen + compSize);
  const text = (method === 8 ? inflateRawSync(payload) : payload).toString('utf8');
  assert.equal(text, 'Hello Hi0 Artifacts!');

  const svg = renderUrlQrSvg('http://192.168.1.42:54321/s/abcdef1234567890/');
  assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"[^>]*>[\s\S]*<path d="M/);
  assert.match(svg, /<\/svg>$/);
});

test('Page self-publish rejects external fromPath/artifact specs and invalid files payloads while allowing inline strings', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-selfpub-'));
  writeFileSync(join(wsDir, 'canary-workspace.txt'), 'TOP-SECRET-WORKSPACE-CANARY', 'utf8');

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });
  const sessionHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

  try {
    const regCollab = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sessionHeaders },
      body: JSON.stringify({ id: 'selfpub-tester', name: 'SelfPub Tester' }),
    });
    const collabToken = ((await regCollab.json()) as { token: string }).token;

    const callExternalMcp = async (tool: string, args: Record<string, unknown>) => {
      const res = await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${collabToken}`,
        },
        body: JSON.stringify({ tool, input: args }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    // Publish artifact A with self-publish capability + backend entry guard
    const pubA = await callExternalMcp('hi0_artifact_publish', {
      title: 'Self-Publish Page',
      html: '<html><body><h1>Artifact A</h1></body></html>',
      files: { 'server.py': 'print("backend")' },
      capabilities: { artifact: {}, backend: { entry: 'server.py' } },
    });
    assert.equal(pubA.status, 200);
    assert.equal(pubA.body.ok, true);
    const dataA = pubA.body.data as { id: string; url: string };

    // Publish target artifact B with a private file
    const pubB = await callExternalMcp('hi0_artifact_publish', {
      title: 'Private Artifact B',
      html: '<html><body><h1>Artifact B</h1></body></html>',
      files: { 'private-note.txt': 'TOP-SECRET-ARTIFACT-CANARY' },
    });
    assert.equal(pubB.status, 200);
    assert.equal(pubB.body.ok, true);
    const dataB = pubB.body.data as { id: string };

    const parsedA = new URL(dataA.url);
    const requestPreview = (
      method: string,
      path: string,
      opts?: { headers?: Record<string, string>; body?: string },
    ) =>
      new Promise<{ status: number; text: string }>((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: parsedA.port,
            path,
            method,
            headers: {
              Host: parsedA.host,
              ...(opts?.headers ?? {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () =>
              resolveReq({
                status: res.statusCode ?? 0,
                text: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', rejectReq);
        if (opts?.body !== undefined) {
          req.write(opts.body);
        }
        req.end();
      });

    // Extract injected PageToken via document navigation
    const navRes = await requestPreview('GET', parsedA.pathname + parsedA.search, {
      headers: { 'Sec-Fetch-Mode': 'navigate' },
    });
    assert.equal(navRes.status, 200);
    const tokenMatch = /"token":"([0-9a-f.]+)"/.exec(navRes.text);
    assert.ok(tokenMatch && tokenMatch[1], 'Expected injected PageToken in artifact HTML');
    const pageToken = tokenMatch[1];

    const postSelfPublish = (rawBody: string) =>
      requestPreview('POST', `/a/${dataA.id}/_api/publish`, {
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });

    // 1. Combined fromPath + cross-artifact spec attack must be rejected with HTTP 400
    const attackRes = await postSelfPublish(
      JSON.stringify({
        t: pageToken,
        files: {
          'ws-copy.txt': { fromPath: '/workspace/canary-workspace.txt' },
          'other-copy.txt': { artifact: dataB.id, path: 'private-note.txt' },
        },
      }),
    );
    assert.equal(attackRes.status, 400);
    assert.equal((JSON.parse(attackRes.text) as { code?: string }).code, 'invalid_content');

    // Neither file should have been created
    assert.equal((await requestPreview('GET', `/a/${dataA.id}/ws-copy.txt`)).status, 404);
    assert.equal((await requestPreview('GET', `/a/${dataA.id}/other-copy.txt`)).status, 404);

    // 2. Individual fromPath, artifact, nested object, array, and prototype-polluting keys must return 400
    const badPayloads = [
      JSON.stringify({ t: pageToken, files: { 'ws.txt': { fromPath: '/workspace/canary-workspace.txt' } } }),
      JSON.stringify({ t: pageToken, files: { 'other.txt': { artifact: dataB.id, path: 'private-note.txt' } } }),
      JSON.stringify({ t: pageToken, files: { 'nested.txt': { text: 'nested object' } } }),
      JSON.stringify({ t: pageToken, files: ['not-an-object'] }),
      `{"t":${JSON.stringify(pageToken)},"files":{"__proto__":"polluted"}}`,
      JSON.stringify({ t: pageToken, files: { constructor: 'polluted' } }),
      JSON.stringify({ t: pageToken, files: { prototype: 'polluted' } }),
    ];
    for (const payload of badPayloads) {
      const res = await postSelfPublish(payload);
      assert.equal(res.status, 400, `Expected 400 for payload: ${payload}`);
      assert.equal((JSON.parse(res.text) as { code?: string }).code, 'invalid_content');
    }

    // 3. Backend entry overwrite guard still blocks modifying declared backend entry with 403
    const backendGuardRes = await postSelfPublish(
      JSON.stringify({
        t: pageToken,
        files: { 'server.py': 'print("overwritten")' },
      }),
    );
    assert.equal(backendGuardRes.status, 403);
    assert.equal((JSON.parse(backendGuardRes.text) as { code?: string }).code, 'not_granted');

    // 4. Valid inline string publish succeeds and serves the updated file
    const okRes = await postSelfPublish(
      JSON.stringify({
        t: pageToken,
        files: { 'notes.txt': 'hello from page' },
      }),
    );
    assert.equal(okRes.status, 200);
    assert.equal((JSON.parse(okRes.text) as { ok?: boolean }).ok, true);

    const readNotes = await requestPreview('GET', `/a/${dataA.id}/notes.txt`);
    assert.equal(readNotes.status, 200);
    assert.equal(readNotes.text, 'hello from page');

    // 5. Valid null deletion removes the file
    const delRes = await postSelfPublish(
      JSON.stringify({
        t: pageToken,
        files: { 'notes.txt': null },
      }),
    );
    assert.equal(delRes.status, 200);
    assert.equal((await requestPreview('GET', `/a/${dataA.id}/notes.txt`)).status, 404);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('ArtifactStore.publish enforces allowExternalRefs defense-in-depth for page and untrusted publishes', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-art-store-extref-'));
  const dataDir = join(tmpDir, 'data');
  const wsDir = join(tmpDir, 'workspace');
  const siteDir = join(wsDir, 'site');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(siteDir, { recursive: true });
  writeFileSync(join(wsDir, 'canary.txt'), 'WORKSPACE-CANARY', 'utf8');
  writeFileSync(join(wsDir, 'page.html'), '<html><body>External Page</body></html>', 'utf8');
  writeFileSync(join(siteDir, 'index.html'), '<html><body>Site Dir</body></html>', 'utf8');

  try {
    const store = new ArtifactStore({
      getSpaceDir: () => dataDir,
      resolveAllowedSourceFile: (rawPath: string) => join(wsDir, rawPath.replace(/^\/workspace\//, '')),
    });

    // Trusted publishes can still use fromPath and artifact specs
    const target = store.publish({
      title: 'Target Artifact',
      html: '<html><body>Target</body></html>',
      files: { 'secret.txt': 'SECRET-DATA' },
      agent: 'claude',
    });
    const trusted = store.publish({
      title: 'Trusted Artifact',
      html: '<html><body>Trusted</body></html>',
      files: {
        'copied-ws.txt': { fromPath: '/workspace/canary.txt' },
        'copied-art.txt': { artifact: target.artifact.id, path: 'secret.txt' },
      },
      agent: 'claude',
    });
    assert.equal(trusted.version.n, 1);

    const assertRejected = (fn: () => unknown) => {
      assert.throws(
        fn,
        (err: unknown) => err instanceof ArtifactStoreError && err.code === 'invalid_content',
      );
    };

    // Blocked when agent === 'page' (even if allowExternalRefs is omitted)
    assertRejected(() =>
      store.publish({
        id: trusted.artifact.id,
        files: { 'leak1.txt': { fromPath: '/workspace/canary.txt' } },
        agent: 'page',
      }),
    );
    assertRejected(() =>
      store.publish({
        id: trusted.artifact.id,
        files: { 'leak2.txt': { artifact: target.artifact.id, path: 'secret.txt' } },
        agent: 'page',
      }),
    );
    assertRejected(() =>
      store.publish({
        id: trusted.artifact.id,
        pageFromPath: '/workspace/page.html',
        agent: 'page',
      }),
    );
    assertRejected(() =>
      store.publish({
        id: trusted.artifact.id,
        dirPath: '/workspace/site',
        agent: 'page',
      }),
    );

    // Blocked when allowExternalRefs: false regardless of agent
    assertRejected(() =>
      store.publish({
        id: trusted.artifact.id,
        files: { 'leak3.txt': { fromPath: '/workspace/canary.txt' } },
        agent: 'claude',
        allowExternalRefs: false,
      }),
    );
    assertRejected(() =>
      store.publish({
        id: trusted.artifact.id,
        files: { 'leak4.txt': { artifact: target.artifact.id, path: 'secret.txt' } },
        agent: 'claude',
        allowExternalRefs: false,
      }),
    );
    assertRejected(() =>
      store.publish({
        id: trusted.artifact.id,
        pageFromPath: '/workspace/page.html',
        agent: 'claude',
        allowExternalRefs: false,
      }),
    );
    assertRejected(() =>
      store.publish({
        id: trusted.artifact.id,
        dirPath: '/workspace/site',
        agent: 'claude',
        allowExternalRefs: false,
      }),
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
