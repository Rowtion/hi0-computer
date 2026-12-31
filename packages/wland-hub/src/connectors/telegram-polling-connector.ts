import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { detectImageMime, type ImageMimeType } from '@hi0/protocol/image-mime';
import { redactSecretText } from '../redaction.js';
import { resolveSafeSpacePath } from '../space-config.js';
import type { ConnectorToolDefinition } from './connector-broker.js';
import {
  normalizeAllowlistChatIds,
  type ConnectorApprovalPolicy,
  type HostConnectorVault,
  type TelegramConnectorPublicStatus,
} from './connector-vault.js';
import {
  ConnectorHttpError,
  DEFAULT_CONNECTOR_HTTP_TIMEOUT_MS,
  fetchWithConnectorTimeout,
} from './connector-http.js';
import { reportConnectorError, type ConnectorErrorReporter } from './connector-telemetry.js';

const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';
const DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC = 20;
const DEFAULT_TELEGRAM_PAIRING_TTL_MS = 5 * 60 * 1000;
export const TELEGRAM_MAX_MESSAGE_CHUNK_CHARS = 4000;
const MAX_TELEGRAM_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_DEDUP_UPDATE_IDS = 512;
const MAX_PAIRING_FAILED_ATTEMPTS = 5;

export interface TelegramInboundRoutingMetadata {
  connector: 'telegram';
  chatId: string;
  messageId: number;
  userId: string;
  username: string | null;
  firstName: string | null;
}

export interface TelegramInboundTask extends TelegramInboundRoutingMetadata {
  text: string;
  rawText: string;
  updateId: number;
  reply: (replyText: string) => Promise<{ ok: true; chatId: string; messageIds: number[] }>;
}

export type TelegramInboundTaskResult =
  | void
  | string
  | {
      replyText?: string;
      sessionId?: string;
    };

export type TelegramInboundTaskHandler = (
  task: TelegramInboundTask,
) => Promise<TelegramInboundTaskResult> | TelegramInboundTaskResult;

export interface TelegramPairingSessionInfo {
  code: string;
  expiresAt: number;
  botUsername: string | null;
}

export interface TelegramPollTickResult {
  ok: true;
  updatesCount: number;
  acceptedCount: number;
  pairedCount: number;
  rejectedCount: number;
  nextOffset: number;
}

export interface TelegramPollingConnectorOptions {
  vault: HostConnectorVault;
  telegramApiBase?: string;
  fetchImpl?: typeof fetch;
  httpTimeoutMs?: number;
  pollTimeoutSec?: number;
  backoffInitialMs?: number;
  backoffMaxMs?: number;
  getWorkspaceDir?: () => string | undefined;
  captureStagePhoto?: () => Promise<Buffer | null>;
  onInboundTask?: TelegramInboundTaskHandler;
  isActiveReplyChatForSession?: (sessionId: string | null, chatId: string) => boolean;
  onError?: ConnectorErrorReporter;
}

interface ActivePairingTicket {
  code: string;
  expiresAt: number;
  failedAttempts: number;
}

export function isChatIdInAllowlist(
  rawChatId: string | number,
  allowedChatIds: readonly string[],
): boolean {
  if (allowedChatIds.length === 0) return false;
  const normalized = normalizeAllowlistChatIds([rawChatId])[0];
  if (!normalized) return false;
  return allowedChatIds.includes(normalized);
}

/**
 * Constant-time pairing code comparison using fixed-length UTF-8 byte check + SHA-256 `timingSafeEqual`.
 */
export function verifyPairingCodeConstantTime(candidate: string, expected: string): boolean {
  const cleanCandidate = candidate.trim();
  const cleanExpected = expected.trim();
  if (!cleanExpected) return false;
  const digestA = createHash('sha256').update(cleanCandidate, 'utf8').digest();
  const digestB = createHash('sha256').update(cleanExpected, 'utf8').digest();
  const digestMatch = timingSafeEqual(digestA, digestB);
  if (cleanCandidate.length !== cleanExpected.length) {
    return false;
  }
  const rawA = Buffer.from(cleanCandidate, 'utf8');
  const rawB = Buffer.from(cleanExpected, 'utf8');
  if (rawA.length !== rawB.length) {
    return false;
  }
  return timingSafeEqual(rawA, rawB) && digestMatch;
}

/**
 * Splits long assistant responses into clean chunks `<= maxChunkChars` (default `4000`, safely below
 * Telegram's 4096-character limit), preferring paragraph, newline, and word boundaries.
 */
export function chunkTelegramMessage(
  rawText: string,
  maxChunkChars = TELEGRAM_MAX_MESSAGE_CHUNK_CHARS,
): string[] {
  const limit = Math.max(64, Math.floor(maxChunkChars));
  const text = rawText.trim();
  if (!text) return [];
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > limit) {
    const slice = remaining.slice(0, limit);
    let splitIdx = slice.lastIndexOf('\n\n');
    if (splitIdx < Math.floor(limit * 0.35)) {
      splitIdx = slice.lastIndexOf('\n');
    }
    if (splitIdx < Math.floor(limit * 0.35)) {
      splitIdx = slice.lastIndexOf(' ');
    }
    if (splitIdx <= 0) {
      splitIdx = limit;
    }
    const piece = remaining.slice(0, splitIdx).trim();
    if (piece) {
      chunks.push(piece);
    }
    remaining = remaining.slice(splitIdx).trimStart();
  }

  if (remaining.trim()) {
    chunks.push(remaining.trim());
  }
  return chunks;
}

