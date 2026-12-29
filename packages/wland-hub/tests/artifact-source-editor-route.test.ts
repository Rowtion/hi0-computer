import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHubServer } from '../src/server.js';

test('POST /api/artifacts supports files/baseVersion/tsxFilename updates, TSX recompilation, 409 conflict, 404 not_found, and 403 readonly enforcement', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-inline-src-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });
  const ownerHeaders = {
    'Content-Type': 'application/json',
    'X-Hi0-Session-Token': hub.sessionToken,
  };

  try {
    // 1. Create a TSX artifact with a custom tsxFilename and auxiliary CSS file
    const createRes = await fetch(`${hub.url}/api/artifacts`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        title: 'Pomodoro Focus Timer',
        tsxFilename: 'Timer.tsx',
        tsx: `import React from 'react';
export default function Timer() {
  return <main><h1>Focus Session</h1></main>;
}`,
        files: {
          'styles.css': 'h1 { color: #8083ff; }',
        },
        agent: 'user',
        openOnStage: false,
      }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as {
      ok: boolean;
      artifact: { id: string };
      version: { n: number; tsxSource?: string };
    };
    assert.equal(created.ok, true);
    assert.equal(created.version.n, 1);
    assert.equal(created.version.tsxSource, 'Timer.tsx');
    const artifactId = created.artifact.id;

    // 2. GET /api/artifacts/<id>/source returns version and files
    const srcRes = await fetch(`${hub.url}/api/artifacts/${artifactId}/source`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(srcRes.status, 200);
    const srcBody = (await srcRes.json()) as {
      ok: boolean;
      version?: number;
      files: Array<{ path: string; content?: string }>;
    };
    assert.equal(srcBody.ok, true);
    assert.equal(srcBody.version, 1);
    assert.ok(srcBody.files.some((f) => f.path === 'Timer.tsx'));
    assert.ok(srcBody.files.some((f) => f.path === 'styles.css'));

    // 3. Edit Timer.tsx via files + baseVersion=1 -> publishes v2 and recompiles index.html
    const updateTsxRes = await fetch(`${hub.url}/api/artifacts`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        id: artifactId,
        baseVersion: 1,
        files: {
          'Timer.tsx': `import React from 'react';
export default function Timer() {
  return <main><h1>Deep Work</h1></main>;
}`,
        },
        agent: 'user',
        openOnStage: false,
      }),
    });
    assert.equal(updateTsxRes.status, 200);
    const updatedTsx = (await updateTsxRes.json()) as {
      ok: boolean;
      version: { n: number };
    };
    assert.equal(updatedTsx.ok, true);
    assert.equal(updatedTsx.version.n, 2);

    const v2SrcRes = await fetch(`${hub.url}/api/artifacts/${artifactId}/source?version=2`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    const v2Src = (await v2SrcRes.json()) as {
      files: Array<{ path: string; content?: string }>;
    };
    const v2Index = v2Src.files.find((f) => f.path === 'index.html');
    assert.ok(v2Index?.content?.includes('Deep Work'), 'index.html should be recompiled from Timer.tsx');

    // 4. Edit auxiliary CSS file -> publishes v3 while preserving Timer.tsx
    const updateCssRes = await fetch(`${hub.url}/api/artifacts`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        id: artifactId,
        baseVersion: 2,
        files: {
          'styles.css': 'h1 { color: #22c55e; }',
        },
        agent: 'user',
        openOnStage: false,
      }),
    });
    assert.equal(updateCssRes.status, 200);
    const updatedCss = (await updateCssRes.json()) as { ok: boolean; version: { n: number } };
    assert.equal(updatedCss.version.n, 3);

    // 5. Saving invalid TSX returns HTTP 400 with compiler diagnostic
    const invalidTsxRes = await fetch(`${hub.url}/api/artifacts`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        id: artifactId,
        baseVersion: 3,
        files: {
          'Timer.tsx': 'export default function Timer() { return <div><span>broken</div>; }',
        },
        agent: 'user',
        openOnStage: false,
      }),
    });
    assert.equal(invalidTsxRes.status, 400);
    const invalidTsxBody = (await invalidTsxRes.json()) as {
      ok: boolean;
      code?: string;
      error?: string;
    };
    assert.equal(invalidTsxBody.ok, false);
    assert.equal(invalidTsxBody.code, 'invalid_content');
    assert.ok(invalidTsxBody.error && invalidTsxBody.error.length > 0);

    // 6. Saving against stale baseVersion returns HTTP 409 conflict without overwriting v3
    const conflictRes = await fetch(`${hub.url}/api/artifacts`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        id: artifactId,
        baseVersion: 1,
        files: {
          'styles.css': 'h1 { color: red; }',
        },
        agent: 'user',
        openOnStage: false,
      }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictBody = (await conflictRes.json()) as {
      ok: boolean;
      code?: string;
      error?: string;
    };
    assert.equal(conflictBody.ok, false);
    assert.equal(conflictBody.code, 'conflict');
    assert.match(conflictBody.error ?? '', /v3/);

    // 7. Unknown artifact id returns HTTP 404 not_found
    const missingId = artifactId.startsWith('a') ? `b${artifactId.slice(1)}` : `a${artifactId.slice(1)}`;
    const notFoundRes = await fetch(`${hub.url}/api/artifacts`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        id: missingId,
        baseVersion: 1,
        files: { 'index.html': '<html><body>Missing</body></html>' },
        agent: 'user',
        openOnStage: false,
      }),
    });
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = (await notFoundRes.json()) as { ok: boolean; code?: string };
    assert.equal(notFoundBody.ok, false);
    assert.equal(notFoundBody.code, 'not_found');

    // 8. Read-only viewer cannot publish source edits (403 Forbidden)
    const uRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ id: 'ro-source-viewer', displayName: 'RO Viewer', trustLevel: 'readonly' }),
    });
    const { token: roBearer } = (await uRes.json()) as { token: string };
    const initRes = await fetch(`${hub.url}/mcp?user=ro-source-viewer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roBearer}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: {
            extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
          },
        },
      }),
    });
    const sid = initRes.headers.get('mcp-session-id')!;
    const callRes = await fetch(`${hub.url}/mcp?user=ro-source-viewer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roBearer}`,
        'Mcp-Session-Id': sid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const callJson = (await callRes.json()) as {
      result: { _meta?: { 'hi0/viewer'?: { token: string } } };
    };
    const viewerToken = callJson.result._meta?.['hi0/viewer']?.token ?? '';
    assert.ok(viewerToken.length >= 16);

    const readonlyRes = await fetch(`${hub.url}/api/artifacts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Viewer-Token': viewerToken,
      },
      body: JSON.stringify({
        id: artifactId,
        baseVersion: 3,
        files: { 'styles.css': 'h1 { color: black; }' },
        agent: 'user',
        openOnStage: false,
      }),
    });
    assert.equal(readonlyRes.status, 403);
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});
