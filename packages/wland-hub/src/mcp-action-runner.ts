import { copyFileSync, existsSync, lstatSync, statSync } from 'node:fs';
import { basename, join, posix, resolve } from 'node:path';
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
  snapshotWorkspaceTree,
  type ActivityEntry,
  type ActivityStreamEvent,
  type OutputOwnerInfo,
} from './activity.js';
import type { InputArbiter } from './arbiter.js';
import { isAllowedCodeModeRpcMethod, type CodeModeDispatcher } from './code-mode-bridge.js';
import { searchCodeModeRecipes } from './code-mode-recipes.js';
import { getSdkQuickReference } from './code-mode-sdk.js';
import { formatCompactWindows, type CompactWindowEntry } from './compact-snapshot.js';
import { computeExternalAgentIdleYieldMs } from './control-coordinator.js';
import type { CredentialSubstitutionProxy } from './credential-proxy.js';
import type { DeclaredOutputsStore } from './declared-outputs.js';
import type { DemoDirector } from './demo-director.js';
import type { HostDockerRelayManager } from './docker-relay.js';
import type { HostEgressProxy } from './egress-proxy.js';
import type { HostFsRelayManager } from './hostfs-relay.js';
import type { McpBehaviorGovernor, SessionBehaviorContext } from './mcp-behavior.js';
import type { createMcpRuntime, HostFolderLinkApprovalResult } from './mcp-runtime.js';
import type { NetworkEgressPolicy } from './network-egress.js';
import { redactSecretText } from './redaction.js';
import type { ShadowCompositor } from './shadow-compositor.js';
import type { ShellRunRegistry } from './shell-stream.js';
import { resolveSafeSpacePath, type LinkedHostFolder, type SpaceState } from './space-config.js';
import { parseTraceWorkDeclaration, type VisualTraceRecorder } from './trace-recorder.js';
import type { OsUser, OsUserManager } from './users.js';
import type { GuestAppInfo } from './vm-driver.js';

const MAX_OUTPUT_TAIL_CHARS = 16_000;
const MAX_ACTIVITY_ENTRIES = 500;

export interface McpToolCallMeta {
  client?: string;
  userId?: string;
  token?: string;
  sessionId?: string;
  turnId?: string;
  turnTitle?: string;
  nestedCodeMode?: boolean;
  /** True ONLY for in-process trusted callers (built-in runner / un-aliased local console REST). */
  trustedInternalAdmin?: boolean;
}

