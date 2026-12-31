export interface DnsLookupAnswer {
  address: string;
  family: number;
}

export type DnsLookupFn = (host: string) => Promise<Array<DnsLookupAnswer>>;

export const DEFAULT_DNS_TIMEOUT_MS = 5_000;
export const DEFAULT_DNS_MAX_CONCURRENCY = 2;
export const MAX_DNS_CONCURRENCY = 3; // Strictly below libuv's default 4-thread pool
export const DEFAULT_DNS_MAX_QUEUE_SIZE = 64;
export const DEFAULT_DNS_CACHE_TTL_MS = 15_000;
export const DEFAULT_DNS_CACHE_MAX_ENTRIES = 512;

export interface BoundedDnsResolverOptions {
  maxConcurrency?: number;
  maxQueueSize?: number;
  timeoutMs?: number;
  /** Positive DNS cache TTL in milliseconds (default 15_000ms; 0 disables caching). */
  dnsCacheTtlMs?: number;
  /** Maximum number of positive DNS cache entries (default 512; 0 disables caching). */
  dnsCacheMaxEntries?: number;
  /** Optional clock provider for deterministic unit tests. */
  nowImpl?: () => number;
}

function normalizePositiveMs(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return fallback;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

function normalizeDnsConcurrency(value: number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.max(1, Math.min(MAX_DNS_CONCURRENCY, Math.floor(value)));
  }
  return DEFAULT_DNS_MAX_CONCURRENCY;
}

interface DnsQueueWaiter {
  resolve: () => void;
  cancelled: boolean;
}

interface InFlightDnsEntry {
  promise: Promise<Array<DnsLookupAnswer>>;
}

interface CachedDnsEntry {
  answers: ReadonlyArray<DnsLookupAnswer>;
  cachedAt: number;
  expiresAt: number;
}

function cloneAnswers(answers: ReadonlyArray<DnsLookupAnswer>): Array<DnsLookupAnswer> {
  return answers.map((a) => ({ address: a.address, family: a.family }));
}

/**
 * Bounds OS `getaddrinfo` (`dns.promises.lookup`) concurrency below libuv's
 * 4-thread pool, maintains a bounded short-TTL LRU positive cache for validated
 * answers, deduplicates concurrent lookups for the same canonical host
 * (single-flight), bounds the wait queue, and enforces a per-lookup deadline.
 */
export class BoundedDnsResolver {
  private readonly maxConcurrency: number;
  private readonly maxQueueSize: number;
  private readonly defaultTimeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly cacheMaxEntries: number;
  private nowImpl: () => number;
  private activeCount = 0;
  private readonly waitQueue: DnsQueueWaiter[] = [];
  private readonly inFlight = new Map<string, InFlightDnsEntry>();
  private readonly cache = new Map<string, CachedDnsEntry>();

  constructor(options?: BoundedDnsResolverOptions) {
    this.maxConcurrency = normalizeDnsConcurrency(options?.maxConcurrency);
    this.maxQueueSize = normalizeNonNegativeInt(options?.maxQueueSize, DEFAULT_DNS_MAX_QUEUE_SIZE);
    this.defaultTimeoutMs = normalizePositiveMs(options?.timeoutMs, DEFAULT_DNS_TIMEOUT_MS);
    this.cacheTtlMs = normalizeNonNegativeInt(options?.dnsCacheTtlMs, DEFAULT_DNS_CACHE_TTL_MS);
    this.cacheMaxEntries = normalizeNonNegativeInt(
      options?.dnsCacheMaxEntries,
      DEFAULT_DNS_CACHE_MAX_ENTRIES,
    );
    this.nowImpl = options?.nowImpl ?? (() => Date.now());
  }

  /**
   * Look up a canonical hostname in the positive cache. Purges expired entries on
   * read and refreshes LRU recency on hit. Never acquires a concurrency permit.
   */
  getCached(host: string): Array<DnsLookupAnswer> | null {
    if (this.cacheTtlMs <= 0 || this.cacheMaxEntries <= 0) {
      return null;
    }
    const entry = this.cache.get(host);
    if (!entry) {
      return null;
    }
    const now = this.nowImpl();
    if (now < entry.cachedAt || now >= entry.expiresAt) {
      this.cache.delete(host);
      return null;
    }
    // Refresh LRU order (oldest entry stays at the front of Map iteration order)
    this.cache.delete(host);
    this.cache.set(host, entry);
    return cloneAnswers(entry.answers);
  }

