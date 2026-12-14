import { existsSync, openSync, readSync, closeSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { HostMcpClientId } from './host-mcp.js';

export type InspectedItemOrigin = 'user' | 'shared' | 'plugin' | 'builtin';
export type InspectedItemKind = 'skill' | 'rule' | 'command';

export interface InspectedExternalSkill {
  id: string;
  name: string;
  description: string;
  kind: InspectedItemKind;
  origin: InspectedItemOrigin;
  hi0Related: boolean;
  displayPath: string;
}

export interface InspectedMcpServerSummary {
  name: string;
  transport: 'http' | 'stdio' | 'unknown';
  isHi0: boolean;
}

export interface HostAgentInspectionReport {
  clientId: HostMcpClientId;
  scannedAt: number;
  skills: InspectedExternalSkill[];
  mcpServers: InspectedMcpServerSummary[];
  counts: {
    totalSkills: number;
    hi0Related: number;
    builtinOrPlugin: number;
    userOrShared: number;
    mcpServers: number;
  };
  limitations: string;
}

const MAX_READ_BYTES = 8192;
const MAX_ITEMS_PER_CLIENT = 200;

function readFileHead(filePath: string, maxBytes = MAX_READ_BYTES): string {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore
      }
    }
  }
}

function toDisplayPath(absPath: string, homeDir: string): string {
  const normHome = homeDir.replace(/[\\/]+$/, '');
  const normPath = absPath.replace(/\\/g, '/');
  const normHomeSlash = normHome.replace(/\\/g, '/');
  if (normPath === normHomeSlash) return '~';
  if (
    normPath.startsWith(`${normHomeSlash}/`) ||
    (process.platform === 'win32' &&
      normPath.toLowerCase().startsWith(`${normHomeSlash.toLowerCase()}/`))
  ) {
    return `~/${normPath.slice(normHomeSlash.length + 1)}`;
  }
  return absPath;
}

function parseFrontmatter(raw: string): {
  name?: string;
  description?: string;
  source?: string;
  body: string;
} {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith('---')) {
    return { body: raw };
  }
  const endIdx = trimmed.indexOf('\n---', 3);
  if (endIdx < 0) {
    return { body: raw };
  }
  const fm = trimmed.slice(3, endIdx);
  const body = trimmed.slice(endIdx + 4);
  const pick = (key: string): string | undefined => {
    const match = fm.match(new RegExp(`^${key}\\s*:\\s*(.+)$`, 'mi'));
    if (!match) return undefined;
    return match[1].trim().replace(/^["']|["']$/g, '').trim();
  };
  return {
    name: pick('name'),
    description: pick('description'),
    source: pick('source'),
    body,
  };
}

function extractFirstHeadingOrLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith('---') || clean.startsWith('```')) continue;
    return clean.replace(/^#+\s*/, '').slice(0, 140);
  }
  return '';
}

function detectHi0Related(name: string, source: string | undefined, content: string): boolean {
  const lowerName = name.toLowerCase();
  if (lowerName === 'hi0' || lowerName.startsWith('hi0-') || lowerName.includes('hi0-computer')) {
    return true;
  }
  if (source && source.toLowerCase().includes('hi0')) {
    return true;
  }
  const sample = content.slice(0, 3000).toLowerCase();
  if (
    sample.includes('hi0://') ||
    sample.includes('hi0-runtime') ||
    sample.includes('hi0-computer') ||
    sample.includes('hi0 computer') ||
    sample.includes('hi0_execute') ||
    sample.includes('hi0-app')
  ) {
    return true;
  }
  if (sample.includes('human_takeover') && (sample.includes('ui_observe') || sample.includes('app_launch'))) {
    return true;
  }
  return false;
}

