import { copyToTransferableBuffer, createSingletonWorkerPool } from './singleton-worker-pool.js';

/**
 * Zero-dependency pure-TypeScript Baseline JPEG encoder + RGBA region cropper
 * for fast, compact LLM visual screenshots (typically 75-90% smaller than PNG
 * while preserving exact 1280x800 logical coordinate mapping).
 */

export interface RgbaBufferImage {
  width: number;
  height: number;
  data: Uint8Array<ArrayBuffer>;
}

export interface CropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Crop a rectangular sub-region from an RGBA image, clamping cleanly to image bounds.
 */
export function cropRgbaImage(
  image: RgbaBufferImage,
  region: CropRegion,
): { image: RgbaBufferImage; applied: CropRegion } {
  const x0 = Math.max(0, Math.min(image.width - 1, Math.round(region.x)));
  const y0 = Math.max(0, Math.min(image.height - 1, Math.round(region.y)));
  const x1 = Math.max(x0 + 1, Math.min(image.width, Math.round(region.x + region.width)));
  const y1 = Math.max(y0 + 1, Math.min(image.height, Math.round(region.y + region.height)));
  const outW = x1 - x0;
  const outH = y1 - y0;
  const out = new Uint8Array(outW * outH * 4);

  for (let row = 0; row < outH; row += 1) {
    const srcStart = ((y0 + row) * image.width + x0) * 4;
    const dstStart = row * outW * 4;
    out.set(image.data.subarray(srcStart, srcStart + outW * 4), dstStart);
  }

  return {
    image: { width: outW, height: outH, data: out },
    applied: { x: x0, y: y0, width: outW, height: outH },
  };
}

// Zigzag scan order for 8x8 DCT blocks
const ZIGZAG = new Uint8Array([
  0, 1, 5, 6, 14, 15, 27, 28,
  2, 4, 7, 13, 16, 26, 29, 42,
  3, 8, 12, 17, 25, 30, 41, 43,
  9, 11, 18, 24, 31, 40, 44, 53,
  10, 19, 23, 32, 39, 45, 52, 54,
  20, 22, 33, 38, 46, 51, 55, 60,
  21, 34, 37, 47, 50, 56, 59, 61,
  35, 36, 48, 49, 57, 58, 62, 63,
]);

// Standard Annex K luminance & chrominance quantization tables
const STD_Y_QUANT = [
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
];

const STD_UV_QUANT = [
  17, 18, 24, 47, 99, 99, 99, 99,
  18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
];

const AAN_SCALE = [
  1.0, 1.387039845, 1.306562965, 1.175875602,
  1.0, 0.785694958, 0.541196100, 0.275899379,
];

