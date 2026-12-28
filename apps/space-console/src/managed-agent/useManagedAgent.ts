import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { t } from '../i18n';
import {
  appendViewerTokenToUrl,
  hubFetch,
  onMcpViewerTokenChange,
  requestMcpViewerTokenRefresh,
} from '../lib/hub-auth';
import { hubMutate, type HubMutationResult } from '../lib/hub-mutation';
import type { ManagedDesktopDigestItem } from '@hi0/protocol';
import {
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  DEFAULT_MANAGED_PUBLIC_CONFIG,
  extractEndpointHost,
  getProviderMonogram,
  isCustomRelayProviderId,
  mergeProviderModelInfos,
  mergeProviderPresets,
  normalizeRelayProtocol,
  type ManagedAgentStatusResponse,
  type ManagedAuthKind,
  type ManagedCustomRelayProfile,
  type ManagedEffortMode,
  type ManagedInputMode,
  type ManagedMessage,
  type ManagedModelInfo,
  type ManagedProviderEntrySummary,
  type ManagedProviderId,
  type ManagedProviderModelsResponse,
  type ManagedProviderPreset,
  type ManagedProviderPublicConfig,
  type ManagedQueuedTask,
  type ManagedQueuedTaskStatus,
  type ManagedQueueSnapshot,
  type ManagedRelayProtocol,
  type ManagedScheduleMisfirePolicy,
  type ManagedSessionBudget,
  type ManagedSessionDetail,
  type ManagedSessionEvent,
  type ManagedSessionStatus,
  type ManagedSessionSummary,
  type ManagedSidecarStreamEntry,
  type ManagedStreamingTurnState,
  type ManagedTaskPriority,
  type ManagedTaskSchedule,
  type ManagedTaskScheduleStatus,
  type ManagedTaskScheduleType,
  type ManagedToolTrace,
  type ManagedTurnHeartbeat,
  type ManagedTurnUsage,
} from './types';

export interface ConnectedManagedProviderCard {
  id: ManagedProviderId;
  label: string;
  monogram: string;
  authKind: ManagedAuthKind;
  isCustomRelay: boolean;
  isActive: boolean;
  protocol: ManagedRelayProtocol;
  model: string;
  baseUrl: string;
  endpointHost: string;
  hasApiKey: boolean;
  maskedApiKey?: string;
  oauthConnected: boolean;
  oauthAccountLabel?: string;
  lastLatencyMs?: number;
  lastTestedAt?: number;
  models: ManagedModelInfo[];
}

interface ManagedAgentShellSnapshot {
  loaded: boolean;
  available: boolean;
  configured: boolean;
  config: ManagedProviderPublicConfig;
  presets: readonly ManagedProviderPreset[];
  discoveredModelsByProvider: Readonly<Record<string, readonly ManagedModelInfo[]>>;
  latencyByProvider: Readonly<Record<string, number>>;
  sessions: readonly ManagedSessionSummary[];
  mainSessionId: string | null;
  externalDesktops: readonly ManagedDesktopDigestItem[];
  selectedSessionId: string | null;
  stageSessionId: string | null;
  stageDismissedUpdatedAt: number | null;
  activeSession: ManagedSessionSummary | null;
  sessionDetails: Readonly<Record<string, ManagedSessionDetail>>;
  heartbeatsBySession: Readonly<Record<string, ManagedTurnHeartbeat>>;
  queuedTasks: readonly ManagedQueuedTask[];
  schedules: readonly ManagedTaskSchedule[];
  queueBlockedByHumanLock: boolean;
  sending: boolean;
  lastError: string | null;
  selectedSession: ManagedSessionDetail | ManagedSessionSummary | null;
  stageSession: ManagedSessionDetail | ManagedSessionSummary | null;
  stageHeartbeat: ManagedTurnHeartbeat | null;
  stageVisible: boolean;
}

interface ManagedAgentStreamingSnapshot {
  streamingBySession: Readonly<Record<string, ManagedStreamingTurnState>>;
  sidecarBySession: Readonly<Record<string, readonly ManagedSidecarStreamEntry[]>>;
}

interface ManagedAgentActions {
  sendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    opts?: {
      sessionId?: string | null;
      forceNewSession?: boolean;
      images?: readonly ManagedPromptImageAttachment[];
    },
  ) => Promise<ManagedSessionDetail | null>;
  steer: (text: string, sessionId?: string | null) => Promise<boolean>;
  cancel: (sessionId?: string | null) => Promise<boolean>;
  answerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string | null,
  ) => Promise<HubMutationResult<Record<string, unknown>>>;
  selectSession: (id: string | null, openOnStage?: boolean) => void;
  ensureSessionHydrated: (
    id: string | null,
    opts?: { force?: boolean },
  ) => Promise<ManagedSessionDetail | null>;
  createNewSession: (title?: string) => Promise<ManagedSessionSummary | null>;
  renameSession: (id: string, title: string) => Promise<ManagedSessionSummary | null>;
  updateSessionBudget: (
    id: string,
    budget: ManagedSessionBudget | null,
  ) => Promise<ManagedSessionSummary | null>;
  deleteSession: (id: string) => Promise<boolean>;
  closeDesktop: (id: string) => Promise<ManagedSessionSummary | null>;
  reopenDesktop: (id: string) => Promise<ManagedSessionSummary | null>;
  refreshDesktops: () => Promise<void>;
  interactWithHi0: (
    text: string,
    opts?: {
      activeSessionId?: string | null;
      channel?: 'orb' | 'drawer';
      mode?: ManagedInputMode;
      images?: readonly ManagedPromptImageAttachment[];
      forceNewDesktop?: boolean;
    },
  ) => Promise<{
    routedTo: 'main' | 'new_task_desktop' | 'active_task_desktop';
    desktopSessionId: string;
    createdDesktop: boolean;
    session: ManagedSessionDetail | ManagedSessionSummary | null;
  } | null>;
  refreshStatus: () => Promise<void>;
  refreshQueue: () => Promise<void>;
  enqueueTask: (input: {
    title?: string;
    prompt: string;
    priority?: ManagedTaskPriority;
    sessionId?: string | null;
    scheduledFor?: number | null;
    status?: 'queued' | 'paused';
  }) => Promise<ManagedQueuedTask | null>;
  updateQueuedTask: (
    taskId: string,
    patch: {
      title?: string;
      prompt?: string;
      priority?: ManagedTaskPriority;
      status?: 'queued' | 'paused' | 'cancelled';
      scheduledFor?: number | null;
    },
  ) => Promise<ManagedQueuedTask | null>;
  deleteQueuedTask: (taskId: string) => Promise<boolean>;
  createSchedule: (input: {
    title?: string;
    prompt: string;
    priority?: ManagedTaskPriority;
    scheduleType: ManagedTaskScheduleType;
    scheduledFor?: number | null;
    cronExpression?: string | null;
    timezone?: string;
    misfirePolicy?: ManagedScheduleMisfirePolicy;
    status?: 'active' | 'paused';
  }) => Promise<ManagedTaskSchedule | null>;
  updateSchedule: (
    scheduleId: string,
    patch: {
      title?: string;
      prompt?: string;
      priority?: ManagedTaskPriority;
      scheduleType?: ManagedTaskScheduleType;
      scheduledFor?: number | null;
      cronExpression?: string | null;
      timezone?: string;
      misfirePolicy?: ManagedScheduleMisfirePolicy;
      status?: 'active' | 'paused' | 'cancelled';
    },
  ) => Promise<ManagedTaskSchedule | null>;
  deleteSchedule: (scheduleId: string) => Promise<boolean>;
  dismissSidecar: (queryId?: string, sessionId?: string | null) => void;
  dismissStageCapsule: () => void;
  reopenStageSession: (sessionId?: string | null) => void;
}

export interface ManagedAgentSnapshot {
  loaded: boolean;
  available: boolean;
  configured: boolean;
  config: ManagedProviderPublicConfig;
  presets: readonly ManagedProviderPreset[];
  discoveredModelsByProvider: Readonly<Record<string, readonly ManagedModelInfo[]>>;
  latencyByProvider: Readonly<Record<string, number>>;
  sessions: readonly ManagedSessionSummary[];
  mainSessionId: string | null;
  externalDesktops: readonly ManagedDesktopDigestItem[];
  selectedSessionId: string | null;
  stageSessionId: string | null;
  stageDismissedUpdatedAt: number | null;
  activeSession: ManagedSessionSummary | null;
  sessionDetails: Readonly<Record<string, ManagedSessionDetail>>;
  streamingBySession: Readonly<Record<string, ManagedStreamingTurnState>>;
  heartbeatsBySession: Readonly<Record<string, ManagedTurnHeartbeat>>;
  sidecarBySession: Readonly<Record<string, readonly ManagedSidecarStreamEntry[]>>;
  queuedTasks: readonly ManagedQueuedTask[];
  schedules: readonly ManagedTaskSchedule[];
  queueBlockedByHumanLock: boolean;
  sending: boolean;
  lastError: string | null;
  lastSeq: number;
}

const STAGE_SESSION_STORAGE_KEY = 'hi0.managed.stageSessionId';

function readPersistedStageSessionId(): string | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(STAGE_SESSION_STORAGE_KEY)?.trim() ?? '';
    return raw || null;
  } catch {
    return null;
  }
}

function writePersistedStageSessionId(id: string | null): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (id) {
      sessionStorage.setItem(STAGE_SESSION_STORAGE_KEY, id);
    } else {
      sessionStorage.removeItem(STAGE_SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or SSR sandbox errors
  }
}

const INITIAL_SNAPSHOT: ManagedAgentSnapshot = {
  loaded: false,
  available: false,
  configured: false,
  config: DEFAULT_MANAGED_PUBLIC_CONFIG,
  presets: DEFAULT_MANAGED_PROVIDER_PRESETS,
  discoveredModelsByProvider: {},
  latencyByProvider: {},
  sessions: [],
  mainSessionId: null,
  externalDesktops: [],
  selectedSessionId: null,
  stageSessionId: null,
  stageDismissedUpdatedAt: null,
  activeSession: null,
  sessionDetails: {},
  streamingBySession: {},
  heartbeatsBySession: {},
  sidecarBySession: {},
  queuedTasks: [],
  schedules: [],
  queueBlockedByHumanLock: false,
  sending: false,
  lastError: null,
  lastSeq: 0,
};

const QUEUE_PRIORITY_RANK: Readonly<Record<ManagedTaskPriority, number>> = {
  URGENT: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

const QUEUE_STATUS_RANK: Readonly<Record<ManagedQueuedTaskStatus, number>> = {
  running: 0,
  queued: 1,
  paused: 2,
  completed: 3,
  failed: 4,
  cancelled: 5,
};

function sortQueuedTasks(list: readonly ManagedQueuedTask[]): ManagedQueuedTask[] {
  return [...list].sort((a, b) => {
    const sr = QUEUE_STATUS_RANK[a.status] - QUEUE_STATUS_RANK[b.status];
    if (sr !== 0) return sr;
    const pr = QUEUE_PRIORITY_RANK[a.priority] - QUEUE_PRIORITY_RANK[b.priority];
    if (pr !== 0) return pr;
    if (a.queuedAt !== b.queuedAt) return a.queuedAt - b.queuedAt;
    return a.createdAt - b.createdAt;
  });
}

function upsertQueuedTaskList(
  list: readonly ManagedQueuedTask[],
  task: ManagedQueuedTask,
): ManagedQueuedTask[] {
  const next = list.filter((item) => item.id !== task.id);
  next.push(task);
  return sortQueuedTasks(next);
}

function sortSchedules(list: readonly ManagedTaskSchedule[]): ManagedTaskSchedule[] {
  const rank = (s: ManagedTaskScheduleStatus) => (s === 'active' ? 0 : s === 'paused' ? 1 : 2);
  return [...list].sort((a, b) => {
    const r = rank(a.status) - rank(b.status);
    if (r !== 0) return r;
    if (a.nextRunAt !== null && b.nextRunAt !== null && a.nextRunAt !== b.nextRunAt) {
      return a.nextRunAt - b.nextRunAt;
    }
    return b.createdAt - a.createdAt;
  });
}

function upsertScheduleList(
  list: readonly ManagedTaskSchedule[],
  schedule: ManagedTaskSchedule,
): ManagedTaskSchedule[] {
  const next = list.filter((item) => item.id !== schedule.id);
  next.push(schedule);
  return sortSchedules(next);
}

export function isManagedProviderConfigured(
  config: ManagedProviderPublicConfig,
  presets: readonly ManagedProviderPreset[] = DEFAULT_MANAGED_PROVIDER_PRESETS,
  providerId: ManagedProviderId = config.activeProvider,
): boolean {
  const preset = presets.find((p) => p.id === providerId);
  const entry = config.configuredProviders?.[providerId];
  const customList = config.customProfiles ?? [];
  const customProfile = customList.find((p) => (p.id || p.profileId) === providerId);
  const isActive = config.activeProvider === providerId;
  const authKind =
    preset?.authKind ??
    (providerId === 'codex' || providerId === 'grok'
      ? 'oauth'
      : providerId === 'ollama' || providerId === 'lmstudio'
        ? 'optional_key'
        : 'api_key');

  if (authKind === 'oauth') {
    return Boolean((isActive && config.oauthConnected) || entry?.oauthConnected);
  }
  if (authKind === 'optional_key') {
    if (isActive) {
      const baseUrl = config.baseUrl || entry?.baseUrl || preset?.defaultBaseUrl || '';
      const model = config.model || entry?.model || preset?.defaultModel || '';
      return Boolean(baseUrl.trim() && model.trim());
    }
    if (!entry) return false;
    const baseUrl = entry.baseUrl || preset?.defaultBaseUrl || '';
    const model = entry.model || preset?.defaultModel || '';
    return Boolean(baseUrl.trim() && model.trim());
  }
  if (customProfile) {
    return Boolean(
      customProfile.hasApiKey ||
        entry?.hasApiKey ||
        (isActive && config.hasApiKey) ||
        customProfile.baseUrl?.trim(),
    );
  }
  if (isCustomRelayProviderId(providerId)) {
    return Boolean(
      (isActive && config.hasApiKey) ||
        entry?.hasApiKey ||
        (entry?.baseUrl && entry.baseUrl.trim() && entry?.model && entry.model.trim()),
    );
  }
  return Boolean((isActive && config.hasApiKey) || entry?.hasApiKey);
}

export function listConnectedManagedProviders(
  config: ManagedProviderPublicConfig,
  presets: readonly ManagedProviderPreset[] = DEFAULT_MANAGED_PROVIDER_PRESETS,
  discoveredModelsByProvider: Readonly<Record<string, readonly ManagedModelInfo[]>> = {},
  latencyByProvider: Readonly<Record<string, number>> = {},
): ConnectedManagedProviderCard[] {
  const mergedPresets = mergeProviderPresets(DEFAULT_MANAGED_PROVIDER_PRESETS, presets);
  const presetMap = new Map<string, ManagedProviderPreset>();
  for (const p of mergedPresets) {
    presetMap.set(p.id, p);
  }

  const cardsById = new Map<string, ConnectedManagedProviderCard>();
  const activeKey = config.activeProvider;

  const addCard = (
    id: ManagedProviderId,
    entry?: ManagedProviderEntrySummary,
    profile?: ManagedCustomRelayProfile,
  ) => {
    const preset = presetMap.get(id);
    const isActive = activeKey === id;
    if (!isManagedProviderConfigured(config, mergedPresets, id)) return;

    const isRelay = Boolean(profile) || isCustomRelayProviderId(id);
    const label =
      profile?.label?.trim() ||
      entry?.label?.trim() ||
      preset?.label ||
      (id.startsWith('custom:') ? id.slice(7) : id);
    const authKind: ManagedAuthKind =
      preset?.authKind ??
      (id === 'codex' || id === 'grok'
        ? 'oauth'
        : id === 'ollama' || id === 'lmstudio'
          ? 'optional_key'
          : 'api_key');

    const protocol = normalizeRelayProtocol(
      profile?.protocol ??
        entry?.protocol ??
        (isActive ? config.protocol : undefined) ??
        preset?.protocol ??
        (id === 'anthropic' ? 'anthropic-messages' : 'openai-chat-completions'),
    );

    const baseUrl =
      (isActive ? config.baseUrl : undefined) ||
      profile?.baseUrl ||
      entry?.baseUrl ||
      preset?.defaultBaseUrl ||
      '';
    const model =
      (isActive ? config.model : undefined) ||
      profile?.model ||
      entry?.model ||
      preset?.defaultModel ||
      '';
    const hasApiKey = Boolean(
      (isActive && config.hasApiKey) || profile?.hasApiKey || entry?.hasApiKey,
    );
    const maskedApiKey =
      (isActive ? config.maskedApiKey : undefined) ||
      profile?.maskedApiKey ||
      entry?.maskedApiKey;
    const oauthConnected = Boolean(
      (isActive && config.oauthConnected) || entry?.oauthConnected,
    );
    const oauthAccountLabel =
      (isActive ? config.oauthAccountLabel : undefined) || entry?.oauthAccountLabel;
    const lastLatencyMs =
      latencyByProvider[id] ??
      profile?.lastLatencyMs ??
      entry?.lastLatencyMs ??
      (isActive ? config.lastLatencyMs : undefined);
    const lastTestedAt =
      profile?.lastTestedAt ??
      entry?.lastTestedAt ??
      (isActive ? config.lastTestedAt : undefined);

    const models = mergeProviderModelInfos({
      currentModel: model,
      liveInfos: discoveredModelsByProvider[id],
      entryInfos: profile?.modelInfos ?? entry?.modelInfos,
      entryIds: profile?.models ?? entry?.models,
      presetInfos: preset?.modelInfos,
      presetIds: preset?.suggestedModels,
    });

    cardsById.set(id, {
      id,
      label,
      monogram: getProviderMonogram(id, label),
      authKind,
      isCustomRelay: isRelay,
      isActive,
      protocol,
      model,
      baseUrl,
      endpointHost: extractEndpointHost(baseUrl, preset?.defaultBaseUrl),
      hasApiKey,
      ...(maskedApiKey ? { maskedApiKey } : {}),
      oauthConnected,
      ...(oauthAccountLabel ? { oauthAccountLabel } : {}),
      ...(typeof lastLatencyMs === 'number' ? { lastLatencyMs } : {}),
      ...(typeof lastTestedAt === 'number' ? { lastTestedAt } : {}),
      models,
    });
  };

  // 1. Custom Relay Profiles from explicit array
  for (const profile of config.customProfiles ?? []) {
    const pid = (profile.id || profile.profileId) as ManagedProviderId | undefined;
    if (!pid) continue;
    addCard(pid, config.configuredProviders?.[pid], profile);
  }

  // 2. Configured providers record (both built-ins and custom:* keys)
  for (const [rawId, entry] of Object.entries(config.configuredProviders ?? {})) {
    if (!entry || cardsById.has(rawId)) continue;
    addCard(rawId as ManagedProviderId, entry);
  }

  // 3. Built-in presets (in case activeProvider is configured directly on root config)
  for (const preset of mergedPresets) {
    if (cardsById.has(preset.id)) continue;
    addCard(preset.id, config.configuredProviders?.[preset.id]);
  }

  // 4. Active custom provider not yet in configuredProviders
  if (activeKey && !cardsById.has(activeKey)) {
    addCard(activeKey as ManagedProviderId, config.configuredProviders?.[activeKey]);
  }

  return Array.from(cardsById.values()).sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return 0;
  });
}

