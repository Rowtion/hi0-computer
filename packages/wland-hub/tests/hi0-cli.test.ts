import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  installHi0Skill,
  makeDefaultCliExecFn,
  parseCliArgs,
  resolveBundledSkillSourceDir,
  runCli,
  runDoctor,
  runInit,
  type ExecResult,
} from '../src/hi0-cli.js';
import { createHubServer } from '../src/server.js';

function makeTempHome(prefix = 'hi0-cli-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('bundled skills/hi0-computer/SKILL.md exists with valid frontmatter and SDK reference', () => {
  const dir = resolveBundledSkillSourceDir();
  assert.ok(dir, 'Expected skills/hi0-computer directory to resolve');
  const skillMd = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  assert.match(skillMd, /^---\r?\nname:\s*hi0-computer\r?\n/);
  assert.match(skillMd, /description:\s*.+/);
  assert.ok(skillMd.includes('hi0_search'));
  assert.ok(skillMd.includes('hi0_execute'));
  assert.ok(skillMd.includes('human_takeover'));
  assert.ok(existsSync(join(dir, 'references', 'sdk-and-recipes.md')));

  // Verify bundled Tier-1 plugin manifests (Antigravity, ChatGPT/Codex, Claude Desktop) are valid JSON with zero personal paths
  const repoRoot = join(dir, '..', '..');
  const manifestPaths = [
    join(repoRoot, 'plugins', 'codex', '.codex-plugin', 'plugin.json'),
    join(repoRoot, 'plugins', 'codex', '.mcp.json'),
    join(repoRoot, 'plugins', 'antigravity', 'plugin.json'),
    join(repoRoot, 'plugins', 'antigravity', 'mcp.json'),
    join(repoRoot, 'plugins', 'claude-desktop', 'manifest.json'),
  ];
  for (const manifestPath of manifestPaths) {
    assert.equal(existsSync(manifestPath), true, `Missing plugin manifest: ${manifestPath}`);
    const raw = readFileSync(manifestPath, 'utf8');
    assert.doesNotMatch(raw, /\/Users\//, `Plugin manifest must not contain personal paths: ${manifestPath}`);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(typeof parsed, 'object');
  }
});

