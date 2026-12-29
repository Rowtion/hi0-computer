import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HostMcpClientStatus } from '../src/onboarding/ai-agents';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function makeBuiltinClient(
  id: HostMcpClientStatus['id'],
  overrides: Partial<HostMcpClientStatus> = {},
): HostMcpClientStatus {
  return {
    id,
    name: id,
    userId: id,
    transport: 'stdio',
    detected: true,
    configured: false,
    connected: false,
    liveHandshake: false,
    lastSeenAt: null,
    serverName: 'hi0',
    configPath: `/tmp/${id}.json`,
    endpoint: `http://127.0.0.1:1108/mcp?user=${id}`,
    manualCommand: 'claude mcp add hi0 -- HI0_TOKEN=<YOUR_HI0_TOKEN>',
    ...overrides,
  };
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('mcp-clients-store records errors on HTTP, payload, and network failures while keeping loaded false until recovery', async () => {
  const store = await import('../src/stores/mcp-clients-store');
  const { LiveAnnouncerProvider } = await import('../src/ui');
  const { ExternalMcpSettingsSection } = await import(
    '../src/settings/ExternalMcpSettingsSection'
  );
  const { ExternalAgentAccessRow } = await import('../src/settings/ExternalAgentAccessRow');
  const { getLocale, loadI18nNamespace, setLocale } = await import('../src/i18n');

  const prevLocale = getLocale();
  const originalFetch = globalThis.fetch;

  const renderSection = () =>
    renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(ExternalMcpSettingsSection, { active: true }),
      ),
    );

  const renderAccessRow = () =>
    renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(ExternalAgentAccessRow, { active: true }),
      ),
    );

  try {
    await setLocale('en', { persist: false });
    await loadI18nNamespace('settings', 'en');

    // 1. Initial state before any fetch: loading spinner, no unavailable badge
    const initialHtml = renderSection();
    assert.match(initialHtml, /Testing…/);
    assert.doesNotMatch(initialHtml, /data-mcp-discovery-error="true"/);
    assert.doesNotMatch(renderAccessRow(), /data-mcp-status="unavailable"/);

    // 2. Non-OK HTTP 500 response records error, keeps loaded=false, renders inline error card + unavailable badge
    globalThis.fetch = (async () =>
      makeJsonResponse(500, { ok: false, error: 'connect ECONNREFUSED 127.0.0.1:1108' })) as typeof fetch;

    await store.refreshMcpClients({ showLoading: true });
    const httpErrHtml = renderSection();
    assert.doesNotMatch(httpErrHtml, /Testing…/);
    assert.match(httpErrHtml, /data-mcp-discovery-error="true"/);
    assert.match(httpErrHtml, /role="alert"/);
    assert.match(httpErrHtml, /Couldn’t check local AI apps/);
    assert.match(httpErrHtml, /Technical details/);
    assert.match(httpErrHtml, /data-action="retry-mcp-discovery"/);
    assert.match(httpErrHtml, /Retry/);

    const accessErrHtml = renderAccessRow();
    assert.match(accessErrHtml, /data-mcp-status="unavailable"/);
    assert.match(accessErrHtml, /Status unavailable/);

    // 3. Falsy data.ok payload updates error while keeping loaded=false
    globalThis.fetch = (async () =>
      makeJsonResponse(200, { ok: false, error: 'MCP registry unavailable' })) as typeof fetch;
    await store.refreshMcpClients();
    assert.match(renderSection(), /data-mcp-discovery-error="true"/);
    assert.match(renderAccessRow(), /data-mcp-status="unavailable"/);

    // 4. Thrown network error records error while keeping loaded=false
    globalThis.fetch = (async () => {
      throw new Error('Failed to fetch');
    }) as typeof fetch;
    await store.refreshMcpClients({ showLoading: true });
    assert.match(renderSection(), /data-mcp-discovery-error="true"/);
    assert.match(renderAccessRow(), /data-mcp-status="unavailable"/);

    // 5. Recovery: ok: true payload sets loaded=true, clears error, renders detected clients
    const claudeClient = makeBuiltinClient('claude-code', {
      detected: true,
      configured: false,
    });
    globalThis.fetch = (async () =>
      makeJsonResponse(200, {
        ok: true,
        clients: [claudeClient],
        users: [],
      })) as typeof fetch;
    await store.refreshMcpClients({ showLoading: true });

    const recoveredHtml = renderSection();
    assert.doesNotMatch(recoveredHtml, /data-mcp-discovery-error="true"/);
    assert.doesNotMatch(recoveredHtml, /data-mcp-refresh-warning="true"/);
    assert.match(recoveredHtml, /data-mcp-client-row="claude-code"/);

    const recoveredAccessHtml = renderAccessRow();
    assert.doesNotMatch(recoveredAccessHtml, /data-mcp-status="unavailable"/);
    assert.match(recoveredAccessHtml, /data-mcp-status="neutral"/);

    // 6. Background poll failure after initial load preserves client rows and shows non-destructive warning
    globalThis.fetch = (async () =>
      makeJsonResponse(503, { error: 'Service temporarily unavailable' })) as typeof fetch;
    await store.refreshMcpClients();

    const staleWarningHtml = renderSection();
    assert.match(staleWarningHtml, /data-mcp-client-row="claude-code"/);
    assert.match(staleWarningHtml, /data-mcp-refresh-warning="true"/);
    assert.match(staleWarningHtml, /Couldn’t refresh local AI apps/);
    assert.doesNotMatch(staleWarningHtml, /data-mcp-discovery-error="true"/);

    // 7. Subsequent poll with identical payload digest clears the background refresh warning
    globalThis.fetch = (async () =>
      makeJsonResponse(200, {
        ok: true,
        clients: [claudeClient],
        users: [],
      })) as typeof fetch;
    await store.refreshMcpClients();

    const clearedWarningHtml = renderSection();
    assert.match(clearedWarningHtml, /data-mcp-client-row="claude-code"/);
    assert.doesNotMatch(clearedWarningHtml, /data-mcp-refresh-warning="true"/);
  } finally {
    globalThis.fetch = originalFetch;
    await setLocale(prevLocale, { persist: false });
  }
});

