import type { MessageKey, MessageVars } from '../i18n';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  detail: string;
  advice?: string;
  code?: string;
  params?: Record<string, string | number | boolean>;
  meta?: Record<string, unknown>;
}

interface DoctorCodeKeys {
  detail: MessageKey;
  advice?: MessageKey;
}

const DOCTOR_CHECK_LABEL_KEYS: Record<string, MessageKey> = {
  'node-version': 'settings.diagnostics.check.nodeVersion.label',
  'vm-runtime': 'settings.diagnostics.check.vmRuntime.label',
  'hub-health': 'settings.diagnostics.check.hubHealth.label',
  'mcp-clients': 'settings.diagnostics.check.mcpClients.label',
  'agent-skill': 'settings.diagnostics.check.agentSkill.label',
};

const DOCTOR_CODE_KEYS: Record<string, DoctorCodeKeys> = {
  node_ok: {
    detail: 'settings.diagnostics.check.nodeOk.detail',
  },
  node_too_old: {
    detail: 'settings.diagnostics.check.nodeTooOld.detail',
    advice: 'settings.diagnostics.check.nodeTooOld.advice',
  },
  vm_apple_not_installed: {
    detail: 'settings.diagnostics.check.vmAppleNotInstalled.detail',
    advice: 'settings.diagnostics.check.vmAppleNotInstalled.advice',
  },
  vm_apple_daemon_stopped: {
    detail: 'settings.diagnostics.check.vmAppleDaemonStopped.detail',
    advice: 'settings.diagnostics.check.vmAppleDaemonStopped.advice',
  },
  vm_apple_image_missing: {
    detail: 'settings.diagnostics.check.vmAppleImageMissing.detail',
    advice: 'settings.diagnostics.check.vmAppleImageMissing.advice',
  },
  vm_apple_ready: {
    detail: 'settings.diagnostics.check.vmAppleReady.detail',
  },
  vm_wsl2_unavailable: {
    detail: 'settings.diagnostics.check.vmWsl2Unavailable.detail',
    advice: 'settings.diagnostics.check.vmWsl2Unavailable.advice',
  },
  vm_wsl2_ready: {
    detail: 'settings.diagnostics.check.vmWsl2Ready.detail',
  },
  vm_wsl2_distro_missing: {
    detail: 'settings.diagnostics.check.vmWsl2DistroMissing.detail',
    advice: 'settings.diagnostics.check.vmWsl2DistroMissing.advice',
  },
  vm_cli_not_installed: {
    detail: 'settings.diagnostics.check.vmCliNotInstalled.detail',
    advice: 'settings.diagnostics.check.vmCliNotInstalled.advice',
  },
  vm_cli_daemon_unreachable: {
    detail: 'settings.diagnostics.check.vmCliDaemonUnreachable.detail',
    advice: 'settings.diagnostics.check.vmCliDaemonUnreachable.advice',
  },
  vm_cli_ready: {
    detail: 'settings.diagnostics.check.vmCliReady.detail',
  },
  hub_http_error: {
    detail: 'settings.diagnostics.check.hubHttpError.detail',
    advice: 'settings.diagnostics.check.hubHttpError.advice',
  },
  hub_booting: {
    detail: 'settings.diagnostics.check.hubBooting.detail',
    advice: 'settings.diagnostics.check.hubBooting.advice',
  },
  hub_ready: {
    detail: 'settings.diagnostics.check.hubReady.detail',
  },
  hub_unreachable: {
    detail: 'settings.diagnostics.check.hubUnreachable.detail',
    advice: 'settings.diagnostics.check.hubUnreachable.advice',
  },
  mcp_none_detected: {
    detail: 'settings.diagnostics.check.mcpNoneDetected.detail',
    advice: 'settings.diagnostics.check.mcpNoneDetected.advice',
  },
  mcp_none_connected: {
    detail: 'settings.diagnostics.check.mcpNoneConnected.detail',
    advice: 'settings.diagnostics.check.mcpNoneConnected.advice',
  },
  mcp_partial_connected: {
    detail: 'settings.diagnostics.check.mcpPartialConnected.detail',
    advice: 'settings.diagnostics.check.mcpPartialConnected.advice',
  },
  mcp_all_connected: {
    detail: 'settings.diagnostics.check.mcpAllConnected.detail',
  },
  skill_installed: {
    detail: 'settings.diagnostics.check.skillInstalled.detail',
  },
  skill_partial: {
    detail: 'settings.diagnostics.check.skillPartial.detail',
    advice: 'settings.diagnostics.check.skillInstall.advice',
  },
  skill_missing: {
    detail: 'settings.diagnostics.check.skillMissing.detail',
    advice: 'settings.diagnostics.check.skillInstall.advice',
  },
};

