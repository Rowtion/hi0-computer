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

const RAW_KERNEL_PREFIX_ZH: ReadonlyArray<readonly [RegExp, string]> = [
  [/^write_file\s+(.+)$/i, '写入 $1'],
  [/^edit_file\s+(.+)$/i, '编辑 $1'],
  [/^patch_file\s+(.+)$/i, '修改 $1'],
  [/^read_file\s+(.+)$/i, '读取 $1'],
  [/^delete_file\s+(.+)$/i, '删除 $1'],
  [/^list_files(?:\s+(.*))?$/i, '浏览文件 $1'],
];

/**
 * Localizes canonical English phase headlines produced by `trace-phases.ts` when rendering
 * in `zh-Hans`, leaving custom/agent-authored titles untouched.
 */
export function localizePhaseTitle(title: string | null | undefined, locale?: LocaleId): string {
  const clean = (title ?? '').trim();
  if (!clean || locale !== 'zh-Hans') return clean;

  let m: RegExpMatchArray | null;
  if ((m = clean.match(/^Updating (\d+) test files?$/i))) return `正在更新 ${m[1]} 个测试文件`;
  if ((m = clean.match(/^Updated (\d+) test files?$/i))) return `更新了 ${m[1]} 个测试文件`;
  if ((m = clean.match(/^Updating (\d+) files?$/i))) return `正在更新 ${m[1]} 个文件`;
  if ((m = clean.match(/^Updated (\d+) files?$/i))) return `更新了 ${m[1]} 个文件`;
  if ((m = clean.match(/^Reading (\d+) files?$/i))) return `正在读取 ${m[1]} 个文件`;
  if ((m = clean.match(/^Read (\d+) files?$/i))) return `读取了 ${m[1]} 个文件`;
  if ((m = clean.match(/^Updating (.+)$/i))) return `正在更新 ${m[1]}`;
  if ((m = clean.match(/^Edited (.+)$/i))) return `编辑 ${m[1]}`;
  if ((m = clean.match(/^Wrote (.+)$/i))) return `写入 ${m[1]}`;
  if ((m = clean.match(/^Read (.+)$/i))) return `读取 ${m[1]}`;
  if ((m = clean.match(/^Created (.+) in (.+)$/i))) return `在 ${m[2]} 中创建了 ${m[1]}`;
  if ((m = clean.match(/^Created (.+)$/i))) return `创建了 ${m[1]}`;
  if (clean === 'Updated workspace files') return '更新工作区文件';
  if (clean === 'Updated git repository') return '更新 Git 仓库';
  if (clean === 'Checked active apps') return '检查运行中的应用';
  if (clean === 'Inspected screen elements') return '检查屏幕元素';
  if ((m = clean.match(/^Inspected (.+)$/i))) return `检查 ${m[1]}`;
  if ((m = clean.match(/^Found (\d+) match(?:es)? \((\d+) searches?\)$/i))) {
    return `找到 ${m[1]} 处匹配（${m[2]} 次搜索）`;
  }
  if ((m = clean.match(/^Searching codebase \((\d+)\)$/i))) return `正在搜索代码库（${m[1]}）`;
  if ((m = clean.match(/^Ran (\d+) searches?$/i))) return `执行了 ${m[1]} 次搜索`;
  if ((m = clean.match(/^Running (\d+) commands?$/i))) return `正在执行 ${m[1]} 条命令`;
  if ((m = clean.match(/^Ran (\d+) commands?$/i))) return `执行了 ${m[1]} 条命令`;
  if ((m = clean.match(/^Browsing (.+) \((\d+) steps?\)$/i))) return `正在浏览 ${m[1]}（${m[2]} 步）`;
  if ((m = clean.match(/^Browsed web \((\d+) steps?\)$/i))) return `浏览网页（${m[1]} 步）`;
  if ((m = clean.match(/^Browsed (.+) \((\d+) steps?\)$/i))) return `浏览 ${m[1]}（${m[2]} 步）`;
  if ((m = clean.match(/^Working in (.+) \((\d+) steps?\)$/i))) {
    return `正在 ${m[1]} 中操作（${m[2]} 步）`;
  }
  if ((m = clean.match(/^Worked in (.+) \((\d+) steps?\)$/i))) {
    return `在 ${m[1]} 中操作（${m[2]} 步）`;
  }
  for (const [re, repl] of RAW_KERNEL_PREFIX_ZH) {
    if (re.test(clean)) return clean.replace(re, repl).trim();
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
  if (fallback) {
    const cleaned = fallback
      .trim()
      .replace(/^(Clicking|Typing into|Hovering)\s+(?:[A-Z]\s+or\s+[A-Z]|[A-Z]\s*\/\s*[A-Z])\s+(?=[A-Z])/i, '$1 ');
    if (locale === 'zh-Hans') {
      let m: RegExpMatchArray | null;
      if ((m = cleaned.match(/^Clicking (.+)$/i))) return `点击 ${m[1]}`;
      if ((m = cleaned.match(/^Typing into (.+)$/i))) return `输入 ${m[1]}`;
      if ((m = cleaned.match(/^Hovering (.+)$/i))) return `悬停 ${m[1]}`;
      if (/^Scrolling up$/i.test(cleaned)) return '向上滚动';
      if (/^Scrolling down$/i.test(cleaned)) return '向下滚动';
      for (const [re, repl] of RAW_KERNEL_PREFIX_ZH) {
        if (re.test(cleaned)) return cleaned.replace(re, repl).trim();
      }
    }
    return cleaned;
  }
  return fallback;
}
