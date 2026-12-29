import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acceptsMarkdown,
  createShareWorkerHandler,
  estimateMarkdownTokens,
  generateShareSlug,
  validateShareSlug,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type ExecutionContextLike,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type ShareWorkerEnv,
} from '../src/index.js';

function createMemoryR2(): R2BucketLike {
  const store = new Map<
    string,
    {
      bytes: Uint8Array;
      httpMetadata?: { contentType?: string; contentEncoding?: string; cacheControl?: string };
    }
  >();

  return {
    async get(key: string): Promise<R2ObjectBodyLike | null> {
      const entry = store.get(key);
      if (!entry) return null;
      const bytes = entry.bytes;
      return {
        key,
        size: bytes.byteLength,
        httpMetadata: entry.httpMetadata,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        async text() {
          return new TextDecoder().decode(bytes);
        },
        async arrayBuffer() {
          return bytes.slice().buffer;
        },
      };
    },
    async put(key, value, options) {
      let bytes: Uint8Array;
      if (typeof value === 'string') {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value.slice(0));
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      } else {
        const reader = value.getReader();
        const chunks: Uint8Array[] = [];
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          if (chunk) chunks.push(chunk);
        }
        const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          bytes.set(c, offset);
          offset += c.byteLength;
        }
      }
      store.set(key, { bytes, httpMetadata: options?.httpMetadata });
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    },
    async list(options) {
      const prefix = options?.prefix ?? '';
      const objects = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((key) => ({ key }));
      return { objects, truncated: false };
    },
  };
}

function createMemoryD1(): D1DatabaseLike {
  const shares = new Map<string, Record<string, unknown>>();
  const rateLimits = new Map<string, number>();
  const reports: Array<Record<string, unknown>> = [];

  const makeStmt = (sql: string, bound: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T = Record<string, unknown>>(): Promise<T | null> {
      const norm = sql.replace(/\s+/g, ' ').trim();
      if (norm.startsWith('SELECT publish_count FROM share_rate_limits')) {
        const cnt = rateLimits.get(`${String(bound[0])}:${String(bound[1])}`);
        return cnt !== undefined ? ({ publish_count: cnt } as T) : null;
      }
      if (norm.startsWith('SELECT * FROM shared_artifacts WHERE artifact_id = ? AND owner_hash = ?')) {
        for (const row of shares.values()) {
          if (row.artifact_id === bound[0] && row.owner_hash === bound[1]) return row as T;
        }
        return null;
      }
      if (norm.startsWith('SELECT * FROM shared_artifacts WHERE slug = ?')) {
        return (shares.get(String(bound[0])) as T) ?? null;
      }
      if (norm.startsWith('SELECT slug FROM shared_artifacts WHERE slug = ?')) {
        const hit = shares.get(String(bound[0]));
        return hit ? ({ slug: hit.slug } as T) : null;
      }
      if (norm.startsWith('SELECT COUNT(*) AS cnt FROM shared_artifacts')) {
        let cnt = 0;
        for (const row of shares.values()) {
          if (row.owner_hash === bound[0] && row.abuse_state === 'active') cnt += 1;
        }
        return { cnt } as T;
      }
      return null;
    },
    async all<T = Record<string, unknown>>() {
      return { results: [] as T[] };
    },
    async run() {
      const norm = sql.replace(/\s+/g, ' ').trim();
      if (norm.startsWith('INSERT INTO shared_artifacts')) {
        const [
          slug,
          artifact_id,
          owner_hash,
          title,
          description,
          current_version,
          libs_version,
          file_count,
          total_bytes,
          has_reference,
          has_thumb,
          created_at,
          updated_at,
        ] = bound;
        shares.set(String(slug), {
          slug,
          artifact_id,
          owner_hash,
          title,
          description,
          current_version,
          libs_version,
          file_count,
          total_bytes,
          has_reference,
          has_thumb,
          visibility: 'unlisted',
          abuse_state: 'active',
          created_at,
          updated_at,
        });
        return { success: true, meta: { changes: 1 } };
      }
      if (norm.startsWith('INSERT INTO share_rate_limits')) {
        const key = `${String(bound[0])}:${String(bound[1])}`;
        rateLimits.set(key, (rateLimits.get(key) ?? 0) + 1);
        return { success: true, meta: { changes: 1 } };
      }
      if (norm.startsWith('INSERT INTO share_reports')) {
        reports.push({ id: bound[0], slug: bound[1], reason: bound[2] });
        return { success: true, meta: { changes: 1 } };
      }
      if (norm.startsWith('DELETE FROM shared_artifacts WHERE slug = ?')) {
        shares.delete(String(bound[0]));
        return { success: true, meta: { changes: 1 } };
      }
      if (norm.startsWith("UPDATE shared_artifacts SET abuse_state = 'taken_down'")) {
        const row = shares.get(String(bound[1]));
        if (row) {
          row.abuse_state = 'taken_down';
          row.updated_at = bound[0];
        }
        return { success: true, meta: { changes: row ? 1 : 0 } };
      }
      if (norm.startsWith('UPDATE shared_artifacts SET slug = ?')) {
        const [newSlug, title, description, updated_at, oldSlug] = bound;
        const row = shares.get(String(oldSlug));
        if (row) {
          shares.delete(String(oldSlug));
          shares.set(String(newSlug), { ...row, slug: newSlug, title, description, updated_at });
        }
        return { success: true, meta: { changes: row ? 1 : 0 } };
      }
      if (norm.startsWith('UPDATE shared_artifacts SET title = ?')) {
        const [title, description, updated_at, slug] = bound;
        const row = shares.get(String(slug));
        if (row) {
          shares.set(String(slug), { ...row, title, description, updated_at });
        }
        return { success: true, meta: { changes: row ? 1 : 0 } };
      }
      return { success: true, meta: { changes: 0 } };
    },
  });

  return {
    prepare(query: string) {
      return makeStmt(query);
    },
  };
}

