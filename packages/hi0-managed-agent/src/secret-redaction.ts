export const REDACTED_VALUE = '[redacted]';

/**
 * Monotonic version of the regex ruleset in `buildSecretPatterns`.
 * Bump this integer whenever secret-detection patterns are added or tightened so
 * previously persisted SQLite rows with a lower `redaction_version` automatically
 * fall back to full regex scrubbing on read.
 */
export const SECRET_REDACTION_VERSION = 1;

const DEFAULT_PRIVATE_KEY_PLACEHOLDER = '[redacted-private-key]';

export interface RedactSecretTextOptions {
  placeholder?: string;
  privateKeyPlaceholder?: string;
}

export interface RedactStructuredValueOptions {
  /** Maximum recursion depth before stopping (default: Infinity). Depth starts at 0. */
  maxDepth?: number;
  /** Value returned when `depth > maxDepth`. If omitted, returns the value unchanged. */
  depthExceededValue?: unknown;
  /** Maximum number of array elements to retain per array. */
  maxArrayLength?: number;
  /** Maximum number of object entries to retain per object. */
  maxObjectKeys?: number;
  /** Maximum length of scrubbed strings; longer strings are truncated with `...`. */
  maxStringLength?: number;
  /** Object keys matching this regex have their values replaced with `sensitiveKeyPlaceholder`. */
  sensitiveKeyPattern?: RegExp;
  /** Placeholder used when `sensitiveKeyPattern` matches an object key (default: `REDACTED_VALUE`). */
  sensitiveKeyPlaceholder?: string;
  /** Object keys whose direct string values are left untouched (e.g. structural IDs/enums). */
  skipKeys?: ReadonlySet<string>;
  /** Omit object keys whose value is `undefined`. */
  omitUndefinedObjectValues?: boolean;
  /** Coerce non-nullish unknown primitives (e.g. undefined/symbol/bigint/function) via `String(value)`. */
  stringifyUnknownPrimitives?: boolean;
  /** Custom string scrubber callback (defaults to `redactSecretText`). */
  scrubString?: (text: string) => string;
}

export interface MaskSecretTokenOptions {
  /** Number of leading characters to reveal for normal-length tokens (default: 4). */
  prefixLength?: number;
  /** Number of trailing characters to reveal for normal-length tokens (default: 4). */
  suffixLength?: number;
  /** Minimum length required to show prefix + mask + suffix (default: 11). */
  minRevealLength?: number;
  /** Mask separator placed between prefix and suffix (default: '••••'). */
  mask?: string;
  /** Whether to trim leading/trailing whitespace before masking (default: true). */
  trim?: boolean;
  /** Value returned when the input is nullish or empty (after optional trim). */
  emptyValue?: string;
  /**
   * Output for non-empty tokens shorter than `minRevealLength`.
   * May be a static string or a callback receiving the normalized token.
   * Defaults to `'••••••••'`.
   */
  shortFallback?: string | ((token: string) => string);
}

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeReplacement(value: string): string {
  return value.replace(/\$/g, '$$$$');
}

function buildAlreadyRedactedAlternation(placeholder: string, prefixOnly = false): string {
  const base = prefixOnly ? ['\\[redacted', '\\[REDACTED'] : ['\\[redacted\\]', '\\[REDACTED\\]'];
  if (placeholder !== REDACTED_VALUE && placeholder !== '[REDACTED]' && placeholder.length > 0) {
    base.push(escapeRegExp(placeholder));
  }
  return base.join('|');
}

type SecretPatternRule = {
  pattern: RegExp;
  replace: string;
};

