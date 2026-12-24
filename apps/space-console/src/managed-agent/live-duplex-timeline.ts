import type { LiveVoiceCaption } from './useLiveDuplexVoice';

/** Auto-fade TTL (`4.5 s`) for completed caption tracks so finished lines clear cleanly. */
export const LIVE_CAPTION_COMPLETED_TTL_MS = 4_500;

const CJK_CAPTION_CHAR_TEST =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const INTRA_CJK_WHITESPACE_REGEX =
  /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g;
const LIVE_CAPTION_CONTROL_TAG_RE =
  /<\/?(?:hidden|noise|silence|inaudible|music|laughter|cough|applause|breathing|sigh|ctrl\d+)[^>]*>/gi;

function measureCaptionDisplayUnits(str: string): number {
  let units = 0;
  for (const ch of str) {
    units += CJK_CAPTION_CHAR_TEST.test(ch) ? 1.8 : 1;
  }
  return units;
}

/**
 * Formats live streaming ASR / model speech transcripts for balanced multi-line subtitles:
 * - Strips Google Live internal control tags (`<hidden>`, `<noise>`, `<ctrl\d+>`, etc.).
 * - Removes spurious spaces inserted between adjacent CJK characters by Google Live WordPiece ASR
 *   (e.g. `"请 问 量子 计算"` -> `"请问量子计算"`) while keeping Latin & number spacing intact.
 * - Allows natural 2–3 line balanced wrapping (`<= 132` display units ≈ ~72 CJK chars or ~132 Latin chars)
 *   without truncating into ugly `…` ellipses.
 * - Only when an unusually long multi-sentence utterance exceeds ~3 lines does it flip cleanly at a
 *   sentence/clause boundary to the newest 1–2 lines.
 */
export function formatRollingLiveCaption(raw: string, maxUnits = 132): string {
  const clean = raw
    .replace(LIVE_CAPTION_CONTROL_TAG_RE, '')
    .replace(/\s+/g, ' ')
    .replace(INTRA_CJK_WHITESPACE_REGEX, '$1')
    .trim();
  if (!clean) return '';
  if (measureCaptionDisplayUnits(clean) <= maxUnits) {
    return clean;
  }

  // Prefer flipping cleanly at a full sentence boundary (no leading `…`!)
  const sentenceBoundaryRegex = /[。！？!?]\s*|\.\s+/g;
  let match: RegExpExecArray | null;
  while ((match = sentenceBoundaryRegex.exec(clean)) !== null) {
    const tail = clean.slice(match.index + match[0].length).trim();
    if (tail && measureCaptionDisplayUnits(tail) <= maxUnits) {
      return tail;
    }
  }

  // Fallback to clause boundary (comma/semicolon) for long single run-on sentences
  const clauseBoundaryRegex = /[；;，,]\s*/g;
  while ((match = clauseBoundaryRegex.exec(clean)) !== null) {
    const tail = clean.slice(match.index + match[0].length).trim();
    if (tail && measureCaptionDisplayUnits(tail) <= maxUnits) {
      return tail;
    }
  }

  // Last resort for unpunctuated walls of text: keep newest word/char window cleanly
  const chars = Array.from(clean);
  let units = 0;
  let startIdx = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const w = CJK_CAPTION_CHAR_TEST.test(chars[i]!) ? 1.8 : 1;
    if (units + w > maxUnits) break;
    units += w;
    startIdx = i;
  }
  const sliced = chars.slice(startIdx).join('').trimStart();
  // Avoid starting mid-English-word when breaking a long Latin run
  if (
    startIdx > 0 &&
    /[A-Za-z0-9]/.test(chars[startIdx - 1] ?? '') &&
    /[A-Za-z0-9]/.test(sliced[0] ?? '')
  ) {
    const firstSpace = sliced.indexOf(' ');
    if (firstSpace > 0 && firstSpace < sliced.length - 1) {
      return sliced.slice(firstSpace + 1).trimStart();
    }
  }
  return sliced;
}

/**
 * Resolves visible concurrent dual-track captions (`userCaption` & `assistantCaption`) with
 * automatic `4.5s` TTL expiry for completed lines and seamless fallback to legacy single-slot
 * `fallbackCaption` props.
 */
