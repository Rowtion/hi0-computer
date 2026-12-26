import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  __i18nTestHooks,
  applyHostSuggestedLocale,
  formatDuration,
  formatNumber,
  getLocale,
  handleLocaleStorageEvent,
  isI18nNamespaceLoaded,
  loadI18nNamespace,
  normalizeLocale,
  preloadLocale,
  setLocale,
  shouldApplyHostSuggestedLocale,
  t,
  tSettings,
  tp,
  type LocaleId,
} from '../src/i18n';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = join(__dirname, '../src/i18n/locales');
const NAMESPACES = ['core', 'desktop', 'settings', 'apps'] as const;
const FLAG_EMOJI_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/u;
const HAN_CHAR_RE = /[\u4e00-\u9fff]/;
const NON_HAN_LOCALES = new Set<LocaleId>(['en']);
const PLURAL_SUFFIX_RE = /_(zero|one|two|few|many|other)$/;

// Explicit allowlist of keys whose zh-Hans value is intentionally identical to en
// (brand names, model identifiers, numeric/format placeholders, or protocol tokens).
const IDENTICAL_ZH_EN_ALLOWLIST = new Set<string>([
  // core: step counters, brand badges, and intentionally English choice subtitles
  'onboarding.os.stepBadge1',
  'onboarding.os.stepBadge2of2',
  'onboarding.os.stepBadge2of3',
  'onboarding.os.stepBadge3of3',
  'onboarding.os.choiceAgentEn',
  'onboarding.os.choiceKeyEn',
  'onboarding.os.geminiGuideBadge',
  // desktop: pure variable templates, brand/app/model names
  'activity.tool.pointerCoords',
  'activity.tool.pointerAction',
  'managed.voice.agentBadge',
  'managed.voice.modelDuplex1',
  'managed.voice.modelLive1',
  'managed.sidebar.duplicateCount',
  'catalog.app.browser',
  'humanCopy.connector.github',
  'humanCopy.connector.slack',
  'humanCopy.connector.telegram',
  // settings: provider brands, protocol placeholders, and unit templates
  'settings.network.domainPlaceholder',
  'settings.diagnostics.envSummaryValue',
  'settings.diagnostics.platform.macosIntel',
  'settings.diagnostics.platform.macos',
  'settings.diagnostics.platform.windowsArm',
  'settings.diagnostics.platform.windows',
  'settings.diagnostics.platform.linuxArm',
  'settings.diagnostics.platform.linux',
  'settings.diagnostics.runtime.wsl2',
  'settings.diagnostics.runtime.docker',
  'settings.diagnostics.runtime.podman',
  'settings.diagnostics.check.nodeVersion.title',
  'settings.agent.provider.anthropic',
  'settings.agent.provider.openai',
  'settings.agent.provider.gemini',
  'settings.agent.provider.gateway',
  'settings.agent.provider.openrouter',
  'settings.agent.provider.deepseek',
  'settings.agent.provider.zai',
  'settings.agent.provider.moonshot',
  'settings.agent.provider.qwen',
  'settings.agent.provider.ollama',
  'settings.agent.provider.lmstudio',
  'settings.agent.latencyPill',
  'settings.agent.baseUrlPlaceholder',
  'settings.connectors.github.sectionTitle',
  'settings.connectors.github.appNamePlaceholder',
  'settings.connectors.github.appIdLabel',
  'settings.connectors.github.appSlugLabel',
  'settings.connectors.github.pemPlaceholder',
  'settings.connectors.github.allowlistPlaceholder',
  'settings.connectors.slack.sectionTitle',
  'settings.connectors.slack.xappPlaceholder',
  'settings.connectors.slack.xoxbPlaceholder',
  'settings.connectors.slack.channelsPlaceholder',
  'settings.connectors.telegram.sectionTitle',
  'settings.connectors.telegram.tokenPlaceholder',
  'settings.connectors.telegram.allowlistPlaceholder',
  'settings.sidebar.accountTitle',
  'settings.sidebar.mcpSub',
  'settings.agent.voiceReadyName',
  // apps: brand role name
  'activity.managed.roleAssistant',
]);

function readNamespace(locale: LocaleId, ns: (typeof NAMESPACES)[number]): Record<string, string> {
  const filePath = join(LOCALES_DIR, locale, `${ns}.json`);
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>;
}

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
}

