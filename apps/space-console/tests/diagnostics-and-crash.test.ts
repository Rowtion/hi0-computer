import assert from 'node:assert/strict';
import test from 'node:test';
import { loadI18nNamespace, t } from '../src/i18n/index.js';
import { formatCrashDetails } from '../src/lib/crash-report.js';
import {
  buildPrefilledIssueUrl,
  extractAdviceCommands,
  formatDoctorReportText,
  formatSetupErrorDiagnostics,
  HI0_DOCS_URL,
  HI0_ISSUES_URL,
  localizeDoctorCheck,
  resolvePlatformLogPath,
  type DoctorCheckItem,
  type DoctorReport,
} from '../src/settings/diagnostics-helpers.js';

test('extractAdviceCommands parses backticked and fallback CLI commands', () => {
  assert.deepEqual(
    extractAdviceCommands('Run `pnpm hi0 init` (or `npx skills add Rowtion/hi0-computer`) to install.'),
    ['pnpm hi0 init', 'npx skills add Rowtion/hi0-computer'],
  );

  assert.deepEqual(
    extractAdviceCommands('Install Apple container (brew install --cask container) or open Hi0 Computer.'),
    ['brew install --cask container'],
  );

  assert.deepEqual(
    extractAdviceCommands('Run `container system start` or launch Hi0 Computer.'),
    ['container system start'],
  );

  assert.deepEqual(extractAdviceCommands('Wait for desktop boot to complete.'), []);
  assert.deepEqual(extractAdviceCommands(undefined), []);
});

test('resolvePlatformLogPath maps macOS, Windows, and Linux platforms cleanly', () => {
  assert.equal(resolvePlatformLogPath('darwin'), '~/Library/Logs/Hi0');
  assert.equal(resolvePlatformLogPath('macos'), '~/Library/Logs/Hi0');
  assert.equal(resolvePlatformLogPath('win32'), '%LOCALAPPDATA%\\Hi0\\logs');
  assert.equal(resolvePlatformLogPath('windows'), '%LOCALAPPDATA%\\Hi0\\logs');
  assert.equal(resolvePlatformLogPath('linux'), '~/.local/share/hi0-computer/logs');
});

test('formatDoctorReportText produces readable plain-text summary with advice', () => {
  const report: DoctorReport = {
    ok: false,
    version: '0.4.0',
    platform: 'darwin',
    arch: 'arm64',
    runtimeKind: 'apple-container',
    hubUrl: 'http://127.0.0.1:1108',
    checks: [
      {
        id: 'node-version',
        label: 'Node.js',
        status: 'pass',
        detail: 'v22.14.0 (>= 22 required)',
      },
      {
        id: 'vm-runtime',
        label: 'VM Runtime (Apple container)',
        status: 'fail',
        detail: 'Apple container CLI not installed',
        advice: 'Install Apple container (brew install --cask container)',
      },
    ],
    clients: { detected: 0, connected: 0, items: [] },
  };

  const text = formatDoctorReportText(report);
  assert.match(text, /Hi0 Computer Diagnostics Report/);
  assert.match(text, /Version: v0\.4\.0/);
  assert.match(text, /Platform: darwin \(arm64\)/);
  assert.match(text, /Runtime: apple-container/);
  assert.match(text, /\[PASS\] Node\.js: v22\.14\.0/);
  assert.match(text, /\[FAIL\] VM Runtime \(Apple container\): Apple container CLI not installed/);
  assert.match(text, /Advice: Install Apple container \(brew install --cask container\)/);
});

test('support external URLs use allowed hi0.app and Rowtion/hi0-computer origins', () => {
  assert.equal(HI0_DOCS_URL, 'https://hi0.app');
  assert.equal(HI0_ISSUES_URL, 'https://github.com/Rowtion/hi0-computer/issues/new');
});

test('formatCrashDetails formats version, locale, error message, and trimmed stacks', () => {
  const longStack = Array.from({ length: 20 }, (_, i) => `    at frame${i} (app.js:${i}:1)`).join('\n');
  const text = formatCrashDetails({
    version: '0.4.0',
    locale: 'en',
    message: 'Cannot read properties of undefined',
    stack: `TypeError: Cannot read properties of undefined\n${longStack}`,
    componentStack: '\n    at SettingsModal\n    at App',
  });

  assert.match(text, /Hi0 Computer Crash Report/);
  assert.match(text, /Version: v0\.4\.0/);
  assert.match(text, /Locale: en/);
  assert.match(text, /Error: Cannot read properties of undefined/);
  assert.match(text, /Stack:\nTypeError: Cannot read properties of undefined/);
  assert.match(text, /frame10/);
  assert.doesNotMatch(text, /frame18/);
  assert.match(text, /Component Stack:\n {4}at SettingsModal/);
});

