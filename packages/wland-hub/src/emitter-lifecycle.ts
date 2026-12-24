import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

export interface EmitterErrorContext {
  subsystem: string;
  operation: string;
  detail?: string;
}

export interface StructuredEmitterErrorLog {
  subsystem: string;
  operation: string;
  code: string | null;
  message: string;
  detail?: string;
}

export interface ErrorEmittingServer {
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export interface ListenableServer extends ErrorEmittingServer {
  listen(port: number, host: string, listeningListener?: () => void): unknown;
  off(event: 'error', listener: (err: Error) => void): unknown;
}

export interface DestroyableEmitter {
  destroyed?: boolean;
  destroy(error?: Error): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  off?(event: 'error', listener: (err: Error) => void): unknown;
  removeListener?(event: 'error', listener: (err: Error) => void): unknown;
}

export interface SocketErrorGuard {
  setPeer(peer: DestroyableEmitter | null): void;
  dispose(): void;
}

export interface SpawnDetachedOptions extends SpawnOptions {
  spawnFn?: typeof spawn;
  onError?: (err: Error) => void;
  logger?: (message: string) => void;
}

export interface FaultHandlerTargetProcess {
  on(event: 'uncaughtException', listener: (err: Error, origin: string) => void): unknown;
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  off?(event: 'uncaughtException', listener: (err: Error, origin: string) => void): unknown;
  off?(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  removeListener?(event: 'uncaughtException', listener: (err: Error, origin: string) => void): unknown;
  removeListener?(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
}

const MAX_ERROR_MESSAGE_LENGTH = 500;

export function formatEmitterError(
  context: EmitterErrorContext,
  err: unknown,
): StructuredEmitterErrorLog {
  const errorObj = err instanceof Error ? err : null;
  const errno = err as NodeJS.ErrnoException | null | undefined;
  const code =
    typeof errno?.code === 'string' && errno.code.trim().length > 0 ? errno.code.trim() : null;
  const rawMessage =
    errorObj?.message ?? (typeof err === 'string' ? err : String(err ?? 'Unknown error'));
  const message = rawMessage.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_ERROR_MESSAGE_LENGTH);
  const entry: StructuredEmitterErrorLog = {
    subsystem: context.subsystem,
    operation: context.operation,
    code,
    message: message || 'Unknown error',
  };
  if (context.detail) {
    entry.detail = context.detail;
  }
  return entry;
}

export function logEmitterError(
  context: EmitterErrorContext,
  err: unknown,
  logger: (message: string) => void = console.error,
): StructuredEmitterErrorLog {
  const entry = formatEmitterError(context, err);
  logger(`[hi0-hub][emitter-error] ${JSON.stringify(entry)}`);
  return entry;
}

/**
 * Attach a persistent `'error'` listener to an `http.Server`, `net.Server`,
 * or `WebSocketServer` so runtime emitter faults log structured diagnostics
 * instead of crashing the Hub process.
 */
export function attachServerErrorGuard(
  server: ErrorEmittingServer,
  context: EmitterErrorContext,
  options?: {
    onError?: (err: Error) => void;
    logger?: (message: string) => void;
  },
): (err: Error) => void {
  const listener = (err: Error) => {
    logEmitterError(context, err, options?.logger);
    options?.onError?.(err);
  };
  server.on('error', listener);
  return listener;
}

/**
 * Bind an `http.Server` or `net.Server` safely:
 * - Rejects the returned promise cleanly if `'error'` fires before bind completes.
 * - Atomically swaps to a persistent `'error'` listener once bound so runtime
 *   server faults never go unhandled.
 */
export async function listenServerSafely(
  server: ListenableServer,
  port: number,
  host: string,
  context: EmitterErrorContext,
  options?: {
    onRuntimeError?: (err: Error) => void;
    logger?: (message: string) => void;
  },
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onStartupError = (err: Error) => {
      if (settled) return;
      settled = true;
      server.off('error', onStartupError);
      logEmitterError(
        { ...context, operation: `${context.operation}.bind` },
        err,
        options?.logger,
      );
      reject(err);
    };
    server.on('error', onStartupError);
    try {
      server.listen(port, host, () => {
        if (settled) return;
        settled = true;
        server.off('error', onStartupError);
        attachServerErrorGuard(server, context, {
          onError: options?.onRuntimeError,
          logger: options?.logger,
        });
        resolve();
      });
    } catch (err) {
      if (!settled) {
        settled = true;
        server.off('error', onStartupError);
        logEmitterError(
          { ...context, operation: `${context.operation}.bind` },
          err,
          options?.logger,
        );
        reject(err);
      }
    }
  });
}

