import type { MessageKey, MessageVars } from '../i18n';
import { patchArtifactMeta } from '../artifacts/artifact-api';
import {
  buildAuthenticatedArtifactThumbUrl,
  notifyArtifactsChanged,
  patchArtifactArchivedLocally,
  removeArtifactLocally,
  type ArtifactSummaryItem,
} from '../artifacts/artifacts-list-store';
import { extractFileExtension } from '../lib/file-types';
import { hubMutate } from '../lib/hub-mutation';
import { normalizeWorkspaceRel } from '../lib/outputs-model';
import type { LiveWorkspaceOutput } from '../types/activity';

export function projectUnifiedOutputs(
  outputs: readonly LiveWorkspaceOutput[],
  artifacts: readonly ArtifactSummaryItem[],
): readonly LiveWorkspaceOutput[] {
  const activeArtifacts = artifacts.filter((art) => !art.archived);
  if (activeArtifacts.length === 0) return outputs;

  const normalizeTitleKey = (raw: string | undefined): string =>
    (raw ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

  const htmlOutputsByTitle = new Map<string, LiveWorkspaceOutput>();
  for (const out of outputs) {
    if (out.isDirectory) continue;
    const ext = extractFileExtension(out.name).toLowerCase();
    if (ext === '.html' || ext === '.htm') {
      const key = normalizeTitleKey(out.title || out.name.replace(/\.[^.]+$/, ''));
      if (key && !htmlOutputsByTitle.has(key)) {
        htmlOutputsByTitle.set(key, out);
      }
    }
  }

  const deduplicatedHtmlPaths = new Set<string>();
  const projectedArtifacts: LiveWorkspaceOutput[] = [];
  for (const art of activeArtifacts) {
    const titleKey = normalizeTitleKey(art.title);
    const matchedHtml = titleKey ? htmlOutputsByTitle.get(titleKey) : undefined;
    if (matchedHtml) {
      deduplicatedHtmlPaths.add(normalizeWorkspaceRel(matchedHtml.path));
    }
    projectedArtifacts.push({
      path: `artifact:${art.id}`,
      name: `${art.title || art.id}.html`,
      title: art.title,
      area: 'out',
      size: matchedHtml?.size ?? 0,
      mtimeMs: art.updatedAt || art.createdAt,
      createdAtMs: art.createdAt || art.updatedAt,
      isDirectory: false,
      previewPath: buildAuthenticatedArtifactThumbUrl(art) ?? undefined,
      ownerUserId: matchedHtml?.ownerUserId,
      ownerDisplayName: matchedHtml?.ownerDisplayName,
      ownerColor: matchedHtml?.ownerColor,
    });
  }
  const remainingOutputs =
    deduplicatedHtmlPaths.size > 0
      ? outputs.filter((o) => !deduplicatedHtmlPaths.has(normalizeWorkspaceRel(o.path)))
      : outputs;
  return [...projectedArtifacts, ...remainingOutputs];
}

export interface BulkRemovalSelectionSummary {
  artifactCount: number;
  fileCount: number;
  hasArtifacts: boolean;
  hasFiles: boolean;
}

export function classifyBulkRemovalSelection(
  rels: readonly string[],
): BulkRemovalSelectionSummary {
  let artifactCount = 0;
  let fileCount = 0;
  for (const rel of rels) {
    if (rel.startsWith('artifact:')) {
      artifactCount += 1;
    } else {
      fileCount += 1;
    }
  }
  return {
    artifactCount,
    fileCount,
    hasArtifacts: artifactCount > 0,
    hasFiles: fileCount > 0,
  };
}

export function resolveBulkRemoveDialogCopy(
  summary: BulkRemovalSelectionSummary,
  t: (key: MessageKey, vars?: MessageVars) => string,
  tp: (baseKey: string, count: number, vars?: MessageVars) => string,
): { description: string; dangerLabel: string } {
  if (summary.hasArtifacts && summary.hasFiles) {
    return {
      description: t('outputs.gallery.bulkRemoveDescriptionMixed', {
        artifacts: tp('outputs.gallery.artifactCount', summary.artifactCount),
        files: tp('outputs.gallery.fileCount', summary.fileCount),
      }),
      dangerLabel: t('outputs.gallery.bulkDeletePermanently'),
    };
  }
  if (summary.hasArtifacts) {
    return {
      description: tp('outputs.gallery.bulkRemoveDescriptionArtifacts', summary.artifactCount),
      dangerLabel: t('outputs.gallery.bulkDeletePermanently'),
    };
  }
  return {
    description: tp('outputs.gallery.bulkRemoveDescription', summary.fileCount),
    dangerLabel: t('quickLook.deleteFromDisk'),
  };
}

const BULK_REMOVAL_CONCURRENCY = 6;

async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex;
        nextIndex += 1;
        await worker(items[idx]!);
      }
    }),
  );
}

