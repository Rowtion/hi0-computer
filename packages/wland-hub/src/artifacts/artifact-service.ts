import type { IncomingMessage, ServerResponse } from 'node:http';
import type * as net from 'node:net';
import type { Readable } from 'node:stream';
import type { OffscreenPageVerificationResult } from '../deliverable-quality-gate.js';
import type { EpochFenceContext, EpochFenceProvider } from '../host-browser-epoch-fence.js';
import { isStaleEpochError } from '../host-browser-epoch-fence.js';
import { runPhasedTeardown } from '../lifecycle.js';
import { ArtifactAssetManager } from './artifact-assets.js';
import { ArtifactBackendSupervisor } from './artifact-backend-supervisor.js';
import {
  checkArtifactWithBrowser,
  type ArtifactCheckAction,
  type ArtifactCheckOptions,
  type ArtifactCheckReport,
} from './artifact-check.js';
import { ArtifactCommentsManager } from './artifact-comments.js';
import { ArtifactDbManager } from './artifact-db.js';
import {
  exportArtifactAsStandaloneHtmlAsync,
  exportArtifactAsZipAsync,
  exportArtifactAsZipStream,
} from './artifact-exporter.js';
import { ArtifactHttpController, type ArtifactSampleRequest, type ArtifactSampleResult } from './artifact-http.js';
import { ArtifactLanShareManager } from './artifact-lan-share.js';
import {
  ArtifactPublicShareManager,
  type ArtifactPublicShareManagerOptions,
  type PendingPublicShareTakedown,
} from './artifact-public-share.js';
import {
  ARTIFACT_REFERENCE_FILE,
  formatAgentReferenceDocument,
  type ResolvedAgentReference,
} from './artifact-reference.js';
import {
  ARTIFACT_PAGE_FILE,
  ArtifactStore,
  type ArtifactMeta,
  type PublishArtifactInput,
  type PublishArtifactResult,
} from './artifact-store.js';

export interface ArtifactServiceOptions {
  getSpaceDir: () => string | undefined;
  getHostArtifactStateDir?: () => string | undefined;
  hostStateDir?: string;
  resolveAllowedSourceFile?: (rawPath: string) => string | null;
  getPreviewOrigin: () => string | null;
  getTheme: () => 'dark' | 'light';
  getAllowedFrameAncestors?: () => readonly string[];
  inspectOffscreenPageUrl?: (
    url: string,
    options?: {
      timeoutMs?: number;
      width?: number;
      height?: number;
      theme?: 'light' | 'dark';
      captureScreenshot?: boolean;
      captureFrames?: number;
      frameDelayMs?: number;
      measureFps?: boolean;
      screenshotFormat?: 'jpeg' | 'png';
      extraHeaders?: Record<string, string>;
      actions?: readonly ArtifactCheckAction[];
    },
  ) => Promise<OffscreenPageVerificationResult | null>;
  runSample?: (req: ArtifactSampleRequest) => Promise<ArtifactSampleResult>;
  execInContainer?: (
    command: string,
    opts?: { timeoutMs?: number },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  openGuestTunnel?: (
    guestPort: number,
    timeoutMs?: number,
  ) => Promise<{ socket: net.Socket; initialData: Buffer }>;
  isContainerOnline?: () => boolean;
  epochFence?: EpochFenceProvider;
  onBroadcastSpatialArtifact?: (payload: {
    sessionId?: string;
    artifactId: string;
    version: number;
    title: string;
    previewUrl: string;
  }) => void;
  publicShare?: Omit<ArtifactPublicShareManagerOptions, 'store' | 'getAgentReference'>;
}

export interface ServicePublishInput extends PublishArtifactInput {
  openOnStage?: boolean;
  sessionId?: string;
  epochFence?: EpochFenceContext;
}

export interface ServicePublishResult extends PublishArtifactResult {
  previewUrl: string | null;
  openedOnStage: boolean;
}

/**
 * Unified top-level facade for the Hi0 Artifact Platform (P0 + P1 + P2).
 * Shared identically by built-in Voice/Managed Agents and external MCP clients.
 */
export class ArtifactService {
  readonly store: ArtifactStore;
  readonly db: ArtifactDbManager;
  readonly assets: ArtifactAssetManager;
  readonly comments: ArtifactCommentsManager;
  readonly backend: ArtifactBackendSupervisor;
  readonly lanShare: ArtifactLanShareManager;
  readonly publicShare: ArtifactPublicShareManager;
  readonly http: ArtifactHttpController;
  private readonly options: ArtifactServiceOptions;
  private readonly pendingThumbnails = new Map<string, Promise<{ data: Buffer; mtimeMs: number } | null>>();
  private readonly agentReferenceCache = new Map<string, ResolvedAgentReference>();

