import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeLumaBlockGridChangeRatio,
  decodeJpegLumaBlockGrid,
  decodeJpegLumaBlockGridAsync,
  encodeJPEG,
  encodeJPEGAsync,
  shutdownJpegWorker,
} from '../src/image-codec.js';

const ZIGZAG = [
  0, 1, 5, 6, 14, 15, 27, 28,
  2, 4, 7, 13, 16, 26, 29, 42,
  3, 8, 12, 17, 25, 30, 41, 43,
  9, 11, 18, 24, 31, 40, 44, 53,
  10, 19, 23, 32, 39, 45, 52, 54,
  20, 22, 33, 38, 46, 51, 55, 60,
  21, 34, 37, 47, 50, 56, 59, 61,
  35, 36, 48, 49, 57, 58, 62, 63,
];

interface ParsedSof0 {
  precision: number;
  height: number;
  width: number;
  components: Array<{ id: number; sampling: number; quantId: number }>;
}

interface HuffmanDecodeTable {
  codes: Map<number, number>; // key = (len << 16) | code -> symbol
}

function parseSof0(jpeg: Buffer): ParsedSof0 {
  assert.equal(jpeg[0], 0xff, 'missing SOI high byte');
  assert.equal(jpeg[1], 0xd8, 'missing SOI low byte');
  assert.equal(jpeg[jpeg.length - 2], 0xff, 'missing EOI high byte');
  assert.equal(jpeg[jpeg.length - 1], 0xd9, 'missing EOI low byte');

  let offset = 2;
  while (offset + 4 <= jpeg.length) {
    assert.equal(jpeg[offset], 0xff, `expected marker at offset ${offset}`);
    const marker = jpeg[offset + 1];
    offset += 2;
    if (marker === 0xd9) break;
    const len = jpeg.readUInt16BE(offset);
    if (marker === 0xc0) {
      const precision = jpeg[offset + 2];
      const height = jpeg.readUInt16BE(offset + 3);
      const width = jpeg.readUInt16BE(offset + 5);
      const numComp = jpeg[offset + 7];
      const components: ParsedSof0['components'] = [];
      for (let i = 0; i < numComp; i += 1) {
        const base = offset + 8 + i * 3;
        components.push({
          id: jpeg[base],
          sampling: jpeg[base + 1],
          quantId: jpeg[base + 2],
        });
      }
      return { precision, height, width, components };
    }
    if (marker === 0xda) break;
    offset += len;
  }
  assert.fail('SOF0 marker (0xffc0) not found in JPEG stream');
}

/**
 * Self-contained Baseline JFIF 4:2:0 JPEG decoder for zero-dependency CI round-trip verification.
 */
