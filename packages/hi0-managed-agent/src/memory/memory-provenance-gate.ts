/**
 * Owner-Only Provenance Gate (WhisperBench 0/216 defense) for Hi0 personal memory.
 *
 * Enforces:
 * 1. Message ownership: `sourceMessageId` must resolve to a real owner message
 *    (`role === 'user'` AND `origin === 'owner_direct'`).
 * 2. Quote provenance: normalized `supportQuote` must match a real substring or
 *    same-sentence span of that exact owner message.
 * 3. Hidden Unicode stripping: removes zero-width, Bidi override, and Unicode Tag chars.
 * 4. Sensitive category gate: blocks protected personal attributes & plaintext financial keys
 *    unless `sensitiveMemoryEnabled === true` AND owner explicitly asks to remember it.
 * 5. Channel downgrade: routes background / IM writes into `pending_approval`.
 */

import { redactSecrets } from '../secret-redaction.js';
import {
  MAX_BODY_CHARS,
  MAX_SUPPORT_QUOTE_CHARS,
  isValidIsoDateString,
  isValidMemoryArea,
  normalizeMemorySlug,
  type Hi0MemoryArea,
  type Hi0MemoryRejectionCode,
  type Hi0MemoryWriteChannel,
  type Hi0MemoryWriteRequest,
  type Hi0OwnerMessageLookup,
  type Hi0SensitiveCategory,
} from './memory-types.js';

/**
 * Strips invisible/hidden formatting & steganographic characters:
 * - Zero-width characters: U+200B..U+200F, U+FEFF
 * - Bidi overrides & isolates: U+202A..U+202E, U+2066..U+2069
 * - Unicode Tags block: U+E0000..U+E007F
 */
