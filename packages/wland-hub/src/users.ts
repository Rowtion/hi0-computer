import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { maskSecretToken } from '@hi0/managed-agent';

type OsUserRole = 'admin' | 'agent';
export type OsUserTrustLevel = 'collaborator' | 'readonly';

interface OsUserPermissions {
  desktopControl: boolean;
  shellExec: boolean;
  systemAdmin: boolean;
}

export interface OsUser {
  id: string;
  name: string;
  displayName: string;
  role: OsUserRole;
  source: 'builtin' | 'mcp-host' | 'manual';
  enabled: boolean;
  readonly: boolean;
  color: string;
  trustLevel: OsUserTrustLevel;
  permissions: OsUserPermissions;
  token: string;
  tokenPreview: string;
  autoNamePending?: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  actionCount: number;
}

export type PublicOsUser = Omit<OsUser, 'token'>;

export interface CreateOsUserInput {
  id?: string;
  name?: string;
  displayName?: string;
  source?: 'mcp-host' | 'manual';
  color?: string;
  readonly?: boolean;
  autoNamePending?: boolean;
  trustLevel?: OsUserTrustLevel | 'sandbox';
  permissions?: Partial<Omit<OsUserPermissions, 'systemAdmin'>>;
}

export interface UpdateOsUserInput {
  name?: string;
  displayName?: string;
  enabled?: boolean;
  readonly?: boolean;
  color?: string;
  trustLevel?: OsUserTrustLevel | 'sandbox';
  permissions?: Partial<Omit<OsUserPermissions, 'systemAdmin'>>;
}

interface PersistedUsersFile {
  version: 3;
  users: OsUser[];
}

