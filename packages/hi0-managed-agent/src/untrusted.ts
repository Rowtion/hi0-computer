export interface LiveDesktopContextSnapshot {
  capturedAt: string;
  controlState: string;
  focusedWindow: {
    key: string;
    appId: string;
    title: string;
  } | null;
  openWindows: Array<{
    key: string;
    appId: string;
    title: string;
    focused: boolean;
    minimized: boolean;
  }>;
  recentFiles: Array<{
    name: string;
    relPath: string;
    mtimeMs: number;
  }>;
  installedAppsCount?: number;
}

const SECRET_ASSIGNMENT_REGEX =
  /\b([A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?KEY|SECRET(?:_?KEY)?|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY)[A-Z0-9_]*)\s*([:=])\s*(["']?)([^\s"'`,;]{6,})\3/gi;

const CLI_SECRET_FLAG_REGEX =
  /(--(?:password|passwd|token|api-key|secret|access-token)(?:=|\s+))(["']?)([^\s"']{4,})\2/gi;

const BEARER_AUTH_REGEX =
  /(\b(?:Authorization|Bearer)\s*[: ]\s*Bearer\s+)([A-Za-z0-9._~+/-]{12,}=*)/gi;

const URL_CREDENTIALS_REGEX = /\b(https?:\/\/)([^/\s:@]{1,80}):([^/\s@]{1,120})@/gi;

const KNOWN_TOKEN_REGEX =
  /\b(?:sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{30,}|vck_[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

const UNTRUSTED_TAG_REGEX = /<(\s*\/?\s*untrusted\b[^>]*>)/gi;

/**
 * Redacts common secret shapes (env assignments, CLI flags, URL credentials,
 * Bearer headers, and well-known API/JWT token formats) before text enters
 * live context snapshots, previews, or untrusted tool outputs.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(URL_CREDENTIALS_REGEX, '$1[REDACTED]@')
    .replace(BEARER_AUTH_REGEX, '$1[REDACTED]')
    .replace(CLI_SECRET_FLAG_REGEX, '$1[REDACTED]')
    .replace(SECRET_ASSIGNMENT_REGEX, '$1$2[REDACTED]')
    .replace(KNOWN_TOKEN_REGEX, '[REDACTED]');
}

function sanitizeSourceLabel(source: string): string {
  const cleaned = source.replace(/["<>`\r\n]/g, '').trim();
  return cleaned.slice(0, 120) || 'external';
}

/**
 * Wraps external free-text content inside an escape-proof `<untrusted>` boundary
 * so prompt injection instructions embedded in web pages or external MCP responses
 * cannot close the tag early or impersonate system/user instructions.
 */
export function wrapUntrustedContent(
  source: string,
  text: string,
  options?: { redact?: boolean },
): string {
  const safeSource = sanitizeSourceLabel(source);
  const processed = options?.redact === false ? text : redactSecrets(text);
  const defused = processed.replace(UNTRUSTED_TAG_REGEX, '&lt;$1');
  return `<untrusted source="${safeSource}">\n${defused}\n</untrusted>`;
}

/**
 * Wraps free-text fields in external MCP tool outputs without corrupting
 * structured binary/image payloads (`libfx.tool-result`).
 */
export function wrapExternalMcpOutput(source: string, output: unknown): unknown {
  if (typeof output === 'string') {
    return wrapUntrustedContent(source, output);
  }
  if (!output || typeof output !== 'object') {
    return output;
  }
  const obj = output as Record<string, unknown>;
  if (obj.type === 'libfx.tool-result' && typeof obj.text === 'string') {
    return {
      ...obj,
      text: wrapUntrustedContent(source, obj.text),
    };
  }
  if (Array.isArray(obj.content)) {
    return {
      ...obj,
      content: obj.content.map((block) => {
        if (
          block &&
          typeof block === 'object' &&
          (block as Record<string, unknown>).type === 'text' &&
          typeof (block as Record<string, unknown>).text === 'string'
        ) {
          return {
            ...(block as Record<string, unknown>),
            text: wrapUntrustedContent(source, (block as Record<string, unknown>).text as string),
          };
        }
        return block;
      }),
    };
  }
  if (typeof obj.text === 'string') {
    return {
      ...obj,
      text: wrapUntrustedContent(source, obj.text),
    };
  }
  if (typeof obj.markdown === 'string') {
    return {
      ...obj,
      markdown: wrapUntrustedContent(source, obj.markdown),
    };
  }
  return output;
}

function cleanSnippet(value: string, maxLen = 72): string {
  const singleLine = redactSecrets(value).replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

/**
 * Formats a compact, secret-redacted live Hi0 OS desktop snapshot (~80-200 tokens)
 * for per-turn injection so the Managed Agent knows open windows and recent files
 * without burning initial tool rounds.
 */
export function formatLiveContextBlock(
  snapshot: LiveDesktopContextSnapshot | null | undefined,
): string {
  if (!snapshot) return '';
  const lines: string[] = [];

  const timeLabel = (() => {
    const d = new Date(snapshot.capturedAt);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  })();

  lines.push(
    timeLabel ? `[Hi0 Live Desktop Snapshot · ${timeLabel}]` : '[Hi0 Live Desktop Snapshot]',
  );

  if (snapshot.focusedWindow) {
    const title = cleanSnippet(
      snapshot.focusedWindow.title || snapshot.focusedWindow.appId,
      68,
    );
    const appId = cleanSnippet(snapshot.focusedWindow.appId, 36);
    lines.push(`- Focused window: ${title} (${appId})`);
  }

  const visibleWindows = snapshot.openWindows.filter((w) => !w.minimized);
  const minimizedCount = snapshot.openWindows.length - visibleWindows.length;
  if (snapshot.openWindows.length === 0) {
    lines.push('- Open windows: none');
  } else {
    const windowSummary = snapshot.openWindows
      .slice(0, 8)
      .map((w) => {
        const label = cleanSnippet(w.title || w.appId, 44);
        const flags = [w.focused ? 'focused' : '', w.minimized ? 'minimized' : ''].filter(Boolean);
        return flags.length > 0 ? `${label} [${flags.join(',')}]` : label;
      })
      .join('; ');
    const extra =
      snapshot.openWindows.length > 8 ? ` (+${snapshot.openWindows.length - 8} more)` : '';
    const minNote = minimizedCount > 0 ? `, ${minimizedCount} minimized` : '';
    lines.push(
      `- Open windows (${snapshot.openWindows.length}${minNote}): ${windowSummary}${extra}`,
    );
  }

  if (snapshot.recentFiles.length > 0) {
    const filesSummary = snapshot.recentFiles
      .slice(0, 6)
      .map((f) => cleanSnippet(f.relPath || f.name, 48))
      .join(', ');
    lines.push(`- Recent /workspace files: ${filesSummary}`);
  }

  if (typeof snapshot.installedAppsCount === 'number' && snapshot.installedAppsCount > 0) {
    lines.push(`- Installed apps: ${snapshot.installedAppsCount}`);
  }

  return `${lines.join('\n')}\n\n`;
}
