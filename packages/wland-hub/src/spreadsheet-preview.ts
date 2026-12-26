import { extname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { resolveSafeSpacePath, safeReadFileNoFollow, type LinkedHostFolder } from './space-config.js';
import { normalizeSpaceRelPath } from './space-fs.js';

export const MAX_SPREADSHEET_FILE_BYTES = 12 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const MAX_XML_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_INFLATED_BYTES = 32 * 1024 * 1024;
const MAX_SHEETS = 20;
const MAX_ROWS_PER_SHEET = 200;
const MAX_COLS_PER_SHEET = 40;

export interface SpreadsheetSheetPreview {
  name: string;
  rows: string[][];
  totalRows: number;
  totalCols: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
}

export type ReadSpaceSpreadsheetResult =
  | {
      ok: true;
      path: string;
      size: number;
      mtimeMs: number;
      sheets: SpreadsheetSheetPreview[];
    }
  | {
      ok: false;
      status: number;
      code:
        | 'NOT_FOUND'
        | 'FILE_TOO_LARGE'
        | 'UNSUPPORTED_FORMAT'
        | 'ENCRYPTED_FILE'
        | 'PARSE_ERROR'
        | 'FORBIDDEN';
      size?: number;
      limitBytes?: number;
      error: string;
    };

interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  flags: number;
}

interface ParsedStyles {
  xfNumFmtIds: number[];
  customNumFmts: Map<number, string>;
}

function decodeXmlEntities(raw: string): string {
  if (!raw || !raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : '';
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : '';
        }
        return '';
      }
    }
  });
}

function normalizeZipEntryName(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+/, '');
}

function readZipCentralDirectory(buf: Buffer): Map<string, ZipEntryMeta> {
  if (buf.length < 22) {
    throw new Error('INVALID_ZIP');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (
      buf[pos] === 0x50 &&
      buf[pos + 1] === 0x4b &&
      buf[pos + 2] === 0x05 &&
      buf[pos + 3] === 0x06
    ) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('INVALID_ZIP');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > eocdOffset
  ) {
    throw new Error('INVALID_ZIP');
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error('ZIP_TOO_MANY_ENTRIES');
  }

  const entries = new Map<string, ZipEntryMeta>();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error('INVALID_ZIP');
    }
    const sig = buf.readUInt32LE(cursor);
    if (sig !== 0x02014b50) {
      throw new Error('INVALID_ZIP');
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error('INVALID_ZIP');
    }
    const rawName = buf.subarray(cursor + 46, nameEnd).toString('utf8');
    const name = normalizeZipEntryName(rawName);
    if (name && !name.includes('..')) {
      entries.set(name.toLowerCase(), {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        flags,
      });
    }
    cursor = nameEnd + extraLen + commentLen;
  }

  return entries;
}

function extractZipEntryText(
  buf: Buffer,
  entry: ZipEntryMeta,
  budget: { remainingBytes: number },
): string {
  if ((entry.flags & 0x1) !== 0) {
    throw new Error('ENCRYPTED_ZIP');
  }
  if (entry.uncompressedSize > MAX_XML_ENTRY_BYTES || entry.uncompressedSize > budget.remainingBytes) {
    throw new Error('ZIP_ENTRY_TOO_LARGE');
  }
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== 0x04034b50) {
    throw new Error('INVALID_ZIP');
  }
  const localNameLen = buf.readUInt16LE(offset + 26);
  const localExtraLen = buf.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new Error('INVALID_ZIP');
  }
  const slice = buf.subarray(dataStart, dataEnd);
  let out: Buffer;
  if (entry.compressionMethod === 0) {
    if (slice.length > MAX_XML_ENTRY_BYTES || slice.length > budget.remainingBytes) {
      throw new Error('ZIP_ENTRY_TOO_LARGE');
    }
    out = slice;
  } else if (entry.compressionMethod === 8) {
    const cap = Math.min(MAX_XML_ENTRY_BYTES, budget.remainingBytes);
    try {
      out = inflateRawSync(slice, { maxOutputLength: cap });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw new Error('ZIP_ENTRY_TOO_LARGE');
      }
      throw new Error('INVALID_ZIP');
    }
  } else {
    throw new Error('UNSUPPORTED_COMPRESSION');
  }
  budget.remainingBytes -= out.length;
  return out.toString('utf8');
}

