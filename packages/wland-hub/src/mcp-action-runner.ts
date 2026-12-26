import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  normalizeDesktopWidget,
  type DesktopCustomizationPatch,
  type DesktopCustomizationState,
  type DesktopWidgetItem,
} from '@hi0/managed-agent';
import type {
  ErrorCode,
  HubServerEvent,
  McpToolName,
  ToolResponse,
} from '@hi0/protocol';
import {
  describeMcpToolCall,
  diffWorkspaceTree,
  formatToolInputPreview,
  formatToolResultPreview,
  inferActionTier,
  parseWorkDeclaration,
  snapshotWorkspaceTree,
  type ActivityEntry,
  type ActivitySessionTracker,
  type ActivityStreamEvent,
  type OutputOwnerInfo,
} from './activity.js';
import type { InputArbiter } from './arbiter.js';
import { isAllowedCodeModeRpcMethod, type CodeModeDispatcher } from './code-mode-bridge.js';
import {
  CODE_MODE_DEFAULT_TIMEOUT_MS,
  CODE_MODE_MAX_TIMEOUT_MS,
} from './code-mode-mcp.js';
import { searchCodeModeRecipes } from './code-mode-recipes.js';
import { getSdkQuickReference } from './code-mode-sdk.js';
import { formatCompactWindows, type CompactWindowEntry } from './compact-snapshot.js';
import { computeExternalAgentIdleYieldMs } from './control-coordinator.js';
import type { DeclaredOutputsStore } from './declared-outputs.js';
import { validateHostBrowserNavigationUrl } from './host-browser-manager.js';
import type { HostBrowserLike, HostBrowserRuntimeBridge } from './host-browser-routes.js';
import {
  buildReflexSearchUrl,
  isBlankOrNewTabPageUrl,
  isDomPageSummaryReady,
  isSearchEnginePageUrl,
  normalizeComparableUrl,
  READ_PAGE_SUMMARY_EXPR,
  sanitizeCompactPageSummary,
  type RawDomPageSummary,
} from './managed-live-reflex.js';
import type { McpAppHostProfile } from './mcp-app.js';
import type { createMcpRuntime, HostFolderLinkApprovalResult } from './mcp-runtime.js';
import type { NetworkEgressPolicy } from './network-egress.js';
import { redactSecretText, redactStructuredValue } from './redaction.js';
import type { ShadowCompositor } from './shadow-compositor.js';
import type { ShellRunRegistry } from './shell-stream.js';
import type { ShellWakeTrigger } from './shell-wake.js';
import type { LinkedHostFolder, SpaceState } from './space-config.js';
import type { OsUser, OsUserManager } from './users.js';

const OPEN_SOURCES_TAB_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

const MAX_OUTPUT_TAIL_CHARS = 16_000;
const MAX_ACTIVITY_ENTRIES = 500;

export interface McpToolCallMeta {
  client?: string;
  userId?: string;
  token?: string;
  sessionId?: string;
  hostProfile?: McpAppHostProfile;
  turnId?: string;
  turnTitle?: string;
  phaseTitle?: string;
  nestedCodeMode?: boolean;
  /** True ONLY for in-process trusted callers (built-in runner / local console REST). */
  trustedInternalAdmin?: boolean;
  /** Aborted when the MCP caller cancels the request or disconnects. */
  signal?: AbortSignal;
}

