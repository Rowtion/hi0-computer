import { performance } from 'node:perf_hooks';
import type { McpToolName } from '@hi0/protocol';
import { isExplicitPrivacyTakeoverActive, type ArbiterSnapshot } from '../arbiter.js';
import { classifyIrreversibleControlCommitment } from '../ui-commitment-guard.js';

const REFLEX_KEY_CANONICAL_MAP: Record<string, string> = {
  up: 'ArrowUp',
  arrowup: 'ArrowUp',
  down: 'ArrowDown',
  arrowdown: 'ArrowDown',
  left: 'ArrowLeft',
  arrowleft: 'ArrowLeft',
  right: 'ArrowRight',
  arrowright: 'ArrowRight',
  enter: 'Enter',
  return: 'Enter',
  esc: 'Escape',
  escape: 'Escape',
  space: 'Space',
  ' ': 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
};

export function canonicalizeReflexKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  return REFLEX_KEY_CANONICAL_MAP[trimmed.toLowerCase()] ?? trimmed;
}

const DIRECTION_ATOM_MAP: Record<string, string> = {
  上: 'ArrowUp',
  下: 'ArrowDown',
  左: 'ArrowLeft',
  右: 'ArrowRight',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
};

const DIRECTIONAL_NEGATION_RE =
  /(?:不要|别|不用|不能|没必要|\bdon'?t\b|\bdo\s+not\b|\bnever\b|\bnot\b|\bno\b|\bstop\b)/i;

const DIRECTIONAL_PROSE_GUARD_RE =
  /(?:[?？]|滚|scroll|看|边|面|角|侧|按钮|点|窗|页|格|行|列|块|字|图|标|头|尾|文|说|问|吗|呢|么|啥|什么|哪个|这个|那个|玩|tab|window|side|corner|button|click|page|screen|bar|menu|icon|card|panel|open|close|play|game|score|script|code|write)/i;

const DIRECTIONAL_SEPARATOR_RE = /^[\s,，、。.!！;；/\\|→>-]+/;
const DIRECTIONAL_LEADING_FILLER_RE =
  /^(?:(?:嗯|呃|额|好了?|好的|来|那)(?=[\s,，、。.!！;；按往向朝滑移上下左右])|(?:ok(?:ay)?|alright|now)(?=[\s,，、。.!！;；]+(?:(?:press|go|move|swipe|slide|arrow)\s+)?(?:up|down|left|right)(?![a-z])))/i;
const DIRECTIONAL_CONNECTOR_RE = /^(?:然后|接着|先|再|(?:and|then)(?![a-z]))/i;
const DIRECTIONAL_ZH_CMD_RE = /^(?:按|往|向|朝|滑|移)?([上下左右])(?:键|滑|移|走)?(?:吧|啊|呀)?/;
const DIRECTIONAL_EN_CMD_RE =
  /^(?:(?:press|go|move|swipe|slide|arrow)\s+)?(up|down|left|right)(?![a-z])/i;

function normalizeCjkSpaces(raw: string): string {
  return raw
    .replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Ultra-low-latency (`< 0.1ms`) strict total-consumption parser for rapid directional commands.
 */
export function parseInstantDirectionalKeys(rawTranscript: string): string[] | null {
  const clean = normalizeCjkSpaces(rawTranscript);
  if (!clean || clean.length > 96) return null;
  if (DIRECTIONAL_NEGATION_RE.test(clean) || DIRECTIONAL_PROSE_GUARD_RE.test(clean)) {
    return null;
  }

  const keys: string[] = [];
  let idx = 0;
  while (idx < clean.length) {
    const rest = clean.slice(idx);
    const sep = DIRECTIONAL_SEPARATOR_RE.exec(rest);
    if (sep) {
      idx += sep[0].length;
      continue;
    }
    if (keys.length === 0) {
      const filler = DIRECTIONAL_LEADING_FILLER_RE.exec(rest);
      if (filler) {
        idx += filler[0].length;
        continue;
      }
    }
    const conn = DIRECTIONAL_CONNECTOR_RE.exec(rest);
    if (conn) {
      idx += conn[0].length;
      continue;
    }
    const zh = DIRECTIONAL_ZH_CMD_RE.exec(rest);
    if (zh && zh[1]) {
      keys.push(DIRECTION_ATOM_MAP[zh[1]]!);
      idx += zh[0].length;
      if (keys.length > 16) return null;
      continue;
    }
    const en = DIRECTIONAL_EN_CMD_RE.exec(rest);
    if (en && en[1]) {
      keys.push(DIRECTION_ATOM_MAP[en[1].toLowerCase()]!);
      idx += en[0].length;
      if (keys.length > 16) return null;
      continue;
    }
    return null;
  }

  return keys.length > 0 ? keys : null;
}

export type InstantInteractiveControlMatch =
  | { kind: 'stop' }
  | { kind: 'speed'; mode: 'faster' | 'max' | 'slower' };

const SCRIPT_ESCALATION_GUARD_RE =
  /(?:脚本|代码|程序|算法|编程|写个|写一个|开个桌面|新桌面|任务桌面|刷爆|冲分|冲击最高分|最高分|script|code|solver|bot|algorithm|program|automation|automate|task\s+desktop|new\s+desktop|high\s*score|max\s*score|all[\s-]?out)/i;

const INTERACTIVE_CONTROL_NEGATION_RE =
  /(?:不要停|别停|不用停|继续|不要玩|别玩|不用你玩|\bdon'?t\s+stop\b|\bdo\s+not\s+stop\b|\bkeep\s+going\b|\bdon'?t\s+play\b|[?？])/i;

const INSTANT_STOP_ZH_RE =
  /^(?:好了?|请|先)?(?:停|停止|停下|停一下|停手|别动|别玩了|暂停)(?:吧|啊|呀|一下)?[。！!.,\s]*$/;
const INSTANT_STOP_EN_RE =
  /^(?:ok(?:ay)?[\s,]+)?(?:please\s+)?(?:stop|halt|pause|freeze|stop\s+playing|hold\s+on)[.!,\s]*$/i;

const INSTANT_SPEED_MAX_RE =
  /^(?:(?:快点|快一点|快些|加速|提速|faster|go\s+faster|speed\s+up)[\s,，、.!！]*)*(?:再快点|再快一点|更快|更快点|最快|全速|拉满|极限速度|极速|even\s+faster|much\s+faster|max\s+speed|full\s+speed|top\s+speed|as\s+fast\s+as\s+possible|way\s+faster)(?:吧|啊|呀)?[。！!.,\s]*$/i;
const INSTANT_SPEED_FASTER_RE =
  /^(?:(?:快点|快一点|快些|加速|提速|开快点|玩快点|faster|go\s+faster|speed\s+up|quicker|faster\s+please)[\s,，、.!！]*)+(?:吧|啊|呀)?[。！!.,\s]*$/i;
const INSTANT_SPEED_SLOWER_RE =
  /^(?:(?:慢点|慢一点|慢些|减速|放慢|慢下来|slower|go\s+slower|slow\s+down|slower\s+please)[\s,，、.!！]*)+(?:吧|啊|呀)?[。！!.,\s]*$/i;

const CAPABILITY_QUESTION_GUARD_RE =
  /(?:[?？]|能不能|可不可以|可以.{0,12}吗|能.{0,12}吗|会.{0,12}吗|是不是能|是否能|能否|\bcan\s+you\b|\bcould\s+you\b|\bare\s+you\s+able\b|\bdo\s+you\s+(?:know\s+how\s+to|play)\b|\bwould\s+you\s+be\s+able\b)/i;

const INSTANT_CASUAL_PLAY_ZH_RE =
  /^(?:好了?|那|请|帮我|替我)?(?:(?:你自己|自己|你来|你亲自|帮我|替我)(?:看着(?:屏幕|画面|棋盘)?|看(?:屏|着))?(?:自己)?(?:玩|操作)|你看着(?:屏幕|画面|棋盘)?(?:自己)?玩|你玩|你接手(?:玩)?|自动玩)(?:一下|一会|一会儿|几步|几不|幾步|幾不|几下|几轮|两步|几回合)?(?:吧|啊|呀)?[。！!.,，\s]*$/;
const INSTANT_CASUAL_PLAY_EN_RE =
  /^(?:ok(?:ay)?[\s,]+)?(?:please\s+)?(?:(?:watch\s+(?:the\s+)?screen\s+and\s+)?play(?:\s+(?:it|the\s+game|a\s+few\s+moves|a\s+couple\s+(?:of\s+)?moves|some\s+moves|a\s+bit))?\s+(?:yourself|on\s+your\s+own|for\s+me)|(?:watch\s+(?:the\s+)?screen\s+and\s+)?play\s+(?:a\s+few\s+moves|a\s+couple\s+(?:of\s+)?moves|some\s+moves)|you\s+play(?:\s+(?:it|the\s+game|a\s+few\s+moves|a\s+bit))?|take\s+over(?:\s+and\s+play)?|auto[\s-]?play)[.!,\s]*$/i;
const CASUAL_PLAY_FEW_MOVES_RE =
  /(?:几步|几不|幾步|幾不|两步|几下|几回合|a\s+few\s+moves|a\s+couple\s+(?:of\s+)?moves|some\s+moves|a\s+bit)/i;

type InstantCasualPlayMode = 'few_moves' | 'continuous';

export function classifyInstantCasualPlayReflex(
  rawTranscript: string,
): InstantCasualPlayMode | null {
  const clean = normalizeCjkSpaces(rawTranscript);
  if (!clean || clean.length > 72) return null;
  if (
    CAPABILITY_QUESTION_GUARD_RE.test(clean) ||
    INTERACTIVE_CONTROL_NEGATION_RE.test(clean) ||
    SCRIPT_ESCALATION_GUARD_RE.test(clean)
  ) {
    return null;
  }
  const compactZh = clean.replace(/\s+/g, '');
  if (!INSTANT_CASUAL_PLAY_ZH_RE.test(compactZh) && !INSTANT_CASUAL_PLAY_EN_RE.test(clean)) {
    return null;
  }
  return CASUAL_PLAY_FEW_MOVES_RE.test(compactZh) || CASUAL_PLAY_FEW_MOVES_RE.test(clean)
    ? 'few_moves'
    : 'continuous';
}

export function matchInstantCasualPlayReflex(rawTranscript: string): boolean {
  return classifyInstantCasualPlayReflex(rawTranscript) !== null;
}

export function matchInstantInteractiveControlReflex(
  rawTranscript: string,
  options: { final: boolean; burstActive: boolean; recentCasualPlay?: boolean },
): InstantInteractiveControlMatch | null {
  if (!options.burstActive && !options.recentCasualPlay) return null;
  const clean = rawTranscript.replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 64) return null;
  if (INTERACTIVE_CONTROL_NEGATION_RE.test(clean) || SCRIPT_ESCALATION_GUARD_RE.test(clean)) {
    return null;
  }
  const compactZh = clean.replace(/\s+/g, '');
  if (options.burstActive && (INSTANT_STOP_ZH_RE.test(compactZh) || INSTANT_STOP_EN_RE.test(clean))) {
    return { kind: 'stop' };
  }
  if (INSTANT_SPEED_MAX_RE.test(compactZh) || INSTANT_SPEED_MAX_RE.test(clean)) {
    return { kind: 'speed', mode: 'max' };
  }
  if (INSTANT_SPEED_FASTER_RE.test(compactZh) || INSTANT_SPEED_FASTER_RE.test(clean)) {
    return { kind: 'speed', mode: 'faster' };
  }
  if (
    options.burstActive &&
    (INSTANT_SPEED_SLOWER_RE.test(compactZh) || INSTANT_SPEED_SLOWER_RE.test(clean))
  ) {
    return { kind: 'speed', mode: 'slower' };
  }
  return null;
}

export function isExplicitWindowCloseIntent(rawTranscript: string): boolean {
  const clean = normalizeCjkSpaces(rawTranscript);
  if (!clean || clean.length > 96) return false;
  if (
    /(?:[?？]|怎么|如何|\bhow\s+to\b|\bdon'?t\b|\bdo\s+not\b|\bnever\b|不要|别关|不用关|先别)/i.test(
      clean,
    )
  ) {
    return false;
  }
  return (
    /\b(?:close|shut)\s+(?:the|this|that|my|active)?\s*(?:browser\s+)?(?:window|tab|browser)\b/i.test(
      clean,
    ) ||
    /(?:把|将)?(?:这个|当前|那个)?(?:浏览器)?(?:窗口|页面|标签页|浏览器)(?:给)?关(?:掉|了|闭)?|(?:关闭|关掉|关了|关)(?:这个|当前|那个)?(?:浏览器)?(?:窗口|页面|标签页|浏览器)/.test(
      clean,
    )
  );
}

const WORKER_STOP_NEGATION_RE =
  /(?:不要停|别停|不用停|别取消|不要取消|\bdon'?t\s+(?:stop|cancel|abort)\b|\bdo\s+not\s+(?:stop|cancel|abort)\b|\bkeep\s+going\b|[?？])/i;

const EXPLICIT_WORKER_STOP_RE =
  /(?:停止|停下来|停一下|停掉|别跑了|别做了|不用做了|别刷了|取消|中止|终止|中断|算了|停手|\bstop\b|\bcancel\b|\babort\b|\bhalt\b|\bterminate\b|\bkill\b|^(?:好了?|请|先)?(?:停|别动|别玩了)(?:吧|啊|呀)?[。！!.,\s]*$)/i;

export function isExplicitWorkerStopIntent(rawTranscript: string): boolean {
  const clean = normalizeCjkSpaces(rawTranscript);
  if (!clean || clean.length > 120) return false;
  if (WORKER_STOP_NEGATION_RE.test(clean)) return false;
  return EXPLICIT_WORKER_STOP_RE.test(clean);
}

type LiveArbitratedToolName =
  | 'ui_observe'
  | 'ui_act'
  | 'ui_pointer'
  | 'open_url_or_app'
  | 'browser_action'
  | 'desktop_input'
  | 'configure_system'
  | 'close_window'
  | 'dispatch_or_steer_worker';

type LiveActionOrigin = 'voice_tool' | 'tier0_local_fast_path' | 'helium_sidecar';

export interface LiveArbitratedActionCall {
  tool: LiveArbitratedToolName;
  args: Record<string, unknown>;
  origin?: LiveActionOrigin;
  /** Optional explicit idempotency key; computed deterministically when omitted. */
  dedupeKey?: string;
  /** Optional custom dedupe window (ms); defaults to `idempotencyWindowMs` (0 disables dedupe). */
  dedupeWindowMs?: number;
  /** Skip privacy takeover fence only for non-desktop OS controls (e.g. voice/theme/subtitles). */
  allowDuringPrivacyTakeover?: boolean;
  /** Human-readable label for irreversible commitment checks (e.g. button text or typed text). */
  commitmentTargetText?: string;
  /** Explicit user confirmation flag for irreversible actions. */
  confirmed?: boolean;
  /** Whether this action mutates visible stage/browser state and needs objective evidence + frame flush. */
  visualMutating?: boolean;
}

export interface LiveActionArbiterOptions {
  arbiter?: {
    getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
    guardMcpTool?: (tool: McpToolName) => unknown;
  };
  /** Short-window idempotent dedupe duration (ms, default 1_200). */
  idempotencyWindowMs?: number;
  /** Optional clean-frame digest reader (cursor/annotation-free frame) for objective visual verification. */
  getCleanFrameDigest?: () => Promise<string | null> | string | null;
  /** Invoked immediately after any verified visual-mutating action to push a fresh ground-truth frame to Live voice. */
  onAfterVisualMutation?: () => void | Promise<void>;
  /** Invoked after Tier-0 local fast-path actions so `gemini-live-1` receives the exact receipt (zero racing behind the mouth). */
  onLocalActionReceipt?: (receipt: string, call: LiveArbitratedActionCall) => void;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

export interface LiveArbitratedActionResult extends Record<string, unknown> {
  actionId: string;
  ok: boolean;
  status: 'verified' | 'unverified' | 'blocked' | 'deduped' | 'failed';
  elapsedMs: number;
  origin: LiveActionOrigin;
}

const DEFAULT_IDEMPOTENCY_WINDOW_MS = 1_200;
const STRIPPED_DEDUPE_FIELDS = new Set(['sessionId', 'confirm']);

function canonicalizeForDedupe(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return (value as { toJSON: () => unknown }).toJSON();
  }
  if (seen.has(value)) {
    throw new TypeError('Circular structure in dedupe args');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeForDedupe(item, seen));
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) continue;
      sorted[key] = canonicalizeForDedupe(entry, seen);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

function normalizeArgsForDedupe(
  tool: LiveArbitratedToolName,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (STRIPPED_DEDUPE_FIELDS.has(key) || value === undefined) continue;
    normalized[key] = value;
  }
  if (
    tool === 'ui_act' &&
    typeof normalized.action === 'string' &&
    normalized.action.trim().toLowerCase() === 'scroll'
  ) {
    normalized.action = 'scroll';
    if (typeof normalized.deltaY !== 'number' || !Number.isFinite(normalized.deltaY)) {
      const direction = normalized.direction === 'up' ? 'up' : 'down';
      const amount =
        typeof normalized.amount === 'number' && Number.isFinite(normalized.amount)
          ? normalized.amount
          : 520;
      normalized.deltaY = (direction === 'up' ? -1 : 1) * Math.max(120, Math.round(amount));
    }
    delete normalized.direction;
    delete normalized.amount;
  }
  return normalized;
}

function computeDefaultDedupeKey(tool: LiveArbitratedToolName, args: Record<string, unknown>): string {
  try {
    const normalized = normalizeArgsForDedupe(tool, args);
    return `${tool}:${JSON.stringify(canonicalizeForDedupe(normalized))}`;
  } catch {
    return `${tool}:unserializable`;
  }
}

function isVisualVerificationAction(call: LiveArbitratedActionCall): boolean {
  if (call.visualMutating === false) return false;
  if (call.tool === 'ui_act') {
    const act = typeof call.args.action === 'string' ? call.args.action : '';
    return act === 'click' || act === 'dblclick' || act === 'fill' || act === 'type' || act === 'scroll';
  }
  if (call.tool === 'ui_pointer') {
    const act = typeof call.args.action === 'string' ? call.args.action : '';
    return act === 'click' || act === 'dblclick' || act === 'right_click' || act === 'drag' || act === 'wheel';
  }
  if (call.tool === 'browser_action') {
    const act = typeof call.args.action === 'string' ? call.args.action : '';
    return act === 'click_text' || act === 'scroll' || act === 'back' || act === 'forward' || act === 'reload';
  }
  if (call.tool === 'desktop_input') {
    const act = typeof call.args.action === 'string' ? call.args.action : '';
    return act === 'click' || act === 'type';
  }
  return false;
}

function shouldPushFreshFrameAfterAction(call: LiveArbitratedActionCall): boolean {
  if (call.visualMutating === false) return false;
  return (
    call.tool === 'ui_act' ||
    call.tool === 'ui_pointer' ||
    call.tool === 'open_url_or_app' ||
    call.tool === 'browser_action' ||
    call.tool === 'desktop_input' ||
    call.tool === 'close_window'
  );
}

/**
 * Single-Authority Action Arbiter for Hi0 Live Voice (replaces the 4-brain racing Tool Grounder):
 * 1. Issues monotonic `actionId`s and short-window idempotent deduplication.
 * 2. Enforces the physical Privacy Takeover Fence & irreversible commitment hard-block.
 * 3. Runs post-action **Objective Evidence Verification** (DOM `uiChanged`/`stateSig` or clean-frame digest);
 *    if an action produced no observable change, returns `status: 'unverified'` + `activeDialog`/`visibleButtons`
 *    so the voice model reports honestly instead of claiming false completion.
 * 4. Routes Tier-0 `<50ms` deterministic local fast paths through the exact same arbiter and feeds
 *    the receipt straight into `gemini-live-1` (`mode: 'queue'`), eliminating brain-mouth split.
 */
export class LiveActionArbiter {
  private readonly options: LiveActionArbiterOptions;
  private readonly now: () => number;
  private readonly recentExecutions = new Map<
    string,
    { at: number; actionId: string; result: LiveArbitratedActionResult }
  >();
  private readonly inFlightExecutions = new Map<
    string,
    { actionId: string; promise: Promise<LiveArbitratedActionResult> }
  >();
  private nextActionSeq = 0;

  constructor(options: LiveActionArbiterOptions = {}) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneRecent(nowMs: number): void {
    const maxWindow = Math.max(5_000, this.options.idempotencyWindowMs ?? DEFAULT_IDEMPOTENCY_WINDOW_MS);
    for (const [k, v] of this.recentExecutions) {
      if (nowMs - v.at > maxWindow) {
        this.recentExecutions.delete(k);
      }
    }
  }

  async execute(
    call: LiveArbitratedActionCall,
    executor: () => Promise<Record<string, unknown>>,
  ): Promise<LiveArbitratedActionResult> {
    const startedPerf = performance.now();
    const origin: LiveActionOrigin = call.origin ?? 'voice_tool';
    const actionId = `act_${++this.nextActionSeq}`;
    const createPrivacyBlockedResult = (): LiveArbitratedActionResult => ({
      actionId,
      ok: false,
      blocked: true,
      code: 'HUMAN_IN_CONTROL',
      status: 'blocked',
      error: 'human_in_control',
      elapsedMs: Math.round(performance.now() - startedPerf),
      origin,
    });

    // 1. Privacy Takeover Fence (desktop/browser mutations blocked when human locked takeover)
    if (!call.allowDuringPrivacyTakeover && isExplicitPrivacyTakeoverActive(this.options.arbiter)) {
      return createPrivacyBlockedResult();
    }

    // 2. Irreversible commitment code-level hard gate (payment/delete/send without explicit confirm)
    if (!call.confirmed && call.commitmentTargetText) {
      const commitment = classifyIrreversibleControlCommitment(call.commitmentTargetText);
      if (commitment) {
        return {
          actionId,
          ok: false,
          blocked: true,
          requiresConfirmation: true,
          commitmentCategory: commitment.kind,
          status: 'blocked',
          error: `irreversible_${commitment.kind}_requires_confirmation`,
          elapsedMs: Math.round(performance.now() - startedPerf),
          origin,
        };
      }
    }

    // 3. Short-window idempotent deduplication (completed + active in-flight)
    const dedupeWindow =
      call.dedupeWindowMs !== undefined
        ? call.dedupeWindowMs
        : (this.options.idempotencyWindowMs ?? DEFAULT_IDEMPOTENCY_WINDOW_MS);
    const dedupeKey = call.dedupeKey ?? computeDefaultDedupeKey(call.tool, call.args);
    if (dedupeWindow > 0 && dedupeKey) {
      while (true) {
        const nowMs = this.now();
        this.pruneRecent(nowMs);
        const prev = this.recentExecutions.get(dedupeKey);
        if (prev && nowMs - prev.at <= dedupeWindow) {
          return {
            ...prev.result,
            actionId,
            dedupedOfActionId: prev.actionId,
            alreadyAppliedImmediately: true,
            status: 'deduped',
            elapsedMs: Math.round(performance.now() - startedPerf),
            origin,
          };
        }
        const inFlight = this.inFlightExecutions.get(dedupeKey);
        if (!inFlight) {
          break;
        }
        const prevResult = await inFlight.promise;
        if (prevResult.ok) {
          return {
            ...prevResult,
            actionId,
            dedupedOfActionId: inFlight.actionId,
            alreadyAppliedImmediately: true,
            status: 'deduped',
            elapsedMs: Math.round(performance.now() - startedPerf),
            origin,
          };
        }
        if (!call.allowDuringPrivacyTakeover && isExplicitPrivacyTakeoverActive(this.options.arbiter)) {
          return createPrivacyBlockedResult();
        }
      }
    }

    let inFlightEntry: {
      actionId: string;
      promise: Promise<LiveArbitratedActionResult>;
      resolve: (result: LiveArbitratedActionResult) => void;
    } | null = null;
    if (dedupeWindow > 0 && dedupeKey) {
      let resolveFn!: (result: LiveArbitratedActionResult) => void;
      const promise = new Promise<LiveArbitratedActionResult>((resolve) => {
        resolveFn = resolve;
      });
      inFlightEntry = { actionId, promise, resolve: resolveFn };
      this.inFlightExecutions.set(dedupeKey, inFlightEntry);
    }

    let resolvedResult: LiveArbitratedActionResult | null = null;
    try {
      // Capture pre-action clean-frame digest when objective visual verification is enabled
      const needsVisualVerify = isVisualVerificationAction(call);
      const beforeDigest =
        needsVisualVerify && this.options.getCleanFrameDigest
          ? await Promise.resolve(this.options.getCleanFrameDigest()).catch(() => null)
          : null;

      let rawResult: Record<string, unknown>;
      try {
        rawResult = await executor();
      } catch (err) {
        resolvedResult = {
          actionId,
          ok: false,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
          elapsedMs: Math.round(performance.now() - startedPerf),
          origin,
        };
        return resolvedResult;
      }

      let status: LiveArbitratedActionResult['status'] =
        rawResult.ok === false
          ? rawResult.blocked === true
            ? 'blocked'
            : 'failed'
          : 'verified';

      // 4. Objective Evidence Gate: never allow silent "done" when DOM/AX/frame shows zero change!
      if (status === 'verified' && needsVisualVerify && rawResult.alreadyAppliedImmediately !== true) {
        let uiChanged: boolean | undefined =
          typeof rawResult.uiChanged === 'boolean' ? rawResult.uiChanged : undefined;
        if (uiChanged === undefined && beforeDigest && this.options.getCleanFrameDigest) {
          const afterDigest = await Promise.resolve(this.options.getCleanFrameDigest()).catch(() => null);
          if (afterDigest) {
            uiChanged = afterDigest !== beforeDigest;
          }
        }
        if (uiChanged === false) {
          status = 'unverified';
        }
      }

      const finalResult: LiveArbitratedActionResult = {
        ...rawResult,
        actionId,
        ok: rawResult.ok !== false,
        status,
        ...(status === 'unverified'
          ? {
              unverifiedHint:
                'Action executed but no DOM or visual state change was observed. Report honestly to the user and check activeDialog or visibleButtons before claiming completion.',
            }
          : {}),
        elapsedMs: Math.round(performance.now() - startedPerf),
        origin,
      };

      if (dedupeWindow > 0 && dedupeKey && finalResult.ok) {
        this.recentExecutions.set(dedupeKey, {
          at: this.now(),
          actionId,
          result: finalResult,
        });
      }

      // 5. Post-action immediate fresh frame push so the voice model sees ground-truth post-action state
      if (finalResult.ok && shouldPushFreshFrameAfterAction(call) && this.options.onAfterVisualMutation) {
        await Promise.resolve(this.options.onAfterVisualMutation()).catch(() => undefined);
      }

      // 6. Passively sync local/sidecar action receipts into Live voice context without triggering unsolicited turns
      if (
        (origin === 'tier0_local_fast_path' || origin === 'helium_sidecar') &&
        finalResult.ok &&
        this.options.onLocalActionReceipt
      ) {
        const summary = formatLocalReceipt(call, finalResult);
        if (summary) {
          this.options.onLocalActionReceipt(summary, call);
        }
      }

      resolvedResult = finalResult;
      return finalResult;
    } finally {
      if (inFlightEntry) {
        if (this.inFlightExecutions.get(dedupeKey) === inFlightEntry) {
          this.inFlightExecutions.delete(dedupeKey);
        }
        inFlightEntry.resolve(
          resolvedResult ?? {
            actionId,
            ok: false,
            status: 'failed',
            error: 'execution_aborted',
            elapsedMs: Math.round(performance.now() - startedPerf),
            origin,
          },
        );
      }
    }
  }

  reset(): void {
    this.recentExecutions.clear();
    this.inFlightExecutions.clear();
  }
}

export interface ArbiterEpochSignalLike {
  getEpochSignal?: () => AbortSignal;
}

/**
 * Arms a one-shot AbortSignal listener on the active `InputArbiter` epoch so any
 * human takeover (including unlocked casual clicks) immediately cancels local burst
 * timers, sidecar calls, and pending directional queues without waiting for polling.
 */
export function createArbiterEpochAbortGuard(
  arbiter: ArbiterEpochSignalLike | null | undefined,
  onEpochAborted: () => void,
): { arm: () => void; dispose: () => void } {
  let boundSignal: AbortSignal | null = null;
  const listener = () => {
    boundSignal = null;
    onEpochAborted();
  };
  const dispose = (): void => {
    if (boundSignal) {
      boundSignal.removeEventListener('abort', listener);
      boundSignal = null;
    }
  };
  const arm = (): void => {
    const nextSignal = arbiter?.getEpochSignal?.();
    if (!nextSignal || nextSignal === boundSignal) return;
    dispose();
    if (nextSignal.aborted) {
      onEpochAborted();
      return;
    }
    boundSignal = nextSignal;
    nextSignal.addEventListener('abort', listener, { once: true });
  };
  return { arm, dispose };
}

function formatLocalReceipt(
  call: LiveArbitratedActionCall,
  result: LiveArbitratedActionResult,
): string | null {
  const tag = call.origin === 'helium_sidecar' ? 'Sidecar action' : 'Local fast action';
  if (call.tool === 'close_window') {
    return `[${tag} ${result.actionId}] Closed the active browser tab/window.`;
  }
  if (call.tool === 'open_url_or_app') {
    const target =
      typeof call.args.url === 'string'
        ? call.args.url
        : typeof call.args.app === 'string'
          ? call.args.app
          : typeof call.args.query === 'string'
            ? call.args.query
            : 'target';
    return `[${tag} ${result.actionId}] Opened ${target}.`;
  }
  if (call.tool === 'ui_act') {
    const act = typeof call.args.action === 'string' ? call.args.action : 'action';
    const ref = typeof call.args.ref === 'string' ? ` ${call.args.ref}` : '';
    const q = typeof call.args.query === 'string' ? ` "${call.args.query}"` : '';
    const coords =
      typeof call.args.x === 'number' && typeof call.args.y === 'number'
        ? ` (${Math.round(call.args.x)},${Math.round(call.args.y)})`
        : '';
    return `[${tag} ${result.actionId}] Executed ui_act ${act}${ref}${q}${coords}.`;
  }
  if (call.tool === 'ui_pointer') {
    const act = typeof call.args.action === 'string' ? call.args.action : 'click';
    const coords =
      typeof call.args.x === 'number' && typeof call.args.y === 'number'
        ? ` (${Math.round(call.args.x)},${Math.round(call.args.y)})`
        : '';
    return `[${tag} ${result.actionId}] Executed ui_pointer ${act}${coords}.`;
  }
  if (call.tool === 'browser_action') {
    const act = typeof call.args.action === 'string' ? call.args.action : 'action';
    const label = typeof call.args.text === 'string' ? ` "${call.args.text}"` : '';
    return `[${tag} ${result.actionId}] Executed browser ${act}${label}.`;
  }
  if (call.tool === 'configure_system') {
    const keys = Object.keys(call.args).filter((k) => k !== 'inspect');
    if (keys.length === 0) return null;
    return `[${tag} ${result.actionId}] Applied system preferences (${keys.join(', ')}).`;
  }
  if (call.tool === 'desktop_input' && call.args.action === 'stop') {
    return `[${tag} ${result.actionId}] Stopped active key burst.`;
  }
  return null;
}
