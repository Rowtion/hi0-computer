import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildDeliverableMarkdownFilename } from '@hi0/managed-agent';
import type { OutputOwnerInfo } from './activity.js';
import type { DeclaredOutputRecord, DeclaredOutputsStore } from './declared-outputs.js';
import { redactSecretText } from './redaction.js';
import { resolveSafeSpacePath, type LinkedHostFolder } from './space-config.js';

export interface SaveTextDeliverableInput {
  wsRoot: string | undefined;
  extraRoots?: readonly LinkedHostFolder[];
  declaredOutputs: DeclaredOutputsStore;
  title?: string;
  content: string;
  filename?: string;
  sessionId?: string;
  owner?: OutputOwnerInfo;
  now?: Date;
}

export interface SaveTextDeliverableResult {
  ok: true;
  relPath: string;
  path: string;
  name: string;
  title: string;
  record: DeclaredOutputRecord | null;
}

function sanitizeDeliverableFilename(
  rawFilename: string | undefined,
  title: string | undefined,
  now?: Date,
): string {
  if (typeof rawFilename === 'string' && rawFilename.trim()) {
    const base = rawFilename
      .trim()
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      ?.toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (base && /^[a-z0-9][a-z0-9._-]{0,72}$/.test(base)) {
      return /\.(?:md|txt|json|csv|html)$/i.test(base) ? base : `${base.replace(/\.[^.]+$/, '')}.md`;
    }
  }
  return buildDeliverableMarkdownFilename(title, now);
}

/**
 * Atomically writes a secret-redacted deliverable into `<wsRoot>/out/<filename>`
 * (rejecting symlinks and path traversal via `resolveSafeSpacePath`) and registers it
 * in `DeclaredOutputsStore` so it immediately appears in `SpaceOutputsBoard` and the sidebar Outputs gallery.
 */
export function saveTextDeliverableToOutputs(
  input: SaveTextDeliverableInput,
): SaveTextDeliverableResult | { ok: false; error: string } {
  const wsRoot = input.wsRoot?.trim();
  if (!wsRoot) {
    return { ok: false, error: 'Active workspace directory is not initialized.' };
  }

  const cleanTitle = redactSecretText(input.title || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96);
  const cleanContent = redactSecretText(input.content || '').trim();
  if (!cleanContent) {
    return { ok: false, error: 'Output content must not be empty.' };
  }
  if (Buffer.byteLength(cleanContent, 'utf8') > 512 * 1024) {
    return { ok: false, error: 'Output content exceeds 512 KiB limit.' };
  }

  const fileName = sanitizeDeliverableFilename(input.filename, cleanTitle || undefined, input.now);
  const relPath = `out/${fileName}`;

  let absTarget: string;
  try {
    const outDirAbs = resolveSafeSpacePath(wsRoot, 'out', input.extraRoots ?? []);
    mkdirSync(outDirAbs, { recursive: true });
    if (lstatSync(outDirAbs).isSymbolicLink()) {
      return { ok: false, error: 'Workspace out/ directory must not be a symbolic link.' };
    }
    absTarget = resolveSafeSpacePath(wsRoot, relPath, input.extraRoots ?? []);
    if (existsSync(absTarget) && lstatSync(absTarget).isSymbolicLink()) {
      return { ok: false, error: 'Target deliverable path must not be a symbolic link.' };
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid workspace output path.',
    };
  }

  const formattedBody =
    cleanTitle && fileName.endsWith('.md') && !/^#\s+/m.test(cleanContent)
      ? `# ${cleanTitle}\n\n${cleanContent}\n`
      : `${cleanContent}\n`;

  let tmpPath: string | null = null;
  try {
    mkdirSync(dirname(absTarget), { recursive: true });
    tmpPath = `${absTarget}.${randomBytes(5).toString('hex')}.tmp`;
    writeFileSync(tmpPath, formattedBody, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmpPath, absTarget);
    tmpPath = null;
  } catch (err) {
    if (tmpPath) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to write workspace deliverable.',
    };
  }

  const canonicalPath = `/workspace/${relPath}`;
  const displayTitle = cleanTitle || fileName.replace(/\.[^.]+$/, '');
  const declared = input.declaredOutputs.declareOutputs(
    [{ path: canonicalPath, title: displayTitle }],
    {
      wsRoot,
      extraRoots: input.extraRoots ?? [],
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
    },
  );

  return {
    ok: true,
    relPath,
    path: canonicalPath,
    name: fileName,
    title: displayTitle,
    record: declared[0] ?? null,
  };
}
