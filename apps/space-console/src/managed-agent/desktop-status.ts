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

export function getExternalDesktopId(ext: ManagedDesktopDigestItem): string {
  return ext.sessionId.startsWith('ext:') ? ext.sessionId : `ext:${ext.client ?? ext.sessionId}`;
}

/**
 * Keeps the top workspace strip compact by showing at most `maxInline` external desktops
 * inline while exposing the rest in an overflow menu. If the currently active external
 * desktop sits past `maxInline - 1`, it is promoted into the last inline slot.
 */
export function partitionExternalDesktops(
  externalDesktops: readonly ManagedDesktopDigestItem[],
  activeDesktopId: string,
  maxInline = 4,
): {
  inline: readonly ManagedDesktopDigestItem[];
  overflow: readonly ManagedDesktopDigestItem[];
} {
  if (externalDesktops.length <= maxInline) {
    return { inline: externalDesktops, overflow: [] };
  }

  const activeIdx = externalDesktops.findIndex(
    (ext) => getExternalDesktopId(ext) === activeDesktopId,
  );

  if (activeIdx >= maxInline) {
    const promoted = externalDesktops[activeIdx]!;
    const inline = [...externalDesktops.slice(0, maxInline - 1), promoted];
    const overflow = [
      externalDesktops[maxInline - 1]!,
      ...externalDesktops.slice(maxInline, activeIdx),
      ...externalDesktops.slice(activeIdx + 1),
    ];
    return { inline, overflow };
  }

  return {
    inline: externalDesktops.slice(0, maxInline),
    overflow: externalDesktops.slice(maxInline),
  };
}
