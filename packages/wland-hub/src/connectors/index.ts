import type { FxAgentHostTool } from '@hi0/managed-agent';
import { runPhasedTeardown } from '../lifecycle.js';
import type { ManagedAgentHost } from '../managed-agent-host.js';
import { redactSecretText } from '../redaction.js';
import type { WindowsVaultProtectionRuntime } from '../windows-vault-protection.js';
import {
  canonicalJson,
  computeConnectorApprovalHash,
  ConnectorApprovalLedger,
  ConnectorBroker,
  createConnectorAgentTools,
  tokenizeForBm25,
  type ConnectorApprovalItem,
  type ConnectorApprovalStatus,
  type ConnectorCallOutcome,
  type ConnectorToolDefinition,
  type ConnectorToolExecutionContext,
  type ConnectorToolSchema,
  type ConnectorToolSearchHit,
} from './connector-broker.js';
import {
  ConnectorHttpError,
  fetchWithConnectorTimeout,
} from './connector-http.js';
import {
  handlePhase2ConnectorRoutes,
  type Phase2ConnectorHttpRouteDeps,
} from './connector-http-routes.js';
import {
  reportConnectorError,
  type ConnectorErrorEvent,
  type ConnectorErrorReporter,
} from './connector-telemetry.js';
import {
  buildBotGitAuthor,
  HostConnectorVault,
  normalizeAllowlistChannels,
  normalizeAllowlistChatIds,
  normalizeAllowlistRepos,
  normalizeProcessedMentionIds,
  TELEGRAM_SECRET_AAD,
  type BotGitAuthor,
  type ConnectorActorType,
  type ConnectorApprovalPolicy,
  type ConnectorId,
  type ConnectorPublicSnapshot,
  type ConnectorRuntimeHealth,
  type ConnectorVaultInitError,
  type GitHubConnectorPublicStatus,
  type GitHubConnectorSecrets,
  type HostConnectorVaultOptions,
  type SlackConnectorPublicStatus,
  type SlackConnectorSecrets,
  type TelegramConnectorPublicStatus,
  type TelegramConnectorSecrets,
} from './connector-vault.js';
import {
  buildGitHubAppManifest,
  GitHubAppConnector,
  isRepoInAllowlist,
  renderGitHubManifestLaunchHtml,
  sanitizeGitHubAppName,
  signGitHubAppJwt,
  type BuildGitHubAppManifestInput,
  type GitHubAppConnectorOptions,
  type GitHubAppManifest,
  type GitHubInstallationSummary,
  type GitHubIssueCommentSnapshot,
  type GitHubIssueThreadContext,
  type GitHubNotificationPollResult,
  type GitPushExecFn,
  type GitPushExecInput,
} from './github-app-connector.js';
import {
  buildGitHubAutonomyPrompt,
  buildGitHubIssueRoutingTag,
  buildGitHubWorkspaceSubdir,
  containsGitHubBotMention,
  extractIssueNumberFromGitHubUrl,
  GitHubAutonomyWorkflow,
  type GitHubAutonomyBatchResult,
  type GitHubAutonomyDispatchedTask,
  type GitHubAutonomyWorkflowOptions,
} from './github-autonomy-workflow.js';
import {
  buildSlackAppManifestYaml,
  buildSlackManifestUrl,
  SlackSocketConnector,
  type BuildSlackManifestOptions,
  type SlackInboundRoutingMetadata,
  type SlackInboundTask,
  type SlackInboundTaskHandler,
  type SlackInboundTaskResult,
  type SlackSocketConnectorOptions,
} from './slack-socket-connector.js';
import {
  chunkTelegramMessage,
  isChatIdInAllowlist,
  TELEGRAM_MAX_MESSAGE_CHUNK_CHARS,
  TelegramPollingConnector,
  verifyPairingCodeConstantTime,
  type TelegramInboundRoutingMetadata,
  type TelegramInboundTask,
  type TelegramInboundTaskHandler,
  type TelegramInboundTaskResult,
  type TelegramPairingSessionInfo,
  type TelegramPollingConnectorOptions,
  type TelegramPollTickResult,
} from './telegram-polling-connector.js';

