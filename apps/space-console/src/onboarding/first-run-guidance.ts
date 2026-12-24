import type { MessageKey } from '../i18n';
import type { McpOsUser } from '../stores/mcp-clients-store';
import type { LiveWorkspaceOutput } from '../types/activity';
import { isBuiltinClientId, type BuiltinClientId } from './ai-agents';

export const FIRST_RUN_DISMISSED_STORAGE_KEY = 'hi0.firstRunCard.v1.dismissed';

export const FIRST_RUN_VERIFICATION_PROMPT_KEY: MessageKey = 'idle.firstRun.verifyPromptText';

export type StarterPromptCategoryId = 'browser' | 'terminal' | 'file-output' | 'visual-check';

export interface FirstRunStarterPrompt {
  id: StarterPromptCategoryId;
  categoryKey: MessageKey;
  titleKey: MessageKey;
  promptKey: MessageKey;
}

export const FIRST_RUN_STARTER_PROMPTS: readonly FirstRunStarterPrompt[] = [
  {
    id: 'browser',
    categoryKey: 'idle.firstRun.starter.browser.category',
    titleKey: 'idle.firstRun.starter.browser.title',
    promptKey: 'idle.firstRun.starter.browser.prompt',
  },
  {
    id: 'terminal',
    categoryKey: 'idle.firstRun.starter.terminal.category',
    titleKey: 'idle.firstRun.starter.terminal.title',
    promptKey: 'idle.firstRun.starter.terminal.prompt',
  },
  {
    id: 'file-output',
    categoryKey: 'idle.firstRun.starter.fileOutput.category',
    titleKey: 'idle.firstRun.starter.fileOutput.title',
    promptKey: 'idle.firstRun.starter.fileOutput.prompt',
  },
  {
    id: 'visual-check',
    categoryKey: 'idle.firstRun.starter.visualCheck.category',
    titleKey: 'idle.firstRun.starter.visualCheck.title',
    promptKey: 'idle.firstRun.starter.visualCheck.prompt',
  },
];

export function readFirstRunDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(FIRST_RUN_DISMISSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeFirstRunDismissed(dismissed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (dismissed) {
      window.localStorage.setItem(FIRST_RUN_DISMISSED_STORAGE_KEY, 'true');
    } else {
      window.localStorage.removeItem(FIRST_RUN_DISMISSED_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document !== 'undefined') {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

export interface FirstRunVerificationInput {
  embedMode: boolean;
  dismissed: boolean;
  mcpUsers?: readonly McpOsUser[];
  connectedAgents: ReadonlyArray<{ id: string; name: string }>;
  recentlyConnectedClientIds?: readonly BuiltinClientId[];
  recentOutputs: readonly LiveWorkspaceOutput[];
  initialHasActivity?: boolean;
}

export interface FirstRunVerificationState {
  shouldShowCard: boolean;
  verified: boolean;
  verifiedAgentName: string | null;
  totalActionCount: number;
  activeHintClientIds: BuiltinClientId[];
}

/**
 * Computes first-run verification card visibility, live verification status from
 * `McpOsUser.lastSeenAt` / `actionCount`, and active Tier-1 restart hint targets.
 */
export function resolveFirstRunVerificationState(
  input: FirstRunVerificationInput,
): FirstRunVerificationState {
  const users = input.mcpUsers ?? [];
  const agentUsers = users.filter((u) => u.role === 'agent' && u.enabled);

  let verifiedUser: McpOsUser | null = null;
  let totalActionCount = 0;
  for (const user of agentUsers) {
    const count = typeof user.actionCount === 'number' && user.actionCount > 0 ? user.actionCount : 0;
    totalActionCount += count;
    if (!verifiedUser && (user.lastSeenAt !== null || count > 0)) {
      verifiedUser = user;
    }
  }

  const verified = verifiedUser !== null;
  const hasFileOutputs = input.recentOutputs.some((item) => !item.isDirectory);
  const shouldShowCard =
    !input.embedMode &&
    !input.dismissed &&
    !hasFileOutputs &&
    !input.initialHasActivity;

  const seen = new Set<BuiltinClientId>();
  const activeHintClientIds: BuiltinClientId[] = [];
  for (const id of input.recentlyConnectedClientIds ?? []) {
    if (isBuiltinClientId(id) && !seen.has(id)) {
      seen.add(id);
      activeHintClientIds.push(id);
    }
  }
  for (const agent of input.connectedAgents) {
    if (isBuiltinClientId(agent.id) && !seen.has(agent.id)) {
      seen.add(agent.id);
      activeHintClientIds.push(agent.id);
    }
  }

  return {
    shouldShowCard,
    verified,
    verifiedAgentName: verifiedUser ? verifiedUser.displayName || verifiedUser.id : null,
    totalActionCount,
    activeHintClientIds,
  };
}
