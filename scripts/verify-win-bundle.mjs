/**
 * Windows staged bundle, checksum, plugin manifest, and embedded Node boot
 * verification helpers used by scripts/verify-release.mjs.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function normalizePathForCompare(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function findBrokenOrExternalLinks(rootDir) {
  const canonicalRoot = normalizePathForCompare(realpathSync(rootDir));
  const rootPrefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
  const issues = [];

  function walk(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        let resolvedTarget = '';
        try {
          resolvedTarget = normalizePathForCompare(realpathSync(full));
        } catch {
          issues.push({ path: full, reason: 'dangling symlink/junction' });
          continue;
        }
        if (resolvedTarget !== canonicalRoot && !resolvedTarget.startsWith(rootPrefix)) {
          issues.push({ path: full, reason: `external symlink/junction -> ${resolvedTarget}` });
        }
        continue;
      }
      if (lst.isDirectory()) {
        walk(full);
      }
    }
  }

  walk(rootDir);
  return issues;
}

const PLACEHOLDER_TOKEN_RE = /\$\{[^}]+\}/;

const STRIPPED_DEV_FILE_SUFFIXES = [
  '.d.ts',
  '.d.mts',
  '.d.cts',
  '.js.map',
  '.mjs.map',
  '.cjs.map',
  '.d.ts.map',
  '.tsbuildinfo',
];

function isStrippedDevFile(fileName) {
  const lower = fileName.toLowerCase();
  return STRIPPED_DEV_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function findStrippedDevFiles(packagesDir) {
  if (!existsSync(packagesDir)) {
    return [];
  }
  const found = [];

  function walk(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && isStrippedDevFile(ent.name)) {
        found.push(relative(packagesDir, full).replace(/\\/g, '/'));
      }
    }
  }

  walk(packagesDir);
  return found;
}

function verifyWindowsPluginManifests(runtimeDir) {
  const pluginsDir = join(runtimeDir, 'plugins');
  if (!existsSync(pluginsDir)) {
    return 0;
  }

  const antigravityMcp = join(pluginsDir, 'antigravity', 'mcp.json');
  const antigravityWinTemplate = join(pluginsDir, 'antigravity', 'mcp.win32.json');
  assert.ok(existsSync(antigravityMcp), `Missing Windows plugin manifest: ${antigravityMcp}`);
  assert.ok(
    !existsSync(antigravityWinTemplate),
    `Unactivated Windows plugin template left in bundle: ${antigravityWinTemplate}`,
  );

  const codexMcp = join(pluginsDir, 'codex', '.mcp.json');
  const codexWinTemplate = join(pluginsDir, 'codex', '.mcp.win32.json');
  assert.ok(existsSync(codexMcp), `Missing Windows plugin manifest: ${codexMcp}`);
  assert.ok(
    !existsSync(codexWinTemplate),
    `Unactivated Windows plugin template left in bundle: ${codexWinTemplate}`,
  );

  const claudeManifest = join(pluginsDir, 'claude-desktop', 'manifest.json');
  if (existsSync(claudeManifest)) {
    const parsed = JSON.parse(readFileSync(claudeManifest, 'utf8'));
    const winOverride = parsed?.server?.mcp_config?.platform_overrides?.win32;
    assert.ok(
      winOverride && typeof winOverride.command === 'string' && Array.isArray(winOverride.args),
      `Missing win32 platform_overrides in ${claudeManifest}`,
    );
    const winOverrideText = JSON.stringify(winOverride);
    assert.ok(
      !winOverrideText.includes('/Applications/Hi0.app'),
      `macOS bundle path found in win32 override of ${claudeManifest}`,
    );
    const winPlaceholder = PLACEHOLDER_TOKEN_RE.exec(winOverrideText);
    assert.ok(
      !winPlaceholder,
      `Unexpanded placeholder (${winPlaceholder?.[0]}) found in win32 override of ${claudeManifest}`,
    );
  }

  let checkedJsonCount = 0;
  function walkPlugins(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walkPlugins(full);
      } else if (ent.isFile() && ent.name.endsWith('.json')) {
        checkedJsonCount += 1;
        const rel = relative(pluginsDir, full).replace(/\\/g, '/');
        const content = readFileSync(full, 'utf8');
        try {
          JSON.parse(content);
        } catch (err) {
          assert.fail(
            `Invalid JSON in Windows plugin manifest ${rel}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const placeholderMatch = PLACEHOLDER_TOKEN_RE.exec(content);
        assert.ok(
          !placeholderMatch,
          `Unexpanded placeholder (${placeholderMatch?.[0]}) found in Windows plugin manifest: ${rel}`,
        );
        if (rel === 'claude-desktop/manifest.json') {
          continue;
        }
        assert.ok(
          !content.includes('/Applications/Hi0.app'),
          `macOS bundle path (/Applications/Hi0.app) found in Windows plugin manifest: ${rel}`,
        );
      }
    }
  }
  walkPlugins(pluginsDir);
  return checkedJsonCount;
}

function parseSha256Sums(filePath) {
  assert.ok(existsSync(filePath), `Missing SHA256SUMS.txt at ${filePath}`);
  const content = readFileSync(filePath, 'utf8');
  const entries = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    assert.ok(match, `Malformed line in ${filePath}: ${line}`);
    const digest = match[1].toLowerCase();
    const fileName = match[2].trim();
    assert.ok(!entries.has(fileName), `Duplicate SHA256SUMS.txt entry for ${fileName}`);
    entries.set(fileName, digest);
  }
  return entries;
}

export function verifyWindowsBundle({ rootDir, version, arch }) {
  const distDir = join(rootDir, 'dist');
  const stageDir = join(distDir, `Hi0-win-${arch}`);
  const runtimeDir = join(stageDir, 'runtime');
  const setupExe = join(distDir, `Hi0-${version}-win-${arch}-setup.exe`);
  const portableZip = join(distDir, `Hi0-${version}-win-${arch}-portable.zip`);
  const checksumsPath = join(distDir, 'SHA256SUMS.txt');

  assert.ok(existsSync(stageDir), `Missing staged Windows bundle directory: ${stageDir}`);
  assert.ok(existsSync(join(stageDir, 'Hi0.exe')), `Missing staged Hi0.exe in ${stageDir}`);
  assert.ok(existsSync(join(stageDir, 'hi0-updater.exe')), `Missing staged hi0-updater.exe in ${stageDir}`);
  assert.ok(existsSync(runtimeDir), `Missing staged runtime directory: ${runtimeDir}`);
  assert.ok(existsSync(setupExe), `Missing Windows installer: ${setupExe}`);
  assert.ok(existsSync(portableZip), `Missing Windows portable ZIP: ${portableZip}`);
  assert.ok(existsSync(checksumsPath), `Missing checksum file: ${checksumsPath}`);

  const assetPairs = [
    {
      label: 'space-console/dist/index.html',
      staged: join(runtimeDir, 'apps', 'space-console', 'dist', 'index.html'),
      workspace: join(rootDir, 'apps', 'space-console', 'dist', 'index.html'),
    },
    {
      label: 'wland-hub/dist/firewall.py',
      staged: join(runtimeDir, 'packages', 'wland-hub', 'dist', 'firewall.py'),
      workspace: join(rootDir, 'packages', 'wland-hub', 'dist', 'firewall.py'),
    },
    {
      label: '@hi0/managed-agent/dist/index.js',
      staged: join(
        runtimeDir,
        'packages',
        'wland-hub',
        'node_modules',
        '@hi0',
        'managed-agent',
        'dist',
        'index.js',
      ),
      workspace: join(rootDir, 'packages', 'hi0-managed-agent', 'dist', 'index.js'),
    },
  ];

  for (const pair of assetPairs) {
    assert.ok(existsSync(pair.staged), `Missing staged asset ${pair.label} at ${pair.staged}`);
    assert.ok(existsSync(pair.workspace), `Missing workspace asset ${pair.label} at ${pair.workspace}`);
    assert.equal(
      sha256File(pair.staged),
      sha256File(pair.workspace),
      `dist/Hi0-win-${arch} contains stale ${pair.label} — rerun scripts/build-win.ps1`,
    );
  }

  const badLinks = findBrokenOrExternalLinks(runtimeDir);
  assert.equal(
    badLinks.length,
    0,
    `Dangling or external symlinks/junctions in Hi0-win-${arch} runtime: ${badLinks
      .slice(0, 3)
      .map((l) => `${l.path} (${l.reason})`)
      .join(', ')}`,
  );

  const strippedDevFiles = findStrippedDevFiles(join(runtimeDir, 'packages'));
  assert.equal(
    strippedDevFiles.length,
    0,
    `Unstripped TypeScript dev files in Hi0-win-${arch} runtime/packages (${strippedDevFiles.length}): ${strippedDevFiles
      .slice(0, 5)
      .join(', ')}`,
  );

  const pluginCount = verifyWindowsPluginManifests(runtimeDir);

  const checksums = parseSha256Sums(checksumsPath);
  for (const artifactPath of [setupExe, portableZip]) {
    const fileName = basename(artifactPath);
    const expectedHash = checksums.get(fileName);
    assert.ok(expectedHash, `dist/SHA256SUMS.txt missing entry for ${fileName}`);
    const actualHash = sha256File(artifactPath);
    assert.equal(
      actualHash,
      expectedHash,
      `SHA-256 mismatch for ${fileName}: SHA256SUMS.txt has ${expectedHash}, actual is ${actualHash}`,
    );
  }

  const setupMb = (lstatSync(setupExe).size / (1024 * 1024)).toFixed(1);
  const zipMb = (lstatSync(portableZip).size / (1024 * 1024)).toFixed(1);
  return `setup=${setupMb} MB, portable=${zipMb} MB, 0 stale assets, 0 bad links, 0 dev files, ${pluginCount} plugin JSONs & SHA256SUMS verified`;
}

async function waitForChildExit(child, timeoutMs = 3000) {
  if (child.exitCode !== null) return;
  await new Promise((resolveExit) => {
    const timer = setTimeout(resolveExit, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

export async function verifyWindowsEmbeddedCliBoot({
  stageDir,
  version,
  nodeBinary = join(stageDir, 'runtime', 'node.exe'),
}) {
  const rtDir = join(stageDir, 'runtime');
  const bundledCli = join(rtDir, 'packages', 'wland-hub', 'dist', 'cli.js');
  const bundledConsoleDist = join(rtDir, 'apps', 'space-console', 'dist');
  assert.ok(existsSync(nodeBinary), `Missing bundled node at ${nodeBinary}`);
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

  const tmpRoot = mkdtempSync(join(tmpdir(), 'hi0-release-win-cli-boot-'));
  const dataDir = join(tmpRoot, 'data');
  const wsDir = join(tmpRoot, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const sessionToken = 'release-verify-win-session-token-0123456789ab';

  const childEnv = {
    ...process.env,
    HOME: tmpRoot,
    USERPROFILE: tmpRoot,
    HI0_HUB_PORT: String(port),
    HI0_DATA_DIR: dataDir,
    HI0_WORKSPACE_DIR: wsDir,
    HI0_CONSOLE_DIST: bundledConsoleDist,
    HI0_HUB_SESSION_TOKEN: sessionToken,
    HI0_DISABLE_UPDATE_CHECK: '1',
    HI0_NO_VM: '1',
  };
  delete childEnv.HI0_APP_VERSION;

  const child = spawn(nodeBinary, [bundledCli], {
    env: childEnv,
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
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `Bundled Windows cli.js exited early (code=${child.exitCode})\nstdout=${stdout}\nstderr=${stderr}`,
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
    assert.ok(
      ready,
      `Bundled Windows cli.js timed out waiting for /api/health\nstdout=${stdout}\nstderr=${stderr}`,
    );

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
      if (ep === '/api/status') {
        const statusBody = await res.json();
        assert.equal(
          statusBody?.appVersion,
          version,
          `GET /api/status reported appVersion='${statusBody?.appVersion}', expected '${version}'`,
        );
      }
    }

    const sessRes = await fetch(`http://127.0.0.1:${port}/api/managed/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ title: 'Release Windows CLI Smoke' }),
    });
    assert.ok(
      sessRes.status === 200 || sessRes.status === 201,
      `POST /api/managed/sessions failed with HTTP ${sessRes.status}`,
    );
    const sessBody = await sessRes.json();
    assert.ok(sessBody?.ok && sessBody?.session?.id, 'Expected created session ID');

    return `port=${port}, appVersion=${version}, 9 endpoints + SQLite session create verified`;
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await waitForChildExit(child, 2000);
    }
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await waitForChildExit(child, 2000);
    }
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
