import type { IncomingMessage, ServerResponse } from 'node:http';
import type * as net from 'node:net';
import type { OffscreenPageVerificationResult } from '../deliverable-quality-gate.js';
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
import { exportArtifactAsStandaloneHtml, exportArtifactAsZip } from './artifact-exporter.js';
import { ArtifactHttpController, type ArtifactSampleRequest, type ArtifactSampleResult } from './artifact-http.js';
import { ArtifactLanShareManager } from './artifact-lan-share.js';
import {
  ArtifactStore,
  type ArtifactMeta,
  type PublishArtifactInput,
  type PublishArtifactResult,
} from './artifact-store.js';

export interface ArtifactServiceOptions {
  getSpaceDir: () => string | undefined;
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
      actions?: readonly ArtifactCheckAction[];
    },
  ) => Promise<OffscreenPageVerificationResult | null>;
  runSample?: (req: ArtifactSampleRequest) => Promise<ArtifactSampleResult>;
  execInContainer?: (
    command: string,
    opts?: { timeoutMs?: number },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  openGuestTunnel?: (guestPort: number) => Promise<{ socket: net.Socket; initialData: Buffer }>;
  isContainerOnline?: () => boolean;
  onBroadcastSpatialArtifact?: (payload: {
    sessionId?: string;
    artifactId: string;
    version: number;
    title: string;
    previewUrl: string;
  }) => void;
}

export interface ServicePublishInput extends PublishArtifactInput {
  openOnStage?: boolean;
  sessionId?: string;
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
  readonly http: ArtifactHttpController;
  private readonly options: ArtifactServiceOptions;

  constructor(options: ArtifactServiceOptions) {
    this.options = options;
    this.store = new ArtifactStore({
      getSpaceDir: options.getSpaceDir,
      resolveAllowedSourceFile: options.resolveAllowedSourceFile,
    });
    this.db = new ArtifactDbManager((id) => this.store.getArtifactDir(id));
    this.assets = new ArtifactAssetManager({
      getArtifactDir: (id) => this.store.getArtifactDir(id),
      listArtifactIds: () => this.store.list({ limit: 500 }).map((a) => a.id),
    });
    this.comments = new ArtifactCommentsManager((id) => this.store.getArtifactDir(id));
    this.backend = new ArtifactBackendSupervisor({
      execInContainer: options.execInContainer,
      openGuestTunnel: options.openGuestTunnel,
      isContainerOnline: options.isContainerOnline,
    });
    this.lanShare = new ArtifactLanShareManager({
      store: this.store,
      assets: this.assets,
      comments: this.comments,
    });
    this.http = new ArtifactHttpController({
      store: this.store,
      db: this.db,
      assets: this.assets,
      backend: this.backend,
      getTheme: options.getTheme,
      getAllowedFrameAncestors: options.getAllowedFrameAncestors,
      getPreviewOrigin: options.getPreviewOrigin,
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

  async publish(input: ServicePublishInput): Promise<ServicePublishResult> {
    const result = this.store.publish(input);
    // Recycle any running VM backend if version changed
    await this.backend.stopArtifact(result.artifact.id).catch(() => undefined);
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

  async check(options: ArtifactCheckOptions): Promise<ArtifactCheckReport> {
    return checkArtifactWithBrowser(
      {
        store: this.store,
        assets: this.assets,
        getArtifactPreviewUrl: (id, ver) => this.getPreviewUrl(id, ver),
        inspectOffscreenPageUrl: this.options.inspectOffscreenPageUrl,
      },
      options,
    );
  }

  exportZip(id: string, versionNum?: number): { filename: string; buffer: Buffer } {
    return exportArtifactAsZip(this.store, this.db, this.assets, id, versionNum);
  }

  exportHtml(id: string, versionNum?: number): { filename: string; html: string } {
    return exportArtifactAsStandaloneHtml(this.store, this.db, this.assets, id, versionNum);
  }

  async deleteArtifact(id: string): Promise<boolean> {
    await this.lanShare.unshare(id).catch(() => undefined);
    await this.backend.stopArtifact(id).catch(() => undefined);
    this.db.closeArtifact(id);
    this.assets.clearArtifact(id);
    return this.store.delete(id);
  }

  handlePreviewHttp(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    return this.http.handleHttp(req, res, url);
  }

  isAllowedPreviewPathname(rawPathname: string): boolean {
    return this.http.isAllowedArtifactPathname(rawPathname);
  }

  async close(): Promise<void> {
    this.http.closeAllStreams();
    await this.lanShare.close().catch(() => undefined);
    await this.backend.stopAll().catch(() => undefined);
    this.db.closeAll();
  }
}
