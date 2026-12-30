/**
 * Hi0 Intelligent UI Declarative Component Specification (`hi0-ui` DIL v1)
 *
 * Inspired by OpenAI's declarative Design-System Component Trees:
 * - Incremental Streaming Auto-Closing JSON Compiler (`compileStreamingHi0Ui`)
 * - Pure AST Safe Arithmetic Expression Evaluator (`evaluateHi0UiExpression` — zero dynamic code execution)
 * - Strict allowlisted host intents (`send_prompt`, `launch_app`, `open_outputs`, `open_wallpapers`, `open_settings`, `open_url` with strict `^https?://`)
 */

export type Hi0UiTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export type Hi0UiGap = 'xs' | 'sm' | 'md' | 'lg' | number;

export type Hi0UiSlot =
  | 'top-left'
  | 'middle-left'
  | 'bottom-left'
  | 'top-right'
  | 'middle-right'
  | 'bottom-right';

export type Hi0UiSurfaceTone = 'auto' | 'dark' | 'light';

export type Hi0UiStateValue = number | boolean | string | readonly string[];

export type Hi0UiStateMap = Record<string, Hi0UiStateValue>;

export type Hi0UiActionIntent =
  | 'send_prompt'
  | 'launch_app'
  | 'open_outputs'
  | 'open_wallpapers'
  | 'open_settings'
  | 'open_url';

export const HI0_UI_ALLOWED_INTENTS: readonly Hi0UiActionIntent[] = [
  'send_prompt',
  'launch_app',
  'open_outputs',
  'open_wallpapers',
  'open_settings',
  'open_url',
] as const;

const ALLOWED_INTENT_SET = new Set<string>(HI0_UI_ALLOWED_INTENTS);
const ALLOWED_TONES = new Set<Hi0UiTone>(['neutral', 'info', 'success', 'warning', 'danger']);

export type Hi0UiEditorialIcon =
  | 'sun'
  | 'partly-cloudy'
  | 'cloud'
  | 'rain'
  | 'drizzle'
  | 'storm'
  | 'snow'
  | 'fog'
  | 'wind'
  | 'moon'
  | 'trend-up'
  | 'trend-down'
  | 'clock'
  | 'globe'
  | 'compass';

const ALLOWED_EDITORIAL_ICONS = new Set<Hi0UiEditorialIcon>([
  'sun',
  'partly-cloudy',
  'cloud',
  'rain',
  'drizzle',
  'storm',
  'snow',
  'fog',
  'wind',
  'moon',
  'trend-up',
  'trend-down',
  'clock',
  'globe',
  'compass',
]);

function cleanEditorialIcon(raw: unknown): Hi0UiEditorialIcon | undefined {
  if (typeof raw !== 'string') return undefined;
  const k = raw.trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (ALLOWED_EDITORIAL_ICONS.has(k as Hi0UiEditorialIcon)) {
    return k as Hi0UiEditorialIcon;
  }
  if (k === 'clear' || k === 'sunny') return 'sun';
  if (k === 'cloudy' || k === 'overcast') return 'cloud';
  if (k === 'partly' || k === 'sun-cloud' || k === 'cloud-sun') return 'partly-cloudy';
  if (k === 'showers' || k === 'rainy' || k === 'heavy-rain') return 'rain';
  if (k === 'thunder' || k === 'thunderstorm' || k === 'lightning') return 'storm';
  if (k === 'snowy' || k === 'sleet') return 'snow';
  if (k === 'mist' || k === 'haze' || k === 'foggy') return 'fog';
  if (k === 'windy' || k === 'breeze') return 'wind';
  if (k === 'night' || k === 'clear-night') return 'moon';
  return undefined;
}
const ALLOWED_SLOTS = new Set<Hi0UiSlot>([
  'top-left',
  'middle-left',
  'bottom-left',
  'top-right',
  'middle-right',
  'bottom-right',
]);
const ALLOWED_SURFACE_TONES = new Set<Hi0UiSurfaceTone>(['auto', 'dark', 'light']);

// ── Layout Nodes ─────────────────────────────────────────────────────────────

export interface Hi0UiCardNode {
  type: 'card';
  id?: string;
  title?: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: Hi0UiTone;
  sourceUrl?: string;
  children: Hi0UiNode[];
}

export interface Hi0UiStackNode {
  type: 'stack';
  id?: string;
  gap?: Hi0UiGap;
  children: Hi0UiNode[];
}

export interface Hi0UiRowNode {
  type: 'row';
  id?: string;
  gap?: Hi0UiGap;
  align?: 'start' | 'center' | 'end' | 'stretch' | 'between';
  wrap?: boolean;
  children: Hi0UiNode[];
}

export interface Hi0UiGridNode {
  type: 'grid';
  id?: string;
  columns?: number;
  gap?: Hi0UiGap;
  children: Hi0UiNode[];
}

export interface Hi0UiTabItem {
  id: string;
  label: string;
  badge?: string;
  children: Hi0UiNode[];
}

export interface Hi0UiTabsNode {
  type: 'tabs';
  id?: string;
  stateKey?: string;
  defaultTab?: string;
  tabs: Hi0UiTabItem[];
}

export interface Hi0UiDividerNode {
  type: 'divider';
  id?: string;
  label?: string;
}

// ── Visual / Data Nodes ──────────────────────────────────────────────────────

export interface Hi0UiMetricNode {
  type: 'metric';
  id?: string;
  label: string;
  value?: string | number;
  expression?: string;
  format?: 'number' | 'currency' | 'percent' | 'integer';
  decimals?: number;
  prefix?: string;
  unit?: string;
  delta?: string;
  deltaExpression?: string;
  tone?: Hi0UiTone;
}

export interface Hi0UiSparklineNode {
  type: 'sparkline';
  id?: string;
  label?: string;
  values: number[];
  tone?: Hi0UiTone;
  height?: number;
  showArea?: boolean;
  unit?: string;
}

export interface Hi0UiBarChartItem {
  label: string;
  value?: number;
  expression?: string;
  displayValue?: string;
  tone?: Hi0UiTone;
}

export interface Hi0UiBarChartNode {
  type: 'bar-chart';
  id?: string;
  title?: string;
  items: Hi0UiBarChartItem[];
  max?: number;
  unit?: string;
  orientation?: 'vertical' | 'horizontal';
}

export interface Hi0UiHeroStatNode {
  type: 'hero-stat';
  id?: string;
  icon?: Hi0UiEditorialIcon;
  value?: string | number;
  expression?: string;
  format?: 'number' | 'currency' | 'percent' | 'integer';
  decimals?: number;
  prefix?: string;
  unit?: string;
  label?: string;
  detail?: string;
  delta?: string;
  tone?: Hi0UiTone;
}

export interface Hi0UiRangeListItem {
  label: string;
  icon?: Hi0UiEditorialIcon;
  badge?: string;
  low: number;
  high: number;
  lowLabel?: string;
  highLabel?: string;
  current?: number;
  tone?: Hi0UiTone;
}

export interface Hi0UiRangeListNode {
  type: 'range-list';
  id?: string;
  title?: string;
  unit?: string;
  min?: number;
  max?: number;
  palette?: 'thermal' | 'cool' | 'editorial';
  footnote?: string;
  items: Hi0UiRangeListItem[];
}

export interface Hi0UiDonutItem {
  label: string;
  value?: number;
  expression?: string;
  displayValue?: string;
  percent?: string;
  tone?: Hi0UiTone;
}

export interface Hi0UiDonutNode {
  type: 'donut';
  id?: string;
  title?: string;
  subtitle?: string;
  centerValue?: string | number;
  centerLabel?: string;
  unit?: string;
  items: Hi0UiDonutItem[];
}

export interface Hi0UiCalloutNode {
  type: 'callout';
  id?: string;
  title?: string;
  content: string;
  items?: string[];
  tone?: Hi0UiTone;
}

export interface Hi0UiListItem {
  title: string;
  detail?: string;
  index?: string;
  icon?: Hi0UiEditorialIcon;
  meta?: string;
  tone?: Hi0UiTone;
  sourceUrl?: string;
}

export interface Hi0UiListNode {
  type: 'list';
  id?: string;
  title?: string;
  ordered?: boolean;
  items: Hi0UiListItem[];
}

export interface Hi0UiTimelineItem {
  time?: string;
  title: string;
  detail?: string;
  status?: 'done' | 'active' | 'upcoming';
  tone?: Hi0UiTone;
}

export interface Hi0UiTimelineNode {
  type: 'timeline';
  id?: string;
  title?: string;
  items: Hi0UiTimelineItem[];
}

export interface Hi0UiProgressNode {
  type: 'progress';
  id?: string;
  label?: string;
  value?: number;
  expression?: string;
  max?: number;
  unit?: string;
  tone?: Hi0UiTone;
}

export interface Hi0UiKeyValueEntry {
  key: string;
  value?: string | number;
  expression?: string;
  unit?: string;
  mono?: boolean;
  tone?: Hi0UiTone;
}

export interface Hi0UiKeyValueNode {
  type: 'key-value';
  id?: string;
  items: Hi0UiKeyValueEntry[];
}

export interface Hi0UiTableColumn {
  key: string;
  label: string;
  align?: 'left' | 'right' | 'center';
  numeric?: boolean;
}

export interface Hi0UiTableNode {
  type: 'table';
  id?: string;
  stateKey?: string;
  filterable?: boolean;
  filterPlaceholder?: string;
  columns: Hi0UiTableColumn[];
  rows: Array<Record<string, string | number | boolean>>;
}

export interface Hi0UiBadgeNode {
  type: 'badge';
  id?: string;
  label: string;
  tone?: Hi0UiTone;
}

export interface Hi0UiTextNode {
  type: 'text';
  id?: string;
  content: string;
  variant?: 'body' | 'caption' | 'eyebrow' | 'strong' | 'muted';
}

export interface Hi0UiCodeNode {
  type: 'code';
  id?: string;
  code: string;
  language?: string;
}

// ── Interactive Stateful Controls ────────────────────────────────────────────

export interface Hi0UiSliderNode {
  type: 'slider';
  id?: string;
  stateKey: string;
  label: string;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  unit?: string;
}

export interface Hi0UiToggleNode {
  type: 'toggle';
  id?: string;
  stateKey: string;
  label: string;
  description?: string;
  defaultValue?: boolean;
}

export interface Hi0UiOptionItem {
  value: string;
  label: string;
}

export interface Hi0UiSegmentedNode {
  type: 'segmented';
  id?: string;
  stateKey: string;
  label?: string;
  options: Hi0UiOptionItem[];
  defaultValue?: string;
}

export interface Hi0UiSelectNode {
  type: 'select';
  id?: string;
  stateKey: string;
  label: string;
  hideLabel?: boolean;
  options: Hi0UiOptionItem[];
  defaultValue?: string;
}

export interface Hi0UiChecklistEntry {
  id: string;
  label: string;
  meta?: string;
  defaultChecked?: boolean;
}

export interface Hi0UiChecklistNode {
  type: 'checklist';
  id?: string;
  stateKey: string;
  label?: string;
  items: Hi0UiChecklistEntry[];
}

export interface Hi0UiActionButtonNode {
  type: 'action-button';
  id?: string;
  label: string;
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  intent: Hi0UiActionIntent;
  prompt?: string;
  appId?: string;
  url?: string;
  includeState?: boolean;
}

export type Hi0UiNode = (
  | Hi0UiCardNode
  | Hi0UiStackNode
  | Hi0UiRowNode
  | Hi0UiGridNode
  | Hi0UiTabsNode
  | Hi0UiDividerNode
  | Hi0UiMetricNode
  | Hi0UiHeroStatNode
  | Hi0UiRangeListNode
  | Hi0UiDonutNode
  | Hi0UiCalloutNode
  | Hi0UiListNode
  | Hi0UiTimelineNode
  | Hi0UiSparklineNode
  | Hi0UiBarChartNode
  | Hi0UiProgressNode
  | Hi0UiKeyValueNode
  | Hi0UiTableNode
  | Hi0UiBadgeNode
  | Hi0UiTextNode
  | Hi0UiCodeNode
  | Hi0UiSliderNode
  | Hi0UiToggleNode
  | Hi0UiSegmentedNode
  | Hi0UiSelectNode
  | Hi0UiChecklistNode
  | Hi0UiActionButtonNode
) & {
  /** Optional relative flex weight (A2UI-style asymmetric row split, e.g. 2 vs 1). */
  weight?: number;
};

export interface Hi0UiDocument {
  version: 1;
  id?: string;
  title?: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: Hi0UiTone;
  slot?: Hi0UiSlot;
  tone?: Hi0UiSurfaceTone;
  initialState?: Record<string, number | boolean | string | string[]>;
  root: Hi0UiNode;
}

export interface Hi0UiCompileResult {
  ok: boolean;
  document: Hi0UiDocument | null;
  streaming: boolean;
  error?: string;
}

// ── Bounds & Security Validation Helpers ─────────────────────────────────────

const MAX_UI_DEPTH = 10;
const MAX_UI_CHILDREN = 40;
const MAX_DATA_ITEMS = 64;
const MAX_EXPRESSION_LENGTH = 512;
const MAX_EXPR_AST_DEPTH = 24;

const FORBIDDEN_IDENTIFIERS = new Set<string>([
  '__proto__',
  'prototype',
  'constructor',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  'toString',
  'valueOf',
  'globalThis',
  'window',
  'document',
  'self',
  'top',
  'parent',
  'frames',
  'process',
  'Function',
  'eval',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'importScripts',
]);

