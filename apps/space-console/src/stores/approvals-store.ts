import { useEffect, useSyncExternalStore } from 'react';
import type { NeedsYouApprovalItem } from '../agent-island/needs-you-count';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate, type HubMutationResult } from '../lib/hub-mutation';

export interface ApprovalsSnapshot {
  activeBlockedDomain: string | null;
  allowingDomain: boolean;
  pendingApprovals: readonly NeedsYouApprovalItem[];
  decidingApprovalId: string | null;
}

interface ApprovalsPollingOptions {
  enabled?: boolean;
  pollEgress?: boolean;
  pollApprovals?: boolean;
}

const EGRESS_POLL_MS = 6_000;
const APPROVALS_POLL_MS = 4_500;

let polledBlockedDomain: string | null = null;
let dismissedBlockedDomain: string | null = null;
let approvalsEndpointUnsupported = false;

let snapshot: ApprovalsSnapshot = {
  activeBlockedDomain: null,
  allowingDomain: false,
  pendingApprovals: [],
  decidingApprovalId: null,
};

const listeners = new Set<() => void>();
let egressConsumers = 0;
let approvalsConsumers = 0;
let egressTimer: number | null = null;
let approvalsTimer: number | null = null;
let inflightEgress: Promise<void> | null = null;
let inflightApprovals: Promise<void> | null = null;
let approvalsMutationEpoch = 0;
let visibilityWired = false;

function computeActiveBlockedDomain(): string | null {
  return polledBlockedDomain && polledBlockedDomain !== dismissedBlockedDomain
    ? polledBlockedDomain
    : null;
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function shallowEqualApprovals(
  a: readonly NeedsYouApprovalItem[],
  b: readonly NeedsYouApprovalItem[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.connector !== y.connector ||
      x.tool !== y.tool ||
      x.toolName !== y.toolName ||
      x.summary !== y.summary ||
      x.description !== y.description ||
      x.argsPreview !== y.argsPreview ||
      x.argHash !== y.argHash ||
      x.argumentHash !== y.argumentHash ||
      x.createdAt !== y.createdAt
    ) {
      return false;
    }
  }
  return true;
}

function updateSnapshot(patch: Partial<ApprovalsSnapshot>): void {
  const nextActiveBlockedDomain =
    patch.activeBlockedDomain !== undefined
      ? patch.activeBlockedDomain
      : snapshot.activeBlockedDomain;
  const nextAllowingDomain =
    patch.allowingDomain !== undefined ? patch.allowingDomain : snapshot.allowingDomain;
  const nextPendingApprovals =
    patch.pendingApprovals !== undefined
      ? shallowEqualApprovals(snapshot.pendingApprovals, patch.pendingApprovals)
        ? snapshot.pendingApprovals
        : patch.pendingApprovals
      : snapshot.pendingApprovals;
  const nextDecidingApprovalId =
    patch.decidingApprovalId !== undefined
      ? patch.decidingApprovalId
      : snapshot.decidingApprovalId;

  if (
    snapshot.activeBlockedDomain === nextActiveBlockedDomain &&
    snapshot.allowingDomain === nextAllowingDomain &&
    snapshot.pendingApprovals === nextPendingApprovals &&
    snapshot.decidingApprovalId === nextDecidingApprovalId
  ) {
    return;
  }

  snapshot = {
    activeBlockedDomain: nextActiveBlockedDomain,
    allowingDomain: nextAllowingDomain,
    pendingApprovals: nextPendingApprovals,
    decidingApprovalId: nextDecidingApprovalId,
  };
  emit();
}

export async function allowBlockedEgressDomainViaApi(
  domain: string,
  locale: string,
  fetchImpl: typeof fetch = hubFetch,
): Promise<boolean> {
  const prefRes = await fetchImpl('/api/system/preferences');
  if (!prefRes.ok) return false;
  const prefJson = (await prefRes.json().catch(() => null)) as {
    ok?: boolean;
    preferences?: { network?: { allowedDomains?: unknown } };
  } | null;
  if (!prefJson || prefJson.ok === false) return false;
  const existing = prefJson.preferences?.network?.allowedDomains;
  if (!Array.isArray(existing)) return false;
  const cleanExisting = existing.filter((d): d is string => typeof d === 'string');
  const nextDomains = Array.from(new Set([...cleanExisting, domain]));
  const putRes = await fetchImpl('/api/system/preferences', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      language: locale,
      network: { mode: 'allowlist', allowedDomains: nextDomains },
    }),
  });
  if (!putRes.ok) return false;
  const putJson = (await putRes.json().catch(() => null)) as { ok?: boolean } | null;
  if (putJson && putJson.ok === false) return false;
  await fetchImpl('/api/system/egress/violations', { method: 'DELETE' }).catch(() => null);
  return true;
}

function isHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

export async function refreshEgressViolations(fetchImpl: typeof fetch = hubFetch): Promise<void> {
  if (typeof fetch !== 'function' && fetchImpl === hubFetch) return;
  if (inflightEgress) return inflightEgress;
  inflightEgress = (async () => {
    try {
      const res = await fetchImpl('/api/system/egress/violations?limit=5');
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        violations?: Array<{ host?: string; reason?: string }>;
      };
      if (!data.ok || !Array.isArray(data.violations)) return;
      const candidate = data.violations.find(
        (v) => v.reason === 'domain_not_allowlisted' && typeof v.host === 'string' && v.host.trim(),
      );
      polledBlockedDomain = candidate?.host?.trim() ?? null;
      if (polledBlockedDomain === null) {
        dismissedBlockedDomain = null;
      }
      updateSnapshot({ activeBlockedDomain: computeActiveBlockedDomain() });
    } catch {
      // Ignore transient offline/boot fetch errors
    } finally {
      inflightEgress = null;
    }
  })();
  return inflightEgress;
}

export async function refreshPendingApprovals(fetchImpl: typeof fetch = hubFetch): Promise<void> {
  if (approvalsEndpointUnsupported) return;
  if (typeof fetch !== 'function' && fetchImpl === hubFetch) return;
  if (inflightApprovals) return inflightApprovals;
  inflightApprovals = (async () => {
    const pollEpoch = approvalsMutationEpoch;
    try {
      const res = await fetchImpl('/api/connectors/approvals?status=pending');
      if (res.status === 404) {
        approvalsEndpointUnsupported = true;
        reconcileTimers();
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        approvals?: Array<NeedsYouApprovalItem & { status?: string }>;
        pending?: Array<NeedsYouApprovalItem & { status?: string }>;
        items?: Array<NeedsYouApprovalItem & { status?: string }>;
      };
      if (data?.ok === false) return;
      if (pollEpoch !== approvalsMutationEpoch) return;
      const list = data.approvals ?? data.pending ?? data.items ?? [];
      const next = Array.isArray(list)
        ? list.filter((item) => !item.status || item.status === 'pending')
        : [];
      updateSnapshot({ pendingApprovals: next });
    } catch {
      // Ignore transient offline/boot fetch errors
    } finally {
      inflightApprovals = null;
    }
  })();
  return inflightApprovals;
}

export async function allowBlockedDomain(
  domain: string,
  locale: string,
  fetchImpl: typeof fetch = hubFetch,
): Promise<boolean> {
  if (snapshot.allowingDomain) return false;
  updateSnapshot({ allowingDomain: true });
  try {
    const ok = await allowBlockedEgressDomainViaApi(domain, locale, fetchImpl);
    if (ok) {
      dismissedBlockedDomain = domain;
      polledBlockedDomain = null;
      updateSnapshot({ activeBlockedDomain: null });
    }
    return ok;
  } catch {
    return false;
  } finally {
    updateSnapshot({ allowingDomain: false });
  }
}

export function dismissBlockedDomain(domain: string): void {
  dismissedBlockedDomain = domain;
  updateSnapshot({ activeBlockedDomain: computeActiveBlockedDomain() });
}

export async function decideApprovalWithResult(
  id: string,
  decision: 'approve' | 'deny',
  fallbackError: string,
  fetchImpl: typeof fetch = hubFetch,
): Promise<HubMutationResult<Record<string, unknown>>> {
  if (snapshot.decidingApprovalId) {
    return { ok: false, error: fallbackError, status: 0 };
  }
  updateSnapshot({ decidingApprovalId: id });
  try {
    const result = await hubMutate<Record<string, unknown>>(
      `/api/connectors/approvals/${encodeURIComponent(id)}/decide`,
      {
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision }),
        },
        fallbackError,
        fetchImpl,
      },
    );
    if (result.ok) {
      approvalsMutationEpoch += 1;
      updateSnapshot({
        pendingApprovals: snapshot.pendingApprovals.filter((item) => item.id !== id),
      });
    }
    return result;
  } finally {
    updateSnapshot({ decidingApprovalId: null });
  }
}

export async function decideApproval(
  id: string,
  decision: 'approve' | 'deny',
  fetchImpl: typeof fetch = hubFetch,
): Promise<boolean> {
  const result = await decideApprovalWithResult(
    id,
    decision,
    'Failed to process approval decision.',
    fetchImpl,
  );
  return result.ok;
}

