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
  assert.ok(
    mainSrc.includes('window.hi0Native?.setTheme?.(pref)'),
    'main.tsx must forward theme preference (light | dark | system) to native shell',
  );
});

test('App.tsx forwards themePreference (including system) to window.hi0Native.setTheme', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.ok(
    appSrc.includes('window.hi0Native?.setTheme?.(themePreference)'),
    'App.tsx must forward themePreference (light | dark | system) to native shell',
  );
});

test('index.html defines CSP-safe early light/dark canvas styles without loosening script-src', () => {
  const html = readFileSync(resolve(consoleRoot, 'index.html'), 'utf8');
  assert.ok(
    html.includes("script-src 'self' 'wasm-unsafe-eval'"),
    'index.html must preserve strict script-src without unsafe-inline',
  );
  assert.ok(html.includes('<style>'), 'index.html must include an inline style block for early canvas paint');
  assert.ok(html.includes('color-scheme: light dark'), 'inline style must set color-scheme: light dark');
  assert.ok(html.includes('#F9F9FA'), 'inline style must define canonical light canvas #F9F9FA');
  assert.ok(html.includes('#05070A'), 'inline style must define canonical dark canvas #05070A');
});

test('Hi0Onboarding permanently removes legacy v0.3 4-row runtime image download card and wave shader', () => {
  const src = readFileSync(resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'), 'utf8');
  assert.doesNotMatch(src, /WAVE_FS_SRC|WaveBackgroundCanvas|resolveDownloadPercent/);
  assert.doesNotMatch(src, /onboarding\.os\.taskDownload|onboarding\.os\.taskVerify|onboarding\.os\.taskBoot/);
  assert.doesNotMatch(src, /hi0-os-ob__row\b|hi0-os-ob__pct\b/);
});

test('Hi0Onboarding orders the 6 Tier-1 clients strictly and pre-checks unconnected Antigravity & ChatGPT · Codex', async () => {
  const {
    selectOnboardingClients,
    computeDefaultSelectedClientIds,
  } = await import('../src/onboarding/Hi0Onboarding');
  const { BUILTIN_AGENT_META, TIER1_AGENT_IDS, filterTier1Clients } = await import(
    '../src/onboarding/ai-agents'
  );
  assert.deepEqual(TIER1_AGENT_IDS, [
    'antigravity',
    'codex',
    'claude-desktop',
    'cursor',
    'claude-code',
    'gemini-cli',
    'windsurf',
    'vscode',
    'opencode',
  ]);
  assert.equal(BUILTIN_AGENT_META.cursor.name, 'Cursor');
  assert.equal(BUILTIN_AGENT_META['gemini-cli'].name, 'Gemini CLI');
  assert.equal(BUILTIN_AGENT_META['gemini-cli'].openTipKey, 'onboarding.agents.openTip.terminal');
  assert.equal(BUILTIN_AGENT_META['gemini-cli'].connectHintKey, 'onboarding.agents.connectHint.terminal');
  assert.equal(BUILTIN_AGENT_META.windsurf.name, 'Windsurf');
  assert.equal(BUILTIN_AGENT_META.vscode.name, 'VS Code');
  assert.equal(BUILTIN_AGENT_META.opencode.name, 'OpenCode');

  const makeClient = (
    id: string,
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
    endpoint: `http://127.0.0.1:1108/mcp?user=${id}`,
    manualCommand: '',
  });

  const rawSample = [
    makeClient('windsurf', true, false),
    makeClient('vscode', true, false),
    makeClient('opencode', true, false),
    makeClient('kiro', true, false),
    makeClient('gemini-cli', true, false),
    makeClient('claude-code', true, false),
    makeClient('cursor', false, false),
    makeClient('codex', true, false),
    makeClient('antigravity', true, false),
    makeClient('claude-desktop', true, true),
  ];
  const sample = filterTier1Clients(rawSample);

  const ordered = selectOnboardingClients(sample);
  assert.deepEqual(
    ordered.map((c) => c.id),
    [
      'antigravity',
      'codex',
      'claude-desktop',
      'claude-code',
      'gemini-cli',
      'windsurf',
      'vscode',
      'opencode',
    ],
  );

  // When only Gemini CLI is detected, onboarding exposes it in the connection checklist
  const geminiOnly = selectOnboardingClients(
    filterTier1Clients([makeClient('gemini-cli', true, false)]),
  );
  assert.deepEqual(
    geminiOnly.map((c) => ({ id: c.id, name: c.name })),
    [{ id: 'gemini-cli', name: 'Gemini CLI' }],
  );

  // Non-Tier-1 clients are filtered out cleanly
  assert.deepEqual(
    selectOnboardingClients(filterTier1Clients([makeClient('kiro', true, false), makeClient('goose', true, false)])),
    [],
  );

  // Only detected & unconnected pre-check hosts (or any client needing upgrade) are pre-checked
  assert.deepEqual(computeDefaultSelectedClientIds(sample), ['antigravity', 'codex']);
  assert.deepEqual(
    computeDefaultSelectedClientIds(
      filterTier1Clients([
        { ...makeClient('claude-code', true, false), needsUpgrade: true },
        makeClient('cursor', true, false),
      ]),
    ),
    ['claude-code'],
  );

  // Port-independent onboarding gate skips onboarding cleanly on upgrades across Hub ports
  const { resolveInitialOnboardingGate, resolveOnboardingFromServer } = await import(
    '../src/onboarding/onboarding-gate'
  );
  assert.equal(resolveInitialOnboardingGate({ search: '', doneFlag: null }), 'checking');
  assert.equal(resolveInitialOnboardingGate({ search: '', doneFlag: 'true' }), 'done');
  assert.equal(resolveInitialOnboardingGate({ search: '?onboarding=1', doneFlag: 'true' }), 'open');
  assert.equal(resolveInitialOnboardingGate({ search: '?embed=1', doneFlag: null }), 'done');
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true, vm: { waylandReady: false, vmRunning: false }, bootstrap: { phase: 'starting_vm', imagePresent: true } },
    }),
    'skip',
  );
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: false },
      status: { ok: true, vm: { waylandReady: false }, bootstrap: { phase: 'idle' } },
    }),
    'open',
  );
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true, vm: { waylandReady: false }, bootstrap: { phase: 'checking' } },
    }),
    'retry',
  );
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: {
        ok: true,
        vm: { waylandReady: false, vmRunning: false },
        bootstrap: { phase: 'downloading', imagePresent: true },
      },
    }),
    'open',
    'Upgrading an existing image during downloading/verifying/importing must keep onboarding progress card open',
  );

  // Onboarding CSS preserves Switch-2 circular orb toggles with >= 44px hit targets, :focus-visible ring,
  // top-safe flex centering (no top clipping), and zero blur / inner scrollbars
  const onboardingCss = readFileSync(resolve(consoleRoot, 'src/onboarding/onboarding.css'), 'utf8');
  assert.match(onboardingCss, /\.hi0-os-ob__orb-tile:focus-visible/);
  assert.match(onboardingCss, /\.hi0-os-ob__orb\s*\{[^}]*border-radius:\s*50%/s);
  assert.doesNotMatch(onboardingCss, /backdrop-filter\s*:\s*[^;]*blur\(/i);
  assert.doesNotMatch(onboardingCss, /\.hi0-os-ob__orb-grid\s*\{[^}]*overflow-y:\s*auto/i);

  // Ready-state v0.4 voice/brain card leads with Gemini Live Voice + optional secondary MCP app picker,
  // preserves accessible role="checkbox" orb toggles, stops 450ms bootstrap poll on isReady, and keeps WebGL wave shader
  const { ONBOARDING_QUICK_PROVIDERS } = await import('../src/onboarding/Hi0Onboarding');
  assert.equal(ONBOARDING_QUICK_PROVIDERS[0]?.id, 'gemini');
  assert.equal(ONBOARDING_QUICK_PROVIDERS[0]?.supportsLiveVoice, true);
  assert.ok(ONBOARDING_QUICK_PROVIDERS.some((p) => p.id === 'openai'));
  assert.ok(ONBOARDING_QUICK_PROVIDERS.some((p) => p.id === 'anthropic'));
  assert.ok(ONBOARDING_QUICK_PROVIDERS.some((p) => p.id === 'openrouter'));
  const onboardingSrc =
    readFileSync(resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'), 'utf8') +
    '\n' +
    readFileSync(resolve(consoleRoot, 'src/onboarding/OnboardingByokBrainForm.tsx'), 'utf8');
  assert.doesNotMatch(onboardingSrc, /MCP Apps/);
  assert.doesNotMatch(onboardingSrc, /disabled=\{client\.connected/);
  assert.doesNotMatch(onboardingSrc, /WAVE_FS_SRC|WaveBackgroundCanvas/);
  assert.match(onboardingSrc, /if \(!open \|\| !confirmed \|\| isReady\) return;/);
  assert.match(onboardingSrc, /role="checkbox"/);
  assert.match(onboardingSrc, /<RadioGroup\.Root\b/);
  assert.match(onboardingSrc, /connectConnectedSummary/);
  assert.match(onboardingSrc, /\/api\/managed\/providers\/config/);

  // Empty Activity state shows clean text without the legacy green bullseye beacon icon,
  // and Settings tabs (McpSettingsSection / ResourcesSettingsSection) no longer live inside Activity
  const activitySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  assert.doesNotMatch(activitySrc, /hi0-act-empty__beacon/);
  assert.doesNotMatch(activitySrc, /McpSettingsSection|ResourcesSettingsSection/);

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

  // Between tool calls while still in AGENT_CONTROL, Dynamic Island stays in the single unified working pill
  // with Stop (never flashing a separate "Agent Running [Take Over]" pill)
  const agentGapHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: false,
      onOpenChange: () => undefined,
      controlState: 'AGENT_CONTROL',
      entries: [
        {
          actionId: 'done-gap-1',
          client: 'antigravity',
          tier: 'T0',
          tool: 'hi0_execute',
          summary: 'Browse GitHub Trending',
          phaseTitle: 'Browse GitHub Trending',
          status: 'ok',
          startedAt: Date.now() - 3000,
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
  assert.match(agentGapHtml, /data-state="working"/, 'AGENT_CONTROL tool gap must remain in working state');
  assert.match(agentGapHtml, /data-action="stop-agent"/, 'AGENT_CONTROL tool gap must keep unified Stop action');
  assert.doesNotMatch(agentGapHtml, /data-action="take-over"/, 'Separate Take Over button must be retired');

  // Settled Activity glyphs never render pass/fail checkmarks or error crosses
  const { PhaseStatusCircle, RunCompletionRing } = await import('../src/agent-island/PhaseGlyphs');
  const settledPhaseHtml = renderToStaticMarkup(
    React.createElement(PhaseStatusCircle, { status: 'error', size: 18 }),
  );
  assert.doesNotMatch(settledPhaseHtml, /--error|--ok|<svg/i, 'Settled phase indicator must stay neutral without pass/fail icons');
  const settledRingHtml = renderToStaticMarkup(
    React.createElement(RunCompletionRing, { segments: ['done'], status: 'error', size: 22 }),
  );
  assert.equal(settledRingHtml, '', 'Settled runs must omit pass/fail completion ring badges');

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

test('DockOutputsStack binds data-open on running dot, omits hover tooltip/popover, and custom agent prompts omit raw bearer tokens by default', async () => {
  const { DockOutputsStack } = await import('../src/components/DockOutputsStack');
  const { buildCustomAgentConnectPrompt } = await import(
    '../src/onboarding/custom-agent-prompt'
  );
  const dockHtml = renderToStaticMarkup(
    React.createElement(DockOutputsStack, {
      windowOpen: true,
      outputs: [],
      onToggleOutputs: () => undefined,
    }),
  );
  assert.match(dockHtml, /class="hi0-dock__dot"[^>]*data-open="true"/);
  assert.doesNotMatch(dockHtml, /hi0-dock-stack-popover/);

  const dockSrc = readFileSync(resolve(consoleRoot, 'src/components/DockOutputsStack.tsx'), 'utf8');
  assert.doesNotMatch(dockSrc, /<Tooltip\b|hi0-dock-stack-popover/);
  assert.match(dockSrc, /hi0-dock-stack-peek/);

  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.doesNotMatch(consoleCss, /\.hi0-dock-stack-popover\b/);

  const secret = 'hi0_super_secret_token_999';
  const defaultPrompt = buildCustomAgentConnectPrompt({
    origin: 'http://127.0.0.1:1108',
    token: secret,
    locale: 'en',
  });
  assert.ok(!defaultPrompt.includes(secret), 'default prompt must not leak raw bearer token');
  assert.ok(defaultPrompt.includes('<YOUR_HI0_TOKEN>'));

  const optedInPrompt = buildCustomAgentConnectPrompt({
    origin: 'http://127.0.0.1:1108',
    token: secret,
    locale: 'en',
    includeToken: true,
  });
  assert.ok(optedInPrompt.includes(secret), 'explicit includeToken opt-in must include bearer token');
});

test('MCP App live-desktop build complies with Cloud & Abyss WCAG AA contrast', () => {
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
  const failedGetOk = await allowBlockedEgressDomainViaApi('api.stripe.com', 'en', (async (_url, init) => {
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
    isStaleChunkError(new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:1108/assets/SettingsModal-old.js')),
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
    /frame-src\s+'self'\s+http:\/\/127\.0\.0\.1:\*\s+http:\/\/localhost:\*\s+http:\/\/hi0\.localhost:\*\s+http:\/\/\*\.hi0\.localhost:\*\s+http:\/\/\*\.a\.localhost:\*;/,
    'index.html CSP must allow local loopback, hi0.localhost Studio, and *.a.localhost Artifact iframes',
  );
  assert.match(
    indexHtml,
    /img-src[^;]*https:\/\/picsum\.photos\s+https:\/\/fastly\.picsum\.photos/,
    'index.html CSP img-src must allow curated wallpapers from picsum.photos / fastly.picsum.photos',
  );
  assert.match(
    indexHtml,
    /connect-src[^;]*https:\/\/picsum\.photos\s+https:\/\/fastly\.picsum\.photos/,
    'index.html CSP connect-src must allow curated wallpaper fetches from picsum.photos / fastly.picsum.photos',
  );

  const browserCss = readFileSync(resolve(consoleRoot, 'src/components/hi0-browser.css'), 'utf8');
  assert.match(
    browserCss,
    /\.hi0-browser-newtab__input:focus-visible\s*\{[^}]*outline:\s*none/,
    'New Tab search input must suppress rectangular :focus-visible outline inside rounded pill',
  );

  const wlandStageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.match(
    wlandStageSrc,
    /onSinkBeforeInputCapture/,
    'WlandStage must deduplicate synthetic keydown + beforeinput insertText on wland IME sink',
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
    '../src/components/quick-look-helpers'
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
      location: { search: '?mcp=1', href: 'http://localhost:1108/?mcp=1' },
      parent: parentStub,
      open: (u) => opened.push(u),
    },
  });
  openQuickLookExternalUrl('/api/mcp-app-proxy/frame/tok123?__hi0_theme=light', {
    win: {
      location: { search: '?mcp=1', href: 'http://hi0.localhost:1108/?mcp=1' },
      parent: parentStub,
      open: (u) => opened.push(u),
    },
  });
  assert.deepEqual(posted, [
    { msg: { type: 'hi0-mcp-open-url', url: 'https://example.com/docs' }, origin: '*' },
    {
      msg: {
        type: 'hi0-mcp-open-url',
        url: 'http://hi0.localhost:1108/api/mcp-app-proxy/frame/tok123?__hi0_theme=light',
      },
      origin: '*',
    },
  ]);
  assert.equal(opened.length, 0);

  // Outside MCP embed mode, opens directly in a new tab
  posted.length = 0;
  openQuickLookExternalUrl('http://127.0.0.1:1108/api/mcp-app-proxy/frame/tok123', {
    win: {
      location: { search: '', href: 'http://127.0.0.1:1108/' },
      parent: parentStub,
      open: (u) => opened.push(u),
    },
  });
  assert.equal(posted.length, 0);
  assert.deepEqual(opened, ['http://127.0.0.1:1108/api/mcp-app-proxy/frame/tok123']);

  // Non-http(s) URLs are rejected
  opened.length = 0;
  openQuickLookExternalUrl('javascript:alert(1)', {
    win: {
      location: { search: '?mcp=1', href: 'http://127.0.0.1:1108/?mcp=1' },
      parent: parentStub,
      open: (u) => opened.push(u),
    },
  });
  assert.equal(posted.length, 0);
  assert.equal(opened.length, 0);
});

test('UX P0-3 Dynamic Island state machine distinguishes PAUSED, unified AGENT_CONTROL working, AWAITING_HUMAN, and locked state', async () => {
  const { AgentActivityDrawer } = await import('../src/agent-island');

  const baseProps = {
    open: false,
    onOpenChange: () => undefined,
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
    onPauseAgent: () => undefined,
    onResumeAgent: () => undefined,
    onOpenOutput: () => undefined,
  };

  // 1. Explicit PAUSED state renders paused pill + Resume CTA
  const pausedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...baseProps,
      controlState: 'PAUSED',
    }),
  );
  assert.match(pausedHtml, /data-state="paused"/);
  assert.match(pausedHtml, /data-action="resume-agent"/);

  // 2. AGENT_CONTROL (including between tool calls) stays in unified working pill with Stop CTA (no separate Take Over)
  const shieldIdleHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...baseProps,
      controlState: 'AGENT_CONTROL',
    }),
  );
  assert.match(shieldIdleHtml, /data-state="working"/);
  assert.match(shieldIdleHtml, /data-action="stop-agent"/);
  assert.doesNotMatch(shieldIdleHtml, /data-action="take-over"/);
  assert.match(shieldIdleHtml, /Agent Active/);

  const shieldUnconnectedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...baseProps,
      controlState: 'AGENT_CONTROL',
      connectedAgentCount: 0,
      mcpClientsLoaded: true,
    }),
  );
  assert.match(
    shieldUnconnectedHtml,
    /data-action="stop-agent"/,
    'Unconnected AGENT_CONTROL with control shield active must expose unified Stop CTA',
  );
  assert.doesNotMatch(shieldUnconnectedHtml, /data-action="take-over"/);

  // 3. AWAITING_HUMAN exposes Hand Back CTA (distinct from locked Unlock CTA)
  const awaitingHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...baseProps,
      controlState: 'AWAITING_HUMAN',
      controlLocked: false,
    }),
  );
  assert.match(awaitingHtml, /Waiting for you/);
  assert.match(awaitingHtml, /data-action="hand-back"/);
  assert.doesNotMatch(awaitingHtml, /data-action="unlock-human"/);

  // 4. Locked state exposes Unlock CTA (distinct from Hand Back)
  const lockedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...baseProps,
      controlState: 'HUMAN_TAKEOVER',
      controlLocked: true,
    }),
  );
  assert.match(lockedHtml, /data-state="locked"/);
  assert.match(lockedHtml, /data-action="unlock-human"/);
});

