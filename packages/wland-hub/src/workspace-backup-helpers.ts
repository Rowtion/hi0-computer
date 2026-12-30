import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildZipArchive, type ZipEntryInput } from './artifacts/artifact-exporter.js';
import { isValidArtifactId } from './artifacts/artifact-store.js';
import { redactSecretText } from './redaction.js';
import { CURRENT_HI0_VERSION } from './update-checker.js';

export const BACKUP_FORMAT = 'hi0-workspace-backup' as const;
export const BACKUP_SCHEMA_VERSION = 1 as const;
export const MANIFEST_ENTRY_NAME = 'manifest.json';
export const PREFERENCES_ENTRY_NAME = 'preferences.json';
export const SQLITE_ENTRY_NAME = 'managed-agent.sqlite';
export const USER_PROFILE_ENTRY_NAME = 'user-profile.md';
export const CONNECTORS_ENTRY_NAME = 'connectors.json';

const ARTIFACTS_IGNORED_FILES = new Set([
  '.secret',
  '.share-owner-key',
  '.migrated-v1',
  '.DS_Store',
  'Thumbs.db',
]);

export interface BackupCounts {
  preferences: number;
  conversations: number;
  memories: number;
  providerProfiles: number;
  connectorConfigs: number;
  artifacts: number;
}

export interface BackupManifestFileEntry {
  path: string;
  bytes: number;
  sha256: string;
}

export interface WorkspaceBackupManifest {
  format: typeof BACKUP_FORMAT;
  schemaVersion: typeof BACKUP_SCHEMA_VERSION;
  createdAt: string;
  appVersion: string;
  excludedSecrets: true;
  counts: BackupCounts;
  files: BackupManifestFileEntry[];
}

export interface WorkspaceBackupExportInput {
  preferencesJson: string;
  rawSqliteSnapPath: string | null;
  profilePath: string | null;
  connectorsJson: string | null;
  connectorConfigs: number;
  artifacts: { rootDir: string | null; hostStateDir: string | null; ids: string[] } | null;
}

export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function countConfiguredConnectors(snapshot: {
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

export function countUserProfileLines(rawMarkdown: string): number {
  let count = 0;
  for (const line of rawMarkdown.split(/\r?\n/)) {
    const match = /^\s*[-*]\s+(.+)$/.exec(line);
    if (match?.[1]?.trim()) {
      count += 1;
    }
  }
  return count;
}

function collectArtifactFilesFromPaths(
  rootDir: string | null,
  hostStateDir: string | null,
  ids: readonly string[],
): { entries: ZipEntryInput[]; artifactCount: number } {
  if (!hostStateDir || !existsSync(hostStateDir)) {
    return { entries: [], artifactCount: 0 };
  }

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

export function packWorkspaceBackupSync(input: WorkspaceBackupExportInput): {
  filename: string;
  archive: Buffer;
  manifest: WorkspaceBackupManifest;
} {
  const payloadEntries: ZipEntryInput[] = [
    { name: PREFERENCES_ENTRY_NAME, data: Buffer.from(input.preferencesJson, 'utf8') },
  ];

  // 2. Scrub secret columns + VACUUM SQLite snapshot
  let conversations = 0;
  let providerProfiles = 0;
  if (input.rawSqliteSnapPath) {
    const scrubDb = new DatabaseSync(input.rawSqliteSnapPath);
    try {
      const hasCredsTable = Boolean(
        scrubDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'provider_credentials'`,
          )
          .get(),
      );
      if (hasCredsTable) {
        scrubDb.exec(
          `UPDATE provider_credentials
           SET api_key = NULL,
               oauth_access_token = NULL,
               oauth_refresh_token = NULL`,
        );
        const provRow = scrubDb
          .prepare('SELECT COUNT(*) AS cnt FROM provider_credentials')
          .get() as { cnt?: number } | undefined;
        providerProfiles = Number(provRow?.cnt ?? 0);
      }
      const hasSessionsTable = Boolean(
        scrubDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_sessions'`,
          )
          .get(),
      );
      if (hasSessionsTable) {
        const convRow = scrubDb
          .prepare('SELECT COUNT(*) AS cnt FROM managed_sessions')
          .get() as { cnt?: number } | undefined;
        conversations = Number(convRow?.cnt ?? 0);
      }
      // Purge free pages so no residual secret bytes survive in unallocated SQLite space
      scrubDb.exec('VACUUM');
    } finally {
      scrubDb.close();
    }
    payloadEntries.push({
      name: SQLITE_ENTRY_NAME,
      data: readFileSync(input.rawSqliteSnapPath),
    });
  }

  // 3. User profile memories
  let memories = 0;
  if (input.profilePath && existsSync(input.profilePath)) {
    const rawProfile = redactSecretText(readFileSync(input.profilePath, 'utf8'));
    memories = countUserProfileLines(rawProfile);
    payloadEntries.push({
      name: USER_PROFILE_ENTRY_NAME,
      data: Buffer.from(rawProfile, 'utf8'),
    });
  }

  // 4. Non-secret connector metadata & approval policy
  if (input.connectorsJson !== null) {
    payloadEntries.push({
      name: CONNECTORS_ENTRY_NAME,
      data: Buffer.from(input.connectorsJson, 'utf8'),
    });
  }

  // 5. Published artifact bundles (strictly excluding .secret)
  const { entries: artifactEntries, artifactCount } = input.artifacts
    ? collectArtifactFilesFromPaths(
        input.artifacts.rootDir,
        input.artifacts.hostStateDir,
        input.artifacts.ids,
      )
    : { entries: [], artifactCount: 0 };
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
      connectorConfigs: input.connectorConfigs,
      artifacts: artifactCount,
    },
    files: manifestFiles,
  };

  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const archive = buildZipArchive([
    { name: MANIFEST_ENTRY_NAME, data: manifestBuf },
    ...payloadEntries,
  ]);
  return { filename: `hi0-workspace-${createdAt.slice(0, 10)}.hi0backup`, archive, manifest };
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function copyDirRecursiveAsync(srcDir: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  for (const ent of await readdir(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, ent.name);
    const dest = join(destDir, ent.name);
    const st = await lstat(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      await copyDirRecursiveAsync(src, dest);
    } else if (st.isFile()) {
      await copyFile(src, dest);
    }
  }
}

export async function writeAtomicFileAsync(
  filePath: string,
  data: Buffer | string,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}
