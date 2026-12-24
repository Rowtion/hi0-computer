import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkForHi0Update, clearUpdateCheckCache } from '../src/update-checker.js';
import { generateUpdateSigningKeyPair } from '../src/update-signature.js';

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
