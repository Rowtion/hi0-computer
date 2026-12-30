import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertVersionParity } from './check-version-parity.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, 'check-version-parity.mjs');

const WORKSPACE_PACKAGES = [
  'apps/space-console/package.json',
  'packages/hi0-managed-agent/package.json',
  'packages/mcp-server/package.json',
  'packages/protocol/package.json',
  'packages/share-worker/package.json',
  'packages/wland-hub/package.json',
];

const PLUGIN_MANIFESTS = [
  'plugins/claude-desktop/manifest.json',
  'plugins/antigravity/plugin.json',
  'plugins/codex/.codex-plugin/plugin.json',
];

function writeFile(rootDir, relPath, content) {
  const absPath = join(rootDir, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, 'utf8');
}

function createFixture({
  version = '0.4.0',
  winVersion = '0.4.0.0',
  lineEnding = '\n',
  overrides = {},
  innoContent,
  includeDesignSystem = true,
} = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-version-parity-test-'));

  const rootVersion = overrides['package.json'] ?? version;
  writeFile(rootDir, 'package.json', JSON.stringify({ name: 'hi0-computer', version: rootVersion }, null, 2));

  for (const relPath of WORKSPACE_PACKAGES) {
    const pkgVersion = overrides[relPath] ?? version;
    writeFile(rootDir, relPath, JSON.stringify({ name: relPath, version: pkgVersion }, null, 2));
  }

  for (const relPath of PLUGIN_MANIFESTS) {
    const pluginVersion = overrides[relPath] ?? version;
    writeFile(rootDir, relPath, JSON.stringify({ name: 'hi0-computer', version: pluginVersion }, null, 2));
  }

  if (includeDesignSystem) {
    writeFile(
      rootDir,
      'packages/design-system/package.json',
      JSON.stringify({ name: '@hi0/design-system', version: '2.0.0' }, null, 2),
    );
  }

  const cargoVersion = overrides['apps/win-shell/Cargo.toml'] ?? version;
  writeFile(
    rootDir,
    'apps/win-shell/Cargo.toml',
    ['[package]', 'name = "hi0-win-shell"', `version = "${cargoVersion}"`, ''].join(lineEnding),
  );

  const manifestVersion = overrides['apps/win-shell/resources/Hi0.exe.manifest'] ?? winVersion;
  writeFile(
    rootDir,
    'apps/win-shell/resources/Hi0.exe.manifest',
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">',
      `  <assemblyIdentity version="${manifestVersion}" processorArchitecture="*" name="Hi0.Computer" type="win32" />`,
      '</assembly>',
      '',
    ].join(lineEnding),
  );

  const innoLines =
    innoContent ??
    [
      ';   iscc /DMyAppVersion=0.3.0 /DMyAppFileVersion=0.3.0.0 apps\\win-installer\\hi0-setup.iss',
      '#ifndef MyAppVersion',
      `  #define MyAppVersion "${overrides.MyAppVersion ?? version}"`,
      '#endif',
      '#ifndef MyAppFileVersion',
      `  #define MyAppFileVersion "${overrides.MyAppFileVersion ?? winVersion}"`,
      '#endif',
      '',
    ].join(lineEnding);

  if (innoLines !== null) {
    writeFile(rootDir, 'apps/win-installer/hi0-setup.iss', innoLines);
  }

  return rootDir;
}

