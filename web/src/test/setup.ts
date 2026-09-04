// Without vitest globals, @testing-library/react cannot register its own
// afterEach cleanup, so it is wired up here.
import { afterEach, beforeEach } from "vitest";
import { cleanup } from "@testing-library/react";

import { resetUiState } from "../lib/uiState.ts";

// Pin the test runner's timezone before anything touches Date/Intl — several
// tests (e.g. lib/time.test.ts's exactTime assertions) assert a literal GMT
// offset, which would otherwise depend on the host/CI environment's TZ.
process.env.TZ = "UTC";

afterEach(cleanup);

// The durable UI-state cache (lib/uiState.ts) is module state that outlives a
// single test, and its writes are debounced — so without this, one case's
// persisted prefs would be readable in the next, and a pending flush could fire
// its `fetch` in the middle of an unrelated test that mocks `fetch`.
//
// Seeded (rather than merely cleared) with the Conversation pane CLOSED: it
// ships open, and it renders the PR title — so with it open `getByText(prTitle)`
// matches the header AND the pane, in every test that renders the whole app. The
// seed covers tabs opened mid-test, which read the persisted default;
// `resetUi`'s own `conversationOpen: false` covers the active tab. `App.test.tsx`
// seeds the real default explicitly and asserts it.
beforeEach(() => resetUiState({ global: { conversationDefault: false }, prs: {} }));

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
