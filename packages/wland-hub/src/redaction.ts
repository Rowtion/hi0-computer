import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  cropRgbaImage,
  encodeJPEG,
  type CropRegion,
  type RgbaBufferImage,
} from './image-codec.js';

export const REDACTED_VALUE = '[redacted]';

export interface SensitiveFieldMeta {
  tag?: string;
  role?: string;
  inputType?: string;
  autocomplete?: string;
  name?: string;
  attrName?: string;
  id?: string;
  ariaLabel?: string;
  placeholder?: string;
  dataSecret?: boolean;
}

export interface RedactRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const SENSITIVE_AUTOCOMPLETE = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
]);

const SENSITIVE_FIELD_RE =
  /(^|[\s_\-./:])(pass(word|wd|code|phrase)?|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|cvv|cvc|otp|totp|pin)($|[\s_\-./:])/i;

export function isSensitiveFieldMeta(meta: SensitiveFieldMeta): boolean {
  if (meta.dataSecret) return true;
  const inputType = (meta.inputType ?? '').toLowerCase().trim();
  if (inputType === 'password') return true;

  const role = (meta.role ?? '').toLowerCase().trim();
  if (role === 'password text' || role === 'password-text' || role === 'password') {
    return true;
  }

  const acTokens = (meta.autocomplete ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (acTokens.some((tok) => SENSITIVE_AUTOCOMPLETE.has(tok))) {
    return true;
  }

  const tag = (meta.tag ?? '').toLowerCase().trim();
  const isEditableField =
    tag === 'input' ||
    tag === 'textarea' ||
    role === 'textbox' ||
    role === 'text' ||
    role === 'entry' ||
    role === 'searchbox' ||
    role === 'combobox';

  if (!isEditableField) return false;
  if (
    tag === 'input' &&
    (inputType === 'button' ||
      inputType === 'submit' ||
      inputType === 'reset' ||
      inputType === 'checkbox' ||
      inputType === 'radio' ||
      inputType === 'file' ||
      inputType === 'hidden')
  ) {
    return false;
  }

  const labels = [meta.attrName, meta.id, meta.ariaLabel, meta.placeholder, meta.name].filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0,
  );
  return labels.some((label) => SENSITIVE_FIELD_RE.test(label));
}

export interface RedactSecretTextOptions {
  placeholder?: string;
  privateKeyPlaceholder?: string;
}

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