const TELEGRAM_IMAGE_MIMES: readonly ImageMimeType[] = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
];

const TELEGRAM_EXT_BY_MIME: Readonly<Record<'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

function inferImageMimeType(filePath: string, buf: Buffer): { mimeType: string; fileName: string } {
  const ext = extname(filePath).toLowerCase();
  const base = basename(filePath) || 'hi0-photo.png';
  const detected = detectImageMime(buf, TELEGRAM_IMAGE_MIMES);
  if (detected) {
    const defaultExt = TELEGRAM_EXT_BY_MIME[detected as keyof typeof TELEGRAM_EXT_BY_MIME];
    return { mimeType: detected, fileName: ext ? base : `${base}${defaultExt}` };
  }
  if (ext === '.jpg' || ext === '.jpeg') return { mimeType: 'image/jpeg', fileName: base };
  if (ext === '.webp') return { mimeType: 'image/webp', fileName: base };
  if (ext === '.gif') return { mimeType: 'image/gif', fileName: base };
  return { mimeType: 'image/png', fileName: ext ? base : `${base}.png` };
}

function stripLeadingTelegramMention(text: string, botUsername: string | null): string {
  let out = text.trim();
  if (botUsername) {
    const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`^@${escaped}\\b\\s*`, 'i'), '').trim();
    out = out.replace(new RegExp(`^/(?:ask|hi0)(?:@${escaped})?\\b\\s*`, 'i'), '').trim();
  } else {
    out = out.replace(/^\/(?:ask|hi0)\b\s*/i, '').trim();
  }
  return out;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Zero-Public-IP Outbound Telegram Long-Polling Connector (`getUpdates` with `timeout=20`).
 *
 * Security invariants:
 * - Zero public IP, zero webhook, zero inbound tunnel required.
 * - Strict fail-closed `allowedChatIds` gate: when `allowedChatIds` is empty (or does not contain `chat.id`),
 *   all inbound messages are rejected unless carrying a valid, unconsumed, non-expired 6-digit `/pair <code>`
 *   verified via `timingSafeEqual`.
 * - Outbound `telegram_send_message` and `telegram_send_photo` strictly enforce `allowedChatIds` fail-closed.
 */
export class TelegramPollingConnector {
  private readonly vault: HostConnectorVault;
  private telegramApiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly httpTimeoutMs: number;
  private readonly pollTimeoutSec: number;
  private readonly backoffInitialMs: number;
  private readonly backoffMaxMs: number;
  private readonly getWorkspaceDir?: () => string | undefined;
  private readonly captureStagePhoto?: () => Promise<Buffer | null>;
  private onInboundTask?: TelegramInboundTaskHandler;
  private isActiveReplyChatForSession?: (sessionId: string | null, chatId: string) => boolean;
  private readonly onError?: ConnectorErrorReporter;

  private activePairing: ActivePairingTicket | null = null;
  private pollAbortController: AbortController | null = null;
  private activePollLoop: Promise<void> | null = null;
  private pollingGeneration = 0;
  private readonly seenUpdateIds = new Set<number>();
  private rejectedInboundCount = 0;

