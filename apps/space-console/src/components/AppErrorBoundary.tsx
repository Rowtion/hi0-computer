import { Component, type ErrorInfo, type ReactNode } from 'react';
import { getLocale } from '../i18n';
import { isStaleChunkError, requestAppReload } from '../lib/lazy-with-reload';
import { ShellWindowChrome } from './ShellWindowChrome';

interface AppErrorBoundaryProps {
  children: ReactNode;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  reloading: boolean;
  isStaleChunk: boolean;
}

export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { hasError: false, reloading: false, isStaleChunk: false };

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    const stale = isStaleChunkError(error);
    if (stale && requestAppReload(false)) {
      return { hasError: true, reloading: true, isStaleChunk: true };
    }
    return { hasError: true, reloading: false, isStaleChunk: stale };
  }

  componentDidCatch(error: Error, _info: ErrorInfo): void {
    if (isStaleChunkError(error)) {
      requestAppReload(false);
    }
  }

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
              fontFamily:
                'var(--font-ui, -apple-system, BlinkMacSystemFont, system-ui, sans-serif)',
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
              alignItems: 'center',
              gap: 12,
              padding: '12px 16px',
              borderRadius: 12,
              background: 'var(--hi0-card, #ffffff)',
              border: '1px solid var(--hi0-border, rgba(17, 19, 24, 0.085))',
              boxShadow: 'var(--hi0-shadow-resting)',
              fontSize: 13,
            }}
          >
            <span>{message}</span>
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
          </div>
        </div>
      </>
    );
  }
}
