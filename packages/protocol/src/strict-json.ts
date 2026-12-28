export type StrictJsonErrorCode =
  | 'STRICT_JSON_TOO_LARGE'
  | 'STRICT_JSON_NULL_BYTE'
  | 'STRICT_JSON_MAX_DEPTH'
  | 'STRICT_JSON_DUPLICATE_KEY'
  | 'STRICT_JSON_KEY_CASE_COLLISION'
  | 'STRICT_JSON_SYNTAX'
  | 'STRICT_JSON_NOT_OBJECT';

export class StrictJsonError extends Error {
  readonly code: StrictJsonErrorCode;
  readonly statusCode: number;

  constructor(code: StrictJsonErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'StrictJsonError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const DEFAULT_STRICT_JSON_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_STRICT_JSON_MAX_DEPTH = 32;

/**
 * Security-sensitive control-plane object keys where case-insensitive collisions
 * (e.g. `tool` + `Tool` or `method` + `METHOD`) could cause cross-language parser
 * ambiguity (CVE-2026-158226 / CVE-2026-158227 class).
 */
export const DEFAULT_CASE_SENSITIVE_SECURITY_KEYS: ReadonlySet<string> = new Set([
  'method',
  'tool',
  'name',
  'params',
  'arguments',
  'input',
  'type',
  'action',
  'command',
  'cmd',
  'token',
  'auth',
  'authorization',
  'secret',
  'apikey',
  'api_key',
  'role',
  'userid',
  'user_id',
  'client',
  'clientid',
  'client_id',
  'sessionid',
  'session_id',
  'host',
  'origin',
  'url',
  'path',
  'cwd',
  'permissions',
  'readonly',
  'allow',
  'deny',
  'policy',
  'mode',
  'alloweddomains',
  'allowed_domains',
  'allowedchatids',
  'allowed_chat_ids',
  'bottoken',
  'bot_token',
  'id',
  'jsonrpc',
  'call_id',
  'callid',
]);

export interface ParseStrictControlJsonOptions {
  maxBytes?: number;
  maxDepth?: number;
  requireObject?: boolean;
  /** When true, reject ANY case-insensitive key collision in the same object. Defaults to security keys only. */
  rejectAllCaseCollisions?: boolean;
  /** Custom lowercase key set for case-collision checks when `rejectAllCaseCollisions` is false. */
  caseSensitiveKeys?: ReadonlySet<string>;
}

const enum ContainerKind {
  Object = 1,
  Array = 2,
}

interface ObjectFrame {
  kind: ContainerKind.Object;
  exactKeys: Set<string>;
  lowerKeys: Map<string, string>;
  expecting: 'key_or_end' | 'key' | 'colon' | 'value' | 'comma_or_end';
}

interface ArrayFrame {
  kind: ContainerKind.Array;
  expecting: 'value_or_end' | 'value' | 'comma_or_end';
}

type Frame = ObjectFrame | ArrayFrame;

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function parseHex4(raw: string, offset: number): number {
  let val = 0;
  for (let i = 0; i < 4; i += 1) {
    const c = raw.charCodeAt(offset + i);
    let digit = -1;
    if (c >= 0x30 && c <= 0x39) digit = c - 0x30;
    else if (c >= 0x41 && c <= 0x46) digit = c - 0x41 + 10;
    else if (c >= 0x61 && c <= 0x66) digit = c - 0x61 + 10;
    if (digit < 0) {
      throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Invalid Unicode escape in JSON string');
    }
    val = (val << 4) | digit;
  }
  return val;
}

/**
 * Scan and decode a JSON string token starting at `start` (which must point to `"`).
 * Rejects unescaped control chars and both literal and escaped `\u0000` NUL bytes.
 */
function scanJsonString(raw: string, start: number): { value: string; nextIndex: number } {
  const len = raw.length;
  let i = start + 1;
  let out = '';
  let chunkStart = i;

  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (ch === 0x22) {
      // Closing quote
      if (chunkStart < i) {
        out += raw.slice(chunkStart, i);
      }
      return { value: out, nextIndex: i + 1 };
    }
    if (ch === 0x00) {
      throw new StrictJsonError('STRICT_JSON_NULL_BYTE', 'JSON string contains NUL byte');
    }
    if (ch < 0x20) {
      throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Unescaped control character in JSON string');
    }
    if (ch === 0x5c) {
      // Backslash escape
      if (chunkStart < i) {
        out += raw.slice(chunkStart, i);
      }
      i += 1;
      if (i >= len) {
        throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Unterminated escape in JSON string');
      }
      const esc = raw.charCodeAt(i);
      switch (esc) {
        case 0x22:
          out += '"';
          i += 1;
          break;
        case 0x5c:
          out += '\\';
          i += 1;
          break;
        case 0x2f:
          out += '/';
          i += 1;
          break;
        case 0x62:
          out += '\b';
          i += 1;
          break;
        case 0x66:
          out += '\f';
          i += 1;
          break;
        case 0x6e:
          out += '\n';
          i += 1;
          break;
        case 0x72:
          out += '\r';
          i += 1;
          break;
        case 0x74:
          out += '\t';
          i += 1;
          break;
        case 0x75: {
          if (i + 4 >= len) {
            throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Truncated Unicode escape in JSON string');
          }
          const codeUnit = parseHex4(raw, i + 1);
          if (codeUnit === 0x0000) {
            throw new StrictJsonError(
              'STRICT_JSON_NULL_BYTE',
              'JSON string contains escaped \\u0000 NUL byte',
            );
          }
          out += String.fromCharCode(codeUnit);
          i += 5;
          break;
        }
        default:
          throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Invalid escape character in JSON string');
      }
      chunkStart = i;
      continue;
    }
    i += 1;
  }

  throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Unterminated JSON string');
}

function scanPrimitiveEnd(raw: string, start: number): number {
  const len = raw.length;
  let i = start;
  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (
      isJsonWhitespace(ch) ||
      ch === 0x2c || // ,
      ch === 0x3a || // :
      ch === 0x5d || // ]
      ch === 0x7d // }
    ) {
      break;
    }
    if (ch === 0x00) {
      throw new StrictJsonError('STRICT_JSON_NULL_BYTE', 'JSON payload contains NUL byte');
    }
    i += 1;
  }
  return i;
}

