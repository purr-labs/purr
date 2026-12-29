// What a page does with the answers of `GET /api/launch`, which changes as the server learns what
// purr was started on: the page asks again when it is told to, and opens or reports once.
//
// The module graph is new for every test, as for a page: what the store restores, and which server
// process the event stream last named, are read once.

import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyManager, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { LaunchPayload, PrRefPayload, UiStatePayload } from "@purr/api-types";
import {
  hostsAnswer,
  isHostsUrl,
  launchAnswer,
  loadingHost,
  makeAuth,
  opens,
  readyHost,
  TEST_HOST,
} from "./test/hosts.ts";
import type { UiState } from "./store.ts";

const refOf = (locator: string, repoName: string, number: number): PrRefPayload => ({
  locator,
  repoPath: `octo/${repoName}`,
  repoName,
  repoOwner: "octo",
  number,
  needsAccount: true,
});
const asked = refOf("L7", "purr", 7);
const saved = refOf("L3", "widgets", 3);
const neighbour = refOf("L4", "widgets", 4);

const SIGNED_OUT = makeAuth({
  state: "signed-out",
  revision: "rev.0",
  login: null,
  source: null,
  identities: [],
});

const NO_ANSWER = "Could not ask purr which PR it opened — showing your saved tabs.";

vi.setConfig({ testTimeout: 60_000 });

let stop: () => void = () => {};
afterEach(() => {
  cleanup();
  stop();
  stop = () => {};
  vi.useRealTimers();
  vi.unstubAllGlobals();
  location.hash = "";
});

const landing = (): Element | null => document.querySelector("[data-landing-scroll]");

/** A promised one arrives when the test says; the servers aren't said meanwhile. */
type Answer = LaunchPayload | Promise<LaunchPayload> | "never" | 500;

interface PageOptions {
  /** The PRs, by locator, whose sessions the server refuses for good. */
  unserved?: readonly string[];
  /** Whether the server never says which PR the location's link names. */
  linkUnread?: boolean;
  /** Whether the page starts as the app does: its first answer read before it is shown, in Strict Mode. */
  asTheApp?: boolean;
}

/** A page of its own, whose server answers `first` until the test says otherwise. */
const openPage = async (
  first: Answer,
  session: UiStatePayload["session"] = {},
  { unserved = [], linkUnread = false, asTheApp = false }: PageOptions = {},
) => {
  let answer = first;
  const requested: string[] = [];
  /** The launch reads that wait for what the test promised, by what gives them up. */
  const heldBack = new Set<AbortSignal | null | undefined>();
  // Parsed in the test's own realm, as a page parses in its own: TanStack Query shares no part of
  // two answers whose objects are of another realm, as the platform Response's are here.
  const json = (body: unknown, status = 200): Promise<Response> => {
    const text = JSON.stringify(body);
    const response = new Response(text, { status });
    return Promise.resolve(Object.assign(response, { json: async () => JSON.parse(text) }));
  };
  // The last test's hash is cleared by now, and its page gone, when that is told.
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.resetModules();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      const path = new URL(input, "http://localhost").pathname;
      requested.push(path);
      if (path === "/api/ui-state") return json({ global: {}, prs: {}, session });
      if (path === "/api/launch") {
        if (answer === "never") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        if (answer instanceof Promise) {
          const signal = init?.signal;
          heldBack.add(signal);
          return answer.then((said) => {
            heldBack.delete(signal);
            return json(said);
          });
        }
        return answer === 500 ? json({ error: "no" }, 500) : json(answer);
      }
      if (isHostsUrl(path)) {
        if (answer instanceof Promise) return new Promise<Response>(() => {});
        return typeof answer === "object"
          ? json({ bootId: answer.bootId, seq: answer.seq, hosts: answer.hosts })
          : json(hostsAnswer(readyHost(makeAuth())));
      }
      const [, locator] = /^\/api\/pr\/([^/]+)\/session$/.exec(path) ?? [];
      if (path === "/api/prs/resolve" && linkUnread) return new Promise<Response>(() => {});
      if (locator !== undefined && unserved.includes(locator)) {
        return json({ error: "no such server", code: "unserved-host" }, 404);
      }
      if (locator !== undefined) {
        const ref = [asked, saved, neighbour].find((known) => known.locator === locator);
        return json(makeSession({ repo: ref?.repoPath ?? "", ref }));
      }
      return json({}, 404);
    }),
  );
  // Before the store, which reads it once.
  await (await import("./lib/uiState.ts")).loadUiState();
  const { useUi } = await import("./store.ts");
  const toasts: string[] = [];
  useUi.subscribe(({ toast }, before) => {
    if (toast !== null && toast !== before.toast) toasts.push(toast.message);
  });
  const events = await import("./lib/events.ts");
  const { App } = await import("./App.tsx");
  const { makeSession } = await import("./test/fixtures.tsx");
  const { queryClient } = await import("./queryClient.ts");
  const { launchKey } = await import("./queries/keys.ts");
  // The test setup holds a server: a page holds none until it is told.
  queryClient.clear();
  if (asTheApp) {
    const { launchQuery } = await import("./queries/launch.ts");
    await queryClient.fetchQuery(launchQuery());
  }
  render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
    { reactStrictMode: asTheApp },
  );
  stop = () => queryClient.clear();
  const reads = (): number => requested.filter((path) => path === "/api/launch").length;
  /**
   * Waits until no read under `queryKey` is under way, and the page shows what they said: the
   * views are told in the order things happen, so what is told last finds them all told.
   */
  const settled = async (queryKey: readonly string[] = []): Promise<void> => {
    await waitFor(() => expect(queryClient.isFetching({ queryKey })).toBe(0));
    await act(async () => await new Promise<void>((told) => notifyManager.schedule(told)));
  };
  /** `settled` for the launch alone, whose read may also be out for what the test promised. */
  const launchSettled = async (): Promise<void> => {
    const isHeldBack = (): boolean => [...heldBack].some((signal) => signal?.aborted === false);
    // A promise just kept is noted by the read that waits for it.
    await act(async () => await Promise.resolve());
    await waitFor(() =>
      expect(isHeldBack() || queryClient.isFetching({ queryKey: launchKey }) === 0).toBe(true),
    );
    await act(async () => await new Promise<void>((told) => notifyManager.schedule(told)));
  };
  /** The server's answer is another now, and the page is told. */
  const becomes = async (next: LaunchPayload, tell = events.handleHostsChanged): Promise<void> => {
    answer = next;
    const before = reads();
    act(() => tell());
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await settled(["global"]);
  };
  /** The server's answer to what is asked from now on; the page isn't told. */
  const answers = (next: Answer): void => {
    answer = next;
  };
  const ui = () => useUi.getState();
  return {
    events,
    requested,
    reads,
    answers,
    becomes,
    settled,
    launchSettled,
    toasts,
    ui,
    useUi,
  };
};

