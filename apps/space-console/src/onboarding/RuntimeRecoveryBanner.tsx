import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, LoaderCircle, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { resolveDownloadPercent } from './onboarding-gate';
import './runtime-recovery-banner.css';

export interface RecoveryBootstrapSnapshot {
  phase: string;
  ready: boolean;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps?: number;
  error: string | null;
  errorCode?: string | null;
}

export interface RuntimeRecoveryBannerProps {
  active: boolean;
  resetting?: boolean;
  initialSnapshot?: RecoveryBootstrapSnapshot | null;
  onOpenSettings: () => void;
  onReady: () => void;
}

function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function resolveRecoveryBarPercent(snap: RecoveryBootstrapSnapshot | null): number {
  if (!snap) return 8;
  if (snap.ready || snap.phase === 'ready') return 100;
  switch (snap.phase) {
    case 'idle':
    case 'checking':
      return 10;
    case 'need_container_cli':
      return 14;
    case 'starting_engine':
      return 18;
    case 'downloading': {
      const pct = resolveDownloadPercent(snap, true);
      return pct !== null ? Math.max(12, Math.min(88, pct)) : 20;
    }
    case 'verifying':
      return 90;
    case 'importing':
      return 94;
    case 'starting_vm':
      return 97;
    case 'error':
      return Math.max(14, Math.min(95, Math.round(snap.percent || 14)));
    default:
      return 15;
  }
}

