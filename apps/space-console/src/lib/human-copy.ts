import type { TechnicalDetailEntry } from '../components/TechnicalDetailsDisclosure';
import { t, tDynamic, type LocaleId, type MessageKey, type MessageVars } from '../i18n';
import {
  extractAdviceCommands,
  localizeDoctorCheck,
  type DoctorCheckItem,
  type DoctorReport,
} from '../settings/diagnostics-helpers';

const BRAND_AND_ACRONYM_TOKENS: Record<string, string> = {
  api: 'API',
  cli: 'CLI',
  cpu: 'CPU',
  github: 'GitHub',
  gpu: 'GPU',
  http: 'HTTP',
  https: 'HTTPS',
  id: 'ID',
  json: 'JSON',
  mcp: 'MCP',
  os: 'OS',
  pr: 'PR',
  prs: 'PRs',
  sha: 'SHA',
  slack: 'Slack',
  ssh: 'SSH',
  telegram: 'Telegram',
  ui: 'UI',
  url: 'URL',
  vm: 'VM',
  wsl: 'WSL',
};

const KNOWN_CONNECTOR_KEYS: Record<string, MessageKey> = {
  github: 'humanCopy.connector.github',
  slack: 'humanCopy.connector.slack',
  telegram: 'humanCopy.connector.telegram',
};

const KNOWN_APPROVAL_TOOL_KEYS: Record<string, MessageKey> = {
  github_comment_issue: 'humanCopy.approval.tool.github_comment_issue',
  github_create_comment: 'humanCopy.approval.tool.github_create_comment',
  github_create_pull_request: 'humanCopy.approval.tool.github_create_pull_request',
  github_merge_pr: 'humanCopy.approval.tool.github_merge_pr',
  github_git_push: 'humanCopy.approval.tool.github_git_push',
  github_push_branch: 'humanCopy.approval.tool.github_push_branch',
  github_list_prs: 'humanCopy.approval.tool.github_list_prs',
  github_get_issue: 'humanCopy.approval.tool.github_get_issue',
  slack_post_message: 'humanCopy.approval.tool.slack_post_message',
  slack_post_uninvited_channel: 'humanCopy.approval.tool.slack_post_uninvited_channel',
  slack_read_thread: 'humanCopy.approval.tool.slack_read_thread',
  telegram_send_message: 'humanCopy.approval.tool.telegram_send_message',
  telegram_send_photo: 'humanCopy.approval.tool.telegram_send_photo',
  telegram_get_status: 'humanCopy.approval.tool.telegram_get_status',
  connector_call: 'humanCopy.approval.tool.connector_call',
  connector_search_tools: 'humanCopy.approval.tool.connector_search_tools',
};

const KNOWN_APPROVAL_FIELD_KEYS = new Set([
  'repo',
  'repository',
  'branch',
  'head',
  'base',
  'title',
  'body',
  'comment',
  'message',
  'text',
  'caption',
  'channel',
  'chat_id',
  'chatId',
  'number',
  'pr_number',
  'issue_number',
  'path',
  'cwd',
  'merge_method',
  'url',
]);

const PREFERRED_APPROVAL_ARG_ORDER = [
  'repo',
  'repository',
  'channel',
  'chat_id',
  'chatId',
  'title',
  'branch',
  'head',
  'base',
  'body',
  'comment',
  'message',
  'text',
  'caption',
  'path',
  'url',
  'merge_method',
  'cwd',
  'pr_number',
  'issue_number',
  'number',
];

const RAW_SIGNATURE_RE = /^[a-z0-9_-]+:[a-z0-9_-]+\([^)]*\)$/i;
const URL_RE = /https?:\/\/[^\s"'`<>)]+/g;
const STALE_MCP_TAB_RE = /AI Users & Connections/g;

/**
 * Converts raw technical identifiers (`snake_case`, `kebab-case`, `camelCase`)
 * into a clean sentence-case phrase suitable for user-facing labels.
 */
export function humanizeIdentifier(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const spaced = trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) return '';
  const words = spaced.split(' ').map((word, index) => {
    const lower = word.toLowerCase();
    const mapped = BRAND_AND_ACRONYM_TOKENS[lower];
    if (mapped) return mapped;
    if (index === 0) {
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    }
    return lower;
  });
  return words.join(' ');
}