/** The server purr was started on a PR of could not start. */
const hostFailed = (): LaunchPayload =>
  launchAnswer({ launch: { kind: "host-failed", host: TEST_HOST, error: "no git" } });

/** Nobody is signed in, and what purr was started on waits for that. */
const signInFor = (): LaunchPayload =>
  launchAnswer({
    ...hostsAnswer(readyHost(SIGNED_OUT)),
    launch: { kind: "sign-in", host: TEST_HOST },
  });

describe("the change purr was started on", () => {
  it("opens once it is known, and stays closed when the user closes it", async () => {
    const page = await openPage(launchAnswer({ launch: { kind: "pending" } }));
    await waitFor(() => expect(page.reads()).toBe(1));
    expect(landing()).toBeNull();
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    await waitFor(() => expect(page.ui().pr).toEqual(asked));

    const { closeTab } = await import("./store.ts");
    act(() => closeTab(asked));
    expect(page.ui().pr).toBeNull();
    // Every later answer says it still.
    await page.becomes(launchAnswer({ launch: opens(asked), currentRepo: "octo/purr" }));
    expect(page.ui().pr).toBeNull();
    expect(page.ui().tabs).toEqual([]);
  });

  it("outranks the tab restored meanwhile, which asks for nothing until it is known", async () => {
    const page = await openPage(launchAnswer({ launch: { kind: "pending" } }), {
      tabs: [saved],
      activeTab: saved.locator,
    });
    await waitFor(() => expect(page.reads()).toBe(1));
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
    await waitFor(() => expect(page.requested).toContain("/api/pr/L7/session"));
    expect(page.requested).not.toContain("/api/pr/L3/session");
    expect(page.ui().tabs).toEqual([saved, asked]);
  });

  it("opens after the sign-in it waits for, whose screen shows meanwhile", async () => {
    const page = await openPage(signInFor());
    await waitFor(() => expect(document.querySelector("[data-signin]")).not.toBeNull());
    await page.becomes(launchAnswer({ launch: { kind: "pending" } }));
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
    expect(page.toasts).toEqual([]);
  });

  it.each([
    ["within the splash's limit", 1_200],
    ["past the splash's limit", 4_700],
    ["long past it", 60_000],
  ])("opens after a sign-in however long the look-up takes: %s", async (_how, ms) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = await openPage(signInFor());
    await waitFor(() => expect(document.querySelector("[data-signin]")).not.toBeNull());
    await page.becomes(launchAnswer({ launch: { kind: "pending" } }));
    await act(async () => await vi.advanceTimersByTimeAsync(ms));
    // The window is the reader's meanwhile, and nothing is said to have failed.
    expect(landing()).not.toBeNull();
    expect(page.toasts).toEqual([]);
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
    expect(page.toasts).toEqual([]);
  });

  it("is said to be refused after a slow look-up too, once", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = await openPage(signInFor());
    await waitFor(() => expect(document.querySelector("[data-signin]")).not.toBeNull());
    await page.becomes(launchAnswer({ launch: { kind: "pending" } }));
    await act(async () => await vi.advanceTimersByTimeAsync(4_700));
    const launch = { kind: "failed", target: "octo/purr#9", message: "no such PR" } as const;
    await page.becomes(launchAnswer({ launch }));
    await waitFor(() => expect(page.toasts).toEqual(["Could not open octo/purr#9: no such PR"]));
    // It has been dealt with: nothing opens later.
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    expect(page.ui().pr).toBeNull();
    expect(page.toasts).toHaveLength(1);
  });

  it.each<[string, () => Promise<(() => void)[]>, PrRefPayload | null]>([
    [
      "another PR",
      async () => {
        const { openPr } = await import("./actions.ts");
        return [() => openPr(saved)];
      },
      saved,
    ],
    [
      "another PR, closed since",
      async () => {
        const { closeTab, openTab } = await import("./store.ts");
        return [() => openTab(saved), () => closeTab(saved)];
      },
      null,
    ],
    [
      "a commit",
      async () => {
        const { openCommitSession } = await import("./actions.ts");
        return [() => openCommitSession("octo/widgets", "c".repeat(40))];
      },
      null,
    ],
    [
      "a commit's tab",
      async () => {
        const { activateCommitTab } = await import("./actions.ts");
        const oid = "c".repeat(40);
        return [() => activateCommitTab({ tab: "commit", repoPath: "octo/widgets", oid })];
      },
      null,
    ],
  ])("doesn't take the reader away from %s, opened meanwhile", async (_what, going, then) => {
    const page = await openPage(signInFor());
    await waitFor(() => expect(document.querySelector("[data-signin]")).not.toBeNull());
    await page.becomes(launchAnswer({ launch: { kind: "pending" } }));
    for (const step of await going()) act(step);
    const { activeCommit } = page.ui();
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    expect(page.ui().pr).toEqual(then);
    expect(page.ui().activeCommit).toEqual(activeCommit);
    expect(page.ui().tabs).not.toContainEqual(asked);
    expect(page.toasts).toEqual([]);
  });

  it("holds the splash while no server has started, and then asks for the sign-in, no landing between", async () => {
    const page = await openPage(
      launchAnswer({ ...hostsAnswer(loadingHost()), launch: { kind: "none" } }),
    );
    await waitFor(() => expect(page.reads()).toBe(1));
    await page.settled(["global"]);
    expect(landing()).toBeNull();
    await page.becomes(launchAnswer(hostsAnswer(readyHost(SIGNED_OUT))));
    await waitFor(() => expect(document.querySelector("[data-signin]")).not.toBeNull());
    expect(page.requested.filter((path) => path.startsWith("/api/prs/"))).toEqual([]);
  });

  it("says once that it can't be opened, however often the server repeats it", async () => {
    const launch = { kind: "failed", target: "octo/purr#9", message: "no such PR" } as const;
    const page = await openPage(launchAnswer({ launch }));
    await waitFor(() => expect(page.toasts).toEqual(["Could not open octo/purr#9: no such PR"]));
    await page.becomes(launchAnswer({ launch, currentRepo: "octo/purr" }));
    expect(page.toasts).toHaveLength(1);
  });

  it("says once that it can't be opened, on a page started as the app is", async () => {
    const launch = { kind: "failed", target: "octo/purr#9", message: "no such PR" } as const;
    const page = await openPage(launchAnswer({ launch }), {}, { asTheApp: true });
    await waitFor(() => expect(page.toasts).toEqual(["Could not open octo/purr#9: no such PR"]));
  });

  it.each([
    ["nothing", { kind: "none" }],
    ["a server purr hasn't got", { kind: "add-server", host: "git.example.com" }],
  ] as const)("shows the restored tab when purr was started on %s", async (_what, launch) => {
    const page = await openPage(launchAnswer({ launch }), {
      tabs: [saved],
      activeTab: saved.locator,
    });
    await waitFor(() => expect(page.requested).toContain("/api/pr/L3/session"));
    expect(page.ui().pr).toEqual(saved);
    expect(page.toasts).toEqual([]);
  });
});

