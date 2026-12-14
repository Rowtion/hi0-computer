import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type OsUserRole = 'admin' | 'agent';
export type OsUserTrustLevel = 'collaborator' | 'sandbox' | 'readonly';

export interface OsUserPermissions {
  desktopControl: boolean;
  shellExec: boolean;
  globalReadWrite: boolean;
  installApps: boolean;
  systemAdmin: boolean;
}

export interface OsUser {
  id: string;
  displayName: string;
  role: OsUserRole;
  source: 'builtin' | 'mcp-host' | 'manual';
  enabled: boolean;
  color: string;
  trustLevel: OsUserTrustLevel;
  homeDir: string; // Workspace-relative path, e.g. 'users/claude-code' (or 'global' for admin)
  permissions: OsUserPermissions;
  credentialScopes: string[]; // Allowed credential/site domains (e.g. 'github.com'), '*' for admin
  token: string;
  tokenPreview: string;
  createdAt: number;
  lastSeenAt: number | null;
  actionCount: number;
}

export type PublicOsUser = Omit<OsUser, 'token'>;

export interface CreateOsUserInput {
  id?: string;
  displayName: string;
  source?: 'mcp-host' | 'manual';
  color?: string;
  trustLevel?: OsUserTrustLevel;
  credentialScopes?: string[];
  permissions?: Partial<Omit<OsUserPermissions, 'systemAdmin'>>;
}

export interface UpdateOsUserInput {
  displayName?: string;
  enabled?: boolean;
  color?: string;
  trustLevel?: OsUserTrustLevel;
  credentialScopes?: string[];
  permissions?: Partial<Omit<OsUserPermissions, 'systemAdmin'>>;
}

interface PersistedUsersFile {
  version: 2;
  users: OsUser[];
}

const KNOWN_AGENT_PROFILES: ReadonlyArray<{
  match: RegExp;
  id: string;
  displayName: string;
  color: string;
}> = [
  { match: /^claude([-_\s]?code)?$/i, id: 'claude-code', displayName: 'Claude Code', color: '#f97316' },
  { match: /^claude[-_\s]?desktop$/i, id: 'claude-desktop', displayName: 'Claude Desktop', color: '#d97757' },
  { match: /^(codex|chatgpt)([-_\s]?(cli|app|desktop))?$/i, id: 'codex', displayName: 'Codex', color: '#10b981' },
  { match: /^(cursor|grok[-_\s]?build)([-_\s]?(vscode|ide|agent))?$/i, id: 'cursor', displayName: 'Grok Build', color: '#3b82f6' },
  { match: /^(antigravity|agy)([-_\s]?(ide|cli|agent))?$/i, id: 'antigravity', displayName: 'Antigravity', color: '#14b8a6' },
  { match: /^windsurf/i, id: 'windsurf', displayName: 'Windsurf', color: '#06b6d4' },
  { match: /^opencode/i, id: 'opencode', displayName: 'OpenCode', color: '#ec4899' },
  { match: /^(openclaw|clawdbot|moltbot)/i, id: 'openclaw', displayName: 'OpenClaw', color: '#8b5cf6' },
  { match: /^gemini([-_\s]?cli)?$/i, id: 'gemini-cli', displayName: 'Gemini CLI', color: '#4285f4' },
  { match: /^kiro([-_\s]?(cli|ide))?$/i, id: 'kiro', displayName: 'Kiro', color: '#9046ff' },
  { match: /^(vs[-_\s]?code|vscode|copilot)/i, id: 'vscode', displayName: 'VS Code', color: '#007acc' },
  { match: /^cline/i, id: 'cline', displayName: 'Cline', color: '#6366f1' },
  { match: /^kimi([-_\s]?code)?/i, id: 'kimi-code', displayName: 'Kimi Code', color: '#0ea5e9' },
  { match: /^trae/i, id: 'trae', displayName: 'Trae', color: '#22c55e' },
  { match: /^workbuddy/i, id: 'workbuddy', displayName: 'WorkBuddy', color: '#2563eb' },
  { match: /^codebuddy/i, id: 'codebuddy', displayName: 'CodeBuddy', color: '#3b82f6' },
  { match: /^(qoder|lingma)/i, id: 'qoder', displayName: 'Qoder', color: '#6d28d9' },
  { match: /^qwen([-_\s]?code)?/i, id: 'qwen-code', displayName: 'Qwen Code', color: '#7c3aed' },
  { match: /^(dsh|deepseek[-_\s]?harness)/i, id: 'dsh', displayName: 'DeepSeek Harness', color: '#4d6bfe' },
  { match: /^(vercel[-_\s]?)?eve([-_\s]?(agent|chat|desktop|hi0))?$/i, id: 'eve', displayName: 'eve', color: '#0070f3' },
];

