// Regression tests for a flake that corrupted assertions in UNRELATED tests.
//
// The durable UI-state store (lib/uiState.ts) is a background writer on a
// ~300ms debounce. `resetUi` (fixtures.tsx) hands the zustand store a fresh
// state object, which fires the store's persistence subscription; because that
// state always carries a NEW `tabs` array, resetting the UI queued a durable
// patch as a side effect — and it did so AFTER setup.ts's `beforeEach` had
// already cleared the store. Every test therefore began with a live pending
// flush, and any test body that ran longer than the debounce saw a stray
// `PUT /api/ui-state/global` arrive in its own `fetch` mock. That is how
// `DiffPane`'s attachment-upload test came to read the wrong request body from
// `mock.calls[0]`.
//
// Two independent guards, one test each, because either alone would leave the
// hazard live: `resetUi` must not leave anything pending, and the suite must not
// have a working write transport in the first place.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetUi } from "./fixtures.tsx";
import {
  persistGlobal,
  restoreUiStateTransport,
  setUiStateTransport,
  type UiStateTransport,
} from "../lib/uiState.ts";
import { setSessionsMenuOpen, toggleSessionsMenu, useUi } from "../store.ts";

/** Records every write the store attempts, standing in for a test's fetch mock. */
let writes: string[] = [];
const recording: UiStateTransport = (path) => {
  writes.push(path);
  return Promise.resolve(new Response("{}"));
};

beforeEach(() => {
  writes = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  setUiStateTransport(null);
});

describe("UI-state writes cannot leak between tests", () => {
  it("the suite default is a DISABLED transport: no request, and no timer left armed", async () => {
    // No `restoreUiStateTransport()` here — this is what every ordinary test in
    // the suite gets from setup.ts.
    persistGlobal({ view: "split" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(vi.getTimerCount()).toBe(0);
    // A disabled transport still updates the read cache, so `readGlobal`-based
    // assertions keep working — it only refuses to talk to the network.
    expect(useUi.getState().view).not.toBe("split"); // (the store itself is untouched)
  });

  it("resetUi leaves nothing pending, even with the transport enabled", async () => {
    restoreUiStateTransport();
    setUiStateTransport(recording);

    // The mechanism: resetUi's `setState` fires the persistence subscription.
    resetUi({
      pr: { locator: "L1", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
    });

    // Nothing may be in flight or queued once resetUi returns.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(writes).toEqual([]);
  });

  it("without the fix, a store mutation after reset WOULD be written (the guard is real)", async () => {
    setUiStateTransport(recording);
    resetUi({
      pr: { locator: "L1", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
    });
    // A genuine, post-reset change still persists — the guards suppress leakage,
    // not persistence itself.
    persistGlobal({ view: "split" });
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toEqual(["/api/ui-state/global"]);
  });

  it("sessionsMenuOpen is transient and never written to the durable store", async () => {
    restoreUiStateTransport();
    setUiStateTransport(recording);
    resetUi({
      pr: { locator: "L1", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
    });

    toggleSessionsMenu();
    expect(useUi.getState().sessionsMenuOpen).toBe(true);
    setSessionsMenuOpen(false);
    expect(useUi.getState().sessionsMenuOpen).toBe(false);

    await vi.advanceTimersByTimeAsync(5000);
    expect(writes).toEqual([]);
  });
});
