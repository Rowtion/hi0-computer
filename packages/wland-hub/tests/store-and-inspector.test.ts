import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectHostAgentClient } from '../src/host-agent-inspector.js';
import {
  getMcpPrompt,
  listMcpResources,
  MCP_PROMPTS,
  readMcpResource,
} from '../src/mcp-extensions.js';
import {
  buildStoreCatalogView,
  findStoreItem,
  STORE_CATALOG,
  STORE_CATEGORIES,
} from '../src/store-registry.js';

test('Hi0 Store catalog contains only verified apps/bundles (no skills) with valid categories and agent guides', () => {
  const categoryIds = new Set(STORE_CATEGORIES.map((c) => c.id));
  assert.ok(STORE_CATALOG.length >= 10);

  const forbiddenJargon = /\b(?:GTK\d*|Qt\d*|Wayland|CDP|AT-SPI|Web\s*App|apt|Canvas)\b/i;
  for (const item of STORE_CATALOG) {
    assert.ok(categoryIds.has(item.category), `invalid category for ${item.id}: ${item.category}`);
    assert.notEqual((item.kind as string), 'skill', `${item.id} must not be a skill`);
    assert.equal(item.verification.status, 'verified', `${item.id} must be verified`);
    assert.ok(!forbiddenJargon.test(item.title), `${item.id} title leaks jargon: ${item.title}`);
    assert.ok(!forbiddenJargon.test(item.subtitle), `${item.id} subtitle leaks jargon: ${item.subtitle}`);
    assert.equal(item.verification.checks.install, true, `${item.id} install check`);
    assert.equal(item.verification.checks.launch, true, `${item.id} launch check`);
    assert.equal(item.verification.checks.wayland, true, `${item.id} wayland check`);
    assert.equal(item.verification.checks.hidpiCjk, true, `${item.id} hidpiCjk check`);
    assert.equal(item.verification.checks.windowMatch, true, `${item.id} windowMatch check`);
    assert.equal(item.verification.checks.workspaceIo, true, `${item.id} workspaceIo check`);
    assert.equal(item.verification.checks.semantic, true, `${item.id} semantic check`);
    assert.ok(item.channels.length > 0, `${item.id} must declare agent channels`);
    assert.ok(item.agentGuide.trim().length > 20, `${item.id} must include MCP agentGuide`);
    if (item.kind !== 'bundle') {
      assert.ok((item.wmAppIds?.length ?? 0) > 0, `${item.id} must declare wmAppIds`);
    }
    if (item.kind === 'deb-url' || item.kind === 'tarball') {
      assert.ok(item.artifactUrl?.startsWith('https://'), `${item.id} artifactUrl must be https`);
      assert.match(item.artifactSha256 ?? '', /^[a-f0-9]{64}$/i, `${item.id} must pin sha256`);
    }
  }

  const view = buildStoreCatalogView({
    apps: [
      {
        id: 'vscode',
        title: 'VS Code',
        kind: 'deb-url',
        installed: true,
        preinstalled: false,
        running: false,
        pid: null,
      },
      {
        id: 'gimp',
        title: 'GIMP',
        kind: 'catalog',
        installed: true,
        preinstalled: false,
        running: false,
        pid: null,
      },
    ],
    installedPythonPackages: ['numpy', 'pandas', 'scipy', 'matplotlib', 'seaborn', 'scikit_learn'],
  });

  assert.equal(view.some((i) => (i.kind as string) === 'webapp'), false);

  const vscode = view.find((i) => i.id === 'app-vscode');
  assert.equal(vscode?.installed, true);
  assert.equal(vscode?.launchable, true);
  assert.equal(vscode?.removable, true);

  const gimp = view.find((i) => i.id === 'app-gimp');
  assert.equal(gimp?.installed, true);
  assert.equal(gimp?.launchable, true);
  assert.equal(gimp?.removable, true);

  const researchBundle = view.find((i) => i.id === 'bundle-research');
  assert.ok(researchBundle);
  assert.equal(view.some((i) => i.id === 'bundle-science-data'), false);
  assert.equal(findStoreItem('gimp')?.id, 'app-gimp');
});

