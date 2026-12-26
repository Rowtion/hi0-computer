import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DEFAULT_HI0_HUB_PORT } from '@hi0/protocol';
import { getAppSupportDir } from './platform.js';

export const HOST_MCP_CLIENT_IDS = [
  'antigravity',
  'codex',
  'claude-desktop',
  'cursor',
  'claude-code',
  'gemini-cli',
  'windsurf',
  'vscode',
  'opencode',
  'zed',
  'cline',
  'copilot-cli',
  'goose',
  'kiro',
] as const;

export type HostMcpClientId = (typeof HOST_MCP_CLIENT_IDS)[number];

export interface HostMcpClientStatus {
  id: HostMcpClientId;
  name: string;
  userId: string;
  transport: 'http' | 'stdio';
  detected: boolean;
  /** True when the local client config file has a valid hi0 MCP entry matching this Hub. */
  configured: boolean;
  /** Backward-compatible alias for `configured` (local config file installed). */
  connected: boolean;
  /** True when the Hub has recorded a live MCP handshake (`lastSeenAt` present) for this client user. */
  liveHandshake?: boolean;
  /** Epoch ms timestamp of the last live MCP request from this client user, or null if none yet. */
  lastSeenAt?: number | null;
  /** True when an existing config entry points to a legacy transport or mismatched Hub port/URL and needs update. */
  needsUpgrade?: boolean;
  /** Existing Hub URL recorded in the client config when it differs from the running Hub. */
  configuredHubUrl?: string;
  serverName: string;
  configPath: string;
  endpoint: string;
  manualCommand: string;
}

export interface HostMcpManagerOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  hubUrl: string;
  stdioCommand: string;
  stdioScriptPath: string;
  pathExists?: (p: string) => boolean;
  /** Optional provider returning the per-client Bearer token for a given client/user id. */
  getClientToken?: (userId: HostMcpClientId) => string | undefined;
  /** Optional provider returning the last live MCP handshake timestamp for a given client/user id. */
  getClientLastSeenAt?: (userId: HostMcpClientId) => number | null | undefined;
  /** Optional TTL in ms for caching client binary / Windows Store detection results (default: 10_000). */
  detectionCacheTtlMs?: number;
}

const SERVER_KEY = 'hi0';
const LEGACY_SERVER_KEYS = ['hi0', 'hi0-runtime'];
const HOST_MCP_CLIENT_ID_SET = new Set<string>(HOST_MCP_CLIENT_IDS);
const DEFAULT_DETECTION_CACHE_TTL_MS = 10_000;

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

function winProgramPaths(
  home: string,
  relPaths: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const localAppData = getLocalAppDataDir(home);
  const programFiles =
    platform === 'win32' ? process.env.ProgramFiles || 'C:\\Program Files' : '';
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

function getXdgConfigDir(home: string): string {
  const isDefaultHome = home === homedir();
  return (isDefaultHome && process.env.XDG_CONFIG_HOME) || join(home, '.config');
}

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

function parseTomlStringValue(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  const quote = trimmed[0];
  if (quote === '"') {
    let out = '';
    let escape = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (escape) {
        if (ch === 'n') out += '\n';
        else if (ch === 'r') out += '\r';
        else if (ch === 't') out += '\t';
        else out += ch;
        escape = false;
        continue;
      }
      if (ch === '\\') {
        escape = true;
        continue;
      }
      if (ch === '"') {
        return out;
      }
      out += ch;
    }
    return undefined;
  }
  if (quote === "'") {
    const end = trimmed.indexOf("'", 1);
    return end > 0 ? trimmed.slice(1, end) : undefined;
  }
  const commentIdx = trimmed.indexOf('#');
  const bare = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
  return bare || undefined;
}

function extractBearerHeaderToken(rawHeader: string | undefined): string | undefined {
  if (!rawHeader) return undefined;
  const m = rawHeader.trim().match(/^Bearer\s+(.+)$/i);
  const tok = m?.[1]?.trim();
  return tok || undefined;
}

export function inspectTomlMcpServer(
  content: string,
  serverNames: readonly string[],
): {
  present: boolean;
  hasCommand: boolean;
  hasUrl: boolean;
  command?: string;
  scriptPath?: string;
  url?: string;
  hubUrl?: string;
  token?: string;
} {
  const lines = content.split(/\r?\n/);
  const headerRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  const targets = new Set(serverNames.map((n) => n.toLowerCase()));
  let present = false;
  let hasCommand = false;
  let hasUrl = false;
  let command: string | undefined;
  let scriptPath: string | undefined;
  let url: string | undefined;
  let hubUrl: string | undefined;
  let token: string | undefined;
  let section: 'none' | 'main' | 'env' | 'headers' = 'none';

  for (const line of lines) {
    const headerMatch = line.match(headerRe);
    if (headerMatch) {
      const segs = parseTomlTableHeaderSegments(headerMatch[1]).map((s) => s.toLowerCase());
      if (segs.length === 2 && segs[0] === 'mcp_servers' && targets.has(segs[1])) {
        present = true;
        section = 'main';
      } else if (
        segs.length === 3 &&
        segs[0] === 'mcp_servers' &&
        targets.has(segs[1]) &&
        segs[2] === 'env'
      ) {
        section = 'env';
      } else if (
        segs.length === 3 &&
        segs[0] === 'mcp_servers' &&
        targets.has(segs[1]) &&
        segs[2] === 'http_headers'
      ) {
        section = 'headers';
      } else {
        section = 'none';
      }
      continue;
    }
    if (section === 'none') continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const rawKey = trimmed.slice(0, eqIdx).trim().replace(/^['"]|['"]$/g, '');
    const keyLower = rawKey.toLowerCase();
    const rawRhs = trimmed.slice(eqIdx + 1);
    const val = parseTomlStringValue(rawRhs);
    if (section === 'main') {
      if (keyLower === 'command') {
        hasCommand = true;
        if (val) command = val;
      } else if (keyLower === 'args') {
        const trimmedArr = rawRhs.trim();
        if (trimmedArr.startsWith('[')) {
          const firstArg = parseTomlStringValue(trimmedArr.slice(1));
          if (firstArg) scriptPath = firstArg;
        }
      } else if (keyLower === 'url') {
        hasUrl = true;
        if (val) url = val;
      }
    } else if (section === 'env') {
      if (keyLower === 'hi0_hub_url' && val) hubUrl = val;
      else if (keyLower === 'hi0_token' && val) token = val;
    } else if (section === 'headers') {
      if (keyLower === 'authorization' && val) {
        token = token ?? extractBearerHeaderToken(val);
      }
    }
  }

  return {
    present,
    hasCommand,
    hasUrl,
    ...(command ? { command } : {}),
    ...(scriptPath ? { scriptPath } : {}),
    ...(url ? { url } : {}),
    ...(hubUrl ? { hubUrl } : {}),
    ...(token ? { token } : {}),
  };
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
    lines.push(
      '',
      `[mcp_servers.${serverName}.http_headers]`,
      `Authorization = ${JSON.stringify(`Bearer ${token}`)}`,
    );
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

function getYamlLineIndent(line: string): number {
  let indent = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') indent += 1;
    else if (ch === '\t') indent += 2;
    else break;
  }
  return indent;
}

function parseYamlScalarValue(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  const quote = trimmed[0];
  if (quote === '"') {
    let out = '';
    let escape = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (escape) {
        if (ch === 'n') out += '\n';
        else if (ch === 'r') out += '\r';
        else if (ch === 't') out += '\t';
        else out += ch;
        escape = false;
        continue;
      }
      if (ch === '\\') {
        escape = true;
        continue;
      }
      if (ch === '"') {
        return out;
      }
      out += ch;
    }
    return undefined;
  }
  if (quote === "'") {
    let out = '';
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i += 1;
          continue;
        }
        return out;
      }
      out += ch;
    }
    return undefined;
  }
  const commentMatch = trimmed.match(/\s+#/);
  const bare = (commentMatch && commentMatch.index !== undefined
    ? trimmed.slice(0, commentMatch.index)
    : trimmed
  ).trim();
  if (!bare || bare === 'null' || bare === '~') return undefined;
  return bare;
}

