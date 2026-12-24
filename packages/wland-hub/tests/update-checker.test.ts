import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkForHi0Update,
  clearUpdateCheckCache,
  compareSemver,
  parseAllowedExternalHostUrl,
} from '../src/update-checker.js';

test('compareSemver orders alpha, beta, and stable releases accurately', () => {
  assert.ok(compareSemver('0.1.0-alpha.2', '0.1.0-alpha.1') > 0);
  assert.ok(compareSemver('0.1.0-alpha.10', '0.1.0-alpha.2') > 0);
  assert.ok(compareSemver('0.1.0-beta.1', '0.1.0-alpha.9') > 0);
  assert.ok(compareSemver('0.1.0', '0.1.0-beta.1') > 0);
  assert.ok(compareSemver('0.2.0', '0.1.9') > 0);
  assert.equal(compareSemver('v0.1.0-alpha.1', '0.1.0-alpha.1'), 0);
});

test('checkForHi0Update picks highest non-draft release and DMG asset URL', async () => {
  clearUpdateCheckCache();
  const mockFetch = (async () =>
    new Response(
      JSON.stringify([
        {
          tag_name: 'v0.1.0-alpha.99',
          draft: true,
          prerelease: true,
          html_url: 'https://github.com/Rowtion/hi0/releases/tag/v0.1.0-alpha.99',
        },
        {
          tag_name: 'v0.1.0-alpha.2',
          name: 'Hi0 v0.1.0-alpha.2',
          draft: false,
          prerelease: true,
          html_url: 'https://github.com/Rowtion/hi0/releases/tag/v0.1.0-alpha.2',
          published_at: '2026-12-04T00:00:00Z',
          body: 'Bug fixes and speed improvements.',
          assets: [
            {
              name: 'Hi0-0.1.0-alpha.2-arm64.dmg',
              browser_download_url:
                'https://github.com/Rowtion/hi0/releases/download/v0.1.0-alpha.2/Hi0-0.1.0-alpha.2-arm64.dmg',
            },
            {
              name: 'Hi0-0.1.0-alpha.2-win-x64-setup.exe',
              browser_download_url:
                'https://github.com/Rowtion/hi0/releases/download/v0.1.0-alpha.2/Hi0-0.1.0-alpha.2-win-x64-setup.exe',
            },
          ],
        },
        {
          tag_name: 'v0.1.0-alpha.1',
          draft: false,
          prerelease: true,
          html_url: 'https://github.com/Rowtion/hi0/releases/tag/v0.1.0-alpha.1',
        },
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

  const res = await checkForHi0Update({
    currentVersion: '0.1.0-alpha.1',
    force: true,
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.updateAvailable, true);
  assert.equal(res.latestVersion, '0.1.0-alpha.2');
  const expectedUrl =
    process.platform === 'win32'
      ? 'https://github.com/Rowtion/hi0/releases/download/v0.1.0-alpha.2/Hi0-0.1.0-alpha.2-win-x64-setup.exe'
      : process.platform === 'darwin'
        ? 'https://github.com/Rowtion/hi0/releases/download/v0.1.0-alpha.2/Hi0-0.1.0-alpha.2-arm64.dmg'
        : 'https://github.com/Rowtion/hi0/releases/tag/v0.1.0-alpha.2';
  assert.equal(res.downloadUrl, expectedUrl);
  assert.equal(res.notes, 'Bug fixes and speed improvements.');

  const upToDate = await checkForHi0Update({
    currentVersion: '0.1.0-alpha.2',
    force: true,
    fetchImpl: mockFetch,
  });
  assert.equal(upToDate.ok, true);
  assert.equal(upToDate.updateAvailable, false);
});

test('parseAllowedExternalHostUrl permits official Hi0 release & OAuth HTTPS URLs only', () => {
  assert.ok(
    parseAllowedExternalHostUrl(
      'https://github.com/Rowtion/hi0-computer/releases/download/v0.1.0-alpha.2/Hi0-0.1.0-alpha.2-arm64.dmg',
    ),
  );
  assert.ok(parseAllowedExternalHostUrl('https://github.com/Rowtion/hi0-computer/releases/latest'));
  // Legacy Rowtion/hi0 URLs remain allowed across repository rename
  assert.ok(
    parseAllowedExternalHostUrl(
      'https://github.com/Rowtion/hi0/releases/download/v0.1.0-alpha.2/Hi0-0.1.0-alpha.2-arm64.dmg',
    ),
  );
  assert.ok(parseAllowedExternalHostUrl('https://github.com/Rowtion/hi0/releases/latest'));
  assert.equal(
    parseAllowedExternalHostUrl('https://github.com/Rowtion/hi0-evil/releases/latest'),
    null,
  );
  assert.equal(parseAllowedExternalHostUrl('https://github.com/Rowtion/hi0-computer-evil'), null);
  assert.ok(parseAllowedExternalHostUrl('https://hi0.app'));
  assert.ok(parseAllowedExternalHostUrl('https://dl.hi0.app/releases/v0.1.0-alpha.2/Hi0.dmg'));
  assert.ok(parseAllowedExternalHostUrl('https://auth.openai.com/oauth/authorize'));
  assert.ok(parseAllowedExternalHostUrl('https://chatgpt.com'));

  assert.equal(parseAllowedExternalHostUrl('https://github.com/other/repo'), null);
  assert.equal(parseAllowedExternalHostUrl('http://github.com/Rowtion/hi0/releases/latest'), null);
  assert.equal(parseAllowedExternalHostUrl('https://evil.example.com/Rowtion/hi0'), null);
  assert.equal(parseAllowedExternalHostUrl('file:///etc/passwd'), null);
  assert.equal(parseAllowedExternalHostUrl('javascript:alert(1)'), null);
});