test('UX P0-4, P0-5, and P1/P2 fixes: frameless shell chrome, settings <=720px media query, Quick Look dark iframe, hidden Dock, platform labels, and viewerToken plumbing', async () => {
  // P0-4: Frameless Windows shell chrome is rendered outside hubOffline and in AppErrorBoundary
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /<ShellWindowChrome\b/, 'App.tsx must render ShellWindowChrome');
  const offlineIdx = appSrc.indexOf('if (hubOffline)');
  assert.ok(offlineIdx > 0);
  const offlineBlock = appSrc.slice(offlineIdx, offlineIdx + 1600);
  assert.match(offlineBlock, /<ShellWindowChrome\b/, 'Hub offline view must include ShellWindowChrome for frameless Windows controls');
  assert.match(offlineBlock, /hub\.offline\.hint/, 'Hub offline screen must include localized launch hint');
  assert.match(offlineBlock, /stage\.status\.retry/, 'Hub offline screen must include Retry CTA');

  // Real boolean statusReady derived from hubStatus store (no accidental window.status read)
  assert.match(appSrc, /const statusReady = hubStatus\.loaded;/);
  assert.doesNotMatch(appSrc, /const statusReady = status !== null/);

  const errBoundarySrc = readFileSync(
    resolve(consoleRoot, 'src/components/AppErrorBoundary.tsx'),
    'utf8',
  );
  assert.match(errBoundarySrc, /<ShellWindowChrome\b/, 'AppErrorBoundary must include ShellWindowChrome');
  assert.match(errBoundarySrc, /useI18n\(\)/, 'AppErrorBoundary must subscribe to Hi0 locale via useI18n()');

  // P0-5: Settings <= 720px media query adapts single-column M3 sheet and grids without legacy dual-column sidebar remnants
  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');
  const narrowMedia = settingsCss.match(/@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\n\}/);
  assert.ok(narrowMedia, 'settings-macos.css must define @media (max-width: 720px)');
  assert.match(narrowMedia[0], /\.hi0-macset-shell\s*\{/s);
  assert.match(narrowMedia[0], /\.hi0-macset__wp-grid\s*\{[^}]*repeat\(2,/s);
  assert.doesNotMatch(settingsCss, /\.hi0-macset__sidebar\b|\.hi0-macset__account-card\b/);

  // Quick Look CSS defines :focus-visible and drops deleted Studio iframe rules
  const qlCss = readFileSync(resolve(consoleRoot, 'src/components/space-quick-look.css'), 'utf8');
  assert.match(qlCss, /:focus-visible/);
  assert.doesNotMatch(qlCss, /hi0-ql-iframe--studio/);

  // Architectural hygiene: zero react-dom/server in client src, zero window.fetch monkey-patch,
  // isolated QuickLook HTML preview URL via POST /api/space/preview-url, zero rAF getComputedStyle
  const appIconSrc = readFileSync(resolve(consoleRoot, 'src/AppIcon.tsx'), 'utf8');
  assert.doesNotMatch(appIconSrc, /react-dom\/server|renderToStaticMarkup/);

  const hubAuthSrc = readFileSync(resolve(consoleRoot, 'src/lib/hub-auth.ts'), 'utf8');
  assert.doesNotMatch(hubAuthSrc, /window\.fetch\s*=/);
  assert.match(hubAuthSrc, /export function hubFetch\(/);

  const qlSrc = readFileSync(resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'), 'utf8');
  assert.match(qlSrc, /\/api\/space\/preview-url/);
  assert.doesNotMatch(qlSrc, /\/api\/space\/preview\//);
  assert.doesNotMatch(qlSrc, /\/api\/space\/studios\/open|hi0:bridge:/);

  const motionSrc = readFileSync(resolve(consoleRoot, 'src/agent-island/MotionPrimitives.tsx'), 'utf8');
  const tickBody = motionSrc.slice(motionSrc.indexOf('const tick ='));
  assert.doesNotMatch(tickBody, /getComputedStyle/, 'MotionPrimitives must not call getComputedStyle inside rAF loop');

  const orbSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/ZeroSpiritOrb.tsx'), 'utf8');
  const ambientSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/LiveVoiceAmbientOverlay.tsx'), 'utf8');
  assert.doesNotMatch(
    orbSrc,
    /WEBGL_lose_context|loseContext\(/,
    'ZeroSpiritOrb must not call WEBGL_lose_context.loseContext() in useEffect cleanup (breaks React StrictMode remount)',
  );
  assert.doesNotMatch(
    ambientSrc,
    /WEBGL_lose_context|loseContext\(/,
    'LiveVoiceAmbientOverlay must not call WEBGL_lose_context.loseContext() in useEffect cleanup (breaks React StrictMode remount)',
  );

  const settingsModalSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  assert.match(settingsModalSrc, /<ExternalAgentAccessRow\b/);
  assert.doesNotMatch(
    settingsModalSrc,
    /<McpSettingsSection\b|settings\.section\.clients/,
    'Settings must replace per-brand external client switchboard with single-row External Agent Access toggle',
  );
  assert.match(settingsModalSrc, /<NetworkSettingsSection\b/);
  assert.doesNotMatch(
    settingsModalSrc,
    /<ResourcesSettingsSection\b|settings\.cat\.resources/,
    'Pass-through ResourcesSettingsSection wrapper and manual CPU/RAM sliders are retired',
  );

  const { shallowEqualApps } = await import('../src/stores/hub-status-store');
  const appA = [{ id: 'chromium', title: 'Chromium', kind: 'builtin' as const, installed: true, preinstalled: true, running: false, pid: null }];
  const appB = [{ id: 'chromium', title: 'Chromium', kind: 'builtin' as const, installed: true, preinstalled: true, running: false, pid: null }];
  const appC = [{ id: 'chromium', title: 'Chromium', kind: 'builtin' as const, installed: true, preinstalled: true, running: true, pid: 42 }];
  assert.equal(shallowEqualApps(appA, appB), true);
  assert.equal(shallowEqualApps(appA, appC), false);

  // Hidden Dock uses visibility: hidden + inert
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(consoleCss, /\.hi0-dock\[data-hidden='true'\]\s*\{[^}]*visibility:\s*hidden;/s);
  assert.match(appSrc, /inert=\{dockHidden \? true : undefined\}/);

  // Cross-platform host OS adaptation (Windows & Linux)
  const { adaptTextForHostOs } = await import('../src/i18n');
  assert.equal(adaptTextForHostOs('Undo (⌘Z) / Redo (⇧⌘Z)', 'en', 'windows'), 'Undo (Ctrl+Z) / Redo (Ctrl+Shift+Z)');
  assert.equal(adaptTextForHostOs('Reveal in Finder', 'en', 'windows'), 'Reveal in File Explorer');
  assert.equal(adaptTextForHostOs('在访达中显示', 'zh-Hans', 'windows'), '在文件资源管理器中显示');
  assert.equal(adaptTextForHostOs('macOS Keychain', 'en', 'windows'), 'Windows DPAPI');
  assert.equal(adaptTextForHostOs('Reveal in Finder', 'en', 'linux'), 'Reveal in Folder');
  assert.equal(adaptTextForHostOs('在访达中显示', 'zh-Hans', 'linux'), '在文件夹中显示');
  assert.equal(adaptTextForHostOs('Undo (⌘Z) / Redo (⇧⌘Z)', 'en', 'macos'), 'Undo (⌘Z) / Redo (⇧⌘Z)');

  // D2 Hub auth viewerToken helper
  const {
    appendViewerToken,
    extractViewerTokenFromSearch,
    isSameOriginApiRequest,
  } = await import('../src/lib/hub-auth');
  assert.equal(extractViewerTokenFromSearch('?embed=1&mcp=1&token=abc123'), 'abc123');
  assert.equal(extractViewerTokenFromSearch('?token=abc123'), null);
  assert.equal(
    appendViewerToken('ws://127.0.0.1:1108/ws/control?clientId=mcp', 'tok99'),
    'ws://127.0.0.1:1108/ws/control?clientId=mcp&viewerToken=tok99',
  );
  assert.equal(
    appendViewerToken('/api/wallpaper/current', 'tok99'),
    '/api/wallpaper/current?viewerToken=tok99',
  );
  assert.equal(isSameOriginApiRequest('/api/status', 'http://127.0.0.1:1108'), true);
  assert.equal(isSameOriginApiRequest('http://127.0.0.1:1108/api/status', 'http://127.0.0.1:1108'), true);
  assert.equal(isSameOriginApiRequest('https://evil.example/api/status', 'http://127.0.0.1:1108'), false);
});

test('Window layout capsule floating bar (.hi0-capsule-island / .hi0-win-pill) is globally removed', () => {
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  const nativeMgrSrc = readFileSync(resolve(consoleRoot, 'src/native-apps/NativeAppManager.tsx'), 'utf8');
  const browserWinSrc = readFileSync(resolve(consoleRoot, 'src/components/Hi0BrowserWindow.tsx'), 'utf8');
  const browserCss = readFileSync(resolve(consoleRoot, 'src/components/hi0-browser.css'), 'utf8');
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');

  for (const [name, src] of [
    ['WlandStage.tsx', stageSrc],
    ['NativeAppManager.tsx', nativeMgrSrc],
    ['Hi0BrowserWindow.tsx', browserWinSrc],
    ['hi0-browser.css', browserCss],
    ['console.css', consoleCss],
  ] as const) {
    assert.doesNotMatch(src, /hi0-capsule-island|hi0-capsule-btn|hi0-win-pill|hi0-browser-brand-btn/, `${name} must not retain removed window capsule UI`);
  }
  assert.doesNotMatch(browserWinSrc, /onOpenCapsule/, 'Hi0BrowserWindow must not expose clickable capsule trigger');
  assert.match(nativeMgrSrc, /hi0-act-fullscreen/, 'Activity must open as a pure full-screen matte canvas');
});

test('Connected custom agents hide onboarding connect prompt box in Dynamic Island and Settings uses single-row External Agent Access toggle', () => {
  const extRowSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ExternalAgentAccessRow.tsx'),
    'utf8',
  );
  assert.match(extRowSrc, /\/api\/system\/external-agent-access/);
  assert.match(extRowSrc, /data-control="external-agent-access-switch"/);
  assert.doesNotMatch(extRowSrc, /BUILTIN_AGENT_META|Claude Code.*Codex.*Grok/s);

  const connectViewSrc = readFileSync(
    resolve(consoleRoot, 'src/agent-island/DynamicIslandConnectView.tsx'),
    'utf8',
  );
  assert.match(
    connectViewSrc,
    /\{!customHandshakeConnected \? \(\s*<pre\s+className="hi0-di-custom__prompt"/,
  );
});

test('Settings polish: no sidebar search, no duplicate firewall row, no brew uninstall hint, zero left icon boxes on preference rows, full workspace path, unified danger buttons, clean wallpaper/auto-theme preview', () => {
  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  const agentModelsSrc = readFileSync(resolve(consoleRoot, 'src/settings/AgentModelsSettingsSection.tsx'), 'utf8');
  const uninstallSrc = readFileSync(resolve(consoleRoot, 'src/settings/UninstallSection.tsx'), 'utf8');
  const wpSrc = readFileSync(resolve(consoleRoot, 'src/settings/WallpaperSettingsSection.tsx'), 'utf8');
  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');

  assert.doesNotMatch(settingsSrc, /SEARCH_INDEX|hi0-macset__search/);
  assert.doesNotMatch(settingsSrc, /settings\.security\.outboundFirewall/);
  assert.doesNotMatch(settingsSrc, /maxWidth:\s*220/);
  assert.doesNotMatch(settingsSrc, /hi0-macset__cat-icon/, 'Linear preference rows must omit redundant left icon boxes');
  assert.doesNotMatch(agentModelsSrc, /hi0-macset__cat-icon/, 'Account & Models rows must omit redundant left icon boxes');
  assert.match(settingsSrc, /variant=\{browserClearStatus === 'done' \? 'secondary' : 'danger'\}/);
  assert.match(settingsSrc, /hi0-macset__theme-half--light/);
  assert.match(settingsSrc, /hi0-macset__theme-half--dark/);

  assert.doesNotMatch(uninstallSrc, /appleContainerUninstallCommand|uninstallEngineHint/);
  assert.match(wpSrc, /CURATED_PHOTOS/);

  assert.doesNotMatch(settingsCss, /\.hi0-macset__wp-thumb::before|\.hi0-macset__theme-preview::before/);
  assert.doesNotMatch(settingsCss, /\.hi0-macset__search\b/);
  assert.match(settingsCss, /\.hi0-macset__theme-half--light[\s\S]*clip-path:\s*inset\(0 50% 0 0\)/);
  assert.match(settingsCss, /\.hi0-macset__theme-half--dark[\s\S]*clip-path:\s*inset\(0 0 0 50%\)/);
});

test('Unified Task History panel, Quick Look metadata card, XLSX preview, and Launcher tile menu gating', async () => {
  // Unified Quick Look metadata card above standalone content + XLSX endpoint + zero embedded card headers
  const qlSrc = readFileSync(resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'), 'utf8');
  assert.match(qlSrc, /\/api\/space\/spreadsheet/);
  assert.match(qlSrc, /hi0-ql-meta-card/);
  assert.match(qlSrc, /hi0-ql-meta-ext/);
  assert.doesNotMatch(qlSrc, /hi0-ql-card__hdr/);

  // Unified full-screen Historical Tasks panel replaces the old Outputs Moodboard and links task outputs to Quick Look
  const nativeMgrSrc = readFileSync(resolve(consoleRoot, 'src/native-apps/NativeAppManager.tsx'), 'utf8');
  assert.match(nativeMgrSrc, /hi0-act-fullscreen__brand/);
  assert.doesNotMatch(nativeMgrSrc, /hi0-act-fullscreen__switcher/);
  const detailSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/ManagedSessionDetailView.tsx'), 'utf8');
  assert.match(detailSrc, /hi0-msess__deliverables/);
  assert.match(detailSrc, /parseManagedToolTrace/);

  const esCss = readFileSync(
    resolve(consoleRoot, 'src/components/arc/expanding-search/expanding-search.module.css'),
    'utf8',
  );
  assert.match(esCss, /\.body\s*\{[^}]*width:\s*var\(--es-width/s);

  // Launcher tile "..." button is gated behind secondary actions beyond Open
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /const hasTileMenu\s*=/);
  assert.match(appSrc, /\{hasTileMenu \? \(\s*<button[\s\S]*?hi0-launcher__tile-menu/);

  // In-place Agent Stage takeover invariants:
  // 1) AWAITING_HUMAN stays in dock-free agentStageMode while .hi0-agent-control-shield stays AGENT_CONTROL-only
  assert.match(
    appSrc,
    /const agentStageMode =\s*\(controlState === 'AGENT_CONTROL' \|\| controlState === 'AWAITING_HUMAN'\) && !setupModalOpen;/,
  );
  // 2) AgentActivityDrawer is suppressed while HandoffBanner is visible (single top bar, zero overlap on browser tabs)
  assert.match(
    appSrc,
    /\{!handoffVisible && !folderApprovalVisible && !fullscreenWindow && !setupModalOpen \? \(/,
  );
  // 3) WlandStage preserves Agent Stage during AWAITING_HUMAN without classic desktop relayout churn
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.match(
    stageSrc,
    /const isAgentStage = controlState === 'AGENT_CONTROL' \|\| controlState === 'AWAITING_HUMAN';/,
  );
  assert.match(stageSrc, /if \(isAgentStage\) \{/);
  // 4) HostBrowserViewport cleans up window drag listeners on blur (iframe focus loss safety)
  const vpSrc = readFileSync(resolve(consoleRoot, 'src/components/HostBrowserViewport.tsx'), 'utf8');
  assert.match(vpSrc, /window\.addEventListener\('blur', onWinBlur\)/);
  // 5) HandoffBanner clamps reason to 2 lines, sits cleanly at top: 12px above browser chrome,
  //    and renders countdown timer, visible Done CTA label, and Cancel control
  const handoffCss = readFileSync(resolve(consoleRoot, 'src/security/handoff.css'), 'utf8');
  assert.match(handoffCss, /\.hi0-handoff-cluster\s*\{[^}]*top:\s*12px;/s);
  assert.match(handoffCss, /-webkit-line-clamp:\s*2;/);
  const handoffBannerSrc = readFileSync(
    resolve(consoleRoot, 'src/security/HandoffBanner.tsx'),
    'utf8',
  );
  assert.match(handoffBannerSrc, /hi0-handoff-bar__timer/);
  assert.match(handoffBannerSrc, /hi0-handoff-action--primary[\s\S]*?<span>\{ctaLabel\}<\/span>/);
  assert.match(handoffBannerSrc, /\/api\/agent\/handoff\/cancel/);
  assert.match(handoffBannerSrc, /hi0-handoff-action--secondary[\s\S]*?<span>\{cancelLabel\}<\/span>/);
  // 6) Quick Look auto-preview requires activity.snapshot hydration + mtime >= agentRunStartedAt - 2000
  assert.match(appSrc, /activitySnapshotReadyRef\.current/);
  assert.match(appSrc, /if \(o\.mtimeMs < runStartFloor\) return false;/);
  // 7) Dynamic Island pins active hi0_execute phase title, throttles churn, and uses 430px compact width
  const islandSrc = readFileSync(
    resolve(consoleRoot, 'src/agent-island/AgentActivityDrawer.tsx'),
    'utf8',
  );
  assert.match(islandSrc, /const runningCodeModeEntry = useMemo/);
  assert.match(islandSrc, /const minDwellMs = 320;/);
  assert.match(islandSrc, /morphMode === 'compact'\s*\?\s*430/);
  // 8) No duplicate bottom narration pill (single top Dynamic Island status surface per DESIGN.md)
  assert.doesNotMatch(stageSrc, /hi0-agent-bottom|hi0-agent-narration/);
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.doesNotMatch(consoleCss, /\.hi0-agent-bottom|\.hi0-agent-narration/);
  // 9) HostBrowserViewport guards against bitmap/viewport aspect-ratio stretch
  assert.match(vpSrc, /resolveHostBrowserDisplayDims\(/);
});

test('v0.3.5 UI polish: SpaceIdleHome, StageLiveStreamStrip, full-screen Activity, slim Dock, and macOS fullscreen toolbar fix', async () => {
  const { SpaceIdleHome } = await import('../src/components/SpaceIdleHome');
  const { StageLiveStreamStrip, extractLiveTailLines } = await import(
    '../src/components/StageLiveStreamStrip'
  );

  // SpaceIdleHome hides completely when visible=false and renders workspace status + latest run without duplicate quick-action buttons or recent output cards
  const hiddenHome = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      visible: false,
      embedMode: false,
      connectedAgents: [],
      mcpClientsLoaded: true,
      onOpenActivity: () => undefined,
      onOpenMcpSettings: () => undefined,
      onOpenServiceUrl: () => undefined,
    }),
  );
  assert.equal(hiddenHome, '');

  const visibleHome = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      visible: true,
      embedMode: false,
      connectedAgents: [{ id: 'antigravity', name: 'Antigravity' }],
      mcpClientsLoaded: true,
      latestRun: {
        title: 'Refactored shell navigation',
        stepCount: 4,
        status: 'ok',
      },
      onOpenActivity: () => undefined,
      onOpenMcpSettings: () => undefined,
      onOpenServiceUrl: () => undefined,
    }),
  );
  assert.match(visibleHome, /hi0-idle-home__panel/);
  assert.match(visibleHome, /Antigravity/);
  assert.match(visibleHome, /Refactored shell navigation/);
  assert.match(visibleHome, /Open Activity/);
  assert.doesNotMatch(visibleHome, /hi0-idle-home__actions/);
  assert.doesNotMatch(visibleHome, /hi0-idle-home__outputs/);

  // Embed mode hides host MCP agent controls inside SpaceIdleHome
  const embedHome = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      visible: true,
      embedMode: true,
      connectedAgents: [{ id: 'claude-code', name: 'Claude Code' }],
      mcpClientsLoaded: true,
      latestRun: { title: 'Embedded run', stepCount: 2, status: 'ok' },
      onOpenActivity: () => undefined,
      onOpenMcpSettings: () => undefined,
      onOpenServiceUrl: () => undefined,
    }),
  );
  assert.doesNotMatch(embedHome, /Claude Code/);
  assert.doesNotMatch(embedHome, /Connect Agent/);
  assert.match(embedHome, /Embedded run/);

  // Expanded Dynamic Island is stream-only (no tablist, no Outputs tab, no 12-item outputs list) with expand action
  const { AgentActivityDrawer } = await import('../src/agent-island');
  const expandedDrawerHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: true,
      onOpenChange: () => undefined,
      controlState: 'AGENT_CONTROL',
      entries: [
        {
          actionId: 'e1',
          client: 'claude-code',
          userDisplayName: 'Claude Code',
          tier: 'T1',
          tool: 'hi0_execute',
          summary: 'Running test suite',
          phaseTitle: 'Running test suite',
          status: 'running',
          startedAt: Date.now(),
          outputTail: '',
        },
      ],
      recentOutputs: Array.from({ length: 14 }, (_, i) => ({
        path: `/workspace/out/file-${i + 1}.txt`,
        name: `file-${i + 1}.txt`,
        area: 'out' as const,
        isDirectory: false,
        size: 128,
        mtimeMs: Date.now(),
      })),
      recentClientCount: 1,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onPauseAgent: () => undefined,
      onOpenOutput: () => undefined,
      onExpandWindow: () => undefined,
    }),
  );
  assert.match(expandedDrawerHtml, /role="tablist"/);
  assert.match(expandedDrawerHtml, /data-action="open-connect"/);
  assert.match(expandedDrawerHtml, /data-action="expand-activity"/);
  assert.doesNotMatch(expandedDrawerHtml, />Outputs</);
  assert.doesNotMatch(expandedDrawerHtml, /hi0-island__outputs-wrap/);
  assert.doesNotMatch(expandedDrawerHtml, /file-1\.txt/);

  // Hi0ActivityApp renders a clear overflow action when a run has more than 8 deliverables
  const { Hi0ActivityApp } = await import('../src/native-apps/Hi0ActivityApp');
  const tenDeliverables = Array.from({ length: 10 }, (_, idx) => ({
    path: `/workspace/out/deliverable-${idx + 1}.md`,
    title: `Deliverable ${idx + 1}`,
  }));
  const activityOverflowHtml = renderToStaticMarkup(
    React.createElement(Hi0ActivityApp, {
      entries: [
        {
          actionId: 'act-overflow-1',
          traceId: 'trace-overflow-1',
          client: 'claude-code',
          userDisplayName: 'Claude Code',
          tier: 'T1',
          tool: 'hi0_execute',
          summary: 'Generated 10 files',
          status: 'ok',
          startedAt: Date.now() - 1000,
          finishedAt: Date.now(),
          outputTail: '',
          deliveredOutputs: tenDeliverables,
        },
      ],
      recentOutputs: tenDeliverables.map((d) => ({
        path: d.path,
        name: d.path.split('/').pop()!,
        title: d.title,
        area: 'out' as const,
        isDirectory: false,
        size: 512,
        mtimeMs: Date.now(),
      })),
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(activityOverflowHtml, /data-action="deliverables-overflow"/);
  assert.match(activityOverflowHtml, /\+2 more files/);

  // StageLiveStreamStrip strips ANSI escapes, keeps last 2 lines, and falls back to command
  assert.deepEqual(
    extractLiveTailLines(
      {
        actionId: 'a1',
        client: 'antigravity',
        tier: 'T3',
        tool: 'hi0_execute',
        summary: 'Run build',
        status: 'running',
        startedAt: Date.now(),
        outputTail: '\x1b[32mline1\x1b[0m\nline2\n\x1b[1mline3\x1b[0m\n',
      },
      2,
    ),
    ['line2', 'line3'],
  );
  assert.deepEqual(
    extractLiveTailLines(
      {
        actionId: 'a2',
        client: 'antigravity',
        tier: 'T3',
        tool: 'shell_exec',
        summary: 'Install deps',
        command: 'git status',
        status: 'running',
        startedAt: Date.now(),
        outputTail: '',
      },
      2,
    ),
    ['$ git status'],
  );

  const liveStripHtml = renderToStaticMarkup(
    React.createElement(StageLiveStreamStrip, {
      visible: true,
      entry: {
        actionId: 'a3',
        client: 'antigravity',
        tier: 'T3',
        tool: 'hi0_execute',
        summary: 'Build project',
        status: 'running',
        startedAt: Date.now(),
        outputTail: 'Compiling step 1\nCompiled cleanly\n',
      },
      onOpenActivity: () => undefined,
    }),
  );
  assert.match(liveStripHtml, /hi0-live-stream/);
  assert.match(liveStripHtml, /Compiled cleanly/);

  // Full-screen Activity CSS, slim Dock dimensions, and macOS native fullscreen white-strip fix
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(consoleCss, /\.hi0-dock__item\s*\{[^}]*width:\s*36px;/s);
  const idleCss = readFileSync(resolve(consoleRoot, 'src/components/space-idle-home.css'), 'utf8');
  assert.doesNotMatch(idleCss, /backdrop-filter\s*:\s*[^;]*blur\(/i);
  const streamCss = readFileSync(resolve(consoleRoot, 'src/components/stage-live-stream.css'), 'utf8');
  assert.doesNotMatch(streamCss, /backdrop-filter\s*:\s*[^;]*blur\(/i);
  assert.match(streamCss, /z-index:\s*4245;/);

  const macShellSwift = readFileSync(resolve(consoleRoot, '../mac-shell/Sources/main.swift'), 'utf8');
  assert.match(macShellSwift, /willUseFullScreenPresentationOptions/);
  assert.match(macShellSwift, /windowWillEnterFullScreen/);
  assert.match(macShellSwift, /windowDidExitFullScreen/);
});

test('WCAG 2.2 SC 2.5.8: --hi0-target-min 24px token and hit-area expansion cover all compact buttons', () => {
  const generatedTokens = readFileSync(
    resolve(consoleRoot, 'src/styles/generated-tokens.css'),
    'utf8',
  );
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  assert.match(generatedTokens, /--hi0-target-min:\s*24px;/);
  assert.match(tokensCss, /--hi0-target-min:\s*24px;/);

  const hierCss = readFileSync(
    resolve(consoleRoot, 'src/agent-island/activity-hierarchy.css'),
    'utf8',
  );
  assert.match(
    hierCss,
    /\.hi0-hier__segment\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(hierCss, /\.hi0-hier__segment-track\s*\{[^}]*height:\s*3\.5px;/s);
  assert.match(
    hierCss,
    /\.hi0-hier__copy-btn\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(hierCss, /\.hi0-hier__copy-btn:focus-visible/);

  const activityCss = readFileSync(resolve(consoleRoot, 'src/native-apps/hi0-activity.css'), 'utf8');
  assert.match(
    activityCss,
    /\.hi0-act-segment\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(activityCss, /\.hi0-act-segment__track\s*\{[^}]*height:\s*4px;/s);
  assert.match(
    activityCss,
    /\.hi0-act-console__tab\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(activityCss, /\.hi0-act-console__tab:focus-visible/);

  const timelineSrc = readFileSync(
    resolve(consoleRoot, 'src/agent-island/ActivityTimeline.tsx'),
    'utf8',
  );
  assert.match(timelineSrc, /className="hi0-hier__segment-track"/);
  assert.match(timelineSrc, /className="hi0-act-segment__track"/);

  const networkSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/NetworkSettingsSection.tsx'),
    'utf8',
  );
  assert.match(networkSrc, /className="hi0-mcp-caps__chip-remove"/);
  assert.doesNotMatch(networkSrc, /padding:\s*0,\s*border:\s*'none'/);

  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');
  assert.match(
    settingsCss,
    /\.hi0-mcp-caps__chip-remove\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(settingsCss, /\.hi0-mcp-caps__chip-remove:focus-visible/);
  assert.match(
    settingsCss,
    /\.hi0-macset__wp-custom-act\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );

  const browserCss = readFileSync(resolve(consoleRoot, 'src/components/hi0-browser.css'), 'utf8');
  assert.match(
    browserCss,
    /\.hi0-browser-nav-error__close\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(
    browserCss,
    /\.hi0-browser-download-toast__close\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );

  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(
    consoleCss,
    /\.hi0-launcher__spotlight-clear\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(consoleCss, /\.hi0-launcher__spotlight-clear:focus-visible/);
  assert.match(
    consoleCss,
    /\.hi0-launcher__tile-menu\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );

  const liveStreamCss = readFileSync(
    resolve(consoleRoot, 'src/components/stage-live-stream.css'),
    'utf8',
  );
  assert.match(
    liveStreamCss,
    /\.hi0-live-stream__expand\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(liveStreamCss, /\.hi0-live-stream__expand:focus-visible/);

  const idleHomeCss = readFileSync(
    resolve(consoleRoot, 'src/components/space-idle-home.css'),
    'utf8',
  );
  assert.match(
    idleHomeCss,
    /\.hi0-idle-home__activity-link\s*\{[^}]*min-width:\s*var\(--hi0-target-min(?:,\s*24px)?\);[^}]*min-height:\s*var\(--hi0-target-min(?:,\s*24px)?\);/s,
  );
});

test('WCAG 2.2 SC 2.5.8: shared .hi0-icon-hit-24 utility and 24px hit targets cover dock, widgets, gallery, model picker, and session detail icon buttons', () => {
  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8');
  assert.match(
    globalCss,
    /\.hi0-icon-hit-24\s*\{[^}]*min-width:\s*var\(--hi0-target-min(?:,\s*24px)?\);[^}]*min-height:\s*var\(--hi0-target-min(?:,\s*24px)?\);/s,
  );
  assert.match(
    globalCss,
    /\.hi0-icon-hit-24--pseudo::after\s*\{[^}]*min-width:\s*var\(--hi0-target-min(?:,\s*24px)?\);[^}]*min-height:\s*var\(--hi0-target-min(?:,\s*24px)?\);/s,
  );

  // 1. Dock item menu
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(
    consoleCss,
    /\.hi0-dock__item-menu\s*\{[^}]*width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*height:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(consoleCss, /\.hi0-dock__item-menu\s*\{[^}]*top:\s*-16px;[^}]*left:\s*-4px;/s);
  const appTsx = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const dockMenuMatches = appTsx.match(/className="hi0-dock__item-menu hi0-icon-hit-24"/g) ?? [];
  assert.equal(dockMenuMatches.length, 2, 'Both pinned and dynamic dock menu buttons must apply hi0-icon-hit-24');

  // 2. Outputs gallery search clear
  const galleryCss = readFileSync(
    resolve(consoleRoot, 'src/native-apps/outputs-gallery.css'),
    'utf8',
  );
  assert.match(
    galleryCss,
    /\.hi0-og-search__input\s*\{[^}]*padding:\s*0\s+32px\s+0\s+28px;/s,
  );
  assert.match(
    galleryCss,
    /\.hi0-og-search__clear\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(galleryCss, /\.hi0-og-search__clear:focus-visible/);
  const galleryTsx = readFileSync(
    resolve(consoleRoot, 'src/native-apps/OutputsGalleryView.tsx'),
    'utf8',
  );
  assert.match(galleryTsx, /className="hi0-og-search__clear hi0-icon-hit-24"/);

  // 3. Agent model picker clear
  const modelsCss = readFileSync(resolve(consoleRoot, 'src/settings/agent-models.css'), 'utf8');
  assert.match(
    modelsCss,
    /\.hi0-mpick__clear\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(modelsCss, /\.hi0-mpick__clear:focus-visible/);
  assert.match(modelsCss, /\.hi0-mpick__search-input\s*\{[^}]*padding-right:\s*4px;/s);
  const modelPickerTsx = readFileSync(
    resolve(consoleRoot, 'src/settings/ModelPickerCombobox.tsx'),
    'utf8',
  );
  assert.match(modelPickerTsx, /className="hi0-mpick__clear hi0-icon-hit-24"/);

  // 4. Desktop widget action buttons
  const managedStageCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-stage.css'),
    'utf8',
  );
  assert.match(managedStageCss, /\.hi0-dwidget__actions\s*\{[^}]*gap:\s*4px;/s);
  assert.match(
    managedStageCss,
    /\.hi0-dwidget__slot-btn,\s*\.hi0-dwidget__remove\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  const widgetLayerTsx = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/DesktopWidgetLayer.tsx'),
    'utf8',
  );
  assert.match(widgetLayerTsx, /className="hi0-dwidget__slot-btn hi0-icon-hit-24"/);
  assert.match(widgetLayerTsx, /className="hi0-dwidget__remove hi0-icon-hit-24"/);

  // 5. Session detail copy buttons
  const sessionViewCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-session-view.css'),
    'utf8',
  );
  assert.match(
    sessionViewCss,
    /\.hi0-msess__io-copy\s*\{[^}]*min-width:\s*var\(--hi0-target-min,\s*24px\);[^}]*min-height:\s*var\(--hi0-target-min,\s*24px\);/s,
  );
  assert.match(sessionViewCss, /\.hi0-msess__io-copy:focus-visible/);
  const sessionDetailTsx = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ManagedSessionDetailView.tsx'),
    'utf8',
  );
  const ioCopyMatches = sessionDetailTsx.match(/className="hi0-msess__io-copy hi0-icon-hit-24"/g) ?? [];
  assert.equal(ioCopyMatches.length, 2, 'Both input and output copy buttons must apply hi0-icon-hit-24');
});

test('Desktop toasts mount in a dedicated top-level layer above overlays and .hi0-fs-exit-zone stays below and gated by overlays', async () => {
  // 1. Shared z-index tokens exist in tokens.css with strict layering order below onboarding (6000) and Windows controls (6200)
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const readTokenNum = (name: string): number => {
    const m = tokensCss.match(new RegExp(`${name}:\\s*(\\d+)\\s*;`));
    assert.ok(m, `tokens.css must define ${name}`);
    return Number(m[1]);
  };
  const zVoiceAmbient = readTokenNum('--z-voice-ambient');
  const zIsland = readTokenNum('--z-island');
  const zIslandOpen = readTokenNum('--z-island-open');
  const zFsExit = readTokenNum('--z-fullscreen-exit');
  const zActivity = readTokenNum('--z-overlay-activity');
  const zMoodboard = readTokenNum('--z-overlay-moodboard');
  const zQuickLook = readTokenNum('--z-overlay-quicklook');
  const zSettings = readTokenNum('--z-overlay-settings');
  const zLauncher = readTokenNum('--z-overlay-launcher');
  const zSubtitlesScrim = readTokenNum('--z-overlay-subtitles-scrim');
  const zSubtitles = readTokenNum('--z-overlay-subtitles');
  const zHandoff = readTokenNum('--z-overlay-handoff');
  const zVoicePill = readTokenNum('--z-overlay-voice-pill');
  const zDialog = readTokenNum('--z-dialog');
  const zErrorRecovery = readTokenNum('--z-overlay-error-recovery');
  const zToast = readTokenNum('--z-toast');
  const zOnboarding = readTokenNum('--z-overlay-onboarding');
  const zPopoverPortal = readTokenNum('--z-overlay-popover-portal');
  const zWinCaptionControls = readTokenNum('--z-win-caption-controls');

  assert.equal(zVoiceAmbient, 4255);
  assert.equal(zIsland, 4340);
  assert.equal(zIslandOpen, 4380);
  assert.equal(zFsExit, 4270);
  assert.equal(zSubtitlesScrim, 4540);
  assert.equal(zSubtitles, 4550);
  assert.equal(zVoicePill, 4560);
  assert.equal(zDialog, 5000);
  assert.equal(zToast, 5500);
  assert.equal(zOnboarding, 6000);
  assert.equal(zErrorRecovery, 6050);
  assert.equal(zPopoverPortal, 6100);
  assert.equal(zHandoff, 6150);
  assert.equal(zWinCaptionControls, 6200);
  assert.ok(
    zVoiceAmbient < zFsExit &&
      zFsExit < zActivity &&
      zActivity < zMoodboard &&
      zMoodboard < zQuickLook &&
      zQuickLook < zIsland &&
      zIsland < zIslandOpen &&
      zIslandOpen < zSettings &&
      zSettings < zLauncher &&
      zLauncher < zSubtitlesScrim &&
      zSubtitlesScrim < zSubtitles &&
      zSubtitles < zVoicePill &&
      zVoicePill < zDialog &&
      zDialog < zToast &&
      zToast < zOnboarding &&
      zOnboarding < zErrorRecovery &&
      zErrorRecovery < zPopoverPortal &&
      zPopoverPortal < zHandoff &&
      zHandoff < zWinCaptionControls,
    'z-index token scale must strictly order voice-ambient < fullscreen-exit < fullscreen overlays < island < open island < settings < launcher < subtitles scrim < subtitles < voice pill < dialog < toast < onboarding < error recovery < portal popovers < security handoff < Windows caption controls',
  );

  // 2. DesktopToastLayer renders independently, and AgentActivityDrawer no longer renders .hi0-di-toast-tray
  const { DesktopToastLayer, AgentActivityDrawer, shouldShowFullscreenExitZone } = await import(
    '../src/agent-island'
  );
  const toastHtml = renderToStaticMarkup(
    React.createElement(DesktopToastLayer, {
      topBarOffset: 'handoff',
      toasts: [
        {
          id: 'toast-1',
          title: 'Workspace synced',
          body: 'Updated 3 files',
          tone: 'success',
        },
      ],
      onDismissToast: () => undefined,
    }),
  );
  assert.match(toastHtml, /class="hi0-di-toast-tray arc-ui"/);
  assert.match(toastHtml, /data-offset="handoff"/);
  assert.match(toastHtml, /aria-live="polite"/);
  assert.match(toastHtml, /Workspace synced/);
  assert.match(toastHtml, /Updated 3 files/);
  assert.match(toastHtml, /class="[^"]*\bhi0-di-micro-btn\b[^"]*"/);

  const drawerHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: false,
      onOpenChange: () => undefined,
      controlState: 'HUMAN_TAKEOVER',
      entries: [],
      recentOutputs: [],
      recentClientCount: 0,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.doesNotMatch(
    drawerHtml,
    /hi0-di-toast-tray/,
    'AgentActivityDrawer must not embed .hi0-di-toast-tray inside .hi0-di-anchor',
  );

  // 3. CSS layering rules: toast tray uses --z-toast with pointer-events: none; toasts keep pointer-events: auto;
  //    .hi0-fs-exit-zone uses --z-fullscreen-exit below all overlays; onboarding & win controls remain untouched
  const diCss = readFileSync(
    resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'),
    'utf8',
  );
  assert.match(
    diCss,
    /\.hi0-di-anchor\s*\{[^}]*z-index:\s*var\(--hi0-z-dynamic-island,\s*var\(--z-island,\s*4340\)\);/s,
  );
  assert.match(
    diCss,
    /\.hi0-di-anchor\[data-open='true'\]\s*\{[^}]*z-index:\s*var\(--z-island-open,\s*4380\);/s,
  );
  const dialogCss = readFileSync(
    resolve(consoleRoot, 'src/components/arc/dialog/dialog.module.css'),
    'utf8',
  );
  assert.match(
    dialogCss,
    /\.overlay\s*\{[^}]*z-index:\s*var\(--dialog-z-overlay,\s*var\(--z-dialog,\s*5000\)\);/s,
  );
  assert.match(
    dialogCss,
    /\.content\s*\{[^}]*z-index:\s*var\(--dialog-z-content,\s*calc\(var\(--z-dialog,\s*5000\)\s*\+\s*1\)\);/s,
  );
  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');
  assert.match(
    settingsCss,
    /\.hi0-macset-backdrop\s*\{[^}]*--dialog-z-overlay:\s*var\(--z-overlay-settings,\s*4450\);/s,
  );
  assert.match(
    settingsCss,
    /\.hi0-macset-shell\s*\{[^}]*--dialog-z-content:\s*calc\(var\(--z-overlay-settings,\s*4450\)\s*\+\s*1\);/s,
  );
  const liveVoiceOverlaysCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/live-voice-overlays.css'),
    'utf8',
  );
  assert.match(
    liveVoiceOverlaysCss,
    /\.hi0-voice-ambient\s*\{[^}]*z-index:\s*var\(--z-voice-ambient,\s*4255\);[^}]*pointer-events:\s*none;/s,
  );
  assert.doesNotMatch(
    liveVoiceOverlaysCss,
    /\.hi0-live-subtitles__scrim\s*\{/,
    'Full-width top dark subtitle scrim curtain must be removed in favor of localized text backing',
  );
  assert.match(
    liveVoiceOverlaysCss,
    /\.hi0-live-subtitles\s*\{[^}]*z-index:\s*var\(--z-overlay-subtitles,\s*4550\);[^}]*pointer-events:\s*none;/s,
  );
  assert.doesNotMatch(
    liveVoiceOverlaysCss,
    /\.hi0-voice-overlay-pill\s*\{/,
    'Legacy green-dot voice overlay pill must be removed; Spirit Orb remains visible above overlays',
  );
  const handoffCss = readFileSync(resolve(consoleRoot, 'src/security/handoff.css'), 'utf8');
  assert.match(
    handoffCss,
    /\.hi0-handoff-cluster\s*\{[^}]*z-index:\s*var\(--z-overlay-handoff,\s*6150\);/s,
  );
  const agentModelsCss = readFileSync(resolve(consoleRoot, 'src/settings/agent-models.css'), 'utf8');
  assert.match(
    agentModelsCss,
    /\.hi0-mpick__popover--portal\s*\{[^}]*z-index:\s*var\(--z-overlay-popover-portal,\s*6100\);/s,
  );
  const managedSessionViewCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-session-view.css'),
    'utf8',
  );
  assert.match(
    managedSessionViewCss,
    /\.hi0-msess__export-menu\s*\{[^}]*z-index:\s*var\(--z-overlay-popover-portal,\s*6100\);/s,
  );
  const settingsMacosCss = readFileSync(
    resolve(consoleRoot, 'src/settings/settings-macos.css'),
    'utf8',
  );
  assert.match(
    settingsMacosCss,
    /\.hi0-macset__copy-menu\s*\{[^}]*z-index:\s*var\(--z-overlay-popover-portal,\s*6100\);/s,
  );
  const managedStageCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-stage.css'),
    'utf8',
  );
  assert.match(
    managedStageCss,
    /\.hi0-dwidget__slot-picker\s*\{[^}]*z-index:\s*var\(--z-overlay-popover-portal,\s*6100\);/s,
  );
  const hi0BrowserCss = readFileSync(
    resolve(consoleRoot, 'src/components/hi0-browser.css'),
    'utf8',
  );
  assert.match(
    hi0BrowserCss,
    /\.hi0-spatial-deliverable__menu\s*\{[^}]*z-index:\s*var\(--z-overlay-popover-portal,\s*6100\);/s,
  );
  assert.match(
    hi0BrowserCss,
    /\.hi0-browser-menu--context\s*\{[^}]*z-index:\s*var\(--z-overlay-popover-portal,\s*6100\);/s,
  );
  const tooltipModuleCss = readFileSync(
    resolve(consoleRoot, 'src/components/arc/tooltip/tooltip.module.css'),
    'utf8',
  );
  assert.match(
    tooltipModuleCss,
    /\.tooltip\s*\{[^}]*z-index:\s*var\(--z-overlay-popover-portal,\s*6100\);/s,
  );
  for (const relPath of [
    'src/settings/ExternalAgentAccessRow.tsx',
    'src/managed-agent/DesktopWidgetLayer.tsx',
    'src/components/SpatialDeliverableCard.tsx',
    'src/components/Hi0BrowserWindow.tsx',
    'src/SystemContextMenu.tsx',
  ]) {
    const tsxSrc = readFileSync(resolve(consoleRoot, relPath), 'utf8');
    assert.doesNotMatch(
      tsxSrc,
      /<DropdownMenu\.Content\b(?:[^>]|=>)*?\bstyle=\{\{[^}]*\bzIndex:\s*\d+/s,
      `${relPath} must not hardcode numeric inline zIndex on DropdownMenu.Content`,
    );
  }
  const errorBoundaryTsx = readFileSync(
    resolve(consoleRoot, 'src/components/SurfaceErrorBoundary.tsx'),
    'utf8',
  );
  assert.match(errorBoundaryTsx, /zIndex:\s*'var\(--z-overlay-error-recovery,\s*6050\)'/);
  assert.match(
    diCss,
    /\.hi0-di-toast-tray\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*var\(--z-toast,\s*5500\);[^}]*pointer-events:\s*none;/s,
  );
  assert.match(diCss, /\.hi0-di-toast-tray\[data-offset='island'\]\s*\{[^}]*top:\s*\d+px;/s);
  assert.match(diCss, /\.hi0-di-toast-tray\[data-offset='handoff'\]\s*\{[^}]*top:\s*\d+px;/s);
  assert.match(diCss, /\.hi0-di-toast\s*\{[^}]*pointer-events:\s*auto;/s);

  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(
    consoleCss,
    /\.hi0-ctx-menu\s*\{[^}]*z-index:\s*var\(--z-overlay-popover-portal,\s*6100\);/s,
  );
  assert.match(
    consoleCss,
    /\.hi0-fs-exit-zone\s*\{[^}]*z-index:\s*var\(--z-fullscreen-exit,\s*4270\);/s,
  );
  assert.match(consoleCss, /\.hi0-shell-win-controls\s*\{[^}]*z-index:\s*6200;/s);
  const onboardingCss = readFileSync(resolve(consoleRoot, 'src/onboarding/onboarding.css'), 'utf8');
  assert.match(onboardingCss, /z-index:\s*6000;/);

  // 4. App.tsx mounts DesktopToastLayer outside the AgentActivityDrawer conditional guard, defers startup toasts
  //    while setupModalOpen is true, and gates .hi0-fs-exit-zone + resets fsBarPeek via fsExitZoneVisible
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const drawerGuardIdx = appSrc.indexOf(
    '{!handoffVisible && !folderApprovalVisible && !fullscreenWindow && !setupModalOpen ? (',
  );
  const toastLayerIdx = appSrc.indexOf('<DesktopToastLayer');
  assert.ok(drawerGuardIdx > 0 && toastLayerIdx > drawerGuardIdx);
  const betweenDrawerAndToast = appSrc.slice(drawerGuardIdx, toastLayerIdx);
  assert.match(
    betweenDrawerAndToast,
    /<AgentActivityDrawer[\s\S]*?\/>\s*<\/>\s*\)\s*:\s*null\}/,
    'DesktopToastLayer must mount outside the AgentActivityDrawer conditional guard',
  );
  assert.match(appSrc, /pendingSetupToastsRef/);
  assert.match(appSrc, /if \(!fsExitZoneVisible\) \{\s*setFsBarPeek\(false\);\s*\}/);
  assert.match(appSrc, /\{fsExitZoneVisible \? \(\s*<div\s+className="hi0-fs-exit-zone"/);

  // 5. shouldShowFullscreenExitZone respects fullscreenWindow and every overlay/dialog state
  const baseFsGuard = {
    hasFullscreenWindow: true,
    settingsOpen: false,
    launcherOpen: false,
    moodboardOpen: false,
    quickLookOpen: false,
    activityOpen: false,
    handoffVisible: false,
    folderApprovalVisible: false,
    setupModalOpen: false,
    confirmUninstallOpen: false,
  };
  assert.equal(shouldShowFullscreenExitZone(baseFsGuard), true);
  assert.equal(shouldShowFullscreenExitZone({ ...baseFsGuard, hasFullscreenWindow: false }), false);
  for (const overlayKey of [
    'settingsOpen',
    'launcherOpen',
    'moodboardOpen',
    'quickLookOpen',
    'activityOpen',
    'handoffVisible',
    'folderApprovalVisible',
    'setupModalOpen',
    'confirmUninstallOpen',
  ] as const) {
    assert.equal(
      shouldShowFullscreenExitZone({ ...baseFsGuard, [overlayKey]: true }),
      false,
      `.hi0-fs-exit-zone must unmount when ${overlayKey} is active`,
    );
  }
});

test('Unified Dynamic Island quick connect: persistent Agents tab, Skip for now, Manage in Settings, workspace routing, and shared client helper/store', async () => {
  const { setLocale } = await import('../src/i18n');
  await setLocale('en', { persist: false, syncStorage: false });

  const {
    selectDetectedBuiltinClients,
    resolveBuiltinClientStatus,
    filterTier1Clients,
  } = await import('../src/onboarding/ai-agents');
  const { AgentActivityDrawer } = await import('../src/agent-island');
  const { DynamicIslandConnectView } = await import(
    '../src/agent-island/DynamicIslandConnectView'
  );

  const sampleClients = filterTier1Clients([
    {
      id: 'claude-code',
      name: 'Claude Code',
      userId: 'claude-code',
      transport: 'stdio',
      detected: true,
      connected: false,
      needsUpgrade: true,
      serverName: 'hi0',
      configPath: '/tmp/claude-code',
      endpoint: 'http://127.0.0.1:1108/mcp',
      manualCommand: '',
    },
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      userId: 'claude-desktop',
      transport: 'stdio',
      detected: true,
      connected: true,
      serverName: 'hi0',
      configPath: '/tmp/claude-desktop',
      endpoint: 'http://127.0.0.1:1108/mcp',
      manualCommand: '',
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      userId: 'antigravity',
      transport: 'http',
      detected: true,
      connected: false,
      serverName: 'hi0',
      configPath: '/tmp/antigravity',
      endpoint: 'http://127.0.0.1:1108/mcp',
      manualCommand: '',
    },
  ]);

  // Shared helper preserves canonical Tier-1 order and optional connectedFirst sorting
  assert.deepEqual(
    selectDetectedBuiltinClients(sampleClients).map((c) => c.id),
    ['antigravity', 'claude-desktop', 'claude-code'],
  );
  assert.deepEqual(
    selectDetectedBuiltinClients(sampleClients, { connectedFirst: true }).map((c) => c.id),
    ['claude-desktop', 'antigravity', 'claude-code'],
  );
  assert.equal(resolveBuiltinClientStatus(sampleClients[0]), 'available');
  assert.equal(resolveBuiltinClientStatus(sampleClients[1]), 'connected');
  assert.equal(resolveBuiltinClientStatus(sampleClients[2]), 'upgrade');

  // 1) DynamicIslandConnectView with 0 connected agents shows enabled "Skip for now", "Manage in Settings", and upgrade badge
  const unconnectedClients = sampleClients.map((c) => ({ ...c, connected: false }));
  const zeroConnHtml = renderToStaticMarkup(
    React.createElement(DynamicIslandConnectView, {
      clients: unconnectedClients,
      customUsers: [],
      onClose: () => undefined,
      onManageInSettings: () => undefined,
    }),
  );
  assert.match(zeroConnHtml, /data-variant="skip"[^>]*>Skip for now</);
  assert.doesNotMatch(zeroConnHtml, /hi0-di-connect__done[^>]*disabled/);
  assert.match(zeroConnHtml, /hi0-di-connect__manage[^>]*>.*Manage in Settings/);
  assert.match(zeroConnHtml, /data-upgrade="true"/);

  // 2) DynamicIslandConnectView with >= 1 connected agents shows enabled "Done" and "Manage in Settings"
  const oneConnHtml = renderToStaticMarkup(
    React.createElement(DynamicIslandConnectView, {
      clients: sampleClients,
      customUsers: [],
      onClose: () => undefined,
      onManageInSettings: () => undefined,
    }),
  );
  assert.match(oneConnHtml, /data-variant="done"[^>]*>Done</);
  assert.match(oneConnHtml, /hi0-di-connect__manage[^>]*>.*Manage in Settings/);

  // 3) AgentActivityDrawer expanded toolbar ALWAYS renders persistent Agents tab with count when connected >= 1
  const expandedActivityHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: true,
      onOpenChange: () => undefined,
      controlState: 'HUMAN_TAKEOVER',
      entries: [],
      recentOutputs: [],
      recentClientCount: 1,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      hostMcpClients: sampleClients,
      customAgentUsers: [],
      onOpenMcpSettings: () => undefined,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(expandedActivityHtml, /data-action="open-connect"/);
  assert.match(expandedActivityHtml, />Agents</);
  assert.match(expandedActivityHtml, /hi0-di-tab__agent-count[^>]*>1</);

  // 4) AgentActivityDrawer opens directly in connect view when requestedTab.tab === 'connect' even with >= 1 connected agent
  const requestedConnectHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: true,
      onOpenChange: () => undefined,
      requestedTab: { tab: 'connect', seq: 1 },
      controlState: 'HUMAN_TAKEOVER',
      entries: [],
      recentOutputs: [],
      recentClientCount: 1,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      hostMcpClients: sampleClients,
      customAgentUsers: [],
      onOpenMcpSettings: () => undefined,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(requestedConnectHtml, /data-action="open-connect"[^>]*aria-selected="true"|aria-selected="true"[^>]*data-action="open-connect"/);
  assert.match(requestedConnectHtml, /Connect your AI client/);
  assert.match(requestedConnectHtml, /Manage in Settings/);

  // 5) Onboarding reads from shared useMcpClientsLease store, and App routes workspace shortcuts to openDynamicIslandConnect
  const onboardingSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'),
    'utf8',
  );
  assert.match(onboardingSrc, /useMcpClientsLease\(/);
  assert.match(onboardingSrc, /selectDetectedBuiltinClients\(/);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /const openDynamicIslandConnect = useCallback/);
  assert.match(appSrc, /requestedTab=\{drawerRequestedTab\}/);
  assert.match(appSrc, /onOpenMcpSettings=\{\(\) => openSettingsAt\('mcp'\)\}/);
  assert.match(appSrc, /onOpenMcpSettings=\{openDynamicIslandConnect\}/);
});

test('HostFolderApprovalBanner, HandoffBanner, and AgentActivityDrawer render labeled action pills and truthful stop/unlock copy', async () => {
  const { setLocale } = await import('../src/i18n');
  await setLocale('en', { persist: false });

  const { HostFolderApprovalBanner } = await import('../src/security/HostFolderApprovalBanner');
  const { HandoffBanner } = await import('../src/security/HandoffBanner');
  const { AgentActivityDrawer } = await import('../src/agent-island');

  const pendingRequest = [
    {
      id: 'req-1',
      hostPath: '/Users/dev/projects/acme-api',
      name: 'acme-api',
      client: 'Claude',
      requestedAt: Date.now(),
    },
  ];

  // 1. HostFolderApprovalBanner: labeled Deny + Allow Access when externalWaiting or no externalClient
  const folderAllowHtml = renderToStaticMarkup(
    React.createElement(HostFolderApprovalBanner, {
      pending: pendingRequest,
      externalClient: null,
      onResolved: () => undefined,
    }),
  );
  assert.match(folderAllowHtml, />Deny</);
  assert.match(folderAllowHtml, />Allow Access</);
  assert.doesNotMatch(folderAllowHtml, /hi0-handoff-orb/);

  // 2. HostFolderApprovalBanner: labeled Allow & Open <Client> in external_ready mode
  const folderOpenHtml = renderToStaticMarkup(
    React.createElement(HostFolderApprovalBanner, {
      pending: pendingRequest,
      externalClient: { id: 'claude-desktop', name: 'Claude' },
      externalWaiting: false,
      onResolved: () => undefined,
    }),
  );
  assert.match(folderOpenHtml, />Deny</);
  assert.match(folderOpenHtml, />Allow &amp; Open Claude</);
  assert.match(folderOpenHtml, /aria-label="Allow &amp; Open Claude"/);

  // 3. HandoffBanner: labeled Hand Back variants + inline clipboard-clear note
  const handoffOpenHtml = renderToStaticMarkup(
    React.createElement(HandoffBanner, {
      controlState: 'AWAITING_HUMAN',
      takeoverReason: 'Complete sign-in in browser',
      externalClient: { id: 'claude-desktop', name: 'Claude' },
      externalWaiting: false,
      onResumed: () => undefined,
    }),
  );
  assert.match(handoffOpenHtml, />Hand Back &amp; Open Claude</);
  assert.match(handoffOpenHtml, /Clears clipboard on handback/);
  assert.doesNotMatch(handoffOpenHtml, /hi0-handoff-orb/);

  const handoffExternalHtml = renderToStaticMarkup(
    React.createElement(HandoffBanner, {
      controlState: 'AWAITING_HUMAN',
      takeoverReason: 'Complete sign-in in browser',
      externalClient: null,
      externalWaiting: false,
      onResumed: () => undefined,
    }),
  );
  assert.match(handoffExternalHtml, />Hand Back · Ready for AI</);

  const handoffWaitingHtml = renderToStaticMarkup(
    React.createElement(HandoffBanner, {
      controlState: 'AWAITING_HUMAN',
      takeoverReason: 'Complete sign-in in browser',
      externalClient: { id: 'claude-desktop', name: 'Claude' },
      externalWaiting: true,
      onResumed: () => undefined,
    }),
  );
  assert.match(handoffWaitingHtml, />Hand Back</);

  // 4. AgentActivityDrawer: labeled Stop, Unlock Agent, Lock, Unlock, Hand Back + truthful Stopped copy
  const drawerBase = {
    onOpenChange: () => undefined,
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
    onPauseAgent: () => undefined,
    onResumeAgent: () => undefined,
    onOpenOutput: () => undefined,
  };

  const pausedCollapsedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...drawerBase,
      open: false,
      controlState: 'PAUSED',
    }),
  );
  assert.match(pausedCollapsedHtml, /Stopped/);
  assert.match(pausedCollapsedHtml, />Unlock Agent</);
  assert.doesNotMatch(pausedCollapsedHtml, />Paused</);
  assert.doesNotMatch(pausedCollapsedHtml, />Resume</);

  const pausedExpandedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...drawerBase,
      open: true,
      controlState: 'PAUSED',
    }),
  );
  assert.match(pausedExpandedHtml, /Stopped · Unlock to allow new agent runs/);
  assert.match(pausedExpandedHtml, />Unlock Agent</);

  const workingExpandedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...drawerBase,
      open: true,
      controlState: 'AGENT_CONTROL',
    }),
  );
  assert.match(workingExpandedHtml, /data-action="stop-agent"[^>]*>.*>Stop</s);

  const idleExpandedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...drawerBase,
      open: true,
      controlState: 'HUMAN_TAKEOVER',
      controlLocked: false,
    }),
  );
  assert.match(idleExpandedHtml, /data-action="lock-human"[^>]*>.*>Lock</s);

  const lockedExpandedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...drawerBase,
      open: true,
      controlState: 'HUMAN_TAKEOVER',
      controlLocked: true,
    }),
  );
  assert.match(lockedExpandedHtml, /data-action="unlock-human"[^>]*>.*>Unlock</s);

  const lockedCollapsedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...drawerBase,
      open: false,
      controlState: 'HUMAN_TAKEOVER',
      controlLocked: true,
    }),
  );
  assert.match(lockedCollapsedHtml, /data-action="unlock-human"[^>]*>.*>Unlock</s);
  assert.doesNotMatch(lockedCollapsedHtml, /hi0-di-lock-orb/);

  const awaitingCollapsedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      ...drawerBase,
      open: false,
      controlState: 'AWAITING_HUMAN',
      controlLocked: false,
    }),
  );
  assert.match(awaitingCollapsedHtml, /data-action="hand-back"[^>]*>.*>Hand Back</s);
  assert.doesNotMatch(awaitingCollapsedHtml, /hi0-di-lock-orb/);
});

