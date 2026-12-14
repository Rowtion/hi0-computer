import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { getAppSupportDir, getXdgConfigDir } from './platform.js';

export const HOST_MCP_CLIENT_IDS = [
  'claude-code',
  'codex',
  'cursor',
  'antigravity',
  'windsurf',
  'claude-desktop',
  'opencode',
  'openclaw',
  'gemini-cli',
  'kiro',
  'vscode',
  'cline',
  'kimi-code',
  'trae',
  'workbuddy',
  'codebuddy',
  'qoder',
  'qwen-code',
  'dsh',
] as const;

export type HostMcpClientId = (typeof HOST_MCP_CLIENT_IDS)[number];

export interface HostMcpClientStatus {
  id: HostMcpClientId;
  name: string;
  userId: string;
  transport: 'http' | 'stdio';
  detected: boolean;
  connected: boolean;
  /** True when a legacy config (e.g. v0.2.2 HTTP Codex `url = ...`) exists and needs upgrade to current transport. */
  needsUpgrade?: boolean;
  serverName: string;
  configPath: string;
  endpoint: string;
  manualCommand: string;
}

export interface HostMcpManagerOptions {
  homeDir?: string;
  hubUrl: string;
  stdioCommand: string;
  stdioScriptPath: string;
  pathExists?: (p: string) => boolean;
  /** Optional provider returning the per-client Bearer token for a given client/user id. */
  getClientToken?: (userId: HostMcpClientId) => string | undefined;
}

const SERVER_KEY = 'hi0';
const LEGACY_SERVER_KEYS = ['hi0', 'hi0-runtime'];
const DSH_BLOCK_START = '# >>> hi0-mcp >>>';
const DSH_BLOCK_END = '# <<< hi0-mcp <<<';

const HOST_MCP_CLIENT_ID_SET = new Set<string>(HOST_MCP_CLIENT_IDS);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getLocalAppDataDir(home: string): string {
  const isDefaultHome = home === homedir();
  return (isDefaultHome && process.env.LOCALAPPDATA) || join(home, 'AppData', 'Local');
}

function winCliPaths(home: string, bin: string): string[] {
  const isDefaultHome = home === homedir();
  const appData = (isDefaultHome && process.env.APPDATA) || join(home, 'AppData', 'Roaming');
  const localAppData = getLocalAppDataDir(home);
  return [
    join(appData, 'npm', `${bin}.cmd`),
    join(localAppData, 'pnpm', `${bin}.cmd`),
    join(home, '.local', 'bin', `${bin}.exe`),
    join(home, '.cargo', 'bin', `${bin}.exe`),
    join(home, 'scoop', 'shims', `${bin}.exe`),
    join(home, 'scoop', 'shims', `${bin}.cmd`),
  ];
}

function winProgramPaths(home: string, relPaths: readonly string[]): string[] {
  const localAppData = getLocalAppDataDir(home);
  const programFiles = process.platform === 'win32' ? (process.env.ProgramFiles || 'C:\\Program Files') : '';
  const out: string[] = [];
  for (const rel of relPaths) {
    const parts = rel.split(/[\\/]+/);
    out.push(join(localAppData, 'Programs', ...parts));
    out.push(join(localAppData, ...parts));
    if (programFiles) {
      out.push(join(programFiles, ...parts));
    }
  }
  return out;
}

/**
 * Split a TOML table header (inside `[...]`) into individually unquoted path segments,
 * properly handling bare keys (`mcp_servers.hi0`), double-quoted (`mcp_servers."hi0"`),
 * and single-quoted (`mcp_servers.'hi0'`) segments as well as dotted sub-tables.
 */