test('localizeDoctorCheck translates all five doctor checks in zh-Hans/en, preserves CLI commands, and falls back on unknown codes', async () => {
  await Promise.all([
    loadI18nNamespace('settings', 'en'),
    loadI18nNamespace('settings', 'zh-Hans'),
  ]);
  const sampleChecks: DoctorCheckItem[] = [
    {
      id: 'node-version',
      label: 'Node.js',
      status: 'fail',
      detail: 'v20.11.0 is older than Node.js 22',
      advice: 'Install Node.js >= 22 (e.g. via fnm, nvm, or nodejs.org).',
      code: 'node_too_old',
      params: { version: 'v20.11.0', minMajor: 22 },
    },
    {
      id: 'vm-runtime',
      label: 'VM Runtime (Apple container)',
      status: 'fail',
      detail: 'Apple container CLI not installed',
      advice: 'Install Apple container (brew install --cask container) or open Hi0 Computer to run guided setup.',
      code: 'vm_apple_not_installed',
      params: { runtime: 'Apple container' },
    },
    {
      id: 'hub-health',
      label: 'Hi0 Computer Hub',
      status: 'warn',
      detail: 'Not running at http://127.0.0.1:1108 (ECONNREFUSED)',
      advice: 'Launch Hi0.app or run `pnpm hub:start` before connecting MCP clients.',
      code: 'hub_unreachable',
      params: { hubUrl: 'http://127.0.0.1:1108' },
    },
    {
      id: 'mcp-clients',
      label: 'MCP Clients',
      status: 'warn',
      detail: '1 detected (Codex), 0 connected',
      advice: 'Run `pnpm hi0 init` (or open Settings -> AI Users & Connections in Hi0 Computer) to connect them.',
      code: 'mcp_none_connected',
      params: { detected: 1, names: 'Codex' },
    },
    {
      id: 'agent-skill',
      label: 'Hi0 Computer Skill',
      status: 'warn',
      detail: 'Not installed in ~/.agents/skills/hi0-computer',
      advice: 'Run `pnpm hi0 init` (or `npx skills add Rowtion/hi0-computer`) to install the Code Mode skill.',
      code: 'skill_missing',
      params: {},
    },
  ];

  const zhT = (key: Parameters<typeof t>[0], vars?: Parameters<typeof t>[1]) =>
    t(key, vars, 'zh-Hans');
  const enT = (key: Parameters<typeof t>[0], vars?: Parameters<typeof t>[1]) => t(key, vars, 'en');

  const hanRe = /[\u4e00-\u9fff]/;
  for (const item of sampleChecks) {
    const zh = localizeDoctorCheck(item, zhT);
    const en = localizeDoctorCheck(item, enT);
    assert.ok(hanRe.test(zh.label), `zh label should be localized for ${item.id}: ${zh.label}`);
    assert.ok(hanRe.test(zh.detail), `zh detail should be localized for ${item.code}: ${zh.detail}`);
    assert.ok(zh.advice && hanRe.test(zh.advice), `zh advice should be localized for ${item.code}`);
    assert.ok(!hanRe.test(en.label), `en label should not contain Han chars: ${en.label}`);
    assert.ok(!hanRe.test(en.detail), `en detail should not contain Han chars: ${en.detail}`);
  }

  // Verify copyable CLI commands survive localization in zh-Hans
  assert.deepEqual(
    extractAdviceCommands(localizeDoctorCheck(sampleChecks[1]!, zhT).advice),
    ['brew install --cask container'],
  );
  assert.deepEqual(
    extractAdviceCommands(localizeDoctorCheck(sampleChecks[2]!, zhT).advice),
    ['pnpm hub:start'],
  );
  assert.deepEqual(
    extractAdviceCommands(localizeDoctorCheck(sampleChecks[3]!, zhT).advice),
    ['pnpm hi0 init'],
  );
  assert.deepEqual(
    extractAdviceCommands(localizeDoctorCheck(sampleChecks[4]!, zhT).advice),
    ['pnpm hi0 init', 'npx skills add Rowtion/hi0-computer'],
  );

  // Unknown check id/code falls back to backend English text
  const unknown: DoctorCheckItem = {
    id: 'future-check',
    label: 'Future Check',
    status: 'warn',
    detail: 'Some future detail',
    advice: 'Run `hi0 doctor`',
    code: 'future_unknown_code',
  };
  assert.deepEqual(localizeDoctorCheck(unknown, zhT), {
    label: 'Future Check',
    detail: 'Some future detail',
    advice: 'Run `hi0 doctor`',
  });
});

