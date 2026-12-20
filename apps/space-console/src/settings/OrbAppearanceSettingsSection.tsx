import { Check } from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n';
import { AgentAvatar } from '../managed-agent/AgentAvatar';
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

export function OrbAppearanceSettingsSection({
  active,
  theme,
}: {
  active: boolean;
  theme: 'light' | 'dark';
}) {
  const { t } = useI18n();
  const { orbStyle, updateOrbStyle } = useDesktopCustomization(active);

  return (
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
  );
}
