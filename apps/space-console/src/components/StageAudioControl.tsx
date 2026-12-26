import { memo } from 'react';
import { Volume1, Volume2, VolumeX } from 'lucide-react';
import { Slider } from 'radix-ui';
import { useI18n } from '../i18n';
import { StatusBadge, ToggleButton } from '../ui';

interface StageAudioControlProps {
  volume: number;
  muted: boolean;
  ducked: boolean;
  unlocked: boolean;
  onToggleMute: () => void;
  onVolumeChange: (volume: number) => void;
  onUserGesture?: () => void;
}

export const StageAudioControl = memo(function StageAudioControl({
  volume,
  muted,
  ducked,
  unlocked,
  onToggleMute,
  onVolumeChange,
  onUserGesture,
}: StageAudioControlProps) {
  const { t } = useI18n();
  const percent = Math.round(Math.min(1, Math.max(0, volume)) * 100);
  const isSilent = muted || percent === 0;
  const Icon = isSilent ? VolumeX : percent < 50 ? Volume1 : Volume2;
  const muteLabel = t('stage.audio.mute');
  const displayPercent = isSilent ? 0 : percent;

  return (
    <div
      className="hi0-stage-audio-control"
      data-muted={isSilent ? 'true' : undefined}
      data-ducked={ducked ? 'true' : undefined}
      data-unlocked={unlocked ? 'true' : undefined}
      role="group"
      aria-label={t('stage.audio.controlsAria')}
      onPointerDown={onUserGesture}
    >
      <ToggleButton
        pressed={isSilent}
        className="hi0-stage-audio-btn"
        aria-label={muteLabel}
        title={ducked ? t('stage.audio.duckedHint') : muteLabel}
        onClick={() => {
          onUserGesture?.();
          onToggleMute();
        }}
      >
        <Icon size={14} strokeWidth={2} aria-hidden="true" />
      </ToggleButton>
      <Slider.Root
        className="hi0-stage-audio-slider"
        min={0}
        max={100}
        step={1}
        value={[displayPercent]}
        aria-label={t('stage.audio.volumeAria')}
        onValueChange={(values) => {
          onUserGesture?.();
          const next = values[0];
          if (typeof next === 'number' && Number.isFinite(next)) {
            onVolumeChange(next / 100);
          }
        }}
      >
        <Slider.Track className="hi0-stage-audio-slider-track">
          <Slider.Range className="hi0-stage-audio-slider-range" />
        </Slider.Track>
        <Slider.Thumb
          className="hi0-stage-audio-slider-thumb"
          aria-label={t('stage.audio.volumeAria')}
          aria-valuetext={`${displayPercent}%`}
        />
      </Slider.Root>
      {ducked ? (
        <StatusBadge
          role="status"
          className="hi0-stage-audio-ducked-dot"
          title={t('stage.audio.duckedHint')}
          label={t('stage.audio.duckedHint')}
        />
      ) : null}
    </div>
  );
});
