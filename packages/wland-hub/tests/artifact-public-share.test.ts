import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ArtifactPublicShareManager } from '../src/artifacts/artifact-public-share.js';
import { ArtifactStore } from '../src/artifacts/artifact-store.js';
import { buildReflexSearchUrl } from '../src/managed-live-reflex.js';

test('ArtifactPublicShareManager publishes, updates, renames, tracks outdated versions, and unpublishes cleanly', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const pub = store.publish({
      title: 'Pomodoro Timer',
      html: '<!doctype html><html><body><h1>25:00</h1></body></html>',
      reference: '# Pomodoro Timer\n\nFocus timer brief.\n',
    });

    const remoteShares = new Map<string, { slug: string; ownerKey: string; version: number }>();
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const ownerKey = headers.get('x-hi0-owner-key') ?? '';

      if (url.pathname === '/api/v1/shares' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          slug?: string;
          referenceMarkdown?: string;
          files?: Array<{ path: string }>;
        };
        assert.ok(body.files?.some((f) => f.path === 'index.html'));
        assert.match(body.referenceMarkdown ?? '', /Focus timer brief/);
        const slug = body.slug || 'pomodoro-auto1';
        const prev = remoteShares.get(slug);
        const version = prev ? prev.version + 1 : 1;
        remoteShares.set(slug, { slug, ownerKey, version });
        return new Response(
          JSON.stringify({
            ok: true,
            slug,
            url: `https://${slug}.hi0.app/`,
            referenceUrl: `https://${slug}.hi0.app/agent.md`,
            version,
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.pathname.startsWith('/api/v1/shares/') && method === 'PATCH') {
        const oldSlug = decodeURIComponent(url.pathname.slice('/api/v1/shares/'.length));
        const rec = remoteShares.get(oldSlug);
        assert.ok(rec && rec.ownerKey === ownerKey);
        const body = JSON.parse(String(init?.body ?? '{}')) as { slug: string };
        remoteShares.delete(oldSlug);
        remoteShares.set(body.slug, { ...rec, slug: body.slug });
        return new Response(
          JSON.stringify({
            ok: true,
            slug: body.slug,
            url: `https://${body.slug}.hi0.app/`,
            referenceUrl: `https://${body.slug}.hi0.app/agent.md`,
            version: rec.version,
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.pathname.startsWith('/api/v1/shares/') && method === 'DELETE') {
        const slug = decodeURIComponent(url.pathname.slice('/api/v1/shares/'.length));
        remoteShares.delete(slug);
        return new Response(JSON.stringify({ ok: true, slug, unpublished: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404 });
    };

    const mgr = new ArtifactPublicShareManager({
      store,
      getAgentReference: () => ({
        markdown: '# Pomodoro Timer\n\nFocus timer brief.\n',
        explicit: true,
        tokens: 12,
        version: 1,
        filename: 'pomodoro-timer.agent.md',
      }),
      fetchImpl: fakeFetch,
    });

    const initial = mgr.getState(pub.artifact.id);
    assert.equal(initial.shared, false);
    assert.equal(initial.configuredEndpoint, 'https://hi0.app');

    const published = await mgr.publish(pub.artifact.id, {
      slug: 'pomodoro-zen',
    });
    assert.equal(published.shared, true);
    assert.equal(published.url, 'https://pomodoro-zen.hi0.app/');
    assert.equal(published.referenceUrl, 'https://pomodoro-zen.hi0.app/agent.md');
    assert.equal(published.outdated, false);

    // Publishing local v2 marks public share as outdated until synced
    store.publish({
      id: pub.artifact.id,
      html: '<!doctype html><html><body><h1>30:00</h1></body></html>',
    });
    assert.equal(mgr.getState(pub.artifact.id).outdated, true);

    // Rename subdomain cleanly
    const renamed = await mgr.rename(pub.artifact.id, 'pomodoro-pro');
    assert.equal(renamed.slug, 'pomodoro-pro');
    assert.equal(renamed.url, 'https://pomodoro-pro.hi0.app/');

    // Unpublish cleans local record & remote state
    const unpub = await mgr.unpublish(pub.artifact.id);
    assert.equal(unpub.shared, false);
    assert.equal(remoteShares.size, 0);
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('buildReflexSearchUrl routes canonical hub queries directly to authoritative sites', () => {
  assert.equal(buildReflexSearchUrl('Hacker News top stories today'), 'https://news.ycombinator.com/');
  assert.equal(buildReflexSearchUrl('GitHub trending'), 'https://github.com/trending');
  assert.match(
    buildReflexSearchUrl('latest solid state battery research papers 2026') ?? '',
    /^https:\/\//,
  );
});
