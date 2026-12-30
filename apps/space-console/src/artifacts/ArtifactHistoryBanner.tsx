import { History, RotateCcw } from 'lucide-react';
import { useI18n, useI18nNamespace } from '../i18n';
import { Button, ChromeButton } from '../ui';
import './artifact-shell.css';

interface ArtifactHistoryBannerProps {
  viewingVersion: number;
  latestVersion: number;
  restoring: boolean;
  error?: string | null;
  onCompare: () => void;
  onBackToLatest: () => void;
  onRestore: () => void;
}

/**
 * Contextual matte banner displayed directly beneath the artifact header bar
 * whenever the user previews a non-latest snapshot.
 */
export function ArtifactHistoryBanner({
  viewingVersion,
  latestVersion,
  restoring,
  error = null,
  onCompare,
  onBackToLatest,
  onRestore,
}: ArtifactHistoryBannerProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');

  return (
    <div
      className="hi0-art-history-banner"
      data-artifact-history-banner="true"
      role="region"
      aria-label={t('artifact.versions')}
    >
      <div className="hi0-art-history-banner__info">
        <History
          size={14}
          strokeWidth={1.9}
          className="hi0-art-history-banner__icon"
          aria-hidden="true"
        />
        <span
          className="hi0-art-history-banner__text tabular-nums"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {t('artifact.history.viewing', {
            version: viewingVersion,
            latest: latestVersion,
          })}
        </span>
        {error ? (
          <span className="hi0-art-history-banner__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>

      <div className="hi0-art-history-banner__actions">
        <ChromeButton
          type="button"
          className="hi0-art-history-banner__btn"
          data-action="artifact-history-compare"
          onClick={onCompare}
        >
          {t('artifact.history.compare')}
        </ChromeButton>
        <ChromeButton
          type="button"
          className="hi0-art-history-banner__btn"
          data-action="artifact-history-latest"
          onClick={onBackToLatest}
        >
          {t('artifact.history.backToLatest')}
        </ChromeButton>
        <Button
          type="button"
          size="sm"
          variant="primary"
          className="hi0-art-history-banner__restore tabular-nums"
          data-action="artifact-history-restore"
          disabled={restoring}
          onClick={onRestore}
        >
          <RotateCcw size={13} strokeWidth={2} aria-hidden="true" />
          <span>
            {restoring
              ? t('artifact.history.restoring')
              : t('artifact.history.restoreVersion', { version: viewingVersion })}
          </span>
        </Button>
      </div>
    </div>
  );
}
