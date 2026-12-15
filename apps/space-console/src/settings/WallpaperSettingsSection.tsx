import {
  ExternalLink,
  Image as ImageIcon,
  ImagePlus,
  LoaderCircle,
  Pin,
  Plus,
  Shuffle,
  Trash2,
  WifiOff,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { openQuickLookExternalUrl } from '../components/SpaceQuickLookOverlay';
import { Button } from '../ui';
import {
  CURATED_PHOTOS,
  WALLPAPER_PRESETS,
  getCachedPhotoBlob,
  keepCurrentPhoto,
  loadMorePhotos,
  nextRandomWallpaper,
  photoCreditUrl,
  selectWallpaper,
  selectionKey,
  thumbUrl,
  useWallpaper,
  type WallpaperPhoto,
} from '../wallpapers';

export interface WallpaperSettingsSectionProps {
  active: boolean;
  customWallpaperUrl: string | null;
  uploadingWallpaper: boolean;
  onUploadWallpaper: (file: File | undefined) => void;
  onRemoveCustomWallpaper: () => void;
}

function PhotoThumb({
  photo,
  online,
  isCached,
}: {
  photo: WallpaperPhoto;
  online: boolean;
  isCached: boolean;
}) {
  const [cachedSrc, setCachedSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [photo.id, online]);

  useEffect(() => {
    if (!isCached) {
      setCachedSrc(null);
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    void getCachedPhotoBlob(photo.id).then((hit) => {
      if (!alive || !hit) return;
      objectUrl = URL.createObjectURL(hit.blob);
      setCachedSrc(objectUrl);
    });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [isCached, photo.id]);

  if (cachedSrc) {
    return (
      <img
        src={cachedSrc}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        className="hi0-macset__wp-photo-img"
      />
    );
  }

  if (!online || failed) {
    return (
      <span className="hi0-macset__wp-photo-empty" aria-hidden="true">
        <ImageIcon size={15} />
      </span>
    );
  }

  return (
    <img
      src={thumbUrl(photo.id)}
      alt=""
      crossOrigin="anonymous"
      referrerPolicy="no-referrer"
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
      className="hi0-macset__wp-photo-img"
    />
  );
}

export function WallpaperSettingsSection({
  active,
  customWallpaperUrl,
  uploadingWallpaper,
  onUploadWallpaper,
  onRemoveCustomWallpaper,
}: WallpaperSettingsSectionProps) {
  const { t, tDynamic } = useI18n();
  const prefs = useWallpaper((s) => s.prefs);
  const shown = useWallpaper((s) => s.shown);
  const pending = useWallpaper((s) => s.pending);
  const error = useWallpaper((s) => s.error);
  const more = useWallpaper((s) => s.more);
  const moreBusy = useWallpaper((s) => s.moreBusy);
  const online = useWallpaper((s) => s.online);
  const cachedPhotos = useWallpaper((s) => s.cachedPhotos);

  const wallpaperInputRef = useRef<HTMLInputElement>(null);
  const [gallerySeen, setGallerySeen] = useState(false);

  useEffect(() => {
    if (active && !gallerySeen) {
      setGallerySeen(true);
    }
  }, [active, gallerySeen]);

  const activeKey = selectionKey(prefs.selection);
  const isRandom = prefs.selection.kind === 'random';

  const cachedIdSet = useMemo(() => new Set(cachedPhotos.map((p) => p.id)), [cachedPhotos]);

  const galleryPhotos = useMemo(() => {
    const list: WallpaperPhoto[] = [...CURATED_PHOTOS, ...more];
    if (prefs.selection.kind === 'photo') {
      const pinned = prefs.selection.photo;
      if (!list.some((p) => p.id === pinned.id)) {
        list.unshift(pinned);
      }
    }
    if (!online && cachedPhotos.length > 0) {
      const seen = new Set<string>();
      const ordered: WallpaperPhoto[] = [];
      for (const p of cachedPhotos) {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          ordered.push(p);
        }
      }
      for (const p of list) {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          ordered.push(p);
        }
      }
      return ordered;
    }
    return list;
  }, [cachedPhotos, more, online, prefs.selection]);

  const randomUnavailableOffline = !online && cachedPhotos.length === 0;
  const randomPreviewUrl = isRandom && shown?.kind === 'photo' ? shown.url : undefined;
  const activePhoto = shown?.kind === 'photo' ? shown.photo : undefined;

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

      {/* Block 1: System Wallpapers (Slot #1 = Custom Wallpaper) */}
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
                    onClick={() => void selectWallpaper({ kind: 'custom' })}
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
                  onClick={() => void selectWallpaper({ kind: 'preset', id: preset.id })}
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

      {/* Block 2: Curated Wallpapers (Slot #1 = Random Wallpaper, Last = More Wallpapers) */}
      <div>
        <div className="hi0-macset__section-head">
          <span className="hi0-macset__section-label">{t('settings.wallpaper.curatedSection')}</span>
          {!online ? (
            <span className="hi0-macset__wp-offline-pill">
              <WifiOff size={11} aria-hidden="true" />
              <span>
                {cachedPhotos.length > 0
                  ? t('settings.wallpaper.offlineCached', { count: cachedPhotos.length })
                  : t('settings.wallpaper.offline')}
              </span>
            </span>
          ) : null}
        </div>
        <div className="hi0-macset__group">
          {gallerySeen ? (
            <div className="hi0-macset__wp-grid hi0-macset__wp-grid--photos">
              <button
                type="button"
                className="hi0-macset__wp-photo-tile hi0-macset__wp-photo-tile--random"
                data-selected={activeKey === 'random'}
                data-offline-unavailable={randomUnavailableOffline}
                disabled={randomUnavailableOffline}
                aria-pressed={activeKey === 'random'}
                aria-label={t('settings.wallpaper.randomPhoto')}
                title={
                  randomUnavailableOffline
                    ? t('settings.wallpaper.loadMoreOffline')
                    : t('settings.wallpaper.randomPhoto')
                }
                onClick={() => void selectWallpaper({ kind: 'random' })}
              >
                {randomPreviewUrl ? (
                  <img
                    src={randomPreviewUrl}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                    className="hi0-macset__wp-photo-img"
                  />
                ) : (
                  <span className="hi0-macset__wp-random-bg" aria-hidden="true" />
                )}
                <span className="hi0-macset__wp-overlay-icon hi0-macset__wp-overlay-icon--labeled">
                  {pending === 'random' ? (
                    <LoaderCircle size={15} className="hi0-spin" aria-hidden="true" />
                  ) : (
                    <Shuffle size={15} aria-hidden="true" />
                  )}
                  <span>{t('settings.wallpaper.randomPhoto')}</span>
                </span>
              </button>

              {galleryPhotos.map((photo) => {
                const key = `photo:${photo.id}`;
                const isSelected = activeKey === key;
                const isBusy = pending === key;
                const isCached = cachedIdSet.has(photo.id);
                const unavailableOffline = !online && !isCached;
                return (
                  <button
                    key={photo.id}
                    type="button"
                    className="hi0-macset__wp-photo-tile"
                    data-selected={isSelected}
                    data-offline-unavailable={unavailableOffline}
                    disabled={unavailableOffline}
                    aria-pressed={isSelected}
                    aria-label={t('settings.wallpaper.photoBy', { author: photo.author })}
                    title={
                      unavailableOffline
                        ? t('settings.wallpaper.photoOfflineTitle', { author: photo.author })
                        : t('settings.wallpaper.photoBy', { author: photo.author })
                    }
                    onClick={() => void selectWallpaper({ kind: 'photo', photo })}
                  >
                    <PhotoThumb photo={photo} online={online} isCached={isCached} />
                    {isBusy ? (
                      <span className="hi0-macset__wp-overlay-icon" aria-hidden="true">
                        <LoaderCircle size={15} className="hi0-spin" />
                      </span>
                    ) : null}
                    {isCached && !online ? (
                      <span className="hi0-macset__wp-cached-dot" aria-hidden="true" />
                    ) : null}
                  </button>
                );
              })}

              <button
                type="button"
                className="hi0-macset__wp-more-tile"
                disabled={!online || moreBusy}
                aria-label={t('settings.wallpaper.loadMore')}
                title={
                  online
                    ? t('settings.wallpaper.loadMore')
                    : t('settings.wallpaper.loadMoreOffline')
                }
                onClick={() => void loadMorePhotos()}
              >
                {moreBusy ? (
                  <LoaderCircle size={15} className="hi0-spin" aria-hidden="true" />
                ) : (
                  <>
                    <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
                    <span className="hi0-macset__wp-more-label">
                      {t('settings.wallpaper.loadMore')}
                    </span>
                  </>
                )}
              </button>
            </div>
          ) : null}

          {isRandom ? (
            <div className="hi0-macset__row">
              <span className="hi0-macset__row-title">{t('settings.wallpaper.randomSwitch')}</span>
              <div className="hi0-macset__row-right">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={pending === 'random'}
                  disabled={randomUnavailableOffline}
                  onClick={() => void nextRandomWallpaper()}
                >
                  <Shuffle size={13} aria-hidden="true" />
                  <span>{t('settings.wallpaper.nextPhoto')}</span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!activePhoto}
                  onClick={keepCurrentPhoto}
                >
                  <Pin size={13} aria-hidden="true" />
                  <span>{t('settings.wallpaper.keepPhoto')}</span>
                </Button>
              </div>
            </div>
          ) : null}

          {error ? (
            <div className="hi0-macset__row hi0-macset__wp-status-row" role="status">
              <span className="hi0-macset__wp-error">{error}</span>
            </div>
          ) : null}

          {activePhoto ? (
            <div className="hi0-macset__row hi0-macset__wp-credit-row">
              <span className="hi0-macset__wp-credit-label">
                {t('settings.wallpaper.photographer')}
              </span>
              <a
                href={photoCreditUrl(activePhoto)}
                target="_blank"
                rel="noopener noreferrer"
                className="hi0-macset__wp-credit-link"
                onClick={(ev) => {
                  ev.preventDefault();
                  openQuickLookExternalUrl(photoCreditUrl(activePhoto));
                }}
              >
                <span>{activePhoto.author}</span>
                <ExternalLink size={11} aria-hidden="true" />
              </a>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}