test('SUPPORTED_LOCALES defines the 2 canonical BCP 47 locales (zh-Hans, en) with pure autonyms and zero flags', () => {
  assert.equal(SUPPORTED_LOCALES.length, 2);
  assert.deepEqual(
    SUPPORTED_LOCALES.map((l) => l.id),
    ['zh-Hans', 'en'],
  );
  const seenAutonyms = new Set<string>();
  for (const loc of SUPPORTED_LOCALES) {
    assert.ok(loc.autonym.trim().length > 0, `empty autonym for ${loc.id}`);
    assert.ok(!FLAG_EMOJI_RE.test(loc.autonym), `flag emoji forbidden in autonym for ${loc.id}`);
    assert.ok(!seenAutonyms.has(loc.autonym), `duplicate autonym: ${loc.autonym}`);
    seenAutonyms.add(loc.autonym);
  }
});

test('normalizeLocale maps Chinese variants to zh-Hans, English variants to en, and unsupported locales to null', () => {
  assert.equal(normalizeLocale('zh-Hans'), 'zh-Hans');
  assert.equal(normalizeLocale('zh-CN'), 'zh-Hans');
  assert.equal(normalizeLocale('zh_SG'), 'zh-Hans');
  assert.equal(normalizeLocale('zh-TW'), 'zh-Hans');
  assert.equal(normalizeLocale('zh-HK'), 'zh-Hans');
  assert.equal(normalizeLocale('zh-Hant'), 'zh-Hans');
  assert.equal(normalizeLocale('en'), 'en');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('en-GB'), 'en');
  assert.equal(normalizeLocale('ja-JP'), null);
  assert.equal(normalizeLocale('fr-FR'), null);
  assert.equal(normalizeLocale('xx-YY'), null);
  assert.equal(normalizeLocale(null), null);
});

test('both locales have 100% key parity, placeholder parity, and neutrality compliance across all 4 namespaces (chat.json removed)', () => {
  for (const { id: locale } of SUPPORTED_LOCALES) {
    assert.equal(existsSync(join(LOCALES_DIR, locale, 'chat.json')), false, `${locale}/chat.json must stay deleted`);
  }
  for (const ns of NAMESPACES) {
    const master = readNamespace('zh-Hans', ns);
    const masterKeys = Object.keys(master);
    assert.ok(masterKeys.length > 0, `zh-Hans/${ns}.json should not be empty`);

    for (const { id: locale } of SUPPORTED_LOCALES) {
      const dict = readNamespace(locale, ns);
      const dictKeys = Object.keys(dict);

      const missing = masterKeys.filter((k) => !(k in dict));
      assert.deepEqual(missing, [], `${locale}/${ns}.json is missing keys`);

      const extra = dictKeys.filter((k) => {
        if (k in master) return false;
        const base = k.replace(PLURAL_SUFFIX_RE, '');
        return !(base in master || `${base}_other` in master);
      });
      assert.deepEqual(extra, [], `${locale}/${ns}.json has unexpected extra keys`);

      for (const [key, val] of Object.entries(dict)) {
        assert.equal(typeof val, 'string', `${locale}/${ns}.json[${key}] must be a string`);
        assert.ok(val.trim().length > 0, `${locale}/${ns}.json[${key}] must not be empty`);
        assert.ok(
          !FLAG_EMOJI_RE.test(val),
          `country flag emoji forbidden in ${locale}/${ns}.json[${key}]: ${val}`,
        );
        assert.ok(
          !/国内镜像|语言与地区/.test(val),
          `non-neutral regional phrasing forbidden in ${locale}/${ns}.json[${key}]: ${val}`,
        );
        if (NON_HAN_LOCALES.has(locale)) {
          assert.ok(
            !HAN_CHAR_RE.test(val),
            `unexpected Han character in ${locale}/${ns}.json[${key}]: ${val}`,
          );
        }

        const masterKey = key in master ? key : `${key.replace(PLURAL_SUFFIX_RE, '')}_other`;
        if (masterKey in master) {
          assert.deepEqual(
            extractPlaceholders(val),
            extractPlaceholders(master[masterKey]),
            `placeholder mismatch in ${locale}/${ns}.json[${key}]`,
          );
        }
      }
    }
  }
});

test('runtime setLocale switches between zh-Hans and en cleanly', async () => {
  const original = getLocale();
  try {
    for (const { id } of SUPPORTED_LOCALES) {
      await preloadLocale(id);
      const active = await setLocale(id, { persist: false });
      assert.equal(active, id);
      assert.equal(getLocale(), id);
      const welcome = t('onboarding.os.hIdle');
      assert.ok(welcome.length > 0 && welcome !== 'onboarding.os.hIdle');
    }

    await setLocale('en', { persist: false });
    assert.equal(t('common.save'), 'Save');
    assert.equal(t('onboarding.os.ctaStart'), 'Download & Set Up');
    assert.ok(tp('common.save', 1).length > 0);

    await setLocale('zh-Hans', { persist: false });
    assert.equal(t('common.save'), '保存');

    // Unsupported persisted locale gracefully falls back to DEFAULT_LOCALE ('en')
    const fallback = await setLocale('ja', { persist: false });
    assert.equal(fallback, DEFAULT_LOCALE);
  } finally {
    await setLocale(original || DEFAULT_LOCALE, { persist: false });
  }
});

