import { useEffect, useSyncExternalStore } from 'react';
import type {
  ControlState,
  RuntimeBootstrapReadiness,
  RuntimeVmReadiness,
} from '@hi0/protocol';
import type { GuestAppInfo } from '../app-catalog';
import { DEFAULT_GUEST_APPS } from '../app-catalog';
import { hubFetch } from '../lib/hub-auth';
import type { RuntimeGpuInfo, RuntimeResourcesInfo } from '../settings/SettingsModal';
import type { StageBootstrapIssue } from '../WlandStage';

export type NetworkEgressMode = 'all' | 'allowlist' | 'none';
export type VmLifecycleState = 'running' | 'paused' | 'stopped';

export interface LaunchCompatibilityIssue {
  code: string;
  app: string;
  title?: string;
  reason?: string;
  suggestion?: string;
  error?: string;
  message?: string;
  detectedAt?: number;
}

export interface HubStatusPayload {
  ok?: boolean;
  spaceInitialized?: boolean;
  agentConfigured?: boolean;
  control?: {
    state: ControlState;
    epoch: number;
    locked?: boolean;
  };
  waitingExternalTakeover?: boolean;
  externalTakeoverDeadlineAt?: number | null;
  vm?: {
    runtime?: string;
    vmName?: string;
    image?: string;
    vmRunning?: boolean;
    waylandReady?: boolean;
    lifecycleState?: VmLifecycleState;
    firewallActive?: boolean;
    blockedCidrs?: string[];
    egressMode?: NetworkEgressMode;
    resources?: RuntimeResourcesInfo | null;
    gpu?: RuntimeGpuInfo | null;
    workspaceDir?: string;
    apps?: GuestAppInfo[];
    recentLaunchIssues?: LaunchCompatibilityIssue[];
  };
  bootstrap?: {
    phase?: string;
    ready?: boolean;
    needsReboot?: boolean;
    imagePresent?: boolean | null;
    runtimeEngine?: 'apple-container' | 'wsl2' | 'docker' | 'podman';
    error?: string | null;
    errorCode?: string | null;
    containerDownloadUrl?: string;
    stagedUpdateReady?: boolean;
    stagedUpdateVersion?: string | null;
  };
  egressMode?: NetworkEgressMode;
}

export interface HubStatusSnapshot {
  loaded: boolean;
  controlState: ControlState;
  controlLocked: boolean;
  waitingExternalTakeover: boolean;
  externalTakeoverDeadlineAt: number | null;
  vmRunning: boolean;
  waylandReady: boolean;
  vmLifecycleState: VmLifecycleState;
  bootstrapPhase: string | null;
  workspaceDir: string;
  firewallActive: boolean;
  blockedCidrs: readonly string[];
  egressMode: NetworkEgressMode;
  resources: RuntimeResourcesInfo | null;
  gpu: RuntimeGpuInfo | null;
  apps: GuestAppInfo[];
  bootstrapIssue: StageBootstrapIssue | null;
  needsOnboardingReset: boolean;
  recentLaunchIssues: readonly LaunchCompatibilityIssue[];
  stagedUpdateReady: boolean;
  stagedUpdateVersion: string | null;
  restartingRuntimeUpdate: boolean;
}

export interface HubStatusAppSlice {
  loaded: boolean;
  controlState: ControlState;
  controlLocked: boolean;
  waitingExternalTakeover: boolean;
  externalTakeoverDeadlineAt: number | null;
  vmRunning: boolean;
  waylandReady: boolean;
  vmLifecycleState: VmLifecycleState;
  bootstrapPhase: string | null;
  workspaceDir: string;
  firewallActive: boolean;
  blockedCidrs: readonly string[];
  egressMode: NetworkEgressMode;
  apps: GuestAppInfo[];
  bootstrapIssue: StageBootstrapIssue | null;
  needsOnboardingReset: boolean;
  recentLaunchIssues: readonly LaunchCompatibilityIssue[];
  stagedUpdateReady: boolean;
  stagedUpdateVersion: string | null;
  restartingRuntimeUpdate: boolean;
}

