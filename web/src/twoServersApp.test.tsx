// Two servers in use at once, in the views that also read a list over every server: the dashboard,
// the finder and the app itself. Those lists still go by one account, which only their reads need
// here, so this file alone answers for it.

import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowsePayload, BrowsePrRow, HostEntry, PrRefPayload } from "@purr/api-types";

import { App } from "./App.tsx";
import { PrBrowser } from "./components/PrBrowser.tsx";
import { PrRevisionProvider } from "./components/PrRevisionProvider.tsx";
import { PrSelector } from "./components/PrSelector.tsx";
import { SessionList } from "./components/SessionList.tsx";
import { SettingsModal } from "./components/SettingsModal.tsx";
import { queryClient } from "./queryClient.ts";
import { activityKey, launchKey, recentPrsKey } from "./queries.ts";
import { openExclusiveModal, useUi } from "./store.ts";
import { capabilitiesWith, resetUi, stubResizeObserver, testRef } from "./test/fixtures.tsx";
import {
  authOn,
  hostsAnswer,
  isHostsUrl,
  launchAnswer,
  loadingHost,
  OTHER_HOST as GHE,
  readyHost,
  seedHosts,
  signedOutOn,
  TEST_HOST as DOTCOM,
} from "./test/hosts.ts";

// The setup file has these modules loaded already, which a mock doesn't reach.
vi.hoisted(() => vi.resetModules());
vi.mock("./lib/hostRevisions.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/hostRevisions.ts")>()),
  getAccountRevision: () => null,
}));

const smokeOn = (host: string): PrRefPayload => ({
  ...testRef(1, { repoPath: "octo/smoke", locator: `${host}/smoke/1` }),
  host,
});
const rowOn = (host: string): BrowsePrRow => ({
  ...smokeOn(host),
  source: "search",
  title: `Smoke on ${host}`,
  author: "alice",
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-30T00:00:00Z",
  isDraft: false,
  headRefName: `smoke-${host}`,
  reviewDecision: null,
  checks: null,
  mergeable: "UNKNOWN",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  baseRefName: "main",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
});

const signedIn = (host: string, login: string): HostEntry => readyHost(authOn(host, login));
const signedOut = (host: string): HostEntry => readyHost(signedOutOn(host));

let sent: { path: string; body: unknown }[] = [];
const stub = (hosts: HostEntry[], rows: BrowsePrRow[] = []): void => {
  seedHosts(...hosts);
  const { seq } = hostsAnswer();
  queryClient.setQueryData(launchKey, { ...launchAnswer(), seq, hosts });
  queryClient.setQueryData(recentPrsKey(), { prs: [] });
  const browse: BrowsePayload = {
    rows,
    total: rows.length,
    viewer: "octocat",
    remote: { status: "ok" },
  };
  const json = (body: unknown): Promise<Response> =>
    Promise.resolve(
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    );
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      sent.push({ path, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      if (isHostsUrl(path)) return json(hostsAnswer(...hosts));
      if (path.startsWith("/api/prs/browse")) return json(browse);
      if (path.includes("/acting") || path.includes("/session")) return new Promise(() => {});
      return json({});
    }),
  );
};

const show = (ui: ReactNode): HTMLElement =>
  render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>).container;

beforeEach(() => {
  sent = [];
  stubResizeObserver();
  resetUi({ booted: true, pr: null, tabs: [], lastReviewRef: null });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("a dashboard row's link and avatar are its own server's", () => {
  it("each of two rows", async () => {
    stub([signedIn(DOTCOM, "octocat"), signedIn(GHE, "mona")], [rowOn(DOTCOM), rowOn(GHE)]);
    const open = vi.fn((_url: string) => null);
    vi.stubGlobal("open", open);
    const copied = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: copied },
      configurable: true,
    });
    const container = show(
      <PrRevisionProvider>
        <PrBrowser />
      </PrRevisionProvider>,
    );
    for (const [host, origin] of [
      [DOTCOM, "https://github.com"],
      [GHE, "https://ghe.example.com"],
    ] as const) {
      const row = (await screen.findByText(`Smoke on ${host}`)).closest("tr")!;
      expect(row.querySelector("img")?.getAttribute("src")).toBe(`${origin}/alice.png?size=32`);
      const link = `${origin}/octo/smoke/pull/1`;
      fireEvent.click(within(row).getByRole("button", { name: "Open octo/smoke#1 on GitHub" }));
      expect(open.mock.lastCall?.[0]).toBe(link);
      // The active row's shortcut copies the same link.
      fireEvent.keyDown(window.document.body, { key: "j" });
      fireEvent.keyDown(window.document.body, { key: "y" });
      await waitFor(() => expect(copied.mock.lastCall?.[0]).toBe(link));
    }
    expect(container.querySelectorAll("[data-browse-row]")).toHaveLength(2);
  });
});