const FALLBACK_USER_COLORS = [
  '#3b82f6',
  '#14b8a6',
  '#f97316',
  '#8b5cf6',
  '#10b981',
  '#ec4899',
  '#eab308',
  '#06b6d4',
];

export const TRUST_LEVEL_PERMISSIONS: Record<OsUserTrustLevel, Readonly<OsUserPermissions>> = {
  collaborator: {
    desktopControl: true,
    shellExec: true,
    globalReadWrite: true,
    installApps: true,
    systemAdmin: false,
  },
  sandbox: {
    desktopControl: true,
    shellExec: true,
    globalReadWrite: false,
    installApps: false,
    systemAdmin: false,
  },
  readonly: {
    desktopControl: false,
    shellExec: false,
    globalReadWrite: false,
    installApps: false,
    systemAdmin: false,
  },
};

export const DEFAULT_AGENT_PERMISSIONS: Readonly<OsUserPermissions> = TRUST_LEVEL_PERMISSIONS.collaborator;

export const ADMIN_PERMISSIONS: Readonly<OsUserPermissions> = {
  desktopControl: true,
  shellExec: true,
  globalReadWrite: true,
  installApps: true,
  systemAdmin: true,
};

export function generateUserToken(): string {
  return `hi0_u_${randomBytes(12).toString('hex')}`;
}

export function maskUserToken(token: string): string {
  if (!token || token.length < 12) return 'hi0_u_••••';
  return `${token.slice(0, 10)}…${token.slice(-4)}`;
}

export function resolveUserColor(id: string): string {
  if (id === 'admin') return '#64748b';
  const known = KNOWN_AGENT_PROFILES.find((p) => p.id === id);
  if (known) return known.color;
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return FALLBACK_USER_COLORS[Math.abs(hash) % FALLBACK_USER_COLORS.length];
}

export function inferTrustLevel(perms: OsUserPermissions, role: OsUserRole): OsUserTrustLevel {
  if (role === 'admin') return 'collaborator';
  if (!perms.desktopControl && !perms.shellExec) return 'readonly';
  if (!perms.globalReadWrite) return 'sandbox';
  return 'collaborator';
}

