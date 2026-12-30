import type { ManagedDesktopDigestItem, ManagedSessionStatus } from '@hi0/protocol';

type DesktopStatusKey =
  | 'running'
  | 'waiting_human'
  | 'error'
  | 'cancelled'
  | 'delivered'
  | 'idle';

export interface DesktopStatusPresentation {
  key: DesktopStatusKey;
  dotStatus: DesktopStatusKey;
  isActive: boolean;
  shortLabel: string;
  terminalSummary: string | null;
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

export function isRunningOrWaitingStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'waiting_human' || status === 'waiting_question';
}

/**
 * Resolves a managed desktop session's protocol status and artifact delivery state
 * into a single canonical presentation model shared by the top workspace strip,
 * execution flow pill/popover, and Mission Control cards.
 */
export function resolveDesktopStatus(
  status: ManagedSessionStatus | string | undefined,
  hasArtifact: boolean,
  translate: TranslateFn,
): DesktopStatusPresentation {
  if (status === 'running') {
    return {
      key: 'running',
      dotStatus: 'running',
      isActive: true,
      shortLabel: translate('workspaceStrip.runningLabel'),
      terminalSummary: null,
    };
  }
  if (status === 'waiting_human' || status === 'waiting_question') {
    return {
      key: 'waiting_human',
      dotStatus: 'waiting_human',
      isActive: true,
      shortLabel: translate('workspaceStrip.waitingLabel'),
      terminalSummary: null,
    };
  }
  if (status === 'error') {
    return {
      key: 'error',
      dotStatus: 'error',
      isActive: false,
      shortLabel: translate('workspaceStrip.failedLabel'),
      terminalSummary: translate('workspaceStrip.terminalSummaryError'),
    };
  }
  if (status === 'cancelled') {
    return {
      key: 'cancelled',
      dotStatus: 'cancelled',
      isActive: false,
      shortLabel: translate('workspaceStrip.stoppedLabel'),
      terminalSummary: translate('workspaceStrip.terminalSummaryCancelled'),
    };
  }
  if (hasArtifact) {
    return {
      key: 'delivered',
      dotStatus: 'delivered',
      isActive: false,
      shortLabel: translate('workspaceStrip.deliveredLabel'),
      terminalSummary: translate('workspaceStrip.terminalSummaryDelivered'),
    };
  }
  return {
    key: 'idle',
    dotStatus: 'idle',
    isActive: false,
    shortLabel: translate('workspaceStrip.completedLabel'),
    terminalSummary: translate('workspaceStrip.terminalSummaryCompleted'),
  };
}

export function resolveExternalDesktopStatus(
  status: ManagedDesktopDigestItem['status'] | string | undefined,
  translate: TranslateFn,
): DesktopStatusPresentation {
  if (status === 'running') {
    return {
      key: 'running',
      dotStatus: 'running',
      isActive: true,
      shortLabel: translate('workspaceStrip.runningLabel'),
      terminalSummary: null,
    };
  }
  if (status === 'waiting_human' || status === 'waiting_question') {
    return {
      key: 'waiting_human',
      dotStatus: 'waiting_human',
      isActive: true,
      shortLabel: translate('workspaceStrip.waitingLabel'),
      terminalSummary: null,
    };
  }
  if (status === 'error') {
    return {
      key: 'error',
      dotStatus: 'error',
      isActive: false,
      shortLabel: translate('workspaceStrip.failedLabel'),
      terminalSummary: translate('workspaceStrip.terminalSummaryError'),
    };
  }
  if (status === 'cancelled') {
    return {
      key: 'cancelled',
      dotStatus: 'cancelled',
      isActive: false,
      shortLabel: translate('workspaceStrip.stoppedLabel'),
      terminalSummary: translate('workspaceStrip.terminalSummaryCancelled'),
    };
  }
  return {
    key: 'idle',
    dotStatus: 'idle',
    isActive: false,
    shortLabel: translate('drawer.state.hi0Ready'),
    terminalSummary: null,
  };
}

export function getExternalDesktopId(ext: ManagedDesktopDigestItem): string {
  return ext.sessionId.startsWith('ext:') ? ext.sessionId : `ext:${ext.client ?? ext.sessionId}`;
}