export function isValidHi0UiActionUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return false;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function cleanStr(raw: unknown, maxLen = 240): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

export function cleanStateKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(trimmed)) return undefined;
  if (FORBIDDEN_IDENTIFIERS.has(trimmed)) return undefined;
  return trimmed;
}

function cleanTone(raw: unknown): Hi0UiTone | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim().toLowerCase() as Hi0UiTone;
  return ALLOWED_TONES.has(t) ? t : undefined;
}

function cleanGap(raw: unknown): Hi0UiGap | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.min(32, Math.round(raw)));
  }
  if (typeof raw === 'string') {
    const g = raw.trim().toLowerCase();
    if (g === 'xs' || g === 'sm' || g === 'md' || g === 'lg') return g;
  }
  return undefined;
}

function cleanFiniteNum(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function cleanExpression(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EXPRESSION_LENGTH) return undefined;
  return trimmed;
}

// ── Safe Arithmetic AST Evaluator (Pure Recursive-Descent Parser) ────────────

type ExprToken =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; name: string }
  | { kind: 'op'; op: string }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' }
  | { kind: 'question' }
  | { kind: 'colon' };

const SAFE_MATH_FUNCTIONS = new Map<string, (...args: number[]) => number>([
  ['min', (...args) => (args.length > 0 ? Math.min(...args) : 0)],
  ['max', (...args) => (args.length > 0 ? Math.max(...args) : 0)],
  ['round', (x = 0, decimals = 0) => {
    const d = Math.max(0, Math.min(8, Math.trunc(decimals)));
    const factor = 10 ** d;
    return Math.round(x * factor) / factor;
  }],
  ['floor', (x = 0) => Math.floor(x)],
  ['ceil', (x = 0) => Math.ceil(x)],
  ['abs', (x = 0) => Math.abs(x)],
  ['sqrt', (x = 0) => (x < 0 ? 0 : Math.sqrt(x))],
  ['pow', (base = 0, exp = 1) => {
    const r = Math.pow(base, exp);
    return Number.isFinite(r) ? r : 0;
  }],
  ['clamp', (val = 0, lo = 0, hi = 1) => Math.min(Math.max(val, Math.min(lo, hi)), Math.max(lo, hi))],
]);

function tokenizeExpression(expr: string): ExprToken[] | null {
  if (!expr || expr.length > MAX_EXPRESSION_LENGTH) return null;
  const tokens: ExprToken[] = [];
  let i = 0;
  const n = expr.length;

  while (i < n) {
    const ch = expr[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }

    // Reject brackets, quotes, backticks, semicolons, braces, assignment `=`
    if (
      ch === '[' ||
      ch === ']' ||
      ch === '{' ||
      ch === '}' ||
      ch === '"' ||
      ch === "'" ||
      ch === '`' ||
      ch === ';'
    ) {
      return null;
    }

    // Number literal: 123, 12.34, .5, 1e6
    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '.' && i + 1 < n && expr[i + 1] >= '0' && expr[i + 1] <= '9')
    ) {
      const start = i;
      let sawDot = ch === '.';
      i += 1;
      while (i < n) {
        const c = expr[i];
        if (c >= '0' && c <= '9') {
          i += 1;
        } else if (c === '.' && !sawDot) {
          sawDot = true;
          i += 1;
        } else if (c === 'e' || c === 'E') {
          i += 1;
          if (i < n && (expr[i] === '+' || expr[i] === '-')) i += 1;
          const expStart = i;
          while (i < n && expr[i] >= '0' && expr[i] <= '9') i += 1;
          if (i === expStart) return null;
          break;
        } else {
          break;
        }
      }
      // Reject member access immediately after number
      if (i < n && expr[i] === '.') return null;
      const val = Number(expr.slice(start, i));
      if (!Number.isFinite(val)) return null;
      tokens.push({ kind: 'num', value: val });
      continue;
    }

    // Reject any standalone `.` (property / prototype traversal!)
    if (ch === '.') {
      return null;
    }

    // Identifier
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const start = i;
      i += 1;
      while (i < n) {
        const c = expr[i];
        if (
          (c >= 'a' && c <= 'z') ||
          (c >= 'A' && c <= 'Z') ||
          (c >= '0' && c <= '9') ||
          c === '_' ||
          c === '-'
        ) {
          // Only allow `-` inside identifier if NOT followed by whitespace/digit arithmetic ambiguity;
          // actually keep identifiers strict `[a-zA-Z0-9_]` so `a-b` is always subtraction `a - b`!
          if (c === '-') break;
          i += 1;
        } else {
          break;
        }
      }
      const ident = expr.slice(start, i);
      if (FORBIDDEN_IDENTIFIERS.has(ident)) {
        return null;
      }
      if (ident === 'true') {
        tokens.push({ kind: 'num', value: 1 });
      } else if (ident === 'false') {
        tokens.push({ kind: 'num', value: 0 });
      } else {
        tokens.push({ kind: 'ident', name: ident });
      }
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
    if (ch === '?') {
      tokens.push({ kind: 'question' });
      i += 1;
      continue;
    }
    if (ch === ':') {
      tokens.push({ kind: 'colon' });
      i += 1;
      continue;
    }

    // Multi-char operators
    const two = expr.slice(i, i + 2);
    const three = expr.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      tokens.push({ kind: 'op', op: three.slice(0, 2) });
      i += 3;
      continue;
    }
    if (
      two === '<=' ||
      two === '>=' ||
      two === '==' ||
      two === '!=' ||
      two === '&&' ||
      two === '||' ||
      two === '**'
    ) {
      tokens.push({ kind: 'op', op: two });
      i += 2;
      continue;
    }
    if (
      ch === '+' ||
      ch === '-' ||
      ch === '*' ||
      ch === '/' ||
      ch === '%' ||
      ch === '<' ||
      ch === '>' ||
      ch === '!'
    ) {
      tokens.push({ kind: 'op', op: ch });
      i += 1;
      continue;
    }

    // Unknown character (including single `=` assignment) -> reject
    return null;
  }

  return tokens;
}

function buildNumericStateLookup(state: Hi0UiStateMap): Map<string, number> {
  const map = new Map<string, number>();
  if (!state || typeof state !== 'object') return map;
  for (const key of Object.keys(state)) {
    if (FORBIDDEN_IDENTIFIERS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(state, key)) continue;
    const val = state[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      map.set(key, val);
    } else if (typeof val === 'boolean') {
      map.set(key, val ? 1 : 0);
    } else if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed !== '') {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) {
          map.set(key, parsed);
        }
      }
    } else if (Array.isArray(val)) {
      // For checklist arrays (`string[]`), expose checked item count as numeric value!
      map.set(key, val.length);
    }
  }
  return map;
}

/**
 * Pure recursive-descent arithmetic/conditional expression evaluator over `stateKey` values.
 * Strictly static AST evaluation; rejects prototype/property access (`__proto__`, `a.b`, `a[b]`).
 */
export function evaluateHi0UiExpression(
  expression: string,
  state: Hi0UiStateMap = {},
): number | null {
  const tokens = tokenizeExpression(expression);
  if (!tokens || tokens.length === 0) return null;
  const vars = buildNumericStateLookup(state);
  let pos = 0;

  const peek = (): ExprToken | undefined => tokens[pos];
  const consume = (): ExprToken | undefined => tokens[pos++];

  const parseTernary = (depth: number): number | null => {
    if (depth > MAX_EXPR_AST_DEPTH) return null;
    const cond = parseLogicalOr(depth);
    if (cond === null) return null;
    if (peek()?.kind === 'question') {
      consume();
      const whenTrue = parseTernary(depth + 1);
      if (whenTrue === null || peek()?.kind !== 'colon') return null;
      consume();
      const whenFalse = parseTernary(depth + 1);
      if (whenFalse === null) return null;
      return cond !== 0 ? whenTrue : whenFalse;
    }
    return cond;
  };

  const parseLogicalOr = (depth: number): number | null => {
    let left = parseLogicalAnd(depth);
    if (left === null) return null;
    while (peek()?.kind === 'op' && (peek() as { kind: 'op'; op: string }).op === '||') {
      consume();
      const right = parseLogicalAnd(depth);
      if (right === null) return null;
      left = left !== 0 || right !== 0 ? 1 : 0;
    }
    return left;
  };

  const parseLogicalAnd = (depth: number): number | null => {
    let left = parseComparison(depth);
    if (left === null) return null;
    while (peek()?.kind === 'op' && (peek() as { kind: 'op'; op: string }).op === '&&') {
      consume();
      const right = parseComparison(depth);
      if (right === null) return null;
      left = left !== 0 && right !== 0 ? 1 : 0;
    }
    return left;
  };

  const parseComparison = (depth: number): number | null => {
    let left = parseAdditive(depth);
    if (left === null) return null;
    while (peek()?.kind === 'op') {
      const op = (peek() as { kind: 'op'; op: string }).op;
      if (op !== '<' && op !== '<=' && op !== '>' && op !== '>=' && op !== '==' && op !== '!=') {
        break;
      }
      consume();
      const right = parseAdditive(depth);
      if (right === null) return null;
      if (op === '<') left = left < right ? 1 : 0;
      else if (op === '<=') left = left <= right ? 1 : 0;
      else if (op === '>') left = left > right ? 1 : 0;
      else if (op === '>=') left = left >= right ? 1 : 0;
      else if (op === '==') left = Math.abs(left - right) < 1e-9 ? 1 : 0;
      else if (op === '!=') left = Math.abs(left - right) >= 1e-9 ? 1 : 0;
    }
    return left;
  };

  const parseAdditive = (depth: number): number | null => {
    let left = parseMultiplicative(depth);
    if (left === null) return null;
    while (peek()?.kind === 'op') {
      const op = (peek() as { kind: 'op'; op: string }).op;
      if (op !== '+' && op !== '-') break;
      consume();
      const right = parseMultiplicative(depth);
      if (right === null) return null;
      left = op === '+' ? left + right : left - right;
      if (!Number.isFinite(left)) return null;
    }
    return left;
  };

  const parseMultiplicative = (depth: number): number | null => {
    let left = parseExponent(depth);
    if (left === null) return null;
    while (peek()?.kind === 'op') {
      const op = (peek() as { kind: 'op'; op: string }).op;
      if (op !== '*' && op !== '/' && op !== '%') break;
      consume();
      const right = parseExponent(depth);
      if (right === null) return null;
      if (op === '*') {
        left = left * right;
      } else if (op === '/') {
        left = right === 0 ? 0 : left / right;
      } else {
        left = right === 0 ? 0 : left % right;
      }
      if (!Number.isFinite(left)) return null;
    }
    return left;
  };

  const parseExponent = (depth: number): number | null => {
    const base = parseUnary(depth);
    if (base === null) return null;
    if (peek()?.kind === 'op' && (peek() as { kind: 'op'; op: string }).op === '**') {
      consume();
      const exp = parseExponent(depth + 1);
      if (exp === null) return null;
      const val = Math.pow(base, exp);
      return Number.isFinite(val) ? val : null;
    }
    return base;
  };

  const parseUnary = (depth: number): number | null => {
    if (depth > MAX_EXPR_AST_DEPTH) return null;
    const tok = peek();
    if (tok?.kind === 'op' && (tok.op === '+' || tok.op === '-' || tok.op === '!')) {
      consume();
      const inner = parseUnary(depth + 1);
      if (inner === null) return null;
      if (tok.op === '-') return -inner;
      if (tok.op === '!') return inner === 0 ? 1 : 0;
      return inner;
    }
    return parsePrimary(depth);
  };

  const parsePrimary = (depth: number): number | null => {
    if (depth > MAX_EXPR_AST_DEPTH) return null;
    const tok = consume();
    if (!tok) return null;

    if (tok.kind === 'num') {
      return tok.value;
    }

    if (tok.kind === 'lparen') {
      const val = parseTernary(depth + 1);
      if (val === null || peek()?.kind !== 'rparen') return null;
      consume();
      return val;
    }

    if (tok.kind === 'ident') {
      // Function call: fn(arg1, arg2, ...)
      if (peek()?.kind === 'lparen') {
        const fn = SAFE_MATH_FUNCTIONS.get(tok.name);
        if (!fn) return null;
        consume(); // '('
        const args: number[] = [];
        if (peek()?.kind !== 'rparen') {
          while (true) {
            if (args.length >= 8) return null;
            const arg = parseTernary(depth + 1);
            if (arg === null) return null;
            args.push(arg);
            if (peek()?.kind === 'comma') {
              consume();
              continue;
            }
            break;
          }
        }
        if (peek()?.kind !== 'rparen') return null;
        consume();
        const result = fn(...args);
        return Number.isFinite(result) ? result : null;
      }

      // Variable lookup in safe Map (defaults to 0 when key not set yet)
      return vars.get(tok.name) ?? 0;
    }

    return null;
  };

  const out = parseTernary(0);
  if (out === null || pos !== tokens.length || !Number.isFinite(out)) {
    return null;
  }
  return Object.is(out, -0) ? 0 : out;
}