test('Hi0Onboarding selects Linux Docker/Podman copy and recheck action without Apple Container fallback', async () => {
  const {
    resolveOnboardingEngineState,
    resolveEngineDescKey,
    shouldShowEngineRecheckAction,
  } = await import('../src/onboarding/Hi0Onboarding');

  const dockerState = resolveOnboardingEngineState({ runtimeEngine: 'docker', hostPlatform: 'linux' });
  assert.equal(dockerState.isLinuxEngine, true);
  assert.equal(dockerState.isAppleEngine, false);
  assert.equal(dockerState.isWslEngine, false);
  assert.equal(resolveEngineDescKey(dockerState), 'onboarding.os.linuxDockerDesc');
  assert.equal(shouldShowEngineRecheckAction(dockerState), true);

  const podmanState = resolveOnboardingEngineState({ runtimeEngine: 'podman', hostPlatform: 'linux' });
  assert.equal(podmanState.isLinuxEngine, true);
  assert.equal(podmanState.isAppleEngine, false);
  assert.equal(podmanState.isWslEngine, false);
  assert.equal(resolveEngineDescKey(podmanState), 'onboarding.os.linuxPodmanDesc');
  assert.equal(shouldShowEngineRecheckAction(podmanState), true);

  // Undefined runtimeEngine on Linux falls back to hostPlatform rather than Apple Container
  const linuxFallbackState = resolveOnboardingEngineState({ hostPlatform: 'linux' });
  assert.equal(linuxFallbackState.runtimeEngine, 'docker');
  assert.equal(linuxFallbackState.isLinuxEngine, true);
  assert.equal(linuxFallbackState.isAppleEngine, false);
  assert.equal(resolveEngineDescKey(linuxFallbackState), 'onboarding.os.linuxDockerDesc');
  assert.equal(shouldShowEngineRecheckAction(linuxFallbackState), true);

  // macOS and Windows retain their respective installer branches
  const appleState = resolveOnboardingEngineState({ runtimeEngine: 'apple-container', hostPlatform: 'darwin' });
  assert.equal(appleState.isAppleEngine, true);
  assert.equal(appleState.isLinuxEngine, false);
  assert.equal(resolveEngineDescKey(appleState), 'onboarding.os.appleDesc');
  assert.equal(shouldShowEngineRecheckAction(appleState), false);
  assert.equal(resolveEngineDescKey(appleState, { appleInstallerPhase: 'opened' }), 'onboarding.os.appleOpened');
  assert.equal(shouldShowEngineRecheckAction(appleState, { appleInstallerPhase: 'opened' }), true);

  const wslState = resolveOnboardingEngineState({ runtimeEngine: 'wsl2', hostPlatform: 'win32' });
  assert.equal(wslState.isWslEngine, true);
  assert.equal(wslState.isLinuxEngine, false);
  assert.equal(resolveEngineDescKey(wslState), 'onboarding.os.wslDesc');
  assert.equal(shouldShowEngineRecheckAction(wslState), false);
  assert.equal(resolveEngineDescKey(wslState, { wslNeedsReboot: true }), 'onboarding.os.wslReboot');
  assert.equal(shouldShowEngineRecheckAction(wslState, { wslNeedsReboot: true }), true);

  // Ensure Apple Container polling and install POST are explicitly guarded by isAppleEngine
  const src = readFileSync(resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'), 'utf8');
  assert.match(src, /if \(!open \|\| !isNeedEngine \|\| !isAppleEngine\) return;/);
  assert.match(src, /else if \(isAppleEngine\)\s*\{\s*const res = await hubFetch\('\/api\/system\/bootstrap\/install-apple-container'/);
  assert.match(src, /const activeEngineSnap = isWslEngine \? wslInstaller : isAppleEngine \? appleInstaller : null;/);
});

test('SettingsModal exposes Network & Firewall route, inline Language switcher, Maintenance subpage, and AgentActivityDrawer Manage firewall shortcut', async () => {
  const { loadI18nNamespace } = await import('../src/i18n');
  await Promise.all([
    loadI18nNamespace('settings', 'en'),
    loadI18nNamespace('settings', 'zh-Hans'),
  ]);
  const { SettingsModal } = await import('../src/settings/SettingsModal');
  const { AgentActivityDrawer } = await import('../src/agent-island');

  const baseSettingsProps = {
    open: true,
    onOpenChange: () => undefined,
    theme: 'light' as const,
    onThemeChange: () => undefined,
    customWallpaperUrl: null,
    uploadingWallpaper: false,
    onUploadWallpaper: () => undefined,
    onRemoveCustomWallpaper: () => undefined,
    resetting: false,
    onResetVm: () => undefined,
    workspaceDir: '/Users/demo/Hi0',
    egressMode: 'allowlist' as const,
  };

  // 1. Main Settings view has streamlined M3 rows (Appearance & Language, Network & Firewall, Maintenance, About Hi0) and zero inline danger buttons
  const generalHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      ...baseSettingsProps,
      requestedRoute: null,
    }),
  );
  assert.match(generalHtml, /data-route-link="appearance"/);
  assert.match(generalHtml, /English/);
  assert.match(generalHtml, /data-route-link="network"/);
  assert.match(generalHtml, /data-route-link="general\/maintenance"/);
  assert.match(generalHtml, /data-route-link="general\/about"/);
  assert.doesNotMatch(generalHtml, /Clear Data|Factory Reset|Uninstall…|Software Update|Open Source Licenses/);

  // 2. Network & Firewall route renders NetworkSettingsSection with egress mode segmented control
  const networkHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      ...baseSettingsProps,
      requestedRoute: { route: 'network', seq: 1 },
    }),
  );
  assert.match(networkHtml, /data-section="network-egress"/);
  assert.match(networkHtml, /Network &amp; Firewall/);
  assert.match(networkHtml, /Allowlist/);

  // 3. Reset & Maintenance subpage isolates Clear Browser Data, Factory Reset, and Uninstall
  const maintenanceHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      ...baseSettingsProps,
      requestedRoute: { route: 'general/maintenance', seq: 2 },
    }),
  );
  assert.match(maintenanceHtml, /data-section="general-maintenance"/);
  assert.match(maintenanceHtml, /Reset &amp; Maintenance/);
  assert.match(maintenanceHtml, /Clear Data/);
  assert.match(maintenanceHtml, /Factory Reset/);
  assert.match(maintenanceHtml, /Uninstall/);

  // 4. AgentActivityDrawer blocked-domain alert renders Manage firewall shortcut alongside Allow
  const blockedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: false,
      onOpenChange: () => undefined,
      controlState: 'AGENT_CONTROL',
      entries: [],
      recentOutputs: [],
      recentClientCount: 1,
      blockedNotice: null,
      blockedEgressDomain: 'api.anthropic.com',
      onOpenNetworkSettings: () => undefined,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(blockedHtml, /api\.anthropic\.com/);
  assert.match(blockedHtml, /data-action="manage-firewall"/);
  assert.match(blockedHtml, /data-action="allow-domain"/);
});