export interface ParsedSseBatch {
  events: ManagedSessionEvent[];
  remainder: string;
}

/**
 * Pure incremental SSE frame parser (`data: {...}\n\n`, ignoring `: ping` comments).
 * Handles both LF (`\n\n`) and CRLF (`\r\n\r\n`) frame delimiters across arbitrary chunk splits.
 */
export function parseManagedSseChunk(buffer: string): ParsedSseBatch {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const events: ManagedSessionEvent[] = [];
  let cursor = 0;

  while (true) {
    const sepIdx = normalized.indexOf('\n\n', cursor);
    if (sepIdx === -1) break;
    const rawFrame = normalized.slice(cursor, sepIdx);
    cursor = sepIdx + 2;

    if (!rawFrame.trim()) continue;
    const dataLines: string[] = [];
    for (const line of rawFrame.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const jsonRaw = dataLines.join('\n').trim();
    if (!jsonRaw) continue;
    try {
      const parsed = JSON.parse(jsonRaw) as ManagedSessionEvent;
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string' && typeof parsed.sessionId === 'string') {
        events.push(parsed);
      }
    } catch {
      // Ignore malformed frame
    }
  }

  return {
    events,
    remainder: normalized.slice(cursor),
  };
}

function upsertSessionSummary(
  list: readonly ManagedSessionSummary[],
  summary: ManagedSessionSummary,
): ManagedSessionSummary[] {
  const existingIdx = list.findIndex((s) => s.id === summary.id);
  if (existingIdx >= 0) {
    const prevOk = existingIdx === 0 || list[existingIdx - 1]!.updatedAt >= summary.updatedAt;
    const nextOk =
      existingIdx === list.length - 1 || summary.updatedAt >= list[existingIdx + 1]!.updatedAt;
    if (prevOk && nextOk) {
      const next = list.slice();
      next[existingIdx] = summary;
      return next;
    }
  }
  const filtered = existingIdx >= 0 ? list.filter((s) => s.id !== summary.id) : list;
  const next = [summary, ...filtered];
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function formatSessionTitlePreview(rawText: string): string {
  const clean = rawText.replace(/\s+/g, ' ').trim();
  if (!clean) return 'New Session';
  return clean.length <= 56 ? clean : `${clean.slice(0, 55)}…`;
}

function ensureStreamingState(
  prev: ManagedStreamingTurnState | undefined,
  sessionId: string,
  timestamp: number,
): ManagedStreamingTurnState {
  if (prev) return prev;
  return {
    sessionId,
    text: '',
    thought: '',
    tools: [],
    startedAt: timestamp || Date.now(),
    lastError: null,
  };
}

/**
 * Pure deterministic event reducer for Managed Agent SSE frames.
 */
function formatManagedTurnFailureMessage(code?: string, rawError?: string): string {
  const upperCode = (code ?? '').trim().toUpperCase();
  const raw = (rawError ?? '').trim();
  if (
    upperCode === 'CONTENT_BLOCKED' ||
    /blocked by gemini's filters|content_blocked/i.test(raw)
  ) {
    return t('errors.managed.contentBlocked');
  }
  if (
    upperCode === 'CONTEXT_OVERFLOW' ||
    /context limit exceeded|exceeds the maximum number of tokens|request_too_large/i.test(raw)
  ) {
    return t('errors.managed.contextOverflow');
  }
  if (
    upperCode === 'PROVIDER_REFUSED' ||
    /The provider refused a request with \d+ new images?, so fx sent it again/i.test(raw)
  ) {
    return t('errors.managed.providerRefused');
  }
  return raw || 'Turn failed';
}

export function applyManagedEventToSnapshot(
  snap: ManagedAgentSnapshot,
  ev: ManagedSessionEvent,
): ManagedAgentSnapshot {
  if (typeof ev.seq === 'number' && ev.seq > 0 && ev.seq <= snap.lastSeq) {
    return snap;
  }
  const nextSeq = typeof ev.seq === 'number' && ev.seq > snap.lastSeq ? ev.seq : snap.lastSeq;
  const sid = ev.sessionId;
  const ts = ev.timestamp || Date.now();

  const existingSummary =
    snap.sessions.find((s) => s.id === sid) ??
    (snap.activeSession?.id === sid ? snap.activeSession : null);

  const baseSummary: ManagedSessionSummary = existingSummary ?? {
    id: sid,
    agentId: 'default-operator',
    title: '',
    status: 'running',
    provider: snap.config.activeProvider,
    model: snap.config.model,
    createdAt: ts,
    updatedAt: ts,
  };

  let sessions = snap.sessions;
  let mainSessionId = snap.mainSessionId;
  let sessionDetails = snap.sessionDetails;
  let streamingBySession = snap.streamingBySession;
  let heartbeatsBySession = snap.heartbeatsBySession;
  let sidecarBySession = snap.sidecarBySession;
  let queuedTasks = snap.queuedTasks;
  let schedules = snap.schedules;
  let activeSession = snap.activeSession;
  let stageSessionId = snap.stageSessionId;
  let stageDismissedUpdatedAt = snap.stageDismissedUpdatedAt;
  let lastError = snap.lastError;

  const clearSessionHeartbeat = () => {
    if (!heartbeatsBySession[sid]) return;
    const nextHb = { ...heartbeatsBySession };
    delete nextHb[sid];
    heartbeatsBySession = nextHb;
  };

  const patchSummary = (
    patch: Partial<ManagedSessionSummary>,
    options?: { skipDetailClone?: boolean },
  ) => {
    const updated: ManagedSessionSummary = {
      ...baseSummary,
      ...patch,
      updatedAt: Math.max(baseSummary.updatedAt, patch.updatedAt ?? ts),
    };
    sessions = upsertSessionSummary(sessions, updated);
    if (activeSession?.id === sid || updated.status === 'running' || updated.status === 'waiting_question') {
      activeSession = updated;
    }
    const existingDetail = sessionDetails[sid];
    if (existingDetail && !(options?.skipDetailClone && existingDetail.status === updated.status)) {
      sessionDetails = {
        ...sessionDetails,
        [sid]: {
          ...existingDetail,
          ...updated,
          messages: existingDetail.messages,
        },
      };
    }
    return updated;
  };

  const appendMessageToDetail = (msg: ManagedMessage) => {
    const existingDetail = sessionDetails[sid];
    if (!existingDetail) {
      sessionDetails = {
        ...sessionDetails,
        [sid]: {
          ...baseSummary,
          updatedAt: Math.max(baseSummary.updatedAt, msg.createdAt || ts),
          messages: [msg],
        },
      };
      return;
    }
    if (existingDetail.messages.some((m) => m.id === msg.id)) return;
    const trimmedIncoming = msg.text.trim();
    const optimisticIdx =
      msg.role === 'user' && !msg.id.startsWith('local_')
        ? existingDetail.messages.findIndex(
            (m) =>
              (m.id.startsWith('local_user_') || m.id.startsWith('local_steer_')) &&
              m.role === 'user' &&
              m.text.trim() === trimmedIncoming,
          )
        : -1;
    const nextMessages =
      optimisticIdx >= 0
        ? existingDetail.messages.map((m, idx) => (idx === optimisticIdx ? msg : m))
        : [...existingDetail.messages, msg];
    sessionDetails = {
      ...sessionDetails,
      [sid]: {
        ...existingDetail,
        updatedAt: Math.max(existingDetail.updatedAt, msg.createdAt || ts),
        messages: nextMessages,
      },
    };
  };

  switch (ev.type) {
    case 'session.updated': {
      const nextStatus = ev.session.status;
      if (nextStatus === 'idle' || nextStatus === 'error' || nextStatus === 'cancelled') {
        clearSessionHeartbeat();
      }
      if (ev.session.sessionKind === 'main') {
        mainSessionId = ev.session.id;
      }
      patchSummary(ev.session);
      if (ev.appendedMessage) {
        appendMessageToDetail(ev.appendedMessage);
      }
      break;
    }

    case 'turn.started': {
      clearSessionHeartbeat();
      const promptText = ev.userMessage?.text || '';
      patchSummary({
        status: 'running',
        pendingQuestion: null,
        ...(promptText && (!baseSummary.title || baseSummary.title === 'New Session')
          ? { title: formatSessionTitlePreview(promptText) }
          : {}),
        ...(promptText ? { lastMessagePreview: promptText.slice(0, 140) } : {}),
      });
      if (ev.userMessage) {
        appendMessageToDetail(ev.userMessage);
      }
      streamingBySession = {
        ...streamingBySession,
        [sid]: {
          sessionId: sid,
          text: '',
          thought: '',
          tools: [],
          startedAt: ts,
          lastError: null,
        },
      };
      // Never hijack the user's current focused Virtual Desktop when a background task starts!
      if (!stageSessionId) {
        stageSessionId = sid;
        stageDismissedUpdatedAt = null;
      }
      lastError = null;
      break;
    }

    case 'text.delta': {
      const chunk = ev.delta;
      if (chunk) {
        const cur = ensureStreamingState(streamingBySession[sid], sid, ts);
        const nextText = cur.text + chunk;
        streamingBySession = {
          ...streamingBySession,
          [sid]: { ...cur, text: nextText },
        };
        if (
          !existingSummary ||
          (existingSummary.status !== 'running' && existingSummary.status !== 'waiting_question')
        ) {
          patchSummary(
            {
              status: 'running',
            },
            { skipDetailClone: true },
          );
        }
      }
      break;
    }

    case 'thought.delta': {
      const chunk = ev.delta;
      if (chunk) {
        const cur = ensureStreamingState(streamingBySession[sid], sid, ts);
        streamingBySession = {
          ...streamingBySession,
          [sid]: { ...cur, thought: cur.thought + chunk },
        };
      }
      break;
    }

    case 'tool.started': {
      const cur = ensureStreamingState(streamingBySession[sid], sid, ts);
      const trace: ManagedToolTrace = ev.tool;
      const filteredTools = cur.tools.filter((t) => t.callId !== trace.callId);
      streamingBySession = {
        ...streamingBySession,
        [sid]: { ...cur, tools: [...filteredTools, trace] },
      };
      patchSummary({ status: 'running' });
      break;
    }

    case 'tool.completed': {
      const cur = ensureStreamingState(streamingBySession[sid], sid, ts);
      const incoming = ev.tool;
      const targetCallId = incoming.callId;
      const nextTools = cur.tools.some((t) => t.callId === targetCallId)
        ? cur.tools.map((t) =>
            t.callId === targetCallId
              ? {
                  ...t,
                  ...incoming,
                  endedAt: incoming.endedAt ?? ts,
                  outputPreview: incoming.outputPreview ?? t.outputPreview,
                  isError: incoming.isError ?? t.isError,
                }
              : t,
          )
        : [...cur.tools, incoming];
      streamingBySession = {
        ...streamingBySession,
        [sid]: { ...cur, tools: nextTools },
      };
      if (heartbeatsBySession[sid]?.phase === 'executing_tool') {
        clearSessionHeartbeat();
      }
      break;
    }

    case 'question.asked': {
      patchSummary({
        status: 'waiting_question',
        pendingQuestion: ev.question,
      });
      if (!stageSessionId) {
        stageSessionId = sid;
        stageDismissedUpdatedAt = null;
      }
      break;
    }

    case 'question.answered': {
      patchSummary({
        status: 'running',
        pendingQuestion: null,
      });
      break;
    }

    case 'steer.accepted': {
      if (ev.text) {
        appendMessageToDetail({
          id: ev.messageId ?? `steer_${nextSeq || ts}`,
          sessionId: sid,
          role: 'user',
          text: ev.text,
          mode: ev.queuedAs ?? 'steer',
          createdAt: ts,
        });
      }
      break;
    }

    case 'turn.completed': {
      const curStream = streamingBySession[sid];
      const finalText = ev.message?.text ?? curStream?.text ?? '';
      const turnUsage = ev.usage ?? ev.message?.usage;
      const turnCostUsd =
        ev.estimatedCostUsd !== undefined
          ? ev.estimatedCostUsd
          : ev.message?.estimatedCostUsd;
      const assistantMsg: ManagedMessage | null = ev.message
        ? {
            ...ev.message,
            ...(turnUsage && !ev.message.usage ? { usage: turnUsage } : {}),
            ...(turnCostUsd !== undefined && ev.message.estimatedCostUsd === undefined
              ? { estimatedCostUsd: turnCostUsd }
              : {}),
          }
        : finalText || (curStream && curStream.tools.length > 0) || turnUsage
          ? {
              id: `asst_${nextSeq || ts}`,
              sessionId: sid,
              role: 'assistant',
              text: finalText,
              thought: curStream?.thought || undefined,
              toolTraces: curStream && curStream.tools.length > 0 ? curStream.tools : undefined,
              ...(turnUsage ? { usage: turnUsage } : {}),
              ...(turnCostUsd !== undefined ? { estimatedCostUsd: turnCostUsd } : {}),
              createdAt: ts,
              stopReason: ev.stopReason,
            }
          : null;
      if (assistantMsg) {
        appendMessageToDetail(assistantMsg);
      }
      const nextStreaming = { ...streamingBySession };
      delete nextStreaming[sid];
      streamingBySession = nextStreaming;
      clearSessionHeartbeat();

      const mergedUsage: ManagedTurnUsage | undefined = turnUsage
        ? {
            inputTokens: (baseSummary.usage?.inputTokens ?? 0) + (turnUsage.inputTokens ?? 0),
            outputTokens: (baseSummary.usage?.outputTokens ?? 0) + (turnUsage.outputTokens ?? 0),
            ...((baseSummary.usage?.cacheReadTokens ?? 0) + (turnUsage.cacheReadTokens ?? 0) > 0
              ? {
                  cacheReadTokens:
                    (baseSummary.usage?.cacheReadTokens ?? 0) + (turnUsage.cacheReadTokens ?? 0),
                }
              : {}),
            ...((baseSummary.usage?.cacheWriteTokens ?? 0) + (turnUsage.cacheWriteTokens ?? 0) > 0
              ? {
                  cacheWriteTokens:
                    (baseSummary.usage?.cacheWriteTokens ?? 0) + (turnUsage.cacheWriteTokens ?? 0),
                }
              : {}),
            ...((baseSummary.usage?.reasoningTokens ?? 0) + (turnUsage.reasoningTokens ?? 0) > 0
              ? {
                  reasoningTokens:
                    (baseSummary.usage?.reasoningTokens ?? 0) + (turnUsage.reasoningTokens ?? 0),
                }
              : {}),
          }
        : undefined;
      const mergedCostUsd =
        typeof turnCostUsd === 'number' && Number.isFinite(turnCostUsd)
          ? Math.round(((baseSummary.estimatedCostUsd ?? 0) + turnCostUsd) * 1_000_000) / 1_000_000
          : undefined;
      const stepsDelta = assistantMsg?.toolTraces
        ? assistantMsg.toolTraces.filter((t) => t.toolName !== 'ask_user_questions').length
        : 0;

      patchSummary({
        status: ev.status ?? 'idle',
        pendingQuestion: null,
        ...(finalText ? { lastMessagePreview: finalText.slice(0, 180) } : {}),
        ...(mergedUsage ? { usage: mergedUsage } : {}),
        ...(mergedCostUsd !== undefined ? { estimatedCostUsd: mergedCostUsd } : {}),
        ...(stepsDelta > 0 ? { stepCount: (baseSummary.stepCount ?? 0) + stepsDelta } : {}),
      });
      stageSessionId = stageSessionId ?? sid;
      break;
    }

    case 'turn.failed': {
      const errMsg = formatManagedTurnFailureMessage(ev.code, ev.error);
      const isCancelled = Boolean(ev.cancelled) || /cancel|abort/i.test(ev.error || '');
      const nextStatus: ManagedSessionStatus = isCancelled ? 'cancelled' : 'error';
      const curStream = streamingBySession[sid];

      const partialUsage = ev.usage;
      const partialCostUsd = ev.estimatedCostUsd;
      const partialAssistantMsg: ManagedMessage | null =
        curStream && (curStream.text || curStream.thought || curStream.tools.length > 0 || partialUsage)
          ? {
              id: `asst_${nextSeq || ts}`,
              sessionId: sid,
              role: 'assistant',
              text: curStream.text,
              thought: curStream.thought || undefined,
              toolTraces: curStream.tools.length > 0 ? curStream.tools : undefined,
              ...(partialUsage ? { usage: partialUsage } : {}),
              ...(partialCostUsd !== undefined ? { estimatedCostUsd: partialCostUsd } : {}),
              createdAt: ts,
              stopReason: isCancelled ? 'cancelled' : 'error',
            }
          : null;
      if (partialAssistantMsg) {
        appendMessageToDetail(partialAssistantMsg);
      }

      const nextStreaming = { ...streamingBySession };
      delete nextStreaming[sid];
      streamingBySession = nextStreaming;
      clearSessionHeartbeat();
      const mergedUsage: ManagedTurnUsage | undefined = partialUsage
        ? {
            inputTokens: (baseSummary.usage?.inputTokens ?? 0) + (partialUsage.inputTokens ?? 0),
            outputTokens: (baseSummary.usage?.outputTokens ?? 0) + (partialUsage.outputTokens ?? 0),
            ...((baseSummary.usage?.cacheReadTokens ?? 0) + (partialUsage.cacheReadTokens ?? 0) > 0
              ? {
                  cacheReadTokens:
                    (baseSummary.usage?.cacheReadTokens ?? 0) + (partialUsage.cacheReadTokens ?? 0),
                }
              : {}),
            ...((baseSummary.usage?.cacheWriteTokens ?? 0) + (partialUsage.cacheWriteTokens ?? 0) > 0
              ? {
                  cacheWriteTokens:
                    (baseSummary.usage?.cacheWriteTokens ?? 0) +
                    (partialUsage.cacheWriteTokens ?? 0),
                }
              : {}),
            ...((baseSummary.usage?.reasoningTokens ?? 0) + (partialUsage.reasoningTokens ?? 0) > 0
              ? {
                  reasoningTokens:
                    (baseSummary.usage?.reasoningTokens ?? 0) + (partialUsage.reasoningTokens ?? 0),
                }
              : {}),
          }
        : undefined;
      const mergedCostUsd =
        typeof partialCostUsd === 'number' && Number.isFinite(partialCostUsd)
          ? Math.round(((baseSummary.estimatedCostUsd ?? 0) + partialCostUsd) * 1_000_000) /
            1_000_000
          : undefined;

      const stepsDelta = partialAssistantMsg?.toolTraces
        ? partialAssistantMsg.toolTraces.filter((t) => t.toolName !== 'ask_user_questions').length
        : 0;

      patchSummary({
        status: nextStatus,
        pendingQuestion: null,
        ...(!isCancelled
          ? { lastMessagePreview: errMsg.slice(0, 180) }
          : partialAssistantMsg?.text
            ? { lastMessagePreview: partialAssistantMsg.text.slice(0, 180) }
            : {}),
        ...(mergedUsage ? { usage: mergedUsage } : {}),
        ...(mergedCostUsd !== undefined ? { estimatedCostUsd: mergedCostUsd } : {}),
        ...(stepsDelta > 0 ? { stepCount: (baseSummary.stepCount ?? 0) + stepsDelta } : {}),
      });
      if (!isCancelled) {
        lastError = errMsg;
      }
      break;
    }

    case 'turn.heartbeat': {
      heartbeatsBySession = {
        ...heartbeatsBySession,
        [sid]: {
          ...(ev.turnId ? { turnId: ev.turnId } : {}),
          phase: ev.phase,
          elapsedMs: ev.elapsedMs,
          ...(ev.activeToolName ? { activeToolName: ev.activeToolName } : {}),
          ...(ev.detail ? { detail: ev.detail } : {}),
          timestamp: ts,
        },
      };
      break;
    }

    case 'sidecar.started': {
      const prevList = sidecarBySession[sid] ?? [];
      const existingIdx = prevList.findIndex(
        (item) =>
          item.queryId === ev.queryId ||
          (item.queryId.startsWith('local_ask_') &&
            item.status === 'streaming' &&
            item.question === ev.question),
      );
      const nextEntry: ManagedSidecarStreamEntry = {
        queryId: ev.queryId,
        sessionId: sid,
        question: ev.question,
        answer: existingIdx >= 0 ? prevList[existingIdx]!.answer : '',
        status: 'streaming',
        timestamp: ts,
      };
      const nextList =
        existingIdx >= 0
          ? prevList.map((item, idx) => (idx === existingIdx ? nextEntry : item))
          : [...prevList.slice(-7), nextEntry];
      sidecarBySession = {
        ...sidecarBySession,
        [sid]: nextList,
      };
      break;
    }

    case 'sidecar.delta': {
      const prevList = sidecarBySession[sid] ?? [];
      const existingIdx = prevList.findIndex((item) => item.queryId === ev.queryId);
      const nextList =
        existingIdx >= 0
          ? prevList.map((item, idx) =>
              idx === existingIdx
                ? { ...item, answer: item.answer + ev.delta, timestamp: ts }
                : item,
            )
          : [
              ...prevList.slice(-7),
              {
                queryId: ev.queryId,
                sessionId: sid,
                question: '',
                answer: ev.delta,
                status: 'streaming' as const,
                timestamp: ts,
              },
            ];
      sidecarBySession = {
        ...sidecarBySession,
        [sid]: nextList,
      };
      break;
    }

    case 'sidecar.completed': {
      const prevList = sidecarBySession[sid] ?? [];
      const existingIdx = prevList.findIndex(
        (item) =>
          item.queryId === ev.queryId ||
          (item.queryId.startsWith('local_ask_') && item.question === ev.question),
      );
      const baseEntry = existingIdx >= 0 ? prevList[existingIdx]! : null;
      const completedEntry: ManagedSidecarStreamEntry = {
        queryId: ev.queryId,
        sessionId: sid,
        question: ev.question || baseEntry?.question || '',
        answer: ev.answer || baseEntry?.answer || '',
        status: 'completed',
        durationMs: ev.durationMs,
        timestamp: ts,
      };
      const nextList =
        existingIdx >= 0
          ? prevList.map((item, idx) => (idx === existingIdx ? completedEntry : item))
          : [...prevList.slice(-7), completedEntry];
      sidecarBySession = {
        ...sidecarBySession,
        [sid]: nextList,
      };
      break;
    }

    case 'sidecar.failed': {
      const prevList = sidecarBySession[sid] ?? [];
      const existingIdx = prevList.findIndex(
        (item) =>
          item.queryId === ev.queryId ||
          (item.queryId.startsWith('local_ask_') && item.status === 'streaming'),
      );
      const baseEntry = existingIdx >= 0 ? prevList[existingIdx]! : null;
      const failedEntry: ManagedSidecarStreamEntry = {
        queryId: ev.queryId,
        sessionId: sid,
        question: baseEntry?.question ?? '',
        answer: baseEntry?.answer ?? '',
        status: 'failed',
        error: ev.error,
        timestamp: ts,
      };
      const nextList =
        existingIdx >= 0
          ? prevList.map((item, idx) => (idx === existingIdx ? failedEntry : item))
          : [...prevList.slice(-7), failedEntry];
      sidecarBySession = {
        ...sidecarBySession,
        [sid]: nextList,
      };
      break;
    }

    case 'queue.updated': {
      if (ev.deletedTaskId) {
        queuedTasks = queuedTasks.filter((t) => t.id !== ev.deletedTaskId);
      } else if (ev.task) {
        queuedTasks = upsertQueuedTaskList(queuedTasks, ev.task);
      }
      break;
    }

    case 'schedule.updated': {
      if (ev.deletedScheduleId) {
        schedules = schedules.filter((s) => s.id !== ev.deletedScheduleId);
      } else if (ev.schedule) {
        schedules = upsertScheduleList(schedules, ev.schedule);
      }
      break;
    }
  }

  return {
    ...snap,
    sessions,
    mainSessionId,
    sessionDetails,
    streamingBySession,
    heartbeatsBySession,
    sidecarBySession,
    queuedTasks,
    schedules,
    activeSession,
    stageSessionId,
    stageDismissedUpdatedAt,
    lastError,
    lastSeq: nextSeq,
  };
}

// ============================================================================
// Shared External Store (Single SSE Stream + Instant Cross-Component Sync)
// ============================================================================

function buildShellSnapshot(snap: ManagedAgentSnapshot): ManagedAgentShellSnapshot {
  const selectedSession =
    (snap.selectedSessionId
      ? snap.sessionDetails[snap.selectedSessionId] ??
        snap.sessions.find((s) => s.id === snap.selectedSessionId)
      : null) ?? null;

  const stageSession =
    (snap.stageSessionId
      ? snap.sessionDetails[snap.stageSessionId] ??
        snap.sessions.find((s) => s.id === snap.stageSessionId)
      : null) ?? null;

  const stageHeartbeat = snap.stageSessionId
    ? snap.heartbeatsBySession[snap.stageSessionId] ?? null
    : null;

  const stageVisible = Boolean(
    stageSession &&
      (stageSession.status === 'running' ||
        stageSession.status === 'waiting_question' ||
        stageSession.status === 'waiting_human' ||
        snap.stageDismissedUpdatedAt === null ||
        stageSession.updatedAt > snap.stageDismissedUpdatedAt),
  );

  return {
    loaded: snap.loaded,
    available: snap.available,
    configured: snap.configured,
    config: snap.config,
    presets: snap.presets,
    discoveredModelsByProvider: snap.discoveredModelsByProvider,
    latencyByProvider: snap.latencyByProvider,
    sessions: snap.sessions,
    mainSessionId: snap.mainSessionId,
    externalDesktops: snap.externalDesktops,
    selectedSessionId: snap.selectedSessionId,
    stageSessionId: snap.stageSessionId,
    stageDismissedUpdatedAt: snap.stageDismissedUpdatedAt,
    activeSession: snap.activeSession,
    sessionDetails: snap.sessionDetails,
    heartbeatsBySession: snap.heartbeatsBySession,
    queuedTasks: snap.queuedTasks,
    schedules: snap.schedules,
    queueBlockedByHumanLock: snap.queueBlockedByHumanLock,
    sending: snap.sending,
    lastError: snap.lastError,
    selectedSession,
    stageSession,
    stageHeartbeat,
    stageVisible,
  };
}

function buildStreamingSnapshot(snap: ManagedAgentSnapshot): ManagedAgentStreamingSnapshot {
  return {
    streamingBySession: snap.streamingBySession,
    sidecarBySession: snap.sidecarBySession,
  };
}

function hasShellSnapshotChanged(
  prev: ManagedAgentSnapshot,
  next: ManagedAgentSnapshot,
): boolean {
  return (
    prev.loaded !== next.loaded ||
    prev.available !== next.available ||
    prev.configured !== next.configured ||
    prev.config !== next.config ||
    prev.presets !== next.presets ||
    prev.discoveredModelsByProvider !== next.discoveredModelsByProvider ||
    prev.latencyByProvider !== next.latencyByProvider ||
    prev.sessions !== next.sessions ||
    prev.mainSessionId !== next.mainSessionId ||
    prev.externalDesktops !== next.externalDesktops ||
    prev.selectedSessionId !== next.selectedSessionId ||
    prev.stageSessionId !== next.stageSessionId ||
    prev.stageDismissedUpdatedAt !== next.stageDismissedUpdatedAt ||
    prev.activeSession !== next.activeSession ||
    prev.sessionDetails !== next.sessionDetails ||
    prev.heartbeatsBySession !== next.heartbeatsBySession ||
    prev.queuedTasks !== next.queuedTasks ||
    prev.schedules !== next.schedules ||
    prev.queueBlockedByHumanLock !== next.queueBlockedByHumanLock ||
    prev.sending !== next.sending ||
    prev.lastError !== next.lastError
  );
}

let snapshot: ManagedAgentSnapshot = INITIAL_SNAPSHOT;
let shellSnapshot: ManagedAgentShellSnapshot = buildShellSnapshot(INITIAL_SNAPSHOT);
let streamingSnapshot: ManagedAgentStreamingSnapshot = buildStreamingSnapshot(INITIAL_SNAPSHOT);
const listeners = new Set<() => void>();
const shellListeners = new Set<() => void>();
const streamingListeners = new Set<() => void>();
let activeLeases = 0;
let sseAbortController: AbortController | null = null;
let activeSseEventBatcher: ManagedSseEventBatcher | null = null;
let sseReconnectTimer: number | null = null;
let sseWatchdogTimer: number | null = null;
let sseReconnectAttempt = 0;
let sseConnected = false;
let lastSseByteAt = 0;
const lastSseEventAtBySession = new Map<string, number>();
const runningTurnPollTimers = new Map<string, number>();
const seqGapSessionIds = new Set<string>();
const inflightSeqResyncIds = new Set<string>();
const hydratedSessionIds = new Set<string>();
const inflightHydrationBySession = new Map<string, Promise<ManagedSessionDetail | null>>();
let viewerTokenUnsub: (() => void) | null = null;
let wakeListenersAttached = false;

export const SSE_STALL_TIMEOUT_MS = 20_000;
export const SSE_WAKE_STALE_MS = 20_000;
export const SSE_RECONNECT_INITIAL_MS = 300;
export const SSE_RECONNECT_MAX_MS = 8_000;
export const RUNNING_TURN_POLL_INITIAL_INTERVAL_MS = 3_000;
export const RUNNING_TURN_POLL_MAX_INTERVAL_MS = 10_000;
export const RUNNING_TURN_POLL_SSE_SILENCE_MS = 6_000;
export const RUNNING_TURN_POLL_TRANSPORT_HEALTHY_MS = 18_000;
const RUNNING_TURN_POLL_MAX_DURATION_MS = 180_000;

export function computeSseReconnectDelayMs(
  attempt: number,
  randomValue = Math.random(),
): number {
  const safeAttempt = Math.max(0, attempt);
  const base = Math.min(SSE_RECONNECT_MAX_MS, SSE_RECONNECT_INITIAL_MS * Math.pow(1.6, safeAttempt));
  const clampedRand = Math.max(0, Math.min(1, randomValue));
  const jitterFactor = 0.85 + clampedRand * 0.3;
  return Math.max(100, Math.round(base * jitterFactor));
}

export function shouldPollRunningTurn(ctx: {
  now: number;
  sseConnected: boolean;
  lastSseByteAt: number;
  lastSessionEventAt: number;
}): boolean {
  if (
    ctx.sseConnected &&
    ctx.lastSseByteAt > 0 &&
    ctx.now - ctx.lastSseByteAt < RUNNING_TURN_POLL_TRANSPORT_HEALTHY_MS
  ) {
    return false;
  }
  if (
    ctx.lastSessionEventAt > 0 &&
    ctx.now - ctx.lastSessionEventAt < RUNNING_TURN_POLL_SSE_SILENCE_MS
  ) {
    return false;
  }
  return true;
}

export function computeNextRunningTurnPollDelayMs(currentDelayMs: number): number {
  return Math.min(RUNNING_TURN_POLL_MAX_INTERVAL_MS, Math.round(currentDelayMs * 1.5));
}

export function shouldRefetchSessionOnTerminalEvent(
  ev: ManagedSessionEvent,
  ctx: { wasHydrated: boolean; hadSeqGap: boolean },
): boolean {
  if (ev.type !== 'turn.completed' && ev.type !== 'turn.failed') {
    return false;
  }
  if (!ctx.wasHydrated || ctx.hadSeqGap) {
    return true;
  }
  if (ev.type === 'turn.completed') {
    const hasMessage = Boolean(ev.message);
    const hasTerminalStatus =
      ev.status === 'idle' || ev.status === 'cancelled' || ev.status === 'error';
    return !(hasMessage || hasTerminalStatus);
  }
  const hasTerminalStatus = Boolean(ev.cancelled) || Boolean(ev.error);
  return !hasTerminalStatus;
}

function stopRunningTurnPoll(sessionId: string): void {
  const timer = runningTurnPollTimers.get(sessionId);
  if (timer !== undefined && typeof window !== 'undefined') {
    window.clearTimeout(timer);
  }
  runningTurnPollTimers.delete(sessionId);
}

function stopAllRunningTurnPolls(): void {
  for (const sid of Array.from(runningTurnPollTimers.keys())) {
    stopRunningTurnPoll(sid);
  }
}

function ensureRunningTurnPoll(sessionId: string, fetchImpl?: typeof fetch): void {
  if (!sessionId || typeof window === 'undefined' || fetchImpl) return;
  if (runningTurnPollTimers.has(sessionId)) return;
  const startedAt = Date.now();
  let delayMs = RUNNING_TURN_POLL_INITIAL_INTERVAL_MS;

  const scheduleNext = (waitMs: number) => {
    const timer = window.setTimeout(() => {
      if (runningTurnPollTimers.get(sessionId) !== timer) return;
      const now = Date.now();
      if (now - startedAt > RUNNING_TURN_POLL_MAX_DURATION_MS) {
        stopRunningTurnPoll(sessionId);
        return;
      }
      const detail = snapshot.sessionDetails[sessionId];
      const summary = snapshot.sessions.find((s) => s.id === sessionId);
      const curStatus = detail?.status ?? summary?.status ?? null;
      if (curStatus !== 'running') {
        stopRunningTurnPoll(sessionId);
        return;
      }
      const lastEvAt = lastSseEventAtBySession.get(sessionId) ?? 0;
      const shouldPoll = shouldPollRunningTurn({
        now,
        sseConnected,
        lastSseByteAt,
        lastSessionEventAt: lastEvAt,
      });
      if (!shouldPoll) {
        delayMs = RUNNING_TURN_POLL_INITIAL_INTERVAL_MS;
        scheduleNext(delayMs);
        return;
      }
      void fetchManagedSessionDetail(sessionId);
      delayMs = computeNextRunningTurnPollDelayMs(delayMs);
      scheduleNext(delayMs);
    }, waitMs);
    runningTurnPollTimers.set(sessionId, timer);
  };

  scheduleNext(delayMs);
}

function emitListeners(target: Set<() => void>): void {
  for (const listener of Array.from(target)) {
    listener();
  }
}

function setSnapshot(updater: (prev: ManagedAgentSnapshot) => ManagedAgentSnapshot): void {
  const prev = snapshot;
  const next = updater(prev);
  if (next === prev) return;
  snapshot = next;

  const shellChanged = hasShellSnapshotChanged(prev, next);
  const streamingChanged =
    prev.streamingBySession !== next.streamingBySession ||
    prev.sidecarBySession !== next.sidecarBySession;

  if (shellChanged) {
    shellSnapshot = buildShellSnapshot(next);
  }
  if (streamingChanged) {
    streamingSnapshot = buildStreamingSnapshot(next);
  }

  emitListeners(listeners);
  if (shellChanged) {
    emitListeners(shellListeners);
  }
  if (streamingChanged) {
    emitListeners(streamingListeners);
  }
}

export function getManagedAgentSnapshot(): ManagedAgentSnapshot {
  return snapshot;
}

export function getManagedAgentShellSnapshot(): ManagedAgentShellSnapshot {
  return shellSnapshot;
}

export function getManagedAgentStreamingSnapshot(): ManagedAgentStreamingSnapshot {
  return streamingSnapshot;
}

export function applyManagedEventsToStoreForTest(events: readonly ManagedSessionEvent[]): void {
  if (events.length === 0) return;
  setSnapshot((prev) => {
    let cur = prev;
    for (const ev of events) {
      cur = applyManagedEventToSnapshot(cur, ev);
    }
    return cur;
  });
}

export function resetManagedAgentStoreForTest(): void {
  stopManagedSseStream();
  stopAllRunningTurnPolls();
  sseConnected = false;
  sseReconnectAttempt = 0;
  lastSseByteAt = 0;
  lastSseEventAtBySession.clear();
  seqGapSessionIds.clear();
  inflightSeqResyncIds.clear();
  hydratedSessionIds.clear();
  inflightHydrationBySession.clear();
  snapshot = INITIAL_SNAPSHOT;
  shellSnapshot = buildShellSnapshot(INITIAL_SNAPSHOT);
  streamingSnapshot = buildStreamingSnapshot(INITIAL_SNAPSHOT);
  emitListeners(listeners);
  emitListeners(shellListeners);
  emitListeners(streamingListeners);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeManagedAgentShell(listener: () => void): () => void {
  shellListeners.add(listener);
  return () => {
    shellListeners.delete(listener);
  };
}

export function subscribeManagedAgentStreaming(listener: () => void): () => void {
  streamingListeners.add(listener);
  return () => {
    streamingListeners.delete(listener);
  };
}

function noopSubscribe(): () => void {
  return () => {};
}

export async function refreshManagedProviders(
  fetchImpl?: typeof fetch,
): Promise<readonly ManagedProviderPreset[]> {
  try {
    const res = await hubFetch('/api/managed/providers', { cache: 'no-store' }, fetchImpl);
    if (!res.ok) return snapshot.presets;
    const data = (await res.json()) as {
      ok?: boolean;
      providers?: ManagedProviderPreset[];
      presets?: ManagedProviderPreset[];
    };
    const list = data.providers ?? data.presets;
    if (Array.isArray(list) && list.length > 0) {
      const merged = mergeProviderPresets(DEFAULT_MANAGED_PROVIDER_PRESETS, list);
      setSnapshot((prev) => ({
        ...prev,
        presets: merged,
      }));
      return merged;
    }
  } catch {
    // Fallback to built-in presets silently
  }
  return snapshot.presets;
}

export function recordDiscoveredManagedModels(
  providerId: ManagedProviderId,
  models?: readonly string[],
  modelInfos?: readonly ManagedModelInfo[],
): readonly ManagedModelInfo[] {
  const merged = mergeProviderModelInfos({
    liveInfos: modelInfos,
    liveIds: models,
    entryInfos: snapshot.discoveredModelsByProvider[providerId],
  });
  if (merged.length > 0) {
    setSnapshot((prev) => ({
      ...prev,
      discoveredModelsByProvider: {
        ...prev.discoveredModelsByProvider,
        [providerId]: merged,
      },
    }));
  }
  return merged;
}

export function recordManagedProviderLatency(
  providerId: ManagedProviderId,
  latencyMs: number,
): void {
  if (!Number.isFinite(latencyMs) || latencyMs <= 0) return;
  const rounded = Math.max(1, Math.round(latencyMs));
  setSnapshot((prev) => ({
    ...prev,
    latencyByProvider: {
      ...prev.latencyByProvider,
      [providerId]: rounded,
    },
  }));
}

export async function fetchManagedProviderModels(
  params: {
    providerId: ManagedProviderId;
    baseUrl?: string;
    apiKey?: string;
    protocol?: ManagedRelayProtocol;
  },
  fetchImpl?: typeof fetch,
): Promise<{ ok: boolean; models: ManagedModelInfo[]; error?: string }> {
  try {
    const isRelay = isCustomRelayProviderId(params.providerId);
    const res = await hubFetch(
      '/api/managed/providers/models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: params.providerId,
          providerId: params.providerId,
          ...(isRelay ? { profileId: params.providerId } : {}),
          ...(params.protocol ? { protocol: params.protocol } : {}),
          ...(params.baseUrl?.trim() ? { baseUrl: params.baseUrl.trim() } : {}),
          ...(params.apiKey?.trim() ? { apiKey: params.apiKey.trim() } : {}),
        }),
      },
      fetchImpl,
    );
    const data = (await res
      .json()
      .catch(() => ({ ok: false }))) as Partial<ManagedProviderModelsResponse>;
    if (!res.ok || data.ok === false) {
      return {
        ok: false,
        models: [...(snapshot.discoveredModelsByProvider[params.providerId] ?? [])],
        error: data.error || `HTTP ${res.status}`,
      };
    }
    const recorded = recordDiscoveredManagedModels(
      params.providerId,
      data.models,
      data.modelInfos,
    );
    return { ok: true, models: [...recorded] };
  } catch (err) {
    return {
      ok: false,
      models: [...(snapshot.discoveredModelsByProvider[params.providerId] ?? [])],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function quickSwitchManagedModel(
  params: {
    providerId?: ManagedProviderId;
    model?: string;
    baseUrl?: string;
    protocol?: ManagedRelayProtocol;
    effortMode?: ManagedEffortMode;
  },
  fetchImpl?: typeof fetch,
): Promise<{ ok: boolean; error?: string }> {
  const nextProvider = params.providerId ?? snapshot.config.activeProvider;
  const isRelay = isCustomRelayProviderId(nextProvider);
  const payload: Record<string, unknown> = {
    activeProvider: nextProvider,
    provider: nextProvider,
    providerId: nextProvider,
    ...(isRelay ? { profileId: nextProvider, activeProfileId: nextProvider } : {}),
    ...(params.model?.trim() ? { model: params.model.trim() } : {}),
    ...(params.baseUrl?.trim() ? { baseUrl: params.baseUrl.trim() } : {}),
    ...(params.protocol ? { protocol: params.protocol } : {}),
    ...(params.effortMode ? { effortMode: params.effortMode } : {}),
    setActive: true,
  };

  setSnapshot((prev) => ({
    ...prev,
    config: {
      ...prev.config,
      activeProvider: nextProvider,
      ...(params.model?.trim() ? { model: params.model.trim() } : {}),
      ...(params.baseUrl?.trim() ? { baseUrl: params.baseUrl.trim() } : {}),
      ...(params.protocol ? { protocol: params.protocol } : {}),
      ...(params.effortMode ? { effortMode: params.effortMode } : {}),
    },
  }));

  try {
    const res = await hubFetch(
      '/api/managed/providers/config',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      fetchImpl,
    );
    const data = (await res.json().catch(() => ({ ok: false }))) as {
      ok?: boolean;
      error?: string;
    };
    if (!res.ok || data.ok === false) {
      await refreshManagedStatus(fetchImpl);
      return { ok: false, error: data.error || `HTTP ${res.status}` };
    }
    await refreshManagedStatus(fetchImpl);
    return { ok: true };
  } catch (err) {
    await refreshManagedStatus(fetchImpl);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function removeManagedProvider(
  providerId: ManagedProviderId,
  opts?: { authKind?: ManagedAuthKind },
  fetchImpl?: typeof fetch,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const isOAuth =
      opts?.authKind === 'oauth' || providerId === 'codex' || providerId === 'grok';
    if (isOAuth) {
      const res = await hubFetch(
        '/api/managed/oauth/logout',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId, provider: providerId }),
        },
        fetchImpl,
      );
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status}` };
      }
      await refreshManagedStatus(fetchImpl);
      return { ok: true };
    }

    let res = await hubFetch(
      `/api/managed/providers/${encodeURIComponent(providerId)}`,
      { method: 'DELETE' },
      fetchImpl,
    );
    if (res.status === 404 && isCustomRelayProviderId(providerId)) {
      res = await hubFetch(
        `/api/managed/providers/profiles/${encodeURIComponent(providerId)}`,
        { method: 'DELETE' },
        fetchImpl,
      );
    }
    if (res.status === 404) {
      res = await hubFetch(
        '/api/managed/providers/config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: providerId,
            providerId,
            clearApiKey: true,
          }),
        },
        fetchImpl,
      );
    }
    const data = (await res.json().catch(() => ({ ok: res.ok }))) as {
      ok?: boolean;
      error?: string;
    };
    if (!res.ok || data.ok === false) {
      return { ok: false, error: data.error || `HTTP ${res.status}` };
    }
    await refreshManagedProviders(fetchImpl);
    await refreshManagedStatus(fetchImpl);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function fetchManagedSessionDetail(
  sessionId: string,
  fetchImpl?: typeof fetch,
): Promise<ManagedSessionDetail | null> {
  if (!sessionId) return null;
  try {
    const res = await hubFetch(
      `/api/managed/sessions/${encodeURIComponent(sessionId)}`,
      { cache: 'no-store' },
      fetchImpl,
    );
    if (res.status === 401) {
      requestMcpViewerTokenRefresh();
      return null;
    }
    if (!res.ok) return null;
    const data = (await res.json()) as
      | { ok?: boolean; session?: ManagedSessionDetail }
      | ManagedSessionDetail;
    const detail =
      'session' in data && data.session
        ? data.session
        : 'id' in data && Array.isArray((data as ManagedSessionDetail).messages)
          ? (data as ManagedSessionDetail)
          : null;
    if (!detail) return null;
    seqGapSessionIds.delete(detail.id);
    hydratedSessionIds.add(detail.id);
    const isStillActive =
      detail.status === 'running' ||
      detail.status === 'waiting_question' ||
      detail.status === 'waiting_human';
    if (!isStillActive) {
      stopRunningTurnPoll(detail.id);
    }
    setSnapshot((prev) => {
      const mergedDetail = mergeServerSessionDetail(prev.sessionDetails[detail.id], detail);
      let nextStreaming = prev.streamingBySession;
      let nextHeartbeats = prev.heartbeatsBySession;
      if (!isStillActive) {
        if (detail.id in nextStreaming) {
          const copy = { ...nextStreaming };
          delete copy[detail.id];
          nextStreaming = copy;
        }
        if (detail.id in nextHeartbeats) {
          const copy = { ...nextHeartbeats };
          delete copy[detail.id];
          nextHeartbeats = copy;
        }
      }
      return {
        ...prev,
        ...(mergedDetail.sessionKind === 'main' ? { mainSessionId: mergedDetail.id } : {}),
        sessions: upsertSessionSummary(prev.sessions, mergedDetail),
        sessionDetails: {
          ...prev.sessionDetails,
          [detail.id]: mergedDetail,
        },
        streamingBySession: nextStreaming,
        heartbeatsBySession: nextHeartbeats,
        activeSession: prev.activeSession?.id === detail.id ? mergedDetail : prev.activeSession,
      };
    });
    return detail;
  } catch {
    return null;
  }
}

export async function ensureManagedSessionHydrated(
  sessionId: string | null,
  opts?: { force?: boolean; fetchImpl?: typeof fetch },
): Promise<ManagedSessionDetail | null> {
  if (!sessionId) return null;
  if (!opts?.force && hydratedSessionIds.has(sessionId)) {
    return snapshot.sessionDetails[sessionId] ?? null;
  }
  const existing = inflightHydrationBySession.get(sessionId);
  if (existing && !opts?.force) {
    return existing;
  }
  const promise = fetchManagedSessionDetail(sessionId, opts?.fetchImpl).finally(() => {
    if (inflightHydrationBySession.get(sessionId) === promise) {
      inflightHydrationBySession.delete(sessionId);
    }
  });
  inflightHydrationBySession.set(sessionId, promise);
  return promise;
}

export async function refreshManagedStatus(fetchImpl?: typeof fetch): Promise<void> {
  try {
    const res = await hubFetch('/api/managed/status', { cache: 'no-store' }, fetchImpl);
    if (res.status === 401) {
      requestMcpViewerTokenRefresh();
      return;
    }
    if (!res.ok) {
      setSnapshot((prev) => ({ ...prev, loaded: true }));
      return;
    }
    const data = (await res.json()) as Partial<ManagedAgentStatusResponse>;
    if (!data || typeof data !== 'object') return;

    const nextConfig: ManagedProviderPublicConfig = {
      ...DEFAULT_MANAGED_PUBLIC_CONFIG,
      ...(data.config ?? {}),
    };
    const recent = Array.isArray(data.recentSessions) ? data.recentSessions : [];
    const active = data.activeSession ?? null;
    let mergedSessions = [...recent];
    if (active) {
      mergedSessions = upsertSessionSummary(mergedSessions, active);
    }
    const configured =
      typeof data.configured === 'boolean'
        ? data.configured
        : isManagedProviderConfigured(nextConfig, snapshot.presets) ||
          listConnectedManagedProviders(nextConfig, snapshot.presets).length > 0;

    const runningOrWaiting =
      (active &&
      (active.status === 'running' ||
        active.status === 'waiting_question' ||
        active.status === 'waiting_human')
        ? active
        : mergedSessions.find(
            (s) =>
              s.status === 'running' ||
              s.status === 'waiting_question' ||
              s.status === 'waiting_human',
          )) ?? null;

    const persistedStageId = readPersistedStageSessionId();
    const restoredStageId =
      runningOrWaiting?.id ??
      (prevStageCandidate(snapshot.stageSessionId, persistedStageId, mergedSessions));

    setSnapshot((prev) => ({
      ...prev,
      loaded: true,
      available: true,
      configured,
      config: nextConfig,
      activeSession: active ?? runningOrWaiting,
      sessions: mergedSessions.length > 0 ? mergedSessions : prev.sessions,
      selectedSessionId:
        prev.selectedSessionId && mergedSessions.some((s) => s.id === prev.selectedSessionId)
          ? prev.selectedSessionId
          : runningOrWaiting?.id ?? active?.id ?? mergedSessions[0]?.id ?? prev.selectedSessionId,
      stageSessionId:
        runningOrWaiting?.id ??
        (prev.stageSessionId && mergedSessions.some((s) => s.id === prev.stageSessionId)
          ? prev.stageSessionId
          : restoredStageId),
    }));

    const targetDetailId = runningOrWaiting?.id ?? restoredStageId ?? active?.id;
    if (targetDetailId) {
      const cachedDetail = snapshot.sessionDetails[targetDetailId];
      const serverSummary = mergedSessions.find((s) => s.id === targetDetailId) ?? null;
      const isStale =
        !cachedDetail ||
        (serverSummary !== null &&
          (serverSummary.updatedAt > cachedDetail.updatedAt ||
            serverSummary.status !== cachedDetail.status));
      if (isStale) {
        void fetchManagedSessionDetail(targetDetailId, fetchImpl);
      }
      if (serverSummary?.status === 'running') {
        ensureRunningTurnPoll(targetDetailId, fetchImpl);
      }
    }
  } catch {
    setSnapshot((prev) => ({ ...prev, loaded: true }));
  }
}

function prevStageCandidate(
  currentId: string | null,
  persistedId: string | null,
  sessions: readonly ManagedSessionSummary[],
): string | null {
  if (currentId && sessions.some((s) => s.id === currentId)) return currentId;
  if (persistedId && sessions.some((s) => s.id === persistedId)) return persistedId;
  return null;
}

export async function selectManagedSession(
  id: string | null,
  opts?: { openOnStage?: boolean; fetchImpl?: typeof fetch },
): Promise<ManagedSessionDetail | null> {
  if (!id) {
    setSnapshot((prev) => ({
      ...prev,
      selectedSessionId: null,
    }));
    return null;
  }
  setSnapshot((prev) => ({
    ...prev,
    selectedSessionId: id,
    ...(opts?.openOnStage ? { stageSessionId: id, stageDismissedUpdatedAt: null } : {}),
  }));
  return fetchManagedSessionDetail(id, opts?.fetchImpl);
}

export async function createManagedSession(
  title?: string,
  fetchImpl?: typeof fetch,
): Promise<ManagedSessionSummary | null> {
  try {
    const res = await hubFetch(
      '/api/managed/sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(title?.trim() ? { title: title.trim() } : {}),
      },
      fetchImpl,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ok?: boolean;
      session?: ManagedSessionDetail | ManagedSessionSummary;
    };
    const created = data.session ?? null;
    if (!created) return null;
    const detail: ManagedSessionDetail = {
      ...created,
      messages: 'messages' in created && Array.isArray(created.messages) ? created.messages : [],
    };
    setSnapshot((prev) => ({
      ...prev,
      sessions: upsertSessionSummary(prev.sessions, created),
      selectedSessionId: created.id,
      stageSessionId: created.id,
      stageDismissedUpdatedAt: null,
      activeSession: created,
      sessionDetails: {
        ...prev.sessionDetails,
        [created.id]: detail,
      },
    }));
    return created;
  } catch {
    return null;
  }
}

export async function renameManagedSession(
  id: string,
  rawTitle: string,
  fetchImpl?: typeof fetch,
): Promise<ManagedSessionSummary | null> {
  const title = rawTitle.replace(/\s+/g, ' ').trim();
  if (!id || !title) return null;
  try {
    const res = await hubFetch(
      `/api/managed/sessions/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      },
      fetchImpl,
    );
    if (res.status === 401) {
      requestMcpViewerTokenRefresh();
      return null;
    }
    if (!res.ok) return null;
    const data = (await res.json().catch(() => ({ ok: true }))) as
      | { ok?: boolean; session?: ManagedSessionSummary | ManagedSessionDetail }
      | ManagedSessionSummary;
    if ('ok' in data && data.ok === false) return null;

    const serverSession =
      'session' in data && data.session
        ? data.session
        : 'id' in data && typeof data.id === 'string'
          ? (data as ManagedSessionSummary)
          : null;

    let resolved: ManagedSessionSummary | null = serverSession
      ? { ...serverSession, title: serverSession.title?.trim() || title }
      : null;

    setSnapshot((prev) => {
      const existing =
        prev.sessions.find((s) => s.id === id) ??
        (prev.activeSession?.id === id ? prev.activeSession : null);
      const updated: ManagedSessionSummary | null = resolved
        ? existing
          ? { ...existing, ...resolved }
          : resolved
        : existing
          ? { ...existing, title }
          : null;
      if (!updated) return prev;
      resolved = updated;
      const existingDetail = prev.sessionDetails[id];
      return {
        ...prev,
        sessions: upsertSessionSummary(prev.sessions, updated),
        activeSession: prev.activeSession?.id === id ? updated : prev.activeSession,
        sessionDetails: existingDetail
          ? {
              ...prev.sessionDetails,
              [id]: {
                ...existingDetail,
                ...updated,
                messages: existingDetail.messages,
              },
            }
          : prev.sessionDetails,
      };
    });

    return resolved;
  } catch {
    return null;
  }
}