test('runInit configures detected MCP clients, installs skill to .agents and .claude, and stays idempotent', () => {
  const home = makeTempHome();
  try {
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });

    // Dry run must not write any files
    const dry = runInit({ dryRun: true }, { homeDir: home, hubUrl: 'http://127.0.0.1:1108' });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.ok(dry.clients.some((c) => c.id === 'codex' && c.status === 'dry_run'));
    assert.ok(dry.clients.some((c) => c.id === 'claude-code' && c.status === 'dry_run'));
    assert.equal(existsSync(join(home, '.codex', 'config.toml')), false);
    assert.equal(existsSync(join(home, '.agents', 'skills', 'hi0-computer', 'SKILL.md')), false);

    // Real init writes MCP configs and copies skill to .agents, .claude, and .codex
    const first = runInit({}, { homeDir: home, hubUrl: 'http://127.0.0.1:1108' });
    assert.equal(first.ok, true);
    assert.ok(first.clients.some((c) => c.id === 'codex' && c.status === 'configured'));
    assert.ok(first.clients.some((c) => c.id === 'claude-code' && c.status === 'configured'));
    assert.equal(first.skills.length, 3);
    assert.ok(first.skills.every((s) => s.status === 'installed'));

    const codexToml = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('[mcp_servers.hi0]'));
    assert.ok(codexToml.includes('[mcp_servers.hi0.env]'));
    assert.ok(codexToml.includes('HI0_HUB_URL = "http://127.0.0.1:1108"'));
    assert.ok(codexToml.includes('HI0_USER = "codex"'));

    assert.equal(existsSync(join(home, '.agents', 'skills', 'hi0-computer', 'SKILL.md')), true);
    assert.equal(
      existsSync(join(home, '.agents', 'skills', 'hi0-computer', 'references', 'sdk-and-recipes.md')),
      true,
    );
    assert.equal(existsSync(join(home, '.claude', 'skills', 'hi0-computer', 'SKILL.md')), true);
    assert.equal(existsSync(join(home, '.codex', 'skills', 'hi0-computer', 'SKILL.md')), true);

    // Second run reports already_connected instead of duplicating entries
    const second = runInit({}, { homeDir: home, hubUrl: 'http://127.0.0.1:1108' });
    assert.equal(second.ok, true);
    assert.ok(second.clients.some((c) => c.id === 'codex' && c.status === 'already_connected'));
    assert.ok(second.clients.some((c) => c.id === 'claude-code' && c.status === 'already_connected'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runInit supports --clients, --no-skill, --skill-only, and rejects unknown client IDs', async () => {
  const home = makeTempHome();
  try {
    const onlySkill = runInit({ skillOnly: true }, { homeDir: home });
    assert.equal(onlySkill.ok, true);
    assert.equal(onlySkill.clients.length, 0);
    assert.equal(onlySkill.skills.length, 1);
    assert.equal(existsSync(join(home, '.agents', 'skills', 'hi0-computer', 'SKILL.md')), true);

    const noSkill = runInit(
      { clients: ['cursor'], noSkill: true },
      { homeDir: home, hubUrl: 'http://127.0.0.1:1108' },
    );
    assert.equal(noSkill.ok, true);
    assert.equal(noSkill.skills.length, 0);
    assert.equal(noSkill.clients.length, 1);
    assert.equal(noSkill.clients[0]?.id, 'cursor');
    assert.equal(noSkill.clients[0]?.status, 'configured');

    // --clients gemini-cli succeeds and provisions the gemini-cli OS user and ~/.gemini/settings.json
    const geminiCliRes = await runCli(
      ['init', '--clients', 'gemini-cli', '--no-skill', '--url', 'http://127.0.0.1:1108'],
      { homeDir: home, baseDataDir: join(home, '.hi0-data') },
    );
    assert.equal(geminiCliRes.exitCode, 0);
    const geminiSettings = JSON.parse(readFileSync(join(home, '.gemini', 'settings.json'), 'utf8'));
    assert.equal(geminiSettings.mcpServers.hi0.env.HI0_USER, 'gemini-cli');
    assert.match(geminiSettings.mcpServers.hi0.env.HI0_TOKEN, /^hi0_u_/);
    const usersJson = JSON.parse(readFileSync(join(home, '.hi0-data', 'users.json'), 'utf8')) as {
      users: Array<{ id: string; displayName: string }>;
    };
    assert.ok(
      usersJson.users.some((u) => u.id === 'gemini-cli' && u.displayName === 'Gemini CLI'),
    );

    const bad = await runCli(['init', '--clients', 'nonexistent-client'], { homeDir: home });
    assert.equal(bad.exitCode, 1);
    assert.match(bad.stderr, /Unknown client id\(s\): nonexistent-client/);
    assert.match(bad.stderr, /gemini-cli/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('installHi0Skill refuses writing through existing or dangling symlinks', () => {
  const home = makeTempHome();
  try {
    mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
    symlinkSync(join(home, 'nonexistent-escape-target'), join(home, '.agents', 'skills', 'hi0-computer'));

    const res = installHi0Skill({
      sourceDir: resolveBundledSkillSourceDir(),
      homeDir: home,
    });
    assert.equal(res.length, 1);
    assert.equal(res[0]?.status, 'error');
    assert.match(res[0]?.reason ?? '', /symlink/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runDoctor reports pass when runtime, hub, clients, and skill are healthy', async () => {
  const home = makeTempHome();
  try {
    mkdirSync(join(home, '.codex'), { recursive: true });
    runInit({}, { homeDir: home, hubUrl: 'http://127.0.0.1:1108' });

    const mockExec = async (file: string, args: string[]): Promise<ExecResult> => {
      if (file === 'container' && args[0] === '--version') {
        return { ok: true, stdout: 'container CLI version 1.7.1', stderr: '' };
      }
      if (file === 'container' && args[0] === 'image') {
        return { ok: true, stdout: 'NAME TAG\nhi0-runtime v1', stderr: '' };
      }
      return { ok: false, stdout: '', stderr: '', error: 'unexpected command' };
    };

    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          control: { state: 'HUMAN_TAKEOVER', locked: false },
          vmRunning: true,
          waylandReady: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const report = await runDoctor({
      platform: 'darwin',
      arch: 'arm64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      execFn: mockExec,
      fetchFn: mockFetch,
    });

    assert.equal(report.ok, true);
    assert.equal(report.runtimeKind, 'apple-container');
    assert.ok(report.checks.every((c) => c.status === 'pass'));
    assert.deepEqual(
      report.checks.map((c) => [c.id, c.code]),
      [
        ['node-version', 'node_ok'],
        ['vm-runtime', 'vm_apple_ready'],
        ['hub-health', 'hub_ready'],
        ['mcp-clients', 'mcp_all_connected'],
        ['agent-skill', 'skill_installed'],
      ],
    );
    assert.equal(report.checks[0]?.params?.version, 'v22.14.0');
    assert.equal(report.checks[1]?.params?.runtime, 'Apple container');

    const cliJson = await runCli(['doctor', '--json', '--strict'], {
      platform: 'darwin',
      arch: 'arm64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      execFn: mockExec,
      fetchFn: mockFetch,
    });
    assert.equal(cliJson.exitCode, 0);
    const parsed = JSON.parse(cliJson.stdout) as { ok: boolean; checks: Array<{ status: string }> };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 5);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runDoctor returns fail on old Node or missing runtime and respects --strict on warnings', async () => {
  const home = makeTempHome();
  try {
    const failingExec = async (): Promise<ExecResult> => ({
      ok: false,
      stdout: '',
      stderr: '',
      error: 'docker not found in PATH',
    });
    const failingFetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;

    const failRes = await runCli(['doctor'], {
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v20.11.0',
      homeDir: home,
      env: {},
      execFn: failingExec,
      fetchFn: failingFetch,
    });
    assert.equal(failRes.exitCode, 1);
    assert.match(failRes.stdout, /✖ Node\.js/);
    assert.match(failRes.stdout, /✖ VM Runtime \(docker\)/);

    const warnOnlyExec = async (file: string, args: string[]): Promise<ExecResult> => {
      if (file === 'wsl.exe' && args[0] === '--status') {
        return { ok: true, stdout: 'Default Version: 2', stderr: '' };
      }
      return { ok: true, stdout: 'Ubuntu\n', stderr: '' };
    };
    const warnRes = await runCli(['doctor'], {
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      execFn: warnOnlyExec,
      fetchFn: failingFetch,
    });
    assert.equal(warnRes.exitCode, 0);

    const strictWarnRes = await runCli(['doctor', '--strict'], {
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      execFn: warnOnlyExec,
      fetchFn: failingFetch,
    });
    assert.equal(strictWarnRes.exitCode, 1);

    // Detected but unconnected clients should reference the current AI Apps & Connections tab name
    mkdirSync(join(home, '.codex'), { recursive: true });
    const unconnectedReport = await runDoctor({
      platform: 'darwin',
      arch: 'arm64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      execFn: warnOnlyExec,
      fetchFn: failingFetch,
    });
    const mcpCheck = unconnectedReport.checks.find((c) => c.id === 'mcp-clients');
    assert.ok(mcpCheck);
    assert.equal(mcpCheck.status, 'warn');
    assert.match(mcpCheck.advice ?? '', /Settings -> AI Apps & Connections/);
    assert.doesNotMatch(mcpCheck.advice ?? '', /AI Users & Connections/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseCliArgs and help/version/unknown commands behave cleanly', async () => {
  const parsed = parseCliArgs([
    'init',
    '--url=http://127.0.0.1:18800',
    '--clients',
    'claude-code,codex',
    '--dry-run',
    '--json',
  ]);
  assert.equal(parsed.command, 'init');
  assert.equal(parsed.url, 'http://127.0.0.1:18800');
  assert.deepEqual(parsed.clients, ['claude-code', 'codex']);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.json, true);

  const help = await runCli(['--help']);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /hi0 doctor/);
  assert.match(help.stdout, /hi0 init/);

  const ver = await runCli(['--version']);
  assert.equal(ver.exitCode, 0);
  assert.match(ver.stdout, /^hi0-computer /);

  const unknown = await runCli(['wat']);
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.stderr, /Unknown command: wat/);
});

test('hi0 uninstall previews without --yes and executes cleanup when --yes is passed', async () => {
  const home = makeTempHome();
  try {
    mkdirSync(join(home, '.codex'), { recursive: true });
    runInit({}, { homeDir: home, hubUrl: 'http://127.0.0.1:1108' });

    const baseDataDir = join(home, 'Library', 'Application Support', 'Hi0');
    mkdirSync(baseDataDir, { recursive: true });

    const mockExec = async (file: string, args: string[]): Promise<ExecResult> => {
      if (file === 'container' && args[0] === '--version') {
        return { ok: true, stdout: 'container CLI version 1.7.1', stderr: '' };
      }
      if (file === 'container' && args[0] === 'list') {
        return { ok: true, stdout: 'ID IMAGE STATE\nhi0-computer hi0-runtime:v1 stopped\n', stderr: '' };
      }
      if (file === 'container' && args[0] === 'image' && args[1] === 'ls') {
        return { ok: true, stdout: 'NAME TAG DIGEST\nhi0-runtime v1 sha256:123\n', stderr: '' };
      }
      return { ok: true, stdout: '', stderr: '' };
    };

    const preview = await runCli(['uninstall', '--json'], {
      platform: 'darwin',
      homeDir: home,
      env: {},
      baseDataDir,
      appBundlePath: null,
      execFn: mockExec,
    });
    assert.equal(preview.exitCode, 0);
    const previewJson = JSON.parse(preview.stdout) as {
      ok: boolean;
      dryRun: boolean;
      requiresConfirmation: boolean;
      plan: { containers: string[]; images: string[] };
    };
    assert.equal(previewJson.ok, true);
    assert.equal(previewJson.dryRun, true);
    assert.equal(previewJson.requiresConfirmation, true);
    assert.deepEqual(previewJson.plan.containers, ['hi0-computer']);
    assert.equal(existsSync(join(home, '.agents', 'skills', 'hi0-computer', 'SKILL.md')), true);

    const execRes = await runCli(['uninstall', '--yes', '--json'], {
      platform: 'darwin',
      homeDir: home,
      env: {},
      baseDataDir,
      appBundlePath: null,
      execFn: mockExec,
    });
    assert.equal(execRes.exitCode, 0);
    const execJson = JSON.parse(execRes.stdout) as { ok: boolean; dryRun: boolean };
    assert.equal(execJson.ok, true);
    assert.equal(execJson.dryRun, false);
    assert.equal(existsSync(join(home, '.agents', 'skills', 'hi0-computer')), false);
    assert.equal(existsSync(baseDataDir), false);
    assert.equal(readFileSync(join(home, '.codex', 'config.toml'), 'utf8').includes('[mcp_servers.hi0]'), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('hi0 uninstall --external-uninstall removes webview2 and %LOCALAPPDATA%\\Hi0 on Windows while default preserves webview2', async () => {
  const home = makeTempHome();
  try {
    const parsedExternal = parseCliArgs(['uninstall', '--yes', '--external-uninstall']);
    assert.equal(parsedExternal.command, 'uninstall');
    assert.equal(parsedExternal.yes, true);
    assert.equal(parsedExternal.externalUninstall, true);

    const parsedDefault = parseCliArgs(['uninstall', '--yes']);
    assert.equal(parsedDefault.externalUninstall, false);

    const baseDataDir = join(home, 'AppData', 'Local', 'Hi0');
    const webviewDir = join(baseDataDir, 'webview2', 'EBWebView');
    mkdirSync(webviewDir, { recursive: true });

    const mockExec = async (): Promise<ExecResult> => ({ ok: true, stdout: '', stderr: '' });

    const defaultRes = await runCli(['uninstall', '--yes', '--json'], {
      platform: 'win32',
      homeDir: home,
      env: {},
      baseDataDir,
      execFn: mockExec,
    });
    assert.equal(defaultRes.exitCode, 0);
    assert.equal(existsSync(webviewDir), true);
    assert.equal(existsSync(baseDataDir), true);

    const externalRes = await runCli(['uninstall', '--yes', '--external-uninstall', '--json'], {
      platform: 'win32',
      homeDir: home,
      env: {},
      baseDataDir,
      execFn: mockExec,
    });
    assert.equal(externalRes.exitCode, 0);
    assert.equal(existsSync(webviewDir), false);
    assert.equal(existsSync(baseDataDir), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Hub 1-click MCP install registers OsUser + installs skill, and GET /api/mcp/clients syncs CLI-configured clients', async () => {
  const home = makeTempHome();
  const baseDataDir = join(home, 'data');
  mkdirSync(baseDataDir, { recursive: true });
  mkdirSync(join(home, '.cursor'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    hostHomeDir: home,
  });

  // Pre-configure codex via CLI pointing at this Hub (simulates `hi0 init`)
  runInit({ clients: ['codex'], noSkill: true }, { homeDir: home, hubUrl: hub.url });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. GET /api/mcp/clients auto-syncs the pre-configured codex OsUser
    const listRes = await fetch(`${hub.url}/api/mcp/clients`, { headers: authHeaders });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      clients: Array<{ id: string; userId: string; connected: boolean }>;
      users: Array<{ id: string; enabled: boolean }>;
    };
    assert.equal(listJson.ok, true);
    assert.ok(listJson.clients.some((c) => c.id === 'codex' && c.connected));
    assert.ok(listJson.users.some((u) => u.id === 'codex' && u.enabled));

    // 2. POST /api/mcp/clients/cursor/install writes .cursor/mcp.json, creates cursor OsUser, and installs SKILL.md
    const instRes = await fetch(`${hub.url}/api/mcp/clients/cursor/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(instRes.status, 200);
    const instJson = (await instRes.json()) as {
      ok: boolean;
      client: { id: string; connected: boolean };
      user: { id: string; enabled: boolean };
      skillsInstalled: string[];
      users: Array<{ id: string }>;
    };
    assert.equal(instJson.ok, true);
    assert.equal(instJson.client.connected, true);
    assert.equal(instJson.user.id, 'cursor');
    assert.ok(instJson.users.some((u) => u.id === 'cursor'));
    assert.equal(existsSync(join(home, '.cursor', 'mcp.json')), true);
    assert.equal(existsSync(join(home, '.agents', 'skills', 'hi0-computer', 'SKILL.md')), true);
    assert.ok(instJson.skillsInstalled.length >= 1);
  } finally {
    await hub.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('GET /api/system/doctor requires Hub auth and returns all five runDoctor checks', async () => {
  const home = makeTempHome();
  const baseDataDir = join(home, 'data');
  mkdirSync(baseDataDir, { recursive: true });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    hostHomeDir: home,
  });

  try {
    // Unauthenticated requests must be rejected by Hub auth middleware
    const unauthRes = await fetch(`${hub.url}/api/system/doctor`);
    assert.equal(unauthRes.status, 401);

    // Authenticated request returns HTTP 200 with DoctorReport payload
    const authRes = await fetch(`${hub.url}/api/system/doctor`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(authRes.status, 200);
    const report = (await authRes.json()) as {
      ok: boolean;
      version: string;
      platform: string;
      arch: string;
      runtimeKind: string;
      hubUrl: string;
      checks: Array<{ id: string; label: string; status: string; detail: string }>;
    };

    assert.equal(typeof report.ok, 'boolean');
    assert.equal(typeof report.version, 'string');
    assert.ok(report.version.length > 0);
    assert.equal(report.platform, process.platform);
    assert.equal(report.arch, process.arch);
    assert.equal(typeof report.runtimeKind, 'string');
    assert.equal(report.hubUrl, hub.url);
    assert.equal(report.checks.length, 5);
    assert.deepEqual(
      report.checks.map((c) => c.id),
      ['node-version', 'vm-runtime', 'hub-health', 'mcp-clients', 'agent-skill'],
    );
    // Ensure Hub auth token is never leaked in DoctorReport
    assert.equal(JSON.stringify(report).includes(hub.sessionToken), false);
  } finally {
    await hub.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('GET /api/system/support-bundle requires auth, redacts secrets from logs, and handles missing logs', async () => {
  const home = makeTempHome();
  const baseDataDir = join(home, 'data');
  const logsDir = join(home, 'logs');
  mkdirSync(baseDataDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  const secretOpenAi = 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz';
  const secretGithub = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';
  const secretBearer = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456';

  writeFileSync(
    join(logsDir, 'hi0-hub.log'),
    [
      '2026-12-24T00:00:00Z [hub] started',
      `2026-12-24T00:00:01Z [hub] OPENAI_API_KEY=${secretOpenAi}`,
      `2026-12-24T00:00:02Z [hub] Authorization: Bearer ${secretBearer}`,
      `2026-12-24T00:00:03Z [hub] token=${secretGithub}`,
    ].join('\n'),
    'utf8',
  );
  // Intentionally omit hi0-shell.log to verify missing-log fallback

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    hostHomeDir: home,
    logsDir,
  });

  try {
    // 1. Unauthenticated requests must be rejected
    const unauthRes = await fetch(`${hub.url}/api/system/support-bundle`);
    assert.equal(unauthRes.status, 401);

    // 2. Authenticated request returns downloadable redacted JSON bundle
    const authRes = await fetch(`${hub.url}/api/system/support-bundle`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(authRes.status, 200);
    assert.match(authRes.headers.get('content-type') ?? '', /^application\/json/i);
    assert.match(
      authRes.headers.get('content-disposition') ?? '',
      /attachment;\s*filename="hi0-support-bundle-.*\.json"/i,
    );

    const rawBody = await authRes.text();
    assert.equal(rawBody.includes(secretOpenAi), false, 'OpenAI key must be redacted');
    assert.equal(rawBody.includes(secretGithub), false, 'GitHub token must be redacted');
    assert.equal(rawBody.includes(secretBearer), false, 'Bearer JWT must be redacted');
    assert.equal(rawBody.includes(hub.sessionToken), false, 'Hub session token must not leak');

    const bundle = JSON.parse(rawBody) as {
      ok: boolean;
      schemaVersion: number;
      generatedAt: string;
      redacted: boolean;
      doctor: { checks: Array<{ id: string }> };
      logs: Record<
        string,
        { file: string; available: boolean; tail: string | null; note?: string }
      >;
    };

    assert.equal(bundle.ok, true);
    assert.equal(bundle.schemaVersion, 1);
    assert.equal(bundle.redacted, true);
    assert.ok(Array.isArray(bundle.doctor.checks));
    assert.equal(bundle.doctor.checks.length, 5);

    // hi0-hub.log should be present and redacted
    assert.equal(bundle.logs['hi0-hub.log']?.available, true);
    assert.match(bundle.logs['hi0-hub.log']?.tail ?? '', /\[hub\] started/);
    assert.match(bundle.logs['hi0-hub.log']?.tail ?? '', /\[redacted\]/i);

    // Missing hi0-shell.log should fall back gracefully with an unavailable note
    assert.equal(bundle.logs['hi0-shell.log']?.available, false);
    assert.equal(bundle.logs['hi0-shell.log']?.tail, null);
    assert.match(bundle.logs['hi0-shell.log']?.note ?? '', /not found|unavailable/i);
  } finally {
    await hub.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('runDoctor skips wsl.exe when WSL precheck reports absent runtime, and uses modern or legacy binary when present', async () => {
  const home = makeTempHome();
  try {
    const failingFetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;

    // 1. Absent WSL 2 -> vm_wsl2_unavailable with ZERO wsl.exe calls
    const absentCalls: Array<{ file: string; args: string[] }> = [];
    const absentReport = await runDoctor({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      fetchFn: failingFetch,
      precheckWslRuntimeFn: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: false,
      }),
      execFn: async (file, args) => {
        absentCalls.push({ file, args });
        return { ok: true, stdout: '', stderr: '' };
      },
    });
    const absentVm = absentReport.checks.find((c) => c.id === 'vm-runtime');
    assert.ok(absentVm);
    assert.equal(absentVm.status, 'fail');
    assert.equal(absentVm.code, 'vm_wsl2_unavailable');
    assert.equal(absentCalls.length, 0, 'wsl.exe must not be invoked when precheck reports absent WSL 2');

    // 2. Modern WSL 2 detected with explicit %ProgramFiles%\WSL\wsl.exe path -> invokes resolved binary
    const modernWslPath = 'C:\\Program Files\\WSL\\wsl.exe';
    const modernCalls: Array<{ file: string; args: string[] }> = [];
    const modernReport = await runDoctor({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      fetchFn: failingFetch,
      precheckWslRuntimeFn: async () => ({
        hasModernWsl: true,
        hasLegacyWin10Kernel: false,
        modernWslExePath: modernWslPath,
      }),
      execFn: async (file, args) => {
        modernCalls.push({ file, args });
        if (args[0] === '--status') {
          return { ok: true, stdout: 'Default Version: 2', stderr: '' };
        }
        return { ok: true, stdout: 'Hi0Computer\n', stderr: '' };
      },
    });
    const modernVm = modernReport.checks.find((c) => c.id === 'vm-runtime');
    assert.ok(modernVm);
    assert.equal(modernVm.status, 'pass');
    assert.equal(modernVm.code, 'vm_wsl2_ready');
    assert.deepEqual(
      modernCalls.map((c) => c.file),
      [modernWslPath, modernWslPath],
    );

    // 3. Legacy Windows 10 kernel -> invokes bare wsl.exe
    const legacyCalls: Array<{ file: string; args: string[] }> = [];
    const legacyReport = await runDoctor({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      fetchFn: failingFetch,
      precheckWslRuntimeFn: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: true,
      }),
      execFn: async (file, args) => {
        legacyCalls.push({ file, args });
        if (args[0] === '--status') {
          return { ok: true, stdout: 'Default Version: 2', stderr: '' };
        }
        return { ok: true, stdout: 'Ubuntu\n', stderr: '' };
      },
    });
    const legacyVm = legacyReport.checks.find((c) => c.id === 'vm-runtime');
    assert.ok(legacyVm);
    assert.equal(legacyVm.status, 'warn');
    assert.equal(legacyVm.code, 'vm_wsl2_distro_missing');
    assert.deepEqual(
      legacyCalls.map((c) => c.file),
      ['wsl.exe', 'wsl.exe'],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runDoctor and makeDefaultCliExecFn decode UTF-16LE WSL errors (with and without BOM) without NUL bytes', async () => {
  const home = makeTempHome();
  try {
    const failingFetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;

    const seenOpts: Array<{
      file: string;
      encoding: unknown;
      wslUtf8: unknown;
      windowsHide: unknown;
    }> = [];

    // 1. UTF-16LE with BOM on stderr (localized Chinese + error code)
    const bomErrExec = makeDefaultCliExecFn('win32', {}, async (file, _args, options) => {
      seenOpts.push({
        file,
        encoding: options?.encoding,
        wslUtf8: options?.env?.WSL_UTF8,
        windowsHide: options?.windowsHide,
      });
      const err = Object.assign(new Error('raw utf8 garbled'), {
        code: 1,
        stdout: Buffer.alloc(0),
        stderr: Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from('请启用虚拟机平台功能 (0x80370102)\r\n', 'utf16le'),
        ]),
      });
      throw err;
    });

    const bomReport = await runDoctor({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      fetchFn: failingFetch,
      precheckWslRuntimeFn: async () => ({
        hasModernWsl: true,
        hasLegacyWin10Kernel: false,
        modernWslExePath: 'C:\\Program Files\\WSL\\wsl.exe',
      }),
      execFn: bomErrExec,
    });
    const bomVm = bomReport.checks.find((c) => c.id === 'vm-runtime');
    assert.ok(bomVm);
    assert.equal(bomVm.status, 'fail');
    assert.equal(bomVm.code, 'vm_wsl2_unavailable');
    assert.equal(bomVm.detail, '请启用虚拟机平台功能 (0x80370102)');
    assert.equal(bomVm.detail.includes('\u0000'), false);
    assert.equal(seenOpts[0]?.file, 'C:\\Program Files\\WSL\\wsl.exe');
    assert.equal(seenOpts[0]?.encoding, 'buffer');
    assert.equal(seenOpts[0]?.wslUtf8, '1');
    assert.equal(seenOpts[0]?.windowsHide, true);

    // 2. BOM-less UTF-16LE on stdout (some wsl.exe errors print to stdout)
    const bomlessErrExec = makeDefaultCliExecFn('win32', {}, async () => {
      const err = Object.assign(new Error('raw utf8 garbled'), {
        code: 1,
        stdout: Buffer.from('WSL 2 requires an update to its kernel component.\r\n', 'utf16le'),
        stderr: Buffer.alloc(0),
      });
      throw err;
    });

    const bomlessReport = await runDoctor({
      platform: 'win32',
      arch: 'x64',
      nodeVersion: 'v22.14.0',
      homeDir: home,
      env: {},
      fetchFn: failingFetch,
      precheckWslRuntimeFn: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: true,
      }),
      execFn: bomlessErrExec,
    });
    const bomlessVm = bomlessReport.checks.find((c) => c.id === 'vm-runtime');
    assert.ok(bomlessVm);
    assert.equal(bomlessVm.status, 'fail');
    assert.equal(bomlessVm.code, 'vm_wsl2_unavailable');
    assert.equal(bomlessVm.detail, 'WSL 2 requires an update to its kernel component.');
    assert.equal(bomlessVm.detail.includes('\u0000'), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});