export function formatHi0UiNumber(
  value: number,
  options?: {
    format?: 'number' | 'currency' | 'percent' | 'integer';
    decimals?: number;
    prefix?: string;
  },
): string {
  const fmt = options?.format ?? 'number';
  const decimals =
    typeof options?.decimals === 'number' && Number.isFinite(options.decimals)
      ? Math.max(0, Math.min(6, Math.trunc(options.decimals)))
      : fmt === 'integer'
        ? 0
        : fmt === 'currency'
          ? Math.abs(value) >= 100 ? 0 : 2
          : fmt === 'percent'
            ? 1
            : Number.isInteger(value)
              ? 0
              : Math.abs(value) >= 100
                ? 1
                : 2;

  const formatted = value.toLocaleString('en-US', {
    minimumFractionDigits: fmt === 'number' && Number.isInteger(value) && options?.decimals === undefined ? 0 : decimals,
    maximumFractionDigits: decimals,
  });

  if (fmt === 'currency') {
    const pfx = options?.prefix ?? '$';
    return value < 0 ? `-${pfx}${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}` : `${pfx}${formatted}`;
  }
  if (fmt === 'percent') {
    return `${options?.prefix ?? ''}${formatted}%`;
  }
  return `${options?.prefix ?? ''}${formatted}`;
}

// ── Node & Document Normalization ────────────────────────────────────────────

interface NormalizedNodeCacheEntry {
  depth: number;
  node: Hi0UiNode | null;
}

interface NormalizedTableRowCacheEntry {
  columns: Hi0UiTableColumn[];
  row: Record<string, string | number | boolean>;
}

interface NormalizedTabItemCacheEntry {
  idx: number;
  tab: Hi0UiTabItem | null;
}

interface Hi0UiNormalizationCache {
  closed: WeakSet<object>;
  nodeCache: WeakMap<object, NormalizedNodeCacheEntry>;
  tableColumnsCache: WeakMap<object, Hi0UiTableColumn[]>;
  tableRowCache: WeakMap<object, NormalizedTableRowCacheEntry>;
  tabItemCache: WeakMap<object, NormalizedTabItemCacheEntry>;
}

function createHi0UiNormalizationCache(): Hi0UiNormalizationCache {
  return {
    closed: new WeakSet<object>(),
    nodeCache: new WeakMap<object, NormalizedNodeCacheEntry>(),
    tableColumnsCache: new WeakMap<object, Hi0UiTableColumn[]>(),
    tableRowCache: new WeakMap<object, NormalizedTableRowCacheEntry>(),
    tabItemCache: new WeakMap<object, NormalizedTabItemCacheEntry>(),
  };
}