/**
 * Attach an `'error'` listener to a proxy socket or stream before any async
 * `await`, write, or `pipe`. On error, emits a structured diagnostic log once,
 * runs optional `onError`, and deterministically destroys both the guarded
 * emitter and its linked peer.
 */
export function guardProxySocket(
  socket: DestroyableEmitter,
  context: EmitterErrorContext,
  options?: {
    peer?: DestroyableEmitter | null;
    onError?: (err: Error) => void;
    logger?: (message: string) => void;
  },
): SocketErrorGuard {
  let currentPeer: DestroyableEmitter | null = options?.peer ?? null;
  let handled = false;
  const listener = (err: Error) => {
    if (handled) return;
    handled = true;
    logEmitterError(context, err, options?.logger);
    try {
      options?.onError?.(err);
    } catch {
      // Ensure deterministic resource cleanup even if callback throws
    }
    if (currentPeer && !currentPeer.destroyed) {
      try {
        currentPeer.destroy();
      } catch {
        // Ignore peer destroy failure
      }
    }
    if (!socket.destroyed) {
      try {
        socket.destroy();
      } catch {
        // Ignore socket destroy failure
      }
    }
  };
  socket.on('error', listener);
  return {
    setPeer(peer: DestroyableEmitter | null) {
      currentPeer = peer;
    },
    dispose() {
      if (typeof socket.off === 'function') {
        socket.off('error', listener);
      } else if (typeof socket.removeListener === 'function') {
        socket.removeListener('error', listener);
      }
    },
  };
}

/**
 * Spawn a detached child process safely by attaching `child.once('error', ...)`
 * before calling `child.unref()`, ensuring asynchronous spawn failures such as
 * `ENOENT` or `EACCES` log structured diagnostics instead of crashing the Hub.
 */
export function spawnDetachedSafely(
  command: string,
  args: readonly string[],
  options: SpawnDetachedOptions,
  context: EmitterErrorContext,
): ChildProcess {
  const { spawnFn = spawn, onError, logger, ...spawnOpts } = options;
  const child = spawnFn(command, [...args], spawnOpts);
  child.once('error', (err) => {
    logEmitterError(
      {
        ...context,
        detail: context.detail ?? `command=${command}`,
      },
      err,
      logger,
    );
    onError?.(err);
  });
  child.unref();
  return child;
}

/**
 * Register process-level `uncaughtException` and `unhandledRejection` handlers
 * that emit structured diagnostic logs and trigger deterministic shutdown on
 * fatal `uncaughtException` faults.
 */
export function registerProcessFaultHandlers(
  targetProcess: FaultHandlerTargetProcess,
  options: {
    onFatalException: (err: Error, origin: string) => void;
    logger?: (message: string) => void;
  },
): () => void {
  const onUncaughtException = (err: Error, origin: string) => {
    logEmitterError(
      {
        subsystem: 'hub-cli',
        operation: 'process.uncaughtException',
        detail: `origin=${origin || 'uncaughtException'}`,
      },
      err,
      options.logger,
    );
    options.onFatalException(err, origin);
  };
  const onUnhandledRejection = (reason: unknown) => {
    logEmitterError(
      {
        subsystem: 'hub-cli',
        operation: 'process.unhandledRejection',
      },
      reason,
      options.logger,
    );
  };
  targetProcess.on('uncaughtException', onUncaughtException);
  targetProcess.on('unhandledRejection', onUnhandledRejection);
  return () => {
    if (typeof targetProcess.off === 'function') {
      targetProcess.off('uncaughtException', onUncaughtException);
      targetProcess.off('unhandledRejection', onUnhandledRejection);
    } else if (typeof targetProcess.removeListener === 'function') {
      targetProcess.removeListener('uncaughtException', onUncaughtException);
      targetProcess.removeListener('unhandledRejection', onUnhandledRejection);
    }
  };
}
