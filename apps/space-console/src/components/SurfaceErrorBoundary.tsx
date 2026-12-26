import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { t, type MessageKey, type MessageVars } from '../i18n';
import { isStaleChunkError, requestAppReload } from '../lib/lazy-with-reload';
import { copyTextToClipboard } from '../lib/clipboard';
import { Button } from '../ui';
import { OverlayDragStrip } from './OverlayDragStrip';

export interface SurfaceErrorBoundaryProps {
  /** Human-readable surface identifier for diagnostics and fallback heading. */
  surfaceName: string;
  /** Optional key that automatically resets the boundary when changed. */
  resetKey?: string | number | null;
  /** Optional custom fallback renderer. */
  fallback?: ReactNode;
  /** Optional dismiss handler for overlays/modals so users can close a crashed surface cleanly. */
  onClose?: () => void;
  /** Visual presentation mode: 'inline' fits inside its container; 'overlay' floats cleanly over the desktop. */
  presentation?: 'inline' | 'overlay';
  children: ReactNode;
}

interface SurfaceErrorBoundaryState {
  hasError: boolean;
  reloading: boolean;
  isStaleChunk: boolean;
  diagnosticText: string;
  copied: boolean;
  retryNonce: number;
}

function safeTranslate(key: MessageKey, fallback: string, vars?: MessageVars): string {
  try {
    return t(key, vars);
  } catch {
    return fallback;
  }
}

export function formatBoundaryDiagnostics(params: {
  surfaceName: string;
  error: unknown;
  componentStack?: string | null;
  timestamp?: string;
}): string {
  const ts = params.timestamp ?? new Date().toISOString();
  const lines = [`Surface: ${params.surfaceName}`, `Time: ${ts}`];
  if (params.error instanceof Error) {
    lines.push(`Error: ${params.error.name}: ${params.error.message}`);
    if (params.error.stack) {
      lines.push('', 'Stack:', params.error.stack.trim());
    }
  } else if (params.error !== undefined && params.error !== null) {
    lines.push(`Error: ${String(params.error)}`);
  }
  if (params.componentStack && params.componentStack.trim().length > 0) {
    lines.push('', 'Component stack:', params.componentStack.trim());
  }
  return lines.join('\n');
}

/**
 * Granular React ErrorBoundary isolating secondary surfaces, overlays, native apps,
 * and desktop widgets so a render crash stays contained and never tears down the
 * active Hi0 desktop session.
 */
export class SurfaceErrorBoundary extends Component<
  SurfaceErrorBoundaryProps,
  SurfaceErrorBoundaryState