it("a dashboard row's court is yours by who you are on its server", async () => {
  const asksMona = (host: string): BrowsePrRow => ({
    ...rowOn(host),
    reviewRequests: [{ login: "mona", asCodeOwner: false }],
  });
  stub([signedIn(DOTCOM, "octocat"), signedIn(GHE, "mona")], [asksMona(DOTCOM), asksMona(GHE)]);
  show(
    <PrRevisionProvider>
      <PrBrowser />
    </PrRevisionProvider>,
  );
  const yours = async (host: string): Promise<boolean | undefined> =>
    (await screen.findByText(`Smoke on ${host}`))
      .closest("tr")
      ?.querySelector('[data-browse-part="court-dot"]')
      ?.hasAttribute("data-yours");
  expect([await yours(DOTCOM), await yours(GHE)]).toEqual([false, true]);
});

it("the dashboard finds drafts where one server has them", () => {
  const offering = (host: string, ...offered: Parameters<typeof capabilitiesWith>): HostEntry =>
    readyHost(authOn(host, "octocat", { capabilities: capabilitiesWith(...offered) }));
  stub([offering(DOTCOM), offering(GHE, "draftState")]);
  show(
    <PrRevisionProvider>
      <PrBrowser />
    </PrRevisionProvider>,
  );
  expect(screen.queryByRole("button", { name: "Draft" })).not.toBeNull();
});

it.each([undefined, ["mona", "hubot"]])(
  "a review asked of you on a tab's server says so, you being %o there",
  (you) => {
    stub([signedIn(DOTCOM, "octocat"), readyHost(authOn(GHE, "mona", you && { you }))]);
    const tabs = [smokeOn(DOTCOM), smokeOn(GHE)];
    const seen = {
      seenAt: "2026-09-01T00:00:00Z",
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "a",
    };
    resetUi({
      booted: true,
      pr: null,
      tabs,
      lastSeen: Object.fromEntries(tabs.map(({ locator }) => [locator, seen])),
    });
    const asked = {
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "a",
      checksOverall: "none",
      events: [{ type: "review_requested", at: "2026-09-02T00:00:00Z", login: "mona" }],
    };
    queryClient.setQueryData(
      activityKey(tabs),
      Object.fromEntries(tabs.map(({ locator }) => [locator, asked])),
    );
    const container = show(
      <PrRevisionProvider>
        <SessionList />
      </PrRevisionProvider>,
    );
    const kinds = [...container.querySelectorAll("[data-session-row] [data-kind]")];
    expect(kinds.map((dot) => dot.getAttribute("data-kind"))).toEqual([
      "activity",
      "review-requested",
    ]);
  },
);

it("an open PR says the server of a login that is on both", () => {
  stub([signedIn(DOTCOM, "octocat"), signedIn(GHE, "octocat")]);
  const pr = smokeOn(GHE);
  resetUi({
    booted: true,
    pr,
    tabs: [pr],
    tabActing: { [pr.locator]: `github:${GHE}:octocat` },
  });
  show(
    <PrRevisionProvider>
      <SessionList />
    </PrRevisionProvider>,
  );
  expect(screen.getByRole("button", { name: /as @octocat on ghe\.example\.com/ })).toBeDefined();
});

it("the open PRs say which account each acts as with one account on each server", () => {
  stub([signedIn(DOTCOM, "octocat"), signedIn(GHE, "mona")]);
  resetUi({ booted: true, pr: smokeOn(GHE), tabs: [smokeOn(DOTCOM), smokeOn(GHE)] });
  const container = show(
    <PrRevisionProvider>
      <SessionList />
    </PrRevisionProvider>,
  );
  expect(container.querySelectorAll("[data-session-identity]")).toHaveLength(2);
});

describe("the finder", () => {
  const paste = async (text: string): Promise<HTMLElement> => {
    show(
      <PrRevisionProvider>
        <PrSelector variant="dialog" />
      </PrRevisionProvider>,
    );
    const input = screen.getByRole("combobox");
    await act(async () => {
      fireEvent.change(input, { target: { value: text } });
    });
    return input;
  };

  it.each(["https://github.com", "https://ghe.example.com"])(
    "opens a PR's link on %s in purr, by the link itself",
    async (origin) => {
      stub([signedIn(DOTCOM, "octocat"), signedIn(GHE, "mona")]);
      const link = `${origin}/octo/smoke/pull/1`;
      await paste(link);
      const row = await screen.findByText(/^Open /);
      expect(row.textContent).not.toBe("Open in browser");
      fireEvent.click(row);
      await waitFor(() =>
        expect(sent.some(({ body }) => JSON.stringify(body).includes(link))).toBe(true),
      );
    },
  );

  it.each([
    ["is loading for the first time", { phase: "loading" as const }],
    ["couldn't be started", { phase: "failed" as const, error: "unreachable" }],
  ])("knows whose links are whose while a server %s", async (_name, state) => {
    stub([signedIn(DOTCOM, "octocat"), { ...loadingHost(GHE), state }]);
    await paste("https://example.org/x");
    expect(await screen.findByText("Open in browser")).toBeDefined();
    cleanup();
    await paste("https://ghe.example.com/octo/smoke/pull/1");
    expect(await screen.findByText("Open octo/smoke#1")).toBeDefined();
  });

  it("offers its commands while one server's account can act", async () => {
    stub([signedOut(DOTCOM), signedIn(GHE, "mona")]);
    await paste(">");
    const command = screen.getByRole("option", { name: /Toggle shortcut hint bar/ });
    expect(command.getAttribute("aria-disabled")).toBeNull();
  });
});

