import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptsMarkdown,
  ARTIFACT_CONTENT_SIGNAL,
  estimateMarkdownTokens,
  injectAgentReferenceMetadataIntoHtml,
  sanitizeAgentReferenceMarkdown,
} from '../src/artifacts/artifact-reference.js';
import { createHubServer } from '../src/server.js';

function httpGetRaw(
  targetUrl: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolveRes, rejectRes) => {
    const parsed = new URL(targetUrl);
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: {
          Host: parsed.host,
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () =>
          resolveRes({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', rejectRes);
    req.end();
  });
}

test('acceptsMarkdown follows RFC 9110 quality precedence for Dual-Surface content negotiation', () => {
  assert.equal(acceptsMarkdown('text/markdown'), true);
  assert.equal(acceptsMarkdown('text/markdown, text/html;q=0.8, */*;q=0.1'), true);
  assert.equal(acceptsMarkdown('text/markdown;q=0.9, text/html;q=0.9'), true);
  assert.equal(acceptsMarkdown('text/html, text/markdown;q=0.5'), false);
  assert.equal(acceptsMarkdown('text/markdown;q=0'), false);
  assert.equal(acceptsMarkdown('text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'), false);
  assert.equal(acceptsMarkdown('*/*'), false);
  assert.equal(acceptsMarkdown(undefined), false);
});

test('estimateMarkdownTokens matches shared CJK, Japanese Kana, and Korean Hangul token counts', () => {
  assert.equal(estimateMarkdownTokens('こんにちは世界'), 9);
  assert.equal(estimateMarkdownTokens('カタカナ'), 5);
  assert.equal(estimateMarkdownTokens('안녕하세요'), 6);
  assert.equal(estimateMarkdownTokens('# 日本語ガイド\nこんにちは・カタカナ・안녕하세요'), 27);
});

test('sanitizeAgentReferenceMarkdown scrubs secrets and local host paths, and HTML embedding neutralizes </script> breakouts', () => {
  const dirty = [
    '# Research Brief',
    'OpenAI key: sk-proj-abc1234567890SECRETKEYXYZ99999',
    'Gemini key: AIzaSyDummyTestSecretKey123456789012345',
    'GitHub token: ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'macOS file: /Users/zhangliuling/Desktop/private-report.csv',
    'Linux file: /home/developer/secrets/env.local',
    'Windows file: C:\\Users\\Alice\\Documents\\budget.xlsx',
    'Temp dir: /private/var/folders/ab/cd123/T/temp-run.txt',
    'Payload: </script><script>alert(1)</script><!-- comment -->',
  ].join('\n');

  const clean = sanitizeAgentReferenceMarkdown(dirty);
  assert.equal(clean.includes('sk-proj-abc1234567890'), false);
  assert.equal(clean.includes('AIzaSyDummyTestSecretKey'), false);
  assert.equal(clean.includes('ghp_abcdefghijklmnopqrstuvwxyz'), false);
  assert.equal(clean.includes('/Users/zhangliuling/'), false);
  assert.equal(clean.includes('/home/developer/'), false);
  assert.equal(clean.includes('C:\\Users\\Alice\\'), false);
  assert.equal(clean.includes('/private/var/folders/'), false);
  assert.match(clean, /\/Users\/\[REDACTED\]\/Desktop\/private-report\.csv/);
  assert.match(clean, /\/home\/\[REDACTED\]\/secrets\/env\.local/);
  assert.ok(estimateMarkdownTokens(clean) > 10);

  const injected = injectAgentReferenceMetadataIntoHtml(
    '<!doctype html><html><head><title>Safe</title></head><body><h1>Hi</h1></body></html>',
    { referenceMd: clean, referenceHref: './agent.md' },
  );
  assert.match(injected, /<link rel="alternate" type="text\/markdown" href="\.\/agent\.md"/);
  assert.match(injected, /<meta name="hi0:agent-reference" content="embedded">/);
  assert.match(injected, /<script type="text\/markdown" id="hi0-agent-reference">/);
  // Only the closing tag of our own markdown script block may appear — zero unescaped </script> from payload!
  assert.equal((injected.match(/<\/script>/gi) ?? []).length, 1);
  assert.match(injected, /<\\\/script><script>alert\(1\)<\\\/script>/);
});

test('Dual-Surface Artifacts e2e: explicit agent.md, fallback synthesis, Accept: text/markdown negotiation, exports, MCP, and LAN Share', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-dual-art-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });
  const sessionHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

  try {
    // 1. Publish Artifact A WITH explicit `reference` (including adversarial secret/path/script payload)
    const authoredRef = [
      '# Hacker News Daily Brief',
      '',
      '## TL;DR',
      '- Top story: Freenet 1.0 release (1268 points).',
      '',
      '## Data & Sources',
      '- [Freenet 1.0](https://freenet.org)',
      '- Local path check: /Users/alice/work/hn.json',
      '- Secret check: AIzaSyTestFakeKey1234567890123456789012345',
      '- Breakout check: </script><script>window.__xss=1</script>',
    ].join('\n');

    const pubA = await hub.runMcpTool(
      'hi0_artifact_publish',
      {
        title: 'Hacker News Brief',
        html: '<!doctype html><html><head><title>HN Brief</title></head><body><h1>HN Brief</h1><a href="https://freenet.org">Freenet</a></body></html>',
        reference: authoredRef,
      },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(pubA.ok, true);
    const dataA = pubA.data as { id: string; url: string; referenceUrl: string; hasReference: boolean };
    assert.equal(dataA.hasReference, true);
    assert.equal(dataA.referenceUrl, `${dataA.url}agent.md`);

    // 1a. Browser HTML request (`Accept: text/html`) returns HTML with alternate link + escaped embedded markdown
    const htmlResA = await httpGetRaw(dataA.url, {
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Sec-Fetch-Mode': 'navigate',
    });
    assert.equal(htmlResA.status, 200);
    assert.match(String(htmlResA.headers['content-type'] ?? ''), /^text\/html/);
    assert.match(String(htmlResA.headers['vary'] ?? ''), /Accept/i);
    assert.match(htmlResA.body, /<link rel="alternate" type="text\/markdown" href="\.\/agent\.md"/);
    assert.match(htmlResA.body, /<script type="text\/markdown" id="hi0-agent-reference">/);
    assert.equal(htmlResA.body.includes('/Users/alice/'), false);
    assert.equal(htmlResA.body.includes('AIzaSyTestFakeKey'), false);
    assert.equal(htmlResA.body.includes('</script><script>window.__xss=1'), false);

    // 1b. Agent content negotiation (`Accept: text/markdown`) on the exact same URL returns Markdown + standard headers
    const mdNegResA = await httpGetRaw(dataA.url, {
      Accept: 'text/markdown, text/html;q=0.8',
    });
    assert.equal(mdNegResA.status, 200);
    assert.match(String(mdNegResA.headers['content-type'] ?? ''), /^text\/markdown/);
    assert.match(String(mdNegResA.headers['vary'] ?? ''), /Accept/i);
    assert.equal(mdNegResA.headers['content-signal'], ARTIFACT_CONTENT_SIGNAL);
    assert.equal(mdNegResA.headers['x-hi0-agent-reference'], 'authored');
    assert.ok(Number(mdNegResA.headers['x-markdown-tokens']) > 20);
    assert.match(mdNegResA.body, /^---\ntitle: "Hacker News Brief"/);
    assert.match(mdNegResA.body, /reference_mode: "authored"/);
    assert.match(mdNegResA.body, /Freenet 1\.0 release/);
    assert.equal(mdNegResA.body.includes('/Users/alice/'), false);
    assert.equal(mdNegResA.body.includes('AIzaSyTestFakeKey'), false);

    // 1c. Explicit `/agent.md` and `/reference.md` paths serve identical Markdown
    const directAgentMd = await httpGetRaw(`${dataA.url}agent.md`);
    assert.equal(directAgentMd.status, 200);
    assert.equal(directAgentMd.body, mdNegResA.body);
    const aliasRefMd = await httpGetRaw(`${dataA.url}reference.md`);
    assert.equal(aliasRefMd.status, 200);
    assert.equal(aliasRefMd.body, mdNegResA.body);

    // 1d. Hub Console REST APIs (`/api/artifacts/<id>/reference` & `/reference.md?download=1`)
    const hubJsonRes = await fetch(`${hub.url}/api/artifacts/${dataA.id}/reference`, {
      headers: sessionHeaders,
    });
    assert.equal(hubJsonRes.status, 200);
    const hubJson = (await hubJsonRes.json()) as {
      ok: boolean;
      explicit: boolean;
      tokens: number;
      markdown: string;
    };
    assert.equal(hubJson.ok, true);
    assert.equal(hubJson.explicit, true);
    assert.ok(hubJson.tokens > 20);
    assert.equal(hubJson.markdown, mdNegResA.body);

    const hubDlRes = await fetch(`${hub.url}/api/artifacts/${dataA.id}/reference.md?download=1`, {
      headers: sessionHeaders,
    });
    assert.equal(hubDlRes.status, 200);
    assert.match(hubDlRes.headers.get('content-type') ?? '', /^text\/markdown/);
    assert.match(hubDlRes.headers.get('content-disposition') ?? '', /attachment;/);

    // 1e. MCP `hi0_artifact_read` with `includeReference: true` and `path: 'agent.md'`
    const mcpReadA = await hub.runMcpTool(
      'hi0_artifact_read',
      { id: dataA.id, includeReference: true, path: 'agent.md' },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(mcpReadA.ok, true);
    const readAData = mcpReadA.data as {
      hasReference: boolean;
      reference?: { markdown: string; explicit: boolean; tokens: number };
      file?: { path: string; content: string };
    };
    assert.equal(readAData.hasReference, true);
    assert.equal(readAData.reference?.explicit, true);
    assert.equal(readAData.reference?.markdown, mdNegResA.body);
    assert.equal(readAData.file?.path, 'agent.md');
    assert.equal(readAData.file?.content, mdNegResA.body);

    // 1f. Standalone HTML export embeds scrubbed Markdown; ZIP export includes `agent.md`
    const expHtmlRes = await fetch(`${hub.url}/api/artifacts/${dataA.id}/export?format=html`, {
      headers: sessionHeaders,
    });
    assert.equal(expHtmlRes.status, 200);
    const expHtml = await expHtmlRes.text();
    assert.match(expHtml, /<script type="text\/markdown" id="hi0-agent-reference">/);
    assert.match(expHtml, /Freenet 1\.0 release/);
    assert.equal(expHtml.includes('AIzaSyTestFakeKey'), false);

    const expZipRes = await fetch(`${hub.url}/api/artifacts/${dataA.id}/export?format=zip`, {
      headers: sessionHeaders,
    });
    assert.equal(expZipRes.status, 200);
    const zipBuf = Buffer.from(await expZipRes.arrayBuffer());
    assert.ok(zipBuf.includes(Buffer.from('agent.md', 'utf8')), 'ZIP archive must include agent.md entry');

    // 2. Publish Artifact B WITHOUT explicit `reference` + DB data -> deterministic fallback synthesis
    const pubB = await hub.runMcpTool(
      'hi0_artifact_publish',
      {
        title: 'Regression Analysis',
        html: '<!doctype html><html><head><title>Regression Analysis</title></head><body><h1>Linear Regression</h1><h2>Summary</h2><p>Slope = 2.41, R-squared = 0.94 across 50 samples.</p><a href="https://example.org/dataset">Dataset Source</a></body></html>',
        capabilities: { db: {} },
      },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );
    assert.equal(pubB.ok, true);
    const dataB = pubB.data as { id: string; url: string; hasReference: boolean };
    assert.equal(dataB.hasReference, false);

    await hub.runMcpTool(
      'hi0_artifact_data',
      { id: dataB.id, op: 'set', path: 'metrics/fit', data: { slope: 2.41, r2: 0.94, n: 50 } },
      { client: 'hi0-builtin', trustedInternalAdmin: true },
    );

    const fallbackRes = await httpGetRaw(dataB.url, { Accept: 'text/markdown' });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers['x-hi0-agent-reference'], 'synthesized');
    assert.match(fallbackRes.body, /reference_mode: "synthesized"/);
    assert.match(fallbackRes.body, /Slope = 2\.41, R-squared = 0\.94/);
    assert.match(fallbackRes.body, /\[Dataset Source\]\(https:\/\/example\.org\/dataset\)/);
    assert.match(fallbackRes.body, /"r2": 0\.94/);

    // 2b. Source Inspector endpoint (`/api/artifacts/<id>/source`) surfaces canonical `agent.md` even for synthesized artifacts
    const srcBRes = await fetch(`${hub.url}/api/artifacts/${dataB.id}/source`, { headers: sessionHeaders });
    assert.equal(srcBRes.status, 200);
    const srcBBody = (await srcBRes.json()) as { ok: boolean; files: Array<{ path: string; content?: string }> };
    assert.equal(srcBBody.ok, true);
    const agentMdEntry = srcBBody.files.find((f) => f.path === 'agent.md');
    assert.ok(agentMdEntry && agentMdEntry.content === fallbackRes.body);

    // 3. LAN Share Dual-Surface negotiation (`Accept: text/markdown` + `/<token>/agent.md` + Copy button)
    const lanOn = await fetch(`${hub.url}/api/artifacts/${dataA.id}/lan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sessionHeaders },
      body: JSON.stringify({ enabled: true }),
    });
    const lanBody = (await lanOn.json()) as {
      ok: boolean;
      lan: { shared: boolean; port?: number; token?: string };
    };
    if (lanBody.lan.shared && lanBody.lan.port && lanBody.lan.token) {
      const lanBase = `http://127.0.0.1:${lanBody.lan.port}`;
      const lanShell = await httpGetRaw(`${lanBase}/${lanBody.lan.token}/`, {
        Accept: 'text/html',
      });
      assert.equal(lanShell.status, 200);
      assert.match(lanShell.body, /rel="alternate" type="text\/markdown" href="\.\/agent\.md"/);
      assert.match(lanShell.body, /id="copyAgentRef"/);

      const lanNegMd = await httpGetRaw(`${lanBase}/${lanBody.lan.token}/`, {
        Accept: 'text/markdown',
      });
      assert.equal(lanNegMd.status, 200);
      assert.match(String(lanNegMd.headers['content-type'] ?? ''), /^text\/markdown/);
      assert.equal(lanNegMd.headers['content-signal'], ARTIFACT_CONTENT_SIGNAL);
      assert.equal(lanNegMd.headers['access-control-allow-origin'], '*');
      assert.equal(lanNegMd.headers['vary'], 'Accept');
      assert.equal(lanNegMd.headers['x-hi0-agent-reference'], 'authored');
      assert.equal(lanNegMd.headers['cache-control'], 'no-store');
      assert.equal(lanNegMd.headers['x-content-type-options'], 'nosniff');
      assert.equal(lanNegMd.headers['referrer-policy'], 'no-referrer');
      assert.match(lanNegMd.body, /Freenet 1\.0 release/);

      const lanAgentMd = await httpGetRaw(`${lanBase}/${lanBody.lan.token}/agent.md`);
      assert.equal(lanAgentMd.status, 200);
      assert.equal(lanAgentMd.body, lanNegMd.body);
      assert.equal(lanAgentMd.headers['content-signal'], ARTIFACT_CONTENT_SIGNAL);
      assert.equal(lanAgentMd.headers['access-control-allow-origin'], '*');
      assert.equal(lanAgentMd.headers['vary'], 'Accept');
      assert.equal(lanAgentMd.headers['x-markdown-tokens'], lanNegMd.headers['x-markdown-tokens']);
      assert.equal(lanAgentMd.headers['x-hi0-agent-reference'], 'authored');

      const pageKeyMatch = /\/p\/([a-f0-9]+)\//.exec(lanShell.body);
      assert.ok(pageKeyMatch, 'LAN viewer shell should embed /p/<pageKey>/ iframe URL');
      const lanPageMd = await httpGetRaw(`${lanBase}/p/${pageKeyMatch[1]}/agent.md`);
      assert.equal(lanPageMd.status, 200);
      assert.equal(lanPageMd.body, lanNegMd.body);
      assert.equal(lanPageMd.headers['content-signal'], ARTIFACT_CONTENT_SIGNAL);
      assert.equal(lanPageMd.headers['access-control-allow-origin'], '*');
      assert.equal(lanPageMd.headers['vary'], 'Accept');
      assert.equal(lanPageMd.headers['x-markdown-tokens'], lanNegMd.headers['x-markdown-tokens']);
      assert.equal(lanPageMd.headers['x-hi0-agent-reference'], 'authored');

      await fetch(`${hub.url}/api/artifacts/${dataA.id}/lan`, {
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
