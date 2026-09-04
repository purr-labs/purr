// Without vitest globals, @testing-library/react cannot register its own
// afterEach cleanup, so it is wired up here.
import { afterEach } from "vitest";
import { cleanup, configure } from "@testing-library/react";

/**
 * Raises testing-library's async-utility ceiling from its 1s default. Nothing
 * here WAITS longer in the happy path — `waitFor`/`findBy*` poll and return as
 * soon as the condition holds; the ceiling only decides how long a genuinely
 * slow machine is given before the assertion is called a failure. 1s is tight
 * for the suites that await a released promise chain plus a React re-render (the
 * in-flight guard's held-request tests, the pane-resize and tooltip timers),
 * and a busy dev box was observed failing a couple of them while a browser and
 * a dev server were being torn down alongside the run. A real regression still
 * fails — it just fails five seconds later.
 */
configure({ asyncUtilTimeout: 5000 });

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
