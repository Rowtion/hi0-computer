import type { TechnicalDetailEntry } from '../components/TechnicalDetailsDisclosure';
import { tSettings as t, type LocaleId, type MessageVars, type SettingsScopedMessageKey } from '../i18n';
import {
  extractAdviceCommands,
  localizeDoctorCheck,
  type DoctorCheckItem,
  type DoctorReport,
} from '../settings/diagnostics-helpers';
import { humanizeIdentifier } from './human-copy-utils';

const URL_RE = /https?:\/\/[^\s"'`<>)]+/g;
const STALE_MCP_TAB_RE = /AI Users & Connections/g;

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
  const translate = (key: SettingsScopedMessageKey, vars?: MessageVars) =>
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
