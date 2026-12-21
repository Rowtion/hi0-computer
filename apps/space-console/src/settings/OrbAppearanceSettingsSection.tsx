import { Check } from 'lucide-react';
import { useCallback } from 'react';
import { SegmentedControl } from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { AgentAvatar } from '../managed-agent/AgentAvatar';
import {
  CLIENT_LIVE_VOICE_IDS,
  getLiveSubtitleStyle,
  getPreferredLiveVoice,
  patchLiveSubtitleStyle,
  setPreferredLiveVoice,
  useLiveSubtitleStyle,
  usePreferredLiveVoice,
  type Hi0ClientVoiceId,
  type LiveSubtitleStyle,
} from '../managed-agent/live-subtitle-style';
import {
  ORB_PRESET_CLOUD,
  ORB_PRESET_INK,
  ORB_PRESETS,
  type AgentOrbPreset,
  type AgentOrbStyle,
} from '../managed-agent/orb-style';
import { useDesktopCustomization } from '../managed-agent/useDesktopCustomization';

const NEBULA_STYLE =
  ORB_PRESETS.find((p) => p.preset === 'nebula') ?? {
    ...ORB_PRESET_INK,
    preset: 'nebula' as const,
    silhouette: 'nebula' as const,
  };

const ORB_CARDS: readonly {
  preset: Exclude<AgentOrbPreset, 'custom' | 'slate' | 'cobalt' | 'jade' | 'amber'>;
  labelKey: MessageKey;
  previewStyle: AgentOrbStyle;
}[] = [
  {
    preset: 'ink',
    labelKey: 'settings.appearance.orbInk',
    previewStyle: ORB_PRESET_INK,
  },
  {
    preset: 'cloud',
    labelKey: 'settings.appearance.orbCloud',
    previewStyle: ORB_PRESET_CLOUD,
  },
  {
    preset: 'auto',
    labelKey: 'settings.appearance.orbAuto',
    previewStyle: { ...ORB_PRESET_CLOUD, preset: 'auto' },
  },
  {
    preset: 'nebula',
    labelKey: 'settings.appearance.orbNebula',
    previewStyle: NEBULA_STYLE,
  },
];

const VOICE_LABEL_KEYS: Readonly<Record<Hi0ClientVoiceId, MessageKey>> = {
  Zephyr: 'settings.appearance.voice.Zephyr',
  Aoede: 'settings.appearance.voice.Aoede',
  Kore: 'settings.appearance.voice.Kore',
  Leda: 'settings.appearance.voice.Leda',
  Puck: 'settings.appearance.voice.Puck',
  Charon: 'settings.appearance.voice.Charon',
  Orus: 'settings.appearance.voice.Orus',
  Fenrir: 'settings.appearance.voice.Fenrir',
};

function resolveSizeBucket(fontSizePx: number): '22' | '28' | '34' | '42' {
  if (fontSizePx <= 24) return '22';
  if (fontSizePx <= 31) return '28';
  if (fontSizePx <= 38) return '34';
  return '42';
}