describe("the sign-in screen and notices", () => {
  const showApp = async (hosts: HostEntry[], pr: PrRefPayload | null): Promise<HTMLElement> => {
    stub(hosts);
    resetUi({ booted: true, pr, tabs: pr === null ? [] : [pr], routeSettled: true });
    const container = show(<App />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    return container;
  };
  const signIn = (container: HTMLElement): string | null =>
    container.querySelector("[data-signin] [role=heading]")?.textContent ?? null;
  const notice = (container: HTMLElement): Element | null =>
    container.querySelector("[data-default-sign-in]");

  it("a PR whose server is signed out asks for a sign-in to that server", async () => {
    const container = await showApp([signedIn(DOTCOM, "octocat"), signedOut(GHE)], smokeOn(GHE));
    expect(signIn(container)).toBe("Sign in to ghe.example.com");
    fireEvent.click(within(container).getByRole("button", { name: /device|browser|GitHub$/i }));
    await waitFor(() =>
      expect(sent.map(({ path }) => path)).toContain(`/api/hosts/${GHE}/auth/device`),
    );
  });

  it("a PR of the server that is signed in asks for none", async () => {
    const container = await showApp([signedIn(DOTCOM, "octocat"), signedOut(GHE)], smokeOn(DOTCOM));
    expect([signIn(container), notice(container)]).toEqual([null, null]);
  });

  it("a PR another account of its server still serves is told whose default is signed out", async () => {
    const ghe = readyHost({ ...signedOutOn(GHE), anyCanAct: true });
    const container = await showApp([signedIn(DOTCOM, "octocat"), ghe], smokeOn(GHE));
    expect(signIn(container)).toBeNull();
    expect(notice(container)?.textContent).toContain(
      "purr's default account on ghe.example.com is signed out.",
    );
  });

  it("with no PR, a sign-in stands in once no server has an account that can act", async () => {
    const one = await showApp([signedOut(DOTCOM), signedIn(GHE, "mona")], null);
    expect([signIn(one), notice(one)]).toEqual([null, null]);
    cleanup();
    expect(signIn(await showApp([signedOut(DOTCOM), signedOut(GHE)], null))).not.toBeNull();
  });

  it("an unconfirmed account is asked about on its own server's PR", async () => {
    const unconfirmed = readyHost({ ...authOn(GHE, "mona"), confirmed: false });
    const container = await showApp([signedIn(DOTCOM, "octocat"), unconfirmed], smokeOn(GHE));
    expect(container.textContent).toContain(
      "purr is using @mona for ghe.example.com, signed in via GitHub CLI.",
    );
    fireEvent.click(within(container).getByRole("button", { name: "Keep" }));
    await waitFor(() =>
      expect(sent.map(({ path }) => path)).toContain(`/api/hosts/${GHE}/auth/confirm`),
    );
    cleanup();
    act(() => useUi.setState({ pr: null }));
    const other = await showApp([signedIn(DOTCOM, "octocat"), unconfirmed], smokeOn(DOTCOM));
    expect(other.textContent).not.toContain("purr is using");
  });
});

describe("Settings offers what any server's provider has", () => {
  const offering = (host: string, ...offered: Parameters<typeof capabilitiesWith>): HostEntry =>
    readyHost(authOn(host, "octocat", { capabilities: capabilitiesWith(...offered) }));

  it.each([
    ["the first", [offering(DOTCOM, "ciAnnotations"), offering(GHE)], true],
    ["the second", [offering(DOTCOM), offering(GHE, "ciAnnotations")], true],
    ["neither", [offering(DOTCOM), offering(GHE)], false],
  ])("%s", (_name, hosts, offered) => {
    stub(hosts);
    openExclusiveModal("settings");
    show(
      <PrRevisionProvider>
        <SettingsModal />
      </PrRevisionProvider>,
    );
    const toggle = screen.queryByRole("button", { name: "Show CI annotations in the diff" });
    expect(toggle !== null).toBe(offered);
  });
});
