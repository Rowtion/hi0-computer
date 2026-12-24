import type { ManagedAgentHost } from '../managed-agent-host.js';
import { redactSecretText } from '../redaction.js';
import type { HostConnectorVault } from './connector-vault.js';
import {
  isRepoInAllowlist,
  type GitHubAppConnector,
  type GitHubIssueThreadContext,
  type GitHubNotificationPollResult,
} from './github-app-connector.js';

export interface GitHubAutonomyDispatchedTask {
  sessionId: string;
  repo: string;
  issueNumber: number;
  mentionKey: string;
  workspaceSubdir: string;
  triggerAuthor: string | null;
  triggerText: string;
}

export interface GitHubAutonomyBatchResult {
  processed: GitHubAutonomyDispatchedTask[];
  skippedCount: number;
}

export interface GitHubAutonomyWorkflowOptions {
  vault: HostConnectorVault;
  github: GitHubAppConnector;
  onTaskDispatched?: (task: GitHubAutonomyDispatchedTask) => void;
}

export function buildGitHubIssueRoutingTag(repoFullName: string, issueNumber: number): string {
  return `[github:${repoFullName.trim()}#${issueNumber}]`;
}

export function parseGitHubRoutingTagFromTitle(
  title: string,
): { connector: 'github'; repo: string; issueNumber: number } | null {
  const m = title.match(/\[github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\]/);
  if (!m || !m[1] || !m[2]) return null;
  const num = Number(m[2]);
  if (!Number.isInteger(num) || num <= 0) return null;
  return {
    connector: 'github',
    repo: m[1],
    issueNumber: num,
  };
}