export function formatConnectorName(
  connector: string | null | undefined,
  locale?: LocaleId,
): string {
  const clean = (connector ?? '').trim();
  if (!clean) return t('humanCopy.connector.default', undefined, locale);
  const key = KNOWN_CONNECTOR_KEYS[clean.toLowerCase()];
  if (key) return t(key, undefined, locale);
  return humanizeIdentifier(clean);
}

export interface ApprovalPresentationInput {
  connector?: string;
  tool?: string;
  toolName?: string;
  summary?: string;
  description?: string;
  argsPreview?: string;
  args?: Record<string, unknown>;
  argHash?: string;
  argumentHash?: string;
}

function extractItemNumber(args?: Record<string, unknown>): string | null {
  if (!args || typeof args !== 'object') return null;
  for (const key of ['pr_number', 'issue_number', 'number']) {
    const val = args[key];
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) return val.trim();
  }
  return null;
}

export function formatConnectorActionTitle(
  item: Pick<ApprovalPresentationInput, 'tool' | 'toolName' | 'args'>,
  locale?: LocaleId,
): string {
  const rawTool = (item.toolName || item.tool || 'connector_call').trim();
  const normalized = rawTool.toLowerCase();
  const itemNum = extractItemNumber(item.args);

  if (itemNum) {
    if (normalized === 'github_comment_issue') {
      return t('humanCopy.approval.tool.github_comment_issue_num', { number: itemNum }, locale);
    }
    if (normalized === 'github_create_comment') {
      return t('humanCopy.approval.tool.github_create_comment_num', { number: itemNum }, locale);
    }
    if (normalized === 'github_merge_pr') {
      return t('humanCopy.approval.tool.github_merge_pr_num', { number: itemNum }, locale);
    }
  }

  const key = KNOWN_APPROVAL_TOOL_KEYS[normalized];
  if (key) return t(key, undefined, locale);
  return humanizeIdentifier(rawTool);
}

function looksLikeRawTechnicalPreview(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (RAW_SIGNATURE_RE.test(trimmed)) return true;
  if (
    (trimmed.startsWith('{') && (trimmed.endsWith('}') || trimmed.endsWith('…'))) ||
    (trimmed.startsWith('[') && (trimmed.endsWith(']') || trimmed.endsWith('…')))
  ) {
    return true;
  }
  return false;
}

function truncateText(text: string, maxLen = 110): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function formatArgValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return truncateText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const items = value
      .map((entry) => formatArgValue(entry))
      .filter(Boolean);
    if (items.length === 0) return '';
    if (items.length <= 3) return truncateText(items.join(', '));
    return truncateText(`${items.slice(0, 3).join(', ')} (+${items.length - 3})`);
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => {
        const formatted = formatArgValue(v);
        return formatted ? `${humanizeIdentifier(k)}: ${formatted}` : '';
      })
      .filter(Boolean);
    if (entries.length === 0) return '';
    return truncateText(entries.slice(0, 3).join(' · '));
  }
  return '';
}

function formatApprovalFieldLabel(key: string, locale?: LocaleId): string {
  if (KNOWN_APPROVAL_FIELD_KEYS.has(key)) {
    return tDynamic(`humanCopy.approval.field.${key}`, humanizeIdentifier(key), undefined, locale);
  }
  return humanizeIdentifier(key);
}

/**
 * Formats connector approval preview lines in plain language.
 * Falls back to readable `Label: Value` lines from `item.args` and never prints raw JSON by default.
 */
