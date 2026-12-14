import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DemoTourPayload, LocalChangeOfferPayload } from "@purr/api-types";

import { readGlobal, resetUiState } from "../lib/uiState.ts";
import { bootKey, notesKey, reviewKey } from "../queries.ts";
import { moveComparisonKey } from "../queries/keys.ts";
import { openPr } from "../actions.ts";
import { sessionQuery, useSession } from "../queries/session.ts";
import { queryClient } from "../queryClient.ts";
import { closeTab, showMoveComparison, useUi } from "../store.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeSession,
  makeThread,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { DemoOfferBanner, DemoOfferFooter } from "./DemoOffer.tsx";
import { DemoTour } from "./DemoTour.tsx";
import { useTourFollow } from "../tourChange.ts";

const TOUR: DemoTourPayload = {
  pushed: false,
  merged: false,
  pushRefusal: null,
  targets: {
    movedSource: { path: "src/auth/middleware.ts", line: 12 },
    movedTarget: { path: "src/auth/validator.ts", line: 5 },
    valueFlow: { path: "src/auth/middleware.ts", line: 18, column: 8, symbol: "rawToken" },
    inboxThreads: ["thread-open"],
  },
};

/**
 * The app shell's active session read and its follow of tour changes (`useTourFollow`), mounted
 * beside the tour as App does.
 */
const TourFollow = (): null => {
  useSession();
  useTourFollow();
  return null;
};

const renderTour = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <TourFollow />
      <DemoTour />
    </QueryClientProvider>,
  );

/** A demo session with nothing reviewed yet, carrying `tour`. */
const tourSession = (tour: DemoTourPayload = TOUR, reviewed = 0) => {
  const session = makeSession({ provider: { demo: tour } });
  return {
    ...session,
    summary: { ...session.summary, reviewed, size: { ...session.summary.size, reviewed } },
  };
};

/** `session` with a review of the viewer's that the change moved on from: a range to open. */
const sinceReviewSession = <S extends ReturnType<typeof tourSession>>(session: S): S => ({
  ...session,
  lastReview: {
    anchor: "review-1",
    reviewedOid: "a".repeat(40),
    reviewedShort: "aaaaaaa",
    submittedAt: "2026-11-18T11:30:00Z",
    state: "COMMENTED",
    status: "changes",
    baseline: "exact",
    baseChanged: false,
  },
});

const seed = (session: ReturnType<typeof tourSession> = tourSession()): void => {
  seedSession(queryClient, fixtureRef, session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, session.snapshotId ?? "unbound"), emptyNotes);
};

