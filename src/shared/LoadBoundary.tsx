// A screen fetched only when asked for may not arrive: offline, or replaced by a newer version. Without this the whole app
// would go blank, typed work included.
import { Component, lazy, Suspense, useState, type ComponentProps, type ComponentType, type ReactNode } from 'react';

class Catch extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** A component loaded on first use, with a message and "Try again" when it cannot be. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyOr<C extends ComponentType<any>>(
  load: () => Promise<{ default: C }>,
  what: string,
  waiting: ReactNode = null,
) {
  // React keeps a failed load for good, so trying again needs a new one.
  let Loaded = lazy(load);
  return function LazyOr(props: ComponentProps<C> & { onClose?: () => void }) {
    const [round, setRound] = useState(0);
    const Now = Loaded as unknown as ComponentType<ComponentProps<C>>;
    return (
      <Catch
        key={round}
        fallback={
          <div role="alert" className="fixed bottom-4 left-4 right-4 z-50 mx-auto max-w-md rounded-xl border border-line bg-surface p-4 text-lg text-ink shadow-lg">
            <p>{what} could not load. Try again.</p>
            <button type="button" className="mr-4 mt-2 min-h-11 font-semibold underline" onClick={() => { Loaded = lazy(load); setRound((r) => r + 1); }}>Try again</button>
            {props.onClose ? <button type="button" className="mt-2 min-h-11 underline" onClick={() => { Loaded = lazy(load); props.onClose!(); }}>Close</button> : null}
          </div>
        }
      >
        <Suspense fallback={waiting}>
          <Now {...props} />
        </Suspense>
      </Catch>
    );
  };
}
