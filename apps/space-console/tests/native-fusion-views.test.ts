import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFusionRoute } from '@hi0/protocol';
import {
  decodeBase64ToFile,
  hasActiveDecisionCapsule,
  resolveFusionOrbState,
} from '../src/fusion/fusion-orb-helpers';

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
  assert.match(orbSrc, /FusionOrbPreviewViewport/);
  assert.match(orbSrc, /ResizeObserver/);
  assert.match(orbSrc, /setOrbBounds/);
  assert.match(orbSrc, /showOrbContextMenu/);
  assert.match(orbSrc, /\/api\/space\/upload/);
  assert.doesNotMatch(orbSrc, /onMouseEnter/);

  const previewSrc = readRepoFile('apps/space-console/src/fusion/FusionOrbPreviewViewport.tsx');
  assert.match(previewSrc, /WlandStage/);
  assert.match(previewSrc, /HostBrowserViewport/);
  assert.match(previewSrc, /passivePreview=\{true\}/);
  assert.match(previewSrc, /passivePreview\b/);

  const computerSrc = readRepoFile('apps/space-console/src/fusion/FusionComputerApp.tsx');
  assert.ok(
    computerSrc.split(/\r?\n/).length <= 450,
    'FusionComputerApp.tsx must stay <= 450 lines',
  );
  assert.match(computerSrc, /WlandStage/);
  assert.match(computerSrc, /subscribedSurfaces=\{undefined\}/);
  assert.match(computerSrc, /passivePreview=\{false\}/);
  assert.match(computerSrc, /stageInsets=\{stageInsets\}/);
  assert.match(computerSrc, /data-hi0-theme=\{desktop\.colorScheme\}/);
  assert.match(computerSrc, /onWindowsChange=/);
  assert.match(computerSrc, /\/api\/control\/takeover/);
  assert.match(computerSrc, /\/api\/control\/handback/);
  assert.match(computerSrc, /\/api\/apps\/launch/);
  assert.match(computerSrc, /WallpaperLayer/);
  assert.match(computerSrc, /WallpaperCredit/);
  assert.match(computerSrc, /\/api\/wallpaper/);
  assert.match(computerSrc, /DesktopTopBar/);
  assert.match(computerSrc, /DesktopFloatingDock/);
  assert.match(computerSrc, /DesktopLauncherOverlay/);
  assert.match(computerSrc, /DesktopWidgetSandbox/);
  assert.match(computerSrc, /onDesktopAudioChange=\{handleDesktopAudioChange\}/);
  assert.match(computerSrc, /data-native-macos=/);
  assert.match(computerSrc, /\['chromium', 'foot', 'thunar'\]/);
  assert.doesNotMatch(
    computerSrc,
    /DesktopWorkspaceFilesWindow|DesktopWidgetLayer|RightCompanionDrawer|SpiritOrbDock|onMouseEnter|hi0-desk-wallpaper|\/api\/desktop\/wallpaper|24\.5°|3%/,
    'FusionComputerApp must never mount fake files window, fake weather strings, companion drawer, duplicate Spirit Orb, or bundled desktop wallpaper',
  );

  const topBarSrc = readRepoFile('apps/space-console/src/fusion/desktop/DesktopTopBar.tsx');
  assert.match(topBarSrc, /controlMode !== 'idle'/);
  assert.match(topBarSrc, /desktop-audio-mute-btn/);
  assert.match(topBarSrc, /VolumeX/);
  assert.match(topBarSrc, /!isMacNativeWindow/);
  assert.doesNotMatch(topBarSrc, /\b(Wifi|Cpu|FolderOpen)\b/, 'DesktopTopBar must contain zero dead stickers');

  const launcherSrc = readRepoFile('apps/space-console/src/fusion/desktop/DesktopLauncherOverlay.tsx');
  assert.match(launcherSrc, /<ChromeInput\b/);
  assert.match(launcherSrc, /isComposing/);
  assert.match(launcherSrc, /width=\{20\}/);
  assert.match(launcherSrc, /id:\s*'thunar'/);
  assert.doesNotMatch(launcherSrc, /\b(Input|ArrowRight)\b/, 'DesktopLauncherOverlay must use frameless ChromeInput without inner arc-ui focus ring or fake row arrows');

  assert.doesNotMatch(
    orbSrc,
    /FusionTaskRingHalo/,
    'FusionOrbApp must not render the 2D dual-orange FusionTaskRingHalo ring',
  );
  assert.match(
    orbSrc,
    /control\.controlState === 'HUMAN_TAKEOVER'/,
    'FusionOrbApp must suppress duplicate takeover capsule when already in HUMAN_TAKEOVER',
  );

  assert.match(
    computerSrc,
    /hi0-mcp-console-ready/,
    'FusionComputerApp must complete MCP embedded side-pane handshake for /embed-desktop',
  );
  assert.match(computerSrc, /hi0-mcp-host-context/);

  const panelSrc = readRepoFile('apps/space-console/src/fusion/FusionPanelApp.tsx');
  assert.match(panelSrc, /Hi0ImPanel/);
  assert.match(panelSrc, /buildAuthenticatedArtifactThumbUrl/);
  assert.match(panelSrc, /openSettingsWindow/);
  assert.doesNotMatch(panelSrc, /SettingsModal/, 'Settings must open in its own dedicated native window, never nested in Home');

  const settingsSrc = readRepoFile('apps/space-console/src/fusion/FusionSettingsApp.tsx');
  assert.ok(
    settingsSrc.split(/\r?\n/).length <= 380,
    'FusionSettingsApp.tsx must stay <= 380 lines',
  );
  assert.match(settingsSrc, /loadI18nNamespace\('settings'\)/);
  assert.match(settingsSrc, /VoiceAndOrbSettingsSection/);
  assert.match(settingsSrc, /AgentModelsSettingsSection/);
  assert.match(settingsSrc, /ConnectorsSettingsSection/);
  assert.match(settingsSrc, /ExternalMcpSettingsSection/);
  assert.match(settingsSrc, /NetworkSettingsSection/);
  assert.match(settingsSrc, /DataBackupSettingsSection/);
  assert.match(settingsSrc, /DiagnosticsSettingsSection/);
  assert.match(settingsSrc, /FusionPersonalSettingsPanel/);
  assert.match(settingsSrc, /setWakeWordEnabled/);
  assert.match(settingsSrc, /detail\?\.command === 'set-wake-word'/);
  assert.match(settingsSrc, /closeOrHideWindow\('settings'\)/);
  assert.match(settingsSrc, /<details\b/);
  assert.doesNotMatch(settingsSrc, /SettingsModal|fusion\.settings\.tabGeneral|fusion\.settings\.tabPersonal/);
  for (const navId of ['general', 'voice', 'models', 'memory', 'vault', 'budget', 'notifications', 'connections', 'advanced']) {
    assert.match(settingsSrc, new RegExp(`id:\\s*'${navId}'`), `unified Settings sidebar must include '${navId}'`);
  }

  const personalSettingsSrc = readRepoFile(
    'apps/space-console/src/fusion/FusionPersonalSettingsPanel.tsx',
  );
  assert.ok(
    personalSettingsSrc.split(/\r?\n/).length <= 550,
    'FusionPersonalSettingsPanel.tsx must stay <= 550 lines',
  );
  assert.match(personalSettingsSrc, /section\?:\s*'memory'\s*\|\s*'vault'\s*\|\s*'budget'\s*\|\s*'notifications'\s*\|\s*'all'/);
  assert.match(personalSettingsSrc, /\/api\/personal\/overview/);
  assert.match(personalSettingsSrc, /\/api\/personal\/memory\/settings/);
  assert.match(personalSettingsSrc, /\/api\/personal\/memory\/pending\//);
  assert.match(personalSettingsSrc, /\/api\/personal\/memory\/rollback/);
  assert.match(personalSettingsSrc, /\/api\/personal\/vault\/import-csv/);
  assert.match(personalSettingsSrc, /\/api\/personal\/vault\/offers\//);
  assert.match(personalSettingsSrc, /\/api\/personal\/budget/);
  assert.match(personalSettingsSrc, /\/api\/personal\/watchers\/dnd/);
  assert.match(personalSettingsSrc, /\/api\/personal\/watchers\/flush-morning/);
  assert.match(personalSettingsSrc, /parseHourOrFallback\(dndStartHour,\s*22\)/);
  assert.match(personalSettingsSrc, /parseHourOrFallback\(dndEndHour,\s*8\)/);
  assert.match(personalSettingsSrc, /HOUR_OPTIONS/);
  assert.match(personalSettingsSrc, /role="progressbar"/);
  assert.match(personalSettingsSrc, /<details\b/);
  assert.doesNotMatch(personalSettingsSrc, /\bpassword\b/i, 'Personal settings panel must never render plaintext password fields');

  const viewerSrc = readRepoFile('apps/space-console/src/artifacts/StandaloneArtifactViewer.tsx');
  assert.match(viewerSrc, /nativeWindow/);
  assert.match(viewerSrc, /updateWindowState/);

  const controlHookSrc = readRepoFile('apps/space-console/src/fusion/useFusionControlEvents.ts');
  assert.match(controlHookSrc, /onOpenSettingsRequestedRef/);
  assert.match(controlHookSrc, /\}, \[clientId\]\);/);
});