async function updateManagedSessionBudget(
  id: string,
  budget: ManagedSessionBudget | null,
  fetchImpl?: typeof fetch,
): Promise<ManagedSessionSummary | null> {
  if (!id) return null;
  try {
    const res = await hubFetch(
      `/api/managed/sessions/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ budget }),
      },
      fetchImpl,
    );
    if (res.status === 401) {
      requestMcpViewerTokenRefresh();
      return null;
    }
    if (!res.ok) return null;
    const data = (await res.json().catch(() => ({ ok: true }))) as
      | { ok?: boolean; session?: ManagedSessionSummary | ManagedSessionDetail }
      | ManagedSessionSummary;
    if ('ok' in data && data.ok === false) return null;

    const serverSession =
      'session' in data && data.session
        ? data.session
        : 'id' in data && typeof data.id === 'string'
          ? (data as ManagedSessionSummary)
          : null;

    let resolved: ManagedSessionSummary | null = serverSession;

    setSnapshot((prev) => {
      const existing =
        prev.sessions.find((s) => s.id === id) ??
        (prev.activeSession?.id === id ? prev.activeSession : null);
      const updated: ManagedSessionSummary | null = serverSession
        ? existing
          ? { ...existing, ...serverSession, budget: serverSession.budget }
          : serverSession
        : existing
          ? { ...existing, budget: budget ?? undefined }
          : null;
      if (!updated) return prev;
      resolved = updated;
      const existingDetail = prev.sessionDetails[id];
      return {
        ...prev,
        sessions: upsertSessionSummary(prev.sessions, updated),
        activeSession: prev.activeSession?.id === id ? updated : prev.activeSession,
        sessionDetails: existingDetail
          ? {
              ...prev.sessionDetails,
              [id]: {
                ...existingDetail,
                ...updated,
                budget: updated.budget,
                messages: existingDetail.messages,
              },
            }
          : prev.sessionDetails,
      };
    });

    return resolved;
  } catch {
    return null;
  }
}

export async function deleteManagedSession(
  id: string,
  fetchImpl?: typeof fetch,
): Promise<boolean> {
  if (!id) return false;
  try {
    const res = await hubFetch(
      `/api/managed/sessions/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
      fetchImpl,
    );
    if (!res.ok) return false;
    hydratedSessionIds.delete(id);
    setSnapshot((prev) => {
      const remaining = prev.sessions.filter((s) => s.id !== id);
      const nextDetails = { ...prev.sessionDetails };
      delete nextDetails[id];
      const nextStreaming = { ...prev.streamingBySession };
      delete nextStreaming[id];
      const nextHeartbeats = { ...prev.heartbeatsBySession };
      delete nextHeartbeats[id];
      const nextSidecar = { ...prev.sidecarBySession };
      delete nextSidecar[id];
      return {
        ...prev,
        sessions: remaining,
        sessionDetails: nextDetails,
        streamingBySession: nextStreaming,
        heartbeatsBySession: nextHeartbeats,
        sidecarBySession: nextSidecar,
        selectedSessionId:
          prev.selectedSessionId === id ? (remaining[0]?.id ?? null) : prev.selectedSessionId,
        stageSessionId: prev.stageSessionId === id ? null : prev.stageSessionId,
        activeSession: prev.activeSession?.id === id ? (remaining[0] ?? null) : prev.activeSession,
      };
    });
    return true;
  } catch {
    return false;
  }
}