export {
  buildBotGitAuthor,
  buildGitHubAppManifest,
  buildGitHubAutonomyPrompt,
  buildGitHubIssueRoutingTag,
  buildGitHubWorkspaceSubdir,
  buildSlackAppManifestYaml,
  buildSlackManifestUrl,
  canonicalJson,
  chunkTelegramMessage,
  computeConnectorApprovalHash,
  ConnectorApprovalLedger,
  ConnectorBroker,
  ConnectorHttpError,
  containsGitHubBotMention,
  createConnectorAgentTools,
  extractIssueNumberFromGitHubUrl,
  fetchWithConnectorTimeout,
  GitHubAppConnector,
  GitHubAutonomyWorkflow,
  handlePhase2ConnectorRoutes,
  HostConnectorVault,
  isChatIdInAllowlist,
  isRepoInAllowlist,
  normalizeAllowlistChannels,
  normalizeAllowlistChatIds,
  normalizeAllowlistRepos,
  normalizeProcessedMentionIds,
  renderGitHubManifestLaunchHtml,
  sanitizeGitHubAppName,
  signGitHubAppJwt,
  SlackSocketConnector,
  TELEGRAM_MAX_MESSAGE_CHUNK_CHARS,
  TELEGRAM_SECRET_AAD,
  TelegramPollingConnector,
  tokenizeForBm25,
  verifyPairingCodeConstantTime,
  type BotGitAuthor,
  type BuildGitHubAppManifestInput,
  type BuildSlackManifestOptions,
  type ConnectorActorType,
  type ConnectorApprovalItem,
  type ConnectorApprovalPolicy,
  type ConnectorApprovalStatus,
  type ConnectorCallOutcome,
  type ConnectorErrorEvent,
  type ConnectorErrorReporter,
  type ConnectorId,
  type ConnectorPublicSnapshot,
  type ConnectorRuntimeHealth,
  type ConnectorToolDefinition,
  type ConnectorToolExecutionContext,
  type ConnectorToolSchema,
  type ConnectorToolSearchHit,
  type GitHubAppConnectorOptions,
  type GitHubAppManifest,
  type GitHubAutonomyBatchResult,
  type GitHubAutonomyDispatchedTask,
  type GitHubAutonomyWorkflowOptions,
  type GitHubConnectorPublicStatus,
  type GitHubConnectorSecrets,
  type GitHubInstallationSummary,
  type GitHubIssueCommentSnapshot,
  type GitHubIssueThreadContext,
  type GitHubNotificationPollResult,
  type GitPushExecFn,
  type GitPushExecInput,
  type HostConnectorVaultOptions,
  type Phase2ConnectorHttpRouteDeps,
  type SlackConnectorPublicStatus,
  type SlackConnectorSecrets,
  type SlackInboundRoutingMetadata,
  type SlackInboundTask,
  type SlackInboundTaskHandler,
  type SlackInboundTaskResult,
  type SlackSocketConnectorOptions,
  type TelegramConnectorPublicStatus,
  type TelegramConnectorSecrets,
  type TelegramInboundRoutingMetadata,
  type TelegramInboundTask,
  type TelegramInboundTaskHandler,
  type TelegramInboundTaskResult,
  type TelegramPairingSessionInfo,
  type TelegramPollingConnectorOptions,
  type TelegramPollTickResult,
};