export function RuntimeRecoveryBanner({
  active,
  resetting = false,
  initialSnapshot = null,
  onOpenSettings,
  onReady,
}: RuntimeRecoveryBannerProps) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<RecoveryBootstrapSnapshot | null>(initialSnapshot);
  const [retrying, setRetrying] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  const isReady = Boolean(snapshot?.ready || snapshot?.phase === 'ready');
  const isError = snapshot?.phase === 'error' || snapshot?.phase === 'need_container_cli';

  // Poll /api/system/bootstrap while active, stopping immediately on ready or VM reset
  useEffect(() => {
    if (!active || resetting || isReady) return;
    let cancelled = false;
    let timer: number | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    const poll = async () => {
      try {
        const res = await hubFetch('/api/system/bootstrap');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          ok?: boolean;
          bootstrap?: RecoveryBootstrapSnapshot;
        };
        if (cancelled || !data.ok || !data.bootstrap) return;
        setSnapshot(data.bootstrap);
        if (data.bootstrap.ready || data.bootstrap.phase === 'ready') {
          stopTimer();
          onReadyRef.current();
        }
      } catch {
        // Retry on next interval
      }
    };

    void poll();
    timer = window.setInterval(() => {
      void poll();
    }, 650);

    return () => {
      cancelled = true;
      stopTimer();
    };
  }, [active, resetting, isReady]);

  const handleRetry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      const res = await hubFetch('/api/system/bootstrap/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceRetry: true }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        bootstrap?: RecoveryBootstrapSnapshot;
      };
      if (data.ok && data.bootstrap) {
        setSnapshot(data.bootstrap);
        if (data.bootstrap.ready || data.bootstrap.phase === 'ready') {
          onReady();
        }
      }
    } catch {
      // Next poll will reflect status
    } finally {
      setRetrying(false);
    }
  }, [onReady, retrying]);

  if (!active || resetting) return null;

  const phase = snapshot?.phase ?? 'checking';
  const downloadPct = resolveDownloadPercent(snapshot, true);
  const barPercent = resolveRecoveryBarPercent(snapshot);

  const checkDone =
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'importing' ||
    phase === 'starting_vm' ||
    isReady;

  const hasByteTotals =
    snapshot !== null &&
    Number.isFinite(snapshot.totalBytes) &&
    snapshot.totalBytes > 0 &&
    Number.isFinite(snapshot.downloadedBytes) &&
    snapshot.downloadedBytes >= 0;

  const activeStepLabel =
    phase === 'downloading'
      ? hasByteTotals
        ? `${t('onboarding.os.taskDownload')} — ${formatMegabytes(snapshot.downloadedBytes)} / ${formatMegabytes(snapshot.totalBytes)}`
        : t('onboarding.os.taskDownload')
      : phase === 'verifying'
        ? t('onboarding.os.subVerifying')
        : phase === 'importing'
          ? t('onboarding.os.subImporting')
          : phase === 'starting_vm'
            ? t('onboarding.os.taskBoot')
            : phase === 'need_container_cli'
              ? t('onboarding.os.hNeedEngine')
              : phase === 'error'
                ? t('onboarding.os.sError')
                : t('onboarding.os.subChecking');

  return (
    <section
      className="hi0-recovery-banner"
      data-testid="runtime-recovery-banner"
      data-phase={phase}
      data-error={isError ? 'true' : undefined}
      aria-label={t('recovery.banner.title')}
    >
      <div className="hi0-recovery-banner__head">
        <div className="hi0-recovery-banner__title-wrap">
          {isError ? (
            <AlertCircle
              className="hi0-recovery-banner__err-icon"
              size={17}
              strokeWidth={2}
              aria-hidden="true"
            />
          ) : (
            <LoaderCircle
              className="hi0-recovery-banner__spinner"
              size={17}
              strokeWidth={2}
              aria-hidden="true"
            />
          )}
          <h2 className="hi0-recovery-banner__title">
            {isError ? t('recovery.banner.errorTitle') : t('recovery.banner.title')}
          </h2>
        </div>

        <div className="hi0-recovery-banner__right">
          {downloadPct !== null ? (
            <span className="hi0-recovery-banner__pct">{downloadPct}%</span>
          ) : null}
          <div className="hi0-recovery-banner__actions">
            <button
              type="button"
              className="hi0-recovery-banner__btn hi0-recovery-banner__btn--primary"
              data-action="recovery-retry"
              disabled={retrying}
              onClick={() => void handleRetry()}
            >
              <RefreshCw size={12.5} strokeWidth={2.1} aria-hidden="true" />
              <span>{t('recovery.banner.retry')}</span>
            </button>
            <button
              type="button"
              className="hi0-recovery-banner__btn hi0-recovery-banner__btn--primary"
              data-action="recovery-open-settings"
              onClick={onOpenSettings}
            >
              {t('recovery.banner.openSettings')}
            </button>
            <button
              type="button"
              className="hi0-recovery-banner__btn"
              data-action="recovery-details"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((prev) => !prev)}
            >
              {detailsOpen ? t('recovery.banner.hideDetails') : t('recovery.banner.details')}
            </button>
          </div>
        </div>
      </div>

      <div className="hi0-recovery-banner__track" role="progressbar" aria-valuenow={barPercent} aria-valuemin={0} aria-valuemax={100}>
        <div className="hi0-recovery-banner__fill" style={{ width: `${barPercent}%` }} />
      </div>

      <div className="hi0-recovery-banner__steps">
        {checkDone ? (
          <div className="hi0-recovery-banner__step" data-state="done">
            <span className="hi0-recovery-banner__check" aria-hidden="true">
              <Check size={10} strokeWidth={3} />
            </span>
            <span>{t('onboarding.os.taskCheck')}</span>
          </div>
        ) : null}
        <div className="hi0-recovery-banner__step" data-state={isError ? 'error' : 'active'}>
          <span className="hi0-recovery-banner__dot" aria-hidden="true" />
          <span>{activeStepLabel}</span>
        </div>
      </div>

      {isError && snapshot?.error ? (
        <div className="hi0-recovery-banner__error" role="alert">
          {snapshot.error}
        </div>
      ) : null}

      {detailsOpen ? (
        <div className="hi0-recovery-banner__details">
          <div>
            {t('onboarding.os.taskCheck')}: {checkDone ? t('onboarding.os.doneBadge') : t('onboarding.os.subChecking')}
          </div>
          <div>
            {t('onboarding.os.taskDownload')}:{' '}
            {hasByteTotals
              ? `${formatMegabytes(snapshot.downloadedBytes)} / ${formatMegabytes(snapshot.totalBytes)}`
              : phase === 'verifying' || phase === 'importing' || phase === 'starting_vm' || isReady
                ? t('onboarding.os.doneBadge')
                : activeStepLabel}
          </div>
        </div>
      ) : null}
    </section>
  );
}
