import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, inflateRawSync } from 'node:zlib';
import { readUserProfileEntries, USER_PROFILE_REL_PATH } from '@hi0/managed-agent';
import { buildZipArchive, type ZipEntryInput } from './artifacts/artifact-exporter.js';
import type { ArtifactService } from './artifacts/artifact-service.js';
import { isValidArtifactId } from './artifacts/artifact-store.js';
import type { HostConnectorVault } from './connectors/connector-vault.js';
import type { ManagedAgentHost } from './managed-agent-host.js';
import type { NetworkEgressApplyStatus, NetworkEgressPolicy } from './network-egress.js';
import { redactProxyCredentials, validateProxyUrl } from './proxy-fetch.js';
import { redactSecretText } from './redaction.js';
import type { OnboardingSceneId, SystemPreferences } from './routes/system-routes.js';
import { CURRENT_HI0_VERSION } from './update-checker.js';

export const MAX_BACKUP_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_UNCOMPRESSED_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 10_000;
const BACKUP_FORMAT = 'hi0-workspace-backup' as const;
const BACKUP_SCHEMA_VERSION = 1 as const;
const MANIFEST_ENTRY_NAME = 'manifest.json';
const PREFERENCES_ENTRY_NAME = 'preferences.json';
const SQLITE_ENTRY_NAME = 'managed-agent.sqlite';
const USER_PROFILE_ENTRY_NAME = 'user-profile.md';
const CONNECTORS_ENTRY_NAME = 'connectors.json';
const ARTIFACTS_IGNORED_FILES = new Set([
  '.secret',
  '.share-owner-key',
  '.migrated-v1',
  '.DS_Store',
  'Thumbs.db',
]);

export class WorkspaceBackupError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WorkspaceBackupError';
    this.status = status;
    this.code = code;
  }
}

interface BackupCounts {
  preferences: number;
  conversations: number;
  memories: number;
  providerProfiles: number;
  connectorConfigs: number;
  artifacts: number;
}

interface BackupManifestFileEntry {
  path: string;
  bytes: number;
  sha256: string;
}

interface WorkspaceBackupManifest {
  format: typeof BACKUP_FORMAT;
  schemaVersion: typeof BACKUP_SCHEMA_VERSION;
  createdAt: string;
  appVersion: string;
  excludedSecrets: true;
  counts: BackupCounts;
  files: BackupManifestFileEntry[];
}

export interface WorkspaceBackupDeps {
  baseDataDir?: string | null;
  preferencesStorePath: string | null;
  getSystemPreferences: () => SystemPreferences;
  saveSystemPreferences: (next: SystemPreferences) => void;
  normalizeLanguage: (value: unknown, fallback: string) => string;
  normalizeNetworkPrefs: (
    value: unknown,
    fallback: SystemPreferences['network'],
  ) => SystemPreferences['network'];
  normalizeScenes: (value: unknown, fallback: OnboardingSceneId[]) => OnboardingSceneId[];
  normalizeLiveVoicePrefs?: (
    raw: unknown,
    fallback: SystemPreferences['liveVoice'],
  ) => NonNullable<SystemPreferences['liveVoice']>;
  applyAndRecordEgressPolicy?: (policy: NetworkEgressPolicy) => Promise<NetworkEgressApplyStatus>;
  onThemeChanged?: (payload: {
    theme: 'light' | 'dark';
    preference: 'light' | 'dark' | 'system';
    source: string;
  }) => Promise<void> | void;
  onLocaleChanged?: (payload: { locale: string; source: string }) => void;
  getConnectorVault?: () => HostConnectorVault | null;
  getArtifactService?: () => ArtifactService | null;
  getManagedAgentHost?: () => ManagedAgentHost | null;
}

interface ParsedZipEntry {
  name: string;
  data: Buffer;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function normalizeArchiveEntryPath(raw: string): string | null {
  if (!raw || raw.includes('\0') || raw.includes('\\') || raw.startsWith('/')) {
    return null;
  }
  if (/^[a-zA-Z]:/.test(raw)) return null;
  const cleaned = posix.normalize(raw);
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned === '..' ||
    cleaned.startsWith('../') ||
    cleaned.startsWith('/')
  ) {
    return null;
  }
  const segments = cleaned.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  return cleaned;
}

function looksLikeSupportBundle(buf: Buffer): boolean {
  if (buf.length === 0 || buf.length > 16 * 1024 * 1024) return false;
  // Quick leading byte check for JSON object
  let idx = 0;
  while (idx < buf.length && idx < 64) {
    const b = buf[idx]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      idx += 1;
      continue;
    }
    if (b !== 0x7b) return false; // '{'
    break;
  }
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        'doctor' in parsed &&
        'logs' in parsed &&
        parsed.redacted === true,
    );
  } catch {
    return false;
  }
}