export interface CreateConnectorSubsystemOptions {
  dataDir?: string;
  masterKey?: Buffer | string;
  vaultProtection?: WindowsVaultProtectionRuntime;
  /** When true, defers disk loading and background worker startup until `warmupAsync()` is called. */
  deferLoad?: boolean;
  githubApiBase?: string;
  githubWebBase?: string;
  gitRemoteBase?: string;
  slackApiBase?: string;
  telegramApiBase?: string;
  telegramPollTimeoutSec?: number;
  telegramBackoffInitialMs?: number;
  connectorHttpTimeoutMs?: number;
  slackWsHandshakeTimeoutMs?: number;
  slackReconnectDelayMs?: number;
  slackReconnectMaxDelayMs?: number;
  slackReconnectJitterRatio?: number;
  fetchImpl?: typeof fetch;
  gitExecImpl?: GitPushExecFn;
  getWorkspaceDir?: () => string | undefined;
  captureStagePhoto?: () => Promise<Buffer | null>;
  onSlackInboundTask?: SlackInboundTaskHandler;
  onTelegramInboundTask?: TelegramInboundTaskHandler;
  onGitHubAutonomyTask?: (task: GitHubAutonomyDispatchedTask) => void;
  onError?: ConnectorErrorReporter;
  autoConnectSlackOnBoot?: boolean;
  autoConnectTelegramOnBoot?: boolean;
}

export interface ConnectorSubsystem {
  vault: HostConnectorVault;
  github: GitHubAppConnector;
  githubAutonomy: GitHubAutonomyWorkflow;
  slack: SlackSocketConnector;
  telegram: TelegramPollingConnector;
  broker: ConnectorBroker;
  agentTools: FxAgentHostTool[];
  bindManagedAgentHost: (host: ManagedAgentHost) => void;
  warmupAsync: () => Promise<void>;
  getVaultError: () => ConnectorVaultInitError | null;
  close: (options?: { timeoutMs?: number }) => Promise<void>;
}

function buildSlackThreadRoutingTag(channel: string, threadTs: string): string {
  return `[slack:${channel}:${threadTs}]`;
}

export function buildTelegramChatRoutingTag(chatId: string): string {
  return `[telegram:${chatId}]`;
}

/**
 * Parses Anthropic-style stateless session routing metadata embedded in a Managed Session title.
 */
export function parseSlackRoutingTagFromTitle(
  title: string,
): { connector: 'slack'; channel: string; threadTs: string } | null {
  const m = title.match(/\[slack:([^:\]]+):([^\]]+)\]/);
  if (!m || !m[1] || !m[2]) return null;
  return {
    connector: 'slack',
    channel: m[1],
    threadTs: m[2],
  };
}

export function parseTelegramRoutingTagFromTitle(
  title: string,
): { connector: 'telegram'; chatId: string; replyToMessageId?: number } | null {
  const m = title.match(/\[telegram:(-?\d{1,20})\]/);
  if (!m || !m[1]) return null;
  return {
    connector: 'telegram',
    chatId: m[1],
  };
}

