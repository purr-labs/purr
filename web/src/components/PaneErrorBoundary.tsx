// A pane's last line of defence: an error thrown while rendering or committing
// one diff pane replaces that pane's body with a message, instead of
// unmounting the whole app (React unmounts the root on an uncaught error).
// Navigating the pane elsewhere (`resetKey`) tries again.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { EmptyState } from "../ui/EmptyState/EmptyState.tsx";

interface Props {
  /** What the pane shows; a change clears a caught error and renders afresh. */
  resetKey: string;
  children: ReactNode;
}

interface State {
  error: Error | null;
  resetKey: string;
}

export class PaneErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("purr: a diff pane failed to render", error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;
    return <EmptyState role="alert">This diff could not be shown: {error.message}</EmptyState>;
  }
}