const ACTIVE_BOOTSTRAP_PHASES = new Set([
  'checking',
  'starting_engine',
  'downloading',
  'verifying',
  'importing',
  'starting_vm',
]);

/**
 * Only show "Waking system…" when the container / Wayland compositor is genuinely in the process
 * of booting or downloading — never when the runtime is intentionally idle / parked or absent.
 */
export function isWaylandSystemWaking(opts: {
  statusLoaded: boolean;
  vmRunning: boolean;
  waylandReady: boolean;
  bootstrapPhase: string | null;
}): boolean {
  if (opts.waylandReady) return false;
  if (!opts.statusLoaded) return false;
  if (opts.vmRunning) return true;
  return opts.bootstrapPhase !== null && ACTIVE_BOOTSTRAP_PHASES.has(opts.bootstrapPhase);
}

const POLL_MS = 2_500;

let snapshot: HubStatusSnapshot = {
  loaded: false,
  controlState: 'AGENT_CONTROL',
  controlLocked: false,
  waitingExternalTakeover: false,
  externalTakeoverDeadlineAt: null,
  vmRunning: false,
  waylandReady: false,
  vmLifecycleState: 'stopped',
  bootstrapPhase: null,
  workspaceDir: '',
  firewallActive: false,
  blockedCidrs: [],
  egressMode: 'all',
  resources: null,
  gpu: null,
  apps: [...DEFAULT_GUEST_APPS],
  bootstrapIssue: null,
  needsOnboardingReset: false,
  recentLaunchIssues: [],
  stagedUpdateReady: false,
  stagedUpdateVersion: null,
  restartingRuntimeUpdate: false,
};

let appSliceSnapshot: HubStatusAppSlice = {
  loaded: snapshot.loaded,
  controlState: snapshot.controlState,
  controlLocked: snapshot.controlLocked,
  waitingExternalTakeover: snapshot.waitingExternalTakeover,
  externalTakeoverDeadlineAt: snapshot.externalTakeoverDeadlineAt,
  vmRunning: snapshot.vmRunning,
  waylandReady: snapshot.waylandReady,
  vmLifecycleState: snapshot.vmLifecycleState,
  bootstrapPhase: snapshot.bootstrapPhase,
  workspaceDir: snapshot.workspaceDir,
  firewallActive: snapshot.firewallActive,
  blockedCidrs: snapshot.blockedCidrs,
  egressMode: snapshot.egressMode,
  apps: snapshot.apps,
  bootstrapIssue: snapshot.bootstrapIssue,
  needsOnboardingReset: snapshot.needsOnboardingReset,
  recentLaunchIssues: snapshot.recentLaunchIssues,
  stagedUpdateReady: snapshot.stagedUpdateReady,
  stagedUpdateVersion: snapshot.stagedUpdateVersion,
  restartingRuntimeUpdate: snapshot.restartingRuntimeUpdate,
};