function parseTomlTableHeaderSegments(rawHeader: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < rawHeader.length; i += 1) {
    const ch = rawHeader[i];
    if (quote) {
      if (escape) {
        cur += ch;
        escape = false;
      } else if (quote === '"' && ch === '\\') {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '.') {
      segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  segments.push(cur.trim());
  return segments.filter((s) => s.length > 0);
}

/**
 * Surgically remove `[mcp_servers.<name>]` (and any `[mcp_servers.<name>.*]` sub-tables)
 * from a TOML string while preserving all comments and unrelated sections byte-for-byte.
 */
export function removeTomlMcpServer(content: string, serverNames: readonly string[]): string {
  const lines = content.split(/\r?\n/);
  const headerRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  const targets = new Set(serverNames.map((n) => n.toLowerCase()));

  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const match = line.match(headerRe);
    if (match) {
      const segs = parseTomlTableHeaderSegments(match[1]).map((s) => s.toLowerCase());
      skipping = segs.length >= 2 && segs[0] === 'mcp_servers' && targets.has(segs[1]);
    }
    if (!skipping) {
      out.push(line);
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + (out.length > 0 ? '\n' : '');
}

export function inspectTomlMcpServer(
  content: string,
  serverNames: readonly string[],
): { present: boolean; hasCommand: boolean; hasUrl: boolean } {
  const lines = content.split(/\r?\n/);
  const headerRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  const targets = new Set(serverNames.map((n) => n.toLowerCase()));
  let present = false;
  let hasCommand = false;
  let hasUrl = false;
  let inTargetMainTable = false;

  for (const line of lines) {
    const headerMatch = line.match(headerRe);
    if (headerMatch) {
      const segs = parseTomlTableHeaderSegments(headerMatch[1]).map((s) => s.toLowerCase());
      inTargetMainTable = segs.length === 2 && segs[0] === 'mcp_servers' && targets.has(segs[1]);
      if (inTargetMainTable) {
        present = true;
      }
      continue;
    }
    if (!inTargetMainTable) continue;
    const stripped = line.replace(/#.*$/, '').trim();
    if (!stripped) continue;
    const kv = stripped.match(/^([a-zA-Z0-9_-]+)\s*=/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    if (key === 'command') hasCommand = true;
    else if (key === 'url') hasUrl = true;
  }

  return { present, hasCommand, hasUrl };
}

export function hasTomlMcpServer(content: string, serverNames: readonly string[]): boolean {
  return inspectTomlMcpServer(content, serverNames).present;
}

export function upsertTomlHttpMcpServer(
  content: string,
  serverName: string,
  url: string,
  token?: string,
): string {
  const cleaned = removeTomlMcpServer(content, LEGACY_SERVER_KEYS).trimEnd();
  const lines = [`[mcp_servers.${serverName}]`, `url = ${JSON.stringify(url)}`];
  if (token) {
    lines.push('', `[mcp_servers.${serverName}.http_headers]`, `Authorization = ${JSON.stringify(`Bearer ${token}`)}`);
  }
  const block = `${lines.join('\n')}\n`;
  if (!cleaned) return block;
  return `${cleaned}\n\n${block}`;
}

export function upsertTomlStdioMcpServer(
  content: string,
  serverName: string,
  opts: { command: string; scriptPath: string; hubUrl: string; userId: string; token?: string },
): string {
  const cleaned = removeTomlMcpServer(content, LEGACY_SERVER_KEYS).trimEnd();
  const lines = [
    `[mcp_servers.${serverName}]`,
    `command = ${JSON.stringify(opts.command)}`,
    `args = [${JSON.stringify(opts.scriptPath)}]`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 300',
    '',
    `[mcp_servers.${serverName}.env]`,
    `HI0_HUB_URL = ${JSON.stringify(opts.hubUrl)}`,
    `HI0_USER = ${JSON.stringify(opts.userId)}`,
  ];
  if (opts.token) {
    lines.push(`HI0_TOKEN = ${JSON.stringify(opts.token)}`);
  }
  const block = `${lines.join('\n')}\n`;
  if (!cleaned) return block;
  return `${cleaned}\n\n${block}`;
}

/**
 * DeepSeek Harness (DSH) Cordis patch YAML helpers (`~/.dsh/profiles/<profile>/cordis.patch.yml`).
 * Uses explicit fence markers so install/uninstall is idempotent and never corrupts user YAML.
 */
export function hasDshCordisMcpServer(content: string): boolean {
  if (content.includes(DSH_BLOCK_START)) return true;
  return (
    /^\s*id\s*:\s*['"]?mcp-(?:hi0|hi0-runtime)['"]?\s*$/m.test(content) ||
    /^\s*serverName\s*:\s*['"]?(?:hi0|hi0-runtime)['"]?\s*$/m.test(content)
  );
}

export function removeDshCordisMcpServer(content: string): string {
  const blockRe = new RegExp(
    `\\n?${escapeRegex(DSH_BLOCK_START)}[\\s\\S]*?${escapeRegex(DSH_BLOCK_END)}\\n?`,
    'g',
  );
  const cleaned = content.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned ? `${cleaned}\n` : '';
}

export function upsertDshCordisMcpServer(
  content: string,
  opts: { command: string; scriptPath: string; hubUrl: string; userId: string; token?: string },
): string {
  const cleaned = removeDshCordisMcpServer(content).trimEnd();
  const lines = [
    DSH_BLOCK_START,
    '- insert:',
    '    - id: mcp-hi0',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    `        serverName: ${SERVER_KEY}`,
    '        transport: stdio',
    `        command: ${JSON.stringify(opts.command)}`,
    `        args: [${JSON.stringify(opts.scriptPath)}]`,
    '        env:',
    `          HI0_HUB_URL: ${JSON.stringify(opts.hubUrl)}`,
    `          HI0_USER: ${JSON.stringify(opts.userId)}`,
  ];
  if (opts.token) {
    lines.push(`          HI0_TOKEN: ${JSON.stringify(opts.token)}`);
  }
  lines.push(DSH_BLOCK_END);
  const block = lines.join('\n');
  if (!cleaned) return `${block}\n`;
  return `${cleaned}\n\n${block}\n`;
}

function ensureBackupOnce(filePath: string): void {
  if (!existsSync(filePath)) return;
  const bak = `${filePath}.hi0.bak`;
  if (!existsSync(bak)) {
    try {
      copyFileSync(filePath, bak);
    } catch {
      // Non-fatal
    }
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmp = `${filePath}.hi0tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

/**
 * Strip single-line `//` and block comments + trailing commas for reading JSONC configs
 * (such as OpenCode `opencode.jsonc` or VS Code `mcp.json`) while staying string-safe.
 */
function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = JSON.parse(stripJsonComments(raw));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function getNestedRecord(
  obj: Record<string, unknown>,
  keyPath: readonly string[],
): Record<string, unknown> | null {
  let cur: unknown = obj;
  for (const key of keyPath) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
  return cur as Record<string, unknown>;
}

function hasJsonMcpServerAt(filePath: string, keyPaths: readonly (readonly string[])[]): boolean {
  try {
    const obj = readJsonObject(filePath);
    for (const keyPath of keyPaths) {
      const map = getNestedRecord(obj, keyPath);
      if (map && LEGACY_SERVER_KEYS.some((k) => Boolean(map[k]))) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function setNestedServerEntry(
  obj: Record<string, unknown>,
  keyPath: readonly string[],
  entry: unknown,
): void {
  let parent = obj;
  for (let i = 0; i < keyPath.length - 1; i += 1) {
    const key = keyPath[i];
    const existing = parent[key];
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      parent[key] = { ...(existing as Record<string, unknown>) };
    } else {
      parent[key] = {};
    }
    parent = parent[key] as Record<string, unknown>;
  }
  const leaf = keyPath[keyPath.length - 1];
  const rawMap = parent[leaf];
  const servers: Record<string, unknown> =
    rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)
      ? { ...(rawMap as Record<string, unknown>) }
      : {};
  delete servers['hi0-runtime'];
  servers[SERVER_KEY] = entry;
  parent[leaf] = servers;
}

function deleteNestedServerEntry(
  obj: Record<string, unknown>,
  keyPaths: readonly (readonly string[])[],
): boolean {
  let changed = false;
  for (const keyPath of keyPaths) {
    let parent: Record<string, unknown> | null = obj;
    for (let i = 0; i < keyPath.length - 1; i += 1) {
      const next: unknown = parent?.[keyPath[i]];
      if (!next || typeof next !== 'object' || Array.isArray(next)) {
        parent = null;
        break;
      }
      parent = next as Record<string, unknown>;
    }
    if (!parent) continue;
    const leaf = keyPath[keyPath.length - 1];
    const rawMap = parent[leaf];
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) continue;
    const servers = { ...(rawMap as Record<string, unknown>) };
    let leafChanged = false;
    for (const key of LEGACY_SERVER_KEYS) {
      if (key in servers) {
        delete servers[key];
        leafChanged = true;
      }
    }
    if (leafChanged) {
      parent[leaf] = servers;
      changed = true;
    }
  }
  return changed;
}

interface BuildEntryContext {
  endpoint: string;
  hubUrl: string;
  stdioCommand: string;
  stdioScriptPath: string;
  userId: HostMcpClientId;
  token?: string;
}

interface HostMcpClientDef {
  id: HostMcpClientId;
  name: string;
  transport: 'http' | 'stdio';
  format: 'json' | 'toml' | 'dsh-yaml';
  /** Primary JSON key path to write (e.g. ['mcpServers'], ['servers'], ['mcp'], ['mcp', 'servers']). */
  jsonKeyPath?: readonly string[];
  /** Additional JSON key paths to check/remove on detect/uninstall. */
  altJsonKeyPaths?: readonly (readonly string[])[];
  openApps: readonly string[];
  winExecutables?: (home: string) => readonly string[];
  /** Microsoft Store / MSIX package family prefixes under %LOCALAPPDATA%\Packages (e.g. OpenAI.ChatGPT-Desktop_). */
  winStorePackagePrefixes?: readonly string[];
  resolveConfigPath: (home: string, checkExists: (p: string) => boolean) => string;
  /** Optional list of all candidate config paths (e.g. Antigravity v2 + legacy v1) to inspect/clean on connect & uninstall. */
  resolveAllConfigPaths?: (home: string) => readonly string[];
  detectPaths: (home: string) => readonly string[];
  buildJsonEntry?: (ctx: BuildEntryContext) => Record<string, unknown>;
  buildManualCommand: (ctx: BuildEntryContext) => string;
}

function stdioEntry(ctx: BuildEntryContext): Record<string, unknown> {
  return {
    command: ctx.stdioCommand,
    args: [ctx.stdioScriptPath],
    env: {
      HI0_HUB_URL: ctx.hubUrl,
      HI0_USER: ctx.userId,
      ...(ctx.token ? { HI0_TOKEN: ctx.token } : {}),
    },
  };
}

function withHttpBearerHeader(
  base: Record<string, unknown>,
  token: string | undefined,
): Record<string, unknown> {
  if (!token) return base;
  return {
    ...base,
    headers: {
      Authorization: `Bearer ${token}`,
    },
  };
}

function resolveDshPatchPath(home: string, checkExists: (p: string) => boolean): string {
  const dshRoot = join(home, '.dsh');
  const profilesDir = join(dshRoot, 'profiles');
  const preferred = ['web', 'default', 'headless'];
  for (const name of preferred) {
    const candidate = join(profilesDir, name, 'cordis.patch.yml');
    if (checkExists(candidate)) return candidate;
  }
  if (checkExists(profilesDir)) {
    try {
      for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = join(profilesDir, entry.name, 'cordis.patch.yml');
        if (checkExists(candidate)) return candidate;
      }
    } catch {
      // Ignore unreadable directory
    }
  }
  return join(profilesDir, 'web', 'cordis.patch.yml');
}

const CLIENT_DEFS: readonly HostMcpClientDef[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['iTerm', 'Terminal'],
    resolveConfigPath: (home) => join(home, '.claude.json'),
    detectPaths: (home) => [
      join(home, '.claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      join(home, '.local', 'bin', 'claude'),
      ...winCliPaths(home, 'claude'),
    ],
    buildJsonEntry: ({ endpoint, token }) =>
      withHttpBearerHeader({ type: 'http', url: endpoint }, token),
    buildManualCommand: ({ endpoint, token }) =>
      token
        ? `claude mcp add --transport http --scope user --header "Authorization: Bearer ${token}" ${SERVER_KEY} "${endpoint}"`
        : `claude mcp add --transport http --scope user ${SERVER_KEY} "${endpoint}"`,
  },
  {
    id: 'codex',
    name: 'ChatGPT · Codex',
    transport: 'stdio',
    format: 'toml',
    openApps: ['ChatGPT', 'Codex', 'iTerm', 'Terminal'],
    winExecutables: (home) => [
      ...winProgramPaths(home, [
        'OpenAI\\ChatGPT\\ChatGPT.exe',
        'ChatGPT\\ChatGPT.exe',
        'Codex\\Codex.exe',
      ]),
      join(getLocalAppDataDir(home), 'Microsoft', 'WindowsApps', 'ChatGPT.exe'),
    ],
    winStorePackagePrefixes: ['OpenAI.ChatGPT-Desktop_'],
    resolveConfigPath: (home) => join(home, '.codex', 'config.toml'),
    detectPaths: (home) => [
      join(home, '.codex'),
      '/Applications/ChatGPT.app',
      '/Applications/Codex.app',
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      ...winProgramPaths(home, [
        'OpenAI\\ChatGPT\\ChatGPT.exe',
        'ChatGPT\\ChatGPT.exe',
        'Codex\\Codex.exe',
      ]),
      join(getLocalAppDataDir(home), 'Microsoft', 'WindowsApps', 'ChatGPT.exe'),
      ...winCliPaths(home, 'codex'),
    ],
    buildManualCommand: (ctx) =>
      upsertTomlStdioMcpServer('', SERVER_KEY, {
        command: ctx.stdioCommand,
        scriptPath: ctx.stdioScriptPath,
        hubUrl: ctx.hubUrl,
        userId: ctx.userId,
        token: ctx.token,
      }).trim(),
  },
  {
    id: 'cursor',
    name: 'Grok Build',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Grok Build', 'Cursor'],
    winExecutables: (home) => winProgramPaths(home, ['cursor\\Cursor.exe', 'Grok Build\\Grok Build.exe']),
    resolveConfigPath: (home) => join(home, '.cursor', 'mcp.json'),
    detectPaths: (home) => [
      join(home, '.cursor'),
      '/Applications/Grok Build.app',
      '/Applications/Cursor.app',
      ...winProgramPaths(home, ['cursor\\Cursor.exe', 'Grok Build\\Grok Build.exe']),
    ],
    buildJsonEntry: ({ endpoint }) => ({ url: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { url: endpoint } } }, null, 2),
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    transport: 'stdio',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Antigravity', 'Antigravity IDE'],
    winExecutables: (home) => winProgramPaths(home, ['Antigravity\\Antigravity.exe', 'Antigravity IDE\\Antigravity.exe']),
    resolveConfigPath: (home, checkExists) => {
      const v2 = join(home, '.gemini', 'config', 'mcp_config.json');
      const legacy = join(home, '.gemini', 'antigravity', 'mcp_config.json');
      if (checkExists(v2)) return v2;
      if (checkExists(legacy)) return legacy;
      return v2;
    },
    resolveAllConfigPaths: (home) => [
      join(home, '.gemini', 'config', 'mcp_config.json'),
      join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    ],
    detectPaths: (home) => [
      join(home, '.gemini', 'antigravity'),
      join(home, '.gemini', 'config', 'mcp_config.json'),
      '/Applications/Antigravity.app',
      '/Applications/Antigravity IDE.app',
      ...winProgramPaths(home, ['Antigravity\\Antigravity.exe', 'Antigravity IDE\\Antigravity.exe']),
    ],
    buildJsonEntry: (ctx) => stdioEntry(ctx),
    buildManualCommand: (ctx) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: stdioEntry(ctx) } }, null, 2),
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Windsurf'],
    winExecutables: (home) => winProgramPaths(home, ['Windsurf\\Windsurf.exe']),
    resolveConfigPath: (home) => join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    detectPaths: (home) => [
      join(home, '.codeium', 'windsurf'),
      '/Applications/Windsurf.app',
      ...winProgramPaths(home, ['Windsurf\\Windsurf.exe']),
    ],
    buildJsonEntry: ({ endpoint }) => ({ serverUrl: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { serverUrl: endpoint } } }, null, 2),
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    transport: 'stdio',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Claude'],
    winExecutables: (home) => winProgramPaths(home, ['AnthropicClaude\\claude.exe', 'Claude\\Claude.exe']),
    resolveConfigPath: (home) => join(getAppSupportDir(home), 'Claude', 'claude_desktop_config.json'),
    detectPaths: (home) => [
      join(getAppSupportDir(home), 'Claude'),
      '/Applications/Claude.app',
      ...winProgramPaths(home, ['AnthropicClaude\\claude.exe', 'Claude\\Claude.exe']),
    ],
    buildJsonEntry: (ctx) => stdioEntry(ctx),
    buildManualCommand: (ctx) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: stdioEntry(ctx) } }, null, 2),
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcp'],
    openApps: ['OpenCode', 'iTerm', 'Terminal'],
    resolveConfigPath: (home, checkExists) => {
      const dir = join(getXdgConfigDir(home), 'opencode');
      const jsonPath = join(dir, 'opencode.json');
      const jsoncPath = join(dir, 'opencode.jsonc');
      if (checkExists(jsonPath)) return jsonPath;
      if (checkExists(jsoncPath)) return jsoncPath;
      return jsonPath;
    },
    detectPaths: (home) => [
      join(getXdgConfigDir(home), 'opencode'),
      '/Applications/OpenCode.app',
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
      join(home, '.local', 'bin', 'opencode'),
      ...winCliPaths(home, 'opencode'),
    ],
    buildJsonEntry: ({ endpoint }) => ({ type: 'remote', url: endpoint, enabled: true }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcp: { [SERVER_KEY]: { type: 'remote', url: endpoint, enabled: true } } }, null, 2),
  },
  {
    id: 'openclaw',
    name: 'OpenClaw',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcp', 'servers'],
    altJsonKeyPaths: [['mcpServers']],
    openApps: ['OpenClaw', 'iTerm', 'Terminal'],
    resolveConfigPath: (home) => join(home, '.openclaw', 'openclaw.json'),
    detectPaths: (home) => [
      join(home, '.openclaw'),
      join(home, '.clawdbot'),
      join(home, '.moltbot'),
      '/Applications/OpenClaw.app',
      '/opt/homebrew/bin/openclaw',
      '/usr/local/bin/openclaw',
      ...winCliPaths(home, 'openclaw'),
    ],
    buildJsonEntry: ({ endpoint }) => ({ transport: 'streamable-http', url: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify(
        { mcp: { servers: { [SERVER_KEY]: { transport: 'streamable-http', url: endpoint } } } },
        null,
        2,
      ),
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['iTerm', 'Terminal'],
    resolveConfigPath: (home) => join(home, '.gemini', 'settings.json'),
    detectPaths: (home) => [
      join(home, '.gemini', 'settings.json'),
      '/opt/homebrew/bin/gemini',
      '/usr/local/bin/gemini',
      join(home, '.local', 'bin', 'gemini'),
      ...winCliPaths(home, 'gemini'),
    ],
    buildJsonEntry: ({ endpoint }) => ({ httpUrl: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { httpUrl: endpoint } } }, null, 2),
  },
  {
    id: 'kiro',
    name: 'Kiro',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Kiro', 'Terminal'],
    winExecutables: (home) => winProgramPaths(home, ['Kiro\\Kiro.exe']),
    resolveConfigPath: (home) => join(home, '.kiro', 'settings', 'mcp.json'),
    detectPaths: (home) => [
      join(home, '.kiro'),
      '/Applications/Kiro.app',
      '/opt/homebrew/bin/kiro-cli',
      ...winProgramPaths(home, ['Kiro\\Kiro.exe']),
      ...winCliPaths(home, 'kiro-cli'),
    ],
    buildJsonEntry: ({ endpoint }) => ({ url: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { url: endpoint } } }, null, 2),
  },
  {
    id: 'vscode',
    name: 'VS Code',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['servers'],
    openApps: ['Visual Studio Code'],
    winExecutables: (home) => winProgramPaths(home, ['Microsoft VS Code\\Code.exe']),
    resolveConfigPath: (home) => join(getAppSupportDir(home), 'Code', 'User', 'mcp.json'),
    detectPaths: (home) => [
      join(getAppSupportDir(home), 'Code', 'User', 'settings.json'),
      '/Applications/Visual Studio Code.app',
      ...winProgramPaths(home, ['Microsoft VS Code\\Code.exe']),
    ],
    buildJsonEntry: ({ endpoint }) => ({ type: 'http', url: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ servers: { [SERVER_KEY]: { type: 'http', url: endpoint } } }, null, 2),
  },
  {
    id: 'cline',
    name: 'Cline',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Visual Studio Code', 'Terminal'],
    resolveConfigPath: (home, checkExists) => {
      const cliCfg = join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json');
      const extDir = join(getAppSupportDir(home), 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev');
      const extCfg = join(extDir, 'settings', 'cline_mcp_settings.json');
      if (checkExists(cliCfg) || checkExists(join(home, '.cline'))) return cliCfg;
      if (checkExists(extCfg) || checkExists(extDir)) return extCfg;
      return cliCfg;
    },
    detectPaths: (home) => [
      join(home, '.cline'),
      join(getAppSupportDir(home), 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev'),
    ],
    buildJsonEntry: ({ endpoint }) => ({ type: 'streamableHttp', url: endpoint, disabled: false }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify(
        { mcpServers: { [SERVER_KEY]: { type: 'streamableHttp', url: endpoint, disabled: false } } },
        null,
        2,
      ),
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['iTerm', 'Terminal'],
    resolveConfigPath: (home, checkExists) => {
      const modern = join(home, '.kimi-code', 'mcp.json');
      const alt = join(home, '.kimi', 'mcp.json');
      if (checkExists(modern) || checkExists(join(home, '.kimi-code'))) return modern;
      if (checkExists(alt) || checkExists(join(home, '.kimi'))) return alt;
      return modern;
    },
    detectPaths: (home) => [
      join(home, '.kimi-code'),
      join(home, '.kimi'),
      '/opt/homebrew/bin/kimi',
      '/usr/local/bin/kimi',
      join(home, '.local', 'bin', 'kimi'),
      ...winCliPaths(home, 'kimi'),
    ],
    buildJsonEntry: ({ endpoint }) => ({ transport: 'http', url: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { transport: 'http', url: endpoint } } }, null, 2),
  },
  {
    id: 'trae',
    name: 'Trae',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Trae', 'Trae CN'],
    winExecutables: (home) => winProgramPaths(home, ['Trae\\Trae.exe', 'Trae CN\\Trae CN.exe']),
    resolveConfigPath: (home, checkExists) => {
      const appSupport = getAppSupportDir(home);
      const intlUser = join(appSupport, 'Trae', 'User', 'mcp.json');
      const cnUser = join(appSupport, 'Trae CN', 'User', 'mcp.json');
      const dotTrae = join(home, '.trae', 'mcp.json');
      if (checkExists(intlUser) || checkExists(join(appSupport, 'Trae'))) return intlUser;
      if (checkExists(cnUser) || checkExists(join(appSupport, 'Trae CN'))) return cnUser;
      if (checkExists(dotTrae)) return dotTrae;
      return process.platform === 'darwin' || process.platform === 'win32' ? intlUser : dotTrae;
    },
    detectPaths: (home) => {
      const appSupport = getAppSupportDir(home);
      return [
        join(home, '.trae'),
        join(home, '.trae-cn'),
        join(appSupport, 'Trae'),
        join(appSupport, 'Trae CN'),
        '/Applications/Trae.app',
        '/Applications/Trae CN.app',
        ...winProgramPaths(home, ['Trae\\Trae.exe', 'Trae CN\\Trae CN.exe']),
      ];
    },
    buildJsonEntry: ({ endpoint }) => ({ url: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { url: endpoint } } }, null, 2),
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['WorkBuddy', 'WorkBuddy AI'],
    winExecutables: (home) => winProgramPaths(home, ['WorkBuddy\\WorkBuddy.exe']),
    resolveConfigPath: (home) => join(home, '.workbuddy', 'mcp.json'),
    detectPaths: (home) => [
      join(home, '.workbuddy'),
      '/Applications/WorkBuddy.app',
      '/Applications/WorkBuddy AI.app',
      ...winProgramPaths(home, ['WorkBuddy\\WorkBuddy.exe']),
    ],
    buildJsonEntry: ({ endpoint }) => ({ type: 'http', url: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { type: 'http', url: endpoint } } }, null, 2),
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['CodeBuddy', 'CodeBuddy IDE', 'iTerm', 'Terminal'],
    winExecutables: (home) => winProgramPaths(home, ['CodeBuddy\\CodeBuddy.exe', 'CodeBuddy IDE\\CodeBuddy.exe']),
    resolveConfigPath: (home, checkExists) => {
      const dotMcp = join(home, '.codebuddy', '.mcp.json');
      const plainMcp = join(home, '.codebuddy', 'mcp.json');
      if (checkExists(dotMcp)) return dotMcp;
      if (checkExists(plainMcp)) return plainMcp;
      return dotMcp;
    },
    detectPaths: (home) => [
      join(home, '.codebuddy'),
      '/Applications/CodeBuddy.app',
      '/Applications/CodeBuddy IDE.app',
      '/opt/homebrew/bin/codebuddy',
      '/usr/local/bin/codebuddy',
      ...winProgramPaths(home, ['CodeBuddy\\CodeBuddy.exe', 'CodeBuddy IDE\\CodeBuddy.exe']),
      ...winCliPaths(home, 'codebuddy'),
    ],
    buildJsonEntry: ({ endpoint }) => ({ type: 'http', url: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { type: 'http', url: endpoint } } }, null, 2),
  },
  {
    id: 'qoder',
    name: 'Qoder',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Qoder', 'Qoder CN', 'iTerm', 'Terminal'],
    winExecutables: (home) => winProgramPaths(home, ['Qoder\\Qoder.exe', 'Qoder CN\\Qoder CN.exe']),
    resolveConfigPath: (home, checkExists) => {
      const intl = join(home, '.qoder', 'settings.json');
      const cn = join(home, '.qoder-cn', 'settings.json');
      if (checkExists(intl) || checkExists(join(home, '.qoder'))) return intl;
      if (checkExists(cn) || checkExists(join(home, '.qoder-cn'))) return cn;
      return intl;
    },
    detectPaths: (home) => [
      join(home, '.qoder'),
      join(home, '.qoder-cn'),
      join(home, '.lingma'),
      join(getAppSupportDir(home), 'Qoder'),
      '/Applications/Qoder.app',
      '/Applications/Qoder CN.app',
      '/opt/homebrew/bin/qodercli',
      ...winProgramPaths(home, ['Qoder\\Qoder.exe', 'Qoder CN\\Qoder CN.exe']),
      ...winCliPaths(home, 'qodercli'),
    ],
    buildJsonEntry: ({ endpoint }) => ({ type: 'http', url: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { type: 'http', url: endpoint } } }, null, 2),
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['iTerm', 'Terminal'],
    resolveConfigPath: (home) => join(home, '.qwen', 'settings.json'),
    detectPaths: (home) => [
      join(home, '.qwen'),
      '/opt/homebrew/bin/qwen',
      '/usr/local/bin/qwen',
      join(home, '.local', 'bin', 'qwen'),
      ...winCliPaths(home, 'qwen'),
    ],
    buildJsonEntry: ({ endpoint }) => ({ httpUrl: endpoint }),
    buildManualCommand: ({ endpoint }) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: { httpUrl: endpoint } } }, null, 2),
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    transport: 'stdio',
    format: 'dsh-yaml',
    openApps: ['DeepSeek Harness', 'iTerm', 'Terminal'],
    resolveConfigPath: (home, checkExists) => resolveDshPatchPath(home, checkExists),
    detectPaths: (home) => [
      join(home, '.dsh'),
      '/Applications/DeepSeek Harness.app',
      '/opt/homebrew/bin/dsh',
      '/usr/local/bin/dsh',
      join(home, '.local', 'bin', 'dsh'),
      ...winCliPaths(home, 'dsh'),
    ],
    buildManualCommand: ({ stdioCommand, stdioScriptPath, hubUrl, userId, token }) =>
      upsertDshCordisMcpServer('', {
        command: stdioCommand,
        scriptPath: stdioScriptPath,
        hubUrl,
        userId,
        token,
      }).trim(),
  },
];

