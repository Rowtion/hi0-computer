import type {
  DesktopNotificationEventKind,
  DesktopNotificationTargetView,
} from '@hi0/protocol';
import { supportsLiveViewerEntrypoint, type McpAppHostProfile } from './mcp-app.js';

export const HI0_SHELL_CMD_PREFIX = '__HI0_SHELL_CMD__ ';

export type HostSurfacePreference = 'embedded' | 'standalone';

export type ShellWakeTrigger = 'work' | 'takeover' | 'folder_approval';

export interface ShellWindowWakeCommand {
  action: 'show_window';
  focus: boolean;
  force: boolean;
  reason: ShellWakeTrigger;
  sessionKey?: string;
}

export interface ShellNotifyCommand {
  action: 'notify';
  id: string;
  kind: DesktopNotificationEventKind;
  title: string;
  body: string;
  sessionId?: string;
  approvalId?: string;
  targetView?: DesktopNotificationTargetView;
  timestamp: number;
  isRollup?: boolean;
  rollupCount?: number;
}

/**
 * Two-class host surface routing:
 * - `'embedded'` (Antigravity, ChatGPT · Codex): persistent side-pane / MCP App live viewer first.
 * - `'standalone'` (Claude Desktop, Claude Code TUI, Grok Build, CLI & others): standalone Hi0 window first.
 */
export function classifyHostSurfacePreference(
  hostProfile: McpAppHostProfile | undefined,
): HostSurfacePreference {
  return supportsLiveViewerEntrypoint(hostProfile ?? 'none') ? 'embedded' : 'standalone';
}

/**
 * Decide whether the native desktop shell should reveal/focus the standalone Hi0 window.
 */
export function decideShellWindowWake(input: {
  hostProfile?: McpAppHostProfile;
  trigger: ShellWakeTrigger;
  hasEmbeddedViewer: boolean;
  sessionKey?: string;
}): ShellWindowWakeCommand | null {
  const preference = classifyHostSurfacePreference(input.hostProfile);
  const sessionKey = input.sessionKey?.trim() || undefined;

  if (preference === 'embedded') {
    // Persistent side-pane hosts handle live display in-pane during normal execution.
    if (input.trigger === 'work') {
      return null;
    }
    // Safety fallback: if a blocking takeover or folder approval occurs while no embedded
    // viewer is currently connected, wake & focus the standalone Hi0 window so the user isn't stranded.
    if (input.hasEmbeddedViewer) {
      return null;
    }
    return {
      action: 'show_window',
      focus: true,
      force: true,
      reason: input.trigger,
      ...(sessionKey ? { sessionKey } : {}),
    };
  }

  // Standalone-first hosts: passive wake on work start (no focus steal, respects per-session dismissal),
  // active focus wake on blocking human intervention.
  if (input.trigger === 'work') {
    return {
      action: 'show_window',
      focus: false,
      force: false,
      reason: 'work',
      ...(sessionKey ? { sessionKey } : {}),
    };
  }

  return {
    action: 'show_window',
    focus: true,
    force: true,
    reason: input.trigger,
    ...(sessionKey ? { sessionKey } : {}),
  };
}

export function formatShellWindowCommand(cmd: ShellWindowWakeCommand): string {
  return `${HI0_SHELL_CMD_PREFIX}${JSON.stringify(cmd)}\n`;
}

function formatShellNotificationCommand(cmd: ShellNotifyCommand): string {
  return `${HI0_SHELL_CMD_PREFIX}${JSON.stringify(cmd)}\n`;
}

export function emitShellWindowWake(
  cmd: ShellWindowWakeCommand,
  options: {
    write?: (line: string) => void;
    env?: NodeJS.ProcessEnv;
  } = {},
): boolean {
  const env = options.env ?? process.env;
  if (!options.write && !(env.HI0_SHELL_PID ?? '').trim()) {
    return false;
  }
  const line = formatShellWindowCommand(cmd);
  if (options.write) {
    options.write(line);
  } else {
    process.stdout.write(line);
  }
  return true;
}

export function emitShellNotification(
  cmd: ShellNotifyCommand,
  options: {
    write?: (line: string) => void;
    env?: NodeJS.ProcessEnv;
  } = {},
): boolean {
  const env = options.env ?? process.env;
  if (!options.write && !(env.HI0_SHELL_PID ?? '').trim()) {
    return false;
  }
  const line = formatShellNotificationCommand(cmd);
  if (options.write) {
    options.write(line);
  } else {
    process.stdout.write(line);
  }
  return true;
}
