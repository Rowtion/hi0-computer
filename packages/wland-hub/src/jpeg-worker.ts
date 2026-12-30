import { parentPort } from 'node:worker_threads';
import { decodeJpegLumaBlockGrid, encodeJPEG } from './image-codec.js';

type JpegWorkerRequest =
  | {
      id: number;
      action?: 'encode';
      width: number;
      height: number;
      quality: number;
      buffer: ArrayBuffer;
    }
  | {
      id: number;
      action: 'decodeLumaGrid';
      buffer: ArrayBuffer;
    };

function toExactArrayBuffer(view: ArrayBufferView): ArrayBuffer {
  return view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
    ? (view.buffer as ArrayBuffer)
    : (view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer);
}

if (parentPort) {
  parentPort.on('message', (msg: JpegWorkerRequest) => {
    try {
      if (msg.action === 'decodeLumaGrid') {
        const jpeg = new Uint8Array(msg.buffer);
        const grid = decodeJpegLumaBlockGrid(jpeg);
        if (!grid) {
          parentPort?.postMessage({
            id: msg.id,
            ok: true,
            kind: 'decodeLumaGrid',
            grid: null,
          });
          return;
        }
        const luma = toExactArrayBuffer(grid.luma);
        const cb = toExactArrayBuffer(grid.cb);
        const cr = toExactArrayBuffer(grid.cr);
        const acEnergy = toExactArrayBuffer(grid.acEnergy);
        parentPort?.postMessage(
          {
            id: msg.id,
            ok: true,
            kind: 'decodeLumaGrid',
            grid: {
              width: grid.width,
              height: grid.height,
              blockCols: grid.blockCols,
              blockRows: grid.blockRows,
              luma,
              cb,
              cr,
              acEnergy,
            },
          },
          [luma, cb, cr, acEnergy],
        );
        return;
      }

      const data = new Uint8Array(msg.buffer);
      const jpeg = encodeJPEG({ width: msg.width, height: msg.height, data }, msg.quality);
      const outBuf = toExactArrayBuffer(jpeg);
      parentPort?.postMessage({ id: msg.id, ok: true, kind: 'encode', buffer: outBuf }, [outBuf]);
    } catch (err) {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