function safeReaddir(dir: string) {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function scanSkillFolders(
  rootDir: string,
  origin: InspectedItemOrigin,
  homeDir: string,
  out: InspectedExternalSkill[],
  seenPaths: Set<string>,
): void {
  if (out.length >= MAX_ITEMS_PER_CLIENT) return;
  for (const entry of safeReaddir(rootDir)) {
    if (out.length >= MAX_ITEMS_PER_CLIENT) break;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillFile = join(rootDir, entry.name, 'SKILL.md');
    if (!existsSync(skillFile) || seenPaths.has(skillFile)) continue;
    seenPaths.add(skillFile);

    const raw = readFileHead(skillFile);
    const fm = parseFrontmatter(raw);
    const name = fm.name || entry.name;
    const description = fm.description || extractFirstHeadingOrLine(fm.body);

    out.push({
      id: `${origin}:skill:${entry.name}`,
      name,
      description: description.slice(0, 160),
      kind: 'skill',
      origin,
      hi0Related: detectHi0Related(name, fm.source, raw),
      displayPath: toDisplayPath(skillFile, homeDir),
    });
  }
}

function scanMarkdownFiles(
  rootDir: string,
  kind: 'rule' | 'command',
  origin: InspectedItemOrigin,
  extensions: readonly string[],
  homeDir: string,
  out: InspectedExternalSkill[],
  seenPaths: Set<string>,
): void {
  if (out.length >= MAX_ITEMS_PER_CLIENT) return;
  for (const entry of safeReaddir(rootDir)) {
    if (out.length >= MAX_ITEMS_PER_CLIENT) break;
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!extensions.some((ext) => lower.endsWith(ext))) continue;
    const full = join(rootDir, entry.name);
    if (seenPaths.has(full)) continue;
    seenPaths.add(full);

    const raw = readFileHead(full);
    const fm = parseFrontmatter(raw);
    const stem = basename(entry.name).replace(/\.(mdc|md)$/i, '');
    const name = fm.name || stem;
    const description = fm.description || extractFirstHeadingOrLine(fm.body);

    out.push({
      id: `${origin}:${kind}:${stem}`,
      name,
      description: description.slice(0, 160),
      kind,
      origin,
      hi0Related: detectHi0Related(name, fm.source, raw),
      displayPath: toDisplayPath(full, homeDir),
    });
  }
}

function scanPluginSkills(
  pluginsRoot: string,
  homeDir: string,
  out: InspectedExternalSkill[],
  seenPaths: Set<string>,
): void {
  if (out.length >= MAX_ITEMS_PER_CLIENT) return;
  for (const pluginDir of safeReaddir(pluginsRoot)) {
    if (out.length >= MAX_ITEMS_PER_CLIENT) break;
    if (!pluginDir.isDirectory() && !pluginDir.isSymbolicLink()) continue;
    const nestedSkills = join(pluginsRoot, pluginDir.name, 'skills');
    if (existsSync(nestedSkills)) {
      scanSkillFolders(nestedSkills, 'plugin', homeDir, out, seenPaths);
    }
  }
}

function getAppSupportDir(homeDir: string): string {
  if (process.platform === 'darwin') {
    return join(homeDir, 'Library', 'Application Support');
  }
  if (process.platform === 'win32') {
    return process.env.APPDATA || join(homeDir, 'AppData', 'Roaming');
  }
  return process.env.XDG_CONFIG_HOME || join(homeDir, '.config');
}

function getXdgConfigDir(homeDir: string): string {
  return process.env.XDG_CONFIG_HOME || join(homeDir, '.config');
}

