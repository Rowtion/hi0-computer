import { t, type LocaleId, type MessageKey } from '../i18n';

export type ErrorContext = 'networkPolicy' | 'uninstall' | 'connection' | 'setup';

export interface FormatUserErrorOptions {
  /** Context-specific plain-language fallback summary when the raw error doesn't match a known pattern */
  fallbackMessage?: string;
  /** Optional locale override (defaults to active i18n locale) */
  locale?: LocaleId;
  /** Optional domain context to refine generic error mapping */
  context?: ErrorContext;
}

export interface FormattedUserError {
  /** Plain-language summary suitable for primary alert text */
  summary: string;
  /** Actionable plain-language recovery guidance */
  hint: string;
  /** Combined plain-language message for compact single-block error views */
  message: string;
  /** Verbatim raw error string preserved for collapsible Technical details */
  technicalDetail: string | null;
}

interface ErrorPatternRule {
  test: (raw: string) => boolean;
  titleKey: MessageKey;
  hintKey: MessageKey;
}

const ERROR_PATTERN_RULES: readonly ErrorPatternRule[] = [
  {
    test: (raw) =>
      /\b(?:ECONNREFUSED|ERR_CONNECTION_REFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ERR_NETWORK)\b/i.test(
        raw,
      ) ||
      /\b(?:failed to fetch|fetch failed|network\s*error|unable to connect|socket hang up)\b/i.test(
        raw,
      ),
    titleKey: 'error.network.title',
    hintKey: 'error.network.hint',
  },
  {
    test: (raw) =>
      /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|AbortError|timed?\s*out)\b/i.test(raw) ||
      /\bHTTP\s*(?:408|504)\b/i.test(raw),
    titleKey: 'error.timeout.title',
    hintKey: 'error.timeout.hint',
  },
  {
    test: (raw) =>
      /\b(?:api[\s_-]*key\s+(?:not\s+valid|is\s+invalid|invalid|expired)|invalid\s+(?:x-)?api[\s_-]*key|incorrect\s+api[\s_-]*key|api_key_invalid)\b/i.test(
        raw,
      ),
    titleKey: 'error.invalidApiKey.title',
    hintKey: 'error.invalidApiKey.hint',
  },
  {
    test: (raw) =>
      /\bHTTP\s*429\b/i.test(raw) ||
      /\b(?:quota\s+exceeded|resource_exhausted|rate[\s_-]*limit(?:ed)?|too\s+many\s+requests|insufficient_quota)\b/i.test(
        raw,
      ),
    titleKey: 'error.quotaExceeded.title',
    hintKey: 'error.quotaExceeded.hint',
  },
  {
    test: (raw) =>
      /\bHTTP\s*(?:401|403)\b/i.test(raw) ||
      /\b(?:unauthorized|forbidden|invalid token|auth(?:entication)? failed)\b/i.test(raw),
    titleKey: 'error.unauthorized.title',
    hintKey: 'error.unauthorized.hint',
  },
  {
    test: (raw) =>
      /\bHTTP\s*404\b/i.test(raw) ||
      /\b(?:ENOENT|not found|no such file or directory)\b/i.test(raw),
    titleKey: 'error.notFound.title',
    hintKey: 'error.notFound.hint',
  },
  {
    test: (raw) =>
      /\b(?:ENOSPC|no space left|disk full|insufficient (?:disk )?space)\b/i.test(raw),
    titleKey: 'error.diskSpace.title',
    hintKey: 'error.diskSpace.hint',
  },
  {
    test: (raw) =>
      /\b(?:EACCES|EPERM|permission denied|operation not permitted)\b/i.test(raw),
    titleKey: 'error.permission.title',
    hintKey: 'error.permission.hint',
  },
  {
    test: (raw) =>
      /\bHTTP\s*5\d{2}\b/i.test(raw) ||
      /\b(?:internal server error|bad gateway|service unavailable)\b/i.test(raw),
    titleKey: 'error.server.title',
    hintKey: 'error.server.hint',
  },
  {
    test: (raw) =>
      /\b(?:apple container|container\s+(?:engine|runtime|cli|daemon)|wsl\s*2?|vm\s+(?:not\s+running|driver\s+not\s+configured)|wayland|docker\s+daemon)\b/i.test(
        raw,
      ),
    titleKey: 'error.runtimeUnavailable.title',
    hintKey: 'error.runtimeUnavailable.hint',
  },
  {
    test: (raw) =>
      /\b(?:iptables|nftables|egress|firewall|network\s+policy)\b/i.test(raw),
    titleKey: 'error.networkPolicy.title',
    hintKey: 'error.networkPolicy.hint',
  },
];

function extractRawError(input: unknown): string {
  if (input === null || input === undefined) return '';
  if (typeof input === 'string') return input.trim();
  if (Array.isArray(input)) {
    return input
      .map((item) => extractRawError(item))
      .filter(Boolean)
      .join('; ');
  }
  if (input instanceof Error) {
    return input.message.trim();
  }
  if (typeof input === 'object') {
    const rec = input as { error?: unknown; message?: unknown; errors?: unknown };
    const fromError = extractRawError(rec.error);
    if (fromError) return fromError;
    const fromErrors = extractRawError(rec.errors);
    if (fromErrors) return fromErrors;
    const fromMessage = extractRawError(rec.message);
    if (fromMessage) return fromMessage;
  }
  return String(input).trim();
}

function joinSummaryAndHint(summary: string, hint: string, locale?: LocaleId): string {
  if (!hint || hint === summary) return summary;
  const trimmedSummary = summary.trim();
  if (locale === 'zh-Hans') {
    const sep = /[。！？]$/.test(trimmedSummary) ? '' : '。';
    return `${trimmedSummary}${sep}${hint}`;
  }
  const sep = /[.!?]$/.test(trimmedSummary) ? ' ' : '. ';
  return `${trimmedSummary}${sep}${hint}`;
}

/**
 * Maps raw backend, HTTP, and runtime errors into localized plain-language copy
 * while keeping the original diagnostic string available for collapsible disclosure.
 */
export function formatUserError(
  input: unknown,
  options: FormatUserErrorOptions = {},
): FormattedUserError {
  const { fallbackMessage, locale, context } = options;
  const raw = extractRawError(input);

  if (raw) {
    for (const rule of ERROR_PATTERN_RULES) {
      if (rule.test(raw)) {
        const summary = t(rule.titleKey, undefined, locale);
        const hint = t(rule.hintKey, undefined, locale);
        return {
          summary,
          hint,
          message: joinSummaryAndHint(summary, hint, locale),
          technicalDetail: raw,
        };
      }
    }
  }

  if (context === 'networkPolicy') {
    const summary = fallbackMessage?.trim() || t('error.networkPolicy.title', undefined, locale);
    const hint = t('error.networkPolicy.hint', undefined, locale);
    return {
      summary,
      hint,
      message: joinSummaryAndHint(summary, hint, locale),
      technicalDetail: raw || null,
    };
  }

  const summary = fallbackMessage?.trim() || t('error.generic.title', undefined, locale);
  const hint = t('error.generic.hint', undefined, locale);
  return {
    summary,
    hint,
    message: joinSummaryAndHint(summary, hint, locale),
    technicalDetail: raw || null,
  };
}