function parseZipArchive(buf: Buffer): Map<string, ParsedZipEntry> {
  if (buf.length < 22) {
    throw new WorkspaceBackupError(
      400,
      'INVALID_ARCHIVE',
      'Archive is too small or corrupted. Select a valid .hi0backup file.',
    );
  }

  // Locate End of Central Directory (EOCD) record (signature 0x06054b50)
  const minEocdOffset = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minEocdOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    if (looksLikeSupportBundle(buf)) {
      throw new WorkspaceBackupError(
        400,
        'SUPPORT_BUNDLE_NOT_BACKUP',
        'This file is a diagnostic support bundle, not a Hi0 workspace backup (.hi0backup).',
      );
    }
    throw new WorkspaceBackupError(
      400,
      'INVALID_ARCHIVE',
      'Selected file is not a valid .hi0backup archive.',
    );
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new WorkspaceBackupError(
      400,
      'ARCHIVE_TOO_MANY_ENTRIES',
      `Backup archive contains too many files (${totalEntries}).`,
    );
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new WorkspaceBackupError(
      400,
      'CORRUPTED_ARCHIVE',
      'Backup archive directory table is truncated or corrupted.',
    );
  }

  const entries = new Map<string, ParsedZipEntry>();
  let cursor = centralDirOffset;
  let totalUncompressed = 0;
  let actualUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize) {
      throw new WorkspaceBackupError(
        400,
        'CORRUPTED_ARCHIVE',
        'Backup archive central directory is truncated.',
      );
    }
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new WorkspaceBackupError(
        400,
        'CORRUPTED_ARCHIVE',
        'Backup archive central directory signature is invalid.',
      );
    }

    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > centralDirOffset + centralDirSize) {
      throw new WorkspaceBackupError(
        400,
        'CORRUPTED_ARCHIVE',
        'Backup archive entry header exceeds directory bounds.',
      );
    }
    const rawName = buf.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    // Reject Unix symbolic-link entries inside ZIP archives
    const hostSystem = versionMadeBy >>> 8;
    const unixFileType = (externalAttr >>> 16) & 0o170000;
    if (hostSystem === 3 && unixFileType === 0o120000) {
      throw new WorkspaceBackupError(
        400,
        'FORBIDDEN_SYMLINK',
        `Backup archive must not contain symbolic links: ${rawName}`,
      );
    }

    // Skip explicit directory entries
    if (rawName.endsWith('/')) continue;

    const normalizedName = normalizeArchiveEntryPath(rawName);
    if (!normalizedName) {
      throw new WorkspaceBackupError(
        400,
        'INVALID_ENTRY_PATH',
        `Backup archive contains an unsafe file path: ${rawName}`,
      );
    }
    if (entries.has(normalizedName)) {
      throw new WorkspaceBackupError(
        400,
        'DUPLICATE_ENTRY',
        `Backup archive contains duplicate file entry: ${normalizedName}`,
      );
    }

    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_TOTAL_BYTES) {
      throw new WorkspaceBackupError(
        400,
        'ARCHIVE_TOO_LARGE',
        'Backup archive uncompressed size exceeds safety limit.',
      );
    }

    if (localOffset + 30 > centralDirOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new WorkspaceBackupError(
        400,
        'CORRUPTED_ARCHIVE',
        `Backup archive local file header is invalid for ${normalizedName}.`,
      );
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > centralDirOffset) {
      throw new WorkspaceBackupError(
        400,
        'CORRUPTED_ARCHIVE',
        `Backup archive payload is truncated for ${normalizedName}.`,
      );
    }

    const remainingBudget = MAX_UNCOMPRESSED_TOTAL_BYTES - actualUncompressed;
    if (remainingBudget < 0) {
      throw new WorkspaceBackupError(
        400,
        'ARCHIVE_TOO_LARGE',
        'Backup archive uncompressed size exceeds safety limit.',
      );
    }
    const maxEntryInflateBytes = Math.min(uncompSize + 1, remainingBudget + 1);
    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      if (compressed.length > remainingBudget) {
        throw new WorkspaceBackupError(
          400,
          'ARCHIVE_TOO_LARGE',
          'Backup archive uncompressed size exceeds safety limit.',
        );
      }
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: maxEntryInflateBytes });
      } catch {
        throw new WorkspaceBackupError(
          400,
          'CORRUPTED_ARCHIVE',
          `Failed to decompress ${normalizedName} from backup archive.`,
        );
      }
    } else {
      throw new WorkspaceBackupError(
        400,
        'UNSUPPORTED_COMPRESSION',
        `Unsupported compression method (${method}) for ${normalizedName}.`,
      );
    }

    actualUncompressed += data.length;
    if (actualUncompressed > MAX_UNCOMPRESSED_TOTAL_BYTES) {
      throw new WorkspaceBackupError(
        400,
        'ARCHIVE_TOO_LARGE',
        'Backup archive uncompressed size exceeds safety limit.',
      );
    }

    if (data.length !== uncompSize) {
      throw new WorkspaceBackupError(
        400,
        'CORRUPTED_ARCHIVE',
        `Decompressed size mismatch for ${normalizedName}.`,
      );
    }
    if (crc32(data) !== expectedCrc) {
      throw new WorkspaceBackupError(
        400,
        'CHECKSUM_MISMATCH',
        `CRC checksum verification failed for ${normalizedName}.`,
      );
    }

    entries.set(normalizedName, { name: normalizedName, data });
  }

  return entries;
}

function countConfiguredConnectors(snapshot: {
  github?: {
    appId?: number | null;
    appSlug?: string | null;
    identityLabel?: string | null;
    allowedRepos?: readonly string[];
  };
  slack?: {
    botUserId?: string | null;
    teamName?: string | null;
    identityLabel?: string | null;
    allowedChannels?: readonly string[];
  };
  telegram?: {
    botId?: number | null;
    botUsername?: string | null;
    identityLabel?: string | null;
    allowedChatIds?: readonly string[];
  };
}): { count: number; configuredNames: string[] } {
  const configuredNames: string[] = [];
  if (
    snapshot.github &&
    (snapshot.github.appId !== null ||
      Boolean(snapshot.github.appSlug) ||
      Boolean(snapshot.github.identityLabel) ||
      (snapshot.github.allowedRepos?.length ?? 0) > 0)
  ) {
    configuredNames.push('github');
  }
  if (
    snapshot.slack &&
    (Boolean(snapshot.slack.botUserId) ||
      Boolean(snapshot.slack.teamName) ||
      Boolean(snapshot.slack.identityLabel) ||
      (snapshot.slack.allowedChannels?.length ?? 0) > 0)
  ) {
    configuredNames.push('slack');
  }
  if (
    snapshot.telegram &&
    (snapshot.telegram.botId !== null ||
      Boolean(snapshot.telegram.botUsername) ||
      Boolean(snapshot.telegram.identityLabel) ||
      (snapshot.telegram.allowedChatIds?.length ?? 0) > 0)
  ) {
    configuredNames.push('telegram');
  }
  return { count: configuredNames.length, configuredNames };
}

function countUserProfileLines(rawMarkdown: string): number {
  let count = 0;
  for (const line of rawMarkdown.split(/\r?\n/)) {
    const match = /^\s*[-*]\s+(.+)$/.exec(line);
    if (match?.[1]?.trim()) {
      count += 1;
    }
  }
  return count;
}