export interface BulkRemovalResult {
  succeeded: Set<string>;
  archivedArtifactIds: string[];
  deletedArtifactIds: string[];
  firstError: string | null;
}

export async function executeBulkOutputsRemoval(params: {
  rels: readonly string[];
  mode: 'gallery' | 'disk';
  fallbackError: string;
}): Promise<BulkRemovalResult> {
  const { rels, mode, fallbackError } = params;
  const endpoint = mode === 'disk' ? '/api/space/file' : '/api/outputs';
  const succeeded = new Set<string>();
  const archivedArtifactIds: string[] = [];
  const deletedArtifactIds: string[] = [];
  let firstError: string | null = null;
  let artifactsMutated = false;

  await runWithBoundedConcurrency(rels, BULK_REMOVAL_CONCURRENCY, async (rel) => {
    try {
      if (rel.startsWith('artifact:')) {
        const artId = rel.slice('artifact:'.length).trim();
        if (!artId) return;

        if (mode === 'gallery') {
          const result = await patchArtifactMeta(artId, { archived: true });
          if (result.ok) {
            succeeded.add(rel);
            archivedArtifactIds.push(artId);
            patchArtifactArchivedLocally(artId, true);
            artifactsMutated = true;
          } else if (!firstError) {
            firstError = result.error || fallbackError;
          }
          return;
        }

        const result = await hubMutate<{ ok?: boolean }>(`/api/artifacts/${encodeURIComponent(artId)}`, {
          method: 'DELETE',
          fallbackError,
          validate: (body) => Boolean(body && typeof body === 'object' && (body as { ok?: unknown }).ok),
        });
        if (result.ok) {
          succeeded.add(rel);
          deletedArtifactIds.push(artId);
          removeArtifactLocally(artId);
          artifactsMutated = true;
        } else if (!firstError) {
          firstError = result.status === 0 ? fallbackError : result.error;
        }
        return;
      }

      const result = await hubMutate<{ ok?: boolean }>(`${endpoint}?path=${encodeURIComponent(rel)}`, {
        method: 'DELETE',
        fallbackError,
        validate: (body) => Boolean(body && typeof body === 'object' && (body as { ok?: unknown }).ok),
      });
      if (result.ok) {
        succeeded.add(rel);
      } else if (!firstError) {
        firstError = result.status === 0 ? fallbackError : result.error;
      }
    } catch {
      if (!firstError) firstError = fallbackError;
    }
  });

  if (artifactsMutated) {
    notifyArtifactsChanged();
  }

  return { succeeded, archivedArtifactIds, deletedArtifactIds, firstError };
}

export interface RestoreArchivedArtifactsResult {
  restoredIds: string[];
  failedIds: string[];
  firstError: string | null;
}

export async function restoreArchivedOutputsArtifacts(params: {
  artifactIds: readonly string[];
  fallbackError: string;
}): Promise<RestoreArchivedArtifactsResult> {
  const { artifactIds, fallbackError } = params;
  const restoredIds: string[] = [];
  const failedIds: string[] = [];
  let firstError: string | null = null;

  await runWithBoundedConcurrency(artifactIds, BULK_REMOVAL_CONCURRENCY, async (artId) => {
    try {
      const result = await patchArtifactMeta(artId, { archived: false });
      if (result.ok) {
        restoredIds.push(artId);
        patchArtifactArchivedLocally(artId, false);
      } else {
        failedIds.push(artId);
        if (!firstError) {
          firstError = result.error || fallbackError;
        }
      }
    } catch {
      failedIds.push(artId);
      if (!firstError) {
        firstError = fallbackError;
      }
    }
  });

  if (restoredIds.length > 0) {
    notifyArtifactsChanged();
  }

  return { restoredIds, failedIds, firstError };
}
