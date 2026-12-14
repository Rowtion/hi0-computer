import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

// Use node:module `register()` (Node 20.6+ / 22.14+) rather than `registerHooks()` (Node 22.15+).
const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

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
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');
const repoRoot = resolve(consoleRoot, '..', '..');

test('main.tsx stamps dataset.theme and dataset.hi0Theme synchronously before createRoot', () => {
  const mainSrc = readFileSync(resolve(consoleRoot, 'src/main.tsx'), 'utf8');
  const stampIdx = mainSrc.indexOf('applyInitialTheme');
  const rootIdx = mainSrc.indexOf('createRoot(');
  assert.ok(stampIdx !== -1 && stampIdx < rootIdx, 'main.tsx must stamp theme synchronously before createRoot');
});

test('Hi0Onboarding shows numeric % ONLY during downloading when real byte progress exists', async () => {
  const obMod = (await import('../src/onboarding/Hi0Onboarding')) as Record<string, unknown>;
  const resolveDownloadPercent = obMod.resolveDownloadPercent as
    | ((
        snap: {
          phase: string;
          ready: boolean;
          downloadedBytes: number;
          totalBytes: number;
          percent: number;
        } | null,
        confirmed: boolean,
      ) => number | null)
    | undefined;
  assert.equal(typeof resolveDownloadPercent, 'function', 'Hi0Onboarding must export resolveDownloadPercent');
  assert.equal(resolveDownloadPercent!(null, true), null);
  for (const phase of [
    'idle',
    'checking',
    'need_container_cli',
    'starting_engine',
    'verifying',
    'importing',
    'starting_vm',
  ]) {
    assert.equal(
      resolveDownloadPercent!(
        { phase, ready: false, downloadedBytes: 0, totalBytes: 0, percent: 0 },
        true,
      ),
      null,
      `Phase ${phase} must not fabricate a numeric percentage`,
    );
  }
  assert.equal(
    resolveDownloadPercent!(
      { phase: 'downloading', ready: false, downloadedBytes: 0, totalBytes: 0, percent: 0 },
      true,
    ),
    null,
    'Downloading with zero byte evidence must not show fake 0%',
  );
  assert.equal(
    resolveDownloadPercent!(
      { phase: 'downloading', ready: false, downloadedBytes: 512, totalBytes: 1024, percent: 50 },
      true,
    ),
    50,
  );
});

