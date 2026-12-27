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

      {/* Form cards: V3 · Light vs V3 · Paper (independent of wallpaper light/dark theme) */}
      <div className="hi0-shellset__forms">
        <ToggleButton
          pressed={style.form === 'light'}
          className="hi0-shellset__form-card"
          data-selected={style.form === 'light' ? 'true' : undefined}
          data-shell-form-option="light"
          onClick={() => patch({ form: 'light' })}
        >
          <span
            className="hi0-shellset__preview hi0-shellset__preview--light"
            data-hi0-theme="dark"
            data-hi0-scope="dark-obsidian"
            aria-hidden="true"
          >
            <span className="hi0-shellset__preview-rail">
              <span className="hi0-shellset__preview-bead hi0-shellset__preview-bead--top">
                <span className="hi0-shellset__preview-dot hi0-shellset__preview-dot--active" />
                <span className="hi0-shellset__preview-dot" />
                <span className="hi0-shellset__preview-dot" />
              </span>
              <span className="hi0-shellset__preview-bead" />
              <span className="hi0-shellset__preview-bead" />
            </span>
            <span className="hi0-shellset__preview-canvas">
              <span className="hi0-shellset__preview-win" />
            </span>
          </span>
          <span className="hi0-shellset__form-meta">
            <span className="hi0-shellset__form-title">{t('settings.shellStyle.formLight')}</span>
            <span className="hi0-shellset__form-desc">
              {t('settings.shellStyle.formLightDesc')}
            </span>
          </span>
        </ToggleButton>

        <ToggleButton
          pressed={style.form === 'paper'}
          className="hi0-shellset__form-card"
          data-selected={style.form === 'paper' ? 'true' : undefined}
          data-shell-form-option="paper"
          onClick={() => patch({ form: 'paper' })}
        >
          <span
            className="hi0-shellset__preview hi0-shellset__preview--paper"
            data-hi0-theme="light"
            aria-hidden="true"
          >
            <span className="hi0-shellset__preview-rail hi0-shellset__preview-rail--paper">
              <span className="hi0-shellset__preview-bead hi0-shellset__preview-bead--top">
                <span className="hi0-shellset__preview-dot hi0-shellset__preview-dot--active" />
                <span className="hi0-shellset__preview-dot" />
                <span className="hi0-shellset__preview-dot" />
              </span>
              <span className="hi0-shellset__preview-bead" />
              <span className="hi0-shellset__preview-bead" />
            </span>
            <span className="hi0-shellset__preview-canvas">
              <span className="hi0-shellset__preview-win" />
            </span>
          </span>
          <span className="hi0-shellset__form-meta">
            <span className="hi0-shellset__form-title">{t('settings.shellStyle.formPaper')}</span>
            <span className="hi0-shellset__form-desc">
              {t('settings.shellStyle.formPaperDesc')}
            </span>
          </span>
        </ToggleButton>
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