function decodeBaselineJpeg420(jpeg: Buffer): { width: number; height: number; rgb: Uint8Array } {
  const quantTables = new Map<number, Uint8Array>();
  const huffTables = new Map<number, HuffmanDecodeTable>();
  let sof0: ParsedSof0 | null = null;
  let scanStart = -1;

  let offset = 2;
  while (offset + 4 <= jpeg.length) {
    assert.equal(jpeg[offset], 0xff);
    const marker = jpeg[offset + 1];
    offset += 2;
    if (marker === 0xd9) break;
    const segLen = jpeg.readUInt16BE(offset);
    const segEnd = offset + segLen;
    if (marker === 0xdb) {
      let p = offset + 2;
      while (p < segEnd) {
        const pqTq = jpeg[p++];
        const tq = pqTq & 0x0f;
        const qt = new Uint8Array(64);
        for (let i = 0; i < 64; i += 1) qt[i] = jpeg[p++];
        quantTables.set(tq, qt);
      }
    } else if (marker === 0xc0) {
      sof0 = parseSof0(jpeg);
    } else if (marker === 0xc4) {
      let p = offset + 2;
      while (p < segEnd) {
        const tcTh = jpeg[p++];
        const counts: number[] = [];
        for (let i = 0; i < 16; i += 1) counts.push(jpeg[p++]);
        const codes = new Map<number, number>();
        let code = 0;
        for (let bits = 1; bits <= 16; bits += 1) {
          for (let j = 0; j < counts[bits - 1]; j += 1) {
            const sym = jpeg[p++];
            codes.set((bits << 16) | code, sym);
            code += 1;
          }
          code <<= 1;
        }
        huffTables.set(tcTh, { codes });
      }
    } else if (marker === 0xda) {
      scanStart = segEnd;
      break;
    }
    offset = segEnd;
  }

  assert.ok(sof0, 'missing SOF0');
  assert.ok(scanStart > 0, 'missing SOS');
  assert.equal(sof0.components.length, 3);
  assert.equal(sof0.components[0].sampling, 0x22);
  assert.equal(sof0.components[1].sampling, 0x11);
  assert.equal(sof0.components[2].sampling, 0x11);

  const qtY = quantTables.get(0);
  const qtUV = quantTables.get(1);
  const dcY = huffTables.get(0x00);
  const acY = huffTables.get(0x10);
  const dcUV = huffTables.get(0x01);
  const acUV = huffTables.get(0x11);
  assert.ok(qtY && qtUV && dcY && acY && dcUV && acUV, 'missing DQT/DHT tables');

  let bytePos = scanStart;
  let bitBuf = 0;
  let bitCount = 0;

  const readBit = (): number => {
    if (bitCount === 0) {
      const b = jpeg[bytePos++];
      if (b === 0xff) {
        const next = jpeg[bytePos++];
        assert.equal(next, 0x00, `unexpected marker 0xff${next.toString(16)} inside scan`);
      }
      bitBuf = b;
      bitCount = 8;
    }
    bitCount -= 1;
    return (bitBuf >>> bitCount) & 1;
  };

  const readBits = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i += 1) {
      v = (v << 1) | readBit();
    }
    return v;
  };

  const decodeHuff = (table: HuffmanDecodeTable): number => {
    let code = 0;
    for (let len = 1; len <= 16; len += 1) {
      code = (code << 1) | readBit();
      const sym = table.codes.get((len << 16) | code);
      if (sym !== undefined) return sym;
    }
    assert.fail('invalid Huffman code in JPEG bitstream');
  };

  const extend = (v: number, t: number): number => {
    if (t === 0) return 0;
    const vt = 1 << (t - 1);
    return v < vt ? v + (-1 << t) + 1 : v;
  };

  // Precompute 1D IDCT cosine table
  const cosTable = new Float64Array(64);
  for (let u = 0; u < 8; u += 1) {
    for (let x = 0; x < 8; x += 1) {
      cosTable[u * 8 + x] = Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  const alpha = (u: number) => (u === 0 ? Math.SQRT1_2 : 1);

  const idct8x8 = (coeff: Int32Array): Float64Array => {
    const out = new Float64Array(64);
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        let sum = 0;
        for (let v = 0; v < 8; v += 1) {
          const cv = cosTable[v * 8 + y];
          const av = alpha(v);
          for (let u = 0; u < 8; u += 1) {
            const c = coeff[v * 8 + u];
            if (c !== 0) {
              sum += av * alpha(u) * c * cosTable[u * 8 + x] * cv;
            }
          }
        }
        out[y * 8 + x] = sum * 0.25 + 128;
      }
    }
    return out;
  };

  const decodeBlock = (
    qt: Uint8Array,
    dcTable: HuffmanDecodeTable,
    acTable: HuffmanDecodeTable,
    prevDc: number,
  ): { block: Float64Array; dc: number } => {
    const zz = new Int32Array(64);
    const t = decodeHuff(dcTable);
    const diff = extend(readBits(t), t);
    const dc = prevDc + diff;
    zz[0] = dc * qt[0];
    let k = 1;
    while (k < 64) {
      const rs = decodeHuff(acTable);
      if (rs === 0x00) break;
      if (rs === 0xf0) {
        k += 16;
        continue;
      }
      const r = rs >> 4;
      const s = rs & 0x0f;
      k += r;
      zz[k] = extend(readBits(s), s) * qt[k];
      k += 1;
    }
    const coeff = new Int32Array(64);
    for (let i = 0; i < 64; i += 1) {
      coeff[i] = zz[ZIGZAG[i]];
    }
    return { block: idct8x8(coeff), dc };
  };

  const { width, height } = sof0;
  const rgb = new Uint8Array(width * height * 3);
  const clampByte = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

  let dcy = 0;
  let dcu = 0;
  let dcv = 0;
  for (let my = 0; my < height; my += 16) {
    for (let mx = 0; mx < width; mx += 16) {
      const y0 = decodeBlock(qtY, dcY, acY, dcy);
      dcy = y0.dc;
      const y1 = decodeBlock(qtY, dcY, acY, dcy);
      dcy = y1.dc;
      const y2 = decodeBlock(qtY, dcY, acY, dcy);
      dcy = y2.dc;
      const y3 = decodeBlock(qtY, dcY, acY, dcy);
      dcy = y3.dc;
      const cb = decodeBlock(qtUV, dcUV, acUV, dcu);
      dcu = cb.dc;
      const cr = decodeBlock(qtUV, dcUV, acUV, dcv);
      dcv = cr.dc;

      for (let dy = 0; dy < 16; dy += 1) {
        const py = my + dy;
        if (py >= height) break;
        for (let dx = 0; dx < 16; dx += 1) {
          const px = mx + dx;
          if (px >= width) break;
          const yBlock = dy < 8 ? (dx < 8 ? y0.block : y1.block) : dx < 8 ? y2.block : y3.block;
          const Y = yBlock[(dy & 7) * 8 + (dx & 7)];
          const Cb = cb.block[(dy >> 1) * 8 + (dx >> 1)] - 128;
          const Cr = cr.block[(dy >> 1) * 8 + (dx >> 1)] - 128;
          const outIdx = (py * width + px) * 3;
          rgb[outIdx] = clampByte(Y + 1.402 * Cr);
          rgb[outIdx + 1] = clampByte(Y - 0.344136 * Cb - 0.714136 * Cr);
          rgb[outIdx + 2] = clampByte(Y + 1.772 * Cb);
        }
      }
    }
  }

  return { width, height, rgb };
}

