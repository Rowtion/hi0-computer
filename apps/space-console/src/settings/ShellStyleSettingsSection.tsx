import { memo } from 'react';
import { RotateCcw } from 'lucide-react';
import { DEFAULT_SHELL_STYLE, type Hi0ShellStyleSpec } from '@hi0/protocol';
import { useI18n } from '../i18n';
import { useDesktopCustomization } from '../managed-agent/useDesktopCustomization';
import { Button, ToggleButton } from '../ui';
import './shell-style-settings.css';

function isShellStyleCustomized(style: Hi0ShellStyleSpec): boolean {
  return (
    style.form !== DEFAULT_SHELL_STYLE.form ||
    style.edge !== DEFAULT_SHELL_STYLE.edge ||
    style.layout !== DEFAULT_SHELL_STYLE.layout ||
    style.markers !== DEFAULT_SHELL_STYLE.markers ||
    Boolean(style.scopedCss) ||
    Boolean(style.tokens && Object.keys(style.tokens).length > 0)
  );
}

/**
 * Architectural miniature schematic translated directly from HANCORE-linux/Shibumi-Shell
 * (`LightPreview.js` + `BarStylePreviewCard.qml`): both V3 · Light and V3 · Paper share the
 * same dark/tonal screen wireframe so the two bar forms compare cleanly side-by-side.
 */
function ShibumiSchematicPreview({
  form,
  edge,
  layout,
}: {
  form: 'light' | 'paper';
  edge: 'left' | 'right';
  layout: 'split' | 'floating' | 'merged';
}) {
  const isRight = edge === 'right';
  // Screen frame: x=10..174 (w=164), y=4..100 (h=96)
  const railCx = isRight ? 164 : 20;
  const winX = isRight ? 18 : 34;
  const winW = 132;
  const leftWinW = 74;
  const rightWinX = winX + leftWinW + 6;
  const rightWinW = winW - leftWinW - 6;

  // Vertical bead positions adapt live to split / floating / merged
  const segments: ReadonlyArray<[number, number]> =
    layout === 'merged'
      ? [[10, 84]]
      : layout === 'floating'
        ? [
            [20, 30],
            [56, 13],
            [74, 13],
          ]
        : [
            [10, 30],
            [46, 14],
            [80, 14],
          ];

  return (
    <svg
      className="hi0-shellset__svg"
      viewBox="0 0 184 104"
      fill="none"
      aria-hidden="true"
    >
      {/* Miniature desktop monitor frame */}
      <rect
        x="10"
        y="4"
        width="164"
        height="96"
        rx="5"
        className="hi0-shellset__svg-frame"
      />

      {/* Two subtle tiled OS window outlines (matching LightPreview.js) */}
      <rect
        x={winX}
        y="12"
        width={leftWinW}
        height="80"
        rx="3"
        className="hi0-shellset__svg-win"
      />
      <rect
        x={rightWinX}
        y="12"
        width={rightWinW}
        height="80"
        rx="3"
        className="hi0-shellset__svg-win"
      />

      {form === 'paper' ? (
        <>
          {/* Vertical silk cord threading the washi strips */}
          <line
            x1={railCx}
            y1="4"
            x2={railCx}
            y2="96"
            className="hi0-shellset__svg-cord"
          />
          {segments.map(([sy, sh], idx) => (
            <g key={idx}>
              <rect
                x={railCx - 5.5}
                y={sy}
                width="11"
                height={sh}
                rx="1.2"
                className="hi0-shellset__svg-paper-strip"
              />
              {/* Top punched eyelet */}
              <circle cx={railCx} cy={sy + 2.6} r="1.1" className="hi0-shellset__svg-eyelet" />
              {idx === 0 ? (
                <>
                  {/* Active hanko ink stamp */}
                  <rect
                    x={railCx - 3.4}
                    y={sy + 6.5}
                    width="6.8"
                    height="6.2"
                    rx="1"
                    className="hi0-shellset__svg-paper-stamp"
                  />
                  {/* Inactive kanji/numeral ink strokes */}
                  <line
                    x1={railCx - 2.6}
                    y1={sy + 17}
                    x2={railCx + 2.6}
                    y2={sy + 17}
                    className="hi0-shellset__svg-paper-mark"
                  />
                  <line
                    x1={railCx - 2.6}
                    y1={sy + 22.5}
                    x2={railCx + 2.6}
                    y2={sy + 22.5}
                    className="hi0-shellset__svg-paper-mark"
                  />
                </>
              ) : (
                <line
                  x1={railCx - 2.5}
                  y1={sy + sh * 0.62}
                  x2={railCx + 2.5}
                  y2={sy + sh * 0.62}
                  className="hi0-shellset__svg-paper-mark"
                />
              )}
            </g>
          ))}
        </>
      ) : (
        <>
          {/* V3 · Light: slender dark rounded capsules with luminous vertical stroke */}
          {segments.map(([sy, sh], idx) => (
            <g key={idx}>
              <rect
                x={railCx - 4.5}
                y={sy}
                width="9"
                height={sh}
                rx="4.5"
                className="hi0-shellset__svg-light-capsule"
              />
              {idx === 0 ? (
                <>
                  {/* Glowing active vertical stroke + subtle inactive ticks */}
                  <line
                    x1={railCx}
                    y1={sy + 5.5}
                    x2={railCx}
                    y2={sy + 13}
                    className="hi0-shellset__svg-light-stroke-active"
                  />
                  <line
                    x1={railCx}
                    y1={sy + 17.5}
                    x2={railCx}
                    y2={sy + 20}
                    className="hi0-shellset__svg-light-stroke-dim"
                  />
                  <line
                    x1={railCx}
                    y1={sy + 23.5}
                    x2={railCx}
                    y2={sy + 25.5}
                    className="hi0-shellset__svg-light-stroke-dim"
                  />
                </>
              ) : (
                <circle
                  cx={railCx}
                  cy={sy + sh / 2}
                  r="2.1"
                  className="hi0-shellset__svg-light-ring"
                />
              )}
            </g>
          ))}
        </>
      )}
    </svg>
  );
}

