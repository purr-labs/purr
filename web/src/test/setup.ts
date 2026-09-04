// Without vitest globals, @testing-library/react cannot register its own
// afterEach cleanup, so it is wired up here.
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// Pin the test runner's timezone before anything touches Date/Intl — several
// tests (e.g. lib/time.test.ts's exactTime assertions) assert a literal GMT
// offset, which would otherwise depend on the host/CI environment's TZ.
process.env.TZ = "UTC";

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

// jsdom has no layout engine, so `Element.prototype.scrollIntoView` (used by
// the Labels-panel jump) is simply absent. A no-op is enough — scroll
// position is meaningless in jsdom anyway.
if (typeof Element.prototype.scrollIntoView === "undefined") {
  Element.prototype.scrollIntoView = () => {};
}