test('Windows zh-Hans tp() preserves Chinese "访达" -> "文件资源管理器" instead of English "File Explorer"', async () => {
  const originalLocale = getLocale();
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      configurable: true,
    });
    await setLocale('zh-Hans', { persist: false });
    const adapted = tp('在访达中显示 {{count}} 项', 2);
    assert.equal(adapted, '在文件资源管理器中显示 2 项');
    assert.ok(!adapted.includes('File Explorer'));
  } finally {
    if (prevNavDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
    await setLocale(originalLocale || DEFAULT_LOCALE, { persist: false });
  }
});

test('formatMcpToolName localizes active MCP tools directly and removed Studio/credential/demo/legacy keys stay pruned', async () => {
  const { formatMcpToolName } = await import('../src/lib/activity-summary');
  assert.equal(formatMcpToolName('hi0_execute', 'zh-Hans'), '代码执行');
  assert.equal(formatMcpToolName('hi0_execute', 'en'), 'Run Code');
  assert.equal(formatMcpToolName('hi0_screenshot', 'zh-Hans'), '视觉截屏');
  assert.equal(formatMcpToolName('hi0_screenshot', 'en'), 'Screenshot');

  const zhApps = readNamespace('zh-Hans', 'apps');
  const enApps = readNamespace('en', 'apps');
  for (const removedAppKey of [
    'mcpTool.hi0_present',
    'mcpTool.hi0_present_rpc',
    'outputs.kind.studio',
    'quickLook.studioOffline',
    'tracePhase.checkedApps',
  ]) {
    assert.equal(removedAppKey in zhApps, false, `zh-Hans/apps.json should not contain ${removedAppKey}`);
    assert.equal(removedAppKey in enApps, false, `en/apps.json should not contain ${removedAppKey}`);
  }

  const zhSettings = readNamespace('zh-Hans', 'settings');
  const enSettings = readNamespace('en', 'settings');
  for (const removedSettingsKey of [
    'settings.credentials.section',
    'settings.network.lockedPreview',
    'settings.mcp.scanningHost',
    'settings.searchPlaceholder',
    'settings.security.outboundFirewall',
    'settings.general.uninstallEngineHint',
    'settings.mcp.standardConfigTitle',
    'settings.mcp.actionCount',
  ]) {
    assert.equal(removedSettingsKey in zhSettings, false);
    assert.equal(removedSettingsKey in enSettings, false);
  }
  assert.ok('settings.wallpaper.curatedSection' in zhSettings && 'settings.wallpaper.curatedSection' in enSettings);

  const zhDesktop = readNamespace('zh-Hans', 'desktop');
  const enDesktop = readNamespace('en', 'desktop');
  assert.equal('desktop.launcher.noMatchDesc' in zhDesktop, false);
  assert.equal('desktop.launcher.noMatchDesc' in enDesktop, false);
  assert.ok('space.switchError' in zhDesktop && 'space.switchError' in enDesktop);
  assert.ok('security.handoff.doneResume' in zhDesktop && 'security.handoff.doneResume' in enDesktop);
  for (const removedKey of [
    'catalog.app.store',
    'catalog.app.canvas',
    'catalog.app.drawGuess',
    'catalog.tab.catalog',
    'catalog.tab.webapp',
    'desktop.launcher.installOnDemandAria',
    'menu.app.installAndOpen',
    'stage.agentStrip.aria',
    'stage.agentStrip.executingFallback',
  ]) {
    assert.equal(removedKey in zhDesktop, false, `zh-Hans/desktop.json should not contain removed key ${removedKey}`);
    assert.equal(removedKey in enDesktop, false, `en/desktop.json should not contain removed key ${removedKey}`);
  }
});

