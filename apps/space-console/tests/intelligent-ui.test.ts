import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  findChromiumBinary,
  launchHeadlessChromium,
  startIsolatedViteServer,
} from './chromium-harness';

(globalThis as { React?: unknown }).React = React;

const LOADER_FLAG = '__hi0IntelligentUiTestLoader__';
if (!(globalThis as Record<string, unknown>)[LOADER_FLAG]) {
  (globalThis as Record<string, unknown>)[LOADER_FLAG] = true;
  const assetLoaderSource = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(url) + ';' };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
  register(
    `data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`,
  );
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('Preserved interactive state survives mid-stream token deltas, reactive AST formulas, and streaming -> completed transition without state wipe', async () => {
  const { setLocale } = await import('../src/i18n');
  const {
    compileStreamingHi0Ui,
    getHi0UiScopeState,
    resetHi0UiStateStoreForTest,
    resolveInlineHi0UiScopeKey,
    setHi0UiScopeValue,
    snapshotHi0UiDocumentWithState,
  } = await import('../src/managed-agent/intelligent-ui-compiler');
  const { IntelligentUiRenderer } = await import('../src/managed-agent/IntelligentUiRenderer');

  await setLocale('en', { persist: false, syncStorage: false });
  resetHi0UiStateStoreForTest();

  // Token chunk 1: partial streaming JSON with slider streamed in, before metric & checklist arrive
  const partialChunk1 = `{
    "id": "mortgage-sim",
    "title": "Mortgage Scenario",
    "badge": "SIMULATOR",
    "root": {
      "type": "stack",
      "children": [
        { "type": "slider", "stateKey": "principal", "label": "Loan Principal", "min": 100000, "max": 1000000, "defaultValue": 200000 },
        { "type": "metr`;

  const compiled1 = compileStreamingHi0Ui(partialChunk1, { fenceClosed: false });
  assert.equal(compiled1.ok, true);
  assert.equal(compiled1.streaming, true);
  const scopeKey = resolveInlineHi0UiScopeKey(compiled1.document, 'block-0');
  assert.equal(scopeKey, 'inline:id:mortgage-sim');

  const html1 = renderToStaticMarkup(
    React.createElement(IntelligentUiRenderer, {
      document: compiled1.document!,
      scopeKey,
      surface: 'inline',
      streaming: compiled1.streaming,
    }),
  );
  assert.match(html1, /Mortgage Scenario/);
  assert.match(html1, /200,000/);
  assert.match(html1, /data-action="pin-to-desktop"/);
  assert.match(html1, /Live UI/);

  // User drags slider mid-stream to 450,000!
  setHi0UiScopeValue(scopeKey, 'principal', 450000);
  assert.equal(getHi0UiScopeState(scopeKey).principal, 450000);

  // Token chunk 2: rest of the document finishes streaming (`fenceClosed: true`)
  const fullPayload = JSON.stringify({
    id: 'mortgage-sim',
    title: 'Mortgage Scenario',
    badge: 'SIMULATOR',
    root: {
      type: 'stack',
      children: [
        {
          type: 'slider',
          stateKey: 'principal',
          label: 'Loan Principal',
          min: 100000,
          max: 1000000,
          defaultValue: 200000,
        },
        {
          type: 'metric',
          label: 'Annual Interest (5%)',
          expression: 'principal * 0.05',
          format: 'currency',
          tone: 'info',
        },
        {
          type: 'checklist',
          stateKey: 'docs',
          label: 'Closing Checklist',
          items: [
            { id: 'income', label: 'Verify W-2', defaultChecked: true },
            { id: 'appraisal', label: 'Order appraisal', defaultChecked: false },
          ],
        },
      ],
    },
  });

  const compiledFinal = compileStreamingHi0Ui(fullPayload, { fenceClosed: true });
  assert.equal(compiledFinal.ok, true);
  assert.equal(compiledFinal.streaming, false);

  const htmlFinal = renderToStaticMarkup(
    React.createElement(IntelligentUiRenderer, {
      document: compiledFinal.document!,
      scopeKey: resolveInlineHi0UiScopeKey(compiledFinal.document, 'block-0'),
      surface: 'inline',
      streaming: false,
    }),
  );

  // User's 450,000 value is preserved (NOT reset to defaultValue 200,000), and reactive metric evaluates 450,000 * 0.05 = $22,500!
  assert.equal(getHi0UiScopeState(scopeKey).principal, 450000);
  assert.match(htmlFinal, /450,000/);
  assert.match(htmlFinal, /\$22,500/);
  assert.match(htmlFinal, /1\/2/);

  const snapForPin = snapshotHi0UiDocumentWithState(compiledFinal.document!, scopeKey);
  assert.equal(snapForPin.initialState?.principal, 450000);
  assert.deepEqual(snapForPin.initialState?.docs, ['income']);
});

test('ManagedMarkdown renders partial & complete ```hi0-ui blocks inline with Pin to Desktop, and falls back gracefully on invalid closed blocks', async () => {
  const { setLocale } = await import('../src/i18n');
  const { ManagedMarkdown } = await import('../src/managed-agent/ManagedMarkdown');

  await setLocale('zh-Hans', { persist: false, syncStorage: false });

  const streamingMd = [
    '为你生成实时容量看板：',
    '',
    '```hi0-ui',
    '{"id":"cap-card","title":"集群容量预测","root":{"type":"stack","children":[{"type":"sparkline","label":"吞吐趋势","values":[12,18,24,31],"unit":"MB/s"},{"type":"bar-chart","title":"节点负载","items":[{"label":"node-a","value":68',
  ].join('\n');

  const html = renderToStaticMarkup(React.createElement(ManagedMarkdown, { text: streamingMd }));
  assert.match(html, /集群容量预测/);
  assert.match(html, /固定到桌面/);
  assert.match(html, /实时构建/);
  assert.match(html, /<svg[^>]*class="hi0-iui__sparkline-svg"/);
  assert.match(html, /<svg[^>]*class="hi0-iui__barchart-hbar"/);

  // Closed fence with non-schema JSON falls back to normal highlighted code block
  const fallbackMd = '```hi0-ui\n{"hello":"world"}\n```';
  const fallbackHtml = renderToStaticMarkup(
    React.createElement(ManagedMarkdown, { text: fallbackMd }),
  );
  assert.match(fallbackHtml, /hi0-mmd__codeblock/);
});

test('DesktopWidgetLayer keeps Day-0 empty null invariant, renders intelligent-ui widgets, slot move controls, and Reset Pure Desktop', async () => {
  const { setLocale } = await import('../src/i18n');
  const { DesktopWidgetLayer } = await import('../src/managed-agent/DesktopWidgetLayer');

  await setLocale('zh-Hans', { persist: false, syncStorage: false });

  const baseProps = {
    waylandReady: true,
    openWindowCount: 2,
    outputsCount: 4,
    onRemoveWidget: () => undefined,
    onMoveWidgetSlot: () => undefined,
    onClearWidgets: () => undefined,
    onLaunchBrowser: () => undefined,
    onLaunchTerminal: () => undefined,
    onOpenOutputs: () => undefined,
    onOpenWallpapers: () => undefined,
    onOpenSettings: () => undefined,
    onOpenAllApps: () => undefined,
    onLaunchAppById: () => undefined,
    onOpenUrl: () => undefined,
  };

  // Day-0 pure stage: 0 widgets => empty string
  assert.equal(
    renderToStaticMarkup(
      React.createElement(DesktopWidgetLayer, { ...baseProps, widgets: [] }),
    ),
    '',
  );

  // Populated stage with intelligent-ui widget + Reset Pure Desktop
  const html = renderToStaticMarkup(
    React.createElement(DesktopWidgetLayer, {
      ...baseProps,
      widgets: [
        {
          id: 'ricing-monitor',
          kind: 'intelligent-ui',
          slot: 'top-right',
          tone: 'dark',
          updatedAt: 2000,
          ui: {
            version: 1,
            id: 'ricing-monitor',
            title: 'Linux 容器算力监控',
            badge: 'LIVE',
            root: {
              type: 'stack',
              children: [
                { type: 'progress', label: '内存水位', value: 42, max: 100 },
                {
                  type: 'table',
                  filterable: true,
                  columns: [
                    { key: 'proc', label: '进程' },
                    { key: 'mem', label: 'MB', numeric: true },
                  ],
                  rows: [
                    { proc: 'chromium', mem: 312 },
                    { proc: 'foot', mem: 28 },
                  ],
                },
              ],
            },
          },
        },
      ],
    }),
  );

  assert.match(html, /data-kind="intelligent-ui"/);
  assert.match(html, /data-hi0-theme="dark"/);
  assert.match(html, /Linux 容器算力监控/);
  assert.match(html, /data-action="move-widget-slot"/);
  assert.match(html, /data-action="reset-pure-desktop"/);
  assert.match(html, /一键还原纯净桌面/);
});