export function normalizeHi0UiNode(
  raw: unknown,
  depth = 0,
  cache?: Hi0UiNormalizationCache,
): Hi0UiNode | null {
  if (depth > MAX_UI_DEPTH || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const canCache = cache !== undefined && cache.closed.has(obj);
  if (canCache) {
    const cached = cache.nodeCache.get(obj);
    if (cached !== undefined && cached.depth === depth) {
      return cached.node;
    }
  }
  const rawWeight = cleanFiniteNum(obj.weight);
  const weight =
    rawWeight !== undefined && rawWeight > 0
      ? Math.max(0.25, Math.min(12, Number(rawWeight.toFixed(2))))
      : undefined;
  const parsed = normalizeHi0UiNodeCore(obj, depth, cache);
  const result = parsed ? (weight !== undefined ? { ...parsed, weight } : parsed) : null;
  if (canCache) {
    cache.nodeCache.set(obj, { depth, node: result });
  }
  return result;
}

function normalizeHi0UiNodeCore(
  obj: Record<string, unknown>,
  depth: number,
  cache?: Hi0UiNormalizationCache,
): Hi0UiNode | null {
  const rawType =
    typeof obj.type === 'string'
      ? obj.type.trim().toLowerCase()
      : typeof obj.kind === 'string'
        ? obj.kind.trim().toLowerCase()
        : '';
  const id = cleanStr(obj.id, 64);

  const parseChildren = (input: unknown): Hi0UiNode[] => {
    if (!Array.isArray(input)) return [];
    const out: Hi0UiNode[] = [];
    for (const item of input.slice(0, MAX_UI_CHILDREN)) {
      const child = normalizeHi0UiNode(item, depth + 1, cache);
      if (child) out.push(child);
    }
    return out;
  };

  switch (rawType) {
    case 'card': {
      const title = cleanStr(obj.title, 120);
      const subtitle = cleanStr(obj.subtitle, 200);
      const badge = cleanStr(obj.badge, 40);
      const badgeTone = cleanTone(obj.badgeTone ?? obj.tone);
      const rawCardUrl = obj.sourceUrl ?? obj.url;
      const sourceUrl = isValidHi0UiActionUrl(rawCardUrl) ? rawCardUrl.trim() : undefined;
      const children = parseChildren(obj.children);
      return {
        type: 'card',
        ...(id ? { id } : {}),
        ...(title ? { title } : {}),
        ...(subtitle ? { subtitle } : {}),
        ...(badge ? { badge } : {}),
        ...(badgeTone ? { badgeTone } : {}),
        ...(sourceUrl ? { sourceUrl } : {}),
        children,
      };
    }

    case 'stack': {
      const gap = cleanGap(obj.gap);
      return {
        type: 'stack',
        ...(id ? { id } : {}),
        ...(gap !== undefined ? { gap } : {}),
        children: parseChildren(obj.children),
      };
    }

    case 'row': {
      const gap = cleanGap(obj.gap);
      const rawAlign = typeof obj.align === 'string' ? obj.align.trim().toLowerCase() : '';
      const align =
        rawAlign === 'start' ||
        rawAlign === 'center' ||
        rawAlign === 'end' ||
        rawAlign === 'stretch' ||
        rawAlign === 'between'
          ? rawAlign
          : undefined;
      return {
        type: 'row',
        ...(id ? { id } : {}),
        ...(gap !== undefined ? { gap } : {}),
        ...(align ? { align } : {}),
        ...(typeof obj.wrap === 'boolean' ? { wrap: obj.wrap } : {}),
        children: parseChildren(obj.children),
      };
    }

    case 'grid': {
      const gap = cleanGap(obj.gap);
      const rawCols = cleanFiniteNum(obj.columns);
      const columns = rawCols !== undefined ? Math.max(1, Math.min(4, Math.round(rawCols))) : 2;
      return {
        type: 'grid',
        ...(id ? { id } : {}),
        columns,
        ...(gap !== undefined ? { gap } : {}),
        children: parseChildren(obj.children),
      };
    }

    case 'tabs': {
      if (!Array.isArray(obj.tabs)) return null;
      const tabs: Hi0UiTabItem[] = [];
      for (let idx = 0; idx < Math.min(8, obj.tabs.length); idx += 1) {
        const rawTab = obj.tabs[idx];
        if (!rawTab || typeof rawTab !== 'object' || Array.isArray(rawTab)) continue;
        const canCacheTab = cache !== undefined && cache.closed.has(rawTab);
        if (canCacheTab) {
          const cachedTab = cache.tabItemCache.get(rawTab);
          if (cachedTab !== undefined && cachedTab.idx === idx) {
            if (cachedTab.tab) tabs.push(cachedTab.tab);
            continue;
          }
        }
        const tRec = rawTab as Record<string, unknown>;
        const label = cleanStr(tRec.label ?? tRec.title, 48);
        if (!label) {
          if (canCacheTab) cache.tabItemCache.set(rawTab, { idx, tab: null });
          continue;
        }
        const tabId = cleanStr(tRec.id ?? tRec.value, 48) ?? `tab-${idx + 1}`;
        const badge = cleanStr(tRec.badge, 24);
        const normalizedTab: Hi0UiTabItem = {
          id: tabId,
          label,
          ...(badge ? { badge } : {}),
          children: parseChildren(tRec.children),
        };
        if (canCacheTab) {
          cache.tabItemCache.set(rawTab, { idx, tab: normalizedTab });
        }
        tabs.push(normalizedTab);
      }
      if (tabs.length === 0) return null;
      const stateKey = cleanStateKey(obj.stateKey);
      const defaultTab = cleanStr(obj.defaultTab, 48);
      return {
        type: 'tabs',
        ...(id ? { id } : {}),
        ...(stateKey ? { stateKey } : {}),
        ...(defaultTab ? { defaultTab } : {}),
        tabs,
      };
    }

    case 'divider': {
      const label = cleanStr(obj.label, 80);
      return {
        type: 'divider',
        ...(id ? { id } : {}),
        ...(label ? { label } : {}),
      };
    }

    case 'metric': {
      const label = cleanStr(obj.label ?? obj.title, 100);
      if (!label) return null;
      const value =
        typeof obj.value === 'number' && Number.isFinite(obj.value)
          ? obj.value
          : cleanStr(obj.value, 80);
      const expression = cleanExpression(obj.expression ?? obj.formula);
      if (value === undefined && !expression) return null;
      const rawFmt = typeof obj.format === 'string' ? obj.format.trim().toLowerCase() : '';
      const format =
        rawFmt === 'number' || rawFmt === 'currency' || rawFmt === 'percent' || rawFmt === 'integer'
          ? rawFmt
          : undefined;
      const rawDec = cleanFiniteNum(obj.decimals);
      const decimals =
        rawDec !== undefined ? Math.max(0, Math.min(6, Math.trunc(rawDec))) : undefined;
      const prefix = cleanStr(obj.prefix, 16);
      const unit = cleanStr(obj.unit ?? obj.suffix, 24);
      const delta = cleanStr(obj.delta, 48);
      const deltaExpression = cleanExpression(obj.deltaExpression);
      const tone = cleanTone(obj.tone ?? obj.deltaTone);
      return {
        type: 'metric',
        ...(id ? { id } : {}),
        label,
        ...(value !== undefined ? { value } : {}),
        ...(expression ? { expression } : {}),
        ...(format ? { format } : {}),
        ...(decimals !== undefined ? { decimals } : {}),
        ...(prefix ? { prefix } : {}),
        ...(unit ? { unit } : {}),
        ...(delta ? { delta } : {}),
        ...(deltaExpression ? { deltaExpression } : {}),
        ...(tone ? { tone } : {}),
      };
    }

    case 'sparkline': {
      if (!Array.isArray(obj.values)) return null;
      const values: number[] = [];
      for (const v of obj.values.slice(0, MAX_DATA_ITEMS)) {
        const num = cleanFiniteNum(v);
        if (num !== undefined) values.push(num);
      }
      if (values.length === 0) return null;
      const label = cleanStr(obj.label ?? obj.title, 100);
      const tone = cleanTone(obj.tone);
      const rawH = cleanFiniteNum(obj.height);
      const height = rawH !== undefined ? Math.max(28, Math.min(140, Math.round(rawH))) : undefined;
      const unit = cleanStr(obj.unit, 24);
      return {
        type: 'sparkline',
        ...(id ? { id } : {}),
        ...(label ? { label } : {}),
        values,
        ...(tone ? { tone } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(typeof obj.showArea === 'boolean' ? { showArea: obj.showArea } : {}),
        ...(unit ? { unit } : {}),
      };
    }

    case 'bar-chart': {
      const rawItems = Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.bars)
          ? obj.bars
          : Array.isArray(obj.data)
            ? obj.data
            : null;
      if (!rawItems) return null;
      const items: Hi0UiBarChartItem[] = [];
      for (const entry of rawItems.slice(0, 24)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const label = cleanStr(rec.label ?? rec.name, 64);
        if (!label) continue;
        const value = cleanFiniteNum(rec.value);
        const expression = cleanExpression(rec.expression);
        if (value === undefined && !expression) continue;
        const displayValue = cleanStr(rec.displayValue, 32);
        const tone = cleanTone(rec.tone);
        items.push({
          label,
          ...(value !== undefined ? { value } : {}),
          ...(expression ? { expression } : {}),
          ...(displayValue ? { displayValue } : {}),
          ...(tone ? { tone } : {}),
        });
      }
      if (items.length === 0) return null;
      const title = cleanStr(obj.title ?? obj.label, 120);
      const max = cleanFiniteNum(obj.max);
      const unit = cleanStr(obj.unit, 24);
      const orientation =
        obj.orientation === 'vertical' || obj.orientation === 'horizontal'
          ? obj.orientation
          : undefined;
      return {
        type: 'bar-chart',
        ...(id ? { id } : {}),
        ...(title ? { title } : {}),
        items,
        ...(max !== undefined && max > 0 ? { max } : {}),
        ...(unit ? { unit } : {}),
        ...(orientation ? { orientation } : {}),
      };
    }

    case 'hero-stat':
    case 'hero': {
      const value =
        typeof obj.value === 'number' && Number.isFinite(obj.value)
          ? obj.value
          : cleanStr(obj.value, 64);
      const expression = cleanExpression(obj.expression ?? obj.formula);
      if (value === undefined && !expression) return null;
      const icon = cleanEditorialIcon(obj.icon ?? obj.condition);
      const rawFmt = typeof obj.format === 'string' ? obj.format.trim().toLowerCase() : '';
      const format =
        rawFmt === 'number' || rawFmt === 'currency' || rawFmt === 'percent' || rawFmt === 'integer'
          ? rawFmt
          : undefined;
      const rawDec = cleanFiniteNum(obj.decimals);
      const decimals =
        rawDec !== undefined ? Math.max(0, Math.min(6, Math.trunc(rawDec))) : undefined;
      const prefix = cleanStr(obj.prefix, 16);
      const unit = cleanStr(obj.unit ?? obj.suffix, 24);
      const label = cleanStr(obj.label ?? obj.title, 100);
      const detail = cleanStr(obj.detail ?? obj.subtitle ?? obj.description, 240);
      const delta = cleanStr(obj.delta, 48);
      const tone = cleanTone(obj.tone);
      return {
        type: 'hero-stat',
        ...(id ? { id } : {}),
        ...(icon ? { icon } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(expression ? { expression } : {}),
        ...(format ? { format } : {}),
        ...(decimals !== undefined ? { decimals } : {}),
        ...(prefix ? { prefix } : {}),
        ...(unit ? { unit } : {}),
        ...(label ? { label } : {}),
        ...(detail ? { detail } : {}),
        ...(delta ? { delta } : {}),
        ...(tone ? { tone } : {}),
      };
    }

    case 'range-list':
    case 'range-bars': {
      const rawItems = Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.rows)
          ? obj.rows
          : null;
      if (!rawItems) return null;
      const items: Hi0UiRangeListItem[] = [];
      for (const entry of rawItems.slice(0, 20)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const label = cleanStr(rec.label ?? rec.day ?? rec.name, 48);
        const low = cleanFiniteNum(rec.low ?? rec.min);
        const high = cleanFiniteNum(rec.high ?? rec.max);
        if (!label || low === undefined || high === undefined) continue;
        const lo = Math.min(low, high);
        const hi = Math.max(low, high);
        const icon = cleanEditorialIcon(rec.icon ?? rec.condition);
        const badge = cleanStr(rec.badge ?? rec.precip ?? rec.meta, 24);
        const lowLabel = cleanStr(rec.lowLabel, 24);
        const highLabel = cleanStr(rec.highLabel, 24);
        const current = cleanFiniteNum(rec.current);
        const tone = cleanTone(rec.tone);
        items.push({
          label,
          ...(icon ? { icon } : {}),
          ...(badge ? { badge } : {}),
          low: lo,
          high: hi,
          ...(lowLabel ? { lowLabel } : {}),
          ...(highLabel ? { highLabel } : {}),
          ...(current !== undefined ? { current } : {}),
          ...(tone ? { tone } : {}),
        });
      }
      if (items.length === 0) return null;
      const title = cleanStr(obj.title ?? obj.label, 120);
      const unit = cleanStr(obj.unit, 16);
      const min = cleanFiniteNum(obj.min);
      const max = cleanFiniteNum(obj.max);
      const rawPalette = typeof obj.palette === 'string' ? obj.palette.trim().toLowerCase() : '';
      const palette =
        rawPalette === 'thermal' || rawPalette === 'cool' || rawPalette === 'editorial'
          ? rawPalette
          : undefined;
      const footnote = cleanStr(obj.footnote ?? obj.caption, 200);
      return {
        type: 'range-list',
        ...(id ? { id } : {}),
        ...(title ? { title } : {}),
        ...(unit ? { unit } : {}),
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(palette ? { palette } : {}),
        ...(footnote ? { footnote } : {}),
        items,
      };
    }

    case 'donut':
    case 'donut-chart': {
      const rawItems = Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.segments)
          ? obj.segments
          : Array.isArray(obj.data)
            ? obj.data
            : null;
      if (!rawItems) return null;
      const items: Hi0UiDonutItem[] = [];
      for (const entry of rawItems.slice(0, 12)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const label = cleanStr(rec.label ?? rec.name, 64);
        if (!label) continue;
        const value = cleanFiniteNum(rec.value);
        const expression = cleanExpression(rec.expression);
        if (value === undefined && !expression) continue;
        const displayValue = cleanStr(rec.displayValue, 32);
        const percent = cleanStr(rec.percent, 16);
        const tone = cleanTone(rec.tone);
        items.push({
          label,
          ...(value !== undefined ? { value } : {}),
          ...(expression ? { expression } : {}),
          ...(displayValue ? { displayValue } : {}),
          ...(percent ? { percent } : {}),
          ...(tone ? { tone } : {}),
        });
      }
      if (items.length === 0) return null;
      const title = cleanStr(obj.title ?? obj.label, 120);
      const subtitle = cleanStr(obj.subtitle, 140);
      const centerValue =
        typeof obj.centerValue === 'number' && Number.isFinite(obj.centerValue)
          ? obj.centerValue
          : cleanStr(obj.centerValue, 32);
      const centerLabel = cleanStr(obj.centerLabel, 32);
      const unit = cleanStr(obj.unit, 24);
      return {
        type: 'donut',
        ...(id ? { id } : {}),
        ...(title ? { title } : {}),
        ...(subtitle ? { subtitle } : {}),
        ...(centerValue !== undefined ? { centerValue } : {}),
        ...(centerLabel ? { centerLabel } : {}),
        ...(unit ? { unit } : {}),
        items,
      };
    }

    case 'callout': {
      const content = cleanStr(obj.content ?? obj.text ?? obj.body, 1600);
      const title = cleanStr(obj.title ?? obj.label, 120);
      const items: string[] = [];
      if (Array.isArray(obj.items)) {
        for (const it of obj.items.slice(0, 12)) {
          const s = cleanStr(it, 260);
          if (s) items.push(s);
        }
      }
      if (!content && items.length === 0) return null;
      const tone = cleanTone(obj.tone);
      return {
        type: 'callout',
        ...(id ? { id } : {}),
        ...(title ? { title } : {}),
        content: content ?? '',
        ...(items.length > 0 ? { items } : {}),
        ...(tone ? { tone } : {}),
      };
    }

    case 'list': {
      const rawItems = Array.isArray(obj.items) ? obj.items : null;
      if (!rawItems) return null;
      const items: Hi0UiListItem[] = [];
      for (const entry of rawItems.slice(0, 24)) {
        if (typeof entry === 'string') {
          const text = cleanStr(entry, 240);
          if (text) items.push({ title: text });
          continue;
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const title = cleanStr(rec.title ?? rec.label ?? rec.name, 160);
        if (!title) continue;
        const detail = cleanStr(rec.detail ?? rec.description ?? rec.subtitle, 400);
        const index = cleanStr(rec.index ?? rec.number, 12);
        const icon = cleanEditorialIcon(rec.icon);
        const meta = cleanStr(rec.meta ?? rec.value ?? rec.badge, 48);
        const tone = cleanTone(rec.tone);
        const rawUrl = rec.sourceUrl ?? rec.url;
        const sourceUrl = isValidHi0UiActionUrl(rawUrl) ? rawUrl.trim() : undefined;
        items.push({
          title,
          ...(detail ? { detail } : {}),
          ...(index ? { index } : {}),
          ...(icon ? { icon } : {}),
          ...(meta ? { meta } : {}),
          ...(tone ? { tone } : {}),
          ...(sourceUrl ? { sourceUrl } : {}),
        });
      }
      if (items.length === 0) return null;
      const title = cleanStr(obj.title ?? obj.label, 120);
      return {
        type: 'list',
        ...(id ? { id } : {}),
        ...(title ? { title } : {}),
        ...(obj.ordered === true ? { ordered: true } : {}),
        items,
      };
    }

    case 'timeline': {
      const rawItems = Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.steps)
          ? obj.steps
          : Array.isArray(obj.events)
            ? obj.events
            : null;
      if (!rawItems) return null;
      const items: Hi0UiTimelineItem[] = [];
      for (const entry of rawItems.slice(0, 20)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const title = cleanStr(rec.title ?? rec.label, 160);
        if (!title) continue;
        const time = cleanStr(rec.time ?? rec.date ?? rec.step, 48);
        const detail = cleanStr(rec.detail ?? rec.description ?? rec.subtitle, 400);
        const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
        const status =
          rawStatus === 'done' || rawStatus === 'active' || rawStatus === 'upcoming'
            ? rawStatus
            : undefined;
        const tone = cleanTone(rec.tone);
        items.push({
          ...(time ? { time } : {}),
          title,
          ...(detail ? { detail } : {}),
          ...(status ? { status } : {}),
          ...(tone ? { tone } : {}),
        });
      }
      if (items.length === 0) return null;
      const title = cleanStr(obj.title ?? obj.label, 120);
      return {
        type: 'timeline',
        ...(id ? { id } : {}),
        ...(title ? { title } : {}),
        items,
      };
    }

    case 'progress': {
      const value = cleanFiniteNum(obj.value);
      const expression = cleanExpression(obj.expression);
      if (value === undefined && !expression) return null;
      const label = cleanStr(obj.label ?? obj.title, 100);
      const max = cleanFiniteNum(obj.max);
      const unit = cleanStr(obj.unit, 24);
      const tone = cleanTone(obj.tone);
      return {
        type: 'progress',
        ...(id ? { id } : {}),
        ...(label ? { label } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(expression ? { expression } : {}),
        ...(max !== undefined && max > 0 ? { max } : {}),
        ...(unit ? { unit } : {}),
        ...(tone ? { tone } : {}),
      };
    }

    case 'key-value': {
      const rawList = Array.isArray(obj.items) ? obj.items : Array.isArray(obj.entries) ? obj.entries : null;
      if (!rawList) return null;
      const items: Hi0UiKeyValueEntry[] = [];
      for (const rawEntry of rawList.slice(0, 32)) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
        const rec = rawEntry as Record<string, unknown>;
        const key = cleanStr(rec.key ?? rec.label, 80);
        if (!key) continue;
        const val =
          typeof rec.value === 'number' && Number.isFinite(rec.value)
            ? rec.value
            : cleanStr(rec.value, 160);
        const expression = cleanExpression(rec.expression);
        if (val === undefined && !expression) continue;
        const unit = cleanStr(rec.unit, 24);
        const tone = cleanTone(rec.tone);
        items.push({
          key,
          ...(val !== undefined ? { value: val } : {}),
          ...(expression ? { expression } : {}),
          ...(unit ? { unit } : {}),
          ...(rec.mono === true ? { mono: true } : {}),
          ...(tone ? { tone } : {}),
        });
      }
      if (items.length === 0) return null;
      return {
        type: 'key-value',
        ...(id ? { id } : {}),
        items,
      };
    }

    case 'table': {
      if (!Array.isArray(obj.columns)) return null;
      const canCacheCols = cache !== undefined && cache.closed.has(obj.columns);
      let columns: Hi0UiTableColumn[] | undefined = canCacheCols
        ? cache.tableColumnsCache.get(obj.columns)
        : undefined;
      if (!columns) {
        columns = [];
        for (const rawCol of obj.columns.slice(0, 12)) {
          if (typeof rawCol === 'string') {
            const clean = cleanStr(rawCol, 64);
            if (clean) columns.push({ key: clean, label: clean });
            continue;
          }
          if (!rawCol || typeof rawCol !== 'object' || Array.isArray(rawCol)) continue;
          const cRec = rawCol as Record<string, unknown>;
          const key = cleanStr(cRec.key ?? cRec.id, 64);
          const label = cleanStr(cRec.label ?? cRec.title ?? key, 64);
          if (!key || !label) continue;
          const align =
            cRec.align === 'left' || cRec.align === 'right' || cRec.align === 'center'
              ? cRec.align
              : undefined;
          columns.push({
            key,
            label,
            ...(align ? { align } : {}),
            ...(cRec.numeric === true ? { numeric: true } : {}),
          });
        }
        if (canCacheCols) {
          cache.tableColumnsCache.set(obj.columns, columns);
        }
      }
      if (columns.length === 0) return null;
      const rows: Array<Record<string, string | number | boolean>> = [];
      if (Array.isArray(obj.rows)) {
        const rowCount = Math.min(MAX_DATA_ITEMS, obj.rows.length);
        for (let rIdx = 0; rIdx < rowCount; rIdx += 1) {
          const rawRow = obj.rows[rIdx];
          if (!rawRow || typeof rawRow !== 'object') continue;
          const canCacheRow = cache !== undefined && cache.closed.has(rawRow);
          if (canCacheRow) {
            const cachedRow = cache.tableRowCache.get(rawRow);
            if (cachedRow !== undefined && cachedRow.columns === columns) {
              rows.push(cachedRow.row);
              continue;
            }
          }
          let mapped: Record<string, string | number | boolean>;
          if (Array.isArray(rawRow)) {
            mapped = {};
            for (let ci = 0; ci < columns.length; ci += 1) {
              const cell = rawRow[ci];
              if (typeof cell === 'number' && Number.isFinite(cell)) mapped[columns[ci].key] = cell;
              else if (typeof cell === 'boolean') mapped[columns[ci].key] = cell;
              else if (typeof cell === 'string') mapped[columns[ci].key] = cell.slice(0, 240);
            }
          } else {
            const rRec = rawRow as Record<string, unknown>;
            mapped = {};
            for (const col of columns) {
              if (!Object.prototype.hasOwnProperty.call(rRec, col.key)) continue;
              const cell = rRec[col.key];
              if (typeof cell === 'number' && Number.isFinite(cell)) mapped[col.key] = cell;
              else if (typeof cell === 'boolean') mapped[col.key] = cell;
              else if (typeof cell === 'string') mapped[col.key] = cell.slice(0, 240);
            }
            const rawRowUrl = rRec.sourceUrl ?? rRec.__sourceUrl ?? rRec.url;
            if (isValidHi0UiActionUrl(rawRowUrl)) {
              mapped.__sourceUrl = rawRowUrl.trim();
            }
          }
          if (canCacheRow) {
            cache.tableRowCache.set(rawRow, { columns, row: mapped });
          }
          rows.push(mapped);
        }
      }
      const stateKey = cleanStateKey(obj.stateKey);
      const filterPlaceholder = cleanStr(obj.filterPlaceholder, 80);
      return {
        type: 'table',
        ...(id ? { id } : {}),
        ...(stateKey ? { stateKey } : {}),
        ...(typeof obj.filterable === 'boolean' ? { filterable: obj.filterable } : {}),
        ...(filterPlaceholder ? { filterPlaceholder } : {}),
        columns,
        rows,
      };
    }

    case 'badge': {
      const label = cleanStr(obj.label ?? obj.text, 64);
      if (!label) return null;
      const tone = cleanTone(obj.tone);
      return {
        type: 'badge',
        ...(id ? { id } : {}),
        label,
        ...(tone ? { tone } : {}),
      };
    }

    case 'text': {
      const content = cleanStr(obj.content ?? obj.text, 2000);
      if (!content) return null;
      const rawVar = typeof obj.variant === 'string' ? obj.variant.trim().toLowerCase() : '';
      const variant =
        rawVar === 'body' ||
        rawVar === 'caption' ||
        rawVar === 'eyebrow' ||
        rawVar === 'strong' ||
        rawVar === 'muted'
          ? rawVar
          : undefined;
      return {
        type: 'text',
        ...(id ? { id } : {}),
        content,
        ...(variant ? { variant } : {}),
      };
    }

    case 'code': {
      if (typeof obj.code !== 'string') return null;
      const code = obj.code.slice(0, 8000);
      const language = cleanStr(obj.language ?? obj.lang, 32);
      return {
        type: 'code',
        ...(id ? { id } : {}),
        code,
        ...(language ? { language } : {}),
      };
    }

    case 'slider': {
      const stateKey = cleanStateKey(obj.stateKey ?? obj.id);
      const label = cleanStr(obj.label, 100);
      const min = cleanFiniteNum(obj.min);
      const max = cleanFiniteNum(obj.max);
      if (!stateKey || !label || min === undefined || max === undefined || max <= min) {
        return null;
      }
      const rawStep = cleanFiniteNum(obj.step);
      const step = rawStep !== undefined && rawStep > 0 ? rawStep : undefined;
      const rawDef = cleanFiniteNum(obj.defaultValue ?? obj.value);
      const defaultValue =
        rawDef !== undefined ? Math.min(max, Math.max(min, rawDef)) : undefined;
      const unit = cleanStr(obj.unit, 24);
      return {
        type: 'slider',
        ...(id ? { id } : {}),
        stateKey,
        label,
        min,
        max,
        ...(step !== undefined ? { step } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
        ...(unit ? { unit } : {}),
      };
    }

    case 'toggle': {
      const stateKey = cleanStateKey(obj.stateKey ?? obj.id);
      const label = cleanStr(obj.label, 100);
      if (!stateKey || !label) return null;
      const description = cleanStr(obj.description, 160);
      const defaultValue =
        typeof obj.defaultValue === 'boolean'
          ? obj.defaultValue
          : typeof obj.checked === 'boolean'
            ? obj.checked
            : undefined;
      return {
        type: 'toggle',
        ...(id ? { id } : {}),
        stateKey,
        label,
        ...(description ? { description } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      };
    }

    case 'segmented': {
      const stateKey = cleanStateKey(obj.stateKey ?? obj.id);
      if (!stateKey || !Array.isArray(obj.options)) return null;
      const options: Hi0UiOptionItem[] = [];
      for (const opt of obj.options.slice(0, 8)) {
        if (typeof opt === 'string') {
          const s = cleanStr(opt, 48);
          if (s) options.push({ value: s, label: s });
          continue;
        }
        if (!opt || typeof opt !== 'object' || Array.isArray(opt)) continue;
        const oRec = opt as Record<string, unknown>;
        const value = cleanStr(oRec.value ?? oRec.id, 48);
        const optLabel = cleanStr(oRec.label ?? value, 48);
        if (value && optLabel) options.push({ value, label: optLabel });
      }
      if (options.length < 2) return null;
      const label = cleanStr(obj.label, 100);
      const defaultValue = cleanStr(obj.defaultValue ?? obj.value, 48);
      return {
        type: 'segmented',
        ...(id ? { id } : {}),
        stateKey,
        ...(label ? { label } : {}),
        options,
        ...(defaultValue ? { defaultValue } : {}),
      };
    }

    case 'select': {
      const stateKey = cleanStateKey(obj.stateKey ?? obj.id);
      const label = cleanStr(obj.label, 100);
      if (!stateKey || !label || !Array.isArray(obj.options)) return null;
      const options: Hi0UiOptionItem[] = [];
      for (const opt of obj.options.slice(0, 32)) {
        if (typeof opt === 'string') {
          const s = cleanStr(opt, 64);
          if (s) options.push({ value: s, label: s });
          continue;
        }
        if (!opt || typeof opt !== 'object' || Array.isArray(opt)) continue;
        const oRec = opt as Record<string, unknown>;
        const value = cleanStr(oRec.value ?? oRec.id, 64);
        const optLabel = cleanStr(oRec.label ?? value, 64);
        if (value && optLabel) options.push({ value, label: optLabel });
      }
      if (options.length === 0) return null;
      const defaultValue = cleanStr(obj.defaultValue ?? obj.value, 64);
      return {
        type: 'select',
        ...(id ? { id } : {}),
        stateKey,
        label,
        ...(typeof obj.hideLabel === 'boolean' ? { hideLabel: obj.hideLabel } : {}),
        options,
        ...(defaultValue ? { defaultValue } : {}),
      };
    }

    case 'checklist': {
      const stateKey = cleanStateKey(obj.stateKey ?? obj.id) ?? 'checklist';
      if (!Array.isArray(obj.items)) return null;
      const items: Hi0UiChecklistEntry[] = [];
      for (let idx = 0; idx < Math.min(32, obj.items.length); idx += 1) {
        const rawIt = obj.items[idx];
        if (!rawIt || typeof rawIt !== 'object' || Array.isArray(rawIt)) continue;
        const itRec = rawIt as Record<string, unknown>;
        const itemLabel = cleanStr(itRec.label ?? itRec.text, 160);
        if (!itemLabel) continue;
        const itemId = cleanStr(itRec.id ?? itRec.key, 64) ?? `item-${idx + 1}`;
        const meta = cleanStr(itRec.meta, 64);
        const defaultChecked =
          typeof itRec.defaultChecked === 'boolean'
            ? itRec.defaultChecked
            : typeof itRec.checked === 'boolean'
              ? itRec.checked
              : undefined;
        items.push({
          id: itemId,
          label: itemLabel,
          ...(meta ? { meta } : {}),
          ...(defaultChecked !== undefined ? { defaultChecked } : {}),
        });
      }
      if (items.length === 0) return null;
      const label = cleanStr(obj.label ?? obj.title, 100);
      return {
        type: 'checklist',
        ...(id ? { id } : {}),
        stateKey,
        ...(label ? { label } : {}),
        items,
      };
    }

    case 'action-button': {
      const label = cleanStr(obj.label ?? obj.title, 64);
      const nestedAction =
        obj.action && typeof obj.action === 'object' && !Array.isArray(obj.action)
          ? (obj.action as Record<string, unknown>)
          : null;
      const rawUrlCandidate = obj.url ?? nestedAction?.url;
      const rawPromptCandidate = obj.prompt ?? nestedAction?.prompt;
      const rawAppCandidate = obj.appId ?? obj.app ?? nestedAction?.appId ?? nestedAction?.app;
      const rawIncludeState =
        typeof obj.includeState === 'boolean'
          ? obj.includeState
          : typeof nestedAction?.includeState === 'boolean'
            ? nestedAction.includeState
            : undefined;
      const explicitIntent =
        typeof obj.intent === 'string'
          ? obj.intent.trim()
          : typeof nestedAction?.intent === 'string'
            ? nestedAction.intent.trim()
            : typeof nestedAction?.type === 'string'
              ? nestedAction.type.trim()
              : '';
      const rawIntent =
        explicitIntent ||
        (isValidHi0UiActionUrl(rawUrlCandidate)
          ? 'open_url'
          : typeof rawPromptCandidate === 'string' && rawPromptCandidate.trim()
            ? 'send_prompt'
            : typeof rawAppCandidate === 'string' && rawAppCandidate.trim()
              ? 'launch_app'
              : '');
      if (!label || !ALLOWED_INTENT_SET.has(rawIntent)) {
        return null;
      }
      const intent = rawIntent as Hi0UiActionIntent;
      const rawVariant = typeof obj.variant === 'string' ? obj.variant.trim().toLowerCase() : '';
      const variant =
        rawVariant === 'primary' ||
        rawVariant === 'secondary' ||
        rawVariant === 'ghost' ||
        rawVariant === 'danger'
          ? rawVariant
          : undefined;

      if (intent === 'open_url') {
        if (!isValidHi0UiActionUrl(rawUrlCandidate)) return null;
        return {
          type: 'action-button',
          ...(id ? { id } : {}),
          label,
          ...(variant ? { variant } : {}),
          intent,
          url: rawUrlCandidate.trim(),
        };
      }

      if (intent === 'send_prompt') {
        const prompt = cleanStr(rawPromptCandidate, 1200) ?? label;
        return {
          type: 'action-button',
          ...(id ? { id } : {}),
          label,
          ...(variant ? { variant } : {}),
          intent,
          prompt,
          ...(typeof rawIncludeState === 'boolean' ? { includeState: rawIncludeState } : {}),
        };
      }

      if (intent === 'launch_app') {
        const appId = cleanStr(rawAppCandidate, 64);
        if (!appId) return null;
        return {
          type: 'action-button',
          ...(id ? { id } : {}),
          label,
          ...(variant ? { variant } : {}),
          intent,
          appId,
        };
      }

      return {
        type: 'action-button',
        ...(id ? { id } : {}),
        label,
        ...(variant ? { variant } : {}),
        intent,
      };
    }

    default:
      return null;
  }
}

export function normalizeHi0UiDocument(
  raw: unknown,
  options: { allowEmptyStreamingShell?: boolean } = {},
  cache?: Hi0UiNormalizationCache,
): Hi0UiDocument | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;

  const id = cleanStr(obj.id, 64);
  const title = cleanStr(obj.title, 120);
  const subtitle = cleanStr(obj.subtitle, 200);
  const badge = cleanStr(obj.badge, 40);
  const badgeTone = cleanTone(obj.badgeTone);
  const rawSlot = typeof obj.slot === 'string' ? (obj.slot.trim() as Hi0UiSlot) : undefined;
  const slot = rawSlot && ALLOWED_SLOTS.has(rawSlot) ? rawSlot : undefined;
  const rawSurfaceTone =
    typeof obj.tone === 'string' ? (obj.tone.trim().toLowerCase() as Hi0UiSurfaceTone) : undefined;
  const tone =
    rawSurfaceTone && ALLOWED_SURFACE_TONES.has(rawSurfaceTone) ? rawSurfaceTone : undefined;

  let initialState: Record<string, number | boolean | string | string[]> | undefined;
  if (obj.initialState && typeof obj.initialState === 'object' && !Array.isArray(obj.initialState)) {
    const rawState = obj.initialState as Record<string, unknown>;
    const cleaned: Record<string, number | boolean | string | string[]> = {};
    for (const k of Object.keys(rawState).slice(0, 64)) {
      const safeKey = cleanStateKey(k);
      if (!safeKey || !Object.prototype.hasOwnProperty.call(rawState, k)) continue;
      const v = rawState[k];
      if (typeof v === 'number' && Number.isFinite(v)) {
        cleaned[safeKey] = v;
      } else if (typeof v === 'boolean') {
        cleaned[safeKey] = v;
      } else if (typeof v === 'string') {
        cleaned[safeKey] = v.slice(0, 240);
      } else if (Array.isArray(v)) {
        cleaned[safeKey] = v
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.slice(0, 64))
          .slice(0, 32);
      }
    }
    if (Object.keys(cleaned).length > 0) {
      initialState = cleaned;
    }
  }

  let root: Hi0UiNode | null = null;
  if (obj.root && typeof obj.root === 'object') {
    root = normalizeHi0UiNode(obj.root, 0, cache);
  } else if (Array.isArray(obj.children)) {
    root = normalizeHi0UiNode({ type: 'stack', gap: obj.gap, children: obj.children }, 0, cache);
  } else if (typeof obj.type === 'string') {
    root = normalizeHi0UiNode(obj, 0, cache);
  }

  if (!root) {
    if (options.allowEmptyStreamingShell && (title || subtitle || badge || id)) {
      root = { type: 'stack', children: [] };
    } else {
      return null;
    }
  }

  return {
    version: 1,
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(badge ? { badge } : {}),
    ...(badgeTone ? { badgeTone } : {}),
    ...(slot ? { slot } : {}),
    ...(tone ? { tone } : {}),
    ...(initialState ? { initialState } : {}),
    root,
  };
}