test('MCP sidebar host locale hints never override saved/Hub-persisted locales or Chinese browser defaults', async () => {
  // 1. Saved localStorage or Hub-persisted locale always wins over IDE host context hints
  assert.equal(
    shouldApplyHostSuggestedLocale({
      suggestedLocale: 'en-US',
      hasStoredLocale: true,
      hasHubPersistedLocale: false,
      browserLocale: 'en',
    }),
    null,
  );
  assert.equal(
    shouldApplyHostSuggestedLocale({
      suggestedLocale: 'en',
      hasStoredLocale: false,
      hasHubPersistedLocale: true,
      browserLocale: 'en',
    }),
    null,
  );
  assert.equal(
    shouldApplyHostSuggestedLocale({
      suggestedLocale: 'zh-CN',
      hasStoredLocale: true,
      hasHubPersistedLocale: true,
      browserLocale: 'zh-Hans',
    }),
    null,
  );

  // 2. Chinese browser/OS without saved preference must not be clobbered by English-only IDE fallback
  assert.equal(
    shouldApplyHostSuggestedLocale({
      suggestedLocale: 'en',
      hasStoredLocale: false,
      hasHubPersistedLocale: false,
      browserLocale: 'zh-Hans',
    }),
    null,
  );

  // 3. Fresh English browser with explicit Chinese host hint adopts zh-Hans cleanly
  assert.equal(
    shouldApplyHostSuggestedLocale({
      suggestedLocale: 'zh-CN',
      hasStoredLocale: false,
      hasHubPersistedLocale: false,
      browserLocale: 'en',
    }),
    'zh-Hans',
  );

  // 4. Runtime applyHostSuggestedLocale respects stored locale and never writes to localStorage
  const originalLocale = getLocale();
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const storage = new Map<string, string>();
  try {
    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storage.set(k, v);
          },
          removeItem: (k: string) => {
            storage.delete(k);
          },
        },
      },
      configurable: true,
    });

    await setLocale('zh-Hans', { persist: false, syncStorage: true });
    assert.equal(storage.get('hi0.locale'), 'zh-Hans');
    assert.equal(applyHostSuggestedLocale('en-US'), null);
    assert.equal(getLocale(), 'zh-Hans');
    assert.equal(storage.get('hi0.locale'), 'zh-Hans');

    // Without stored locale, applying a host hint updates memory without polluting localStorage
    storage.clear();
    await setLocale('en', { persist: false, syncStorage: false });
    assert.equal(storage.has('hi0.locale'), false);
    assert.equal(applyHostSuggestedLocale('zh-CN'), 'zh-Hans');
    assert.equal(getLocale(), 'zh-Hans');
    assert.equal(storage.has('hi0.locale'), false);
  } finally {
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, 'window', prevWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    await setLocale(originalLocale || DEFAULT_LOCALE, { persist: false, syncStorage: false });
  }

  const appSrc = readFileSync(join(__dirname, '../src/App.tsx'), 'utf8');
  assert.match(appSrc, /applyHostSuggestedLocale\(queryLocale\)/);
  assert.match(appSrc, /applyHostSuggestedLocale\(msg\.locale\.trim\(\)\)/);
});

