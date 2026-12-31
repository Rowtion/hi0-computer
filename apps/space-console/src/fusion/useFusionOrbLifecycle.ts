import type { TakeoverCredentialSaveOfferDto, WaitingOnYouDecisionCardDto } from '@hi0/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { hubFetch } from '../lib/hub-auth';
import type { ManagedSessionSummary } from '../managed-agent/types';
import type { FusionBudgetCheckpoint } from './FusionDecisionCapsule';
import type { FusionArtifactArrival } from './useFusionControlEvents';

const DONE_BEAT_MS = 2_400;
const ARTIFACT_AUTO_DISMISS_MS = 20_000;
const VAULT_OFFER_RETURN_DELAY_MS = 5_000;
const DROP_ERROR_AUTO_CLEAR_MS = 8_000;

interface UseFusionOrbLifecycleOptions {
  controlState: string;
  agentActivity: string | null;
  latestArtifact: FusionArtifactArrival | null;
  clearLatestArtifact: () => void;
  vaultSaveOffer: TakeoverCredentialSaveOfferDto | null;
  clearVaultSaveOffer: () => void;
  budgetCheckpoint: FusionBudgetCheckpoint | null;
  pendingDecisionCard: WaitingOnYouDecisionCardDto | null;
  runningSessions: readonly ManagedSessionSummary[];
  hasError: boolean;
  needsHuman: boolean;
  liveVoiceActive: boolean;
  liveActivityPhase: 'idle' | 'browsing' | 'synthesizing';
  viewportOpen: boolean;
  viewportDismissedByUser: boolean;
  dropError: string | null;
  fallbackWorkingLabel: string;
  onAutoOpenViewport: () => void;
  onResetViewportDismissed: () => void;
  onClearDropError: () => void;
  onTasksEmptied: () => void;
}

