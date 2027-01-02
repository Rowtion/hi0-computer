import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const stubLoaderSource = `
export async function load(url, context, nextLoad) {
  if (url.endsWith('.css')) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  if (url.endsWith('.svg') || url.includes('?raw')) {
    return { format: 'module', shortCircuit: true, source: 'export default "";' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(stubLoaderSource)}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(__dirname, '../src');

test('NetworkSettingsSection splits credentials with masked password input, dirty tracking, and Discard/Save controls', () => {
  const sectionSrc = readFileSync(join(SRC_DIR, 'settings/NetworkSettingsSection.tsx'), 'utf8');
  const fusionSettingsSrc = readFileSync(join(SRC_DIR, 'fusion/FusionSettingsApp.tsx'), 'utf8');

  // Split auth row with masked password input and Keep/Replace/Clear controls
  assert.match(sectionSrc, /data-testid="proxy-auth-row"/);
  assert.match(sectionSrc, /type="password"/);
  assert.match(sectionSrc, /proxyAuthAction === 'keep'/);
  assert.match(sectionSrc, /proxyAuthAction === 'replace'/);
  assert.match(sectionSrc, /proxyAuthAction === 'clear'/);
  assert.match(sectionSrc, /proxyAuth:\s*buildProxyAuthPayload\(\)/);

  // Dirty-state tracking: Save disabled when clean, Discard shown when dirty, unsaved badge beside test status
  assert.match(sectionSrc, /disabled=\{savingProxy \|\| testingProxy \|\| !isProxyDirty\}/);
  assert.match(sectionSrc, /data-action="discard-proxy-draft"/);
  assert.match(sectionSrc, /data-testid="proxy-unsaved-badge"/);

  // FusionSettingsApp mounts LazyNetworkSettingsSection inside Advanced disclosure
  assert.match(fusionSettingsSrc, /<LazyNetworkSettingsSection active=\{openDisclosures\.network\} \/>/);
});
