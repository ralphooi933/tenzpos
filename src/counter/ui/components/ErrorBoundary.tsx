import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '../../../ui';

/** App-level catch-all: a render error shows a plain message and a Restart button instead of a blank screen. */
export class ErrorBoundary extends Component<
  { children: ReactNode; onRestart?: () => void },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const restart = this.props.onRestart ?? (() => location.reload());
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas p-6">
        <div role="alert" className="max-w-md rounded-2xl border border-line bg-surface p-8 text-center">
          <p className="mb-6 text-2xl font-bold text-ink">Something went wrong</p>
          <Button variant="primary" size="lg" onClick={restart} className="w-full text-xl">
            Restart
          </Button>
        </div>
      </div>
    );
  }
}
