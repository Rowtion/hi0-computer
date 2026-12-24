import { parentPort } from 'node:worker_threads';
import type { CropRegion } from './image-codec.js';
import {
  redactAndCropPngSync,
  redactPngRegions,
  type RedactRect,
} from './redaction.js';

interface PngWorkerRedactRequest {
  id: number;
  op: 'redact';
  buffer: ArrayBuffer;
  regions: RedactRect[];
  pad?: number;
}

interface PngWorkerRedactAndCropRequest {
  id: number;
  op: 'redactAndCrop';
  buffer: ArrayBuffer;
  regions: RedactRect[];
  pad?: number;
  cropRegion: CropRegion;
  viewport?: { width: number; height: number };
  outputFormat: 'png' | 'jpeg';
  quality?: number;
}

type PngWorkerRequest = PngWorkerRedactRequest | PngWorkerRedactAndCropRequest;

function toTransferableBuffer(buf: Buffer): ArrayBuffer {
  const outBytes = new Uint8Array(buf.byteLength);
  outBytes.set(buf);
  return outBytes.buffer;
}

if (parentPort) {
  parentPort.on('message', (msg: PngWorkerRequest) => {
    try {
      const png = Buffer.from(msg.buffer);
      if (msg.op === 'redact') {
        const result = redactPngRegions(png, msg.regions, { pad: msg.pad });
        const outBuf = toTransferableBuffer(result.png);
        parentPort?.postMessage(
          {
            id: msg.id,
            ok: true,
            buffer: outBuf,
            redactedCount: result.redactedCount,
          },
          [outBuf],
        );
      } else {
        const result = redactAndCropPngSync(png, {
          regions: msg.regions,
          pad: msg.pad,
          cropRegion: msg.cropRegion,
          viewport: msg.viewport,
          outputFormat: msg.outputFormat,
          quality: msg.quality,
        });
        const outBuf = toTransferableBuffer(result.data);
        parentPort?.postMessage(
          {
            id: msg.id,
            ok: true,
            buffer: outBuf,
            format: result.format,
            redactedCount: result.redactedCount,
          },
          [outBuf],
        );
      }
    } catch (err) {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
