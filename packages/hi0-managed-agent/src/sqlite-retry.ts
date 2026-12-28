const SQLITE_BUSY_PRIMARY_CODE = 5;
const SQLITE_IOERR_PRIMARY_CODE = 10;
const TRANSIENT_BACKOFF_BASE_MS = 50;
const TRANSIENT_BACKOFF_MAX_MS = 5000;

export const QUEUE_WRITE_MAX_TRANSIENT_RETRIES = 5;
export const FLUSH_MAX_TRANSIENT_RETRIES = 8;

const TRANSIENT_SQLITE_ERROR_RE =
  /SQLITE_BUSY|SQLITE_IOERR|database(?: table)? is locked|disk I\/O error/i;

export function isTransientSqliteError(err: unknown): boolean {
  if (typeof err === 'string') {
    return TRANSIENT_SQLITE_ERROR_RE.test(err);
  }
  if (!err || typeof err !== 'object') return false;
  const record = err as {
    errcode?: unknown;
    code?: unknown;
    errstr?: unknown;
    message?: unknown;
  };
  if (typeof record.errcode === 'number') {
    const primary = record.errcode & 0xff;
    if (primary === SQLITE_BUSY_PRIMARY_CODE || primary === SQLITE_IOERR_PRIMARY_CODE) {
      return true;
    }
  }
  for (const field of [record.code, record.errstr, record.message]) {
    if (typeof field === 'string' && TRANSIENT_SQLITE_ERROR_RE.test(field)) {
      return true;
    }
  }
  return false;
}

export function computeTransientBackoffMs(attempt: number): number {
  const exponent = Math.max(0, Math.min(attempt, 7));
  return Math.min(TRANSIENT_BACKOFF_MAX_MS, TRANSIENT_BACKOFF_BASE_MS * 2 ** exponent);
}
