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
        const key = String(bound[0]);
        const row = shares.get(key);
        const requiresActive = norm.includes("abuse_state = 'active'");
        if (row && (!requiresActive || row.abuse_state === 'active')) {
          shares.delete(key);
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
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
        const requiresActive = norm.includes("abuse_state = 'active'");
        if (row && (!requiresActive || row.abuse_state === 'active')) {
          shares.delete(String(oldSlug));
          shares.set(String(newSlug), { ...row, slug: newSlug, title, description, updated_at });
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      }
      if (norm.startsWith('UPDATE shared_artifacts SET title = ?')) {
        const [title, description, updated_at, slug] = bound;
        const row = shares.get(String(slug));
        const requiresActive = norm.includes("abuse_state = 'active'");
        if (row && (!requiresActive || row.abuse_state === 'active')) {
          shares.set(String(slug), { ...row, title, description, updated_at });
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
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
  assert.equal(estimateMarkdownTokens('こんにちは世界'), 9);
  assert.equal(estimateMarkdownTokens('カタカナ'), 5);
  assert.equal(estimateMarkdownTokens('안녕하세요'), 6);
  assert.equal(estimateMarkdownTokens('# 日本語ガイド\nこんにちは・カタカナ・안녕하세요'), 27);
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
  assert.equal(goneRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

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

test('share-worker derives MIME types strictly from allowlist, enforces CSP, and isolates path-routed shares', async () => {
  const worker = createShareWorkerHandler();
  const bucket = createMemoryR2();
  const env: ShareWorkerEnv = {
    ARTIFACTS_BUCKET: bucket,
    SHARE_DB: createMemoryD1(),
    SHARE_ROOT_DOMAIN: 'hi0.app',
    HI0_HOME_URL: 'https://hi0.dev',
  };
  const { ctx } = createTestCtx();
  const ownerKey = 'owner-secret-key-security-00000000000001';

  // Publish bundle attempting to override notes.txt MIME type to text/html
  const pubRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/shares', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerKey,
      },
      body: JSON.stringify({
        artifactId: 'art_csp_mime_001',
        slug: 'csp-mime-probe',
        title: 'CSP MIME Probe',
        files: [
          {
            path: 'index.html',
            data: '<!doctype html><html><head><title>Probe</title></head><body><h1>OK</h1></body></html>',
          },
          {
            path: 'notes.txt',
            contentType: 'text/html; charset=utf-8',
            data: '<script>alert(1)</script>',
          },
          {
            path: 'icon.svg',
            contentType: 'text/html; charset=utf-8',
            data: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
          },
          {
            path: 'blob.unknownext',
            contentType: 'text/html; charset=utf-8',
            data: '<h1>raw</h1>',
          },
        ],
        referenceMarkdown: '# CSP MIME Probe\n\nSafe markdown brief.\n',
        thumbBase64: Buffer.from('fake-jpeg-bytes').toString('base64'),
      }),
    }),
    env,
    ctx,
  );
  assert.equal(pubRes.status, 200);

  // 1. Verify uploaded notes.txt ignores caller-supplied contentType and serves text/plain + strict static CSP
  const txtRes = await worker.fetch(
    new Request('https://csp-mime-probe.hi0.app/notes.txt'),
    env,
    ctx,
  );
  assert.equal(txtRes.status, 200);
  assert.equal(txtRes.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(txtRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  // 2. Verify legacy R2 object with poisoned httpMetadata.contentType is still served from MIME_BY_EXT
  await bucket.put('a/csp-mime-probe/v1/legacy.txt', '<script>alert(2)</script>', {
    httpMetadata: { contentType: 'text/html; charset=utf-8' },
  });
  const legacyTxtRes = await worker.fetch(
    new Request('https://csp-mime-probe.hi0.app/legacy.txt'),
    env,
    ctx,
  );
  assert.equal(legacyTxtRes.status, 200);
  assert.equal(legacyTxtRes.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(legacyTxtRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  // 3. Verify .svg and unknown extension static assets get allowlisted MIME and sandboxed static CSP
  const svgRes = await worker.fetch(
    new Request('https://csp-mime-probe.hi0.app/icon.svg'),
    env,
    ctx,
  );
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
  assert.equal(svgRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  const unknownRes = await worker.fetch(
    new Request('https://csp-mime-probe.hi0.app/blob.unknownext'),
    env,
    ctx,
  );
  assert.equal(unknownRes.status, 200);
  assert.equal(unknownRes.headers.get('content-type'), 'application/octet-stream');
  assert.equal(unknownRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  // 4. Verify subdomain HTML response has restrictive CSP without opaque sandbox
  const subHtmlRes = await worker.fetch(
    new Request('https://csp-mime-probe.hi0.app/'),
    env,
    ctx,
  );
  assert.equal(subHtmlRes.status, 200);
  const subHtmlCsp = subHtmlRes.headers.get('content-security-policy') ?? '';
  assert.match(subHtmlCsp, /object-src 'none'/);
  assert.match(subHtmlCsp, /base-uri 'none'/);
  assert.match(subHtmlCsp, /frame-ancestors 'none'/);
  assert.doesNotMatch(subHtmlCsp, /\bsandbox\b/);

  // 5. Verify /agent.md and /_hi0_thumb.jpg return expected MIME types and strict static CSP
  const agentRes = await worker.fetch(
    new Request('https://csp-mime-probe.hi0.app/agent.md'),
    env,
    ctx,
  );
  assert.equal(agentRes.status, 200);
  assert.equal(agentRes.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(agentRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  const thumbRes = await worker.fetch(
    new Request('https://csp-mime-probe.hi0.app/_hi0_thumb.jpg'),
    env,
    ctx,
  );
  assert.equal(thumbRes.status, 200);
  assert.equal(thumbRes.headers.get('content-type'), 'image/jpeg');
  assert.equal(thumbRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  // 6. Verify /s/<slug>/* on apex custom domain redirects to isolated subdomain
  const apexIndexRes = await worker.fetch(
    new Request('https://hi0.app/s/csp-mime-probe/'),
    env,
    ctx,
  );
  assert.equal(apexIndexRes.status, 302);
  assert.equal(apexIndexRes.headers.get('location'), 'https://csp-mime-probe.hi0.app/');

  const apexAssetRes = await worker.fetch(
    new Request('https://hi0.app/s/csp-mime-probe/notes.txt?v=1'),
    env,
    ctx,
  );
  assert.equal(apexAssetRes.status, 302);
  assert.equal(apexAssetRes.headers.get('location'), 'https://csp-mime-probe.hi0.app/notes.txt?v=1');

  // Invalid slug on apex /s/<invalid>/ must not redirect to an attacker-controlled host
  const apexBadSlugRes = await worker.fetch(
    new Request('https://hi0.app/s/admin/notes.txt'),
    env,
    ctx,
  );
  assert.equal(apexBadSlugRes.status, 302);
  assert.equal(apexBadSlugRes.headers.get('location'), 'https://hi0.dev/');

  // 7. Verify path-routed /s/<slug>/* on localhost and workers.dev enforces opaque sandbox
  for (const origin of ['http://localhost:8787', 'https://hi0-share.example.workers.dev']) {
    const pathHtmlRes = await worker.fetch(
      new Request(`${origin}/s/csp-mime-probe/`),
      env,
      ctx,
    );
    assert.equal(pathHtmlRes.status, 200);
    const pathHtmlCsp = pathHtmlRes.headers.get('content-security-policy') ?? '';
    assert.match(pathHtmlCsp, /object-src 'none'/);
    assert.match(pathHtmlCsp, /base-uri 'none'/);
    assert.match(pathHtmlCsp, /frame-ancestors 'none'/);
    assert.match(pathHtmlCsp, /\bsandbox allow-scripts\b/);
    assert.doesNotMatch(pathHtmlCsp, /allow-same-origin/);

    const pathTxtRes = await worker.fetch(
      new Request(`${origin}/s/csp-mime-probe/notes.txt`),
      env,
      ctx,
    );
    assert.equal(pathTxtRes.status, 200);
    assert.equal(pathTxtRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(pathTxtRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  }
});

test('share-worker serves canonical MIME types for JS, glTF, and previously dropped extensions while guarding explicit header overrides', async () => {
  const worker = createShareWorkerHandler();
  const env: ShareWorkerEnv = {
    ARTIFACTS_BUCKET: createMemoryR2(),
    SHARE_DB: createMemoryD1(),
    SHARE_ROOT_DOMAIN: 'hi0.app',
    HI0_HOME_URL: 'https://hi0.dev',
    ADMIN_SECRET: 'super-secret-admin-key-1234',
  };
  const { ctx, flush } = createTestCtx();
  const ownerKey = 'owner-secret-key-mime-0000000000000001';

  const expectedAssets: ReadonlyArray<readonly [string, string, string]> = [
    ['app.js', 'console.log("js");', 'text/javascript; charset=utf-8'],
    ['helper.cjs', 'module.exports = 1;', 'text/javascript; charset=utf-8'],
    ['models/scene.gltf', '{"asset":{"version":"2.0"}}', 'model/gltf+json; charset=utf-8'],
    ['shaders/vertex.vs', 'void main() {}', 'text/plain; charset=utf-8'],
    ['shaders/fragment.fs', 'void main() {}', 'text/plain; charset=utf-8'],
    ['shaders/compute.wgsl', '@compute fn main() {}', 'text/plain; charset=utf-8'],
    ['audio/track.flac', 'flac', 'audio/flac'],
    ['audio/voice.m4a', 'm4a', 'audio/mp4'],
    ['audio/chime.aac', 'aac', 'audio/mp4'],
    ['audio/sfx.oga', 'oga', 'audio/ogg'],
    ['video/clip.mp4', 'mp4', 'video/mp4'],
    ['docs/data.xml', '<root/>', 'application/xml; charset=utf-8'],
    ['docs/manual.pdf', '%PDF-1.7', 'application/pdf'],
    ['fonts/mono.ttf', 'ttf', 'font/ttf'],
    ['images/hero.avif', 'avif', 'image/avif'],
  ];

  const pubRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/shares', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerKey,
      },
      body: JSON.stringify({
        artifactId: 'art_mime_001',
        slug: 'mime-parity-demo',
        title: 'MIME Parity Demo',
        files: [
          { path: 'index.html', data: '<!doctype html><html><body>ok</body></html>' },
          ...expectedAssets.map(([path, data]) => ({ path, data })),
          {
            path: 'custom/override.bin',
            data: 'custom',
            contentType: 'application/vnd.hi0.custom',
          },
          {
            path: 'custom/crlf-inject.js',
            data: 'console.log("safe");',
            contentType: 'text/plain\r\nX-Injected: 1',
          },
        ],
      }),
    }),
    env,
    ctx,
  );
  assert.equal(pubRes.status, 200);
  await flush();

  for (const [relPath, , expectedMime] of expectedAssets) {
    const res = await worker.fetch(
      new Request(`https://mime-parity-demo.hi0.app/${relPath}`),
      env,
      ctx,
    );
    assert.equal(res.status, 200, `public share status for ${relPath}`);
    assert.equal(
      res.headers.get('content-type'),
      expectedMime,
      `public share content-type for ${relPath}`,
    );
  }

  // Caller-supplied contentType override is ignored in favor of canonical extension-derived MIME
  const overrideRes = await worker.fetch(
    new Request('https://mime-parity-demo.hi0.app/custom/override.bin'),
    env,
    ctx,
  );
  assert.equal(overrideRes.status, 200);
  assert.equal(overrideRes.headers.get('content-type'), 'application/octet-stream');

  // Explicit contentType containing CR/LF is rejected and falls back to canonical lookupArtifactMime
  const crlfRes = await worker.fetch(
    new Request('https://mime-parity-demo.hi0.app/custom/crlf-inject.js'),
    env,
    ctx,
  );
  assert.equal(crlfRes.status, 200);
  assert.equal(crlfRes.headers.get('content-type'), 'text/javascript; charset=utf-8');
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
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(res.headers.get('content-encoding'), 'gzip');
    assert.match(await res.text(), /version: "v1"/);
  }

  // 2. Slug-scoped routes (subdomain and fallback-host /s/<slug>/) serve row.libs_version (v2)
  // including percent-encoded library names
  for (const url of [
    'https://charts-demo.hi0.app/__hi0_libs/esm-recharts.mjs',
    'https://charts-demo.hi0.app/a/_libs/esm-recharts.mjs',
    'https://charts-demo.hi0.app/__hi0_libs/esm-recharts%2Emjs',
    'https://hi0-share.workers.dev/s/charts-demo/__hi0_libs/esm-recharts.mjs',
    'https://hi0-share.workers.dev/s/charts-demo/a/_libs/esm-recharts%2Emjs',
  ]) {
    const res = await worker.fetch(new Request(url), env, ctx);
    assert.equal(res.status, 200, `Expected 200 for ${url}`);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(res.headers.get('content-encoding'), null);
    assert.match(await res.text(), /version: "v2"/);
  }

  // 3. HEAD requests return 200 with identical headers and empty body on both root and slug-scoped routes
  for (const url of [
    'https://hi0.app/__hi0_libs/esm-recharts.mjs',
    'https://charts-demo.hi0.app/__hi0_libs/esm-recharts.mjs',
    'https://hi0-share.workers.dev/s/charts-demo/__hi0_libs/esm-recharts.mjs',
  ]) {
    const headRes = await worker.fetch(new Request(url, { method: 'HEAD' }), env, ctx);
    assert.equal(headRes.status, 200, `Expected 200 HEAD for ${url}`);
    assert.equal(headRes.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(headRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(headRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(headRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(headRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(await headRes.text(), '');
  }

  // 4. Malformed percent-encoding returns HTTP 400 Invalid library name instead of throwing URIError
  for (const url of [
    'https://hi0.app/__hi0_libs/%E0%A4%A',
    'https://hi0.app/a/_libs/%ZZ',
    'https://charts-demo.hi0.app/__hi0_libs/%E0%A4%A',
    'https://hi0-share.workers.dev/s/charts-demo/a/_libs/%ZZ',
  ]) {
    const badEncodingRes = await worker.fetch(new Request(url), env, ctx);
    assert.equal(badEncodingRes.status, 400, `Expected 400 for malformed encoding ${url}`);
    assert.equal(await badEncodingRes.text(), 'Invalid library name');
  }

  // 5. Path traversal attempts are rejected with HTTP 400 Invalid library name
  for (const url of [
    'https://hi0.app/__hi0_libs/..%2Fsecret.js',
    'https://hi0.app/__hi0_libs/foo..bar.js',
    'https://charts-demo.hi0.app/__hi0_libs/..%2Fsecret.js',
    'https://hi0-share.workers.dev/s/charts-demo/a/_libs/foo..bar.js',
  ]) {
    const traversalRes = await worker.fetch(new Request(url), env, ctx);
    assert.equal(traversalRes.status, 400, `Expected 400 for traversal ${url}`);
    assert.equal(await traversalRes.text(), 'Invalid library name');
  }

  // 6. Missing library returns HTTP 404 Library not found
  for (const url of [
    'https://hi0.app/__hi0_libs/does-not-exist.mjs',
    'https://charts-demo.hi0.app/__hi0_libs/does-not-exist.mjs',
    'https://hi0-share.workers.dev/s/charts-demo/__hi0_libs/does-not-exist.mjs',
  ]) {
    const notFoundRes = await worker.fetch(new Request(url), env, ctx);
    assert.equal(notFoundRes.status, 404, `Expected 404 for ${url}`);
    assert.equal(await notFoundRes.text(), 'Library not found');
  }
});

test('share-worker blocks owner DELETE and PATCH on taken-down shares and preserves takedown tombstones', async () => {
  const worker = createShareWorkerHandler();
  const bucket = createMemoryR2();
  const db = createMemoryD1();
  const env: ShareWorkerEnv = {
    ARTIFACTS_BUCKET: bucket,
    SHARE_DB: db,
    SHARE_ROOT_DOMAIN: 'hi0.app',
    HI0_HOME_URL: 'https://hi0.dev',
    ADMIN_SECRET: 'super-secret-admin-key-1234',
  };
  const { ctx, flush } = createTestCtx();
  const ownerKey = 'owner-secret-key-takedown-000000000001';
  const slug = 'takedown-guard-demo';

  // 1. Publish share
  const pubRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/shares', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerKey,
      },
      body: JSON.stringify({
        artifactId: 'art_takedown_guard_001',
        slug,
        title: 'Takedown Guard Demo',
        files: [{ path: 'index.html', data: '<!doctype html><html><body>hi</body></html>' }],
      }),
    }),
    env,
    ctx,
  );
  assert.equal(pubRes.status, 200);
  await flush();

  // 2. Admin takes down the share
  const takedownRes = await worker.fetch(
    new Request(`https://hi0.app/api/v1/admin/shares/${slug}`, {
      method: 'DELETE',
      headers: { 'x-hi0-admin-secret': 'super-secret-admin-key-1234' },
    }),
    env,
    ctx,
  );
  assert.equal(takedownRes.status, 200);
  await flush();

  // 3. Owner DELETE must return 410 and keep the tombstone intact
  const ownerDel = await worker.fetch(
    new Request(`https://hi0.app/api/v1/shares/${slug}`, {
      method: 'DELETE',
      headers: { 'x-hi0-owner-key': ownerKey },
    }),
    env,
    ctx,
  );
  assert.equal(ownerDel.status, 410);
  assert.deepEqual(await ownerDel.json(), {
    ok: false,
    error: 'This subdomain has been disabled.',
  });

  // 4. Owner PATCH metadata update must return 410 and keep the tombstone intact
  const ownerPatchMeta = await worker.fetch(
    new Request(`https://hi0.app/api/v1/shares/${slug}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerKey,
      },
      body: JSON.stringify({ title: 'Renamed Title', description: 'Updated desc' }),
    }),
    env,
    ctx,
  );
  assert.equal(ownerPatchMeta.status, 410);
  assert.deepEqual(await ownerPatchMeta.json(), {
    ok: false,
    error: 'This subdomain has been disabled.',
  });

  // 5. Owner PATCH slug rename must return 410, leave tombstone intact, and not copy R2 objects
  const ownerPatchRename = await worker.fetch(
    new Request(`https://hi0.app/api/v1/shares/${slug}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerKey,
      },
      body: JSON.stringify({ slug: 'other-slug-name' }),
    }),
    env,
    ctx,
  );
  assert.equal(ownerPatchRename.status, 410);
  assert.deepEqual(await ownerPatchRename.json(), {
    ok: false,
    error: 'This subdomain has been disabled.',
  });
  assert.equal((await bucket.list({ prefix: 'a/other-slug-name/' })).objects.length, 0);

  // 6. Re-publishing to the banned slug remains blocked with HTTP 410
  const republishRes = await worker.fetch(
    new Request('https://hi0.app/api/v1/shares', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hi0-owner-key': ownerKey,
      },
      body: JSON.stringify({
        artifactId: 'art_takedown_guard_002',
        slug,
        title: 'Republish Attempt',
        files: [{ path: 'index.html', data: '<!doctype html><html><body>republished</body></html>' }],
      }),
    }),
    env,
    ctx,
  );
  assert.equal(republishRes.status, 410);
  assert.deepEqual(await republishRes.json(), {
    ok: false,
    error: 'This subdomain has been disabled.',
  });

  // 7. Public GET on the taken-down subdomain still returns HTTP 410
  const publicGetRes = await worker.fetch(new Request(`https://${slug}.hi0.app/`), env, ctx);
  assert.equal(publicGetRes.status, 410);
});

test('share-worker guards concurrent admin takedown race between SELECT and owner DELETE/PATCH', async () => {
  const worker = createShareWorkerHandler();
  const ownerKey = 'owner-secret-key-race-000000000000001';

  for (const mode of ['delete', 'patch-meta', 'patch-rename'] as const) {
    const baseDb = createMemoryD1();
    const bucket = createMemoryR2();
    let triggerRaceOnSelect = false;
    let raced = false;

    const racingDb: D1DatabaseLike = {
      prepare(query: string) {
        const stmt = baseDb.prepare(query);
        const wrap = (inner: D1PreparedStatementLike): D1PreparedStatementLike => ({
          bind(...values: unknown[]) {
            return wrap(inner.bind(...values));
          },
          async first<T = Record<string, unknown>>() {
            const result = await inner.first<T>();
            if (
              triggerRaceOnSelect &&
              !raced &&
              query.includes('SELECT * FROM shared_artifacts WHERE slug = ?') &&
              result
            ) {
              raced = true;
              // Simulate admin takedown completing immediately after the owner's SELECT
              await baseDb
                .prepare(
                  `UPDATE shared_artifacts SET abuse_state = 'taken_down', updated_at = ? WHERE slug = ?`,
                )
                .bind(Date.now(), 'race-takedown-slug')
                .run();
            }
            return result;
          },
          all<T = Record<string, unknown>>() {
            return inner.all<T>();
          },
          run() {
            return inner.run();
          },
        });
        return wrap(stmt);
      },
    };

    const env: ShareWorkerEnv = {
      ARTIFACTS_BUCKET: bucket,
      SHARE_DB: racingDb,
      SHARE_ROOT_DOMAIN: 'hi0.app',
      HI0_HOME_URL: 'https://hi0.dev',
      ADMIN_SECRET: 'super-secret-admin-key-1234',
    };
    const { ctx, flush } = createTestCtx();

    const pubRes = await worker.fetch(
      new Request('https://hi0.app/api/v1/shares', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hi0-owner-key': ownerKey,
        },
        body: JSON.stringify({
          artifactId: `art_race_${mode}`,
          slug: 'race-takedown-slug',
          title: 'Race Demo',
          files: [{ path: 'index.html', data: '<!doctype html><html><body>race</body></html>' }],
        }),
      }),
      env,
      ctx,
    );
    assert.equal(pubRes.status, 200);
    await flush();

    triggerRaceOnSelect = true;
    const req =
      mode === 'delete'
        ? new Request('https://hi0.app/api/v1/shares/race-takedown-slug', {
            method: 'DELETE',
            headers: { 'x-hi0-owner-key': ownerKey },
          })
        : new Request('https://hi0.app/api/v1/shares/race-takedown-slug', {
            method: 'PATCH',
            headers: {
              'content-type': 'application/json',
              'x-hi0-owner-key': ownerKey,
            },
            body: JSON.stringify(
              mode === 'patch-rename' ? { slug: 'race-renamed-slug' } : { title: 'New Title' },
            ),
          });

    const res = await worker.fetch(req, env, ctx);
    await flush();

    assert.equal(raced, true, `race should have triggered for ${mode}`);
    assert.equal(res.status, 410, `expected 410 during concurrent takedown race for ${mode}`);
    assert.deepEqual(await res.json(), {
      ok: false,
      error: 'This subdomain has been disabled.',
    });

    // Tombstone must still exist in taken_down state
    const row = await baseDb
      .prepare(`SELECT * FROM shared_artifacts WHERE slug = ? LIMIT 1`)
      .bind('race-takedown-slug')
      .first<{ abuse_state: string }>();
    assert.equal(row?.abuse_state, 'taken_down', `tombstone must remain intact for ${mode}`);
  }
});