export function extractIssueNumberFromGitHubUrl(url: string | null | undefined): number | null {
  if (!url || typeof url !== 'string') return null;
  const m = url.match(/\/(?:issues|pulls|pull)\/(\d+)(?:$|[/?#])/i);
  if (!m || !m[1]) return null;
  const num = Number(m[1]);
  return Number.isInteger(num) && num > 0 ? num : null;
}

/**
 * Checks whether `text` mentions `@<appSlug>`, `@<appSlug>[bot]`, or `<appSlug>[bot]`
 * without false-matching longer handles like `@<appSlug>-other`.
 */
export function containsGitHubBotMention(text: string, appSlug: string): boolean {
  const cleanSlug = appSlug.trim().replace(/\[bot\]$/i, '');
  if (!text || !cleanSlug) return false;
  const escaped = cleanSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentionRe = new RegExp(
    `(?:^|[^A-Za-z0-9_-])(?:@${escaped}(?:\\[bot\\])?|${escaped}\\[bot\\])(?![A-Za-z0-9_-])`,
    'i',
  );
  return mentionRe.test(text);
}

export function buildGitHubWorkspaceSubdir(
  owner: string,
  repoName: string,
  issueNumber: number,
): string {
  const safeOwner = owner.replace(/[^A-Za-z0-9_.-]+/g, '-');
  const safeRepo = repoName.replace(/[^A-Za-z0-9_.-]+/g, '-');
  return `/workspace/gh-${safeOwner}-${safeRepo}-${issueNumber}`;
}

export function buildGitHubAutonomyPrompt(input: {
  appSlug: string;
  context: GitHubIssueThreadContext;
  workspaceSubdir: string;
  triggerText: string;
  triggerAuthor: string | null;
}): string {
  const { appSlug, context, workspaceSubdir, triggerText, triggerAuthor } = input;
  const cleanSlug = appSlug.trim().replace(/\[bot\]$/i, '');
  const kindLabel = context.isPullRequest ? 'Pull Request' : 'Issue';
  const branchName = `hi0/fix-${context.number}`;

  return [
    `[GitHub Autonomous @${cleanSlug}[bot] Mention on ${context.repo}#${context.number} (${kindLabel})]`,
    `Repository: ${context.repo}`,
    `${kindLabel}: #${context.number} — ${redactSecretText(context.title)}`,
    `Triggered by: ${triggerAuthor ? `@${triggerAuthor}` : 'maintainer'}`,
    `Target Container Workspace: ${workspaceSubdir}`,
    `Suggested Branch: ${branchName}`,
    '',
    `--- ${kindLabel} Description ---`,
    redactSecretText(context.body.trim() || '(No description provided)'),
    '',
    '--- Triggering @bot Mention ---',
    redactSecretText(triggerText.trim()),
    '',
    '--- Autonomous Execution Workflow ---',
    `1. Inside the Linux sandbox (hi0_execute), prepare or update ${workspaceSubdir} on branch "${branchName}".`,
    '2. Reproduce the issue or implement the requested change, and run the project test suite inside the Linux container until clean.',
    `3. Discover GitHub connector tools via connector_search_tools and post a concise summary comment on ${context.repo}#${context.number} using connector_call(tool="github_comment_issue").`,
    `4. Submit connector_call(tool="github_git_push", args={ repo: "${context.repo}", branch: "${branchName}", cwd: "${workspaceSubdir}" }) followed by connector_call(tool="github_create_pull_request", args={ repo: "${context.repo}", title: "...", head: "${branchName}", base: "main", body: "Fixes #${context.number}\\n\\n..." }) — both high-risk actions will pause safely in the "Needs You" tray for 1-click SHA-256 human approval.`,
  ].join('\n');
}

/**
 * Autonomous GitHub `@<slug>[bot]` Mention -> Managed Session -> Container Fix/Test -> Approval-Gated PR Workflow.
 *
 * Security & reliability invariants:
 * - Only runs when `autoTriageMentions === true` in `HostConnectorVault`.
 * - Strictly enforces `isRepoInAllowlist` fail-closed before fetching thread details or spawning a session.
 * - Persists `processedMentionIds` ring buffer in AES-256-GCM AAD-protected vault metadata so hub restarts
 *   never double-execute an already-triaged mention.
 */
export class GitHubAutonomyWorkflow {
  private readonly vault: HostConnectorVault;
  private readonly github: GitHubAppConnector;
  private readonly onTaskDispatched?: (task: GitHubAutonomyDispatchedTask) => void;
  private host: ManagedAgentHost | null = null;
  private unsubscribeNotifications: (() => void) | null = null;
  private readonly inFlightMentionKeys = new Set<string>();
  private activeBatchChains = new Set<Promise<GitHubAutonomyBatchResult>>();

  constructor(options: GitHubAutonomyWorkflowOptions) {
    this.vault = options.vault;
    this.github = options.github;
    this.onTaskDispatched = options.onTaskDispatched;
  }

  bindManagedAgentHost(host: ManagedAgentHost): void {
    this.unsubscribeNotifications?.();
    this.host = host;
    this.unsubscribeNotifications = this.github.subscribeNotifications((items) => {
      const p = this.processNotifications(items).finally(() => {
        this.activeBatchChains.delete(p);
      });
      this.activeBatchChains.add(p);
    });
  }

  async flushPendingBatches(): Promise<void> {
    if (this.activeBatchChains.size === 0) return;
    await Promise.allSettled(Array.from(this.activeBatchChains));
  }

  private isBotSelfAuthor(author: string | null, cleanSlug: string): boolean {
    if (!author) return false;
    const low = author.trim().toLowerCase();
    const lowSlug = cleanSlug.toLowerCase();
    return low === lowSlug || low === `${lowSlug}[bot]`;
  }

  async processNotifications(
    items: GitHubNotificationPollResult['items'],
  ): Promise<GitHubAutonomyBatchResult> {
    const host = this.host;
    const snap = this.vault.getPublicSnapshot().github;
    if (
      !host ||
      !snap.connected ||
      !snap.autoTriageMentions ||
      !snap.appSlug ||
      items.length === 0
    ) {
      return { processed: [], skippedCount: items.length };
    }

    const cleanSlug = snap.appSlug.trim().replace(/\[bot\]$/i, '');
    const processed: GitHubAutonomyDispatchedTask[] = [];
    let skippedCount = 0;

    for (const item of items) {
      // 1. Fail-closed per-repository allowlist check BEFORE any network fetch or session creation
      if (!item.repository || !isRepoInAllowlist(item.repository, snap.allowedRepos)) {
        skippedCount += 1;
        continue;
      }

      const issueNumber = extractIssueNumberFromGitHubUrl(item.url);
      if (!issueNumber) {
        skippedCount += 1;
        continue;
      }

      const notifKey = `notif:${item.id}:${item.updatedAt ?? ''}`;
      if (
        this.vault.hasProcessedGitHubMention(notifKey) ||
        this.inFlightMentionKeys.has(notifKey)
      ) {
        skippedCount += 1;
        continue;
      }

      this.inFlightMentionKeys.add(notifKey);
      try {
        const context = await this.github.fetchIssueOrPrContext(item.repository, issueNumber, {
          latestCommentUrl: item.latestCommentUrl,
        });

        const TRUSTED_AUTHOR_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
        let triggerText = '';
        let triggerAuthor: string | null = null;
        let triggerAssociation: string | null = null;
        let mentionKey = '';

        if (
          context.latestComment &&
          !this.isBotSelfAuthor(context.latestComment.author, cleanSlug) &&
          containsGitHubBotMention(context.latestComment.body, cleanSlug)
        ) {
          triggerText = context.latestComment.body;
          triggerAuthor = context.latestComment.author;
          triggerAssociation = context.latestComment.authorAssociation;
          mentionKey = `comment:${context.repo}#${context.number}:${context.latestComment.id}`;
        } else if (
          !this.isBotSelfAuthor(context.author, cleanSlug) &&
          containsGitHubBotMention(`${context.title}\n${context.body}`, cleanSlug)
        ) {
          triggerText = context.body || context.title;
          triggerAuthor = context.author;
          triggerAssociation = context.authorAssociation;
          mentionKey = `issue:${context.repo}#${context.number}`;
        } else {
          skippedCount += 1;
          continue;
        }

        // Security Gate (P1-S8): Fail closed on mentions from untrusted external GitHub authors
        // so public repo passersby cannot remotely prompt-inject the autonomous Managed Agent.
        if (
          !triggerAssociation ||
          !TRUSTED_AUTHOR_ASSOCIATIONS.has(triggerAssociation.toUpperCase())
        ) {
          this.vault.recordProcessedGitHubMention([notifKey, mentionKey]);
          skippedCount += 1;
          continue;
        }

        if (
          this.vault.hasProcessedGitHubMention(mentionKey) ||
          this.inFlightMentionKeys.has(mentionKey)
        ) {
          this.vault.recordProcessedGitHubMention(notifKey);
          skippedCount += 1;
          continue;
        }

        this.inFlightMentionKeys.add(mentionKey);
        try {
          // Persist mention IDs in vault metadata BEFORE submitting turn so restarts never double-run
          this.vault.recordProcessedGitHubMention([notifKey, mentionKey]);

          const tag = buildGitHubIssueRoutingTag(context.repo, context.number);
          const existing = host.listSessions(100).sessions.find((s) => s.title.includes(tag));

          const sessionId = existing
            ? existing.id
            : host.createSession({
                title: `GitHub ${context.repo}#${context.number}: ${context.title.slice(0, 36)} ${tag}`,
              }).id;

          const workspaceSubdir = buildGitHubWorkspaceSubdir(
            context.owner,
            context.repoName,
            context.number,
          );
          const prompt = buildGitHubAutonomyPrompt({
            appSlug: cleanSlug,
            context,
            workspaceSubdir,
            triggerText,
            triggerAuthor,
          });

          await host.submitInput(sessionId, prompt, { mode: 'auto' });

          const taskRecord: GitHubAutonomyDispatchedTask = {
            sessionId,
            repo: context.repo,
            issueNumber: context.number,
            mentionKey,
            workspaceSubdir,
            triggerAuthor,
            triggerText,
          };
          processed.push(taskRecord);
          this.onTaskDispatched?.(taskRecord);
        } finally {
          this.inFlightMentionKeys.delete(mentionKey);
        }
      } catch {
        skippedCount += 1;
      } finally {
        this.inFlightMentionKeys.delete(notifKey);
      }
    }

    return { processed, skippedCount };
  }

  close(): void {
    this.unsubscribeNotifications?.();
    this.unsubscribeNotifications = null;
    this.host = null;
    this.inFlightMentionKeys.clear();
  }
}
