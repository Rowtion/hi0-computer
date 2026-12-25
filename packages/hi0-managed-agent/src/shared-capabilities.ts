import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { FxAgentHostTool } from 'libfx';
import { redactSecrets } from './untrusted.js';
import type { ManagedScheduledCadence } from './scheduled-tasks.js';
import type {
  ForgetUserProfileResult,
  ManagedHistoryRecallItem,
  RememberUserProfileResult,
} from './user-memory.js';

export type SharedCapabilityExposure = 'both' | 'voice_only' | 'worker_only';

export type SharedCapabilitySurface = 'live_voice' | 'text_worker';

export interface SharedCapabilityContext {
  readonly surface: SharedCapabilitySurface;
  readonly sessionId: string;
  readonly signal?: AbortSignal;
}

export interface LiveFunctionToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface SharedCapabilitySpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  /** Surfaces that automatically receive this tool (`'both'` exports to Live Voice AND libfx text/worker). */
  readonly exposure: SharedCapabilityExposure;
  /** Safe to retry on durable crash recovery (`libfx` tool metadata). */
  readonly idempotent?: boolean;
  /** Mutates external state; serialized in `libfx` when true. */
  readonly writes?: boolean;
  readonly execute: (
    args: Record<string, unknown>,
    ctx: SharedCapabilityContext,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

/**
 * Single Source of Truth tool registry shared between Hi0's fast Live Voice model
 * (`GeminiLiveDuplexTransport`) and durable text/worker agent (`libfx`).
 *
 * Each everyday capability is declared once with its JSON Schema and executor, then
 * projected automatically into both surfaces based on `exposure`.
 */
export class SharedCapabilityRegistry {
  private readonly specs = new Map<string, SharedCapabilitySpec>();

  register(spec: SharedCapabilitySpec): this {
    const cleanName = spec.name.trim();
    if (!cleanName) {
      throw new Error('SharedCapabilitySpec.name must be non-empty');
    }
    this.specs.set(cleanName, {
      ...spec,
      name: cleanName,
    });
    return this;
  }

  registerMany(list: readonly SharedCapabilitySpec[]): this {
    for (const item of list) {
      this.register(item);
    }
    return this;
  }

  has(name: string): boolean {
    return this.specs.has(name);
  }

  get(name: string): SharedCapabilitySpec | undefined {
    return this.specs.get(name);
  }

  list(surface?: SharedCapabilitySurface): SharedCapabilitySpec[] {
    const out: SharedCapabilitySpec[] = [];
    for (const spec of this.specs.values()) {
      if (!surface) {
        out.push(spec);
        continue;
      }
      if (
        spec.exposure === 'both' ||
        (surface === 'live_voice' && spec.exposure === 'voice_only') ||
        (surface === 'text_worker' && spec.exposure === 'worker_only')
      ) {
        out.push(spec);
      }
    }
    return out;
  }

  toLiveFunctionSpecs(): LiveFunctionToolDeclaration[] {
    return this.list('live_voice').map((spec) => ({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
    }));
  }

  toFxHostTools(): FxAgentHostTool[] {
    return this.list('text_worker').map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.parameters as FxAgentHostTool['inputSchema'],
      idempotent: spec.idempotent ?? false,
      writes: spec.writes ?? !(spec.idempotent ?? false),
      execute: async (rawInput, toolCtx) => {
        const args =
          rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
            ? (rawInput as Record<string, unknown>)
            : {};
        const ctxObj =
          toolCtx?.context && typeof toolCtx.context === 'object' && !Array.isArray(toolCtx.context)
            ? (toolCtx.context as Record<string, unknown>)
            : null;
        const sessionId =
          typeof ctxObj?.hi0SessionId === 'string' && ctxObj.hi0SessionId.trim()
            ? ctxObj.hi0SessionId.trim()
            : toolCtx?.sessionId || 'text_session';
        return this.execute(spec.name, args, {
          surface: 'text_worker',
          sessionId,
          signal: toolCtx?.signal,
        });
      },
    }));
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: SharedCapabilityContext,
  ): Promise<Record<string, unknown>> {
    const spec = this.specs.get(name);
    if (!spec) {
      return { ok: false, error: 'unknown_shared_capability', name };
    }
    try {
      const result = await spec.execute(args, ctx);
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        return result;
      }
      return { ok: true, value: result };
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      return { ok: false, error: message || 'capability_execution_failed' };
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Local & World Clock (`get_current_time`)
// ---------------------------------------------------------------------------

export interface LocalTimeInfo {
  /** Human-readable date and time, e.g. `2026-12-22 00:25:10` */
  localDateTime: string;
  /** Calendar date `YYYY-MM-DD` */
  date: string;
  /** 24-hour clock `HH:MM:SS` */
  time: string;
  /** English weekday name, e.g. `Tuesday` */
  weekday: string;
  /** IANA timezone identifier, e.g. `Asia/Shanghai` */
  timezone: string;
  /** UTC offset, e.g. `UTC+08:00` */
  utcOffset: string;
  /** Single-line summary, e.g. `2026-12-22 00:25:10 (Tuesday, Asia/Shanghai, UTC+08:00)` */
  formatted: string;
  /** ISO-8601 UTC timestamp */
  isoUtc: string;
}

const TIMEZONE_ALIASES: Record<string, string> = {
  utc: 'UTC',
  gmt: 'UTC',
  beijing: 'Asia/Shanghai',
  shanghai: 'Asia/Shanghai',
  china: 'Asia/Shanghai',
  shenzhen: 'Asia/Shanghai',
  guangzhou: 'Asia/Shanghai',
  hangzhou: 'Asia/Shanghai',
  chengdu: 'Asia/Shanghai',
  北京: 'Asia/Shanghai',
  上海: 'Asia/Shanghai',
  中国: 'Asia/Shanghai',
  深圳: 'Asia/Shanghai',
  香港: 'Asia/Hong_Kong',
  hongkong: 'Asia/Hong_Kong',
  'hong kong': 'Asia/Hong_Kong',
  taipei: 'Asia/Taipei',
  台北: 'Asia/Taipei',
  tokyo: 'Asia/Tokyo',
  japan: 'Asia/Tokyo',
  东京: 'Asia/Tokyo',
  日本: 'Asia/Tokyo',
  seoul: 'Asia/Seoul',
  korea: 'Asia/Seoul',
  首尔: 'Asia/Seoul',
  韩国: 'Asia/Seoul',
  singapore: 'Asia/Singapore',
  新加坡: 'Asia/Singapore',
  sydney: 'Australia/Sydney',
  悉尼: 'Australia/Sydney',
  london: 'Europe/London',
  uk: 'Europe/London',
  伦敦: 'Europe/London',
  英国: 'Europe/London',
  paris: 'Europe/Paris',
  巴黎: 'Europe/Paris',
  berlin: 'Europe/Berlin',
  柏林: 'Europe/Berlin',
  newyork: 'America/New_York',
  'new york': 'America/New_York',
  nyc: 'America/New_York',
  est: 'America/New_York',
  edt: 'America/New_York',
  纽约: 'America/New_York',
  美东: 'America/New_York',
  losangeles: 'America/Los_Angeles',
  'los angeles': 'America/Los_Angeles',
  sanfrancisco: 'America/Los_Angeles',
  'san francisco': 'America/Los_Angeles',
  sf: 'America/Los_Angeles',
  california: 'America/Los_Angeles',
  pst: 'America/Los_Angeles',
  pdt: 'America/Los_Angeles',
  洛杉矶: 'America/Los_Angeles',
  旧金山: 'America/Los_Angeles',
  加州: 'America/Los_Angeles',
  美西: 'America/Los_Angeles',
  chicago: 'America/Chicago',
  芝加哥: 'America/Chicago',
  toronto: 'America/Toronto',
  多伦多: 'America/Toronto',
  vancouver: 'America/Vancouver',
  温哥华: 'America/Vancouver',
  dubai: 'Asia/Dubai',
  迪拜: 'Asia/Dubai',
};

export function resolveTimezoneName(raw?: string | null): string | null {
  const clean = (raw ?? '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const aliased = TIMEZONE_ALIASES[lower] ?? TIMEZONE_ALIASES[clean] ?? clean;
  try {
    // Validate with Intl.DateTimeFormat
    new Intl.DateTimeFormat('en-US', { timeZone: aliased }).format(new Date(0));
    return aliased;
  } catch {
    return null;
  }
}

function formatUtcOffsetForTimeZone(now: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    }).formatToParts(now);
    const raw = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
    if (raw === 'GMT' || raw === 'UTC') return 'UTC+00:00';
    const match = raw.match(/^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/);
    if (match) {
      const sign = match[1]!;
      const hh = match[2]!.padStart(2, '0');
      const mm = (match[3] ?? '00').padStart(2, '0');
      return `UTC${sign}${hh}:${mm}`;
    }
  } catch {
    // Fall back to local offset calculation below
  }
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const offsetMinutes = -now.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMinutes);
  return `UTC${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`;
}

