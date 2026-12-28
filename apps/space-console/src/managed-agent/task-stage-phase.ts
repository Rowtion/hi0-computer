import type { ManagedStreamingTurnState, ManagedTurnHeartbeat } from './types';

function isLikelyRawCodeOrEnglishCot(text: string): boolean {
  const s = text.trim();
  if (!s) return true;
  if (/`[^`]+`|\b(?:function|const|let|var|return|import|export|class|=>|\{\}|\[object)\b/.test(s)) {
    return true;
  }
  if (/^(?:I am now|I will now|Let me|Now I|First,? I|Next,? I|Designing|Creating|Writing|Building)\b/i.test(s)) {
    return true;
  }
  if (/\/workspace\/|[a-z0-9_-]+\.(?:js|ts|tsx|css|html|py|json)\b/i.test(s)) {
    return true;
  }
  return false;
}

export function formatLocalizedToolStepLabel(
  toolNameRaw: string,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const toolName = toolNameRaw.trim().toLowerCase();
  if (!toolName) return t('taskStage.phaseExecutingScript');
  if (toolName === 'hi0_artifact_publish' || toolName === 'synthesize_intelligent_ui') {
    return t('taskStage.phasePublishingArtifact');
  }
  if (toolName === 'hi0_artifact_check') {
    return t('taskStage.phaseVerifyingArtifact');
  }
  if (toolName === 'hi0_execute' || toolName === 'shell_exec' || toolName === 'bash') {
    return t('taskStage.phaseExecutingScript');
  }
  if (toolName === 'browser_script' || toolName.includes('browser_script')) {
    return t('taskStage.phaseBrowserScript');
  }
  if (toolName === 'desktop_input' || toolName.includes('desktop_input')) {
    return t('taskStage.phaseDesktopInput');
  }
  if (toolName === 'browser_action' || toolName.includes('browser_action')) {
    return t('taskStage.phaseBrowserAction');
  }
  if (
    toolName.includes('browser') ||
    toolName.includes('web') ||
    toolName.includes('search') ||
    toolName.includes('open_url')
  ) {
    return t('taskStage.phaseBrowsing');
  }
  if (toolName.includes('file') || toolName.includes('write') || toolName.includes('edit')) {
    return t('taskStage.phaseDesigning');
  }
  if (toolName.includes('screenshot') || toolName.includes('vision') || toolName.includes('pointer')) {
    return t('taskStage.phaseVerifyingArtifact');
  }
  return t('taskStage.phaseExecutingScript');
}

export function collapseExecutionFlowSteps(
  tools: ReadonlyArray<{
    callId: string;
    toolName: string;
    status: 'running' | 'completed' | 'failed';
  }>,
  t: (key: string, params?: Record<string, string | number>) => string,
  maxRows = 5,
): Array<{
  key: string;
  label: string;
  status: 'running' | 'completed' | 'failed';
  count: number;
}> {
  const collapsed: Array<{
    key: string;
    label: string;
    status: 'running' | 'completed' | 'failed';
    count: number;
  }> = [];

  for (const tool of tools) {
    const label = formatLocalizedToolStepLabel(tool.toolName, t);
    const prev = collapsed[collapsed.length - 1];
    if (
      prev &&
      prev.status === 'completed' &&
      tool.status === 'completed' &&
      prev.label === label
    ) {
      prev.count += 1;
    } else {
      collapsed.push({
        key: tool.callId,
        label,
        status: tool.status,
        count: 1,
      });
    }
  }

  return collapsed.slice(-Math.max(1, maxRows));
}

export function resolveLiveTaskPhaseLabel(
  streaming: ManagedStreamingTurnState | null,
  heartbeat: ManagedTurnHeartbeat | null,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const activeTool = streaming?.tools
    ? [...streaming.tools].reverse().find((tr) => tr.status === 'running')
    : null;
  const toolName = (activeTool?.toolName || heartbeat?.activeToolName || '').toLowerCase();

  if (toolName) {
    return formatLocalizedToolStepLabel(toolName, t);
  }
  const detail = heartbeat?.detail?.trim() ?? '';
  if (detail && !isLikelyRawCodeOrEnglishCot(detail)) {
    return detail.length > 36 ? `${detail.slice(0, 35)}…` : detail;
  }
  if (streaming?.text?.trim()) {
    return t('taskStage.phaseWritingReply');
  }
  if (streaming?.thought?.trim() || heartbeat?.phase === 'thinking') {
    return t('taskStage.phaseDesigning');
  }
  return t('taskStage.phaseStarting');
}

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const LATIN_WORD_RE = /[A-Za-z]{3,}/;

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(?:^|\s)[#>*]+\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractLatestThoughtHeading(
  rawThought: string | null | undefined,
  locale?: 'zh-Hans' | 'en',
): string | null {
  const text = (rawThought ?? '').trim();
  if (!text) return null;
  let candidate = '';
  const boldHeadings = text.match(/\*\*([^*\n]{2,80})\*\*/g);
  if (boldHeadings && boldHeadings.length > 0) {
    candidate = boldHeadings[boldHeadings.length - 1]!.replace(/^\*\*|\*\*$/g, '').trim();
  } else {
    const clean = stripInlineMarkdown(text);
    if (!clean) return null;
    candidate = clean.split(/(?<=[。！？.!?])\s+/)[0]?.trim() || clean;
  }
  if (!candidate) return null;
  if (locale === 'zh-Hans' && LATIN_WORD_RE.test(candidate) && !CJK_CHAR_RE.test(candidate)) {
    return null;
  }
  return candidate.length > 56 ? `${candidate.slice(0, 56).trim()}…` : candidate;
}