const CLIENT_DEF_MAP = new Map<HostMcpClientId, HostMcpClientDef>(
  CLIENT_DEFS.map((d) => [d.id, d]),
);

export function getHostMcpOpenApps(id: HostMcpClientId): readonly string[] {
  return CLIENT_DEF_MAP.get(id)?.openApps ?? ['Terminal'];
}

export function getHostMcpWinExecutables(id: HostMcpClientId, homeDir?: string): readonly string[] {
  const def = CLIENT_DEF_MAP.get(id);
  if (!def?.winExecutables) return [];
  return def.winExecutables(homeDir ?? homedir());
}

export function getHostMcpWinStorePackagePrefixes(id: HostMcpClientId): readonly string[] {
  return CLIENT_DEF_MAP.get(id)?.winStorePackagePrefixes ?? [];
}

/**
 * Detect Microsoft Store / MSIX desktop installs (e.g. `OpenAI.ChatGPT-Desktop_<publisherId>`)
 * via `%LOCALAPPDATA%\Packages` without requiring elevated read access to `WindowsApps`.
 */
export function findWinStorePackageFamilyName(
  homeDir: string,
  prefixes: readonly string[],
  checkExists: (p: string) => boolean = existsSync,
): string | null {
  if (prefixes.length === 0) return null;
  const packagesDir = join(getLocalAppDataDir(homeDir), 'Packages');
  if (!checkExists(packagesDir)) return null;
  const lowerPrefixes = prefixes.map((p) => p.toLowerCase());
  try {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (lowerPrefixes.some((prefix) => lower.startsWith(prefix))) {
        if (checkExists(join(packagesDir, entry.name))) {
          return entry.name;
        }
      }
    }
  } catch {
    // Ignore unreadable Packages directory
  }
  return null;
}