describe("DemoTour", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiState();
    resetUi({ pr: fixtureRef, routeSettled: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("shows nothing for a change whose session carries no tour", () => {
    seed(makeSession());
    renderTour();
    expect(document.querySelector("[data-demo-tour]")).toBeNull();
  });

  it("names the first step on a change whose session carries the tour", () => {
    seed();
    renderTour();
    expect(document.querySelector("[data-demo-tour]")).not.toBeNull();
    expect(document.querySelector("[data-demo-checklist-toggle]")?.textContent).toBe("Tour 0 / 8");
    expect(document.querySelector("[data-demo-next='marks']")).not.toBeNull();
  });

  it("ticks a step off when the review shows it done, and keeps it across a relaunch", async () => {
    seed(tourSession(TOUR, 1));
    renderTour();
    await waitFor(() => expect(useUi.getState().tourSteps).toEqual(["marks"]));
    expect(readGlobal().tourSteps).toEqual(["marks"]);
    expect(document.querySelector("[data-demo-next='commits']")).not.toBeNull();
  });

  it("ticks the inbox step off when one of the tour's threads is resolved", async () => {
    seed();
    queryClient.setQueryData(reviewKey(fixtureRef), {
      ...emptyReview,
      threads: [makeThread({ id: "thread-open", isResolved: true })],
    });
    renderTour();
    await waitFor(() => expect(useUi.getState().tourSteps).toContain("inbox"));
  });

  it("pushes a new version through the change's declared operation", async () => {
    // A local change, as the server names the demo: its writes need no account.
    resetUi({ pr: { ...fixtureRef, needsAccount: false }, routeSettled: true });
    useUi.setState({ tourSteps: ["marks", "commits"] });
    seed();
    // The operation answers; the reads it is followed by stay in flight.
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.includes("/demo/push")
        ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) })
        : new Promise(() => {}),
    );
    vi.stubGlobal("fetch", fetch);
    renderTour();
    const next = document.querySelector<HTMLButtonElement>("[data-demo-next-run='rebase']");
    expect(next?.textContent).toBe("Push a new version");
    await act(async () => {
      fireEvent.click(next!);
    });
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            /^\/api\/pr\/L1\/demo\/push\?op=[^&]+&epoch=\d+$/.test(url) && init?.method === "POST",
        ),
      ).toBe(true),
    );
  });

  it("merges the demo through the change's declared operation", async () => {
    // A local change, as the server names the demo: its writes need no account.
    resetUi({ pr: { ...fixtureRef, needsAccount: false }, routeSettled: true });
    useUi.setState({ tourSteps: ["marks"] });
    seed();
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.includes("/demo/merge")
        ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) })
        : new Promise(() => {}),
    );
    vi.stubGlobal("fetch", fetch);
    renderTour();
    const merge = document.querySelector<HTMLButtonElement>("[data-demo-merge]");
    expect(merge?.textContent).toBe("Merge (demo)");
    await act(async () => {
      fireEvent.click(merge!);
    });
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            /^\/api\/pr\/L1\/demo\/merge\?op=[^&]+&epoch=\d+$/.test(url) && init?.method === "POST",
        ),
      ).toBe(true),
    );
  });

  it("offers no merge once the demo reads merged", () => {
    useUi.setState({ tourSteps: ["marks"] });
    seed(tourSession({ ...TOUR, merged: true, pushRefusal: "merged" }));
    renderTour();
    expect(document.querySelector("[data-demo-merge]")).toBeNull();
  });

  it("reads Since my review once the new version is pushed", () => {
    useUi.setState({ tourSteps: ["marks", "commits"] });
    seed(sinceReviewSession(tourSession({ ...TOUR, pushed: true, pushRefusal: "pushed" })));
    renderTour();
    const next = document.querySelector<HTMLButtonElement>("[data-demo-next-run='rebase']");
    expect(next?.textContent).toBe("Open Since my review");
    expect(next?.disabled).toBe(false);
  });

  it("pushed and then reviewed at the new version, Since my review has nothing to open and says so", () => {
    useUi.setState({ tourSteps: ["marks", "commits"] });
    seed(tourSession({ ...TOUR, pushed: true, pushRefusal: "pushed" }));
    renderTour();
    const next = document.querySelector<HTMLButtonElement>("[data-demo-next-run='rebase']");
    expect(next?.disabled).toBe(true);
    expect(document.querySelector("[data-demo-next='rebase']")?.textContent).toContain(
      "Your last review is of the new version",
    );
  });

  it("merged after a push, the new-version step never says the merge came first", () => {
    useUi.setState({ tourSteps: ["marks", "commits"] });
    seed(tourSession({ ...TOUR, pushed: true, merged: true, pushRefusal: "merged" }));
    renderTour();
    const said = document.querySelector("[data-demo-next='rebase']")?.textContent ?? "";
    expect(said).not.toContain("merged before");
    expect(said).toContain("Your last review is of the new version");
  });

  it("ticks the moved-code step off once a moved-code comparison of the change's review is open", async () => {
    seed();
    renderTour();
    act(() => {
      showMoveComparison({ change: fixtureRef.locator, commit: null });
    });
    await waitFor(() => expect(useUi.getState().tourSteps).toContain("moved"));
  });

  it("does not tick the moved-code step off for a comparison read without opening it, open for another change, or open in a commit tab over the change", async () => {
    seed();
    renderTour();
    await act(async () => {
      await queryClient.prefetchQuery({
        queryKey: moveComparisonKey(fixtureRef, "snap", "move-1", "head", "b", "h"),
        queryFn: () => Promise.resolve({}),
      });
      showMoveComparison({ change: "someone/else#2", commit: null });
    });
    act(() => {
      showMoveComparison({ change: fixtureRef.locator, commit: "c".repeat(40) });
    });
    expect(useUi.getState().tourSteps).not.toContain("moved");
  });

  it("shows nothing over a commit tab opened from the demo", () => {
    seed();
    useUi.setState({
      activeCommit: { repoPath: "octo/purr", oid: "c".repeat(40), tab: "commit-1" },
    });
    renderTour();
    expect(document.querySelector("[data-demo-tour]")).toBeNull();
  });

  it("merged before any push, the new-version step says why it can't be taken, and offers nothing that does nothing", () => {
    useUi.setState({ tourSteps: ["marks", "commits"] });
    seed(tourSession({ ...TOUR, merged: true, pushRefusal: "merged" }));
    renderTour();
    const next = document.querySelector<HTMLButtonElement>("[data-demo-next-run='rebase']");
    expect(next?.disabled).toBe(true);
    expect(document.querySelector("[data-demo-next='rebase']")?.textContent).toContain(
      "merged before a new version was pushed",
    );
  });

  it("says Reset starts the demo over as a new change, the reviewer's marks included", async () => {
    seed();
    renderTour();
    fireEvent.mouseEnter(document.querySelector("[data-demo-reset]")!);
    const tip = await screen.findByText(/Start the demo over as first opened/);
    expect(tip.textContent).toContain("and your marks");
  });

  /**
   * A demo tab whose operation `name` answers through `answer`, the landing data through `boot`
   * (unreachable by default), every other read failing.
   */
  const demoOperation = (
    name: string,
    answer: (url: string) => Promise<unknown>,
    boot: () => Promise<unknown> = () => Promise.reject(new TypeError("Failed to fetch")),
  ) => {
    const demo = { ...fixtureRef, needsAccount: false };
    resetUi({ pr: demo, tabs: [demo], routeSettled: true });
    useUi.setState({ tourSteps: ["marks"] });
    seed();
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.includes(`/demo/${name}`) || url.includes("/review/ops/")
        ? answer(url)
        : url.endsWith("/api/boot")
          ? boot()
          : Promise.reject(new TypeError("not in this test")),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };
  /** A reset's answer: the change it made in the demo's place. */
  const resetAnswer = () => ({ ok: true, replacedBy: MADE_BY_RESET.ref });
  const bootCalls = (fetch: ReturnType<typeof demoOperation>): number =>
    fetch.mock.calls.filter(([url]) => url.endsWith("/api/boot")).length;
  const okJson = (body: unknown) =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

  it("a merge whose answer is lost is looked up by its operation id, and reported merged", async () => {
    const fetch = demoOperation("merge", (url) =>
      url.includes("/review/ops/")
        ? okJson({ status: "committed", receipt: { committed: 1 } })
        : Promise.reject(new TypeError("Failed to fetch")),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-merge]")!);
    });
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Merged/));
    const merge = fetch.mock.calls.find(([url]) => url.includes("/demo/merge"))?.[0];
    const op = /[?&]op=([^&]+)/.exec(merge ?? "")?.[1];
    expect(op).toBeDefined();
    expect(fetch.mock.calls.some(([url]) => url.includes(`/review/ops/${op}?epoch=`))).toBe(true);
    // Sent once: the lookup answered it, nothing ran it again.
    expect(fetch.mock.calls.filter(([url]) => url.includes("/demo/merge"))).toHaveLength(1);
  });

  it("a merge that ends while another tab is shown leaves that tab's inspector as it was", async () => {
    let answerMerge!: () => void;
    demoOperation(
      "merge",
      () =>
        new Promise((resolve) => {
          answerMerge = () =>
            resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
        }),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-merge]")!);
    });
    await waitFor(() => expect(answerMerge).toBeDefined());
    // The user moves to a GitHub PR's tab while the merge runs.
    act(() => {
      useUi.setState({
        pr: { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 },
        inspector: { open: true, tab: "inbox" },
      });
    });
    await act(async () => {
      answerMerge();
    });
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Merged/));
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });
  });

  it("the tour follows the reset: the demo's tab shows the change made in its place, the retired one's closed, with no landing data read", async () => {
    const fetch = demoOperation("reset", () => okJson(resetAnswer()));
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe("The demo is back to its first version"),
    );
    expect(useUi.getState().pr?.locator).toBe(MADE_BY_RESET.ref.locator);
    expect(useUi.getState().tabs.map((tab) => tab.locator)).toEqual([MADE_BY_RESET.ref.locator]);
    // Offline but for the reset itself: its answer named the change, so nothing else was asked.
    expect(bootCalls(fetch)).toBe(0);
  });

  it("a reset whose answer is lost is looked up, and the tour follows the change its receipt names", async () => {
    demoOperation("reset", (url) =>
      url.includes("/review/ops/")
        ? okJson({
            status: "committed",
            receipt: { committed: 1, replacedBy: MADE_BY_RESET.ref },
          })
        : Promise.reject(new TypeError("Failed to fetch")),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(useUi.getState().pr?.locator).toBe(MADE_BY_RESET.ref.locator));
  });

  it("a reset whose answer names no change asks the landing data, and decides where it opens once that answers", async () => {
    let answerBoot!: () => void;
    const fetch = demoOperation(
      "reset",
      () => okJson({ ok: true }),
      () =>
        new Promise((resolve) => {
          answerBoot = () =>
            resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({ localChanges: [MADE_BY_RESET] }),
            });
        }),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(bootCalls(fetch)).toBe(1));
    // The user moves to a GitHub PR's tab while the landing data is read.
    const other = { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 };
    act(() => {
      useUi.setState((state) => ({ pr: other, tabs: [...state.tabs, other] }));
    });
    await act(async () => {
      answerBoot();
    });
    await waitFor(() =>
      expect(useUi.getState().tabs.map((tab) => tab.locator)).toContain(MADE_BY_RESET.ref.locator),
    );
    expect(useUi.getState().pr?.locator).toBe(other.locator);
  });

  it("a reset that ends while another tab is shown opens the new demo in the background, and leaves that tab as it was", async () => {
    let answerReset!: () => void;
    demoOperation(
      "reset",
      () =>
        new Promise((resolve) => {
          answerReset = () =>
            resolve({ ok: true, status: 200, json: () => Promise.resolve(resetAnswer()) });
        }),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(answerReset).toBeDefined());
    const other = { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 };
    act(() => {
      useUi.setState((state) => ({
        pr: other,
        tabs: [...state.tabs, other],
        scope: "since:abc1234",
      }));
    });
    await act(async () => {
      answerReset();
    });
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe("The demo is back to its first version"),
    );
    expect(useUi.getState().pr?.locator).toBe(other.locator);
    expect(useUi.getState().scope).toBe("since:abc1234");
    expect(useUi.getState().tabs.map((tab) => tab.locator)).toEqual([
      other.locator,
      MADE_BY_RESET.ref.locator,
    ]);
  });

  it("a reset whose change a newer reset replaced before it opened follows to the one offered now, both older tabs closed", async () => {
    const replaced = (status: number, body: unknown) =>
      Promise.resolve({
        ok: status < 400,
        status,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    const fetch = demoOperation(
      "reset",
      () => okJson(resetAnswer()),
      () => okJson({ localChanges: [MADE_BY_NEWER_RESET] }),
    );
    const answerReset = fetch.getMockImplementation()!;
    // The opened tab's session answers once the test has seen that tab shown.
    let refuse!: () => void;
    const refused = new Promise<void>((resolve) => {
      refuse = resolve;
    });
    fetch.mockImplementation((url: string, init?: RequestInit) =>
      url.includes(encodeURIComponent(MADE_BY_RESET.ref.locator)) && url.includes("/session")
        ? refused.then(() =>
            replaced(404, { error: "demo serves no change", code: "unserved-change" }),
          )
        : answerReset(url, init),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(useUi.getState().pr?.locator).toBe(MADE_BY_RESET.ref.locator));
    // What the opened tab reads first: another window's reset replaced it meanwhile.
    refuse();
    await queryClient.fetchQuery(sessionQuery(MADE_BY_RESET.ref)).catch(() => {});
    await waitFor(() => expect(useUi.getState().pr?.locator).toBe(MADE_BY_NEWER_RESET.ref.locator));
    expect(useUi.getState().tabs.map((tab) => tab.locator)).toEqual([
      MADE_BY_NEWER_RESET.ref.locator,
    ]);
  });

  /** Opens a commit tab over the demo's review, as activating one does: the change stays routed. */
  const openCommitTab = (): void => {
    act(() => {
      useUi.setState({
        activeCommit: { repoPath: "octo/purr", oid: "c".repeat(40), tab: "commit-1" },
        inspector: { open: true, tab: "inbox" },
        scope: "since:abc1234",
      });
    });
  };

  it("a merge that ends while a commit tab is shown over the demo leaves that view as it was", async () => {
    let answerMerge!: () => void;
    demoOperation(
      "merge",
      () =>
        new Promise((resolve) => {
          answerMerge = () =>
            resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
        }),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-merge]")!);
    });
    await waitFor(() => expect(answerMerge).toBeDefined());
    openCommitTab();
    await act(async () => {
      answerMerge();
    });
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Merged/));
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });
  });

  it("a reset that ends while a commit tab is shown over the demo leaves that commit tab shown", async () => {
    let answerReset!: () => void;
    demoOperation(
      "reset",
      () =>
        new Promise((resolve) => {
          answerReset = () =>
            resolve({ ok: true, status: 200, json: () => Promise.resolve(resetAnswer()) });
        }),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(answerReset).toBeDefined());
    openCommitTab();
    await act(async () => {
      answerReset();
    });
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe("The demo is back to its first version"),
    );
    // The commit tab stays as it was, over the retired change; the new one opens beside it.
    expect(useUi.getState().activeCommit?.oid).toBe("c".repeat(40));
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });
    expect(useUi.getState().scope).toBe("since:abc1234");
    expect(useUi.getState().tabs.map((tab) => tab.locator)).toEqual([
      fixtureRef.locator,
      MADE_BY_RESET.ref.locator,
    ]);
  });
});

