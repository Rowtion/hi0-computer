import type { ManagedSessionEvent } from '@hi0/protocol';
import { SECRET_REDACTION_VERSION } from './secret-redaction.js';

export interface ManagedRawSseEventFrame {
  seq: number;
  sessionId: string;
  type: string;
  frame: string;
}

export interface ManagedReplayEventRow {
  seq: number;
  session_id: string;
  type: string;
  payload_json: string;
  timestamp: number;
  redaction_version?: number | null;
}

function payloadContainsRawSecret(payloadJson: string, rawSecrets: readonly string[]): boolean {
  if (rawSecrets.length === 0 || payloadJson.length === 0) return false;
  for (let i = 0; i < rawSecrets.length; i += 1) {
    const secret = rawSecrets[i]!;
    if (!secret) continue;
    if (payloadJson.includes(secret)) return true;
    // Also check JSON-escaped representation if the secret contains characters that JSON.stringify escapes.
    if (secret.includes('"') || secret.includes('\\') || /[\u0000-\u001f]/.test(secret)) {
      const escaped = JSON.stringify(secret).slice(1, -1);
      if (escaped !== secret && payloadJson.includes(escaped)) return true;
    }
  }
  return false;
}

function formatSseFrame(seq: number, type: string, dataJson: string, namedEvents: boolean): string {
  return namedEvents
    ? `id: ${seq}\nevent: ${type}\ndata: ${dataJson}\n\n`
    : `id: ${seq}\ndata: ${dataJson}\n\n`;
}

/**
 * Formats an SSE frame from a `managed_events` SQLite row.
 *
 * When `redaction_version` is current and no active raw secret matches `payload_json`,
 * splices the envelope fields directly onto the stored JSON object without running
 * `JSON.parse` / `JSON.stringify` over the payload. Legacy rows or rows matching an
 * active raw secret fall back to full structured parsing and scrubbing.
 */
export function formatRawSseEventFrame(
  row: ManagedReplayEventRow,
  namedEvents: boolean,
  rawSecrets: readonly string[],
  parseAndScrubRow: (row: ManagedReplayEventRow, rawSecrets: readonly string[]) => ManagedSessionEvent,
): ManagedRawSseEventFrame {
  const isCurrentRedaction = (row.redaction_version ?? 0) >= SECRET_REDACTION_VERSION;
  if (isCurrentRedaction && !payloadContainsRawSecret(row.payload_json, rawSecrets)) {
    const trimmed = row.payload_json.trim();
    if (trimmed.length >= 2 && trimmed.charCodeAt(0) === 123 && trimmed.charCodeAt(trimmed.length - 1) === 125) {
      const metaFields = `"type":${JSON.stringify(row.type)},"seq":${row.seq},"sessionId":${JSON.stringify(row.session_id)},"timestamp":${row.timestamp}`;
      const dataJson =
        trimmed === '{}' ? `{${metaFields}}` : `${trimmed.slice(0, -1)},${metaFields}}`;
      return {
        seq: row.seq,
        sessionId: row.session_id,
        type: row.type,
        frame: formatSseFrame(row.seq, row.type, dataJson, namedEvents),
      };
    }
  }

  const scrubbed = parseAndScrubRow(row, rawSecrets);
  const dataJson = JSON.stringify(scrubbed);
  return {
    seq: row.seq,
    sessionId: row.session_id,
    type: row.type,
    frame: formatSseFrame(row.seq, row.type, dataJson, namedEvents),
  };
}