describe("the change purr was started on, still waited for", () => {
  const pending = (): LaunchPayload => launchAnswer({ launch: { kind: "pending" } });
  const opened = (): LaunchPayload => launchAnswer({ launch: opens(asked) });
  const signInScreen = (): Element | null => document.querySelector("[data-signin]");
  const restored = { tabs: [saved], activeTab: saved.locator };

  it.each([
    ["alone, before a sign-in", signInFor, [saved]],
    ["beside another, before a sign-in", signInFor, [saved, neighbour]],
    ["alone, before another try", hostFailed, [saved]],
    ["beside another, before another try", hostFailed, [saved, neighbour]],
  ] as const)(
    "opens after purr closed a tab no server of it has: %s",
    async (_how, first, tabs) => {
      const page = await openPage(
        first(),
        { tabs: [...tabs], activeTab: saved.locator },
        { unserved: [saved.locator] },
      );
      await waitFor(() => expect(page.ui().tabs).not.toContainEqual(saved));
      expect(page.toasts).toContain("Could not open octo/widgets#3: no such server");
      await page.becomes(opened());
      await waitFor(() => expect(page.ui().pr).toEqual(asked));
    },
  );

  it.each([
    ["beside another", [saved, neighbour], neighbour],
    ["alone", [saved], null],
  ] as const)(
    "doesn't open once the reader has closed the tab they were shown: %s",
    async (_how, tabs, then) => {
      const page = await openPage(hostFailed(), { tabs: [...tabs], activeTab: saved.locator });
      await waitFor(() => expect(page.ui().routeSettled).toBe(true));
      const { closeTab } = await import("./store.ts");
      act(() => closeTab(saved));
      await page.becomes(opened());
      expect(page.ui().pr).toEqual(then);
    },
  );

  it("doesn't open once the reader has picked the very PR they were shown", async () => {
    const page = await openPage(hostFailed(), restored);
    await waitFor(() => expect(page.ui().routeSettled).toBe(true));
    const { openPr } = await import("./actions.ts");
    act(() => openPr(saved));
    await page.becomes(opened());
    expect(page.ui().pr).toEqual(saved);
  });

  it("is the restored tab: it loads behind the dialog, which stays", async () => {
    const page = await openPage(pending(), restored);
    await waitFor(() => expect(page.reads()).toBe(1));
    const { openExclusiveModal } = await import("./store.ts");
    act(() => openExclusiveModal("settings"));
    await page.becomes(launchAnswer({ launch: opens(saved) }));
    await waitFor(() => expect(page.requested).toContain("/api/pr/L3/session"));
    expect(page.ui().activeModal).toBe("settings");
  });

  it("is not said to be late while a link is read instead", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    location.hash = "#pr=octo/widgets/3";
    const page = await openPage(pending(), {}, { linkUnread: true });
    await waitFor(() => expect(page.reads()).toBe(1));
    await act(async () => await vi.advanceTimersByTimeAsync(4_700));
    expect(page.toasts).toEqual([]);
    expect(page.ui().routeSettled).toBe(false);
  });

  it("opens though the reader closed a tab they weren't shown, or opened one behind", async () => {
    const page = await openPage(hostFailed(), {
      tabs: [saved, neighbour],
      activeTab: saved.locator,
    });
    await waitFor(() => expect(page.ui().routeSettled).toBe(true));
    const { closeTab, openTabBackground } = await import("./store.ts");
    act(() => closeTab(neighbour));
    act(() => openTabBackground(neighbour));
    await page.becomes(opened());
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });

  it("doesn't open over the tab the reader went to while the look-up was young", async () => {
    const page = await openPage(pending(), {
      tabs: [saved, neighbour],
      activeTab: saved.locator,
    });
    await waitFor(() => expect(page.reads()).toBe(1));
    const { openPr } = await import("./actions.ts");
    act(() => openPr(neighbour));
    await page.becomes(opened());
    expect(page.ui().pr).toEqual(neighbour);
    expect(page.ui().tabs).not.toContainEqual(asked);
    // It is theirs at once: it loads without waiting for the answer.
    expect(page.ui().routeSettled).toBe(true);
  });

  it.each(["selector", "settings", "help"] as const)(
    "waits for the open dialog to close, the sign-in done meanwhile: %s",
    async (dialog) => {
      const page = await openPage(signInFor());
      await waitFor(() => expect(signInScreen()).not.toBeNull());
      const { closeActiveModal, openExclusiveModal } = await import("./store.ts");
      act(() => openExclusiveModal(dialog));
      await page.becomes(pending());
      await page.becomes(opened());
      expect(page.ui().activeModal).toBe(dialog);
      expect(page.ui().tabs).toEqual([]);
      // Another dialog in its place is one still.
      act(() => openExclusiveModal(dialog === "help" ? "settings" : "help"));
      expect(page.ui().tabs).toEqual([]);
      act(() => closeActiveModal());
      await waitFor(() => expect(page.ui().pr).toEqual(asked));
      expect(page.toasts).toEqual([]);
    },
  );

  it.each<[string, Partial<UiState>, Partial<UiState>]>([
    ["the review sheet", { drawerOpen: true }, { drawerOpen: false }],
    ["an image", { lightboxImage: { url: "data:," } }, { lightboxImage: null }],
    [
      "a moved-code comparison",
      { moveComparisonOpen: { change: "L3", commit: null } },
      { moveComparisonOpen: null },
    ],
    [
      "the question about a credential",
      {
        pendingConfirmation: {
          identity: null,
          host: TEST_HOST,
          promise: new Promise(() => {}),
          settle: () => {},
        },
      },
      { pendingConfirmation: null },
    ],
    [
      "the question of who posts",
      {
        pendingIdentityQuestion: {
          pr: saved,
          promise: new Promise(() => {}),
          settle: () => {},
        },
      },
      { pendingIdentityQuestion: null },
    ],
  ])("waits for %s to close", async (_what, open, closed) => {
    const page = await openPage(hostFailed(), restored);
    await waitFor(() => expect(page.ui().routeSettled).toBe(true));
    act(() => page.useUi.setState(open));
    await page.becomes(opened());
    expect(page.ui().pr).toEqual(saved);
    act(() => page.useUi.setState(closed));
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });

  it("waits for the dialog within the splash's limit, the restored tab asking for nothing", async () => {
    const page = await openPage(pending(), restored);
    await waitFor(() => expect(page.reads()).toBe(1));
    const { closeActiveModal, openExclusiveModal } = await import("./store.ts");
    act(() => openExclusiveModal("settings"));
    await page.becomes(opened());
    expect(page.ui().activeModal).toBe("settings");
    expect(page.ui().pr).toEqual(saved);
    act(() => closeActiveModal());
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
    expect(page.requested).not.toContain("/api/pr/L3/session");
  });

  it("doesn't wait for a dialog asked for behind the splash, which nobody sees", async () => {
    const page = await openPage(pending());
    await waitFor(() => expect(page.reads()).toBe(1));
    act(() => page.useUi.setState({ activeModal: "selector" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await page.becomes(opened());
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
    expect(page.ui().activeModal).toBeNull();
  });

  it("doesn't open once the reader has picked another PR in the dialog", async () => {
    const page = await openPage(signInFor());
    await waitFor(() => expect(signInScreen()).not.toBeNull());
    await page.becomes(pending());
    const { openExclusiveModal } = await import("./store.ts");
    const { openPr } = await import("./actions.ts");
    act(() => openExclusiveModal("selector"));
    await page.becomes(opened());
    act(() => openPr(saved));
    expect(page.ui().activeModal).toBeNull();
    expect(page.ui().pr).toEqual(saved);
    expect(page.ui().tabs).toEqual([saved]);
  });

  /** The landing after a sign-in, the reader typing in its filter as the answer comes. */
  const typingInTheList = async () => {
    const page = await openPage(signInFor());
    await waitFor(() => expect(signInScreen()).not.toBeNull());
    await page.becomes(pending());
    const filter = await screen.findByLabelText("Filter visible pull requests");
    act(() => filter.focus());
    fireEvent.change(filter, { target: { value: "flaky" } });
    await page.becomes(opened());
    expect(page.ui().pr).toBeNull();
    expect(filter).toHaveProperty("value", "flaky");
    return { page, filter };
  };

  it.each([
    ["a key", () => fireEvent.keyUp(document.body, { key: "Tab" })],
    ["a click", () => fireEvent.click(document.body)],
  ])("waits while the reader types, and opens once %s has left the field", async (_what, leave) => {
    const { page, filter } = await typingInTheList();
    fireEvent.keyUp(filter, { key: "y" });
    fireEvent.click(filter);
    expect(page.ui().pr).toBeNull();
    act(() => filter.blur());
    leave();
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });

  it("opens when the dialog closes, the keyboard back in a field with nothing in it", async () => {
    const page = await openPage(signInFor());
    await waitFor(() => expect(signInScreen()).not.toBeNull());
    await page.becomes(pending());
    const filter = await screen.findByLabelText("Filter visible pull requests");
    act(() => filter.focus());
    const { closeActiveModal, openExclusiveModal } = await import("./store.ts");
    act(() => openExclusiveModal("selector"));
    await page.becomes(opened());
    expect(page.ui().activeModal).toBe("selector");
    act(() => closeActiveModal());
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });

  it("doesn't wait for a box the reader ticked, which holds no text", async () => {
    const page = await openPage(hostFailed(), restored);
    await waitFor(() => expect(page.ui().routeSettled).toBe(true));
    const box = Object.assign(document.createElement("input"), { type: "checkbox" });
    document.body.append(box);
    try {
      act(() => box.focus());
      await page.becomes(opened());
      await waitFor(() => expect(page.ui().pr).toEqual(asked));
    } finally {
      box.remove();
    }
  });

  it("opens once the field is emptied without a key or a click", async () => {
    const { page, filter } = await typingInTheList();
    fireEvent.input(filter, { target: { value: "fla" } });
    expect(page.ui().pr).toBeNull();
    // Cut from the context menu, dragged out, dictated away.
    fireEvent.input(filter, { target: { value: "" } });
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });

  it("waits for the comment the reader has begun", async () => {
    const page = await openPage(hostFailed(), restored);
    await waitFor(() => expect(page.ui().routeSettled).toBe(true));
    const comment = Object.assign(document.createElement("textarea"), { value: "nit" });
    document.body.append(comment);
    try {
      act(() => comment.focus());
      await page.becomes(opened());
      expect(page.ui().pr).toEqual(saved);
    } finally {
      comment.remove();
    }
  });

  it("listens for nothing on the page once it has opened", async () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const count = (calls: readonly (readonly unknown[])[], listener: unknown, type: string) =>
      calls.filter(([of, given]) => of === type && given === listener).length;
    /** What is told of both a click and a key let go, as leaving a field is. */
    const listeners = (): number =>
      [...new Set(add.mock.calls.map(([, listener]) => listener))].filter((listener) =>
        ["click", "keyup"].every(
          (type) =>
            count(add.mock.calls, listener, type) > count(remove.mock.calls, listener, type),
        ),
      ).length;
    try {
      const page = await openPage(hostFailed(), restored);
      await waitFor(() => expect(page.ui().routeSettled).toBe(true));
      expect(listeners()).toBe(1);
      await page.becomes(opened());
      await waitFor(() => expect(page.ui().pr).toEqual(asked));
      expect(listeners()).toBe(0);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  it("opens at once when the field typed in is gone with the sign-in screen", async () => {
    const page = await openPage(signInFor());
    await waitFor(() => expect(signInScreen()).not.toBeNull());
    const token = screen.getByLabelText("Personal access token");
    act(() => token.focus());
    fireEvent.change(token, { target: { value: "typed" } });
    await page.becomes(opened());
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });

  it("doesn't open before the row the reader pressed, on leaving the field", async () => {
    const { page, filter } = await typingInTheList();
    const { openPr } = await import("./actions.ts");
    // The press takes the keyboard from the field, and the click comes when it is let go.
    act(() => filter.blur());
    expect(page.ui().pr).toBeNull();
    act(() => openPr(saved));
    fireEvent.click(document.body);
    expect(page.ui().pr).toEqual(saved);
    expect(page.ui().tabs).toEqual([saved]);
  });

  it.each([
    ["a sign-in", signInFor],
    ["another try", hostFailed],
  ])("is wanted again when a slow look-up ends in %s", async (_what, then) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = await openPage(pending(), restored);
    await act(async () => await vi.advanceTimersByTimeAsync(4_700));
    expect(page.toasts).toEqual([NO_ANSWER]);
    await page.becomes(then());
    await page.becomes(pending());
    await act(async () => await vi.advanceTimersByTimeAsync(4_700));
    await page.becomes(opened());
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
    expect(page.toasts).toEqual([NO_ANSWER]);
  });

  it("is given up for good by a slow look-up that then says what to open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = await openPage(pending(), restored);
    await act(async () => await vi.advanceTimersByTimeAsync(4_700));
    await page.becomes(opened());
    await page.becomes(signInFor());
    await page.becomes(opened());
    expect(page.ui().pr).toEqual(saved);
    expect(page.ui().tabs).toEqual([saved]);
  });
});

describe("a server that doesn't say what purr was started on", () => {
  const restored = { tabs: [saved], activeTab: saved.locator };

  it("could not be started: the saved tabs stand, and it is said", async () => {
    const page = await openPage(hostFailed(), restored);
    await waitFor(() => expect(page.ui().routeSettled).toBe(true));
    await waitFor(() => expect(page.toasts).toEqual([NO_ANSWER]));
    expect(page.ui().pr).toEqual(saved);
  });

  /** The server is tried again: it loads, as a page is told. */
  const loading = (): LaunchPayload =>
    launchAnswer({ ...hostsAnswer(loadingHost()), launch: { kind: "pending" } });

  it("is started by another try: what purr was started on opens, however long that takes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = await openPage(hostFailed(), restored);
    await waitFor(() => expect(page.toasts).toEqual([NO_ANSWER]));
    await page.becomes(loading());
    await act(async () => await vi.advanceTimersByTimeAsync(4_700));
    // A try that fails says nothing new.
    await page.becomes(hostFailed());
    expect(page.toasts).toEqual([NO_ANSWER]);
    await page.becomes(loading());
    expect(page.ui().pr).toEqual(saved);
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
    expect(page.ui().tabs).toEqual([saved, asked]);
    expect(page.toasts).toEqual([NO_ANSWER]);
  });

  it("is started by another try and asks for a sign-in: it opens after that", async () => {
    const page = await openPage(hostFailed(), restored);
    await waitFor(() => expect(page.toasts).toEqual([NO_ANSWER]));
    await page.becomes(signInFor());
    await page.becomes(launchAnswer({ launch: { kind: "pending" } }));
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });

  it("is started once the reader has gone to the list: they stay there", async () => {
    const page = await openPage(hostFailed(), restored);
    await waitFor(() => expect(page.toasts).toEqual([NO_ANSWER]));
    const { showLanding } = await import("./store.ts");
    act(() => showLanding());
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    expect(page.ui().pr).toBeNull();
    expect(page.ui().tabs).toEqual([saved]);
  });

  it.each([
    ["is still looking it up", launchAnswer({ launch: { kind: "pending" } })],
    ["never answers", "never"],
  ] as const)(
    "%s after four seconds: the saved tabs stand, and a late answer opens nothing",
    async (_how, first) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const page = await openPage(first, restored);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(page.ui().routeSettled).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
      });
      expect(page.ui().routeSettled).toBe(true);
      expect(page.toasts).toEqual([NO_ANSWER]);
      await page.becomes(launchAnswer({ launch: opens(asked) }));
      expect(page.ui().pr).toEqual(saved);
      expect(page.ui().tabs).toEqual([saved]);
    },
  );

  it("goes on refusing the request: the saved tabs stand without the wait", async () => {
    const page = await openPage(500, restored);
    await waitFor(() => expect(page.toasts).toEqual([NO_ANSWER]), { timeout: 3_500 });
    expect(page.ui().routeSettled).toBe(true);
  });
});