  constructor(options: ArtifactServiceOptions) {
    this.options = options;
    this.store = new ArtifactStore({
      getSpaceDir: options.getSpaceDir,
      getHostArtifactStateDir: options.getHostArtifactStateDir,
      hostStateDir: options.hostStateDir,
      resolveAllowedSourceFile: options.resolveAllowedSourceFile,
    });
    this.db = new ArtifactDbManager((id) => this.store.getArtifactDir(id));
    this.assets = new ArtifactAssetManager({
      getArtifactDir: (id) => this.store.getArtifactDir(id),
      listArtifactIds: () => this.store.listAllIds(),
    });
    this.comments = new ArtifactCommentsManager((id) => this.store.getArtifactDir(id));
    this.backend = new ArtifactBackendSupervisor({
      execInContainer: options.execInContainer,
      openGuestTunnel: options.openGuestTunnel,
      isContainerOnline: options.isContainerOnline,
      epochFence: options.epochFence,
    });
    this.lanShare = new ArtifactLanShareManager({
      store: this.store,
      assets: this.assets,
      comments: this.comments,
      getAgentReference: (id, ver) => this.getAgentReference(id, ver),
    });
    this.publicShare = new ArtifactPublicShareManager({
      ...options.publicShare,
      store: this.store,
      getAgentReference: (id, ver) => this.getAgentReference(id, ver),
    });
    this.http = new ArtifactHttpController({
      store: this.store,
      db: this.db,
      assets: this.assets,
      backend: this.backend,
      epochFence: options.epochFence,
      getTheme: options.getTheme,
      getAllowedFrameAncestors: options.getAllowedFrameAncestors,
      getPreviewOrigin: options.getPreviewOrigin,
      getAgentReference: (id, ver) => this.getAgentReference(id, ver),
      runSample: options.runSample,
    });
  }

  getPreviewUrl(id: string, version?: number): string | null {
    const origin = this.options.getPreviewOrigin();
    if (!origin) return null;
    const ref = version && version > 0 ? `${id}@${version}` : id;
    try {
      const parsed = new URL(origin);
      if (parsed.port && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
        // Dedicated per-artifact loopback Secure Context origin (`<id>.a.localhost:<port>`):
        // isolates each artifact from Hub & from sibling artifacts while unlocking WebGPU,
        // WebGL2, Pointer Lock, WASM, Web Workers, AudioWorklet, and relative ES modules.
        return `${parsed.protocol}//${id}.a.localhost:${parsed.port}/a/${ref}/`;
      }
    } catch {
      // Fallback to raw origin
    }
    return `${origin}/a/${ref}/`;
  }

  list(options?: {
    query?: string;
    scope?: 'all' | 'pinned' | 'archived';
    folder?: string;
    limit?: number;
  }): ArtifactMeta[] {
    return this.store.list(options);
  }

  listAsync(options?: {
    query?: string;
    scope?: 'all' | 'pinned' | 'archived';
    folder?: string;
    limit?: number;
  }): Promise<ArtifactMeta[]> {
    return this.store.listAsync(options);
  }

