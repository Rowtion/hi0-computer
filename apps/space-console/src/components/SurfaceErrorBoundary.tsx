import { Component, type ErrorInfo, type ReactNode } from 'react';

export interface SurfaceErrorBoundaryProps {
  /** Human-readable surface identifier for diagnostics. */
  surfaceName: string;
  /** Optional key that automatically resets the boundary when changed. */
  resetKey?: string | number | null;
  /** Optional custom fallback renderer. */
  fallback?: ReactNode;
  children: ReactNode;
}

interface SurfaceErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * Granular React ErrorBoundary isolating untrusted/LLM-generated UI cards,
 * desktop widgets, Quick Look previews, and OS overlays so a crash inside one
 * surface never white-screens the entire Hi0 desktop.
 */
export class SurfaceErrorBoundary extends Component<
  SurfaceErrorBoundaryProps,
  SurfaceErrorBoundaryState
> {
  override state: SurfaceErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): SurfaceErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'Unexpected rendering error',
    };
  }

  override componentDidUpdate(prevProps: SurfaceErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: '' });
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[hi0-surface-boundary:${this.props.surfaceName}]`, error, info.componentStack);
  }

  private readonly handleReset = () => {
    this.setState({ hasError: false, message: '' });
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    if (this.props.fallback !== undefined) {
      return this.props.fallback;
    }
    return (
      <div
        role="alert"
        style={{
          padding: '12px 14px',
          borderRadius: '12px',
          background: 'var(--hi0-card)',
          border: '1px solid var(--hi0-border-strong)',
          color: 'var(--hi0-ink)',
          fontFamily: 'var(--font-ui)',
          fontSize: '12.5px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
        }}
      >
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {this.props.surfaceName}: {this.state.message}
        </span>
        <button
          type="button"
          onClick={this.handleReset}
          style={{
            height: '26px',
            padding: '0 10px',
            borderRadius: '7px',
            border: '1px solid var(--hi0-border-strong)',
            background: 'var(--hi0-control)',
            color: 'var(--hi0-ink-strong)',
            fontSize: '11.5px',
            fontWeight: 560,
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          Retry
        </button>
      </div>
    );
  }
}