function buildSecretPatterns(
  placeholder: string,
  privateKeyPlaceholder: string,
): ReadonlyArray<SecretPatternRule> {
  const safePlaceholder = escapeReplacement(placeholder);
  const safePrivateKeyPlaceholder = escapeReplacement(privateKeyPlaceholder);
  const exactSkip = buildAlreadyRedactedAlternation(placeholder, false);
  const prefixSkip = buildAlreadyRedactedAlternation(placeholder, true);

  return [
    // 1. PEM private key blocks
    { pattern: PRIVATE_KEY_BLOCK_RE, replace: safePrivateKeyPlaceholder },
    // 2. HTTP Authorization headers (Bearer, Basic, Token) & standalone Bearer tokens
    {
      pattern: new RegExp(
        `(\\bAuthorization\\s*[: ]\\s*(?:Bearer|Basic|Token)\\s+)(?!${exactSkip})([^\\s'"\`]+)`,
        'gi',
      ),
      replace: `$1${safePlaceholder}`,
    },
    {
      pattern: new RegExp(
        `(\\bBearer\\s+)(?!${exactSkip})([A-Za-z0-9._~+/=-]{12,})`,
        'gi',
      ),
      replace: `$1${safePlaceholder}`,
    },
    // 3. Raw 3-part JWT tokens (even without Authorization/Bearer prefix)
    {
      pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      replace: safePlaceholder,
    },
    // 4. OpenAI / Anthropic / OpenRouter / Stripe / service-account secret keys
    {
      pattern: /\bsk-(?:proj-|ant-api\d+-|ant-|or-v1-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
      replace: safePlaceholder,
    },
    // 5. Vercel AI Gateway / SDK tokens
    {
      pattern: /\bvck_[A-Za-z0-9_-]{16,}\b/g,
      replace: safePlaceholder,
    },
    // 6. GitHub classic, OAuth, & fine-grained personal access tokens
    {
      pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      replace: safePlaceholder,
    },
    // 7. Google API keys
    {
      pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
      replace: safePlaceholder,
    },
    // 8. Slack bot, user, & Socket Mode app-level tokens (xoxb-, xapp-, etc.)
    {
      pattern: /\b(?:xox[baprs]|xapp)-[0-9A-Za-z-]{10,}\b/g,
      replace: safePlaceholder,
    },
    // 9. Telegram BotFather tokens (in api.telegram.org/bot<token> URLs and standalone <botId>:<secret>)
    {
      pattern: new RegExp(
        `(api\\.telegram\\.org\\/(?:file\\/)?bot)(?!${exactSkip})(\\d{5,16}:[A-Za-z0-9_-]{20,})`,
        'gi',
      ),
      replace: `$1${safePlaceholder}`,
    },
    {
      pattern: /\b\d{5,16}:AA[A-Za-z0-9_-]{22,}\b/g,
      replace: safePlaceholder,
    },
    {
      pattern: /\b\d{7,16}:[A-Za-z0-9_-]{32,}\b/g,
      replace: safePlaceholder,
    },
    // 10. AWS permanent (AKIA) & temporary STS (ASIA) access key IDs
    {
      pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
      replace: safePlaceholder,
    },
    // 11. Basic auth credentials embedded in URLs (https://user:pass@host)
    {
      pattern: new RegExp(
        `(https?:\\/\\/[^:\\s/@]+:)(?!${exactSkip})([^@\\s/]{4,})(@)`,
        'gi',
      ),
      replace: `$1${safePlaceholder}$3`,
    },
    // 12. CLI secret flags (--password, --token, --api-key, --secret, --access-token)
    {
      pattern: new RegExp(
        `(--(?:password|passwd|token|api[_-]?key|secret|access[_-]?token)(?:=|\\s+))(["']?)(?!${exactSkip})([^\\s"']{4,})\\2`,
        'gi',
      ),
      replace: `$1${safePlaceholder}`,
    },
    // 13. High-confidence env & generic CLI/config secret assignments
    {
      pattern: new RegExp(
        `(\\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GITHUB_TOKEN|GH_TOKEN|SLACK_BOT_TOKEN|SLACK_APP_TOKEN|TELEGRAM_BOT_TOKEN|HI0_VAULT_MASTER_KEY|AWS_SECRET_ACCESS_KEY|STRIPE_SECRET_KEY|PGPASSWORD|MYSQL_PWD|REDIS_PASSWORD|SECRET_KEY|API_SECRET|ACCESS_TOKEN|PRIVATE_KEY|DB_PASSWORD)\\s*=\\s*['"]?)(?!${prefixSkip})([^\\s'"\`\\r\\n]{6,})`,
        'g',
      ),
      replace: `$1${safePlaceholder}`,
    },
    {
      pattern: new RegExp(
        `(\\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|session[_-]?token|viewer[_-]?token|control[_-]?token)(?:["']?)\\s*[=:]\\s*['"]?)(?!${prefixSkip})([^\\s'"\`&,;}\\r\\n]{6,})`,
        'gi',
      ),
      replace: `$1${safePlaceholder}`,
    },
    {
      pattern: new RegExp(
        `(\\b[A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?KEY|SECRET(?:_?KEY)?|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY)[A-Z0-9_]*(?:["']?)\\s*[:=]\\s*['"]?)(?!${prefixSkip})([^\\s'"\`&,;}\\r\\n]{6,})`,
        'gi',
      ),
      replace: `$1${safePlaceholder}`,
    },
    // 14. Hub session cookies (hi0_session=...) and standalone Google OAuth tokens (ya29.*, 1//*)
    {
      pattern: new RegExp(
        `(\\bhi0_session=)(?!${prefixSkip})([^\\s;,"']{8,})`,
        'gi',
      ),
      replace: `$1${safePlaceholder}`,
    },
    {
      pattern: /\b(?:ya29\.[A-Za-z0-9._-]{16,}|1\/\/[A-Za-z0-9._-]{24,})/g,
      replace: safePlaceholder,
    },
  ];
}

const PATTERN_CACHE = new Map<string, ReadonlyArray<SecretPatternRule>>();

function getSecretPatterns(
  placeholder: string,
  privateKeyPlaceholder: string,
): ReadonlyArray<SecretPatternRule> {
  const cacheKey = `${placeholder}\0${privateKeyPlaceholder}`;
  let patterns = PATTERN_CACHE.get(cacheKey);
  if (!patterns) {
    patterns = buildSecretPatterns(placeholder, privateKeyPlaceholder);
    if (PATTERN_CACHE.size < 32) {
      PATTERN_CACHE.set(cacheKey, patterns);
    }
  }
  return patterns;
}

const MIN_SECRET_MATCH_LENGTH = 12;

/**
 * Fast-path pre-filter covering required markers of every rule in `buildSecretPatterns`.
 * Plain text without any candidate marker skips iterating through all 20 global regexes.
 */
const SECRET_CANDIDATE_PREFILTER_RE =
  /-----BEGIN |authorization|bearer|eyJ|sk-|vck_|gh[pousr]_|github_pat_|AIza|xox[baprs]-|xapp-|api\.telegram\.org\/|\d{5,}:|AKIA|ASIA|https?:\/\/|hi0_session=|ya29\.|1\/\/|(?:api[_-]?key|access[_-]?key|private[_-]?key|hi0_vault_master_key|secret|token|password|passwd|mysql_pwd)/i;

/**
 * Redacts high-confidence secrets (PEM private keys, API keys, OAuth/JWT/Slack/Telegram/AWS
 * tokens, URL credentials, CLI flags, and env/config secret assignments) from free-form text.
 * Preserves idempotency across repeated calls.
 */
export function redactSecretText(text: string, options?: RedactSecretTextOptions): string {
  if (!text || text.length < MIN_SECRET_MATCH_LENGTH || !SECRET_CANDIDATE_PREFILTER_RE.test(text)) {
    return text;
  }
  const placeholder = options?.placeholder ?? REDACTED_VALUE;
  const privateKeyPlaceholder = options?.privateKeyPlaceholder ?? DEFAULT_PRIVATE_KEY_PLACEHOLDER;
  const patterns = getSecretPatterns(placeholder, privateKeyPlaceholder);
  let out = text;
  for (const { pattern, replace } of patterns) {
    out = out.replace(pattern, replace);
  }
  return out;
}

/**
 * Redacts common secret shapes (PEM keys, env assignments, CLI flags, URL credentials,
 * Bearer headers, and well-known API/JWT/cloud/chat token formats) before text enters
 * live context snapshots, previews, or untrusted tool outputs.
 */
export function redactSecrets(text: string): string {
  return redactSecretText(text, {
    placeholder: '[REDACTED]',
    privateKeyPlaceholder: '[REDACTED]',
  });
}

/**
 * Recursively scrubs secrets from arbitrary structured values (strings, arrays, plain objects)
 * with configurable depth limits, overflow behavior, collection caps, string truncation,
 * sensitive key-name masking, structural key skipping, and custom string scrubbing.
 */
export function redactStructuredValue<T = unknown>(
  value: T,
  options?: RedactStructuredValueOptions,
): T {
  const maxDepth = options?.maxDepth ?? Number.POSITIVE_INFINITY;
  const hasDepthExceededValue = options !== undefined && 'depthExceededValue' in options;
  const depthExceededValue = options?.depthExceededValue;
  const maxArrayLength = options?.maxArrayLength;
  const maxObjectKeys = options?.maxObjectKeys;
  const maxStringLength = options?.maxStringLength;
  const sensitiveKeyPattern = options?.sensitiveKeyPattern;
  const sensitiveKeyPlaceholder = options?.sensitiveKeyPlaceholder ?? REDACTED_VALUE;
  const skipKeys = options?.skipKeys;
  const omitUndefinedObjectValues = options?.omitUndefinedObjectValues ?? false;
  const stringifyUnknownPrimitives = options?.stringifyUnknownPrimitives ?? false;
  const scrubString = options?.scrubString ?? redactSecretText;

  function walk(val: unknown, depth: number, parentKey?: string): unknown {
    if (depth > maxDepth) {
      return hasDepthExceededValue ? depthExceededValue : val;
    }
    if (typeof val === 'string') {
      if (parentKey && skipKeys?.has(parentKey)) {
        return val;
      }
      const scrubbed = scrubString(val);
      if (maxStringLength !== undefined && scrubbed.length > maxStringLength) {
        return maxStringLength > 3
          ? `${scrubbed.slice(0, maxStringLength - 3)}...`
          : scrubbed.slice(0, maxStringLength);
      }
      return scrubbed;
    }
    if (val === null || typeof val === 'number' || typeof val === 'boolean') {
      return val;
    }
    if (val === undefined) {
      return stringifyUnknownPrimitives ? String(val) : val;
    }
    if (Array.isArray(val)) {
      const items = maxArrayLength !== undefined ? val.slice(0, maxArrayLength) : val;
      return items.map((item) => walk(item, depth + 1, undefined));
    }
    if (typeof val === 'object') {
      const entries = Object.entries(val as Record<string, unknown>);
      const limited = maxObjectKeys !== undefined ? entries.slice(0, maxObjectKeys) : entries;
      const out: Record<string, unknown> = {};
      for (const [k, v] of limited) {
        if (omitUndefinedObjectValues && v === undefined) continue;
        if (sensitiveKeyPattern) {
          sensitiveKeyPattern.lastIndex = 0;
          if (sensitiveKeyPattern.test(k)) {
            out[k] = sensitiveKeyPlaceholder;
            continue;
          }
        }
        out[k] = walk(v, depth + 1, k);
      }
      return out;
    }
    return stringifyUnknownPrimitives ? String(val) : val;
  }

  return walk(value, 0, undefined) as T;
}

/**
 * Masks a credential or token string for safe operator display, revealing only a short
 * prefix and suffix around a mask separator.
 */
export function maskSecretToken(
  token: string | undefined | null,
  options?: MaskSecretTokenOptions,
): string | undefined {
  const shouldTrim = options?.trim ?? true;
  if (typeof token !== 'string') {
    return options?.emptyValue;
  }
  const normalized = shouldTrim ? token.trim() : token;
  if (!normalized) {
    return options?.emptyValue;
  }
  const minRevealLength = options?.minRevealLength ?? 11;
  if (normalized.length < minRevealLength) {
    const fallback = options?.shortFallback ?? '••••••••';
    return typeof fallback === 'function' ? fallback(normalized) : fallback;
  }
  const prefixLength = options?.prefixLength ?? 4;
  const suffixLength = options?.suffixLength ?? 4;
  const mask = options?.mask ?? '••••';
  const prefix = prefixLength > 0 ? normalized.slice(0, prefixLength) : '';
  const suffix = suffixLength > 0 ? normalized.slice(-suffixLength) : '';
  return `${prefix}${mask}${suffix}`;
}
