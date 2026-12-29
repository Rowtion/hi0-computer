import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkForHi0Update,
  clearUpdateCheckCache,
  compareSemver,
  DEFAULT_RELEASES_API_URL,
  DEFAULT_UPDATE_MANIFEST_URL,
  parseAllowedExternalHostUrl,
} from '../src/update-checker.js';
import { generateUpdateSigningKeyPair, signReleaseManifest } from '../src/update-signature.js';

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
  assert.equal(parseAllowedExternalHostUrl('https://github.com/Rowtion/hi0-evil/releases/latest'), null);
  assert.equal(parseAllowedExternalHostUrl('https://github.com/Rowtion/hi0-computer-evil'), null);
  assert.ok(parseAllowedExternalHostUrl('https://hi0.dev'));
  assert.ok(parseAllowedExternalHostUrl('https://dl.hi0.dev/releases/v0.1.0-alpha.2/Hi0.dmg'));
  assert.ok(parseAllowedExternalHostUrl('https://pomodoro-zen.hi0.app/'));
  assert.ok(parseAllowedExternalHostUrl('https://auth.openai.com/oauth/authorize'));
  assert.ok(parseAllowedExternalHostUrl('https://chatgpt.com'));

  assert.equal(parseAllowedExternalHostUrl('https://github.com/other/repo'), null);
  assert.equal(parseAllowedExternalHostUrl('http://github.com/Rowtion/hi0/releases/latest'), null);
  assert.equal(parseAllowedExternalHostUrl('https://evil.example.com/Rowtion/hi0'), null);
  assert.equal(parseAllowedExternalHostUrl('file:///etc/passwd'), null);
  assert.equal(parseAllowedExternalHostUrl('javascript:alert(1)'), null);
});