const XML_ATTR_RE_CACHE = new Map<string, RegExp>();
const EXACT_XML_ATTR_RE_CACHE = new Map<string, RegExp>();
const NUMBER_FORMAT_CACHE = new Map<string, Intl.NumberFormat>();

const TEXT_RUN_RE = /<(?:[\w.-]+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?t>/g;
const SI_RE = /<(?:[\w.-]+:)?si(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?si>/g;
const NUM_FMT_RE = /<(?:[\w.-]+:)?numFmt\b([^>]*)\/?\s*>/g;
const CELL_XFS_RE = /<(?:[\w.-]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?cellXfs>/;
const XF_RE = /<(?:[\w.-]+:)?xf\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[\w.-]+:)?xf>)/g;
const REL_RE = /<(?:[\w.-]+:)?Relationship\b([^>]*)\/?\s*>/g;
const SHEET_RE = /<(?:[\w.-]+:)?sheet\b([^>]*)\/?\s*>/g;
const CELL_REF_COL_RE = /^([A-Za-z]+)\d+$/;
const DIMENSION_RE = /<(?:[\w.-]+:)?dimension\b([^>]*)\/?\s*>/;
const DIMENSION_REF_RE = /^([A-Za-z]+)(\d+)(?::([A-Za-z]+)(\d+))?$/;
const SHEET_DATA_OPEN_RE = /<(?:[\w.-]+:)?sheetData\b[^>]*>/;
const SHEET_DATA_CLOSE_RE = /<\/(?:[\w.-]+:)?sheetData>/;
const ROW_RE = /<(?:[\w.-]+:)?row\b([^>]*)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?row>)/g;
const CELL_RE = /<(?:[\w.-]+:)?c\b([^>]*)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?c>)/g;
const CELL_VALUE_RE = /<(?:[\w.-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?v>/;
const CELL_FORMULA_RE = /<(?:[\w.-]+:)?f\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?f>/;
const NON_EMPTY_ROW_CONTENT_RE =
  /<(?:[\w.-]+:)?(?:v\b[^>]*>[^<]+<\/(?:[\w.-]+:)?v>|t(?:\s[^>]*)?>[^<]+<\/(?:[\w.-]+:)?t>|f\b[^>]*>\s*[^<\s][^<]*<\/(?:[\w.-]+:)?f>)/;

function getXmlAttr(attrs: string, name: string): string | undefined {
  let re = XML_ATTR_RE_CACHE.get(name);
  if (!re) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
    XML_ATTR_RE_CACHE.set(name, re);
  }
  const match = re.exec(attrs);
  if (!match) return undefined;
  return decodeXmlEntities(match[1] ?? match[2] ?? '');
}

function getExactXmlAttr(attrs: string, name: string): string | undefined {
  let re = EXACT_XML_ATTR_RE_CACHE.get(name);
  if (!re) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    EXACT_XML_ATTR_RE_CACHE.set(name, re);
  }
  const match = re.exec(attrs);
  if (!match) return undefined;
  return decodeXmlEntities(match[1] ?? match[2] ?? '');
}

function extractTextRuns(fragment: string): string {
  let out = '';
  TEXT_RUN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TEXT_RUN_RE.exec(fragment)) !== null) {
    out += decodeXmlEntities(m[1] ?? '');
  }
  return out;
}

function parseSharedStrings(xml: string): string[] {
  const result: string[] = [];
  SI_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SI_RE.exec(xml)) !== null) {
    result.push(extractTextRuns(m[1] ?? ''));
  }
  return result;
}

