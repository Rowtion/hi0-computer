import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

test('AppleContainerInstaller uses parallel range downloads when supported, falls back to single-stream otherwise, and skips computeFileSha256 on fresh downloads', async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'hi0-apple-parallel-'));
  const fallbackDir = mkdtempSync(join(tmpdir(), 'hi0-apple-fallback-single-'));
  try {
    const payload = Buffer.alloc(4096);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 11 + 7) & 0xff;
    const expectedSha = sha256Hex(payload);

    const readStreamPaths: string[] = [];
    const realCreateReadStream = fs.createReadStream.bind(fs);
    t.mock.method(fs, 'createReadStream', (p: Parameters<typeof fs.createReadStream>[0], opts?: Parameters<typeof fs.createReadStream>[1]) => {
      readStreamPaths.push(String(p));
      return realCreateReadStream(p, opts);
    });

    // 1. Server supports Accept-Ranges: bytes -> uses parallel range requests and skips computeFileSha256
    const rangeHeaders: string[] = [];
    let headCalls = 0;
    const opened: string[] = [];
    const parallelInstaller = new AppleContainerInstaller({
      cacheDir,
      mirrorUrl: 'https://dl.hi0.app/deps/apple-container/container.pkg',
      upstreamUrl: 'https://github.com/apple/container/releases/download/1.7.1/container.pkg',
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      parallelConcurrency: 3,
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          headCalls += 1;
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
          });
        }
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        rangeHeaders.push(range);
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m, `Expected Range header, got: ${range}`);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${payload.length}`,
          },
        });
      },
      openPkgFn: async (pkgPath) => {
        opened.push(pkgPath);
      },
    });

    const snap = await parallelInstaller.installAndOpen();
    assert.equal(snap.phase, 'opened');
    assert.equal(headCalls, 1);
    assert.equal(rangeHeaders.length, 4);
    assert.equal(opened.length, 1);
    assert.equal(readStreamPaths.length, 0, 'Fresh parallel pkg download must skip computeFileSha256');

    // 2. Server does NOT support Accept-Ranges: bytes -> falls back cleanly to single-stream download
    let fallbackHeadCalls = 0;
    let fallbackGetCalls = 0;
    const fallbackInstaller = new AppleContainerInstaller({
      cacheDir: fallbackDir,
      mirrorUrl: 'https://dl.hi0.app/deps/apple-container/container.pkg',
      upstreamUrl: 'https://github.com/apple/container/releases/download/1.7.1/container.pkg',
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      parallelConcurrency: 3,
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          fallbackHeadCalls += 1;
          return new Response(null, {
            status: 200,
            headers: { 'content-length': String(payload.length) },
          });
        }
        fallbackGetCalls += 1;
        return makeByteResponse(payload);
      },
      openPkgFn: async () => {},
    });

    const snap2 = await fallbackInstaller.installAndOpen();
    assert.equal(snap2.phase, 'opened');
    assert.equal(fallbackHeadCalls, 1);
    assert.equal(fallbackGetCalls, 1);
    assert.equal(readStreamPaths.length, 0, 'Fresh single-stream fallback pkg download must also skip computeFileSha256');
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(fallbackDir, { recursive: true, force: true });
  }
});

test('ensureAppleContainerKernelFromMirror skips computeFileSha256 for fresh archive download and rejects tampered archive before extraction', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'hi0-kernel-inline-sha-'));
  try {
    const archiveBytes = Buffer.from('kernel-archive-inline-sha-fixture');
    const kernelBytes = Buffer.from('kernel-binary-fixture');
    const readStreamPaths: string[] = [];
    const realCreateReadStream = fs.createReadStream.bind(fs);
    t.mock.method(fs, 'createReadStream', (p: Parameters<typeof fs.createReadStream>[0], opts?: Parameters<typeof fs.createReadStream>[1]) => {
      readStreamPaths.push(String(p));
      return realCreateReadStream(p, opts);
    });

    const res = await ensureAppleContainerKernelFromMirror({
      homeDir: fakeHome,
      mirrorUrl: 'https://dl.hi0.app/deps/apple-container/vmlinux.tar.gz',
      expectedArchiveSha256: sha256Hex(archiveBytes),
      binaryName: 'vmlinux-6.18.56-208-debug',
      expectedBinarySha256: sha256Hex(kernelBytes),
      fetchFn: async () => makeByteResponse(archiveBytes),
      extractTarGzFn: async (_archivePath, targetDir) => {
        writeFileSync(join(targetDir, 'vmlinux-6.18.56-208-debug'), kernelBytes);
      },
      runContainer: async () => 'ok',
    });
    assert.deepEqual(res, { installed: true, skipped: false });
    assert.equal(
      readStreamPaths.some((p) => p.endsWith('.tar.gz')),
      false,
      'Must skip computeFileSha256 on freshly downloaded kernel archive',
    );
    assert.equal(
      readStreamPaths.some((p) => p.endsWith('vmlinux-6.18.56-208-debug')),
      true,
      'Must still compute SHA-256 of extracted kernel binary from disk',
    );

    // Tampered archive must be rejected before extraction
    let extractedTampered = false;
    await assert.rejects(
      () =>
        ensureAppleContainerKernelFromMirror({
          homeDir: fakeHome,
          mirrorUrl: 'https://dl.hi0.app/deps/apple-container/vmlinux.tar.gz',
          expectedArchiveSha256: sha256Hex(archiveBytes),
          binaryName: 'vmlinux-6.18.56-208-debug',
          expectedBinarySha256: sha256Hex(kernelBytes),
          fetchFn: async () => makeByteResponse(Buffer.from('tampered-archive-bytes')),
          extractTarGzFn: async () => {
            extractedTampered = true;
          },
          runContainer: async () => 'ok',
        }),
      /Kernel archive checksum mismatch/i,
    );
    assert.equal(extractedTampered, false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
