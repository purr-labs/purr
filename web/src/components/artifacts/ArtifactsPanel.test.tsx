// The Artifacts tab's list: commit-aware groups, the states that must not look alike (spec
// §5.8), the filter, and the artifact opened when the tab opens.

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { ARTIFACTS_UNAVAILABLE_CODE, type ArtifactsPayload } from "@purr/api-types";

import {
  fixtureRef,
  makeArtifact,
  makeArtifactVersion,
  makeArtifactsPayload,
  makeAuth,
  renderWithData,
  resetUi,
  testRef,
} from "../../test/fixtures.tsx";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { queryClient } from "../../queryClient.ts";
import { artifactsKey, authKey, diffKey } from "../../queries/keys.ts";
import { OfflineError } from "../../api.ts";
import { useUi } from "../../store.ts";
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

/** Renders signed in against `client` (no retries), so a test can refetch what the panel shows. */
const renderPanel = (head?: ArtifactsPayload) => {
  client.setQueryData(authKey(), makeAuth());
  return renderWithData(<ArtifactsPanel />, {
    client,
    ...(head ? { artifacts: { byScope: { head } } } : {}),
  });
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
    const reader = await screen.findByRole("region", { name: "Open artifact" });
    expect(within(reader).getByText("Test report")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Test report/ }).getAttribute("aria-current")).toBe(
      "true",
    );

    // Another artifact is another document: the reader is a new one.
    fireEvent.click(screen.getByRole("button", { name: /PR summary/ }));
    expect(
      within(screen.getByRole("region", { name: "Open artifact" })).getByText("PR summary"),
    ).toBeTruthy();
  });

  it("a missing row opens its newest version, as missing evidence", async () => {
    renderPanel(
      makeArtifactsPayload([
        makeArtifact({ selected: null, newest: makeArtifactVersion({ title: "Old log" }) }),
      ]),
    );
    const reader = await screen.findByRole("region", { name: "Open artifact" });
    expect(within(reader).getByRole("heading", { name: "Old log" })).toBeTruthy();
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
    renderPanel(makeArtifactsPayload([row]));
    const list = await screen.findByRole("group", { name: "Artifact list" });
    expect(list.getAttribute("aria-busy")).toBeNull();
    expect(document.querySelector("[data-stale]")).toBeNull();

    act(() => useUi.setState({ scope: C2 }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(list.getAttribute("aria-busy")).toBe("true");
    const rowButton = screen.getByRole("button", { name: /Guide/ });
    expect(within(rowButton).getByText("Outdated").closest("[data-stale]")).not.toBeNull();
    const reader = screen.getByRole("region", { name: "Open artifact" });
    expect(
      within(reader)
        .getByText(/Generated on 0ef5e5f/)
        .closest("[data-stale]"),
    ).not.toBeNull();

    await act(async () => {
      pending.answer(makeArtifactsPayload([row], { commit: C2, displayedHead: HEAD }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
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
    act(() => useUi.setState({ path: DIFF_PATH }));
    renderPanel(makeArtifactsPayload([row]));
    const list = await screen.findByRole("group", { name: "Artifact list" });
    expect(list.getAttribute("aria-busy")).toBeNull();

    // C2's diff of the shown file, observed (as the diff pane does) and in flight.
    let settle!: () => void;
    const diff = new Promise<unknown>((resolve) => {
      settle = () => resolve({ hunks: [] });
    });
    const observer = new QueryObserver(client, {
      queryKey: diffKey(fixtureRef, "s1", C2, DIFF_PATH, 3, false),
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
    expect(list.getAttribute("aria-busy")).toBe("true");
    const rowButton = screen.getByRole("button", { name: /Guide/ });
    expect(within(rowButton).getByText("Outdated").closest("[data-stale]")).not.toBeNull();
    const reader = screen.getByRole("region", { name: "Open artifact" });
    expect(
      within(reader)
        .getByText(/Generated on 0ef5e5f/)
        .closest("[data-stale]"),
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
      const formats = await screen.findByRole("group", { name: "Format" });
      fireEvent.click(within(formats).getByRole("radio", { name: "HTML" }));
      expect(screen.queryByRole("button", { name: /Coverage report/ })).toBeNull();
      expect(screen.getByRole("button", { name: /Bundle size/ })).toBeTruthy();
    });

    // Its text in the 22px `xs` icon square overflowed the list sideways (item 5).
    it("the author menu's trigger uses the text size", async () => {
      renderPanel(list);
      const trigger = await screen.findByRole("button", { name: "Any author, author filter" });
      expect(trigger.getAttribute("data-size")).toBe("sm");
    });

    it("author narrows the rows", async () => {
      renderPanel(list);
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
      const trigger = await screen.findByRole("button", { name: "Any author, author filter" });
      expect(trigger.textContent).toBe("Any author");
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "size-bot" }));
      const picked = await screen.findByRole("button", { name: "size-bot, author filter" });
      expect(picked.textContent).toBe("size-bot");
    });
  });
});
