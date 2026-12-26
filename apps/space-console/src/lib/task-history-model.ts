import type { ManagedSessionDetail, ManagedSessionSummary, ManagedToolTrace } from '../managed-agent/types';
import type { LiveWorkspaceOutput } from '../types/activity';
import { normalizeLocale, t } from '../i18n';
import { extractFileExtension } from './file-types';
import { deliverableBoardKind, isImageOutputItem, normalizeWorkspaceRel } from './outputs-model';

const TRIVIAL_VOICE_PATTERNS: RegExp[] = [
  /^live\s*voice$/i,
  /^(?:你好|您好|哈喽|哈罗|喂|在吗|嗨|嘿|早安|早上好|下午好|晚上好|谢谢|好的|收到|停一下|别说了|听得到吗|测试|测试一下|嗯|嗯嗯|啊|呃|哦|啥|什么|等一下|算了)+$/i,
  /^(?:hello|hi|hey|halo|hallo|test|testing|ok|okay|yes|no|yeah|yep|nope|what|huh|hmm|mhm|wait|sorry|thanks|thank you|good morning|good evening|ué|uh|um)+$/i,
];

function stripGreetingPunctuation(raw: string): string {
  return raw
    .trim()
    .replace(/[。，,！？!?、.…~～\s]+/g, ' ')
    .trim();
}

/**
 * Identifies low-signal voice mic-check or greeting-only session titles (e.g. "Live Voice", "你好。",
 * "Hello hello.", "晚上好。") so real tasks stay clearly scannable in Task History.
 */
export function isTrivialVoiceGreetingTitle(rawTitle: string): boolean {
  const clean = stripGreetingPunctuation(rawTitle);
  if (!clean) return true;
  const compact = clean.replace(/\s+/g, '');
  if (compact.length <= 2) return true;
  if (TRIVIAL_VOICE_PATTERNS.some((re) => re.test(clean) || re.test(compact))) {
    return true;
  }
  // Repeated greeting tokens like "Hello hello 。哎呀, 还是没声音, 在吗? 在吗?"
  if (
    compact.length <= 24 &&
    /^(?:你好|哈喽|哈罗|喂|在吗|听得到吗|没声音|还是没声音|哎呀|hello|halo|hi|hey|说话|别说了|停一下)+$/i.test(
      compact,
    )
  ) {
    return true;
  }
  return false;
}

function cleanOutputTitle(item: LiveWorkspaceOutput): string {
  const explicit = item.title?.trim();
  if (explicit) return explicit;
  return item.name.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.[^.]+$/, '') || item.name;
}

function pickPrimaryDeliverable(outputs: readonly LiveWorkspaceOutput[]): LiveWorkspaceOutput | null {
  if (outputs.length === 0) return null;
  const score = (item: LiveWorkspaceOutput): number => {
    if (isImageOutputItem(item)) return 2;
    const kind = deliverableBoardKind(item.name);
    if (kind === 'web') return 4;
    if (kind === 'doc') return 3;
    if (kind === 'data') return 1;
    return 0;
  };
  return (
    outputs
      .slice()
      .sort((a, b) => score(b) - score(a) || (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))[0] ?? null
  );
}

/**
 * Produces a clean human-readable task title:
 * - Keeps substantial user task titles as-is.
 * - Promotes primary deliverable title (e.g., HTML/Markdown report) or first substantive user message
 *   when the raw session title was only an initial greeting like "你好。" or "Live Voice".
 */
