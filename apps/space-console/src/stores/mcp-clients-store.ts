import { useEffect, useSyncExternalStore } from 'react';
import { hubFetch } from '../lib/hub-auth';
import {
  filterTier1Clients,
  isBuiltinClientConfigured,
  isBuiltinClientId,
  isBuiltinClientLiveConnected,
  resolveBuiltinClientState,
  type HostMcpClientStatus,
} from '../onboarding/ai-agents';

export interface McpOsUser {
  id: string;
  displayName: string;
  role: 'admin' | 'agent';
  source: 'builtin' | 'mcp-host' | 'manual';
  enabled: boolean;
  color: string;
  trustLevel: 'collaborator' | 'sandbox' | 'readonly';
  homeDir: string;
  tokenPreview: string;
  autoNamePending?: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  actionCount: number;
}

export interface CustomAgentSummary {
  id: string;
  displayName: string;
  color: string;
  enabled: boolean;
  connected: boolean;
  autoNamePending?: boolean;
}

export interface McpClientsSnapshot {
  clients: HostMcpClientStatus[];
  users: McpOsUser[];
  customUsers: CustomAgentSummary[];
  connectedCount: number;
  awaitingHandshakeCount: number;
  loaded: boolean;
  loading: boolean;
  error: string | null;
}

const NORMAL_POLL_MS = 15_000;
const FAST_POLL_MS = 2_500;

let snapshot: McpClientsSnapshot = {
  clients: [],
  users: [],
  customUsers: [],
  connectedCount: 0,
  awaitingHandshakeCount: 0,
  loaded: false,
  loading: false,
  error: null,
};

// Strictly in-memory session cache for unverified custom agent bearer tokens.
// Never persisted to localStorage or sessionStorage; purged automatically once
// the agent records a live `lastSeenAt` handshake or is deleted.
const pendingCustomTokens = new Map<string, string>();

export function cachePendingCustomToken(userId: string, token: string): void {
  const id = userId.trim();
  const raw = token.trim();
  if (!id || !raw) return;
  if (pendingCustomTokens.get(id) === raw) return;
  pendingCustomTokens.set(id, raw);
  snapshot = { ...snapshot };
  emit();
}

export function getPendingCustomToken(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return pendingCustomTokens.get(userId) ?? null;
}

export function clearPendingCustomToken(userId: string): void {
  if (!pendingCustomTokens.delete(userId)) return;
  snapshot = { ...snapshot };
  emit();
}

let lastDigest = '';
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

interface PollLease {
  fast: boolean;
}
const activeLeases = new Set<PollLease>();
let pollTimer: number | null = null;
let currentPollMs = 0;
let visibilityWired = false;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function enrichBuiltinClients(
  clients: HostMcpClientStatus[],
  users: McpOsUser[],
): HostMcpClientStatus[] {
  const userById = new Map<string, McpOsUser>();
  for (const u of users) {
    userById.set(u.id, u);
  }
  return clients.map((c) => {
    const matchedUser = userById.get(c.userId || c.id);
    const configured = isBuiltinClientConfigured(c);
    const lastSeenAt =
      c.lastSeenAt !== undefined
        ? c.lastSeenAt
        : matchedUser
          ? matchedUser.lastSeenAt
          : null;
    const liveHandshake =
      typeof c.liveHandshake === 'boolean' ? c.liveHandshake : Boolean(lastSeenAt);
    return {
      ...c,
      configured,
      lastSeenAt,
      liveHandshake,
    };
  });
}

function prunePendingCustomTokens(users: McpOsUser[]): void {
  if (pendingCustomTokens.size === 0) return;
  const userById = new Map<string, McpOsUser>();
  for (const u of users) {
    userById.set(u.id, u);
  }
  for (const userId of [...pendingCustomTokens.keys()]) {
    const u = userById.get(userId);
    if (!u || !u.enabled || Boolean(u.lastSeenAt)) {
      pendingCustomTokens.delete(userId);
    }
  }
}

function computeDerived(
  clients: HostMcpClientStatus[],
  users: McpOsUser[],
): {
  customUsers: CustomAgentSummary[];
  connectedCount: number;
  awaitingHandshakeCount: number;
} {
  const builtinUserIds = new Set(clients.map((c) => c.userId));
  const customUsers: CustomAgentSummary[] = users
    .filter(
      (u) =>
        u.role === 'agent' &&
        u.enabled &&
        !builtinUserIds.has(u.id) &&
        !isBuiltinClientId(u.id) &&
        (u.source !== 'mcp-host' || Boolean(u.lastSeenAt)),
    )
    .map((u) => ({
      id: u.id,
      displayName: u.displayName || u.id,
      color: u.color || '#4c95f5',
      enabled: u.enabled,
      connected: Boolean(u.lastSeenAt),
      ...(u.autoNamePending ? { autoNamePending: true } : {}),
    }));

  const connectedIds = new Set<string>();
  const awaitingIds = new Set<string>();
  for (const c of clients) {
    const id = c.userId || c.id;
    const state = resolveBuiltinClientState(c);
    if (state === 'connected') {
      connectedIds.add(id);
    } else if (state === 'awaiting_handshake') {
      awaitingIds.add(id);
    }
  }
  for (const u of customUsers) {
    if (u.connected) {
      connectedIds.add(u.id);
    } else {
      awaitingIds.add(u.id);
    }
  }
  return {
    customUsers,
    connectedCount: connectedIds.size,
    awaitingHandshakeCount: awaitingIds.size,
  };
}

