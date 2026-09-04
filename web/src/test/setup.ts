// Without vitest globals, @testing-library/react cannot register its own
// afterEach cleanup, so it is wired up here.
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

afterEach(cleanup);

// jsdom has no ResizeObserver; Dockview requires one. A no-op stand-in is
// enough — layout geometry is meaningless in jsdom anyway.
if (typeof globalThis.ResizeObserver === "undefined") {
  class ResizeObserverStub implements ResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver = ResizeObserverStub;
}
