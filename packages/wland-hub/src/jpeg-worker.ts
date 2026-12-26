import { parentPort } from 'node:worker_threads';
import { encodeJPEG } from './image-codec.js';

interface JpegWorkerRequest {
  id: number;
  width: number;
  height: number;
  quality: number;
  buffer: ArrayBuffer;
}

if (parentPort) {
  parentPort.on('message', (msg: JpegWorkerRequest) => {
    try {
      const data = new Uint8Array(msg.buffer);
      const jpeg = encodeJPEG({ width: msg.width, height: msg.height, data }, msg.quality);
      const outBuf: ArrayBuffer =
        jpeg.byteOffset === 0 && jpeg.byteLength === jpeg.buffer.byteLength
          ? (jpeg.buffer as ArrayBuffer)
          : (jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength) as ArrayBuffer);
      parentPort?.postMessage({ id: msg.id, ok: true, buffer: outBuf }, [outBuf]);
    } catch (err) {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
