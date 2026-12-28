/**
 * Compact line-oriented window and accessibility/DOM snapshot formatters.
 *
 * Inspired by Vercel Labs Native SDK's deterministic text snapshots:
 * replaces verbose repeated JSON keys with compact single-line records
 * (`@w1`, `@e1s1n1`) that cut LLM input tokens by ~55–65% while keeping
 * every ref directly callable in `hi0.ui.click()`, `hi0.ui.fill()`, and
 * `hi0.app.window()`.
 */

export interface CompactWindowEntry {
  windowId?: string;
  key?: string;
  appId?: string;
  app?: string;
  title?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  focused?: boolean;
  maximized?: boolean;
  minimized?: boolean;
  offscreen?: boolean;
}

export interface CompactWindowRefInfo {
  ref: string;
  windowId: string;
  appId?: string;
  title?: string;
}

export interface CompactObserveNodeInput {
  ref: string;
  role: string;
  tag?: string;
  name?: string;
  text?: string;
  href?: string;
  value?: string;
  inputType?: string;
  checked?: boolean;
  selected?: boolean;
  disabled?: boolean;
  inViewport?: boolean;
  redacted?: boolean;
  actions?: string[];
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface CompactObserveSnapshotMeta {
  snapshotId: string;
  captureId?: string;
  elapsedMs?: number;
  channel: 'cdp' | 'atspi';
  coordinateSpace: 'viewport' | 'desktop';
  appName?: string;
  windowId?: string | null;
  title?: string;
  url?: string;
  totalNodes: number;
  query?: string;
  complete?: boolean;
  truncatedReasons?: string[];
  offscreenSkipped?: number;
  modalBlocking?: boolean;
  modalTitle?: string;
}

const SHORT_WINDOW_REF_RE = /^@w([1-9]\d*)$/i;

function quoteCompact(raw: string | undefined, maxLen = 96): string {
  if (!raw) return '""';
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const clipped = collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
  return JSON.stringify(clipped);
}

/**
 * Parse a short window ref like `@w1` into its 0-based index in the current window list.
 */
export function parseCompactWindowRef(raw: string | undefined | null): number | null {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(SHORT_WINDOW_REF_RE);
  if (!match) return null;
  const idx = Number.parseInt(match[1], 10) - 1;
  return Number.isInteger(idx) && idx >= 0 ? idx : null;
}

/**
 * Resolve a `@w1` ref against the active window list, returning the matched window or undefined.
 */
export function resolveCompactWindowRef<T>(
  raw: string | undefined | null,
  windows: readonly T[],
): T | undefined {
  const idx = parseCompactWindowRef(raw);
  if (idx === null || idx >= windows.length) return undefined;
  return windows[idx];
}

/**
 * Format active desktop windows as a compact line-oriented text table:
 *   window @w1 [chromium] "Example Domain" focused=true 1280x800@0,0
 */
export function formatCompactWindows(windows: readonly CompactWindowEntry[]): {
  text: string;
  refs: CompactWindowRefInfo[];
} {
  if (!windows.length) {
    return { text: '(no open windows)', refs: [] };
  }
  const lines: string[] = [];
  const refs: CompactWindowRefInfo[] = [];

  for (let i = 0; i < windows.length; i += 1) {
    const w = windows[i];
    const ref = `@w${i + 1}`;
    const windowId = String(w.windowId ?? w.key ?? '');
    const appId = String(w.appId ?? w.app ?? '').trim();
    const title = typeof w.title === 'string' ? w.title.trim() : '';
    refs.push({ ref, windowId, ...(appId ? { appId } : {}), ...(title ? { title } : {}) });

    const parts: string[] = ['window', ref];
    if (appId) parts.push(`[${appId}]`);
    parts.push(quoteCompact(title || appId || windowId, 72));
    if (w.focused) parts.push('focused=true');
    if (w.maximized) parts.push('maximized=true');
    if (w.minimized) parts.push('minimized=true');
    if (w.offscreen) parts.push('offscreen=true');
    if (
      typeof w.width === 'number' &&
      typeof w.height === 'number' &&
      Number.isFinite(w.width) &&
      Number.isFinite(w.height)
    ) {
      const x = typeof w.x === 'number' && Number.isFinite(w.x) ? Math.round(w.x) : 0;
      const y = typeof w.y === 'number' && Number.isFinite(w.y) ? Math.round(w.y) : 0;
      parts.push(`${Math.round(w.width)}x${Math.round(w.height)}@${x},${y}`);
    }
    lines.push(parts.join(' '));
  }

  return { text: lines.join('\n'), refs };
}

/**
 * Format an observed CDP or AT-SPI2 node list as ultra-compact line-oriented text:
 *   # snapshot s1 channel=cdp space=viewport title="Sign in" nodes=2/12
 *   @e1s1n1 button "Sign in" @(640,420 120x36)
 *   @e1s1n2 textbox "Email" val="hi@example.com" @(640,340 280x36)
 */
export function formatCompactObserveSnapshot(
  meta: CompactObserveSnapshotMeta,
  nodes: readonly CompactObserveNodeInput[],
): string {
  const headerParts: string[] = [
    '#',
    'snapshot',
    meta.snapshotId,
    ...(meta.captureId ? [`capture=${meta.captureId}`] : []),
    ...(typeof meta.elapsedMs === 'number' && Number.isFinite(meta.elapsedMs)
      ? [`elapsed_ms=${Math.max(0, Math.round(meta.elapsedMs))}`]
      : []),
    `channel=${meta.channel}`,
    `space=${meta.coordinateSpace}`,
  ];
  if (meta.appName) headerParts.push(`app=${meta.appName}`);
  if (meta.title) headerParts.push(`title=${quoteCompact(meta.title, 72)}`);
  if (meta.url) headerParts.push(`url=${quoteCompact(meta.url, 120)}`);
  if (meta.query) headerParts.push(`query=${quoteCompact(meta.query, 48)}`);
  headerParts.push(`nodes=${nodes.length}/${meta.totalNodes}`);
  if (meta.modalBlocking) {
    headerParts.push(
      meta.modalTitle ? `modalBlocking=true(${quoteCompact(meta.modalTitle, 48)})` : 'modalBlocking=true',
    );
  }
  if (typeof meta.offscreenSkipped === 'number' && meta.offscreenSkipped > 0) {
    headerParts.push(`offscreenSkipped=${meta.offscreenSkipped}`);
  }
  if (meta.complete === false) {
    const reasons = meta.truncatedReasons?.length ? `(${meta.truncatedReasons.join(',')})` : '';
    headerParts.push(`complete=false${reasons}`);
  }

  const lines: string[] = [headerParts.join(' ')];

  for (const n of nodes) {
    const roleToken = n.inputType && n.role === 'textbox' ? `${n.role}:${n.inputType}` : n.role || n.tag || 'node';
    const parts: string[] = [n.ref, roleToken];

    const primaryLabel = (n.name || n.text || '').trim();
    if (primaryLabel) {
      parts.push(quoteCompact(primaryLabel, 80));
    }
    if (n.text && n.name && n.text.trim() && n.text.trim() !== n.name.trim()) {
      parts.push(`text=${quoteCompact(n.text, 64)}`);
    }
    if (n.redacted) {
      parts.push('[redacted]');
    } else if (n.value !== undefined && n.value !== '') {
      parts.push(`val=${quoteCompact(String(n.value), 64)}`);
    }
    if (n.href) {
      parts.push(`href=${quoteCompact(n.href, 96)}`);
    }
    if (n.checked === true) parts.push('[checked]');
    if (n.selected === true) parts.push('[selected]');
    if (n.disabled === true) parts.push('[disabled]');
    if (n.inViewport === false) parts.push('[offscreen]');

    if (typeof n.x === 'number' && typeof n.y === 'number' && Number.isFinite(n.x) && Number.isFinite(n.y)) {
      const hasSize =
        typeof n.width === 'number' &&
        typeof n.height === 'number' &&
        Number.isFinite(n.width) &&
        Number.isFinite(n.height) &&
        n.width > 0 &&
        n.height > 0;
      parts.push(
        hasSize
          ? `@(${Math.round(n.x)},${Math.round(n.y)} ${Math.round(n.width!)}x${Math.round(n.height!)})`
          : `@(${Math.round(n.x)},${Math.round(n.y)})`,
      );
    }

    if (Array.isArray(n.actions) && n.actions.length > 0) {
      parts.push(`acts=${n.actions.slice(0, 4).join(',')}`);
    }

    lines.push(parts.join(' '));
  }

  return lines.join('\n');
}
