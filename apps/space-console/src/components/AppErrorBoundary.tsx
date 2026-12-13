import { Component, type ErrorInfo, type ReactNode } from 'react';
import { isStaleChunkError, requestAppReload } from '../lib/lazy-with-reload';

interface AppErrorBoundaryProps {
  children: ReactNode;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  reloading: boolean;
}

export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { hasError: false, reloading: false };

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    if (isStaleChunkError(error) && requestAppReload(false)) {
      return { hasError: true, reloading: true };
    }
    return { hasError: true, reloading: false };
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
    const isZh =
      typeof navigator !== 'undefined' &&
      String(navigator.language || '').toLowerCase().startsWith('zh');

    if (this.state.reloading) {
      return (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            background: 'var(--hi0-canvas, #05070a)',
            color: 'var(--hi0-ink-secondary, #92a2b4)',
            fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, system-ui, sans-serif)',
            fontSize: 13,
          }}
        >
          {isZh ? '正在更新界面…' : 'Refreshing interface…'}
        </div>
      );
    }

    return (
      <div
        role="alert"
        style={{
          position: 'fixed',
          inset: 0,
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: 'var(--hi0-canvas, #05070a)',
          color: 'var(--hi0-ink, #eaf0f7)',
          fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, system-ui, sans-serif)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '10px 14px',
            borderRadius: 12,
            background: 'var(--hi0-card, #0b0e13)',
            border: '1px solid var(--hi0-border, rgba(196, 226, 248, 0.12))',
            fontSize: 13,
          }}
        >
          <span>{isZh ? '界面版本已更新，需要重新加载' : 'Interface updated — reload required'}</span>
          <button
            type="button"
            onClick={() => requestAppReload(true)}
            style={{
              height: 28,
              padding: '0 12px',
              borderRadius: 8,
              border: 'none',
              background: 'var(--hi0-accent, #2474db)',
              color: '#ffffff',
              fontSize: 12.5,
              fontWeight: 560,
              cursor: 'pointer',
            }}
          >
            {isZh ? '重新加载' : 'Reload'}
          </button>
        </div>
      </div>
    );
  }
}