function handleVisibilityChange(): void {
  if (!isHidden()) {
    if (egressConsumers > 0) {
      void refreshEgressViolations();
    }
    if (approvalsConsumers > 0 && !approvalsEndpointUnsupported) {
      void refreshPendingApprovals();
    }
  }
  reconcileTimers();
}

function reconcileTimers(): void {
  if (typeof window === 'undefined') return;
  if (!visibilityWired && typeof document !== 'undefined') {
    visibilityWired = true;
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  if (egressConsumers <= 0 || isHidden()) {
    if (egressTimer !== null) {
      window.clearInterval(egressTimer);
      egressTimer = null;
    }
  } else if (egressTimer === null) {
    egressTimer = window.setInterval(() => {
      if (!isHidden()) {
        void refreshEgressViolations();
      }
    }, EGRESS_POLL_MS);
  }

  if (approvalsConsumers <= 0 || approvalsEndpointUnsupported || isHidden()) {
    if (approvalsTimer !== null) {
      window.clearInterval(approvalsTimer);
      approvalsTimer = null;
    }
  } else if (approvalsTimer === null) {
    approvalsTimer = window.setInterval(() => {
      if (!isHidden()) {
        void refreshPendingApprovals();
      }
    }, APPROVALS_POLL_MS);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getApprovalsSnapshot(): ApprovalsSnapshot {
  return snapshot;
}

export function useApprovalsStore(): ApprovalsSnapshot {
  return useSyncExternalStore(subscribe, getApprovalsSnapshot, getApprovalsSnapshot);
}

/**
 * Registers a single-instance polling lifecycle consumer for egress violations
 * and pending connector approvals. Automatically pauses when hidden, disabled,
 * or (for egress) when `pollEgress` is false (e.g. `egressMode === 'all'`).
 */
export function useApprovalsPollingLifecycle(options: ApprovalsPollingOptions = {}): void {
  const enabled = options.enabled ?? true;
  const pollEgress = enabled && (options.pollEgress ?? true);
  const pollApprovals = enabled && (options.pollApprovals ?? true);

  useEffect(() => {
    if (!pollEgress) return;
    egressConsumers += 1;
    if (!isHidden()) {
      void refreshEgressViolations();
    }
    reconcileTimers();
    return () => {
      egressConsumers = Math.max(0, egressConsumers - 1);
      if (egressConsumers === 0) {
        polledBlockedDomain = null;
        updateSnapshot({ activeBlockedDomain: null });
      }
      reconcileTimers();
    };
  }, [pollEgress]);

  useEffect(() => {
    if (!pollApprovals) return;
    approvalsConsumers += 1;
    if (!isHidden() && !approvalsEndpointUnsupported) {
      void refreshPendingApprovals();
    }
    reconcileTimers();
    return () => {
      approvalsConsumers = Math.max(0, approvalsConsumers - 1);
      reconcileTimers();
    };
  }, [pollApprovals]);
}

export function acquireApprovalsPollingLease(options: ApprovalsPollingOptions = {}): () => void {
  const enabled = options.enabled ?? true;
  const pollEgress = enabled && (options.pollEgress ?? true);
  const pollApprovals = enabled && (options.pollApprovals ?? true);

  if (pollEgress) {
    egressConsumers += 1;
    if (!isHidden()) {
      void refreshEgressViolations();
    }
  }
  if (pollApprovals) {
    approvalsConsumers += 1;
    if (!isHidden() && !approvalsEndpointUnsupported) {
      void refreshPendingApprovals();
    }
  }
  reconcileTimers();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (pollEgress) {
      egressConsumers = Math.max(0, egressConsumers - 1);
      if (egressConsumers === 0) {
        polledBlockedDomain = null;
        updateSnapshot({ activeBlockedDomain: null });
      }
    }
    if (pollApprovals) {
      approvalsConsumers = Math.max(0, approvalsConsumers - 1);
    }
    reconcileTimers();
  };
}

export function resetApprovalsStore(): void {
  if (typeof window !== 'undefined') {
    if (egressTimer !== null) {
      window.clearInterval(egressTimer);
      egressTimer = null;
    }
    if (approvalsTimer !== null) {
      window.clearInterval(approvalsTimer);
      approvalsTimer = null;
    }
  }
  if (visibilityWired && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    visibilityWired = false;
  }
  egressConsumers = 0;
  approvalsConsumers = 0;
  inflightEgress = null;
  inflightApprovals = null;
  approvalsMutationEpoch = 0;
  polledBlockedDomain = null;
  dismissedBlockedDomain = null;
  approvalsEndpointUnsupported = false;
  snapshot = {
    activeBlockedDomain: null,
    allowingDomain: false,
    pendingApprovals: [],
    decidingApprovalId: null,
  };
  emit();
}
