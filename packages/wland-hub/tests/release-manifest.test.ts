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

    const pnpmArgs = ['release:manifest', '--', '--assets-dir', tmpDir, '--require-signature'];
    const npmExecPath = process.env.npm_execpath?.trim();
    const useNodeExecPath = Boolean(
      npmExecPath && /\.(?:cjs|mjs|js)$/i.test(npmExecPath),
    );
    const pnpmCmd = useNodeExecPath
      ? process.execPath
      : process.platform === 'win32'
        ? 'pnpm.cmd'
        : 'pnpm';
    execFileSync(
      pnpmCmd,
      useNodeExecPath ? [npmExecPath!, ...pnpmArgs] : pnpmArgs,
      {
        cwd: ROOT,
        env: {
          ...process.env,
          HI0_UPDATE_PRIVATE_KEY: kp.privateKeyPem,
          HI0_UPDATE_PUBLIC_KEY: escapedPublicKeyPem,
        },
        stdio: 'pipe',
        shell: !useNodeExecPath && process.platform === 'win32',
        windowsHide: true,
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

test('release and CI workflows share reusable verify-gates workflow and package-macos caches SwiftPM artifacts', () => {
  const releaseWorkflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
  const ciWorkflow = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  const verifyGatesWorkflow = readFileSync(join(ROOT, '.github/workflows/verify-gates.yml'), 'utf8');

  assert.match(verifyGatesWorkflow, /^on:\r?\n  workflow_call:/m);
  assert.match(verifyGatesWorkflow, /^permissions:\r?\n  contents: read/m);

  const jobsSectionMatch = verifyGatesWorkflow.match(/^jobs:\r?\n([\s\S]*)$/m);
  assert.ok(jobsSectionMatch, 'expected jobs section in verify-gates.yml');
  const jobIds = Array.from(jobsSectionMatch[1].matchAll(/^  ([a-zA-Z0-9_-]+):$/gm), (m) => m[1]);
  assert.deepEqual(jobIds, ['verify-linux'], 'expected verify-gates.yml to define exactly one consolidated verify-linux job');

  const verifyLinuxMatch = verifyGatesWorkflow.match(/^  verify-linux:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(verifyLinuxMatch, 'expected verify-linux job in verify-gates.yml');
  const verifyLinuxJob = verifyLinuxMatch[1];
  assert.match(verifyLinuxJob, /^\s+runs-on:\s*ubuntu-latest/m);
  assert.match(verifyLinuxJob, /^\s+timeout-minutes:\s*30/m);
  assert.match(verifyLinuxJob, /shellcheck --/);
  assert.match(verifyLinuxJob, /hadolint container\/Containerfile/);
  assert.match(verifyLinuxJob, /actionlint -shellcheck/);
  assert.equal((verifyLinuxJob.match(/run:\s*pnpm install --frozen-lockfile/g) ?? []).length, 1);
  assert.equal((verifyLinuxJob.match(/run:\s*pnpm build/g) ?? []).length, 1);
  assert.match(verifyLinuxJob, /run:\s*pnpm typecheck:only/);
  assert.match(verifyLinuxJob, /run:\s*pnpm verify:release --offline/);
  assert.match(verifyLinuxJob, /run:\s*pnpm design:check/);
  assert.match(verifyLinuxJob, /run:\s*pnpm deadcode:check/);
  assert.match(verifyLinuxJob, /uses:\s*\.\/\.github\/actions\/check-container-python/);
  const checkContainerPythonAction = readFileSync(
    join(ROOT, '.github/actions/check-container-python/action.yml'),
    'utf8',
  );
  assert.match(checkContainerPythonAction, /uvx ruff==0\.17\.6 check container/);
  assert.match(checkContainerPythonAction, /uvx ruff==0\.17\.6 format --check container/);
  assert.match(checkContainerPythonAction, /uvx mypy==2\.4\.1 container/);
  assert.match(checkContainerPythonAction, /unittest discover -s container\/tests -v/);
  assert.match(verifyLinuxJob, /sudo sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0 \|\| true/);
  assert.match(verifyLinuxJob, /HI0_WLAND_TEST_CONCURRENCY:\s*['"]2['"]/);
  assert.match(verifyLinuxJob, /HI0_CONSOLE_TEST_CONCURRENCY:\s*['"]2['"]/);
  assert.match(verifyLinuxJob, /run:\s*pnpm -r --workspace-concurrency=2 test/);

  const actionlintIdx = verifyLinuxJob.indexOf('actionlint -shellcheck');
  const installIdx = verifyLinuxJob.indexOf('run: pnpm install --frozen-lockfile');
  const buildIdx = verifyLinuxJob.indexOf('run: pnpm build');
  const typecheckIdx = verifyLinuxJob.indexOf('run: pnpm typecheck:only');
  const testIdx = verifyLinuxJob.indexOf('run: pnpm -r --workspace-concurrency=2 test');
  assert.ok(
    actionlintIdx > 0 && installIdx > actionlintIdx && buildIdx > installIdx && typecheckIdx > buildIdx && testIdx > typecheckIdx,
    'expected infra linters before pnpm install/build, followed by static checks and bounded pnpm -r test',
  );

  const releaseVerifyMatch = releaseWorkflow.match(/^  verify-gates:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(releaseVerifyMatch, 'expected verify-gates job in release.yml');
  assert.match(releaseVerifyMatch[1], /^\s+needs:\s*\[validate\]/m);
  assert.match(releaseVerifyMatch[1], /^\s+uses:\s*\.\/\.github\/workflows\/verify-gates\.yml/m);
  assert.doesNotMatch(releaseVerifyMatch[1], /^\s+secrets:/m);

  const macMatch = releaseWorkflow.match(/^  package-macos:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(macMatch, 'expected package-macos job in release.yml');
  assert.match(macMatch[1], /^\s+needs:\s*\[validate,\s*verify-gates\]/m);
  assert.doesNotMatch(macMatch[1], /pnpm typecheck:only/);
  const cacheIdx = macMatch[1].indexOf('uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  const swiftTestIdx = macMatch[1].indexOf('swift test --package-path apps/mac-shell');
  assert.ok(cacheIdx > 0 && swiftTestIdx > cacheIdx, 'expected SwiftPM actions/cache step before swift test in package-macos');
  assert.match(macMatch[1], /path:\s*apps\/mac-shell\/\.build/);

  const winMatch = releaseWorkflow.match(/^  package-windows:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(winMatch, 'expected package-windows job in release.yml');
  assert.match(winMatch[1], /^\s+needs:\s*\[validate,\s*verify-gates\]/m);

  const ciVerifyMatch = ciWorkflow.match(/^  verify-gates:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(ciVerifyMatch, 'expected verify-gates job in ci.yml');
  assert.match(ciVerifyMatch[1], /^\s+uses:\s*\.\/\.github\/workflows\/verify-gates\.yml/m);
  assert.doesNotMatch(ciVerifyMatch[1], /^\s+secrets:/m);

  const ciGateMatch = ciWorkflow.match(/^  ci-gate:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(ciGateMatch, 'expected ci-gate job in ci.yml');
  assert.match(ciGateMatch[1], /^\s+name:\s*CI Gate/m);
  assert.match(ciGateMatch[1], /^\s+needs:\s*\[changes,\s*verify-gates,\s*verify-macos-native\]/m);
  assert.match(ciGateMatch[1], /VERIFY_GATES_RESULT:\s*\$\{\{\s*needs\.verify-gates\.result\s*\}\}/);
});

test('release workflow publishes installers before signed latest.json to dl.hi0.dev R2 with release environment and live verification', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');

  // prepare-manifest passes --download-base-url for stable non-draft releases
  assert.match(workflow, /IS_PRERELEASE:\s*\$\{\{\s*needs\.validate\.outputs\.prerelease\s*\}\}/);
  assert.match(workflow, /IS_DRAFT:\s*\$\{\{\s*needs\.validate\.outputs\.is_draft\s*\}\}/);
  assert.match(
    workflow,
    /if \[\[ "\$IS_PRERELEASE" != "true" && "\$IS_DRAFT" != "true" \]\]; then\s+MANIFEST_ARGS\+=\(--download-base-url "https:\/\/dl\.hi0\.dev\/releases\/\$\{RELEASE_TAG\}"\)/,
  );

  // publish-release scoped to release environment
  const publishJobMatch = workflow.match(
    /^  publish-release:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m,
  );
  assert.ok(publishJobMatch, 'expected publish-release job in release.yml');
  const publishJob = publishJobMatch[1];
  assert.match(publishJob, /^\s+environment:\s*release$/m);
  assert.match(publishJob, /R2_ACCOUNT_ID:\s*\$\{\{\s*secrets\.R2_ACCOUNT_ID\s*\}\}/);
  assert.match(publishJob, /R2_BUCKET:\s*\$\{\{\s*secrets\.R2_BUCKET\s*\}\}/);
  assert.match(publishJob, /AWS_ACCESS_KEY_ID:\s*\$\{\{\s*secrets\.R2_ACCESS_KEY_ID\s*\}\}/);
  assert.match(publishJob, /AWS_SECRET_ACCESS_KEY:\s*\$\{\{\s*secrets\.R2_SECRET_ACCESS_KEY\s*\}\}/);

  // Versioned assets uploaded with immutable cache header before latest.json with short cache header
  const versionedUploadIdx = publishJob.indexOf(
    'aws s3 cp "$asset" "s3://${R2_BUCKET}/releases/${RELEASE_TAG}/${file_name}"',
  );
  const latestUploadIdx = publishJob.indexOf(
    'aws s3 cp "release-assets/latest.json" "s3://${R2_BUCKET}/releases/latest.json"',
  );
  const liveVerifyIdx = publishJob.indexOf(
    'Verify live dl.hi0.dev latest.json signature and asset URLs',
  );
  assert.ok(
    versionedUploadIdx > 0 && latestUploadIdx > versionedUploadIdx && liveVerifyIdx > latestUploadIdx,
    'expected versioned R2 uploads before latest.json upload and live verification',
  );
  assert.match(publishJob, /--cache-control "public, max-age=31536000, immutable"/);
  assert.match(publishJob, /--cache-control "public, max-age=60, must-revalidate"/);
  assert.match(
    publishJob,
    /if:\s*needs\.validate\.outputs\.prerelease != 'true' && needs\.validate\.outputs\.is_draft != 'true'/,
  );
  assert.match(publishJob, /fetch\(manifestUrl,\s*\{\s*cache:\s*"no-store"\s*\}\)/);
  assert.match(publishJob, /verifyReleaseManifestSignature\(manifest,\s*key\)/);
  assert.match(publishJob, /DEFAULT_UPDATE_PUBLIC_KEYS/);
});

test('build-windows workflow publishes runtime VHDX and merged manifest to versioned immutable R2 paths while preserving linux/arm64:oci', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/build-windows.yml'), 'utf8');

  const buildRuntimeMatch = workflow.match(
    /^  build-runtime-amd64:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m,
  );
  assert.ok(buildRuntimeMatch, 'expected build-runtime-amd64 job in build-windows.yml');
  const buildRuntimeJob = buildRuntimeMatch[1];

  assert.match(buildRuntimeJob, /^\s+runtime_build_id:\s*\$\{\{\s*steps\.export-runtime\.outputs\.runtime_build_id\s*\}\}/m);
  assert.match(
    buildRuntimeJob,
    /export HI0_RELEASE_BASE_URL="https:\/\/dl\.hi0\.dev\/runtime\/v1\/builds\/\$\{runtime_build_id\}"/,
  );
  assert.match(buildRuntimeJob, /bash scripts\/export-runtime-image\.sh/);
  assert.match(buildRuntimeJob, /expected_base_url = f"https:\/\/dl\.hi0\.dev\/runtime\/v1\/builds\/\{runtime_build_id\}"/);

  const publishRuntimeMatch = workflow.match(
    /^  publish-runtime-amd64:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m,
  );
  assert.ok(publishRuntimeMatch, 'expected publish-runtime-amd64 job in build-windows.yml');
  const publishRuntimeJob = publishRuntimeMatch[1];

  assert.match(publishRuntimeJob, /^\s+environment:\s*release$/m);
  assert.match(publishRuntimeJob, /R2_ACCOUNT_ID:\s*\$\{\{\s*secrets\.R2_ACCOUNT_ID\s*\}\}/);
  assert.match(publishRuntimeJob, /R2_BUCKET:\s*\$\{\{\s*secrets\.R2_BUCKET\s*\}\}/);
  assert.match(publishRuntimeJob, /AWS_ACCESS_KEY_ID:\s*\$\{\{\s*secrets\.R2_ACCESS_KEY_ID\s*\}\}/);
  assert.match(
    publishRuntimeJob,
    /AWS_SECRET_ACCESS_KEY:\s*\$\{\{\s*secrets\.R2_SECRET_ACCESS_KEY\s*\}\}/,
  );
  assert.match(
    publishRuntimeJob,
    /RUNTIME_BUILD_ID:\s*\$\{\{\s*needs\.build-runtime-amd64\.outputs\.runtime_build_id\s*\}\}/,
  );
  assert.match(publishRuntimeJob, /"linux\/arm64:oci"/);
  assert.match(publishRuntimeJob, /"linux\/amd64:wsl-vhdx"/);

  const archiveUploadIdx = publishRuntimeJob.indexOf(
    'aws s3 cp "$asset" "s3://${R2_BUCKET}/runtime/v1/builds/${RUNTIME_BUILD_ID}/${file_name}"',
  );
  const manifestUploadIdx = publishRuntimeJob.indexOf(
    'aws s3 cp "release-assets/manifest.json" "s3://${R2_BUCKET}/runtime/v1/manifest.json"',
  );
  const liveVerifyIdx = publishRuntimeJob.indexOf(
    'Verify live dl.hi0.dev runtime manifest and assets',
  );
  const pruneIdx = publishRuntimeJob.indexOf('Prune superseded R2 runtime builds');
  assert.ok(
    archiveUploadIdx > 0 &&
      manifestUploadIdx > archiveUploadIdx &&
      liveVerifyIdx > manifestUploadIdx &&
      pruneIdx > liveVerifyIdx,
    'expected versioned runtime archive uploads before manifest.json upload, live verification, and retention pruning',
  );

  // Forbid uploading unversioned mutable runtime/v1/${file_name} objects or setting immutable on mutable keys
  assert.doesNotMatch(
    publishRuntimeJob,
    /s3:\/\/\$\{R2_BUCKET\}\/runtime\/v1\/\$\{file_name\}/,
    'publish-runtime-amd64 must not upload unversioned runtime/v1/${file_name} keys',
  );
  const s3UploadBlocks = Array.from(
    publishRuntimeJob.matchAll(/aws s3 cp\s+([^\n]+(?:\n[ \t]+--[^\n]+)*)/g),
    (m) => m[0],
  );
  assert.ok(s3UploadBlocks.length >= 2, 'expected at least two aws s3 cp uploads in publish-runtime-amd64');
  for (const block of s3UploadBlocks) {
    if (block.includes('immutable')) {
      assert.match(
        block,
        /s3:\/\/\$\{R2_BUCKET\}\/runtime\/v1\/builds\/\$\{RUNTIME_BUILD_ID\}\//,
        `immutable Cache-Control is only permitted on versioned runtime/v1/builds/<build_id>/ keys: ${block}`,
      );
    }
    if (block.includes('runtime/v1/manifest.json')) {
      assert.match(block, /--cache-control "public, max-age=60, must-revalidate"/);
      assert.doesNotMatch(block, /immutable/);
    }
  }

  assert.match(publishRuntimeJob, /hi0-runtime-v1-amd64\.vhdx\.zst/);
  assert.match(publishRuntimeJob, /hi0-runtime-v1-amd64-rootfs\.tar\.zst/);
  assert.match(publishRuntimeJob, /hi0-runtime-v1-amd64\.tar\.zst/);
  assert.match(publishRuntimeJob, /--cache-control "public, max-age=31536000, immutable"/);
  assert.match(publishRuntimeJob, /--cache-control "public, max-age=60, must-revalidate"/);
  assert.match(publishRuntimeJob, /node scripts\/prune-runtime-builds\.mjs/);

  const pruneWorkflow = readFileSync(
    join(ROOT, '.github/workflows/prune-r2-runtime-builds.yml'),
    'utf8',
  );
  assert.match(pruneWorkflow, /^\s+schedule:/m);
  assert.match(pruneWorkflow, /^\s+environment:\s*release$/m);
  assert.match(pruneWorkflow, /node scripts\/prune-runtime-builds\.mjs/);
});

test('prune-runtime-builds.mjs protects active manifest builds and only prunes expired superseded builds', async () => {
  const pruneScriptPath = join(ROOT, 'scripts/prune-runtime-builds.mjs');
  const pruneMod = await import(pathToFileURL(pruneScriptPath).href);

  const manifest = {
    url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.zst',
    platforms: {
      'linux/arm64:oci': {
        url: 'https://dl.hi0.dev/runtime/v1/builds/arm64-active-1/hi0-runtime-v1-arm64.tar.zst',
      },
      'linux/amd64:oci': {
        url: 'https://dl.hi0.dev/runtime/v1/builds/amd64-active-9/hi0-runtime-v1-amd64.tar.zst',
      },
      'linux/amd64:wsl-rootfs': {
        url: 'https://dl.hi0.dev/runtime/v1/builds/amd64-active-9/hi0-runtime-v1-amd64-rootfs.tar.zst',
      },
      'linux/amd64:wsl-vhdx': {
        url: 'https://dl.hi0.dev/runtime/v1/builds/amd64-active-9/hi0-runtime-v1-amd64.vhdx.zst',
      },
    },
  };

  const protectedIds = pruneMod.extractProtectedBuildIds(manifest);
  assert.deepEqual(Array.from(protectedIds).sort(), ['amd64-active-9', 'arm64-active-1']);

  const nowMs = Date.parse('2026-06-01T00:00:00Z');
  const daysAgo = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();

  const objects = [
    // Active builds (even if 90 days old) must never be pruned
    { Key: 'runtime/v1/builds/arm64-active-1/hi0-runtime-v1-arm64.tar.zst', LastModified: daysAgo(90) },
    { Key: 'runtime/v1/builds/amd64-active-9/hi0-runtime-v1-amd64.vhdx.zst', LastModified: daysAgo(60) },
    // Superseded build within 30-day retention window -> kept
    { Key: 'runtime/v1/builds/old-within-window/hi0-runtime-v1-amd64.vhdx.zst', LastModified: daysAgo(10) },
    // Superseded builds older than 30 days, but within keepRecent=2 buffer (newest superseded) -> kept
    { Key: 'runtime/v1/builds/old-recent-2/hi0-runtime-v1-amd64.vhdx.zst', LastModified: daysAgo(35) },
    // Superseded build older than 30 days and outside keepRecent=2 -> pruned
    { Key: 'runtime/v1/builds/expired-1/hi0-runtime-v1-amd64.vhdx.zst', LastModified: daysAgo(45) },
    { Key: 'runtime/v1/builds/expired-1/hi0-runtime-v1-amd64.vhdx.zst.sha256', LastModified: daysAgo(45) },
    // Unversioned key outside builds/ prefix -> ignored
    { Key: 'runtime/v1/manifest.json', LastModified: daysAgo(120) },
  ];

  const plan = pruneMod.selectBuildsToPrune(objects, {
    protectedBuildIds: protectedIds,
    nowMs,
    retentionDays: 30,
    keepRecent: 2,
  });

  assert.deepEqual(plan.protectedBuildIds, ['amd64-active-9', 'arm64-active-1']);
  assert.deepEqual(plan.keptBuildIds, ['old-within-window', 'old-recent-2']);
  assert.deepEqual(plan.prunedBuildIds, ['expired-1']);
  assert.deepEqual(plan.keysToDelete, [
    'runtime/v1/builds/expired-1/hi0-runtime-v1-amd64.vhdx.zst',
    'runtime/v1/builds/expired-1/hi0-runtime-v1-amd64.vhdx.zst.sha256',
  ]);
});

test('verify-release.mjs remote helpers enforce linux/amd64:wsl-vhdx and Ed25519 release manifest signatures', async () => {
  const verifyScriptPath = join(ROOT, 'scripts/verify-release.mjs');
  const verifyMod = await import(pathToFileURL(verifyScriptPath).href);
  const genMod = await import(pathToFileURL(SCRIPT_PATH).href);

  // 1. Runtime manifest missing linux/amd64:wsl-vhdx must fail
  const missingVhdxFetch = (async (url: string | URL) => {
    if (String(url).endsWith('/manifest.json')) {
      return new Response(
        JSON.stringify({
          version: '1.1.0',
          platforms: {
            'linux/arm64:oci': {
              arch: 'arm64',
              format: 'oci',
              url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.zst',
              sizeBytes: 100,
            },
            'linux/amd64:oci': {
              arch: 'amd64',
              format: 'oci',
              url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64.tar.zst',
              sizeBytes: 200,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(null, { status: 200, headers: { 'Content-Length': '100' } });
  }) as unknown as typeof fetch;

  await assert.rejects(
    () =>
      verifyMod.verifyRemoteRuntimeManifest({
        manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
        fetchImpl: missingVhdxFetch,
      }),
    /linux\/amd64:wsl-vhdx/,
  );

  // 2. Runtime manifest with linux/amd64:wsl-vhdx and matching HEAD responses passes
  const validRuntimeFetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/manifest.json')) {
      return new Response(
        JSON.stringify({
          version: '1.1.0',
          platforms: {
            'linux/arm64:oci': {
              arch: 'arm64',
              format: 'oci',
              url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.zst',
              sizeBytes: 100,
            },
            'linux/amd64:wsl-vhdx': {
              arch: 'amd64',
              format: 'wsl-vhdx',
              url: 'https://dl.hi0.dev/runtime/v1/builds/96c7ee24abcd-100-1/hi0-runtime-v1-amd64.vhdx.zst',
              sizeBytes: 300,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    assert.equal(init?.method, 'HEAD');
    const len = u.includes('vhdx') ? '300' : '100';
    return new Response(null, { status: 200, headers: { 'Content-Length': len } });
  }) as unknown as typeof fetch;

  const runtimeSummary = await verifyMod.verifyRemoteRuntimeManifest({
    manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
    fetchImpl: validRuntimeFetch,
  });
  assert.match(runtimeSummary, /wsl-vhdx/);

  // 3. Release manifest without signature fails, and valid Ed25519-signed manifest passes
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-verify-remote-release-'));
  try {
    const dmgBuf = Buffer.from('remote-dmg-bytes');
    const exeBuf = Buffer.from('remote-exe-bytes');
    writeFileSync(join(tmpDir, 'Hi0-0.4.0.dmg'), dmgBuf);
    writeFileSync(join(tmpDir, 'Hi0-0.4.0-win-x64-setup.exe'), exeBuf);

    const kp = generateUpdateSigningKeyPair();
    const otherKp = generateUpdateSigningKeyPair();
    const signedRes = await genMod.generateReleaseArtifacts({
      assetsDir: tmpDir,
      outDir: tmpDir,
      version: '0.4.0',
      tag: 'v0.4.0',
      downloadBaseUrl: 'https://dl.hi0.dev/releases/v0.4.0',
      privateKey: kp.privateKeyPem,
      publicKey: kp.publicKeyBase64,
      requireSignature: true,
    });

    const unsignedManifest = { ...signedRes.manifest };
    delete unsignedManifest.signature;
    delete unsignedManifest.signatureAlg;

    const unsignedFetch = (async () =>
      new Response(JSON.stringify(unsignedManifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    await assert.rejects(
      () =>
        verifyMod.verifyRemoteReleaseManifest({
          manifestUrl: 'https://dl.hi0.dev/releases/latest.json',
          fetchImpl: unsignedFetch,
          publicKeys: [kp.publicKeyBase64],
        }),
      /missing Ed25519 signature/i,
    );

    const signedFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/latest.json')) {
        return new Response(JSON.stringify(signedRes.manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      assert.equal(init?.method, 'HEAD');
      const len = u.endsWith('.dmg') ? String(dmgBuf.byteLength) : String(exeBuf.byteLength);
      return new Response(null, { status: 200, headers: { 'Content-Length': len } });
    }) as unknown as typeof fetch;

    await assert.rejects(
      () =>
        verifyMod.verifyRemoteReleaseManifest({
          manifestUrl: 'https://dl.hi0.dev/releases/latest.json',
          fetchImpl: signedFetch,
          publicKeys: [otherKp.publicKeyBase64],
        }),
      /failed Ed25519 signature verification/i,
    );

    const releaseSummary = await verifyMod.verifyRemoteReleaseManifest({
      manifestUrl: 'https://dl.hi0.dev/releases/latest.json',
      fetchImpl: signedFetch,
      publicKeys: [kp.publicKeyBase64],
    });
    assert.match(releaseSummary, /v0\.4\.0/);
    assert.match(releaseSummary, /ed25519 verified/);
    assert.match(releaseSummary, /darwin-arm64/);
    assert.match(releaseSummary, /win32-x64/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CI workflow gates pull requests, main, schedule, and manual runs with bundled macOS smoke tests', () => {
  const ciWorkflow = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');

  const changesMatch = ciWorkflow.match(/^  changes:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(changesMatch, 'expected changes job in ci.yml');
  const changesJob = changesMatch[1];
  assert.match(
    changesJob,
    /"\$EVENT_NAME" == "push" \|\| "\$EVENT_NAME" == "schedule" \|\| "\$EVENT_NAME" == "workflow_dispatch"/,
  );
  for (const requiredPattern of [
    'apps/mac-shell/*',
    'plugins/*',
    'package.json',
    'pnpm-lock.yaml',
    '.node-version',
    'scripts/build-dmg.sh',
    'scripts/build-preview-mac-app.sh',
    'scripts/e2e-mac-smoke.sh',
    '.github/workflows/ci.yml',
  ]) {
    assert.ok(
      changesJob.includes(requiredPattern),
      `expected changes macOS path filter to include ${requiredPattern}`,
    );
  }

  const macNativeMatch = ciWorkflow.match(
    /^  verify-macos-native:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m,
  );
  assert.ok(macNativeMatch, 'expected verify-macos-native job in ci.yml');
  const macNativeJob = macNativeMatch[1];
  assert.match(macNativeJob, /github\.event_name == 'push'/);
  assert.match(macNativeJob, /github\.event_name == 'schedule'/);
  assert.match(macNativeJob, /github\.event_name == 'workflow_dispatch'/);
  assert.match(
    macNativeJob,
    /\(github\.event_name == 'pull_request' && needs\.changes\.outputs\.macos == 'true'\)/,
  );
  assert.match(macNativeJob, /uses:\s*pnpm\/action-setup@/);
  assert.match(macNativeJob, /uses:\s*actions\/setup-node@/);
  assert.match(macNativeJob, /node-version-file:\s*\.node-version/);
  assert.match(macNativeJob, /run:\s*pnpm install --frozen-lockfile/);
  assert.match(macNativeJob, /run:\s*pnpm build/);
  assert.match(macNativeJob, /path:\s*apps\/mac-shell\/\.build/);
  assert.match(macNativeJob, /path:\s*~\/\.cache\/hi0-build/);
  assert.match(macNativeJob, /HI0_BUNDLE_RUNTIME:\s*['"]1['"]/);
  assert.doesNotMatch(macNativeJob, /HI0_BUNDLE_RUNTIME:\s*['"]0['"]/);
  assert.doesNotMatch(macNativeJob, /scripts\/build-dmg\.sh/);

  const pnpmBuildIdx = macNativeJob.indexOf('run: pnpm build');
  const swiftTestIdx = macNativeJob.indexOf('swift test --package-path apps/mac-shell');
  const macBuildIdx = macNativeJob.indexOf('run: bash apps/mac-shell/build.sh');
  const codesignIdx = macNativeJob.indexOf('codesign --verify --deep --strict dist/Hi0.app');
  const smokeIdx = macNativeJob.indexOf('run: bash scripts/e2e-mac-smoke.sh');
  assert.ok(
    pnpmBuildIdx > 0 &&
      swiftTestIdx > pnpmBuildIdx &&
      macBuildIdx > swiftTestIdx &&
      codesignIdx > macBuildIdx &&
      smokeIdx > codesignIdx,
    'expected pnpm build -> swift test -> apps/mac-shell/build.sh -> codesign -> scripts/e2e-mac-smoke.sh order in verify-macos-native',
  );
});