export function normalizeCredentialScopes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/^\*\./, '');
    if (!clean || clean.length > 120) continue;
    if (clean === '*' || /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(clean) || /^[a-z0-9_-]{2,48}$/.test(clean)) {
      if (!seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

export function normalizeUserIdentity(raw: string): { id: string; displayName: string; color: string } {
  const trimmed = (raw || '').trim();
  if (!trimmed || /^mcp-(http|stdio)$/i.test(trimmed)) {
    return { id: 'external-agent', displayName: 'External Agent', color: resolveUserColor('external-agent') };
  }
  if (/^(admin|hi0-admin|administrator)$/i.test(trimmed)) {
    return { id: 'admin', displayName: 'Hi0 Admin', color: '#64748b' };
  }
  for (const profile of KNOWN_AGENT_PROFILES) {
    if (profile.match.test(trimmed)) {
      return { id: profile.id, displayName: profile.displayName, color: profile.color };
    }
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!slug) {
    return { id: 'external-agent', displayName: 'External Agent', color: resolveUserColor('external-agent') };
  }
  const displayName =
    trimmed.length <= 36 && /[A-Z\u4e00-\u9fa5]/.test(trimmed)
      ? trimmed
      : slug
          .split('-')
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');
  return { id: slug, displayName, color: resolveUserColor(slug) };
}

function makeDefaultAdmin(now = Date.now()): OsUser {
  const token = generateUserToken();
  return {
    id: 'admin',
    displayName: 'Hi0 Admin',
    role: 'admin',
    source: 'builtin',
    enabled: true,
    color: '#64748b',
    trustLevel: 'collaborator',
    homeDir: 'global',
    permissions: { ...ADMIN_PERMISSIONS },
    credentialScopes: ['*'],
    token,
    tokenPreview: maskUserToken(token),
    createdAt: now,
    lastSeenAt: null,
    actionCount: 0,
  };
}

export function toPublicOsUser(user: OsUser): PublicOsUser {
  const { token: _secret, ...rest } = user;
  return {
    ...rest,
    permissions: { ...rest.permissions },
    credentialScopes: [...rest.credentialScopes],
  };
}

export class OsUserManager {
  private readonly storePath: string | null;
  private workspaceDir: string | null;
  private users = new Map<string, OsUser>();

  constructor(options: { storePath?: string | null; workspaceDir?: string | null } = {}) {
    this.storePath = options.storePath ?? null;
    this.workspaceDir = options.workspaceDir ?? null;
    this.load();
    this.ensureWorkspaceLayout();
  }

  setWorkspaceDir(dir: string | null): void {
    this.workspaceDir = dir;
    this.ensureWorkspaceLayout();
  }

  private ensureDirSafe(dirPath: string): void {
    try {
      if (!existsSync(dirPath)) {
        mkdirSync(dirPath, { recursive: true });
      }
    } catch {
      // Ignore permission errors in read-only test workspaces
    }
  }

  ensureWorkspaceLayout(): void {
    if (!this.workspaceDir) return;
    this.ensureDirSafe(join(this.workspaceDir, 'global'));
    this.ensureDirSafe(join(this.workspaceDir, 'users'));
    for (const user of this.users.values()) {
      if (user.role === 'agent') {
        this.ensureUserHome(user.id);
      }
    }
  }

  ensureUserHome(userId: string): void {
    if (!this.workspaceDir || userId === 'admin') return;
    const base = join(this.workspaceDir, 'users', userId);
    this.ensureDirSafe(base);
    this.ensureDirSafe(join(base, 'out'));
  }

  private load(): void {
    this.users.clear();
    if (this.storePath && existsSync(this.storePath)) {
      try {
        const raw = JSON.parse(readFileSync(this.storePath, 'utf8')) as Partial<PersistedUsersFile>;
        if (Array.isArray(raw.users)) {
          for (const item of raw.users) {
            if (!item || typeof item.id !== 'string' || !item.id.trim()) continue;
            const isAdmin = item.id === 'admin' || item.role === 'admin';
            const id = isAdmin ? 'admin' : item.id.trim();
            const perms: OsUserPermissions = isAdmin
              ? { ...ADMIN_PERMISSIONS }
              : {
                  desktopControl: item.permissions?.desktopControl !== false,
                  shellExec: item.permissions?.shellExec !== false,
                  globalReadWrite: item.permissions?.globalReadWrite !== false,
                  installApps: item.permissions?.installApps !== false,
                  systemAdmin: false,
                };
            const token =
              typeof item.token === 'string' && item.token.startsWith('hi0_u_')
                ? item.token
                : generateUserToken();
            const trustLevel: OsUserTrustLevel =
              item.trustLevel === 'collaborator' ||
              item.trustLevel === 'sandbox' ||
              item.trustLevel === 'readonly'
                ? item.trustLevel
                : inferTrustLevel(perms, isAdmin ? 'admin' : 'agent');

            const rawDisplayName =
              typeof item.displayName === 'string' && item.displayName.trim()
                ? item.displayName.trim()
                : isAdmin
                  ? 'Hi0 Admin'
                  : id;
            // Auto-migrate legacy persisted "Cursor" display name to "Grok Build"
            const migratedDisplayName =
              id === 'cursor' && /^cursor$/i.test(rawDisplayName) ? 'Grok Build' : rawDisplayName;

            this.users.set(id, {
              id,
              displayName: migratedDisplayName,
              role: isAdmin ? 'admin' : 'agent',
              source:
                item.source === 'builtin' || item.source === 'mcp-host' || item.source === 'manual'
                  ? item.source
                  : isAdmin
                    ? 'builtin'
                    : 'mcp-host',
              enabled: isAdmin ? true : item.enabled !== false,
              color:
                typeof item.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.color)
                  ? item.color
                  : resolveUserColor(id),
              trustLevel,
              homeDir: isAdmin ? 'global' : `users/${id}`,
              permissions: perms,
              credentialScopes: isAdmin
                ? ['*']
                : normalizeCredentialScopes(item.credentialScopes),
              token,
              tokenPreview: maskUserToken(token),
              createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
              lastSeenAt: typeof item.lastSeenAt === 'number' ? item.lastSeenAt : null,
              actionCount: typeof item.actionCount === 'number' ? item.actionCount : 0,
            });
          }
        }
      } catch {
        // Recover gracefully from corrupted users.json
      }
    }

    if (!this.users.has('admin')) {
      this.users.set('admin', makeDefaultAdmin());
    }
  }

  private save(): void {
    if (!this.storePath) return;
    try {
      const dir = dirname(this.storePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const payload: PersistedUsersFile = {
        version: 2,
        users: this.listInternal(),
      };
      const tmp = `${this.storePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.storePath);
    } catch {
      // Ignore write failures in constrained environments
    }
  }

  private listInternal(): OsUser[] {
    const arr = [...this.users.values()].map((u) => ({
      ...u,
      permissions: { ...u.permissions },
      credentialScopes: [...u.credentialScopes],
    }));
    arr.sort((a, b) => {
      if (a.role === 'admin' && b.role !== 'admin') return -1;
      if (b.role === 'admin' && a.role !== 'admin') return 1;
      return (b.lastSeenAt ?? b.createdAt) - (a.lastSeenAt ?? a.createdAt);
    });
    return arr;
  }

  list(): PublicOsUser[] {
    return this.listInternal().map(toPublicOsUser);
  }

  get(id: string): OsUser | null {
    const found = this.users.get(id);
    return found
      ? {
          ...found,
          permissions: { ...found.permissions },
          credentialScopes: [...found.credentialScopes],
        }
      : null;
  }

  resolveExisting(rawIdentity: string): OsUser | null {
    const clean = (rawIdentity || '').trim();
    if (!clean) return null;
    const lowerClean = clean.toLowerCase();
    // Never allow external callers to resolve the privileged built-in admin account by name
    if (lowerClean === 'admin' || lowerClean === 'hi0-builtin') return null;
    const normalized = normalizeUserIdentity(clean);
    if (normalized.id === 'admin') return null;
    const direct = this.users.get(clean);
    if (direct && direct.id !== 'admin') return this.get(direct.id);
    const matched = this.users.get(normalized.id);
    return matched && matched.id !== 'admin' ? this.get(matched.id) : null;
  }

  resolveByToken(rawToken: string): OsUser | null {
    const clean = (rawToken || '').trim();
    if (!clean || !clean.startsWith('hi0_u_')) return null;
    const cleanBuf = Buffer.from(clean, 'utf8');
    let matchedId: string | null = null;
    for (const user of this.users.values()) {
      const userBuf = Buffer.from(user.token, 'utf8');
      if (userBuf.length === cleanBuf.length && timingSafeEqual(userBuf, cleanBuf)) {
        matchedId = user.id;
      }
    }
    return matchedId ? this.get(matchedId) : null;
  }

  rotateToken(userId: string): { user: PublicOsUser; token: string } | null {
    const existing = this.users.get(userId);
    if (!existing) return null;
    const nextToken = generateUserToken();
    existing.token = nextToken;
    existing.tokenPreview = maskUserToken(nextToken);
    this.save();
    return { user: toPublicOsUser(existing), token: nextToken };
  }

  create(input: CreateOsUserInput): OsUser {
    const normalized = normalizeUserIdentity(input.id || input.displayName);
    if (normalized.id === 'admin') {
      throw new Error('Cannot create or overwrite built-in admin user');
    }
    const existing = this.users.get(normalized.id);
    if (existing) {
      if (input.displayName.trim()) {
        existing.displayName = input.displayName.trim();
      }
      if (input.trustLevel) {
        existing.trustLevel = input.trustLevel;
        existing.permissions = { ...TRUST_LEVEL_PERMISSIONS[input.trustLevel] };
      }
      if (input.permissions) {
        existing.permissions = {
          ...existing.permissions,
          ...input.permissions,
          systemAdmin: false,
        };
        existing.trustLevel = inferTrustLevel(existing.permissions, 'agent');
      }
      if (input.credentialScopes) {
        existing.credentialScopes = normalizeCredentialScopes(input.credentialScopes);
      }
      if (input.color && /^#[0-9a-fA-F]{6}$/.test(input.color)) {
        existing.color = input.color;
      }
      this.ensureUserHome(existing.id);
      this.save();
      return this.get(existing.id)!;
    }

    const trustLevel: OsUserTrustLevel = input.trustLevel ?? 'collaborator';
    const perms: OsUserPermissions = {
      ...TRUST_LEVEL_PERMISSIONS[trustLevel],
      ...(input.permissions ?? {}),
      systemAdmin: false,
    };
    const token = generateUserToken();
    const user: OsUser = {
      id: normalized.id,
      displayName: input.displayName.trim() || normalized.displayName,
      role: 'agent',
      source: input.source ?? 'manual',
      enabled: true,
      color:
        input.color && /^#[0-9a-fA-F]{6}$/.test(input.color)
          ? input.color
          : normalized.color,
      trustLevel: input.trustLevel ?? inferTrustLevel(perms, 'agent'),
      homeDir: `users/${normalized.id}`,
      permissions: perms,
      credentialScopes: normalizeCredentialScopes(input.credentialScopes),
      token,
      tokenPreview: maskUserToken(token),
      createdAt: Date.now(),
      lastSeenAt: null,
      actionCount: 0,
    };
    this.users.set(user.id, user);
    this.ensureUserHome(user.id);
    this.save();
    return this.get(user.id)!;
  }

  resolveOrCreate(rawIdentity: string, source: 'mcp-host' | 'manual' = 'mcp-host'): OsUser {
    const clean = (rawIdentity || '').trim();
    const lowerClean = clean.toLowerCase();
    if (lowerClean === 'admin' || lowerClean === 'hi0-builtin') {
      throw new Error('Cannot resolve or create built-in admin user');
    }
    const normalized = normalizeUserIdentity(clean);
    if (normalized.id === 'admin') {
      throw new Error('Cannot resolve or create built-in admin user');
    }
    const existing = this.users.get(normalized.id);
    if (existing) {
      this.ensureUserHome(existing.id);
      return this.get(existing.id)!;
    }
    return this.create({
      id: normalized.id,
      displayName: normalized.displayName,
      source,
    });
  }

  touch(userId: string, incrementAction = false): OsUser | null {
    const existing = this.users.get(userId);
    if (!existing) return null;
    existing.lastSeenAt = Date.now();
    if (incrementAction) {
      existing.actionCount += 1;
    }
    this.save();
    return this.get(existing.id);
  }

  update(userId: string, patch: UpdateOsUserInput): OsUser | null {
    const existing = this.users.get(userId);
    if (!existing) return null;
    if (existing.role === 'admin') {
      if (typeof patch.displayName === 'string' && patch.displayName.trim()) {
        existing.displayName = patch.displayName.trim();
        this.save();
      }
      return this.get(existing.id);
    }

    if (typeof patch.displayName === 'string' && patch.displayName.trim()) {
      existing.displayName = patch.displayName.trim();
    }
    if (typeof patch.enabled === 'boolean') {
      existing.enabled = patch.enabled;
    }
    if (patch.color && /^#[0-9a-fA-F]{6}$/.test(patch.color)) {
      existing.color = patch.color;
    }
    if (patch.trustLevel) {
      existing.trustLevel = patch.trustLevel;
      existing.permissions = { ...TRUST_LEVEL_PERMISSIONS[patch.trustLevel] };
    }
    if (patch.permissions && typeof patch.permissions === 'object') {
      existing.permissions = {
        ...existing.permissions,
        ...patch.permissions,
        systemAdmin: false,
      };
      if (!patch.trustLevel) {
        existing.trustLevel = inferTrustLevel(existing.permissions, 'agent');
      }
    }
    if (patch.credentialScopes !== undefined) {
      existing.credentialScopes = normalizeCredentialScopes(patch.credentialScopes);
    }
    this.save();
    return this.get(existing.id);
  }

  remove(userId: string): { ok: boolean; error?: string } {
    if (userId === 'admin') {
      return { ok: false, error: 'Cannot delete built-in admin user' };
    }
    if (!this.users.has(userId)) {
      return { ok: false, error: `User not found: ${userId}` };
    }
    this.users.delete(userId);
    this.save();
    return { ok: true };
  }

  checkToolAccess(user: OsUser, tool: string, input?: Record<string, unknown>): { allowed: boolean; reason?: string } {
    if (!user.enabled) {
      return { allowed: false, reason: `用户「${user.displayName}」已在 Hi0 Computer 中停用` };
    }
    if (user.role === 'admin') {
      return { allowed: true };
    }
    const isEmptyCodeViewerLaunch =
      tool === 'hi0_execute' &&
      (!input ||
        input.code === undefined ||
        (typeof input.code === 'string' && input.code.trim().length === 0));
    if (
      (tool === 'shell_exec' || (tool === 'hi0_execute' && !isEmptyCodeViewerLaunch)) &&
      !user.permissions.shellExec
    ) {
      return { allowed: false, reason: `用户「${user.displayName}」没有终端执行权限` };
    }
    if (
      tool === 'workspace_files' &&
      user.trustLevel === 'readonly' &&
      typeof input?.action === 'string' &&
      ['write', 'edit', 'mkdir', 'copy', 'delete', 'rename', 'link_host_folder'].includes(input.action)
    ) {
      return { allowed: false, reason: `只读用户「${user.displayName}」禁止写入或链接工作区文件` };
    }
    if (tool === 'human_takeover' && user.trustLevel === 'readonly') {
      return { allowed: false, reason: `只读用户「${user.displayName}」不能触发人类接管` };
    }
    if (
      (tool === 'app_launch' ||
        tool === 'app_window' ||
        tool === 'ui_observe' ||
        tool === 'ui_act' ||
        tool === 'ui_pointer' ||
        tool === 'ui_type' ||
        tool === 'ui_screenshot' ||
        tool === 'hi0_screenshot') &&
      !user.permissions.desktopControl
    ) {
      // Allow passive observation in readonly preset while blocking interactive GUI mutations
      if (
        user.trustLevel === 'readonly' &&
        (tool === 'ui_observe' || tool === 'ui_screenshot' || tool === 'hi0_screenshot')
      ) {
        return { allowed: true };
      }
      return { allowed: false, reason: `用户「${user.displayName}」没有桌面操控权限` };
    }
    return { allowed: true };
  }

  checkCredentialAccess(user: OsUser, domainOrKey: string): { allowed: boolean; reason?: string } {
    if (!user.enabled) {
      return { allowed: false, reason: `用户「${user.displayName}」已停用` };
    }
    if (user.role === 'admin' || user.credentialScopes.includes('*')) {
      return { allowed: true };
    }
    const clean = (domainOrKey || '')
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '');
    if (!clean) {
      return { allowed: false, reason: '缺少凭证域名' };
    }
    const matched = user.credentialScopes.some(
      (scope) => clean === scope || clean.endsWith(`.${scope}`),
    );
    if (!matched) {
      return {
        allowed: false,
        reason: `用户「${user.displayName}」未获授权使用「${clean}」凭证`,
      };
    }
    return { allowed: true };
  }

  containerHomePath(user: OsUser): string {
    return user.role === 'admin' ? '/workspace/global' : `/workspace/users/${user.id}`;
  }
}
