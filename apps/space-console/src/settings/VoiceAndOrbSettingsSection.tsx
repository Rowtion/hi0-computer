import { useCallback, useRef, useState } from 'react';
import { Check, RotateCcw } from 'lucide-react';
import { Alert, Button, RadioGroup, SegmentedControl, Switch, useLiveAnnouncer } from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { formatUserError, type FormattedUserError } from '../lib/error-format';
import { hubMutate, type HubMutationResult } from '../lib/hub-mutation';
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
  type LiveSubtitleStylePatch,
} from '../managed-agent/live-subtitle-style';

export function persistLiveVoicePreferences(
  liveVoice: Record<string, unknown>,
  fallbackError: string,
  fetchImpl?: typeof fetch,
): Promise<HubMutationResult<Record<string, unknown>>> {
  return hubMutate<Record<string, unknown>>('/api/system/preferences', {
    init: {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ liveVoice }),
    },
    fallbackError,
    fetchImpl,
  });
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

const SUBTITLE_COLOR_PRESETS: ReadonlyArray<{ value: string; label: string }> = [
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
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const preferredVoice = usePreferredLiveVoice();
  const orbDefaultInteraction = useOrbDefaultInteraction();
  const subtitleStyle = useLiveSubtitleStyle();
  const [saveError, setSaveError] = useState<FormattedUserError | null>(null);
  const voiceSeqRef = useRef(0);
  const orbSeqRef = useRef(0);
  const subtitleSeqRef = useRef(0);

  const reportSaveError = useCallback(
    (result: { error: string; status: number }, fallbackError: string) => {
      const rawInput =
        result.status >= 400 && result.error === fallbackError
          ? `HTTP ${result.status}`
          : result.error;
      const formatted = formatUserError(rawInput, {
        fallbackMessage: fallbackError,
        locale,
      });
      setSaveError(formatted);
      announce(formatted.message, {
        politeness: 'assertive',
        dedupeKey: 'voice-orb:save-error',
      });
    },
    [announce, locale],
  );

  const handleVoiceChange = useCallback(
    async (next: string) => {
      const previousVoice = preferredVoice;
      const seq = ++voiceSeqRef.current;
      const fallbackError = t('settings.voice.saveError');
      setSaveError(null);
      const applied = setPreferredLiveVoice(next);
      const result = await persistLiveVoicePreferences({ voice: applied }, fallbackError);
      if (!result.ok) {
        if (seq === voiceSeqRef.current) {
          setPreferredLiveVoice(previousVoice);
        }
        reportSaveError(result, fallbackError);
      }
    },
    [preferredVoice, reportSaveError, t],
  );

  const handleOrbInteractionChange = useCallback(
    async (next: string) => {
      const previousOrb = orbDefaultInteraction;
      const seq = ++orbSeqRef.current;
      const fallbackError = t('settings.voice.saveError');
      setSaveError(null);
      const applied = setOrbDefaultInteraction(next);
      const result = await persistLiveVoicePreferences(
        { orbDefaultInteraction: applied },
        fallbackError,
      );
      if (!result.ok) {
        if (seq === orbSeqRef.current) {
          setOrbDefaultInteraction(previousOrb);
        }
        reportSaveError(result, fallbackError);
      }
    },
    [orbDefaultInteraction, reportSaveError, t],
  );

  const handleSubtitleStylePatch = useCallback(
    async (patch: LiveSubtitleStylePatch) => {
      const previousStyle = { ...subtitleStyle };
      const seq = ++subtitleSeqRef.current;
      const fallbackError = t('settings.voice.saveError');
      setSaveError(null);
      const applied = patchLiveSubtitleStyle(patch);
      const result = await persistLiveVoicePreferences({ subtitles: applied }, fallbackError);
      if (!result.ok) {
        if (seq === subtitleSeqRef.current) {
          patchLiveSubtitleStyle(previousStyle);
        }
        reportSaveError(result, fallbackError);
      }
    },
    [reportSaveError, subtitleStyle, t],
  );

  const handleSubtitleStyleReset = useCallback(async () => {
    const previousStyle = { ...subtitleStyle };
    const seq = ++subtitleSeqRef.current;
    const fallbackError = t('settings.voice.saveError');
    setSaveError(null);
    const applied = resetLiveSubtitleStyle();
    const result = await persistLiveVoicePreferences({ subtitles: applied }, fallbackError);
    if (!result.ok) {
      if (seq === subtitleSeqRef.current) {
        patchLiveSubtitleStyle(previousStyle);
      }
      reportSaveError(result, fallbackError);
    }
  }, [reportSaveError, subtitleStyle, t]);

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
      {saveError ? (
        <Alert
          tone="danger"
          open
          title={saveError.summary}
          onDismiss={() => setSaveError(null)}
        >
          {saveError.hint}
        </Alert>
      ) : null}
      {/* 1. Voice Persona */}
      <section className="hi0-macset__section">
        <h3 className="hi0-macset__section-label">{t('settings.voice.sectionVoice')}</h3>
        <div className="hi0-macset__group">
          <RadioGroup.Root
            className="hi0-macset__voice-grid"
            aria-label={t('settings.appearance.voiceLabel')}
            value={preferredVoice}
            onValueChange={(next) => void handleVoiceChange(next)}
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
                onValueChange={(next) => void handleOrbInteractionChange(next)}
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
              onClick={() => void handleSubtitleStyleReset()}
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
                onCheckedChange={(visible) => void handleSubtitleStylePatch({ visible })}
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
                onValueChange={(next) =>
                  void handleSubtitleStylePatch({ fontSizePx: Number(next) })
                }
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
                onValueChange={(next) =>
                  void handleSubtitleStylePatch({
                    placement: next === 'bottom' ? 'bottom' : 'top',
                  })
                }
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
                onValueChange={(color) => void handleSubtitleStylePatch({ color })}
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

          <div className="hi0-macset__subtitle-preview" data-visible={subtitleStyle.visible}>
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
