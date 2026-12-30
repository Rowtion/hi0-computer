#!/usr/bin/env node
/**
 * Cross-manifest version parity check for Hi0 Computer releases.
 *
 * Compares the target release version against:
 *   - package.json
 *   - apps/space-console/package.json
 *   - packages/hi0-managed-agent/package.json
 *   - packages/mcp-server/package.json
 *   - packages/protocol/package.json
 *   - packages/share-worker/package.json
 *   - packages/wland-hub/package.json
 *   - plugins/claude-desktop/manifest.json
 *   - plugins/antigravity/plugin.json
 *   - plugins/codex/.codex-plugin/plugin.json
 *   - apps/win-shell/Cargo.toml ([package] version)
 *   - apps/win-shell/resources/Hi0.exe.manifest (assemblyIdentity version in X.Y.Z.0 format)
 *   - apps/win-installer/hi0-setup.iss (#define MyAppVersion and #define MyAppFileVersion)
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(__dirname, '..');

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function toWindowsFileVersion(semver) {
  const trimmed = String(semver || '').trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid SemVer version '${trimmed}': expected X.Y.Z (with optional prerelease/build)`);
  }
  return `${match[1]}.${match[2]}.${match[3]}.0`;
}

function readJsonVersion(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  const ver = String(parsed?.version || '').trim();
  if (!ver) {
    throw new Error(`Missing "version" field in ${filePath}`);
  }
  return ver;
}

function readCargoPackageVersion(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  let inPackageSection = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      inPackageSection = sectionMatch[1].trim() === 'package';
      continue;
    }
    if (inPackageSection) {
      const verMatch = /^version\s*=\s*"([^"]+)"$/.exec(line);
      if (verMatch) {
        return verMatch[1].trim();
      }
    }
  }
  throw new Error(`Missing [package] version in ${filePath}`);
}

function readWinManifestVersion(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const match = /<assemblyIdentity\b[^>]*\bversion=["']([^"']+)["']/s.exec(raw);
  if (!match) {
    throw new Error(`Missing <assemblyIdentity version="..."> in ${filePath}`);
  }
  return match[1].trim();
}

function readInnoDefine(filePath, name) {
  const raw = readFileSync(filePath, 'utf8');
  const defineRe = new RegExp(`^\\s*#define\\s+${name}\\s+"([^"]*)"(?:\\s*;.*)?\\s*$`);
  for (const rawLine of raw.split(/\r?\n/)) {
    const match = defineRe.exec(rawLine);
    if (match) {
      const value = match[1].trim();
      if (!value) {
        throw new Error(`Empty #define ${name} in ${filePath}`);
      }
      return value;
    }
  }
  throw new Error(`Missing #define ${name} in ${filePath}`);
}

function checkVersionParity({ rootDir = DEFAULT_ROOT, expectedVersion = '' } = {}) {
  const rootPkgPath = join(rootDir, 'package.json');
  const spaceConsolePkgPath = join(rootDir, 'apps', 'space-console', 'package.json');
  const managedAgentPkgPath = join(rootDir, 'packages', 'hi0-managed-agent', 'package.json');
  const mcpServerPkgPath = join(rootDir, 'packages', 'mcp-server', 'package.json');
  const protocolPkgPath = join(rootDir, 'packages', 'protocol', 'package.json');
  const shareWorkerPkgPath = join(rootDir, 'packages', 'share-worker', 'package.json');
  const hubPkgPath = join(rootDir, 'packages', 'wland-hub', 'package.json');
  const claudePluginManifestPath = join(rootDir, 'plugins', 'claude-desktop', 'manifest.json');
  const antigravityPluginPath = join(rootDir, 'plugins', 'antigravity', 'plugin.json');
  const codexPluginPath = join(rootDir, 'plugins', 'codex', '.codex-plugin', 'plugin.json');
  const cargoTomlPath = join(rootDir, 'apps', 'win-shell', 'Cargo.toml');
  const winManifestPath = join(rootDir, 'apps', 'win-shell', 'resources', 'Hi0.exe.manifest');
  const innoSetupPath = join(rootDir, 'apps', 'win-installer', 'hi0-setup.iss');

  const rootVersion = readJsonVersion(rootPkgPath);
  const targetVersion = String(expectedVersion || rootVersion).trim();
  const expectedWinVersion = toWindowsFileVersion(targetVersion);

  const checks = [
    {
      relPath: 'package.json',
      absPath: rootPkgPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'apps/space-console/package.json',
      absPath: spaceConsolePkgPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'packages/hi0-managed-agent/package.json',
      absPath: managedAgentPkgPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'packages/mcp-server/package.json',
      absPath: mcpServerPkgPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'packages/protocol/package.json',
      absPath: protocolPkgPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'packages/share-worker/package.json',
      absPath: shareWorkerPkgPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'packages/wland-hub/package.json',
      absPath: hubPkgPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'plugins/claude-desktop/manifest.json',
      absPath: claudePluginManifestPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'plugins/antigravity/plugin.json',
      absPath: antigravityPluginPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'plugins/codex/.codex-plugin/plugin.json',
      absPath: codexPluginPath,
      expected: targetVersion,
      read: readJsonVersion,
    },
    {
      relPath: 'apps/win-shell/Cargo.toml',
      absPath: cargoTomlPath,
      expected: targetVersion,
      read: readCargoPackageVersion,
    },
    {
      relPath: 'apps/win-shell/resources/Hi0.exe.manifest',
      absPath: winManifestPath,
      expected: expectedWinVersion,
      read: readWinManifestVersion,
    },
    {
      relPath: 'apps/win-installer/hi0-setup.iss (MyAppVersion)',
      absPath: innoSetupPath,
      expected: targetVersion,
      read: (filePath) => readInnoDefine(filePath, 'MyAppVersion'),
    },
    {
      relPath: 'apps/win-installer/hi0-setup.iss (MyAppFileVersion)',
      absPath: innoSetupPath,
      expected: expectedWinVersion,
      read: (filePath) => readInnoDefine(filePath, 'MyAppFileVersion'),
    },
  ];

  const mismatches = [];
  for (const item of checks) {
    if (!existsSync(item.absPath)) {
      mismatches.push({
        file: item.relPath,
        expected: item.expected,
        actual: '<missing file>',
      });
      continue;
    }
    let actual;
    try {
      actual = item.read(item.absPath);
    } catch (err) {
      mismatches.push({
        file: item.relPath,
        expected: item.expected,
        actual: `<parse error: ${err instanceof Error ? err.message : String(err)}>`,
      });
      continue;
    }
    if (actual !== item.expected) {
      mismatches.push({
        file: item.relPath,
        expected: item.expected,
        actual,
      });
    }
  }

  return {
    version: targetVersion,
    winFileVersion: expectedWinVersion,
    mismatches,
  };
}

export function assertVersionParity(options = {}) {
  const result = checkVersionParity(options);
  if (result.mismatches.length > 0) {
    const details = result.mismatches
      .map((m) => `  - ${m.file}: found '${m.actual}', expected '${m.expected}'`)
      .join('\n');
    throw new Error(
      `Cross-manifest version mismatch for target v${result.version} (Windows manifest ${result.winFileVersion}):\n${details}`,
    );
  }
  return result;
}

function parseCliArgs(argv) {
  let expectedVersion = '';
  let rootDir = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--expected' && i + 1 < argv.length) {
      expectedVersion = argv[++i];
    } else if (arg.startsWith('--expected=')) {
      expectedVersion = arg.slice('--expected='.length);
    } else if (arg === '--root' && i + 1 < argv.length) {
      rootDir = resolve(argv[++i]);
    } else if (arg.startsWith('--root=')) {
      rootDir = resolve(arg.slice('--root='.length));
    }
  }
  return { expectedVersion, rootDir };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const res = assertVersionParity(opts);
    console.log(
      `Version parity OK: v${res.version} (package.json, 6 workspace packages, 3 plugin manifests, apps/win-shell/Cargo.toml, Hi0.exe.manifest=${res.winFileVersion}, hi0-setup.iss=${res.version}/${res.winFileVersion})`,
    );
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