function abortableHang(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    let keepAlive: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      if (keepAlive) clearTimeout(keepAlive);
      reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    // Simulate an in-flight socket keeping the event loop alive while awaiting unref'd AbortSignal.timeout()
    keepAlive = setTimeout(() => {}, 60_000);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

test('checkForHi0Update gives GitHub Releases API fallback a fresh timeout budget after manifest timeout', async () => {
  clearUpdateCheckCache();
  const seenUrls: string[] = [];
  const signals: Array<AbortSignal | null | undefined> = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seenUrls.push(url);
    signals.push(init?.signal);
    if (url === DEFAULT_UPDATE_MANIFEST_URL) {
      return abortableHang(init?.signal);
    }
    assert.equal(url, DEFAULT_RELEASES_API_URL);
    assert.ok(init?.signal, 'fallback fetch must receive an AbortSignal');
    assert.equal(init.signal.aborted, false, 'fallback AbortSignal must not already be aborted');
    assert.notEqual(init.signal, signals[0], 'fallback fetch must use a fresh AbortController');
    return new Response(
      JSON.stringify([
        {
          tag_name: 'v0.5.0',
          name: 'Hi0 v0.5.0',
          draft: false,
          html_url: 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.5.0',
          assets: [
            {
              name: 'Hi0-0.5.0-arm64.dmg',
              browser_download_url:
                'https://github.com/Rowtion/hi0-computer/releases/download/v0.5.0/Hi0-0.5.0-arm64.dmg',
            },
          ],
        },
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const res = await checkForHi0Update({
    currentVersion: '0.4.0',
    force: true,
    platform: 'darwin',
    arch: 'arm64',
    requestTimeoutMs: 25,
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.source, 'github-api');
  assert.equal(res.latestVersion, '0.5.0');
  assert.equal(res.updateAvailable, true);
  assert.deepEqual(seenUrls, [DEFAULT_UPDATE_MANIFEST_URL, DEFAULT_RELEASES_API_URL]);

  // When both manifest and GitHub API fallback time out, Timeout error is preserved
  const allTimeoutFetch = (async (_input: string | URL | Request, init?: RequestInit) =>
    abortableHang(init?.signal)) as unknown as typeof fetch;

  const timeoutRes = await checkForHi0Update({
    currentVersion: '0.4.0',
    force: true,
    platform: 'darwin',
    arch: 'arm64',
    requestTimeoutMs: 20,
    fetchImpl: allTimeoutFetch,
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.error, 'Timeout');
});

test('checkForHi0Update fails over from custom mirror outages to DEFAULT_UPDATE_MANIFEST_URL for signed auto-updates and deduplicates identical mirror URLs', async () => {
  const prevMirror = process.env.HI0_UPDATE_MIRROR_URL;
  const kp = generateUpdateSigningKeyPair();
  const signedManifest = signReleaseManifest(
    {
      version: '0.5.0',
      releaseName: 'Hi0 v0.5.0',
      releaseUrl: 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.5.0',
      platforms: {
        'darwin-arm64': {
          url: 'https://dl.hi0.dev/releases/v0.5.0/Hi0-0.5.0-arm64.dmg',
          sha256: 'a'.repeat(64),
          sizeBytes: 60_000_000,
        },
      },
    },
    kp.privateKeyPem,
  );
  const mirrorManifestUrl = 'https://mirror.example.com/hi0/releases/latest.json';

  try {
    process.env.HI0_UPDATE_MIRROR_URL = 'https://mirror.example.com/hi0';
    clearUpdateCheckCache();

    // 1. Mirror HTTP 503 fails over to DEFAULT_UPDATE_MANIFEST_URL under forAutoApply: true
    const seenOn503: string[] = [];
    const res503 = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: kp.publicKeyBase64,
      forAutoApply: true,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        seenOn503.push(url);
        if (url === mirrorManifestUrl) {
          return new Response('mirror down', { status: 503 });
        }
        assert.equal(url, DEFAULT_UPDATE_MANIFEST_URL);
        return new Response(JSON.stringify(signedManifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    assert.equal(res503.ok, true);
    assert.equal(res503.source, 'manifest');
    assert.equal(res503.signatureVerified, true);
    assert.equal(res503.latestVersion, '0.5.0');
    assert.deepEqual(seenOn503, [mirrorManifestUrl, DEFAULT_UPDATE_MANIFEST_URL]);

    // 2. Mirror timeout fails over to DEFAULT_UPDATE_MANIFEST_URL with a fresh AbortSignal
    const seenOnTimeout: string[] = [];
    const resTimeoutFailover = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: kp.publicKeyBase64,
      forAutoApply: true,
      requestTimeoutMs: 25,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        seenOnTimeout.push(url);
        if (url === mirrorManifestUrl) {
          return abortableHang(init?.signal);
        }
        assert.equal(url, DEFAULT_UPDATE_MANIFEST_URL);
        assert.equal(init?.signal?.aborted, false);
        return new Response(JSON.stringify(signedManifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    assert.equal(resTimeoutFailover.ok, true);
    assert.equal(resTimeoutFailover.signatureVerified, true);
    assert.deepEqual(seenOnTimeout, [mirrorManifestUrl, DEFAULT_UPDATE_MANIFEST_URL]);

    // 3. Mirror invalid JSON fails over to DEFAULT_UPDATE_MANIFEST_URL
    const seenOnBadJson: string[] = [];
    const resBadJson = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: kp.publicKeyBase64,
      forAutoApply: true,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        seenOnBadJson.push(url);
        if (url === mirrorManifestUrl) {
          return new Response('<html>502 bad gateway</html>', { status: 200 });
        }
        return new Response(JSON.stringify(signedManifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    assert.equal(resBadJson.ok, true);
    assert.equal(resBadJson.signatureVerified, true);
    assert.deepEqual(seenOnBadJson, [mirrorManifestUrl, DEFAULT_UPDATE_MANIFEST_URL]);

    // 4. All manifest hosts returning non-OK statuses preserves HTTP status reporting under allowUnsignedFallback: false
    const allHttpFail = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: kp.publicKeyBase64,
      forAutoApply: true,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        return new Response('error', { status: url === mirrorManifestUrl ? 503 : 502 });
      }) as unknown as typeof fetch,
    });
    assert.equal(allHttpFail.ok, false);
    assert.match(allHttpFail.error ?? '', /HTTP 502/);
    assert.match(allHttpFail.error ?? '', /unsigned GitHub Releases API fallback is disallowed/i);

    // 5. Final manifest attempt aborting under allowUnsignedFallback: false preserves Timeout error
    const finalAbort = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: kp.publicKeyBase64,
      forAutoApply: true,
      requestTimeoutMs: 20,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === mirrorManifestUrl) {
          return new Response('mirror down', { status: 503 });
        }
        return abortableHang(init?.signal);
      }) as unknown as typeof fetch,
    });
    assert.equal(finalAbort.ok, false);
    assert.equal(finalAbort.error, 'Timeout');

    // 6. Deduplicate when HI0_UPDATE_MIRROR_URL resolves to DEFAULT_UPDATE_MANIFEST_URL
    process.env.HI0_UPDATE_MIRROR_URL = 'https://dl.hi0.dev/';
    const seenDedup: string[] = [];
    const dedupRes = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: kp.publicKeyBase64,
      forAutoApply: true,
      fetchImpl: (async (input: string | URL | Request) => {
        seenDedup.push(String(input));
        return new Response('unavailable', { status: 503 });
      }) as unknown as typeof fetch,
    });
    assert.equal(dedupRes.ok, false);
    assert.deepEqual(seenDedup, [DEFAULT_UPDATE_MANIFEST_URL]);
    assert.match(dedupRes.error ?? '', /HTTP 503/);
  } finally {
    if (prevMirror === undefined) {
      delete process.env.HI0_UPDATE_MIRROR_URL;
    } else {
      process.env.HI0_UPDATE_MIRROR_URL = prevMirror;
    }
  }
});

test('checkForHi0Update fails closed without mirror failover on forged signature or disallowed unsigned array', async () => {
  const prevMirror = process.env.HI0_UPDATE_MIRROR_URL;
  const kp = generateUpdateSigningKeyPair();
  const mirrorManifestUrl = 'https://mirror.example.com/hi0/releases/latest.json';

  try {
    process.env.HI0_UPDATE_MIRROR_URL = 'https://mirror.example.com/hi0';
    clearUpdateCheckCache();

    // 1. Forged Ed25519 signature on mirror fails closed immediately without trying DEFAULT_UPDATE_MANIFEST_URL
    const seenForged: string[] = [];
    const forgedRes = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: kp.publicKeyBase64,
      forAutoApply: true,
      fetchImpl: (async (input: string | URL | Request) => {
        seenForged.push(String(input));
        return new Response(
          JSON.stringify({
            version: '0.5.0',
            platforms: {
              'darwin-arm64': {
                url: 'https://mirror.example.com/hi0/Hi0-0.5.0.dmg',
                sha256: 'b'.repeat(64),
              },
            },
            signatureAlg: 'ed25519',
            signature: 'forged-invalid-signature',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });
    assert.equal(forgedRes.ok, false);
    assert.equal(forgedRes.signatureVerified, false);
    assert.match(forgedRes.error ?? '', /signature rejected/i);
    assert.deepEqual(seenForged, [mirrorManifestUrl]);

    // 2. Unsigned GitHub array from mirror under allowUnsignedFallback: false fails closed without failover
    const seenArray: string[] = [];
    const arrayRes = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      allowUnsignedFallback: false,
      fetchImpl: (async (input: string | URL | Request) => {
        seenArray.push(String(input));
        return new Response(JSON.stringify([{ tag_name: 'v0.5.0' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    assert.equal(arrayRes.ok, false);
    assert.match(arrayRes.error ?? '', /unsigned GitHub API payload rejected/i);
    assert.deepEqual(seenArray, [mirrorManifestUrl]);
  } finally {
    if (prevMirror === undefined) {
      delete process.env.HI0_UPDATE_MIRROR_URL;
    } else {
      process.env.HI0_UPDATE_MIRROR_URL = prevMirror;
    }
  }
});

test('checkForHi0Update returns releaseUrl and canSelfUpdate=false for Windows portable builds while keeping setup.exe for Inno Setup installs', async () => {
  const prevSubject = process.env.HI0_WINDOWS_SIGNER_SUBJECT;
  const kp = generateUpdateSigningKeyPair();
  const releaseUrl = 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.6.0';
  const setupUrl = 'https://dl.hi0.dev/releases/v0.6.0/Hi0-0.6.0-win-x64-setup.exe';
  const signedManifest = signReleaseManifest(
    {
      version: '0.6.0',
      releaseName: 'Hi0 v0.6.0',
      releaseUrl,
      platforms: {
        'win32-x64': {
          url: setupUrl,
          sha256: 'e'.repeat(64),
          sizeBytes: 85_000_000,
        },
      },
    },
    kp.privateKeyPem,
  );

  try {
    process.env.HI0_WINDOWS_SIGNER_SUBJECT = 'CN=Hi0 Computer';
    clearUpdateCheckCache();

    const manifestFetch = (async () =>
      new Response(JSON.stringify(signedManifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    const portableManifestRes = await checkForHi0Update({
      currentVersion: '0.5.0',
      force: true,
      platform: 'win32',
      arch: 'x64',
      windowsPackageFormat: 'portable',
      publicKey: kp.publicKeyBase64,
      fetchImpl: manifestFetch,
    });
    assert.equal(portableManifestRes.ok, true);
    assert.equal(portableManifestRes.updateAvailable, true);
    assert.equal(portableManifestRes.canSelfUpdate, false);
    assert.equal(portableManifestRes.downloadUrl, releaseUrl);
    assert.equal(portableManifestRes.sha256, null);
    assert.equal(portableManifestRes.sizeBytes, null);

    const installerManifestRes = await checkForHi0Update({
      currentVersion: '0.5.0',
      force: true,
      platform: 'win32',
      arch: 'x64',
      windowsPackageFormat: 'installer',
      publicKey: kp.publicKeyBase64,
      fetchImpl: manifestFetch,
    });
    assert.equal(installerManifestRes.ok, true);
    assert.equal(installerManifestRes.updateAvailable, true);
    assert.notEqual(installerManifestRes.canSelfUpdate, false);
    assert.equal(installerManifestRes.downloadUrl, setupUrl);
    assert.equal(installerManifestRes.sha256, 'e'.repeat(64));
    assert.equal(installerManifestRes.sizeBytes, 85_000_000);

    // Also verify GitHub Releases API fallback returns releaseUrl (not setup.exe) for portable Windows
    const githubFallbackFetch = (async (input: string | URL | Request) => {
      if (String(input).includes('latest.json')) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(
        JSON.stringify([
          {
            tag_name: 'v0.6.0',
            name: 'Hi0 v0.6.0',
            draft: false,
            html_url: releaseUrl,
            assets: [
              {
                name: 'Hi0-0.6.0-win-x64-setup.exe',
                browser_download_url: setupUrl,
              },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const portableApiRes = await checkForHi0Update({
      currentVersion: '0.5.0',
      force: true,
      platform: 'win32',
      arch: 'x64',
      windowsPackageFormat: 'portable',
      requireSignature: false,
      allowUnsignedFallback: true,
      fetchImpl: githubFallbackFetch,
    });
    assert.equal(portableApiRes.ok, true);
    assert.equal(portableApiRes.source, 'github-api');
    assert.equal(portableApiRes.canSelfUpdate, false);
    assert.equal(portableApiRes.downloadUrl, releaseUrl);
  } finally {
    if (prevSubject === undefined) {
      delete process.env.HI0_WINDOWS_SIGNER_SUBJECT;
    } else {
      process.env.HI0_WINDOWS_SIGNER_SUBJECT = prevSubject;
    }
  }
});

test('checkForHi0Update maps both TimeoutError and AbortError to Timeout across manifest and fallback paths', async () => {
  for (const createErr of [
    () => new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
  ]) {
    clearUpdateCheckCache();
    const rejectFetch = (async () => {
      throw createErr();
    }) as unknown as typeof fetch;

    const manifestOnlyRes = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      allowUnsignedFallback: false,
      fetchImpl: rejectFetch,
    });
    assert.equal(manifestOnlyRes.ok, false);
    assert.equal(manifestOnlyRes.error, 'Timeout');

    const fallbackRes = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      allowUnsignedFallback: true,
      fetchImpl: rejectFetch,
    });
    assert.equal(fallbackRes.ok, false);
    assert.equal(fallbackRes.error, 'Timeout');
  }
});