describe("when the page asks again", () => {
  it("as its event stream first opens, for what was told before that is lost", async () => {
    const page = await openPage(launchAnswer({ launch: { kind: "pending" } }));
    await waitFor(() => expect(page.reads()).toBe(1));
    await page.becomes(launchAnswer({ launch: opens(asked) }), () =>
      page.events.handleEventsOpen(false),
    );
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });

  it("as its event stream opens again", async () => {
    const page = await openPage(launchAnswer({ launch: { kind: "pending" } }));
    await waitFor(() => expect(page.reads()).toBe(1));
    await page.becomes(launchAnswer({ launch: opens(asked) }), () =>
      page.events.handleEventsOpen(true),
    );
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });

  it("takes a restarted server's answer, whose numbers start again", async () => {
    const hello = (page: Awaited<ReturnType<typeof openPage>>, bootId: string): void =>
      page.events.handleEventsHello(JSON.stringify({ bootId }));
    const page = await openPage(launchAnswer({ bootId: "one", seq: 900, currentRepo: "octo/old" }));
    await waitFor(() => expect(screen.getByLabelText(/^Scope: octo\/old/)).not.toBeNull());
    act(() => hello(page, "one"));
    await page.becomes(
      launchAnswer({ bootId: "two", seq: 1, hosts: [loadingHost()], currentRepo: "octo/new" }),
      () => hello(page, "two"),
    );
    const { heldHosts } = await import("./lib/hostRevisions.ts");
    expect(heldHosts()?.hosts[0]?.entry.state.phase).toBe("loading");
    await waitFor(() => expect(screen.getByLabelText(/^Scope: octo\/new/)).not.toBeNull());
  });

  it("is told while its first question is under way: that one's answer is older, and isn't taken", async () => {
    const page = await openPage("never");
    await waitFor(() => expect(page.reads()).toBe(1));
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
  });
});

