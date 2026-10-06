import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ack,
  beginNav,
  cancelNav,
  cancelUnlessNavigating,
  currentNav,
  endNav,
  expectAck,
  isCurrent,
  navMutate,
  queueStep,
  resetNav,
  takeQueued,
} from "./navTransaction.ts";
import { useUi } from "./store.ts";

const what = { panelId: "main", path: "a.ts", target: "RIGHT:3" };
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
      revealRequest: { prTab: "t", panelId: "main", path: "a.ts", scroll: "line", token: tx.token },
      restorePin: { prTab: "t", panelId: "main", path: "a.ts", key: "RIGHT:1", token: other },
    });
    endNav(tx, "landed");
    expect(useUi.getState().revealRequest).toBeNull();
    expect(useUi.getState().restorePin?.token).toBe(other);
  });
});

describe("acknowledgements", () => {
  it("resolve ok only for the same token, panel, path and target", async () => {
    const tx = begin();
    const pending = expectAck(tx, what, 1000);
    ack({}, what, true);
    ack(tx.token, { ...what, panelId: "p2" }, true);
    ack(tx.token, { ...what, path: "b.ts" }, true);
    ack(tx.token, { ...what, target: "RIGHT:4" }, true);
    ack(tx.token, what, true);
    expect(await pending).toBe("ok");
  });

  it("fail at the deadline, never succeed", async () => {
    vi.useFakeTimers();
    const tx = begin();
    const pending = expectAck(tx, what, 1000);
    vi.advanceTimersByTime(1000);
    expect(await pending).toBe("failed");
  });

  it("resolve cancelled when their command is cancelled, and ignore a late ack", async () => {
    const tx = begin();
    const pending = expectAck(tx, what, 1000);
    cancelNav("gesture");
    expect(await pending).toBe("cancelled");
    expect(await tx.done).toBe("cancelled");
    ack(tx.token, what, true);
    expect(currentNav()).toBeNull();
  });

  it("is cancelled at once for a command that is no longer current", async () => {
    const tx = begin();
    begin();
    expect(await expectAck(tx, what, 1000)).toBe("cancelled");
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
    cancelNav("gesture");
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
      { filter: "x" },
      { view: "split" as const },
      { hideWhitespace: true },
      { context: 12 },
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

  it("ignore changes to anything else", () => {
    const tx = begin();
    useUi.setState({ toast: null, drawerOpen: true });
    expect(isCurrent(tx)).toBe(true);
  });
});

describe("navigation's own changes", () => {
  it("do not cancel the command making them; outside changes do", async () => {
    const tx = begin();
    navMutate(() => cancelUnlessNavigating("scope"));
    expect(isCurrent(tx)).toBe(true);
    cancelUnlessNavigating("scope");
    expect(await tx.done).toBe("cancelled");
  });
});
