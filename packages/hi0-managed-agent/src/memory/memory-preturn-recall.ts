/**
 * 0-LLM Deterministic Pre-Turn Recall (<5ms) for Hi0 personal memory.
 *
 * Implements:
 * - Entity, email/handle, exact ID/order number, currency-tagged money (`usd:500`, `eur:500`, `cny_jpy:500`),
 *   date, and CJK 2-gram feature extraction.
 * - Long-input (>200 chars) final sentence / trailing question 2.0x weighting.
 * - Dual-source RRF (k=60) across `hi0_memories_fts` and optional cross-session history FTS.
 * - 50% `updateCheck` correction slots for entries created/updated within 14 days.
 * - Dynamic quota expansion (12+20 normal -> 80+80 aggregation/summary/comparison intent).
 * - `<hi0_precheck_hints>` generation and `<hi0_turn_context>` overlay formatting.
 */

import { buildCjkFtsQueryTerms, type ManagedHistoryRecallItem } from '../user-memory.js';
import { stripHiddenUnicode } from './memory-provenance-gate.js';
import type { Hi0MemoryStore } from './memory-store.js';
import {
  DEFAULT_UPDATE_CHECK_WINDOW_DAYS,
  extractCurrencyTokens,
  type CurrencyToken,
  type Hi0MemoryEntry,
} from './memory-types.js';

export const RRF_K = 60;
export const LONG_INPUT_TAIL_THRESHOLD_CHARS = 200;
export const LONG_INPUT_TAIL_WEIGHT = 2.0;

export const NORMAL_MEMORY_QUOTA = 12;
export const NORMAL_HISTORY_QUOTA = 20;
export const AGGREGATION_MEMORY_QUOTA = 80;
export const AGGREGATION_HISTORY_QUOTA = 80;

export interface PreTurnQueryFeatures {
  cleanedInput: string;
  entities: string[];
  emailsAndHandles: string[];
  exactIds: string[];
  currencies: CurrencyToken[];
  dates: string[];
  terms: string[];
  tailSegment: string | null;
  tailTerms: string[];
  tailCurrencies: CurrencyToken[];
  tailWeight: number;
  isAggregationIntent: boolean;
  hasExternalWriteIntent: boolean;
}

export interface RecalledMemoryItem {
  entry: Hi0MemoryEntry;
  score: number;
  isUpdateCheck: boolean;
  tag: string | null;
}

export interface RecalledHistoryItem {
  item: ManagedHistoryRecallItem;
  score: number;
}

export interface PreTurnRecallResult {
  features: PreTurnQueryFeatures;
  memories: RecalledMemoryItem[];
  history: RecalledHistoryItem[];
  precheckHints: string[];
  memoryQuota: number;
  historyQuota: number;
  updateCheckSlotLimit: number;
  elapsedMs: number;
}

export type HistoryFtsLookupFn = (
  query: string,
  limit: number,
) => readonly ManagedHistoryRecallItem[];

export interface PreTurnRecallOptions {
  historyLookup?: HistoryFtsLookupFn;
  nowMs?: number;
  updateCheckWindowDays?: number;
  recordAccess?: boolean;
}