export function formatApprovalPreviewLines(
  item: ApprovalPresentationInput,
  locale?: LocaleId,
): string[] {
  const isHanLocale = /[\u4e00-\u9fff]/.test(t('humanCopy.connector.default', undefined, locale));
  const hasStructuredArgs =
    Boolean(item.args && typeof item.args === 'object' && Object.keys(item.args).length > 0);
  const rawTool = (item.toolName || item.tool || '').trim().toLowerCase();

  for (const candidate of [item.summary, item.description, item.argsPreview]) {
    if (typeof candidate === 'string' && candidate.trim() && !looksLikeRawTechnicalPreview(candidate)) {
      const cleanCandidate = candidate.trim();
      // Backend connector `summarizeCall` generates English-only summaries; on Han locales, prefer
      // localized structured `item.args` fields whenever available.
      if (isHanLocale && hasStructuredArgs && !/[\u4e00-\u9fff]/.test(cleanCandidate)) {
        break;
      }
      const out = [truncateText(cleanCandidate, 180)];
      if (
        hasStructuredArgs &&
        (rawTool.startsWith('slack_post_') || rawTool.startsWith('telegram_send_'))
      ) {
        for (const msgKey of ['text', 'message', 'caption'] as const) {
          const msgVal = formatArgValue(item.args![msgKey]);
          if (msgVal && !cleanCandidate.includes(msgVal)) {
            out.push(`${formatApprovalFieldLabel(msgKey, locale)}: ${msgVal}`);
            break;
          }
        }
      }
      return out;
    }
  }

  if (!item.args || typeof item.args !== 'object') {
    return [];
  }

  const keys = Object.keys(item.args);
  if (keys.length === 0) return [];

  const orderedKeys = [
    ...PREFERRED_APPROVAL_ARG_ORDER.filter((k) => k in item.args!),
    ...keys.filter((k) => !PREFERRED_APPROVAL_ARG_ORDER.includes(k)),
  ];

  const titleIncludesNumber =
    extractItemNumber(item.args) !== null &&
    (rawTool === 'github_comment_issue' ||
      rawTool === 'github_create_comment' ||
      rawTool === 'github_merge_pr');

  const lines: string[] = [];
  for (const key of orderedKeys) {
    if (titleIncludesNumber && (key === 'number' || key === 'pr_number' || key === 'issue_number')) {
      continue;
    }
    const formattedVal = formatArgValue(item.args[key]);
    if (!formattedVal) continue;
    const label = formatApprovalFieldLabel(key, locale);
    lines.push(`${label}: ${formattedVal}`);
    if (lines.length >= 4) break;
  }
  return lines;
}

export function formatApprovalPreview(
  item: ApprovalPresentationInput,
  locale?: LocaleId,
): string {
  return formatApprovalPreviewLines(item, locale).join('\n');
}

export function buildApprovalTechnicalDetails(
  item: ApprovalPresentationInput,
  locale?: LocaleId,
): TechnicalDetailEntry[] {
  const entries: TechnicalDetailEntry[] = [];
  const rawTool = (item.toolName || item.tool || 'connector_call').trim();
  if (rawTool) {
    entries.push({
      label: t('humanCopy.approval.techToolId', undefined, locale),
      value: rawTool,
    });
  }

  const fullHash = (item.argHash || item.argumentHash || '').trim();
  if (fullHash) {
    const shortHash = fullHash.slice(0, 8);
    entries.push({
      label: t('humanCopy.approval.techHash', undefined, locale),
      value: fullHash.length > 8 ? `#${shortHash} (${fullHash})` : `#${shortHash}`,
    });
  }

  if (item.args && typeof item.args === 'object' && Object.keys(item.args).length > 0) {
    try {
      entries.push({
        label: t('humanCopy.approval.techArgs', undefined, locale),
        value: JSON.stringify(item.args, null, 2),
      });
    } catch {
      // Ignore unserializable args
    }
  }

  return entries;
}

/**
 * Formats a Spirit Orb live/history trace tool identifier into a localized plain-language label,
 * falling back to sentence case for unknown future tool IDs.
 */