function syncAppSliceSnapshot(): void {
  if (
    appSliceSnapshot.loaded === snapshot.loaded &&
    appSliceSnapshot.controlState === snapshot.controlState &&
    appSliceSnapshot.controlLocked === snapshot.controlLocked &&
    appSliceSnapshot.waitingExternalTakeover === snapshot.waitingExternalTakeover &&
    appSliceSnapshot.externalTakeoverDeadlineAt === snapshot.externalTakeoverDeadlineAt &&
    appSliceSnapshot.vmRunning === snapshot.vmRunning &&
    appSliceSnapshot.waylandReady === snapshot.waylandReady &&
    appSliceSnapshot.vmLifecycleState === snapshot.vmLifecycleState &&
    appSliceSnapshot.bootstrapPhase === snapshot.bootstrapPhase &&
    appSliceSnapshot.workspaceDir === snapshot.workspaceDir &&
    appSliceSnapshot.firewallActive === snapshot.firewallActive &&
    appSliceSnapshot.blockedCidrs === snapshot.blockedCidrs &&
    appSliceSnapshot.egressMode === snapshot.egressMode &&
    appSliceSnapshot.apps === snapshot.apps &&
    appSliceSnapshot.bootstrapIssue === snapshot.bootstrapIssue &&
    appSliceSnapshot.needsOnboardingReset === snapshot.needsOnboardingReset &&
    appSliceSnapshot.recentLaunchIssues === snapshot.recentLaunchIssues &&
    appSliceSnapshot.stagedUpdateReady === snapshot.stagedUpdateReady &&
    appSliceSnapshot.stagedUpdateVersion === snapshot.stagedUpdateVersion &&
    appSliceSnapshot.restartingRuntimeUpdate === snapshot.restartingRuntimeUpdate
  ) {
    return;
  }
  appSliceSnapshot = {
    loaded: snapshot.loaded,
    controlState: snapshot.controlState,
    controlLocked: snapshot.controlLocked,
    waitingExternalTakeover: snapshot.waitingExternalTakeover,
    externalTakeoverDeadlineAt: snapshot.externalTakeoverDeadlineAt,
    vmRunning: snapshot.vmRunning,
    waylandReady: snapshot.waylandReady,
    vmLifecycleState: snapshot.vmLifecycleState,
    bootstrapPhase: snapshot.bootstrapPhase,
    workspaceDir: snapshot.workspaceDir,
    firewallActive: snapshot.firewallActive,
    blockedCidrs: snapshot.blockedCidrs,
    egressMode: snapshot.egressMode,
    apps: snapshot.apps,
    bootstrapIssue: snapshot.bootstrapIssue,
    needsOnboardingReset: snapshot.needsOnboardingReset,
    recentLaunchIssues: snapshot.recentLaunchIssues,
    stagedUpdateReady: snapshot.stagedUpdateReady,
    stagedUpdateVersion: snapshot.stagedUpdateVersion,
    restartingRuntimeUpdate: snapshot.restartingRuntimeUpdate,
  };
}

const listeners = new Set<() => void>();
let pollConsumers = 0;
let pollTimer: number | null = null;
let inflight: Promise<HubStatusPayload | null> | null = null;
let visibilityWired = false;
let prefsSeeded = false;
let readinessPushRevision = 0;
let readyMetadataLoaded = false;
let pendingPostReadyRefresh = false;

function emit(): void {
  syncAppSliceSnapshot();
  for (const listener of listeners) {
    listener();
  }
}

export function shallowEqualApps(a: readonly GuestAppInfo[], b: readonly GuestAppInfo[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.title !== y.title ||
      x.kind !== y.kind ||
      x.installed !== y.installed ||
      x.preinstalled !== y.preinstalled ||
      x.running !== y.running ||
      x.pid !== y.pid ||
      x.pinnedInDock !== y.pinnedInDock ||
      x.category !== y.category ||
      x.description !== y.description ||
      x.url !== y.url ||
      (x.wmAppIds?.join(',') ?? '') !== (y.wmAppIds?.join(',') ?? '')
    ) {
      return false;
    }
  }
  return true;
}

function shallowEqualStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function shallowEqualResources(
  a: RuntimeResourcesInfo | null,
  b: RuntimeResourcesInfo | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.cpuCores === b.cpuCores &&
    a.memoryTotalMb === b.memoryTotalMb &&
    a.memoryAvailableMb === b.memoryAvailableMb &&
    a.diskTotalGb === b.diskTotalGb &&
    a.diskFreeGb === b.diskFreeGb
  );
}

function shallowEqualGpu(a: RuntimeGpuInfo | null, b: RuntimeGpuInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.mode === b.mode &&
    a.available === b.available &&
    a.active === b.active &&
    a.backend === b.backend &&
    a.cudaAvailable === b.cudaAvailable &&
    a.adapter === b.adapter &&
    a.chromiumGpu === b.chromiumGpu &&
    a.fallbackActive === b.fallbackActive &&
    a.reason === b.reason
  );
}

