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
  MCP_RESOURCE_TEMPLATES,
  readMcpResource,
} from '../src/mcp-extensions.js';

test('MCP extensions expose space overview and workflow prompts without removed store catalog or app guides', () => {
  const apps = [
    {
      id: 'foot',
      title: 'Terminal',
      kind: 'builtin' as const,
      installed: true,
      preinstalled: true,
      running: true,
      pid: 123,
    },
    {
      id: 'gimp',
      title: 'GIMP',
      kind: 'desktop' as const,
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
  ];

  const resources = listMcpResources(apps);
  assert.ok(resources.some((r) => r.uri === 'hi0://space/overview'));
  assert.equal(resources.some((r) => r.uri === 'hi0://store/catalog'), false);
  assert.equal(resources.some((r) => r.uri.startsWith('hi0://apps/')), false);
  assert.equal(MCP_RESOURCE_TEMPLATES.length, 0);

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
  assert.equal(parsedOverview.environment.sudo, 'nopasswd-cap-locked');
  assert.equal(parsedOverview.environment.uv, true);
  assert.match(parsedOverview.environment.packageInstaller, /sudo apt-get/i);

  assert.equal(
    readMcpResource('hi0://store/catalog', {
      controlState: 'AGENT_CONTROL',
      epoch: 3,
      vmRunning: true,
      waylandReady: true,
      apps,
    }),
    null,
  );

  assert.equal(
    readMcpResource('hi0://apps/gimp/guide', {
      controlState: 'AGENT_CONTROL',
      epoch: 3,
      vmRunning: true,
      waylandReady: true,
      apps,
    }),
    null,
  );

  assert.ok(MCP_PROMPTS.length >= 3);
  assert.equal(MCP_PROMPTS.some((p) => p.name === 'hi0-draw-guess'), false);
  const workflowPrompt = getMcpPrompt('hi0-computer-workflow');
  assert.ok(workflowPrompt);
  assert.match(workflowPrompt.messages[0].content.text, /sudo apt-get/i);
  assert.match(workflowPrompt.messages[0].content.text, /uv/i);
  assert.equal(workflowPrompt.messages[0].content.text.includes('hi0://store/catalog'), false);
  assert.equal(workflowPrompt.messages[0].content.text.includes('installIfMissing'), false);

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
