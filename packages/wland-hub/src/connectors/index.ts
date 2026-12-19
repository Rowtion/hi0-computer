import type { FxAgentHostTool } from '@hi0/managed-agent';
import type { ManagedAgentHost } from '../managed-agent-host.js';
import { redactSecretText } from '../redaction.js';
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
  buildBotGitAuthor,
  HostConnectorVault,
  normalizeAllowlistChannels,
  normalizeAllowlistRepos,
  type BotGitAuthor,
  type ConnectorActorType,
  type ConnectorApprovalPolicy,
  type ConnectorId,
  type ConnectorPublicSnapshot,
  type GitHubConnectorPublicStatus,
  type GitHubConnectorSecrets,
  type HostConnectorVaultOptions,
  type SlackConnectorPublicStatus,
  type SlackConnectorSecrets,
} from './connector-vault.js';
import {
  buildGitHubAppManifest,
  ConnectorHttpError,
  DEFAULT_GITHUB_API_BASE,
  DEFAULT_GITHUB_WEB_BASE,
  GitHubAppConnector,
  isRepoInAllowlist,
  renderGitHubManifestLaunchHtml,
  sanitizeGitHubAppName,
  signGitHubAppJwt,
  type BuildGitHubAppManifestInput,
  type GitHubAppConnectorOptions,
  type GitHubAppManifest,
  type GitHubInstallationSummary,
  type GitHubNotificationPollResult,
  type GitPushExecFn,
  type GitPushExecInput,
} from './github-app-connector.js';
import {
  buildSlackAppManifestYaml,
  buildSlackManifestUrl,
  DEFAULT_SLACK_API_BASE,
  DEFAULT_SLACK_APPS_NEW_BASE,
  SlackSocketConnector,
  type BuildSlackManifestOptions,
  type SlackInboundRoutingMetadata,
  type SlackInboundTask,
  type SlackInboundTaskHandler,
  type SlackInboundTaskResult,
  type SlackSocketConnectorOptions,
} from './slack-socket-connector.js';

export {
  buildBotGitAuthor,
  buildGitHubAppManifest,
  buildSlackAppManifestYaml,
  buildSlackManifestUrl,
  canonicalJson,
  computeConnectorApprovalHash,
  ConnectorApprovalLedger,
  ConnectorBroker,
  ConnectorHttpError,
  createConnectorAgentTools,
  DEFAULT_GITHUB_API_BASE,
  DEFAULT_GITHUB_WEB_BASE,
  DEFAULT_SLACK_API_BASE,
  DEFAULT_SLACK_APPS_NEW_BASE,
  GitHubAppConnector,
  HostConnectorVault,
  isRepoInAllowlist,
  normalizeAllowlistChannels,
  normalizeAllowlistRepos,
  renderGitHubManifestLaunchHtml,
  sanitizeGitHubAppName,
  signGitHubAppJwt,
  SlackSocketConnector,
  tokenizeForBm25,
  type BotGitAuthor,
  type BuildGitHubAppManifestInput,
  type BuildSlackManifestOptions,
  type ConnectorActorType,
  type ConnectorApprovalItem,
  type ConnectorApprovalPolicy,
  type ConnectorApprovalStatus,
  type ConnectorCallOutcome,
  type ConnectorId,
  type ConnectorPublicSnapshot,
  type ConnectorToolDefinition,
  type ConnectorToolExecutionContext,
  type ConnectorToolSchema,
  type ConnectorToolSearchHit,
  type GitHubAppConnectorOptions,
  type GitHubAppManifest,
  type GitHubConnectorPublicStatus,
  type GitHubConnectorSecrets,
  type GitHubInstallationSummary,
  type GitHubNotificationPollResult,
  type GitPushExecFn,
  type GitPushExecInput,
  type HostConnectorVaultOptions,
  type SlackConnectorPublicStatus,
  type SlackConnectorSecrets,
  type SlackInboundRoutingMetadata,
  type SlackInboundTask,
  type SlackInboundTaskHandler,
  type SlackInboundTaskResult,
  type SlackSocketConnectorOptions,
};