function shallowEqualBootstrapIssue(
  a: StageBootstrapIssue | null,
  b: StageBootstrapIssue | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.phase === b.phase &&
    a.runtimeEngine === b.runtimeEngine &&
    Boolean(a.needsReboot) === Boolean(b.needsReboot) &&
    a.error === b.error &&
    a.errorCode === b.errorCode &&
    a.containerDownloadUrl === b.containerDownloadUrl
  );
}

function shallowEqualLaunchIssues(
  a: readonly LaunchCompatibilityIssue[],
  b: readonly LaunchCompatibilityIssue[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].code !== b[i].code ||
      a[i].app !== b[i].app ||
      a[i].detectedAt !== b[i].detectedAt
    ) {
      return false;
    }
  }
  return true;
}

function normalizeEgressMode(raw: unknown, fallback: NetworkEgressMode): NetworkEgressMode {
  if (raw === 'allowlist') return 'allowlist';
  if (raw === 'none' || raw === 'offline') return 'none';
  if (raw === 'all' || raw === 'standard') return 'all';
  return fallback;
}

export function setHubEgressMode(mode: NetworkEgressMode): void {
  if (snapshot.egressMode === mode) return;
  snapshot = { ...snapshot, egressMode: mode };
  emit();
}

export function setHubWorkspaceDir(workspaceDir: string): void {
  if (snapshot.workspaceDir === workspaceDir) return;
  snapshot = { ...snapshot, workspaceDir };
  emit();
}

export function setHubBootstrapIssue(issue: StageBootstrapIssue | null): void {
  if (shallowEqualBootstrapIssue(snapshot.bootstrapIssue, issue)) return;
  snapshot = { ...snapshot, bootstrapIssue: issue };
  emit();
}

