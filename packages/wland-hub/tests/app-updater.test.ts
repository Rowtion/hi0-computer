import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildLinuxAtomicSwapScript,
  buildMacAtomicSwapScript,
  HI0_GITHUB_RELEASES_URL,
  isAllowedUpdateDownloadUrl,
  isValidSelfUpdateTargetApp,
  MacAppUpdater,
  moveFileSyncWithCrossDeviceFallback,
  type WindowsUpdateHandoffManifest,
} from '../src/app-updater.js';
import { createHubServer } from '../src/server.js';
import {
  checkForHi0Update,
  clearUpdateCheckCache,
  DEFAULT_UPDATE_MANIFEST_URL,
} from '../src/update-checker.js';
import { generateUpdateSigningKeyPair, signReleaseManifest } from '../src/update-signature.js';

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeByteResponse(buf: Buffer, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(buf));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-length': String(buf.byteLength) },
  });
}

function createFakeAppBundle(dir: string, name = 'Hi0.app'): string {
  const appPath = join(dir, name);
  mkdirSync(join(appPath, 'Contents'), { recursive: true });
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<plist></plist>');
  return appPath;
}

test('isAllowedUpdateDownloadUrl permits only official Hi0 release HTTPS hosts (redirect hosts only on redirects)', () => {
  assert.equal(isAllowedUpdateDownloadUrl('https://dl.hi0.dev/Hi0-0.1.3.dmg'), true);
  assert.equal(
    isAllowedUpdateDownloadUrl('https://github.com/Rowtion/hi0-computer/releases/download/v0.1.3/Hi0-0.1.3.dmg'),
    true,
  );
  // Keep legacy Rowtion/hi0 release URL compatibility across repository rename
  assert.equal(
    isAllowedUpdateDownloadUrl('https://github.com/Rowtion/hi0/releases/download/v0.1.3/Hi0-0.1.3.dmg'),
    true,
  );
  assert.equal(
    isAllowedUpdateDownloadUrl('https://github.com/Rowtion/hi0-evil/releases/download/v0.1.3/Hi0-0.1.3.dmg'),
    false,
  );
  // Arbitrary GitHub release CDN assets are NOT allowed as initial URLs (prevents arbitrary repo downloads)
  assert.equal(
    isAllowedUpdateDownloadUrl('https://objects.githubusercontent.com/some/asset.dmg'),
    false,
  );
  // Redirect hops from official GitHub release URLs to GitHub's CDN remain allowed
  assert.equal(
    isAllowedUpdateDownloadUrl('https://objects.githubusercontent.com/some/asset.dmg', {
      allowRedirectHosts: true,
    }),
    true,
  );
  assert.equal(isAllowedUpdateDownloadUrl('http://dl.hi0.dev/Hi0-0.1.3.dmg'), false);
  assert.equal(isAllowedUpdateDownloadUrl('https://evil.example.com/Hi0-0.1.3.dmg'), false);
  assert.equal(isAllowedUpdateDownloadUrl('https://github.com/evil/hi0/releases/download/v1/x.dmg'), false);
});

