import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { useI18n, type LocaleId } from '../i18n';
import { copyTextToClipboard } from '../lib/clipboard';
import { formatCrashDetails } from '../lib/crash-report';
import { isStaleChunkError, requestAppReload } from '../lib/lazy-with-reload';
import { useDocumentTitle } from '../lib/use-document-title';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import { HI0_ISSUES_URL } from '../settings/diagnostics-helpers';
import { ShellWindowChrome } from './ShellWindowChrome';

const HI0_APP_VERSION = '0.4.0';

interface AppErrorBoundaryProps {
  children: ReactNode;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  reloading: boolean;
  isStaleChunk: boolean;
  errorMessage: string;
  errorStack: string;
  componentStack: string;
  copied: boolean;
  retryNonce: number;
}

export function AppErrorBoundaryFallback({
  reloading,
  isStaleChunk,
  errorMessage = '',
  errorStack = '',
  componentStack = '',
  copied = false,
  onTryAgain,
  onCopyDetails,
  onReportIssue,
}: {
  reloading: boolean;
  isStaleChunk: boolean;
  errorMessage?: string;
  errorStack?: string;
  componentStack?: string;
  copied?: boolean;
  onTryAgain?: () => void;
  onCopyDetails?: (locale: LocaleId) => void;
  onReportIssue?: () => void;
}) {
  const { t, locale } = useI18n();
  const title = isStaleChunk ? t('errorBoundary.staleChunk') : t('errorBoundary.unexpected');
  const skipLabel = t('shell.skipToMain');

  useDocumentTitle(reloading ? t('errorBoundary.refreshing') : title);

  if (reloading) {
    return (
      <>
        {/* biome-ignore lint/a11y/useValidAnchor: WCAG skip-to-main anchor intentionally focuses the main landmark on click */}
        <a
          href="#hi0-main-content"
          className="hi0-skip-link"
          onClick={() => document.getElementById('hi0-main-content')?.focus()}
        >
          {skipLabel}
        </a>
        <ShellWindowChrome />
        <main
          id="hi0-main-content"
          tabIndex={-1}
          style={{
            position: 'fixed',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            background: 'var(--hi0-canvas, #f9f9fa)',
            color: 'var(--hi0-ink-secondary, #525866)',
            fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, system-ui, sans-serif)',
            fontSize: 13,
            outline: 'none',
          }}
        >
          <div role="status" aria-live="polite">
            <h1 style={{ margin: 0, fontSize: 'inherit', fontWeight: 'inherit' }}>
              {t('errorBoundary.refreshing')}
            </h1>
          </div>
        </main>
      </>
    );
  }

  const hint = t('errorBoundary.rootHint');
  const diagnosticText =
    errorMessage || errorStack || componentStack
      ? formatCrashDetails({
          version: HI0_APP_VERSION,
          locale,
          message: errorMessage,
          stack: errorStack,
          componentStack,
        })
      : '';

  const secondaryButtonStyle = {
    height: 30,
    padding: '0 10px',
    borderRadius: 8,
    border: '1px solid var(--hi0-border-strong, rgba(17, 19, 24, 0.14))',
    background: 'var(--hi0-control, #f3f4f6)',
    color: 'var(--hi0-ink, #111318)',
    fontSize: 12.5,
    fontWeight: 520,
    cursor: 'pointer',
  } as const;

  const canTryAgain = !isStaleChunk && typeof onTryAgain === 'function';

  return (
    <>
      {/* biome-ignore lint/a11y/useValidAnchor: WCAG skip-to-main anchor intentionally focuses the main landmark on click */}
      <a
        href="#hi0-main-content"
        className="hi0-skip-link"
        onClick={() => document.getElementById('hi0-main-content')?.focus()}
      >
        {skipLabel}
      </a>
      <ShellWindowChrome />
      <main
        id="hi0-main-content"
        tabIndex={-1}
        data-app-error-boundary="true"
        style={{
          position: 'fixed',
          inset: 0,
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: 'var(--hi0-canvas, #f9f9fa)',
          color: 'var(--hi0-ink, #111318)',
          fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, system-ui, sans-serif)',
          outline: 'none',
        }}
      >
        <div
          role="alert"
          style={{
            width: 'min(440px, calc(100vw - 32px))',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            padding: '16px 18px',
            borderRadius: 12,
            background: 'var(--hi0-card, #ffffff)',
            border: '1px solid var(--hi0-border-strong, rgba(17, 19, 24, 0.12))',
            boxShadow: 'var(--hi0-shadow-resting)',
            fontSize: 13,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <h1
              style={{
                margin: 0,
                fontSize: 14,
                fontWeight: 600,
                color: 'var(--hi0-ink-strong, #111318)',
              }}
            >
              {title}
            </h1>
            {!isStaleChunk ? (
              <span
                style={{
                  fontSize: 12.5,
                  color: 'var(--hi0-ink-secondary, #525866)',
                  lineHeight: 1.45,
                }}
              >
                {hint}
              </span>
            ) : null}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            {canTryAgain ? (
              <button
                type="button"
                onClick={onTryAgain}
                style={{
                  height: 30,
                  padding: '0 13px',
                  borderRadius: 8,
                  border: 'none',
                  background: 'var(--hi0-accent, #1868c4)',
                  color: 'var(--hi0-accent-on, #ffffff)',
                  fontSize: 12.5,
                  fontWeight: 560,
                  cursor: 'pointer',
                }}
              >
                {t('errorBoundary.tryAgain')}
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => requestAppReload(true)}
              style={{
                height: 30,
                padding: '0 13px',
                borderRadius: 8,
                border: canTryAgain
                  ? '1px solid var(--hi0-border-strong, rgba(17, 19, 24, 0.14))'
                  : 'none',
                background: canTryAgain
                  ? 'var(--hi0-control, transparent)'
                  : 'var(--hi0-accent, #1868c4)',
                color: canTryAgain
                  ? 'var(--hi0-ink-strong, #111318)'
                  : 'var(--hi0-accent-on, #ffffff)',
                fontSize: 12.5,
                fontWeight: 550,
                cursor: 'pointer',
              }}
            >
              {t('errorBoundary.reload')}
            </button>

            <button
              type="button"
              onClick={() => onCopyDetails?.(locale)}
              style={secondaryButtonStyle}
            >
              {copied ? t('errorBoundary.copiedDetails') : t('errorBoundary.copyDetails')}
            </button>

            <button type="button" onClick={onReportIssue} style={secondaryButtonStyle}>
              {t('errorBoundary.reportIssue')}
            </button>
          </div>

          {diagnosticText ? (
            <details
              style={{
                borderTop: '1px solid var(--hi0-border, rgba(17, 19, 24, 0.085))',
                paddingTop: 10,
              }}
            >
              <summary
                style={{
                  fontSize: 12,
                  color: 'var(--hi0-ink-secondary, #525866)',
                  cursor: 'pointer',
                  userSelect: 'none',
                }}
              >
                {t('errorBoundary.detailsShow')}
              </summary>
              <pre
                style={{
                  margin: '8px 0 0',
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--hi0-canvas, #f5f6f8)',
                  border: '1px solid var(--hi0-border, rgba(17, 19, 24, 0.085))',
                  color: 'var(--hi0-ink-secondary, #525866)',
                  fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
                  fontSize: 11,
                  lineHeight: 1.45,
                  maxHeight: 160,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {diagnosticText}
              </pre>
            </details>
          ) : null}
        </div>
      </main>
    </>
  );
}

export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  private copyTimer: number | null = null;

  state: AppErrorBoundaryState = {
    hasError: false,
    reloading: false,
    isStaleChunk: false,
    errorMessage: '',
    errorStack: '',
    componentStack: '',
    copied: false,
    retryNonce: 0,
  };

  static getDerivedStateFromError(error: unknown): Partial<AppErrorBoundaryState> {
    const stale = isStaleChunkError(error);
    const errorMessage =
      error instanceof Error
        ? error.message || error.name
        : typeof error === 'string'
          ? error
          : String(error ?? 'Unknown error');
    const errorStack = error instanceof Error && typeof error.stack === 'string' ? error.stack : '';

    if (stale && requestAppReload(false)) {
      return {
        hasError: true,
        reloading: true,
        isStaleChunk: true,
        errorMessage,
        errorStack,
        componentStack: '',
        copied: false,
      };
    }
    return {
      hasError: true,
      reloading: false,
      isStaleChunk: stale,
      errorMessage,
      errorStack,
      componentStack: '',
      copied: false,
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[hi0-app-boundary]', error, info.componentStack);
    const componentStack = typeof info.componentStack === 'string' ? info.componentStack : '';
    if (componentStack) {
      this.setState({ componentStack });
    }
    if (isStaleChunkError(error)) {
      requestAppReload(false);
    }
  }

  componentWillUnmount(): void {
    this.clearCopyTimer();
  }

  private clearCopyTimer(): void {
    if (this.copyTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private readonly handleTryAgain = (): void => {
    this.clearCopyTimer();
    this.setState((prev) => ({
      hasError: false,
      reloading: false,
      isStaleChunk: false,
      errorMessage: '',
      errorStack: '',
      componentStack: '',
      copied: false,
      retryNonce: prev.retryNonce + 1,
    }));
  };

  private readonly handleCopyDetails = async (locale: LocaleId): Promise<void> => {
    try {
      const report = formatCrashDetails({
        version: HI0_APP_VERSION,
        locale,
        message: this.state.errorMessage,
        stack: this.state.errorStack,
        componentStack: this.state.componentStack,
      });
      const ok = await copyTextToClipboard(report);
      if (ok) {
        this.clearCopyTimer();
        this.setState({ copied: true });
        if (typeof window !== 'undefined') {
          this.copyTimer = window.setTimeout(() => {
            this.setState({ copied: false });
            this.copyTimer = null;
          }, 2000);
        }
      }
    } catch {
      // Never throw from error boundary action
    }
  };

  private readonly handleReportIssue = (): void => {
    try {
      void openUpdateExternalUrl(HI0_ISSUES_URL);
    } catch {
      // Never throw from error boundary action
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return <Fragment key={this.state.retryNonce}>{this.props.children}</Fragment>;
    }
    return (
      <AppErrorBoundaryFallback
        reloading={this.state.reloading}
        isStaleChunk={this.state.isStaleChunk}
        errorMessage={this.state.errorMessage}
        errorStack={this.state.errorStack}
        componentStack={this.state.componentStack}
        copied={this.state.copied}
        onTryAgain={this.handleTryAgain}
        onCopyDetails={(locale) => {
          void this.handleCopyDetails(locale);
        }}
        onReportIssue={this.handleReportIssue}
      />
    );
  }
}