function buildSecretPatterns(
  placeholder: string,
  privateKeyPlaceholder: string,
): ReadonlyArray<{
  pattern: RegExp;
  replace: string;
}> {
  return [
    // 1. PEM private key blocks
    { pattern: PRIVATE_KEY_BLOCK_RE, replace: privateKeyPlaceholder },
    // 2. HTTP Authorization headers (Bearer, Basic, Token) & standalone Bearer tokens
    {
      pattern: /(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)(?!\[redacted\]|\[REDACTED\])([^\s'"`]+)/gi,
      replace: `$1${placeholder}`,
    },
    {
      pattern: /(\bBearer\s+)(?!\[redacted\]|\[REDACTED\])([A-Za-z0-9._~+/=-]{12,})/gi,
      replace: `$1${placeholder}`,
    },
    // 3. Raw 3-part JWT tokens (even without Authorization/Bearer prefix)
    {
      pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      replace: placeholder,
    },
    // 4. OpenAI / Anthropic / Stripe / service-account secret keys
    {
      pattern: /\bsk-(?:proj-|ant-api\d+-|ant-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
      replace: placeholder,
    },
    // 5. GitHub classic, OAuth, & fine-grained personal access tokens
    {
      pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      replace: placeholder,
    },
    // 6. Google API keys
    {
      pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
      replace: placeholder,
    },
    // 7. Slack bot, user, & Socket Mode app-level tokens (xoxb-, xapp-, etc.)
    {
      pattern: /\b(?:xox[baprs]|xapp)-[0-9A-Za-z-]{10,}\b/g,
      replace: placeholder,
    },
    // 7b. Telegram BotFather tokens (in api.telegram.org/bot<token> URLs and standalone <botId>:<secret>)
    {
      pattern:
        /(api\.telegram\.org\/(?:file\/)?bot)(?!\[redacted\]|\[REDACTED\])(\d{5,16}:[A-Za-z0-9_-]{20,})/gi,
      replace: `$1${placeholder}`,
    },
    {
      pattern: /\b\d{5,16}:AA[A-Za-z0-9_-]{22,}\b/g,
      replace: placeholder,
    },
    {
      pattern: /\b\d{7,16}:[A-Za-z0-9_-]{32,}\b/g,
      replace: placeholder,
    },
    // 8. AWS permanent (AKIA) & temporary STS (ASIA) access key IDs
    {
      pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
      replace: placeholder,
    },
    // 9. Basic auth credentials embedded in URLs (https://user:pass@host)
    {
      pattern: /(https?:\/\/[^:\s/@]+:)(?!\[redacted\]|\[REDACTED\])([^@\s/]{4,})(@)/gi,
      replace: `$1${placeholder}$3`,
    },
    // 10. High-confidence env & generic CLI/config secret assignments
    {
      pattern:
        /(\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GITHUB_TOKEN|GH_TOKEN|SLACK_BOT_TOKEN|SLACK_APP_TOKEN|TELEGRAM_BOT_TOKEN|HI0_VAULT_MASTER_KEY|AWS_SECRET_ACCESS_KEY|STRIPE_SECRET_KEY|PGPASSWORD|MYSQL_PWD|REDIS_PASSWORD|SECRET_KEY|API_SECRET|ACCESS_TOKEN|PRIVATE_KEY|DB_PASSWORD)\s*=\s*['"]?)(?!\[redacted|\[REDACTED)([^\s'"`\r\n]{6,})/g,
      replace: `$1${placeholder}`,
    },
    {
      pattern:
        /(\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret)\s*[=:]\s*['"]?)(?!\[redacted|\[REDACTED)([^\s'"`&;\r\n]{6,})/gi,
      replace: `$1${placeholder}`,
    },
  ];
}

const DEFAULT_SECRET_PATTERNS = buildSecretPatterns(REDACTED_VALUE, '[redacted-private-key]');

export function redactSecretText(text: string, options?: RedactSecretTextOptions): string {
  if (!text) return text;
  const placeholder = options?.placeholder ?? REDACTED_VALUE;
  const privateKeyPlaceholder = options?.privateKeyPlaceholder ?? '[redacted-private-key]';
  const patterns =
    placeholder === REDACTED_VALUE && privateKeyPlaceholder === '[redacted-private-key]'
      ? DEFAULT_SECRET_PATTERNS
      : buildSecretPatterns(placeholder, privateKeyPlaceholder);
  let out = text;
  for (const { pattern, replace } of patterns) {
    out = out.replace(pattern, replace);
  }
  return out;
}

const PEM_BEGIN_LITERAL = '-----BEGIN';
const COMPLETE_PEM_PREFIX_RE =
  /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const OPEN_PEM_HEADER_RE = /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PARTIAL_PEM_HEADER_RE = /^-----BEGIN(?: [A-Z0-9 ]*(?:-{0,5})?)?$/;

const ACTIVE_MULTIPART_SECRET_TAIL_PATTERNS: readonly RegExp[] = [
  /\bAuthorization(?:\s*:\s*(?:(?:Bearer|Basic|Token)(?:\s+[^\s'"`\r\n]*)?|[A-Za-z]{0,6})?)?$/i,
  /\bBearer(?:\s+[A-Za-z0-9._~+/=-]*)?$/i,
  /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GITHUB_TOKEN|GH_TOKEN|SLACK_BOT_TOKEN|SLACK_APP_TOKEN|TELEGRAM_BOT_TOKEN|HI0_VAULT_MASTER_KEY|AWS_SECRET_ACCESS_KEY|STRIPE_SECRET_KEY|PGPASSWORD|MYSQL_PWD|REDIS_PASSWORD|SECRET_KEY|API_SECRET|ACCESS_TOKEN|PRIVATE_KEY|DB_PASSWORD)\s*(?:=\s*['"]?[^\s'"`\r\n]*)?$/,
  /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret)\s*(?:[=:]\s*['"]?[^\s'"`&;\r\n]*)?$/i,
];

const SECRET_KEYWORD_PREFIXES_LOWER: readonly string[] = [
  'authorization',
  'bearer',
  'openai_api_key',
  'anthropic_api_key',
  'gemini_api_key',
  'google_api_key',
  'github_token',
  'gh_token',
  'slack_bot_token',
  'slack_app_token',
  'telegram_bot_token',
  'hi0_vault_master_key',
  'aws_secret_access_key',
  'stripe_secret_key',
  'pgpassword',
  'mysql_pwd',
  'redis_password',
  'secret_key',
  'api_secret',
  'access_token',
  'private_key',
  'db_password',
  'api_key',
  'api-key',
  'apikey',
  'secret',
  'password',
  'passwd',
  'access-token',
  'accesstoken',
  'refresh_token',
  'refresh-token',
  'refreshtoken',
  'auth_token',
  'auth-token',
  'authtoken',
  'client_secret',
  'client-secret',
  'clientsecret',
  'http://',
  'https://',
  'api.telegram.org/',
];

const CASE_SENSITIVE_TOKEN_PREFIXES: readonly string[] = [
  'eyJ',
  'sk-',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'AIza',
  'xoxb-',
  'xoxa-',
  'xoxp-',
  'xoxr-',
  'xoxs-',
  'xapp-',
  'AKIA',
  'ASIA',
];

const MAX_PEM_HOLDBACK_CHARS = 32_768;
const MAX_TOKEN_HOLDBACK_CHARS = 4_096;

function isPotentialSecretToken(token: string): boolean {
  if (!token) return false;
  const lower = token.toLowerCase();

  // Basic-auth URL in progress (no `@` yet and no `/` after `://`)
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    const schemeEnd = lower.indexOf('://') + 3;
    const rest = lower.slice(schemeEnd);
    if (rest.includes('api.telegram.org')) return true;
    if (!rest.includes('@') && !rest.includes('/')) return true;
    return false;
  }

  if (lower.includes('api.telegram.org')) {
    return true;
  }

  // Telegram numeric bot token (`123456:AA...` or `1234567:...`)
  if (/^\d+(?::[A-Za-z0-9_-]*)?$/.test(token)) {
    return true;
  }

  // Case-sensitive token prefixes (both partial prefix & full prefix match)
  for (const prefix of CASE_SENSITIVE_TOKEN_PREFIXES) {
    if (token.length < prefix.length ? prefix.startsWith(token) : token.startsWith(prefix)) {
      return true;
    }
  }

  // Case-insensitive keyword / scheme / Telegram domain prefixes
  for (const kw of SECRET_KEYWORD_PREFIXES_LOWER) {
    if (lower.length <= kw.length && kw.startsWith(lower)) {
      return true;
    }
  }

  return false;
}

function findSafeSecretEmitEnd(raw: string): number {
  let safeEnd = raw.length;

  // 1. Check for unclosed PEM private key blocks (`-----BEGIN ... PRIVATE KEY-----`)
  let searchPos = 0;
  while (searchPos < raw.length) {
    const beginIdx = raw.indexOf(PEM_BEGIN_LITERAL, searchPos);
    if (beginIdx === -1) break;
    const sliceFromBegin = raw.slice(beginIdx);
    const completeMatch = COMPLETE_PEM_PREFIX_RE.exec(sliceFromBegin);
    if (completeMatch) {
      searchPos = beginIdx + completeMatch[0].length;
      continue;
    }
    if (
      raw.length - beginIdx < MAX_PEM_HOLDBACK_CHARS &&
      (OPEN_PEM_HEADER_RE.test(sliceFromBegin) ||
        (!sliceFromBegin.includes('\n') && PARTIAL_PEM_HEADER_RE.test(sliceFromBegin)))
    ) {
      safeEnd = Math.min(safeEnd, beginIdx);
      break;
    }
    searchPos = beginIdx + PEM_BEGIN_LITERAL.length;
  }

  // Also hold any trailing partial prefix of `-----BEGIN` (e.g. `-`, `-----`, `-----BEG`)
  const maxPartialLen = Math.min(PEM_BEGIN_LITERAL.length - 1, safeEnd);
  for (let len = maxPartialLen; len >= 1; len -= 1) {
    const tail = raw.slice(safeEnd - len, safeEnd);
    if (PEM_BEGIN_LITERAL.startsWith(tail)) {
      safeEnd -= len;
      break;
    }
  }

  // 2. Check for active multi-part secret patterns at the tail of `raw.slice(0, safeEnd)`
  const tailWindowStart = Math.max(0, safeEnd - MAX_TOKEN_HOLDBACK_CHARS);
  const tailWindow = raw.slice(tailWindowStart, safeEnd);
  for (const re of ACTIVE_MULTIPART_SECRET_TAIL_PATTERNS) {
    const match = re.exec(tailWindow);
    if (match && match[0].length < MAX_TOKEN_HOLDBACK_CHARS) {
      safeEnd = Math.min(safeEnd, tailWindowStart + match.index);
    }
  }

  // 3. Check the trailing non-delimiter token (and sub-token after punctuation like `(`, `=`, `:`, `/`)
  let tokenStart = safeEnd;
  while (tokenStart > 0 && safeEnd - tokenStart < MAX_TOKEN_HOLDBACK_CHARS) {
    const ch = raw[tokenStart - 1]!;
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === '"' ||
      ch === "'" ||
      ch === '`' ||
      ch === '{' ||
      ch === '}' ||
      ch === '[' ||
      ch === ']' ||
      ch === ',' ||
      ch === ';'
    ) {
      break;
    }
    tokenStart -= 1;
  }

  if (tokenStart < safeEnd && safeEnd - tokenStart < MAX_TOKEN_HOLDBACK_CHARS) {
    const tailToken = raw.slice(tokenStart, safeEnd);
    if (isPotentialSecretToken(tailToken)) {
      safeEnd = Math.min(safeEnd, tokenStart);
    } else {
      // Also check after an inline punctuation boundary (`(`, `=`, `:`, `/`) so e.g. `(sk-proj-...`
      // or `key=sk-proj-...` is held back from its secret prefix.
      for (let i = tailToken.length - 1; i >= 0; i -= 1) {
        const ch = tailToken[i]!;
        if (ch === '(' || ch === '=' || ch === ':' || ch === '/') {
          const sub = tailToken.slice(i + 1);
          if (sub && isPotentialSecretToken(sub)) {
            safeEnd = Math.min(safeEnd, tokenStart + i + 1);
          }
          break;
        }
      }
    }
  }

  return safeEnd;
}

/**
 * Stateful O(N) bounded-window secret redactor for streaming deltas.
 * Holds back only the minimal trailing suffix that could still complete a secret pattern
 * (including multi-line PEM private key blocks and cross-chunk tokens), guaranteeing zero
 * unredacted secret bytes leave the redactor while keeping per-delta work O(1).
 */
export class StreamingSecretRedactor {
  private pending = '';
  private readonly options?: RedactSecretTextOptions;

  constructor(options?: RedactSecretTextOptions) {
    this.options = options;
  }

  push(chunk: string): string {
    if (!chunk) return '';
    this.pending += chunk;
    const safeEnd = findSafeSecretEmitEnd(this.pending);
    if (safeEnd <= 0) return '';
    const ready = this.pending.slice(0, safeEnd);
    this.pending = this.pending.slice(safeEnd);
    return redactSecretText(ready, this.options);
  }

  flush(): string {
    if (!this.pending) return '';
    const remaining = this.pending;
    this.pending = '';
    return redactSecretText(remaining, this.options);
  }
}

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function bytesPerPixelForColorType(colorType: number): number | null {
  if (colorType === 0) return 1; // Grayscale
  if (colorType === 2) return 3; // RGB
  if (colorType === 4) return 2; // Grayscale + Alpha
  if (colorType === 6) return 4; // RGBA
  return null;
}

/**
 * Masks sensitive rectangular regions directly inside a PNG buffer using pure Node.js zlib
 * (zero native C++ dependencies). Returns the original PNG untouched when no regions overlap
 * or if the input PNG uses an unsupported color/interlace format.
 */
export function redactPngRegions(
  png: Buffer,
  regions: readonly RedactRect[],
  options: { pad?: number } = {},
): { png: Buffer; redactedCount: number } {
  if (regions.length === 0 || png.length < 33 || !png.subarray(0, 8).equals(PNG_SIG)) {
    return { png, redactedCount: 0 };
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filterMethod = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];
  let ihdrData: Buffer | null = null;

  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) break;
    const data = png.subarray(dataStart, dataEnd);
    if (type === 'IHDR' && data.length >= 13) {
      ihdrData = Buffer.from(data);
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      compression = data[10]!;
      filterMethod = data[11]!;
      interlace = data[12]!;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  const bpp = bytesPerPixelForColorType(colorType);
  if (
    !ihdrData ||
    width <= 0 ||
    height <= 0 ||
    bitDepth !== 8 ||
    bpp === null ||
    compression !== 0 ||
    filterMethod !== 0 ||
    interlace !== 0 ||
    idatChunks.length === 0
  ) {
    return { png, redactedCount: 0 };
  }

  const pad = Math.max(0, Math.round(options.pad ?? 2));
  const clampedRects: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  for (const r of regions) {
    if (!Number.isFinite(r.x) || !Number.isFinite(r.y) || !Number.isFinite(r.width) || !Number.isFinite(r.height)) {
      continue;
    }
    if (r.width <= 0 || r.height <= 0) continue;
    const x0 = Math.max(0, Math.floor(r.x) - pad);
    const y0 = Math.max(0, Math.floor(r.y) - pad);
    const x1 = Math.min(width, Math.ceil(r.x + r.width) + pad);
    const y1 = Math.min(height, Math.ceil(r.y + r.height) + pad);
    if (x1 > x0 && y1 > y0) {
      clampedRects.push({ x0, y0, x1, y1 });
    }
  }
  if (clampedRects.length === 0) {
    return { png, redactedCount: 0 };
  }

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return { png, redactedCount: 0 };
  }

  const stride = width * bpp;
  const expectedLen = height * (1 + stride);
  if (inflated.length < expectedLen) {
    return { png, redactedCount: 0 };
  }

  const pixels = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y += 1) {
    const srcRowStart = y * (1 + stride);
    const filterType = inflated[srcRowStart]!;
    const dstRowStart = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const raw = inflated[srcRowStart + 1 + i]!;
      const left = i >= bpp ? pixels[dstRowStart + i - bpp]! : 0;
      const up = y > 0 ? pixels[dstRowStart - stride + i]! : 0;
      const upLeft = y > 0 && i >= bpp ? pixels[dstRowStart - stride + i - bpp]! : 0;
      let val: number;
      switch (filterType) {
        case 0:
          val = raw;
          break;
        case 1:
          val = (raw + left) & 0xff;
          break;
        case 2:
          val = (raw + up) & 0xff;
          break;
        case 3:
          val = (raw + ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          val = (raw + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          return { png, redactedCount: 0 };
      }
      pixels[dstRowStart + i] = val;
    }
  }

  const writePixel = (x: number, y: number, r: number, g: number, b: number) => {
    const idx = y * stride + x * bpp;
    if (bpp === 4) {
      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      pixels[idx + 3] = 255;
    } else if (bpp === 3) {
      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
    } else if (bpp === 2) {
      pixels[idx] = r;
      pixels[idx + 1] = 255;
    } else {
      pixels[idx] = r;
    }
  };

  for (const rect of clampedRects) {
    const rw = rect.x1 - rect.x0;
    const rh = rect.y1 - rect.y0;
    const barY0 = rect.y0 + Math.floor(rh / 2) - 1;
    const barY1 = Math.min(rect.y1 - 2, barY0 + 2);
    const barX0 = rect.x0 + Math.max(4, Math.floor(rw * 0.25));
    const barX1 = rect.x1 - Math.max(4, Math.floor(rw * 0.25));
    for (let y = rect.y0; y < rect.y1; y += 1) {
      const isBorderY = y === rect.y0 || y === rect.y1 - 1;
      for (let x = rect.x0; x < rect.x1; x += 1) {
        const isBorder = isBorderY || x === rect.x0 || x === rect.x1 - 1;
        if (isBorder) {
          writePixel(x, y, 51, 65, 85); // #334155 subtle border
        } else if (rw >= 16 && rh >= 10 && y >= barY0 && y <= barY1 && x >= barX0 && x <= barX1) {
          writePixel(x, y, 100, 116, 139); // #64748b minimal redaction bar
        } else {
          writePixel(x, y, 17, 24, 39); // #111827 privacy shield fill
        }
      }
    }
  }

  const rawOut = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const dst = y * (1 + stride);
    rawOut[dst] = 0; // Filter type 0 (None)
    pixels.copy(rawOut, dst + 1, y * stride, (y + 1) * stride);
  }

  const compressed = deflateSync(rawOut, { level: 6 });
  const encoded = Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdrData),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);

  return { png: encoded, redactedCount: clampedRects.length };
}

/**
 * Decode a non-interlaced 8-bit PNG buffer into tightly packed RGBA pixels (pure Node.js zlib).
 */
export function decodePngToRgba(
  png: Buffer,
): { width: number; height: number; data: Uint8Array<ArrayBuffer> } | null {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIG)) {
    return null;
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filterMethod = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) break;
    const data = png.subarray(dataStart, dataEnd);
    if (type === 'IHDR' && data.length >= 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      compression = data[10]!;
      filterMethod = data[11]!;
      interlace = data[12]!;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  const bpp = bytesPerPixelForColorType(colorType);
  if (
    width <= 0 ||
    height <= 0 ||
    bitDepth !== 8 ||
    bpp === null ||
    compression !== 0 ||
    filterMethod !== 0 ||
    interlace !== 0 ||
    idatChunks.length === 0
  ) {
    return null;
  }

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const stride = width * bpp;
  if (inflated.length < height * (1 + stride)) {
    return null;
  }

  const pixels = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y += 1) {
    const srcRowStart = y * (1 + stride);
    const filterType = inflated[srcRowStart]!;
    const dstRowStart = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const raw = inflated[srcRowStart + 1 + i]!;
      const left = i >= bpp ? pixels[dstRowStart + i - bpp]! : 0;
      const up = y > 0 ? pixels[dstRowStart - stride + i]! : 0;
      const upLeft = y > 0 && i >= bpp ? pixels[dstRowStart - stride + i - bpp]! : 0;
      let val: number;
      switch (filterType) {
        case 0:
          val = raw;
          break;
        case 1:
          val = (raw + left) & 0xff;
          break;
        case 2:
          val = (raw + up) & 0xff;
          break;
        case 3:
          val = (raw + ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          val = (raw + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          return null;
      }
      pixels[dstRowStart + i] = val;
    }
  }

  const rgba = new Uint8Array(new ArrayBuffer(width * height * 4));
  if (bpp === 4) {
    rgba.set(pixels);
  } else {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const src = y * stride + x * bpp;
        const dst = (y * width + x) * 4;
        if (bpp === 3) {
          rgba[dst] = pixels[src]!;
          rgba[dst + 1] = pixels[src + 1]!;
          rgba[dst + 2] = pixels[src + 2]!;
          rgba[dst + 3] = 255;
        } else if (bpp === 2) {
          const g = pixels[src]!;
          rgba[dst] = g;
          rgba[dst + 1] = g;
          rgba[dst + 2] = g;
          rgba[dst + 3] = pixels[src + 1]!;
        } else {
          const g = pixels[src]!;
          rgba[dst] = g;
          rgba[dst + 1] = g;
          rgba[dst + 2] = g;
          rgba[dst + 3] = 255;
        }
      }
    }
  }
  return { width, height, data: rgba };
}

/**
 * Encode tightly packed RGBA pixels into a standard 8-bit RGBA PNG buffer.
 */
export function encodeRgbaToPng(image: {
  width: number;
  height: number;
  data: Uint8Array;
}): Buffer {
  const { width, height, data } = image;
  const stride = width * 4;
  const rawOut = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const dst = y * (1 + stride);
    rawOut[dst] = 0; // Filter type 0 (None)
    const srcStart = y * stride;
    rawOut.set(data.subarray(srcStart, srcStart + stride), dst + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const compressed = deflateSync(rawOut, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clampRedactRects(
  width: number,
  height: number,
  regions: readonly RedactRect[],
  pad: number,
): Array<{ x0: number; y0: number; x1: number; y1: number }> {
  const clampedRects: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  for (const r of regions) {
    if (
      !Number.isFinite(r.x) ||
      !Number.isFinite(r.y) ||
      !Number.isFinite(r.width) ||
      !Number.isFinite(r.height)
    ) {
      continue;
    }
    if (r.width <= 0 || r.height <= 0) continue;
    const x0 = Math.max(0, Math.floor(r.x) - pad);
    const y0 = Math.max(0, Math.floor(r.y) - pad);
    const x1 = Math.min(width, Math.ceil(r.x + r.width) + pad);
    const y1 = Math.min(height, Math.ceil(r.y + r.height) + pad);
    if (x1 > x0 && y1 > y0) {
      clampedRects.push({ x0, y0, x1, y1 });
    }
  }
  return clampedRects;
}

/**
 * Masks sensitive rectangles directly in-place on an RGBA image buffer.
 * Returns the number of overlapping rectangles masked.
 */
function maskRgbaRegions(
  image: RgbaBufferImage,
  regions: readonly RedactRect[],
  options: { pad?: number } = {},
): number {
  if (regions.length === 0) return 0;
  const { width, height, data } = image;
  const pad = Math.max(0, Math.round(options.pad ?? 2));
  const clampedRects = clampRedactRects(width, height, regions, pad);
  if (clampedRects.length === 0) return 0;

  const stride = width * 4;
  for (const rect of clampedRects) {
    const rw = rect.x1 - rect.x0;
    const rh = rect.y1 - rect.y0;
    const barY0 = rect.y0 + Math.floor(rh / 2) - 1;
    const barY1 = Math.min(rect.y1 - 2, barY0 + 2);
    const barX0 = rect.x0 + Math.max(4, Math.floor(rw * 0.25));
    const barX1 = rect.x1 - Math.max(4, Math.floor(rw * 0.25));
    for (let y = rect.y0; y < rect.y1; y += 1) {
      const isBorderY = y === rect.y0 || y === rect.y1 - 1;
      for (let x = rect.x0; x < rect.x1; x += 1) {
        const isBorder = isBorderY || x === rect.x0 || x === rect.x1 - 1;
        const idx = y * stride + x * 4;
        if (isBorder) {
          data[idx] = 51;
          data[idx + 1] = 65;
          data[idx + 2] = 85;
          data[idx + 3] = 255;
        } else if (rw >= 16 && rh >= 10 && y >= barY0 && y <= barY1 && x >= barX0 && x <= barX1) {
          data[idx] = 100;
          data[idx + 1] = 116;
          data[idx + 2] = 139;
          data[idx + 3] = 255;
        } else {
          data[idx] = 17;
          data[idx + 1] = 24;
          data[idx + 2] = 39;
          data[idx + 3] = 255;
        }
      }
    }
  }
  return clampedRects.length;
}

export interface RedactAndCropPngOptions {
  regions?: readonly RedactRect[];
  pad?: number;
  cropRegion: CropRegion;
  viewport?: { width: number; height: number };
  outputFormat: 'png' | 'jpeg';
  quality?: number;
}

export interface RedactAndCropPngResult {
  data: Buffer;
  format: 'png' | 'jpeg';
  redactedCount: number;
}

/**
 * Synchronous single-pass PNG decode -> RGBA redaction -> region crop -> PNG/JPEG encode.
 * Always preserves PNG output whenever `redactedCount > 0`, even if JPEG was requested.
 */
export function redactAndCropPngSync(
  png: Buffer,
  options: RedactAndCropPngOptions,
): RedactAndCropPngResult {
  const decoded = decodePngToRgba(png);
  if (!decoded) {
    return { data: png, format: 'png', redactedCount: 0 };
  }
  const regions = options.regions ?? [];
  const redactedCount =
    regions.length > 0 ? maskRgbaRegions(decoded, regions, { pad: options.pad }) : 0;

  const vp = options.viewport;
  const scaleX = vp && vp.width > 0 ? decoded.width / vp.width : 1;
  const scaleY = vp && vp.height > 0 ? decoded.height / vp.height : 1;
  const { image: cropped } = cropRgbaImage(decoded, {
    x: options.cropRegion.x * scaleX,
    y: options.cropRegion.y * scaleY,
    width: options.cropRegion.width * scaleX,
    height: options.cropRegion.height * scaleY,
  });

  if (options.outputFormat === 'png' || redactedCount > 0) {
    return {
      data: encodeRgbaToPng(cropped),
      format: 'png',
      redactedCount,
    };
  }
  return {
    data: encodeJPEG(cropped, options.quality ?? 82),
    format: 'jpeg',
    redactedCount,
  };
}

interface PngWorkerReply {
  id: number;
  ok: boolean;
  buffer?: ArrayBuffer;
  format?: 'png' | 'jpeg';
  redactedCount?: number;
  error?: string;
}

let pngWorker: Worker | null = null;
let pngWorkerSeq = 0;
let pngWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null;
const pngWorkerPending = new Map<
  number,
  {
    resolve: (reply: { buffer: ArrayBuffer; format?: 'png' | 'jpeg'; redactedCount: number }) => void;
    reject: (err: Error) => void;
  }
>();

function resolvePngWorkerUrl(): URL | null {
  try {
    const sibling = new URL('./png-worker.js', import.meta.url);
    if (existsSync(fileURLToPath(sibling))) {
      return sibling;
    }
    const compiled = new URL('../dist/png-worker.js', import.meta.url);
    if (existsSync(fileURLToPath(compiled))) {
      return compiled;
    }
  } catch {
    // Ignore non-file URLs
  }
  return null;
}

function teardownPngWorker(err?: Error): void {
  if (pngWorkerIdleTimer) {
    clearTimeout(pngWorkerIdleTimer);
    pngWorkerIdleTimer = null;
  }
  const w = pngWorker;
  pngWorker = null;
  if (w) {
    void w.terminate().catch(() => null);
  }
  if (err) {
    for (const entry of pngWorkerPending.values()) {
      entry.reject(err);
    }
    pngWorkerPending.clear();
  }
}

function schedulePngWorkerIdle(): void {
  if (pngWorkerIdleTimer) {
    clearTimeout(pngWorkerIdleTimer);
    pngWorkerIdleTimer = null;
  }
  if (!pngWorker || pngWorkerPending.size > 0) return;
  pngWorker.unref();
  pngWorkerIdleTimer = setTimeout(() => {
    if (pngWorkerPending.size === 0) {
      teardownPngWorker();
    }
  }, 30_000);
  pngWorkerIdleTimer.unref();
}

export function shutdownPngWorker(): void {
  teardownPngWorker(new Error('PNG worker shut down'));
}

function getOrSpawnPngWorker(workerUrl: URL): Worker {
  if (!pngWorker) {
    const w = new Worker(workerUrl);
    w.on('message', (msg: PngWorkerReply) => {
      const entry = pngWorkerPending.get(msg.id);
      if (!entry) return;
      pngWorkerPending.delete(msg.id);
      schedulePngWorkerIdle();
      if (msg.ok && msg.buffer) {
        entry.resolve({
          buffer: msg.buffer,
          format: msg.format,
          redactedCount: msg.redactedCount ?? 0,
        });
      } else {
        entry.reject(new Error(msg.error || 'PNG worker failed'));
      }
    });
    w.on('error', (err) => {
      if (pngWorker === w) {
        teardownPngWorker(err instanceof Error ? err : new Error(String(err)));
      }
    });
    w.on('exit', (code) => {
      if (pngWorker === w) {
        teardownPngWorker(new Error(`PNG worker exited (code ${code})`));
      }
    });
    pngWorker = w;
  }
  if (pngWorkerIdleTimer) {
    clearTimeout(pngWorkerIdleTimer);
    pngWorkerIdleTimer = null;
  }
  pngWorker.ref();
  return pngWorker;
}

function clonePlainRegions(regions: readonly RedactRect[]): RedactRect[] {
  return regions.map((r) => ({
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
  }));
}

/**
 * Off-main-thread PNG redaction via a lazily-spawned Node `worker_threads` worker so
 * synchronous inflateSync/scanline-unfilter/deflateSync never stalls the 120 FPS DisplayMux loop.
 * Transparently falls back to synchronous `redactPngRegions` if the compiled worker script is unavailable.
 */
export async function redactPngRegionsAsync(
  png: Buffer,
  regions: readonly RedactRect[],
  options: { pad?: number } = {},
): Promise<{ png: Buffer; redactedCount: number }> {
  if (regions.length === 0 || png.length < 33 || !png.subarray(0, 8).equals(PNG_SIG)) {
    return { png, redactedCount: 0 };
  }
  const workerUrl = resolvePngWorkerUrl();
  if (!workerUrl) {
    return redactPngRegions(png, regions, options);
  }
  try {
    const w = getOrSpawnPngWorker(workerUrl);
    const id = ++pngWorkerSeq;
    const copy = new Uint8Array(png.byteLength);
    copy.set(png);
    const reply = await new Promise<{
      buffer: ArrayBuffer;
      format?: 'png' | 'jpeg';
      redactedCount: number;
    }>((resolve, reject) => {
      pngWorkerPending.set(id, { resolve, reject });
      try {
        w.postMessage(
          {
            id,
            op: 'redact',
            buffer: copy.buffer,
            regions: clonePlainRegions(regions),
            pad: options.pad,
          },
          [copy.buffer],
        );
      } catch (err) {
        pngWorkerPending.delete(id);
        schedulePngWorkerIdle();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    return {
      png: Buffer.from(reply.buffer),
      redactedCount: reply.redactedCount,
    };
  } catch {
    return redactPngRegions(png, regions, options);
  }
}

/**
 * Off-main-thread fused PNG decode -> RGBA redaction -> region crop -> PNG/JPEG encode.
 * Avoids double inflate/deflate on redacted CDP region crops and keeps the main event loop free.
 * Transparently falls back to `redactAndCropPngSync` if the compiled worker script is unavailable.
 */
export async function redactAndCropPngAsync(
  png: Buffer,
  options: RedactAndCropPngOptions,
): Promise<RedactAndCropPngResult> {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIG)) {
    return { data: png, format: 'png', redactedCount: 0 };
  }
  const workerUrl = resolvePngWorkerUrl();
  if (!workerUrl) {
    return redactAndCropPngSync(png, options);
  }
  try {
    const w = getOrSpawnPngWorker(workerUrl);
    const id = ++pngWorkerSeq;
    const copy = new Uint8Array(png.byteLength);
    copy.set(png);
    const regions = options.regions ?? [];
    const reply = await new Promise<{
      buffer: ArrayBuffer;
      format?: 'png' | 'jpeg';
      redactedCount: number;
    }>((resolve, reject) => {
      pngWorkerPending.set(id, { resolve, reject });
      try {
        w.postMessage(
          {
            id,
            op: 'redactAndCrop',
            buffer: copy.buffer,
            regions: clonePlainRegions(regions),
            pad: options.pad,
            cropRegion: {
              x: options.cropRegion.x,
              y: options.cropRegion.y,
              width: options.cropRegion.width,
              height: options.cropRegion.height,
            },
            viewport: options.viewport
              ? { width: options.viewport.width, height: options.viewport.height }
              : undefined,
            outputFormat: options.outputFormat,
            quality: options.quality,
          },
          [copy.buffer],
        );
      } catch (err) {
        pngWorkerPending.delete(id);
        schedulePngWorkerIdle();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    return {
      data: Buffer.from(reply.buffer),
      format: reply.format ?? 'png',
      redactedCount: reply.redactedCount,
    };
  } catch {
    return redactAndCropPngSync(png, options);
  }
}
