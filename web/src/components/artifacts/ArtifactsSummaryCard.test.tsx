// The Conversation pane's Artifacts card: which artifacts it lists, when it hides, and how a row
// hands the Artifacts tab the artifact to open (consumed once by the panel).

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import type { ArtifactSummary, ArtifactsPayload } from "@purr/api-types";

import {
  capabilitiesWithout,
  fixtureRef,
  makeArtifact,
  makeArtifactVersion,
  makeArtifactsPayload,
  makeAuth,
  makeSession,
  renderWithData,
  resetUi,
  testRef,
} from "../../test/fixtures.tsx";
import { queryClient } from "../../queryClient.ts";
import { authKey } from "../../queries/keys.ts";
import { openArtifact, setInspectorTab, useUi } from "../../store.ts";
import { ConversationPane } from "../ConversationPane.tsx";
import { ArtifactsPanel } from "./ArtifactsPanel.tsx";
import { ArtifactsSummaryCard } from "./ArtifactsSummaryCard.tsx";

const art = (key: string, title: string, updatedAt: string | null): ArtifactSummary =>
  makeArtifact({
    key,
    number: Number(key.slice(1)),
    selected: makeArtifactVersion({ title, updatedAt }),
    newest: makeArtifactVersion({
      title,
      updatedAt,
      createdBy: { login: "guide-bot", isBot: true },
    }),
  });

const FOUR = makeArtifactsPayload([
  art("a1", "Oldest", "2026-03-01T00:00:00Z"),
  art("a2", "Never updated", null),
  art("a3", "Newest", "2026-03-04T00:00:00Z"),
  art("a4", "Middle", "2026-03-03T00:00:00Z"),
]);

let client: QueryClient;

const renderCard = (newest: ArtifactsPayload | undefined, session = makeSession()) => {
  client.setQueryData(authKey(), makeAuth());
  return renderWithData(<ArtifactsSummaryCard />, {
    client,
    session,
    ...(newest ? { artifacts: { newest } } : {}),
  });
};

/** A fetch input's URL. */
const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** The card, and the Artifacts panel once the Inspector is on that tab (as `Inspector` mounts it). */
const CardAndTab = () => {
  const tab = useUi((state) => state.inspector.tab);
  return (
    <>
      <ArtifactsSummaryCard />
      {tab === "artifacts" && <ArtifactsPanel />}
    </>
  );
};

const renderBoth = (list: ArtifactsPayload) => {
  client.setQueryData(authKey(), makeAuth());
  return renderWithData(<CardAndTab />, {
    client,
    artifacts: { newest: list, byScope: { head: list } },
  });
};