const STD_DC_LUM_NR = [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const STD_DC_LUM_VAL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const STD_AC_LUM_NR = [0, 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const STD_AC_LUM_VAL = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
  0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
  0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
  0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
  0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
  0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
  0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
  0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

const STD_DC_CHR_NR = [0, 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const STD_DC_CHR_VAL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const STD_AC_CHR_NR = [0, 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
const STD_AC_CHR_VAL = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
  0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
  0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
  0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
  0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
  0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
  0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
  0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
  0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
  0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

function computeHuffmanTable(nrCodes: readonly number[], stdVal: readonly number[]) {
  const code = new Uint16Array(256);
  const len = new Uint8Array(256);
  let codeValue = 0;
  let pos = 0;
  for (let k = 1; k <= 16; k += 1) {
    for (let j = 1; j <= nrCodes[k]; j += 1) {
      const sym = stdVal[pos++];
      code[sym] = codeValue;
      len[sym] = k;
      codeValue += 1;
    }
    codeValue <<= 1;
  }
  return { code, len };
}

const YDC_HT = computeHuffmanTable(STD_DC_LUM_NR, STD_DC_LUM_VAL);
const YAC_HT = computeHuffmanTable(STD_AC_LUM_NR, STD_AC_LUM_VAL);
const UVDC_HT = computeHuffmanTable(STD_DC_CHR_NR, STD_DC_CHR_VAL);
const UVAC_HT = computeHuffmanTable(STD_AC_CHR_NR, STD_AC_CHR_VAL);

const CATEGORY = new Uint8Array(65535);
const BITCODE = new Uint16Array(65535);
{
  let nrLower = 1;
  let nrUpper = 2;
  for (let cat = 1; cat <= 15; cat += 1) {
    for (let nr = nrLower; nr < nrUpper; nr += 1) {
      CATEGORY[32767 + nr] = cat;
      BITCODE[32767 + nr] = nr;
    }
    for (let nr = -(nrUpper - 1); nr <= -nrLower; nr += 1) {
      CATEGORY[32767 + nr] = cat;
      BITCODE[32767 + nr] = nrUpper - 1 + nr;
    }
    nrLower <<= 1;
    nrUpper <<= 1;
  }
}

const RGB_YUV = new Int32Array(2048);
{
  for (let i = 0; i < 256; i += 1) {
    RGB_YUV[i] = 19595 * i;
    RGB_YUV[i + 256] = 38470 * i;
    RGB_YUV[i + 512] = 7471 * i + 0x8000 - 0x800000;
    RGB_YUV[i + 768] = -11059 * i;
    RGB_YUV[i + 1024] = -21709 * i;
    RGB_YUV[i + 1280] = 32768 * i + 0x7fff;
    RGB_YUV[i + 1536] = -27439 * i;
    RGB_YUV[i + 1792] = -5329 * i;
  }
}

interface QuantTables {
  yTable: Uint8Array;
  uvTable: Uint8Array;
  fdtblY: Float64Array;
  fdtblUV: Float64Array;
}

const quantTablesCache = new Map<number, QuantTables>();

function buildQuantTables(quality: number): QuantTables {
  const q = Number.isFinite(quality) ? Math.max(1, Math.min(100, Math.round(quality))) : 82;
  const cached = quantTablesCache.get(q);
  if (cached) {
    return cached;
  }
  const sf = q < 50 ? Math.floor(5000 / q) : 200 - q * 2;
  const yTable = new Uint8Array(64);
  const uvTable = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    let t = Math.floor((STD_Y_QUANT[i] * sf + 50) / 100);
    yTable[ZIGZAG[i]] = t < 1 ? 1 : t > 255 ? 255 : t;
    t = Math.floor((STD_UV_QUANT[i] * sf + 50) / 100);
    uvTable[ZIGZAG[i]] = t < 1 ? 1 : t > 255 ? 255 : t;
  }
  const fdtblY = new Float64Array(64);
  const fdtblUV = new Float64Array(64);
  let k = 0;
  for (let row = 0; row < 8; row += 1) {
    for (let col = 0; col < 8; col += 1) {
      fdtblY[k] = 1.0 / (yTable[ZIGZAG[k]] * AAN_SCALE[row] * AAN_SCALE[col] * 8.0);
      fdtblUV[k] = 1.0 / (uvTable[ZIGZAG[k]] * AAN_SCALE[row] * AAN_SCALE[col] * 8.0);
      k += 1;
    }
  }
  const tables: QuantTables = { yTable, uvTable, fdtblY, fdtblUV };
  quantTablesCache.set(q, tables);
  return tables;
}

function fdctQuant(data: Float64Array, fdtbl: Float64Array, out: Int32Array): void {
  let off = 0;
  for (let i = 0; i < 8; i += 1) {
    const tmp0 = data[off] + data[off + 7];
    const tmp7 = data[off] - data[off + 7];
    const tmp1 = data[off + 1] + data[off + 6];
    const tmp6 = data[off + 1] - data[off + 6];
    const tmp2 = data[off + 2] + data[off + 5];
    const tmp5 = data[off + 2] - data[off + 5];
    const tmp3 = data[off + 3] + data[off + 4];
    const tmp4 = data[off + 3] - data[off + 4];

    const tmp10 = tmp0 + tmp3;
    const tmp13 = tmp0 - tmp3;
    const tmp11 = tmp1 + tmp2;
    const tmp12 = tmp1 - tmp2;

    data[off] = tmp10 + tmp11;
    data[off + 4] = tmp10 - tmp11;

    const z1 = (tmp12 + tmp13) * 0.707106781;
    data[off + 2] = tmp13 + z1;
    data[off + 6] = tmp13 - z1;

    const tmp10b = tmp4 + tmp5;
    const tmp11b = tmp5 + tmp6;
    const tmp12b = tmp6 + tmp7;

    const z5 = (tmp10b - tmp12b) * 0.382683433;
    const z2 = 0.5411961 * tmp10b + z5;
    const z4 = 1.306562965 * tmp12b + z5;
    const z3 = tmp11b * 0.707106781;

    const z11 = tmp7 + z3;
    const z13 = tmp7 - z3;

    data[off + 5] = z13 + z2;
    data[off + 3] = z13 - z2;
    data[off + 1] = z11 + z4;
    data[off + 7] = z11 - z4;
    off += 8;
  }

  for (let i = 0; i < 8; i += 1) {
    const tmp0 = data[i] + data[i + 56];
    const tmp7 = data[i] - data[i + 56];
    const tmp1 = data[i + 8] + data[i + 48];
    const tmp6 = data[i + 8] - data[i + 48];
    const tmp2 = data[i + 16] + data[i + 40];
    const tmp5 = data[i + 16] - data[i + 40];
    const tmp3 = data[i + 24] + data[i + 32];
    const tmp4 = data[i + 24] - data[i + 32];

    const tmp10 = tmp0 + tmp3;
    const tmp13 = tmp0 - tmp3;
    const tmp11 = tmp1 + tmp2;
    const tmp12 = tmp1 - tmp2;

    data[i] = tmp10 + tmp11;
    data[i + 32] = tmp10 - tmp11;

    const z1 = (tmp12 + tmp13) * 0.707106781;
    data[i + 16] = tmp13 + z1;
    data[i + 48] = tmp13 - z1;

    const tmp10b = tmp4 + tmp5;
    const tmp11b = tmp5 + tmp6;
    const tmp12b = tmp6 + tmp7;

    const z5 = (tmp10b - tmp12b) * 0.382683433;
    const z2 = 0.5411961 * tmp10b + z5;
    const z4 = 1.306562965 * tmp12b + z5;
    const z3 = tmp11b * 0.707106781;

    const z11 = tmp7 + z3;
    const z13 = tmp7 - z3;

    data[i + 40] = z13 + z2;
    data[i + 24] = z13 - z2;
    data[i + 8] = z11 + z4;
    data[i + 56] = z11 - z4;
  }

  for (let i = 0; i < 64; i += 1) {
    const f = data[i] * fdtbl[i];
    out[ZIGZAG[i]] = f > 0 ? (f + 0.5) | 0 : (f - 0.5) | 0;
  }
}

function assertValidRgbaImage(image: RgbaBufferImage): void {
  const { width, height, data } = image;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    !(data instanceof Uint8Array) ||
    data.byteLength < width * height * 4
  ) {
    throw new RangeError(
      `Invalid RGBA image buffer (width=${String(width)}, height=${String(height)}, byteLength=${String(data?.byteLength)})`,
    );
  }
}

/**
 * Encode an 8-bit RGBA image buffer into a standard Baseline JPEG (YCbCr 4:2:0).
 */
export function encodeJPEG(image: RgbaBufferImage, quality = 82): Buffer {
  assertValidRgbaImage(image);
  const { width, height, data } = image;
  const { yTable, uvTable, fdtblY, fdtblUV } = buildQuantTables(quality);

  let buf = new Uint8Array(Math.max(4096, Math.ceil((width * height) / 2)));
  let pos = 0;

  const ensureCap = (extra: number) => {
    if (pos + extra <= buf.length) return;
    const next = new Uint8Array(Math.max(buf.length * 2, pos + extra + 4096));
    next.set(buf.subarray(0, pos));
    buf = next;
  };
  const writeByte = (b: number) => {
    ensureCap(1);
    buf[pos++] = b & 0xff;
  };
  const writeWord = (w: number) => {
    ensureCap(2);
    buf[pos++] = (w >> 8) & 0xff;
    buf[pos++] = w & 0xff;
  };

  let bitBuf = 0;
  let bitCount = 0;
  const writeBits = (val: number, len: number) => {
    bitBuf = (bitBuf << len) | val;
    bitCount += len;
    while (bitCount >= 8) {
      bitCount -= 8;
      const b = (bitBuf >>> bitCount) & 0xff;
      buf[pos++] = b;
      if (b === 0xff) {
        buf[pos++] = 0x00;
      }
    }
  };

  // SOI + APP0 (JFIF)
  writeWord(0xffd8);
  writeWord(0xffe0);
  writeWord(16);
  writeByte(0x4a); writeByte(0x46); writeByte(0x49); writeByte(0x46); writeByte(0x00);
  writeByte(1); writeByte(1); writeByte(0);
  writeWord(1); writeWord(1); writeByte(0); writeByte(0);

  // DQT
  writeWord(0xffdb);
  writeWord(132);
  writeByte(0);
  for (let i = 0; i < 64; i += 1) writeByte(yTable[i]);
  writeByte(1);
  for (let i = 0; i < 64; i += 1) writeByte(uvTable[i]);

  // SOF0 (Baseline DCT, 4:2:0)
  writeWord(0xffc0);
  writeWord(17);
  writeByte(8);
  writeWord(height);
  writeWord(width);
  writeByte(3);
  writeByte(1); writeByte(0x22); writeByte(0);
  writeByte(2); writeByte(0x11); writeByte(1);
  writeByte(3); writeByte(0x11); writeByte(1);

  // DHT
  const writeDHT = (htInfo: number, nr: readonly number[], vals: readonly number[]) => {
    writeByte(htInfo);
    for (let i = 1; i <= 16; i += 1) writeByte(nr[i]);
    for (let i = 0; i < vals.length; i += 1) writeByte(vals[i]);
  };
  writeWord(0xffc4);
  writeWord(0x01a2);
  writeDHT(0x00, STD_DC_LUM_NR, STD_DC_LUM_VAL);
  writeDHT(0x10, STD_AC_LUM_NR, STD_AC_LUM_VAL);
  writeDHT(0x01, STD_DC_CHR_NR, STD_DC_CHR_VAL);
  writeDHT(0x11, STD_AC_CHR_NR, STD_AC_CHR_VAL);

  // SOS
  writeWord(0xffda);
  writeWord(12);
  writeByte(3);
  writeByte(1); writeByte(0x00);
  writeByte(2); writeByte(0x11);
  writeByte(3); writeByte(0x11);
  writeByte(0); writeByte(0x3f); writeByte(0);

  const ydu0 = new Float64Array(64);
  const ydu1 = new Float64Array(64);
  const ydu2 = new Float64Array(64);
  const ydu3 = new Float64Array(64);
  const udu = new Float64Array(64);
  const vdu = new Float64Array(64);
  const du = new Int32Array(64);

  const processDU = (
    cdu: Float64Array,
    fdtbl: Float64Array,
    dc: number,
    htdc: { code: Uint16Array; len: Uint8Array },
    htac: { code: Uint16Array; len: Uint8Array },
  ): number => {
    // Worst-case 8x8 block (1 DC + 63 AC symbols) with 0xff byte stuffing is <= 418 bytes.
    if (pos + 512 > buf.length) {
      ensureCap(512);
    }
    fdctQuant(cdu, fdtbl, du);
    const diff = du[0] - dc;
    const nextDc = du[0];
    if (diff === 0) {
      writeBits(htdc.code[0], htdc.len[0]);
    } else {
      const idx = 32767 + diff;
      const cat = CATEGORY[idx];
      writeBits(htdc.code[cat], htdc.len[cat]);
      writeBits(BITCODE[idx], cat);
    }

    let end0pos = 63;
    while (end0pos > 0 && du[end0pos] === 0) end0pos -= 1;
    if (end0pos === 0) {
      writeBits(htac.code[0x00], htac.len[0x00]);
      return nextDc;
    }

    let i = 1;
    while (i <= end0pos) {
      const startPos = i;
      while (du[i] === 0 && i <= end0pos) i += 1;
      let nrZeroes = i - startPos;
      if (nrZeroes >= 16) {
        const lng = nrZeroes >> 4;
        for (let nrm = 0; nrm < lng; nrm += 1) {
          writeBits(htac.code[0xf0], htac.len[0xf0]);
        }
        nrZeroes &= 0x0f;
      }
      const idx = 32767 + du[i];
      const cat = CATEGORY[idx];
      const sym = (nrZeroes << 4) + cat;
      writeBits(htac.code[sym], htac.len[sym]);
      writeBits(BITCODE[idx], cat);
      i += 1;
    }
    if (end0pos !== 63) {
      writeBits(htac.code[0x00], htac.len[0x00]);
    }
    return nextDc;
  };

  const processUniformDU = (
    val: number,
    fdtbl0: number,
    dc: number,
    htdc: { code: Uint16Array; len: Uint8Array },
    htac: { code: Uint16Array; len: Uint8Array },
  ): number => {
    if (pos + 16 > buf.length) {
      ensureCap(16);
    }
    const f = val * 64 * fdtbl0;
    const nextDc = f > 0 ? (f + 0.5) | 0 : (f - 0.5) | 0;
    const diff = nextDc - dc;
    if (diff === 0) {
      writeBits(htdc.code[0], htdc.len[0]);
    } else {
      const idx = 32767 + diff;
      const cat = CATEGORY[idx];
      writeBits(htdc.code[cat], htdc.len[cat]);
      writeBits(BITCODE[idx], cat);
    }
    writeBits(htac.code[0x00], htac.len[0x00]);
    return nextDc;
  };

  let dcy = 0;
  let dcu = 0;
  let dcv = 0;
  const maxX = width - 1;
  const maxY = height - 1;
  const rowStride = width << 2;

  for (let y = 0; y < height; y += 16) {
    const fullY = y + 16 <= height;
    for (let x = 0; x < width; x += 16) {
      if (fullY && x + 16 <= width) {
        // Fast path for solid-color 16x16 MCUs (common on desktop UI backgrounds/windows):
        // produces bit-exact identical output while skipping 255 RGB->YUV ops and 6 2D DCTs.
        const baseOff = (y * width + x) << 2;
        const sr = data[baseOff];
        const sg = data[baseOff + 1];
        const sb = data[baseOff + 2];
        let isSolid = true;
        for (let row = 0; row < 16; row += 1) {
          const rOff = baseOff + row * rowStride;
          for (let col = 0; col < 64; col += 4) {
            if (
              data[rOff + col] !== sr ||
              data[rOff + col + 1] !== sg ||
              data[rOff + col + 2] !== sb
            ) {
              isSolid = false;
              break;
            }
          }
          if (!isSolid) break;
        }
        if (isSolid) {
          const yVal = (RGB_YUV[sr] + RGB_YUV[sg + 256] + RGB_YUV[sb + 512]) >> 16;
          const uVal = (RGB_YUV[sr + 768] + RGB_YUV[sg + 1024] + RGB_YUV[sb + 1280]) >> 16;
          const vVal = (RGB_YUV[sr + 1280] + RGB_YUV[sg + 1536] + RGB_YUV[sb + 1792]) >> 16;
          dcy = processUniformDU(yVal, fdtblY[0], dcy, YDC_HT, YAC_HT);
          dcy = processUniformDU(yVal, fdtblY[0], dcy, YDC_HT, YAC_HT);
          dcy = processUniformDU(yVal, fdtblY[0], dcy, YDC_HT, YAC_HT);
          dcy = processUniformDU(yVal, fdtblY[0], dcy, YDC_HT, YAC_HT);
          dcu = processUniformDU(uVal, fdtblUV[0], dcu, UVDC_HT, UVAC_HT);
          dcv = processUniformDU(vVal, fdtblUV[0], dcv, UVDC_HT, UVAC_HT);
          continue;
        }

        // Fast path for interior 16x16 MCUs without bounds clamping
        for (let qRow = 0; qRow < 2; qRow += 1) {
          const yLeft = qRow === 0 ? ydu0 : ydu2;
          const yRight = qRow === 0 ? ydu1 : ydu3;
          const baseY = y + (qRow << 3);
          const uvRowOff = qRow << 5;
          for (let halfRow = 0; halfRow < 4; halfRow += 1) {
            const r0Off = ((baseY + (halfRow << 1)) * width + x) << 2;
            const r1Off = r0Off + rowStride;
            const yOff0 = halfRow << 4;
            const yOff1 = yOff0 + 8;
            const uvBase = uvRowOff + (halfRow << 3);

            for (let bx = 0; bx < 4; bx += 1) {
              const c0 = r0Off + (bx << 3);
              const c1 = r1Off + (bx << 3);
              const r00 = data[c0];
              const g00 = data[c0 + 1];
              const b00 = data[c0 + 2];
              const r01 = data[c0 + 4];
              const g01 = data[c0 + 5];
              const b01 = data[c0 + 6];
              const r10 = data[c1];
              const g10 = data[c1 + 1];
              const b10 = data[c1 + 2];
              const r11 = data[c1 + 4];
              const g11 = data[c1 + 5];
              const b11 = data[c1 + 6];

              const lx = bx << 1;
              yLeft[yOff0 + lx] = (RGB_YUV[r00] + RGB_YUV[g00 + 256] + RGB_YUV[b00 + 512]) >> 16;
              yLeft[yOff0 + lx + 1] = (RGB_YUV[r01] + RGB_YUV[g01 + 256] + RGB_YUV[b01 + 512]) >> 16;
              yLeft[yOff1 + lx] = (RGB_YUV[r10] + RGB_YUV[g10 + 256] + RGB_YUV[b10 + 512]) >> 16;
              yLeft[yOff1 + lx + 1] = (RGB_YUV[r11] + RGB_YUV[g11 + 256] + RGB_YUV[b11 + 512]) >> 16;

              const rAvg = (r00 + r01 + r10 + r11 + 2) >> 2;
              const gAvg = (g00 + g01 + g10 + g11 + 2) >> 2;
              const bAvg = (b00 + b01 + b10 + b11 + 2) >> 2;
              udu[uvBase + bx] = (RGB_YUV[rAvg + 768] + RGB_YUV[gAvg + 1024] + RGB_YUV[bAvg + 1280]) >> 16;
              vdu[uvBase + bx] = (RGB_YUV[rAvg + 1280] + RGB_YUV[gAvg + 1536] + RGB_YUV[bAvg + 1792]) >> 16;
            }

            for (let bx = 0; bx < 4; bx += 1) {
              const c0 = r0Off + 32 + (bx << 3);
              const c1 = r1Off + 32 + (bx << 3);
              const r00 = data[c0];
              const g00 = data[c0 + 1];
              const b00 = data[c0 + 2];
              const r01 = data[c0 + 4];
              const g01 = data[c0 + 5];
              const b01 = data[c0 + 6];
              const r10 = data[c1];
              const g10 = data[c1 + 1];
              const b10 = data[c1 + 2];
              const r11 = data[c1 + 4];
              const g11 = data[c1 + 5];
              const b11 = data[c1 + 6];

              const lx = bx << 1;
              yRight[yOff0 + lx] = (RGB_YUV[r00] + RGB_YUV[g00 + 256] + RGB_YUV[b00 + 512]) >> 16;
              yRight[yOff0 + lx + 1] = (RGB_YUV[r01] + RGB_YUV[g01 + 256] + RGB_YUV[b01 + 512]) >> 16;
              yRight[yOff1 + lx] = (RGB_YUV[r10] + RGB_YUV[g10 + 256] + RGB_YUV[b10 + 512]) >> 16;
              yRight[yOff1 + lx + 1] = (RGB_YUV[r11] + RGB_YUV[g11 + 256] + RGB_YUV[b11 + 512]) >> 16;

              const rAvg = (r00 + r01 + r10 + r11 + 2) >> 2;
              const gAvg = (g00 + g01 + g10 + g11 + 2) >> 2;
              const bAvg = (b00 + b01 + b10 + b11 + 2) >> 2;
              udu[uvBase + 4 + bx] = (RGB_YUV[rAvg + 768] + RGB_YUV[gAvg + 1024] + RGB_YUV[bAvg + 1280]) >> 16;
              vdu[uvBase + 4 + bx] = (RGB_YUV[rAvg + 1280] + RGB_YUV[gAvg + 1536] + RGB_YUV[bAvg + 1792]) >> 16;
            }
          }
        }
      } else {
        // Edge-clamped path for partial MCUs (non-multiples of 16)
        for (let by = 0; by < 8; by += 1) {
          const sy0Raw = y + (by << 1);
          const sy0 = sy0Raw > maxY ? maxY : sy0Raw;
          const sy1 = sy0Raw + 1 > maxY ? maxY : sy0Raw + 1;
          const row0 = sy0 * width;
          const row1 = sy1 * width;
          const isBottom = by >= 4;
          const yOff0 = (isBottom ? by - 4 : by) << 4;
          const yOff1 = yOff0 + 8;
          const uvBase = by << 3;

          for (let bx = 0; bx < 8; bx += 1) {
            const sx0Raw = x + (bx << 1);
            const sx0 = sx0Raw > maxX ? maxX : sx0Raw;
            const sx1 = sx0Raw + 1 > maxX ? maxX : sx0Raw + 1;
            const i00 = (row0 + sx0) << 2;
            const i01 = (row0 + sx1) << 2;
            const i10 = (row1 + sx0) << 2;
            const i11 = (row1 + sx1) << 2;

            const r00 = data[i00];
            const g00 = data[i00 + 1];
            const b00 = data[i00 + 2];
            const r01 = data[i01];
            const g01 = data[i01 + 1];
            const b01 = data[i01 + 2];
            const r10 = data[i10];
            const g10 = data[i10 + 1];
            const b10 = data[i10 + 2];
            const r11 = data[i11];
            const g11 = data[i11 + 1];
            const b11 = data[i11 + 2];

            const isRight = bx >= 4;
            const yTarget = isBottom ? (isRight ? ydu3 : ydu2) : isRight ? ydu1 : ydu0;
            const lx = (isRight ? bx - 4 : bx) << 1;
            yTarget[yOff0 + lx] = (RGB_YUV[r00] + RGB_YUV[g00 + 256] + RGB_YUV[b00 + 512]) >> 16;
            yTarget[yOff0 + lx + 1] = (RGB_YUV[r01] + RGB_YUV[g01 + 256] + RGB_YUV[b01 + 512]) >> 16;
            yTarget[yOff1 + lx] = (RGB_YUV[r10] + RGB_YUV[g10 + 256] + RGB_YUV[b10 + 512]) >> 16;
            yTarget[yOff1 + lx + 1] = (RGB_YUV[r11] + RGB_YUV[g11 + 256] + RGB_YUV[b11 + 512]) >> 16;

            const rAvg = (r00 + r01 + r10 + r11 + 2) >> 2;
            const gAvg = (g00 + g01 + g10 + g11 + 2) >> 2;
            const bAvg = (b00 + b01 + b10 + b11 + 2) >> 2;
            udu[uvBase + bx] = (RGB_YUV[rAvg + 768] + RGB_YUV[gAvg + 1024] + RGB_YUV[bAvg + 1280]) >> 16;
            vdu[uvBase + bx] = (RGB_YUV[rAvg + 1280] + RGB_YUV[gAvg + 1536] + RGB_YUV[bAvg + 1792]) >> 16;
          }
        }
      }

      dcy = processDU(ydu0, fdtblY, dcy, YDC_HT, YAC_HT);
      dcy = processDU(ydu1, fdtblY, dcy, YDC_HT, YAC_HT);
      dcy = processDU(ydu2, fdtblY, dcy, YDC_HT, YAC_HT);
      dcy = processDU(ydu3, fdtblY, dcy, YDC_HT, YAC_HT);
      dcu = processDU(udu, fdtblUV, dcu, UVDC_HT, UVAC_HT);
      dcv = processDU(vdu, fdtblUV, dcv, UVDC_HT, UVAC_HT);
    }
  }

  // Pad remaining bits to byte boundary with 1s
  if (bitCount > 0) {
    ensureCap(2);
    const padBits = 8 - bitCount;
    writeBits((1 << padBits) - 1, padBits);
  }

  // EOI
  writeWord(0xffd9);
  const exact = buf.slice(0, pos);
  return Buffer.from(exact.buffer, 0, pos);
}

interface SerializedJpegLumaBlockGrid {
  width: number;
  height: number;
  blockCols: number;
  blockRows: number;
  luma: ArrayBuffer;
  cb: ArrayBuffer;
  cr: ArrayBuffer;
  acEnergy: ArrayBuffer;
}

interface JpegWorkerReply {
  id: number;
  ok: boolean;
  kind?: 'encode' | 'decodeLumaGrid';
  buffer?: ArrayBuffer;
  grid?: SerializedJpegLumaBlockGrid | null;
  error?: string;
}

type JpegWorkerResult =
  | { kind: 'encode'; buffer: Buffer }
  | { kind: 'decodeLumaGrid'; grid: JpegLumaBlockGrid | null };

const jpegWorkerPool = createSingletonWorkerPool<JpegWorkerReply, JpegWorkerResult>({
  label: 'JPEG',
  scriptName: 'jpeg-worker.js',
  parseReply: (msg) => {
    if (msg.kind === 'decodeLumaGrid') {
      if (msg.grid === null) {
        return { kind: 'decodeLumaGrid', grid: null };
      }
      if (
        msg.grid &&
        msg.grid.luma instanceof ArrayBuffer &&
        msg.grid.cb instanceof ArrayBuffer &&
        msg.grid.cr instanceof ArrayBuffer &&
        msg.grid.acEnergy instanceof ArrayBuffer
      ) {
        return {
          kind: 'decodeLumaGrid',
          grid: {
            width: msg.grid.width,
            height: msg.grid.height,
            blockCols: msg.grid.blockCols,
            blockRows: msg.grid.blockRows,
            luma: new Uint8Array(msg.grid.luma),
            cb: new Uint8Array(msg.grid.cb),
            cr: new Uint8Array(msg.grid.cr),
            acEnergy: new Uint16Array(msg.grid.acEnergy),
          },
        };
      }
      return null;
    }
    return msg.buffer ? { kind: 'encode', buffer: Buffer.from(msg.buffer) } : null;
  },
});

export function shutdownJpegWorker(): void {
  jpegWorkerPool.shutdown();
}

interface EncodeJpegAsyncOptions {
  /**
   * When true, transfers `image.data.buffer` directly to the worker thread without copying
   * whenever `image.data` spans the entire underlying `ArrayBuffer`. This detaches
   * `image.data.buffer` on the caller side.
   */
  transferBuffer?: boolean;
}

/**
 * Off-main-thread JPEG encoding via a lazily-spawned Node `worker_threads` worker so
 * RGBA->JPEG compression never stalls the 120 FPS Wayland DisplayMux event loop.
 * Transparently falls back to synchronous `encodeJPEG` if the compiled worker script is
 * unavailable (unless `transferBuffer: true` already detached `image.data.buffer` mid-flight).
 */
export async function encodeJPEGAsync(
  image: RgbaBufferImage,
  quality = 82,
  options?: EncodeJpegAsyncOptions,
): Promise<Buffer> {
  assertValidRgbaImage(image);
  // Very small crops (< 64x64) finish in < 1ms synchronously; skip thread hop overhead.
  if (image.width * image.height < 4096) {
    return encodeJPEG(image, quality);
  }
  const canTransferDirect =
    options?.transferBuffer === true &&
    image.data.byteOffset === 0 &&
    image.data.byteLength === image.data.buffer.byteLength;
  try {
    const result = await jpegWorkerPool.run((id) => {
      const buffer = canTransferDirect
        ? image.data.buffer
        : copyToTransferableBuffer(image.data);
      return {
        message: {
          id,
          action: 'encode',
          width: image.width,
          height: image.height,
          quality,
          buffer,
        },
        transferList: [buffer],
      };
    });
    if (result.kind !== 'encode') {
      throw new Error('Unexpected JPEG worker reply kind');
    }
    return result.buffer;
  } catch (err) {
    if (image.data.byteLength < image.width * image.height * 4) {
      throw err;
    }
    return encodeJPEG(image, quality);
  }
}

/**
 * Off-main-thread JPEG 8x8 luma/chroma/AC block grid decoding via `jpegWorkerPool`.
 * Transfers the JPEG bytes and resulting typed arrays (`luma`, `cb`, `cr`, `acEnergy`)
 * without main-thread Huffman decoding, falling back safely to synchronous
 * `decodeJpegLumaBlockGrid` if the compiled worker script is unavailable.
 */
export async function decodeJpegLumaBlockGridAsync(
  jpeg: Uint8Array,
): Promise<JpegLumaBlockGrid | null> {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return null;
  }
  try {
    const result = await jpegWorkerPool.run((id) => {
      const buffer = copyToTransferableBuffer(jpeg);
      return {
        message: {
          id,
          action: 'decodeLumaGrid',
          buffer,
        },
        transferList: [buffer],
      };
    });
    if (result.kind !== 'decodeLumaGrid') {
      return decodeJpegLumaBlockGrid(jpeg);
    }
    return result.grid;
  } catch {
    return decodeJpegLumaBlockGrid(jpeg);
  }
}

export interface JpegLumaBlockGrid {
  readonly width: number;
  readonly height: number;
  readonly blockCols: number;
  readonly blockRows: number;
  /** Dequantized 8x8 block mean luminance in [0, 255]. */
  readonly luma: Uint8Array;
  /** Dequantized per-block mean Cb chrominance in [0, 255] (128 for grayscale). */
  readonly cb: Uint8Array;
  /** Dequantized per-block mean Cr chrominance in [0, 255] (128 for grayscale). */
  readonly cr: Uint8Array;
  /**
   * Quality-invariant dequantized low/mid-frequency L1 AC energy signature (`k = 1..20`, scaled by `>> 4`)
   * so iso-luminant pattern changes are caught while cross-quality re-encoding stays stable.
   */
  readonly acEnergy: Uint16Array;
}

interface JpegDecodeHuffmanTable {
  readonly minCode: Int32Array;
  readonly maxCode: Int32Array;
  readonly valPtr: Int32Array;
  readonly values: Uint8Array;
}

function buildDecodeHuffmanTable(
  counts16: ArrayLike<number>,
  values: ArrayLike<number>,
): JpegDecodeHuffmanTable | null {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17);
  const valPtr = new Int32Array(17);
  maxCode.fill(-1);
  let code = 0;
  let ptr = 0;
  for (let len = 1; len <= 16; len += 1) {
    const n = counts16[len - 1] ?? 0;
    if (n < 0 || ptr + n > values.length) return null;
    if (n > 0) {
      valPtr[len] = ptr;
      minCode[len] = code;
      code += n;
      if (code > 1 << len) return null;
      maxCode[len] = code - 1;
      ptr += n;
    }
    code <<= 1;
  }
  const vals = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    vals[i] = (values[i] ?? 0) & 0xff;
  }
  return { minCode, maxCode, valPtr, values: vals };
}