describe("what the page opened with", () => {
  it.each([
    ["the list", { kind: "none" }],
    ["a PR", opens(asked)],
  ] as const)("is held however long %s is shown, the servers too", async (_what, launch) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = await openPage(launchAnswer({ launch }));
    await waitFor(() => expect(page.ui().routeSettled).toBe(true));
    const { queryClient } = await import("./queryClient.ts");
    const { heldHostsKey, launchKey } = await import("./queries/keys.ts");
    const dropped: (readonly unknown[])[] = [];
    const off = queryClient.getQueryCache().subscribe(({ type, query }) => {
      if (type === "removed") dropped.push(query.queryKey);
    });
    // Longer than an answer nobody reads is kept.
    await act(async () => await vi.advanceTimersByTimeAsync(11 * 60_000));
    off();
    for (const key of [launchKey, heldHostsKey]) {
      expect(dropped).not.toContainEqual(key);
      expect(queryClient.getQueryData(key)).toBeDefined();
    }
  });
});

describe("a launch answered by a purr that is gone", () => {
  /** What each process was started on, and says of itself. */
  const said = {
    old: launchAnswer({ bootId: "old", seq: 90, launch: opens(saved), currentRepo: "octo/old" }),
    new: launchAnswer({ bootId: "new", seq: 1, launch: opens(asked), currentRepo: "octo/new" }),
  };
  type Process = keyof typeof said;

  /** A page whose first question is still out, and what can reach it, one step at a time. */
  const twoProcesses = async () => {
    const first = Promise.withResolvers<LaunchPayload>();
    const page = await openPage(first.promise);
    await waitFor(() => expect(page.reads()).toBe(1));
    const { adoptHosts, askedNow, heldHosts } = await import("./lib/hostRevisions.ts");
    const { queryClient } = await import("./queryClient.ts");
    const { launchKey } = await import("./queries/keys.ts");
    const held = () => heldHosts()?.process ?? null;
    // Each PR that is shown, with the process whose servers were held then.
    const shown: [string | undefined, string | null][] = [];
    page.useUi.subscribe(({ pr }, before) => {
      if (pr !== before.pr) shown.push([pr?.locator, held()]);
    });
    const atStart = askedNow();
    const second = Promise.withResolvers<LaunchPayload>();
    const steps = {
      "the first launch, of the old one": () => first.resolve(said.old),
      "the servers, of the new one": () =>
        adoptHosts({ bootId: "new", seq: 1, hosts: said.new.hosts }, { asked: atStart }),
      "the stream opens": () => page.events.handleEventsOpen(false),
      "the stream opens, its launch still out": () => {
        page.answers(second.promise);
        page.events.handleEventsOpen(false);
        // Whatever is asked later reaches the new one.
        page.answers(said.new);
      },
      "that launch, of the old one": () => second.resolve(said.old),
      "that launch, of the new one": () => second.resolve(said.new),
      "hello of the new one": () => page.events.handleEventsHello('{"bootId":"new"}'),
      "hello of the old one": () => {
        page.events.handleEventsOpen(false);
        page.events.handleEventsHello('{"bootId":"old"}');
      },
    };
    const begin = async (step: keyof typeof steps): Promise<void> =>
      await act(async () => void (await steps[step]()));
    const take = async (step: keyof typeof steps): Promise<void> => {
      await begin(step);
      await page.launchSettled();
    };
    const launch = () => queryClient.getQueryData<LaunchPayload>(launchKey);
    return { page, begin, take, held, shown, launch };
  };
  type Step = Parameters<Awaited<ReturnType<typeof twoProcesses>>["take"]>[0];

  const orders = <T,>(steps: readonly T[]): T[][] =>
    steps.length < 2
      ? [[...steps]]
      : steps.flatMap((step, at) => orders(steps.toSpliced(at, 1)).map((rest) => [step, ...rest]));
  const before = (order: readonly Step[], one: Step, other: Step): boolean =>
    order.indexOf(one) < order.indexOf(other);

  const answered: Step[][] = [
    ...orders<Step>([
      "the first launch, of the old one",
      "the servers, of the new one",
      "the stream opens",
      "hello of the new one",
    ]).filter((order) => before(order, "the stream opens", "hello of the new one")),
    ...orders<Step>([
      "the servers, of the new one",
      "that launch, of the old one",
      "hello of the new one",
    ]).map((order): Step[] => ["the stream opens, its launch still out", ...order]),
    [
      "hello of the old one",
      "the servers, of the new one",
      "the stream opens",
      "hello of the new one",
    ],
  ];

  it.each(answered.map((order) => [order.join("; "), order] as const))(
    "opens nothing of it beside the running one's servers: %s",
    async (_order, order) => {
      const { page, take, held, shown, launch } = await twoProcesses();
      page.answers(said.new);
      for (const step of order) await take(step);
      const of: Record<string, Process> = { L3: "old", L7: "new" };
      for (const [locator, process] of shown) expect(process).toBe(of[locator ?? ""]);
      // Only what the old one said while it was the one there was is opened, and stays.
      expect(shown).toHaveLength(1);
      expect(page.ui().pr?.locator).toBe(shown[0]?.[0]);
      expect(held()).toBe("new");
      expect(launch()?.bootId).toBe("new");
      expect(page.toasts).toEqual([]);
    },
  );

  it("is asked again at once, and what it said is never published", async () => {
    const { page, begin, take, held, shown, launch } = await twoProcesses();
    page.answers(said.new);
    await take("the servers, of the new one");
    const { queryClient } = await import("./queryClient.ts");
    const published: (string | undefined)[] = [];
    const off = queryClient
      .getQueryCache()
      .subscribe(() => published.push(launch()?.currentRepo?.nameWithOwner));
    // The clock goes no further than it is told to: far less than a failed read waits.
    vi.useFakeTimers();
    await begin("the first launch, of the old one");
    await act(async () => await vi.advanceTimersByTimeAsync(10));
    off();
    expect(page.reads()).toBe(2);
    expect(shown).toEqual([["L7", "new"]]);
    expect(held()).toBe("new");
    expect(published).not.toContain("octo/old");
    expect(launch()?.currentRepo?.nameWithOwner).toBe("octo/new");
  });

  it("answers on a connection it left open, a few times at most, until the event stream opens", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { page, take, shown } = await twoProcesses();
    page.answers(said.old);
    await take("the servers, of the new one");
    await take("the first launch, of the old one");
    await act(async () => await vi.advanceTimersByTimeAsync(2_000));
    expect(page.reads()).toBe(3);
    expect(shown).toEqual([]);
    // Nobody has said yet what purr was started on: the splash waits as long as it would.
    expect(page.toasts).toEqual([]);
    expect(landing()).toBeNull();
    page.answers(said.new);
    await take("the stream opens");
    await take("hello of the new one");
    expect(shown).toEqual([["L7", "new"]]);
    expect(page.toasts).toEqual([]);
  });

  it("costs an ordinary start no question more", async () => {
    const { page, take, shown } = await twoProcesses();
    // The stream's opening asks again, and its hello comes before that is answered.
    await take("the stream opens, its launch still out");
    expect(page.reads()).toBe(2);
    await take("hello of the new one");
    await take("that launch, of the new one");
    act(() => page.events.handleEventsHello('{"bootId":"new"}'));
    await page.launchSettled();
    expect(page.reads()).toBe(2);
    expect(shown).toEqual([["L7", "new"]]);
  });

  it("is given up at the splash's limit when no other answers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { page, take, shown } = await twoProcesses();
    page.answers(said.old);
    await take("the servers, of the new one");
    await take("the first launch, of the old one");
    await act(async () => await vi.advanceTimersByTimeAsync(4_700));
    expect(page.toasts).toEqual([NO_ANSWER]);
    expect(shown).toEqual([]);
  });
});