test('IntelligentUiRenderer & managed-stage.css obey Cloud & Abyss Matte craft (glassBlur: 0px, 0 Sparkles, 0 eval, Token-only CSS)', () => {
  const rendererSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/IntelligentUiRenderer.tsx'),
    'utf8',
  );
  const compilerSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/intelligent-ui-compiler.ts'),
    'utf8',
  );
  const protocolCompilerSrc = readFileSync(
    resolve(consoleRoot, '../../packages/protocol/src/intelligent-ui.ts'),
    'utf8',
  );
  const iuiCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/intelligent-ui.css'),
    'utf8',
  );

  assert.match(rendererSrc, /from '\.\.\/ui'/);
  assert.doesNotMatch(rendererSrc, /components\/arc|vendor\/arc/);
  assert.doesNotMatch(rendererSrc, /Sparkles|\u2728/);
  assert.doesNotMatch(compilerSrc, /\beval\s*\(|new\s+Function\b/);
  assert.doesNotMatch(protocolCompilerSrc, /\beval\s*\(|new\s+Function\b/);

  const iuiCssIdx = iuiCss.indexOf('/* ── OpenAI-Style Intelligent UI');
  assert.ok(iuiCssIdx >= 0, 'Expected .hi0-iui section in intelligent-ui.css');
  const iuiCssSlice = iuiCss.slice(iuiCssIdx);
  const forbiddenBlurRe = new RegExp(
    ['backdrop', 'filter'].join('-') + '\\s*:\\s*[^;]*' + 'blur\\s*\\(',
    'i',
  );
  assert.doesNotMatch(iuiCssSlice, forbiddenBlurRe);
  assert.doesNotMatch(
    iuiCssSlice,
    /#[0-9a-fA-F]{3,8}\b/,
    '.hi0-iui CSS must use --hi0-* semantic tokens with zero hardcoded hex colors',
  );
  assert.match(iuiCssSlice, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});

test('custom-html desktop widgets enforce strict CSP, referrerPolicy=no-referrer, and strip host-network URLs; ManagedQuestionCard & PasswordField enforce audit invariants', async () => {
  const {
    CUSTOM_WIDGET_IFRAME_CSP,
    DesktopWidgetLayer,
    buildSandboxedHtmlDoc,
    sanitizeCustomWidgetHtmlClient,
  } = await import('../src/managed-agent/DesktopWidgetLayer');

  assert.match(CUSTOM_WIDGET_IFRAME_CSP, /default-src 'none'/);
  assert.match(CUSTOM_WIDGET_IFRAME_CSP, /img-src data:/);
  assert.match(CUSTOM_WIDGET_IFRAME_CSP, /connect-src 'none'/);

  const malicious = [
    '</style></head><meta http-equiv="refresh" content="0;url=https://evil.tld">',
    '<link rel="stylesheet" href="https://evil.tld/a.css">',
    '<img src="https://evil.tld/beacon?secret=1">',
    '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
    '<div style="background-image: url(\'https://evil.tld/css\')">Safe Copy</div>',
    '<svg><image href="//evil.tld/p"/></svg>',
  ].join('');
  const cleaned = sanitizeCustomWidgetHtmlClient(malicious);
  assert.doesNotMatch(cleaned, /evil\.tld|<meta\b|<link\b|<\/style|<\/head/i);
  assert.match(cleaned, /data:image\/gif;base64/);

  const doc = buildSandboxedHtmlDoc(malicious, true);
  assert.match(doc, /http-equiv="Content-Security-Policy"/);
  assert.doesNotMatch(doc, /evil\.tld/);

  const layerMarkup = renderToStaticMarkup(
    React.createElement(DesktopWidgetLayer, {
      widgets: [
        {
          id: 'custom-1',
          kind: 'custom-html',
          slot: 'top-left',
          tone: 'dark',
          html: malicious,
          updatedAt: 1,
        },
      ],
      waylandReady: true,
      openWindowCount: 0,
      outputsCount: 0,
      onRemoveWidget: () => undefined,
      onLaunchBrowser: () => undefined,
      onLaunchTerminal: () => undefined,
      onOpenOutputs: () => undefined,
      onOpenWallpapers: () => undefined,
      onOpenSettings: () => undefined,
      onOpenAllApps: () => undefined,
      onLaunchAppById: () => undefined,
      onOpenUrl: () => undefined,
    }),
  );
  assert.match(layerMarkup, /referrerPolicy="no-referrer"/i);
  assert.match(layerMarkup, /sandbox=""/);
  assert.doesNotMatch(layerMarkup, /evil\.tld/);

  // ManagedQuestionCard enforces isTrustedPhysicalEvent across option toggle, Enter submit, answer, and decline
  const qCardSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ManagedQuestionCard.tsx'),
    'utf8',
  );
  assert.match(qCardSrc, /import\s*\{\s*isTrustedPhysicalEvent\s*\}\s*from '\.\.\/agent-island\/NeedsYouTray'/);
  const guardMatches = qCardSrc.match(/isTrustedPhysicalEvent\(/g) ?? [];
  assert.ok(
    guardMatches.length >= 4,
    `Expected >= 4 isTrustedPhysicalEvent guards in ManagedQuestionCard.tsx, found ${guardMatches.length}`,
  );

  // PasswordField input prevents mid-glyph placeholder clipping against the eye button
  const pwCss = readFileSync(
    resolve(consoleRoot, 'src/components/arc/password-field/password-field.module.css'),
    'utf8',
  );
  assert.match(pwCss, /text-overflow:\s*ellipsis;/);
});

test('Apple Editorial built-in primitives (hero-stat, range-list, donut, callout) compile and render crisply', async () => {
  const { setLocale } = await import('../src/i18n');
  const { compileStreamingHi0Ui } = await import('../src/managed-agent/intelligent-ui-compiler');
  const { IntelligentUiRenderer } = await import('../src/managed-agent/IntelligentUiRenderer');

  await setLocale('zh-Hans', { persist: false, syncStorage: false });

  const editorialWeatherAndSpendDoc = JSON.stringify({
    version: 1,
    id: 'apple-editorial-demo',
    title: '纽约天气与消费画报',
    subtitle: '°C，风速 km/h',
    badge: 'APPLE EDITORIAL',
    root: {
      type: 'stack',
      gap: 'md',
      children: [
        {
          type: 'hero-stat',
          icon: 'sun',
          value: 10,
          unit: '°',
          label: '晴朗',
          detail: '体感 7° · 微风 8 km/h · 湿度 61%',
        },
        {
          type: 'range-list',
          title: '未来七日气温',
          unit: '°',
          palette: 'thermal',
          footnote: 'Data: Open-Meteo.com (CC BY 4.0)',
          items: [
            { label: '今天', icon: 'partly-cloudy', badge: '4%', low: 2, high: 11, current: 10 },
            { label: '周五', icon: 'rain', badge: '35%', low: 3, high: 9 },
            { label: '周六', icon: 'sun', badge: '0%', low: 1, high: 12 },
          ],
        },
        {
          type: 'donut',
          title: '年度饮品消费结构',
          subtitle: '$/person/yr',
          centerValue: '$555',
          centerLabel: '$/yr',
          items: [
            { label: '咖啡', value: 318, displayValue: '$318' },
            { label: '功能饮品', value: 195, displayValue: '$195' },
            { label: '精品茶饮', value: 40, displayValue: '$40' },
            { label: '抹茶', value: 2, displayValue: '$2' },
          ],
        },
        {
          type: 'callout',
          tone: 'warning',
          title: '阅读说明',
          content: '数据按美国 3.4 亿人口折算，用于结构比较参考。',
          items: ['含线下与居家冲泡口径'],
        },
        {
          type: 'row',
          gap: 'md',
          children: [
            {
              type: 'list',
              weight: 2,
              title: '核心亮点',
              ordered: true,
              items: [
                {
                  title: '低糖功能饮品领跑',
                  detail: '适配高频日常消费习惯',
                  meta: '+35%',
                  tone: 'success',
                  sourceUrl: 'https://example.com/beverage-report',
                },
                {
                  title: '精品冷萃茶增速加快',
                  detail: '小批量门店验证后扩量',
                },
              ],
            },
            {
              type: 'timeline',
              weight: 1,
              title: '推进节奏',
              items: [
                { time: 'W1', title: '配方打样', status: 'done' },
                { time: 'W2', title: '内部试饮', status: 'active', detail: '收集每日复购率' },
                { time: 'W4', title: '规模上线', status: 'upcoming' },
              ],
            },
          ],
        },
      ],
    },
  });

  const compiled = compileStreamingHi0Ui(editorialWeatherAndSpendDoc, { fenceClosed: true });
  assert.equal(compiled.ok, true);
  assert.ok(compiled.document);

  const html = renderToStaticMarkup(
    React.createElement(IntelligentUiRenderer, {
      document: compiled.document!,
      scopeKey: 'editorial-demo-scope',
      surface: 'canvas',
    }),
  );

  // Hero stat + sculpted sun vector icon
  assert.match(html, /hi0-iui__hero-stat/);
  assert.match(html, /hi0-iui__icon-sun/);
  assert.match(html, /体感 7°/);

  // Positioned Apple Weather thermal range bars + current-temp dot + attribution footnote
  assert.match(html, /hi0-iui__rangelist" data-palette="thermal" data-has-meta="true"/);
  assert.match(html, /hi0-iui__rangelist-marker/);
  assert.match(html, /Open-Meteo\.com/);
  assert.match(html, /35%/);

  // SVG Donut ring with 5-color series indexing, center total, and <1% auto-format
  assert.match(html, /hi0-iui__donut-svg/);
  assert.match(html, /data-series="0"/);
  assert.match(html, /data-series="3"/);
  assert.match(html, /\$555/);
  assert.match(html, /57%/);
  assert.match(html, /&lt;1%|<1%/);

  // Borderless tinted editorial callout
  assert.match(html, /hi0-iui__callout" data-tone="warning"/);
  assert.match(html, /阅读说明/);
  assert.match(html, /含线下与居家冲泡口径/);

  // A2UI-style weighted asymmetric row (2:1 magazine spread) + ordered list + timeline
  assert.match(html, /data-weighted="true"/);
  assert.match(html, /flex:2 1 0%/);
  assert.match(html, /flex:1 1 0%/);
  assert.match(html, /hi0-iui__list-index[^>]*>01</);
  assert.match(html, /hi0-iui__list-index[^>]*>02</);
  assert.match(html, /hi0-iui__list-btn[^>]*title="https:\/\/example\.com\/beverage-report"/);
  assert.match(html, /hi0-iui__timeline-item" data-status="done"/);
  assert.match(html, /hi0-iui__timeline-item" data-status="active"/);
  assert.match(html, /收集每日复购率/);

  // Intrinsic card size classification: compact weather card vs editorial multi-card vs wide spread/table
  const { classifyHi0UiDocumentSize } = await import(
    '../src/managed-agent/intelligent-ui-compiler'
  );
  assert.equal(classifyHi0UiDocumentSize(compiled.document), 'wide');

  const compactWeather = compileStreamingHi0Ui(
    JSON.stringify({
      version: 1,
      id: 'tokyo-weather-compact',
      title: '东京今日天气',
      root: {
        type: 'stack',
        children: [
          { type: 'hero-stat', icon: 'partly-cloudy', value: '0–11°C', label: '晴间多云' },
          {
            type: 'grid',
            columns: 3,
            children: [
              { type: 'metric', label: '最高', value: '11°C' },
              { type: 'metric', label: '最低', value: '0°C' },
              { type: 'metric', label: '降水', value: '15%' },
            ],
          },
          { type: 'callout', tone: 'info', content: '早晚偏冷，建议穿羽绒服。' },
        ],
      },
    }),
    { fenceClosed: true },
  );
  assert.equal(classifyHi0UiDocumentSize(compactWeather.document), 'compact');

  const editorialMultiCard = compileStreamingHi0Ui(
    JSON.stringify({
      version: 1,
      id: 'two-card-compare',
      title: '方案对比',
      root: {
        type: 'grid',
        columns: 2,
        children: [
          { type: 'card', title: '方案 A', children: [{ type: 'text', content: '低延迟' }] },
          { type: 'card', title: '方案 B', children: [{ type: 'text', content: '高吞吐' }] },
        ],
      },
    }),
    { fenceClosed: true },
  );
  assert.equal(classifyHi0UiDocumentSize(editorialMultiCard.document), 'editorial');

  // Verify range-list subgrid layout CSS prevents column crushing on Chinese labels & bounds
  const iuiCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/intelligent-ui.css'),
    'utf8',
  );
  assert.match(iuiCss, /\.hi0-iui__rangelist-row\s*\{[\s\S]*?grid-template-columns:\s*subgrid/);
  assert.match(iuiCss, /\.hi0-iui__rangelist-bound\s*\{[\s\S]*?white-space:\s*nowrap/);
});

test('repairPartialHi0UiJson handles escapes, control chars, trailing commas, and partial primitives identically', async () => {
  const { repairPartialHi0UiJson } = await import(
    '../src/managed-agent/intelligent-ui-compiler'
  );

  // Truncated escape sequence at EOF
  assert.equal(repairPartialHi0UiJson('{"a":"hello\\'), '{"a":"hello"}');

  // Incomplete \uXXXX with even preceding backslashes is stripped; odd backslashes means literal \ followed by u12
  assert.equal(repairPartialHi0UiJson('{"a":"hi\\u12'), '{"a":"hi"}');
  assert.equal(repairPartialHi0UiJson('{"a":"hi\\\\u12'), '{"a":"hi\\\\u12"}');
  assert.equal(repairPartialHi0UiJson('{"a":"hi\\\\\\u1'), '{"a":"hi\\\\"}');

  // Unescaped control characters inside strings are escaped properly
  assert.equal(
    repairPartialHi0UiJson('{"a":"line1\nline2\r\t\x01end"'),
    '{"a":"line1\\nline2\\r\\t\\u0001end"}',
  );

  // Trailing commas in objects, arrays, and at EOF
  assert.equal(repairPartialHi0UiJson('{"a":1,}'), '{"a":1}');
  assert.equal(repairPartialHi0UiJson('{"a":[1,2,]}'), '{"a":[1,2]}');
  assert.equal(repairPartialHi0UiJson('{"a":1,'), '{"a":1}');
  assert.equal(repairPartialHi0UiJson('{"a":[1,2,'), '{"a":[1,2]}');

  // Mid-key and after-colon truncation roll back cleanly
  assert.equal(repairPartialHi0UiJson('{"a":1,"incomp'), '{"a":1}');
  assert.equal(repairPartialHi0UiJson('{"a":1,"b":'), '{"a":1}');

  // Partial primitives: true, false, null, numbers, and invalid primitives
  assert.equal(repairPartialHi0UiJson('{"a":tr'), '{"a":true}');
  assert.equal(repairPartialHi0UiJson('{"a":fal'), '{"a":false}');
  assert.equal(repairPartialHi0UiJson('{"a":nu'), '{"a":null}');
  assert.equal(repairPartialHi0UiJson('{"a":42.'), '{"a":42}');
  assert.equal(repairPartialHi0UiJson('{"a":12.5e+'), '{"a":12.5}');
  assert.equal(repairPartialHi0UiJson('{"a":1,"b":xyz'), '{"a":1}');

  // Complete object ignores trailing non-JSON content
  assert.equal(repairPartialHi0UiJson('{"a":1,"b":[true,false,null]} trailing'), '{"a":1,"b":[true,false,null]}');

  // Empty or non-object input returns null
  assert.equal(repairPartialHi0UiJson(''), null);
  assert.equal(repairPartialHi0UiJson('no braces here'), null);
});

test('compileStreamingHi0Ui deduplicates identical calls via bounded cache and separates fenceClosed states', async () => {
  const { compileStreamingHi0Ui } = await import(
    '../src/managed-agent/intelligent-ui-compiler'
  );

  const partial =
    '{"version":1,"id":"cache-demo","title":"Cache Demo","root":{"type":"stack","children":[{"type":"metric","label":"QPS","value":120';
  const fencedPartial = `\`\`\`hi0-ui\n${partial}`;

  const first = compileStreamingHi0Ui(partial, { fenceClosed: false });
  const second = compileStreamingHi0Ui(fencedPartial, { fenceClosed: false });
  assert.equal(first.ok, true);
  assert.equal(first.streaming, true);
  assert.strictEqual(second, first, 'Duplicate compile with identical cleaned payload must hit cache');

  const completeJson =
    '{"version":1,"id":"cache-demo","title":"Cache Demo","root":{"type":"stack","children":[{"type":"metric","label":"QPS","value":120}]}}';
  const openComplete = compileStreamingHi0Ui(completeJson, { fenceClosed: false });
  const closedComplete = compileStreamingHi0Ui(completeJson, { fenceClosed: true });
  assert.equal(openComplete.ok, true);
  assert.equal(openComplete.streaming, true);
  assert.equal(closedComplete.ok, true);
  assert.equal(closedComplete.streaming, false);
  assert.notStrictEqual(openComplete, closedComplete);

  // Exceeding bounded cache limit evicts older entries cleanly without error
  for (let i = 0; i < 32; i += 1) {
    const res = compileStreamingHi0Ui(
      `{"version":1,"id":"evict-${i}","title":"Card ${i}","root":{"type":"text","content":"v${i}"`,
      { fenceClosed: false },
    );
    assert.equal(res.ok, true);
  }
});

test('spatial-deliverable-store coalesces streaming compiles, flushes on timer & final, cancels timers on dismiss/abort, and preserves interactive state', async () => {
  const {
    getHi0UiScopeState,
    resetHi0UiStateStoreForTest,
    setHi0UiScopeValue,
  } = await import('../src/managed-agent/intelligent-ui-compiler');
  const {
    abortUnfinishedSpatialDeliverable,
    dismissSpatialDeliverable,
    getSpatialDeliverable,
    resetSpatialDeliverableForTest,
    subscribeSpatialDeliverable,
    upsertSpatialDeliverableFromLiveOutput,
  } = await import('../src/managed-agent/spatial-deliverable-store');

  resetHi0UiStateStoreForTest();
  resetSpatialDeliverableForTest();

  let emitCount = 0;
  const unsub = subscribeSpatialDeliverable(() => {
    emitCount += 1;
  });

  try {
    // 1. First streaming chunk compiles immediately (prevForId?.document is null)
    const chunk1 =
      '```hi0-ui\n{"version":1,"id":"throttled-sim","title":"Throttled Sim","root":{"type":"stack","children":[{"type":"slider","stateKey":"rate","label":"Rate","min":1,"max":100,"defaultValue":25}';
    const item1 = upsertSpatialDeliverableFromLiveOutput({
      outputId: 'out_throttle_1',
      text: chunk1,
      final: false,
    });
    assert.ok(item1?.document);
    assert.equal(emitCount, 1);
    const scopeKey = item1.scopeKey;

    // User interacts mid-stream
    setHi0UiScopeValue(scopeKey, 'rate', 80);

    // 2. Immediate follow-up delta within throttle window appends rawText/rawHi0UiCode without recompiling or spamming emitChange
    const chunk2 = `${chunk1},{"type":"metric","label":"Scaled","expression":"rate * 2"}`;
    const item2 = upsertSpatialDeliverableFromLiveOutput({
      outputId: 'out_throttle_1',
      text: chunk2,
      final: false,
    });
    assert.ok(item2);
    assert.equal(item2.rawText, chunk2);
    assert.match(item2.rawHi0UiCode, /Scaled/);
    assert.strictEqual(item2.document, item1.document, 'Throttled delta should keep previous document until trailing tick');
    assert.equal(emitCount, 1, 'Throttled delta should not emit redundant store updates');

    // 3. Wait for trailing throttle tick to flush compilation
    await new Promise((resolve) => setTimeout(resolve, 95));
    const afterTick = getSpatialDeliverable();
    assert.ok(afterTick?.document);
    assert.notStrictEqual(afterTick.document, item1.document, 'Trailing throttle tick must flush latest document');
    assert.equal(emitCount, 2);
    assert.equal(getHi0UiScopeState(scopeKey).rate, 80, 'Interactive state must survive throttled tick');

    // 4. Another rapid delta followed immediately by final: true flushes synchronously and cancels pending timer
    const chunk3 = `${chunk2},{"type":"text","content":"Intermediate"}`;
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'out_throttle_1',
      text: chunk3,
      final: false,
    });
    const finalText = `${chunk2},{"type":"text","content":"Completed"}]}}\n\`\`\``;
    const finalItem = upsertSpatialDeliverableFromLiveOutput({
      outputId: 'out_throttle_1',
      text: finalText,
      final: true,
    });
    assert.ok(finalItem?.document);
    assert.equal(finalItem.final, true);
    assert.equal(finalItem.streaming, false);
    const emitCountAtFinal = emitCount;
    assert.equal(getHi0UiScopeState(scopeKey).rate, 80, 'Interactive state must survive final flush');

    // Ensure no late timer fires after finalize
    await new Promise((resolve) => setTimeout(resolve, 95));
    assert.equal(emitCount, emitCountAtFinal, 'Pending throttle timer must be cleared on final flush');

    // 5. Dismissing while a throttle timer is pending must cancel the timer and emit no stale updates
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'out_dismiss_cancel',
      text: chunk1,
      final: false,
    });
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'out_dismiss_cancel',
      text: chunk2,
      final: false,
    });
    dismissSpatialDeliverable('out_dismiss_cancel');
    const emitCountAfterDismiss = emitCount;
    await new Promise((resolve) => setTimeout(resolve, 95));
    assert.equal(emitCount, emitCountAfterDismiss, 'Dismiss must cancel pending throttle timer');

    // 6. Aborting an unfinished deliverable must cancel any pending throttle timer
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'out_abort_cancel',
      status: 'synthesizing',
      title: 'Pending Card',
      final: false,
    });
    assert.equal(abortUnfinishedSpatialDeliverable('out_abort_cancel'), true);
    const emitCountAfterAbort = emitCount;
    await new Promise((resolve) => setTimeout(resolve, 95));
    assert.equal(emitCount, emitCountAfterAbort, 'Abort must cancel pending throttle timer');
  } finally {
    unsub();
    resetSpatialDeliverableForTest();
  }
});