function collectArtifactFiles(
  artifactService: ArtifactService | null,
): { entries: ZipEntryInput[]; artifactCount: number } {
  if (!artifactService) return { entries: [], artifactCount: 0 };
  const rootDir = artifactService.store.getArtifactsRootDir();
  const hostStateDir = artifactService.store.getHostArtifactStateDir();
  if (!hostStateDir || !existsSync(hostStateDir)) {
    return { entries: [], artifactCount: 0 };
  }

  // Checkpoint and close open WAL-mode artifact DB handles before reading data.db files
  artifactService.db.closeAll();

  const ids = artifactService.store.listAllIds();
  const entries: ZipEntryInput[] = [];
  let artifactCount = 0;

  const walk = (absDir: string, archivePrefix: string, isArtifactRoot: boolean): void => {
    const dirents = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const ent of dirents) {
      if (
        ARTIFACTS_IGNORED_FILES.has(ent.name) ||
        ent.name.endsWith('.tmp') ||
        ent.name.endsWith('-wal') ||
        ent.name.endsWith('-shm')
      ) {
        continue;
      }
      // Never trust or export a guest-planted meta.json from <spaceDir>; authoritative meta.json comes from hostStateDir
      if (isArtifactRoot && ent.name === 'meta.json') {
        continue;
      }
      const absPath = join(absDir, ent.name);
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) continue;
      const relArchivePath = `${archivePrefix}/${ent.name}`;
      if (st.isDirectory()) {
        walk(absPath, relArchivePath, false);
      } else if (st.isFile()) {
        entries.push({
          name: relArchivePath,
          data: readFileSync(absPath),
        });
      }
    }
  };

  for (const id of ids) {
    if (!isValidArtifactId(id)) continue;
    const beforeLen = entries.length;
    const hostMetaPath = join(hostStateDir, id, 'meta.json');
    if (existsSync(hostMetaPath)) {
      const st = lstatSync(hostMetaPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        entries.push({
          name: `artifacts/${id}/meta.json`,
          data: readFileSync(hostMetaPath),
        });
      }
    }
    if (rootDir) {
      const artDir = join(rootDir, id);
      if (existsSync(artDir)) {
        walk(artDir, `artifacts/${id}`, true);
      }
    }
    if (entries.length > beforeLen) {
      artifactCount += 1;
    }
  }

  return { entries, artifactCount };
}