export function formatCurrentLocalTimeInfo(
  now: Date = new Date(),
  requestedTimezone?: string | null,
): LocalTimeInfo {
  const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const resolvedTz = requestedTimezone ? resolveTimezoneName(requestedTimezone) : null;
  const timeZone = resolvedTz ?? systemTz;

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const byType = new Map(parts.map((p) => [p.type, p.value]));
  const year = byType.get('year') ?? String(now.getFullYear());
  const month = byType.get('month') ?? String(now.getMonth() + 1).padStart(2, '0');
  const day = byType.get('day') ?? String(now.getDate()).padStart(2, '0');
  const rawHour = byType.get('hour') ?? String(now.getHours()).padStart(2, '0');
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = byType.get('minute') ?? String(now.getMinutes()).padStart(2, '0');
  const second = byType.get('second') ?? String(now.getSeconds()).padStart(2, '0');

  const date = `${year}-${month}-${day}`;
  const time = `${hour}:${minute}:${second}`;
  const localDateTime = `${date} ${time}`;
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(now);
  const utcOffset = formatUtcOffsetForTimeZone(now, timeZone);

  return {
    localDateTime,
    date,
    time,
    weekday,
    timezone: timeZone,
    utcOffset,
    formatted: `${localDateTime} (${weekday}, ${timeZone}, ${utcOffset})`,
    isoUtc: now.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 2. Safe Calculator, Date Arithmetic & Unit Converter (`calculate`)
// ---------------------------------------------------------------------------

type MathToken =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; value: string }
  | { kind: 'op'; value: '+' | '-' | '*' | '/' | '%' | '^' }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' };

const MATH_CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
  tau: Math.PI * 2,
};

const MATH_FUNCTIONS: Record<string, (...args: number[]) => number> = {
  sqrt: (x) => Math.sqrt(x),
  abs: (x) => Math.abs(x),
  round: (x, digits = 0) => {
    const f = 10 ** Math.max(0, Math.min(12, Math.trunc(digits)));
    return Math.round(x * f) / f;
  },
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  min: (...xs) => Math.min(...xs),
  max: (...xs) => Math.max(...xs),
  pow: (a, b) => a ** b,
  log: (x) => Math.log10(x),
  log10: (x) => Math.log10(x),
  ln: (x) => Math.log(x),
  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  tan: (x) => Math.tan(x),
};

function tokenizeMathExpression(raw: string): MathToken[] {
  // Normalize friendly Unicode operators & strip thousands separators inside numbers
  const expr = raw
    .replace(/[×✕]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/[−–—]/g, '-')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/，/g, ',')
    .replace(/(?<=\d),(?=\d{3}\b)/g, '')
    .trim();

  if (expr.length === 0) throw new Error('Empty expression');
  if (expr.length > 256) throw new Error('Expression too long');

  const tokens: MathToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      let sawDot = false;
      while (j < expr.length && (/[0-9]/.test(expr[j]!) || (!sawDot && expr[j] === '.'))) {
        if (expr[j] === '.') sawDot = true;
        j += 1;
      }
      if (j < expr.length && (expr[j] === 'e' || expr[j] === 'E')) {
        const expStart = j;
        j += 1;
        if (expr[j] === '+' || expr[j] === '-') j += 1;
        const digitStart = j;
        while (j < expr.length && /[0-9]/.test(expr[j]!)) j += 1;
        if (j === digitStart) j = expStart;
      }
      const numStr = expr.slice(i, j);
      const val = Number(numStr);
      if (!Number.isFinite(val)) throw new Error(`Invalid number: ${numStr}`);
      tokens.push({ kind: 'num', value: val });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j]!)) j += 1;
      tokens.push({ kind: 'ident', value: expr.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    if (ch === '*' && expr[i + 1] === '*') {
      tokens.push({ kind: 'op', value: '^' });
      i += 2;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      i += 1;
      continue;
    }
    throw new Error(`Unsupported character: ${ch}`);
  }
  return tokens;
}