function validateStrictJsonStructure(
  raw: string,
  maxDepth: number,
  rejectAllCaseCollisions: boolean,
  securityKeys: ReadonlySet<string>,
): void {
  const len = raw.length;
  const stack: Frame[] = [];
  let rootValueSeen = false;
  let i = 0;

  const completeValue = () => {
    if (stack.length === 0) {
      rootValueSeen = true;
      return;
    }
    const top = stack[stack.length - 1]!;
    if (top.kind === ContainerKind.Object) {
      top.expecting = 'comma_or_end';
    } else {
      top.expecting = 'comma_or_end';
    }
  };

  while (i < len) {
    while (i < len && isJsonWhitespace(raw.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) break;

    const ch = raw.charCodeAt(i);
    if (ch === 0x00) {
      throw new StrictJsonError('STRICT_JSON_NULL_BYTE', 'JSON payload contains NUL byte');
    }

    const top = stack.length > 0 ? stack[stack.length - 1] : undefined;

    if (!top) {
      if (rootValueSeen) {
        throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Unexpected trailing token in JSON');
      }
    } else if (top.kind === ContainerKind.Object) {
      if (top.expecting === 'key_or_end' && ch === 0x7d) {
        stack.pop();
        i += 1;
        completeValue();
        continue;
      }
      if (top.expecting === 'comma_or_end') {
        if (ch === 0x7d) {
          stack.pop();
          i += 1;
          completeValue();
          continue;
        }
        if (ch === 0x2c) {
          top.expecting = 'key';
          i += 1;
          continue;
        }
        throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Expected "," or "}" in JSON object');
      }
      if (top.expecting === 'key_or_end' || top.expecting === 'key') {
        if (ch !== 0x22) {
          throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Expected string key in JSON object');
        }
        const { value: key, nextIndex } = scanJsonString(raw, i);
        if (top.exactKeys.has(key)) {
          throw new StrictJsonError(
            'STRICT_JSON_DUPLICATE_KEY',
            `Duplicate JSON object key rejected: "${key}"`,
          );
        }
        const lowerKey = key.toLowerCase();
        const prevCaseKey = top.lowerKeys.get(lowerKey);
        if (
          prevCaseKey !== undefined &&
          (rejectAllCaseCollisions || securityKeys.has(lowerKey))
        ) {
          throw new StrictJsonError(
            'STRICT_JSON_KEY_CASE_COLLISION',
            `Case-colliding JSON object keys rejected: "${prevCaseKey}" and "${key}"`,
          );
        }
        top.exactKeys.add(key);
        top.lowerKeys.set(lowerKey, key);
        top.expecting = 'colon';
        i = nextIndex;
        continue;
      }
      if (top.expecting === 'colon') {
        if (ch !== 0x3a) {
          throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Expected ":" after JSON object key');
        }
        top.expecting = 'value';
        i += 1;
        continue;
      }
      // top.expecting === 'value': fall through to value parser
    } else {
      // Array frame
      if (top.expecting === 'value_or_end' && ch === 0x5d) {
        stack.pop();
        i += 1;
        completeValue();
        continue;
      }
      if (top.expecting === 'comma_or_end') {
        if (ch === 0x5d) {
          stack.pop();
          i += 1;
          completeValue();
          continue;
        }
        if (ch === 0x2c) {
          top.expecting = 'value';
          i += 1;
          continue;
        }
        throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Expected "," or "]" in JSON array');
      }
      // value_or_end or value: fall through to value parser
    }

    // Parse a JSON value
    if (ch === 0x7b) {
      if (stack.length + 1 > maxDepth) {
        throw new StrictJsonError(
          'STRICT_JSON_MAX_DEPTH',
          `JSON nesting depth exceeds maximum allowed depth (${maxDepth})`,
        );
      }
      stack.push({
        kind: ContainerKind.Object,
        exactKeys: new Set<string>(),
        lowerKeys: new Map<string, string>(),
        expecting: 'key_or_end',
      });
      i += 1;
      continue;
    }
    if (ch === 0x5b) {
      if (stack.length + 1 > maxDepth) {
        throw new StrictJsonError(
          'STRICT_JSON_MAX_DEPTH',
          `JSON nesting depth exceeds maximum allowed depth (${maxDepth})`,
        );
      }
      stack.push({
        kind: ContainerKind.Array,
        expecting: 'value_or_end',
      });
      i += 1;
      continue;
    }
    if (ch === 0x22) {
      const { nextIndex } = scanJsonString(raw, i);
      i = nextIndex;
      completeValue();
      continue;
    }
    // Primitive literal (number, true, false, null)
    const end = scanPrimitiveEnd(raw, i);
    if (end === i) {
      throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Unexpected token in JSON');
    }
    i = end;
    completeValue();
  }

  if (stack.length > 0 || !rootValueSeen) {
    throw new StrictJsonError('STRICT_JSON_SYNTAX', 'Unexpected end of JSON input');
  }
}

/**
 * Strictly parse security-sensitive control-plane JSON payloads before handing
 * raw text to V8 `JSON.parse`:
 * - Enforces byte-length cap (`maxBytes`) and container nesting depth (`maxDepth`)
 *   prior to `JSON.parse` (defense-in-depth against deep-nesting UAF CVE-2026-143945).
 * - Rejects literal and escaped `\u0000` NUL bytes.
 * - Rejects duplicate object keys and case-colliding security-sensitive keys
 *   (CVE-2026-158226 / CVE-2026-158227).
 */
function utf8ByteLength(raw: string): number {
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(raw, 'utf8');
  }
  return new TextEncoder().encode(raw).byteLength;
}

