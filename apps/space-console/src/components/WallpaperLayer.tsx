import { useEffect, useRef, useState } from 'react';
import {
  photoCreditUrl,
  startWallpaperEngine,
  syncWallpaperTheme,
  useWallpaper,
  type ShownWallpaper,
} from '../wallpapers';

const CROSSFADE_MS = 600;
const OVERVIEW_BLUR_EXIT_MS = 440;

interface WallpaperLayerProps {
  theme: 'light' | 'dark';
  overviewActive?: boolean;
}

function renderWallpaperMedia(item: ShownWallpaper, incoming: boolean, key?: number) {
  if (item.url) {
    return (
      <img
        key={key}
        src={item.url}
        alt=""
        draggable={false}
        style={item.css ? { background: item.css } : undefined}
        className={
          incoming ? 'hi0-wallpaper__layer hi0-wallpaper__img hi0-wallpaper__layer--in' : 'hi0-wallpaper__layer hi0-wallpaper__img'
        }
      />
    );
  }
  return (
    <div
      key={key}
      className={
        incoming ? 'hi0-wallpaper__layer hi0-wallpaper__layer--in' : 'hi0-wallpaper__layer'
      }
      style={{ background: item.css }}
    />
  );
}

export function WallpaperLayer({ theme, overviewActive = false }: WallpaperLayerProps) {
  const shown = useWallpaper((s) => s.shown);
  const [layers, setLayers] = useState<Array<{ id: number; item: ShownWallpaper }>>([]);
  const [blurMounted, setBlurMounted] = useState(Boolean(overviewActive));
  const [blurVisible, setBlurVisible] = useState(Boolean(overviewActive));
  const blurMountedRef = useRef(Boolean(overviewActive));
  const seqRef = useRef(0);

  useEffect(() => {
    startWallpaperEngine(theme);
  }, []);

  useEffect(() => {
    syncWallpaperTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (!shown) return;
    const id = ++seqRef.current;
    setLayers((prev) => [...prev.slice(-1), { id, item: shown }]);
    const timer = window.setTimeout(() => {
      setLayers((prev) => prev.filter((entry) => entry.id >= id));
    }, CROSSFADE_MS + 40);
    return () => window.clearTimeout(timer);
  }, [shown]);

  useEffect(() => {
    if (overviewActive) {
      blurMountedRef.current = true;
      setBlurMounted(true);
      let frame2 = 0;
      const frame1 = window.requestAnimationFrame(() => {
        frame2 = window.requestAnimationFrame(() => {
          setBlurVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(frame1);
        if (frame2) window.cancelAnimationFrame(frame2);
      };
    }

    if (!blurMountedRef.current) return;
    setBlurVisible(false);
    const timer = window.setTimeout(() => {
      blurMountedRef.current = false;
      setBlurMounted(false);
    }, OVERVIEW_BLUR_EXIT_MS + 40);
    return () => window.clearTimeout(timer);
  }, [overviewActive]);

  const activeWallpaper = shown ?? layers[layers.length - 1]?.item ?? null;

  return (
    <div className="hi0-wallpaper" aria-hidden="true">
      {layers.map(({ id, item }, index) => renderWallpaperMedia(item, index > 0, id))}
      {blurMounted && activeWallpaper ? (
        <div
          className="hi0-wallpaper__blur"
          data-visible={blurVisible ? 'true' : undefined}
        >
          {renderWallpaperMedia(activeWallpaper, false)}
        </div>
      ) : null}
    </div>
  );
}

export function WallpaperCredit() {
  const photo = useWallpaper((s) => (s.shown?.kind === 'photo' ? s.shown.photo : undefined));
  if (!photo?.author) return null;

  return (
    <a
      className="hi0-wallpaper-credit arc-ui"
      data-hi0-scope="dark-obsidian"
      data-hi0-theme="dark"
      href={photoCreditUrl(photo)}
      target="_blank"
      rel="noopener noreferrer"
      title={`Photo by ${photo.author} on Unsplash`}
      draggable={false}
    >
      {photo.author}
    </a>
  );
}
