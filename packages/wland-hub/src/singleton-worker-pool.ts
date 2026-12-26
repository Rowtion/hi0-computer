import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker, type TransferListItem } from 'node:worker_threads';

export interface WorkerReplyBase {
  id: number;
  ok: boolean;
  error?: string;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_JOB_TIMEOUT_MS = 15_000;

export interface SingletonWorkerPoolOptions<TReply extends WorkerReplyBase, TResult> {
  label: string;
  scriptName: string;
  idleTimeoutMs?: number;
  jobTimeoutMs?: number;
  workerUrl?: URL;
  createWorker?: (workerUrl: URL) => Worker;
  parseReply: (msg: TReply) => TResult | null;
}

export interface SingletonWorkerPool<TResult> {
  run: (
    buildMessage: (id: number) => { message: unknown; transferList?: TransferListItem[] },
  ) => Promise<TResult>;
  shutdown: () => void;
}

export function copyToTransferableBuffer(src: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(src.byteLength);
  copy.set(src);
  return copy.buffer;
}

export function resolveHubWorkerUrl(scriptName: string, overrideUrl?: URL): URL | null {
  if (overrideUrl) {
    return overrideUrl;
  }
  try {
    const sibling = new URL(`./${scriptName}`, import.meta.url);
    if (existsSync(fileURLToPath(sibling))) {
      return sibling;
    }
    const compiled = new URL(`../dist/${scriptName}`, import.meta.url);
    if (existsSync(fileURLToPath(compiled))) {
      return compiled;
    }
  } catch {
    // Ignore non-file URLs
  }
  return null;
}

export function createSingletonWorkerPool<TReply extends WorkerReplyBase, TResult>(
  options: SingletonWorkerPoolOptions<TReply, TResult>,
): SingletonWorkerPool<TResult> {
  const { label, scriptName, parseReply } = options;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const createWorker = options.createWorker ?? ((url: URL) => new Worker(url));

  let worker: Worker | null = null;
  let seq = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const pending = new Map<
    number,
    {
      resolve: (result: TResult) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  function resolveWorkerUrl(): URL | null {
    return resolveHubWorkerUrl(scriptName, options.workerUrl);
  }

  function teardown(err?: Error): void {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const w = worker;
    worker = null;
    if (w) {
      void w.terminate().catch(() => null);
    }
    if (pending.size > 0) {
      const reason = err ?? new Error(`${label} worker torn down`);
      const entries = Array.from(pending.values());
      pending.clear();
      for (const entry of entries) {
        clearTimeout(entry.timer);
        entry.reject(reason);
      }
    }
  }

  function scheduleIdle(): void {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (!worker || pending.size > 0) return;
    worker.unref();
    idleTimer = setTimeout(() => {
      if (pending.size === 0) {
        teardown();
      }
    }, idleTimeoutMs);
    idleTimer.unref();
  }

  function getOrSpawnWorker(workerUrl: URL): Worker {
    if (!worker) {
      const w = createWorker(workerUrl);
      w.on('message', (msg: TReply) => {
        if (worker !== w) return;
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        scheduleIdle();
        if (msg.ok) {
          const parsed = parseReply(msg);
          if (parsed !== null) {
            entry.resolve(parsed);
            return;
          }
        }
        entry.reject(new Error(msg.error || `${label} worker failed`));
      });
      w.on('messageerror', (err) => {
        if (worker === w) {
          const detail = err instanceof Error ? err.message : String(err);
          teardown(new Error(`${label} worker message deserialization error: ${detail}`));
        }
      });
      w.on('error', (err) => {
        if (worker === w) {
          teardown(err instanceof Error ? err : new Error(String(err)));
        }
      });
      w.on('exit', (code) => {
        if (worker === w) {
          teardown(new Error(`${label} worker exited (code ${code})`));
        }
      });
      worker = w;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    worker.ref();
    return worker;
  }

  return {
    async run(buildMessage) {
      const workerUrl = resolveWorkerUrl();
      if (!workerUrl) {
        throw new Error(`${label} worker script unavailable`);
      }
      const id = ++seq;
      const { message, transferList } = buildMessage(id);
      const w = getOrSpawnWorker(workerUrl);
      return await new Promise<TResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!pending.has(id)) return;
          teardown(new Error(`${label} worker job timed out after ${jobTimeoutMs}ms`));
        }, jobTimeoutMs);
        timer.unref();
        pending.set(id, { resolve, reject, timer });
        try {
          w.postMessage(message, transferList);
        } catch (err) {
          pending.delete(id);
          clearTimeout(timer);
          scheduleIdle();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    shutdown() {
      teardown(new Error(`${label} worker shut down`));
    },
  };
}
