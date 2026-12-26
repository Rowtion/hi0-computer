import { parentPort } from 'node:worker_threads';
import { decodeScreencastFrameBuffer } from './screencast-frame.js';

interface ScreencastWorkerRequest {
  id: number;
  warmup?: boolean;
  buffer?: ArrayBuffer;
  viewportWidth?: number;
  viewportHeight?: number;
  viewportDpr?: number;
  seq?: number;
}

if (parentPort) {
  parentPort.on('message', (msg: ScreencastWorkerRequest) => {
    if (msg.warmup) {
      parentPort?.postMessage({ id: msg.id, ok: true, empty: true });
      return;
    }
    try {
      if (!(msg.buffer instanceof ArrayBuffer)) {
        parentPort?.postMessage({
          id: msg.id,
          ok: false,
          error: 'Missing screencast ArrayBuffer payload',
        });
        return;
      }
      const decoded = decodeScreencastFrameBuffer(new Uint8Array(msg.buffer), {
        viewportWidth: msg.viewportWidth ?? 1280,
        viewportHeight: msg.viewportHeight ?? 800,
        viewportDpr: msg.viewportDpr ?? 1,
        seq: msg.seq ?? 0,
      });
      if (!decoded) {
        parentPort?.postMessage({ id: msg.id, ok: true, empty: true });
        return;
      }
      parentPort?.postMessage(
        {
          id: msg.id,
          ok: true,
          empty: false,
          packetBuffer: decoded.packetBuffer,
          packetLength: decoded.packetLength,
          width: decoded.width,
          height: decoded.height,
          seq: decoded.seq,
          aspectDrift: decoded.aspectDrift,
        },
        [decoded.packetBuffer],
      );
    } catch (err) {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
