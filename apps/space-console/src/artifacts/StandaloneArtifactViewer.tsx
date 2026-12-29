import { Crosshair, Home, Share2 } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { Button, ChromeButton, ToggleButton } from '../ui';
import {
  ARTIFACT_IFRAME_ALLOW,
  getArtifactIframeSandbox,
  isDedicatedArtifactSubdomainUrl,
} from './artifact-api';
import { ArtifactHistoryBanner } from './ArtifactHistoryBanner';
import { ArtifactInspectorDrawer, type ArtifactInspectorTab } from './ArtifactInspectorDrawer';
import { ArtifactLanShareDialog } from './ArtifactLanShareDialog';
import { ArtifactToolbarExtras } from './ArtifactToolbarExtras';
import { useArtifactHostSession } from './useArtifactHostSession';
import './artifact-shell.css';

interface StandaloneArtifactViewerProps {
  artifactId: string;
}

/**
 * Full-bleed, distraction-free Artifact viewer shell (mounted at `/?artifact=<id>`).
 * Single 44px matte header (Home · Title · `...` popover on left; Annotate · Share on right)
 * above an edge-to-edge dedicated-origin Secure Context iframe.
 */
export function StandaloneArtifactViewer({ artifactId }: StandaloneArtifactViewerProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const session = useArtifactHostSession({
    artifactId,
    iframeRef,
  });

  const title = session.detail?.artifact.title || t('artifact.badge');

  useEffect(() => {
    if (typeof document !== 'undefined' && title) {
      document.title = `${title} · Hi0`;
    }
  }, [title]);

  const handleOpenInspectorTab = (tab: ArtifactInspectorTab) => {
    session.setInspectorTab(tab);
    session.setInspectorOpen(true);
  };

  const homeHref = appendViewerTokenToUrl('/');
  const effectiveUrl = session.effectivePreviewUrl;

  return (
    <div className="hi0-art-viewer">
      <header className="hi0-art-viewer__bar">
        <div className="hi0-art-viewer__left">
          <a
            href={homeHref}
            className="hi0-art-viewer__home"
            aria-label={t('artifact.home')}
            title={t('artifact.home')}
          >
            <Home size={16} strokeWidth={1.8} aria-hidden="true" />
          </a>

          <h1 className="hi0-art-viewer__title" title={title}>
            {title}
          </h1>

          <ArtifactToolbarExtras
            artifactId={artifactId}
            versions={session.versions}
            selectedVersion={session.selectedVersion}
            onSelectVersion={session.setSelectedVersion}
            onRestoreVersion={session.restoreVersion}
            restoringVersion={session.restoringVersion}
            viewport={session.viewport}
            onSelectViewport={session.setViewport}
            inspectorOpen={session.inspectorOpen}
            onToggleInspector={() => session.setInspectorOpen((v) => !v)}
            onOpenInspectorTab={handleOpenInspectorTab}
            annotateMode={session.annotateMode}
            onToggleAnnotate={() => session.setAnnotateMode((v) => !v)}
            lanShared={Boolean(session.lanState?.shared)}
            hasDbCapability={Boolean(session.detail?.version?.capabilities?.db)}
            onOpenLanShare={() => session.setLanDialogOpen(true)}
            previewUrl={effectiveUrl}
            hideAnnotate
            menuAlign="left"
          />
        </div>

        <div className="hi0-art-viewer__right">
          <ToggleButton
            pressed={session.annotateMode}
            className="hi0-art-viewer__pill"
            data-active={session.annotateMode ? 'true' : 'false'}
            title={session.annotateMode ? t('artifact.annotateActive') : t('artifact.annotate')}
            onClick={() => session.setAnnotateMode((v) => !v)}
          >
            <Crosshair size={13} aria-hidden="true" />
            <span>{t('artifact.annotate')}</span>
          </ToggleButton>

          <ChromeButton
            className="hi0-art-viewer__pill"
            data-active={session.lanState?.shared ? 'true' : 'false'}
            onClick={() => session.setLanDialogOpen(true)}
          >
            <Share2 size={13} aria-hidden="true" />
            <span>{t('artifact.share')}</span>
          </ChromeButton>
        </div>
      </header>

      {session.isViewingHistoricalVersion && session.selectedVersion !== null ? (
        <ArtifactHistoryBanner
          viewingVersion={session.selectedVersion}
          latestVersion={session.latestVersion}
          restoring={session.restoringVersion}
          error={session.restoreError}
          onCompare={() => handleOpenInspectorTab('diff')}
          onBackToLatest={() => session.setSelectedVersion(null)}
          onRestore={() => void session.restoreVersion(session.selectedVersion ?? undefined)}
        />
      ) : null}

      <main className="hi0-art-viewer__main">
        {effectiveUrl ? (
          <div className="hi0-art-stage-split">
            <div className="hi0-art-viewport-canvas">
              <div
                className="hi0-art-viewport-frame-wrap"
                data-constrained={session.viewport !== 'full' ? 'true' : 'false'}
                style={
                  session.viewport !== 'full'
                    ? { width: `${session.viewport}px` }
                    : undefined
                }
              >
                <iframe
                  ref={iframeRef}
                  src={effectiveUrl}
                  title={title}
                  className="hi0-art-viewer__iframe"
                  sandbox={getArtifactIframeSandbox(effectiveUrl)}
                  allow={
                    isDedicatedArtifactSubdomainUrl(effectiveUrl)
                      ? ARTIFACT_IFRAME_ALLOW
                      : undefined
                  }
                  referrerPolicy="no-referrer"
                />
              </div>
            </div>

            {session.inspectorOpen ? (
              <ArtifactInspectorDrawer
                artifactId={artifactId}
                activeVersion={session.activeVersion}
                versions={session.versions}
                initialTab={session.inspectorTab}
                pendingAnchor={session.pendingAnchor}
                onClearPendingAnchor={() => session.setPendingAnchor(null)}
                onRestoreVersion={session.restoreVersion}
                restoringVersion={session.restoringVersion}
                onClose={() => session.setInspectorOpen(false)}
              />
            ) : null}
          </div>
        ) : (
          <div className="hi0-art-viewer__empty">
            <span>{session.detail === null ? t('artifact.loading') : t('artifact.notFound')}</span>
            <a href={homeHref} style={{ textDecoration: 'none' }}>
              <Button size="sm" variant="secondary">
                {t('artifact.home')}
              </Button>
            </a>
          </div>
        )}
      </main>

      <ArtifactLanShareDialog
        artifactId={artifactId}
        open={session.lanDialogOpen}
        initialState={session.lanState}
        onOpenChange={session.setLanDialogOpen}
        onStateChange={session.setLanState}
      />
    </div>
  );
}
