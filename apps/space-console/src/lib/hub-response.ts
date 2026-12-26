import { tSettings, type LocaleId, type MessageKey, type SettingsScopedMessageKey } from '../i18n';

export interface HubApiError {
  status: number;
  errorCode: string;
  retryable: boolean;
  /** Server fallback or HTTP diagnostic detail for expandable technical view only. */
  detail?: string;
}

export type SafeHubJsonResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; error: HubApiError };

const ERROR_CODE_TO_KEY: Record<string, MessageKey> = {
  HUB_UNAVAILABLE: 'errors.api.hubUnavailable',
  NETWORK_ERROR: 'errors.api.networkError',
  INVALID_RESPONSE: 'errors.api.invalidResponse',
  UPDATE_UNSUPPORTED_RUNTIME: 'errors.api.updateUnsupportedRuntime',
  UPDATE_NOT_READY: 'errors.api.updateNotReady',
  UPDATE_APPLY_FAILED: 'errors.api.updateApplyFailed',
  UNINSTALL_PLAN_FAILED: 'errors.api.uninstallPlanFailed',
  UNINSTALL_IN_PROGRESS: 'errors.api.uninstallInProgress',
  UNINSTALL_CONFIRM_REQUIRED: 'errors.api.uninstallConfirmRequired',
  UNINSTALL_PARTIAL_FAILURE: 'errors.api.uninstallPartialFailure',
  UNINSTALL_FAILED: 'errors.api.uninstallFailed',
};

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

function defaultErrorCodeForStatus(status: number): string {
  if (status === 0 || status >= 500) return 'HUB_UNAVAILABLE';
  return 'INVALID_RESPONSE';
}

function defaultRetryableForStatus(status: number): boolean {
  return status === 0 || status === 409 || status === 429 || status >= 500;
}

/**
 * Safely parse a Hub HTTP JSON response without throwing SyntaxError on HTML
 * error pages (e.g. 502 Bad Gateway) or malformed bodies, and extract
 * structured `{ errorCode, retryable }` metadata when present.
 */
export async function parseHubJsonResponse<T>(res: Response): Promise<SafeHubJsonResult<T>> {
  const status = res.status;
  const contentType = res.headers.get('content-type');
  let rawText = '';
  try {
    rawText = await res.text();
  } catch (err) {
    return {
      ok: false,
      error: {
        status,
        errorCode: 'NETWORK_ERROR',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      },
    };
  }

  const trimmed = rawText.trim();
  const hasJsonHeader = isJsonContentType(contentType);
  let parsed: unknown = null;

  if (trimmed.length > 0 && (hasJsonHeader || trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        error: {
          status,
          errorCode: defaultErrorCodeForStatus(status),
          retryable: defaultRetryableForStatus(status),
          detail: `HTTP ${status} (${contentType || 'malformed JSON'})`,
        },
      };
    }
  } else {
    return {
      ok: false,
      error: {
        status,
        errorCode: defaultErrorCodeForStatus(status),
        retryable: defaultRetryableForStatus(status),
        detail: `HTTP ${status} (${contentType || 'non-JSON response'})`,
      },
    };
  }

  const record =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;

  if (!res.ok || record?.ok === false) {
    const errorCode =
      typeof record?.errorCode === 'string' && record.errorCode.trim().length > 0
        ? record.errorCode.trim()
        : defaultErrorCodeForStatus(status);
    const retryable =
      typeof record?.retryable === 'boolean'
        ? record.retryable
        : defaultRetryableForStatus(status);
    const serverMsg =
      typeof record?.error === 'string' && record.error.trim().length > 0
        ? record.error.trim()
        : undefined;
    const detail = serverMsg ? `HTTP ${status} [${errorCode}]: ${serverMsg}` : `HTTP ${status} [${errorCode}]`;
    return {
      ok: false,
      error: {
        status,
        errorCode,
        retryable,
        detail,
      },
    };
  }

  return { ok: true, status, data: parsed as T };
}

export function normalizeHubNetworkError(err: unknown): HubApiError {
  const detail =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : typeof err === 'string'
        ? err
        : String(err ?? 'Unknown network error');
  return {
    status: 0,
    errorCode: 'NETWORK_ERROR',
    retryable: true,
    detail,
  };
}

/**
 * Resolve a structured Hub API error to a localized user-facing message.
 * Never returns raw server exception text or SyntaxError messages.
 */
export function resolveHubErrorMessage(
  error: HubApiError,
  fallbackKey: SettingsScopedMessageKey,
  localeOverride?: LocaleId,
): string {
  const mappedKey = ERROR_CODE_TO_KEY[error.errorCode];
  return tSettings(mappedKey ?? fallbackKey, undefined, localeOverride);
}
