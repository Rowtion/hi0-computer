export type DesktopNotificationCategory =
  | 'completions'
  | 'errors'
  | 'budgetStops'
  | 'approvals';

export type DesktopNotificationEventKind =
  | 'task_completed'
  | 'task_failed'
  | 'budget_stopped'
  | 'awaiting_human'
  | 'folder_approval';

export type DesktopNotificationTargetView = 'session' | 'approval' | 'folder_approval';

export interface DesktopNotificationPreferences {
  enabled: boolean;
  completions: boolean;
  errors: boolean;
  budgetStops: boolean;
  approvals: boolean;
}

export const DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES: DesktopNotificationPreferences = {
  enabled: true,
  completions: true,
  errors: true,
  budgetStops: true,
  approvals: true,
};

export interface DesktopNotificationEvent {
  id: string;
  kind: DesktopNotificationEventKind;
  category: DesktopNotificationCategory;
  title: string;
  body: string;
  sessionId?: string;
  approvalId?: string;
  targetView?: DesktopNotificationTargetView;
  timestamp: number;
  isRollup?: boolean;
  rollupCount?: number;
}

export interface DesktopNotificationClickTarget {
  sessionId?: string | null;
  approvalId?: string | null;
  targetView?: DesktopNotificationTargetView | null;
}

export function categoryForNotificationKind(
  kind: DesktopNotificationEventKind,
): DesktopNotificationCategory {
  switch (kind) {
    case 'task_completed':
      return 'completions';
    case 'task_failed':
      return 'errors';
    case 'budget_stopped':
      return 'budgetStops';
    case 'awaiting_human':
    case 'folder_approval':
      return 'approvals';
  }
}

export function normalizeDesktopNotificationPreferences(
  raw: unknown,
  fallback: DesktopNotificationPreferences = DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
): DesktopNotificationPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...fallback };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : fallback.enabled,
    completions: typeof obj.completions === 'boolean' ? obj.completions : fallback.completions,
    errors: typeof obj.errors === 'boolean' ? obj.errors : fallback.errors,
    budgetStops: typeof obj.budgetStops === 'boolean' ? obj.budgetStops : fallback.budgetStops,
    approvals: typeof obj.approvals === 'boolean' ? obj.approvals : fallback.approvals,
  };
}