function createTestCtx(): { ctx: ExecutionContextLike; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(promise) {
        pending.push(promise);
      },
    },
    async flush() {
      await Promise.all(pending.splice(0));
    },
  };
}

test('validateShareSlug and generateShareSlug enforce safety and reserved-name rules', () => {
  assert.equal(validateShareSlug('vanguard-fps').ok, true);
  assert.equal(validateShareSlug('pomodoro-25').ok, true);
  assert.equal(validateShareSlug('short').ok, false);
  assert.equal(validateShareSlug('admin').ok, false);
  assert.equal(validateShareSlug('my-admin-app').ok, false);
  assert.equal(validateShareSlug('xn--punycode').ok, false);
  assert.equal(validateShareSlug('bad--slug').ok, false);

  const generated = generateShareSlug('番茄钟 Focus Timer');
  assert.equal(validateShareSlug(generated).ok, true);
  assert.equal(acceptsMarkdown('text/markdown, text/html;q=0.8'), true);
  assert.equal(acceptsMarkdown('text/html, application/xhtml+xml'), false);
  assert.ok(estimateMarkdownTokens('# 番茄钟\nHello world') >= 4);
});

test('share-worker publishes, serves dual-surface HTML/Markdown, renames, enforces owner auth, and takes down cleanly', async () => {
  const worker = createShareWorkerHandler();
  const env: ShareWorkerEnv = {
    ARTIFACTS_BUCKET: createMemoryR2(),
    SHARE_DB: createMemoryD1(),
    SHARE_ROOT_DOMAIN: 'hi0.app',
    HI0_HOME_URL: 'https://hi0.dev',
    ADMIN_SECRET: 'super-secret-admin-key-1234',
  };
  const { ctx, flush } = createTestCtx();
  const ownerA = 'owner-secret-key-alpha-0000000000000001';
  const ownerB = 'owner-secret-key-bravo-0000000000000002';

  // 1. Sync a shared global library via admin endpoint
  const syncRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/admin/libs/three.js', {
      method: 'PUT',
      headers: {
        'x-hi0-admin-secret': 'super-secret-admin-key-1234',
        'content-type': 'application/javascript; charset=utf-8',
      },
      body: 'window.THREE = { REVISION: "188" };',
    }),
    env,
    ctx,
  );
  assert.equal(syncRes.status, 200);

  // 2. Publish Artifact v1
  const pubRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/shares', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerA,
      },
      body: JSON.stringify({
        artifactId: 'art_pomodoro_001',
        slug: 'pomodoro-zen',
        title: '番茄钟专注计时器',
        description: 'Minimalist Pomodoro timer',
        files: [
          {
            path: 'index.html',
            data: '<!doctype html><html><head><title>Pomodoro</title></head><body><h1>25:00</h1></body></html>',
          },
          {
            path: 'app.js',
            data: 'console.log("tick");',
          },
        ],
        referenceMarkdown: '# 番茄钟专注计时器\n\n- 25 min focus / 5 min break\n',
        thumbBase64: Buffer.from('fake-jpeg-bytes').toString('base64'),
      }),
    }),
    env,
    ctx,
  );
  assert.equal(pubRes.status, 200);
  const pubJson = (await pubRes.json()) as {
    ok: boolean;
    slug: string;
    url: string;
    referenceUrl: string;
    version: number;
  };
  assert.equal(pubJson.ok, true);
  assert.equal(pubJson.slug, 'pomodoro-zen');
  assert.equal(pubJson.url, 'https://pomodoro-zen.hi0.app/');
  assert.equal(pubJson.referenceUrl, 'https://pomodoro-zen.hi0.app/agent.md');
  assert.equal(pubJson.version, 1);

  // 3. Human browser visit gets enhanced HTML (OG tags + Built with Hi0 badge + noindex)
  const humanRes = await worker.fetch(
    new Request('https://pomodoro-zen.hi0.app/', {
      headers: { accept: 'text/html,application/xhtml+xml' },
    }),
    env,
    ctx,
  );
  assert.equal(humanRes.status, 200);
  assert.equal(humanRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  const html = await humanRes.text();
  assert.match(html, /og:title" content="番茄钟专注计时器"/);
  assert.match(html, /og:image" content="https:\/\/pomodoro-zen\.hi0\.app\/_hi0_thumb\.jpg"/);
  assert.match(html, /href="https:\/\/hi0\.dev"/);
  assert.match(html, /Built with Hi0/);
  assert.match(html, /Copy for Agent/);

  // 4. AI Agent visit with Accept: text/markdown gets clean agent.md + token headers
  const agentRes = await worker.fetch(
    new Request('https://pomodoro-zen.hi0.app/', {
      headers: { accept: 'text/markdown' },
    }),
    env,
    ctx,
  );
  assert.equal(agentRes.status, 200);
  assert.match(agentRes.headers.get('content-type') ?? '', /text\/markdown/);
  assert.ok(Number(agentRes.headers.get('x-markdown-tokens')) > 0);
  assert.equal(agentRes.headers.get('content-signal'), 'ai-train=no, search=yes, ai-input=yes');
  assert.match(await agentRes.text(), /25 min focus/);

  // 5. Shared /__hi0_libs/three.js serves immutably from global R2 prefix
  const libRes = await worker.fetch(
    new Request('https://pomodoro-zen.hi0.app/__hi0_libs/three.js'),
    env,
    ctx,
  );
  assert.equal(libRes.status, 200);
  assert.match(libRes.headers.get('cache-control') ?? '', /immutable/);
  assert.match(await libRes.text(), /THREE/);

  // 6. Unauthorized owner B cannot overwrite or delete owner A's slug
  const hijackRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/shares/pomodoro-zen', {
      method: 'DELETE',
      headers: { 'x-hi0-owner-key': ownerB },
    }),
    env,
    ctx,
  );
  assert.equal(hijackRes.status, 403);

  // 7. Owner A can rename slug cleanly
  const renameRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/shares/pomodoro-zen', {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerA,
      },
      body: JSON.stringify({ slug: 'focus-timer-pro' }),
    }),
    env,
    ctx,
  );
  assert.equal(renameRes.status, 200);
  await flush();

  const movedHtmlRes = await worker.fetch(
    new Request('https://focus-timer-pro.hi0.app/', {
      headers: { accept: 'text/html' },
    }),
    env,
    ctx,
  );
  assert.equal(movedHtmlRes.status, 200);

  // 8. Emergency admin takedown returns HTTP 410 Gone
  const takedownRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/admin/shares/focus-timer-pro', {
      method: 'DELETE',
      headers: { 'x-hi0-admin-secret': 'super-secret-admin-key-1234' },
    }),
    env,
    ctx,
  );
  assert.equal(takedownRes.status, 200);
  await flush();

  const goneRes = await worker.fetch(
    new Request('https://focus-timer-pro.hi0.app/'),
    env,
    ctx,
  );
  assert.equal(goneRes.status, 410);

  // 9. P0 XSS Guard: titles/descriptions containing "$'" or "$`" must never expand via String.prototype.replace
  const dollarSlug = 'dollar-safety';
  const dollarHtml = '<!doctype html><html><head><title>Safe</title></head><body><div id="marker">AFTER_HEAD</div></body></html>';
  const pubDollarRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/shares', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerA,
      },
      body: JSON.stringify({
        artifactId: 'art_dollar_001',
        slug: dollarSlug,
        title: "Price $' & $` Demo",
        description: "Desc $' safe",
        files: [{ path: 'index.html', data: dollarHtml }],
      }),
    }),
    env,
    ctx,
  );
  assert.equal(pubDollarRes.status, 200);
  await flush();

  const dollarGetRes = await worker.fetch(
    new Request(`https://${dollarSlug}.hi0.app/`, {
      headers: { accept: 'text/html' },
    }),
    env,
    ctx,
  );
  assert.equal(dollarGetRes.status, 200);
  const dollarBody = await dollarGetRes.text();
  assert.ok(dollarBody.includes('content="Price $&#39; &amp; $` Demo"'));
  assert.equal(
    (dollarBody.match(/AFTER_HEAD/g) ?? []).length,
    1,
    'Replacement must not expand $\' into duplicate document tail inside <meta>',
  );
});

