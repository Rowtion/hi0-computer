import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ButtonProps, DisclosureButtonProps, IconButtonProps } from '../src/ui';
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

const DORMANT_TOOLTIP_HOVER_OPEN_RE =
  /<div\b[^>]*\bid=\{dormantTipId\}[^>]*\bonPointerEnter=\{scheduleHoverOpen\}[^>]*>/;

function normalizeLineEndings(source: string): string {
  return source.replace(/\r\n/g, '\n');
}

function readSourceFile(relPath: string): string {
  return normalizeLineEndings(readFileSync(resolve(consoleRoot, relPath), 'utf8'));
}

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

test('DesktopToastLayer assigns role="region" to toast tray', async () => {
  const { DesktopToastLayer } = await import('../src/agent-island');
  const toastHtml = renderToStaticMarkup(
    React.createElement(DesktopToastLayer, {
      toasts: [],
    }),
  );
  assert.match(toastHtml, /class="[^"]*\bhi0-di-toast-tray\b[^"]*"[^>]*role="region"/);
});

test('Shell and feature modules adopt semantic landmarks, roles, and shared primitives', () => {
  const wlandSrc = readSourceFile('src/WlandStage.tsx');
  assert.match(wlandSrc, /className="hi0-wland-canvas-host"[\s\S]{0,120}role="region"/);

  const appSrc = readSourceFile('src/App.tsx');
  assert.match(appSrc, /useDocumentTitle\(/);
  assert.match(appSrc, /className="hi0-skip-link"/);
  assert.match(appSrc, /<main id="hi0-main-content" className="hi0-hub-offline"/);
  assert.match(appSrc, /<VisuallyHidden as="h1">/);
  assert.match(appSrc, /<StatusBadge[\s\S]{0,120}className="hi0-dock__badge"/);

  const settingsSrc = readSourceFile('src/settings/SettingsModal.tsx');
  assert.match(settingsSrc, /<SegmentedControl[\s\S]{0,160}label=\{t\('settings\.general\.language'\)\}/);

  const wallpaperSrc = readSourceFile('src/settings/WallpaperSettingsSection.tsx');
  assert.match(wallpaperSrc, /<ToggleButton[\s\S]{0,120}pressed=\{activeKey === 'custom'\}/);
  assert.match(wallpaperSrc, /<ToggleButton[\s\S]{0,120}pressed=\{isSelected\}/);

  const activitySrc = readSourceFile('src/native-apps/Hi0ActivityApp.tsx');
  assert.match(activitySrc, /<StatusBadge[\s\S]{0,120}hi0-act-rail__pip/);
});

test('Desktop shell exposes a single top-level main landmark with dock nav outside main and Activity sheet as a labeled section', async () => {
  const appSrc = readSourceFile('src/App.tsx');
  assert.doesNotMatch(
    appSrc,
    /className="hi0-desktop-root"[\s\S]{0,120}(?:role="main"|aria-label=)/,
    '.hi0-desktop-root must not declare role="main" or aria-label around the main landmark',
  );
  assert.match(
    appSrc,
    /<div\s+id=\{setupModalOpen \|\| onboardingChecking \? undefined : 'hi0-main-content'\}\s+role=\{setupModalOpen \|\| onboardingChecking \? undefined : 'main'\}\s+className="hi0-desktop-main"\s+aria-label=\{setupModalOpen \|\| onboardingChecking \? undefined : 'Hi0 Computer workspace'\}/,
    '.hi0-desktop-main must carry id="hi0-main-content", role="main", and aria-label when neither setupModalOpen nor onboardingChecking is true',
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

  const activitySrc = readSourceFile('src/native-apps/Hi0ActivityApp.tsx');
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

  const settingsSrc = readSourceFile('src/settings/SettingsModal.tsx');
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

test('src/ui exports IconButton, DisclosureButton, and PasswordField with WCAG accessible-name and error-linking semantics', async () => {
  const ui = await import('../src/ui');
  assert.equal(typeof ui.IconButton, 'function');
  assert.ok(ui.DisclosureButton && (typeof ui.DisclosureButton === 'function' || typeof ui.DisclosureButton === 'object'));
  assert.equal(typeof ui.PasswordField, 'function');

  // Compile-time type checks: omitting both aria-label and aria-labelledby must fail typecheck.
  const verifyCompileTimeEnforcement = () => {
    // @ts-expect-error IconButton requires aria-label or aria-labelledby
    void React.createElement(ui.IconButton, { variant: 'ghost' });
    // @ts-expect-error Button with iconOnly requires aria-label or aria-labelledby
    void React.createElement(ui.Button, { iconOnly: true, variant: 'ghost' });
    // @ts-expect-error Button with size="icon" requires aria-label or aria-labelledby
    void React.createElement(ui.Button, { size: 'icon', variant: 'ghost' });
    // @ts-expect-error DisclosureButton requires aria-label or aria-labelledby
    void React.createElement(ui.DisclosureButton, { expanded: false });
  };
  void verifyCompileTimeEnforcement;

  const validIconProps: IconButtonProps = { variant: 'ghost', size: 'sm', 'aria-label': 'Remove provider' };
  const validBtnProps: ButtonProps = { variant: 'primary', size: 'sm' };
  const validDisclosureProps: DisclosureButtonProps = {
    expanded: true,
    controlsId: 'thought-1',
    'aria-label': 'Hide reasoning',
  };
  void validBtnProps;

  const iconBtnHtml = renderToStaticMarkup(
    React.createElement(
      ui.IconButton,
      validIconProps,
      React.createElement('svg', { 'aria-hidden': 'true' }),
    ),
  );
  assert.match(iconBtnHtml, /aria-label="Remove provider"/);

  const disclosureHtml = renderToStaticMarkup(
    React.createElement(ui.DisclosureButton, validDisclosureProps, 'Reasoning'),
  );
  assert.match(disclosureHtml, /type="button"/);
  assert.match(disclosureHtml, /aria-expanded="true"/);
  assert.match(disclosureHtml, /aria-controls="thought-1"/);
  assert.match(disclosureHtml, /aria-label="Hide reasoning"/);

  const passwordHtml = renderToStaticMarkup(
    React.createElement(ui.PasswordField, {
      id: 'api-key-input',
      label: 'API Key',
      labelAccessory: React.createElement('a', { href: '#get-key' }, 'Get key'),
      error: 'Invalid API key',
      errorDataCode: 'INVALID_KEY',
      revealAriaLabel: 'Show API key',
      concealAriaLabel: 'Hide API key',
    }),
  );
  assert.match(passwordHtml, /<label[^>]*for="api-key-input"[^>]*>API Key<\/label>/);
  assert.match(passwordHtml, /href="#get-key"/);
  assert.match(passwordHtml, /<input[^>]*id="api-key-input"[^>]*aria-invalid="true"/);
  assert.match(passwordHtml, /aria-describedby="api-key-input-error"/);
  assert.match(
    passwordHtml,
    /<span id="api-key-input-error"[^>]*role="alert"[^>]*data-error-code="INVALID_KEY">Invalid API key<\/span>/,
  );
  assert.match(passwordHtml, /aria-label="Show API key"/);
});

test('Audited components enforce accessible names, label-in-name, disclosures, tooltip bindings, and linked API key errors', async () => {
  const gateUrl = pathToFileURL(
    resolve(consoleRoot, '../../packages/design-system/scripts/check-design-system.mjs'),
  ).href;
  const { findAccessibleNameViolations } = (await import(gateUrl)) as {
    findAccessibleNameViolations: (src: string) => Array<{ code: string; line: number; message: string }>;
  };

  const auditedFiles = [
    'src/managed-agent/Hi0ShellRail.tsx',
    'src/onboarding/OnboardingByokBrainForm.tsx',
    'src/managed-agent/ManagedSessionDetailView.tsx',
    'src/settings/AgentModelsSettingsSection.tsx',
    'src/settings/ExternalMcpSettingsSection.tsx',
    'src/managed-agent/StageModelPopover.tsx',
    'src/managed-agent/SpiritOrbDock.tsx',
    'src/onboarding/OnboardingModelSystemStep.tsx',
    'src/onboarding/Hi0Onboarding.tsx',
  ];

  for (const rel of auditedFiles) {
    const src = readSourceFile(rel);
    const violations = findAccessibleNameViolations(src);
    assert.deepEqual(
      violations,
      [],
      `Expected 0 accessible-name violations in ${rel}, got: ${JSON.stringify(violations)}`,
    );
  }

  const byokSrc = readSourceFile('src/onboarding/OnboardingByokBrainForm.tsx');
  assert.match(byokSrc, /<IconButton[\s\S]{0,180}settings\.agent\.oauthDisconnectAria/);
  assert.match(byokSrc, /<PasswordField[\s\S]{0,1400}error=\{saveError \?\? undefined\}/);

  const sessionSrc = readSourceFile('src/managed-agent/ManagedSessionDetailView.tsx');
  assert.match(sessionSrc, /activity\.historyPanel\.copyStepInputAria/);
  assert.match(sessionSrc, /activity\.historyPanel\.copyStepOutputAria/);
  assert.match(sessionSrc, /<DisclosureButton[\s\S]{0,200}expanded=\{thoughtOpen\}/);
  assert.match(sessionSrc, /managed\.sendFollowupAria/);

  const agentModelsSrc = readSourceFile('src/settings/AgentModelsSettingsSection.tsx');
  assert.match(
    agentModelsSrc,
    /<(?:Button|IconButton)[\s\S]{0,220}data-action="remove-provider"[\s\S]{0,160}settings\.agent\.removeProviderAria/,
  );

  const popoverSrc = readSourceFile('src/managed-agent/StageModelPopover.tsx');
  assert.match(
    popoverSrc,
    /<DisclosureButton[\s\S]{0,260}managed\.modelPopover\.showMoreModelsAria/,
  );

  const orbSrc = readSourceFile('src/managed-agent/SpiritOrbDock.tsx');
  assert.match(orbSrc, /id=\{dormantTipId\}[\s\S]{0,120}role="tooltip"/);
  assert.match(orbSrc, DORMANT_TOOLTIP_HOVER_OPEN_RE);
  assert.match(orbSrc, /className="hi0-spirit-orb-btn"[\s\S]{0,260}aria-describedby=/);

  const managedStageCss = readSourceFile('src/managed-agent/managed-stage.css');
  assert.match(
    managedStageCss,
    /\.hi0-spirit-dock__hover-tip\s*\{[^}]*pointer-events:\s*auto;/,
  );
  assert.match(
    managedStageCss,
    /\.hi0-spirit-dock__hover-tip::before\s*\{[^}]*content:\s*['"]['"];/,
  );
  for (const placement of ['top', 'bottom', 'left', 'right']) {
    assert.match(
      managedStageCss,
      new RegExp(
        `\\.hi0-spirit-dock__hover-tip\\[data-placement='${placement}'\\]::before\\s*\\{`,
      ),
      `Expected hover bridge rule for data-placement='${placement}'`,
    );
  }

  const modelSysSrc = readSourceFile('src/onboarding/OnboardingModelSystemStep.tsx');
  assert.match(modelSysSrc, /<PasswordField[\s\S]{0,1400}error=\{submitError \?\? undefined\}/);

  const onboardingSrc = readSourceFile('src/onboarding/Hi0Onboarding.tsx');
  assert.match(
    onboardingSrc,
    /<PasswordField[\s\S]{0,1400}error=\{voiceKeyError \?\? undefined\}/,
  );
});

test('SpiritOrbDock dormant tooltip assertion passes on both LF and CRLF inputs and stays scoped to the opening div tag', () => {
  const lfSource = readSourceFile('src/managed-agent/SpiritOrbDock.tsx');
  const crlfSource = lfSource.replace(/\n/g, '\r\n');

  assert.ok(crlfSource.includes('\r\n'), 'Expected CRLF test fixture to contain CRLF newlines');
  assert.equal(normalizeLineEndings(crlfSource), lfSource);

  for (const source of [lfSource, crlfSource, normalizeLineEndings(crlfSource)]) {
    assert.match(source, DORMANT_TOOLTIP_HOVER_OPEN_RE);
  }

  const splitTagFixture = [
    '<div id={dormantTipId} role="tooltip">',
    '</div>',
    '<div onPointerEnter={scheduleHoverOpen}></div>',
  ].join('\r\n');
  assert.doesNotMatch(normalizeLineEndings(splitTagFixture), DORMANT_TOOLTIP_HOVER_OPEN_RE);
});

test('Button accessibleContext renders VisuallyHidden outside labelSlot without leaking DOM props', async () => {
  const ui = await import('../src/ui');

  const withContextHtml = renderToStaticMarkup(
    React.createElement(
      ui.Button,
      { size: 'sm', variant: 'ghost', accessibleContext: ', Claude Desktop' },
      React.createElement('span', null, 'Copy Config'),
    ),
  );
  assert.doesNotMatch(withContextHtml, /accessibleContext=/i);
  assert.match(
    withContextHtml,
    /<span>Copy Config<\/span><\/span><\/span><\/span><span class="hi0-sr-only">, Claude Desktop<\/span><\/button>$/,
  );

  const withoutContextHtml = renderToStaticMarkup(
    React.createElement(
      ui.Button,
      { size: 'sm', variant: 'ghost', accessibleContext: '   ' },
      React.createElement('span', null, 'Refresh'),
    ),
  );
  assert.doesNotMatch(withoutContextHtml, /hi0-sr-only/);
});

test('ExternalMcpSettingsSection and AgentModelsSettingsSection render semantic lists and localized accessibleContext in en and zh-Hans', async () => {
  const { setLocale, preloadLocale, loadI18nNamespace, getLocale } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');
  const { applyMcpClientsPayload } = await import('../src/stores/mcp-clients-store');
  const {
    refreshManagedStatus,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');
  const { ExternalMcpSettingsSection } = await import('../src/settings/ExternalMcpSettingsSection');
  const { AgentModelsSettingsSection } = await import('../src/settings/AgentModelsSettingsSection');

  const prevLocale = getLocale();
  try {
    const sampleClients: Array<import('../src/onboarding/ai-agents').HostMcpClientStatus> = [
      {
        id: 'claude-desktop',
        name: 'Claude Desktop',
        userId: 'claude-desktop',
        detected: true,
        configured: true,
        connected: false,
        liveHandshake: false,
        lastSeenAt: null,
        serverName: 'hi0',
        transport: 'stdio',
        configPath: '/Users/dev/Library/Application Support/Claude/claude_desktop_config.json',
        endpoint: 'http://127.0.0.1:1108/mcp?user=claude-desktop',
        manualCommand: 'npx hi0-mcp',
      },
      {
        id: 'cursor',
        name: 'Cursor',
        userId: 'cursor',
        detected: true,
        configured: false,
        connected: false,
        liveHandshake: false,
        lastSeenAt: null,
        serverName: 'hi0',
        transport: 'http',
        configPath: '/Users/dev/.cursor/mcp.json',
        endpoint: 'http://127.0.0.1:1108/mcp?user=cursor',
        manualCommand: 'npx hi0-mcp',
      },
      {
        id: 'windsurf',
        name: 'Windsurf',
        userId: 'windsurf',
        detected: false,
        configured: false,
        connected: false,
        liveHandshake: false,
        lastSeenAt: null,
        serverName: 'hi0',
        transport: 'http',
        configPath: '/Users/dev/.codeium/windsurf/mcp_config.json',
        endpoint: 'http://127.0.0.1:1108/mcp?user=windsurf',
        manualCommand: 'npx hi0-mcp',
      },
    ];
    applyMcpClientsPayload({
      clients: sampleClients,
      users: [
        {
          id: 'agent-custom-1',
          displayName: 'Custom Ops Bot',
          role: 'agent',
          source: 'manual',
          enabled: true,
          color: '#3b82f6',
          trustLevel: 'collaborator',
          homeDir: '/home/agent-custom-1',
          tokenPreview: 'hi0_****',
          createdAt: 1000,
          lastSeenAt: 2000,
          actionCount: 3,
        },
      ],
    });

    await refreshManagedStatus(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          configured: true,
          config: {
            activeProvider: 'openai',
            model: 'gpt-5',
            baseUrl: 'https://api.openai.com/v1',
            effortMode: 'auto_fast',
            hasApiKey: true,
            oauthConnected: false,
            configuredProviders: {
              openai: {
                model: 'gpt-5',
                baseUrl: 'https://api.openai.com/v1',
                hasApiKey: true,
                oauthConnected: false,
              },
              anthropic: {
                model: 'claude-sonnet-4-6',
                baseUrl: 'https://api.anthropic.com/v1',
                hasApiKey: true,
                oauthConnected: false,
              },
            },
          },
          activeSession: null,
          recentSessions: [],
        }),
        { status: 200 },
      ),
    );

    for (const [locale, suffix] of [
      ['en', ', '],
      ['zh-Hans', '，'],
    ] as const) {
      await preloadLocale(locale);
      await loadI18nNamespace('settings', locale);
      await setLocale(locale, { persist: false });

      const mcpHtml = renderToStaticMarkup(
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(ExternalMcpSettingsSection, { active: true }),
        ),
      );

      // Semantic list wrappers and listitems
      assert.ok(
        (mcpHtml.match(/<ul class="hi0-macset__group" role="list">/g) ?? []).length >= 3,
        `Expected semantic <ul role="list"> groups in ExternalMcpSettingsSection (${locale})`,
      );
      assert.match(mcpHtml, /<li class="hi0-macset__row hi0-macset__row--col" data-mcp-client-row="claude-desktop"/);
      assert.match(mcpHtml, /<li class="hi0-macset__row hi0-macset__row--col" data-mcp-custom-row="agent-custom-1"/);

      // Unconfigured copy button must NOT override with aria-label and MUST carry VisuallyHidden client context
      const cursorRowMatch = mcpHtml.match(
        /<li[^>]*data-mcp-client-row="cursor"[\s\S]*?<\/li>/,
      );
      assert.ok(cursorRowMatch, 'Expected cursor row');
      const cursorCopyBtnMatch = cursorRowMatch[0].match(
        /<button[^>]*data-action="copy-client-config"[\s\S]*?<\/button>/,
      );
      assert.ok(cursorCopyBtnMatch, 'Expected unconfigured copy button on cursor row');
      assert.doesNotMatch(cursorCopyBtnMatch[0], /\baria-label=/);
      assert.ok(
        cursorCopyBtnMatch[0].includes(`<span class="hi0-sr-only">${suffix}Cursor</span>`),
        `Expected VisuallyHidden context for Cursor copy button (${locale})`,
      );

      // Configured row buttons carry VisuallyHidden client context
      assert.ok(mcpHtml.includes(`<span class="hi0-sr-only">${suffix}Claude Desktop</span>`));
      // Custom agent remove button carries VisuallyHidden displayName context
      assert.ok(mcpHtml.includes(`<span class="hi0-sr-only">${suffix}Custom Ops Bot</span>`));

      const modelsHtml = renderToStaticMarkup(
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(AgentModelsSettingsSection, {
            active: false,
          }),
        ),
      );

      assert.match(modelsHtml, /<ul class="hi0-macset__group" role="list">/);
      assert.match(modelsHtml, /<li class="hi0-macset__row-block" data-provider-id="openai"/);
      assert.match(modelsHtml, /<li class="hi0-macset__row-block" data-provider-id="anthropic"/);
      assert.ok(modelsHtml.includes(`<span class="hi0-sr-only">${suffix}OpenAI</span>`));
      assert.ok(modelsHtml.includes(`<span class="hi0-sr-only">${suffix}Anthropic</span>`));
    }
  } finally {
    resetManagedAgentStoreForTest();
    await setLocale(prevLocale, { persist: false });
  }
});
