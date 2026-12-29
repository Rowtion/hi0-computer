import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHubServer, isAllowedViewerApiRoute } from '../src/server.ts';
import { sanitizeUploadFilename, SpaceConfigManager } from '../src/space-config.ts';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-upload-test-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('sanitizeUploadFilename strips traversal, separators, control chars, and leading dots', () => {
  assert.equal(sanitizeUploadFilename('report.csv'), 'report.csv');
  assert.equal(sanitizeUploadFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeUploadFilename('foo/bar/baz.pdf'), 'baz.pdf');
  assert.equal(sanitizeUploadFilename('C:\\Users\\alice\\sheet.xlsx'), 'sheet.xlsx');
  assert.equal(sanitizeUploadFilename('.env'), 'env');
  assert.equal(sanitizeUploadFilename('...hidden.txt'), 'hidden.txt');
  assert.equal(sanitizeUploadFilename('..'), 'upload');
  assert.equal(sanitizeUploadFilename('a\x00b\x1fc\x7fd.txt'), 'abcd.txt');
  assert.equal(sanitizeUploadFilename('CON.txt'), '_CON.txt');
  assert.equal(sanitizeUploadFilename('   '), 'upload');
});

test('isAllowedViewerApiRoute permits POST /api/space/upload only when canControl is true', () => {
  assert.equal(isAllowedViewerApiRoute('POST', '/api/space/upload', true), true);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/space/upload', false), false);
  assert.equal(isAllowedViewerApiRoute('GET', '/api/space/upload', true), false);
});