// ── Incremental Streaming JSON Auto-Closer (`compileStreamingHi0Ui`) ─────────

interface JsonContainerFrame {
  kind: 'object' | 'array';
  phase:
    | 'expect_key_or_end'
    | 'in_key'
    | 'expect_colon'
    | 'expect_value'
    | 'expect_value_or_end'
    | 'after_value'
    | 'after_comma';
  /** Output buffer length right before the current in-progress entry (or comma before it). */
  beforeEntryLen: number;
  /** Live object container (when building AST and kind === 'object'). */
  obj?: Record<string, unknown>;
  /** Live array container (when building AST and kind === 'array'). */
  arr?: unknown[];
  /** Current object property key once the key string completes (when building AST). */
  currentKey?: string | null;
}

function setOwnProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function parseHexDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return -1;
}

function stripFenceWrapper(raw: string): string {
  let text = raw.trimStart();
  let hadOpeningFence = false;
  if (text.startsWith('```')) {
    const nl = text.indexOf('\n');
    if (nl === -1) return '';
    text = text.slice(nl + 1);
    hadOpeningFence = true;
  }
  const trimmedEnd = text.trimEnd();
  if (trimmedEnd.endsWith('```')) {
    return trimmedEnd.slice(0, -3).trim();
  }
  return hadOpeningFence ? trimmedEnd.trimStart() : trimmedEnd;
}

