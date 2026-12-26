import { useCallback, useEffect, useState } from 'react';
import { tSettings, useI18nNamespace } from '../i18n';
import { hubFetch } from './hub-auth';
import {
  normalizeHubNetworkError,
  parseHubJsonResponse,
  resolveHubErrorMessage,
} from './hub-response';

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
  useI18nNamespace('settings');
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
    try {
      const res = await hubFetch('/api/system/update-download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: info.latestVersion,
          url: info.downloadUrl,
          sha256: info.sha256 ?? null,
          sizeBytes: info.sizeBytes ?? null,
        }),
      });
      const parsed = await parseHubJsonResponse<{
        ok?: boolean;
        updater?: Hi0AppUpdateSnapshot;
      }>(res);
      if (parsed.ok && parsed.data.updater) {
        setUpdater(parsed.data.updater);
        return true;
      }
      const apiErr = parsed.ok
        ? { status: parsed.status, errorCode: 'INVALID_RESPONSE', retryable: true }
        : parsed.error;
      setUpdater({
        phase: 'error',
        targetVersion: info.latestVersion,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
        stagedAppPath: null,
        error: resolveHubErrorMessage(apiErr, 'settings.update.errorStartDownload'),
        errorCode: apiErr.errorCode,
        errorDetail: apiErr.detail ?? null,
        retryable: apiErr.retryable,
        updatedAt: Date.now(),
      });
      return false;
    } catch (err) {
      const netErr = normalizeHubNetworkError(err);
      setUpdater({
        phase: 'error',
        targetVersion: info.latestVersion,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
        stagedAppPath: null,
        error: tSettings('settings.update.errorNetworkDownload'),
        errorCode: netErr.errorCode,
        errorDetail: netErr.detail ?? null,
        retryable: true,
        updatedAt: Date.now(),
      });
      return false;
    }
  }, []);

  const applyAndRestart = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/update-apply', { method: 'POST' });
      const parsed = await parseHubJsonResponse<{
        ok?: boolean;
        updater?: Hi0AppUpdateSnapshot;
      }>(res);
      if (parsed.ok && parsed.data.updater) {
        setUpdater(parsed.data.updater);
        window.setTimeout(() => {
          window.hi0Native?.quitForUpdate?.();
        }, 120);
        return true;
      }
      const apiErr = parsed.ok
        ? { status: parsed.status, errorCode: 'UPDATE_APPLY_FAILED', retryable: true }
        : parsed.error;
      setUpdater((prev) => ({
        phase: 'error',
        targetVersion: prev?.targetVersion ?? null,
        downloadedBytes: prev?.downloadedBytes ?? 0,
        totalBytes: prev?.totalBytes ?? 0,
        percent: prev?.percent ?? 0,
        speedBps: 0,
        stagedAppPath: apiErr.retryable ? (prev?.stagedAppPath ?? null) : null,
        error: resolveHubErrorMessage(apiErr, 'settings.update.errorApply'),
        errorCode: apiErr.errorCode,
        errorDetail: apiErr.detail ?? null,
        retryable: apiErr.retryable,
        updatedAt: Date.now(),
      }));
      return false;
    } catch (err) {
      const netErr = normalizeHubNetworkError(err);
      setUpdater((prev) => ({
        phase: 'error',
        targetVersion: prev?.targetVersion ?? null,
        downloadedBytes: prev?.downloadedBytes ?? 0,
        totalBytes: prev?.totalBytes ?? 0,
        percent: prev?.percent ?? 0,
        speedBps: 0,
        stagedAppPath: prev?.stagedAppPath ?? null,
        error: tSettings('settings.update.errorNetworkApply'),
        errorCode: netErr.errorCode,
        errorDetail: netErr.detail ?? null,
        retryable: true,
        updatedAt: Date.now(),
      }));
      return false;
    }
  }, []);

  return { updater, canSelfUpdate, startDownload, applyAndRestart, refreshStatus };
}

export async function openUpdateExternalUrl(url: string) {
  try {
    const res = await hubFetch('/api/system/open-external', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (res.ok) return;
  } catch {
    // Fallback to browser window
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
