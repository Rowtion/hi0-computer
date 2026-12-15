import { useCallback, useEffect, useState } from 'react';
import { t } from '../i18n';
import { hubFetch } from './hub-auth';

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
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        canSelfUpdate?: boolean;
        updater?: Hi0AppUpdateSnapshot;
      };
      if (data.ok) {
        if (typeof data.canSelfUpdate === 'boolean') setCanSelfUpdate(data.canSelfUpdate);
        if (data.updater) setUpdater(data.updater);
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
      const data = (await res.json()) as {
        ok?: boolean;
        updater?: Hi0AppUpdateSnapshot;
        error?: string;
      };
      if (res.ok && data.ok && data.updater) {
        setUpdater(data.updater);
        return true;
      }
      setUpdater({
        phase: 'error',
        targetVersion: info.latestVersion,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
        stagedAppPath: null,
        error: data.error || t('settings.update.errorStartDownload'),
        updatedAt: Date.now(),
      });
      return false;
    } catch {
      setUpdater({
        phase: 'error',
        targetVersion: info.latestVersion,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
        stagedAppPath: null,
        error: t('settings.update.errorNetworkDownload'),
        updatedAt: Date.now(),
      });
      return false;
    }
  }, []);

  const applyAndRestart = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/update-apply', { method: 'POST' });
      const data = (await res.json()) as {
        ok?: boolean;
        updater?: Hi0AppUpdateSnapshot;
        error?: string;
      };
      if (res.ok && data.ok && data.updater) {
        setUpdater(data.updater);
        window.setTimeout(() => {
          window.hi0Native?.quitForUpdate?.();
        }, 120);
        return true;
      }
      setUpdater((prev) => ({
        phase: 'error',
        targetVersion: prev?.targetVersion ?? null,
        downloadedBytes: prev?.downloadedBytes ?? 0,
        totalBytes: prev?.totalBytes ?? 0,
        percent: prev?.percent ?? 0,
        speedBps: 0,
        stagedAppPath: null,
        error: data.error || t('settings.update.errorApply'),
        updatedAt: Date.now(),
      }));
      return false;
    } catch {
      setUpdater((prev) => ({
        phase: 'error',
        targetVersion: prev?.targetVersion ?? null,
        downloadedBytes: prev?.downloadedBytes ?? 0,
        totalBytes: prev?.totalBytes ?? 0,
        percent: prev?.percent ?? 0,
        speedBps: 0,
        stagedAppPath: null,
        error: t('settings.update.errorNetworkApply'),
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
