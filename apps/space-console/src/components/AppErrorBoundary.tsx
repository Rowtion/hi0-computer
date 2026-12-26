import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { useI18n, type LocaleId } from '../i18n';
import { copyTextToClipboard } from '../lib/clipboard';
import { formatCrashDetails } from '../lib/crash-report';
import { isStaleChunkError, requestAppReload } from '../lib/lazy-with-reload';
import { useDocumentTitle } from '../lib/use-document-title';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import { HI0_ISSUES_URL } from '../settings/diagnostics-links';
import { Button } from '../ui';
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
          className="hi0-err-root hi0-err-root--reloading"
        >
          <div role="status" aria-live="polite">
            <h1 className="hi0-err-reloading-title">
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

  const canTryAgain = !isStaleChunk && typeof onTryAgain === 'function';

  return (
    <>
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
        className="hi0-err-root"
      >
        <div role="alert" className="hi0-err-card">
          <div className="hi0-err-header">
            <h1 className="hi0-err-title">{title}</h1>
            {!isStaleChunk ? (
              <span className="hi0-err-hint">{hint}</span>
            ) : null}
          </div>

          <div className="hi0-err-actions">
            {canTryAgain ? (
              <Button size="sm" variant="primary" onClick={onTryAgain}>
                {t('errorBoundary.tryAgain')}
              </Button>
            ) : null}

            <Button
              size="sm"
              variant={canTryAgain ? 'secondary' : 'primary'}
              onClick={() => requestAppReload(true)}
            >
              {t('errorBoundary.reload')}
            </Button>

            <Button
              size="sm"
              variant="secondary"
              onClick={() => onCopyDetails?.(locale)}
            >
              {copied ? t('errorBoundary.copiedDetails') : t('errorBoundary.copyDetails')}
            </Button>

            <Button size="sm" variant="secondary" onClick={onReportIssue}>
              {t('errorBoundary.reportIssue')}
            </Button>
          </div>

          {diagnosticText ? (
            <details className="hi0-err-details">
              <summary className="hi0-err-summary">
                {t('errorBoundary.detailsShow')}
              </summary>
              <pre className="hi0-err-pre">{diagnosticText}</pre>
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