/** The change a reset makes in the demo's place, as the landing data then offers it. */
const MADE_BY_RESET: LocalChangeOfferPayload = {
  ref: { ...fixtureRef, locator: "demo:local:sandbox#2", number: 2, needsAccount: false },
  title: "Cache verified session tokens with bounded TTL",
  tour: true,
};

/** The change a newer reset, from another window, made in place of `MADE_BY_RESET`'s. */
const MADE_BY_NEWER_RESET: LocalChangeOfferPayload = {
  ...MADE_BY_RESET,
  ref: { ...MADE_BY_RESET.ref, locator: "demo:local:sandbox#3", number: 3 },
};

const OFFER: LocalChangeOfferPayload = {
  ref: { ...fixtureRef, locator: "demo:local:sandbox#1", number: 1 },
  title: "Cache verified session tokens with bounded TTL",
  tour: true,
};

const seedBoot = (localChanges: LocalChangeOfferPayload[]): void => {
  queryClient.setQueryData(bootKey(), { localChanges });
};

const renderOffer = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider client={queryClient}>
      <TourFollow />
      {ui}
    </QueryClientProvider>,
  );

describe("DemoOffer", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiState();
    resetUi();
  });

  afterEach(() => {
    queryClient.clear();
  });

  it("opens the change the server offers, by the ref the server gave", () => {
    seedBoot([OFFER]);
    renderOffer(<DemoOfferBanner />);
    fireEvent.click(screen.getByText("Try the demo"));
    expect(useUi.getState().pr?.locator).toBe("demo:local:sandbox#1");
  });

  it("offers nothing when the server offers no change with a tour", () => {
    seedBoot([{ ...OFFER, tour: false }]);
    renderOffer(
      <>
        <DemoOfferBanner />
        <DemoOfferFooter />
      </>,
    );
    expect(screen.queryByText("Try the demo")).toBeNull();
  });

  it("stays dismissed once dismissed", () => {
    seedBoot([OFFER]);
    renderOffer(<DemoOfferBanner />);
    fireEvent.click(screen.getByLabelText("Dismiss the demo offer"));
    expect(document.querySelector("[data-demo-offer]")).toBeNull();
    expect(readGlobal().tourOfferDismissed).toBe(true);
  });

  it("an offer the server no longer serves is read again once as it opens, and the change it offers now opens in its place", async () => {
    seedBoot([OFFER]);
    const reply = (status: number, body: unknown) =>
      Promise.resolve({
        ok: status < 400,
        status,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.endsWith("/api/boot")
        ? reply(200, { localChanges: [MADE_BY_RESET] })
        : url.includes(`${encodeURIComponent(OFFER.ref.locator)}/session`)
          ? reply(404, { error: "demo serves no change", code: "unserved-change" })
          : Promise.reject(new TypeError("not in this test")),
    );
    vi.stubGlobal("fetch", fetch);
    renderOffer(<DemoOfferBanner />);
    fireEvent.click(screen.getByText("Try the demo"));
    // What the opened tab reads first.
    await queryClient.fetchQuery(sessionQuery(OFFER.ref)).catch(() => {});
    await waitFor(() => expect(useUi.getState().pr?.locator).toBe(MADE_BY_RESET.ref.locator));
    const open = useUi.getState().tabs.map((tab) => tab.locator);
    expect(open).toContain(MADE_BY_RESET.ref.locator);
    expect(open).not.toContain(OFFER.ref.locator);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/api/boot"))).toHaveLength(1);
  });

  it("a refused offer whose landing data answers after the user moved to another tab opens the current demo in the background", async () => {
    seedBoot([OFFER]);
    const reply = (status: number, body: unknown) =>
      Promise.resolve({
        ok: status < 400,
        status,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    let answerBoot!: () => void;
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.endsWith("/api/boot")
        ? new Promise((resolve) => {
            answerBoot = () => resolve(reply(200, { localChanges: [MADE_BY_RESET] }));
          })
        : url.includes(`${encodeURIComponent(OFFER.ref.locator)}/session`)
          ? reply(404, { error: "demo serves no change", code: "unserved-change" })
          : Promise.reject(new TypeError("not in this test")),
    );
    vi.stubGlobal("fetch", fetch);
    renderOffer(<DemoOfferBanner />);
    fireEvent.click(screen.getByText("Try the demo"));
    await queryClient.fetchQuery(sessionQuery(OFFER.ref)).catch(() => {});
    await waitFor(() => expect(answerBoot).toBeDefined());
    // The user moves to a GitHub PR's tab while the landing data is read again.
    const other = { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 };
    act(() => {
      useUi.setState((state) => ({ pr: other, tabs: [...state.tabs, other] }));
    });
    await act(async () => {
      answerBoot();
    });
    await waitFor(() =>
      expect(useUi.getState().tabs.map((tab) => tab.locator)).toContain(MADE_BY_RESET.ref.locator),
    );
    expect(useUi.getState().pr?.locator).toBe(other.locator);
  });

  it("a refused offer whose session settles as the user moves to another tab is still followed: closed, and the current demo opened in the background", async () => {
    seedBoot([OFFER]);
    const reply = (status: number, body: unknown) => ({
      ok: status < 400,
      status,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    });
    let refuseSession!: () => void;
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.endsWith("/api/boot")
        ? Promise.resolve(reply(200, { localChanges: [MADE_BY_RESET] }))
        : url.includes(`${encodeURIComponent(OFFER.ref.locator)}/session`)
          ? new Promise((resolve) => {
              refuseSession = () =>
                resolve(reply(404, { error: "demo serves no change", code: "unserved-change" }));
            })
          : Promise.reject(new TypeError("not in this test")),
    );
    vi.stubGlobal("fetch", fetch);
    renderOffer(<DemoOfferBanner />);
    fireEvent.click(screen.getByText("Try the demo"));
    // The session request the opened tab made itself.
    await waitFor(() => expect(refuseSession).toBeDefined());
    const session = queryClient
      .getQueryCache()
      .find({ queryKey: sessionQuery(OFFER.ref).queryKey });
    // It settles refused, and the user moves to a GitHub PR's tab before anything renders it.
    const other = { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 };
    await act(async () => {
      refuseSession();
      await session?.promise?.catch(() => {});
      openPr(other);
    });
    await waitFor(() =>
      expect(useUi.getState().tabs.map((tab) => tab.locator)).toContain(MADE_BY_RESET.ref.locator),
    );
    expect(useUi.getState().tabs.map((tab) => tab.locator)).not.toContain(OFFER.ref.locator);
    expect(useUi.getState().pr?.locator).toBe(other.locator);
  });

  it("an opened offer is followed until its tab closes, whatever its session has answered by then", () => {
    seedBoot([OFFER]);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    renderOffer(<DemoOfferBanner />);
    fireEvent.click(screen.getByText("Try the demo"));
    expect(useUi.getState().tourFollowed).toEqual([OFFER.ref.locator]);
    act(() => {
      closeTab(OFFER.ref);
    });
    expect(useUi.getState().tourFollowed).toEqual([]);
  });

  it("the sign-in screen's offer opens the change too", () => {
    seedBoot([OFFER]);
    renderOffer(<DemoOfferFooter />);
    fireEvent.click(screen.getByText("Try the demo"));
    expect(useUi.getState().pr?.locator).toBe("demo:local:sandbox#1");
  });
});
