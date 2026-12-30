import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES,
  type ManagedStageFrame,
} from '@hi0/managed-agent';
import { isExplicitPrivacyTakeoverActive, type ArbiterSnapshot } from '../arbiter.js';
import {
  createStageVisionLeaseRunner,
  raceWithTimeout,
  withTimeoutOrNull,
} from '../async-timeout.js';
import {
  computeLumaBlockGridChangeRatio,
  decodeJpegLumaBlockGridAsync,
  type JpegLumaBlockGrid,
} from '../image-codec.js';
import type { LiveReflexHostBrowserLike } from '../managed-live-reflex.js';
import type { ShadowCompositor } from '../shadow-compositor.js';
import type { VmStatus } from '../vm-driver.js';

export type LiveVisionState = 'active' | 'standby' | 'paused_privacy';

export const DEFAULT_LIVE_VISION_INTERVAL_MS = 1_000;
export const DEFAULT_LIVE_VISION_IDLE_STANDBY_MS = 30_000;
const DEFAULT_MICRO_FLICKER_THRESHOLD_RATIO = 0.015;
const MAX_SEND_REJECTION_RETRIES = 5;
const MAX_SEND_REJECTION_DELAY_MS = 16_000;
const FFMPEG_ENOENT_COOLDOWN_MS = 30_000;
const DOWNSCALE_TIER_SIZE_BUCKET_BYTES = 32_768;
const MAX_DOWNSCALE_TIER_MEMORY_ENTRIES = 32;
const MAX_CDP_TIER_MEMORY_ENTRIES = 16;

const DOWNSCALE_TIERS: ReadonlyArray<{ width: number; q: number }> = [
  { width: 760, q: 6 },
  { width: 600, q: 9 },
  { width: 480, q: 12 },
  { width: 384, q: 18 },
];

const ffmpegMissingUntilBySpawn = new WeakMap<typeof spawn, number>();

interface DownscaleJpegOptions {
  /** Optional starting tier index hint (0..3) from adaptive tier memory. */
  startTierHint?: number;
  /** Optional callback invoked with the tier index that fit (or -1 on pass-through). */
  onTierSelected?: (tierIndex: number) => void;
  /** Optional clock override for deterministic cooldown checks. */
  now?: () => number;
  /** Optional spawn override for deterministic testing. */
  spawnFn?: typeof spawn;
}

interface DownscaleBufferResult {
  buffer: Buffer;
  tierIndex: number;
}

function isEnoentError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

async function downscaleJpegToBufferForLiveVision(
  jpegBuf: Buffer,
  maxBytes: number,
  options?: DownscaleJpegOptions,
): Promise<DownscaleBufferResult | null> {
  if (jpegBuf.length === 0) {
    return null;
  }
  if (jpegBuf.length <= maxBytes) {
    options?.onTierSelected?.(-1);
    return { buffer: jpegBuf, tierIndex: -1 };
  }

  const spawnFn = options?.spawnFn ?? spawn;
  const nowFn = options?.now ?? Date.now;
  const missingUntil = ffmpegMissingUntilBySpawn.get(spawnFn) ?? 0;
  if (nowFn() < missingUntil) {
    return null;
  }

  // Use adaptive tier hint when available, otherwise estimate starting tier from input/budget byte ratio
  // so large 1080p/4K JPEGs finish in 1 single ffmpeg invocation instead of 3-4 sequential process spawns.
  const byteRatio = jpegBuf.length / Math.max(1, maxBytes);
  const heuristicStartTierIdx = byteRatio > 7 ? 2 : byteRatio > 3.2 ? 1 : 0;
  const startTierIdx =
    typeof options?.startTierHint === 'number' && Number.isFinite(options.startTierHint)
      ? Math.max(0, Math.min(DOWNSCALE_TIERS.length - 1, Math.floor(options.startTierHint)))
      : heuristicStartTierIdx;

  for (let i = startTierIdx; i < DOWNSCALE_TIERS.length; i += 1) {
    const tier = DOWNSCALE_TIERS[i]!;
    const attempt = await new Promise<{ buffer: Buffer | null; enoent: boolean }>((resolveOut) => {
      let settled = false;
      const done = (val: { buffer: Buffer | null; enoent: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveOut(val);
      };
      let proc;
      try {
        proc = spawnFn(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'image2pipe',
            '-vcodec',
            'mjpeg',
            '-i',
            'pipe:0',
            '-vf',
            `scale='min(${tier.width},iw)':-2`,
            '-q:v',
            String(tier.q),
            '-f',
            'image2pipe',
            '-vcodec',
            'mjpeg',
            'pipe:1',
          ],
          { stdio: ['pipe', 'pipe', 'ignore'] },
        );
      } catch (err) {
        done({ buffer: null, enoent: isEnoentError(err) });
        return;
      }
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        done({ buffer: null, enoent: false });
      }, 650);
      timer.unref?.();
      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.on('error', (err) => done({ buffer: null, enoent: isEnoentError(err) }));
      proc.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          done({ buffer: Buffer.concat(chunks), enoent: false });
        } else {
          done({ buffer: null, enoent: false });
        }
      });
      proc.stdin.on('error', () => undefined);
      proc.stdin.end(jpegBuf);
    });
    if (attempt.enoent) {
      ffmpegMissingUntilBySpawn.set(spawnFn, nowFn() + FFMPEG_ENOENT_COOLDOWN_MS);
      return null;
    }
    if (attempt.buffer && attempt.buffer.length > 0 && attempt.buffer.length <= maxBytes) {
      ffmpegMissingUntilBySpawn.delete(spawnFn);
      options?.onTierSelected?.(i);
      return { buffer: attempt.buffer, tierIndex: i };
    }
  }
  return null;
}