async function waitForCondition<T>(
  fn: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 8000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (predicate(val)) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

function readCssPxProp(css: string, selector: string, prop: string): number {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockMatch = css.match(new RegExp(`^${escapedSelector}\\s*\\{([^}]*)\\}`, 'm'));
  assert.ok(blockMatch, `Expected CSS rule for ${selector}`);
  const directMatch = blockMatch[1].match(new RegExp(`\\b${prop}:\\s*(\\d+(?:\\.\\d+)?)px\\s*;`));
  if (directMatch) {
    return Number(directMatch[1]);
  }
  const varFallbackMatch = blockMatch[1].match(
    new RegExp(`\\b${prop}:\\s*var\\(--hi0-desktop-safe-[a-z]+,\\s*(\\d+(?:\\.\\d+)?)px\\)\\s*;`),
  );
  if (varFallbackMatch) {
    return Number(varFallbackMatch[1]);
  }
  const calcVarMatch = blockMatch[1].match(
    new RegExp(
      `\\b${prop}:\\s*calc\\(var\\(--hi0-desktop-safe-[a-z]+,\\s*(\\d+(?:\\.\\d+)?)px\\)\\s*\\+\\s*(\\d+(?:\\.\\d+)?)px\\)\\s*;`,
    ),
  );
  if (calcVarMatch) {
    return Number(calcVarMatch[1]) + Number(calcVarMatch[2]);
  }
  assert.fail(`Expected ${prop}: <N>px (or safe-zone token expression) inside ${selector}`);
}

test('managed-stage.css widget slot coordinates clear .hi0-dwidget-reset-pill, Hi0WorkspaceStrip, and Hi0ShellRail', () => {
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const stageCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-stage.css'),
    'utf8',
  );
  const railCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-shell-rail.css'),
    'utf8',
  );
  const stripCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');

  // Shared safe-zone tokens on .hi0-desktop-root mirror left/right and floating/docked rail clearances
  assert.match(consoleCss, /\.hi0-desktop-root\s*\{[^}]*--hi0-desktop-safe-left:\s*84px;/);
  assert.match(consoleCss, /\.hi0-desktop-root\s*\{[^}]*--hi0-desktop-safe-right:\s*24px;/);
  assert.match(consoleCss, /\.hi0-desktop-root\[data-shell-edge='right'\]\s*\{[^}]*--hi0-desktop-safe-right:\s*84px;/);
  assert.match(
    consoleCss,
    /\.hi0-desktop-root\[data-shell-edge='right'\]\[data-shell-layout='docked'\]\s*\{[^}]*--hi0-desktop-safe-right:\s*70px;/,
  );

  const resetPillTop = readCssPxProp(stageCss, '.hi0-dwidget-reset-pill', 'top');
  const resetPillHeight = readCssPxProp(stageCss, '.hi0-dwidget-reset-pill', 'height');
  const topRightTop = readCssPxProp(stageCss, '.hi0-dwidget-slot--top-right', 'top');
  assert.equal(topRightTop, 86);
  assert.ok(
    topRightTop >= resetPillTop + resetPillHeight + 12,
    `Expected .hi0-dwidget-slot--top-right top (${topRightTop}px) to leave >= 12px gap below .hi0-dwidget-reset-pill (${resetPillTop + resetPillHeight}px)`,
  );

  // Left slots clear Hi0ShellRail (left: 14px + width: 54px + 16px gap = 84px)
  const railLeft = readCssPxProp(railCss, '.hi0-m3-rail', 'left');
  const railWidthMatch = railCss.match(/--hi0-shell-rail-width:\s*(\d+)px/);
  assert.ok(railWidthMatch, 'Expected --hi0-shell-rail-width in hi0-shell-rail.css');
  const railSafeLeft = railLeft + Number(railWidthMatch[1]) + 16;
  const topLeft = readCssPxProp(stageCss, '.hi0-dwidget-slot--top-left', 'left');
  const middleLeft = readCssPxProp(stageCss, '.hi0-dwidget-slot--middle-left', 'left');
  const bottomLeft = readCssPxProp(stageCss, '.hi0-dwidget-slot--bottom-left', 'left');
  assert.equal(topLeft, railSafeLeft);
  assert.equal(middleLeft, railSafeLeft);
  assert.equal(bottomLeft, railSafeLeft);

  // Top-left slot clears Hi0WorkspaceStrip (top: 12px + height: 42px + 16px gap = 70px)
  const stripTop = readCssPxProp(stripCss, '.hi0-workspace-strip-host', 'top');
  const stripHeight = readCssPxProp(stripCss, '.hi0-workspace-strip', 'height');
  const topLeftTop = readCssPxProp(stageCss, '.hi0-dwidget-slot--top-left', 'top');
  assert.equal(topLeftTop, stripTop + stripHeight + 16);

  // Widget headers reserve right-side clearance for two 24px action buttons (52px + 7px inset)
  assert.ok(readCssPxProp(stageCss, '.hi0-dwidget__head-row', 'padding-right') >= 48);
  assert.ok(readCssPxProp(stageCss, '.hi0-dwidget__stat-head', 'padding-right') >= 48);
  assert.ok(readCssPxProp(stageCss, '.hi0-dwidget__title', 'padding-right') >= 48);

  // App.tsx includes companionDrawerOpen in both DesktopWidgetLayer and DesktopWindowsCard receded props
  assert.match(
    appSrc,
    /<DesktopWidgetLayer[\s\S]*?receded=\{\s*[\s\S]*?\bcompanionDrawerOpen\b[\s\S]*?\}/,
    'Expected DesktopWidgetLayer receded prop to include companionDrawerOpen',
  );
  assert.match(
    appSrc,
    /<DesktopWindowsCard[\s\S]*?receded=\{\s*[\s\S]*?\bcompanionDrawerOpen\b[\s\S]*?\}/,
    'Expected DesktopWindowsCard receded prop to include companionDrawerOpen',
  );
});