const EMAIL_RE = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g;
const HANDLE_RE = /(?:^|[\s(（])(@[a-zA-Z0-9_.-]{2,32})\b/g;
const EXACT_ID_RE =
  /\b(?:(?:ORD|INV|RES|CONF|PNR|TKT|CASE|REF|PO|SO|TRACK|AWB)[-_#]?[A-Z0-9-]{3,20}|[A-Z]{2,3}\d{3,5}\b|#\d{4,14}\b|\d{7,18}\b)/gi;
const DATE_RE =
  /\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b|\d{4}年\d{1,2}月(?:\d{1,2}[日号])?|\d{1,2}月\d{1,2}[日号]|(?:今天|明天|后天|昨天|本周|下周|下个月|今年|明年)/gi;
const CAPITALIZED_ENTITY_RE = /\b[A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){0,2}\b/g;
const CJK_PERSON_CUE_RE =
  /(?:发给|发邮件给|回复|联系|约|找|抄送|通知)([\u4e00-\u9fff]{2,4})/g;

const ENTITY_STOPWORDS = new Set([
  'The', 'This', 'That', 'Please', 'Can', 'Could', 'Would', 'Should', 'Will',
  'What', 'Where', 'When', 'Why', 'How', 'Who', 'Which', 'Also', 'Next', 'Last',
  'Help', 'Check', 'Send', 'Make', 'Find', 'Show', 'List', 'Compare', 'Summarize',
  'Total', 'Today', 'Tomorrow', 'Monday', 'Tuesday', 'Wednesday', 'Thursday',
  'Friday', 'Saturday', 'Sunday', 'January', 'February', 'March', 'April', 'May',
  'June', 'July', 'August', 'September', 'October', 'November', 'December',
]);

const AGGREGATION_INTENT_RE =
  /\b(?:total|sum|summarize|summary|compare|comparison|breakdown|aggregate|annual|all\s+(?:my|the)\s+(?:expenses?|bills?|orders?|flights?|subscriptions?|trips?)|list\s+all|how\s+much\s+(?:did|have)\s+i)\b|统计|汇总|对比|比较|总计|合计|盘点|今年所有|全年|列出全部|所有.*(?:开销|账单|订单|订阅|差旅)/i;

const EXTERNAL_WRITE_INTENT_RE =
  /\b(?:send|email|reply|forward|cancel|unsubscribe|book|reserve|purchase|buy|order|pay|submit|schedule|invite|reschedule|delete|archive|post)\b|发邮件|发送|回复|转发|退订|取消|预订|下单|购买|付款|提交|预约|改期|邀请|删除/i;

function uniquePush(target: string[], seen: Set<string>, value: string): void {
  const clean = value.trim();
  if (!clean) return;
  const key = clean.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  target.push(clean);
}

function extractTailSegment(cleaned: string): string | null {
  if (cleaned.length <= LONG_INPUT_TAIL_THRESHOLD_CHARS) return null;

  // Prefer the final question if the input ends with or contains a trailing question
  const parts = cleaned
    .split(/(?<=[.!?。！？])\s+|\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 4);

  if (parts.length <= 1) {
    return cleaned.slice(-Math.min(180, Math.ceil(cleaned.length * 0.35))).trim() || null;
  }

  for (let i = parts.length - 1; i >= Math.max(0, parts.length - 2); i -= 1) {
    if (/[?？]$/.test(parts[i]!)) {
      return parts[i]!;
    }
  }
  return parts[parts.length - 1] ?? null;
}

/**
 * Extracts deterministic lexical, entity, ID, currency, date, and trailing-question
 * signals from owner input without any LLM call.
 */
export function extractPreTurnQueryFeatures(rawInput: string): PreTurnQueryFeatures {
  const cleanedInput = stripHiddenUnicode(rawInput).cleaned.replace(/\s+/g, ' ').trim();
  const entities: string[] = [];
  const entitySeen = new Set<string>();
  const emailsAndHandles: string[] = [];
  const contactSeen = new Set<string>();
  const exactIds: string[] = [];
  const idSeen = new Set<string>();
  const dates: string[] = [];
  const dateSeen = new Set<string>();

  for (const m of cleanedInput.matchAll(EMAIL_RE)) {
    uniquePush(emailsAndHandles, contactSeen, m[0]);
  }
  for (const m of cleanedInput.matchAll(HANDLE_RE)) {
    if (m[1]) uniquePush(emailsAndHandles, contactSeen, m[1]);
  }
  for (const m of cleanedInput.matchAll(EXACT_ID_RE)) {
    const candidate = m[0].trim();
    if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(candidate)) continue;
    uniquePush(exactIds, idSeen, candidate);
  }
  for (const m of cleanedInput.matchAll(DATE_RE)) {
    uniquePush(dates, dateSeen, m[0]);
  }
  for (const m of cleanedInput.matchAll(CAPITALIZED_ENTITY_RE)) {
    const phrase = m[0].trim();
    if (!ENTITY_STOPWORDS.has(phrase)) {
      uniquePush(entities, entitySeen, phrase);
    }
  }
  for (const m of cleanedInput.matchAll(CJK_PERSON_CUE_RE)) {
    if (m[1]) uniquePush(entities, entitySeen, m[1]);
  }

  const currencies = extractCurrencyTokens(cleanedInput);
  const terms = buildCjkFtsQueryTerms(cleanedInput, 48);

  const tailSegment = extractTailSegment(cleanedInput);
  const tailTerms = tailSegment ? buildCjkFtsQueryTerms(tailSegment, 24) : [];
  const tailCurrencies = tailSegment ? extractCurrencyTokens(tailSegment) : [];
  const tailWeight = tailSegment ? LONG_INPUT_TAIL_WEIGHT : 1.0;

  return {
    cleanedInput,
    entities,
    emailsAndHandles,
    exactIds,
    currencies,
    dates,
    terms,
    tailSegment,
    tailTerms,
    tailCurrencies,
    tailWeight,
    isAggregationIntent: AGGREGATION_INTENT_RE.test(cleanedInput),
    hasExternalWriteIntent: EXTERNAL_WRITE_INTENT_RE.test(cleanedInput),
  };
}

function buildFtsOrQuery(terms: readonly string[], currencies: readonly CurrencyToken[], extraIds: readonly string[]): string {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (tok: string) => {
    const safe = tok.replace(/"/g, '').trim();
    if (!safe || seen.has(safe)) return;
    seen.add(safe);
    tokens.push(`"${safe}"`);
  };

  for (const c of currencies) add(c.ftsToken);
  for (const id of extraIds) {
    for (const t of buildCjkFtsQueryTerms(id, 6)) add(t);
  }
  for (const t of terms) add(t);

  return tokens.slice(0, 48).join(' OR ');
}

function computeCurrencyPrecisionAdjustment(
  candidateText: string,
  queryCurrencies: readonly CurrencyToken[],
): number {
  if (queryCurrencies.length === 0) return 0;
  const candidateCurrencies = extractCurrencyTokens(candidateText);
  if (candidateCurrencies.length === 0) return 0;

  let adjustment = 0;
  const candTokens = new Set(candidateCurrencies.map((c) => c.token));
  for (const qc of queryCurrencies) {
    if (candTokens.has(qc.token)) {
      // Exact currency + amount match (e.g. usd:500 === usd:500)
      adjustment += 0.08;
    } else if (candidateCurrencies.some((cc) => cc.amount === qc.amount && cc.currency !== qc.currency)) {
      // Same numeric amount in a DIFFERENT currency (e.g. eur:500 vs usd:500) -> demote strongly
      adjustment -= 0.06;
    }
  }
  return adjustment;
}

function computeTermOverlapCount(
  entry: Hi0MemoryEntry,
  queryTermSet: ReadonlySet<string>,
  queryCurrencies: readonly CurrencyToken[],
): number {
  const entryTerms = buildCjkFtsQueryTerms(`${entry.slug} ${entry.body}`, 64);
  let overlap = 0;
  for (const t of entryTerms) {
    if (queryTermSet.has(t)) overlap += 1;
  }
  if (queryCurrencies.length > 0) {
    const entryCurrencies = new Set(extractCurrencyTokens(entry.body).map((c) => c.token));
    for (const c of queryCurrencies) {
      if (entryCurrencies.has(c.token)) overlap += 2;
    }
  }
  return overlap;
}

function buildPrecheckHints(features: PreTurnQueryFeatures): string[] {
  const hints: string[] = [];
  if (features.emailsAndHandles.length > 0 || features.entities.length > 0) {
    const refs = [...features.emailsAndHandles, ...features.entities].slice(0, 4).join(', ');
    hints.push(
      `Verify latest inbox/contact details for referenced people/entities (${refs}) before sending messages or relying on older notes.`,
    );
  }
  if (features.dates.length > 0) {
    hints.push(
      `Check live calendar availability and recent schedule updates around referenced dates (${features.dates.slice(0, 3).join(', ')}) before proposing or editing events.`,
    );
  }
  if (features.exactIds.length > 0) {
    hints.push(
      `Cross-check exact order/reference IDs (${features.exactIds.slice(0, 4).join(', ')}) against live inbox/account state before taking action.`,
    );
  }
  if (features.hasExternalWriteIntent) {
    hints.push(
      'External write intent detected: verify current live target state and confirm owner authorization before executing side effects.',
    );
  }
  return hints;
}

/**
 * Runs 0-LLM deterministic pre-turn recall combining:
 * - Primary + 2.0x weighted tail queries (when owner input > 200 chars)
 * - Dual-source RRF (k=60) over `hi0_memories_fts` and optional cross-session history
 * - 50% `updateCheck` correction slot reservation for recent updates (<= 14 days)
 */
export function runPreTurnRecall(
  store: Hi0MemoryStore,
  ownerInput: string,
  options: PreTurnRecallOptions = {},
): PreTurnRecallResult {
  const start = performance.now();
  const nowMs = options.nowMs ?? Date.now();
  const updateWindowDays = options.updateCheckWindowDays ?? DEFAULT_UPDATE_CHECK_WINDOW_DAYS;
  const updateCutoffMs = nowMs - updateWindowDays * 24 * 60 * 60 * 1_000;

  const features = extractPreTurnQueryFeatures(ownerInput);
  const memoryQuota = features.isAggregationIntent ? AGGREGATION_MEMORY_QUOTA : NORMAL_MEMORY_QUOTA;
  const historyQuota = features.isAggregationIntent ? AGGREGATION_HISTORY_QUOTA : NORMAL_HISTORY_QUOTA;
  const updateCheckSlotLimit = Math.floor(memoryQuota * 0.5);

  const memScores = new Map<string, { entry: Hi0MemoryEntry; score: number }>();
  const addMemScore = (entry: Hi0MemoryEntry, delta: number) => {
    const existing = memScores.get(entry.id);
    if (existing) {
      existing.score += delta;
    } else {
      memScores.set(entry.id, { entry, score: delta });
    }
  };

  // 1. Primary memory FTS search (weight = 1.0)
  const primaryFtsQuery = buildFtsOrQuery(features.terms, features.currencies, features.exactIds);
  const candidateFetch = Math.max(memoryQuota * 2, 32);
  if (primaryFtsQuery) {
    const primaryHits = store.searchFts(primaryFtsQuery, candidateFetch, nowMs);
    for (let rank = 0; rank < primaryHits.length; rank += 1) {
      const hit = primaryHits[rank]!;
      addMemScore(hit.entry, 1.0 / (RRF_K + rank + 1));
    }
  }

  // 2. Long-input (>200 chars) trailing sentence / question pass (weight = 2.0)
  if (features.tailSegment) {
    const tailFtsQuery = buildFtsOrQuery(
      features.tailTerms,
      features.tailCurrencies,
      features.exactIds,
    );
    if (tailFtsQuery) {
      const tailHits = store.searchFts(tailFtsQuery, candidateFetch, nowMs);
      for (let rank = 0; rank < tailHits.length; rank += 1) {
        const hit = tailHits[rank]!;
        addMemScore(hit.entry, features.tailWeight / (RRF_K + rank + 1));
      }
    }
  }

  // 3. Ensure recent (<= 14 days) overlapping memories enter the updateCheck candidate pool
  const queryTermSet = new Set([...features.terms, ...features.tailTerms]);
  const activeEntries = store.listActiveEntries({ includeExpired: false, nowMs });
  const recentEntries = activeEntries
    .filter((e) => e.updatedAt >= updateCutoffMs)
    .sort((a, b) => b.updatedAt - a.updatedAt);

  for (let rank = 0; rank < recentEntries.length; rank += 1) {
    const recent = recentEntries[rank]!;
    const overlap = computeTermOverlapCount(recent, queryTermSet, features.currencies);
    if (overlap > 0 || memScores.has(recent.id)) {
      // Recency RRF contribution
      addMemScore(recent, 0.5 / (RRF_K + rank + 1));
    }
  }

  // 4. Precision currency & exact-ID adjustment
  const activeCurrencies =
    features.tailCurrencies.length > 0 ? features.tailCurrencies : features.currencies;
  const currencyMismatchedIds = new Set<string>();
  for (const scored of memScores.values()) {
    const fullText = `${scored.entry.slug} ${scored.entry.body} ${scored.entry.supportQuote}`;
    const currencyAdj = computeCurrencyPrecisionAdjustment(fullText, activeCurrencies);
    scored.score += currencyAdj;
    if (currencyAdj < 0) {
      currencyMismatchedIds.add(scored.entry.id);
    }
    for (const id of features.exactIds) {
      if (fullText.toLowerCase().includes(id.toLowerCase())) {
        scored.score += 0.05;
      }
    }
  }

  // 5. Partition into 50% updateCheck correction slots + remaining RRF slots
  const rankedAll = [...memScores.values()].sort(
    (a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt,
  );
  const updateCheckPool = rankedAll
    .filter(
      (item) =>
        item.entry.updatedAt >= updateCutoffMs && !currencyMismatchedIds.has(item.entry.id),
    )
    .sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);

  const selectedMemories: RecalledMemoryItem[] = [];
  const selectedIds = new Set<string>();

  for (const item of updateCheckPool) {
    if (selectedMemories.length >= updateCheckSlotLimit) break;
    selectedIds.add(item.entry.id);
    selectedMemories.push({
      entry: item.entry,
      score: item.score,
      isUpdateCheck: true,
      tag: '[Update Check / 最新变更核对]',
    });
  }

  for (const item of rankedAll) {
    if (selectedMemories.length >= memoryQuota) break;
    if (selectedIds.has(item.entry.id)) continue;
    selectedIds.add(item.entry.id);
    const isRecent = item.entry.updatedAt >= updateCutoffMs;
    selectedMemories.push({
      entry: item.entry,
      score: item.score,
      isUpdateCheck: isRecent,
      tag: isRecent ? '[Update Check / 最新变更核对]' : null,
    });
  }

  if (options.recordAccess !== false && selectedMemories.length > 0) {
    store.recordAccess(selectedMemories.map((m) => m.entry.id));
  }

  // 6. Optional cross-session history FTS lookup with dual-pass RRF (k=60)
  const historyScores = new Map<string, { item: ManagedHistoryRecallItem; score: number }>();
  if (options.historyLookup && features.cleanedInput) {
    const primaryHistory = options.historyLookup(features.cleanedInput, Math.max(historyQuota * 2, 24));
    for (let rank = 0; rank < primaryHistory.length; rank += 1) {
      const h = primaryHistory[rank]!;
      const key = `${h.sessionId}:${h.messageId}:${h.seq}`;
      const existing = historyScores.get(key);
      const delta = 1.0 / (RRF_K + rank + 1);
      if (existing) existing.score += delta;
      else historyScores.set(key, { item: h, score: delta });
    }

    if (features.tailSegment) {
      const tailHistory = options.historyLookup(features.tailSegment, Math.max(historyQuota, 20));
      for (let rank = 0; rank < tailHistory.length; rank += 1) {
        const h = tailHistory[rank]!;
        const key = `${h.sessionId}:${h.messageId}:${h.seq}`;
        const existing = historyScores.get(key);
        const delta = features.tailWeight / (RRF_K + rank + 1);
        if (existing) existing.score += delta;
        else historyScores.set(key, { item: h, score: delta });
      }
    }

    for (const scored of historyScores.values()) {
      scored.score += computeCurrencyPrecisionAdjustment(scored.item.snippet, activeCurrencies);
    }
  }

  const selectedHistory: RecalledHistoryItem[] = [...historyScores.values()]
    .sort((a, b) => b.score - a.score || b.item.createdAt - a.item.createdAt)
    .slice(0, historyQuota);

  const precheckHints = buildPrecheckHints(features);
  const elapsedMs = Math.round((performance.now() - start) * 100) / 100;

  return {
    features,
    memories: selectedMemories,
    history: selectedHistory,
    precheckHints,
    memoryQuota,
    historyQuota,
    updateCheckSlotLimit,
    elapsedMs,
  };
}

function escapeOverlayTag(text: string): string {
  return text.replace(
    /<\/?(?:hi0_turn_context|hi0_recalled_memories|hi0_recalled_history|hi0_precheck_hints)\b[^>]*>/gi,
    '',
  );
}

/**
 * Formats pre-turn recall results cleanly for `prompts.ts` `<hi0_turn_context>` overlay
 * (appended per turn so static system prompt Prefix KV-Cache stays intact).
 */
export function formatPreTurnRecallOverlay(result: PreTurnRecallResult): string {
  const sections: string[] = [];

  if (result.memories.length > 0) {
    const lines = result.memories.map((m) => {
      const prefix = m.tag ? `${m.tag} ` : '';
      return `- ${prefix}[${m.entry.area}/${m.entry.slug}] ${escapeOverlayTag(m.entry.body)}`;
    });
    sections.push(
      '<hi0_recalled_memories note="owner-verified pre-turn recall; newer [Update Check] entries override stale habits">',
      ...lines,
      '</hi0_recalled_memories>',
    );
  }

  if (result.history.length > 0) {
    const lines = result.history.map(
      (h) =>
        `- [${h.item.createdAtIso} | ${escapeOverlayTag(h.item.sessionTitle)}] ${escapeOverlayTag(h.item.snippet)}`,
    );
    sections.push(
      '<hi0_recalled_history note="cross-session conversation snippets; verify against live state">',
      ...lines,
      '</hi0_recalled_history>',
    );
  }

  if (result.precheckHints.length > 0) {
    const lines = result.precheckHints.map((hint) => `- ${escapeOverlayTag(hint)}`);
    sections.push('<hi0_precheck_hints>', ...lines, '</hi0_precheck_hints>');
  }

  return sections.join('\n');
}
