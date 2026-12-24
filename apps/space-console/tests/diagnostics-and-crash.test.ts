import assert from 'node:assert/strict';
import test from 'node:test';
import { formatCrashDetails } from '../src/lib/crash-report.js';
import {
  extractAdviceCommands,
  formatDoctorReportText,
  HI0_DOCS_URL,
  HI0_ISSUES_URL,
  resolvePlatformLogPath,
  type DoctorReport,
} from '../src/settings/diagnostics-helpers.js';

test('extractAdviceCommands parses backticked and fallback CLI commands', () => {
  assert.deepEqual(
    extractAdviceCommands(
      'Run `pnpm hi0 init` (or `npx skills add Rowtion/hi0-computer`) to install.',
    ),
    ['pnpm hi0 init', 'npx skills add Rowtion/hi0-computer'],
  );

  assert.deepEqual(
    extractAdviceCommands(
      'Install Apple container (brew install --cask container) or open Hi0 Computer.',
    ),
    ['brew install --cask container'],
  );

  assert.deepEqual(extractAdviceCommands('Run `container system start` or launch Hi0 Computer.'), [
    'container system start',
  ]);

  assert.deepEqual(extractAdviceCommands('Wait for desktop boot to complete.'), []);
  assert.deepEqual(extractAdviceCommands(undefined), []);
});

test('resolvePlatformLogPath maps macOS, Windows, and Linux platforms cleanly', () => {
  assert.equal(resolvePlatformLogPath('darwin'), '~/Library/Logs/Hi0');
  assert.equal(resolvePlatformLogPath('macos'), '~/Library/Logs/Hi0');
  assert.equal(resolvePlatformLogPath('win32'), '%LOCALAPPDATA%\\Hi0Computer\\logs');
  assert.equal(resolvePlatformLogPath('windows'), '%LOCALAPPDATA%\\Hi0Computer\\logs');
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
  const longStack = Array.from({ length: 20 }, (_, i) => `    at frame${i} (app.js:${i}:1)`).join(
    '\n',
  );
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