test('DesktopWidgetLayer observes data-theme switches for tone=auto custom-html widgets while keeping explicit dark/light tones unchanged', async (t) => {
  const { DesktopWidgetLayer } = await import('../src/managed-agent/DesktopWidgetLayer');
  const widgetLayerSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/DesktopWidgetLayer.tsx'),
    'utf8',
  );

  const themeHookSrc = readFileSync(
    resolve(consoleRoot, 'src/lib/use-document-theme.ts'),
    'utf8',
  );

  assert.match(widgetLayerSrc, /useDocumentTheme\(/);
  assert.doesNotMatch(widgetLayerSrc, /new MutationObserver\(/);
  assert.match(themeHookSrc, /new MutationObserver\(/);
  assert.match(themeHookSrc, /attributeFilter:\s*\['data-theme',\s*'data-hi0-theme'\]/);
  assert.match(themeHookSrc, /observer\.disconnect\(\)/);

  // SSR guard: rendering without document/MutationObserver succeeds and respects explicit tones
  const ssrHtml = renderToStaticMarkup(
    React.createElement(DesktopWidgetLayer, {
      widgets: [
        { id: 'auto-w', kind: 'custom-html', slot: 'middle-left', tone: 'auto', html: '<p>Auto</p>', updatedAt: 1 },
        { id: 'dark-w', kind: 'custom-html', slot: 'bottom-left', tone: 'dark', html: '<p>Dark</p>', updatedAt: 1 },
        { id: 'light-w', kind: 'custom-html', slot: 'top-right', tone: 'light', html: '<p>Light</p>', updatedAt: 1 },
      ],
      waylandReady: true,
      openWindowCount: 0,
      outputsCount: 0,
      onRemoveWidget: () => undefined,
      onClearWidgets: () => undefined,
      onLaunchBrowser: () => undefined,
      onLaunchTerminal: () => undefined,
      onOpenOutputs: () => undefined,
      onOpenWallpapers: () => undefined,
      onOpenSettings: () => undefined,
      onOpenAllApps: () => undefined,
      onLaunchAppById: () => undefined,
      onOpenUrl: () => undefined,
    }),
  );
  assert.match(ssrHtml, /data-widget-id="auto-w"[\s\S]*?color:\s*#111318/);
  assert.match(ssrHtml, /data-widget-id="dark-w"[\s\S]*?color:\s*#eaf0f7/);
  assert.match(ssrHtml, /data-widget-id="light-w"[\s\S]*?color:\s*#111318/);

  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available for live MutationObserver verification');
    return;
  }

  const harnessCode = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import '/src/managed-agent/managed-stage.css';
import { DesktopWidgetLayer } from '/src/managed-agent/DesktopWidgetLayer.tsx';

document.documentElement.dataset.theme = 'light';

const noop = () => undefined;
const widgets = [
  { id: 'auto-w', kind: 'custom-html', slot: 'middle-left', tone: 'auto', title: 'Auto Widget', html: '<p>Auto</p>', updatedAt: 1 },
  { id: 'dark-w', kind: 'custom-html', slot: 'bottom-left', tone: 'dark', title: 'Dark Widget', html: '<p>Dark</p>', updatedAt: 1 },
  { id: 'light-w', kind: 'custom-html', slot: 'top-right', tone: 'light', title: 'Light Widget', html: '<p>Light</p>', updatedAt: 1 },
];

createRoot(document.getElementById('root')).render(
  <div style={{ position: 'relative', width: '1280px', height: '800px' }}>
    <DesktopWidgetLayer
      widgets={widgets}
      waylandReady
      openWindowCount={1}
      outputsCount={1}
      onRemoveWidget={noop}
      onClearWidgets={noop}
      onLaunchBrowser={noop}
      onLaunchTerminal={noop}
      onOpenOutputs={noop}
      onOpenWallpapers={noop}
      onOpenSettings={noop}
      onOpenAllApps={noop}
      onLaunchAppById={noop}
      onOpenUrl={noop}
    />
  </div>
);
window.__widgetThemeHarnessReady = true;
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-widget-theme-',
    optimizeDeps: {
      entries: ['src/managed-agent/DesktopWidgetLayer.tsx'],
    },
    plugins: [
      {
        name: 'widget-theme-observer-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__widget_theme_test__.html') {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__widget_theme_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__widget_theme_test__.tsx') return '/__widget_theme_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__widget_theme_test__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: Awaited<ReturnType<typeof launchHeadlessChromium>> | null = null;
  let ws: WebSocket | null = null;

  try {
    const baseUrl = vite.baseUrl;

    chrome = await launchHeadlessChromium({
      chromePath: chromeBin,
      windowSize: '1280,800',
      url: `${baseUrl}/__widget_theme_test__.html`,
      prefix: 'hi0-widget-theme-test-',
    });

    ws = new WebSocket(chrome.pageWebSocketUrl);
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        }
      }
    });
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP connect timeout')), 10_000);
      ws!.addEventListener('open', () => {
        clearTimeout(timer);
        res();
      });
      ws!.addEventListener('error', (err) => {
        clearTimeout(timer);
        rej(new Error(`CDP error: ${String(err)}`));
      });
    });

    const evalInPage = async <T = unknown>(expression: string): Promise<T> => {
      const id = nextId++;
      const res = await new Promise<{
        result?: { value?: T };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>((resP, rejP) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejP(new Error('CDP Runtime.evaluate timeout'));
        }, 10_000);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resP(v as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } });
          },
          reject: (e) => {
            clearTimeout(timer);
            rejP(e);
          },
        });
        ws!.send(
          JSON.stringify({
            id,
            method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error');
      }
      return res.result?.value as T;
    };

    await waitForCondition(
      () => evalInPage<boolean>('Boolean(window.__widgetThemeHarnessReady && document.querySelector("[data-widget-id=auto-w] iframe"))'),
      (ready) => ready === true,
      10_000,
    );

    const readWidgetSrcDocs = () =>
      evalInPage<{ auto: string; dark: string; light: string }>(`(() => ({
        auto: document.querySelector('[data-widget-id="auto-w"] iframe')?.getAttribute('srcdoc') || '',
        dark: document.querySelector('[data-widget-id="dark-w"] iframe')?.getAttribute('srcdoc') || '',
        light: document.querySelector('[data-widget-id="light-w"] iframe')?.getAttribute('srcdoc') || '',
      }))()`);

    // Initial light theme
    const lightDocs = await readWidgetSrcDocs();
    assert.match(lightDocs.auto, /color:\s*#111318/);
    assert.match(lightDocs.dark, /color:\s*#eaf0f7/);
    assert.match(lightDocs.light, /color:\s*#111318/);

    // Live switch to dark theme: only tone="auto" updates
    await evalInPage<void>(`document.documentElement.dataset.theme = 'dark'`);
    const darkDocs = await waitForCondition(
      readWidgetSrcDocs,
      (docs) => /color:\s*#eaf0f7/.test(docs.auto),
      4000,
    );
    assert.match(darkDocs.auto, /color:\s*#eaf0f7/);
    assert.match(darkDocs.auto, /\.muted\s*\{\s*color:\s*#92a2b4;/);
    assert.match(darkDocs.dark, /color:\s*#eaf0f7/);
    assert.match(darkDocs.light, /color:\s*#111318/);

    // Live switch back to light theme: only tone="auto" reverts
    await evalInPage<void>(`document.documentElement.dataset.theme = 'light'`);
    const revertedDocs = await waitForCondition(
      readWidgetSrcDocs,
      (docs) => /color:\s*#111318/.test(docs.auto),
      4000,
    );
    assert.match(revertedDocs.auto, /color:\s*#111318/);
    assert.match(revertedDocs.auto, /\.muted\s*\{\s*color:\s*#525866;/);
    assert.match(revertedDocs.dark, /color:\s*#eaf0f7/);
    assert.match(revertedDocs.light, /color:\s*#111318/);

    // Verify computed slot layout clears reset pill and default left cards without left/right overlap
    const rects = await evalInPage<{
      resetBottom: number;
      topRightTop: number;
      middleLeftLeft: number;
      middleLeftRight: number;
      bottomLeftLeft: number;
      topRightLeft: number;
    }>(`(() => {
      const pill = document.querySelector('.hi0-dwidget-reset-pill').getBoundingClientRect();
      const topRight = document.querySelector('.hi0-dwidget-slot--top-right').getBoundingClientRect();
      const middleLeft = document.querySelector('.hi0-dwidget-slot--middle-left').getBoundingClientRect();
      const bottomLeft = document.querySelector('.hi0-dwidget-slot--bottom-left').getBoundingClientRect();
      return {
        resetBottom: pill.bottom,
        topRightTop: topRight.top,
        middleLeftLeft: middleLeft.left,
        middleLeftRight: middleLeft.right,
        bottomLeftLeft: bottomLeft.left,
        topRightLeft: topRight.left,
      };
    })()`);
    assert.ok(rects.topRightTop >= rects.resetBottom + 12, `Expected top-right (${rects.topRightTop}) >= reset pill bottom (${rects.resetBottom}) + 12`);
    assert.equal(rects.middleLeftLeft, 84);
    assert.equal(rects.bottomLeftLeft, 84);
    assert.ok(rects.middleLeftRight < rects.topRightLeft, `Expected left column right (${rects.middleLeftRight}) < right column left (${rects.topRightLeft})`);
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    chrome?.cleanup();
    await vite.close();
  }
});

test('syncHi0UiScopeDefaults preserves touchedKeys and skips walking unchanged subtrees across streaming chunks', async () => {
  const { setLocale } = await import('../src/i18n');
  const {
    createStreamingHi0UiCompiler,
    getHi0UiScopeState,
    resetHi0UiStateStoreForTest,
    setHi0UiScopeValue,
    syncHi0UiScopeDefaults,
  } = await import('../src/managed-agent/intelligent-ui-compiler');
  const { IntelligentUiRenderer } = await import('../src/managed-agent/IntelligentUiRenderer');

  await setLocale('en', { persist: false, syncStorage: false });
  resetHi0UiStateStoreForTest();

  const fullPayload = JSON.stringify({
    version: 1,
    id: 'scope-cache-test',
    title: 'Scope Cache Regression',
    root: {
      type: 'stack',
      gap: 'md',
      children: [
        {
          type: 'card',
          title: 'Static Completed Card',
          children: [
            { type: 'metric', label: 'Throughput', value: 120, unit: 'ops/s' },
            { type: 'text', content: 'Completed static content' },
          ],
        },
        {
          type: 'slider',
          stateKey: 'workers',
          label: 'Workers',
          min: 1,
          max: 16,
          defaultValue: 4,
        },
        {
          type: 'toggle',
          stateKey: 'autoscale',
          label: 'Auto-scale',
          defaultValue: true,
        },
      ],
    },
  });

  const compiler = createStreamingHi0UiCompiler();
  const scopeKey = 'inline:id:scope-cache-test';

  // Chunk 1: card + slider completed, toggle not yet complete
  const split1 = fullPayload.indexOf('"autoscale"') - 15;
  const compiled1 = compiler.compile(fullPayload.slice(0, split1), { fenceClosed: false });
  assert.equal(compiled1.ok, true);
  const doc1 = compiled1.document!;
  assert.equal(doc1.root.type, 'stack');

  const state1 = syncHi0UiScopeDefaults(scopeKey, doc1);
  assert.equal(state1.workers, 4);
  assert.equal(state1.autoscale, undefined);

  // Calling syncHi0UiScopeDefaults again with the exact same document reference returns the same state object
  assert.equal(syncHi0UiScopeDefaults(scopeKey, doc1), state1);

  // User interacts with the slider -> marks 'workers' as touched
  setHi0UiScopeValue(scopeKey, 'workers', 12);
  assert.equal(getHi0UiScopeState(scopeKey).workers, 12);

  // Instrument the closed static card's `children` getter to verify it is NOT re-walked on chunk 2
  const staticCard = doc1.root.children[0]!;
  assert.equal(staticCard.type, 'card');
  const origChildren = staticCard.children;
  let cardChildrenReads = 0;
  Object.defineProperty(staticCard, 'children', {
    configurable: true,
    enumerable: true,
    get() {
      cardChildrenReads += 1;
      return origChildren;
    },
  });

  try {
    // Chunk 2: toggle arrives while closed card keeps exact object identity
    const compiled2 = compiler.compile(fullPayload, { fenceClosed: true });
    assert.equal(compiled2.ok, true);
    const doc2 = compiled2.document!;
    assert.equal(doc2.root.type, 'stack');
    assert.equal(doc2.root.children[0], staticCard, 'Closed card should keep identical reference');

    const state2 = syncHi0UiScopeDefaults(scopeKey, doc2);
    assert.equal(cardChildrenReads, 0, 'Unchanged closed subtree must not be re-walked by syncHi0UiScopeDefaults');
    assert.equal(state2.workers, 12, 'touchedKeys must preserve user slider edit across streaming chunks');
    assert.equal(state2.autoscale, true, 'Newly streamed toggle default must be merged into scope');
  } finally {
    Object.defineProperty(staticCard, 'children', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: origChildren,
    });
  }

  // Verify memoized IntelligentUiRenderer renders the finalized document cleanly and omits empty suppressed stacks
  const renderedHtml = renderToStaticMarkup(
    React.createElement(IntelligentUiRenderer, {
      document: compiler.compile(fullPayload, { fenceClosed: true }).document!,
      scopeKey,
      surface: 'inline',
      streaming: false,
    }),
  );
  assert.match(renderedHtml, /Static Completed Card/);
  assert.match(renderedHtml, /Auto-scale/);
  assert.match(renderedHtml, /value="12"/);

  const suppressedOnlyDoc = compiler.compile(
    JSON.stringify({
      version: 1,
      id: 'suppressed-only',
      title: 'Canvas Card',
      root: {
        type: 'stack',
        children: [
          { type: 'action-button', label: 'Ask', intent: 'send_prompt', prompt: 'Hi' },
        ],
      },
    }),
    { fenceClosed: true },
  ).document!;
  const canvasHtml = renderToStaticMarkup(
    React.createElement(IntelligentUiRenderer, {
      document: suppressedOnlyDoc,
      scopeKey: 'canvas:suppressed-only',
      surface: 'canvas',
      streaming: false,
    }),
  );
  assert.doesNotMatch(canvasHtml, /hi0-iui__stack/, 'Empty stack containing only suppressed send_prompt buttons must not render');
});

test('Desktop safe-zone tokens clear right rail, top-right controls, and bound 4-item fanned parked stacks in 1280x720', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available for desktop safe-zone geometry verification');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/generated-tokens.css';
import '/src/console.css';
import '/src/managed-agent/hi0-shell-rail.css';
import '/src/managed-agent/managed-stage.css';
import '/src/components/desktop-windows-card.css';
import { I18nProvider } from '/src/i18n';
import { Hi0ShellRail } from '/src/managed-agent/Hi0ShellRail.tsx';
import { DesktopWidgetLayer } from '/src/managed-agent/DesktopWidgetLayer.tsx';
import { DesktopWindowsCard } from '/src/components/DesktopWindowsCard.tsx';

const noop = () => undefined;
const widgets = [
  { id: 'w-tl', kind: 'custom-html', slot: 'top-left', tone: 'light', title: 'Top Left', html: '<p>TL</p>', updatedAt: 1 },
  { id: 'w-ml', kind: 'custom-html', slot: 'middle-left', tone: 'light', title: 'Mid Left', html: '<p>ML</p>', updatedAt: 1 },
  { id: 'w-bl', kind: 'custom-html', slot: 'bottom-left', tone: 'light', title: 'Bot Left', html: '<p>BL</p>', updatedAt: 1 },
  { id: 'w-tr', kind: 'custom-html', slot: 'top-right', tone: 'light', title: 'Top Right', html: '<p>TR</p>', updatedAt: 1 },
  { id: 'w-mr', kind: 'custom-html', slot: 'middle-right', tone: 'light', title: 'Mid Right', html: '<p>MR</p>', updatedAt: 1 },
  { id: 'w-br', kind: 'custom-html', slot: 'bottom-right', tone: 'light', title: 'Bot Right', html: '<p>BR</p>', updatedAt: 1 },
];
const parkedItems = [
  { id: 'win-1', kind: 'browser-tab', title: 'Docs', url: 'https://example.com/1', appId: 'browser' },
  { id: 'win-2', kind: 'browser-tab', title: 'Dashboard', url: 'https://example.com/2', appId: 'browser' },
  { id: 'win-3', kind: 'wayland', title: 'Terminal', appId: 'foot' },
  { id: 'win-4', kind: 'deliverable', title: 'Report', appId: 'deliverable' },
];

function Harness() {
  const [edge, setEdge] = useState('right');
  const [layout, setLayout] = useState('floating');
  const [parked, setParked] = useState(true);
  const [companionOpen, setCompanionOpen] = useState(false);

  window.__setSafeZoneState = (next) => {
    if (next.edge !== undefined) setEdge(next.edge);
    if (next.layout !== undefined) setLayout(next.layout);
    if (next.parked !== undefined) setParked(next.parked);
    if (next.companionOpen !== undefined) setCompanionOpen(next.companionOpen);
    if (next.shell !== undefined) {
      if (next.shell) document.documentElement.setAttribute('data-hi0-shell', next.shell);
      else document.documentElement.removeAttribute('data-hi0-shell');
    }
  };

  return (
    <I18nProvider>
      <div
        className="hi0-desktop-root"
        data-shell-edge={edge}
        data-shell-form="material"
        data-shell-layout={layout}
        data-parked-windows={parked ? 'true' : undefined}
      >
        <Hi0ShellRail
          visible
          shellStyle={{ form: 'material', edge, layout, markers: 'numeral', railWidthPx: 56 }}
          artifactsLibraryOpen={false}
          onToggleArtifactsLibrary={noop}
          onToggleLaunchpad={noop}
          onOpenControlCenter={noop}
        />
        {parked ? (
          <DesktopWindowsCard
            visible
            receded={companionOpen}
            items={parkedItems}
            onRestoreItem={noop}
            onCloseItem={noop}
          />
        ) : null}
        <DesktopWidgetLayer
          widgets={widgets}
          receded={companionOpen}
          waylandReady
          openWindowCount={1}
          outputsCount={1}
          onRemoveWidget={noop}
          onMoveWidgetSlot={noop}
          onClearWidgets={noop}
          onLaunchBrowser={noop}
          onLaunchTerminal={noop}
          onOpenOutputs={noop}
          onOpenWallpapers={noop}
          onOpenSettings={noop}
          onOpenAllApps={noop}
          onLaunchAppById={noop}
          onOpenUrl={noop}
        />
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
window.__safeZoneHarnessReady = true;
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-safe-zone-',
    optimizeDeps: {
      entries: [
        'src/managed-agent/DesktopWidgetLayer.tsx',
        'src/managed-agent/Hi0ShellRail.tsx',
        'src/components/DesktopWindowsCard.tsx',
      ],
    },
    plugins: [
      {
        name: 'safe-zone-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__safe_zone_test__.html') {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__safe_zone_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__safe_zone_test__.tsx') return '/__safe_zone_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__safe_zone_test__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: Awaited<ReturnType<typeof launchHeadlessChromium>> | null = null;
  let ws: WebSocket | null = null;

  try {
    chrome = await launchHeadlessChromium({
      chromePath: chromeBin,
      windowSize: '1280,720',
      url: `${vite.baseUrl}/__safe_zone_test__.html`,
      prefix: 'hi0-safe-zone-test-',
    });

    ws = new WebSocket(chrome.pageWebSocketUrl);
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        }
      }
    });
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP connect timeout')), 10_000);
      ws!.addEventListener('open', () => {
        clearTimeout(timer);
        res();
      });
      ws!.addEventListener('error', (err) => {
        clearTimeout(timer);
        rej(new Error(`CDP error: ${String(err)}`));
      });
    });

    const evalInPage = async <T = unknown>(expression: string): Promise<T> => {
      const id = nextId++;
      const res = await new Promise<{
        result?: { value?: T };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>((resP, rejP) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejP(new Error('CDP Runtime.evaluate timeout'));
        }, 10_000);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resP(v as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } });
          },
          reject: (e) => {
            clearTimeout(timer);
            rejP(e);
          },
        });
        ws!.send(
          JSON.stringify({
            id,
            method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error');
      }
      return res.result?.value as T;
    };

    const waitForReady = async (check: () => Promise<boolean>) => {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error('Timed out waiting for safe-zone harness');
    };

    // Set exact 1280x720 CSS viewport regardless of headless browser chrome height
    await new Promise<void>((resP, rejP) => {
      const id = nextId++;
      pending.set(id, { resolve: () => resP(), reject: rejP });
      ws!.send(
        JSON.stringify({
          id,
          method: 'Emulation.setDeviceMetricsOverride',
          params: { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false },
        }),
      );
    });

    await waitForReady(() =>
      evalInPage<boolean>(
        'Boolean(window.__safeZoneHarnessReady && document.querySelector(".hi0-desktop-windows-card__close") && document.querySelector(".hi0-m3-rail"))',
      ),
    );

    const measureLayout = () =>
      evalInPage<{
        rail: { left: number; right: number; top: number; bottom: number };
        card: { left: number; right: number; top: number; bottom: number };
        closeBtn: { left: number; right: number; top: number; bottom: number };
        resetPill: { left: number; right: number; top: number; bottom: number };
        topRight: { left: number; right: number; top: number; bottom: number };
        middleRight: { left: number; right: number; top: number; bottom: number };
        bottomRight: { left: number; right: number; top: number; bottom: number };
        topLeft: { left: number; right: number; top: number; bottom: number };
      }>(`(() => {
        const box = (sel) => {
          const r = document.querySelector(sel).getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        };
        return {
          rail: box('.hi0-m3-rail'),
          card: box('.hi0-desktop-windows-card'),
          closeBtn: box('.hi0-desktop-windows-card__close'),
          resetPill: box('.hi0-dwidget-reset-pill'),
          topRight: box('.hi0-dwidget-slot--top-right'),
          middleRight: box('.hi0-dwidget-slot--middle-right'),
          bottomRight: box('.hi0-dwidget-slot--bottom-right'),
          topLeft: box('.hi0-dwidget-slot--top-left'),
        };
      })()`);

    // 1. Right-edge floating rail clears parked windows, close button, reset pill, and right-side widgets
    await new Promise((r) => setTimeout(r, 260));
    const rightFloating = await measureLayout();
    assert.ok(rightFloating.card.right < rightFloating.rail.left, `Expected card.right (${rightFloating.card.right}) < rail.left (${rightFloating.rail.left})`);
    assert.ok(rightFloating.closeBtn.right < rightFloating.rail.left, `Expected closeBtn.right (${rightFloating.closeBtn.right}) < rail.left (${rightFloating.rail.left})`);
    assert.ok(rightFloating.topRight.right < rightFloating.rail.left, `Expected topRight.right (${rightFloating.topRight.right}) < rail.left (${rightFloating.rail.left})`);
    assert.ok(rightFloating.middleRight.right < rightFloating.rail.left, `Expected middleRight.right (${rightFloating.middleRight.right}) < rail.left (${rightFloating.rail.left})`);
    assert.ok(rightFloating.bottomRight.right < rightFloating.rail.left, `Expected bottomRight.right (${rightFloating.bottomRight.right}) < rail.left (${rightFloating.rail.left})`);
    assert.ok(rightFloating.resetPill.right < rightFloating.card.left, `Expected resetPill.right (${rightFloating.resetPill.right}) < card.left (${rightFloating.card.left})`);
    assert.ok(rightFloating.topRight.top >= rightFloating.card.bottom, `Expected topRight.top (${rightFloating.topRight.top}) >= card.bottom (${rightFloating.card.bottom})`);

    // 2. Right-edge docked rail also clears parked windows, close button, reset pill, and right-side widgets
    await evalInPage<void>(`window.__setSafeZoneState({ edge: 'right', layout: 'docked', parked: true })`);
    await new Promise((r) => setTimeout(r, 260));
    const rightDocked = await measureLayout();
    assert.ok(rightDocked.card.right < rightDocked.rail.left, `Expected docked card.right (${rightDocked.card.right}) < rail.left (${rightDocked.rail.left})`);
    assert.ok(rightDocked.closeBtn.right < rightDocked.rail.left, `Expected docked closeBtn.right (${rightDocked.closeBtn.right}) < rail.left (${rightDocked.rail.left})`);
    assert.ok(rightDocked.topRight.right < rightDocked.rail.left, `Expected docked topRight.right (${rightDocked.topRight.right}) < rail.left (${rightDocked.rail.left})`);
    assert.ok(rightDocked.resetPill.right < rightDocked.card.left, `Expected docked resetPill.right (${rightDocked.resetPill.right}) < card.left (${rightDocked.card.left})`);
    assert.ok(rightDocked.topRight.top >= rightDocked.card.bottom, `Expected docked topRight.top (${rightDocked.topRight.top}) >= card.bottom (${rightDocked.card.bottom})`);

    // 3. Fanned 4-item stack at 1280x720 stays inside viewport and scrolls to all 4 cards (macOS/Web 0px and Windows 36px)
    const verifyFannedScroll = async (shell: '' | 'windows') => {
      await evalInPage<void>(`window.__setSafeZoneState({ edge: 'left', layout: 'floating', parked: true, shell: ${JSON.stringify(shell)} })`);
      await new Promise((r) => setTimeout(r, 260));
      const metrics = await evalInPage<{
        viewportHeight: number;
        fanned: string | null;
        maxHeight: string;
        styleHeight: string;
        listBottom: number;
        clientHeight: number;
        scrollHeight: number;
        firstCardWidth: number;
        firstCardHeight: number;
        lastCardBottomAfterScroll: number;
        scrollTopAfterCollapse: number;
      }>(`(async () => {
        const card = document.querySelector('.hi0-desktop-windows-card');
        const list = document.querySelector('.hi0-desktop-windows-card__list');
        const firstBtn = card.querySelector('.hi0-desktop-windows-card__restore');
        firstBtn.focus();
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && (card.getAttribute('data-fanned') !== 'true' || list.scrollHeight < 686)) {
          await new Promise((r) => setTimeout(r, 40));
        }
        const listRect = list.getBoundingClientRect();
        const clientHeight = list.clientHeight;
        const scrollHeight = list.scrollHeight;
        const wins = Array.from(card.querySelectorAll('.hi0-desktop-windows-card__win'));
        const firstRect = wins[0].getBoundingClientRect();
        list.scrollTop = list.scrollHeight;
        await new Promise((r) => setTimeout(r, 60));
        const lastRect = wins[wins.length - 1].getBoundingClientRect();
        const fannedNow = card.getAttribute('data-fanned');
        const maxHeight = getComputedStyle(list).maxHeight;
        const styleHeight = list.style.height;
        firstBtn.blur();
        await new Promise((r) => setTimeout(r, 80));
        return {
          viewportHeight: window.innerHeight,
          fanned: fannedNow,
          maxHeight,
          styleHeight,
          listBottom: Math.round(listRect.bottom),
          clientHeight,
          scrollHeight,
          firstCardWidth: Math.round(firstRect.width),
          firstCardHeight: Math.round(firstRect.height),
          lastCardBottomAfterScroll: Math.round(lastRect.bottom),
          scrollTopAfterCollapse: list.scrollTop,
        };
      })()`);
      assert.ok(metrics.listBottom <= metrics.viewportHeight, `Expected fanned listBottom (${metrics.listBottom}) <= viewport (${metrics.viewportHeight}) for shell=${shell || 'macos'} (${JSON.stringify(metrics)})`);
      assert.ok(metrics.scrollHeight > metrics.clientHeight, `Expected fanned list scrollHeight (${metrics.scrollHeight}) > clientHeight (${metrics.clientHeight}) for shell=${shell || 'macos'} (${JSON.stringify(metrics)})`);
      assert.equal(metrics.firstCardWidth, 244, 'Expected miniature width to stay exact 244px');
      assert.equal(metrics.firstCardHeight, 164, 'Expected miniature height to stay exact 164px');
      assert.ok(metrics.lastCardBottomAfterScroll <= metrics.listBottom + 2, `Expected 4th card bottom (${metrics.lastCardBottomAfterScroll}) <= listBottom (${metrics.listBottom}) after scrolling`);
      assert.equal(metrics.scrollTopAfterCollapse, 0, 'Expected scrollTop to reset to 0 on collapse');
    };

    await verifyFannedScroll('');
    await verifyFannedScroll('windows');

    // 4. Opening companion drawer recedes and sets inert on DesktopWindowsCard
    await evalInPage<void>(`window.__setSafeZoneState({ companionOpen: true })`);
    await new Promise((r) => setTimeout(r, 80));
    const recededState = await evalInPage<{ receded: string | null; inert: boolean }>(`(() => {
      const card = document.querySelector('.hi0-desktop-windows-card');
      return { receded: card.getAttribute('data-receded'), inert: card.hasAttribute('inert') };
    })()`);
    assert.equal(recededState.receded, 'true');
    assert.equal(recededState.inert, true);
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    chrome?.cleanup();
    await vite.close();
  }
});

