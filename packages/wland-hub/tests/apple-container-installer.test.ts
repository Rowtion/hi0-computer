import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AppleContainerInstaller,
  ensureAppleContainerKernelFromMirror,
} from '../src/apple-container-installer.js';
import { createHubServer } from '../src/server.js';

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

test('AppleContainerInstaller downloads from R2 mirror, verifies SHA-256, opens pkg, and reuses valid cache', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'hi0-pkg-test-'));
  try {
    const payload = Buffer.from('apple-signed-container-pkg-fixture-v1.7.1');
    const expectedSha = sha256Hex(payload);
    const fetchedUrls: string[] = [];
    const openedPaths: string[] = [];

    const installer = new AppleContainerInstaller({
      cacheDir,
      mirrorUrl: 'https://dl.hi0.app/test/container.pkg',
      upstreamUrl: 'https://github.com/apple/container/releases/download/1.7.1/container.pkg',
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      fetchFn: async (input) => {
        fetchedUrls.push(String(input));
        return makeByteResponse(payload);
      },
      openPkgFn: async (pkgPath) => {
        openedPaths.push(pkgPath);
      },
    });

    const snap = await installer.installAndOpen();
    assert.equal(snap.phase, 'opened');
    assert.equal(snap.percent, 100);
    assert.equal(snap.error, null);
    assert.deepEqual(fetchedUrls, ['https://dl.hi0.app/test/container.pkg']);
    assert.equal(openedPaths.length, 1);
    assert.ok(snap.pkgPath && existsSync(snap.pkgPath));

    // Second run must reuse the SHA-256-verified cached file without re-fetching
    const snap2 = await installer.installAndOpen();
    assert.equal(snap2.phase, 'opened');
    assert.equal(fetchedUrls.length, 1);
    assert.equal(openedPaths.length, 2);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('AppleContainerInstaller falls back to upstream when mirror fails or mismatches checksum', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'hi0-pkg-fallback-'));
  try {
    const goodPayload = Buffer.from('valid-apple-signed-pkg-bytes');
    const badPayload = Buffer.from('corrupted-mirror-bytes');
    const expectedSha = sha256Hex(goodPayload);
    const fetchedUrls: string[] = [];
    const openedPaths: string[] = [];

    const installer = new AppleContainerInstaller({
      cacheDir,
      mirrorUrl: 'https://dl.hi0.app/test/corrupt.pkg',
      upstreamUrl: 'https://github.com/apple/container/releases/download/1.7.1/good.pkg',
      expectedSha256: expectedSha,
      expectedSizeBytes: goodPayload.byteLength,
      fetchFn: async (input) => {
        const url = String(input);
        fetchedUrls.push(url);
        return url.includes('corrupt') ? makeByteResponse(badPayload) : makeByteResponse(goodPayload);
      },
      openPkgFn: async (pkgPath) => {
        openedPaths.push(pkgPath);
      },
    });

    const snap = await installer.installAndOpen();
    assert.equal(snap.phase, 'opened');
    assert.deepEqual(fetchedUrls, [
      'https://dl.hi0.app/test/corrupt.pkg',
      'https://github.com/apple/container/releases/download/1.7.1/good.pkg',
    ]);
    assert.equal(openedPaths.length, 1);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('AppleContainerInstaller refuses to open pkg and cleans up on SHA-256 mismatch', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'hi0-pkg-bad-'));
  try {
    const tampered = Buffer.from('tampered-pkg');
    const openedPaths: string[] = [];

    const installer = new AppleContainerInstaller({
      cacheDir,
      mirrorUrl: 'https://dl.hi0.app/test/bad.pkg',
      upstreamUrl: 'https://dl.hi0.app/test/bad.pkg',
      expectedSha256: '0'.repeat(64),
      expectedSizeBytes: tampered.byteLength,
      fetchFn: async () => makeByteResponse(tampered),
      openPkgFn: async (pkgPath) => {
        openedPaths.push(pkgPath);
      },
    });

    const snap = await installer.installAndOpen();
    assert.equal(snap.phase, 'error');
    assert.match(snap.error ?? '', /checksum mismatch/i);
    assert.equal(openedPaths.length, 0);
    assert.equal(existsSync(join(cacheDir, 'container-1.7.1-installer-signed.pkg')), false);
    assert.equal(existsSync(join(cacheDir, 'container-1.7.1-installer-signed.pkg.part')), false);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('ensureAppleContainerKernelFromMirror skips when default kernel already exists', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'hi0-kernel-skip-'));
  try {
    const kernelsDir = join(
      fakeHome,
      'Library',
      'Application Support',
      'com.apple.container',
      'kernels',
    );
    mkdirSync(kernelsDir, { recursive: true });
    writeFileSync(join(kernelsDir, 'default.kernel-arm64'), 'existing');

    let called = false;
    const res = await ensureAppleContainerKernelFromMirror({
      homeDir: fakeHome,
      fetchFn: async () => {
        called = true;
        throw new Error('Should not fetch when default kernel already exists');
      },
      runContainer: async () => {
        called = true;
        return '';
      },
    });
    assert.deepEqual(res, { installed: false, skipped: true });
    assert.equal(called, false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('ensureAppleContainerKernelFromMirror verifies archive and binary SHA-256 then registers kernel', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'hi0-kernel-install-'));
  try {
    const archiveBytes = Buffer.from('fake-tar-gz-archive');
    const kernelBytes = Buffer.from('fake-vmlinux-arm64-binary');
    const recordedArgs: string[][] = [];

    const res = await ensureAppleContainerKernelFromMirror({
      homeDir: fakeHome,
      mirrorUrl: 'https://dl.hi0.app/test/vmlinux.tar.gz',
      expectedArchiveSha256: sha256Hex(archiveBytes),
      binaryName: 'vmlinux-6.18.56-208-debug',
      expectedBinarySha256: sha256Hex(kernelBytes),
      fetchFn: async () => makeByteResponse(archiveBytes),
      extractTarGzFn: async (_archivePath, targetDir) => {
        writeFileSync(join(targetDir, 'vmlinux-6.18.56-208-debug'), kernelBytes);
      },
      runContainer: async (args) => {
        recordedArgs.push(args);
        assert.ok(existsSync(args[4]!));
        return 'ok';
      },
    });

    assert.deepEqual(res, { installed: true, skipped: false });
    assert.equal(recordedArgs.length, 1);
    assert.equal(recordedArgs[0]![0], 'system');
    assert.equal(recordedArgs[0]![1], 'kernel');
    assert.equal(recordedArgs[0]![2], 'set');
    assert.equal(recordedArgs[0]![3], '--binary');
    assert.equal(recordedArgs[0]![5], '--arch');
    assert.equal(recordedArgs[0]![6], 'arm64');
    assert.equal(recordedArgs[0]![7], '--force');
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('Hub HTTP endpoints expose Apple Container installer status and trigger install', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'hi0-hub-pkg-'));
  const payload = Buffer.from('hub-route-apple-pkg');
  const opened: string[] = [];
  const installer = new AppleContainerInstaller({
    cacheDir,
    mirrorUrl: 'https://dl.hi0.app/test/hub.pkg',
    upstreamUrl: 'https://dl.hi0.app/test/hub.pkg',
    expectedSha256: sha256Hex(payload),
    expectedSizeBytes: payload.byteLength,
    fetchFn: async () => makeByteResponse(payload),
    openPkgFn: async (pkgPath) => {
      opened.push(pkgPath);
    },
  });

  const hub = await createHubServer({
    port: 0,
    appleContainerInstaller: installer,
  });

  try {
    const base = `http://127.0.0.1:${hub.port}`;
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const getRes = await fetch(`${base}/api/system/bootstrap/apple-container`, { headers: authHeaders });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as { ok: boolean; installer: { phase: string } };
    assert.equal(getJson.ok, true);
    assert.equal(getJson.installer.phase, 'idle');

    const postRes = await fetch(`${base}/api/system/bootstrap/install-apple-container`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(postRes.status, 200);
    const postJson = (await postRes.json()) as { ok: boolean; installer: { phase: string } };
    assert.equal(postJson.ok, true);

    await installer.installAndOpen();
    const afterRes = await fetch(`${base}/api/system/bootstrap/apple-container`, { headers: authHeaders });
    const afterJson = (await afterRes.json()) as { ok: boolean; installer: { phase: string } };
    assert.equal(afterJson.installer.phase, 'opened');
    assert.equal(opened.length, 1);
  } finally {
    await hub.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('AppleContainerInstaller and ensureAppleContainerKernelFromMirror reject disallowed redirects and allow GitHub CDN redirects', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'hi0-apple-redir-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'hi0-apple-kernel-redir-'));
  try {
    const pkgPayload = Buffer.from('apple-cdn-pkg-payload');
    const pkgRequested: string[] = [];
    const opened: string[] = [];

    const installer = new AppleContainerInstaller({
      cacheDir,
      mirrorUrl: 'https://dl.hi0.app/deps/apple-container/container.pkg',
      upstreamUrl: 'https://github.com/apple/container/releases/download/1.7.1/container.pkg',
      expectedSha256: sha256Hex(pkgPayload),
      expectedSizeBytes: pkgPayload.byteLength,
      fetchFn: async (input, init) => {
        assert.equal(init?.redirect, 'manual');
        const url = String(input);
        pkgRequested.push(url);
        if (url.startsWith('https://dl.hi0.app/')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:9999/internal-probe-canary' },
          });
        }
        if (url.startsWith('https://github.com/')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://objects.githubusercontent.com/apple/container.pkg' },
          });
        }
        return makeByteResponse(pkgPayload);
      },
      openPkgFn: async (pkgPath) => {
        opened.push(pkgPath);
      },
    });

    const snap = await installer.installAndOpen();
    assert.equal(snap.phase, 'opened');
    assert.equal(opened.length, 1);
    assert.equal(
      pkgRequested.some((u) => u.includes('127.0.0.1')),
      false,
      'Must never request disallowed loopback redirect target',
    );
    assert.ok(pkgRequested.includes('https://objects.githubusercontent.com/apple/container.pkg'));

    const kernelRequested: string[] = [];
    await assert.rejects(
      () =>
        ensureAppleContainerKernelFromMirror({
          homeDir: fakeHome,
          mirrorUrl: 'https://dl.hi0.app/deps/apple-container/vmlinux.tar.gz',
          expectedArchiveSha256: '0'.repeat(64),
          expectedBinarySha256: '0'.repeat(64),
          fetchFn: async (input, init) => {
            assert.equal(init?.redirect, 'manual');
            const url = String(input);
            kernelRequested.push(url);
            return new Response(null, {
              status: 302,
              headers: { location: 'https://evil.example/vmlinux.tar.gz' },
            });
          },
          runContainer: async () => '',
        }),
      /disallowed host: evil\.example/i,
    );
    assert.deepEqual(kernelRequested, ['https://dl.hi0.app/deps/apple-container/vmlinux.tar.gz']);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