function parseStyles(xml: string): ParsedStyles {
  const customNumFmts = new Map<number, string>();
  NUM_FMT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUM_FMT_RE.exec(xml)) !== null) {
    const attrs = m[1] ?? '';
    const idRaw = getExactXmlAttr(attrs, 'numFmtId');
    const code = getExactXmlAttr(attrs, 'formatCode');
    const id = idRaw !== undefined ? Number.parseInt(idRaw, 10) : Number.NaN;
    if (Number.isInteger(id) && code) {
      customNumFmts.set(id, code);
    }
  }

  const xfNumFmtIds: number[] = [];
  const cellXfsMatch = CELL_XFS_RE.exec(xml);
  if (cellXfsMatch) {
    XF_RE.lastIndex = 0;
    let xm: RegExpExecArray | null;
    while ((xm = XF_RE.exec(cellXfsMatch[1] ?? '')) !== null) {
      const idRaw = getExactXmlAttr(xm[1] ?? '', 'numFmtId');
      const id = idRaw !== undefined ? Number.parseInt(idRaw, 10) : 0;
      xfNumFmtIds.push(Number.isInteger(id) ? id : 0);
    }
  }

  return { xfNumFmtIds, customNumFmts };
}

function stripExcelFormatLiterals(code: string): string {
  const firstSection = code.split(';')[0] ?? code;
  return firstSection
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '');
}

function isDateFormat(numFmtId: number, formatCode?: string): boolean {
  if (
    (numFmtId >= 14 && numFmtId <= 22) ||
    (numFmtId >= 45 && numFmtId <= 47)
  ) {
    return true;
  }
  if (!formatCode) return false;
  const cleaned = stripExcelFormatLiterals(formatCode).toLowerCase();
  if (!cleaned) return false;
  return /(?:y{2,4}|d{1,2}|m{2,4})/.test(cleaned) && !/[#0]/.test(cleaned);
}

function formatExcelSerialDate(serial: number, includeTime: boolean): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) {
    return String(serial);
  }
  // Excel 1900 date system: serial 1 = 1900-01-01, with historic 1900-02-29 leap bug (serial 60)
  const adjustedDays = serial > 59 ? Math.floor(serial) - 1 : Math.floor(serial);
  const utcMs = Date.UTC(1899, 11, 31) + adjustedDays * 86_400_000;
  const d = new Date(utcMs);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const frac = serial - Math.floor(serial);
  if (!includeTime || frac <= 1e-6) {
    return `${y}-${mo}-${da}`;
  }
  const totalSeconds = Math.round(frac * 86_400);
  const hh = String(Math.floor(totalSeconds / 3600) % 24).padStart(2, '0');
  const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  return `${y}-${mo}-${da} ${hh}:${mm}`;
}

function getCachedNumberFormatter(
  useGrouping: boolean,
  minimumFractionDigits: number,
  maximumFractionDigits: number,
): Intl.NumberFormat {
  const key = `${useGrouping ? 1 : 0}:${minimumFractionDigits}:${maximumFractionDigits}`;
  let formatter = NUMBER_FORMAT_CACHE.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat('en-US', {
      useGrouping,
      minimumFractionDigits,
      maximumFractionDigits,
    });
    NUMBER_FORMAT_CACHE.set(key, formatter);
  }
  return formatter;
}