test('MCP extensions expose space overview, store catalog, per-app guides, and workflow prompts', () => {
  const apps = [
    {
      id: 'chromium',
      title: 'Chromium',
      kind: 'builtin' as const,
      installed: true,
      preinstalled: true,
      running: true,
      pid: 123,
    },
    {
      id: 'gimp',
      title: 'GIMP',
      kind: 'catalog' as const,
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
  ];

  const resources = listMcpResources(apps);
  assert.ok(resources.some((r) => r.uri === 'hi0://space/overview'));
  assert.ok(resources.some((r) => r.uri === 'hi0://store/catalog'));
  assert.ok(resources.some((r) => r.uri === 'hi0://apps/gimp/guide'));
  assert.equal(resources.some((r) => r.uri.includes('draw-guess')), false);

  const overview = readMcpResource('hi0://space/overview', {
    controlState: 'AGENT_CONTROL',
    epoch: 3,
    vmRunning: true,
    waylandReady: true,
    apps,
    userId: 'cursor',
    userHome: '/workspace/users/cursor',
  });
  assert.ok(overview);
  const parsedOverview = JSON.parse(overview.contents[0].text);
  assert.equal(parsedOverview.epoch, 3);
  assert.equal(parsedOverview.workspace.userHome, '/workspace/users/cursor');
  assert.equal(parsedOverview.installedApps.length, 2);

  const guide = readMcpResource('hi0://apps/gimp/guide', {
    controlState: 'AGENT_CONTROL',
    epoch: 3,
    vmRunning: true,
    waylandReady: true,
    apps,
  });
  assert.ok(guide);
  assert.equal(guide.contents[0].mimeType, 'text/markdown');
  assert.ok(guide.contents[0].text.includes('GIMP'));
  assert.ok(guide.contents[0].text.includes('Verified: verified'));

  assert.equal(
    readMcpResource('hi0://apps/non-existent/guide', {
      controlState: 'AGENT_CONTROL',
      epoch: 1,
      vmRunning: true,
      waylandReady: true,
      apps: [],
    }),
    null,
  );

  assert.ok(MCP_PROMPTS.length >= 3);
  assert.equal(MCP_PROMPTS.some((p) => p.name === 'hi0-draw-guess'), false);
  const dataPrompt = getMcpPrompt('hi0-data-analysis', { goal: 'Analyze CSV sales' });
  assert.ok(dataPrompt);
  assert.ok(dataPrompt.messages[0].content.text.includes('Analyze CSV sales'));
  assert.equal(getMcpPrompt('unknown-prompt'), null);
});

test('inspectHostAgentClient scans external agent skills/rules/MCP read-only, classifies Hi0 skills, and strips secrets', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-agent-inspect-'));
  try {
    // Cursor skills + rules + MCP with secret env that must never leak
    mkdirSync(join(tmp, '.cursor', 'skills', 'hi0-canvas'), { recursive: true });
    writeFileSync(
      join(tmp, '.cursor', 'skills', 'hi0-canvas', 'SKILL.md'),
      '---\nname: hi0-canvas\ndescription: Draw in Hi0 Computer\n---\nUse app_launch and ui_observe with human_takeover.\n',
    );
    mkdirSync(join(tmp, '.cursor', 'skills', 'react-helper'), { recursive: true });
    writeFileSync(
      join(tmp, '.cursor', 'skills', 'react-helper', 'SKILL.md'),
      '---\nname: react-helper\ndescription: React refactor tips\n---\nKeep hooks clean.\n',
    );
    mkdirSync(join(tmp, '.cursor', 'rules'), { recursive: true });
    writeFileSync(
      join(tmp, '.cursor', 'rules', 'typescript.mdc'),
      '---\ndescription: Strict TS rule\n---\nAvoid any.\n',
    );
    writeFileSync(
      join(tmp, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          hi0: { url: 'http://127.0.0.1:17700/mcp?user=cursor', headers: { Authorization: 'Bearer SUPER_SECRET' } },
          github: { command: 'npx', args: ['-y', '@mcp/github'], env: { GITHUB_TOKEN: 'ghp_SECRET123' } },
        },
      }),
    );

    // Codex TOML + shared .agents/skills
    mkdirSync(join(tmp, '.agents', 'skills', 'tdd'), { recursive: true });
    writeFileSync(
      join(tmp, '.agents', 'skills', 'tdd', 'SKILL.md'),
      '---\nname: tdd\ndescription: Red green refactor\n---\nWrite tests first.\n',
    );
    mkdirSync(join(tmp, '.codex'), { recursive: true });
    writeFileSync(
      join(tmp, '.codex', 'config.toml'),
      '[mcp_servers.hi0]\ncommand = "/usr/local/bin/node"\nargs = ["/opt/hi0/stdio.js"]\n\n[mcp_servers.hi0.env]\nHI0_HUB_URL = "http://127.0.0.1:17700"\nHI0_USER = "codex"\n\n[mcp_servers.local_db]\ncommand = "db-mcp"\n',
    );

    // Antigravity builtin + plugin skills
    mkdirSync(join(tmp, '.gemini', 'antigravity', 'builtin', 'skills', 'automation'), {
      recursive: true,
    });
    writeFileSync(
      join(tmp, '.gemini', 'antigravity', 'builtin', 'skills', 'automation', 'SKILL.md'),
      '---\nname: automation\ndescription: Builtin automation skill\n---\nSchedule tasks.\n',
    );
    mkdirSync(join(tmp, '.gemini', 'config', 'plugins', 'cloudflare', 'skills', 'wrangler'), {
      recursive: true,
    });
    writeFileSync(
      join(tmp, '.gemini', 'config', 'plugins', 'cloudflare', 'skills', 'wrangler', 'SKILL.md'),
      '---\nname: wrangler\ndescription: Wrangler CLI\n---\nDeploy workers.\n',
    );

    const cursorReport = inspectHostAgentClient('cursor', { homeDir: tmp });
    assert.equal(cursorReport.counts.hi0Related, 1);
    assert.equal(cursorReport.counts.totalSkills, 4); // hi0-canvas + react-helper + typescript rule + shared tdd
    assert.equal(cursorReport.skills[0].name, 'hi0-canvas');
    assert.equal(cursorReport.skills[0].hi0Related, true);
    assert.ok(cursorReport.skills[0].displayPath.startsWith('~/.cursor/'));
    assert.equal(cursorReport.mcpServers.length, 2);
    assert.equal(cursorReport.mcpServers[0].name, 'hi0');
    assert.equal(cursorReport.mcpServers[0].isHi0, true);

    const serialized = JSON.stringify(cursorReport);
    assert.ok(!serialized.includes('SUPER_SECRET'));
    assert.ok(!serialized.includes('ghp_SECRET123'));

    const codexReport = inspectHostAgentClient('codex', { homeDir: tmp });
    assert.equal(codexReport.mcpServers.length, 2);
    assert.equal(codexReport.mcpServers[0].name, 'hi0');
    assert.equal(codexReport.mcpServers[0].transport, 'stdio');
    assert.equal(codexReport.mcpServers[1].name, 'local_db');
    assert.equal(codexReport.mcpServers[1].transport, 'stdio');

    const agyReport = inspectHostAgentClient('antigravity', { homeDir: tmp });
    assert.equal(agyReport.counts.builtinOrPlugin, 2);
    assert.ok(agyReport.skills.some((s) => s.name === 'automation' && s.origin === 'builtin'));
    assert.ok(agyReport.skills.some((s) => s.name === 'wrangler' && s.origin === 'plugin'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