test('Modern C-End Home Window removes legacy workshop sidebar and renders floating header, always-on hero capsule, and semantic search', () => {
  const panelSrc = readRepoFile('apps/space-console/src/fusion/FusionPanelApp.tsx');
  assert.ok(panelSrc.split(/\r?\n/).length <= 800, 'FusionPanelApp.tsx must stay <= 800 lines');
  assert.doesNotMatch(panelSrc, /hi0-fusion-sidebar|workshopBrowser|workshopTerminal|workshopClassic|runtimeReady/);
  assert.match(panelSrc, /fusion-panel-topbar/);
  assert.match(panelSrc, /fusion-panel-tab-works/);
  assert.match(panelSrc, /fusion-panel-tab-chat/);
  assert.match(panelSrc, /fusion-panel-open-settings/);
  assert.match(panelSrc, /fusion-hero-capsule/);
  assert.match(panelSrc, /isComposing/);
  assert.match(panelSrc, /⌃⌥Space/);
  assert.match(panelSrc, /fusion\.panel\.trustPromise/);
  assert.match(panelSrc, /<search\b/);
  assert.match(panelSrc, /hi0-fusion-chat-column/);

  const css = readRepoFile('apps/space-console/src/fusion/fusion-shell.css');
  assert.match(css, /\.hi0-fusion-topbar\s*\{[\s\S]*padding-inline-start:\s*80px;/);
  assert.match(css, /\.hi0-fusion-chat-column\s*\{[\s\S]*max-width:\s*860px;/);
  assert.match(css, /\.hi0-fusion-settings__sidebar\s*\{[\s\S]*width:\s*204px;/);
  assert.match(css, /\.hi0-fusion-settings__pane\s*\{[\s\S]*max-width:\s*640px;/);
  assert.match(css, /@starting-style/);

  const desktopCss = readRepoFile('apps/space-console/src/fusion/desktop/desktop-shell.css');
  assert.match(desktopCss, /\.hi0-desk-topbar\s*\{[\s\S]*height:\s*28px;/);
  assert.match(desktopCss, /\.hi0-fusion-computer\[data-native-macos='true'\]\s+\.hi0-desk-topbar\s*\{\s*left:\s*78px;/);
  assert.match(desktopCss, /\.hi0-fusion-computer\s+\.hi0-browser-win:not\(\[data-canvas-fullscreen='true'\]\)/);
  assert.match(desktopCss, /\.hi0-desk-launcher\s*\{[\s\S]*left:\s*10px;/);
  assert.match(desktopCss, /\.hi0-desk-dock__icon-img\s*\{[\s\S]*width:\s*34px;/);
  assert.match(desktopCss, /var\(--hi0-os-surface-blur\)/);
  assert.doesNotMatch(desktopCss, /\.hi0-desk-files-/);
  assert.doesNotMatch(desktopCss, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(desktopCss, /backdrop-filter:\s*blur\(/i);
});

test('Native Fusion CSS enforces transparent orb canvas, calm MD3 tokens, and zero rainbow gradients', () => {
  const css = readRepoFile('apps/space-console/src/fusion/fusion-shell.css');
  assert.match(css, /html\[data-hi0-fusion='orb'\][\s\S]*background:\s*transparent\s*!important/);
  assert.match(css, /var\(--hi0-os-surface-blur\)/);
  assert.match(css, /\.hi0-fusion-orb-btn\[data-long-pressing='true'\]/);
  assert.doesNotMatch(css, /conic-gradient/i);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(css, /backdrop-filter:\s*blur\(/i);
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
  assert.match(orbSwift, /FusionSystemDragDetector/);
  assert.match(orbSwift, /hi0-fusion-system-drag/);
  assert.match(orbSwift, /setAutoHiddenForComputerWindow/);

  const winSwift = readRepoFile('apps/mac-shell/Sources/NativeFusion/FusionWindowManager.swift');
  assert.match(winSwift, /RegisterEventHotKey/);
  assert.match(winSwift, /formatFusionWindowTitle/);
  assert.match(winSwift, /FusionPanelGracePolicy/);
  assert.match(winSwift, /entry\.kind\.parksOnClose/);
  assert.match(winSwift, /kind\.defaultSize/);
  assert.match(winSwift, /if kind == \.settings \|\| kind == \.computer/);
  assert.match(winSwift, /NSAppearance\(named:\s*\.darkAqua\)/);
  assert.match(winSwift, /var isComputerWindowKey:\s*Bool/);
  assert.doesNotMatch(winSwift, /AXIsProcessTrusted|CGPreflightScreenCaptureAccess/);
  assert.doesNotMatch(
    winSwift,
    /if kind == \.settings\s*\{[^}]*openSettingsWindow\(\)/,
    'openWindow(kind: .settings) must not recurse into openSettingsWindow()',
  );

  const coordSwift = readRepoFile('apps/mac-shell/Sources/NativeFusion/FusionBridgeCoordinator.swift');
  assert.match(coordSwift, /shouldUseRegularActivationPolicyForFusion/);
  assert.match(coordSwift, /shouldAutoHideOrbForActiveComputerWindow/);
  assert.match(coordSwift, /syncActivationPolicy/);
  assert.match(coordSwift, /syncOrbAutoHideForComputerWindow/);

  const keychainSwift = readRepoFile('apps/mac-shell/Sources/NativeFusion/MacKeychainVault.swift');
  assert.match(keychainSwift, /kSecUseDataProtectionKeychain/);
  assert.match(keychainSwift, /interactionNotAllowed = true/);
  assert.match(keychainSwift, /currentBinaryAppleTeamIdentifier/);

  const mainSwift = readRepoFile('apps/mac-shell/Sources/main.swift');
  assert.match(mainSwift, /shouldEnableMacKeychainVaultHelper/);
  assert.match(mainSwift, /shouldLaunchNativeFusion/);
  assert.match(mainSwift, /"hi0Fusion"/);
  assert.match(mainSwift, /let sourceWindow = message\.webView\?\.window/);
  assert.match(mainSwift, /let targetWindow = sourceWindow \?\? self\.window/);
});

test('fusion.* i18n keys exist symmetrically in en and zh-Hans locales with zero engineer jargon', () => {
  const en = {
    ...(JSON.parse(readRepoFile('apps/space-console/src/i18n/locales/en/core.json')) as Record<string, string>),
    ...(JSON.parse(readRepoFile('apps/space-console/src/i18n/locales/en/settings.json')) as Record<string, string>),
  };
  const zh = {
    ...(JSON.parse(readRepoFile('apps/space-console/src/i18n/locales/zh-Hans/core.json')) as Record<string, string>),
    ...(JSON.parse(readRepoFile('apps/space-console/src/i18n/locales/zh-Hans/settings.json')) as Record<string, string>),
  };

  const enKeys = Object.keys(en)
    .filter((k) => k.startsWith('fusion.'))
    .sort();
  const zhKeys = Object.keys(zh)
    .filter((k) => k.startsWith('fusion.'))
    .sort();
  assert.deepEqual(enKeys, zhKeys);
  assert.ok(enKeys.length >= 90, `expected >= 90 fusion i18n keys, got ${enKeys.length}`);

  const bannedZhJargon = [
    '隔离车间',
    '隔离浏览器',
    '隔离应用',
    '容器',
    '沙箱',
    'Wayland',
    'VM',
    '实时活跃窗',
    '经典桌面',
    '五区',
    '域绑定',
    '来源校验',
    '预算护栏',
    '待机隐藏',
    '轻量文字指令',
    'Linux 终端',
  ];
  const bannedEnJargon = [
    /isolated workshop/i,
    /isolated browser/i,
    /isolated app/i,
    /\bcontainer\b/i,
    /\bsandbox\b/i,
    /\bwayland\b/i,
    /\bvm\b/i,
    /live workshop/i,
    /five-area/i,
    /origin-bound/i,
    /provenance-gated/i,
    /spend guardrails/i,
    /zero-token/i,
  ];

  assert.equal(en['fusion.computer.title'], "Zero's Computer");
  assert.equal(zh['fusion.computer.title'], 'Zero 的电脑');

  for (const k of enKeys) {
    const enVal = en[k] ?? '';
    const zhVal = zh[k] ?? '';
    assert.ok(enVal.trim().length > 0, `empty en translation for ${k}`);
    assert.ok(zhVal.trim().length > 0, `empty zh-Hans translation for ${k}`);
    for (const term of bannedZhJargon) {
      assert.ok(!zhVal.includes(term), `zh-Hans ${k} contains banned engineer jargon "${term}": ${zhVal}`);
    }
    for (const re of bannedEnJargon) {
      assert.doesNotMatch(enVal, re, `en ${k} contains banned engineer jargon ${re}: ${enVal}`);
    }
  }
});

test('main.tsx routes exclusively into canonical Native Fusion views and StandaloneArtifactViewer', () => {
  const mainTsx = readRepoFile('apps/space-console/src/main.tsx');
  assert.match(mainTsx, /resolveFusionRoute/);
  assert.match(mainTsx, /StandaloneArtifactViewer/);
  assert.match(mainTsx, /FusionOrbApp/);
  assert.match(mainTsx, /FusionComputerApp/);
  assert.match(mainTsx, /FusionPanelApp/);
  assert.match(mainTsx, /FusionSettingsApp/);
  assert.doesNotMatch(
    mainTsx,
    /\b(Hi0CraftLab|FusionBrowserApp|FusionWaylandApp)\b|from '\.\/App'/,
  );
  assert.equal(resolveFusionRoute(''), null);
  assert.equal(resolveFusionRoute('?fusion=orb')?.mode, 'orb');
  assert.equal(resolveFusionRoute('?fusion=computer')?.mode, 'computer');
  assert.equal(resolveFusionRoute('?fusion=browser')?.mode, 'computer');
  assert.equal(resolveFusionRoute('?fusion=wayland&surface=foot')?.mode, 'computer');
  assert.equal(resolveFusionRoute('?fusion=settings')?.mode, 'settings');
});

test('Native Fusion Layer 1 polish: long-press composer, whisper-quiet island, subtitle cadence, prewarm, drag-drop, and modular subcomponents', () => {
  const orbSrc = readRepoFile('apps/space-console/src/fusion/FusionOrbApp.tsx');
  const lifecycleSrc = readRepoFile('apps/space-console/src/fusion/useFusionOrbLifecycle.ts');
  const interactionsSrc = readRepoFile('apps/space-console/src/fusion/useFusionOrbInteractions.ts');
  const islandSrc = readRepoFile('apps/space-console/src/fusion/FusionDynamicIsland.tsx');
  const orbLines = orbSrc.split(/\r?\n/).length;
  assert.ok(orbLines <= 720, `FusionOrbApp.tsx must stay <= 720 lines, got ${orbLines}`);

  // Prewarm, voice sync, composer focus/blur, stationary long-press (>= 320ms, < 14px), and corner drag gesture
  assert.match(orbSrc, /VOICE_PREWARM_IDLE_MS\s*=\s*1_200/);
  assert.match(orbSrc, /import\('\.\.\/managed-agent\/LiveVoiceRuntimeBridge'\)/);
  assert.match(orbSrc, /setVoiceActive\?\.\(liveVoice\.active\)/);
  assert.match(orbSrc, /focusOrbComposer\?\.\(\)/);
  assert.match(orbSrc, /blurOrbComposer\?\.\(\)/);
  assert.match(orbSrc, /data-long-pressing=\{interactions\.longPressing/);
  assert.match(orbSrc, /browserHasActiveTab=\{lifecycle\.browserHasActiveTab\}/);
  assert.match(interactionsSrc, /ORB_CORNER_DRAG_THRESHOLD_PX\s*=\s*14/);
  assert.match(interactionsSrc, /ORB_LONG_PRESS_MS\s*=\s*320/);
  assert.match(interactionsSrc, /ORB_LONG_PRESS_VISUAL_DELAY_MS\s*=\s*110/);
  assert.match(interactionsSrc, /window\.addEventListener\('blur', cleanup\)/);
  assert.match(interactionsSrc, /setLongPressing/);
  assert.match(interactionsSrc, /onOpenComposerRef\.current\(\)/);
  assert.match(interactionsSrc, /startOrbCornerDrag/);
  assert.match(interactionsSrc, /suppressNextOrbClickRef/);

  // Whisper-quiet Dynamic Island: zero 3-icon clutter, contextual Keyboard/Eye only, IME-safe composer
  assert.doesNotMatch(islandSrc, /LayoutGrid/, 'Dynamic Island must remove cluttered 3-icon toolbar');
  assert.match(islandSrc, /liveVoiceActive \?/);
  assert.match(islandSrc, /browserHasActiveTab \?/);
  assert.match(islandSrc, /isComposing/);
  assert.doesNotMatch(islandSrc, /onMouseEnter/);

  // Done settle beat (2.4s) uses its own dedicated [doneBeatTitle] auto-clear timer + memoized clearDoneBeat
  assert.match(lifecycleSrc, /DONE_BEAT_MS\s*=\s*2_400/);
  assert.match(lifecycleSrc, /ARTIFACT_AUTO_DISMISS_MS\s*=\s*20_000/);
  assert.match(lifecycleSrc, /VAULT_OFFER_RETURN_DELAY_MS\s*=\s*5_000/);
  assert.match(lifecycleSrc, /const clearDoneBeat = useCallback\(\(\) => setDoneBeatTitle\(null\), \[\]\);/);
  assert.match(lifecycleSrc, /window\.setTimeout\(\(\) => setDoneBeatTitle\(null\), DONE_BEAT_MS\);[\s\S]*?\}, \[doneBeatTitle\]\);/);
  assert.match(orbSrc, /const \{ clearDoneBeat \} = lifecycle;/);
  assert.doesNotMatch(orbSrc, /\}, \[lifecycle\]\);/);

  // Bulletproof drag-and-drop: system-drag auto-expand + dragDepthRef + native drag/drop + rock-steady hover bounds
  assert.match(interactionsSrc, /dragDepthRef/);
  assert.match(interactionsSrc, /hi0-fusion-system-drag/);
  assert.match(interactionsSrc, /hi0-fusion-native-drag/);
  assert.match(interactionsSrc, /hi0-fusion-native-drop/);
  assert.match(orbSrc, /fusion\.orb\.dropFilesPrompt/);
  assert.match(orbSrc, /fusion\.orb\.dropUrlPrompt/);
  assert.match(orbSrc, /fusion\.orb\.dropTextPrompt/);
  const showIslandMatch = orbSrc.match(/const showIsland\s*=[\s\S]*?;/);
  assert.ok(showIslandMatch, 'showIsland declaration must exist');
  assert.match(
    showIslandMatch[0],
    /\bcomposerOpen\b/,
    'showIsland must expand when inline composer opens',
  );
  assert.match(
    showIslandMatch[0],
    /\bdropTargetActive\b/,
    'showIsland must auto-expand the drop target pill when a system drag begins',
  );
  assert.match(
    showIslandMatch[0],
    /\bhasDecisionCapsule\b/,
    'showIsland must expand for active decision/artifact/done capsules',
  );
  assert.match(
    showIslandMatch[0],
    /Boolean\(alertTone\)/,
    'showIsland must expand for warning/danger alerts',
  );
  assert.doesNotMatch(
    showIslandMatch[0],
    /liveVoice\.active|activeTaskCount|agentActivity/,
    'Bare corner orb must NOT persistently expand Dynamic Island during normal live voice or quiet background tasks',
  );

  // Two-stage click-through: 1st orb click during background task toggles mini preview;
  // 2nd click on preview card collapses it and launches 16:10 Zero\'s Computer (1280x800).
  assert.match(
    orbSrc,
    /if \(\(activeTaskCount > 0 \|\| Boolean\(control\.agentActivity\)\) && !liveVoice\.active\)\s*\{\s*toggleViewport\(\);\s*return;\s*\}/,
    'Single click on bare orb while background task runs (outside voice) must toggle mini live preview',
  );
  assert.match(
    orbSrc,
    /openFusionNativeWindow\(\{[\s\S]*?kind:\s*'computer'[\s\S]*?windowId:\s*'computer'[\s\S]*?urlPath:\s*'\/\?fusion=computer'[\s\S]*?width:\s*1280[\s\S]*?height:\s*800/,
    'Expanding mini live preview must open 1280x800 16:10 Zero\'s Computer native window',
  );
  assert.match(
    orbSrc,
    /if \(interactions\.dropActiveRef\.current\) return;/,
    'setOrbBounds must freeze once cursor hovers over the expanded drop panel',
  );

  // LiveVoiceRuntimeBridge exposes gated caption text fields without regressing SpiritOrbDock perf
  const bridgeSrc = readRepoFile('apps/space-console/src/managed-agent/LiveVoiceRuntimeBridge.tsx');
  assert.match(bridgeSrc, /assistantCaptionText\?:\s*string\s*\|\s*null/);
  assert.match(bridgeSrc, /userCaptionText\?:\s*string\s*\|\s*null/);
  assert.match(bridgeSrc, /forwardCaptionTexts\s*&&\s*liveVoice\.active/);

  // Streaming subtitle cadence + audio resume chip (effect must not depend on `displayed` state object)
  const subtitleSrc = readRepoFile('apps/space-console/src/fusion/FusionLiveSubtitle.tsx');
  assert.match(subtitleSrc, /SUBTITLE_HOLD_MS\s*=\s*2_000/);
  assert.match(subtitleSrc, /displayedRef/);
  assert.match(subtitleSrc, /prev\.text === incomingText && prev\.role === incomingRole/);
  assert.match(subtitleSrc, /\}, \[incomingRole, incomingText\]\);/);
  assert.match(subtitleSrc, /playbackBlocked/);
  assert.match(subtitleSrc, /onResumeAudio/);
  assert.match(subtitleSrc, /fusion\.orb\.resumeAudio/);
  assert.doesNotMatch(subtitleSrc, /onMouseEnter/);

  // Decision capsule slots aligned directly to @hi0/protocol DTOs + live Personal Agent Hub routes
  const capsuleSrc = readRepoFile('apps/space-console/src/fusion/FusionDecisionCapsule.tsx');
  assert.match(capsuleSrc, /WaitingOnYouDecisionCardDto/);
  assert.match(capsuleSrc, /TakeoverCredentialSaveOfferDto/);
  assert.match(capsuleSrc, /SpendBudgetStatusDto/);
  assert.match(capsuleSrc, /interface FusionBudgetCheckpoint/);
  assert.doesNotMatch(
    capsuleSrc,
    /\b(password|totpSecret|cvv)\b/i,
    'FusionDecisionCapsule must never reference plaintext vault secrets',
  );
  assert.match(capsuleSrc, /fusion\.decision\.vaultSaveTitle/);
  assert.match(capsuleSrc, /fusion\.decision\.vaultDismissAction/);
  assert.match(capsuleSrc, /fusion\.decision\.budgetTitle/);
  assert.match(capsuleSrc, /fusion\.orb\.dismissArtifact/);
  assert.match(capsuleSrc, /fusion\.orb\.taskDone/);

  // Live button actions in FusionOrbApp call real /api/personal/* Hub routes via hubMutate
  assert.match(orbSrc, /\/api\/personal\/decisions\//);
  assert.match(orbSrc, /\/api\/personal\/vault\/offers\//);
  assert.match(orbSrc, /\/api\/personal\/budget/);

  // Extracted Live Viewport card with direct click-to-expand + hover affordance -> Zero's Computer
  const viewportSrc = readRepoFile('apps/space-console/src/fusion/FusionLiveViewportCard.tsx');
  assert.match(viewportSrc, /useAnimatedPresence/);
  assert.match(viewportSrc, /data-orientation/);
  assert.match(viewportSrc, /fusion-live-viewport-expand-canvas/);
  assert.match(viewportSrc, /fusion\.orb\.expandComputer/);
  assert.match(viewportSrc, /onExpandComputer/);
  assert.doesNotMatch(viewportSrc, /onMouseEnter/);

  // Multi-Task concurrency popover
  const tasksSrc = readRepoFile('apps/space-console/src/fusion/FusionMultiTaskPopover.tsx');
  assert.match(tasksSrc, /fusion-multi-task-popover/);
  assert.match(tasksSrc, /fusion\.tasks\.viewInChat/);
  assert.match(tasksSrc, /fusion\.tasks\.cancelTask/);
  assert.doesNotMatch(tasksSrc, /onMouseEnter/);

  // Control event hook supports canonical Personal Agent WS events & protocol DTOs
  const controlSrc = readRepoFile('apps/space-console/src/fusion/useFusionControlEvents.ts');
  assert.match(controlSrc, /WaitingOnYouDecisionCardDto/);
  assert.match(controlSrc, /TakeoverCredentialSaveOfferDto/);
  assert.match(controlSrc, /SpendBudgetStatusDto/);
  assert.match(controlSrc, /personal\.decision_card/);
  assert.match(controlSrc, /personal\.vault_save_offer/);
  assert.match(controlSrc, /personal\.budget_checkpoint/);
  assert.match(controlSrc, /waiting_on_you\.decision/);
  assert.match(controlSrc, /vault\.credential_save_offer/);
  assert.match(controlSrc, /budget\.checkpoint_paused/);

  // CSS motion hygiene
  const css = readRepoFile('apps/space-console/src/fusion/fusion-shell.css');
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /@keyframes\s+hi0-fusion-island-in/);
  assert.match(css, /@keyframes\s+hi0-fusion-surface-in/);
  assert.match(css, /@keyframes\s+hi0-fusion-long-press-pulse/);
  assert.doesNotMatch(css, /backdrop-filter:\s*blur\(/i);
});

test('Native Fusion runtime helpers: base64 file decode, decision capsule visibility, and orb state', () => {
  const encoded = Buffer.from('hello hi0 fusion', 'utf8').toString('base64');
  const file = decodeBase64ToFile('note.txt', encoded, 'text/plain');
  assert.ok(file, 'expected valid File decoded from base64');
  assert.equal(file.name, 'note.txt');
  assert.equal(file.type, 'text/plain');
  assert.equal(file.size, 16);

  const dataUrlFile = decodeBase64ToFile('doc.txt', `data:text/plain;base64,${encoded}`);
  assert.ok(dataUrlFile);
  assert.equal(dataUrlFile.size, 16);

  assert.equal(
    hasActiveDecisionCapsule({
      budgetCheckpoint: null,
      pendingDecisionCard: null,
      needsHuman: false,
      takeoverReason: null,
      vaultSaveOffer: null,
      dropError: null,
      latestArtifact: null,
      doneBeatTitle: null,
    }),
    false,
  );
  assert.equal(
    hasActiveDecisionCapsule({
      budgetCheckpoint: { checkpointId: 'cp-1', spentUsd: 5, thresholdUsd: 5 },
      pendingDecisionCard: null,
      needsHuman: false,
      takeoverReason: null,
      vaultSaveOffer: null,
      dropError: null,
      latestArtifact: null,
      doneBeatTitle: null,
    }),
    true,
  );
  assert.equal(
    hasActiveDecisionCapsule({
      budgetCheckpoint: null,
      pendingDecisionCard: null,
      needsHuman: false,
      takeoverReason: null,
      vaultSaveOffer: {
        offerId: 'vo-1',
        origin: 'https://example.com',
        usernameHint: 'al***@example.com',
        createdAt: Date.now(),
        expiresAt: Date.now() + 600_000,
      },
      dropError: null,
      latestArtifact: null,
      doneBeatTitle: null,
    }),
    true,
  );

  assert.equal(
    resolveFusionOrbState({
      configured: true,
      isRunning: false,
      hasError: false,
      needsYou: true,
      isComposing: false,
      isSpeaking: false,
      liveVoiceActive: false,
    }),
    'needs_you',
  );
});

test('fusion.* i18n interpolation placeholders stay symmetrical across en and zh-Hans', () => {
  const en = {
    ...(JSON.parse(readRepoFile('apps/space-console/src/i18n/locales/en/core.json')) as Record<string, string>),
    ...(JSON.parse(readRepoFile('apps/space-console/src/i18n/locales/en/settings.json')) as Record<string, string>),
  };
  const zh = {
    ...(JSON.parse(readRepoFile('apps/space-console/src/i18n/locales/zh-Hans/core.json')) as Record<string, string>),
    ...(JSON.parse(readRepoFile('apps/space-console/src/i18n/locales/zh-Hans/settings.json')) as Record<string, string>),
  };

  const extractPlaceholders = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
  const fusionKeys = Object.keys(en).filter((k) => k.startsWith('fusion.')).sort();
  assert.ok(fusionKeys.length >= 90, `expected >= 90 fusion i18n keys, got ${fusionKeys.length}`);
  for (const key of fusionKeys) {
    assert.deepEqual(
      extractPlaceholders(en[key] ?? ''),
      extractPlaceholders(zh[key] ?? ''),
      `mismatched interpolation placeholders for ${key}`,
    );
  }
});

test('Scoped SurfaceErrorBoundary and unconfigured FusionSettingsApp models auto-focus invariants hold', () => {
  const iuiSrc = readRepoFile('apps/space-console/src/managed-agent/IntelligentUiRenderer.tsx');
  assert.match(iuiSrc, /import \{ SurfaceErrorBoundary \} from '\.\.\/components\/SurfaceErrorBoundary'/);
  assert.match(iuiSrc, /<SurfaceErrorBoundary[\s\S]*?resetKey=\{resetKey\}[\s\S]*?fallback=\{props\.fallback\}/);

  const cardSrc = readRepoFile('apps/space-console/src/components/SpatialDeliverableCard.tsx');
  assert.match(cardSrc, /<IntelligentUiRenderer[\s\S]*?titleOverride=\{resolvedTitle\}/);

  const settingsSrc = readRepoFile('apps/space-console/src/fusion/FusionSettingsApp.tsx');
  assert.match(settingsSrc, /hubStatus\.needsOnboardingReset && !hasExplicitSectionParam\(\)/);
  assert.match(settingsSrc, /setSection\('models'\)/);
});