  async publish(input: ServicePublishInput): Promise<ServicePublishResult> {
    const result = await this.store.publishAsync(input);
    // Recycle any running VM backend if version changed
    await this.backend.stopArtifact(result.artifact.id, input.epochFence).catch((err) => {
      if (isStaleEpochError(err)) throw err;
    });
    this.http.notifyVersionPublished(result.artifact.id, result.version.n);

    const previewUrl = this.getPreviewUrl(result.artifact.id);
    let openedOnStage = false;
    if (input.openOnStage !== false && previewUrl && this.options.onBroadcastSpatialArtifact) {
      this.options.onBroadcastSpatialArtifact({
        sessionId: input.sessionId,
        artifactId: result.artifact.id,
        version: result.version.n,
        title: result.artifact.title,
        previewUrl,
      });
      openedOnStage = true;
    }

    return {
      ...result,
      previewUrl,
      openedOnStage,
    };
  }

  async restoreVersion(
    id: string,
    targetVersion: number,
    options?: { agent?: string; label?: string },
  ): Promise<ServicePublishResult> {
    const result = await this.store.restoreVersionAsync(id, targetVersion, options);
    if (result.version.n !== targetVersion) {
      // Recycle any running VM backend and notify open preview clients to reload
      await this.backend.stopArtifact(result.artifact.id).catch(() => undefined);
      this.http.notifyVersionPublished(result.artifact.id, result.version.n);
    }
    return {
      ...result,
      previewUrl: this.getPreviewUrl(result.artifact.id),
      openedOnStage: false,
    };
  }

  async check(options: ArtifactCheckOptions): Promise<ArtifactCheckReport> {
    const epochFence = this.options.epochFence;
    const extraHeaders =
      options.extraHeaders ??
      (epochFence ? { 'x-hi0-agent-epoch': String(epochFence.getSnapshot().epoch) } : undefined);
    return checkArtifactWithBrowser(
      {
        store: this.store,
        assets: this.assets,
        getArtifactPreviewUrl: (id, ver) => this.getPreviewUrl(id, ver),
        inspectOffscreenPageUrl: this.options.inspectOffscreenPageUrl,
      },
      extraHeaders ? { ...options, extraHeaders } : options,
    );
  }

  canCaptureThumbnail(): boolean {
    return Boolean(this.options.inspectOffscreenPageUrl && this.options.getPreviewOrigin());
  }

  async ensureThumbnail(id: string): Promise<{ data: Buffer; mtimeMs: number } | null> {
    const existing = this.store.readThumbnail(id);
    if (existing) return existing;
    if (!this.options.inspectOffscreenPageUrl) return null;
    const meta = this.store.get(id);
    if (!meta) return null;
    const previewUrl = this.getPreviewUrl(id);
    if (!previewUrl) return null;

    const latestN = this.store.getLatestVersion(meta)?.n ?? 1;
    const inflightKey = `${id}@${latestN}`;
    const inflight = this.pendingThumbnails.get(inflightKey);
    if (inflight) return inflight;

    const task = (async () => {
      try {
        const res = await this.options.inspectOffscreenPageUrl!(previewUrl, {
          width: 1200,
          height: 780,
          theme: this.options.getTheme(),
          captureScreenshot: true,
          actions: [{ type: 'wait', ms: 1200 }],
          timeoutMs: 12_000,
        });
        const b64 = res?.screenshotBase64;
        if (!b64) return null;
        const data = Buffer.from(b64, 'base64');
        if (data.byteLength === 0) return null;
        await this.store.writeThumbnailAsync(id, data);
        return { data, mtimeMs: Date.now() };
      } catch {
        return null;
      } finally {
        this.pendingThumbnails.delete(inflightKey);
      }
    })();

    this.pendingThumbnails.set(inflightKey, task);
    return task;
  }

