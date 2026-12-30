#!/usr/bin/env node
/**
 * Hi0 Computer — Layer 1 Automated Release Verification (`pnpm verify:release`)
 *
 * Verifies:
 *   1. Local build outputs & macOS Hi0.app / DMG artifact freshness (zero stale bundle drift)
 *   2. Remote dl.hi0.dev slim runtime manifest & multi-arch artifact availability (unless --offline)
 *   3. Live isolated Hub contract smoke on ephemeral `port: 0` (never touches live port 1108):
 *      - Isolated previewOrigin + MCP App CSP `frameDomains`
 *      - Sandboxed HTML Quick Look (`Origin: null`, `CORP: cross-origin`, sibling PNG/JSON, no sidebar-blocking frame-ancestors)
 *      - Embedded PDF Quick Look (`viewerToken` omits restrictive `frame-ancestors 'self'`)
 *      - Session/phase hygiene (no orphan `Search Hi0` running session)
 *      - Pause/Resume arbiter contract (human input allowed while PAUSED, agent tools blocked, pause & resume bump epoch)
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertVersionParity } from './check-version-parity.mjs';
import {
  auditPythonSitePackagesPth,
  checkNodeVersionCve2026143945,
} from './security-release-checks.mjs';
import { verifyWindowsBundle, verifyWindowsEmbeddedCliBoot } from './verify-win-bundle.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const argv = process.argv.slice(2);
const args = new Set(argv);
const OFFLINE = args.has('--offline');
const REQUIRE_DMG = args.has('--require-dmg');
const REQUIRE_WIN = args.has('--require-win');

function resolveWinArch() {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--arch' && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (argv[i].startsWith('--arch=')) {
      return argv[i].slice('--arch='.length);
    }
  }
  return process.env.TARGET_ARCH || process.env.HI0_WIN_ARCH || (process.arch === 'arm64' ? 'arm64' : 'x64');
}

const WIN_ARCH = resolveWinArch();
const MANIFEST_URL =
  process.env.HI0_RUNTIME_MANIFEST_URL || 'https://dl.hi0.dev/runtime/v1/manifest.json';
const RELEASE_MANIFEST_URL =
  process.env.HI0_RELEASE_MANIFEST_URL || 'https://dl.hi0.dev/releases/latest.json';

function parsePublicKeyList(rawInput) {
  if (!rawInput) return [];
  const rawList = typeof rawInput === 'string' ? [rawInput] : rawInput;
  const out = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const normalized =
      trimmed.includes('BEGIN PUBLIC KEY') && trimmed.includes('\\n')
        ? trimmed.replace(/\\n/g, '\n')
        : trimmed;
    const pemRe = /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g;
    let matchedPem = false;
    let m;
    while ((m = pemRe.exec(normalized)) !== null) {
      matchedPem = true;
      out.push(m[0].trim());
    }
    const remainder = matchedPem ? normalized.replace(pemRe, '') : normalized;
    for (const part of remainder.split(',')) {
      const key = part.trim();
      if (key) out.push(key);
    }
  }
  return Array.from(new Set(out));
}

async function loadHubUpdateVerificationHelpers() {
  const checkerMod = await import(
    pathToFileURL(join(ROOT, 'packages/wland-hub/dist/update-checker.js')).href
  );
  const sigMod = await import(
    pathToFileURL(join(ROOT, 'packages/wland-hub/dist/update-signature.js')).href
  );
  return {
    defaultPublicKeys: Array.isArray(checkerMod.DEFAULT_UPDATE_PUBLIC_KEYS)
      ? checkerMod.DEFAULT_UPDATE_PUBLIC_KEYS
      : [],
    verifyReleaseManifestSignature: sigMod.verifyReleaseManifestSignature,
  };
}

export async function verifyRemoteRuntimeManifest({
  manifestUrl = MANIFEST_URL,
  fetchImpl = fetch,
} = {}) {
  const res = await fetchImpl(manifestUrl, { cache: 'no-store' });
  assert.equal(res.status, 200, `Manifest returned HTTP ${res.status}`);
  const manifest = await res.json();
  const platformMap =
    manifest.platforms && typeof manifest.platforms === 'object'
      ? manifest.platforms
      : manifest.images && typeof manifest.images === 'object'
        ? manifest.images
        : {};
  assert.ok(
    platformMap['linux/amd64:wsl-vhdx'] && typeof platformMap['linux/amd64:wsl-vhdx'] === 'object',
    `Runtime manifest at ${manifestUrl} is missing required platform entry 'linux/amd64:wsl-vhdx'`,
  );
  const entries = Object.entries(platformMap);
  assert.ok(entries.length >= 2, `Expected >= 2 runtime images in manifest, got ${entries.length}`);

  const checked = [];
  for (const [key, img] of entries) {
    assert.ok(
      img && typeof img === 'object' && typeof img.url === 'string' && img.url.startsWith('https://'),
      `Invalid image URL for ${key}`,
    );
    const head = await fetchImpl(img.url, { method: 'HEAD', cache: 'no-store' });
    assert.equal(head.status, 200, `HEAD ${img.url} returned ${head.status}`);
    const contentLen = Number(head.headers.get('content-length') || 0);
    const expectedBytes =
      typeof img.sizeBytes === 'number'
        ? img.sizeBytes
        : typeof img.bytes === 'number'
          ? img.bytes
          : 0;
    if (expectedBytes > 0) {
      assert.equal(contentLen, expectedBytes, `Content-Length mismatch for ${img.url}`);
    }
    checked.push(
      `${img.arch || key}:${img.format || 'oci'} (${(contentLen / (1024 * 1024)).toFixed(1)} MB)`,
    );
  }
  return `v${manifest.version || '?'} · ${checked.join(', ')}`;
}

export async function verifyRemoteReleaseManifest({
  manifestUrl = RELEASE_MANIFEST_URL,
  fetchImpl = fetch,
  publicKeys,
  requirePublicKey = process.env.HI0_REQUIRE_UPDATE_PUBLIC_KEY === '1',
} = {}) {
  const res = await fetchImpl(manifestUrl, { cache: 'no-store' });
  assert.equal(res.status, 200, `Release manifest returned HTTP ${res.status}`);
  const manifest = await res.json();

  const manifestVersion = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  assert.ok(manifestVersion.length > 0, `Release manifest at ${manifestUrl} is missing version`);

  const signature = typeof manifest?.signature === 'string' ? manifest.signature.trim() : '';
  const signatureAlg =
    typeof manifest?.signatureAlg === 'string' ? manifest.signatureAlg.trim().toLowerCase() : '';
  assert.ok(signature.length > 0, `Release manifest at ${manifestUrl} is missing Ed25519 signature`);
  assert.equal(
    signatureAlg,
    'ed25519',
    `Release manifest at ${manifestUrl} must specify signatureAlg 'ed25519' (got '${signatureAlg || 'missing'}')`,
  );
  assert.equal(
    Buffer.from(signature, 'base64').length,
    64,
    `Release manifest at ${manifestUrl} has invalid Ed25519 signature length`,
  );

  const { defaultPublicKeys, verifyReleaseManifestSignature } =
    await loadHubUpdateVerificationHelpers();
  const candidateKeys =
    publicKeys !== undefined
      ? parsePublicKeyList(publicKeys)
      : parsePublicKeyList([...defaultPublicKeys, process.env.HI0_UPDATE_PUBLIC_KEY || '']);

  let sigSummary = 'ed25519 signature present (no pinned key in local build)';
  if (candidateKeys.length > 0) {
    let matched = false;
    let lastReason = 'verification failed';
    for (const key of candidateKeys) {
      const verification = verifyReleaseManifestSignature(manifest, key);
      if (verification.valid) {
        matched = true;
        break;
      }
      if (verification.reason) lastReason = verification.reason;
    }
    assert.ok(
      matched,
      `Release manifest at ${manifestUrl} failed Ed25519 signature verification: ${lastReason}`,
    );
    sigSummary = `ed25519 verified (${candidateKeys.length} key${candidateKeys.length === 1 ? '' : 's'})`;
  } else if (requirePublicKey) {
    throw new Error(
      'Ed25519 signature verification requires at least one pinned DEFAULT_UPDATE_PUBLIC_KEYS entry or HI0_UPDATE_PUBLIC_KEY',
    );
  }

  const platforms =
    manifest.platforms && typeof manifest.platforms === 'object' ? manifest.platforms : {};
  const entries = Object.entries(platforms);
  assert.ok(entries.length >= 1, `Release manifest at ${manifestUrl} has no platform entries`);

  const checked = [];
  for (const [platformKey, entry] of entries) {
    assert.ok(
      entry && typeof entry === 'object' && typeof entry.url === 'string' && entry.url.startsWith('https://'),
      `Invalid download URL for platform ${platformKey}`,
    );
    const head = await fetchImpl(entry.url, { method: 'HEAD', cache: 'no-store' });
    assert.equal(head.status, 200, `HEAD ${entry.url} (${platformKey}) returned ${head.status}`);
    const contentLen = Number(head.headers.get('content-length') || 0);
    const expectedBytes = typeof entry.sizeBytes === 'number' ? entry.sizeBytes : 0;
    if (expectedBytes > 0) {
      assert.equal(contentLen, expectedBytes, `Content-Length mismatch for ${entry.url}`);
    }
    checked.push(`${platformKey} (${(contentLen / (1024 * 1024)).toFixed(1)} MB)`);
  }

  return `v${manifestVersion} · ${sigSummary} · ${checked.join(', ')}`;
}

const results = [];

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function findDanglingSymlinks(dir, hits = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      try {
        statSync(full);
      } catch {
        hits.push(full);
      }
    } else if (ent.isDirectory()) {
      findDanglingSymlinks(full, hits);
    }
  }
  return hits;
}

async function runCheck(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - started, detail: detail || '' });
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''} (${Date.now() - started}ms)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, ms: Date.now() - started, detail: msg });
    console.error(`  FAIL  ${name} — ${msg}`);
  }
}

async function main() {
console.log('\nHi0 Computer · Layer 1 Release Verification\n');

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const version = String(pkg.version || '').trim();
const targetVersion = String(process.env.HI0_VERSION || version).trim();

// 0. Cross-manifest version parity (root package.json, release workspace packages, win-shell Cargo.toml, Hi0.exe.manifest, hi0-setup.iss)
await runCheck('Cross-manifest version parity', async () => {
  const res = assertVersionParity({ rootDir: ROOT, expectedVersion: targetVersion });
  return `v${res.version} (manifest ${res.winFileVersion})`;
});

await runCheck('Version parity unit tests', async () => {
  const testFile = join(ROOT, 'scripts', 'check-version-parity.test.mjs');
  const res = spawnSync(process.execPath, ['--test', testFile], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || `node --test exited with code ${res.status}`).trim());
  }
  return 'scripts/check-version-parity.test.mjs passed';
});

// 0.5 Node.js CVE-2026-143945 & Python site-packages .pth anomaly audit
await runCheck('Node.js CVE-2026-143945 guardrail', async () => {
  const check = checkNodeVersionCve2026143945(process.version);
  if (!check.ok && process.env.HI0_ALLOW_DEV_NODE !== '1') {
    throw new Error(check.reason);
  }
  return check.ok ? `Node ${check.version} safe` : `WARN bypassed via HI0_ALLOW_DEV_NODE=1 (${check.reason})`;
});

await runCheck('Python site-packages .pth anomaly check', async () => {
  const candidateDirs = (process.env.HI0_AUDIT_SITE_PACKAGES || '')
    .split(':')
    .map((s) => s.trim())
    .filter(Boolean);
  const audit = auditPythonSitePackagesPth(candidateDirs);
  assert.ok(
    audit.ok,
    `Anomalous .pth files detected: ${audit.findings.map((f) => `${f.file} (${f.reason})`).join('; ')}`,
  );
  return candidateDirs.length > 0
    ? `audited ${candidateDirs.length} site-packages dirs (0 anomalies)`
    : 'no extra site-packages dirs passed (check helper ready)';
});

// 1. Workspace build artifacts
await runCheck('Workspace dist artifacts present', async () => {
  const required = [
    'packages/protocol/dist/index.js',
    'packages/hi0-managed-agent/dist/index.js',
    'packages/wland-hub/dist/index.js',
    'packages/wland-hub/dist/server.js',
    'packages/wland-hub/dist/workspace-preview.js',
    'packages/wland-hub/dist/firewall.py',
    'packages/wland-hub/dist/mcp-app-live.html',
    'packages/mcp-server/dist/stdio.js',
    'apps/space-console/dist/index.html',
  ];
  for (const rel of required) {
    assert.ok(existsSync(join(ROOT, rel)), `Missing built artifact: ${rel} (run pnpm build first)`);
  }
  const fwSrc = sha256File(join(ROOT, 'container/firewall.py'));
  const fwDist = sha256File(join(ROOT, 'packages/wland-hub/dist/firewall.py'));
  assert.equal(fwDist, fwSrc, 'packages/wland-hub/dist/firewall.py is out of sync with container/firewall.py');
  return `v${version}, firewall.py synced`;
});

// 2. macOS app bundle & DMG freshness (checked if present or --require-dmg)
const appBundleDir = join(ROOT, 'dist', 'Hi0.app');
const dmgPath = join(ROOT, 'dist', `Hi0-${version}.dmg`);
if (process.platform === 'darwin' && (REQUIRE_DMG || existsSync(appBundleDir) || existsSync(dmgPath))) {
  await runCheck(`macOS bundle & DMG freshness (Hi0-${version}.dmg)`, async () => {
    assert.ok(existsSync(appBundleDir), `Missing ${appBundleDir}`);
    assert.ok(existsSync(dmgPath), `Missing ${dmgPath}`);

    const plist = readFileSync(join(appBundleDir, 'Contents', 'Info.plist'), 'utf8');
    assert.ok(
      plist.includes(`<string>${version}</string>`),
      `Info.plist CFBundleShortVersionString does not match ${version}`,
    );

    assert.ok(
      plist.includes('<key>NSMicrophoneUsageDescription</key>'),
      'Info.plist missing NSMicrophoneUsageDescription for Live Duplex Voice',
    );

    const bundledIndex = join(
      appBundleDir,
      'Contents/Resources/runtime/apps/space-console/dist/index.html',
    );
    const bundledFw = join(
      appBundleDir,
      'Contents/Resources/runtime/packages/wland-hub/dist/firewall.py',
    );
    const bundledManagedAgent = join(
      appBundleDir,
      'Contents/Resources/runtime/packages/wland-hub/node_modules/@hi0/managed-agent/dist/index.js',
    );
    assert.ok(existsSync(bundledIndex), 'Missing bundled space-console/dist/index.html inside Hi0.app');
    assert.ok(existsSync(bundledFw), 'Missing bundled firewall.py inside Hi0.app');
    assert.ok(
      existsSync(bundledManagedAgent),
      'Missing bundled @hi0/managed-agent/dist/index.js inside Hi0.app',
    );

    assert.equal(
      sha256File(bundledIndex),
      sha256File(join(ROOT, 'apps/space-console/dist/index.html')),
      'dist/Hi0.app contains stale space-console build — rerun pnpm mac:dmg',
    );
    assert.equal(
      sha256File(bundledFw),
      sha256File(join(ROOT, 'packages/wland-hub/dist/firewall.py')),
      'dist/Hi0.app contains stale firewall.py — rerun pnpm mac:dmg',
    );
    assert.equal(
      sha256File(bundledManagedAgent),
      sha256File(join(ROOT, 'packages/hi0-managed-agent/dist/index.js')),
      'dist/Hi0.app contains stale @hi0/managed-agent build — rerun pnpm mac:dmg',
    );

    const dangling = findDanglingSymlinks(join(appBundleDir, 'Contents/Resources/runtime'));
    assert.equal(dangling.length, 0, `Dangling symlinks in Hi0.app runtime: ${dangling.slice(0, 3).join(', ')}`);

    const dmgStat = lstatSync(dmgPath);
    const sizeMb = (dmgStat.size / (1024 * 1024)).toFixed(1);
    return `${sizeMb} MB, 0 stale assets, 0 dangling symlinks`;
  });

  await runCheck('Bundled Hi0.app cli.js real boot under embedded Node', async () => {
    const rtDir = join(appBundleDir, 'Contents/Resources/runtime');
    const bundledNode = join(rtDir, 'node');
    const bundledCli = join(rtDir, 'packages/wland-hub/dist/cli.js');
    const bundledConsoleDist = join(rtDir, 'apps/space-console/dist');
    assert.ok(existsSync(bundledNode), `Missing bundled node at ${bundledNode}`);
    assert.ok(existsSync(bundledCli), `Missing bundled cli.js at ${bundledCli}`);

    const port = await new Promise((resolvePort, rejectPort) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const addr = s.address();
        const p = typeof addr === 'object' && addr ? addr.port : 0;
        s.close(() => resolvePort(p));
      });
      s.on('error', rejectPort);
    });
    assert.ok(port > 0, 'Failed to allocate ephemeral port');

    const tmpRoot = mkdtempSync(join(tmpdir(), 'hi0-release-cli-boot-'));
    const dataDir = join(tmpRoot, 'data');
    const wsDir = join(tmpRoot, 'workspace');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    const sessionToken = 'release-verify-session-token-0123456789abcdef';

    const child = spawn(bundledNode, [bundledCli], {
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: tmpRoot,
        HI0_HUB_PORT: String(port),
        HI0_DATA_DIR: dataDir,
        HI0_WORKSPACE_DIR: wsDir,
        HI0_CONSOLE_DIST: bundledConsoleDist,
        HI0_HUB_SESSION_TOKEN: sessionToken,
        HI0_DISABLE_UPDATE_CHECK: '1',
        HI0_NO_VM: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });

    try {
      const deadline = Date.now() + 12_000;
      let ready = false;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(
            `Bundled cli.js exited early (code=${child.exitCode})\nstdout=${stdout}\nstderr=${stderr}`,
          );
        }
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // Retry until ready
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, `Bundled cli.js timed out waiting for /api/health\nstdout=${stdout}\nstderr=${stderr}`);

      const auth = { 'X-Hi0-Session-Token': sessionToken };
      for (const [ep, needsAuth] of [
        ['/', false],
        ['/api/health', false],
        ['/api/status', true],
        ['/api/managed/status', true],
        ['/api/managed/providers', true],
        ['/api/system/bootstrap', true],
        ['/api/space', true],
        ['/api/desktop/customization', true],
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}${ep}`, {
          headers: needsAuth ? auth : {},
        });
        assert.equal(res.status, 200, `GET ${ep} failed with HTTP ${res.status}`);
      }

      const sessRes = await fetch(`http://127.0.0.1:${port}/api/managed/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ title: 'Release CLI Smoke' }),
      });
      assert.ok(
        sessRes.status === 200 || sessRes.status === 201,
        `POST /api/managed/sessions failed with HTTP ${sessRes.status}`,
      );
      const sessBody = await sessRes.json();
      assert.ok(sessBody?.ok && sessBody?.session?.id, 'Expected created session ID');

      return `port=${port}, 9 endpoints + SQLite session create verified`;
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 250));
      if (child.exitCode === null) child.kill('SIGKILL');
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
}

// 2b. Windows staged bundle, checksums, plugin manifests & embedded Node boot (checked if present or --require-win)
const winStageDir = join(ROOT, 'dist', `Hi0-win-${WIN_ARCH}`);
const winSetupExe = join(ROOT, 'dist', `Hi0-${targetVersion}-win-${WIN_ARCH}-setup.exe`);
const winPortableZip = join(ROOT, 'dist', `Hi0-${targetVersion}-win-${WIN_ARCH}-portable.zip`);
if (
  process.platform === 'win32' &&
  (REQUIRE_WIN || existsSync(winStageDir) || existsSync(winSetupExe) || existsSync(winPortableZip))
) {
  await runCheck(
    `Windows bundle, plugins & SHA256SUMS freshness (Hi0-win-${WIN_ARCH})`,
    async () => verifyWindowsBundle({ rootDir: ROOT, version: targetVersion, arch: WIN_ARCH }),
  );

  await runCheck('Bundled Windows cli.js real boot under embedded node.exe', async () =>
    verifyWindowsEmbeddedCliBoot({ stageDir: winStageDir, version: targetVersion }),
  );
}

// 3. Remote runtime image manifest & release manifest checks
if (!OFFLINE) {
  await runCheck('Remote runtime manifest & R2 artifacts (dl.hi0.dev)', async () =>
    verifyRemoteRuntimeManifest({ manifestUrl: MANIFEST_URL }),
  );

  await runCheck('Remote release manifest & Ed25519 signature (dl.hi0.dev)', async () =>
    verifyRemoteReleaseManifest({ manifestUrl: RELEASE_MANIFEST_URL }),
  );
}

// 4. Isolated live Hub contract verification on port: 0
await runCheck('Isolated Hub runtime contract (port: 0)', async () => {
  const serverMod = await import(pathToFileURL(join(ROOT, 'packages/wland-hub/dist/server.js')).href);
  const hubMod = await import(pathToFileURL(join(ROOT, 'packages/wland-hub/dist/index.js')).href);
  const { createHubServer } = serverMod;
  const { HI0_MCP_APP_RESOURCE_URI, MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } = hubMod;

  const tmpRoot = mkdtempSync(join(tmpdir(), 'hi0-verify-release-'));
  const wsDir = join(tmpRoot, 'workspace');
  const demoDir = join(wsDir, 'out', 'qa-demo');
  mkdirSync(demoDir, { recursive: true });
  writeFileSync(join(demoDir, 'index.html'), '<!doctype html><html><body><img src="./chart.png"></body></html>');
  writeFileSync(
    join(demoDir, 'chart.png'),
    Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de', 'hex'),
  );
  writeFileSync(join(demoDir, 'data.json'), JSON.stringify({ ok: true }));
  writeFileSync(join(demoDir, 'report.pdf'), '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    baseDataDir: join(tmpRoot, 'data'),
    initialControlState: 'AGENT_CONTROL',
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    const userRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'qa-verifier', displayName: 'QA Verifier' }),
    });
    assert.equal(userRes.status, 200);
    const { token: mcpToken } = await userRes.json();
    assert.ok(mcpToken);

    const stRes = await fetch(`${hub.url}/api/status`, { headers: authHeaders });
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.ok(st.previewOrigin && st.previewOrigin !== hub.url, 'previewOrigin must be separate from Hub origin');

    const mcpHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${mcpToken}`,
    };
    const initRes = await fetch(`${hub.url}/mcp?user=qa-verifier`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
        },
      }),
    });
    const mcpSid = initRes.headers.get('mcp-session-id');
    assert.ok(mcpSid);

    const resList = await fetch(`${hub.url}/mcp?user=qa-verifier`, {
      method: 'POST',
      headers: { ...mcpHeaders, 'Mcp-Session-Id': mcpSid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} }),
    });
    const resListBody = await resList.json();
    const appRes = resListBody.result.resources.find((r) => r.uri === HI0_MCP_APP_RESOURCE_URI);
    assert.ok(appRes?._meta?.ui?.csp?.frameDomains?.includes(st.previewOrigin), 'frameDomains missing previewOrigin');

    const launchRes = await fetch(`${hub.url}/mcp?user=qa-verifier`, {
      method: 'POST',
      headers: { ...mcpHeaders, 'Mcp-Session-Id': mcpSid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hi0_execute', arguments: {} } }),
    });
    const launchBody = await launchRes.json();
    const viewerToken = launchBody.result?._meta?.['hi0/viewer']?.token;
    assert.ok(viewerToken);

    const previewReq = await fetch(`${hub.url}/api/space/preview-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Viewer-Token': viewerToken },
      body: JSON.stringify({ path: 'out/qa-demo/index.html' }),
    });
    assert.equal(previewReq.status, 200);
    const { url: htmlUrl } = await previewReq.json();
    assert.ok(htmlUrl.startsWith(st.previewOrigin));

    for (const targetUrl of [
      htmlUrl,
      htmlUrl.replace(/index\.html$/, 'chart.png'),
      htmlUrl.replace(/index\.html$/, 'data.json'),
    ]) {
      const r = await fetch(targetUrl, { headers: { Origin: 'null' } });
      assert.equal(r.status, 200, `Expected 200 for ${targetUrl} with Origin: null`);
      assert.equal(r.headers.get('cross-origin-resource-policy'), 'cross-origin');
      const csp = r.headers.get('content-security-policy');
      if (targetUrl === htmlUrl) {
        assert.ok(csp && csp.includes(`connect-src ${st.previewOrigin}`), `Expected hardened preview CSP on HTML, got: ${csp}`);
        assert.ok(csp.includes("form-action 'none'") && csp.includes("object-src 'none'"), `Expected form-action/object-src lockdown on HTML CSP: ${csp}`);
        assert.match(csp, /frame-ancestors 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
      } else {
        assert.equal(csp, null);
      }
    }
    const evilRes = await fetch(htmlUrl, { headers: { Origin: 'https://evil.example' } });
    assert.equal(evilRes.status, 403, 'Untrusted cross-origin must be 403');

    const pdfRes = await fetch(
      `${hub.url}/api/space/file?path=out/qa-demo/report.pdf&viewerToken=${encodeURIComponent(viewerToken)}`,
    );
    assert.equal(pdfRes.status, 200);
    assert.doesNotMatch(pdfRes.headers.get('content-security-policy') || '', /frame-ancestors/);

    const searchRes = await fetch(`${hub.url}/mcp?user=qa-verifier`, {
      method: 'POST',
      headers: { ...mcpHeaders, 'Mcp-Session-Id': mcpSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'hi0_search',
          arguments: {
            query: 'chart webpage',
            declare: { action: 'new_session', sessionTitle: 'Release QA Session' },
          },
        },
      }),
    });
    const searchBody = await searchRes.json();
    const searchText = searchBody.result?.content?.[0]?.text || '{}';
    const searchParsed = JSON.parse(searchText);
    assert.equal(searchParsed.ok, true);
    assert.equal(searchParsed.data?.recentSessions?.length, 1, 'Expected strictly 1 session, zero orphan sessions');
    assert.equal(searchParsed.data?.recentSessions?.[0]?.title, 'Release QA Session');

    const epochBefore = hub.arbiter.getSnapshot().epoch;
    const pauseRes = await fetch(`${hub.url}/api/control/pause`, { method: 'POST', headers: authHeaders });
    assert.equal(pauseRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().state, 'PAUSED');
    assert.equal(hub.arbiter.getSnapshot().epoch, epochBefore + 1);
    assert.equal(hub.arbiter.canForwardClientDisplayCall('local-console'), true);
    assert.ok(hub.arbiter.guardMcpTool('hi0_execute'), 'Agent tools must be blocked while PAUSED');

    const resumeRes = await fetch(`${hub.url}/api/control/resume`, { method: 'POST', headers: authHeaders });
    assert.equal(resumeRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().state, 'AGENT_CONTROL');
    assert.equal(hub.arbiter.getSnapshot().epoch, epochBefore + 2);

    // Human takeover -> external_ready handoff resume sets idleYielded=true and allows next agent GUI tool
    hub.arbiter.requestHumanTakeover({ windowId: 'chromium', kind: 'review', reason: 'QA takeover' });
    assert.equal(hub.arbiter.getSnapshot().state, 'AWAITING_HUMAN');
    const handoffRes = await fetch(`${hub.url}/api/agent/handoff/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ mode: 'external_ready' }),
    });
    assert.equal(handoffRes.status, 200);
    assert.equal(hub.arbiter.getSnapshot().idleYielded, true);
    assert.equal(hub.arbiter.guardMcpTool('hi0_screenshot'), null);

    return 'previewOrigin + Origin:null + PDF embed + zero orphan session + PAUSED/resume + handoff resume verified';
  } finally {
    await hub.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
if (failed.length === 0) {
  console.log('\nLayer 3 — 2-Minute Human Visual Final Checklist (before shipping release):');
  console.log('  [ ] Fresh DMG install opens window automatically (not hidden in tray) with WebGL onboarding wave');
  console.log('  [ ] Cloud (light) & Abyss (dark) wallpaper consistent between standalone window & MCP sidebar');
  console.log('  [ ] Chromium New Tab displays centered search box only & localized "新标签页 / New Tab" tab title');
  console.log('  [ ] HTML/PNG/MD/PDF Quick Look renders crisply inside MCP sidebar (zero white blank frame)');
  console.log('  [ ] Dynamic Island stays in unified Working + Stop across tool gaps (no separate Take Over pill)');
  console.log('  [ ] Activity window has zero orphan running sessions and zero green/red pass-fail icons');
  console.log('  [ ] Quitting Hi0 shows clean dark "Hi0 Computer 未启动" offline screen in MCP sidebar\n');
} else {
  process.exitCode = 1;
}
}

const isDirectRun =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  await main();
}
