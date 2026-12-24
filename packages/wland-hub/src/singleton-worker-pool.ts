import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker, type TransferListItem } from 'node:worker_threads';

export interface WorkerReplyBase {
  id: number;
  ok: boolean;
  error?: string;
}

export interface SingletonWorkerPoolOptions<TReply extends WorkerReplyBase, TResult> {
  label: string;
  scriptName: string;
  idleTimeoutMs?: number;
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

export function createSingletonWorkerPool<TReply extends WorkerReplyBase, TResult>(
  options: SingletonWorkerPoolOptions<TReply, TResult>,
): SingletonWorkerPool<TResult> {
  const { label, scriptName, parseReply } = options;
  const idleTimeoutMs = options.idleTimeoutMs ?? 30_000;

  let worker: Worker | null = null;
  let seq = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const pending = new Map<
    number,
    { resolve: (result: TResult) => void; reject: (err: Error) => void }
  >();

  function resolveWorkerUrl(): URL | null {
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
    if (err) {
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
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
      const w = new Worker(workerUrl);
      w.on('message', (msg: TReply) => {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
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
        pending.set(id, { resolve, reject });
        try {
          w.postMessage(message, transferList);
        } catch (err) {
          pending.delete(id);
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
