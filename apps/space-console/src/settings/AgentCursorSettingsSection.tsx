import { useState } from 'react';
import { Check } from 'lucide-react';
import { RadioGroup, useLiveAnnouncer } from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { ChromaticRingGlyph } from '../components/ChromaticRingGlyph';
import {
  setAgentCursorStyle,
  useAgentCursorStyle,
  USER_AGENT_CURSOR_STYLES,
  type UserAgentCursorStyle,
} from '../lib/agent-cursor-style';

const CURSOR_STYLE_COPY: Record<
  UserAgentCursorStyle,
  { nameKey: MessageKey; descKey: MessageKey }
> = {
  'saltlake-teal': {
    nameKey: 'settings.appearance.cursorStyle.saltlakeTeal',
    descKey: 'settings.appearance.cursorStyle.saltlakeTealDesc',
  },
  'saltlake-rose': {
    nameKey: 'settings.appearance.cursorStyle.saltlakeRose',
    descKey: 'settings.appearance.cursorStyle.saltlakeRoseDesc',
  },
  'slate-precision': {
    nameKey: 'settings.appearance.cursorStyle.slatePrecision',
    descKey: 'settings.appearance.cursorStyle.slatePrecisionDesc',
  },
  'minimal-dot': {
    nameKey: 'settings.appearance.cursorStyle.minimalDot',
    descKey: 'settings.appearance.cursorStyle.minimalDotDesc',
  },
  'full-chroma-sharp': {
    nameKey: 'settings.appearance.cursorStyle.fullChromaSharp',
    descKey: 'settings.appearance.cursorStyle.fullChromaSharpDesc',
  },
};

export function AgentCursorSettingsSection() {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();
  const activeStyle = useAgentCursorStyle();
  const [hoveredStyle, setHoveredStyle] = useState<UserAgentCursorStyle | null>(null);

  return (
    <section className="hi0-macset__section" data-section="agent-cursor-style">
      <h3 className="hi0-macset__section-label">{t('settings.appearance.cursorSection')}</h3>
      <div className="hi0-macset__group">
        <p className="hi0-macset__cursor-hint">{t('settings.appearance.cursorHint')}</p>
        <RadioGroup.Root
          className="hi0-macset__cursor-grid"
          aria-label={t('settings.appearance.cursorAria')}
          value={activeStyle}
          onValueChange={(next) => {
            const applied = setAgentCursorStyle(next);
            announce(
              t('settings.appearance.cursorChangedAnnouncement', {
                style: t(CURSOR_STYLE_COPY[applied].nameKey),
              }),
              {
                politeness: 'polite',
                dedupeKey: `agent-cursor:${applied}`,
              },
            );
          }}
        >
          {USER_AGENT_CURSOR_STYLES.map((styleId) => {
            const selected = activeStyle === styleId;
            const previewState = hoveredStyle === styleId ? 'wait' : 'pointer';
            const copy = CURSOR_STYLE_COPY[styleId];
            return (
              <RadioGroup.Item
                key={styleId}
                value={styleId}
                className="hi0-macset__cursor-card"
                data-selected={selected}
                data-cursor-style={styleId}
                onMouseEnter={() => setHoveredStyle(styleId)}
                onMouseLeave={() => setHoveredStyle((cur) => (cur === styleId ? null : cur))}
                onFocus={() => setHoveredStyle(styleId)}
                onBlur={() => setHoveredStyle((cur) => (cur === styleId ? null : cur))}
              >
                <span className="hi0-macset__cursor-preview" aria-hidden="true">
                  <ChromaticRingGlyph
                    state={previewState}
                    palette="saltlake"
                    variant={styleId}
                    size={30}
                  />
                </span>
                <span className="hi0-macset__cursor-copy">
                  <span className="hi0-macset__cursor-name">{t(copy.nameKey)}</span>
                  <span className="hi0-macset__cursor-desc">{t(copy.descKey)}</span>
                </span>
                {selected ? (
                  <span className="hi0-macset__cursor-check" aria-hidden="true">
                    <Check size={12} strokeWidth={2.5} />
                  </span>
                ) : null}
              </RadioGroup.Item>
            );
          })}
        </RadioGroup.Root>
      </div>
    </section>
  );
}