export function evaluateMathExpression(raw: string): number {
  const tokens = tokenizeMathExpression(raw);
  let pos = 0;

  const peek = (): MathToken | undefined => tokens[pos];
  const consume = (): MathToken => {
    const tok = tokens[pos];
    if (!tok) throw new Error('Unexpected end of expression');
    pos += 1;
    return tok;
  };

  const parseAddSub = (): number => {
    let left = parseMulDiv();
    while (true) {
      const tok = peek();
      if (tok?.kind === 'op' && (tok.value === '+' || tok.value === '-')) {
        consume();
        const right = parseMulDiv();
        left = tok.value === '+' ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): number => {
    let left = parsePower();
    while (true) {
      const tok = peek();
      if (tok?.kind === 'op' && (tok.value === '*' || tok.value === '/')) {
        consume();
        const right = parsePower();
        if (tok.value === '/' && right === 0) throw new Error('Division by zero');
        left = tok.value === '*' ? left * right : left / right;
      } else if (tok?.kind === 'op' && tok.value === '%') {
        // Distinguish binary modulo (`10 % 3`) vs postfix percent (`15%`)
        const next = tokens[pos + 1];
        const nextStartsExpr =
          next &&
          (next.kind === 'num' ||
            next.kind === 'ident' ||
            next.kind === 'lparen' ||
            (next.kind === 'op' && (next.value === '+' || next.value === '-')));
        if (nextStartsExpr) {
          consume();
          const right = parsePower();
          if (right === 0) throw new Error('Modulo by zero');
          left = left % right;
        } else {
          break;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parsePower = (): number => {
    const base = parseUnary();
    const tok = peek();
    if (tok?.kind === 'op' && tok.value === '^') {
      consume();
      const exp = parsePower();
      return base ** exp;
    }
    return base;
  };

  const parseUnary = (): number => {
    const tok = peek();
    if (tok?.kind === 'op' && tok.value === '+') {
      consume();
      return parseUnary();
    }
    if (tok?.kind === 'op' && tok.value === '-') {
      consume();
      return -parseUnary();
    }
    return parsePostfix();
  };

  const parsePostfix = (): number => {
    let value = parsePrimary();
    while (peek()?.kind === 'op' && (peek() as { value: string }).value === '%') {
      const next = tokens[pos + 1];
      const nextStartsExpr =
        next && (next.kind === 'num' || next.kind === 'ident' || next.kind === 'lparen');
      if (nextStartsExpr) break;
      consume();
      value = value / 100;
    }
    return value;
  };

  const parsePrimary = (): number => {
    const tok = consume();
    if (tok.kind === 'num') {
      return tok.value;
    }
    if (tok.kind === 'ident') {
      if (peek()?.kind === 'lparen') {
        const fn = MATH_FUNCTIONS[tok.value];
        if (!fn) throw new Error(`Unknown function: ${tok.value}`);
        consume(); // '('
        const args: number[] = [];
        if (peek()?.kind !== 'rparen') {
          args.push(parseAddSub());
          while (peek()?.kind === 'comma') {
            consume();
            args.push(parseAddSub());
          }
        }
        const close = consume();
        if (close.kind !== 'rparen') throw new Error('Expected closing parenthesis');
        if (args.length === 0) throw new Error(`Function ${tok.value}() requires arguments`);
        return fn(...args);
      }
      if (tok.value in MATH_CONSTANTS) {
        return MATH_CONSTANTS[tok.value]!;
      }
      throw new Error(`Unknown identifier: ${tok.value}`);
    }
    if (tok.kind === 'lparen') {
      const val = parseAddSub();
      const close = consume();
      if (close.kind !== 'rparen') throw new Error('Expected closing parenthesis');
      return val;
    }
    throw new Error('Unexpected token in expression');
  };

  const result = parseAddSub();
  if (pos < tokens.length) {
    throw new Error('Unexpected trailing tokens in expression');
  }
  if (!Number.isFinite(result)) {
    throw new Error('Result is not a finite number');
  }
  return roundReadable(result);
}

interface LinearUnitSpec {
  group: 'length' | 'mass' | 'volume' | 'speed' | 'data' | 'time';
  toBase: number;
  canonical: string;
}

const LINEAR_UNITS: Record<string, LinearUnitSpec> = {
  // Length (base: meter)
  mm: { group: 'length', toBase: 0.001, canonical: 'mm' },
  cm: { group: 'length', toBase: 0.01, canonical: 'cm' },
  m: { group: 'length', toBase: 1, canonical: 'm' },
  km: { group: 'length', toBase: 1000, canonical: 'km' },
  in: { group: 'length', toBase: 0.0254, canonical: 'in' },
  inch: { group: 'length', toBase: 0.0254, canonical: 'in' },
  inches: { group: 'length', toBase: 0.0254, canonical: 'in' },
  ft: { group: 'length', toBase: 0.3048, canonical: 'ft' },
  foot: { group: 'length', toBase: 0.3048, canonical: 'ft' },
  feet: { group: 'length', toBase: 0.3048, canonical: 'ft' },
  yd: { group: 'length', toBase: 0.9144, canonical: 'yd' },
  mi: { group: 'length', toBase: 1609.344, canonical: 'mi' },
  mile: { group: 'length', toBase: 1609.344, canonical: 'mi' },
  miles: { group: 'length', toBase: 1609.344, canonical: 'mi' },
  // Mass (base: kilogram)
  mg: { group: 'mass', toBase: 1e-6, canonical: 'mg' },
  g: { group: 'mass', toBase: 0.001, canonical: 'g' },
  kg: { group: 'mass', toBase: 1, canonical: 'kg' },
  jin: { group: 'mass', toBase: 0.5, canonical: 'jin' },
  斤: { group: 'mass', toBase: 0.5, canonical: 'jin' },
  oz: { group: 'mass', toBase: 0.028349523125, canonical: 'oz' },
  lb: { group: 'mass', toBase: 0.45359237, canonical: 'lb' },
  lbs: { group: 'mass', toBase: 0.45359237, canonical: 'lb' },
  pound: { group: 'mass', toBase: 0.45359237, canonical: 'lb' },
  pounds: { group: 'mass', toBase: 0.45359237, canonical: 'lb' },
  // Volume (base: liter)
  ml: { group: 'volume', toBase: 0.001, canonical: 'ml' },
  l: { group: 'volume', toBase: 1, canonical: 'l' },
  liter: { group: 'volume', toBase: 1, canonical: 'l' },
  liters: { group: 'volume', toBase: 1, canonical: 'l' },
  floz: { group: 'volume', toBase: 0.0295735295625, canonical: 'floz' },
  cup: { group: 'volume', toBase: 0.2365882365, canonical: 'cup' },
  gal: { group: 'volume', toBase: 3.785411784, canonical: 'gal' },
  gallon: { group: 'volume', toBase: 3.785411784, canonical: 'gal' },
  // Speed (base: m/s)
  ms: { group: 'speed', toBase: 1, canonical: 'm/s' },
  'm/s': { group: 'speed', toBase: 1, canonical: 'm/s' },
  kmh: { group: 'speed', toBase: 1000 / 3600, canonical: 'km/h' },
  'km/h': { group: 'speed', toBase: 1000 / 3600, canonical: 'km/h' },
  kph: { group: 'speed', toBase: 1000 / 3600, canonical: 'km/h' },
  mph: { group: 'speed', toBase: 1609.344 / 3600, canonical: 'mph' },
  // Data (base: byte, binary 1024)
  b: { group: 'data', toBase: 1, canonical: 'B' },
  kb: { group: 'data', toBase: 1024, canonical: 'KB' },
  mb: { group: 'data', toBase: 1024 ** 2, canonical: 'MB' },
  gb: { group: 'data', toBase: 1024 ** 3, canonical: 'GB' },
  tb: { group: 'data', toBase: 1024 ** 4, canonical: 'TB' },
  // Time (base: second)
  sec: { group: 'time', toBase: 1, canonical: 's' },
  s: { group: 'time', toBase: 1, canonical: 's' },
  min: { group: 'time', toBase: 60, canonical: 'min' },
  h: { group: 'time', toBase: 3600, canonical: 'h' },
  hr: { group: 'time', toBase: 3600, canonical: 'h' },
  hour: { group: 'time', toBase: 3600, canonical: 'h' },
  d: { group: 'time', toBase: 86400, canonical: 'd' },
  day: { group: 'time', toBase: 86400, canonical: 'd' },
};

function normalizeTempUnit(raw: string): 'C' | 'F' | 'K' | null {
  const clean = raw.trim().toLowerCase().replace(/^°/, '');
  if (clean === 'c' || clean === 'celsius' || clean === '摄氏度') return 'C';
  if (clean === 'f' || clean === 'fahrenheit' || clean === '华氏度') return 'F';
  if (clean === 'k' || clean === 'kelvin' || clean === '开尔文') return 'K';
  return null;
}

function roundReadable(n: number): number {
  if (!Number.isFinite(n)) return n;
  return Number(n.toPrecision(12));
}

function parseIsoDateUtc(raw: string): Date | null {
  const m = raw.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return dt;
}

export function evaluateSafeCalculation(
  args: Record<string, unknown>,
  now: Date = new Date(),
): Record<string, unknown> {
  // Mode 1: Date offset (`dateOffsetDays` from `baseDate` or today)
  if (typeof args.dateOffsetDays === 'number' && Number.isFinite(args.dateOffsetDays)) {
    const baseStr =
      typeof args.baseDate === 'string' && args.baseDate.trim()
        ? args.baseDate.trim()
        : formatCurrentLocalTimeInfo(now).date;
    const base = parseIsoDateUtc(baseStr);
    if (!base) {
      return { ok: false, error: 'invalid_base_date', hint: 'Use YYYY-MM-DD' };
    }
    const deltaDays = Math.trunc(args.dateOffsetDays);
    const target = new Date(base.getTime() + deltaDays * 86_400_000);
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const targetDate = `${target.getUTCFullYear()}-${pad2(target.getUTCMonth() + 1)}-${pad2(target.getUTCDate())}`;
    const weekday = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      weekday: 'long',
    }).format(target);
    return {
      ok: true,
      mode: 'date_offset',
      baseDate: baseStr,
      offsetDays: deltaDays,
      resultDate: targetDate,
      weekday,
      formatted: `${targetDate} (${weekday})`,
    };
  }

  // Mode 2: Days between two dates (`fromDate`, `toDate`)
  if (typeof args.fromDate === 'string' && typeof args.toDate === 'string') {
    const from = parseIsoDateUtc(args.fromDate);
    const to = parseIsoDateUtc(args.toDate);
    if (!from || !to) {
      return { ok: false, error: 'invalid_date_range', hint: 'Use YYYY-MM-DD' };
    }
    const days = Math.round((to.getTime() - from.getTime()) / 86_400_000);
    return {
      ok: true,
      mode: 'days_between',
      fromDate: args.fromDate.trim(),
      toDate: args.toDate.trim(),
      days,
      weeks: roundReadable(days / 7),
    };
  }

  // Mode 3: Unit conversion (`value`, `fromUnit`, `toUnit`)
  if (
    typeof args.value === 'number' &&
    Number.isFinite(args.value) &&
    typeof args.fromUnit === 'string' &&
    typeof args.toUnit === 'string'
  ) {
    const val = args.value;
    const fromRaw = args.fromUnit.trim();
    const toRaw = args.toUnit.trim();
    const tFrom = normalizeTempUnit(fromRaw);
    const tTo = normalizeTempUnit(toRaw);
    if (tFrom && tTo) {
      const celsius =
        tFrom === 'C' ? val : tFrom === 'F' ? ((val - 32) * 5) / 9 : val - 273.15;
      const converted =
        tTo === 'C' ? celsius : tTo === 'F' ? (celsius * 9) / 5 + 32 : celsius + 273.15;
      const rounded = roundReadable(converted);
      return {
        ok: true,
        mode: 'unit_conversion',
        value: val,
        fromUnit: `°${tFrom}`,
        toUnit: `°${tTo}`,
        result: rounded,
        formatted: `${val} °${tFrom} = ${rounded} °${tTo}`,
      };
    }
    const uFrom = LINEAR_UNITS[fromRaw.toLowerCase()] ?? LINEAR_UNITS[fromRaw];
    const uTo = LINEAR_UNITS[toRaw.toLowerCase()] ?? LINEAR_UNITS[toRaw];
    if (!uFrom || !uTo) {
      return { ok: false, error: 'unsupported_unit', fromUnit: fromRaw, toUnit: toRaw };
    }
    if (uFrom.group !== uTo.group) {
      return {
        ok: false,
        error: 'incompatible_units',
        fromGroup: uFrom.group,
        toGroup: uTo.group,
      };
    }
    const converted = roundReadable((val * uFrom.toBase) / uTo.toBase);
    return {
      ok: true,
      mode: 'unit_conversion',
      value: val,
      fromUnit: uFrom.canonical,
      toUnit: uTo.canonical,
      result: converted,
      formatted: `${val} ${uFrom.canonical} = ${converted} ${uTo.canonical}`,
    };
  }

  // Mode 4: Arithmetic expression
  const expression = typeof args.expression === 'string' ? args.expression.trim() : '';
  if (!expression) {
    return {
      ok: false,
      error: 'missing_calculation_input',
      hint: 'Provide expression, unit conversion (value/fromUnit/toUnit), or dateOffsetDays/fromDate+toDate.',
    };
  }
  try {
    const rawResult = evaluateMathExpression(expression);
    const result = roundReadable(rawResult);
    return {
      ok: true,
      mode: 'math',
      expression,
      result,
      formatted: `${expression} = ${result}`,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'invalid_expression',
      expression,
    };
  }
}

// ---------------------------------------------------------------------------
// 3. Timer Duration / Target Time Parser (`timer_and_reminder`)
// ---------------------------------------------------------------------------

export interface ParsedTimerTarget {
  ok: true;
  fireAtMs: number;
  durationSeconds: number;
}

export function parseTimerScheduleInput(
  input: { durationSeconds?: number; fireAt?: string },
  nowMs: number = Date.now(),
): ParsedTimerTarget | { ok: false; error: string } {
  const MAX_TIMER_SECONDS = 7 * 24 * 3600;
  if (typeof input.durationSeconds === 'number' && Number.isFinite(input.durationSeconds)) {
    const secs = Math.round(input.durationSeconds);
    if (secs < 1 || secs > MAX_TIMER_SECONDS) {
      return { ok: false, error: `durationSeconds must be between 1 and ${MAX_TIMER_SECONDS}` };
    }
    return {
      ok: true,
      durationSeconds: secs,
      fireAtMs: nowMs + secs * 1000,
    };
  }

  const rawFireAt = typeof input.fireAt === 'string' ? input.fireAt.trim() : '';
  if (!rawFireAt) {
    return { ok: false, error: 'missing_duration_or_fire_at' };
  }

  // Local `HH:MM` or `HH:MM:SS`
  const hmMatch = rawFireAt.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (hmMatch) {
    const hh = Number(hmMatch[1]);
    const mm = Number(hmMatch[2]);
    const ss = Number(hmMatch[3] ?? '0');
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
      return { ok: false, error: 'invalid_clock_time' };
    }
    const target = new Date(nowMs);
    target.setHours(hh, mm, ss, 0);
    if (target.getTime() <= nowMs + 500) {
      target.setDate(target.getDate() + 1);
    }
    const durationSeconds = Math.max(1, Math.round((target.getTime() - nowMs) / 1000));
    if (durationSeconds > MAX_TIMER_SECONDS) {
      return { ok: false, error: 'timer_exceeds_7_days' };
    }
    return { ok: true, fireAtMs: target.getTime(), durationSeconds };
  }

  const parsedMs = Date.parse(rawFireAt);
  if (!Number.isFinite(parsedMs)) {
    return { ok: false, error: 'invalid_fire_at_timestamp' };
  }
  const durationSeconds = Math.round((parsedMs - nowMs) / 1000);
  if (durationSeconds < 1) {
    return { ok: false, error: 'fire_at_must_be_in_future' };
  }
  if (durationSeconds > MAX_TIMER_SECONDS) {
    return { ok: false, error: 'timer_exceeds_7_days' };
  }
  return { ok: true, fireAtMs: parsedMs, durationSeconds };
}

// ---------------------------------------------------------------------------
// 4. Local Scratchpad / Todos (`.hi0/NOTES.md`, separate from USER_PROFILE.md)
// ---------------------------------------------------------------------------

export const QUICK_NOTES_REL_PATH = '.hi0/NOTES.md';
const MAX_QUICK_NOTES = 100;
const MAX_QUICK_NOTE_CHARS = 240;

export interface QuickNoteItem {
  id: number;
  text: string;
  done: boolean;
}

export function resolveQuickNotesFilePath(workspaceDir: string): string {
  return join(resolve(workspaceDir), QUICK_NOTES_REL_PATH);
}

function normalizeQuickNoteText(raw: string): string {
  return redactSecrets(raw)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-*•\s]+/, '')
    .trim()
    .slice(0, MAX_QUICK_NOTE_CHARS);
}

export function readQuickNotes(workspaceDir: string): QuickNoteItem[] {
  const filePath = resolveQuickNotesFilePath(workspaceDir);
  if (!existsSync(filePath)) return [];
  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const items: QuickNoteItem[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    const match = trimmed.match(/^-\s+\[([ xX])\]\s+(.+)$/);
    if (!match) continue;
    const text = normalizeQuickNoteText(match[2] ?? '');
    if (!text) continue;
    items.push({
      id: items.length + 1,
      text,
      done: (match[1] ?? '').toLowerCase() === 'x',
    });
    if (items.length >= MAX_QUICK_NOTES) break;
  }
  return items;
}

function writeQuickNotesAtomic(filePath: string, items: readonly QuickNoteItem[]): void {
  const parent = dirname(filePath);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  const lines = [
    '# Hi0 Quick Notes & Todos',
    '',
    '<!-- Scratchpad checklist shared across voice and text. Editable anytime. -->',
    '',
    ...items.slice(0, MAX_QUICK_NOTES).map((it) => `- [${it.done ? 'x' : ' '}] ${it.text}`),
    '',
  ];
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, lines.join('\n'), 'utf8');
  renameSync(tmpPath, filePath);
}