function formatExcelNumber(raw: string, styleIdx: number | undefined, styles: ParsedStyles): string {
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;

  const numFmtId =
    styleIdx !== undefined && styleIdx >= 0 && styleIdx < styles.xfNumFmtIds.length
      ? styles.xfNumFmtIds[styleIdx]
      : 0;
  const formatCode = styles.customNumFmts.get(numFmtId);

  if (isDateFormat(numFmtId, formatCode)) {
    const cleaned = formatCode ? stripExcelFormatLiterals(formatCode).toLowerCase() : '';
    const wantsTime =
      numFmtId === 22 ||
      (numFmtId >= 18 && numFmtId <= 21) ||
      (numFmtId >= 45 && numFmtId <= 47) ||
      /[hs]/.test(cleaned);
    return formatExcelSerialDate(num, wantsTime);
  }

  const cleaned = formatCode ? stripExcelFormatLiterals(formatCode) : '';
  const isPercent = numFmtId === 9 || numFmtId === 10 || cleaned.includes('%');
  if (isPercent) {
    const pct = num * 100;
    const decMatch = cleaned.match(/\.([0#]+)/);
    const decimals = numFmtId === 9 ? 0 : numFmtId === 10 ? 2 : decMatch ? Math.min(decMatch[1].length, 4) : 1;
    const fixed = Number(pct.toFixed(decimals));
    return `${fixed}%`;
  }

  const currencyMatch = formatCode?.match(/(?:\[\$([^-\]]+)[^\]]*\]|([$¥€£]))/);
  const currencyPrefix = currencyMatch ? (currencyMatch[1] ?? currencyMatch[2] ?? '') : '';
  const wantsGrouping =
    numFmtId === 3 ||
    numFmtId === 4 ||
    numFmtId === 37 ||
    numFmtId === 38 ||
    numFmtId === 39 ||
    numFmtId === 40 ||
    cleaned.includes(',');
  const decMatch = cleaned.match(/\.([0#]+)/);
  const isCustomIntegerFmt = Boolean(cleaned && /[#0]/.test(cleaned) && !cleaned.includes('.') && !/general/i.test(cleaned));
  const fixedDecimals =
    numFmtId === 2 || numFmtId === 4 || numFmtId === 39 || numFmtId === 40
      ? 2
      : numFmtId === 1 || numFmtId === 3 || numFmtId === 37 || numFmtId === 38 || isCustomIntegerFmt
        ? 0
        : decMatch
          ? Math.min(decMatch[1].length, 4)
          : null;

  const cleanFloat = Number(num.toPrecision(12));
  if (currencyPrefix || wantsGrouping || fixedDecimals !== null) {
    const abs = Math.abs(cleanFloat);
    const useGrouping = wantsGrouping || Boolean(currencyPrefix);
    const minimumFractionDigits =
      fixedDecimals !== null && (decMatch?.[1]?.includes('0') || fixedDecimals <= 2) ? fixedDecimals : 0;
    const maximumFractionDigits = fixedDecimals !== null ? fixedDecimals : 6;
    const formattedAbs = getCachedNumberFormatter(
      useGrouping,
      minimumFractionDigits,
      maximumFractionDigits,
    ).format(abs);
    const sign = cleanFloat < 0 ? '-' : '';
    return `${sign}${currencyPrefix}${formattedAbs}`;
  }

  return String(cleanFloat);
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96);
    }
  }
  return idx - 1;
}

function parseCellRefCol(ref: string | undefined): number | null {
  if (!ref) return null;
  const match = CELL_REF_COL_RE.exec(ref);
  if (!match) return null;
  const idx = columnLettersToIndex(match[1]);
  return idx >= 0 ? idx : null;
}

function parseDimensionRef(headerXml: string): { rows: number; cols: number } | null {
  const dimMatch = DIMENSION_RE.exec(headerXml);
  if (!dimMatch) return null;
  const ref = getExactXmlAttr(dimMatch[1] ?? '', 'ref');
  if (!ref) return null;
  const rangeMatch = DIMENSION_REF_RE.exec(ref.trim());
  if (!rangeMatch) return null;
  const startCol = columnLettersToIndex(rangeMatch[1]);
  const startRow = Number.parseInt(rangeMatch[2], 10);
  const endCol = rangeMatch[3] ? columnLettersToIndex(rangeMatch[3]) : startCol;
  const endRow = rangeMatch[4] ? Number.parseInt(rangeMatch[4], 10) : startRow;
  if (
    !Number.isInteger(startRow) ||
    !Number.isInteger(endRow) ||
    startRow < 1 ||
    endRow < startRow ||
    startCol < 0 ||
    endCol < startCol
  ) {
    return null;
  }
  return {
    rows: endRow - startRow + 1,
    cols: endCol + 1,
  };
}

function extractSheetDataAndHeader(xml: string): { header: string; body: string } {
  const openMatch = SHEET_DATA_OPEN_RE.exec(xml);
  if (!openMatch) {
    return { header: xml, body: '' };
  }
  const header = xml.slice(0, openMatch.index);
  if (openMatch[0].endsWith('/>')) {
    return { header, body: '' };
  }
  const bodyStart = openMatch.index + openMatch[0].length;
  const simpleCloseIdx = xml.indexOf('</sheetData>', bodyStart);
  if (simpleCloseIdx >= 0) {
    return { header, body: xml.slice(bodyStart, simpleCloseIdx) };
  }
  const closeMatch = SHEET_DATA_CLOSE_RE.exec(xml.slice(bodyStart));
  if (!closeMatch) {
    return { header, body: '' };
  }
  return { header, body: xml.slice(bodyStart, bodyStart + closeMatch.index) };
}

function cellHasNonEmptyValue(
  cAttrs: string,
  cBody: string,
  sharedStrings: readonly string[],
): boolean {
  if (!cBody) return false;
  const cellType = getExactXmlAttr(cAttrs, 't') ?? '';
  if (cellType === 'inlineStr') {
    TEXT_RUN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TEXT_RUN_RE.exec(cBody)) !== null) {
      const raw = m[1] ?? '';
      if (raw !== '' && (!raw.includes('&') || decodeXmlEntities(raw) !== '')) {
        return true;
      }
    }
    return false;
  }
  const vMatch = CELL_VALUE_RE.exec(cBody);
  const rawV = vMatch ? vMatch[1] ?? '' : '';
  if (cellType === 's') {
    if (!rawV) return false;
    const idx = Number.parseInt(rawV, 10);
    return Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length && sharedStrings[idx] !== '';
  }
  if (cellType === 'b' || cellType === 'str' || cellType === 'e') {
    return rawV !== '' && (!rawV.includes('&') || decodeXmlEntities(rawV) !== '');
  }
  if (rawV !== '') {
    return !rawV.includes('&') || decodeXmlEntities(rawV) !== '';
  }
  const fMatch = CELL_FORMULA_RE.exec(cBody);
  return Boolean(fMatch && fMatch[1] && fMatch[1].trim() !== '');
}

function resolveWorkbookTarget(target: string): string {
  const clean = normalizeZipEntryName(target);
  if (clean.toLowerCase().startsWith('xl/')) return clean;
  if (clean.startsWith('../')) {
    return normalizeZipEntryName(clean.slice(3));
  }
  return `xl/${clean}`;
}

function discoverSheets(
  buf: Buffer,
  entries: Map<string, ZipEntryMeta>,
  budget: { remainingBytes: number },
): Array<{ name: string; entry: ZipEntryMeta }> {
  const relMap = new Map<string, string>();
  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
  if (relsEntry) {
    const relsXml = extractZipEntryText(buf, relsEntry, budget);
    REL_RE.lastIndex = 0;
    let rm: RegExpExecArray | null;
    while ((rm = REL_RE.exec(relsXml)) !== null) {
      const attrs = rm[1] ?? '';
      const id = getExactXmlAttr(attrs, 'Id');
      const target = getExactXmlAttr(attrs, 'Target');
      if (id && target) {
        relMap.set(id, resolveWorkbookTarget(target));
      }
    }
  }

  const sheets: Array<{ name: string; entry: ZipEntryMeta }> = [];
  const wbEntry = entries.get('xl/workbook.xml');
  if (wbEntry) {
    const wbXml = extractZipEntryText(buf, wbEntry, budget);
    SHEET_RE.lastIndex = 0;
    let sm: RegExpExecArray | null;
    while ((sm = SHEET_RE.exec(wbXml)) !== null) {
      const attrs = sm[1] ?? '';
      const name = getExactXmlAttr(attrs, 'name') || `Sheet ${sheets.length + 1}`;
      const rid = getXmlAttr(attrs, 'id');
      const targetPath = rid ? relMap.get(rid) : undefined;
      const targetEntry = targetPath ? entries.get(targetPath.toLowerCase()) : undefined;
      if (targetEntry) {
        sheets.push({ name, entry: targetEntry });
      }
      if (sheets.length >= MAX_SHEETS) break;
    }
  }

  if (sheets.length === 0) {
    const fallback = [...entries.entries()]
      .filter(([key]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(key))
      .sort(([a], [b]) => {
        const na = Number.parseInt(a.match(/sheet(\d+)\.xml$/)?.[1] ?? '0', 10);
        const nb = Number.parseInt(b.match(/sheet(\d+)\.xml$/)?.[1] ?? '0', 10);
        return na - nb;
      })
      .slice(0, MAX_SHEETS);
    for (let i = 0; i < fallback.length; i += 1) {
      sheets.push({ name: `Sheet ${i + 1}`, entry: fallback[i][1] });
    }
  }

  return sheets;
}

function parseWorksheetXml(
  name: string,
  xml: string,
  sharedStrings: readonly string[],
  styles: ParsedStyles,
): SpreadsheetSheetPreview {
  const { header, body } = extractSheetDataAndHeader(xml);
  const dim = parseDimensionRef(header);

  const rawRows: string[][] = [];
  let totalRows = 0;
  let totalCols = 0;
  let truncatedRows = false;
  let truncatedCols = false;

  ROW_RE.lastIndex = 0;
  let rm: RegExpExecArray | null;
  while ((rm = ROW_RE.exec(body)) !== null) {
    const rowBody = rm[2] ?? '';
    if (!rowBody) continue;

    let rowHasValue = false;
    let rowMaxCol = -1;
    let nextCol = 0;
    const rowCells: Array<{ col: number; val: string }> = [];

    CELL_RE.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = CELL_RE.exec(rowBody)) !== null) {
      const cAttrs = cm[1] ?? '';
      const cBody = cm[2] ?? '';
      const refCol = parseCellRefCol(getExactXmlAttr(cAttrs, 'r'));
      const col = refCol !== null ? refCol : nextCol;
      nextCol = col + 1;

      if (!cBody) continue;

      if (col >= MAX_COLS_PER_SHEET) {
        if (cellHasNonEmptyValue(cAttrs, cBody, sharedStrings)) {
          rowHasValue = true;
          if (col > rowMaxCol) rowMaxCol = col;
          truncatedCols = true;
        }
        continue;
      }

      const cellType = getExactXmlAttr(cAttrs, 't') ?? '';
      let value = '';
      if (cellType === 'inlineStr') {
        value = extractTextRuns(cBody);
      } else {
        const vMatch = CELL_VALUE_RE.exec(cBody);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1] ?? '') : '';
        if (cellType === 's') {
          const idx = Number.parseInt(rawV, 10);
          value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        } else if (cellType === 'b') {
          value = rawV === '1' ? 'TRUE' : rawV === '0' ? 'FALSE' : rawV;
        } else if (cellType === 'str' || cellType === 'e') {
          value = rawV;
        } else if (rawV !== '') {
          const styleRaw = getExactXmlAttr(cAttrs, 's');
          const styleIdx = styleRaw !== undefined ? Number.parseInt(styleRaw, 10) : undefined;
          value = formatExcelNumber(rawV, Number.isInteger(styleIdx) ? styleIdx : undefined, styles);
        } else {
          const fMatch = CELL_FORMULA_RE.exec(cBody);
          if (fMatch && fMatch[1]?.trim()) {
            value = `=${decodeXmlEntities(fMatch[1].trim())}`;
          }
        }
      }

      if (value !== '') {
        rowHasValue = true;
        if (col > rowMaxCol) rowMaxCol = col;
        rowCells.push({ col, val: value });
      }
    }

    if (!rowHasValue) continue;
    totalRows += 1;
    if (rowMaxCol + 1 > totalCols) {
      totalCols = rowMaxCol + 1;
    }
    const denseLen = Math.min(rowMaxCol + 1, MAX_COLS_PER_SHEET);
    const dense = Array.from({ length: denseLen }, () => '');
    for (const cell of rowCells) {
      dense[cell.col] = cell.val;
    }
    rawRows.push(dense);

    if (rawRows.length >= MAX_ROWS_PER_SHEET) {
      const hasReliableDimRows = dim !== null && dim.rows > rawRows.length;
      while ((rm = ROW_RE.exec(body)) !== null) {
        const remRowBody = rm[2] ?? '';
        if (!remRowBody || !NON_EMPTY_ROW_CONTENT_RE.test(remRowBody)) continue;
        truncatedRows = true;
        if (hasReliableDimRows) {
          totalRows = dim.rows;
          if (dim.cols > totalCols) {
            totalCols = dim.cols;
            if (totalCols > MAX_COLS_PER_SHEET) {
              truncatedCols = true;
            }
          }
          break;
        }
        totalRows += 1;
      }
      break;
    }
  }

  // Normalize all rows to the same column width for crisp table rendering
  const visibleCols = Math.min(totalCols, MAX_COLS_PER_SHEET);
  const rows = rawRows.map((r) =>
    r.length < visibleCols ? [...r, ...Array.from({ length: visibleCols - r.length }, () => '')] : r,
  );

  return {
    name,
    rows,
    totalRows,
    totalCols,
    truncatedRows,
    truncatedCols,
  };
}

