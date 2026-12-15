import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ackRequest,
  beginNav,
  cancelNav,
  currentNav,
  endNav,
  isCurrent,
  LANDING_DEADLINE_MS,
  navMutate,
  openRequest,
  queueStep,
  resetNav,
  takeQueued,
} from "./navTransaction.ts";
import { fileFilter } from "./lib/files.ts";
import { adoptPrDetails, useUi } from "./store.ts";
import { testRef } from "./test/fixtures.tsx";

const begin = (kind: "step" | "history" | "jump" = "step") =>
  beginNav(kind, { record: true, departure: null });

beforeEach(() => {
  resetNav();
  useUi.setState({ revealRequest: null, restorePin: null, restoreIntent: null });
});
afterEach(() => {
  vi.useRealTimers();
  resetNav();
});

describe("one command at a time", () => {
  it("a newer command cancels the older one, of any kind", async () => {
    const first = begin("step");
    const second = begin("step");
    expect(await first.done).toBe("cancelled");
    expect(isCurrent(second)).toBe(true);
    const third = begin("history");
    expect(await second.done).toBe("cancelled");
    expect(currentNav()).toBe(third);
  });

  it("ending an obsolete command changes nothing of the newer one's", () => {
    const old = begin();
    const now = begin();
    useUi.setState({
      revealRequest: {
        prTab: "t",
        panelId: "main",
        path: "a.ts",
        scroll: "line",
        token: now.token,
        id: {},
      },
    });
    endNav(old, "landed");
    expect(useUi.getState().revealRequest?.token).toBe(now.token);
    expect(isCurrent(now)).toBe(true);
  });

  it("settling clears only the requests that carry its own token", () => {
    const tx = begin();
    const other = {};
    useUi.setState({
      revealRequest: {
        prTab: "t",
        panelId: "main",
        path: "a.ts",
        scroll: "line",
        token: tx.token,
        id: {},
      },
      restorePin: {
        prTab: "t",
        panelId: "main",
        path: "a.ts",
        key: "RIGHT:1",
        token: other,
        id: {},
      },
    });
    endNav(tx, "landed");
    expect(useUi.getState().revealRequest).toBeNull();
    expect(useUi.getState().restorePin?.token).toBe(other);
  });
});

describe("a command's one request", () => {
  it("is answered by its own id only", async () => {
    const tx = begin();
    const { id, outcome } = openRequest(tx, "line");
    ackRequest({}, true);
    ackRequest(id, true);
    expect(await outcome).toBe("ok");
  });

  it("fails at its deadline, never succeeds", async () => {
    vi.useFakeTimers();
    const tx = begin();
    const { outcome } = openRequest(tx, "line");
    vi.advanceTimersByTime(LANDING_DEADLINE_MS);
    expect(await outcome).toBe("failed");
  });

  it("is cancelled with its command, and a late answer is ignored", async () => {
    const tx = begin();
    const { id, outcome } = openRequest(tx, "line");
    cancelNav();
    expect(await outcome).toBe("cancelled");
    expect(await tx.done).toBe("cancelled");
    ackRequest(id, true);
    expect(currentNav()).toBeNull();
  });

  it("is cancelled at once for a command that is no longer current", async () => {
    const tx = begin();
    begin();
    expect(await openRequest(tx, "line").outcome).toBe("cancelled");
  });

  it("takes its store requests with it however it settles", async () => {
    // A restore the pane fails: its pin and intent go at once, before the
    // fallback landing the command opens next (they used to outlive it).
    const tx = begin("history");
    const restore = openRequest(tx, "restore");
    const base = { prTab: "t", panelId: "main", token: tx.token, id: restore.id };
    useUi.setState({
      restorePin: { ...base, path: "a.ts", key: "RIGHT:1" },
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the place is never read here
      restoreIntent: { ...base, place: {} as never },
    });
    ackRequest(restore.id, false);
    expect(await restore.outcome).toBe("failed");
    expect(useUi.getState().restorePin).toBeNull();
    expect(useUi.getState().restoreIntent).toBeNull();
    expect(isCurrent(tx)).toBe(true);
  });

  it("a newer one fails the open one and drops its store requests", async () => {
    const tx = begin("history");
    const first = openRequest(tx, "restore");
    useUi.setState({
      restoreIntent: {
        prTab: "t",
        panelId: "main",
        token: tx.token,
        id: first.id,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the place is never read here
        place: {} as never,
      },
    });
    const second = openRequest(tx, "file");
    expect(await first.outcome).toBe("failed");
    expect(useUi.getState().restoreIntent).toBeNull();
    ackRequest(first.id, true);
    ackRequest(second.id, true);
    expect(await second.outcome).toBe("ok");
  });
});

describe("the step queue", () => {
  it("holds one press, refuses a second, and hands it over once", () => {
    const tx = begin("step");
    expect(queueStep(tx, 1)).toBe(true);
    expect(queueStep(tx, -1)).toBe(false);
    expect(takeQueued(tx)).toBe(1);
    expect(takeQueued(tx)).toBeNull();
  });

  it("is dropped with its command", () => {
    const tx = begin("step");
    queueStep(tx, 1);
    cancelNav();
    expect(takeQueued(tx)).toBeNull();
  });

  it("belongs to steps only", () => {
    expect(queueStep(begin("history"), 1)).toBe(false);
  });
});

describe("the reader's own view changes", () => {
  it("cancel the running command: scope, file, filter, view, whitespace, context, tab", async () => {
    for (const patch of [
      { scope: "abc" },
      { path: "other.ts" },
      { filter: fileFilter("x") },
      { view: "split" as const },
      { hideWhitespace: true },
      { context: 12 },
      { pr: testRef(8) },
      { pr: { locator: testRef(9).locator } },
    ]) {
      const tx = begin();
      useUi.setState(patch);
      expect(await tx.done).toBe("cancelled");
    }
  });

  it("let navigation's own changes through", () => {
    const tx = begin();
    navMutate(() => useUi.setState({ path: "nav-target.ts", scope: "head" }));
    expect(isCurrent(tx)).toBe(true);
  });

  it("drop the navigation cursor even with no command running, but not for navigation's own", () => {
    const cursor = {
      scope: "head",
      panelId: "main",
      path: "a.ts",
      target: { kind: "file" as const },
    };
    navMutate(() => useUi.setState({ navCursor: cursor, path: "a.ts" }));
    expect(useUi.getState().navCursor).toEqual(cursor);
    useUi.setState({ path: "elsewhere.ts" });
    expect(useUi.getState().navCursor).toBeNull();
  });

  it("ignore an opening tab taking its details: it is still the same tab", () => {
    const opening = { locator: testRef(10).locator };
    useUi.setState({ pr: opening, tabs: [opening] });
    const tx = begin();
    adoptPrDetails(testRef(10));
    expect(useUi.getState().pr).toEqual(testRef(10));
    expect(isCurrent(tx)).toBe(true);
  });

  it("ignore changes to anything else", () => {
    const tx = begin();
    useUi.setState({ toast: null, drawerOpen: true });
    expect(isCurrent(tx)).toBe(true);
  });
});

describe("navigation's own changes", () => {
  it("do not cancel the command making them; outside changes do", async () => {
    const tx = begin();
    navMutate(() => useUi.setState({ scope: "c1" }));
    expect(isCurrent(tx)).toBe(true);
    useUi.setState({ scope: "c2" });
    expect(await tx.done).toBe("cancelled");
  });
});
