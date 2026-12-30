import { useCallback, useEffect, useState } from 'react';
import { t } from '../i18n';
import { hubFetch } from './hub-auth';
import { hubMutate } from './hub-mutation';
import {
  parseHubJsonResponse,
  resolveHubErrorMessage,
  type HubApiError,
} from './hub-response';

function toUpdaterApiError(
  status: number,
  errorRecord: Record<string, unknown> | null,
  fallbackCode: string,
  errorText: string,
): HubApiError {
  if (status === 0) {
    return {
      status: 0,
      errorCode: 'NETWORK_ERROR',
      retryable: true,
      detail: errorText,
    };
  }
  const errorCode =
    typeof errorRecord?.errorCode === 'string' && errorRecord.errorCode.trim().length > 0
      ? errorRecord.errorCode.trim()
      : status >= 500
        ? 'HUB_UNAVAILABLE'
        : status >= 200 && status < 300
          ? fallbackCode
          : 'INVALID_RESPONSE';
  const retryable =
    typeof errorRecord?.retryable === 'boolean'
      ? errorRecord.retryable
      : status === 409 || status === 429 || status >= 500 || (status >= 200 && status < 300);
  const serverMsg =
    typeof errorRecord?.error === 'string' && errorRecord.error.trim().length > 0
      ? errorRecord.error.trim()
      : undefined;
  return {
    status,
    errorCode,
    retryable,
    detail: serverMsg ? `HTTP ${status} [${errorCode}]: ${serverMsg}` : `HTTP ${status} [${errorCode}]`,
  };
}

export interface Hi0UpdateInfo {
  ok: boolean;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  canSelfUpdate?: boolean;
  prerelease: boolean;
  releaseName: string | null;
  releaseUrl: string;
  downloadUrl: string;
  sha256?: string | null;
  sizeBytes?: number | null;
  publishedAt: string | null;
  notes: string | null;
  checkedAt: number;
  error?: string;
}

export interface Hi0AppUpdateSnapshot {
  phase: 'idle' | 'downloading' | 'verifying' | 'ready_to_restart' | 'applying' | 'error';
  targetVersion: string | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  stagedAppPath: string | null;
  error: string | null;
  errorCode?: string | null;
  errorDetail?: string | null;
  retryable?: boolean;
  updatedAt: number;
}

export function formatUpdateSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  const mbps = bps / (1024 * 1024);
  if (mbps >= 1) return `${mbps.toFixed(1)} MB/s`;
  return `${Math.round(bps / 1024)} KB/s`;
}

export function useInAppUpdater(active: boolean) {
  const [updater, setUpdater] = useState<Hi0AppUpdateSnapshot | null>(null);
  const [canSelfUpdate, setCanSelfUpdate] = useState(false);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/update-status');
      const parsed = await parseHubJsonResponse<{
        ok?: boolean;
        canSelfUpdate?: boolean;
        updater?: Hi0AppUpdateSnapshot;
      }>(res);
      if (parsed.ok) {
        if (typeof parsed.data.canSelfUpdate === 'boolean') {
          setCanSelfUpdate(parsed.data.canSelfUpdate);
        }
        if (parsed.data.updater) {
          setUpdater(parsed.data.updater);
        }
      }
    } catch {
      // Ignore transient errors
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void refreshStatus();
  }, [active, refreshStatus]);

  useEffect(() => {
    if (!active || (updater?.phase !== 'downloading' && updater?.phase !== 'verifying')) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, 350);
    return () => window.clearInterval(timer);
  }, [active, updater?.phase, refreshStatus]);

  const startDownload = useCallback(async (info: Hi0UpdateInfo) => {
    let errorRecord: Record<string, unknown> | null = null;
    const result = await hubMutate<{
      ok?: boolean;
      updater?: Hi0AppUpdateSnapshot;
    }>('/api/system/update-download', {
      method: 'POST',
      json: {
        version: info.latestVersion,
        url: info.downloadUrl,
        sha256: info.sha256 ?? null,
        sizeBytes: info.sizeBytes ?? null,
      },
      validate: (d) => Boolean(d && typeof d === 'object' && (d as { updater?: unknown }).updater),
      onErrorPayload: (record) => {
        errorRecord = record;
      },
    });
    if (result.ok && result.data.updater) {
      setUpdater(result.data.updater);
      return true;
    }
    const apiErr = toUpdaterApiError(
      result.status,
      errorRecord,
      'INVALID_RESPONSE',
      result.ok ? '' : result.error,
    );
    setUpdater({
      phase: 'error',
      targetVersion: info.latestVersion,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      stagedAppPath: null,
      error:
        result.status === 0
          ? t('settings.update.errorNetworkDownload')
          : resolveHubErrorMessage(apiErr, 'settings.update.errorStartDownload'),
      errorCode: apiErr.errorCode,
      errorDetail: apiErr.detail ?? null,
      retryable: apiErr.retryable,
      updatedAt: Date.now(),
    });
    return false;
  }, []);

  const applyAndRestart = useCallback(async () => {
    let errorRecord: Record<string, unknown> | null = null;
    const result = await hubMutate<{
      ok?: boolean;
      updater?: Hi0AppUpdateSnapshot;
    }>('/api/system/update-apply', {
      method: 'POST',
      validate: (d) => Boolean(d && typeof d === 'object' && (d as { updater?: unknown }).updater),
      onErrorPayload: (record) => {
        errorRecord = record;
      },
    });
    if (result.ok && result.data.updater) {
      setUpdater(result.data.updater);
      window.setTimeout(() => {
        window.hi0Native?.quitForUpdate?.();
      }, 120);
      return true;
    }
    const apiErr = toUpdaterApiError(
      result.status,
      errorRecord,
      'UPDATE_APPLY_FAILED',
      result.ok ? '' : result.error,
    );
    setUpdater((prev) => ({
      phase: 'error',
      targetVersion: prev?.targetVersion ?? null,
      downloadedBytes: prev?.downloadedBytes ?? 0,
      totalBytes: prev?.totalBytes ?? 0,
      percent: prev?.percent ?? 0,
      speedBps: 0,
      stagedAppPath:
        result.status === 0 || apiErr.retryable ? (prev?.stagedAppPath ?? null) : null,
      error:
        result.status === 0
          ? t('settings.update.errorNetworkApply')
          : resolveHubErrorMessage(apiErr, 'settings.update.errorApply'),
      errorCode: apiErr.errorCode,
      errorDetail: apiErr.detail ?? null,
      retryable: apiErr.retryable,
      updatedAt: Date.now(),
    }));
    return false;
  }, []);

  return { updater, canSelfUpdate, startDownload, applyAndRestart, refreshStatus };
}

export async function openUpdateExternalUrl(url: string) {
  const result = await hubMutate('/api/system/open-external', {
    method: 'POST',
    json: { url },
  });
  if (result.ok) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}