export const ShellStyleSettingsSection = memo(function ShellStyleSettingsSection() {
  const { t } = useI18n();
  const desktopCustom = useDesktopCustomization();
  const style = desktopCustom.shellStyle;
  const customized = isShellStyleCustomized(style);

  const patch = (next: Partial<Hi0ShellStyleSpec>) => {
    void desktopCustom.updateShellStyle(next);
  };

  return (
    <section className="hi0-shellset" data-shell-style-settings="true">
      <div className="hi0-macset__section-head">
        <div>
          <h3 className="hi0-macset__section-label">{t('settings.shellStyle.sectionTitle')}</h3>
          <p className="hi0-shellset__subtitle">{t('settings.shellStyle.subtitle')}</p>
        </div>
        {customized ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void desktopCustom.resetShellStyle()}
          >
            <RotateCcw size={12} strokeWidth={2} aria-hidden="true" />
            <span>{t('settings.shellStyle.resetButton')}</span>
          </Button>
        ) : null}
      </div>

      {/* Form cards: V3 · Light vs V3 · Paper (modeled on Shibumi BarStylePreviewCard) */}
      <div className="hi0-shellset__forms">
        {(
          [
            ['light', 'settings.shellStyle.formLight', 'settings.shellStyle.formLightDesc'],
            ['paper', 'settings.shellStyle.formPaper', 'settings.shellStyle.formPaperDesc'],
          ] as const
        ).map(([form, titleKey, descKey]) => {
          const selected = style.form === form;
          return (
            <ToggleButton
              key={form}
              pressed={selected}
              className="hi0-shellset__form-card"
              data-selected={selected ? 'true' : undefined}
              data-shell-form-option={form}
              onClick={() => patch({ form })}
            >
              <span className="hi0-shellset__preview-stage" aria-hidden="true">
                <ShibumiSchematicPreview
                  form={form}
                  edge={style.edge}
                  layout={style.layout}
                />
              </span>
              <span className="hi0-shellset__form-footer">
                <span className="hi0-shellset__form-meta">
                  <span className="hi0-shellset__form-title">{t(titleKey)}</span>
                  <span className="hi0-shellset__form-desc">{t(descKey)}</span>
                </span>
                <span
                  className="hi0-shellset__form-dot"
                  data-selected={selected ? 'true' : undefined}
                  aria-hidden="true"
                />
              </span>
            </ToggleButton>
          );
        })}
      </div>

      {/* Compact control rows: Edge, Layout, Markers */}
      <div className="hi0-macset__group hi0-shellset__controls">
        <div className="hi0-macset__row">
          <span className="hi0-macset__row-title">{t('settings.shellStyle.edgeLabel')}</span>
          <div className="hi0-shellset__pills">
            {(['left', 'right'] as const).map((edge) => (
              <ToggleButton
                key={edge}
                pressed={style.edge === edge}
                className="hi0-shellset__pill"
                data-active={style.edge === edge ? 'true' : undefined}
                onClick={() => patch({ edge })}
              >
                {edge === 'left'
                  ? t('settings.shellStyle.edgeLeft')
                  : t('settings.shellStyle.edgeRight')}
              </ToggleButton>
            ))}
          </div>
        </div>

        <div className="hi0-macset__row">
          <span className="hi0-macset__row-title">{t('settings.shellStyle.layoutLabel')}</span>
          <div className="hi0-shellset__pills">
            {(
              [
                ['split', 'settings.shellStyle.layoutSplit'],
                ['floating', 'settings.shellStyle.layoutFloating'],
                ['merged', 'settings.shellStyle.layoutMerged'],
              ] as const
            ).map(([layout, labelKey]) => (
              <ToggleButton
                key={layout}
                pressed={style.layout === layout}
                className="hi0-shellset__pill"
                data-active={style.layout === layout ? 'true' : undefined}
                onClick={() => patch({ layout })}
              >
                {t(labelKey)}
              </ToggleButton>
            ))}
          </div>
        </div>

        <div className="hi0-macset__row">
          <span className="hi0-macset__row-title">{t('settings.shellStyle.markersLabel')}</span>
          <div className="hi0-shellset__pills">
            {(
              [
                ['numeral', 'settings.shellStyle.markersNumeral'],
                ['kanji', 'settings.shellStyle.markersKanji'],
                ['stroke', 'settings.shellStyle.markersStroke'],
              ] as const
            ).map(([markers, labelKey]) => (
              <ToggleButton
                key={markers}
                pressed={style.markers === markers}
                className="hi0-shellset__pill"
                data-active={style.markers === markers ? 'true' : undefined}
                onClick={() => patch({ markers })}
              >
                {t(labelKey)}
              </ToggleButton>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
});
