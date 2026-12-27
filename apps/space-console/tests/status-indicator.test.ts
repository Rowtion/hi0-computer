import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ManagedSessionSummary } from '../src/managed-agent/types';
import type { LiveWorkspaceOutput } from '../src/types/activity';
import type { StatusIndicatorKind, StatusIndicatorProps } from '../src/ui';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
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
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('StatusIndicator exports from src/ui with distinct SVG shapes and SR/decorative modes', async () => {
  const { StatusIndicator } = await import('../src/ui');
  assert.equal(typeof StatusIndicator, 'function');

  const taskKinds: readonly StatusIndicatorKind[] = ['running', 'error', 'delivered', 'idle'];
  const toastKinds: readonly StatusIndicatorKind[] = ['info', 'success', 'warning'];

  const expectedShapes: Record<StatusIndicatorKind, string> = {
    idle: 'ring',
    delivered: 'filled-check',
    running: 'spinner',
    error: 'triangle-alert',
    info: 'circled-info',
    success: 'circled-check',
    warning: 'triangle-alert',
  };

  const taskShapes = new Set<string>();
  for (const kind of taskKinds) {
    const props: StatusIndicatorProps = { kind, label: `Status: ${kind}` };
    const html = renderToStaticMarkup(React.createElement(StatusIndicator, props));
    const shapeMatch = html.match(/data-shape="([^"]+)"/);
    assert.ok(shapeMatch, `Expected data-shape on SVG for ${kind}`);
    assert.equal(shapeMatch[1], expectedShapes[kind]);
    taskShapes.add(shapeMatch[1]);
    assert.match(html, new RegExp(`data-status-kind="${kind}"`));
    assert.match(html, /<svg\b[^>]*aria-hidden="true"/);
    assert.match(html, new RegExp(`<span class="hi0-sr-only">Status: ${kind}</span>`));
  }
  assert.equal(taskShapes.size, 4, 'All 4 task statuses must map to distinct SVG shapes');

  const toastShapes = new Set<string>();
  for (const kind of toastKinds) {
    const html = renderToStaticMarkup(
      React.createElement(StatusIndicator, { kind, label: `Severity: ${kind}` }),
    );
    const shapeMatch = html.match(/data-shape="([^"]+)"/);
    assert.ok(shapeMatch, `Expected data-shape on SVG for ${kind}`);
    assert.equal(shapeMatch[1], expectedShapes[kind]);
    toastShapes.add(shapeMatch[1]);
    assert.match(html, new RegExp(`<span class="hi0-sr-only">Severity: ${kind}</span>`));
  }
  assert.equal(toastShapes.size, 3, 'All 3 toast tones must map to distinct SVG shapes');

  // Decorative mode hides the indicator from assistive technology with zero SR text
  const decorativeHtml = renderToStaticMarkup(
    React.createElement(StatusIndicator, {
      kind: 'running',
      label: 'Running',
      decorative: true,
      className: 'custom-status',
    }),
  );
  assert.match(decorativeHtml, /aria-hidden="true"/);
  assert.match(decorativeHtml, /class="hi0-status-indicator custom-status"/);
  assert.match(decorativeHtml, /data-shape="spinner"/);
  assert.doesNotMatch(decorativeHtml, /hi0-sr-only/);
  assert.doesNotMatch(decorativeHtml, />Running</);
});

test('DesktopToastLayer renders distinct SVG shapes and localized SR severity prefixes inside aria-live="polite"', async () => {
  const { setLocale, getLocale, DEFAULT_LOCALE } = await import('../src/i18n');
  const { DesktopToastLayer } = await import('../src/agent-island/DesktopToastLayer');

  const originalLocale = getLocale();
  try {
    const toasts = [
      { id: 't-info', title: 'Workspace synced', body: 'All files up to date', tone: 'info' as const },
      { id: 't-success', title: 'Build finished', tone: 'success' as const },
      { id: 't-warn', title: 'Disk space low', tone: 'warning' as const },
    ];

    for (const [locale, expectedLabels] of [
      ['en', { info: 'Info', success: 'Success', warning: 'Warning' }],
      ['zh-Hans', { info: '提示', success: '成功', warning: '警告' }],
    ] as const) {
      await setLocale(locale, { persist: false, syncStorage: false });
      const html = renderToStaticMarkup(
        React.createElement(DesktopToastLayer, {
          toasts,
          onDismissToast: () => undefined,
        }),
      );

      assert.match(html, /aria-live="polite"/);
      assert.match(html, /data-shape="circled-info"/);
      assert.match(html, /data-shape="circled-check"/);
      assert.match(html, /data-shape="triangle-alert"/);

      // Localized severity label appears inside the polite live region before toast.title
      for (const toast of toasts) {
        const srLabel = expectedLabels[toast.tone];
        const srIdx = html.indexOf(`<span class="hi0-sr-only">${srLabel}</span>`);
        const titleIdx = html.indexOf(toast.title);
        assert.ok(srIdx !== -1, `Missing SR severity "${srLabel}" for ${locale}/${toast.tone}`);
        assert.ok(titleIdx > srIdx, `SR severity "${srLabel}" must precede "${toast.title}"`);
      }

      // Dismiss button remains intact with aria-label
      assert.match(html, /class="[^"]*hi0-di-micro-btn[^"]*"[^>]*aria-label="[^"]+"/);
    }
  } finally {
    await setLocale(originalLocale || DEFAULT_LOCALE, { persist: false, syncStorage: false });
  }
});