test('passes when all release manifests and Inno Setup defaults match (and ignores @hi0/design-system)', () => {
  const rootDir = createFixture({ version: '0.4.0', winVersion: '0.4.0.0' });
  try {
    const result = assertVersionParity({ rootDir });
    assert.deepEqual(result, {
      version: '0.4.0',
      winFileVersion: '0.4.0.0',
      mismatches: [],
    });
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('supports CRLF line endings and flexible leading whitespace in hi0-setup.iss', () => {
  const rootDir = createFixture({
    version: '0.4.0',
    winVersion: '0.4.0.0',
    lineEnding: '\r\n',
    innoContent: [
      '; #define MyAppVersion "0.1.0"',
      '#ifndef MyAppVersion',
      '\t  #define MyAppVersion "0.4.0" ; default release version',
      '#endif',
      '#ifndef MyAppFileVersion',
      '    #define MyAppFileVersion "0.4.0.0"',
      '#endif',
      '',
    ].join('\r\n'),
  });
  try {
    const result = assertVersionParity({ rootDir });
    assert.equal(result.version, '0.4.0');
    assert.equal(result.winFileVersion, '0.4.0.0');
    assert.equal(result.mismatches.length, 0);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

for (const driftedPkg of [
  'apps/space-console/package.json',
  'packages/hi0-managed-agent/package.json',
  'packages/mcp-server/package.json',
  'packages/protocol/package.json',
  'packages/share-worker/package.json',
]) {
  test(`fails on workspace package version drift in ${driftedPkg}`, () => {
    const rootDir = createFixture({
      version: '0.4.0',
      winVersion: '0.4.0.0',
      overrides: { [driftedPkg]: '0.3.9' },
    });
    try {
      assert.throws(
        () => assertVersionParity({ rootDir }),
        (err) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, new RegExp(`${driftedPkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: found '0\\.3\\.9', expected '0\\.4\\.0'`));
          return true;
        },
      );
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
}

for (const driftedPlugin of PLUGIN_MANIFESTS) {
  test(`fails on plugin manifest version drift in ${driftedPlugin}`, () => {
    const rootDir = createFixture({
      version: '0.4.0',
      winVersion: '0.4.0.0',
      overrides: { [driftedPlugin]: '0.3.9' },
    });
    try {
      assert.throws(
        () => assertVersionParity({ rootDir }),
        (err) => {
          assert.ok(err instanceof Error);
          assert.match(
            err.message,
            new RegExp(`${driftedPlugin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: found '0\\.3\\.9', expected '0\\.4\\.0'`),
          );
          return true;
        },
      );
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
}

test('fails on Inno Setup MyAppVersion drift', () => {
  const rootDir = createFixture({
    version: '0.4.0',
    winVersion: '0.4.0.0',
    overrides: { MyAppVersion: '0.3.0' },
  });
  try {
    assert.throws(
      () => assertVersionParity({ rootDir }),
      /apps\/win-installer\/hi0-setup\.iss \(MyAppVersion\): found '0\.3\.0', expected '0\.4\.0'/,
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('fails on Inno Setup MyAppFileVersion drift', () => {
  const rootDir = createFixture({
    version: '0.4.0',
    winVersion: '0.4.0.0',
    overrides: { MyAppFileVersion: '0.3.0.0' },
  });
  try {
    assert.throws(
      () => assertVersionParity({ rootDir }),
      /apps\/win-installer\/hi0-setup\.iss \(MyAppFileVersion\): found '0\.3\.0\.0', expected '0\.4\.0\.0'/,
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('fails with descriptive parse error when Inno Setup #define is missing or empty', () => {
  const rootDir = createFixture({
    version: '0.4.0',
    winVersion: '0.4.0.0',
    innoContent: [
      '#ifndef MyAppVersion',
      '  #define MyAppVersion ""',
      '#endif',
      '',
    ].join('\n'),
  });
  try {
    assert.throws(
      () => assertVersionParity({ rootDir }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /apps\/win-installer\/hi0-setup\.iss \(MyAppVersion\): found '<parse error: Empty #define MyAppVersion/);
        assert.match(err.message, /apps\/win-installer\/hi0-setup\.iss \(MyAppFileVersion\): found '<parse error: Missing #define MyAppFileVersion/);
        return true;
      },
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('converts prerelease SemVer to X.Y.Z.0 for Windows manifest and Inno Setup MyAppFileVersion', () => {
  const rootDir = createFixture({
    version: '0.5.0-beta.1',
    winVersion: '0.5.0.0',
  });
  try {
    const result = assertVersionParity({ rootDir, expectedVersion: '0.5.0-beta.1' });
    assert.deepEqual(result, {
      version: '0.5.0-beta.1',
      winFileVersion: '0.5.0.0',
      mismatches: [],
    });
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('CLI supports --root and --expected flags and exits non-zero on mismatch', () => {
  const rootDir = createFixture({ version: '0.4.0', winVersion: '0.4.0.0' });
  try {
    const okRun = spawnSync(process.execPath, [CLI_PATH, '--root', rootDir, '--expected', '0.4.0'], {
      encoding: 'utf8',
    });
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.match(okRun.stdout, /Version parity OK: v0\.4\.0/);
    assert.match(okRun.stdout, /hi0-setup\.iss=0\.4\.0\/0\.4\.0\.0/);

    const badRun = spawnSync(process.execPath, [CLI_PATH, '--root', rootDir, '--expected', '0.4.1'], {
      encoding: 'utf8',
    });
    assert.equal(badRun.status, 1);
    assert.match(badRun.stderr, /Cross-manifest version mismatch for target v0\.4\.1/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