export function formatTraceToolLabel(
  toolName: string | null | undefined,
  locale?: LocaleId,
): string {
  const raw = (toolName ?? '').trim();
  if (!raw) return '';
  const clean = raw.toLowerCase();

  if (clean === 'shell' || clean === 'shell_exec' || clean === 'bash' || clean === 'run_command' || clean === 'terminal') {
    return t('humanCopy.trace.runningCommand', undefined, locale);
  }
  if (clean.startsWith('github_') || clean === 'github') {
    return t('humanCopy.trace.checkingGithub', undefined, locale);
  }
  if (clean.startsWith('slack_') || clean === 'slack') {
    return t('humanCopy.trace.checkingSlack', undefined, locale);
  }
  if (clean.startsWith('telegram_') || clean === 'telegram') {
    return t('humanCopy.trace.checkingTelegram', undefined, locale);
  }
  if (clean.startsWith('connector_')) {
    return t('humanCopy.trace.usingConnector', undefined, locale);
  }
  if (clean === 'hi0_execute') {
    return t('humanCopy.trace.runningCode', undefined, locale);
  }
  if (clean === 'hi0_screenshot' || clean === 'ui_screenshot' || clean.includes('screenshot')) {
    return t('humanCopy.trace.takingScreenshot', undefined, locale);
  }
  if (clean === 'hi0_search' || clean === 'ui_observe' || clean === 'app_list' || clean === 'app_window') {
    return t('humanCopy.trace.checkingDesktop', undefined, locale);
  }
  if (
    clean === 'ui_act' ||
    clean === 'ui_pointer' ||
    clean === 'ui_type' ||
    clean === 'ui_wait' ||
    clean === 'app_launch'
  ) {
    return t('humanCopy.trace.controllingDesktop', undefined, locale);
  }
  if (clean === 'human_takeover') {
    return t('humanCopy.trace.handingOff', undefined, locale);
  }
  if (/(?:synthesize_intelligent_ui|intelligent_ui|deliverable)/.test(clean)) {
    return t('humanCopy.trace.craftingUi', undefined, locale);
  }
  if (/(?:quick_web_search|web_search|search_web|google_search|^search$)/.test(clean)) {
    return t('humanCopy.trace.searchingWeb', undefined, locale);
  }
  if (/(?:open_url|web_fetch|fetch_url|browser|navigate|cdp)/.test(clean)) {
    return t('humanCopy.trace.browsingPage', undefined, locale);
  }
  if (/(?:workspace_files|read_file|write_file|edit_file|list_dir|glob|grep)/.test(clean)) {
    return t('humanCopy.trace.workingFiles', undefined, locale);
  }
  if (/(?:current_time|clock|date)/.test(clean)) {
    return t('humanCopy.trace.checkingTime', undefined, locale);
  }
  if (/(?:configure_system|wallpaper|widget|stage_control|subtitle)/.test(clean)) {
    return t('humanCopy.trace.updatingWorkspace', undefined, locale);
  }
  if (/(?:memory|profile|recall)/.test(clean)) {
    return t('humanCopy.trace.checkingMemory', undefined, locale);
  }

  return humanizeIdentifier(raw);
}

function formatPlatformLabel(platform: string, arch: string, locale?: LocaleId): string {
  const p = platform.trim().toLowerCase();
  const a = arch.trim().toLowerCase();

  if (p === 'darwin' || p === 'macos') {
    if (a === 'arm64' || a === 'aarch64') {
      return t('settings.diagnostics.platform.macosAppleSilicon', undefined, locale);
    }
    if (a === 'x64' || a === 'x86_64') {
      return t('settings.diagnostics.platform.macosIntel', undefined, locale);
    }
    return t('settings.diagnostics.platform.macos', undefined, locale);
  }

  if (p === 'win32' || p === 'windows') {
    if (a === 'arm64' || a === 'aarch64') {
      return t('settings.diagnostics.platform.windowsArm', undefined, locale);
    }
    if (a === 'x64' || a === 'x86_64') {
      return t('settings.diagnostics.platform.windowsX64', undefined, locale);
    }
    return t('settings.diagnostics.platform.windows', undefined, locale);
  }

  if (p === 'linux') {
    if (a === 'arm64' || a === 'aarch64') {
      return t('settings.diagnostics.platform.linuxArm', undefined, locale);
    }
    if (a === 'x64' || a === 'x86_64') {
      return t('settings.diagnostics.platform.linuxX64', undefined, locale);
    }
    return t('settings.diagnostics.platform.linux', undefined, locale);
  }

  return humanizeIdentifier(platform);
}

function formatRuntimeKindLabel(runtimeKind: string, locale?: LocaleId): string {
  const r = runtimeKind.trim().toLowerCase();
  if (r === 'apple-container' || r === 'apple_container') {
    return t('settings.diagnostics.runtime.appleContainer', undefined, locale);
  }
  if (r === 'wsl2' || r === 'wsl') {
    return t('settings.diagnostics.runtime.wsl2', undefined, locale);
  }
  if (r === 'docker') {
    return t('settings.diagnostics.runtime.docker', undefined, locale);
  }
  if (r === 'podman') {
    return t('settings.diagnostics.runtime.podman', undefined, locale);
  }
  return humanizeIdentifier(runtimeKind);
}

