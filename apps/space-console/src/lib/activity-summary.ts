import type { ActivitySummaryI18n } from '@hi0/protocol';
import { tDynamic, type LocaleId } from '../i18n';

export interface LocalizableActivitySummary {
  summary?: string;
  summaryI18n?: ActivitySummaryI18n;
}

const KNOWN_MCP_TOOLS = new Set([
  'hi0_search',
  'hi0_execute',
  'hi0_screenshot',
  'human_takeover',
  'app_list',
  'app_launch',
  'app_window',
  'ui_observe',
  'ui_act',
  'ui_pointer',
  'ui_type',
  'ui_screenshot',
  'ui_wait',
  'shell_exec',
  'workspace_files',
]);

/**
 * Formats an MCP protocol tool name into a concise localized label.
 */
export function formatMcpToolName(tool: string | null | undefined, locale?: LocaleId): string {
  const clean = (tool ?? '').trim();
  if (!clean) return '';
  if (KNOWN_MCP_TOOLS.has(clean)) {
    return tDynamic(`mcpTool.${clean}`, clean, undefined, locale);
  }
  return clean;
}

/**
 * Formats an MCP activity summary in the active UI locale.
 * Prefers structured `summaryI18n` sent by wland-hub so switching languages live
 * re-translates every recorded activity entry, Dynamic Island badge, and pointer label.
 */
export function formatActivitySummary(
  item: LocalizableActivitySummary | null | undefined,
  locale?: LocaleId,
): string {
  if (!item) return '';
  const fallback = item.summary ?? '';
  const spec = item.summaryI18n;
  if (spec && typeof spec.key === 'string' && spec.key.trim()) {
    return tDynamic(spec.key, fallback, spec.params, locale);
  }
  return fallback;
}
