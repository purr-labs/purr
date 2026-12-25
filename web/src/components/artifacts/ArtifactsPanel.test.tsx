// The Artifacts tab's list: commit-aware groups, the states that must not look alike (spec
// §5.8), the filter, and the artifact opened when the tab opens.

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  ARTIFACTS_UNAVAILABLE_CODE,
  ARTIFACT_VERSION_GONE_CODE,
  type ArtifactContentPayload,
  type ArtifactSummary,
  type ArtifactsPayload,
} from "@purr/api-types";

import {
  fixtureRef,
  makeArtifact,
  makeArtifactVersion,
  makeArtifactsPayload,
  makeAuth,
  makeCommit,
  makeSession,
  renderWithData,
  resetUi,
  testRef,
} from "../../test/fixtures.tsx";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { queryClient } from "../../queryClient.ts";
import {
  artifactContentKey,
  artifactsKey,
  authKey,
  diffKey,
  sessionKey,
} from "../../queries/keys.ts";
import { OfflineError } from "../../api.ts";
import { openArtifact, setActivePanelPath, useUi } from "../../store.ts";
import { ArtifactsPanel } from "./ArtifactsPanel.tsx";

const C = "c1f7f3f".padEnd(40, "0");
const HEAD = "aaaaaaa".padEnd(40, "0");
const OLD = "0ef5e5f".padEnd(40, "0");

/** Answers every request with `status` and `body`, as the server's JSON error would. */
const answerWith = (status: number, body: unknown): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      const text = JSON.stringify(body);
      const response = new Response(text, {
        status,
        headers: { "content-type": "application/json" },
      });
      response.json = () => Promise.resolve(JSON.parse(text));
      return Promise.resolve(response);
    }),
  );
};

let client: QueryClient;

/**
 * Renders signed in against `client` (no retries), so a test can refetch what the panel shows;
 * the tab's session holds `commits` (its default one commit when omitted).
 */
const renderPanel = (head?: ArtifactsPayload, commits?: readonly string[]) => {
  client.setQueryData(authKey(), makeAuth());
  return renderWithData(<ArtifactsPanel />, {
    client,
    ...(commits
      ? { session: makeSession({ commits: commits.map((oid) => makeCommit({ oid })) }) }
      : {}),
    ...(head ? { artifacts: { byScope: { head } } } : {}),
  });
};

/** Closes the reader the tab opened on, so the full list shows (spec §5.4: no artifact open). */
const closeReader = async (): Promise<void> => {
  fireEvent.click(await screen.findByRole("button", { name: "Close artifact" }));
  await screen.findByRole("group", { name: "Artifact list" });
};

