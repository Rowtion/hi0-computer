import { redactSecretText } from '../redaction.js';
import type { ConnectorId, HostConnectorVault } from './connector-vault.js';

export interface ConnectorErrorEvent {
  connector: ConnectorId;
  operation: string;
  code: string;
  message: string;
  timestamp: number;
  isDispatch: boolean;
  statusCode?: number;
  fatal?: boolean;
}

export type ConnectorErrorReporter = (event: ConnectorErrorEvent) => void;

function defaultConnectorErrorLogger(event: ConnectorErrorEvent): void {
  const safeMessage = redactSecretText(event.message);
  console.warn(
    `[hi0-connector:${event.connector}] ${event.operation} failed (${event.code}): ${safeMessage}`,
  );
}

function extractConnectorErrorInfo(
  err: unknown,
  fallbackCode: string,
): { code: string; message: string; statusCode?: number } {
  const typed =
    err && typeof err === 'object'
      ? (err as { code?: unknown; statusCode?: unknown; message?: unknown })
      : null;
  const code =
    typeof typed?.code === 'string' && typed.code.trim() ? typed.code.trim() : fallbackCode;
  const statusCode =
    typeof typed?.statusCode === 'number' && Number.isFinite(typed.statusCode)
      ? typed.statusCode
      : undefined;
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof typed?.message === 'string'
        ? typed.message
        : String(err ?? 'Unknown connector error');
  const trimmed = rawMessage.trim() || 'Unknown connector error';
  const message = redactSecretText(trimmed);
  return {
    code,
    message,
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

export function reportConnectorError(input: {
  vault: HostConnectorVault;
  connector: ConnectorId;
  operation: string;
  err: unknown;
  fallbackCode: string;
  isDispatch?: boolean;
  fatal?: boolean;
  onError?: ConnectorErrorReporter;
}): ConnectorErrorEvent {
  const { code, message, statusCode } = extractConnectorErrorInfo(input.err, input.fallbackCode);
  const timestamp = Date.now();
  const isDispatch = Boolean(input.isDispatch);

  input.vault.recordRuntimeError(input.connector, {
    code,
    message,
    isDispatch,
    timestamp,
  });

  const event: ConnectorErrorEvent = {
    connector: input.connector,
    operation: input.operation,
    code,
    message,
    timestamp,
    isDispatch,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(input.fatal ? { fatal: true } : {}),
  };

  const reporter = input.onError ?? defaultConnectorErrorLogger;
  try {
    reporter(event);
  } catch {
    // Never allow a custom error reporter or logger failure to crash connector loops
  }

  return event;
}