function computeDigest(clients: HostMcpClientStatus[], users: McpOsUser[]): string {
  const cPart = clients
    .map(
      (c) =>
        `${c.id}:${c.detected ? 1 : 0}:${isBuiltinClientConfigured(c) ? 1 : 0}:${isBuiltinClientLiveConnected(c) ? 1 : 0}:${c.lastSeenAt ?? 0}:${c.needsUpgrade ? 1 : 0}:${c.transport}`,
    )
    .join('|');
  const uPart = users
    .map((u) => `${u.id}:${u.displayName}:${u.enabled ? 1 : 0}:${u.lastSeenAt ?? 0}:${u.actionCount}:${u.tokenPreview}`)
    .join('|');
  return `${cPart}||${uPart}`;
}

export function applyMcpClientsPayload(payload: {
  clients?: readonly { id: string }[];
  users?: readonly McpOsUser[];
}): void {
  const rawClients = Array.isArray(payload.clients)
    ? filterTier1Clients(payload.clients)
    : snapshot.clients;
  const nextUsers = Array.isArray(payload.users) ? [...payload.users] : snapshot.users;
  if (Array.isArray(payload.users)) {
    prunePendingCustomTokens(nextUsers);
  }
  const nextClients = enrichBuiltinClients(rawClients, nextUsers);
  const digest = computeDigest(nextClients, nextUsers);
  if (snapshot.loaded && digest === lastDigest) {
    if (snapshot.loading || snapshot.error !== null) {
      snapshot = { ...snapshot, loading: false, error: null };
      emit();
    }
    return;
  }
  lastDigest = digest;
  const { customUsers, connectedCount, awaitingHandshakeCount } = computeDerived(
    nextClients,
    nextUsers,
  );
  snapshot = {
    clients: nextClients,
    users: nextUsers,
    customUsers,
    connectedCount,
    awaitingHandshakeCount,
    loaded: true,
    loading: false,
    error: null,
  };
  emit();
}

function recordMcpClientsError(rawError: string): void {
  const normalized = rawError.trim() || 'Unable to reach Hi0 service';
  if (snapshot.error === normalized) return;
  snapshot = { ...snapshot, error: normalized };
  emit();
}

export async function refreshMcpClients(options?: { showLoading?: boolean }): Promise<void> {
  if (typeof fetch !== 'function') return;
  if (options?.showLoading && !snapshot.loading) {
    snapshot = { ...snapshot, loading: true };
    emit();
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await hubFetch('/api/mcp/clients');
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as { error?: unknown } | null;
        const rawErr =
          typeof errBody?.error === 'string' && errBody.error.trim()
            ? errBody.error.trim()
            : `HTTP ${res.status}`;
        recordMcpClientsError(rawErr);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        error?: unknown;
        clients?: Array<{ id: string; [key: string]: unknown }>;
        users?: McpOsUser[];
      };
      if (data?.ok) {
        applyMcpClientsPayload(data);
      } else {
        const rawErr =
          typeof data?.error === 'string' && data.error.trim()
            ? data.error.trim()
            : 'Unexpected response from /api/mcp/clients';
        recordMcpClientsError(rawErr);
      }
    } catch (err) {
      const rawErr =
        err instanceof Error
          ? err.message.trim() || err.name
          : typeof err === 'string'
            ? err.trim()
            : String(err);
      recordMcpClientsError(rawErr || 'Unable to reach Hi0 service');
    } finally {
      inflight = null;
      if (snapshot.loading) {
        snapshot = { ...snapshot, loading: false };
        emit();
      }
    }
  })();
  return inflight;
}

function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function reconcilePollingTimer(): void {
  if (typeof window === 'undefined') return;
  if (!visibilityWired && typeof document !== 'undefined') {
    visibilityWired = true;
    document.addEventListener('visibilitychange', () => {
      if (!isPageHidden() && activeLeases.size > 0) {
        void refreshMcpClients();
      }
      reconcilePollingTimer();
    });
  }

  if (activeLeases.size === 0 || isPageHidden()) {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
      currentPollMs = 0;
    }
    return;
  }

  let wantFast = false;
  for (const lease of activeLeases) {
    if (lease.fast) {
      wantFast = true;
      break;
    }
  }
  const desiredMs = wantFast ? FAST_POLL_MS : NORMAL_POLL_MS;
  if (pollTimer !== null && currentPollMs === desiredMs) return;
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
  }
  currentPollMs = desiredMs;
  pollTimer = window.setInterval(() => {
    if (!isPageHidden()) {
      void refreshMcpClients();
    }
  }, desiredMs);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): McpClientsSnapshot {
  return snapshot;
}

function useMcpClientsStore(): McpClientsSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Registers a background polling lease on the shared `/api/mcp/clients` store WITHOUT
 * subscribing the calling component to store re-renders (keeps root `App` render-free on polls).
 */
export function useMcpClientsBackgroundLease(enabled: boolean, fast = false): void {
  useEffect(() => {
    if (!enabled) return;
    const lease: PollLease = { fast };
    activeLeases.add(lease);
    if (!isPageHidden()) {
      void refreshMcpClients();
    }
    reconcilePollingTimer();
    return () => {
      activeLeases.delete(lease);
      reconcilePollingTimer();
    };
  }, [enabled, fast]);
}

/**
 * Registers a visible consumer lease on the shared `/api/mcp/clients` store.
 * Unifies all UI surfaces (App, Activity, Settings, DynamicIslandConnect, Onboarding)
 * into ONE shared poller that pauses automatically when hidden or unused.
 */
export function useMcpClientsLease(enabled: boolean, fast = false): McpClientsSnapshot {
  const snap = useMcpClientsStore();
  useMcpClientsBackgroundLease(enabled, fast);
  return snap;
}