describe("ArtifactsPanel", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, scope: "head" });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("'No artifacts' only for a complete empty list", async () => {
    const complete = renderPanel(makeArtifactsPayload([]));
    expect(await screen.findByText("No artifacts")).toBeTruthy();
    complete.unmount();
    client.clear();

    const truncated = renderPanel(makeArtifactsPayload([], { truncated: true }));
    expect(await screen.findByText(/Some artifacts couldn't be loaded/)).toBeTruthy();
    expect(screen.queryByText("No artifacts")).toBeNull();
    truncated.unmount();
    client.clear();

    answerWith(400, { error: "upstream exploded" });
    renderPanel();
    expect(await screen.findByText(/Couldn't load artifacts/)).toBeTruthy();
    expect(screen.queryByText("No artifacts")).toBeNull();
  });

  it("unavailable error shows its own copy", async () => {
    answerWith(404, { code: ARTIFACTS_UNAVAILABLE_CODE, error: "not here" });
    renderPanel();
    expect(await screen.findByText("Artifacts aren't available for this repository")).toBeTruthy();
    expect(screen.queryByText("No artifacts")).toBeNull();
    expect(screen.queryByText(/Couldn't load artifacts/)).toBeNull();
  });

  // The bodies below are what `src/responseErrors.ts` (`bodyOf(responseError(...))`) sends.
  it("a forbidden list names GitHub's detail and the token's missing permission", async () => {
    answerWith(403, {
      error: "GitHub refused this request",
      message: "GitHub refused this request",
      code: "forbidden",
      detail: "Resource not accessible by personal access token",
      hint: "pull requests read",
    });
    renderPanel();
    expect(
      await screen.findByText(
        "GitHub refused this request — Resource not accessible by personal access token",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("This token may be missing the “pull requests read” permission."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("No artifacts")).toBeNull();
  });

  it("an sso-required list links to the organization's authorization", async () => {
    const url = "https://github.com/orgs/octo/sso?authorization_request=abc";
    answerWith(403, {
      error: "Authorize purr for octo's single sign-on.",
      message: "Authorize purr for octo's single sign-on.",
      code: "sso-required",
      url,
      org: "octo",
    });
    renderPanel();
    const link = await screen.findByRole("link", {
      name: "Authorize purr for octo's single sign-on.",
    });
    expect(link.getAttribute("href")).toBe(url);
  });

  it("shows 'Loading artifacts…' before the first answer", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<never>(() => {})),
    );
    renderPanel();
    expect(screen.getByText("Loading artifacts…")).toBeTruthy();
  });

  it("keeps the last rows when a refetch fails (offline)", async () => {
    renderPanel(makeArtifactsPayload([makeArtifact({ selected: makeArtifactVersion() })]));
    expect(await screen.findByRole("button", { name: /Report/ })).toBeTruthy();
    // A refresh that failed offline: the query keeps its last answer beside the error.
    await act(async () => {
      client
        .getQueryCache()
        .find({ queryKey: artifactsKey(fixtureRef, "head") })
        ?.setState({ status: "error", error: new OfflineError("GitHub is unreachable") });
      // The cache tells its observers on the next tick.
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.getByRole("button", { name: /Report/ })).toBeTruthy();
    expect(screen.queryByText(/Couldn't load artifacts/)).toBeNull();
  });

  /** The panel on a list answered for the session's head, with failing reads retried at once. */
  const refetchFailing = async () => {
    const row = makeArtifact({
      selected: makeArtifactVersion({ title: "Guide", relation: "this-commit" }),
    });
    // A 500 is retried quickly (`defineQuery`); without the backoff the test needn't wait it out.
    client = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0, staleTime: Infinity, gcTime: Infinity } },
    });
    renderPanel(makeArtifactsPayload([row]));
    const reader = await screen.findByRole("region", { name: "Open artifact" });
    expect(within(reader).getByText("Current commit").closest("[data-stale]")).toBeNull();
    expect(screen.queryByText(/Couldn't refresh the artifacts list/)).toBeNull();
    return { row, reader };
  };
  const failNextRead = (): void => {
    answerWith(500, { error: "upstream exploded" });
    act(() => void client.invalidateQueries({ queryKey: artifactsKey(fixtureRef, "head") }));
  };

  it("after a Refresh whose list read fails, the shown version is stale and says it couldn't be refreshed", async () => {
    const NEW_HEAD = "bbbbbbb".padEnd(40, "0");
    const { row, reader } = await refetchFailing();
    // A Refresh adopts a session at another head and marks the lists stale
    // (`invalidateArtifactLists`); the read fails, and TanStack keeps the old head's answer.
    act(() => {
      client.setQueryData(sessionKey(fixtureRef), makeSession({ head: NEW_HEAD }));
    });
    failNextRead();
    const note = await screen.findByText(/Couldn't refresh the artifacts list/);
    // The old head's "Current commit" is muted with the rest of the shown version, not current.
    expect(within(reader).getByText("Current commit").closest("[data-stale]")).not.toBeNull();
    const content = reader.querySelector("[data-artifact-content]");
    expect(content?.hasAttribute("data-stale")).toBe(true);
    // Muted, but nothing is loading once the read has failed: not busy.
    expect(content?.hasAttribute("aria-busy")).toBe(false);
    const bar = screen.getByRole("group", { name: "Artifact switcher" });
    expect(bar.hasAttribute("aria-busy")).toBe(false);
    expect(within(bar).getByText("1 of 1").closest("[data-stale]")).not.toBeNull();
    fireEvent.click(within(bar).getByRole("button", { name: /^Switch artifact: Guide/ }));
    const pop = await screen.findByRole("dialog", { name: "All artifacts" });
    expect(
      within(pop).getByRole("group", { name: "Artifact list" }).hasAttribute("aria-busy"),
    ).toBe(false);
    fireEvent.keyDown(pop, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "All artifacts" })).toBeNull());

    // Retry reads the list again; the new head's answer clears the mark and the note.
    answerWith(200, makeArtifactsPayload([row], { commit: NEW_HEAD, displayedHead: NEW_HEAD }));
    const notice = note.closest<HTMLElement>("[data-notice]");
    expect(notice).not.toBeNull();
    fireEvent.click(within(notice!).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.queryByText(/Couldn't refresh the artifacts list/)).toBeNull(),
    );
    expect(within(reader).getByText("Current commit").closest("[data-stale]")).toBeNull();
  });

  it("a failed poll at the same head leaves the shown version as it is: not stale, no note", async () => {
    const { reader } = await refetchFailing();
    failNextRead();
    await waitFor(() =>
      expect(
        client.getQueryState(artifactsKey(fixtureRef, "head"))?.fetchFailureCount,
      ).toBeGreaterThan(0),
    );
    await waitFor(() =>
      expect(client.getQueryState(artifactsKey(fixtureRef, "head"))?.status).toBe("error"),
    );
    // The answer is still this session's: correct, so nothing dims (offline has its indicator).
    expect(screen.queryByText(/Couldn't refresh the artifacts list/)).toBeNull();
    expect(within(reader).getByText("Current commit").closest("[data-stale]")).toBeNull();
    expect(reader.querySelector("[data-artifact-content]")?.hasAttribute("data-stale")).toBe(false);
  });

  it("missing row says 'No version for c1f7f3f · last published for 0ef5e5f'", async () => {
    renderPanel(
      makeArtifactsPayload(
        [
          makeArtifact({
            selected: null,
            newest: makeArtifactVersion({ relation: "other-commit", revision: OLD }),
          }),
        ],
        { commit: C, displayedHead: HEAD },
      ),
    );
    await closeReader();
    const group = await screen.findByRole("region", { name: "No version for this commit" });
    expect(
      within(group).getByText("No version for c1f7f3f · last published for 0ef5e5f"),
    ).toBeTruthy();
  });

  it("a row shows its relation pill, format and a bot author", async () => {
    renderPanel(
      makeArtifactsPayload([
        makeArtifact({
          format: "html",
          selected: makeArtifactVersion({
            title: "Bundle size",
            createdBy: { login: "size-bot", isBot: true },
          }),
        }),
      ]),
    );
    await closeReader();
    const row = await screen.findByRole("button", { name: /Bundle size/ });
    expect(within(row).getByText("Current commit")).toBeTruthy();
    expect(within(row).getByText("size-bot")).toBeTruthy();
    expect(within(row).getByText("bot")).toBeTruthy();
    expect(within(row).getByRole("img", { name: "HTML" })).toBeTruthy();
  });

  it("the truncated notice opens the PR's artifacts page on GitHub", async () => {
    const open = vi.fn();
    vi.stubGlobal("open", open);
    renderPanel(
      makeArtifactsPayload([makeArtifact({ selected: makeArtifactVersion() })], {
        truncated: true,
      }),
    );
    await closeReader();
    fireEvent.click(await screen.findByRole("button", { name: "Open on GitHub" }));
    expect(open).toHaveBeenCalledWith(
      "https://github.com/octo/purr/pull/7/artifacts",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("the truncated notice's Open on GitHub uses the text size", async () => {
    renderPanel(
      makeArtifactsPayload([makeArtifact({ selected: makeArtifactVersion() })], {
        truncated: true,
      }),
    );
    await closeReader();
    const button = await screen.findByRole("button", { name: "Open on GitHub" });
    expect(button.getAttribute("data-size")).toBe("sm");
  });

  it("first artifact of the top group opens on tab open", async () => {
    renderPanel(
      makeArtifactsPayload([
        makeArtifact({
          key: "wide",
          number: 1,
          selected: makeArtifactVersion({ title: "PR summary", relation: "pr-wide" }),
        }),
        makeArtifact({
          key: "here",
          number: 2,
          selected: makeArtifactVersion({ title: "Test report", relation: "this-commit" }),
        }),
      ]),
    );
    await screen.findByRole("region", { name: "Open artifact" });
    expect(screen.getByRole("heading", { level: 4, name: "Test report" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch artifact: Test report, 1 of 2" }));
    const pop = await screen.findByRole("dialog", { name: "All artifacts" });
    expect(
      within(pop)
        .getByRole("button", { name: /Test report/ })
        .getAttribute("aria-current"),
    ).toBe("true");

    // Another artifact is another document: the reader is a new one.
    fireEvent.click(within(pop).getByRole("button", { name: /PR summary/ }));
    expect(await screen.findByRole("heading", { level: 4, name: "PR summary" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Open artifact" })).toBeTruthy();
  });

  it("a missing row opens its newest version, as missing evidence", async () => {
    renderPanel(
      makeArtifactsPayload([
        makeArtifact({ selected: null, newest: makeArtifactVersion({ title: "Old log" }) }),
      ]),
    );
    const reader = await screen.findByRole("region", { name: "Open artifact" });
    expect(screen.getByRole("heading", { level: 4, name: "Old log" })).toBeTruthy();
    expect(
      within(reader).getByText("No version for head-sh · last published with no associated commit"),
    ).toBeTruthy();
    expect(within(reader).queryByRole("button", { name: "View latest version" })).toBeNull();
  });

  /** Holds every request open until the test answers it with `list`. */
  const pendingFetch = (): { answer: (list: ArtifactsPayload) => void } => {
    const answers: ((list: ArtifactsPayload) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answers.push((list) => {
              const text = JSON.stringify(list);
              const response = new Response(text, {
                status: 200,
                headers: { "content-type": "application/json" },
              });
              response.json = () => Promise.resolve(JSON.parse(text));
              resolve(response);
            });
          }),
      ),
    );
    return { answer: (list) => answers.splice(0).forEach((reply) => reply(list)) };
  };

  it("while another commit's list stands in, the list is busy and its relations stale", async () => {
    const C2 = "c2c2c2c".padEnd(40, "0");
    const row = makeArtifact({
      selected: makeArtifactVersion({ title: "Guide", relation: "other-commit", revision: OLD }),
    });
    const pending = pendingFetch();
    renderPanel(makeArtifactsPayload([row]), [OLD, C2]);
    // The open artifact folds the list into the switcher's bar, which carries the list's cues.
    const bar = await screen.findByRole("group", { name: "Artifact switcher" });
    expect(bar.getAttribute("aria-busy")).toBeNull();
    expect(document.querySelector("[data-stale]")).toBeNull();

    act(() => useUi.setState({ scope: C2 }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(bar.getAttribute("aria-busy")).toBe("true");
    expect(within(bar).getByText("1 of 1").closest("[data-stale]")).not.toBeNull();
    // The list in the switcher's popover is busy, its relations marked.
    fireEvent.click(within(bar).getByRole("button", { name: /^Switch artifact: Guide/ }));
    const pop = await screen.findByRole("dialog", { name: "All artifacts" });
    const list = within(pop).getByRole("group", { name: "Artifact list" });
    expect(list.getAttribute("aria-busy")).toBe("true");
    const rowButton = within(pop).getByRole("button", { name: /Guide/ });
    expect(within(rowButton).getByText("Outdated").closest("[data-stale]")).not.toBeNull();
    const reader = screen.getByRole("region", { name: "Open artifact" });
    // The card's relation (its commit chip) is muted with the list's words.
    expect(
      within(reader).getByRole("button", { name: "Review commit 0ef5e5f" }).closest("[data-stale]"),
    ).not.toBeNull();

    await act(async () => {
      pending.answer(makeArtifactsPayload([row], { commit: C2, displayedHead: HEAD }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(bar.getAttribute("aria-busy")).toBeNull();
    expect(list.getAttribute("aria-busy")).toBeNull();
    expect(document.querySelector("[data-stale]")).toBeNull();
    expect(within(rowButton).getByText("From 0ef5e5f")).toBeTruthy();
  });

  it("while a cold step's diff is pending (the list not yet read), the list is busy and stale", async () => {
    const C2 = "c2c2c2c".padEnd(40, "0");
    const DIFF_PATH = "src/widget.ts";
    const row = makeArtifact({
      selected: makeArtifactVersion({ title: "Guide", relation: "other-commit", revision: OLD }),
    });
    const pending = pendingFetch();
    act(() => setActivePanelPath(DIFF_PATH));
    renderPanel(makeArtifactsPayload([row]), [OLD, C2]);
    // The open artifact folds the list into the switcher's bar, which carries the list's cues.
    const bar = await screen.findByRole("group", { name: "Artifact switcher" });
    expect(bar.getAttribute("aria-busy")).toBeNull();

    // C2's diff of the shown file, observed (as the diff pane does) and in flight, under the
    // session's snapshot (the fixture session has no id: "unbound", as the panes read it).
    let settle!: () => void;
    const diff = new Promise<unknown>((resolve) => {
      settle = () => resolve({ hunks: [] });
    });
    const observer = new QueryObserver(client, {
      queryKey: diffKey(fixtureRef, "unbound", C2, DIFF_PATH, 3, false),
      queryFn: () => diff,
    });
    const stop = observer.subscribe(() => {});
    onTestFinished(stop);

    act(() => useUi.setState({ scope: C2 }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // The gate holds the list back: nothing read for C2, the last scope's rows standing in, marked.
    const readsForC2 = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => typeof url === "string" && url.includes(`scope=${C2}`));
    expect(readsForC2()).toEqual([]);
    expect(bar.getAttribute("aria-busy")).toBe("true");
    expect(within(bar).getByText("1 of 1").closest("[data-stale]")).not.toBeNull();
    // The list in the switcher's popover is busy, its relations marked.
    fireEvent.click(within(bar).getByRole("button", { name: /^Switch artifact: Guide/ }));
    const pop = await screen.findByRole("dialog", { name: "All artifacts" });
    const list = within(pop).getByRole("group", { name: "Artifact list" });
    expect(list.getAttribute("aria-busy")).toBe("true");
    const rowButton = within(pop).getByRole("button", { name: /Guide/ });
    expect(within(rowButton).getByText("Outdated").closest("[data-stale]")).not.toBeNull();
    const reader = screen.getByRole("region", { name: "Open artifact" });
    // The card's relation (its commit chip) is muted with the list's words.
    expect(
      within(reader).getByRole("button", { name: "Review commit 0ef5e5f" }).closest("[data-stale]"),
    ).not.toBeNull();

    await act(async () => {
      settle();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await waitFor(() => expect(readsForC2()).not.toEqual([]));
    await act(async () => {
      pending.answer(makeArtifactsPayload([row], { commit: C2, displayedHead: HEAD }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(bar.getAttribute("aria-busy")).toBeNull();
    expect(list.getAttribute("aria-busy")).toBeNull();
    expect(document.querySelector("[data-stale]")).toBeNull();
  });

  it("another PR's rows never stand in while its own list loads", async () => {
    pendingFetch();
    renderPanel(
      makeArtifactsPayload([
        makeArtifact({ selected: makeArtifactVersion({ title: "PR A report" }) }),
      ]),
    );
    expect(await screen.findByRole("button", { name: /PR A report/ })).toBeTruthy();

    act(() => useUi.setState({ pr: testRef(8) }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /PR A report/ })).toBeNull());
    expect(screen.queryByRole("region", { name: "Open artifact" })).toBeNull();
  });

  describe("switcher", () => {
    // Number order within a group, groups in their fixed order: This commit (Two, Three), PR-wide
    // (One), No version for this commit (Four).
    const list = makeArtifactsPayload([
      makeArtifact({
        key: "one",
        number: 1,
        selected: makeArtifactVersion({ title: "One", relation: "pr-wide" }),
      }),
      makeArtifact({
        key: "three",
        number: 3,
        format: "html",
        selected: makeArtifactVersion({ title: "Three" }),
      }),
      makeArtifact({ key: "two", number: 2, selected: makeArtifactVersion({ title: "Two" }) }),
      makeArtifact({ key: "four", number: 4, newest: makeArtifactVersion({ title: "Four" }) }),
    ]);
    const ORDER = ["two", "three", "one", "four"];

    const trigger = (name: string | RegExp = /^Switch artifact: /) =>
      screen.findByRole("button", { name });
    const popover = () => screen.findByRole("dialog", { name: "All artifacts" });
    // The open artifact's heading wraps the switcher's trigger, named by the title alone.
    const readerTitle = () => {
      const heading = within(screen.getByRole("group", { name: "Artifact switcher" })).getByRole(
        "heading",
        { level: 4 },
      );
      return document.getElementById(heading.getAttribute("aria-labelledby") ?? "")?.textContent;
    };
    const rowKeys = (root: HTMLElement) =>
      [...root.querySelectorAll("[data-artifact-key]")].map((row) =>
        row.getAttribute("data-artifact-key"),
      );

    it("the bar replaces the list while an artifact is open; Close brings the full list back", async () => {
      renderPanel(list);
      const bar = await screen.findByRole("group", { name: "Artifact switcher" });
      expect(
        within(bar).getByRole("button", { name: "Switch artifact: Two, 1 of 4" }),
      ).toBeTruthy();
      expect(within(bar).getByText("Two")).toBeTruthy();
      expect(within(bar).getByText("1 of 4")).toBeTruthy();
      expect(within(bar).getByRole("img", { name: "Markdown" })).toBeTruthy();
      expect(screen.queryByRole("group", { name: "Artifact list" })).toBeNull();
      expect(document.querySelector("[data-artifact-key]")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Close artifact" }));
      const full = await screen.findByRole("group", { name: "Artifact list" });
      expect(rowKeys(full)).toEqual(ORDER);
      expect(screen.queryByRole("group", { name: "Artifact switcher" })).toBeNull();
      expect(screen.queryByRole("region", { name: "Open artifact" })).toBeNull();
    });

    it("Close ends the bar, outside the reader's scroller: in sight however far it scrolls", async () => {
      renderPanel(list);
      const bar = await screen.findByRole("group", { name: "Artifact switcher" });
      const close = within(bar).getByRole("button", { name: "Close artifact" });
      // The bar's last control, after the steppers.
      const controls = within(bar).getAllByRole("button");
      expect(controls.at(-1)).toBe(close);
      expect(controls.at(-2)).toBe(within(bar).getByRole("button", { name: "Next artifact" }));
      // The reader's scroller (its own overflow) holds the card; Close is not in it, so no
      // scroll of the reader moves it (the old sticky title row is gone).
      const reader = screen.getByRole("region", { name: "Open artifact" });
      expect(reader.className.split(" ")).toContain("ov-y_auto");
      expect(reader.contains(close)).toBe(false);
      expect(within(reader).queryByRole("button", { name: "Close artifact" })).toBeNull();
      expect(screen.getAllByRole("button", { name: "Close artifact" })).toHaveLength(1);
      // Escape on it closes, as anywhere in the reader.
      fireEvent.keyDown(close, { key: "Escape" });
      expect(await screen.findByRole("group", { name: "Artifact list" })).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Open artifact" })).toBeNull();
    });

    it("the title's one heading wraps the trigger, named by the title alone", async () => {
      renderPanel(list);
      const bar = await screen.findByRole("group", { name: "Artifact switcher" });
      const heading = within(bar).getByRole("heading", { level: 4, name: "Two" });
      const button = within(bar).getByRole("button", { name: "Switch artifact: Two, 1 of 4" });
      expect(heading.contains(button)).toBe(true);
      expect(screen.getAllByRole("heading", { level: 4 })).toHaveLength(1);
    });

    it("a narrow panel hides the trigger's count; its name keeps it", async () => {
      renderPanel(list);
      const bar = await screen.findByRole("group", { name: "Artifact switcher" });
      // jsdom has no layout: the classes say it. The bar is the query's container.
      expect(bar.className.split(" ")).toEqual(
        expect.arrayContaining(["cq-t_inline-size", "cq-n_artifact-switcher"]),
      );
      const count = within(bar).getByText("1 of 4");
      expect(count.className.split(" ")).toContain(
        "[@container_artifact-switcher_(max-width:_323px)]:d_none",
      );
      expect(
        within(bar).getByRole("button", { name: "Switch artifact: Two, 1 of 4" }),
      ).toBeTruthy();
    });

    it("View latest version: the title is the newest version's, as the reader shows it", async () => {
      renderPanel(
        makeArtifactsPayload([
          makeArtifact({
            key: "guide",
            selected: makeArtifactVersion({ fingerprint: "SEL", title: "Guide" }),
            newest: makeArtifactVersion({ fingerprint: "NEW", title: "Guide v2" }),
          }),
        ]),
      );
      expect(await screen.findByRole("heading", { level: 4, name: "Guide" })).toBeTruthy();
      fireEvent.click(await screen.findByRole("button", { name: "View latest version" }));
      expect(await screen.findByRole("heading", { level: 4, name: "Guide v2" })).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Switch artifact: Guide v2, 1 of 1" }),
      ).toBeTruthy();
    });

    it("the trigger opens the same list in a popover, mounted only while open", async () => {
      renderPanel(list);
      const button = await trigger();
      // Not in the document at all (a hidden list would still be in the DOM and cost its rows).
      expect(document.querySelector("[data-artifact-key]")).toBeNull();
      fireEvent.click(button);
      const pop = await popover();
      const inPop = within(pop).getByRole("group", { name: "Artifact list" });
      expect(rowKeys(inPop)).toEqual(ORDER);
      expect(within(pop).getByRole("textbox", { name: "Filter artifacts by name" })).toBeTruthy();
      expect(within(pop).getByRole("group", { name: "Format" })).toBeTruthy();
      // The open row shows as current.
      expect(within(pop).getByRole("button", { name: /Two/ }).getAttribute("aria-current")).toBe(
        "true",
      );
      expect(
        within(pop).getByRole("button", { name: /Three/ }).getAttribute("aria-current"),
      ).toBeNull();

      fireEvent.keyDown(within(pop).getByRole("textbox", { name: "Filter artifacts by name" }), {
        key: "Escape",
      });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "All artifacts" })).toBeNull(),
      );
      expect(document.querySelector("[data-artifact-key]")).toBeNull();
      expect(document.querySelector("[data-artifact-list-scroll]")).toBeNull();
    });

    it("picking a row opens that artifact and closes the popover", async () => {
      renderPanel(list);
      fireEvent.click(await trigger());
      fireEvent.click(within(await popover()).getByRole("button", { name: /One/ }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "All artifacts" })).toBeNull(),
      );
      expect(await trigger("Switch artifact: One, 3 of 4")).toBeTruthy();
      expect(readerTitle()).toBe("One");
    });

    it("Escape closes the popover and focus returns to the trigger", async () => {
      renderPanel(list);
      const button = await trigger();
      fireEvent.click(button);
      const input = within(await popover()).getByRole("textbox", {
        name: "Filter artifacts by name",
      });
      input.focus();
      fireEvent.keyDown(input, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "All artifacts" })).toBeNull(),
      );
      await waitFor(() => expect(document.activeElement).toBe(button));
      // The reader stays open: Escape in the popover is the popover's.
      expect(readerTitle()).toBe("Two");
    });

    it("the filter persists across closing and reopening the popover", async () => {
      renderPanel(list);
      fireEvent.click(await trigger());
      fireEvent.change(
        within(await popover()).getByRole("textbox", { name: "Filter artifacts by name" }),
        { target: { value: "thr" } },
      );
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "All artifacts" })).toBeNull(),
      );

      fireEvent.click(await trigger());
      const pop = await popover();
      expect(within(pop).getByRole("textbox", { name: "Filter artifacts by name" })).toHaveProperty(
        "value",
        "thr",
      );
      expect(rowKeys(pop)).toEqual(["three"]);
    });

    it("the truncated notice shows above the bar, without opening the popover", async () => {
      renderPanel(makeArtifactsPayload(list.artifacts, { truncated: true }));
      const bar = await screen.findByRole("group", { name: "Artifact switcher" });
      expect(screen.queryByRole("dialog", { name: "All artifacts" })).toBeNull();
      // Its "n of m" counts an incomplete list: the reader learns that without opening it.
      const notice = screen.getByText(/Some artifacts couldn't be loaded/);
      expect(bar.contains(notice)).toBe(false);
      expect(notice.compareDocumentPosition(bar)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(screen.getByRole("button", { name: "Open on GitHub" })).toBeTruthy();
    });

    /** At an end, a stepper is inert but stays focusable: `aria-disabled`, never `disabled`. */
    const atEnd = (button: HTMLElement): boolean => {
      expect(button.hasAttribute("disabled")).toBe(false);
      return button.getAttribute("aria-disabled") === "true";
    };

    it("‹ › step through the full grouped order, whatever the filter; the ends are inert", async () => {
      renderPanel(list);
      await trigger("Switch artifact: Two, 1 of 4");
      const previous = screen.getByRole("button", { name: "Previous artifact" });
      const next = screen.getByRole("button", { name: "Next artifact" });
      expect(atEnd(previous)).toBe(true);
      expect(atEnd(next)).toBe(false);

      // A filter that leaves only Four does not change what stepping walks.
      fireEvent.click(await trigger());
      fireEvent.change(
        within(await popover()).getByRole("textbox", { name: "Filter artifacts by name" }),
        { target: { value: "four" } },
      );
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "All artifacts" })).toBeNull(),
      );

      fireEvent.click(next);
      expect(await trigger("Switch artifact: Three, 2 of 4")).toBeTruthy();
      expect(readerTitle()).toBe("Three");
      expect(
        within(screen.getByRole("group", { name: "Artifact switcher" })).getByRole("img", {
          name: "HTML",
        }),
      ).toBeTruthy();
      fireEvent.click(next);
      expect(await trigger("Switch artifact: One, 3 of 4")).toBeTruthy();
      fireEvent.click(next);
      expect(await trigger("Switch artifact: Four, 4 of 4")).toBeTruthy();
      expect(readerTitle()).toBe("Four");
      expect(atEnd(next)).toBe(true);
      expect(atEnd(previous)).toBe(false);
      fireEvent.click(previous);
      expect(await trigger("Switch artifact: One, 3 of 4")).toBeTruthy();
    });

    it("focus stays on the stepper that reaches an end, and the end stepper does nothing", async () => {
      renderPanel(list);
      await trigger("Switch artifact: Two, 1 of 4");
      const previous = screen.getByRole("button", { name: "Previous artifact" });
      const next = screen.getByRole("button", { name: "Next artifact" });

      // Step onto the last artifact from the keyboard's point of view: › keeps focus throughout.
      next.focus();
      for (const expected of ["Three, 2 of 4", "One, 3 of 4", "Four, 4 of 4"]) {
        fireEvent.click(next);
        expect(await trigger(`Switch artifact: ${expected}`)).toBeTruthy();
      }
      expect(atEnd(next)).toBe(true);
      expect(document.activeElement).toBe(next);
      // Its name does not change at the end.
      expect(screen.getByRole("button", { name: "Next artifact" })).toBe(next);

      // At the end, › takes no action: same artifact, no request. (A browser turns Enter and
      // Space on a button into this same click.)
      const fetchSpy = vi.fn(() => Promise.reject(new Error("no request expected")));
      vi.stubGlobal("fetch", fetchSpy);
      fireEvent.click(next);
      fireEvent.click(next);
      await act(async () => {});
      expect(screen.getByRole("button", { name: "Switch artifact: Four, 4 of 4" })).toBeTruthy();
      expect(readerTitle()).toBe("Four");
      expect(fetchSpy).not.toHaveBeenCalled();
      vi.unstubAllGlobals();

      // And back to the first: ‹ keeps focus there, and does nothing more.
      previous.focus();
      for (const expected of ["One, 3 of 4", "Three, 2 of 4", "Two, 1 of 4"]) {
        fireEvent.click(previous);
        expect(await trigger(`Switch artifact: ${expected}`)).toBeTruthy();
      }
      expect(atEnd(previous)).toBe(true);
      expect(document.activeElement).toBe(previous);
      expect(screen.getByRole("button", { name: "Previous artifact" })).toBe(previous);
      fireEvent.click(previous);
      await act(async () => {});
      expect(screen.getByRole("button", { name: "Switch artifact: Two, 1 of 4" })).toBeTruthy();
      expect(readerTitle()).toBe("Two");
    });
  });

  describe("opened from a search result", () => {
    /** Version `n`: "Report vN" for commit N, holding "Body N". */
    const version = (n: number, relation: "this-commit" | "other-commit" = "other-commit") =>
      makeArtifactVersion({
        fingerprint: `f${n}`,
        title: `Report v${n}`,
        relation,
        revision: `${n}`.repeat(40),
        updatedAt: `2026-03-0${n}T00:00:00Z`,
      });
    const content = (n: number): ArtifactContentPayload => ({
      key: "art1",
      fingerprint: `f${n}`,
      version: n,
      tooLarge: false,
      format: "markdown",
      body: `Body ${n}`,
    });
    const other = makeArtifact({
      key: "art0",
      number: 0,
      selected: makeArtifactVersion({ fingerprint: "f0", title: "Other" }),
    });
    /** The commit's own version is 1; the newest, which the search read, is `newest`. */
    const report = (newest: number, own = 1): ArtifactSummary =>
      makeArtifact({
        key: "art1",
        selected: version(own, "this-commit"),
        newest: version(newest),
      });
    const listed = (rows: ArtifactSummary[], overrides: Partial<ArtifactsPayload> = {}) =>
      makeArtifactsPayload(rows, { commit: OLD, displayedHead: HEAD, ...overrides });

    /** Every request is refused as `refusals` says, by a part of its URL; others stay open. */
    const refuse = (refusals: Record<string, unknown> = {}): void => {
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL) => {
          const url = input instanceof Request ? input.url : String(input);
          const part = Object.keys(refusals).find((candidate) => url.includes(candidate));
          return part === undefined
            ? new Promise<Response>(() => {})
            : Promise.resolve(
                new Response(JSON.stringify(refusals[part]), {
                  status: 409,
                  headers: { "content-type": "application/json" },
                }),
              );
        }),
      );
    };

    const open = (
      head: ArtifactsPayload,
      { newest, fingerprint = "f2" }: { newest?: ArtifactsPayload; fingerprint?: string } = {},
    ): void => {
      client.setQueryData(authKey(), makeAuth());
      renderWithData(<ArtifactsPanel />, {
        client,
        artifacts: {
          byScope: { head },
          content: [content(1), content(2), content(3)],
          ...(newest ? { newest } : {}),
        },
      });
      act(() => void openArtifact("art1", fingerprint));
    };
    const poll = (list: ArtifactsPayload): void =>
      act(() => void client.setQueryData(artifactsKey(fixtureRef, "head"), list));
    const settle = (): Promise<void> =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    const viewLatest = () => screen.queryByRole("button", { name: "View latest version" });

    it("shows the version that matched, not the commit's own", async () => {
      refuse();
      open(listed([other, report(2)]));
      expect(await screen.findByText("Body 2")).toBeTruthy();
      expect(screen.getByRole("heading", { level: 4, name: "Report v2" })).toBeTruthy();
      expect(viewLatest()).toBeNull();
      expect(useUi.getState().artifactsOpenRequest).toBeNull();
    });

    it("keeps it when a poll brings a newer one, without claiming its old relation", async () => {
      refuse();
      const atHead = { commit: HEAD };
      const judged = { ...report(2), newest: { ...version(2), commitsBehind: 4 } };
      open(listed([judged], atHead));
      expect(await screen.findByText("Body 2")).toBeTruthy();
      expect(screen.getByText("(4 commits behind)")).toBeTruthy();
      poll(listed([report(3)], atHead));
      await settle();
      expect(screen.queryByText(/commits behind/)).toBeNull();
      expect(screen.getByText("Body 2")).toBeTruthy();
      expect(screen.getByRole("heading", { level: 4, name: "Report v2" })).toBeTruthy();
      expect(screen.getByText("2222222")).toBeTruthy();
      fireEvent.click(viewLatest()!);
      expect(await screen.findByText("Body 3")).toBeTruthy();
    });

    it("keeps it on another commit", async () => {
      refuse();
      open(listed([report(2)]));
      expect(await screen.findByText("Body 2")).toBeTruthy();
      client.setQueryData(artifactsKey(fixtureRef, OLD), listed([report(3)]));
      act(() => useUi.setState({ scope: OLD }));
      await settle();
      expect(screen.getByText("Body 2")).toBeTruthy();
    });

    it("shows a version only the searched list still names, by its own title", async () => {
      refuse();
      open(listed([report(3)]), { newest: listed([report(2)]) });
      expect(await screen.findByText("Body 2")).toBeTruthy();
      expect(screen.getByRole("heading", { level: 4, name: "Report v2" })).toBeTruthy();
    });

    it("shows a version no list names, and claims nothing else about it", async () => {
      refuse();
      client.setQueryData(artifactContentKey(fixtureRef, "art1", "f8", null), {
        ...content(8),
        body: "Long line\n".repeat(8000),
      });
      open(listed([report(3, 3)]), { fingerprint: "f8" });
      // Neither its size nor its title is known: the newest version's aren't its own.
      expect(await screen.findByRole("button", { name: "Show all" })).toBeTruthy();
      expect(screen.getByRole("heading", { level: 4 }).textContent).not.toContain("Report v3");
      expect(screen.getByText("Version 8")).toBeTruthy();
      const reader = screen.getByRole("region", { name: "Open artifact" });
      expect(within(reader).queryByText("PR-wide")).toBeNull();
      expect(within(reader).queryByText("Current commit")).toBeNull();
    });

    it("says so when that version has gone, and offers the latest", async () => {
      refuse({ "fingerprint=f9": { code: ARTIFACT_VERSION_GONE_CODE, error: "gone" } });
      open(listed([report(3)]), { fingerprint: "f9" });
      expect(
        await screen.findByText("The version that matched is no longer available"),
      ).toBeTruthy();
      expect(screen.queryByText(/^Body/)).toBeNull();
      // One offer, not the newer version's notice too.
      fireEvent.click(screen.getByRole("button", { name: "View latest version" }));
      expect(await screen.findByText("Body 3")).toBeTruthy();
      expect(screen.queryByText("The version that matched is no longer available")).toBeNull();
    });

    it("follows the commit again once a row is picked", async () => {
      refuse();
      open(listed([other, report(2)]));
      expect(await screen.findByText("Body 2")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /^Switch artifact/ }));
      const all = await screen.findByRole("dialog", { name: "All artifacts" });
      fireEvent.click(within(all).getByRole("button", { name: /Report v1/ }));
      expect(await screen.findByText("Body 1")).toBeTruthy();
      expect(viewLatest()).not.toBeNull();
    });

    it("says a deleted artifact was deleted rather than opening another", async () => {
      refuse();
      open(listed([other]), { newest: listed([report(2)]) });
      // The scope's list, read again since the tab opened, lacks it too.
      await act(async () => {
        answerWith(200, listed([other]));
        await client.refetchQueries({ queryKey: artifactsKey(fixtureRef, "head") });
      });
      expect(await screen.findByText("This artifact was deleted.")).toBeTruthy();
      expect(screen.getByRole("heading", { level: 4, name: "Report v2" })).toBeTruthy();
    });

    it("opens nothing in place of one no list names", async () => {
      refuse();
      open(listed([other]));
      await act(async () => {
        answerWith(200, listed([other]));
        await client.refetchQueries({ queryKey: artifactsKey(fixtureRef, "head") });
      });
      await waitFor(() =>
        expect(useUi.getState().toast?.message).toBe(
          "The version that matched is no longer available",
        ),
      );
      expect(screen.queryByRole("region", { name: "Open artifact" })).toBeNull();
    });
  });

  describe("filter", () => {
    const list = makeArtifactsPayload([
      makeArtifact({
        key: "a",
        number: 1,
        selected: makeArtifactVersion({
          title: "Coverage report",
          createdBy: { login: "alice", isBot: false },
        }),
      }),
      makeArtifact({
        key: "b",
        number: 2,
        format: "html",
        selected: makeArtifactVersion({
          title: "Bundle size",
          createdBy: { login: "size-bot", isBot: true },
        }),
      }),
    ]);

    it("names narrow the rows; none left says 'No artifacts match your search'", async () => {
      renderPanel(list);
      await closeReader();
      const input = await screen.findByRole("textbox", { name: "Filter artifacts by name" });
      fireEvent.change(input, { target: { value: "COVER" } });
      expect(screen.getByRole("button", { name: /Coverage report/ })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Bundle size/ })).toBeNull();
      fireEvent.change(input, { target: { value: "alice" } });
      expect(screen.getByText("No artifacts match your search")).toBeTruthy();
      expect(screen.queryByText("No artifacts")).toBeNull();
    });

    it("format narrows the rows", async () => {
      renderPanel(list);
      await closeReader();
      const formats = await screen.findByRole("group", { name: "Format" });
      fireEvent.click(within(formats).getByRole("radio", { name: "HTML" }));
      expect(screen.queryByRole("button", { name: /Coverage report/ })).toBeNull();
      expect(screen.getByRole("button", { name: /Bundle size/ })).toBeTruthy();
    });

    // Its text in the 22px `xs` icon square overflowed the list sideways (item 5).
    it("the author menu's trigger uses the text size", async () => {
      renderPanel(list);
      await closeReader();
      const trigger = await screen.findByRole("button", { name: "Any author, author filter" });
      expect(trigger.getAttribute("data-size")).toBe("sm");
    });

    it("author narrows the rows", async () => {
      renderPanel(list);
      await closeReader();
      fireEvent.click(await screen.findByRole("button", { name: "Any author, author filter" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "size-bot" }));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: /Coverage report/ })).toBeNull(),
      );
      expect(screen.getByRole("button", { name: /Bundle size/ })).toBeTruthy();
    });

    // WCAG 2.5.3 (label in name): a speech user says what the trigger shows, so the name starts
    // with the visible text; then it says what the control filters (a bare login says nothing).
    it("the author trigger's name is its visible text, then what it filters", async () => {
      renderPanel(list);
      await closeReader();
      const trigger = await screen.findByRole("button", { name: "Any author, author filter" });
      expect(trigger.textContent).toBe("Any author");
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "size-bot" }));
      const picked = await screen.findByRole("button", { name: "size-bot, author filter" });
      expect(picked.textContent).toBe("size-bot");
    });
  });
});