export function resolveVisibleDualTrackCaptions(input: {
  userCaption?: LiveVoiceCaption | null;
  assistantCaption?: LiveVoiceCaption | null;
  fallbackCaption?: LiveVoiceCaption | null;
  now?: number;
  completedTtlMs?: number;
}): {
  userTrack: LiveVoiceCaption | null;
  assistantTrack: LiveVoiceCaption | null;
  primaryTrack: LiveVoiceCaption | null;
  isDualTrack: boolean;
} {
  const now = input.now ?? Date.now();
  const ttl = input.completedTtlMs ?? LIVE_CAPTION_COMPLETED_TTL_MS;

  const isFresh = (cap: LiveVoiceCaption | null | undefined): cap is LiveVoiceCaption => {
    if (!cap || !cap.text.trim()) return false;
    if (cap.final && now - cap.updatedAt > ttl) return false;
    if (!cap.final && now - cap.updatedAt > ttl * 2.5) return false;
    return true;
  };

  let userTrack = isFresh(input.userCaption) ? input.userCaption : null;
  let assistantTrack = isFresh(input.assistantCaption) ? input.assistantCaption : null;

  if (!userTrack && !assistantTrack && isFresh(input.fallbackCaption)) {
    if (input.fallbackCaption.speaker === 'user') {
      userTrack = input.fallbackCaption;
    } else {
      assistantTrack = input.fallbackCaption;
    }
  }

  const isDualTrack = Boolean(userTrack && assistantTrack);
  let primaryTrack: LiveVoiceCaption | null = null;
  if (userTrack && assistantTrack) {
    primaryTrack =
      userTrack.updatedAt >= assistantTrack.updatedAt ? userTrack : assistantTrack;
  } else {
    primaryTrack = assistantTrack ?? userTrack ?? null;
  }

  return {
    userTrack,
    assistantTrack,
    primaryTrack,
    isDualTrack,
  };
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const PUNCT_CHAR_RE = /^[，。！？、：；…,.!?;:》）】」』"'”）\]《（【「『“‘\[]/;

/**
 * Splits live subtitle text into immutable visual streaming tokens:
 * - Every CJK character and punctuation mark is its own immutable token so appending punctuation
 *   in a later ASR chunk NEVER mutates or re-animates the preceding character;
 * - Latin/numeric words stay intact with their trailing space so English kerning and word wraps
 *   stay crisp.
 */
export function tokenizeStreamingSubtitle(raw: string): string[] {
  if (!raw) return [];
  const tokens: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (CJK_CHAR_RE.test(ch) || PUNCT_CHAR_RE.test(ch)) {
      tokens.push(ch);
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      let ws = '';
      while (i < raw.length && /\s/.test(raw[i]!)) {
        ws += raw[i]!;
        i += 1;
      }
      if (tokens.length > 0) {
        tokens[tokens.length - 1] += ws;
      } else {
        tokens.push(ws);
      }
      continue;
    }
    // Non-CJK word/number run + optional trailing whitespace
    let j = i;
    while (
      j < raw.length &&
      !/\s/.test(raw[j]!) &&
      !CJK_CHAR_RE.test(raw[j]!) &&
      !PUNCT_CHAR_RE.test(raw[j]!)
    ) {
      j += 1;
    }
    while (j < raw.length && /\s/.test(raw[j]!)) {
      j += 1;
    }
    tokens.push(raw.slice(i, j));
    i = j;
  }
  return tokens;
}

/** Counts leading tokens that match verbatim between previous and next token arrays. */
export function countCommonPrefixTokens(
  prev: readonly string[],
  next: readonly string[],
): number {
  const limit = Math.min(prev.length, next.length);
  let i = 0;
  while (i < limit && prev[i] === next[i]) {
    i += 1;
  }
  return i;
}

/**
 * Speech-rate-matched continuous adaptive reveal interval (ms per token):
 * Natural spoken Chinese runs ~5–6 chars/s (~165–195 ms/char), and Gemini Live emits
 * output transcription bursts ~1.7x faster than spoken audio (often emitting `isFinal`
 * 1–2 seconds BEFORE the voice finishes reading the sentence!).
 * Never turbo-dump at 38 ms/char on `isFinal`; stay locked to natural spoken cadence.
 */
export function computeStreamingRevealDelayMs(
  backlog: number,
  isFinal: boolean,
  token?: string,
): number {
  const safeBacklog = Math.max(1, Math.trunc(backlog));
  const isPunctOnly = Boolean(token && token.trim().length > 0 && PUNCT_CHAR_RE.test(token.trim()));
  const isLatinWord = Boolean(token && /[A-Za-z0-9]{2,}/.test(token));

  let baseMs: number;
  if (safeBacklog <= 5) {
    baseMs = 178 - (safeBacklog - 1) * 5;
  } else if (safeBacklog <= 16) {
    baseMs = Math.round(156 - (safeBacklog - 5) * 3.2);
  } else {
    baseMs = Math.max(102, Math.round(122 - Math.min(20, (safeBacklog - 16) * 1.1)));
  }

  // `isFinal` (`output.transcript.stop`) arrives ahead of audio playback — allow only a subtle
  // 10% briskness bump with a calm 105 ms floor instead of dumping the rest of the sentence at once.
  if (isFinal) {
    baseMs = Math.max(105, Math.round(baseMs * 0.9));
  }

  if (isPunctOnly) {
    return Math.max(58, Math.round(baseMs * 0.55));
  }
  if (isLatinWord) {
    return Math.min(240, Math.round(baseMs * 1.28));
  }
  return baseMs;
}
