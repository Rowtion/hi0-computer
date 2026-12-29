import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkForHi0Update, clearUpdateCheckCache } from '../src/update-checker.js';
import {
  generateUpdateSigningKeyPair,
  verifyReleaseManifestSignature,
} from '../src/update-signature.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../../..');
const SCRIPT_PATH = join(ROOT, 'scripts/generate-release-manifest.mjs');

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

test('generateReleaseArtifacts produces SHA256SUMS.txt and latest.json accepted by update-checker', async () => {
  const mod = await import(pathToFileURL(SCRIPT_PATH).href);
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-release-manifest-'));

  try {
    const dmgBuf = Buffer.from('fake-dmg-payload-v0.4.0');
    const setupBuf = Buffer.from('fake-win-x64-setup-v0.4.0');
    const portableBuf = Buffer.from('fake-win-x64-portable-v0.4.0');

    writeFileSync(join(tmpDir, 'Hi0-0.4.0.dmg'), dmgBuf);
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-win-x64-setup.exe'), setupBuf);
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-win-x64-portable.zip'), portableBuf);

    const kp = generateUpdateSigningKeyPair();
    const res = await mod.generateReleaseArtifacts({
      assetsDir: tmpDir,
      outDir: tmpDir,
      version: '0.4.0',
      tag: 'v0.4.0',
      repo: 'Rowtion/hi0-computer',
      publishedAt: '2026-12-23T00:00:00.000Z',
      notes: 'Automated cross-platform release.',
      privateKey: kp.privateKeyPem,
      publicKey: kp.publicKeyBase64,
    });

    assert.equal(res.signed, true);

    const sumsText = readFileSync(res.sha256SumsPath, 'utf8');
    const sumLines = sumsText.trim().split('\n');
    assert.equal(sumLines.length, 3);
    assert.deepEqual(sumLines, [
      `${sha256Hex(portableBuf)}  Hi0-0.4.0-win-x64-portable.zip`,
      `${sha256Hex(setupBuf)}  Hi0-0.4.0-win-x64-setup.exe`,
      `${sha256Hex(dmgBuf)}  Hi0-0.4.0.dmg`,
    ]);

    const manifestRaw = readFileSync(res.manifestPath, 'utf8');
    const manifestJson = JSON.parse(manifestRaw);
    assert.equal(manifestJson.version, '0.4.0');
    assert.equal(manifestJson.prerelease, false);
    assert.equal(manifestJson.signatureAlg, 'ed25519');
    assert.equal(typeof manifestJson.signature, 'string');

    const mockFetch = (async () =>
      new Response(manifestRaw, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    clearUpdateCheckCache();
    const macCheck = await checkForHi0Update({
      currentVersion: '0.3.4',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: mockFetch,
      publicKey: kp.publicKeyBase64,
      requireSignature: true,
    });
    assert.equal(macCheck.ok, true);
    assert.equal(macCheck.updateAvailable, true);
    assert.equal(macCheck.signatureVerified, true);
    assert.equal(macCheck.latestVersion, '0.4.0');
    assert.equal(macCheck.prerelease, false);
    assert.equal(
      macCheck.downloadUrl,
      'https://github.com/Rowtion/hi0-computer/releases/download/v0.4.0/Hi0-0.4.0.dmg',
    );
    assert.equal(macCheck.sha256, sha256Hex(dmgBuf));
    assert.equal(macCheck.sizeBytes, dmgBuf.byteLength);

    const winCheck = await checkForHi0Update({
      currentVersion: '0.3.4',
      force: true,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: mockFetch,
      publicKey: kp.publicKeyBase64,
      requireSignature: true,
    });
    assert.equal(winCheck.ok, true);
    assert.equal(winCheck.updateAvailable, true);
    assert.equal(winCheck.signatureVerified, true);
    assert.equal(
      winCheck.downloadUrl,
      'https://github.com/Rowtion/hi0-computer/releases/download/v0.4.0/Hi0-0.4.0-win-x64-setup.exe',
    );
    assert.equal(winCheck.sha256, sha256Hex(setupBuf));
    assert.equal(winCheck.sizeBytes, setupBuf.byteLength);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generateReleaseArtifacts rejects mismatched public key and detects prerelease tags', async () => {
  const mod = await import(pathToFileURL(SCRIPT_PATH).href);
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-release-manifest-pre-'));

  try {
    writeFileSync(join(tmpDir, 'Hi0-0.4.1-alpha.1.dmg'), Buffer.from('alpha-dmg'));
    writeFileSync(join(tmpDir, 'Hi0-0.4.1-alpha.1-win-x64-setup.exe'), Buffer.from('alpha-exe'));
    writeFileSync(join(tmpDir, 'Hi0-0.4.1-alpha.1-win-x64-portable.zip'), Buffer.from('alpha-zip'));

    const kp1 = generateUpdateSigningKeyPair();
    const kp2 = generateUpdateSigningKeyPair();

    await assert.rejects(
      () =>
        mod.generateReleaseArtifacts({
          assetsDir: tmpDir,
          version: '0.4.1-alpha.1',
          tag: 'v0.4.1-alpha.1',
          privateKey: kp1.privateKeyPem,
          publicKey: kp2.publicKeyBase64,
        }),
      /failed Ed25519 signature verification/i,
    );

    const unsigned = await mod.generateReleaseArtifacts({
      assetsDir: tmpDir,
      version: '0.4.1-alpha.1',
      tag: 'v0.4.1-alpha.1',
    });
    assert.equal(unsigned.signed, false);
    assert.equal(unsigned.manifest.prerelease, true);
    assert.equal(unsigned.manifest.signature, undefined);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generate-release-manifest.mjs CLI runs end-to-end with HI0_UPDATE_PRIVATE_KEY', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-release-manifest-cli-'));
  try {
    writeFileSync(join(tmpDir, 'Hi0-0.4.0.dmg'), Buffer.from('cli-dmg'));
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-win-x64-setup.exe'), Buffer.from('cli-exe'));
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-win-x64-portable.zip'), Buffer.from('cli-zip'));

    const kp = generateUpdateSigningKeyPair();
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        SCRIPT_PATH,
        '--assets-dir',
        tmpDir,
        '--version',
        '0.4.0',
        '--tag',
        'v0.4.0',
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          HI0_UPDATE_PRIVATE_KEY: kp.privateKeyPem,
        },
        stdio: 'pipe',
      },
    );

    const manifest = JSON.parse(readFileSync(join(tmpDir, 'latest.json'), 'utf8'));
    assert.equal(manifest.version, '0.4.0');
    assert.equal(manifest.signatureAlg, 'ed25519');
    assert.ok(manifest.platforms['darwin-arm64']);
    assert.ok(manifest.platforms['win32-x64']);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generateReleaseArtifacts and CLI fail when --require-signature is set without HI0_UPDATE_PRIVATE_KEY', async () => {
  const mod = await import(pathToFileURL(SCRIPT_PATH).href);
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-release-manifest-reqsig-'));

  try {
    writeFileSync(join(tmpDir, 'Hi0-0.4.0.dmg'), Buffer.from('reqsig-dmg'));
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-win-x64-setup.exe'), Buffer.from('reqsig-exe'));
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-win-x64-portable.zip'), Buffer.from('reqsig-zip'));

    await assert.rejects(
      () =>
        mod.generateReleaseArtifacts({
          assetsDir: tmpDir,
          outDir: tmpDir,
          version: '0.4.0',
          tag: 'v0.4.0',
          requireSignature: true,
          privateKey: '   ',
        }),
      /require-signature|HI0_UPDATE_PRIVATE_KEY/i,
    );
    assert.equal(existsSync(join(tmpDir, 'latest.json')), false);

    const cliRes = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        SCRIPT_PATH,
        '--assets-dir',
        tmpDir,
        '--version',
        '0.4.0',
        '--tag',
        'v0.4.0',
        '--require-signature',
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          HI0_UPDATE_PRIVATE_KEY: '',
          HI0_UPDATE_PUBLIC_KEY: '',
        },
        encoding: 'utf8',
      },
    );

    assert.notEqual(cliRes.status, 0);
    assert.match(cliRes.stderr, /require-signature|HI0_UPDATE_PRIVATE_KEY/i);
    assert.equal(existsSync(join(tmpDir, 'latest.json')), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generateReleaseArtifacts and verifyReleaseManifestSignature accept escaped newline PEM public keys', async () => {
  const mod = await import(pathToFileURL(SCRIPT_PATH).href);
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-release-manifest-pem-'));

  try {
    writeFileSync(join(tmpDir, 'Hi0-0.4.0.dmg'), Buffer.from('pem-dmg'));
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-win-x64-setup.exe'), Buffer.from('pem-exe'));
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-win-x64-portable.zip'), Buffer.from('pem-zip'));

    const kp = generateUpdateSigningKeyPair();
    const publicKeyPem = createPublicKey(
      createPrivateKey({ key: kp.privateKeyPem, format: 'pem', type: 'pkcs8' }),
    )
      .export({ format: 'pem', type: 'spki' })
      .toString();
    const escapedPublicKeyPem = publicKeyPem.trim().replace(/\n/g, '\\n');
    const escapedPrivateKeyPem = kp.privateKeyPem.trim().replace(/\n/g, '\\n');

    const res = await mod.generateReleaseArtifacts({
      assetsDir: tmpDir,
      outDir: tmpDir,
      version: '0.4.0',
      tag: 'v0.4.0',
      requireSignature: true,
      privateKey: escapedPrivateKeyPem,
      publicKey: escapedPublicKeyPem,
    });

    assert.equal(res.signed, true);
    assert.equal(res.manifest.signatureAlg, 'ed25519');
    assert.equal(typeof res.manifest.signature, 'string');

    const directVerification = verifyReleaseManifestSignature(res.manifest, escapedPublicKeyPem);
    assert.deepEqual(directVerification, { valid: true });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pnpm release:manifest executes end-to-end with signing key and --require-signature', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-release-manifest-pnpm-'));
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const version = String(pkg.version).trim();
    writeFileSync(join(tmpDir, `Hi0-${version}.dmg`), Buffer.from('pnpm-dmg'));
    writeFileSync(join(tmpDir, `Hi0-${version}-win-x64-setup.exe`), Buffer.from('pnpm-exe'));
    writeFileSync(join(tmpDir, `Hi0-${version}-win-x64-portable.zip`), Buffer.from('pnpm-zip'));

    const kp = generateUpdateSigningKeyPair();
    const publicKeyPem = createPublicKey(
      createPrivateKey({ key: kp.privateKeyPem, format: 'pem', type: 'pkcs8' }),
    )
      .export({ format: 'pem', type: 'spki' })
      .toString();
    const escapedPublicKeyPem = publicKeyPem.trim().replace(/\n/g, '\\n');

    const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    execFileSync(
      pnpmBin,
      ['release:manifest', '--', '--assets-dir', tmpDir, '--require-signature'],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          HI0_UPDATE_PRIVATE_KEY: kp.privateKeyPem,
          HI0_UPDATE_PUBLIC_KEY: escapedPublicKeyPem,
        },
        stdio: 'pipe',
      },
    );

    const manifest = JSON.parse(readFileSync(join(tmpDir, 'latest.json'), 'utf8'));
    assert.equal(manifest.version, version);
    assert.equal(manifest.signatureAlg, 'ed25519');
    assert.equal(typeof manifest.signature, 'string');
    assert.ok(manifest.signature.length > 0);
    assert.deepEqual(verifyReleaseManifestSignature(manifest, escapedPublicKeyPem), { valid: true });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('release workflow enforces --require-signature, pins HI0_UPDATE_PUBLIC_KEY in builds, and verifies DEFAULT_UPDATE_PUBLIC_KEYS parity before publishing', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /SHOULD_PUBLISH:\s*\$\{\{\s*needs\.validate\.outputs\.should_publish\s*\}\}/);
  assert.match(workflow, /MANIFEST_ARGS\+=\(--require-signature\)/);
  assert.match(workflow, /Verify pinned Ed25519 update public key in macOS bundle/);
  assert.match(workflow, /Verify pinned Ed25519 update public key in Windows bundle/);
  assert.match(workflow, /Verify pinned DEFAULT_UPDATE_PUBLIC_KEYS parity with signed latest\.json/);
  assert.match(workflow, /Verify latest\.json signature before publishing/);
  const parityIdx = workflow.indexOf('Verify pinned DEFAULT_UPDATE_PUBLIC_KEYS parity with signed latest.json');
  const verifyIdx = workflow.indexOf('Verify latest.json signature before publishing');
  const publishIdx = workflow.indexOf('Create or update GitHub Release and upload assets');
  assert.ok(parityIdx > 0 && verifyIdx > parityIdx && publishIdx > verifyIdx);
});