export interface LocalizedDoctorCheck {
  label: string;
  detail: string;
  advice?: string;
}

/**
 * Translate a `DoctorCheckItem` using its structured `id`, `code`, and `params`.
 * Falls back to backend-provided English `label`, `detail`, and `advice` when unknown.
 */
export function localizeDoctorCheck(
  item: DoctorCheckItem,
  translate: (key: MessageKey, vars?: MessageVars) => string,
): LocalizedDoctorCheck {
  const vars: MessageVars | undefined = item.params;
  const labelKey = DOCTOR_CHECK_LABEL_KEYS[item.id];
  const label =
    labelKey && (item.id !== 'vm-runtime' || typeof vars?.runtime === 'string')
      ? translate(labelKey, vars)
      : item.label;

  const codeEntry = item.code ? DOCTOR_CODE_KEYS[item.code] : undefined;
  const detail = codeEntry ? translate(codeEntry.detail, vars) : item.detail;
  const advice = codeEntry?.advice ? translate(codeEntry.advice, vars) : item.advice;

  return {
    label,
    detail,
    ...(advice ? { advice } : {}),
  };
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  platform: string;
  arch: string;
  runtimeKind: string;
  hubUrl: string;
  checks: DoctorCheckItem[];
  clients?: {
    detected: number;
    connected: number;
  };
}

export const HI0_DOCS_URL = 'https://hi0.app';
export const HI0_ISSUES_URL = 'https://github.com/Rowtion/hi0-computer/issues/new';

const INLINE_BACKTICK_RE = /`([^`\r\n]+)`/g;
const KNOWN_CLI_FALLBACK_RE =
  /\b((?:brew|pnpm|npx|npm|wsl|container|docker|podman)\s+[A-Za-z0-9._/@:-]+(?:\s+[A-Za-z0-9._/@:-]+)*)/g;

/**
 * Extract actionable command snippets from a `DoctorCheckItem.advice` string.
 * Prefers backtick-delimited commands and falls back to well-known CLI patterns
 * (e.g. `brew install --cask container`).
 */
export function extractAdviceCommands(advice?: string): string[] {
  if (!advice) return [];
  const results: string[] = [];
  const seen = new Set<string>();

  for (const match of advice.matchAll(INLINE_BACKTICK_RE)) {
    const cmd = match[1]?.trim();
    if (cmd && !seen.has(cmd)) {
      seen.add(cmd);
      results.push(cmd);
    }
  }
  if (results.length > 0) return results;

  for (const match of advice.matchAll(KNOWN_CLI_FALLBACK_RE)) {
    const cmd = match[1]?.trim().replace(/[).,;:]+$/, '');
    if (cmd && !seen.has(cmd)) {
      seen.add(cmd);
      results.push(cmd);
    }
  }
  return results;
}

/**
 * Returns the default local log directory path for display/copying when
 * `window.hi0Native?.openLogsFolder` is unavailable (browser mode).
 */
export function resolvePlatformLogPath(platform?: string): string {
  const normalized = (platform ?? '').toLowerCase();
  if (normalized === 'darwin' || normalized === 'macos' || normalized.includes('mac')) {
    return '~/Library/Logs/Hi0';
  }
  if (normalized === 'win32' || normalized === 'windows' || normalized.includes('win')) {
    return '%LOCALAPPDATA%\\Hi0Computer\\logs';
  }
  if (normalized === 'linux' || normalized.includes('linux')) {
    return '~/.local/share/hi0-computer/logs';
  }
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
    if (ua.includes('mac')) return '~/Library/Logs/Hi0';
    if (ua.includes('win')) return '%LOCALAPPDATA%\\Hi0Computer\\logs';
  }
  return '~/.local/share/hi0-computer/logs';
}

/**
 * Formats a `DoctorReport` as plain text suitable for pasting into a GitHub issue.
 */
export function formatDoctorReportText(report: DoctorReport): string {
  const lines: string[] = [
    `Hi0 Computer Diagnostics Report`,
    `Version: v${report.version}`,
    `Platform: ${report.platform} (${report.arch})`,
    `Runtime: ${report.runtimeKind}`,
    `Status: ${report.ok ? 'OK' : 'Issues detected'}`,
    '',
    'Checks:',
  ];

  for (const item of report.checks) {
    const tag = item.status.toUpperCase();
    lines.push(`- [${tag}] ${item.label}: ${item.detail}`);
    if (item.advice) {
      lines.push(`  Advice: ${item.advice}`);
    }
  }

  return lines.join('\n');
}