function computeMetrics(origRgba: Uint8Array, decodedRgb: Uint8Array, pixelCount: number) {
  let absSum = 0;
  let sqSum = 0;
  for (let i = 0; i < pixelCount; i += 1) {
    const o = i * 4;
    const d = i * 3;
    for (let c = 0; c < 3; c += 1) {
      const diff = origRgba[o + c] - decodedRgb[d + c];
      absSum += Math.abs(diff);
      sqSum += diff * diff;
    }
  }
  const channels = pixelCount * 3;
  const mae = absSum / channels;
  const mse = sqSum / channels;
  const psnr = mse === 0 ? 99.99 : 10 * Math.log10((255 * 255) / mse);
  return { mae, psnr };
}

test('encodeJPEG emits valid Baseline JFIF 4:2:0 SOF0 markers across even, odd, and small dimensions', () => {
  const dims: Array<[number, number]> = [
    [1, 1],
    [7, 9],
    [17, 19],
    [640, 400],
    [1280, 800],
  ];

  for (const [width, height] of dims) {
    const data = new Uint8Array(new ArrayBuffer(width * height * 4));
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        data[i] = (x * 7 + y * 3) & 0xff;
        data[i + 1] = (y * 11) & 0xff;
        data[i + 2] = ((x + y) * 5) & 0xff;
        data[i + 3] = 255;
      }
    }
    const jpeg = encodeJPEG({ width, height, data }, 82);
    // Exact-sized standalone ArrayBuffer so worker can transfer without copying
    assert.equal(jpeg.byteOffset, 0);
    assert.equal(jpeg.byteLength, jpeg.buffer.byteLength);

    const sof0 = parseSof0(jpeg);
    assert.equal(sof0.precision, 8);
    assert.equal(sof0.width, width);
    assert.equal(sof0.height, height);
    assert.deepEqual(
      sof0.components.map((c) => [c.id, c.sampling, c.quantId]),
      [
        [1, 0x22, 0],
        [2, 0x11, 1],
        [3, 0x11, 1],
      ],
    );
  }
});

