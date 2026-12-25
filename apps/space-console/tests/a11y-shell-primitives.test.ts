import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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

test('src/ui exports VisuallyHidden, StatusBadge, ToggleButton, and ResourceMeter with proper ARIA semantics', async () => {
  const ui = await import('../src/ui');
  assert.equal(typeof ui.VisuallyHidden, 'function');
  assert.equal(typeof ui.StatusBadge, 'function');
  assert.equal(typeof ui.ToggleButton, 'function');
  assert.equal(typeof ui.ResourceMeter, 'function');

  const srH1 = renderToStaticMarkup(
    React.createElement(ui.VisuallyHidden, { as: 'h1' }, 'Hi0 Computer Desktop'),
  );
  assert.match(srH1, /^<h1 class="hi0-sr-only">Hi0 Computer Desktop<\/h1>$/);

  const badgeHtml = renderToStaticMarkup(
    React.createElement(
      ui.StatusBadge,
      { className: 'hi0-dock__badge', label: '1 update available' },
      '1',
    ),
  );
  assert.match(badgeHtml, /class="hi0-dock__badge"/);
  assert.match(badgeHtml, /<span aria-hidden="true">1<\/span>/);
  assert.match(badgeHtml, /<span class="hi0-sr-only">1 update available<\/span>/);

  const pressedBtn = renderToStaticMarkup(
    React.createElement(ui.ToggleButton, { pressed: true, className: 'chip' }, 'Active'),
  );
  assert.match(pressedBtn, /type="button"/);
  assert.match(pressedBtn, /aria-pressed="true"/);

  const unpressedBtn = renderToStaticMarkup(
    React.createElement(ui.ToggleButton, { pressed: false, className: 'chip' }, 'Inactive'),
  );
  assert.match(unpressedBtn, /aria-pressed="false"/);

  const normalMeter = renderToStaticMarkup(
    React.createElement(ui.ResourceMeter, {
      label: 'Memory Usage',
      value: 55,
      warn: false,
      warningText: 'Warning: high usage',
    }),
  );
  assert.match(normalMeter, /role="meter"/);
  assert.match(normalMeter, /aria-label="Memory Usage"/);
  assert.match(normalMeter, /aria-valuemin="0"/);
  assert.match(normalMeter, /aria-valuemax="100"/);
  assert.match(normalMeter, /aria-valuenow="55"/);
  assert.match(normalMeter, /aria-valuetext="55%"/);
  assert.doesNotMatch(normalMeter, /Warning: high usage/);

  const warnMeter = renderToStaticMarkup(
    React.createElement(ui.ResourceMeter, {
      label: 'Memory Usage',
      value: 85,
      warn: true,
      warningText: 'Warning: high usage',
      valueText: '6.80 / 8.00 GB (85%)',
    }),
  );
  assert.match(warnMeter, /role="meter"/);
  assert.match(warnMeter, /aria-valuenow="85"/);
  assert.match(warnMeter, /aria-valuetext="6\.80 \/ 8\.00 GB \(85%\) — Warning: high usage"/);
  assert.match(warnMeter, /data-warn="true"/);
  assert.match(warnMeter, /class="hi0-resource-meter__warning"[^>]*>Warning: high usage<\/span>/);
});

test('formatShellTitle and setDocumentTitle produce context-specific titles', async () => {
  const { formatShellTitle, setDocumentTitle, SHELL_TITLE_BRAND } = await import(
    '../src/lib/use-document-title'
  );
  assert.equal(formatShellTitle(''), SHELL_TITLE_BRAND);
  assert.equal(formatShellTitle(null), SHELL_TITLE_BRAND);
  assert.equal(formatShellTitle(SHELL_TITLE_BRAND), SHELL_TITLE_BRAND);
  assert.equal(formatShellTitle('Desktop'), 'Desktop — Hi0 Computer');
  assert.equal(formatShellTitle('Set Up'), 'Set Up — Hi0 Computer');
  assert.equal(setDocumentTitle('Settings'), 'Settings — Hi0 Computer');
});

