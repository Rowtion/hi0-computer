import type { ShadowWorkerDigest } from './shadow-compositor-protocol.js';

/**
 * Coordinates commit-generation caching, in-flight RPC coalescing, and
 * single-shot legacy `refreshDigest` deduplication for `ShadowCompositor`.
 */
export class DesktopFrameDigestCoordinator {
  private cache: ShadowWorkerDigest | null = null;
  private generation = 0;
  private inFlight: { generation: number; promise: Promise<ShadowWorkerDigest | null> } | null = null;
  private refreshRequestedGen: number | null = null;

  getCached(commitSeq: number): ShadowWorkerDigest | null {
    const cached = this.cache;
    if (!cached || cached.commitSeq !== commitSeq) return null;
    return { commitSeq: cached.commitSeq, hash: cached.hash };
  }

  set(digest: ShadowWorkerDigest): void {
    this.cache = { commitSeq: digest.commitSeq, hash: digest.hash };
    this.refreshRequestedGen = null;
  }

  acceptPush(digest: ShadowWorkerDigest, currentCommitSeq: number): void {
    this.refreshRequestedGen = null;
    if (digest.commitSeq >= currentCommitSeq) {
      this.cache = { commitSeq: digest.commitSeq, hash: digest.hash };
    }
  }

  invalidate(clearInFlight = false): void {
    this.cache = null;
    this.generation += 1;
    this.refreshRequestedGen = null;
    if (clearInFlight) {
      this.inFlight = null;
    }
  }

  /**
   * Returns true once per generation when no async RPC or prior refresh is
   * already in flight for the current commit generation.
   */
  tryMarkRefreshRequested(): boolean {
    if (
      this.refreshRequestedGen === this.generation ||
      this.inFlight?.generation === this.generation
    ) {
      return false;
    }
    this.refreshRequestedGen = this.generation;
    return true;
  }

  /**
   * Returns a matching cached digest or coalesces concurrent callers onto one
   * worker RPC for the current commit generation.
   */
  async getOrFetch(
    currentCommitSeq: () => number,
    advanceCommitSeq: (seq: number) => void,
    fetchRpc: () => Promise<ShadowWorkerDigest | null>,
  ): Promise<ShadowWorkerDigest | null> {
    const cached = this.getCached(currentCommitSeq());
    if (cached) return cached;

    const gen = this.generation;
    if (this.inFlight?.generation === gen) {
      const shared = await this.inFlight.promise;
      return shared ? { commitSeq: shared.commitSeq, hash: shared.hash } : null;
    }

    const rpcPromise = fetchRpc()
      .then((digest) => {
        if (!digest) return null;
        if (digest.commitSeq > currentCommitSeq()) {
          advanceCommitSeq(digest.commitSeq);
        }
        if (this.generation === gen && digest.commitSeq >= currentCommitSeq()) {
          this.cache = { commitSeq: digest.commitSeq, hash: digest.hash };
          this.refreshRequestedGen = null;
        }
        return { commitSeq: digest.commitSeq, hash: digest.hash };
      })
      .finally(() => {
        if (this.inFlight?.promise === rpcPromise) {
          this.inFlight = null;
        }
      });

    this.inFlight = { generation: gen, promise: rpcPromise };
    const result = await rpcPromise;
    return result ? { commitSeq: result.commitSeq, hash: result.hash } : null;
  }
}