export function OrbAppearanceSettingsSection({
  active,
  theme,
}: {
  active: boolean;
  theme: 'light' | 'dark';
}) {
  const { t } = useI18n();
  const { orbStyle, updateOrbStyle } = useDesktopCustomization(active);
  const preferredVoice = usePreferredLiveVoice();
  const subtitleStyle = useLiveSubtitleStyle();

  const persistLiveVoicePrefs = useCallback(
    async (nextVoice: Hi0ClientVoiceId, nextSubtitles: LiveSubtitleStyle) => {
      try {
        await hubFetch('/api/system/preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            liveVoice: {
              voice: nextVoice,
              subtitles: nextSubtitles,
            },
          }),
        });
      } catch {
        // Offline / local preview fallback already saved to localStorage
      }
    },
    [],
  );

  const handleSelectVoice = useCallback(
    (voiceId: Hi0ClientVoiceId) => {
      const updatedVoice = setPreferredLiveVoice(voiceId);
      void persistLiveVoicePrefs(updatedVoice, getLiveSubtitleStyle());
    },
    [persistLiveVoicePrefs],
  );

  const handlePatchSubtitles = useCallback(
    (patch: Record<string, unknown>) => {
      const updatedStyle = patchLiveSubtitleStyle(patch);
      void persistLiveVoicePrefs(getPreferredLiveVoice(), updatedStyle);
    },
    [persistLiveVoicePrefs],
  );

  return (
    <>
      <div>
        <div className="hi0-macset__section-label">{t('settings.appearance.orbTitle')}</div>
        <div className="hi0-macset__group">
          <div
            className="hi0-macset__theme-grid hi0-macset__orb-grid"
            role="radiogroup"
            aria-label={t('settings.appearance.orbTitle')}
          >
            {ORB_CARDS.map((card) => {
              const selected = orbStyle.preset === card.preset;
              return (
                <button
                  key={card.preset}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className="hi0-macset__theme-card"
                  data-orb-preset={card.preset}
                  data-selected={selected}
                  onClick={() => void updateOrbStyle({ preset: card.preset })}
                >
                  <span
                    className={`hi0-macset__theme-preview hi0-macset__orb-preview hi0-macset__orb-preview--${card.preset}`}
                    aria-hidden="true"
                  >
                    {card.preset === 'auto' ? (
                      <span className="hi0-macset__orb-auto-pair">
                        <span className="hi0-macset__orb-swatch">
                          <AgentAvatar orbStyle={ORB_PRESET_CLOUD} theme="light" />
                        </span>
                        <span className="hi0-macset__orb-swatch">
                          <AgentAvatar orbStyle={ORB_PRESET_INK} theme="dark" />
                        </span>
                      </span>
                    ) : (
                      <span className="hi0-macset__orb-swatch hi0-macset__orb-swatch--single">
                        <AgentAvatar orbStyle={card.previewStyle} theme={theme} />
                      </span>
                    )}
                  </span>
                  <span className="hi0-macset__theme-label">
                    <span>{t(card.labelKey)}</span>
                    {selected ? (
                      <span className="hi0-macset__theme-check" aria-hidden="true">
                        <Check size={10} strokeWidth={2.6} />
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div>
        <div className="hi0-macset__section-label">
          {t('settings.appearance.voiceAndSubtitlesTitle')}
        </div>
        <div className="hi0-macset__group">
          <div
            className="hi0-macset__row"
            style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="hi0-macset__row-title">{t('settings.appearance.voiceLabel')}</span>
              <span className="hi0-macset__row-sub">{t(VOICE_LABEL_KEYS[preferredVoice])}</span>
            </div>
            <div
              role="radiogroup"
              aria-label={t('settings.appearance.voiceLabel')}
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                gap: 6,
              }}
            >
              {CLIENT_LIVE_VOICE_IDS.map((voiceId) => {
                const selected = preferredVoice === voiceId;
                return (
                  <button
                    key={voiceId}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className="hi0-macset__theme-card"
                    data-selected={selected}
                    style={{ padding: '6px 8px' }}
                    onClick={() => handleSelectVoice(voiceId)}
                  >
                    <span
                      className="hi0-macset__theme-label"
                      style={{
                        width: '100%',
                        justifyContent: 'space-between',
                        gap: 4,
                        fontSize: 12,
                      }}
                    >
                      <span
                        style={{
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {t(VOICE_LABEL_KEYS[voiceId])}
                      </span>
                      {selected ? (
                        <span
                          className="hi0-macset__theme-check"
                          style={{ flexShrink: 0 }}
                          aria-hidden="true"
                        >
                          <Check size={10} strokeWidth={2.6} />
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="hi0-macset__row">
            <span className="hi0-macset__row-title">{t('settings.appearance.subtitlesVisible')}</span>
            <SegmentedControl
              label={t('settings.appearance.subtitlesVisible')}
              value={subtitleStyle.visible ? 'on' : 'off'}
              options={[
                { value: 'on', label: t('settings.appearance.subtitlesOn') },
                { value: 'off', label: t('settings.appearance.subtitlesOff') },
              ]}
              onValueChange={(next) => handlePatchSubtitles({ visible: next === 'on' })}
            />
          </div>

          <div className="hi0-macset__row">
            <span className="hi0-macset__row-title">{t('settings.appearance.subtitlesSize')}</span>
            <SegmentedControl
              label={t('settings.appearance.subtitlesSize')}
              value={resolveSizeBucket(subtitleStyle.fontSizePx)}
              options={[
                { value: '22', label: t('settings.appearance.subtitlesSizeSm') },
                { value: '28', label: t('settings.appearance.subtitlesSizeMd') },
                { value: '34', label: t('settings.appearance.subtitlesSizeLg') },
                { value: '42', label: t('settings.appearance.subtitlesSizeXl') },
              ]}
              onValueChange={(next) => handlePatchSubtitles({ fontSize: Number(next) })}
            />
          </div>

          <div className="hi0-macset__row">
            <span className="hi0-macset__row-title">{t('settings.appearance.subtitlesPlacement')}</span>
            <SegmentedControl
              label={t('settings.appearance.subtitlesPlacement')}
              value={subtitleStyle.placement}
              options={[
                { value: 'top', label: t('settings.appearance.subtitlesTop') },
                { value: 'bottom', label: t('settings.appearance.subtitlesBottom') },
              ]}
              onValueChange={(next) =>
                handlePatchSubtitles({ placement: next === 'bottom' ? 'bottom' : 'top' })
              }
            />
          </div>
        </div>
      </div>
    </>
  );
}
