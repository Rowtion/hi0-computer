import type { ServerResponse } from 'node:http';

export type ApiErrorCode =
  | 'UPDATE_UNSUPPORTED_RUNTIME'
  | 'UPDATE_NOT_READY'
  | 'UPDATE_APPLY_FAILED'
  | 'UNINSTALL_PLAN_FAILED'
  | 'UNINSTALL_IN_PROGRESS'
  | 'UNINSTALL_CONFIRM_REQUIRED'
  | 'UNINSTALL_PARTIAL_FAILURE'
  | 'UNINSTALL_FAILED'
  | 'INVALID_REQUEST'
  | 'INTERNAL_ERROR';

export interface ApiErrorPayload {
  ok: false;
  errorCode: ApiErrorCode | (string & {});
  error: string;
  retryable: boolean;
  [key: string]: unknown;
}

export interface ApiErrorOptions {
  errorCode: ApiErrorCode | (string & {});
  /** Safe, plain fallback message for legacy API consumers (never raw err.message or stack traces). */
  error: string;
  retryable: boolean;
  /** Underlying error or diagnostic value to log on the server only. */
  cause?: unknown;
  /** Route or operation label for server-side error logs. */
  context?: string;
  /** Optional extra top-level properties to include alongside the structured error fields. */
  extra?: Record<string, unknown>;
}

export type SendJsonFn = (res: ServerResponse, status: number, payload: unknown) => void;

export function buildApiErrorPayload(
  opts: Pick<ApiErrorOptions, 'errorCode' | 'error' | 'retryable' | 'extra'>,
): ApiErrorPayload {
  return {
    ...(opts.extra ?? {}),
    ok: false,
    errorCode: opts.errorCode,
    error: opts.error,
    retryable: opts.retryable,
  };
}

/**
 * Send a structured JSON API error response `{ ok: false, errorCode, error, retryable }`
 * and log full exception details/stack traces on the server without leaking them to clients.
 */
export function sendApiError(
  sendJson: SendJsonFn,
  res: ServerResponse,
  status: number,
  opts: ApiErrorOptions,
): void {
  if (opts.cause !== undefined) {
    const label = opts.context
      ? `[hi0-hub] ${opts.context} (${opts.errorCode})`
      : `[hi0-hub] ${opts.errorCode}`;
    if (opts.cause instanceof Error) {
      console.error(label, opts.cause.stack ?? opts.cause.message);
    } else {
      console.error(label, opts.cause);
    }
  }
  sendJson(res, status, buildApiErrorPayload(opts));
}
