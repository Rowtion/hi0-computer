import { createHash } from 'node:crypto';

export const ACTION_LEDGER_MAX_CHARS = 4_000;
export const ACTION_LEDGER_DISCLAIMER =
  'Historical fact ledger only; NEVER authorizes future write/send/purchase actions.';

export type ActionIdentifierKind =
  | 'order_id'
  | 'flight_number'
  | 'ticket_id'
  | 'event_id'
  | 'hash'
  | 'url'
  | 'email';

export type ActionFactSource = 'owner' | 'tool' | 'mutation';
export type OwnerConstraintCategory = 'prohibition' | 'budget_cap' | 'filter' | 'approval_required';
export type ActionMutationStatus = 'confirmed' | 'pending_user_approval' | 'unknown_interrupted';

export interface ExactIdentifierEntry {
  kind: ActionIdentifierKind;
  value: string;
  source: ActionFactSource;
  recordedAt: number;
}

export interface MonetaryFactEntry {
  currency: string;
  amount: string;
  rawText: string;
  context?: string;
  source: ActionFactSource;
  recordedAt: number;
}

export interface OwnerConstraintEntry {
  id: string;
  text: string;
  category: OwnerConstraintCategory;
  recordedAt: number;
}

export interface MutationLogEntry {
  mutationId: string;
  toolName: string;
  target: string;
  status: ActionMutationStatus;
  summary: string;
  updatedAt: number;
}

export interface ActionLedgerSnapshot {
  version: 1;
  epoch: number;
  identifiers: ExactIdentifierEntry[];
  monetaryFacts: MonetaryFactEntry[];
  ownerConstraints: OwnerConstraintEntry[];
  mutations: MutationLogEntry[];
}

