import { Component, type ErrorInfo, type ReactNode } from 'react';
import { getLocale } from '../i18n';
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
        copied: false,
      };
    }
    return {
      hasError: true,
      reloading: false,
      isStaleChunk: stale,
      errorMessage,
      errorStack,
      copied: false,
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const componentStack = typeof info.componentStack === 'string' ? info.componentStack : '';
    if (componentStack) {
      this.setState({ componentStack });
    }
    if (isStaleChunkError(error)) {
      requestAppReload(false);
    }
  }

  componentWillUnmount(): void {
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private handleCopyDetails = async (): Promise<void> => {
    try {
      const report = formatCrashDetails({
        version: HI0_APP_VERSION,
        locale: getLocale(),
        message: this.state.errorMessage,
        stack: this.state.errorStack,
        componentStack: this.state.componentStack,
      });
      const ok = await copyTextToClipboard(report);
      if (ok) {
        this.setState({ copied: true });
        if (this.copyTimer !== null) {
          window.clearTimeout(this.copyTimer);
        }
        this.copyTimer = window.setTimeout(() => {
          this.setState({ copied: false });
          this.copyTimer = null;
        }, 2000);
      }
    } catch {
      // Never throw from error boundary action
    }
  };

  private handleReportIssue = (): void => {
    try {
      void openUpdateExternalUrl(HI0_ISSUES_URL);
    } catch {
      // Never throw from error boundary action
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    const isZh = getLocale() === 'zh-Hans';

    if (this.state.reloading) {
      return (
        <>
          <ShellWindowChrome />
          <div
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
            {isZh ? '正在更新界面…' : 'Refreshing interface…'}
          </div>
        </>
      );
    }

    const message = this.state.isStaleChunk
      ? isZh
        ? '界面版本已更新，需要重新加载'
        : 'Interface updated — reload required'
      : isZh
        ? '界面遇到意外错误，请重新加载'
        : 'Something went wrong — reload to continue';

    const secondaryButtonStyle = {
      height: 28,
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
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              width: 'min(440px, 100%)',
              padding: '14px 16px',
              borderRadius: 12,
              background: 'var(--hi0-card, #ffffff)',
              border: '1px solid var(--hi0-border, rgba(17, 19, 24, 0.085))',
              boxShadow: 'var(--hi0-shadow-resting)',
              fontSize: 13,
            }}
          >
            <div style={{ fontWeight: 560, lineHeight: 1.4 }}>{message}</div>
            {this.state.errorMessage ? (
              <div
                style={{
                  fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
                  fontSize: 11.5,
                  lineHeight: 1.45,
                  color: 'var(--hi0-ink-secondary, #525866)',
                  background: 'var(--hi0-sunken, #f3f4f6)',
                  borderRadius: 8,
                  padding: '8px 10px',
                  overflowWrap: 'anywhere',
                  maxHeight: 96,
                  overflowY: 'auto',
                }}
              >
                {this.state.errorMessage}
              </div>
            ) : null}
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 8,
                marginTop: 2,
              }}
            >
              <button
                type="button"
                onClick={() => requestAppReload(true)}
                style={{
                  height: 28,
                  padding: '0 12px',
                  borderRadius: 8,
                  border: 'none',
                  background: 'var(--hi0-accent, #1868c4)',
                  color: 'var(--hi0-accent-on, #ffffff)',
                  fontSize: 12.5,
                  fontWeight: 560,
                  cursor: 'pointer',
                }}
              >
                {isZh ? '重新加载' : 'Reload'}
              </button>
              <button
                type="button"
                onClick={() => void this.handleCopyDetails()}
                style={secondaryButtonStyle}
              >
                {this.state.copied
                  ? isZh
                    ? '已复制错误详情'
                    : 'Copied Error Details'
                  : isZh
                    ? '复制错误详情'
                    : 'Copy Error Details'}
              </button>
              <button
                type="button"
                onClick={this.handleReportIssue}
                style={secondaryButtonStyle}
              >
                {isZh ? '反馈问题' : 'Report Issue'}
              </button>
            </div>
          </div>
        </div>
      </>
    );
  }
}