  getAgentReference(id: string, versionNum?: number): ResolvedAgentReference | null {
    const meta = this.store.get(id);
    if (!meta) return null;
    const ver = this.store.getVersion(meta, versionNum);
    if (!ver) return null;
    const dbRev = this.db.getRevision(id);
    const cacheKey = `${id}@${ver.n}:${dbRev}:${meta.updatedAt}:${meta.title}`;
    const cached = this.agentReferenceCache.get(cacheKey);
    if (cached) {
      this.agentReferenceCache.delete(cacheKey);
      this.agentReferenceCache.set(cacheKey, cached);
      return cached;
    }

    const pageRead = this.store.readVersionFile(id, ver.n, ARTIFACT_PAGE_FILE);
    if (!pageRead.ok) return null;
    const refRead = this.store.readVersionFile(id, ver.n, ARTIFACT_REFERENCE_FILE);
    const rawRef = refRead.ok ? refRead.data.toString('utf8') : null;
    // Skip touching SQLite completely when an authored `agent.md` exists; otherwise fetch only
    // the 20 preview records + O(1) count instead of dumping up to 10,000 JSON rows!
    let dbSnapshot: Record<string, Record<string, unknown>> | undefined;
    let dbTotalCount: number | undefined;
    if (!rawRef || !rawRef.trim()) {
      const previewDocs = this.db.listAll(id, 20);
      if (previewDocs.length > 0) {
        dbSnapshot = {};
        for (const doc of previewDocs) {
          dbSnapshot[doc.path] = doc.data;
        }
        dbTotalCount =
          previewDocs.length < 20 ? previewDocs.length : this.db.stats(id).docs;
      }
    }
    const formatted = formatAgentReferenceDocument({
      artifact: meta,
      version: ver,
      rawReference: rawRef,
      html: pageRead.data.toString('utf8'),
      ...(dbSnapshot ? { dbSnapshot, dbTotalCount } : {}),
    });
    if (this.agentReferenceCache.size >= 64) {
      const oldestKey = this.agentReferenceCache.keys().next().value;
      if (oldestKey !== undefined) this.agentReferenceCache.delete(oldestKey);
    }
    this.agentReferenceCache.set(cacheKey, formatted);
    return formatted;
  }

  async getAgentReferenceAsync(
    id: string,
    versionNum?: number,
    knownMeta?: ArtifactMeta,
  ): Promise<ResolvedAgentReference | null> {
    const meta = knownMeta ?? (await this.store.getAsync(id));
    if (!meta) return null;
    const ver = this.store.getVersion(meta, versionNum);
    if (!ver) return null;
    const dbRev = this.db.getRevision(id);
    const cacheKey = `${id}@${ver.n}:${dbRev}:${meta.updatedAt}:${meta.title}`;
    const cached = this.agentReferenceCache.get(cacheKey);
    if (cached) {
      this.agentReferenceCache.delete(cacheKey);
      this.agentReferenceCache.set(cacheKey, cached);
      return cached;
    }

    const [pageRead, refRead] = await Promise.all([
      this.store.readVersionFileAsync(id, ver.n, ARTIFACT_PAGE_FILE, meta),
      this.store.readVersionFileAsync(id, ver.n, ARTIFACT_REFERENCE_FILE, meta),
    ]);
    if (!pageRead.ok) return null;
    const rawRef = refRead.ok ? refRead.data.toString('utf8') : null;
    let dbSnapshot: Record<string, Record<string, unknown>> | undefined;
    let dbTotalCount: number | undefined;
    if (!rawRef || !rawRef.trim()) {
      const previewDocs = this.db.listAll(id, 20);
      if (previewDocs.length > 0) {
        dbSnapshot = {};
        for (const doc of previewDocs) {
          dbSnapshot[doc.path] = doc.data;
        }
        dbTotalCount =
          previewDocs.length < 20 ? previewDocs.length : this.db.stats(id).docs;
      }
    }
    const formatted = formatAgentReferenceDocument({
      artifact: meta,
      version: ver,
      rawReference: rawRef,
      html: pageRead.data.toString('utf8'),
      ...(dbSnapshot ? { dbSnapshot, dbTotalCount } : {}),
    });
    if (this.agentReferenceCache.size >= 64) {
      const oldestKey = this.agentReferenceCache.keys().next().value;
      if (oldestKey !== undefined) this.agentReferenceCache.delete(oldestKey);
    }
    this.agentReferenceCache.set(cacheKey, formatted);
    return formatted;
  }