test('Hi0Onboarding orders Tier-1 MCP Apps hosts first and pre-checks unconnected Antigravity & ChatGPT/Codex', async () => {
  const {
    selectOnboardingClients,
    computeDefaultSelectedClientIds,
  } = await import('../src/onboarding/Hi0Onboarding');
  const makeClient = (
    id: 'claude-code' | 'codex' | 'antigravity' | 'claude-desktop' | 'cursor' | 'windsurf' | 'kiro',
    detected: boolean,
    connected: boolean,
  ) => ({
    id,
    name: id,
    userId: id,
    transport: 'stdio' as const,
    detected,
    connected,
    serverName: 'hi0',
    configPath: `/tmp/${id}`,
    endpoint: `http://127.0.0.1:17700/mcp?user=${id}`,
    manualCommand: '',
  });

  const sample = [
    makeClient('windsurf', true, false),
    makeClient('kiro', true, false),
    makeClient('claude-code', true, false),
    makeClient('cursor', false, false),
    makeClient('codex', true, false),
    makeClient('antigravity', true, false),
    makeClient('claude-desktop', true, true),
  ];

  const ordered = selectOnboardingClients(sample);
  assert.deepEqual(
    ordered.map((c) => c.id),
    ['antigravity', 'codex', 'claude-desktop', 'claude-code'],
  );

  // When only secondary clients are detected, onboarding falls back cleanly (max 6)
  const fallbackOnly = selectOnboardingClients([
    makeClient('windsurf', true, false),
    makeClient('kiro', true, false),
  ]);
  assert.deepEqual(
    fallbackOnly.map((c) => c.id),
    ['windsurf', 'kiro'],
  );

  // Only detected & unconnected Tier-1 hosts are pre-checked; already-connected claude-desktop and non-tier-1 claude-code are excluded
  assert.deepEqual(computeDefaultSelectedClientIds(sample), ['antigravity', 'codex']);

  // Onboarding CSS preserves Switch-2 circular orb toggles with >= 44px hit targets, :focus-visible ring,
  // top-safe flex centering (no top clipping), and zero blur / inner scrollbars
  const onboardingCss = readFileSync(resolve(consoleRoot, 'src/onboarding/onboarding.css'), 'utf8');
  assert.match(onboardingCss, /\.hi0-os-ob__orb-tile:focus-visible/);
  assert.match(onboardingCss, /\.hi0-os-ob__orb\s*\{[^}]*border-radius:\s*50%/s);
  assert.doesNotMatch(onboardingCss, /backdrop-filter\s*:\s*[^;]*blur\(/i);
  assert.doesNotMatch(onboardingCss, /\.hi0-os-ob__orb-grid\s*\{[^}]*overflow-y:\s*auto/i);

  // Ready-state orb picker retires progress card, uses accessible role="checkbox" orb toggles,
  // never renders disabled checkboxes for connected clients, and drops internal "MCP Apps" jargon badge
  const onboardingSrc = readFileSync(resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'), 'utf8');
  assert.doesNotMatch(onboardingSrc, /MCP Apps/);
  assert.doesNotMatch(onboardingSrc, /disabled=\{client\.connected/);
  assert.match(onboardingSrc, /role="checkbox"/);
  assert.match(onboardingSrc, /connectConnectedSummary/);

  // Empty Activity state shows clean text without the legacy green bullseye beacon icon
  const activitySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  assert.doesNotMatch(activitySrc, /hi0-act-empty__beacon/);

  // Console offline fallback replaces live desktop with dark "Hi0 Computer 未启动" screen (no stale wallpaper/takeover pill)
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /hi0-hub-offline/);
  assert.match(appSrc, /hi0-mcp-hub-offline/);
});

test('AgentActivityDrawer wires Working + Stop, single Locked takeover state (no redundant Manual pill), and Blocked egress domain quick-allow', async () => {
  const { AgentActivityDrawer } = await import('../src/agent-island');
  const workingHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: false,
      onOpenChange: () => undefined,
      controlState: 'AGENT_CONTROL',
      entries: [
        {
          actionId: '1',
          client: 'claude-code',
          tier: 'T1',
          tool: 'hi0_execute',
          summary: 'Running script',
          phaseTitle: 'Running script',
          status: 'running',
          startedAt: Date.now(),
          outputTail: '',
        },
      ],
      recentOutputs: [],
      recentClientCount: 1,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onPauseAgent: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(workingHtml, /data-action="stop-agent"/, 'Working state must render Stop action');

  const unlockedIdleHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: false,
      onOpenChange: () => undefined,
      controlState: 'HUMAN_TAKEOVER',
      controlLocked: false,
      entries: [
        {
          actionId: 'done-1',
          client: 'claude-code',
          tier: 'T1',
          tool: 'hi0_execute',
          summary: 'Completed script',
          status: 'ok',
          startedAt: Date.now() - 500,
          outputTail: '',
        },
      ],
      recentOutputs: [],
      recentClientCount: 1,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(unlockedIdleHtml, /data-state="ready"/, 'Unlocked HUMAN_TAKEOVER is quiet idle ready state, never redundant Manual');
  assert.doesNotMatch(unlockedIdleHtml, /data-action="hand-back"/, 'Unlocked idle must not nag with a Resume/Hand Back button');

  const emptyReadyHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: false,
      onOpenChange: () => undefined,
      controlState: 'HUMAN_TAKEOVER',
      controlLocked: false,
      entries: [],
      recentOutputs: [],
      recentClientCount: 1,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(emptyReadyHtml, /data-state="ready"/, 'Dynamic Island must remain persistently visible in Ready state even before any activity runs');

  const lockedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: false,
      onOpenChange: () => undefined,
      controlState: 'HUMAN_TAKEOVER',
      controlLocked: true,
      entries: [],
      recentOutputs: [],
      recentClientCount: 1,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onUnlockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(lockedHtml, /data-state="locked"/, 'Explicit human lock must render locked state');

  const egressBlockedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: false,
      onOpenChange: () => undefined,
      controlState: 'AGENT_CONTROL',
      entries: [],
      recentOutputs: [],
      recentClientCount: 1,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      blockedNotice: null,
      blockedEgressDomain: 'api.stripe.com',
      onQuickAllowDomain: () => undefined,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(egressBlockedHtml, /api\.stripe\.com/);
  assert.match(egressBlockedHtml, /data-action="allow-domain"/);
});

test('DockOutputsStack binds data-open on running dot and CredentialBindingsSection uses PasswordField + labels', async () => {
  const { DockOutputsStack } = await import('../src/components/DockOutputsStack');
  const { CredentialBindingsSection } = await import('../src/chat/CredentialBindingsSection');
  const dockHtml = renderToStaticMarkup(
    React.createElement(DockOutputsStack, {
      open: false,
      windowOpen: true,
      onOpenChange: () => undefined,
      outputs: [],
      onOpenOutput: () => undefined,
      onViewAllOutputs: () => undefined,
    }),
  );
  assert.match(dockHtml, /class="hi0-dock__dot"[^>]*data-open="true"/);

  const credHtml = renderToStaticMarkup(
    React.createElement(CredentialBindingsSection, {
      active: false,
      demoMode: false,
    }),
  );
  assert.match(credHtml, /<label/, 'CredentialBindingsSection must render explicit <label> elements');
  assert.match(
    credHtml,
    /type="password"[\s\S]*aria-pressed="false"/,
    'CredentialBindingsSection secret field must use PasswordField with show/hide toggle',
  );
});

test('Studio Kit v2 complies with Cloud & Abyss WCAG contrast, focus-visible, aria-labelledby, standalone matchMedia, and bilingual dictionary', () => {
  const studioSrc = readFileSync(resolve(repoRoot, 'packages/wland-hub/src/studio-kit.ts'), 'utf8');
  assert.doesNotMatch(studioSrc, /#647488|#848b99/, 'Studio Kit must replace low-contrast faint hex values');
  assert.match(studioSrc, /:focus-visible/, 'Studio Kit controls must define :focus-visible styles');
  assert.match(studioSrc, /aria-labelledby/, 'Studio Kit switch/select must wire aria-labelledby');
  assert.match(studioSrc, /secondaries\.slice\(0,\s*1\)/, 'Studio Kit must cap secondary actions to 1');
  assert.match(studioSrc, /if\s*\(\s*isStandalone\s*&&\s*\(spec\.title\s*\|\|\s*spec\.badge\)\s*\)/);
  assert.match(studioSrc, /addEventListener\(['"]change['"]/, 'Standalone Studio Kit must listen to matchMedia change');
  assert.match(studioSrc, /zh-Hans|撤销/, 'Studio Kit must include zh-Hans bilingual dictionary');

  const mcpBuildSrc = readFileSync(resolve(repoRoot, 'packages/wland-hub/scripts/build-mcp-app.mjs'), 'utf8');
  assert.match(
    mcpBuildSrc,
    /\[data-theme="light"\]\s*\.btn-accent\s*\{\s*color:\s*#ffffff;\s*\}/,
    'Light-theme .btn-accent must use #ffffff text on #a65d08 (--warn) for >= 4.5:1 WCAG AA contrast',
  );
});

test('allowBlockedEgressDomainViaApi preserves saved allowlist on failed GET and does not report success on failed PUT', async () => {
  const { allowBlockedEgressDomainViaApi } = await import('../src/agent-island');

  let putCalled = false;
  const failedGetOk = await allowBlockedEgressDomainViaApi('api.stripe.com', 'en', (async (url, init) => {
    if (init?.method === 'PUT') putCalled = true;
    return new Response('server error', { status: 500 });
  }) as typeof fetch);
  assert.equal(failedGetOk, false);
  assert.equal(putCalled, false, 'Failed GET must never overwrite allowedDomains via PUT');

  const malformedGetOk = await allowBlockedEgressDomainViaApi('api.stripe.com', 'en', (async (_url, init) => {
    if (init?.method === 'PUT') putCalled = true;
    return new Response(JSON.stringify({ ok: true, preferences: {} }), { status: 200 });
  }) as typeof fetch);
  assert.equal(malformedGetOk, false);
  assert.equal(putCalled, false, 'Missing allowedDomains array must never overwrite via PUT');

  const savedPayloads: Array<{ network?: { allowedDomains?: string[] } }> = [];
  let deleteCalled = false;
  const failedPutOk = await allowBlockedEgressDomainViaApi('api.stripe.com', 'en', (async (url, init) => {
    if (String(url).includes('/egress/violations') && init?.method === 'DELETE') {
      deleteCalled = true;
      return new Response('{}', { status: 200 });
    }
    if (init?.method === 'PUT') {
      savedPayloads.push(JSON.parse(String(init.body)) as { network?: { allowedDomains?: string[] } });
      return new Response(JSON.stringify({ ok: false }), { status: 502 });
    }
    return new Response(
      JSON.stringify({ ok: true, preferences: { network: { allowedDomains: ['github.com'] } } }),
      { status: 200 },
    );
  }) as typeof fetch);
  assert.equal(failedPutOk, false, 'Failed PUT must return false so alert is not dismissed');
  assert.equal(deleteCalled, false, 'Failed PUT must not clear egress violations');
  assert.deepEqual(savedPayloads.at(-1)?.network?.allowedDomains, ['github.com', 'api.stripe.com']);

  const successOk = await allowBlockedEgressDomainViaApi('api.stripe.com', 'zh-Hans', (async (url, init) => {
    if (String(url).includes('/egress/violations') && init?.method === 'DELETE') {
      deleteCalled = true;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (init?.method === 'PUT') {
      savedPayloads.push(JSON.parse(String(init.body)) as { network?: { allowedDomains?: string[] } });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ ok: true, preferences: { network: { allowedDomains: ['github.com'] } } }),
      { status: 200 },
    );
  }) as typeof fetch);
  assert.equal(successOk, true);
  assert.equal(deleteCalled, true);
  assert.deepEqual(savedPayloads.at(-1)?.network?.allowedDomains, ['github.com', 'api.stripe.com']);
});

test('stale lazy chunks and changed Hub consoleBuildId trigger clean reload', async () => {
  const { isStaleChunkError, shouldReloadForBuildId } = await import('../src/lib/lazy-with-reload');
  assert.equal(
    isStaleChunkError(new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:17700/assets/SettingsModal-old.js')),
    true,
  );
  assert.equal(isStaleChunkError(new Error('Importing a module script failed.')), true);
  assert.equal(isStaleChunkError(new Error('Regular runtime bug')), false);

  assert.equal(shouldReloadForBuildId(null, 'index-abc.js'), false);
  assert.equal(shouldReloadForBuildId('index-abc.js', 'index-abc.js'), false);
  assert.equal(shouldReloadForBuildId('index-abc.js', ''), false);
  assert.equal(shouldReloadForBuildId('index-abc.js', undefined), false);
  assert.equal(shouldReloadForBuildId('index-abc.js', 'index-def.js'), true);

  const mainSrc = readFileSync(resolve(consoleRoot, 'src/main.tsx'), 'utf8');
  assert.match(mainSrc, /<AppErrorBoundary>/, 'main.tsx must wrap the root tree in AppErrorBoundary');
  assert.match(mainSrc, /vite:preloadError/, 'main.tsx must recover cleanly from Vite preload errors');
});

test('Cloud light-mode Dynamic Island defines WCAG AA CTA/accent tokens and matches blocked state selector', async () => {
  const checkScriptUrl = pathToFileURL(
    resolve(repoRoot, 'packages/design-system/scripts/check-design-system.mjs'),
  ).href;
  const { contrastRatio } = (await import(checkScriptUrl)) as {
    contrastRatio: (a: string, b: string) => number;
  };

  const diCss = readFileSync(
    resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'),
    'utf8',
  );

  // Strictly matte (glassBlur: 0px)
  assert.doesNotMatch(diCss, /backdrop-filter\s*:\s*[^;]*blur\s*\(/i);

  // Light-mode shell defines --hi0-accent-text: #1868c4 (>= 4.5:1 on white shell & #f5f6f8 card)
  const lightShellBlock = diCss.match(/:root\[data-theme='light'\]\s+\.hi0-di-shell\s*\{([^}]*)\}/);
  assert.ok(lightShellBlock, 'Cloud Dynamic Island must define :root[data-theme="light"] .hi0-di-shell');
  assert.match(lightShellBlock[1], /--hi0-accent-text:\s*#1868c4\s*;/i);
  assert.ok(contrastRatio('#1868c4', '#ffffff') >= 4.5);
  assert.ok(contrastRatio('#1868c4', '#f5f6f8') >= 4.5);

  // Light-mode alert selector matches both [data-state='alert'] and [data-state='blocked']
  assert.match(
    diCss,
    /:root\[data-theme='light'\]\s+\.hi0-di-shell\[data-state='alert'\],\s*:root\[data-theme='light'\]\s+\.hi0-di-shell\[data-state='blocked'\]\s*\{/,
  );

  // Light-mode pill CTAs (base, --stop, --handback, plus hover) exist and satisfy WCAG AA >= 4.5:1
  const extractPair = (selectorPattern: RegExp) => {
    const m = diCss.match(selectorPattern);
    assert.ok(m, `Missing Cloud Dynamic Island rule for ${selectorPattern}`);
    const bg = m[1].match(/background:\s*(#[0-9a-fA-F]{6})/);
    const fg = m[1].match(/color:\s*(#[0-9a-fA-F]{6})/);
    assert.ok(bg && fg, `Rule ${selectorPattern} must specify matte hex background and color`);
    return { bg: bg[1], fg: fg[1] };
  };

  for (const [label, re] of [
    ['pill-cta', /:root\[data-theme='light'\]\s+\.hi0-di-pill-cta\s*\{([^}]*)\}/],
    ['pill-cta:hover', /:root\[data-theme='light'\]\s+\.hi0-di-pill-cta:hover\s*\{([^}]*)\}/],
    ['pill-cta--stop', /:root\[data-theme='light'\]\s+\.hi0-di-pill-cta--stop\s*\{([^}]*)\}/],
    ['pill-cta--stop:hover', /:root\[data-theme='light'\]\s+\.hi0-di-pill-cta--stop:hover\s*\{([^}]*)\}/],
    ['pill-cta--handback', /:root\[data-theme='light'\]\s+\.hi0-di-pill-cta--handback\s*\{([^}]*)\}/],
    ['pill-cta--handback:hover', /:root\[data-theme='light'\]\s+\.hi0-di-pill-cta--handback:hover\s*\{([^}]*)\}/],
  ] as const) {
    const { fg, bg } = extractPair(re);
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 4.5, `${label} (${fg} on ${bg}) contrast ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
});

test('Quick Look Studio iframe CSP allows loopback/hi0.localhost origins and MCP embed routes external opens via hi0-mcp-open-url', async () => {
  const indexHtml = readFileSync(resolve(consoleRoot, 'index.html'), 'utf8');
  assert.match(
    indexHtml,
    /frame-src\s+'self'\s+http:\/\/127\.0\.0\.1:\*\s+http:\/\/localhost:\*\s+http:\/\/hi0\.localhost:\*\s+http:\/\/\*\.hi0\.localhost:\*;/,
    'index.html CSP must allow local loopback and hi0.localhost Studio iframes',
  );

  const qlSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );
  assert.doesNotMatch(
    qlSrc,
    /\bwindow\.open\s*\(/,
    'SpaceQuickLookOverlay must route external opens via openQuickLookExternalUrl instead of raw window.open',
  );

  const { isMcpEmbedWindow, openQuickLookExternalUrl } = await import(
    '../src/components/SpaceQuickLookOverlay'
  );

  assert.equal(isMcpEmbedWindow('?mcp=1&theme=light'), true);
  assert.equal(isMcpEmbedWindow('?theme=light'), false);

  // In MCP embed mode, posts hi0-mcp-open-url to parent (resolving relative URLs against location.href)
  const posted: Array<{ msg: unknown; origin: string }> = [];
  const opened: string[] = [];
  const parentStub = {
    postMessage: (msg: unknown, origin: string) => {
      posted.push({ msg, origin });
    },
  };
  openQuickLookExternalUrl('https://example.com/docs', {
    win: {
      location: { search: '?mcp=1', href: 'http://localhost:17700/?mcp=1' },
      parent: parentStub,
      open: (u) => opened.push(u),
    },
  });
  openQuickLookExternalUrl('/api/mcp-app-proxy/frame/tok123?__hi0_theme=light', {
    win: {
      location: { search: '?mcp=1', href: 'http://hi0.localhost:17700/?mcp=1' },
      parent: parentStub,
      open: (u) => opened.push(u),
    },
  });
  assert.deepEqual(posted, [
    { msg: { type: 'hi0-mcp-open-url', url: 'https://example.com/docs' }, origin: '*' },
    {
      msg: {
        type: 'hi0-mcp-open-url',
        url: 'http://hi0.localhost:17700/api/mcp-app-proxy/frame/tok123?__hi0_theme=light',
      },
      origin: '*',
    },
  ]);
  assert.equal(opened.length, 0);

  // Outside MCP embed mode, opens directly in a new tab
  posted.length = 0;
  openQuickLookExternalUrl('http://127.0.0.1:17700/api/mcp-app-proxy/frame/tok123', {
    win: {
      location: { search: '', href: 'http://127.0.0.1:17700/' },
      parent: parentStub,
      open: (u) => opened.push(u),
    },
  });
  assert.equal(posted.length, 0);
  assert.deepEqual(opened, ['http://127.0.0.1:17700/api/mcp-app-proxy/frame/tok123']);

  // Non-http(s) URLs are rejected
  opened.length = 0;
  openQuickLookExternalUrl('javascript:alert(1)', {
    win: {
      location: { search: '?mcp=1', href: 'http://127.0.0.1:17700/?mcp=1' },
      parent: parentStub,
      open: (u) => opened.push(u),
    },
  });
  assert.equal(posted.length, 0);
  assert.equal(opened.length, 0);
});
