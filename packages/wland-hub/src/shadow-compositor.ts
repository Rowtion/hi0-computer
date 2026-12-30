import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import {
  createHeadless,
  encodePNG,
  type Button,
  type Headless,
  type HeadlessWindow,
  type Key,
  type WindowRef,
} from 'wland/headless';
import {
  assertEpochFence,
  composeEpochSignal,
  createStaleAbortError,
  raceWithEpochFence,
  resolveAgentEpochFence,
  sleepWithEpochFence,
  type EpochFenceContext,
  type EpochFenceProvider,
} from './host-browser-epoch-fence.js';
import { cropRgbaImage, encodeJPEG, encodeJPEGAsync, type CropRegion } from './image-codec.js';
import { maskRgbaRegions, type RedactRect } from './redaction.js';
import type {
  ShadowWorkerActiveWindowJpegResult,
  ShadowWorkerInboundMessage,
  ShadowWorkerOutboundMessage,
  ShadowWorkerScreenshotEncodedResult,
  ShadowWorkerStateSync,
} from './shadow-compositor-protocol.js';
import { resolveHubWorkerUrl } from './singleton-worker-pool.js';

const KEY_ALIASES: Record<string, string> = {
  ctrl: 'ControlLeft',
  control: 'ControlLeft',
  controlleft: 'ControlLeft',
  controlright: 'ControlRight',
  shift: 'ShiftLeft',
  shiftleft: 'ShiftLeft',
  shiftright: 'ShiftRight',
  alt: 'AltLeft',
  option: 'AltLeft',
  altleft: 'AltLeft',
  altright: 'AltRight',
  meta: 'MetaLeft',
  cmd: 'MetaLeft',
  super: 'MetaLeft',
  metaleft: 'MetaLeft',
  enter: 'Enter',
  return: 'Enter',
  kp_enter: 'Enter',
  numpadenter: 'Enter',
  tab: 'Tab',
  esc: 'Escape',
  escape: 'Escape',
  backspace: 'Backspace',
  back_space: 'Backspace',
  space: 'Space',
  up: 'ArrowUp',
  arrowup: 'ArrowUp',
  arrow_up: 'ArrowUp',
  down: 'ArrowDown',
  arrowdown: 'ArrowDown',
  arrow_down: 'ArrowDown',
  left: 'ArrowLeft',
  arrowleft: 'ArrowLeft',
  arrow_left: 'ArrowLeft',
  right: 'ArrowRight',
  arrowright: 'ArrowRight',
  arrow_right: 'ArrowRight',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  page_up: 'PageUp',
  prior: 'PageUp',
  pagedown: 'PageDown',
  page_down: 'PageDown',
  next: 'PageDown',
  control_l: 'ControlLeft',
  control_r: 'ControlRight',
  shift_l: 'ShiftLeft',
  shift_r: 'ShiftRight',
  alt_l: 'AltLeft',
  alt_r: 'AltRight',
  super_l: 'MetaLeft',
  super_r: 'MetaRight',
  capslock: 'CapsLock',
  grave: 'Backquote',
  backquote: 'Backquote',
  '`': 'Backquote',
  tilde: 'Backquote',
  '~': 'Backquote',
  minus: 'Minus',
  '-': 'Minus',
  equal: 'Equal',
  equals: 'Equal',
  '=': 'Equal',
  plus: 'Equal',
  bracketleft: 'BracketLeft',
  '[': 'BracketLeft',
  bracketright: 'BracketRight',
  ']': 'BracketRight',
  backslash: 'Backslash',
  '\\': 'Backslash',
  semicolon: 'Semicolon',
  ';': 'Semicolon',
  apostrophe: 'Quote',
  quote: 'Quote',
  "'": 'Quote',
  comma: 'Comma',
  ',': 'Comma',
  period: 'Period',
  '.': 'Period',
  slash: 'Slash',
  '/': 'Slash',
};

export function normalizeKeyCombo(combo: string): Key[] {
  return combo
    .split('+')
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
      if (/^[a-z]$/i.test(part)) return `Key${part.toUpperCase()}`;
      if (/^[0-9]$/.test(part)) return `Digit${part}`;
      if (/^f([1-9]|1[0-2])$/i.test(part)) return `F${part.slice(1)}`;
      return part;
    });
}

/**
 * Split space-separated multi-chord shortcuts (e.g. VS Code "ctrl+k ctrl+s") into
 * sequential normalized key chords while preserving spaces around "+" ("Ctrl + S").
 */
export function normalizeKeyChordSequence(combo: string): Key[][] {
  if (combo === ' ') return [['Space']];
  const compactPlus = combo.trim().replace(/\s*\+\s*/g, '+');
  if (!compactPlus) return [];
  return compactPlus
    .split(/\s+/)
    .map((segment) => normalizeKeyCombo(segment))
    .filter((keys) => keys.length > 0);
}

/**
 * Convert pixel scroll delta (matching CDP Input.dispatchMouseEvent mouseWheel,
 * where 120px ≈ 1 standard mouse wheel detent) into wland wheel detents.
 * Clamped to ±20 detents per event so a huge pixel delta cannot overshoot whole documents.
 */
export function pixelsToWheelDetents(px: number): number {
  if (!Number.isFinite(px) || px === 0) return 0;
  const detents = px / 120;
  return Math.max(-20, Math.min(20, detents));
}

export interface StripSlotRect {
  key: string;
  order: number;
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
  floating?: boolean;
  parentKey?: string | null;
}

interface AgentStageWindowSnapshot {
  key: string;
  appId: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
  minimized: boolean;
  maximized: boolean;
  floating?: boolean;
  parentKey?: string | null;
  order: number;
  commitSeq: number;
}

export interface AgentStageSnapshot {
  viewport: { width: number; height: number };
  focusedKey: string | null;
  commitSeq: number;
  windows: AgentStageWindowSnapshot[];
}

export interface FloatingDialogCandidate {
  key: string;
  conn: number;
  width: number;
  height: number;
  minW: number;
  minH: number;
  maxW: number;
  maxH: number;
  appId?: string;
  title?: string;
}

/**
 * Identify secondary modal/transient dialogs (e.g. LibreOffice "Confirm File Format",
 * "Insert Sheet", "Chart Wizard", GIMP "Brightness-Contrast", "Welcome", GTK File Choosers)
 * so the strip compositor centers them over their parent at natural size instead of
 * stretching them to a full strip slot and shoving either the parent or dialog off-screen.
 */
export function classifyFloatingDialogs(
  visible: readonly FloatingDialogCandidate[],
  existingStripOrder: readonly string[] = [],
): { primaryByConn: Map<number, string>; floatingKeys: Set<string> } {
  const byConn = new Map<number, FloatingDialogCandidate[]>();
  for (const w of visible) {
    const arr = byConn.get(w.conn);
    if (arr) arr.push(w);
    else byConn.set(w.conn, [w]);
  }

  const orderIndex = new Map<string, number>();
  existingStripOrder.forEach((k, idx) => orderIndex.set(k, idx));

  const primaryByConn = new Map<number, string>();
  const floatingKeys = new Set<string>();

  const FILE_CHOOSER_TITLE_RE =
    /^(save|save as|save file|open|open file|open files|choose|choose file|choose files|select|select file|select files|upload|all files|export|image export|print)\b/i;

  for (const [conn, group] of byConn.entries()) {
    if (group.length <= 1) {
      if (group.length === 1) {
        const sole = group[0];
        const soleAppId = (sole.appId ?? '').toLowerCase();
        const soleTitle = (sole.title ?? '').trim();
        const isStandaloneFileChooser =
          visible.length > 1 &&
          (soleAppId.includes('portal') ||
            soleAppId.includes('filechooser') ||
            FILE_CHOOSER_TITLE_RE.test(soleTitle));
        if (isStandaloneFileChooser) {
          floatingKeys.add(sole.key);
        } else {
          primaryByConn.set(conn, sole.key);
        }
      }
      continue;
    }
    // Primary window for a Wayland connection: prefer an existing strip window with largest area,
    // otherwise the largest window in the connection.
    const sorted = [...group].sort((a, b) => {
      const aInStrip = orderIndex.has(a.key) ? 1 : 0;
      const bInStrip = orderIndex.has(b.key) ? 1 : 0;
      if (aInStrip !== bInStrip) return bInStrip - aInStrip;
      const areaDiff = b.width * b.height - a.width * a.height;
      if (areaDiff !== 0) return areaDiff;
      return (orderIndex.get(a.key) ?? Number.MAX_SAFE_INTEGER) - (orderIndex.get(b.key) ?? Number.MAX_SAFE_INTEGER);
    });
    const primary = sorted[0];
    primaryByConn.set(conn, primary.key);

    for (const w of sorted.slice(1)) {
      const wAppLower = (w.appId ?? '').toLowerCase();
      const wTitle = (w.title ?? '').trim();
      const isFileChooserTitle = FILE_CHOOSER_TITLE_RE.test(wTitle);
      const isPrimaryDocumentWindow =
        !isFileChooserTitle &&
        (/^libreoffice-(writer|calc|impress|draw|math|base|startcenter)$/.test(wAppLower) ||
          /\blibreoffice\s+(writer|calc|impress|draw|math|base)\s*$/i.test(wTitle) ||
          wAppLower === 'code' ||
          wAppLower === 'com.microsoft.vscode');
      if (isPrimaryDocumentWindow) continue;

      const isSizeBounded =
        (w.maxW > 0 && w.maxW < 960) ||
        (w.maxH > 0 && w.maxH < 720) ||
        (w.maxW > 0 && w.minW > 0 && Math.abs(w.maxW - w.minW) <= 4);
      const isCompactDialog =
        (w.width <= 860 && w.height <= 640) ||
        (w.width <= 1160 && w.height <= 560);
      const isSubordinateDialogAppId = Boolean(
        w.appId &&
          primary.appId &&
          wAppLower !== primary.appId.toLowerCase() &&
          wAppLower === 'soffice',
      );
      if (isSizeBounded || isCompactDialog || isSubordinateDialogAppId || isFileChooserTitle) {
        floatingKeys.add(w.key);
      }
    }
  }

  return { primaryByConn, floatingKeys };
}

export function computeCenteredDialogRect(
  winWidth: number,
  winHeight: number,
  viewport: { width: number; height: number } = { width: 1280, height: 800 },
): { x: number; y: number; width: number; height: number } {
  const topMargin = 36;
  const bottomMargin = 48;
  const sideMargin = 16;
  const maxW = Math.max(200, viewport.width - sideMargin * 2);
  const maxH = Math.max(160, viewport.height - topMargin - bottomMargin);
  const width = Math.min(Math.max(160, Math.round(winWidth)), maxW);
  const height = Math.min(Math.max(120, Math.round(winHeight)), maxH);
  const x = Math.max(sideMargin, Math.round((viewport.width - width) / 2));
  const y = Math.max(topMargin, Math.round(topMargin + (maxH - height) / 2));
  return { x, y, width, height };
}

export function computeCenteredStripLayout(
  orderedKeys: readonly string[],
  focusedKey: string | null,
  viewport: { width: number; height: number } = { width: 1280, height: 800 },
): StripSlotRect[] {
  if (orderedKeys.length === 0) return [];
  const top = 36;
  const bottom = 84;
  const gap = 24;
  const height = Math.max(240, viewport.height - top - bottom);
  const rawSlotWidth =
    orderedKeys.length === 1
      ? Math.round(viewport.width * 0.8)
      : Math.round(viewport.width * 0.66);
  const slotWidth = rawSlotWidth - (rawSlotWidth % 2);
  const focusedIdx = Math.max(
    0,
    focusedKey ? orderedKeys.indexOf(focusedKey) : orderedKeys.length - 1,
  );
  const centerX = Math.round((viewport.width - slotWidth) / 2);

  return orderedKeys.map((key, idx) => ({
    key,
    order: idx,
    x: centerX + (idx - focusedIdx) * (slotWidth + gap),
    y: top,
    width: slotWidth,
    height,
    focused: idx === focusedIdx,
  }));
}

export function expandWindowAppNeedles(rawApp: string): string[] {
  const needle = rawApp.trim().toLowerCase();
  if (!needle) return [];
  const out: string[] = [needle];
  const push = (...vals: string[]) => {
    for (const v of vals) {
      if (v && !out.includes(v)) out.push(v);
    }
  };
  if (needle === 'chromium' || needle === 'chrome' || needle === 'browser') {
    push('chromium', 'chrome', 'google-chrome');
  } else if (needle === 'vscode' || needle === 'code') {
    push('com.microsoft.vscode', 'vscode', 'code', 'visual studio code');
  } else if (needle === 'libreoffice-calc' || needle === 'calc') {
    push('libreoffice-calc', 'scalc', 'calc');
  } else if (needle === 'libreoffice-writer' || needle === 'writer') {
    push('libreoffice-writer', 'swriter', 'writer');
  } else if (needle === 'terminal' || needle === 'foot') {
    push('foot', 'terminal');
  }
  return out;
}

export interface ManualWindowLayout {
  key: string;
  appId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  layout?: 'left' | 'right' | 'center' | 'maximize';
  viewportWidth: number;
  viewportHeight: number;
  updatedAt: number;
}