  getReferenceUrl(id: string, version?: number): string | null {
    const preview = this.getPreviewUrl(id, version);
    return preview ? `${preview}${ARTIFACT_REFERENCE_FILE}` : null;
  }

  exportZipStream(
    id: string,
    versionNum?: number,
  ): Promise<{ filename: string; stream: Readable }> {
    return exportArtifactAsZipStream(this.store, this.db, this.assets, id, versionNum);
  }

  exportZipAsync(
    id: string,
    versionNum?: number,
  ): Promise<{ filename: string; buffer: Buffer }> {
    return exportArtifactAsZipAsync(this.store, this.db, this.assets, id, versionNum);
  }

  exportHtmlAsync(
    id: string,
    versionNum?: number,
  ): Promise<{ filename: string; html: string }> {
    return exportArtifactAsStandaloneHtmlAsync(this.store, this.db, this.assets, id, versionNum);
  }

  async deleteArtifactWithStatus(id: string): Promise<{
    deleted: boolean;
    publicShareTakedown: 'none' | 'completed' | 'queued';
    pendingTakedown: PendingPublicShareTakedown | null;
  }> {
    await this.lanShare.unshare(id).catch(() => undefined);
    const takedown = await this.publicShare.unpublishForDeletion(id);
    await this.backend.stopArtifact(id).catch(() => undefined);
    this.db.closeArtifact(id);
    this.assets.clearArtifact(id);
    const deleted = await this.store.deleteAsync(id);
    return {
      deleted,
      publicShareTakedown: takedown.status,
      pendingTakedown: takedown.pendingTakedown,
    };
  }

  async deleteArtifact(id: string): Promise<boolean> {
    const result = await this.deleteArtifactWithStatus(id);
    return result.deleted;
  }

  handlePreviewHttp(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    return this.http.handleHttp(req, res, url);
  }

  isAllowedPreviewPathname(rawPathname: string): boolean {
    return this.http.isAllowedArtifactPathname(rawPathname);
  }

  private runtimeClosePromise: Promise<void> | null = null;
  private dbClosed = false;

  async closeRuntime(options?: { timeoutMs?: number }): Promise<void> {
    if (!this.runtimeClosePromise) {
      const runtimeTimeoutMs =
        typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
          ? options.timeoutMs
          : 1_500;
      this.runtimeClosePromise = runPhasedTeardown([
        {
          name: 'artifact-streams',
          timeoutMs: runtimeTimeoutMs,
          steps: [{ name: 'artifactHttp.closeAllStreams', run: () => this.http.closeAllStreams() }],
        },
        {
          name: 'artifact-runtime',
          timeoutMs: runtimeTimeoutMs,
          steps: [
            { name: 'artifactPublicShare.close', run: () => this.publicShare.close() },
            { name: 'artifactLanShare.close', run: () => this.lanShare.close() },
            { name: 'artifactBackend.stopAll', run: () => this.backend.stopAll() },
          ],
        },
      ]);
    }
    return this.runtimeClosePromise;
  }

  closePersistence(): void {
    if (this.dbClosed) return;
    this.dbClosed = true;
    this.db.closeAll();
  }

  async close(options?: { timeoutMs?: number }): Promise<void> {
    let runtimeErr: unknown = null;
    try {
      await this.closeRuntime(options);
    } catch (err) {
      runtimeErr = err;
    } finally {
      this.closePersistence();
    }
    if (runtimeErr) {
      throw runtimeErr;
    }
  }
}
