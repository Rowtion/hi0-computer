import type { Button, HeadlessWindow, WindowRef } from 'wland/headless';
import type { CropRegion } from './image-codec.js';
import type { RedactRect } from './redaction.js';
import type {
  AgentStageSnapshot,
  ManualWindowLayout,
  StripSlotRect,
} from './shadow-compositor.js';

export interface ShadowWorkerDigest {
  commitSeq: number;
  hash: string;
}

export interface ShadowWorkerStateSync {
  windows: HeadlessWindow[];
  focused: HeadlessWindow | null;
  activeFocusKey: string | null;
  activeFocusAppId: string | null;
  stageSnapshot: AgentStageSnapshot | null;
  stripSlots: StripSlotRect[];
  manualLayouts: ManualWindowLayout[];
  commitSeq: number;
  digest: ShadowWorkerDigest | null;
}

type ShadowWorkerWindowAction =
  | 'focus'
  | 'move'
  | 'resize'
  | 'maximize'
  | 'minimize'
  | 'restore'
  | 'close'
  | 'bounds';

interface ShadowWorkerWindowActionParams {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  maximized?: boolean;
  layout?: 'maximize' | 'left' | 'right' | 'center';
}

interface ShadowWorkerPointerActionParams {
  action: 'move' | 'click' | 'dblclick' | 'down' | 'up' | 'wheel' | 'drag' | 'key';
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  button?: Button;
  deltaX?: number;
  deltaY?: number;
  key?: string;
}

export type ShadowWorkerInboundMessage =
  | {
      type: 'connect';
      upstreamWsUrl: string;
      viewport: { width: number; height: number };
      frameIntervalMs: number;
      timeoutMs: number;
      tickActive: boolean;
    }
  | { type: 'disconnect' }
  | { type: 'setViewport'; width: number; height: number }
  | { type: 'setTickActive'; active: boolean }
  | { type: 'arrangeStrip'; preferredFocusKey?: string }
  | { type: 'refreshDigest' }
  | {
      type: 'rpc';
      id: number;
      op: 'getDesktopFrameDigest';
    }
  | {
      type: 'rpc';
      id: number;
      op: 'windowAction';
      query: { windowId?: string; app?: string };
      action: ShadowWorkerWindowAction;
      params: ShadowWorkerWindowActionParams;
    }
  | {
      type: 'rpc';
      id: number;
      op: 'pointerAction';
      params: ShadowWorkerPointerActionParams;
    }
  | {
      type: 'rpc';
      id: number;
      op: 'pointerStrokeSingle';
      stroke: Array<{ x: number; y: number }>;
      button?: Button;
      stepDelayMs?: number;
      stepsPerSegment?: number;
    }
  | {
      type: 'rpc';
      id: number;
      op: 'typeLine';
      text: string;
      windowKey?: string;
    }
  | {
      type: 'rpc';
      id: number;
      op: 'pasteFromClipboard';
      terminalPaste?: boolean;
      windowKey?: string;
    }
  | {
      type: 'rpc';
      id: number;
      op: 'pressEnter';
      windowKey?: string;
    }
  | {
      type: 'rpc';
      id: number;
      op: 'screenshotEncoded';
      windowRef?: WindowRef;
      scale: number;
      format: 'jpeg' | 'png';
      quality: number;
      region?: CropRegion;
      redactRects?: RedactRect[];
      redactPad: number;
    }
  | {
      type: 'rpc';
      id: number;
      op: 'captureActiveWindowJpeg';
      options?: {
        windowKey?: string | null;
        quality?: number;
        matteTheme?: 'dark' | 'light';
      };
    };

export interface ShadowWorkerScreenshotEncodedResult {
  buffer: ArrayBuffer;
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  fullWidth: number;
  fullHeight: number;
  croppedRegion?: CropRegion;
  redactedCount: number;
  seqAtCapture: number;
}

export interface ShadowWorkerActiveWindowJpegResult {
  buffer: ArrayBuffer;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  windowId: string;
  title: string;
  appId: string;
  commitSeq: number;
}

export type ShadowWorkerOutboundMessage =
  | { type: 'synced'; state: ShadowWorkerStateSync }
  | { type: 'commit'; commitSeq: number; at: number }
  | { type: 'windowsChange'; state: ShadowWorkerStateSync }
  | { type: 'state'; state: ShadowWorkerStateSync }
  | { type: 'digest'; digest: ShadowWorkerDigest }
  | { type: 'close'; takenOver?: boolean }
  | { type: 'error'; detail: string }
  | {
      type: 'reply';
      id: number;
      ok: true;
      result: unknown;
      state?: ShadowWorkerStateSync;
    }
  | {
      type: 'reply';
      id: number;
      ok: false;
      error: string;
    };