test('Centralized z-index tokens keep Dynamic Island above fullscreen overlays and portal DockOutputsStack peek to document.body', async () => {
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const activityCss = readFileSync(resolve(consoleRoot, 'src/native-apps/hi0-activity.css'), 'utf8');
  const quickLookCss = readFileSync(resolve(consoleRoot, 'src/components/space-quick-look.css'), 'utf8');
  const islandCss = readFileSync(resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'), 'utf8');
  const handoffCss = readFileSync(resolve(consoleRoot, 'src/security/handoff.css'), 'utf8');
  const dockSrc = readFileSync(resolve(consoleRoot, 'src/components/DockOutputsStack.tsx'), 'utf8');
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');

  const readToken = (name: string): number => {
    const match = tokensCss.match(new RegExp(`${name}\\s*:\\s*(\\d+)\\s*;`));
    assert.ok(match, `tokens.css must define ${name}`);
    return Number(match[1]);
  };

  const zDock = readToken('--hi0-z-dock');
  const zDockPeek = readToken('--hi0-z-dock-peek');
  const zActivity = readToken('--hi0-z-fullscreen-activity');
  const zOutputs = readToken('--hi0-z-fullscreen-outputs');
  const zQuickLook = readToken('--hi0-z-fullscreen-quicklook');
  const zIsland = readToken('--hi0-z-dynamic-island');
  const zHandoff = readToken('--z-overlay-handoff');
  assert.match(
    handoffCss,
    /z-index\s*:\s*var\(--z-overlay-handoff,\s*6150\)\s*;/,
    'handoff.css must reference --z-overlay-handoff token',
  );

  assert.ok(zDock < zDockPeek, 'dock peek must stack above dock');
  assert.ok(zDockPeek < zActivity, 'Activity fullscreen must stack above dock peek');
  assert.ok(zActivity < zOutputs, 'Outputs fullscreen token must sit above Activity');
  assert.ok(zOutputs < zQuickLook, 'Quick Look must stack above Outputs');
  assert.ok(zQuickLook < zIsland, 'Dynamic Island must stack above Quick Look and all fullscreen panels');
  assert.ok(zIsland < zHandoff, 'Dynamic Island must stay below security handoff modal');

  // CSS rules consume centralized tokens rather than hardcoded z-index literals
  assert.match(consoleCss, /\.hi0-dock\s*\{[^}]*z-index:\s*var\(--hi0-z-dock\b/s);
  assert.match(consoleCss, /\.hi0-dock\s*\{[^}]*transform:\s*translateX\(-50%\)/s);
  assert.match(consoleCss, /\.hi0-dock-stack-peek\s*\{[^}]*position:\s*fixed\b[^}]*z-index:\s*var\(--hi0-z-dock-peek\b/s);
  assert.match(activityCss, /\.hi0-act-fullscreen\s*\{[^}]*z-index:\s*var\(--hi0-z-fullscreen-activity\b/s);
  assert.match(quickLookCss, /\.hi0-ql-backdrop\s*\{[^}]*z-index:\s*var\(--hi0-z-fullscreen-quicklook\b/s);
  assert.match(islandCss, /\.hi0-di-anchor\s*\{[^}]*z-index:\s*var\(--hi0-z-dynamic-island\b/s);
  assert.match(islandCss, /\.hi0-di-anchor\[data-fullscreen-overlay='true'\]\s*\{[^}]*top:\s*64px/s);
  assert.match(islandCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.hi0-di-anchor\s*\{[^}]*transition:\s*none/s);

  // DockOutputsStack portals .hi0-dock-stack-peek into document.body with resize/scroll/hide cleanup
  assert.match(dockSrc, /createPortal\(/);
  assert.match(dockSrc, /document\.body/);
  assert.match(dockSrc, /window\.addEventListener\('resize'/);
  assert.match(dockSrc, /window\.addEventListener\('scroll'/);
  assert.match(dockSrc, /data-hidden/);

  // App.tsx passes fullscreenOverlayActive to AgentActivityDrawer and dockHidden to DockOutputsStack
  assert.match(appSrc, /fullscreenOverlayActive=\{activityFullscreenOpen \|\| Boolean\(quickLookPath\)\}/);
  assert.match(appSrc, /dockHidden=\{dockHidden\}/);

  // AgentActivityDrawer stamps data-fullscreen-overlay="true" while DesktopToastLayer carries hi0-di-toast-tray
  const { AgentActivityDrawer } = await import('../src/agent-island/AgentActivityDrawer');
  const { DesktopToastLayer } = await import('../src/agent-island/DesktopToastLayer');
  const overlayHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: false,
      fullscreenOverlayActive: true,
      onOpenChange: () => undefined,
      controlState: 'AGENT_CONTROL',
      entries: [],
      recentOutputs: [],
      recentClientCount: 1,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onPauseAgent: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(overlayHtml, /class="hi0-di-anchor arc-ui"[^>]*data-fullscreen-overlay="true"/);
  const toastOverlayHtml = renderToStaticMarkup(
    React.createElement(DesktopToastLayer, {
      topBarOffset: 'island',
      toasts: [{ id: 't-1', title: 'Agent alert', tone: 'warning' }],
      onDismissToast: () => undefined,
    }),
  );
  assert.match(toastOverlayHtml, /hi0-di-toast-tray/);
  assert.match(toastOverlayHtml, /Agent alert/);
});

test('Windows caption safe-area tokens and overlay top offsets clear the 36px caption strip', () => {
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const dynamicIslandCss = readFileSync(
    resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'),
    'utf8',
  );
  const handoffCss = readFileSync(resolve(consoleRoot, 'src/security/handoff.css'), 'utf8');

  // Shared Windows caption safe-area tokens defined on :root and overridden on Windows
  assert.match(
    consoleCss,
    /:root\s*\{[^}]*--hi0-win-caption-height:\s*0px;[^}]*--hi0-win-caption-width:\s*0px;/s,
  );
  assert.match(
    consoleCss,
    /:root\[data-hi0-shell='windows'\]\s*\{[^}]*--hi0-win-caption-height:\s*36px;[^}]*--hi0-win-caption-width:\s*138px;/s,
  );

  // Caption drag strip and window controls reuse the shared tokens as a single source of truth
  assert.match(
    consoleCss,
    /:root\[data-hi0-shell='windows'\]\s+\.hi0-shell-drag-strip\s*\{[^}]*right:\s*var\(--hi0-win-caption-width\);/s,
  );
  assert.match(
    consoleCss,
    /\.hi0-shell-win-controls\s*\{[^}]*height:\s*var\(--hi0-win-caption-height\);/s,
  );

  // All three top-pinned overlays define :root[data-hi0-shell='windows'] top clearance
  assert.match(
    dynamicIslandCss,
    /:root\[data-hi0-shell='windows'\]\s+\.hi0-di-anchor\s*\{[^}]*top:\s*calc\(var\(--hi0-win-caption-height\)\s*\+\s*6px\);/s,
  );
  assert.match(
    dynamicIslandCss,
    /:root\[data-hi0-shell='windows'\]\s+\.hi0-di-anchor\[data-handoff-active='true'\]\s*\{[^}]*top:\s*calc\(var\(--hi0-win-caption-height\)\s*\+\s*58px\);/s,
  );
  assert.match(
    handoffCss,
    /:root\[data-hi0-shell='windows'\]\s+\.hi0-handoff-cluster\s*\{[^}]*top:\s*calc\(var\(--hi0-win-caption-height\)\s*\+\s*6px\);/s,
  );
  assert.match(
    consoleCss,
    /:root\[data-hi0-shell='windows'\]\s+\.hi0-fs-exit-zone\s*\{[^}]*top:\s*var\(--hi0-win-caption-height\);/s,
  );
});

test('mac-shell hi0SetTheme resets NSWindow.appearance to nil for system theme', () => {
  const swiftSrc = readFileSync(resolve(consoleRoot, '../mac-shell/Sources/main.swift'), 'utf8');
  assert.match(
    swiftSrc,
    /if message\.name == "hi0SetTheme"[\s\S]*?case "dark":\s*self\.window\.appearance = NSAppearance\(named: \.darkAqua\)\s*case "light":\s*self\.window\.appearance = NSAppearance\(named: \.aqua\)\s*default:\s*self\.window\.appearance = nil/,
    'mac-shell hi0SetTheme must pin darkAqua/aqua only for explicit dark/light and reset appearance to nil otherwise',
  );
});

test('mac-shell runQuickCommand drains stdout asynchronously with a bounded timeout and pipe cleanup', () => {
  const swiftSrc = readFileSync(resolve(consoleRoot, '../mac-shell/Sources/main.swift'), 'utf8');
  const fnMatch = swiftSrc.match(/private func runQuickCommand\([\s\S]*?\n    \}/);
  assert.ok(fnMatch, 'runQuickCommand must exist in mac-shell/Sources/main.swift');
  const fnBody = fnMatch[0];
  assert.doesNotMatch(
    fnBody,
    /proc\.waitUntilExit\(\)/,
    'runQuickCommand must not call blocking proc.waitUntilExit() before draining stdout',
  );
  assert.match(
    fnBody,
    /readHandle\.readToEnd\(\)/,
    'runQuickCommand must drain stdout asynchronously via readHandle.readToEnd()',
  );
  assert.match(
    fnBody,
    /timeout:\s*TimeInterval/,
    'runQuickCommand must accept a bounded timeout parameter',
  );
  assert.match(
    fnBody,
    /proc\.terminate\(\)[\s\S]*?kill\(pid,\s*SIGKILL\)/,
    'runQuickCommand must terminate and force-kill hung child processes on timeout',
  );
  assert.match(
    fnBody,
    /defer\s*\{[\s\S]*?closeWriteHandle\(\)[\s\S]*?closeReadHandle\(\)/,
    'runQuickCommand must close both pipe handles on every exit path',
  );
});

test('mac-shell isLocalPortAvailable does not set SO_REUSEADDR and startHubProcess enables HI0_HUB_PORT_STRICT', () => {
  const swiftSrc = readFileSync(resolve(consoleRoot, '../mac-shell/Sources/main.swift'), 'utf8');
  const portFnMatch = swiftSrc.match(/private func isLocalPortAvailable\([\s\S]*?\n    \}/);
  assert.ok(portFnMatch, 'isLocalPortAvailable must exist in mac-shell/Sources/main.swift');
  assert.doesNotMatch(
    portFnMatch[0],
    /SO_REUSEADDR/,
    'isLocalPortAvailable must not set SO_REUSEADDR before Darwin.bind',
  );

  const startFnMatch = swiftSrc.match(/private func startHubProcess\(\) -> Bool \{[\s\S]*?\n    \}/);
  assert.ok(startFnMatch, 'startHubProcess must exist in mac-shell/Sources/main.swift');
  assert.match(
    startFnMatch[0],
    /env\["HI0_HUB_PORT_STRICT"\]\s*=\s*"1"/,
    'startHubProcess must set HI0_HUB_PORT_STRICT=1',
  );
  assert.match(
    startFnMatch[0],
    /if self\.hubRestartAttempts < 3/,
    'startHubProcess terminationHandler must preserve the hubRestartAttempts < 3 crash-loop cap',
  );
});

test('mac-shell stops managed Hub on terminate, readiness timeout, and hi0Retry without affecting external Hub mode', () => {
  const swiftSrc = readFileSync(resolve(consoleRoot, '../mac-shell/Sources/main.swift'), 'utf8');
  assert.match(
    swiftSrc,
    /private func stopManagedHubProcess\([\s\S]*?guard !isExternalHubMode else[\s\S]*?hubProcess = nil[\s\S]*?shellOwnsHub = false[\s\S]*?proc\.terminate\(\)[\s\S]*?kill\(pid,\s*SIGKILL\)/,
    'stopManagedHubProcess must guard !isExternalHubMode, clear hubProcess/shellOwnsHub, and send SIGTERM then SIGKILL',
  );
  assert.match(
    swiftSrc,
    /func applicationWillTerminate\([\s\S]*?stopManagedHubProcess\(reason:\s*"application terminating",\s*synchronous:\s*true\)/,
    'applicationWillTerminate must delegate to stopManagedHubProcess synchronously',
  );
  assert.match(
    swiftSrc,
    /if attemptsRemaining <= 0[\s\S]*?if self\.isExternalHubMode[\s\S]*?\} else \{\s*self\.stopManagedHubProcess\(reason:\s*"startup readiness timed out"\)/,
    'waitForHubAndLoad must stop managed Hub on readiness timeout while leaving external Hub mode untouched',
  );
  assert.match(
    swiftSrc,
    /if message\.name == "hi0Retry"[\s\S]*?if self\.isExternalHubMode \{\s*self\.ensureHubAndLoad\(\)\s*return\s*\}[\s\S]*?self\.stopManagedHubProcess\(reason:\s*"user retry"\)[\s\S]*?!self\.isLocalPortAvailable\(self\.hubPort\)[\s\S]*?self\.pickNonReservedFreeLocalPort\(\)[\s\S]*?self\.ensureHubAndLoad\(\)/,
    'hi0Retry must stop managed Hub, switch to a free port when occupied, and call ensureHubAndLoad without stopping external Hubs',
  );
});

test('Shared focus ring tokens, global/Arc :focus-visible, forced-colors fallbacks, and component focus indicators satisfy WCAG 2.2', () => {
  const generatedTokens = readFileSync(resolve(consoleRoot, 'src/styles/generated-tokens.css'), 'utf8');
  assert.match(generatedTokens, /--hi0-focus-ring-width:\s*2px;/);
  assert.match(generatedTokens, /--hi0-focus-ring-offset:\s*2px;/);
  assert.match(generatedTokens, /--hi0-focus-ring:\s*#1868C4;/);
  assert.match(generatedTokens, /--hi0-focus-ring:\s*#2474DB;/);
  assert.match(generatedTokens, /--focus-ring:\s*var\(--hi0-focus-ring\b/);
  assert.match(generatedTokens, /--focus-outline:\s*var\(--hi0-focus-ring\b/);

  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8');
  assert.match(globalCss, /:focus-visible\s*\{[^}]*--hi0-focus-ring/s);
  assert.match(globalCss, /\.hi0-focus-ring:focus-visible/);
  assert.match(globalCss, /\.hi0-focus-ring-within:focus-within:has\(:focus-visible\)/);
  assert.match(globalCss, /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*Highlight/s);

  const arcCss = readFileSync(resolve(consoleRoot, 'src/ui/arc.css'), 'utf8');
  assert.match(arcCss, /:where\(\.arc-ui\)\s+:focus-visible:where\(:not\([^)]*\)\)\s*\{[^}]*--hi0-focus-ring/s);
  assert.doesNotMatch(arcCss, /:not\([^)]*\b(?:input|textarea)\b/);
  assert.match(arcCss, /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*Highlight/s);

  const inputCss = readFileSync(resolve(consoleRoot, 'src/components/arc/input/input.module.css'), 'utf8');
  assert.match(inputCss, /\.input:focus-visible\s*\{[^}]*outline:[^}]*--hi0-focus-ring/s);
  assert.match(inputCss, /\.input\[aria-invalid="true"\]:focus-visible\s*\{[^}]*outline:[^}]*--hi0-danger/s);
  assert.doesNotMatch(inputCss, /\.input:focus-visible\s*\{[^}]*--hi0-accent-soft/s);

  const searchCss = readFileSync(
    resolve(consoleRoot, 'src/components/arc/expanding-search/expanding-search.module.css'),
    'utf8',
  );
  assert.doesNotMatch(searchCss, /\.shell:focus-within\s*\{[^}]*--hi0-accent-soft/s);
  assert.match(searchCss, /\.trigger:focus-visible\s*\{[^}]*--hi0-focus-ring[^}]*outline-offset:\s*-2px;/s);
  assert.match(searchCss, /\.input:focus-visible\s*\{[^}]*--hi0-focus-ring[^}]*outline-offset:\s*-2px;/s);

  const segCss = readFileSync(
    resolve(consoleRoot, 'src/components/arc/segmented-control/segmented-control.module.css'),
    'utf8',
  );
  assert.match(segCss, /\.button:focus-visible\s*\{[^}]*--hi0-focus-ring[^}]*outline-offset:\s*-2px;/s);

  const dialogCss = readFileSync(resolve(consoleRoot, 'src/components/arc/dialog/dialog.module.css'), 'utf8');
  assert.doesNotMatch(dialogCss, /\.content:focus\s*\{\s*outline:\s*none;\s*\}/);
  assert.match(dialogCss, /\.content:focus-visible\s*\{[^}]*--hi0-focus-ring/s);

  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(consoleCss, /\.hi0-launcher__spotlight-input:focus-visible\s*\{[^}]*--hi0-focus-ring/s);

  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');
  assert.doesNotMatch(
    settingsCss,
    /\.hi0-macset__wp-more-tile:focus-visible:not\(:disabled\)\s*\{[^}]*outline:\s*none/s,
  );
  assert.doesNotMatch(settingsCss, /\.hi0-macset__wp-credit-link:focus-visible\s*\{[^}]*outline:\s*none/s);
  assert.match(
    settingsCss,
    /\.hi0-macset__wp-card:focus-visible\s+\.hi0-macset__wp-thumb\s*\{[^}]*--hi0-focus-ring/s,
  );

  const managedStageCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/managed-stage.css'), 'utf8');
  assert.match(
    managedStageCss,
    /\.hi0-stmp__search:focus-within:has\(:focus-visible\)\s*\{[^}]*--md-sys-color-primary/s,
    'StageModelPopover search pill must render an inset rounded focus ring without clipping outer popover corners',
  );
  assert.doesNotMatch(
    managedStageCss,
    /\.hi0-spirit-bootstrap-mission-pill:focus-visible\s*\{[^}]*outline:\s*none/s,
  );
  assert.doesNotMatch(
    managedStageCss,
    /\.hi0-spirit-bootstrap-missions__close:focus-visible\s*\{[^}]*outline:\s*none/s,
  );
  assert.doesNotMatch(managedStageCss, /\.hi0-iui__list-btn:focus-visible\s*\{[^}]*outline:\s*none/s);

  const outputsGalleryCss = readFileSync(
    resolve(consoleRoot, 'src/native-apps/outputs-gallery.css'),
    'utf8',
  );
  assert.doesNotMatch(outputsGalleryCss, /\.hi0-og-search__input\s*\{[^}]*outline:\s*none/s);
  assert.match(outputsGalleryCss, /\.hi0-og-search__input:focus-visible\s*\{[^}]*--hi0-focus-ring/s);

  const agentModelsCss = readFileSync(resolve(consoleRoot, 'src/settings/agent-models.css'), 'utf8');
  assert.match(
    agentModelsCss,
    /\.hi0-mpick__search-wrap:focus-within:has\(:focus-visible\)\s*\{[^}]*--md-sys-color-primary/s,
  );

  const onboardingCss = readFileSync(resolve(consoleRoot, 'src/onboarding/onboarding.css'), 'utf8');
  assert.match(onboardingCss, /\.hi0-os-ob__ws-input:focus-visible\s*\{[^}]*--hi0-focus-ring/s);

  const handoffCss = readFileSync(resolve(consoleRoot, 'src/security/handoff.css'), 'utf8');
  assert.doesNotMatch(handoffCss, /\.hi0-handoff-pill:focus-visible\s*\{[^}]*#fbbf24/s);
  assert.match(handoffCss, /\.hi0-handoff-pill:focus-visible\s*\{[^}]*outline:[^}]*--hi0-focus-ring/s);
});

test('Dark-mode Quick Look preserves readable preview canvases and rim-lit floating elevation parity', () => {
  const qlCss = readFileSync(resolve(consoleRoot, 'src/components/space-quick-look.css'), 'utf8');

  // Strictly matte (glassBlur: 0px)
  assert.doesNotMatch(qlCss, /backdrop-filter\s*:\s*[^;]*blur\s*\(/i);

  // HTML/PDF iframe preview uses explicit #ffffff paper canvas (not dark --hi0-card)
  const iframeBlock = qlCss.match(/\.hi0-ql-iframe\s*\{([^}]*)\}/);
  assert.ok(iframeBlock, 'space-quick-look.css must define .hi0-ql-iframe');
  assert.match(iframeBlock[1], /background:\s*#ffffff\s*;/i);

  // Dark-mode photo preview uses a light-neutral matte checkerboard so transparent dark-ink diagrams stay legible
  const darkPhotoBlock = qlCss.match(/:root\[data-theme='dark'\]\s+\.hi0-ql-photo\s*\{([^}]*)\}/);
  assert.ok(darkPhotoBlock, "space-quick-look.css must define :root[data-theme='dark'] .hi0-ql-photo");
  assert.match(darkPhotoBlock[1], /background-color:\s*#f3f5f8\s*;/i);
  assert.match(darkPhotoBlock[1], /background-image:\s*[\s\S]*linear-gradient\(/i);

  // All floating Quick Look chrome and preview surfaces define dark rim-lit box-shadow overrides
  for (const selector of [
    '.hi0-ql-close',
    '.hi0-ql-nav',
    '.hi0-ql-meta-card',
    '.hi0-ql-photo',
    '.hi0-ql-card',
    '.hi0-ql-toolbar',
  ]) {
    const escaped = selector.replace('.', '\\.');
    const darkBlock = qlCss.match(
      new RegExp(`:root\\[data-theme='dark'\\]\\s+${escaped}\\s*\\{([^}]*)\\}`),
    );
    assert.ok(darkBlock, `Missing :root[data-theme='dark'] ${selector} elevation override`);
    assert.match(
      darkBlock[1],
      /box-shadow:[\s\S]*inset\s+0\s+1px\s+0\s+rgba\(\s*196\s*,\s*226\s*,\s*248\s*,/i,
      `:root[data-theme='dark'] ${selector} must include Cloud & Abyss rim-light inset highlight`,
    );
  }
});

test('prefers-reduced-motion caps CSS animation iterations, stops infinite spinners, wraps root in MotionConfig, and guards Arc transitions', () => {
  // 1. global.css caps animation-iteration-count while keeping 1ms duration so animationend/transitionend still fire
  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8');
  const globalReducedBlock = globalCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/);
  assert.ok(globalReducedBlock, 'global.css must define @media (prefers-reduced-motion: reduce)');
  assert.match(globalReducedBlock[0], /animation-duration:\s*1ms\s*!important;/);
  assert.match(globalReducedBlock[0], /animation-iteration-count:\s*1\s*!important;/);
  assert.match(globalReducedBlock[0], /transition-duration:\s*1ms\s*!important;/);

  // 2. console.css disables .hi0-spin under prefers-reduced-motion: reduce
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const consoleReducedBlocks = consoleCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/g) ?? [];
  assert.ok(
    consoleReducedBlocks.some((block) => /\.hi0-spin\s*\{[^}]*animation:\s*none;/s.test(block)),
    'console.css must disable .hi0-spin animation under prefers-reduced-motion: reduce',
  );

  // 3. dynamic-island-morph.css gates .hi0-di-spin-icon behind prefers-reduced-motion: no-preference
  const diCss = readFileSync(resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'), 'utf8');
  const diNoPrefBlocks = diCss.match(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[\s\S]*?\n\}/g) ?? [];
  assert.ok(
    diNoPrefBlocks.some((block) => /\.hi0-di-spin-icon\s*\{[^}]*animation:\s*hi0-di-spin/s.test(block)),
    'dynamic-island-morph.css must wrap .hi0-di-spin-icon in @media (prefers-reduced-motion: no-preference)',
  );

  // 4. main.tsx imports MotionConfig from motion/react and wraps <App /> with reducedMotion="user"
  const mainSrc = readFileSync(resolve(consoleRoot, 'src/main.tsx'), 'utf8');
  assert.match(mainSrc, /import\s*\{[^}]*\bMotionConfig\b[^}]*\}\s*from\s*['"]motion\/react['"]/);
  assert.match(mainSrc, /<MotionConfig\s+reducedMotion="user">[\s\S]*?<App\s*\/>[\s\S]*?<\/MotionConfig>/);

  // 5. Arc primitives honor reduced motion without running animations
  const expandingSearchSrc = readFileSync(
    resolve(consoleRoot, 'src/components/arc/expanding-search/expanding-search.tsx'),
    'utf8',
  );
  assert.match(expandingSearchSrc, /duration:\s*reduced\s*\?\s*0\s*:\s*0\.12/);
  assert.match(expandingSearchSrc, /if\s*\(!reduced\s*&&\s*width\.isAnimating\(\)\)\s*animate\(width,\s*goal,\s*ES_OPEN_SPRING\)/);

  const tooltipSrc = readFileSync(resolve(consoleRoot, 'src/components/arc/tooltip/tooltip.tsx'), 'utf8');
  assert.match(tooltipSrc, /transition=\{reduced\s*\?\s*\{\s*duration:\s*0\s*\}\s*:/);

  const dialogSrc = readFileSync(resolve(consoleRoot, 'src/components/arc/dialog/dialog.tsx'), 'utf8');
  assert.match(dialogSrc, /transition=\{reduced\s*\?\s*\{\s*duration:\s*0\s*\}\s*:/);
});

test('SettingsModal exposes Personalization & Integrations drill-in rows (Appearance, Voice & Orb, Connectors, About) and shares SETTINGS_ROUTES with App.tsx', async () => {
  const { loadI18nNamespace } = await import('../src/i18n');
  await Promise.all([
    loadI18nNamespace('settings', 'en'),
    loadI18nNamespace('settings', 'zh-Hans'),
  ]);
  const { SETTINGS_ROUTES, isSettingsRouteId } = await import('@hi0/protocol');
  const { SettingsModal, resolveVisibleRoute } = await import('../src/settings/SettingsModal');
  const { CLIENT_LIVE_VOICE_IDS } = await import('../src/managed-agent/live-subtitle-style');

  // Every route in SETTINGS_ROUTES resolves to itself without redirecting to general
  for (const route of SETTINGS_ROUTES) {
    assert.equal(resolveVisibleRoute(route), route);
  }
  assert.equal(resolveVisibleRoute('resources'), 'general');
  assert.equal(isSettingsRouteId('network'), true);
  assert.equal(isSettingsRouteId('voice'), true);
  assert.equal(isSettingsRouteId('resources'), false);

  const baseProps = {
    open: true,
    onOpenChange: () => undefined,
    theme: 'light' as const,
    themePreference: 'system' as const,
    onThemeChange: () => undefined,
    onThemePreferenceChange: () => undefined,
    customWallpaperUrl: null,
    uploadingWallpaper: false,
    onUploadWallpaper: () => undefined,
    onRemoveCustomWallpaper: () => undefined,
    resetting: false,
    onResetVm: () => undefined,
    workspaceDir: '/Users/demo/Hi0',
    egressMode: 'all' as const,
  };

  // 1. Unified M3 sheet shows Preferences & Connections drill-in rows and consolidated About Hi0 row (connectors entry deferred until Composio migration)
  const unifiedHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, { ...baseProps, requestedRoute: null }),
  );
  assert.match(unifiedHtml, /data-route-link="appearance"/);
  assert.match(unifiedHtml, /data-route-link="voice"/);
  assert.doesNotMatch(unifiedHtml, /data-route-link="connectors"/);
  assert.match(unifiedHtml, /data-route-link="general\/about"/);
  assert.doesNotMatch(unifiedHtml, /3 Available/);

  // 2. Appearance & Language drill-in renders Language switcher, Light/Dark/Auto theme selector, and Wallpaper controls with Back crumb
  const appearanceHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      ...baseProps,
      requestedRoute: { route: 'appearance', seq: 1 },
    }),
  );
  assert.match(appearanceHtml, /hi0-macset__back-crumb/);
  assert.match(appearanceHtml, /data-setting-row="language"/);
  assert.match(appearanceHtml, /简体中文/);
  assert.match(appearanceHtml, /English/);
  assert.match(appearanceHtml, /hi0-macset__theme-grid/);
  assert.match(appearanceHtml, /Light/);
  assert.match(appearanceHtml, /Dark/);
  assert.match(appearanceHtml, /Auto/);
  assert.match(appearanceHtml, /Curated Wallpapers/);
  assert.match(appearanceHtml, /Upload Custom/);
  assert.doesNotMatch(appearanceHtml, /System Wallpapers/);

  // 3. Voice drill-in renders all 8 voice personas and clean M3 live subtitle toggle (zero obsolete orb-click-mode or rainbow color swatches)
  const voiceHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      ...baseProps,
      requestedRoute: { route: 'voice', seq: 2 },
    }),
  );
  assert.match(voiceHtml, /data-section="voice-orb"/);
  for (const voiceId of CLIENT_LIVE_VOICE_IDS) {
    assert.match(voiceHtml, new RegExp(`data-voice-id="${voiceId}"`));
  }
  assert.match(voiceHtml, /data-setting-row="subtitles-visible"/);
  assert.doesNotMatch(voiceHtml, /data-setting-row="orb-default-interaction"/);
  assert.doesNotMatch(voiceHtml, /data-setting-row="subtitles-color"/);

  // 4. Connectors drill-in renders Connectors header and GitHub, Slack, and Telegram without write-policy bloat when 0 connectors are connected
  const connectorsShellHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      ...baseProps,
      requestedRoute: { route: 'connectors', seq: 3 },
    }),
  );
  assert.match(connectorsShellHtml, /Connectors/);
  const { ConnectorsSettingsSection } = await import('../src/settings/ConnectorsSettingsSection');
  const connectorsHtml = renderToStaticMarkup(
    React.createElement(ConnectorsSettingsSection, { active: true }),
  );
  assert.match(connectorsHtml, /GitHub/);
  assert.match(connectorsHtml, /Slack/);
  assert.match(connectorsHtml, /Telegram/);
  assert.doesNotMatch(connectorsHtml, /Safety Confirmations/);

  // 5. About Hi0 drill-in consolidates version hero, Software Update, Diagnostics, Open Source Licenses, and Support links
  const aboutHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      ...baseProps,
      requestedRoute: { route: 'general/about', seq: 4 },
    }),
  );
  assert.match(aboutHtml, /Hi0 Computer/);
  assert.match(aboutHtml, /hi0-macset__about-hero/);
  assert.match(aboutHtml, /Software Update/);
  assert.match(aboutHtml, /data-route-link="general\/diagnostics"/);
  assert.match(aboutHtml, /data-route-link="general\/licenses"/);
  assert.match(aboutHtml, /Documentation/);
  assert.match(aboutHtml, /Report an Issue/);

  // 6. App.tsx ui.open_settings validates routes via shared isSettingsRouteId
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /isSettingsRouteId\(ext\.route\)/);
  assert.doesNotMatch(appSrc, /ext\.route === 'resources'/);
});