test('AppErrorBoundary renders skip link, main landmark, and h1 in both reloading and error states', async () => {
  const { AppErrorBoundary } = await import('../src/components/AppErrorBoundary');

  const reloadingInst = new AppErrorBoundary({ children: null });
  reloadingInst.state = {
    hasError: true,
    reloading: true,
    isStaleChunk: true,
    errorMessage: '',
    errorStack: '',
    componentStack: '',
    copied: false,
    retryNonce: 0,
  };
  const reloadingHtml = renderToStaticMarkup(reloadingInst.render() as React.ReactElement);
  assert.match(reloadingHtml, /class="hi0-skip-link"/);
  assert.match(reloadingHtml, /<main id="hi0-main-content" tabIndex="-1"/i);
  assert.match(reloadingHtml, /<h1\b[^>]*>.*(?:Refreshing interface|正在更新界面).*<\/h1>/);

  const errorInst = new AppErrorBoundary({ children: null });
  errorInst.state = {
    hasError: true,
    reloading: false,
    isStaleChunk: false,
    errorMessage: 'Boom',
    errorStack: '',
    componentStack: '',
    copied: false,
    retryNonce: 0,
  };
  const errorHtml = renderToStaticMarkup(errorInst.render() as React.ReactElement);
  assert.match(errorHtml, /class="hi0-skip-link"/);
  assert.match(errorHtml, /<main id="hi0-main-content" tabIndex="-1"/i);
  assert.match(errorHtml, /role="alert"/);
  assert.match(errorHtml, /<h1\b[^>]*>.*(?:Something went wrong|界面遇到意外错误).*<\/h1>/);
});

test('DockOutputsStack exposes unseen count via button aria-label and StatusBadge', async () => {
  const { DockOutputsStack } = await import('../src/components/DockOutputsStack');
  const html = renderToStaticMarkup(
    React.createElement(DockOutputsStack, {
      windowOpen: false,
      outputs: [],
      unseenCount: 3,
      onToggleOutputs: () => undefined,
    }),
  );
  assert.match(html, /aria-label="[^"]*3[^"]*"/);
  assert.match(html, /class="hi0-dock-stack-badge"/);
  assert.match(html, /<span class="hi0-sr-only">[^<]*3[^<]*<\/span>/);
  assert.doesNotMatch(html, /class="hi0-dock-stack-badge"[^>]*aria-hidden="true"/);
});

test('renderMarkdownDocument exposes task completion state to assistive technology', async () => {
  const { renderMarkdownDocument } = await import('../src/native-apps/editor-render');
  const blocks = renderMarkdownDocument('- [x] Ship landmarks\n- [ ] Write walkthrough');
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null, ...blocks));
  assert.match(html, /data-checked="true"[^>]*class="hi0-md-checkbox"|class="hi0-md-checkbox"[^>]*data-checked="true"/);
  assert.match(html, /data-checked="false"[^>]*class="hi0-md-checkbox"|class="hi0-md-checkbox"[^>]*data-checked="false"/);
  assert.doesNotMatch(html, /class="hi0-md-checkbox"[^>]*aria-hidden="true"/);
  assert.match(html, /class="hi0-sr-only">.*(?:Completed task|已完成任务)<\/span>/);
  assert.match(html, /class="hi0-sr-only">.*(?:Incomplete task|未完成任务)<\/span>/);
});

test('DesktopToastLayer assigns role="region" to toast tray and AgentActivityDrawer assigns aria-pressed to user filter chips', async () => {
  const { AgentActivityDrawer, DesktopToastLayer } = await import('../src/agent-island');
  const toastHtml = renderToStaticMarkup(
    React.createElement(DesktopToastLayer, {
      toasts: [],
    }),
  );
  assert.match(toastHtml, /class="[^"]*\bhi0-di-toast-tray\b[^"]*"[^>]*role="region"/);

  const now = Date.now();
  const html = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: true,
      onOpenChange: () => undefined,
      controlState: 'HUMAN_TAKEOVER',
      entries: [
        {
          actionId: '1',
          userId: 'claude-code',
          client: 'claude-code',
          tier: 'T1',
          tool: 'hi0_execute',
          summary: 'Step 1',
          status: 'ok',
          startedAt: now - 2000,
          outputTail: '',
        },
        {
          actionId: '2',
          userId: 'codex',
          client: 'codex',
          tier: 'T1',
          tool: 'hi0_execute',
          summary: 'Step 2',
          status: 'ok',
          startedAt: now - 1000,
          outputTail: '',
        },
      ],
      recentOutputs: [],
      recentClientCount: 2,
      mcpClientsLoaded: true,
      connectedAgentCount: 2,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.doesNotMatch(html, /hi0-di-toast-tray/);
  assert.match(html, /aria-pressed="true"[^>]*class="hi0-runcard__chip"/);
  assert.match(html, /aria-pressed="false"[^>]*class="hi0-runcard__chip hi0-runcard__chip--user"/);
});

