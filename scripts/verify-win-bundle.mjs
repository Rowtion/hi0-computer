/**
 * Windows staged bundle, checksum, plugin manifest, and embedded Node boot
 * verification helpers used by scripts/verify-release.mjs.
 */

import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import {
  sha256File,
  verifyEmbeddedCliBoot,
  verifyRuntimeAssetFreshness,
} from './release-verify-lib.mjs';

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

  verifyRuntimeAssetFreshness({
    runtimeDir,
    rootDir,
    bundleLabel: `dist/Hi0-win-${arch}`,
    rebuildHint: 'scripts/build-win.ps1',
  });

  const badLinks = findBrokenOrExternalLinks(runtimeDir);
  assert.equal(
    badLinks.length,
    0,
    `Dangling or external symlinks/junctions in Hi0-win-${arch} runtime: ${badLinks
      .slice(0, 3)
      .map((l) => `${l.path} (${l.reason})`)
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
  return `setup=${setupMb} MB, portable=${zipMb} MB, 0 stale assets, 0 bad links, ${pluginCount} plugin JSONs & SHA256SUMS verified`;
}

export async function verifyWindowsEmbeddedCliBoot({
  stageDir,
  version,
  nodeBinary = join(stageDir, 'runtime', 'node.exe'),
}) {
  return verifyEmbeddedCliBoot({
    runtimeDir: join(stageDir, 'runtime'),
    nodeBinary,
    version,
    label: 'Bundled Windows cli.js',
    tempDirPrefix: 'hi0-release-win-cli-boot-',
    sessionToken: 'release-verify-win-session-token-0123456789ab',
    sessionTitle: 'Release Windows CLI Smoke',
    startupTimeoutMs: 15_000,
    envOverrides: ({ tmpRoot }) => ({
      USERPROFILE: tmpRoot,
    }),
  });
}