function buildDefaultQuantZigzag(stdTable: readonly number[]): Uint16Array {
  const out = new Uint16Array(64);
  for (let i = 0; i < 64; i += 1) {
    out[ZIGZAG[i]!] = Math.max(1, stdTable[i]!);
  }
  return out;
}

const DEFAULT_QUANT_Y_ZIGZAG = buildDefaultQuantZigzag(STD_Y_QUANT);
const DEFAULT_QUANT_UV_ZIGZAG = buildDefaultQuantZigzag(STD_UV_QUANT);

const DEFAULT_DECODE_DC_TABLES: ReadonlyArray<JpegDecodeHuffmanTable> = [
  buildDecodeHuffmanTable(STD_DC_LUM_NR.slice(1, 17), STD_DC_LUM_VAL)!,
  buildDecodeHuffmanTable(STD_DC_CHR_NR.slice(1, 17), STD_DC_CHR_VAL)!,
];

const DEFAULT_DECODE_AC_TABLES: ReadonlyArray<JpegDecodeHuffmanTable> = [
  buildDecodeHuffmanTable(STD_AC_LUM_NR.slice(1, 17), STD_AC_LUM_VAL)!,
  buildDecodeHuffmanTable(STD_AC_CHR_NR.slice(1, 17), STD_AC_CHR_VAL)!,
];