export function parseXlsxBuffer(buf: Buffer): SpreadsheetSheetPreview[] {
  const entries = readZipCentralDirectory(buf);
  const budget = { remainingBytes: MAX_TOTAL_INFLATED_BYTES };

  let sharedStrings: string[] = [];
  const sstEntry = entries.get('xl/sharedstrings.xml');
  if (sstEntry) {
    sharedStrings = parseSharedStrings(extractZipEntryText(buf, sstEntry, budget));
  }

  let styles: ParsedStyles = { xfNumFmtIds: [], customNumFmts: new Map() };
  const stylesEntry = entries.get('xl/styles.xml');
  if (stylesEntry) {
    styles = parseStyles(extractZipEntryText(buf, stylesEntry, budget));
  }

  const discovered = discoverSheets(buf, entries, budget);
  if (discovered.length === 0) {
    throw new Error('NO_WORKSHEETS');
  }

  return discovered.map(({ name, entry }) =>
    parseWorksheetXml(name, extractZipEntryText(buf, entry, budget), sharedStrings, styles),
  );
}

export function readSafeSpaceSpreadsheet(
  spaceRoot: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): ReadSpaceSpreadsheetResult {
  const clean = normalizeSpaceRelPath(relPath);
  if (!clean) {
    return { ok: false, status: 400, code: 'NOT_FOUND', error: 'File path is required' };
  }
  const ext = extname(clean).toLowerCase();
  if (ext !== '.xlsx' && ext !== '.xlsm') {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_FORMAT',
      error: `Spreadsheet preview supports .xlsx files (received ${ext || 'unknown'})`,
    };
  }
  try {
    const target = resolveSafeSpacePath(spaceRoot, clean, linkedFolders);
    let raw: Buffer;
    let st: { size: number; mtimeMs: number };
    try {
      const readRes = safeReadFileNoFollow(target, { failIfLargerThan: MAX_SPREADSHEET_FILE_BYTES });
      raw = readRes.data;
      st = readRes.stats;
    } catch (readErr) {
      const errObj = readErr as NodeJS.ErrnoException & { size?: number };
      if (errObj?.code === 'ENOENT' || errObj?.code === 'EISDIR') {
        return { ok: false, status: 404, code: 'NOT_FOUND', error: 'File not found' };
      }
      if (errObj?.code === 'EFBIG') {
        return {
          ok: false,
          status: 413,
          code: 'FILE_TOO_LARGE',
          size: errObj.size,
          limitBytes: MAX_SPREADSHEET_FILE_BYTES,
          error: 'Spreadsheet exceeds the 12 MB preview limit',
        };
      }
      throw readErr;
    }

    try {
      const sheets = parseXlsxBuffer(raw);
      return {
        ok: true,
        path: clean,
        size: st.size,
        mtimeMs: st.mtimeMs,
        sheets,
      };
    } catch (parseErr) {
      const code = (parseErr as Error).message;
      if (code === 'ENCRYPTED_ZIP') {
        return {
          ok: false,
          status: 422,
          code: 'ENCRYPTED_FILE',
          size: st.size,
          error: 'Encrypted spreadsheets cannot be previewed',
        };
      }
      if (code === 'ZIP_ENTRY_TOO_LARGE' || code === 'ZIP_TOO_MANY_ENTRIES') {
        return {
          ok: false,
          status: 413,
          code: 'FILE_TOO_LARGE',
          size: st.size,
          error: 'Spreadsheet is too large to preview safely',
        };
      }
      return {
        ok: false,
        status: 422,
        code: 'PARSE_ERROR',
        size: st.size,
        error: 'Unable to parse spreadsheet contents',
      };
    }
  } catch (err) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: (err as Error).message,
    };
  }
}