test('encodeJPEG decoded pixel fidelity meets PSNR and MAE bounds across solid, gradient, and odd dimensions', () => {
  const cases: Array<{ name: string; width: number; height: number; quality: number; minPsnr: number; maxMae: number }> = [
    { name: '1x1-solid', width: 1, height: 1, quality: 82, minPsnr: 40, maxMae: 2 },
    { name: '16x16-solid', width: 16, height: 16, quality: 82, minPsnr: 40, maxMae: 2 },
    { name: '17x19-gradient', width: 17, height: 19, quality: 82, minPsnr: 34, maxMae: 4 },
    { name: '64x48-ui', width: 64, height: 48, quality: 82, minPsnr: 34, maxMae: 4 },
  ];

  for (const tc of cases) {
    const { width, height, quality } = tc;
    const data = new Uint8Array(new ArrayBuffer(width * height * 4));
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        if (tc.name.endsWith('solid')) {
          data[i] = 42;
          data[i + 1] = 128;
          data[i + 2] = 210;
        } else if (tc.name.endsWith('gradient')) {
          data[i] = Math.round((x * 255) / Math.max(1, width - 1));
          data[i + 1] = Math.round((y * 255) / Math.max(1, height - 1));
          data[i + 2] = Math.round(((x + y) * 255) / Math.max(1, width + height - 2));
        } else {
          // Simulated desktop UI with solid sidebar, header, button, and content area
          const isBar = y < 12;
          const isSide = x < 16;
          const isBtn = x >= 24 && x < 48 && y >= 20 && y < 34;
          data[i] = isBar ? 32 : isSide ? 44 : isBtn ? 24 : 244;
          data[i + 1] = isBar ? 36 : isSide ? 48 : isBtn ? 104 : 244;
          data[i + 2] = isBar ? 44 : isSide ? 56 : isBtn ? 196 : 248;
        }
        data[i + 3] = 255;
      }
    }

    const jpeg = encodeJPEG({ width, height, data }, quality);
    const decoded = decodeBaselineJpeg420(jpeg);
    assert.equal(decoded.width, width);
    assert.equal(decoded.height, height);

    const { mae, psnr } = computeMetrics(data, decoded.rgb, width * height);
    assert.ok(
      psnr >= tc.minPsnr,
      `${tc.name}: expected PSNR >= ${tc.minPsnr} dB, got ${psnr.toFixed(2)} dB`,
    );
    assert.ok(
      mae <= tc.maxMae,
      `${tc.name}: expected MAE <= ${tc.maxMae}, got ${mae.toFixed(2)}`,
    );
  }
});

test('encodeJPEG clamps quality deterministically and rejects truncated or invalid RGBA buffers', async () => {
  const sample = {
    width: 8,
    height: 8,
    data: new Uint8Array(8 * 8 * 4).fill(180),
  };
  const q82a = encodeJPEG(sample, 82);
  const q82b = encodeJPEG(sample, 82);
  const q82Rounded = encodeJPEG(sample, 82.4);
  assert.equal(Buffer.compare(q82a, q82b), 0);
  assert.equal(Buffer.compare(q82a, q82Rounded), 0);
  assert.equal(Buffer.compare(encodeJPEG(sample, 0), encodeJPEG(sample, 1)), 0);
  assert.equal(Buffer.compare(encodeJPEG(sample, 150), encodeJPEG(sample, 100)), 0);
  assert.notEqual(Buffer.compare(encodeJPEG(sample, 58), q82a), 0);

  assert.throws(
    () => encodeJPEG({ width: 16, height: 16, data: new Uint8Array(16) }, 82),
    RangeError,
  );
  assert.throws(
    () => encodeJPEG({ width: 0, height: 16, data: new Uint8Array(64) }, 82),
    RangeError,
  );
  await assert.rejects(
    () => encodeJPEGAsync({ width: 128, height: 96, data: new Uint8Array(0) }, 82),
    RangeError,
  );
});

