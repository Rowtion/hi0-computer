export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  detail: string;
  advice?: string;
  meta?: Record<string, unknown>;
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

/**
 * Safely writes text to the system clipboard with an execCommand fallback.
 * Never throws, even in restricted or non-secure browser contexts.
 */
export async function copyTextSafely(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea copy
  }
  try {
    if (typeof document === 'undefined' || !document.body) return false;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
