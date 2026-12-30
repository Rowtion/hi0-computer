import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { runWithConcurrency } from '../concurrency.js';
import type { ArtifactService } from './artifact-service.js';
import type { ArtifactCommentAnchor } from './artifact-comments.js';
import { ArtifactPublicShareError } from './artifact-public-share.js';
import { sendArtifactMarkdownResponse } from './artifact-reference.js';
import { ArtifactStoreError, isValidArtifactId } from './artifact-store.js';

function classifyPublicShareErrorStatus(err: unknown): number {
  if (err instanceof ArtifactPublicShareError) {
    if (err.code === 'TIMEOUT') return 504;
    if (err.code === 'UPSTREAM_TRANSPORT') return 502;
    if (err.code === 'UPSTREAM_HTTP') {
      if (err.upstreamStatus === 504) return 504;
      if (err.upstreamStatus !== undefined && err.upstreamStatus >= 500) return 502;
    }
    return 400;
  }
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return 504;
  }
  return 400;
}

export interface ArtifactHubRouteDeps {
  service: ArtifactService;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  /** Optional hook to dispatch a comment-based refinement turn to the built-in Managed Agent. */
  dispatchRefinementToManagedAgent?: (input: {
    artifactId: string;
    version: number;
    threadId?: string;
    instruction: string;
    anchor?: ArtifactCommentAnchor;
  }) => Promise<{ ok: boolean; sessionId?: string; message?: string; error?: string }>;
}

const ARTIFACT_LIST_CONCURRENCY = 8;

interface ArtifactListIncludeOptions {
  stats: boolean;
  versions: boolean;
  shares: boolean;
}

function parseArtifactListIncludes(url: URL): ArtifactListIncludeOptions {
  const opts: ArtifactListIncludeOptions = {
    stats: false,
    versions: false,
    shares: false,
  };
  for (const raw of url.searchParams.getAll('include')) {
    for (const part of raw.split(',')) {
      const token = part.trim().toLowerCase();
      if (token === 'all') {
        opts.stats = true;
        opts.versions = true;
        opts.shares = true;
      } else if (token === 'stats') {
        opts.stats = true;
      } else if (token === 'versions') {
        opts.versions = true;
      } else if (token === 'shares') {
        opts.shares = true;
      }
    }
  }
  return opts;
}

/**
 * Trusted Console HTTP API routes (`/api/artifacts/*`) behind Hub session / viewer authentication.
 */