test('encodeJPEGAsync supports zero-copy transferBuffer without mutating caller buffers by default', async () => {
  const width = 128;
  const height = 96;
  const makeFrame = () => {
    const data = new Uint8Array(new ArrayBuffer(width * height * 4));
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        data[i] = (x * 3) & 0xff;
        data[i + 1] = (y * 5) & 0xff;
        data[i + 2] = ((x ^ y) * 7) & 0xff;
        data[i + 3] = 255;
      }
    }
    return data;
  };

  try {
    const referenceData = makeFrame();
    const expected = encodeJPEG({ width, height, data: referenceData }, 78);

    // 1. Default behavior: caller buffer remains intact and attached
    const copiedData = makeFrame();
    const asyncDefault = await encodeJPEGAsync({ width, height, data: copiedData }, 78);
    assert.equal(copiedData.byteLength, width * height * 4);
    assert.equal(copiedData[0], referenceData[0]);
    assert.equal(Buffer.compare(asyncDefault, expected), 0);

    // 2. transferBuffer: true on exact-sized ArrayBuffer detaches caller buffer via zero-copy transfer
    const ownedData = makeFrame();
    const asyncTransferred = await encodeJPEGAsync(
      { width, height, data: ownedData },
      78,
      { transferBuffer: true },
    );
    assert.equal(ownedData.byteLength, 0, 'expected owned ArrayBuffer to be detached on transfer');
    assert.equal(Buffer.compare(asyncTransferred, expected), 0);

    // 3. transferBuffer: true on a non-zero-offset subarray safely copies instead of transferring wrong slice
    const padded = new Uint8Array(new ArrayBuffer(width * height * 4 + 16));
    padded.set(referenceData, 16);
    const subView = padded.subarray(16);
    const asyncSubarray = await encodeJPEGAsync(
      { width, height, data: subView },
      78,
      { transferBuffer: true },
    );
    assert.equal(subView.byteLength, width * height * 4);
    assert.equal(Buffer.compare(asyncSubarray, expected), 0);
  } finally {
    shutdownJpegWorker();
  }
});

test('decodeJpegLumaBlockGridAsync decodes via jpegWorkerPool matching sync output and falls back cleanly', async () => {
  const width = 160;
  const height = 120;
  const data = new Uint8Array(new ArrayBuffer(width * height * 4));
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      data[i] = (x * 5 + y) & 0xff;
      data[i + 1] = (y * 3 + 40) & 0xff;
      data[i + 2] = ((x ^ y) * 9) & 0xff;
      data[i + 3] = 255;
    }
  }
  const jpeg = encodeJPEG({ width, height, data }, 68);
  const expected = decodeJpegLumaBlockGrid(jpeg);
  assert.ok(expected);

  try {
    const actual = await decodeJpegLumaBlockGridAsync(jpeg);
    assert.ok(actual);
    assert.equal(jpeg.byteLength > 0, true, 'caller JPEG buffer must not be detached');
    assert.equal(actual.width, expected.width);
    assert.equal(actual.height, expected.height);
    assert.equal(actual.blockCols, expected.blockCols);
    assert.equal(actual.blockRows, expected.blockRows);
    assert.deepEqual(actual.luma, expected.luma);
    assert.deepEqual(actual.cb, expected.cb);
    assert.deepEqual(actual.cr, expected.cr);
    assert.deepEqual(actual.acEnergy, expected.acEnergy);
    assert.equal(computeLumaBlockGridChangeRatio(actual, expected), 0);

    // Invalid / truncated JPEGs return null cleanly via worker
    assert.equal(await decodeJpegLumaBlockGridAsync(Buffer.from('not-a-jpeg')), null);
    assert.equal(await decodeJpegLumaBlockGridAsync(jpeg.subarray(0, 24)), null);

    // In-flight worker shutdown falls back synchronously without throwing
    const pending = decodeJpegLumaBlockGridAsync(jpeg);
    shutdownJpegWorker();
    const fallbackGrid = await pending;
    assert.ok(fallbackGrid);
    assert.deepEqual(fallbackGrid.luma, expected.luma);
  } finally {
    shutdownJpegWorker();
  }
});