function normalizeStagedUpdateVersion(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

export function setHubRestartingRuntimeUpdate(restarting: boolean): void {
  if (snapshot.restartingRuntimeUpdate === restarting) return;
  snapshot = { ...snapshot, restartingRuntimeUpdate: restarting };
  emit();
}

export function setHubApps(nextApps: GuestAppInfo[]): void {
  if (shallowEqualApps(snapshot.apps, nextApps)) return;
  snapshot = { ...snapshot, apps: nextApps };
  emit();
}

export function setHubControlPatch(patch: {
  controlState?: ControlState;
  controlLocked?: boolean;
  waitingExternalTakeover?: boolean;
  externalTakeoverDeadlineAt?: number | null;
}): void {
  const nextState = patch.controlState ?? snapshot.controlState;
  const nextLocked = patch.controlLocked ?? snapshot.controlLocked;
  const nextWaiting = patch.waitingExternalTakeover ?? snapshot.waitingExternalTakeover;
  const nextDeadlineAt =
    patch.externalTakeoverDeadlineAt !== undefined
      ? patch.externalTakeoverDeadlineAt
      : snapshot.externalTakeoverDeadlineAt;
  if (
    snapshot.controlState === nextState &&
    snapshot.controlLocked === nextLocked &&
    snapshot.waitingExternalTakeover === nextWaiting &&
    snapshot.externalTakeoverDeadlineAt === nextDeadlineAt
  ) {
    return;
  }
  snapshot = {
    ...snapshot,
    controlState: nextState,
    controlLocked: nextLocked,
    waitingExternalTakeover: nextWaiting,
    externalTakeoverDeadlineAt: nextDeadlineAt,
  };
  emit();
}

export function applyHubReadinessPatch(patch: {
  vm?: RuntimeVmReadiness;
  bootstrap?: RuntimeBootstrapReadiness;
}): void {
  if (!patch.vm && !patch.bootstrap) return;
  readinessPushRevision += 1;

  const prevWaylandReady = snapshot.waylandReady;
  const nextVmRunning =
    patch.vm?.vmRunning !== undefined ? Boolean(patch.vm.vmRunning) : snapshot.vmRunning;
  const nextWaylandReady =
    patch.vm?.waylandReady !== undefined ? Boolean(patch.vm.waylandReady) : snapshot.waylandReady;
  const nextVmLifecycleState: VmLifecycleState =
    patch.vm?.lifecycleState === 'running' ||
    patch.vm?.lifecycleState === 'paused' ||
    patch.vm?.lifecycleState === 'stopped'
      ? patch.vm.lifecycleState
      : patch.vm !== undefined
        ? nextVmRunning
          ? 'running'
          : snapshot.vmLifecycleState === 'paused' && patch.vm.vmRunning === false
            ? 'paused'
            : 'stopped'
        : snapshot.vmLifecycleState;
  const nextBootstrapPhase =
    patch.bootstrap !== undefined
      ? typeof patch.bootstrap.phase === 'string'
        ? patch.bootstrap.phase
        : null
      : snapshot.bootstrapPhase;
  const nextStagedUpdateReady =
    patch.bootstrap?.stagedUpdateReady !== undefined
      ? Boolean(patch.bootstrap.stagedUpdateReady)
      : snapshot.stagedUpdateReady;
  const nextStagedUpdateVersion =
    patch.bootstrap?.stagedUpdateVersion !== undefined
      ? normalizeStagedUpdateVersion(patch.bootstrap.stagedUpdateVersion)
      : patch.bootstrap?.stagedUpdateReady === false
        ? null
        : snapshot.stagedUpdateVersion;

  let rawIssue: StageBootstrapIssue | null = snapshot.bootstrapIssue;
  if (nextWaylandReady) {
    rawIssue = null;
  } else if (patch.bootstrap !== undefined) {
    if (patch.bootstrap.phase === 'error' || patch.bootstrap.phase === 'need_container_cli') {
      rawIssue = {
        phase: patch.bootstrap.phase,
        runtimeEngine: snapshot.bootstrapIssue?.runtimeEngine,
        needsReboot: Boolean(patch.bootstrap.needsReboot),
        error: patch.bootstrap.error ?? null,
        errorCode: patch.bootstrap.errorCode ?? null,
        containerDownloadUrl: snapshot.bootstrapIssue?.containerDownloadUrl,
      };
    } else {
      rawIssue = null;
    }
  }
  const nextBootstrapIssue = shallowEqualBootstrapIssue(snapshot.bootstrapIssue, rawIssue)
    ? snapshot.bootstrapIssue
    : rawIssue;

  if (!nextWaylandReady) {
    readyMetadataLoaded = false;
  }

  const changed =
    snapshot.vmRunning !== nextVmRunning ||
    snapshot.waylandReady !== nextWaylandReady ||
    snapshot.vmLifecycleState !== nextVmLifecycleState ||
    snapshot.bootstrapPhase !== nextBootstrapPhase ||
    snapshot.bootstrapIssue !== nextBootstrapIssue ||
    snapshot.stagedUpdateReady !== nextStagedUpdateReady ||
    snapshot.stagedUpdateVersion !== nextStagedUpdateVersion;

  if (changed) {
    snapshot = {
      ...snapshot,
      vmRunning: nextVmRunning,
      waylandReady: nextWaylandReady,
      vmLifecycleState: nextVmLifecycleState,
      bootstrapPhase: nextBootstrapPhase,
      bootstrapIssue: nextBootstrapIssue,
      stagedUpdateReady: nextStagedUpdateReady,
      stagedUpdateVersion: nextStagedUpdateVersion,
    };
    emit();
  }

  if (!prevWaylandReady && nextWaylandReady && !readyMetadataLoaded) {
    if (inflight) {
      pendingPostReadyRefresh = true;
    } else {
      void refreshHubStatus();
    }
  }
}

export function applyHubStatusPayload(
  data: HubStatusPayload,
  options?: { readinessRevision?: number },
): void {
  if (data.ok === false) return;
  const preservePushedReadiness =
    options?.readinessRevision !== undefined && options.readinessRevision < readinessPushRevision;
  const vm = data.vm;
  const nextControlState = data.control?.state ?? snapshot.controlState;
  const nextControlLocked =
    data.control !== undefined ? Boolean(data.control.locked) : snapshot.controlLocked;
  const nextWaitingExternal =
    data.waitingExternalTakeover !== undefined
      ? Boolean(data.waitingExternalTakeover)
      : snapshot.waitingExternalTakeover;
  const nextExternalTakeoverDeadlineAt =
    data.externalTakeoverDeadlineAt !== undefined
      ? typeof data.externalTakeoverDeadlineAt === 'number' &&
        Number.isFinite(data.externalTakeoverDeadlineAt)
        ? data.externalTakeoverDeadlineAt
        : null
      : snapshot.externalTakeoverDeadlineAt;
  const nextVmRunning = preservePushedReadiness
    ? snapshot.vmRunning
    : vm?.vmRunning !== undefined
      ? Boolean(vm.vmRunning)
      : snapshot.vmRunning;
  const nextWaylandReady = preservePushedReadiness
    ? snapshot.waylandReady
    : vm?.waylandReady !== undefined
      ? Boolean(vm.waylandReady)
      : snapshot.waylandReady;
  const nextVmLifecycleState: VmLifecycleState = preservePushedReadiness
    ? snapshot.vmLifecycleState
    : vm?.lifecycleState === 'running' || vm?.lifecycleState === 'paused' || vm?.lifecycleState === 'stopped'
      ? vm.lifecycleState
      : nextVmRunning
        ? 'running'
        : snapshot.vmLifecycleState === 'paused' && vm?.vmRunning === false
          ? 'paused'
          : 'stopped';
  const nextBootstrapPhase = preservePushedReadiness
    ? snapshot.bootstrapPhase
    : data.bootstrap !== undefined
      ? typeof data.bootstrap?.phase === 'string'
        ? data.bootstrap.phase
        : null
      : snapshot.bootstrapPhase;
  const nextStagedUpdateReady = preservePushedReadiness
    ? snapshot.stagedUpdateReady
    : data.bootstrap !== undefined
      ? data.bootstrap.stagedUpdateReady !== undefined
        ? Boolean(data.bootstrap.stagedUpdateReady)
        : false
      : snapshot.stagedUpdateReady;
  const nextStagedUpdateVersion = preservePushedReadiness
    ? snapshot.stagedUpdateVersion
    : data.bootstrap !== undefined
      ? data.bootstrap.stagedUpdateVersion !== undefined
        ? normalizeStagedUpdateVersion(data.bootstrap.stagedUpdateVersion)
        : nextStagedUpdateReady
          ? snapshot.stagedUpdateVersion
          : null
      : snapshot.stagedUpdateVersion;
  const nextWorkspaceDir =
    typeof vm?.workspaceDir === 'string' && vm.workspaceDir ? vm.workspaceDir : snapshot.workspaceDir;
  const nextFirewallActive =
    vm?.firewallActive !== undefined ? Boolean(vm.firewallActive) : snapshot.firewallActive;
  const rawBlocked = Array.isArray(vm?.blockedCidrs) ? vm.blockedCidrs : snapshot.blockedCidrs;
  const nextBlockedCidrs = shallowEqualStringList(snapshot.blockedCidrs, rawBlocked)
    ? snapshot.blockedCidrs
    : rawBlocked;
  const nextEgressMode = normalizeEgressMode(
    data.egressMode ?? vm?.egressMode,
    snapshot.egressMode,
  );

  const rawResources = vm?.resources === undefined ? snapshot.resources : vm.resources ?? null;
  const nextResources = shallowEqualResources(snapshot.resources, rawResources)
    ? snapshot.resources
    : rawResources;

  const rawGpu = vm?.gpu === undefined ? snapshot.gpu : vm.gpu ?? null;
  const nextGpu = shallowEqualGpu(snapshot.gpu, rawGpu) ? snapshot.gpu : rawGpu;

  let candidateApps = snapshot.apps;
  if (Array.isArray(vm?.apps) && vm.apps.length > 0) {
    const hasHostBrowser = vm.apps.some((a) => a.id === 'chromium');
    candidateApps = hasHostBrowser ? vm.apps : [DEFAULT_GUEST_APPS[0], ...vm.apps];
  }
  const nextApps = shallowEqualApps(snapshot.apps, candidateApps) ? snapshot.apps : candidateApps;

  const rawIssue: StageBootstrapIssue | null = nextWaylandReady
    ? null
    : preservePushedReadiness
      ? snapshot.bootstrapIssue
      : data.bootstrap &&
          (data.bootstrap.phase === 'error' || data.bootstrap.phase === 'need_container_cli')
        ? {
            phase: data.bootstrap.phase,
            runtimeEngine: data.bootstrap.runtimeEngine,
            needsReboot: Boolean(data.bootstrap.needsReboot),
            error: data.bootstrap.error ?? null,
            errorCode: data.bootstrap.errorCode ?? null,
            containerDownloadUrl: data.bootstrap.containerDownloadUrl,
          }
        : null;
  const nextBootstrapIssue = shallowEqualBootstrapIssue(snapshot.bootstrapIssue, rawIssue)
    ? snapshot.bootstrapIssue
    : rawIssue;

  const nextNeedsOnboardingReset = Boolean(
    data.spaceInitialized === false ||
      (!nextWaylandReady &&
        data.bootstrap?.phase === 'idle' &&
        data.bootstrap?.imagePresent === false),
  );

  const rawLaunchIssues = Array.isArray(vm?.recentLaunchIssues)
    ? vm.recentLaunchIssues
    : snapshot.recentLaunchIssues;
  const nextLaunchIssues = shallowEqualLaunchIssues(snapshot.recentLaunchIssues, rawLaunchIssues)
    ? snapshot.recentLaunchIssues
    : rawLaunchIssues;

  if (!preservePushedReadiness) {
    readyMetadataLoaded = Boolean(vm?.waylandReady);
  } else if (vm?.waylandReady === true) {
    readyMetadataLoaded = true;
  }

  const changed =
    !snapshot.loaded ||
    snapshot.controlState !== nextControlState ||
    snapshot.controlLocked !== nextControlLocked ||
    snapshot.waitingExternalTakeover !== nextWaitingExternal ||
    snapshot.externalTakeoverDeadlineAt !== nextExternalTakeoverDeadlineAt ||
    snapshot.vmRunning !== nextVmRunning ||
    snapshot.waylandReady !== nextWaylandReady ||
    snapshot.vmLifecycleState !== nextVmLifecycleState ||
    snapshot.bootstrapPhase !== nextBootstrapPhase ||
    snapshot.workspaceDir !== nextWorkspaceDir ||
    snapshot.firewallActive !== nextFirewallActive ||
    snapshot.blockedCidrs !== nextBlockedCidrs ||
    snapshot.egressMode !== nextEgressMode ||
    snapshot.resources !== nextResources ||
    snapshot.gpu !== nextGpu ||
    snapshot.apps !== nextApps ||
    snapshot.bootstrapIssue !== nextBootstrapIssue ||
    snapshot.needsOnboardingReset !== nextNeedsOnboardingReset ||
    snapshot.recentLaunchIssues !== nextLaunchIssues ||
    snapshot.stagedUpdateReady !== nextStagedUpdateReady ||
    snapshot.stagedUpdateVersion !== nextStagedUpdateVersion;

  if (!changed) return;

  snapshot = {
    loaded: true,
    controlState: nextControlState,
    controlLocked: nextControlLocked,
    waitingExternalTakeover: nextWaitingExternal,
    externalTakeoverDeadlineAt: nextExternalTakeoverDeadlineAt,
    vmRunning: nextVmRunning,
    waylandReady: nextWaylandReady,
    vmLifecycleState: nextVmLifecycleState,
    bootstrapPhase: nextBootstrapPhase,
    workspaceDir: nextWorkspaceDir,
    firewallActive: nextFirewallActive,
    blockedCidrs: nextBlockedCidrs,
    egressMode: nextEgressMode,
    resources: nextResources,
    gpu: nextGpu,
    apps: nextApps,
    bootstrapIssue: nextBootstrapIssue,
    needsOnboardingReset: nextNeedsOnboardingReset,
    recentLaunchIssues: nextLaunchIssues,
    stagedUpdateReady: nextStagedUpdateReady,
    stagedUpdateVersion: nextStagedUpdateVersion,
    restartingRuntimeUpdate: snapshot.restartingRuntimeUpdate,
  };
  emit();
}

export async function refreshHubStatus(): Promise<HubStatusPayload | null> {
  if (typeof fetch !== 'function') return null;
  if (inflight) return inflight;
  const requestStartRevision = readinessPushRevision;
  inflight = (async () => {
    try {
      const res = await hubFetch('/api/status');
      if (!res.ok) return null;
      const data = (await res.json()) as HubStatusPayload;
      if (data.ok) {
        applyHubStatusPayload(data, { readinessRevision: requestStartRevision });
        return data;
      }
      return null;
    } catch {
      return null;
    } finally {
      inflight = null;
      if (pendingPostReadyRefresh) {
        pendingPostReadyRefresh = false;
        void refreshHubStatus();
      }
    }
  })();
  return inflight;
}

async function seedNetworkModeOnce(): Promise<void> {
  if (prefsSeeded || typeof fetch !== 'function') return;
  prefsSeeded = true;
  try {
    const res = await hubFetch('/api/system/preferences');
    if (!res.ok) return;
    const data = (await res.json()) as {
      ok?: boolean;
      preferences?: { network?: { mode?: string } };
    };
    const raw = data.preferences?.network?.mode;
    if (data.ok && raw) {
      setHubEgressMode(normalizeEgressMode(raw, 'all'));
    }
  } catch {
    // Retry allowed if Hub wasn't up yet
    prefsSeeded = false;
  }
}

function isHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function reconcileTimer(): void {
  if (typeof window === 'undefined') return;
  if (!visibilityWired && typeof document !== 'undefined') {
    visibilityWired = true;
    document.addEventListener('visibilitychange', () => {
      if (!isHidden() && pollConsumers > 0) {
        void refreshHubStatus();
      }
      reconcileTimer();
    });
  }
  if (pollConsumers <= 0 || isHidden()) {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    return;
  }
  if (pollTimer !== null) return;
  pollTimer = window.setInterval(() => {
    if (!isHidden()) {
      void refreshHubStatus();
    }
  }, POLL_MS);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getHubStatusSnapshot(): HubStatusSnapshot {
  return snapshot;
}

export function getHubStatusAppSliceSnapshot(): HubStatusAppSlice {
  return appSliceSnapshot;
}

export function useHubStatusSelector<T>(selector: (s: HubStatusSnapshot) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => selector(snapshot),
    () => selector(snapshot),
  );
}

/**
 * Subscribes to non-resource, non-GPU hub status fields so fluctuating VM resource
 * polls (`memoryAvailableMb`, `diskFreeGb`) never re-render the root App shell.
 */
export function useHubStatusAppSlice(): HubStatusAppSlice {
  return useSyncExternalStore(
    subscribe,
    getHubStatusAppSliceSnapshot,
    getHubStatusAppSliceSnapshot,
  );
}

export function useHubStatusPollingLifecycle(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    pollConsumers += 1;
    if (!isHidden()) {
      void refreshHubStatus();
      void seedNetworkModeOnce();
    }
    reconcileTimer();
    return () => {
      pollConsumers = Math.max(0, pollConsumers - 1);
      reconcileTimer();
    };
  }, [enabled]);
}
