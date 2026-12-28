import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n';
import { formatUserError } from '../src/lib/error-format';

(globalThis as { React?: unknown }).React = React;

const cssLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(cssLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('formatUserError maps network, timeout, auth, not-found, disk, permission, server, runtime, and policy errors in en and zh-Hans', () => {
  const cases: Array<{
    raw: unknown;
    enSummary: RegExp;
    zhSummary: RegExp;
    expectedRaw: string;
  }> = [
    {
      raw: new Error('TypeError: Failed to fetch (ECONNREFUSED 127.0.0.1:1108)'),
      enSummary: /Couldn’t reach Hi0 Computer/,
      zhSummary: /无法连接到 Hi0 Computer/,
      expectedRaw: 'TypeError: Failed to fetch (ECONNREFUSED 127.0.0.1:1108)',
    },
    {
      raw: 'HTTP 504 Gateway Timeout',
      enSummary: /took too long/,
      zhSummary: /请求超时/,
      expectedRaw: 'HTTP 504 Gateway Timeout',
    },
    {
      raw: 'HTTP 401 Unauthorized',
      enSummary: /Authorization required/,
      zhSummary: /需要重新验证权限/,
      expectedRaw: 'HTTP 401 Unauthorized',
    },
    {
      raw: 'ENOENT: no such file or directory, open /tmp/hi0.json',
      enSummary: /wasn’t found/,
      zhSummary: /未找到对应项目/,
      expectedRaw: 'ENOENT: no such file or directory, open /tmp/hi0.json',
    },
    {
      raw: 'ENOSPC: no space left on device',
      enSummary: /Not enough free disk space/,
      zhSummary: /磁盘可用空间不足/,
      expectedRaw: 'ENOSPC: no space left on device',
    },
    {
      raw: 'EACCES: permission denied, unlink /var/hi0',
      enSummary: /Permission denied/,
      zhSummary: /没有足够的操作权限/,
      expectedRaw: 'EACCES: permission denied, unlink /var/hi0',
    },
    {
      raw: 'HTTP 500 Internal Server Error',
      enSummary: /internal issue/,
      zhSummary: /内部异常/,
      expectedRaw: 'HTTP 500 Internal Server Error',
    },
    {
      raw: 'Apple container daemon is not running',
      enSummary: /Desktop runtime isn’t ready/,
      zhSummary: /桌面运行环境尚未就绪/,
      expectedRaw: 'Apple container daemon is not running',
    },
    {
      raw: 'VM driver not configured',
      enSummary: /Desktop runtime isn’t ready/,
      zhSummary: /桌面运行环境尚未就绪/,
      expectedRaw: 'VM driver not configured',
    },
    {
      raw: 'nftables egress rule update failed',
      enSummary: /internet access settings/,
      zhSummary: /联网权限设置/,
      expectedRaw: 'nftables egress rule update failed',
    },
  ];

  for (const c of cases) {
    const en = formatUserError(c.raw, { locale: 'en' });
    assert.match(en.summary, c.enSummary);
    assert.ok(en.hint.length > 0);
    assert.equal(en.technicalDetail, c.expectedRaw);
    assert.doesNotMatch(en.summary, /HTTP \d+|ECONNREFUSED|ENOENT|ENOSPC|EACCES|nftables/);

    const zh = formatUserError(c.raw, { locale: 'zh-Hans' });
    assert.match(zh.summary, c.zhSummary);
    assert.ok(zh.hint.length > 0);
    assert.equal(zh.technicalDetail, c.expectedRaw);
  }
});

test('formatUserError supports custom fallback messages, array/object payloads, and empty inputs', () => {
  const fromArray = formatUserError(['step 1 failed', 'step 2 failed'], {
    locale: 'en',
    fallbackMessage: 'Uninstall could not finish',
  });
  assert.equal(fromArray.summary, 'Uninstall could not finish');
  assert.equal(fromArray.technicalDetail, 'step 1 failed; step 2 failed');

  const fromObject = formatUserError({ error: 'unexpected opaque code 0x99' }, { locale: 'en' });
  assert.equal(fromObject.summary, 'Something went wrong');
  assert.equal(fromObject.technicalDetail, 'unexpected opaque code 0x99');

  const fromEmpty = formatUserError('', { locale: 'en', context: 'networkPolicy' });
  assert.equal(fromEmpty.summary, 'Couldn’t update internet access settings');
  assert.equal(fromEmpty.technicalDetail, null);
});

test('TechnicalDetailsDisclosure stays collapsed by default and reveals diagnostic details only when expanded', async () => {
  const { TechnicalDetailsDisclosure } = await import(
    '../src/components/TechnicalDetailsDisclosure'
  );
  await setLocale('en', { persist: false });

  const collapsedHtml = renderToStaticMarkup(
    React.createElement(TechnicalDetailsDisclosure, {
      details: 'ECONNREFUSED 127.0.0.1:1108 /workspace/secret',
    }),
  );
  assert.match(collapsedHtml, /Technical details/);
  assert.match(collapsedHtml, /aria-expanded="false"/);
  assert.doesNotMatch(collapsedHtml, /ECONNREFUSED 127\.0\.0\.1:1108/);

  const expandedHtml = renderToStaticMarkup(
    React.createElement(TechnicalDetailsDisclosure, {
      details: [
        { label: 'Containers', value: 'hi0-space-1' },
        { label: 'Stop command', value: 'container system stop' },
      ],
      defaultOpen: true,
    }),
  );
  assert.match(expandedHtml, /aria-expanded="true"/);
  assert.match(expandedHtml, /hi0-space-1/);
  assert.match(expandedHtml, /container system stop/);
  assert.match(expandedHtml, /Copy/);

  await setLocale('zh-Hans', { persist: false });
  const zhCollapsedHtml = renderToStaticMarkup(
    React.createElement(TechnicalDetailsDisclosure, {
      details: 'HTTP 500',
    }),
  );
  assert.match(zhCollapsedHtml, /技术详情/);
  assert.doesNotMatch(zhCollapsedHtml, /HTTP 500/);

  await setLocale('en', { persist: false });
});

test('Settings and Onboarding views route raw errors and technical identifiers through formatUserError and TechnicalDetailsDisclosure', async () => {
  const { formatUserError } = await import('../src/lib/error-format');

  const zhInvalidKey = formatUserError('API key not valid. Please pass a valid API key.', {
    locale: 'zh-Hans',
  });
  assert.equal(zhInvalidKey.summary, 'API 密钥无效');
  const enInvalidKey = formatUserError('API key not valid. Please pass a valid API key.', {
    locale: 'en',
  });
  assert.equal(enInvalidKey.summary, 'Invalid API key');

  const zhQuota = formatUserError('HTTP 429 RESOURCE_EXHAUSTED: quota exceeded', {
    locale: 'zh-Hans',
  });
  assert.equal(zhQuota.summary, '请求额度或频率已达上限');

  const uninstallSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/UninstallSection.tsx'),
    'utf8',
  );
  const networkSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/NetworkSettingsSection.tsx'),
    'utf8',
  );
  const externalRowSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ExternalAgentAccessRow.tsx'),
    'utf8',
  );
  const agentModelsSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/AgentModelsSettingsSection.tsx'),
    'utf8',
  );
  const connectorsSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ConnectorsSettingsSection.tsx'),
    'utf8',
  );
  const onboardingSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'),
    'utf8',
  );

  for (const [name, src] of [
    ['UninstallSection.tsx', uninstallSrc],
    ['NetworkSettingsSection.tsx', networkSrc],
    ['ExternalAgentAccessRow.tsx', externalRowSrc],
    ['Hi0Onboarding.tsx', onboardingSrc],
  ] as const) {
    assert.match(src, /\bformatUserError\(/, `${name} should use formatUserError`);
    assert.match(
      src,
      /<TechnicalDetailsDisclosure\b/,
      `${name} should render TechnicalDetailsDisclosure`,
    );
  }
  assert.match(agentModelsSrc, /\bformatUserError\(/);
  assert.match(connectorsSrc, /\bformatUserError\(/);

  assert.doesNotMatch(
    uninstallSrc,
    /\[\.\.\.plan\.containers,\s*\.\.\.plan\.images\]\.join/,
    'UninstallSection must not join raw container/image names in the primary list',
  );
});
