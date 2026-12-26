import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider, loadI18nNamespace, setLocale } from '../src/i18n';

register(
  `data:text/javascript,${encodeURIComponent(`
    export async function load(url, context, nextLoad) {
      if (url.endsWith('.css') || url.endsWith('.svg')) {
        return { format: 'module', shortCircuit: true, source: 'export default "";' };
      }
      if (url.includes('?raw')) {
        return { format: 'module', shortCircuit: true, source: 'export default "";' };
      }
      return nextLoad(url, context);
    }
  `)}`,
  import.meta.url,
);

test('isHighMemoryUsage triggers strictly above 70% of host RAM', async () => {
  const { isHighMemoryUsage } = await import('../src/settings/ResourcesSettingsSection');
  assert.equal(isHighMemoryUsage(11, 16), false); // 68.75%
  assert.equal(isHighMemoryUsage(14, 20), false); // 70.0%
  assert.equal(isHighMemoryUsage(12, 16), true); // 75.0%
  assert.equal(isHighMemoryUsage(15, 20), true); // 75.0%
  assert.equal(isHighMemoryUsage(4, 0), false);
});

test('ResourcesSettingsSection renders Compute, Display Scaling, and Network groups in en and zh-Hans', async () => {
  await Promise.all([
    loadI18nNamespace('settings', 'en'),
    loadI18nNamespace('settings', 'zh-Hans'),
  ]);
  const { LiveAnnouncerProvider } = await import('../src/ui');
  const { ResourcesSettingsSection } = await import('../src/settings/ResourcesSettingsSection');

  await setLocale('en', { persist: false });
  const enHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(ResourcesSettingsSection, {
          active: true,
          onRestartVm: () => undefined,
        }),
      ),
    ),
  );

  assert.match(enHtml, /data-section="compute-resources"/);
  assert.match(enHtml, /Allocation Mode/);
  assert.match(enHtml, /CPU Cores/);
  assert.match(enHtml, /Memory/);
  assert.match(enHtml, /data-section="display-scaling"/);
  assert.match(enHtml, /Display Scaling/);
  assert.match(enHtml, /HiDPI/);
  assert.match(enHtml, /LoDPI/);
  assert.match(enHtml, /data-section="network-egress"/);

  await setLocale('zh-Hans', { persist: false });
  const zhHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(ResourcesSettingsSection, {
          active: true,
          onRestartVm: () => undefined,
        }),
      ),
    ),
  );

  assert.match(zhHtml, /计算资源/);
  assert.match(zhHtml, /分配模式/);
  assert.match(zhHtml, /CPU 核心数/);
  assert.match(zhHtml, /内存上限/);
  assert.match(zhHtml, /显示缩放/);
  assert.match(zhHtml, /网络访问/);
});