/**
 * Off-CDP JPEG downscaler for 1 FPS live vision (`<= 44 KiB`) using an in-memory ffmpeg mjpeg pipe.
 * Keeps Chromium's compositor metrics untouched while live screencast is streaming.
 */
export async function downscaleJpegForLiveVision(
  jpegBuf: Buffer,
  maxBytes: number,
  options?: DownscaleJpegOptions,
): Promise<string | null> {
  const result = await downscaleJpegToBufferForLiveVision(jpegBuf, maxBytes, options);
  return result ? result.buffer.toString('base64') : null;
}

/**
 * Computes a decoded 8x8 luma-block change ratio in `[0, 1]` between two JPEG frames
 * to suppress sub-1.5% idle micro-flickers (blinking cursors, status bar seconds).
 * Fails open (`1`) if either payload cannot be decoded as a valid JPEG so real mutations
 * are never accidentally dropped.
 */
function estimateDecodedFrameChangeRatio(
  prevGrid: JpegLumaBlockGrid | null,
  nextGrid: JpegLumaBlockGrid | null,
): number {
  if (!prevGrid || !nextGrid) return 1;
  return computeLumaBlockGridChangeRatio(prevGrid, nextGrid);
}

export interface LiveVisionStreamerOptions {
  getSessionId: () => string;
  isConnected: () => boolean;
  isCleanedUp: () => boolean;
  isSuppressedForBootstrap?: () => boolean;
  hasActiveVisualTask?: () => boolean;
  arbiter?: {
    getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
  };
  getShadow?: () => ShadowCompositor | undefined;
  hostBrowser?: LiveReflexHostBrowserLike | null;
  getVmStatus?: () => Promise<VmStatus | null>;
  getFallbackSnapshotFrame?: (sessionId: string) => Promise<ManagedStageFrame | null>;
  sendVideoFrame: (frame: ManagedStageFrame, options?: { force?: boolean }) => boolean;
  onStateChange?: (state: LiveVisionState) => void;
  downscaleJpeg?: (
    jpegBuf: Buffer,
    maxBytes: number,
    options?: DownscaleJpegOptions,
  ) => Promise<string | null>;
  decodeLumaBlockGrid?: (jpegBuf: Buffer) => Promise<JpegLumaBlockGrid | null>;
  /** Minimum interval between dirty-frame pushes (default 1_000ms). */
  minIntervalMs?: number;
  /** Idle silence timeout before entering STANDBY (default 30_000ms). */
  idleStandbyMs?: number;
  /** Suppress tiny visual flickers below this block-change ratio when idle (default 0.015). */
  microFlickerThresholdRatio?: number;
  cdpTimeoutMs?: number;
  shadowTimeoutMs?: number;
  snapshotTimeoutMs?: number;
  leaseTimeoutMs?: number;
  now?: () => number;
}

/**
 * Event-Driven Dirty-Frame Vision Gate + 30s Idle Standby State Machine (PR 1.4):
 * - Replaces blind `setInterval(1000)` screenshot/ffmpeg polling with `ShadowCompositor.onCommit`
 *   and `HostBrowserManager.onScreencastFrame` dirty signals (zero CPU & zero video tokens on idle).
 * - Fixes the 100% `ffmpeg` cache miss bug by caching downscaled screencasts by `(targetId, seq)`
 *   instead of synthetic `Date.now()` `updatedAt`.
 * - Enforces explicit `ACTIVE` ↔ `STANDBY` ↔ `PAUSED_PRIVACY` transitions with 30s idle standby
 *   and zero-latency wake + immediate post-tool ground-truth frame flush.
 */
interface CapturedStageFrame {
  frame: ManagedStageFrame;
  /** Raw JPEG bytes when available so hashing/decoding avoids base64 round-trips. */
  rawBuffer: Buffer | null;
}

interface DownscaleTierMemoryEntry {
  tierIndex: number;
  lastInputBytes: number;
  framesSinceProbe: number;
}

interface CdpTierMemoryEntry {
  tierIndex: number;
  smallByteStreak: number;
}

