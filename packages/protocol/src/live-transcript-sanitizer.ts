const LIVE_TRANSCRIPT_CONTROL_TAG_RE =
  /<\/?(?:hidden|noise|silence|inaudible|music|laughter|cough|applause|breathing|sigh|ctrl\d+)[^>]*>/gi;

const INTRA_CJK_WHITESPACE_REGEX =
  /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g;

const LIVE_TRANSCRIPT_CONTROL_TAG_NAMES: readonly string[] = [
  'hidden',
  'noise',
  'silence',
  'inaudible',
  'music',
  'laughter',
  'cough',
  'applause',
  'breathing',
  'sigh',
  'ctrl',
];

const MAX_CONTROL_TAG_HOLDBACK_CHARS = 64;

function isPotentialControlTagPrefix(tail: string): boolean {
  if (!tail.startsWith('<')) return false;
  if (tail.includes('>')) return false;
  if (tail.length > MAX_CONTROL_TAG_HOLDBACK_CHARS) return false;
  const body = tail.startsWith('</') ? tail.slice(2) : tail.slice(1);
  if (!body) return true;
  const lower = body.toLowerCase();
  const nameMatch = /^([a-z]+)(\d*)(.*)$/.exec(lower);
  if (!nameMatch) return false;
  const [, letters, digits, rest] = nameMatch;
  if (!letters) return false;
  if (rest) {
    if (letters === 'ctrl') {
      return digits!.length > 0;
    }
    return digits === '' && LIVE_TRANSCRIPT_CONTROL_TAG_NAMES.includes(letters);
  }
  if (digits) {
    return letters === 'ctrl';
  }
  return LIVE_TRANSCRIPT_CONTROL_TAG_NAMES.some((name) => name.startsWith(letters));
}

/**
 * Strips Google Live internal ASR/TTS control tokens (e.g. `<hidden>`, `<noise>`, `<ctrl46>`)
 * so raw model markers never leak into live subtitles or persisted session transcripts.
 */
export function sanitizeLiveTranscriptText(raw: string, opts?: { trim?: boolean }): string {
  if (!raw) return '';
  const stripped = raw.replace(LIVE_TRANSCRIPT_CONTROL_TAG_RE, '').replace(/[ \t]{2,}/g, ' ');
  return opts?.trim ? stripped.trim() : stripped;
}

/**
 * Removes spurious spaces inserted between adjacent CJK characters (Hiragana, Katakana,
 * CJK Unified, Extension A, and Compatibility Ideographs) while preserving spacing around
 * Latin words, numbers, and Korean Hangul.
 */
export function collapseIntraCjkWhitespace(text: string): string {
  if (!text) return '';
  return text.replace(INTRA_CJK_WHITESPACE_REGEX, '$1');
}

/**
 * Stateful O(N) bounded-window live transcript control-tag stripper.
 * Holds back only an unclosed trailing `<...` that could complete a control tag
 * (e.g. `<hidden>`, `<ctrl46>`), guaranteeing zero control-tag fragments leak across deltas.
 */
export class StreamingLiveTranscriptSanitizer {
  private pending = '';
  private endedWithSpace = false;

  private processSegment(segment: string): string {
    if (!segment) return '';
    let cleaned = segment.replace(LIVE_TRANSCRIPT_CONTROL_TAG_RE, '').replace(/[ \t]{2,}/g, ' ');
    if (this.endedWithSpace && /^[ \t]+/.test(cleaned)) {
      cleaned = cleaned.replace(/^[ \t]+/, '');
    }
    if (cleaned.length > 0) {
      const last = cleaned[cleaned.length - 1]!;
      this.endedWithSpace = last === ' ' || last === '\t';
    }
    return cleaned;
  }

  push(chunk: string): string {
    if (!chunk) return '';
    this.pending += chunk;
    let safeEnd = this.pending.length;
    const lastLt = this.pending.lastIndexOf('<');
    if (lastLt !== -1) {
      const tail = this.pending.slice(lastLt);
      if (isPotentialControlTagPrefix(tail)) {
        safeEnd = lastLt;
      }
    }
    if (safeEnd <= 0) return '';
    const ready = this.pending.slice(0, safeEnd);
    this.pending = this.pending.slice(safeEnd);
    return this.processSegment(ready);
  }

  flush(): string {
    if (!this.pending) return '';
    const remaining = this.pending;
    this.pending = '';
    return this.processSegment(remaining);
  }
}