export interface ManagedPromptImageAttachment {
  mimeType: string;
  data: string;
}

export async function askManagedSession(
  rawText: string,
  opts?: {
    sessionId?: string | null;
    forceNewSession?: boolean;
    images?: readonly ManagedPromptImageAttachment[];
    includeStageFrame?: boolean;
    fetchImpl?: typeof fetch;
  },
): Promise<ManagedSidecarStreamEntry | null> {
  const text = rawText.trim();
  const images = opts?.images && opts.images.length > 0 ? opts.images : undefined;
  if (!text && !images) return null;
  const fetchImpl = opts?.fetchImpl;

  let targetId = opts?.forceNewSession
    ? null
    : (opts?.sessionId ??
      snapshot.stageSessionId ??
      snapshot.activeSession?.id ??
      snapshot.selectedSessionId);

  const now = Date.now();
  const localQueryId = `local_ask_${now}`;
  const isNewSession = !targetId;
  const optimisticSessionId = isNewSession ? `local_ask_sess_${now}` : targetId!;
  const optimisticEntry: ManagedSidecarStreamEntry = {
    queryId: localQueryId,
    sessionId: optimisticSessionId,
    question: text,
    answer: '',
    status: 'streaming',
    timestamp: now,
  };

  setSnapshot((prev) => {
    const prevList = prev.sidecarBySession[optimisticSessionId] ?? [];
    if (!isNewSession) {
      writePersistedStageSessionId(optimisticSessionId);
    }
    return {
      ...prev,
      selectedSessionId: optimisticSessionId,
      stageSessionId: optimisticSessionId,
      stageDismissedUpdatedAt: null,
      sidecarBySession: {
        ...prev.sidecarBySession,
        [optimisticSessionId]: [...prevList.slice(-7), optimisticEntry],
      },
    };
  });

  const applyAskPayload = (
    resolvedSessionId: string,
    payload: {
      ok?: boolean;
      error?: string;
      queryId?: string;
      question?: string;
      answer?: string;
      durationMs?: number;
      session?: ManagedSessionDetail | ManagedSessionSummary;
    },
    resOk: boolean,
    status: number,
  ): ManagedSidecarStreamEntry | null => {
    if (!resOk || payload.ok === false) {
      const errText = payload.error || `HTTP ${status}`;
      setSnapshot((prev) => {
        const prevList = prev.sidecarBySession[resolvedSessionId] ?? [];
        const targetQueryId = payload.queryId || localQueryId;
        const idx = prevList.findIndex(
          (item) => item.queryId === targetQueryId || item.queryId === localQueryId,
        );
        const failedEntry: ManagedSidecarStreamEntry = {
          queryId: targetQueryId,
          sessionId: resolvedSessionId,
          question: payload.question || text,
          answer: idx >= 0 ? prevList[idx]!.answer : '',
          status: 'failed',
          error: errText,
          timestamp: Date.now(),
        };
        return {
          ...prev,
          sidecarBySession: {
            ...prev.sidecarBySession,
            [resolvedSessionId]:
              idx >= 0
                ? prevList.map((item, i) => (i === idx ? failedEntry : item))
                : [...prevList.slice(-7), failedEntry],
          },
        };
      });
      return null;
    }

    const finalQueryId = payload.queryId || localQueryId;
    const finalEntry: ManagedSidecarStreamEntry = {
      queryId: finalQueryId,
      sessionId: resolvedSessionId,
      question: payload.question || text,
      answer: payload.answer ?? '',
      status: 'completed',
      ...(typeof payload.durationMs === 'number' ? { durationMs: payload.durationMs } : {}),
      timestamp: Date.now(),
    };

    setSnapshot((prev) => {
      const prevList = prev.sidecarBySession[resolvedSessionId] ?? [];
      const matchingIndices: number[] = [];
      prevList.forEach((item, idx) => {
        if (item.queryId === finalQueryId || item.queryId === localQueryId) {
          matchingIndices.push(idx);
        }
      });
      let nextList: ManagedSidecarStreamEntry[];
      if (matchingIndices.length === 0) {
        nextList = [...prevList.slice(-7), finalEntry];
      } else {
        const primaryIdx = matchingIndices[0]!;
        const existingAnswer = prevList[primaryIdx]!.answer;
        const merged: ManagedSidecarStreamEntry = {
          ...finalEntry,
          answer: finalEntry.answer || existingAnswer,
        };
        nextList = prevList
          .map((item, idx) => (idx === primaryIdx ? merged : item))
          .filter((_, idx) => idx === primaryIdx || !matchingIndices.includes(idx));
      }
      return {
        ...prev,
        sidecarBySession: {
          ...prev.sidecarBySession,
          [resolvedSessionId]: nextList,
        },
      };
    });

    return finalEntry;
  };

  try {
    if (isNewSession) {
      const createRes = await hubFetch(
        '/api/managed/sessions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ask: {
              text,
              ...(images ? { images } : {}),
              ...(opts?.includeStageFrame !== undefined
                ? { includeStageFrame: opts.includeStageFrame }
                : {}),
            },
          }),
        },
        fetchImpl,
      );

      const createPayload = (await createRes.json().catch(() => ({}))) as {
        ok?: boolean;
        accepted?: boolean;
        error?: string;
        queryId?: string;
        question?: string;
        answer?: string;
        durationMs?: number;
        session?: ManagedSessionDetail | ManagedSessionSummary;
      };

      const created = createPayload.session ?? null;
      if (!createRes.ok || createPayload.ok === false || !created) {
        applyAskPayload(optimisticSessionId, createPayload, false, createRes.status);
        return null;
      }

      const realId = created.id;
      targetId = realId;
      const detail: ManagedSessionDetail = {
        ...created,
        messages: 'messages' in created && Array.isArray(created.messages) ? created.messages : [],
      };

      setSnapshot((prev) => {
        const nextSidecar = { ...prev.sidecarBySession };
        const optimisticList = (nextSidecar[optimisticSessionId] ?? []).map((item) => ({
          ...item,
          sessionId: realId,
        }));
        delete nextSidecar[optimisticSessionId];
        const existingRealList = nextSidecar[realId] ?? [];
        nextSidecar[realId] =
          existingRealList.length > 0 ? existingRealList : optimisticList;

        writePersistedStageSessionId(realId);
        return {
          ...prev,
          sessions: upsertSessionSummary(prev.sessions, created),
          selectedSessionId: realId,
          stageSessionId: realId,
          stageDismissedUpdatedAt: null,
          activeSession: created,
          sessionDetails: {
            ...prev.sessionDetails,
            [realId]: prev.sessionDetails[realId] ?? detail,
          },
          sidecarBySession: nextSidecar,
        };
      });

      const handledInline =
        createPayload.accepted === true ||
        typeof createPayload.answer === 'string' ||
        typeof createPayload.queryId === 'string';
      if (handledInline) {
        return applyAskPayload(realId, createPayload, createRes.ok, createRes.status);
      }
    }

    const res = await hubFetch(
      `/api/managed/sessions/${encodeURIComponent(targetId!)}/ask`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          ...(images ? { images } : {}),
          ...(opts?.includeStageFrame !== undefined
            ? { includeStageFrame: opts.includeStageFrame }
            : {}),
        }),
      },
      fetchImpl,
    );

    const payload = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      queryId?: string;
      question?: string;
      answer?: string;
      durationMs?: number;
    };

    return applyAskPayload(targetId!, payload, res.ok, res.status);
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    const errTargetId = targetId ?? optimisticSessionId;
    setSnapshot((prev) => {
      const prevList = prev.sidecarBySession[errTargetId] ?? [];
      const idx = prevList.findIndex((item) => item.queryId === localQueryId);
      const failedEntry: ManagedSidecarStreamEntry = {
        queryId: localQueryId,
        sessionId: errTargetId,
        question: text,
        answer: idx >= 0 ? prevList[idx]!.answer : '',
        status: 'failed',
        error: errText,
        timestamp: Date.now(),
      };
      return {
        ...prev,
        sidecarBySession: {
          ...prev.sidecarBySession,
          [errTargetId]:
            idx >= 0
              ? prevList.map((item, i) => (i === idx ? failedEntry : item))
              : [...prevList.slice(-7), failedEntry],
        },
      };
    });
    return null;
  }
}