test('Act 1 abyss stage scopes dark surface tokens and orb Fresnel lighting without mutating root theme', async () => {
  const dockSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const orbSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/ZeroSpiritOrb.tsx'), 'utf8');
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/generated-tokens.css'), 'utf8');
  const arcFoundationCss = readFileSync(resolve(consoleRoot, 'src/components/arc/foundation.css'), 'utf8');

  // 1. SpiritOrbDock scopes data-hi0-theme="dark" to the abyss bootstrap capsule during abyss/revealing
  assert.match(
    dockSrc,
    /className="hi0-spirit-dock hi0-spirit-dock--abyss-capsule"[\s\S]*?data-hi0-theme="dark"/,
    'Abyss bootstrap capsule must scope data-hi0-theme="dark" during abyss/revealing',
  );

  // 2. SpiritOrbDock scopes data-hi0-theme="dark" to orb stage transform while isAbyssOrRevealing is true
  assert.match(
    dockSrc,
    /className="hi0-spirit-orb-stage-transform"[\s\S]*?data-hi0-theme=\{isAbyssOrRevealing \? 'dark' : undefined\}/,
    'Orb stage transform must scope data-hi0-theme="dark" only while isAbyssOrRevealing is true',
  );

  // 3. SpiritOrbDock passes darkSurface={isAbyssOrRevealing} to ZeroSpiritOrb
  assert.match(
    dockSrc,
    /<ZeroSpiritOrb[\s\S]*?darkSurface=\{isAbyssOrRevealing\}[\s\S]*?\/>/,
    'SpiritOrbDock must pass darkSurface={isAbyssOrRevealing} into ZeroSpiritOrb',
  );

  // 4. ZeroSpiritOrb exposes darkSurface and applies it to both resolveThemeAwareOrbStyle and uDark uniform
  assert.match(orbSrc, /\bdarkSurface\?:\s*boolean;/);
  assert.match(orbSrc, /const effectiveTheme:\s*'light' \| 'dark'\s*=\s*darkSurface \? 'dark' : docTheme;/);
  assert.match(orbSrc, /resolveThemeAwareOrbStyle\(orbStyle \?\? DEFAULT_ORB_STYLE,\s*effectiveTheme\)/);
  assert.match(orbSrc, /const isDark = darkSurfaceRef\.current \|\| docThemeRef\.current === 'dark' \? 1\.0 : 0\.0;/);

  // 5. SSR render check: ZeroSpiritOrb with preset 'auto' switches to dark tone when darkSurface is true
  const { ZeroSpiritOrb } = await import('../src/managed-agent/ZeroSpiritOrb');
  const { DEFAULT_ORB_STYLE } = await import('@hi0/protocol');
  const autoOrbStyle = { ...DEFAULT_ORB_STYLE, preset: 'auto' as const };
  const lightMarkup = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      state: 'idle',
      orbStyle: autoOrbStyle,
      darkSurface: false,
    }),
  );
  const darkMarkup = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      state: 'idle',
      orbStyle: autoOrbStyle,
      darkSurface: true,
    }),
  );
  assert.match(lightMarkup, /data-tone="light"/, 'Auto orb in light mode with darkSurface=false should render light tone');
  assert.match(darkMarkup, /data-tone="dark"/, 'Auto orb in light mode with darkSurface=true should render dark tone');

  // 6. generated-tokens.css and arc/foundation.css expose [data-hi0-theme="dark"] dark tokens and .arc-ui scope
  const darkScopeBlock = tokensCss.match(/:root\[data-theme="dark"\],\s*\[data-hi0-theme="dark"\]\s*\{([\s\S]*?)\n\}/);
  assert.ok(darkScopeBlock, 'generated-tokens.css must define [data-hi0-theme="dark"] token scope');
  assert.match(darkScopeBlock[1], /--hi0-card:\s*#0B0E13;/);
  assert.match(darkScopeBlock[1], /--hi0-ink-strong:\s*#FFFFFF;/);
  assert.match(darkScopeBlock[1], /--hi0-ink-secondary:\s*#92A2B4;/);
  assert.match(darkScopeBlock[1], /--hi0-rim:\s*rgba\(196, 226, 248, 0\.14\);/);
  assert.match(darkScopeBlock[1], /--hi0-accent-on:\s*#FFFFFF;/);
  assert.ok(tokensCss.includes('[data-hi0-theme="dark"] .arc-ui'), 'generated-tokens.css must scope dark .arc-ui tokens');
  assert.ok(arcFoundationCss.includes('[data-hi0-theme="dark"] .arc-ui'), 'arc/foundation.css must scope dark .arc-ui rules');
});

test('Spirit Orb stays visible above Settings/Launcher/QuickLook overlays without morphing into legacy voice pill', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const dockSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const managedStageCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-stage.css'),
    'utf8',
  );
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const quickLookCss = readFileSync(resolve(consoleRoot, 'src/components/space-quick-look.css'), 'utf8');
  const activityCss = readFileSync(resolve(consoleRoot, 'src/native-apps/hi0-activity.css'), 'utf8');

  // 1. App wires aboveOverlay & onLiveVoiceActiveChange to SpiritOrbDock and never renders the legacy voice pill
  assert.match(
    appSrc,
    /<SpiritOrbDock[\s\S]*?visible=\{spiritOrbDockVisible\}[\s\S]*?aboveOverlay=\{spiritOrbAboveOverlay\}[\s\S]*?onLiveVoiceActiveChange=\{setLiveVoiceActive\}/,
    'App.tsx must pass aboveOverlay={spiritOrbAboveOverlay} and onLiveVoiceActiveChange={setLiveVoiceActive} to SpiritOrbDock',
  );
  assert.doesNotMatch(
    dockSrc,
    /hi0-voice-overlay-pill/,
    'SpiritOrbDock must not fall back to the legacy green-dot voice overlay pill',
  );
  assert.match(
    managedStageCss,
    /\.hi0-spirit-dock\[data-above-overlay='true'\]\s*\{[^}]*z-index:\s*var\(--z-overlay-voice-pill,\s*4560\);/s,
    'SpiritOrbDock must elevate above centered Settings/Launcher/QuickLook overlays when data-above-overlay="true"',
  );

  // 2. SpiritOrbDock clears liveVoiceActive on unmount (e.g., SurfaceErrorBoundary reset)
  assert.match(
    dockSrc,
    /useEffect\(\s*\(\) => \(\) => \{\s*onLiveVoiceActiveChangeRef\.current\?\.\(false\);\s*\},\s*\[\],\s*\);/,
    'SpiritOrbDock must notify onLiveVoiceActiveChange(false) on unmount',
  );

  // 3. tokens.css defines --hi0-voice-pill-clearance default 0px and active 48px
  assert.match(
    tokensCss,
    /:root\s*\{[\s\S]*?--hi0-voice-pill-clearance:\s*0px;/,
    'tokens.css must default --hi0-voice-pill-clearance to 0px on :root',
  );
  assert.match(
    tokensCss,
    /:root\[data-hi0-voice-pill='active'\]\s*\{\s*--hi0-voice-pill-clearance:\s*48px;\s*\}/,
    "tokens.css must set --hi0-voice-pill-clearance: 48px on :root[data-hi0-voice-pill='active']",
  );

  // 4. Quick Look and Activity CSS reserve bottom clearance via --hi0-voice-pill-clearance
  assert.match(
    quickLookCss,
    /\.hi0-ql-backdrop\s*\{[\s\S]*?padding:\s*28px 68px calc\(82px \+ var\(--hi0-voice-pill-clearance, 0px\)\);/,
    '.hi0-ql-backdrop must add --hi0-voice-pill-clearance to bottom padding',
  );
  assert.match(
    quickLookCss,
    /\.hi0-ql-toolbar\s*\{[\s\S]*?bottom:\s*calc\(22px \+ var\(--hi0-voice-pill-clearance, 0px\)\);/,
    '.hi0-ql-toolbar must add --hi0-voice-pill-clearance to bottom offset',
  );
  assert.match(
    activityCss,
    /\.hi0-act-fullscreen__body\s*\{[\s\S]*?padding:\s*0 12px calc\(12px \+ var\(--hi0-voice-pill-clearance, 0px\)\) 4px;/,
    '.hi0-act-fullscreen__body must add --hi0-voice-pill-clearance to bottom padding',
  );
});

test('External AI Apps (MCP) has prominent 1-click entry + dedicated M3 settings page, and wl-clipboard utility surfaces stay hidden', async () => {
  const { setLocale } = await import('../src/i18n');
  await setLocale('zh-Hans', { persist: false });

  const { ExternalAgentAccessRow } = await import('../src/settings/ExternalAgentAccessRow');
  const { ExternalMcpSettingsSection } = await import('../src/settings/ExternalMcpSettingsSection');
  const { SettingsModal } = await import('../src/settings/SettingsModal');
  const { applyMcpClientsPayload } = await import('../src/stores/mcp-clients-store');

  // 1. Settings root ExternalAgentAccessRow shows visible 1-click drill-in button when onOpenConnectApps is wired
  const rootRowHtml = renderToStaticMarkup(
    React.createElement(ExternalAgentAccessRow, {
      active: true,
      onOpenConnectApps: () => undefined,
    }),
  );
  assert.match(rootRowHtml, /data-action="manage-external-ai-apps"/);
  assert.match(rootRowHtml, /一键连接/);

  // 2. ExternalMcpSettingsSection renders detected + other Tier-1 clients, test-connection on configured rows, and manual copy
  const sampleMcpClients: Array<import('../src/onboarding/ai-agents').HostMcpClientStatus> = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      userId: 'claude-code',
      transport: 'http',
      detected: true,
      configured: true,
      connected: true,
      liveHandshake: false,
      lastSeenAt: null,
      serverName: 'hi0',
      configPath: '/Users/dev/.claude.json',
      endpoint: 'http://127.0.0.1:1108/mcp?user=claude-code',
      manualCommand: 'claude mcp add hi0',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      userId: 'cursor',
      transport: 'http',
      detected: true,
      configured: false,
      connected: false,
      liveHandshake: false,
      lastSeenAt: null,
      serverName: 'hi0',
      configPath: '/Users/dev/.cursor/mcp.json',
      endpoint: 'http://127.0.0.1:1108/mcp?user=cursor',
      manualCommand: '{"mcpServers":{"hi0":{"url":"http://127.0.0.1:1108/mcp"}}}',
    },
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      userId: 'claude-desktop',
      transport: 'stdio',
      detected: false,
      configured: false,
      connected: false,
      liveHandshake: false,
      lastSeenAt: null,
      serverName: 'hi0',
      configPath: '/Users/dev/Library/Application Support/Claude/claude_desktop_config.json',
      endpoint: 'http://127.0.0.1:1108/mcp?user=claude-desktop',
      manualCommand: '{"mcpServers":{"hi0":{"command":"node"}}}',
    },
  ];
  applyMcpClientsPayload({
    clients: sampleMcpClients,
    users: [],
  });

  const mcpPageHtml = renderToStaticMarkup(
    React.createElement(ExternalMcpSettingsSection, { active: true }),
  );
  assert.match(mcpPageHtml, /data-section="mcp-clients-detected"/);
  assert.match(mcpPageHtml, /data-mcp-client-row="claude-code"/);
  assert.match(mcpPageHtml, /data-action="test-mcp-client"/);
  assert.match(mcpPageHtml, /data-action="open-mcp-client"/);
  assert.match(mcpPageHtml, /data-action="disconnect-mcp-client"/);
  assert.match(mcpPageHtml, /data-mcp-client-row="cursor"/);
  assert.match(mcpPageHtml, /data-action="connect-mcp-client"/);
  assert.match(mcpPageHtml, /data-section="mcp-clients-other"/);
  assert.match(mcpPageHtml, /data-mcp-client-row="claude-desktop"/);

  // 3. SettingsModal renders ExternalMcpSettingsSection when opened directly at route 'mcp'
  const settingsMcpHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      open: true,
      onOpenChange: () => undefined,
      requestedRoute: { route: 'mcp', seq: 1 },
      theme: 'dark',
      onThemeChange: () => undefined,
      customWallpaperUrl: null,
      uploadingWallpaper: false,
      onUploadWallpaper: () => undefined,
      onRemoveCustomWallpaper: () => undefined,
      resetting: false,
      onResetVm: () => undefined,
    }),
  );
  assert.match(settingsMcpHtml, /data-section="mcp-clients-detected"/);

  // 4. Desktop "..." menu exposes direct AI client connect entry and WlandStage filters wl-clipboard utility windows
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /id:\s*'open-mcp-connect'[\s\S]*?onSelect:\s*\(\) => openSettingsAt\('mcp'\)/);

  const wlandStageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.match(wlandStageSrc, /function isInternalWaylandUtilitySurface/);
  assert.match(wlandStageSrc, /appId === 'wl-clipboard'/);
  assert.match(wlandStageSrc, /title === 'wl-clipboard'/);
});