export class LiveVisionStreamer {
  private readonly options: LiveVisionStreamerOptions;
  private readonly now: () => number;
  private readonly customDownscaleJpeg:
    | ((
        jpegBuf: Buffer,
        maxBytes: number,
        options?: DownscaleJpegOptions,
      ) => Promise<string | null>)
    | null;
  private readonly decodeLumaBlockGrid: (jpegBuf: Buffer) => Promise<JpegLumaBlockGrid | null>;
  private readonly minIntervalMs: number;
  private readonly idleStandbyMs: number;
  private readonly microFlickerThresholdRatio: number;
  private readonly cdpTimeoutMs: number;
  private readonly shadowTimeoutMs: number;
  private readonly snapshotTimeoutMs: number;
  private readonly runner: ReturnType<typeof createStageVisionLeaseRunner>;

  private state: LiveVisionState = 'active';
  private started = false;
  private lastActivityAt: number;
  private lastSentAt = 0;
  private lastAttemptAt = 0;
  private consecutiveSendRejections = 0;
  private resetGeneration = 0;
  private lastSentFrameHash = '';
  private lastSentLumaGrid: JpegLumaBlockGrid | null = null;
  private lastSentFrameRaw: Buffer | null = null;
  private lastSentFrameB64 = '';

  // Monotonic dirty-tracking sequence numbers
  private latestWaylandCommitSeq = 0;
  private lastSentWaylandCommitSeq = -1;
  private latestBrowserTargetId = '';
  private latestBrowserFrameSeq = 0;
  private lastSentBrowserTargetId = '';
  private lastSentBrowserFrameSeq = -1;
  private hasEventDrivenSource = false;

  // Fixed (targetId, seq) screencast downscale cache (replaces broken `updatedAt` check)
  private downscaledCache: {
    targetId: string;
    seq: number;
    bufferRef: Buffer;
    b64: string;
    rawBuffer: Buffer | null;
  } | null = null;

  // Adaptive tier memory for ffmpeg downscaling (keyed by targetId + approximate input size bucket)
  private readonly downscaleTierMemory = new Map<string, DownscaleTierMemoryEntry>();
  // Adaptive tier memory for CDP fallback Page.captureScreenshot (keyed by viewport WxH)
  private readonly cdpCaptureTierMemory = new Map<string, CdpTierMemoryEntry>();

  private unsubscribeShadow: (() => void) | null = null;
  private unsubscribeBrowser: (() => void) | null = null;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private throttleTimerIsRetry = false;
  private standbyCheckTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: LiveVisionStreamerOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.customDownscaleJpeg = options.downscaleJpeg ?? null;
    this.decodeLumaBlockGrid = options.decodeLumaBlockGrid ?? decodeJpegLumaBlockGridAsync;
    this.minIntervalMs = Math.max(25, Math.floor(options.minIntervalMs ?? DEFAULT_LIVE_VISION_INTERVAL_MS));
    this.idleStandbyMs = Math.max(
      100,
      Math.floor(options.idleStandbyMs ?? DEFAULT_LIVE_VISION_IDLE_STANDBY_MS),
    );
    this.microFlickerThresholdRatio =
      options.microFlickerThresholdRatio ?? DEFAULT_MICRO_FLICKER_THRESHOLD_RATIO;
    this.cdpTimeoutMs = Math.max(10, Math.floor(options.cdpTimeoutMs ?? 1_500));
    this.shadowTimeoutMs = Math.max(10, Math.floor(options.shadowTimeoutMs ?? 1_500));
    this.snapshotTimeoutMs = Math.max(10, Math.floor(options.snapshotTimeoutMs ?? 1_500));
    this.lastActivityAt = this.now();

    const leaseTimeoutMs = Math.max(
      25,
      Math.floor(
        options.leaseTimeoutMs ??
          Math.max(5_000, this.cdpTimeoutMs + this.shadowTimeoutMs + this.snapshotTimeoutMs + 500),
      ),
    );