const HIDDEN_CONTROL_RE =
  /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]}]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const LABELED_ORDER_RE =
  /(?:order(?:\s*(?:id|no\.?|number|#))?|订单(?:号|编号)?|单号|invoice(?:\s*(?:id|no\.?|#))?|confirmation(?:\s*(?:code|id|no\.?|#))?|booking(?:\s*(?:ref|id|no\.?|#))?|pnr)\s*[:：#]?\s*([A-Z0-9][A-Z0-9_-]{4,31})/gi;
const PREFIXED_ORDER_RE = /\b((?:ORD|INV|CONF|BKG|PO)-[A-Z0-9][A-Z0-9-]{2,28})\b/g;
const LABELED_TICKET_RE =
  /(?:ticket(?:\s*(?:id|no\.?|#))?|case(?:\s*(?:id|no\.?|#))?|工单(?:号|编号)?)\s*[:：#]?\s*([A-Z0-9][A-Z0-9_-]{3,28})/gi;
const PREFIXED_TICKET_RE = /\b((?:TKT|CASE|INC|SUP)-[A-Z0-9][A-Z0-9-]{2,24})\b/g;
const LABELED_EVENT_RE =
  /(?:(?:calendar[_\s]?)?event[_\s]?(?:id|uid)|日程\s*ID)\s*[:：=#]?\s*([A-Za-z0-9._:@-]{5,64})/gi;
const PREFIXED_EVENT_RE = /\b(evt_[A-Za-z0-9_-]{4,48})\b/g;
const LABELED_FLIGHT_RE = /(?:flight|航班(?:号)?)\s*[:：#]?\s*([A-Z]{2}\s?\d{2,4})\b/gi;
const STANDALONE_FLIGHT_RE =
  /\b((?:AA|AC|AF|AI|AM|AS|AY|AZ|BA|BR|CA|CI|CX|CZ|DL|EK|ET|EY|FM|GA|HA|HO|HU|IB|JL|KE|KL|LH|LO|LX|MF|MH|MU|NH|NZ|OS|OZ|PR|QF|QR|SA|SK|SQ|SU|TG|TK|TP|UA|VN|VS|WN|ZH)\d{2,4})\b/g;
const PREFIXED_HASH_RE = /\b((?:sha256|sha1|md5|etag):[A-Fa-f0-9_-]{8,64})\b/gi;
const RAW_HEX_HASH_RE = /\b([a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64})\b/g;

interface MonetaryPatternSpec {
  regex: RegExp;
  resolveCurrency: (match: RegExpExecArray, fullText: string) => string;
}

const AMT = '(\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,4})?|\\d+(?:\\.\\d{1,4})?)';

const MONETARY_PATTERNS: readonly MonetaryPatternSpec[] = [
  { regex: new RegExp(`(?:US\\$|USD\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'USD' },
  { regex: new RegExp(`(?:CA\\$|CAD\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'CAD' },
  { regex: new RegExp(`(?:AU\\$|A\\$|AUD\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'AUD' },
  { regex: new RegExp(`(?:HK\\$|HKD\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'HKD' },
  { regex: new RegExp(`(?:SG\\$|S\\$|SGD\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'SGD' },
  { regex: new RegExp(`(?:EUR\\s*|€\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'EUR' },
  { regex: new RegExp(`(?:GBP\\s*|£\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'GBP' },
  { regex: new RegExp(`(?:CNY\\s*|RMB\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'CNY' },
  { regex: new RegExp(`(?:JPY\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'JPY' },
  { regex: new RegExp(`(?:CHF\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'CHF' },
  { regex: new RegExp(`(?:KRW\\s*|₩\\s*)${AMT}`, 'gi'), resolveCurrency: () => 'KRW' },
  {
    regex: new RegExp(`[¥￥]\\s*${AMT}`, 'g'),
    resolveCurrency: (match, fullText) => {
      const win = fullText.slice(Math.max(0, match.index - 12), match.index + match[0].length + 12);
      if (/(?:CNY|RMB|人民币)/i.test(win)) return 'CNY';
      if (/(?:JPY|日元|円)/i.test(win)) return 'JPY';
      return 'CNY/JPY';
    },
  },
  { regex: new RegExp(`\\$\\s*${AMT}`, 'g'), resolveCurrency: () => 'USD' },
  {
    regex: new RegExp(`\\b${AMT}\\s*(USD|EUR|GBP|CNY|RMB|JPY|CAD|AUD|HKD|SGD|CHF|KRW)\\b`, 'gi'),
    resolveCurrency: (m) => {
      const code = (m[2] ?? '').toUpperCase();
      return code === 'RMB' ? 'CNY' : code;
    },
  },
  {
    regex: new RegExp(`${AMT}\\s*(美元|美金|刀|欧元|英镑|人民币|日元|円)`, 'g'),
    resolveCurrency: (m) => {
      const u = m[2] ?? '';
      if (u === '美元' || u === '美金' || u === '刀') return 'USD';
      if (u === '欧元') return 'EUR';
      if (u === '英镑') return 'GBP';
      return u === '人民币' ? 'CNY' : 'JPY';
    },
  },
];

const OWNER_CONSTRAINT_RULES: ReadonlyArray<{ category: OwnerConstraintCategory; pattern: RegExp }> = [
  {
    category: 'prohibition',
    pattern:
      /(?:\b(?:don['’]?t|do\s+not|never)\s+(?:send|buy|purchase|book|order|pay|delete|remove|submit|reply|forward|share|cancel|change|modify)\b|\b(?:draft\s+only|read[- ]?only|check\s+only|price\s+check\s+only)\b|别发出去|不要发出去|别发送|不要发送|别发|不要发|不要下单|别下单|不要买|别买|不要购买|别购买|不要预订|别预订|不要付款|别付款|不要删|别删|先别提交|不要提交|先存草稿|只查价格)/i,
  },
  {
    category: 'approval_required',
    pattern:
      /(?:\b(?:ask\s+me\s+first|confirm\s+(?:with\s+me\s+)?(?:before|first)|without\s+(?:asking|my\s+(?:approval|confirmation))|wait\s+for\s+my\s+(?:ok|approval|confirmation))\b|先问我|确认后再|经过我同意|等我确认)/i,
  },
  {
    category: 'budget_cap',
    pattern:
      /(?:\b(?:under|below|max(?:imum)?|at\s+most|no\s+more\s+than|within|cap(?:ped)?\s+at|budget(?:\s+of)?)\s+(?:US\$|CA\$|AU\$|HK\$|SG\$|USD|EUR|GBP|CNY|RMB|JPY|[$€£¥￥])?\s*\d|不超过\s*(?:US\$|USD|EUR|GBP|CNY|RMB|JPY|[$€£¥￥])?\s*\d|不要超过\s*(?:US\$|USD|EUR|GBP|CNY|RMB|JPY|[$€£¥￥])?\s*\d|预算(?:在|不超|上限).*\d|\d+\s*(?:美元|美金|刀|欧元|英镑|人民币|日元|元|USD|EUR|GBP|CNY|JPY)?(?:以内|以下))/i,
  },
  {
    category: 'filter',
    pattern:
      /(?:\b(?:direct\s+flights?\s+only|non[- ]?stop\s+only|refundable\s+only|economy\s+only|business\s+class\s+only|window\s+seat\s+only|aisle\s+seat\s+only)\b|只看直飞|只要直飞|仅限直飞|必须直飞|必须可退|只要可退|仅限免费取消)/i,
  },
];

function sanitizeText(raw: string): string {
  return raw.replace(HIDDEN_CONTROL_RE, '').replace(/\s+/g, ' ').trim();
}

function normalizeAmount(raw: string): string {
  const cleaned = raw.replace(/,/g, '').trim();
  return cleaned.includes('.') ? cleaned.replace(/\.?0+$/, '') || '0' : cleaned;
}

function constraintId(text: string): string {
  return createHash('sha256').update(text.toLowerCase()).digest('hex').slice(0, 12);
}

function truncateLine(line: string, maxLen: number): string {
  if (line.length <= maxLen) return line;
  return maxLen <= 3 ? line.slice(0, Math.max(0, maxLen)) : `${line.slice(0, maxLen - 3)}...`;
}

/** Deterministic (0-LLM) extraction of exact identifiers from text. */
export function extractExactIdentifiers(
  text: string,
  source: ActionFactSource = 'tool',
  now: number = Date.now(),
): ExactIdentifierEntry[] {
  const cleaned = text.replace(HIDDEN_CONTROL_RE, '');
  const seen = new Set<string>();
  const results: ExactIdentifierEntry[] = [];

  const push = (kind: ActionIdentifierKind, rawValue: string) => {
    const value = rawValue.trim();
    if (!value) return;
    const key = `${kind}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ kind, value, source, recordedAt: now });
  };

  for (const m of cleaned.matchAll(URL_RE)) {
    const url = m[0].replace(/[.,;:!?)'"]+$/, '');
    if (url.length >= 10) push('url', url);
  }
  for (const m of cleaned.matchAll(EMAIL_RE)) push('email', m[0].toLowerCase());
  for (const m of cleaned.matchAll(PREFIXED_ORDER_RE)) if (m[1]) push('order_id', m[1].toUpperCase());
  for (const m of cleaned.matchAll(LABELED_ORDER_RE)) {
    if (m[1] && /\d/.test(m[1])) push('order_id', m[1].toUpperCase());
  }
  for (const m of cleaned.matchAll(PREFIXED_TICKET_RE)) if (m[1]) push('ticket_id', m[1].toUpperCase());
  for (const m of cleaned.matchAll(LABELED_TICKET_RE)) {
    if (m[1] && /\d/.test(m[1])) push('ticket_id', m[1].toUpperCase());
  }
  for (const m of cleaned.matchAll(PREFIXED_EVENT_RE)) if (m[1]) push('event_id', m[1]);
  for (const m of cleaned.matchAll(LABELED_EVENT_RE)) if (m[1]) push('event_id', m[1]);
  for (const m of cleaned.matchAll(LABELED_FLIGHT_RE)) {
    if (m[1]) push('flight_number', m[1].replace(/\s+/g, '').toUpperCase());
  }
  for (const m of cleaned.matchAll(STANDALONE_FLIGHT_RE)) {
    if (m[1]) push('flight_number', m[1].toUpperCase());
  }
  for (const m of cleaned.matchAll(PREFIXED_HASH_RE)) if (m[1]) push('hash', m[1].toLowerCase());
  for (const m of cleaned.matchAll(RAW_HEX_HASH_RE)) if (m[1]) push('hash', m[1].toLowerCase());

  return results;
}

/** Deterministic (0-LLM), currency-strict extraction of monetary facts. */
export function extractMonetaryFacts(
  text: string,
  source: ActionFactSource = 'tool',
  now: number = Date.now(),
): MonetaryFactEntry[] {
  const cleaned = text.replace(HIDDEN_CONTROL_RE, '');
  const consumed: Array<{ start: number; end: number }> = [];
  const seen = new Set<string>();
  const results: MonetaryFactEntry[] = [];

  for (const spec of MONETARY_PATTERNS) {
    const re = new RegExp(spec.regex.source, spec.regex.flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(cleaned)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (consumed.some((s) => start < s.end && end > s.start)) continue;
      if (!match[1]) continue;

      const amount = normalizeAmount(match[1]);
      const currency = spec.resolveCurrency(match, cleaned);
      consumed.push({ start, end });
      const key = `${currency}:${amount}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const context = sanitizeText(
        cleaned.slice(Math.max(0, start - 20), Math.min(cleaned.length, end + 20)),
      );
      results.push({
        currency,
        amount,
        rawText: match[0].trim(),
        context: context || undefined,
        source,
        recordedAt: now,
      });
    }
  }
  return results;
}

/** Deterministic extraction of restrictive owner constraints from owner-direct utterances only. */
export function extractOwnerConstraints(
  ownerUtterance: string,
  now: number = Date.now(),
): OwnerConstraintEntry[] {
  const clauses = ownerUtterance
    .replace(HIDDEN_CONTROL_RE, '')
    .split(/[\n.!?;。！？；,，]+/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part.length >= 2);

  const seen = new Set<string>();
  const results: OwnerConstraintEntry[] = [];
  for (const clause of clauses) {
    for (const rule of OWNER_CONSTRAINT_RULES) {
      if (!rule.pattern.test(clause)) continue;
      const text = truncateLine(clause, 160);
      const id = constraintId(text);
      if (!seen.has(id)) {
        seen.add(id);
        results.push({ id, text, category: rule.category, recordedAt: now });
      }
      break;
    }
  }
  return results;
}

function flattenObservationText(input: unknown): string {
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input) ?? '';
  } catch {
    return String(input);
  }
}

export class ActionLedger {
  private epoch: number;
  private readonly identifiers = new Map<string, ExactIdentifierEntry>();
  private readonly monetaryFacts = new Map<string, MonetaryFactEntry>();
  private readonly ownerConstraints = new Map<string, OwnerConstraintEntry>();
  private readonly mutations = new Map<string, MutationLogEntry>();

  constructor(snapshot?: ActionLedgerSnapshot) {
    this.epoch = snapshot?.epoch ?? 1;
    if (snapshot) {
      for (const id of snapshot.identifiers) this.identifiers.set(`${id.kind}:${id.value}`, { ...id });
      for (const fact of snapshot.monetaryFacts) {
        this.monetaryFacts.set(`${fact.currency}:${fact.amount}`, { ...fact });
      }
      for (const c of snapshot.ownerConstraints) this.ownerConstraints.set(c.id, { ...c });
      for (const m of snapshot.mutations) this.mutations.set(m.mutationId, { ...m });
    }
  }

  static fromSnapshot(snapshot: ActionLedgerSnapshot): ActionLedger {
    return new ActionLedger(snapshot);
  }

  getEpoch(): number {
    return this.epoch;
  }

  recordOwnerUtterance(text: string, now: number = Date.now()): void {
    for (const id of extractExactIdentifiers(text, 'owner', now)) {
      this.identifiers.set(`${id.kind}:${id.value}`, id);
    }
    for (const fact of extractMonetaryFacts(text, 'owner', now)) {
      this.monetaryFacts.set(`${fact.currency}:${fact.amount}`, fact);
    }
    for (const c of extractOwnerConstraints(text, now)) {
      this.ownerConstraints.set(c.id, c);
    }
  }

  addOwnerConstraint(
    text: string,
    category: OwnerConstraintCategory = 'prohibition',
    now: number = Date.now(),
  ): void {
    const cleaned = sanitizeText(text);
    if (!cleaned) return;
    const id = constraintId(cleaned);
    this.ownerConstraints.set(id, { id, text: cleaned, category, recordedAt: now });
  }

  /** Records tool arguments/results; NEVER extracts OwnerConstraints from untrusted tool output. */
  recordToolObservation(payload: unknown, now: number = Date.now()): void {
    const text = flattenObservationText(payload);
    if (!text) return;
    for (const id of extractExactIdentifiers(text, 'tool', now)) {
      const key = `${id.kind}:${id.value}`;
      if (!this.identifiers.has(key)) this.identifiers.set(key, id);
    }
    for (const fact of extractMonetaryFacts(text, 'tool', now)) {
      const key = `${fact.currency}:${fact.amount}`;
      if (!this.monetaryFacts.has(key)) this.monetaryFacts.set(key, fact);
    }
  }

  recordMutation(entry: Omit<MutationLogEntry, 'updatedAt'> & { updatedAt?: number }): void {
    const now = entry.updatedAt ?? Date.now();
    const normalized: MutationLogEntry = {
      mutationId: entry.mutationId.trim(),
      toolName: sanitizeText(entry.toolName),
      target: sanitizeText(entry.target),
      status: entry.status,
      summary: sanitizeText(entry.summary),
      updatedAt: now,
    };
    this.mutations.set(normalized.mutationId, normalized);
    const combined = `${normalized.target} ${normalized.summary}`;
    for (const id of extractExactIdentifiers(combined, 'mutation', now)) {
      this.identifiers.set(`${id.kind}:${id.value}`, id);
    }
    for (const fact of extractMonetaryFacts(combined, 'mutation', now)) {
      this.monetaryFacts.set(`${fact.currency}:${fact.amount}`, fact);
    }
  }

  getExactIdentifiers(): ExactIdentifierEntry[] {
    return [...this.identifiers.values()];
  }

  getMonetaryFacts(): MonetaryFactEntry[] {
    return [...this.monetaryFacts.values()];
  }

  getOwnerConstraints(): OwnerConstraintEntry[] {
    return [...this.ownerConstraints.values()];
  }

  getMutations(): MutationLogEntry[] {
    return [...this.mutations.values()];
  }

  exportSnapshot(): ActionLedgerSnapshot {
    return {
      version: 1,
      epoch: this.epoch,
      identifiers: this.getExactIdentifiers().map((x) => ({ ...x })),
      monetaryFacts: this.getMonetaryFacts().map((x) => ({ ...x })),
      ownerConstraints: this.getOwnerConstraints().map((x) => ({ ...x })),
      mutations: this.getMutations().map((x) => ({ ...x })),
    };
  }

  carryForwardToNextEpoch(): ActionLedger {
    const snapshot = this.exportSnapshot();
    snapshot.epoch += 1;
    return ActionLedger.fromSnapshot(snapshot);
  }

  /** Serializes `<hi0_action_ledger>` deterministically within `maxChars` (default 4,000). */
  serialize(maxChars: number = ACTION_LEDGER_MAX_CHARS): string {
    const budget = Math.max(200, Math.min(ACTION_LEDGER_MAX_CHARS, Math.floor(maxChars)));
    const header = `<hi0_action_ledger epoch="${this.epoch}">\nNOTICE: ${ACTION_LEDGER_DISCLAIMER}\n`;
    const footer = '</hi0_action_ledger>';
    const maxBodyLen = budget - header.length - footer.length;
    if (maxBodyLen <= 0) {
      return `${header.slice(0, Math.max(0, budget - footer.length))}${footer}`;
    }

    const rank = (s: ActionMutationStatus): number =>
      s === 'unknown_interrupted' ? 0 : s === 'pending_user_approval' ? 1 : 2;
    const sortedMutations = [...this.mutations.values()].sort(
      (a, b) => rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt,
    );

    const sections = [
      {
        heading: 'MutationsLog:',
        lines: sortedMutations.map((m) =>
          truncateLine(`- [${m.status}] ${m.toolName} -> ${m.target} (${m.mutationId}): ${m.summary}`, 220),
        ),
      },
      {
        heading: 'OwnerConstraints:',
        lines: [...this.ownerConstraints.values()].map((c) =>
          truncateLine(`- [${c.category}] ${c.text}`, 180),
        ),
      },
      {
        heading: 'MonetaryFacts:',
        lines: [...this.monetaryFacts.values()].map((f) =>
          truncateLine(`- ${f.currency} ${f.amount} (raw: ${f.rawText})`, 140),
        ),
      },
      {
        heading: 'ExactIdentifiers:',
        lines: [...this.identifiers.values()].map((id) =>
          truncateLine(`- ${id.kind}: ${id.value}`, 160),
        ),
      },
    ];

    let body = '';
    for (const section of sections) {
      if (section.lines.length === 0) continue;
      const headingBlock = `${section.heading}\n`;
      if (body.length + headingBlock.length >= maxBodyLen) break;
      body += headingBlock;

      let omitted = 0;
      for (let i = 0; i < section.lines.length; i += 1) {
        const line = `${section.lines[i]}\n`;
        const remaining = section.lines.length - i;
        const reserve = remaining > 1 ? `- [+${remaining} more omitted]\n`.length : 0;
        if (body.length + line.length + reserve > maxBodyLen) {
          omitted = remaining;
          break;
        }
        body += line;
      }
      if (omitted > 0) {
        const omittedLine = `- [+${omitted} more omitted]\n`;
        if (body.length + omittedLine.length <= maxBodyLen) body += omittedLine;
      }
    }

    return `${header}${body}${footer}`;
  }
}