describe("a launch read again", () => {
  afterEach(() => vi.doUnmock("./queries/launch.ts"));

  it("renders none of what reads it when only the servers' news differs", async () => {
    // The hooks are the app's own: only how often a view that has one renders is counted.
    let renders = 0;
    vi.doMock("./queries/launch.ts", async (importOriginal) => {
      const own = await importOriginal<typeof import("./queries/launch.ts")>();
      const counted = <A extends unknown[], R>(hook: (...args: A) => R) => {
        return (...args: A): R => {
          renders += 1;
          return hook(...args);
        };
      };
      return {
        ...own,
        useLaunch: counted(own.useLaunch),
        useStartedInRepo: counted(own.useStartedInRepo),
      };
    });
    const said = {
      currentRepo: "octo/purr",
      localChanges: [
        {
          ref: refOf("demo:local:sandbox#1", "demo", 1),
          title: "Demo",
          tour: true,
          scenario: { id: "typescript", language: "TypeScript" },
        },
      ],
    };
    const page = await openPage(launchAnswer(said));
    // The app shell, the PR table, the demo's offer and the finder.
    await waitFor(() => expect(screen.getByText("Try the demo")).not.toBeNull());
    await waitFor(() => expect(document.querySelector("[data-browse-heading]")).not.toBeNull());
    act(() => page.useUi.setState({ activeModal: "selector" }));
    await waitFor(() => expect(screen.getByRole("dialog")).not.toBeNull());
    await waitFor(() => expect(screen.getAllByLabelText(/^Scope: octo\/purr/)).toHaveLength(2));
    await page.settled();

    renders = 0;
    await page.becomes(
      launchAnswer({
        ...said,
        ...hostsAnswer(
          readyHost(makeAuth(), {
            online: true,
            since: "2026-01-02T00:00:00Z",
            outboxCount: 0,
            lastSync: null,
          }),
        ),
      }),
    );
    expect(renders).toBe(0);

    await page.becomes(launchAnswer({ ...said, currentRepo: "octo/other" }));
    await waitFor(() => expect(screen.getAllByLabelText(/^Scope: octo\/other/)).toHaveLength(2));
    expect(renders).toBeGreaterThan(0);
  });
});