export function resolveTaskDisplayTitle(
  session: ManagedSessionSummary | ManagedSessionDetail,
  linkedOutputs: readonly LiveWorkspaceOutput[],
  fallbackUntitled: string,
): string {
  const rawTitle = session.title?.trim() ?? '';
  if (rawTitle && !isTrivialVoiceGreetingTitle(rawTitle)) {
    return rawTitle;
  }

  const primary = pickPrimaryDeliverable(linkedOutputs);
  if (primary) {
    return cleanOutputTitle(primary);
  }

  if ('messages' in session && Array.isArray(session.messages)) {
    const substantiveUserMsg = session.messages.find(
      (m) => m.role === 'user' && m.text.trim() && !isTrivialVoiceGreetingTitle(m.text),
    );
    if (substantiveUserMsg) {
      const oneLine = substantiveUserMsg.text.trim().replace(/\s+/g, ' ');
      return oneLine.length > 48 ? `${oneLine.slice(0, 48)}…` : oneLine;
    }
  }

  const preview = session.lastMessagePreview?.trim().replace(/\s+/g, ' ') ?? '';
  if (preview && preview.length >= 10 && !isTrivialVoiceGreetingTitle(preview)) {
    return preview.length > 48 ? `${preview.slice(0, 48)}…` : preview;
  }

  return rawTitle || fallbackUntitled;
}

/**
 * Determines whether a session represents a real task worth surfacing by default
 * (has linked outputs, is currently running/waiting, or has substantive work beyond mic-check voice greetings).
 */
export function isSubstantiveTask(
  session: ManagedSessionSummary | ManagedSessionDetail,
  linkedOutputs: readonly LiveWorkspaceOutput[],
): boolean {
  if (linkedOutputs.length > 0) return true;
  if (
    session.status === 'running' ||
    session.status === 'waiting_question' ||
    session.status === 'waiting_human'
  ) {
    return true;
  }
  if ('messages' in session && Array.isArray(session.messages)) {
    if (session.messages.some((m) => (m.toolTraces?.length ?? 0) > 0)) return true;
    // An idle session with zero tools, zero outputs, and zero non-empty assistant replies
    // (e.g. an orphaned Live Voice ASR glitch like "what" or an abandoned turn) is NEVER a completed task.
    const hasAssistantReply = session.messages.some(
      (m) => m.role === 'assistant' && m.text.trim().length > 0,
    );
    if (!hasAssistantReply) return false;
    // Pure ephemeral Live Voice chatter (every message is `mmsg_live_*`) without any tool call
    // or deliverable belongs to voice conversation, not a completed desktop task card.
    const allLiveTranscripts =
      session.messages.length > 0 &&
      session.messages.every((m) => m.id.startsWith('mmsg_live_'));
    if (allLiveTranscripts) return false;
  } else if (
    session.status === 'idle' &&
    session.usage !== undefined &&
    (session.stepCount ?? 0) === 0 &&
    (session.usage.outputTokens ?? 0) === 0
  ) {
    return false;
  }
  const rawTitle = session.title?.trim() ?? '';
  if (rawTitle && !isTrivialVoiceGreetingTitle(rawTitle)) {
    return true;
  }
  return false;
}

/**
 * Groups workspace outputs by sessionId for O(1) task-to-deliverable lookup.
 */
export function indexOutputsBySession(
  outputs: readonly LiveWorkspaceOutput[],
): Map<string, LiveWorkspaceOutput[]> {
  const bySession = new Map<string, LiveWorkspaceOutput[]>();
  const files = outputs
    .filter((o) => !o.isDirectory)
    .slice()
    .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));

  for (const item of files) {
    const sid = item.sessionId?.trim();
    if (!sid) continue;
    const bucket = bySession.get(sid);
    if (bucket) bucket.push(item);
    else bySession.set(sid, [item]);
  }
  return bySession;
}

/**
 * Selects up to `limit` visual-first preview deliverables for compact task rows (e.g., Desktop Card).
 */
export function selectTaskThumbDeliverables(
  outputs: readonly LiveWorkspaceOutput[],
  limit = 3,
): LiveWorkspaceOutput[] {
  if (outputs.length <= limit) return outputs.slice();
  const images = outputs.filter((o) => isImageOutputItem(o));
  const web = outputs.filter((o) => !isImageOutputItem(o) && deliverableBoardKind(o.name) === 'web');
  const rest = outputs.filter((o) => !isImageOutputItem(o) && deliverableBoardKind(o.name) !== 'web');
  return [...images, ...web, ...rest].slice(0, limit);
}

export type DayBucketId = 'today' | 'yesterday' | 'earlier';