export function createConnectorSubsystem(
  options: CreateConnectorSubsystemOptions = {},
): ConnectorSubsystem {
  const vault = new HostConnectorVault({
    dataDir: options.dataDir,
    masterKey: options.masterKey,
    vaultProtection: options.vaultProtection,
    deferLoad: options.deferLoad,
  });

  const github = new GitHubAppConnector({
    vault,
    githubApiBase: options.githubApiBase,
    githubWebBase: options.githubWebBase,
    gitRemoteBase: options.gitRemoteBase,
    fetchImpl: options.fetchImpl,
    httpTimeoutMs: options.connectorHttpTimeoutMs,
    gitExecImpl: options.gitExecImpl,
    getWorkspaceDir: options.getWorkspaceDir,
    onError: options.onError,
  });

  const githubAutonomy = new GitHubAutonomyWorkflow({
    vault,
    github,
    onTaskDispatched: options.onGitHubAutonomyTask,
  });

  const slack = new SlackSocketConnector({
    vault,
    slackApiBase: options.slackApiBase,
    fetchImpl: options.fetchImpl,
    httpTimeoutMs: options.connectorHttpTimeoutMs,
    wsHandshakeTimeoutMs: options.slackWsHandshakeTimeoutMs,
    onInboundTask: options.onSlackInboundTask,
    onError: options.onError,
    autoReconnect: Boolean(options.autoConnectSlackOnBoot),
    reconnectDelayMs: options.slackReconnectDelayMs,
    reconnectMaxDelayMs: options.slackReconnectMaxDelayMs,
    reconnectJitterRatio: options.slackReconnectJitterRatio,
  });

  const telegram = new TelegramPollingConnector({
    vault,
    telegramApiBase: options.telegramApiBase,
    fetchImpl: options.fetchImpl,
    httpTimeoutMs: options.connectorHttpTimeoutMs,
    pollTimeoutSec: options.telegramPollTimeoutSec,
    backoffInitialMs: options.telegramBackoffInitialMs,
    getWorkspaceDir: options.getWorkspaceDir,
    captureStagePhoto: options.captureStagePhoto,
    onInboundTask: options.onTelegramInboundTask,
    onError: options.onError,
  });

  const broker = new ConnectorBroker({ vault });
  broker.registerTools(github.buildToolDefinitions());
  broker.registerTools(slack.buildToolDefinitions());
  broker.registerTools(telegram.buildToolDefinitions());

  const agentTools = createConnectorAgentTools(broker);
  let unbindHostEvents: (() => void) | null = null;
  let closed = false;
  let workersStarted = false;

  function startConfiguredWorkers(): void {
    if (closed || workersStarted) return;
    workersStarted = true;
    const snap = vault.getPublicSnapshot();
    if (
      snap.github.connected &&
      (snap.github.etagPollerEnabled || snap.github.autoTriageMentions)
    ) {
      github.startPoller();
    }

    if (options.autoConnectSlackOnBoot && snap.slack.connected) {
      void slack.connectSocketMode().catch((err) => {
        reportConnectorError({
          vault,
          connector: 'slack',
          operation: 'socket.boot_connect',
          err,
          fallbackCode: 'SLACK_BOOT_CONNECT_FAILED',
          onError: options.onError,
        });
        slack.scheduleReconnect(err);
      });
    }

    if (options.autoConnectTelegramOnBoot && snap.telegram.connected) {
      telegram.startPolling();
    }
  }

  if (!options.deferLoad) {
    startConfiguredWorkers();
  }

  async function warmupAsync(): Promise<void> {
    if (closed) return;
    await vault.warmupAsync();
    if (closed) return;
    startConfiguredWorkers();
  }

  function getVaultError(): ConnectorVaultInitError | null {
    return vault.getInitError();
  }

  function bindManagedAgentHost(host: ManagedAgentHost): void {
    // Wire GitHub `@<slug>[bot]` ETag mention poller -> Autonomous Managed Session workflow
    githubAutonomy.bindManagedAgentHost(host);

    // Track active turn routing metadata by sessionId for instant stateless reply routing on `turn.completed`
    const slackSessionRouting = new Map<string, { channel: string; threadTs: string }>();
    const telegramSessionRouting = new Map<
      string,
      { chatId: string; replyToMessageId?: number }
    >();

    telegram.setActiveReplyChatPredicate((sessionId, chatId) => {
      if (!sessionId) return false;
      const inMem = telegramSessionRouting.get(sessionId);
      if (inMem) return inMem.chatId === chatId;
      const summary = host.getSessionSummary
        ? host.getSessionSummary(sessionId)
        : host.getSession(sessionId);
      const parsed = summary ? parseTelegramRoutingTagFromTitle(summary.title) : null;
      return parsed?.chatId === chatId;
    });

    unbindHostEvents?.();
    unbindHostEvents = host.subscribeEvents((ev) => {
      if (ev.type !== 'turn.completed' && ev.type !== 'turn.failed') return;
      const summary = host.getSessionSummary
        ? host.getSessionSummary(ev.sessionId)
        : host.getSession(ev.sessionId);

      const resolveLastAssistantText = (): string => {
        if (ev.type !== 'turn.completed') return '';
        if (ev.message && ev.message.role === 'assistant' && ev.message.text.trim()) {
          return ev.message.text.trim();
        }
        const recentMessages = host.listRecentMessages
          ? host.listRecentMessages(ev.sessionId, 10)
          : (host.getSession(ev.sessionId)?.messages ?? []);
        for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
          const msg = recentMessages[i];
          if (msg && msg.role === 'assistant' && msg.text.trim()) {
            return msg.text.trim();
          }
        }
        return '';
      };

      // 1. Slack thread reply routing
      if (!options.onSlackInboundTask) {
        const slackRoute =
          slackSessionRouting.get(ev.sessionId) ??
          (summary ? parseSlackRoutingTagFromTitle(summary.title) : null);
        if (slackRoute) {
          if (ev.type === 'turn.completed') {
            const lastAssistantText = resolveLastAssistantText();
            if (lastAssistantText) {
              void slack
                .postThreadReply({
                  channel: slackRoute.channel,
                  threadTs: slackRoute.threadTs,
                  text: redactSecretText(lastAssistantText),
                })
                .catch((err) => {
                  reportConnectorError({
                    vault,
                    connector: 'slack',
                    operation: 'reply.turn_completed',
                    err,
                    fallbackCode: 'SLACK_REPLY_FAILED',
                    isDispatch: true,
                    onError: options.onError,
                  });
                });
            }
          } else if (ev.type === 'turn.failed' && !ev.cancelled) {
            void slack
              .postThreadReply({
                channel: slackRoute.channel,
                threadTs: slackRoute.threadTs,
                text: `Hi0 turn failed: ${redactSecretText(ev.error || 'unknown error')}`,
              })
              .catch((err) => {
                reportConnectorError({
                  vault,
                  connector: 'slack',
                  operation: 'reply.turn_failed',
                  err,
                  fallbackCode: 'SLACK_REPLY_FAILED',
                  isDispatch: true,
                  onError: options.onError,
                });
              });
          }
        }
      }

      // 2. Telegram allowlisted chat reply routing (redacted & auto-chunked >4000 chars)
      if (!options.onTelegramInboundTask) {
        const tgRoute =
          telegramSessionRouting.get(ev.sessionId) ??
          (summary ? parseTelegramRoutingTagFromTitle(summary.title) : null);
        if (tgRoute) {
          if (ev.type === 'turn.completed') {
            const lastAssistantText = resolveLastAssistantText();
            if (lastAssistantText) {
              void telegram
                .sendMessage({
                  chatId: tgRoute.chatId,
                  text: redactSecretText(lastAssistantText),
                  ...(tgRoute.replyToMessageId && tgRoute.replyToMessageId > 0
                    ? { replyToMessageId: tgRoute.replyToMessageId }
                    : {}),
                })
                .catch((err) => {
                  reportConnectorError({
                    vault,
                    connector: 'telegram',
                    operation: 'reply.turn_completed',
                    err,
                    fallbackCode: 'TELEGRAM_REPLY_FAILED',
                    isDispatch: true,
                    onError: options.onError,
                  });
                });
            }
          } else if (ev.type === 'turn.failed' && !ev.cancelled) {
            void telegram
              .sendMessage({
                chatId: tgRoute.chatId,
                text: `Hi0 turn failed: ${redactSecretText(ev.error || 'unknown error')}`,
                ...(tgRoute.replyToMessageId && tgRoute.replyToMessageId > 0
                  ? { replyToMessageId: tgRoute.replyToMessageId }
                  : {}),
              })
              .catch((err) => {
                reportConnectorError({
                  vault,
                  connector: 'telegram',
                  operation: 'reply.turn_failed',
                  err,
                  fallbackCode: 'TELEGRAM_REPLY_FAILED',
                  isDispatch: true,
                  onError: options.onError,
                });
              });
          }
        }
      }
    });

    if (!options.onSlackInboundTask) {
      slack.setInboundTaskHandler(async (task) => {
        await host.ensureVaultReady?.().catch(() => false);
        if (!host.isConfigured()) {
          await task.replyInThread(
            'Hi0 Managed Agent has no active model provider configured yet. Open Hi0 Settings -> Agent & Models to connect one.',
          );
          return;
        }

        const tag = buildSlackThreadRoutingTag(task.channel, task.threadTs);
        const existing = host
          .listSessions(50)
          .sessions.find((s) => s.title.includes(tag));

        const sessionId = existing
          ? existing.id
          : host.createSession({
              title: `Slack ${task.text.slice(0, 36)} ${tag}`,
            }).id;

        slackSessionRouting.set(sessionId, {
          channel: task.channel,
          threadTs: task.threadTs,
        });

        await host.submitInput(
          sessionId,
          `[Slack @Hi0 mention from <@${task.user}> in channel ${task.channel}, thread ${task.threadTs}]\n${task.text}`,
          { mode: 'auto' },
        );
      });
    }

    if (!options.onTelegramInboundTask) {
      telegram.setInboundTaskHandler(async (task) => {
        await host.ensureVaultReady?.().catch(() => false);
        if (!host.isConfigured()) {
          await task.reply(
            'Hi0 Managed Agent has no active model provider configured yet. Open Hi0 Settings -> Agent & Models to connect one.',
          );
          return;
        }

        const tag = buildTelegramChatRoutingTag(task.chatId);
        const existing = host
          .listSessions(50)
          .sessions.find((s) => s.title.includes(tag));

        const senderLabel = task.username
          ? `@${task.username}`
          : task.firstName || `user:${task.userId}`;

        const sessionId = existing
          ? existing.id
          : host.createSession({
              title: `Telegram ${senderLabel} ${task.text.slice(0, 28)} ${tag}`,
            }).id;

        telegramSessionRouting.set(sessionId, {
          chatId: task.chatId,
          ...(task.messageId > 0 ? { replyToMessageId: task.messageId } : {}),
        });

        await host.submitInput(
          sessionId,
          `[Telegram message from ${senderLabel} in chat ${task.chatId}]\n${task.text}`,
          { mode: 'auto' },
        );
      });
    }
  }

  let closePromise: Promise<void> | null = null;

  function close(closeOptions?: { timeoutMs?: number }): Promise<void> {
    if (!closePromise) {
      closed = true;
      const socketTimeoutMs =
        typeof closeOptions?.timeoutMs === 'number' &&
        Number.isFinite(closeOptions.timeoutMs) &&
        closeOptions.timeoutMs > 0
          ? closeOptions.timeoutMs
          : 1_500;
      closePromise = (async () => {
        try {
          await runPhasedTeardown([
            {
              name: 'connectors-sync',
              timeoutMs: socketTimeoutMs,
              steps: [
                {
                  name: 'connectors.unbindHostEvents',
                  run: () => {
                    unbindHostEvents?.();
                    unbindHostEvents = null;
                  },
                },
                { name: 'githubAutonomy.close', run: () => githubAutonomy.close() },
                { name: 'github.close', run: () => github.close() },
              ],
            },
            {
              name: 'connectors-sockets',
              timeoutMs: socketTimeoutMs,
              steps: [
                { name: 'slack.close', run: () => slack.close() },
                { name: 'telegram.close', run: () => telegram.close() },
              ],
            },
            {
              name: 'connectors-cursors',
              timeoutMs: socketTimeoutMs,
              steps: [
                { name: 'vault.flushCursors', run: () => vault.flushCursors() },
              ],
            },
          ]);
        } finally {
          broker.close();
        }
      })();
    }
    return closePromise;
  }

  return {
    vault,
    github,
    githubAutonomy,
    slack,
    telegram,
    broker,
    agentTools,
    bindManagedAgentHost,
    warmupAsync,
    getVaultError,
    close,
  };
}
