const STAGED_UPDATE_DISMISS_STORAGE_KEY = 'hi0.stagedRuntimeUpdate.dismissedVersion';
const FALLBACK_STAGED_VERSION_TOKEN = '__staged__';

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getDefaultSessionStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // Ignore restricted storage contexts
  }
  return null;
}

export function getStagedUpdateVersionToken(version: string | null | undefined): string {
  const trimmed = typeof version === 'string' ? version.trim() : '';
  return trimmed || FALLBACK_STAGED_VERSION_TOKEN;
}

export function readDismissedStagedUpdateToken(storage?: StorageLike | null): string | null {
  const target = storage === undefined ? getDefaultSessionStorage() : storage;
  if (!target) return null;
  try {
    const value = target.getItem(STAGED_UPDATE_DISMISS_STORAGE_KEY);
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

export function writeDismissedStagedUpdateToken(
  token: string | null,
  storage?: StorageLike | null,
): void {
  const target = storage === undefined ? getDefaultSessionStorage() : storage;
  if (!target) return;
  try {
    if (token) {
      target.setItem(STAGED_UPDATE_DISMISS_STORAGE_KEY, token);
    } else {
      target.removeItem(STAGED_UPDATE_DISMISS_STORAGE_KEY);
    }
  } catch {
    // Ignore storage write failures
  }
}

export interface StagedRuntimePillVisibilityInput {
  stagedUpdateReady: boolean;
  stagedUpdateVersion: string | null;
  restartingRuntimeUpdate: boolean;
  dismissedToken: string | null;
  suppressed?: boolean;
}

export function shouldShowStagedRuntimePill(input: StagedRuntimePillVisibilityInput): boolean {
  if (input.suppressed) return false;
  if (input.restartingRuntimeUpdate) return true;
  if (!input.stagedUpdateReady) return false;
  const currentToken = getStagedUpdateVersionToken(input.stagedUpdateVersion);
  return input.dismissedToken !== currentToken;
}

export interface UpdateBadgeSummary {
  count: number;
  hasAnyUpdate: boolean;
  hasAppUpdate: boolean;
  hasStagedRuntimeUpdate: boolean;
  appLatestVersion: string | null;
  stagedRuntimeVersion: string | null;
}

export function computeUpdateBadgeSummary(input: {
  hasAppUpdate: boolean;
  appLatestVersion?: string | null;
  hasStagedRuntimeUpdate: boolean;
  stagedRuntimeVersion?: string | null;
}): UpdateBadgeSummary {
  const appLatestVersion =
    input.hasAppUpdate && typeof input.appLatestVersion === 'string' && input.appLatestVersion.trim()
      ? input.appLatestVersion.trim()
      : null;
  const stagedRuntimeVersion =
    input.hasStagedRuntimeUpdate &&
    typeof input.stagedRuntimeVersion === 'string' &&
    input.stagedRuntimeVersion.trim()
      ? input.stagedRuntimeVersion.trim()
      : null;
  const count = (input.hasAppUpdate ? 1 : 0) + (input.hasStagedRuntimeUpdate ? 1 : 0);
  return {
    count,
    hasAnyUpdate: count > 0,
    hasAppUpdate: input.hasAppUpdate,
    hasStagedRuntimeUpdate: input.hasStagedRuntimeUpdate,
    appLatestVersion,
    stagedRuntimeVersion,
  };
}
