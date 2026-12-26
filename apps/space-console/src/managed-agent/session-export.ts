import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { parseManagedToolTrace, type ParsedToolStep } from '../lib/task-history-model';
import type { LiveWorkspaceOutput } from '../types/activity';
import type {
  ManagedMessage,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
  ManagedToolScreenshot,
  ManagedToolTrace,
} from './types';

export interface SessionReplayFrame {
  key: string;
  frameIndex: number;
  sessionId: string;
  screenshot: ManagedToolScreenshot;
  imageUrl: string;
  trace: ManagedToolTrace;
  parsed: ParsedToolStep;
}

export function buildStepScreenshotUrl(sessionId: string, filename: string): string {
  return appendViewerTokenToUrl(
    `/api/managed/sessions/${encodeURIComponent(sessionId)}/screenshots/${encodeURIComponent(filename)}`,
  );
}

export function collectSessionReplayFrames(
  session: ManagedSessionDetail | ManagedSessionSummary | null,
  streaming: ManagedStreamingTurnState | null,
  outputsByRel: ReadonlyMap<string, LiveWorkspaceOutput>,
  locale: string,
): SessionReplayFrame[] {
  if (!session) return [];
  const frames: SessionReplayFrame[] = [];
  const messages: readonly ManagedMessage[] =
    'messages' in session && Array.isArray(session.messages) ? session.messages : [];

  const appendTraces = (traces: readonly ManagedToolTrace[] | undefined) => {
    if (!traces || traces.length === 0) return;
    for (const tr of traces) {
      if (!tr.screenshots || tr.screenshots.length === 0) continue;
      const parsed = parseManagedToolTrace(tr, outputsByRel, locale);
      for (const shot of tr.screenshots) {
        frames.push({
          key: `${tr.callId}:${shot.id}`,
          frameIndex: frames.length,
          sessionId: session.id,
          screenshot: shot,
          imageUrl: buildStepScreenshotUrl(session.id, shot.filename),
          trace: tr,
          parsed,
        });
      }
    }
  };

  for (const msg of messages) {
    appendTraces(msg.toolTraces);
  }
  if (streaming && streaming.sessionId === session.id) {
    appendTraces(streaming.tools);
  }
  return frames;
}

export interface SessionExportJson {
  schemaVersion: 1;
  exportedAt: string;
  session: {
    id: string;
    title: string;
    status: string;
    provider: string;
    model: string;
    createdAt: string;
    updatedAt: string;
  };
  deliverables: Array<{
    name: string;
    title?: string;
    path: string;
    size: number;
    mtimeMs: number;
  }>;
  messages: Array<{
    id: string;
    role: string;
    mode?: string;
    createdAt: string;
    text: string;
    thought?: string;
    stopReason?: string;
    toolTraces: Array<{
      callId: string;
      toolName: string;
      status: string;
      startedAt: string;
      endedAt?: string;
      durationMs?: number;
      inputPreview?: string;
      outputPreview?: string;
      isError?: boolean;
      screenshots: Array<
        ManagedToolScreenshot & {
          apiPath: string;
        }
      >;
    }>;
  }>;
}

function formatIso(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  try {
    return new Date(ts).toISOString();
  } catch {
    return '';
  }
}

function buildScreenshotApiPath(sessionId: string, filename: string): string {
  return `/api/managed/sessions/${encodeURIComponent(sessionId)}/screenshots/${encodeURIComponent(filename)}`;
}

function getSessionMessages(session: ManagedSessionDetail | ManagedSessionSummary): readonly ManagedMessage[] {
  return 'messages' in session && Array.isArray(session.messages) ? session.messages : [];
}