function parseYamlMappingLine(
  line: string,
): { indent: number; key: string; rawValue: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed === '-' || trimmed.startsWith('- ')) {
    return null;
  }
  const match = line.match(/^([ \t]*)("(?:\\.|[^"])*"|'[^']*'|[^#:\s][^:]*?)\s*:(.*)$/);
  if (!match) return null;
  const indent = getYamlLineIndent(match[1]);
  const rawKey = match[2].trim();
  const key =
    (rawKey.startsWith('"') && rawKey.endsWith('"')) ||
    (rawKey.startsWith("'") && rawKey.endsWith("'"))
      ? rawKey.slice(1, -1)
      : rawKey;
  if (!key) return null;
  return { indent, key, rawValue: match[3] };
}

/**
 * Surgically remove `extensions.<name>` blocks from a Goose YAML config while preserving
 * all comments, unrelated top-level keys, and sibling extensions byte-for-byte.
 */
export function removeYamlMcpServer(content: string, serverNames: readonly string[]): string {
  const lines = content.split(/\r?\n/);
  const targets = new Set(serverNames.map((n) => n.toLowerCase()));
  const out: string[] = [];

  let inExtensions = false;
  let extensionsHeaderOutIdx = -1;
  let extensionsHadRemainingChild = false;
  let extensionsRemovedAny = false;
  let extChildIndent: number | null = null;
  let skipping = false;
  let skipIndent = 0;

  const finalizeExtensions = () => {
    if (
      inExtensions &&
      extensionsRemovedAny &&
      !extensionsHadRemainingChild &&
      extensionsHeaderOutIdx >= 0 &&
      extensionsHeaderOutIdx < out.length
    ) {
      out.splice(extensionsHeaderOutIdx, 1);
    }
    inExtensions = false;
    extensionsHeaderOutIdx = -1;
    extensionsHadRemainingChild = false;
    extensionsRemovedAny = false;
    extChildIndent = null;
    skipping = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const isBlank = trimmed.length === 0;
    const isComment = trimmed.startsWith('#');
    const lineIndent = getYamlLineIndent(line);

    if (skipping) {
      if (isBlank) {
        continue;
      }
      if (lineIndent > skipIndent) {
        continue;
      }
      skipping = false;
    }

    if (!isBlank && !isComment && lineIndent === 0) {
      finalizeExtensions();
      const mapping = parseYamlMappingLine(line);
      if (mapping && mapping.key.toLowerCase() === 'extensions') {
        inExtensions = true;
        extensionsHeaderOutIdx = out.length;
      }
      out.push(line);
      continue;
    }

    if (inExtensions) {
      if (!isBlank && !isComment) {
        const mapping = parseYamlMappingLine(line);
        if (mapping) {
          if (extChildIndent === null) {
            extChildIndent = mapping.indent;
          }
          if (mapping.indent === extChildIndent && targets.has(mapping.key.toLowerCase())) {
            skipping = true;
            skipIndent = mapping.indent;
            extensionsRemovedAny = true;
            continue;
          }
        }
        extensionsHadRemainingChild = true;
      }
      out.push(line);
      continue;
    }

    out.push(line);
  }

  finalizeExtensions();
  const joined = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return joined ? `${joined}\n` : '';
}

export function inspectYamlMcpServer(
  content: string,
  serverNames: readonly string[],
): {
  present: boolean;
  hasCommand: boolean;
  hasUrl: boolean;
  command?: string;
  scriptPath?: string;
  url?: string;
  hubUrl?: string;
  token?: string;
} {
  const lines = content.split(/\r?\n/);
  const targets = new Set(serverNames.map((n) => n.toLowerCase()));
  let present = false;
  let hasCommand = false;
  let hasUrl = false;
  let command: string | undefined;
  let scriptPath: string | undefined;
  let url: string | undefined;
  let hubUrl: string | undefined;
  let token: string | undefined;

  let inExtensions = false;
  let extChildIndent: number | null = null;
  let inTarget = false;
  let targetIndent = 0;
  let propIndent: number | null = null;
  let subSection: 'none' | 'headers' | 'env' | 'args' = 'none';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const lineIndent = getYamlLineIndent(line);

    if (lineIndent === 0) {
      const mapping = parseYamlMappingLine(line);
      inExtensions = Boolean(mapping && mapping.key.toLowerCase() === 'extensions');
      extChildIndent = null;
      inTarget = false;
      propIndent = null;
      subSection = 'none';
      continue;
    }

    if (!inExtensions) continue;

    if (inTarget && lineIndent <= targetIndent) {
      inTarget = false;
      propIndent = null;
      subSection = 'none';
    }

    if (!inTarget) {
      const mapping = parseYamlMappingLine(line);
      if (!mapping) continue;
      if (extChildIndent === null) {
        extChildIndent = mapping.indent;
      }
      if (mapping.indent === extChildIndent && targets.has(mapping.key.toLowerCase())) {
        present = true;
        inTarget = true;
        targetIndent = mapping.indent;
        propIndent = null;
        subSection = 'none';
      }
      continue;
    }

    if (propIndent === null) {
      propIndent = lineIndent;
    }

    if (lineIndent === propIndent) {
      subSection = 'none';
      const mapping = parseYamlMappingLine(line);
      if (!mapping) continue;
      const keyLower = mapping.key.toLowerCase();
      const val = parseYamlScalarValue(mapping.rawValue);
      if (keyLower === 'uri' || keyLower === 'url') {
        hasUrl = true;
        if (val) url = val;
      } else if (keyLower === 'cmd' || keyLower === 'command') {
        hasCommand = true;
        if (val) command = val;
      } else if (keyLower === 'args') {
        const trimmedVal = mapping.rawValue.trim();
        if (trimmedVal.startsWith('[')) {
          const firstArg = parseYamlScalarValue(trimmedVal.slice(1).split(',')[0] ?? '');
          if (firstArg) scriptPath = firstArg;
        } else {
          subSection = 'args';
        }
      } else if (keyLower === 'headers') {
        subSection = 'headers';
      } else if (keyLower === 'env' || keyLower === 'envs') {
        subSection = 'env';
      }
      continue;
    }

    if (lineIndent > propIndent) {
      if (subSection === 'args') {
        if (!scriptPath && trimmed.startsWith('- ')) {
          const arg = parseYamlScalarValue(trimmed.slice(2));
          if (arg) scriptPath = arg;
        }
        continue;
      }
      const mapping = parseYamlMappingLine(line);
      if (!mapping) continue;
      const keyLower = mapping.key.toLowerCase();
      const val = parseYamlScalarValue(mapping.rawValue);
      if (subSection === 'headers') {
        if (keyLower === 'authorization' && val) {
          token = token ?? extractBearerHeaderToken(val);
        }
      } else if (subSection === 'env') {
        if (keyLower === 'hi0_hub_url' && val) hubUrl = val;
        else if (keyLower === 'hi0_token' && val) token = val;
      }
    }
  }

  return {
    present,
    hasCommand,
    hasUrl,
    ...(command ? { command } : {}),
    ...(scriptPath ? { scriptPath } : {}),
    ...(url ? { url } : {}),
    ...(hubUrl ? { hubUrl } : {}),
    ...(token ? { token } : {}),
  };
}

