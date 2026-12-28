import { useEffect, useRef, useState, type ReactNode } from 'react';
import { OutputFileIcon } from './OutputFileIcon';
import './output-thumbnail.css';

export type OutputThumbnailState = 'loading' | 'loaded' | 'error';

export interface OutputThumbnailProps {
  src: string;
  name: string;
  alt?: string;
  isDirectory?: boolean;
  iconSize?: number;
  fallbackIcon?: ReactNode;
  className?: string;
  imgClassName?: string;
  loading?: 'lazy' | 'eager';
  decoding?: 'async' | 'sync' | 'auto';
  draggable?: boolean;
  onLoad?: () => void;
  onError?: () => void;
}

export function OutputThumbnail({
  src,
  name,
  alt = '',
  isDirectory = false,
  iconSize = 16,
  fallbackIcon,
  className,
  imgClassName,
  loading = 'lazy',
  decoding = 'async',
  draggable = false,
  onLoad,
  onError,
}: OutputThumbnailProps) {
  const [loadState, setLoadState] = useState<{ src: string; status: OutputThumbnailState }>(() => ({
    src,
    status: src ? 'loading' : 'error',
  }));
  const imgRef = useRef<HTMLImageElement | null>(null);

  const status: OutputThumbnailState = !src
    ? 'error'
    : loadState.src === src
      ? loadState.status
      : 'loading';

  useEffect(() => {
    if (!src) return;
    const img = imgRef.current;
    if (!img || !img.complete) return;
    if (img.naturalWidth > 0) {
      setLoadState({ src, status: 'loaded' });
    } else {
      setLoadState({ src, status: 'error' });
    }
  }, [src]);

  const wrapperClass = className ? `hi0-output-thumb ${className}` : 'hi0-output-thumb';
  const imageClass = imgClassName ? `hi0-output-thumb__img ${imgClassName}` : 'hi0-output-thumb__img';

  return (
    <span className={wrapperClass} data-state={status}>
      {status === 'error' ? (
        <span className="hi0-output-thumb__fallback" aria-hidden="true">
          {fallbackIcon ?? (
            <OutputFileIcon name={name} isDirectory={isDirectory} size={iconSize} />
          )}
        </span>
      ) : (
        <>
          {status === 'loading' ? (
            <span className="hi0-output-thumb__placeholder" aria-hidden="true" />
          ) : null}
          <img
            ref={imgRef}
            src={src}
            alt={alt}
            loading={loading}
            decoding={decoding}
            draggable={draggable}
            className={imageClass}
            onLoad={() => {
              setLoadState({ src, status: 'loaded' });
              onLoad?.();
            }}
            onError={() => {
              setLoadState({ src, status: 'error' });
              onError?.();
            }}
          />
        </>
      )}
    </span>
  );
}
