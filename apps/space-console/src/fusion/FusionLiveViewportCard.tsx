import type { FusionCorner } from '@hi0/protocol';
import { ExternalLink, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useI18n } from '../i18n';
import { ChromeButton, IconButton } from '../ui';
import { useAnimatedPresence } from './fusion-orb-helpers';

interface FusionLiveViewportCardProps {
  open: boolean;
  corner: FusionCorner;
  title: string;
  aiActive: boolean;
  onExpandComputer: () => void;
  onCollapse: () => void;
  children: ReactNode;
}

/**
 * Attached passive Live Viewport preview card above/below the corner Spirit Orb.
 * Animates open/closed smoothly with corner-aware transform origin, and clicking directly
 * on the preview canvas or expand action collapses the preview and opens the 16:10
 * "Zero's Computer" native window.
 */
export function FusionLiveViewportCard({
  open,
  corner,
  title,
  aiActive,
  onExpandComputer,
  onCollapse,
  children,
}: FusionLiveViewportCardProps) {
  const { t } = useI18n();
  const { rendered, exiting } = useAnimatedPresence(open, 200);
  if (!rendered) return null;

  const orientation = corner.startsWith('top-') ? 'top' : 'bottom';
  const expandLabel = t('fusion.orb.expandComputer');

  return (
    <section
      className="hi0-fusion-live-viewport"
      aria-label={t('fusion.orb.liveViewportTitle')}
      data-orientation={orientation}
      data-exiting={exiting ? 'true' : 'false'}
      data-testid="fusion-live-viewport"
    >
      <header className="hi0-fusion-live-viewport__head">
        <span className="hi0-fusion-live-viewport__title">
          <span
            className="hi0-fusion-live-viewport__dot"
            data-ai-active={aiActive ? 'true' : 'false'}
          />
          <span>{title || t('fusion.orb.liveViewportTitle')}</span>
        </span>
        <span className="hi0-fusion-live-viewport__actions">
          <IconButton
            size="sm"
            variant="ghost"
            aria-label={expandLabel}
            title={expandLabel}
            onClick={onExpandComputer}
          >
            <ExternalLink size={13} aria-hidden="true" />
          </IconButton>
          <IconButton
            size="sm"
            variant="ghost"
            aria-label={t('fusion.orb.collapseViewport')}
            title={t('fusion.orb.collapseViewport')}
            onClick={onCollapse}
          >
            <X size={13} aria-hidden="true" />
          </IconButton>
        </span>
      </header>
      <div className="hi0-fusion-live-viewport__canvas">
        {children}
        <ChromeButton
          className="hi0-fusion-live-viewport__click-layer"
          aria-label={expandLabel}
          title={expandLabel}
          onClick={onExpandComputer}
          data-testid="fusion-live-viewport-expand-canvas"
        >
          <span className="hi0-fusion-live-viewport__affordance" aria-hidden="true">
            <ExternalLink size={12} />
            <span>{expandLabel}</span>
          </span>
        </ChromeButton>
      </div>
    </section>
  );
}