> {
  private copiedTimer: number | null = null;

  override state: SurfaceErrorBoundaryState = {
    hasError: false,
    reloading: false,
    isStaleChunk: false,
    diagnosticText: '',
    copied: false,
    retryNonce: 0,
  };

  static getDerivedStateFromError(error: unknown): Partial<SurfaceErrorBoundaryState> {
    const stale = isStaleChunkError(error);
    if (stale && requestAppReload(false)) {
      return {
        hasError: true,
        reloading: true,
        isStaleChunk: true,
        copied: false,
      };
    }
    return {
      hasError: true,
      reloading: false,
      isStaleChunk: stale,
      copied: false,
    };
  }

  override componentDidUpdate(prevProps: SurfaceErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.clearCopiedTimer();
      this.setState((prev) => ({
        hasError: false,
        reloading: false,
        isStaleChunk: false,
        diagnosticText: '',
        copied: false,
        retryNonce: prev.retryNonce + 1,
      }));
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[hi0-surface-boundary:${this.props.surfaceName}]`, error, info.componentStack);
    if (isStaleChunkError(error)) {
      requestAppReload(false);
    }
    const diagnosticText = formatBoundaryDiagnostics({
      surfaceName: this.props.surfaceName,
      error,
      componentStack: info.componentStack,
    });
    this.setState({ diagnosticText });
  }

  override componentWillUnmount(): void {
    this.clearCopiedTimer();
  }

  private clearCopiedTimer(): void {
    if (this.copiedTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.copiedTimer);
      this.copiedTimer = null;
    }
  }

  private readonly handleRetry = () => {
    this.clearCopiedTimer();
    this.setState((prev) => ({
      hasError: false,
      reloading: false,
      isStaleChunk: false,
      diagnosticText: '',
      copied: false,
      retryNonce: prev.retryNonce + 1,
    }));
  };

  private readonly handleClose = () => {
    this.clearCopiedTimer();
    this.setState((prev) => ({
      hasError: false,
      reloading: false,
      isStaleChunk: false,
      diagnosticText: '',
      copied: false,
      retryNonce: prev.retryNonce + 1,
    }));
    this.props.onClose?.();
  };

  private readonly handleCopyDetails = () => {
    const text =
      this.state.diagnosticText ||
      formatBoundaryDiagnostics({
        surfaceName: this.props.surfaceName,
        error: null,
      });
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      this.clearCopiedTimer();
      this.setState({ copied: true });
      if (typeof window !== 'undefined') {
        this.copiedTimer = window.setTimeout(() => {
          this.copiedTimer = null;
          this.setState({ copied: false });
        }, 2000);
      }
    });
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return <Fragment key={this.state.retryNonce}>{this.props.children}</Fragment>;
    }
    if (this.props.fallback !== undefined) {
      return this.props.fallback;
    }

    const isOverlay = this.props.presentation === 'overlay';
    const hasClose = typeof this.props.onClose === 'function';

    const card = this.state.reloading ? (
      <div role="status" className="hi0-err-card hi0-err-card--reloading">
        {safeTranslate('errorBoundary.rootRefreshing', 'Refreshing interface…')}
      </div>
    ) : (
      <div
        role="alert"
        data-surface-error-boundary={this.props.surfaceName}
        className={
          isOverlay
            ? 'hi0-err-card hi0-err-card--surface-overlay'
            : 'hi0-err-card hi0-err-card--surface-inline'
        }
      >
        <div className="hi0-err-header">
          <strong className="hi0-err-title hi0-err-title--surface">
            {this.state.isStaleChunk
              ? safeTranslate('errorBoundary.rootStaleTitle', 'Interface updated — reload required')
              : safeTranslate(
                  'errorBoundary.surfaceTitle',
                  `${this.props.surfaceName} ran into an unexpected error`,
                  { surface: this.props.surfaceName },
                )}
          </strong>
          <span className="hi0-err-hint">
            {hasClose
              ? safeTranslate(
                  'errorBoundary.surfaceHint',
                  'Your desktop session is still intact. You can retry or close this panel.',
                )
              : safeTranslate(
                  'errorBoundary.surfaceHintNoClose',
                  'Your desktop session is still intact. Try reloading this panel.',
                )}
          </span>
        </div>

        <div className="hi0-err-actions">
          {this.state.isStaleChunk ? (
            <Button size="sm" variant="primary" onClick={() => requestAppReload(true)}>
              {safeTranslate('errorBoundary.reload', 'Reload')}
            </Button>
          ) : (
            <Button size="sm" variant="primary" onClick={this.handleRetry}>
              {safeTranslate('errorBoundary.retry', 'Retry')}
            </Button>
          )}

          {hasClose ? (
            <Button size="sm" variant="secondary" onClick={this.handleClose}>
              {safeTranslate('common.close', 'Close')}
            </Button>
          ) : null}

          <Button
            size="sm"
            variant="ghost"
            className="hi0-err-actions__push"
            onClick={this.handleCopyDetails}
          >
            {this.state.copied
              ? safeTranslate('common.copied', 'Copied')
              : safeTranslate('errorBoundary.copyDetails', 'Copy details')}
          </Button>
        </div>

        {this.state.diagnosticText ? (
          <details className="hi0-err-details hi0-err-details--surface">
            <summary className="hi0-err-summary">
              {safeTranslate('errorBoundary.detailsShow', 'Technical details')}
            </summary>
            <pre className="hi0-err-pre hi0-err-pre--surface">
              {this.state.diagnosticText}
            </pre>
          </details>
        ) : null}
      </div>
    );

    if (isOverlay) {
      return (
        <div
          className="hi0-err-surface-overlay"
          style={{ zIndex: 'var(--z-overlay-error-recovery, 6050)' as unknown as number }}
        >
          <OverlayDragStrip zIndex={6051} />
          {card}
        </div>
      );
    }

    return (
      <div className="hi0-err-surface-inline">
        {card}
      </div>
    );
  }
}