function inspectSqliteBuffer(sqliteBuf: Buffer): {
  conversations: number;
  providerProfiles: number;
  providerIds: string[];
} {
  if (
    sqliteBuf.byteLength < 16 ||
    sqliteBuf.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0'
  ) {
    throw new WorkspaceBackupError(
      400,
      'CORRUPTED_DATABASE',
      'Backup database does not have a valid SQLite 3 file signature.',
    );
  }
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-backup-inspect-'));
  const dbPath = join(workDir, 'inspect.sqlite');
  let db: DatabaseSync | null = null;
  try {
    writeFileSync(dbPath, sqliteBuf, { mode: 0o600 });
    db = new DatabaseSync(dbPath, { readOnly: true });
    const check = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    if (check?.quick_check !== 'ok') {
      throw new WorkspaceBackupError(
        400,
        'CORRUPTED_DATABASE',
        'Backup database failed SQLite integrity verification.',
      );
    }
    const tables = new Set(
      (
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .all() as Array<{ name?: string }>
      )
        .map((r) => r.name ?? '')
        .filter(Boolean),
    );
    if (!tables.has('managed_sessions') || !tables.has('provider_credentials')) {
      throw new WorkspaceBackupError(
        400,
        'INVALID_DATABASE_SCHEMA',
        'Backup database is missing required Hi0 workspace tables.',
      );
    }
    const convRow = db.prepare('SELECT COUNT(*) AS cnt FROM managed_sessions').get() as
      | { cnt?: number }
      | undefined;
    const provRows = db
      .prepare('SELECT provider_id FROM provider_credentials ORDER BY provider_id ASC')
      .all() as Array<{ provider_id?: string }>;
    const providerIds = provRows
      .map((r) => (typeof r.provider_id === 'string' ? r.provider_id : ''))
      .filter(Boolean);

    return {
      conversations: Number(convRow?.cnt ?? 0),
      providerProfiles: providerIds.length,
      providerIds,
    };
  } catch (err) {
    if (err instanceof WorkspaceBackupError) throw err;
    throw new WorkspaceBackupError(
      400,
      'CORRUPTED_DATABASE',
      'Backup database could not be opened as a valid SQLite snapshot.',
    );
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function getWorkspaceBackupSummary(deps: WorkspaceBackupDeps): {
  counts: BackupCounts;
  appVersion: string;
} {
  const managedHost = deps.getManagedAgentHost?.() ?? null;
  let conversations = 0;
  let providerProfiles = 0;

  if (managedHost) {
    try {
      conversations = managedHost.listSessions(10_000).sessions.length;
    } catch {
      conversations = 0;
    }
    try {
      const providers = managedHost.getProviders();
      const ids = new Set<string>(Object.keys(providers.config.configuredProviders ?? {}));
      for (const custom of providers.config.customProfiles ?? []) {
        if (custom?.id) ids.add(custom.id);
      }
      providerProfiles = ids.size;
    } catch {
      providerProfiles = 0;
    }
  }

  const memories = deps.baseDataDir ? readUserProfileEntries(deps.baseDataDir).length : 0;
  const connectorVault = deps.getConnectorVault?.() ?? null;
  const connectorConfigs = connectorVault
    ? countConfiguredConnectors(connectorVault.exportNonSecretMetadata()).count
    : 0;
  const artifactService = deps.getArtifactService?.() ?? null;
  const artifacts = artifactService ? artifactService.store.listAllIds().length : 0;

  return {
    counts: {
      preferences: 1,
      conversations,
      memories,
      providerProfiles,
      connectorConfigs,
      artifacts,
    },
    appVersion: CURRENT_HI0_VERSION,
  };
}

export function exportWorkspaceBackupArchive(deps: WorkspaceBackupDeps): {
  filename: string;
  archive: Buffer;
  manifest: WorkspaceBackupManifest;
} {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-backup-export-'));
  try {
    const payloadEntries: ZipEntryInput[] = [];

    // 1. Preferences (scrub any embedded outbound proxy credentials before export)
    const rawPreferences = deps.getSystemPreferences();
    const safePreferences: SystemPreferences = {
      ...rawPreferences,
      network: {
        ...rawPreferences.network,
        ...(typeof rawPreferences.network?.proxyUrl === 'string' && rawPreferences.network.proxyUrl
          ? { proxyUrl: redactProxyCredentials(rawPreferences.network.proxyUrl) }
          : {}),
      },
    };
    const prefsBuf = Buffer.from(`${JSON.stringify(safePreferences, null, 2)}\n`, 'utf8');
    payloadEntries.push({ name: PREFERENCES_ENTRY_NAME, data: prefsBuf });

    // 2. Consistent SQLite snapshot with all secret columns scrubbed + re-vacuumed
    let conversations = 0;
    let providerProfiles = 0;
    const managedHost = deps.getManagedAgentHost?.() ?? null;
    if (managedHost?.exportSqliteSnapshot) {
      const rawSnapPath = join(workDir, 'managed-agent.raw.sqlite');
      managedHost.exportSqliteSnapshot(rawSnapPath);
      const scrubDb = new DatabaseSync(rawSnapPath);
      try {
        const hasScrubTable = (table: string): boolean =>
          Boolean(scrubDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table));
        const now = Date.now();
        if (hasScrubTable('provider_credentials')) {
          scrubDb.exec(`UPDATE provider_credentials SET api_key = NULL, oauth_access_token = NULL, oauth_refresh_token = NULL`);
          const provRow = scrubDb.prepare('SELECT COUNT(*) AS cnt FROM provider_credentials').get() as { cnt?: number } | undefined;
          providerProfiles = Number(provRow?.cnt ?? 0);
        }
        if (hasScrubTable('managed_sessions')) {
          scrubDb
            .prepare(`UPDATE managed_sessions SET status = 'idle', pending_question_json = NULL, updated_at = ? WHERE status IN ('running', 'waiting_question', 'waiting_human')`)
            .run(now);
          const convRow = scrubDb.prepare('SELECT COUNT(*) AS cnt FROM managed_sessions').get() as { cnt?: number } | undefined;
          conversations = Number(convRow?.cnt ?? 0);
        }
        if (hasScrubTable('managed_task_queue')) {
          scrubDb
            .prepare(`UPDATE managed_task_queue SET status = 'failed', error = COALESCE(error, 'Interrupted by backup snapshot'), completed_at = COALESCE(completed_at, ?), updated_at = ? WHERE status = 'running'`)
            .run(now, now);
        }
        if (hasScrubTable('fx_world_queue')) {
          scrubDb
            .prepare(`UPDATE fx_world_queue SET status = 'pending', available_at = ?, boot_id = NULL, updated_at = ? WHERE status = 'delivering'`)
            .run(now, now);
        }
        if (hasScrubTable('fx_side_effect_ledger')) {
          scrubDb
            .prepare(`UPDATE fx_side_effect_ledger SET outcome = 'unknown', error_message = COALESCE(error_message, 'Backup snapshot captured before tool receipt was recorded'), updated_at = ? WHERE outcome = 'in_flight'`)
            .run(now);
        }
        // Purge free pages so no residual secret bytes survive in unallocated SQLite space
        scrubDb.exec('VACUUM');
      } finally {
        scrubDb.close();
      }
      payloadEntries.push({
        name: SQLITE_ENTRY_NAME,
        data: readFileSync(rawSnapPath),
      });
    }

    // 3. User profile memories
    let memories = 0;
    if (deps.baseDataDir) {
      const profilePath = join(resolve(deps.baseDataDir), USER_PROFILE_REL_PATH);
      if (existsSync(profilePath)) {
        const rawProfile = redactSecretText(readFileSync(profilePath, 'utf8'));
        memories = countUserProfileLines(rawProfile);
        payloadEntries.push({
          name: USER_PROFILE_ENTRY_NAME,
          data: Buffer.from(rawProfile, 'utf8'),
        });
      }
    }

    // 4. Non-secret connector metadata & approval policy
    let connectorConfigs = 0;
    const connectorVault = deps.getConnectorVault?.() ?? null;
    if (connectorVault) {
      const nonSecretConnectors = connectorVault.exportNonSecretMetadata();
      connectorConfigs = countConfiguredConnectors(nonSecretConnectors).count;
      payloadEntries.push({
        name: CONNECTORS_ENTRY_NAME,
        data: Buffer.from(`${JSON.stringify(nonSecretConnectors, null, 2)}\n`, 'utf8'),
      });
    }

    // 5. Published artifact bundles (strictly excluding .secret)
    const artifactService = deps.getArtifactService?.() ?? null;
    const { entries: artifactEntries, artifactCount } = collectArtifactFiles(artifactService);
    payloadEntries.push(...artifactEntries);

    // 6. Build manifest with SHA-256 checksums for every payload file
    const createdAt = new Date().toISOString();
    const manifestFiles: BackupManifestFileEntry[] = payloadEntries.map((entry) => ({
      path: entry.name,
      bytes: entry.data.length,
      sha256: sha256Hex(entry.data),
    }));

    const manifest: WorkspaceBackupManifest = {
      format: BACKUP_FORMAT,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      createdAt,
      appVersion: CURRENT_HI0_VERSION,
      excludedSecrets: true,
      counts: {
        preferences: 1,
        conversations,
        memories,
        providerProfiles,
        connectorConfigs,
        artifacts: artifactCount,
      },
      files: manifestFiles,
    };

    const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const archive = buildZipArchive([
      { name: MANIFEST_ENTRY_NAME, data: manifestBuf },
      ...payloadEntries,
    ]);

    const dateStamp = createdAt.slice(0, 10);
    const filename = `hi0-workspace-${dateStamp}.hi0backup`;
    return { filename, archive, manifest };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

interface VerifiedBackupArchive {
  manifest: WorkspaceBackupManifest;
  entries: Map<string, ParsedZipEntry>;
  archiveBytes: number;
  providerIds: string[];
  configuredConnectors: string[];
}

function validateAndParseBackupArchive(archiveBuffer: Buffer): VerifiedBackupArchive {
  if (!Buffer.isBuffer(archiveBuffer) || archiveBuffer.length === 0) {
    throw new WorkspaceBackupError(400, 'EMPTY_ARCHIVE', 'Backup archive is empty.');
  }
  if (archiveBuffer.length > MAX_BACKUP_ARCHIVE_BYTES) {
    throw new WorkspaceBackupError(
      413,
      'ARCHIVE_TOO_LARGE',
      'Backup archive exceeds the maximum allowed size.',
    );
  }

  const entries = parseZipArchive(archiveBuffer);
  const manifestEntry = entries.get(MANIFEST_ENTRY_NAME);
  if (!manifestEntry) {
    throw new WorkspaceBackupError(
      400,
      'MISSING_MANIFEST',
      'Backup archive is missing manifest.json. This is not a valid Hi0 workspace backup.',
    );
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestEntry.data.toString('utf8'));
  } catch {
    throw new WorkspaceBackupError(
      400,
      'INVALID_MANIFEST',
      'Backup manifest.json could not be parsed.',
    );
  }

  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    throw new WorkspaceBackupError(400, 'INVALID_MANIFEST', 'Backup manifest.json is malformed.');
  }
  const m = rawManifest as Record<string, unknown>;
  if (m.format !== BACKUP_FORMAT) {
    throw new WorkspaceBackupError(
      400,
      'UNSUPPORTED_FORMAT',
      'Archive format is not a Hi0 workspace backup.',
    );
  }
  if (m.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new WorkspaceBackupError(
      400,
      'UNSUPPORTED_SCHEMA_VERSION',
      `Unsupported backup schema version: ${String(m.schemaVersion)}.`,
    );
  }
  if (typeof m.createdAt !== 'string' || !m.createdAt.trim()) {
    throw new WorkspaceBackupError(
      400,
      'INVALID_MANIFEST',
      'Backup manifest is missing createdAt timestamp.',
    );
  }
  if (typeof m.appVersion !== 'string' || !m.appVersion.trim()) {
    throw new WorkspaceBackupError(
      400,
      'INVALID_MANIFEST',
      'Backup manifest is missing appVersion.',
    );
  }
  if (!Array.isArray(m.files)) {
    throw new WorkspaceBackupError(
      400,
      'INVALID_MANIFEST',
      'Backup manifest is missing the file checksum list.',
    );
  }

  const verifiedPaths = new Set<string>([MANIFEST_ENTRY_NAME]);
  const manifestFiles: BackupManifestFileEntry[] = [];

  for (const rawItem of m.files) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new WorkspaceBackupError(400, 'INVALID_MANIFEST', 'Manifest file entry is malformed.');
    }
    const item = rawItem as Record<string, unknown>;
    const path = typeof item.path === 'string' ? normalizeArchiveEntryPath(item.path) : null;
    const bytes = typeof item.bytes === 'number' && Number.isInteger(item.bytes) && item.bytes >= 0
      ? item.bytes
      : -1;
    const sha256 =
      typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(item.sha256)
        ? item.sha256.toLowerCase()
        : null;
    if (!path || bytes < 0 || !sha256) {
      throw new WorkspaceBackupError(
        400,
        'INVALID_MANIFEST',
        'Manifest contains an invalid file checksum entry.',
      );
    }
    if (path === MANIFEST_ENTRY_NAME || verifiedPaths.has(path)) {
      throw new WorkspaceBackupError(
        400,
        'INVALID_MANIFEST',
        `Manifest contains duplicate or invalid file entry: ${path}`,
      );
    }
    const entry = entries.get(path);
    if (!entry) {
      throw new WorkspaceBackupError(
        400,
        'MISSING_PAYLOAD_FILE',
        `Backup archive is missing declared file: ${path}`,
      );
    }
    if (entry.data.length !== bytes) {
      throw new WorkspaceBackupError(
        400,
        'CHECKSUM_MISMATCH',
        `File size mismatch for ${path}. The backup archive may be corrupted.`,
      );
    }
    const actualHash = sha256Hex(entry.data);
    if (actualHash !== sha256) {
      throw new WorkspaceBackupError(
        400,
        'CHECKSUM_MISMATCH',
        `SHA-256 checksum verification failed for ${path}. The backup archive may be corrupted or modified.`,
      );
    }
    verifiedPaths.add(path);
    manifestFiles.push({ path, bytes, sha256 });
  }

  // Ensure no extra unverified files exist in the archive
  for (const entryName of entries.keys()) {
    if (!verifiedPaths.has(entryName)) {
      throw new WorkspaceBackupError(
        400,
        'UNVERIFIED_FILE',
        `Backup archive contains unverified file not listed in manifest: ${entryName}`,
      );
    }
  }

  // Validate preferences.json if present
  const prefsEntry = entries.get(PREFERENCES_ENTRY_NAME);
  if (prefsEntry) {
    try {
      const parsedPrefs = JSON.parse(prefsEntry.data.toString('utf8')) as unknown;
      if (!parsedPrefs || typeof parsedPrefs !== 'object' || Array.isArray(parsedPrefs)) {
        throw new Error('not an object');
      }
    } catch {
      throw new WorkspaceBackupError(
        400,
        'INVALID_PREFERENCES',
        'Backup preferences.json is malformed.',
      );
    }
  }

  // Validate managed-agent.sqlite if present
  let sqliteStats = { conversations: 0, providerProfiles: 0, providerIds: [] as string[] };
  const sqliteEntry = entries.get(SQLITE_ENTRY_NAME);
  if (sqliteEntry) {
    sqliteStats = inspectSqliteBuffer(sqliteEntry.data);
  }

  // Validate connectors.json if present
  let configuredConnectors: string[] = [];
  const connectorsEntry = entries.get(CONNECTORS_ENTRY_NAME);
  if (connectorsEntry) {
    try {
      const parsedConnectors = JSON.parse(connectorsEntry.data.toString('utf8')) as Record<
        string,
        unknown
      >;
      if (!parsedConnectors || typeof parsedConnectors !== 'object' || Array.isArray(parsedConnectors)) {
        throw new Error('not an object');
      }
      configuredConnectors = countConfiguredConnectors(parsedConnectors).configuredNames;
    } catch {
      throw new WorkspaceBackupError(
        400,
        'INVALID_CONNECTORS',
        'Backup connectors.json is malformed.',
      );
    }
  }

  // Validate artifact paths if present
  const artifactIds = new Set<string>();
  for (const entryName of entries.keys()) {
    if (!entryName.startsWith('artifacts/')) continue;
    const parts = entryName.split('/');
    const artId = parts[1];
    if (!artId || !isValidArtifactId(artId) || parts.length < 3) {
      throw new WorkspaceBackupError(
        400,
        'INVALID_ARTIFACT_PATH',
        `Backup archive contains an invalid artifact path: ${entryName}`,
      );
    }
    const leafName = parts[parts.length - 1];
    if (leafName === '.secret' || leafName === '.share-owner-key') {
      throw new WorkspaceBackupError(
        400,
        'FORBIDDEN_SECRET_FILE',
        'Backup archive must not contain artifact secret files.',
      );
    }
    artifactIds.add(artId);
  }

  // Count memories from user-profile.md if present
  const profileEntry = entries.get(USER_PROFILE_ENTRY_NAME);
  const memoryCount = profileEntry ? countUserProfileLines(profileEntry.data.toString('utf8')) : 0;

  const manifest: WorkspaceBackupManifest = {
    format: BACKUP_FORMAT,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    createdAt: m.createdAt,
    appVersion: m.appVersion,
    excludedSecrets: true,
    counts: {
      preferences: prefsEntry ? 1 : 0,
      conversations: sqliteStats.conversations,
      memories: memoryCount,
      providerProfiles: sqliteStats.providerProfiles,
      connectorConfigs: configuredConnectors.length,
      artifacts: artifactIds.size,
    },
    files: manifestFiles,
  };

  return {
    manifest,
    entries,
    archiveBytes: archiveBuffer.length,
    providerIds: sqliteStats.providerIds,
    configuredConnectors,
  };
}