export function parseStrictControlJson<T = unknown>(
  raw: string,
  opts?: ParseStrictControlJsonOptions,
): T {
  if (typeof raw !== 'string') {
    throw new StrictJsonError('STRICT_JSON_SYNTAX', 'JSON input must be a string');
  }
  const maxBytes = opts?.maxBytes ?? DEFAULT_STRICT_JSON_MAX_BYTES;
  const maxDepth = opts?.maxDepth ?? DEFAULT_STRICT_JSON_MAX_DEPTH;
  if (utf8ByteLength(raw) > maxBytes) {
    throw new StrictJsonError(
      'STRICT_JSON_TOO_LARGE',
      `JSON payload exceeds ${maxBytes} byte limit`,
      413,
    );
  }
  if (raw.includes('\u0000')) {
    throw new StrictJsonError('STRICT_JSON_NULL_BYTE', 'JSON payload contains NUL byte');
  }

  validateStrictJsonStructure(
    raw,
    Math.max(1, maxDepth),
    Boolean(opts?.rejectAllCaseCollisions),
    opts?.caseSensitiveKeys ?? DEFAULT_CASE_SENSITIVE_SECURITY_KEYS,
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new StrictJsonError(
      'STRICT_JSON_SYNTAX',
      err instanceof Error ? err.message : 'Invalid JSON syntax',
    );
  }

  if (opts?.requireObject) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new StrictJsonError('STRICT_JSON_NOT_OBJECT', 'JSON body must be an object');
    }
  }

  return parsed as T;
}