  /**
   * Store a validated, non-empty positive answer list in the LRU cache.
   * Callers MUST validate every answer with `classifyResolvedAddress` before calling.
   */
  setCached(host: string, answers: ReadonlyArray<DnsLookupAnswer>): void {
    if (this.cacheTtlMs <= 0 || this.cacheMaxEntries <= 0 || answers.length === 0) {
      return;
    }
    const now = this.nowImpl();
    if (this.cache.has(host)) {
      this.cache.delete(host);
    }
    while (this.cache.size >= this.cacheMaxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(host, {
      answers: cloneAnswers(answers),
      cachedAt: now,
      expiresAt: now + this.cacheTtlMs,
    });
  }

  evict(host: string): boolean {
    return this.cache.delete(host);
  }

  clearCache(): void {
    this.cache.clear();
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  /** @internal Test helper to inject or reset the cache clock. */
  setNowImplForTest(nowImpl?: () => number): void {
    this.nowImpl = nowImpl ?? (() => Date.now());
  }

  private releasePermit(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    while (this.waitQueue.length > 0 && this.activeCount < this.maxConcurrency) {
      const next = this.waitQueue.shift()!;
      if (next.cancelled) continue;
      this.activeCount += 1;
      next.resolve();
      return;
    }
  }

  private runWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    host: string,
    onTimeout?: () => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        onTimeout?.();
        reject(new Error(`DNS lookup timed out for ${host} after ${timeoutMs}ms`));
      }, timeoutMs);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  resolve(
    host: string,
    lookupFn: DnsLookupFn,
    timeoutMs?: number,
    options?: { bypassCache?: boolean },
  ): Promise<Array<DnsLookupAnswer>> {
    if (!options?.bypassCache) {
      const cached = this.getCached(host);
      if (cached !== null) {
        return Promise.resolve(cached);
      }
    }

    const effectiveTimeoutMs = normalizePositiveMs(timeoutMs, this.defaultTimeoutMs);
    const existing = this.inFlight.get(host);
    if (existing) {
      return this.runWithTimeout(existing.promise, effectiveTimeoutMs, host);
    }

    const executeSingleFlight = (): Promise<Array<DnsLookupAnswer>> =>
      new Promise<Array<DnsLookupAnswer>>((resolve, reject) => {
        let settled = false;
        let waiter: DnsQueueWaiter | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finishResolve = (value: Array<DnsLookupAnswer>) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (this.inFlight.get(host)?.promise === singleFlightPromise) {
            this.inFlight.delete(host);
          }
          resolve(value);
        };

        const finishReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (this.inFlight.get(host)?.promise === singleFlightPromise) {
            this.inFlight.delete(host);
          }
          reject(err);
        };

        const startLookup = () => {
          if (settled) {
            this.releasePermit();
            return;
          }
          let lookupPromise: Promise<Array<DnsLookupAnswer>>;
          try {
            lookupPromise = Promise.resolve(lookupFn(host));
          } catch (err) {
            this.releasePermit();
            finishReject(err);
            return;
          }
          lookupPromise.then(
            (answers) => {
              this.releasePermit();
              finishResolve(answers);
            },
            (err) => {
              this.releasePermit();
              finishReject(err);
            },
          );
        };

        timer = setTimeout(() => {
          if (waiter) {
            waiter.cancelled = true;
            const idx = this.waitQueue.indexOf(waiter);
            if (idx >= 0) {
              this.waitQueue.splice(idx, 1);
            }
          }
          finishReject(new Error(`DNS lookup timed out for ${host} after ${effectiveTimeoutMs}ms`));
        }, effectiveTimeoutMs);

        if (this.activeCount < this.maxConcurrency) {
          this.activeCount += 1;
          startLookup();
        } else if (this.waitQueue.length >= this.maxQueueSize) {
          finishReject(new Error(`DNS lookup queue exhausted for ${host}`));
        } else {
          waiter = {
            cancelled: false,
            resolve: startLookup,
          };
          this.waitQueue.push(waiter);
        }
      });

    const singleFlightPromise = executeSingleFlight();
    // Prevent unhandled rejections if all callers time out before the shared promise settles
    singleFlightPromise.catch(() => {});
    this.inFlight.set(host, { promise: singleFlightPromise });
    return singleFlightPromise;
  }
}