test('pin-update-keys.mjs pins valid Ed25519 keys (including rotation lists and escaped PEM) and rejects invalid keys', async () => {
  const pinScriptPath = join(ROOT, 'packages/wland-hub/scripts/pin-update-keys.mjs');
  const mod = await import(pathToFileURL(pinScriptPath).href);
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-pin-keys-'));

  try {
    const outFile = join(tmpDir, 'pinned-update-keys.json');
    const emptyRes = mod.writePinnedUpdateKeys({ outFile, rawPublicKey: '' });
    assert.deepEqual(emptyRes.keys, []);
    assert.deepEqual(JSON.parse(readFileSync(outFile, 'utf8')), { keys: [] });

    const kp1 = generateUpdateSigningKeyPair();
    const kp2 = generateUpdateSigningKeyPair();
    const pem2 = createPublicKey(
      createPrivateKey({ key: kp2.privateKeyPem, format: 'pem', type: 'pkcs8' }),
    )
      .export({ format: 'pem', type: 'spki' })
      .toString()
      .trim()
      .replace(/\n/g, '\\n');

    const rotatedRes = mod.writePinnedUpdateKeys({
      outFile,
      rawPublicKey: `${kp1.publicKeyBase64},${pem2}`,
      requireKey: true,
    });
    assert.equal(rotatedRes.keys.length, 2);
    const written = JSON.parse(readFileSync(outFile, 'utf8')) as { keys: string[] };
    assert.equal(written.keys.length, 2);

    assert.throws(
      () => mod.writePinnedUpdateKeys({ outFile, rawPublicKey: '', requireKey: true }),
      /require-key|HI0_UPDATE_PUBLIC_KEY/i,
    );
    assert.throws(
      () => mod.writePinnedUpdateKeys({ outFile, rawPublicKey: 'not-a-valid-ed25519-key' }),
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('release workflow gates macOS and Windows packaging behind Ubuntu verify-workspace job', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');

  const verifyMatch = workflow.match(/^  verify-workspace:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(verifyMatch, 'expected verify-workspace job in release.yml');
  const verifyJob = verifyMatch[1];
  assert.match(verifyJob, /^\s+needs:\s*\[validate\]/m);
  assert.match(verifyJob, /^\s+runs-on:\s*ubuntu-latest/m);
  assert.match(verifyJob, /^\s+timeout-minutes:\s*20/m);
  assert.match(verifyJob, /run:\s*pnpm install --frozen-lockfile/);
  assert.match(verifyJob, /run:\s*pnpm build/);
  assert.match(verifyJob, /run:\s*pnpm typecheck:only/);
  assert.match(verifyJob, /run:\s*pnpm design:check/);
  assert.match(verifyJob, /run:\s*pnpm deadcode:check/);
  assert.match(verifyJob, /sudo sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0 \|\| true/);
  assert.match(verifyJob, /HI0_WLAND_TEST_CONCURRENCY:\s*['"]2['"]/);
  assert.match(verifyJob, /run:\s*pnpm -r test/);

  const macMatch = workflow.match(/^  package-macos:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(macMatch, 'expected package-macos job in release.yml');
  assert.match(macMatch[1], /^\s+needs:\s*\[validate,\s*verify-workspace\]/m);
  assert.doesNotMatch(macMatch[1], /pnpm typecheck:only/);

  const winMatch = workflow.match(/^  package-windows:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(winMatch, 'expected package-windows job in release.yml');
  assert.match(winMatch[1], /^\s+needs:\s*\[validate,\s*verify-workspace\]/m);

  const linuxMatch = workflow.match(/^  package-linux:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(linuxMatch, 'expected package-linux job in release.yml');
  assert.match(linuxMatch[1], /^\s+needs:\s*\[validate,\s*verify-workspace\]/m);
  assert.match(linuxMatch[1], /ubuntu-24\.04/);
  assert.match(linuxMatch[1], /ubuntu-24\.04-arm/);
  assert.match(linuxMatch[1], /Verify pinned Ed25519 update public key in Linux bundle/);
  assert.match(workflow, /release-assets\/Hi0-\$\{RELEASE_VERSION\}-linux-x64\.AppImage/);
  assert.match(workflow, /release-assets\/Hi0-\$\{RELEASE_VERSION\}-linux-arm64\.AppImage/);
  assert.match(workflow, /release-assets\/Hi0-\$\{RELEASE_VERSION\}-linux-x64\.deb/);
  assert.match(workflow, /release-assets\/Hi0-\$\{RELEASE_VERSION\}-linux-arm64\.deb/);
  assert.match(workflow, /release-assets\/Hi0-\*\.AppImage/);
  assert.match(workflow, /release-assets\/Hi0-\*\.deb/);
});

test('generateReleaseArtifacts emits signed Linux x64 and arm64 AppImage entries and checksums .deb assets', async () => {
  const mod = await import(pathToFileURL(SCRIPT_PATH).href);
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-release-manifest-linux-'));

  try {
    assert.equal(
      mod.resolvePlatformKeyForAsset('Hi0-0.4.0-linux-x64.AppImage', '0.4.0'),
      'linux-x64-appimage',
    );
    assert.equal(
      mod.resolvePlatformKeyForAsset('Hi0-0.4.0-linux-arm64.AppImage', '0.4.0'),
      'linux-arm64-appimage',
    );
    assert.equal(mod.resolvePlatformKeyForAsset('Hi0-0.4.0-linux-x64.deb', '0.4.0'), null);
    assert.equal(mod.resolvePlatformKeyForAsset('Hi0-0.4.0-linux-arm64.deb', '0.4.0'), null);

    const x64AppImageBuf = Buffer.from('\x7fELFfake-linux-x64-appimage-v0.4.0');
    const arm64AppImageBuf = Buffer.from('\x7fELFfake-linux-arm64-appimage-v0.4.0');
    const x64DebBuf = Buffer.from('!<arch>\nfake-linux-x64-deb-v0.4.0');
    const arm64DebBuf = Buffer.from('!<arch>\nfake-linux-arm64-deb-v0.4.0');

    writeFileSync(join(tmpDir, 'Hi0-0.4.0-linux-x64.AppImage'), x64AppImageBuf);
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-linux-arm64.AppImage'), arm64AppImageBuf);
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-linux-x64.deb'), x64DebBuf);
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-linux-arm64.deb'), arm64DebBuf);

    const kp = generateUpdateSigningKeyPair();
    const res = await mod.generateReleaseArtifacts({
      assetsDir: tmpDir,
      outDir: tmpDir,
      version: '0.4.0',
      tag: 'v0.4.0',
      repo: 'Rowtion/hi0-computer',
      publishedAt: '2026-12-28T00:00:00.000Z',
      privateKey: kp.privateKeyPem,
      publicKey: kp.publicKeyBase64,
      requireSignature: true,
    });

    assert.equal(res.signed, true);

    const sumsText = readFileSync(res.sha256SumsPath, 'utf8');
    const sumLines = sumsText.trim().split('\n');
    assert.equal(sumLines.length, 4);
    assert.deepEqual(sumLines, [
      `${sha256Hex(arm64AppImageBuf)}  Hi0-0.4.0-linux-arm64.AppImage`,
      `${sha256Hex(arm64DebBuf)}  Hi0-0.4.0-linux-arm64.deb`,
      `${sha256Hex(x64AppImageBuf)}  Hi0-0.4.0-linux-x64.AppImage`,
      `${sha256Hex(x64DebBuf)}  Hi0-0.4.0-linux-x64.deb`,
    ]);

    const manifestRaw = readFileSync(res.manifestPath, 'utf8');
    const manifestJson = JSON.parse(manifestRaw);
    assert.deepEqual(Object.keys(manifestJson.platforms), [
      'linux-arm64',
      'linux-arm64-appimage',
      'linux-x64',
      'linux-x64-appimage',
    ]);

    const mockFetch = (async () =>
      new Response(manifestRaw, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    clearUpdateCheckCache();
    const linuxX64AppImage = await checkForHi0Update({
      currentVersion: '0.3.4',
      force: true,
      platform: 'linux',
      arch: 'x64',
      linuxPackageFormat: 'appimage',
      fetchImpl: mockFetch,
      publicKey: kp.publicKeyBase64,
      requireSignature: true,
    });
    assert.equal(linuxX64AppImage.ok, true);
    assert.equal(linuxX64AppImage.updateAvailable, true);
    assert.equal(linuxX64AppImage.signatureVerified, true);
    assert.notEqual(linuxX64AppImage.canSelfUpdate, false);
    assert.equal(
      linuxX64AppImage.downloadUrl,
      'https://github.com/Rowtion/hi0-computer/releases/download/v0.4.0/Hi0-0.4.0-linux-x64.AppImage',
    );
    assert.equal(linuxX64AppImage.sha256, sha256Hex(x64AppImageBuf));
    assert.equal(linuxX64AppImage.sizeBytes, x64AppImageBuf.byteLength);

    clearUpdateCheckCache();
    const linuxArm64Generic = await checkForHi0Update({
      currentVersion: '0.3.4',
      force: true,
      platform: 'linux',
      arch: 'arm64',
      fetchImpl: mockFetch,
      publicKey: kp.publicKeyBase64,
      requireSignature: true,
    });
    assert.equal(linuxArm64Generic.ok, true);
    assert.equal(linuxArm64Generic.updateAvailable, true);
    assert.equal(linuxArm64Generic.signatureVerified, true);
    assert.equal(
      linuxArm64Generic.downloadUrl,
      'https://github.com/Rowtion/hi0-computer/releases/download/v0.4.0/Hi0-0.4.0-linux-arm64.AppImage',
    );
    assert.equal(linuxArm64Generic.sha256, sha256Hex(arm64AppImageBuf));
    assert.equal(linuxArm64Generic.sizeBytes, arm64AppImageBuf.byteLength);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
