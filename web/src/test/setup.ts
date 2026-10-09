// Without vitest globals, @testing-library/react cannot register its own
// afterEach cleanup, so it is wired up here.
import { afterEach, beforeEach } from "vitest";
import { cleanup } from "@testing-library/react";

import { resetLandingScope } from "../lib/landingScope.ts";
import { resetReviewOwners } from "../lib/reviewOwners.ts";
import { resetReviewQueue } from "../lib/reviewQueue.ts";
import { resetReviewReads } from "../lib/reviewReads.ts";
import { resetUndoIntentToken } from "../lib/undoToken.ts";
import { resetUiState, setUiStateTransport } from "../lib/uiState.ts";
import { resetGestureTrackingForTests } from "../lib/gesture.ts";
import { resetEventsCoalescingForTests } from "../lib/events.ts";
import { resetMovesSequenceForTests } from "../lib/moveContext.ts";
import { queryClient } from "../queryClient.ts";

// Pin the test runner's timezone before anything touches Date/Intl — several
// tests (e.g. lib/time.test.ts's exactTime assertions) assert a literal GMT
// offset, which would otherwise depend on the host/CI environment's TZ.
process.env.TZ = "UTC";

afterEach(cleanup);

// Fetched views are their own queries (design 2026-09-29 §1): a session seeded
// by the next test no longer replaces them, so one test's views are removed
// before the next runs, as re-seeding the session used to do.
beforeEach(() => {
  queryClient.removeQueries({ queryKey: ["range"] });
});

// The durable UI-state store (lib/uiState.ts) is a module-level BACKGROUND
// WRITER: state changes queue a patch on a ~300ms debounce. Two things follow,
// and both are handled here for every test in the suite.
//
//  - its cache outlives a single test, so one case's persisted prefs would
//    otherwise be readable in the next one;
//  - a pending flush would otherwise fire its `fetch` in the middle of a LATER
//    test — landing in that test's own fetch mock and corrupting its
//    assertions. (This really happened: `resetUi` hands the store a fresh
//    `tabs` array, the store's persistence subscription queues a patch, and any
//    test body that ran longer than the debounce saw a stray
//    `PUT /api/ui-state/global` as its first recorded request.)
//
// So: clear the cache AND disable the write transport before every test. A test
// that is actually about persistence re-enables the transport with
// `restoreUiStateTransport()` (or installs its own), and this `beforeEach`
// disables it again for whatever runs next.
//
// Nothing about the Conversation pane needs seeding here: it ships OPEN, and
// since it no longer repeats the PR title (the header names the PR), an open
// pane makes no `getByText` ambiguous. `resetUi` still starts it closed so a
// suite that isn't about the pane doesn't have to think about it, and
// `App.test.tsx` covers the shipped default.
beforeEach(() => {
  resetUiState();
  setUiStateTransport(null);
  resetGestureTrackingForTests();
  resetEventsCoalescingForTests();
  resetMovesSequenceForTests();
  // `lib/landingScope.ts`'s shared chip is module-level state, deliberately —
  // that is what lets the finder's inline selector and the PR dashboard see
  // the SAME live choice. Without a reset here, a scope chosen by one test's
  // `PrSelector` render leaks into the next test entirely — this is not
  // hypothetical, it is what the first version of this change did.
  resetLandingScope();
  resetReviewOwners();
  resetReviewReads();
  resetReviewQueue();
  resetUndoIntentToken();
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
// the Notes-panel jump) is simply absent. A no-op is enough — scroll
// position is meaningless in jsdom anyway.
if (typeof Element.prototype.scrollIntoView === "undefined") {
  Element.prototype.scrollIntoView = () => {};
}
