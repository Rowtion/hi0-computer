export interface FormatBytesOptions {
  /**
   * Fallback string returned when `bytes` is non-finite or below the minimum valid bound.
   * Pass `null` to skip the fallback guard and format raw values directly.
   * Defaults to `'0 B'`.
   */
  invalidFallback?: string | null;
  /**
   * When `true` (default), `bytes <= 0` returns `invalidFallback`.
   * When `false`, only `bytes < 0` (and non-finite values) return `invalidFallback`.
   */
  treatZeroAsInvalid?: boolean;
  /** Unit label for values below 1 KB. Defaults to `'B'`. */
  byteUnit?: string;
  /** Highest unit tier to scale up to. Defaults to `'GB'`. */
  maxUnit?: 'MB' | 'GB';
  /** Omit trailing `.0` when a scaled KB/MB/GB value is an exact integer. Defaults to `false`. */
  elideWholeDecimals?: boolean;
  /** Decimal places for KB values. Defaults to `1`. */
  kbDecimals?: number;
  /** Optional KB threshold at or above which KB values format with 0 decimal places. */
  kbZeroDecimalsAt?: number;
  /** Decimal places for MB values. Defaults to `1`. */
  mbDecimals?: number;
  /** Decimal places for GB values. Defaults to `2`. */
  gbDecimals?: number;
}

function formatScaledValue(value: number, decimals: number, elideWholeDecimals: boolean): string {
  if (elideWholeDecimals && Number.isInteger(value)) {
    return String(value);
  }
  return value.toFixed(decimals);
}

/**
 * Formats a byte count into a human-readable string (`B`/`bytes`, `KB`, `MB`, `GB`).
 *
 * Defaults match storage-size formatting (`'0 B'` fallback for `<= 0` or non-finite values,
 * `B`, `KB` (1 decimal), `MB` (1 decimal), and `GB` (2 decimals)).
 */
export function formatBytes(bytes: number, options: FormatBytesOptions = {}): string {
  const {
    invalidFallback = '0 B',
    treatZeroAsInvalid = true,
    byteUnit = 'B',
    maxUnit = 'GB',
    elideWholeDecimals = false,
    kbDecimals = 1,
    kbZeroDecimalsAt,
    mbDecimals = 1,
    gbDecimals = 2,
  } = options;

  if (invalidFallback !== null) {
    if (!Number.isFinite(bytes) || (treatZeroAsInvalid ? bytes <= 0 : bytes < 0)) {
      return invalidFallback;
    }
  }

  if (!(bytes >= 1024)) {
    return `${bytes} ${byteUnit}`;
  }

  const kb = bytes / 1024;
  if (kb < 1024) {
    const decimals = kbZeroDecimalsAt !== undefined && kb >= kbZeroDecimalsAt ? 0 : kbDecimals;
    return `${formatScaledValue(kb, decimals, elideWholeDecimals)} KB`;
  }

  const mb = kb / 1024;
  if (maxUnit === 'MB' || mb < 1024) {
    return `${formatScaledValue(mb, mbDecimals, elideWholeDecimals)} MB`;
  }

  return `${formatScaledValue(mb / 1024, gbDecimals, elideWholeDecimals)} GB`;
}

/**
 * Formats a transfer rate in bytes per second into `MB/s` or `KB/s`.
 * Returns an empty string for non-finite or non-positive values.
 */
export function formatTransferSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  const mbps = bps / (1024 * 1024);
  if (mbps >= 1) return `${mbps.toFixed(1)} MB/s`;
  return `${Math.round(bps / 1024)} KB/s`;
}
