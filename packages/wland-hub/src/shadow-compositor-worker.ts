import { parentPort } from 'node:worker_threads';
import { ShadowCompositor } from './shadow-compositor.js';
import type {
  ShadowWorkerActiveWindowJpegResult,
  ShadowWorkerInboundMessage,
  ShadowWorkerOutboundMessage,
  ShadowWorkerScreenshotEncodedResult,
  ShadowWorkerStateSync,
} from './shadow-compositor-protocol.js';

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

if (parentPort) {
  const port = parentPort;
  let engine: ShadowCompositor | null = null;
  let digestTimer: ReturnType<typeof setTimeout> | null = null;

  const post = (msg: ShadowWorkerOutboundMessage, transferList?: ArrayBuffer[]): void => {
    if (transferList && transferList.length > 0) {
      port.postMessage(msg, transferList);
    } else {
      port.postMessage(msg);
    }
  };

  const clearDigestTimer = (): void => {
    if (digestTimer) {
      clearTimeout(digestTimer);
      digestTimer = null;
    }
  };

  const buildState = (includeDigest: boolean): ShadowWorkerStateSync => {
    if (!engine) {
      return {
        windows: [],
        focused: null,
        activeFocusKey: null,
        activeFocusAppId: null,
        stageSnapshot: null,
        stripSlots: [],
        manualLayouts: [],
        commitSeq: 0,
        digest: null,
      };
    }
    return engine.exportWorkerState(includeDigest);
  };

  const scheduleCoalescedDigest = (): void => {
    if (digestTimer || !engine) return;
    digestTimer = setTimeout(() => {
      digestTimer = null;
      if (!engine || !engine.isConnected()) return;
      try {
        const digest = engine.getDesktopFrameDigest();
        if (digest) {
          post({ type: 'digest', digest });
        }
      } catch {
        // Ignore transient digest errors while link is closing
      }
    }, 40);
    digestTimer.unref?.();
  };

  const handleMessage = async (msg: ShadowWorkerInboundMessage): Promise<void> => {
    if (msg.type === 'disconnect') {
      clearDigestTimer();
      const prev = engine;
      engine = null;
      prev?.disconnect();
      port.close();
      return;
    }

    if (msg.type === 'connect') {
      clearDigestTimer();
      engine?.disconnect();
      const nextEngine = new ShadowCompositor({
        upstreamWsUrl: msg.upstreamWsUrl,
        idleDisconnectMs: 0,
        frameIntervalMs: msg.frameIntervalMs,
        disableWorker: true,
        inWorkerEncode: true,
        onWindowsSync: () => {
          if (engine !== nextEngine) return;
          post({ type: 'windowsChange', state: buildState(false) });
        },
        onCommitPush: (seq, at) => {
          if (engine !== nextEngine) return;
          post({ type: 'commit', commitSeq: seq, at });
          scheduleCoalescedDigest();
        },
        onLinkClose: (takenOver) => {
          if (engine !== nextEngine) return;
          clearDigestTimer();
          post({ type: 'close', ...(takenOver ? { takenOver: true } : {}) });
        },
        onLinkError: (detail) => {
          if (engine !== nextEngine) return;
          post({ type: 'error', detail });
        },
      });
      nextEngine.setViewport(msg.viewport.width, msg.viewport.height);
      nextEngine.setExternalTickActive(msg.tickActive);
      engine = nextEngine;
      try {
        await nextEngine.ensureConnected(msg.timeoutMs);
        if (engine !== nextEngine) return;
        post({ type: 'synced', state: buildState(true) });
      } catch (err) {
        if (engine !== nextEngine) return;
        const detail = err instanceof Error ? err.message : String(err);
        post({ type: 'error', detail });
      }
      return;
    }

    if (msg.type === 'setViewport') {
      if (!engine) return;
      engine.setViewport(msg.width, msg.height);
      post({ type: 'state', state: buildState(true) });
      return;
    }

    if (msg.type === 'setTickActive') {
      engine?.setExternalTickActive(msg.active);
      return;
    }

    if (msg.type === 'arrangeStrip') {
      if (!engine) return;
      engine.arrangeStrip(msg.preferredFocusKey);
      post({ type: 'state', state: buildState(false) });
      return;
    }

    if (msg.type === 'refreshDigest') {
      if (!engine || !engine.isConnected()) return;
      try {
        const digest = engine.getDesktopFrameDigest();
        if (digest) {
          post({ type: 'digest', digest });
        }
      } catch {
        // Ignore transient digest errors
      }
      return;
    }

    if (msg.type === 'rpc') {
      if (!engine || !engine.isConnected()) {
        post({ type: 'reply', id: msg.id, ok: false, error: 'ShadowCompositor worker not connected' });
        return;
      }
      try {
        if (msg.op === 'windowAction') {
          const win = await engine.windowAction(msg.query, msg.action, msg.params);
          post({
            type: 'reply',
            id: msg.id,
            ok: true,
            result: win,
            state: buildState(true),
          });
          return;
        }
        if (msg.op === 'pointerAction') {
          await engine.pointerAction(msg.params);
          post({
            type: 'reply',
            id: msg.id,
            ok: true,
            result: null,
            state: buildState(false),
          });
          return;
        }
        if (msg.op === 'pointerStrokeSingle') {
          const res = await engine.pointerStroke([msg.stroke], {
            button: msg.button,
            stepDelayMs: msg.stepDelayMs,
            stepsPerSegment: msg.stepsPerSegment,
          });
          post({ type: 'reply', id: msg.id, ok: true, result: res });
          return;
        }
        if (msg.op === 'typeLine') {
          const typed = engine.workerTypeLine(msg.text, msg.windowKey);
          post({ type: 'reply', id: msg.id, ok: true, result: { typed } });
          return;
        }
        if (msg.op === 'pasteFromClipboard') {
          engine.workerPasteFromClipboard(msg.terminalPaste, msg.windowKey);
          post({ type: 'reply', id: msg.id, ok: true, result: null });
          return;
        }
        if (msg.op === 'pressEnter') {
          engine.workerPressEnter(msg.windowKey);
          post({ type: 'reply', id: msg.id, ok: true, result: null });
          return;
        }
        if (msg.op === 'screenshotEncoded') {
          const shot = await engine.screenshotEncoded(msg.windowRef, {
            scale: msg.scale,
            format: msg.format,
            quality: msg.quality,
            region: msg.region,
            redactRects: msg.redactRects,
            redactPad: msg.redactPad,
          });
          const buffer = toOwnedArrayBuffer(shot.data);
          const result: ShadowWorkerScreenshotEncodedResult = {
            buffer,
            mimeType: shot.mimeType,
            width: shot.width,
            height: shot.height,
            fullWidth: shot.fullWidth,
            fullHeight: shot.fullHeight,
            ...(shot.croppedRegion ? { croppedRegion: shot.croppedRegion } : {}),
            redactedCount: shot.redactedCount,
            seqAtCapture: engine.getCommitSeq(),
          };
          post({ type: 'reply', id: msg.id, ok: true, result }, [buffer]);
          return;
        }
        if (msg.op === 'captureActiveWindowJpeg') {
          const res = await engine.captureActiveWindowJpegAsync(msg.options);
          if (!res) {
            post({ type: 'reply', id: msg.id, ok: true, result: null });
            return;
          }
          const buffer = toOwnedArrayBuffer(res.data);
          const result: ShadowWorkerActiveWindowJpegResult = {
            buffer,
            width: res.width,
            height: res.height,
            offsetX: res.offsetX,
            offsetY: res.offsetY,
            windowId: res.windowId,
            title: res.title,
            appId: res.appId,
            commitSeq: res.commitSeq,
          };
          post({ type: 'reply', id: msg.id, ok: true, result }, [buffer]);
          return;
        }
      } catch (err) {
        post({
          type: 'reply',
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  port.on('message', (msg: ShadowWorkerInboundMessage) => {
    void handleMessage(msg);
  });
}