export function inspectWorkspaceBackupArchive(archiveBuffer: Buffer): {
  valid: true;
  createdAt: string;
  appVersion: string;
  schemaVersion: number;
  archiveBytes: number;
  excludedSecrets: true;
  checksumVerified: true;
  counts: BackupCounts;
  requiresCredentialReconnect: boolean;
  providerIds: string[];
  configuredConnectors: string[];
} {
  const verified = validateAndParseBackupArchive(archiveBuffer);
  return {
    valid: true,
    createdAt: verified.manifest.createdAt,
    appVersion: verified.manifest.appVersion,
    schemaVersion: verified.manifest.schemaVersion,
    archiveBytes: verified.archiveBytes,
    excludedSecrets: true,
    checksumVerified: true,
    counts: verified.manifest.counts,
    requiresCredentialReconnect:
      verified.providerIds.length > 0 || verified.configuredConnectors.length > 0,
    providerIds: verified.providerIds,
    configuredConnectors: verified.configuredConnectors,
  };
}

function copyDirRecursive(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, ent.name);
    const dest = join(destDir, ent.name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyDirRecursive(src, dest);
    } else if (st.isFile()) {
      copyFileSync(src, dest);
    }
  }
}

function writeAtomicFile(filePath: string, data: Buffer | string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, data);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export async function restoreWorkspaceBackupArchive(
  archiveBuffer: Buffer,
  deps: WorkspaceBackupDeps,
): Promise<{
  restored: true;
  createdAt: string;
  appVersion: string;
  counts: BackupCounts;
  requiresCredentialReconnect: boolean;
  providerIds: string[];
  configuredConnectors: string[];
}> {
  // Step 1: Full validation BEFORE touching any local files
  const verified = validateAndParseBackupArchive(archiveBuffer);
  const managedHost = deps.getManagedAgentHost?.() ?? null;
  let quiesceAcquired = false;
  if (managedHost) {
    if (managedHost.beginRestoreQuiesce) {
      try {
        await managedHost.beginRestoreQuiesce();
        quiesceAcquired = true;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === 'ACTIVE_AGENT_RUN') {
          throw new WorkspaceBackupError(
            409,
            'ACTIVE_AGENT_RUN',
            'Stop active agent tasks before restoring a workspace backup.',
          );
        }
        throw err;
      }
    } else {
      try {
        const running = managedHost
          .listSessions(1000)
          .sessions.some((s) => s.status === 'running');
        if (running) {
          throw new WorkspaceBackupError(
            409,
            'ACTIVE_AGENT_RUN',
            'Stop active agent tasks before restoring a workspace backup.',
          );
        }
      } catch (err) {
        if (err instanceof WorkspaceBackupError) throw err;
      }
    }
  }
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-backup-restore-'));
  const rollbackDir = join(workDir, 'rollback');
  mkdirSync(rollbackDir, { recursive: true });

  const connectorVault = deps.getConnectorVault?.() ?? null;
  const artifactService = deps.getArtifactService?.() ?? null;
  const artifactsRootDir = artifactService?.store.getArtifactsRootDir() ?? null;
  const hostArtifactStateDir = artifactService?.store.getHostArtifactStateDir() ?? null;
  const profilePath = deps.baseDataDir
    ? join(resolve(deps.baseDataDir), USER_PROFILE_REL_PATH)
    : null;

  // Step 2: Stage complete rollback snapshot of current local state
  const prevPreferences = structuredClone(deps.getSystemPreferences());
  const prevConnectors = connectorVault ? connectorVault.exportNonSecretMetadata() : null;
  const rollbackSqlitePath = join(rollbackDir, 'managed-agent.sqlite');
  let hasRollbackSqlite = false;
  let prevProfileContent: Buffer | null = null;
  const rollbackArtifactsDir = join(rollbackDir, 'artifacts');
  const prevArtifactIds: string[] = [];
  const rollbackHostArtifactsDir = join(rollbackDir, 'host-artifacts');
  const prevHostArtifactIds: string[] = [];

  // Track which steps were applied so we can roll back cleanly on any mid-operation failure
  let appliedSqlite = false;
  let appliedProfile = false;
  let appliedPreferences = false;
  let appliedConnectors = false;
  let appliedArtifacts = false;

  try {
    if (managedHost?.exportSqliteSnapshot) {
      managedHost.exportSqliteSnapshot(rollbackSqlitePath);
      hasRollbackSqlite = true;
    }

    if (profilePath && existsSync(profilePath)) {
      prevProfileContent = readFileSync(profilePath);
    }

    if (artifactsRootDir && existsSync(artifactsRootDir)) {
      artifactService?.db.closeAll();
      mkdirSync(rollbackArtifactsDir, { recursive: true });
      for (const ent of readdirSync(artifactsRootDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !isValidArtifactId(ent.name)) continue;
        prevArtifactIds.push(ent.name);
        copyDirRecursive(join(artifactsRootDir, ent.name), join(rollbackArtifactsDir, ent.name));
      }
    }

    if (hostArtifactStateDir && existsSync(hostArtifactStateDir)) {
      mkdirSync(rollbackHostArtifactsDir, { recursive: true });
      for (const ent of readdirSync(hostArtifactStateDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !isValidArtifactId(ent.name)) continue;
        prevHostArtifactIds.push(ent.name);
        copyDirRecursive(join(hostArtifactStateDir, ent.name), join(rollbackHostArtifactsDir, ent.name));
      }
    }

    // 3a. Restore SQLite database into live ManagedAgentHost
    const sqliteEntry = verified.entries.get(SQLITE_ENTRY_NAME);
    if (sqliteEntry && managedHost?.restoreSqliteSnapshot) {
      const stagedSqlitePath = join(workDir, 'restored-managed-agent.sqlite');
      writeFileSync(stagedSqlitePath, sqliteEntry.data, { mode: 0o600 });
      await managedHost.restoreSqliteSnapshot(stagedSqlitePath);
      appliedSqlite = true;
    }

    // 3b. Restore USER_PROFILE.md
    if (profilePath) {
      const profileEntry = verified.entries.get(USER_PROFILE_ENTRY_NAME);
      if (profileEntry) {
        writeAtomicFile(profilePath, profileEntry.data);
      } else if (existsSync(profilePath)) {
        rmSync(profilePath, { force: true });
      }
      appliedProfile = true;
    }

    // 3c. Restore SystemPreferences
    const prefsEntry = verified.entries.get(PREFERENCES_ENTRY_NAME);
    if (prefsEntry) {
      const rawPrefs = JSON.parse(prefsEntry.data.toString('utf8')) as Record<string, unknown>;
      const nextLang = deps.normalizeLanguage(rawPrefs.language, prevPreferences.language);
      const rawNextNetwork = deps.normalizeNetworkPrefs(rawPrefs.network, prevPreferences.network);
      let effectiveProxyUrl = rawNextNetwork.proxyUrl ?? '';
      const prevProxyUrl = prevPreferences.network.proxyUrl ?? '';
      if (prevProxyUrl && effectiveProxyUrl === redactProxyCredentials(prevProxyUrl)) {
        effectiveProxyUrl = prevProxyUrl;
      }
      let effectiveProxyMode = rawNextNetwork.proxyMode ?? 'system';
      if (effectiveProxyMode === 'custom') {
        const proxyCheck = validateProxyUrl(effectiveProxyUrl);
        if (!proxyCheck.ok) {
          effectiveProxyMode = 'system';
          effectiveProxyUrl = '';
        }
      }
      const nextNetwork = {
        ...rawNextNetwork,
        proxyMode: effectiveProxyMode,
        proxyUrl: effectiveProxyUrl,
      };
      const nextScenes = deps.normalizeScenes(rawPrefs.scenes, prevPreferences.scenes);
      const rawQuota =
        rawPrefs.resourceQuota && typeof rawPrefs.resourceQuota === 'object'
          ? (rawPrefs.resourceQuota as Record<string, unknown>)
          : {};
      const nextCpu =
        typeof rawQuota.cpuCores === 'number' && Number.isFinite(rawQuota.cpuCores) && rawQuota.cpuCores >= 1
          ? Math.round(rawQuota.cpuCores)
          : prevPreferences.resourceQuota.cpuCores;
      const nextMem =
        typeof rawQuota.memoryGb === 'number' && Number.isFinite(rawQuota.memoryGb) && rawQuota.memoryGb >= 2
          ? Math.round(rawQuota.memoryGb)
          : prevPreferences.resourceQuota.memoryGb;
      const nextTheme: 'light' | 'dark' | undefined =
        rawPrefs.theme === 'light' || rawPrefs.theme === 'dark'
          ? rawPrefs.theme
          : prevPreferences.theme;
      const nextThemePref: 'light' | 'dark' | 'system' | undefined =
        rawPrefs.themePreference === 'light' ||
        rawPrefs.themePreference === 'dark' ||
        rawPrefs.themePreference === 'system'
          ? rawPrefs.themePreference
          : prevPreferences.themePreference;
      const nextLiveVoice =
        rawPrefs.liveVoice &&
        typeof rawPrefs.liveVoice === 'object' &&
        !Array.isArray(rawPrefs.liveVoice) &&
        deps.normalizeLiveVoicePrefs
          ? deps.normalizeLiveVoicePrefs(rawPrefs.liveVoice, prevPreferences.liveVoice)
          : prevPreferences.liveVoice;

      const restoredPrefs: SystemPreferences = {
        ...prevPreferences,
        language: nextLang,
        externalAgentAccess:
          typeof rawPrefs.externalAgentAccess === 'boolean'
            ? rawPrefs.externalAgentAccess
            : prevPreferences.externalAgentAccess,
        resourceQuotaMode:
          rawPrefs.resourceQuotaMode === 'manual' || rawPrefs.resourceQuotaMode === 'auto'
            ? rawPrefs.resourceQuotaMode
            : prevPreferences.resourceQuotaMode,
        resourceQuota: { cpuCores: nextCpu, memoryGb: nextMem },
        network: nextNetwork,
        scenes: nextScenes,
        ...(nextTheme ? { theme: nextTheme } : {}),
        ...(nextThemePref ? { themePreference: nextThemePref } : {}),
        ...(nextLiveVoice ? { liveVoice: nextLiveVoice } : {}),
      };

      deps.saveSystemPreferences(restoredPrefs);
      appliedPreferences = true;
    }

    // 3d. Restore non-secret connector metadata
    const connectorsEntry = verified.entries.get(CONNECTORS_ENTRY_NAME);
    if (connectorsEntry && connectorVault) {
      const parsedConnectors = JSON.parse(connectorsEntry.data.toString('utf8'));
      connectorVault.restoreNonSecretMetadata(parsedConnectors);
      appliedConnectors = true;
    }

    // 3e. Restore published artifacts atomically: version content in spaceDir, authoritative meta.json in host-only state, and rotate .secret
    if (artifactsRootDir && hostArtifactStateDir) {
      mkdirSync(artifactsRootDir, { recursive: true });
      mkdirSync(hostArtifactStateDir, { recursive: true, mode: 0o700 });
      const stagedArtifactsDir = join(workDir, 'staged-artifacts');
      const stagedHostArtifactsDir = join(workDir, 'staged-host-artifacts');
      mkdirSync(stagedArtifactsDir, { recursive: true });
      mkdirSync(stagedHostArtifactsDir, { recursive: true });
      const restoredArtifactIds = new Set<string>();
      const restoredHostArtifactIds = new Set<string>();

      for (const [entryName, entry] of verified.entries.entries()) {
        if (!entryName.startsWith('artifacts/')) continue;
        const rel = entryName.slice('artifacts/'.length);
        const parts = rel.split('/');
        const artId = parts[0];
        if (!artId || !isValidArtifactId(artId) || parts.length < 2) continue;
        if (parts.length === 2 && parts[1] === 'meta.json') {
          restoredHostArtifactIds.add(artId);
          const hostDest = join(stagedHostArtifactsDir, rel);
          mkdirSync(dirname(hostDest), { recursive: true });
          writeFileSync(hostDest, entry.data, { mode: 0o600 });
        } else {
          restoredArtifactIds.add(artId);
          const dest = join(stagedArtifactsDir, rel);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, entry.data);
        }
      }

      // Close open artifact SQLite handles before mutating directories on disk
      artifactService?.db.closeAll();
      // Mark artifacts as mutated before the first deletion so any mid-loop error triggers rollback
      appliedArtifacts = true;
      // Remove existing artifact ID directories and any legacy secret files from spaceDir
      for (const ent of readdirSync(artifactsRootDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !isValidArtifactId(ent.name)) continue;
        rmSync(join(artifactsRootDir, ent.name), { recursive: true, force: true });
      }
      rmSync(join(artifactsRootDir, '.secret'), { force: true });
      rmSync(join(artifactsRootDir, '.share-owner-key'), { force: true });
      // Copy staged artifact content directories into artifactsRootDir
      for (const artId of restoredArtifactIds) {
        copyDirRecursive(join(stagedArtifactsDir, artId), join(artifactsRootDir, artId));
      }

      // Replace host-only metadata directories
      for (const ent of readdirSync(hostArtifactStateDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !isValidArtifactId(ent.name)) continue;
        rmSync(join(hostArtifactStateDir, ent.name), { recursive: true, force: true });
      }
      for (const artId of restoredHostArtifactIds) {
        copyDirRecursive(join(stagedHostArtifactsDir, artId), join(hostArtifactStateDir, artId));
      }
      writeFileSync(join(hostArtifactStateDir, '.migrated-v1'), '1\n', { mode: 0o600 });

      artifactService?.store.invalidateCache?.();
      artifactService?.store.rotateSecret?.();
    }

    // Best-effort live UI/egress notifications after commit
    const finalPrefs = deps.getSystemPreferences();
    if (finalPrefs.language !== prevPreferences.language) {
      deps.onLocaleChanged?.({ locale: finalPrefs.language, source: 'backup-restore' });
    }
    if (finalPrefs.theme && finalPrefs.theme !== prevPreferences.theme) {
      await deps
        .onThemeChanged?.({
          theme: finalPrefs.theme,
          preference: finalPrefs.themePreference ?? finalPrefs.theme,
          source: 'backup-restore',
        })
        ?.catch?.(() => undefined);
    }
    if (deps.applyAndRecordEgressPolicy) {
      await deps
        .applyAndRecordEgressPolicy({
          mode: finalPrefs.network.mode,
          allowedDomains: finalPrefs.network.allowedDomains,
        })
        .catch(() => undefined);
    }

    return {
      restored: true,
      createdAt: verified.manifest.createdAt,
      appVersion: verified.manifest.appVersion,
      counts: verified.manifest.counts,
      requiresCredentialReconnect:
        verified.providerIds.length > 0 || verified.configuredConnectors.length > 0,
      providerIds: verified.providerIds,
      configuredConnectors: verified.configuredConnectors,
    };
  } catch (err) {
    // Automatic rollback of all applied changes, tracking any rollback failures explicitly
    const rollbackErrors: Array<{ step: string; message: string }> = [];
    const recordRollbackError = (step: string, rbErr: unknown): void => {
      const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
      rollbackErrors.push({ step, message: redactSecretText(rbMsg) });
    };

    if (appliedArtifacts && artifactsRootDir) {
      try {
        artifactService?.db.closeAll();
        for (const ent of readdirSync(artifactsRootDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || !isValidArtifactId(ent.name)) continue;
          rmSync(join(artifactsRootDir, ent.name), { recursive: true, force: true });
        }
        for (const artId of prevArtifactIds) {
          copyDirRecursive(join(rollbackArtifactsDir, artId), join(artifactsRootDir, artId));
        }
        if (hostArtifactStateDir && existsSync(hostArtifactStateDir)) {
          for (const ent of readdirSync(hostArtifactStateDir, { withFileTypes: true })) {
            if (!ent.isDirectory() || !isValidArtifactId(ent.name)) continue;
            rmSync(join(hostArtifactStateDir, ent.name), { recursive: true, force: true });
          }
          for (const artId of prevHostArtifactIds) {
            copyDirRecursive(
              join(rollbackHostArtifactsDir, artId),
              join(hostArtifactStateDir, artId),
            );
          }
        }
        artifactService?.store.invalidateCache?.();
      } catch (rbErr) {
        recordRollbackError('artifacts', rbErr);
      }
    }
    if (appliedConnectors && connectorVault && prevConnectors) {
      try {
        connectorVault.restoreNonSecretMetadata(prevConnectors);
      } catch (rbErr) {
        recordRollbackError('connectors', rbErr);
      }
    }
    if (appliedPreferences) {
      try {
        deps.saveSystemPreferences(prevPreferences);
      } catch (rbErr) {
        recordRollbackError('preferences', rbErr);
      }
    }
    if (appliedProfile && profilePath) {
      try {
        if (prevProfileContent !== null) {
          writeAtomicFile(profilePath, prevProfileContent);
        } else if (existsSync(profilePath)) {
          rmSync(profilePath, { force: true });
        }
      } catch (rbErr) {
        recordRollbackError('profile', rbErr);
      }
    }
    if (appliedSqlite && hasRollbackSqlite && managedHost?.restoreSqliteSnapshot) {
      try {
        await managedHost.restoreSqliteSnapshot(rollbackSqlitePath, {
          preserveCredentials: true,
        });
      } catch (rbErr) {
        recordRollbackError('sqlite', rbErr);
      }
    }

    const msg = err instanceof Error ? err.message : String(err);
    if (rollbackErrors.length > 0) {
      const failedSteps = rollbackErrors.map((e) => `${e.step}: ${e.message}`).join('; ');
      throw new WorkspaceBackupError(
        500,
        'RESTORE_ROLLBACK_PARTIAL',
        `Restore failed (${redactSecretText(msg)}) and rollback was incomplete (${failedSteps})`,
      );
    }

    if (err instanceof WorkspaceBackupError) throw err;
    throw new WorkspaceBackupError(
      500,
      'RESTORE_FAILED',
      `Restore failed and previous workspace state was rolled back: ${redactSecretText(msg)}`,
    );
  } finally {
    if (quiesceAcquired) {
      managedHost?.endRestoreQuiesce?.();
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}
