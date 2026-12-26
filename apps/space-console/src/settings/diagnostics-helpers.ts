import type { MessageVars, SettingsMessageKey, SettingsScopedMessageKey } from '../i18n';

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
  detail: SettingsMessageKey;
  advice?: SettingsMessageKey;
}

const DOCTOR_CHECK_LABEL_KEYS: Record<string, SettingsMessageKey> = {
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

interface LocalizedDoctorCheck {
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
  translate: (key: SettingsScopedMessageKey, vars?: MessageVars) => string,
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

import { HI0_DOCS_URL, HI0_ISSUES_URL } from './diagnostics-links';

export { HI0_DOCS_URL, HI0_ISSUES_URL };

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
    return '%LOCALAPPDATA%\\Hi0\\logs';
  }
  if (normalized === 'linux' || normalized.includes('linux')) {
    return '~/.local/share/hi0-computer/logs';
  }
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
    if (ua.includes('mac')) return '~/Library/Logs/Hi0';
    if (ua.includes('win')) return '%LOCALAPPDATA%\\Hi0\\logs';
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

interface PrefilledIssueOptions {
  setupError?: string | null;
  title?: string;
  appVersion?: string;
  platform?: string;
  arch?: string;
  runtimeKind?: string;
}

interface SetupErrorDiagnosticsInput {
  errorMessage: string;
  technicalDetail?: string | null;
  report?: DoctorReport | null;
  platform?: string;
  userAgent?: string;
}

function sanitizeDiagnosticText(text: string): string {
  if (!text) return text;
  return text
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(hi0_session=)[^\s;,"']{8,}/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|hi0_u_[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{16,}|1\/\/[A-Za-z0-9._-]{24,})/g, '[REDACTED]')
    .replace(
      /(\b(?:api[_-]?key|secret|password|passwd|token|access[_-]?token|refresh[_-]?token|session[_-]?token|viewer[_-]?token)["']?\s*[:=]\s*["']?)[^\s"'&,;}\r\n]{6,}/gi,
      '$1[REDACTED]',
    )
    .replace(/\/Users\/[^/\s"']+(?=\/|$)/g, '~')
    .replace(/\/home\/[^/\s"']+(?=\/|$)/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+(?=\\|$)/g, '%USERPROFILE%');
}

const MAX_PREFILLED_ISSUE_URL_LENGTH = 3950;
const ISSUE_TRUNCATION_SUFFIX = '\n\n...(truncated)';

function resolveBrowserPlatformSummary(explicitPlatform?: string): string {
  if (explicitPlatform?.trim()) return explicitPlatform.trim();
  if (typeof navigator !== 'undefined') {
    const navPlatform = navigator.platform?.trim();
    if (navPlatform) return navPlatform;
    const ua = navigator.userAgent?.trim();
    if (ua) return ua;
  }
  return 'unknown';
}

function buildDefaultIssueTitle(
  report: DoctorReport | null | undefined,
  setupError?: string | null,
): string {
  const cleanedError = setupError?.trim();
  if (cleanedError) {
    const firstLine = cleanedError.split(/\r?\n/, 1)[0]?.trim() ?? '';
    const snippet = firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
    return snippet ? `Setup error: ${snippet}` : 'Setup error during onboarding';
  }
  if (report?.version) {
    return `Bug report: Hi0 Computer v${report.version}`;
  }
  return 'Bug report: Hi0 Computer';
}

/**
 * Builds a GitHub issue creation URL with URL-encoded `title` and `body`
 * pre-filled with environment details, doctor summary, and optional setup error,
 * strictly capped under 4000 characters.
 */
export function buildPrefilledIssueUrl(
  report?: DoctorReport | null,
  options?: PrefilledIssueOptions,
): string {
  const version = report?.version || options?.appVersion || 'unknown';
  const platform = report?.platform || resolveBrowserPlatformSummary(options?.platform);
  const arch = report?.arch || options?.arch || 'unknown';
  const runtimeKind = report?.runtimeKind || options?.runtimeKind || 'unknown';
  const setupError = sanitizeDiagnosticText(options?.setupError?.trim() || '');

  const rawTitle = sanitizeDiagnosticText(
    options?.title?.trim() || buildDefaultIssueTitle(report, setupError),
  ).slice(
    0,
    120,
  );

  const sections: string[] = [
    '### Environment',
    `- App version: ${version === 'unknown' ? 'unknown' : `v${version}`}`,
    `- Platform: ${platform}`,
    `- Architecture: ${arch}`,
    `- Runtime backend: ${runtimeKind}`,
  ];

  if (setupError) {
    sections.push('', '### Setup Error', '```text', setupError, '```');
  }

  if (report) {
    sections.push(
      '',
      '### Doctor Summary',
      '```text',
      sanitizeDiagnosticText(formatDoctorReportText(report)),
      '```',
    );
  }

  sections.push('', '### Steps to Reproduce', '1. ');

  const fullBody = sections.join('\n');

  const encodeUrl = (bodyText: string): string => {
    const url = new URL(HI0_ISSUES_URL);
    url.searchParams.set('title', rawTitle);
    url.searchParams.set('body', bodyText);
    return url.toString();
  };

  const fullUrl = encodeUrl(fullBody);
  if (fullUrl.length <= MAX_PREFILLED_ISSUE_URL_LENGTH) {
    return fullUrl;
  }

  // Binary search the maximum body prefix whose encoded URL stays within the cap.
  let lo = 0;
  let hi = fullBody.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${fullBody.slice(0, mid)}${ISSUE_TRUNCATION_SUFFIX}`;
    if (encodeUrl(candidate).length <= MAX_PREFILLED_ISSUE_URL_LENGTH) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const trimmed = lo > 0 ? `${fullBody.slice(0, lo)}${ISSUE_TRUNCATION_SUFFIX}` : '';
  return encodeUrl(trimmed);
}

/**
 * Formats onboarding setup error diagnostics, combining the setup error with
 * `formatDoctorReportText` when `/api/system/doctor` succeeds, or falling back
 * to browser platform metadata when doctor is unavailable.
 */
export function formatSetupErrorDiagnostics(input: SetupErrorDiagnosticsInput): string {
  const safeError = sanitizeDiagnosticText(input.errorMessage.trim()) || 'Unknown setup error';
  const lines: string[] = [
    'Hi0 Computer Setup Diagnostics',
    `Error: ${safeError}`,
  ];

  const detail = sanitizeDiagnosticText(input.technicalDetail?.trim() || '');
  if (detail && detail !== safeError) {
    lines.push('', 'Technical Details:', detail);
  }

  if (input.report) {
    lines.push('', sanitizeDiagnosticText(formatDoctorReportText(input.report)));
  } else {
    const platform = resolveBrowserPlatformSummary(input.platform);
    const ua =
      input.userAgent?.trim() ||
      (typeof navigator !== 'undefined' ? navigator.userAgent?.trim() : '');
    lines.push(
      '',
      `Platform: ${platform}`,
      ...(ua ? [`User Agent: ${ua}`] : []),
      `Logs Path: ${resolvePlatformLogPath(input.platform)}`,
      'Diagnostics: /api/system/doctor unavailable',
    );
  }

  return lines.join('\n');
}
