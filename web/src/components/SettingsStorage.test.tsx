// The rows of Settings → Storage and its cleanup, for the clones of several servers: each request
// names a clone by its id and a row's server as the server sent them.

import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GcResult, StoragePayload, StorageRepoStatus } from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { resetUi } from "../test/fixtures.tsx";
import { authOn, OTHER_HOST as GHE, readyHost, seedHosts, TEST_HOST } from "../test/hosts.ts";
import { SettingsStorage } from "./SettingsStorage.tsx";

const row = (id: string, over: Partial<StorageRepoStatus> = {}): StorageRepoStatus => ({
  id,
  host: TEST_HOST,
  canDownload: true,
  repo: "octo/smoke",
  bytes: 1024,
  lastUsedAt: null,
  protected: false,
  evictable: "idle",
  history: "shallow",
  deepenPercent: null,
  ...over,
});

const payloadOf = (repos: StorageRepoStatus[]): StoragePayload => ({
  cacheDir: "/cache",
  stateDir: "/state",
  repos,
  totalBytes: 1024,
  state: { files: 0, bytes: 0, outboxFiles: 0 },
  policy: { idleDays: 30, maxBytes: 0, history: "after-open" },
  lastRun: null,
  lastSweepAt: null,
});

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

/** Shows the section over `answers`, by path; what is asked for is added to the result. */
const show = (answers: Record<string, () => { status?: number; body: unknown }>): Sent[] => {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      sent.push({ method: init?.method ?? "GET", path, body });
      const { status = 200, body: answer } = answers[path]?.() ?? { body: {} };
      return Promise.resolve(new Response(JSON.stringify(answer), { status }));
    }),
  );
  render(
    <QueryClientProvider client={queryClient}>
      <SettingsStorage />
    </QueryClientProvider>,
  );
  return sent;
};

const posts = (sent: Sent[]): Sent[] => sent.filter(({ method }) => method === "POST");
const reads = (sent: Sent[]): number => sent.filter(({ path }) => path === "/api/storage").length;