export class HostMcpRegistry {
  private readonly home: string;
  private readonly hubUrl: string;
  private readonly stdioCommand: string;
  private readonly stdioScriptPath: string;
  private readonly checkExists: (p: string) => boolean;
  private readonly getClientToken?: (userId: HostMcpClientId) => string | undefined;

  constructor(options: HostMcpManagerOptions) {
    this.home = options.homeDir ?? homedir();
    this.hubUrl = options.hubUrl.replace(/\/+$/, '');
    this.stdioCommand = options.stdioCommand;
    this.stdioScriptPath = options.stdioScriptPath;
    this.checkExists = options.pathExists ?? ((p) => existsSync(p));
    this.getClientToken = options.getClientToken;
  }

  private endpointFor(userId: string): string {
    return `${this.hubUrl}/mcp?user=${encodeURIComponent(userId)}`;
  }

  private defFor(id: HostMcpClientId): HostMcpClientDef {
    const def = CLIENT_DEF_MAP.get(id);
    if (!def) {
      throw new Error(`Unknown host MCP client: ${id}`);
    }
    return def;
  }

  private buildCtx(id: HostMcpClientId, tokenOverride?: string): BuildEntryContext {
    const resolvedToken = (tokenOverride ?? this.getClientToken?.(id) ?? '').trim() || undefined;
    return {
      endpoint: this.endpointFor(id),
      hubUrl: this.hubUrl,
      stdioCommand: this.stdioCommand,
      stdioScriptPath: this.stdioScriptPath,
      userId: id,
      ...(resolvedToken ? { token: resolvedToken } : {}),
    };
  }