    this.runner = createStageVisionLeaseRunner({
      leaseTimeoutMs,
      canRun: () =>
        !this.options.isCleanedUp() &&
        this.options.isConnected() &&
        !this.options.isSuppressedForBootstrap?.() &&
        !this.isPrivacyPaused(),
      execute: async (force) => this.executeCaptureAndSend(force),
    });
  }

  get currentState(): LiveVisionState {
    return this.state;
  }

  private isPrivacyPaused(): boolean {
    return isExplicitPrivacyTakeoverActive(this.options.arbiter);
  }

  private setState(next: LiveVisionState): void {
    if (this.state === next) return;
    this.state = next;
    this.options.onStateChange?.(next);
  }

  private syncState(): LiveVisionState {
    if (this.isPrivacyPaused()) {
      this.setState('paused_privacy');
      return this.state;
    }
    const idleMs = this.now() - this.lastActivityAt;
    if (idleMs >= this.idleStandbyMs && !this.options.hasActiveVisualTask?.()) {
      this.setState('standby');
      return this.state;
    }
    this.setState('active');
    return this.state;
  }

  start(): void {
    if (this.started || this.options.isCleanedUp()) return;
    this.started = true;
    this.lastActivityAt = this.now();
    this.bindDirtyEventSources();

    const checkInterval = !this.hasEventDrivenSource
      ? Math.max(25, Math.min(this.minIntervalMs, 2_000))
      : Math.max(100, Math.min(2_000, Math.floor(this.idleStandbyMs / 3)));
    this.standbyCheckTimer = setInterval(() => {
      if (this.options.isCleanedUp()) {
        this.stop();
        return;
      }
      const next = this.syncState();
      // Fallback poll ONLY if neither ShadowCompositor nor HostBrowser exposes event subscriptions
      if (next === 'active' && !this.hasEventDrivenSource && this.now() - this.lastSentAt >= this.minIntervalMs) {
        void this.runner.run(false);
      }
    }, checkInterval);
    this.standbyCheckTimer.unref?.();

    if (this.syncState() === 'active') {
      void this.pushImmediateFrame();
    }
  }

  stop(): void {
    this.started = false;
    this.consecutiveSendRejections = 0;
    if (this.unsubscribeShadow) {
      this.unsubscribeShadow();
      this.unsubscribeShadow = null;
    }
    if (this.unsubscribeBrowser) {
      this.unsubscribeBrowser();
      this.unsubscribeBrowser = null;
    }
    this.clearThrottleTimer();
    if (this.standbyCheckTimer) {
      clearInterval(this.standbyCheckTimer);
      this.standbyCheckTimer = null;
    }
    this.runner.reset();
  }

  reset(): void {
    this.resetGeneration += 1;
    this.consecutiveSendRejections = 0;
    this.clearThrottleTimer();
    this.lastSentFrameHash = '';
    this.lastSentLumaGrid = null;
    this.lastSentFrameRaw = null;
    this.lastSentFrameB64 = '';
    this.lastSentWaylandCommitSeq = -1;
    this.lastSentBrowserFrameSeq = -1;
    this.lastSentBrowserTargetId = '';
    this.downscaledCache = null;
    this.downscaleTierMemory.clear();
    this.cdpCaptureTierMemory.clear();
    this.runner.reset();
  }

  /** Record user speech, IM input, or tool activity; wakes immediately out of STANDBY. */
  markActivity(options?: { pushIfWoken?: boolean }): void {
    const wasStandby = this.state === 'standby';
    this.lastActivityAt = this.now();
    const next = this.syncState();
    if (wasStandby && next === 'active' && options?.pushIfWoken !== false && this.started) {
      void this.pushImmediateFrame();
    }
  }

  /** Force an immediate fresh frame push (e.g. post-tool ground-truth or standby wake), bypassing 1s throttle. */
  async pushImmediateFrame(): Promise<boolean> {
    this.lastActivityAt = this.now();
    this.consecutiveSendRejections = 0;
    if (this.syncState() !== 'active') {
      return false;
    }
    return this.runner.run(true);
  }

  /** Manually check standby transition (useful in deterministic unit tests with mocked clocks). */
  evaluateStandbyNow(): LiveVisionState {
    return this.syncState();
  }

  /** Run a single capture/send gate evaluation (respecting dirty gate when `force` is false). */
  async tick(force = false): Promise<boolean> {
    if (this.syncState() !== 'active') {
      return false;
    }
    return this.runner.run(force);
  }

  private bindDirtyEventSources(): void {
    this.hasEventDrivenSource = false;
    const shadow = this.options.getShadow?.();
    if (shadow && typeof shadow.onCommit === 'function') {
      this.hasEventDrivenSource = true;
      this.unsubscribeShadow = shadow.onCommit((seq) => {
        const isNewer = seq > this.latestWaylandCommitSeq;
        if (isNewer) {
          this.latestWaylandCommitSeq = seq;
          this.consecutiveSendRejections = 0;
        }
        this.scheduleDirtyPush(isNewer);
      });
    }
    const browser = this.options.hostBrowser;
    if (browser && typeof browser.onScreencastFrame === 'function') {
      this.hasEventDrivenSource = true;
      this.unsubscribeBrowser = browser.onScreencastFrame(({ targetId, seq }) => {
        const isNewer =
          targetId !== this.latestBrowserTargetId || seq > this.latestBrowserFrameSeq;
        if (targetId !== this.latestBrowserTargetId) {
          this.latestBrowserTargetId = targetId;
          this.latestBrowserFrameSeq = seq;
        } else if (seq > this.latestBrowserFrameSeq) {
          this.latestBrowserFrameSeq = seq;
        }
        if (isNewer) {
          this.consecutiveSendRejections = 0;
        }
        this.scheduleDirtyPush(isNewer);
      });
    }
  }

  private isDirty(): boolean {
    const shadowDirty =
      this.latestWaylandCommitSeq > 0 &&
      this.latestWaylandCommitSeq !== this.lastSentWaylandCommitSeq;
    const browserDirty =
      this.latestBrowserFrameSeq > 0 &&
      (this.latestBrowserFrameSeq !== this.lastSentBrowserFrameSeq ||
        this.latestBrowserTargetId !== this.lastSentBrowserTargetId);
    return shadowDirty || browserDirty;
  }

  private clearThrottleTimer(): void {
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    this.throttleTimerIsRetry = false;
  }

  private scheduleRejectionRetry(): void {
    const maxDelayMs = Math.max(this.minIntervalMs, MAX_SEND_REJECTION_DELAY_MS);
    const delayMs = Math.min(
      maxDelayMs,
      this.minIntervalMs * 2 ** (this.consecutiveSendRejections - 1),
    );
    this.clearThrottleTimer();
    this.throttleTimerIsRetry = true;
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      this.throttleTimerIsRetry = false;
      if (!this.started || this.options.isCleanedUp()) return;
      if (this.syncState() !== 'active') return;
      if (this.isDirty()) {
        void this.runner.run(false);
      }
    }, delayMs);
    this.throttleTimer.unref?.();
  }

  private scheduleDirtyPush(supersedesRetry = false): void {
    if (!this.started || this.options.isCleanedUp()) return;
    if (this.syncState() !== 'active') return;
    if (!this.isDirty()) return;

    if (this.throttleTimer && this.throttleTimerIsRetry) {
      if (!supersedesRetry) {
        return;
      }
      this.clearThrottleTimer();
    }

    const elapsed = this.now() - Math.max(this.lastSentAt, this.lastAttemptAt);
    if (elapsed >= this.minIntervalMs) {
      this.clearThrottleTimer();
      void this.runner.run(false);
      return;
    }

    if (!this.throttleTimer) {
      const waitMs = Math.max(10, this.minIntervalMs - elapsed);
      this.throttleTimer = setTimeout(() => {
        this.throttleTimer = null;
        this.throttleTimerIsRetry = false;
        if (!this.started || this.options.isCleanedUp()) return;
        if (this.syncState() !== 'active') return;
        if (this.isDirty()) {
          void this.runner.run(false);
        }
      }, waitMs);
      this.throttleTimer.unref?.();
    }
  }

  private getDownscaleTierKey(targetId: string, inputBytes: number): string {
    const bucket = Math.floor(inputBytes / DOWNSCALE_TIER_SIZE_BUCKET_BYTES);
    return `${targetId}:${bucket}`;
  }

  private pickDownscaleStartTier(
    targetId: string,
    inputBytes: number,
  ): { key: string; startTierHint: number | undefined; probedHigherQuality: boolean } {
    const key = this.getDownscaleTierKey(targetId, inputBytes);
    const entry = this.downscaleTierMemory.get(key);
    if (!entry) {
      return { key, startTierHint: undefined, probedHigherQuality: false };
    }
    const significantDrop = inputBytes <= entry.lastInputBytes * 0.75;
    const moderateDrop = inputBytes <= entry.lastInputBytes * 0.88 && entry.framesSinceProbe >= 2;
    if (entry.tierIndex > 0 && (significantDrop || moderateDrop)) {
      return {
        key,
        startTierHint: entry.tierIndex - 1,
        probedHigherQuality: true,
      };
    }
    return {
      key,
      startTierHint: entry.tierIndex,
      probedHigherQuality: false,
    };
  }

  private recordDownscaleTierResult(
    key: string,
    tierIndex: number,
    inputBytes: number,
    probedHigherQuality: boolean,
  ): void {
    if (tierIndex < 0) return;
    const prev = this.downscaleTierMemory.get(key);
    if (!prev && this.downscaleTierMemory.size >= MAX_DOWNSCALE_TIER_MEMORY_ENTRIES) {
      const oldestKey = this.downscaleTierMemory.keys().next().value;
      if (oldestKey !== undefined) {
        this.downscaleTierMemory.delete(oldestKey);
      }
    }
    const nextFramesSinceProbe = probedHigherQuality ? 0 : (prev?.framesSinceProbe ?? 0) + 1;
    this.downscaleTierMemory.set(key, {
      tierIndex,
      lastInputBytes: inputBytes,
      framesSinceProbe: nextFramesSinceProbe,
    });
  }

  private recordCdpTierResult(vpKey: string, tierIndex: number, byteLen: number): void {
    const prev = this.cdpCaptureTierMemory.get(vpKey);
    if (!prev && this.cdpCaptureTierMemory.size >= MAX_CDP_TIER_MEMORY_ENTRIES) {
      const oldestKey = this.cdpCaptureTierMemory.keys().next().value;
      if (oldestKey !== undefined) {
        this.cdpCaptureTierMemory.delete(oldestKey);
      }
    }
    const isSmall = byteLen < GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES * 0.55;
    const smallByteStreak =
      prev && prev.tierIndex === tierIndex && isSmall ? prev.smallByteStreak + 1 : isSmall ? 1 : 0;
    this.cdpCaptureTierMemory.set(vpKey, { tierIndex, smallByteStreak });
  }

  async captureCompactStageJpeg(sessionId: string): Promise<ManagedStageFrame | null> {
    const captured = await this.captureCompactStageJpegInternal(sessionId);
    return captured ? captured.frame : null;
  }

  private async captureCompactStageJpegInternal(
    sessionId: string,
  ): Promise<CapturedStageFrame | null> {
    if (this.isPrivacyPaused()) {
      this.setState('paused_privacy');
      return null;
    }

    const shadow = this.options.getShadow?.();
    const visibleWaylandWins = shadow
      ? shadow
          .windows()
          .filter(
            (w) =>
              !w.hidden &&
              !w.minimized &&
              (w.width === undefined || w.width > 0) &&
              (w.height === undefined || w.height > 0),
          )
      : [];

    const browser = this.options.hostBrowser;
    const preferHostBrowser =
      Boolean(browser?.isRunning()) &&
      (browser?.shouldPreferForDesktopScreenshot
        ? browser.shouldPreferForDesktopScreenshot(visibleWaylandWins.length)
        : visibleWaylandWins.length === 0);

    if (preferHostBrowser && browser) {
      const liveCached = browser.getLatestScreencastJpeg?.();
      if (liveCached && liveCached.buffer.length > 0) {
        const cacheTargetId = liveCached.targetId ?? browser.getActiveTabId?.() ?? 'active';
        const cacheSeq = typeof liveCached.seq === 'number' ? liveCached.seq : -1;

        // Bugfix: hit cache by `(targetId, seq)` (or same Buffer reference when seq unavailable),
        // NEVER comparing synthetic `Date.now()` `updatedAt`!
        const cacheHit =
          this.downscaledCache !== null &&
          ((cacheSeq >= 0 &&
            this.downscaledCache.targetId === cacheTargetId &&
            this.downscaledCache.seq === cacheSeq) ||
            (cacheSeq < 0 && this.downscaledCache.bufferRef === liveCached.buffer));

        if (cacheHit && this.downscaledCache) {
          return {
            frame: {
              mimeType: 'image/jpeg',
              data: this.downscaledCache.b64,
            },
            rawBuffer: this.downscaledCache.rawBuffer,
          };
        }

        const inputBytes = liveCached.buffer.length;
        const { key: tierKey, startTierHint, probedHigherQuality } = this.pickDownscaleStartTier(
          cacheTargetId,
          inputBytes,
        );
        let b64: string | null = null;
        let rawBuffer: Buffer | null = null;

        if (this.customDownscaleJpeg) {
          let selectedTier = -1;
          b64 = await this.customDownscaleJpeg(
            liveCached.buffer,
            GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES,
            {
              startTierHint,
              now: this.now,
              onTierSelected: (idx) => {
                selectedTier = idx;
              },
            },
          );
          if (b64 && selectedTier >= 0) {
            this.recordDownscaleTierResult(tierKey, selectedTier, inputBytes, probedHigherQuality);
          }
        } else {
          const result = await downscaleJpegToBufferForLiveVision(
            liveCached.buffer,
            GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES,
            {
              startTierHint,
              now: this.now,
            },
          );
          if (result) {
            rawBuffer = result.buffer;
            b64 = result.buffer.toString('base64');
            if (result.tierIndex >= 0) {
              this.recordDownscaleTierResult(
                tierKey,
                result.tierIndex,
                inputBytes,
                probedHigherQuality,
              );
            }
          }
        }

        if (b64) {
          this.downscaledCache = {
            targetId: cacheTargetId,
            seq: cacheSeq,
            bufferRef: liveCached.buffer,
            b64,
            rawBuffer,
          };
          if (cacheSeq >= 0) {
            this.latestBrowserTargetId = cacheTargetId;
            this.latestBrowserFrameSeq = Math.max(this.latestBrowserFrameSeq, cacheSeq);
          }
          return {
            frame: {
              mimeType: 'image/jpeg',
              data: b64,
            },
            rawBuffer,
          };
        }
        return null;
      }

      const hbStatus = browser.getStatus?.();
      if (hbStatus?.screencastActive) {
        return null;
      }

      const vp = hbStatus?.viewport;
      const vpW = vp && vp.width > 0 ? vp.width : 1280;
      const vpH = vp && vp.height > 0 ? vp.height : 800;
      const vpKey = `${vpW}x${vpH}`;
      const captureTiers: ReadonlyArray<{ quality: number; scale: number }> = [
        { quality: 58, scale: 0.55 },
        { quality: 42, scale: 0.45 },
        { quality: 30, scale: 0.35 },
      ];
      const cdpEntry = this.cdpCaptureTierMemory.get(vpKey);
      let cdpStartIdx = cdpEntry ? cdpEntry.tierIndex : 0;
      if (cdpEntry && cdpEntry.tierIndex > 0 && cdpEntry.smallByteStreak >= 5) {
        cdpStartIdx = cdpEntry.tierIndex - 1;
      }
      for (let i = cdpStartIdx; i < captureTiers.length; i += 1) {
        const tier = captureTiers[i]!;
        const cdpShotOutcome = await raceWithTimeout(
          browser.cdpCommand<{ data?: string }>(
            'Page.captureScreenshot',
            {
              format: 'jpeg',
              quality: tier.quality,
              fromSurface: true,
              clip: { x: 0, y: 0, width: vpW, height: vpH, scale: tier.scale },
            },
            undefined,
            { timeoutMs: this.cdpTimeoutMs },
          ),
          this.cdpTimeoutMs,
        );
        if (cdpShotOutcome.status === 'timed_out') {
          break;
        }
        const cdpShot = cdpShotOutcome.status === 'resolved' ? cdpShotOutcome.value : null;
        const b64 =
          cdpShot?.ok && typeof cdpShot.result?.data === 'string' ? cdpShot.result.data : '';
        if (b64) {
          const byteLen = Buffer.byteLength(b64, 'base64');
          if (byteLen > 0 && byteLen <= GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES) {
            this.recordCdpTierResult(vpKey, i, byteLen);
            return {
              frame: {
                mimeType: 'image/jpeg',
                data: b64,
              },
              rawBuffer: null,
            };
          }
        }
      }
    }

    if (shadow) {
      if (visibleWaylandWins.length === 0) {
        if (!preferHostBrowser) {
          return null;
        }
      } else {
        const vmStatus = this.options.getVmStatus
          ? await withTimeoutOrNull(this.options.getVmStatus(), this.shadowTimeoutMs)
          : null;
        const canCaptureShadow =
          vmStatus === null || Boolean(vmStatus.vmRunning && vmStatus.waylandReady);
        if (canCaptureShadow) {
          let shot = await withTimeoutOrNull(
            shadow.screenshotEncoded(undefined, {
              format: 'jpeg',
              quality: 58,
              scale: 0.5,
            }),
            this.shadowTimeoutMs,
          );
          if (shot && shot.data.length > GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES - 1_024) {
            shot = await withTimeoutOrNull(
              shadow.screenshotEncoded(undefined, {
                format: 'jpeg',
                quality: 42,
                scale: 0.36,
              }),
              this.shadowTimeoutMs,
            );
          }
          if (
            shot &&
            shot.data.length > 0 &&
            shot.data.length <= GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES
          ) {
            return {
              frame: {
                mimeType: shot.mimeType,
                data: shot.data.toString('base64'),
              },
              rawBuffer: shot.data,
            };
          }
        }
      }
    }

    if (this.options.getFallbackSnapshotFrame) {
      const fallbackFrame = await withTimeoutOrNull(
        this.options.getFallbackSnapshotFrame(sessionId),
        this.snapshotTimeoutMs,
      );
      if (fallbackFrame) {
        return {
          frame: fallbackFrame,
          rawBuffer: null,
        };
      }
    }
    return null;
  }

  private async executeCaptureAndSend(force: boolean): Promise<boolean> {
    if (this.syncState() !== 'active') {
      return false;
    }

    // Event-driven dirty gate: if sources emit commit/screencast events and neither moved,
    // perform ZERO screenshot captures, ZERO ffmpeg calls, and ZERO outbound frames!
    if (!force && this.hasEventDrivenSource && !this.isDirty()) {
      return false;
    }

    // Snapshot dirty sequence numbers BEFORE async capture so commits arriving mid-capture
    // are never marked consumed and instead trigger a trailing push cleanly!
    const capturedWaylandSeq = this.latestWaylandCommitSeq;
    const capturedBrowserTarget = this.latestBrowserTargetId;
    const capturedBrowserSeq = this.latestBrowserFrameSeq;
    const capturedResetGen = this.resetGeneration;

    let sent = false;
    let sendRejected = false;
    try {
      this.lastAttemptAt = this.now();
      const sessionId = this.options.getSessionId();
      const captured = await this.captureCompactStageJpegInternal(sessionId);
      if (
        !captured ||
        this.resetGeneration !== capturedResetGen ||
        this.options.isCleanedUp() ||
        !this.options.isConnected() ||
        this.syncState() !== 'active'
      ) {
        if (!captured && this.resetGeneration === capturedResetGen) {
          // Consume captured sequence numbers so an empty/minimized stage never spin-loops
          this.consecutiveSendRejections = 0;
          this.markSequencesConsumed(capturedWaylandSeq, capturedBrowserTarget, capturedBrowserSeq);
        }
        return false;
      }

      const { frame, rawBuffer } = captured;
      const frameHash = createHash('sha1')
        .update(rawBuffer ?? frame.data)
        .digest('hex');
      if (!force && frameHash === this.lastSentFrameHash) {
        this.consecutiveSendRejections = 0;
        this.markSequencesConsumed(capturedWaylandSeq, capturedBrowserTarget, capturedBrowserSeq);
        return false;
      }

      let nextLumaGrid: JpegLumaBlockGrid | null = null;
      const quietMs = this.now() - this.lastActivityAt;
      const hasBaseline =
        this.lastSentLumaGrid !== null ||
        this.lastSentFrameRaw !== null ||
        this.lastSentFrameB64.length > 0;

      if (!force && quietMs > 3_000 && this.microFlickerThresholdRatio > 0 && hasBaseline) {
        // Lazily decode the baseline grid only when entering the quiet flicker-suppression window.
        let baselineGrid = this.lastSentLumaGrid;
        if (!baselineGrid) {
          const baselineHash = this.lastSentFrameHash;
          const baselineBuf =
            this.lastSentFrameRaw ?? Buffer.from(this.lastSentFrameB64, 'base64');
          baselineGrid = await this.decodeLumaBlockGrid(baselineBuf);
          if (this.resetGeneration !== capturedResetGen) {
            return false;
          }
          if (this.lastSentFrameHash === baselineHash) {
            this.lastSentLumaGrid = baselineGrid;
          }
        }

        const nextBuf = rawBuffer ?? Buffer.from(frame.data, 'base64');
        nextLumaGrid = await this.decodeLumaBlockGrid(nextBuf);

        if (
          this.resetGeneration !== capturedResetGen ||
          this.options.isCleanedUp() ||
          !this.options.isConnected() ||
          this.syncState() !== 'active'
        ) {
          return false;
        }

        // Suppress sub-1.5% micro-flickers (blinking cursors, clock ticks) using decoded 8x8 luma/chroma/AC blocks
        if (
          baselineGrid &&
          nextLumaGrid &&
          estimateDecodedFrameChangeRatio(baselineGrid, nextLumaGrid) <
            this.microFlickerThresholdRatio
        ) {
          this.consecutiveSendRejections = 0;
          this.markSequencesConsumed(capturedWaylandSeq, capturedBrowserTarget, capturedBrowserSeq);
          return false;
        }
      }

      sent = this.options.sendVideoFrame(frame, force ? { force: true } : undefined);
      if (sent) {
        this.lastSentAt = this.now();
        this.lastSentFrameHash = frameHash;
        this.lastSentLumaGrid = nextLumaGrid;
        this.consecutiveSendRejections = 0;
        this.lastSentFrameRaw = rawBuffer;
        this.lastSentFrameB64 = rawBuffer ? '' : frame.data;
        this.markSequencesConsumed(capturedWaylandSeq, capturedBrowserTarget, capturedBrowserSeq);
      } else {
        this.lastAttemptAt = this.now();
        sendRejected = true;
      }
      return sent;
    } finally {
      // Only schedule a trailing dirty push if a NEWER commit/frame arrived mid-capture
      // (prevents 0ms CPU spin-loops when capture returns null or sendVideoFrame rejects).
      const newerEventArrived =
        this.latestWaylandCommitSeq > capturedWaylandSeq ||
        this.latestBrowserTargetId !== capturedBrowserTarget ||
        this.latestBrowserFrameSeq !== capturedBrowserSeq;
      if (this.resetGeneration !== capturedResetGen) {
        // Stale capture superseded by reset(); skip scheduling follow-up timers.
      } else if (this.started && !this.options.isCleanedUp() && newerEventArrived && this.isDirty()) {
        this.consecutiveSendRejections = 0;
        const trailing = setTimeout(() => {
          this.scheduleDirtyPush(true);
        }, 0);
        trailing.unref?.();
      } else if (
        sendRejected &&
        this.started &&
        !this.options.isCleanedUp() &&
        this.syncState() === 'active' &&
        this.isDirty()
      ) {
        this.consecutiveSendRejections += 1;
        if (this.consecutiveSendRejections <= MAX_SEND_REJECTION_RETRIES) {
          this.scheduleRejectionRetry();
        }
      }
    }
  }

  private markSequencesConsumed(
    waylandSeq: number,
    browserTargetId: string,
    browserFrameSeq: number,
  ): void {
    this.lastSentWaylandCommitSeq = Math.max(this.lastSentWaylandCommitSeq, waylandSeq);
    if (
      browserTargetId !== this.lastSentBrowserTargetId ||
      browserFrameSeq >= this.lastSentBrowserFrameSeq
    ) {
      this.lastSentBrowserTargetId = browserTargetId;
      this.lastSentBrowserFrameSeq = browserFrameSeq;
    }
  }
}
