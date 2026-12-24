import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { getLocale, t, type MessageKey } from '../i18n';
import { formatCrashDetails } from '../lib/crash-report';
import { copyTextToClipboard } from '../lib/clipboard';
import { isStaleChunkError, requestAppReload } from '../lib/lazy-with-reload';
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

function safeTranslate(key: MessageKey, fallbackEn: string, fallbackZh: string): string {
  try {
    return t(key);
  } catch {
    return getLocale() === 'zh-Hans' ? fallbackZh : fallbackEn;
  }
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

  private buildCrashReport(): string {
    return formatCrashDetails({
      version: HI0_APP_VERSION,
      locale: getLocale(),
      message: this.state.errorMessage,
      stack: this.state.errorStack,
      componentStack: this.state.componentStack,
    });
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

  private readonly handleCopyDetails = async (): Promise<void> => {
    try {
      const report = this.buildCrashReport();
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

    if (this.state.reloading) {
      return (
        <>
          <ShellWindowChrome />
          <div
            role="status"
            style={{
              position: 'fixed',
              inset: 0,
              display: 'grid',
              placeItems: 'center',
              background: 'var(--hi0-canvas, #f9f9fa)',
              color: 'var(--hi0-ink-secondary, #525866)',
              fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, system-ui, sans-serif)',
              fontSize: 13,
            }}
          >
            {safeTranslate('errorBoundary.rootRefreshing', 'Refreshing interface…', '正在更新界面…')}
          </div>
        </>
      );
    }

    const title = this.state.isStaleChunk
      ? safeTranslate(
          'errorBoundary.rootStaleTitle',
          'Interface updated — reload required',
          '界面版本已更新，需要重新加载',
        )
      : safeTranslate('errorBoundary.rootTitle', 'Something went wrong', '界面遇到意外错误');

    const hint = safeTranslate(
      'errorBoundary.rootHint',
      'Try recovering the interface first, or reload if the issue persists.',
      '你可以先尝试恢复界面；如果问题仍存在，再重新加载。',
    );

    const diagnosticText = this.buildCrashReport();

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

    return (
      <>
        <ShellWindowChrome />
        <div
          role="alert"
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
          }}
        >
          <div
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
              <strong style={{ fontSize: 14, fontWeight: 600, color: 'var(--hi0-ink-strong, #111318)' }}>
                {title}
              </strong>
              {!this.state.isStaleChunk ? (
                <span style={{ fontSize: 12.5, color: 'var(--hi0-ink-secondary, #525866)', lineHeight: 1.45 }}>
                  {hint}
                </span>
              ) : null}
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              {!this.state.isStaleChunk ? (
                <button
                  type="button"
                  onClick={this.handleTryAgain}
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
                  {safeTranslate('errorBoundary.tryAgain', 'Try again', '重试')}
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => requestAppReload(true)}
                style={{
                  height: 30,
                  padding: '0 13px',
                  borderRadius: 8,
                  border: this.state.isStaleChunk
                    ? 'none'
                    : '1px solid var(--hi0-border-strong, rgba(17, 19, 24, 0.14))',
                  background: this.state.isStaleChunk
                    ? 'var(--hi0-accent, #1868c4)'
                    : 'var(--hi0-control, transparent)',
                  color: this.state.isStaleChunk
                    ? 'var(--hi0-accent-on, #ffffff)'
                    : 'var(--hi0-ink-strong, #111318)',
                  fontSize: 12.5,
                  fontWeight: 550,
                  cursor: 'pointer',
                }}
              >
                {safeTranslate('errorBoundary.reload', 'Reload', '重新加载')}
              </button>

              <button
                type="button"
                onClick={() => void this.handleCopyDetails()}
                style={secondaryButtonStyle}
              >
                {this.state.copied
                  ? safeTranslate('common.copied', 'Copied', '已复制')
                  : safeTranslate('errorBoundary.copyDetails', 'Copy details', '复制详情')}
              </button>

              <button
                type="button"
                onClick={this.handleReportIssue}
                style={secondaryButtonStyle}
              >
                {safeTranslate('settings.support.reportIssue', 'Report Issue', '反馈问题')}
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
                  {safeTranslate('errorBoundary.detailsShow', 'Technical details', '技术详情')}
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
        </div>
      </>
    );
  }
}
