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

test('Settled Activity glyphs stay neutral without pass/fail checkmarks and NeedsYouTray renders blocked egress quick-allow', async () => {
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

  const { NeedsYouTray } = await import('../src/agent-island/NeedsYouTray');
  const egressBlockedHtml = renderToStaticMarkup(
    React.createElement(NeedsYouTray, {
      blockedEgressDomain: 'api.stripe.com',
      onAllowDomain: () => undefined,
      onDismissDomain: () => undefined,
      onOpenNetworkSettings: () => undefined,
    }),
  );
  assert.match(egressBlockedHtml, /api\.stripe\.com/);
  assert.match(egressBlockedHtml, /data-action="allow-domain"/);
});

test('MCP App live-desktop build complies with Cloud & Abyss WCAG AA contrast', () => {
  const mcpBuildSrc = readFileSync(resolve(repoRoot, 'packages/wland-hub/scripts/build-mcp-app.mjs'), 'utf8');
  assert.match(
    mcpBuildSrc,
    /\[data-theme="light"\]\s*\.btn-accent\s*\{\s*color:\s*#ffffff;\s*\}/,
    'Light-theme .btn-accent must use #ffffff text on #a65d08 (--warn) for >= 4.5:1 WCAG AA contrast',
  );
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

  // Light-mode pill CTAs (base, --handback, plus hover) exist and satisfy WCAG AA >= 4.5:1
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
    ['pill-cta--handback', /:root\[data-theme='light'\]\s+\.hi0-di-pill-cta--handback\s*\{([^}]*)\}/],
    ['pill-cta--handback:hover', /:root\[data-theme='light'\]\s+\.hi0-di-pill-cta--handback:hover\s*\{([^}]*)\}/],
  ] as const) {
    const { fg, bg } = extractPair(re);
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 4.5, `${label} (${fg} on ${bg}) contrast ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
});

test('Settings uses single-row External Agent Access toggle without hardcoded built-in client list', () => {
  const extRowSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ExternalAgentAccessRow.tsx'),
    'utf8',
  );
  assert.match(extRowSrc, /\/api\/system\/external-agent-access/);
  assert.match(extRowSrc, /data-control="external-agent-access-switch"/);
  assert.doesNotMatch(extRowSrc, /BUILTIN_AGENT_META|Claude Code.*Codex.*Grok/s);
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

  // 3. main.tsx imports MotionConfig from motion/react and wraps Fusion routes with reducedMotion="user"
  const mainSrc = readFileSync(resolve(consoleRoot, 'src/main.tsx'), 'utf8');
  assert.match(mainSrc, /import\s*\{[^}]*\bMotionConfig\b[^}]*\}\s*from\s*['"]motion\/react['"]/);
  assert.match(mainSrc, /<MotionConfig\s+reducedMotion="user">[\s\S]*?<FusionComputerApp\s*\/>[\s\S]*?<\/MotionConfig>/);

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
