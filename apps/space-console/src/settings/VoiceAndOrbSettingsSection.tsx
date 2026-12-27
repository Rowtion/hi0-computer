import { Check, RotateCcw } from 'lucide-react';
import { Button, RadioGroup, SegmentedControl, Switch } from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { perceivedLuma } from '../managed-agent/orb-style';
import {
  CLIENT_LIVE_VOICE_IDS,
  DEFAULT_LIVE_SUBTITLE_STYLE,
  patchLiveSubtitleStyle,
  resetLiveSubtitleStyle,
  resolveSubtitleDisplayPalette,
  setOrbDefaultInteraction,
  setPreferredLiveVoice,
  useLiveSubtitleStyle,
  useOrbDefaultInteraction,
  usePreferredLiveVoice,
  type Hi0ClientVoiceId,
} from '../managed-agent/live-subtitle-style';

function persistLiveVoicePreferences(liveVoice: Record<string, unknown>): void {
  void hubFetch('/api/system/preferences', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ liveVoice }),
  }).catch(() => null);
}

const VOICE_LABEL_KEYS: Record<Hi0ClientVoiceId, MessageKey> = {
  Zephyr: 'settings.appearance.voice.Zephyr',
  Aoede: 'settings.appearance.voice.Aoede',
  Kore: 'settings.appearance.voice.Kore',
  Leda: 'settings.appearance.voice.Leda',
  Puck: 'settings.appearance.voice.Puck',
  Charon: 'settings.appearance.voice.Charon',
  Orus: 'settings.appearance.voice.Orus',
  Fenrir: 'settings.appearance.voice.Fenrir',
};

const SUBTITLE_SIZE_OPTIONS: ReadonlyArray<{ value: string; px: number; labelKey: MessageKey }> = [
  { value: '20', px: 20, labelKey: 'settings.appearance.subtitlesSizeSm' },
  { value: '24', px: 24, labelKey: 'settings.appearance.subtitlesSizeMd' },
  { value: '28', px: 28, labelKey: 'settings.appearance.subtitlesSizeLg' },
  { value: '34', px: 34, labelKey: 'settings.appearance.subtitlesSizeXl' },
];

export const SUBTITLE_COLOR_PRESETS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'auto', label: 'auto' },
  { value: '#FFFFFF', label: '#FFFFFF' },
  { value: '#FACC15', label: '#FACC15' },
  { value: '#06B6D4', label: '#06B6D4' },
  { value: '#3888F0', label: '#3888F0' },
  { value: '#22C55E', label: '#22C55E' },
  { value: '#EC4899', label: '#EC4899' },
];

function closestSizePresetValue(fontSizePx: number): string {
  let best = SUBTITLE_SIZE_OPTIONS[1]!;
  let minDiff = Math.abs(fontSizePx - best.px);
  for (const opt of SUBTITLE_SIZE_OPTIONS) {
    const diff = Math.abs(fontSizePx - opt.px);
    if (diff < minDiff) {
      minDiff = diff;
      best = opt;
    }
  }
  return best.value;
}

interface VoiceAndOrbSettingsSectionProps {
  theme: 'light' | 'dark';
}