export interface CreateConnectorSubsystemOptions {
  dataDir?: string;
  masterKey?: Buffer | string;
  githubApiBase?: string;
  githubWebBase?: string;
  gitRemoteBase?: string;
  slackApiBase?: string;
  fetchImpl?: typeof fetch;
  gitExecImpl?: GitPushExecFn;
  getWorkspaceDir?: () => string | undefined;
  onSlackInboundTask?: SlackInboundTaskHandler;
  autoConnectSlackOnBoot?: boolean;
}

export interface ConnectorSubsystem {
  vault: HostConnectorVault;
  github: GitHubAppConnector;
  slack: SlackSocketConnector;
  broker: ConnectorBroker;
  agentTools: FxAgentHostTool[];
  bindManagedAgentHost: (host: ManagedAgentHost) => void;
  close: () => Promise<void>;
}

function buildSlackThreadRoutingTag(channel: string, threadTs: string): string {
  return `[slack:${channel}:${threadTs}]`;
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

export function createConnectorSubsystem(
  options: CreateConnectorSubsystemOptions = {},
): ConnectorSubsystem {
  const vault = new HostConnectorVault({
    dataDir: options.dataDir,
    masterKey: options.masterKey,
  });

  const github = new GitHubAppConnector({
    vault,
    githubApiBase: options.githubApiBase,
    githubWebBase: options.githubWebBase,
    gitRemoteBase: options.gitRemoteBase,
    fetchImpl: options.fetchImpl,
    gitExecImpl: options.gitExecImpl,
    getWorkspaceDir: options.getWorkspaceDir,
  });

  const slack = new SlackSocketConnector({
    vault,
    slackApiBase: options.slackApiBase,
    fetchImpl: options.fetchImpl,
    onInboundTask: options.onSlackInboundTask,
    autoReconnect: Boolean(options.autoConnectSlackOnBoot),
  });

  const broker = new ConnectorBroker({ vault });
  broker.registerTools(github.buildToolDefinitions());
  broker.registerTools(slack.buildToolDefinitions());

  const agentTools = createConnectorAgentTools(broker);
  let unbindHostEvents: (() => void) | null = null;

  if (vault.getPublicSnapshot().github.connected && vault.getPublicSnapshot().github.etagPollerEnabled) {
    github.startPoller();
  }

  if (options.autoConnectSlackOnBoot && vault.getPublicSnapshot().slack.connected) {
    void slack.connectSocketMode().catch(() => undefined);
  }

  function bindManagedAgentHost(host: ManagedAgentHost): void {
    if (options.onSlackInboundTask) {
      // Custom handler explicitly supplied (e.g. unit tests); preserve it
      return;
    }

    // Track active turn routing metadata by sessionId for instant stateless reply routing on `turn.completed`
    const sessionRouting = new Map<string, { channel: string; threadTs: string }>();

    unbindHostEvents?.();
    unbindHostEvents = host.subscribeEvents((ev) => {
      if (ev.type !== 'turn.completed' && ev.type !== 'turn.failed') return;
      const detail = host.getSession(ev.sessionId);
      const route =
        sessionRouting.get(ev.sessionId) ??
        (detail ? parseSlackRoutingTagFromTitle(detail.title) : null);
      if (!route) return;

      if (ev.type === 'turn.completed') {
        const messages = detail?.messages ?? [];
        let lastAssistantText = '';
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const msg = messages[i];
          if (msg && msg.role === 'assistant' && msg.text.trim()) {
            lastAssistantText = msg.text.trim();
            break;
          }
        }
        if (lastAssistantText) {
          void slack
            .postThreadReply({
              channel: route.channel,
              threadTs: route.threadTs,
              text: redactSecretText(lastAssistantText),
            })
            .catch(() => undefined);
        }
      } else if (ev.type === 'turn.failed' && !ev.cancelled) {
        void slack
          .postThreadReply({
            channel: route.channel,
            threadTs: route.threadTs,
            text: `Hi0 turn failed: ${redactSecretText(ev.error || 'unknown error')}`,
          })
          .catch(() => undefined);
      }
    });

    slack.setInboundTaskHandler(async (task) => {
      const status = host.getStatus();
      if (!status.configured) {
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

      sessionRouting.set(sessionId, {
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

  async function close(): Promise<void> {
    unbindHostEvents?.();
    unbindHostEvents = null;
    github.close();
    await slack.close();
    broker.close();
  }

  return {
    vault,
    github,
    slack,
    broker,
    agentTools,
    bindManagedAgentHost,
    close,
  };
}