const VALID_JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const TRAILING_UNICODE_ESCAPE_RE = /\\u[0-9a-fA-F]{0,3}$/;

type FenceCacheTag = '1' | '0' | 'u';

interface AstSnapshotResult {
  ok: boolean;
  value: unknown;
  error: string | null;
}

/**
 * Stateful incremental O(N) stack-driven partial JSON scanner & AST builder.
 * - In string-repair mode (`buildAst = false`), preserves emitted repaired JSON for `repairPartialHi0UiJson`.
 * - In AST mode (`buildAst = true`), builds parsed JS objects/arrays directly on the stack, marks closed
 *   containers immutable for structural sharing, and snapshots only the open active spine without
 *   allocating a repaired JSON string or running `JSON.parse`.
 */
class IncrementalHi0UiJsonScanner {
  readonly buildAst: boolean;
  firstBrace = -1;
  stack: JsonContainerFrame[] = [];
  outStr = '';
  outLen = 0;
  inString = false;
  escaped = false;
  strBuf = '';
  unicodePending = 0;
  unicodeAcc = 0;
  primitiveStartOutLen = -1;
  primitiveStartSrcIdx = -1;
  i = 0;
  stopped = false;
  rootClosed = false;
  hadSanitization = false;
  parseError: string | null = null;
  rootValue: Record<string, unknown> | null = null;
  astRevision = 0;
  normCache: Hi0UiNormalizationCache;
  lastClean = '';
  lastFenceTag: FenceCacheTag | '' = '';
  lastAstRevision = -1;
  lastTailKind = -1;
  lastTailValue: unknown = undefined;
  lastResult: Hi0UiCompileResult | null = null;

  constructor(buildAst = false) {
    this.buildAst = buildAst;
    this.normCache = createHi0UiNormalizationCache();
  }

  reset(): void {
    this.firstBrace = -1;
    this.stack.length = 0;
    this.outStr = '';
    this.outLen = 0;
    this.inString = false;
    this.escaped = false;
    this.strBuf = '';
    this.unicodePending = 0;
    this.unicodeAcc = 0;
    this.primitiveStartOutLen = -1;
    this.primitiveStartSrcIdx = -1;
    this.i = 0;
    this.stopped = false;
    this.rootClosed = false;
    this.hadSanitization = false;
    this.parseError = null;
    this.rootValue = null;
    this.astRevision = 0;
    this.normCache = createHi0UiNormalizationCache();
    this.lastClean = '';
    this.lastFenceTag = '';
    this.lastAstRevision = -1;
    this.lastTailKind = -1;
    this.lastTailValue = undefined;
    this.lastResult = null;
  }

  canExtend(clean: string): boolean {
    const prev = this.lastClean;
    const prevLen = prev.length;
    if (prevLen === 0 || clean.length < prevLen) return false;
    if (clean.length === prevLen) return clean === prev;
    return (
      clean.charCodeAt(prevLen - 1) === prev.charCodeAt(prevLen - 1) &&
      clean.startsWith(prev)
    );
  }

  advance(clean: string, knownPrefixMatch = false): void {
    if (!knownPrefixMatch && !this.canExtend(clean)) {
      this.reset();
    }

    if (this.stopped) {
      this.lastClean = clean;
      return;
    }

    if (this.firstBrace === -1) {
      const searchFrom = this.lastClean.length;
      const found = clean.indexOf('{', searchFrom);
      this.lastClean = clean;
      if (found === -1) return;
      this.firstBrace = found;
      this.i = found;
    } else {
      this.lastClean = clean;
    }

    if (this.buildAst) {
      this.advanceAst(clean);
      return;
    }

    const src = clean;
    const stack = this.stack;
    let outStr = this.outStr;
    let outLen = this.outLen;
    let sliceStart = -1;
    let inString = this.inString;
    let escaped = this.escaped;
    let primitiveStartOutLen = this.primitiveStartOutLen;
    let primitiveStartSrcIdx = this.primitiveStartSrcIdx;
    let i = this.i;
    let stopped = false;
    let rootClosed = false;
    let hadSanitization = this.hadSanitization;

    const flushSlice = (endIdx: number): void => {
      if (sliceStart !== -1) {
        if (endIdx > sliceStart) {
          outStr += src.slice(sliceStart, endIdx);
          outLen += endIdx - sliceStart;
        }
        sliceStart = -1;
      }
    };

    const emitCharAt = (idx: number): void => {
      if (sliceStart === -1) {
        sliceStart = idx;
      }
    };

    const emitLiteral = (endIdx: number, lit: string): void => {
      flushSlice(endIdx);
      outStr += lit;
      outLen += lit.length;
    };

    const currentOutLen = (idx: number): number =>
      sliceStart === -1 ? outLen : outLen + (idx - sliceStart);

    const truncateTo = (idx: number, targetLen: number): void => {
      flushSlice(idx);
      if (targetLen >= outLen) return;
      outStr = outStr.slice(0, targetLen);
      outLen = targetLen;
    };

    const finishPrimitiveIfOpen = (endIdx: number): boolean => {
      if (primitiveStartOutLen === -1) return true;
      const tok = src.slice(primitiveStartSrcIdx, endIdx);
      primitiveStartOutLen = -1;
      primitiveStartSrcIdx = -1;
      if (tok === 'true' || tok === 'false' || tok === 'null') {
        return true;
      }
      if (VALID_JSON_NUMBER_RE.test(tok)) {
        return true;
      }
      return false;
    };

    while (i < src.length) {
      const code = src.charCodeAt(i);

      if (inString) {
        if (escaped) {
          escaped = false;
          emitCharAt(i);
          i += 1;
          continue;
        }
        if (code === 0x5c /* \\ */) {
          escaped = true;
          emitCharAt(i);
          i += 1;
          continue;
        }
        if (code === 0x22 /* " */) {
          inString = false;
          emitCharAt(i);
          const top = stack[stack.length - 1];
          if (top) {
            if (top.kind === 'object' && top.phase === 'in_key') {
              top.phase = 'expect_colon';
            } else {
              top.phase = 'after_value';
            }
          }
          i += 1;
          continue;
        }
        // Escape raw control characters inside open LLM strings so JSON.parse never fails
        if (code < 0x20) {
          hadSanitization = true;
          if (code === 0x0a /* \n */) emitLiteral(i, '\\n');
          else if (code === 0x0d /* \r */) emitLiteral(i, '\\r');
          else if (code === 0x09 /* \t */) emitLiteral(i, '\\t');
          else emitLiteral(i, `\\u${code.toString(16).padStart(4, '0')}`);
        } else {
          emitCharAt(i);
        }
        i += 1;
        continue;
      }

      // Outside string
      if (
        code === 0x20 /* ' ' */ ||
        code === 0x09 /* \t */ ||
        code === 0x0a /* \n */ ||
        code === 0x0d /* \r */
      ) {
        if (primitiveStartOutLen !== -1) {
          if (!finishPrimitiveIfOpen(i)) {
            stopped = true;
            break;
          }
          const top = stack[stack.length - 1];
          if (top) top.phase = 'after_value';
        }
        flushSlice(i);
        i += 1;
        continue;
      }

      if (
        primitiveStartOutLen !== -1 &&
        (code === 0x2c /* , */ || code === 0x7d /* } */ || code === 0x5d /* ] */)
      ) {
        if (!finishPrimitiveIfOpen(i)) {
          stopped = true;
          break;
        }
        const top = stack[stack.length - 1];
        if (top) top.phase = 'after_value';
      }

      if (code === 0x7b /* { */) {
        const parent = stack[stack.length - 1];
        if (parent && parent.kind === 'array' && parent.phase === 'expect_value_or_end') {
          parent.beforeEntryLen = currentOutLen(i);
        }
        emitCharAt(i);
        stack.push({
          kind: 'object',
          phase: 'expect_key_or_end',
          beforeEntryLen: currentOutLen(i + 1),
        });
        i += 1;
        continue;
      }

      if (code === 0x5b /* [ */) {
        const parent = stack[stack.length - 1];
        if (parent && parent.kind === 'array' && parent.phase === 'expect_value_or_end') {
          parent.beforeEntryLen = currentOutLen(i);
        }
        emitCharAt(i);
        stack.push({
          kind: 'array',
          phase: 'expect_value_or_end',
          beforeEntryLen: currentOutLen(i + 1),
        });
        i += 1;
        continue;
      }

      if (code === 0x7d /* } */) {
        const top = stack[stack.length - 1];
        if (!top || top.kind !== 'object') {
          stopped = true;
          break;
        }
        if (top.phase === 'after_comma') {
          hadSanitization = true;
          truncateTo(i, top.beforeEntryLen);
        }
        emitCharAt(i);
        stack.pop();
        const parent = stack[stack.length - 1];
        if (parent) parent.phase = 'after_value';
        i += 1;
        if (stack.length === 0) {
          flushSlice(i);
          stopped = true;
          rootClosed = true;
          break;
        }
        continue;
      }

      if (code === 0x5d /* ] */) {
        const top = stack[stack.length - 1];
        if (!top || top.kind !== 'array') {
          stopped = true;
          break;
        }
        if (top.phase === 'after_comma') {
          hadSanitization = true;
          truncateTo(i, top.beforeEntryLen);
        }
        emitCharAt(i);
        stack.pop();
        const parent = stack[stack.length - 1];
        if (parent) parent.phase = 'after_value';
        i += 1;
        if (stack.length === 0) {
          flushSlice(i);
          stopped = true;
          rootClosed = true;
          break;
        }
        continue;
      }

      if (code === 0x22 /* " */) {
        const top = stack[stack.length - 1];
        if (!top) {
          stopped = true;
          break;
        }
        if (
          top.kind === 'object' &&
          (top.phase === 'expect_key_or_end' || top.phase === 'after_comma')
        ) {
          if (top.phase === 'expect_key_or_end') {
            top.beforeEntryLen = currentOutLen(i);
          }
          top.phase = 'in_key';
        } else if (
          (top.kind === 'object' && top.phase === 'expect_value') ||
          (top.kind === 'array' &&
            (top.phase === 'expect_value_or_end' ||
              top.phase === 'expect_value' ||
              top.phase === 'after_comma'))
        ) {
          if (top.kind === 'array' && top.phase === 'expect_value_or_end') {
            top.beforeEntryLen = currentOutLen(i);
          }
          top.phase = 'expect_value';
        } else {
          stopped = true;
          break;
        }
        inString = true;
        emitCharAt(i);
        i += 1;
        continue;
      }

      if (code === 0x3a /* : */) {
        const top = stack[stack.length - 1];
        if (!top || top.kind !== 'object' || top.phase !== 'expect_colon') {
          stopped = true;
          break;
        }
        emitCharAt(i);
        top.phase = 'expect_value';
        i += 1;
        continue;
      }

      if (code === 0x2c /* , */) {
        const top = stack[stack.length - 1];
        if (!top || top.phase !== 'after_value') {
          stopped = true;
          break;
        }
        top.beforeEntryLen = currentOutLen(i);
        emitCharAt(i);
        top.phase = 'after_comma';
        i += 1;
        continue;
      }

      // Primitive character (number, true, false, null)
      const top = stack[stack.length - 1];
      if (!top) {
        stopped = true;
        break;
      }
      if (primitiveStartOutLen === -1) {
        if (top.kind === 'object' && top.phase !== 'expect_value') {
          stopped = true;
          break;
        }
        if (
          top.kind === 'array' &&
          top.phase !== 'expect_value_or_end' &&
          top.phase !== 'expect_value' &&
          top.phase !== 'after_comma'
        ) {
          stopped = true;
          break;
        }
        if (top.kind === 'array' && top.phase === 'expect_value_or_end') {
          top.beforeEntryLen = currentOutLen(i);
        }
        top.phase = 'expect_value';
        primitiveStartOutLen = currentOutLen(i);
        primitiveStartSrcIdx = i;
      }
      emitCharAt(i);
      i += 1;
    }

    flushSlice(i);

    this.outStr = outStr;
    this.outLen = outLen;
    this.inString = inString;
    this.escaped = escaped;
    this.primitiveStartOutLen = primitiveStartOutLen;
    this.primitiveStartSrcIdx = primitiveStartSrcIdx;
    this.i = i;
    this.stopped = stopped;
    this.rootClosed = rootClosed;
    this.hadSanitization = hadSanitization;
  }

