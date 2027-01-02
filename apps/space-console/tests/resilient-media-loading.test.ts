import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

test('OutputThumbnail renders loading placeholder for valid src and OutputFileIcon fallback for empty src', async () => {
  const { OutputThumbnail } = await import('../src/components/OutputThumbnail');

  const loadingHtml = renderToStaticMarkup(
    React.createElement(OutputThumbnail, {
      src: '/api/space/thumb?path=out/chart.png',
      name: 'chart.png',
      iconSize: 16,
    }),
  );
  assert.match(loadingHtml, /class="hi0-output-thumb"/);
  assert.match(loadingHtml, /data-state="loading"/);
  assert.match(loadingHtml, /hi0-output-thumb__placeholder/);
  assert.match(loadingHtml, /<img[^>]+src="\/api\/space\/thumb\?path=out\/chart\.png"/);

  const errorHtml = renderToStaticMarkup(
    React.createElement(OutputThumbnail, {
      src: '',
      name: 'chart.png',
      iconSize: 16,
    }),
  );
  assert.match(errorHtml, /data-state="error"/);
  assert.match(errorHtml, /hi0-output-thumb__fallback/);
  assert.match(errorHtml, /<svg/);
  assert.doesNotMatch(errorHtml, /<img/);
});

test('HostBrowserViewport status pill covers initial connecting, stalled connecting, reconnecting, and interactive CSS', async () => {
  const { HOST_BROWSER_CONNECT_STALL_MS, resolveHostBrowserStatusPill } = await import(
    '../src/components/HostBrowserViewport'
  );

  assert.ok(HOST_BROWSER_CONNECT_STALL_MS > 0);

  // Initial connecting before first frame: visible pill, no reconnect button yet
  assert.deepEqual(resolveHostBrowserStatusPill('connecting', false, false), {
    visible: true,
    mode: 'connecting',
    showReconnectAction: false,
  });

  // Stalled connecting before first frame: visible pill with manual reconnect button
  assert.deepEqual(resolveHostBrowserStatusPill('connecting', false, true), {
    visible: true,
    mode: 'connecting',
    showReconnectAction: true,
  });

  // Connecting after frame already painted: hidden
  assert.deepEqual(resolveHostBrowserStatusPill('connecting', true, false), {
    visible: false,
  });

  // Connected: hidden
  assert.deepEqual(resolveHostBrowserStatusPill('connected', true, false), {
    visible: false,
  });

  // Reconnecting: always visible with manual reconnect button
  assert.deepEqual(resolveHostBrowserStatusPill('reconnecting', true, false), {
    visible: true,
    mode: 'reconnecting',
    showReconnectAction: true,
  });

  // CSS enables pointer-events on action pill and honors prefers-reduced-motion
  const css = readFileSync(resolve(consoleRoot, 'src/components/hi0-browser.css'), 'utf8');
  assert.match(css, /\.hi0-host-browser-status--action\s*\{[\s\S]*?pointer-events:\s*auto/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);

  // Reduced motion rules exist in new CSS primitives too
  const thumbCss = readFileSync(resolve(consoleRoot, 'src/components/output-thumbnail.css'), 'utf8');
  assert.match(thumbCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  const modalCss = readFileSync(
    resolve(consoleRoot, 'src/components/modal-suspense-fallback.css'),
    'utf8',
  );
  assert.match(modalCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});