export function dismissManagedSidecar(
  queryId?: string,
  sessionId?: string | null,
): void {
  const targetId =
    sessionId ??
    snapshot.stageSessionId ??
    snapshot.activeSession?.id ??
    snapshot.selectedSessionId;
  if (!targetId) return;
  setSnapshot((prev) => {
    const prevList = prev.sidecarBySession[targetId];
    if (!prevList || prevList.length === 0) return prev;
    if (!queryId) {
      const nextMap = { ...prev.sidecarBySession };
      delete nextMap[targetId];
      return { ...prev, sidecarBySession: nextMap };
    }
    const filtered = prevList.filter((item) => item.queryId !== queryId);
    if (filtered.length === prevList.length) return prev;
    return {
      ...prev,
      sidecarBySession: {
        ...prev.sidecarBySession,
        [targetId]: filtered,
      },
    };
  });
}

export function mergeServerSessionDetail(
  prevDetail: ManagedSessionDetail | undefined,
  serverDetail: ManagedSessionDetail,
): ManagedSessionDetail {
  if (!prevDetail) return serverDetail;
  const serverIds = new Set(serverDetail.messages.map((m) => m.id));
  const extraNonLocal = prevDetail.messages.filter(
    (m) => !m.id.startsWith('local_') && !serverIds.has(m.id),
  );
  // Preserve any in-flight optimistic user message if the server snapshot hasn't recorded it yet
  const pendingLocal = prevDetail.messages.filter(
    (m) =>
      (m.id.startsWith('local_user_') || m.id.startsWith('local_steer_')) &&
      m.role === 'user' &&
      !serverDetail.messages.some(
        (sm) => sm.role === 'user' && sm.text.trim() === m.text.trim(),
      ),
  );
  const mergedMessages =
    extraNonLocal.length > 0 || pendingLocal.length > 0
      ? [...serverDetail.messages, ...extraNonLocal, ...pendingLocal].sort(
          (a, b) => (a.createdAt || 0) - (b.createdAt || 0),
        )
      : serverDetail.messages;
  const prevIsTerminal =
    prevDetail.status === 'idle' ||
    prevDetail.status === 'error' ||
    prevDetail.status === 'cancelled';
  const keepPrevTerminal =
    prevIsTerminal &&
    serverDetail.status === 'running' &&
    prevDetail.updatedAt >= serverDetail.updatedAt &&
    extraNonLocal.length > 0;
  return {
    ...serverDetail,
    ...(keepPrevTerminal ? { status: prevDetail.status, updatedAt: prevDetail.updatedAt } : {}),
    updatedAt: Math.max(serverDetail.updatedAt || 0, prevDetail.updatedAt || 0),
    messages: mergedMessages,
  };
}

