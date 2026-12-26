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

const MCP_TOOL_ALIASES: Readonly<Record<string, string>> = {
  write_file: 'workspace_files',
  read_file: 'workspace_files',
  edit_file: 'workspace_files',
  patch_file: 'workspace_files',
  list_files: 'workspace_files',
  delete_file: 'workspace_files',
  shell: 'shell_exec',
  bash: 'shell_exec',
  run_command: 'shell_exec',
  execute_code: 'hi0_execute',
};

/**
 * Formats an MCP protocol tool name into a concise localized label.
 */
export function formatMcpToolName(tool: string | null | undefined, locale?: LocaleId): string {
  const clean = (tool ?? '').trim();
  if (!clean) return '';
  const canonical = MCP_TOOL_ALIASES[clean] ?? clean;
  if (KNOWN_MCP_TOOLS.has(canonical)) {
    return tDynamic(`mcpTool.${canonical}`, clean, undefined, locale);
  }
  return clean;
}

const KNOWN_POINTER_VERBS = new Set([
  'drag',
  'click',
  'dblclick',
  'right_click',
  'move',
  'wheel',
  'scroll',
  'down',
  'up',
  'key',
  'mousePressed',
  'mouseMoved',
  'mouseReleased',
]);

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
    let params = spec.params;
    if (
      (spec.key === 'activity.tool.pointerCoords' ||
        spec.key === 'activity.tool.pointerAction') &&
      params &&
      typeof params.action === 'string' &&
      KNOWN_POINTER_VERBS.has(params.action)
    ) {
      params = {
        ...params,
        action: tDynamic(`activity.pointerVerb.${params.action}`, params.action, undefined, locale),
      };
    }
    return tDynamic(spec.key, fallback, params, locale);
  }
  return fallback;
}
