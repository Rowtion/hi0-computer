import { Copy, ExternalLink, Layers, Share2, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { QuickLookOriginRect } from '../components/SpaceQuickLookOverlay';
import { useI18n, useI18nNamespace } from '../i18n';
import { formatFullTimestamp } from '../native-apps/activity-helpers';
import { Badge, ChromeButton } from '../ui';
import {
  deleteArtifactById,
  duplicateArtifactById,
  getArtifactStandaloneUrl,
  listArtifacts,
  makeArtifactQuickLookPath,
  type ArtifactListItem,
} from './artifact-api';
import './artifact-shell.css';

export interface ArtifactGallerySectionProps {
  query?: string;
  onOpenArtifact: (path: string, originRect?: QuickLookOriginRect | null) => void;
}

const CAP_LABELS: Record<string, string> = {
  db: 'artifact.cap.db',
  assets: 'artifact.cap.assets',
  sample: 'artifact.cap.sample',
  backend: 'artifact.cap.backend',
  downloads: 'artifact.cap.downloads',
};

export function ArtifactGallerySection({
  query = '',
  onOpenArtifact,
}: ArtifactGallerySectionProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const [artifacts, setArtifacts] = useState<ArtifactListItem[]>([]);

  const load = useCallback(async () => {
    const res = await listArtifacts(query);
    setArtifacts(res.artifacts);
  }, [query]);

  useEffect(() => {
    void load();
  }, [load]);

  if (artifacts.length === 0) {
    return null;
  }

  return (
    <section className="hi0-art-gallery-section" aria-label={t('artifact.gallery.sectionTitle')}>
      <div className="hi0-art-gallery-head">
        <h3 className="hi0-art-gallery-title">
          <Layers size={15} aria-hidden="true" />
          <span>{t('artifact.gallery.sectionTitle')}</span>
          <Badge tone="neutral" size="sm">
            {String(artifacts.length)}
          </Badge>
        </h3>
      </div>

      <div className="hi0-og-grid" role="list">
        {artifacts.map((art) => (
          <div key={art.id} role="listitem" className="hi0-og-card">
            <ChromeButton
              className="hi0-og-card__preview"
              style={{ width: '100%', border: 0, textAlign: 'left' }}
              onClick={(ev) => {
                const rect = ev.currentTarget.getBoundingClientRect();
                onOpenArtifact(makeArtifactQuickLookPath(art.id), {
                  left: rect.left,
                  top: rect.top,
                  width: rect.width,
                  height: rect.height,
                });
              }}
            >
              <div className="hi0-og-card__icon-stage">
                <Layers size={32} strokeWidth={1.6} aria-hidden="true" />
              </div>
              <span className="hi0-og-card__ext">
                {t('artifact.versionLabel', { version: art.latestVersion || 1 })}
              </span>
            </ChromeButton>

            <div className="hi0-og-card__body">
              <div className="hi0-og-card__title" title={art.title}>
                {art.title}
              </div>
              <div className="hi0-art-cap-chips">
                {art.capabilities
                  .filter((c) => c in CAP_LABELS)
                  .map((c) => (
                    <span key={c} className="hi0-art-cap-chip">
                      {t(CAP_LABELS[c] as Parameters<typeof t>[0])}
                    </span>
                  ))}
                {art.lanShared ? (
                  <span className="hi0-art-cap-chip">
                    <Share2 size={10} aria-hidden="true" />
                  </span>
                ) : null}
              </div>
              <div className="hi0-og-card__meta">
                <span className="tabular-nums">{formatFullTimestamp(art.updatedAt)}</span>
                <div className="hi0-art-comment-actions">
                  <a
                    className="hi0-art-vp-btn"
                    href={getArtifactStandaloneUrl(art.id)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={t('artifact.openFullViewer')}
                    aria-label={t('artifact.openFullViewer')}
                    onClick={(ev) => ev.stopPropagation()}
                  >
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                  <ChromeButton
                    className="hi0-art-vp-btn"
                    title={t('artifact.gallery.duplicate')}
                    aria-label={t('artifact.gallery.duplicate')}
                    onClick={async (ev) => {
                      ev.stopPropagation();
                      await duplicateArtifactById(art.id);
                      await load();
                    }}
                  >
                    <Copy size={12} aria-hidden="true" />
                  </ChromeButton>
                  <ChromeButton
                    className="hi0-art-vp-btn"
                    title={t('artifact.comments.delete')}
                    aria-label={t('artifact.comments.delete')}
                    onClick={async (ev) => {
                      ev.stopPropagation();
                      await deleteArtifactById(art.id);
                      await load();
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </ChromeButton>
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