export async function sendManagedPrompt(
  rawText: string,
  mode: ManagedInputMode = 'auto',
  opts?: {
    sessionId?: string | null;
    forceNewSession?: boolean;
    images?: readonly ManagedPromptImageAttachment[];
    fetchImpl?: typeof fetch;
  },
): Promise<ManagedSessionDetail | null> {
  if (mode === 'ask') {
    await askManagedSession(rawText, {
      sessionId: opts?.sessionId,
      forceNewSession: opts?.forceNewSession,
      images: opts?.images,
      fetchImpl: opts?.fetchImpl,
    });
    const resolvedId =
      opts?.sessionId ??
      snapshot.stageSessionId ??
      snapshot.activeSession?.id ??
      snapshot.selectedSessionId;
    return resolvedId ? (snapshot.sessionDetails[resolvedId] ?? null) : null;
  }
  const text = rawText.trim();
  const images = opts?.images && opts.images.length > 0 ? opts.images : undefined;
  if (!text && !images) return null;
  const fetchImpl = opts?.fetchImpl;

  setSnapshot((prev) => ({ ...prev, sending: true, lastError: null }));
  let targetId: string | null = null;
  let optimisticSessionId: string | null = null;
  const rollbackOptimisticRun = (errText: string) => {
    setSnapshot((prev) => {
      if (optimisticSessionId && (!targetId || targetId === optimisticSessionId)) {
        const nextStreaming = { ...prev.streamingBySession };
        delete nextStreaming[optimisticSessionId];
        const nextDetails = { ...prev.sessionDetails };
        delete nextDetails[optimisticSessionId];
        const remaining = prev.sessions.filter((s) => s.id !== optimisticSessionId);
        return {
          ...prev,
          sending: false,
          lastError: errText,
          streamingBySession: nextStreaming,
          sessions: remaining,
          sessionDetails: nextDetails,
          selectedSessionId:
            prev.selectedSessionId === optimisticSessionId
              ? (remaining[0]?.id ?? null)
              : prev.selectedSessionId,
          stageSessionId:
            prev.stageSessionId === optimisticSessionId ? null : prev.stageSessionId,
          activeSession:
            prev.activeSession?.id === optimisticSessionId
              ? (remaining[0] ?? null)
              : prev.activeSession,
        };
      }
      if (!targetId) {
        return {
          ...prev,
          sending: false,
          lastError: errText,
        };
      }
      const nextStreaming = { ...prev.streamingBySession };
      delete nextStreaming[targetId];
      const summary = prev.sessions.find((s) => s.id === targetId);
      const nextSummary = summary
        ? { ...summary, status: 'error' as const, updatedAt: Date.now() }
        : null;
      const existingDetail = prev.sessionDetails[targetId];
      const nextSessionDetails = existingDetail
        ? {
            ...prev.sessionDetails,
            [targetId]: {
              ...existingDetail,
              status: 'error' as const,
              updatedAt: nextSummary?.updatedAt ?? Date.now(),
            },
          }
        : prev.sessionDetails;
      return {
        ...prev,
        sending: false,
        lastError: errText,
        streamingBySession: nextStreaming,
        sessions: nextSummary ? upsertSessionSummary(prev.sessions, nextSummary) : prev.sessions,
        activeSession:
          prev.activeSession?.id === targetId && nextSummary
            ? nextSummary
            : prev.activeSession,
        sessionDetails: nextSessionDetails,
      };
    });
  };
  try {
    targetId = opts?.forceNewSession
      ? null
      : (opts?.sessionId ?? snapshot.stageSessionId ?? snapshot.selectedSessionId);

    const isCreatingNewSession = !targetId;
    const now = Date.now();
    const activeOptimisticId = isCreatingNewSession ? `local_sess_${now}` : targetId!;
    if (isCreatingNewSession) {
      optimisticSessionId = activeOptimisticId;
    }

    const optimisticTitle = formatSessionTitlePreview(text);
    const optimisticUserMsg: ManagedMessage = {
      id: `local_user_${now}`,
      sessionId: activeOptimisticId,
      role: 'user',
      text,
      mode: mode === 'steer' ? 'steer' : mode === 'followup' ? 'followup' : 'prompt',
      createdAt: now,
    };

    setSnapshot((prev) => {
      const existingSummary = prev.sessions.find((s) => s.id === activeOptimisticId);
      const nextSummary: ManagedSessionSummary = existingSummary
        ? {
            ...existingSummary,
            title:
              existingSummary.title && existingSummary.title !== 'New Session'
                ? existingSummary.title
                : optimisticTitle,
            status: 'running',
            lastMessagePreview: text.slice(0, 140),
            updatedAt: now,
          }
        : {
            id: activeOptimisticId,
            agentId: 'default-operator',
            title: optimisticTitle,
            status: 'running',
            provider: prev.config.activeProvider,
            model: prev.config.model,
            lastMessagePreview: text.slice(0, 140),
            createdAt: now,
            updatedAt: now,
          };
      const existingDetail = prev.sessionDetails[activeOptimisticId];
      const nextDetail: ManagedSessionDetail = existingDetail
        ? {
            ...existingDetail,
            ...nextSummary,
            messages: [...existingDetail.messages, optimisticUserMsg],
          }
        : {
            ...nextSummary,
            messages: [optimisticUserMsg],
          };

      if (!isCreatingNewSession) {
        writePersistedStageSessionId(activeOptimisticId);
      }
      return {
        ...prev,
        selectedSessionId: activeOptimisticId,
        stageSessionId: activeOptimisticId,
        stageDismissedUpdatedAt: null,
        activeSession: nextSummary,
        sessions: upsertSessionSummary(prev.sessions, nextSummary),
        sessionDetails: {
          ...prev.sessionDetails,
          [activeOptimisticId]: nextDetail,
        },
        streamingBySession:
          mode === 'followup' && prev.streamingBySession[activeOptimisticId]
            ? prev.streamingBySession
            : {
                ...prev.streamingBySession,
                [activeOptimisticId]: prev.streamingBySession[activeOptimisticId] ?? {
                  sessionId: activeOptimisticId,
                  text: '',
                  thought: '',
                  tools: [],
                  startedAt: now,
                  lastError: null,
                },
              },
      };
    });

    if (
      activeLeases > 0 &&
      !fetchImpl &&
      typeof window !== 'undefined' &&
      (!sseAbortController || (lastSseByteAt > 0 && Date.now() - lastSseByteAt > SSE_WAKE_STALE_MS))
    ) {
      stopManagedSseStream();
      sseReconnectAttempt = 0;
      startManagedSseStream();
    }

    if (isCreatingNewSession) {
      const createRes = await hubFetch(
        '/api/managed/sessions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: {
              text,
              mode,
              ...(images ? { images } : {}),
            },
          }),
        },
        fetchImpl,
      );

      const createPayload = (await createRes.json().catch(() => ({}))) as {
        ok?: boolean;
        accepted?: boolean;
        mode?: string;
        queued?: boolean;
        task?: ManagedQueuedTask;
        error?: string;
        session?: ManagedSessionDetail | ManagedSessionSummary;
      };

      if (!createRes.ok || createPayload.ok === false || !createPayload.session) {
        const errText = createPayload.error || (createRes.ok ? 'Unable to create session' : `HTTP ${createRes.status}`);
        rollbackOptimisticRun(errText);
        return null;
      }

      const created = createPayload.session;
      const realId = created.id;
      targetId = realId;
      const isCreateQueued = createPayload.mode === 'queued' || createPayload.queued === true;
      const hasInlineMessages = 'messages' in created && Array.isArray(created.messages);

      let resolvedDetail: ManagedSessionDetail | null = null;
      setSnapshot((prev) => {
        const nextSessions = upsertSessionSummary(
          prev.sessions.filter((s) => s.id !== activeOptimisticId),
          created,
        );
        const nextDetails = { ...prev.sessionDetails };
        const prevOptimisticDetail = nextDetails[activeOptimisticId];
        delete nextDetails[activeOptimisticId];

        const existingRealDetail = nextDetails[realId];
        if (hasInlineMessages) {
          resolvedDetail = isCreateQueued
            ? (created as ManagedSessionDetail)
            : mergeServerSessionDetail(existingRealDetail, created as ManagedSessionDetail);
        } else {
          const carriedMessages = isCreateQueued
            ? (existingRealDetail?.messages ?? [])
            : existingRealDetail?.messages ??
              (prevOptimisticDetail?.messages ?? [optimisticUserMsg]).map((m) => ({
                ...m,
                sessionId: realId,
              }));
          resolvedDetail = {
            ...created,
            messages: carriedMessages,
          };
        }
        nextDetails[realId] = resolvedDetail;

        const nextStreaming = { ...prev.streamingBySession };
        const optimisticStream = nextStreaming[activeOptimisticId];
        delete nextStreaming[activeOptimisticId];
        if (
          !isCreateQueued &&
          !nextStreaming[realId] &&
          optimisticStream &&
          resolvedDetail.status === 'running'
        ) {
          nextStreaming[realId] = { ...optimisticStream, sessionId: realId };
        }

        writePersistedStageSessionId(realId);
        return {
          ...prev,
          sending: createPayload.accepted === true ? false : prev.sending,
          selectedSessionId: realId,
          stageSessionId: realId,
          stageDismissedUpdatedAt: null,
          activeSession: resolvedDetail,
          sessions: nextSessions,
          sessionDetails: nextDetails,
          streamingBySession: nextStreaming,
          queuedTasks: createPayload.task
            ? upsertQueuedTaskList(prev.queuedTasks, createPayload.task)
            : prev.queuedTasks,
        };
      });
      optimisticSessionId = null;

      if (createPayload.accepted === true) {
        if (isCreateQueued && !createPayload.task) {
          void refreshManagedQueue(fetchImpl);
        }
        if (hasInlineMessages && resolvedDetail) {
          if ((resolvedDetail as ManagedSessionDetail).status === 'running') {
            ensureRunningTurnPoll(realId, fetchImpl);
          }
          return resolvedDetail;
        }
        const fetched = await fetchManagedSessionDetail(realId, fetchImpl);
        if (!isCreateQueued && (!fetched || fetched.status === 'running')) {
          ensureRunningTurnPoll(realId, fetchImpl);
        }
        return fetched;
      }
    }

    const res = await hubFetch(
      `/api/managed/sessions/${encodeURIComponent(targetId!)}/prompt`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          mode,
          ...(images ? { images } : {}),
        }),
      },
      fetchImpl,
    );

    const payload = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      mode?: string;
      queued?: boolean;
      task?: ManagedQueuedTask;
      error?: string;
      session?: ManagedSessionDetail;
    };

    if (!res.ok || payload.ok === false) {
      const errText = payload.error || `HTTP ${res.status}`;
      rollbackOptimisticRun(errText);
      return null;
    }

    const isPromptQueued = payload.mode === 'queued' || payload.queued === true;
    if (isPromptQueued && !payload.task) {
      void refreshManagedQueue(fetchImpl);
    }

    if (payload.session && Array.isArray(payload.session.messages)) {
      let mergedDetail: ManagedSessionDetail = payload.session;
      setSnapshot((prev) => {
        if (isPromptQueued) {
          const prevDetail = prev.sessionDetails[payload.session!.id];
          const strippedPrev = prevDetail
            ? {
                ...prevDetail,
                messages: prevDetail.messages.filter((m) => m.id !== optimisticUserMsg.id),
              }
            : undefined;
          mergedDetail = mergeServerSessionDetail(strippedPrev, payload.session!);
        } else {
          mergedDetail = mergeServerSessionDetail(
            prev.sessionDetails[payload.session!.id],
            payload.session!,
          );
        }
        const nextStreaming = { ...prev.streamingBySession };
        if (isPromptQueued && mergedDetail.status !== 'running') {
          delete nextStreaming[mergedDetail.id];
        }
        return {
          ...prev,
          sending: false,
          sessions: upsertSessionSummary(prev.sessions, mergedDetail),
          activeSession: mergedDetail,
          sessionDetails: {
            ...prev.sessionDetails,
            [mergedDetail.id]: mergedDetail,
          },
          streamingBySession: nextStreaming,
          queuedTasks: payload.task
            ? upsertQueuedTaskList(prev.queuedTasks, payload.task)
            : prev.queuedTasks,
        };
      });
      if (!isPromptQueued && mergedDetail.status === 'running') {
        ensureRunningTurnPoll(mergedDetail.id, fetchImpl);
      }
      return mergedDetail;
    }

    setSnapshot((prev) => {
      const nextStreaming = { ...prev.streamingBySession };
      if (isPromptQueued && targetId) {
        delete nextStreaming[targetId];
      }
      const prevDetail = targetId ? prev.sessionDetails[targetId] : undefined;
      const nextDetails =
        isPromptQueued && targetId && prevDetail
          ? {
              ...prev.sessionDetails,
              [targetId]: {
                ...prevDetail,
                messages: prevDetail.messages.filter((m) => m.id !== optimisticUserMsg.id),
              },
            }
          : prev.sessionDetails;
      return {
        ...prev,
        sending: false,
        sessionDetails: nextDetails,
        streamingBySession: nextStreaming,
        queuedTasks: payload.task
          ? upsertQueuedTaskList(prev.queuedTasks, payload.task)
          : prev.queuedTasks,
      };
    });
    const fetched = await fetchManagedSessionDetail(targetId!, fetchImpl);
    if (!isPromptQueued && (!fetched || fetched.status === 'running')) {
      ensureRunningTurnPoll(targetId!, fetchImpl);
    }
    return fetched;
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    rollbackOptimisticRun(errText);
    return null;
  }
}

export async function steerManagedSession(
  rawText: string,
  opts?: { sessionId?: string | null; fetchImpl?: typeof fetch },
): Promise<boolean> {
  const text = rawText.trim();
  const targetId =
    opts?.sessionId ??
    snapshot.stageSessionId ??
    snapshot.activeSession?.id ??
    snapshot.selectedSessionId;
  if (!text || !targetId) return false;

  try {
    const res = await hubFetch(
      `/api/managed/sessions/${encodeURIComponent(targetId)}/steer`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      },
      opts?.fetchImpl,
    );
    if (!res.ok) return false;
    const now = Date.now();
    setSnapshot((prev) => {
      const existingDetail = prev.sessionDetails[targetId];
      if (!existingDetail) return prev;
      return {
        ...prev,
        sessionDetails: {
          ...prev.sessionDetails,
          [targetId]: {
            ...existingDetail,
            updatedAt: now,
            messages: [
              ...existingDetail.messages,
              {
                id: `local_steer_${now}`,
                sessionId: targetId,
                role: 'user',
                text,
                mode: 'steer',
                createdAt: now,
              },
            ],
          },
        },
      };
    });
    return true;
  } catch {
    return false;
  }
}

export async function cancelManagedSession(
  opts?: { sessionId?: string | null; fetchImpl?: typeof fetch },
): Promise<boolean> {
  const targetId =
    opts?.sessionId ??
    snapshot.stageSessionId ??
    snapshot.activeSession?.id ??
    snapshot.selectedSessionId;
  if (!targetId) return false;

  try {
    const res = await hubFetch(
      `/api/managed/sessions/${encodeURIComponent(targetId)}/cancel`,
      { method: 'POST' },
      opts?.fetchImpl,
    );
    if (!res.ok) return false;
    setSnapshot((prev) => {
      const nextStreaming = { ...prev.streamingBySession };
      delete nextStreaming[targetId];
      const existing = prev.sessions.find((s) => s.id === targetId);
      const updated = existing
        ? {
            ...existing,
            status: 'cancelled' as const,
            pendingQuestion: null,
            updatedAt: Date.now(),
          }
        : null;
      const existingDetail = prev.sessionDetails[targetId];
      const nextSessionDetails = existingDetail
        ? {
            ...prev.sessionDetails,
            [targetId]: {
              ...existingDetail,
              status: 'cancelled' as const,
              pendingQuestion: null,
              updatedAt: updated?.updatedAt ?? Date.now(),
            },
          }
        : prev.sessionDetails;
      return {
        ...prev,
        streamingBySession: nextStreaming,
        sessions: updated ? upsertSessionSummary(prev.sessions, updated) : prev.sessions,
        activeSession:
          prev.activeSession?.id === targetId && updated ? updated : prev.activeSession,
        sessionDetails: nextSessionDetails,
      };
    });
    return true;
  } catch {
    return false;
  }
}

export async function answerManagedQuestionWithResult(
  requestId: string,
  answers: Record<string, string | string[]>,
  action: 'answered' | 'declined' = 'answered',
  opts?: { sessionId?: string | null; fetchImpl?: typeof fetch },
): Promise<HubMutationResult<Record<string, unknown>>> {
  const fallbackError = t('managed.question.submitError');
  const targetId =
    opts?.sessionId ??
    snapshot.stageSessionId ??
    snapshot.activeSession?.id ??
    snapshot.selectedSessionId;
  if (!requestId || !targetId) {
    setSnapshot((prev) => ({ ...prev, lastError: fallbackError }));
    return { ok: false, error: fallbackError, status: 0 };
  }

  setSnapshot((prev) => (prev.lastError ? { ...prev, lastError: null } : prev));

  const result = await hubMutate<Record<string, unknown>>(
    `/api/managed/sessions/${encodeURIComponent(targetId)}/answer`,
    {
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, action, answers }),
      },
      fallbackError,
      fetchImpl: opts?.fetchImpl,
    },
  );

  if (!result.ok) {
    setSnapshot((prev) => ({
      ...prev,
      lastError: result.error,
    }));
    return result;
  }

  setSnapshot((prev) => {
    const existing = prev.sessions.find((s) => s.id === targetId);
    const updated = existing
      ? {
          ...existing,
          status: 'running' as const,
          pendingQuestion: null,
          updatedAt: Date.now(),
        }
      : null;
    const existingDetail = prev.sessionDetails[targetId];
    return {
      ...prev,
      lastError: null,
      sessions: updated ? upsertSessionSummary(prev.sessions, updated) : prev.sessions,
      activeSession:
        prev.activeSession?.id === targetId && updated ? updated : prev.activeSession,
      sessionDetails:
        existingDetail && updated
          ? {
              ...prev.sessionDetails,
              [targetId]: {
                ...existingDetail,
                ...updated,
              },
            }
          : prev.sessionDetails,
    };
  });
  return result;
}

export async function answerManagedQuestion(
  requestId: string,
  answers: Record<string, string | string[]>,
  action: 'answered' | 'declined' = 'answered',
  opts?: { sessionId?: string | null; fetchImpl?: typeof fetch },
): Promise<boolean> {
  const result = await answerManagedQuestionWithResult(requestId, answers, action, opts);
  return result.ok;
}

export function dismissManagedStageCapsule(): void {
  writePersistedStageSessionId(null);
  setSnapshot((prev) => {
    const target = prev.sessions.find((s) => s.id === prev.stageSessionId);
    return {
      ...prev,
      stageDismissedUpdatedAt: target?.updatedAt ?? Date.now(),
    };
  });
}

