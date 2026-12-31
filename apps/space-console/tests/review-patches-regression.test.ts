import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDisplayWsUrl, parseDisplayViewerModeFromSearch } from '../src/lib/display-ws-url.js';
import { buildHostBrowserWsUrl } from '../src/components/host-browser-helpers.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('PATCH-01: index.html CSP frame-src allows http://*.devport.localhost:* and removes retired hi0.localhost', () => {
  const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(cspMatch, 'index.html must define a Content-Security-Policy meta tag');
  const csp = cspMatch[1]!;

  assert.equal(csp.includes('hi0.localhost'), false, 'CSP must not allow retired hi0.localhost origins');
  const frameSrcMatch = csp.match(/frame-src\s+([^;]+)/i);
  assert.ok(frameSrcMatch, 'CSP must include frame-src');
  assert.ok(
    frameSrcMatch[1]!.includes('http://*.devport.localhost:*'),
    `frame-src must allow http://*.devport.localhost:* (got: ${frameSrcMatch[1]})`,
  );
});

test('PATCH-02: frontend MCP installers request previewOnly diff and send explicit confirmWrite: true', () => {
  const dialogSrc = readFileSync(resolve(ROOT, 'src/settings/HostMcpDiffConfirmDialog.tsx'), 'utf8');
  const extSectionSrc = readFileSync(resolve(ROOT, 'src/settings/ExternalMcpSettingsSection.tsx'), 'utf8');
  const extRowSrc = readFileSync(resolve(ROOT, 'src/settings/ExternalAgentAccessRow.tsx'), 'utf8');
  const onboardingSrc = readFileSync(resolve(ROOT, 'src/onboarding/Hi0Onboarding.tsx'), 'utf8');

  assert.match(dialogSrc, /previewOnly:\s*true/);
  assert.match(dialogSrc, /confirmWrite:\s*true,\s*approvedDiffHash/);
  assert.match(extSectionSrc, /HostMcpDiffConfirmDialog/);
  assert.match(extRowSrc, /enabled:\s*next,\s*confirmWrite:\s*true/);
  assert.match(onboardingSrc, /enabled:\s*true,\s*confirmWrite:\s*true/);
  assert.match(onboardingSrc, /previewOnly:\s*true/);
  assert.match(onboardingSrc, /confirmWrite:\s*true/);
});

test('PATCH-04: /ws/display and /ws/host-browser wire ?surface= unicast filter and passivePreview=1 end-to-end', () => {
  const parsed = parseDisplayViewerModeFromSearch('?surface=app-1,app-2&surface=app-2&passivePreview=1');
  assert.deepEqual(parsed.surfaces, ['app-1', 'app-2']);
  assert.equal(parsed.passivePreview, true);

  const miniParsed = parseDisplayViewerModeFromSearch('?mini=1');
  assert.equal(miniParsed.passivePreview, true);
  assert.equal(miniParsed.surfaces, undefined);

  const displayUrl = buildDisplayWsUrl('http:', '127.0.0.1:1108', 'mini-viewer', {
    surfaces: ['surf-1', 'surf-2'],
    passivePreview: true,
  });
  assert.equal(
    displayUrl,
    'ws://127.0.0.1:1108/ws/display?clientId=mini-viewer&surface=surf-1%2Csurf-2&passivePreview=1',
  );

  const browserUrl = buildHostBrowserWsUrl('http:', '127.0.0.1:1108', 'mini-viewer', {
    passivePreview: true,
  });
  assert.equal(
    browserUrl,
    'ws://127.0.0.1:1108/ws/host-browser?clientId=mini-viewer&passivePreview=1',
  );

  const appSrc = readFileSync(resolve(ROOT, 'src/App.tsx'), 'utf8');
  const stageSrc = readFileSync(resolve(ROOT, 'src/WlandStage.tsx'), 'utf8');
  const viewportSrc = readFileSync(resolve(ROOT, 'src/components/HostBrowserViewport.tsx'), 'utf8');

  assert.match(appSrc, /subscribedSurfaces=\{displayViewerMode\.surfaces\}/);
  assert.match(appSrc, /passivePreview=\{displayViewerMode\.passivePreview\}/);
  assert.match(stageSrc, /buildDisplayWsUrl\(/);
  assert.match(stageSrc, /passivePreview=\{effectivePassivePreview\}/);
  assert.match(viewportSrc, /if \(passivePreviewRef\.current\) return;/);
  assert.match(viewportSrc, /passivePreview:\s*passivePreviewRef\.current/);
});