export function createMcpActionRunner(deps: {
  demoMode: boolean;
  enableStudioApps?: boolean;
  autoYieldOnAgentTask: boolean;
  configuredExternalAgentIdleYieldMs?: number;
  workspaceDir?: string;
  arbiter: InputArbiter;
  osUsers: OsUserManager;
  behaviorGovernor: McpBehaviorGovernor;
  shellRuns: ShellRunRegistry;
  declaredOutputs: DeclaredOutputsStore;
  outputOwners: Map<string, OutputOwnerInfo>;
  activityLog: ActivityEntry[];
  activeCodeModeAborts: Set<AbortController>;
  credentialProxy: CredentialSubstitutionProxy | null;
  egressProxy: HostEgressProxy | null;
  getMcpRuntime: () => ReturnType<typeof createMcpRuntime>;
  getShadow: () => ShadowCompositor | undefined;
  getVmStatus?: () => Promise<{ apps?: GuestAppInfo[] } | null>;
  getTraceRecorder: () => VisualTraceRecorder | null;
  getHostFsRelay: () => HostFsRelayManager | null;
  getDockerRelay: () => HostDockerRelayManager | null;
  getDemoDirector: () => DemoDirector | null;
  getCurrentSpaceState: () => SpaceState;
  getEffectiveSpaceRoots: () => LinkedHostFolder[];
  getNetworkEgressPolicy: () => NetworkEgressPolicy;
  getOrCreateCodeModeDispatcher: () => CodeModeDispatcher | null;
  enforceSingleDemoAgent: (keepUserId: string) => void;
  recordMcpClient: (clientName: string | undefined) => string;
  listOutputsWithOwners: (wsRoot: string | undefined) => ReturnType<DeclaredOutputsStore['list']>;
  findApprovedHostRoot: (
    rawInput: string,
  ) =>
    | { approved: true; hostPath: string; readOnly: boolean; alreadyInSpace: boolean }
    | { approved: false; hostPath?: string; error?: string };
  requestHostFolderLinkFromMcp: (req: {
    hostPath: string;
    name?: string;
    reason?: string;
    client?: string;
  }) => Promise<HostFolderLinkApprovalResult>;
  isFolderApprovalTakeoverActive: () => boolean;
  setFolderApprovalTakeoverActive: (active: boolean) => void;
  hasPendingFolderLinkRequests: () => boolean;
  cancelAllPendingFolderLinkRequests: (reason: string) => void;
  getLastHumanClientId: () => string;
  setLastHumanClientId: (clientId: string) => void;
  clearExternalAgentIdleTimer: () => void;
  incrementActiveExternalAgentTools: () => void;
  decrementActiveExternalAgentTools: () => number;
  scheduleExternalAgentIdleYield: (delayMs: number) => void;
  nextSeq: () => number;
  makeStateEvent: () => HubServerEvent;
  broadcastControlEvent: (ev: HubServerEvent) => void;
  broadcastActivityEvent: (ev: ActivityStreamEvent) => void;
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
}) {
  let actionSeq = 0;
  let cachedBootApps: { at: number; apps: GuestAppInfo[] } | null = null;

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
    const resolvedOsUser: OsUser | null =
      tokenUser ??
      (meta?.trustedInternalAdmin
        ? deps.osUsers.get('admin')!
        : deps.demoMode
          ? deps.osUsers.resolveOrCreate(rawIdentity || 'preview-agent', 'mcp-host')
          : deps.osUsers.resolveExisting(rawIdentity));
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
    if (deps.demoMode && osUser.role === 'agent') {
      deps.enforceSingleDemoAgent(osUser.id);
    }

    const workDeclaration = parseTraceWorkDeclaration(input.declare);
    const hostFsRelay = deps.getHostFsRelay();
    const traceRecorder = deps.getTraceRecorder();
    const shadow = deps.getShadow();
    const currentSpaceState = deps.getCurrentSpaceState();

    const rootSessionKey = meta?.sessionId || `user:${osUser.id}`;
    let sessionPrimaryRoot = hostFsRelay?.getSessionRoots(rootSessionKey)[0];
    let defaultSessionCwd =
      sessionPrimaryRoot && hostFsRelay?.getStatus().running
        ? sessionPrimaryRoot.containerPath
        : '/workspace';
    const effectiveInput: Record<string, unknown> = { ...input };
    delete effectiveInput.declare;
    if (
      tool === 'shell_exec' &&
      (typeof effectiveInput.cwd !== 'string' || !effectiveInput.cwd.trim())
    ) {
      effectiveInput.cwd = defaultSessionCwd;
    }
    if (tool === 'workspace_files' && effectiveInput.action === 'link_host_folder') {
      effectiveInput._client = meta?.client || osUser.displayName || '外部 Agent';
    }

    const tier = inferActionTier(tool, effectiveInput);
    const { summary, summaryI18n } = describeMcpToolCall(tool, effectiveInput);
    const client = deps.recordMcpClient(
      meta?.client === 'hi0-builtin' ? 'hi0-builtin' : meta?.client || osUser.id,
    );
    const sessionWorkspaceName = meta?.sessionId
      ? hostFsRelay?.getSessionRoots(meta.sessionId)[0]?.name
      : undefined;
    const liveTracePreview = traceRecorder?.peekLiveMeta(
      {
        client,
        userId: osUser.id,
        userDisplayName: osUser.displayName,
        userColor: osUser.color,
        summary,
        tool,
        ...(tool === 'shell_exec' && typeof effectiveInput.command === 'string'
          ? { command: effectiveInput.command }
          : {}),
      },
      {
        input: effectiveInput,
        sessionId: meta?.sessionId,
        turnId: meta?.turnId,
        turnTitle: meta?.turnTitle,
        workspaceName: sessionWorkspaceName,
        now: startedAt,
      },
    );

    const entry: ActivityEntry = {
      actionId,
      client,
      userId: osUser.id,
      userDisplayName: osUser.displayName,
      userColor: osUser.color,
      ...(liveTracePreview?.sessionId ?? meta?.sessionId
        ? { sessionId: liveTracePreview?.sessionId ?? meta?.sessionId }
        : {}),
      ...(liveTracePreview?.traceId ? { traceId: liveTracePreview.traceId } : {}),
      ...(liveTracePreview?.traceTitle ? { traceTitle: liveTracePreview.traceTitle } : {}),
      ...(liveTracePreview?.turnId ? { turnId: liveTracePreview.turnId } : {}),
      ...(liveTracePreview?.turnTitle ? { turnTitle: liveTracePreview.turnTitle } : {}),
      ...(liveTracePreview?.traceSource ? { traceSource: liveTracePreview.traceSource } : {}),
      ...(liveTracePreview?.phaseId ? { phaseId: liveTracePreview.phaseId } : {}),
      ...(liveTracePreview?.phaseKind ? { phaseKind: liveTracePreview.phaseKind } : {}),
      ...(liveTracePreview?.phaseTitle ? { phaseTitle: liveTracePreview.phaseTitle } : {}),
      ...(typeof liveTracePreview?.phaseStepCount === 'number'
        ? { phaseStepCount: liveTracePreview.phaseStepCount }
        : {}),
      ...(typeof liveTracePreview?.phaseElapsedMs === 'number'
        ? { phaseElapsedMs: liveTracePreview.phaseElapsedMs }
        : {}),
      ...(typeof liveTracePreview?.planStepIndex === 'number'
        ? { planStepIndex: liveTracePreview.planStepIndex }
        : {}),
      ...(typeof liveTracePreview?.planTotalSteps === 'number'
        ? { planTotalSteps: liveTracePreview.planTotalSteps }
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

    const access = deps.osUsers.checkToolAccess(osUser, tool, effectiveInput);
    if (!access.allowed) {
      const deniedResult: ToolResponse<unknown> = {
        ok: false,
        epoch: intentEpoch,
        controlState: deps.arbiter.getSnapshot().state,
        error: { code: 'ACTION_BLOCKED', message: access.reason ?? 'Permission denied' },
        disposition: { delivery: 'not_delivered', retry: 'safe' },
      };
      entry.status = 'blocked';
      entry.finishedAt = Date.now();
      entry.elapsedMs = entry.finishedAt - startedAt;
      entry.errorCode = 'ACTION_BLOCKED';
      entry.errorMessage = access.reason;
      deps.broadcastActivityEvent({ type: 'activity.start', entry: { ...entry } });
      deps.broadcastActivityEvent({ type: 'activity.done', entry: { ...entry } });
      return deniedResult;
    }

    deps.osUsers.touch(osUser.id, true);

    let startLiveHierarchy = liveTracePreview?.liveHierarchy;
    if (workDeclaration && traceRecorder) {
      const declaredMeta = traceRecorder.applyDeclaration(workDeclaration, {
        sessionId: meta?.sessionId,
        client,
        userId: osUser.id,
        userDisplayName: osUser.displayName,
        userColor: osUser.color,
        workspaceName: sessionWorkspaceName,
        now: startedAt,
      });
      if (declaredMeta) {
        const postDeclarePreview = traceRecorder.peekLiveMeta(
          {
            client,
            userId: osUser.id,
            userDisplayName: osUser.displayName,
            userColor: osUser.color,
            summary,
            tool,
            ...(entry.command ? { command: entry.command } : {}),
          },
          {
            input: effectiveInput,
            sessionId: meta?.sessionId,
            turnId: meta?.turnId,
            turnTitle: meta?.turnTitle,
            workspaceName: sessionWorkspaceName,
            now: startedAt,
          },
        );
        if (declaredMeta.sessionId) entry.sessionId = declaredMeta.sessionId;
        entry.traceId = declaredMeta.traceId;
        entry.traceTitle = declaredMeta.traceTitle;
        entry.turnId = declaredMeta.turnId;
        entry.turnTitle = declaredMeta.turnTitle;
        entry.traceSource = declaredMeta.traceSource;
        if (postDeclarePreview.phaseId) entry.phaseId = postDeclarePreview.phaseId;
        if (postDeclarePreview.phaseKind) entry.phaseKind = postDeclarePreview.phaseKind;
        if (postDeclarePreview.phaseTitle) entry.phaseTitle = postDeclarePreview.phaseTitle;
        if (typeof postDeclarePreview.phaseStepCount === 'number') {
          entry.phaseStepCount = postDeclarePreview.phaseStepCount;
        }
        if (typeof postDeclarePreview.phaseElapsedMs === 'number') {
          entry.phaseElapsedMs = postDeclarePreview.phaseElapsedMs;
        }
        if (typeof declaredMeta.planStepIndex === 'number') {
          entry.planStepIndex = declaredMeta.planStepIndex;
        }
        if (typeof declaredMeta.planTotalSteps === 'number') {
          entry.planTotalSteps = declaredMeta.planTotalSteps;
        }
        startLiveHierarchy = postDeclarePreview.liveHierarchy ?? declaredMeta.liveHierarchy;
      }
    }

    // Skip expensive double snapshotWorkspaceTree recursive walks for pure read-only / GUI observation tools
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
    const shouldDiffWorkspace =
      tool === 'shell_exec' ||
      tool === 'hi0_execute' ||
      isMutatingWorkspaceFiles ||
      hasScreenshotSaveAs;
    const wsBefore = shouldDiffWorkspace
      ? snapshotWorkspaceTree(currentSpaceState.spaceDir || deps.workspaceDir)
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
    const fgShellController = isForegroundShellCommand ? new AbortController() : null;
    const fgShellRunId = isForegroundShellCommand ? actionId : null;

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

    if (fgShellRunId && typeof effectiveInput.command === 'string') {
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
        fgShellController,
      );
    }

    const isBuiltinToolCall = meta?.client === 'hi0-builtin';
    const isNestedCodeMode = Boolean(meta?.nestedCodeMode);
    const isDemoDirectorCall = meta?.client === 'Hi0 Demo Agent' || meta?.userId === 'hi0-demo';
    const sessionKey = (meta?.sessionId?.trim() || `user:${osUser.id}`).slice(0, 128);
    const enableShaping = !isBuiltinToolCall && !isDemoDirectorCall && !isNestedCodeMode;
    let bootApps: GuestAppInfo[] | undefined;
    if (enableShaping && deps.getVmStatus && !deps.behaviorGovernor.getScorecard(sessionKey)) {
      const nowMs = Date.now();
      if (cachedBootApps && nowMs - cachedBootApps.at < 15_000) {
        bootApps = cachedBootApps.apps;
      } else {
        const vmSt = await deps.getVmStatus().catch(() => null);
        if (vmSt?.apps) {
          cachedBootApps = { at: nowMs, apps: vmSt.apps };
          bootApps = vmSt.apps;
        }
      }
    }
    const behaviorCtx: SessionBehaviorContext = {
      sessionKey,
      client,
      userId: osUser.id,
      workspaceDir: currentSpaceState.spaceDir || deps.workspaceDir,
      installedApps: bootApps,
      viewport: shadow?.getViewport() ?? { width: 1280, height: 800 },
      enableShaping,
    };

    const preGuard = deps.behaviorGovernor.beforeCall(behaviorCtx, tool, effectiveInput, startedAt);
    if (preGuard.blocked) {
      const snap = deps.arbiter.getSnapshot();
      const blockedResult: ToolResponse<unknown> = {
        ok: false,
        epoch: snap.epoch,
        controlState: snap.state,
        error: {
          code: 'ACTION_BLOCKED',
          message: preGuard.message ?? 'Action blocked by Hi0 efficiency guard.',
          ...(preGuard.hint ? { hint: preGuard.hint } : {}),
          ...(preGuard.antiPattern ? { details: { reasonCode: preGuard.antiPattern } } : {}),
        },
        disposition: { delivery: 'not_delivered', retry: 'safe' },
      };
      const finishedAt = Date.now();
      deps.behaviorGovernor.afterCall(behaviorCtx, tool, effectiveInput, blockedResult, {
        reqAt: startedAt,
        resAt: finishedAt,
        hardBlocked: true,
        blockedPattern: preGuard.antiPattern,
      });
      entry.status = 'blocked';
      entry.finishedAt = finishedAt;
      entry.elapsedMs = finishedAt - startedAt;
      entry.errorCode = 'ACTION_BLOCKED';
      entry.errorMessage = blockedResult.error?.message;
      deps.broadcastActivityEvent({ type: 'activity.done', entry: { ...entry } });
      return blockedResult;
    }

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

    if (meta?.sessionId) {
      hostFsRelay?.touchSession(meta.sessionId);
    }

    let mountedWorkspaceInfo: {
      hostPath: string;
      containerPath: string;
      name: string;
      syncMode: 'fuse_mount' | 'deliver_mirror';
      note?: string;
    } | null = null;
    let result: ToolResponse<unknown> | undefined;
    let codeModeDeliveredCount = 0;
    const mcpRuntime = deps.getMcpRuntime();
    const dockerRelay = deps.getDockerRelay();
    const egressPolicy = deps.getNetworkEgressPolicy();

    try {
      if (!deps.demoMode) {
        if (
          (tool === 'hi0_search' || tool === 'hi0_execute') &&
          typeof effectiveInput.workspacePath === 'string' &&
          effectiveInput.workspacePath.trim() &&
          hostFsRelay
        ) {
          const requestedWorkspacePath = effectiveInput.workspacePath.trim();
          let approval = deps.findApprovedHostRoot(requestedWorkspacePath);
          if (!approval.approved) {
            if (approval.error) {
              const snap = deps.arbiter.getSnapshot();
              result = {
                ok: false,
                error: {
                  code: 'ACTION_BLOCKED',
                  message: `Cannot mount workspacePath "${requestedWorkspacePath}": ${approval.error}`,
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
                approval = deps.findApprovedHostRoot(requestedWorkspacePath);
              }
            }
          }
          if (approval.approved) {
            const mounted = hostFsRelay.setSessionRoots(
              rootSessionKey,
              [{ path: approval.hostPath, readOnly: approval.readOnly }],
              {
                client,
                userId: osUser.id,
                source: 'http_header',
              },
            );
            if (mounted.length > 0) {
              sessionPrimaryRoot = mounted[0];
              if (!hostFsRelay.getStatus().running) {
                await hostFsRelay.ensureStarted().catch(() => false);
              }
              const fuseActive = hostFsRelay.getStatus().running;
              defaultSessionCwd = fuseActive ? mounted[0].containerPath : '/workspace/out';
              mountedWorkspaceInfo = {
                hostPath: mounted[0].hostPath,
                containerPath: mounted[0].containerPath,
                name: mounted[0].name,
                syncMode: fuseActive ? 'fuse_mount' : 'deliver_mirror',
                ...(!fuseActive
                  ? {
                      note: `Container FUSE is unavailable in this runtime; write files into /workspace/out/ and call hi0.deliver(path, title) — Hi0 automatically mirrors delivered files into ${mounted[0].hostPath} (and hi0.files.list/read/write works directly on ${mounted[0].containerPath}).`,
                    }
                  : {}),
              };
            }
          }
        }
        if (
          !result &&
          (tool === 'shell_exec' ||
            tool === 'hi0_execute' ||
            tool === 'workspace_files' ||
            tool === 'app_launch') &&
          hostFsRelay &&
          hostFsRelay.getActiveRoots().length > 0 &&
          !hostFsRelay.getStatus().running
        ) {
          const needsHostFsSync =
            defaultSessionCwd.startsWith('/host') ||
            ((tool === 'shell_exec' || tool === 'hi0_execute') &&
              typeof effectiveInput.cwd === 'string' &&
              effectiveInput.cwd.trim().startsWith('/host')) ||
            (tool === 'shell_exec' &&
              typeof effectiveInput.command === 'string' &&
              effectiveInput.command.includes('/host/')) ||
            (tool === 'hi0_execute' &&
              typeof effectiveInput.code === 'string' &&
              effectiveInput.code.includes('/host/'));
          if (needsHostFsSync) {
            await hostFsRelay.ensureStarted().catch(() => false);
          } else {
            void hostFsRelay.ensureStarted().catch(() => false);
          }
        }
        if (
          (tool === 'shell_exec' || tool === 'hi0_execute') &&
          dockerRelay &&
          dockerRelay.isEnabled() &&
          !dockerRelay.getStatus().running
        ) {
          const cmdText =
            typeof effectiveInput.command === 'string'
              ? effectiveInput.command
              : typeof effectiveInput.code === 'string'
                ? effectiveInput.code
                : '';
          if (/\bdocker\b/i.test(cmdText)) {
            await dockerRelay.ensureStarted().catch(() => false);
          } else {
            void dockerRelay.ensureStarted().catch(() => false);
          }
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
          const includeSdk = effectiveInput.includeSdk !== false;
          const recipes = searchCodeModeRecipes(query, 3, {
            enableStudioApps: deps.enableStudioApps,
          });
          const appListData =
            appListRes.data && typeof appListRes.data === 'object' && !Array.isArray(appListRes.data)
              ? (appListRes.data as Record<string, unknown>)
              : {};
          const MCP_APP_ENGLISH_TITLES: Record<string, string> = {
            chromium: 'Chromium',
            nautilus: 'Files',
            foot: 'Terminal',
            canvas: 'Canvas',
            eog: 'Image Viewer',
            'gnome-text-editor': 'Text Editor',
            papers: 'Document Viewer',
            siyuan: 'SiYuan Notes',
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
          const recentDeliverables = deps
            .listOutputsWithOwners(currentSpaceState.spaceDir || deps.workspaceDir)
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
              ...appListData,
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
              recipes: recipes.map((r) => ({
                id: r.id,
                title: r.title,
                language: r.language,
                summary: r.summary,
                example: r.example,
              })),
              ...(includeSdk ? { sdkReference: getSdkQuickReference(deps.enableStudioApps) } : {}),
              ...(recentDeliverables.length > 0 ? { recentDeliverables } : {}),
              ...(traceRecorder?.isEnabled()
                ? { recentSessions: traceRecorder.listRecentSessions(5) }
                : {}),
            },
            disposition: { delivery: 'confirmed', retry: 'safe' },
          };
        }
      } else if (tool === 'hi0_screenshot') {
        const mappedInput: Record<string, unknown> = {
          scope: effectiveInput.target === 'window' ? 'window' : 'desktop',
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
              ? Math.max(500, Math.min(110_000, Math.round(effectiveInput.timeoutMs)))
              : 60_000;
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
            const abortCtrl = new AbortController();
            deps.activeCodeModeAborts.add(abortCtrl);
            try {
              const wsRootLive = deps.getCurrentSpaceState().spaceDir || deps.workspaceDir;
              const execRes = await dispatcher.execute({
                language,
                code,
                cwd: execCwd,
                timeoutMs,
                signal: abortCtrl.signal,
                extraEnv: deps.credentialProxy
                  ? deps.credentialProxy.registry.getGuestEnvMap()
                  : undefined,
                onOutputChunk: appendOutput,
                onRpcCall: async (rpcReq) => {
                  if (rpcReq.method === '__hi0_net_fetch__') {
                    if (!deps.credentialProxy) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: {
                          code: 'ACTION_BLOCKED',
                          message: 'Host-mediated fetch unavailable in demo mode',
                        },
                      };
                    }
                    const p =
                      rpcReq.params && typeof rpcReq.params === 'object'
                        ? (rpcReq.params as Record<string, unknown>)
                        : {};
                    const rawUrl = typeof p.url === 'string' ? p.url.trim() : '';
                    const rawMethod = typeof p.method === 'string' ? p.method : 'GET';
                    const rawHeaders: Record<string, string> = {};
                    if (p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers)) {
                      for (const [hk, hv] of Object.entries(
                        p.headers as Record<string, unknown>,
                      )) {
                        if (typeof hv === 'string') rawHeaders[hk] = hv;
                      }
                    }
                    const rawBody = typeof p.body === 'string' ? p.body : null;
                    const rawTimeout = typeof p.timeoutMs === 'number' ? p.timeoutMs : undefined;
                    const livePolicy = deps.getNetworkEgressPolicy();
                    const fetchRes = await deps.credentialProxy.executeHostFetch({
                      url: rawUrl,
                      method: rawMethod,
                      headers: rawHeaders,
                      body: rawBody,
                      timeoutMs: rawTimeout,
                      egressPolicy: {
                        mode: livePolicy.mode,
                        allowedDomains: livePolicy.allowedDomains,
                      },
                      onEgressViolation: (ev) => {
                        deps.egressProxy?.recordExternalViolation(ev);
                      },
                    });
                    if (!fetchRes.ok && fetchRes.error) {
                      return {
                        id: rpcReq.id,
                        ok: false,
                        error: { code: 'ACTION_BLOCKED', message: fetchRes.error },
                      };
                    }
                    return { id: rpcReq.id, ok: true, data: fetchRes };
                  }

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
                    const nextHierarchy = deps.getTraceRecorder()?.declareLivePhase(phaseTitle, {
                      sessionId: meta?.sessionId,
                      client,
                      userId: osUser.id,
                      userDisplayName: osUser.displayName,
                      userColor: osUser.color,
                      workspaceName: sessionWorkspaceName,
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
                    let hostCopyPath: string | undefined;
                    if (
                      sessionPrimaryRoot?.hostPath &&
                      !sessionPrimaryRoot.readOnly &&
                      wsRootLive
                    ) {
                      try {
                        const resolvedSrc = resolveSafeSpacePath(
                          wsRootLive,
                          declared[0].path,
                          deps.getEffectiveSpaceRoots(),
                        );
                        if (
                          resolvedSrc &&
                          existsSync(resolvedSrc) &&
                          statSync(resolvedSrc).isFile()
                        ) {
                          const normHostRoot = resolve(sessionPrimaryRoot.hostPath);
                          const normSrc = resolve(resolvedSrc);
                          const alreadyInHost =
                            normSrc === normHostRoot ||
                            normSrc.startsWith(`${normHostRoot}/`) ||
                            normSrc.startsWith(`${normHostRoot}\\`);
                          if (
                            !alreadyInHost &&
                            existsSync(normHostRoot) &&
                            statSync(normHostRoot).isDirectory()
                          ) {
                            const dest = join(normHostRoot, basename(normSrc));
                            let destIsSymlink = false;
                            try {
                              destIsSymlink = lstatSync(dest).isSymbolicLink();
                            } catch {
                              destIsSymlink = false;
                            }
                            if (!destIsSymlink) {
                              copyFileSync(normSrc, dest);
                              hostCopyPath = dest;
                            }
                          }
                        }
                      } catch {
                        // Non-fatal fallback copy
                      }
                    }
                    return {
                      id: rpcReq.id,
                      ok: true,
                      data: {
                        path: declared[0].path,
                        title: declared[0].title,
                        ...(hostCopyPath ? { hostCopyPath } : {}),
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

                  const subRes = await runMcpTool(
                    rpcReq.method as McpToolName,
                    rpcReq.params && typeof rpcReq.params === 'object' ? rpcReq.params : {},
                    {
                      client,
                      userId: osUser.id,
                      token: meta?.token,
                      sessionId: meta?.sessionId,
                      turnId: meta?.turnId,
                      turnTitle: meta?.turnTitle,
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
              if (
                execRes.ok &&
                effectiveInput.includeScreenshot === true &&
                (osUser.permissions.desktopControl || osUser.trustLevel === 'readonly')
              ) {
                const shotRes = await mcpRuntime
                  .executeTool('ui_screenshot', { scope: 'desktop' }, {
                    userId: osUser.id,
                    sessionId: meta?.sessionId,
                  })
                  .catch(() => null);
                const shotData =
                  shotRes?.ok && shotRes.data && typeof shotRes.data === 'object'
                    ? (shotRes.data as Record<string, unknown>)
                    : null;
                if (shotData && typeof shotData.dataBase64 === 'string') {
                  screenshotPayload = {
                    screenshotBase64: shotData.dataBase64,
                    screenshotMimeType:
                      typeof shotData.mimeType === 'string' ? shotData.mimeType : 'image/png',
                    ...(typeof shotData.width === 'number'
                      ? { screenshotWidth: shotData.width }
                      : {}),
                    ...(typeof shotData.height === 'number'
                      ? { screenshotHeight: shotData.height }
                      : {}),
                  };
                }
              }

              const snap = deps.arbiter.getSnapshot();
              const mapErrCode = (raw?: string): ErrorCode => {
                if (raw === 'TIMEOUT' || raw === 'HUMAN_IN_CONTROL' || raw === 'ACTION_BLOCKED') {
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
              deps.activeCodeModeAborts.delete(abortCtrl);
            }
          }
        }
      } else {
        result = await mcpRuntime.executeTool(tool, effectiveInput, {
          userId: osUser.id,
          sessionId: meta?.sessionId,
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
        const demoDirectorActive = deps.getDemoDirector()?.getSnapshot().status === 'running';
        if (
          remainingTools === 0 &&
          !demoDirectorActive &&
          deps.arbiter.getSnapshot().state === 'AGENT_CONTROL'
        ) {
          const liveHierarchies = deps.getTraceRecorder()?.getLiveHierarchies() ?? [];
          const hasUnfinishedPlan = liveHierarchies.some(
            (h) =>
              h.turnStatus === 'running' &&
              h.plan &&
              h.plan.steps.some((s) => s.status === 'active' || s.status === 'pending'),
          );
          const turnHasOutputs = Boolean(
            liveHierarchies[0]?.phases.some((p) => p.outputs.length > 0),
          );
          const deliveredOutputsCount =
            codeModeDeliveredCount +
            (Array.isArray(workDeclaration?.outputs) ? workDeclaration.outputs.length : 0);
          const defaultDelayMs = computeExternalAgentIdleYieldMs({
            tool,
            demoMode: deps.demoMode,
            hasUnfinishedPlan,
            deliveredOutputsCount,
            callSucceeded: Boolean(result?.ok),
            turnHasOutputs,
          });
          const idleDelayMs =
            deps.configuredExternalAgentIdleYieldMs !== undefined
              ? Boolean(result?.ok) &&
                (deliveredOutputsCount > 0 || turnHasOutputs) &&
                !hasUnfinishedPlan
                ? Math.min(deps.configuredExternalAgentIdleYieldMs, 8_000)
                : deps.configuredExternalAgentIdleYieldMs
              : defaultDelayMs;
          deps.scheduleExternalAgentIdleYield(idleDelayMs);
        }
      }
    }

    if (flushTimer) {
      clearTimeout(flushTimer);
      flushChunks();
    }

    const resAt = Date.now();
    result = deps.behaviorGovernor.afterCall(behaviorCtx, tool, effectiveInput, result!, {
      reqAt: startedAt,
      resAt,
    });

    const elapsedMs = resAt - startedAt;
    const wsRoot = deps.getCurrentSpaceState().spaceDir || deps.workspaceDir;
    const workspaceDiff = wsBefore
      ? diffWorkspaceTree(wsBefore, snapshotWorkspaceTree(wsRoot))
      : [];

    entry.finishedAt = Date.now();
    entry.elapsedMs = elapsedMs;
    const ownerInfo: OutputOwnerInfo = {
      userId: osUser.id,
      displayName: osUser.displayName,
      color: osUser.color,
    };
    if (result.ok) {
      entry.status = 'ok';
      if (result.data && typeof result.data === 'object') {
        const rd = result.data as Record<string, unknown>;
        if (typeof rd.savedPath === 'string' && rd.savedPath) {
          entry.savedPath = rd.savedPath;
          deps.outputOwners.set(rd.savedPath, ownerInfo);
        }
        if (typeof rd.strokeCount === 'number') {
          entry.strokeCount = rd.strokeCount;
        }
      }
      if (tool === 'hi0_execute' && result.data && typeof result.data === 'object') {
        const cm = result.data as {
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
        const rawResPreview = formatToolResultPreview(tool, result.data);
        if (rawResPreview) {
          entry.resultPreview = redactSecretText(rawResPreview);
        }
      } else if (tool === 'shell_exec' && result.data && typeof result.data === 'object') {
        const sh = result.data as { exitCode?: unknown; stdout?: unknown; stderr?: unknown };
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
      } else if (result.data !== undefined) {
        const rawResPreview = formatToolResultPreview(tool, result.data);
        if (rawResPreview) {
          entry.resultPreview = redactSecretText(rawResPreview);
        }
      }
    } else {
      entry.errorCode = result.error?.code;
      entry.errorMessage = result.error?.message;
      entry.status = result.error?.code === 'HUMAN_IN_CONTROL' ? 'blocked' : 'error';
      if (tool === 'hi0_execute' && result.data && typeof result.data === 'object') {
        const cm = result.data as {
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
          ...(result.error?.message ? { outputFallback: result.error.message } : {}),
        });
      }
    }
    if (workspaceDiff.length > 0) {
      entry.workspaceDiff = workspaceDiff;
      for (const p of workspaceDiff) {
        deps.outputOwners.set(p, ownerInfo);
      }
    }

    deps.broadcastControlEvent({
      type: 'action.result',
      seq: deps.nextSeq(),
      epoch: result.epoch,
      actionId,
      ok: result.ok,
      elapsedMs,
      disposition: result.disposition,
      ...(result.error ? { errorCode: result.error.code } : {}),
      ...(workspaceDiff.length > 0 ? { workspaceDiff } : {}),
    });

    if (result.error?.code === 'HUMAN_IN_CONTROL') {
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

    const recordedMeta = traceRecorder?.recordCompletedActivity(entry, {
      input: effectiveInput,
      sessionId: meta?.sessionId,
      turnId: meta?.turnId,
      turnTitle: meta?.turnTitle,
      workspaceName: sessionWorkspaceName,
      resultTitle: result.delta?.titleChanged,
      resultUrl: result.delta?.urlChanged,
      scorecard: deps.behaviorGovernor.getScorecard(behaviorCtx.sessionKey),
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
      if (typeof recordedMeta.planStepIndex === 'number') {
        entry.planStepIndex = recordedMeta.planStepIndex;
      }
      if (typeof recordedMeta.planTotalSteps === 'number') {
        entry.planTotalSteps = recordedMeta.planTotalSteps;
      }
    }

    const declaredDeliverables =
      workDeclaration?.outputs && workDeclaration.outputs.length > 0 && result.ok
        ? deps.declaredOutputs.declareOutputs(workDeclaration.outputs, {
            owner: { userId: osUser.id, displayName: osUser.displayName, color: osUser.color },
            sessionId: recordedMeta?.traceId ?? entry.traceId,
            turnId: recordedMeta?.turnId ?? entry.turnId,
            wsRoot,
            extraRoots: deps.getEffectiveSpaceRoots(),
          })
        : [];

    if (
      result.ok &&
      result.data &&
      typeof result.data === 'object' &&
      !Array.isArray(result.data) &&
      (traceRecorder?.isEnabled() || declaredDeliverables.length > 0)
    ) {
      const extras: Record<string, unknown> = {};
      if (declaredDeliverables.length > 0) {
        extras.declaredOutputs = declaredDeliverables.map((d) => ({
          path: d.path,
          title: d.title,
        }));
      }
      if (traceRecorder?.isEnabled()) {
        if (recordedMeta && (workDeclaration || tool === 'app_list')) {
          extras.traceSession = {
            sessionId: recordedMeta.traceId,
            sessionTitle: recordedMeta.traceTitle,
            turnId: recordedMeta.turnId,
            turnTitle: recordedMeta.turnTitle,
            source: recordedMeta.traceSource,
            ...(recordedMeta.phaseId ? { phaseId: recordedMeta.phaseId } : {}),
            ...(recordedMeta.phaseTitle ? { phaseTitle: recordedMeta.phaseTitle } : {}),
            ...(typeof recordedMeta.planStepIndex === 'number'
              ? {
                  planStepIndex: recordedMeta.planStepIndex,
                  planTotalSteps: recordedMeta.planTotalSteps,
                }
              : {}),
          };
        }
        if (tool === 'app_list') {
          extras.recentSessions = traceRecorder.listRecentSessions(5);
        }
        if (
          enableShaping &&
          !workDeclaration &&
          traceRecorder.consumeDeclarationReminder({
            sessionId: meta?.sessionId,
            client,
            userId: osUser.id,
          })
        ) {
          extras._hi0TraceHint =
            'No active Hi0 Session/Turn declared yet. Include declare={"action":"new_session","sessionTitle":"<topic in user language>","turnTitle":"<user goal>","plan":["<step 1>",...]} (or "new_turn"/"continue_turn" with sessionId from app_list recentSessions) once on your next call so Hi0 shows clear session/turn titles.';
        }
      }
      if (Object.keys(extras).length > 0) {
        result = {
          ...result,
          data: {
            ...(result.data as Record<string, unknown>),
            ...extras,
          },
        };
      }
    }

    deps.broadcastActivityEvent({
      type: 'activity.done',
      entry: { ...entry },
      ...(recordedMeta?.liveHierarchy ? { liveHierarchy: recordedMeta.liveHierarchy } : {}),
      ...(declaredDeliverables.length > 0 || codeModeDeliveredCount > 0 || workspaceDiff.length > 0
        ? { recentOutputs: deps.listOutputsWithOwners(wsRoot) }
        : {}),
    });

    return result;
  }

  function recordPresentActivity(meta: {
    client: string;
    userId: string;
    sessionId?: string;
    args: Record<string, unknown>;
    ok: boolean;
    elapsedMs: number;
    errorMessage?: string;
    resultPreview?: string;
  }): void {
    const finishedAt = Date.now();
    const startedAt = Math.max(0, finishedAt - Math.max(0, meta.elapsedMs));
    const osUser = deps.osUsers.get(meta.userId);
    const title =
      typeof meta.args.title === 'string' && meta.args.title.trim()
        ? meta.args.title.trim().slice(0, 100)
        : 'Hi0 Studio';
    const actionId = `act_${++actionSeq}`;
    const entry: ActivityEntry = {
      actionId,
      client: meta.client,
      userId: osUser?.id ?? meta.userId,
      userDisplayName: osUser?.displayName ?? meta.client,
      userColor: osUser?.color,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      tier: 'T0',
      tool: 'hi0_present',
      summary: `Present · ${title}`,
      ...(meta.resultPreview ? { resultPreview: meta.resultPreview } : {}),
      status: meta.ok ? 'ok' : 'error',
      startedAt,
      finishedAt,
      elapsedMs: Math.max(0, meta.elapsedMs),
      outputTail: '',
      ...(meta.errorMessage ? { errorMessage: meta.errorMessage } : {}),
    };
    deps.activityLog.unshift(entry);
    if (deps.activityLog.length > MAX_ACTIVITY_ENTRIES) {
      deps.activityLog.length = MAX_ACTIVITY_ENTRIES;
    }
    const currentSpaceState = deps.getCurrentSpaceState();
    const recordedMeta = deps.getTraceRecorder()?.recordCompletedActivity(entry, {
      input: meta.args,
      sessionId: meta.sessionId,
      workspaceName: currentSpaceState.spaceDir ? basename(currentSpaceState.spaceDir) : undefined,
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
    }
    const wsRoot = currentSpaceState.spaceDir || deps.workspaceDir;
    deps.broadcastActivityEvent({
      type: 'activity.done',
      entry: { ...entry },
      recentOutputs: deps.listOutputsWithOwners(wsRoot),
      ...(recordedMeta?.liveHierarchy ? { liveHierarchy: recordedMeta.liveHierarchy } : {}),
    });
  }

  return {
    runMcpTool,
    recordPresentActivity,
  };
}
