import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFusionRoute } from '@hi0/protocol';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONSOLE_ROOT = join(__dirname, '..');
const REPO_ROOT = join(CONSOLE_ROOT, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), 'utf8');
}

test('Native Fusion views reuse real Space Console components with zero parallel fake shell', () => {
  const orbSrc = readRepoFile('apps/space-console/src/fusion/FusionOrbApp.tsx');
  assert.match(orbSrc, /ZeroSpiritOrb/);
  assert.match(orbSrc, /LiveVoiceRuntimeBridge/);
  assert.match(orbSrc, /HostBrowserViewport/);
  assert.match(orbSrc, /passivePreview/);
  assert.match(orbSrc, /ResizeObserver/);
  assert.match(orbSrc, /setOrbBounds/);
  assert.match(orbSrc, /showOrbContextMenu/);
  assert.match(orbSrc, /\/api\/space\/upload/);
  // Must never auto-pop hover drawers on mouseenter
  assert.doesNotMatch(orbSrc, /onMouseEnter/);

  const browserSrc = readRepoFile('apps/space-console/src/fusion/FusionBrowserApp.tsx');
  assert.match(browserSrc, /HostBrowserViewport/);
  assert.match(browserSrc, /passivePreview=\{false\}/);
  assert.match(browserSrc, /data-ai-active=/);
  assert.match(browserSrc, /\/api\/control\/takeover/);

  const waylandSrc = readRepoFile('apps/space-console/src/fusion/FusionWaylandApp.tsx');
  assert.match(waylandSrc, /subscribedSurfaces=/);
  assert.match(waylandSrc, /data-ai-active=/);

  const panelSrc = readRepoFile('apps/space-console/src/fusion/FusionPanelApp.tsx');
  assert.match(panelSrc, /Hi0ImPanel/);
  assert.match(panelSrc, /buildAuthenticatedArtifactThumbUrl/);
  assert.match(panelSrc, /openSettingsWindow/);
  assert.doesNotMatch(panelSrc, /SettingsModal/, 'Settings must open in its own dedicated native window, never nested in Home');

  const settingsSrc = readRepoFile('apps/space-console/src/fusion/FusionSettingsApp.tsx');
  assert.match(settingsSrc, /SettingsModal/);
  assert.match(settingsSrc, /closeOrHideWindow\('settings'\)/);

  const viewerSrc = readRepoFile('apps/space-console/src/artifacts/StandaloneArtifactViewer.tsx');
  assert.match(viewerSrc, /nativeWindow/);
  assert.match(viewerSrc, /updateWindowState/);

  const controlHookSrc = readRepoFile('apps/space-console/src/fusion/useFusionControlEvents.ts');
  assert.match(controlHookSrc, /onOpenSettingsRequestedRef/);
  assert.match(controlHookSrc, /\}, \[clientId\]\);/);
});

test('Native Fusion CSS enforces transparent orb canvas, calm MD3 tokens, and zero rainbow gradients', () => {
  const css = readRepoFile('apps/space-console/src/fusion/fusion-shell.css');
  assert.match(css, /html\[data-hi0-fusion='orb'\][\s\S]*background:\s*transparent\s*!important/);
  assert.match(css, /var\(--hi0-os-surface-blur\)/);
  assert.match(css, /\.hi0-fusion-task-halo__seg\[data-seg='1'\]/);
  assert.match(css, /\.hi0-fusion-task-halo__seg\[data-seg='2'\]/);
  assert.match(css, /\.hi0-fusion-task-halo__seg\[data-seg='3'\]/);
  assert.match(css, /\.hi0-fusion-task-halo__seg\[data-seg='warning'\]/);
  assert.match(css, /\.hi0-fusion-task-halo__seg\[data-seg='danger'\]/);
  assert.doesNotMatch(css, /conic-gradient/i);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
});