function readJsonMcpServers(
  configPath: string,
  keyPaths: readonly (readonly string[])[] = [['mcpServers']],
): InspectedMcpServerSummary[] {
  if (!existsSync(configPath)) return [];
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const byName = new Map<string, InspectedMcpServerSummary>();
    for (const keyPath of keyPaths) {
      let cur: unknown = parsed;
      for (const seg of keyPath) {
        if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
          cur = null;
          break;
        }
        cur = (cur as Record<string, unknown>)[seg];
      }
      if (!cur || typeof cur !== 'object' || Array.isArray(cur)) continue;
      for (const [name, cfg] of Object.entries(cur as Record<string, unknown>)) {
        const obj = cfg && typeof cfg === 'object' && !Array.isArray(cfg)
          ? (cfg as Record<string, unknown>)
          : {};
        const transport: 'http' | 'stdio' | 'unknown' =
          typeof obj.url === 'string' ||
          typeof obj.serverUrl === 'string' ||
          typeof obj.httpUrl === 'string' ||
          obj.type === 'http' ||
          obj.type === 'sse' ||
          obj.type === 'remote' ||
          obj.type === 'streamableHttp' ||
          obj.transport === 'http' ||
          obj.transport === 'streamable-http' ||
          obj.transport === 'sse'
            ? 'http'
            : typeof obj.command === 'string' || Array.isArray(obj.command)
              ? 'stdio'
              : 'unknown';
        const lower = name.toLowerCase();
        byName.set(name, {
          name,
          transport,
          isHi0: lower === 'hi0' || lower === 'hi0-computer' || lower === 'hi0-runtime',
        });
      }
    }
    return Array.from(byName.values()).sort(
      (a, b) => Number(b.isHi0) - Number(a.isHi0) || a.name.localeCompare(b.name),
    );
  } catch {
    return [];
  }
}

function readDshCordisMcpServers(homeDir: string): InspectedMcpServerSummary[] {
  const profilesDir = join(homeDir, '.dsh', 'profiles');
  if (!existsSync(profilesDir)) return [];
  const byName = new Map<string, InspectedMcpServerSummary>();
  for (const entry of safeReaddir(profilesDir)) {
    if (!entry.isDirectory()) continue;
    const patchPath = join(profilesDir, entry.name, 'cordis.patch.yml');
    if (!existsSync(patchPath)) continue;
    try {
      const raw = readFileSync(patchPath, 'utf8');
      const lines = raw.split(/\r?\n/);
      let currentName: string | null = null;
      for (const line of lines) {
        const srvMatch = line.match(/^\s*serverName\s*:\s*['"]?([^'"#\s]+)['"]?/);
        if (srvMatch) {
          currentName = srvMatch[1];
          const lower = currentName.toLowerCase();
          if (!byName.has(currentName)) {
            byName.set(currentName, {
              name: currentName,
              transport: 'unknown',
              isHi0: lower === 'hi0' || lower === 'hi0-computer' || lower === 'hi0-runtime',
            });
          }
          continue;
        }
        const trMatch = line.match(/^\s*transport\s*:\s*['"]?([^'"#\s]+)['"]?/);
        if (trMatch && currentName) {
          const item = byName.get(currentName);
          if (item) {
            const val = trMatch[1].toLowerCase();
            item.transport = val === 'stdio' ? 'stdio' : val.includes('http') || val === 'sse' ? 'http' : item.transport;
          }
        }
      }
    } catch {
      // Ignore unreadable patch files
    }
  }
  return Array.from(byName.values()).sort(
    (a, b) => Number(b.isHi0) - Number(a.isHi0) || a.name.localeCompare(b.name),
  );
}