export function reopenManagedStageSession(sessionId?: string | null): void {
  const targetId = sessionId ?? snapshot.sessions[0]?.id ?? null;
  if (!targetId) return;
  writePersistedStageSessionId(targetId);
  setSnapshot((prev) => ({
    ...prev,
    selectedSessionId: targetId,
    stageSessionId: targetId,
    stageDismissedUpdatedAt: null,
  }));
  if (!snapshot.sessionDetails[targetId]) {
    void fetchManagedSessionDetail(targetId);
  }
}

// ============================================================================
// Streaming SSE Connection Manager (`/api/managed/events`)
// ============================================================================

export interface ManagedSseEventBatcherScheduler {
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  setTimeout?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
  isDocumentHidden?: () => boolean;
  fallbackDelayMs?: number;
  hiddenDelayMs?: number;
}

export interface ManagedSseEventBatcher {
  push: (events: readonly ManagedSessionEvent[]) => void;
  flush: () => void;
  dispose: () => void;
  pendingCount: () => number;
}

function isCoalesceableSseDelta(ev: ManagedSessionEvent): boolean {
  return ev.type === 'text.delta' || ev.type === 'thought.delta' || ev.type === 'sidecar.delta';
}

export function createManagedSseEventBatcher(
  onFlush: (events: readonly ManagedSessionEvent[]) => void,
  scheduler: ManagedSseEventBatcherScheduler = {},
): ManagedSseEventBatcher {
  const pendingDeltas: ManagedSessionEvent[] = [];
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const rafFn =
    scheduler.requestAnimationFrame ??
    (typeof globalThis.requestAnimationFrame === 'function'
      ? (cb: () => void) => globalThis.requestAnimationFrame(cb)
      : undefined);
  const cancelRafFn =
    scheduler.cancelAnimationFrame ??
    (typeof globalThis.cancelAnimationFrame === 'function'
      ? (id: number) => globalThis.cancelAnimationFrame(id)
      : undefined);
  const setTimeoutFn =
    scheduler.setTimeout ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimeoutFn =
    scheduler.clearTimeout ??
    ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id));
  const isHiddenFn =
    scheduler.isDocumentHidden ??
    (() => typeof document !== 'undefined' && Boolean(document.hidden));
  const fallbackDelayMs = scheduler.fallbackDelayMs ?? 50;
  const hiddenDelayMs = scheduler.hiddenDelayMs ?? 16;

  const cancelScheduled = () => {
    if (rafId !== null) {
      cancelRafFn?.(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeoutFn(timerId);
      timerId = null;
    }
  };

  const flush = () => {
    cancelScheduled();
    if (pendingDeltas.length === 0) return;
    const batch = pendingDeltas.splice(0, pendingDeltas.length);
    onFlush(batch);
  };

  const scheduleFlush = () => {
    if (disposed || rafId !== null || timerId !== null) return;
    const hidden = isHiddenFn();
    if (rafFn && !hidden) {
      rafId = rafFn(() => {
        rafId = null;
        flush();
      });
      timerId = setTimeoutFn(() => {
        timerId = null;
        flush();
      }, fallbackDelayMs);
    } else {
      timerId = setTimeoutFn(() => {
        timerId = null;
        flush();
      }, hiddenDelayMs);
    }
  };

  const push = (events: readonly ManagedSessionEvent[]) => {
    if (disposed || events.length === 0) return;
    const immediate: ManagedSessionEvent[] = [];
    for (const ev of events) {
      if (isCoalesceableSseDelta(ev)) {
        pendingDeltas.push(ev);
      } else {
        if (pendingDeltas.length > 0) {
          immediate.push(...pendingDeltas);
          pendingDeltas.length = 0;
        }
        immediate.push(ev);
      }
    }

    if (immediate.length > 0) {
      if (pendingDeltas.length === 0) {
        cancelScheduled();
      }
      onFlush(immediate);
    }

    if (pendingDeltas.length > 0) {
      scheduleFlush();
    }
  };

  const dispose = () => {
    disposed = true;
    cancelScheduled();
    pendingDeltas.length = 0;
  };

  return {
    push,
    flush,
    dispose,
    pendingCount: () => pendingDeltas.length,
  };
}

function scheduleSseReconnect(): void {
  if (activeLeases <= 0 || sseReconnectTimer !== null || typeof window === 'undefined') return;
  const delayMs = computeSseReconnectDelayMs(sseReconnectAttempt);
  sseReconnectAttempt += 1;
  sseReconnectTimer = window.setTimeout(() => {
    sseReconnectTimer = null;
    if (activeLeases > 0) {
      startManagedSseStream();
    }
  }, delayMs);
}

function startManagedSseStream(): void {
  if (typeof window === 'undefined' || activeLeases <= 0) return;
  if (sseAbortController) return;

  const controller = new AbortController();
  sseAbortController = controller;
  sseConnected = false;
  lastSseByteAt = Date.now();

  if (sseWatchdogTimer !== null) {
    window.clearInterval(sseWatchdogTimer);
  }
  sseWatchdogTimer = window.setInterval(() => {
    if (sseAbortController !== controller || controller.signal.aborted) return;
    if (Date.now() - lastSseByteAt > SSE_STALL_TIMEOUT_MS) {
      stopManagedSseStream();
      if (activeLeases > 0) {
        sseReconnectAttempt = 0;
        startManagedSseStream();
      }
    }
  }, 2_500);

  const run = async () => {
    const query = snapshot.lastSeq > 0 ? `?afterSeq=${snapshot.lastSeq}` : '';
    const url = appendViewerTokenToUrl(`/api/managed/events${query}`);
    const eventBatcher = createManagedSseEventBatcher((events) => {
      setSnapshot((prev) => {
        let cur = prev;
        for (const ev of events) {
          cur = applyManagedEventToSnapshot(cur, ev);
        }
        return cur;
      });
    });
    activeSseEventBatcher = eventBatcher;
    try {
      const res = await hubFetch(url, {
        headers: { Accept: 'text/event-stream' },
        cache: 'no-store',
        signal: controller.signal,
        timeoutMs: null,
      });

      if (controller.signal.aborted) return;

      if (res.status === 401) {
        requestMcpViewerTokenRefresh();
        return;
      }

      if (!res.ok || !res.body) {
        return;
      }

      sseConnected = true;
      sseReconnectAttempt = 0;
      lastSseByteAt = Date.now();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let lastSeenSseSeq = snapshot.lastSeq;

      while (!controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        lastSseByteAt = Date.now();
        buffer += decoder.decode(value, { stream: true });
        const batch = parseManagedSseChunk(buffer);
        buffer = batch.remainder;
        if (batch.events.length > 0) {
          const evNow = Date.now();
          const wasHydratedBySession = new Map<string, boolean>();
          let runningSeq = Math.max(snapshot.lastSeq, lastSeenSseSeq);
          const newlyGappedSessions = new Set<string>();

          for (const ev of batch.events) {
            lastSseEventAtBySession.set(ev.sessionId, evNow);
            if (!wasHydratedBySession.has(ev.sessionId)) {
              wasHydratedBySession.set(ev.sessionId, Boolean(snapshot.sessionDetails[ev.sessionId]));
            }
            if (typeof ev.seq === 'number' && ev.seq > 0) {
              if (runningSeq > 0 && ev.seq > runningSeq + 1) {
                seqGapSessionIds.add(ev.sessionId);
                newlyGappedSessions.add(ev.sessionId);
                for (const s of snapshot.sessions) {
                  if (s.status === 'running') {
                    seqGapSessionIds.add(s.id);
                    newlyGappedSessions.add(s.id);
                  }
                }
              }
              if (ev.seq > runningSeq) {
                runningSeq = ev.seq;
              }
            }
          }
          lastSeenSseSeq = runningSeq;
          eventBatcher.push(batch.events);

          const terminalRefetched = new Set<string>();
          for (const ev of batch.events) {
            if (ev.type === 'turn.completed' || ev.type === 'turn.failed') {
              stopRunningTurnPoll(ev.sessionId);
              const needsRefetch = shouldRefetchSessionOnTerminalEvent(ev, {
                wasHydrated: wasHydratedBySession.get(ev.sessionId) ?? false,
                hadSeqGap: seqGapSessionIds.has(ev.sessionId),
              });
              if (needsRefetch) {
                terminalRefetched.add(ev.sessionId);
                void fetchManagedSessionDetail(ev.sessionId);
              }
            } else if (ev.type === 'turn.started') {
              ensureRunningTurnPoll(ev.sessionId);
            }
          }

          // If a sequence gap was detected on a non-terminal event (e.g. gap exceeded replay retention),
          // trigger a single deduplicated detail resync for affected hydrated sessions.
          for (const gappedSid of newlyGappedSessions) {
            if (
              !terminalRefetched.has(gappedSid) &&
              wasHydratedBySession.get(gappedSid) &&
              !inflightSeqResyncIds.has(gappedSid)
            ) {
              inflightSeqResyncIds.add(gappedSid);
              void fetchManagedSessionDetail(gappedSid).finally(() => {
                inflightSeqResyncIds.delete(gappedSid);
              });
            }
          }
        }
      }
    } catch {
      // Stream aborted or disconnected
    } finally {
      eventBatcher.flush();
      eventBatcher.dispose();
      if (activeSseEventBatcher === eventBatcher) {
        activeSseEventBatcher = null;
      }
      if (sseAbortController === controller) {
        sseConnected = false;
        sseAbortController = null;
        if (sseWatchdogTimer !== null) {
          window.clearInterval(sseWatchdogTimer);
          sseWatchdogTimer = null;
        }
        if (!controller.signal.aborted && activeLeases > 0) {
          scheduleSseReconnect();
        }
      }
    }
  };

  void run();
}

function stopManagedSseStream(): void {
  sseConnected = false;
  if (activeSseEventBatcher) {
    activeSseEventBatcher.flush();
    activeSseEventBatcher.dispose();
    activeSseEventBatcher = null;
  }
  if (sseReconnectTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (sseWatchdogTimer !== null && typeof window !== 'undefined') {
    window.clearInterval(sseWatchdogTimer);
    sseWatchdogTimer = null;
  }
  if (sseAbortController) {
    sseAbortController.abort();
    sseAbortController = null;
  }
}

async function refreshManagedQueue(fetchImpl?: typeof fetch): Promise<void> {
  try {
    const res = await hubFetch('/api/managed/queue', { cache: 'no-store' }, fetchImpl);
    if (!res.ok) return;
    const data = (await res.json()) as Partial<ManagedQueueSnapshot>;
    if (!data || typeof data !== 'object') return;
    setSnapshot((prev) => ({
      ...prev,
      queuedTasks: Array.isArray(data.tasks) ? sortQueuedTasks(data.tasks) : prev.queuedTasks,
      schedules: Array.isArray(data.schedules) ? sortSchedules(data.schedules) : prev.schedules,
      queueBlockedByHumanLock: Boolean(data.blockedByHumanLock),
    }));
  } catch {
    // Non-fatal: queue polling degrades silently if hub is restarting
  }
}

async function enqueueManagedTask(
  input: {
    title?: string;
    prompt: string;
    priority?: ManagedTaskPriority;
    sessionId?: string | null;
    scheduledFor?: number | null;
    status?: 'queued' | 'paused';
  },
  fetchImpl?: typeof fetch,
): Promise<ManagedQueuedTask | null> {
  try {
    const res = await hubFetch(
      '/api/managed/queue',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
      fetchImpl,
    );
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      task?: ManagedQueuedTask;
      error?: string;
    };
    if (!res.ok || data.ok === false || !data.task) {
      setSnapshot((prev) => ({ ...prev, lastError: data.error || `HTTP ${res.status}` }));
      return null;
    }
    setSnapshot((prev) => ({
      ...prev,
      lastError: null,
      queuedTasks: upsertQueuedTaskList(prev.queuedTasks, data.task!),
    }));
    return data.task;
  } catch (err) {
    setSnapshot((prev) => ({
      ...prev,
      lastError: err instanceof Error ? err.message : String(err),
    }));
    return null;
  }
}

async function updateManagedQueuedTask(
  taskId: string,
  patch: {
    title?: string;
    prompt?: string;
    priority?: ManagedTaskPriority;
    status?: 'queued' | 'paused' | 'cancelled';
    scheduledFor?: number | null;
  },
  fetchImpl?: typeof fetch,
): Promise<ManagedQueuedTask | null> {
  try {
    const res = await hubFetch(
      `/api/managed/queue/${encodeURIComponent(taskId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
      fetchImpl,
    );
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      task?: ManagedQueuedTask;
      error?: string;
    };
    if (!res.ok || data.ok === false || !data.task) {
      setSnapshot((prev) => ({ ...prev, lastError: data.error || `HTTP ${res.status}` }));
      return null;
    }
    setSnapshot((prev) => ({
      ...prev,
      lastError: null,
      queuedTasks: upsertQueuedTaskList(prev.queuedTasks, data.task!),
    }));
    return data.task;
  } catch (err) {
    setSnapshot((prev) => ({
      ...prev,
      lastError: err instanceof Error ? err.message : String(err),
    }));
    return null;
  }
}

async function deleteManagedQueuedTask(
  taskId: string,
  fetchImpl?: typeof fetch,
): Promise<boolean> {
  try {
    const res = await hubFetch(
      `/api/managed/queue/${encodeURIComponent(taskId)}`,
      { method: 'DELETE' },
      fetchImpl,
    );
    if (!res.ok) return false;
    setSnapshot((prev) => ({
      ...prev,
      queuedTasks: prev.queuedTasks.filter((t) => t.id !== taskId),
    }));
    return true;
  } catch {
    return false;
  }
}

async function createManagedSchedule(
  input: {
    title?: string;
    prompt: string;
    priority?: ManagedTaskPriority;
    scheduleType: ManagedTaskScheduleType;
    scheduledFor?: number | null;
    cronExpression?: string | null;
    timezone?: string;
    misfirePolicy?: ManagedScheduleMisfirePolicy;
    status?: 'active' | 'paused';
  },
  fetchImpl?: typeof fetch,
): Promise<ManagedTaskSchedule | null> {
  try {
    const res = await hubFetch(
      '/api/managed/schedules',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
      fetchImpl,
    );
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      schedule?: ManagedTaskSchedule;
      error?: string;
    };
    if (!res.ok || data.ok === false || !data.schedule) {
      setSnapshot((prev) => ({ ...prev, lastError: data.error || `HTTP ${res.status}` }));
      return null;
    }
    setSnapshot((prev) => ({
      ...prev,
      lastError: null,
      schedules: upsertScheduleList(prev.schedules, data.schedule!),
    }));
    return data.schedule;
  } catch (err) {
    setSnapshot((prev) => ({
      ...prev,
      lastError: err instanceof Error ? err.message : String(err),
    }));
    return null;
  }
}

async function updateManagedSchedule(
  scheduleId: string,
  patch: {
    title?: string;
    prompt?: string;
    priority?: ManagedTaskPriority;
    scheduleType?: ManagedTaskScheduleType;
    scheduledFor?: number | null;
    cronExpression?: string | null;
    timezone?: string;
    misfirePolicy?: ManagedScheduleMisfirePolicy;
    status?: 'active' | 'paused' | 'cancelled';
  },
  fetchImpl?: typeof fetch,
): Promise<ManagedTaskSchedule | null> {
  try {
    const res = await hubFetch(
      `/api/managed/schedules/${encodeURIComponent(scheduleId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
      fetchImpl,
    );
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      schedule?: ManagedTaskSchedule;
      error?: string;
    };
    if (!res.ok || data.ok === false || !data.schedule) {
      setSnapshot((prev) => ({ ...prev, lastError: data.error || `HTTP ${res.status}` }));
      return null;
    }
    setSnapshot((prev) => ({
      ...prev,
      lastError: null,
      schedules: upsertScheduleList(prev.schedules, data.schedule!),
    }));
    return data.schedule;
  } catch (err) {
    setSnapshot((prev) => ({
      ...prev,
      lastError: err instanceof Error ? err.message : String(err),
    }));
    return null;
  }
}

async function deleteManagedSchedule(
  scheduleId: string,
  fetchImpl?: typeof fetch,
): Promise<boolean> {
  try {
    const res = await hubFetch(
      `/api/managed/schedules/${encodeURIComponent(scheduleId)}`,
      { method: 'DELETE' },
      fetchImpl,
    );
    if (!res.ok) return false;
    setSnapshot((prev) => ({
      ...prev,
      schedules: prev.schedules.filter((s) => s.id !== scheduleId),
    }));
    return true;
  } catch {
    return false;
  }
}

async function refreshManagedDesktops(fetchImpl?: typeof fetch): Promise<void> {
  try {
    const res = await hubFetch('/api/managed/desktops', { cache: 'no-store' }, fetchImpl);
    if (!res.ok) return;
    const data = (await res.json()) as {
      ok?: boolean;
      mainSession?: ManagedSessionSummary;
      taskDesktops?: ManagedSessionSummary[];
      externalDesktops?: ManagedDesktopDigestItem[];
    };
    if (!data.ok) return;
    setSnapshot((prev) => {
      const mergedById = new Map<string, ManagedSessionSummary>();
      for (const s of prev.sessions) mergedById.set(s.id, s);
      if (data.mainSession) mergedById.set(data.mainSession.id, data.mainSession);
      for (const t of data.taskDesktops ?? []) mergedById.set(t.id, t);
      return {
        ...prev,
        mainSessionId: data.mainSession?.id ?? prev.mainSessionId,
        externalDesktops: Array.isArray(data.externalDesktops)
          ? data.externalDesktops
          : prev.externalDesktops,
        sessions: Array.from(mergedById.values()).sort((a, b) => b.updatedAt - a.updatedAt),
      };
    });
  } catch {
    // Ignore transient network errors
  }
}

async function mutateDesktopSessionLifecycle(
  sessionId: string,
  action: 'close' | 'reopen',
  fetchImpl?: typeof fetch,
): Promise<ManagedSessionSummary | null> {
  try {
    const res = await hubFetch(
      `/api/managed/sessions/${encodeURIComponent(sessionId)}/desktop`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      },
      fetchImpl,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean; session?: ManagedSessionSummary };
    if (data.ok && data.session) {
      const updated = data.session;
      setSnapshot((prev) => ({
        ...prev,
        sessions: upsertSessionSummary(prev.sessions, updated),
      }));
      return updated;
    }
    return null;
  } catch {
    return null;
  }
}