function mapTraceForExport(sessionId: string, trace: ManagedToolTrace) {
  const durationMs =
    typeof trace.endedAt === 'number' && trace.endedAt >= trace.startedAt
      ? Math.round(trace.endedAt - trace.startedAt)
      : undefined;
  const screenshots = (trace.screenshots ?? []).map((shot) => ({
    ...shot,
    apiPath: buildScreenshotApiPath(sessionId, shot.filename),
  }));
  return {
    callId: trace.callId,
    toolName: trace.toolName,
    status: trace.status,
    startedAt: formatIso(trace.startedAt),
    ...(trace.endedAt ? { endedAt: formatIso(trace.endedAt) } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(trace.inputPreview !== undefined ? { inputPreview: trace.inputPreview } : {}),
    ...(trace.outputPreview !== undefined ? { outputPreview: trace.outputPreview } : {}),
    ...(trace.isError !== undefined ? { isError: trace.isError } : {}),
    screenshots,
  };
}

export function buildSessionExportJson(
  session: ManagedSessionDetail | ManagedSessionSummary,
  taskOutputs: readonly LiveWorkspaceOutput[] = [],
  exportedAt = new Date().toISOString(),
): SessionExportJson {
  const messages = getSessionMessages(session);
  return {
    schemaVersion: 1,
    exportedAt,
    session: {
      id: session.id,
      title: session.title || 'Untitled Session',
      status: session.status,
      provider: session.provider,
      model: session.model,
      createdAt: formatIso(session.createdAt),
      updatedAt: formatIso(session.updatedAt),
    },
    deliverables: taskOutputs.map((out) => ({
      name: out.name,
      ...(out.title ? { title: out.title } : {}),
      path: out.path,
      size: out.size,
      mtimeMs: out.mtimeMs,
    })),
    messages: messages.map((msg) => ({
      id: msg.id,
      role: msg.role,
      ...(msg.mode ? { mode: msg.mode } : {}),
      createdAt: formatIso(msg.createdAt),
      text: msg.text,
      ...(msg.thought ? { thought: msg.thought } : {}),
      ...(msg.stopReason ? { stopReason: msg.stopReason } : {}),
      toolTraces: (msg.toolTraces ?? []).map((tr) => mapTraceForExport(session.id, tr)),
    })),
  };
}

function escapeFence(text: string): string {
  return text.replace(/```/g, '\\`\\`\\`');
}

export function buildSessionExportMarkdown(
  session: ManagedSessionDetail | ManagedSessionSummary,
  taskOutputs: readonly LiveWorkspaceOutput[] = [],
  exportedAt = new Date().toISOString(),
): string {
  const data = buildSessionExportJson(session, taskOutputs, exportedAt);
  const lines: string[] = [];

  lines.push(`# ${data.session.title}`);
  lines.push('');
  lines.push(`- **Session ID**: \`${data.session.id}\``);
  lines.push(`- **Status**: ${data.session.status}`);
  lines.push(`- **Provider / Model**: \`${data.session.provider}\` / \`${data.session.model}\``);
  if (data.session.createdAt) lines.push(`- **Created**: ${data.session.createdAt}`);
  if (data.session.updatedAt) lines.push(`- **Updated**: ${data.session.updatedAt}`);
  lines.push(`- **Exported**: ${data.exportedAt}`);
  lines.push('');

  if (data.deliverables.length > 0) {
    lines.push('## Deliverables');
    lines.push('');
    for (const item of data.deliverables) {
      const label = item.title ? `${item.title} (\`${item.path}\`)` : `\`${item.path}\``;
      lines.push(`- ${label} — ${item.size} bytes`);
    }
    lines.push('');
  }

  lines.push('## Transcript');
  lines.push('');

  if (data.messages.length === 0) {
    lines.push('_No messages recorded in this session._');
    lines.push('');
  }

  data.messages.forEach((msg, idx) => {
    const roleHeading =
      msg.role === 'user' ? 'User' : msg.role === 'system' ? 'System' : 'Assistant';
    const modeTag = msg.mode ? ` [${msg.mode}]` : '';
    const timeTag = msg.createdAt ? ` · ${msg.createdAt}` : '';
    lines.push(`### ${idx + 1}. ${roleHeading}${modeTag}${timeTag}`);
    lines.push('');

    if (msg.thought?.trim()) {
      lines.push('<details>');
      lines.push('<summary>Reasoning</summary>');
      lines.push('');
      lines.push('```text');
      lines.push(escapeFence(msg.thought.trim()));
      lines.push('```');
      lines.push('</details>');
      lines.push('');
    }

    if (msg.toolTraces.length > 0) {
      lines.push('#### Tool Steps');
      lines.push('');
      msg.toolTraces.forEach((tr, stepIdx) => {
        const durStr = tr.durationMs !== undefined ? ` (${tr.durationMs} ms)` : '';
        lines.push(`${stepIdx + 1}. **\`${tr.toolName}\`** — ${tr.status}${durStr}`);
        if (tr.inputPreview) {
          lines.push(`   - Input: \`${tr.inputPreview.replace(/\s+/g, ' ').trim()}\``);
        }
        if (tr.outputPreview) {
          lines.push(`   - Output: \`${tr.outputPreview.replace(/\s+/g, ' ').trim()}\``);
        }
        if (tr.screenshots.length > 0) {
          lines.push('   - Screenshots:');
          for (const shot of tr.screenshots) {
            lines.push(
              `     - \`${shot.filename}\` (${shot.mimeType}, ${shot.bytes} bytes) — \`${shot.apiPath}\``,
            );
          }
        }
      });
      lines.push('');
    }

    if (msg.text.trim()) {
      lines.push(msg.text.trim());
      lines.push('');
    }
  });

  return lines.join('\n');
}

export function buildSessionExportFilename(
  session: ManagedSessionDetail | ManagedSessionSummary,
  ext: 'md' | 'json',
): string {
  const rawSlug = (session.title || session.id || 'session')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42);
  const slug = rawSlug || session.id.slice(0, 16) || 'session';
  const datePart = new Date(session.updatedAt || Date.now()).toISOString().slice(0, 10);
  return `hi0-session-${slug}-${datePart}.${ext}`;
}

export function downloadSessionExport(
  session: ManagedSessionDetail | ManagedSessionSummary,
  taskOutputs: readonly LiveWorkspaceOutput[],
  format: 'markdown' | 'json',
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const isJson = format === 'json';
  const content = isJson
    ? JSON.stringify(buildSessionExportJson(session, taskOutputs), null, 2)
    : buildSessionExportMarkdown(session, taskOutputs);
  const mimeType = isJson ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
  const filename = buildSessionExportFilename(session, isJson ? 'json' : 'md');

  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export function buildBulkSessionExportJson(
  sessions: readonly (ManagedSessionDetail | ManagedSessionSummary)[],
  outputsBySession: ReadonlyMap<string, readonly LiveWorkspaceOutput[]> = new Map(),
  exportedAt = new Date().toISOString(),
): {
  schemaVersion: 1;
  exportedAt: string;
  count: number;
  sessions: SessionExportJson[];
} {
  return {
    schemaVersion: 1,
    exportedAt,
    count: sessions.length,
    sessions: sessions.map((sess) =>
      buildSessionExportJson(sess, outputsBySession.get(sess.id) ?? [], exportedAt),
    ),
  };
}

export function downloadBulkSessionExport(
  sessions: readonly (ManagedSessionDetail | ManagedSessionSummary)[],
  outputsBySession: ReadonlyMap<string, readonly LiveWorkspaceOutput[]> = new Map(),
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || sessions.length === 0) {
    return;
  }
  const exportedAt = new Date().toISOString();
  const bundle = buildBulkSessionExportJson(sessions, outputsBySession, exportedAt);
  const content = JSON.stringify(bundle, null, 2);
  const datePart = exportedAt.slice(0, 10);
  const filename = `hi0-sessions-export-${sessions.length}-${datePart}.json`;

  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}
