import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  formatNodeRef,
  parseNodeRef,
  TakeoverKindSchema,
  type ActivityHighlightKind,
  type ActivityHighlightPoint,
  type ControlState,
  type ErrorCode,
  type McpToolName,
  type TakeoverKind,
  type ToolDelta,
  type ToolResponse,
} from '@hi0/protocol';
import type { Button } from 'wland/headless';
import { describeControlContext, type InputArbiter } from './arbiter.js';
import {
  formatCompactObserveSnapshot,
  formatCompactWindows,
  resolveCompactWindowRef,
} from './compact-snapshot.js';
import { resolveCdpEditCommands } from './host-browser-manager.js';
import type { HostBrowserRuntimeBridge } from './host-browser-routes.js';
import { canReuseScreencastJpeg, shouldOptimizePngForSpeed } from './screenshot-policy.js';
import type { CropRegion } from './image-codec.js';
import type { McpAppHostProfile } from './mcp-app.js';
import { isLoopbackHostname } from './network-blocklist.js';
import {
  isSensitiveFieldMeta,
  REDACTED_VALUE,
  redactAndCropPngAsync,
  redactPngRegionsAsync,
  redactSecretText,
  redactStructuredValue,
  type RedactRect,
} from './redaction.js';
import {
  CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION,
  CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY,
  classifyIrreversibleControlCommitment,
  DETECT_DOM_SECRET_FIELD_EXPRESSION,
  DETECT_DOM_SECRET_FIELD_HELPER_KEY,
  isProtectedSecretControlNode,
} from './ui-commitment-guard.js';
import {
  BATCH_ASSERT_PROBE_EXPRESSION,
  BATCH_ASSERT_PROBE_HELPER_KEY,
  CDP_NAVIGATE_SETTLE_EXPRESSION,
  CDP_NAVIGATE_SETTLE_HELPER_KEY,
  CDP_POST_ACTION_SETTLE_EXPRESSION,
  CDP_POST_ACTION_SETTLE_HELPER_KEY,
  CDP_WAIT_CONDITION_EXPRESSION,
  CDP_WAIT_CONDITION_HELPER_KEY,
  DOM_STATE_FINGERPRINT_PROBE_EXPRESSION,
  KEY_CODE_MAP,
  OBSERVE_EXPRESSION,
  OBSERVE_HELPER_KEY,
  PAGE_SUMMARY_EXPRESSION,
  SCROLL_REF_INTO_VIEW_EXPRESSION,
  SCROLL_REF_INTO_VIEW_HELPER_KEY,
  SENSITIVE_RECTS_PROBE_EXPRESSION,
  SENSITIVE_RECTS_PROBE_HELPER_KEY,
  VISUAL_POINT_GROUND_EXPRESSION,
  VISUAL_POINT_GROUND_HELPER_KEY,
  validateWaitSelector,
} from './runtime/cdp-dom-engine.js';
import type {
  ActionBatchPreStepAssertion,
  ActionBatchUiProbeState,
} from './runtime/tier1-action-batch.js';
export { validateWaitSelector };
import {
  createGuiSnapshotStore,
  type ObservedNodeRecord,
  type SnapshotRecord,
} from './runtime/gui-snapshot-store.js';
import { createGuestShellJobManager } from './runtime/guest-shell-jobs.js';
import {
  executeWorkspaceFilesTool,
  resolveSafeWorkspacePath,
} from './runtime/workspace-files-engine.js';
import { expandWindowAppNeedles, type ShadowCompositor } from './shadow-compositor.js';
import { writeWorkspaceSubpathNoSymlink, type LinkedHostFolder } from './space-config.js';
import type {
  AtspiActResult,
  AtspiAppInfo,
  AtspiObserveResult,
  CdpBatchCommand,
  CdpBatchResult,
  CdpCommandResult,
  CdpTarget,
  GuestAppInfo,
  LaunchAppResult,
  LaunchCompatibilityIssue,
  ShellExecResult,
  VmStatus,
} from './vm-driver.js';

export interface McpToolSchemaDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface RuntimeHighlightPayload {
  x: number;
  y: number;
  width: number;
  height: number;
  windowKey?: string;
  kind?: ActivityHighlightKind;
  from?: ActivityHighlightPoint;
  to?: ActivityHighlightPoint;
  points?: ActivityHighlightPoint[];
  durationMs?: number;
  label?: string;
  refLabel?: string;
  deltaY?: number;
  keyLabel?: string;
}

function sampleStrokeHighlightPoints(
  strokes: Array<Array<{ x: number; y: number }>>,
  maxPoints = 36,
): ActivityHighlightPoint[] {
  const flat: ActivityHighlightPoint[] = [];
  for (const s of strokes) {
    for (const p of s) {
      flat.push({ x: Math.round(p.x), y: Math.round(p.y) });
    }
  }
  if (flat.length <= maxPoints) return flat;
  const sampled: ActivityHighlightPoint[] = [];
  const lastIdx = flat.length - 1;
  for (let i = 0; i < maxPoints; i += 1) {
    const idx = Math.round((i / (maxPoints - 1)) * lastIdx);
    sampled.push(flat[idx]);
  }
  return sampled;
}

export interface McpVmController {
  status(): Promise<VmStatus>;
  getCachedStatus?(maxAgeMs?: number): VmStatus | null;
  ensureRunning(): Promise<VmStatus>;
  launchApp(app: string, args?: string[]): Promise<LaunchAppResult>;
  getLaunchIssues?(app?: string): Promise<LaunchCompatibilityIssue[]>;
  restart?(): Promise<VmStatus>;
  reset(): Promise<VmStatus>;
  cdpTargets?(cdpPort?: number): Promise<CdpTarget[]>;
  isCdpTargetsKnownUnsupported?(): boolean;
  cdpCommand?<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    cdpPort?: number,
  ): Promise<CdpCommandResult<T>>;
  cdpBatch?(
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    cdpPort?: number,
  ): Promise<CdpBatchResult>;
  execShell?(
    command: string,
    options?: {
      cwd?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
    },
  ): Promise<ShellExecResult>;
  atspiApps?(): Promise<AtspiAppInfo[]>;
  atspiObserve?(params?: {
    app?: string;
    windowTitle?: string;
    maxNodes?: number;
    pid?: number;
    query?: string;
    includeOffscreen?: boolean;
  }): Promise<AtspiObserveResult>;
  atspiAct?(params: {
    path: number[];
    action: 'click' | 'activate' | 'focus' | 'set_text';
    text?: string;
    expectedRole?: string;
    expectedName?: string;
  }): Promise<AtspiActResult>;
  setGuestClipboard?(text: string): Promise<void>;
}

export function isAllowedNavigationUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('about:')) {
    return lower === 'about:blank';
  }
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (!parsed.hostname) return false;
      // Reject userinfo spoofing (e.g. https://github.com@evil.com)
      if (parsed.username !== '' || parsed.password !== '') return false;
      return true;
    } catch {
      return false;
    }
  }
  if (lower.startsWith('file://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'file:') return false;
      const host = parsed.hostname.toLowerCase();
      if (host !== '' && host !== 'localhost') return false;
      const decoded = decodeURIComponent(parsed.pathname);
      if (decoded.includes('\0')) return false;
      const normalized = posix.normalize(decoded);
      return normalized === '/workspace' || normalized.startsWith('/workspace/');
    } catch {
      return false;
    }
  }
  return false;
}

function buildAppWindowNeedles(app: string, info?: GuestAppInfo, resolvedApp?: string): string[] {
  const needles: string[] = [];
  const push = (val?: string) => {
    const clean = val?.trim().toLowerCase();
    if (clean && clean.length >= 2 && !needles.includes(clean)) {
      needles.push(clean);
    }
  };
  push(app);
  for (const expanded of expandWindowAppNeedles(app)) push(expanded);
  if (resolvedApp) {
    push(resolvedApp);
    for (const expanded of expandWindowAppNeedles(resolvedApp)) push(expanded);
  }
  if (
    app === 'chromium' ||
    resolvedApp === 'chromium' ||
    /^(?:https?:|file:)/i.test(app) ||
    /\.(?:html?)$/i.test(app)
  ) {
    push('chromium');
  }
  if (info?.title) push(info.title);
  if (info?.url) {
    try {
      const host = new URL(info.url).hostname.replace(/^www\./i, '');
      push(host);
    } catch {
      // Ignore malformed URL
    }
  }
  return needles;
}

function isDirectLaunchTarget(app: string): boolean {
  const trimmed = app.trim();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('file://') ||
    trimmed.startsWith('/')
  );
}

export async function waitForLaunchedWindow(
  shadow: ShadowCompositor,
  app: string,
  info?: GuestAppInfo,
  timeoutMs = 3500,
  options?: {
    beforeKeys?: Set<string>;
    args?: string[];
    resolvedApp?: string;
    alreadyRunning?: boolean;
    forwardedArgs?: string[];
    checkAbort?: () => Promise<boolean>;
    abortCheckIntervalMs?: number;
  },
) {
  const needles = buildAppWindowNeedles(app, info, options?.resolvedApp);
  const directTarget = isDirectLaunchTarget(app);
  const argNeedles: string[] = [];
  for (const rawArg of options?.args ?? []) {
    const clean = rawArg.trim();
    if (!clean || clean.startsWith('-')) continue;
    const base = clean.split('/').filter(Boolean).pop()?.toLowerCase();
    if (base && base.length >= 2 && !argNeedles.includes(base)) {
      argNeedles.push(base);
    }
  }
  const beforeKeys = options?.beforeKeys;
  const hasForwardedArgs = Boolean(
    (options?.forwardedArgs && options.forwardedArgs.length > 0) ||
      (options?.args && options.args.some((a) => a.trim().length > 0)),
  );
  const skipPreferNew = Boolean(options?.alreadyRunning) && !hasForwardedArgs;
  const preferNewUntil = skipPreferNew
    ? 0
    : Date.now() + Math.min(1100, Math.floor(timeoutMs / 2));

  await shadow.ensureConnected();
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const abortCheckIntervalMs = Math.max(50, options?.abortCheckIntervalMs ?? 250);
  let nextAbortCheckAt = options?.checkAbort
    ? Date.now() + abortCheckIntervalMs
    : Number.POSITIVE_INFINITY;

  const matchesApp = (w: { appId: string; title: string }) => {
    const appId = w.appId.toLowerCase();
    const title = w.title.toLowerCase();
    return needles.some((n) => appId.includes(n) || title.includes(n));
  };
  const matchesArg = (w: { title: string }) => {
    const title = w.title.toLowerCase();
    return argNeedles.length > 0 && argNeedles.some((n) => title.includes(n));
  };
  const findMatching = () => {
    const wins = shadow.windows();

    // 1. Prefer a brand-new window matching arg or app (or any newly mapped window for browser/direct launches)
    if (beforeKeys && beforeKeys.size > 0) {
      const brandNew =
        wins.find((w) => !beforeKeys.has(w.key) && matchesArg(w)) ??
        wins.find((w) => !beforeKeys.has(w.key) && matchesApp(w)) ??
        (directTarget || options?.resolvedApp === 'chromium'
          ? wins.find((w) => !beforeKeys.has(w.key))
          : undefined);
      if (brandNew) return brandNew;
    } else if (directTarget && wins.length > 0) {
      return wins[wins.length - 1];
    }
    // 2. Or an existing window whose title already reflects the requested file/arg
    const byArg = wins.find((w) => matchesArg(w));
    if (byArg) return byArg;

    // 3. Fall back to existing app window once brief new-window grace period passes (or immediately for reused-window launches)
    if (!beforeKeys || beforeKeys.size === 0 || Date.now() >= preferNewUntil) {
      const existing = wins.find((w) => matchesApp(w));
      if (existing) return existing;
    }
    return undefined;
  };

  while (true) {
    const matched = findMatching();
    if (matched) return matched;

    const now = Date.now();
    if (options?.checkAbort && now >= nextAbortCheckAt) {
      if (await options.checkAbort()) {
        return undefined;
      }
      nextAbortCheckAt = Date.now() + abortCheckIntervalMs;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    let nextWakeAt = deadline;
    if (beforeKeys && beforeKeys.size > 0 && !skipPreferNew && preferNewUntil > Date.now()) {
      nextWakeAt = Math.min(nextWakeAt, preferNewUntil);
    }
    if (nextAbortCheckAt < nextWakeAt) {
      nextWakeAt = nextAbortCheckAt;
    }
    const waitMs = Math.max(1, nextWakeAt - Date.now());

    const shadowWithWait = shadow as ShadowCompositor & {
      waitForWindowChange?: ShadowCompositor['waitForWindowChange'];
    };
    if (typeof shadowWithWait.waitForWindowChange === 'function') {
      const beforeWait = Date.now();
      const changed = await shadowWithWait.waitForWindowChange(waitMs);
      if (!changed && Date.now() - beforeWait < Math.min(waitMs, 10) && waitMs >= 10) {
        // Compositor disconnected or stubbed waitForWindowChange returned immediately; avoid busy spin
        await new Promise((r) => setTimeout(r, Math.min(waitMs, 120)));
      }
    } else {
      await new Promise((r) => setTimeout(r, Math.min(waitMs, 120)));
    }
  }
  return findMatching();
}

function computeWindowVisibility(w: { x: number; y: number; width: number; height: number }): {
  offscreen: boolean;
  partiallyOffscreen: boolean;
} {
  const vw = 1280;
  const vh = 800;
  const ix1 = Math.max(0, w.x);
  const iy1 = Math.max(0, w.y);
  const ix2 = Math.min(vw, w.x + w.width);
  const iy2 = Math.min(vh, w.y + w.height);
  const visW = Math.max(0, ix2 - ix1);
  const visH = Math.max(0, iy2 - iy1);
  const totalArea = Math.max(1, w.width * w.height);
  const visibleArea = visW * visH;
  const partiallyOffscreen = w.x < 0 || w.y < 0 || w.x + w.width > vw || w.y + w.height > vh;
  const offscreen = visibleArea === 0 || visibleArea / totalArea < 0.5;
  return { offscreen, partiallyOffscreen };
}

export interface CdpRouteResolution {
  useCdp: boolean;
  cdpPort?: number;
  isBrowserUrl?: boolean;
}

export function parseValidCdpPort(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1024 && raw <= 65535) {
    return raw;
  }
  return undefined;
}

function parseOptionalCdpPortInput(raw: unknown): { port?: number; error?: string } {
  if (raw === undefined) return {};
  const port = parseValidCdpPort(raw);
  if (port === undefined) {
    return {
      error: `Invalid cdpPort: ${JSON.stringify(raw)} (must be an integer between 1024 and 65535)`,
    };
  }
  return { port };
}

function parseChromeAppIdHint(appId: string): { host?: string; path?: string } | null {
  const trimmed = appId.trim();
  if (!/^chrome-/i.test(trimmed)) return null;
  let body = trimmed.replace(/^chrome-/i, '');
  body = body.replace(/-(?:Default|Profile_\d+)$/i, '');
  const splitIdx = body.indexOf('__');
  const rawHost = (splitIdx >= 0 ? body.slice(0, splitIdx) : body).trim().toLowerCase();
  const rawPath = splitIdx >= 0 ? body.slice(splitIdx + 2).trim() : '';
  const host = rawHost ? rawHost.replace(/^www\./i, '') : undefined;
  const path = rawPath
    ? '/' + rawPath.replace(/^_+/, '').replace(/_+/g, '/').toLowerCase()
    : undefined;
  return { host, path };
}

function extractUrlHostPath(rawUrl?: string): { host?: string; path?: string; isLoopback: boolean } {
  if (!rawUrl) return { isLoopback: false };
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = (parsed.pathname || '/').replace(/\/+$/, '').toLowerCase() || '/';
    const isLoopback = isLoopbackHostname(parsed.hostname);
    return { host, path, isLoopback };
  } catch {
    return { isLoopback: false };
  }
}

export function resolveCdpRoute(
  app?: string,
  win?: { appId: string; title: string },
  explicitCdpPort?: number,
): CdpRouteResolution {
  const validExplicitPort = parseValidCdpPort(explicitCdpPort);
  if (validExplicitPort !== undefined) {
    return {
      useCdp: true,
      cdpPort: validExplicitPort,
    };
  }

  if (app) {
    const l = app.trim().toLowerCase();
    if (l.startsWith('http://') || l.startsWith('https://') || l.startsWith('file://')) {
      return { useCdp: true, isBrowserUrl: true };
    }
    if (l.includes('chrom') || l.includes('browser')) {
      return { useCdp: true };
    }
    return { useCdp: false };
  }

  if (win) {
    const a = (win.appId || '').toLowerCase();
    const t = (win.title || '').toLowerCase();
    if (a.startsWith('chrome-') || a.includes('chrom') || t.includes('chromium')) {
      return { useCdp: true };
    }
  }

  return { useCdp: false };
}

