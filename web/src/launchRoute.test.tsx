// What a page does with the answers of `GET /api/launch`, which changes as the server learns what
// purr was started on: the page asks again when it is told to, and opens or reports once.
//
// The module graph is new for every test, as for a page: what the store restores, and which server
// process the event stream last named, are read once.

import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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

type Answer = LaunchPayload | "never" | 500;

/** A page of its own, whose server answers `first` until the test says otherwise. */
const openPage = async (first: Answer, session: UiStatePayload["session"] = {}) => {
  let answer = first;
  const requested: string[] = [];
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
        return answer === 500 ? json({ error: "no" }, 500) : json(answer);
      }
      if (isHostsUrl(path)) {
        return typeof answer === "object"
          ? json({ seq: answer.seq, hosts: answer.hosts })
          : json(hostsAnswer(readyHost(makeAuth())));
      }
      const [, locator] = /^\/api\/pr\/([^/]+)\/session$/.exec(path) ?? [];
      if (locator !== undefined) {
        const ref = [asked, saved].find((known) => known.locator === locator);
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
  // The test setup holds a server: a page holds none until it is told.
  queryClient.clear();
  render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  );
  stop = () => queryClient.clear();
  const reads = (): number => requested.filter((path) => path === "/api/launch").length;
  /** The server's answer is another now, and the page is told. */
  const becomes = async (next: LaunchPayload, tell = events.handleHostsChanged): Promise<void> => {
    answer = next;
    const before = reads();
    act(() => tell());
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() => expect(queryClient.isFetching({ queryKey: ["global"] })).toBe(0));
    await act(async () => {
      await Promise.resolve();
    });
  };
  return { events, requested, reads, becomes, toasts, ui: () => useUi.getState(), useUi };
};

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
    const page = await openPage(
      launchAnswer({
        ...hostsAnswer(readyHost(SIGNED_OUT)),
        launch: { kind: "sign-in", host: TEST_HOST },
      }),
    );
    await waitFor(() => expect(document.querySelector("[data-signin]")).not.toBeNull());
    await page.becomes(launchAnswer({ launch: { kind: "pending" } }));
    await page.becomes(launchAnswer({ launch: opens(asked) }));
    await waitFor(() => expect(page.ui().pr).toEqual(asked));
    expect(page.toasts).toEqual([]);
  });

  it("holds the splash while no server has started, and then asks for the sign-in, no landing between", async () => {
    const page = await openPage(
      launchAnswer({ ...hostsAnswer(loadingHost()), launch: { kind: "none" } }),
    );
    await waitFor(() => expect(page.reads()).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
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

describe("a server that doesn't say what purr was started on", () => {
  const restored = { tabs: [saved], activeTab: saved.locator };

  it("could not be started: the saved tabs stand, and it is said", async () => {
    const page = await openPage(
      launchAnswer({ launch: { kind: "host-failed", host: TEST_HOST, error: "no git" } }),
      restored,
    );
    await waitFor(() => expect(page.ui().routeSettled).toBe(true));
    await waitFor(() => expect(page.toasts).toEqual([NO_ANSWER]));
    expect(page.ui().pr).toEqual(saved);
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
    const page = await openPage(launchAnswer({ seq: 900, currentRepo: "octo/old" }));
    await waitFor(() => expect(screen.getByLabelText(/^Scope: octo\/old/)).not.toBeNull());
    act(() => hello(page, "one"));
    await page.becomes(
      launchAnswer({ seq: 1, hosts: [loadingHost()], currentRepo: "octo/new" }),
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
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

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