test('v0.4.0 pre-release polish: single Help & Support location, neutral optional MCP check, simplified maintenance without checkpoints, Gemini-focused providers, and macOS idle-sleep assertion', async () => {
  const { setLocale } = await import('../src/i18n');
  await setLocale('zh-Hans', { persist: false });

  const { SettingsModal } = await import('../src/settings/SettingsModal');
  const diagSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/DiagnosticsSettingsSection.tsx'),
    'utf8',
  );
  const modelsSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/AgentModelsSettingsSection.tsx'),
    'utf8',
  );
  const macShellSrc = readFileSync(
    resolve(consoleRoot, '../mac-shell/Sources/main.swift'),
    'utf8',
  );

  // 1. Diagnostics removes duplicate Help & Support section (kept solely in About) and treats unconnected MCP as neutral rather than warning
  assert.doesNotMatch(diagSrc, /settings\.diagnostics\.sectionSupport|HI0_DOCS_URL/);
  assert.match(diagSrc, /function isOptionalMcpUnconnectedCheck/);

  // 2. Maintenance omits vm-checkpoints form and unifies Pause Desktop terminology
  const maintHtml = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      open: true,
      onOpenChange: () => undefined,
      requestedRoute: { route: 'general/maintenance', seq: 1 },
      theme: 'dark',
      onThemeChange: () => undefined,
      customWallpaperUrl: null,
      uploadingWallpaper: false,
      onUploadWallpaper: () => undefined,
      onRemoveCustomWallpaper: () => undefined,
      onRestartVm: () => undefined,
      onPauseVm: () => undefined,
      resetting: false,
      onResetVm: () => undefined,
    }),
  );
  assert.doesNotMatch(maintHtml, /data-section="vm-checkpoints"/);
  assert.match(maintHtml, /暂停桌面环境/);
  assert.doesNotMatch(maintHtml, /暂停虚拟机/);

  // 3. Built-in Agent provider catalog focuses v0.4.0 on Google Gemini
  assert.match(modelsSrc, /CATALOG_PROVIDER_ORDER[^=]*=\s*\['gemini'\]/);

  // 4. mac-shell holds ProcessInfo idleSystemSleepDisabled activity while active and releases on terminate
  assert.match(macShellSrc, /beginActivity\([\s\S]*?\.idleSystemSleepDisabled/);
  assert.match(macShellSrc, /endActivity\(activity\)/);
});