test('Shell and feature modules adopt semantic landmarks, roles, and shared primitives', () => {
  const wlandSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.match(wlandSrc, /className="hi0-wland-canvas-host"[\s\S]{0,120}role="region"/);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /useDocumentTitle\(/);
  assert.match(appSrc, /className="hi0-skip-link"/);
  assert.match(appSrc, /<main id="hi0-main-content" className="hi0-hub-offline"/);
  assert.match(appSrc, /<VisuallyHidden as="h1">/);
  assert.match(appSrc, /<StatusBadge[\s\S]{0,120}className="hi0-dock__badge"/);

  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  assert.match(settingsSrc, /<SegmentedControl[\s\S]{0,160}label=\{t\('settings\.general\.language'\)\}/);

  const wallpaperSrc = readFileSync(resolve(consoleRoot, 'src/settings/WallpaperSettingsSection.tsx'), 'utf8');
  assert.match(wallpaperSrc, /<ToggleButton[\s\S]{0,120}pressed=\{activeKey === 'custom'\}/);
  assert.match(wallpaperSrc, /<ToggleButton[\s\S]{0,120}pressed=\{isSelected\}/);

  const activitySrc = readFileSync(resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'), 'utf8');
  assert.match(activitySrc, /<StatusBadge[\s\S]{0,120}hi0-act-rail__pip/);
});

test('Desktop shell exposes a single top-level main landmark with dock nav outside main and Activity sheet as a labeled section', async () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(
    appSrc,
    /className="hi0-desktop-root"[\s\S]{0,120}(?:role="main"|aria-label=)/,
    '.hi0-desktop-root must not declare role="main" or aria-label around the main landmark',
  );
  assert.match(
    appSrc,
    /<div\s+id=\{setupModalOpen \? undefined : 'hi0-main-content'\}\s+role=\{setupModalOpen \? undefined : 'main'\}\s+className="hi0-desktop-main"\s+aria-label=\{setupModalOpen \? undefined : 'Hi0 Computer workspace'\}/,
    '.hi0-desktop-main must carry id="hi0-main-content", role="main", and aria-label when setupModalOpen is false',
  );
  const mainStartIdx = appSrc.indexOf('className="hi0-desktop-main"');
  const dockNavIdx = appSrc.indexOf('className="hi0-dock"');
  assert.ok(
    mainStartIdx !== -1 && dockNavIdx > mainStartIdx,
    'dock <nav> must render after .hi0-desktop-main as a sibling landmark',
  );
  const betweenMainAndDock = appSrc.slice(mainStartIdx, dockNavIdx);
  assert.match(
    betweenMainAndDock,
    /<\/div>\s*\n\s*\{!agentStageMode && !fullscreenWindow && !setupModalOpen \?/,
    'dock <nav> must render outside the closing </div> of .hi0-desktop-main',
  );

  const activitySrc = readFileSync(resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'), 'utf8');
  assert.doesNotMatch(
    activitySrc,
    /<main\b[^>]*className="hi0-act-sheet"/,
    'Hi0ActivityApp must not nest a <main> landmark inside the desktop shell',
  );
  assert.match(
    activitySrc,
    /<section\s+className="hi0-act-sheet"\s+aria-label=/,
    'Hi0ActivityApp sheet must render as a labeled <section>',
  );
});

test('NetworkSettingsSection and SettingsModal use semantic h3 headings for section labels', async () => {
  const { NetworkSettingsSection } = await import('../src/settings/NetworkSettingsSection');
  const { I18nProvider } = await import('../src/i18n');
  const { ActionFeedbackProvider } = await import('../src/lib/action-feedback');
  const { LiveAnnouncerProvider } = await import('../src/ui');

  const networkHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(
          ActionFeedbackProvider,
          null,
          React.createElement(NetworkSettingsSection, { active: false }),
        ),
      ),
    ),
  );
  assert.match(
    networkHtml,
    /<h3 class="hi0-macset__section-label"/,
    'NetworkSettingsSection must render its section title as an <h3> heading',
  );
  assert.doesNotMatch(
    networkHtml,
    /<div class="hi0-macset__section-label"/,
    'NetworkSettingsSection must not use a <div> for its section heading',
  );

  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  assert.doesNotMatch(
    settingsSrc,
    /<div\s+className="hi0-macset__section-label"/,
    'SettingsModal must not use a <div> for .hi0-macset__section-label',
  );
  assert.match(
    settingsSrc,
    /<h3 className="hi0-macset__section-label">\s*\{t\('settings\.appearance\.mode'\)\}\s*<\/h3>/,
    'SettingsModal appearance mode label must be an <h3> heading',
  );
});