test('buildPrefilledIssueUrl encodes title/body with environment details and caps URL under 4000 chars', () => {
  const report: DoctorReport = {
    ok: false,
    version: '0.4.0',
    platform: 'darwin',
    arch: 'arm64',
    runtimeKind: 'apple-container',
    hubUrl: 'http://127.0.0.1:1108',
    checks: [
      {
        id: 'vm-runtime',
        label: 'VM Runtime (Apple container)',
        status: 'fail',
        detail: 'container daemon not running & needs start',
        advice: 'Run `container system start`',
      },
    ],
    clients: { detected: 0, connected: 0, items: [] },
  };

  const urlStr = buildPrefilledIssueUrl(report, {
    setupError: 'Bootstrap failed: exit=1 & timeout',
  });
  assert.ok(urlStr.startsWith(`${HI0_ISSUES_URL}?`));
  assert.ok(urlStr.length < 4000);

  const parsed = new URL(urlStr);
  assert.equal(parsed.origin + parsed.pathname, HI0_ISSUES_URL);
  assert.equal(
    parsed.searchParams.get('title'),
    'Setup error: Bootstrap failed: exit=1 & timeout',
  );
  const body = parsed.searchParams.get('body') ?? '';
  assert.match(body, /App version: v0\.4\.0/);
  assert.match(body, /Platform: darwin/);
  assert.match(body, /Architecture: arm64/);
  assert.match(body, /Runtime backend: apple-container/);
  assert.match(body, /Bootstrap failed: exit=1 & timeout/);
  assert.match(body, /\[FAIL\] VM Runtime \(Apple container\)/);

  // Fallback when doctor report is unavailable
  const fallbackUrl = buildPrefilledIssueUrl(null, {
    setupError: 'Hub unreachable',
    platform: 'linux',
  });
  const parsedFallback = new URL(fallbackUrl);
  assert.match(parsedFallback.searchParams.get('body') ?? '', /Platform: linux/);
  assert.match(parsedFallback.searchParams.get('body') ?? '', /Hub unreachable/);

  // Extremely long setup error + checks must still stay strictly under 4000 chars
  const hugeError = `Error: ${'x=1&y=2\n'.repeat(1200)}`;
  const cappedUrl = buildPrefilledIssueUrl(report, { setupError: hugeError });
  assert.ok(cappedUrl.length < 4000, `Expected capped URL < 4000, got ${cappedUrl.length}`);
  const cappedBody = new URL(cappedUrl).searchParams.get('body') ?? '';
  assert.match(cappedBody, /\.\.\.\(truncated\)$/);
});

test('formatSetupErrorDiagnostics combines doctor report when available and falls back cleanly', () => {
  const report: DoctorReport = {
    ok: false,
    version: '0.4.0',
    platform: 'linux',
    arch: 'x64',
    runtimeKind: 'docker',
    hubUrl: 'http://127.0.0.1:1108',
    checks: [
      {
        id: 'vm-runtime',
        label: 'VM Runtime (docker)',
        status: 'fail',
        detail: 'docker daemon not reachable',
      },
    ],
    clients: { detected: 0, connected: 0, items: [] },
  };

  const withReport = formatSetupErrorDiagnostics({
    errorMessage: 'Desktop startup failed.',
    technicalDetail: 'ECONNREFUSED 127.0.0.1:1108',
    report,
  });
  assert.match(withReport, /Hi0 Computer Setup Diagnostics/);
  assert.match(withReport, /Error: Desktop startup failed\./);
  assert.match(withReport, /Technical Details:\nECONNREFUSED 127\.0\.0\.1:1108/);
  assert.match(withReport, /Hi0 Computer Diagnostics Report/);
  assert.match(withReport, /\[FAIL\] VM Runtime \(docker\): docker daemon not reachable/);

  const withoutReport = formatSetupErrorDiagnostics({
    errorMessage: 'Desktop startup failed.',
    technicalDetail: 'Timed out waiting for Hub',
    report: null,
    platform: 'darwin',
    userAgent: 'Hi0Test/1.0',
  });
  assert.match(withoutReport, /Error: Desktop startup failed\./);
  assert.match(withoutReport, /Technical Details:\nTimed out waiting for Hub/);
  assert.match(withoutReport, /Platform: darwin/);
  assert.match(withoutReport, /User Agent: Hi0Test\/1\.0/);
  assert.match(withoutReport, /Logs Path: ~\/Library\/Logs\/Hi0/);
  assert.match(withoutReport, /\/api\/system\/doctor unavailable/);
});
