// Without vitest globals, @testing-library/react cannot register its own
// afterEach cleanup, so it is wired up here.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { cleanup } from "@testing-library/react";

import {
  clearSeededReviews,
  emptyReview,
  fixtureRef,
  getSeededReview,
  isReviewUrl,
  makeReviewResponse,
  parsePrFromReviewUrl,
} from "./fixtures.tsx";
import { reviewKey } from "../queries.ts";
import { resetLandingScope } from "../lib/landingScope.ts";
import { resetReviewOwners } from "../lib/reviewOwners.ts";
import { resetReviewQueue } from "../lib/reviewQueue.ts";
import { resetReviewDemandForTests } from "../lib/reviewDemand.ts";
import { resetUndoIntentToken } from "../lib/undoToken.ts";
import { resetUiState, setUiStateTransport } from "../lib/uiState.ts";
import { resetGestureTrackingForTests } from "../lib/gesture.ts";
import { resetEventsCoalescingForTests } from "../lib/events.ts";
import { resetMovesSequenceForTests } from "../lib/moveContext.ts";
import { queryClient } from "../queryClient.ts";
import { resetAccountRevisionForTests } from "./hosts.ts";
import { nextEpochSnapshot } from "../queries/snapshot.ts";
import * as streams from "node:stream/web";
import { renderInFrame } from "../lib/mermaidFrame.ts";
import { matchTexts } from "../lib/textMatch.ts";

// Mermaid renders in a sandboxed frame jsdom cannot run, and this setup file
// already loads `lib/mermaid.ts` (through `queries.ts`), so a test file's own
// `vi.mock` would come too late to replace the frame it holds. Every test gets
// this stand-in instead; a test about diagrams answers through
// `vi.mocked(renderInFrame)`, and `lib/mermaidFrame.test.ts` unmocks it.
vi.mock("../lib/mermaidFrame.ts", () => ({
  renderInFrame: vi.fn(() => Promise.reject(new Error("No diagram renderer in tests"))),
  disposeMermaidFrame: vi.fn(),
}));

// The same goes for the conversation's text matcher (loaded through `actions.ts`): every test runs
// the real one, and one about slow or failed matching answers through `vi.mocked(matchTexts)`.
vi.mock("../lib/textMatch.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/textMatch.ts")>();
  return { ...actual, matchTexts: vi.fn(actual.matchTexts) };
});

// Pin the test runner's timezone before anything touches Date/Intl — several
// tests (e.g. lib/time.test.ts's exactTime assertions) assert a literal GMT
// offset, which would otherwise depend on the host/CI environment's TZ.
process.env.TZ = "UTC";

// Isolate test state and cache directories so web tests never touch real developer directories (~/.local/state/purr, ~/.cache/purr).
if (!process.env.PURR_STATE_DIR || !process.env.PURR_CACHE_DIR) {
  const scratch = mkdtempSync(join(tmpdir(), "purr-web-test-dirs-"));
  process.env.PURR_STATE_DIR ??= join(scratch, "state");
  process.env.PURR_CACHE_DIR ??= join(scratch, "cache");
  process.env.XDG_STATE_HOME ??= join(scratch, "xdg-state");
  process.env.XDG_CACHE_HOME ??= join(scratch, "xdg-cache");
  process.on("exit", () => {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on process exit
    }
  });
}

afterEach(() => {
  cleanup();
  vi.mocked(renderInFrame).mockReset();
  vi.mocked(matchTexts).mockReset();
  queryClient.clear();
  nextEpochSnapshot();
  vi.unstubAllGlobals();
});

// Fetched views are their own queries (design 2026-09-29 §1): a session seeded
// by the next test no longer replaces them, so one test's views are removed
// before the next runs, as re-seeding the session used to do.
beforeEach(() => {
  queryClient.clear();
  resetAccountRevisionForTests();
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
// `App.part*.test.tsx` covers the shipped default.
beforeEach(() => {
  clearSeededReviews();
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (method === "GET" && isReviewUrl(input)) {
      const pr = parsePrFromReviewUrl(input);
      const review =
        (pr && getSeededReview(pr)) ??
        queryClient.getQueryData(reviewKey(pr ?? fixtureRef)) ??
        emptyReview;
      return Promise.resolve(makeReviewResponse(review));
    }
    return originalFetch(input, init);
  });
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
  resetReviewDemandForTests();
  resetReviewQueue();
  resetUndoIntentToken();
});

// Under the VM pool (vite.config.ts) every file gets a VM context of its own,
// except when a run has a single worker: then Vitest runs every file in ONE
// context and state leaks between them. vite.config.ts picks plain forks for
// the one-worker runs it can see; this stops any file that still finds an
// earlier file's context, rather than letting it share state.
const FILE_CONTEXT = Symbol.for("purr.test.fileContext");
if (FILE_CONTEXT in globalThis) {
  throw new Error(
    "a second test file is running in the same VM context (a one-worker run " +
      "vite.config.ts could not see): give the run more workers or use --pool=forks",
  );
}
Object.assign(globalThis, { [FILE_CONTEXT]: true });

// Files run in a VM context (vite.config.ts, the `vm` project), whose jsdom
// global lacks Node's web streams; the API client's NDJSON reader needs them.
for (const [name, value] of Object.entries(streams)) {
  if (!(name in globalThis)) Object.assign(globalThis, { [name]: value });
}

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

if (typeof globalThis.location === "undefined") {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  globalThis.location = new URL("http://localhost/#") as unknown as Location;
}

// jsdom has no layout engine, so `Element.prototype.scrollIntoView` (used by
// the Notes-panel jump) is simply absent. A no-op is enough — scroll
// position is meaningless in jsdom anyway.
if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView === "undefined") {
  Element.prototype.scrollIntoView = () => {};
}

// Nor do its ranges have boxes: find in the conversation reads them for the outlines it draws.
if (typeof Range !== "undefined" && typeof Range.prototype.getClientRects === "undefined") {
  Range.prototype.getClientRects = () => document.createElement("div").getClientRects();
  Range.prototype.getBoundingClientRect = () => new DOMRect();
}