export function createMcpActionRunner(deps: {
  autoYieldOnAgentTask: boolean;
  configuredExternalAgentIdleYieldMs?: number;
  workspaceDir?: string;
  arbiter: InputArbiter;
  osUsers: OsUserManager;
  shellRuns: ShellRunRegistry;
  declaredOutputs: DeclaredOutputsStore;
  outputOwners: Map<string, OutputOwnerInfo>;
  activityLog: ActivityEntry[];
  activeCodeModeAborts: Set<AbortController>;
  getMcpRuntime: () => ReturnType<typeof createMcpRuntime>;
  getHostBrowser?: () => HostBrowserLike | null;
  getHostBrowserBridge?: () => HostBrowserRuntimeBridge | null;
  getDevPortProxy?: () => {
    setAlias(name: string, port: number): { ok: boolean; alias?: string; port?: number; error?: string };
    removeAlias(name: string): boolean;
    allowOAuthCallback(
      port: number,
      ttlMs?: number,
    ): {
      ok: boolean;
      port?: number;
      expiresAt?: number;
      ttlSeconds?: number;
      callbackOrigin?: string;
      error?: string;
    };
    revokeOAuthCallback(port: number): boolean;
  } | null;
  getHubPort?: () => number;
  getDesktopCustomization?: () => {
    getDesktopCustomization(): DesktopCustomizationState;
    updateDesktopCustomization(patch: DesktopCustomizationPatch): DesktopCustomizationState;
  } | null;
  getShadow: () => ShadowCompositor | undefined;
  getSessionTracker: () => ActivitySessionTracker | null;
  getCurrentSpaceState: () => SpaceState;
  getEffectiveSpaceRoots: () => LinkedHostFolder[];
  getNetworkEgressPolicy: () => NetworkEgressPolicy;
  getOrCreateCodeModeDispatcher: () => CodeModeDispatcher | null;
  recordMcpClient: (clientName: string | undefined) => string;
  listOutputsWithOwners: (
    wsRoot: string | undefined,
    limit?: number,
  ) => ReturnType<DeclaredOutputsStore['listAsync']>;
  findLinkedFolderForHostPath: (
    rawInput: string,
  ) =>
    | { approved: true; hostPath: string; containerPath: string; name: string; readOnly: boolean; alreadyInSpace: boolean }
    | { approved: false; hostPath?: string; error?: string };
  requestHostFolderLinkFromMcp: (req: {
    hostPath: string;
    name?: string;
    reason?: string;
    client?: string;
    hostProfile?: McpAppHostProfile;
    sessionKey?: string;
  }) => Promise<HostFolderLinkApprovalResult>;
  isFolderApprovalTakeoverActive: () => boolean;
  setFolderApprovalTakeoverActive: (active: boolean) => void;
  hasPendingFolderLinkRequests: () => boolean;
  cancelAllPendingFolderLinkRequests: (reason: string) => void;
  getLastHumanClientId: () => string;
  setLastHumanClientId: (clientId: string) => void;
  clearExternalAgentIdleTimer: () => void;
  settleExternalAgentIdle?: () => boolean;
  incrementActiveExternalAgentTools: () => void;
  decrementActiveExternalAgentTools: () => number;
  scheduleExternalAgentIdleYield: (delayMs: number) => void;
  nextSeq: () => number;
  makeStateEvent: () => HubServerEvent;
  broadcastControlEvent: (ev: HubServerEvent) => void;
  broadcastActivityEvent: (ev: ActivityStreamEvent) => void;
  hasActivitySubscribers?: () => boolean;
  onAgentCursor?: (cursor: {
    x: number;
    y: number;
    width?: number;
    height?: number;
    kind?: string;
    from?: { x: number; y: number };
    to?: { x: number; y: number };
    windowKey?: string;
    agentName?: string;
    agentColor?: string;
    label?: string;
  }) => void;
  onAgentPhaseLabel?: (label: string, agentName?: string, agentColor?: string) => void;
  getLiveViewerCount?: () => number;
  onRequestShellWindowWake?: (req: {
    hostProfile?: McpAppHostProfile;
    trigger: ShellWakeTrigger;
    sessionKey?: string;
  }) => void;
  snapshotWorkspaceTree?: typeof snapshotWorkspaceTree;
}) {
  let actionSeq = 0;
  let pendingPostActionJobs = 0;
  let postActionEmitChain: Promise<void> = Promise.resolve();
  const takeWorkspaceSnapshot = deps.snapshotWorkspaceTree ?? snapshotWorkspaceTree;

  const BROWSER_OBSERVE_RPC_METHODS = new Set<string>([
    '__hi0_browser_console__',
    '__hi0_browser_network__',
    '__hi0_browser_dialogs__',
    '__hi0_browser_eval__',
    '__hi0_browser_open_sources__',
  ]);

  const WORKSPACE_MUTATING_RPC_METHODS = new Set<string>([
    '__hi0_deliver__',
    '__hi0_dev_port_expose__',
    '__hi0_dev_port_unexpose__',
    '__hi0_oauth_callback__',
    '__hi0_desktop_customize__',
  ]);

  async function runMcpTool(
    tool: McpToolName,
    input: Record<string, unknown>,
    meta?: McpToolCallMeta,
  ): Promise<ToolResponse<unknown>> {
    actionSeq += 1;
    const actionId = `act_${actionSeq}`;
    const startedAt = Date.now();
    const intentEpoch = deps.arbiter.getSnapshot().epoch;

    const rawToken = meta?.token?.trim() || '';
    const tokenUser = rawToken ? deps.osUsers.resolveByToken(rawToken) : null;
    if (rawToken && !tokenUser) {
      const snap = deps.arbiter.getSnapshot();
      return {
        ok: false,
        error: {
          code: 'ACTION_BLOCKED',
          message: 'Invalid or revoked Hi0 user token.',
        },
        epoch: intentEpoch,
        controlState: snap.state,
        disposition: { delivery: 'not_delivered', retry: 'safe' },
      };
    }
    const rawIdentity = (meta?.userId || meta?.client || '').trim();
    let resolvedOsUser: OsUser | null = tokenUser;
    if (!resolvedOsUser) {
      if (meta?.trustedInternalAdmin) {
        resolvedOsUser = deps.osUsers.get('admin')!;
      } else {
        resolvedOsUser = deps.osUsers.resolveExisting(rawIdentity);
      }
    }
    if (!resolvedOsUser) {
      const snap = deps.arbiter.getSnapshot();
      return {
        ok: false,
        error: {
          code: 'ACTION_BLOCKED',
          message: `Agent user "${rawIdentity}" is not registered in Hi0. Complete human-confirmed connection setup in Hi0 first.`,
        },
        epoch: intentEpoch,
        controlState: snap.state,
        disposition: { delivery: 'not_delivered', retry: 'safe' },
      };
    }
    const osUser: OsUser = resolvedOsUser;

    const workDeclaration = parseWorkDeclaration(input.declare);
    const sessionTracker = deps.getSessionTracker();
    const shadow = deps.getShadow();
    const currentSpaceState = deps.getCurrentSpaceState();

    let defaultSessionCwd = '/workspace';
    const effectiveInput: Record<string, unknown> = { ...input };
    delete effectiveInput.declare;
    if (
      tool === 'shell_exec' &&
      (typeof effectiveInput.cwd !== 'string' || !effectiveInput.cwd.trim())
    ) {
      effectiveInput.cwd = defaultSessionCwd;
    }
    if (tool === 'workspace_files' && effectiveInput.action === 'link_host_folder') {
      effectiveInput._client = meta?.client || osUser.displayName || 'External Agent';
      if (meta?.hostProfile) {
        effectiveInput._hostProfile = meta.hostProfile;
      }
      effectiveInput._sessionKey = meta?.sessionId || osUser.id;
    }

    const tier = inferActionTier(tool, effectiveInput);
    const { summary, summaryI18n } = describeMcpToolCall(tool, effectiveInput);
    const client = deps.recordMcpClient(
      meta?.client === 'hi0-builtin' ? 'hi0-builtin' : meta?.client || osUser.id,
    );

    const access = deps.osUsers.checkToolAccess(osUser, tool, effectiveInput);
    if (!access.allowed) {
      const deniedResult: ToolResponse<unknown> = {
        ok: false,
        epoch: intentEpoch,
        controlState: deps.arbiter.getSnapshot().state,
        error: { code: 'ACTION_BLOCKED', message: access.reason ?? 'Permission denied' },
        disposition: { delivery: 'not_delivered', retry: 'safe' },
      };
      const deniedFinishedAt = Date.now();
      const deniedEntry: ActivityEntry = {
        actionId,
        client,
        userId: osUser.id,
        userDisplayName: osUser.displayName,
        userColor: osUser.color,
        ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
        tier,
        tool,
        summary: tool === 'shell_exec' ? redactSecretText(summary) : summary,
        ...(summaryI18n ? { summaryI18n } : {}),
        status: 'blocked',
        startedAt,
        finishedAt: deniedFinishedAt,
        elapsedMs: deniedFinishedAt - startedAt,
        errorCode: 'ACTION_BLOCKED',
        errorMessage: access.reason,
        outputTail: '',
      };
      deps.activityLog.unshift(deniedEntry);
      if (deps.activityLog.length > MAX_ACTIVITY_ENTRIES) {
        deps.activityLog.length = MAX_ACTIVITY_ENTRIES;
      }
      deps.broadcastActivityEvent({ type: 'activity.start', entry: { ...deniedEntry } });
      deps.broadcastActivityEvent({ type: 'activity.done', entry: { ...deniedEntry } });
      return deniedResult;
    }

    deps.osUsers.touch(osUser.id, true);

    // Apply any explicit work declaration (e.g. `declare: { action: "new_session" }`) BEFORE
    // peeking live metadata so `peekLiveMeta` never creates an orphan inferred session beforehand.
    const declaredMeta =
      workDeclaration && sessionTracker
        ? sessionTracker.applyDeclaration(workDeclaration, {
            sessionId: meta?.sessionId,
            client,
            userId: osUser.id,
            userDisplayName: osUser.displayName,
            userColor: osUser.color,
            title: meta?.turnTitle || summary,
          })
        : undefined;

    const liveTracePreview = sessionTracker?.peekLiveMeta({
      client,
      userId: osUser.id,
      userDisplayName: osUser.displayName,
      userColor: osUser.color,
      sessionId: declaredMeta?.sessionId ?? meta?.sessionId,
      title: meta?.turnTitle || summary,
    });
    const startLiveHierarchy = liveTracePreview?.liveHierarchy ?? declaredMeta?.liveHierarchy;

    const entry: ActivityEntry = {
      actionId,
      client,
      userId: osUser.id,
      userDisplayName: osUser.displayName,
      userColor: osUser.color,
      ...(liveTracePreview?.sessionId ?? declaredMeta?.sessionId ?? meta?.sessionId
        ? { sessionId: liveTracePreview?.sessionId ?? declaredMeta?.sessionId ?? meta?.sessionId }
        : {}),
      ...(liveTracePreview?.traceId ?? declaredMeta?.traceId
        ? { traceId: liveTracePreview?.traceId ?? declaredMeta?.traceId }
        : {}),
      ...(liveTracePreview?.traceTitle ?? declaredMeta?.traceTitle
        ? { traceTitle: liveTracePreview?.traceTitle ?? declaredMeta?.traceTitle }
        : {}),
      ...(liveTracePreview?.turnId ?? declaredMeta?.turnId
        ? { turnId: liveTracePreview?.turnId ?? declaredMeta?.turnId }
        : {}),
      ...(liveTracePreview?.turnTitle ?? declaredMeta?.turnTitle
        ? { turnTitle: liveTracePreview?.turnTitle ?? declaredMeta?.turnTitle }
        : {}),
      ...(liveTracePreview?.traceSource ?? declaredMeta?.traceSource
        ? { traceSource: liveTracePreview?.traceSource ?? declaredMeta?.traceSource }
        : {}),
      ...(liveTracePreview?.phaseId ? { phaseId: liveTracePreview.phaseId } : {}),
      ...(liveTracePreview?.phaseKind ? { phaseKind: liveTracePreview.phaseKind } : {}),
      ...(liveTracePreview?.phaseTitle || meta?.phaseTitle
        ? { phaseTitle: liveTracePreview?.phaseTitle || meta?.phaseTitle }
        : {}),
      ...(typeof liveTracePreview?.phaseStepCount === 'number'
        ? { phaseStepCount: liveTracePreview.phaseStepCount }
        : {}),
      ...(typeof liveTracePreview?.phaseElapsedMs === 'number'
        ? { phaseElapsedMs: liveTracePreview.phaseElapsedMs }
        : {}),
      tier,
      tool,
      summary: tool === 'shell_exec' ? redactSecretText(summary) : summary,
      ...(summaryI18n ? { summaryI18n } : {}),
      ...(tool === 'shell_exec' && typeof effectiveInput.command === 'string'
        ? {
            command: redactSecretText(effectiveInput.command),
            cwd:
              typeof effectiveInput.cwd === 'string' && effectiveInput.cwd.trim()
                ? effectiveInput.cwd.trim()
                : defaultSessionCwd,
          }
        : {}),
      ...(tool === 'hi0_execute' && typeof effectiveInput.code === 'string'
        ? {
            language:
              typeof effectiveInput.language === 'string' &&
              effectiveInput.language.trim().toLowerCase() === 'javascript'
                ? ('javascript' as const)
                : ('python' as const),
            code: redactSecretText(effectiveInput.code).slice(0, 8_000),
            cwd:
              typeof effectiveInput.cwd === 'string' && effectiveInput.cwd.trim()
                ? effectiveInput.cwd.trim()
                : defaultSessionCwd,
          }
        : {}),
      ...(() => {
        const rawPreview = formatToolInputPreview(tool, effectiveInput);
        return rawPreview ? { inputPreview: redactSecretText(rawPreview) } : {};
      })(),
      status: 'running',
      startedAt,
      outputTail: '',
    };
    deps.activityLog.unshift(entry);
    if (deps.activityLog.length > MAX_ACTIVITY_ENTRIES) {
      deps.activityLog.length = MAX_ACTIVITY_ENTRIES;
    }

    const wsFilesAction =
      tool === 'workspace_files' && typeof effectiveInput.action === 'string'
        ? effectiveInput.action
        : '';
    const isMutatingWorkspaceFiles =
      tool === 'workspace_files' &&
      (wsFilesAction === 'write' ||
        wsFilesAction === 'edit' ||
        wsFilesAction === 'mkdir' ||
        wsFilesAction === 'copy');
    const hasScreenshotSaveAs =
      tool === 'ui_screenshot' &&
      typeof effectiveInput.saveAs === 'string' &&
      effectiveInput.saveAs.trim().length > 0;
    const isNestedCodeMode = Boolean(meta?.nestedCodeMode);
    const shouldDiffWorkspace =
      !isNestedCodeMode &&
      (tool === 'shell_exec' ||
        tool === 'hi0_execute' ||
        isMutatingWorkspaceFiles ||
        hasScreenshotSaveAs);
    const wsBeforePromise = shouldDiffWorkspace
      ? takeWorkspaceSnapshot(currentSpaceState.spaceDir || deps.workspaceDir).catch(
          () => new Map<string, { mtimeMs: number; size: number }>(),
        )
      : null;

    deps.broadcastControlEvent({
      type: 'action.intent',
      seq: deps.nextSeq(),
      epoch: intentEpoch,
      actionId,
      tier,
      tool,
      summary,
      ...(summaryI18n ? { summaryI18n } : {}),
    });
    deps.broadcastActivityEvent({
      type: 'activity.start',
      entry: { ...entry },
      ...(startLiveHierarchy ? { liveHierarchy: startLiveHierarchy } : {}),
    });

    let pendingOut = '';
    let pendingErr = '';
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushChunks = () => {
      flushTimer = null;
      if (pendingOut) {
        const chunk = pendingOut;
        pendingOut = '';
        deps.broadcastActivityEvent({ type: 'activity.chunk', actionId, stream: 'stdout', chunk });
      }
      if (pendingErr) {
        const chunk = pendingErr;
        pendingErr = '';
        deps.broadcastActivityEvent({ type: 'activity.chunk', actionId, stream: 'stderr', chunk });
      }
    };

    const isForegroundShellCommand =
      tool === 'shell_exec' &&
      typeof effectiveInput.command === 'string' &&
      effectiveInput.command.trim().length > 0 &&
      effectiveInput.background !== true &&
      !effectiveInput.jobAction;
    let fgShellController: AbortController | null = null;
    let fgShellRunId: string | null = null;
    let onCallerAbortShell: (() => void) | null = null;

    const appendOutput = (stream: 'stdout' | 'stderr', rawChunk: string) => {
      if (!rawChunk) return;
      const chunk = redactSecretText(rawChunk);
      entry.outputTail = (entry.outputTail + chunk).slice(-MAX_OUTPUT_TAIL_CHARS);
      if (fgShellRunId) {
        deps.shellRuns.appendChunk(fgShellRunId, stream, rawChunk);
      }
      if (stream === 'stdout') pendingOut += chunk;
      else pendingErr += chunk;
      if (!flushTimer) {
        flushTimer = setTimeout(flushChunks, 100);
      }
    };

    const isBuiltinToolCall = meta?.client === 'hi0-builtin';

    {
      const preSnap = deps.arbiter.getSnapshot();
      const isFolderApprovalContinuation =
        deps.isFolderApprovalTakeoverActive() &&
        deps.hasPendingFolderLinkRequests() &&
        preSnap.state === 'AWAITING_HUMAN' &&
        (tool === 'hi0_search' ||
          tool === 'hi0_execute' ||
          (tool === 'workspace_files' && effectiveInput.action === 'link_host_folder'));
      const isContinuationWait =
        (tool === 'human_takeover' && preSnap.state === 'AWAITING_HUMAN') ||
        isFolderApprovalContinuation;
      if (
        !isContinuationWait &&
        (preSnap.state === 'PAUSED' ||
          preSnap.state === 'AWAITING_HUMAN' ||
          (preSnap.state === 'HUMAN_TAKEOVER' && preSnap.locked))
      ) {
        const blockedRes: ToolResponse<unknown> = {
          ok: false,
          epoch: preSnap.epoch,
          controlState: preSnap.state,
          error: {
            code: 'HUMAN_IN_CONTROL',
            message:
              preSnap.state === 'PAUSED'
                ? 'Session is paused by human'
                : 'Human has locked control of Hi0; agent tool calls are blocked until unlocked.',
          },
          disposition: { delivery: 'not_delivered', retry: 'safe' },
        };
        const blockedAt = Date.now();
        entry.status = 'blocked';
        entry.finishedAt = blockedAt;
        entry.elapsedMs = blockedAt - startedAt;
        entry.errorCode = 'HUMAN_IN_CONTROL';
        entry.errorMessage = blockedRes.error?.message;
        deps.broadcastActivityEvent({
          type: 'activity.blocked',
          actionId,
          client,
          userId: osUser.id,
          userDisplayName: osUser.displayName,
          userColor: osUser.color,
          tool,
          summary,
          ...(summaryI18n ? { summaryI18n } : {}),
          errorCode: 'HUMAN_IN_CONTROL',
          at: blockedAt,
        });
        deps.broadcastActivityEvent({ type: 'activity.done', entry: { ...entry } });
        return blockedRes;
      }
    }

    if (!isBuiltinToolCall && !isNestedCodeMode && deps.isFolderApprovalTakeoverActive()) {
      const folderSnap = deps.arbiter.getSnapshot();
      const hasWorkspacePathArg =
        typeof effectiveInput.workspacePath === 'string' &&
        effectiveInput.workspacePath.trim().length > 0;
      if (
        folderSnap.state === 'AWAITING_HUMAN' &&
        (tool === 'hi0_search' || tool === 'hi0_execute') &&
        !hasWorkspacePathArg
      ) {
        deps.cancelAllPendingFolderLinkRequests(
          'Agent proceeded in /workspace/out without host folder',
        );
        deps.setFolderApprovalTakeoverActive(false);
        deps.arbiter.handback(folderSnap.controllerClientId ?? deps.getLastHumanClientId(), {
          clearClipboard: false,
          preserveEpochIfIdle: true,
        });
        deps.broadcastControlEvent(deps.makeStateEvent());
        if (shadow) {
          void shadow.ensureConnected().catch(() => null);
        }
      }
    }

    if (deps.autoYieldOnAgentTask && !isBuiltinToolCall && !isNestedCodeMode) {
      deps.clearExternalAgentIdleTimer();
      deps.incrementActiveExternalAgentTools();
      const curSnap = deps.arbiter.getSnapshot();
      if (curSnap.state === 'HUMAN_TAKEOVER' && !curSnap.locked && curSnap.idleYielded) {
        if (curSnap.controllerClientId) {
          deps.setLastHumanClientId(curSnap.controllerClientId);
        }
        deps.arbiter.handback(curSnap.controllerClientId ?? deps.getLastHumanClientId(), {
          clearClipboard: false,
          preserveEpochIfIdle: true,
        });
        deps.broadcastControlEvent(deps.makeStateEvent());
        if (shadow) {
          await shadow.ensureConnected().catch(() => null);
        }
      }
    }

    let mountedWorkspaceInfo: {
      hostPath: string;
      containerPath: string;
      name: string;
      syncMode: 'linked_folder';
    } | null = null;
    let result: ToolResponse<unknown> | undefined;
    let codeModeDeliveredCount = 0;
    let codeModeExposedCount = 0;
    const mcpRuntime = deps.getMcpRuntime();
    const egressPolicy = deps.getNetworkEgressPolicy();

    try {
      if (isForegroundShellCommand && typeof effectiveInput.command === 'string') {
        fgShellController = new AbortController();
        fgShellRunId = actionId;
        const controller = fgShellController;
        onCallerAbortShell = meta?.signal ? () => controller.abort() : null;
        if (meta?.signal && onCallerAbortShell) {
          if (meta.signal.aborted) controller.abort();
          else meta.signal.addEventListener('abort', onCallerAbortShell, { once: true });
        }
        deps.shellRuns.startRun(
          {
            runId: fgShellRunId,
            actionId,
            client,
            userId: osUser.id,
            userDisplayName: osUser.displayName,
            userColor: osUser.color,
            command: effectiveInput.command,
            cwd:
              typeof effectiveInput.cwd === 'string' && effectiveInput.cwd.trim()
                ? effectiveInput.cwd.trim()
                : '/workspace',
            background: false,
          },
          controller,
        );
      }

      try {
      if (
        (tool === 'hi0_search' || tool === 'hi0_execute') &&
        typeof effectiveInput.workspacePath === 'string' &&
        effectiveInput.workspacePath.trim()
      ) {
        const requestedWorkspacePath = effectiveInput.workspacePath.trim();
        let approval = deps.findLinkedFolderForHostPath(requestedWorkspacePath);
        if (!approval.approved) {
          if (approval.error) {
            const snap = deps.arbiter.getSnapshot();
            result = {
              ok: false,
              error: {
                code: 'ACTION_BLOCKED',
                message: `Cannot link workspacePath "${requestedWorkspacePath}": ${approval.error}`,
              },
              epoch: intentEpoch,
              controlState: snap.state,
              disposition: { delivery: 'not_delivered', retry: 'safe' },
            };
          } else {
            const linkAccess = deps.osUsers.checkToolAccess(osUser, 'workspace_files', {
              action: 'link_host_folder',
              path: requestedWorkspacePath,
            });
            if (!linkAccess.allowed) {
              const snap = deps.arbiter.getSnapshot();
              result = {
                ok: false,
                error: {
                  code: 'ACTION_BLOCKED',
                  message:
                    linkAccess.reason ??
                    `User "${osUser.displayName}" (${osUser.id}) is not allowed to request host folder linking.`,
                },
                epoch: intentEpoch,
                controlState: snap.state,
                disposition: { delivery: 'not_delivered', retry: 'safe' },
              };
            } else {
              const decision = await deps.requestHostFolderLinkFromMcp({
                hostPath: requestedWorkspacePath,
                client,
                reason: `Access host workspace via ${tool}`,
                hostProfile: meta?.hostProfile,
                sessionKey: meta?.sessionId || osUser.id,
              });
              if (decision.status === 'still_waiting') {
                const snap = deps.arbiter.getSnapshot();
                result = {
                  ok: true,
                  epoch: snap.epoch,
                  controlState: snap.state,
                  data: {
                    state: 'AWAITING_HUMAN',
                    status: 'still_waiting',
                    elapsedMs: decision.elapsedMs ?? 0,
                    pendingApproval: {
                      kind: 'host_folder',
                      requestId: decision.requestId,
                      hostPath: decision.hostPath ?? requestedWorkspacePath,
                      name: decision.name,
                    },
                    nextAction: `Waiting for human to click Allow on the top capsule in Hi0 for host folder "${decision.name ?? requestedWorkspacePath}". Call human_takeover({ action: "wait", reason: "Approve host folder access in Hi0" }) to continue waiting in 45s chunks without timing out, OR omit workspacePath to run immediately in /workspace/out if host files are not required.`,
                  },
                  disposition: { delivery: 'not_delivered', retry: 'safe' },
                };
              } else if (!decision.approved) {
                const snap = deps.arbiter.getSnapshot();
                result = {
                  ok: false,
                  error: {
                    code: 'ACTION_BLOCKED',
                    message:
                      ('error' in decision && decision.error) ||
                      `User denied access to host folder "${requestedWorkspacePath}". Omit workspacePath to run in /workspace/out instead.`,
                  },
                  epoch: intentEpoch,
                  controlState: snap.state,
                  disposition: { delivery: 'not_delivered', retry: 'safe' },
                };
              } else {
                approval = deps.findLinkedFolderForHostPath(requestedWorkspacePath);
              }
            }
          }
        }
        if (approval.approved) {
          defaultSessionCwd = approval.containerPath;
          mountedWorkspaceInfo = {
            hostPath: approval.hostPath,
            containerPath: approval.containerPath,
            name: approval.name,
            syncMode: 'linked_folder',
          };
        }
      }

      if (result) {
        // Already settled by workspacePath authorization preflight
      } else if (tool === 'hi0_search') {
        const appListRes = await mcpRuntime.executeTool('app_list', {}, {
          userId: osUser.id,
          sessionId: meta?.sessionId,
        });
        if (!appListRes.ok && appListRes.error?.code === 'HUMAN_IN_CONTROL') {
          result = appListRes;
        } else {
          const query = typeof effectiveInput.query === 'string' ? effectiveInput.query.trim() : '';
          const includeSdk =
            typeof effectiveInput.includeSdk === 'boolean'
              ? effectiveInput.includeSdk
              : !isBuiltinToolCall;
          const includeWindows = effectiveInput.includeWindows === true;
          const recipes = query ? searchCodeModeRecipes(query, 3) : [];
          const appListData =
            appListRes.data && typeof appListRes.data === 'object' && !Array.isArray(appListRes.data)
              ? (appListRes.data as Record<string, unknown>)
              : {};
          const { windows: _omittedWindows, ...appListDataWithoutWindows } = appListData;
          const MCP_APP_ENGLISH_TITLES: Record<string, string> = {
            chromium: 'Chromium',
            foot: 'Terminal',
          };
          const rawApps = Array.isArray(appListData.apps) ? appListData.apps : [];
          const compactApps = rawApps
            .map((item) => {
              if (!item || typeof item !== 'object') return null;
              const obj = item as Record<string, unknown>;
              const id = typeof obj.id === 'string' ? obj.id : '';
              if (!id) return null;
              const rawTitle =
                typeof obj.title === 'string' && obj.title !== id ? obj.title : undefined;
              const title =
                MCP_APP_ENGLISH_TITLES[id] ??
                (rawTitle && !/[\u4e00-\u9fff]/.test(rawTitle) ? rawTitle : undefined);
              const running = obj.running === true ? true : undefined;
              return { id, ...(title ? { title } : {}), ...(running ? { running } : {}) };
            })
            .filter(Boolean);
          const recentDeliverables = (
            await deps.listOutputsWithOwners(currentSpaceState.spaceDir || deps.workspaceDir, 6)
          )
            .slice(0, 6)
            .map((o) => ({ path: o.path, title: o.title || o.name }));
          const rawWindows = Array.isArray(appListData.windows)
            ? (appListData.windows as CompactWindowEntry[])
            : [];
          const windowsText = formatCompactWindows(rawWindows).text;
          const snap = deps.arbiter.getSnapshot();
          result = {
            ok: true,
            epoch: snap.epoch,
            controlState: snap.state,
            data: {
              ...(includeWindows ? appListData : appListDataWithoutWindows),
              apps: compactApps,
              windowsText,
              networkEgress: {
                mode: egressPolicy.mode,
                allowedDomains: egressPolicy.allowedDomains,
              },
              vmReady: appListRes.ok,
              liveViewerOpen: (deps.getLiveViewerCount?.() ?? 0) > 0,
              ...(!appListRes.ok && appListRes.error?.message
                ? { vmNote: appListRes.error.message }
                : {}),
              mode: 'code_mode',
              query: query || null,
              defaultCwd: defaultSessionCwd,
              ...(mountedWorkspaceInfo ? { mountedWorkspace: mountedWorkspaceInfo } : {}),
              ...(recipes.length > 0
                ? {
                    recipes: recipes.map((r) => ({
                      id: r.id,
                      title: r.title,
                      language: r.language,
                      summary: r.summary,
                      example: r.example,
                    })),
                  }
                : {}),
              ...(includeSdk ? { sdkReference: getSdkQuickReference() } : {}),
              ...(recentDeliverables.length > 0 ? { recentDeliverables } : {}),
              ...(sessionTracker
                ? { recentSessions: sessionTracker.listRecentSessions(5) }
                : {}),
            },
            disposition: { delivery: 'confirmed', retry: 'safe' },
          };
        }
      } else if (tool === 'hi0_screenshot') {
        const mappedInput: Record<string, unknown> = {
          target: effectiveInput.target === 'window' ? 'window' : 'desktop',
          ...(typeof effectiveInput.app === 'string' && effectiveInput.app.trim()
            ? { app: effectiveInput.app.trim() }
            : {}),
          ...(Array.isArray(effectiveInput.region) ? { region: effectiveInput.region } : {}),
        };
        result = await mcpRuntime.executeTool('ui_screenshot', mappedInput, {
          userId: osUser.id,
          sessionId: meta?.sessionId,
        });
      } else if (tool === 'hi0_execute') {
        const blocked = deps.arbiter.guardMcpTool('hi0_execute');
        if (blocked) {
          result = blocked;
        } else {
          const code = typeof effectiveInput.code === 'string' ? effectiveInput.code : '';
          const language: 'python' | 'javascript' =
            typeof effectiveInput.language === 'string' &&
            effectiveInput.language.trim().toLowerCase() === 'javascript'
              ? 'javascript'
              : 'python';
          const execCwd =
            typeof effectiveInput.cwd === 'string' && effectiveInput.cwd.trim()
              ? effectiveInput.cwd.trim()
              : defaultSessionCwd;
          const timeoutMs =
            typeof effectiveInput.timeoutMs === 'number' && Number.isFinite(effectiveInput.timeoutMs)
              ? Math.max(500, Math.min(CODE_MODE_MAX_TIMEOUT_MS, Math.round(effectiveInput.timeoutMs)))
              : CODE_MODE_DEFAULT_TIMEOUT_MS;
          const dispatcher = deps.getOrCreateCodeModeDispatcher();

          if (!code.trim()) {
            const snap = deps.arbiter.getSnapshot();
            result = {
              ok: false,
              epoch: snap.epoch,
              controlState: snap.state,
              error: { code: 'ACTION_BLOCKED', message: 'hi0_execute requires non-empty `code`.' },
              disposition: { delivery: 'not_delivered', retry: 'safe' },
            };
          } else if (!dispatcher) {
            const snap = deps.arbiter.getSnapshot();
            result = {
              ok: false,
              epoch: snap.epoch,
              controlState: snap.state,
              error: {
                code: 'INTERNAL_ERROR',
                message: 'Hi0 container runtime is not ready for Code Mode execution.',
              },
              disposition: { delivery: 'not_delivered', retry: 'safe' },
            };
          } else {
            if (!isBuiltinToolCall && !isNestedCodeMode && !meta?.trustedInternalAdmin) {
              deps.onRequestShellWindowWake?.({
                hostProfile: meta?.hostProfile,
                trigger: 'work',
                sessionKey: meta?.sessionId || osUser.id,
              });
            }
            const abortCtrl = new AbortController();
            const onCallerAbortCode = meta?.signal ? () => abortCtrl.abort() : null;
            if (meta?.signal && onCallerAbortCode) {
              if (meta.signal.aborted) abortCtrl.abort();
              else meta.signal.addEventListener('abort', onCallerAbortCode, { once: true });
            }
            deps.activeCodeModeAborts.add(abortCtrl);
            try {
              const wsRootLive = deps.getCurrentSpaceState().spaceDir || deps.workspaceDir;
              type DesktopFrameCheckpoint =
                | { source: 'signature'; commitSeq: number; hash: string }
                | { source: 'screenshot'; hash: string };

              const UI_MUTATING_RPC_METHODS = new Set<string>(['ui_act', 'ui_pointer', 'ui_type']);
              let uiInputActionCount = 0;
              let preFirstUiCheckpoint: DesktopFrameCheckpoint | null = null;
              let preFirstUiCaptured = false;
              let midLoopUiCheckpoint: DesktopFrameCheckpoint | null = null;
              let midLoopUiCaptured = false;

              const isSameDesktopFrame = (
                before: DesktopFrameCheckpoint,
                after: DesktopFrameCheckpoint,
              ): boolean => {
                if (before.source === 'signature' && after.source === 'signature') {
                  return before.commitSeq === after.commitSeq || before.hash === after.hash;
                }
                if (before.source === 'screenshot' && after.source === 'screenshot') {
                  return before.hash === after.hash;
                }
                return false;
              };

              const captureDesktopFrameSample = async (): Promise<{
                hash: string;
                dataBase64: string;
                mimeType: string;
                width?: number;
                height?: number;
              } | null> => {
                if (deps.arbiter.guardMcpTool('ui_screenshot')) {
                  return null;
                }
                const shotRes = await mcpRuntime
                  .executeTool(
                    'ui_screenshot',
                    { target: 'desktop' },
                    {
                      userId: osUser.id,
                      sessionId: meta?.sessionId,
                    },
                  )
                  .catch(() => null);
                const shotData =
                  shotRes?.ok && shotRes.data && typeof shotRes.data === 'object'
                    ? (shotRes.data as Record<string, unknown>)
                    : null;
                if (!shotData || typeof shotData.dataBase64 !== 'string' || !shotData.dataBase64) {
                  return null;
                }
                const hash = createHash('sha256').update(shotData.dataBase64).digest('hex');
                return {
                  hash,
                  dataBase64: shotData.dataBase64,
                  mimeType: typeof shotData.mimeType === 'string' ? shotData.mimeType : 'image/png',
                  ...(typeof shotData.width === 'number' ? { width: shotData.width } : {}),
                  ...(typeof shotData.height === 'number' ? { height: shotData.height } : {}),
                };
              };

              const captureDesktopFrameCheckpoint = async (): Promise<DesktopFrameCheckpoint | null> => {
                if (deps.arbiter.guardMcpTool('ui_screenshot')) {
                  return null;
                }
                if (typeof mcpRuntime.getDesktopFrameSignature === 'function') {
                  const sig = mcpRuntime.getDesktopFrameSignature();
                  if (sig.status === 'blocked') {
                    return null;
                  }
                  if (sig.status === 'ok') {
                    return { source: 'signature', commitSeq: sig.commitSeq, hash: sig.hash };
                  }
                }
                const sample = await captureDesktopFrameSample();
                return sample ? { source: 'screenshot', hash: sample.hash } : null;
              };

              const execRes = await dispatcher.execute({
                language,
                code,
                cwd: execCwd,
                workspaceDir: wsRootLive,
                timeoutMs,
                signal: abortCtrl.signal,
                onOutputChunk: appendOutput,
                onRpcCall: async (rpcReq) => {
                  if (rpcReq.method === '__hi0_phase__') {
                    const phaseTitle =
                      typeof rpcReq.params?.title === 'string' ? rpcReq.params.title.trim() : '';
                    if (!phaseTitle) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: { code: 'ACTION_BLOCKED', message: 'Phase title is required' },
                      };
                    }
                    const nextHierarchy = deps.getSessionTracker()?.declareLivePhase(phaseTitle, {
                      sessionId: meta?.sessionId,
                      client,
                      userId: osUser.id,
                      userDisplayName: osUser.displayName,
                      userColor: osUser.color,
                    });
                    entry.phaseTitle = phaseTitle;
                    deps.onAgentPhaseLabel?.(
                      phaseTitle,
                      osUser.displayName || client,
                      osUser.color,
                    );
                    if (nextHierarchy) {
                      deps.broadcastActivityEvent({
                        type: 'activity.start',
                        entry: { ...entry },
                        liveHierarchy: nextHierarchy,
                      });
                    }
                    return { id: rpcReq.id, ok: true, data: { title: phaseTitle } };
                  }

                  // Enforce Human-Takeover Privacy Fence (`HUMAN_IN_CONTROL`) on all custom `__hi0_*` RPCs
                  if (BROWSER_OBSERVE_RPC_METHODS.has(rpcReq.method)) {
                    const browserBlocked = deps.arbiter.guardMcpTool('ui_observe');
                    if (browserBlocked) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: browserBlocked.error ?? {
                          code: 'HUMAN_IN_CONTROL',
                          message: 'Channel locked; human holds control.',
                        },
                      };
                    }
                  } else if (WORKSPACE_MUTATING_RPC_METHODS.has(rpcReq.method)) {
                    const wsBlocked = deps.arbiter.guardMcpTool('workspace_files');
                    if (wsBlocked) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: wsBlocked.error ?? {
                          code: 'HUMAN_IN_CONTROL',
                          message: 'Channel locked; human holds control.',
                        },
                      };
                    }
                  }

                  if (rpcReq.method === '__hi0_deliver__') {
                    const rawPath =
                      typeof rpcReq.params?.path === 'string' ? rpcReq.params.path.trim() : '';
                    const rawTitle =
                      typeof rpcReq.params?.title === 'string' ? rpcReq.params.title.trim() : '';
                    if (!rawPath) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: { code: 'ACTION_BLOCKED', message: 'Deliverable path is required' },
                      };
                    }
                    const normalizedPath = rawPath.startsWith('/')
                      ? rawPath
                      : posix.join(execCwd || '/workspace', rawPath);
                    const declared = deps.declaredOutputs.declareOutputs(
                      [{ path: normalizedPath, title: rawTitle }],
                      {
                        owner: {
                          userId: osUser.id,
                          displayName: osUser.displayName,
                          color: osUser.color,
                        },
                        sessionId: entry.traceId,
                        turnId: entry.turnId,
                        wsRoot: wsRootLive,
                        extraRoots: deps.getEffectiveSpaceRoots(),
                      },
                    );
                    if (declared.length === 0) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: {
                          code: 'ACTION_BLOCKED',
                          message: `Deliverable file not found or outside Hi0 workspace: ${rawPath}`,
                        },
                      };
                    }
                    codeModeDeliveredCount += declared.length;
                    return {
                      id: rpcReq.id,
                      ok: true,
                      data: {
                        path: declared[0].path,
                        title: declared[0].title,
                      },
                    };
                  }

                  if (rpcReq.method === '__hi0_browser_console__') {
                    const browser = deps.getHostBrowser?.();
                    if (!browser?.getConsoleLogs) {
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: { ok: true, targetId: null, entries: [], lastSeq: 0, errorCount: 0 },
                      };
                    }
                    const p = rpcReq.params ?? {};
                    return {
                      id: rpcReq.id,
                      ok: true,
                      data: browser.getConsoleLogs({
                        targetId: typeof p.targetId === 'string' ? p.targetId : undefined,
                        level: typeof p.level === 'string' ? p.level : undefined,
                        sinceSeq: typeof p.sinceSeq === 'number' ? p.sinceSeq : undefined,
                        limit: typeof p.limit === 'number' ? p.limit : undefined,
                        clear: p.clear === true,
                      }),
                    };
                  }

                  if (rpcReq.method === '__hi0_browser_network__') {
                    const browser = deps.getHostBrowser?.();
                    if (!browser?.getNetworkLogs) {
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: { ok: true, targetId: null, entries: [], lastSeq: 0, failedCount: 0 },
                      };
                    }
                    const p = rpcReq.params ?? {};
                    return {
                      id: rpcReq.id,
                      ok: true,
                      data: browser.getNetworkLogs({
                        targetId: typeof p.targetId === 'string' ? p.targetId : undefined,
                        sinceSeq: typeof p.sinceSeq === 'number' ? p.sinceSeq : undefined,
                        failedOnly: p.failedOnly === true || p.failed_only === true,
                        statusMin:
                          typeof p.statusMin === 'number'
                            ? p.statusMin
                            : typeof p.status_min === 'number'
                              ? p.status_min
                              : undefined,
                        limit: typeof p.limit === 'number' ? p.limit : undefined,
                        clear: p.clear === true,
                      }),
                    };
                  }

                  if (rpcReq.method === '__hi0_browser_dialogs__') {
                    const browser = deps.getHostBrowser?.();
                    if (!browser?.getDialogLogs) {
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: {
                          ok: true,
                          targetId: null,
                          entries: [],
                          lastSeq: 0,
                          policy: { action: 'dismiss' },
                        },
                      };
                    }
                    const p = rpcReq.params ?? {};
                    if (
                      (p.action === 'accept' || p.action === 'dismiss') &&
                      typeof browser.setDialogPolicy === 'function'
                    ) {
                      const promptText =
                        typeof p.promptText === 'string'
                          ? p.promptText
                          : typeof p.prompt_text === 'string'
                            ? p.prompt_text
                            : undefined;
                      browser.setDialogPolicy(
                        promptText !== undefined
                          ? { action: p.action, promptText }
                          : { action: p.action },
                      );
                    }
                    return {
                      id: rpcReq.id,
                      ok: true,
                      data: browser.getDialogLogs({
                        targetId: typeof p.targetId === 'string' ? p.targetId : undefined,
                        limit: typeof p.limit === 'number' ? p.limit : undefined,
                        clear: p.clear === true,
                      }),
                    };
                  }

                  if (rpcReq.method === '__hi0_browser_open_sources__') {
                    const p = rpcReq.params ?? {};
                    const searchQueries: string[] = [];
                    const seenQ = new Set<string>();
                    const addQ = (rawQ: unknown) => {
                      if (typeof rawQ !== 'string') return;
                      const cleanQ = rawQ.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
                      if (!cleanQ || searchQueries.length >= 4) return;
                      const key = cleanQ.toLowerCase();
                      if (seenQ.has(key)) return;
                      seenQ.add(key);
                      searchQueries.push(cleanQ);
                    };
                    if (p.query) addQ(p.query);
                    if (Array.isArray(p.queries)) {
                      for (const q of p.queries) addQ(q);
                    }
                    const rawInputs = Array.isArray(p.urls)
                      ? p.urls.filter(
                          (u): u is string => typeof u === 'string' && u.trim().length > 0,
                        )
                      : [];
                    if (rawInputs.length === 0 && searchQueries.length === 0) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: {
                          code: 'ACTION_BLOCKED',
                          message:
                            'hi0.app.open_sources requires a non-empty list of URLs or search queries',
                        },
                      };
                    }
                    const bridge = deps.getHostBrowserBridge?.() ?? null;
                    const browser = deps.getHostBrowser?.() ?? null;
                    const hubPort = deps.getHubPort?.();
                    const isAllowedLoopbackUrl = (parsed: URL): boolean => {
                      if (
                        hubPort &&
                        parsed.protocol === 'http:' &&
                        Number(parsed.port) === hubPort &&
                        /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.hi0\.localhost$/i.test(
                          parsed.hostname,
                        )
                      ) {
                        return true;
                      }
                      if (
                        bridge?.resolveSpacePreviewUrl &&
                        parsed.protocol === 'http:' &&
                        parsed.hostname === '127.0.0.1' &&
                        /^\/preview\/[^/]+\//.test(parsed.pathname)
                      ) {
                        return true;
                      }
                      return false;
                    };

                    const validatedUrls: string[] = [];
                    const seenKeys = new Set<string>();
                    const pushValidatedUrl = (urlStr: string) => {
                      if (validatedUrls.length >= 6) return;
                      const normKey = normalizeComparableUrl(urlStr);
                      if (!seenKeys.has(normKey)) {
                        seenKeys.add(normKey);
                        validatedUrls.push(urlStr);
                      }
                    };
                    for (const q of searchQueries) {
                      const sUrl = buildReflexSearchUrl(q);
                      if (sUrl) pushValidatedUrl(sUrl);
                    }
                    for (const rawItem of rawInputs.slice(0, 6)) {
                      const trimmed = rawItem.trim();
                      let candidate = trimmed;
                      if (
                        bridge?.resolveSpacePreviewUrl &&
                        (trimmed.startsWith('/workspace/') ||
                          trimmed.toLowerCase().startsWith('file:///workspace/'))
                      ) {
                        const preview = bridge.resolveSpacePreviewUrl(trimmed);
                        if (!preview) {
                          return {
                            id: rpcReq.id,
                            ok: false,
                            error: {
                              code: 'ACTION_BLOCKED',
                              message: `Workspace HTML preview target not found: ${trimmed}`,
                            },
                          };
                        }
                        candidate = preview;
                      } else if (
                        /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.hi0\.localhost:\d+(?:[/?#].*)?$/i.test(
                          trimmed,
                        )
                      ) {
                        candidate = `http://${trimmed}`;
                      } else if (
                        !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) &&
                        !trimmed.startsWith('/') &&
                        !trimmed.startsWith('./') &&
                        !trimmed.startsWith('../') &&
                        !/^[a-zA-Z]:[\\/]/.test(trimmed) &&
                        (/\s/.test(trimmed) || !trimmed.includes('.'))
                      ) {
                        const asSearch = buildReflexSearchUrl(trimmed);
                        if (asSearch) {
                          addQ(trimmed);
                          pushValidatedUrl(asSearch);
                          continue;
                        }
                      } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
                        candidate = `https://${trimmed}`;
                      }
                      const checked = validateHostBrowserNavigationUrl(candidate, {
                        isAllowedLoopbackUrl,
                      });
                      if (!checked.ok) {
                        return {
                          id: rpcReq.id,
                          ok: false,
                          error: {
                            code: 'ACTION_BLOCKED',
                            message: checked.error,
                          },
                        };
                      }
                      pushValidatedUrl(checked.url);
                    }

                    const deduped = validatedUrls;
                    const replaceActive =
                      p.replaceActive === true || p.replace_active === true;
                    const useHostBrowser =
                      Boolean(bridge?.isEnabled()) || Boolean(browser?.isAvailable());

                    if (useHostBrowser && (bridge || browser)) {
                      const listTabsNow = async () =>
                        (await bridge?.listTabs?.()) ??
                        (browser ? await browser.listTabs() : { ok: true, backend: 'host-cdp' as const, activeTabId: null, tabs: [] });

                      const before = await listTabsNow();
                      let latest = {
                        ...before,
                        tabs: before.tabs.map((item) => ({ ...item })),
                      };
                      const activeTab =
                        before.tabs.find(
                          (item) =>
                            item.id === before.activeTabId || item.targetId === before.activeTabId,
                        ) ??
                        before.tabs[0] ??
                        null;
                      let reusableBlankTab =
                        before.tabs.find((item) => isBlankOrNewTabPageUrl(item.url)) ?? null;

                      type OpenedTargetSlot = {
                        targetId: string | null;
                        url: string;
                        mode: 'reuse_tab' | 'fast_navigate' | 'new_tab';
                        previousUrl?: string;
                      };
                      const openedTargets: OpenedTargetSlot[] = new Array(deduped.length);

                      // Phase 1a: Process slot 0 first so lazy browser startup, replaceActive,
                      // and foreground activation complete before background tab calls start.
                      if (deduped.length > 0) {
                        const targetUrl = deduped[0]!;
                        const targetKey = normalizeComparableUrl(targetUrl);
                        const exactExisting = latest.tabs.find(
                          (item) =>
                            !isBlankOrNewTabPageUrl(item.url) &&
                            normalizeComparableUrl(item.url) === targetKey,
                        );

                        if (exactExisting) {
                          const tid = exactExisting.targetId || exactExisting.id;
                          const activated = bridge?.activateTab
                            ? await bridge.activateTab(tid)
                            : browser
                              ? await browser.activateTab(tid)
                              : null;
                          if (activated?.ok && Array.isArray(activated.tabs)) {
                            latest = {
                              ...activated,
                              tabs: activated.tabs.map((item) => ({ ...item })),
                            };
                          } else {
                            latest.activeTabId = tid;
                          }
                          openedTargets[0] = {
                            targetId: tid,
                            url: targetUrl,
                            mode: 'reuse_tab',
                            previousUrl: exactExisting.url,
                          };
                        } else {
                          const inPlaceTarget =
                            replaceActive && activeTab ? activeTab : reusableBlankTab;

                          if (inPlaceTarget) {
                            if (reusableBlankTab && inPlaceTarget.id === reusableBlankTab.id) {
                              reusableBlankTab = null;
                            }
                            const tid = inPlaceTarget.targetId || inPlaceTarget.id;
                            if (latest.activeTabId && latest.activeTabId !== tid) {
                              const activated = bridge?.activateTab
                                ? await bridge.activateTab(tid)
                                : browser
                                  ? await browser.activateTab(tid)
                                  : null;
                              if (activated?.ok && Array.isArray(activated.tabs)) {
                                latest = {
                                  ...activated,
                                  tabs: activated.tabs.map((item) => ({ ...item })),
                                };
                              } else {
                                latest.activeTabId = tid;
                              }
                            }
                            const navRes = bridge?.navigateTab
                              ? await bridge.navigateTab(tid, targetUrl)
                              : browser
                                ? await browser.navigate(tid, targetUrl)
                                : null;
                            if (!navRes || !navRes.ok) {
                              return {
                                id: rpcReq.id,
                                ok: false,
                                error: {
                                  code: 'ACTION_BLOCKED',
                                  message: navRes?.error ?? `Failed to navigate to ${targetUrl}`,
                                },
                              };
                            }
                            const matched = latest.tabs.find(
                              (item) => item.targetId === tid || item.id === tid,
                            );
                            if (matched) {
                              matched.url = targetUrl;
                            }
                            openedTargets[0] = {
                              targetId: tid,
                              url: targetUrl,
                              mode: 'fast_navigate',
                              previousUrl: inPlaceTarget.url,
                            };
                          } else {
                            const prevIds = new Set(
                              latest.tabs.map((item) => item.targetId || item.id),
                            );
                            const created = bridge?.openTab
                              ? await bridge.openTab(targetUrl, { background: false })
                              : browser
                                ? await browser.newTab(targetUrl, { background: false })
                                : null;
                            if (!created || !created.ok) {
                              return {
                                id: rpcReq.id,
                                ok: false,
                                error: {
                                  code: 'ACTION_BLOCKED',
                                  message:
                                    created?.error ?? `Failed to open tab for ${targetUrl}`,
                                },
                              };
                            }
                            const added =
                              created.tab ??
                              created.tabs.find(
                                (item) => !prevIds.has(item.targetId || item.id),
                              ) ??
                              created.tabs[created.tabs.length - 1];
                            if (Array.isArray(created.tabs) && created.tabs.length > 0) {
                              latest = {
                                ...created,
                                tabs: created.tabs.map((item) => ({ ...item })),
                              };
                            } else if (added) {
                              latest = {
                                ...latest,
                                activeTabId: created.activeTabId ?? latest.activeTabId,
                                tabs: [...latest.tabs, { ...added }],
                              };
                            }
                            openedTargets[0] = {
                              targetId: added ? added.targetId || added.id : created.activeTabId,
                              url: targetUrl,
                              mode: 'new_tab',
                            };
                          }
                        }
                      }

                      // Phase 1b: Synchronously plan slots 1..N-1 against the updated latest.tabs
                      // cache, assigning at most one reusableBlankTab in index order.
                      type Phase1BgPlan =
                        | {
                            kind: 'fast_navigate';
                            index: number;
                            targetId: string;
                            targetUrl: string;
                            previousUrl: string;
                          }
                        | {
                            kind: 'new_tab';
                            index: number;
                            targetUrl: string;
                          };
                      const bgPlans: Phase1BgPlan[] = [];
                      for (let i = 1; i < deduped.length; i += 1) {
                        const targetUrl = deduped[i]!;
                        const targetKey = normalizeComparableUrl(targetUrl);
                        const exactExisting = latest.tabs.find(
                          (item) =>
                            !isBlankOrNewTabPageUrl(item.url) &&
                            normalizeComparableUrl(item.url) === targetKey,
                        );
                        if (exactExisting) {
                          const tid = exactExisting.targetId || exactExisting.id;
                          openedTargets[i] = {
                            targetId: tid,
                            url: targetUrl,
                            mode: 'reuse_tab',
                            previousUrl: exactExisting.url,
                          };
                          continue;
                        }
                        if (reusableBlankTab) {
                          const blankTab = reusableBlankTab;
                          reusableBlankTab = null;
                          const tid = blankTab.targetId || blankTab.id;
                          const matched = latest.tabs.find(
                            (item) => item.targetId === tid || item.id === tid,
                          );
                          if (matched) {
                            matched.url = targetUrl;
                          }
                          bgPlans.push({
                            kind: 'fast_navigate',
                            index: i,
                            targetId: tid,
                            targetUrl,
                            previousUrl: blankTab.url,
                          });
                        } else {
                          bgPlans.push({
                            kind: 'new_tab',
                            index: i,
                            targetUrl,
                          });
                        }
                      }

                      // Run independent background tab operations with bounded concurrency (cap 4)
                      // and assemble openedTargets in original deduped index order.
                      const bgResults = await mapWithConcurrency(
                        bgPlans,
                        OPEN_SOURCES_TAB_CONCURRENCY,
                        async (
                          plan,
                        ): Promise<
                          | { ok: true; index: number; slot: OpenedTargetSlot }
                          | { ok: false; errorMessage: string }
                        > => {
                          if (plan.kind === 'fast_navigate') {
                            const navRes = bridge?.navigateTab
                              ? await bridge.navigateTab(plan.targetId, plan.targetUrl)
                              : browser
                                ? await browser.navigate(plan.targetId, plan.targetUrl)
                                : null;
                            if (!navRes || !navRes.ok) {
                              return {
                                ok: false,
                                errorMessage:
                                  navRes?.error ?? `Failed to navigate to ${plan.targetUrl}`,
                              };
                            }
                            return {
                              ok: true,
                              index: plan.index,
                              slot: {
                                targetId: plan.targetId,
                                url: plan.targetUrl,
                                mode: 'fast_navigate',
                                previousUrl: plan.previousUrl,
                              },
                            };
                          }

                          const created = bridge?.openTab
                            ? await bridge.openTab(plan.targetUrl, { background: true })
                            : browser
                              ? await browser.newTab(plan.targetUrl, { background: true })
                              : null;
                          if (!created || !created.ok) {
                            return {
                              ok: false,
                              errorMessage:
                                created?.error ?? `Failed to open tab for ${plan.targetUrl}`,
                            };
                          }
                          const targetKey = normalizeComparableUrl(plan.targetUrl);
                          const added =
                            created.tab ??
                            created.tabs.find(
                              (item) => normalizeComparableUrl(item.url) === targetKey,
                            ) ??
                            created.tabs[created.tabs.length - 1];
                          return {
                            ok: true,
                            index: plan.index,
                            slot: {
                              targetId: added ? added.targetId || added.id : created.activeTabId,
                              url: plan.targetUrl,
                              mode: 'new_tab',
                            },
                          };
                        },
                      );

                      for (const bgRes of bgResults) {
                        if (!bgRes.ok) {
                          return {
                            id: rpcReq.id,
                            ok: false,
                            error: {
                              code: 'ACTION_BLOCKED',
                              message: bgRes.errorMessage,
                            },
                          };
                        }
                        openedTargets[bgRes.index] = bgRes.slot;
                      }

                      const cdpEval = bridge?.cdpCommand
                        ? bridge.cdpCommand.bind(bridge)
                        : browser?.cdpCommand
                          ? browser.cdpCommand.bind(browser)
                          : null;
                      const pollSlotSummary = async (
                        slot: {
                          targetId: string | null;
                          url: string;
                          mode: 'reuse_tab' | 'fast_navigate' | 'new_tab';
                          previousUrl?: string;
                        },
                        deadline: number,
                      ) => {
                        let rawSummary: RawDomPageSummary | null = null;
                        if (cdpEval && slot.targetId) {
                          do {
                            const evalRes = await cdpEval<{
                              result?: { value?: RawDomPageSummary };
                              exceptionDetails?: unknown;
                            }>(
                              'Runtime.evaluate',
                              {
                                expression: READ_PAGE_SUMMARY_EXPR,
                                returnByValue: true,
                                awaitPromise: true,
                              },
                              slot.targetId,
                            ).catch(() => null);
                            const candidate =
                              evalRes?.ok && !evalRes.result?.exceptionDetails
                                ? (evalRes.result?.result?.value ?? null)
                                : null;
                            if (candidate) {
                              rawSummary = candidate;
                              if (
                                isDomPageSummaryReady(
                                  candidate,
                                  slot.url,
                                  slot.mode !== 'reuse_tab' ? slot.previousUrl : undefined,
                                )
                              ) {
                                break;
                              }
                            }
                            if (Date.now() + 50 >= deadline) break;
                            await new Promise((r) => setTimeout(r, 50));
                          } while (Date.now() < deadline);
                        }
                        const clean = sanitizeCompactPageSummary(rawSummary);
                        const topHeadlinesOrTextPreview =
                          clean.topItems.length > 0
                            ? clean.topItems
                            : clean.headings.length > 0
                              ? clean.headings
                              : clean.textPreview
                                ? [clean.textPreview]
                                : [];
                        return {
                          targetId: slot.targetId,
                          url: clean.url || slot.url,
                          mode: slot.mode,
                          title: clean.title,
                          pageTitle: clean.title,
                          headings: clean.headings,
                          topItems: clean.topItems,
                          topHeadlinesOrTextPreview,
                          ...(clean.organicLinks.length > 0
                            ? { organicLinks: clean.organicLinks }
                            : {}),
                          ...(clean.textPreview ? { textPreview: clean.textPreview } : {}),
                        };
                      };

                      const hasSearchTarget = openedTargets.some((s) =>
                        isSearchEnginePageUrl(s.url),
                      );
                      const pollDeadline = Date.now() + (hasSearchTarget ? 3_000 : 1_100);
                      let sources = await Promise.all(
                        openedTargets.map((slot) => pollSlotSummary(slot, pollDeadline)),
                      );
                      let resolvedMode: string =
                        deduped.length > 1
                          ? 'multi_source_parallel'
                          : (openedTargets[0]?.mode ?? 'new_tab');
                      const discoveredUrls: string[] = [];

                      if (hasSearchTarget && !replaceActive) {
                        const rootHostKey = (rawUrl: string): string => {
                          try {
                            return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
                          } catch {
                            return '';
                          }
                        };
                        const closeSlotTarget = async (tid: string | null | undefined) => {
                          if (!tid) return;
                          if (bridge?.closeTab) {
                            await bridge.closeTab(tid).catch(() => null);
                          } else if (browser?.closeTab) {
                            await browser.closeTab(tid).catch(() => null);
                          }
                        };

                        const usedHosts = new Set<string>();
                        for (const src of sources) {
                          if (!isSearchEnginePageUrl(src.url)) {
                            const hk = rootHostKey(src.url);
                            if (hk) usedHosts.add(hk);
                          }
                        }

                        const validateOrganicCandidate = (rawHref: string): string | null => {
                          const checkedLink = validateHostBrowserNavigationUrl(rawHref, {
                            isAllowedLoopbackUrl,
                          });
                          if (!checkedLink.ok || isSearchEnginePageUrl(checkedLink.url)) {
                            return null;
                          }
                          return checkedLink.url;
                        };

                        const pooledOrganicLinks: string[] = [];
                        for (const src of sources) {
                          for (const link of src.organicLinks ?? []) {
                            const validUrl = validateOrganicCandidate(link);
                            if (validUrl) pooledOrganicLinks.push(validUrl);
                          }
                        }

                        const takeNextFreshOrganic = (
                          preferred: readonly string[] | undefined,
                        ): string | null => {
                          const ordered: string[] = [];
                          for (const link of preferred ?? []) {
                            const validUrl = validateOrganicCandidate(link);
                            if (validUrl) ordered.push(validUrl);
                          }
                          ordered.push(...pooledOrganicLinks);
                          for (const candidate of ordered) {
                            const hk = rootHostKey(candidate);
                            if (!hk || usedHosts.has(hk)) continue;
                            usedHosts.add(hk);
                            return candidate;
                          }
                          return null;
                        };

                        const replacedSlots: Array<{
                          sourceIndex: number;
                          targetId: string | null;
                          url: string;
                          mode: 'reuse_tab' | 'fast_navigate' | 'new_tab';
                          previousUrl?: string;
                        }> = [];
                        const extraSlots: Array<{
                          targetId: string | null;
                          url: string;
                          mode: 'reuse_tab' | 'fast_navigate' | 'new_tab';
                          previousUrl?: string;
                        }> = [];

                        // Fetch current tab list once before Phase 2 and share a mutable in-memory
                        // tab map across both Phase 2 (SERP replacement) and Phase 3 (bonus tabs).
                        const curState = await listTabsNow();
                        const cachedTabsById = new Map<
                          string,
                          { id: string; targetId?: string; url: string }
                        >();
                        for (const item of curState.tabs) {
                          const key = item.targetId || item.id;
                          if (key) {
                            cachedTabsById.set(key, {
                              id: item.id,
                              ...(item.targetId ? { targetId: item.targetId } : {}),
                              url: item.url,
                            });
                          }
                        }
                        const findCachedComparableTab = (targetUrl: string, excludeTid?: string) => {
                          const targetKey = normalizeComparableUrl(targetUrl);
                          for (const item of cachedTabsById.values()) {
                            const itemTid = item.targetId || item.id;
                            if (excludeTid && itemTid === excludeTid) continue;
                            if (
                              !isBlankOrNewTabPageUrl(item.url) &&
                              normalizeComparableUrl(item.url) === targetKey
                            ) {
                              return item;
                            }
                          }
                          return undefined;
                        };

                        // Phase 2: Plan SERP replacements synchronously in index order so
                        // usedHosts deduplication, replacedSlots order, and discoveredUrls order
                        // stay deterministic, then run independent close/navigate calls concurrently.
                        type Phase2Plan =
                          | {
                              kind: 'reuse_and_close';
                              sourceIndex: number;
                              closeTid: string;
                              reuseTid: string;
                              nextRealUrl: string;
                              previousUrl: string;
                            }
                          | {
                              kind: 'navigate';
                              sourceIndex: number;
                              tid: string;
                              nextRealUrl: string;
                              previousUrl: string;
                              hadCachedEntry: boolean;
                              previousCachedUrl?: string;
                            };
                        const phase2Plans: Phase2Plan[] = [];
                        for (let i = 0; i < sources.length; i += 1) {
                          const src = sources[i]!;
                          const slot = openedTargets[i]!;
                          if (!isSearchEnginePageUrl(slot.url) && !isSearchEnginePageUrl(src.url)) {
                            continue;
                          }
                          const nextRealUrl = takeNextFreshOrganic(src.organicLinks);
                          const tid = src.targetId ?? slot.targetId;
                          if (!nextRealUrl || !tid) continue;

                          const existingComp = findCachedComparableTab(nextRealUrl, tid);
                          if (existingComp) {
                            cachedTabsById.delete(tid);
                            phase2Plans.push({
                              kind: 'reuse_and_close',
                              sourceIndex: i,
                              closeTid: tid,
                              reuseTid: existingComp.targetId || existingComp.id,
                              nextRealUrl,
                              previousUrl: existingComp.url,
                            });
                          } else {
                            const cached = cachedTabsById.get(tid);
                            const hadCachedEntry = Boolean(cached);
                            const previousCachedUrl = cached?.url;
                            if (cached) {
                              cached.url = nextRealUrl;
                            } else {
                              cachedTabsById.set(tid, {
                                id: tid,
                                targetId: tid,
                                url: nextRealUrl,
                              });
                            }
                            phase2Plans.push({
                              kind: 'navigate',
                              sourceIndex: i,
                              tid,
                              nextRealUrl,
                              previousUrl: src.url,
                              hadCachedEntry,
                              previousCachedUrl,
                            });
                          }
                        }

                        const phase2Results = await mapWithConcurrency(
                          phase2Plans,
                          OPEN_SOURCES_TAB_CONCURRENCY,
                          async (plan) => {
                            if (plan.kind === 'reuse_and_close') {
                              await closeSlotTarget(plan.closeTid);
                              return { ok: true as const, plan };
                            }
                            const navRes = bridge?.navigateTab
                              ? await bridge.navigateTab(plan.tid, plan.nextRealUrl)
                              : browser
                                ? await browser.navigate(plan.tid, plan.nextRealUrl)
                                : null;
                            if (!navRes?.ok) {
                              if (plan.hadCachedEntry && plan.previousCachedUrl !== undefined) {
                                const cached = cachedTabsById.get(plan.tid);
                                if (cached) cached.url = plan.previousCachedUrl;
                              } else {
                                cachedTabsById.delete(plan.tid);
                              }
                              return { ok: false as const, plan };
                            }
                            return { ok: true as const, plan };
                          },
                        );

                        for (const res of phase2Results) {
                          if (!res.ok) continue;
                          const { plan } = res;
                          if (plan.kind === 'reuse_and_close') {
                            discoveredUrls.push(plan.nextRealUrl);
                            replacedSlots.push({
                              sourceIndex: plan.sourceIndex,
                              targetId: plan.reuseTid,
                              url: plan.nextRealUrl,
                              mode: 'reuse_tab',
                              previousUrl: plan.previousUrl,
                            });
                          } else {
                            discoveredUrls.push(plan.nextRealUrl);
                            replacedSlots.push({
                              sourceIndex: plan.sourceIndex,
                              targetId: plan.tid,
                              url: plan.nextRealUrl,
                              mode: 'fast_navigate',
                              previousUrl: plan.previousUrl,
                            });
                          }
                        }

                        // Phase 3: Plan bonus organic tabs synchronously in index order against the
                        // updated cached tab map, then run independent background openTab calls
                        // concurrently while updating cachedTabsById.
                        type Phase3Plan =
                          | {
                              kind: 'reuse_tab';
                              bonusUrl: string;
                              targetId: string;
                              previousUrl: string;
                            }
                          | {
                              kind: 'new_tab';
                              bonusUrl: string;
                            };
                        const phase3Plans: Phase3Plan[] = [];
                        const maxBonusTabs =
                          deduped.length === 1 ? 2 : Math.max(0, 3 - sources.length);
                        for (let b = 0; b < maxBonusTabs; b += 1) {
                          const bonusUrl = takeNextFreshOrganic(undefined);
                          if (!bonusUrl) break;
                          const existingComp = findCachedComparableTab(bonusUrl);
                          if (existingComp) {
                            phase3Plans.push({
                              kind: 'reuse_tab',
                              bonusUrl,
                              targetId: existingComp.targetId || existingComp.id,
                              previousUrl: existingComp.url,
                            });
                          } else {
                            phase3Plans.push({
                              kind: 'new_tab',
                              bonusUrl,
                            });
                          }
                        }

                        const phase3Results = await mapWithConcurrency(
                          phase3Plans,
                          OPEN_SOURCES_TAB_CONCURRENCY,
                          async (
                            plan,
                          ): Promise<
                            | {
                                ok: true;
                                bonusUrl: string;
                                slot: {
                                  targetId: string | null;
                                  url: string;
                                  mode: 'reuse_tab' | 'fast_navigate' | 'new_tab';
                                  previousUrl?: string;
                                };
                              }
                            | { ok: false }
                          > => {
                            if (plan.kind === 'reuse_tab') {
                              return {
                                ok: true,
                                bonusUrl: plan.bonusUrl,
                                slot: {
                                  targetId: plan.targetId,
                                  url: plan.bonusUrl,
                                  mode: 'reuse_tab',
                                  previousUrl: plan.previousUrl,
                                },
                              };
                            }
                            const created = bridge?.openTab
                              ? await bridge.openTab(plan.bonusUrl, { background: true })
                              : browser
                                ? await browser.newTab(plan.bonusUrl, { background: true })
                                : null;
                            if (!created?.ok) {
                              return { ok: false };
                            }
                            const targetKey = normalizeComparableUrl(plan.bonusUrl);
                            const added =
                              created.tab ??
                              created.tabs.find(
                                (item) => normalizeComparableUrl(item.url) === targetKey,
                              ) ??
                              created.tabs[created.tabs.length - 1];
                            const addedTid = added
                              ? added.targetId || added.id
                              : created.activeTabId;
                            if (added && addedTid) {
                              cachedTabsById.set(addedTid, { ...added });
                            }
                            return {
                              ok: true,
                              bonusUrl: plan.bonusUrl,
                              slot: {
                                targetId: addedTid,
                                url: plan.bonusUrl,
                                mode: 'new_tab',
                              },
                            };
                          },
                        );

                        for (const res of phase3Results) {
                          if (!res.ok) continue;
                          discoveredUrls.push(res.bonusUrl);
                          extraSlots.push(res.slot);
                        }

                        if (replacedSlots.length > 0 || extraSlots.length > 0) {
                          const compDeadline = Date.now() + 1_200;
                          const [replacedSummaries, extraSummaries] = await Promise.all([
                            Promise.all(
                              replacedSlots.map((slot) => pollSlotSummary(slot, compDeadline)),
                            ),
                            Promise.all(
                              extraSlots.map((slot) => pollSlotSummary(slot, compDeadline)),
                            ),
                          ]);
                          for (let ri = 0; ri < replacedSlots.length; ri += 1) {
                            const rSlot = replacedSlots[ri]!;
                            const nextSum = replacedSummaries[ri]!;
                            const prevSerp = sources[rSlot.sourceIndex]!;
                            sources[rSlot.sourceIndex] = {
                              ...nextSum,
                              topHeadlinesOrTextPreview:
                                nextSum.topHeadlinesOrTextPreview.length > 0
                                  ? nextSum.topHeadlinesOrTextPreview
                                  : prevSerp.topHeadlinesOrTextPreview,
                            };
                          }
                          sources = [...sources, ...extraSummaries];
                          if (deduped.length === 1) {
                            resolvedMode = 'search_multi_source';
                          }
                        }

                        // Guarantee zero leftover raw DuckDuckGo/search-engine cards lingering alongside real destination pages
                        const hasAnyRealDestination = sources.some(
                          (s) => !isSearchEnginePageUrl(s.url),
                        );
                        if (hasAnyRealDestination) {
                          const cleanedSources: typeof sources = [];
                          const leftoverCloseTargets: string[] = [];
                          for (let i = 0; i < sources.length; i += 1) {
                            const item = sources[i]!;
                            if (isSearchEnginePageUrl(item.url)) {
                              const tid = item.targetId ?? openedTargets[i]?.targetId;
                              if (tid) leftoverCloseTargets.push(tid);
                              continue;
                            }
                            cleanedSources.push(item);
                          }
                          if (leftoverCloseTargets.length > 0) {
                            const uniqueTargets = Array.from(new Set(leftoverCloseTargets));
                            await Promise.allSettled(
                              uniqueTargets.map((tid) => closeSlotTarget(tid)),
                            );
                          }
                          if (cleanedSources.length > 0) {
                            sources = cleanedSources;
                          }
                        }
                      }

                      const finalState = await listTabsNow();
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: {
                          ok: true,
                          mode: resolvedMode,
                          ...(searchQueries.length > 0 ? { queries: searchQueries } : {}),
                          ...(discoveredUrls.length > 0 ? { discoveredUrls } : {}),
                          activeTabId: finalState.activeTabId,
                          tabCount: finalState.tabs.length,
                          sources,
                        },
                      };
                    }
                    // Fallback when Host GPU Browser is unavailable: launch first URL in guest Chromium
                    const rt = deps.getMcpRuntime();
                    const launched = await rt.executeTool('app_launch', {
                      app: 'chromium',
                      args: [deduped[0]!],
                    });
                    return {
                      id: rpcReq.id,
                      ok: launched.ok,
                      ...(launched.ok
                        ? {
                            data: {
                              ok: true,
                              mode: 'guest_fallback',
                              sources: [
                                {
                                  targetId: null,
                                  url: deduped[0]!,
                                  title: '',
                                  pageTitle: '',
                                  headings: [],
                                  topItems: [],
                                  topHeadlinesOrTextPreview: [],
                                },
                              ],
                            },
                          }
                        : {
                            error: {
                              code: launched.error?.code ?? 'ACTION_BLOCKED',
                              message: launched.error?.message ?? 'Failed to launch browser',
                            },
                          }),
                    };
                  }

                  if (rpcReq.method === '__hi0_browser_eval__') {
                    const p = rpcReq.params ?? {};
                    const expression = typeof p.expression === 'string' ? p.expression : '';
                    const targetId =
                      typeof p.targetId === 'string'
                        ? p.targetId
                        : typeof p.target_id === 'string'
                          ? p.target_id
                          : undefined;
                    const app = typeof p.app === 'string' ? p.app : undefined;
                    const windowId =
                      typeof p.windowId === 'string'
                        ? p.windowId
                        : typeof p.window_id === 'string'
                          ? p.window_id
                          : undefined;
                    const cdpPort =
                      typeof p.cdpPort === 'number'
                        ? p.cdpPort
                        : typeof p.cdp_port === 'number'
                          ? p.cdp_port
                          : undefined;
                    const awaitPromise =
                      p.awaitPromise !== false && p.await_promise !== false;

                    const runtime = deps.getMcpRuntime();
                    if (typeof runtime.evaluateBrowserJs === 'function') {
                      const evalRes = await runtime.evaluateBrowserJs({
                        expression,
                        targetId,
                        app,
                        windowId,
                        cdpPort,
                        awaitPromise,
                      });
                      if (!evalRes.ok) {
                        return {
                          id: rpcReq.id,
                          ok: false,
                          error: evalRes.error ?? {
                            code: 'ACTION_BLOCKED',
                            message: 'hi0.ui.eval failed',
                          },
                        };
                      }
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: evalRes.data ?? null,
                      };
                    }
                    const browser = deps.getHostBrowser?.();
                    if (!browser?.cdpCommand) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: { code: 'INTERNAL_ERROR', message: 'CDP bridge is not configured' },
                      };
                    }
                    const cdpRes = await browser.cdpCommand<{
                      result?: { value?: unknown };
                      exceptionDetails?: { text?: string; exception?: { description?: string } };
                    }>(
                      'Runtime.evaluate',
                      { expression, returnByValue: true, awaitPromise },
                      targetId,
                    );
                    if (!cdpRes.ok || cdpRes.result?.exceptionDetails) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: {
                          code: 'ACTION_BLOCKED',
                          message:
                            cdpRes.result?.exceptionDetails?.exception?.description ??
                            cdpRes.result?.exceptionDetails?.text ??
                            cdpRes.error ??
                            'CDP Runtime.evaluate failed',
                        },
                      };
                    }
                    return {
                      id: rpcReq.id,
                      ok: true,
                      data: redactStructuredValue(cdpRes.result?.result?.value ?? null, {
                        maxDepth: 8,
                      }),
                    };
                  }

                  if (rpcReq.method === '__hi0_dev_port_expose__') {
                    const proxy = deps.getDevPortProxy?.();
                    if (!proxy) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: { code: 'INTERNAL_ERROR', message: 'DevPortProxy is unavailable' },
                      };
                    }
                    const p = rpcReq.params ?? {};
                    const name = typeof p.name === 'string' ? p.name : '';
                    const targetPort = Number(p.port);
                    const outcome = proxy.setAlias(name, targetPort);
                    if (!outcome.ok || !outcome.alias) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: {
                          code: 'INVALID_PARAMS',
                          message: outcome.error ?? 'Failed to register dev port alias',
                        },
                      };
                    }
                    const hubPort = deps.getHubPort?.() ?? 0;
                    const url =
                      hubPort > 0
                        ? `http://${outcome.alias}.hi0.localhost:${hubPort}`
                        : `http://${outcome.alias}.hi0.localhost`;
                    codeModeExposedCount += 1;
                    return {
                      id: rpcReq.id,
                      ok: true,
                      data: {
                        ok: true,
                        alias: outcome.alias,
                        port: outcome.port,
                        url,
                        portlessUrl: url,
                      },
                    };
                  }

                  if (rpcReq.method === '__hi0_dev_port_unexpose__') {
                    const proxy = deps.getDevPortProxy?.();
                    if (!proxy) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: { code: 'INTERNAL_ERROR', message: 'DevPortProxy is unavailable' },
                      };
                    }
                    const p = rpcReq.params ?? {};
                    const name = typeof p.name === 'string' ? p.name : '';
                    const removed = proxy.removeAlias(name);
                    return {
                      id: rpcReq.id,
                      ok: true,
                      data: { ok: true, name: name.trim().toLowerCase(), removed },
                    };
                  }

                  if (rpcReq.method === '__hi0_oauth_callback__') {
                    const proxy = deps.getDevPortProxy?.();
                    if (!proxy) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: { code: 'INTERNAL_ERROR', message: 'DevPortProxy is unavailable' },
                      };
                    }
                    const p = rpcReq.params ?? {};
                    const targetPort = Number(p.port);
                    if (p.revoke === true) {
                      const revoked = proxy.revokeOAuthCallback(targetPort);
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: { ok: true, port: targetPort, revoked },
                      };
                    }
                    const rawTtlSec =
                      typeof p.ttlSeconds === 'number'
                        ? p.ttlSeconds
                        : typeof p.ttl_sec === 'number'
                          ? p.ttl_sec
                          : 300;
                    const outcome = proxy.allowOAuthCallback(targetPort, rawTtlSec * 1000);
                    if (!outcome.ok) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: {
                          code: 'INVALID_PARAMS',
                          message: outcome.error ?? 'Invalid guest OAuth callback port',
                        },
                      };
                    }
                    return {
                      id: rpcReq.id,
                      ok: true,
                      data: outcome,
                    };
                  }

                  if (rpcReq.method === '__hi0_desktop_customize__') {
                    const desktopHost = deps.getDesktopCustomization?.();
                    if (!desktopHost) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: {
                          code: 'INTERNAL_ERROR',
                          message: 'DesktopCustomizationStore is unavailable',
                        },
                      };
                    }
                    const p = rpcReq.params ?? {};
                    const action = typeof p.action === 'string' ? p.action.trim() : 'list';

                    if (action === 'list') {
                      const state = desktopHost.getDesktopCustomization();
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: {
                          ok: true,
                          widgetCount: state.widgets.length,
                          widgets: state.widgets,
                        },
                      };
                    }

                    if (action === 'clear_widgets') {
                      const next = desktopHost.updateDesktopCustomization({ clearWidgets: true });
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: {
                          ok: true,
                          cleared: true,
                          widgetCount: next.widgets.length,
                          widgets: next.widgets,
                        },
                      };
                    }

                    if (action === 'remove_widget') {
                      const targetId = typeof p.id === 'string' ? p.id.trim() : '';
                      if (!targetId) {
                        return {
                          id: rpcReq.id,
                          ok: false,
                          error: {
                            code: 'INVALID_PARAMS',
                            message: 'hi0.desktop.remove requires a non-empty widget id',
                          },
                        };
                      }
                      const next = desktopHost.updateDesktopCustomization({
                        removeWidgetId: targetId,
                      });
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: {
                          ok: true,
                          removedId: targetId.toLowerCase(),
                          widgetCount: next.widgets.length,
                          widgets: next.widgets,
                        },
                      };
                    }

                    if (action === 'upsert_widget') {
                      const nested =
                        p.widget && typeof p.widget === 'object' && !Array.isArray(p.widget)
                          ? (p.widget as Record<string, unknown>)
                          : {};
                      const rawWidget = {
                        ...p,
                        ...nested,
                      } as Partial<DesktopWidgetItem> & Record<string, unknown>;
                      delete rawWidget.action;
                      delete rawWidget.widget;

                      const current = desktopHost.getDesktopCustomization();
                      const rawId = typeof rawWidget.id === 'string' ? rawWidget.id.trim().toLowerCase() : '';
                      const cleanSlug = rawId
                        .replace(/[^a-z0-9_-]+/g, '-')
                        .replace(/^-+|-+$/g, '')
                        .slice(0, 48);
                      const existing = cleanSlug
                        ? current.widgets.find((w) => w.id === cleanSlug)
                        : undefined;
                      const validated = normalizeDesktopWidget(
                        cleanSlug ? { ...rawWidget, id: cleanSlug } : rawWidget,
                        existing,
                      );
                      if (!validated) {
                        return {
                          id: rpcReq.id,
                          ok: false,
                          error: {
                            code: 'INVALID_PARAMS',
                            message:
                              rawWidget.kind === 'intelligent-ui'
                                ? 'Invalid intelligent-ui widget: requires a valid Hi0UiDocument in `ui`'
                                : 'Invalid desktop widget payload or unsupported widget kind',
                          },
                        };
                      }
                      const next = desktopHost.updateDesktopCustomization({
                        upsertWidget: validated,
                      });
                      return {
                        id: rpcReq.id,
                        ok: true,
                        data: {
                          ok: true,
                          widget: validated,
                          widgetCount: next.widgets.length,
                          widgets: next.widgets,
                        },
                      };
                    }

                    return {
                      id: rpcReq.id,
                      ok: false,
                      error: {
                        code: 'INVALID_PARAMS',
                        message: `Unsupported hi0.desktop action: ${action}`,
                      },
                    };
                  }

                  if (!isAllowedCodeModeRpcMethod(rpcReq.method)) {
                    return {
                      id: rpcReq.id,
                      ok: false,
                      error: {
                        code: 'ACTION_BLOCKED',
                        message: `Unsupported RPC method: ${rpcReq.method}`,
                      },
                    };
                  }

                  if (UI_MUTATING_RPC_METHODS.has(rpcReq.method)) {
                    if (!preFirstUiCaptured) {
                      preFirstUiCaptured = true;
                      preFirstUiCheckpoint = await captureDesktopFrameCheckpoint();
                    } else if (uiInputActionCount === 4 && !midLoopUiCaptured) {
                      midLoopUiCaptured = true;
                      midLoopUiCheckpoint = await captureDesktopFrameCheckpoint();
                    }
                    uiInputActionCount += 1;
                  }

                  const rawSubParams =
                    rpcReq.params && typeof rpcReq.params === 'object' ? rpcReq.params : {};
                  const subParams =
                    rpcReq.method === 'ui_act' &&
                    rawSubParams.returnDelta === undefined &&
                    (rawSubParams.action === 'press' ||
                      rawSubParams.action === 'hover' ||
                      rawSubParams.action === 'scroll')
                      ? { ...rawSubParams, returnDelta: false }
                      : rawSubParams;

                  const subRes = await runMcpTool(
                    rpcReq.method as McpToolName,
                    subParams,
                    {
                      client,
                      userId: osUser.id,
                      token: meta?.token,
                      sessionId: meta?.sessionId,
                      hostProfile: meta?.hostProfile,
                      turnId: meta?.turnId,
                      turnTitle: meta?.turnTitle,
                      phaseTitle: entry.phaseTitle,
                      nestedCodeMode: true,
                      trustedInternalAdmin: Boolean(
                        meta?.trustedInternalAdmin && osUser.id === 'admin',
                      ),
                    },
                  );
                  if (subRes.ok) {
                    return { id: rpcReq.id, ok: true, data: subRes.data ?? { ok: true } };
                  }
                  return {
                    id: rpcReq.id,
                    ok: false,
                    error: {
                      code: subRes.error?.code ?? 'INTERNAL_ERROR',
                      message: subRes.error?.message ?? 'RPC call failed',
                    },
                  };
                },
              });

              let screenshotPayload: Record<string, unknown> = {};
              let uiVerificationPayload: Record<string, unknown> = {};
              const preCheckpoint = preFirstUiCheckpoint as DesktopFrameCheckpoint | null;
              const midCheckpoint = midLoopUiCheckpoint as DesktopFrameCheckpoint | null;
              const shouldCapturePostFrame =
                execRes.ok &&
                (effectiveInput.includeScreenshot === true ||
                  (uiInputActionCount >= 5 && (preCheckpoint !== null || midCheckpoint !== null)));

              if (shouldCapturePostFrame && !deps.arbiter.guardMcpTool('ui_screenshot')) {
                const applyUiVerification = (postCheckpoint: DesktopFrameCheckpoint): number => {
                  let unchangedCount = 0;
                  if (
                    uiInputActionCount >= 1 &&
                    preCheckpoint &&
                    isSameDesktopFrame(preCheckpoint, postCheckpoint)
                  ) {
                    unchangedCount = uiInputActionCount;
                  } else if (
                    uiInputActionCount >= 8 &&
                    midCheckpoint &&
                    isSameDesktopFrame(midCheckpoint, postCheckpoint)
                  ) {
                    unchangedCount = uiInputActionCount - 4;
                  }

                  if (unchangedCount > 0) {
                    uiVerificationPayload = {
                      uiActionCount: uiInputActionCount,
                      uiChanged: false,
                      unchangedUiActions: unchangedCount,
                      warning:
                        unchangedCount === uiInputActionCount
                          ? `UI_UNCHANGED_AFTER_ACTIONS: Desktop pixels did not change at all after ${uiInputActionCount} UI input action(s). Inputs were ignored or blocked by a modal, unfocused element, or terminal screen state. Inspect the screenshot/DOM directly and do NOT assume your actions succeeded or extrapolate from loop counters.`
                          : `UI_UNCHANGED_AFTER_ACTIONS: Desktop pixels stopped changing for the last ${unchangedCount} of ${uiInputActionCount} UI input actions (likely blocked by a confirmation modal, game-over overlay, or lost focus). Inspect the attached screenshot and report strictly what is visible on screen.`,
                    };
                  } else if (uiInputActionCount > 0 && preCheckpoint) {
                    uiVerificationPayload = {
                      uiActionCount: uiInputActionCount,
                      uiChanged: true,
                    };
                  }
                  return unchangedCount;
                };

                const attachScreenshotPayload = (postSample: {
                  dataBase64: string;
                  mimeType: string;
                  width?: number;
                  height?: number;
                }): void => {
                  screenshotPayload = {
                    screenshotBase64: postSample.dataBase64,
                    screenshotMimeType: postSample.mimeType,
                    ...(postSample.width !== undefined ? { screenshotWidth: postSample.width } : {}),
                    ...(postSample.height !== undefined
                      ? { screenshotHeight: postSample.height }
                      : {}),
                  };
                };

                const hasSignatureCheckpoint =
                  preCheckpoint?.source === 'signature' || midCheckpoint?.source === 'signature';

                let handledViaSignature = false;
                if (
                  hasSignatureCheckpoint &&
                  typeof mcpRuntime.getDesktopFrameSignature === 'function'
                ) {
                  const postSig = mcpRuntime.getDesktopFrameSignature();
                  if (postSig.status === 'blocked') {
                    handledViaSignature = true;
                  } else if (postSig.status === 'ok') {
                    handledViaSignature = true;
                    const unchangedCount = applyUiVerification({
                      source: 'signature',
                      commitSeq: postSig.commitSeq,
                      hash: postSig.hash,
                    });
                    // Attach screenshot when requested OR automatically when a multi-step UI loop got stuck!
                    if (effectiveInput.includeScreenshot === true || unchangedCount > 0) {
                      const postSample = await captureDesktopFrameSample();
                      if (postSample) {
                        attachScreenshotPayload(postSample);
                      }
                    }
                  }
                }

                if (
                  !handledViaSignature &&
                  (effectiveInput.includeScreenshot === true ||
                    preCheckpoint?.source === 'screenshot' ||
                    midCheckpoint?.source === 'screenshot')
                ) {
                  const postSample = await captureDesktopFrameSample();
                  if (postSample) {
                    const unchangedCount = applyUiVerification({
                      source: 'screenshot',
                      hash: postSample.hash,
                    });
                    // Attach screenshot when requested OR automatically when a multi-step UI loop got stuck!
                    if (effectiveInput.includeScreenshot === true || unchangedCount > 0) {
                      attachScreenshotPayload(postSample);
                    }
                  }
                }
              }

              const snap = deps.arbiter.getSnapshot();
              const mapErrCode = (raw?: string): ErrorCode => {
                if (
                  raw === 'TIMEOUT' ||
                  raw === 'HUMAN_IN_CONTROL' ||
                  raw === 'ACTION_BLOCKED' ||
                  raw === 'RATE_LIMITED' ||
                  raw === 'PAYLOAD_TOO_LARGE' ||
                  raw === 'EXEC_FAILED' ||
                  raw === 'SCRIPT_ERROR'
                ) {
                  return raw;
                }
                return 'INTERNAL_ERROR';
              };

              const liveShadowWins = shadow?.windows() ?? [];
              const liveWindowsText =
                liveShadowWins.length > 0
                  ? formatCompactWindows(liveShadowWins as unknown as CompactWindowEntry[]).text
                  : undefined;

              result = {
                ok: execRes.ok,
                epoch: snap.epoch,
                controlState: snap.state,
                data: {
                  language,
                  exitCode: execRes.exitCode,
                  timedOut: execRes.timedOut,
                  aborted: execRes.aborted,
                  ...(execRes.result !== undefined ? { result: execRes.result } : {}),
                  stdoutTail: redactSecretText(execRes.stdoutTail),
                  stderrTail: redactSecretText(execRes.stderrTail),
                  elapsedMs: execRes.elapsedMs,
                  rpcCount: execRes.rpcCount,
                  deliveredOutputs: execRes.deliveredOutputs,
                  ...uiVerificationPayload,
                  ...(liveWindowsText ? { windowsText: liveWindowsText } : {}),
                  ...screenshotPayload,
                },
                ...(execRes.ok
                  ? {}
                  : {
                      error: {
                        code: mapErrCode(execRes.error?.code),
                        message: execRes.error?.message ?? 'Code Mode execution failed',
                      },
                    }),
                disposition: {
                  delivery: execRes.ok ? 'confirmed' : 'dispatched',
                  retry: 'safe',
                },
              };
            } finally {
              if (meta?.signal && onCallerAbortCode) {
                meta.signal.removeEventListener('abort', onCallerAbortCode);
              }
              deps.activeCodeModeAborts.delete(abortCtrl);
            }
          }
        }
      } else {
        if (tool === 'human_takeover' && !isBuiltinToolCall && !meta?.trustedInternalAdmin) {
          const rawAction =
            typeof effectiveInput.action === 'string'
              ? effectiveInput.action.trim().toLowerCase()
              : 'request';
          if (rawAction !== 'wait') {
            deps.onRequestShellWindowWake?.({
              hostProfile: meta?.hostProfile,
              trigger: 'takeover',
              sessionKey: meta?.sessionId || osUser.id,
            });
          }
        }
        result = await mcpRuntime.executeTool(tool, effectiveInput, {
          userId: osUser.id,
          sessionId: meta?.sessionId,
          ...(meta?.signal ? { signal: meta.signal } : {}),
          onShellChunk: appendOutput,
          ...(fgShellController ? { shellSignal: fgShellController.signal } : {}),
          onShellBackgroundStart: (info) => {
            deps.shellRuns.startRun(
              {
                runId: info.jobId,
                actionId,
                jobId: info.jobId,
                client,
                userId: osUser.id,
                userDisplayName: osUser.displayName,
                userColor: osUser.color,
                command: info.command,
                cwd: info.cwd,
                background: true,
                logPath: info.logPath,
              },
              info.controller,
            );
          },
          onShellBackgroundChunk: (jobId, stream, chunk) => {
            deps.shellRuns.appendChunk(jobId, stream, chunk);
          },
          onShellBackgroundDone: (jobId, info) => {
            deps.shellRuns.finishRun(jobId, info);
          },
          onHighlight: (rect) => {
            const { label: rectLabel, ...rectGeom } = rect;
            const hl = { ...rectGeom, space: 'viewport_logical' as const };
            entry.highlight = hl;
            const rawCursorLabel = (entry.phaseTitle || rectLabel || summary || '').trim();
            const safeCursorLabel =
              rawCursorLabel && !rawCursorLabel.startsWith('{') && !rawCursorLabel.startsWith('[')
                ? rawCursorLabel
                : rectLabel || '';
            deps.onAgentCursor?.({
              x: hl.x,
              y: hl.y,
              width: hl.width,
              height: hl.height,
              kind: hl.kind,
              from: hl.from,
              to: hl.to,
              windowKey: hl.windowKey,
              agentName: osUser.displayName || client,
              agentColor: osUser.color,
              label: safeCursorLabel,
            });
            deps.broadcastControlEvent({
              type: 'action.intent',
              seq: deps.nextSeq(),
              epoch: deps.arbiter.getSnapshot().epoch,
              actionId,
              tier,
              tool,
              summary,
              ...(summaryI18n ? { summaryI18n } : {}),
              highlight: hl,
            });
            deps.broadcastActivityEvent({
              type: 'activity.highlight',
              actionId,
              userId: osUser.id,
              userDisplayName: osUser.displayName,
              userColor: osUser.color,
              tier,
              tool,
              summary,
              ...(summaryI18n ? { summaryI18n } : {}),
              highlight: hl,
            });
          },
        });
      }
    } finally {
      if (deps.autoYieldOnAgentTask && !isBuiltinToolCall && !isNestedCodeMode) {
        const remainingTools = deps.decrementActiveExternalAgentTools();
        if (remainingTools === 0 && deps.arbiter.getSnapshot().state === 'AGENT_CONTROL') {
          if (meta?.signal?.aborted && deps.settleExternalAgentIdle) {
            deps.settleExternalAgentIdle();
          } else {
            const liveHierarchies = deps.getSessionTracker()?.getLiveHierarchies() ?? [];
            const turnHasOutputs = Boolean(
              liveHierarchies[0]?.phases.some((p) => p.outputs.length > 0),
            );
            const deliveredOutputsCount =
              codeModeDeliveredCount +
              (Array.isArray(workDeclaration?.outputs) ? workDeclaration.outputs.length : 0);
            const defaultDelayMs = computeExternalAgentIdleYieldMs({
              tool,
              hasUnfinishedPlan: false,
              deliveredOutputsCount,
              exposedDevPortCount: codeModeExposedCount,
              callSucceeded: Boolean(result?.ok),
              turnHasOutputs,
            });
            const idleDelayMs =
              deps.configuredExternalAgentIdleYieldMs !== undefined
                ? Boolean(result?.ok) &&
                  (deliveredOutputsCount > 0 || turnHasOutputs || codeModeExposedCount > 0)
                  ? Math.min(deps.configuredExternalAgentIdleYieldMs, 5_000)
                  : deps.configuredExternalAgentIdleYieldMs
                : defaultDelayMs;
            deps.scheduleExternalAgentIdleYield(idleDelayMs);
          }
        }
      }
    }

    if (flushTimer) {
      clearTimeout(flushTimer);
      flushChunks();
    }

    const resAt = Date.now();
    const elapsedMs = resAt - startedAt;
    const wsRoot = deps.getCurrentSpaceState().spaceDir || deps.workspaceDir;

    entry.finishedAt = resAt;
    entry.elapsedMs = elapsedMs;
    const ownerInfo: OutputOwnerInfo = {
      userId: osUser.id,
      displayName: osUser.displayName,
      color: osUser.color,
    };
    if (result!.ok) {
      entry.status = 'ok';
      if (result!.data && typeof result!.data === 'object') {
        const rd = result!.data as Record<string, unknown>;
        if (typeof rd.savedPath === 'string' && rd.savedPath) {
          entry.savedPath = rd.savedPath;
          deps.outputOwners.set(rd.savedPath, ownerInfo);
        }
        if (typeof rd.strokeCount === 'number') {
          entry.strokeCount = rd.strokeCount;
        }
      }
      if (tool === 'hi0_execute' && result!.data && typeof result!.data === 'object') {
        const cm = result!.data as {
          exitCode?: unknown;
          stdoutTail?: unknown;
          stderrTail?: unknown;
          rpcCount?: unknown;
          deliveredOutputs?: unknown;
        };
        if (typeof cm.exitCode === 'number') {
          entry.exitCode = cm.exitCode;
        }
        if (typeof cm.rpcCount === 'number') {
          entry.rpcCount = cm.rpcCount;
        }
        if (Array.isArray(cm.deliveredOutputs) && cm.deliveredOutputs.length > 0) {
          const validDeliverables = cm.deliveredOutputs
            .filter(
              (d): d is { path: string; title: string } =>
                Boolean(d) &&
                typeof d === 'object' &&
                typeof (d as { path?: unknown }).path === 'string',
            )
            .map((d) => ({
              path: d.path,
              title: typeof d.title === 'string' ? d.title : '',
            }));
          if (validDeliverables.length > 0) {
            entry.deliveredOutputs = validDeliverables;
          }
        }
        const combined = [
          typeof cm.stdoutTail === 'string' ? cm.stdoutTail : '',
          typeof cm.stderrTail === 'string' ? cm.stderrTail : '',
        ]
          .filter(Boolean)
          .join('\n');
        if (!entry.outputTail && combined) {
          entry.outputTail = redactSecretText(combined).slice(-MAX_OUTPUT_TAIL_CHARS);
        }
        const rawResPreview = formatToolResultPreview(tool, result!.data);
        if (rawResPreview) {
          entry.resultPreview = redactSecretText(rawResPreview);
        }
      } else if (tool === 'shell_exec' && result!.data && typeof result!.data === 'object') {
        const sh = result!.data as { exitCode?: unknown; stdout?: unknown; stderr?: unknown };
        if (typeof sh.exitCode === 'number') {
          entry.exitCode = sh.exitCode;
          if (sh.exitCode !== 0) entry.status = 'error';
        }
        const combined = [
          typeof sh.stdout === 'string' ? sh.stdout : '',
          typeof sh.stderr === 'string' ? sh.stderr : '',
        ]
          .filter(Boolean)
          .join('\n');
        if (!entry.outputTail && combined) {
          entry.outputTail = redactSecretText(combined).slice(-MAX_OUTPUT_TAIL_CHARS);
        }
        if (fgShellRunId) {
          const exitCode = typeof sh.exitCode === 'number' ? sh.exitCode : 0;
          const status = fgShellController?.signal.aborted
            ? 'cancelled'
            : exitCode === 0
              ? 'completed'
              : 'failed';
          deps.shellRuns.finishRun(fgShellRunId, {
            status,
            exitCode,
            ...(combined ? { outputFallback: combined } : {}),
          });
        }
      } else if (result!.data !== undefined) {
        const rawResPreview = formatToolResultPreview(tool, result!.data);
        if (rawResPreview) {
          entry.resultPreview = redactSecretText(rawResPreview);
        }
      }
    } else {
      entry.errorCode = result!.error?.code;
      entry.errorMessage = result!.error?.message;
      entry.status = result!.error?.code === 'HUMAN_IN_CONTROL' ? 'blocked' : 'error';
      if (tool === 'hi0_execute' && result!.data && typeof result!.data === 'object') {
        const cm = result!.data as {
          exitCode?: unknown;
          stdoutTail?: unknown;
          stderrTail?: unknown;
          rpcCount?: unknown;
        };
        if (typeof cm.exitCode === 'number') {
          entry.exitCode = cm.exitCode;
        }
        if (typeof cm.rpcCount === 'number') {
          entry.rpcCount = cm.rpcCount;
        }
        const combined = [
          typeof cm.stdoutTail === 'string' ? cm.stdoutTail : '',
          typeof cm.stderrTail === 'string' ? cm.stderrTail : '',
        ]
          .filter(Boolean)
          .join('\n');
        if (!entry.outputTail && combined) {
          entry.outputTail = redactSecretText(combined).slice(-MAX_OUTPUT_TAIL_CHARS);
        }
      }
      if (fgShellRunId) {
        deps.shellRuns.finishRun(fgShellRunId, {
          status: fgShellController?.signal.aborted ? 'cancelled' : 'failed',
          exitCode: fgShellController?.signal.aborted ? 130 : 1,
          ...(result!.error?.message ? { outputFallback: result!.error.message } : {}),
        });
      }
    }
    if (result!.error?.code === 'HUMAN_IN_CONTROL') {
      deps.broadcastActivityEvent({
        type: 'activity.blocked',
        actionId,
        client,
        userId: osUser.id,
        userDisplayName: osUser.displayName,
        userColor: osUser.color,
        tool,
        summary,
        ...(summaryI18n ? { summaryI18n } : {}),
        errorCode: 'HUMAN_IN_CONTROL',
        at: Date.now(),
      });
    }

    const recordedMeta = sessionTracker?.recordCompletedActivity(entry, {
      input: effectiveInput,
      sessionId: meta?.sessionId,
      resultTitle: result!.delta?.titleChanged,
      resultUrl: result!.delta?.urlChanged,
    });
    if (recordedMeta) {
      if (recordedMeta.sessionId) entry.sessionId = recordedMeta.sessionId;
      entry.traceId = recordedMeta.traceId;
      entry.traceTitle = recordedMeta.traceTitle;
      entry.turnId = recordedMeta.turnId;
      entry.turnTitle = recordedMeta.turnTitle;
      entry.traceSource = recordedMeta.traceSource;
      if (recordedMeta.phaseId) entry.phaseId = recordedMeta.phaseId;
      if (recordedMeta.phaseKind) entry.phaseKind = recordedMeta.phaseKind;
      if (recordedMeta.phaseTitle) entry.phaseTitle = recordedMeta.phaseTitle;
      if (typeof recordedMeta.phaseStepCount === 'number') {
        entry.phaseStepCount = recordedMeta.phaseStepCount;
      }
      if (typeof recordedMeta.phaseElapsedMs === 'number') {
        entry.phaseElapsedMs = recordedMeta.phaseElapsedMs;
      }
    }

    const declaredDeliverables =
      workDeclaration?.outputs && workDeclaration.outputs.length > 0 && result!.ok
        ? deps.declaredOutputs.declareOutputs(workDeclaration.outputs, {
            owner: { userId: osUser.id, displayName: osUser.displayName, color: osUser.color },
            sessionId: recordedMeta?.traceId ?? entry.traceId,
            turnId: recordedMeta?.turnId ?? entry.turnId,
            wsRoot,
            extraRoots: deps.getEffectiveSpaceRoots(),
          })
        : [];

    if (
      result!.ok &&
      result!.data &&
      typeof result!.data === 'object' &&
      !Array.isArray(result!.data) &&
      (sessionTracker || declaredDeliverables.length > 0)
    ) {
      const extras: Record<string, unknown> = {};
      if (declaredDeliverables.length > 0) {
        extras.declaredOutputs = declaredDeliverables.map((d) => ({
          path: d.path,
          title: d.title,
        }));
      }
      if (sessionTracker && recordedMeta && (workDeclaration || tool === 'app_list')) {
        extras.traceSession = {
          sessionId: recordedMeta.traceId,
          sessionTitle: recordedMeta.traceTitle,
          turnId: recordedMeta.turnId,
          turnTitle: recordedMeta.turnTitle,
          source: recordedMeta.traceSource,
          ...(recordedMeta.phaseId ? { phaseId: recordedMeta.phaseId } : {}),
          ...(recordedMeta.phaseTitle ? { phaseTitle: recordedMeta.phaseTitle } : {}),
        };
      }
      if (sessionTracker && tool === 'app_list') {
        extras.recentSessions = sessionTracker.listRecentSessions(5);
      }
      if (Object.keys(extras).length > 0) {
        result = {
          ...result!,
          data: {
            ...(result!.data as Record<string, unknown>),
            ...extras,
          },
        };
      }
    }

    const finalResult = result!;
    const emitActionResultAndDone = async (workspaceDiff: string[]): Promise<void> => {
      deps.broadcastControlEvent({
        type: 'action.result',
        seq: deps.nextSeq(),
        epoch: finalResult.epoch,
        actionId,
        ok: finalResult.ok,
        elapsedMs,
        disposition: finalResult.disposition,
        ...(finalResult.error ? { errorCode: finalResult.error.code } : {}),
        ...(workspaceDiff.length > 0 ? { workspaceDiff } : {}),
      });

      const emitDone = (
        recentOutputs?: Awaited<ReturnType<typeof deps.listOutputsWithOwners>>,
      ) => {
        deps.broadcastActivityEvent({
          type: 'activity.done',
          entry: { ...entry },
          ...(recordedMeta?.liveHierarchy ? { liveHierarchy: recordedMeta.liveHierarchy } : {}),
          ...(recentOutputs ? { recentOutputs } : {}),
        });
      };

      const shouldBroadcastOutputs =
        declaredDeliverables.length > 0 || codeModeDeliveredCount > 0 || workspaceDiff.length > 0;
      const hasSubscribers = deps.hasActivitySubscribers ? deps.hasActivitySubscribers() : true;
      if (shouldBroadcastOutputs && hasSubscribers) {
        let recentOutputs: Awaited<ReturnType<typeof deps.listOutputsWithOwners>> | undefined;
        try {
          recentOutputs = await deps.listOutputsWithOwners(wsRoot);
        } catch {
          // Never drop activity.done on output listing errors
        } finally {
          emitDone(recentOutputs);
        }
      } else {
        emitDone();
      }
    };

    const enqueuePostActionJob = (job: () => Promise<void>): void => {
      pendingPostActionJobs += 1;
      postActionEmitChain = postActionEmitChain
        .then(job)
        .catch(() => {})
        .finally(() => {
          pendingPostActionJobs = Math.max(0, pendingPostActionJobs - 1);
        });
    };

    if (wsBeforePromise) {
      enqueuePostActionJob(async () => {
        let workspaceDiff: string[] = [];
        try {
          const wsBefore = await wsBeforePromise;
          const wsAfter = await takeWorkspaceSnapshot(wsRoot).catch(
            () => new Map<string, { mtimeMs: number; size: number }>(),
          );
          workspaceDiff = diffWorkspaceTree(wsBefore, wsAfter);
          if (workspaceDiff.length > 0) {
            entry.workspaceDiff = workspaceDiff;
            for (const p of workspaceDiff) {
              deps.outputOwners.set(p, ownerInfo);
            }
          }
        } catch {
          // Never drop action.result or activity.done on filesystem errors
        }
        await emitActionResultAndDone(workspaceDiff);
      });
    } else if (pendingPostActionJobs > 0) {
      enqueuePostActionJob(() => emitActionResultAndDone([]));
    } else {
      const shouldBroadcastOutputs =
        declaredDeliverables.length > 0 || codeModeDeliveredCount > 0;
      const hasSubscribers = deps.hasActivitySubscribers ? deps.hasActivitySubscribers() : true;
      if (shouldBroadcastOutputs && hasSubscribers) {
        enqueuePostActionJob(() => emitActionResultAndDone([]));
      } else {
        void emitActionResultAndDone([]);
      }
    }

    return finalResult;
    } finally {
      if (meta?.signal && onCallerAbortShell) {
        meta.signal.removeEventListener('abort', onCallerAbortShell);
      }
      if (fgShellRunId && deps.shellRuns.getRun(fgShellRunId)?.status === 'running') {
        deps.shellRuns.finishRun(fgShellRunId, {
          status: fgShellController?.signal.aborted ? 'cancelled' : 'failed',
          exitCode: fgShellController?.signal.aborted ? 130 : 1,
        });
      }
    }
  }

  return {
    runMcpTool,
  };
}