export function createArtifactHubRouteHandler(deps: ArtifactHubRouteDeps) {
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    canControl: boolean,
  ): Promise<boolean> => {
    const pathname = url.pathname;
    if (pathname !== '/api/artifacts' && !pathname.startsWith('/api/artifacts/')) {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const { service, readJsonBody, sendJson } = deps;

    // GET /api/artifacts — list artifacts with slim summary by default, plus opt-in ?include=stats,versions,shares|all
    if (pathname === '/api/artifacts' && method === 'GET') {
      const scopeRaw = url.searchParams.get('scope');
      const scope =
        scopeRaw === 'pinned' || scopeRaw === 'archived' ? scopeRaw : 'all';
      const include = parseArtifactListIncludes(url);
      const list = await service.listAsync({
        scope,
        query: url.searchParams.get('query') ?? undefined,
        folder: url.searchParams.get('folder') ?? undefined,
      });
      const enriched = new Array<Record<string, unknown>>(list.length);
      await runWithConcurrency(
        list.map((art, index) => ({ art, index })),
        ARTIFACT_LIST_CONCURRENCY,
        async ({ art, index }) => {
          const { versions, ...summaryMeta } = art;
          const latest = service.store.getLatestVersion(art);
          const [hasThumbnail, statsResult, pubShare] = await Promise.all([
            service.store.hasThumbnailAsync(art.id),
            include.stats
              ? Promise.all([
                  service.db.statsAsync(art.id),
                  service.assets.listAsync(art.id),
                  service.comments.listAsync(art.id, { includeVisitors: true }),
                ])
              : Promise.resolve(null),
            include.shares
              ? service.publicShare.getStateAsync(art.id, art)
              : Promise.resolve(null),
          ]);
          const latestVersion = latest?.n ?? 0;
          const thumbUrl =
            hasThumbnail || service.canCaptureThumbnail()
              ? `/api/artifacts/${encodeURIComponent(art.id)}/thumb?v=${latestVersion || 1}&t=${art.updatedAt}`
              : null;
          const item: Record<string, unknown> = {
            ...summaryMeta,
            latestVersion,
            capabilities: Object.keys(latest?.capabilities ?? {}),
            hasReference: Boolean(latest?.hasReference),
            previewUrl: service.getPreviewUrl(art.id),
            referenceUrl: service.getReferenceUrl(art.id),
            hasThumbnail,
            thumbUrl,
            lanShared: false,
          };
          if (include.versions) {
            item.versions = versions;
          }
          if (statsResult) {
            const [dbStats, assetsRes, comments] = statsResult;
            const assetStats = assetsRes.usage;
            item.dbDocs = dbStats.docs;
            item.dbBytes = dbStats.bytes;
            item.assetFiles = assetStats.files;
            item.assetBytes = assetStats.bytes;
            item.openComments = comments.filter((c) => !c.resolved).length;
          }
          if (include.shares && pubShare) {
            const lan = service.lanShare.getState(art.id);
            item.lanShared = lan.shared;
            item.lanUrl = lan.primaryUrl;
            item.publicShared = pubShare.shared;
            item.publicUrl = pubShare.url;
          } else {
            item.lanShared = service.lanShare.isShared(art.id);
          }
          enriched[index] = item;
        },
      );
      sendJson(res, 200, { ok: true, artifacts: enriched });
      return true;
    }

    // POST /api/artifacts — create new artifact (from html or tsx)
    if (pathname === '/api/artifacts' && method === 'POST') {
      if (!canControl) {
        sendJson(res, 403, { ok: false, error: 'Read-only viewer cannot publish artifacts.' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const pub = await service.publish({
          id: typeof body.id === 'string' ? body.id : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          html: typeof body.html === 'string' ? body.html : undefined,
          tsx: typeof body.tsx === 'string' ? body.tsx : undefined,
          reference: typeof body.reference === 'string' ? body.reference : undefined,
          agent: typeof body.agent === 'string' ? body.agent : 'user',
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          openOnStage: body.openOnStage !== false,
        });
        sendJson(res, 200, { ok: true, ...pub });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    // Parse `/api/artifacts/<id>[/<action>]`
    const rest = pathname.slice('/api/artifacts/'.length);
    const segs = rest.split('/').filter(Boolean);
    const id = segs[0] ?? '';
    const action = segs[1] ?? '';

    if (!isValidArtifactId(id)) {
      sendJson(res, 404, { ok: false, error: 'Invalid artifact ID.' });
      return true;
    }

    // GET /api/artifacts/<id> — full artifact detail
    if (!action && method === 'GET') {
      const meta = await service.store.getAsync(id);
      if (!meta) {
        sendJson(res, 404, { ok: false, error: 'Artifact not found.' });
        return true;
      }
      const vParam = Number(url.searchParams.get('version') ?? 0);
      const ver = service.store.getVersion(meta, vParam > 0 ? vParam : undefined);
      const [dbStats, assets, comments, publicShare] = await Promise.all([
        service.db.statsAsync(id),
        service.assets.listAsync(id),
        service.comments.listAsync(id, { includeVisitors: true }),
        service.publicShare.getStateAsync(id, meta),
      ]);
      sendJson(res, 200, {
        ok: true,
        artifact: meta,
        version: ver,
        previewUrl: service.getPreviewUrl(id, vParam > 0 ? vParam : undefined),
        referenceUrl: service.getReferenceUrl(id, vParam > 0 ? vParam : undefined),
        hasReference: Boolean(ver?.hasReference),
        dbStats,
        assets,
        comments,
        lan: service.lanShare.getState(id),
        publicShare,
        backend: service.backend.getStatus(id),
      });
      return true;
    }

    // PATCH /api/artifacts/<id> — update metadata (title, pin, archive, folder)
    if (!action && method === 'PATCH') {
      if (!canControl) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const updated = await service.store.updateMetadataAsync(id, {
          title: typeof body.title === 'string' ? body.title : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          icon: typeof body.icon === 'string' ? body.icon : undefined,
          folder:
            body.folder === null
              ? null
              : typeof body.folder === 'string'
                ? body.folder
                : undefined,
          pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
          archived: typeof body.archived === 'boolean' ? body.archived : undefined,
        });
        sendJson(res, 200, { ok: true, artifact: updated });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    // DELETE /api/artifacts/<id>
    if (!action && method === 'DELETE') {
      if (!canControl) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return true;
      }
      const result = await service.deleteArtifactWithStatus(id);
      sendJson(res, 200, {
        ok: true,
        deleted: result.deleted,
        publicShareTakedown: result.publicShareTakedown,
        takedownQueued: result.publicShareTakedown === 'queued',
        ...(result.pendingTakedown ? { pendingTakedown: result.pendingTakedown } : {}),
      });
      return true;
    }

    // GET/HEAD /api/artifacts/<id>/thumb — cached or lazily captured cover thumbnail
    if (action === 'thumb' && (method === 'GET' || method === 'HEAD')) {
      const thumb = await service.ensureThumbnail(id);
      if (!thumb) {
        sendJson(res, 404, { ok: false, error: 'Thumbnail unavailable.' });
        return true;
      }
      const isPng =
        thumb.data.byteLength >= 4 &&
        thumb.data[0] === 0x89 &&
        thumb.data[1] === 0x50 &&
        thumb.data[2] === 0x4e &&
        thumb.data[3] === 0x47;
      res.writeHead(200, {
        'Content-Type': isPng ? 'image/png' : 'image/jpeg',
        'Content-Length': String(thumb.data.byteLength),
        'Cache-Control': 'private, max-age=120',
      });
      res.end(method === 'HEAD' ? undefined : thumb.data);
      return true;
    }

    // GET /api/artifacts/<id>/reference?version=N (JSON) or /reference.md (raw text/markdown)
    if ((action === 'reference' || action === 'reference.md' || action === 'agent.md') && (method === 'GET' || method === 'HEAD')) {
      const vParam = Number(url.searchParams.get('version') ?? 0);
      const resolvedRef = await service.getAgentReferenceAsync(id, vParam > 0 ? vParam : undefined);
      if (!resolvedRef) {
        sendJson(res, 404, { ok: false, error: 'Artifact reference not found.' });
        return true;
      }
      if (action === 'reference') {
        sendJson(res, 200, {
          ok: true,
          id,
          version: resolvedRef.version,
          explicit: resolvedRef.explicit,
          tokens: resolvedRef.tokens,
          filename: resolvedRef.filename,
          markdown: resolvedRef.markdown,
          referenceUrl: service.getReferenceUrl(id, vParam > 0 ? vParam : undefined),
        });
        return true;
      }
      sendArtifactMarkdownResponse(res, method, resolvedRef, {
        cacheControl: 'no-store',
        ...(url.searchParams.get('download') === '1'
          ? {
              contentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(resolvedRef.filename)}`,
            }
          : {}),
      });
      return true;
    }

    // GET /api/artifacts/<id>/source?version=N
    if (action === 'source' && method === 'GET') {
      try {
        const vParam = Number(url.searchParams.get('version') ?? 0);
        const vNum = vParam > 0 ? vParam : undefined;
        const meta = await service.store.getAsync(id);
        if (!meta) {
          throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
        }
        const [rawFiles, resolvedRef] = await Promise.all([
          service.store.listVersionSourcesAsync(id, vNum, meta),
          service.getAgentReferenceAsync(id, vNum, meta),
        ]);
        let files = rawFiles;
        if (resolvedRef) {
          const refEntry = {
            path: 'agent.md',
            size: Buffer.byteLength(resolvedRef.markdown, 'utf8'),
            isText: true,
            content: resolvedRef.markdown,
          };
          const withoutRef = rawFiles.filter((f) => f.path !== 'agent.md');
          const htmlIdx = withoutRef.findIndex((f) => f.path === 'index.html');
          const insertAt = htmlIdx >= 0 ? htmlIdx + 1 : 0;
          files = [
            ...withoutRef.slice(0, insertAt),
            refEntry,
            ...withoutRef.slice(insertAt),
          ];
        }
        sendJson(res, 200, { ok: true, files });
      } catch (err) {
        sendJson(res, 404, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    // GET /api/artifacts/<id>/diff?from=1&to=2
    if (action === 'diff' && method === 'GET') {
      try {
        const from = Number(url.searchParams.get('from') ?? 1);
        const to = Number(url.searchParams.get('to') ?? 2);
        const diffs = await service.store.diffVersionsAsync(id, from, to);
        sendJson(res, 200, { ok: true, from, to, diffs });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    // POST /api/artifacts/<id>/restore — non-destructively restore a prior version as a new head
    if (action === 'restore' && method === 'POST') {
      if (!canControl) {
        sendJson(res, 403, { ok: false, error: 'Read-only viewer cannot restore artifact versions.' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const version = body.version;
        if (typeof version !== 'number' || !Number.isInteger(version) || version <= 0) {
          sendJson(res, 400, { ok: false, error: 'A positive integer version is required.' });
          return true;
        }
        const restored = await service.restoreVersion(id, version, {
          agent: typeof body.agent === 'string' ? body.agent : 'user',
          label: typeof body.label === 'string' ? body.label : undefined,
        });
        sendJson(res, 200, { ok: true, ...restored });
      } catch (err) {
        const status = err instanceof ArtifactStoreError && err.code === 'not_found' ? 404 : 400;
        sendJson(res, status, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    // GET/POST /api/artifacts/<id>/comments
    if (action === 'comments') {
      if (method === 'GET') {
        const vParam = Number(url.searchParams.get('version') ?? 0);
        const threads = await service.comments.listAsync(id, {
          includeVisitors: true,
          ...(vParam > 0 ? { version: vParam } : {}),
        });
        sendJson(res, 200, { ok: true, threads });
        return true;
      }
      if (method === 'POST') {
        if (!canControl) {
          sendJson(res, 403, { ok: false, error: 'Forbidden' });
          return true;
        }
        try {
          const body = await readJsonBody(req);
          const op = String(body.op ?? 'create');
          if (op === 'create') {
            const meta = service.store.get(id);
            const latestN = (meta ? service.store.getLatestVersion(meta)?.n : 1) ?? 1;
            const version = typeof body.version === 'number' && body.version > 0 ? body.version : latestN;
            const thread = service.comments.create(id, {
              version,
              author: 'owner',
              text: String(body.text ?? ''),
              anchor: body.anchor as ArtifactCommentAnchor | undefined,
            });
            let refinement: unknown;
            if (body.sendToAgent && deps.dispatchRefinementToManagedAgent) {
              refinement = await deps.dispatchRefinementToManagedAgent({
                artifactId: id,
                version,
                threadId: thread.id,
                instruction: String(body.text ?? ''),
                anchor: thread.anchor,
              });
            }
            sendJson(res, 200, { ok: true, thread, ...(refinement ? { refinement } : {}) });
          } else if (op === 'reply') {
            const thread = service.comments.reply(id, String(body.threadId ?? ''), {
              author: 'owner',
              text: String(body.text ?? ''),
            });
            let refinement: unknown;
            if (body.sendToAgent && deps.dispatchRefinementToManagedAgent) {
              refinement = await deps.dispatchRefinementToManagedAgent({
                artifactId: id,
                version: thread.version,
                threadId: thread.id,
                instruction: String(body.text ?? ''),
                anchor: thread.anchor,
              });
            }
            sendJson(res, 200, { ok: true, thread, ...(refinement ? { refinement } : {}) });
          } else if (op === 'resolve') {
            const thread = service.comments.setResolved(
              id,
              String(body.threadId ?? ''),
              body.resolved !== false,
            );
            sendJson(res, 200, { ok: true, thread });
          } else if (op === 'delete') {
            const deleted = service.comments.deleteThread(id, String(body.threadId ?? ''));
            sendJson(res, 200, { ok: true, deleted });
          } else {
            sendJson(res, 400, { ok: false, error: `Unknown comment op "${op}"` });
          }
        } catch (err) {
          sendJson(res, 400, { ok: false, error: (err as Error).message });
        }
        return true;
      }
    }

    // GET/POST /api/artifacts/<id>/db — graphical DB browser & clear
    if (action === 'db') {
      if (method === 'GET') {
        const docs = service.db.listAll(id, 300);
        sendJson(res, 200, { ok: true, docs, stats: service.db.stats(id) });
        return true;
      }
      if (method === 'POST') {
        if (!canControl) {
          sendJson(res, 403, { ok: false, error: 'Forbidden' });
          return true;
        }
        try {
          const body = await readJsonBody(req);
          const op = String(body.op ?? '');
          if (op === 'set') {
            const doc = service.db.set(id, String(body.path ?? ''), body.data as Record<string, unknown>);
            sendJson(res, 200, { ok: true, doc });
          } else if (op === 'delete') {
            const r = service.db.delete(id, String(body.path ?? ''));
            sendJson(res, 200, { ok: true, ...r });
          } else if (op === 'clear') {
            service.db.clearArtifact(id);
            sendJson(res, 200, { ok: true });
          } else {
            sendJson(res, 400, { ok: false, error: `Unknown db op "${op}"` });
          }
        } catch (err) {
          sendJson(res, 400, { ok: false, error: (err as Error).message });
        }
        return true;
      }
    }

    // POST /api/artifacts/<id>/duplicate
    if (action === 'duplicate' && method === 'POST') {
      if (!canControl) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return true;
      }
      try {
        const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const resDup = await service.store.duplicateAsync(
          id,
          typeof body.title === 'string' ? body.title : undefined,
        );
        sendJson(res, 200, {
          ok: true,
          ...resDup,
          previewUrl: service.getPreviewUrl(resDup.artifact.id),
        });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    // GET /api/artifacts/<id>/public-share — inspect Cloudflare public web share state
    if (action === 'public-share' && method === 'GET') {
      sendJson(res, 200, { ok: true, publicShare: await service.publicShare.getStateAsync(id) });
      return true;
    }

    // POST /api/artifacts/<id>/public-share — publish, update, rename, or unpublish public web share
    if (action === 'public-share' && method === 'POST') {
      if (!canControl) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const op = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'publish';
        let state;
        if (op === 'unpublish') {
          state = await service.publicShare.unpublish(id);
        } else if (op === 'rename') {
          state = await service.publicShare.rename(
            id,
            typeof body.slug === 'string' ? body.slug : '',
          );
        } else if (op === 'set_endpoint') {
          if (
            body.endpoint !== undefined &&
            body.endpoint !== null &&
            typeof body.endpoint !== 'string'
          ) {
            throw new Error('Invalid share server URL. Must start with https://.');
          }
          service.publicShare.setConfiguredEndpoint(
            typeof body.endpoint === 'string' ? body.endpoint : null,
          );
          state = service.publicShare.getState(id);
        } else {
          if (
            body.endpoint !== undefined &&
            body.endpoint !== null &&
            typeof body.endpoint !== 'string'
          ) {
            throw new Error('Invalid share server URL. Must start with https://.');
          }
          state = await service.publicShare.publish(id, {
            slug: typeof body.slug === 'string' ? body.slug : undefined,
            endpoint: typeof body.endpoint === 'string' ? body.endpoint : undefined,
            version: typeof body.version === 'number' ? body.version : undefined,
          });
        }
        sendJson(res, 200, { ok: true, publicShare: state });
      } catch (err) {
        sendJson(res, classifyPublicShareErrorStatus(err), {
          ok: false,
          error: (err as Error).message,
        });
      }
      return true;
    }

    // POST /api/artifacts/<id>/lan — toggle zero-cloud LAN sharing
    if (action === 'lan' && method === 'POST') {
      if (!canControl) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const shouldShare = Boolean(body.on ?? body.enabled);
        const state = shouldShare
          ? await service.lanShare.share(id)
          : await service.lanShare.unshare(id);
        sendJson(res, 200, { ok: true, lan: state });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    // GET /api/artifacts/<id>/export?format=zip|html&version=N
    if (action === 'export' && method === 'GET') {
      try {
        const format = url.searchParams.get('format') === 'html' ? 'html' : 'zip';
        const vParam = Number(url.searchParams.get('version') ?? 0);
        const vNum = vParam > 0 ? vParam : undefined;
        if (format === 'html') {
          const { filename, html } = await service.exportHtmlAsync(id, vNum);
          const buf = Buffer.from(html, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': String(buf.byteLength),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
            'Cache-Control': 'no-store',
          });
          res.end(buf);
        } else {
          const { filename, stream } = await service.exportZipStream(id, vNum);
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
            'Cache-Control': 'no-store',
          });
          await pipeline(stream, res);
        }
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 400, { ok: false, error: (err as Error).message });
        } else if (!res.destroyed) {
          res.destroy();
        }
      }
      return true;
    }

    return false;
  };
}