  constructor(options: TelegramPollingConnectorOptions) {
    this.vault = options.vault;
    this.telegramApiBase = (options.telegramApiBase ?? DEFAULT_TELEGRAM_API_BASE).replace(
      /\/+$/g,
      '',
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.httpTimeoutMs = Math.max(
      1,
      Math.floor(options.httpTimeoutMs ?? DEFAULT_CONNECTOR_HTTP_TIMEOUT_MS),
    );
    this.pollTimeoutSec = Math.max(
      0,
      Math.min(50, Math.floor(options.pollTimeoutSec ?? DEFAULT_TELEGRAM_POLL_TIMEOUT_SEC)),
    );
    this.backoffInitialMs = Math.max(25, Math.floor(options.backoffInitialMs ?? 500));
    this.backoffMaxMs = Math.max(this.backoffInitialMs, Math.floor(options.backoffMaxMs ?? 15_000));
    this.getWorkspaceDir = options.getWorkspaceDir;
    this.captureStagePhoto = options.captureStagePhoto;
    this.onInboundTask = options.onInboundTask;
    this.isActiveReplyChatForSession = options.isActiveReplyChatForSession;
    this.onError = options.onError;
  }

  private reportError(
    operation: string,
    err: unknown,
    fallbackCode: string,
    options?: { isDispatch?: boolean; fatal?: boolean },
  ): void {
    reportConnectorError({
      vault: this.vault,
      connector: 'telegram',
      operation,
      err,
      fallbackCode,
      isDispatch: options?.isDispatch,
      fatal: options?.fatal,
      onError: this.onError,
    });
  }

  setEndpoints(endpoints: { telegramApiBase?: string }): void {
    if (endpoints.telegramApiBase) {
      this.telegramApiBase = endpoints.telegramApiBase.replace(/\/+$/g, '');
    }
  }

  setInboundTaskHandler(handler: TelegramInboundTaskHandler | undefined): void {
    this.onInboundTask = handler;
  }

  setActiveReplyChatPredicate(
    fn: ((sessionId: string | null, chatId: string) => boolean) | undefined,
  ): void {
    this.isActiveReplyChatForSession = fn;
  }

  getRejectedInboundCount(): number {
    return this.rejectedInboundCount;
  }

  isPollingActive(): boolean {
    return Boolean(this.pollAbortController && !this.pollAbortController.signal.aborted);
  }

  private requireBotToken(): string {
    const secrets = this.vault.getTelegramSecrets();
    if (!secrets?.botToken) {
      throw new ConnectorHttpError(
        'TELEGRAM_NOT_CONNECTED',
        400,
        'Telegram Bot connector is not configured.',
      );
    }
    return secrets.botToken;
  }

  private buildMethodUrl(botToken: string, method: string): string {
    return `${this.telegramApiBase}/bot${botToken}/${method}`;
  }

  isChatAllowlisted(rawChatId: string | number): boolean {
    const allowed = this.vault.getPublicSnapshot().telegram.allowedChatIds;
    return isChatIdInAllowlist(rawChatId, allowed);
  }

  assertChatAllowlisted(rawChatId: string | number): string {
    const normalized = normalizeAllowlistChatIds([rawChatId])[0];
    if (!normalized) {
      throw new ConnectorHttpError(
        'INVALID_TELEGRAM_CHAT_ID',
        400,
        `Invalid Telegram chatId "${String(rawChatId)}". Expected non-zero integer chat ID.`,
      );
    }
    const allowed = this.vault.getPublicSnapshot().telegram.allowedChatIds;
    if (!isChatIdInAllowlist(normalized, allowed)) {
      throw new ConnectorHttpError(
        'CHAT_NOT_ALLOWLISTED',
        403,
        `Telegram chat "${normalized}" is not in allowedChatIds (fail-closed). Pair or allowlist the chat first.`,
      );
    }
    return normalized;
  }

  private prunePairingIfExpired(): void {
    if (this.activePairing && this.activePairing.expiresAt <= Date.now()) {
      this.activePairing = null;
      this.vault.setRuntimeTelegramPairingExpiresAt(null);
    }
  }

  /**
   * Generates a single-use, time-limited (default 5 min) 6-digit pairing code.
   * When the user sends `/pair <code>` to their Telegram bot, `timingSafeEqual` verifies the code
   * and automatically adds that `chat.id` to `allowedChatIds`.
   */
  startPairing(ttlMs = DEFAULT_TELEGRAM_PAIRING_TTL_MS): TelegramPairingSessionInfo {
    const snap = this.vault.getPublicSnapshot().telegram;
    if (!snap.connected) {
      throw new ConnectorHttpError(
        'TELEGRAM_NOT_CONNECTED',
        400,
        'Connect a Telegram BotFather token before starting pairing.',
      );
    }
    const safeTtl = Math.max(5_000, Math.min(30 * 60 * 1000, Math.floor(ttlMs)));
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const expiresAt = Date.now() + safeTtl;
    this.activePairing = {
      code,
      expiresAt,
      failedAttempts: 0,
    };
    this.vault.setRuntimeTelegramPairingExpiresAt(expiresAt);
    return {
      code,
      expiresAt,
      botUsername: snap.botUsername,
    };
  }

  cancelPairing(): void {
    this.activePairing = null;
    this.vault.setRuntimeTelegramPairingExpiresAt(null);
  }

  async verifyBotToken(
    explicitToken?: string,
    signal?: AbortSignal,
  ): Promise<{ botId: number; botUsername: string; firstName: string | null }> {
    const token = (explicitToken ?? this.requireBotToken()).trim();
    if (!/^\d{5,16}:[A-Za-z0-9_-]{20,}$/.test(token)) {
      throw new ConnectorHttpError(
        'INVALID_TELEGRAM_TOKEN',
        400,
        'Invalid Telegram BotFather token format. Expected "<botId>:<secret>".',
      );
    }

    const res = await fetchWithConnectorTimeout(
      this.fetchImpl,
      this.buildMethodUrl(token, 'getMe'),
      {
        method: 'GET',
      },
      {
        timeoutMs: this.httpTimeoutMs,
        signal,
        label: 'Telegram getMe',
        errorCode: 'TELEGRAM_HTTP_TIMEOUT',
      },
    );
    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || payload.ok !== true || !payload.result || typeof payload.result !== 'object') {
      const desc =
        typeof payload.description === 'string'
          ? payload.description
          : `Telegram getMe failed (HTTP ${res.status})`;
      throw new ConnectorHttpError(
        'TELEGRAM_AUTH_FAILED',
        res.status === 401 || res.status === 404 ? 401 : 502,
        redactSecretText(desc),
      );
    }

    const result = payload.result as Record<string, unknown>;
    if (result.is_bot !== true) {
      throw new ConnectorHttpError(
        'TELEGRAM_NOT_A_BOT',
        400,
        'Telegram getMe returned a non-bot principal.',
      );
    }
    const botId = Number(result.id);
    const botUsername = typeof result.username === 'string' ? result.username.trim() : '';
    const firstName = typeof result.first_name === 'string' ? result.first_name.trim() : null;

    if (!Number.isInteger(botId) || botId <= 0 || !botUsername) {
      throw new ConnectorHttpError(
        'INVALID_TELEGRAM_BOT_PROFILE',
        502,
        'Telegram getMe did not return a valid bot id and username.',
      );
    }

    return { botId, botUsername, firstName };
  }