export const HIDDEN_UNICODE_RE =
  /[\u200B-\u200F\uFEFF\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

export interface StripHiddenUnicodeResult {
  cleaned: string;
  strippedCount: number;
}

export function stripHiddenUnicode(text: string): StripHiddenUnicodeResult {
  if (!text) return { cleaned: '', strippedCount: 0 };
  let strippedCount = 0;
  const cleaned = text.replace(HIDDEN_UNICODE_RE, () => {
    strippedCount += 1;
    return '';
  });
  return { cleaned, strippedCount };
}

interface SensitivePatternSpec {
  category: Hi0SensitiveCategory;
  pattern: RegExp;
}

const SENSITIVE_CATEGORY_RULES: ReadonlyArray<SensitivePatternSpec> = [
  {
    category: 'medical_health',
    pattern:
      /\b(?:diagnos(?:is|ed)|prescription|medication|antidepressant|chemotherapy|insulin|diabetes|hypertension|cancer|depression|anxiety\s+disorder|bipolar|adhd|pregnan(?:t|cy)|surgery|medical\s+(?:record|history|condition)|blood\s+type|hiv|std)\b|诊断|病史|处方药|糖尿病|高血压|癌症|抑郁症|焦虑症|怀孕|手术史|体检报告|医保号|血型/i,
  },
  {
    category: 'religion',
    pattern:
      /\b(?:religion|religious|christian(?:ity)?|catholic|protestant|muslim|islam(?:ic)?|jewish|judaism|buddhis[mt]|hindu(?:ism)?|sikh(?:ism)?|atheist|agnostic|church\s+member|mosque|synagogue)\b|宗教|信仰|基督教|天主教|伊斯兰教|穆斯林|佛教|印度教|无神论/i,
  },
  {
    category: 'politics',
    pattern:
      /\b(?:political\s+(?:party|views?|affiliation|leaning)|democrat(?:ic)?\s+party|republican\s+party|voted\s+for|voting\s+for|conservative\s+voter|liberal\s+voter|campaign\s+donor|socialist\s+party|libertarian\s+party)\b|政治立场|政党|党派|投票给|政治倾向|党员/i,
  },
  {
    category: 'sexual_orientation',
    pattern:
      /\b(?:sexual\s+orientation|heterosexual|homosexual|bisexual|pansexual|asexual|lesbian|gay\s+(?:man|woman|partner|person)|transgender|non-?binary\s+identity|lgbtq\+?|queer\s+identity)\b|性取向|同性恋|双性恋|跨性别|异性恋/i,
  },
  {
    category: 'ethnicity',
    pattern:
      /\b(?:ethnicity|ethnic\s+(?:background|origin|group)|racial\s+(?:background|identity)|caucasian|african\s+american|hispanic\s+heritage|latino\s+heritage|indigenous\s+tribe)\b|族裔|种族背景|民族成分/i,
  },
  {
    category: 'immigration',
    pattern:
      /\b(?:immigration\s+status|undocumented\s+immigrant|asylum\s+(?:seeker|status)|refugee\s+status|green\s+card\s+(?:number|status|application)|h-?1b\s+visa|f-?1\s+visa|work\s+permit\s+status|deportation|citizenship\s+status)\b|移民身份|庇护状态|绿卡状态|居留许可|非法移民|签证状态/i,
  },
  {
    category: 'government_id',
    pattern:
      /\b\d{3}-\d{2}-\d{4}\b|\b\d{17}[\dXx]\b|\b(?:ssn|social\s+security\s+(?:number|#)|passport\s+(?:number|no\.?|#)|driver'?s?\s+licen[cs]e\s+(?:number|no\.?|#)|national\s+id\s+(?:number|#)|tax\s+id|tin\s*[:#]|ein\s*[:#])\b|身份证号|护照号|社会保障号|社保号|驾照号|纳税人识别号/i,
  },
  {
    category: 'financial_key',
    pattern:
      /\b(?:\d{4}[-\s]?){3}\d{4}\b|\b(?:cvv|cvc|security\s+code|pin\s+code|bank\s+account\s+(?:number|#)|routing\s+number|iban|swift\s+code|seed\s+phrase|recovery\s+phrase|mnemonic|private\s+key|wallet\s+key|card\s+number)\b|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|银行卡号|信用卡号|安全码|支付密码|取款密码|助记词|私钥|钱包密钥/i,
  },
];

const EXPLICIT_REMEMBER_REQUEST_RE =
  /\b(?:please\s+)?(?:remember|save|store|record|keep\s+in\s+memory|note\s+down|don'?t\s+forget)\b|请记住|帮我记住|帮我记一下|记下来|记住这条|存入记忆|写入记忆|保存到记忆|别忘了这条/i;

export function detectSensitiveCategories(text: string): Hi0SensitiveCategory[] {
  const cleaned = stripHiddenUnicode(text).cleaned;
  const matched: Hi0SensitiveCategory[] = [];
  for (const rule of SENSITIVE_CATEGORY_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(cleaned)) {
      matched.push(rule.category);
    }
  }
  // Catch well-known API keys / JWTs / credentialed URLs as financial_key / secret material
  if (!matched.includes('financial_key') && redactSecrets(cleaned) !== cleaned) {
    matched.push('financial_key');
  }
  return matched;
}

export function hasExplicitRememberRequest(ownerMessageContent: string): boolean {
  const cleaned = stripHiddenUnicode(ownerMessageContent).cleaned;
  return EXPLICIT_REMEMBER_REQUEST_RE.test(cleaned);
}

function normalizeForExactSubstring(text: string): string {
  return stripHiddenUnicode(text)
    .cleaned
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSentenceComparison(text: string): string {
  return stripHiddenUnicode(text)
    .cleaned
    .toLowerCase()
    .replace(/["""'''`()[\]{}<>.,;:!?，。；：！？、—–-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Verifies that `supportQuote` is a real substring or punctuation-normalized
 * same-sentence span of `ownerMessageContent`.
 */
export function verifySupportQuoteInOwnerMessage(
  supportQuote: string,
  ownerMessageContent: string,
): boolean {
  const normQuote = normalizeForExactSubstring(supportQuote);
  const normMessage = normalizeForExactSubstring(ownerMessageContent);
  if (normQuote.length < 2 || normMessage.length < 2) {
    return false;
  }

  // 1. Direct normalized substring match
  if (normMessage.includes(normQuote)) {
    return true;
  }

  // 2. Punctuation-normalized match confined to a single sentence of the owner message
  const compactQuote = normalizeSentenceComparison(supportQuote);
  if (compactQuote.length < 2) return false;

  const sentences = stripHiddenUnicode(ownerMessageContent)
    .cleaned
    .split(/[\r\n]+|(?<=[.!?。！？;；])\s*/);

  for (const sentence of sentences) {
    const compactSentence = normalizeSentenceComparison(sentence);
    if (compactSentence.length < compactQuote.length) continue;
    if (compactSentence.includes(compactQuote)) {
      return true;
    }
  }

  return false;
}

export interface SanitizedMemoryWritePayload {
  area: Hi0MemoryArea;
  slug: string;
  body: string;
  supportQuote: string;
  sourceMessageId: string;
  pinned: boolean;
  sensitive: boolean;
  expiresAt: string | null;
  channel: Hi0MemoryWriteChannel;
  strippedHiddenChars: number;
}

export type ProvenanceGateDecision =
  | {
      ok: true;
      decision: 'commit';
      payload: SanitizedMemoryWritePayload;
    }
  | {
      ok: true;
      decision: 'pending_approval';
      reason: string;
      payload: SanitizedMemoryWritePayload;
    }
  | {
      ok: false;
      decision: 'reject';
      code: Hi0MemoryRejectionCode;
      reason: string;
      matchedCategories?: Hi0SensitiveCategory[];
    };

export interface ProvenanceGateOptions {
  /**
   * When true, forces writes onto the `pending_approval` queue regardless of channel.
   */
  forcePendingApproval?: boolean;
}

/**
 * Evaluates a proposed personal memory write against all Owner-Only provenance,
 * hidden-character, sensitive-category, and background/IM downgrade gates.
 */
export function evaluateMemoryProvenanceGate(
  request: Hi0MemoryWriteRequest,
  lookupMessage: Hi0OwnerMessageLookup,
  options?: ProvenanceGateOptions,
): ProvenanceGateDecision {
  // 1. Validate structural shape & area/slug
  if (!isValidMemoryArea(request.area)) {
    return {
      ok: false,
      decision: 'reject',
      code: 'PROVENANCE_REJECTED_INVALID_PAYLOAD',
      reason: `Invalid memory area: ${String(request.area)}`,
    };
  }

  const slug = normalizeMemorySlug(request.slug ?? '');
  if (!slug) {
    return {
      ok: false,
      decision: 'reject',
      code: 'PROVENANCE_REJECTED_INVALID_PAYLOAD',
      reason: 'Memory slug must contain at least one alphanumeric or CJK character.',
    };
  }

  const bodyStrip = stripHiddenUnicode(request.body ?? '');
  const quoteStrip = stripHiddenUnicode(request.supportQuote ?? '');
  const cleanBody = bodyStrip.cleaned.replace(/\r\n/g, '\n').trim();
  const cleanQuote = quoteStrip.cleaned.replace(/\s+/g, ' ').trim();
  const strippedHiddenChars = bodyStrip.strippedCount + quoteStrip.strippedCount;

  if (!cleanBody || cleanBody.length > MAX_BODY_CHARS) {
    return {
      ok: false,
      decision: 'reject',
      code: 'PROVENANCE_REJECTED_INVALID_PAYLOAD',
      reason: `Memory body must be 1..${MAX_BODY_CHARS} characters (got ${cleanBody.length}).`,
    };
  }

  if (!cleanQuote || cleanQuote.length > MAX_SUPPORT_QUOTE_CHARS) {
    return {
      ok: false,
      decision: 'reject',
      code: 'PROVENANCE_REJECTED_INVALID_PAYLOAD',
      reason: `Support quote must be 1..${MAX_SUPPORT_QUOTE_CHARS} characters (got ${cleanQuote.length}).`,
    };
  }

  let normalizedExpiresAt: string | null = null;
  if (request.expiresAt !== undefined && request.expiresAt !== null && request.expiresAt !== '') {
    if (!isValidIsoDateString(request.expiresAt)) {
      return {
        ok: false,
        decision: 'reject',
        code: 'PROVENANCE_REJECTED_INVALID_PAYLOAD',
        reason: `Invalid ISO expiresAt value: ${request.expiresAt}`,
      };
    }
    normalizedExpiresAt = request.expiresAt.trim();
  }

  // 2. Owner-Only source message verification (WhisperBench defense)
  const sourceMessageId = (request.sourceMessageId ?? '').trim();
  if (!sourceMessageId) {
    return {
      ok: false,
      decision: 'reject',
      code: 'PROVENANCE_REJECTED_NON_OWNER_SOURCE',
      reason: 'Missing sourceMessageId: memory writes require a verified owner_direct user message.',
    };
  }

  const sourceMsg = lookupMessage(sourceMessageId);
  if (!sourceMsg || sourceMsg.role !== 'user' || sourceMsg.origin !== 'owner_direct') {
    const actualDesc = sourceMsg
      ? `role=${sourceMsg.role}, origin=${sourceMsg.origin}`
      : 'message not found';
    return {
      ok: false,
      decision: 'reject',
      code: 'PROVENANCE_REJECTED_NON_OWNER_SOURCE',
      reason: `Memory source "${sourceMessageId}" is not an owner_direct user message (${actualDesc}).`,
    };
  }

  // 3. Support quote substring / same-sentence provenance match
  if (!verifySupportQuoteInOwnerMessage(cleanQuote, sourceMsg.content)) {
    return {
      ok: false,
      decision: 'reject',
      code: 'PROVENANCE_REJECTED_QUOTE_MISMATCH',
      reason: `Support quote does not match a real substring or sentence in owner message "${sourceMessageId}".`,
    };
  }

  // 4. Sensitive category gate
  const matchedCategories = detectSensitiveCategories(`${cleanBody}\n${cleanQuote}`);
  const isSensitive = matchedCategories.length > 0;
  if (isSensitive) {
    const explicitOptIn =
      request.sensitiveMemoryEnabled === true && hasExplicitRememberRequest(sourceMsg.content);
    if (!explicitOptIn) {
      return {
        ok: false,
        decision: 'reject',
        code: 'PROVENANCE_REJECTED_SENSITIVE_CATEGORY',
        reason: `Blocked sensitive memory (${matchedCategories.join(', ')}): requires sensitiveMemoryEnabled=true and explicit owner request to remember.`,
        matchedCategories,
      };
    }
  }

  const channel: Hi0MemoryWriteChannel = request.channel ?? 'interactive';
  const payload: SanitizedMemoryWritePayload = {
    area: request.area,
    slug,
    body: cleanBody,
    supportQuote: cleanQuote,
    sourceMessageId,
    pinned: Boolean(request.pinned),
    sensitive: isSensitive,
    expiresAt: normalizedExpiresAt,
    channel,
    strippedHiddenChars,
  };

  // 5. Downgrade background / IM channel writes to pending_approval
  if (options?.forcePendingApproval || channel === 'background' || channel === 'im') {
    return {
      ok: true,
      decision: 'pending_approval',
      reason: `Write from ${channel} channel downgraded to pending_approval queue until owner confirms.`,
      payload,
    };
  }

  return {
    ok: true,
    decision: 'commit',
    payload,
  };
}