  private advanceAst(src: string): void {
    const stack = this.stack;
    const closed = this.normCache.closed;
    let inString = this.inString;
    let escaped = this.escaped;
    let strBuf = this.strBuf;
    let strSliceStart = -1;
    let unicodePending = this.unicodePending;
    let unicodeAcc = this.unicodeAcc;
    let primitiveStartSrcIdx = this.primitiveStartSrcIdx;
    let i = this.i;
    let stopped = false;
    let rootClosed = false;
    let hadSanitization = this.hadSanitization;
    let parseError = this.parseError;
    let astRevision = this.astRevision;

    const flushStrSlice = (endIdx: number): void => {
      if (strSliceStart !== -1) {
        if (endIdx > strSliceStart) {
          strBuf += src.slice(strSliceStart, endIdx);
        }
        strSliceStart = -1;
      }
    };

    const commitValueToTop = (val: unknown): void => {
      const top = stack[stack.length - 1];
      if (!top) return;
      if (top.kind === 'object') {
        setOwnProp(top.obj!, top.currentKey!, val);
        top.currentKey = null;
      } else {
        top.arr!.push(val);
      }
      top.phase = 'after_value';
      astRevision += 1;
    };

    const finishPrimitiveIfOpen = (endIdx: number): boolean => {
      if (primitiveStartSrcIdx === -1) return true;
      const tok = src.slice(primitiveStartSrcIdx, endIdx);
      primitiveStartSrcIdx = -1;
      if (tok === 'true') {
        commitValueToTop(true);
        return true;
      }
      if (tok === 'false') {
        commitValueToTop(false);
        return true;
      }
      if (tok === 'null') {
        commitValueToTop(null);
        return true;
      }
      if (VALID_JSON_NUMBER_RE.test(tok)) {
        commitValueToTop(Number(tok));
        return true;
      }
      return false;
    };

    while (i < src.length) {
      const code = src.charCodeAt(i);

      if (inString) {
        if (unicodePending > 0) {
          const digit = parseHexDigit(code);
          if (digit === -1) {
            parseError = 'Invalid Unicode escape sequence';
            astRevision += 1;
            stopped = true;
            break;
          }
          unicodeAcc = (unicodeAcc << 4) | digit;
          unicodePending -= 1;
          if (unicodePending === 0) {
            strBuf += String.fromCharCode(unicodeAcc);
            unicodeAcc = 0;
          }
          i += 1;
          continue;
        }
        if (escaped) {
          escaped = false;
          if (code === 0x22 /* " */) strBuf += '"';
          else if (code === 0x5c /* \\ */) strBuf += '\\';
          else if (code === 0x2f /* / */) strBuf += '/';
          else if (code === 0x62 /* b */) strBuf += '\b';
          else if (code === 0x66 /* f */) strBuf += '\f';
          else if (code === 0x6e /* n */) strBuf += '\n';
          else if (code === 0x72 /* r */) strBuf += '\r';
          else if (code === 0x74 /* t */) strBuf += '\t';
          else if (code === 0x75 /* u */) {
            unicodePending = 4;
            unicodeAcc = 0;
          } else {
            parseError = 'Invalid escape character in string';
            astRevision += 1;
            stopped = true;
            break;
          }
          i += 1;
          continue;
        }
        if (code === 0x5c /* \\ */) {
          flushStrSlice(i);
          escaped = true;
          i += 1;
          continue;
        }
        if (code === 0x22 /* " */) {
          flushStrSlice(i);
          inString = false;
          const completed = strBuf;
          strBuf = '';
          const top = stack[stack.length - 1];
          if (top) {
            if (top.kind === 'object' && top.phase === 'in_key') {
              top.currentKey = completed;
              top.phase = 'expect_colon';
            } else {
              commitValueToTop(completed);
            }
          }
          i += 1;
          continue;
        }
        if (code < 0x20) {
          // Raw control characters inside open LLM strings are preserved as their decoded char
          hadSanitization = true;
        }
        if (strSliceStart === -1) {
          strSliceStart = i;
        }
        i += 1;
        continue;
      }

      // Outside string
      if (
        code === 0x20 /* ' ' */ ||
        code === 0x09 /* \t */ ||
        code === 0x0a /* \n */ ||
        code === 0x0d /* \r */
      ) {
        if (primitiveStartSrcIdx !== -1) {
          if (!finishPrimitiveIfOpen(i)) {
            stopped = true;
            break;
          }
        }
        i += 1;
        continue;
      }

      if (
        primitiveStartSrcIdx !== -1 &&
        (code === 0x2c /* , */ || code === 0x7d /* } */ || code === 0x5d /* ] */)
      ) {
        if (!finishPrimitiveIfOpen(i)) {
          stopped = true;
          break;
        }
      }

      if (code === 0x7b /* { */) {
        const parent = stack[stack.length - 1];
        if (parent) {
          if (parent.kind === 'object') {
            if (parent.phase !== 'expect_value') {
              parseError = 'Unexpected object start in object';
              astRevision += 1;
              stopped = true;
              break;
            }
          } else if (
            parent.phase !== 'expect_value_or_end' &&
            parent.phase !== 'expect_value' &&
            parent.phase !== 'after_comma'
          ) {
            parseError = 'Unexpected object start in array';
            astRevision += 1;
            stopped = true;
            break;
          }
        }
        stack.push({
          kind: 'object',
          phase: 'expect_key_or_end',
          beforeEntryLen: 0,
          obj: {},
          currentKey: null,
        });
        astRevision += 1;
        i += 1;
        continue;
      }

      if (code === 0x5b /* [ */) {
        const parent = stack[stack.length - 1];
        if (!parent) {
          parseError = 'Unexpected array start at root';
          astRevision += 1;
          stopped = true;
          break;
        }
        if (parent.kind === 'object') {
          if (parent.phase !== 'expect_value') {
            parseError = 'Unexpected array start in object';
            astRevision += 1;
            stopped = true;
            break;
          }
        } else if (
          parent.phase !== 'expect_value_or_end' &&
          parent.phase !== 'expect_value' &&
          parent.phase !== 'after_comma'
        ) {
          parseError = 'Unexpected array start in array';
          astRevision += 1;
          stopped = true;
          break;
        }
        stack.push({
          kind: 'array',
          phase: 'expect_value_or_end',
          beforeEntryLen: 0,
          arr: [],
        });
        astRevision += 1;
        i += 1;
        continue;
      }

      if (code === 0x7d /* } */) {
        const top = stack[stack.length - 1];
        if (!top || top.kind !== 'object') {
          stopped = true;
          break;
        }
        if (top.phase === 'after_comma') {
          hadSanitization = true;
        }
        stack.pop();
        const completedObj = top.obj!;
        closed.add(completedObj);
        if (stack.length === 0) {
          this.rootValue = completedObj;
          astRevision += 1;
          i += 1;
          stopped = true;
          rootClosed = true;
          break;
        }
        commitValueToTop(completedObj);
        i += 1;
        continue;
      }

      if (code === 0x5d /* ] */) {
        const top = stack[stack.length - 1];
        if (!top || top.kind !== 'array') {
          stopped = true;
          break;
        }
        if (top.phase === 'after_comma') {
          hadSanitization = true;
        }
        stack.pop();
        const completedArr = top.arr!;
        closed.add(completedArr);
        if (stack.length === 0) {
          astRevision += 1;
          i += 1;
          stopped = true;
          rootClosed = true;
          break;
        }
        commitValueToTop(completedArr);
        i += 1;
        continue;
      }

      if (code === 0x22 /* " */) {
        const top = stack[stack.length - 1];
        if (!top) {
          stopped = true;
          break;
        }
        if (
          top.kind === 'object' &&
          (top.phase === 'expect_key_or_end' || top.phase === 'after_comma')
        ) {
          top.phase = 'in_key';
        } else if (
          (top.kind === 'object' && top.phase === 'expect_value') ||
          (top.kind === 'array' &&
            (top.phase === 'expect_value_or_end' ||
              top.phase === 'expect_value' ||
              top.phase === 'after_comma'))
        ) {
          top.phase = 'expect_value';
        } else {
          stopped = true;
          break;
        }
        inString = true;
        strBuf = '';
        strSliceStart = -1;
        escaped = false;
        unicodePending = 0;
        unicodeAcc = 0;
        i += 1;
        continue;
      }

      if (code === 0x3a /* : */) {
        const top = stack[stack.length - 1];
        if (!top || top.kind !== 'object' || top.phase !== 'expect_colon') {
          stopped = true;
          break;
        }
        top.phase = 'expect_value';
        i += 1;
        continue;
      }

      if (code === 0x2c /* , */) {
        const top = stack[stack.length - 1];
        if (!top || top.phase !== 'after_value') {
          stopped = true;
          break;
        }
        top.phase = 'after_comma';
        i += 1;
        continue;
      }

      // Primitive character (number, true, false, null)
      const top = stack[stack.length - 1];
      if (!top) {
        stopped = true;
        break;
      }
      if (primitiveStartSrcIdx === -1) {
        if (top.kind === 'object' && top.phase !== 'expect_value') {
          stopped = true;
          break;
        }
        if (
          top.kind === 'array' &&
          top.phase !== 'expect_value_or_end' &&
          top.phase !== 'expect_value' &&
          top.phase !== 'after_comma'
        ) {
          stopped = true;
          break;
        }
        top.phase = 'expect_value';
        primitiveStartSrcIdx = i;
      }
      i += 1;
    }

    if (inString) {
      flushStrSlice(i);
    }

    this.inString = inString;
    this.escaped = escaped;
    this.strBuf = strBuf;
    this.unicodePending = unicodePending;
    this.unicodeAcc = unicodeAcc;
    this.primitiveStartSrcIdx = primitiveStartSrcIdx;
    this.i = i;
    this.stopped = stopped;
    this.rootClosed = rootClosed;
    this.hadSanitization = hadSanitization;
    this.parseError = parseError;
    this.astRevision = astRevision;
  }

  private resolvePartialLeaf(): { kind: 0 | 1 | 2; value: unknown } {
    if (this.stack.length === 0) {
      return { kind: 0, value: undefined };
    }
    const top = this.stack[this.stack.length - 1]!;
    if (this.inString) {
      if (top.kind === 'object' && top.phase === 'in_key') {
        return { kind: 0, value: undefined };
      }
      return { kind: 1, value: this.strBuf };
    }
    if (this.primitiveStartSrcIdx !== -1) {
      const tok = this.lastClean.slice(this.primitiveStartSrcIdx, this.i);
      if ('true'.startsWith(tok)) {
        return { kind: 2, value: true };
      }
      if ('false'.startsWith(tok)) {
        return { kind: 2, value: false };
      }
      if ('null'.startsWith(tok)) {
        return { kind: 2, value: null };
      }
      const numTok = tok.replace(/[eE][+-]?$/, '').replace(/\.$/, '');
      if (VALID_JSON_NUMBER_RE.test(numTok)) {
        return { kind: 2, value: Number(numTok) };
      }
      return { kind: 0, value: undefined };
    }
    return { kind: 0, value: undefined };
  }

  snapshotValue(precomputedLeaf?: { kind: 0 | 1 | 2; value: unknown }): AstSnapshotResult {
    if (this.firstBrace === -1) {
      return { ok: false, value: null, error: null };
    }
    if (this.parseError !== null) {
      return { ok: false, value: null, error: this.parseError };
    }
    const stack = this.stack;
    if (stack.length === 0) {
      return { ok: this.rootValue !== null, value: this.rootValue, error: null };
    }

    let rootClone: Record<string, unknown> | unknown[] | null = null;
    let prevClone: Record<string, unknown> | unknown[] | null = null;

    for (let k = 0; k < stack.length; k += 1) {
      const frame = stack[k]!;
      const clone: Record<string, unknown> | unknown[] =
        frame.kind === 'object' ? { ...frame.obj! } : [...frame.arr!];
      if (k === 0) {
        rootClone = clone;
      } else {
        const parent = stack[k - 1]!;
        if (parent.kind === 'object') {
          setOwnProp(prevClone as Record<string, unknown>, parent.currentKey!, clone);
        } else {
          (prevClone as unknown[]).push(clone);
        }
      }
      prevClone = clone;
    }

    const leaf = precomputedLeaf ?? this.resolvePartialLeaf();
    if (leaf.kind !== 0 && prevClone !== null) {
      const top = stack[stack.length - 1]!;
      if (top.kind === 'object') {
        setOwnProp(prevClone as Record<string, unknown>, top.currentKey!, leaf.value);
      } else {
        (prevClone as unknown[]).push(leaf.value);
      }
    }

    return { ok: true, value: rootClone, error: null };
  }

  getTailSignature(): { kind: 0 | 1 | 2; value: unknown } {
    return this.resolvePartialLeaf();
  }

  private buildClosers(): string {
    const stack = this.stack;
    if (stack.length === 0) return '';
    let closers = '';
    for (let k = stack.length - 1; k >= 0; k -= 1) {
      closers += stack[k]!.kind === 'object' ? '}' : ']';
    }
    return closers;
  }