test('share-worker serves root and slug-scoped libraries consistently with decoding, validation, and HEAD support', async () => {
  const worker = createShareWorkerHandler();
  const bucket = createMemoryR2();
  const env: ShareWorkerEnv = {
    ARTIFACTS_BUCKET: bucket,
    SHARE_DB: createMemoryD1(),
    SHARE_ROOT_DOMAIN: 'hi0.app',
    HI0_HOME_URL: 'https://hi0.dev',
    LIBS_VERSION: 'v1',
    ADMIN_SECRET: 'super-secret-admin-key-1234',
  };
  const { ctx, flush } = createTestCtx();
  const ownerKey = 'owner-secret-key-libs-0000000000000001';

  // Seed v1 library (used by root route via defaultLibsVersion) with explicit contentEncoding
  await bucket.put('_libs/v1/esm-recharts.mjs', 'export default { version: "v1" };', {
    httpMetadata: {
      contentType: 'text/javascript; charset=utf-8',
      contentEncoding: 'gzip',
    },
  });
  // Seed v2 library (used by slug-scoped route via row.libs_version)
  await bucket.put('_libs/v2/esm-recharts.mjs', 'export default { version: "v2" };', {
    httpMetadata: {
      contentType: 'text/javascript; charset=utf-8',
    },
  });

  // Publish an artifact pinned to libsVersion v2
  const pubRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/shares', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerKey,
      },
      body: JSON.stringify({
        artifactId: 'art_libs_test_001',
        slug: 'charts-demo',
        title: 'Charts Demo',
        libsVersion: 'v2',
        files: [{ path: 'index.html', data: '<!doctype html><html><body>Charts</body></html>' }],
      }),
    }),
    env,
    ctx,
  );
  assert.equal(pubRes.status, 200);
  await flush();

  // 1. Root routes (/__hi0_libs/ and /a/_libs/) serve v1 with immutable CORS headers + content-encoding
  for (const url of [
    'https://hi0.app/__hi0_libs/esm-recharts.mjs',
    'https://hi0.app/a/_libs/esm-recharts.mjs',
    'https://hi0.app/__hi0_libs/esm-recharts%2Emjs',
  ]) {
    const res = await worker.fetch(new Request(url), env, ctx);
    assert.equal(res.status, 200, `Expected 200 for ${url}`);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-encoding'), 'gzip');
    assert.match(await res.text(), /version: "v1"/);
  }

  // 2. Slug-scoped routes (/s/<slug>/__hi0_libs/ and /s/<slug>/a/_libs/) serve row.libs_version (v2)
  // including percent-encoded library names
  for (const url of [
    'https://hi0.app/s/charts-demo/__hi0_libs/esm-recharts.mjs',
    'https://hi0.app/s/charts-demo/a/_libs/esm-recharts.mjs',
    'https://hi0.app/s/charts-demo/__hi0_libs/esm-recharts%2Emjs',
    'https://hi0.app/s/charts-demo/a/_libs/esm-recharts%2Emjs',
  ]) {
    const res = await worker.fetch(new Request(url), env, ctx);
    assert.equal(res.status, 200, `Expected 200 for ${url}`);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-encoding'), null);
    assert.match(await res.text(), /version: "v2"/);
  }

  // 3. HEAD requests return 200 with identical headers and empty body on both root and slug-scoped routes
  for (const url of [
    'https://hi0.app/__hi0_libs/esm-recharts.mjs',
    'https://hi0.app/s/charts-demo/__hi0_libs/esm-recharts.mjs',
  ]) {
    const headRes = await worker.fetch(new Request(url, { method: 'HEAD' }), env, ctx);
    assert.equal(headRes.status, 200, `Expected 200 HEAD for ${url}`);
    assert.equal(headRes.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(headRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(headRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await headRes.text(), '');
  }

  // 4. Malformed percent-encoding returns HTTP 400 Invalid library name instead of throwing URIError
  for (const url of [
    'https://hi0.app/__hi0_libs/%E0%A4%A',
    'https://hi0.app/a/_libs/%ZZ',
    'https://hi0.app/s/charts-demo/__hi0_libs/%E0%A4%A',
    'https://hi0.app/s/charts-demo/a/_libs/%ZZ',
  ]) {
    const badEncodingRes = await worker.fetch(new Request(url), env, ctx);
    assert.equal(badEncodingRes.status, 400, `Expected 400 for malformed encoding ${url}`);
    assert.equal(await badEncodingRes.text(), 'Invalid library name');
  }

  // 5. Path traversal attempts are rejected with HTTP 400 Invalid library name
  for (const url of [
    'https://hi0.app/__hi0_libs/..%2Fsecret.js',
    'https://hi0.app/__hi0_libs/foo..bar.js',
    'https://hi0.app/s/charts-demo/__hi0_libs/..%2Fsecret.js',
    'https://hi0.app/s/charts-demo/a/_libs/foo..bar.js',
  ]) {
    const traversalRes = await worker.fetch(new Request(url), env, ctx);
    assert.equal(traversalRes.status, 400, `Expected 400 for traversal ${url}`);
    assert.equal(await traversalRes.text(), 'Invalid library name');
  }

  // 6. Missing library returns HTTP 404 Library not found
  for (const url of [
    'https://hi0.app/__hi0_libs/does-not-exist.mjs',
    'https://hi0.app/s/charts-demo/__hi0_libs/does-not-exist.mjs',
  ]) {
    const notFoundRes = await worker.fetch(new Request(url), env, ctx);
    assert.equal(notFoundRes.status, 404, `Expected 404 for ${url}`);
    assert.equal(await notFoundRes.text(), 'Library not found');
  }
});
