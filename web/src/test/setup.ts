// Without vitest globals, @testing-library/react cannot register its own
// afterEach cleanup, so it is wired up here.
import { afterEach, beforeEach } from "vitest";
import { cleanup } from "@testing-library/react";

import { resetUiState, setUiStateTransport } from "../lib/uiState.ts";

// Pin the test runner's timezone before anything touches Date/Intl — several
// tests (e.g. lib/time.test.ts's exactTime assertions) assert a literal GMT
// offset, which would otherwise depend on the host/CI environment's TZ.
process.env.TZ = "UTC";

afterEach(cleanup);

// The durable UI-state store (lib/uiState.ts) is a module-level BACKGROUND
// WRITER: state changes queue a patch on a ~300ms debounce. Three things follow,
// and all of them are handled here for every test in the suite.
//
//  - its cache outlives a single test, so one case's persisted prefs would
//    otherwise be readable in the next one;
//  - a pending flush would otherwise fire its `fetch` in the middle of a LATER
//    test — landing in that test's own fetch mock and corrupting its
//    assertions. (This really happened: `resetUi` hands the store a fresh
//    `tabs` array, the store's persistence subscription queues a patch, and any
//    test body that ran longer than the debounce saw a stray
//    `PUT /api/ui-state/global` as its first recorded request.)
//  - the Conversation pane ships OPEN and renders the PR title, so with it open
//    `getByText(prTitle)` matches the header AND the pane in every test that
//    renders the whole app.
//
// So: seed the cache with the pane closed AND disable the write transport before
// every test. The seed covers tabs opened mid-test, which read the persisted
// default; `resetUi`'s own `conversationOpen: false` covers the active tab, and
// `App.test.tsx` seeds the real default explicitly and asserts it. A test that is
// actually about persistence re-enables the transport with
// `restoreUiStateTransport()` (or installs its own), and this `beforeEach`
// disables it again for whatever runs next.
beforeEach(() => {
  resetUiState({ global: { conversationDefault: false }, prs: {} });
  setUiStateTransport(null);
});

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