export function resolveDayBucket(timestampMs: number, nowMs = Date.now()): DayBucketId {
  const now = new Date(nowMs);
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86_400_000;
  if (timestampMs >= todayStart) return 'today';
  if (timestampMs >= yesterdayStart) return 'yesterday';
  return 'earlier';
}

export interface ParsedToolStep {
  toolName: string;
  actionLabel: string;
  summary: string;
  inputBlock: string;
  outputBlock: string;
  producedOutputs: LiveWorkspaceOutput[];
}

function tryParseJson(raw?: string): unknown {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function firstMeaningfulLine(text: string, maxLen = 78): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const line = lines[0] ?? text.trim();
  return line.length > maxLen ? `${line.slice(0, maxLen)}…` : line;
}

function humanizeToolAction(toolName: string, locale: string): string {
  const resolvedLocale = normalizeLocale(locale) ?? undefined;
  const lower = toolName.trim().toLowerCase();
  if (
    lower === 'shell' ||
    lower === 'shell_exec' ||
    lower === 'bash' ||
    lower === 'run_command' ||
    lower === 'hi0_execute' ||
    lower === 'execute_code'
  ) {
    return t('taskHistory.action.runCommand', undefined, resolvedLocale);
  }
  if (lower === 'hi0_artifact_check') {
    return resolvedLocale === 'en' ? 'Verify artifact' : '视觉验收';
  }
  if (lower === 'hi0_artifact_read') {
    return resolvedLocale === 'en' ? 'Read artifact' : '读取产物';
  }
  if (lower === 'hi0_artifact_data') {
    return resolvedLocale === 'en' ? 'Artifact data' : '读写产物数据';
  }
  if (lower === 'hi0_screenshot') {
    return resolvedLocale === 'en' ? 'Capture screen' : '截取画面';
  }
  if (
    lower.includes('deliver') ||
    lower.includes('publish') ||
    lower.includes('declare_output') ||
    lower === 'hi0_present' ||
    lower.includes('present')
  ) {
    return t('taskHistory.action.publishOutput', undefined, resolvedLocale);
  }
  if (lower.includes('synthesize_intelligent_ui') || lower.includes('intelligent_ui')) {
    return t('taskHistory.action.generateReport', undefined, resolvedLocale);
  }
  if (lower.includes('search') || lower.includes('web_fetch') || lower.includes('fetch')) {
    return t('taskHistory.action.webSearch', undefined, resolvedLocale);
  }
  if (lower.includes('read') || lower.includes('write') || lower.includes('edit') || lower.includes('file')) {
    return t('taskHistory.action.workspaceFiles', undefined, resolvedLocale);
  }
  if (lower.includes('browser') || lower.includes('open_url') || lower.includes('navigate')) {
    return t('taskHistory.action.browser', undefined, resolvedLocale);
  }
  if (lower.includes('screenshot') || lower.includes('observe') || lower.includes('desktop') || lower.includes('ui_')) {
    return t('taskHistory.action.desktopUi', undefined, resolvedLocale);
  }
  if (lower.includes('wallpaper') || lower.includes('theme') || lower.includes('desktop_custom')) {
    return t('taskHistory.action.desktopAppearance', undefined, resolvedLocale);
  }
  if (lower.includes('dispatch') || lower.includes('worker') || lower.includes('steer')) {
    return t('taskHistory.action.dispatchTask', undefined, resolvedLocale);
  }
  if (lower.includes('timer') || lower.includes('reminder') || lower.includes('schedule')) {
    return t('activitySidebar.scheduledTitle', undefined, resolvedLocale);
  }
  return toolName.replace(/_/g, ' ');
}

const WORKSPACE_PATH_RE = /(?:\/workspace\/|(?<![a-zA-Z0-9_.-])(?:out|downloads)\/)[^\s"'`<>|,)}\\;‘’“”]+/g;

function extractWorkspaceRels(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  WORKSPACE_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WORKSPACE_PATH_RE.exec(text)) !== null) {
    const cleaned = match[0].replace(/[.,;:!?)'"]+$/, '');
    const rel = normalizeWorkspaceRel(cleaned);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    found.push(rel);
  }
  return found;
}

