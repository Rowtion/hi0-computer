import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { verifyWindowsBundle } from './verify-win-bundle.mjs';

function writeFile(rootDir, relPath, content) {
  const absPath = join(rootDir, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, 'utf8');
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function createStagedBundleFixture(pluginOverrides = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-win-bundle-test-'));
  const version = '0.4.0';
  const arch = 'x64';
  const stagePrefix = `dist/Hi0-win-${arch}`;
  const runtimePrefix = `${stagePrefix}/runtime`;

  writeFile(rootDir, `${stagePrefix}/Hi0.exe`, 'stub-exe');
  writeFile(rootDir, `${stagePrefix}/hi0-updater.exe`, 'stub-updater');

  const assetContents = [
    ['apps/space-console/dist/index.html', `${runtimePrefix}/apps/space-console/dist/index.html`, '<html></html>'],
    ['packages/wland-hub/dist/firewall.py', `${runtimePrefix}/packages/wland-hub/dist/firewall.py`, '#!/usr/bin/env python3\n'],
    [
      'packages/hi0-managed-agent/dist/index.js',
      `${runtimePrefix}/packages/wland-hub/node_modules/@hi0/managed-agent/dist/index.js`,
      'export {};\n',
    ],
  ];
  for (const [wsPath, stagedPath, content] of assetContents) {
    writeFile(rootDir, wsPath, content);
    writeFile(rootDir, stagedPath, content);
  }

  const setupName = `Hi0-${version}-win-${arch}-setup.exe`;
  const zipName = `Hi0-${version}-win-${arch}-portable.zip`;
  const setupBytes = 'stub-setup';
  const zipBytes = 'stub-zip';
  writeFile(rootDir, `dist/${setupName}`, setupBytes);
  writeFile(rootDir, `dist/${zipName}`, zipBytes);
  writeFile(rootDir, 'dist/SHA256SUMS.txt', `${sha256(setupBytes)}  ${setupName}\n${sha256(zipBytes)}  ${zipName}\n`);

  const defaultPlugins = {
    'plugins/antigravity/mcp.json': JSON.stringify(
      {
        mcpServers: {
          hi0: {
            command: 'C:\\Program Files\\Hi0\\runtime\\node.exe',
            args: ['C:\\Program Files\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js'],
          },
        },
      },
      null,
      2,
    ),
    'plugins/antigravity/plugin.json': JSON.stringify({ name: 'hi0-computer', version }, null, 2),
    'plugins/codex/.mcp.json': JSON.stringify(
      {
        mcpServers: {
          hi0: {
            command: 'C:\\Program Files\\Hi0\\runtime\\node.exe',
            args: ['C:\\Program Files\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js'],
          },
        },
      },
      null,
      2,
    ),
    'plugins/codex/.codex-plugin/plugin.json': JSON.stringify({ name: 'hi0-computer', version }, null, 2),
    'plugins/claude-desktop/manifest.json': JSON.stringify(
      {
        manifest_version: '0.3',
        name: 'hi0-computer',
        version,
        server: {
          type: 'node',
          mcp_config: {
            command: '/Applications/Hi0.app/Contents/Resources/runtime/node',
            args: ['/Applications/Hi0.app/Contents/Resources/runtime/packages/mcp-server/dist/stdio.js'],
            platform_overrides: {
              win32: {
                command: 'C:\\Program Files\\Hi0\\runtime\\node.exe',
                args: ['C:\\Program Files\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js'],
              },
            },
          },
        },
      },
      null,
      2,
    ),
  };

  for (const [relPath, content] of Object.entries({ ...defaultPlugins, ...pluginOverrides })) {
    if (content !== null) {
      writeFile(rootDir, `${runtimePrefix}/${relPath}`, content);
    }
  }

  return { rootDir, version, arch };
}

test('verifyWindowsBundle passes when all staged plugin manifests have concrete Windows paths', () => {
  const fixture = createStagedBundleFixture();
  try {
    const summary = verifyWindowsBundle(fixture);
    assert.match(summary, /5 plugin JSONs & SHA256SUMS verified/);
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

for (const [label, relPath, content] of [
  [
    'antigravity/mcp.json',
    'plugins/antigravity/mcp.json',
    JSON.stringify({
      mcpServers: {
        hi0: {
          command: '${ProgramFiles}\\Hi0\\runtime\\node.exe',
          args: ['${ProgramFiles}\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js'],
        },
      },
    }),
  ],
  [
    'codex/.mcp.json',
    'plugins/codex/.mcp.json',
    JSON.stringify({
      mcpServers: {
        hi0: {
          command: '${ProgramFiles}\\Hi0\\runtime\\node.exe',
          args: ['${ProgramFiles}\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js'],
        },
      },
    }),
  ],
  [
    'claude-desktop/manifest.json',
    'plugins/claude-desktop/manifest.json',
    JSON.stringify({
      server: {
        mcp_config: {
          command: '/Applications/Hi0.app/Contents/Resources/runtime/node',
          args: ['/Applications/Hi0.app/Contents/Resources/runtime/packages/mcp-server/dist/stdio.js'],
          platform_overrides: {
            win32: {
              command: '${ProgramFiles}\\Hi0\\runtime\\node.exe',
              args: ['${ProgramFiles}\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js'],
            },
          },
        },
      },
    }),
  ],
]) {
  test(`verifyWindowsBundle rejects \${ProgramFiles} in ${label}`, () => {
    const fixture = createStagedBundleFixture({ [relPath]: content });
    try {
      assert.throws(() => verifyWindowsBundle(fixture), /Unexpanded placeholder \(\$\{ProgramFiles\}\)/);
    } finally {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  });
}

test('verifyWindowsBundle rejects arbitrary ${...} placeholder tokens in any plugin JSON', () => {
  const fixture = createStagedBundleFixture({
    'plugins/antigravity/plugin.json': JSON.stringify({
      name: 'hi0-computer',
      version: '0.4.0',
      description: 'Uses ${HI0_CUSTOM_DIR} token',
    }),
  });
  try {
    assert.throws(
      () => verifyWindowsBundle(fixture),
      /Unexpanded placeholder \(\$\{HI0_CUSTOM_DIR\}\) found in Windows plugin manifest: antigravity\/plugin\.json/,
    );
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

test('verifyWindowsBundle rejects /Applications/Hi0.app in non-claude manifests', () => {
  const fixture = createStagedBundleFixture({
    'plugins/codex/.mcp.json': JSON.stringify({
      mcpServers: {
        hi0: {
          command: '/Applications/Hi0.app/Contents/Resources/runtime/node',
          args: ['/Applications/Hi0.app/Contents/Resources/runtime/packages/mcp-server/dist/stdio.js'],
        },
      },
    }),
  });
  try {
    assert.throws(
      () => verifyWindowsBundle(fixture),
      /macOS bundle path \(\/Applications\/Hi0\.app\) found in Windows plugin manifest: codex\/\.mcp\.json/,
    );
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

test('verifyWindowsBundle rejects malformed JSON in staged plugin manifests', () => {
  const fixture = createStagedBundleFixture({
    'plugins/antigravity/mcp.json': '{ "mcpServers": ',
  });
  try {
    assert.throws(
      () => verifyWindowsBundle(fixture),
      /Invalid JSON in Windows plugin manifest antigravity\/mcp\.json/,
    );
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

test('verifyWindowsBundle passes when runtime/packages contains only runtime files', () => {
  const fixture = createStagedBundleFixture({
    'packages/wland-hub/dist/server.js': 'export {};\n',
    'packages/wland-hub/dist/helper.mjs': 'export {};\n',
    'packages/wland-hub/dist/legacy.cjs': 'module.exports = {};\n',
    'packages/mcp-server/dist/stdio.js': 'export {};\n',
  });
  try {
    const summary = verifyWindowsBundle(fixture);
    assert.match(summary, /0 dev files/);
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

for (const relPath of [
  'packages/wland-hub/dist/server.d.ts',
  'packages/wland-hub/dist/server.d.mts',
  'packages/wland-hub/dist/server.d.cts',
  'packages/wland-hub/dist/server.js.map',
  'packages/wland-hub/dist/server.mjs.map',
  'packages/wland-hub/dist/server.cjs.map',
  'packages/wland-hub/dist/server.d.ts.map',
  'packages/wland-hub/tsconfig.tsbuildinfo',
  'packages/wland-hub/node_modules/some-dep/index.d.ts',
  'packages/mcp-server/node_modules/some-dep/index.js.map',
]) {
  test(`verifyWindowsBundle rejects stripped TypeScript dev file ${relPath}`, () => {
    const fixture = createStagedBundleFixture({
      [relPath]: 'dev-artifact\n',
    });
    try {
      assert.throws(
        () => verifyWindowsBundle(fixture),
        /Unstripped TypeScript dev files in Hi0-win-x64 runtime\/packages/,
      );
    } finally {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  });
}