function readTomlMcpServers(configPath: string): InspectedMcpServerSummary[] {
  if (!existsSync(configPath)) return [];
  try {
    const raw = readFileSync(configPath, 'utf8');
    const byName = new Map<string, InspectedMcpServerSummary>();
    let currentName: string | null = null;
    for (const line of raw.split(/\r?\n/)) {
      const header = line.match(/^\s*\[mcp_servers\.("([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\]\s*(?:#.*)?$/);
      if (header) {
        const name = header[2] || header[3] || header[4] || '';
        currentName = name || null;
        if (name && !byName.has(name)) {
          const lower = name.toLowerCase();
          byName.set(name, {
            name,
            transport: 'unknown',
            isHi0: lower === 'hi0' || lower === 'hi0-computer' || lower === 'hi0-runtime',
          });
        }
        continue;
      }
      if (/^\s*\[/.test(line)) {
        currentName = null;
        continue;
      }
      if (currentName) {
        const entry = byName.get(currentName);
        if (!entry) continue;
        if (/^\s*url\s*=/.test(line)) entry.transport = 'http';
        else if (/^\s*command\s*=/.test(line)) entry.transport = 'stdio';
      }
    }
    return Array.from(byName.values()).sort(
      (a, b) => Number(b.isHi0) - Number(a.isHi0) || a.name.localeCompare(b.name),
    );
  } catch {
    return [];
  }
}

/**
 * Read-only inspector for host-side external Agent skills, rules, commands, and MCP server names.
 * Strictly avoids reading or returning any credentials, env vars, headers, or tokens.
 */
export function inspectHostAgentClient(
  clientId: HostMcpClientId,
  options?: { homeDir?: string },
): HostAgentInspectionReport {
  const home = options?.homeDir ?? homedir();
  const skills: InspectedExternalSkill[] = [];
  const seenPaths = new Set<string>();
  let mcpServers: InspectedMcpServerSummary[] = [];

  const appSupport = getAppSupportDir(home);
  const xdgConfig = getXdgConfigDir(home);

  switch (clientId) {
    case 'cursor': {
      scanSkillFolders(join(home, '.cursor', 'skills'), 'user', home, skills, seenPaths);
      scanMarkdownFiles(join(home, '.cursor', 'rules'), 'rule', 'user', ['.mdc', '.md'], home, skills, seenPaths);
      scanMarkdownFiles(join(home, '.cursor', 'commands'), 'command', 'user', ['.md'], home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(home, '.cursor', 'mcp.json'));
      break;
    }
    case 'claude-code': {
      scanSkillFolders(join(home, '.claude', 'skills'), 'user', home, skills, seenPaths);
      scanMarkdownFiles(join(home, '.claude', 'commands'), 'command', 'user', ['.md'], home, skills, seenPaths);
      scanPluginSkills(join(home, '.claude', 'plugins'), home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(home, '.claude.json'));
      break;
    }
    case 'codex': {
      scanSkillFolders(join(home, '.codex', 'skills'), 'user', home, skills, seenPaths);
      scanPluginSkills(join(home, '.codex', 'plugins'), home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readTomlMcpServers(join(home, '.codex', 'config.toml'));
      break;
    }
    case 'antigravity': {
      scanSkillFolders(join(home, '.gemini', 'antigravity', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.gemini', 'config', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      scanSkillFolders(join(home, '.gemini', 'antigravity', 'builtin', 'skills'), 'builtin', home, skills, seenPaths);
      scanPluginSkills(join(home, '.gemini', 'config', 'plugins'), home, skills, seenPaths);
      const agyV2 = join(home, '.gemini', 'config', 'mcp_config.json');
      const agyLegacy = join(home, '.gemini', 'antigravity', 'mcp_config.json');
      mcpServers = readJsonMcpServers(existsSync(agyV2) ? agyV2 : agyLegacy);
      break;
    }
    case 'windsurf': {
      scanSkillFolders(join(home, '.codeium', 'windsurf', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(home, '.codeium', 'windsurf', 'mcp_config.json'));
      break;
    }
    case 'claude-desktop': {
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(appSupport, 'Claude', 'claude_desktop_config.json'));
      break;
    }
    case 'opencode': {
      scanSkillFolders(join(xdgConfig, 'opencode', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      const ocJson = join(xdgConfig, 'opencode', 'opencode.json');
      const ocJsonc = join(xdgConfig, 'opencode', 'opencode.jsonc');
      mcpServers = readJsonMcpServers(existsSync(ocJson) ? ocJson : ocJsonc, [['mcp']]);
      break;
    }
    case 'openclaw': {
      scanSkillFolders(join(home, '.openclaw', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.clawdbot', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.moltbot', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(home, '.openclaw', 'openclaw.json'), [
        ['mcp', 'servers'],
        ['mcpServers'],
      ]);
      break;
    }
    case 'gemini-cli': {
      scanSkillFolders(join(home, '.gemini', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(home, '.gemini', 'settings.json'));
      break;
    }
    case 'kiro': {
      scanSkillFolders(join(home, '.kiro', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(home, '.kiro', 'settings', 'mcp.json'));
      break;
    }
    case 'vscode': {
      scanSkillFolders(join(home, '.copilot', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(appSupport, 'Code', 'User', 'mcp.json'), [['servers'], ['mcpServers']]);
      break;
    }
    case 'cline': {
      scanSkillFolders(join(home, '.cline', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      const cliCfg = join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json');
      const extCfg = join(appSupport, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
      mcpServers = readJsonMcpServers(existsSync(cliCfg) ? cliCfg : extCfg);
      break;
    }
    case 'kimi-code': {
      scanSkillFolders(join(home, '.kimi-code', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.kimi', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      const modern = join(home, '.kimi-code', 'mcp.json');
      const alt = join(home, '.kimi', 'mcp.json');
      mcpServers = readJsonMcpServers(existsSync(modern) ? modern : alt);
      break;
    }
    case 'trae': {
      scanSkillFolders(join(home, '.trae', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.trae-cn', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      const intl = join(appSupport, 'Trae', 'User', 'mcp.json');
      const cn = join(appSupport, 'Trae CN', 'User', 'mcp.json');
      const dot = join(home, '.trae', 'mcp.json');
      mcpServers = readJsonMcpServers(existsSync(intl) ? intl : existsSync(cn) ? cn : dot);
      break;
    }
    case 'workbuddy': {
      scanSkillFolders(join(home, '.workbuddy', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.codebuddy', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(home, '.workbuddy', 'mcp.json'));
      break;
    }
    case 'codebuddy': {
      scanSkillFolders(join(home, '.codebuddy', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      const dotMcp = join(home, '.codebuddy', '.mcp.json');
      const plainMcp = join(home, '.codebuddy', 'mcp.json');
      mcpServers = readJsonMcpServers(existsSync(dotMcp) ? dotMcp : plainMcp);
      break;
    }
    case 'qoder': {
      scanSkillFolders(join(home, '.qoder', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.qoder-cn', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.lingma', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      const intl = join(home, '.qoder', 'settings.json');
      const cn = join(home, '.qoder-cn', 'settings.json');
      mcpServers = readJsonMcpServers(existsSync(intl) ? intl : cn);
      break;
    }
    case 'qwen-code': {
      scanSkillFolders(join(home, '.qwen', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readJsonMcpServers(join(home, '.qwen', 'settings.json'));
      break;
    }
    case 'dsh': {
      scanSkillFolders(join(home, '.dsh', 'skills'), 'user', home, skills, seenPaths);
      scanSkillFolders(join(home, '.agents', 'skills'), 'shared', home, skills, seenPaths);
      mcpServers = readDshCordisMcpServers(home);
      break;
    }
  }

  skills.sort((a, b) => {
    if (a.hi0Related !== b.hi0Related) return a.hi0Related ? -1 : 1;
    const originRank = (o: InspectedItemOrigin) =>
      o === 'user' ? 0 : o === 'shared' ? 1 : o === 'plugin' ? 2 : 3;
    const diff = originRank(a.origin) - originRank(b.origin);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });

  const hi0Related = skills.filter((s) => s.hi0Related).length;
  const builtinOrPlugin = skills.filter((s) => s.origin === 'builtin' || s.origin === 'plugin').length;
  const userOrShared = skills.filter((s) => s.origin === 'user' || s.origin === 'shared').length;

  return {
    clientId,
    scannedAt: Date.now(),
    skills,
    mcpServers,
    counts: {
      totalSkills: skills.length,
      hi0Related,
      builtinOrPlugin,
      userOrShared,
      mcpServers: mcpServers.length,
    },
    limitations: '仅扫描本机标准用户与插件目录（只读脱敏），不包含客户端内置闭源提示词。',
  };
}
