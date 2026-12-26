import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  buildGitHubAppManifest,
  buildSlackManifestUrl,
  canonicalJson,
  computeConnectorApprovalHash,
  HostConnectorVault,
} from '../src/connectors/index.js';
import { redactSecretText } from '../src/redaction.js';
import { createHubServer } from '../src/server.js';
import type { VmStatus } from '../src/vm-driver.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-agent-connectors-${prefix}-`));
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

function makeMockVmStatus(workspaceDir: string): VmStatus {
  return {
    runtime: 'apple-container',
    vmName: 'hi0-test-connectors-vm',
    image: 'hi0-runtime:v1',
    guestArch: 'arm64',
    vmRunning: true,
    waylandReady: false,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir,
    apps: [],
  };
}

async function readReqJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

async function startLocalHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: String(err) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return { server, baseUrl };
}

function verifyRs256Jwt(jwt: string, publicKeyPem: string): Record<string, unknown> {
  const parts = jwt.split('.');
  assert.equal(parts.length, 3, 'Expected 3-part RS256 JWT');
  const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
  assert.equal(header.alg, 'RS256');
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`, 'utf8');
  verifier.end();
  const valid = verifier.verify(publicKeyPem, parts[2]!, 'base64url');
  assert.equal(valid, true, 'RS256 JWT signature must verify against generated RSA public key');
  return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
}

describe('Phase 1 Local Agent-Identity Connectors', () => {
  it('seals secrets with AES-256-GCM (0700/0600), rejects AAD tampering, and scrubs xapp-/xoxb-/.pem via redactSecretText', () => {
    const dataDir = makeTempDir('vault');
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const sampleXapp = 'xapp-1-A0987654321-1760000000000-abcdef0123456789abcdef0123456789';
    const sampleXoxb = ['xoxb', '123456789012', '987654321098', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-');
    const sampleWebhookSecret = 'whsec_test_998877665544332211';

    const vault = new HostConnectorVault({ dataDir });
    vault.setGitHubConnection({
      appId: 424242,
      appSlug: 'acme-hi0',
      allowedRepos: ['acme/webapp'],
      secrets: {
        pem: privateKey,
        webhookSecret: sampleWebhookSecret,
      },
    });
    vault.setSlackConnection({
      identityLabel: '@Hi0',
      teamName: 'Acme Corp',
      botUserId: 'U099HI0BOT',
      secrets: {
        xappToken: sampleXapp,
        xoxbToken: sampleXoxb,
      },
    });

    const paths = vault.getVaultPaths();
    assert.ok(paths.connectorsDir && paths.vaultFilePath && paths.keyFilePath);

    if (process.platform !== 'win32') {
      assert.equal(statSync(paths.connectorsDir).mode & 0o777, 0o700);
      assert.equal(statSync(paths.keyFilePath).mode & 0o777, 0o600);
      assert.equal(statSync(paths.vaultFilePath).mode & 0o777, 0o600);
    }

    const rawVaultJson = readFileSync(paths.vaultFilePath, 'utf8');
    assert.equal(rawVaultJson.includes('PRIVATE KEY'), false);
    assert.equal(rawVaultJson.includes(sampleXapp), false);
    assert.equal(rawVaultJson.includes(sampleXoxb), false);
    assert.equal(rawVaultJson.includes(sampleWebhookSecret), false);

    // Reload cleanly from disk
    const reloaded = new HostConnectorVault({ dataDir });
    assert.equal(reloaded.getPublicSnapshot().github.identityLabel, 'acme-hi0[bot]');
    assert.equal(reloaded.getGitHubSecrets()?.pem, privateKey.trim());
    assert.equal(reloaded.getSlackSecrets()?.xappToken, sampleXapp);

    // Tamper with metadata allowlist on disk -> GCM AAD verification MUST fail closed!
    const parsedEnvelope = JSON.parse(rawVaultJson) as {
      metadata: { github: { allowedRepos: string[] } };
    };
    parsedEnvelope.metadata.github.allowedRepos = ['acme/webapp', 'acme/evil-injected'];
    writeFileSync(paths.vaultFilePath, JSON.stringify(parsedEnvelope), { mode: 0o600 });
    assert.throws(
      () => new HostConnectorVault({ dataDir }),
      /HostConnectorVault authentication failed/,
    );

    // Verify redaction.ts scrubs PEM, xapp-, xoxb-, and ghs_
    const sampleGhs = 'ghs_1234567890abcdefghijklmnopqrstuvwxyzAB';
    const scrubbed = redactSecretText(
      `pem=${privateKey} xapp=${sampleXapp} xoxb=${sampleXoxb} ghs=${sampleGhs}`,
    );
    assert.equal(scrubbed.includes('BEGIN RSA PRIVATE KEY'), false);
    assert.equal(scrubbed.includes('xapp-'), false);
    assert.equal(scrubbed.includes('xoxb-'), false);
    assert.equal(scrubbed.includes('ghs_'), false);
  });

  it('completes GitHub App Manifest flow, signs real RS256 JWTs, scopes ghs_ tokens per repo, blocks unallowlisted repos with 403 REPO_NOT_ALLOWLISTED, and polls ETag 304', async () => {
    const dataDir = makeTempDir('gh-data');
    const workspaceDir = makeTempDir('gh-ws');
    const gitConfigDir = join(workspaceDir, '.git');
    mkdirSync(gitConfigDir, { recursive: true });
    const initialGitConfig = '[core]\n\trepositoryformatversion = 0\n';
    writeFileSync(join(gitConfigDir, 'config'), initialGitConfig, 'utf8');

    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const mintedTokenRequests: Array<{ installationId: string; repositories: string[] }> = [];
    const expectedGhsToken = 'ghs_RepoScopedInstallationToken1234567890ABCD';
    let manifestConversionsCalled = 0;
    let notificationsHits = 0;

    const mockGitHub = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const auth = req.headers.authorization ?? '';

      // 1. Manifest code conversion
      const convMatch = url.pathname.match(/^\/app-manifests\/([^/]+)\/conversions$/);
      if (req.method === 'POST' && convMatch) {
        manifestConversionsCalled += 1;
        assert.equal(convMatch[1], 'temp_manifest_code_77');
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 424242,
            slug: 'acme-hi0',
            name: 'acme-hi0',
            html_url: 'https://github.com/apps/acme-hi0',
            pem: privateKey,
            webhook_secret: 'whsec_manifest_secret_12345',
            client_id: 'Iv1.abc123def456',
            client_secret: 'gh_client_secret_xyz987',
          }),
        );
        return;
      }

      // 2. App probe (`GET /app`)
      if (req.method === 'GET' && url.pathname === '/app') {
        const jwt = auth.replace(/^Bearer\s+/i, '');
        const claims = verifyRs256Jwt(jwt, publicKey);
        assert.equal(claims.iss, '424242');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 424242, slug: 'acme-hi0', html_url: 'https://github.com/apps/acme-hi0' }));
        return;
      }

      // 3. List installations (`GET /app/installations`)
      if (req.method === 'GET' && url.pathname === '/app/installations') {
        const jwt = auth.replace(/^Bearer\s+/i, '');
        const claims = verifyRs256Jwt(jwt, publicKey);
        assert.equal(claims.iss, '424242');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 9001,
              account: { login: 'acme' },
              target_type: 'Organization',
              repository_selection: 'selected',
            },
          ]),
        );
        return;
      }

      // 4. Mint repository-scoped installation token (`POST /app/installations/:id/access_tokens`)
      const tokenMatch = url.pathname.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
      if (req.method === 'POST' && tokenMatch) {
        const jwt = auth.replace(/^Bearer\s+/i, '');
        verifyRs256Jwt(jwt, publicKey);
        const body = await readReqJson(req);
        const repos = Array.isArray(body.repositories) ? (body.repositories as string[]) : [];
        mintedTokenRequests.push({
          installationId: tokenMatch[1]!,
          repositories: repos,
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            token: expectedGhsToken,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            repositories: repos.map((name) => ({ name, full_name: `acme/${name}` })),
          }),
        );
        return;
      }

      // 5. List PRs (`GET /repos/acme/webapp/pulls`)
      if (req.method === 'GET' && url.pathname === '/repos/acme/webapp/pulls') {
        assert.equal(auth, `Bearer ${expectedGhsToken}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              number: 18,
              title: 'feat: add Wayland 120fps frame pacing',
              state: 'open',
              draft: false,
              html_url: 'https://github.com/acme/webapp/pull/18',
              user: { login: 'acme-hi0[bot]' },
              head: { ref: 'hi0/frame-pacing' },
              base: { ref: 'main' },
            },
          ]),
        );
        return;
      }

      // 6. Merge PR (`PUT /repos/acme/webapp/pulls/:num/merge`)
      const mergeMatch = url.pathname.match(/^\/repos\/acme\/webapp\/pulls\/(\d+)\/merge$/);
      if (req.method === 'PUT' && mergeMatch) {
        assert.equal(auth, `Bearer ${expectedGhsToken}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            merged: true,
            sha: `merged_sha_pr_${mergeMatch[1]}`,
            message: 'Pull Request successfully merged',
          }),
        );
        return;
      }

      // 7. Conditional ETag Notifications (`GET /notifications`)
      if (req.method === 'GET' && url.pathname === '/notifications') {
        notificationsHits += 1;
        if (req.headers['if-none-match'] === 'W/"gh-notif-etag-1"') {
          res.writeHead(304, { ETag: 'W/"gh-notif-etag-1"' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ETag: 'W/"gh-notif-etag-1"',
        });
        res.end(
          JSON.stringify([
            {
              id: 'notif_101',
              reason: 'mention',
              subject: { title: '@acme-hi0 please fix lint', url: 'https://api.github.com/repos/acme/webapp/issues/7' },
              repository: { full_name: 'acme/webapp' },
              updated_at: '2026-12-19T12:00:00Z',
            },
          ]),
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: `Unhandled mock GitHub route: ${req.method} ${url.pathname}` }));
    });

    // Verify least-privilege manifest properties directly
    const sampleManifest = buildGitHubAppManifest({
      appName: 'acme-hi0',
      callbackUrl: 'http://127.0.0.1:17799/api/connectors/github/manifest-callback',
    });
    assert.equal(sampleManifest.public, false);
    assert.deepEqual(sampleManifest.default_permissions, {
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      metadata: 'read',
    });
    assert.equal('workflows' in sampleManifest.default_permissions, false);

    // Track host git push executions without spinning a real remote git daemon
    const recordedGitPushes: Array<{
      cwd: string;
      args: string[];
      askPassPath: string;
      hadTokenInEnv: boolean;
    }> = [];

    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
      connectorOptions: {
        masterKey: 'test-connector-master-key-0123456789abcdef',
        githubApiBase: mockGitHub.baseUrl,
        githubWebBase: mockGitHub.baseUrl,
        gitRemoteBase: mockGitHub.baseUrl,
        gitExecImpl: async ({ cwd, args, env }) => {
          const askPassPath = String(env.GIT_ASKPASS ?? '');
          assert.ok(askPassPath && existsSync(askPassPath), 'Ephemeral GIT_ASKPASS script must exist during git push');
          recordedGitPushes.push({
            cwd,
            args,
            askPassPath,
            hadTokenInEnv: env.HI0_GIT_EPHEMERAL_TOKEN === expectedGhsToken,
          });
          // Simulate stdout containing token to verify redaction on output
          return {
            exitCode: 0,
            stdout: `Pushed with ${expectedGhsToken} to branch`,
            stderr: '',
          };
        },
      },
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Security check 1: Unauthenticated `/api/connectors/status` MUST fail with 401
    const unauthRes = await fetch(`${hub.url}/api/connectors/status`);
    assert.equal(unauthRes.status, 401);

    // Security check 2: Cross-site POST mutation MUST fail with 403
    const crossSiteRes = await fetch(`${hub.url}/api/connectors/github/config`, {
      method: 'PUT',
      headers: {
        ...authHeaders,
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ allowedRepos: ['acme/webapp'] }),
    });
    assert.equal(crossSiteRes.status, 403);

    // Security check 3: Forged CSRF `state` on GET manifest-callback MUST fail with 403 BEFORE touching GitHub
    const forgedCb = await fetch(
      `${hub.url}/api/connectors/github/manifest-callback?code=temp_manifest_code_77&state=forged_state`,
      { redirect: 'manual' },
    );
    assert.equal(forgedCb.status, 403);
    assert.equal(manifestConversionsCalled, 0);

    // Real 2-Click Manifest Session -> Launch HTML -> Callback conversion
    const sessionRes = await fetch(`${hub.url}/api/connectors/github/manifest-session`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        appName: 'acme-hi0',
        allowedRepos: ['acme/webapp'],
      }),
    });
    assert.equal(sessionRes.status, 200);
    const sessionPayload = (await sessionRes.json()) as { ok: boolean; launchUrl: string };
    assert.equal(sessionPayload.ok, true);

    const launchRes = await fetch(sessionPayload.launchUrl);
    assert.equal(launchRes.status, 200);
    const launchHtml = await launchRes.text();
    const stateMatch = launchHtml.match(/\/settings\/apps\/new\?state=([^"&]+)/);
    assert.ok(stateMatch?.[1], 'Self-submitting manifest HTML must embed single-use CSRF state');
    const csrfState = decodeURIComponent(stateMatch[1]);

    // Complete callback (without session cookie, simulating external browser redirect with SameSite=Strict)
    const cbRes = await fetch(
      `${hub.url}/api/connectors/github/manifest-callback?code=temp_manifest_code_77&state=${encodeURIComponent(csrfState)}`,
      { redirect: 'manual' },
    );
    assert.equal(cbRes.status, 302);
    assert.equal(manifestConversionsCalled, 1);

    // Replaying the exact same single-use `state` MUST fail with 403
    const replayCb = await fetch(
      `${hub.url}/api/connectors/github/manifest-callback?code=temp_manifest_code_77&state=${encodeURIComponent(csrfState)}`,
      { redirect: 'manual' },
    );
    assert.equal(replayCb.status, 403);
    assert.equal(manifestConversionsCalled, 1);

    // Verify GET /api/connectors/status leaks ZERO raw secrets!
    const statusRes = await fetch(`${hub.url}/api/connectors/status`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(statusRes.status, 200);
    const statusText = await statusRes.text();
    assert.equal(statusText.includes('PRIVATE KEY'), false);
    assert.equal(statusText.includes('whsec_manifest_secret_12345'), false);
    assert.equal(statusText.includes('gh_client_secret_xyz987'), false);
    assert.equal(statusText.includes(expectedGhsToken), false);

    const statusJson = JSON.parse(statusText) as {
      github: {
        connected: boolean;
        identityLabel: string;
        allowedRepos: string[];
        gitAuthor: { name: string; email: string };
      };
    };
    assert.equal(statusJson.github.connected, true);
    assert.equal(statusJson.github.identityLabel, 'acme-hi0[bot]');
    assert.deepEqual(statusJson.github.allowedRepos, ['acme/webapp']);
    assert.deepEqual(statusJson.github.gitAuthor, {
      name: 'acme-hi0[bot]',
      email: '424242+acme-hi0[bot]@users.noreply.github.com',
    });

    // Live connection probe
    const testProbe = await fetch(`${hub.url}/api/connectors/github/test`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(testProbe.status, 200);
    const probeJson = (await testProbe.json()) as { ok: boolean; installationsCount: number };
    assert.equal(probeJson.ok, true);
    assert.equal(probeJson.installationsCount, 1);

    // Allowed repo call (`acme/webapp`) mints repo-scoped `ghs_` passing `{ repositories: ['webapp'] }`
    const listPrsRes = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        tool: 'github_list_prs',
        args: { repo: 'acme/webapp' },
      }),
    });
    assert.equal(listPrsRes.status, 200);
    const listPrsData = (await listPrsRes.json()) as {
      ok: boolean;
      result: Array<{ number: number; title: string }>;
    };
    assert.equal(listPrsData.ok, true);
    assert.equal(listPrsData.result.length, 1);
    assert.equal(listPrsData.result[0]?.number, 18);
    assert.deepEqual(mintedTokenRequests, [
      { installationId: '9001', repositories: ['webapp'] },
    ]);

    // Unallowlisted repo (`acme/secret-infra`) MUST fail closed with 403 REPO_NOT_ALLOWLISTED!
    const blockedRepoRes = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        tool: 'github_list_prs',
        args: { repo: 'acme/secret-infra' },
      }),
    });
    assert.equal(blockedRepoRes.status, 403);
    const blockedRepoData = (await blockedRepoRes.json()) as { ok: boolean; code: string };
    assert.equal(blockedRepoData.ok, false);
    assert.equal(blockedRepoData.code, 'REPO_NOT_ALLOWLISTED');
    // Confirm no extra token was minted for `secret-infra`
    assert.equal(mintedTokenRequests.length, 1);

    // Host-side `github_push_branch` requires approval by default (P0-2 hardening);
    // once approved via policy (or Needs You grant), it leaves `/workspace/.git/config` untouched and cleans up ephemeral askpass
    const pushNeedsApprovalRes = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        tool: 'github_push_branch',
        args: { repo: 'acme/webapp', branch: 'hi0/fix-42' },
      }),
    });
    assert.equal(pushNeedsApprovalRes.status, 202);
    const pushNeedsApprovalData = (await pushNeedsApprovalRes.json()) as {
      ok: boolean;
      code: string;
      approval: { id: string };
    };
    assert.equal(pushNeedsApprovalData.code, 'APPROVAL_REQUIRED');
    const approvePushRes = await fetch(
      `${hub.url}/api/connectors/approvals/${encodeURIComponent(pushNeedsApprovalData.approval.id)}/decide`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    assert.equal(approvePushRes.status, 200);

    const pushRes = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        tool: 'github_push_branch',
        args: { repo: 'acme/webapp', branch: 'hi0/fix-42' },
      }),
    });
    assert.equal(pushRes.status, 200);
    const pushData = (await pushRes.json()) as {
      ok: boolean;
      result: { output: string; gitAuthor: { name: string } };
    };
    assert.equal(pushData.ok, true);
    assert.equal(pushData.result.gitAuthor.name, 'acme-hi0[bot]');
    assert.equal(pushData.result.output.includes(expectedGhsToken), false, 'ghs_ token must be scrubbed from output');
    assert.equal(recordedGitPushes.length, 1);
    assert.equal(recordedGitPushes[0]?.hadTokenInEnv, true);
    assert.equal(existsSync(recordedGitPushes[0]!.askPassPath), false, 'Ephemeral askpass script must be deleted in finally');
    assert.equal(readFileSync(join(gitConfigDir, 'config'), 'utf8'), initialGitConfig);

    // Conditional ETag poller: 1st poll -> 200 (cost 1), 2nd poll -> 304 Not Modified (cost 0)
    const poll1 = await fetch(`${hub.url}/api/connectors/github/poll`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(poll1.status, 200);
    const poll1Data = (await poll1.json()) as {
      status: number;
      modified: boolean;
      rateLimitCost: number;
      items: unknown[];
    };
    assert.equal(poll1Data.status, 200);
    assert.equal(poll1Data.modified, true);
    assert.equal(poll1Data.rateLimitCost, 1);
    assert.equal(poll1Data.items.length, 1);

    const poll2 = await fetch(`${hub.url}/api/connectors/github/poll`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(poll2.status, 200);
    const poll2Data = (await poll2.json()) as {
      status: number;
      modified: boolean;
      rateLimitCost: number;
      items: unknown[];
    };
    assert.equal(poll2Data.status, 304);
    assert.equal(poll2Data.modified, false);
    assert.equal(poll2Data.rateLimitCost, 0);
    assert.equal(poll2Data.items.length, 0);
    assert.equal(notificationsHits, 2);
  });

  it('connects Slack Socket Mode outbound WSS, immediately ACKs envelopes, ignores bot self-messages, and completes @Hi0 thread reply roundtrip', async () => {
    const dataDir = makeTempDir('slack-data');
    const workspaceDir = makeTempDir('slack-ws');

    const testXapp = 'xapp-1-A0011223344-1766000000000-0123456789abcdef0123456789abcdef';
    const testXoxb = ['xoxb', '998877665544', '112233445566', 'ZyXwVuTsRqPoNmLkJiHgFeDc'].join('-');

    const ackedEnvelopes: string[] = [];
    const postedSlackMessages: Array<{ channel: string; thread_ts?: string; text: string }> = [];
    let activeSlackClientSocket: WsSocket | null = null;
    let clientConnectedResolve!: () => void;
    const clientConnectedPromise = new Promise<void>((resolve) => {
      clientConnectedResolve = resolve;
    });
    let replyPostedResolve!: () => void;
    const replyPostedPromise = new Promise<void>((resolve) => {
      replyPostedResolve = resolve;
    });

    const wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (socket) => {
      activeSlackClientSocket = socket;
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { envelope_id?: string };
        if (msg.envelope_id) {
          ackedEnvelopes.push(msg.envelope_id);
        }
      });
      clientConnectedResolve();
    });

    const mockSlack = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const auth = req.headers.authorization ?? '';

      if (req.method === 'POST' && url.pathname === '/auth.test') {
        assert.equal(auth, `Bearer ${testXoxb}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            user: 'Hi0',
            user_id: 'U00HI0AGENT',
            team: 'Hi0 Lab',
            team_id: 'T00HI0LAB',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/apps.connections.open') {
        assert.equal(auth, `Bearer ${testXapp}`);
        const addr = mockSlack.server.address();
        assert.ok(addr && typeof addr === 'object');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            url: `ws://127.0.0.1:${addr.port}/link`,
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/chat.postMessage') {
        assert.equal(auth, `Bearer ${testXoxb}`);
        const body = await readReqJson(req);
        postedSlackMessages.push({
          channel: String(body.channel ?? ''),
          ...(typeof body.thread_ts === 'string' ? { thread_ts: body.thread_ts } : {}),
          text: String(body.text ?? ''),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            channel: body.channel,
            ts: '1766150099.000200',
          }),
        );
        replyPostedResolve();
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });

    mockSlack.server.on('upgrade', (request, socket, head) => {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    });
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          wss.close(() => resolve());
        }),
    );

    // Verify 1-click Slack Manifest URL generator
    const manifestBuilt = buildSlackManifestUrl({ botDisplayName: 'Hi0' });
    assert.ok(manifestBuilt.manifestUrl.startsWith('https://api.slack.com/apps?new_app=1&manifest_yaml='));
    assert.ok(manifestBuilt.manifestYaml.includes('socket_mode_enabled: true'));
    assert.ok(manifestBuilt.manifestYaml.includes('assistant_view:'));
    assert.ok(manifestBuilt.manifestYaml.includes('app_mentions:read'));
    assert.ok(manifestBuilt.manifestYaml.includes('chat:write'));
    assert.ok(manifestBuilt.manifestYaml.includes('channels:history'));
    assert.ok(manifestBuilt.manifestYaml.includes('im:history'));
    assert.ok(manifestBuilt.manifestYaml.includes('files:write'));

    const receivedTasks: Array<{
      connector: string;
      channel: string;
      threadTs: string;
      user: string;
      text: string;
    }> = [];

    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
      connectorOptions: {
        masterKey: 'test-slack-master-key-0123456789abcdef',
        slackApiBase: mockSlack.baseUrl,
        onSlackInboundTask: async (task) => {
          receivedTasks.push({
            connector: task.connector,
            channel: task.channel,
            threadTs: task.threadTs,
            user: task.user,
            text: task.text,
          });
          return {
            replyText: `Completed task for <@${task.user}>: ${task.text}`,
          };
        },
      },
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    const saveRes = await fetch(`${hub.url}/api/connectors/slack/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        xappToken: testXapp,
        xoxbToken: testXoxb,
      }),
    });
    assert.equal(saveRes.status, 200);
    await clientConnectedPromise;
    assert.ok(activeSlackClientSocket, 'Outbound Socket Mode WebSocket should connect to mock Slack WSS');

    // Confirm zero raw Slack tokens leak in GET /api/connectors/status
    const statusRes = await fetch(`${hub.url}/api/connectors/status`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    const statusRaw = await statusRes.text();
    assert.equal(statusRaw.includes(testXapp), false);
    assert.equal(statusRaw.includes(testXoxb), false);
    const statusData = JSON.parse(statusRaw) as {
      slack: { connected: boolean; socketConnected: boolean; identityLabel: string };
    };
    assert.equal(statusData.slack.connected, true);
    assert.equal(statusData.slack.socketConnected, true);
    assert.equal(statusData.slack.identityLabel, '@Hi0');

    // 1. Send a bot self-message envelope -> must be ACKed immediately, but NEVER trigger onInboundTask!
    const slackSocket = activeSlackClientSocket as WsSocket | null;
    assert.ok(slackSocket, 'Expected Slack Socket Mode client to connect');
    slackSocket.send(
      JSON.stringify({
        envelope_id: 'env_bot_self_1',
        type: 'events_api',
        payload: {
          event_id: 'EvSelf1',
          event: {
            type: 'message',
            bot_id: 'B00HI0',
            user: 'U00HI0AGENT',
            channel: 'C01ENG',
            ts: '1766150010.000100',
            text: 'I am the bot speaking',
          },
        },
      }),
    );

    // 2. Send a real human `@Hi0` mention + a duplicate retry of the same envelope
    const mentionFrame = JSON.stringify({
      envelope_id: 'env_human_mention_1',
      type: 'events_api',
      payload: {
        team_id: 'T00HI0LAB',
        event_id: 'EvMention1',
        event: {
          type: 'app_mention',
          user: 'U88ALICE',
          channel: 'C01ENG',
          ts: '1766150020.000500',
          text: '<@U00HI0AGENT> summarize latest staging build',
        },
      },
    });
    slackSocket.send(mentionFrame);
    slackSocket.send(mentionFrame);

    await replyPostedPromise;

    assert.equal(ackedEnvelopes.includes('env_bot_self_1'), true);
    assert.equal(
      ackedEnvelopes.filter((id) => id === 'env_human_mention_1').length,
      2,
      'Every Socket Mode delivery (including retries) must be ACKed immediately',
    );
    assert.equal(
      receivedTasks.length,
      1,
      'Deduplicated inbound task handler must fire once and ignore bot self-messages',
    );
    assert.deepEqual(receivedTasks[0], {
      connector: 'slack',
      channel: 'C01ENG',
      threadTs: '1766150020.000500',
      user: 'U88ALICE',
      text: 'summarize latest staging build',
    });
    assert.deepEqual(postedSlackMessages, [
      {
        channel: 'C01ENG',
        thread_ts: '1766150020.000500',
        text: 'Completed task for <@U88ALICE>: summarize latest staging build',
      },
    ]);
  });

  it('ranks tools via local BM25 and invalidates SHA-256 argument-hash approvals whenever any argument mutates', async () => {
    const dataDir = makeTempDir('bm25-approval');
    const workspaceDir = makeTempDir('bm25-ws');
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const mergedPrNumbers: number[] = [];
    const mockGitHub = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const auth = req.headers.authorization ?? '';

      if (req.method === 'GET' && url.pathname === '/app/installations') {
        verifyRs256Jwt(auth.replace(/^Bearer\s+/i, ''), publicKey);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ id: 701, account: { login: 'acme' } }]));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/app/installations/701/access_tokens') {
        verifyRs256Jwt(auth.replace(/^Bearer\s+/i, ''), publicKey);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            token: 'ghs_ApprovalTestToken1234567890abcdefghij',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
        );
        return;
      }

      const mergeMatch = url.pathname.match(/^\/repos\/acme\/webapp\/pulls\/(\d+)\/merge$/);
      if (req.method === 'PUT' && mergeMatch) {
        const prNum = Number(mergeMatch[1]);
        mergedPrNumbers.push(prNum);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ merged: true, sha: `sha_${prNum}` }));
        return;
      }

      res.writeHead(404).end();
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
      connectorOptions: {
        masterKey: 'test-bm25-master-key-0123456789abcdef',
        githubApiBase: mockGitHub.baseUrl,
      },
    });
    closers.push(() => hub.close());

    // Confirm ManagedAgentHost automatically exposes `connector_search_tools` & `connector_call`
    const registeredAgentToolNames = hub.managedAgentHost.tools.map((t) => t.name);
    assert.equal(registeredAgentToolNames.includes('connector_search_tools'), true);
    assert.equal(registeredAgentToolNames.includes('connector_call'), true);

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Configure GitHub App in vault
    const cfgRes = await fetch(`${hub.url}/api/connectors/github/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        appId: 505,
        appSlug: 'acme-hi0',
        pem: privateKey,
        allowedRepos: ['acme/webapp'],
      }),
    });
    assert.equal(cfgRes.status, 200);

    // 1. Local BM25 search ranking verification
    const searchMerge = await fetch(`${hub.url}/api/connectors/tools/search`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ query: 'merge pull request squash', limit: 3 }),
    });
    const searchMergeJson = (await searchMerge.json()) as {
      ok: boolean;
      tools: Array<{ name: string; requiresApproval: boolean; score: number }>;
    };
    assert.equal(searchMergeJson.ok, true);
    assert.equal(searchMergeJson.tools[0]?.name, 'github_merge_pr');
    assert.equal(searchMergeJson.tools[0]?.requiresApproval, true);

    const searchSlack = await fetch(`${hub.url}/api/connectors/tools/search`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ query: 'read slack thread conversation', limit: 3 }),
    });
    const searchSlackJson = (await searchSlack.json()) as {
      ok: boolean;
      tools: Array<{ name: string }>;
    };
    assert.equal(searchSlackJson.tools[0]?.name, 'slack_read_thread');

    // 2. Deterministic canonicalJson & SHA-256 argument hash check
    assert.equal(
      canonicalJson({ b: 2, a: 1, nested: { z: true, y: false } }),
      '{"a":1,"b":2,"nested":{"y":false,"z":true}}',
    );
    const expectedHash42 = computeConnectorApprovalHash('github', 'github_merge_pr', {
      mergeMethod: 'squash',
      pullNumber: 42,
      repo: 'acme/webapp',
    });
    const reorderedHash42 = computeConnectorApprovalHash('github', 'github_merge_pr', {
      repo: 'acme/webapp',
      pullNumber: 42,
      mergeMethod: 'squash',
    });
    assert.equal(expectedHash42, reorderedHash42);

    // 3. Call `github_merge_pr` for PR #42 -> pauses with 202 APPROVAL_REQUIRED
    const callPr42 = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'sess_1',
        tool: 'github_merge_pr',
        args: { repo: 'acme/webapp', pullNumber: 42, mergeMethod: 'squash' },
      }),
    });
    assert.equal(callPr42.status, 202);
    const callPr42Data = (await callPr42.json()) as {
      ok: boolean;
      code: string;
      approval: { id: string; argHash: string; status: string };
    };
    assert.equal(callPr42Data.ok, false);
    assert.equal(callPr42Data.code, 'APPROVAL_REQUIRED');
    assert.equal(callPr42Data.approval.argHash, expectedHash42);
    assert.equal(mergedPrNumbers.length, 0);

    // Approve PR #42 via `/api/connectors/approvals/:id/decide`
    const decide42 = await fetch(
      `${hub.url}/api/connectors/approvals/${encodeURIComponent(callPr42Data.approval.id)}/decide`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    assert.equal(decide42.status, 200);

    // 4. Mutate EVEN 1 ARGUMENT (`pullNumber: 43` instead of `42`) -> MUST invalidate PR #42 approval and pause again!
    const callPr43Mutated = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'sess_1',
        tool: 'github_merge_pr',
        args: { repo: 'acme/webapp', pullNumber: 43, mergeMethod: 'squash' },
      }),
    });
    assert.equal(callPr43Mutated.status, 202);
    const callPr43Data = (await callPr43Mutated.json()) as {
      code: string;
      approval: { id: string; argHash: string };
    };
    assert.equal(callPr43Data.code, 'APPROVAL_REQUIRED');
    assert.notEqual(callPr43Data.approval.argHash, expectedHash42);
    assert.equal(mergedPrNumbers.length, 0);

    // Verify prior PR #42 approval was invalidated on argument mutation
    const ledgerRes = await fetch(`${hub.url}/api/connectors/approvals`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    const ledgerJson = (await ledgerRes.json()) as {
      approvals: Array<{ id: string; status: string }>;
    };
    const oldItem = ledgerJson.approvals.find((a) => a.id === callPr42Data.approval.id);
    assert.equal(oldItem?.status, 'invalidated');

    // 5. Approve PR #43 and execute with matching exact arguments -> succeeds (200) and consumes grant!
    const decide43 = await fetch(
      `${hub.url}/api/connectors/approvals/${encodeURIComponent(callPr43Data.approval.id)}/decide`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    assert.equal(decide43.status, 200);

    const executePr43 = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'sess_1',
        tool: 'github_merge_pr',
        args: { repo: 'acme/webapp', pullNumber: 43, mergeMethod: 'squash' },
      }),
    });
    assert.equal(executePr43.status, 200);
    const executePr43Data = (await executePr43.json()) as {
      ok: boolean;
      result: { merged: boolean; sha: string };
    };
    assert.equal(executePr43Data.ok, true);
    assert.equal(executePr43Data.result.merged, true);
    assert.deepEqual(mergedPrNumbers, [43]);

    // Single-use consumption check: re-invoking PR #43 without new approval requires fresh consent
    const replayPr43 = await fetch(`${hub.url}/api/connectors/tools/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'sess_1',
        tool: 'github_merge_pr',
        args: { repo: 'acme/webapp', pullNumber: 43, mergeMethod: 'squash' },
      }),
    });
    assert.equal(replayPr43.status, 202);
  });

  it('wires Slack @Hi0 inbound mentions directly into ManagedAgentHost sessions with stateless thread routing and live connector_call approval pause/resume', async () => {
    const dataDir = makeTempDir('slack-managed-bridge');
    const workspaceDir = makeTempDir('slack-managed-ws');
    const testXapp = 'xapp-1-A7788990011-1766000000000-abcdefabcdefabcdefabcdefabcdef12';
    const testXoxb = ['xoxb', '778899001122', '334455667788', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-');

    let activeSocket: WsSocket | null = null;
    let socketReadyResolve!: () => void;
    const socketReady = new Promise<void>((resolve) => {
      socketReadyResolve = resolve;
    });
    const threadReplies: Array<{ channel: string; thread_ts?: string; text: string }> = [];
    let replyDoneResolve!: () => void;
    const replyDone = new Promise<void>((resolve) => {
      replyDoneResolve = resolve;
    });

    const wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (socket) => {
      activeSocket = socket;
      socketReadyResolve();
    });

    const mockSlack = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/auth.test') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, user: 'Hi0', user_id: 'U00HI0BOT', team: 'BridgeTeam' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/apps.connections.open') {
        const addr = mockSlack.server.address();
        assert.ok(addr && typeof addr === 'object');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${addr.port}/link` }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/chat.postMessage') {
        const body = await readReqJson(req);
        threadReplies.push({
          channel: String(body.channel ?? ''),
          ...(typeof body.thread_ts === 'string' ? { thread_ts: body.thread_ts } : {}),
          text: String(body.text ?? ''),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: body.channel, ts: '1766159999.000100' }));
        if (String(body.text ?? '').includes('Managed session reply')) {
          replyDoneResolve();
        }
        return;
      }
      res.writeHead(404).end();
    });

    mockSlack.server.on('upgrade', (request, socket, head) => {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    });
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          wss.close(() => resolve());
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          const lastLine = ctx.text.split('\n').pop() ?? '';
          ctx.emitTextDelta(`Managed session reply for: ${lastLine}`);
          return { text: `Managed session reply for: ${lastLine}` };
        },
      },
      connectorOptions: {
        masterKey: 'test-bridge-master-key-0123456789abcdef',
        slackApiBase: mockSlack.baseUrl,
      },
    });
    closers.push(() => hub.close());

    // Configure an active Managed Agent provider so `host.isConfigured() === true`
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-api03-testkey1234567890abcdef',
      model: 'claude-sonnet-4-6',
      setActive: true,
    });

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    const saveSlack = await fetch(`${hub.url}/api/connectors/slack/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ xappToken: testXapp, xoxbToken: testXoxb }),
    });
    assert.equal(saveSlack.status, 200);
    await socketReady;

    // Push inbound @Hi0 mention over Socket Mode -> triggers ManagedAgentHost session -> replies in thread!
    activeSocket!.send(
      JSON.stringify({
        envelope_id: 'env_managed_1',
        type: 'events_api',
        payload: {
          event_id: 'EvManaged1',
          event: {
            type: 'app_mention',
            user: 'U55BOB',
            channel: 'C77OPS',
            ts: '1766155555.000777',
            text: '<@U00HI0BOT> run deployment check',
          },
        },
      }),
    );

    await replyDone;
    assert.equal(threadReplies.length, 1);
    assert.equal(threadReplies[0]?.channel, 'C77OPS');
    assert.equal(threadReplies[0]?.thread_ts, '1766155555.000777');
    assert.match(threadReplies[0]?.text ?? '', /Managed session reply for: run deployment check/);

    // Also test live `connector_call` FxAgentHostTool pause-and-resume with `waitForApproval: true`
    const callTool = hub.managedAgentHost.tools.find((t) => t.name === 'connector_call');
    assert.ok(callTool);

    let pendingResolved = false;
    const unsub = hub.connectors.broker.approvals.subscribe((items) => {
      const pending = items.find((i) => i.status === 'pending' && i.tool === 'slack_post_uninvited_channel');
      if (pending && !pendingResolved) {
        pendingResolved = true;
        setTimeout(() => {
          hub.connectors.broker.approvals.decide(pending.id, 'approve');
        }, 15);
      }
    });

    try {
      const fxResult = await callTool.execute(
        {
          tool: 'slack_post_uninvited_channel',
          args: { channel: 'C99UNINVITED', text: 'Approved announcement from Hi0' },
          waitForApproval: true,
        },
        {
          sessionId: 'sess_fx_live',
          callId: 'call_1',
          signal: new AbortController().signal,
        } as never,
      );
      const parsedFx =
        typeof fxResult === 'string'
          ? JSON.parse(fxResult)
          : JSON.parse((fxResult as { text: string }).text);
      assert.equal(parsedFx.ok, true);
      assert.equal(
        threadReplies.some(
          (m) => m.channel === 'C99UNINVITED' && m.text === 'Approved announcement from Hi0',
        ),
        true,
      );
    } finally {
      unsub();
    }
  });

  it('Slack and Telegram inbound task handlers call lightweight isConfigured() instead of getStatus()', async () => {
    const dataDir = makeTempDir('connectors-is-configured-data');
    const workspaceDir = makeTempDir('connectors-is-configured-ws');
    const testXapp = 'xapp-1-A7788990022-1766000000000-abcdefabcdefabcdefabcdefabcdef34';
    const testXoxb = ['xoxb', '778899001133', '334455667799', 'ZyXwVuTsRqPoNmLkJiHgFeDc'].join('-');
    const botToken = '123456789:AAH_test_token_for_is_configured_spy_01';

    let activeSocket: WsSocket | null = null;
    let socketReadyResolve!: () => void;
    const socketReady = new Promise<void>((resolve) => {
      socketReadyResolve = resolve;
    });

    const slackReplies: Array<{ channel: string; thread_ts?: string; text: string }> = [];
    let slackReplyWaiter: ((text: string) => void) | null = null;
    const waitForSlackReply = (substring: string) =>
      new Promise<void>((resolve) => {
        if (slackReplies.some((m) => m.text.includes(substring))) {
          resolve();
          return;
        }
        slackReplyWaiter = (text: string) => {
          if (text.includes(substring)) {
            slackReplyWaiter = null;
            resolve();
          }
        };
      });

    const wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (socket) => {
      activeSocket = socket;
      socketReadyResolve();
    });

    const mockSlack = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/auth.test') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, user: 'Hi0', user_id: 'U00HI0BOT', team: 'SpyTeam' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/apps.connections.open') {
        const addr = mockSlack.server.address();
        assert.ok(addr && typeof addr === 'object');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${addr.port}/link` }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/chat.postMessage') {
        const body = await readReqJson(req);
        const text = String(body.text ?? '');
        slackReplies.push({
          channel: String(body.channel ?? ''),
          ...(typeof body.thread_ts === 'string' ? { thread_ts: body.thread_ts } : {}),
          text,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: body.channel, ts: '1766160000.000100' }));
        slackReplyWaiter?.(text);
        return;
      }
      res.writeHead(404).end();
    });

    mockSlack.server.on('upgrade', (request, socket, head) => {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    });
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          wss.close(() => resolve());
        }),
    );

    const tgUpdates: Array<Record<string, unknown>> = [];
    const tgReplies: Array<{ chat_id: string; text: string }> = [];
    let tgReplyWaiter: ((text: string) => void) | null = null;
    const waitForTgReply = (substring: string) =>
      new Promise<void>((resolve) => {
        if (tgReplies.some((m) => m.text.includes(substring))) {
          resolve();
          return;
        }
        tgReplyWaiter = (text: string) => {
          if (text.includes(substring)) {
            tgReplyWaiter = null;
            resolve();
          }
        };
      });

    const mockTelegram = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === `/bot${botToken}/getMe`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: 9911223355, is_bot: true, username: 'hi0_spy_bot' },
          }),
        );
        return;
      }
      if (url.pathname === `/bot${botToken}/getUpdates`) {
        const body = await readReqJson(req);
        const offset = Number(body.offset ?? 0);
        const batch = tgUpdates.filter((u) => Number(u.update_id) >= offset);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: batch }));
        return;
      }
      if (url.pathname === `/bot${botToken}/sendMessage`) {
        const body = await readReqJson(req);
        const text = String(body.text ?? '');
        tgReplies.push({ chat_id: String(body.chat_id ?? ''), text });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 901 } }));
        tgReplyWaiter?.(text);
        return;
      }
      res.writeHead(404).end();
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: dataDir,
      workspaceDir,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          const lastLine = ctx.text.split('\n').pop() ?? '';
          ctx.emitTextDelta(`Spy reply for: ${lastLine}`);
          return { text: `Spy reply for: ${lastLine}` };
        },
      },
      connectorOptions: {
        masterKey: 'test-spy-master-key-0123456789abcdef',
        slackApiBase: mockSlack.baseUrl,
        telegramApiBase: mockTelegram.baseUrl,
        telegramPollTimeoutSec: 0,
      },
    });
    closers.push(() => hub.close());

    const origGetStatus = hub.managedAgentHost.getStatus.bind(hub.managedAgentHost);
    const origIsConfigured = hub.managedAgentHost.isConfigured.bind(hub.managedAgentHost);
    let getStatusCalls = 0;
    let isConfiguredCalls = 0;
    let forceUnconfigured = true;

    hub.managedAgentHost.getStatus = () => {
      getStatusCalls += 1;
      return origGetStatus();
    };
    hub.managedAgentHost.isConfigured = () => {
      isConfiguredCalls += 1;
      return forceUnconfigured ? false : origIsConfigured();
    };

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Connect Slack and Telegram
    const saveSlack = await fetch(`${hub.url}/api/connectors/slack/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ xappToken: testXapp, xoxbToken: testXoxb }),
    });
    assert.equal(saveSlack.status, 200);
    await socketReady;

    await hub.connectors.telegram.connect({
      botToken,
      startPolling: false,
    });
    const pairing = hub.connectors.telegram.startPairing();
    tgUpdates.push({
      update_id: 100,
      message: {
        message_id: 10,
        from: { id: 555000111, is_bot: false, username: 'alice' },
        chat: { id: 555000111, type: 'private' },
        text: `/pair ${pairing.code}`,
      },
    });
    await hub.connectors.telegram.pollUpdatesOnce({ timeoutSec: 0 });

    // 1. Unconfigured Slack inbound task -> calls isConfigured(), never getStatus()
    isConfiguredCalls = 0;
    getStatusCalls = 0;
    const slackUnconfiguredDone = waitForSlackReply('no active model provider configured');
    activeSocket!.send(
      JSON.stringify({
        envelope_id: 'env_spy_unconf_1',
        type: 'events_api',
        payload: {
          event_id: 'EvSpyUnconf1',
          event: {
            type: 'app_mention',
            user: 'U55BOB',
            channel: 'C77SPY',
            ts: '1766160001.000100',
            text: '<@U00HI0BOT> hello unconfigured',
          },
        },
      }),
    );
    await slackUnconfiguredDone;
    assert.equal(isConfiguredCalls, 1);
    assert.equal(getStatusCalls, 0);

    // 2. Unconfigured Telegram inbound task -> calls isConfigured(), never getStatus()
    isConfiguredCalls = 0;
    getStatusCalls = 0;
    const tgUnconfiguredDone = waitForTgReply('no active model provider configured');
    tgUpdates.push({
      update_id: 101,
      message: {
        message_id: 11,
        from: { id: 555000111, is_bot: false, username: 'alice' },
        chat: { id: 555000111, type: 'private' },
        text: 'hello tg unconfigured',
      },
    });
    await hub.connectors.telegram.pollUpdatesOnce({ timeoutSec: 0 });
    await tgUnconfiguredDone;
    assert.equal(isConfiguredCalls, 1);
    assert.equal(getStatusCalls, 0);

    // 3. Configure provider, then verify both Slack and Telegram configured paths use isConfigured() only
    forceUnconfigured = false;
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-api03-spytestkey1234567890abcdef',
      model: 'claude-sonnet-4-6',
      setActive: true,
    });

    isConfiguredCalls = 0;
    getStatusCalls = 0;
    const slackConfiguredDone = waitForSlackReply('Spy reply for: hello configured');
    activeSocket!.send(
      JSON.stringify({
        envelope_id: 'env_spy_conf_2',
        type: 'events_api',
        payload: {
          event_id: 'EvSpyConf2',
          event: {
            type: 'app_mention',
            user: 'U55BOB',
            channel: 'C77SPY',
            ts: '1766160002.000200',
            text: '<@U00HI0BOT> hello configured',
          },
        },
      }),
    );
    await slackConfiguredDone;
    assert.equal(isConfiguredCalls, 1);
    assert.equal(getStatusCalls, 0);

    isConfiguredCalls = 0;
    getStatusCalls = 0;
    const tgConfiguredDone = waitForTgReply('Spy reply for: hello tg configured');
    tgUpdates.push({
      update_id: 102,
      message: {
        message_id: 12,
        from: { id: 555000111, is_bot: false, username: 'alice' },
        chat: { id: 555000111, type: 'private' },
        text: 'hello tg configured',
      },
    });
    await hub.connectors.telegram.pollUpdatesOnce({ timeoutSec: 0 });
    await tgConfiguredDone;
    assert.equal(isConfiguredCalls, 1);
    assert.equal(getStatusCalls, 0);
  });

  it('awaits host.awaitSecretStoreRefresh before checking isConfigured() on Slack and Telegram inbound messages', async () => {
    const dataDir = makeTempDir('connectors-refresh-wait-data');
    const workspaceDir = makeTempDir('connectors-refresh-wait-ws');

    const testXapp = 'xapp-1-A0987654321-1760000000000-refreshwait00000000000000000001';
    const testXoxb = 'xoxb-9876543210-1760000000000-refreshwaitBotToken000001';
    const botToken = '123456789:RefreshWaitBotToken_abcdef1234567890';

    const slackReplies: Array<{ channel: string; text: string }> = [];
    const tgReplies: Array<{ chat_id: number; text: string }> = [];
    const tgUpdates: Array<Record<string, unknown>> = [];

    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const wsAddr = wss.address();
    assert.ok(wsAddr && typeof wsAddr === 'object');
    const wsUrl = `ws://127.0.0.1:${wsAddr.port}`;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) {
            client.terminate();
          }
          wss.close(() => resolve());
        }),
    );

    let activeSocket: WsSocket | null = null;
    const socketReady = new Promise<void>((resolve) => {
      wss.on('connection', (socket) => {
        activeSocket = socket;
        socket.send(JSON.stringify({ type: 'hello', num_connections: 1 }));
        resolve();
      });
    });

    const waitForSlackReply = (substring: string) =>
      new Promise<void>((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
          done = true;
          reject(new Error(`Timed out waiting for Slack reply containing "${substring}"`));
        }, 5_000);
        const check = () => {
          if (done) return;
          if (slackReplies.some((m) => m.text.includes(substring))) {
            done = true;
            clearTimeout(timer);
            resolve();
            return;
          }
          setTimeout(check, 15);
        };
        check();
      });

    const waitForTgReply = (substring: string) =>
      new Promise<void>((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
          done = true;
          reject(new Error(`Timed out waiting for Telegram reply containing "${substring}"`));
        }, 5_000);
        const check = () => {
          if (done) return;
          if (tgReplies.some((m) => m.text.includes(substring))) {
            done = true;
            clearTimeout(timer);
            resolve();
            return;
          }
          setTimeout(check, 15);
        };
        check();
      });

    const { baseUrl: slackApiBase } = await startLocalHttpServer(async (req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/apps.connections.open') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, url: wsUrl }));
        return;
      }
      if (path === '/auth.test') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            team: 'RefreshTeam',
            team_id: 'T77REF',
            user: 'hi0-bot',
            user_id: 'U00HI0BOT',
            bot_id: 'B00HI0BOT',
          }),
        );
        return;
      }
      if (path === '/chat.postMessage') {
        const body = await readReqJson(req);
        slackReplies.push({
          channel: String(body.channel ?? ''),
          text: String(body.text ?? ''),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ts: `${Date.now()}.000100` }));
        return;
      }
      res.writeHead(404).end();
    });

    const { baseUrl: tgApiBase } = await startLocalHttpServer(async (req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (path.endsWith('/getMe')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { id: 999002, is_bot: true, username: 'hi0_ref_bot' } }));
        return;
      }
      if (path.endsWith('/getUpdates')) {
        const batch = tgUpdates.splice(0, tgUpdates.length);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: batch }));
        return;
      }
      if (path.endsWith('/sendMessage')) {
        const body = await readReqJson(req);
        tgReplies.push({
          chat_id: Number(body.chat_id ?? 0),
          text: String(body.text ?? ''),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: tgReplies.length } }));
        return;
      }
      res.writeHead(404).end();
    });

    const hub = await createHubServer({
      baseDataDir: dataDir,
      workspaceDir,
      port: 0,
      hostBrowser: null,
      vm: {
        status: async () => makeMockVmStatus(workspaceDir),
      } as never,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          const lastLine = ctx.text.split('\n').pop() ?? '';
          ctx.emitTextDelta(`Refreshed reply: ${lastLine}`);
          return { text: `Refreshed reply: ${lastLine}` };
        },
      },
      connectorOptions: {
        masterKey: 'test-refresh-master-key-0123456789abcdef',
        slackApiBase,
        telegramApiBase: tgApiBase,
        telegramPollTimeoutSec: 0,
      },
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-api03-refreshwait1234567890abcdef',
      model: 'claude-sonnet-4-6',
      setActive: true,
    });

    // Simulate an unready vault that transitions to configured once awaitSecretStoreRefresh() resolves
    const origIsConfigured = hub.managedAgentHost.isConfigured.bind(hub.managedAgentHost);
    let simulatedReady = false;
    let refreshAwaitCount = 0;
    hub.managedAgentHost.isConfigured = () => (simulatedReady ? origIsConfigured() : false);
    hub.managedAgentHost.awaitSecretStoreRefresh = async () => {
      refreshAwaitCount += 1;
      await new Promise((r) => setTimeout(r, 30));
      simulatedReady = true;
    };

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    const saveSlack = await fetch(`${hub.url}/api/connectors/slack/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ xappToken: testXapp, xoxbToken: testXoxb }),
    });
    assert.equal(saveSlack.status, 200);
    await socketReady;

    await hub.connectors.telegram.connect({ botToken, startPolling: false });
    const pairing = hub.connectors.telegram.startPairing();
    tgUpdates.push({
      update_id: 200,
      message: {
        message_id: 20,
        from: { id: 555000222, is_bot: false, username: 'bob' },
        chat: { id: 555000222, type: 'private' },
        text: `/pair ${pairing.code}`,
      },
    });
    await hub.connectors.telegram.pollUpdatesOnce({ timeoutSec: 0 });

    // Slack inbound arrives while simulatedReady is false -> awaits refresh -> succeeds!
    const slackDone = waitForSlackReply('Refreshed reply: hello after refresh');
    activeSocket!.send(
      JSON.stringify({
        envelope_id: 'env_ref_wait_1',
        type: 'events_api',
        payload: {
          event_id: 'EvRefWait1',
          event: {
            type: 'app_mention',
            user: 'U55BOB',
            channel: 'C77REF',
            ts: '1766160010.000100',
            text: '<@U00HI0BOT> hello after refresh',
          },
        },
      }),
    );
    await slackDone;
    assert.equal(refreshAwaitCount, 1);

    // Reset simulatedReady for Telegram inbound -> awaits refresh -> succeeds!
    simulatedReady = false;
    const tgDone = waitForTgReply('Refreshed reply: hello tg after refresh');
    tgUpdates.push({
      update_id: 201,
      message: {
        message_id: 21,
        from: { id: 555000222, is_bot: false, username: 'bob' },
        chat: { id: 555000222, type: 'private' },
        text: 'hello tg after refresh',
      },
    });
    await hub.connectors.telegram.pollUpdatesOnce({ timeoutSec: 0 });
    await tgDone;
    assert.equal(refreshAwaitCount, 2);
  });
});

