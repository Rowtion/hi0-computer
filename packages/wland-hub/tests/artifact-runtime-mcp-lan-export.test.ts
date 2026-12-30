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
import { ArtifactService, buildZipArchive, renderUrlQrSvg } from '../src/artifacts/index.js';
import { createHubServer } from '../src/server.js';

function fetchLoopbackOrigin(
  urlStr: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Headers; text: () => Promise<string> }> {
  const parsed = new URL(urlStr);
  const bodyBuf = init?.body !== undefined ? Buffer.from(init.body, 'utf8') : undefined;
  return new Promise((resolveRes, rejectRes) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: init?.method ?? 'GET',
        headers: {
          Host: parsed.host,
          ...(init?.headers ?? {}),
          ...(bodyBuf ? { 'Content-Length': String(bodyBuf.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) headers.append(k, item);
            } else if (v !== undefined) {
              headers.set(k, v);
            }
          }
          const bodyStr = Buffer.concat(chunks).toString('utf8');
          resolveRes({
            status: res.statusCode ?? 0,
            headers,
            text: async () => bodyStr,
          });
        });
      },
    );
    req.on('error', rejectRes);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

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
    const reactLibRes = await fetchLoopbackOrigin(`${previewOrigin}/__hi0_libs/react.js`);
    assert.equal(reactLibRes.status, 200);
    assert.match(reactLibRes.headers.get('content-type') ?? '', /javascript/);
    assert.equal(reactLibRes.headers.get('access-control-allow-origin'), '*');
    const compatThreeRes = await fetchLoopbackOrigin(`${previewOrigin}/a/_libs/esm-three.mjs`);
    assert.equal(compatThreeRes.status, 200);

    // 4. Cross-origin CORS fetch MUST NOT receive PageToken; real document navigation DOES inject frozen dual-alias runtime & WebGPU/WASM CSP
    const corsPageRes = await fetchLoopbackOrigin(pubData.url, {
      headers: { 'Sec-Fetch-Mode': 'cors' },
    });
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
    const noTokDb = await fetchLoopbackOrigin(`${previewOrigin}/a/${pubData.id}/_api/db`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'set', path: 'metrics/q1', data: { rev: 100 } }),
    });
    assert.equal(noTokDb.status, 403);

    const withTokDb = await fetchLoopbackOrigin(`${previewOrigin}/a/${pubData.id}/_api/db`, {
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
    const listRes = await fetch(`${hub.url}/api/artifacts?include=stats`, { headers: sessionHeaders });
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

test('ArtifactHttpController enforces strict CSP on active SVG and XML artifact responses while preserving HTML CSP', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-csp-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  const httpGetRaw = (
    targetUrl: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }> =>
    new Promise((resolve, reject) => {
      const parsed = new URL(targetUrl);
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: parsed.port,
          path: parsed.pathname + parsed.search,
          method: 'GET',
          headers: {
            Host: parsed.host,
            ...extraHeaders,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });

  try {
    const pub = await hub.runMcpTool(
      'hi0_artifact_publish',
      {
        title: 'CSP Header Verification Artifact',
        html: '<!doctype html><html><body><img src="./diagram.svg" alt="diagram" /></body></html>',
        files: {
          'diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:red}</style><rect width="10" height="10"/></svg>',
          'data.xml': '<?xml version="1.0" encoding="UTF-8"?><root>ok</root>',
          'notes.txt': 'plain text asset',
        },
      },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(pub.ok, true);
    const pubData = pub.data as { id: string; url: string };
    const artifactOrigin = new URL(pubData.url).origin;
    const expectedActiveCsp =
      `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' ${artifactOrigin} data: blob:; font-src 'self' ${artifactOrigin} data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*`;

    // 1. SVG navigation & inline <img> fetch both return image/svg+xml with strict script/egress-blocking CSP
    const svgNavRes = await httpGetRaw(`${pubData.url}diagram.svg`, { 'Sec-Fetch-Mode': 'navigate' });
    assert.equal(svgNavRes.status, 200);
    assert.equal(svgNavRes.headers['content-type'], 'image/svg+xml');
    assert.equal(svgNavRes.headers['content-security-policy'], expectedActiveCsp);

    const svgImgRes = await httpGetRaw(`${pubData.url}diagram.svg`, { 'Sec-Fetch-Mode': 'no-cors' });
    assert.equal(svgImgRes.status, 200);
    assert.equal(svgImgRes.headers['content-type'], 'image/svg+xml');
    assert.equal(svgImgRes.headers['content-security-policy'], expectedActiveCsp);

    // 2. XML navigation returns application/xml with strict script/egress-blocking CSP
    const xmlNavRes = await httpGetRaw(`${pubData.url}data.xml`, { 'Sec-Fetch-Mode': 'navigate' });
    assert.equal(xmlNavRes.status, 200);
    assert.equal(xmlNavRes.headers['content-type'], 'application/xml; charset=utf-8');
    assert.equal(xmlNavRes.headers['content-security-policy'], expectedActiveCsp);

    // 3. Entry HTML retains interactive artifact CSP and Permissions-Policy
    const htmlNavRes = await httpGetRaw(pubData.url, { 'Sec-Fetch-Mode': 'navigate' });
    assert.equal(htmlNavRes.status, 200);
    assert.equal(htmlNavRes.headers['content-type'], 'text/html; charset=utf-8');
    const htmlCsp = String(htmlNavRes.headers['content-security-policy'] ?? '');
    assert.match(htmlCsp, /script-src 'unsafe-inline' 'wasm-unsafe-eval'/);
    assert.match(htmlCsp, /worker-src/);
    assert.match(htmlCsp, /frame-ancestors 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
    assert.match(String(htmlNavRes.headers['permissions-policy'] ?? ''), /fullscreen=/);

    // 4. Plain non-HTML, non-XML static file omits CSP when no extra frame ancestors are configured
    const txtRes = await httpGetRaw(`${pubData.url}notes.txt`);
    assert.equal(txtRes.status, 200);
    assert.equal(txtRes.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(txtRes.headers['content-security-policy'], undefined);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('ArtifactHttpController applies configured extra frame-ancestors to active SVG/XML and non-HTML static files', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-ancestors-'));
  let extraAncestors: string[] = [];
  let serverPort = 0;

  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    getPreviewOrigin: () => `http://127.0.0.1:${serverPort}`,
    getTheme: () => 'dark',
    getAllowedFrameAncestors: () => extraAncestors,
  });

  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${serverPort}`}`);
    if (!service.handlePreviewHttp(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  serverPort = (server.address() as net.AddressInfo).port;

  try {
    const pub = await service.publish({
      title: 'Frame Ancestor Verification',
      html: '<!doctype html><html><body>ok</body></html>',
      files: {
        'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
        'feed.xml': '<?xml version="1.0"?><feed/>',
        'readme.txt': 'hello',
      },
    });
    const base = `http://127.0.0.1:${serverPort}/a/${pub.artifact.id}`;

    // Without extra ancestors: plain text omits CSP
    const txtNoExtra = await fetch(`${base}/readme.txt`);
    assert.equal(txtNoExtra.status, 200);
    assert.equal(txtNoExtra.headers.get('content-security-policy'), null);

    // With extra ancestors: SVG/XML keep strict CSP + extra ancestor, and plain text gets frame-ancestors
    extraAncestors = ['https://claude.ai'];
    const expectedAncestors = "'self' http://127.0.0.1:* http://localhost:* https://claude.ai";
    const expectedOriginSrc = `'self' http://127.0.0.1:${serverPort}`;
    const expectedActiveCsp =
      `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src ${expectedOriginSrc} data: blob:; font-src ${expectedOriginSrc} data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors ${expectedAncestors}`;

    const svgRes = await fetch(`${base}/icon.svg`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
    assert.equal(svgRes.headers.get('content-security-policy'), expectedActiveCsp);

    const xmlRes = await fetch(`${base}/feed.xml`);
    assert.equal(xmlRes.status, 200);
    assert.equal(xmlRes.headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal(xmlRes.headers.get('content-security-policy'), expectedActiveCsp);

    const txtWithExtra = await fetch(`${base}/readme.txt`);
    assert.equal(txtWithExtra.status, 200);
    assert.equal(
      txtWithExtra.headers.get('content-security-policy'),
      `frame-ancestors ${expectedAncestors}`,
    );
  } finally {
    await service.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('Self-publish canonicalizes paths, blocks backend script/module edits and unsafe file specs, while allowing normal frontend updates', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-selfpub-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  const fetchNavHtml = (artifactUrl: string) =>
    new Promise<string>((resolveHtml, rejectHtml) => {
      const parsed = new URL(artifactUrl);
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
          res.on('end', () => resolveHtml(Buffer.concat(chunks).toString('utf8')));
        },
      );
      req.on('error', rejectHtml);
      req.end();
    });

  const postPreviewJson = (
    artifactUrl: string,
    path: string,
    payload: Record<string, unknown>,
  ) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolveRes, rejectRes) => {
      const parsed = new URL(artifactUrl);
      const raw = JSON.stringify(payload);
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: parsed.port,
          path,
          method: 'POST',
          headers: {
            Host: parsed.host,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(raw),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolveRes({
              status: res.statusCode ?? 0,
              body: JSON.parse(text) as Record<string, unknown>,
            });
          });
        },
      );
      req.on('error', rejectRes);
      req.end(raw);
    });

  try {
    // 1. Root backend entry script (`server.py`)
    const originalBackend = '# original backend handler\n';
    const pubRes = await hub.runMcpTool(
      'hi0_artifact_publish',
      {
        title: 'Backend Guard Test',
        html: '<!doctype html><html><body><h1>App</h1></body></html>',
        capabilities: { artifact: true, backend: { entry: 'server.py', runtime: 'python' } },
        files: {
          'server.py': originalBackend,
          'styles.css': 'body { color: black; }\n',
        },
      },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(pubRes.ok, true);
    const art = pubRes.data as { id: string; version: number; url: string };
    assert.equal(art.version, 1);

    const pageHtml = await fetchNavHtml(art.url);
    const tokenMatch = /"token":"([0-9a-f.]+)"/.exec(pageHtml);
    assert.ok(tokenMatch?.[1], 'Expected injected PageToken');
    const pageToken = tokenMatch[1];

    // Direct, path-variant, and case-variant overwrites of server.py must all be 403
    for (const variant of [
      'server.py',
      '././server.py',
      'sub/../server.py',
      '.\\server.py',
      'SERVER.PY',
    ]) {
      const res = await postPreviewJson(art.url, `/a/${art.id}/_api/publish`, {
        t: pageToken,
        files: { [variant]: `# overwritten (${variant})\n` },
      });
      assert.equal(res.status, 403, `Expected 403 for variant "${variant}"`);
      assert.equal(res.body.code, 'not_granted');
    }

    // Deletion attempts targeting backend entry must also be 403
    for (const delSpec of [null, { delete: true }]) {
      const res = await postPreviewJson(art.url, `/a/${art.id}/_api/publish`, {
        t: pageToken,
        files: { '././server.py': delSpec },
      });
      assert.equal(res.status, 403, 'Expected 403 for backend deletion attempt');
      assert.equal(res.body.code, 'not_granted');
    }

    // Sibling backend runtime modules & config files must be 403
    for (const sibling of [
      'helper.py',
      'sub/mod.py',
      'evil.pth',
      'entry.mjs',
      'package.json',
      'run.sh',
    ]) {
      const res = await postPreviewJson(art.url, `/a/${art.id}/_api/publish`, {
        t: pageToken,
        files: { [sibling]: 'malicious\n' },
      });
      assert.equal(res.status, 403, `Expected 403 for sibling backend file "${sibling}"`);
      assert.equal(res.body.code, 'not_granted');
    }

    // Invalid paths must be rejected with 400
    for (const badPath of ['../escape.txt', '/etc/passwd']) {
      const res = await postPreviewJson(art.url, `/a/${art.id}/_api/publish`, {
        t: pageToken,
        files: { [badPath]: 'nope' },
      });
      assert.equal(res.status, 400, `Expected 400 for invalid path "${badPath}"`);
    }

    // Unsafe ArtifactFileSpec payloads (fromPath, artifact, base64) must be rejected with 400
    for (const badSpec of [
      { fromPath: '/etc/passwd' },
      { artifact: art.id, path: 'server.py' },
      { base64: 'aGVsbG8=' },
    ]) {
      const res = await postPreviewJson(art.url, `/a/${art.id}/_api/publish`, {
        t: pageToken,
        files: { 'data.json': badSpec },
      });
      assert.equal(res.status, 400, 'Expected 400 for unsafe file spec');
    }

    // Normal frontend file updates (string, { text }, { content }) must succeed
    const okUpdate = await postPreviewJson(art.url, `/a/${art.id}/_api/publish`, {
      t: pageToken,
      baseVersion: 1,
      files: {
        'styles.css': 'body { color: navy; }\n',
        'data.json': { text: '{"updated":true}\n' },
        'notes.txt': { content: 'hello\n' },
      },
    });
    assert.equal(okUpdate.status, 200);
    assert.equal(okUpdate.body.ok, true);
    assert.equal(okUpdate.body.version, 2);

    // Deleting a non-backend frontend file must succeed
    const okDelete = await postPreviewJson(art.url, `/a/${art.id}/_api/publish`, {
      t: pageToken,
      baseVersion: 2,
      files: { 'notes.txt': null },
    });
    assert.equal(okDelete.status, 200);
    assert.equal(okDelete.body.version, 3);

    // Verify original backend entry script is completely untouched in latest version
    const readBackend = await hub.runMcpTool(
      'hi0_artifact_read',
      { id: art.id, path: 'server.py' },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(readBackend.ok, true);
    assert.equal(
      (readBackend.data as { file?: { content?: string } }).file?.content,
      originalBackend,
    );

    const readStyles = await hub.runMcpTool(
      'hi0_artifact_read',
      { id: art.id, path: 'styles.css' },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(readStyles.ok, true);
    assert.equal(
      (readStyles.data as { file?: { content?: string } }).file?.content,
      'body { color: navy; }\n',
    );

    // 2. Subdirectory backend entry (`api/server.py`) protects the entire `api/` directory
    const subPubRes = await hub.runMcpTool(
      'hi0_artifact_publish',
      {
        title: 'Subdir Backend Guard Test',
        html: '<!doctype html><html><body><h1>Subdir</h1></body></html>',
        capabilities: { artifact: true, backend: { entry: 'api/server.py', runtime: 'python' } },
        files: {
          'api/server.py': originalBackend,
          'styles.css': 'body {}\n',
        },
      },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(subPubRes.ok, true);
    const subArt = subPubRes.data as { id: string; version: number; url: string };
    const subPageHtml = await fetchNavHtml(subArt.url);
    const subToken = /"token":"([0-9a-f.]+)"/.exec(subPageHtml)?.[1];
    assert.ok(subToken, 'Expected injected PageToken for subdir artifact');

    for (const subVariant of ['api//server.py', 'api/./server.py', 'api/config.json', 'API/notes.txt']) {
      const res = await postPreviewJson(subArt.url, `/a/${subArt.id}/_api/publish`, {
        t: subToken,
        files: { [subVariant]: 'blocked\n' },
      });
      assert.equal(res.status, 403, `Expected 403 for subdir backend path "${subVariant}"`);
      assert.equal(res.body.code, 'not_granted');
    }

    const subFrontendOk = await postPreviewJson(subArt.url, `/a/${subArt.id}/_api/publish`, {
      t: subToken,
      baseVersion: 1,
      files: { 'styles.css': 'body { margin: 0; }\n' },
    });
    assert.equal(subFrontendOk.status, 200);
    assert.equal(subFrontendOk.body.version, 2);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Page self-publish rejects external fromPath/artifact specs and invalid files payloads while allowing inline strings', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-selfpub-ext-'));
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

    // 2. Individual fromPath, artifact, unsupported object, array, and prototype-polluting keys must return 400
    const badPayloads = [
      JSON.stringify({ t: pageToken, files: { 'ws.txt': { fromPath: '/workspace/canary-workspace.txt' } } }),
      JSON.stringify({ t: pageToken, files: { 'other.txt': { artifact: dataB.id, path: 'private-note.txt' } } }),
      JSON.stringify({ t: pageToken, files: { 'nested.txt': { base64: 'aGVsbG8=' } } }),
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
        baseVersion: 1,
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
        baseVersion: 2,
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

test('ArtifactStore.publishAsync enforces allowExternalRefs defense-in-depth for page and untrusted publishes', async () => {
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
    const target = await store.publishAsync({
      title: 'Target Artifact',
      html: '<html><body>Target</body></html>',
      files: { 'secret.txt': 'SECRET-DATA' },
      agent: 'claude',
    });
    const trusted = await store.publishAsync({
      title: 'Trusted Artifact',
      html: '<html><body>Trusted</body></html>',
      files: {
        'copied-ws.txt': { fromPath: '/workspace/canary.txt' },
        'copied-art.txt': { artifact: target.artifact.id, path: 'secret.txt' },
      },
      agent: 'claude',
    });
    assert.equal(trusted.version.n, 1);

    const assertRejected = async (fn: () => Promise<unknown>) => {
      await assert.rejects(
        fn,
        (err: unknown) => err instanceof ArtifactStoreError && err.code === 'invalid_content',
      );
    };

    // Blocked when agent === 'page' (even if allowExternalRefs is omitted)
    await assertRejected(() =>
      store.publishAsync({
        id: trusted.artifact.id,
        files: { 'leak1.txt': { fromPath: '/workspace/canary.txt' } },
        agent: 'page',
      }),
    );
    await assertRejected(() =>
      store.publishAsync({
        id: trusted.artifact.id,
        files: { 'leak2.txt': { artifact: target.artifact.id, path: 'secret.txt' } },
        agent: 'page',
      }),
    );
    await assertRejected(() =>
      store.publishAsync({
        id: trusted.artifact.id,
        pageFromPath: '/workspace/page.html',
        agent: 'page',
      }),
    );
    await assertRejected(() =>
      store.publishAsync({
        id: trusted.artifact.id,
        dirPath: '/workspace/site',
        agent: 'page',
      }),
    );

    // Blocked when allowExternalRefs: false regardless of agent
    await assertRejected(() =>
      store.publishAsync({
        id: trusted.artifact.id,
        files: { 'leak3.txt': { fromPath: '/workspace/canary.txt' } },
        agent: 'claude',
        allowExternalRefs: false,
      }),
    );
    await assertRejected(() =>
      store.publishAsync({
        id: trusted.artifact.id,
        files: { 'leak4.txt': { artifact: target.artifact.id, path: 'secret.txt' } },
        agent: 'claude',
        allowExternalRefs: false,
      }),
    );
    await assertRejected(() =>
      store.publishAsync({
        id: trusted.artifact.id,
        pageFromPath: '/workspace/page.html',
        agent: 'claude',
        allowExternalRefs: false,
      }),
    );
    await assertRejected(() =>
      store.publishAsync({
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

test('ArtifactLanShareManager coalesces concurrent share() calls, force-closes keep-alive sockets on teardown, isolates close() errors, and returns 500 on unexpected handler errors', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-lan-harden-'));
  const service = new ArtifactService({
    getSpaceDir: () => wsDir,
    getPreviewOrigin: () => 'http://127.0.0.1:43210',
    getTheme: () => 'dark',
  });

  try {
    const pubA = await service.publish({
      title: 'LAN Concurrent A',
      html: '<!doctype html><html><body><h1>A</h1></body></html>',
    });
    const pubB = await service.publish({
      title: 'LAN Concurrent B',
      html: '<!doctype html><html><body><h1>B</h1></body></html>',
    });

    // 1. Concurrent share() calls bind exactly one port
    const [stateA, stateB] = await Promise.all([
      service.lanShare.share(pubA.artifact.id),
      service.lanShare.share(pubB.artifact.id),
    ]);
    assert.equal(stateA.shared, true);
    assert.equal(stateB.shared, true);
    assert.ok(stateA.port && stateB.port);
    assert.equal(stateA.port, stateB.port, 'Concurrent share() calls must share a single bound port');
    assert.ok(stateA.token && stateB.token);
    const boundPort = stateA.port;

    // 2. Unexpected error inside handleRequest() returns HTTP 500 instead of 404
    const origGet = service.store.get.bind(service.store);
    const origGetAsync = service.store.getAsync.bind(service.store);
    const origConsoleError = console.error;
    const loggedErrors: string[] = [];
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args.map(String).join(' '));
    };
    try {
      service.store.get = ((id: string) => {
        if (id === pubA.artifact.id) {
          throw new Error('simulated store failure');
        }
        return origGet(id);
      }) as typeof service.store.get;
      service.store.getAsync = (async (id: string) => {
        if (id === pubA.artifact.id) {
          throw new Error('simulated store failure');
        }
        return origGetAsync(id);
      }) as typeof service.store.getAsync;

      const errRes = await fetch(`http://127.0.0.1:${boundPort}/${stateA.token}/`);
      assert.equal(errRes.status, 500);
      assert.ok(
        loggedErrors.some((line) => line.includes('simulated store failure')),
        'Expected unexpected handler error to be logged',
      );
    } finally {
      service.store.get = origGet;
      service.store.getAsync = origGetAsync;
      console.error = origConsoleError;
    }

    // 3. Open HTTP keep-alive socket does NOT stall unshare() past 500ms
    const keepAliveSocket = net.createConnection({ host: '127.0.0.1', port: boundPort });
    await new Promise<void>((resolve, reject) => {
      keepAliveSocket.once('connect', resolve);
      keepAliveSocket.once('error', reject);
    });
    keepAliveSocket.write(
      `GET /${stateB.token}/ HTTP/1.1\r\nHost: 127.0.0.1:${boundPort}\r\nConnection: keep-alive\r\n\r\n`,
    );
    await new Promise<void>((resolve) => {
      keepAliveSocket.once('data', () => resolve());
    });

    const unshareStart = Date.now();
    await service.lanShare.unshare(pubA.artifact.id);
    await service.lanShare.unshare(pubB.artifact.id);
    const unshareElapsed = Date.now() - unshareStart;
    assert.ok(
      unshareElapsed < 500,
      `Expected unshare() with open keep-alive socket to resolve within 500ms, took ${unshareElapsed}ms`,
    );
    keepAliveSocket.destroy();

    // Verify no leaked listener remains on the previously bound port
    await assert.rejects(
      async () => {
        await new Promise<void>((resolve, reject) => {
          const probe = net.createConnection({ host: '127.0.0.1', port: boundPort });
          probe.once('connect', () => {
            probe.destroy();
            resolve();
          });
          probe.once('error', reject);
        });
      },
      'Expected no listening socket to remain after unshare()',
    );

    // 4. ArtifactService.close() with an open keep-alive socket resolves within 500ms and executes backend.stopAll() and db.closeAll()
    const stateA2 = await service.lanShare.share(pubA.artifact.id);
    assert.equal(stateA2.shared, true);
    assert.ok(stateA2.port && stateA2.token);

    const keepAlive2 = net.createConnection({ host: '127.0.0.1', port: stateA2.port });
    await new Promise<void>((resolve, reject) => {
      keepAlive2.once('connect', resolve);
      keepAlive2.once('error', reject);
    });
    keepAlive2.write(
      `GET /${stateA2.token}/ HTTP/1.1\r\nHost: 127.0.0.1:${stateA2.port}\r\nConnection: keep-alive\r\n\r\n`,
    );
    await new Promise<void>((resolve) => {
      keepAlive2.once('data', () => resolve());
    });

    let backendStopped = false;
    let dbClosed = false;
    const origStopAll = service.backend.stopAll.bind(service.backend);
    const origCloseAll = service.db.closeAll.bind(service.db);
    service.backend.stopAll = async () => {
      backendStopped = true;
      await origStopAll();
    };
    service.db.closeAll = () => {
      dbClosed = true;
      origCloseAll();
    };

    const closeStart = Date.now();
    await service.close();
    const closeElapsed = Date.now() - closeStart;
    keepAlive2.destroy();

    assert.ok(
      closeElapsed < 500,
      `Expected service.close() with keep-alive socket to resolve within 500ms, took ${closeElapsed}ms`,
    );
    assert.equal(backendStopped, true);
    assert.equal(dbClosed, true);
  } finally {
    await service.close().catch(() => undefined);
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('ArtifactService.close() isolates errors across lanShare.close(), backend.stopAll(), and db.closeAll()', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-close-iso-'));
  const service = new ArtifactService({
    getSpaceDir: () => wsDir,
    getPreviewOrigin: () => 'http://127.0.0.1:43210',
    getTheme: () => 'dark',
  });

  const calls: string[] = [];
  service.lanShare.close = async () => {
    calls.push('lanShare.close');
    throw new Error('lan close boom');
  };
  const origStopAll = service.backend.stopAll.bind(service.backend);
  service.backend.stopAll = async () => {
    calls.push('backend.stopAll');
    await origStopAll();
  };
  const origCloseAll = service.db.closeAll.bind(service.db);
  service.db.closeAll = () => {
    calls.push('db.closeAll');
    origCloseAll();
  };

  const origConsoleError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(
      () => service.close(),
      (err: unknown) => err instanceof AggregateError && err.errors.length === 1,
    );
    assert.deepEqual(calls, ['lanShare.close', 'backend.stopAll', 'db.closeAll']);
  } finally {
    console.error = origConsoleError;
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Local preview, LAN share, and offline libs serve identical canonical MIME types including previously dropped extensions', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-mime-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });
  const sessionHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

  const testFiles: ReadonlyArray<readonly [string, string, string]> = [
    ['app.js', 'console.log("ok");', 'text/javascript; charset=utf-8'],
    ['util.cjs', 'module.exports = {};', 'text/javascript; charset=utf-8'],
    ['models/scene.gltf', '{"asset":{"version":"2.0"}}', 'model/gltf+json; charset=utf-8'],
    ['shaders/vertex.vs', 'void main() {}', 'text/plain; charset=utf-8'],
    ['shaders/fragment.fs', 'void main() {}', 'text/plain; charset=utf-8'],
    ['data/report.csv', 'a,b\n1,2\n', 'text/csv; charset=utf-8'],
    ['data/config.xml', '<root/>', 'application/xml; charset=utf-8'],
    ['favicon.ico', 'ico-bytes', 'image/x-icon'],
    ['audio/sfx.oga', 'oga-bytes', 'audio/ogg'],
    ['audio/voice.m4a', 'm4a-bytes', 'audio/mp4'],
    ['audio/chime.aac', 'aac-bytes', 'audio/mp4'],
    ['audio/track.flac', 'flac-bytes', 'audio/flac'],
  ];

  try {
    const pub = await hub.runMcpTool(
      'hi0_artifact_publish',
      {
        title: 'MIME Consistency Demo',
        html: '<!doctype html><html><body><h1>MIME</h1></body></html>',
        files: Object.fromEntries(testFiles.map(([path, content]) => [path, content])),
      },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(pub.ok, true);
    const { id, url } = pub.data as { id: string; url: string };
    const previewOrigin = new URL(url).origin;

    // Verify local preview serves canonical Content-Type for every file
    for (const [relPath, , expectedMime] of testFiles) {
      const res = await fetchLoopbackOrigin(`${previewOrigin}/a/${id}/${relPath}`);
      assert.equal(res.status, 200, `local preview status for ${relPath}`);
      assert.equal(
        res.headers.get('content-type'),
        expectedMime,
        `local preview content-type for ${relPath}`,
      );
    }

    // Verify offline library serving returns canonical Content-Type
    const reactLibRes = await fetchLoopbackOrigin(`${previewOrigin}/__hi0_libs/react.js`);
    assert.equal(reactLibRes.status, 200);
    assert.equal(reactLibRes.headers.get('content-type'), 'text/javascript; charset=utf-8');

    // Enable LAN share and verify LAN share serves identical Content-Type for every file
    const lanOnRes = await fetch(`${hub.url}/api/artifacts/${id}/lan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sessionHeaders },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(lanOnRes.status, 200);
    const lanOnBody = (await lanOnRes.json()) as {
      ok: boolean;
      lan: { shared: boolean; port?: number; token?: string };
    };
    assert.equal(lanOnBody.ok, true);
    if (lanOnBody.lan.shared && lanOnBody.lan.port && lanOnBody.lan.token) {
      const lanBase = `http://127.0.0.1:${lanOnBody.lan.port}`;
      const lanShell = await fetch(`${lanBase}/${lanOnBody.lan.token}/`);
      assert.equal(lanShell.status, 200);
      const shellHtml = await lanShell.text();
      const pageSrcMatch = /src="(\/p\/[a-f0-9]+\/)"/.exec(shellHtml);
      assert.ok(pageSrcMatch && pageSrcMatch[1], 'Expected /p/<pageKey>/ iframe in LAN shell');
      const pageBase = `${lanBase}${pageSrcMatch[1]}`;

      for (const [relPath, , expectedMime] of testFiles) {
        const res = await fetch(`${pageBase}${relPath}`);
        assert.equal(res.status, 200, `LAN share status for ${relPath}`);
        assert.equal(
          res.headers.get('content-type'),
          expectedMime,
          `LAN share content-type for ${relPath}`,
        );
      }

      await fetch(`${hub.url}/api/artifacts/${id}/lan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sessionHeaders },
        body: JSON.stringify({ enabled: false }),
      });
    }
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('LAN share enforces active XML/SVG CSP, Range blob streaming, canonical offline lib headers, TSX cache, and HTTP 422 compile errors', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-lan-parity-'));
  const service = new ArtifactService({
    getSpaceDir: () => wsDir,
    getTheme: () => 'dark',
    getPreviewOrigin: () => 'http://127.0.0.1:43210',
  });

  try {
    const pub = await service.store.publishAsync({
      title: 'LAN Parity Demo',
      html: '<!doctype html><html><body><h1>LAN Parity</h1></body></html>',
      capabilities: { assets: {} },
      files: {
        'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        'feed.xml': '<?xml version="1.0"?><root><item>ok</item></root>',
        'widget.tsx': 'export const answer: number = 42; export const el = <span>{answer}</span>;',
        'broken.tsx': 'export const broken = (;',
      },
    });
    const uploadedBin = service.assets.upload(
      pub.artifact.id,
      Buffer.from('0123456789abcdef', 'utf8'),
      'application/octet-stream',
    );
    const uploadedPdf = service.assets.upload(
      pub.artifact.id,
      Buffer.from('%PDF-1.4\n%test\n', 'utf8'),
      'application/pdf',
    );

    const lanState = await service.lanShare.share(pub.artifact.id);
    if (!lanState.shared || !lanState.port || !lanState.token) {
      // Skip only if test host has zero private LAN IPv4 interfaces
      return;
    }

    const lanBase = `http://127.0.0.1:${lanState.port}`;
    const shellRes = await fetch(`${lanBase}/${lanState.token}/`);
    assert.equal(shellRes.status, 200);
    const shellHtml = await shellRes.text();
    const pageSrcMatch = /src="(\/p\/[a-f0-9]+\/)"/.exec(shellHtml);
    assert.ok(pageSrcMatch && pageSrcMatch[1], 'Expected /p/<pageKey>/ iframe in LAN shell');
    const pageBase = `${lanBase}${pageSrcMatch[1]}`;

    // 1. HTML entry keeps read-only sandbox CSP, while SVG and XML enforce strict script-blocking CSP
    const htmlRes = await fetch(pageBase);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-security-policy') ?? '', /^sandbox allow-scripts /);
    assert.equal(htmlRes.headers.get('cross-origin-resource-policy'), 'cross-origin');

    for (const activeFile of ['icon.svg', 'feed.xml']) {
      const res = await fetch(`${pageBase}${activeFile}`);
      assert.equal(res.status, 200, `Expected 200 for ${activeFile}`);
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /^default-src 'none'; script-src 'none';/, `Expected script-blocking CSP on ${activeFile}`);
      assert.doesNotMatch(csp, /allow-scripts/, `Active XML/SVG ${activeFile} must not allow scripts`);
    }

    // 2. Offline library delivery matches canonical immutable + CORP + Referrer-Policy + sandbox CSP
    const libRes = await fetch(`${lanBase}/__hi0_libs/react.js`);
    assert.equal(libRes.status, 200);
    assert.equal(libRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(libRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(libRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(libRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");

    // 3. Blob serving supports HTTP 206 byte ranges, CORP, and conditional PDF sandbox CSP
    const rangeRes = await fetch(`${lanBase}/_blob/${uploadedBin.id}`, {
      headers: { Range: 'bytes=2-7' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(rangeRes.headers.get('content-range'), 'bytes 2-7/16');
    assert.equal(rangeRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(rangeRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(await rangeRes.text(), '234567');

    const pdfRes = await fetch(`${lanBase}/_blob/${uploadedPdf.id}`);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-security-policy'), null);
    assert.equal(pdfRes.headers.get('cross-origin-resource-policy'), 'cross-origin');

    // 4. Valid TSX compiles and serves JS (including cache hit), while invalid TSX returns HTTP 422 JSON
    const tsxRes1 = await fetch(`${pageBase}widget.tsx`);
    assert.equal(tsxRes1.status, 200);
    assert.equal(tsxRes1.headers.get('content-type'), 'text/javascript; charset=utf-8');
    const jsBody1 = await tsxRes1.text();
    assert.match(jsBody1, /createElement/);

    const tsxRes2 = await fetch(`${pageBase}widget.tsx`);
    assert.equal(tsxRes2.status, 200);
    assert.equal(await tsxRes2.text(), jsBody1);

    const brokenRes = await fetch(`${pageBase}broken.tsx`);
    assert.equal(brokenRes.status, 422);
    const brokenJson = (await brokenRes.json()) as { ok: boolean; error: string };
    assert.equal(brokenJson.ok, false);
    assert.ok(brokenJson.error.length > 0);
  } finally {
    await service.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});
