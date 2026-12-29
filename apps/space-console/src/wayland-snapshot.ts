export interface SnapshotPixels {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

export interface SnapshotSourceWindow {
  key: string;
  conn: number;
  surface: number;
  element: {
    querySelector(selectors: 'canvas'): HTMLCanvasElement | null;
  };
}

export interface SnapshotViewSource {
  windows(): readonly SnapshotSourceWindow[];
  readPixels(conn: number, surface: number): SnapshotPixels | null;
}

export interface SnapshotScheduler {
  schedule(callback: () => void): () => void;
}

export interface SnapshotUrlApi {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

export interface SnapshotCanvasFactory {
  createSurface(width: number, height: number): OffscreenCanvas | HTMLCanvasElement | null;
}

export interface WaylandSnapshotCapturerOptions {
  onSnapshotsChange(next: Map<string, string>): void;
  scheduler?: SnapshotScheduler;
  urlApi?: SnapshotUrlApi;
  canvasFactory?: SnapshotCanvasFactory;
  maxWidth?: number;
  mimeType?: string;
  quality?: number;
}

export interface WaylandSnapshotCapturer {
  capture(view: SnapshotViewSource | null | undefined): void;
  cancel(): void;
  dispose(): void;
}

type Snapshot2DContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const DEFAULT_MAX_WIDTH = 560;
const DEFAULT_MIME_TYPE = 'image/webp';
const DEFAULT_QUALITY = 0.86;

const PROBE_FRACTIONS: ReadonlyArray<readonly [number, number]> = [
  // Probe center first so normal opaque windows succeed on the first 1x1 sample,
  // even when rounded corners or CSD shadows make the outer corners transparent.
  [0.5, 0.5],
  [0.25, 0.25],
  [0.75, 0.25],
  [0.25, 0.75],
  [0.75, 0.75],
  [0, 0],
  [1, 0],
  [0, 1],
  [1, 1],
];

const defaultScheduler: SnapshotScheduler = {
  schedule(callback: () => void): () => void {
    if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
      const id = requestAnimationFrame(() => callback());
      return () => cancelAnimationFrame(id);
    }
    const timer = setTimeout(callback, 0);
    return () => clearTimeout(timer);
  },
};

const defaultUrlApi: SnapshotUrlApi = {
  createObjectURL(blob: Blob): string {
    return URL.createObjectURL(blob);
  },
  revokeObjectURL(url: string): void {
    URL.revokeObjectURL(url);
  },
};

function createDefaultSurface(width: number, height: number): OffscreenCanvas | HTMLCanvasElement | null {
  if (typeof OffscreenCanvas === 'function') {
    try {
      const offscreen = new OffscreenCanvas(width, height);
      if (typeof offscreen.convertToBlob === 'function') {
        return offscreen;
      }
    } catch {
      // Fall back to HTMLCanvasElement when OffscreenCanvas construction fails.
    }
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  return null;
}

const defaultCanvasFactory: SnapshotCanvasFactory = {
  createSurface: createDefaultSurface,
};

function isOffscreenSurface(
  surface: OffscreenCanvas | HTMLCanvasElement,
): surface is OffscreenCanvas {
  return typeof (surface as OffscreenCanvas).convertToBlob === 'function';
}

function get2DContext(surface: OffscreenCanvas | HTMLCanvasElement): Snapshot2DContext | null {
  return surface.getContext('2d') as Snapshot2DContext | null;
}

function revokeIfBlobUrl(urlApi: SnapshotUrlApi, url: string | undefined): void {
  if (!url || !url.startsWith('blob:')) return;
  try {
    urlApi.revokeObjectURL(url);
  } catch {
    // Ignore revocation errors on teardown.
  }
}

function probeGridHasOpaquePixel(ctx: Snapshot2DContext, width: number, height: number): boolean {
  const maxX = Math.max(0, width - 1);
  const maxY = Math.max(0, height - 1);
  const seen = new Set<string>();

  for (const [fx, fy] of PROBE_FRACTIONS) {
    const x = Math.min(maxX, Math.max(0, Math.floor(fx * maxX)));
    const y = Math.min(maxY, Math.max(0, Math.floor(fy * maxY)));
    const coordKey = `${x},${y}`;
    if (seen.has(coordKey)) continue;
    seen.add(coordKey);

    const data = ctx.getImageData(x, y, 1, 1).data;
    if ((data[3] ?? 0) > 0) {
      return true;
    }
  }
  return false;
}

function createFlippedImageData(
  fctx: Snapshot2DContext,
  pixels: SnapshotPixels,
): ImageData {
  const flipped = new Uint8ClampedArray(pixels.width * pixels.height * 4);
  const rowBytes = pixels.width * 4;
  for (let y = 0; y < pixels.height; y++) {
    const srcOff = (pixels.height - 1 - y) * rowBytes;
    flipped.set(pixels.data.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
  }
  for (let i = 3; i < flipped.length; i += 4) {
    if (flipped[i] === 0) flipped[i] = 255;
  }
  if (typeof ImageData === 'function') {
    return new ImageData(flipped, pixels.width, pixels.height);
  }
  if (typeof fctx.createImageData === 'function') {
    const imageData = fctx.createImageData(pixels.width, pixels.height);
    imageData.data.set(flipped);
    return imageData;
  }
  return {
    data: flipped,
    width: pixels.width,
    height: pixels.height,
    colorSpace: 'srgb',
  } as ImageData;
}

async function encodeSurfaceToBlob(
  surface: OffscreenCanvas | HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  try {
    if (isOffscreenSurface(surface)) {
      const blob = await surface.convertToBlob({ type: mimeType, quality });
      return blob && blob.size > 0 ? blob : null;
    }
    if (typeof surface.toBlob !== 'function') {
      return null;
    }
    return await new Promise<Blob | null>((resolve) => {
      try {
        surface.toBlob(
          (blob) => {
            resolve(blob && blob.size > 0 ? blob : null);
          },
          mimeType,
          quality,
        );
      } catch {
        resolve(null);
      }
    });
  } catch {
    return null;
  }
}

async function captureWindowSnapshotBlob(
  view: SnapshotViewSource,
  vw: SnapshotSourceWindow,
  canvasFactory: SnapshotCanvasFactory,
  maxWidth: number,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  const srcCanvas = vw.element.querySelector('canvas');
  if (!srcCanvas || srcCanvas.width <= 0 || srcCanvas.height <= 0) {
    return null;
  }

  const targetW = Math.min(maxWidth, srcCanvas.width);
  const targetH = Math.max(1, Math.round((targetW * srcCanvas.height) / srcCanvas.width));
  const surface = canvasFactory.createSurface(targetW, targetH);
  if (!surface) return null;

  const ctx2d = get2DContext(surface);
  if (!ctx2d) return null;

  ctx2d.drawImage(srcCanvas, 0, 0, targetW, targetH);

  let hasOpaque = false;
  try {
    hasOpaque = probeGridHasOpaquePixel(ctx2d, targetW, targetH);
  } catch {
    // If getImageData throws (e.g. tainted canvas), proceed with the drawn frame.
    hasOpaque = true;
  }

  if (!hasOpaque) {
    const pixels = view.readPixels(vw.conn, vw.surface);
    if (!pixels || pixels.width <= 0 || pixels.height <= 0) {
      return null;
    }
    const full = canvasFactory.createSurface(pixels.width, pixels.height);
    if (!full) return null;
    const fctx = get2DContext(full);
    if (!fctx) return null;
    fctx.putImageData(createFlippedImageData(fctx, pixels), 0, 0);
    ctx2d.clearRect(0, 0, targetW, targetH);
    ctx2d.drawImage(full, 0, 0, targetW, targetH);
  }

  return encodeSurfaceToBlob(surface, mimeType, quality);
}

export function createWaylandSnapshotCapturer(
  options: WaylandSnapshotCapturerOptions,
): WaylandSnapshotCapturer {
  const scheduler = options.scheduler ?? defaultScheduler;
  const urlApi = options.urlApi ?? defaultUrlApi;
  const canvasFactory = options.canvasFactory ?? defaultCanvasFactory;
  const maxWidth = options.maxWidth ?? DEFAULT_MAX_WIDTH;
  const mimeType = options.mimeType ?? DEFAULT_MIME_TYPE;
  const quality = options.quality ?? DEFAULT_QUALITY;

  const snapshots = new Map<string, string>();
  let generation = 0;
  let disposed = false;
  let cancelPendingSlice: (() => void) | null = null;

  const clearScheduledSlice = () => {
    if (cancelPendingSlice) {
      cancelPendingSlice();
      cancelPendingSlice = null;
    }
  };

  const commit = () => {
    options.onSnapshotsChange(new Map(snapshots));
  };

  const pruneClosedWindows = (liveKeys: ReadonlySet<string>): boolean => {
    let removedAny = false;
    for (const [key, url] of Array.from(snapshots.entries())) {
      if (!liveKeys.has(key)) {
        snapshots.delete(key);
        revokeIfBlobUrl(urlApi, url);
        removedAny = true;
      }
    }
    return removedAny;
  };

  const isWindowLive = (view: SnapshotViewSource, key: string): boolean => {
    try {
      return view.windows().some((w) => w.key === key);
    } catch {
      return false;
    }
  };

  const scheduleNext = (fn: () => void) => {
    clearScheduledSlice();
    cancelPendingSlice = scheduler.schedule(() => {
      cancelPendingSlice = null;
      fn();
    });
  };

  const capture = (view: SnapshotViewSource | null | undefined) => {
    if (disposed || !view) return;
    generation += 1;
    const passGeneration = generation;
    clearScheduledSlice();

    let queue: SnapshotSourceWindow[] | null = null;
    let index = 0;

    const processNextWindow = () => {
      if (disposed || passGeneration !== generation) return;

      if (queue === null) {
        let currentWindows: readonly SnapshotSourceWindow[];
        try {
          currentWindows = view.windows();
        } catch {
          return;
        }
        queue = Array.from(currentWindows);
        const liveKeys = new Set(queue.map((w) => w.key));
        if (pruneClosedWindows(liveKeys)) {
          commit();
        }
        if (queue.length === 0) return;
      }

      if (index >= queue.length) return;
      const vw = queue[index++]!;

      const continueIfMore = () => {
        if (!disposed && passGeneration === generation && queue !== null && index < queue.length) {
          scheduleNext(processNextWindow);
        }
      };

      if (!isWindowLive(view, vw.key)) {
        const staleUrl = snapshots.get(vw.key);
        if (staleUrl !== undefined) {
          snapshots.delete(vw.key);
          revokeIfBlobUrl(urlApi, staleUrl);
          commit();
        }
        continueIfMore();
        return;
      }

      void (async () => {
        let blob: Blob | null = null;
        try {
          blob = await captureWindowSnapshotBlob(
            view,
            vw,
            canvasFactory,
            maxWidth,
            mimeType,
            quality,
          );
        } catch {
          blob = null;
        }

        if (blob) {
          let nextUrl: string | null = null;
          try {
            nextUrl = urlApi.createObjectURL(blob);
          } catch {
            nextUrl = null;
          }

          if (nextUrl) {
            const windowStillLive = !disposed && isWindowLive(view, vw.key);
            if (disposed || passGeneration !== generation || !windowStillLive) {
              revokeIfBlobUrl(urlApi, nextUrl);
              if (!disposed && !windowStillLive && snapshots.has(vw.key)) {
                const prevUrl = snapshots.get(vw.key);
                snapshots.delete(vw.key);
                revokeIfBlobUrl(urlApi, prevUrl);
                commit();
              }
            } else {
              const prevUrl = snapshots.get(vw.key);
              if (prevUrl !== nextUrl) {
                snapshots.set(vw.key, nextUrl);
                revokeIfBlobUrl(urlApi, prevUrl);
                commit();
              }
            }
          }
        }

        continueIfMore();
      })();
    };

    scheduleNext(processNextWindow);
  };

  const cancel = () => {
    generation += 1;
    clearScheduledSlice();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    clearScheduledSlice();
    for (const url of snapshots.values()) {
      revokeIfBlobUrl(urlApi, url);
    }
    snapshots.clear();
  };

  return {
    capture,
    cancel,
    dispose,
  };
}