/** Only the 6 Tier-1 verified external AI clients carry branded identity defaults. */
const TIER1_AGENT_PROFILES: ReadonlyArray<{
  match: RegExp;
  id: string;
  displayName: string;
  color: string;
}> = [
  { match: /^(antigravity|agy)([-_\s]?(ide|cli|agent))?$/i, id: 'antigravity', displayName: 'Antigravity', color: '#14b8a6' },
  { match: /^(codex|chatgpt)([-_\s]?(cli|app|desktop))?$/i, id: 'codex', displayName: 'ChatGPT · Codex', color: '#10b981' },
  { match: /^claude[-_\s]?desktop$/i, id: 'claude-desktop', displayName: 'Claude Desktop', color: '#d97757' },
  { match: /^(cursor|grok[-_\s]?build)([-_\s]?(vscode|ide|agent))?$/i, id: 'cursor', displayName: 'Cursor', color: '#3b82f6' },
  { match: /^claude([-_\s]?code)?$/i, id: 'claude-code', displayName: 'Claude Code', color: '#f97316' },
  { match: /^gemini([-_\s]?cli)?$/i, id: 'gemini-cli', displayName: 'Gemini CLI', color: '#3186ff' },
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

const DEFAULT_TOUCH_FLUSH_MS = 60_000;

const TRUST_LEVEL_PERMISSIONS: Record<OsUserTrustLevel, Readonly<OsUserPermissions>> = {
  collaborator: {
    desktopControl: true,
    shellExec: true,
    systemAdmin: false,
  },
  readonly: {
    desktopControl: false,
    shellExec: false,
    systemAdmin: false,
  },
};

const ADMIN_PERMISSIONS: Readonly<OsUserPermissions> = {
  desktopControl: true,
  shellExec: true,
  systemAdmin: true,
};

function generateUserToken(): string {
  return `hi0_u_${randomBytes(12).toString('hex')}`;
}

interface TokenIndexEntry {
  userId: string;
  tokenBuf: Buffer;
}

const DUMMY_TOKEN_BUF = Buffer.from('hi0_u_000000000000000000000000', 'utf8');

function hashTokenDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function maskUserToken(token: string): string {
  return (
    maskSecretToken(token, {
      prefixLength: 10,
      suffixLength: 4,
      minRevealLength: 12,
      mask: '…',
      trim: false,
      emptyValue: 'hi0_u_••••',
      shortFallback: 'hi0_u_••••',
    }) ?? 'hi0_u_••••'
  );
}

function resolveUserColor(id: string): string {
  if (id === 'admin') return '#64748b';
  const known = TIER1_AGENT_PROFILES.find((p) => p.id === id);
  if (known) return known.color;
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return FALLBACK_USER_COLORS[Math.abs(hash) % FALLBACK_USER_COLORS.length]!;
}

function inferTrustLevel(perms: OsUserPermissions, role: OsUserRole): OsUserTrustLevel {
  if (role === 'admin') return 'collaborator';
  return !perms.desktopControl && !perms.shellExec ? 'readonly' : 'collaborator';
}

const RESERVED_SYSTEM_USER_IDS = new Set([
  'admin',
  'administrator',
  'hi0-admin',
  'hi0-builtin',
  'root',
  'system',
  'superuser',
]);

/**
 * Guard reserved OS/identity slugs against external registration or namespace collision
 * (defense-in-depth inspired by CVE-2026-160675).
 */
export function isReservedSystemUserId(raw: string | undefined): boolean {
  const clean = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return Boolean(clean) && RESERVED_SYSTEM_USER_IDS.has(clean);
}

export function normalizeUserIdentity(raw: string): { id: string; displayName: string; color: string } {
  const trimmed = (raw || '').trim();
  if (!trimmed || /^mcp-(http|stdio)$/i.test(trimmed)) {
    return { id: 'external-agent', displayName: 'External Agent', color: resolveUserColor('external-agent') };
  }
  if (/^(admin|hi0-admin|administrator)$/i.test(trimmed)) {
    return { id: 'admin', displayName: 'Hi0 Admin', color: '#64748b' };
  }
  for (const profile of TIER1_AGENT_PROFILES) {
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
    name: 'Hi0 Admin',
    displayName: 'Hi0 Admin',
    role: 'admin',
    source: 'builtin',
    enabled: true,
    readonly: false,
    color: '#64748b',
    trustLevel: 'collaborator',
    permissions: { ...ADMIN_PERMISSIONS },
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
  };
}

export class OsUserManager {
  private readonly storePath: string | null;
  private readonly touchFlushMs: number;
  private users = new Map<string, OsUser>();
  private tokenIndex = new Map<string, TokenIndexEntry>();
  private dirtyTouch = false;
  private touchFlushTimer: ReturnType<typeof setTimeout> | null = null;

  private indexUserToken(user: OsUser): void {
    this.tokenIndex.set(hashTokenDigest(user.token), {
      userId: user.id,
      tokenBuf: Buffer.from(user.token, 'utf8'),
    });
  }

  private unindexUserToken(token: string): void {
    this.tokenIndex.delete(hashTokenDigest(token));
  }

  constructor(options: { storePath?: string | null; touchFlushMs?: number } = {}) {
    this.storePath = options.storePath ?? null;
    this.touchFlushMs =
      typeof options.touchFlushMs === 'number' && Number.isFinite(options.touchFlushMs) && options.touchFlushMs >= 0
        ? options.touchFlushMs
        : DEFAULT_TOUCH_FLUSH_MS;
    this.load();
  }

  private load(): void {
    this.users.clear();
    this.tokenIndex.clear();
    if (this.storePath && existsSync(this.storePath)) {
      try {
        const raw = JSON.parse(readFileSync(this.storePath, 'utf8')) as {
          users?: Array<Partial<OsUser> & { permissions?: Partial<OsUserPermissions> }>;
        };
        if (Array.isArray(raw.users)) {
          for (const item of raw.users) {
            if (!item || typeof item.id !== 'string' || !item.id.trim()) continue;
            const isAdmin = item.id === 'admin' || item.role === 'admin';
            const id = isAdmin ? 'admin' : item.id.trim();
            const isReadonly = isAdmin
              ? false
              : item.readonly === true ||
                item.trustLevel === 'readonly' ||
                (item.permissions?.desktopControl === false && item.permissions?.shellExec === false);
            const perms: OsUserPermissions = isAdmin
              ? { ...ADMIN_PERMISSIONS }
              : isReadonly
                ? { ...TRUST_LEVEL_PERMISSIONS.readonly }
                : {
                    desktopControl: item.permissions?.desktopControl !== false,
                    shellExec: item.permissions?.shellExec !== false,
                    systemAdmin: false,
                  };
            const token =
              typeof item.token === 'string' && item.token.startsWith('hi0_u_')
                ? item.token
                : generateUserToken();
            const trustLevel: OsUserTrustLevel = isAdmin
              ? 'collaborator'
              : isReadonly
                ? 'readonly'
                : inferTrustLevel(perms, 'agent');

            const rawName =
              typeof item.displayName === 'string' && item.displayName.trim()
                ? item.displayName.trim()
                : typeof item.name === 'string' && item.name.trim()
                  ? item.name.trim()
                  : isAdmin
                    ? 'Hi0 Admin'
                    : id;
            const migratedName =
              id === 'cursor' && /^(cursor|grok[-_\s]?build)$/i.test(rawName)
                ? 'Cursor'
                : id === 'codex' && /^codex$/i.test(rawName)
                  ? 'ChatGPT · Codex'
                  : rawName;

            this.users.set(id, {
              id,
              name: migratedName,
              displayName: migratedName,
              role: isAdmin ? 'admin' : 'agent',
              source:
                item.source === 'builtin' || item.source === 'mcp-host' || item.source === 'manual'
                  ? item.source
                  : isAdmin
                    ? 'builtin'
                    : 'mcp-host',
              enabled: isAdmin ? true : item.enabled !== false,
              readonly: trustLevel === 'readonly',
              color:
                typeof item.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.color)
                  ? item.color
                  : resolveUserColor(id),
              trustLevel,
              permissions: perms,
              token,
              tokenPreview: maskUserToken(token),
              ...(item.autoNamePending === true ? { autoNamePending: true } : {}),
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
    for (const user of this.users.values()) {
      this.indexUserToken(user);
    }
  }

  private clearTouchTimer(): void {
    if (this.touchFlushTimer) {
      clearTimeout(this.touchFlushTimer);
      this.touchFlushTimer = null;
    }
  }

  private save(): void {
    this.dirtyTouch = false;
    this.clearTouchTimer();
    if (!this.storePath) return;
    try {
      const dir = dirname(this.storePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const payload: PersistedUsersFile = {
        version: 3,
        users: this.listInternal(),
      };
      const tmp = `${this.storePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        try {
          chmodSync(tmp, 0o600);
        } catch {
          // Non-fatal on restricted filesystems
        }
      }
      renameSync(tmp, this.storePath);
      if (process.platform !== 'win32') {
        try {
          chmodSync(this.storePath, 0o600);
        } catch {
          // Non-fatal on restricted filesystems
        }
      }
    } catch {
      // Ignore write failures in constrained environments
    }
  }

  private scheduleTouchFlush(): void {
    this.dirtyTouch = true;
    if (!this.storePath || this.touchFlushTimer) return;
    this.touchFlushTimer = setTimeout(() => {
      this.touchFlushTimer = null;
      if (this.dirtyTouch) {
        this.save();
      }
    }, this.touchFlushMs);
    this.touchFlushTimer.unref?.();
  }

  flush(): void {
    if (this.dirtyTouch) {
      this.save();
    } else {
      this.clearTouchTimer();
    }
  }

  close(): void {
    this.flush();
  }

  private listInternal(): OsUser[] {
    const arr = [...this.users.values()].map((u) => ({
      ...u,
      permissions: { ...u.permissions },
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
        }
      : null;
  }

  resolveExisting(rawIdentity: string): OsUser | null {
    const clean = (rawIdentity || '').trim();
    if (!clean) return null;
    if (isReservedSystemUserId(clean)) return null;
    const normalized = normalizeUserIdentity(clean);
    if (isReservedSystemUserId(normalized.id)) return null;
    const direct = this.users.get(clean);
    if (direct && !isReservedSystemUserId(direct.id)) return this.get(direct.id);
    const matched = this.users.get(normalized.id);
    return matched && !isReservedSystemUserId(matched.id) ? this.get(matched.id) : null;
  }

  resolveByToken(rawToken: string): OsUser | null {
    const clean = (rawToken || '').trim();
    if (!clean || !clean.startsWith('hi0_u_')) return null;
    const cleanBuf = Buffer.from(clean, 'utf8');
    const entry = this.tokenIndex.get(hashTokenDigest(clean));
    if (!entry) {
      const dummy =
        cleanBuf.length === DUMMY_TOKEN_BUF.length ? DUMMY_TOKEN_BUF : Buffer.alloc(cleanBuf.length);
      timingSafeEqual(cleanBuf, dummy);
      return null;
    }
    if (entry.tokenBuf.length !== cleanBuf.length) {
      const dummy = Buffer.alloc(cleanBuf.length);
      timingSafeEqual(cleanBuf, dummy);
      return null;
    }
    if (!timingSafeEqual(entry.tokenBuf, cleanBuf)) {
      return null;
    }
    return this.get(entry.userId);
  }

  rotateToken(userId: string): { user: PublicOsUser; token: string } | null {
    const existing = this.users.get(userId);
    if (!existing) return null;
    this.unindexUserToken(existing.token);
    const nextToken = generateUserToken();
    existing.token = nextToken;
    existing.tokenPreview = maskUserToken(nextToken);
    this.indexUserToken(existing);
    this.save();
    return { user: toPublicOsUser(existing), token: nextToken };
  }

  create(input: CreateOsUserInput): OsUser {
    const rawName = (input.displayName ?? input.name ?? '').trim();
    if (isReservedSystemUserId(input.id) || isReservedSystemUserId(rawName)) {
      throw new Error('Cannot create or overwrite reserved system user');
    }
    const normalized = normalizeUserIdentity(input.id || rawName);
    if (isReservedSystemUserId(normalized.id)) {
      throw new Error('Cannot create or overwrite reserved system user');
    }
    const requestedReadonly =
      typeof input.readonly === 'boolean'
        ? input.readonly
        : input.trustLevel === 'readonly'
          ? true
          : input.trustLevel === 'collaborator' || input.trustLevel === 'sandbox'
            ? false
            : undefined;
    const existing = this.users.get(normalized.id);
    if (existing) {
      if (rawName) {
        existing.name = rawName;
        existing.displayName = rawName;
      }
      if (requestedReadonly !== undefined) {
        existing.readonly = requestedReadonly;
        existing.trustLevel = requestedReadonly ? 'readonly' : 'collaborator';
        existing.permissions = { ...TRUST_LEVEL_PERMISSIONS[existing.trustLevel] };
      }
      if (input.permissions) {
        existing.permissions = {
          ...existing.permissions,
          ...input.permissions,
          systemAdmin: false,
        };
        existing.trustLevel = inferTrustLevel(existing.permissions, 'agent');
        existing.readonly = existing.trustLevel === 'readonly';
      }
      if (input.color && /^#[0-9a-fA-F]{6}$/.test(input.color)) {
        existing.color = input.color;
      }
      this.save();
      return this.get(existing.id)!;
    }

    const baseTrust: OsUserTrustLevel = requestedReadonly ? 'readonly' : 'collaborator';
    const perms: OsUserPermissions = {
      ...TRUST_LEVEL_PERMISSIONS[baseTrust],
      ...(input.permissions ?? {}),
      systemAdmin: false,
    };
    const trustLevel = requestedReadonly !== undefined && !input.permissions
      ? baseTrust
      : inferTrustLevel(perms, 'agent');
    const resolvedName = rawName || normalized.displayName;
    const token = generateUserToken();
    const user: OsUser = {
      id: normalized.id,
      name: resolvedName,
      displayName: resolvedName,
      role: 'agent',
      source: input.source ?? 'manual',
      enabled: true,
      readonly: trustLevel === 'readonly',
      color:
        input.color && /^#[0-9a-fA-F]{6}$/.test(input.color)
          ? input.color
          : normalized.color,
      trustLevel,
      permissions: perms,
      token,
      tokenPreview: maskUserToken(token),
      ...(input.autoNamePending ? { autoNamePending: true } : {}),
      createdAt: Date.now(),
      lastSeenAt: null,
      actionCount: 0,
    };
    this.users.set(user.id, user);
    this.indexUserToken(user);
    this.save();
    return this.get(user.id)!;
  }

  resolveOrCreate(rawIdentity: string, source: 'mcp-host' | 'manual' = 'mcp-host'): OsUser {
    const clean = (rawIdentity || '').trim();
    if (isReservedSystemUserId(clean)) {
      throw new Error('Cannot resolve or create reserved system user');
    }
    const normalized = normalizeUserIdentity(clean);
    if (isReservedSystemUserId(normalized.id)) {
      throw new Error('Cannot resolve or create reserved system user');
    }
    const existing = this.users.get(normalized.id);
    if (existing) {
      return this.get(existing.id)!;
    }
    return this.create({
      id: normalized.id,
      displayName: normalized.displayName,
      source,
    });
  }

  /**
   * Update `lastSeenAt` (and optionally `actionCount`) in memory and schedule a
   * debounced persistence flush (>= 60s) so hot MCP calls never perform sync disk I/O.
   */
  touch(userId: string, incrementAction = false): OsUser | null {
    const existing = this.users.get(userId);
    if (!existing) return null;
    existing.lastSeenAt = Date.now();
    if (incrementAction) {
      existing.actionCount += 1;
    }
    this.scheduleTouchFlush();
    return this.get(existing.id);
  }

  claimAutoName(userId: string, rawClientName: string): OsUser | null {
    const existing = this.users.get(userId);
    if (!existing || existing.role !== 'agent' || !existing.autoNamePending) {
      return null;
    }
    const cleaned = rawClientName
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 48);
    if (!cleaned) return null;
    const lower = cleaned.toLowerCase();
    const genericNames = new Set([
      'mcp-http',
      'mcp-stdio',
      'mcp',
      'mcp-client',
      'client',
      'unknown',
      'agent',
      'custom-agent',
      'custom agent',
      'new-agent',
      'new agent',
      'curl',
      'fetch',
      'http',
      'node',
      'python',
      'admin',
      'hi0',
      'hi0-builtin',
      'hi0-computer',
    ]);
    if (genericNames.has(lower)) return null;
    existing.name = cleaned;
    existing.displayName = cleaned;
    delete existing.autoNamePending;
    this.save();
    return this.get(existing.id);
  }

  update(userId: string, patch: UpdateOsUserInput): OsUser | null {
    const existing = this.users.get(userId);
    if (!existing) return null;
    const nextName = (patch.displayName ?? patch.name ?? '').trim();
    if (existing.role === 'admin') {
      if (nextName) {
        existing.name = nextName;
        existing.displayName = nextName;
        this.save();
      }
      return this.get(existing.id);
    }

    if (nextName) {
      existing.name = nextName;
      existing.displayName = nextName;
      delete existing.autoNamePending;
    }
    if (typeof patch.enabled === 'boolean') {
      existing.enabled = patch.enabled;
    }
    if (patch.color && /^#[0-9a-fA-F]{6}$/.test(patch.color)) {
      existing.color = patch.color;
    }
    if (typeof patch.readonly === 'boolean') {
      existing.readonly = patch.readonly;
      existing.trustLevel = patch.readonly ? 'readonly' : 'collaborator';
      existing.permissions = { ...TRUST_LEVEL_PERMISSIONS[existing.trustLevel] };
    } else if (patch.trustLevel) {
      const normalizedTrust: OsUserTrustLevel = patch.trustLevel === 'readonly' ? 'readonly' : 'collaborator';
      existing.trustLevel = normalizedTrust;
      existing.readonly = normalizedTrust === 'readonly';
      existing.permissions = { ...TRUST_LEVEL_PERMISSIONS[normalizedTrust] };
    }
    if (patch.permissions && typeof patch.permissions === 'object') {
      existing.permissions = {
        ...existing.permissions,
        ...patch.permissions,
        systemAdmin: false,
      };
      if (typeof patch.readonly !== 'boolean' && !patch.trustLevel) {
        existing.trustLevel = inferTrustLevel(existing.permissions, 'agent');
        existing.readonly = existing.trustLevel === 'readonly';
      }
    }
    this.save();
    return this.get(existing.id);
  }

  remove(userId: string): { ok: boolean; error?: string } {
    if (userId === 'admin') {
      return { ok: false, error: 'Cannot delete built-in admin user' };
    }
    const existing = this.users.get(userId);
    if (!existing) {
      return { ok: false, error: `User not found: ${userId}` };
    }
    this.unindexUserToken(existing.token);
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
    const isReadonly = user.readonly || user.trustLevel === 'readonly';
    const isEmptyCodeViewerLaunch =
      tool === 'hi0_execute' &&
      (!input ||
        input.code === undefined ||
        (typeof input.code === 'string' && input.code.trim().length === 0));
    if (
      (tool === 'shell_exec' || (tool === 'hi0_execute' && !isEmptyCodeViewerLaunch)) &&
      (isReadonly || !user.permissions.shellExec)
    ) {
      return { allowed: false, reason: `用户「${user.displayName}」没有终端执行权限` };
    }
    if (
      tool === 'workspace_files' &&
      isReadonly &&
      typeof input?.action === 'string' &&
      ['write', 'edit', 'mkdir', 'copy', 'delete', 'rename', 'link_host_folder'].includes(input.action)
    ) {
      return { allowed: false, reason: `只读用户「${user.displayName}」禁止写入或链接工作区文件` };
    }
    if (tool === 'human_takeover' && isReadonly) {
      return { allowed: false, reason: `只读用户「${user.displayName}」不能触发人类接管` };
    }
    if (tool === 'hi0_artifact_publish' && isReadonly) {
      return { allowed: false, reason: `只读用户「${user.displayName}」不能发布或修改 Artifact` };
    }
    if (
      tool === 'hi0_artifact_data' &&
      isReadonly &&
      typeof input?.op === 'string' &&
      ['set', 'update', 'add', 'delete', 'batch'].includes(input.op)
    ) {
      return { allowed: false, reason: `只读用户「${user.displayName}」禁止写入 Artifact 数据库` };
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
      (isReadonly || !user.permissions.desktopControl)
    ) {
      if (isReadonly && (tool === 'ui_observe' || tool === 'ui_screenshot' || tool === 'hi0_screenshot')) {
        return { allowed: true };
      }
      return { allowed: false, reason: `用户「${user.displayName}」没有桌面操控权限` };
    }
    return { allowed: true };
  }
}