async function interactWithManagedHi0(
  text: string,
  opts?: {
    activeSessionId?: string | null;
    channel?: 'orb' | 'drawer';
    mode?: ManagedInputMode;
    images?: readonly ManagedPromptImageAttachment[];
    forceNewDesktop?: boolean;
  },
  fetchImpl?: typeof fetch,
): Promise<{
  routedTo: 'main' | 'new_task_desktop' | 'active_task_desktop';
  desktopSessionId: string;
  createdDesktop: boolean;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
} | null> {
  const cleanText = text.trim();
  if (!cleanText && (!opts?.images || opts.images.length === 0)) return null;
  const optimisticMainId =
    opts?.channel === 'drawer'
      ? (snapshot.mainSessionId ??
        snapshot.sessions.find((s) => s.sessionKind === 'main')?.id ??
        null)
      : null;
  const optimisticMsgId =
    optimisticMainId && cleanText
      ? `local_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      : null;
  const rollbackOptimisticDrawerMessage = () => {
    if (!optimisticMainId || !optimisticMsgId) return;
    setSnapshot((prev) => {
      const existingDetail = prev.sessionDetails[optimisticMainId];
      if (!existingDetail) return prev;
      const filtered = existingDetail.messages.filter((m) => m.id !== optimisticMsgId);
      if (filtered.length === existingDetail.messages.length) return prev;
      return {
        ...prev,
        sessionDetails: {
          ...prev.sessionDetails,
          [optimisticMainId]: {
            ...existingDetail,
            messages: filtered,
          },
        },
      };
    });
  };
  setSnapshot((prev) => {
    if (!optimisticMainId || !optimisticMsgId) {
      return { ...prev, sending: true, lastError: null };
    }
    const now = Date.now();
    const optimisticMsg: ManagedMessage = {
      id: optimisticMsgId,
      sessionId: optimisticMainId,
      role: 'user',
      text: cleanText,
      channel: 'text',
      createdAt: now,
    };
    const existingDetail = prev.sessionDetails[optimisticMainId];
    const baseSummary =
      prev.sessions.find((s) => s.id === optimisticMainId) ?? {
        id: optimisticMainId,
        agentId: 'default-operator',
        title: 'Hi0',
        sessionKind: 'main' as const,
        desktopSlot: 0,
        status: 'idle' as const,
        provider: prev.config.activeProvider,
        model: prev.config.model,
        createdAt: now,
        updatedAt: now,
      };
    const nextDetail: ManagedSessionDetail = existingDetail
      ? {
          ...existingDetail,
          updatedAt: Math.max(existingDetail.updatedAt, now),
          messages: [...existingDetail.messages, optimisticMsg],
        }
      : {
          ...baseSummary,
          updatedAt: now,
          messages: [optimisticMsg],
        };
    return {
      ...prev,
      sending: true,
      lastError: null,
      sessionDetails: {
        ...prev.sessionDetails,
        [optimisticMainId]: nextDetail,
      },
    };
  });
  try {
    const res = await hubFetch(
      '/api/managed/interact',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          activeSessionId: opts?.activeSessionId ?? null,
          channel: opts?.channel ?? 'orb',
          ...(opts?.mode ? { mode: opts.mode } : {}),
          ...(opts?.images && opts.images.length > 0 ? { images: opts.images } : {}),
          ...(opts?.forceNewDesktop === true ? { forceNewDesktop: true } : {}),
        }),
      },
      fetchImpl,
    );
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
      routedTo?: 'main' | 'new_task_desktop' | 'active_task_desktop';
      desktopSessionId?: string;
      mainSessionId?: string;
      createdDesktop?: boolean;
      session?: ManagedSessionDetail | ManagedSessionSummary;
    } | null;
    if (!res.ok || !data?.ok || !data.desktopSessionId) {
      rollbackOptimisticDrawerMessage();
      setSnapshot((prev) => ({
        ...prev,
        sending: false,
        lastError: data?.error || `HTTP ${res.status}`,
      }));
      return null;
    }
    const desktopId = data.desktopSessionId;
    const resolvedMainId =
      data.mainSessionId || (data.routedTo === 'main' ? desktopId : null);
    const sess = data.session ?? null;
    const sessDetail =
      sess && Array.isArray((sess as ManagedSessionDetail).messages)
        ? (sess as ManagedSessionDetail)
        : null;
    if (sessDetail) {
      hydratedSessionIds.add(sessDetail.id);
    }
    setSnapshot((prev) => {
      const mergedSessDetail = sessDetail
        ? mergeServerSessionDetail(prev.sessionDetails[sessDetail.id], sessDetail)
        : null;
      return {
        ...prev,
        sending: false,
        lastError: null,
        ...(resolvedMainId ? { mainSessionId: resolvedMainId } : {}),
        ...(sess ? { sessions: upsertSessionSummary(prev.sessions, mergedSessDetail ?? sess) } : {}),
        ...(mergedSessDetail
          ? { sessionDetails: { ...prev.sessionDetails, [mergedSessDetail.id]: mergedSessDetail } }
          : {}),
        stageSessionId: desktopId,
        stageDismissedUpdatedAt: null,
      };
    });
    writePersistedStageSessionId(desktopId);
    if (sess && !sessDetail) {
      void fetchManagedSessionDetail(sess.id, fetchImpl);
    }
    if (resolvedMainId && resolvedMainId !== sessDetail?.id) {
      void fetchManagedSessionDetail(resolvedMainId, fetchImpl);
    }
    if (data.createdDesktop) {
      void refreshManagedDesktops(fetchImpl);
    }
    return {
      routedTo: data.routedTo ?? 'main',
      desktopSessionId: desktopId,
      createdDesktop: Boolean(data.createdDesktop),
      session: sess,
    };
  } catch (err) {
    rollbackOptimisticDrawerMessage();
    setSnapshot((prev) => ({
      ...prev,
      sending: false,
      lastError: err instanceof Error ? err.message : String(err),
    }));
    return null;
  }
}

function handleClientWake(): void {
  if (activeLeases <= 0) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  void refreshManagedStatus();
  void refreshManagedDesktops();
  void refreshManagedQueue();
  if (!sseAbortController || (lastSseByteAt > 0 && Date.now() - lastSseByteAt > SSE_WAKE_STALE_MS)) {
    stopManagedSseStream();
    sseReconnectAttempt = 0;
    if (snapshot.mainSessionId) {
      void fetchManagedSessionDetail(snapshot.mainSessionId);
    }
    startManagedSseStream();
  }
}

function acquireLease(): () => void {
  activeLeases += 1;
  if (activeLeases === 1 && typeof window !== 'undefined') {
    void refreshManagedProviders();
    void refreshManagedStatus();
    void refreshManagedDesktops();
    void refreshManagedQueue();
    startManagedSseStream();

    viewerTokenUnsub = onMcpViewerTokenChange(() => {
      stopManagedSseStream();
      sseReconnectAttempt = 0;
      hydratedSessionIds.clear();
      void refreshManagedStatus();
      void refreshManagedDesktops();
      void refreshManagedQueue();
      if (snapshot.mainSessionId) {
        void fetchManagedSessionDetail(snapshot.mainSessionId);
      }
      startManagedSseStream();
    });

    if (!wakeListenersAttached) {
      wakeListenersAttached = true;
      window.addEventListener('online', handleClientWake);
      window.addEventListener('focus', handleClientWake);
      document.addEventListener('visibilitychange', handleClientWake);
    }
  }

  return () => {
    activeLeases = Math.max(0, activeLeases - 1);
    if (activeLeases === 0) {
      stopManagedSseStream();
      stopAllRunningTurnPolls();
      viewerTokenUnsub?.();
      viewerTokenUnsub = null;
      if (wakeListenersAttached && typeof window !== 'undefined') {
        wakeListenersAttached = false;
        window.removeEventListener('online', handleClientWake);
        window.removeEventListener('focus', handleClientWake);
        document.removeEventListener('visibilitychange', handleClientWake);
      }
    }
  };
}

export function acquireManagedAgentLeaseForTest(): () => void {
  return acquireLease();
}

export const MANAGED_AGENT_ACTIONS: ManagedAgentActions = Object.freeze<ManagedAgentActions>({
  sendPrompt: (text, mode = 'auto', opts) => sendManagedPrompt(text, mode, opts),
  steer: (text, sessionId) => steerManagedSession(text, { sessionId }),
  cancel: (sessionId) => cancelManagedSession({ sessionId }),
  answerQuestion: (requestId, answers, action = 'answered', sessionId) =>
    answerManagedQuestionWithResult(requestId, answers, action, { sessionId }),
  selectSession: (id, openOnStage = false) => selectManagedSession(id, { openOnStage }),
  ensureSessionHydrated: (id, opts) => ensureManagedSessionHydrated(id, opts),
  createNewSession: (title) => createManagedSession(title),
  renameSession: (id, title) => renameManagedSession(id, title),
  updateSessionBudget: (id, budget) => updateManagedSessionBudget(id, budget),
  deleteSession: (id) => deleteManagedSession(id),
  closeDesktop: (id) => mutateDesktopSessionLifecycle(id, 'close'),
  reopenDesktop: (id) => mutateDesktopSessionLifecycle(id, 'reopen'),
  refreshDesktops: () => refreshManagedDesktops(),
  interactWithHi0: (text, opts) => interactWithManagedHi0(text, opts),
  refreshStatus: () => refreshManagedStatus(),
  refreshQueue: () => refreshManagedQueue(),
  enqueueTask: (input) => enqueueManagedTask(input),
  updateQueuedTask: (taskId, patch) => updateManagedQueuedTask(taskId, patch),
  deleteQueuedTask: (taskId) => deleteManagedQueuedTask(taskId),
  createSchedule: (input) => createManagedSchedule(input),
  updateSchedule: (scheduleId, patch) => updateManagedSchedule(scheduleId, patch),
  deleteSchedule: (scheduleId) => deleteManagedSchedule(scheduleId),
  dismissSidecar: (queryId, sessionId) => dismissManagedSidecar(queryId, sessionId),
  dismissStageCapsule: dismissManagedStageCapsule,
  reopenStageSession: reopenManagedStageSession,
});

export function useManagedAgentActions(): ManagedAgentActions {
  return MANAGED_AGENT_ACTIONS;
}

/**
 * Subscribe ONLY to low-frequency shell metadata (configured, loaded, config, sessions,
 * stageSession, stageHeartbeat, sending, lastError, etc.). High-frequency `text.delta`,
 * `thought.delta`, and `sidecar.delta` flushes do not notify shell subscribers.
 */
export function useManagedAgentShell(enabled = true): ManagedAgentShellSnapshot {
  const snap = useSyncExternalStore(
    subscribeManagedAgentShell,
    getManagedAgentShellSnapshot,
    getManagedAgentShellSnapshot,
  );

  useEffect(() => {
    if (!enabled) return;
    return acquireLease();
  }, [enabled]);

  return snap;
}

const EMPTY_STREAMING_TOOLS: readonly ManagedToolTrace[] = Object.freeze([]);

export function useManagedSessionStreaming(
  sessionId: string | null,
): ManagedStreamingTurnState | null {
  const getSnapshot = useCallback(
    () => (sessionId ? streamingSnapshot.streamingBySession[sessionId] ?? null : null),
    [sessionId],
  );
  return useSyncExternalStore(
    sessionId ? subscribeManagedAgentStreaming : noopSubscribe,
    getSnapshot,
    getSnapshot,
  );
}

/**
 * Low-churn multi-session live progress subscription for `App.tsx` / `ActivitySidebar` / `AgentPointerOverlay`:
 * tracks ALL concurrently running sessions and only changes reference when a new tool starts/ends
 * or a new bold `**Heading**` appears in `streaming.thought` (skipping per-token `text.delta` churn).
 */
export function useManagedRunningSessionsLiveProgress(
  sessionIds: readonly string[],
): Readonly<Record<string, ManagedStreamingTurnState>> | undefined {
  const key = sessionIds.join(',');
  const stableIds = useMemo(
    () => (key ? key.split(',').filter(Boolean) : []),
    [key],
  );
  const cacheRef = useRef<{
    sig: string;
    value: Readonly<Record<string, ManagedStreamingTurnState>> | undefined;
  }>({
    sig: '',
    value: undefined,
  });

  const getSnapshot = useCallback((): Readonly<Record<string, ManagedStreamingTurnState>> | undefined => {
    if (stableIds.length === 0) {
      if (cacheRef.current.sig !== '') {
        cacheRef.current = { sig: '', value: undefined };
      }
      return undefined;
    }
    const sigParts: string[] = [];
    const nextMap: Record<string, ManagedStreamingTurnState> = {};
    let count = 0;

    for (const sid of stableIds) {
      const raw = streamingSnapshot.streamingBySession[sid];
      if (!raw) continue;
      const thought = raw.thought ?? '';
      let latestHeading = '';
      const headingMatches = thought.match(/\*\*([^*\n]{2,80})\*\*/g);
      if (headingMatches && headingMatches.length > 0) {
        latestHeading = headingMatches[headingMatches.length - 1]!.replace(/^\*\*|\*\*$/g, '').trim();
      } else if (thought.trim()) {
        latestHeading = thought.trim().slice(0, 64);
      }
      const toolsSig = (raw.tools ?? [])
        .map((tr) => `${tr.callId}:${tr.status}:${tr.isError ? '1' : '0'}`)
        .join('|');
      sigParts.push(`${sid}=${raw.startedAt}:${latestHeading}:${toolsSig}`);
      nextMap[sid] = {
        ...raw,
        text: '',
        thought: latestHeading ? `**${latestHeading}**` : '',
      };
      count += 1;
    }

    const sig = sigParts.join(';;');
    if (cacheRef.current.sig === sig) {
      return cacheRef.current.value;
    }
    const nextValue = count > 0 ? nextMap : undefined;
    cacheRef.current = { sig, value: nextValue };
    return nextValue;
  }, [stableIds]);

  return useSyncExternalStore(
    stableIds.length > 0 ? subscribeManagedAgentStreaming : noopSubscribe,
    getSnapshot,
    getSnapshot,
  );
}

export function useManagedSessionThought(sessionId: string | null): string | null {
  const getSnapshot = useCallback(
    () => (sessionId ? streamingSnapshot.streamingBySession[sessionId]?.thought ?? null : null),
    [sessionId],
  );
  return useSyncExternalStore(
    sessionId ? subscribeManagedAgentStreaming : noopSubscribe,
    getSnapshot,
    getSnapshot,
  );
}

export function useManagedSessionTools(
  sessionId: string | null,
): readonly ManagedToolTrace[] {
  const getSnapshot = useCallback(
    () =>
      sessionId
        ? streamingSnapshot.streamingBySession[sessionId]?.tools ?? EMPTY_STREAMING_TOOLS
        : EMPTY_STREAMING_TOOLS,
    [sessionId],
  );
  return useSyncExternalStore(
    sessionId ? subscribeManagedAgentStreaming : noopSubscribe,
    getSnapshot,
    getSnapshot,
  );
}

export function useManagedSessionSidecar(
  sessionId: string | null,
): readonly ManagedSidecarStreamEntry[] | null {
  const getSnapshot = useCallback(
    () => (sessionId ? streamingSnapshot.sidecarBySession[sessionId] ?? null : null),
    [sessionId],
  );
  return useSyncExternalStore(
    sessionId ? subscribeManagedAgentStreaming : noopSubscribe,
    getSnapshot,
    getSnapshot,
  );
}

export function useManagedAgent(enabled = true) {
  const snap = useSyncExternalStore(subscribe, getManagedAgentSnapshot, getManagedAgentSnapshot);

  useEffect(() => {
    if (!enabled) return;
    return acquireLease();
  }, [enabled]);

  return useMemo(() => {
    const selectedSession =
      (snap.selectedSessionId
        ? snap.sessionDetails[snap.selectedSessionId] ??
          snap.sessions.find((s) => s.id === snap.selectedSessionId)
        : null) ?? null;

    const stageSession =
      (snap.stageSessionId
        ? snap.sessionDetails[snap.stageSessionId] ??
          snap.sessions.find((s) => s.id === snap.stageSessionId)
        : null) ?? null;

    const stageStreaming = snap.stageSessionId
      ? snap.streamingBySession[snap.stageSessionId] ?? null
      : null;

    const stageHeartbeat = snap.stageSessionId
      ? snap.heartbeatsBySession[snap.stageSessionId] ?? null
      : null;

    const stageSidecar = snap.stageSessionId
      ? snap.sidecarBySession[snap.stageSessionId] ?? null
      : null;

    const stageVisible = Boolean(
      stageSession &&
        (stageSession.status === 'running' ||
          stageSession.status === 'waiting_question' ||
          stageSession.status === 'waiting_human' ||
          snap.stageDismissedUpdatedAt === null ||
          stageSession.updatedAt > snap.stageDismissedUpdatedAt),
    );

    return {
      ...snap,
      selectedSession,
      stageSession,
      stageStreaming,
      stageHeartbeat,
      stageSidecar,
      stageVisible,
      ...MANAGED_AGENT_ACTIONS,
    };
  }, [snap]);
}
