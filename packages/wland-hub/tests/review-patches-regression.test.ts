import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { createHubServer } from '../src/server.js';

function createTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function rawRequest(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('Second-review final-mile patches (PATCH-02, PATCH-03, PATCH-05)', () => {
  it('PATCH-02: POST /api/mcp/clients/:id/install and PUT /api/system/external-agent-access fail closed when confirmWrite is omitted', async () => {
    const { dir, cleanup } = createTempDir('hi0-patch02-');
    try {
      const baseDataDir = join(dir, 'data');
      const hostHomeDir = join(dir, 'home');
      mkdirSync(baseDataDir, { recursive: true });
      mkdirSync(join(hostHomeDir, '.cursor'), { recursive: true });
      mkdirSync(join(hostHomeDir, '.claude'), { recursive: true });

      const hub = await createHubServer({
        port: 0,
        host: '127.0.0.1',
        baseDataDir,
        hostHomeDir,
        hostBrowser: null,
      });
      try {
        const headers = {
          'X-Hi0-Session-Token': hub.sessionToken,
          'Content-Type': 'application/json',
        };

        // Omitting confirmWrite MUST reject with 412 and write 0 bytes to disk
        const omittedInstall = await fetch(`${hub.url}/api/mcp/clients/cursor/install`, {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        });
        assert.equal(omittedInstall.status, 412);
        const omittedJson = (await omittedInstall.json()) as { ok: boolean; code: string };
        assert.equal(omittedJson.ok, false);
        assert.equal(omittedJson.code, 'HOST_MCP_CONFIRMATION_REQUIRED');
        assert.equal(existsSync(join(hostHomeDir, '.cursor', 'mcp.json')), false);

        // PUT /api/system/external-agent-access without confirmWrite: true MUST NOT mutate host configs
        const unconfirmedToggle = await fetch(`${hub.url}/api/system/external-agent-access`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(unconfirmedToggle.status, 200);
        assert.equal(existsSync(join(hostHomeDir, '.cursor', 'mcp.json')), false);
        assert.equal(existsSync(join(hostHomeDir, '.claude.json')), false);

        // Explicit confirmWrite: true provisions detected host configs
        const confirmedToggle = await fetch(`${hub.url}/api/system/external-agent-access`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ enabled: true, confirmWrite: true }),
        });
        assert.equal(confirmedToggle.status, 200);
        assert.equal(existsSync(join(hostHomeDir, '.cursor', 'mcp.json')), true);
      } finally {
        await hub.close();
      }
    } finally {
      cleanup();
    }
  });

  it('PATCH-03: cookie-authenticated devport GET without Origin or Sec-Fetch-Site is rejected with 403 (no hardcoded hasExplicitAuthHeader)', async () => {
    const { dir, cleanup } = createTempDir('hi0-patch03-');
    try {
      const hub = await createHubServer({
        port: 0,
        host: '127.0.0.1',
        baseDataDir: join(dir, 'data'),
        hostHomeDir: join(dir, 'home'),
        hostBrowser: null,
      });
      try {
        // Cookie-only GET with NO Origin and NO Sec-Fetch-Site MUST be blocked with 403
        const blocked = await rawRequest(hub.port, {
          method: 'GET',
          path: '/',
          headers: {
            Host: `5173.devport.localhost:${hub.port}`,
            Cookie: `hi0_devport_auth=${hub.devPortAuthToken}`,
          },
        });
        assert.equal(blocked.status, 403);
        const parsed = JSON.parse(blocked.body) as { code?: string };
        assert.equal(parsed.code, 'MISSING_ORIGIN_OR_FETCH_SITE');

        // Same request WITH Sec-Fetch-Site: same-origin passes the security gate (reaches proxy, not 403)
        const allowedByFetchSite = await rawRequest(hub.port, {
          method: 'GET',
          path: '/',
          headers: {
            Host: `5173.devport.localhost:${hub.port}`,
            Cookie: `hi0_devport_auth=${hub.devPortAuthToken}`,
            'Sec-Fetch-Site': 'same-origin',
          },
        });
        assert.notEqual(allowedByFetchSite.status, 403);
        assert.notEqual(allowedByFetchSite.status, 401);

        // Explicit programmatic auth header (x-hi0-dev-port-token) without Origin/Sec-Fetch-Site also passes the gate
        const allowedByHeader = await rawRequest(hub.port, {
          method: 'GET',
          path: '/',
          headers: {
            Host: `5173.devport.localhost:${hub.port}`,
            'X-Hi0-Dev-Port-Token': hub.devPortAuthToken,
          },
        });
        assert.notEqual(allowedByHeader.status, 403);
        assert.notEqual(allowedByHeader.status, 401);
      } finally {
        await hub.close();
      }
    } finally {
      cleanup();
    }
  });

  it('PATCH-05: ArtifactService.check stamps x-hi0-agent-epoch into inspectOffscreenPageUrl and stale epoch rejects /_api/backend/* with 409', async () => {
    const { dir, cleanup } = createTempDir('hi0-patch05-epoch-');
    try {
      const arbiter = new InputArbiter();
      const capturedHeaders: Array<Record<string, string> | undefined> = [];
      const service = new ArtifactService({
        getSpaceDir: () => dir,
        getPreviewOrigin: () => 'http://127.0.0.1:19876',
        getTheme: () => 'dark',
        epochFence: arbiter,
        isContainerOnline: () => true,
        execInContainer: async () => ({ exitCode: 0, stdout: 'HI0_PORT_FREE', stderr: '' }),
        inspectOffscreenPageUrl: async (_url, opts) => {
          capturedHeaders.push(opts?.extraHeaders);
          return {
            ok: true,
            exceptions: [],
            visibleTextLength: 10,
            visualElementCount: 2,
            bodyHeight: 400,
          };
        },
      });
      try {
        const pub = await service.publish({
          title: 'Epoch Check App',
          html: '<!doctype html><html><body><h1>Epoch Check</h1></body></html>',
          capabilities: { backend: { entry: 'server.py', runtime: 'python' } },
          files: { 'server.py': { content: 'print("ok")' } },
          agent: 'hi0-builtin',
        });

        const epochAtCheck = arbiter.getSnapshot().epoch;
        const report = await service.check({ id: pub.artifact.id, mode: 'preview' });
        assert.equal(report.ok, true);
        assert.equal(capturedHeaders.length, 1);
        assert.equal(capturedHeaders[0]?.['x-hi0-agent-epoch'], String(epochAtCheck));

        // Human takes over -> epoch rotates -> replaying captured agent header to /_api/backend/* rejects with 409 STALE_EPOCH
        arbiter.takeover('local-console', { locked: true });
        const pageToken = service.store.mintPageToken(pub.artifact.id);
        const reqUrl = new URL(
          `/a/${pub.artifact.id}/_api/backend/ping?t=${encodeURIComponent(pageToken)}`,
          'http://127.0.0.1:19876',
        );
        let status = 0;
        let payload = '';
        await new Promise<void>((resolveEnd) => {
          const handled = service.http.handleHttp(
            {
              method: 'GET',
              url: `${reqUrl.pathname}${reqUrl.search}`,
              headers: { 'x-hi0-agent-epoch': String(epochAtCheck) },
              on: () => undefined,
              once: () => undefined,
              removeListener: () => undefined,
            } as never,
            {
              writeHead: (code: number) => {
                status = code;
              },
              end: (chunk?: string | Buffer) => {
                payload = chunk ? chunk.toString() : '';
                resolveEnd();
              },
              on: () => undefined,
              once: () => undefined,
              removeListener: () => undefined,
              headersSent: false,
              writableEnded: false,
            } as never,
            reqUrl,
          );
          assert.equal(handled, true);
        });
        assert.equal(status, 409);
        assert.match(payload, /STALE_EPOCH/);
      } finally {
        await service.close();
      }
    } finally {
      cleanup();
    }
  });

  it('PATCH-05: server.ts hubSharedCapabilities.publishLiveHtmlArtifact forwards baseVersion on artifact updates', async () => {
    const { readFileSync } = await import('node:fs');
    const { dirname, resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const serverSrc = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../src/server.ts'),
      'utf8',
    );
    const sharedCapBlockMatch = serverSrc.match(
      /publishLiveHtmlArtifact:\s*async\s*\(\{\s*artifactId,\s*baseVersion,\s*title,\s*html,\s*sessionId\s*\}\)\s*=>\s*\{[\s\S]{0,420}baseVersion/,
    );
    assert.ok(
      sharedCapBlockMatch,
      'hubSharedCapabilities.publishLiveHtmlArtifact must accept and forward baseVersion to artifactServiceRef.publish',
    );
  });
});