/**
 * Decodes the 8x8 DCT block grid (dequantized Y/Cb/Cr DC means + quality-invariant dequantized
 * low/mid-frequency Y AC L1 energy) directly from a real Baseline (`SOF0`/`SOF1`) or Progressive
 * (`SOF2` DC-first) JPEG buffer.
 *
 * Because DCT coefficients are strictly block-local, a 1-pixel blinking cursor only affects the
 * single MCU containing it — completely immune to downstream Huffman scan-byte shifting.
 */
export function decodeJpegLumaBlockGrid(jpeg: Uint8Array): JpegLumaBlockGrid | null {
  const len = jpeg.length;
  if (len < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return null;
  }

  const quantTables: Uint16Array[] = [
    new Uint16Array(DEFAULT_QUANT_Y_ZIGZAG),
    new Uint16Array(DEFAULT_QUANT_UV_ZIGZAG),
    new Uint16Array(DEFAULT_QUANT_UV_ZIGZAG),
    new Uint16Array(DEFAULT_QUANT_UV_ZIGZAG),
  ];
  const dcTables: Array<JpegDecodeHuffmanTable | undefined> = [
    DEFAULT_DECODE_DC_TABLES[0],
    DEFAULT_DECODE_DC_TABLES[1],
    undefined,
    undefined,
  ];
  const acTables: Array<JpegDecodeHuffmanTable | undefined> = [
    DEFAULT_DECODE_AC_TABLES[0],
    DEFAULT_DECODE_AC_TABLES[1],
    undefined,
    undefined,
  ];

  let width = 0;
  let height = 0;
  let isProgressive = false;
  let restartInterval = 0;
  let maxH = 1;
  let maxV = 1;
  interface SofComponent {
    id: number;
    h: number;
    v: number;
    qtId: number;
  }
  let sofComponents: SofComponent[] = [];

  let pos = 2;
  while (pos < len) {
    while (pos < len && jpeg[pos] !== 0xff) {
      pos += 1;
    }
    while (pos < len && jpeg[pos] === 0xff) {
      pos += 1;
    }
    if (pos >= len) return null;
    const marker = jpeg[pos++]!;
    if (marker === 0x00 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9) {
      return null;
    }
    if (pos + 2 > len) return null;
    const segLen = (jpeg[pos]! << 8) | jpeg[pos + 1]!;
    if (segLen < 2 || pos + segLen > len) return null;
    const segStart = pos + 2;
    const segEnd = pos + segLen;
    pos = segEnd;

    if (marker === 0xdb) {
      // DQT
      let p = segStart;
      while (p < segEnd) {
        const pqTq = jpeg[p++]!;
        const pq = pqTq >> 4;
        const tq = pqTq & 0x0f;
        if ((pq !== 0 && pq !== 1) || tq > 3) return null;
        const elemSize = pq === 0 ? 1 : 2;
        if (p + 64 * elemSize > segEnd) return null;
        const qt = quantTables[tq]!;
        for (let i = 0; i < 64; i += 1) {
          const qVal = pq === 0 ? jpeg[p + i]! : (jpeg[p + i * 2]! << 8) | jpeg[p + i * 2 + 1]!;
          qt[i] = Math.max(1, qVal);
        }
        p += 64 * elemSize;
      }
    } else if (marker === 0xdd) {
      // DRI
      if (segEnd - segStart < 2) return null;
      restartInterval = (jpeg[segStart]! << 8) | jpeg[segStart + 1]!;
    } else if (marker === 0xc4) {
      // DHT
      let p = segStart;
      while (p < segEnd) {
        if (p + 17 > segEnd) return null;
        const tcTh = jpeg[p++]!;
        const tc = tcTh >> 4;
        const th = tcTh & 0x0f;
        if ((tc !== 0 && tc !== 1) || th > 3) return null;
        const counts = jpeg.subarray(p, p + 16);
        p += 16;
        let symTotal = 0;
        for (let i = 0; i < 16; i += 1) {
          symTotal += counts[i]!;
        }
        if (symTotal > 256 || p + symTotal > segEnd) return null;
        const vals = jpeg.subarray(p, p + symTotal);
        p += symTotal;
        const table = buildDecodeHuffmanTable(counts, vals);
        if (!table) return null;
        if (tc === 0) dcTables[th] = table;
        else acTables[th] = table;
      }
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      // SOF0 (Baseline), SOF1 (Extended Sequential), SOF2 (Progressive)
      if (segEnd - segStart < 6) return null;
      const precision = jpeg[segStart]!;
      if (precision !== 8) return null;
      height = (jpeg[segStart + 1]! << 8) | jpeg[segStart + 2]!;
      width = (jpeg[segStart + 3]! << 8) | jpeg[segStart + 4]!;
      const numComp = jpeg[segStart + 5]!;
      if (
        width <= 0 ||
        height <= 0 ||
        width > 8192 ||
        height > 8192 ||
        numComp <= 0 ||
        numComp > 4 ||
        segStart + 6 + numComp * 3 > segEnd
      ) {
        return null;
      }
      isProgressive = marker === 0xc2;
      maxH = 1;
      maxV = 1;
      sofComponents = [];
      const seenCompIds = new Set<number>();
      let p = segStart + 6;
      for (let i = 0; i < numComp; i += 1) {
        const id = jpeg[p]!;
        const hv = jpeg[p + 1]!;
        const h = hv >> 4;
        const v = hv & 0x0f;
        const qtId = jpeg[p + 2]!;
        p += 3;
        if (h <= 0 || v <= 0 || h > 4 || v > 4 || qtId > 3 || seenCompIds.has(id)) return null;
        seenCompIds.add(id);
        if (h > maxH) maxH = h;
        if (v > maxV) maxV = v;
        sofComponents.push({ id, h, v, qtId });
      }
      // Require Y component to be sampled at full MCU grid resolution (all standard 4:4:4/4:2:2/4:2:0/gray)
      if (sofComponents[0]!.h !== maxH || sofComponents[0]!.v !== maxV) {
        return null;
      }
    } else if (marker === 0xda) {
      // SOS: decode entropy-coded scan
      if (width <= 0 || height <= 0 || sofComponents.length === 0) return null;
      if (segEnd - segStart < 4) return null;
      const ns = jpeg[segStart]!;
      if (ns <= 0 || ns > 4 || segStart + 1 + ns * 2 + 3 > segEnd) return null;
      interface ScanComp {
        sof: SofComponent;
        td: number;
        ta: number;
        dcPred: number;
        channel: 0 | 1 | 2 | -1; // 0=Y, 1=Cb, 2=Cr, -1=other
      }
      const yComp = sofComponents[0]!;
      const cbComp = sofComponents.length >= 3 ? sofComponents[1]! : null;
      const crComp = sofComponents.length >= 3 ? sofComponents[2]! : null;
      const scanComps: ScanComp[] = [];
      const seenScanIds = new Set<number>();
      let p = segStart + 1;
      let includesY = false;
      for (let i = 0; i < ns; i += 1) {
        const cs = jpeg[p]!;
        const tdTa = jpeg[p + 1]!;
        p += 2;
        if (seenScanIds.has(cs)) return null;
        seenScanIds.add(cs);
        const sof = sofComponents.find((c) => c.id === cs);
        if (!sof) return null;
        const td = tdTa >> 4;
        const ta = tdTa & 0x0f;
        if (td > 3 || ta > 3) return null;
        const channel: 0 | 1 | 2 | -1 =
          sof.id === yComp.id
            ? 0
            : cbComp && sof.id === cbComp.id
              ? 1
              : crComp && sof.id === crComp.id
                ? 2
                : -1;
        if (channel === 0) includesY = true;
        scanComps.push({ sof, td, ta, dcPred: 0, channel });
      }
      const ss = jpeg[p]!;
      const se = jpeg[p + 1]!;
      const ahAl = jpeg[p + 2]!;
      const ah = ahAl >> 4;
      const al = ahAl & 0x0f;

      if (!includesY) {
        // Non-Y scan (e.g., progressive chroma scan); skip entropy bytes to next marker
        while (pos < len) {
          if (jpeg[pos] === 0xff) {
            const nxt = jpeg[pos + 1];
            if (nxt !== undefined && nxt !== 0x00 && nxt !== 0xff && (nxt < 0xd0 || nxt > 0xd7)) {
              break;
            }
          }
          pos += 1;
        }
        continue;
      }
      if (isProgressive && (ss !== 0 || se !== 0 || ah !== 0)) {
        return null;
      }

      const blockCols = Math.ceil(width / 8);
      const blockRows = Math.ceil(height / 8);
      const totalBlocks = blockCols * blockRows;
      if (totalBlocks <= 0 || totalBlocks > 1_048_576) return null;

      const luma = new Uint8Array(totalBlocks);
      const cb = new Uint8Array(totalBlocks);
      const cr = new Uint8Array(totalBlocks);
      cb.fill(128);
      cr.fill(128);
      const acEnergy = new Uint16Array(totalBlocks);
      const yQuant = quantTables[yComp.qtId]!;
      const yQuantDc = yQuant[0] ?? 16;
      const cbQuantDc = cbComp ? (quantTables[cbComp.qtId]![0] ?? 17) : 17;
      const crQuantDc = crComp ? (quantTables[crComp.qtId]![0] ?? 17) : 17;
      const decodeAc = !isProgressive && se > 0;
      const AC_BAND_MAX_K = 20;

      let scanPos = pos;
      let bitBuf = 0;
      let bitCount = 0;
      let markerHit = 0;
      let expectedRst = 0;

      const readScanByte = (): number => {
        if (markerHit !== 0 || scanPos >= len) return -1;
        const b = jpeg[scanPos++]!;
        if (b !== 0xff) return b;
        while (scanPos < len && jpeg[scanPos] === 0xff) {
          scanPos += 1;
        }
        if (scanPos >= len) {
          markerHit = 0xd9;
          return -1;
        }
        const next = jpeg[scanPos++]!;
        if (next === 0x00) return 0xff;
        markerHit = next;
        return -1;
      };

      const readBit = (): number => {
        if (bitCount === 0) {
          const b = readScanByte();
          if (b < 0) return -1;
          bitBuf = b;
          bitCount = 8;
        }
        bitCount -= 1;
        return (bitBuf >> bitCount) & 1;
      };

      const readBits = (n: number): number => {
        let val = 0;
        let remaining = n;
        while (remaining > 0) {
          if (bitCount === 0) {
            const b = readScanByte();
            if (b < 0) return -1;
            bitBuf = b;
            bitCount = 8;
          }
          const take = remaining < bitCount ? remaining : bitCount;
          bitCount -= take;
          val = (val << take) | ((bitBuf >> bitCount) & ((1 << take) - 1));
          remaining -= take;
        }
        return val;
      };

      const decodeSym = (table: JpegDecodeHuffmanTable): number => {
        let code = 0;
        for (let bitLen = 1; bitLen <= 16; bitLen += 1) {
          const bit = readBit();
          if (bit < 0) return -1;
          code = (code << 1) | bit;
          if (code <= table.maxCode[bitLen]!) {
            const idx = table.valPtr[bitLen]! + (code - table.minCode[bitLen]!);
            return table.values[idx] ?? -1;
          }
        }
        return -1;
      };

      const extendSign = (bits: number, bitsLen: number): number => {
        if (bitsLen === 0) return 0;
        const half = 1 << (bitsLen - 1);
        return bits < half ? bits - ((1 << bitsLen) - 1) : bits;
      };

      const consumeRestart = (): boolean => {
        bitBuf = 0;
        bitCount = 0;
        const wantMarker = 0xd0 + expectedRst;
        if (markerHit !== 0) {
          if (markerHit !== wantMarker) return false;
          markerHit = 0;
          expectedRst = (expectedRst + 1) & 7;
          return true;
        }
        if (scanPos >= len || jpeg[scanPos] !== 0xff) {
          return false;
        }
        while (scanPos < len && jpeg[scanPos] === 0xff) {
          scanPos += 1;
        }
        if (scanPos >= len || jpeg[scanPos] !== wantMarker) {
          return false;
        }
        scanPos += 1;
        expectedRst = (expectedRst + 1) & 7;
        return true;
      };

      const interleaved = scanComps.length > 1;
      const mcuCols = interleaved ? Math.ceil(width / (maxH * 8)) : blockCols;
      const mcuRows = interleaved ? Math.ceil(height / (maxV * 8)) : blockRows;
      let mcuCount = 0;

      for (let mr = 0; mr < mcuRows; mr += 1) {
        for (let mc = 0; mc < mcuCols; mc += 1) {
          if (restartInterval > 0 && mcuCount > 0 && mcuCount % restartInterval === 0) {
            if (!consumeRestart()) return null;
            for (const comp of scanComps) {
              comp.dcPred = 0;
            }
          }
          mcuCount += 1;

          for (const comp of scanComps) {
            const dcTable = dcTables[comp.td];
            const acTable = decodeAc ? acTables[comp.ta] : undefined;
            if (!dcTable || (decodeAc && !acTable)) return null;

            const vCount = interleaved ? comp.sof.v : 1;
            const hCount = interleaved ? comp.sof.h : 1;
            for (let bv = 0; bv < vCount; bv += 1) {
              for (let bh = 0; bh < hCount; bh += 1) {
                const dcCat = decodeSym(dcTable);
                if (dcCat < 0 || dcCat > 15) return null;
                let diff = 0;
                if (dcCat > 0) {
                  const rawBits = readBits(dcCat);
                  if (rawBits < 0) return null;
                  diff = extendSign(rawBits, dcCat);
                }
                comp.dcPred += diff;

                let dequantAcSum = 0;
                if (decodeAc && acTable) {
                  let k = 1;
                  while (k < 64) {
                    const rs = decodeSym(acTable);
                    if (rs < 0) return null;
                    const run = rs >> 4;
                    const size = rs & 0x0f;
                    if (size === 0) {
                      if (run === 15) {
                        k += 16;
                      } else {
                        break;
                      }
                    } else {
                      k += run;
                      if (k >= 64) return null;
                      const acBits = readBits(size);
                      if (acBits < 0) return null;
                      if (comp.channel === 0 && k <= AC_BAND_MAX_K) {
                        const acVal = extendSign(acBits, size);
                        const mag = acVal < 0 ? -acVal : acVal;
                        dequantAcSum += mag * yQuant[k]!;
                      }
                      k += 1;
                    }
                  }
                }

                if (comp.channel === 0) {
                  const row = mr * vCount + bv;
                  const col = mc * hCount + bh;
                  if (row < blockRows && col < blockCols) {
                    const idx = row * blockCols + col;
                    const dcVal = isProgressive ? comp.dcPred << al : comp.dcPred;
                    const meanY = Math.round((dcVal * yQuantDc) / 8 + 128);
                    luma[idx] = meanY < 0 ? 0 : meanY > 255 ? 255 : meanY;
                    const scaledAc = dequantAcSum >> 4;
                    acEnergy[idx] = scaledAc > 65535 ? 65535 : scaledAc;
                  }
                } else if (interleaved && (comp.channel === 1 || comp.channel === 2)) {
                  const dcVal = isProgressive ? comp.dcPred << al : comp.dcPred;
                  const cQuantDc = comp.channel === 1 ? cbQuantDc : crQuantDc;
                  const meanC = Math.round((dcVal * cQuantDc) / 8 + 128);
                  const clampedC = meanC < 0 ? 0 : meanC > 255 ? 255 : meanC;
                  const targetPlane = comp.channel === 1 ? cb : cr;
                  const scaleH = Math.max(1, Math.floor(maxH / hCount));
                  const scaleV = Math.max(1, Math.floor(maxV / vCount));
                  const baseRow = (mr * vCount + bv) * scaleV;
                  const baseCol = (mc * hCount + bh) * scaleH;
                  for (let dy = 0; dy < scaleV; dy += 1) {
                    const r = baseRow + dy;
                    if (r >= blockRows) break;
                    const rowOff = r * blockCols;
                    for (let dx = 0; dx < scaleH; dx += 1) {
                      const c = baseCol + dx;
                      if (c >= blockCols) break;
                      targetPlane[rowOff + c] = clampedC;
                    }
                  }
                }
              }
            }
          }
        }
      }

      return {
        width,
        height,
        blockCols,
        blockRows,
        luma,
        cb,
        cr,
        acEnergy,
      };
    }
  }

  return null;
}