beforeEach(() => {
  queryClient.clear();
  resetUi({ booted: true });
  seedHosts(readyHost(authOn(TEST_HOST, "octocat")), readyHost(authOn(GHE, "mona")));
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("a clone's row", () => {
  it("downloads, retries and stops that clone, on its own server", async () => {
    const repo = `${GHE}/octo/smoke`;
    const sent = show({
      "/api/storage": () => ({
        body: payloadOf([
          row("dotcom"),
          row("ghe-1", { host: GHE, repo }),
          row("ghe/2", { host: GHE, repo: `${GHE}/octo/failed`, history: "failed" }),
          row("ghe-3", { host: GHE, repo: `${GHE}/octo/running`, history: "deepening" }),
        ]),
      }),
    });
    for (const name of [
      `Download full history for ${repo}`,
      `Retry history download for ${GHE}/octo/failed`,
      `Stop history download for ${GHE}/octo/running`,
    ]) {
      const button = await screen.findByRole("button", { name, hidden: true });
      fireEvent.click(button);
      await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    }
    expect(posts(sent).map(({ path }) => path)).toEqual([
      `/api/hosts/${GHE}/storage/clones/ghe-1/deepen`,
      `/api/hosts/${GHE}/storage/clones/ghe%2F2/deepen`,
      `/api/hosts/${GHE}/storage/clones/ghe-3/cancel`,
    ]);
  });

  it("offers no download the server says it can't make", async () => {
    show({
      "/api/storage": () => ({
        body: payloadOf([
          row("a", { host: "gone.example", repo: "gone.example/o/a", canDownload: false }),
          row("b", {
            host: "gone.example",
            repo: "gone.example/o/b",
            canDownload: false,
            history: "failed",
          }),
        ]),
      }),
    });
    expect(await screen.findByText("gone.example/o/a")).toBeTruthy();
    expect(screen.getByText("PR commits only")).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: /history/i, hidden: true })).toEqual([]);
  });

  it("is listed anew when its clone is no longer there", async () => {
    let listed = [row("old"), row("other", { repo: "octo/other" })];
    const sent = show({
      "/api/storage": () => ({ body: payloadOf(listed) }),
      [`/api/hosts/${TEST_HOST}/storage/clones/old/deepen`]: () => ({
        status: 404,
        body: { error: "that clone is no longer in storage", code: "clone_missing" },
      }),
    });
    const button = await screen.findByRole("button", {
      name: "Download full history for octo/smoke",
      hidden: true,
    });
    listed = listed.slice(1);
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByText("octo/smoke")).toBeNull());
    expect(screen.getByText("octo/other")).toBeTruthy();
    expect(reads(sent)).toBe(2);
    expect(useUi.getState().toast?.message).toMatch(/Couldn't start the download/);
  });

  it("two clones of one name are told apart by the places the server sent", async () => {
    const warned = vi.spyOn(console, "error").mockImplementation(() => {});
    const [usual, separate] = ["repos/octo/smoke", "_clones/github.com/octo/smoke"];
    show({
      "/api/storage": () => ({
        body: payloadOf([
          row("a", { place: usual }),
          row("b", { place: separate, history: "failed" }),
          row("c", { place: "repos/octo/c", history: "deepening" }),
        ]),
      }),
    });
    const list = await screen.findByRole("list");
    expect(within(list).getAllByText("octo/smoke")).toHaveLength(3);
    for (const place of [usual, separate]) {
      // Clipped when there is no room, so the whole of it is in its title.
      expect(within(list).getByText(place).title).toBe(place);
    }
    expect(
      within(list)
        .getAllByRole("button", { hidden: true })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      `Download full history for octo/smoke in ${usual}`,
      `Retry history download for octo/smoke in ${separate}`,
      "Stop history download for octo/smoke in repos/octo/c",
    ]);
    expect(warned).not.toHaveBeenCalled();
    warned.mockRestore();
  });

  it("works nothing out about a name that another row has", async () => {
    show({ "/api/storage": () => ({ body: payloadOf([row("a"), row("b")]) }) });
    const list = await screen.findByRole("list");
    const cards = within(list).getAllByRole("listitem");
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.querySelector("[title]")).toBeNull();
      expect(card.children).toHaveLength(2);
      expect(
        within(card).getByRole("button", {
          name: "Download full history for octo/smoke",
          hidden: true,
        }),
      ).toBeTruthy();
    }
  });

  it("says what a download does only where one is offered or under way", async () => {
    const says = async (over: Partial<StorageRepoStatus>): Promise<boolean> => {
      show({ "/api/storage": () => ({ body: payloadOf([row("a", over)]) }) });
      await screen.findByRole("listitem");
      const said = screen.queryByText(/This downloads additional history/) !== null;
      // A row that has nothing more to say has nothing to open.
      expect(document.querySelector("details") !== null).toBe(said);
      cleanup();
      queryClient.clear();
      seedHosts(readyHost(authOn(TEST_HOST, "octocat")), readyHost(authOn(GHE, "mona")));
      return said;
    };
    const states = ["shallow", "large", "failed", "deepening", "full"] as const;
    for (const history of states) {
      expect(await says({ history }), history).toBe(true);
      expect(await says({ history, canDownload: false }), `${history}, not served`).toBe(
        history === "deepening",
      );
    }
  });
});

describe("Clean up now", () => {
  it("removes the clones it named, by their ids", async () => {
    const plan: GcResult = {
      dryRun: true,
      evicted: [
        {
          id: "b",
          repo: "octo/smoke",
          place: "_clones/github.com/octo/smoke",
          bytes: 1024,
          reason: "idle",
        },
        { id: "c", repo: `${GHE}/octo/smoke`, bytes: 1024, reason: "idle" },
      ],
      kept: [{ id: "a", repo: "octo/smoke", bytes: 1024, reason: "grace" }],
      failed: [],
      freedBytes: 2048,
    };
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const sent = show({
      "/api/storage": () => ({ body: payloadOf([row("a"), row("b")]) }),
      "/api/storage/cleanup": () => ({ body: plan }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Clean up now" }));
    await waitFor(() => expect(reads(sent)).toBe(2));
    expect(posts(sent)).toEqual([
      { method: "POST", path: "/api/storage/cleanup", body: { dryRun: true } },
      { method: "POST", path: "/api/storage/cleanup", body: { dryRun: false, ids: ["b", "c"] } },
    ]);
    expect(confirm).toHaveBeenCalledWith(
      `Would remove octo/smoke in _clones/github.com/octo/smoke (1.0 KB), ${GHE}/octo/smoke (1.0 KB) — freeing 2.0 KB. Remove?`,
    );
  });
});
