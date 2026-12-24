import { useEffect, useRef, useState } from 'react';
import {
  photoCreditUrl,
  startWallpaperEngine,
  syncWallpaperTheme,
  useWallpaper,
  type ShownWallpaper,
} from '../wallpapers';

const CROSSFADE_MS = 600;

interface WallpaperLayerProps {
  theme: 'light' | 'dark';
}

export function WallpaperLayer({ theme }: WallpaperLayerProps) {
  const shown = useWallpaper((s) => s.shown);
  const [layers, setLayers] = useState<Array<{ id: number; item: ShownWallpaper }>>([]);
  const seqRef = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: omitted render-scope helpers/refs are intentionally excluded from hook dependencies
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

  return (
    <div className="hi0-wallpaper" aria-hidden="true">
      {layers.map(({ id, item }, index) => {
        const incoming = index > 0;
        if (item.url) {
          return (
            <img
              key={id}
              src={item.url}
              alt=""
              draggable={false}
              style={item.css ? { background: item.css } : undefined}
              className={
                incoming
                  ? 'hi0-wallpaper__layer hi0-wallpaper__img hi0-wallpaper__layer--in'
                  : 'hi0-wallpaper__layer hi0-wallpaper__img'
              }
            />
          );
        }
        return (
          <div
            key={id}
            className={
              incoming ? 'hi0-wallpaper__layer hi0-wallpaper__layer--in' : 'hi0-wallpaper__layer'
            }
            style={{ background: item.css }}
          />
        );
      })}
    </div>
  );
}

export function WallpaperCredit() {
  const photo = useWallpaper((s) => (s.shown?.kind === 'photo' ? s.shown.photo : undefined));
  if (!photo?.author) return null;

  return (
    <a
      className="hi0-wallpaper-credit"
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