describe("ArtifactsSummaryCard", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, scope: "head" });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    // Content reads never answer: the reader's header is what these tests look at.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("shows the three latest-updated artifacts, newest first", () => {
    renderCard(FOUR);
    const card = screen.getByRole("region", { name: "Artifacts" });
    const titles = within(card)
      .getAllByRole("button", { name: /Newest|Middle|Oldest|Never updated/ })
      .map((row) => row.textContent ?? "");
    expect(titles).toHaveLength(3);
    expect(titles[0]).toContain("Newest");
    expect(titles[1]).toContain("Middle");
    expect(titles[2]).toContain("Oldest");
    expect(within(card).queryByText("Never updated")).toBeNull();
    // Format icon, relation pill and the byline, as the reader words it.
    expect(within(card).getAllByRole("img", { name: "Markdown" })).toHaveLength(3);
    expect(within(card).getAllByText("Current commit")).toHaveLength(3);
    expect(within(card).getAllByText(/Added by guide-bot/)[0]?.textContent).toMatch(
      /^Added by guide-bot bot, updated /,
    );
  });

  it("puts an artifact with no update time after every dated one", () => {
    renderCard(makeArtifactsPayload([FOUR.artifacts[1]!, FOUR.artifacts[0]!]));
    const rows = screen.getAllByRole("button", { name: /Oldest|Never updated/ });
    expect(rows[0]?.textContent).toContain("Oldest");
    expect(rows[1]?.textContent).toContain("Never updated");
  });

  it("hides and shows its rows", () => {
    renderCard(FOUR);
    fireEvent.click(screen.getByRole("button", { name: "hide" }));
    expect(screen.queryByText("Newest")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "show" }));
    expect(screen.getByText("Newest")).toBeTruthy();
  });

  it("without the capability, discovery is never asked (spec §5.3: derived on the client)", async () => {
    const reads = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => typeof url === "string" && url.includes("/artifacts"));
    const off = renderCard(
      undefined,
      makeSession({ capabilities: capabilitiesWithout("artifacts") }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(reads()).toEqual([]);
    off.unmount();

    // The same render with the capability asks: the gate is the capability, not something else.
    client.clear();
    renderCard(undefined);
    await waitFor(() => expect(reads()).not.toEqual([]));
  });

  it("hidden with zero artifacts, on error, and without the capability", async () => {
    const empty = renderCard(makeArtifactsPayload([]));
    expect(screen.queryByRole("region", { name: "Artifacts" })).toBeNull();
    empty.unmount();

    client.clear();
    const off = renderCard(FOUR, makeSession({ capabilities: capabilitiesWithout("artifacts") }));
    expect(screen.queryByRole("region", { name: "Artifacts" })).toBeNull();
    off.unmount();

    client.clear();
    const failing = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "boom" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    vi.stubGlobal("fetch", failing);
    renderCard(undefined);
    await waitFor(() => expect(failing).toHaveBeenCalled());
    expect(screen.queryByRole("region", { name: "Artifacts" })).toBeNull();
  });

  it("its text buttons use the text size", () => {
    renderCard(FOUR);
    for (const name of ["hide", "View all artifacts"])
      expect(screen.getByRole("button", { name }).getAttribute("data-size")).toBe("sm");
  });

  it("View all artifacts opens the tab", () => {
    useUi.setState({ inspector: { open: true, tab: "convo" } });
    renderCard(FOUR);
    fireEvent.click(screen.getByRole("button", { name: "View all artifacts" }));
    expect(useUi.getState().inspector.tab).toBe("artifacts");
    expect(useUi.getState().artifactsOpenRequest).toBeNull();
  });

  it("a row opens that artifact in the tab (tab not yet mounted)", async () => {
    renderBoth(FOUR);
    // Every content query the cache ever holds, even a transient one: the tab's default artifact
    // (Oldest, a1) must never start a read while the card's pick is pending.
    const contentKeys: string[] = [];
    const stop = client.getQueryCache().subscribe((event) => {
      const key = JSON.stringify(event.query.queryKey);
      if (event.type === "added" && key.includes('"content"')) contentKeys.push(key);
    });
    onTestFinished(stop);
    fireEvent.click(screen.getByRole("button", { name: /Middle/ }));
    const reader = await screen.findByRole("heading", { level: 4, name: "Middle" });
    expect(reader).toBeTruthy();
    expect(useUi.getState().inspector.tab).toBe("artifacts");
    await waitFor(() => expect(useUi.getState().artifactsOpenRequest).toBeNull());
    // Not the tab's default (the first of the top group).
    expect(screen.queryByRole("heading", { level: 4, name: "Oldest" })).toBeNull();
    expect(contentKeys.filter((key) => key.includes('"a1"'))).toEqual([]);
    expect(contentKeys.some((key) => key.includes('"a4"'))).toBe(true);
  });

  it("a request made on another PR is ignored and cleared by this PR's panel", async () => {
    // Asked on PR B, whose list never answered; the user is now on the fixture PR.
    useUi.setState({ pr: testRef(9) });
    openArtifact("a4");
    expect(useUi.getState().artifactsOpenRequest?.locator).toBe("L9");
    useUi.setState({ pr: fixtureRef });
    renderBoth(FOUR);
    expect(await screen.findByRole("heading", { level: 4, name: "Oldest" })).toBeTruthy();
    await waitFor(() => expect(useUi.getState().artifactsOpenRequest).toBeNull());
    expect(screen.queryByRole("heading", { level: 4, name: "Middle" })).toBeNull();
  });

  it("a second row click with the tab already mounted opens that one", async () => {
    setInspectorTab("artifacts");
    renderBoth(FOUR);
    expect(await screen.findByRole("heading", { level: 4, name: "Oldest" })).toBeTruthy();
    // The card comes first in the document, the panel after it.
    fireEvent.click(screen.getAllByRole("button", { name: /Middle/ })[0]!);
    expect(await screen.findByRole("heading", { level: 4, name: "Middle" })).toBeTruthy();
    await waitFor(() => expect(useUi.getState().artifactsOpenRequest).toBeNull());
    fireEvent.click(screen.getAllByRole("button", { name: /Newest/ })[0]!);
    expect(await screen.findByRole("heading", { level: 4, name: "Newest" })).toBeTruthy();
    await waitFor(() => expect(useUi.getState().artifactsOpenRequest).toBeNull());
  });

  it("a card row discovery found after the scope list was cached waits for that list's refetch", async () => {
    // The scope list was read on an earlier visit to the tab; discovery has since found a5.
    const fresh = art("a5", "Fresh report", "2026-03-05T00:00:00Z");
    const five = makeArtifactsPayload([...FOUR.artifacts, fresh]);
    client.setQueryData(authKey(), makeAuth());
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) =>
        urlOf(input).includes("/artifacts?scope=")
          ? new Promise<Response>((resolve) => (answer = resolve))
          : new Promise<Response>(() => {}),
      ),
    );
    renderWithData(<CardAndTab />, {
      client,
      artifacts: { newest: five, byScope: { head: FOUR } },
    });
    fireEvent.click(screen.getByRole("button", { name: /Fresh report/ }));
    // The tab refetches its cached list on mount: the request waits for it, and nothing opens.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(useUi.getState().artifactsOpenRequest?.key).toBe("a5");
    expect(screen.queryByRole("heading", { level: 4, name: "Oldest" })).toBeNull();
    const text = JSON.stringify(five);
    const response = new Response(text, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    response.json = () => Promise.resolve(JSON.parse(text));
    await act(async () => answer(response));
    expect(await screen.findByRole("heading", { level: 4, name: "Fresh report" })).toBeTruthy();
    await waitFor(() => expect(useUi.getState().artifactsOpenRequest).toBeNull());
    expect(screen.queryByRole("heading", { level: 4, name: "Oldest" })).toBeNull();
  });

  /**
   * Discovery has found a5 since the scope list (FOUR) was cached; the tab's refetch of that list is
   * held until `answer` is called with the list that holds a5.
   */
  const renderWithHeldRefetch = (cached: ArtifactsPayload = FOUR) => {
    const fresh = art("a5", "Fresh report", "2026-03-05T00:00:00Z");
    const five = makeArtifactsPayload([...cached.artifacts, fresh]);
    client.setQueryData(authKey(), makeAuth());
    let release: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) =>
        urlOf(input).includes("/artifacts?scope=")
          ? new Promise<Response>((resolve) => (release = resolve))
          : new Promise<Response>(() => {}),
      ),
    );
    renderWithData(<CardAndTab />, {
      client,
      artifacts: { newest: five, byScope: { head: cached } },
    });
    const answer = async () => {
      const text = JSON.stringify(five);
      const response = new Response(text, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      response.json = () => Promise.resolve(JSON.parse(text));
      await act(async () => release(response));
      // Let the answer land and any effect it triggers run.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };
    return { answer };
  };

  it("a manual pick while a card row's request waits for the refetch consumes the request", async () => {
    const { answer } = renderWithHeldRefetch();
    fireEvent.click(screen.getByRole("button", { name: /Fresh report/ }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(useUi.getState().artifactsOpenRequest?.key).toBe("a5");
    // The cached list stays interactive: the user picks Middle from it (the panel's row comes after
    // the card's).
    const middle = screen.getAllByRole("button", { name: /Middle/ });
    fireEvent.click(middle[middle.length - 1]!);
    expect(await screen.findByRole("heading", { level: 4, name: "Middle" })).toBeTruthy();
    await answer();
    expect(screen.getByRole("heading", { level: 4, name: "Middle" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 4, name: "Fresh report" })).toBeNull();
    expect(useUi.getState().artifactsOpenRequest).toBeNull();
  });

  it("closing the reader while a card row's request waits for the refetch consumes the request", async () => {
    // The tab is open on its default while its mount refetch is held.
    setInspectorTab("artifacts");
    const { answer } = renderWithHeldRefetch();
    expect(await screen.findByRole("heading", { level: 4, name: "Oldest" })).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: /Fresh report/ })[0]!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(useUi.getState().artifactsOpenRequest?.key).toBe("a5");
    fireEvent.click(screen.getByRole("button", { name: "Close artifact" }));
    expect(screen.queryByRole("heading", { level: 4, name: "Oldest" })).toBeNull();
    await answer();
    expect(screen.queryByRole("heading", { level: 4, name: "Fresh report" })).toBeNull();
    expect(screen.queryByRole("heading", { level: 4 })).toBeNull();
    expect(useUi.getState().artifactsOpenRequest).toBeNull();
  });

  it("View latest version while a card row's request waits for the refetch consumes the request", async () => {
    // The tab is open on its default, Oldest, whose newest version is newer than the selected one.
    const withNewer = makeArtifactsPayload([
      makeArtifact({
        key: "a1",
        number: 1,
        selected: makeArtifactVersion({
          fingerprint: "SEL",
          title: "Oldest",
          updatedAt: "2026-03-01T00:00:00Z",
        }),
        newest: makeArtifactVersion({
          fingerprint: "NEW",
          title: "Oldest v2",
          updatedAt: "2026-03-01T00:00:00Z",
        }),
      }),
      ...FOUR.artifacts.slice(1),
    ]);
    setInspectorTab("artifacts");
    const { answer } = renderWithHeldRefetch(withNewer);
    expect(await screen.findByRole("heading", { level: 4, name: "Oldest" })).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: /Fresh report/ })[0]!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(useUi.getState().artifactsOpenRequest?.key).toBe("a5");
    fireEvent.click(screen.getByRole("button", { name: "View latest version" }));
    expect(await screen.findByRole("heading", { level: 4, name: "Oldest v2" })).toBeTruthy();
    await answer();
    expect(screen.getByRole("heading", { level: 4, name: "Oldest v2" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 4, name: "Fresh report" })).toBeNull();
    expect(useUi.getState().artifactsOpenRequest).toBeNull();
  });

  it("a key missing from the scope's list, read again since the tab mounted, is cleared without opening anything", async () => {
    // The tab reads its list again as it mounts; that answer lacks the key too.
    const text = JSON.stringify(FOUR);
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        if (!urlOf(input).includes("/artifacts?scope=")) return new Promise<Response>(() => {});
        const response = new Response(text, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
        response.json = () => Promise.resolve(JSON.parse(text));
        return Promise.resolve(response);
      }),
    );
    renderBoth(FOUR);
    useUi.setState({ artifactsOpenRequest: { locator: fixtureRef.locator, key: "gone" } });
    setInspectorTab("artifacts");
    await waitFor(() => expect(useUi.getState().artifactsOpenRequest).toBeNull());
    // The tab's own default.
    expect(await screen.findByRole("heading", { level: 4, name: "Oldest" })).toBeTruthy();
  });

  it("waits for the new scope's own list before consuming the key", async () => {
    setInspectorTab("artifacts");
    renderBoth(FOUR);
    expect(await screen.findByRole("heading", { level: 4, name: "Oldest" })).toBeTruthy();
    // The next scope's list is still loading: the last scope's answer stands in as placeholder.
    const other = makeArtifactsPayload(
      [art("a4", "Middle, as the new scope names it", "2026-03-03T00:00:00Z")],
      { commit: "c2" },
    );
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    );
    act(() =>
      useUi.setState({
        scope: "c2",
        artifactsOpenRequest: { locator: fixtureRef.locator, key: "a4" },
      }),
    );
    await screen.findByRole("group", { name: "Artifact switcher", busy: true });
    expect(useUi.getState().artifactsOpenRequest?.key).toBe("a4");
    expect(screen.queryByRole("heading", { level: 4, name: "Middle" })).toBeNull();
    const text = JSON.stringify(other);
    const response = new Response(text, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    response.json = () => Promise.resolve(JSON.parse(text));
    await act(async () => answer(response));
    expect(
      await screen.findByRole("heading", { level: 4, name: "Middle, as the new scope names it" }),
    ).toBeTruthy();
    await waitFor(() => expect(useUi.getState().artifactsOpenRequest).toBeNull());
  });

  it("a list that fails to load clears the key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "boom" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
        ),
      ),
    );
    client.setQueryData(authKey(), makeAuth());
    renderWithData(<ArtifactsPanel />, { client });
    useUi.setState({ artifactsOpenRequest: { locator: fixtureRef.locator, key: "a1" } });
    await waitFor(() => expect(useUi.getState().artifactsOpenRequest).toBeNull());
  });

  it("sits in the Conversation pane, after the description and before the timeline rule", () => {
    client.setQueryData(authKey(), makeAuth());
    renderWithData(<ConversationPane />, { client, artifacts: { newest: FOUR } });
    const overview = document.querySelector("[data-overview]");
    const card = screen.getByRole("region", { name: "Artifacts" });
    expect(overview?.contains(card)).toBe(true);
    expect(overview?.querySelector("hr")?.compareDocumentPosition(card)).toBe(
      Node.DOCUMENT_POSITION_PRECEDING,
    );
  });
});
