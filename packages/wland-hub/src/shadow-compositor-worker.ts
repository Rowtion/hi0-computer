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

interface ShadowWorkerPortLike {
  on(event: 'message', listener: (msg: ShadowWorkerInboundMessage) => void): unknown;
  postMessage(msg: ShadowWorkerOutboundMessage, transferList?: ArrayBuffer[]): void;
  close(): void;
}

export function attachShadowCompositorWorker(
  port: ShadowWorkerPortLike,
  createEngine: (options: ConstructorParameters<typeof ShadowCompositor>[0]) => ShadowCompositor = (options) =>
    new ShadowCompositor(options),
): void {
  let engine: ShadowCompositor | null = null;
  let sessionEpoch = 0;
  let closed = false;
  let digestTimer: ReturnType<typeof setTimeout> | null = null;

  const post = (msg: ShadowWorkerOutboundMessage, transferList?: ArrayBuffer[]): void => {
    if (closed) return;
    try {
      if (transferList && transferList.length > 0) {
        port.postMessage(msg, transferList);
      } else {
        port.postMessage(msg);
      }
    } catch {
      // Ignore postMessage errors if port closed concurrently
    }
  };

  const clearDigestTimer = (): void => {
    if (digestTimer) {
      clearTimeout(digestTimer);
      digestTimer = null;
    }
  };

  const isSessionActive = (activeEngine: ShadowCompositor, epoch: number): boolean =>
    !closed && engine === activeEngine && sessionEpoch === epoch;

  const buildState = (targetEngine: ShadowCompositor | null, includeDigest: boolean): ShadowWorkerStateSync => {
    if (!targetEngine) {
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
    return targetEngine.exportWorkerState(includeDigest);
  };

  const scheduleCoalescedDigest = (targetEngine: ShadowCompositor, targetEpoch: number): void => {
    if (digestTimer || !isSessionActive(targetEngine, targetEpoch)) return;
    digestTimer = setTimeout(() => {
      digestTimer = null;
      if (!isSessionActive(targetEngine, targetEpoch) || !targetEngine.isConnected()) return;
      try {
        const digest = targetEngine.getDesktopFrameDigest();
        if (digest && isSessionActive(targetEngine, targetEpoch)) {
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
      sessionEpoch += 1;
      clearDigestTimer();
      const prev = engine;
      engine = null;
      let disconnectErr: unknown = null;
      try {
        prev?.disconnect();
      } catch (err) {
        disconnectErr = err;
      }
      if (disconnectErr !== null) {
        const detail = disconnectErr instanceof Error ? disconnectErr.message : String(disconnectErr);
        post({ type: 'error', detail });
      }
      if (!closed) {
        closed = true;
        port.close();
      }
      return;
    }

    if (closed) return;

    if (msg.type === 'connect') {
      sessionEpoch += 1;
      const epoch = sessionEpoch;
      clearDigestTimer();
      const prev = engine;
      engine = null;
      try {
        prev?.disconnect();
      } catch {
        // Best-effort cleanup of previous session before starting next session
      }
      const nextEngine = createEngine({
        upstreamWsUrl: msg.upstreamWsUrl,
        idleDisconnectMs: 0,
        frameIntervalMs: msg.frameIntervalMs,
        disableWorker: true,
        inWorkerEncode: true,
        onWindowsSync: () => {
          if (!isSessionActive(nextEngine, epoch)) return;
          post({ type: 'windowsChange', state: buildState(nextEngine, false) });
        },
        onCommitPush: (seq, at) => {
          if (!isSessionActive(nextEngine, epoch)) return;
          post({ type: 'commit', commitSeq: seq, at });
          scheduleCoalescedDigest(nextEngine, epoch);
        },
        onLinkClose: (takenOver) => {
          if (!isSessionActive(nextEngine, epoch)) return;
          clearDigestTimer();
          post({ type: 'close', ...(takenOver ? { takenOver: true } : {}) });
        },
        onLinkError: (detail) => {
          if (!isSessionActive(nextEngine, epoch)) return;
          post({ type: 'error', detail });
        },
      });
      nextEngine.setViewport(msg.viewport.width, msg.viewport.height);
      nextEngine.setExternalTickActive(msg.tickActive);
      engine = nextEngine;
      try {
        await nextEngine.ensureConnected(msg.timeoutMs);
        if (!isSessionActive(nextEngine, epoch)) return;
        post({ type: 'synced', state: buildState(nextEngine, true) });
      } catch (err) {
        if (!isSessionActive(nextEngine, epoch)) return;
        const detail = err instanceof Error ? err.message : String(err);
        post({ type: 'error', detail });
      }
      return;
    }

    if (msg.type === 'setViewport') {
      if (!engine) return;
      engine.setViewport(msg.width, msg.height);
      post({ type: 'state', state: buildState(engine, true) });
      return;
    }

    if (msg.type === 'setTickActive') {
      engine?.setExternalTickActive(msg.active);
      return;
    }

    if (msg.type === 'arrangeStrip') {
      if (!engine) return;
      engine.arrangeStrip(msg.preferredFocusKey);
      post({ type: 'state', state: buildState(engine, false) });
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
      const activeEngine = engine;
      const epoch = sessionEpoch;
      if (!activeEngine || !activeEngine.isConnected()) {
        post({ type: 'reply', id: msg.id, ok: false, error: 'ShadowCompositor worker not connected' });
        return;
      }
      const abortIfStale = (): boolean => {
        if (isSessionActive(activeEngine, epoch)) return false;
        if (!closed) {
          post({
            type: 'reply',
            id: msg.id,
            ok: false,
            error: 'ShadowCompositor worker session changed during RPC',
          });
        }
        return true;
      };
      try {
        if (msg.op === 'windowAction') {
          const win = await activeEngine.windowAction(msg.query, msg.action, msg.params);
          if (abortIfStale()) return;
          post({
            type: 'reply',
            id: msg.id,
            ok: true,
            result: win,
            state: buildState(activeEngine, true),
          });
          return;
        }
        if (msg.op === 'pointerAction') {
          await activeEngine.pointerAction(msg.params);
          if (abortIfStale()) return;
          post({
            type: 'reply',
            id: msg.id,
            ok: true,
            result: null,
            state: buildState(activeEngine, false),
          });
          return;
        }
        if (msg.op === 'pointerStrokeSingle') {
          const res = await activeEngine.pointerStroke([msg.stroke], {
            button: msg.button,
            stepDelayMs: msg.stepDelayMs,
            stepsPerSegment: msg.stepsPerSegment,
          });
          if (abortIfStale()) return;
          post({ type: 'reply', id: msg.id, ok: true, result: res });
          return;
        }
        if (msg.op === 'typeLine') {
          const typed = activeEngine.workerTypeLine(msg.text, msg.windowKey);
          post({ type: 'reply', id: msg.id, ok: true, result: { typed } });
          return;
        }
        if (msg.op === 'pasteFromClipboard') {
          activeEngine.workerPasteFromClipboard(msg.terminalPaste, msg.windowKey);
          post({ type: 'reply', id: msg.id, ok: true, result: null });
          return;
        }
        if (msg.op === 'pressEnter') {
          activeEngine.workerPressEnter(msg.windowKey);
          post({ type: 'reply', id: msg.id, ok: true, result: null });
          return;
        }
        if (msg.op === 'screenshotEncoded') {
          const shot = await activeEngine.screenshotEncoded(msg.windowRef, {
            scale: msg.scale,
            format: msg.format,
            quality: msg.quality,
            region: msg.region,
            redactRects: msg.redactRects,
            redactPad: msg.redactPad,
          });
          if (abortIfStale()) return;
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
            seqAtCapture: activeEngine.getCommitSeq(),
          };
          post({ type: 'reply', id: msg.id, ok: true, result }, [buffer]);
          return;
        }
        if (msg.op === 'captureActiveWindowJpeg') {
          const res = await activeEngine.captureActiveWindowJpegAsync(msg.options);
          if (abortIfStale()) return;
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
        if (closed) return;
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
    void handleMessage(msg).catch((err: unknown) => {
      if (closed) return;
      const detail = err instanceof Error ? err.message : String(err);
      post({ type: 'error', detail });
    });
  });
}

if (parentPort) {
  attachShadowCompositorWorker(parentPort);
}