export function formatRuntimeEnvironmentSummary(
  report: Pick<DoctorReport, 'version' | 'platform' | 'arch' | 'runtimeKind'>,
  locale?: LocaleId,
): string {
  const cleanVersion = report.version.trim().replace(/^v/i, '');
  const platformLabel = formatPlatformLabel(report.platform, report.arch, locale);
  const runtimeLabel = formatRuntimeKindLabel(report.runtimeKind, locale);
  return t(
    'settings.diagnostics.envSummaryValue',
    {
      version: cleanVersion,
      platform: platformLabel,
      runtime: runtimeLabel,
    },
    locale,
  );
}

interface PresentedDoctorCheck {
  title: string;
  summary: string;
  guidance?: string;
  action?: 'openMcpSettings';
  technicalDetails: TechnicalDetailEntry[];
}

function normalizeStaleTabName(text: string | undefined): string {
  if (!text) return '';
  return text.replace(STALE_MCP_TAB_RE, 'AI Apps & Connections');
}

function extractUrls(text: string): string[] {
  if (!text) return [];
  const matches = text.match(URL_RE) ?? [];
  return Array.from(new Set(matches.map((url) => url.replace(/[.,;:!?)]+$/, ''))));
}

function buildDoctorTechnicalDetails(
  item: DoctorCheckItem,
  locale?: LocaleId,
  includeDetail = true,
): TechnicalDetailEntry[] {
  const entries: TechnicalDetailEntry[] = [];
  const cleanDetail = normalizeStaleTabName(item.detail).trim();
  const cleanAdvice = normalizeStaleTabName(item.advice).trim();
  const commands = extractAdviceCommands(cleanAdvice);
  const urls = Array.from(new Set([...extractUrls(cleanDetail), ...extractUrls(cleanAdvice)]));

  if (includeDetail && cleanDetail) {
    entries.push({
      label: t('settings.diagnostics.techDetail', undefined, locale),
      value: cleanDetail,
    });
  }
  for (const url of urls) {
    entries.push({
      label: t('settings.diagnostics.techEndpoint', undefined, locale),
      value: url,
    });
  }
  for (const cmd of commands) {
    entries.push({
      label: t('settings.diagnostics.techCommand', undefined, locale),
      value: cmd,
    });
  }
  if (cleanAdvice && commands.length === 0 && urls.length === 0) {
    entries.push({
      label: t('settings.diagnostics.techAdvice', undefined, locale),
      value: cleanAdvice,
    });
  }
  return entries;
}

/**
 * Transforms a raw `/api/system/doctor` check item into plain-language copy
 * with optional direct settings navigation and collapsed technical details.
 */
