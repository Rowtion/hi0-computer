import WebSocket from 'ws';
import { redactSecretText } from '../redaction.js';
import type { ConnectorToolDefinition } from './connector-broker.js';
import type {
  ConnectorApprovalPolicy,
  HostConnectorVault,
  SlackConnectorPublicStatus,
} from './connector-vault.js';

export const DEFAULT_SLACK_API_BASE = 'https://slack.com/api';
export const DEFAULT_SLACK_APPS_NEW_BASE = 'https://api.slack.com/apps';
const MAX_DEDUP_KEYS = 512;

export interface BuildSlackManifestOptions {
  appName?: string;
  botDisplayName?: string;
  description?: string;
}

export function buildSlackAppManifestYaml(options: BuildSlackManifestOptions = {}): string {
  const appName = (options.appName?.trim() || 'Hi0').replace(/["\r\n]/g, '');
  const botName = (options.botDisplayName?.trim() || 'Hi0')
    .replace(/^@+/, '')
    .replace(/["\r\n]/g, '');
  const description = (
    options.description?.trim() ||
    'Local Managed Computer Agent with isolated Wayland sandbox and human approval gates.'
  ).replace(/["\r\n]/g, '');

  return [
    'display_information:',
    `  name: "${appName}"`,
    `  description: "${description}"`,
    'features:',
    '  bot_user:',
    `    display_name: "${botName}"`,
    '    always_online: true',
    '  assistant_view:',
    `    assistant_description: "${description}"`,
    '    suggested_prompts:',
    '      - title: "Inspect repository"',
    '        message: "Check open pull requests and summarize blocking issues."',
    '      - title: "Generate deliverable"',
    '        message: "Run the analysis in Hi0 sandbox and post the summary back in this thread."',
    'oauth_config:',
    '  scopes:',
    '    bot:',
    '      - app_mentions:read',
    '      - assistant:write',
    '      - chat:write',
    '      - channels:history',
    '      - im:history',
    '      - files:write',
    'settings:',
    '  event_subscriptions:',
    '    bot_events:',
    '      - app_mention',
    '      - message.im',
    '      - assistant_thread_started',
    '  interactivity:',
    '    is_enabled: true',
    '  org_deploy_enabled: false',
    '  socket_mode_enabled: true',
    '  token_rotation_enabled: false',
  ].join('\n');
}

/**
 * Generates a 1-click Slack App Manifest creation URL (`socket_mode_enabled: true`, `@Hi0` bot user, `assistant_view`).
 */
export function buildSlackManifestUrl(
  options: BuildSlackManifestOptions & { slackAppsBase?: string } = {},
): { manifestUrl: string; manifestYaml: string } {
  const manifestYaml = buildSlackAppManifestYaml(options);
  const base = (options.slackAppsBase ?? DEFAULT_SLACK_APPS_NEW_BASE).replace(/\/+$/g, '');
  const manifestUrl = `${base}?new_app=1&manifest_yaml=${encodeURIComponent(manifestYaml)}`;
  return { manifestUrl, manifestYaml };
}

export interface SlackInboundRoutingMetadata {
  connector: 'slack';
  channel: string;
  threadTs: string;
  user: string;
  teamId?: string | null;
}

export interface SlackInboundTask extends SlackInboundRoutingMetadata {
  text: string;
  rawText: string;
  envelopeId: string;
  eventTs: string;
  replyInThread: (replyText: string) => Promise<{ ok: true; channel: string; ts: string }>;
}

export type SlackInboundTaskResult =
  | void
  | string
  | {
      replyText?: string;
      sessionId?: string;
    };

export type SlackInboundTaskHandler = (
  task: SlackInboundTask,
) => Promise<SlackInboundTaskResult> | SlackInboundTaskResult;

export interface SlackSocketConnectorOptions {
  vault: HostConnectorVault;
  slackApiBase?: string;
  fetchImpl?: typeof fetch;
  onInboundTask?: SlackInboundTaskHandler;
  autoReconnect?: boolean;
  reconnectDelayMs?: number;
}

function addBoundedKey(set: Set<string>, key: string): boolean {
  if (set.has(key)) return false;
  set.add(key);
  if (set.size > MAX_DEDUP_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  return true;
}

function stripLeadingBotMention(text: string, botUserId: string | null): string {
  let out = text.trim();
  if (botUserId) {
    const exactRe = new RegExp(`^<@${botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}>\\s*`, 'i');
    out = out.replace(exactRe, '').trim();
  }
  return out;
}

export class SlackSocketConnector {
  private readonly vault: HostConnectorVault;
  private slackApiBase: string;
  private readonly fetchImpl: typeof fetch;
  private onInboundTask?: SlackInboundTaskHandler;
  private readonly autoReconnect: boolean;
  private readonly reconnectDelayMs: number;

  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closing = false;
  private readonly seenEnvelopeIds = new Set<string>();
  private readonly seenEventKeys = new Set<string>();
  private readonly invitedChannels = new Set<string>();

  constructor(options: SlackSocketConnectorOptions) {
    this.vault = options.vault;
    this.slackApiBase = (options.slackApiBase ?? DEFAULT_SLACK_API_BASE).replace(/\/+$/g, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onInboundTask = options.onInboundTask;
    this.autoReconnect = options.autoReconnect ?? false;
    this.reconnectDelayMs = Math.max(250, options.reconnectDelayMs ?? 2_000);
  }

  setEndpoints(endpoints: { slackApiBase?: string }): void {
    if (endpoints.slackApiBase) {
      this.slackApiBase = endpoints.slackApiBase.replace(/\/+$/g, '');
    }
  }

  setInboundTaskHandler(handler: SlackInboundTaskHandler | undefined): void {
    this.onInboundTask = handler;
  }

  isSocketConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  private requireSecrets(): { xappToken: string; xoxbToken: string } {
    const secrets = this.vault.getSlackSecrets();
    if (!secrets?.xappToken || !secrets?.xoxbToken) {
      const err = new Error('Slack @Hi0 connector is not configured.') as Error & {
        code?: string;
        statusCode?: number;
      };
      err.code = 'SLACK_NOT_CONNECTED';
      err.statusCode = 400;
      throw err;
    }
    return secrets;
  }

  private isChannelInvitedOrAllowed(channel: string): boolean {
    const clean = channel.trim().replace(/^#/, '');
    if (!clean) return false;
    // Direct messages with @Hi0 are always user-initiated 1:1 conversations
    if (clean.startsWith('D')) return true;
    const allowed = this.vault.getPublicSnapshot().slack.allowedChannels;
    if (allowed.length > 0) {
      return allowed.some((item) => item.toLowerCase() === clean.toLowerCase());
    }
    return this.invitedChannels.has(clean);
  }

  async verifyBotIdentity(): Promise<{
    ok: boolean;
    botUserId: string | null;
    teamName: string | null;
    identityLabel: string;
    error?: string;
  }> {
    const { xoxbToken } = this.requireSecrets();
    const res = await this.fetchImpl(`${this.slackApiBase}/auth.test`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${xoxbToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || data.ok === false) {
      const errStr =
        typeof data.error === 'string' ? data.error : `Slack auth.test HTTP ${res.status}`;
      return {
        ok: false,
        botUserId: null,
        teamName: null,
        identityLabel: this.vault.getPublicSnapshot().slack.identityLabel ?? '@Hi0',
        error: redactSecretText(errStr),
      };
    }

    const botUserId = typeof data.user_id === 'string' ? data.user_id : null;
    const teamName = typeof data.team === 'string' ? data.team : null;
    const userLabel =
      typeof data.user === 'string' && data.user.trim()
        ? `@${data.user.trim().replace(/^@+/, '')}`
        : (this.vault.getPublicSnapshot().slack.identityLabel ?? '@Hi0');

    this.vault.updateSlackMetadata({
      botUserId,
      teamName,
      identityLabel: userLabel,
      lastVerifiedAt: Date.now(),
    });

    return {
      ok: true,
      botUserId,
      teamName,
      identityLabel: userLabel,
    };
  }

  /**
   * Opens outbound zero-public-IP Slack Socket Mode WebSocket via `POST apps.connections.open`.
   */
  async connectSocketMode(): Promise<{
    ok: true;
    url: string;
    status: SlackConnectorPublicStatus;
  }> {
    const { xappToken } = this.requireSecrets();
    this.closing = false;
    await this.disconnectSocket();
    this.closing = false;

    // Best-effort auth.test so we know our own botUserId for self-message filtering
    if (!this.vault.getPublicSnapshot().slack.botUserId) {
      await this.verifyBotIdentity().catch(() => undefined);
    }

    const res = await this.fetchImpl(`${this.slackApiBase}/apps.connections.open`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${xappToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });
    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || payload.ok === false || typeof payload.url !== 'string' || !payload.url) {
      const reason =
        typeof payload.error === 'string'
          ? payload.error
          : `Slack apps.connections.open failed (HTTP ${res.status})`;
      const err = new Error(redactSecretText(reason)) as Error & {
        code?: string;
        statusCode?: number;
      };
      err.code = 'SLACK_SOCKET_OPEN_FAILED';
      err.statusCode = 502;
      throw err;
    }

    const wsUrl = payload.url;
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      let settled = false;

      const onOpen = () => {
        settled = true;
        this.ws = socket;
        this.vault.setRuntimeSlackSocketConnected(true);
        resolve();
      };

      const onError = (err: Error) => {
        if (!settled) {
          settled = true;
          this.vault.setRuntimeSlackSocketConnected(false);
          reject(err);
        }
      };

      socket.once('open', onOpen);
      socket.once('error', onError);

      socket.on('message', (rawBuf) => {
        const text =
          typeof rawBuf === 'string'
            ? rawBuf
            : Buffer.isBuffer(rawBuf)
              ? rawBuf.toString('utf8')
              : Buffer.from(rawBuf as ArrayBuffer).toString('utf8');
        this.handleSocketFrame(socket, text);
      });

      socket.on('close', () => {
        if (this.ws === socket) {
          this.ws = null;
          this.vault.setRuntimeSlackSocketConnected(false);
        }
        if (!this.closing && this.autoReconnect && this.vault.getPublicSnapshot().slack.connected) {
          this.scheduleReconnect();
        }
      });
    });

    return {
      ok: true,
      url: wsUrl,
      status: this.vault.getPublicSnapshot().slack,
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closing) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closing || !this.vault.getPublicSnapshot().slack.connected) return;
      void this.connectSocketMode().catch(() => undefined);
    }, this.reconnectDelayMs);
    this.reconnectTimer.unref?.();
  }

  private handleSocketFrame(socket: WebSocket, rawText: string): void {
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      frame = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    // 1. Immediately ACK every frame carrying an `envelope_id` before any async dispatch!
    const envelopeId = typeof frame.envelope_id === 'string' ? frame.envelope_id.trim() : '';
    if (envelopeId && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ envelope_id: envelopeId }));
    }

    // 2. Handle Slack graceful rotation disconnect request
    if (frame.type === 'disconnect') {
      if (!this.closing && this.autoReconnect) {
        this.scheduleReconnect();
      }
      return;
    }

    if (!envelopeId) return;

    // 3. Deduplicate Socket Mode envelope retries
    if (!addBoundedKey(this.seenEnvelopeIds, envelopeId)) {
      return;
    }

    if (frame.type !== 'events_api') return;
    const payload =
      frame.payload && typeof frame.payload === 'object'
        ? (frame.payload as Record<string, unknown>)
        : null;
    if (!payload) return;

    const eventId = typeof payload.event_id === 'string' ? payload.event_id.trim() : '';
    const event =
      payload.event && typeof payload.event === 'object'
        ? (payload.event as Record<string, unknown>)
        : null;
    if (!event) return;

    const eventType = typeof event.type === 'string' ? event.type : '';
    const subtype = typeof event.subtype === 'string' ? event.subtype : '';
    const botUserId = this.vault.getPublicSnapshot().slack.botUserId;
    const senderUser = typeof event.user === 'string' ? event.user.trim() : '';

    // 4. Strictly ignore bot self-messages, message edits/deletions, and non-human events
    if (
      Boolean(event.bot_id) ||
      subtype === 'bot_message' ||
      subtype === 'message_changed' ||
      subtype === 'message_deleted' ||
      !senderUser ||
      (botUserId && senderUser === botUserId)
    ) {
      return;
    }

    const channel = typeof event.channel === 'string' ? event.channel.trim() : '';
    const eventTs = typeof event.ts === 'string' ? event.ts.trim() : '';
    if (!channel || !eventTs) return;

    const channelType = typeof event.channel_type === 'string' ? event.channel_type : '';
    const isAppMention = eventType === 'app_mention';
    const isDirectMessage =
      eventType === 'message' && !subtype && (channelType === 'im' || channel.startsWith('D'));

    if (!isAppMention && !isDirectMessage) {
      return;
    }

    // Deduplicate identical event deliveries across reconnects (`event_id` or `channel:ts`)
    const dedupEventKey = eventId || `${channel}:${eventTs}`;
    if (!addBoundedKey(this.seenEventKeys, dedupEventKey)) {
      return;
    }

    // Enforce optional explicit `allowedChannels` boundary for non-DM channels BEFORE recording invitation
    const allowedChannels = this.vault.getPublicSnapshot().slack.allowedChannels;
    if (
      allowedChannels.length > 0 &&
      !channel.startsWith('D') &&
      !allowedChannels.some((c) => c.toLowerCase() === channel.toLowerCase())
    ) {
      return;
    }

    // Record channel as invited only after passing the fail-closed `allowedChannels` filter
    this.invitedChannels.add(channel);

    const rawMsgText = typeof event.text === 'string' ? event.text : '';
    const cleanedText = stripLeadingBotMention(rawMsgText, botUserId) || rawMsgText.trim();
    if (!cleanedText) return;

    const threadTs =
      typeof event.thread_ts === 'string' && event.thread_ts.trim()
        ? event.thread_ts.trim()
        : eventTs;
    const teamId = typeof payload.team_id === 'string' ? payload.team_id : null;

    const task: SlackInboundTask = {
      connector: 'slack',
      channel,
      threadTs,
      user: senderUser,
      teamId,
      text: cleanedText,
      rawText: rawMsgText,
      envelopeId,
      eventTs,
      replyInThread: async (replyText: string) =>
        await this.postThreadReply({
          channel,
          threadTs,
          text: replyText,
        }),
    };

    void this.dispatchInboundTask(task);
  }

  private async dispatchInboundTask(task: SlackInboundTask): Promise<void> {
    if (!this.onInboundTask) return;
    try {
      const res = await this.onInboundTask(task);
      const autoReply =
        typeof res === 'string'
          ? res.trim()
          : res && typeof res === 'object' && typeof res.replyText === 'string'
            ? res.replyText.trim()
            : '';
      if (autoReply) {
        await this.postThreadReply({
          channel: task.channel,
          threadTs: task.threadTs,
          text: autoReply,
        });
      }
    } catch {
      // Never crash WebSocket loop on downstream task error
    }
  }

  /**
   * Posts a message or thread reply as `@Hi0` using `xoxbToken` (`chat.postMessage`).
   */
  async postThreadReply(input: {
    channel: string;
    text: string;
    threadTs?: string;
  }): Promise<{ ok: true; channel: string; ts: string }> {
    const { xoxbToken } = this.requireSecrets();
    const channel = input.channel.trim().replace(/^#/, '');
    const text = redactSecretText(input.text.trim());
    if (!channel || !text) {
      const err = new Error('Both channel and non-empty text are required.') as Error & {
        code?: string;
        statusCode?: number;
      };
      err.code = 'INVALID_SLACK_MESSAGE';
      err.statusCode = 400;
      throw err;
    }

    const res = await this.fetchImpl(`${this.slackApiBase}/chat.postMessage`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${xoxbToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel,
        text,
        ...(input.threadTs && input.threadTs.trim() ? { thread_ts: input.threadTs.trim() } : {}),
      }),
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || data.ok === false) {
      const reason =
        typeof data.error === 'string'
          ? data.error
          : `Slack chat.postMessage failed (HTTP ${res.status})`;
      const err = new Error(redactSecretText(reason)) as Error & {
        code?: string;
        statusCode?: number;
      };
      err.code = 'SLACK_API_ERROR';
      err.statusCode = 502;
      throw err;
    }

    return {
      ok: true,
      channel: typeof data.channel === 'string' ? data.channel : channel,
      ts: typeof data.ts === 'string' ? data.ts : (input.threadTs ?? ''),
    };
  }

  async readThreadMessages(input: {
    channel: string;
    threadTs: string;
    limit?: number;
  }): Promise<Array<{ user: string | null; text: string; ts: string }>> {
    const { xoxbToken } = this.requireSecrets();
    const channel = input.channel.trim().replace(/^#/, '');
    const threadTs = input.threadTs.trim();
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 20)));
    if (!channel || !threadTs) {
      const err = new Error('channel and threadTs are required.') as Error & {
        code?: string;
        statusCode?: number;
      };
      err.code = 'INVALID_SLACK_THREAD';
      err.statusCode = 400;
      throw err;
    }
    if (!this.isChannelInvitedOrAllowed(channel)) {
      const err = new Error(
        `Slack channel "${channel}" is not in the invited or allowlisted channels.`,
      ) as Error & {
        code?: string;
        statusCode?: number;
      };
      err.code = 'CHANNEL_NOT_ALLOWLISTED';
      err.statusCode = 403;
      throw err;
    }

    const url = `${this.slackApiBase}/conversations.replies?channel=${encodeURIComponent(channel)}&ts=${encodeURIComponent(threadTs)}&limit=${limit}`;
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${xoxbToken}`,
      },
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || data.ok === false) {
      const reason =
        typeof data.error === 'string'
          ? data.error
          : `Slack conversations.replies failed (HTTP ${res.status})`;
      const err = new Error(redactSecretText(reason)) as Error & {
        code?: string;
        statusCode?: number;
      };
      err.code = 'SLACK_API_ERROR';
      err.statusCode = 502;
      throw err;
    }

    const messages = Array.isArray(data.messages) ? data.messages : [];
    return messages
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
      .map((m) => ({
        user: typeof m.user === 'string' ? m.user : null,
        text: redactSecretText(typeof m.text === 'string' ? m.text : ''),
        ts: typeof m.ts === 'string' ? m.ts : '',
      }));
  }

  async testConnection(): Promise<{
    ok: boolean;
    latencyMs: number;
    identityLabel: string | null;
    teamName: string | null;
    botUserId: string | null;
    socketConnected: boolean;
    error?: string;
  }> {
    const started = Date.now();
    try {
      const auth = await this.verifyBotIdentity();
      if (!auth.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          identityLabel: auth.identityLabel,
          teamName: null,
          botUserId: null,
          socketConnected: this.isSocketConnected(),
          error: auth.error,
        };
      }
      if (!this.isSocketConnected()) {
        await this.connectSocketMode();
      }
      return {
        ok: true,
        latencyMs: Date.now() - started,
        identityLabel: auth.identityLabel,
        teamName: auth.teamName,
        botUserId: auth.botUserId,
        socketConnected: this.isSocketConnected(),
      };
    } catch (err) {
      const snap = this.vault.getPublicSnapshot().slack;
      return {
        ok: false,
        latencyMs: Date.now() - started,
        identityLabel: snap.identityLabel,
        teamName: snap.teamName,
        botUserId: snap.botUserId,
        socketConnected: this.isSocketConnected(),
        error: redactSecretText(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  buildToolDefinitions(): ConnectorToolDefinition[] {
    return [
      {
        name: 'slack_read_thread',
        connector: 'slack',
        title: 'Read Slack Thread Replies',
        description: 'Read recent replies in a Slack thread where @Hi0 was invited or mentioned.',
        keywords: ['slack', 'thread', 'read', 'history', 'messages', 'conversation'],
        writes: false,
        idempotent: true,
        inputSchema: {
          type: 'object',
          properties: {
            channel: { type: 'string', description: 'Slack channel ID (e.g. "C01234567").' },
            threadTs: {
              type: 'string',
              description: 'Thread root timestamp (e.g. "1734567890.000100").',
            },
            limit: { type: 'number', description: 'Max messages to fetch (1-100, default 20).' },
          },
          required: ['channel', 'threadTs'],
          additionalProperties: false,
        },
        execute: async (args) => {
          return await this.readThreadMessages({
            channel: typeof args.channel === 'string' ? args.channel : '',
            threadTs: typeof args.threadTs === 'string' ? args.threadTs : '',
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          });
        },
      },
      {
        name: 'slack_post_message',
        connector: 'slack',
        title: 'Post Slack Reply as @Hi0',
        description:
          'Post a message or thread reply as @Hi0 in an invited/allowlisted Slack channel or DM. Posting to an uninvited channel automatically pauses for Needs You approval.',
        keywords: ['slack', 'post', 'send', 'reply', 'message', 'thread', 'channel', 'hi0'],
        writes: true,
        idempotent: false,
        shouldRequireApproval: (args: Record<string, unknown>, policy: ConnectorApprovalPolicy) => {
          const ch = typeof args.channel === 'string' ? args.channel : '';
          if (!this.isChannelInvitedOrAllowed(ch)) {
            return policy.requireApprovalForUninvitedChannel;
          }
          return false;
        },
        summarizeCall: (args) =>
          `Post as @Hi0 in Slack channel ${String(args.channel ?? '')}${args.threadTs ? ` (thread ${String(args.threadTs)})` : ''}`,
        inputSchema: {
          type: 'object',
          properties: {
            channel: { type: 'string', description: 'Slack channel or DM ID.' },
            text: { type: 'string', description: 'Message text posted as @Hi0.' },
            threadTs: {
              type: 'string',
              description: 'Optional thread timestamp for in-thread reply.',
            },
          },
          required: ['channel', 'text'],
          additionalProperties: false,
        },
        execute: async (args) => {
          return await this.postThreadReply({
            channel: typeof args.channel === 'string' ? args.channel : '',
            text: typeof args.text === 'string' ? args.text : '',
            ...(typeof args.threadTs === 'string' ? { threadTs: args.threadTs } : {}),
          });
        },
      },
      {
        name: 'slack_post_uninvited_channel',
        connector: 'slack',
        title: 'Post to Uninvited Slack Channel (Approval Gated)',
        description:
          'Post an announcement as @Hi0 to a Slack channel outside the invited/allowlisted set. Bound to SHA-256 argument-hash human approval in Needs You.',
        keywords: ['slack', 'uninvited', 'channel', 'announce', 'broadcast', 'post', 'approval'],
        writes: true,
        idempotent: false,
        summarizeCall: (args) =>
          `Post to uninvited Slack channel ${String(args.channel ?? '')}: "${String(args.text ?? '').slice(0, 60)}"`,
        inputSchema: {
          type: 'object',
          properties: {
            channel: { type: 'string', description: 'Target Slack channel ID.' },
            text: { type: 'string', description: 'Message text posted as @Hi0.' },
            threadTs: { type: 'string', description: 'Optional thread timestamp.' },
          },
          required: ['channel', 'text'],
          additionalProperties: false,
        },
        execute: async (args) => {
          return await this.postThreadReply({
            channel: typeof args.channel === 'string' ? args.channel : '',
            text: typeof args.text === 'string' ? args.text : '',
            ...(typeof args.threadTs === 'string' ? { threadTs: args.threadTs } : {}),
          });
        },
      },
    ];
  }

  async disconnectSocket(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.ws;
    this.ws = null;
    this.vault.setRuntimeSlackSocketConnected(false);
    if (!socket) return;

    await new Promise<void>((resolve) => {
      if (socket.readyState === WebSocket.CLOSED) {
        socket.removeAllListeners();
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(fallbackTimer);
        socket.removeAllListeners();
        resolve();
      };
      const fallbackTimer = setTimeout(() => {
        try {
          socket.terminate();
        } catch {
          // Ignore terminate error
        }
        done();
      }, 1_000);
      fallbackTimer.unref?.();
      socket.once('close', done);
      try {
        socket.close();
      } catch {
        done();
      }
    });
  }

  async disconnect(): Promise<SlackConnectorPublicStatus> {
    await this.disconnectSocket();
    this.seenEnvelopeIds.clear();
    this.seenEventKeys.clear();
    this.invitedChannels.clear();
    return this.vault.disconnectSlack();
  }

  async close(): Promise<void> {
    await this.disconnectSocket();
  }
}