test('mac-shell NativeFusion modules are thin WKWebView orchestrators with zero SwiftUI fake UI and zero-prompt Keychain', () => {
  const swiftFiles = [
    'apps/mac-shell/Sources/NativeFusion/FusionOrbPanelController.swift',
    'apps/mac-shell/Sources/NativeFusion/FusionWindowManager.swift',
    'apps/mac-shell/Sources/NativeFusion/FusionBridgeCoordinator.swift',
  ];
  for (const rel of swiftFiles) {
    const content = readRepoFile(rel);
    assert.doesNotMatch(content, /import SwiftUI/, `${rel} must not build a parallel SwiftUI fake shell`);
    assert.doesNotMatch(content, /演示场景/, `${rel} must not include demo menus`);
  }

  const orbSwift = readRepoFile('apps/mac-shell/Sources/NativeFusion/FusionOrbPanelController.swift');
  assert.match(orbSwift, /drawsBackground/);
  assert.match(orbSwift, /acceptsFirstMouse/);
  assert.match(orbSwift, /computeOrbPanelFrame/);

  const winSwift = readRepoFile('apps/mac-shell/Sources/NativeFusion/FusionWindowManager.swift');
  assert.match(winSwift, /RegisterEventHotKey/);
  assert.match(winSwift, /formatFusionWindowTitle/);
  assert.match(winSwift, /FusionPanelGracePolicy/);
  assert.doesNotMatch(winSwift, /AXIsProcessTrusted|CGPreflightScreenCaptureAccess/);
  // Regression guard: openWindow(kind: .settings) must NEVER recurse back into openSettingsWindow()
  assert.doesNotMatch(
    winSwift,
    /if kind == \.settings\s*\{[\s\S]*?openSettingsWindow\(\)/,
    'openWindow(kind: .settings) must not recurse into openSettingsWindow()',
  );

  const keychainSwift = readRepoFile('apps/mac-shell/Sources/NativeFusion/MacKeychainVault.swift');
  assert.match(keychainSwift, /kSecUseDataProtectionKeychain/);
  assert.match(keychainSwift, /interactionNotAllowed = true/);
  assert.match(keychainSwift, /currentBinaryAppleTeamIdentifier/);

  const mainSwift = readRepoFile('apps/mac-shell/Sources/main.swift');
  assert.match(mainSwift, /shouldEnableMacKeychainVaultHelper/);
  assert.match(mainSwift, /shouldLaunchNativeFusion/);
  assert.match(mainSwift, /"hi0Fusion"/);
});

test('fusion.* i18n keys exist symmetrically in en and zh-Hans core locales', () => {
  const en = JSON.parse(readRepoFile('apps/space-console/src/i18n/locales/en/core.json')) as Record<
    string,
    string
  >;
  const zh = JSON.parse(
    readRepoFile('apps/space-console/src/i18n/locales/zh-Hans/core.json'),
  ) as Record<string, string>;

  const enKeys = Object.keys(en)
    .filter((k) => k.startsWith('fusion.'))
    .sort();
  const zhKeys = Object.keys(zh)
    .filter((k) => k.startsWith('fusion.'))
    .sort();
  assert.deepEqual(enKeys, zhKeys);
  assert.ok(enKeys.length >= 40, `expected >= 40 fusion i18n keys, got ${enKeys.length}`);
  for (const k of enKeys) {
    assert.ok(en[k]?.trim().length > 0, `empty en translation for ${k}`);
    assert.ok(zh[k]?.trim().length > 0, `empty zh-Hans translation for ${k}`);
  }
});

test('main.tsx routes ?fusion=* into Native Fusion while preserving classic desktop default', () => {
  const mainTsx = readRepoFile('apps/space-console/src/main.tsx');
  assert.match(mainTsx, /resolveFusionRoute/);
  assert.match(mainTsx, /FusionOrbApp/);
  assert.match(mainTsx, /FusionBrowserApp/);
  assert.match(mainTsx, /FusionWaylandApp/);
  assert.match(mainTsx, /FusionPanelApp/);
  assert.match(mainTsx, /FusionSettingsApp/);
  assert.equal(resolveFusionRoute(''), null);
  assert.equal(resolveFusionRoute('?fusion=orb')?.mode, 'orb');
  assert.equal(resolveFusionRoute('?fusion=settings')?.mode, 'settings');
});