test('DesktopEntryLayer exposes title + localized status in aria-label and renders decorative StatusIndicator for all 4 task states', async () => {
  const { setLocale, getLocale, DEFAULT_LOCALE } = await import('../src/i18n');
  const { DesktopEntryLayer } = await import('../src/managed-agent/DesktopEntryLayer');

  const originalLocale = getLocale();
  try {
    const sessions: ManagedSessionSummary[] = [
      {
        id: 'sess_running',
        agentId: 'default',
        title: 'Compile report',
        status: 'running',
        provider: 'gemini',
        model: 'auto',
        createdAt: 4000,
        updatedAt: 4000,
      },
      {
        id: 'sess_error',
        agentId: 'default',
        title: 'Deploy staging',
        status: 'error',
        provider: 'gemini',
        model: 'auto',
        createdAt: 3000,
        updatedAt: 3000,
      },
      {
        id: 'sess_delivered',
        agentId: 'default',
        title: 'Export chart',
        status: 'idle',
        provider: 'gemini',
        model: 'auto',
        createdAt: 2000,
        updatedAt: 2000,
      },
    ];
    const outputs: LiveWorkspaceOutput[] = [
      {
        path: 'out/chart.png',
        name: 'chart.png',
        title: 'Export chart',
        area: 'out',
        size: 12000,
        mtimeMs: 2000,
        isDirectory: false,
        sessionId: 'sess_delivered',
      },
    ];

    const idleSessions: ManagedSessionSummary[] = [
      {
        id: 'sess_idle',
        agentId: 'default',
        title: 'Draft architecture notes',
        status: 'idle',
        provider: 'gemini',
        model: 'auto',
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];

    for (const [locale, expected] of [
      [
        'en',
        {
          running: 'Open task: Compile report (Running)',
          error: 'Open task: Deploy staging (Error)',
          delivered: 'Open task: Export chart (Delivered)',
          idle: 'Open task: Draft architecture notes (Idle)',
        },
      ],
      [
        'zh-Hans',
        {
          running: '查看任务详情：Compile report（运行中）',
          error: '查看任务详情：Deploy staging（异常）',
          delivered: '查看任务详情：Export chart（已交付）',
          idle: '查看任务详情：Draft architecture notes（空闲）',
        },
      ],
    ] as const) {
      await setLocale(locale, { persist: false, syncStorage: false });

      const html = renderToStaticMarkup(
        React.createElement(DesktopEntryLayer, {
          visible: true,
          wallpaperTone: 'dark',
          sessions,
          outputs,
          unseenOutputsCount: 0,
          apps: [],
          onOpenTaskHistory: () => undefined,
          onOpenLaunchpad: () => undefined,
        }),
      );

      assert.ok(html.includes(`aria-label="${expected.running}"`), `Missing running aria-label for ${locale}`);
      assert.ok(html.includes(`aria-label="${expected.error}"`), `Missing error aria-label for ${locale}`);
      assert.ok(html.includes(`aria-label="${expected.delivered}"`), `Missing delivered aria-label for ${locale}`);
      assert.match(html, /data-shape="spinner"/);
      assert.match(html, /data-shape="triangle-alert"/);
      assert.match(html, /data-shape="filled-check"/);

      // Decorative StatusIndicator avoids duplicate SR text inside .hi0-dcard__task-main buttons
      const taskMainButtons = [...html.matchAll(/<button[^>]*class="hi0-dcard__task-main"[^>]*>([\s\S]*?)<\/button>/g)];
      assert.equal(taskMainButtons.length, 3);
      for (const [, inner] of taskMainButtons) {
        assert.doesNotMatch(inner, /hi0-sr-only/, 'DesktopEntryLayer task button must not duplicate status via sr-only');
        assert.match(inner, /class="hi0-status-indicator hi0-dcard__task-dot"[^>]*aria-hidden="true"/);
      }

      const idleHtml = renderToStaticMarkup(
        React.createElement(DesktopEntryLayer, {
          visible: true,
          wallpaperTone: 'light',
          sessions: idleSessions,
          outputs: [],
          unseenOutputsCount: 0,
          apps: [],
          onOpenTaskHistory: () => undefined,
          onOpenLaunchpad: () => undefined,
        }),
      );
      assert.ok(idleHtml.includes(`aria-label="${expected.idle}"`), `Missing idle aria-label for ${locale}`);
      assert.match(idleHtml, /data-shape="ring"/);
    }
  } finally {
    await setLocale(originalLocale || DEFAULT_LOCALE, { persist: false, syncStorage: false });
  }
});

test('Hi0ActivityApp adopts StatusIndicator with localized status in both expanded and collapsed rail modes', () => {
  const src = readFileSync(resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'), 'utf8');

  // Task row wrapper must not hide StatusIndicator with aria-hidden="true"
  assert.doesNotMatch(src, /className="hi0-act-task-row__dot-wrap"\s+aria-hidden="true"/);
  assert.match(src, /<span className="hi0-act-task-row__dot-wrap">/);

  // Task row uses StatusIndicator with decorative={railCollapsed} to avoid duplicate speech
  assert.match(
    src,
    /<StatusIndicator[\s\S]{0,260}kind=\{statusKey\}[\s\S]{0,260}label=\{statusLabel\}[\s\S]{0,260}decorative=\{railCollapsed\}[\s\S]{0,260}className="hi0-act-task-row__dot"/,
  );

  // Collapsed rail sets explicit aria-label with both title and localized status
  assert.match(
    src,
    /aria-label=\{\s*railCollapsed\s*\?\s*t\('activity\.historyPanel\.openTaskAria',\s*\{\s*title:\s*displayTitle,\s*status:\s*statusLabel,?\s*\}\)\s*:\s*undefined\s*\}/,
  );

  // All four task status i18n keys are wired
  assert.match(src, /'activity\.taskStatus\.running'/);
  assert.match(src, /'activity\.taskStatus\.error'/);
  assert.match(src, /'activity\.taskStatus\.delivered'/);
  assert.match(src, /'activity\.taskStatus\.idle'/);
});

test('StatusIndicator CSS enforces reduced-motion, forced-colors, and >= 3:1 non-text contrast in light and dark themes', async () => {
  const checkScriptUrl = pathToFileURL(
    resolve(consoleRoot, '../../packages/design-system/scripts/check-design-system.mjs'),
  ).href;
  const { contrastRatio } = (await import(checkScriptUrl)) as {
    contrastRatio: (a: string, b: string, backdrop?: string | null) => number;
  };

  const arcCss = readFileSync(resolve(consoleRoot, 'src/ui/arc.css'), 'utf8');
  assert.match(arcCss, /@keyframes\s+hi0-status-spin/);
  assert.match(arcCss, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)[\s\S]*?animation:\s*none/);
  assert.match(arcCss, /@media\s*\(\s*forced-colors:\s*active\s*\)[\s\S]*?color:\s*CanvasText/);
  assert.match(arcCss, /@media\s*\(\s*forced-colors:\s*active\s*\)[\s\S]*?stroke:\s*Canvas/);

  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/generated-tokens.css'), 'utf8');
  const parseTokens = (block: string) => {
    const map: Record<string, string> = {};
    for (const m of block.matchAll(/(--hi0-[a-z-]+):\s*([^;]+);/g)) {
      map[m[1]] = m[2].trim();
    }
    return map;
  };
  const lightBlock = tokensCss.match(/:root\[data-theme="light"\][\s\S]*?\{([\s\S]*?)\n\}/);
  const darkBlock = tokensCss.match(/:root\[data-theme="dark"\][\s\S]*?\{([\s\S]*?)\n\}/);
  assert.ok(lightBlock && darkBlock);

  for (const [themeName, tokens] of [
    ['light', parseTokens(lightBlock[1])],
    ['dark', parseTokens(darkBlock[1])],
  ] as const) {
    const pairs: ReadonlyArray<[string, string, string]> = [
      ['idle on sidebar', tokens['--hi0-ink-tertiary'], tokens['--hi0-sidebar']],
      ['delivered on sidebar', tokens['--hi0-accent-text'], tokens['--hi0-sidebar']],
      ['running on sidebar', tokens['--hi0-success'], tokens['--hi0-sidebar']],
      ['error on sidebar', tokens['--hi0-danger'], tokens['--hi0-sidebar']],
      ['idle on sunken', tokens['--hi0-ink-tertiary'], tokens['--hi0-sunken']],
      ['delivered on sunken', tokens['--hi0-accent-text'], tokens['--hi0-sunken']],
      ['running on sunken', tokens['--hi0-success'], tokens['--hi0-sunken']],
      ['error on sunken', tokens['--hi0-danger'], tokens['--hi0-sunken']],
    ];
    for (const [label, fg, bg] of pairs) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= 3.0,
        `${themeName} ${label} (${fg} on ${bg}) must meet >= 3.0:1 non-text contrast, got ${ratio.toFixed(2)}:1`,
      );
    }
  }

  // Dark glass desktop card & dark toast colors against dark surface (#0f172a)
  for (const [label, fg] of [
    ['dark card idle', '#f4f8ff'],
    ['dark card delivered', '#60a5fa'],
    ['dark card running', '#4ade80'],
    ['dark card error', '#f87171'],
    ['dark toast info', '#60a5fa'],
    ['dark toast success', '#34d399'],
    ['dark toast warning', '#fbbf24'],
  ] as const) {
    const ratio = contrastRatio(fg, '#0f172a');
    assert.ok(
      ratio >= 3.0,
      `${label} (${fg} on #0f172a) must meet >= 3.0:1 non-text contrast, got ${ratio.toFixed(2)}:1`,
    );
  }
});