export class ShadowCompositor {
  private upstreamWsUrl: string;
  private readonly onWindowsSync?: (windows: HeadlessWindow[]) => void;
  private headless: Headless | null = null;
  private worker: Worker | null = null;
  private connecting: Promise<Headless | void> | null = null;
  private synced = false;
  private lastCommitAt = 0;
  private commitSeq = 0;
  private commitWaiters = new Set<() => void>();
  private commitListeners = new Set<(seq: number) => void>();
  private windowChangeWaiters = new Set<() => void>();
  private windowPreviewCache = new Map<string, { seq: number; at: number; png: Buffer }>();
  private desktopFrameDigestCache: { commitSeq: number; hash: string } | null = null;
  private encodedShotCache = new Map<
    string,
    {
      seq: number;
      data: Buffer;
      mimeType: 'image/jpeg' | 'image/png';
      width: number;
      height: number;
      fullWidth: number;
      fullHeight: number;
      croppedRegion?: CropRegion;
      redactedCount: number;
    }
  >();
  private stripOrder: string[] = [];
  private lastStripSlots: StripSlotRect[] = [];
  private knownFloating = new Set<string>();
  private activeFocusKey: string | null = null;
  private activeFocusAppId: string | null = null;
  private lastFocusedStripKey: string | null = null;
  private manualGeometry = new Set<string>();
  private manualLayouts = new Map<string, ManualWindowLayout>();
  private viewport: { width: number; height: number } = { width: 1280, height: 800 };
  private arranging = false;
  private arrangeTimer: ReturnType<typeof setTimeout> | null = null;
  private inputQueue: Promise<unknown> = Promise.resolve();
  private readonly epochFence?: EpochFenceProvider;
  private readonly idleDisconnectMs: number;
  private readonly frameIntervalMs: number;
  private readonly isBusy?: () => boolean;
  private readonly createHeadlessFn: typeof createHeadless;
  private readonly hasCustomCreateHeadless: boolean;
  private readonly encodePngFn: typeof encodePNG;
  private readonly disableWorker: boolean;
  private readonly inWorkerEncode: boolean;
  private readonly workerUrlOverride?: URL;
  private readonly createWorkerFn: (workerUrl: URL) => Worker;
  private readonly onCommitPush?: (seq: number, at: number) => void;
  private readonly onLinkClose?: (takenOver?: boolean) => void;
  private readonly onLinkError?: (detail: string) => void;
  private externalTickActive = false;
  private lastWorkerTickActive = false;
  private workerRpcSeq = 0;
  private pendingWorkerRpcs = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      cleanup?: () => void;
    }
  >();
  private workerConnectCallbacks: {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private cachedWindows: HeadlessWindow[] = [];
  private cachedFocused: HeadlessWindow | null = null;
  private cachedStageSnapshot: AgentStageSnapshot | null = null;
  private cachedStripSlots: StripSlotRect[] = [];
  private cachedManualLayouts: ManualWindowLayout[] = [];
  private lastActivityAt = Date.now();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: {
    upstreamWsUrl: string;
    onWindowsSync?: (windows: HeadlessWindow[]) => void;
    /** Auto-disconnect headless capture after this many ms of inactivity (default 45s; 0 disables). */
    idleDisconnectMs?: number;
    /** Scoped tick interval in ms while commit/window listeners or waiters are active (default 33ms). */
    frameIntervalMs?: number;
    /** Optional predicate returning true while an agent tool or capture is actively in flight. */
    isBusy?: () => boolean;
    /** Optional headless factory override (primarily for deterministic unit tests). */
    createHeadlessFn?: typeof createHeadless;
    /** Optional PNG encoder override (primarily for deterministic unit tests). */
    encodePngFn?: typeof encodePNG;
    /** Optional worker script URL override (primarily for unit tests). */
    workerUrl?: URL;
    /** Optional worker factory override (primarily for unit tests). */
    createWorker?: (workerUrl: URL) => Worker;
    /** Force in-process headless mode (used inside the compositor worker thread itself). */
    disableWorker?: boolean;
    /** Encode JPEG synchronously in-thread (used inside the compositor worker thread). */
    inWorkerEncode?: boolean;
    /** Internal worker hook invoked on every commit without enabling tickTimer. */
    onCommitPush?: (seq: number, at: number) => void;
    /** Internal worker hook invoked when the underlying headless link closes. */
    onLinkClose?: (takenOver?: boolean) => void;
    /** Internal worker hook invoked when the underlying headless link errors. */
    onLinkError?: (detail: string) => void;
    /** Optional InputArbiter epoch fence provider for agent input cancellation on human takeover. */
    epochFence?: EpochFenceProvider;
  }) {
    this.upstreamWsUrl = options.upstreamWsUrl;
    this.epochFence = options.epochFence;
    this.onWindowsSync = options.onWindowsSync;
    this.idleDisconnectMs =
      typeof options.idleDisconnectMs === 'number' && Number.isFinite(options.idleDisconnectMs)
        ? Math.max(0, options.idleDisconnectMs)
        : 45_000;
    this.frameIntervalMs =
      typeof options.frameIntervalMs === 'number' && Number.isFinite(options.frameIntervalMs)
        ? Math.max(16, Math.min(250, Math.round(options.frameIntervalMs)))
        : 33;
    this.isBusy = options.isBusy;
    this.hasCustomCreateHeadless = typeof options.createHeadlessFn === 'function';
    this.createHeadlessFn = options.createHeadlessFn ?? createHeadless;
    this.encodePngFn = options.encodePngFn ?? encodePNG;
    this.disableWorker = options.disableWorker === true;
    this.inWorkerEncode = options.inWorkerEncode === true;
    this.workerUrlOverride = options.workerUrl;
    this.createWorkerFn = options.createWorker ?? ((url: URL) => new Worker(url));
    this.onCommitPush = options.onCommitPush;
    this.onLinkClose = options.onLinkClose;
    this.onLinkError = options.onLinkError;
  }

  private shouldUseWorker(): boolean {
    if (this.disableWorker || this.hasCustomCreateHeadless || this.headless !== null) {
      return false;
    }
    return resolveHubWorkerUrl('shadow-compositor-worker.js', this.workerUrlOverride) !== null;
  }

  private isWorkerActive(): boolean {
    return this.worker !== null && this.headless === null;
  }

  private updateWorkerRef(): void {
    if (!this.worker) return;
    if (this.workerConnectCallbacks || this.pendingWorkerRpcs.size > 0) {
      this.worker.ref();
    } else {
      this.worker.unref();
    }
  }

  private postWorkerMessage(msg: ShadowWorkerInboundMessage): void {
    if (!this.worker) return;
    try {
      this.worker.postMessage(msg);
    } catch {
      // Ignore postMessage errors if worker is already closing
    }
  }

  private applyWorkerState(state: ShadowWorkerStateSync): void {
    this.cachedWindows = state.windows;
    this.cachedFocused = state.focused;
    this.activeFocusKey = state.activeFocusKey;
    this.activeFocusAppId = state.activeFocusAppId;
    this.cachedStageSnapshot = state.stageSnapshot;
    this.cachedStripSlots = state.stripSlots;
    this.cachedManualLayouts = state.manualLayouts;
    if (state.commitSeq > this.commitSeq) {
      this.commitSeq = state.commitSeq;
    }
    if (state.digest) {
      this.desktopFrameDigestCache = {
        commitSeq: state.digest.commitSeq,
        hash: state.digest.hash,
      };
    }
  }

  private teardownWorker(err?: Error, wakeWaiters = false): void {
    if (this.workerConnectCallbacks) {
      const cb = this.workerConnectCallbacks;
      this.workerConnectCallbacks = null;
      clearTimeout(cb.timer);
      cb.reject(err ?? new Error('ShadowCompositor worker disconnected'));
    }
    const w = this.worker;
    this.worker = null;
    this.synced = false;
    this.lastWorkerTickActive = false;
    if (this.pendingWorkerRpcs.size > 0) {
      const reason = err ?? new Error('ShadowCompositor worker disconnected');
      const entries = Array.from(this.pendingWorkerRpcs.values());
      this.pendingWorkerRpcs.clear();
      for (const entry of entries) {
        clearTimeout(entry.timer);
        entry.cleanup?.();
        entry.reject(reason);
      }
    }
    this.windowPreviewCache.clear();
    this.desktopFrameDigestCache = null;
    this.encodedShotCache.clear();
    this.activeWindowJpegCache.clear();
    this.cachedWindows = [];
    this.cachedFocused = null;
    this.cachedStageSnapshot = null;
    this.cachedStripSlots = [];
    this.cachedManualLayouts = [];
    if (wakeWaiters) {
      if (this.windowChangeWaiters.size > 0) {
        const list = Array.from(this.windowChangeWaiters);
        this.windowChangeWaiters.clear();
        for (const wake of list) wake();
      }
      if (this.commitWaiters.size > 0) {
        const list = Array.from(this.commitWaiters);
        this.commitWaiters.clear();
        for (const wake of list) wake();
      }
    }
    if (w) {
      try {
        w.postMessage({ type: 'disconnect' } satisfies ShadowWorkerInboundMessage);
      } catch {
        // Ignore if worker already closed
      }
      w.unref();
      void w.terminate().catch(() => null);
    }
  }

  private callWorkerRpc<T>(
    buildMessage: (id: number) => ShadowWorkerInboundMessage,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(createStaleAbortError('shadow.workerRpc', signal, this.epochFence));
    }
    if (!this.worker || !this.synced) {
      return Promise.reject(new Error('ShadowCompositor worker is not connected'));
    }
    const w = this.worker;
    const id = ++this.workerRpcSeq;
    const msg = buildMessage(id);
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const entry = this.pendingWorkerRpcs.get(id);
        if (!entry) return;
        this.pendingWorkerRpcs.delete(id);
        clearTimeout(entry.timer);
        cleanup();
        this.updateWorkerRef();
        entry.reject(createStaleAbortError('shadow.workerRpc', signal!, this.epochFence));
      };
      const timer = setTimeout(() => {
        if (!this.pendingWorkerRpcs.has(id)) return;
        cleanup();
        const timeoutErr = new Error(`ShadowCompositor worker RPC timed out after ${timeoutMs}ms`);
        if (this.worker === w) this.teardownWorker(timeoutErr, true);
        else {
          this.pendingWorkerRpcs.delete(id);
          reject(timeoutErr);
        }
      }, timeoutMs);
      timer.unref?.();
      this.pendingWorkerRpcs.set(id, { resolve: resolve as (value: unknown) => void, reject, timer, cleanup });
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.updateWorkerRef();
      try {
        w.postMessage(msg);
      } catch (err) {
        this.pendingWorkerRpcs.delete(id);
        clearTimeout(timer);
        cleanup();
        this.updateWorkerRef();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private runFencedInput<T>(
    fence: EpochFenceContext | undefined,
    operation: string,
    fn: (effectiveFence: EpochFenceContext | undefined, signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    let effectiveFence: EpochFenceContext | undefined;
    try {
      effectiveFence = resolveAgentEpochFence(this.epochFence, fence, operation);
    } catch (err) {
      return Promise.reject(err);
    }
    const composed = composeEpochSignal(this.epochFence, effectiveFence);
    const run = async (): Promise<T> => {
      assertEpochFence(this.epochFence, effectiveFence, operation);
      return await fn(effectiveFence, composed.signal);
    };
    const queued = this.inputQueue.then(run, run);
    this.inputQueue = queued.catch(() => undefined);
    return raceWithEpochFence(queued, this.epochFence, effectiveFence, operation).finally(() => {
      composed.dispose();
    });
  }

  /** @internal Used by shadow-compositor-worker.ts to drive scoped ticks from main-thread consumers. */
  setExternalTickActive(active: boolean): void {
    this.externalTickActive = active;
    this.syncTickTimer();
  }

  /** @internal Used by shadow-compositor-worker.ts to export cached facade state. */
  exportWorkerState(includeDigest: boolean): ShadowWorkerStateSync {
    const stageSnapshot = this.isConnected() ? this.getStageSnapshot() : null;
    const windows = this.windows();
    const focused = this.headless && this.synced ? (this.headless.focused() ?? null) : null;
    const digest = includeDigest && this.isConnected() ? this.getDesktopFrameDigest() : null;
    return {
      windows,
      focused,
      activeFocusKey: this.activeFocusKey,
      activeFocusAppId: this.activeFocusAppId,
      stageSnapshot,
      stripSlots: [...this.lastStripSlots],
      manualLayouts: this.getManualWindowLayouts().windows,
      commitSeq: this.commitSeq,
      digest,
    };
  }

  /** @internal Used by shadow-compositor-worker.ts to type a single line on the worker thread. */
  workerTypeLine(text: string, windowKey?: string): boolean {
    const hl = this.headless;
    if (!hl || !this.synced) {
      throw new Error('ShadowCompositor not connected');
    }
    if (windowKey) {
      const cur = hl.focused();
      if (!cur || cur.key !== windowKey) {
        const target = hl.window(windowKey);
        if (target && !target.hidden) {
          if (target.minimized) hl.restore(windowKey);
          hl.raise(windowKey);
          hl.tick();
        }
      }
    }
    try {
      hl.type(text);
      hl.tick();
      return true;
    } catch {
      return false;
    }
  }

  /** @internal Used by shadow-compositor-worker.ts to trigger clipboard paste on the worker thread. */
  workerPasteFromClipboard(terminalPaste?: boolean, windowKey?: string): void {
    const hl = this.headless;
    if (!hl || !this.synced) {
      throw new Error('ShadowCompositor not connected');
    }
    if (windowKey) {
      const cur = hl.focused();
      if (!cur || cur.key !== windowKey) {
        const target = hl.window(windowKey);
        if (target && !target.hidden) {
          if (target.minimized) hl.restore(windowKey);
          hl.raise(windowKey);
          hl.tick();
        }
      }
    }
    if (terminalPaste) {
      hl.press('ControlLeft', 'ShiftLeft', 'KeyV');
    } else {
      hl.press('ControlLeft', 'KeyV');
    }
    hl.tick();
  }

  /** @internal Used by shadow-compositor-worker.ts to press Enter on the worker thread. */
  workerPressEnter(windowKey?: string): void {
    const hl = this.headless;
    if (!hl || !this.synced) {
      throw new Error('ShadowCompositor not connected');
    }
    if (windowKey) {
      const cur = hl.focused();
      if (!cur || cur.key !== windowKey) {
        const target = hl.window(windowKey);
        if (target && !target.hidden) {
          if (target.minimized) hl.restore(windowKey);
          hl.raise(windowKey);
          hl.tick();
        }
      }
    }
    hl.press('Enter');
    hl.tick();
  }

  private hasActiveTickConsumers(): boolean {
    return (
      this.commitListeners.size > 0 ||
      this.commitWaiters.size > 0 ||
      this.windowChangeWaiters.size > 0 ||
      this.externalTickActive
    );
  }

  private stopTickTimer(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private syncTickTimer(): void {
    if (this.isWorkerActive()) {
      this.stopTickTimer();
      if (this.synced) {
        const active = this.hasActiveTickConsumers();
        if (active !== this.lastWorkerTickActive) {
          this.lastWorkerTickActive = active;
          this.postWorkerMessage({ type: 'setTickActive', active });
        }
      }
      return;
    }
    if (this.headless && this.synced && this.hasActiveTickConsumers()) {
      if (!this.tickTimer) {
        this.tickTimer = setInterval(() => {
          if (!this.headless || !this.synced || !this.hasActiveTickConsumers()) {
            this.stopTickTimer();
            return;
          }
          try {
            if (typeof this.headless.tick === 'function') {
              this.headless.tick();
            }
          } catch {
            // Ignore transient tick errors if link is closing
          }
        }, this.frameIntervalMs);
        this.tickTimer.unref?.();
      }
    } else {
      this.stopTickTimer();
    }
  }

  touchActivity(): void {
    this.lastActivityAt = Date.now();
    this.scheduleIdleCheck();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleCheck(): void {
    this.clearIdleTimer();
    if (this.idleDisconnectMs <= 0) return;
    if (!this.headless && !this.worker && !this.connecting) return;
    const elapsed = Date.now() - this.lastActivityAt;
    const delay = Math.max(50, this.idleDisconnectMs - elapsed);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.headless && !this.worker && !this.connecting) return;
      if (
        this.commitWaiters.size > 0 ||
        this.windowChangeWaiters.size > 0 ||
        this.isBusy?.()
      ) {
        this.lastActivityAt = Date.now();
        this.scheduleIdleCheck();
        return;
      }
      if (Date.now() - this.lastActivityAt >= this.idleDisconnectMs) {
        this.disconnect();
      } else {
        this.scheduleIdleCheck();
      }
    }, delay);
    this.idleTimer.unref?.();
  }

  setUpstreamWsUrl(url: string): void {
    this.upstreamWsUrl = url;
  }

  getViewport(): { width: number; height: number } {
    return { ...this.viewport };
  }

  setViewport(width: number, height: number): boolean {
    if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
    const clampedW = Math.max(640, Math.min(3840, Math.round(width)));
    const clampedH = Math.max(420, Math.min(2160, Math.round(height)));
    const w = clampedW - (clampedW % 2);
    const h = clampedH - (clampedH % 2);
    if (w === this.viewport.width && h === this.viewport.height) {
      return false;
    }
    this.viewport = { width: w, height: h };
    this.windowPreviewCache.clear();
    this.desktopFrameDigestCache = null;
    this.encodedShotCache.clear();
    this.activeWindowJpegCache.clear();
    if (this.cachedStageSnapshot) {
      this.cachedStageSnapshot = {
        ...this.cachedStageSnapshot,
        viewport: { width: w, height: h },
      };
    }
    if (this.isWorkerActive() && this.synced) {
      this.postWorkerMessage({ type: 'setViewport', width: w, height: h });
      return true;
    }
    if (this.headless && this.synced) {
      try {
        this.headless.setOutput(w, h);
      } catch {
        // Ignore transient output resize errors if link is closing
      }
      this.arrangeStrip();
    }
    return true;
  }

  isConnected(): boolean {
    return (this.headless !== null || this.worker !== null) && this.synced;
  }

  getCommitSeq(): number {
    return this.commitSeq;
  }

  /**
   * Lightweight compositor frame digest for stuck-UI detection without PNG/JPEG
   * encoding or base64 conversion. Caches the last { commitSeq, hash } pair and
   * returns it immediately when commitSeq has not advanced.
   */
  getDesktopFrameDigest(): { commitSeq: number; hash: string } | null {
    if (this.isWorkerActive()) {
      if (!this.synced) return null;
      const cached = this.desktopFrameDigestCache;
      if (!cached || cached.commitSeq !== this.commitSeq) {
        this.postWorkerMessage({ type: 'refreshDigest' });
      }
      return cached ? { commitSeq: cached.commitSeq, hash: cached.hash } : null;
    }
    if (!this.headless || !this.synced) return null;
    this.headless.tick();
    const cached = this.desktopFrameDigestCache;
    if (cached && cached.commitSeq === this.commitSeq) {
      return { commitSeq: cached.commitSeq, hash: cached.hash };
    }
    const seqAtCapture = this.commitSeq;
    const raw = this.headless.screenshot({ scale: 0.25 });
    const hash = createHash('sha256').update(raw.data).digest('hex');
    const digest = { commitSeq: seqAtCapture, hash };
    if (seqAtCapture === this.commitSeq) {
      this.desktopFrameDigestCache = digest;
    }
    return { commitSeq: digest.commitSeq, hash: digest.hash };
  }

  /**
   * Subscribe to Wayland surface commits for event-driven MCP live viewer streaming.
   * Returns an unsubscribe function.
   */
  onCommit(listener: (seq: number) => void): () => void {
    this.commitListeners.add(listener);
    this.syncTickTimer();
    return () => {
      this.commitListeners.delete(listener);
      this.syncTickTimer();
    };
  }

  private windowCropScratch: Uint8Array<ArrayBuffer> | null = null;
  private activeWindowJpegCache = new Map<
    string,
    {
      commitSeq: number;
      result: {
        data: Buffer;
        width: number;
        height: number;
        offsetX: number;
        offsetY: number;
        windowId: string;
        title: string;
        appId: string;
        commitSeq: number;
      };
    }
  >();

  private prepareActiveWindowCrop(
    options?: {
      windowKey?: string | null;
      quality?: number;
      matteTheme?: 'dark' | 'light';
    },
    ownOutputBuffer = false,
  ):
    | {
        kind: 'cached';
        result: NonNullable<ReturnType<ShadowCompositor['captureActiveWindowJpeg']>>;
      }
    | {
        kind: 'crop';
        cacheKey: string;
        seqAtCapture: number;
        clampedQ: number;
        cw: number;
        ch: number;
        x0: number;
        y0: number;
        out: Uint8Array<ArrayBuffer>;
        owned: boolean;
        windowId: string;
        title: string;
        appId: string;
      }
    | null {
    if (!this.headless || !this.synced) return null;
    this.headless.tick();
    const stageSnap = this.getStageSnapshot();
    const visible = (stageSnap?.windows ?? []).filter(
      (w) => !w.minimized && w.width > 0 && w.height > 0,
    );
    if (visible.length === 0) return null;

    const target =
      (options?.windowKey ? visible.find((w) => w.key === options.windowKey) : undefined) ??
      visible.find((w) => w.focused) ??
      visible[visible.length - 1];
    if (!target) return null;

    const isLight = options?.matteTheme === 'light';
    const clampedQ = Math.max(40, Math.min(95, Math.round(options?.quality ?? 90)));
    const cacheKey = `${target.key}:${clampedQ}:${isLight ? 'light' : 'dark'}`;
    const cached = this.activeWindowJpegCache.get(cacheKey);
    if (cached && cached.commitSeq === this.commitSeq && this.commitSeq > 0) {
      return { kind: 'cached', result: cached.result };
    }

    // If the focused window is a small transient child dialog, keep its parent in frame too
    const related = visible.filter(
      (w) =>
        w.key === target.key ||
        w.parentKey === target.key ||
        (target.parentKey && w.key === target.parentKey),
    );

    const seqAtCapture = this.commitSeq;
    const bgR = isLight ? 245 : 17;
    const bgG = isLight ? 247 : 19;
    const bgB = isLight ? 250 : 24;

    // Single-window fast path: composite only the target window's layers instead of the full desktop,
    // and alpha-matte in-place so the owned RGBA buffer can be transferred directly to the JPEG worker.
    if (visible.length === 1 && related.length === 1) {
      try {
        const winRaw = this.headless.screenshot({ window: target.key, scale: 1 });
        if (
          winRaw.width > 0 &&
          winRaw.height > 0 &&
          Math.abs(winRaw.width - Math.round(target.width)) <= 2 &&
          Math.abs(winRaw.height - Math.round(target.height)) <= 2
        ) {
          const out = winRaw.data;
          for (let off = 0; off < out.length; off += 4) {
            const a = out[off + 3];
            if (a === 255) continue;
            if (a === 0) {
              out[off] = bgR;
              out[off + 1] = bgG;
              out[off + 2] = bgB;
              out[off + 3] = 255;
            } else {
              const inv = 255 - a;
              out[off] = (out[off] * a + bgR * inv) >> 8;
              out[off + 1] = (out[off + 1] * a + bgG * inv) >> 8;
              out[off + 2] = (out[off + 2] * a + bgB * inv) >> 8;
              out[off + 3] = 255;
            }
          }
          return {
            kind: 'crop',
            cacheKey,
            seqAtCapture,
            clampedQ,
            cw: winRaw.width,
            ch: winRaw.height,
            x0: Math.floor(target.x),
            y0: Math.floor(target.y),
            out,
            owned:
              ownOutputBuffer &&
              out.byteOffset === 0 &&
              out.byteLength === out.buffer.byteLength,
            windowId: target.key,
            title: target.title || target.appId || target.key,
            appId: target.appId,
          };
        }
      } catch {
        // Fall through to full-desktop crop if window screenshot is unavailable
      }
    }

    const raw = this.headless.screenshot({ scale: 1 });
    let x0 = raw.width;
    let y0 = raw.height;
    let x1 = 0;
    let y1 = 0;
    for (const w of related) {
      if (w.x < x0) x0 = w.x;
      if (w.y < y0) y0 = w.y;
      if (w.x + w.width > x1) x1 = w.x + w.width;
      if (w.y + w.height > y1) y1 = w.y + w.height;
    }
    x0 = Math.max(0, Math.min(raw.width - 1, Math.floor(x0)));
    y0 = Math.max(0, Math.min(raw.height - 1, Math.floor(y0)));
    x1 = Math.max(x0 + 1, Math.min(raw.width, Math.ceil(x1)));
    y1 = Math.max(y0 + 1, Math.min(raw.height, Math.ceil(y1)));

    const cw = x1 - x0;
    const ch = y1 - y0;
    const needed = cw * ch * 4;
    let out: Uint8Array<ArrayBuffer>;
    if (ownOutputBuffer) {
      out = new Uint8Array(new ArrayBuffer(needed));
    } else {
      if (!this.windowCropScratch || this.windowCropScratch.length < needed) {
        this.windowCropScratch = new Uint8Array(new ArrayBuffer(needed));
      }
      out = this.windowCropScratch.subarray(0, needed);
    }
    const src = raw.data;

    for (let row = 0; row < ch; row += 1) {
      let srcOff = ((y0 + row) * raw.width + x0) * 4;
      let dstOff = row * cw * 4;
      for (let col = 0; col < cw; col += 1) {
        const a = src[srcOff + 3];
        if (a === 255) {
          out[dstOff] = src[srcOff];
          out[dstOff + 1] = src[srcOff + 1];
          out[dstOff + 2] = src[srcOff + 2];
          out[dstOff + 3] = 255;
        } else if (a === 0) {
          out[dstOff] = bgR;
          out[dstOff + 1] = bgG;
          out[dstOff + 2] = bgB;
          out[dstOff + 3] = 255;
        } else {
          const inv = 255 - a;
          out[dstOff] = (src[srcOff] * a + bgR * inv) >> 8;
          out[dstOff + 1] = (src[srcOff + 1] * a + bgG * inv) >> 8;
          out[dstOff + 2] = (src[srcOff + 2] * a + bgB * inv) >> 8;
          out[dstOff + 3] = 255;
        }
        srcOff += 4;
        dstOff += 4;
      }
    }

    return {
      kind: 'crop',
      cacheKey,
      seqAtCapture,
      clampedQ,
      cw,
      ch,
      x0,
      y0,
      out,
      owned: ownOutputBuffer,
      windowId: target.key,
      title: target.title || target.appId || target.key,
      appId: target.appId,
    };
  }

  private storeActiveWindowJpegCache(
    cacheKey: string,
    seqAtCapture: number,
    result: NonNullable<ReturnType<ShadowCompositor['captureActiveWindowJpeg']>>,
  ): NonNullable<ReturnType<ShadowCompositor['captureActiveWindowJpeg']>> {
    if (seqAtCapture > 0 && seqAtCapture === this.commitSeq) {
      if (this.activeWindowJpegCache.size >= 4) {
        const oldestKey = this.activeWindowJpegCache.keys().next().value;
        if (oldestKey !== undefined) this.activeWindowJpegCache.delete(oldestKey);
      }
      this.activeWindowJpegCache.set(cacheKey, { commitSeq: seqAtCapture, result });
    }
    return result;
  }

  /**
   * Capture a compact JPEG of ONLY the active (or requested) Wayland window (plus any visible
   * child dialogs attached to it), returning its exact desktop offset `(offsetX, offsetY)` so
   * pointer events map 1:1 with zero coordinate drift. Returns `null` when no visible windows exist.
   */
  captureActiveWindowJpeg(options?: {
    windowKey?: string | null;
    quality?: number;
    matteTheme?: 'dark' | 'light';
  }): {
    data: Buffer;
    width: number;
    height: number;
    offsetX: number;
    offsetY: number;
    windowId: string;
    title: string;
    appId: string;
    commitSeq: number;
  } | null {
    if (this.isWorkerActive()) {
      if (!this.synced) return null;
      const stageSnap = this.cachedStageSnapshot;
      const visible = (stageSnap?.windows ?? []).filter(
        (w) => !w.minimized && w.width > 0 && w.height > 0,
      );
      if (visible.length === 0) return null;
      const target =
        (options?.windowKey ? visible.find((w) => w.key === options.windowKey) : undefined) ??
        visible.find((w) => w.focused) ??
        visible[visible.length - 1];
      if (!target) return null;
      const isLight = options?.matteTheme === 'light';
      const clampedQ = Math.max(40, Math.min(95, Math.round(options?.quality ?? 90)));
      const cacheKey = `${target.key}:${clampedQ}:${isLight ? 'light' : 'dark'}`;
      const cached = this.activeWindowJpegCache.get(cacheKey);
      return cached && cached.commitSeq === this.commitSeq && this.commitSeq > 0
        ? cached.result
        : null;
    }
    try {
      const prep = this.prepareActiveWindowCrop(options);
      if (!prep) return null;
      if (prep.kind === 'cached') return prep.result;
      const data = encodeJPEG({ width: prep.cw, height: prep.ch, data: prep.out }, prep.clampedQ);
      return this.storeActiveWindowJpegCache(prep.cacheKey, prep.seqAtCapture, {
        data,
        width: prep.cw,
        height: prep.ch,
        offsetX: prep.x0,
        offsetY: prep.y0,
        windowId: prep.windowId,
        title: prep.title,
        appId: prep.appId,
        commitSeq: prep.seqAtCapture,
      });
    } catch {
      return null;
    }
  }

  /**
   * Off-thread worker JPEG variant of `captureActiveWindowJpeg` with `commitSeq`-keyed caching
   * across concurrent 30Hz MCP App viewers.
   */
  async captureActiveWindowJpegAsync(options?: {
    windowKey?: string | null;
    quality?: number;
    matteTheme?: 'dark' | 'light';
  }): Promise<ReturnType<ShadowCompositor['captureActiveWindowJpeg']>> {
    if (this.isWorkerActive()) {
      if (!this.synced) return null;
      this.touchActivity();
      const stageSnap = this.cachedStageSnapshot;
      const visible = (stageSnap?.windows ?? []).filter(
        (w) => !w.minimized && w.width > 0 && w.height > 0,
      );
      const target =
        (options?.windowKey ? visible.find((w) => w.key === options.windowKey) : undefined) ??
        visible.find((w) => w.focused) ??
        visible[visible.length - 1];
      const isLight = options?.matteTheme === 'light';
      const clampedQ = Math.max(40, Math.min(95, Math.round(options?.quality ?? 90)));
      const cacheKey = target
        ? `${target.key}:${clampedQ}:${isLight ? 'light' : 'dark'}`
        : null;
      if (cacheKey) {
        const cached = this.activeWindowJpegCache.get(cacheKey);
        if (cached && cached.commitSeq === this.commitSeq && this.commitSeq > 0) {
          return cached.result;
        }
      }
      try {
        const res = await this.callWorkerRpc<ShadowWorkerActiveWindowJpegResult | null>((id) => ({
          type: 'rpc',
          id,
          op: 'captureActiveWindowJpeg',
          options,
        }));
        if (!res) return null;
        const formatted = {
          data: Buffer.from(res.buffer),
          width: res.width,
          height: res.height,
          offsetX: res.offsetX,
          offsetY: res.offsetY,
          windowId: res.windowId,
          title: res.title,
          appId: res.appId,
          commitSeq: res.commitSeq,
        };
        const storeKey = `${res.windowId}:${clampedQ}:${isLight ? 'light' : 'dark'}`;
        return this.storeActiveWindowJpegCache(storeKey, res.commitSeq, formatted);
      } catch {
        return null;
      }
    }
    try {
      const prep = this.prepareActiveWindowCrop(options, !this.inWorkerEncode);
      if (!prep) return null;
      if (prep.kind === 'cached') return prep.result;
      const data = this.inWorkerEncode
        ? encodeJPEG({ width: prep.cw, height: prep.ch, data: prep.out }, prep.clampedQ)
        : await encodeJPEGAsync(
            { width: prep.cw, height: prep.ch, data: prep.out },
            prep.clampedQ,
            { transferBuffer: prep.owned },
          );
      return this.storeActiveWindowJpegCache(prep.cacheKey, prep.seqAtCapture, {
        data,
        width: prep.cw,
        height: prep.ch,
        offsetX: prep.x0,
        offsetY: prep.y0,
        windowId: prep.windowId,
        title: prep.title,
        appId: prep.appId,
        commitSeq: prep.seqAtCapture,
      });
    } catch {
      return null;
    }
  }

  async ensureConnected(timeoutMs = 5000): Promise<Headless | void> {
    this.touchActivity();
    if (this.headless && this.synced) {
      return this.headless;
    }
    if (this.worker && this.synced) {
      return;
    }
    if (this.connecting) {
      return this.connecting;
    }

    if (this.shouldUseWorker()) {
      return this.ensureWorkerConnected(timeoutMs);
    }

    const myGeneration = this.connectGeneration;
    const job = (async () => {
      if (this.headless) {
        try {
          this.headless.dispose();
        } catch {
          // Ignore
        }
        this.headless = null;
        this.synced = false;
      }

      let resolveSync!: () => void;
      let rejectSync!: (err: Error) => void;
      const syncPromise = new Promise<void>((res, rej) => {
        resolveSync = res;
        rejectSync = rej;
      });
      // Prevent unhandledRejection if createHeadless throws before we await syncPromise
      syncPromise.catch(() => undefined);

      const timer = setTimeout(() => {
        rejectSync(new Error('Timed out waiting for ShadowCompositor sync'));
      }, timeoutMs);

      let hl: Awaited<ReturnType<typeof createHeadless>> | null = null;
      try {
        hl = await this.createHeadlessFn({
          link: this.upstreamWsUrl,
          width: this.viewport.width,
          height: this.viewport.height,
          scale: 1,
          decorations: 'server',
          frameInterval: 0,
          background: [0, 0, 0, 0],
          onWindowsChange: () => {
            if (myGeneration !== this.connectGeneration) return;
            this.scheduleStripArrange();
            if (hl) this.onWindowsSync?.(hl.windows());
            if (this.windowChangeWaiters.size > 0) {
              const list = Array.from(this.windowChangeWaiters);
              this.windowChangeWaiters.clear();
              this.syncTickTimer();
              for (const wake of list) wake();
            }
          },
          onEvent: (ev) => {
            if (myGeneration !== this.connectGeneration) {
              clearTimeout(timer);
              rejectSync(new Error('ShadowCompositor disconnected during connect'));
              return;
            }
            if (ev.type === 'synced') {
              this.synced = true;
              this.arrangeStrip();
              this.touchActivity();
              this.syncTickTimer();
              clearTimeout(timer);
              resolveSync();
            } else if (ev.type === 'commit') {
              this.commitSeq += 1;
              this.lastCommitAt = Date.now();
              const activeHl = hl ?? this.headless;
              if (activeHl) {
                try {
                  activeHl.tick();
                } catch {
                  // Ignore transient tick errors if link is closing
                }
              }
              this.onCommitPush?.(this.commitSeq, this.lastCommitAt);
              if (this.commitWaiters.size > 0) {
                const list = Array.from(this.commitWaiters);
                this.commitWaiters.clear();
                this.syncTickTimer();
                for (const wake of list) wake();
              }
              if (this.commitListeners.size > 0) {
                for (const listener of this.commitListeners) {
                  try {
                    listener(this.commitSeq);
                  } catch {
                    // Never allow a viewer callback to break the compositor loop
                  }
                }
              }
            } else if (ev.type === 'close') {
              this.synced = false;
              this.stopTickTimer();
              this.desktopFrameDigestCache = null;
              this.activeWindowJpegCache.clear();
              if (hl && this.headless === hl) {
                this.headless = null;
              }
              this.onLinkClose?.(Boolean(ev.takenOver));
              clearTimeout(timer);
              rejectSync(
                new Error(
                  ev.takenOver
                    ? 'ShadowCompositor taken over by another viewer'
                    : 'ShadowCompositor link closed before sync',
                ),
              );
            } else if (ev.type === 'error') {
              this.onLinkError?.(ev.detail || 'ShadowCompositor link error');
              clearTimeout(timer);
              rejectSync(new Error(ev.detail || 'ShadowCompositor link error'));
            }
          },
        });
      } catch (err) {
        clearTimeout(timer);
        throw err;
      }

      if (myGeneration !== this.connectGeneration) {
        clearTimeout(timer);
        try {
          hl.dispose();
        } catch {
          // Ignore
        }
        throw new Error('ShadowCompositor disconnected during connect');
      }

      this.headless = hl;
      this.syncTickTimer();
      try {
        await syncPromise;
      } catch (err) {
        clearTimeout(timer);
        try {
          hl.dispose();
        } catch {
          // Ignore
        }
        if (this.headless === hl) {
          this.headless = null;
          this.synced = false;
        }
        throw err;
      }
      if (myGeneration !== this.connectGeneration) {
        try {
          hl.dispose();
        } catch {
          // Ignore
        }
        if (this.headless === hl) {
          this.headless = null;
          this.synced = false;
        }
        throw new Error('ShadowCompositor disconnected after sync');
      }
      return hl;
    })();

    this.connecting = job;
    try {
      return await job;
    } finally {
      if (this.connecting === job) {
        this.connecting = null;
      }
    }
  }

  private async ensureWorkerConnected(timeoutMs: number): Promise<void> {
    const workerUrl = resolveHubWorkerUrl('shadow-compositor-worker.js', this.workerUrlOverride);
    if (!workerUrl) {
      throw new Error('ShadowCompositor worker script unavailable');
    }
    const myGeneration = this.connectGeneration;
    const job = (async () => {
      if (this.worker) {
        this.teardownWorker(new Error('ShadowCompositor reconnecting'));
      }
      const w = this.createWorkerFn(workerUrl);
      this.worker = w;

      const syncPromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.worker === w && this.workerConnectCallbacks) {
            this.teardownWorker(new Error('Timed out waiting for ShadowCompositor sync'), true);
          }
        }, timeoutMs);
        timer.unref?.();
        this.workerConnectCallbacks = { resolve, reject, timer };
      });
      // Prevent unhandledRejection if postMessage throws before we await syncPromise
      syncPromise.catch(() => undefined);
      this.updateWorkerRef();

      w.on('message', (msg: ShadowWorkerOutboundMessage) => {
        if (this.worker !== w || myGeneration !== this.connectGeneration) return;
        if (msg.type === 'synced') {
          this.synced = true;
          this.applyWorkerState(msg.state);
          this.touchActivity();
          this.lastWorkerTickActive = this.hasActiveTickConsumers();
          this.postWorkerMessage({ type: 'setTickActive', active: this.lastWorkerTickActive });
          if (this.workerConnectCallbacks) {
            const cb = this.workerConnectCallbacks;
            this.workerConnectCallbacks = null;
            clearTimeout(cb.timer);
            this.updateWorkerRef();
            cb.resolve();
          }
          return;
        }
        if (msg.type === 'commit') {
          this.commitSeq = Math.max(this.commitSeq + 1, msg.commitSeq);
          this.lastCommitAt = msg.at || Date.now();
          if (this.commitWaiters.size > 0) {
            const list = Array.from(this.commitWaiters);
            this.commitWaiters.clear();
            this.syncTickTimer();
            for (const wake of list) wake();
          }
          if (this.commitListeners.size > 0) {
            for (const listener of this.commitListeners) {
              try {
                listener(this.commitSeq);
              } catch {
                // Never allow a viewer callback to break the compositor loop
              }
            }
          }
          return;
        }
        if (msg.type === 'windowsChange') {
          this.applyWorkerState(msg.state);
          this.onWindowsSync?.(this.windows());
          if (this.windowChangeWaiters.size > 0) {
            const list = Array.from(this.windowChangeWaiters);
            this.windowChangeWaiters.clear();
            this.syncTickTimer();
            for (const wake of list) wake();
          }
          return;
        }
        if (msg.type === 'state') {
          this.applyWorkerState(msg.state);
          return;
        }
        if (msg.type === 'digest') {
          this.desktopFrameDigestCache = {
            commitSeq: msg.digest.commitSeq,
            hash: msg.digest.hash,
          };
          return;
        }
        if (msg.type === 'reply') {
          const entry = this.pendingWorkerRpcs.get(msg.id);
          if (!entry) return;
          this.pendingWorkerRpcs.delete(msg.id);
          clearTimeout(entry.timer);
          entry.cleanup?.();
          this.updateWorkerRef();
          if (msg.ok) {
            if (msg.state) {
              this.applyWorkerState(msg.state);
            }
            entry.resolve(msg.result);
          } else {
            entry.reject(new Error(msg.error || 'ShadowCompositor worker RPC failed'));
          }
          return;
        }
        if (msg.type === 'close') {
          const reason = msg.takenOver
            ? new Error('ShadowCompositor taken over by another viewer')
            : new Error('ShadowCompositor link closed');
          this.teardownWorker(reason, true);
          return;
        }
        if (msg.type === 'error') {
          this.teardownWorker(new Error(msg.detail || 'ShadowCompositor link error'), true);
        }
      });

      w.on('messageerror', (err) => {
        if (this.worker === w) {
          const detail = err instanceof Error ? err.message : String(err);
          this.teardownWorker(
            new Error(`ShadowCompositor worker message deserialization error: ${detail}`),
            true,
          );
        }
      });

      w.on('error', (err) => {
        if (this.worker === w) {
          this.teardownWorker(err instanceof Error ? err : new Error(String(err)), true);
        }
      });

      w.on('exit', (code) => {
        if (this.worker === w) {
          this.teardownWorker(new Error(`ShadowCompositor worker exited (code ${code})`), true);
        }
      });

      const initialTickActive = this.hasActiveTickConsumers();
      this.lastWorkerTickActive = initialTickActive;
      try {
        w.postMessage({
          type: 'connect',
          upstreamWsUrl: this.upstreamWsUrl,
          viewport: { ...this.viewport },
          frameIntervalMs: this.frameIntervalMs,
          timeoutMs,
          tickActive: initialTickActive,
        } satisfies ShadowWorkerInboundMessage);
      } catch (err) {
        this.teardownWorker(err instanceof Error ? err : new Error(String(err)), true);
        throw err;
      }

      await syncPromise;
      if (myGeneration !== this.connectGeneration) {
        this.teardownWorker(new Error('ShadowCompositor disconnected after sync'), true);
        throw new Error('ShadowCompositor disconnected after sync');
      }
    })();

    this.connecting = job;
    try {
      await job;
    } finally {
      if (this.connecting === job) {
        this.connecting = null;
      }
    }
  }

  private connectGeneration = 0;

  disconnect(): void {
    this.connectGeneration += 1;
    this.clearIdleTimer();
    this.stopTickTimer();
    if (this.arrangeTimer) {
      clearTimeout(this.arrangeTimer);
      this.arrangeTimer = null;
    }
    this.connecting = null;
    this.synced = false;
    this.windowPreviewCache.clear();
    this.desktopFrameDigestCache = null;
    this.encodedShotCache.clear();
    this.activeWindowJpegCache.clear();
    if (this.worker) {
      this.teardownWorker(new Error('ShadowCompositor disconnected'), true);
    }
    if (this.windowChangeWaiters.size > 0) {
      const list = Array.from(this.windowChangeWaiters);
      this.windowChangeWaiters.clear();
      for (const wake of list) wake();
    }
    if (this.commitWaiters.size > 0) {
      const list = Array.from(this.commitWaiters);
      this.commitWaiters.clear();
      for (const wake of list) wake();
    }
    if (this.headless) {
      try {
        this.headless.dispose();
      } catch {
        // Ignore
      }
      this.headless = null;
    }
  }

  private scheduleStripArrange(preferredFocusKey?: string): void {
    if (preferredFocusKey) {
      this.activeFocusKey = preferredFocusKey;
    }
    if (this.arranging) return;
    if (this.arrangeTimer) {
      clearTimeout(this.arrangeTimer);
    }
    this.arrangeTimer = setTimeout(() => {
      this.arrangeTimer = null;
      this.arrangeStrip(preferredFocusKey);
    }, 60);
  }

  arrangeStrip(preferredFocusKey?: string): StripSlotRect[] {
    if (this.isWorkerActive()) {
      if (!this.synced) return [];
      this.postWorkerMessage({ type: 'arrangeStrip', preferredFocusKey });
      return [...this.cachedStripSlots];
    }
    const hl = this.headless;
    if (!hl || !this.synced || this.arranging) return [];

    const visible = hl.windows().filter((w) => !w.minimized && !w.hidden);
    const liveKeys = new Set(visible.map((w) => w.key));
    const byKey = new Map(visible.map((w) => [w.key, w]));

    // Prune closed windows from stripOrder, knownFloating, and manualGeometry
    this.stripOrder = this.stripOrder.filter((k) => liveKeys.has(k));
    for (const k of Array.from(this.knownFloating)) {
      if (!liveKeys.has(k)) this.knownFloating.delete(k);
    }
    for (const k of Array.from(this.manualGeometry)) {
      if (!liveKeys.has(k)) this.manualGeometry.delete(k);
    }
    for (const k of Array.from(this.manualLayouts.keys())) {
      if (!liveKeys.has(k)) this.manualLayouts.delete(k);
    }

    const { primaryByConn, floatingKeys } = classifyFloatingDialogs(visible, this.stripOrder);
    // Keep already-classified floating dialogs out of stripOrder even if they resize slightly
    for (const k of this.knownFloating) {
      if (liveKeys.has(k)) floatingKeys.add(k);
    }
    for (const k of floatingKeys) {
      this.knownFloating.add(k);
    }
    this.stripOrder = this.stripOrder.filter((k) => !floatingKeys.has(k));

    // Insert newly opened primary windows right after currently focused slot (niri paradigm)
    const newlyOpenedPrimary: string[] = [];
    const newlyOpenedFloating: string[] = [];
    for (const w of visible) {
      if (floatingKeys.has(w.key)) {
        // Track newly opened floating dialogs (those not focused/seen before)
        if (!this.activeFocusKey || w.focused) {
          newlyOpenedFloating.push(w.key);
        }
        continue;
      }
      if (!this.stripOrder.includes(w.key)) {
        const anchorKey =
          this.activeFocusKey && floatingKeys.has(this.activeFocusKey)
            ? primaryByConn.get(byKey.get(this.activeFocusKey)?.conn ?? -1) ?? null
            : this.activeFocusKey;
        const anchorIdx = anchorKey ? this.stripOrder.indexOf(anchorKey) : -1;
        if (anchorIdx >= 0) {
          this.stripOrder.splice(anchorIdx + 1, 0, w.key);
        } else {
          this.stripOrder.push(w.key);
        }
        newlyOpenedPrimary.push(w.key);
      }
    }

    if (this.stripOrder.length === 0 && floatingKeys.size === 0) {
      this.activeFocusKey = null;
      this.lastFocusedStripKey = null;
      return [];
    }

    if (this.lastFocusedStripKey && !this.stripOrder.includes(this.lastFocusedStripKey)) {
      this.lastFocusedStripKey = null;
    }

    const hlFocused = hl.focused();
    if (preferredFocusKey && liveKeys.has(preferredFocusKey)) {
      this.activeFocusKey = preferredFocusKey;
    } else if (hlFocused && floatingKeys.has(hlFocused.key)) {
      this.activeFocusKey = hlFocused.key;
    } else if (newlyOpenedPrimary.length > 0) {
      this.activeFocusKey = newlyOpenedPrimary[newlyOpenedPrimary.length - 1];
    } else if (newlyOpenedFloating.length > 0) {
      this.activeFocusKey = newlyOpenedFloating[newlyOpenedFloating.length - 1];
    } else if (hlFocused && liveKeys.has(hlFocused.key)) {
      this.activeFocusKey = hlFocused.key;
    } else if (!this.activeFocusKey || !liveKeys.has(this.activeFocusKey)) {
      this.activeFocusKey =
        (this.lastFocusedStripKey && liveKeys.has(this.lastFocusedStripKey) ? this.lastFocusedStripKey : null) ??
        this.stripOrder[this.stripOrder.length - 1] ??
        Array.from(floatingKeys)[0] ??
        null;
    }

    if (this.activeFocusKey && byKey.has(this.activeFocusKey)) {
      this.activeFocusAppId = byKey.get(this.activeFocusKey)?.appId ?? this.activeFocusAppId;
    }
    if (this.activeFocusKey && !floatingKeys.has(this.activeFocusKey) && this.stripOrder.includes(this.activeFocusKey)) {
      this.lastFocusedStripKey = this.activeFocusKey;
    }

    // Center the parent strip window when a floating dialog has focus so both parent and dialog stay visible.
    // Prefer the most recently focused strip window on the same Wayland connection (e.g. Writer over Calc).
    let stripFocusKey = this.activeFocusKey;
    if (stripFocusKey && floatingKeys.has(stripFocusKey)) {
      const dialogWin = byKey.get(stripFocusKey);
      const lastWin = this.lastFocusedStripKey ? byKey.get(this.lastFocusedStripKey) : undefined;
      const sameConnLast =
        dialogWin && lastWin && lastWin.conn === dialogWin.conn && this.stripOrder.includes(lastWin.key)
          ? lastWin.key
          : undefined;
      const parentKey = sameConnLast ?? (dialogWin ? primaryByConn.get(dialogWin.conn) : undefined);
      stripFocusKey = parentKey && this.stripOrder.includes(parentKey) ? parentKey : (this.stripOrder[0] ?? null);
    }

    const slots = computeCenteredStripLayout(this.stripOrder, stripFocusKey, this.viewport).map((s) => ({
      ...s,
      floating: false,
      parentKey: null as string | null,
    }));

    const floatingSlots: StripSlotRect[] = [];
    for (const fKey of floatingKeys) {
      const fWin = byKey.get(fKey);
      if (!fWin) continue;
      const rect = computeCenteredDialogRect(fWin.width, fWin.height, this.viewport);
      const sameConnParent = primaryByConn.get(fWin.conn) ?? null;
      const fallbackParent =
        sameConnParent && this.stripOrder.includes(sameConnParent)
          ? sameConnParent
          : stripFocusKey && this.stripOrder.includes(stripFocusKey)
            ? stripFocusKey
            : this.stripOrder[0] ?? null;
      floatingSlots.push({
        key: fKey,
        order: slots.length + floatingSlots.length,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        focused: this.activeFocusKey === fKey,
        floating: true,
        parentKey: fallbackParent,
      });
    }

    this.arranging = true;
    try {
      for (const slot of slots) {
        const win = byKey.get(slot.key);
        if (!win) continue;
        // Respect explicit user/agent move or resize calls instead of snapping windows back to default strip slots.
        if (this.manualGeometry.has(slot.key)) continue;
        if (win.maximized) {
          try {
            hl.setMaximized(slot.key, false);
          } catch {
            // Ignore
          }
        }
        const needMove = Math.abs(win.x - slot.x) > 4 || Math.abs(win.y - slot.y) > 4;
        const needResize = Math.abs(win.width - slot.width) > 12 || Math.abs(win.height - slot.height) > 12;
        if (needResize) {
          hl.resize(slot.key, slot.width, slot.height);
        }
        if (needMove) {
          hl.move(slot.key, slot.x, slot.y);
        }
      }

      // Position floating dialogs centered on-screen at their natural size (never forced to strip width)
      for (const fSlot of floatingSlots) {
        const win = byKey.get(fSlot.key);
        if (!win || this.manualGeometry.has(fSlot.key)) continue;
        const needMove = Math.abs(win.x - fSlot.x) > 4 || Math.abs(win.y - fSlot.y) > 4;
        if (needMove) {
          hl.move(fSlot.key, fSlot.x, fSlot.y);
        }
      }

      if (stripFocusKey && byKey.has(stripFocusKey)) {
        hl.raise(stripFocusKey);
      }
      // Keep floating dialogs belonging to the centered primary window raised above it
      const focusedParentConn = stripFocusKey ? byKey.get(stripFocusKey)?.conn : undefined;
      for (const fSlot of floatingSlots) {
        const fWin = byKey.get(fSlot.key);
        if (fWin && (fSlot.key === this.activeFocusKey || fWin.conn === focusedParentConn)) {
          hl.raise(fSlot.key);
        }
      }
      if (this.activeFocusKey && byKey.has(this.activeFocusKey)) {
        hl.raise(this.activeFocusKey);
      }
      hl.tick();
    } finally {
      this.arranging = false;
    }
    const combined = [...slots, ...floatingSlots];
    this.lastStripSlots = combined;
    return combined;
  }

  getManualWindowLayouts(): {
    viewport: { width: number; height: number };
    focusedKey: string | null;
    focusedAppId: string | null;
    windows: ManualWindowLayout[];
  } {
    if (this.isWorkerActive()) {
      return {
        viewport: { ...this.viewport },
        focusedKey: this.activeFocusKey,
        focusedAppId: this.activeFocusAppId,
        windows: [...this.cachedManualLayouts],
      };
    }
    if (this.headless && this.synced) {
      const liveKeys = new Set(this.headless.windows().map((w) => w.key));
      for (const k of Array.from(this.manualLayouts.keys())) {
        if (!liveKeys.has(k)) this.manualLayouts.delete(k);
      }
    }
    return {
      viewport: { ...this.viewport },
      focusedKey: this.activeFocusKey,
      focusedAppId: this.activeFocusAppId,
      windows: Array.from(this.manualLayouts.values()),
    };
  }

  private recordManualLayout(
    win: HeadlessWindow,
    rect: { x: number; y: number; width: number; height: number },
    layout?: 'left' | 'right' | 'center' | 'maximize',
  ): void {
    this.manualLayouts.set(win.key, {
      key: win.key,
      appId: win.appId,
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
      layout,
      viewportWidth: this.viewport.width,
      viewportHeight: this.viewport.height,
      updatedAt: Date.now(),
    });
  }

  getStageSnapshot(): AgentStageSnapshot | null {
    if (this.isWorkerActive()) {
      if (!this.synced) return null;
      this.touchActivity();
      if (!this.cachedStageSnapshot) {
        return {
          viewport: { ...this.viewport },
          focusedKey: this.activeFocusKey,
          commitSeq: this.commitSeq,
          windows: [],
        };
      }
      return {
        viewport: { ...this.cachedStageSnapshot.viewport },
        focusedKey: this.cachedStageSnapshot.focusedKey,
        commitSeq: this.commitSeq,
        windows: this.cachedStageSnapshot.windows.map((w) => ({ ...w, commitSeq: this.commitSeq })),
      };
    }
    if (!this.headless || !this.synced) return null;
    this.touchActivity();
    const slots = this.arrangeStrip();
    const byKey = new Map(this.headless.windows().map((w) => [w.key, w]));
    const windows: AgentStageWindowSnapshot[] = [];
    for (const slot of slots) {
      const w = byKey.get(slot.key);
      if (!w) continue;
      const manual = this.manualGeometry.has(slot.key);
      windows.push({
        key: w.key,
        appId: w.appId,
        title: w.title || w.appId || 'Window',
        x: manual ? w.x : slot.x,
        y: manual ? w.y : slot.y,
        width: manual ? w.width : slot.width,
        height: manual ? w.height : slot.height,
        focused: slot.focused,
        minimized: w.minimized,
        maximized: w.maximized,
        ...(slot.floating ? { floating: true } : {}),
        ...(slot.parentKey ? { parentKey: slot.parentKey } : {}),
        order: slot.order,
        commitSeq: this.commitSeq,
      });
    }
    return {
      viewport: { ...this.viewport },
      focusedKey: this.activeFocusKey,
      commitSeq: this.commitSeq,
      windows,
    };
  }

  async getWindowPreviewPng(windowKey: string): Promise<Buffer | null> {
    const workerMode = this.isWorkerActive();
    if (!this.synced || (!workerMode && !this.headless)) return null;
    this.touchActivity();
    if (!workerMode) this.headless!.tick();
    const win = workerMode
      ? this.cachedWindows.find((w) => w.key === windowKey)
      : this.headless!.window(windowKey);
    if (!win || win.minimized || win.hidden) return null;
    const now = Date.now();
    const cached = this.windowPreviewCache.get(windowKey);
    if (cached && (cached.seq === this.commitSeq || now - cached.at < 80)) return cached.png;
    try {
      const { png } = await this.screenshotPng(windowKey, { scale: 1 });
      this.windowPreviewCache.set(windowKey, { seq: this.commitSeq, at: now, png });
      if (this.windowPreviewCache.size > 24) {
        const oldest = this.windowPreviewCache.keys().next().value;
        if (oldest) this.windowPreviewCache.delete(oldest);
      }
      return png;
    } catch {
      return null;
    }
  }

  getActiveFocusKey(): string | null {
    return this.activeFocusKey;
  }

  windows(): HeadlessWindow[] {
    if (this.isWorkerActive()) {
      return this.synced ? [...this.cachedWindows] : [];
    }
    return this.headless && this.synced ? this.headless.windows() : [];
  }

  findWindow(query: { windowId?: string; app?: string } = {}): HeadlessWindow | undefined {
    if (!this.isConnected()) return undefined;
    const list = this.windows();
    if (query.windowId) {
      const exact = list.find((w) => w.key === query.windowId);
      if (exact) return exact;
    }
    if (query.app) {
      const needles = expandWindowAppNeedles(query.app);
      const byApp =
        list.find((w) => {
          const id = w.appId.toLowerCase();
          return needles.some((n) => id.includes(n));
        }) ??
        list.find((w) => {
          const title = w.title.toLowerCase();
          return needles.some((n) => title.includes(n));
        });
      if (byApp) return byApp;
    }
    const focused = this.isWorkerActive() ? this.cachedFocused : this.headless?.focused();
    return focused ?? list.find((w) => !w.minimized && !w.hidden) ?? list[0];
  }

  private waitForCommitOrTimeout(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (ms <= 0) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.commitWaiters.delete(finish);
        this.syncTickTimer();
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.commitWaiters.add(finish);
      this.syncTickTimer();
    });
  }

  async waitForWindow(appOrTitle: string, timeoutMs = 4000): Promise<HeadlessWindow | undefined> {
    await this.ensureConnected();
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const needles = expandWindowAppNeedles(appOrTitle);
    const findMatch = () => {
      if (this.headless && typeof this.headless.tick === 'function') this.headless.tick();
      return this.windows().find((w) => {
        const id = w.appId.toLowerCase();
        const title = w.title.toLowerCase();
        return needles.some((n) => id.includes(n) || title.includes(n));
      });
    };

    const immediate = findMatch();
    if (immediate) return immediate;

    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const changed = await this.waitForWindowChange(remaining);
      const found = findMatch();
      if (found) return found;
      if (!changed) break;
    }
    return undefined;
  }

  async waitForSettle(quietMs = 200, timeoutMs = 5000): Promise<boolean> {
    await this.ensureConnected();
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, timeoutMs);
    const startedSeq = this.commitSeq;
    const minQuiet = Math.max(0, quietMs);
    while (true) {
      if (this.headless && typeof this.headless.tick === 'function') this.headless.tick();
      const now = Date.now();
      const elapsedSinceCommit = now - this.lastCommitAt;
      if (this.commitSeq > startedSeq && elapsedSinceCommit >= minQuiet) {
        return true;
      }
      const elapsedSinceStart = now - startedAt;
      if (elapsedSinceCommit >= minQuiet && elapsedSinceStart >= minQuiet) {
        return true;
      }
      const remaining = deadline - now;
      if (remaining <= 0) {
        return false;
      }
      const waitUntilQuiet =
        this.commitSeq > startedSeq
          ? minQuiet - elapsedSinceCommit
          : Math.max(minQuiet - elapsedSinceCommit, minQuiet - elapsedSinceStart);
      await this.waitForCommitOrTimeout(Math.min(remaining, Math.max(1, waitUntilQuiet)));
    }
  }

  /**
   * Event-driven frame settle: wakes up early once a Wayland commit arrives and
   * stays quiet for `quietMs`, instead of unconditionally sleeping `maxMs`.
   */
  async waitForFrameSettle(maxMs = 240, quietMs = 35): Promise<boolean> {
    if (!this.isConnected()) {
      await new Promise((r) => setTimeout(r, Math.min(maxMs, 60)));
      return false;
    }
    const startSeq = this.commitSeq;
    const deadline = Date.now() + Math.max(0, maxMs);

    while (Date.now() < deadline) {
      const rem = deadline - Date.now();
      if (this.commitSeq > startSeq) {
        const sinceLast = Date.now() - this.lastCommitAt;
        if (sinceLast >= quietMs) return true;
        await this.waitForCommitOrTimeout(Math.min(rem, quietMs - sinceLast));
      } else {
        await this.waitForCommitOrTimeout(rem);
      }
    }
    return this.commitSeq > startSeq;
  }

  /**
   * Event-driven window change probe: wakes immediately when Wayland reports
   * a window map/unmap/focus change instead of polling on a fixed timer.
   * When `sinceCommitSeq` is provided, advancing `commitSeq` shortens the
   * remaining wait to `commitGraceMs` so in-window repaints do not stall for
   * the full `maxMs` timeout.
   */
  async waitForWindowChange(
    maxMs = 150,
    opts?: { sinceCommitSeq?: number; commitGraceMs?: number },
  ): Promise<boolean> {
    if (!this.isConnected() || maxMs <= 0) return false;
    const hasBaseline =
      typeof opts?.sinceCommitSeq === 'number' && Number.isFinite(opts.sinceCommitSeq);
    const sinceCommitSeq = hasBaseline ? opts.sinceCommitSeq! : undefined;
    const commitGraceMs =
      typeof opts?.commitGraceMs === 'number' && Number.isFinite(opts.commitGraceMs)
        ? Math.max(0, opts.commitGraceMs)
        : 35;

    const alreadyCommitted = sinceCommitSeq !== undefined && this.commitSeq > sinceCommitSeq;
    const initialDelay = alreadyCommitted ? Math.min(maxMs, commitGraceMs) : maxMs;
    if (initialDelay <= 0) return false;

    return await new Promise<boolean>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const deadline = Date.now() + maxMs;

      const finish = (changed: boolean) => {
        if (done) return;
        done = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.windowChangeWaiters.delete(onChange);
        if (onCommit) {
          this.commitWaiters.delete(onCommit);
        }
        this.syncTickTimer();
        resolve(changed);
      };

      const onChange = () => {
        finish(true);
      };

      const onTimeout = () => {
        finish(false);
      };

      const onCommit =
        sinceCommitSeq !== undefined && !alreadyCommitted
          ? () => {
              if (done) return;
              if (this.commitSeq <= sinceCommitSeq) {
                this.commitWaiters.add(onCommit!);
                this.syncTickTimer();
                return;
              }
              const remaining = Math.max(0, deadline - Date.now());
              const nextDelay = Math.min(remaining, commitGraceMs);
              if (timer) {
                clearTimeout(timer);
                timer = null;
              }
              if (nextDelay <= 0) {
                finish(false);
                return;
              }
              timer = setTimeout(onTimeout, nextDelay);
            }
          : null;

      timer = setTimeout(onTimeout, initialDelay);
      this.windowChangeWaiters.add(onChange);
      if (onCommit) {
        this.commitWaiters.add(onCommit);
      }
      this.syncTickTimer();
    });
  }

  async windowAction(
    query: { windowId?: string; app?: string },
    action: 'focus' | 'move' | 'resize' | 'maximize' | 'minimize' | 'restore' | 'close' | 'bounds',
    params: {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      maximized?: boolean;
      layout?: 'maximize' | 'left' | 'right' | 'center';
      expectedEpoch?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<HeadlessWindow> {
    const explicitFence = params.expectedEpoch !== undefined || params.signal ? params : undefined;
    const fence = explicitFence
      ? resolveAgentEpochFence(this.epochFence, explicitFence, `shadow.windowAction:${action}`)
      : undefined;
    const composed = fence ? composeEpochSignal(this.epochFence, fence) : null;
    try {
      const connectedHl = await (fence
        ? raceWithEpochFence(this.ensureConnected(), this.epochFence, fence, `shadow.windowAction:${action}`)
        : this.ensureConnected());
      if (fence) assertEpochFence(this.epochFence, fence, `shadow.windowAction:${action}`);
      if (this.isWorkerActive()) {
        const { expectedEpoch: _e, signal: _s, ...workerParams } = params;
        return await this.callWorkerRpc<HeadlessWindow>(
          (id) => ({ type: 'rpc', id, op: 'windowAction', query, action, params: workerParams }),
          15_000,
          composed?.signal,
        );
      }
      const hl = connectedHl ?? this.headless;
      if (!hl) {
        throw new Error('ShadowCompositor not connected');
      }
    const win = this.findWindow(query);
    if (!win) {
      throw new Error(`Window not found (${query.windowId ?? query.app ?? 'active'})`);
    }
    const ref: WindowRef = win.key;
    const applyRect = async (
      rect: { x?: number; y?: number; width?: number; height?: number },
      layout?: 'left' | 'right' | 'center' | 'maximize',
    ) => {
      this.manualGeometry.add(ref);
      const nextX = Math.round(rect.x ?? win.x);
      const nextY = Math.round(rect.y ?? win.y);
      const nextW = Math.round(rect.width ?? win.width);
      const nextH = Math.round(rect.height ?? win.height);
      this.recordManualLayout(win, { x: nextX, y: nextY, width: nextW, height: nextH }, layout);
      if (win.minimized) hl.restore(ref);
      if (win.maximized) hl.setMaximized(ref, false);
      hl.raise(ref);
      this.activeFocusKey = ref;
      this.activeFocusAppId = win.appId || this.activeFocusAppId;
      if (rect.x !== undefined || rect.y !== undefined) {
        hl.move(ref, nextX, nextY);
      }
      if (rect.width !== undefined || rect.height !== undefined) {
        hl.resize(ref, nextW, nextH);
        hl.tick();
        await this.waitForFrameSettle(160, 30);
      }
    };

    if (action === 'focus') {
      if (win.minimized) hl.restore(ref);
      hl.raise(ref);
      this.arrangeStrip(ref);
    } else if (action === 'move') {
      this.manualGeometry.add(ref);
      const nextX = Math.round(params.x ?? win.x);
      const nextY = Math.round(params.y ?? win.y);
      this.recordManualLayout(win, { x: nextX, y: nextY, width: win.width, height: win.height });
      hl.raise(ref);
      this.activeFocusKey = ref;
      this.activeFocusAppId = win.appId || this.activeFocusAppId;
      hl.move(ref, nextX, nextY);
    } else if (action === 'resize') {
      await applyRect({
        x: params.x,
        y: params.y,
        width: params.width ?? win.width,
        height: params.height ?? win.height,
      });
    } else if (action === 'bounds') {
      const vp = this.viewport;
      const top = 36;
      const bottom = 76;
      const usableH = Math.max(240, vp.height - top - bottom);
      if (params.layout === 'maximize') {
        this.manualGeometry.add(ref);
        this.recordManualLayout(win, { x: 0, y: 0, width: vp.width, height: vp.height }, 'maximize');
        if (win.minimized) hl.restore(ref);
        hl.raise(ref);
        this.activeFocusKey = ref;
        this.activeFocusAppId = win.appId || this.activeFocusAppId;
        hl.setMaximized(ref, true);
        hl.tick();
        await this.waitForFrameSettle(150, 30);
      } else if (params.layout === 'left') {
        const halfW = Math.floor((vp.width - 24) / 2);
        await applyRect({ x: 8, y: top, width: halfW, height: usableH }, 'left');
      } else if (params.layout === 'right') {
        const halfW = Math.floor((vp.width - 24) / 2);
        await applyRect({ x: vp.width - halfW - 8, y: top, width: halfW, height: usableH }, 'right');
      } else if (params.layout === 'center') {
        const cw = Math.round(vp.width * 0.86);
        const ch = Math.round(usableH * 0.96);
        await applyRect(
          {
            x: Math.round((vp.width - cw) / 2),
            y: top + Math.round((usableH - ch) / 2),
            width: cw,
            height: ch,
          },
          'center',
        );
      } else {
        await applyRect({
          x: params.x,
          y: params.y,
          width: params.width,
          height: params.height,
        });
      }
    } else if (action === 'maximize') {
      const nextMax = params.maximized ?? !win.maximized;
      if (nextMax) {
        this.manualGeometry.add(ref);
        this.recordManualLayout(
          win,
          { x: 0, y: 0, width: this.viewport.width, height: this.viewport.height },
          'maximize',
        );
      } else {
        this.manualLayouts.delete(ref);
      }
      hl.setMaximized(ref, nextMax);
      hl.tick();
      await this.waitForFrameSettle(150, 30);
    } else if (action === 'minimize') {
      hl.minimize(ref);
    } else if (action === 'restore') {
      this.manualGeometry.delete(ref);
      this.manualLayouts.delete(ref);
      hl.restore(ref);
      if (win.maximized) hl.setMaximized(ref, false);
      hl.raise(ref);
      this.arrangeStrip(ref);
    } else if (action === 'close') {
      this.manualGeometry.delete(ref);
      this.manualLayouts.delete(ref);
      hl.close(ref);
    }
    hl.tick();
    return hl.window(ref) ?? win;
    } finally {
      composed?.dispose();
    }
  }

  private estimateStrokeDurationMs(
    stroke: Array<{ x: number; y: number }>,
    stepDelayMs: number,
    stepsPerSegment?: number,
  ): number {
    let segSteps = 0;
    for (let i = 1; i < stroke.length; i += 1) {
      const d = Math.hypot(stroke[i].x - stroke[i - 1].x, stroke[i].y - stroke[i - 1].y);
      segSteps +=
        stepsPerSegment !== undefined
          ? Math.max(1, Math.min(Math.round(stepsPerSegment), 24))
          : Math.max(1, Math.min(10, Math.ceil(d / 16)));
    }
    return Math.max(240, Math.min(2400, segSteps * Math.max(6, stepDelayMs) + 120));
  }

  async pointerAction(params: {
    action: 'move' | 'click' | 'dblclick' | 'down' | 'up' | 'wheel' | 'drag' | 'key';
    x?: number;
    y?: number;
    endX?: number;
    endY?: number;
    button?: Button;
    deltaX?: number;
    deltaY?: number;
    key?: string;
    expectedEpoch?: number;
    signal?: AbortSignal;
  }): Promise<void> {
    const op = `shadow.pointerAction:${params.action}`;
    return this.runFencedInput(params, op, async (fence, signal) => {
      const connectedHl = await raceWithEpochFence(this.ensureConnected(), this.epochFence, fence, op);
      assertEpochFence(this.epochFence, fence, op);
      if (this.isWorkerActive()) {
        const { expectedEpoch: _e, signal: _s, ...workerParams } = params;
        await this.callWorkerRpc<null>((id) => ({ type: 'rpc', id, op: 'pointerAction', params: workerParams }), 15_000, signal);
        return;
      }
      const hl = connectedHl ?? this.headless;
      if (!hl) throw new Error('ShadowCompositor not connected');
      const x = Math.round(params.x ?? 0);
      const y = Math.round(params.y ?? 0);
      const btn: Button = params.button ?? 'left';

      if (params.action === 'move') {
        hl.pointerMove(x, y);
      } else if (params.action === 'click') {
        hl.click(x, y, btn);
      } else if (params.action === 'dblclick') {
        hl.click(x, y, btn);
        await sleepWithEpochFence(40, this.epochFence, fence, op);
        assertEpochFence(this.epochFence, fence, op);
        hl.click(x, y, btn);
      } else if (params.action === 'down') {
        hl.pointerMove(x, y);
        hl.pointerDown(btn);
      } else if (params.action === 'up') {
        hl.pointerMove(x, y);
        hl.pointerUp(btn);
      } else if (params.action === 'wheel') {
        hl.pointerMove(x, y);
        hl.tick();
        hl.scroll(pixelsToWheelDetents(params.deltaY ?? 240), pixelsToWheelDetents(params.deltaX ?? 0));
      } else if (params.action === 'drag') {
        const ex = Math.round(params.endX ?? x);
        const ey = Math.round(params.endY ?? y);
        const steps = Math.max(4, Math.min(12, Math.ceil(Math.hypot(ex - x, ey - y) / 24)));
        hl.pointerMove(x, y);
        hl.tick();
        hl.pointerDown(btn);
        hl.tick();
        await sleepWithEpochFence(25, this.epochFence, fence, op);
        for (let s = 1; s <= steps; s += 1) {
          assertEpochFence(this.epochFence, fence, op);
          const t = s / steps;
          hl.pointerMove(Math.round(x + (ex - x) * t), Math.round(y + (ey - y) * t));
          hl.tick();
          await sleepWithEpochFence(12, this.epochFence, fence, op);
        }
        await sleepWithEpochFence(25, this.epochFence, fence, op);
        assertEpochFence(this.epochFence, fence, op);
        hl.pointerUp(btn);
      } else if (params.action === 'key') {
        if (!params.key) throw new Error('key is required');
        const chords = normalizeKeyChordSequence(params.key);
        if (chords.length === 0) throw new Error(`key is empty: ${params.key}`);
        for (let i = 0; i < chords.length; i += 1) {
          assertEpochFence(this.epochFence, fence, op);
          hl.press(...chords[i]);
          if (i < chords.length - 1) {
            hl.tick();
            await sleepWithEpochFence(60, this.epochFence, fence, op);
          }
        }
      }
      hl.tick();
    });
  }

  /**
   * Dispatch one or more smooth interpolated pointer strokes (press -> interpolated moves -> release).
   * Universal OS primitive for freehand canvas drawing, signatures, drag-selection, whiteboard sketching, etc.
   */
  async pointerStroke(
    strokes: Array<Array<{ x: number; y: number }>>,
    options: {
      button?: Button;
      stepDelayMs?: number;
      stepsPerSegment?: number;
      onStrokeStart?: (stroke: Array<{ x: number; y: number }>, strokeIndex: number, estDurationMs: number) => void;
      expectedEpoch?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ strokeCount: number; pointCount: number; eventCount: number }> {
    const op = 'shadow.pointerStroke';
    return this.runFencedInput(options, op, async (fence, signal) => {
      const connectedHl = await raceWithEpochFence(this.ensureConnected(), this.epochFence, fence, op);
      assertEpochFence(this.epochFence, fence, op);
      const btn: Button = options.button ?? 'left';
      const stepDelayMs = Math.max(0, Math.min(Math.round(options.stepDelayMs ?? 6), 60));
      if (this.isWorkerActive()) {
        let strokeCount = 0;
        let pointCount = 0;
        let eventCount = 0;
        for (const stroke of strokes) {
          if (!Array.isArray(stroke) || stroke.length === 0) continue;
          assertEpochFence(this.epochFence, fence, op);
          const strokeIdx = strokeCount;
          strokeCount += 1;
          options.onStrokeStart?.(stroke, strokeIdx, this.estimateStrokeDurationMs(stroke, stepDelayMs, options.stepsPerSegment));
          const res = await this.callWorkerRpc<{ strokeCount: number; pointCount: number; eventCount: number }>(
            (id) => ({ type: 'rpc', id, op: 'pointerStrokeSingle', stroke, button: btn, stepDelayMs, stepsPerSegment: options.stepsPerSegment }),
            30_000,
            signal,
          );
          pointCount += res.pointCount;
          eventCount += res.eventCount;
          if (stepDelayMs > 0 && strokeCount < strokes.length) {
            await sleepWithEpochFence(Math.max(12, stepDelayMs * 2), this.epochFence, fence, op);
          }
        }
        return { strokeCount, pointCount, eventCount };
      }
      const hl = connectedHl ?? this.headless;
      if (!hl) throw new Error('ShadowCompositor not connected');
      let strokeCount = 0;
      let pointCount = 0;
      let eventCount = 0;

      for (const stroke of strokes) {
        if (!Array.isArray(stroke) || stroke.length === 0) continue;
        assertEpochFence(this.epochFence, fence, op);
        const strokeIdx = strokeCount;
        strokeCount += 1;
        pointCount += stroke.length;
        options.onStrokeStart?.(stroke, strokeIdx, this.estimateStrokeDurationMs(stroke, stepDelayMs, options.stepsPerSegment));

        const p0 = stroke[0];
        let prevX = Math.round(p0.x);
        let prevY = Math.round(p0.y);
        hl.pointerMove(prevX, prevY);
        hl.pointerDown(btn);
        hl.tick();
        eventCount += 2;
        if (stepDelayMs > 0) await sleepWithEpochFence(stepDelayMs, this.epochFence, fence, op);

        if (stroke.length === 1) {
          assertEpochFence(this.epochFence, fence, op);
          hl.pointerMove(prevX + 1, prevY);
          hl.tick();
          eventCount += 1;
        } else {
          for (let i = 1; i < stroke.length; i += 1) {
            const targetX = Math.round(stroke[i].x);
            const targetY = Math.round(stroke[i].y);
            const steps =
              options.stepsPerSegment !== undefined
                ? Math.max(1, Math.min(Math.round(options.stepsPerSegment), 24))
                : Math.max(1, Math.min(10, Math.ceil(Math.hypot(targetX - prevX, targetY - prevY) / 16)));
            for (let s = 1; s <= steps; s += 1) {
              assertEpochFence(this.epochFence, fence, op);
              const t = s / steps;
              hl.pointerMove(Math.round(prevX + (targetX - prevX) * t), Math.round(prevY + (targetY - prevY) * t));
              hl.tick();
              eventCount += 1;
              if (stepDelayMs > 0) await sleepWithEpochFence(stepDelayMs, this.epochFence, fence, op);
            }
            prevX = targetX;
            prevY = targetY;
          }
        }

        assertEpochFence(this.epochFence, fence, op);
        hl.pointerUp(btn);
        hl.tick();
        eventCount += 1;
        if (stepDelayMs > 0 && strokeCount < strokes.length) {
          await sleepWithEpochFence(Math.max(12, stepDelayMs * 2), this.epochFence, fence, op);
        }
      }
      return { strokeCount, pointCount, eventCount };
    });
  }

  async typeText(
    text: string,
    options: {
      pressEnter?: boolean;
      clipboardCopy?: (txt: string) => Promise<void>;
      terminalPaste?: boolean;
      windowKey?: string;
      expectedEpoch?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ method: 'wland_type' | 'clipboard_paste' }> {
    const op = 'shadow.typeText';
    return this.runFencedInput(options, op, async (fence, signal): Promise<{ method: 'wland_type' | 'clipboard_paste' }> => {
      const connectedHl = await raceWithEpochFence(this.ensureConnected(), this.epochFence, fence, op);
      assertEpochFence(this.epochFence, fence, op);
      const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const hasNonAsciiOrEmoji = (s: string) => /[^\x20-\x7E]/.test(s);
      const hasNonBmp = (s: string) => /[\uD800-\uDFFF]/.test(s);
      let method: 'wland_type' | 'clipboard_paste' = 'wland_type';

      if (this.isWorkerActive()) {
        const pasteTextWorker = async (value: string) => {
          if (!options.clipboardCopy) throw new Error('Focused app rejected unicode key typing and clipboard copy unavailable');
          assertEpochFence(this.epochFence, fence, op);
          await raceWithEpochFence(options.clipboardCopy(Buffer.from(value, 'utf8').toString('utf8')), this.epochFence, fence, op);
          await sleepWithEpochFence(60, this.epochFence, fence, op);
          assertEpochFence(this.epochFence, fence, op);
          await this.callWorkerRpc<null>((id) => ({ type: 'rpc', id, op: 'pasteFromClipboard', terminalPaste: options.terminalPaste, windowKey: options.windowKey }), 15_000, signal);
          method = 'clipboard_paste';
          await sleepWithEpochFence(35, this.epochFence, fence, op);
        };

        if (normalized.length > 0) {
          if (options.clipboardCopy && (normalized.includes('\n') || hasNonBmp(normalized) || hasNonAsciiOrEmoji(normalized))) {
            await pasteTextWorker(normalized);
          } else if (!normalized.includes('\n')) {
            const { typed } = await this.callWorkerRpc<{ typed: boolean }>((id) => ({ type: 'rpc', id, op: 'typeLine', text: normalized, windowKey: options.windowKey }), 15_000, signal);
            if (!typed) await pasteTextWorker(normalized);
          } else {
            const lines = normalized.split('\n');
            for (let i = 0; i < lines.length; i += 1) {
              assertEpochFence(this.epochFence, fence, op);
              const line = lines[i];
              if (line.length > 0) {
                const { typed } = await this.callWorkerRpc<{ typed: boolean }>((id) => ({ type: 'rpc', id, op: 'typeLine', text: line, windowKey: options.windowKey }), 15_000, signal);
                if (!typed) await pasteTextWorker(line);
              }
              if (i < lines.length - 1) {
                await sleepWithEpochFence(30, this.epochFence, fence, op);
                assertEpochFence(this.epochFence, fence, op);
                await this.callWorkerRpc<null>((id) => ({ type: 'rpc', id, op: 'pressEnter', windowKey: options.windowKey }), 15_000, signal);
                await sleepWithEpochFence(30, this.epochFence, fence, op);
              }
            }
          }
        }
        if (options.pressEnter) {
          await sleepWithEpochFence(40, this.epochFence, fence, op);
          assertEpochFence(this.epochFence, fence, op);
          await this.callWorkerRpc<null>((id) => ({ type: 'rpc', id, op: 'pressEnter', windowKey: options.windowKey }), 15_000, signal);
        }
        return { method };
      }

      const hl = connectedHl ?? this.headless;
      if (!hl) throw new Error('ShadowCompositor not connected');

      const ensureTargetFocused = () => {
        if (!options.windowKey) return;
        const cur = hl.focused();
        if (!cur || cur.key !== options.windowKey) {
          const target = hl.window(options.windowKey);
          if (target && !target.hidden) {
            if (target.minimized) hl.restore(options.windowKey);
            hl.raise(options.windowKey);
            hl.tick();
          }
        }
      };

      const pasteText = async (value: string) => {
        if (!options.clipboardCopy) throw new Error('Focused app rejected unicode key typing and clipboard copy unavailable');
        assertEpochFence(this.epochFence, fence, op);
        await raceWithEpochFence(options.clipboardCopy(Buffer.from(value, 'utf8').toString('utf8')), this.epochFence, fence, op);
        await sleepWithEpochFence(60, this.epochFence, fence, op);
        assertEpochFence(this.epochFence, fence, op);
        ensureTargetFocused();
        if (options.terminalPaste) hl.press('ControlLeft', 'ShiftLeft', 'KeyV');
        else hl.press('ControlLeft', 'KeyV');
        hl.tick();
        method = 'clipboard_paste';
        await sleepWithEpochFence(35, this.epochFence, fence, op);
      };

      ensureTargetFocused();
      if (normalized.length > 0) {
        if (options.clipboardCopy && (normalized.includes('\n') || hasNonBmp(normalized) || hasNonAsciiOrEmoji(normalized))) {
          await pasteText(normalized);
        } else if (!normalized.includes('\n')) {
          try {
            hl.type(normalized);
            hl.tick();
          } catch {
            await pasteText(normalized);
          }
        } else {
          const lines = normalized.split('\n');
          for (let i = 0; i < lines.length; i += 1) {
            assertEpochFence(this.epochFence, fence, op);
            const line = lines[i];
            if (line.length > 0) {
              ensureTargetFocused();
              try {
                hl.type(line);
                hl.tick();
              } catch {
                await pasteText(line);
              }
            }
            if (i < lines.length - 1) {
              await sleepWithEpochFence(30, this.epochFence, fence, op);
              assertEpochFence(this.epochFence, fence, op);
              ensureTargetFocused();
              hl.press('Enter');
              hl.tick();
              await sleepWithEpochFence(30, this.epochFence, fence, op);
            }
          }
        }
      }
      if (options.pressEnter) {
        await sleepWithEpochFence(40, this.epochFence, fence, op);
        assertEpochFence(this.epochFence, fence, op);
        ensureTargetFocused();
        hl.press('Enter');
        hl.tick();
      }
      return { method };
    });
  }

  private formatWindowRefCacheKey(windowRef?: WindowRef): string {
    if (!windowRef) return 'desktop';
    if (typeof windowRef === 'string') return windowRef;
    return `c${windowRef.conn}s${windowRef.surface}`;
  }

  async screenshotPng(
    windowRef?: WindowRef,
    opts?: { scale?: number },
  ): Promise<{ png: Buffer; width: number; height: number }> {
    const res = await this.screenshotEncoded(windowRef, {
      scale: opts?.scale ?? 1,
      format: 'png',
    });
    return {
      png: res.data,
      width: res.width,
      height: res.height,
    };
  }

  /**
   * Capture an encoded screenshot (JPEG by default for 75-90% smaller LLM visual payloads,
   * or lossless PNG when requested) with optional exact-pixel sub-region cropping.
   */
  async screenshotEncoded(
    windowRef?: WindowRef,
    opts?: {
      scale?: number;
      format?: 'jpeg' | 'png';
      quality?: number;
      region?: CropRegion;
      redactRects?: readonly RedactRect[];
      redactPad?: number;
    },
  ): Promise<{
    data: Buffer;
    mimeType: 'image/jpeg' | 'image/png';
    width: number;
    height: number;
    fullWidth: number;
    fullHeight: number;
    croppedRegion?: CropRegion;
    redactedCount: number;
  }> {
    const connectedHl = await this.ensureConnected();
    const scale = opts?.scale ?? 1;
    const format = opts?.format === 'png' ? 'png' : 'jpeg';
    const quality =
      typeof opts?.quality === 'number' && Number.isFinite(opts.quality)
        ? Math.max(40, Math.min(95, Math.round(opts.quality)))
        : 82;
    const regionKey = opts?.region
      ? `${Math.round(opts.region.x)},${Math.round(opts.region.y)},${Math.round(opts.region.width)},${Math.round(opts.region.height)}`
      : '';
    const validRedactRects = (opts?.redactRects ?? []).filter(
      (r) =>
        Number.isFinite(r.x) &&
        Number.isFinite(r.y) &&
        Number.isFinite(r.width) &&
        Number.isFinite(r.height) &&
        r.width > 0 &&
        r.height > 0,
    );
    const redactPad =
      typeof opts?.redactPad === 'number' && Number.isFinite(opts.redactPad)
        ? Math.max(0, Math.round(opts.redactPad))
        : 2;
    const maskKey =
      validRedactRects.length > 0
        ? `p${redactPad}:${validRedactRects
            .map((r) => [r.x, r.y, r.width, r.height] as const)
            .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3])
            .map((r) => `${r[0]},${r[1]},${r[2]},${r[3]}`)
            .join(';')}`
        : '';
    const refKey = this.formatWindowRefCacheKey(windowRef);
    const cacheKey = `${refKey}:${scale}:${format}:${format === 'png' ? '' : quality}:${regionKey}:${maskKey}`;
    const cached = this.encodedShotCache.get(cacheKey);
    if (cached && cached.seq === this.commitSeq && this.commitSeq > 0) {
      return {
        data: cached.data,
        mimeType: cached.mimeType,
        width: cached.width,
        height: cached.height,
        fullWidth: cached.fullWidth,
        fullHeight: cached.fullHeight,
        ...(cached.croppedRegion ? { croppedRegion: cached.croppedRegion } : {}),
        redactedCount: cached.redactedCount,
      };
    }

    if (this.isWorkerActive()) {
      const shot = await this.callWorkerRpc<ShadowWorkerScreenshotEncodedResult>((id) => ({
        type: 'rpc',
        id,
        op: 'screenshotEncoded',
        windowRef,
        scale,
        format,
        quality,
        region: opts?.region,
        redactRects: validRedactRects.length > 0 ? validRedactRects : undefined,
        redactPad,
      }));
      const res = {
        data: Buffer.from(shot.buffer),
        mimeType: shot.mimeType,
        width: shot.width,
        height: shot.height,
        fullWidth: shot.fullWidth,
        fullHeight: shot.fullHeight,
        ...(shot.croppedRegion ? { croppedRegion: shot.croppedRegion } : {}),
        redactedCount: shot.redactedCount,
      };
      if (shot.seqAtCapture > 0 && shot.seqAtCapture === this.commitSeq) {
        if (this.encodedShotCache.size >= 4) {
          const oldestKey = this.encodedShotCache.keys().next().value;
          if (oldestKey !== undefined) this.encodedShotCache.delete(oldestKey);
        }
        this.encodedShotCache.set(cacheKey, { seq: shot.seqAtCapture, ...res });
      }
      return res;
    }

    const hl = connectedHl ?? this.headless;
    if (!hl) {
      throw new Error('ShadowCompositor not connected');
    }
    hl.tick();

    const seqAtCapture = this.commitSeq;
    const raw = hl.screenshot(windowRef ? { window: windowRef, scale } : { scale });
    const fullWidth = raw.width;
    const fullHeight = raw.height;
    let targetImg = raw;
    let croppedRegion: CropRegion | undefined;
    if (opts?.region) {
      const cropped = cropRgbaImage(raw, opts.region);
      targetImg = cropped.image;
      croppedRegion = cropped.applied;
    }
    let redactedCount = 0;
    if (validRedactRects.length > 0) {
      if (targetImg === raw) {
        targetImg = {
          width: raw.width,
          height: raw.height,
          data: new Uint8Array(raw.data),
        };
      }
      const translatedRects = validRedactRects.map((r) => ({
        x: r.x * scale - (croppedRegion?.x ?? 0),
        y: r.y * scale - (croppedRegion?.y ?? 0),
        width: r.width * scale,
        height: r.height * scale,
      }));
      redactedCount = maskRgbaRegions(targetImg, translatedRects, {
        pad: scale !== 1 ? Math.round(redactPad * scale) : redactPad,
      });
    }
    const storeCache = (res: {
      data: Buffer;
      mimeType: 'image/jpeg' | 'image/png';
      width: number;
      height: number;
      fullWidth: number;
      fullHeight: number;
      croppedRegion?: CropRegion;
      redactedCount: number;
    }) => {
      if (seqAtCapture > 0 && seqAtCapture === this.commitSeq) {
        if (this.encodedShotCache.size >= 4) {
          const oldestKey = this.encodedShotCache.keys().next().value;
          if (oldestKey !== undefined) this.encodedShotCache.delete(oldestKey);
        }
        this.encodedShotCache.set(cacheKey, { seq: seqAtCapture, ...res });
      }
      return res;
    };

    if (format === 'png') {
      const bytes = await this.encodePngFn(targetImg);
      return storeCache({
        data: Buffer.from(bytes),
        mimeType: 'image/png',
        width: targetImg.width,
        height: targetImg.height,
        fullWidth,
        fullHeight,
        ...(croppedRegion ? { croppedRegion } : {}),
        redactedCount,
      });
    }
    const jpeg = this.inWorkerEncode
      ? encodeJPEG(targetImg, quality)
      : await encodeJPEGAsync(targetImg, quality, {
          transferBuffer: targetImg !== raw,
        });
    return storeCache({
      data: jpeg,
      mimeType: 'image/jpeg',
      width: targetImg.width,
      height: targetImg.height,
      fullWidth,
      fullHeight,
      ...(croppedRegion ? { croppedRegion } : {}),
      redactedCount,
    });
  }
}