test('ExternalMcpSettingsSection blocks placeholder clipboard copies and surfaces open-client errors and manual hints', () => {
  const sectionSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ExternalMcpSettingsSection.tsx'),
    'utf8',
  );

  // Manual config copy must throw on !res.ok || !data?.ok and reject <YOUR_HI0_TOKEN> placeholders
  assert.match(sectionSrc, /if \(!res\.ok \|\| !data\?\.ok\) \{\s*throw new Error\(/);
  assert.match(sectionSrc, /snippet\.includes\('<YOUR_HI0_TOKEN>'\)/);
  assert.doesNotMatch(sectionSrc, /\?\s*data\.manualCommand\s*:\s*client\.manualCommand/);

  // Copy error path announces assertively
  assert.match(
    sectionSrc,
    /settings\.externalAgent\.copyError[\s\S]{0,250}announce\(formatted\.summary,\s*\{\s*politeness:\s*'assertive'\s*\}\)/,
  );

  // handleOpenClient inspects res.ok, data?.ok, and data.opened and surfaces inline feedback
  assert.match(sectionSrc, /\/api\/mcp\/clients\/\$\{encodeURIComponent\(clientId\)\}\/open/);
  assert.match(sectionSrc, /settings\.mcp\.openClientError/);
  assert.match(sectionSrc, /settings\.mcp\.openClientManualHint/);
  assert.match(sectionSrc, /if \(!data\.opened\)/);

  // Retry button invokes refreshMcpClients({ showLoading: true })
  assert.match(sectionSrc, /refreshMcpClients\(\{\s*showLoading:\s*true\s*\}\)/);
});

test('Hi0Onboarding remains gated on mcpClientsStore.loaded so discovery failures do not initialize empty defaults', () => {
  const onboardingSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'),
    'utf8',
  );
  assert.match(onboardingSrc, /if \(!open \|\| !mcpClientsStore\.loaded\) return;/);
});