export function executeQuickNotesAction(
  workspaceDir: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const action =
    typeof args.action === 'string' && args.action.trim()
      ? args.action.trim().toLowerCase()
      : 'list';
  const filePath = resolveQuickNotesFilePath(workspaceDir);
  const items = readQuickNotes(workspaceDir);

  if (action === 'list') {
    const pendingCount = items.filter((it) => !it.done).length;
    return {
      ok: true,
      action: 'list',
      total: items.length,
      pendingCount,
      items,
      path: filePath,
    };
  }

  if (action === 'add') {
    const text = typeof args.text === 'string' ? normalizeQuickNoteText(args.text) : '';
    if (!text) {
      return { ok: false, error: 'missing_note_text' };
    }
    const duplicate = items.find(
      (it) => !it.done && it.text.toLowerCase() === text.toLowerCase(),
    );
    if (duplicate) {
      return {
        ok: true,
        action: 'add',
        added: false,
        item: duplicate,
        total: items.length,
        items,
      };
    }
    const next: QuickNoteItem[] = [...items, { id: items.length + 1, text, done: false }].slice(
      -MAX_QUICK_NOTES,
    );
    const reindexed = next.map((it, idx) => ({ ...it, id: idx + 1 }));
    writeQuickNotesAtomic(filePath, reindexed);
    return {
      ok: true,
      action: 'add',
      added: true,
      item: reindexed[reindexed.length - 1],
      total: reindexed.length,
      items: reindexed,
    };
  }

  if (action === 'complete' || action === 'remove') {
    const targetId =
      typeof args.id === 'number' && Number.isInteger(args.id) ? args.id : undefined;
    const query = typeof args.text === 'string' ? normalizeQuickNoteText(args.text).toLowerCase() : '';
    if (targetId === undefined && !query) {
      return { ok: false, error: 'missing_note_target', hint: 'Pass id or text substring.' };
    }
    const matched: QuickNoteItem[] = [];
    const next: QuickNoteItem[] = [];
    for (const item of items) {
      const isMatch =
        (targetId !== undefined && item.id === targetId) ||
        (query.length > 0 && item.text.toLowerCase().includes(query));
      if (isMatch) {
        if (action === 'complete') {
          const updated = { ...item, done: true };
          matched.push(updated);
          next.push(updated);
        } else {
          matched.push(item);
        }
      } else {
        next.push(item);
      }
    }
    const reindexed = next.map((it, idx) => ({ ...it, id: idx + 1 }));
    if (matched.length > 0) {
      writeQuickNotesAtomic(filePath, reindexed);
    }
    return {
      ok: true,
      action,
      matchedCount: matched.length,
      matched,
      total: reindexed.length,
      items: reindexed,
    };
  }

  if (action === 'clear_completed') {
    const kept = items.filter((it) => !it.done).map((it, idx) => ({ ...it, id: idx + 1 }));
    const removedCount = items.length - kept.length;
    if (removedCount > 0) {
      writeQuickNotesAtomic(filePath, kept);
    }
    return {
      ok: true,
      action: 'clear_completed',
      removedCount,
      total: kept.length,
      items: kept,
    };
  }

  return { ok: false, error: 'unsupported_notes_action', action };
}