export function useFusionOrbLifecycle({
  controlState,
  agentActivity,
  latestArtifact,
  clearLatestArtifact,
  vaultSaveOffer,
  clearVaultSaveOffer,
  budgetCheckpoint,
  pendingDecisionCard,
  runningSessions,
  hasError,
  needsHuman,
  liveVoiceActive,
  liveActivityPhase,
  viewportOpen,
  viewportDismissedByUser,
  dropError,
  fallbackWorkingLabel,
  onAutoOpenViewport,
  onResetViewportDismissed,
  onClearDropError,
  onTasksEmptied,
}: UseFusionOrbLifecycleOptions) {
  const [doneBeatTitle, setDoneBeatTitle] = useState<string | null>(null);
  const [vaultOfferReady, setVaultOfferReady] = useState(true);
  const [browserTabTitle, setBrowserTabTitle] = useState<string>('');
  const [browserHasActiveTab, setBrowserHasActiveTab] = useState(false);

  const prevActiveTaskCountRef = useRef(0);
  const lastRunningTaskTitleRef = useRef<string | null>(null);
  const prevControlStateRef = useRef<string>('AGENT_CONTROL');
  const lastTakeoverReturnAtRef = useRef(0);

  const activeTaskCount = runningSessions.length;
  const firstRunningTitle = runningSessions[0]?.title || null;
  const clearDoneBeat = useCallback(() => setDoneBeatTitle(null), []);

  // Trigger brief 2.4s "Done" settle confirmation beat when a running task completes cleanly
  useEffect(() => {
    if (activeTaskCount > 0) {
      lastRunningTaskTitleRef.current = firstRunningTitle || fallbackWorkingLabel;
      setDoneBeatTitle(null);
      prevActiveTaskCountRef.current = activeTaskCount;
      return;
    }
    const hadRunningTasks = prevActiveTaskCountRef.current > 0;
    prevActiveTaskCountRef.current = 0;
    if (hadRunningTasks) {
      onTasksEmptied();
      if (!hasError && !needsHuman && !budgetCheckpoint && !pendingDecisionCard) {
        setDoneBeatTitle(lastRunningTaskTitleRef.current || fallbackWorkingLabel);
      }
    }
  }, [
    activeTaskCount,
    budgetCheckpoint,
    fallbackWorkingLabel,
    firstRunningTitle,
    hasError,
    needsHuman,
    onTasksEmptied,
    pendingDecisionCard,
  ]);

  // Dedicated auto-clear timer for Done beat so post-completion session metadata updates never cancel it
  useEffect(() => {
    if (!doneBeatTitle) return;
    const timer = window.setTimeout(() => setDoneBeatTitle(null), DONE_BEAT_MS);
    return () => window.clearTimeout(timer);
  }, [doneBeatTitle]);

  // Gentle 20s auto-dismiss timer for latestArtifact arrival so it never sticks open forever
  useEffect(() => {
    if (!latestArtifact) return;
    const timer = window.setTimeout(() => {
      clearLatestArtifact();
    }, ARTIFACT_AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [clearLatestArtifact, latestArtifact]);

  // Track takeover return timestamp and gate TakeoverCredentialSaveOffer by 5s grace window
  useEffect(() => {
    if (prevControlStateRef.current === 'HUMAN_TAKEOVER' && controlState === 'AGENT_CONTROL') {
      lastTakeoverReturnAtRef.current = Date.now();
    }
    prevControlStateRef.current = controlState;
  }, [controlState]);

  useEffect(() => {
    if (!vaultSaveOffer) {
      setVaultOfferReady(false);
      return;
    }
    const now = Date.now();
    const waitMs =
      lastTakeoverReturnAtRef.current > 0
        ? Math.max(0, lastTakeoverReturnAtRef.current + VAULT_OFFER_RETURN_DELAY_MS - now)
        : 0;
    let readyTimer: number | null = null;
    if (waitMs > 0) {
      setVaultOfferReady(false);
      readyTimer = window.setTimeout(() => setVaultOfferReady(true), waitMs);
    } else {
      setVaultOfferReady(true);
    }
    let expireTimer: number | null = null;
    if (vaultSaveOffer.expiresAt && vaultSaveOffer.expiresAt > now) {
      expireTimer = window.setTimeout(
        () => clearVaultSaveOffer(),
        vaultSaveOffer.expiresAt - now,
      );
    }
    return () => {
      if (readyTimer !== null) window.clearTimeout(readyTimer);
      if (expireTimer !== null) window.clearTimeout(expireTimer);
    };
  }, [clearVaultSaveOffer, vaultSaveOffer]);

  useEffect(() => {
    if (!dropError) return;
    const timer = window.setTimeout(() => onClearDropError(), DROP_ERROR_AUTO_CLEAR_MS);
    return () => window.clearTimeout(timer);
  }, [dropError, onClearDropError]);

  // Auto-show compact passive Live Viewport while AI actively operates the browser
  useEffect(() => {
    const aiWorkingInBrowser =
      controlState === 'AGENT_CONTROL' &&
      (liveActivityPhase === 'browsing' || Boolean(agentActivity) || activeTaskCount > 0);
    if (aiWorkingInBrowser && browserHasActiveTab && !viewportDismissedByUser) {
      onAutoOpenViewport();
    }
    if (!aiWorkingInBrowser && !browserHasActiveTab) {
      onResetViewportDismissed();
    }
  }, [
    activeTaskCount,
    agentActivity,
    browserHasActiveTab,
    controlState,
    liveActivityPhase,
    onAutoOpenViewport,
    onResetViewportDismissed,
    viewportDismissedByUser,
  ]);

  // Poll lightweight browser status only while tasks/voice/viewport are active
  useEffect(() => {
    if (!liveVoiceActive && activeTaskCount === 0 && !viewportOpen) return;
    let stopped = false;
    const probe = async () => {
      try {
        const res = await hubFetch('/api/browser/status');
        if (!res.ok || stopped) return;
        const data = (await res.json()) as {
          running?: boolean;
          tabCount?: number;
          activeTitle?: string;
        };
        if (stopped) return;
        setBrowserHasActiveTab(Boolean(data.running && (data.tabCount ?? 0) > 0));
        if (typeof data.activeTitle === 'string' && data.activeTitle.trim()) {
          setBrowserTabTitle(data.activeTitle.trim());
        }
      } catch {
        // Non-fatal probe error
      }
    };
    void probe();
    const timer = window.setInterval(() => void probe(), 2_500);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [activeTaskCount, liveVoiceActive, viewportOpen]);

  return {
    doneBeatTitle,
    clearDoneBeat,
    visibleVaultSaveOffer: vaultOfferReady ? vaultSaveOffer : null,
    browserTabTitle,
    browserHasActiveTab,
    setBrowserTabTitle,
    setBrowserHasActiveTab,
  };
}
