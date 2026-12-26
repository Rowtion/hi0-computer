import { Pause, Play } from 'lucide-react';
import { Button } from '../ui';
import { useI18n } from '../i18n';

interface PausedStageCardProps {
  resuming: boolean;
  onResumeVm?: () => void;
  onOpenMaintenanceSettings?: () => void;
}

export function PausedStageCard({
  resuming,
  onResumeVm,
  onOpenMaintenanceSettings,
}: PausedStageCardProps) {
  const { t } = useI18n();

  return (
    <div className="hi0-stage-paused" data-stage-paused="true">
      <section
        className="hi0-stage-paused__card"
        aria-labelledby="hi0-paused-stage-heading"
        aria-describedby="hi0-paused-stage-desc"
      >
        <div className="hi0-stage-paused__icon" aria-hidden="true">
          <Pause size={22} strokeWidth={2} />
        </div>
        <h2 className="hi0-stage-paused__title" id="hi0-paused-stage-heading">
          {t('stage.paused.title')}
        </h2>
        <p className="hi0-stage-paused__desc" id="hi0-paused-stage-desc">
          {t('stage.paused.description')}
        </p>
        <div className="hi0-stage-paused__actions">
          <Button
            type="button"
            variant="primary"
            size="lg"
            className="hi0-stage-paused__primary"
            loading={resuming}
            disabled={resuming || !onResumeVm}
            data-action="stage-resume-workspace"
            onClick={() => onResumeVm?.()}
          >
            <Play size={16} aria-hidden="true" />
            <span>
              {resuming ? t('stage.paused.resuming') : t('stage.paused.resumeButton')}
            </span>
          </Button>
          {onOpenMaintenanceSettings ? (
            <Button
              type="button"
              variant="ghost"
              size="md"
              className="hi0-stage-paused__secondary"
              data-action="stage-open-maintenance"
              onClick={onOpenMaintenanceSettings}
            >
              {t('stage.paused.maintenanceButton')}
            </Button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