export function presentDoctorCheck(
  item: DoctorCheckItem,
  locale?: LocaleId,
): PresentedDoctorCheck {
  const detail = normalizeStaleTabName(item.detail).trim();
  const advice = normalizeStaleTabName(item.advice).trim();
  const lowerDetail = detail.toLowerCase();
  const code = item.code?.trim();
  const params = item.params ?? {};
  const translate = (key: MessageKey, vars?: MessageVars) =>
    t(key, vars, locale);

  switch (item.id) {
    case 'node-version': {
      const title = t('settings.diagnostics.check.nodeVersion.title', undefined, locale);
      if (item.status === 'pass' || code === 'node_ok') {
        const versionStr =
          typeof params.version === 'string' && params.version.trim()
            ? params.version.trim()
            : detail;
        const majorMatch = versionStr.match(/v?(\d+)/);
        const summary = majorMatch
          ? t('settings.diagnostics.check.nodeVersion.pass', { major: majorMatch[1] }, locale)
          : t('settings.diagnostics.check.nodeVersion.passGeneric', undefined, locale);
        return { title, summary, technicalDetails: [] };
      }
      return {
        title,
        summary: t('settings.diagnostics.check.nodeVersion.fail', undefined, locale),
        guidance: t('settings.diagnostics.check.nodeVersion.failAdvice', undefined, locale),
        technicalDetails: buildDoctorTechnicalDetails(item, locale, true),
      };
    }

    case 'vm-runtime': {
      const title = t('settings.diagnostics.check.vmRuntime.title', undefined, locale);
      if (
        item.status === 'pass' ||
        code === 'vm_apple_ready' ||
        code === 'vm_wsl2_ready' ||
        code === 'vm_cli_ready'
      ) {
        return {
          title,
          summary: t('settings.diagnostics.check.vmRuntime.pass', undefined, locale),
          technicalDetails: [],
        };
      }
      if (code === 'vm_cli_not_installed' || code === 'vm_cli_daemon_unreachable') {
        const localized = localizeDoctorCheck(item, translate);
        return {
          title,
          summary: localized.detail,
          guidance: localized.advice
            ? localized.advice.replace(URL_RE, '').replace(/\s+/g, ' ').trim()
            : undefined,
          technicalDetails: buildDoctorTechnicalDetails(item, locale, true),
        };
      }
      let summary: string;
      if (
        item.status === 'fail' ||
        code === 'vm_apple_not_installed' ||
        code === 'vm_wsl2_unavailable'
      ) {
        summary = t('settings.diagnostics.check.vmRuntime.fail', undefined, locale);
      } else if (code === 'vm_apple_daemon_stopped' || lowerDetail.includes('daemon')) {
        summary = t('settings.diagnostics.check.vmRuntime.warnDaemon', undefined, locale);
      } else if (
        code === 'vm_apple_image_missing' ||
        code === 'vm_wsl2_distro_missing' ||
        lowerDetail.includes('image') ||
        lowerDetail.includes('distro')
      ) {
        summary = t('settings.diagnostics.check.vmRuntime.warnImage', undefined, locale);
      } else {
        summary = t('settings.diagnostics.check.vmRuntime.warn', undefined, locale);
      }
      return {
        title,
        summary,
        guidance: t('settings.diagnostics.check.vmRuntime.adviceLaunch', undefined, locale),
        technicalDetails: buildDoctorTechnicalDetails(item, locale, true),
      };
    }

    case 'hub-health': {
      const title = t('settings.diagnostics.check.hubHealth.title', undefined, locale);
      if (item.status === 'pass' || code === 'hub_ready') {
        return {
          title,
          summary: t('settings.diagnostics.check.hubHealth.pass', undefined, locale),
          technicalDetails: [],
        };
      }
      const summary =
        item.status === 'fail' || code === 'hub_http_error'
          ? t('settings.diagnostics.check.hubHealth.fail', undefined, locale)
          : code === 'hub_unreachable' || lowerDetail.includes('not running')
            ? t('settings.diagnostics.check.hubHealth.warnOffline', undefined, locale)
            : t('settings.diagnostics.check.hubHealth.warnStarting', undefined, locale);
      return {
        title,
        summary,
        guidance: t('settings.diagnostics.check.hubHealth.adviceRestart', undefined, locale),
        technicalDetails: buildDoctorTechnicalDetails(item, locale, true),
      };
    }

    case 'mcp-clients': {
      const title = t('settings.diagnostics.check.mcpClients.title', undefined, locale);
      if (code === 'mcp_none_detected') {
        return {
          title,
          summary: t('settings.diagnostics.check.mcpClients.noneDetected', undefined, locale),
          guidance: t('settings.diagnostics.check.mcpClients.noneDetectedAdvice', undefined, locale),
          action: 'openMcpSettings',
          technicalDetails: buildDoctorTechnicalDetails(item, locale, true),
        };
      }
      if (code === 'mcp_none_connected') {
        const count = Number(params.detected ?? 0);
        const names = String(params.names ?? '').trim();
        const summary =
          count === 1
            ? t('settings.diagnostics.check.mcpClients.noneConnectedOne', { names }, locale)
            : t(
                'settings.diagnostics.check.mcpClients.noneConnected',
                { count: String(count), names },
                locale,
              );
        return {
          title,
          summary,
          guidance: t('settings.diagnostics.check.mcpClients.noneConnectedAdvice', undefined, locale),
          action: 'openMcpSettings',
          technicalDetails: buildDoctorTechnicalDetails(item, locale, true),
        };
      }
      if (code === 'mcp_partial_connected' || code === 'mcp_all_connected') {
        const connected = String(params.connected ?? 0);
        const total = String(params.detected ?? params.total ?? connected);
        const names = String(params.names ?? '').trim();
        const hasUnconnected = code === 'mcp_partial_connected';
        return {
          title,
          summary: hasUnconnected
            ? t(
                'settings.diagnostics.check.mcpClients.partialConnected',
                { connected, total, names },
                locale,
              )
            : t(
                'settings.diagnostics.check.mcpClients.allConnected',
                { connected, total, names },
                locale,
              ),
          guidance: hasUnconnected
            ? t('settings.diagnostics.check.mcpClients.partialConnectedAdvice', undefined, locale)
            : undefined,
          action: hasUnconnected ? 'openMcpSettings' : undefined,
          technicalDetails: hasUnconnected ? buildDoctorTechnicalDetails(item, locale, true) : [],
        };
      }

      const detectedZeroMatch = detail.match(/^(\d+)\s+detected\s*\(([^)]+)\),\s*0\s+connected/i);
      if (detectedZeroMatch) {
        const count = Number(detectedZeroMatch[1]);
        const names = detectedZeroMatch[2].trim();
        const summary =
          count === 1
            ? t('settings.diagnostics.check.mcpClients.noneConnectedOne', { names }, locale)
            : t(
                'settings.diagnostics.check.mcpClients.noneConnected',
                { count: String(count), names },
                locale,
              );
        return {
          title,
          summary,
          guidance: t('settings.diagnostics.check.mcpClients.noneConnectedAdvice', undefined, locale),
          action: 'openMcpSettings',
          technicalDetails: buildDoctorTechnicalDetails(item, locale, true),
        };
      }

      const connectedMatch = detail.match(/^(\d+)\/(\d+)\s+detected\s+connected\s*\(([^)]+)\)/i);
      if (connectedMatch) {
        const connected = connectedMatch[1];
        const total = connectedMatch[2];
        const names = connectedMatch[3].trim();
        const hasUnconnected = Number(connected) < Number(total) || Boolean(advice);
        return {
          title,
          summary: hasUnconnected
            ? t(
                'settings.diagnostics.check.mcpClients.partialConnected',
                { connected, total, names },
                locale,
              )
            : t(
                'settings.diagnostics.check.mcpClients.allConnected',
                { connected, total, names },
                locale,
              ),
          guidance: hasUnconnected
            ? t('settings.diagnostics.check.mcpClients.partialConnectedAdvice', undefined, locale)
            : undefined,
          action: hasUnconnected ? 'openMcpSettings' : undefined,
          technicalDetails: hasUnconnected ? buildDoctorTechnicalDetails(item, locale, true) : [],
        };
      }

      return {
        title,
        summary: t('settings.diagnostics.check.mcpClients.noneDetected', undefined, locale),
        guidance: t('settings.diagnostics.check.mcpClients.noneDetectedAdvice', undefined, locale),
        action: 'openMcpSettings',
        technicalDetails: buildDoctorTechnicalDetails(item, locale, true),
      };
    }

    case 'agent-skill': {
      const title = t('settings.diagnostics.check.agentSkill.title', undefined, locale);
      if (item.status === 'pass' || code === 'skill_installed') {
        return {
          title,
          summary: t('settings.diagnostics.check.agentSkill.pass', undefined, locale),
          technicalDetails: [],
        };
      }
      const summary =
        code === 'skill_partial' || lowerDetail.includes('partially')
          ? t('settings.diagnostics.check.agentSkill.warnPartial', undefined, locale)
          : t('settings.diagnostics.check.agentSkill.warnMissing', undefined, locale);
      return {
        title,
        summary,
        guidance: t('settings.diagnostics.check.agentSkill.advice', undefined, locale),
        action: 'openMcpSettings',
        technicalDetails: buildDoctorTechnicalDetails(item, locale, true),
      };
    }

    default: {
      const hasTech =
        extractAdviceCommands(advice).length > 0 ||
        extractUrls(detail).length > 0 ||
        extractUrls(advice).length > 0;
      const cleanSummary = detail
        .replace(URL_RE, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\s+\b(?:at|on|via|from|to|in)$/i, '');
      const cleanGuidance =
        advice && !hasTech ? advice : undefined;
      return {
        title: item.label || humanizeIdentifier(item.id),
        summary: cleanSummary || item.label || humanizeIdentifier(item.id),
        guidance: cleanGuidance,
        technicalDetails: hasTech || item.status !== 'pass'
          ? buildDoctorTechnicalDetails(item, locale, true)
          : [],
      };
    }
  }
}