  private configPathFor(id: HostMcpClientId): string {
    return this.defFor(id).resolveConfigPath(this.home, this.checkExists);
  }

  private allConfigPathsFor(id: HostMcpClientId): string[] {
    const def = this.defFor(id);
    const primary = this.configPathFor(id);
    const extras = def.resolveAllConfigPaths ? def.resolveAllConfigPaths(this.home) : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of [primary, ...extras]) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }

  private isDetected(id: HostMcpClientId): boolean {
    const cfg = this.configPathFor(id);
    if (this.checkExists(cfg)) return true;
    const def = this.defFor(id);
    if (def.detectPaths(this.home).some((p) => this.checkExists(p))) return true;
    if (def.winStorePackagePrefixes && def.winStorePackagePrefixes.length > 0) {
      return Boolean(
        findWinStorePackageFamilyName(this.home, def.winStorePackagePrefixes, this.checkExists),
      );
    }
    return false;
  }

  private needsTransportUpgrade(id: HostMcpClientId): boolean {
    const def = this.defFor(id);
    if (def.format !== 'toml' || def.transport !== 'stdio') return false;
    const cfg = this.configPathFor(id);
    if (!existsSync(cfg)) return false;
    try {
      const info = inspectTomlMcpServer(readFileSync(cfg, 'utf8'), LEGACY_SERVER_KEYS);
      return info.present && info.hasUrl && !info.hasCommand;
    } catch {
      return false;
    }
  }

  hasAnyInstalledEntry(id: HostMcpClientId): boolean {
    const def = this.defFor(id);
    const paths = this.allConfigPathsFor(id);
    for (const cfg of paths) {
      if (!existsSync(cfg)) continue;
      if (def.format === 'toml') {
        try {
          if (hasTomlMcpServer(readFileSync(cfg, 'utf8'), LEGACY_SERVER_KEYS)) return true;
        } catch {
          // Ignore unreadable config
        }
      } else if (def.format === 'dsh-yaml') {
        try {
          if (hasDshCordisMcpServer(readFileSync(cfg, 'utf8'))) return true;
        } catch {
          // Ignore unreadable config
        }
      } else {
        const keyPaths: Array<readonly string[]> = [];
        if (def.jsonKeyPath) keyPaths.push(def.jsonKeyPath);
        if (def.altJsonKeyPaths) keyPaths.push(...def.altJsonKeyPaths);
        if (hasJsonMcpServerAt(cfg, keyPaths)) return true;
      }
    }
    return false;
  }

  private isConnected(id: HostMcpClientId): boolean {
    const def = this.defFor(id);
    const paths = this.allConfigPathsFor(id);
    for (const cfg of paths) {
      if (!existsSync(cfg)) continue;
      if (def.format === 'toml') {
        try {
          const info = inspectTomlMcpServer(readFileSync(cfg, 'utf8'), LEGACY_SERVER_KEYS);
          if (!info.present) continue;
          if (def.transport === 'stdio') {
            // Treat legacy v0.2.2 HTTP `url = ...` Codex entries as needing upgrade/reconnect
            if (info.hasCommand && !info.hasUrl) return true;
            continue;
          }
          return true;
        } catch {
          continue;
        }
      }
      if (def.format === 'dsh-yaml') {
        try {
          if (hasDshCordisMcpServer(readFileSync(cfg, 'utf8'))) return true;
        } catch {
          continue;
        }
      } else {
        const keyPaths: Array<readonly string[]> = [];
        if (def.jsonKeyPath) keyPaths.push(def.jsonKeyPath);
        if (def.altJsonKeyPaths) keyPaths.push(...def.altJsonKeyPaths);
        if (hasJsonMcpServerAt(cfg, keyPaths)) return true;
      }
    }
    return false;
  }

  migrateLegacyClients(): HostMcpClientId[] {
    const migrated: HostMcpClientId[] = [];
    for (const def of CLIENT_DEFS) {
      if (this.needsTransportUpgrade(def.id)) {
        this.install(def.id);
        migrated.push(def.id);
      }
    }
    return migrated;
  }

  listClients(): HostMcpClientStatus[] {
    return CLIENT_DEFS.map((d) => {
      const ctx = this.buildCtx(d.id);
      const needsUpgrade = this.needsTransportUpgrade(d.id);
      return {
        id: d.id,
        name: d.name,
        userId: d.id,
        transport: d.transport,
        detected: this.isDetected(d.id),
        connected: this.isConnected(d.id),
        ...(needsUpgrade ? { needsUpgrade: true } : {}),
        serverName: SERVER_KEY,
        configPath: this.configPathFor(d.id),
        endpoint: ctx.endpoint,
        manualCommand: d.buildManualCommand(ctx),
      };
    });
  }

  getClient(id: string): HostMcpClientStatus | null {
    if (!isHostMcpClientId(id)) return null;
    const d = this.defFor(id);
    const ctx = this.buildCtx(id);
    const needsUpgrade = this.needsTransportUpgrade(d.id);
    return {
      id: d.id,
      name: d.name,
      userId: d.id,
      transport: d.transport,
      detected: this.isDetected(d.id),
      connected: this.isConnected(d.id),
      ...(needsUpgrade ? { needsUpgrade: true } : {}),
      serverName: SERVER_KEY,
      configPath: this.configPathFor(d.id),
      endpoint: ctx.endpoint,
      manualCommand: d.buildManualCommand(ctx),
    };
  }

  install(
    id: HostMcpClientId,
    options?: { token?: string },
  ): { ok: true; client: HostMcpClientStatus } {
    const def = this.defFor(id);
    const cfg = this.configPathFor(id);
    const ctx = this.buildCtx(id, options?.token);
    ensureBackupOnce(cfg);

    if (def.format === 'toml') {
      const prev = existsSync(cfg) ? readFileSync(cfg, 'utf8') : '';
      const next =
        def.transport === 'stdio'
          ? upsertTomlStdioMcpServer(prev, SERVER_KEY, {
              command: ctx.stdioCommand,
              scriptPath: ctx.stdioScriptPath,
              hubUrl: ctx.hubUrl,
              userId: ctx.userId,
              token: ctx.token,
            })
          : upsertTomlHttpMcpServer(prev, SERVER_KEY, ctx.endpoint, ctx.token);
      writeFileAtomic(cfg, next);
    } else if (def.format === 'dsh-yaml') {
      const prev = existsSync(cfg) ? readFileSync(cfg, 'utf8') : '';
      const next = upsertDshCordisMcpServer(prev, {
        command: ctx.stdioCommand,
        scriptPath: ctx.stdioScriptPath,
        hubUrl: ctx.hubUrl,
        userId: ctx.userId,
        token: ctx.token,
      });
      writeFileAtomic(cfg, next);
    } else {
      const obj = readJsonObject(cfg);
      const keyPath = def.jsonKeyPath ?? ['mcpServers'];
      const rawEntry = def.buildJsonEntry ? def.buildJsonEntry(ctx) : { url: ctx.endpoint };
      const entry =
        def.transport === 'http' ? withHttpBearerHeader(rawEntry, ctx.token) : rawEntry;
      setNestedServerEntry(obj, keyPath, entry);
      writeFileAtomic(cfg, `${JSON.stringify(obj, null, 2)}\n`);

      // Clean stale hi0 entries from any alternate config paths (e.g. legacy Antigravity v1 when v2 is active)
      const keyPaths: Array<readonly string[]> = [];
      if (def.jsonKeyPath) keyPaths.push(def.jsonKeyPath);
      if (def.altJsonKeyPaths) keyPaths.push(...def.altJsonKeyPaths);
      for (const altCfg of this.allConfigPathsFor(id)) {
        if (altCfg === cfg || !existsSync(altCfg)) continue;
        try {
          const altObj = readJsonObject(altCfg);
          if (deleteNestedServerEntry(altObj, keyPaths)) {
            ensureBackupOnce(altCfg);
            writeFileAtomic(altCfg, `${JSON.stringify(altObj, null, 2)}\n`);
          }
        } catch {
          // Non-fatal if alternate legacy file is corrupt/unreadable
        }
      }
    }

    return { ok: true, client: this.getClient(id)! };
  }

  uninstall(id: HostMcpClientId): { ok: true; client: HostMcpClientStatus } {
    const def = this.defFor(id);
    for (const cfg of this.allConfigPathsFor(id)) {
      if (!existsSync(cfg)) continue;
      ensureBackupOnce(cfg);
      if (def.format === 'toml') {
        const prev = readFileSync(cfg, 'utf8');
        const next = removeTomlMcpServer(prev, LEGACY_SERVER_KEYS);
        writeFileAtomic(cfg, next);
      } else if (def.format === 'dsh-yaml') {
        const prev = readFileSync(cfg, 'utf8');
        const next = removeDshCordisMcpServer(prev);
        writeFileAtomic(cfg, next);
      } else {
        const obj = readJsonObject(cfg);
        const keyPaths: Array<readonly string[]> = [];
        if (def.jsonKeyPath) keyPaths.push(def.jsonKeyPath);
        if (def.altJsonKeyPaths) keyPaths.push(...def.altJsonKeyPaths);
        if (deleteNestedServerEntry(obj, keyPaths)) {
          writeFileAtomic(cfg, `${JSON.stringify(obj, null, 2)}\n`);
        }
      }
    }
    return { ok: true, client: this.getClient(id)! };
  }
}

export function isHostMcpClientId(value: string): value is HostMcpClientId {
  return HOST_MCP_CLIENT_ID_SET.has(value);
}