function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      results.push(...walkSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

test('static i18n bypass guardrails: zero inline getLocale()/startsWith(zh) branches, zero trailing-space prefix keys, and active formatDate/formatTime callers', () => {
  const srcRoot = join(__dirname, '../src');
  const files = walkSourceFiles(srcRoot);
  const nonI18nFiles = files.filter((f) => {
    const rel = relative(srcRoot, f).replace(/\\/g, '/');
    return !rel.startsWith('i18n/');
  });

  const getLocaleViolations: string[] = [];
  const startsWithZhViolations: string[] = [];
  const bareToLocaleStringViolations: string[] = [];
  let formatDateCallers = 0;
  let formatTimeCallers = 0;

  for (const file of nonI18nFiles) {
    const rel = relative(srcRoot, file).replace(/\\/g, '/');
    const content = readFileSync(file, 'utf8');

    // Only src/main.tsx may read getLocale() once during pre-React bootstrap for documentElement.lang.
    if (rel !== 'main.tsx' && /\bgetLocale\s*\(/.test(content)) {
      getLocaleViolations.push(rel);
    }
    if (/\.startsWith\(\s*['"]zh['"]\s*\)/.test(content)) {
      startsWithZhViolations.push(rel);
    }
    if (/\.toLocaleString\s*\(/.test(content)) {
      bareToLocaleStringViolations.push(rel);
    }
    if (/\bformatDate\s*\(/.test(content)) {
      formatDateCallers += 1;
    }
    if (/\bformatTime\s*\(/.test(content)) {
      formatTimeCallers += 1;
    }
  }

  assert.deepEqual(
    getLocaleViolations,
    [],
    `Inline getLocale() calls are forbidden outside src/i18n/ (use useI18n or t): ${getLocaleViolations.join(', ')}`,
  );
  assert.deepEqual(
    startsWithZhViolations,
    [],
    `startsWith('zh') branches are forbidden outside src/i18n/: ${startsWithZhViolations.join(', ')}`,
  );
  assert.deepEqual(
    bareToLocaleStringViolations,
    [],
    `Bare .toLocaleString() calls are forbidden outside src/i18n/ (use formatNumber/formatDate/formatTime from useI18n): ${bareToLocaleStringViolations.join(', ')}`,
  );
  assert.ok(formatDateCallers > 0, 'formatDate export in src/i18n/index.tsx must have active callers in src/');
  assert.ok(formatTimeCallers > 0, 'formatTime export in src/i18n/index.tsx must have active callers in src/');

  // Forbid trailing whitespace in locale dictionary values (e.g. prefix concatenation keys).
  // Also flag zh-Hans entries identical to en unless explicitly allowlisted as brand/protocol tokens.
  const trailingSpaceKeys: string[] = [];
  const untranslatedZhKeys: string[] = [];
  for (const ns of NAMESPACES) {
    const zhDict = readNamespace('zh-Hans', ns);
    const enDict = readNamespace('en', ns);
    for (const [key, zhVal] of Object.entries(zhDict)) {
      if (enDict[key] === zhVal && !IDENTICAL_ZH_EN_ALLOWLIST.has(key)) {
        untranslatedZhKeys.push(`${ns}.json[${key}] = ${JSON.stringify(zhVal)}`);
      }
    }
    for (const { id: locale } of SUPPORTED_LOCALES) {
      const dict = readNamespace(locale, ns);
      for (const [key, val] of Object.entries(dict)) {
        if (/\s+$/.test(val)) {
          trailingSpaceKeys.push(`${locale}/${ns}.json[${key}]`);
        }
      }
    }
  }
  assert.deepEqual(
    trailingSpaceKeys,
    [],
    `Locale values must not end with trailing whitespace (use {{placeholder}} templates instead): ${trailingSpaceKeys.join(', ')}`,
  );
  assert.deepEqual(
    untranslatedZhKeys,
    [],
    `zh-Hans entries identical to en must be translated or explicitly allowlisted: ${untranslatedZhKeys.join(', ')}`,
  );
});

const SETTINGS_NAMESPACE_GUARD_RE = /\b(?:loadI18nNamespace|useI18nNamespace|useI18n)\(\s*['"]settings['"]\s*\)/;
const SETTINGS_ONLY_PURE_HELPERS = new Set<string>(['lib/diagnostics-copy.ts']);

function findUnguardedLazySettingsKeyCallers(
  files: ReadonlyArray<{ rel: string; content: string }>,
  lazySettingsKeys: ReadonlySet<string>,
): string[] {
  const violations: string[] = [];
  for (const { rel, content } of files) {
    if (rel.startsWith('i18n/') || rel.startsWith('settings/')) continue;
    if (SETTINGS_ONLY_PURE_HELPERS.has(rel)) continue;

    const referencedKeys = new Set<string>();
    for (const match of content.matchAll(/['"`]([a-zA-Z0-9_.-]+)['"`]/g)) {
      const candidate = match[1];
      if (candidate && lazySettingsKeys.has(candidate)) {
        referencedKeys.add(candidate);
      }
    }
    if (referencedKeys.size > 0 && !SETTINGS_NAMESPACE_GUARD_RE.test(content)) {
      violations.push(`${rel} (${[...referencedKeys].slice(0, 3).join(', ')})`);
    }
  }
  return violations;
}

test('static lazy settings namespace guardrail: every non-settings caller of settings.json keys loads or subscribes to settings', () => {
  const srcRoot = join(__dirname, '../src');
  const eagerKeys = new Set<string>([
    ...Object.keys(readNamespace('en', 'core')),
    ...Object.keys(readNamespace('en', 'desktop')),
    ...Object.keys(readNamespace('en', 'apps')),
  ]);
  const lazySettingsKeys = new Set<string>(
    Object.keys(readNamespace('en', 'settings')).filter((key) => !eagerKeys.has(key)),
  );
  assert.ok(lazySettingsKeys.has('settings.cat.mcp'), 'settings.cat.mcp should remain in the lazy settings bundle');

  const files = walkSourceFiles(srcRoot).map((file) => ({
    rel: relative(srcRoot, file).replace(/\\/g, '/'),
    content: readFileSync(file, 'utf8'),
  }));

  const violations = findUnguardedLazySettingsKeyCallers(files, lazySettingsKeys);
  assert.deepEqual(
    violations,
    [],
    `Lazy settings.json keys used outside src/settings/ without loadI18nNamespace('settings'), useI18nNamespace('settings'), or useI18n('settings'): ${violations.join(', ')}`,
  );

  // Pure settings-only helpers in the allowlist must only be imported from src/settings/
  for (const helperRel of SETTINGS_ONLY_PURE_HELPERS) {
    const helperStem = helperRel.replace(/\.(ts|tsx)$/, '');
    const nonSettingsImporters = files
      .filter(({ rel, content }) => !rel.startsWith('settings/') && rel !== helperRel && content.includes(helperStem))
      .map(({ rel }) => rel);
    assert.deepEqual(
      nonSettingsImporters,
      [],
      `Settings-only helper ${helperRel} must only be imported from src/settings/: ${nonSettingsImporters.join(', ')}`,
    );
  }

  // NativeAppManager must preload the settings namespace alongside Hi0ActivityApp
  const nativeAppManagerSrc = readFileSync(join(srcRoot, 'native-apps/NativeAppManager.tsx'), 'utf8');
  assert.match(
    nativeAppManagerSrc,
    /Promise\.all\(\[\s*import\('\.\/Hi0ActivityApp'\),\s*loadI18nNamespace\('settings'\),?\s*\]\)/,
  );

  // Negative fixture: an unguarded t('settings.cat.mcp') outside src/settings/ must fail cleanly
  const fixtureViolations = findUnguardedLazySettingsKeyCallers(
    [
      {
        rel: 'native-apps/UnguardedFixture.tsx',
        content: [
          "import { useI18n } from '../i18n';",
          'export function UnguardedFixture() {',
          '  const { t } = useI18n();',
          "  return t('settings.cat.mcp');",
          '}',
        ].join('\n'),
      },
    ],
    lazySettingsKeys,
  );
  assert.equal(fixtureViolations.length, 1);
  assert.match(fixtureViolations[0]!, /native-apps\/UnguardedFixture\.tsx.*settings\.cat\.mcp/);
});

test('lazy settings namespace syncs on cross-tab storage events, host locale hints, and rapid out-of-order locale switches', async () => {
  const originalLocale = getLocale();
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const hooks = __i18nTestHooks();
  const storage = new Map<string, string>();
  const enSettingsDict = readNamespace('en', 'settings');
  const zhSettingsDict = readNamespace('zh-Hans', 'settings');

  try {
    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storage.set(k, v);
          },
          removeItem: (k: string) => {
            storage.delete(k);
          },
        },
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'en-US', languages: ['en-US'] },
      configurable: true,
    });

    // 1. Fresh session: loading settings for Activity resolves settings.cat.mcp in both en and zh-Hans
    hooks.resetLazyNamespaces();
    await setLocale('en', { persist: false, syncStorage: false });
    assert.equal(isI18nNamespaceLoaded('settings', 'en'), false);
    await loadI18nNamespace('settings', 'en');
    assert.equal(tSettings('settings.cat.mcp'), 'AI Apps & Connections');

    // 2. Cross-tab storage event after settings was requested loads zh-Hans/settings.json before switching
    assert.equal(isI18nNamespaceLoaded('settings', 'zh-Hans'), false);
    const syncedLocale = await handleLocaleStorageEvent({
      key: 'hi0.locale',
      newValue: 'zh-Hans',
    });
    assert.equal(syncedLocale, 'zh-Hans');
    assert.equal(getLocale(), 'zh-Hans');
    assert.equal(isI18nNamespaceLoaded('settings', 'zh-Hans'), true);
    assert.equal(tSettings('settings.cat.mcp'), zhSettingsDict['settings.cat.mcp']);
    assert.ok(HAN_CHAR_RE.test(tSettings('settings.cat.mcp')));

    // 3. applyHostSuggestedLocale after settings was requested loads target settings.json without writing localStorage
    hooks.resetLazyNamespaces();
    storage.clear();
    await setLocale('en', { persist: false, syncStorage: false });
    await loadI18nNamespace('settings', 'en');
    assert.equal(isI18nNamespaceLoaded('settings', 'zh-Hans'), false);

    let resolveHostZh!: (value: { default: Record<string, string> }) => void;
    hooks.setNamespaceLoader((_ns, loc) => {
      if (loc === 'zh-Hans') {
        return new Promise((resolve) => {
          resolveHostZh = resolve;
        });
      }
      return Promise.resolve({ default: enSettingsDict });
    });

    const suggested = applyHostSuggestedLocale('zh-CN');
    assert.equal(suggested, 'zh-Hans');
    // Locale must not commit before the requested lazy settings namespace finishes loading
    assert.equal(getLocale(), 'en');
    assert.equal(storage.has('hi0.locale'), false);

    resolveHostZh({ default: zhSettingsDict });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(getLocale(), 'zh-Hans');
    assert.equal(isI18nNamespaceLoaded('settings', 'zh-Hans'), true);
    assert.equal(tSettings('settings.cat.mcp'), zhSettingsDict['settings.cat.mcp']);
    assert.equal(storage.has('hi0.locale'), false);

    // 4. Rapid consecutive locale changes: slow older load cannot overwrite newer locale selection
    hooks.resetLazyNamespaces();
    await setLocale('en', { persist: false, syncStorage: false });
    await loadI18nNamespace('settings', 'en');
    hooks.resetLazyNamespaces();
    // Request settings in en, then reset loaded status for both locales by using a deferred loader
    let resolveSlowZh!: (value: { default: Record<string, string> }) => void;
    let resolveFastEn!: (value: { default: Record<string, string> }) => void;
    hooks.setNamespaceLoader((_ns, loc) => {
      if (loc === 'zh-Hans') {
        return new Promise((resolve) => {
          resolveSlowZh = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveFastEn = resolve;
      });
    });

    // Mark settings as requested without resolving it yet
    const primeEn = loadI18nNamespace('settings', 'en');
    resolveFastEn({ default: enSettingsDict });
    await primeEn;

    // Now fire slow zh-Hans transition, then immediately switch back to en (already loaded)
    const slowZhTransition = setLocale('zh-Hans', { persist: false, syncStorage: false });
    const fastEnTransition = setLocale('en', { persist: false, syncStorage: false });
    await fastEnTransition;
    assert.equal(getLocale(), 'en');
    assert.equal(tSettings('settings.cat.mcp'), enSettingsDict['settings.cat.mcp']);

    // Resolving the stale zh-Hans namespace load later must NOT overwrite current locale ('en')
    resolveSlowZh({ default: zhSettingsDict });
    await slowZhTransition;
    assert.equal(getLocale(), 'en');
    assert.equal(tSettings('settings.cat.mcp'), enSettingsDict['settings.cat.mcp']);
  } finally {
    hooks.setNamespaceLoader(null);
    hooks.resetLazyNamespaces();
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, 'window', prevWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (prevNavDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
    await setLocale(originalLocale || DEFAULT_LOCALE, { persist: false, syncStorage: false });
  }
});

test('voice error codes, deliverable fallback titles, onboarding/picker/orb labels, and formatNumber localize cleanly across en and zh-Hans', async () => {
  const originalLocale = getLocale();
  try {
    const { resolveLiveVoiceErrorMessage } = await import('../src/managed-agent/useLiveDuplexVoice');
    for (const code of ['mic_unavailable', 'mic_permission_denied', 'audiocontext_failed']) {
      const zhMsg = resolveLiveVoiceErrorMessage(code, undefined, 'zh-Hans');
      const enMsg = resolveLiveVoiceErrorMessage(code, undefined, 'en');
      assert.ok(HAN_CHAR_RE.test(zhMsg), `expected Chinese voice error for ${code}, got: ${zhMsg}`);
      assert.ok(!HAN_CHAR_RE.test(enMsg), `expected English voice error for ${code}, got: ${enMsg}`);
      assert.notEqual(zhMsg, code);
      assert.notEqual(enMsg, code);
    }

    // Deliverable fallback titles localize on publishSpatialAppEvent
    const { publishSpatialAppEvent, subscribeSpatialAppEvents } = await import(
      '../src/managed-agent/spatial-deliverable-store'
    );
    const receivedTitles: string[] = [];
    const unsub = subscribeSpatialAppEvents((ev) => receivedTitles.push(ev.title));
    try {
      await setLocale('zh-Hans', { persist: false });
      publishSpatialAppEvent({ outputId: 'out_1', title: '   ', summary: 'clicked' });
      await setLocale('en', { persist: false });
      publishSpatialAppEvent({ outputId: 'out_2', title: '', summary: 'clicked' });
    } finally {
      unsub();
    }
    assert.deepEqual(receivedTitles, ['交互应用', 'Interactive App']);

    // Core desktop/onboarding keys resolve synchronously at 0 ms before settings loads
    assert.ok(HAN_CHAR_RE.test(t('onboarding.os.byoEntryLink', undefined, 'zh-Hans')));
    assert.ok(HAN_CHAR_RE.test(t('onboarding.os.voiceKeyLabel', { provider: 'Gemini' }, 'zh-Hans')));
    assert.ok(HAN_CHAR_RE.test(t('managed.orb.agentAria', undefined, 'zh-Hans')));
    assert.equal(t('managed.orb.agentAria', undefined, 'en'), 'Hi0 Agent');

    // Settings namespace loads lazily on demand for both en and zh-Hans
    await Promise.all([
      loadI18nNamespace('settings', 'en'),
      loadI18nNamespace('settings', 'zh-Hans'),
    ]);
    assert.equal(isI18nNamespaceLoaded('settings', 'en'), true);
    assert.equal(isI18nNamespaceLoaded('settings', 'zh-Hans'), true);
    assert.ok(HAN_CHAR_RE.test(tSettings('settings.connectors.slack.xappLabel', undefined, 'zh-Hans')));
    assert.ok(HAN_CHAR_RE.test(tSettings('settings.connectors.slack.xoxbLabel', undefined, 'zh-Hans')));
    assert.ok(HAN_CHAR_RE.test(tSettings('settings.agent.modelSourceLive', undefined, 'zh-Hans')));
    assert.equal(tSettings('settings.agent.modelSourceLive', undefined, 'en'), 'Live');

    // formatNumber respects explicit locale
    assert.equal(formatNumber(12345, undefined, 'en'), '12,345');
    assert.equal(formatNumber(12345, undefined, 'zh-Hans'), '12,345');
  } finally {
    await setLocale(originalLocale || DEFAULT_LOCALE, { persist: false });
  }
});

test('formatDuration, custom-agent-prompt, AppErrorBoundaryFallback, and catalog/wallpaper labels localize cleanly across en and zh-Hans', async () => {
  const originalLocale = getLocale();
  try {
    // 1. formatDuration uses Intl unit formatting in both locales
    assert.equal(formatDuration(undefined, { running: false }, 'en'), '');
    assert.equal(formatDuration(undefined, { running: true }, 'en'), '0.0s');
    assert.equal(formatDuration(250, { running: false }, 'en'), '250ms');
    assert.equal(formatDuration(12_300, { running: false }, 'en'), '12.3s');
    assert.equal(formatDuration(125_000, { running: false }, 'en'), '2m 5s');

    assert.equal(formatDuration(undefined, { running: true }, 'zh-Hans'), '0.0秒');
    assert.equal(formatDuration(12_300, { running: false }, 'zh-Hans'), '12.3秒');
    assert.equal(formatDuration(125_000, { running: false }, 'zh-Hans'), '2分钟 5秒');

    // 2. buildCustomAgentConnectPrompt loads from locale JSON and interpolates variables
    const { buildCustomAgentConnectPrompt } = await import('../src/onboarding/custom-agent-prompt');
    const enPrompt = buildCustomAgentConnectPrompt({
      origin: 'http://127.0.0.1:1108',
      token: 'tok_123',
      includeToken: true,
      locale: 'en',
    });
    assert.ok(enPrompt.includes('Connect to my local Hi0 Computer'));
    assert.ok(enPrompt.includes('http://127.0.0.1:1108/mcp'));
    assert.ok(enPrompt.includes('Bearer tok_123'));

    const zhPrompt = buildCustomAgentConnectPrompt({
      origin: 'http://127.0.0.1:1108',
      token: 'tok_123',
      includeToken: true,
      locale: 'zh-Hans',
    });
    assert.ok(zhPrompt.includes('请接入我本地运行的 Hi0 Computer'));
    assert.ok(zhPrompt.includes('http://127.0.0.1:1108/mcp'));
    assert.ok(zhPrompt.includes('Bearer tok_123'));

    // 3. AppErrorBoundaryFallback subscribes to useI18n and updates when locale switches
    const { AppErrorBoundaryFallback } = await import('../src/components/AppErrorBoundary');
    await setLocale('en', { persist: false });
    const enCrashHtml = renderToStaticMarkup(
      React.createElement(AppErrorBoundaryFallback, { reloading: false, isStaleChunk: false }),
    );
    assert.ok(enCrashHtml.includes('Something went wrong — reload to continue'));
    assert.ok(enCrashHtml.includes('Reload'));

    await setLocale('zh-Hans', { persist: false });
    const zhCrashHtml = renderToStaticMarkup(
      React.createElement(AppErrorBoundaryFallback, { reloading: false, isStaleChunk: true }),
    );
    assert.ok(zhCrashHtml.includes('界面版本已更新，需要重新加载'));
    assert.ok(zhCrashHtml.includes('重新加载'));

    const zhRefreshingHtml = renderToStaticMarkup(
      React.createElement(AppErrorBoundaryFallback, { reloading: true, isStaleChunk: true }),
    );
    assert.ok(zhRefreshingHtml.includes('正在更新界面…'));

    // 4. Typed catalog and wallpaper MessageKey helpers have zero Han leakage in English
    const { CORE_APP_CATEGORIES, getLocalizedCategoryLabel } = await import('../src/app-catalog');
    const { WALLPAPER_PRESETS, getLocalizedWallpaperName } = await import('../src/wallpapers');
    for (const cat of CORE_APP_CATEGORIES) {
      assert.ok(!HAN_CHAR_RE.test(getLocalizedCategoryLabel(cat.id, 'en')));
      assert.ok(HAN_CHAR_RE.test(getLocalizedCategoryLabel(cat.id, 'zh-Hans')));
    }
    for (const preset of WALLPAPER_PRESETS) {
      assert.ok(!HAN_CHAR_RE.test(getLocalizedWallpaperName(preset, 'en')));
      assert.ok(HAN_CHAR_RE.test(getLocalizedWallpaperName(preset, 'zh-Hans')));
    }
  } finally {
    await setLocale(originalLocale || DEFAULT_LOCALE, { persist: false });
  }
});
