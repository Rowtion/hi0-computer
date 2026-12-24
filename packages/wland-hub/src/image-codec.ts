import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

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
  0, 1, 5, 6, 14, 15, 27, 28, 2, 4, 7, 13, 16, 26, 29, 42, 3, 8, 12, 17, 25, 30, 41, 43, 9, 11, 18,
  24, 31, 40, 44, 53, 10, 19, 23, 32, 39, 45, 52, 54, 20, 22, 33, 38, 46, 51, 55, 60, 21, 34, 37,
  47, 50, 56, 59, 61, 35, 36, 48, 49, 57, 58, 62, 63,
]);

// Standard Annex K luminance & chrominance quantization tables
const STD_Y_QUANT = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113,
  92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

const STD_UV_QUANT = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];

const AAN_SCALE = [
  1.0, 1.387039845, 1.306562965, 1.175875602, 1.0, 0.785694958, 0.5411961, 0.275899379,
];

const STD_DC_LUM_NR = [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const STD_DC_LUM_VAL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const STD_AC_LUM_NR = [0, 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const STD_AC_LUM_VAL = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

const STD_DC_CHR_NR = [0, 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const STD_DC_CHR_VAL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const STD_AC_CHR_NR = [0, 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
const STD_AC_CHR_VAL = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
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
    RGB_YUV[i + 512] = 7471 * i + 0x8000;
    RGB_YUV[i + 768] = -11059 * i;
    RGB_YUV[i + 1024] = -21709 * i;
    RGB_YUV[i + 1280] = 32768 * i + 0x807fff;
    RGB_YUV[i + 1536] = -27439 * i;
    RGB_YUV[i + 1792] = -5329 * i;
  }
}

function buildQuantTables(quality: number) {
  const q = Math.max(1, Math.min(100, Math.round(quality)));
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
  return { yTable, uvTable, fdtblY, fdtblUV };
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
    out[ZIGZAG[i]] = f > 0 ? Math.floor(f + 0.5) : Math.ceil(f - 0.5);
  }
}

/**
 * Encode an 8-bit RGBA image buffer into a standard Baseline JPEG (YCbCr 4:4:4).
 */
export function encodeJPEG(image: RgbaBufferImage, quality = 82): Buffer {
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

  let bytenew = 0;
  let bytepos = 7;
  const writeBits = (val: number, len: number) => {
    let posval = len - 1;
    while (posval >= 0) {
      if (val & (1 << posval)) {
        bytenew |= 1 << bytepos;
      }
      posval -= 1;
      bytepos -= 1;
      if (bytepos < 0) {
        if (bytenew === 0xff) {
          writeByte(0xff);
          writeByte(0x00);
        } else {
          writeByte(bytenew);
        }
        bytepos = 7;
        bytenew = 0;
      }
    }
  };

  // SOI + APP0 (JFIF)
  writeWord(0xffd8);
  writeWord(0xffe0);
  writeWord(16);
  writeByte(0x4a);
  writeByte(0x46);
  writeByte(0x49);
  writeByte(0x46);
  writeByte(0x00);
  writeByte(1);
  writeByte(1);
  writeByte(0);
  writeWord(1);
  writeWord(1);
  writeByte(0);
  writeByte(0);

  // DQT
  writeWord(0xffdb);
  writeWord(132);
  writeByte(0);
  for (let i = 0; i < 64; i += 1) writeByte(yTable[i]);
  writeByte(1);
  for (let i = 0; i < 64; i += 1) writeByte(uvTable[i]);

  // SOF0 (Baseline DCT, 4:4:4)
  writeWord(0xffc0);
  writeWord(17);
  writeByte(8);
  writeWord(height);
  writeWord(width);
  writeByte(3);
  writeByte(1);
  writeByte(0x11);
  writeByte(0);
  writeByte(2);
  writeByte(0x11);
  writeByte(1);
  writeByte(3);
  writeByte(0x11);
  writeByte(1);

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
  writeByte(1);
  writeByte(0x00);
  writeByte(2);
  writeByte(0x11);
  writeByte(3);
  writeByte(0x11);
  writeByte(0);
  writeByte(0x3f);
  writeByte(0);

  const ydu = new Float64Array(64);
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

  let dcy = 0;
  let dcu = 0;
  let dcv = 0;
  const maxX = width - 1;
  const maxY = height - 1;

  for (let y = 0; y < height; y += 8) {
    for (let x = 0; x < width; x += 8) {
      let p = 0;
      for (let row = 0; row < 8; row += 1) {
        const sy = y + row > maxY ? maxY : y + row;
        const rowOff = sy * width;
        for (let col = 0; col < 8; col += 1) {
          const sx = x + col > maxX ? maxX : x + col;
          const idx = (rowOff + sx) << 2;
          const r = data[idx];
          const g = data[idx + 1];
          const b = data[idx + 2];
          ydu[p] = ((RGB_YUV[r] + RGB_YUV[g + 256] + RGB_YUV[b + 512]) >> 16) - 128;
          udu[p] = ((RGB_YUV[r + 768] + RGB_YUV[g + 1024] + RGB_YUV[b + 1280]) >> 16) - 128;
          vdu[p] = ((RGB_YUV[r + 1280] + RGB_YUV[g + 1536] + RGB_YUV[b + 1792]) >> 16) - 128;
          p += 1;
        }
      }
      dcy = processDU(ydu, fdtblY, dcy, YDC_HT, YAC_HT);
      dcu = processDU(udu, fdtblUV, dcu, UVDC_HT, UVAC_HT);
      dcv = processDU(vdu, fdtblUV, dcv, UVDC_HT, UVAC_HT);
    }
  }

  // Pad remaining bits to byte boundary with 1s
  if (bytepos < 7) {
    writeBits((1 << (bytepos + 1)) - 1, bytepos + 1);
  }

  // EOI
  writeWord(0xffd9);
  return Buffer.from(buf.subarray(0, pos));
}

interface JpegWorkerReply {
  id: number;
  ok: boolean;
  buffer?: ArrayBuffer;
  error?: string;
}

let jpegWorker: Worker | null = null;
let jpegWorkerSeq = 0;
let jpegWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null;
const jpegWorkerPending = new Map<
  number,
  { resolve: (buf: Buffer) => void; reject: (err: Error) => void }
>();

function resolveJpegWorkerUrl(): URL | null {
  try {
    const sibling = new URL('./jpeg-worker.js', import.meta.url);
    if (existsSync(fileURLToPath(sibling))) {
      return sibling;
    }
    const compiled = new URL('../dist/jpeg-worker.js', import.meta.url);
    if (existsSync(fileURLToPath(compiled))) {
      return compiled;
    }
  } catch {
    // Ignore non-file URLs
  }
  return null;
}

function teardownJpegWorker(err?: Error): void {
  if (jpegWorkerIdleTimer) {
    clearTimeout(jpegWorkerIdleTimer);
    jpegWorkerIdleTimer = null;
  }
  const w = jpegWorker;
  jpegWorker = null;
  if (w) {
    void w.terminate().catch(() => null);
  }
  if (err) {
    for (const entry of jpegWorkerPending.values()) {
      entry.reject(err);
    }
    jpegWorkerPending.clear();
  }
}

function scheduleJpegWorkerIdle(): void {
  if (jpegWorkerIdleTimer) {
    clearTimeout(jpegWorkerIdleTimer);
    jpegWorkerIdleTimer = null;
  }
  if (!jpegWorker || jpegWorkerPending.size > 0) return;
  jpegWorker.unref();
  jpegWorkerIdleTimer = setTimeout(() => {
    if (jpegWorkerPending.size === 0) {
      teardownJpegWorker();
    }
  }, 30_000);
  jpegWorkerIdleTimer.unref();
}

export function shutdownJpegWorker(): void {
  teardownJpegWorker(new Error('JPEG worker shut down'));
}

/**
 * Off-main-thread JPEG encoding via a lazily-spawned Node `worker_threads` worker so
 * 30-80ms RGBA->JPEG compression never stalls the 120 FPS Wayland DisplayMux event loop.
 * Transparently falls back to synchronous `encodeJPEG` if the compiled worker script is unavailable.
 */
export async function encodeJPEGAsync(image: RgbaBufferImage, quality = 82): Promise<Buffer> {
  // Very small crops (< 64x64) finish in < 1ms synchronously; skip thread hop overhead.
  if (image.width * image.height < 4096) {
    return encodeJPEG(image, quality);
  }
  const workerUrl = resolveJpegWorkerUrl();
  if (!workerUrl) {
    return encodeJPEG(image, quality);
  }
  try {
    if (!jpegWorker) {
      const w = new Worker(workerUrl);
      w.on('message', (msg: JpegWorkerReply) => {
        const entry = jpegWorkerPending.get(msg.id);
        if (!entry) return;
        jpegWorkerPending.delete(msg.id);
        scheduleJpegWorkerIdle();
        if (msg.ok && msg.buffer) {
          entry.resolve(Buffer.from(msg.buffer));
        } else {
          entry.reject(new Error(msg.error || 'JPEG worker failed'));
        }
      });
      w.on('error', (err) => {
        if (jpegWorker === w) {
          teardownJpegWorker(err instanceof Error ? err : new Error(String(err)));
        }
      });
      w.on('exit', (code) => {
        if (jpegWorker === w) {
          teardownJpegWorker(new Error(`JPEG worker exited (code ${code})`));
        }
      });
      jpegWorker = w;
    }
    if (jpegWorkerIdleTimer) {
      clearTimeout(jpegWorkerIdleTimer);
      jpegWorkerIdleTimer = null;
    }
    jpegWorker.ref();

    const id = ++jpegWorkerSeq;
    const copy = new Uint8Array(image.data.byteLength);
    copy.set(image.data);
    return await new Promise<Buffer>((resolve, reject) => {
      jpegWorkerPending.set(id, { resolve, reject });
      try {
        jpegWorker!.postMessage(
          {
            id,
            width: image.width,
            height: image.height,
            quality,
            buffer: copy.buffer,
          },
          [copy.buffer],
        );
      } catch (err) {
        jpegWorkerPending.delete(id);
        scheduleJpegWorkerIdle();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  } catch {
    return encodeJPEG(image, quality);
  }
}