  /**
   * Verifies a BotFather token via `getMe`, seals it in `HostConnectorVault` with AES-256-GCM AAD
   * `'connector:telegram'`, and optionally starts outbound `getUpdates` long-polling.
   */
  async connect(input: {
    botToken: string;
    allowedChatIds?: readonly (string | number)[];
    startPolling?: boolean;
  }): Promise<TelegramConnectorPublicStatus> {
    const token = input.botToken.trim();
    const verified = await this.verifyBotToken(token);
    await this.stopPolling();

    this.vault.setTelegramConnection({
      botId: verified.botId,
      botUsername: verified.botUsername,
      ...(input.allowedChatIds !== undefined ? { allowedChatIds: input.allowedChatIds } : {}),
      secrets: { botToken: token },
      verifiedAt: Date.now(),
    });

    if (input.startPolling !== false) {
      this.startPolling();
    }

    return this.vault.getPublicSnapshot().telegram;
  }

  async testConnection(): Promise<{
    ok: boolean;
    latencyMs: number;
    identityLabel: string | null;
    botUsername: string | null;
    botId: number | null;
    pollingActive: boolean;
    error?: string;
  }> {
    const started = Date.now();
    try {
      const verified = await this.verifyBotToken();
      const updated = this.vault.updateTelegramMetadata({
        botId: verified.botId,
        botUsername: verified.botUsername,
        lastVerifiedAt: Date.now(),
      });
      if (!this.isPollingActive()) {
        this.startPolling();
      }
      return {
        ok: true,
        latencyMs: Date.now() - started,
        identityLabel: updated.identityLabel,
        botUsername: updated.botUsername,
        botId: updated.botId,
        pollingActive: this.isPollingActive(),
      };
    } catch (err) {
      const snap = this.vault.getPublicSnapshot().telegram;
      return {
        ok: false,
        latencyMs: Date.now() - started,
        identityLabel: snap.identityLabel,
        botUsername: snap.botUsername,
        botId: snap.botId,
        pollingActive: this.isPollingActive(),
        error: redactSecretText(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  private async sendRawTelegramMessage(input: {
    chatId: string;
    text: string;
    replyToMessageId?: number;
    signal?: AbortSignal;
  }): Promise<{ ok: true; chatId: string; messageIds: number[] }> {
    const token = this.requireBotToken();
    const cleanText = redactSecretText(input.text.trim());
    const chunks = chunkTelegramMessage(cleanText, TELEGRAM_MAX_MESSAGE_CHUNK_CHARS);
    if (chunks.length === 0) {
      throw new ConnectorHttpError(
        'INVALID_TELEGRAM_MESSAGE',
        400,
        'Non-empty message text is required.',
      );
    }

    const messageIds: number[] = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const res = await fetchWithConnectorTimeout(
        this.fetchImpl,
        this.buildMethodUrl(token, 'sendMessage'),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({
            chat_id: input.chatId,
            text: chunks[i],
            ...(i === 0 &&
            typeof input.replyToMessageId === 'number' &&
            Number.isInteger(input.replyToMessageId) &&
            input.replyToMessageId > 0
              ? { reply_parameters: { message_id: input.replyToMessageId } }
              : {}),
          }),
        },
        {
          timeoutMs: this.httpTimeoutMs,
          signal: input.signal,
          label: 'Telegram sendMessage',
          errorCode: 'TELEGRAM_HTTP_TIMEOUT',
        },
      );
      const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || payload.ok !== true) {
        const desc =
          typeof payload.description === 'string'
            ? payload.description
            : `Telegram sendMessage failed (HTTP ${res.status})`;
        throw new ConnectorHttpError(
          'TELEGRAM_API_ERROR',
          res.status >= 400 && res.status < 600 ? res.status : 502,
          redactSecretText(desc),
        );
      }
      const msgObj =
        payload.result && typeof payload.result === 'object'
          ? (payload.result as Record<string, unknown>)
          : null;
      const msgId = Number(msgObj?.message_id);
      if (Number.isInteger(msgId) && msgId > 0) {
        messageIds.push(msgId);
      }
    }

    return {
      ok: true,
      chatId: input.chatId,
      messageIds,
    };
  }

  /**
   * Sends a redacted, auto-chunked (`<= 4000` chars per message) reply to an allowlisted Telegram `chat_id`.
   */
  async sendMessage(input: {
    chatId: string | number;
    text: string;
    replyToMessageId?: number;
    signal?: AbortSignal;
  }): Promise<{ ok: true; chatId: string; messageIds: number[] }> {
    const allowlistedChatId = this.assertChatAllowlisted(input.chatId);
    return await this.sendRawTelegramMessage({
      chatId: allowlistedChatId,
      text: input.text,
      ...(input.replyToMessageId !== undefined
        ? { replyToMessageId: input.replyToMessageId }
        : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  /**
   * Sends a workspace image/chart or live stage screenshot to an allowlisted Telegram `chat_id`.
   */
  async sendPhoto(input: {
    chatId: string | number;
    workspacePath?: string;
    captureStage?: boolean;
    caption?: string;
    signal?: AbortSignal;
  }): Promise<{ ok: true; chatId: string; messageId: number | null; source: 'workspace' | 'stage' }> {
    const allowlistedChatId = this.assertChatAllowlisted(input.chatId);
    const token = this.requireBotToken();

    let photoBytes: Buffer;
    let mimeType = 'image/png';
    let fileName = 'hi0-stage.png';
    let source: 'workspace' | 'stage' = 'workspace';

    if (typeof input.workspacePath === 'string' && input.workspacePath.trim()) {
      const wsRoot = this.getWorkspaceDir?.();
      if (!wsRoot) {
        throw new ConnectorHttpError(
          'WORKSPACE_UNAVAILABLE',
          400,
          'Workspace directory is not initialized on host.',
        );
      }
      const relPath = input.workspacePath
        .trim()
        .replace(/^\/workspace\/?/, '')
        .replace(/^\/+/, '');
      if (!relPath) {
        throw new ConnectorHttpError(
          'INVALID_PHOTO_PATH',
          400,
          'Valid image file path inside /workspace is required.',
        );
      }
      const hostFilePath = resolveSafeSpacePath(wsRoot, relPath);
      if (!existsSync(hostFilePath)) {
        throw new ConnectorHttpError(
          'PHOTO_NOT_FOUND',
          404,
          `Workspace photo file not found: "${relPath}".`,
        );
      }
      const st = statSync(hostFilePath);
      if (!st.isFile()) {
        throw new ConnectorHttpError(
          'INVALID_PHOTO_PATH',
          400,
          `Workspace path "${relPath}" is not a regular file.`,
        );
      }
      if (st.size <= 0 || st.size > MAX_TELEGRAM_PHOTO_BYTES) {
        throw new ConnectorHttpError(
          'PHOTO_TOO_LARGE',
          400,
          `Telegram photo size must be between 1 byte and 10 MB (got ${st.size} bytes).`,
        );
      }
      photoBytes = readFileSync(hostFilePath);
      const inferred = inferImageMimeType(hostFilePath, photoBytes);
      mimeType = inferred.mimeType;
      fileName = inferred.fileName;
      source = 'workspace';
    } else if (input.captureStage) {
      const captured = await this.captureStagePhoto?.();
      if (!captured || captured.length === 0) {
        throw new ConnectorHttpError(
          'STAGE_CAPTURE_UNAVAILABLE',
          503,
          'Desktop stage screenshot is currently unavailable.',
        );
      }
      if (captured.length > MAX_TELEGRAM_PHOTO_BYTES) {
        throw new ConnectorHttpError(
          'PHOTO_TOO_LARGE',
          400,
          'Captured stage screenshot exceeds Telegram 10 MB photo limit.',
        );
      }
      photoBytes = captured;
      source = 'stage';
    } else {
      throw new ConnectorHttpError(
        'MISSING_PHOTO_SOURCE',
        400,
        'Either workspacePath or captureStage=true is required for telegram_send_photo.',
      );
    }

    const form = new FormData();
    form.append('chat_id', allowlistedChatId);
    form.append('photo', new Blob([new Uint8Array(photoBytes)], { type: mimeType }), fileName);
    if (typeof input.caption === 'string' && input.caption.trim()) {
      form.append('caption', redactSecretText(input.caption.trim()).slice(0, 1024));
    }

    const res = await fetchWithConnectorTimeout(
      this.fetchImpl,
      this.buildMethodUrl(token, 'sendPhoto'),
      {
        method: 'POST',
        body: form,
      },
      {
        timeoutMs: this.httpTimeoutMs,
        signal: input.signal,
        label: 'Telegram sendPhoto',
        errorCode: 'TELEGRAM_HTTP_TIMEOUT',
      },
    );
    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || payload.ok !== true) {
      const desc =
        typeof payload.description === 'string'
          ? payload.description
          : `Telegram sendPhoto failed (HTTP ${res.status})`;
      throw new ConnectorHttpError(
        'TELEGRAM_API_ERROR',
        res.status >= 400 && res.status < 600 ? res.status : 502,
        redactSecretText(desc),
      );
    }

    const msgObj =
      payload.result && typeof payload.result === 'object'
        ? (payload.result as Record<string, unknown>)
        : null;
    const messageId = Number(msgObj?.message_id);

    return {
      ok: true,
      chatId: allowlistedChatId,
      messageId: Number.isInteger(messageId) && messageId > 0 ? messageId : null,
      source,
    };
  }

  /**
   * Executes one outbound `getUpdates` poll tick (`allowed_updates: ["message"]`).
   */
  async pollUpdatesOnce(options?: {
    timeoutSec?: number;
    signal?: AbortSignal;
  }): Promise<TelegramPollTickResult> {
    const token = this.requireBotToken();
    const snap = this.vault.getPublicSnapshot().telegram;
    const currentOffset = snap.lastUpdateOffset;
    const timeoutSec =
      options?.timeoutSec !== undefined
        ? Math.max(0, Math.min(50, Math.floor(options.timeoutSec)))
        : this.pollTimeoutSec;

    const res = await fetchWithConnectorTimeout(
      this.fetchImpl,
      this.buildMethodUrl(token, 'getUpdates'),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({
          offset: currentOffset,
          timeout: timeoutSec,
          allowed_updates: ['message'],
        }),
      },
      {
        timeoutMs: timeoutSec * 1000 + this.httpTimeoutMs,
        signal: options?.signal,
        label: 'Telegram getUpdates',
        errorCode: 'TELEGRAM_HTTP_TIMEOUT',
      },
    );

    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || payload.ok !== true) {
      const desc =
        typeof payload.description === 'string'
          ? payload.description
          : `Telegram getUpdates failed (HTTP ${res.status})`;
      throw new ConnectorHttpError(
        'TELEGRAM_POLL_FAILED',
        res.status >= 400 && res.status < 600 ? res.status : 502,
        redactSecretText(desc),
      );
    }

    const rawUpdates = Array.isArray(payload.result) ? payload.result : [];
    const updates = rawUpdates
      .filter((u): u is Record<string, unknown> => Boolean(u && typeof u === 'object'))
      .sort((a, b) => Number(a.update_id ?? 0) - Number(b.update_id ?? 0));

    let nextOffset = currentOffset;
    let offsetBlocked = false;
    let hadDispatchFailure = false;
    let acceptedCount = 0;
    let pairedCount = 0;
    let rejectedCount = 0;

    for (const upd of updates) {
      const updateId = Number(upd.update_id);
      if (!Number.isInteger(updateId) || updateId < 0) continue;
      if (this.seenUpdateIds.has(updateId)) {
        if (!offsetBlocked && updateId + 1 > nextOffset) {
          nextOffset = updateId + 1;
        }
        continue;
      }
      this.seenUpdateIds.add(updateId);
      if (this.seenUpdateIds.size > MAX_DEDUP_UPDATE_IDS) {
        const oldest = this.seenUpdateIds.values().next().value;
        if (oldest !== undefined) {
          this.seenUpdateIds.delete(oldest);
        }
      }

      const outcome = await this.processSingleUpdate(updateId, upd);
      if (outcome === 'failed') {
        this.seenUpdateIds.delete(updateId);
        offsetBlocked = true;
        hadDispatchFailure = true;
        continue;
      }
      if (!offsetBlocked && updateId + 1 > nextOffset) {
        nextOffset = updateId + 1;
      }
      if (outcome === 'accepted') acceptedCount += 1;
      else if (outcome === 'paired') pairedCount += 1;
      else if (outcome === 'rejected') rejectedCount += 1;
    }

    if (nextOffset > currentOffset) {
      this.vault.updateTelegramMetadata({ lastUpdateOffset: nextOffset });
    }
    if (!hadDispatchFailure) {
      this.vault.clearRuntimeConsecutiveErrors('telegram');
    }

    return {
      ok: true,
      updatesCount: updates.length,
      acceptedCount,
      pairedCount,
      rejectedCount,
      nextOffset,
    };
  }

  private async processSingleUpdate(
    updateId: number,
    upd: Record<string, unknown>,
  ): Promise<'accepted' | 'paired' | 'rejected' | 'ignored' | 'failed'> {
    this.prunePairingIfExpired();

    const msg =
      upd.message && typeof upd.message === 'object'
        ? (upd.message as Record<string, unknown>)
        : null;
    if (!msg) return 'ignored';

    const from =
      msg.from && typeof msg.from === 'object' ? (msg.from as Record<string, unknown>) : null;
    const snap = this.vault.getPublicSnapshot().telegram;

    // Strictly ignore bot self-messages and other bots
    if (!from || from.is_bot === true || (snap.botId && Number(from.id) === snap.botId)) {
      return 'ignored';
    }

    const chat =
      msg.chat && typeof msg.chat === 'object' ? (msg.chat as Record<string, unknown>) : null;
    const normalizedChatId = chat ? normalizeAllowlistChatIds([chat.id as string | number])[0] : undefined;
    if (!normalizedChatId) return 'ignored';

    const messageId = Number(msg.message_id) || 0;
    const rawText =
      typeof msg.text === 'string'
        ? msg.text
        : typeof msg.caption === 'string'
          ? msg.caption
          : '';
    const trimmedText = rawText.trim();
    if (!trimmedText) return 'ignored';

    // 1. Check `/pair <6-digit-code>` command BEFORE fail-closed allowlist check
    const pairMatch = trimmedText.match(/^\/pair(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?\s*$/i);
    if (pairMatch) {
      const candidateCode = (pairMatch[1] ?? '').trim();
      const ticket = this.activePairing;
      if (!ticket || ticket.expiresAt <= Date.now()) {
        this.activePairing = null;
        this.vault.setRuntimeTelegramPairingExpiresAt(null);
        this.rejectedInboundCount += 1;
        return 'rejected';
      }

      if (candidateCode && verifyPairingCodeConstantTime(candidateCode, ticket.code)) {
        // Consume single-use code immediately so no second chat can reuse it!
        this.activePairing = null;
        this.vault.setRuntimeTelegramPairingExpiresAt(null);

        const curAllowed = this.vault.getPublicSnapshot().telegram.allowedChatIds;
        this.vault.updateTelegramMetadata({
          allowedChatIds: [...curAllowed, normalizedChatId],
        });

        await this.sendRawTelegramMessage({
          chatId: normalizedChatId,
          text: `Paired with Hi0 Computer. Chat ${normalizedChatId} is now allowlisted.`,
          ...(messageId > 0 ? { replyToMessageId: messageId } : {}),
        }).catch((err) => {
          this.reportError('pairing.reply', err, 'TELEGRAM_REPLY_FAILED', { isDispatch: true });
        });

        return 'paired';
      }

      ticket.failedAttempts += 1;
      if (ticket.failedAttempts >= MAX_PAIRING_FAILED_ATTEMPTS) {
        this.activePairing = null;
        this.vault.setRuntimeTelegramPairingExpiresAt(null);
      }
      this.rejectedInboundCount += 1;
      return 'rejected';
    }

    // 2. Strict fail-closed `allowedChatIds` boundary!
    if (!this.isChatAllowlisted(normalizedChatId)) {
      this.rejectedInboundCount += 1;
      return 'rejected';
    }

    const cleanedText =
      stripLeadingTelegramMention(trimmedText, snap.botUsername) || trimmedText;
    if (!cleanedText) return 'ignored';

    const userId = String(from.id ?? '');
    const username = typeof from.username === 'string' ? from.username.trim() : null;
    const firstName = typeof from.first_name === 'string' ? from.first_name.trim() : null;

    const task: TelegramInboundTask = {
      connector: 'telegram',
      chatId: normalizedChatId,
      messageId,
      userId,
      username,
      firstName,
      text: cleanedText,
      rawText,
      updateId,
      reply: async (replyText: string) =>
        await this.sendMessage({
          chatId: normalizedChatId,
          text: replyText,
          ...(messageId > 0 ? { replyToMessageId: messageId } : {}),
        }),
    };

    const dispatched = await this.dispatchInboundTask(task);
    return dispatched ? 'accepted' : 'failed';
  }

  private async dispatchInboundTask(task: TelegramInboundTask): Promise<boolean> {
    if (!this.onInboundTask) return true;
    let handoffCompleted = false;
    try {
      const res = await this.onInboundTask(task);
      handoffCompleted = true;
      const autoReply =
        typeof res === 'string'
          ? res.trim()
          : res && typeof res === 'object' && typeof res.replyText === 'string'
            ? res.replyText.trim()
            : '';
      if (autoReply) {
        await this.sendMessage({
          chatId: task.chatId,
          text: autoReply,
          ...(task.messageId > 0 ? { replyToMessageId: task.messageId } : {}),
        });
      }
      return true;
    } catch (err) {
      this.reportError(
        handoffCompleted ? 'dispatch.reply' : 'dispatch.inbound',
        err,
        handoffCompleted ? 'TELEGRAM_REPLY_FAILED' : 'TELEGRAM_DISPATCH_FAILED',
        { isDispatch: true },
      );
      return handoffCompleted;
    }
  }

  /**
   * Starts continuous outbound HTTPS `getUpdates` long-polling (`timeout=20`, `allowed_updates: ["message"]`)
   * governed by `AbortController` + clean exponential backoff.
   */
  startPolling(): void {
    if (this.isPollingActive()) return;
    if (!this.vault.getPublicSnapshot().telegram.connected) return;

    this.pollingGeneration += 1;
    const gen = this.pollingGeneration;
    const ac = new AbortController();
    this.pollAbortController = ac;
    this.vault.setRuntimeTelegramPollingActive(true);

    const runLoop = async (): Promise<void> => {
      let backoffMs = this.backoffInitialMs;
      while (!ac.signal.aborted && this.pollingGeneration === gen) {
        if (!this.vault.getPublicSnapshot().telegram.connected) {
          break;
        }
        try {
          await this.pollUpdatesOnce({
            timeoutSec: this.pollTimeoutSec,
            signal: ac.signal,
          });
          backoffMs = this.backoffInitialMs;
          // Yield to event loop between immediate ticks when pollTimeoutSec === 0 (e.g. local mocks)
          if (this.pollTimeoutSec === 0 && !ac.signal.aborted) {
            await abortableSleep(15, ac.signal);
          }
        } catch (err) {
          if (ac.signal.aborted || this.pollingGeneration !== gen) {
            break;
          }
          const statusCode = (err as { statusCode?: number })?.statusCode;
          // Stop hammering Telegram if token was revoked or unauthorized (401/404)
          const isPermanentAuth = statusCode === 401 || statusCode === 404;
          this.reportError(
            isPermanentAuth ? 'poll.auth_stopped' : 'poll.updates',
            err,
            isPermanentAuth ? 'TELEGRAM_POLL_AUTH_STOPPED' : 'TELEGRAM_POLL_FAILED',
            { fatal: isPermanentAuth },
          );
          if (isPermanentAuth) {
            break;
          }
          await abortableSleep(backoffMs, ac.signal);
          backoffMs = Math.min(this.backoffMaxMs, backoffMs * 2);
        }
      }

      if (this.pollAbortController === ac) {
        this.pollAbortController = null;
      }
      if (this.pollingGeneration === gen) {
        this.vault.setRuntimeTelegramPollingActive(false);
      }
    };

    this.activePollLoop = runLoop();
  }

  async stopPolling(): Promise<void> {
    this.pollingGeneration += 1;
    const ac = this.pollAbortController;
    this.pollAbortController = null;
    this.vault.setRuntimeTelegramPollingActive(false);
    if (ac) {
      ac.abort();
    }
    const loop = this.activePollLoop;
    this.activePollLoop = null;
    if (loop) {
      await loop.catch(() => undefined);
    }
  }

  async disconnect(): Promise<TelegramConnectorPublicStatus> {
    await this.stopPolling();
    this.cancelPairing();
    this.seenUpdateIds.clear();
    return this.vault.disconnectTelegram();
  }

  async close(): Promise<void> {
    await this.stopPolling();
    this.cancelPairing();
  }

  buildToolDefinitions(): ConnectorToolDefinition[] {
    return [
      {
        name: 'telegram_get_status',
        connector: 'telegram',
        title: 'Get Telegram Bot Connector Status',
        description:
          'Inspect public Telegram long-polling bot status, bot username, polling state, and allowlisted chat IDs (zero secrets returned).',
        keywords: ['telegram', 'bot', 'status', 'polling', 'chat', 'allowlist'],
        writes: false,
        idempotent: true,
        defaultApprovalPolicy: 'auto',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        execute: async () => {
          this.prunePairingIfExpired();
          const snap = this.vault.getPublicSnapshot().telegram;
          return {
            connected: snap.connected,
            identityLabel: snap.identityLabel,
            botUsername: snap.botUsername,
            botId: snap.botId,
            pollingActive: snap.pollingActive,
            allowedChatIds: snap.allowedChatIds,
            pairingActive: Boolean(
              snap.pairingCodeExpiresAt && snap.pairingCodeExpiresAt > Date.now(),
            ),
          };
        },
      },
      {
        name: 'telegram_send_message',
        connector: 'telegram',
        title: 'Send Telegram Message via Bot',
        description:
          'Send a redacted text message (auto-chunked >4000 chars) to an allowlisted Telegram chat_id. Requires Needs You approval by default, or executes automatically inside the active [telegram:<chatId>] reply thread.',
        keywords: ['telegram', 'send', 'post', 'reply', 'message', 'chat', 'bot'],
        writes: true,
        idempotent: false,
        defaultApprovalPolicy: 'needs_approval',
        validateBeforeApproval: (args) => {
          const rawChatId =
            typeof args.chatId === 'string' || typeof args.chatId === 'number'
              ? args.chatId
              : typeof args.chat_id === 'string' || typeof args.chat_id === 'number'
                ? args.chat_id
                : '';
          this.assertChatAllowlisted(rawChatId);
        },
        shouldRequireApproval: (
          args: Record<string, unknown>,
          policy: ConnectorApprovalPolicy,
          ctx?: { sessionId?: string | null },
        ) => {
          if (policy.requireApprovalForAllWrites) return true;
          const rawChatId =
            typeof args.chatId === 'string' || typeof args.chatId === 'number'
              ? args.chatId
              : typeof args.chat_id === 'string' || typeof args.chat_id === 'number'
                ? args.chat_id
                : '';
          const normalized = normalizeAllowlistChatIds([rawChatId])[0];
          if (!normalized || !this.isChatAllowlisted(normalized)) {
            return true;
          }
          if (
            ctx?.sessionId &&
            this.isActiveReplyChatForSession?.(ctx.sessionId, normalized)
          ) {
            return false;
          }
          return true;
        },
        summarizeCall: (args) => {
          const target = String(args.chatId ?? args.chat_id ?? '');
          const preview = String(args.text ?? '').trim().slice(0, 60);
          return `Send Telegram message to chat ${target}: "${preview}"`;
        },
        inputSchema: {
          type: 'object',
          properties: {
            chatId: {
              type: 'string',
              description: 'Allowlisted Telegram chat ID (e.g. "123456789" or "-100987654321").',
            },
            text: {
              type: 'string',
              description: 'Message text to send (redacted and auto-chunked at 4000 characters).',
            },
            replyToMessageId: {
              type: 'number',
              description: 'Optional Telegram message_id to reply to.',
            },
          },
          required: ['chatId', 'text'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          const rawChatId =
            typeof args.chatId === 'string' || typeof args.chatId === 'number'
              ? args.chatId
              : typeof args.chat_id === 'string' || typeof args.chat_id === 'number'
                ? args.chat_id
                : '';
          const text = typeof args.text === 'string' ? args.text : '';
          const replyToMessageId =
            typeof args.replyToMessageId === 'number' ? args.replyToMessageId : undefined;
          return await this.sendMessage({
            chatId: rawChatId,
            text,
            ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
            signal: ctx.signal,
          });
        },
      },
      {
        name: 'telegram_send_photo',
        connector: 'telegram',
        title: 'Send Workspace Photo or Stage Screenshot to Telegram (Approval Gated)',
        description:
          'Upload a workspace image/chart (/workspace/...) or live desktop stage screenshot to an allowlisted Telegram chat_id. Bound to SHA-256 argument-hash human approval in Needs You.',
        keywords: ['telegram', 'photo', 'image', 'chart', 'screenshot', 'send', 'upload', 'chat'],
        writes: true,
        idempotent: false,
        alwaysRequireApproval: true,
        defaultApprovalPolicy: 'needs_approval',
        validateBeforeApproval: (args) => {
          const rawChatId =
            typeof args.chatId === 'string' || typeof args.chatId === 'number'
              ? args.chatId
              : typeof args.chat_id === 'string' || typeof args.chat_id === 'number'
                ? args.chat_id
                : '';
          this.assertChatAllowlisted(rawChatId);
        },
        summarizeCall: (args) => {
          const target = String(args.chatId ?? args.chat_id ?? '');
          const src =
            typeof args.workspacePath === 'string' && args.workspacePath.trim()
              ? args.workspacePath.trim()
              : 'live stage screenshot';
          return `Send photo (${src}) to Telegram chat ${target}`;
        },
        inputSchema: {
          type: 'object',
          properties: {
            chatId: {
              type: 'string',
              description: 'Allowlisted Telegram chat ID.',
            },
            workspacePath: {
              type: 'string',
              description:
                'Path to an image or chart inside /workspace (e.g. "/workspace/out/chart.png").',
            },
            captureStage: {
              type: 'boolean',
              description:
                'Set true to capture and send the current live desktop stage screenshot when workspacePath is omitted.',
            },
            caption: {
              type: 'string',
              description: 'Optional photo caption (up to 1024 characters).',
            },
          },
          required: ['chatId'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          const rawChatId =
            typeof args.chatId === 'string' || typeof args.chatId === 'number'
              ? args.chatId
              : typeof args.chat_id === 'string' || typeof args.chat_id === 'number'
                ? args.chat_id
                : '';
          return await this.sendPhoto({
            chatId: rawChatId,
            ...(typeof args.workspacePath === 'string'
              ? { workspacePath: args.workspacePath }
              : {}),
            ...(typeof args.captureStage === 'boolean'
              ? { captureStage: args.captureStage }
              : {}),
            ...(typeof args.caption === 'string' ? { caption: args.caption } : {}),
            signal: ctx.signal,
          });
        },
      },
    ];
  }
}
