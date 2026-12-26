import { Component, Fragment, useEffect, useId, useRef, type ErrorInfo, type ReactNode } from 'react';
import { t, type MessageKey, type MessageVars } from '../i18n';
import { isStaleChunkError, requestAppReload } from '../lib/lazy-with-reload';
import { copyTextToClipboard } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { OverlayDialog } from './arc/dialog/overlay-dialog';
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

    const renderCard = (ids?: { titleId: string; descId: string }) =>
      this.state.reloading ? (
      <div
        role="status"
        style={{
          padding: '14px 18px',
          borderRadius: '12px',
          background: 'var(--hi0-card, #ffffff)',
          border: '1px solid var(--hi0-border-strong, rgba(17, 19, 24, 0.14))',
          boxShadow: 'var(--hi0-shadow-resting)',
          color: 'var(--hi0-ink-secondary, #525866)',
          fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, system-ui, sans-serif)',
          fontSize: '13px',
        }}
      >
        {safeTranslate('errorBoundary.rootRefreshing', 'Refreshing interface…')}
      </div>
    ) : (
      <div
        role={isOverlay ? undefined : 'alert'}
        data-surface-error-boundary={this.props.surfaceName}
        style={{
          width: isOverlay ? 'min(420px, calc(100vw - 32px))' : '100%',
          maxWidth: isOverlay ? '420px' : '460px',
          minWidth: 0,
          boxSizing: 'border-box',
          padding: '14px 16px',
          borderRadius: '12px',
          background: 'var(--hi0-card, #ffffff)',
          border: '1px solid var(--hi0-border-strong, rgba(17, 19, 24, 0.14))',
          boxShadow: isOverlay ? 'var(--hi0-shadow-floating, var(--hi0-shadow-resting))' : 'var(--hi0-shadow-resting)',
          color: 'var(--hi0-ink, #111318)',
          fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, system-ui, sans-serif)',
          fontSize: '12.5px',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <strong
            id={ids?.titleId}
            style={{ fontSize: '13px', fontWeight: 600, color: 'var(--hi0-ink-strong, #111318)' }}
          >
            {this.state.isStaleChunk
              ? safeTranslate('errorBoundary.rootStaleTitle', 'Interface updated — reload required')
              : safeTranslate(
                  'errorBoundary.surfaceTitle',
                  `${this.props.surfaceName} ran into an unexpected error`,
                  { surface: this.props.surfaceName },
                )}
          </strong>
          <span
            id={ids?.descId}
            style={{ color: 'var(--hi0-ink-secondary, #525866)', lineHeight: 1.45 }}
          >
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

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
          {this.state.isStaleChunk ? (
            <button
              type="button"
              onClick={() => requestAppReload(true)}
              style={{
                height: '28px',
                padding: '0 12px',
                borderRadius: '8px',
                border: 'none',
                background: 'var(--hi0-accent, #1868c4)',
                color: 'var(--hi0-accent-on, #ffffff)',
                fontSize: '12px',
                fontWeight: 560,
                cursor: 'pointer',
              }}
            >
              {safeTranslate('errorBoundary.reload', 'Reload')}
            </button>
          ) : (
            <button
              type="button"
              onClick={this.handleRetry}
              style={{
                height: '28px',
                padding: '0 12px',
                borderRadius: '8px',
                border: 'none',
                background: 'var(--hi0-accent, #1868c4)',
                color: 'var(--hi0-accent-on, #ffffff)',
                fontSize: '12px',
                fontWeight: 560,
                cursor: 'pointer',
              }}
            >
              {safeTranslate('errorBoundary.retry', 'Retry')}
            </button>
          )}

          {hasClose ? (
            <button
              type="button"
              onClick={this.handleClose}
              style={{
                height: '28px',
                padding: '0 12px',
                borderRadius: '8px',
                border: '1px solid var(--hi0-border-strong, rgba(17, 19, 24, 0.14))',
                background: 'var(--hi0-control, transparent)',
                color: 'var(--hi0-ink-strong, #111318)',
                fontSize: '12px',
                fontWeight: 540,
                cursor: 'pointer',
              }}
            >
              {safeTranslate('common.close', 'Close')}
            </button>
          ) : null}

          <button
            type="button"
            onClick={this.handleCopyDetails}
            style={{
              height: '28px',
              padding: '0 10px',
              borderRadius: '8px',
              border: '1px solid var(--hi0-border, rgba(17, 19, 24, 0.1))',
              background: 'transparent',
              color: 'var(--hi0-ink-secondary, #525866)',
              fontSize: '11.5px',
              fontWeight: 520,
              cursor: 'pointer',
              marginLeft: 'auto',
            }}
          >
            {this.state.copied
              ? safeTranslate('common.copied', 'Copied')
              : safeTranslate('errorBoundary.copyDetails', 'Copy details')}
          </button>
        </div>

        {this.state.diagnosticText ? (
          <details
            style={{
              borderTop: '1px solid var(--hi0-border, rgba(17, 19, 24, 0.085))',
              paddingTop: '8px',
            }}
          >
            <summary
              style={{
                fontSize: '11.5px',
                color: 'var(--hi0-ink-secondary, #525866)',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              {safeTranslate('errorBoundary.detailsShow', 'Technical details')}
            </summary>
            <pre
              style={{
                margin: '8px 0 0',
                padding: '8px 10px',
                borderRadius: '8px',
                background: 'var(--hi0-canvas, #f5f6f8)',
                border: '1px solid var(--hi0-border, rgba(17, 19, 24, 0.085))',
                color: 'var(--hi0-ink-secondary, #525866)',
                fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
                fontSize: '11px',
                lineHeight: 1.45,
                maxHeight: '140px',
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {this.state.diagnosticText}
            </pre>
          </details>
        ) : null}
      </div>
    );

    if (isOverlay) {
      return (
        <OverlayErrorDialog
          hasClose={hasClose}
          onClose={hasClose ? this.handleClose : undefined}
          isReloading={this.state.reloading}
          renderCard={renderCard}
        />
      );
    }

    return (
      <div
        style={{
          display: 'grid',
          placeItems: 'center',
          width: '100%',
          minWidth: 0,
          height: '100%',
          padding: '12px',
          boxSizing: 'border-box',
        }}
      >
        {renderCard()}
      </div>
    );
  }
}

const OVERLAY_BACKDROP_STYLE = {
  position: 'fixed' as const,
  inset: 0,
  zIndex: 'var(--z-overlay-error-recovery, 6050)' as unknown as number,
  display: 'grid',
  placeItems: 'center',
  padding: '24px',
  background: 'rgba(17, 19, 24, 0.32)',
};

class OverlayDialogFallbackBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: Error): void {
    console.error('[hi0-surface-boundary:overlay-dialog-fallback]', error);
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

interface OverlayErrorDialogProps {
  hasClose: boolean;
  onClose?: () => void;
  isReloading: boolean;
  renderCard: (ids: { titleId: string; descId: string }) => ReactNode;
}

function OverlayErrorDialog({
  hasClose,
  onClose,
  isReloading,
  renderCard,
}: OverlayErrorDialogProps) {
  const reactId = useId();
  const titleId = `hi0-surface-err-title-${reactId}`;
  const descId = `hi0-surface-err-desc-${reactId}`;
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const capturedFocusRef = useRef(false);

  if (!capturedFocusRef.current) {
    capturedFocusRef.current = true;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    previousFocusRef.current =
      typeof HTMLElement !== 'undefined' &&
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;
  }

  useEffect(() => {
    return () => {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (!target || !target.isConnected) return;
      const restore = () => {
        if (target.isConnected) {
          target.focus({ preventScroll: true });
        }
      };
      restore();
      if (typeof window !== 'undefined') {
        window.requestAnimationFrame(restore);
      }
    };
  }, []);

  useEscapeLayer(hasClose, ESCAPE_LAYER_PRIORITY.OVERLAY_ERROR_RECOVERY, () => {
    onClose?.();
    return true;
  });

  const card = renderCard({ titleId, descId });
  const plainFallback = (
    <div
      role={isReloading ? 'status' : 'alertdialog'}
      aria-modal={isReloading ? undefined : 'true'}
      aria-labelledby={isReloading ? undefined : titleId}
      aria-describedby={isReloading ? undefined : descId}
      style={OVERLAY_BACKDROP_STYLE}
    >
      <OverlayDragStrip zIndex={6051} />
      {card}
    </div>
  );

  return (
    <OverlayDialogFallbackBoundary fallback={plainFallback}>
      <OverlayDialog
        open
        onOpenChange={(nextOpen) => {
          if (!nextOpen && hasClose) {
            onClose?.();
          }
        }}
        role={isReloading ? 'status' : 'alertdialog'}
        aria-labelledby={isReloading ? undefined : titleId}
        aria-describedby={isReloading ? undefined : descId}
        returnFocusRef={previousFocusRef}
        onEscapeKeyDown={(ev) => {
          ev.preventDefault();
        }}
        onPointerDownOutside={(ev) => {
          ev.preventDefault();
        }}
        onInteractOutside={(ev) => {
          ev.preventDefault();
        }}
        asChild
      >
        <div style={OVERLAY_BACKDROP_STYLE}>
          <OverlayDragStrip zIndex={6051} />
          {card}
        </div>
      </OverlayDialog>
    </OverlayDialogFallbackBoundary>
  );
}