export function selectCdpTargetForApp(
  targets: readonly CdpTarget[],
  ctx: {
    app?: string;
    win?: { appId: string; title: string };
  },
): CdpTarget | undefined {
  const pages = targets.filter((t) => t.type === 'page' && t.targetId);
  if (pages.length === 0) return undefined;

  const expectedUrls: string[] = [];
  if (ctx.app && /^https?:\/\//i.test(ctx.app.trim())) expectedUrls.push(ctx.app.trim());

  const chromeHint = ctx.win?.appId ? parseChromeAppIdHint(ctx.win.appId) : null;
  const cleanWinTitle = (ctx.win?.title || '')
    .replace(/\s*[-—–]\s*chromium\s*$/i, '')
    .trim()
    .toLowerCase();

  let best: CdpTarget | undefined;
  let bestScore = 0;

  for (const target of pages) {
    const tUrlRaw = (target.url || '').trim();
    const tUrlLower = tUrlRaw.toLowerCase();
    const tTitleLower = (target.title || '').trim().toLowerCase();
    if (tUrlLower.startsWith('devtools://')) continue;

    const tInfo = extractUrlHostPath(tUrlRaw);
    let score = 0;

    for (const rawExpected of expectedUrls) {
      const expClean = rawExpected.replace(/\/+$/, '').toLowerCase();
      const tClean = tUrlLower.replace(/\/+$/, '');
      if (tClean === expClean) {
        score = Math.max(score, 130);
        continue;
      }
      const eInfo = extractUrlHostPath(rawExpected);
      if (eInfo.host && tInfo.host) {
        const hostMatch =
          tInfo.host === eInfo.host ||
          tInfo.host.endsWith(`.${eInfo.host}`) ||
          eInfo.host.endsWith(`.${tInfo.host}`);
        if (hostMatch) {
          if (eInfo.path && eInfo.path !== '/' && tInfo.path?.startsWith(eInfo.path)) {
            score = Math.max(score, 110);
          } else if (!eInfo.isLoopback) {
            score = Math.max(score, 85);
          }
        }
      }
    }

    if (chromeHint?.host && tInfo.host) {
      const hostMatch =
        tInfo.host === chromeHint.host ||
        tInfo.host.endsWith(`.${chromeHint.host}`) ||
        chromeHint.host.endsWith(`.${tInfo.host}`);
      if (hostMatch) {
        if (chromeHint.path && chromeHint.path !== '/' && tInfo.path?.startsWith(chromeHint.path)) {
          score = Math.max(score, 105);
        } else if (!tInfo.isLoopback) {
          score = Math.max(score, 80);
        }
      }
    }

    if (cleanWinTitle && cleanWinTitle !== 'chromium' && cleanWinTitle !== 'new tab') {
      if (tTitleLower === cleanWinTitle) {
        score += 65;
      } else if (
        cleanWinTitle.length >= 3 &&
        tTitleLower.length >= 3 &&
        (tTitleLower.includes(cleanWinTitle) || cleanWinTitle.includes(tTitleLower))
      ) {
        score += 40;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      best = target;
    }
  }

  return bestScore > 0 ? best : undefined;
}

export function parseCdpKeyCombo(keyName: string): {
  key: string;
  code: string;
  keyCode: number;
  modifiers: number;
} {
  const parts = keyName
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  let modifiers = 0;
  let primary = keyName.trim();
  if (parts.length > 1) {
    const nonMod: string[] = [];
    for (const part of parts) {
      const low = part.toLowerCase();
      if (low === 'alt' || low === 'option') modifiers |= 1;
      else if (low === 'ctrl' || low === 'control') modifiers |= 2;
      else if (low === 'meta' || low === 'cmd' || low === 'super') modifiers |= 4;
      else if (low === 'shift') modifiers |= 8;
      else nonMod.push(part);
    }
    if (nonMod.length > 0) primary = nonMod[nonMod.length - 1];
  }
  const aliasMap: Record<string, string> = {
    enter: 'Enter',
    return: 'Enter',
    esc: 'Escape',
    escape: 'Escape',
    tab: 'Tab',
    backspace: 'Backspace',
    delete: 'Delete',
    space: 'Space',
    up: 'ArrowUp',
    arrowup: 'ArrowUp',
    down: 'ArrowDown',
    arrowdown: 'ArrowDown',
    left: 'ArrowLeft',
    arrowleft: 'ArrowLeft',
    right: 'ArrowRight',
    arrowright: 'ArrowRight',
    home: 'Home',
    end: 'End',
    pageup: 'PageUp',
    pagedown: 'PageDown',
  };
  const canonical = aliasMap[primary.toLowerCase()] ?? primary;
  const mapped = KEY_CODE_MAP[canonical];
  if (mapped) {
    return { key: mapped.key, code: mapped.code, keyCode: mapped.keyCode, modifiers };
  }
  if (/^[a-z]$/i.test(canonical)) {
    const upper = canonical.toUpperCase();
    const isShift = Boolean(modifiers & 8);
    return {
      key: isShift ? upper : upper.toLowerCase(),
      code: `Key${upper}`,
      keyCode: upper.charCodeAt(0),
      modifiers,
    };
  }
  if (/^[0-9]$/.test(canonical)) {
    return {
      key: canonical,
      code: `Digit${canonical}`,
      keyCode: canonical.charCodeAt(0),
      modifiers,
    };
  }
  if (/^f([1-9]|1[0-2])$/i.test(canonical)) {
    const n = Number(canonical.slice(1));
    return {
      key: `F${n}`,
      code: `F${n}`,
      keyCode: 111 + n,
      modifiers,
    };
  }
  return {
    key: canonical,
    code: canonical,
    keyCode: canonical.length === 1 ? canonical.toUpperCase().charCodeAt(0) : 0,
    modifiers,
  };
}

export function resolveAtspiWindowOrigin(
  win?: {
    x: number;
    y: number;
    originX?: number;
    originY?: number;
    width?: number;
    height?: number;
  },
  windowBounds?: { x: number; y: number; width: number; height: number } | null,
): { x: number; y: number } {
  if (win) {
    const hasSurfaceOffset =
      typeof win.originX === 'number' &&
      typeof win.originY === 'number' &&
      (win.originX !== win.x || win.originY !== win.y);
    if (hasSurfaceOffset && windowBounds && typeof win.width === 'number' && typeof win.height === 'number') {
      const gx = win.x - win.originX!;
      const gy = win.y - win.originY!;
      // If AT-SPI frame dimensions include the CSD surface shadow margins (~2*gx, ~2*gy),
      // AT-SPI WINDOW coordinates are relative to the wl_surface origin (originX, originY).
      const surfaceW = win.width + Math.max(0, gx * 2);
      const surfaceH = win.height + Math.max(0, gy * 2);
      const distToSurface = Math.abs(windowBounds.width - surfaceW) + Math.abs(windowBounds.height - surfaceH);
      const distToGeometry = Math.abs(windowBounds.width - win.width) + Math.abs(windowBounds.height - win.height);
      if (distToSurface + 4 < distToGeometry) {
        return { x: win.originX!, y: win.originY! };
      }
    }
    return { x: win.x, y: win.y };
  }
  return { x: windowBounds?.x ?? 0, y: windowBounds?.y ?? 0 };
}

export interface HostFolderLinkApprovalResult {
  approved: boolean;
  status?: 'approved' | 'denied' | 'still_waiting';
  requestId?: string;
  name?: string;
  elapsedMs?: number;
  alreadyInSpace?: boolean;
  alreadyLinked?: boolean;
  reloaded?: boolean;
  hostPath?: string;
  containerPath?: string;
  spaceRelPath?: string;
  folder?: LinkedHostFolder;
  error?: string;
}

export function createMcpRuntime(options: {
  arbiter: InputArbiter;
  vm?: McpVmController;
  shadow?: ShadowCompositor;
  hostBrowser?: HostBrowserRuntimeBridge;
  workspaceDir?: string;
  getLinkedFolders?: () => LinkedHostFolder[];
  requestHostFolderLink?: (req: {
    hostPath: string;
    name?: string;
    reason?: string;
    client?: string;
    hostProfile?: McpAppHostProfile;
    sessionKey?: string;
  }) => Promise<HostFolderLinkApprovalResult>;
  onAgentAppLaunch?: (app: string, actor?: string) => void;
  onTakeoverRequested?: (req: { windowId: string; kind: TakeoverKind; reason: string }) => void;
  listDevPorts?: () => Promise<
    Array<{
      port: number;
      process: string;
      suggestedName: string;
      alias?: string | null;
      url: string;
      hostForwardPort?: number | null;
    }>
  >;
  waitForHandback?: (req: {
    timeoutMs: number;
    reason: string;
    signal?: AbortSignal;
  }) => Promise<{
    handedBack: boolean;
    cancelled?: boolean;
    elapsedMs: number;
    note?: string;
    state: ControlState;
    epoch: number;
    clipboardCleared: boolean;
  }>;
}) {
  const { arbiter, vm, shadow, hostBrowser } = options;
  const MAX_CDP_BATCH_SLICE = 32;

  function canProbeVmCdpTargets(): boolean {
    return Boolean(vm?.cdpTargets && !vm.isCdpTargetsKnownUnsupported?.());
  }

  const VM_CDP_TARGETS_CACHE_TTL_MS = 500;
  type VmCdpTargetsCacheKey = number | 'default';
  interface VmCdpTargetsCacheEntry {
    commitSeq: number;
    fetchedAt: number;
    targets: CdpTarget[];
  }
  const vmCdpTargetsCache = new Map<VmCdpTargetsCacheKey, VmCdpTargetsCacheEntry>();
  const vmCdpTargetsInFlight = new Map<
    VmCdpTargetsCacheKey,
    { commitSeq: number; promise: Promise<CdpTarget[]> }
  >();
  let vmCdpTargetsCacheEpoch = 0;

  function vmCdpTargetsCacheKey(cdpPort?: number): VmCdpTargetsCacheKey {
    return cdpPort === undefined ? 'default' : cdpPort;
  }

  function getShadowCommitSeq(): number {
    return shadow && typeof shadow.getCommitSeq === 'function' ? shadow.getCommitSeq() : -1;
  }

  function invalidateVmCdpTargetsCache(cdpPort?: number): void {
    vmCdpTargetsCacheEpoch += 1;
    if (cdpPort !== undefined) {
      const key = vmCdpTargetsCacheKey(cdpPort);
      vmCdpTargetsCache.delete(key);
      vmCdpTargetsInFlight.delete(key);
    } else {
      vmCdpTargetsCache.clear();
      vmCdpTargetsInFlight.clear();
    }
  }

  function isCdpTargetNotFoundError(error: string | undefined): boolean {
    if (!error) return false;
    return /no target with given id|target closed|target .*not found|session with given id|not attached to an active page/i.test(
      error,
    );
  }

  function isVmTabMutatingCdpMethod(method: string): boolean {
    return (
      method === 'Target.createTarget' ||
      method === 'Target.closeTarget' ||
      method === 'Page.navigate'
    );
  }

  function hasFreshVmCdpTargetsCache(cdpPort?: number): boolean {
    const key = vmCdpTargetsCacheKey(cdpPort);
    const curSeq = getShadowCommitSeq();
    const cached = vmCdpTargetsCache.get(key);
    return Boolean(
      cached &&
        (curSeq < 0 || cached.commitSeq === curSeq) &&
        Date.now() - cached.fetchedAt < VM_CDP_TARGETS_CACHE_TTL_MS,
    );
  }

  async function getCachedVmCdpTargets(
    cdpPort?: number,
    options?: { forceRefresh?: boolean },
  ): Promise<CdpTarget[]> {
    if (!canProbeVmCdpTargets()) {
      return [];
    }
    const key = vmCdpTargetsCacheKey(cdpPort);
    const curSeq = getShadowCommitSeq();
    const now = Date.now();
    if (options?.forceRefresh) {
      vmCdpTargetsCacheEpoch += 1;
      vmCdpTargetsCache.delete(key);
    } else {
      const cached = vmCdpTargetsCache.get(key);
      if (
        cached &&
        (curSeq < 0 || cached.commitSeq === curSeq) &&
        now - cached.fetchedAt < VM_CDP_TARGETS_CACHE_TTL_MS
      ) {
        return cached.targets;
      }
      const existing = vmCdpTargetsInFlight.get(key);
      if (existing && (curSeq < 0 || existing.commitSeq === curSeq)) {
        return existing.promise;
      }
    }
    const startEpoch = vmCdpTargetsCacheEpoch;
    let entry: { commitSeq: number; promise: Promise<CdpTarget[]> };
    const promise = (async () => {
      const targets = await vm!.cdpTargets!(cdpPort);
      if (
        startEpoch === vmCdpTargetsCacheEpoch &&
        canProbeVmCdpTargets() &&
        (curSeq < 0 || getShadowCommitSeq() === curSeq)
      ) {
        vmCdpTargetsCache.set(key, {
          commitSeq: curSeq,
          fetchedAt: Date.now(),
          targets,
        });
      }
      return targets;
    })().finally(() => {
      if (vmCdpTargetsInFlight.get(key) === entry) {
        vmCdpTargetsInFlight.delete(key);
      }
    });
    entry = { commitSeq: curSeq, promise };
    vmCdpTargetsInFlight.set(key, entry);
    return promise;
  }

  async function resolveUseHostBrowserForCdp(
    cdpPort?: number,
    targetId?: string,
  ): Promise<boolean> {
    if (cdpPort !== undefined) return false;
    if (!hostBrowser?.shouldRouteDefaultCdp()) return false;
    if (hostBrowser.isRunning()) {
      if (targetId && canProbeVmCdpTargets()) {
        if (hostBrowser.hasTrackedTarget?.(targetId)) {
          return true;
        }
        const hostTargets = await hostBrowser.cdpTargets().catch(() => []);
        if (!hostTargets.some((t) => t.targetId === targetId)) {
          const hadCachedVmTargets = hasFreshVmCdpTargetsCache();
          const vmTargets = await getCachedVmCdpTargets().catch(() => []);
          if (vmTargets.some((t) => t.targetId === targetId)) {
            return false;
          }
          if (hadCachedVmTargets) {
            const freshVmTargets = await getCachedVmCdpTargets(undefined, {
              forceRefresh: true,
            }).catch(() => []);
            if (freshVmTargets.some((t) => t.targetId === targetId)) {
              return false;
            }
          }
        }
      }
      return true;
    }
    if (canProbeVmCdpTargets()) {
      const vmTargets = await getCachedVmCdpTargets().catch(() => []);
      if (vmTargets.length > 0) {
        return false;
      }
    }
    return true;
  }

  async function resolveNavigationUrlForCdp(
    rawUrl: string,
    cdpPort?: number,
    targetId?: string,
  ): Promise<string> {
    const trimmed = rawUrl.trim();
    if (!hostBrowser?.resolveSpacePreviewUrl) return trimmed;
    const lower = trimmed.toLowerCase();
    if (!lower.startsWith('file:') && !trimmed.startsWith('/workspace/')) {
      return trimmed;
    }
    const useHost = await resolveUseHostBrowserForCdp(cdpPort, targetId);
    if (!useHost) return trimmed;
    return hostBrowser.resolveSpacePreviewUrl(trimmed) ?? trimmed;
  }

  async function listCdpTargets(cdpPort?: number): Promise<CdpTarget[]> {
    if (cdpPort !== undefined) {
      return canProbeVmCdpTargets() ? getCachedVmCdpTargets(cdpPort) : [];
    }
    if (hostBrowser?.shouldRouteDefaultCdp() && hostBrowser.isRunning()) {
      if (!canProbeVmCdpTargets()) {
        return hostBrowser.cdpTargets().catch(() => []);
      }
      const [hostTargets, vmTargets] = await Promise.all([
        hostBrowser.cdpTargets().catch(() => []),
        getCachedVmCdpTargets().catch(() => []),
      ]);
      if (vmTargets.length === 0) return hostTargets;
      const seen = new Set(hostTargets.map((t) => t.targetId));
      return [...hostTargets, ...vmTargets.filter((t) => !seen.has(t.targetId))];
    }
    return canProbeVmCdpTargets() ? getCachedVmCdpTargets() : [];
  }

  const snapshotStore = createGuiSnapshotStore({
    arbiter,
    getShadowWindowKeys: () => (shadow?.windows() ?? []).map((w) => w.key),
  });
  const {
    snapshots,
    isolatedWorlds,
    latestSnapByScope,
    lastClickAtByRef,
    nextSnapshotId,
    recordSnapshot,
    validateElementToken,
    peekStaticFrame,
    getOrRecordStaticFrame,
    invalidateStaticFrames,
    getInvalidatedSnapshotIds,
    recordLastClickAt,
    recordIsolatedWorld,
    recordWindowSensitiveRects,
    hasInspectedSensitiveWindow,
    collectShadowSensitiveRects,
    invalidateScopeSnapshots,
    invalidateIsolatedWorlds,
    invalidateCdpSnapshots,
  } = snapshotStore;

  let unsubscribeHostBrowserNavigation: (() => void) | undefined =
    hostBrowser?.subscribeNavigation?.((event) => {
      invalidateCdpSnapshots(event.targetId);
    });
  let unsubscribeHostBrowserScreencast: (() => void) | undefined =
    hostBrowser?.onScreencastFrame?.((info) => {
      invalidateStaticFrames(`cdp:pipe:${info.targetId}`);
      invalidateStaticFrames('cdp:pipe:default');
    });

  let atspiAppsCache: { commitSeq: number; fetchedAt: number; apps: AtspiAppInfo[] } | null = null;
  const ATSPI_APPS_CACHE_TTL_MS = 500;

  function invalidateAtspiAppsCache(): void {
    atspiAppsCache = null;
  }

  async function getCachedAtspiApps(): Promise<AtspiAppInfo[]> {
    if (!vm?.atspiApps) return [];
    const curSeq = shadow && typeof shadow.getCommitSeq === 'function' ? shadow.getCommitSeq() : -1;
    const now = Date.now();
    if (
      atspiAppsCache &&
      curSeq >= 0 &&
      atspiAppsCache.commitSeq === curSeq &&
      now - atspiAppsCache.fetchedAt < ATSPI_APPS_CACHE_TTL_MS
    ) {
      return atspiAppsCache.apps;
    }
    const apps = await vm.atspiApps().catch(() => []);
    if (curSeq >= 0) {
      atspiAppsCache = { commitSeq: curSeq, fetchedAt: Date.now(), apps };
    }
    return apps;
  }

  async function waitCdpNavigateSummary(
    targetId: string | undefined,
    cdpPort: number | undefined,
    maxWaitMs = 250,
  ): Promise<{ targetId?: string | null; value: { url: string; title: string } }> {
    try {
      return await evalPageHelper<{ url: string; title: string }>(
        CDP_NAVIGATE_SETTLE_HELPER_KEY,
        CDP_NAVIGATE_SETTLE_EXPRESSION,
        [Math.round(maxWaitMs)],
        targetId,
        cdpPort,
      );
    } catch {
      // Context may have reset right as navigation committed; brief fallback and retry summary.
      await new Promise((r) => setTimeout(r, 90));
      return await evalPage<{ url: string; title: string }>(
        `(${PAGE_SUMMARY_EXPRESSION})()`,
        targetId,
        cdpPort,
      );
    }
  }

  function filterAtspiActions(actions?: string[]): string[] | undefined {
    if (!Array.isArray(actions) || actions.length === 0) return undefined;
    const noisyPrefix = /^(settings|win|page|session|window|app)\./i;
    const kept: string[] = [];
    for (const raw of actions) {
      const a = String(raw || '').trim();
      if (!a || noisyPrefix.test(a) || a === 'default.activate') continue;
      if (!kept.includes(a)) kept.push(a);
      if (kept.length >= 8) break;
    }
    return kept.length > 0 ? kept : undefined;
  }

  function compactObservedNode(node: ObservedNodeRecord): Record<string, unknown> {
    const out: Record<string, unknown> = {
      ref: node.ref,
      role: node.role,
    };
    if (node.tag && node.tag !== node.role) out.tag = node.tag;
    if (node.name) out.name = node.name;
    if (node.text && node.text !== node.name) out.text = node.text;
    if (node.href) out.href = node.href;
    if (node.value !== undefined && node.value !== '') out.value = node.value;
    if (node.inputType) out.inputType = node.inputType;
    if (node.attrName) out.attrName = node.attrName;
    if (node.checked !== undefined) out.checked = node.checked;
    if (node.selected !== undefined) out.selected = node.selected;
    if (node.disabled) out.disabled = true;
    const actions = filterAtspiActions(node.actions);
    if (actions) out.actions = actions;
    if (node.inViewport !== undefined) out.inViewport = node.inViewport;
    if (node.redacted) out.redacted = true;
    if (node.x !== undefined) out.x = node.x;
    if (node.y !== undefined) out.y = node.y;
    if (node.left !== undefined) out.left = node.left;
    if (node.top !== undefined) out.top = node.top;
    if (node.width !== undefined) out.width = node.width;
    if (node.height !== undefined) out.height = node.height;
    return out;
  }

  function filterObservedNodes(
    nodes: ObservedNodeRecord[],
    query?: string,
    includeOffscreen?: boolean,
  ): ObservedNodeRecord[] {
    let filtered = nodes;
    if (includeOffscreen === false) {
      filtered = filtered.filter((n) => n.inViewport !== false);
    }
    const q = query?.trim().toLowerCase();
    if (q) {
      filtered = filtered.filter((n) => {
        const hay = [n.role, n.name, n.text, n.tag, n.attrName, n.href, n.value]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });
    }
    return filtered;
  }

  function normalizeStrokesInput(
    input: Record<string, unknown>,
  ): Array<Array<{ x: number; y: number }>> {
    const parsePolyline = (raw: unknown): Array<{ x: number; y: number }> => {
      if (!Array.isArray(raw)) return [];
      const out: Array<{ x: number; y: number }> = [];
      for (const pt of raw) {
        if (pt && typeof pt === 'object') {
          const px = Number((pt as Record<string, unknown>).x);
          const py = Number((pt as Record<string, unknown>).y);
          if (Number.isFinite(px) && Number.isFinite(py)) {
            out.push({ x: Math.round(px), y: Math.round(py) });
          }
        }
      }
      return out;
    };

    if (Array.isArray(input.strokes)) {
      return input.strokes.map(parsePolyline).filter((s) => s.length > 0);
    }
    if (Array.isArray(input.points)) {
      const single = parsePolyline(input.points);
      return single.length > 0 ? [single] : [];
    }
    return [];
  }

  function makeFail(
    code: ErrorCode,
    message: string,
    retry: 'safe' | 'reobserve_first' = 'safe',
    delivery: 'not_delivered' | 'dispatched' = 'not_delivered',
    extra?: { hint?: string; details?: Record<string, unknown> },
  ): ToolResponse<never> {
    const snap = arbiter.getSnapshot();
    return {
      ok: false,
      epoch: snap.epoch,
      controlState: snap.state,
      ...(snap.state !== 'AGENT_CONTROL' ? { control: describeControlContext(snap) } : {}),
      error: {
        code,
        message,
        ...(extra?.hint ? { hint: extra.hint } : {}),
        ...(extra?.details ? { details: extra.details } : {}),
      },
      disposition: { delivery, retry },
    };
  }

  function makeOk<T>(data: T, delta?: ToolDelta): ToolResponse<T> {
    const snap = arbiter.getSnapshot();
    return {
      ok: true,
      epoch: snap.epoch,
      controlState: snap.state,
      ...(snap.state !== 'AGENT_CONTROL' ? { control: describeControlContext(snap) } : {}),
      data,
      disposition: { delivery: 'confirmed', retry: 'safe' },
      ...(delta ? { delta } : {}),
    };
  }

  async function requireCdp(): Promise<NonNullable<McpVmController['cdpCommand']>> {
    if (!vm?.cdpCommand && !hostBrowser?.shouldRouteDefaultCdp()) {
      throw new Error('CDP bridge is not configured');
    }
    return async <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
      cdpPort?: number,
    ): Promise<CdpCommandResult<T>> => {
      if (await resolveUseHostBrowserForCdp(cdpPort, targetId)) {
        const res = await hostBrowser!.cdpCommand<T>(method, params, targetId);
        if (!res.ok && isCdpTargetNotFoundError(res.error)) {
          await hostBrowser!.cdpTargets({ forceRefresh: true }).catch(() => []);
        }
        return res;
      }
      if (!vm?.cdpCommand) {
        throw new Error('CDP bridge is not configured');
      }
      const res = await vm.cdpCommand<T>(method, params, targetId, cdpPort);
      if (isVmTabMutatingCdpMethod(method) || (!res.ok && isCdpTargetNotFoundError(res.error))) {
        invalidateVmCdpTargetsCache(cdpPort);
      }
      return res;
    };
  }

  async function cdpBatchOrSequential(
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    cdpPort?: number,
  ): Promise<{ targetId?: string | null; results: unknown[] }> {
    if (commands.length === 0) return { targetId, results: [] };
    if (await resolveUseHostBrowserForCdp(cdpPort, targetId)) {
      const allResults: unknown[] = [];
      let resolvedTargetId: string | null | undefined = targetId;
      for (let i = 0; i < commands.length; i += MAX_CDP_BATCH_SLICE) {
        const slice = commands.slice(i, i + MAX_CDP_BATCH_SLICE);
        const batchRes = await hostBrowser!.cdpBatch(slice, resolvedTargetId ?? undefined);
        if (!batchRes.ok) {
          if (isCdpTargetNotFoundError(batchRes.error)) {
            await hostBrowser!.cdpTargets({ forceRefresh: true }).catch(() => []);
          }
          throw new Error(batchRes.error ?? 'CDP batch command failed');
        }
        resolvedTargetId = batchRes.targetId ?? resolvedTargetId;
        if (Array.isArray(batchRes.results)) {
          allResults.push(...batchRes.results);
        }
      }
      return { targetId: resolvedTargetId, results: allResults };
    }
    if (vm?.cdpBatch) {
      const allResults: unknown[] = [];
      let resolvedTargetId: string | null | undefined = targetId;
      for (let i = 0; i < commands.length; i += MAX_CDP_BATCH_SLICE) {
        const slice = commands.slice(i, i + MAX_CDP_BATCH_SLICE);
        const batchRes = await vm.cdpBatch(slice, resolvedTargetId ?? undefined, cdpPort);
        if (slice.some((cmd) => isVmTabMutatingCdpMethod(cmd.method))) {
          invalidateVmCdpTargetsCache(cdpPort);
        }
        if (!batchRes.ok) {
          if (isCdpTargetNotFoundError(batchRes.error)) {
            invalidateVmCdpTargetsCache(cdpPort);
          }
          throw new Error(batchRes.error ?? 'CDP batch command failed');
        }
        resolvedTargetId = batchRes.targetId ?? resolvedTargetId;
        if (Array.isArray(batchRes.results)) {
          allResults.push(...batchRes.results);
        }
      }
      return { targetId: resolvedTargetId, results: allResults };
    }
    const cdp = await requireCdp();
    const results: unknown[] = [];
    let resolvedTargetId: string | null | undefined = targetId;
    for (const cmd of commands) {
      const res: CdpCommandResult = await cdp(cmd.method, cmd.params, resolvedTargetId ?? undefined, cdpPort);
      if (!res.ok) {
        throw new Error(res.error ?? `CDP ${cmd.method} failed`);
      }
      resolvedTargetId = res.targetId ?? resolvedTargetId;
      results.push(res.result);
    }
    return { targetId: resolvedTargetId, results };
  }

  async function ensureIsolatedWorld(
    targetId?: string,
    cdpPort?: number,
  ): Promise<{
    contextId: number;
    targetId?: string | null;
    worldKey: string;
    installedHelpers: Set<string>;
  } | null> {
    const epoch = arbiter.getSnapshot().epoch;
    const portTag = cdpPort === undefined ? 'pipe' : String(cdpPort);
    const initialKey = `${portTag}:${targetId ?? 'default'}`;
    const cached = isolatedWorlds.get(initialKey);
    if (cached && cached.epoch === epoch) {
      return {
        contextId: cached.contextId,
        targetId,
        worldKey: initialKey,
        installedHelpers: cached.installedHelpers,
      };
    }
    if (cached) {
      isolatedWorlds.delete(initialKey);
    }
    const cdp = await requireCdp();
    let frameId: string | undefined;
    let resolvedTid: string | null | undefined = targetId;
    let usedTrackedFrameId = false;
    if (cdpPort === undefined && hostBrowser?.getMainFrameId) {
      const useHostBrowser = await resolveUseHostBrowserForCdp(cdpPort, targetId);
      if (useHostBrowser) {
        const trackedFrameId = hostBrowser.getMainFrameId(targetId);
        if (trackedFrameId) {
          frameId = trackedFrameId;
          usedTrackedFrameId = true;
          if (!resolvedTid) {
            resolvedTid = hostBrowser.getActiveTabId?.() ?? undefined;
          }
        }
      }
    }
    if (!frameId) {
      const ft = await cdp<{ frameTree?: { frame?: { id?: string } } }>(
        'Page.getFrameTree',
        {},
        targetId,
        cdpPort,
      ).catch(() => null);
      frameId = ft?.ok ? ft.result?.frameTree?.frame?.id : undefined;
      resolvedTid = ft?.targetId ?? targetId;
    }
    if (!frameId || typeof frameId !== 'string') {
      return null;
    }
    let iw = await cdp<{ executionContextId?: number }>(
      'Page.createIsolatedWorld',
      { frameId, worldName: 'hi0_isolated' },
      resolvedTid ?? undefined,
      cdpPort,
    ).catch(() => null);
    let contextId = iw?.ok ? iw.result?.executionContextId : undefined;
    if (
      usedTrackedFrameId &&
      (typeof contextId !== 'number' || !Number.isFinite(contextId) || contextId <= 0)
    ) {
      const ft = await cdp<{ frameTree?: { frame?: { id?: string } } }>(
        'Page.getFrameTree',
        {},
        targetId,
        cdpPort,
      ).catch(() => null);
      const fallbackFrameId = ft?.ok ? ft.result?.frameTree?.frame?.id : undefined;
      if (!fallbackFrameId || typeof fallbackFrameId !== 'string') {
        return null;
      }
      resolvedTid = ft?.targetId ?? targetId;
      iw = await cdp<{ executionContextId?: number }>(
        'Page.createIsolatedWorld',
        { frameId: fallbackFrameId, worldName: 'hi0_isolated' },
        resolvedTid ?? undefined,
        cdpPort,
      ).catch(() => null);
      contextId = iw?.ok ? iw.result?.executionContextId : undefined;
    }
    if (typeof contextId !== 'number' || !Number.isFinite(contextId) || contextId <= 0) {
      return null;
    }
    const finalTid = iw?.targetId ?? resolvedTid;
    const finalKey = `${portTag}:${finalTid ?? 'default'}`;
    const installedHelpers = new Set<string>();
    recordIsolatedWorld(finalKey, { contextId, epoch, installedHelpers });
    if (finalKey !== initialKey && targetId === undefined) {
      recordIsolatedWorld(initialKey, { contextId, epoch, installedHelpers });
    }
    return { contextId, targetId: finalTid, worldKey: finalKey, installedHelpers };
  }

  async function evalPage<T>(
    expression: string,
    targetId?: string,
    cdpPort?: number,
  ): Promise<{ targetId?: string | null; value: T }> {
    const cdp = await requireCdp();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const world = await ensureIsolatedWorld(targetId, cdpPort);
      const evalTargetId = world?.targetId ?? targetId;
      const res = await cdp<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(
        'Runtime.evaluate',
        {
          expression,
          ...(world ? { contextId: world.contextId } : {}),
          returnByValue: true,
          awaitPromise: true,
        },
        evalTargetId ?? undefined,
        cdpPort,
      );
      if (!res.ok) {
        const errMsg = res.error ?? 'CDP Runtime.evaluate failed';
        if (
          world &&
          attempt === 0 &&
          /cannot find context|execution context was destroyed|context with specified id/i.test(errMsg)
        ) {
          invalidateIsolatedWorlds(evalTargetId ?? targetId, cdpPort);
          continue;
        }
        throw new Error(errMsg);
      }
      if (res.result?.exceptionDetails) {
        throw new Error(res.result.exceptionDetails.text ?? 'Page evaluation exception');
      }
      return { targetId: res.targetId ?? evalTargetId, value: res.result?.result?.value as T };
    }
    throw new Error('CDP Runtime.evaluate failed after isolated world retry');
  }

  const MISSING_HELPER_SENTINEL_KEY = '__hi0MissingHelper';
  const JS_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

  function isMissingHelperSentinel(value: unknown): boolean {
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as Record<string, unknown>)[MISSING_HELPER_SENTINEL_KEY] === true
    );
  }

  function formatGlobalHelperAccess(helperKey: string): string {
    return JS_IDENTIFIER_RE.test(helperKey)
      ? `globalThis.${helperKey}`
      : `globalThis[${JSON.stringify(helperKey)}]`;
  }

  async function evalPageHelper<T>(
    helperKey: string,
    helperExpression: string,
    args: readonly unknown[],
    targetId?: string,
    cdpPort?: number,
  ): Promise<{ targetId?: string | null; value: T }> {
    const cdp = await requireCdp();
    const serializedArgs = args
      .map((arg) => (arg === undefined ? 'undefined' : JSON.stringify(arg)))
      .join(', ');
    const helperAccess = formatGlobalHelperAccess(helperKey);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const world = await ensureIsolatedWorld(targetId, cdpPort);
      const evalTargetId = world?.targetId ?? targetId;
      const useWarmHelper = Boolean(world && world.installedHelpers.has(helperKey));
      const expression = !world
        ? `(${helperExpression})(${serializedArgs})`
        : useWarmHelper
          ? `(f=>typeof f==='function'?f(${serializedArgs}):{${MISSING_HELPER_SENTINEL_KEY}:true})(${helperAccess})`
          : `(${helperAccess}=(${helperExpression}))(${serializedArgs})`;

      const res = await cdp<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(
        'Runtime.evaluate',
        {
          expression,
          ...(world ? { contextId: world.contextId } : {}),
          returnByValue: true,
          awaitPromise: true,
        },
        evalTargetId ?? undefined,
        cdpPort,
      );
      if (!res.ok) {
        const errMsg = res.error ?? 'CDP Runtime.evaluate failed';
        if (
          world &&
          attempt === 0 &&
          /cannot find context|execution context was destroyed|context with specified id/i.test(errMsg)
        ) {
          invalidateIsolatedWorlds(evalTargetId ?? targetId, cdpPort);
          continue;
        }
        throw new Error(errMsg);
      }
      if (res.result?.exceptionDetails) {
        throw new Error(res.result.exceptionDetails.text ?? 'Page evaluation exception');
      }
      const value = res.result?.result?.value as T;
      if (useWarmHelper && isMissingHelperSentinel(value)) {
        if (attempt === 0) {
          invalidateIsolatedWorlds(evalTargetId ?? targetId, cdpPort);
          continue;
        }
        throw new Error('CDP Runtime.evaluate helper missing after isolated world retry');
      }
      if (world && !useWarmHelper) {
        world.installedHelpers.add(helperKey);
      }
      return { targetId: res.targetId ?? evalTargetId, value };
    }
    throw new Error('CDP Runtime.evaluate failed after isolated world retry');
  }

  function findMatchingWindow(query: { windowId?: string; app?: string }) {
    if (!shadow) return undefined;
    if (query.windowId) {
      if (typeof shadow.windows === 'function') {
        const list = shadow.windows();
        const exact = list.find((w) => w.key === query.windowId);
        if (exact) return exact;
        return resolveCompactWindowRef(query.windowId, list);
      }
      const found = shadow.findWindow({ windowId: query.windowId });
      return found?.key === query.windowId ? found : undefined;
    }
    if (query.app && typeof shadow.windows === 'function') {
      const list = shadow.windows();
      const byShortRef = resolveCompactWindowRef(query.app, list);
      if (byShortRef) return byShortRef;
      const needles: string[] = [];
      const pushNeedle = (val?: string) => {
        const clean = val?.trim().toLowerCase();
        if (clean && clean.length >= 2 && !needles.includes(clean)) {
          needles.push(clean);
        }
      };
      pushNeedle(query.app);
      for (const expanded of expandWindowAppNeedles(query.app)) {
        pushNeedle(expanded);
      }
      const lowerApp = query.app.trim().toLowerCase();
      if (
        lowerApp === 'chromium-browser' ||
        lowerApp.startsWith('http://') ||
        lowerApp.startsWith('https://') ||
        lowerApp.startsWith('file://')
      ) {
        pushNeedle('chromium');
        pushNeedle('chrome-');
      }
      // Prefer focused matching windows so newly opened dialogs/floating panels (e.g., XML Editor, Find) win over background windows.
      const orderedList = [...list].sort((a, b) => Number(Boolean(b.focused)) - Number(Boolean(a.focused)));
      const matched =
        orderedList.find((w) => needles.some((n) => (w.appId || '').toLowerCase() === n)) ??
        orderedList.find((w) => needles.some((n) => (w.appId || '').toLowerCase().includes(n))) ??
        orderedList.find((w) => needles.some((n) => (w.title || '').toLowerCase().includes(n)));
      if (matched) return matched;
      // Avoid returning an unrelated focused window when a specific app was requested and is not mapped.
      return undefined;
    }
    return shadow.findWindow(query);
  }

  /**
   * Unified foreground surface resolver shared across `ui_observe`, `ui_act`,
   * `ui_pointer`, and `ui_type` so coordinate/keyboard actions never misfire
   * into background Wayland windows when Host Chrome is the active surface.
   */
  function countVisibleWaylandWindows(): number {
    if (!shadow) return 0;
    return shadow
      .windows()
      .filter((w) => !w.minimized && !w.hidden && w.width > 0 && w.height > 0).length;
  }

  function shouldPreferHostBrowserSurface(): boolean {
    if (!hostBrowser?.isRunning()) return false;
    return hostBrowser.shouldPreferForDesktopScreenshot(countVisibleWaylandWindows());
  }

  const NON_SNAPPABLE_SEMANTIC_ROLES = new Set([
    'canvas',
    'image',
    'img',
    'document',
    'region',
    'main',
    'generic',
    'group',
    'none',
    'presentation',
  ]);
  const SNAP_PRIORITY_SEMANTIC_ROLES = new Set([
    'button',
    'link',
    'menuitem',
    'tab',
    'checkbox',
    'radio',
    'switch',
    'option',
    'textbox',
    'searchbox',
    'combobox',
    'spinbutton',
    'slider',
    'push-button',
    'toggle-button',
    'menu-item',
    'check-box',
    'radio-button',
    'page-tab',
    'entry',
  ]);

  /**
   * Zero-RPC in-memory visual-to-semantic target snapping across both CDP and AT-SPI2 snapshots.
   * When the live video stream provides approximate `(x, y)` coordinates, snaps onto the real
   * interactive control in the current-epoch snapshot (ignoring `<canvas>` / oversized containers).
   */
  function snapVisualPointFromSnapshot(
    scopeCandidates: readonly string[],
    rawX: number,
    rawY: number,
    maxMarginPx = 14,
  ): { node: ObservedNodeRecord; inside: boolean; dist: number } | null {
    const currentEpoch = arbiter.getSnapshot().epoch;
    let snap: SnapshotRecord | undefined;
    for (const scopeKey of scopeCandidates) {
      if (!scopeKey) continue;
      const latestId = latestSnapByScope.get(scopeKey);
      const rec = latestId ? snapshots.get(latestId) : undefined;
      if (rec && rec.epoch === currentEpoch) {
        snap = rec;
        break;
      }
    }
    if (!snap) return null;

    let bestInside: { node: ObservedNodeRecord; area: number; priority: number } | null = null;
    let bestNear: { node: ObservedNodeRecord; dist: number; area: number } | null = null;
    for (const node of snap.nodes.values()) {
      if (node.inViewport === false) continue;
      if (
        typeof node.x !== 'number' ||
        typeof node.y !== 'number' ||
        typeof node.width !== 'number' ||
        typeof node.height !== 'number'
      ) {
        continue;
      }
      if (node.width < 4 || node.height < 4 || node.width > 480 || node.height > 180) continue;
      const role = (node.role || '').trim().toLowerCase();
      const tag = (node.tag || '').trim().toLowerCase();
      if (tag === 'canvas' || tag === 'video' || NON_SNAPPABLE_SEMANTIC_ROLES.has(role)) continue;

      const left = node.x - node.width / 2;
      const right = node.x + node.width / 2;
      const top = node.y - node.height / 2;
      const bottom = node.y + node.height / 2;
      const dx = Math.max(0, left - rawX, rawX - right);
      const dy = Math.max(0, top - rawY, rawY - bottom);
      const dist = Math.hypot(dx, dy);
      const area = node.width * node.height;
      const isPriority = SNAP_PRIORITY_SEMANTIC_ROLES.has(role);

      if (dist === 0) {
        const priority = isPriority ? 1 : 0;
        if (
          !bestInside ||
          priority > bestInside.priority ||
          (priority === bestInside.priority && area < bestInside.area)
        ) {
          bestInside = { node, area, priority };
        }
      } else if (dist <= maxMarginPx && isPriority) {
        if (!bestNear || dist < bestNear.dist || (dist === bestNear.dist && area < bestNear.area)) {
          bestNear = { node, dist, area };
        }
      }
    }
    if (bestInside) return { node: bestInside.node, inside: true, dist: 0 };
    if (bestNear) return { node: bestNear.node, inside: false, dist: bestNear.dist };
    return null;
  }

  async function resolveCdpTargetId(
    explicitTargetId: string | undefined,
    cdpRoute: CdpRouteResolution,
    ctx: { app?: string; win?: { appId: string; title: string } },
  ): Promise<string | undefined> {
    if (explicitTargetId) return explicitTargetId;
    if (!hostBrowser?.shouldRouteDefaultCdp() && !canProbeVmCdpTargets()) return undefined;
    const shouldResolve =
      Boolean(cdpRoute.isBrowserUrl) ||
      Boolean(cdpRoute.cdpPort) ||
      Boolean(ctx.win?.appId?.toLowerCase().startsWith('chrome-')) ||
      Boolean(ctx.win?.title?.trim());
    if (!shouldResolve) return undefined;
    const targets = await listCdpTargets(cdpRoute.cdpPort).catch(() => []);
    const picked = selectCdpTargetForApp(targets, {
      app: ctx.app,
      win: ctx.win,
    });
    return picked?.targetId;
  }

  async function focusWindowForCdpTarget(
    resolvedTargetId: string | undefined,
    cdpPort: number | undefined,
    hint?: { windowId?: string; app?: string; win?: ReturnType<ShadowCompositor['findWindow']> },
  ): Promise<ReturnType<ShadowCompositor['findWindow']>> {
    if (await resolveUseHostBrowserForCdp(cdpPort, resolvedTargetId)) return undefined;
    if (!shadow) return hint?.win;
    await shadow.ensureConnected().catch(() => null);
    const list = shadow.windows();
    if (list.length === 0) return undefined;

    let win: ReturnType<ShadowCompositor['findWindow']>;
    if (hint?.windowId) {
      win = shadow.findWindow({ windowId: hint.windowId });
    }
    if (!win && canProbeVmCdpTargets()) {
      const targets = await getCachedVmCdpTargets(cdpPort).catch(() => []);
      const target = resolvedTargetId
        ? targets.find((t) => t.targetId === resolvedTargetId)
        : selectCdpTargetForApp(targets, {
            app: hint?.app ?? (cdpPort === undefined ? 'chromium' : undefined),
            win: hint?.win,
          });
      if (target) {
        if (target.appId) {
          const wantAppId = target.appId.toLowerCase();
          win = list.find((w) => (w.appId || '').toLowerCase() === wantAppId);
        }
        if (!win && target.tabId) {
          const tabNeedle = `chrome-127.0.0.1__browser_t_${target.tabId.toLowerCase()}`;
          win = list.find((w) => (w.appId || '').toLowerCase().includes(tabNeedle));
        }
        if (!win && target.title) {
          const tTitle = target.title.trim().toLowerCase();
          if (tTitle.length >= 2) {
            win =
              list.find((w) => (w.title || '').trim().toLowerCase() === tTitle) ??
              list.find((w) => (w.title || '').trim().toLowerCase().includes(tTitle));
          }
        }
      }
    }
    if (!win && hint?.win) {
      win = shadow.findWindow({ windowId: hint.win.key }) ?? hint.win;
    }
    if (!win && hint?.app) {
      win = findMatchingWindow({ app: hint.app });
    }
    // When targeting Chromium's default CDP (no explicit non-browser port), never fall back
    // to an unrelated focused native dialog (such as a GTK file chooser) if a Chromium window exists.
    if (!win && cdpPort === undefined) {
      const isChromeWin = (w: { appId?: string }) => {
        const a = (w.appId || '').toLowerCase();
        return a.startsWith('chrome-') || a === 'chromium' || a === 'chromium-browser';
      };
      win = list.find((w) => w.focused && isChromeWin(w)) ?? list.find(isChromeWin);
    }
    if (!win) {
      win = list.find((w) => w.focused) ?? list[0];
    }
    const activeFocusKey =
      typeof shadow.getActiveFocusKey === 'function' ? shadow.getActiveFocusKey() : win?.key;
    if (win && (!win.focused || (activeFocusKey !== null && activeFocusKey !== win.key))) {
      const focused =
        typeof shadow.windowAction === 'function'
          ? await shadow.windowAction({ windowId: win.key }, 'focus').catch(() => null)
          : null;
      win = shadow.findWindow({ windowId: win.key }) ?? focused ?? win;
    }
    return win;
  }

  async function focusWindowForCompositorPointer(
    hint: { windowId?: string; app?: string; existingWinKey?: string },
    refPoint?: { x: number; y: number },
    isWindowRelative = false,
  ): Promise<{ win?: ReturnType<ShadowCompositor['findWindow']>; dx: number; dy: number }> {
    if (!shadow) return { dx: 0, dy: 0 };
    await shadow.ensureConnected().catch(() => null);
    let win = hint.existingWinKey
      ? shadow.findWindow({ windowId: hint.existingWinKey })
      : hint.windowId || hint.app
        ? findMatchingWindow({ windowId: hint.windowId, app: hint.app })
        : undefined;
    if (!win && refPoint && !isWindowRelative) {
      const list = shadow.windows().filter((w) => !w.minimized && !w.hidden);
      const contains = (w: { x: number; y: number; width: number; height: number }) =>
        refPoint.x >= w.x &&
        refPoint.x <= w.x + w.width &&
        refPoint.y >= w.y &&
        refPoint.y <= w.y + w.height;
      const focusedWin = list.find((w) => w.focused);
      if (focusedWin && contains(focusedWin)) {
        win = focusedWin;
      } else {
        win = [...list].sort((a, b) => b.z - a.z).find(contains) ?? focusedWin ?? list[0];
      }
    }
    if (!win) {
      win = shadow.windows().find((w) => w.focused);
      return { win, dx: 0, dy: 0 };
    }
    const activeFocusKey =
      typeof shadow.getActiveFocusKey === 'function' ? shadow.getActiveFocusKey() : win.key;
    if (win.focused && (activeFocusKey === null || activeFocusKey === win.key)) {
      return { win, dx: 0, dy: 0 };
    }
    const oldX = win.x;
    const oldY = win.y;
    const oldW = win.width;
    const oldH = win.height;
    const pointInsideOld =
      !isWindowRelative &&
      refPoint !== undefined &&
      refPoint.x >= oldX &&
      refPoint.x <= oldX + oldW &&
      refPoint.y >= oldY &&
      refPoint.y <= oldY + oldH;
    const focused =
      typeof shadow.windowAction === 'function'
        ? await shadow.windowAction({ windowId: win.key }, 'focus').catch(() => null)
        : null;
    const nextWin = shadow.findWindow({ windowId: win.key }) ?? focused ?? win;
    const dx = pointInsideOld ? nextWin.x - oldX : 0;
    const dy = pointInsideOld ? nextWin.y - oldY : 0;
    return { win: nextWin, dx, dy };
  }

  async function resolveWorkspaceRoot(): Promise<string> {
    if (options.workspaceDir) return options.workspaceDir;
    if (vm) {
      const st = await vm.status();
      if (st.workspaceDir) return st.workspaceDir;
    }
    throw new Error('Workspace directory not configured');
  }

  const shellJobManager = createGuestShellJobManager({
    resolveWorkspaceRoot,
    listDevPorts: options.listDevPorts,
  });

  async function ensureShadowSensitiveRectsInspected(
    scope: 'desktop' | 'window',
    winKey?: string,
  ): Promise<void> {
    if (!shadow || !vm?.cdpCommand) return;
    const currentEpoch = arbiter.getSnapshot().epoch;
    const wins = (shadow.windows() ?? []).filter(
      (w) =>
        !w.minimized &&
        w.width > 0 &&
        w.height > 0 &&
        (scope === 'desktop' || !winKey || w.key === winKey),
    );
    for (const w of wins) {
      if (hasInspectedSensitiveWindow(w.key, currentEpoch)) continue;
      const route = resolveCdpRoute(undefined, w);
      if (!route.useCdp) {
        recordWindowSensitiveRects(w.key, currentEpoch, []);
        continue;
      }
      try {
        const tid = await resolveCdpTargetId(undefined, route, { win: w });
        const vpEval = await evalPageHelper<{
          width?: number;
          height?: number;
          dpr?: number;
          sensitiveRects?: RedactRect[];
        }>(
          SENSITIVE_RECTS_PROBE_HELPER_KEY,
          SENSITIVE_RECTS_PROBE_EXPRESSION,
          [false],
          tid,
          route.cdpPort,
        );
        const rawRects = Array.isArray(vpEval?.value?.sensitiveRects)
          ? vpEval.value.sensitiveRects
          : [];
        const dpr =
          typeof vpEval?.value?.dpr === 'number' && vpEval.value.dpr > 0 ? vpEval.value.dpr : 1;
        const vpH = typeof vpEval?.value?.height === 'number' ? vpEval.value.height : 0;
        const topChromeOffset =
          vpH > 0 && w.height > vpH && w.height - vpH <= 140 ? w.height - vpH : 0;
        const desktopRects: RedactRect[] = rawRects
          .filter((r) => r && r.width > 0 && r.height > 0)
          .map((r) => ({
            x: Math.round(w.x + r.x / dpr),
            y: Math.round(w.y + topChromeOffset + r.y / dpr),
            width: Math.round(r.width / dpr),
            height: Math.round(r.height / dpr),
          }));
        recordWindowSensitiveRects(w.key, currentEpoch, desktopRects);
      } catch {
        // Non-fatal if CDP target is not ready yet
      }
    }
  }

  async function saveOutPng(png: Buffer, saveAs: string): Promise<string> {
    const wsRoot = await resolveWorkspaceRoot();
    const raw = saveAs.trim();
    const isAbsoluteWorkspace = raw === '/workspace' || raw.startsWith('/workspace/');
    const rel = isAbsoluteWorkspace ? raw.replace(/^\/workspace\/?/, '') : raw.replace(/^\/+/, '');
    if (!rel) {
      throw new Error('saveAs must include a filename');
    }
    const normalizedRel = rel.replace(/\\/g, '/');
    const workspaceRel = isAbsoluteWorkspace ? normalizedRel : `out/${normalizedRel}`;
    const segments = workspaceRel.split('/');
    if (
      segments.length === 0 ||
      segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\0'))
    ) {
      throw new Error(`Invalid saveAs path: ${saveAs}`);
    }
    resolveSafeWorkspacePath(wsRoot, workspaceRel);
    writeWorkspaceSubpathNoSymlink(wsRoot, segments, png);
    return `/workspace/${segments.join('/')}`;
  }

  function buildCdpKeyCommands(keyName: string): CdpBatchCommand[] {
    const info = parseCdpKeyCombo(keyName);
    const modField = info.modifiers > 0 ? { modifiers: info.modifiers } : {};
    const editCommands = resolveCdpEditCommands(info.key, info.modifiers);
    return [
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: info.key,
          code: info.code,
          windowsVirtualKeyCode: info.keyCode,
          nativeVirtualKeyCode: info.keyCode,
          ...modField,
          ...(editCommands ? { commands: editCommands } : {}),
          ...(!info.modifiers && (info.key === '\r' || info.key === 'Enter') ? { text: '\r' } : {}),
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: info.key,
          code: info.code,
          windowsVirtualKeyCode: info.keyCode,
          nativeVirtualKeyCode: info.keyCode,
          ...modField,
        },
      },
    ];
  }

  async function dispatchCdpKey(
    keyName: string,
    targetId?: string,
    cdpPort?: number,
  ): Promise<void> {
    await cdpBatchOrSequential(buildCdpKeyCommands(keyName), targetId, cdpPort);
  }

  async function dispatchCdpClick(
    x: number,
    y: number,
    button: 'left' | 'right' | 'middle' = 'left',
    clickCount = 1,
    targetId?: string,
    cdpPort?: number,
  ): Promise<void> {
    await cdpBatchOrSequential(
      [
        { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y, button: 'none' } },
        { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x, y, button, clickCount } },
        { method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x, y, button, clickCount } },
      ],
      targetId,
      cdpPort,
    );
  }

  async function resolveWindowOriginForCoords(
    coordinateSpace: unknown,
    hint: { windowId?: string; app?: string },
  ): Promise<{ win?: ReturnType<ShadowCompositor['findWindow']>; error?: string }> {
    if (coordinateSpace !== 'window') return {};
    if (!shadow) {
      return { error: 'Shadow compositor is unavailable for coordinateSpace="window".' };
    }
    await shadow.ensureConnected().catch(() => null);
    let win =
      hint.windowId || hint.app
        ? findMatchingWindow({ windowId: hint.windowId, app: hint.app })
        : shadow.windows().find((w) => w.focused) ?? shadow.windows()[0];
    if (!win) {
      return { error: `Window not found for coordinateSpace="window" (${hint.windowId ?? hint.app ?? 'active'})` };
    }
    if ((hint.windowId || hint.app) && !win.focused) {
      await shadow.windowAction({ windowId: win.key }, 'focus').catch(() => null);
      win = shadow.findWindow({ windowId: win.key }) ?? win;
    }
    return { win };
  }

  function parseRegionInput(raw: unknown): CropRegion | undefined {
    if (Array.isArray(raw) && raw.length === 4) {
      const nums = raw.map((v) => Number(v));
      if (nums.every((n) => Number.isFinite(n)) && nums[2] > 0 && nums[3] > 0) {
        return { x: nums[0], y: nums[1], width: nums[2], height: nums[3] };
      }
      return undefined;
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const r = raw as Record<string, unknown>;
      const x = Number(r.x);
      const y = Number(r.y);
      const width = Number(r.width ?? r.w);
      const height = Number(r.height ?? r.h);
      if ([x, y, width, height].every((n) => Number.isFinite(n)) && width > 0 && height > 0) {
        return { x, y, width, height };
      }
    }
    return undefined;
  }

  async function captureShadowImage(
    winRef?: string,
    opts?: {
      format?: 'jpeg' | 'png';
      quality?: number;
      region?: CropRegion;
      redactRects?: readonly RedactRect[];
      redactPad?: number;
    },
  ): Promise<{
    data: Buffer;
    mimeType: 'image/jpeg' | 'image/png';
    width: number;
    height: number;
    fullWidth: number;
    fullHeight: number;
    croppedRegion?: CropRegion;
    redactedCount: number;
  }> {
    if (!shadow) {
      throw new Error('Shadow compositor is unavailable');
    }
    const shadowWithEncoded = shadow as ShadowCompositor & {
      screenshotEncoded?: ShadowCompositor['screenshotEncoded'];
    };
    if (typeof shadowWithEncoded.screenshotEncoded === 'function') {
      const shot = await shadowWithEncoded.screenshotEncoded(winRef, {
        format: opts?.format ?? 'jpeg',
        quality: opts?.quality,
        region: opts?.region,
        ...(opts?.redactRects && opts.redactRects.length > 0
          ? { redactRects: opts.redactRects, redactPad: opts.redactPad }
          : {}),
      });
      return {
        ...shot,
        redactedCount: shot.redactedCount ?? 0,
      };
    }
    const { png, width, height } = await shadow.screenshotPng(winRef);
    if (opts?.redactRects && opts.redactRects.length > 0) {
      const redacted = await redactPngRegionsAsync(png, opts.redactRects, {
        pad: opts.redactPad,
      });
      return {
        data: redacted.png,
        mimeType: 'image/png',
        width,
        height,
        fullWidth: width,
        fullHeight: height,
        redactedCount: redacted.redactedCount,
      };
    }
    return {
      data: png,
      mimeType: 'image/png',
      width,
      height,
      fullWidth: width,
      fullHeight: height,
      redactedCount: 0,
    };
  }

  const TERMINAL_WINDOW_APP_RE =
    /(?:^|[-_.\s])(foot|footclient|kitty|alacritty|wezterm|xterm|uxterm|terminal|konsole|tilix|terminator|sakura|qterminal)(?:$|[-_.\s])/i;

  function isTerminalWindowAppId(appId?: string): boolean {
    return typeof appId === 'string' && TERMINAL_WINDOW_APP_RE.test(appId);
  }

  const IN_WINDOW_CONTROL_ROLES = new Set([
    'check box',
    'radio button',
    'text',
    'entry',
    'spin button',
    'slider',
    'page tab',
  ]);

  async function waitForWindowDelta(
    before: ReturnType<ShadowCompositor['windows']>,
    maxMs = 150,
    commitSeqBefore?: number,
  ): Promise<{
    opened?: Array<{
      windowId: string;
      appId: string;
      title: string;
      bounds: { x: number; y: number; width: number; height: number };
    }>;
    closed?: string[];
    focusedWindowId?: string | null;
  } | undefined> {
    if (!shadow) return undefined;
    const beforeKeys = new Set(before.map((w) => w.key));
    const beforeFocused = before.find((w) => w.focused)?.key ?? null;
    const hasChanged = (list: ReturnType<ShadowCompositor['windows']>) =>
      list.some((w) => !beforeKeys.has(w.key)) ||
      before.some((w) => !list.some((a) => a.key === w.key)) ||
      (list.find((w) => w.focused)?.key ?? null) !== beforeFocused;

    let windowsAfter = shadow.windows();
    if (!hasChanged(windowsAfter) && maxMs > 0) {
      const shadowWithWait = shadow as ShadowCompositor & {
        waitForWindowChange?: ShadowCompositor['waitForWindowChange'];
      };
      if (typeof shadowWithWait.waitForWindowChange === 'function') {
        await shadowWithWait.waitForWindowChange(
          maxMs,
          commitSeqBefore !== undefined ? { sinceCommitSeq: commitSeqBefore } : undefined,
        );
        windowsAfter = shadow.windows();
      } else {
        const deadline = Date.now() + maxMs;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 45));
          windowsAfter = shadow.windows();
          if (hasChanged(windowsAfter)) break;
        }
      }
    }
    const afterKeys = new Set(windowsAfter.map((w) => w.key));
    const opened = windowsAfter
      .filter((w) => !beforeKeys.has(w.key))
      .map((w) => ({
        windowId: w.key,
        appId: w.appId,
        title: w.title,
        bounds: { x: w.x, y: w.y, width: w.width, height: w.height },
      }));
    const closed = before.filter((w) => !afterKeys.has(w.key)).map((w) => w.key);
    const afterFocused = windowsAfter.find((w) => w.focused)?.key ?? null;
    if (opened.length > 0 || closed.length > 0 || afterFocused !== beforeFocused) {
      return {
        ...(opened.length > 0 ? { opened } : {}),
        ...(closed.length > 0 ? { closed } : {}),
        ...(afterFocused !== beforeFocused ? { focusedWindowId: afterFocused } : {}),
      };
    }
    return undefined;
  }

  async function attachPostActionScreenshot(
    res: ToolResponse<unknown>,
    rawMode: unknown,
    hint: { windowId?: string; app?: string },
  ): Promise<ToolResponse<unknown>> {
    if (!res.ok || !shadow || !res.data || typeof res.data !== 'object') return res;
    const mode =
      rawMode === true
        ? hint.windowId || hint.app
          ? 'window'
          : 'desktop'
        : rawMode === 'desktop' || rawMode === 'window'
          ? rawMode
          : null;
    if (!mode) return res;
    try {
      const shadowWithSettle = shadow as ShadowCompositor & {
        waitForFrameSettle?: ShadowCompositor['waitForFrameSettle'];
      };
      if (typeof shadowWithSettle.waitForFrameSettle === 'function') {
        await shadowWithSettle.waitForFrameSettle(220, 35);
      } else {
        await new Promise((r) => setTimeout(r, 120));
      }
      await shadow.ensureConnected().catch(() => null);
      let winRef: string | undefined;
      let winBounds: { x: number; y: number; width: number; height: number } | undefined;
      let actualScope: 'desktop' | 'window' = mode;
      if (mode === 'window') {
        const win =
          hint.windowId || hint.app
            ? findMatchingWindow(hint)
            : shadow.windows().find((w) => w.focused);
        if (win) {
          winRef = win.key;
          winBounds = { x: win.x, y: win.y, width: win.width, height: win.height };
        } else {
          actualScope = 'desktop';
        }
      }
      await ensureShadowSensitiveRectsInspected(actualScope, winRef);
      const maskRects = collectShadowSensitiveRects(actualScope, winRef, winBounds);
      const shot = await captureShadowImage(winRef, {
        format: 'jpeg',
        quality: 82,
        redactRects: maskRects,
      });
      const shotData = shot.data;
      const shotMime = shot.mimeType;
      const shotWidth = shot.width;
      const shotHeight = shot.height;
      const redactedCount = shot.redactedCount;
      return {
        ...res,
        data: {
          ...(res.data as Record<string, unknown>),
          mimeType: shotMime,
          dataBase64: shotData.toString('base64'),
          screenshotScope: actualScope,
          screenshotWidth: shotWidth,
          screenshotHeight: shotHeight,
          ...(redactedCount > 0 ? { redactedRegions: redactedCount } : {}),
          ...(winRef ? { screenshotWindowId: winRef } : {}),
          ...(winBounds ? { screenshotBounds: winBounds } : {}),
          ...(actualScope === 'window' && winRef
            ? {
                coordinateHint: `Coordinates measured on this window image are window-relative; pass coordinateSpace="window" with windowId="${winRef}" in ui_pointer/ui_act, or add screenshotBounds.x/y for desktop coordinates.`,
              }
            : {}),
        },
      };
    } catch {
      return res;
    }
  }

  async function executeTool(
    tool: McpToolName,
    input: Record<string, unknown> = {},
    hooks?: {
      onShellChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
      shellSignal?: AbortSignal;
      onShellBackgroundStart?: (info: {
        jobId: string;
        command: string;
        cwd: string;
        logPath: string | null;
        controller: AbortController;
      }) => void;
      onShellBackgroundChunk?: (jobId: string, stream: 'stdout' | 'stderr', chunk: string) => void;
      onShellBackgroundDone?: (
        jobId: string,
        info: {
          status: 'completed' | 'failed' | 'cancelled';
          exitCode: number | null;
          outputFallback?: string;
        },
      ) => void;
      onHighlight?: (highlight: RuntimeHighlightPayload) => void;
      userId?: string;
      sessionId?: string;
      signal?: AbortSignal;
    },
  ): Promise<ToolResponse<unknown>> {
    let res = await executeToolInner(tool, input, hooks);

    if (
      tool === 'ui_act' ||
      tool === 'ui_pointer' ||
      tool === 'ui_type' ||
      tool === 'ui_wait' ||
      tool === 'app_launch' ||
      tool === 'app_window' ||
      tool === 'shell_exec'
    ) {
      // Any mutating or state-changing tool invalidates static-frame ui_observe caches immediately
      invalidateStaticFrames();
    }

    if (
      res.ok &&
      (tool === 'ui_act' ||
        tool === 'ui_pointer' ||
        tool === 'ui_type' ||
        tool === 'app_launch' ||
        tool === 'app_window') &&
      input.includeScreenshot !== undefined &&
      input.includeScreenshot !== false &&
      input.includeScreenshot !== 'none'
    ) {
      const dataObj =
        res.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>) : null;
      const launchedWinId =
        dataObj?.window && typeof dataObj.window === 'object'
          ? (dataObj.window as { windowId?: string }).windowId
          : typeof dataObj?.windowId === 'string'
            ? dataObj.windowId
            : undefined;
      res = await attachPostActionScreenshot(res, input.includeScreenshot, {
        windowId:
          launchedWinId ?? (typeof input.windowId === 'string' ? input.windowId : undefined),
        app: typeof input.app === 'string' ? input.app : undefined,
      });
    }
    return res;
  }

  async function executeToolInner(
    tool: McpToolName,
    input: Record<string, unknown> = {},
    hooks?: {
      onShellChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
      shellSignal?: AbortSignal;
      onShellBackgroundStart?: (info: {
        jobId: string;
        command: string;
        cwd: string;
        logPath: string | null;
        controller: AbortController;
      }) => void;
      onShellBackgroundChunk?: (jobId: string, stream: 'stdout' | 'stderr', chunk: string) => void;
      onShellBackgroundDone?: (
        jobId: string,
        info: {
          status: 'completed' | 'failed' | 'cancelled';
          exitCode: number | null;
          outputFallback?: string;
        },
      ) => void;
      onHighlight?: (highlight: RuntimeHighlightPayload) => void;
      userId?: string;
      sessionId?: string;
      signal?: AbortSignal;
    },
  ): Promise<ToolResponse<unknown>> {
    const ref = typeof input.ref === 'string' ? input.ref : undefined;

    if (tool === 'human_takeover') {
      const snap = arbiter.getSnapshot();
      const rawAction = typeof input.action === 'string' ? input.action.trim().toLowerCase() : 'request';
      const action: 'request' | 'wait' = rawAction === 'wait' ? 'wait' : 'request';
      const parsedKind = TakeoverKindSchema.safeParse(input.kind ?? 'review');
      if (!parsedKind.success) {
        return makeFail(
          'ACTION_BLOCKED',
          'Invalid takeover kind; expected login, 2fa, captcha, payment, review, or other.',
        );
      }
      const reason =
        typeof input.reason === 'string' && input.reason.trim()
          ? input.reason.trim()
          : 'Human takeover requested';
      const reqApp = typeof input.app === 'string' && input.app.trim() ? input.app.trim() : undefined;
      const reqWindowId =
        typeof input.windowId === 'string' && input.windowId.trim() ? input.windowId.trim() : undefined;
      let resolvedWindowId = reqWindowId ?? reqApp ?? 'chromium';
      if (shadow && (reqWindowId || reqApp)) {
        await shadow.ensureConnected().catch(() => null);
        const targetWin = findMatchingWindow({ windowId: reqWindowId, app: reqApp });
        if (targetWin) {
          resolvedWindowId = targetWin.key;
          if (action === 'request' && !targetWin.focused) {
            await shadow.windowAction({ windowId: targetWin.key }, 'focus').catch(() => null);
          }
        }
      }
      const windowId = resolvedWindowId;
      const shouldWait = Boolean(options.waitForHandback) && input.waitForHandback !== false;
      const rawTimeoutSec =
        typeof input.timeoutSeconds === 'number' && Number.isFinite(input.timeoutSeconds)
          ? input.timeoutSeconds
          : 180;
      const timeoutMs = Math.max(50, Math.min(300_000, Math.round(rawTimeoutSec * 1000)));

      if (action === 'wait') {
        if (snap.state === 'AGENT_CONTROL') {
          return makeOk({
            state: 'AGENT_CONTROL',
            status: 'handed_back',
            epoch: snap.epoch,
            elapsedMs: 0,
            clipboardCleared: true,
            windowId,
            ...(reqApp ? { app: reqApp } : {}),
            kind: parsedKind.data,
            reason,
            nextAction:
              'Human already handed control back. Re-observe with hi0.ui.observe() or hi0_search because the page changed and the session epoch incremented.',
          });
        }
        if (snap.state !== 'AWAITING_HUMAN') {
          return makeFail('HUMAN_IN_CONTROL', `Cannot wait for handback from state ${snap.state}.`);
        }
      } else {
        if (snap.state === 'AGENT_CONTROL') {
          arbiter.requestHumanTakeover({ windowId, kind: parsedKind.data, reason });
          shadow?.disconnect();
          options.onTakeoverRequested?.({ windowId, kind: parsedKind.data, reason });
        } else if (snap.state === 'AWAITING_HUMAN' && shouldWait) {
          // Agent re-called human_takeover while already waiting for human: seamlessly keep waiting.
        } else {
          return makeFail('HUMAN_IN_CONTROL', `Cannot request takeover from state ${snap.state}.`);
        }
      }

      if (!shouldWait || !options.waitForHandback) {
        return makeOk({
          state: 'AWAITING_HUMAN',
          status: 'awaiting_human',
          windowId,
          ...(reqApp ? { app: reqApp } : {}),
          kind: parsedKind.data,
          reason,
        });
      }

      const waitRes = await options.waitForHandback({
        timeoutMs,
        reason,
        ...(hooks?.signal ? { signal: hooks.signal } : {}),
      });
      if (waitRes.handedBack) {
        return makeOk({
          state: waitRes.state,
          status: 'handed_back',
          epoch: waitRes.epoch,
          elapsedMs: waitRes.elapsedMs,
          clipboardCleared: waitRes.clipboardCleared,
          ...(waitRes.note ? { note: waitRes.note } : {}),
          windowId,
          ...(reqApp ? { app: reqApp } : {}),
          kind: parsedKind.data,
          reason,
          nextAction:
            'Human completed the action and handed control back. Re-observe with hi0.ui.observe() or hi0_search because the page changed and the session epoch incremented.',
        });
      }
      if (waitRes.cancelled) {
        return makeFail(
          'HUMAN_IN_CONTROL',
          'Human kept manual control or paused the desktop instead of handing back.',
        );
      }
      return makeOk({
        state: 'AWAITING_HUMAN',
        status: 'still_waiting',
        elapsedMs: waitRes.elapsedMs,
        windowId,
        ...(reqApp ? { app: reqApp } : {}),
        kind: parsedKind.data,
        reason,
        nextAction:
          'Human is still completing the takeover in Hi0. Call human_takeover({ action: "wait", reason }) to continue waiting.',
      });
    }

    const blocked = arbiter.guardMcpTool(tool, { ref });
    if (blocked) {
      return blocked;
    }

    try {
      if (tool === 'app_list') {
        if (!vm && !hostBrowser?.isEnabled()) {
          return makeFail('INTERNAL_ERROR', 'VM controller not configured');
        }
        const [st, targets, atspiApps, devPorts] = await Promise.all([
          vm
            ? vm.status()
            : Promise.resolve<VmStatus>({
                runtime: 'apple-container',
                vmName: 'host-browser',
                image: 'host-cdp',
                vmRunning: false,
                waylandReady: false,
                workspaceDir: options.workspaceDir ?? '',
                apps: [],
              }),
          listCdpTargets().catch(() => []),
          getCachedAtspiApps(),
          options.listDevPorts ? options.listDevPorts().catch(() => []) : Promise.resolve([]),
          shadow ? shadow.ensureConnected().catch(() => null) : Promise.resolve(null),
        ]);
        const liveWindows = shadow?.windows() ?? [];
        const hasCdpTargets = targets.length > 0;
        const atspiNames = new Set(atspiApps.map((a) => a.name.toLowerCase()));

        // Probe active multi-port Electron CDP endpoints referenced by currently open windows
        const activePorts = new Set<number>();
        for (const w of liveWindows) {
          const route = resolveCdpRoute(undefined, w);
          if (route.useCdp && route.cdpPort !== undefined) {
            activePorts.add(route.cdpPort);
          }
        }
        const portTargetsMap = new Map<number, CdpTarget[]>();
        if (activePorts.size > 0 && canProbeVmCdpTargets()) {
          await Promise.all(
            Array.from(activePorts).map(async (p) => {
              const list = await getCachedVmCdpTargets(p).catch(() => []);
              portTargetsMap.set(p, list);
            }),
          );
        }

        const windows = liveWindows.map((w) => {
          const route = resolveCdpRoute(undefined, w);
          const channels: Array<'cdp' | 'atspi' | 'compositor'> = [];
          if (route.useCdp) {
            const portHasTargets =
              route.cdpPort !== undefined
                ? (portTargetsMap.get(route.cdpPort)?.length ?? 0) > 0
                : hasCdpTargets;
            if (portHasTargets) {
              channels.push('cdp');
            }
          }
          const appIdLower = (w.appId || '').toLowerCase();
          const hasAtspi =
            atspiApps.length > 0 &&
            (atspiNames.has(appIdLower) ||
              Array.from(atspiNames).some(
                (n) => (appIdLower && n.includes(appIdLower)) || (n && appIdLower.includes(n)),
              ) ||
              !route.useCdp);
          if (hasAtspi) {
            channels.push('atspi');
          }
          channels.push('compositor');
          const vis = computeWindowVisibility(w);
          return {
            windowId: w.key,
            connId: w.conn,
            surfaceId: w.surface,
            appId: w.appId,
            title: w.title,
            x: w.x,
            y: w.y,
            width: w.width,
            height: w.height,
            z: w.z,
            focused: w.focused,
            maximized: w.maximized,
            minimized: w.minimized,
            offscreen: vis.offscreen,
            partiallyOffscreen: vis.partiallyOffscreen,
            ...(route.cdpPort !== undefined ? { cdpPort: route.cdpPort } : {}),
            channels,
          };
        });
        const hasChromiumWindow = liveWindows.some((w) => {
          const r = resolveCdpRoute(undefined, w);
          return r.useCdp && r.cdpPort === undefined;
        });
        const reconciledApps = st.apps.map((a) => {
          if (a.id === 'chromium' && hostBrowser?.isRunning()) {
            return { ...a, running: true };
          }
          if (a.id === 'chromium' && a.running && shadow && !hasChromiumWindow && !hasCdpTargets) {
            return { ...a, running: false, pid: null };
          }
          return a;
        });
        const controlSnap = arbiter.getSnapshot();
        const controlCtx = describeControlContext(controlSnap);
        const linkedFolders = options.getLinkedFolders?.() ?? [];
        return makeOk({
          vmRunning: st.vmRunning,
          waylandReady: st.waylandReady,
          control: {
            state: controlSnap.state,
            locked: controlSnap.locked,
            idle: controlSnap.state === 'HUMAN_TAKEOVER' && !controlSnap.locked,
            canDriveGui: controlCtx.canDriveGui,
            ...(controlCtx.note ? { note: controlCtx.note } : {}),
            epoch: controlSnap.epoch,
            reason: controlSnap.takeover?.reason ?? null,
            windowId: controlSnap.takeover?.windowId ?? null,
            kind: controlSnap.takeover?.kind ?? null,
          },
          ...(st.resources ? { resources: st.resources } : {}),
          ...(linkedFolders.length > 0
            ? {
                linkedFolders: linkedFolders.map((f) => ({
                  id: f.id,
                  name: f.name,
                  mountName: f.mountName,
                  containerPath: `/projects/${f.mountName}`,
                  readOnly: Boolean(f.readOnly),
                })),
              }
            : {}),
          ...(devPorts.length > 0
            ? {
                devPorts: devPorts.map((p) => ({
                  port: p.port,
                  process: p.process,
                  name: p.alias || p.suggestedName,
                  url: p.url,
                  ...(p.hostForwardPort ? { hostForwardUrl: `http://127.0.0.1:${p.hostForwardPort}` } : {}),
                })),
              }
            : {}),
          apps: reconciledApps,
          windows,
          cdpTargets: targets,
          atspiApps,
        });
      }

      if (tool === 'app_launch') {
        invalidateAtspiAppsCache();
        invalidateVmCdpTargetsCache();
        const app = String(input.app ?? '').trim();
        if (!app) {
          return makeFail('ACTION_BLOCKED', 'app id is required');
        }
        const args = Array.isArray(input.args) ? input.args.map(String) : undefined;
        if (hostBrowser?.isEnabled()) {
          const tabOwner = {
            ...(hooks?.sessionId ? { ownerSessionId: hooks.sessionId } : {}),
            ...(hooks?.userId && hooks.userId !== 'hi0-builtin'
              ? { ownerClient: hooks.userId }
              : {}),
          };
          const hostRes = await hostBrowser.launchApp(app, args, tabOwner);
          if (hostRes) {
            if (!hostRes.ok) {
              return makeFail('ACTION_BLOCKED', hostRes.error ?? `Failed to launch ${app}`);
            }
            options.onAgentAppLaunch?.(app, hooks?.userId);
            return makeOk({ ...hostRes, backend: 'host-cdp' }, { settled: true });
          }
        }
        if (!vm) return makeFail('INTERNAL_ERROR', 'VM controller not configured');
        hostBrowser?.markWaylandActive();
        const st = await vm.status().catch(() => null);
        const appInfo = st?.apps.find((a) => a.id === app);
        const missingAppHint =
          `App "${app}" is not installed yet. Install any Linux app directly via shell (` +
          '`sudo apt-get update && sudo apt-get install -y <pkg>`, `uv`, or `.deb`/tarball + `hi0-app register`' +
          `), then call app_launch("${app}") again. Newly installed Wayland-native GUI apps are automatically discovered via .desktop files.`;
        if (!isDirectLaunchTarget(app) && appInfo && !appInfo.installed) {
          return makeFail(
            'ACTION_BLOCKED',
            `App "${app}" is not installed.`,
            'safe',
            'not_delivered',
            { hint: missingAppHint },
          );
        }
        const beforeKeys = shadow
          ? new Set(shadow.windows().map((w) => w.key))
          : undefined;
        options.onAgentAppLaunch?.(app, hooks?.userId);
        const res = await vm.launchApp(app, args);
        if (!res.ok) {
          if (res.code === 'WAYLAND_INCOMPATIBLE') {
            return makeFail(
              'ACTION_BLOCKED',
              res.error ?? `App "${app}" is incompatible with Hi0 pure Wayland (no XWayland).`,
              'safe',
              'not_delivered',
              {
                hint: res.suggestion ?? res.reason,
                details: {
                  reasonCode: 'WAYLAND_INCOMPATIBLE',
                  app: res.app ?? app,
                  ...(res.reason ? { reason: res.reason } : {}),
                  ...(res.suggestion ? { suggestion: res.suggestion } : {}),
                  ...(res.logSnippet ? { logSnippet: res.logSnippet } : {}),
                },
              },
            );
          }
          const isMissing =
            !isDirectLaunchTarget(app) &&
            (!appInfo ||
              !appInfo.installed ||
              /unknown app|not installed|not found|no such/i.test(res.error ?? ''));
          return makeFail(
            'ACTION_BLOCKED',
            res.error ?? `Failed to launch ${app}`,
            'safe',
            'not_delivered',
            isMissing ? { hint: missingAppHint } : undefined,
          );
        }
        let windowInfo: Record<string, unknown> | undefined;
        if (shadow) {
          const resApp = typeof res.app === 'string' ? res.app : undefined;
          let detectedIncompat: LaunchCompatibilityIssue | undefined;
          const checkIncompat = vm.getLaunchIssues
            ? async () => {
                const issues = await vm.getLaunchIssues!(resApp ?? app).catch(() => []);
                const incompat = issues.find((i) => i.code === 'WAYLAND_INCOMPATIBLE');
                if (incompat) {
                  detectedIncompat = incompat;
                  return true;
                }
                return false;
              }
            : undefined;
          const win = await waitForLaunchedWindow(shadow, app, appInfo, 3500, {
            beforeKeys,
            args,
            resolvedApp: resApp,
            alreadyRunning: Boolean(res.alreadyRunning),
            forwardedArgs: res.forwardedArgs,
            checkAbort: checkIncompat,
          }).catch(() => undefined);
          if (win) {
            const reqLayout =
              input.layout === 'maximize' ||
              input.layout === 'left' ||
              input.layout === 'right' ||
              input.layout === 'center'
                ? input.layout
                : undefined;
            const reqBounds =
              input.bounds && typeof input.bounds === 'object' && !Array.isArray(input.bounds)
                ? (input.bounds as { x?: unknown; y?: unknown; width?: unknown; height?: unknown })
                : undefined;
            if (reqLayout || reqBounds) {
              await shadow
                .windowAction({ windowId: win.key }, 'bounds', {
                  ...(reqLayout ? { layout: reqLayout } : {}),
                  ...(typeof reqBounds?.x === 'number' ? { x: reqBounds.x } : {}),
                  ...(typeof reqBounds?.y === 'number' ? { y: reqBounds.y } : {}),
                  ...(typeof reqBounds?.width === 'number' ? { width: reqBounds.width } : {}),
                  ...(typeof reqBounds?.height === 'number' ? { height: reqBounds.height } : {}),
                })
                .catch(() => null);
            } else {
              await shadow.windowAction({ windowId: win.key }, 'focus').catch(() => {
                shadow.arrangeStrip(win.key);
              });
            }
            const settledWin = shadow.findWindow({ windowId: win.key }) ?? win;
            windowInfo = {
              windowId: settledWin.key,
              title: settledWin.title,
              appId: settledWin.appId,
              x: settledWin.x,
              y: settledWin.y,
              width: settledWin.width,
              height: settledWin.height,
            };
          } else if (detectedIncompat || vm.getLaunchIssues) {
            const incompat =
              detectedIncompat ??
              (await vm.getLaunchIssues?.(res.app ?? app).catch(() => []))?.find(
                (i) => i.code === 'WAYLAND_INCOMPATIBLE',
              );
            if (incompat) {
              return makeFail(
                'ACTION_BLOCKED',
                incompat.error ?? incompat.message ?? `App "${app}" exited because it requires X11 (Hi0 is pure Wayland, no XWayland).`,
                'safe',
                'not_delivered',
                {
                  hint: incompat.suggestion ?? incompat.reason,
                  details: {
                    reasonCode: 'WAYLAND_INCOMPATIBLE',
                    app: incompat.app ?? app,
                    ...(incompat.reason ? { reason: incompat.reason } : {}),
                    ...(incompat.suggestion ? { suggestion: incompat.suggestion } : {}),
                    ...(incompat.logSnippet ? { logSnippet: incompat.logSnippet } : {}),
                  },
                },
              );
            }
          }
        }
        return makeOk(
          { ...res, ...(windowInfo ? { window: windowInfo } : {}) },
          { settled: true, ...(windowInfo ? { focusedWindowId: String(windowInfo.windowId) } : {}) },
        );
      }

      if (tool === 'app_window') {
        const action = String(input.action ?? 'list');
        const windowId = typeof input.windowId === 'string' ? input.windowId : undefined;
        let targetId = typeof input.targetId === 'string' ? input.targetId : undefined;
        const app = typeof input.app === 'string' ? input.app : undefined;
        const parsedPort = parseOptionalCdpPortInput(input.cdpPort);
        if (parsedPort.error) return makeFail('ACTION_BLOCKED', parsedPort.error);
        const reqCdpPort = parsedPort.port;

        if (action === 'list') {
          if (shadow) await shadow.ensureConnected().catch(() => null);
          const windows = (shadow?.windows() ?? []).map((w) => {
            const vis = computeWindowVisibility(w);
            return {
              windowId: w.key,
              appId: w.appId,
              title: w.title,
              x: w.x,
              y: w.y,
              width: w.width,
              height: w.height,
              z: w.z,
              focused: w.focused,
              maximized: w.maximized,
              minimized: w.minimized,
              offscreen: vis.offscreen,
              partiallyOffscreen: vis.partiallyOffscreen,
            };
          });
          const targets = await listCdpTargets(reqCdpPort).catch(() => []);
          const windowsText = formatCompactWindows(windows).text;
          return makeOk({ windows, windowsText, targets });
        }

        if (action === 'navigate') {
          const url = typeof input.url === 'string' ? input.url.trim() : '';
          if (!isAllowedNavigationUrl(url)) {
            return makeFail('ACTION_BLOCKED', 'URL must use http://, https://, about:, or file:///workspace/...');
          }
          if (shadow && (windowId || app)) {
            await shadow.ensureConnected().catch(() => null);
          }
          const matchedWin = windowId || app ? findMatchingWindow({ windowId, app }) : undefined;
          const cdpRoute = resolveCdpRoute(app, matchedWin, reqCdpPort);
          const effectivePort = reqCdpPort ?? cdpRoute.cdpPort;
          targetId = await resolveCdpTargetId(targetId, cdpRoute, { app, win: matchedWin });
          await focusWindowForCdpTarget(targetId, effectivePort, { windowId, app, win: matchedWin });
          const effectiveUrl = await resolveNavigationUrlForCdp(url, effectivePort, targetId);
          const cdp = await requireCdp();
          const nav = await cdp<{ errorText?: string }>(
            'Page.navigate',
            { url: effectiveUrl },
            targetId,
            effectivePort,
          );
          if (!nav.ok || nav.result?.errorText) {
            return makeFail(
              'ACTION_BLOCKED',
              nav.error ?? nav.result?.errorText ?? 'Navigation failed',
              'reobserve_first',
              'dispatched',
            );
          }
          invalidateCdpSnapshots(nav.targetId ?? targetId, effectivePort);
          invalidateVmCdpTargetsCache(effectivePort);
          const summary = await waitCdpNavigateSummary(
            nav.targetId ?? targetId,
            effectivePort,
            250,
          );
          return makeOk(
            {
              targetId: summary.targetId,
              ...(effectivePort !== undefined ? { cdpPort: effectivePort } : {}),
              url: summary.value.url,
              title: summary.value.title,
            },
            { settled: true, urlChanged: summary.value.url, titleChanged: summary.value.title },
          );
        }

        if (action === 'close') {
          let closeTargetId = targetId;
          const matchedWaylandWin =
            !closeTargetId && shadow && (windowId || app)
              ? await shadow
                  .ensureConnected()
                  .then(() => findMatchingWindow({ windowId, app }))
                  .catch(() => undefined)
              : undefined;
          if (!closeTargetId && windowId && !matchedWaylandWin) {
            const cdpRoute = resolveCdpRoute(app, undefined, reqCdpPort);
            const effectivePort = reqCdpPort ?? cdpRoute.cdpPort;
            const liveTargets = await listCdpTargets(effectivePort).catch(() => []);
            const matchedCdp = liveTargets.find((t) => t.targetId === windowId);
            if (matchedCdp) {
              closeTargetId = matchedCdp.targetId;
            }
          }
          if (closeTargetId) {
            invalidateAtspiAppsCache();
            const cdp = await requireCdp();
            const cdpRoute = resolveCdpRoute(app, undefined, reqCdpPort);
            const effectivePort = reqCdpPort ?? cdpRoute.cdpPort;
            invalidateVmCdpTargetsCache(effectivePort);
            const res = await cdp('Target.closeTarget', { targetId: closeTargetId }, undefined, effectivePort);
            if (!res.ok) return makeFail('WINDOW_NOT_FOUND', res.error ?? 'Close failed');
            invalidateCdpSnapshots(closeTargetId, effectivePort);
            invalidateVmCdpTargetsCache(effectivePort);
            return makeOk({ closed: true, targetId: closeTargetId });
          }
          if ((windowId || app) && !matchedWaylandWin) {
            return makeFail(
              'WINDOW_NOT_FOUND',
              `Window not found (${windowId ?? app})`,
            );
          }
        }

        if (
          shadow &&
          (action === 'focus' ||
            action === 'move' ||
            action === 'resize' ||
            action === 'maximize' ||
            action === 'minimize' ||
            action === 'restore' ||
            action === 'close' ||
            action === 'bounds')
        ) {
          await shadow.ensureConnected();
          if (action === 'close') {
            invalidateAtspiAppsCache();
            invalidateVmCdpTargetsCache();
          }
          const reqLayout =
            input.layout === 'maximize' ||
            input.layout === 'left' ||
            input.layout === 'right' ||
            input.layout === 'center'
              ? input.layout
              : undefined;
          const hasExplicitBoundsWrite =
            Boolean(reqLayout) ||
            typeof input.x === 'number' ||
            typeof input.y === 'number' ||
            typeof input.width === 'number' ||
            typeof input.height === 'number';
          if (action === 'bounds' && !hasExplicitBoundsWrite) {
            const win = findMatchingWindow({ windowId, app }) ?? shadow.findWindow({ windowId, app });
            if (!win) return makeFail('WINDOW_NOT_FOUND', 'Window not found');
            return makeOk({
              windowId: win.key,
              appId: win.appId,
              title: win.title,
              x: win.x,
              y: win.y,
              width: win.width,
              height: win.height,
              focused: win.focused,
            });
          }
          const resolvedActionWin =
            windowId || app ? findMatchingWindow({ windowId, app }) : undefined;
          if (action !== 'close' && action !== 'minimize') {
            hostBrowser?.markWaylandActive();
          }
          const updated = await shadow.windowAction(
            { windowId: resolvedActionWin?.key ?? windowId, app },
            action,
            {
              x: typeof input.x === 'number' ? input.x : undefined,
              y: typeof input.y === 'number' ? input.y : undefined,
              width: typeof input.width === 'number' ? input.width : undefined,
              height: typeof input.height === 'number' ? input.height : undefined,
              maximized: typeof input.maximized === 'boolean' ? input.maximized : undefined,
              ...(reqLayout ? { layout: reqLayout } : {}),
            },
          );
          const isFocusAction = action === 'focus' || action === 'restore';
          const effectiveFocused = action === 'minimize' || action === 'close' ? false : updated.focused || isFocusAction;
          return makeOk(
            {
              windowId: updated.key,
              action,
              appId: updated.appId,
              title: updated.title,
              x: updated.x,
              y: updated.y,
              width: updated.width,
              height: updated.height,
              focused: effectiveFocused,
            },
            { settled: true, ...(effectiveFocused ? { focusedWindowId: updated.key } : {}) },
          );
        }

        return makeFail('ACTION_BLOCKED', `Unsupported app_window action: ${action}`);
      }

      if (tool === 'ui_observe') {
        const currentEpoch = arbiter.getSnapshot().epoch;
        const maxNodes = typeof input.maxNodes === 'number' ? input.maxNodes : 60;
        const reqChannel = typeof input.channel === 'string' ? input.channel : 'auto';
        const reqApp = typeof input.app === 'string' ? input.app : undefined;
        const reqWindowId = typeof input.windowId === 'string' ? input.windowId : undefined;
        const reqTargetId = typeof input.targetId === 'string' ? input.targetId : undefined;
        const parsedPort = parseOptionalCdpPortInput(input.cdpPort);
        if (parsedPort.error) return makeFail('ACTION_BLOCKED', parsedPort.error);
        const reqCdpPort = parsedPort.port;
        const reqQuery = typeof input.query === 'string' ? input.query.trim() : undefined;
        const reqIncludeOffscreen =
          typeof input.includeOffscreen === 'boolean' ? input.includeOffscreen : undefined;
        const reqFormat = input.format === 'compact' ? 'compact' : 'json';
        const reqIncludeTextSample =
          typeof input.includeTextSample === 'boolean'
            ? input.includeTextSample
            : reqFormat !== 'compact';

        for (const [key, rec] of snapshots.entries()) {
          if (rec.epoch !== currentEpoch) snapshots.delete(key);
        }

        if (shadow && (reqWindowId || reqApp || reqChannel === 'atspi')) {
          await shadow.ensureConnected().catch(() => null);
        }
        let matchedWin =
          !reqWindowId &&
          !reqApp &&
          reqChannel === 'auto' &&
          shouldPreferHostBrowserSurface()
            ? undefined
            : findMatchingWindow({ windowId: reqWindowId, app: reqApp });
        const cdpRoute = resolveCdpRoute(reqApp, matchedWin, reqCdpPort);

        const useAtspi =
          reqChannel === 'atspi' ||
          (reqChannel === 'auto' &&
            !reqTargetId &&
            reqCdpPort === undefined &&
            Boolean(reqApp || matchedWin) &&
            !cdpRoute.useCdp);

        const safeGetDesktopFrameDigest = (): { commitSeq: number; hash: string } | null => {
          if (!shadow || typeof shadow.getDesktopFrameDigest !== 'function') return null;
          try {
            return shadow.getDesktopFrameDigest() ?? null;
          } catch {
            return null;
          }
        };

        const computeAtspiStaticFrameDigest = (): string | null => {
          const winTag = matchedWin
            ? `${matchedWin.key}:${matchedWin.x},${matchedWin.y},${matchedWin.width}x${matchedWin.height}:${matchedWin.title ?? ''}`
            : `${reqApp ?? 'default'}`;
          const deskDigest = safeGetDesktopFrameDigest();
          if (deskDigest && deskDigest.hash && deskDigest.commitSeq > 0) {
            return `e=${currentEpoch}|atspi|seq=${deskDigest.commitSeq}|h=${deskDigest.hash}|win=${winTag}`;
          }
          const seq = shadow && typeof shadow.getCommitSeq === 'function' ? shadow.getCommitSeq() : 0;
          if (seq > 0 && matchedWin) {
            return `e=${currentEpoch}|atspi|seq=${seq}|win=${winTag}`;
          }
          return null;
        };

        const STATIC_FRAME_CACHE_TTL_MS = 10_000;

        const computeCdpStaticFrameDigest = (targetId?: string): string | null => {
          const portTag = reqCdpPort ?? cdpRoute.cdpPort;
          if (portTag === undefined && hostBrowser?.shouldRouteDefaultCdp() && hostBrowser.isRunning()) {
            const latestShot = hostBrowser.getLatestScreencastJpeg?.(targetId);
            // Host native Chromium runs outside Wayland; ONLY trust an actively-streaming
            // screencast frame for the matching tab, and NEVER fall through to Wayland shadow digest!
            if (
              latestShot &&
              latestShot.live === true &&
              latestShot.buffer.length > 0 &&
              typeof latestShot.seq === 'number' &&
              latestShot.seq > 0 &&
              (!targetId || !latestShot.targetId || latestShot.targetId === targetId)
            ) {
              const frameSha1 = createHash('sha1').update(latestShot.buffer).digest('hex');
              const frameTarget = latestShot.targetId ?? targetId ?? 'default';
              return `e=${currentEpoch}|hb|t=${frameTarget}|seq=${latestShot.seq}|h=${frameSha1}`;
            }
            return null;
          }
          const deskDigest = safeGetDesktopFrameDigest();
          if (deskDigest && deskDigest.hash && deskDigest.commitSeq > 0) {
            return `e=${currentEpoch}|wl|p=${portTag ?? 'pipe'}|t=${targetId ?? 'default'}|seq=${deskDigest.commitSeq}|h=${deskDigest.hash}`;
          }
          return null;
        };

        const tryReadCachedStaticObserve = (
          cacheScopeKey: string,
          digest: string | null,
        ): Record<string, unknown> | null => {
          if (!digest) return null;
          const peeked = peekStaticFrame(cacheScopeKey, digest, STATIC_FRAME_CACHE_TTL_MS);
          if (!peeked) return null;
          try {
            const parsed = JSON.parse(peeked.payload) as Record<string, unknown>;
            const cachedSnapId = typeof parsed?.snapshotId === 'string' ? parsed.snapshotId : '';
            const snapRec = cachedSnapId ? snapshots.get(cachedSnapId) : undefined;
            if (!snapRec || snapRec.epoch !== currentEpoch) {
              invalidateStaticFrames(cacheScopeKey);
              return null;
            }
            const hit = getOrRecordStaticFrame(
              cacheScopeKey,
              digest,
              () => peeked.payload,
              { captureId: snapRec.captureId, maxAgeMs: STATIC_FRAME_CACHE_TTL_MS },
            );
            if (!hit.hit) return null;
            return { ...parsed, staticFrameCacheHit: true };
          } catch {
            invalidateStaticFrames(cacheScopeKey);
            return null;
          }
        };

        const observeVariantTag = `f=${reqFormat}|q=${reqQuery ?? ''}|m=${Math.round(maxNodes)}|off=${reqIncludeOffscreen ? 1 : 0}`;

        const runAtspiObserve = async () => {
          hostBrowser?.markWaylandActive();
          if (!vm?.atspiObserve) {
            return makeFail('SEMANTIC_UNAVAILABLE', 'AT-SPI bridge is not configured');
          }
          if (matchedWin && shadow) {
            const currentFocused = shadow.windows().find((w) => w.focused);
            const sameAppChildFocused =
              currentFocused &&
              currentFocused.conn === matchedWin.conn &&
              currentFocused.key !== matchedWin.key;
            // Avoid stealing focus from an already-focused window or an active child dialog/popup of the same app
            if (!matchedWin.focused && !sameAppChildFocused) {
              const focusedWin = await shadow
                .windowAction({ windowId: matchedWin.key }, 'focus')
                .catch(() => null);
              // Re-read post-focus window bounds after arrangeStrip centers the window onto 1280x800
              matchedWin =
                shadow.findWindow({ windowId: matchedWin.key }) ?? focusedWin ?? matchedWin;
            }
          }

          const preAtspiScopeKey = matchedWin?.key
            ? `atspi:${matchedWin.key}`
            : `atspi:${reqApp ?? 'default'}:${matchedWin?.title || 'main'}`;
          const preAtspiCacheKey = `${preAtspiScopeKey}|${observeVariantTag}`;
          const atspiStaticDigest = computeAtspiStaticFrameDigest();
          const cachedAtspi = tryReadCachedStaticObserve(preAtspiCacheKey, atspiStaticDigest);
          if (cachedAtspi) {
            return makeOk(cachedAtspi);
          }

          const res = await vm.atspiObserve({
            app: reqApp ?? matchedWin?.appId,
            windowTitle: matchedWin?.title || undefined,
            maxNodes: Math.round(maxNodes),
            ...(reqQuery ? { query: reqQuery } : {}),
            ...(reqIncludeOffscreen ? { includeOffscreen: true } : {}),
          });
          if (!res.ok) {
            return makeFail('SEMANTIC_UNAVAILABLE', res.error ?? 'AT-SPI observe failed');
          }

          const snapId = nextSnapshotId();
          const nodeMap = new Map<string, ObservedNodeRecord>();
          const origin = resolveAtspiWindowOrigin(matchedWin, res.windowBounds);
          const winOriginX = origin.x;
          const winOriginY = origin.y;

          const sensitiveRects: RedactRect[] = [];
          const nodes: ObservedNodeRecord[] = res.nodes.map((raw, idx) => {
            const nodeId = `n${idx + 1}`;
            const nodeRef = formatNodeRef(currentEpoch, snapId, nodeId);
            const rel = raw.bounds;
            // GTK4/Wayland AT-SPI2 reports INT32_MIN (-2147483648) for widgets without mapped screen/window extents.
            const hasValidBounds = Boolean(
              rel &&
                Number.isFinite(rel.x) &&
                Number.isFinite(rel.y) &&
                rel.x > -1_000_000 &&
                rel.y > -1_000_000 &&
                rel.width > 0 &&
                rel.height > 0,
            );
            // Fuse AT-SPI window-relative rect with post-focus Shadow Compositor window origin when valid
            const gx = hasValidBounds ? Math.round(winOriginX + rel!.x + rel!.width / 2) : undefined;
            const gy = hasValidBounds ? Math.round(winOriginY + rel!.y + rel!.height / 2) : undefined;
            const hasNativeAction = Array.isArray(raw.actions) && raw.actions.length > 0;
            const rawStates = Array.isArray(raw.states) ? raw.states : [];
            const stateAllowsViewport =
              rawStates.length === 0 || rawStates.includes('showing') || rawStates.includes('visible');
            const isSensitive = isSensitiveFieldMeta({
              role: raw.role,
              name: raw.name,
            });
            if (isSensitive && hasValidBounds) {
              sensitiveRects.push({
                x: Math.round(winOriginX + rel!.x),
                y: Math.round(winOriginY + rel!.y),
                width: Math.round(rel!.width),
                height: Math.round(rel!.height),
              });
            }
            const item: ObservedNodeRecord = {
              ref: nodeRef,
              channel: 'atspi',
              role: raw.role,
              name: raw.name,
              text: isSensitive ? REDACTED_VALUE : raw.text,
              ...(isSensitive
                ? { value: REDACTED_VALUE, redacted: true }
                : raw.value !== undefined && raw.value !== null
                  ? { value: String(raw.value) }
                  : {}),
              actions: raw.actions,
              atspiPath: raw.path,
              windowKey: matchedWin?.key,
              inViewport: hasValidBounds
                ? gx! >= 0 && gy! >= 0 && gx! <= 1280 && gy! <= 800
                : hasNativeAction && stateAllowsViewport,
              ...(hasValidBounds
                ? {
                    x: gx,
                    y: gy,
                    width: rel!.width,
                    height: rel!.height,
                  }
                : {}),
            };
            nodeMap.set(nodeId, item);
            return item;
          });
          if (matchedWin?.key) {
            recordWindowSensitiveRects(matchedWin.key, currentEpoch, sensitiveRects);
          }

          const atspiScopeKey = matchedWin?.key
            ? `atspi:${matchedWin.key}`
            : `atspi:${res.appName ?? reqApp ?? 'default'}:${res.windowTitle || 'main'}`;
          invalidateScopeSnapshots(atspiScopeKey);
          if (preAtspiScopeKey !== atspiScopeKey) {
            invalidateStaticFrames(preAtspiScopeKey);
          }
          const atspiCaptureId = recordSnapshot(snapId, {
            epoch: currentEpoch,
            channel: 'atspi',
            scopeKey: atspiScopeKey,
            windowKey: matchedWin?.key,
            appName: res.appName,
            nodes: nodeMap,
          });

          const filteredAtspiRaw = filterObservedNodes(nodes, reqQuery, reqIncludeOffscreen);
          const atspiWindowTitle = res.windowTitle || matchedWin?.title || '';
          const atspiMetaFields = {
            ...(typeof res.offscreenSkipped === 'number' && res.offscreenSkipped > 0
              ? { offscreenSkipped: res.offscreenSkipped }
              : {}),
            ...(res.modalBlocking ? { modalBlocking: true, ...(res.modalTitle ? { modalTitle: res.modalTitle } : {}) } : {}),
            ...(reqQuery ? { query: reqQuery } : {}),
          };
          const postAtspiStaticDigest = computeAtspiStaticFrameDigest();
          const recordAtspiStaticResult = (payload: Record<string, unknown>): void => {
            if (!atspiStaticDigest || postAtspiStaticDigest !== atspiStaticDigest) return;
            const serialized = JSON.stringify(payload);
            const cacheOpts = { captureId: atspiCaptureId, maxAgeMs: STATIC_FRAME_CACHE_TTL_MS };
            getOrRecordStaticFrame(`${atspiScopeKey}|${observeVariantTag}`, postAtspiStaticDigest, () => serialized, cacheOpts);
            if (preAtspiScopeKey !== atspiScopeKey) {
              getOrRecordStaticFrame(preAtspiCacheKey, postAtspiStaticDigest, () => serialized, cacheOpts);
            }
          };
          if (reqFormat === 'compact') {
            const snapshotText = formatCompactObserveSnapshot(
              {
                snapshotId: snapId,
                channel: 'atspi',
                coordinateSpace: 'desktop',
                appName: res.appName,
                windowId: matchedWin?.key ?? null,
                title: atspiWindowTitle,
                totalNodes: nodes.length,
                query: reqQuery,
                complete: res.complete,
                truncatedReasons: res.truncatedReasons,
                offscreenSkipped: res.offscreenSkipped,
                modalBlocking: res.modalBlocking,
                modalTitle: res.modalTitle,
              },
              filteredAtspiRaw.map((n) => ({
                ...n,
                actions: filterAtspiActions(n.actions),
              })),
            );
            const compactResult = {
              channel: 'atspi',
              coordinateSpace: 'desktop',
              bboxAnchor: 'center',
              windowOrigin: { x: winOriginX, y: winOriginY },
              snapshotId: snapId,
              capture_id: atspiCaptureId,
              appName: res.appName,
              windowTitle: atspiWindowTitle,
              windowId: matchedWin?.key ?? null,
              totalNodes: nodes.length,
              matchedNodes: filteredAtspiRaw.length,
              ...(typeof res.complete === 'boolean' ? { complete: res.complete } : {}),
              ...(typeof res.truncated === 'boolean' ? { truncated: res.truncated } : {}),
              ...(Array.isArray(res.truncatedReasons) && res.truncatedReasons.length > 0
                ? { truncatedReasons: res.truncatedReasons }
                : {}),
              ...atspiMetaFields,
              format: 'compact',
              snapshotText,
            };
            recordAtspiStaticResult(compactResult);
            return makeOk(compactResult);
          }

          const filteredAtspiNodes = filteredAtspiRaw.map(compactObservedNode);

          const jsonAtspiResult = {
            channel: 'atspi',
            coordinateSpace: 'desktop',
            bboxAnchor: 'center',
            windowOrigin: { x: winOriginX, y: winOriginY },
            snapshotId: snapId,
            capture_id: atspiCaptureId,
            appName: res.appName,
            windowTitle: atspiWindowTitle,
            windowId: matchedWin?.key ?? null,
            totalNodes: nodes.length,
            ...atspiMetaFields,
            nodes: filteredAtspiNodes,
          };
          recordAtspiStaticResult(jsonAtspiResult);
          return makeOk(jsonAtspiResult);
        };

        if (useAtspi) {
          return await runAtspiObserve();
        }

        // Default T1: Chromium / WebApp / Multi-port Electron CDP semantic observation
        const effectiveCdpPort = reqCdpPort ?? cdpRoute.cdpPort;
        // Read-only `ui_observe` must NEVER cold-launch Host Chrome on a clean empty desktop.
        if (
          effectiveCdpPort === undefined &&
          !matchedWin &&
          hostBrowser?.shouldRouteDefaultCdp() &&
          !hostBrowser.isRunning()
        ) {
          const vmTargets = canProbeVmCdpTargets()
            ? await getCachedVmCdpTargets().catch(() => [])
            : [];
          if (vmTargets.length === 0) {
            return makeFail(
              'SEMANTIC_UNAVAILABLE',
              'No browser tab or desktop window is open. Open a URL or app first.',
            );
          }
        }
        let effectiveTargetId: string | undefined;
        let evaluated!: {
          targetId?: string | null;
          value: {
            url: string;
            title: string;
            textSample?: string;
            viewport: { width: number; height: number };
            nodes: Array<{
              tag: string;
              role: string;
              name: string;
              text: string;
              href?: string;
              value?: string;
              inputType?: string;
              attrName?: string;
              checked?: boolean;
              selected?: boolean;
              disabled?: boolean;
              inViewport?: boolean;
              x: number;
              y: number;
              width: number;
              height: number;
            }>;
          };
        };

        const preResolvedTargetId =
          reqTargetId ??
          (effectiveCdpPort === undefined && hostBrowser?.shouldRouteDefaultCdp() && hostBrowser.isRunning()
            ? hostBrowser.getActiveTabId?.() ?? undefined
            : undefined);
        const preCdpScopeKey = `cdp:${effectiveCdpPort ?? 'pipe'}:${preResolvedTargetId ?? 'default'}`;
        const preCdpCacheKey = `${preCdpScopeKey}|${observeVariantTag}`;
        const preCdpStaticDigest = computeCdpStaticFrameDigest(preResolvedTargetId);
        const cachedCdp = tryReadCachedStaticObserve(preCdpCacheKey, preCdpStaticDigest);
        if (cachedCdp) {
          return makeOk(cachedCdp);
        }

        const snapId = nextSnapshotId();
        const maxCdpAttempts = effectiveCdpPort !== undefined ? 4 : 1;
        let lastCdpErr: unknown;
        let preEvalCdpDigest: string | null = preCdpStaticDigest;
        for (let attempt = 0; attempt < maxCdpAttempts; attempt += 1) {
          try {
            effectiveTargetId = await resolveCdpTargetId(reqTargetId, cdpRoute, {
              app: reqApp,
              win: matchedWin,
            });
            if (effectiveTargetId && effectiveTargetId !== preResolvedTargetId) {
              const resolvedDigest = computeCdpStaticFrameDigest(effectiveTargetId);
              const resolvedHit = tryReadCachedStaticObserve(
                `cdp:${effectiveCdpPort ?? 'pipe'}:${effectiveTargetId}|${observeVariantTag}`,
                resolvedDigest,
              );
              if (resolvedHit) {
                return makeOk(resolvedHit);
              }
              preEvalCdpDigest = resolvedDigest;
            } else {
              preEvalCdpDigest = computeCdpStaticFrameDigest(effectiveTargetId ?? preResolvedTargetId);
            }
            evaluated = await evalPageHelper(
              OBSERVE_HELPER_KEY,
              OBSERVE_EXPRESSION,
              [snapId, Math.round(maxNodes), reqQuery ?? '', reqIncludeTextSample],
              effectiveTargetId,
              effectiveCdpPort,
            );
            lastCdpErr = undefined;
            break;
          } catch (cdpErr) {
            lastCdpErr = cdpErr;
            const msg = cdpErr instanceof Error ? cdpErr.message : String(cdpErr);
            const isConnRefused = /connection refused|econnrefused/i.test(msg);
            if (isConnRefused && attempt < maxCdpAttempts - 1) {
              await new Promise((r) => setTimeout(r, 350));
              continue;
            }
            break;
          }
        }
        if (lastCdpErr !== undefined) {
          // Graceful degradation: if an Electron app's CDP port isn't ready yet (e.g. cold-start or native GTK dialog)
          // and caller used channel="auto", fall back to AT-SPI2 instead of failing with Connection refused.
          if (reqChannel === 'auto' && effectiveCdpPort !== undefined && vm?.atspiObserve) {
            return await runAtspiObserve();
          }
          throw lastCdpErr;
        }

        const resolvedTargetId = evaluated.targetId ?? effectiveTargetId;
        const cdpScopeKey = `cdp:${effectiveCdpPort ?? 'pipe'}:${resolvedTargetId ?? 'default'}`;
        invalidateScopeSnapshots(cdpScopeKey);

        const nodeMap = new Map<string, ObservedNodeRecord>();
        const cdpSensitiveDesktopRects: RedactRect[] = [];
        const nodes: ObservedNodeRecord[] = evaluated.value.nodes.map((raw, idx) => {
          const nodeId = `n${idx + 1}`;
          const nodeRef = formatNodeRef(currentEpoch, snapId, nodeId);
          const isSensitive =
            Boolean((raw as { redacted?: boolean }).redacted) ||
            isSensitiveFieldMeta({
              tag: raw.tag,
              role: raw.role,
              inputType: raw.inputType,
              name: raw.name,
              attrName: raw.attrName,
            });
          if (isSensitive && matchedWin && raw.width > 0 && raw.height > 0) {
            cdpSensitiveDesktopRects.push({
              x: Math.round(matchedWin.x + raw.x - raw.width / 2),
              y: Math.round(matchedWin.y + raw.y - raw.height / 2),
              width: Math.round(raw.width),
              height: Math.round(raw.height),
            });
          }
          const item: ObservedNodeRecord = {
            ref: nodeRef,
            channel: 'cdp',
            ...raw,
            ...(isSensitive
              ? {
                  text: '',
                  value: raw.value || raw.inputType === 'password' ? REDACTED_VALUE : undefined,
                  redacted: true,
                }
              : {}),
          };
          nodeMap.set(nodeId, item);
          return item;
        });
        if (matchedWin?.key) {
          recordWindowSensitiveRects(matchedWin.key, currentEpoch, cdpSensitiveDesktopRects);
        }

        const cdpCaptureId = recordSnapshot(snapId, {
          epoch: currentEpoch,
          channel: 'cdp',
          scopeKey: cdpScopeKey,
          targetId: resolvedTargetId,
          ...(effectiveCdpPort !== undefined ? { cdpPort: effectiveCdpPort } : {}),
          windowKey: matchedWin?.key,
          nodes: nodeMap,
        });

        const effectiveTitle =
          evaluated.value.title || matchedWin?.title || evaluated.value.url || '';

        const cdpStaticDigest = computeCdpStaticFrameDigest(resolvedTargetId);
        const recordCdpStaticResult = (payload: Record<string, unknown>): void => {
          if (!cdpStaticDigest || !preEvalCdpDigest || cdpStaticDigest !== preEvalCdpDigest) return;
          const serialized = JSON.stringify(payload);
          const cacheOpts = { captureId: cdpCaptureId, maxAgeMs: STATIC_FRAME_CACHE_TTL_MS };
          getOrRecordStaticFrame(`${cdpScopeKey}|${observeVariantTag}`, cdpStaticDigest, () => serialized, cacheOpts);
          if (preCdpScopeKey !== cdpScopeKey) {
            getOrRecordStaticFrame(preCdpCacheKey, cdpStaticDigest, () => serialized, cacheOpts);
          }
        };

        const filteredCdpRaw = filterObservedNodes(nodes, reqQuery, reqIncludeOffscreen);
        if (reqFormat === 'compact') {
          const snapshotText = formatCompactObserveSnapshot(
            {
              snapshotId: snapId,
              channel: 'cdp',
              coordinateSpace: 'viewport',
              title: effectiveTitle,
              url: evaluated.value.url,
              totalNodes: nodes.length,
              query: reqQuery,
            },
            filteredCdpRaw,
          );
          const compactCdpResult = {
            channel: 'cdp',
            coordinateSpace: 'viewport',
            bboxAnchor: 'center',
            targetId: resolvedTargetId ?? null,
            ...(effectiveCdpPort !== undefined ? { cdpPort: effectiveCdpPort } : {}),
            snapshotId: snapId,
            capture_id: cdpCaptureId,
            url: evaluated.value.url,
            title: effectiveTitle,
            viewport: evaluated.value.viewport,
            totalNodes: nodes.length,
            matchedNodes: filteredCdpRaw.length,
            ...(reqQuery ? { query: reqQuery } : {}),
            format: 'compact',
            snapshotText,
          };
          recordCdpStaticResult(compactCdpResult);
          return makeOk(compactCdpResult);
        }

        const safeTextSample =
          reqIncludeTextSample && evaluated.value.textSample
            ? redactSecretText(evaluated.value.textSample)
            : undefined;
        const filteredCdpNodes = filteredCdpRaw.map(compactObservedNode);

        const jsonCdpResult = {
          channel: 'cdp',
          coordinateSpace: 'viewport',
          bboxAnchor: 'center',
          targetId: resolvedTargetId ?? null,
          ...(effectiveCdpPort !== undefined ? { cdpPort: effectiveCdpPort } : {}),
          snapshotId: snapId,
          capture_id: cdpCaptureId,
          url: evaluated.value.url,
          title: effectiveTitle,
          ...(safeTextSample ? { textSample: safeTextSample } : {}),
          viewport: evaluated.value.viewport,
          totalNodes: nodes.length,
          ...(reqQuery ? { query: reqQuery } : {}),
          nodes: filteredCdpNodes,
        };
        recordCdpStaticResult(jsonCdpResult);
        return makeOk(jsonCdpResult);
      }

      if (tool === 'ui_act') {
        const action = String(input.action ?? '');
        const reqChannel = typeof input.channel === 'string' ? input.channel : 'auto';
        const reqApp = typeof input.app === 'string' ? input.app : undefined;
        const reqWindowId = typeof input.windowId === 'string' ? input.windowId : undefined;
        const parsedPort = parseOptionalCdpPortInput(input.cdpPort);
        if (parsedPort.error) return makeFail('ACTION_BLOCKED', parsedPort.error);
        const reqCdpPort = parsedPort.port;
        let targetId = typeof input.targetId === 'string' ? input.targetId : undefined;
        let cdpPort: number | undefined = reqCdpPort;

        let effectiveRef = ref;
        const rawElementToken =
          typeof input.element_token === 'string'
            ? input.element_token
            : typeof input.elementToken === 'string'
              ? input.elementToken
              : undefined;
        const reqCaptureId =
          typeof input.capture_id === 'string'
            ? input.capture_id
            : typeof input.captureId === 'string'
              ? input.captureId
              : undefined;
        if (rawElementToken !== undefined) {
          const tokenCheck = validateElementToken(rawElementToken, {
            consume: true,
            ...(reqCaptureId ? { requireCaptureId: reqCaptureId } : {}),
          });
          if (!tokenCheck.ok) {
            return makeFail('STALE_REF', tokenCheck.reason, 'reobserve_first', 'not_delivered', {
              details: {
                reasonCode: tokenCheck.code,
                invalidated_snapshot_ids: tokenCheck.invalidated_snapshot_ids,
              },
            });
          }
          effectiveRef =
            tokenCheck.node.ref ||
            formatNodeRef(arbiter.getSnapshot().epoch, tokenCheck.snapshotId, tokenCheck.ref);
        }
        const reqQuery = typeof input.query === 'string' ? input.query.trim() : '';
        if (
          effectiveRef === undefined &&
          reqQuery &&
          (action === 'click' || action === 'dblclick' || action === 'fill' || action === 'hover')
        ) {
          const obsRes = await executeToolInner(
            'ui_observe',
            {
              ...(reqApp ? { app: reqApp } : {}),
              ...(reqWindowId ? { windowId: reqWindowId } : {}),
              ...(targetId ? { targetId } : {}),
              ...(reqCdpPort !== undefined ? { cdpPort: reqCdpPort } : {}),
              ...(reqChannel === 'cdp' || reqChannel === 'atspi' ? { channel: reqChannel } : {}),
              query: reqQuery,
              maxNodes: 20,
              includeTextSample: false,
            },
            hooks,
          );
          if (!obsRes.ok || !obsRes.data || typeof obsRes.data !== 'object') {
            return makeFail(
              'SEMANTIC_UNAVAILABLE',
              `Direct query "${reqQuery}" failed to observe target: ${obsRes.error?.message ?? 'no semantic tree'}`,
              'reobserve_first',
            );
          }
          const obsNodes = Array.isArray((obsRes.data as { nodes?: unknown[] }).nodes)
            ? ((obsRes.data as { nodes: Array<{ ref?: string; name?: string; text?: string; inViewport?: boolean }> }).nodes)
            : [];
          if (obsNodes.length === 0) {
            return makeFail(
              'SEMANTIC_UNAVAILABLE',
              `No semantic control matched query "${reqQuery}". Call ui_observe without query or use coordinates.`,
              'reobserve_first',
            );
          }
          const needleLower = reqQuery.toLowerCase();
          const picked =
            obsNodes.find(
              (n) =>
                (n.name?.trim().toLowerCase() === needleLower ||
                  n.text?.trim().toLowerCase() === needleLower) &&
                n.inViewport !== false,
            ) ??
            obsNodes.find((n) => n.inViewport !== false) ??
            obsNodes[0];
          if (!picked?.ref) {
            return makeFail(
              'SEMANTIC_UNAVAILABLE',
              `Matched node for "${reqQuery}" has no ref.`,
              'reobserve_first',
            );
          }
          effectiveRef = picked.ref;
        }

        let cx = typeof input.x === 'number' ? input.x : undefined;
        let cy = typeof input.y === 'number' ? input.y : undefined;
        const allowVisualSnap = input.snapToSemantic !== false;
        let visualGroundedTarget:
          | {
              source: 'snapshot' | 'live_dom';
              ref?: string;
              role: string;
              name?: string;
              snapped: boolean;
              from: { x: number; y: number };
              to: { x: number; y: number };
            }
          | undefined;
        let resolvedNode: ObservedNodeRecord | undefined;
        let snapRecord: SnapshotRecord | undefined;
        let atspiDegraded = false;
        let highlightEmitted = false;
        const emitActHighlight = (opts?: {
          kindOverride?: ActivityHighlightKind;
          windowKey?: string;
          offsetX?: number;
          offsetY?: number;
          fallbackCenter?: { x: number; y: number };
          labelOverride?: string;
        }) => {
          const baseX = cx ?? opts?.fallbackCenter?.x;
          const baseY = cy ?? opts?.fallbackCenter?.y;
          if (highlightEmitted || baseX === undefined || baseY === undefined) return;
          highlightEmitted = true;
          const hx = baseX + (opts?.offsetX ?? 0);
          const hy = baseY + (opts?.offsetY ?? 0);
          const hw = resolvedNode?.width && resolvedNode.width > 8 ? resolvedNode.width : 44;
          const hh = resolvedNode?.height && resolvedNode.height > 8 ? resolvedNode.height : 32;
          const rawNodeName = resolvedNode?.name?.trim().slice(0, 48);
          const nodeName = rawNodeName
            ? rawNodeName.replace(/^(?:[A-Z]\s+or\s+[A-Z]|[A-Z]\s*\/\s*[A-Z])\s+(?=[A-Z])/i, '').trim() ||
              rawNodeName
            : undefined;
          const scrollDeltaY =
            action === 'scroll'
              ? typeof input.deltaY === 'number'
                ? Math.round(input.deltaY)
                : 320
              : undefined;
          const pressKeyLabel =
            action === 'press' && typeof input.key === 'string' && input.key.trim()
              ? input.key.trim().slice(0, 24)
              : undefined;
          const derivedLabel =
            opts?.labelOverride ||
            (nodeName
              ? action === 'fill' || action === 'type'
                ? `Typing into ${nodeName}`
                : action === 'hover'
                  ? `Hovering ${nodeName}`
                  : `Clicking ${nodeName}`
              : action === 'scroll'
                ? (scrollDeltaY !== undefined && scrollDeltaY < 0 ? 'Scrolling up' : 'Scrolling down')
                : pressKeyLabel
                  ? `Pressing ${pressKeyLabel}`
                  : action === 'fill' || action === 'type'
                    ? 'Typing text'
                    : undefined);
          const derivedKind: ActivityHighlightKind =
            opts?.kindOverride ??
            (action === 'scroll'
              ? 'scroll'
              : action === 'fill' || action === 'type'
                ? 'type'
                : action === 'hover'
                  ? 'move'
                  : action === 'click' || action === 'dblclick'
                    ? resolvedNode && resolvedNode.width && resolvedNode.width > 8
                      ? 'element'
                      : 'click'
                    : 'element');
          const refChip =
            (effectiveRef || resolvedNode?.ref || '').trim() || undefined;
          hooks?.onHighlight?.({
            x: Math.max(0, Math.round(hx - hw / 2)),
            y: Math.max(0, Math.round(hy - hh / 2)),
            width: Math.round(hw),
            height: Math.round(hh),
            ...(opts?.windowKey ? { windowKey: opts.windowKey } : {}),
            kind: derivedKind,
            to: { x: Math.round(hx), y: Math.round(hy) },
            ...(derivedLabel ? { label: derivedLabel } : {}),
            ...(refChip ? { refLabel: refChip } : {}),
            ...(scrollDeltaY !== undefined ? { deltaY: scrollDeltaY } : {}),
            ...(pressKeyLabel ? { keyLabel: pressKeyLabel } : {}),
          });
        };

        let scrolledRefMeta:
          | {
              url?: string;
              title?: string;
              viewport?: { width: number; height: number };
              isCombobox?: boolean;
              hitProtected?: boolean;
            }
          | undefined;

        if (effectiveRef !== undefined) {
          const parsed = parseNodeRef(effectiveRef);
          snapRecord = parsed ? snapshots.get(parsed.snapId) : undefined;
          const currentEpoch = arbiter.getSnapshot().epoch;
          if (!parsed || !snapRecord || snapRecord.epoch !== currentEpoch) {
            const invalidated = getInvalidatedSnapshotIds();
            return makeFail(
              'STALE_REF',
              `Snapshot ref is missing or expired: ${effectiveRef}`,
              'reobserve_first',
              'not_delivered',
              invalidated.length > 0 ? { details: { invalidated_snapshot_ids: invalidated } } : undefined,
            );
          }
          const latestForScope = latestSnapByScope.get(snapRecord.scopeKey);
          if (latestForScope && latestForScope !== parsed.snapId) {
            const invalidated = getInvalidatedSnapshotIds();
            return makeFail(
              'STALE_REF',
              `Snapshot ref ${effectiveRef} was superseded by ${latestForScope}; call ui_observe again.`,
              'reobserve_first',
              'not_delivered',
              invalidated.length > 0 ? { details: { invalidated_snapshot_ids: invalidated } } : undefined,
            );
          }
          resolvedNode = snapRecord.nodes.get(parsed.nodeId);
          if (!resolvedNode) {
            return makeFail(
              'STALE_REF',
              `Node ${parsed.nodeId} no longer exists in snapshot ${parsed.snapId}`,
              'reobserve_first',
            );
          }
          cx = resolvedNode.x;
          cy = resolvedNode.y;
          targetId = targetId ?? snapRecord.targetId;
          cdpPort = cdpPort ?? snapRecord.cdpPort;

          // Throttle rapid repeat clicks on GTK AT-SPI controls per frozen V1 rule (>= 260ms)
          if (action === 'click' && resolvedNode.channel === 'atspi') {
            const last = lastClickAtByRef.get(effectiveRef) ?? 0;
            const gap = Date.now() - last;
            if (gap < 260) {
              await new Promise((r) => setTimeout(r, 260 - gap));
            }
            recordLastClickAt(effectiveRef, Date.now());
          }

          if (resolvedNode.channel === 'atspi' && reqChannel !== 'compositor') {
            emitActHighlight({
              kindOverride: action === 'hover' ? 'move' : action === 'click' ? 'click' : 'element',
              windowKey: resolvedNode.windowKey ?? snapRecord?.windowKey,
            });
            const atspiPath = resolvedNode.atspiPath;
            let atspiErr: string | undefined;
            // On GTK3/Wayland, AT-SPI grab_focus does NOT open hover submenus or trigger hover tooltips;
            // prefer real Wayland compositor pointer hover whenever valid desktop coordinates exist.
            if (action === 'hover' && shadow && cx !== undefined && cy !== undefined) {
              if (cx >= 4) {
                await shadow.pointerAction({ action: 'move', x: cx - 4, y: cy });
                await new Promise((r) => setTimeout(r, 20));
              }
              await shadow.pointerAction({ action: 'move', x: cx, y: cy });
                return makeOk(
                  {
                    action,
                    channel: 'compositor',
                    ref: effectiveRef,
                    ...(reqQuery ? { matchedQuery: reqQuery } : {}),
                    x: cx,
                    y: cy,
                    targetLabel: resolvedNode.name,
                  },
                  { settled: true },
                );
            }
            const failIfAtspiStale = (res: { stale?: boolean; error?: string }) =>
              res.stale
                ? makeFail(
                    'STALE_REF',
                    res.error ?? `Referenced AT-SPI element ${effectiveRef} changed or vanished; call ui_observe again.`,
                    'reobserve_first',
                  )
                : null;
            if ((action === 'click' || action === 'hover') && atspiPath && vm?.atspiAct) {
              const atspiWindowsBefore = shadow ? shadow.windows() : [];
              const atspiCommitSeqBefore = shadow?.getCommitSeq?.();
              const res = await vm.atspiAct({
                path: atspiPath,
                action: action === 'hover' ? 'focus' : 'click',
                ...(resolvedNode.role ? { expectedRole: resolvedNode.role } : {}),
                ...(resolvedNode.name ? { expectedName: resolvedNode.name } : {}),
              });
              if (res.ok) {
                const normalizedAtspiRole = resolvedNode.role?.trim().toLowerCase() ?? '';
                const atspiWaitMs = IN_WINDOW_CONTROL_ROLES.has(normalizedAtspiRole) ? 0 : 120;
                const atspiWindowDelta =
                  shadow && action === 'click'
                    ? await waitForWindowDelta(atspiWindowsBefore, atspiWaitMs, atspiCommitSeqBefore)
                    : undefined;
                return makeOk(
                  {
                    action,
                    channel: 'atspi',
                    ref: effectiveRef,
                    ...(reqQuery ? { matchedQuery: reqQuery } : {}),
                    method: res.method ?? 'atspi_do_action',
                    ...(res.actionName ? { actionUsed: res.actionName } : {}),
                    targetLabel: resolvedNode.name,
                    ...(atspiWindowDelta ? { windowDelta: atspiWindowDelta } : {}),
                  },
                  { settled: true },
                );
              }
              const staleFail = failIfAtspiStale(res);
              if (staleFail) return staleFail;
              atspiErr = res.error;
            } else if (action === 'fill' && atspiPath && vm?.atspiAct) {
              const text = typeof input.text === 'string' ? input.text : '';
              const res = await vm.atspiAct({
                path: atspiPath,
                action: 'set_text',
                text,
                ...(resolvedNode.role ? { expectedRole: resolvedNode.role } : {}),
                ...(resolvedNode.name ? { expectedName: resolvedNode.name } : {}),
              });
              if (res.ok) {
                if ((input.submit || input.pressEnter || input.press_enter) && shadow) {
                  await shadow.pointerAction({ action: 'key', key: 'Enter' }).catch(() => null);
                }
                return makeOk(
                  {
                    action,
                    channel: 'atspi',
                    ref: effectiveRef,
                    ...(reqQuery ? { matchedQuery: reqQuery } : {}),
                    method: res.method ?? 'atspi_editable_text',
                    actionUsed: res.actionName ?? 'set_text_contents',
                    ...(res.value !== undefined ? { value: res.value } : {}),
                    targetLabel: resolvedNode.name,
                  },
                  { settled: true },
                );
              }
              const staleFail = failIfAtspiStale(res);
              if (staleFail) return staleFail;
              atspiErr = res.error;
            }
            if (reqChannel === 'atspi') {
              return makeFail(
                'SEMANTIC_UNAVAILABLE',
                atspiErr ??
                  `AT-SPI does not expose ${action} on this node (${resolvedNode.role}); retry with channel="auto" or channel="compositor".`,
                'reobserve_first',
              );
            }
            atspiDegraded = true;
          }

          if (
            (action === 'fill' || action === 'type') &&
            isProtectedSecretControlNode(resolvedNode).protected
          ) {
            return makeFail(
              'ACTION_BLOCKED',
              'Password and payment card fields are physically protected from AI input. Call human_takeover so the user can enter credentials directly.',
            );
          }
          if (
            (action === 'click' || action === 'dblclick') &&
            input.confirm !== true &&
            resolvedNode.name
          ) {
            const commitment = classifyIrreversibleControlCommitment(resolvedNode.name);
            if (commitment) {
              return makeFail(
                'ACTION_BLOCKED',
                `Control "${redactSecretText(resolvedNode.name).slice(0, 120)}" is an irreversible commitment (${commitment.consequence}). Ask the user for explicit confirmation first, then retry ui_act with confirm: true.`,
              );
            }
          }

          if (
            resolvedNode.channel === 'cdp' &&
            (action === 'click' || action === 'dblclick' || action === 'hover' || action === 'fill')
          ) {
            const scrolled = await evalPageHelper<{
              x?: number;
              y?: number;
              inViewport?: boolean;
              hitMatches?: boolean;
              viewport?: { width: number; height: number };
              mismatch?: boolean;
              expectedRole?: string;
              actualRole?: string;
              expectedName?: string;
              actualName?: string;
              isCombobox?: boolean;
              hitProtected?: boolean;
              url?: string;
              title?: string;
            } | null>(
              SCROLL_REF_INTO_VIEW_HELPER_KEY,
              SCROLL_REF_INTO_VIEW_EXPRESSION,
              [parsed.snapId, parsed.nodeId, resolvedNode.role || '', resolvedNode.name || ''],
              targetId,
              cdpPort,
            ).catch(() => null);
            if (scrolled && scrolled.value === null) {
              return makeFail(
                'STALE_REF',
                `Referenced DOM element ${effectiveRef} is detached or no longer exists; call ui_observe again.`,
                'reobserve_first',
              );
            }
            if (scrolled?.value?.mismatch) {
              const detail = scrolled.value.actualName
                ? `label changed from "${scrolled.value.expectedName}" to "${scrolled.value.actualName}"`
                : `role changed from "${scrolled.value.expectedRole}" to "${scrolled.value.actualRole}"`;
              return makeFail(
                'STALE_REF',
                `Referenced DOM element ${effectiveRef} changed since last observe (${detail}); call ui_observe again.`,
                'reobserve_first',
              );
            }
            if (scrolled?.value && typeof scrolled.value.x === 'number' && typeof scrolled.value.y === 'number') {
              cx = scrolled.value.x;
              cy = scrolled.value.y;
              scrolledRefMeta = {
                ...(typeof scrolled.value.url === 'string' ? { url: scrolled.value.url } : {}),
                ...(typeof scrolled.value.title === 'string' ? { title: scrolled.value.title } : {}),
                ...(typeof scrolled.value.isCombobox === 'boolean' ? { isCombobox: scrolled.value.isCombobox } : {}),
                ...(typeof scrolled.value.hitProtected === 'boolean'
                  ? { hitProtected: scrolled.value.hitProtected }
                  : {}),
              };
              if (!scrolled.value.inViewport && (action === 'click' || action === 'dblclick')) {
                const vw = scrolled.value.viewport?.width ?? 0;
                const vh = scrolled.value.viewport?.height ?? 0;
                return makeFail(
                  'ACTION_BLOCKED',
                  `Element ${effectiveRef} at (${cx}, ${cy}) remains outside viewport (${vw}x${vh}) after scrollIntoView; scroll container first.`,
                  'reobserve_first',
                );
              }
            }
          }
        }

        if (shadow && effectiveRef === undefined && (reqWindowId || reqApp || reqChannel === 'auto')) {
          await shadow.ensureConnected().catch(() => null);
        }
        const preferHostBrowserForAct =
          effectiveRef === undefined &&
          reqChannel === 'auto' &&
          !reqWindowId &&
          !reqApp &&
          !targetId &&
          reqCdpPort === undefined &&
          shouldPreferHostBrowserSurface();
        const matchedActWin =
          effectiveRef === undefined && !preferHostBrowserForAct
            ? (findMatchingWindow({ windowId: reqWindowId, app: reqApp }) ??
              (shadow && !targetId && reqCdpPort === undefined
                ? shadow.windows().find((w) => w.focused)
                : undefined))
            : undefined;
        const actCdpRoute =
          effectiveRef === undefined
            ? preferHostBrowserForAct
              ? { useCdp: true }
              : resolveCdpRoute(reqApp, matchedActWin, reqCdpPort)
            : { useCdp: resolvedNode?.channel === 'cdp', cdpPort };
        if (cdpPort === undefined && actCdpRoute.cdpPort !== undefined) {
          cdpPort = actCdpRoute.cdpPort;
        }

        // Route Tier 2.5 / compositor fallback when AT-SPI node needed fallback, explicit compositor mode,
        // or auto coordinate/key action targeting a native non-CDP window (including currently focused native app).
        const useCompositor =
          shadow &&
          !preferHostBrowserForAct &&
          (reqChannel === 'compositor' ||
            resolvedNode?.channel === 'atspi' ||
            (reqChannel === 'auto' &&
              effectiveRef === undefined &&
              !targetId &&
              cdpPort === undefined &&
              !actCdpRoute.useCdp &&
              Boolean(reqWindowId || reqApp || matchedActWin)));

        if (useCompositor && shadow) {
          hostBrowser?.markWaylandActive();
          const reqCoordSpace = typeof input.coordinateSpace === 'string' ? input.coordinateSpace : 'desktop';
          let coordWinOrigin: { x: number; y: number } | undefined;
          let targetWin = shadow.findWindow({
            windowId:
              reqWindowId ??
              resolvedNode?.windowKey ??
              snapRecord?.windowKey,
            app: reqApp ?? snapRecord?.appName,
          });
          if (effectiveRef === undefined && reqCoordSpace === 'window') {
            const originRes = await resolveWindowOriginForCoords('window', {
              windowId: reqWindowId ?? snapRecord?.windowKey,
              app: reqApp ?? snapRecord?.appName,
            });
            if (originRes.error || !originRes.win) {
              return makeFail('WINDOW_NOT_FOUND', originRes.error ?? 'Window not found for coordinateSpace="window"');
            }
            targetWin = originRes.win;
            coordWinOrigin = { x: targetWin.x, y: targetWin.y };
            if (cx !== undefined) cx = Math.round(targetWin.x + cx);
            if (cy !== undefined) cy = Math.round(targetWin.y + cy);
          } else if (targetWin) {
            const explicitTarget = Boolean(
              reqWindowId || reqApp || resolvedNode?.windowKey || snapRecord?.windowKey,
            );
            const isPointerDesktopAction =
              effectiveRef === undefined &&
              cx !== undefined &&
              cy !== undefined &&
              (action === 'click' || action === 'dblclick' || action === 'hover' || action === 'scroll');
            // Never call windowAction('focus') / arrangeStrip() before a raw desktop coordinate pointer action
            // on an already-visible screen — doing so can shift newly mapped dialogs right out from under (x, y).
            if ((!isPointerDesktopAction && !targetWin.focused) || (explicitTarget && !targetWin.focused)) {
              await shadow.windowAction({ windowId: targetWin.key }, 'focus');
              targetWin = shadow.findWindow({ windowId: targetWin.key }) ?? targetWin;
            }
          }

          // Joint Visual + AT-SPI2 snapping for coordinate-based native Linux desktop actions
          if (
            effectiveRef === undefined &&
            allowVisualSnap &&
            cx !== undefined &&
            cy !== undefined &&
            (action === 'click' || action === 'dblclick' || action === 'hover' || action === 'fill')
          ) {
            const atspiScopes = [
              ...(targetWin?.key ? [`atspi:${targetWin.key}`] : []),
              ...(reqApp ? [`atspi:${reqApp}:${targetWin?.title || 'main'}`] : []),
            ];
            const snappedAtspi = snapVisualPointFromSnapshot(atspiScopes, cx, cy);
            if (snappedAtspi) {
              const sNode = snappedAtspi.node;
              if (
                action === 'fill' &&
                isProtectedSecretControlNode(sNode).protected
              ) {
                return makeFail(
                  'ACTION_BLOCKED',
                  'Password and payment card fields are physically protected from AI input. Call human_takeover so the user can enter credentials directly.',
                );
              }
              if (
                (action === 'click' || action === 'dblclick') &&
                input.confirm !== true &&
                sNode.name
              ) {
                const commitment = classifyIrreversibleControlCommitment(sNode.name);
                if (commitment) {
                  return makeFail(
                    'ACTION_BLOCKED',
                    `Control "${redactSecretText(sNode.name).slice(0, 120)}" is an irreversible commitment (${commitment.consequence}). Ask the user for explicit confirmation first, then retry ui_act with confirm: true.`,
                  );
                }
              }
              const rawX = cx;
              const rawY = cy;
              const shouldCenter =
                !snappedAtspi.inside ||
                ((sNode.width ?? 0) <= 180 && (sNode.height ?? 0) <= 80);
              if (shouldCenter && typeof sNode.x === 'number' && typeof sNode.y === 'number') {
                cx = sNode.x;
                cy = sNode.y;
              }
              resolvedNode = sNode;
              visualGroundedTarget = {
                source: 'snapshot',
                ref: sNode.ref,
                role: sNode.role,
                ...(sNode.name ? { name: sNode.name } : {}),
                snapped: cx !== rawX || cy !== rawY,
                from: { x: Math.round(rawX), y: Math.round(rawY) },
                to: { x: Math.round(cx), y: Math.round(cy) },
              };
            }
          }

          emitActHighlight({
            kindOverride:
              action === 'hover'
                ? 'move'
                : action === 'scroll'
                  ? 'scroll'
                  : action === 'fill' || action === 'type'
                    ? 'type'
                    : undefined,
            windowKey: targetWin?.key,
            fallbackCenter:
              (action === 'scroll' || action === 'press' || action === 'type') && targetWin
                ? {
                    x: Math.round(targetWin.x + targetWin.width * 0.5),
                    y: Math.round(targetWin.y + targetWin.height * 0.5),
                  }
                : undefined,
          });
          const windowsBefore = shadow.windows();

          if (action === 'click' || action === 'dblclick') {
            if (cx === undefined || cy === undefined) {
              return makeFail('ACTION_BLOCKED', `${action} requires ref or x/y coordinates`);
            }
            await shadow.pointerAction({ action, x: cx, y: cy });
          } else if (action === 'hover') {
            if (cx === undefined || cy === undefined) {
              return makeFail('ACTION_BLOCKED', 'hover requires ref or x/y coordinates');
            }
            // Two-step smooth approach so desktop tooltips & chart hover handlers trigger reliably
            if (cx >= 4) {
              await shadow.pointerAction({ action: 'move', x: cx - 4, y: cy });
              await new Promise((r) => setTimeout(r, 20));
            }
            await shadow.pointerAction({ action: 'move', x: cx, y: cy });
          } else if (action === 'scroll') {
            await shadow.pointerAction({
              action: 'wheel',
              x: cx ?? (targetWin ? targetWin.x + Math.round(targetWin.width / 2) : 640),
              y: cy ?? (targetWin ? targetWin.y + Math.round(targetWin.height / 2) : 400),
              deltaX: typeof input.deltaX === 'number' ? input.deltaX : 0,
              deltaY: typeof input.deltaY === 'number' ? input.deltaY : 240,
            });
          } else if (action === 'press') {
            const key = typeof input.key === 'string' ? input.key : 'Enter';
            await shadow.pointerAction({ action: 'key', key });
          } else if (action === 'type' || action === 'fill') {
            if (cx !== undefined && cy !== undefined) {
              await shadow.pointerAction({ action: 'click', x: cx, y: cy });
            }
            if (action === 'fill') {
              await shadow.pointerAction({ action: 'key', key: 'ControlLeft+KeyA' });
              await shadow.pointerAction({ action: 'key', key: 'Backspace' });
            }
            const text = typeof input.text === 'string' ? input.text : '';
            if (text) {
              await shadow.typeText(text, {
                pressEnter: Boolean(input.submit || input.pressEnter || input.press_enter),
                clipboardCopy: vm?.setGuestClipboard ? (t) => vm.setGuestClipboard!(t) : undefined,
                terminalPaste: isTerminalWindowAppId(targetWin?.appId),
                windowKey: targetWin?.key,
              });
            }
          } else {
            return makeFail('ACTION_BLOCKED', `Unsupported compositor ui_act action: ${action}`);
          }

          const commitSeqAfterDispatch = shadow.getCommitSeq?.();
          const windowDelta =
            action === 'press' || action === 'click' || action === 'dblclick'
              ? await waitForWindowDelta(windowsBefore, 140, commitSeqAfterDispatch)
              : undefined;

          return makeOk(
            {
              action,
              channel: 'compositor',
              ...(atspiDegraded ? { degradedFrom: 'atspi' } : {}),
              ...(effectiveRef ? { ref: effectiveRef } : {}),
              ...(reqQuery ? { matchedQuery: reqQuery } : {}),
              ...(cx !== undefined && cy !== undefined ? { x: cx, y: cy } : {}),
              ...(coordWinOrigin ? { coordinateSpace: 'window', windowOrigin: coordWinOrigin } : {}),
              ...(resolvedNode ? { targetLabel: resolvedNode.name } : {}),
              ...(visualGroundedTarget ? { groundedTarget: visualGroundedTarget } : {}),
              ...(windowDelta ? { windowDelta } : {}),
            },
            { settled: true },
          );
        }

        // T1 Chromium / WebApp / Multi-port Electron CDP action path
        if (!targetId && effectiveRef === undefined) {
          targetId = await resolveCdpTargetId(targetId, actCdpRoute, {
            app: reqApp,
            win: matchedActWin,
          });
        }
        const useHostBrowserForAct = await resolveUseHostBrowserForCdp(cdpPort, targetId);
        const cdpActWin = await focusWindowForCdpTarget(targetId, cdpPort, {
          windowId: reqWindowId ?? resolvedNode?.windowKey ?? snapRecord?.windowKey,
          app: reqApp ?? snapRecord?.appName,
          win: matchedActWin,
        });

        // Joint Visual + DOM/ARIA target snapping when live video / screenshot supplies raw `(x, y)`
        if (
          effectiveRef === undefined &&
          allowVisualSnap &&
          cx !== undefined &&
          cy !== undefined &&
          (action === 'click' || action === 'dblclick' || action === 'hover' || action === 'fill')
        ) {
          const rawX = cx;
          const rawY = cy;
          const activeHostTid =
            useHostBrowserForAct ? hostBrowser?.getActiveTabId?.() ?? undefined : undefined;
          const snapPortTag = cdpPort === undefined ? 'pipe' : String(cdpPort);
          const cdpScopeCandidates = [
            ...(targetId ? [`cdp:${snapPortTag}:${targetId}`] : []),
            ...(activeHostTid && activeHostTid !== targetId
              ? [`cdp:${snapPortTag}:${activeHostTid}`]
              : []),
            `cdp:${snapPortTag}:default`,
          ];
          const snappedSnap = snapVisualPointFromSnapshot(cdpScopeCandidates, rawX, rawY);
          if (snappedSnap) {
            const sNode = snappedSnap.node;
            if (
              action === 'fill' &&
              isProtectedSecretControlNode(sNode).protected
            ) {
              return makeFail(
                'ACTION_BLOCKED',
                'Password and payment card fields are physically protected from AI input. Call human_takeover so the user can enter credentials directly.',
              );
            }
            if (
              (action === 'click' || action === 'dblclick') &&
              input.confirm !== true &&
              sNode.name
            ) {
              const commitment = classifyIrreversibleControlCommitment(sNode.name);
              if (commitment) {
                return makeFail(
                  'ACTION_BLOCKED',
                  `Control "${redactSecretText(sNode.name).slice(0, 120)}" is an irreversible commitment (${commitment.consequence}). Ask the user for explicit confirmation first, then retry ui_act with confirm: true.`,
                );
              }
            }
            const shouldCenter =
              !snappedSnap.inside ||
              ((sNode.width ?? 0) <= 180 && (sNode.height ?? 0) <= 80);
            if (shouldCenter && typeof sNode.x === 'number' && typeof sNode.y === 'number') {
              cx = sNode.x;
              cy = sNode.y;
            }
            resolvedNode = sNode;
            visualGroundedTarget = {
              source: 'snapshot',
              ref: sNode.ref,
              role: sNode.role,
              ...(sNode.name ? { name: sNode.name } : {}),
              snapped: cx !== rawX || cy !== rawY,
              from: { x: Math.round(rawX), y: Math.round(rawY) },
              to: { x: Math.round(cx), y: Math.round(cy) },
            };
          } else {
            const liveGrounded = await evalPageHelper<{
              kind?: 'control' | 'canvas' | 'miss';
              tag?: string;
              role?: string;
              name?: string;
              cx?: number;
              cy?: number;
              width?: number;
              height?: number;
              inputType?: string;
              protectedSecret?: boolean;
              hitProtected?: boolean;
              url?: string;
              title?: string;
              viewport?: { width: number; height: number };
              inside?: boolean;
            } | null>(
              VISUAL_POINT_GROUND_HELPER_KEY,
              VISUAL_POINT_GROUND_EXPRESSION,
              [Math.round(rawX), Math.round(rawY), 12],
              targetId,
              cdpPort,
            ).catch(() => null);
            const gVal = liveGrounded?.value;
            if (gVal && (gVal.kind === 'control' || gVal.kind === 'canvas' || gVal.kind === 'miss')) {
              const gViewport =
                gVal.viewport &&
                typeof gVal.viewport.width === 'number' &&
                typeof gVal.viewport.height === 'number'
                  ? { width: gVal.viewport.width, height: gVal.viewport.height }
                  : undefined;
              scrolledRefMeta = {
                ...(typeof gVal.url === 'string' ? { url: gVal.url } : {}),
                ...(typeof gVal.title === 'string' ? { title: gVal.title } : {}),
                ...(gViewport ? { viewport: gViewport } : {}),
                ...(typeof gVal.hitProtected === 'boolean' ? { hitProtected: gVal.hitProtected } : {}),
              };
            }
            if (gVal && gVal.kind === 'control') {
              if (
                action === 'fill' &&
                (gVal.protectedSecret ||
                  gVal.hitProtected ||
                  isProtectedSecretControlNode({
                    role: gVal.role,
                    tag: gVal.tag,
                    inputType: gVal.inputType,
                    name: gVal.name,
                  }).protected)
              ) {
                return makeFail(
                  'ACTION_BLOCKED',
                  'Password and payment card fields are physically protected from AI input. Call human_takeover so the user can enter credentials directly.',
                );
              }
              if (
                (action === 'click' || action === 'dblclick') &&
                input.confirm !== true &&
                gVal.name
              ) {
                const commitment = classifyIrreversibleControlCommitment(gVal.name);
                if (commitment) {
                  return makeFail(
                    'ACTION_BLOCKED',
                    `Control "${redactSecretText(gVal.name).slice(0, 120)}" is an irreversible commitment (${commitment.consequence}). Ask the user for explicit confirmation first, then retry ui_act with confirm: true.`,
                  );
                }
              }
              const shouldCenter =
                gVal.inside === false ||
                ((gVal.width ?? 0) <= 180 && (gVal.height ?? 0) <= 80);
              if (shouldCenter && typeof gVal.cx === 'number' && typeof gVal.cy === 'number') {
                cx = gVal.cx;
                cy = gVal.cy;
              }
              resolvedNode = {
                ref: '',
                channel: 'cdp',
                tag: gVal.tag,
                role: gVal.role || gVal.tag || 'control',
                name: gVal.name || '',
                text: gVal.name || '',
                x: cx,
                y: cy,
                width: gVal.width,
                height: gVal.height,
                inViewport: true,
              };
              visualGroundedTarget = {
                source: 'live_dom',
                role: gVal.role || gVal.tag || 'control',
                ...(gVal.name ? { name: gVal.name } : {}),
                snapped: cx !== rawX || cy !== rawY,
                from: { x: Math.round(rawX), y: Math.round(rawY) },
                to: { x: Math.round(cx), y: Math.round(cy) },
              };
            }
          }
        }

        emitActHighlight({
          kindOverride:
            action === 'hover'
              ? 'move'
              : action === 'scroll'
                ? 'scroll'
                : action === 'fill' || action === 'type'
                  ? 'type'
                  : undefined,
          windowKey: cdpActWin?.key ?? (useHostBrowserForAct ? 'host-browser' : undefined),
          offsetX: cdpActWin?.x ?? 0,
          offsetY: cdpActWin?.y ?? 0,
          fallbackCenter:
            action === 'scroll' || action === 'press' || action === 'type'
              ? {
                  x: cdpActWin ? Math.round(cdpActWin.width * 0.5) : 560,
                  y: cdpActWin ? Math.round(cdpActWin.height * 0.5) : 340,
                }
              : undefined,
        });
        const before: {
          value: { url: string; title: string; width?: number; height?: number };
        } | null =
          input.returnDelta !== false
            ? typeof scrolledRefMeta?.url === 'string'
              ? {
                  value: {
                    url: scrolledRefMeta.url,
                    title: scrolledRefMeta.title ?? '',
                    ...(scrolledRefMeta.viewport
                      ? {
                          width: scrolledRefMeta.viewport.width,
                          height: scrolledRefMeta.viewport.height,
                        }
                      : {}),
                  },
                }
              : await evalPage<{ url: string; title: string; width?: number; height?: number }>(
                  `(${PAGE_SUMMARY_EXPRESSION})()`,
                  targetId,
                  cdpPort,
                ).catch(() => null)
            : null;

        if (action === 'click' || action === 'dblclick') {
          if (cx === undefined || cy === undefined) {
            return makeFail('ACTION_BLOCKED', `${action} requires either a valid @e ref or numeric x/y coordinates`);
          }
          if (effectiveRef === undefined) {
            const metaVpWidth = scrolledRefMeta?.viewport?.width;
            const metaVpHeight = scrolledRefMeta?.viewport?.height;
            const beforeWidth = before?.value?.width;
            const beforeHeight = before?.value?.height;
            const vp =
              typeof metaVpWidth === 'number' &&
              metaVpWidth > 0 &&
              typeof metaVpHeight === 'number' &&
              metaVpHeight > 0
                ? { value: { width: metaVpWidth, height: metaVpHeight } }
                : typeof beforeWidth === 'number' &&
                    beforeWidth > 0 &&
                    typeof beforeHeight === 'number' &&
                    beforeHeight > 0
                  ? { value: { width: beforeWidth, height: beforeHeight } }
                  : await evalPage<{ width: number; height: number }>(
                      `(() => ({ width: window.innerWidth || 0, height: window.innerHeight || 0 }))()`,
                      targetId,
                      cdpPort,
                    ).catch(() => null);
            if (
              vp?.value &&
              vp.value.width > 0 &&
              vp.value.height > 0 &&
              (cx < 0 || cy < 0 || cx > vp.value.width || cy > vp.value.height)
            ) {
              return makeFail(
                'ACTION_BLOCKED',
                `Click coordinates (${cx}, ${cy}) are outside CDP viewport (${vp.value.width}x${vp.value.height}); scroll first or pass a @e ref.`,
                'reobserve_first',
              );
            }
          }
          await dispatchCdpClick(cx, cy, 'left', action === 'dblclick' ? 2 : 1, targetId, cdpPort);
        } else if (action === 'hover') {
          if (cx === undefined || cy === undefined) {
            return makeFail('ACTION_BLOCKED', 'hover requires either a valid @e ref or numeric x/y coordinates');
          }
          const cdp = await requireCdp();
          // Smooth multi-step pointer approach so Flot / ECharts / Chart.js / D3 hover listeners
          // receive mouseenter + mousemove deltas and render tooltips reliably.
          const steps = [
            { x: Math.max(0, cx - 8), y: cy },
            { x: Math.max(0, cx - 3), y: cy },
            { x: cx, y: cy },
          ];
          for (let i = 0; i < steps.length; i += 1) {
            await cdp(
              'Input.dispatchMouseEvent',
              { type: 'mouseMoved', x: steps[i].x, y: steps[i].y, button: 'none' },
              targetId,
              cdpPort,
            );
            if (i < steps.length - 1) {
              await new Promise((r) => setTimeout(r, 25));
            }
          }
          await new Promise((r) => setTimeout(r, 40));
        } else if (action === 'fill') {
          const text = typeof input.text === 'string' ? input.text : '';
          if (cx !== undefined && cy !== undefined) {
            const ptProtected =
              typeof scrolledRefMeta?.hitProtected === 'boolean'
                ? scrolledRefMeta.hitProtected
                : Boolean(
                    (
                      await evalPageHelper<{ protected?: boolean }>(
                        DETECT_DOM_SECRET_FIELD_HELPER_KEY,
                        DETECT_DOM_SECRET_FIELD_EXPRESSION,
                        [Number.isFinite(cx) && Number.isFinite(cy) ? { x: Math.round(cx), y: Math.round(cy) } : null],
                        targetId,
                        cdpPort,
                      ).catch(() => null)
                    )?.value?.protected,
                  );
            if (ptProtected) {
              return makeFail(
                'ACTION_BLOCKED',
                'Password and payment card fields are physically protected from AI input. Call human_takeover so the user can enter credentials directly.',
              );
            }
            await dispatchCdpClick(cx, cy, 'left', 1, targetId, cdpPort);
          }
          const activeCheck = await evalPageHelper<{ protected?: boolean }>(
            CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY,
            CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION,
            [],
            targetId,
            cdpPort,
          );
          if (activeCheck?.value?.protected) {
            return makeFail(
              'ACTION_BLOCKED',
              'Password and payment card fields are physically protected from AI input. Call human_takeover so the user can enter credentials directly.',
            );
          }
          const fillCmds: CdpBatchCommand[] = [];
          if (text) {
            fillCmds.push({ method: 'Input.insertText', params: { text } });
          }
          if (input.submit || input.pressEnter || input.press_enter) {
            fillCmds.push(...buildCdpKeyCommands('Enter'));
          }
          await cdpBatchOrSequential(fillCmds, targetId, cdpPort);
        } else if (action === 'type') {
          const activeSecret = await evalPageHelper<{ protected?: boolean }>(
            DETECT_DOM_SECRET_FIELD_HELPER_KEY,
            DETECT_DOM_SECRET_FIELD_EXPRESSION,
            [null],
            targetId,
            cdpPort,
          ).catch(() => null);
          if (activeSecret?.value?.protected) {
            return makeFail(
              'ACTION_BLOCKED',
              'Password and payment card fields are physically protected from AI input. Call human_takeover so the user can enter credentials directly.',
            );
          }
          const text = typeof input.text === 'string' ? input.text : '';
          const typeCmds: CdpBatchCommand[] = [
            { method: 'Input.insertText', params: { text } },
          ];
          if (input.submit || input.pressEnter || input.press_enter) {
            typeCmds.push(...buildCdpKeyCommands('Enter'));
          }
          await cdpBatchOrSequential(typeCmds, targetId, cdpPort);
        } else if (action === 'press') {
          const key = typeof input.key === 'string' ? input.key : 'Enter';
          await dispatchCdpKey(key, targetId, cdpPort);
        } else if (action === 'scroll') {
          const sx = cx ?? 640;
          const sy = cy ?? 400;
          const deltaX = typeof input.deltaX === 'number' ? input.deltaX : 0;
          const deltaY = typeof input.deltaY === 'number' ? input.deltaY : 320;
          const cdp = await requireCdp();
          await cdp(
            'Input.dispatchMouseEvent',
            { type: 'mouseWheel', x: sx, y: sy, deltaX, deltaY },
            targetId,
            cdpPort,
          );
        } else {
          return makeFail('ACTION_BLOCKED', `Unsupported ui_act action: ${action}`);
        }

        let delta: ToolDelta = { settled: true };
        if (input.returnDelta !== false) {
          const isComboboxFill =
            action === 'fill' &&
            (typeof scrolledRefMeta?.isCombobox === 'boolean'
              ? scrolledRefMeta.isCombobox
              : resolvedNode?.role === 'combobox');
          const after = await evalPageHelper<{ url: string; title: string }>(
            CDP_POST_ACTION_SETTLE_HELPER_KEY,
            CDP_POST_ACTION_SETTLE_EXPRESSION,
            [isComboboxFill],
            targetId,
            cdpPort,
          ).catch(() => null);
          if (after) {
            delta = {
              settled: true,
              ...(before && after.value.url !== before.value.url ? { urlChanged: after.value.url } : {}),
              ...(before && after.value.title !== before.value.title ? { titleChanged: after.value.title } : {}),
            };
          }
        }

        return makeOk(
          {
            action,
            channel: 'cdp',
            ...(cdpPort !== undefined ? { cdpPort } : {}),
            ...(targetId ? { targetId } : {}),
            ...(effectiveRef ? { ref: effectiveRef } : {}),
            ...(reqQuery ? { matchedQuery: reqQuery } : {}),
            ...(cx !== undefined && cy !== undefined ? { x: cx, y: cy } : {}),
            ...(resolvedNode ? { targetLabel: resolvedNode.name || resolvedNode.tag } : {}),
            ...(visualGroundedTarget ? { groundedTarget: visualGroundedTarget } : {}),
          },
          delta,
        );
      }

      if (tool === 'ui_pointer') {
        const rawAction = String(input.action ?? '');
        const action = rawAction === 'right_click' ? 'click' : rawAction;
        const reqChannel = typeof input.channel === 'string' ? input.channel : 'auto';
        const rawCoordSpace = input.coordinateSpace ?? input.coordinate_space;
        const reqCoordSpace = typeof rawCoordSpace === 'string' ? rawCoordSpace : 'desktop';
        const reqApp = typeof input.app === 'string' ? input.app : undefined;
        const rawWinId = input.windowId ?? input.window_id;
        const reqWindowId = typeof rawWinId === 'string' ? rawWinId : undefined;
        const parsedPort = parseOptionalCdpPortInput(input.cdpPort ?? input.cdp_port);
        if (parsedPort.error) return makeFail('ACTION_BLOCKED', parsedPort.error);
        const reqCdpPort = parsedPort.port;
        const rawTargetId = input.targetId ?? input.target_id;
        let targetId = typeof rawTargetId === 'string' ? rawTargetId : undefined;
        const firstNum = (...vals: unknown[]): number | undefined => {
          for (const v of vals) {
            if (typeof v === 'number' && Number.isFinite(v)) return v;
          }
          return undefined;
        };
        const inX = firstNum(input.x, input.startX, input.start_x, input.fromX, input.from_x, input.x1);
        const inY = firstNum(input.y, input.startY, input.start_y, input.fromY, input.from_y, input.y1);
        let x = inX ?? 0;
        let y = inY ?? 0;
        let endX = firstNum(input.endX, input.end_x, input.toX, input.to_x, input.x2);
        let endY = firstNum(input.endY, input.end_y, input.toY, input.to_y, input.y2);
        if (action === 'drag' && (inX === undefined || inY === undefined || endX === undefined || endY === undefined)) {
          return makeFail(
            'ACTION_BLOCKED',
            'drag requires numeric start and end coordinates: x, y, endX, endY',
          );
        }
        const button = (
          rawAction === 'right_click'
            ? 'right'
            : input.button === 'right' || input.button === 'middle'
              ? input.button
              : 'left'
        ) as Button;
        let wantCdp = reqChannel === 'cdp' || Boolean(targetId) || reqCdpPort !== undefined;
        if (
          !wantCdp &&
          reqChannel === 'auto' &&
          !reqWindowId &&
          !reqApp &&
          !targetId &&
          reqCdpPort === undefined &&
          shouldPreferHostBrowserSurface()
        ) {
          wantCdp = true;
        }
        let matchedPtrWin: ReturnType<ShadowCompositor['findWindow']>;
        if (shadow && (reqWindowId || reqApp) && (wantCdp || reqChannel !== 'compositor')) {
          await shadow.ensureConnected().catch(() => null);
          matchedPtrWin = findMatchingWindow({ windowId: reqWindowId, app: reqApp });
        }
        if (!wantCdp && reqChannel !== 'compositor' && reqApp && !reqWindowId && !matchedPtrWin) {
          const appCdpRoute = resolveCdpRoute(reqApp, undefined, reqCdpPort);
          if (
            appCdpRoute.useCdp &&
            (await resolveUseHostBrowserForCdp(reqCdpPort ?? appCdpRoute.cdpPort, targetId))
          ) {
            wantCdp = true;
          }
        }
        let ptrWinOrigin: { x: number; y: number } | undefined;
        let ptrOriginWinId: string | undefined;
        if (!wantCdp && reqCoordSpace === 'window' && action !== 'key') {
          const originRes = await resolveWindowOriginForCoords('window', {
            windowId: reqWindowId,
            app: reqApp,
          });
          if (originRes.error || !originRes.win) {
            return makeFail('WINDOW_NOT_FOUND', originRes.error ?? 'Window not found for coordinateSpace="window"');
          }
          ptrWinOrigin = { x: originRes.win.x, y: originRes.win.y };
          ptrOriginWinId = originRes.win.key;
          if (inX !== undefined) x = Math.round(ptrWinOrigin.x + x);
          if (inY !== undefined) y = Math.round(ptrWinOrigin.y + y);
          if (endX !== undefined) endX = Math.round(ptrWinOrigin.x + endX);
          if (endY !== undefined) endY = Math.round(ptrWinOrigin.y + endY);
        }
        const ptrCdpRoute = wantCdp
          ? resolveCdpRoute(reqApp, matchedPtrWin, reqCdpPort)
          : { useCdp: false };
        const ptrCdpPort = reqCdpPort ?? ptrCdpRoute.cdpPort;

        if (action === 'stroke') {
          const rawStrokes = normalizeStrokesInput(input);
          const strokes =
            ptrWinOrigin
              ? rawStrokes.map((s) =>
                  s.map((p) => ({
                    x: Math.round(ptrWinOrigin!.x + p.x),
                    y: Math.round(ptrWinOrigin!.y + p.y),
                  })),
                )
              : rawStrokes;
          if (strokes.length === 0) {
            return makeFail(
              'ACTION_BLOCKED',
              'stroke requires non-empty points ([{x,y}, ...]) or strokes ([[{x,y}, ...], ...])',
            );
          }
          const stepDelayMs =
            typeof input.stepDelayMs === 'number'
              ? Math.max(0, Math.min(Math.round(input.stepDelayMs), 60))
              : 6;

          const emitSingleStrokeHighlight = (
            stroke: Array<{ x: number; y: number }>,
            estDurationMs: number,
            opts?: { windowKey?: string; offsetX?: number; offsetY?: number },
          ) => {
            if (!stroke.length) return;
            const ox = opts?.offsetX ?? 0;
            const oy = opts?.offsetY ?? 0;
            const shifted = ox !== 0 || oy !== 0
              ? stroke.map((p) => ({ x: p.x + ox, y: p.y + oy }))
              : stroke;
            let sMinX = Infinity;
            let sMinY = Infinity;
            let sMaxX = -Infinity;
            let sMaxY = -Infinity;
            for (const p of shifted) {
              if (p.x < sMinX) sMinX = p.x;
              if (p.y < sMinY) sMinY = p.y;
              if (p.x > sMaxX) sMaxX = p.x;
              if (p.y > sMaxY) sMaxY = p.y;
            }
            if (!Number.isFinite(sMinX) || !Number.isFinite(sMinY)) return;
            const sampledPoints = sampleStrokeHighlightPoints([shifted], 36);
            hooks?.onHighlight?.({
              x: Math.max(0, Math.round(sMinX - 6)),
              y: Math.max(0, Math.round(sMinY - 6)),
              width: Math.max(24, Math.round(sMaxX - sMinX + 12)),
              height: Math.max(24, Math.round(sMaxY - sMinY + 12)),
              ...(opts?.windowKey ? { windowKey: opts.windowKey } : {}),
              kind: sampledPoints.length >= 2 ? 'stroke' : 'click',
              ...(sampledPoints.length > 0
                ? { from: sampledPoints[0], to: sampledPoints[sampledPoints.length - 1] }
                : {}),
              ...(sampledPoints.length >= 2 ? { points: sampledPoints } : {}),
              durationMs: estDurationMs,
            });
          };

          if (shadow && !wantCdp) {
            const firstPt = strokes[0]?.[0];
            const focused = await focusWindowForCompositorPointer(
              { windowId: reqWindowId, app: reqApp, existingWinKey: ptrOriginWinId },
              firstPt,
              Boolean(ptrWinOrigin),
            );
            const effectiveStrokes =
              focused.dx !== 0 || focused.dy !== 0
                ? strokes.map((s) =>
                    s.map((p) => ({
                      x: Math.round(p.x + focused.dx),
                      y: Math.round(p.y + focused.dy),
                    })),
                  )
                : strokes;
            let emittedAnyStrokeHighlight = false;
            const res = await shadow.pointerStroke(effectiveStrokes, {
              button,
              stepDelayMs,
              onStrokeStart: (stroke, _idx, estDurationMs) => {
                emittedAnyStrokeHighlight = true;
                emitSingleStrokeHighlight(stroke, estDurationMs, {
                  windowKey: focused.win?.key,
                });
              },
            });
            if (!emittedAnyStrokeHighlight && effectiveStrokes.length > 0) {
              emitSingleStrokeHighlight(effectiveStrokes[0], 600, {
                windowKey: focused.win?.key,
              });
            }
            return makeOk({
              action: 'stroke',
              channel: 'compositor',
              ...(focused.win ? { windowId: focused.win.key } : {}),
              strokeCount: res.strokeCount,
              pointCount: res.pointCount,
              eventCount: res.eventCount,
            });
          }

          // CDP stroke dispatch: mouseMoved -> mousePressed -> interpolated mouseMoved (buttons:1) -> mouseReleased
          targetId = await resolveCdpTargetId(targetId, ptrCdpRoute, {
            app: reqApp,
            win: matchedPtrWin,
          });
          const cdpStrokeWin = await focusWindowForCdpTarget(targetId, ptrCdpPort, {
            windowId: reqWindowId,
            app: reqApp,
            win: matchedPtrWin,
          });
          const cdp = await requireCdp();
          const buttonsMask = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
          let pointCount = 0;
          let eventCount = 0;
          for (const stroke of strokes) {
            let segSteps = 0;
            for (let i = 1; i < stroke.length; i += 1) {
              const segDist = Math.hypot(stroke[i].x - stroke[i - 1].x, stroke[i].y - stroke[i - 1].y);
              segSteps += Math.max(1, Math.min(10, Math.ceil(segDist / 16)));
            }
            const estStrokeMs = Math.max(240, Math.min(2400, segSteps * Math.max(6, stepDelayMs) + 120));
            emitSingleStrokeHighlight(stroke, estStrokeMs, {
              windowKey: cdpStrokeWin?.key,
              offsetX: cdpStrokeWin?.x ?? 0,
              offsetY: cdpStrokeWin?.y ?? 0,
            });
            pointCount += stroke.length;
            let prev = stroke[0];
            if (
              stepDelayMs === 0 &&
              (vm?.cdpBatch || (await resolveUseHostBrowserForCdp(ptrCdpPort, targetId)))
            ) {
              const batchCmds: CdpBatchCommand[] = [
                {
                  method: 'Input.dispatchMouseEvent',
                  params: { type: 'mouseMoved', x: prev.x, y: prev.y, button: 'none', buttons: 0 },
                },
                {
                  method: 'Input.dispatchMouseEvent',
                  params: {
                    type: 'mousePressed',
                    x: prev.x,
                    y: prev.y,
                    button,
                    buttons: buttonsMask,
                    clickCount: 1,
                  },
                },
              ];
              if (stroke.length === 1) {
                batchCmds.push({
                  method: 'Input.dispatchMouseEvent',
                  params: { type: 'mouseMoved', x: prev.x + 1, y: prev.y, button, buttons: buttonsMask },
                });
              } else {
                for (let i = 1; i < stroke.length; i += 1) {
                  const next = stroke[i];
                  const dist = Math.hypot(next.x - prev.x, next.y - prev.y);
                  const steps = Math.max(1, Math.min(10, Math.ceil(dist / 16)));
                  for (let s = 1; s <= steps; s += 1) {
                    const t = s / steps;
                    const ix = Math.round(prev.x + (next.x - prev.x) * t);
                    const iy = Math.round(prev.y + (next.y - prev.y) * t);
                    batchCmds.push({
                      method: 'Input.dispatchMouseEvent',
                      params: { type: 'mouseMoved', x: ix, y: iy, button, buttons: buttonsMask },
                    });
                  }
                  prev = next;
                }
              }
              const last = stroke[stroke.length - 1];
              batchCmds.push({
                method: 'Input.dispatchMouseEvent',
                params: { type: 'mouseReleased', x: last.x, y: last.y, button, buttons: 0, clickCount: 1 },
              });
              await cdpBatchOrSequential(batchCmds, targetId, ptrCdpPort);
              eventCount += batchCmds.length;
            } else {
              await cdp(
                'Input.dispatchMouseEvent',
                { type: 'mouseMoved', x: prev.x, y: prev.y, button: 'none', buttons: 0 },
                targetId,
                ptrCdpPort,
              );
              await cdp(
                'Input.dispatchMouseEvent',
                { type: 'mousePressed', x: prev.x, y: prev.y, button, buttons: buttonsMask, clickCount: 1 },
                targetId,
                ptrCdpPort,
              );
              eventCount += 2;
              if (stroke.length === 1) {
                await cdp(
                  'Input.dispatchMouseEvent',
                  { type: 'mouseMoved', x: prev.x + 1, y: prev.y, button, buttons: buttonsMask },
                  targetId,
                  ptrCdpPort,
                );
                eventCount += 1;
              } else {
                for (let i = 1; i < stroke.length; i += 1) {
                  const next = stroke[i];
                  const dist = Math.hypot(next.x - prev.x, next.y - prev.y);
                  const steps = Math.max(1, Math.min(10, Math.ceil(dist / 16)));
                  for (let s = 1; s <= steps; s += 1) {
                    const t = s / steps;
                    const ix = Math.round(prev.x + (next.x - prev.x) * t);
                    const iy = Math.round(prev.y + (next.y - prev.y) * t);
                    await cdp(
                      'Input.dispatchMouseEvent',
                      { type: 'mouseMoved', x: ix, y: iy, button, buttons: buttonsMask },
                      targetId,
                      ptrCdpPort,
                    );
                    eventCount += 1;
                    if (stepDelayMs > 0) {
                      await new Promise((r) => setTimeout(r, stepDelayMs));
                    }
                  }
                  prev = next;
                }
              }
              const last = stroke[stroke.length - 1];
              await cdp(
                'Input.dispatchMouseEvent',
                { type: 'mouseReleased', x: last.x, y: last.y, button, buttons: 0, clickCount: 1 },
                targetId,
                ptrCdpPort,
              );
              eventCount += 1;
            }
          }
          return makeOk({
            action: 'stroke',
            channel: 'cdp',
            ...(ptrCdpPort !== undefined ? { cdpPort: ptrCdpPort } : {}),
            strokeCount: strokes.length,
            pointCount,
            eventCount,
          });
        }

        const ptrSnapEnabled = input.snapToSemantic !== false;
        let ptrGroundedNode: ObservedNodeRecord | undefined;
        let ptrGroundedMeta:
          | {
              source: 'snapshot';
              ref?: string;
              role: string;
              name?: string;
              snapped: boolean;
              from: { x: number; y: number };
              to: { x: number; y: number };
            }
          | undefined;

        const emitPointerHighlight = (opts?: { windowKey?: string; offsetX?: number; offsetY?: number }) => {
          const ox = opts?.offsetX ?? 0;
          const oy = opts?.offsetY ?? 0;
          if (action === 'drag' && inX !== undefined && inY !== undefined) {
            const sx = x + ox;
            const sy = y + oy;
            const ex = (endX ?? x) + ox;
            const ey = (endY ?? y) + oy;
            const minX = Math.min(sx, ex);
            const minY = Math.min(sy, ey);
            const maxX = Math.max(sx, ex);
            const maxY = Math.max(sy, ey);
            const dist = Math.hypot(ex - sx, ey - sy);
            const dragSteps = Math.max(4, Math.min(12, Math.ceil(dist / 24)));
            const dragDurationMs = Math.max(260, Math.min(900, 50 + dragSteps * 20));
            hooks?.onHighlight?.({
              x: Math.max(0, Math.round(minX - 6)),
              y: Math.max(0, Math.round(minY - 6)),
              width: Math.max(24, Math.round(maxX - minX + 12)),
              height: Math.max(24, Math.round(maxY - minY + 12)),
              ...(opts?.windowKey ? { windowKey: opts.windowKey } : {}),
              kind: 'drag',
              from: { x: Math.round(sx), y: Math.round(sy) },
              to: { x: Math.round(ex), y: Math.round(ey) },
              durationMs: dragDurationMs,
            });
          } else if (action !== 'key' && (inX !== undefined || inY !== undefined)) {
            const hx = x + ox;
            const hy = y + oy;
            const hw =
              ptrGroundedNode?.width && ptrGroundedNode.width > 8 ? ptrGroundedNode.width : 36;
            const hh =
              ptrGroundedNode?.height && ptrGroundedNode.height > 8 ? ptrGroundedNode.height : 36;
            const gLabel = ptrGroundedNode?.name?.trim().slice(0, 48);
            const wheelDeltaY =
              action === 'wheel'
                ? typeof input.deltaY === 'number'
                  ? Math.round(input.deltaY)
                  : 240
                : undefined;
            hooks?.onHighlight?.({
              x: Math.max(0, Math.round(hx - hw / 2)),
              y: Math.max(0, Math.round(hy - hh / 2)),
              width: Math.round(hw),
              height: Math.round(hh),
              ...(opts?.windowKey ? { windowKey: opts.windowKey } : {}),
              kind: action === 'move' ? 'move' : action === 'wheel' ? 'scroll' : 'click',
              to: { x: Math.round(hx), y: Math.round(hy) },
              ...(gLabel ? { label: `Clicking ${gLabel}` } : {}),
              ...(ptrGroundedNode?.ref ? { refLabel: ptrGroundedNode.ref } : {}),
              ...(wheelDeltaY !== undefined
                ? {
                    deltaY: wheelDeltaY,
                    label: wheelDeltaY < 0 ? 'Scrolling up' : 'Scrolling down',
                  }
                : {}),
            });
          }
        };

        if (shadow && !wantCdp) {
          const hasCoords = inX !== undefined || inY !== undefined;
          const focused = await focusWindowForCompositorPointer(
            { windowId: reqWindowId, app: reqApp, existingWinKey: ptrOriginWinId },
            action !== 'key' && hasCoords ? { x, y } : undefined,
            Boolean(ptrWinOrigin),
          );
          if (focused.dx !== 0 || focused.dy !== 0) {
            x = Math.round(x + focused.dx);
            y = Math.round(y + focused.dy);
            if (endX !== undefined) endX = Math.round(endX + focused.dx);
            if (endY !== undefined) endY = Math.round(endY + focused.dy);
          }
          if (
            ptrSnapEnabled &&
            hasCoords &&
            (action === 'click' || action === 'dblclick')
          ) {
            const atspiScopes = [
              ...(focused.win?.key ? [`atspi:${focused.win.key}`] : []),
              ...(reqApp ? [`atspi:${reqApp}:${focused.win?.title || 'main'}`] : []),
            ];
            const snappedPtr = snapVisualPointFromSnapshot(atspiScopes, x, y);
            if (snappedPtr) {
              const sNode = snappedPtr.node;
              if (input.confirm !== true && sNode.name) {
                const commitment = classifyIrreversibleControlCommitment(sNode.name);
                if (commitment) {
                  return makeFail(
                    'ACTION_BLOCKED',
                    `Control "${redactSecretText(sNode.name).slice(0, 120)}" is an irreversible commitment (${commitment.consequence}). Ask the user for explicit confirmation first, then retry ui_pointer with confirm: true.`,
                  );
                }
              }
              const rawX = x;
              const rawY = y;
              if (
                (!snappedPtr.inside || ((sNode.width ?? 0) <= 180 && (sNode.height ?? 0) <= 80)) &&
                typeof sNode.x === 'number' &&
                typeof sNode.y === 'number'
              ) {
                x = sNode.x;
                y = sNode.y;
              }
              ptrGroundedNode = sNode;
              ptrGroundedMeta = {
                source: 'snapshot',
                ref: sNode.ref,
                role: sNode.role,
                ...(sNode.name ? { name: sNode.name } : {}),
                snapped: x !== rawX || y !== rawY,
                from: { x: Math.round(rawX), y: Math.round(rawY) },
                to: { x: Math.round(x), y: Math.round(y) },
              };
            }
          }
          emitPointerHighlight({ windowKey: focused.win?.key });
          const trackDelta = action === 'click' || action === 'dblclick' || action === 'key';
          const ptrWindowsBefore = trackDelta ? shadow.windows() : [];

          await shadow.pointerAction({
            action: action as 'move' | 'click' | 'dblclick' | 'down' | 'up' | 'wheel' | 'drag' | 'key',
            x,
            y,
            endX,
            endY,
            button,
            deltaX: typeof input.deltaX === 'number' ? input.deltaX : undefined,
            deltaY: typeof input.deltaY === 'number' ? input.deltaY : undefined,
            key: typeof input.key === 'string' ? input.key : undefined,
          });

          const ptrCommitSeqAfterDispatch = trackDelta ? shadow.getCommitSeq?.() : undefined;
          const ptrWindowDelta = trackDelta
            ? await waitForWindowDelta(ptrWindowsBefore, 140, ptrCommitSeqAfterDispatch)
            : undefined;

          return makeOk({
            action: rawAction,
            button,
            channel: 'compositor',
            x,
            y,
            ...(endX !== undefined ? { endX } : {}),
            ...(endY !== undefined ? { endY } : {}),
            ...(ptrWinOrigin ? { coordinateSpace: 'window', windowOrigin: ptrWinOrigin, windowId: ptrOriginWinId } : {}),
            ...(!ptrWinOrigin && focused.win ? { windowId: focused.win.key } : {}),
            ...(ptrGroundedMeta ? { groundedTarget: ptrGroundedMeta } : {}),
            ...(ptrWindowDelta ? { windowDelta: ptrWindowDelta } : {}),
          });
        }

        targetId = await resolveCdpTargetId(targetId, ptrCdpRoute, {
          app: reqApp,
          win: matchedPtrWin,
        });
        const useHostBrowserForPtr = await resolveUseHostBrowserForCdp(ptrCdpPort, targetId);
        const cdpPtrWin = await focusWindowForCdpTarget(targetId, ptrCdpPort, {
          windowId: reqWindowId,
          app: reqApp,
          win: matchedPtrWin,
        });
        if (
          ptrSnapEnabled &&
          (inX !== undefined || inY !== undefined) &&
          (action === 'click' || action === 'dblclick')
        ) {
          const activeHostTid =
            useHostBrowserForPtr ? hostBrowser?.getActiveTabId?.() ?? undefined : undefined;
          const snapPortTag = ptrCdpPort === undefined ? 'pipe' : String(ptrCdpPort);
          const cdpScopeCandidates = [
            ...(targetId ? [`cdp:${snapPortTag}:${targetId}`] : []),
            ...(activeHostTid && activeHostTid !== targetId
              ? [`cdp:${snapPortTag}:${activeHostTid}`]
              : []),
            `cdp:${snapPortTag}:default`,
          ];
          const snappedPtr = snapVisualPointFromSnapshot(cdpScopeCandidates, x, y);
          if (snappedPtr) {
            const sNode = snappedPtr.node;
            if (input.confirm !== true && sNode.name) {
              const commitment = classifyIrreversibleControlCommitment(sNode.name);
              if (commitment) {
                return makeFail(
                  'ACTION_BLOCKED',
                  `Control "${redactSecretText(sNode.name).slice(0, 120)}" is an irreversible commitment (${commitment.consequence}). Ask the user for explicit confirmation first, then retry ui_pointer with confirm: true.`,
                );
              }
            }
            const rawX = x;
            const rawY = y;
            if (
              (!snappedPtr.inside || ((sNode.width ?? 0) <= 180 && (sNode.height ?? 0) <= 80)) &&
              typeof sNode.x === 'number' &&
              typeof sNode.y === 'number'
            ) {
              x = sNode.x;
              y = sNode.y;
            }
            ptrGroundedNode = sNode;
            ptrGroundedMeta = {
              source: 'snapshot',
              ref: sNode.ref,
              role: sNode.role,
              ...(sNode.name ? { name: sNode.name } : {}),
              snapped: x !== rawX || y !== rawY,
              from: { x: Math.round(rawX), y: Math.round(rawY) },
              to: { x: Math.round(x), y: Math.round(y) },
            };
          }
        }
        emitPointerHighlight({
          windowKey: cdpPtrWin?.key ?? (useHostBrowserForPtr ? 'host-browser' : undefined),
          offsetX: cdpPtrWin?.x ?? 0,
          offsetY: cdpPtrWin?.y ?? 0,
        });
        const cdp = await requireCdp();
        if (action === 'move') {
          await cdp(
            'Input.dispatchMouseEvent',
            { type: 'mouseMoved', x, y, button: 'none' },
            targetId,
            ptrCdpPort,
          );
        } else if (action === 'click') {
          await dispatchCdpClick(x, y, button as 'left' | 'right' | 'middle', 1, targetId, ptrCdpPort);
        } else if (action === 'dblclick') {
          await dispatchCdpClick(x, y, button as 'left' | 'right' | 'middle', 2, targetId, ptrCdpPort);
        } else if (action === 'down') {
          await cdp(
            'Input.dispatchMouseEvent',
            { type: 'mousePressed', x, y, button, clickCount: 1 },
            targetId,
            ptrCdpPort,
          );
        } else if (action === 'up') {
          await cdp(
            'Input.dispatchMouseEvent',
            { type: 'mouseReleased', x, y, button, clickCount: 1 },
            targetId,
            ptrCdpPort,
          );
        } else if (action === 'drag') {
          const ex = Math.round(endX ?? x);
          const ey = Math.round(endY ?? y);
          const buttonsMask = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
          const dist = Math.hypot(ex - x, ey - y);
          const steps = Math.max(4, Math.min(12, Math.ceil(dist / 24)));
          await cdp(
            'Input.dispatchMouseEvent',
            { type: 'mouseMoved', x, y, button: 'none', buttons: 0, pointerType: 'mouse' },
            targetId,
            ptrCdpPort,
          );
          await cdp(
            'Input.dispatchMouseEvent',
            { type: 'mousePressed', x, y, button, buttons: buttonsMask, clickCount: 1, pointerType: 'mouse' },
            targetId,
            ptrCdpPort,
          );
          await new Promise((r) => setTimeout(r, 25));
          for (let s = 1; s <= steps; s += 1) {
            const t = s / steps;
            await cdp(
              'Input.dispatchMouseEvent',
              {
                type: 'mouseMoved',
                x: Math.round(x + (ex - x) * t),
                y: Math.round(y + (ey - y) * t),
                button,
                buttons: buttonsMask,
                pointerType: 'mouse',
              },
              targetId,
              ptrCdpPort,
            );
            await new Promise((r) => setTimeout(r, 12));
          }
          await new Promise((r) => setTimeout(r, 25));
          await cdp(
            'Input.dispatchMouseEvent',
            { type: 'mouseReleased', x: ex, y: ey, button, buttons: 0, clickCount: 1, pointerType: 'mouse' },
            targetId,
            ptrCdpPort,
          );
        } else if (action === 'wheel') {
          const deltaX = typeof input.deltaX === 'number' ? input.deltaX : 0;
          const deltaY = typeof input.deltaY === 'number' ? input.deltaY : 240;
          await cdp(
            'Input.dispatchMouseEvent',
            { type: 'mouseWheel', x, y, deltaX, deltaY },
            targetId,
            ptrCdpPort,
          );
        } else if (action === 'key') {
          const key = typeof input.key === 'string' ? input.key : '';
          if (!key) return makeFail('ACTION_BLOCKED', 'key is required for ui_pointer key action');
          await dispatchCdpKey(key, targetId, ptrCdpPort);
        } else {
          return makeFail('ACTION_BLOCKED', `Unsupported ui_pointer action: ${action}`);
        }
        return makeOk({
          action: rawAction,
          button,
          channel: 'cdp',
          ...(ptrCdpPort !== undefined ? { cdpPort: ptrCdpPort } : {}),
          ...(ptrGroundedMeta ? { groundedTarget: ptrGroundedMeta } : {}),
          x,
          y,
        });
      }

      if (tool === 'ui_type') {
        const text = typeof input.text === 'string' ? input.text : '';
        const shouldPressEnter = Boolean(input.pressEnter || input.submit || input.press_enter);
        const reqChannel = typeof input.channel === 'string' ? input.channel : 'auto';
        let targetId = typeof input.targetId === 'string' ? input.targetId : undefined;
        const app = typeof input.app === 'string' ? input.app : undefined;
        const windowId = typeof input.windowId === 'string' ? input.windowId : undefined;
        const parsedPort = parseOptionalCdpPortInput(input.cdpPort);
        if (parsedPort.error) return makeFail('ACTION_BLOCKED', parsedPort.error);
        const reqCdpPort = parsedPort.port;
        let activeWin: ReturnType<ShadowCompositor['findWindow']>;

        if (
          shadow &&
          (reqChannel === 'compositor' || (!targetId && reqCdpPort === undefined && reqChannel !== 'cdp'))
        ) {
          const preferHostBrowserForType =
            reqChannel === 'auto' &&
            !windowId &&
            !app &&
            !targetId &&
            reqCdpPort === undefined &&
            shouldPreferHostBrowserSurface();
          if (!preferHostBrowserForType) {
            await shadow.ensureConnected();
            activeWin = findMatchingWindow({ windowId, app });
          }
          const appCdpRoute = resolveCdpRoute(app, activeWin, reqCdpPort);
          const implicitHostBrowserCdp =
            preferHostBrowserForType ||
            (!activeWin &&
              !windowId &&
              appCdpRoute.useCdp &&
              reqChannel !== 'compositor' &&
              (await resolveUseHostBrowserForCdp(reqCdpPort ?? appCdpRoute.cdpPort, targetId)));
          if (!implicitHostBrowserCdp) {
            if (windowId || app) {
              if (!activeWin) {
                return makeFail('WINDOW_NOT_FOUND', `Window not found (${windowId ?? app})`);
              }
              activeWin = await shadow.windowAction({ windowId: activeWin.key }, 'focus');
            }
            const typeRoute = resolveCdpRoute(app, activeWin, reqCdpPort);
            if (reqChannel === 'compositor' || !typeRoute.useCdp) {
              if (activeWin) {
                const tx = Math.round(activeWin.x + activeWin.width * 0.5);
                const ty = Math.round(activeWin.y + activeWin.height * 0.5);
                hooks?.onHighlight?.({
                  x: Math.max(0, tx - 22),
                  y: Math.max(0, ty - 16),
                  width: 44,
                  height: 32,
                  windowKey: activeWin.key,
                  kind: 'type',
                  to: { x: tx, y: ty },
                  label: 'Typing text',
                });
              }
              if (input.clear === true) {
                await shadow.pointerAction({ action: 'key', key: 'ControlLeft+KeyA' });
                await shadow.pointerAction({ action: 'key', key: 'Backspace' });
              }
              const res = await shadow.typeText(text, {
                pressEnter: shouldPressEnter,
                clipboardCopy: vm?.setGuestClipboard ? (t) => vm.setGuestClipboard!(t) : undefined,
                terminalPaste: isTerminalWindowAppId(activeWin?.appId),
                windowKey: activeWin?.key,
              });
              return makeOk({
                channel: 'compositor',
                method: res.method,
                windowId: activeWin?.key ?? null,
                typedLength: text.length,
                cleared: Boolean(input.clear),
                pressEnter: shouldPressEnter,
                submit: shouldPressEnter,
              });
            }
          }
        } else if (shadow && (windowId || app)) {
          await shadow.ensureConnected().catch(() => null);
          activeWin = findMatchingWindow({ windowId, app });
        }

        const cdpRoute = resolveCdpRoute(app, activeWin, reqCdpPort);
        const typeCdpPort = reqCdpPort ?? cdpRoute.cdpPort;
        targetId = await resolveCdpTargetId(targetId, cdpRoute, { app, win: activeWin });
        const useHostBrowserForType = await resolveUseHostBrowserForCdp(typeCdpPort, targetId);
        const cdpTypeWin = await focusWindowForCdpTarget(targetId, typeCdpPort, {
          windowId,
          app,
          win: activeWin,
        });
        await requireCdp();
        const typeSecret =
          input.clear === true
            ? await evalPageHelper<{ protected?: boolean }>(
                CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY,
                CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION,
                [],
                targetId,
                typeCdpPort,
              ).catch(() => null)
            : await evalPageHelper<{ protected?: boolean }>(
                DETECT_DOM_SECRET_FIELD_HELPER_KEY,
                DETECT_DOM_SECRET_FIELD_EXPRESSION,
                [null],
                targetId,
                typeCdpPort,
              ).catch(() => null);
        if (typeSecret?.value?.protected) {
          return makeFail(
            'ACTION_BLOCKED',
            'Password and payment card fields are physically protected from AI input. Call human_takeover so the user can enter credentials directly.',
          );
        }
        if (hooks?.onHighlight) {
          const vp = useHostBrowserForType ? hostBrowser?.getStatus?.()?.viewport : undefined;
          const cxType = cdpTypeWin
            ? Math.round(cdpTypeWin.x + cdpTypeWin.width * 0.5)
            : vp && vp.width > 0
              ? Math.round(vp.width * 0.5)
              : 560;
          const cyType = cdpTypeWin
            ? Math.round(cdpTypeWin.y + cdpTypeWin.height * 0.5)
            : vp && vp.height > 0
              ? Math.round(vp.height * 0.5)
              : 340;
          hooks.onHighlight({
            x: Math.max(0, cxType - 22),
            y: Math.max(0, cyType - 16),
            width: 44,
            height: 32,
            ...(cdpTypeWin?.key
              ? { windowKey: cdpTypeWin.key }
              : useHostBrowserForType
                ? { windowKey: 'host-browser' }
                : {}),
            kind: 'type',
            to: { x: cxType, y: cyType },
            label: 'Typing text',
          });
        }
        const batchCmds: CdpBatchCommand[] = [];
        if (input.clear === true) {
          batchCmds.push(...buildCdpKeyCommands('Control+A'), ...buildCdpKeyCommands('Backspace'));
        }
        const cdpLines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
        for (let i = 0; i < cdpLines.length; i += 1) {
          if (cdpLines[i].length > 0) {
            batchCmds.push({ method: 'Input.insertText', params: { text: cdpLines[i] } });
          }
          if (i < cdpLines.length - 1) {
            batchCmds.push(...buildCdpKeyCommands('Enter'));
          }
        }
        if (shouldPressEnter) {
          batchCmds.push(...buildCdpKeyCommands('Enter'));
        }
        await cdpBatchOrSequential(batchCmds, targetId, typeCdpPort);
        return makeOk({
          channel: 'cdp',
          ...(typeCdpPort !== undefined ? { cdpPort: typeCdpPort } : {}),
          ...(targetId ? { targetId } : {}),
          typedLength: text.length,
          pressEnter: shouldPressEnter,
          submit: shouldPressEnter,
        });
      }

      if (tool === 'ui_screenshot') {
        let targetId = typeof input.targetId === 'string' ? input.targetId : undefined;
        const windowId = typeof input.windowId === 'string' ? input.windowId : undefined;
        const app = typeof input.app === 'string' ? input.app : undefined;
        const parsedPort = parseOptionalCdpPortInput(input.cdpPort);
        if (parsedPort.error) return makeFail('ACTION_BLOCKED', parsedPort.error);
        const reqCdpPort = parsedPort.port;
        const explicitScope =
          typeof input.scope === 'string'
            ? input.scope
            : typeof input.target === 'string'
              ? input.target
              : undefined;
        const scope =
          explicitScope ??
          (targetId || reqCdpPort !== undefined || input.fullPage
            ? 'cdp'
            : windowId || app
              ? 'window'
              : shadow
                ? 'desktop'
                : 'cdp');

        if (shadow && (scope === 'desktop' || scope === 'window')) {
          await shadow.ensureConnected().catch(() => null);
          let winRef: string | undefined;
          let winBounds: { x: number; y: number; width: number; height: number } | undefined;
          let fallbackToCdp = false;
          if (scope === 'desktop' && hostBrowser?.isRunning()) {
            const visibleWaylandWins = shadow
              .windows()
              .filter((w) => !w.minimized && w.width > 0 && w.height > 0);
            if (hostBrowser.shouldPreferForDesktopScreenshot(visibleWaylandWins.length)) {
              fallbackToCdp = true;
            }
          }
          if (scope === 'window') {
            const win = findMatchingWindow({ windowId, app });
            if (!win) {
              const appCdpRoute = resolveCdpRoute(app, undefined, reqCdpPort);
              const implicitCdp =
                !windowId &&
                appCdpRoute.useCdp &&
                (!explicitScope ||
                  (await resolveUseHostBrowserForCdp(reqCdpPort ?? appCdpRoute.cdpPort, targetId)));
              if (implicitCdp) {
                fallbackToCdp = true;
              } else {
                return makeFail('WINDOW_NOT_FOUND', `Window not found (${windowId ?? app ?? 'active'})`);
              }
            } else {
              winRef = win.key;
              winBounds = { x: win.x, y: win.y, width: win.width, height: win.height };
            }
          }
          if (!fallbackToCdp) {
            const rawSaveAs = typeof input.saveAs === 'string' ? input.saveAs.trim() : '';
            const explicitFormat =
              input.format === 'png' || input.format === 'jpeg' ? input.format : undefined;
            await ensureShadowSensitiveRectsInspected(scope, winRef);
            const shadowMaskRects = collectShadowSensitiveRects(scope, winRef, winBounds);
            const wantsPng =
              explicitFormat === 'png' || rawSaveAs.toLowerCase().endsWith('.png');
            const quality =
              typeof input.quality === 'number' && Number.isFinite(input.quality)
                ? Math.max(40, Math.min(95, Math.round(input.quality)))
                : 82;
            const region = parseRegionInput(input.region);
            const shot = await captureShadowImage(winRef, {
              format: wantsPng ? 'png' : 'jpeg',
              quality,
              region,
              redactRects: shadowMaskRects,
            });
            const finalData = shot.data;
            const finalMime = shot.mimeType;
            const finalWidth = shot.width;
            const finalHeight = shot.height;
            const croppedRegion = shot.croppedRegion;
            const fullWidth = shot.fullWidth;
            const fullHeight = shot.fullHeight;
            const redactedCount = shot.redactedCount;
            const dataBase64 = finalData.toString('base64');
            const savedPath = rawSaveAs ? await saveOutPng(finalData, rawSaveAs) : undefined;
            const regionHint = croppedRegion
              ? `Cropped region (${croppedRegion.x}, ${croppedRegion.y}, ${croppedRegion.width}x${croppedRegion.height}) from ${fullWidth}x${fullHeight}; add croppedRegion.x/y to translate coordinates back.`
              : undefined;
            const windowHint =
              scope === 'window' && winRef
                ? `Coordinates measured on this window image are window-relative; pass coordinateSpace="window" with windowId="${winRef}" in ui_pointer/ui_act, or add bounds.x/bounds.y for desktop coordinates.`
                : undefined;
            const coordinateHint = [windowHint, regionHint].filter(Boolean).join(' ') || undefined;
            return makeOk({
              mimeType: finalMime,
              scope,
              coordinateSpace: scope === 'window' ? 'window_pixels' : 'desktop_pixels',
              windowId: winRef ?? null,
              ...(winBounds ? { bounds: winBounds } : {}),
              ...(croppedRegion
                ? {
                    croppedRegion,
                    fullWidth,
                    fullHeight,
                  }
                : {}),
              ...(coordinateHint ? { coordinateHint } : {}),
              width: finalWidth,
              height: finalHeight,
              dataBase64,
              bytes: finalData.length,
              ...(redactedCount > 0 ? { redactedRegions: redactedCount } : {}),
              ...(savedPath ? { savedPath } : {}),
            });
          }
        }

        if (shadow && (windowId || app)) {
          await shadow.ensureConnected().catch(() => null);
        }
        const matchedShotWin =
          shadow && (windowId || app) ? findMatchingWindow({ windowId, app }) : undefined;
        const shotCdpRoute = resolveCdpRoute(app, matchedShotWin, reqCdpPort);
        const shotCdpPort = reqCdpPort ?? shotCdpRoute.cdpPort;
        targetId = await resolveCdpTargetId(targetId, shotCdpRoute, { app, win: matchedShotWin });
        const cdp = await requireCdp();
        const rawCdpSaveAs = typeof input.saveAs === 'string' ? input.saveAs.trim() : '';
        const cdpWantsPng =
          input.format === 'png' ||
          rawCdpSaveAs.toLowerCase().endsWith('.png') ||
          (input.format === undefined && rawCdpSaveAs.length > 0 && !/\.jpe?g$/i.test(rawCdpSaveAs));
        const cdpFormat: 'png' | 'jpeg' = cdpWantsPng ? 'png' : 'jpeg';
        const explicitCdpQuality = typeof input.quality === 'number' && Number.isFinite(input.quality);
        const cdpQuality = explicitCdpQuality
          ? Math.max(40, Math.min(95, Math.round(input.quality as number)))
          : 82;
        const cdpRegion = parseRegionInput(input.region);
        // Never pass `clip` to CDP Page.captureScreenshot for viewport-local region crops:
        // Chromium temporarily resizes the live compositor viewport to the clip box, which
        // leaks resized frames into the live Page.startScreencast stream and flashes the UI.
        // Instead capture full-viewport PNG without `clip` and crop locally in Node.
        const useLocalRegionCrop = Boolean(cdpRegion && !input.fullPage);
        const captureFormat: 'png' | 'jpeg' = useLocalRegionCrop ? 'png' : cdpFormat;
        type SensitiveProbeValue = {
          width: number;
          height: number;
          dpr: number;
          sensitiveRects?: RedactRect[];
        };
        const captureCdpScreenshot = (format: 'png' | 'jpeg', optimizeForSpeed = false) =>
          cdp<{ data?: string }>(
            'Page.captureScreenshot',
            {
              format,
              ...(format === 'jpeg' ? { quality: cdpQuality } : {}),
              ...(format === 'png' && optimizeForSpeed ? { optimizeForSpeed: true } : {}),
              ...(cdpRegion && !useLocalRegionCrop
                ? { clip: { x: cdpRegion.x, y: cdpRegion.y, width: cdpRegion.width, height: cdpRegion.height, scale: 1 } }
                : {}),
              ...(input.fullPage ? { captureBeyondViewport: true } : {}),
            },
            targetId,
            shotCdpPort,
          );

        let shot: Awaited<ReturnType<typeof captureCdpScreenshot>>;
        let vpEval: { targetId?: string | null; value: SensitiveProbeValue } | null = null;
        let cdpFinalFormat: 'png' | 'jpeg' = captureFormat;
        let reusedShotBuf: Buffer | null = null;
        if (captureFormat === 'jpeg') {
          // Probe sensitive inputs before capturing so pages with secrets perform a single
          // lossless PNG capture instead of a wasted speculative JPEG + PNG recapture.
          try {
            vpEval = await evalPageHelper<SensitiveProbeValue>(
              SENSITIVE_RECTS_PROBE_HELPER_KEY,
              SENSITIVE_RECTS_PROBE_EXPRESSION,
              [Boolean(input.fullPage)],
              targetId,
              shotCdpPort,
            );
          } catch (err) {
            return makeFail(
              'SEMANTIC_UNAVAILABLE',
              err instanceof Error ? err.message : 'Failed to probe sensitive fields before screenshot',
            );
          }
          if (!vpEval?.value || typeof vpEval.value !== 'object') {
            return makeFail(
              'SEMANTIC_UNAVAILABLE',
              'Sensitive-field probe returned no result before screenshot',
            );
          }
          const probedRects = Array.isArray(vpEval.value.sensitiveRects)
            ? vpEval.value.sensitiveRects
            : [];
          cdpFinalFormat = probedRects.length > 0 ? 'png' : 'jpeg';
          const cachedShot =
            cdpFinalFormat === 'jpeg' && !cdpRegion && !input.fullPage && shotCdpPort === undefined &&
            hostBrowser?.shouldRouteDefaultCdp() && hostBrowser.isRunning()
              ? hostBrowser.getLatestScreencastJpeg?.(targetId)
              : null;
          if (cachedShot && canReuseScreencastJpeg({ cached: cachedShot, targetId, viewport: vpEval.value, cdpQuality, explicitQuality: explicitCdpQuality })) {
            reusedShotBuf = cachedShot.buffer;
            shot = { ok: true, targetId: cachedShot.targetId ?? targetId ?? null, result: { data: cachedShot.buffer.toString('base64') } };
          } else {
            shot = await captureCdpScreenshot(cdpFinalFormat, cdpFinalFormat === 'png');
          }
        } else {
          // Explicit PNG or viewport-local region crop already requires PNG bytes;
          // run the DOM probe and full-viewport PNG capture in parallel.
          const pngSpeed = shouldOptimizePngForSpeed({
            isIntermediate: useLocalRegionCrop,
            fullPage: Boolean(input.fullPage),
            saveAs: rawCdpSaveAs.length > 0,
            optimizeForSpeed: typeof input.optimizeForSpeed === 'boolean' ? input.optimizeForSpeed : undefined,
          });
          [shot, vpEval] = await Promise.all([
            captureCdpScreenshot('png', pngSpeed),
            evalPageHelper<SensitiveProbeValue>(
              SENSITIVE_RECTS_PROBE_HELPER_KEY,
              SENSITIVE_RECTS_PROBE_EXPRESSION,
              [Boolean(input.fullPage)],
              targetId,
              shotCdpPort,
            ).catch(() => null),
          ]);
        }
        if (!shot.ok || !shot.result?.data) {
          return makeFail('SEMANTIC_UNAVAILABLE', shot.error ?? 'Failed to capture screenshot');
        }
        const rawShotBase64 = shot.result.data;
        const cdpSensitiveRects = Array.isArray(vpEval?.value?.sensitiveRects)
          ? vpEval!.value.sensitiveRects
          : [];
        const vp = vpEval?.value && vpEval.value.width > 0 ? vpEval.value : undefined;
        let finalImgBuf: Buffer | null = reusedShotBuf;
        let finalBase64: string = rawShotBase64;
        let redactedCount = 0;
        if (useLocalRegionCrop && cdpRegion) {
          const processed = await redactAndCropPngAsync(Buffer.from(rawShotBase64, 'base64'), {
            regions: cdpSensitiveRects,
            cropRegion: cdpRegion,
            viewport: vp ? { width: vp.width, height: vp.height } : undefined,
            outputFormat: cdpWantsPng ? 'png' : 'jpeg',
            quality: cdpQuality,
          });
          finalImgBuf = processed.data;
          finalBase64 = finalImgBuf.toString('base64');
          cdpFinalFormat = processed.format;
          redactedCount = processed.redactedCount;
        } else if (cdpSensitiveRects.length > 0) {
          // cdpFinalFormat is guaranteed to be 'png' here (probed upfront for JPEG requests,
          // or captured directly as PNG for explicit PNG requests).
          try {
            const redacted = await redactPngRegionsAsync(Buffer.from(rawShotBase64, 'base64'), cdpSensitiveRects);
            finalImgBuf = redacted.png;
            finalBase64 = finalImgBuf.toString('base64');
            redactedCount = redacted.redactedCount;
          } catch (err) {
            return makeFail(
              'SEMANTIC_UNAVAILABLE',
              err instanceof Error ? err.message : 'Failed to redact sensitive regions in screenshot',
            );
          }
        }
        let savedPath: string | undefined;
        if (rawCdpSaveAs) {
          finalImgBuf ??= Buffer.from(rawShotBase64, 'base64');
          savedPath = await saveOutPng(finalImgBuf, rawCdpSaveAs);
        }
        return makeOk({
          mimeType: cdpFinalFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
          scope: 'cdp',
          coordinateSpace: input.fullPage ? 'cdp_full_page' : 'cdp_viewport',
          targetId: shot.targetId ?? targetId ?? null,
          ...(shotCdpPort !== undefined ? { cdpPort: shotCdpPort } : {}),
          ...(vp
            ? {
                width: vp.width,
                height: vp.height,
                viewport: { width: vp.width, height: vp.height },
                devicePixelRatio: vp.dpr,
              }
            : {}),
          ...(cdpRegion ? { croppedRegion: cdpRegion } : {}),
          ...(matchedShotWin
            ? { bounds: { x: matchedShotWin.x, y: matchedShotWin.y, width: matchedShotWin.width, height: matchedShotWin.height } }
            : {}),
          dataBase64: finalBase64,
          bytes: finalImgBuf ? finalImgBuf.length : Buffer.byteLength(rawShotBase64, 'base64'),
          ...(redactedCount > 0 ? { redactedRegions: redactedCount } : {}),
          ...(savedPath ? { savedPath } : {}),
        });
      }

      if (tool === 'ui_wait') {
        let targetId = typeof input.targetId === 'string' ? input.targetId : undefined;
        const reqApp = typeof input.app === 'string' ? input.app : undefined;
        const parsedPort = parseOptionalCdpPortInput(input.cdpPort);
        if (parsedPort.error) return makeFail('ACTION_BLOCKED', parsedPort.error);
        const reqCdpPort = parsedPort.port;
        const timeoutMs = Math.max(100, Math.min(Number(input.timeoutMs ?? 5000), 30_000));
        if (typeof input.ms === 'number' && input.ms > 0) {
          const waitMs = Math.min(input.ms, 30_000);
          await new Promise((r) => setTimeout(r, waitMs));
          return makeOk({ waitedMs: waitMs }, { settled: true });
        }
        const waitWin =
          typeof input.window === 'string'
            ? input.window
            : typeof input.app === 'string' && !input.text && !input.urlContains && !input.selector
              ? input.app
              : undefined;
        if (waitWin && shadow) {
          const win = await shadow.waitForWindow(waitWin, timeoutMs);
          if (!win) return makeFail('TIMEOUT', `Window ${waitWin} did not appear within ${timeoutMs}ms`);
          return makeOk({ matched: true, windowId: win.key, title: win.title }, { settled: true, focusedWindowId: win.key });
        }
        if (input.settled === true && shadow) {
          const settled = await shadow.waitForSettle(180, timeoutMs);
          return makeOk({ settled }, { settled });
        }

        if (shadow && reqApp) {
          await shadow.ensureConnected().catch(() => null);
        }
        const matchedWaitWin = shadow && reqApp ? findMatchingWindow({ app: reqApp }) : undefined;
        const waitCdpRoute = resolveCdpRoute(reqApp, matchedWaitWin, reqCdpPort);

        // If non-CDP app is specified with `text`, poll AT-SPI tree
        if (
          reqApp &&
          reqCdpPort === undefined &&
          !targetId &&
          !waitCdpRoute.useCdp &&
          typeof input.text === 'string' &&
          vm?.atspiObserve
        ) {
          const needle = input.text;
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const obs = await vm.atspiObserve({ app: reqApp, maxNodes: 80 }).catch(() => null);
            if (obs?.nodes.some((n) => n.name.includes(needle) || n.text.includes(needle))) {
              return makeOk({ matched: true, channel: 'atspi', appName: obs.appName }, { settled: true });
            }
            await new Promise((r) => setTimeout(r, 200));
          }
          return makeFail('TIMEOUT', `ui_wait AT-SPI text "${needle}" did not appear`);
        }

        const waitText = typeof input.text === 'string' ? input.text : '';
        const waitSelector = typeof input.selector === 'string' ? input.selector : '';
        const waitUrlContains = typeof input.urlContains === 'string' ? input.urlContains : '';
        if (waitSelector) {
          const selValidation = validateWaitSelector(waitSelector);
          if (!selValidation.ok) {
            return makeFail('ACTION_BLOCKED', selValidation.reason);
          }
        }
        const waitCdpPort = reqCdpPort ?? waitCdpRoute.cdpPort;
        targetId = await resolveCdpTargetId(targetId, waitCdpRoute, {
          app: reqApp,
          win: matchedWaitWin,
        });
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const remainingMs = Math.max(40, Math.min(4000, deadline - Date.now()));
          let check: {
            targetId?: string | null;
            value?: {
              matched?: boolean;
              invalidSelector?: boolean;
              error?: string;
              url?: string;
              title?: string;
              bodyText?: string;
              hasSelector?: boolean;
            };
          };
          try {
            check = await evalPageHelper(
              CDP_WAIT_CONDITION_HELPER_KEY,
              CDP_WAIT_CONDITION_EXPRESSION,
              [waitText, waitSelector, waitUrlContains, Math.round(remainingMs)],
              targetId,
              waitCdpPort,
            );
          } catch {
            // Context may reset mid-navigation; brief backoff and re-attach on the new document
            await new Promise((r) => setTimeout(r, Math.min(50, Math.max(10, deadline - Date.now()))));
            continue;
          }
          const val = check.value ?? {};
          if (val.invalidSelector) {
            return makeFail(
              'ACTION_BLOCKED',
              `ui_wait selector "${waitSelector}" is not a valid CSS selector: ${val.error ?? 'SyntaxError'}`,
            );
          }
          const textOk = !waitText || String(val.bodyText ?? '').includes(waitText);
          const urlOk = !waitUrlContains || String(val.url ?? '').includes(waitUrlContains);
          const selOk = !waitSelector || Boolean(val.hasSelector);
          if (val.matched === true || (val.matched !== false && textOk && urlOk && selOk)) {
            return makeOk(
              {
                matched: true,
                ...(waitCdpPort !== undefined ? { cdpPort: waitCdpPort } : {}),
                url: val.url ?? '',
                title: val.title ?? '',
              },
              { settled: true },
            );
          }
          if (Date.now() >= deadline) break;
          await new Promise((r) => setTimeout(r, Math.min(40, Math.max(10, deadline - Date.now()))));
        }
        return makeFail('TIMEOUT', 'ui_wait condition did not become true before timeout');
      }

      if (tool === 'shell_exec') {
        if (!vm?.execShell) {
          return makeFail('INTERNAL_ERROR', 'Isolated shell runner not configured');
        }
        return await shellJobManager.executeShellTool({
          execShell: (cmd, opts) => vm.execShell!(cmd, opts),
          input,
          hooks,
          makeOk,
          makeFail: (code, message) => makeFail(code, message),
        });
      }

      if (tool === 'workspace_files') {
        const wsRoot = await resolveWorkspaceRoot();
        const linkedFolders = options.getLinkedFolders?.() ?? [];
        return await executeWorkspaceFilesTool({
          wsRoot,
          input,
          linkedFolders,
          requestHostFolderLink: options.requestHostFolderLink,
          makeOk,
          makeFail,
        });
      }

      return makeFail('ACTION_BLOCKED', `Unsupported tool: ${String(tool)}`);
    } catch (err) {
      return makeFail('INTERNAL_ERROR', (err as Error).message, 'reobserve_first', 'dispatched');
    }
  }

  async function evaluateBrowserJs(input: {
    expression: string;
    targetId?: string;
    app?: string;
    windowId?: string;
    cdpPort?: number;
    awaitPromise?: boolean;
  }): Promise<ToolResponse<unknown>> {
    const blocked = arbiter.guardMcpTool('ui_act', {});
    if (blocked) {
      return blocked;
    }
    const expression = typeof input.expression === 'string' ? input.expression : '';
    if (!expression.trim()) {
      return makeFail('ACTION_BLOCKED', 'hi0.ui.eval requires a non-empty JavaScript expression');
    }
    if (Buffer.byteLength(expression, 'utf8') > 256 * 1024) {
      return makeFail('ACTION_BLOCKED', 'hi0.ui.eval expression exceeds 256 KiB limit');
    }
    try {
      const cdp = await requireCdp();
      if (shadow && (input.windowId || input.app)) {
        await shadow.ensureConnected().catch(() => null);
      }
      const matchedWin =
        input.windowId || input.app
          ? findMatchingWindow({ windowId: input.windowId, app: input.app })
          : shadow?.windows().find((w) => w.focused);
      const cdpRoute = resolveCdpRoute(input.app, matchedWin);
      const effectiveCdpPort =
        typeof input.cdpPort === 'number' && Number.isInteger(input.cdpPort)
          ? input.cdpPort
          : cdpRoute.cdpPort;
      const effectiveTargetId = await resolveCdpTargetId(input.targetId, cdpRoute, {
        app: input.app,
        win: matchedWin,
      });

      const res = await cdp<{
        result?: {
          type?: string;
          subtype?: string;
          value?: unknown;
          unserializableValue?: string;
          description?: string;
        };
        exceptionDetails?: {
          text?: string;
          exception?: { description?: string; value?: unknown };
        };
      }>(
        'Runtime.evaluate',
        {
          expression,
          returnByValue: true,
          awaitPromise: input.awaitPromise !== false,
        },
        effectiveTargetId,
        effectiveCdpPort,
      );
      // Browser JS evaluation may mutate the live DOM without triggering a navigation event
      const evalPortTag = effectiveCdpPort === undefined ? 'pipe' : String(effectiveCdpPort);
      if (effectiveTargetId) {
        invalidateStaticFrames(`cdp:${evalPortTag}:${effectiveTargetId}`);
        invalidateStaticFrames(`cdp:${evalPortTag}:default`);
      } else {
        invalidateStaticFrames(`cdp:${evalPortTag}:`);
      }
      if (!res.ok) {
        return makeFail('ACTION_BLOCKED', redactSecretText(res.error ?? 'CDP Runtime.evaluate failed'));
      }
      if (res.result?.exceptionDetails) {
        const exc = res.result.exceptionDetails;
        const rawErr =
          exc.exception?.description ||
          (typeof exc.exception?.value === 'string' ? exc.exception.value : '') ||
          exc.text ||
          'Browser JavaScript evaluation threw an exception';
        return makeFail('ACTION_BLOCKED', redactSecretText(rawErr));
      }
      const remoteObj = res.result?.result;
      let rawValue: unknown =
        remoteObj && 'value' in remoteObj
          ? remoteObj.value
          : remoteObj?.unserializableValue !== undefined
            ? remoteObj.unserializableValue
            : null;
      rawValue = redactStructuredValue(rawValue, { maxDepth: 20 });
      const serialized = JSON.stringify(rawValue ?? null);
      if (serialized && Buffer.byteLength(serialized, 'utf8') > 256 * 1024) {
        return makeFail(
          'ACTION_BLOCKED',
          `hi0.ui.eval result (${Buffer.byteLength(serialized, 'utf8')} bytes) exceeds 256 KiB limit; slice or summarize inside JS before returning.`,
        );
      }
      return makeOk(rawValue);
    } catch (err) {
      return makeFail('INTERNAL_ERROR', redactSecretText((err as Error).message));
    }
  }

  function getDesktopFrameSignature():
    | { status: 'ok'; commitSeq: number; hash: string }
    | { status: 'blocked' }
    | { status: 'unavailable' } {
    if (arbiter.guardMcpTool('ui_screenshot')) {
      return { status: 'blocked' };
    }
    if (hostBrowser?.isRunning()) {
      const visibleWaylandWins =
        shadow && shadow.isConnected()
          ? shadow.windows().filter((w) => !w.minimized && w.width > 0 && w.height > 0)
          : [];
      if (hostBrowser.shouldPreferForDesktopScreenshot(visibleWaylandWins.length)) {
        const latest = hostBrowser.getLatestScreencastJpeg?.();
        if (
          latest &&
          typeof latest.seq === 'number' &&
          typeof latest.hash === 'string' &&
          Date.now() - latest.updatedAt <= 10_000
        ) {
          return {
            status: 'ok',
            commitSeq: latest.seq,
            hash: latest.hash,
          };
        }
        return { status: 'unavailable' };
      }
    }
    if (!shadow || !shadow.isConnected()) {
      return { status: 'unavailable' };
    }
    if (typeof shadow.getDesktopFrameDigest !== 'function') {
      return { status: 'unavailable' };
    }
    try {
      const digest = shadow.getDesktopFrameDigest();
      if (!digest) {
        return { status: 'unavailable' };
      }
      return { status: 'ok', commitSeq: digest.commitSeq, hash: digest.hash };
    } catch {
      return { status: 'unavailable' };
    }
  }

  async function getDesktopDomStateSignature(): Promise<
    | { status: 'ok'; hash: string; targetId: string | null }
    | { status: 'blocked' }
    | { status: 'unavailable' }
  > {
    if (arbiter.guardMcpTool('ui_screenshot')) {
      return { status: 'blocked' };
    }
    if (!hostBrowser?.isRunning() || typeof hostBrowser.cdpCommand !== 'function') {
      return { status: 'unavailable' };
    }
    const visibleWaylandWins =
      shadow && shadow.isConnected()
        ? shadow.windows().filter((w) => !w.minimized && w.width > 0 && w.height > 0)
        : [];
    if (!hostBrowser.shouldPreferForDesktopScreenshot(visibleWaylandWins.length)) {
      return { status: 'unavailable' };
    }
    const activeTargetId = hostBrowser.getActiveTabId?.() ?? undefined;
    try {
      const res = await hostBrowser.cdpCommand<{
        result?: { value?: Record<string, unknown> };
        exceptionDetails?: { text?: string };
      }>(
        'Runtime.evaluate',
        {
          expression: DOM_STATE_FINGERPRINT_PROBE_EXPRESSION,
          returnByValue: true,
          awaitPromise: false,
          timeout: 250,
        },
        activeTargetId,
      );
      if (!res.ok || res.result?.exceptionDetails) {
        return { status: 'unavailable' };
      }
      const probe = res.result?.result?.value;
      if (!probe || typeof probe !== 'object' || probe.unavailable === true) {
        return { status: 'unavailable' };
      }
      const resolvedTargetId = res.targetId ?? activeTargetId ?? null;
      const hash = createHash('sha256')
        .update(JSON.stringify({ targetId: resolvedTargetId, probe }))
        .digest('hex');
      return { status: 'ok', hash, targetId: resolvedTargetId };
    } catch {
      return { status: 'unavailable' };
    }
  }

  async function probeBatchUiState(
    assertion: ActionBatchPreStepAssertion,
    _opts?: { userId?: string; sessionId?: string },
  ): Promise<ActionBatchUiProbeState> {
    if (arbiter.guardMcpTool('ui_observe')) {
      return assertion.requireNoActiveDialog ? { activeDialog: 'HUMAN_IN_CONTROL' } : {};
    }
    const needUrl = Boolean(assertion.urlIncludes);
    const needTitle = Boolean(assertion.titleIncludes);
    const needDialog = assertion.requireNoActiveDialog === true;
    const reqRef =
      typeof assertion.requireRefPresent === 'string' && assertion.requireRefPresent.trim()
        ? assertion.requireRefPresent
        : undefined;
    const needFrameDigest = Boolean(assertion.requireFrameDigest);

    if (!needUrl && !needTitle && !needDialog && !reqRef && !needFrameDigest) {
      return {};
    }

    let frameDigest: string | null | undefined;
    if (needFrameDigest) {
      const sig = getDesktopFrameSignature();
      frameDigest = sig.status === 'ok' ? sig.hash : null;
    }

    const currentEpoch = arbiter.getSnapshot().epoch;
    const parsedRef = reqRef ? parseNodeRef(reqRef) : null;
    const snapRecord = parsedRef ? snapshots.get(parsedRef.snapId) : undefined;
    const latestForScope = snapRecord ? latestSnapByScope.get(snapRecord.scopeKey) : undefined;
    const resolvedNode =
      parsedRef &&
      snapRecord &&
      snapRecord.epoch === currentEpoch &&
      (!latestForScope || latestForScope === parsedRef.snapId)
        ? snapRecord.nodes.get(parsedRef.nodeId)
        : undefined;
    const hubRefValid = Boolean(parsedRef && snapRecord && resolvedNode);

    // If only requireRefPresent (and optionally requireFrameDigest) was requested and the hub
    // already knows the ref is missing/expired/superseded, short-circuit without any RPC.
    if (!needUrl && !needTitle && !needDialog && reqRef && !hubRefValid) {
      return {
        ...(needFrameDigest ? { frameDigest } : {}),
        visibleRefs: new Set<string>(),
      };
    }

    const matchedWin = shouldPreferHostBrowserSurface() ? undefined : findMatchingWindow({});
    const cdpRoute = resolveCdpRoute(undefined, matchedWin, undefined);
    const useAtspi =
      (hubRefValid && snapRecord?.channel === 'atspi') ||
      (Boolean(matchedWin) && !cdpRoute.useCdp && !(hubRefValid && snapRecord?.channel === 'cdp'));

    if (useAtspi) {
      const visibleRefs = new Set<string>();
      let title: string | undefined;
      let activeDialog: string | null | undefined;
      if (needTitle || needDialog || (reqRef && hubRefValid)) {
        if (vm?.atspiObserve) {
          try {
            const res = await vm.atspiObserve({
              app: snapRecord?.appName ?? matchedWin?.appId,
              windowTitle: matchedWin?.title || undefined,
              maxNodes: 80,
            });
            if (res.ok) {
              if (needTitle) {
                title = res.windowTitle || matchedWin?.title || '';
              }
              if (needDialog && res.modalBlocking === true) {
                activeDialog =
                  typeof res.modalTitle === 'string' && res.modalTitle.trim()
                    ? res.modalTitle.trim().slice(0, 64)
                    : 'modal';
              }
              if (reqRef && hubRefValid && resolvedNode && Array.isArray(res.nodes)) {
                const targetPath = resolvedNode.atspiPath;
                const found = res.nodes.some((raw) => {
                  if (Array.isArray(targetPath) && targetPath.length > 0) {
                    return (
                      Array.isArray(raw.path) &&
                      raw.path.length === targetPath.length &&
                      raw.path.every((v, idx) => v === targetPath[idx])
                    );
                  }
                  return raw.role === resolvedNode.role && raw.name === resolvedNode.name;
                });
                if (found) {
                  visibleRefs.add(reqRef);
                }
              }
            }
          } catch {
            // Fail closed on AT-SPI probe error without mutating runtime state
          }
        } else if (needTitle && matchedWin?.title) {
          title = matchedWin.title;
        }
      }
      return {
        ...(needTitle && title !== undefined ? { title } : {}),
        ...(needDialog && activeDialog ? { activeDialog } : {}),
        ...(needFrameDigest ? { frameDigest } : {}),
        ...(reqRef ? { visibleRefs } : {}),
      };
    }

    // CDP surface path (strictly read-only: never cold-launch host browser or mutate snapshots/refs)
    const effectiveCdpPort =
      (hubRefValid && snapRecord?.channel === 'cdp' ? snapRecord.cdpPort : undefined) ??
      cdpRoute.cdpPort;

    if (
      effectiveCdpPort === undefined &&
      !matchedWin &&
      hostBrowser?.shouldRouteDefaultCdp() &&
      !hostBrowser.isRunning()
    ) {
      const vmTargets = canProbeVmCdpTargets()
        ? await getCachedVmCdpTargets().catch(() => [])
        : [];
      if (vmTargets.length === 0) {
        return {
          ...(needFrameDigest ? { frameDigest } : {}),
          ...(reqRef ? { visibleRefs: new Set<string>() } : {}),
        };
      }
    }

    const explicitTargetId =
      hubRefValid && snapRecord?.channel === 'cdp' ? snapRecord.targetId : undefined;
    const effectiveTargetId = await resolveCdpTargetId(explicitTargetId, cdpRoute, {
      win: matchedWin,
    });

    if (needDialog && effectiveCdpPort === undefined && hostBrowser?.getDialogLogs) {
      try {
        const dialogLogs = hostBrowser.getDialogLogs({
          targetId: effectiveTargetId,
          limit: 5,
        });
        const pendingDialog = dialogLogs.entries.find((e) => e.handled === false);
        if (pendingDialog) {
          const label = (pendingDialog.message || pendingDialog.type || 'javascript_dialog')
            .trim()
            .slice(0, 64);
          return {
            activeDialog: label || 'javascript_dialog',
            ...(needFrameDigest ? { frameDigest } : {}),
            ...(reqRef ? { visibleRefs: new Set<string>() } : {}),
          };
        }
      } catch {
        // Ignore dialog log read errors and fall through to DOM dialog check
      }
    }

    const needDomProbe = needUrl || needTitle || needDialog || (Boolean(reqRef) && hubRefValid);
    if (!needDomProbe) {
      return {
        ...(needFrameDigest ? { frameDigest } : {}),
        ...(reqRef ? { visibleRefs: new Set<string>() } : {}),
      };
    }

    const probeArgs = {
      ...(needUrl ? { needUrl: true } : {}),
      ...(needTitle ? { needTitle: true } : {}),
      ...(needDialog ? { needDialog: true } : {}),
      ...(reqRef && hubRefValid && parsedRef
        ? { ref: { snapId: parsedRef.snapId, nodeId: parsedRef.nodeId } }
        : {}),
    };

    try {
      const evaluated = await evalPageHelper<{
        url?: string;
        title?: string;
        activeDialog?: string | null;
        refPresent?: boolean;
      }>(
        BATCH_ASSERT_PROBE_HELPER_KEY,
        BATCH_ASSERT_PROBE_EXPRESSION,
        [probeArgs],
        effectiveTargetId,
        effectiveCdpPort,
      );
      const val =
        evaluated.value && typeof evaluated.value === 'object' ? evaluated.value : {};
      const visibleRefs = new Set<string>();
      if (reqRef && hubRefValid && val.refPresent === true) {
        visibleRefs.add(reqRef);
      }
      return {
        ...(needUrl && typeof val.url === 'string' ? { url: val.url } : {}),
        ...(needTitle
          ? {
              title:
                typeof val.title === 'string' && val.title
                  ? val.title
                  : matchedWin?.title ?? '',
            }
          : {}),
        ...(needDialog && typeof val.activeDialog === 'string' && val.activeDialog.trim()
          ? { activeDialog: val.activeDialog.trim() }
          : {}),
        ...(needFrameDigest ? { frameDigest } : {}),
        ...(reqRef ? { visibleRefs } : {}),
      };
    } catch {
      return {
        ...(needFrameDigest ? { frameDigest } : {}),
        ...(reqRef ? { visibleRefs: new Set<string>() } : {}),
      };
    }
  }

  function close(): void {
    const unsub = unsubscribeHostBrowserNavigation;
    unsubscribeHostBrowserNavigation = undefined;
    const unsubScreencast = unsubscribeHostBrowserScreencast;
    unsubscribeHostBrowserScreencast = undefined;
    try {
      unsub?.();
      unsubScreencast?.();
    } catch {
      // Ignore cleanup errors
    }
    shellJobManager.close();
  }

  return {
    executeTool,
    evaluateBrowserJs,
    probeBatchUiState,
    getDesktopFrameSignature,
    getDesktopDomStateSignature,
    close,
  };
}
