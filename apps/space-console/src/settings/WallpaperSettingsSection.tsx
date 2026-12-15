import { ImagePlus, LoaderCircle, Trash2 } from 'lucide-react';
import { useRef } from 'react';
import { useI18n } from '../i18n';
import {
  WALLPAPER_PRESETS,
  selectWallpaper,
  selectionKey,
  useWallpaper,
} from '../wallpapers';

export interface WallpaperSettingsSectionProps {
  customWallpaperUrl: string | null;
  uploadingWallpaper: boolean;
  onUploadWallpaper: (file: File | undefined) => void;
  onRemoveCustomWallpaper: () => void;
}

export function WallpaperSettingsSection({
  customWallpaperUrl,
  uploadingWallpaper,
  onUploadWallpaper,
  onRemoveCustomWallpaper,
}: WallpaperSettingsSectionProps) {
  const { t, tDynamic } = useI18n();
  const prefs = useWallpaper((s) => s.prefs);
  const wallpaperInputRef = useRef<HTMLInputElement>(null);
  const activeKey = selectionKey(prefs.selection);

  return (
    <>
      <input
        ref={wallpaperInputRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(ev) => {
          onUploadWallpaper(ev.target.files?.[0]);
          ev.target.value = '';
        }}
      />

      <div>
        <div className="hi0-macset__section-label">{t('settings.wallpaper.sectionTitle')}</div>
        <div className="hi0-macset__group">
          <div className="hi0-macset__wp-grid">
            {customWallpaperUrl ? (
              <div className="hi0-macset__wp-card" data-selected={activeKey === 'custom'}>
                <div className="hi0-macset__wp-thumb hi0-macset__wp-thumb--custom-filled">
                  <button
                    type="button"
                    className="hi0-macset__wp-thumb-hit"
                    aria-label={t('settings.wallpaper.customImage')}
                    onClick={() => selectWallpaper({ kind: 'custom' })}
                  >
                    <img
                      src={customWallpaperUrl}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      draggable={false}
                      className="hi0-macset__wp-photo-img"
                    />
                  </button>
                  <div className="hi0-macset__wp-custom-actions">
                    <button
                      type="button"
                      className="hi0-macset__wp-custom-act"
                      title={t('settings.wallpaper.choosePhoto')}
                      aria-label={t('settings.wallpaper.choosePhoto')}
                      disabled={uploadingWallpaper}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        wallpaperInputRef.current?.click();
                      }}
                    >
                      {uploadingWallpaper ? (
                        <LoaderCircle size={12} className="hi0-spin" aria-hidden="true" />
                      ) : (
                        <ImagePlus size={12} aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="hi0-macset__wp-custom-act hi0-macset__wp-custom-act--danger"
                      title={t('common.remove')}
                      aria-label={t('common.remove')}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        onRemoveCustomWallpaper();
                      }}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <span className="hi0-macset__wp-name">{t('settings.wallpaper.customImage')}</span>
              </div>
            ) : (
              <button
                type="button"
                className="hi0-macset__wp-card"
                disabled={uploadingWallpaper}
                onClick={() => wallpaperInputRef.current?.click()}
              >
                <span className="hi0-macset__wp-thumb hi0-macset__wp-thumb--upload">
                  {uploadingWallpaper ? (
                    <LoaderCircle size={18} className="hi0-spin" aria-hidden="true" />
                  ) : (
                    <ImagePlus size={18} strokeWidth={1.7} aria-hidden="true" />
                  )}
                </span>
                <span className="hi0-macset__wp-name">{t('settings.wallpaper.customImage')}</span>
              </button>
            )}

            {WALLPAPER_PRESETS.map((preset) => {
              const key = `preset:${preset.id}`;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="hi0-macset__wp-card"
                  data-selected={activeKey === key}
                  onClick={() => selectWallpaper({ kind: 'preset', id: preset.id })}
                >
                  <span
                    className="hi0-macset__wp-thumb"
                    style={{ background: preset.background }}
                  >
                    {preset.image ? (
                      <img
                        src={preset.image}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        draggable={false}
                        className="hi0-macset__wp-photo-img"
                      />
                    ) : null}
                  </span>
                  <span className="hi0-macset__wp-name">
                    {tDynamic(`wallpaper.preset.${preset.id}`, preset.name)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