/**
 * Computes the fraction `[0, 1]` of decoded 8x8 blocks that changed materially (in luminance,
 * chrominance, or dequantized low/mid-frequency AC energy) between two JPEG frames.
 * Resilient to Huffman scan-byte shifting caused by 1-pixel blinking cursors and quality changes.
 */
export function computeLumaBlockGridChangeRatio(
  prev: JpegLumaBlockGrid,
  next: JpegLumaBlockGrid,
  options?: {
    lumaDeltaThreshold?: number;
    chromaDeltaThreshold?: number;
    acDeltaThreshold?: number;
  },
): number {
  if (
    prev.blockCols !== next.blockCols ||
    prev.blockRows !== next.blockRows ||
    prev.luma.length === 0 ||
    prev.luma.length !== next.luma.length
  ) {
    return 1;
  }
  const lumaThresh = options?.lumaDeltaThreshold ?? 3;
  const chromaThresh = options?.chromaDeltaThreshold ?? 8;
  const acThresh = options?.acDeltaThreshold ?? 24;
  const total = prev.luma.length;
  let changed = 0;
  for (let i = 0; i < total; i += 1) {
    const dLuma = Math.abs(prev.luma[i]! - next.luma[i]!);
    if (dLuma > lumaThresh) {
      changed += 1;
      continue;
    }
    const dCb = Math.abs((prev.cb[i] ?? 128) - (next.cb[i] ?? 128));
    const dCr = Math.abs((prev.cr[i] ?? 128) - (next.cr[i] ?? 128));
    if (dCb > chromaThresh || dCr > chromaThresh) {
      changed += 1;
      continue;
    }
    const pAc = prev.acEnergy[i]!;
    const nAc = next.acEnergy[i]!;
    const dAc = Math.abs(pAc - nAc);
    const adaptiveAcThresh = Math.max(acThresh, Math.round(Math.max(pAc, nAc) * 0.35));
    if (dAc > adaptiveAcThresh) {
      changed += 1;
    }
  }
  return changed / total;
}