test('isValidSelfUpdateTargetApp rejects DMG mounts, AppTranslocation, and non-macOS', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-target-test-'));
  try {
    const appPath = createFakeAppBundle(root);
    assert.equal(isValidSelfUpdateTargetApp(appPath, 'darwin'), true);
    assert.equal(isValidSelfUpdateTargetApp(appPath, 'win32'), false);
    assert.equal(isValidSelfUpdateTargetApp('/Volumes/Hi0/Hi0.app', 'darwin'), false);
    assert.equal(
      isValidSelfUpdateTargetApp('/private/var/folders/x/AppTranslocation/abc/d/Hi0.app', 'darwin'),
      false,
    );
    assert.equal(isValidSelfUpdateTargetApp(join(root, 'not-an-app'), 'darwin'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkForHi0Update reads R2 latest.json manifest with sha256 and falls back to GitHub API on failure', async () => {
  clearUpdateCheckCache();
  const manifestFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('latest.json')) {
      return new Response(
        JSON.stringify({
          version: '0.1.3',
          releaseName: 'Hi0 v0.1.3',
          releaseUrl: 'https://github.com/Rowtion/hi0/releases/tag/v0.1.3',
          publishedAt: '2026-12-06T00:00:00Z',
          notes: 'Native in-app self-updater.',
          platforms: {
            'darwin-arm64': {
              url: 'https://dl.hi0.dev/Hi0-0.1.3.dmg',
              sha256: 'a'.repeat(64),
              sizeBytes: 60000000,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error('Should not call GitHub when R2 manifest succeeds');
  }) as unknown as typeof fetch;

  const res = await checkForHi0Update({
    currentVersion: '0.1.2',
    force: true,
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: manifestFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.updateAvailable, true);
  assert.equal(res.latestVersion, '0.1.3');
  assert.equal(res.downloadUrl, 'https://dl.hi0.dev/Hi0-0.1.3.dmg');
  assert.equal(res.sha256, 'a'.repeat(64));
  assert.equal(res.sizeBytes, 60000000);

  // Fallback test when manifest returns 503
  const fallbackFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('latest.json')) {
      return new Response('unavailable', { status: 503 });
    }
    return new Response(
      JSON.stringify([
        {
          tag_name: 'v0.1.4',
          name: 'Hi0 v0.1.4',
          draft: false,
          html_url: 'https://github.com/Rowtion/hi0/releases/tag/v0.1.4',
          assets: [
            {
              name: 'Hi0-0.1.4.dmg',
              browser_download_url: 'https://github.com/Rowtion/hi0/releases/download/v0.1.4/Hi0-0.1.4.dmg',
            },
          ],
        },
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const fallbackRes = await checkForHi0Update({
    currentVersion: '0.1.2',
    force: true,
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: fallbackFetch,
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.latestVersion, '0.1.4');
  assert.equal(
    fallbackRes.downloadUrl,
    'https://github.com/Rowtion/hi0/releases/download/v0.1.4/Hi0-0.1.4.dmg',
  );

  // Fallback test when manifest times out (must allocate a fresh AbortController for GitHub API)
  const timeoutFallbackFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('latest.json')) {
      return new Promise<Response>((_resolve, reject) => {
        let keepAlive: ReturnType<typeof setTimeout> | null = null;
        const onAbort = () => {
          if (keepAlive) clearTimeout(keepAlive);
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        };
        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        // Simulate an in-flight socket keeping the event loop alive while awaiting unref'd AbortSignal.timeout()
        keepAlive = setTimeout(() => {}, 60_000);
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    assert.equal(init?.signal?.aborted, false, 'GitHub API fallback must not receive an aborted signal');
    return new Response(
      JSON.stringify([
        {
          tag_name: 'v0.1.5',
          name: 'Hi0 v0.1.5',
          draft: false,
          html_url: 'https://github.com/Rowtion/hi0/releases/tag/v0.1.5',
          assets: [
            {
              name: 'Hi0-0.1.5.dmg',
              browser_download_url: 'https://github.com/Rowtion/hi0/releases/download/v0.1.5/Hi0-0.1.5.dmg',
            },
          ],
        },
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const timeoutFallbackRes = await checkForHi0Update({
    currentVersion: '0.1.2',
    force: true,
    platform: 'darwin',
    arch: 'arm64',
    requestTimeoutMs: 25,
    fetchImpl: timeoutFallbackFetch,
  });
  assert.equal(timeoutFallbackRes.ok, true);
  assert.equal(timeoutFallbackRes.source, 'github-api');
  assert.equal(timeoutFallbackRes.latestVersion, '0.1.5');
  assert.equal(
    timeoutFallbackRes.downloadUrl,
    'https://github.com/Rowtion/hi0/releases/download/v0.1.5/Hi0-0.1.5.dmg',
  );
});

test('POST /api/system/update-download fails over from custom mirror outage to DEFAULT_UPDATE_MANIFEST_URL and fails closed on forged mirror signatures', async () => {
  const prevMirror = process.env.HI0_UPDATE_MIRROR_URL;
  const prevEnvKey = process.env.HI0_UPDATE_PUBLIC_KEY;
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-mirror-failover-'));
  const targetApp = createFakeAppBundle(root, 'Hi0.app');
  const kp = generateUpdateSigningKeyPair();
  const signedManifest = signReleaseManifest(
    {
      version: '0.5.0',
      releaseName: 'Hi0 v0.5.0',
      releaseUrl: 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.5.0',
      platforms: {
        'darwin-arm64': {
          url: 'https://dl.hi0.dev/releases/v0.5.0/Hi0-0.5.0-arm64.dmg',
          sha256: 'c'.repeat(64),
          sizeBytes: 60_000_000,
        },
      },
    },
    kp.privateKeyPem,
  );
  const mirrorManifestUrl = 'https://mirror.corp.example.com/hi0/releases/latest.json';

  try {
    process.env.HI0_UPDATE_MIRROR_URL = 'https://mirror.corp.example.com/hi0';
    process.env.HI0_UPDATE_PUBLIC_KEY = kp.publicKeyBase64;
    clearUpdateCheckCache();

    let startDownloadCalls = 0;
    const updater = new MacAppUpdater({
      cacheDir: join(root, 'cache'),
      targetAppPath: targetApp,
      shellPid: 42424,
      platform: 'darwin',
    });
    updater.startDownload = (opts) => {
      startDownloadCalls += 1;
      return {
        phase: 'downloading',
        targetVersion: opts.version,
        downloadedBytes: 0,
        totalBytes: opts.sizeBytes ?? 0,
        percent: 0,
        speedBps: 0,
        stagedAppPath: null,
        error: null,
        updatedAt: Date.now(),
      };
    };

    // 1. Custom mirror returns 503 -> checkForHi0Update fails over to signed DEFAULT_UPDATE_MANIFEST_URL -> HTTP 200
    const failoverUrls: string[] = [];
    const hubFailover = await createHubServer({
      port: 0,
      appUpdater: updater,
      checkForUpdate: (opts) =>
        checkForHi0Update({
          ...opts,
          currentVersion: '0.4.0',
          platform: 'darwin',
          arch: 'arm64',
          fetchImpl: (async (input: string | URL | Request) => {
            const url = String(input);
            failoverUrls.push(url);
            if (url === mirrorManifestUrl) {
              return new Response('mirror unavailable', { status: 503 });
            }
            assert.equal(url, DEFAULT_UPDATE_MANIFEST_URL);
            return new Response(JSON.stringify(signedManifest), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }) as unknown as typeof fetch,
        }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${hubFailover.port}/api/system/update-download`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hubFailover.sessionToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 200);
      assert.equal(startDownloadCalls, 1);
      assert.deepEqual(failoverUrls, [mirrorManifestUrl, DEFAULT_UPDATE_MANIFEST_URL]);
    } finally {
      await hubFailover.close();
    }

    // 2. Custom mirror returns forged signature -> fails closed without fetching DEFAULT_UPDATE_MANIFEST_URL -> HTTP 400
    startDownloadCalls = 0;
    const forgedUrls: string[] = [];
    const hubForged = await createHubServer({
      port: 0,
      appUpdater: updater,
      checkForUpdate: (opts) =>
        checkForHi0Update({
          ...opts,
          currentVersion: '0.4.0',
          platform: 'darwin',
          arch: 'arm64',
          fetchImpl: (async (input: string | URL | Request) => {
            const url = String(input);
            forgedUrls.push(url);
            return new Response(
              JSON.stringify({
                ...signedManifest,
                signature: 'forged-invalid-signature',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }) as unknown as typeof fetch,
        }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${hubForged.port}/api/system/update-download`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hubForged.sessionToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; error?: string };
      assert.equal(body.ok, false);
      assert.match(body.error ?? '', /signature/i);
      assert.equal(startDownloadCalls, 0);
      assert.ok(forgedUrls.length >= 1);
      assert.ok(
        forgedUrls.every((u) => u === mirrorManifestUrl),
        'forged mirror signature must fail closed without failing over to default manifest',
      );
    } finally {
      await hubForged.close();
    }
  } finally {
    if (prevMirror === undefined) {
      delete process.env.HI0_UPDATE_MIRROR_URL;
    } else {
      process.env.HI0_UPDATE_MIRROR_URL = prevMirror;
    }
    if (prevEnvKey === undefined) {
      delete process.env.HI0_UPDATE_PUBLIC_KEY;
    } else {
      process.env.HI0_UPDATE_PUBLIC_KEY = prevEnvKey;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('MacAppUpdater downloads, verifies SHA-256 + codesign TeamID + spctl, and spawns atomic swap script', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-updater-ok-'));
  const spawnedScripts: string[] = [];
  try {
    const targetApp = createFakeAppBundle(root, 'Hi0.app');
    const dmgBytes = Buffer.from('fake-notarized-hi0-dmg-payload');
    const dmgSha = sha256Hex(dmgBytes);
    const cmds: string[] = [];

    const updater = new MacAppUpdater({
      cacheDir: join(root, 'cache'),
      targetAppPath: targetApp,
      shellPid: 99999,
      platform: 'darwin',
      fetchFn: async () => makeByteResponse(dmgBytes),
      execFileFn: async (file, args) => {
        cmds.push(`${file} ${args[0] ?? ''}`);
        if (file === 'hdiutil' && args[0] === 'attach') {
          const mountPoint = args[args.indexOf('-mountpoint') + 1]!;
          createFakeAppBundle(mountPoint, 'Hi0.app');
          return { stdout: '', stderr: '' };
        }
        if (file === 'ditto') {
          createFakeAppBundle(join(args[1]!, '..'), 'Hi0.app');
          return { stdout: '', stderr: '' };
        }
        if (file === 'codesign' && args[0] === '-dvv') {
          return {
            stdout: '',
            stderr: 'Identifier=app.hi0.space\nTeamIdentifier=DCPB7FM7QK\n',
          };
        }
        return { stdout: 'accepted', stderr: '' };
      },
      spawnDetachedFn: (scriptPath) => {
        spawnedScripts.push(scriptPath);
      },
    });

    assert.equal(updater.canSelfUpdate(), true);
    const snap = await updater.downloadAndStage({
      version: '0.1.3',
      url: 'https://dl.hi0.dev/Hi0-0.1.3.dmg',
      sha256: dmgSha,
      sizeBytes: dmgBytes.byteLength,
    });
    assert.equal(snap.phase, 'ready_to_restart');
    assert.ok(snap.stagedAppPath && existsSync(snap.stagedAppPath));
    assert.equal(join(snap.stagedAppPath!, '..', '..'), root);
    assert.ok(cmds.includes('codesign --verify'));
    assert.ok(cmds.includes('codesign -dvv'));
    assert.ok(cmds.includes('spctl -a'));

    const applied = updater.applyUpdateAndRestart();
    assert.equal(applied.phase, 'applying');
    assert.equal(spawnedScripts.length, 1);
    const scriptBody = readFileSync(spawnedScripts[0]!, 'utf8');
    assert.match(scriptBody, /SHELL_PID='99999'/);
    assert.match(scriptBody, /with administrator privileges/);
    assert.match(scriptBody, /\/usr\/bin\/open -n "\$TARGET" --args --show-window/);
    rmSync(join(spawnedScripts[0]!, '..'), { recursive: true, force: true });
    rmSync(join(snap.stagedAppPath!, '..'), { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('MacAppUpdater rejects tampered SHA-256 and wrong Apple Team ID', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-updater-reject-'));
  try {
    const targetApp = createFakeAppBundle(root, 'Hi0.app');
    const dmgBytes = Buffer.from('tampered-bytes');

    // 1. Wrong SHA-256
    const updaterSha = new MacAppUpdater({
      cacheDir: join(root, 'cache1'),
      targetAppPath: targetApp,
      platform: 'darwin',
      fetchFn: async () => makeByteResponse(dmgBytes),
      execFileFn: async () => {
        throw new Error('Should not mount DMG when SHA-256 mismatches');
      },
    });
    const badShaSnap = await updaterSha.downloadAndStage({
      version: '0.1.3',
      url: 'https://dl.hi0.dev/Hi0-0.1.3.dmg',
      sha256: 'f'.repeat(64),
    });
    assert.equal(badShaSnap.phase, 'error');
    assert.match(badShaSnap.error ?? '', /checksum mismatch/i);

    // 2. Wrong Apple Team ID
    const updaterTeam = new MacAppUpdater({
      cacheDir: join(root, 'cache2'),
      targetAppPath: targetApp,
      platform: 'darwin',
      fetchFn: async () => makeByteResponse(dmgBytes),
      execFileFn: async (file, args) => {
        if (file === 'hdiutil' && args[0] === 'attach') {
          createFakeAppBundle(args[args.indexOf('-mountpoint') + 1]!, 'Hi0.app');
          return { stdout: '', stderr: '' };
        }
        if (file === 'ditto') {
          createFakeAppBundle(join(args[1]!, '..'), 'Hi0.app');
          return { stdout: '', stderr: '' };
        }
        if (file === 'codesign' && args[0] === '-dvv') {
          return { stdout: '', stderr: 'Identifier=app.hi0.space\nTeamIdentifier=WRONGTEAM9\n' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    const badTeamSnap = await updaterTeam.downloadAndStage({
      version: '0.1.3',
      url: 'https://dl.hi0.dev/Hi0-0.1.3.dmg',
      sha256: sha256Hex(dmgBytes),
    });
    assert.equal(badTeamSnap.phase, 'error');
    assert.match(badTeamSnap.error ?? '', /Team ID/i);
    assert.equal(badTeamSnap.stagedAppPath, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Hub HTTP endpoints expose update-status, update-download, and update-apply', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-updater-'));
  const targetApp = createFakeAppBundle(root, 'Hi0.app');
  const dmgBytes = Buffer.from('hub-dmg-fixture');
  const spawned: string[] = [];

  const updater = new MacAppUpdater({
    cacheDir: join(root, 'cache'),
    targetAppPath: targetApp,
    shellPid: 42424,
    platform: 'darwin',
    fetchFn: async () => makeByteResponse(dmgBytes),
    execFileFn: async (file, args) => {
      if (file === 'hdiutil' && args[0] === 'attach') {
        createFakeAppBundle(args[args.indexOf('-mountpoint') + 1]!, 'Hi0.app');
      } else if (file === 'ditto') {
        createFakeAppBundle(join(args[1]!, '..'), 'Hi0.app');
      } else if (file === 'codesign' && args[0] === '-dvv') {
        return { stdout: '', stderr: 'Identifier=app.hi0.space\nTeamIdentifier=DCPB7FM7QK\n' };
      }
      return { stdout: 'accepted', stderr: '' };
    },
    spawnDetachedFn: (scriptPath) => {
      spawned.push(scriptPath);
    },
  });

  const hub = await createHubServer({
    port: 0,
    appUpdater: updater,
    checkForUpdate: async () => ({
      ok: true,
      currentVersion: '0.1.2',
      latestVersion: '0.1.3',
      updateAvailable: true,
      prerelease: false,
      releaseName: 'Hi0 v0.1.3',
      releaseUrl: 'https://github.com/Rowtion/hi0/releases/tag/v0.1.3',
      downloadUrl: 'https://dl.hi0.dev/Hi0-0.1.3.dmg',
      sha256: sha256Hex(dmgBytes),
      sizeBytes: dmgBytes.byteLength,
      signatureVerified: true,
      source: 'manifest',
      publishedAt: null,
      notes: '',
      checkedAt: Date.now(),
    }),
  });
  try {
    const base = `http://127.0.0.1:${hub.port}`;
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const statusRes = await fetch(`${base}/api/system/update-status`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { ok: boolean; canSelfUpdate: boolean; updater: { phase: string } };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.canSelfUpdate, true);
    assert.equal(statusJson.updater.phase, 'idle');

    const dlRes = await fetch(`${base}/api/system/update-download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        version: '0.1.3',
        url: 'https://dl.hi0.dev/Hi0-0.1.3.dmg',
        sha256: sha256Hex(dmgBytes),
      }),
    });
    assert.equal(dlRes.status, 200);

    let stagedAppPath: string | null = null;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const pollRes = await fetch(`${base}/api/system/update-status`, { headers: authHeaders });
      const pollJson = (await pollRes.json()) as {
        updater: { phase: string; stagedAppPath?: string | null };
      };
      if (pollJson.updater.phase === 'ready_to_restart') {
        stagedAppPath = pollJson.updater.stagedAppPath ?? null;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(updater.getSnapshot().phase, 'ready_to_restart');

    const applyRes = await fetch(`${base}/api/system/update-apply`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(applyRes.status, 200);
    const applyJson = (await applyRes.json()) as { ok: boolean; updater: { phase: string } };
    assert.equal(applyJson.ok, true);
    assert.equal(applyJson.updater.phase, 'applying');
    assert.equal(spawned.length, 1);

    rmSync(join(spawned[0]!, '..'), { recursive: true, force: true });
    if (stagedAppPath) {
      rmSync(join(stagedAppPath, '..'), { recursive: true, force: true });
    }
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/system/update-download fails closed with HTTP 400 whenever manifest is unverified or forged, including when HI0_UPDATE_PUBLIC_KEY is unset', async () => {
  const prevEnvKey = process.env.HI0_UPDATE_PUBLIC_KEY;
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-updater-failclosed-'));
  const targetApp = createFakeAppBundle(root, 'Hi0.app');
  let startDownloadCalls = 0;

  const manifestServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        version: '0.5.0',
        releaseName: 'Hi0 v0.5.0',
        releaseUrl: 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.5.0',
        platforms: {
          'darwin-arm64': {
            url: 'https://dl.hi0.dev/Hi0-0.5.0.dmg',
            sha256: 'b'.repeat(64),
            sizeBytes: 60000000,
          },
        },
        signatureAlg: 'ed25519',
        signature: 'forged-invalid-sig',
      }),
    );
  });

  try {
    await new Promise<void>((resolve) => manifestServer.listen(0, '127.0.0.1', resolve));
    const manifestPort = (manifestServer.address() as AddressInfo).port;
    const manifestUrl = `http://127.0.0.1:${manifestPort}/latest.json`;

    const updater = new MacAppUpdater({
      cacheDir: join(root, 'cache'),
      targetAppPath: targetApp,
      shellPid: 42424,
      platform: 'darwin',
    });
    updater.startDownload = (opts) => {
      startDownloadCalls += 1;
      return {
        phase: 'downloading',
        targetVersion: opts.version,
        downloadedBytes: 0,
        totalBytes: opts.sizeBytes ?? 0,
        percent: 0,
        speedBps: 0,
        stagedAppPath: null,
        error: null,
        updatedAt: Date.now(),
      };
    };

    // Case 0: Even when HI0_UPDATE_PUBLIC_KEY is unset, POST /api/system/update-download fails closed
    delete process.env.HI0_UPDATE_PUBLIC_KEY;
    const hubUnconfigured = await createHubServer({
      port: 0,
      appUpdater: updater,
      checkForUpdate: async () => ({
        ok: true,
        currentVersion: '0.4.0',
        latestVersion: '0.5.0',
        updateAvailable: true,
        prerelease: false,
        releaseName: 'Hi0 v0.5.0',
        releaseUrl: 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.5.0',
        downloadUrl: 'https://dl.hi0.dev/Hi0-0.5.0.dmg',
        sha256: 'b'.repeat(64),
        sizeBytes: 60000000,
        signatureVerified: false,
        source: 'manifest',
        publishedAt: null,
        notes: '',
        checkedAt: Date.now(),
      }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${hubUnconfigured.port}/api/system/update-download`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hubUnconfigured.sessionToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; error?: string };
      assert.equal(body.ok, false);
      assert.match(body.error ?? '', /signature verification failed/i);
      assert.equal(startDownloadCalls, 0);
    } finally {
      await hubUnconfigured.close();
    }

    // Case 0b: Real checkForHi0Update against forged manifest with HI0_UPDATE_PUBLIC_KEY unset also fails closed
    clearUpdateCheckCache();
    const hubUnconfiguredLive = await createHubServer({
      port: 0,
      appUpdater: updater,
      checkForUpdate: (opts) =>
        checkForHi0Update({
          ...opts,
          currentVersion: '0.4.0',
          manifestUrl,
          platform: 'darwin',
          arch: 'arm64',
        }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${hubUnconfiguredLive.port}/api/system/update-download`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hubUnconfiguredLive.sessionToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; error?: string };
      assert.equal(body.ok, false);
      assert.match(body.error ?? '', /signature/i);
      assert.equal(startDownloadCalls, 0);
    } finally {
      await hubUnconfiguredLive.close();
    }

    // Configure an Ed25519 public key so fail-closed enforcement is active
    startDownloadCalls = 0;
    process.env.HI0_UPDATE_PUBLIC_KEY = 'MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

    // Case 1: checkForUpdate stub omits signatureVerified (or returns false)
    const hubStub = await createHubServer({
      port: 0,
      appUpdater: updater,
      checkForUpdate: async () => ({
        ok: true,
        currentVersion: '0.4.0',
        latestVersion: '0.5.0',
        updateAvailable: true,
        prerelease: false,
        releaseName: 'Hi0 v0.5.0',
        releaseUrl: 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.5.0',
        downloadUrl: 'https://dl.hi0.dev/Hi0-0.5.0.dmg',
        sha256: 'b'.repeat(64),
        sizeBytes: 60000000,
        signatureVerified: false,
        source: 'manifest',
        publishedAt: null,
        notes: '',
        checkedAt: Date.now(),
      }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${hubStub.port}/api/system/update-download`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hubStub.sessionToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; error?: string };
      assert.equal(body.ok, false);
      assert.match(body.error ?? '', /signature verification failed/i);
      assert.equal(startDownloadCalls, 0);
    } finally {
      await hubStub.close();
    }

    // Case 2: real checkForHi0Update against loopback server serving forged signature
    clearUpdateCheckCache();
    const hubLive = await createHubServer({
      port: 0,
      appUpdater: updater,
      checkForUpdate: (opts) =>
        checkForHi0Update({
          ...opts,
          currentVersion: '0.4.0',
          manifestUrl,
          platform: 'darwin',
          arch: 'arm64',
        }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${hubLive.port}/api/system/update-download`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hubLive.sessionToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; error?: string };
      assert.equal(body.ok, false);
      assert.match(body.error ?? '', /signature/i);
      assert.equal(startDownloadCalls, 0);
    } finally {
      await hubLive.close();
    }
  } finally {
    await new Promise<void>((resolve) => manifestServer.close(() => resolve()));
    if (prevEnvKey !== undefined) {
      process.env.HI0_UPDATE_PUBLIC_KEY = prevEnvKey;
    } else {
      delete process.env.HI0_UPDATE_PUBLIC_KEY;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildMacAtomicSwapScript safely quotes paths containing spaces', () => {
  const script = buildMacAtomicSwapScript({
    stagedAppPath: '/tmp/my stage/Hi0.app',
    targetAppPath: '/Applications/My Apps/Hi0.app',
    stagingRootDir: '/tmp/my stage',
    shellPid: 1234,
  });
  assert.match(script, /TARGET='\/Applications\/My Apps\/Hi0\.app'/);
  assert.match(script, /STAGED='\/tmp\/my stage\/Hi0\.app'/);
  assert.match(script, /\/usr\/bin\/open -n "\$TARGET" --args --show-window/);
});

test('buildMacAtomicSwapScript re-verifies bundle inside a root-owned directory in the elevated block before swap', () => {
  const script = buildMacAtomicSwapScript({
    stagedAppPath: '/tmp/hi0-stage/Hi0.app',
    targetAppPath: '/Applications/Hi0.app',
    stagingRootDir: '/tmp/hi0-stage',
    shellPid: 4321,
    expectedTeamId: 'ABCD123456',
    expectedBundleId: 'app.hi0.custom',
  });

  assert.match(script, /EXPECTED_TEAM_ID='ABCD123456'/);
  assert.match(script, /EXPECTED_BUNDLE_ID='app\.hi0\.custom'/);

  const elevatedMatch = script.match(/osascript[\s\S]*?\nAPPLESCRIPT\b/);
  assert.ok(elevatedMatch, 'expected elevated osascript block');
  const elevatedBlock = elevatedMatch[0];

  // Must NOT move user-writable $STAGED directly into $TARGET
  assert.equal(/mv\s+"\s*&\s*qStaged\s*&\s*"\s+"\s*&\s*qTarget/.test(elevatedBlock), false);
  assert.equal(/mv\s+\\?"\$STAGED\\?"\s+\\?"\$TARGET\\?"/.test(elevatedBlock), false);

  // Must stage into a root-owned 0700 directory on the same volume, reject symlinks, and clean up via trap
  assert.match(elevatedBlock, /with administrator privileges/);
  assert.match(elevatedBlock, /umask 077/);
  assert.match(elevatedBlock, /\[ ! -L \\"\$STAGED\\" \]/);
  assert.match(elevatedBlock, /\/usr\/bin\/mktemp -d \\"\$TARGET_DIR\/\.hi0-root-stage\.XXXXXX\\"/);
  assert.match(elevatedBlock, /trap 'rm -rf \\"\$ROOT_STAGE\\"' EXIT/);
  assert.match(elevatedBlock, /chmod 700 \\"\$ROOT_STAGE\\"/);
  assert.match(elevatedBlock, /chown root:wheel \\"\$ROOT_STAGE\\"/);
  assert.match(elevatedBlock, /\/usr\/bin\/ditto \\"\$STAGED\\" \\"\$ROOT_APP\\"/);
  assert.match(elevatedBlock, /chown -R root:wheel \\"\$ROOT_APP\\"/);

  // Must re-verify codesign, pinned Bundle ID, pinned Team ID, and spctl before moving $ROOT_APP to $TARGET
  const verifyIdx = elevatedBlock.indexOf('/usr/bin/codesign --verify --deep --strict');
  const dvvIdx = elevatedBlock.indexOf('/usr/bin/codesign -dvv');
  const idIdx = elevatedBlock.indexOf('Identifier=$EXPECTED_BUNDLE_ID');
  const teamIdx = elevatedBlock.indexOf('TeamIdentifier=$EXPECTED_TEAM_ID');
  const spctlIdx = elevatedBlock.indexOf('/usr/sbin/spctl -a -vvv -t exec');
  const swapIdx = elevatedBlock.indexOf('if mv \\"$ROOT_APP\\" \\"$TARGET\\"');

  assert.ok(verifyIdx > 0, 'elevated block must run codesign --verify --deep --strict');
  assert.ok(dvvIdx > verifyIdx, 'elevated block must run codesign -dvv after --verify');
  assert.ok(idIdx > dvvIdx, 'elevated block must check exact Identifier line');
  assert.ok(teamIdx > dvvIdx, 'elevated block must check exact TeamIdentifier line');
  assert.ok(spctlIdx > teamIdx, 'elevated block must run spctl before swap');
  assert.ok(swapIdx > spctlIdx, 'elevated block must swap $ROOT_APP into $TARGET only after all checks pass');
});

test('buildMacAtomicSwapScript rejects invalid expectedTeamId and expectedBundleId values', () => {
  assert.throws(
    () =>
      buildMacAtomicSwapScript({
        stagedAppPath: '/tmp/stage/Hi0.app',
        targetAppPath: '/Applications/Hi0.app',
        stagingRootDir: '/tmp/stage',
        shellPid: 1234,
        expectedTeamId: 'bad-team;id',
      }),
    /Invalid Apple Team ID/,
  );

  assert.throws(
    () =>
      buildMacAtomicSwapScript({
        stagedAppPath: '/tmp/stage/Hi0.app',
        targetAppPath: '/Applications/Hi0.app',
        stagingRootDir: '/tmp/stage',
        shellPid: 1234,
        expectedBundleId: 'app.hi0.space$(whoami)',
      }),
    /Invalid Bundle Identifier/,
  );
});

async function runShellScriptAsync(
  scriptPath: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', [scriptPath], {
      env: env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

async function spawnMockShellProcess(mode: 'ignore-sigterm' | 'exit-on-sigterm'): Promise<{
  pid: number;
  exited: Promise<number | null>;
  forceKill: () => void;
}> {
  const code =
    mode === 'ignore-sigterm'
      ? "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"
      : "process.on('SIGTERM', () => { process.exit(0); }); console.log('READY'); setInterval(() => {}, 1000);";
  const child = spawn(process.execPath, ['-e', code], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<number | null>((resolve) => {
    child.on('exit', (exitCode) => resolve(exitCode));
  });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) {
        resolve();
      }
    });
    child.on('error', reject);
    child.on('exit', (exitCode) => {
      if (!out.includes('READY')) {
        reject(new Error(`Mock shell process exited prematurely with code ${exitCode}`));
      }
    });
  });
  assert.ok(typeof child.pid === 'number' && child.pid > 1, 'expected valid child PID');
  return {
    pid: child.pid,
    exited,
    forceKill: () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    },
  };
}

async function getExitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const pid = child.pid;
  assert.ok(typeof pid === 'number' && pid > 1, 'expected valid PID');
  await new Promise<void>((resolve) => {
    child.on('exit', () => resolve());
  });
  return pid;
}

function setupMacSwapTestFixture(params: {
  shellPid: number | null;
  graceWaitIterations?: number;
  termWaitIterations?: number;
  osascriptExitCode?: number;
}) {
  const root = mkdtempSync(join(tmpdir(), 'hi0-mac-swap-test-'));
  const appsDir = join(root, 'Applications');
  const stagingRoot = join(root, 'staging');
  const mockBinDir = join(root, 'mock-bin');
  const scriptDir = mkdtempSync(join(root, 'hi0-apply-'));
  mkdirSync(appsDir, { recursive: true });
  mkdirSync(stagingRoot, { recursive: true });
  mkdirSync(mockBinDir, { recursive: true });

  const targetAppPath = createFakeAppBundle(appsDir, 'Hi0.app');
  writeFileSync(join(targetAppPath, 'Contents', 'version.txt'), 'old', 'utf8');
  const stagedAppPath = createFakeAppBundle(stagingRoot, 'Hi0.app');
  writeFileSync(join(stagedAppPath, 'Contents', 'version.txt'), 'new', 'utf8');

  const openLogPath = join(root, 'open.log');
  const mockOpenPath = join(mockBinDir, 'open');
  writeFileSync(
    mockOpenPath,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${openLogPath.replace(/'/g, "'\\''")}'\nexit 0\n`,
    'utf8',
  );
  chmodSync(mockOpenPath, 0o755);

  const osascriptLogPath = join(root, 'osascript.log');
  const mockOsascriptPath = join(mockBinDir, 'osascript');
  writeFileSync(
    mockOsascriptPath,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${osascriptLogPath.replace(/'/g, "'\\''")}'\nexit ${params.osascriptExitCode ?? 1}\n`,
    'utf8',
  );
  chmodSync(mockOsascriptPath, 0o755);

  const rawScript = buildMacAtomicSwapScript({
    stagedAppPath,
    targetAppPath,
    stagingRootDir: stagingRoot,
    shellPid: params.shellPid,
    graceWaitIterations: params.graceWaitIterations ?? 2,
    termWaitIterations: params.termWaitIterations ?? 3,
  });

  // Ensure the production script never uses SIGKILL and uses the real macOS binaries
  assert.equal(/SIGKILL|kill\s+-9\b|kill\s+-KILL\b/.test(rawScript), false);
  assert.match(rawScript, /\/usr\/bin\/open -n "\$TARGET" --args --show-window/);
  assert.match(rawScript, /\/usr\/bin\/osascript/);

  const testScript = rawScript
    .replaceAll('/usr/bin/open', mockOpenPath)
    .replaceAll('/usr/bin/osascript', mockOsascriptPath);

  const scriptPath = join(scriptDir, 'apply-update.sh');
  writeFileSync(scriptPath, testScript, 'utf8');
  chmodSync(scriptPath, 0o700);

  return {
    root,
    targetAppPath,
    backupAppPath: `${targetAppPath}.hi0-prev`,
    stagedAppPath,
    stagingRoot,
    mockBinDir,
    scriptDir,
    scriptPath,
    openLogPath,
    osascriptLogPath,
  };
}

test('buildMacAtomicSwapScript aborts without mutating target or relaunching when SHELL_PID ignores SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const mockShell = await spawnMockShellProcess('ignore-sigterm');
  let fixture: ReturnType<typeof setupMacSwapTestFixture> | null = null;

  try {
    fixture = setupMacSwapTestFixture({
      shellPid: mockShell.pid,
      graceWaitIterations: 2,
      termWaitIterations: 3,
    });
    const result = await runShellScriptAsync(fixture.scriptPath);
    assert.notEqual(result.code, 0, 'script must exit non-zero when SHELL_PID refuses to exit');
    assert.equal(existsSync(fixture.targetAppPath), true, 'TARGET must remain intact');
    assert.equal(
      readFileSync(join(fixture.targetAppPath, 'Contents', 'version.txt'), 'utf8'),
      'old',
      'TARGET must not be overwritten while SHELL_PID is alive',
    );
    assert.equal(existsSync(fixture.backupAppPath), false, 'BACKUP must not be created');
    assert.equal(existsSync(fixture.stagingRoot), false, 'STAGING_ROOT must be cleaned up');
    assert.equal(existsSync(fixture.scriptDir), false, 'hi0-apply-* script directory must be removed');
    assert.equal(
      existsSync(fixture.openLogPath),
      false,
      'must not relaunch TARGET while SHELL_PID is still running',
    );
  } finally {
    mockShell.forceKill();
    await mockShell.exited;
    if (fixture) {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test('buildMacAtomicSwapScript escalates to SIGTERM after grace wait and swaps bundle cleanly', { skip: process.platform === 'win32' }, async () => {
  const mockShell = await spawnMockShellProcess('exit-on-sigterm');
  let fixture: ReturnType<typeof setupMacSwapTestFixture> | null = null;

  try {
    fixture = setupMacSwapTestFixture({
      shellPid: mockShell.pid,
      graceWaitIterations: 2,
      termWaitIterations: 30,
    });
    const result = await runShellScriptAsync(fixture.scriptPath);
    assert.equal(result.code, 0, `expected exit 0, stderr: ${result.stderr}`);
    const shellExitCode = await mockShell.exited;
    assert.equal(shellExitCode, 0, 'mock shell should exit cleanly via SIGTERM handler');
    assert.equal(existsSync(fixture.targetAppPath), true, 'TARGET must exist after swap');
    assert.equal(
      readFileSync(join(fixture.targetAppPath, 'Contents', 'version.txt'), 'utf8'),
      'new',
      'TARGET must contain newly swapped bundle',
    );
    assert.equal(existsSync(fixture.backupAppPath), false, 'BACKUP must be cleaned up');
    assert.equal(existsSync(fixture.stagingRoot), false, 'STAGING_ROOT must be cleaned up');
    assert.equal(existsSync(fixture.scriptDir), false, 'hi0-apply-* script directory must be removed');
    assert.equal(existsSync(fixture.openLogPath), true, 'TARGET must be relaunched after swap');
    assert.equal(
      readFileSync(fixture.openLogPath, 'utf8').trim(),
      `-n ${fixture.targetAppPath} --args --show-window`,
    );
  } finally {
    mockShell.forceKill();
    await mockShell.exited;
    if (fixture) {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test('buildMacAtomicSwapScript restores backup, cleans up, and relaunches target when mv fails', { skip: process.platform === 'win32' }, async () => {
  const exitedPid = await getExitedPid();
  const fixture = setupMacSwapTestFixture({
    shellPid: exitedPid,
  });

  const realMv = execFileSync('which', ['mv'], { encoding: 'utf8' }).trim();
  const mockMvPath = join(fixture.mockBinDir, 'mv');
  writeFileSync(
    mockMvPath,
    `#!/bin/sh
if [ "$1" = '${fixture.stagedAppPath.replace(/'/g, "'\\''")}' ] && [ "$2" = '${fixture.targetAppPath.replace(/'/g, "'\\''")}' ]; then
  exit 1
fi
exec '${realMv.replace(/'/g, "'\\''")}' "$@"
`,
    'utf8',
  );
  chmodSync(mockMvPath, 0o755);

  try {
    const result = await runShellScriptAsync(fixture.scriptPath, {
      ...process.env,
      PATH: `${fixture.mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    });
    assert.notEqual(result.code, 0, 'script must exit non-zero when mv fails');
    assert.equal(existsSync(fixture.targetAppPath), true, 'TARGET must be restored from BACKUP');
    assert.equal(
      readFileSync(join(fixture.targetAppPath, 'Contents', 'version.txt'), 'utf8'),
      'old',
      'restored TARGET must preserve prior bundle contents',
    );
    assert.equal(existsSync(fixture.backupAppPath), false, 'BACKUP must be moved back to TARGET');
    assert.equal(existsSync(fixture.stagingRoot), false, 'STAGING_ROOT must be cleaned up');
    assert.equal(existsSync(fixture.scriptDir), false, 'hi0-apply-* script directory must be removed');
    assert.equal(existsSync(fixture.openLogPath), true, 'TARGET must be relaunched after failed mv');
    assert.equal(
      readFileSync(fixture.openLogPath, 'utf8').trim(),
      `-n ${fixture.targetAppPath} --args --show-window`,
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('buildMacAtomicSwapScript cleans up and relaunches target when elevated osascript is cancelled', { skip: process.platform === 'win32' }, async () => {
  const exitedPid = await getExitedPid();
  const fixture = setupMacSwapTestFixture({
    shellPid: exitedPid,
    osascriptExitCode: 1,
  });

  // Make TARGET non-writable so the script enters the elevated osascript branch
  chmodSync(fixture.targetAppPath, 0o555);

  try {
    const result = await runShellScriptAsync(fixture.scriptPath);
    assert.notEqual(result.code, 0, 'script must exit non-zero when osascript is cancelled');
    assert.equal(existsSync(fixture.osascriptLogPath), true, 'elevated osascript branch must be invoked');
    assert.equal(existsSync(fixture.targetAppPath), true, 'TARGET must remain intact');
    assert.equal(
      readFileSync(join(fixture.targetAppPath, 'Contents', 'version.txt'), 'utf8'),
      'old',
      'TARGET contents must remain untouched after cancelled osascript',
    );
    assert.equal(existsSync(fixture.stagingRoot), false, 'STAGING_ROOT must be cleaned up');
    assert.equal(existsSync(fixture.scriptDir), false, 'hi0-apply-* script directory must be removed');
    assert.equal(
      existsSync(fixture.openLogPath),
      true,
      'TARGET must be relaunched after cancelled osascript',
    );
    assert.equal(
      readFileSync(fixture.openLogPath, 'utf8').trim(),
      `-n ${fixture.targetAppPath} --args --show-window`,
    );
  } finally {
    chmodSync(fixture.targetAppPath, 0o755);
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('Windows self-update stages in cacheDir/updates with EXDEV fallback, enforces Authenticode, and writes JSON handoff manifest without fallback timer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-p09-'));
  const installDir = join(root, 'Program Files', 'Hi0');
  mkdirSync(join(installDir, 'runtime'), { recursive: true });
  writeFileSync(join(installDir, 'Hi0.exe'), 'MZ_DUMMY');
  writeFileSync(join(installDir, 'unins000.exe'), 'MZ_UNINS');

  const installerBytes = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(128, 0x90)]);
  const installerSha = sha256Hex(installerBytes);

  try {
    // 1. Cross-device EXDEV fallback copies and unlinks source file cleanly
    const exdevSrc = join(root, 'exdev-src.exe');
    const exdevDest = join(root, 'exdev-dest.exe');
    writeFileSync(exdevSrc, installerBytes);
    moveFileSyncWithCrossDeviceFallback(exdevSrc, exdevDest, {
      rename: (oldPath, newPath) => {
        if (oldPath === exdevSrc) {
          const err = Object.assign(new Error('EXDEV: cross-device link not permitted'), {
            code: 'EXDEV',
          });
          throw err;
        }
        renameSync(oldPath, newPath);
      },
    });
    assert.equal(existsSync(exdevSrc), false);
    assert.equal(existsSync(exdevDest), true);
    assert.deepEqual(readFileSync(exdevDest), installerBytes);

    // 2. Unsigned Windows build (no signer subject/thumbprint) fails fast with canSelfUpdate()=false without downloading
    let unsignedDownloadAttempted = false;
    const unsignedUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache-unsigned'),
      targetAppPath: installDir,
      shellPid: 7777,
      platform: 'win32',
      fetchFn: async () => {
        unsignedDownloadAttempted = true;
        return makeByteResponse(installerBytes);
      },
    });
    assert.equal(unsignedUpdater.canSelfUpdate(), false);
    const unsignedBlockedSnap = await unsignedUpdater.downloadAndStage({
      version: '0.3.0',
      url: 'https://dl.hi0.dev/releases/v0.3.0/Hi0-0.3.0-win-x64-setup.exe',
      sha256: installerSha,
      sizeBytes: installerBytes.byteLength,
    });
    assert.equal(unsignedBlockedSnap.phase, 'error');
    assert.equal(unsignedDownloadAttempted, false);

    // 2b. Configured signer with unsigned downloaded PE rejects with actionable NotSigned + GitHub Releases error
    const badSigUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache-badsig'),
      targetAppPath: installDir,
      shellPid: 7777,
      platform: 'win32',
      expectedWindowsSignerSubject: 'CN=Hi0 Computer',
      fetchFn: async () => makeByteResponse(installerBytes),
      execFileFn: async () => {
        const err = Object.assign(new Error('Command failed: powershell.exe'), {
          stdout: 'INVALID:NotSigned\r\n',
          stderr: '',
        });
        throw err;
      },
    });
    const unsignedSnap = await badSigUpdater.downloadAndStage({
      version: '0.3.0',
      url: 'https://dl.hi0.dev/releases/v0.3.0/Hi0-0.3.0-win-x64-setup.exe',
      sha256: installerSha,
      sizeBytes: installerBytes.byteLength,
    });
    assert.equal(unsignedSnap.phase, 'error');
    assert.match(unsignedSnap.error ?? '', /NotSigned/i);
    assert.ok((unsignedSnap.error ?? '').includes(HI0_GITHUB_RELEASES_URL));

    // 3. Configured signer stages PE installer inside cacheDir/updates and writes JSON handoff manifest
    const cacheSignedDir = join(root, 'cache-signed');
    const expectedUpdatesDir = join(cacheSignedDir, 'updates');
    const handoffFile = join(root, 'handoff', 'pending-update.json');
    const spawnedDirect: string[] = [];
    const signedUpdater = new MacAppUpdater({
      cacheDir: cacheSignedDir,
      targetAppPath: installDir,
      shellPid: 7777,
      platform: 'win32',
      expectedWindowsSignerSubject: 'CN=Hi0 Computer',
      windowsUpdateHandoffFile: handoffFile,
      windowsUpdateHandoffFallbackMs: 30,
      fetchFn: async () => makeByteResponse(installerBytes),
      execFileFn: async () => ({ stdout: 'VALID:CN=Hi0 Computer\r\n', stderr: '' }),
      spawnDetachedFn: (manifestPath) => {
        spawnedDirect.push(manifestPath);
      },
    });
    assert.equal(signedUpdater.canSelfUpdate(), true);
    const signedSnap = await signedUpdater.downloadAndStage({
      version: '0.3.0',
      url: 'https://dl.hi0.dev/releases/v0.3.0/Hi0-0.3.0-win-x64-setup.exe',
      sha256: installerSha,
      sizeBytes: installerBytes.byteLength,
    });
    assert.equal(signedSnap.phase, 'ready_to_restart');
    assert.ok(signedSnap.stagedAppPath);
    assert.ok(
      signedSnap.stagedAppPath!.startsWith(expectedUpdatesDir),
      `staged installer should live under ${expectedUpdatesDir}, got ${signedSnap.stagedAppPath}`,
    );

    const applySnap = signedUpdater.applyUpdateAndRestart();
    assert.equal(applySnap.phase, 'applying');
    assert.equal(spawnedDirect.length, 0, 'should defer spawn to win-shell handoff');
    assert.equal(existsSync(handoffFile), true);
    const handoff = JSON.parse(readFileSync(handoffFile, 'utf8')) as WindowsUpdateHandoffManifest & {
      scriptPath?: unknown;
    };
    assert.equal(handoff.scriptPath, undefined, 'must not emit PowerShell scriptPath');
    assert.equal(handoff.shellPid, 7777);
    assert.equal(handoff.targetInstallDir, installDir);
    assert.equal(handoff.stagedExePath, signedSnap.stagedAppPath);
    assert.ok(handoff.stagingRootDir.startsWith(expectedUpdatesDir));
    assert.equal(typeof handoff.createdAt, 'number');
    assert.ok(existsSync(handoff.stagedExePath));

    // Even if win-shell takes longer than the legacy fallback delay to shut down Hub,
    // Hub MUST NOT delete pending-update.json or spawn a duplicate fallback updater.
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(existsSync(handoffFile), true);
    assert.equal(spawnedDirect.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows Authenticode verification resolves System32 PowerShell from SystemRoot, WINDIR, and C:\\Windows fallback with -WindowStyle Hidden', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-ps-path-'));
  const installDir = join(root, 'Program Files', 'Hi0');
  mkdirSync(join(installDir, 'runtime'), { recursive: true });
  writeFileSync(join(installDir, 'Hi0.exe'), 'MZ_DUMMY');
  writeFileSync(join(installDir, 'unins000.exe'), 'MZ_UNINS');

  const installerBytes = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(128, 0x90)]);
  const installerSha = sha256Hex(installerBytes);

  const prevSystemRoot = process.env.SystemRoot;
  const prevWindir = process.env.WINDIR;

  const cases: Array<{
    name: string;
    systemRoot?: string;
    windir?: string;
    expectedFile: string;
  }> = [
    {
      name: 'SystemRoot takes precedence over WINDIR',
      systemRoot: 'D:\\CustomWindows',
      windir: 'E:\\FallbackWin',
      expectedFile: 'D:\\CustomWindows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    },
    {
      name: 'WINDIR is used when SystemRoot is unset or empty',
      systemRoot: '   ',
      windir: 'E:\\WinNT',
      expectedFile: 'E:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    },
    {
      name: 'falls back to C:\\Windows when SystemRoot and WINDIR are both unset',
      systemRoot: undefined,
      windir: undefined,
      expectedFile: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    },
  ];

  try {
    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i]!;
      if (tc.systemRoot === undefined) {
        delete process.env.SystemRoot;
      } else {
        process.env.SystemRoot = tc.systemRoot;
      }
      if (tc.windir === undefined) {
        delete process.env.WINDIR;
      } else {
        process.env.WINDIR = tc.windir;
      }

      const calls: Array<{ file: string; args: string[]; opts?: { timeout?: number } }> = [];
      const updater = new MacAppUpdater({
        cacheDir: join(root, `cache-${i}`),
        targetAppPath: installDir,
        shellPid: 7777,
        platform: 'win32',
        expectedWindowsSignerSubject: 'CN=Hi0 Computer',
        fetchFn: async () => makeByteResponse(installerBytes),
        execFileFn: async (file, args, opts) => {
          calls.push({ file, args, opts });
          return { stdout: 'VALID:ABC123|CN=Hi0 Computer\r\n', stderr: '' };
        },
      });

      const snap = await updater.downloadAndStage({
        version: '0.3.1',
        url: 'https://dl.hi0.dev/releases/v0.3.1/Hi0-0.3.1-win-x64-setup.exe',
        sha256: installerSha,
        sizeBytes: installerBytes.byteLength,
      });

      assert.equal(snap.phase, 'ready_to_restart', tc.name);
      assert.equal(calls.length, 1, tc.name);
      const call = calls[0]!;
      assert.equal(call.file, tc.expectedFile, tc.name);
      assert.deepEqual(
        call.args.slice(0, 5),
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command'],
        tc.name,
      );
      assert.match(call.args[5] ?? '', /Get-AuthenticodeSignature/, tc.name);
      assert.deepEqual(call.opts, { timeout: 30_000 }, tc.name);
    }
  } finally {
    if (prevSystemRoot === undefined) {
      delete process.env.SystemRoot;
    } else {
      process.env.SystemRoot = prevSystemRoot;
    }
    if (prevWindir === undefined) {
      delete process.env.WINDIR;
    } else {
      process.env.WINDIR = prevWindir;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('isAllowedUpdateDownloadUrl allows configured HTTPS mirror, rejects HTTP mirrors and unlisted redirect hosts', () => {
  const prevMirror = process.env.HI0_UPDATE_MIRROR_URL;
  try {
    process.env.HI0_UPDATE_MIRROR_URL = 'https://mirror.corp.example.com/hi0';
    assert.equal(
      isAllowedUpdateDownloadUrl('https://mirror.corp.example.com/hi0/releases/Hi0-0.5.0.AppImage'),
      true,
    );
    assert.equal(
      isAllowedUpdateDownloadUrl('https://mirror.corp.example.com/other/Hi0-0.5.0.AppImage'),
      false,
    );
    assert.equal(
      isAllowedUpdateDownloadUrl('https://unlisted.example.com/Hi0-0.5.0.AppImage', {
        allowRedirectHosts: true,
      }),
      false,
    );

    // Plain HTTP mirrors must be rejected
    process.env.HI0_UPDATE_MIRROR_URL = 'http://mirror.corp.example.com/hi0';
    assert.equal(
      isAllowedUpdateDownloadUrl('http://mirror.corp.example.com/hi0/releases/Hi0-0.5.0.AppImage'),
      false,
    );
    assert.equal(
      isAllowedUpdateDownloadUrl('https://mirror.corp.example.com/hi0/releases/Hi0-0.5.0.AppImage'),
      false,
    );

    // Explicit root HTTPS mirror via options
    assert.equal(
      isAllowedUpdateDownloadUrl('https://updates.internal.test/v1/Hi0.AppImage', {
        mirrorUrl: 'https://updates.internal.test',
      }),
      true,
    );
    assert.equal(
      isAllowedUpdateDownloadUrl('http://updates.internal.test/v1/Hi0.AppImage', {
        mirrorUrl: 'http://updates.internal.test',
      }),
      false,
    );
  } finally {
    if (prevMirror === undefined) {
      delete process.env.HI0_UPDATE_MIRROR_URL;
    } else {
      process.env.HI0_UPDATE_MIRROR_URL = prevMirror;
    }
  }
});

test('isValidSelfUpdateTargetApp and canSelfUpdate recognize writable Linux AppImage and tarball dirs and reject read-only/system targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-linux-target-'));
  const readOnlyDir = join(root, 'ro-parent');
  const readOnlyAppImage = join(root, 'Hi0-readonly.AppImage');
  try {
    // 1. Writable Linux AppImage
    const appImage = join(root, 'Hi0-0.4.0-x86_64.AppImage');
    writeFileSync(appImage, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('v1')]));
    chmodSync(appImage, 0o755);
    assert.equal(isValidSelfUpdateTargetApp(appImage, 'linux'), true);
    const appImageUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache1'),
      targetAppPath: appImage,
      platform: 'linux',
    });
    assert.equal(appImageUpdater.canSelfUpdate(), true);

    // 2. Writable extracted Linux tarball directory
    const tarballDir = join(root, 'hi0-linux-x64');
    mkdirSync(join(tarballDir, 'bin'), { recursive: true });
    writeFileSync(join(tarballDir, 'bin', 'hi0'), '#!/bin/sh\necho hi0\n');
    chmodSync(join(tarballDir, 'bin', 'hi0'), 0o755);
    assert.equal(isValidSelfUpdateTargetApp(tarballDir, 'linux'), true);
    const tarballUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache2'),
      targetAppPath: tarballDir,
      platform: 'linux',
    });
    assert.equal(tarballUpdater.canSelfUpdate(), true);

    // 3. Directory without Hi0 binary is rejected
    const emptyDir = join(root, 'empty-dir');
    mkdirSync(emptyDir, { recursive: true });
    assert.equal(isValidSelfUpdateTargetApp(emptyDir, 'linux'), false);

    // 4. Distro-managed system paths are always rejected
    assert.equal(isValidSelfUpdateTargetApp('/usr/bin/hi0', 'linux'), false);
    assert.equal(isValidSelfUpdateTargetApp('/usr/lib/hi0/Hi0.AppImage', 'linux'), false);

    // 5. Read-only target file or read-only parent directory is rejected (when non-root)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      writeFileSync(readOnlyAppImage, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
      chmodSync(readOnlyAppImage, 0o444);
      assert.equal(isValidSelfUpdateTargetApp(readOnlyAppImage, 'linux'), false);
      const roUpdater = new MacAppUpdater({
        cacheDir: join(root, 'cache3'),
        targetAppPath: readOnlyAppImage,
        platform: 'linux',
      });
      assert.equal(roUpdater.canSelfUpdate(), false);

      mkdirSync(readOnlyDir, { recursive: true });
      const insideRoParent = join(readOnlyDir, 'Hi0.AppImage');
      writeFileSync(insideRoParent, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
      chmodSync(insideRoParent, 0o755);
      chmodSync(readOnlyDir, 0o555);
      assert.equal(isValidSelfUpdateTargetApp(insideRoParent, 'linux'), false);
    }
  } finally {
    try {
      chmodSync(readOnlyDir, 0o755);
    } catch {
      // Ignore
    }
    try {
      chmodSync(readOnlyAppImage, 0o644);
    } catch {
      // Ignore
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('MacAppUpdater on Linux verifies signed manifest + SHA-256, blocks unsigned or tampered artifacts, and builds atomic swap script', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-linux-updater-'));
  try {
    const targetAppImage = join(root, 'Hi0.AppImage');
    writeFileSync(
      targetAppImage,
      Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('old-v0.4.0')]),
    );
    chmodSync(targetAppImage, 0o755);

    const newAppImageBytes = Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      Buffer.from('new-v0.5.0-elf-payload'),
    ]);
    const newSha = sha256Hex(newAppImageBytes);

    // 1. Unsigned manifest is blocked
    const unsignedUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache-unsigned'),
      targetAppPath: targetAppImage,
      platform: 'linux',
      fetchFn: async () => makeByteResponse(newAppImageBytes),
    });
    const unsignedSnap = await unsignedUpdater.downloadAndStage({
      version: '0.5.0',
      url: 'https://dl.hi0.dev/releases/v0.5.0/Hi0-0.5.0-x86_64.AppImage',
      sha256: newSha,
      sizeBytes: newAppImageBytes.byteLength,
      signatureVerified: false,
    });
    assert.equal(unsignedSnap.phase, 'error');
    assert.match(unsignedSnap.error ?? '', /signed release manifest/i);

    // 2. Checksum mismatch is blocked
    const badShaUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache-badsha'),
      targetAppPath: targetAppImage,
      platform: 'linux',
      fetchFn: async () => makeByteResponse(newAppImageBytes),
    });
    const badShaSnap = await badShaUpdater.downloadAndStage({
      version: '0.5.0',
      url: 'https://dl.hi0.dev/releases/v0.5.0/Hi0-0.5.0-x86_64.AppImage',
      sha256: '0'.repeat(64),
      sizeBytes: newAppImageBytes.byteLength,
      signatureVerified: true,
    });
    assert.equal(badShaSnap.phase, 'error');
    assert.match(badShaSnap.error ?? '', /checksum mismatch/i);

    // 3. Valid signed manifest + matching SHA-256 stages and spawns swap script
    const spawnedScripts: string[] = [];
    const okUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache-ok'),
      targetAppPath: targetAppImage,
      shellPid: 999999,
      platform: 'linux',
      fetchFn: async () => makeByteResponse(newAppImageBytes),
      spawnDetachedFn: (scriptPath) => {
        spawnedScripts.push(scriptPath);
      },
    });
    const okSnap = await okUpdater.downloadAndStage({
      version: '0.5.0',
      url: 'https://dl.hi0.dev/releases/v0.5.0/Hi0-0.5.0-x86_64.AppImage',
      sha256: newSha,
      sizeBytes: newAppImageBytes.byteLength,
      signatureVerified: true,
    });
    assert.equal(okSnap.phase, 'ready_to_restart');
    assert.ok(okSnap.stagedAppPath && existsSync(okSnap.stagedAppPath));

    const applied = okUpdater.applyUpdateAndRestart();
    assert.equal(applied.phase, 'applying');
    assert.equal(spawnedScripts.length, 1);

    // Execute generated swap script and verify atomic replacement
    if (process.platform !== 'win32') {
      execFileSync('/bin/sh', [spawnedScripts[0]!], {
        env: { ...process.env, HI0_SKIP_RELAUNCH: '1' },
        stdio: 'pipe',
      });
      assert.deepEqual(readFileSync(targetAppImage), newAppImageBytes);
      assert.equal(existsSync(`${targetAppImage}.hi0-prev`), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  'buildLinuxAtomicSwapScript restores backup automatically if swap fails',
  { skip: process.platform === 'win32' ? 'POSIX /bin/sh and chmod semantics required' : false },
  () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'hi0-linux-rollback-'));
  const roStageDir = join(root, 'ro-stage');
  try {
    const targetAppImage = join(root, 'Hi0.AppImage');
    const originalBytes = Buffer.from('original-v0.4.0-binary');
    writeFileSync(targetAppImage, originalBytes);
    chmodSync(targetAppImage, 0o755);

    // Place staged file inside a read-only directory so `mv "$STAGED" "$TARGET"` fails after backup
    mkdirSync(roStageDir, { recursive: true });
    const stagedFile = join(roStageDir, 'Hi0.AppImage');
    writeFileSync(stagedFile, Buffer.from('staged-v0.5.0-binary'));
    chmodSync(roStageDir, 0o555);

    const scriptPath = join(root, 'apply-update.sh');
    const script = buildLinuxAtomicSwapScript({
      stagedAppPath: stagedFile,
      targetAppPath: targetAppImage,
      stagingRootDir: roStageDir,
      shellPid: null,
      targetKind: 'appimage',
    });
    writeFileSync(scriptPath, script, 'utf8');
    chmodSync(scriptPath, 0o700);

    let failed = false;
    try {
      execFileSync('/bin/sh', [scriptPath], {
        env: { ...process.env, HI0_SKIP_RELAUNCH: '1' },
        stdio: 'pipe',
      });
    } catch {
      failed = true;
    }
    assert.equal(failed, true, 'swap script must exit non-zero when mv fails');
    assert.equal(existsSync(targetAppImage), true, 'original target must be restored from backup');
    assert.deepEqual(readFileSync(targetAppImage), originalBytes);
    assert.equal(existsSync(`${targetAppImage}.hi0-prev`), false, 'backup should be moved back to target');
  } finally {
    try {
      chmodSync(roStageDir, 0o755);
    } catch {
      // Ignore
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows portable installs disable /api/system/update-check self-update, return releaseUrl, and reject /api/system/update-download with HTTP 400', async () => {
  const prevSubject = process.env.HI0_WINDOWS_SIGNER_SUBJECT;
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-portable-http-'));
  const portableDir = join(root, 'Hi0-portable');
  const innoDir = join(root, 'Program Files', 'Hi0');
  mkdirSync(join(portableDir, 'runtime'), { recursive: true });
  writeFileSync(join(portableDir, 'Hi0.exe'), 'MZ_DUMMY');
  writeFileSync(join(portableDir, 'hi0-portable.marker'), 'portable');
  mkdirSync(join(innoDir, 'runtime'), { recursive: true });
  writeFileSync(join(innoDir, 'Hi0.exe'), 'MZ_DUMMY');
  writeFileSync(join(innoDir, 'unins000.exe'), 'MZ_UNINS');

  const releaseUrl = 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.6.0';
  const setupUrl = 'https://dl.hi0.dev/releases/v0.6.0/Hi0-0.6.0-win-x64-setup.exe';
  const kp = generateUpdateSigningKeyPair();
  const signedManifest = signReleaseManifest(
    {
      version: '0.6.0',
      releaseName: 'Hi0 v0.6.0',
      releaseUrl,
      platforms: {
        'win32-x64': {
          url: setupUrl,
          sha256: 'd'.repeat(64),
          sizeBytes: 90_000_000,
        },
      },
    },
    kp.privateKeyPem,
  );
  const mockManifestFetch = (async () =>
    new Response(JSON.stringify(signedManifest), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;

  try {
    process.env.HI0_WINDOWS_SIGNER_SUBJECT = 'CN=Hi0 Computer';
    clearUpdateCheckCache();

    // 1. Portable Windows install (even when HI0_APP_BUNDLE_PATH is forced externally and signer is set)
    let portableDownloadStarted = false;
    const portableUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache-portable'),
      targetAppPath: portableDir,
      shellPid: 8888,
      platform: 'win32',
      expectedWindowsSignerSubject: 'CN=Hi0 Computer',
    });
    portableUpdater.startDownload = () => {
      portableDownloadStarted = true;
      throw new Error('startDownload must not be called on portable Windows installs');
    };
    const hubPortable = await createHubServer({
      port: 0,
      appUpdater: portableUpdater,
      checkForUpdate: (opts) =>
        checkForHi0Update({
          ...opts,
          currentVersion: '0.5.0',
          platform: 'win32',
          arch: 'x64',
          publicKey: kp.publicKeyBase64,
          fetchImpl: mockManifestFetch,
        }),
    });
    try {
      const checkRes = await fetch(`http://127.0.0.1:${hubPortable.port}/api/system/update-check?force=1`, {
        headers: { 'X-Hi0-Session-Token': hubPortable.sessionToken },
      });
      assert.equal(checkRes.status, 200);
      const checkJson = (await checkRes.json()) as {
        ok: boolean;
        updateAvailable: boolean;
        canSelfUpdate: boolean;
        releaseUrl: string;
        downloadUrl: string;
        sha256: string | null;
      };
      assert.equal(checkJson.ok, true);
      assert.equal(checkJson.updateAvailable, true);
      assert.equal(checkJson.canSelfUpdate, false);
      assert.equal(checkJson.downloadUrl, releaseUrl);
      assert.equal(checkJson.sha256, null);

      const dlRes = await fetch(`http://127.0.0.1:${hubPortable.port}/api/system/update-download`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hubPortable.sessionToken,
        },
        body: '{}',
      });
      assert.equal(dlRes.status, 400);
      assert.equal(portableDownloadStarted, false);
    } finally {
      await hubPortable.close();
    }

    // 2. Standard signed Inno Setup install still returns canSelfUpdate: true and setup.exe downloadUrl
    const innoUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache-inno'),
      targetAppPath: innoDir,
      shellPid: 8889,
      platform: 'win32',
      expectedWindowsSignerSubject: 'CN=Hi0 Computer',
    });
    const hubInno = await createHubServer({
      port: 0,
      appUpdater: innoUpdater,
      checkForUpdate: (opts) =>
        checkForHi0Update({
          ...opts,
          currentVersion: '0.5.0',
          platform: 'win32',
          arch: 'x64',
          publicKey: kp.publicKeyBase64,
          fetchImpl: mockManifestFetch,
        }),
    });
    try {
      const checkRes = await fetch(`http://127.0.0.1:${hubInno.port}/api/system/update-check?force=1`, {
        headers: { 'X-Hi0-Session-Token': hubInno.sessionToken },
      });
      assert.equal(checkRes.status, 200);
      const checkJson = (await checkRes.json()) as {
        ok: boolean;
        updateAvailable: boolean;
        canSelfUpdate: boolean;
        downloadUrl: string;
      };
      assert.equal(checkJson.ok, true);
      assert.equal(checkJson.updateAvailable, true);
      assert.equal(checkJson.canSelfUpdate, true);
      assert.equal(checkJson.downloadUrl, setupUrl);
    } finally {
      await hubInno.close();
    }
  } finally {
    if (prevSubject === undefined) {
      delete process.env.HI0_WINDOWS_SIGNER_SUBJECT;
    } else {
      process.env.HI0_WINDOWS_SIGNER_SUBJECT = prevSubject;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