// ---------------------------------------------------------------------------
// 5. Core Shared Capability Factory (`createCoreSharedCapabilities`)
// ---------------------------------------------------------------------------

export interface CoreSharedCapabilitiesDeps {
  /** Host-private data directory for `.hi0/NOTES.md` (isolated from guest-writable `/workspace`). */
  getPrivateDataDir?: () => string | null | undefined;
  /** Fallback workspace directory when `getPrivateDataDir` is not supplied (standalone unit tests). */
  getWorkspaceDir?: () => string | null | undefined;
  /** Silent real-time web lookup (weather, FX, news, facts) without opening browser windows. */
  quickWebSearch?: (
    input: { query: string; maxResults?: number },
    ctx: SharedCapabilityContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Timers & reminders manager (set / list / cancel). */
  timerAndReminder?: (
    input: {
      action: 'set' | 'list' | 'cancel';
      label?: string;
      durationSeconds?: number;
      fireAt?: string;
      timerId?: string;
    },
    ctx: SharedCapabilityContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Recurring / scheduled agent tasks manager (create / list / update / pause / resume / delete / run_now). */
  scheduledTasks?: (
    input: {
      action:
        | 'schedule_task'
        | 'list_schedules'
        | 'update_schedule'
        | 'pause_schedule'
        | 'resume_schedule'
        | 'delete_schedule'
        | 'run_schedule_now';
      scheduleId?: string;
      title?: string;
      prompt?: string;
      cadence?: ManagedScheduledCadence;
      scheduleText?: string;
      timeOfDay?: string;
      minuteOfHour?: number;
      daysOfWeek?: number[];
      dayOfMonth?: number;
      monthOfYear?: number;
      runDate?: string;
      endDate?: string | null;
    },
    ctx: SharedCapabilityContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Stage window control + voice volume + graceful voice hangup. */
  stageControl?: (
    input: {
      action:
        | 'list_windows'
        | 'close_window'
        | 'clear_stage'
        | 'focus_window'
        | 'set_volume'
        | 'end_voice';
      windowId?: string;
      title?: string;
      index?: number;
      fullscreen?: boolean;
      volume?: number;
      volumeAction?: 'up' | 'down' | 'mute' | 'unmute' | 'reset';
    },
    ctx: SharedCapabilityContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Host clipboard write-only adapter (host clipboard reading is disabled for security). */
  clipboard?: (
    input: { action: 'write'; text?: string },
    ctx: SharedCapabilityContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Past conversation search (FTS5 CJK + Latin). */
  recallHistory?: (
    input: { query?: string; days?: number; limit?: number },
    ctx: SharedCapabilityContext,
  ) => Promise<ManagedHistoryRecallItem[]> | ManagedHistoryRecallItem[];
  /** Explicit lasting preference save/forget in `.hi0/USER_PROFILE.md`. */
  rememberPreference?: (
    input: { action: 'remember' | 'forget'; fact: string },
    ctx: SharedCapabilityContext,
  ) =>
    | Promise<RememberUserProfileResult | ForgetUserProfileResult | Record<string, unknown>>
    | RememberUserProfileResult
    | ForgetUserProfileResult
    | Record<string, unknown>;
}

/**
 * Creates Hi0's canonical `SharedCapabilityRegistry` with all core everyday tools
 * exposed consistently to BOTH Live Voice (`toLiveFunctionSpecs()`) and libfx text/worker
 * (`toFxHostTools()`).
 */
export function createCoreSharedCapabilities(
  deps: CoreSharedCapabilitiesDeps = {},
): SharedCapabilityRegistry {
  const registry = new SharedCapabilityRegistry();

  // 1. Local & world clock
  registry.register({
    name: 'get_current_time',
    description:
      'Read the exact current local date, time, weekday, and timezone (or another city/IANA timezone if specified).',
    parameters: {
      type: 'object',
      properties: {
        timezone: {
          type: 'string',
          description:
            'Optional IANA timezone or city name (e.g. "Asia/Tokyo", "New York", "London", "UTC"). Omit for local time.',
        },
      },
      additionalProperties: false,
    },
    exposure: 'both',
    idempotent: true,
    writes: false,
    execute: (args) => {
      const requested = typeof args.timezone === 'string' ? args.timezone.trim() : '';
      if (requested && !resolveTimezoneName(requested)) {
        return {
          ok: false,
          error: 'unknown_timezone',
          timezone: requested,
          localFallback: formatCurrentLocalTimeInfo(),
        };
      }
      return {
        ok: true,
        ...formatCurrentLocalTimeInfo(new Date(), requested || undefined),
      };
    },
  });

  // 2. Exact arithmetic, date math & unit conversion
  registry.register({
    name: 'calculate',
    description:
      'Compute exact math expressions, date offsets/differences, or unit conversions without mental-math errors.',
    parameters: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          description: 'Math expression, e.g. "3847 * 19.6 * 0.85" or "sqrt(144) + 15%".',
        },
        value: {
          type: 'number',
          description: 'Numeric value for unit conversion.',
        },
        fromUnit: {
          type: 'string',
          description: 'Source unit (e.g. "lb", "kg", "km", "mi", "C", "F", "GB", "MB").',
        },
        toUnit: {
          type: 'string',
          description: 'Target unit.',
        },
        dateOffsetDays: {
          type: 'number',
          description: 'Add or subtract days from baseDate (or today if omitted).',
        },
        baseDate: {
          type: 'string',
          description: 'Optional YYYY-MM-DD base date for dateOffsetDays.',
        },
        fromDate: {
          type: 'string',
          description: 'Start date YYYY-MM-DD for days-between calculation.',
        },
        toDate: {
          type: 'string',
          description: 'End date YYYY-MM-DD for days-between calculation.',
        },
      },
      additionalProperties: false,
    },
    exposure: 'both',
    idempotent: true,
    writes: false,
    execute: (args) => evaluateSafeCalculation(args),
  });

  // 3. Silent background real-time web lookup (no browser popup!)
  if (deps.quickWebSearch) {
    const searchFn = deps.quickWebSearch;
    registry.register({
      name: 'quick_web_search',
      description:
        'Silently look up instant single-fact answers (current weather, exchange rate, single sports score, quick definition) WITHOUT opening a browser window. Do NOT use this for news, latest updates, articles, research, comparisons, or "look up / check out" requests—use open_url_or_app (and optionally synthesize_intelligent_ui) instead so real pages and sources visibly appear on screen.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Focused search query in the user’s language or English.',
          },
          maxResults: {
            type: 'number',
            description: 'Max source items (1–6, default 4).',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      exposure: 'both',
      idempotent: true,
      writes: false,
      execute: async (args, ctx) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return { ok: false, error: 'missing_query' };
        }
        const maxResults =
          typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
            ? Math.max(1, Math.min(6, Math.round(args.maxResults)))
            : 4;
        return searchFn({ query, maxResults }, ctx);
      },
    });
  }