  snapshot(): string | null {
    if (this.firstBrace === -1) return null;
    const base = this.outStr;
    if (this.stack.length === 0) {
      return base || null;
    }

    const top = this.stack[this.stack.length - 1]!;
    const closers = this.buildClosers();

    // 1. Truncated inside a string
    if (this.inString) {
      if (top.kind === 'object' && top.phase === 'in_key') {
        // Drop incomplete key (and any preceding comma)
        return `${base.slice(0, top.beforeEntryLen)}${closers}`;
      }
      // Complete open string value (stripping any dangling trailing `\` or incomplete `\uXXXX`)
      let cleanOut = base;
      const tailStart = Math.max(0, cleanOut.length - 5);
      const trailingUnicode = TRAILING_UNICODE_ESCAPE_RE.exec(cleanOut.slice(tailStart));
      if (trailingUnicode) {
        const matchIdx = tailStart + trailingUnicode.index;
        // Count preceding backslashes to make sure the `\u` isn't an escaped `\\u`
        let bs = 0;
        for (let idx = matchIdx - 1; idx >= 0 && cleanOut.charCodeAt(idx) === 0x5c; idx -= 1) {
          bs += 1;
        }
        if (bs % 2 === 0) {
          cleanOut = cleanOut.slice(0, matchIdx);
        }
      } else if (this.escaped) {
        cleanOut = cleanOut.slice(0, -1);
      }
      return `${cleanOut}"${closers}`;
    }

    // 2. Truncated inside a primitive token (`tru`, `fals`, `nul`, `12.`, `1e-`, `-`, `42`)
    if (this.primitiveStartOutLen !== -1) {
      const tok = this.lastClean.slice(this.primitiveStartSrcIdx, this.i);

      if ('true'.startsWith(tok)) {
        return `${base.slice(0, this.primitiveStartOutLen)}true${closers}`;
      }
      if ('false'.startsWith(tok)) {
        return `${base.slice(0, this.primitiveStartOutLen)}false${closers}`;
      }
      if ('null'.startsWith(tok)) {
        return `${base.slice(0, this.primitiveStartOutLen)}null${closers}`;
      }

      const numTok = tok.replace(/[eE][+-]?$/, '').replace(/\.$/, '');
      if (VALID_JSON_NUMBER_RE.test(numTok)) {
        return `${base.slice(0, this.primitiveStartOutLen)}${numTok}${closers}`;
      }

      // Incomplete `-` or invalid token -> roll back current entry
      return `${base.slice(0, top.beforeEntryLen)}${closers}`;
    }

    // 3. Truncated at structural dangling point (`expect_colon`, `expect_value` with no value, or `after_comma`)
    if (
      top.phase === 'in_key' ||
      top.phase === 'expect_colon' ||
      top.phase === 'expect_value' ||
      top.phase === 'after_comma'
    ) {
      return `${base.slice(0, top.beforeEntryLen)}${closers}`;
    }

    return `${base}${closers}`;
  }
}

function repairPreStrippedHi0UiJson(cleanInput: string): string | null {
  if (!cleanInput) return null;
  const scanner = new IncrementalHi0UiJsonScanner(false);
  scanner.advance(cleanInput);
  return scanner.snapshot();
}

/**
 * Single-pass O(N) stack-driven partial JSON auto-closer.
 * Handles mid-string values, mid-key truncations, trailing commas/colons, partial keywords
 * (`tru`, `fals`, `nul`), partial numbers (`12.`, `-`, `1e-`), and unclosed nested `[...]` / `{...}`.
 */
export function repairPartialHi0UiJson(rawInput: string): string | null {
  const input = stripFenceWrapper(rawInput);
  return repairPreStrippedHi0UiJson(input);
}

const STREAMING_COMPILE_CACHE_LIMIT = 24;
const streamingCompileCache = new Map<string, Hi0UiCompileResult>();

function cacheFinalizedCompileResult(
  key: string,
  result: Hi0UiCompileResult,
): Hi0UiCompileResult {
  if (streamingCompileCache.size >= STREAMING_COMPILE_CACHE_LIMIT) {
    const oldestKey = streamingCompileCache.keys().next().value;
    if (oldestKey !== undefined) {
      streamingCompileCache.delete(oldestKey);
    }
  }
  streamingCompileCache.set(key, result);
  return result;
}

const STREAMING_SCANNER_SESSION_LIMIT = 8;
const streamingScannerSessions: IncrementalHi0UiJsonScanner[] = [];

function promoteScannerSession(idx: number): IncrementalHi0UiJsonScanner {
  const session = streamingScannerSessions[idx]!;
  if (idx > 0) {
    streamingScannerSessions.splice(idx, 1);
    streamingScannerSessions.unshift(session);
  }
  return session;
}

function acquireScannerSessionForClean(clean: string): {
  scanner: IncrementalHi0UiJsonScanner;
  knownPrefixMatch: boolean;
} {
  let bestPrefixIdx = -1;
  let bestPrefixLen = 0;

  for (let idx = 0; idx < streamingScannerSessions.length; idx += 1) {
    const session = streamingScannerSessions[idx]!;
    const prevLen = session.lastClean.length;
    if (prevLen === 0 || clean.length < prevLen) continue;
    if (clean.length === prevLen) {
      if (clean === session.lastClean) {
        return { scanner: promoteScannerSession(idx), knownPrefixMatch: true };
      }
      continue;
    }
    if (
      prevLen > bestPrefixLen &&
      clean.charCodeAt(prevLen - 1) === session.lastClean.charCodeAt(prevLen - 1) &&
      clean.startsWith(session.lastClean)
    ) {
      bestPrefixLen = prevLen;
      bestPrefixIdx = idx;
    }
  }

  if (bestPrefixIdx !== -1) {
    return { scanner: promoteScannerSession(bestPrefixIdx), knownPrefixMatch: true };
  }

  if (streamingScannerSessions.length >= STREAMING_SCANNER_SESSION_LIMIT) {
    const recycled = streamingScannerSessions.pop()!;
    recycled.reset();
    streamingScannerSessions.unshift(recycled);
    return { scanner: recycled, knownPrefixMatch: true };
  }

  const created = new IncrementalHi0UiJsonScanner(true);
  streamingScannerSessions.unshift(created);
  return { scanner: created, knownPrefixMatch: true };
}

function compileClosedCleanHi0Ui(clean: string): Hi0UiCompileResult {
  const cached = streamingCompileCache.get(clean);
  if (cached !== undefined) {
    // Refresh LRU order for hot finalized payloads
    streamingCompileCache.delete(clean);
    streamingCompileCache.set(clean, cached);
    return cached;
  }

  // Fast path: complete valid JSON when fence is closed
  try {
    const parsed = JSON.parse(clean) as unknown;
    const doc = normalizeHi0UiDocument(parsed, {
      allowEmptyStreamingShell: false,
    });
    if (doc) {
      return cacheFinalizedCompileResult(clean, {
        ok: true,
        document: doc,
        streaming: false,
      });
    }
    return cacheFinalizedCompileResult(clean, {
      ok: false,
      document: null,
      streaming: false,
      error: 'Valid JSON did not match Hi0UiDocument schema',
    });
  } catch {
    // Fall through to pre-stripped auto-closing repair
  }

  const repaired = repairPreStrippedHi0UiJson(clean);
  if (!repaired) {
    return cacheFinalizedCompileResult(clean, {
      ok: false,
      document: null,
      streaming: false,
      error: 'Unable to locate JSON object start',
    });
  }

  try {
    const parsed = JSON.parse(repaired) as unknown;
    const doc = normalizeHi0UiDocument(parsed, {
      allowEmptyStreamingShell: false,
    });
    if (doc) {
      return cacheFinalizedCompileResult(clean, {
        ok: true,
        document: doc,
        streaming: true,
      });
    }
    return cacheFinalizedCompileResult(clean, {
      ok: false,
      document: null,
      streaming: false,
      error: 'Partial JSON shell awaiting initial UI fields',
    });
  } catch (err) {
    return cacheFinalizedCompileResult(clean, {
      ok: false,
      document: null,
      streaming: false,
      error: err instanceof Error ? err.message : 'Partial JSON repair failed',
    });
  }
}

function compileOpenCleanWithScanner(
  scanner: IncrementalHi0UiJsonScanner,
  clean: string,
  options: { fenceClosed?: boolean },
  knownPrefixMatch = false,
): Hi0UiCompileResult {
  const fenceTag: FenceCacheTag = options.fenceClosed === false ? '0' : 'u';

  if (
    scanner.lastClean === clean &&
    scanner.lastFenceTag === fenceTag &&
    scanner.lastResult !== null
  ) {
    return scanner.lastResult;
  }

  const prevAstRevision = scanner.lastAstRevision;
  const prevTailKind = scanner.lastTailKind;
  const prevTailValue = scanner.lastTailValue;
  const prevFenceTag = scanner.lastFenceTag;
  const prevResult = scanner.lastResult;

  scanner.advance(clean, knownPrefixMatch);

  // Fast path: root container is balanced with no trailing garbage, sanitization fixups, or parse errors
  if (
    scanner.rootClosed &&
    scanner.firstBrace === 0 &&
    scanner.i === clean.length &&
    !scanner.hadSanitization &&
    scanner.parseError === null &&
    scanner.rootValue !== null
  ) {
    const doc = normalizeHi0UiDocument(
      scanner.rootValue,
      { allowEmptyStreamingShell: options.fenceClosed === false },
      scanner.normCache,
    );
    const result: Hi0UiCompileResult = doc
      ? {
          ok: true,
          document: doc,
          streaming: options.fenceClosed === false,
        }
      : {
          ok: false,
          document: null,
          streaming: options.fenceClosed === false,
          error: 'Valid JSON did not match Hi0UiDocument schema',
        };
    scanner.lastFenceTag = fenceTag;
    scanner.lastAstRevision = scanner.astRevision;
    scanner.lastTailKind = 0;
    scanner.lastTailValue = undefined;
    scanner.lastResult = result;
    return result;
  }

  if (scanner.firstBrace === -1) {
    const result: Hi0UiCompileResult = {
      ok: false,
      document: null,
      streaming: true,
      error: 'Unable to locate JSON object start',
    };
    scanner.lastFenceTag = fenceTag;
    scanner.lastAstRevision = scanner.astRevision;
    scanner.lastTailKind = -1;
    scanner.lastTailValue = undefined;
    scanner.lastResult = result;
    return result;
  }

  const tail = scanner.getTailSignature();
  if (
    scanner.parseError === null &&
    scanner.astRevision === prevAstRevision &&
    tail.kind === prevTailKind &&
    Object.is(tail.value, prevTailValue) &&
    prevFenceTag === fenceTag &&
    prevResult !== null &&
    prevResult.streaming === true
  ) {
    scanner.lastFenceTag = fenceTag;
    return prevResult;
  }

  const snap = scanner.snapshotValue(tail);
  if (!snap.ok) {
    const result: Hi0UiCompileResult = {
      ok: false,
      document: null,
      streaming: true,
      error: snap.error ?? 'Partial JSON repair failed',
    };
    scanner.lastFenceTag = fenceTag;
    scanner.lastAstRevision = scanner.astRevision;
    scanner.lastTailKind = tail.kind;
    scanner.lastTailValue = tail.value;
    scanner.lastResult = result;
    return result;
  }

  const doc = normalizeHi0UiDocument(
    snap.value,
    { allowEmptyStreamingShell: true },
    scanner.normCache,
  );
  const result: Hi0UiCompileResult = doc
    ? {
        ok: true,
        document: doc,
        streaming: true,
      }
    : {
        ok: false,
        document: null,
        streaming: true,
        error: 'Partial JSON shell awaiting initial UI fields',
      };
  scanner.lastFenceTag = fenceTag;
  scanner.lastAstRevision = scanner.astRevision;
  scanner.lastTailKind = tail.kind;
  scanner.lastTailValue = tail.value;
  scanner.lastResult = result;
  return result;
}

export interface StreamingHi0UiCompiler {
  compile(rawPartialText: string, options?: { fenceClosed?: boolean }): Hi0UiCompileResult;
  reset(): void;
}

/**
 * Creates a dedicated stateful incremental compiler session for a single streaming `hi0-ui`
 * card so callers avoid global prefix-pool lookup overhead across chunks.
 */
export function createStreamingHi0UiCompiler(): StreamingHi0UiCompiler {
  const scanner = new IncrementalHi0UiJsonScanner(true);
  return {
    compile(
      rawPartialText: string,
      options: { fenceClosed?: boolean } = {},
    ): Hi0UiCompileResult {
      const clean = stripFenceWrapper(rawPartialText);
      if (!clean) {
        return {
          ok: false,
          document: null,
          streaming: options.fenceClosed !== true,
        };
      }
      if (options.fenceClosed === true) {
        if (scanner.canExtend(clean)) {
          scanner.advance(clean, true);
          if (
            scanner.rootClosed &&
            scanner.firstBrace === 0 &&
            scanner.i === clean.length &&
            !scanner.hadSanitization &&
            scanner.parseError === null &&
            scanner.rootValue !== null
          ) {
            const doc = normalizeHi0UiDocument(
              scanner.rootValue,
              { allowEmptyStreamingShell: false },
              scanner.normCache,
            );
            const result: Hi0UiCompileResult = doc
              ? {
                  ok: true,
                  document: doc,
                  streaming: false,
                }
              : {
                  ok: false,
                  document: null,
                  streaming: false,
                  error: 'Valid JSON did not match Hi0UiDocument schema',
                };
            scanner.lastFenceTag = '1';
            scanner.lastAstRevision = scanner.astRevision;
            scanner.lastTailKind = 0;
            scanner.lastTailValue = undefined;
            scanner.lastResult = result;
            return result;
          }
        }
        return compileClosedCleanHi0Ui(clean);
      }
      return compileOpenCleanWithScanner(scanner, clean, options);
    },
    reset(): void {
      scanner.reset();
    },
  };
}

/**
 * Compiles either a complete or mid-stream partial `hi0-ui` JSON block into a normalized
 * `Hi0UiDocument`. Sets `streaming: true` whenever the JSON had to be auto-closed or when
 * `options.fenceClosed === false`.
 */
export function compileStreamingHi0Ui(
  rawPartialText: string,
  options: { fenceClosed?: boolean } = {},
): Hi0UiCompileResult {
  const clean = stripFenceWrapper(rawPartialText);
  if (!clean) {
    return {
      ok: false,
      document: null,
      streaming: options.fenceClosed !== true,
    };
  }

  if (options.fenceClosed === true) {
    return compileClosedCleanHi0Ui(clean);
  }

  const { scanner, knownPrefixMatch } = acquireScannerSessionForClean(clean);
  return compileOpenCleanWithScanner(scanner, clean, options, knownPrefixMatch);
}