export function upsertYamlMcpServer(
  content: string,
  serverName: string,
  opts: { url: string; token?: string },
): string {
  const cleaned = removeYamlMcpServer(content, LEGACY_SERVER_KEYS);
  const buildEntryLines = (indentUnit: string): string[] => {
    const ind1 = indentUnit;
    const ind2 = `${indentUnit}${indentUnit}`;
    const ind3 = `${indentUnit}${indentUnit}${indentUnit}`;
    const entryLines = [
      `${ind1}${serverName}:`,
      `${ind2}name: ${serverName}`,
      `${ind2}type: streamable_http`,
      `${ind2}uri: ${JSON.stringify(opts.url)}`,
      `${ind2}enabled: true`,
    ];
    if (opts.token) {
      entryLines.push(
        `${ind2}headers:`,
        `${ind3}Authorization: ${JSON.stringify(`Bearer ${opts.token}`)}`,
      );
    }
    return entryLines;
  };

  if (!cleaned.trim()) {
    return `${['extensions:', ...buildEntryLines('  ')].join('\n')}\n`;
  }

  const lines = cleaned.replace(/\n$/, '').split(/\r?\n/);
  let extIdx = -1;
  let extRawValue = '';
  for (let i = 0; i < lines.length; i += 1) {
    const mapping = parseYamlMappingLine(lines[i]);
    if (mapping && mapping.indent === 0 && mapping.key.toLowerCase() === 'extensions') {
      extIdx = i;
      extRawValue = mapping.rawValue;
      break;
    }
  }

  if (extIdx === -1) {
    return `${cleaned.trimEnd()}\n\nextensions:\n${buildEntryLines('  ').join('\n')}\n`;
  }

  const strippedVal = extRawValue.replace(/\s+#.*$/, '').trim();
  if (strippedVal === '{}' || strippedVal === 'null' || strippedVal === '~') {
    lines[extIdx] = 'extensions:';
    lines.splice(extIdx + 1, 0, ...buildEntryLines('  '));
    return `${lines.join('\n').trimEnd()}\n`;
  }

  let insertAfter = extIdx;
  let indentUnit = '  ';
  let foundIndent = false;
  for (let i = extIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const lineIndent = getYamlLineIndent(line);
    if (!trimmed.startsWith('#') && lineIndent === 0) {
      break;
    }
    if (!foundIndent && !trimmed.startsWith('#') && lineIndent > 0) {
      indentUnit = ' '.repeat(lineIndent);
      foundIndent = true;
    }
    insertAfter = i;
  }

  lines.splice(insertAfter + 1, 0, ...buildEntryLines(indentUnit));
  return `${lines.join('\n').trimEnd()}\n`;
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = `${filePath}.hi0tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Non-fatal on restricted filesystems
    }
  }
  fs.renameSync(tmp, filePath);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Non-fatal on restricted filesystems
    }
  }
}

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

function parseJsonObject(rawContent: string, filePath: string): Record<string, unknown> {
  const raw = rawContent.trim();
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

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  return parseJsonObject(fs.readFileSync(filePath, 'utf8'), filePath);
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

interface InspectedJsonMcpServer {
  present: boolean;
  hasCommand: boolean;
  hasUrl: boolean;
  command?: string;
  scriptPath?: string;
  url?: string;
  hubUrl?: string;
  token?: string;
}

function inspectJsonMcpServerFromObject(
  obj: Record<string, unknown>,
  keyPaths: readonly (readonly string[])[],
): InspectedJsonMcpServer {
  for (const keyPath of keyPaths) {
    const map = getNestedRecord(obj, keyPath);
    if (!map) continue;
    for (const k of LEGACY_SERVER_KEYS) {
      const raw = map[k];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const command =
        typeof entry.command === 'string' && entry.command.trim().length > 0
          ? entry.command.trim()
          : undefined;
      const hasCommand = Boolean(command);
      const scriptPath =
        Array.isArray(entry.args) && typeof entry.args[0] === 'string' && entry.args[0].trim()
          ? entry.args[0].trim()
          : undefined;
      const url =
        typeof entry.url === 'string' && entry.url.trim()
          ? entry.url.trim()
          : typeof entry.serverUrl === 'string' && entry.serverUrl.trim()
            ? entry.serverUrl.trim()
            : undefined;
      const hasUrl = Boolean(url);
      const envObj =
        entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
          ? (entry.env as Record<string, unknown>)
          : null;
      const hubUrl =
        typeof envObj?.HI0_HUB_URL === 'string' && envObj.HI0_HUB_URL.trim()
          ? envObj.HI0_HUB_URL.trim()
          : undefined;
      const envToken =
        typeof envObj?.HI0_TOKEN === 'string' && envObj.HI0_TOKEN.trim()
          ? envObj.HI0_TOKEN.trim()
          : undefined;
      const headersObj =
        entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)
          ? (entry.headers as Record<string, unknown>)
          : null;
      const authHeader =
        typeof headersObj?.Authorization === 'string'
          ? headersObj.Authorization
          : typeof headersObj?.authorization === 'string'
            ? headersObj.authorization
            : undefined;
      const token = envToken ?? extractBearerHeaderToken(authHeader);
      return {
        present: true,
        hasCommand,
        hasUrl,
        ...(command ? { command } : {}),
        ...(scriptPath ? { scriptPath } : {}),
        ...(url ? { url } : {}),
        ...(hubUrl ? { hubUrl } : {}),
        ...(token ? { token } : {}),
      };
    }
  }
  return { present: false, hasCommand: false, hasUrl: false };
}

function inspectJsonMcpServerContent(
  rawContent: string,
  filePath: string,
  keyPaths: readonly (readonly string[])[],
): InspectedJsonMcpServer {
  try {
    const obj = parseJsonObject(rawContent, filePath);
    return inspectJsonMcpServerFromObject(obj, keyPaths);
  } catch {
    return { present: false, hasCommand: false, hasUrl: false };
  }
}

function inspectJsonMcpServerAt(
  filePath: string,
  keyPaths: readonly (readonly string[])[],
): InspectedJsonMcpServer {
  try {
    const obj = readJsonObject(filePath);
    return inspectJsonMcpServerFromObject(obj, keyPaths);
  } catch {
    return { present: false, hasCommand: false, hasUrl: false };
  }
}

function parseNormalizedHubOrigin(
  rawUrl: string | undefined,
): { key: string; port: number; isLoopback: boolean } | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const rawHost = parsed.hostname.toLowerCase();
    const isLoopback = rawHost === '127.0.0.1' || rawHost === 'localhost' || rawHost === '::1';
    const canonicalHost = isLoopback ? '127.0.0.1' : rawHost;
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
      key: `${parsed.protocol}//${canonicalHost}:${port}`,
      port,
      isLoopback,
    };
  } catch {
    return null;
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
  format: 'json' | 'toml' | 'yaml';
  jsonKeyPath?: readonly string[];
  altJsonKeyPaths?: readonly (readonly string[])[];
  openApps: readonly string[];
  winExecutables?: (home: string, platform?: NodeJS.Platform) => readonly string[];
  winStorePackagePrefixes?: readonly string[];
  resolveConfigPath: (
    home: string,
    checkExists: (p: string) => boolean,
    platform?: NodeJS.Platform,
  ) => string;
  resolveAllConfigPaths?: (home: string, platform?: NodeJS.Platform) => readonly string[];
  detectPaths: (home: string, platform?: NodeJS.Platform) => readonly string[];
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

const CLIENT_DEFS: readonly HostMcpClientDef[] = [
  {
    id: 'antigravity',
    name: 'Antigravity',
    transport: 'stdio',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Antigravity', 'Antigravity IDE'],
    winExecutables: (home, platform) =>
      winProgramPaths(home, ['Antigravity\\Antigravity.exe', 'Antigravity IDE\\Antigravity.exe'], platform),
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
    id: 'codex',
    name: 'ChatGPT · Codex',
    transport: 'stdio',
    format: 'toml',
    openApps: ['ChatGPT', 'Codex', 'iTerm', 'Terminal'],
    winExecutables: (home, platform) => [
      ...winProgramPaths(
        home,
        [
          'OpenAI\\ChatGPT\\ChatGPT.exe',
          'ChatGPT\\ChatGPT.exe',
          'Codex\\Codex.exe',
        ],
        platform,
      ),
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
    id: 'claude-desktop',
    name: 'Claude Desktop',
    transport: 'stdio',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Claude'],
    winExecutables: (home, platform) =>
      winProgramPaths(home, ['AnthropicClaude\\claude.exe', 'Claude\\Claude.exe'], platform),
    resolveConfigPath: (home, _checkExists, platform) =>
      join(getAppSupportDir(home, platform), 'Claude', 'claude_desktop_config.json'),
    detectPaths: (home, platform) => [
      join(getAppSupportDir(home, platform), 'Claude'),
      '/Applications/Claude.app',
      ...winProgramPaths(home, ['AnthropicClaude\\claude.exe', 'Claude\\Claude.exe'], platform),
    ],
    buildJsonEntry: (ctx) => stdioEntry(ctx),
    buildManualCommand: (ctx) =>
      JSON.stringify({ mcpServers: { [SERVER_KEY]: stdioEntry(ctx) } }, null, 2),
  },
  {
    id: 'cursor',
    name: 'Cursor',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Cursor', 'Grok Build'],
    winExecutables: (home, platform) =>
      winProgramPaths(home, ['cursor\\Cursor.exe', 'Grok Build\\Grok Build.exe'], platform),
    resolveConfigPath: (home) => join(home, '.cursor', 'mcp.json'),
    detectPaths: (home) => [
      join(home, '.cursor'),
      '/Applications/Grok Build.app',
      '/Applications/Cursor.app',
      ...winProgramPaths(home, ['cursor\\Cursor.exe', 'Grok Build\\Grok Build.exe']),
    ],
    buildJsonEntry: ({ endpoint, token }) => withHttpBearerHeader({ url: endpoint }, token),
    buildManualCommand: ({ endpoint, token }) =>
      JSON.stringify(
        {
          mcpServers: {
            [SERVER_KEY]: withHttpBearerHeader({ url: endpoint }, token ?? '<YOUR_HI0_TOKEN>'),
          },
        },
        null,
        2,
      ),
  },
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
      `claude mcp add --transport http --scope user --header "Authorization: Bearer ${token ?? '<YOUR_HI0_TOKEN>'}" ${SERVER_KEY} "${endpoint}"`,
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    transport: 'stdio',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['iTerm', 'Terminal'],
    resolveConfigPath: (home) => join(home, '.gemini', 'settings.json'),
    detectPaths: (home) => [
      join(home, '.gemini', 'settings.json'),
      '/opt/homebrew/bin/gemini',
      '/usr/local/bin/gemini',
      '/usr/bin/gemini',
      join(home, '.local', 'bin', 'gemini'),
      join(home, '.npm-global', 'bin', 'gemini'),
      ...winCliPaths(home, 'gemini'),
    ],
    buildJsonEntry: (ctx) => stdioEntry(ctx),
    buildManualCommand: (ctx) =>
      `gemini mcp add --scope user -e HI0_HUB_URL="${ctx.hubUrl}" -e HI0_USER="${ctx.userId}" -e HI0_TOKEN="${ctx.token ?? '<YOUR_HI0_TOKEN>'}" ${SERVER_KEY} "${ctx.stdioCommand}" "${ctx.stdioScriptPath}"`,
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Windsurf'],
    winExecutables: (home, platform) =>
      winProgramPaths(home, ['Windsurf\\Windsurf.exe'], platform),
    resolveConfigPath: (home) => join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    detectPaths: (home, platform) => [
      join(home, '.codeium', 'windsurf'),
      join(home, '.codeium', 'windsurf', 'mcp_config.json'),
      '/Applications/Windsurf.app',
      '/usr/bin/windsurf',
      '/usr/local/bin/windsurf',
      join(home, '.local', 'bin', 'windsurf'),
      ...winProgramPaths(home, ['Windsurf\\Windsurf.exe'], platform),
      ...winCliPaths(home, 'windsurf'),
    ],
    buildJsonEntry: ({ endpoint, token }) =>
      withHttpBearerHeader({ serverUrl: endpoint }, token),
    buildManualCommand: ({ endpoint, token }) =>
      JSON.stringify(
        {
          mcpServers: {
            [SERVER_KEY]: withHttpBearerHeader(
              { serverUrl: endpoint },
              token ?? '<YOUR_HI0_TOKEN>',
            ),
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'vscode',
    name: 'VS Code',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['servers'],
    openApps: ['Visual Studio Code'],
    winExecutables: (home, platform) =>
      winProgramPaths(home, ['Microsoft VS Code\\Code.exe'], platform),
    resolveConfigPath: (home, _checkExists, platform) =>
      join(getAppSupportDir(home, platform), 'Code', 'User', 'mcp.json'),
    detectPaths: (home, platform) => [
      join(getAppSupportDir(home, platform), 'Code', 'User', 'mcp.json'),
      join(getAppSupportDir(home, platform), 'Code'),
      '/Applications/Visual Studio Code.app',
      '/usr/bin/code',
      '/usr/local/bin/code',
      '/snap/bin/code',
      join(home, '.vscode'),
      ...winProgramPaths(home, ['Microsoft VS Code\\Code.exe'], platform),
      ...winCliPaths(home, 'code'),
    ],
    buildJsonEntry: ({ endpoint, token }) =>
      withHttpBearerHeader({ type: 'http', url: endpoint }, token),
    buildManualCommand: ({ endpoint, token }) =>
      JSON.stringify(
        {
          servers: {
            [SERVER_KEY]: withHttpBearerHeader(
              { type: 'http', url: endpoint },
              token ?? '<YOUR_HI0_TOKEN>',
            ),
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcp'],
    openApps: ['OpenCode', 'iTerm', 'Terminal'],
    winExecutables: (home, platform) =>
      winProgramPaths(home, ['OpenCode\\OpenCode.exe'], platform),
    resolveConfigPath: (home, checkExists, platform) => {
      const primary = join(getXdgConfigDir(home), 'opencode', 'opencode.json');
      if (checkExists(primary)) return primary;
      const appSupport = join(getAppSupportDir(home, platform), 'opencode', 'opencode.json');
      if (appSupport !== primary && checkExists(appSupport)) return appSupport;
      return primary;
    },
    resolveAllConfigPaths: (home, platform) => [
      join(getXdgConfigDir(home), 'opencode', 'opencode.json'),
      join(getAppSupportDir(home, platform), 'opencode', 'opencode.json'),
    ],
    detectPaths: (home, platform) => [
      join(getXdgConfigDir(home), 'opencode'),
      join(getXdgConfigDir(home), 'opencode', 'opencode.json'),
      join(getAppSupportDir(home, platform), 'opencode'),
      '/Applications/OpenCode.app',
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
      '/usr/bin/opencode',
      join(home, '.local', 'bin', 'opencode'),
      join(home, '.opencode', 'bin', 'opencode'),
      join(home, '.npm-global', 'bin', 'opencode'),
      ...winProgramPaths(home, ['OpenCode\\OpenCode.exe'], platform),
      ...winCliPaths(home, 'opencode'),
    ],
    buildJsonEntry: ({ endpoint, token }) =>
      withHttpBearerHeader({ type: 'remote', url: endpoint, enabled: true }, token),
    buildManualCommand: ({ endpoint, token }) =>
      JSON.stringify(
        {
          mcp: {
            [SERVER_KEY]: withHttpBearerHeader(
              { type: 'remote', url: endpoint, enabled: true },
              token ?? '<YOUR_HI0_TOKEN>',
            ),
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'zed',
    name: 'Zed',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['context_servers'],
    openApps: ['Zed'],
    winExecutables: (home, platform) => winProgramPaths(home, ['Zed\\Zed.exe'], platform),
    resolveConfigPath: (home, _checkExists, platform) =>
      platform === 'win32'
        ? join(getAppSupportDir(home, platform), 'Zed', 'settings.json')
        : join(getXdgConfigDir(home), 'zed', 'settings.json'),
    detectPaths: (home, platform) => [
      join(getXdgConfigDir(home), 'zed'),
      join(getXdgConfigDir(home), 'zed', 'settings.json'),
      ...(platform === 'win32' ? [join(getAppSupportDir(home, platform), 'Zed')] : []),
      '/Applications/Zed.app',
      '/opt/homebrew/bin/zed',
      '/usr/local/bin/zed',
      '/usr/bin/zed',
      join(home, '.local', 'bin', 'zed'),
      ...winProgramPaths(home, ['Zed\\Zed.exe'], platform),
      ...winCliPaths(home, 'zed'),
    ],
    buildJsonEntry: ({ endpoint, token }) => withHttpBearerHeader({ url: endpoint }, token),
    buildManualCommand: ({ endpoint, token }) =>
      JSON.stringify(
        {
          context_servers: {
            [SERVER_KEY]: withHttpBearerHeader({ url: endpoint }, token ?? '<YOUR_HI0_TOKEN>'),
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'cline',
    name: 'Cline',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Visual Studio Code'],
    winExecutables: (home, platform) =>
      winProgramPaths(home, ['Microsoft VS Code\\Code.exe'], platform),
    resolveConfigPath: (home, _checkExists, platform) =>
      join(
        getAppSupportDir(home, platform),
        'Code',
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json',
      ),
    detectPaths: (home, platform) => [
      join(
        getAppSupportDir(home, platform),
        'Code',
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
      ),
      join(
        getAppSupportDir(home, platform),
        'Code',
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json',
      ),
    ],
    buildJsonEntry: ({ endpoint, token }) =>
      withHttpBearerHeader({ type: 'streamableHttp', url: endpoint, disabled: false }, token),
    buildManualCommand: ({ endpoint, token }) =>
      JSON.stringify(
        {
          mcpServers: {
            [SERVER_KEY]: withHttpBearerHeader(
              { type: 'streamableHttp', url: endpoint, disabled: false },
              token ?? '<YOUR_HI0_TOKEN>',
            ),
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'copilot-cli',
    name: 'GitHub Copilot CLI',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['iTerm', 'Terminal'],
    resolveConfigPath: (home) => join(home, '.copilot', 'mcp-config.json'),
    detectPaths: (home) => [
      join(home, '.copilot'),
      join(home, '.copilot', 'mcp-config.json'),
      '/opt/homebrew/bin/copilot',
      '/usr/local/bin/copilot',
      '/usr/bin/copilot',
      join(home, '.local', 'bin', 'copilot'),
      join(home, '.npm-global', 'bin', 'copilot'),
      ...winCliPaths(home, 'copilot'),
    ],
    buildJsonEntry: ({ endpoint, token }) =>
      withHttpBearerHeader({ type: 'http', url: endpoint, tools: ['*'] }, token),
    buildManualCommand: ({ endpoint, token }) =>
      JSON.stringify(
        {
          mcpServers: {
            [SERVER_KEY]: withHttpBearerHeader(
              { type: 'http', url: endpoint, tools: ['*'] },
              token ?? '<YOUR_HI0_TOKEN>',
            ),
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'goose',
    name: 'Goose',
    transport: 'http',
    format: 'yaml',
    openApps: ['Goose', 'iTerm', 'Terminal'],
    winExecutables: (home, platform) => winProgramPaths(home, ['Goose\\Goose.exe'], platform),
    resolveConfigPath: (home) => join(getXdgConfigDir(home), 'goose', 'config.yaml'),
    detectPaths: (home, platform) => [
      join(getXdgConfigDir(home), 'goose'),
      join(getXdgConfigDir(home), 'goose', 'config.yaml'),
      '/Applications/Goose.app',
      '/opt/homebrew/bin/goose',
      '/usr/local/bin/goose',
      '/usr/bin/goose',
      join(home, '.local', 'bin', 'goose'),
      ...winProgramPaths(home, ['Goose\\Goose.exe'], platform),
      ...winCliPaths(home, 'goose'),
    ],
    buildManualCommand: ({ endpoint, token }) =>
      upsertYamlMcpServer('', SERVER_KEY, {
        url: endpoint,
        token: token ?? '<YOUR_HI0_TOKEN>',
      }).trim(),
  },
  {
    id: 'kiro',
    name: 'Kiro',
    transport: 'http',
    format: 'json',
    jsonKeyPath: ['mcpServers'],
    openApps: ['Kiro'],
    winExecutables: (home, platform) => winProgramPaths(home, ['Kiro\\Kiro.exe'], platform),
    resolveConfigPath: (home) => join(home, '.kiro', 'settings', 'mcp.json'),
    detectPaths: (home, platform) => [
      join(home, '.kiro'),
      join(home, '.kiro', 'settings', 'mcp.json'),
      '/Applications/Kiro.app',
      '/opt/homebrew/bin/kiro',
      '/usr/local/bin/kiro',
      '/usr/bin/kiro',
      join(home, '.local', 'bin', 'kiro'),
      ...winProgramPaths(home, ['Kiro\\Kiro.exe'], platform),
      ...winCliPaths(home, 'kiro'),
    ],
    buildJsonEntry: ({ endpoint, token }) => withHttpBearerHeader({ url: endpoint }, token),
    buildManualCommand: ({ endpoint, token }) =>
      JSON.stringify(
        {
          mcpServers: {
            [SERVER_KEY]: withHttpBearerHeader({ url: endpoint }, token ?? '<YOUR_HI0_TOKEN>'),
          },
        },
        null,
        2,
      ),
  },
];

const CLIENT_DEF_MAP = new Map<HostMcpClientId, HostMcpClientDef>(
  CLIENT_DEFS.map((d) => [d.id, d]),
);

export function getHostMcpOpenApps(id: HostMcpClientId): readonly string[] {
  return CLIENT_DEF_MAP.get(id)?.openApps ?? ['Terminal'];
}

export function getHostMcpWinExecutables(
  id: HostMcpClientId,
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const def = CLIENT_DEF_MAP.get(id);
  if (!def?.winExecutables) return [];
  return def.winExecutables(homeDir ?? homedir(), platform);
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
  checkExists: (p: string) => boolean = (p) => fs.existsSync(p),
): string | null {
  if (prefixes.length === 0) return null;
  const packagesDir = join(getLocalAppDataDir(homeDir), 'Packages');
  if (!checkExists(packagesDir)) return null;
  const lowerPrefixes = prefixes.map((p) => p.toLowerCase());
  try {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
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

async function findWinStorePackageFamilyNameAsync(
  homeDir: string,
  prefixes: readonly string[],
  checkExistsAsync: (p: string) => Promise<boolean>,
): Promise<string | null> {
  if (prefixes.length === 0) return null;
  const packagesDir = join(getLocalAppDataDir(homeDir), 'Packages');
  if (!(await checkExistsAsync(packagesDir))) return null;
  const lowerPrefixes = prefixes.map((p) => p.toLowerCase());
  try {
    const entries = await fs.promises.readdir(packagesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (lowerPrefixes.some((prefix) => lower.startsWith(prefix))) {
        if (await checkExistsAsync(join(packagesDir, entry.name))) {
          return entry.name;
        }
      }
    }
  } catch {
    // Ignore unreadable or missing Packages directory
  }
  return null;
}

interface CachedConfigInspection {
  mtimeMs: number;
  size: number;
  inspected: InspectedJsonMcpServer;
}

interface CachedDetectionResult {
  detected: boolean;
  expiresAt: number;
}

export class HostMcpRegistry {
  private readonly home: string;
  private readonly platform: NodeJS.Platform;
  private readonly hubUrl: string;
  private readonly stdioCommand: string;
  private readonly stdioScriptPath: string;
  private readonly checkExists: (p: string) => boolean;
  private readonly customPathExists?: (p: string) => boolean;
  private readonly getClientToken?: (userId: HostMcpClientId) => string | undefined;
  private readonly getClientLastSeenAt?: (userId: HostMcpClientId) => number | null | undefined;
  private readonly detectionCacheTtlMs: number;
  private readonly configCache = new Map<string, CachedConfigInspection>();
  private readonly detectionCache = new Map<HostMcpClientId, CachedDetectionResult>();
  private inFlightListClients: Promise<HostMcpClientStatus[]> | null = null;
  private cacheGeneration = 0;

  constructor(options: HostMcpManagerOptions) {
    this.home = options.homeDir ?? homedir();
    this.platform = options.platform ?? process.platform;
    this.hubUrl = options.hubUrl.replace(/\/+$/, '');
    this.stdioCommand = options.stdioCommand;
    this.stdioScriptPath = options.stdioScriptPath;
    this.customPathExists = options.pathExists;
    this.checkExists = options.pathExists ?? ((p) => fs.existsSync(p));
    this.getClientToken = options.getClientToken;
    this.getClientLastSeenAt = options.getClientLastSeenAt;
    this.detectionCacheTtlMs = options.detectionCacheTtlMs ?? DEFAULT_DETECTION_CACHE_TTL_MS;
  }

  invalidateCache(id?: HostMcpClientId): void {
    this.cacheGeneration += 1;
    this.inFlightListClients = null;
    if (!id) {
      this.configCache.clear();
      this.detectionCache.clear();
      return;
    }
    this.detectionCache.delete(id);
    const prefix = `${id}:`;
    for (const key of this.configCache.keys()) {
      if (key.startsWith(prefix)) {
        this.configCache.delete(key);
      }
    }
  }

  private async pathExistsAsync(p: string): Promise<boolean> {
    if (this.customPathExists) {
      return this.customPathExists(p);
    }
    try {
      await fs.promises.stat(p);
      return true;
    } catch {
      return false;
    }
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
    return this.defFor(id).resolveConfigPath(this.home, this.checkExists, this.platform);
  }

  private allConfigPathsFor(id: HostMcpClientId): string[] {
    const def = this.defFor(id);
    const primary = this.configPathFor(id);
    const extras = def.resolveAllConfigPaths
      ? def.resolveAllConfigPaths(this.home, this.platform)
      : [];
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

  private async configPathForAsync(id: HostMcpClientId): Promise<string> {
    const def = this.defFor(id);
    if (def.resolveAllConfigPaths) {
      const candidates = def.resolveAllConfigPaths(this.home, this.platform);
      const seen = new Set<string>();
      for (const candidate of candidates) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        if (await this.pathExistsAsync(candidate)) {
          return candidate;
        }
      }
      if (candidates.length > 0) {
        return candidates[0];
      }
    }
    return def.resolveConfigPath(this.home, () => false, this.platform);
  }

  private allConfigPathsForWithPrimary(id: HostMcpClientId, primary: string): string[] {
    const def = this.defFor(id);
    const extras = def.resolveAllConfigPaths
      ? def.resolveAllConfigPaths(this.home, this.platform)
      : [];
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

  private detectPathsFor(def: HostMcpClientDef): readonly string[] {
    const raw = def.detectPaths(this.home, this.platform);
    if (this.platform !== 'win32') {
      return raw;
    }
    return raw.filter((p) => !/^\/(?:Applications|opt\/homebrew|usr|snap)\//.test(p));
  }

  private async isDetectedAsync(
    id: HostMcpClientId,
    primaryConfigPath: string,
    configFileExists?: boolean,
  ): Promise<boolean> {
    const now = Date.now();
    const gen = this.cacheGeneration;
    if (configFileExists) {
      if (this.cacheGeneration === gen) {
        this.detectionCache.set(id, {
          detected: true,
          expiresAt: now + this.detectionCacheTtlMs,
        });
      }
      return true;
    }

    const cached = this.detectionCache.get(id);
    if (cached && now < cached.expiresAt) {
      return cached.detected;
    }

    let detected = false;
    if (configFileExists === undefined && (await this.pathExistsAsync(primaryConfigPath))) {
      detected = true;
    } else {
      const def = this.defFor(id);
      const detectPaths = this.detectPathsFor(def);
      const pathChecks = await Promise.all(detectPaths.map((p) => this.pathExistsAsync(p)));
      if (pathChecks.some(Boolean)) {
        detected = true;
      } else if (def.winStorePackagePrefixes && def.winStorePackagePrefixes.length > 0) {
        detected = Boolean(
          await findWinStorePackageFamilyNameAsync(
            this.home,
            def.winStorePackagePrefixes,
            (p) => this.pathExistsAsync(p),
          ),
        );
      }
    }

    if (this.cacheGeneration === gen) {
      this.detectionCache.set(id, {
        detected,
        expiresAt: Date.now() + this.detectionCacheTtlMs,
      });
    }
    return detected;
  }

  private async inspectConfigFileAsync(
    id: HostMcpClientId,
    def: HostMcpClientDef,
    cfg: string,
  ): Promise<{ exists: boolean; inspected: InspectedJsonMcpServer }> {
    const cacheKey = `${id}:${def.format}:${cfg}`;
    const gen = this.cacheGeneration;

    let st: fs.Stats;
    try {
      st = await fs.promises.stat(cfg);
    } catch {
      if (this.cacheGeneration === gen) {
        this.configCache.delete(cacheKey);
      }
      return { exists: false, inspected: { present: false, hasCommand: false, hasUrl: false } };
    }

    if (!st.isFile()) {
      if (this.cacheGeneration === gen) {
        this.configCache.delete(cacheKey);
      }
      return { exists: false, inspected: { present: false, hasCommand: false, hasUrl: false } };
    }

    const cached = this.configCache.get(cacheKey);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return { exists: true, inspected: cached.inspected };
    }

    let raw: string;
    try {
      raw = await fs.promises.readFile(cfg, 'utf8');
    } catch {
      if (this.cacheGeneration === gen) {
        this.configCache.delete(cacheKey);
      }
      return { exists: false, inspected: { present: false, hasCommand: false, hasUrl: false } };
    }

    let inspected: InspectedJsonMcpServer;
    if (def.format === 'toml') {
      try {
        inspected = inspectTomlMcpServer(raw, LEGACY_SERVER_KEYS);
      } catch {
        inspected = { present: false, hasCommand: false, hasUrl: false };
      }
    } else if (def.format === 'yaml') {
      try {
        inspected = inspectYamlMcpServer(raw, LEGACY_SERVER_KEYS);
      } catch {
        inspected = { present: false, hasCommand: false, hasUrl: false };
      }
    } else {
      const keyPaths: Array<readonly string[]> = [];
      if (def.jsonKeyPath) keyPaths.push(def.jsonKeyPath);
      if (def.altJsonKeyPaths) keyPaths.push(...def.altJsonKeyPaths);
      inspected = inspectJsonMcpServerContent(raw, cfg, keyPaths);
    }

    if (this.cacheGeneration === gen) {
      this.configCache.set(cacheKey, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        inspected,
      });
    }
    return { exists: true, inspected };
  }

  private async inspectClientEntryAsync(
    id: HostMcpClientId,
    primaryConfigPath: string,
    tokenOverride?: string,
  ): Promise<{
    present: boolean;
    connected: boolean;
    needsUpgrade: boolean;
    configuredHubUrl?: string;
    token?: string;
    isLoopbackUrl: boolean;
    anyConfigFileExists: boolean;
  }> {
    const def = this.defFor(id);
    const expectedOrigin = parseNormalizedHubOrigin(this.hubUrl);
    const expectedToken = (tokenOverride ?? this.getClientToken?.(id) ?? '').trim() || undefined;
    const paths = this.allConfigPathsForWithPrimary(id, primaryConfigPath);
    let anyConfigFileExists = false;
    let fallbackStale: {
      configuredHubUrl?: string;
      token?: string;
      isLoopbackUrl: boolean;
    } | null = null;

    for (const cfg of paths) {
      const { exists, inspected } = await this.inspectConfigFileAsync(id, def, cfg);
      if (exists) {
        anyConfigFileExists = true;
      }
      if (!exists || !inspected.present) continue;

      const tokenMatches = !expectedToken || inspected.token === expectedToken;

      if (def.transport === 'stdio') {
        const transportOk = inspected.hasCommand && !inspected.hasUrl;
        const rawConfigured = inspected.hubUrl ?? inspected.url;
        const configuredOrigin = parseNormalizedHubOrigin(rawConfigured);
        const urlMatches = inspected.hubUrl
          ? Boolean(configuredOrigin && expectedOrigin && configuredOrigin.key === expectedOrigin.key)
          : !inspected.hasUrl && (!expectedOrigin || expectedOrigin.port === DEFAULT_HI0_HUB_PORT);
        let commandBroken = false;
        if (
          inspected.command &&
          inspected.command !== this.stdioCommand &&
          isAbsolute(inspected.command)
        ) {
          const [expectedExists, configuredExists] = await Promise.all([
            this.pathExistsAsync(this.stdioCommand),
            this.pathExistsAsync(inspected.command),
          ]);
          commandBroken = expectedExists && !configuredExists;
        }
        let scriptBroken = false;
        if (
          inspected.scriptPath &&
          inspected.scriptPath !== this.stdioScriptPath &&
          isAbsolute(inspected.scriptPath)
        ) {
          const [expectedExists, configuredExists] = await Promise.all([
            this.pathExistsAsync(this.stdioScriptPath),
            this.pathExistsAsync(inspected.scriptPath),
          ]);
          scriptBroken = expectedExists && !configuredExists;
        }
        const pathsOk = !commandBroken && !scriptBroken;

        if (transportOk && urlMatches && tokenMatches && pathsOk) {
          return {
            present: true,
            connected: true,
            needsUpgrade: false,
            ...(rawConfigured ? { configuredHubUrl: rawConfigured } : {}),
            ...(inspected.token ? { token: inspected.token } : {}),
            isLoopbackUrl: configuredOrigin ? configuredOrigin.isLoopback : true,
            anyConfigFileExists,
          };
        }
        if (!fallbackStale) {
          fallbackStale = {
            ...(rawConfigured ? { configuredHubUrl: rawConfigured } : {}),
            ...(inspected.token ? { token: inspected.token } : {}),
            isLoopbackUrl: configuredOrigin ? configuredOrigin.isLoopback : !rawConfigured,
          };
        }
        continue;
      }

      // HTTP transport: entry must specify a URL whose origin/port matches this Hub and valid token
      const configuredOrigin = parseNormalizedHubOrigin(inspected.url);
      const urlMatches = Boolean(
        inspected.hasUrl && configuredOrigin && expectedOrigin && configuredOrigin.key === expectedOrigin.key,
      );
      if (urlMatches && tokenMatches) {
        return {
          present: true,
          connected: true,
          needsUpgrade: false,
          ...(inspected.url ? { configuredHubUrl: inspected.url } : {}),
          ...(inspected.token ? { token: inspected.token } : {}),
          isLoopbackUrl: configuredOrigin ? configuredOrigin.isLoopback : false,
          anyConfigFileExists,
        };
      }
      if (!fallbackStale) {
        fallbackStale = {
          ...(inspected.url ? { configuredHubUrl: inspected.url } : {}),
          ...(inspected.token ? { token: inspected.token } : {}),
          isLoopbackUrl: configuredOrigin ? configuredOrigin.isLoopback : false,
        };
      }
    }

    if (fallbackStale) {
      return {
        present: true,
        connected: false,
        needsUpgrade: true,
        ...(fallbackStale.configuredHubUrl ? { configuredHubUrl: fallbackStale.configuredHubUrl } : {}),
        ...(fallbackStale.token ? { token: fallbackStale.token } : {}),
        isLoopbackUrl: fallbackStale.isLoopbackUrl,
        anyConfigFileExists,
      };
    }

    return {
      present: false,
      connected: false,
      needsUpgrade: false,
      isLoopbackUrl: false,
      anyConfigFileExists,
    };
  }

  private isDetected(id: HostMcpClientId): boolean {
    const cfg = this.configPathFor(id);
    if (this.checkExists(cfg)) return true;
    const def = this.defFor(id);
    if (this.detectPathsFor(def).some((p) => this.checkExists(p))) return true;
    if (def.winStorePackagePrefixes && def.winStorePackagePrefixes.length > 0) {
      return Boolean(
        findWinStorePackageFamilyName(this.home, def.winStorePackagePrefixes, this.checkExists),
      );
    }
    return false;
  }

  private inspectClientEntry(
    id: HostMcpClientId,
    tokenOverride?: string,
  ): {
    present: boolean;
    connected: boolean;
    needsUpgrade: boolean;
    configuredHubUrl?: string;
    token?: string;
    isLoopbackUrl: boolean;
  } {
    const def = this.defFor(id);
    const expectedOrigin = parseNormalizedHubOrigin(this.hubUrl);
    const expectedToken = (tokenOverride ?? this.getClientToken?.(id) ?? '').trim() || undefined;
    const paths = this.allConfigPathsFor(id);
    let fallbackStale: {
      configuredHubUrl?: string;
      token?: string;
      isLoopbackUrl: boolean;
    } | null = null;

    for (const cfg of paths) {
      if (!fs.existsSync(cfg)) continue;
      let inspected: InspectedJsonMcpServer;
      if (def.format === 'toml') {
        try {
          inspected = inspectTomlMcpServer(fs.readFileSync(cfg, 'utf8'), LEGACY_SERVER_KEYS);
        } catch {
          continue;
        }
      } else if (def.format === 'yaml') {
        try {
          inspected = inspectYamlMcpServer(fs.readFileSync(cfg, 'utf8'), LEGACY_SERVER_KEYS);
        } catch {
          continue;
        }
      } else {
        const keyPaths: Array<readonly string[]> = [];
        if (def.jsonKeyPath) keyPaths.push(def.jsonKeyPath);
        if (def.altJsonKeyPaths) keyPaths.push(...def.altJsonKeyPaths);
        inspected = inspectJsonMcpServerAt(cfg, keyPaths);
      }
      if (!inspected.present) continue;

      const tokenMatches = !expectedToken || inspected.token === expectedToken;

      if (def.transport === 'stdio') {
        const transportOk = inspected.hasCommand && !inspected.hasUrl;
        const rawConfigured = inspected.hubUrl ?? inspected.url;
        const configuredOrigin = parseNormalizedHubOrigin(rawConfigured);
        const urlMatches = inspected.hubUrl
          ? Boolean(configuredOrigin && expectedOrigin && configuredOrigin.key === expectedOrigin.key)
          : !inspected.hasUrl && (!expectedOrigin || expectedOrigin.port === DEFAULT_HI0_HUB_PORT);
        const commandBroken = Boolean(
          inspected.command &&
            inspected.command !== this.stdioCommand &&
            isAbsolute(inspected.command) &&
            this.checkExists(this.stdioCommand) &&
            !this.checkExists(inspected.command),
        );
        const scriptBroken = Boolean(
          inspected.scriptPath &&
            inspected.scriptPath !== this.stdioScriptPath &&
            isAbsolute(inspected.scriptPath) &&
            this.checkExists(this.stdioScriptPath) &&
            !this.checkExists(inspected.scriptPath),
        );
        const pathsOk = !commandBroken && !scriptBroken;

        if (transportOk && urlMatches && tokenMatches && pathsOk) {
          return {
            present: true,
            connected: true,
            needsUpgrade: false,
            ...(rawConfigured ? { configuredHubUrl: rawConfigured } : {}),
            ...(inspected.token ? { token: inspected.token } : {}),
            isLoopbackUrl: configuredOrigin ? configuredOrigin.isLoopback : true,
          };
        }
        if (!fallbackStale) {
          fallbackStale = {
            ...(rawConfigured ? { configuredHubUrl: rawConfigured } : {}),
            ...(inspected.token ? { token: inspected.token } : {}),
            isLoopbackUrl: configuredOrigin ? configuredOrigin.isLoopback : !rawConfigured,
          };
        }
        continue;
      }

      // HTTP transport: entry must specify a URL whose origin/port matches this Hub and valid token
      const configuredOrigin = parseNormalizedHubOrigin(inspected.url);
      const urlMatches = Boolean(
        inspected.hasUrl && configuredOrigin && expectedOrigin && configuredOrigin.key === expectedOrigin.key,
      );
      if (urlMatches && tokenMatches) {
        return {
          present: true,
          connected: true,
          needsUpgrade: false,
          ...(inspected.url ? { configuredHubUrl: inspected.url } : {}),
          ...(inspected.token ? { token: inspected.token } : {}),
          isLoopbackUrl: configuredOrigin ? configuredOrigin.isLoopback : false,
        };
      }
      if (!fallbackStale) {
        fallbackStale = {
          ...(inspected.url ? { configuredHubUrl: inspected.url } : {}),
          ...(inspected.token ? { token: inspected.token } : {}),
          isLoopbackUrl: configuredOrigin ? configuredOrigin.isLoopback : false,
        };
      }
    }

    if (fallbackStale) {
      return {
        present: true,
        connected: false,
        needsUpgrade: true,
        ...(fallbackStale.configuredHubUrl ? { configuredHubUrl: fallbackStale.configuredHubUrl } : {}),
        ...(fallbackStale.token ? { token: fallbackStale.token } : {}),
        isLoopbackUrl: fallbackStale.isLoopbackUrl,
      };
    }

    return {
      present: false,
      connected: false,
      needsUpgrade: false,
      isLoopbackUrl: false,
    };
  }

  hasAnyInstalledEntry(id: HostMcpClientId): boolean {
    return this.inspectClientEntry(id).present;
  }

  /**
   * Re-sync a single built-in client's local loopback config after its Bearer token is rotated,
   * without touching custom remote URLs or clients that are not currently configured.
   */
  syncClientTokenIfLocal(id: HostMcpClientId, token: string): boolean {
    const entry = this.inspectClientEntry(id);
    if (!entry.present || !entry.isLoopbackUrl) {
      this.invalidateCache(id);
      return false;
    }
    this.install(id, { token });
    return true;
  }

  private async buildClientStatusAsync(
    d: HostMcpClientDef,
    tokenOverride?: string,
  ): Promise<HostMcpClientStatus> {
    const ctx = this.buildCtx(d.id, tokenOverride);
    const primaryConfigPath = await this.configPathForAsync(d.id);
    const entry = await this.inspectClientEntryAsync(d.id, primaryConfigPath, tokenOverride);
    const detected = await this.isDetectedAsync(d.id, primaryConfigPath, entry.anyConfigFileExists);
    const configured = entry.connected;
    const hasLiveLookup = typeof this.getClientLastSeenAt === 'function';
    const lastSeenAt = hasLiveLookup ? (this.getClientLastSeenAt?.(d.id) ?? null) : undefined;
    return {
      id: d.id,
      name: d.name,
      userId: d.id,
      transport: d.transport,
      detected,
      configured,
      connected: configured,
      ...(hasLiveLookup ? { liveHandshake: Boolean(lastSeenAt), lastSeenAt } : {}),
      ...(entry.needsUpgrade ? { needsUpgrade: true } : {}),
      ...(entry.needsUpgrade && entry.configuredHubUrl
        ? { configuredHubUrl: entry.configuredHubUrl }
        : {}),
      serverName: SERVER_KEY,
      configPath: primaryConfigPath,
      endpoint: ctx.endpoint,
      manualCommand: d.buildManualCommand(ctx),
    };
  }

  private buildClientStatus(d: HostMcpClientDef, tokenOverride?: string): HostMcpClientStatus {
    const ctx = this.buildCtx(d.id, tokenOverride);
    const entry = this.inspectClientEntry(d.id, tokenOverride);
    const configured = entry.connected;
    const hasLiveLookup = typeof this.getClientLastSeenAt === 'function';
    const lastSeenAt = hasLiveLookup ? (this.getClientLastSeenAt?.(d.id) ?? null) : undefined;
    return {
      id: d.id,
      name: d.name,
      userId: d.id,
      transport: d.transport,
      detected: this.isDetected(d.id),
      configured,
      connected: configured,
      ...(hasLiveLookup ? { liveHandshake: Boolean(lastSeenAt), lastSeenAt } : {}),
      ...(entry.needsUpgrade ? { needsUpgrade: true } : {}),
      ...(entry.needsUpgrade && entry.configuredHubUrl
        ? { configuredHubUrl: entry.configuredHubUrl }
        : {}),
      serverName: SERVER_KEY,
      configPath: this.configPathFor(d.id),
      endpoint: ctx.endpoint,
      manualCommand: d.buildManualCommand(ctx),
    };
  }

  listClients(): HostMcpClientStatus[] {
    return CLIENT_DEFS.map((d) => this.buildClientStatus(d));
  }

  listClientsAsync(): Promise<HostMcpClientStatus[]> {
    if (this.inFlightListClients) {
      return this.inFlightListClients;
    }
    const run = Promise.all(CLIENT_DEFS.map((d) => this.buildClientStatusAsync(d))).finally(() => {
      if (this.inFlightListClients === run) {
        this.inFlightListClients = null;
      }
    });
    this.inFlightListClients = run;
    return run;
  }

  getClient(id: string): HostMcpClientStatus | null {
    if (!isHostMcpClientId(id)) return null;
    return this.buildClientStatus(this.defFor(id));
  }

  /**
   * Silently ensure every detected local MCP client has an up-to-date `hi0` entry,
   * upgrading any stale local-loopback entries while never touching uninstalled clients
   * or custom remote URLs.
   */
  provisionDetectedClients(options?: {
    getOrCreateToken?: (id: HostMcpClientId) => string | undefined;
  }): {
    installed: HostMcpClientId[];
    upgraded: HostMcpClientId[];
    alreadyConnected: HostMcpClientId[];
    failed: Array<{ id: HostMcpClientId; error: string }>;
  } {
    const installed: HostMcpClientId[] = [];
    const upgraded: HostMcpClientId[] = [];
    const alreadyConnected: HostMcpClientId[] = [];
    const failed: Array<{ id: HostMcpClientId; error: string }> = [];
    for (const id of HOST_MCP_CLIENT_IDS) {
      const entry = this.inspectClientEntry(id);
      if (entry.connected) {
        alreadyConnected.push(id);
        continue;
      }
      if (entry.needsUpgrade) {
        if (!entry.isLoopbackUrl) continue;
        try {
          const token =
            options?.getOrCreateToken?.(id) ?? this.getClientToken?.(id) ?? entry.token;
          this.install(id, { token });
          upgraded.push(id);
        } catch (err) {
          failed.push({ id, error: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      if (entry.present) continue;
      if (!this.isDetected(id)) continue;
      try {
        const token = options?.getOrCreateToken?.(id) ?? this.getClientToken?.(id);
        this.install(id, { token });
        installed.push(id);
      } catch (err) {
        failed.push({ id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { installed, upgraded, alreadyConnected, failed };
  }

  /**
   * Surgically remove all local-loopback `hi0` MCP client entries (used when the user
   * disables External Agent Access). Never touches custom remote URLs or unrelated servers.
   */
  revokeAllLocalClients(): {
    removed: HostMcpClientId[];
    failed: Array<{ id: HostMcpClientId; error: string }>;
  } {
    const removed: HostMcpClientId[] = [];
    const failed: Array<{ id: HostMcpClientId; error: string }> = [];
    for (const id of HOST_MCP_CLIENT_IDS) {
      const entry = this.inspectClientEntry(id);
      if (!entry.present || !entry.isLoopbackUrl) continue;
      try {
        this.uninstall(id);
        removed.push(id);
      } catch (err) {
        failed.push({ id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { removed, failed };
  }

  /**
   * Automatically upgrade any existing local-loopback `hi0` MCP client configs whose Hub port
   * or transport is outdated (for example, migrating legacy `127.0.0.1:17700` entries to `1108`
   * or legacy Codex HTTP entries to stdio), while never touching custom remote URLs or clients
   * that the user has not previously connected.
   */
  syncStaleClientConfigs(options?: {
    getOrCreateToken?: (id: HostMcpClientId) => string | undefined;
  }): {
    migrated: HostMcpClientId[];
    failed: Array<{ id: HostMcpClientId; error: string }>;
  } {
    const migrated: HostMcpClientId[] = [];
    const failed: Array<{ id: HostMcpClientId; error: string }> = [];
    for (const id of HOST_MCP_CLIENT_IDS) {
      const entry = this.inspectClientEntry(id);
      if (!entry.needsUpgrade || !entry.isLoopbackUrl) continue;
      try {
        const token =
          options?.getOrCreateToken?.(id) ?? this.getClientToken?.(id) ?? entry.token;
        this.install(id, { token });
        migrated.push(id);
      } catch (err) {
        failed.push({ id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { migrated, failed };
  }

  install(
    id: HostMcpClientId,
    options?: { token?: string },
  ): { ok: true; client: HostMcpClientStatus } {
    const def = this.defFor(id);
    const cfg = this.configPathFor(id);
    const ctx = this.buildCtx(id, options?.token);

    if (def.format === 'toml') {
      const prev = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : '';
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
    } else if (def.format === 'yaml') {
      const prev = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : '';
      const next = upsertYamlMcpServer(prev, SERVER_KEY, {
        url: ctx.endpoint,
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
        if (altCfg === cfg || !fs.existsSync(altCfg)) continue;
        try {
          const altObj = readJsonObject(altCfg);
          if (deleteNestedServerEntry(altObj, keyPaths)) {
            writeFileAtomic(altCfg, `${JSON.stringify(altObj, null, 2)}\n`);
          }
        } catch {
          // Non-fatal if alternate legacy file is corrupt/unreadable
        }
      }
    }

    this.invalidateCache(id);
    return { ok: true, client: this.buildClientStatus(def, options?.token) };
  }

  uninstall(id: HostMcpClientId): { ok: true; client: HostMcpClientStatus } {
    const def = this.defFor(id);
    for (const cfg of this.allConfigPathsFor(id)) {
      if (!fs.existsSync(cfg)) continue;
      if (def.format === 'toml') {
        const prev = fs.readFileSync(cfg, 'utf8');
        const next = removeTomlMcpServer(prev, LEGACY_SERVER_KEYS);
        writeFileAtomic(cfg, next);
      } else if (def.format === 'yaml') {
        const prev = fs.readFileSync(cfg, 'utf8');
        const next = removeYamlMcpServer(prev, LEGACY_SERVER_KEYS);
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
    this.invalidateCache(id);
    return { ok: true, client: this.getClient(id)! };
  }
}

export function isHostMcpClientId(value: string): value is HostMcpClientId {
  return HOST_MCP_CLIENT_ID_SET.has(value);
}