function extractTruncatedJsonField(raw: string, field: string): string {
  const re = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`);
  const m = re.exec(raw);
  if (!m?.[1]) return '';
  return m[1]
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
}

function cleanTruncatedJsonDisplay(raw: string, preferredFields: readonly string[]): string {
  for (const field of preferredFields) {
    const val = extractTruncatedJsonField(raw, field);
    if (val) return val;
  }
  return '';
}

function extractHi0PhaseTitle(codeText: string): string {
  if (!codeText) return '';
  const exact = codeText.match(/hi0\.phase\(\s*["']([^"'\n]{2,120})["']/);
  if (exact?.[1]?.trim()) return exact[1].trim();
  // Handle truncated preview right inside hi0.phase("打开浏览器访...
  const partial = codeText.match(/hi0\.phase\(\s*["']([^"'\n]{2,120})$/);
  if (partial?.[1]?.trim()) return `${partial[1].trim().replace(/\\+$/, '')}…`;
  return '';
}

function compactWorkspaceFileLabel(rawPath: string): string {
  const clean = normalizeWorkspaceRel(rawPath).replace(/^\/+/, '');
  if (!clean) return '';
  const parts = clean.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : clean;
}

function summarizeShellCommand(rawCommand: string, locale: string): string {
  const isZh = normalizeLocale(locale) === 'zh-Hans';
  const trimmed = rawCommand.trim();
  if (!trimmed) return '';

  // Recognize heredoc writes like `cat << 'EOF' > /tmp/luad/run_analysis.py` or `cat > file << 'EOF'`
  const heredocWrite =
    trimmed.match(/^cat\s+<<\s*['"]?[A-Za-z0-9_-]+['"]?\s*>{1,2}\s*([^\s\n]+)/) ??
    trimmed.match(/^cat\s+>{1,2}\s*([^\s\n]+)\s+<<\s*['"]?[A-Za-z0-9_-]+['"]?/);
  if (heredocWrite?.[1]) {
    const fileLabel = compactWorkspaceFileLabel(heredocWrite[1]) || heredocWrite[1];
    return isZh ? `写入 ${fileLabel}` : `Write ${fileLabel}`;
  }

  // Recognize multiline inline Python scripts whose first line is just `python3 -c '` or `/path/python -c '`
  const firstLine = firstMeaningfulLine(trimmed, 78);
  if (/^(?:\S*\/)?python3?(?:\.\d+)?\s+-c\s+['"]?\s*$/.test(firstLine)) {
    const commentHint = trimmed
      .split(/\r?\n/)
      .slice(1)
      .map((l) => l.trim())
      .find((l) => l.startsWith('#') && !l.startsWith('#!'))
      ?.replace(/^#+\s*/, '')
      .trim();
    if (commentHint && commentHint.length <= 44) {
      return isZh ? `Python 脚本（${commentHint}）` : `Python script (${commentHint})`;
    }
    return isZh ? 'Python 脚本' : 'Python script';
  }

  return firstLine;
}

/**
 * Converts a raw `ManagedToolTrace` (often storing stringified JSON in inputPreview / outputPreview)
 * into clean, human-readable Input, Output, semantic summary, and clickable produced files.
 */
export function parseManagedToolTrace(
  trace: ManagedToolTrace,
  outputsByRel: ReadonlyMap<string, LiveWorkspaceOutput>,
  locale = 'zh-Hans',
): ParsedToolStep {
  const actionLabel = humanizeToolAction(trace.toolName, locale);
  const lowerToolName = trace.toolName.trim().toLowerCase();
  const isArtifactTool = lowerToolName.startsWith('hi0_artifact_');
  const parsedIn = tryParseJson(trace.inputPreview);
  const parsedOut = tryParseJson(trace.outputPreview);

  let summary = '';
  let inputBlock = trace.inputPreview?.trim() ?? '';

  if (parsedIn && typeof parsedIn === 'object' && !Array.isArray(parsedIn)) {
    const rec = parsedIn as Record<string, unknown>;
    if (lowerToolName === 'hi0_artifact_publish' && typeof rec.title === 'string' && rec.title.trim()) {
      summary = rec.title.trim();
      inputBlock = JSON.stringify(rec, null, 2);
    } else if (
      lowerToolName === 'hi0_artifact_read' &&
      Array.isArray(rec.guide) &&
      rec.guide.length > 0
    ) {
      summary = rec.guide.map((g) => String(g).trim()).filter(Boolean).join(', ');
      inputBlock = JSON.stringify(rec, null, 2);
    } else if (
      lowerToolName === 'hi0_artifact_check' &&
      typeof rec.version === 'number' &&
      Number.isFinite(rec.version)
    ) {
      summary = `v${rec.version}`;
      inputBlock = JSON.stringify(rec, null, 2);
    } else if (typeof rec.description === 'string' && rec.description.trim()) {
      summary = rec.description.trim();
      inputBlock =
        typeof rec.command === 'string' && rec.command.trim()
          ? `$ ${rec.command.trim()}`
          : typeof rec.code === 'string' && rec.code.trim()
            ? rec.code.trim()
            : JSON.stringify(rec, null, 2);
    } else if (typeof rec.title === 'string' && rec.title.trim()) {
      summary = rec.title.trim();
      inputBlock =
        typeof rec.code === 'string' && rec.code.trim()
          ? rec.code.trim()
          : JSON.stringify(rec, null, 2);
    } else if (typeof rec.command === 'string' && rec.command.trim()) {
      summary = summarizeShellCommand(rec.command, locale);
      inputBlock = `$ ${rec.command.trim()}`;
    } else if (typeof rec.code === 'string' && rec.code.trim()) {
      summary = extractHi0PhaseTitle(rec.code) || firstMeaningfulLine(rec.code);
      inputBlock = rec.code.trim();
    } else if (typeof rec.path === 'string' && rec.path.trim()) {
      summary = compactWorkspaceFileLabel(rec.path) || rec.path.trim();
      inputBlock = JSON.stringify(rec, null, 2);
    } else if (typeof rec.query === 'string' && rec.query.trim()) {
      summary = firstMeaningfulLine(rec.query);
      inputBlock = rec.query.trim();
    } else if (typeof rec.url === 'string' && rec.url.trim()) {
      summary = firstMeaningfulLine(rec.url);
      inputBlock = rec.url.trim();
    } else if (typeof rec.pattern === 'string' && rec.pattern.trim()) {
      summary = rec.pattern.trim();
      inputBlock = JSON.stringify(rec, null, 2);
    } else if (typeof rec.expression === 'string' && rec.expression.trim()) {
      summary = firstMeaningfulLine(rec.expression);
      inputBlock = rec.expression.trim();
    } else if (Array.isArray(rec.outputs) && rec.outputs.length > 0) {
      const firstOut = rec.outputs[0] as Record<string, unknown> | undefined;
      summary =
        (typeof firstOut?.title === 'string' && firstOut.title.trim()) ||
        (typeof firstOut?.path === 'string' && firstOut.path.trim()) ||
        `${rec.outputs.length} files`;
      inputBlock = JSON.stringify(rec, null, 2);
    } else if (typeof rec.contextNotes === 'string' && rec.contextNotes.trim()) {
      summary = firstMeaningfulLine(rec.contextNotes);
      inputBlock = rec.contextNotes.trim();
    } else if (typeof rec.instruction === 'string' && rec.instruction.trim()) {
      summary = firstMeaningfulLine(rec.instruction);
      inputBlock = rec.instruction.trim();
    } else if (typeof rec.prompt === 'string' && rec.prompt.trim()) {
      summary = firstMeaningfulLine(rec.prompt);
      inputBlock = rec.prompt.trim();
    } else if (typeof rec.action === 'string' && rec.action.trim()) {
      summary = rec.action.trim();
      inputBlock = JSON.stringify(rec, null, 2);
    } else if (Object.keys(rec).length === 0) {
      summary = '';
      inputBlock = '';
    } else {
      const firstScalar = Object.values(rec).find(
        (val): val is string | number =>
          (typeof val === 'string' && val.trim().length > 0) || typeof val === 'number',
      );
      const pretty = JSON.stringify(rec, null, 2);
      summary =
        firstScalar !== undefined ? firstMeaningfulLine(String(firstScalar)) : '';
      inputBlock = pretty;
    }
  } else if (inputBlock) {
    if (inputBlock.startsWith('{')) {
      const lowerTool = trace.toolName.trim().toLowerCase();
      const isShellLike =
        lowerTool === 'shell' ||
        lowerTool === 'shell_exec' ||
        lowerTool === 'bash' ||
        lowerTool === 'run_command';
      const outputRelFallback =
        isShellLike || isArtifactTool
          ? ''
          : (extractWorkspaceRels(trace.outputPreview ?? '')
              .map((rel) => compactWorkspaceFileLabel(rel))
              .find(Boolean) ?? '');
      const extractedDesc = cleanTruncatedJsonDisplay(
        inputBlock,
        lowerToolName === 'hi0_artifact_publish'
          ? ['title', 'label']
          : ['description', 'title'],
      );
      const extractedCmd = extractTruncatedJsonField(inputBlock, 'command');
      const extracted =
        extractedDesc ||
        (isShellLike && extractedCmd
          ? summarizeShellCommand(extractedCmd, locale)
          : lowerToolName === 'hi0_artifact_publish'
            ? ''
            : cleanTruncatedJsonDisplay(inputBlock, [
                'path',
                'command',
                'contextNotes',
                'instruction',
                'prompt',
                'query',
                'url',
              ]));
      const extractedLooksTruncated =
        !isShellLike &&
        !extractedDesc &&
        Boolean(extracted) &&
        (extracted.endsWith('…') || extracted.endsWith('...')) &&
        Boolean(outputRelFallback);
      const phaseFromCode = extracted
        ? ''
        : extractHi0PhaseTitle(extractTruncatedJsonField(inputBlock, 'code'));
      const best =
        (extractedLooksTruncated ? outputRelFallback : extracted) ||
        phaseFromCode ||
        outputRelFallback;
      summary = best ? (isShellLike && !extractedDesc ? best : firstMeaningfulLine(best)) : '';
      if (extractedCmd) {
        inputBlock = `$ ${extractedCmd}`;
      } else if (extracted) {
        inputBlock = extracted;
      } else {
        const extractedCode = extractTruncatedJsonField(inputBlock, 'code');
        if (extractedCode) inputBlock = extractedCode;
      }
    } else {
      summary = firstMeaningfulLine(inputBlock);
    }
  }

  let outputBlock = trace.outputPreview?.trim() ?? '';
  if (parsedOut && typeof parsedOut === 'object' && !Array.isArray(parsedOut)) {
    const rec = parsedOut as Record<string, unknown>;
    const dataRec =
      rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
        ? (rec.data as Record<string, unknown>)
        : null;
    if (!summary) {
      const outTitle =
        (typeof dataRec?.title === 'string' && dataRec.title.trim()) ||
        (typeof rec.title === 'string' && rec.title.trim()) ||
        '';
      if (outTitle) {
        summary = firstMeaningfulLine(outTitle);
      } else if (
        lowerToolName === 'hi0_artifact_check' &&
        typeof dataRec?.version === 'number' &&
        Number.isFinite(dataRec.version)
      ) {
        summary = `v${dataRec.version}`;
      }
    }
    const chunks: string[] = [];
    if (typeof rec.stdout === 'string' && rec.stdout.trim()) chunks.push(rec.stdout.trim());
    if (typeof rec.stderr === 'string' && rec.stderr.trim()) chunks.push(rec.stderr.trim());
    if (typeof rec.output === 'string' && rec.output.trim()) chunks.push(rec.output.trim());
    if (typeof rec.result === 'string' && rec.result.trim()) chunks.push(rec.result.trim());
    if (typeof rec.summary === 'string' && rec.summary.trim()) chunks.push(rec.summary.trim());
    if (typeof rec.message === 'string' && rec.message.trim()) chunks.push(rec.message.trim());
    if (typeof rec.title === 'string' && rec.title.trim()) chunks.push(rec.title.trim());
    if (typeof dataRec?.title === 'string' && dataRec.title.trim()) {
      chunks.push(dataRec.title.trim());
    }
    if (typeof rec.savedOutputPath === 'string' && rec.savedOutputPath.trim()) {
      chunks.push(rec.savedOutputPath.trim());
    }
    if (typeof rec.error === 'string' && rec.error.trim()) chunks.push(`ERROR: ${rec.error.trim()}`);
    if (chunks.length > 0) {
      outputBlock = chunks.join('\n\n');
    } else {
      outputBlock = JSON.stringify(rec, null, 2);
    }
  } else if (outputBlock.startsWith('{')) {
    const extracted = cleanTruncatedJsonDisplay(outputBlock, [
      'stdout',
      'summary',
      'title',
      'message',
      'savedOutputPath',
      'error',
    ]);
    if (!summary) {
      const outTitle = cleanTruncatedJsonDisplay(outputBlock, ['title']);
      if (outTitle) {
        summary = firstMeaningfulLine(outTitle);
      } else if (lowerToolName === 'hi0_artifact_check') {
        const verM = /"version"\s*:\s*(\d+)/.exec(outputBlock);
        if (verM?.[1]) summary = `v${verM[1]}`;
      }
    }
    if (extracted) {
      outputBlock = extracted;
    }
  }
  if (!summary && lowerToolName === 'hi0_artifact_publish' && inputBlock.startsWith('{')) {
    const fallbackDesc = cleanTruncatedJsonDisplay(inputBlock, ['description']);
    if (fallbackDesc) summary = firstMeaningfulLine(fallbackDesc);
  }
  if (lowerToolName === 'hi0_artifact_publish' && summary) {
    const rawOut = trace.outputPreview ?? '';
    const verM = /"version"\s*:\s*(\d+)/.exec(rawOut);
    const verNum = verM?.[1] ? Number(verM[1]) : 0;
    if (verNum >= 2 && !/\bv\d+\b/i.test(summary)) {
      summary = `${summary} (v${verNum})`;
    }
  }

  // Collect clickable previewable workspace outputs mentioned in this step's input or output
  const candidateRels = isArtifactTool
    ? []
    : [
        ...extractWorkspaceRels(trace.outputPreview ?? ''),
        ...extractWorkspaceRels(trace.inputPreview ?? ''),
      ];
  const producedOutputs: LiveWorkspaceOutput[] = [];
  const seenOut = new Set<string>();
  for (const rel of candidateRels) {
    if (seenOut.has(rel)) continue;
    const hit = outputsByRel.get(rel);
    if (hit) {
      seenOut.add(rel);
      producedOutputs.push(hit);
    }
  }

  return {
    toolName: trace.toolName,
    actionLabel,
    summary,
    inputBlock,
    outputBlock,
    producedOutputs,
  };
}

export function deliverableMicroBadge(name: string): {
  ext: string;
  kind: 'image' | 'web' | 'doc' | 'data' | 'other';
} {
  if (isImageOutputItem({ name, path: name, isDirectory: false })) {
    return { ext: extractFileExtension(name).replace(/^\./, '').toUpperCase().slice(0, 4) || 'IMG', kind: 'image' };
  }
  const kind = deliverableBoardKind(name);
  const ext = extractFileExtension(name).replace(/^\./, '').toUpperCase().slice(0, 4);
  if (kind === 'web') return { ext: ext || 'HTML', kind: 'web' };
  if (kind === 'data') return { ext: ext || 'DATA', kind: 'data' };
  if (kind === 'doc') return { ext: ext || 'DOC', kind: 'doc' };
  return { ext: ext || 'FILE', kind: 'other' };
}