export function VoiceAndOrbSettingsSection({ theme }: VoiceAndOrbSettingsSectionProps) {
  const { t } = useI18n();
  const preferredVoice = usePreferredLiveVoice();
  const orbDefaultInteraction = useOrbDefaultInteraction();
  const subtitleStyle = useLiveSubtitleStyle();

  const previewPalette = resolveSubtitleDisplayPalette(subtitleStyle, theme, {
    backdropOccluded: true,
  });

  const isDefaultSubtitleStyle =
    subtitleStyle.visible === DEFAULT_LIVE_SUBTITLE_STYLE.visible &&
    subtitleStyle.fontSizePx === DEFAULT_LIVE_SUBTITLE_STYLE.fontSizePx &&
    subtitleStyle.color === DEFAULT_LIVE_SUBTITLE_STYLE.color &&
    subtitleStyle.placement === DEFAULT_LIVE_SUBTITLE_STYLE.placement;

  return (
    <div className="hi0-macset__stack" data-section="voice-orb">
      {/* 1. Voice Persona */}
      <section className="hi0-macset__section">
        <h3 className="hi0-macset__section-label">{t('settings.voice.sectionVoice')}</h3>
        <div className="hi0-macset__group">
          <RadioGroup.Root
            className="hi0-macset__voice-grid"
            aria-label={t('settings.appearance.voiceLabel')}
            value={preferredVoice}
            onValueChange={(next) => {
              const applied = setPreferredLiveVoice(next);
              persistLiveVoicePreferences({ voice: applied });
            }}
          >
            {CLIENT_LIVE_VOICE_IDS.map((voiceId) => {
              const selected = preferredVoice === voiceId;
              const fullLabel = t(VOICE_LABEL_KEYS[voiceId]);
              const [name, tone = ''] = fullLabel.split(' · ');
              return (
                <RadioGroup.Item
                  key={voiceId}
                  value={voiceId}
                  className="hi0-macset__voice-card"
                  data-selected={selected}
                  data-voice-id={voiceId}
                >
                  <span className="hi0-macset__voice-card-copy">
                    <span className="hi0-macset__voice-card-name">{name}</span>
                    {tone ? <span className="hi0-macset__voice-card-tone">{tone}</span> : null}
                  </span>
                  {selected ? (
                    <span className="hi0-macset__voice-card-check" aria-hidden="true">
                      <Check size={12} strokeWidth={2.5} />
                    </span>
                  ) : null}
                </RadioGroup.Item>
              );
            })}
          </RadioGroup.Root>
        </div>
      </section>

      {/* 2. Spirit Orb Default Interaction */}
      <section className="hi0-macset__section">
        <h3 className="hi0-macset__section-label">{t('settings.voice.sectionOrb')}</h3>
        <div className="hi0-macset__group">
          <div className="hi0-macset__row" data-setting-row="orb-default-interaction">
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title">
                {t('settings.voice.orbClickModeLabel')}
              </span>
              <span className="hi0-macset__row-sub">
                {t('settings.voice.orbClickModeDesc')}
              </span>
            </div>
            <div className="hi0-macset__row-right">
              <SegmentedControl
                label={t('settings.voice.orbClickModeLabel')}
                value={orbDefaultInteraction}
                options={[
                  { value: 'voice', label: t('settings.voice.orbModeVoice') },
                  { value: 'text', label: t('settings.voice.orbModeText') },
                ]}
                onValueChange={(next) => {
                  const applied = setOrbDefaultInteraction(next);
                  persistLiveVoicePreferences({ orbDefaultInteraction: applied });
                }}
              />
            </div>
          </div>
        </div>
      </section>

      {/* 3. Live Subtitles */}
      <section className="hi0-macset__section">
        <div className="hi0-macset__section-head-row">
          <h3 className="hi0-macset__section-label">{t('settings.voice.sectionSubtitles')}</h3>
          {!isDefaultSubtitleStyle ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                const applied = resetLiveSubtitleStyle();
                persistLiveVoicePreferences({ subtitles: applied });
              }}
              data-action="reset-subtitles"
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t('settings.voice.subtitlesReset')}</span>
            </Button>
          ) : null}
        </div>
        <div className="hi0-macset__group">
          <div className="hi0-macset__row" data-setting-row="subtitles-visible">
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title">
                {t('settings.appearance.subtitlesVisible')}
              </span>
              <span className="hi0-macset__row-sub">
                {t('settings.voice.subtitlesVisibleDesc')}
              </span>
            </div>
            <div className="hi0-macset__row-right">
              <Switch
                aria-label={t('settings.appearance.subtitlesVisible')}
                checked={subtitleStyle.visible}
                onCheckedChange={(visible) => {
                  const applied = patchLiveSubtitleStyle({ visible });
                  persistLiveVoicePreferences({ subtitles: applied });
                }}
              />
            </div>
          </div>

          <div className="hi0-macset__row" data-setting-row="subtitles-size">
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title">
                {t('settings.appearance.subtitlesSize')}
              </span>
            </div>
            <div className="hi0-macset__row-right">
              <SegmentedControl
                label={t('settings.appearance.subtitlesSize')}
                value={closestSizePresetValue(subtitleStyle.fontSizePx)}
                options={SUBTITLE_SIZE_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: t(opt.labelKey),
                }))}
                onValueChange={(next) => {
                  const applied = patchLiveSubtitleStyle({ fontSizePx: Number(next) });
                  persistLiveVoicePreferences({ subtitles: applied });
                }}
              />
            </div>
          </div>

          <div className="hi0-macset__row" data-setting-row="subtitles-placement">
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title">
                {t('settings.appearance.subtitlesPlacement')}
              </span>
            </div>
            <div className="hi0-macset__row-right">
              <SegmentedControl
                label={t('settings.appearance.subtitlesPlacement')}
                value={subtitleStyle.placement}
                options={[
                  { value: 'top', label: t('settings.appearance.subtitlesTop') },
                  { value: 'bottom', label: t('settings.appearance.subtitlesBottom') },
                ]}
                onValueChange={(next) => {
                  const applied = patchLiveSubtitleStyle({
                    placement: next === 'bottom' ? 'bottom' : 'top',
                  });
                  persistLiveVoicePreferences({ subtitles: applied });
                }}
              />
            </div>
          </div>

          <div className="hi0-macset__row" data-setting-row="subtitles-color">
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title">
                {t('settings.voice.subtitlesColor')}
              </span>
            </div>
            <div className="hi0-macset__row-right">
              <RadioGroup.Root
                className="hi0-macset__color-swatches"
                aria-label={t('settings.voice.subtitlesColor')}
                value={subtitleStyle.color}
                onValueChange={(color) => {
                  const applied = patchLiveSubtitleStyle({ color });
                  persistLiveVoicePreferences({ subtitles: applied });
                }}
                orientation="horizontal"
              >
                {SUBTITLE_COLOR_PRESETS.map((preset) => {
                  const selected = subtitleStyle.color === preset.value;
                  const isAuto = preset.value === 'auto';
                  const isLightSwatch = !isAuto && perceivedLuma(preset.value) > 0.55;
                  return (
                    <RadioGroup.Item
                      key={preset.value}
                      value={preset.value}
                      className={
                        isAuto
                          ? 'hi0-macset__color-swatch hi0-macset__color-swatch--auto'
                          : 'hi0-macset__color-swatch'
                      }
                      data-selected={selected}
                      data-light-swatch={isAuto ? undefined : isLightSwatch}
                      aria-label={
                        isAuto ? t('settings.voice.subtitlesColorAuto') : preset.label
                      }
                      style={isAuto ? undefined : { backgroundColor: preset.value }}
                    >
                      {isAuto ? (
                        <span>{t('settings.voice.subtitlesColorAuto')}</span>
                      ) : selected ? (
                        <Check size={11} strokeWidth={2.8} aria-hidden="true" />
                      ) : null}
                    </RadioGroup.Item>
                  );
                })}
              </RadioGroup.Root>
            </div>
          </div>

          <div
            className="hi0-macset__subtitle-preview"
            data-visible={subtitleStyle.visible}
            data-scrim={subtitleStyle.visible ? previewPalette.scrimTone : 'none'}
          >
            <span className="hi0-macset__subtitle-preview-meta">
              {t('settings.voice.subtitlesPreviewLabel')} · {subtitleStyle.fontSizePx}px
            </span>
            <p
              className="hi0-macset__subtitle-preview-text"
              style={
                subtitleStyle.visible
                  ? {
                      fontSize: `${Math.min(subtitleStyle.fontSizePx, 28)}px`,
                      color: previewPalette.primaryColor,
                      textShadow: previewPalette.textShadow,
                    }
                  : undefined
              }
            >
              {subtitleStyle.visible
                ? t('settings.appearance.subtitlePreviewSample')
                : t('settings.appearance.subtitlePreviewHidden')}
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
