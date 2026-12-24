import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  applyHostSuggestedLocale,
  getLocale,
  normalizeLocale,
  preloadLocale,
  setLocale,
  shouldApplyHostSuggestedLocale,
  t,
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
    assert.equal(
      existsSync(join(LOCALES_DIR, locale, 'chat.json')),
      false,
      `${locale}/chat.json must stay deleted`,
    );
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
  assert.equal(formatMcpToolName('hi0_execute', 'en'), 'Code Mode');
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
    assert.equal(
      removedAppKey in zhApps,
      false,
      `zh-Hans/apps.json should not contain ${removedAppKey}`,
    );
    assert.equal(
      removedAppKey in enApps,
      false,
      `en/apps.json should not contain ${removedAppKey}`,
    );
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
  assert.ok(
    'settings.wallpaper.curatedSection' in zhSettings &&
      'settings.wallpaper.curatedSection' in enSettings,
  );

  const zhDesktop = readNamespace('zh-Hans', 'desktop');
  const enDesktop = readNamespace('en', 'desktop');
  assert.equal('desktop.launcher.noMatchDesc' in zhDesktop, false);
  assert.equal('desktop.launcher.noMatchDesc' in enDesktop, false);
  assert.ok('space.switchError' in zhDesktop && 'space.switchError' in enDesktop);
  assert.ok(
    'security.handoff.doneResume' in zhDesktop && 'security.handoff.doneResume' in enDesktop,
  );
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
    assert.equal(
      removedKey in zhDesktop,
      false,
      `zh-Hans/desktop.json should not contain removed key ${removedKey}`,
    );
    assert.equal(
      removedKey in enDesktop,
      false,
      `en/desktop.json should not contain removed key ${removedKey}`,
    );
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
