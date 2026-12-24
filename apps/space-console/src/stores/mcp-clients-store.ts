import { useEffect, useSyncExternalStore } from 'react';
import { hubFetch } from '../lib/hub-auth';
import {
  filterTier1Clients,
  isBuiltinClientId,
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
  loaded: boolean;
  loading: boolean;
}

const NORMAL_POLL_MS = 15_000;
const FAST_POLL_MS = 2_500;

let snapshot: McpClientsSnapshot = {
  clients: [],
  users: [],
  customUsers: [],
  connectedCount: 0,
  loaded: false,
  loading: false,
};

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

function computeDerived(
  clients: HostMcpClientStatus[],
  users: McpOsUser[],
): { customUsers: CustomAgentSummary[]; connectedCount: number } {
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
  for (const c of clients) {
    if (c.connected) connectedIds.add(c.userId || c.id);
  }
  for (const u of customUsers) {
    if (u.connected) connectedIds.add(u.id);
  }
  return { customUsers, connectedCount: connectedIds.size };
}

function computeDigest(clients: HostMcpClientStatus[], users: McpOsUser[]): string {
  const cPart = clients
    .map((c) => `${c.id}:${c.detected ? 1 : 0}:${c.connected ? 1 : 0}:${c.transport}`)
    .join('|');
  const uPart = users
    .map(
      (u) =>
        `${u.id}:${u.displayName}:${u.enabled ? 1 : 0}:${u.lastSeenAt ?? 0}:${u.actionCount}:${u.tokenPreview}`,
    )
    .join('|');
  return `${cPart}||${uPart}`;
}

export function applyMcpClientsPayload(payload: {
  clients?: readonly { id: string }[];
  users?: readonly McpOsUser[];
}): void {
  const nextClients = Array.isArray(payload.clients)
    ? filterTier1Clients(payload.clients)
    : snapshot.clients;
  const nextUsers = Array.isArray(payload.users) ? [...payload.users] : snapshot.users;
  const digest = computeDigest(nextClients, nextUsers);
  if (snapshot.loaded && digest === lastDigest) {
    if (snapshot.loading) {
      snapshot = { ...snapshot, loading: false };
      emit();
    }
    return;
  }
  lastDigest = digest;
  const { customUsers, connectedCount } = computeDerived(nextClients, nextUsers);
  snapshot = {
    clients: nextClients,
    users: nextUsers,
    customUsers,
    connectedCount,
    loaded: true,
    loading: false,
  };
  emit();
}

export async function refreshMcpClients(options?: { showLoading?: boolean }): Promise<void> {
  if (typeof fetch !== 'function') return;
  if (inflight) return inflight;
  if (options?.showLoading && !snapshot.loading) {
    snapshot = { ...snapshot, loading: true };
    emit();
  }
  inflight = (async () => {
    try {
      const res = await hubFetch('/api/mcp/clients');
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        clients?: Array<{ id: string; [key: string]: unknown }>;
        users?: McpOsUser[];
      };
      if (data.ok) {
        applyMcpClientsPayload(data);
      }
    } catch {
      // Ignore transient network errors while Hub boots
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

export function useMcpClientsStore(): McpClientsSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Registers a visible consumer lease on the shared `/api/mcp/clients` store.
 * Unifies all UI surfaces (App, Activity, Settings, DynamicIslandConnect, Onboarding)
 * into ONE shared poller that pauses automatically when hidden or unused.
 */
export function useMcpClientsLease(enabled: boolean, fast = false): McpClientsSnapshot {
  const snap = useMcpClientsStore();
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
  return snap;
}
