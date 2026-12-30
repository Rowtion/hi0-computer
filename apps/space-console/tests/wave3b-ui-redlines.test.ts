import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isPassiveReadOnlyHighlight,
  resolveHostBrowserPointerHighlight,
} from '../src/components/host-browser-helpers';
import type { LiveActivityHighlight } from '../src/types/activity';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');
const repoRoot = resolve(consoleRoot, '../..');

function makeHighlight(overrides: Partial<LiveActivityHighlight>): LiveActivityHighlight {
  return {
    actionId: 'act-1',
    x: 320,
    y: 200,
    width: 120,
    height: 40,
    space: 'viewport_logical',
    kind: 'click',
    ...overrides,
  };
}

test('isPassiveReadOnlyHighlight suppresses passive read/observe highlights and allows active actions', () => {
  assert.equal(isPassiveReadOnlyHighlight(null), false);
  assert.equal(isPassiveReadOnlyHighlight(undefined), false);

  // Passive read/observe highlights MUST be suppressed (zero passive blue reading trail)
  assert.equal(isPassiveReadOnlyHighlight(makeHighlight({ kind: 'inspect', tool: 'ui_act' })), true);
  assert.equal(isPassiveReadOnlyHighlight(makeHighlight({ kind: 'move', tool: 'ui_observe' })), true);
  assert.equal(isPassiveReadOnlyHighlight(makeHighlight({ kind: 'move', tool: 'hi0_screenshot' })), true);
  assert.equal(isPassiveReadOnlyHighlight(makeHighlight({ kind: 'move', tool: 'read_page' })), true);
  assert.equal(
    isPassiveReadOnlyHighlight(makeHighlight({ kind: 'move', summary: 'Reading page…' })),
    true,
  );
  assert.equal(
    isPassiveReadOnlyHighlight(
      makeHighlight({ kind: 'move', summaryI18n: { key: 'managed.activity.browsing' } }),
    ),
    true,
  );

  // Real interaction highlights MUST remain visible
  assert.equal(
    isPassiveReadOnlyHighlight(makeHighlight({ kind: 'click', tool: 'ui_act', summary: 'Click Deploy' })),
    false,
  );
  assert.equal(
    isPassiveReadOnlyHighlight(makeHighlight({ kind: 'type', tool: 'ui_act', summary: 'Type query' })),
    false,
  );
  assert.equal(
    isPassiveReadOnlyHighlight(makeHighlight({ kind: 'drag', tool: 'ui_act', summary: 'Drag slider' })),
    false,
  );
});

test('resolveHostBrowserPointerHighlight filters passive reading highlights but preserves active click targets', () => {
  const passive = makeHighlight({
    windowKey: '__hi0_browser__',
    tool: 'ui_observe',
    kind: 'inspect',
    from: { x: 40, y: 40 },
    to: { x: 800, y: 600 },
    summary: 'Reading page…',
  });
  const resolvedPassive = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: true,
    browserVisible: true,
    isAgentControl: true,
    actionHighlight: passive,
    targetsNonBrowserWayland: false,
    hostBrowserCursor: null,
  });
  assert.equal(resolvedPassive, null);

  const activeClick = makeHighlight({
    windowKey: '__hi0_browser__',
    tool: 'ui_act',
    kind: 'click',
    summary: 'Click Deploy Build',
  });
  const resolvedClick = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: true,
    browserVisible: true,
    isAgentControl: true,
    actionHighlight: activeClick,
    targetsNonBrowserWayland: false,
    hostBrowserCursor: null,
  });
  assert.equal(resolvedClick, activeClick);
});

test('OS shell surfaces preserve MD3 frosted glass blur and forbid rainbow/pink-purple glow borders', () => {
  const workspaceStripCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );
  const artlibCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  );
  const companionCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/right-companion-drawer.css'),
    'utf8',
  );
  const railCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-shell-rail.css'),
    'utf8',
  );
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const onboardingCss = readFileSync(
    resolve(consoleRoot, 'src/onboarding/onboarding.css'),
    'utf8',
  );
  const ambientTsx = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/LiveVoiceAmbientOverlay.tsx'),
    'utf8',
  );

  // MD3 frosted glass blur across Left Dock, Top Task Bar, Artifacts Gallery, and Right IM Drawer
  for (const [name, css] of [
    ['hi0-shell-rail.css', railCss],
    ['hi0-workspace-strip.css', workspaceStripCss],
    ['artifacts-library-window.css', artlibCss],
    ['right-companion-drawer.css', companionCss],
  ] as const) {
    assert.match(
      css,
      /backdrop-filter:\s*var\(--hi0-os-surface-blur\)/,
      `${name} must use canonical --hi0-os-surface-blur frosted glass`,
    );
  }

  // Zero rainbow/pink-purple glow borders on active windows, onboarding orb, or ambient horizon
  assert.doesNotMatch(consoleCss, /var\(--hi0-iridescent\)/);
  assert.doesNotMatch(onboardingCss, /var\(--ob-iridescent\)/);
  assert.doesNotMatch(ambientTsx, /\bcRose\b|\bcViolet\b/);

  // Right IM composer concentric corner radius (16px + 8px = 24px outer sheet)
  const imCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-im-panel.css'),
    'utf8',
  );
  assert.match(imCss, /\.hi0-im__composer-wrap\s*\{[^}]*padding:\s*8px;/s);
  assert.match(imCss, /\.hi0-im__composer\s*\{[^}]*border-radius:\s*var\(--md-sys-shape-corner-lg\)/s);
});

test('App gates Top Task Bar when idle, suppresses passive highlights, and audio/macOS guards stay intact', () => {
  const appTsx = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appTsx, /hasActiveTopTaskOrSpace/);
  assert.match(appTsx, /if\s*\(\s*isPassiveReadOnlyHighlight\(incoming\)\s*\)\s*\{\s*return;\s*\}/);

  const workletJs = readFileSync(
    resolve(consoleRoot, 'public/worklets/live-pcm-player.js'),
    'utf8',
  );
  assert.match(workletJs, /sampleRate\s*\*\s*0\.14\b/);
  assert.match(workletJs, /sampleRate\s*\*\s*0\.24\b/);
  assert.match(workletJs, /this\._activeFadeInSamples\s*=\s*this\._fadeInSamples/);

  const voiceHookTs = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/useLiveDuplexVoice.ts'),
    'utf8',
  );
  assert.match(voiceHookTs, /peak\s*>=\s*0\.004/);
  assert.match(voiceHookTs, /getEstimatedPlayoutLatencyMs/);

  const macShellSwift = readFileSync(
    resolve(repoRoot, 'apps/mac-shell/Sources/main.swift'),
    'utf8',
  );
  assert.match(
    macShellSwift,
    /\.userInitiated,\s*\.idleSystemSleepDisabled,\s*\.suddenTerminationDisabled/,
  );
});
