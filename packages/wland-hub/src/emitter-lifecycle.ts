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
  on(event: 'close', listener: () => void): unknown;
  off?(event: 'error', listener: (err: Error) => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
  removeListener?(event: 'error', listener: (err: Error) => void): unknown;
  removeListener?(event: 'close', listener: () => void): unknown;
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
 * Attach `'error'` and `'close'` listeners to a proxy socket or stream before
 * any async `await`, write, or `pipe`. On error, emits a structured diagnostic
 * log once, runs optional `onError`, and deterministically destroys both the
 * guarded emitter and its linked peer. On errorless `'close'`, destroys the
 * linked peer as well unless `destroyPeerOnClose` is set to `false`.
 */
export function guardProxySocket(
  socket: DestroyableEmitter,
  context: EmitterErrorContext,
  options?: {
    peer?: DestroyableEmitter | null;
    destroyPeerOnClose?: boolean;
    onError?: (err: Error) => void;
    onClose?: () => void;
    logger?: (message: string) => void;
  },
): SocketErrorGuard {
  let currentPeer: DestroyableEmitter | null = options?.peer ?? null;
  const destroyPeerOnClose = options?.destroyPeerOnClose ?? true;
  let handled = false;
  let closeHandled = false;
  const destroyPeer = () => {
    if (currentPeer && !currentPeer.destroyed) {
      try {
        currentPeer.destroy();
      } catch {
        // Ignore peer destroy failure
      }
    }
  };
  const listener = (err: Error) => {
    if (handled) return;
    handled = true;
    logEmitterError(context, err, options?.logger);
    try {
      options?.onError?.(err);
    } catch {
      // Ensure deterministic resource cleanup even if callback throws
    }
    destroyPeer();
    if (!socket.destroyed) {
      try {
        socket.destroy();
      } catch {
        // Ignore socket destroy failure
      }
    }
  };
  const closeListener = () => {
    if (closeHandled) return;
    closeHandled = true;
    try {
      options?.onClose?.();
    } catch {
      // Ensure deterministic resource cleanup even if callback throws
    }
    if (destroyPeerOnClose) {
      destroyPeer();
    }
  };
  socket.on('error', listener);
  socket.on('close', closeListener);
  return {
    setPeer(peer: DestroyableEmitter | null) {
      currentPeer = peer;
    },
    dispose() {
      if (typeof socket.off === 'function') {
        socket.off('error', listener);
        socket.off('close', closeListener);
      } else if (typeof socket.removeListener === 'function') {
        socket.removeListener('error', listener);
        socket.removeListener('close', closeListener);
      }
    },
  };
}

interface TunnelHandoffSocket extends DestroyableEmitter {
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'newListener', listener: (event: string | symbol, listener: (...args: unknown[]) => void) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  off?(event: 'error', listener: (err: Error) => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
  off?(event: 'newListener', listener: (event: string | symbol, listener: (...args: unknown[]) => void) => void): unknown;
  removeListener?(event: 'error', listener: (err: Error) => void): unknown;
  removeListener?(event: 'close', listener: () => void): unknown;
  removeListener?(event: 'newListener', listener: (event: string | symbol, listener: (...args: unknown[]) => void) => void): unknown;
}

interface TunnelHandoffState {
  capturedError: Error | null;
}

const tunnelHandoffStates = new WeakMap<object, TunnelHandoffState>();

function removeErrorListener(emitter: TunnelHandoffSocket, listener: (err: Error) => void): void {
  if (typeof emitter.off === 'function') {
    emitter.off('error', listener);
  } else if (typeof emitter.removeListener === 'function') {
    emitter.removeListener('error', listener);
  }
}

function removeNewListener(
  emitter: TunnelHandoffSocket,
  listener: (event: string | symbol, added: (...args: unknown[]) => void) => void,
): void {
  if (typeof emitter.off === 'function') {
    emitter.off('newListener', listener);
  } else if (typeof emitter.removeListener === 'function') {
    emitter.removeListener('newListener', listener);
  }
}

/**
 * Attach a temporary `'error'` guard to a newly-handshaken tunnel socket before
 * resolving a promise, eliminating the microtask gap before the caller attaches
 * its own `'error'` listener. Automatically detaches as soon as any replacement
 * `'error'` listener is added to the socket.
 */
export function attachTunnelHandoffGuard(socket: TunnelHandoffSocket): void {
  const state: TunnelHandoffState = { capturedError: null };
  tunnelHandoffStates.set(socket, state);

  const onHandoffError = (err: Error) => {
    if (!state.capturedError) {
      state.capturedError = err;
    }
    if (!socket.destroyed) {
      try {
        socket.destroy();
      } catch {
        // Ignore destroy failure on already-errored socket
      }
    }
  };

  const onNewListener = (event: string | symbol, listener: (...args: unknown[]) => void) => {
    if (event === 'error' && listener !== onHandoffError) {
      removeNewListener(socket, onNewListener);
      removeErrorListener(socket, onHandoffError);
    }
  };

  socket.on('error', onHandoffError);
  socket.on('newListener', onNewListener);
  socket.once('close', () => {
    removeNewListener(socket, onNewListener);
  });
}

/**
 * Retrieve and clear any error captured by `attachTunnelHandoffGuard` during
 * the microtask handoff window. Returns `null` if no error occurred or if the
 * socket was not guarded.
 */
export function consumeTunnelHandoffError(socket: object): Error | null {
  const state = tunnelHandoffStates.get(socket);
  if (!state || !state.capturedError) return null;
  const err = state.capturedError;
  state.capturedError = null;
  return err;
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

const WS_READY_STATE_OPEN = 1;
const WS_READY_STATE_CLOSING = 2;
const WS_READY_STATE_CLOSED = 3;

export interface GuardedWebSocketLike {
  readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
  terminate?: () => void;
  close?: (code?: number, data?: string) => void;
}

interface SendWebSocketSafelyOptions<T extends GuardedWebSocketLike = GuardedWebSocketLike> {
  clients?: Set<T>;
  logger?: (message: string) => void;
  logWhenNotOpen?: boolean;
  onError?: (err: unknown) => void;
}

function disposeBrokenWebSocket(ws: GuardedWebSocketLike): void {
  try {
    if (typeof ws.terminate === 'function') {
      ws.terminate();
    } else if (typeof ws.close === 'function') {
      ws.close();
    }
  } catch {
    // Ignore secondary teardown errors on an already-broken socket
  }
}

/**
 * Send a text payload over a Hub WebSocket safely:
 * - Verifies `ws.readyState === WebSocket.OPEN` before calling `ws.send`.
 * - Wraps `ws.send` in `try/catch` and handles asynchronous send callback errors.
 * - On any sync/async error, emits a structured diagnostic via `logEmitterError`,
 *   removes the broken socket from `options.clients` if provided, and safely
 *   terminates or closes the socket.
 */
export function sendWebSocketSafely<T extends GuardedWebSocketLike>(
  ws: T,
  payload: string,
  context: EmitterErrorContext,
  options?: SendWebSocketSafelyOptions<T>,
): boolean {
  if (ws.readyState !== WS_READY_STATE_OPEN) {
    if (options?.logWhenNotOpen) {
      logEmitterError(
        {
          ...context,
          detail: context.detail
            ? `${context.detail}; readyState=${ws.readyState}`
            : `readyState=${ws.readyState}`,
        },
        new Error(`WebSocket is not open (readyState=${ws.readyState})`),
        options.logger,
      );
    }
    if (
      options?.logWhenNotOpen ||
      ws.readyState === WS_READY_STATE_CLOSING ||
      ws.readyState === WS_READY_STATE_CLOSED
    ) {
      options?.clients?.delete(ws);
    }
    return false;
  }

  let handledFailure = false;
  const handleFailure = (phase: 'sync' | 'async', err: unknown): void => {
    if (handledFailure) return;
    handledFailure = true;
    logEmitterError(
      {
        ...context,
        detail: context.detail ? `${context.detail}; phase=${phase}` : `phase=${phase}`,
      },
      err,
      options?.logger,
    );
    options?.clients?.delete(ws);
    disposeBrokenWebSocket(ws);
    try {
      options?.onError?.(err);
    } catch {
      // Isolate caller error hook
    }
  };

  try {
    ws.send(payload, (err?: Error) => {
      if (err) {
        handleFailure('async', err);
      }
    });
    return !handledFailure;
  } catch (err) {
    handleFailure('sync', err);
    return false;
  }
}

/**
 * Fan out a serialized WebSocket payload to a client set using `sendWebSocketSafely`
 * so a single failing socket never aborts delivery to remaining open clients.
 */
export function broadcastWebSocketSafely<T extends GuardedWebSocketLike>(
  clients: Set<T>,
  payload: string,
  context: EmitterErrorContext,
  options?: Omit<SendWebSocketSafelyOptions<T>, 'clients'>,
): number {
  let sentCount = 0;
  for (const client of Array.from(clients)) {
    if (sendWebSocketSafely(client, payload, context, { ...options, clients })) {
      sentCount += 1;
    }
  }
  return sentCount;
}