test(
  'POST /api/space/upload handles auth, CSRF content-types, collisions, sanitization, symlinks, and size limits',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const spaceDir = join(dir, 'my-space');
    const outsideFile = join(dir, 'outside-secret.txt');
    const outsideDir = join(dir, 'outside-dir');
    writeFileSync(outsideFile, 'do-not-overwrite', 'utf8');

    const spaceConfig = new SpaceConfigManager(baseDataDir);
    spaceConfig.selectSpace(spaceDir);

    const sessionToken = 'a'.repeat(40);
    const maxUploadBytes = 1024; // 1 KB cap for fast streaming 413 tests

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      workspaceDir: spaceDir,
      sessionToken,
      maxUploadBytes,
      hostBrowser: null,
    });

    try {
      const baseUrl = `http://127.0.0.1:${hub.port}`;
      const authHeaders = { 'X-Hi0-Session-Token': sessionToken };

      // 1. Unauthenticated request -> 401
      const unauthRes = await fetch(`${baseUrl}/api/space/upload?filename=test.txt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('hello'),
      });
      assert.equal(unauthRes.status, 401);

      // 2. CSRF content types -> 415
      for (const ct of [
        'multipart/form-data; boundary=----WebKitFormBoundary123',
        'text/plain',
        'application/x-www-form-urlencoded',
        'application/json',
      ]) {
        const csrfRes = await fetch(`${baseUrl}/api/space/upload?filename=csrf.txt`, {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': ct },
          body: 'payload',
        });
        assert.equal(csrfRes.status, 415, `Expected 415 for Content-Type: ${ct}`);
      }

      // 3. Missing filename -> 400
      const noNameRes = await fetch(`${baseUrl}/api/space/upload`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('hello'),
      });
      assert.equal(noNameRes.status, 400);

      // 4. Valid single file upload via query parameter
      const csvBody = Buffer.from('col1,col2\n1,2\n', 'utf8');
      const okRes = await fetch(`${baseUrl}/api/space/upload?filename=report.csv`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: csvBody,
      });
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as {
        ok: boolean;
        name: string;
        relPath: string;
        path: string;
        size: number;
        byteLength: number;
      };
      assert.equal(okJson.ok, true);
      assert.equal(okJson.name, 'report.csv');
      assert.equal(okJson.relPath, 'input/report.csv');
      assert.equal(okJson.path, '/workspace/input/report.csv');
      assert.equal(okJson.size, csvBody.byteLength);
      assert.equal(okJson.byteLength, csvBody.byteLength);
      assert.equal(readFileSync(join(spaceDir, 'input', 'report.csv'), 'utf8'), 'col1,col2\n1,2\n');

      // 5. Duplicate filename creates report-2.csv and preserves original report.csv
      const dupBody = Buffer.from('col1,col2\n3,4\n', 'utf8');
      const dupRes = await fetch(`${baseUrl}/api/space/upload?filename=report.csv`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: dupBody,
      });
      assert.equal(dupRes.status, 200);
      const dupJson = (await dupRes.json()) as { ok: boolean; name: string; path: string };
      assert.equal(dupJson.ok, true);
      assert.equal(dupJson.name, 'report-2.csv');
      assert.equal(dupJson.path, '/workspace/input/report-2.csv');
      assert.equal(readFileSync(join(spaceDir, 'input', 'report.csv'), 'utf8'), 'col1,col2\n1,2\n');
      assert.equal(readFileSync(join(spaceDir, 'input', 'report-2.csv'), 'utf8'), 'col1,col2\n3,4\n');

      // 6. Upload via X-Hi0-Filename header (URI-encoded Unicode filename)
      const hdrRes = await fetch(`${baseUrl}/api/space/upload`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
          'X-Hi0-Filename': encodeURIComponent('财务报表.csv'),
        },
        body: Buffer.from('a,b\n'),
      });
      assert.equal(hdrRes.status, 200);
      const hdrJson = (await hdrRes.json()) as { ok: boolean; name: string; path: string };
      assert.equal(hdrJson.name, '财务报表.csv');
      assert.equal(hdrJson.path, '/workspace/input/财务报表.csv');

      // 7. Path traversal & separator filename is sanitized inside <spaceDir>/input/
      const travRes = await fetch(
        `${baseUrl}/api/space/upload?filename=${encodeURIComponent('../../etc/passwd')}`,
        {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
          body: Buffer.from('safe-data'),
        },
      );
      assert.equal(travRes.status, 200);
      const travJson = (await travRes.json()) as { ok: boolean; name: string; path: string };
      assert.equal(travJson.name, 'passwd');
      assert.equal(travJson.path, '/workspace/input/passwd');
      assert.equal(readFileSync(join(spaceDir, 'input', 'passwd'), 'utf8'), 'safe-data');

      // 8. Symlink target in input/ (valid and dangling) -> 403, outside file untouched
      symlinkSync(outsideFile, join(spaceDir, 'input', 'evil-link.txt'));
      const symRes = await fetch(`${baseUrl}/api/space/upload?filename=evil-link.txt`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('pwned'),
      });
      assert.equal(symRes.status, 403);
      assert.equal(readFileSync(outsideFile, 'utf8'), 'do-not-overwrite');

      symlinkSync(join(dir, 'does-not-exist-outside.txt'), join(spaceDir, 'input', 'dangling.txt'));
      const danglingRes = await fetch(`${baseUrl}/api/space/upload?filename=dangling.txt`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('pwned'),
      });
      assert.equal(danglingRes.status, 403);
      assert.equal(existsSync(join(dir, 'does-not-exist-outside.txt')), false);

      // 9. Oversized payload with Content-Length -> 413
      const tooBig = Buffer.alloc(maxUploadBytes + 128, 0x41);
      const bigRes = await fetch(`${baseUrl}/api/space/upload?filename=huge.bin`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: tooBig,
      });
      assert.equal(bigRes.status, 413);
      const bigJson = (await bigRes.json()) as { ok: boolean; code: string; maxBytes: number };
      assert.equal(bigJson.ok, false);
      assert.equal(bigJson.code, 'PAYLOAD_TOO_LARGE');
      assert.equal(bigJson.maxBytes, maxUploadBytes);
      assert.equal(existsSync(join(spaceDir, 'input', 'huge.bin')), false);

      // 10. Oversized chunked payload WITHOUT Content-Length -> streaming abort with 413 and no temp files left
      const chunkedStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: hub.port,
            path: '/api/space/upload?filename=stream-huge.bin',
            method: 'POST',
            headers: {
              ...authHeaders,
              'Content-Type': 'application/octet-stream',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on('error', (err) => {
          // Ignore EPIPE/ECONNRESET if server closes socket after flushing 413
          if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return;
          rejectStatus(err);
        });
        req.write(Buffer.alloc(600, 0x61));
        req.write(Buffer.alloc(600, 0x62));
        req.end();
      });
      assert.equal(chunkedStatus, 413);
      const leftoverTmps = readdirSync(join(spaceDir, 'input')).filter((n) => n.includes('.hi0tmp.'));
      assert.deepEqual(leftoverTmps, []);

      // 11. Symlinked input/ directory -> 403
      rmSync(join(spaceDir, 'input'), { recursive: true, force: true });
      symlinkSync(outsideDir, join(spaceDir, 'input'));
      const symDirRes = await fetch(`${baseUrl}/api/space/upload?filename=escape.txt`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('escape'),
      });
      assert.equal(symDirRes.status, 403);
      assert.equal(existsSync(outsideDir), false);
    } finally {
      await hub.close();
    }
  }),
);

test(
  'POST /api/space/upload supports optional dir query param and X-Hi0-Target-Dir header while rejecting unsafe targets',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const spaceDir = join(dir, 'my-space');
    const roLinkedDir = join(dir, 'ro-linked');
    const outsideDir = join(dir, 'outside');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(roLinkedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const spaceConfig = new SpaceConfigManager(baseDataDir);
    spaceConfig.selectSpace(spaceDir);
    spaceConfig.addLinkedFolder(roLinkedDir, { name: 'ro-data', readOnly: true });
    symlinkSync(outsideDir, join(spaceDir, 'sym-dir'));

    const sessionToken = 'b'.repeat(40);
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      workspaceDir: spaceDir,
      sessionToken,
      hostBrowser: null,
    });

    try {
      const baseUrl = `http://127.0.0.1:${hub.port}`;
      const authHeaders = {
        'X-Hi0-Session-Token': sessionToken,
        'Content-Type': 'application/octet-stream',
      };

      // 1. Targeted upload via dir query param
      const qRes = await fetch(
        `${baseUrl}/api/space/upload?filename=sales.csv&dir=${encodeURIComponent('data/q4-analysis')}`,
        { method: 'POST', headers: authHeaders, body: Buffer.from('a,b\n1,2\n') },
      );
      assert.equal(qRes.status, 200);
      const qJson = (await qRes.json()) as { relPath: string; path: string };
      assert.equal(qJson.relPath, 'data/q4-analysis/sales.csv');
      assert.equal(qJson.path, '/workspace/data/q4-analysis/sales.csv');
      assert.equal(readFileSync(join(spaceDir, 'data', 'q4-analysis', 'sales.csv'), 'utf8'), 'a,b\n1,2\n');

      // 2. Targeted upload via X-Hi0-Target-Dir header
      const hRes = await fetch(`${baseUrl}/api/space/upload?filename=notes.md`, {
        method: 'POST',
        headers: { ...authHeaders, 'X-Hi0-Target-Dir': encodeURIComponent('reports/2026') },
        body: Buffer.from('# Notes'),
      });
      assert.equal(hRes.status, 200);
      const hJson = (await hRes.json()) as { relPath: string; path: string };
      assert.equal(hJson.relPath, 'reports/2026/notes.md');
      assert.equal(hJson.path, '/workspace/reports/2026/notes.md');

      // 3. Explicit empty dir uploads to /workspace root
      const rootRes = await fetch(`${baseUrl}/api/space/upload?filename=root.txt&dir=`, {
        method: 'POST',
        headers: authHeaders,
        body: Buffer.from('root-file'),
      });
      assert.equal(rootRes.status, 200);
      const rootJson = (await rootRes.json()) as { relPath: string; path: string };
      assert.equal(rootJson.relPath, 'root.txt');
      assert.equal(rootJson.path, '/workspace/root.txt');

      // 4. Reject .., .hi0, symlink dir, and read-only linked folder with 403
      for (const badDir of ['../outside', '.hi0', '.hi0/sub', 'sym-dir', 'projects/ro-data']) {
        const res = await fetch(
          `${baseUrl}/api/space/upload?filename=bad.txt&dir=${encodeURIComponent(badDir)}`,
          { method: 'POST', headers: authHeaders, body: Buffer.from('nope') },
        );
        assert.equal(res.status, 403, `Expected 403 for upload dir=${badDir}`);
      }
    } finally {
      await hub.close();
    }
  }),
);