  // 4. Timers, reminders & recurring scheduled tasks
  if (deps.timerAndReminder || deps.scheduledTasks) {
    const timerFn = deps.timerAndReminder;
    const scheduleFn = deps.scheduledTasks;
    registry.register({
      name: 'timer_and_reminder',
      description:
        'Manage local countdown timers/reminders ("set", "list", "cancel") AND persistent recurring scheduled agent tasks ("schedule_task", "list_schedules", "update_schedule", "pause_schedule", "resume_schedule", "delete_schedule", "run_schedule_now") shown in the Activity (活动记录) sidebar.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'set',
              'list',
              'cancel',
              'schedule_task',
              'list_schedules',
              'update_schedule',
              'pause_schedule',
              'resume_schedule',
              'delete_schedule',
              'run_schedule_now',
            ],
            description:
              'Use "set"/"list"/"cancel" for one-shot countdown timers; use "schedule_task"/"list_schedules"/"update_schedule"/"pause_schedule"/"resume_schedule"/"delete_schedule"/"run_schedule_now" for recurring or scheduled agent tasks (定期任务/定时任务).',
          },
          label: {
            type: 'string',
            description: 'Short reminder label for one-shot timers (e.g. "开会", "泡茶", "check build").',
          },
          durationSeconds: {
            type: 'number',
            description: 'Countdown duration in seconds (for action="set").',
          },
          fireAt: {
            type: 'string',
            description: 'Target local clock time "HH:MM" or ISO timestamp (for action="set").',
          },
          timerId: {
            type: 'string',
            description: 'Timer ID or label substring to cancel (for action="cancel").',
          },
          scheduleId: {
            type: 'string',
            description:
              'Scheduled task ID (e.g. "sched_...") or title substring (for update_schedule, pause_schedule, resume_schedule, delete_schedule, or run_schedule_now).',
          },
          title: {
            type: 'string',
            description: 'Concise display title of the scheduled task (for schedule_task or update_schedule).',
          },
          prompt: {
            type: 'string',
            description:
              'Full task instruction/plan that Hi0 executes when the scheduled task runs (for schedule_task or update_schedule).',
          },
          cadence: {
            type: 'string',
            enum: ['once', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'custom'],
            description: 'Recurrence cadence for scheduled tasks.',
          },
          scheduleText: {
            type: 'string',
            description:
              'Human-readable schedule rule, including local clock time when applicable (e.g. "每天 8:30 AM", "每周 周一, 周三, 周五 8:30 AM", "每小时 :00", or custom condition).',
          },
          timeOfDay: {
            type: 'string',
            description: 'Local 24-hour clock time "HH:MM" (e.g. "08:30").',
          },
          minuteOfHour: {
            type: 'number',
            description: 'Minute past the hour 0..59 for hourly cadence (e.g. 0, 15, 30, 45).',
          },
          daysOfWeek: {
            type: 'array',
            items: { type: 'number' },
            description: 'ISO weekdays 1..7 (1=Mon .. 7=Sun) for weekly cadence.',
          },
          dayOfMonth: {
            type: 'number',
            description: 'Day of month 1..31 for monthly or yearly cadence.',
          },
          monthOfYear: {
            type: 'number',
            description: 'Month of year 1..12 for yearly cadence.',
          },
          runDate: {
            type: 'string',
            description: 'Plain date "YYYY-MM-DD" for once cadence.',
          },
          endDate: {
            type: 'string',
            description: 'Optional inclusive end date "YYYY-MM-DD" for repeating cadences (omit for never).',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      exposure: 'both',
      idempotent: false,
      writes: true,
      execute: async (args, ctx) => {
        const rawAction = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
        if (rawAction === 'set' || rawAction === 'list' || rawAction === 'cancel') {
          if (!timerFn) {
            return { ok: false, error: 'timer_manager_unavailable' };
          }
          const timerRes = await timerFn(
            {
              action: rawAction,
              ...(typeof args.label === 'string' && args.label.trim()
                ? { label: args.label.trim() }
                : {}),
              ...(typeof args.durationSeconds === 'number'
                ? { durationSeconds: args.durationSeconds }
                : {}),
              ...(typeof args.fireAt === 'string' && args.fireAt.trim()
                ? { fireAt: args.fireAt.trim() }
                : {}),
              ...(typeof args.timerId === 'string' && args.timerId.trim()
                ? { timerId: args.timerId.trim() }
                : {}),
            },
            ctx,
          );
          if (rawAction === 'list' && scheduleFn) {
            const schedRes = await scheduleFn({ action: 'list_schedules' }, ctx);
            if (schedRes && Array.isArray(schedRes.tasks)) {
              return { ...timerRes, scheduledTasks: schedRes.tasks };
            }
          }
          return timerRes;
        }

        if (
          rawAction === 'schedule_task' ||
          rawAction === 'list_schedules' ||
          rawAction === 'update_schedule' ||
          rawAction === 'pause_schedule' ||
          rawAction === 'resume_schedule' ||
          rawAction === 'delete_schedule' ||
          rawAction === 'run_schedule_now'
        ) {
          if (!scheduleFn) {
            return { ok: false, error: 'scheduled_tasks_unavailable' };
          }
          const rawCadence = typeof args.cadence === 'string' ? args.cadence.trim() : '';
          const cadence: ManagedScheduledCadence | undefined =
            rawCadence === 'once' ||
            rawCadence === 'hourly' ||
            rawCadence === 'daily' ||
            rawCadence === 'weekly' ||
            rawCadence === 'monthly' ||
            rawCadence === 'yearly' ||
            rawCadence === 'custom'
              ? rawCadence
              : undefined;
          return scheduleFn(
            {
              action: rawAction,
              ...(typeof args.scheduleId === 'string' && args.scheduleId.trim()
                ? { scheduleId: args.scheduleId.trim() }
                : {}),
              ...(typeof args.title === 'string' && args.title.trim()
                ? { title: args.title.trim() }
                : {}),
              ...(typeof args.prompt === 'string' && args.prompt.trim()
                ? { prompt: args.prompt.trim() }
                : {}),
              ...(cadence ? { cadence } : {}),
              ...(typeof args.scheduleText === 'string'
                ? { scheduleText: args.scheduleText.trim() }
                : {}),
              ...(typeof args.timeOfDay === 'string' && args.timeOfDay.trim()
                ? { timeOfDay: args.timeOfDay.trim() }
                : {}),
              ...(typeof args.minuteOfHour === 'number'
                ? { minuteOfHour: args.minuteOfHour }
                : {}),
              ...(Array.isArray(args.daysOfWeek)
                ? {
                    daysOfWeek: args.daysOfWeek.filter(
                      (v): v is number => typeof v === 'number' && Number.isInteger(v),
                    ),
                  }
                : {}),
              ...(typeof args.dayOfMonth === 'number' ? { dayOfMonth: args.dayOfMonth } : {}),
              ...(typeof args.monthOfYear === 'number' ? { monthOfYear: args.monthOfYear } : {}),
              ...(typeof args.runDate === 'string' && args.runDate.trim()
                ? { runDate: args.runDate.trim() }
                : {}),
              ...(typeof args.endDate === 'string'
                ? { endDate: args.endDate.trim() || null }
                : {}),
            },
            ctx,
          );
        }

        return { ok: false, error: 'invalid_timer_action' };
      },
    });
  }

  // 5. Stage window management + voice volume + graceful hangup
  if (deps.stageControl) {
    const stageFn = deps.stageControl;
    registry.register({
      name: 'stage_control',
      description:
        'Manage stage windows/deliverables (list, focus, close, clear all), adjust Hi0 voice volume, or end the active voice call when the user dismisses you.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list_windows',
              'close_window',
              'clear_stage',
              'focus_window',
              'set_volume',
              'end_voice',
            ],
            description: 'Stage control action.',
          },
          windowId: {
            type: 'string',
            description: 'Optional window/tab ID to target.',
          },
          title: {
            type: 'string',
            description: 'Optional window/tab title or app keyword to match.',
          },
          index: {
            type: 'number',
            description: 'Optional 1-based tile index shown on the tiled stage.',
          },
          fullscreen: {
            type: 'boolean',
            description: 'Set true with focus_window to maximize/focus fullscreen.',
          },
          volume: {
            type: 'number',
            description: 'Voice playback volume from 0.0 (mute) to 1.0 (max) for action="set_volume".',
          },
          volumeAction: {
            type: 'string',
            enum: ['up', 'down', 'mute', 'unmute', 'reset'],
            description: 'Relative volume adjustment for action="set_volume".',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      exposure: 'both',
      idempotent: false,
      writes: true,
      execute: async (args, ctx) => {
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
        if (
          action !== 'list_windows' &&
          action !== 'close_window' &&
          action !== 'clear_stage' &&
          action !== 'focus_window' &&
          action !== 'set_volume' &&
          action !== 'end_voice'
        ) {
          return { ok: false, error: 'invalid_stage_control_action' };
        }
        return stageFn(
          {
            action,
            ...(typeof args.windowId === 'string' && args.windowId.trim()
              ? { windowId: args.windowId.trim() }
              : {}),
            ...(typeof args.title === 'string' && args.title.trim()
              ? { title: args.title.trim() }
              : {}),
            ...(typeof args.index === 'number' && Number.isInteger(args.index)
              ? { index: args.index }
              : {}),
            ...(typeof args.fullscreen === 'boolean' ? { fullscreen: args.fullscreen } : {}),
            ...(typeof args.volume === 'number' && Number.isFinite(args.volume)
              ? { volume: args.volume }
              : {}),
            ...(args.volumeAction === 'up' ||
            args.volumeAction === 'down' ||
            args.volumeAction === 'mute' ||
            args.volumeAction === 'unmute' ||
            args.volumeAction === 'reset'
              ? { volumeAction: args.volumeAction }
              : {}),
          },
          ctx,
        );
      },
    });
  }

  // 6. Clipboard write-only (reading host clipboard is disabled by security policy)
  if (deps.clipboard) {
    const clipboardFn = deps.clipboard;
    registry.register({
      name: 'clipboard',
      description:
        'Copy text to the host clipboard ONLY when the user explicitly asks to copy something. Reading the host clipboard is disabled for security; ask the user to paste text directly if needed.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['write'],
            description: '"write" to copy text to the clipboard.',
          },
          text: {
            type: 'string',
            description: 'Text to copy to the clipboard.',
          },
        },
        required: ['action', 'text'],
        additionalProperties: false,
      },
      exposure: 'both',
      idempotent: false,
      writes: true,
      execute: async (args, ctx) => {
        if (args.action === 'read') {
          return {
            ok: false,
            error: 'clipboard_read_disabled',
            message: 'Reading the host clipboard is disabled for security. Ask the user to paste text directly.',
          };
        }
        if (args.action !== 'write') {
          return { ok: false, error: 'invalid_clipboard_action' };
        }
        const text = typeof args.text === 'string' ? args.text : undefined;
        if (!text || text.length === 0) {
          return { ok: false, error: 'missing_clipboard_text' };
        }
        return clipboardFn({ action: 'write', text }, ctx);
      },
    });
  }

  // 7. Quick scratchpad / todos (stored in host-private data directory, isolated from /workspace)
  if (deps.getPrivateDataDir || deps.getWorkspaceDir) {
    const getNotesRoot = deps.getPrivateDataDir ?? deps.getWorkspaceDir!;
    registry.register({
      name: 'notes_and_todos',
      description:
        'Manage short personal scratchpad notes and todos (add, list, complete, remove, clear_completed).',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['add', 'list', 'complete', 'remove', 'clear_completed'],
            description: 'Todo/note action.',
          },
          text: {
            type: 'string',
            description: 'Note text to add, or substring to match for complete/remove.',
          },
          id: {
            type: 'number',
            description: '1-based item id to complete or remove.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      exposure: 'both',
      idempotent: false,
      writes: true,
      execute: (args) => {
        const rootDir = getNotesRoot()?.trim();
        if (!rootDir) return { ok: false, error: 'private_data_dir_unavailable' };
        return executeQuickNotesAction(rootDir, args);
      },
    });
  }

  // 8. History recall (unified across voice & text)
  if (deps.recallHistory) {
    const recallFn = deps.recallHistory;
    registry.register({
      name: 'recall_history',
      description:
        'Search past voice and text conversations by keyword or recent timeline when the user asks about something discussed earlier.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Optional search keywords (omit to list recent turns).',
          },
          days: {
            type: 'number',
            description: 'Optional lookback window in days (e.g. 1, 7, 30).',
          },
          limit: {
            type: 'number',
            description: 'Max results to return (1–15, default 6).',
          },
        },
        additionalProperties: false,
      },
      exposure: 'both',
      idempotent: true,
      writes: false,
      execute: async (args, ctx) => {
        const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
        const days = typeof args.days === 'number' && Number.isFinite(args.days) ? args.days : undefined;
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;
        const items = await recallFn({ query, days, limit }, ctx);
        return {
          ok: true,
          count: items.length,
          items,
        };
      },
    });
  }

  // 9. Lasting user preference memory (unified across voice & text)
  if (deps.rememberPreference) {
    const prefFn = deps.rememberPreference;
    registry.register({
      name: 'remember_preference',
      description:
        'Save or forget a lasting user preference, personal detail, or custom name/nickname (for the user or for Hi0 itself) in the private host profile. Call whenever the user asks to remember, forget, or change how to address each other.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['remember', 'forget'],
            description: '"remember" to save a lasting preference, or "forget" to remove matching entries.',
          },
          fact: {
            type: 'string',
            description: 'Concise preference/fact to save or keyword to forget.',
          },
        },
        required: ['action', 'fact'],
        additionalProperties: false,
      },
      exposure: 'both',
      idempotent: false,
      writes: true,
      execute: async (args, ctx) => {
        const action = args.action === 'forget' ? 'forget' : 'remember';
        const fact = typeof args.fact === 'string' ? args.fact.trim() : '';
        if (!fact) {
          return { ok: false, error: 'missing_preference_fact' };
        }
        const res = await prefFn({ action, fact }, ctx);
        return { ...res } as Record<string, unknown>;
      },
    });
  }

  return registry;
}
