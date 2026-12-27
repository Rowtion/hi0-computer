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
 * Miniature Material Design 3 Navigation Rail schematic preview.
 * Strictly uses canonical `--md-sys-color-*` roles so light & dark themes stay native.
 */
function M3RailSchematicPreview({
  form,
  edge,
  layout,
}: {
  form: 'material' | 'outlined';
  edge: 'left' | 'right';
  layout: 'floating' | 'docked' | 'split';
}) {
  const isRight = edge === 'right';
  const railX = isRight ? 156 : 16;
  const railCx = railX + 6;
  const winX = isRight ? 18 : 34;
  const winW = 132;
  const leftWinW = 74;
  const rightWinX = winX + leftWinW + 6;
  const rightWinW = winW - leftWinW - 6;

  const railClass =
    form === 'outlined'
      ? 'hi0-shellset__svg-rail hi0-shellset__svg-rail--outlined'
      : 'hi0-shellset__svg-rail hi0-shellset__svg-rail--material';

  return (
    <svg
      className="hi0-shellset__svg"
      viewBox="0 0 184 104"
      fill="none"
      aria-hidden="true"
    >
      {/* Miniature desktop frame */}
      <rect x="10" y="4" width="164" height="96" rx="6" className="hi0-shellset__svg-frame" />

      {/* Subtle desktop canvas hints */}
      <rect x={winX} y="14" width={leftWinW} height="76" rx="4" className="hi0-shellset__svg-win" />
      <rect x={rightWinX} y="14" width={rightWinW} height="76" rx="4" className="hi0-shellset__svg-win" />

      {layout === 'docked' ? (
        <g>
          <rect
            x={isRight ? 160 : 10}
            y="4"
            width="14"
            height="96"
            rx="0"
            className={railClass}
          />
          <rect
            x={(isRight ? 167 : 17) - 3.5}
            y="11"
            width="7"
            height="7"
            rx="2.2"
            className="hi0-shellset__svg-fab"
          />
          <rect
            x={(isRight ? 167 : 17) - 4.2}
            y="24"
            width="8.4"
            height="5.2"
            rx="2.6"
            className="hi0-shellset__svg-active-pill"
          />
          <circle cx={isRight ? 167 : 17} cy="37" r="1.5" className="hi0-shellset__svg-dot" />
          <circle cx={isRight ? 167 : 17} cy="45" r="1.5" className="hi0-shellset__svg-dot" />
          <circle cx={isRight ? 167 : 17} cy="90" r="1.6" className="hi0-shellset__svg-dot" />
        </g>
      ) : layout === 'split' ? (
        <g>
          <rect x={railX} y="16" width="12" height="32" rx="6" className={railClass} />
          <rect x={railCx - 3.4} y="20" width="6.8" height="6.8" rx="2" className="hi0-shellset__svg-fab" />
          <rect x={railCx - 3.8} y="31" width="7.6" height="4.8" rx="2.4" className="hi0-shellset__svg-active-pill" />
          <circle cx={railCx} cy="41.5" r="1.4" className="hi0-shellset__svg-dot" />

          <rect x={railX} y="54" width="12" height="34" rx="6" className={railClass} />
          <circle cx={railCx} cy="62" r="1.5" className="hi0-shellset__svg-dot" />
          <circle cx={railCx} cy="71" r="1.5" className="hi0-shellset__svg-dot" />
          <circle cx={railCx} cy="80" r="1.5" className="hi0-shellset__svg-dot" />
        </g>
      ) : (
        <g>
          <rect x={railX} y="18" width="12" height="68" rx="6" className={railClass} />
          <rect x={railCx - 3.4} y="22.5" width="6.8" height="6.8" rx="2" className="hi0-shellset__svg-fab" />
          <rect x={railCx - 3.8} y="33.5" width="7.6" height="4.8" rx="2.4" className="hi0-shellset__svg-active-pill" />
          <line x1={railCx - 3} y1="44" x2={railCx + 3} y2="44" className="hi0-shellset__svg-sep" />
          <circle cx={railCx} cy="51.5" r="1.5" className="hi0-shellset__svg-dot" />
          <circle cx={railCx} cy="60" r="1.5" className="hi0-shellset__svg-dot" />
          <circle cx={railCx} cy="68.5" r="1.5" className="hi0-shellset__svg-dot" />
          <circle cx={railCx} cy="78" r="1.5" className="hi0-shellset__svg-dot" />
        </g>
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

      {/* Surface cards: Material Design 3 Elevated vs Outlined */}
      <div className="hi0-shellset__forms">
        {(
          [
            ['material', 'settings.shellStyle.formMaterial', 'settings.shellStyle.formMaterialDesc'],
            ['outlined', 'settings.shellStyle.formOutlined', 'settings.shellStyle.formOutlinedDesc'],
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
                <M3RailSchematicPreview form={form} edge={style.edge} layout={style.layout} />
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

      {/* Compact M3 control rows: Edge, Layout, Markers */}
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
                ['floating', 'settings.shellStyle.layoutFloating'],
                ['docked', 'settings.shellStyle.layoutDocked'],
                ['split', 'settings.shellStyle.layoutSplit'],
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
                ['dot', 'settings.shellStyle.markersDot'],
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
