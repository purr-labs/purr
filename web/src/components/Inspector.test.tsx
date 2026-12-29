import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReviewPayload } from "@purr/api-types";

import {
  emptyReview,
  fixtureRef,
  makeArtifact,
  makeArtifactVersion,
  makeArtifactsPayload,
  makeAuth,
  makeConversationComment,
  makeMergeBox,
  makeNote,
  makeNotes,
  makeReview,
  makeSession,
  makeThread,
  renderWithData,
  resetUi,
  seedSession,
  testRef,
} from "../test/fixtures.tsx";
import { AiReadyContext } from "../queries/ai.ts";
import { artifactsKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { launchKey, recentPrsKey, reviewKey, sessionKey } from "../queries.ts";
import { loadUiState, readGlobal, readPr, resetUiState } from "../lib/uiState.ts";
import { openPr } from "../actions.ts";
import { setInspectorTab, useUi } from "../store.ts";
import { Inspector } from "./Inspector.tsx";
import { App } from "../App.tsx";
import { seedAuth, launchAnswer, opens } from "../test/hosts.ts";
import { heldRecents } from "../test/lists.ts";

describe("Inspector", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("renders 3 icon tabs for Conversation (d), Inbox (i), and Notes with badges", () => {
    const review = makeReview({
      conversation: [
        makeConversationComment({ id: "c1", body: "Hello" }),
        makeConversationComment({ id: "c2", body: "World" }),
      ],
      threads: [
        makeThread({ id: "t1", isResolved: false }),
        makeThread({ id: "t2", isResolved: true }),
      ],
    });
    const notes = makeNotes([
      makeNote({ id: "n1", name: "note 1" }),
      makeNote({ id: "n2", name: "note 2" }),
      makeNote({ id: "n3", name: "note 3" }),
    ]);

    renderWithData(<Inspector width={320} />, { review, notes });

    const convoTab = screen.getByRole("tab", { name: /Conversation, 2 comments/ });
    const inboxTab = screen.getByRole("tab", { name: /Review inbox, 1 unresolved/ });
    const notesTab = screen.getByRole("tab", { name: /Notes, 3 notes/ });

    expect(convoTab).toBeTruthy();
    expect(inboxTab).toBeTruthy();
    expect(notesTab).toBeTruthy();

    expect(convoTab.textContent).toContain("2");
    expect(inboxTab.textContent).toContain("1");
    expect(notesTab.textContent).toContain("3");
  });

  it("has an Ask AI tab once AI is set up, not even one it was left on before", () => {
    const tab = () => screen.queryByRole("tab", { name: "Ask AI" });
    const { unmount } = renderWithData(<Inspector width={320} />);
    expect(tab()).toBeNull();
    act(() => setInspectorTab("ask"));
    expect(tab()).toBeNull();
    const conversation = screen.getByRole("tab", { name: /^Conversation/ });
    expect(conversation.getAttribute("aria-selected")).toBe("true");
    act(() => setInspectorTab("convo"));
    unmount();
    renderWithData(
      <AiReadyContext value={true}>
        <Inspector width={320} />
      </AiReadyContext>,
    );
    fireEvent.click(tab()!);
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "ask" });
  });

  it("shows no merge box for a change whose session does not offer merging", () => {
    const session = makeSession();
    const { container } = renderWithData(<Inspector width={320} />, {
      review: emptyReview,
      session: { ...session, capabilities: { ...session.capabilities, merge: false } },
      mergeBox: makeMergeBox(),
    });
    expect(container.querySelector("[data-conversation-pane]")).not.toBeNull();
    expect(container.querySelector("[data-merge-box]")).toBeNull();
  });

  it("switches tabs on tab button click and renders corresponding panels", () => {
    const review = makeReview({
      conversation: [makeConversationComment({ id: "c1", body: "Discussion body" })],
      threads: [makeThread({ id: "t1", isResolved: false, path: "file.ts" })],
    });
    const notes = makeNotes([makeNote({ id: "n1", name: "Important note" })]);

    const { container } = renderWithData(<Inspector width={320} />, {
      review,
      notes,
      session: makeSession(),
      mergeBox: makeMergeBox(),
    });

    // Initial tab is "convo"
    expect(screen.getByRole("tab", { name: /Conversation/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(container.querySelector("[data-conversation-pane]")).not.toBeNull();
    expect(container.querySelector("[data-merge-box]")).not.toBeNull();

    // Click Inbox tab
    fireEvent.click(screen.getByRole("tab", { name: /Review inbox/ }));
    expect(useUi.getState().inspector.tab).toBe("inbox");
    expect(container.querySelector("[data-inbox-panel]")).not.toBeNull();

    // Click Notes tab
    fireEvent.click(screen.getByRole("tab", { name: /Notes/ }));
    expect(useUi.getState().inspector.tab).toBe("notes");
    expect(container.querySelector("[data-notes-panel]")).not.toBeNull();

    // Click Conversation tab
    fireEvent.click(screen.getByRole("tab", { name: /Conversation/ }));
    expect(useUi.getState().inspector.tab).toBe("convo");
    expect(container.querySelector("[data-conversation-pane]")).not.toBeNull();
  });

  it("applies the width passed in props to the inspector aside element", () => {
    const { container } = renderWithData(<Inspector width={450} />);
    const aside = container.querySelector<HTMLElement>("[data-inspector]");
    expect(aside).not.toBeNull();
    expect(aside!.style.width).toBe("450px");
  });

  it("clicking the close button in Inbox or Notes panel returns to Conversation tab", () => {
    setInspectorTab("inbox");
    const { container } = renderWithData(<Inspector width={320} />, {
      review: makeReview(),
      session: makeSession(),
    });

    expect(container.querySelector("[data-inbox-panel]")).not.toBeNull();
    const closeBtn = container.querySelector(
      '[data-inbox-panel] button[aria-label="Close review inbox"]',
    )!;
    fireEvent.click(closeBtn);

    expect(useUi.getState().inspector.tab).toBe("convo");
    expect(container.querySelector("[data-conversation-pane]")).not.toBeNull();
  });
});

const renderAppInstance = (review: ReviewPayload = emptyReview) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(
    launchKey,
    launchAnswer({ historyPolicy: "eager" as const, launch: opens(fixtureRef) }),
  );
  client.setQueryData(recentPrsKey(), heldRecents());
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
};

describe("Inspector Escape rule in App", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, conversationOpen: true });
    resetUiState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("Escape from Inbox tab returns to Conversation tab; second Escape keeps Conversation", async () => {
    renderAppInstance(makeReview());
    await waitFor(() => expect(useUi.getState().booted).toBe(true));

    // Open inspector on "inbox"
    fireEvent.click(screen.getByRole("tab", { name: /Review inbox/ }));
    expect(useUi.getState().inspector.open).toBe(true);
    expect(useUi.getState().inspector.tab).toBe("inbox");
    expect(document.querySelector("[data-inbox-panel]")).not.toBeNull();

    // First Escape: returns to Conversation tab
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().inspector.open).toBe(true);
    expect(useUi.getState().inspector.tab).toBe("convo");
    expect(document.querySelector("[data-conversation-pane]")).not.toBeNull();

    // Second Escape: Conversation is never dismissed by Escape
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().inspector.open).toBe(true);
    expect(useUi.getState().inspector.tab).toBe("convo");
    expect(document.querySelector("[data-conversation-pane]")).not.toBeNull();
  });

  it("Escape from Notes tab returns to Conversation tab; second Escape keeps Conversation", async () => {
    renderAppInstance(makeReview());
    await waitFor(() => expect(useUi.getState().booted).toBe(true));

    // Open inspector on "notes"
    fireEvent.click(screen.getByRole("tab", { name: /Notes/ }));
    expect(useUi.getState().inspector.open).toBe(true);
    expect(useUi.getState().inspector.tab).toBe("notes");
    expect(document.querySelector("[data-notes-panel]")).not.toBeNull();

    // First Escape: returns to Conversation tab
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().inspector.open).toBe(true);
    expect(useUi.getState().inspector.tab).toBe("convo");
    expect(document.querySelector("[data-conversation-pane]")).not.toBeNull();

    // Second Escape: Conversation is never dismissed by Escape
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().inspector.open).toBe(true);
    expect(useUi.getState().inspector.tab).toBe("convo");
    expect(document.querySelector("[data-conversation-pane]")).not.toBeNull();
  });
});

describe("Inspector per-PR state and seeding", () => {
  const prA = testRef(7);
  const prB = testRef(8);

  beforeEach(() => {
    resetUi({ pr: prA, tabs: [prA, prB], booted: true });
    resetUiState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("remembers inspector open and active tab per PR across tab switches", () => {
    // PR A: set to inbox tab
    setInspectorTab("inbox");
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });

    // Switch to PR B: defaults / seeded
    openPr(prB);
    setInspectorTab("notes");
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "notes" });

    // Switch back to PR A: remembers inbox
    openPr(prA);
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });

    // Switch back to PR B: remembers notes
    openPr(prB);
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "notes" });
  });

  it("seeds inspector open/tab for a fresh PR from the global last value", () => {
    setInspectorTab("inbox");
    expect(readGlobal().inspectorDefault).toEqual({ open: true, tab: "inbox" });

    const prC = testRef(9);
    openPr(prC);

    // Seeded from last value (inbox)
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });
  });
});

describe("Inspector storage and state migrations", () => {
  beforeEach(() => {
    resetUiState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("migrates purr.conversationWidth to purr.inspectorWidth on load", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            global: { conversationWidth: 480 },
            prs: {},
            session: {},
          }),
      }),
    );

    await loadUiState();
    expect(readGlobal().inspectorWidth).toBe(480);
  });

  it("migrates PrSnapshot.conversationOpen to inspector.open with tab 'convo' on load", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            global: {},
            prs: {
              "octo/purr#7": { conversationOpen: true },
              "octo/purr#8": { conversationOpen: false },
            },
            session: {},
          }),
      }),
    );

    await loadUiState();
    expect(readPr("octo/purr#7").inspector).toEqual({ open: true, tab: "convo" });
    expect(readPr("octo/purr#8").inspector).toEqual({ open: false, tab: "convo" });
  });

  it("migrates localStorage purr.conversationWidth to purr.inspectorWidth", async () => {
    localStorage.setItem("purr.conversationWidth", "512");
    localStorage.removeItem("purr.inspectorWidth");

    vi.stubGlobal("fetch", () =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ global: {}, prs: {}, session: {} }),
      }),
    );

    await loadUiState();
    expect(localStorage.getItem("purr.inspectorWidth")).toBe("512");
    expect(localStorage.getItem("purr.conversationWidth")).toBeNull();
  });
});

const threeUnresolvedReview = () =>
  makeReview({
    threads: [
      makeThread({ id: "t1", isResolved: false }),
      makeThread({ id: "t2", isResolved: false }),
      makeThread({ id: "t3", isResolved: false }),
      makeThread({ id: "t4", isResolved: true }),
    ],
  });

describe("Inspector inbox queue discovery hint", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, inspector: { open: true, tab: "convo" } });
  });

  afterEach(() => {
    queryClient.clear();
  });

  it("shows on Conversation tab when 3+ unresolved threads exist and hides below 3", () => {
    const { container, unmount } = renderWithData(<Inspector width={320} />, {
      review: threeUnresolvedReview(),
      session: makeSession(),
    });
    const hint = container.querySelector('[data-discovery-hint="inbox-queue"]');
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toContain("3 unresolved threads");
    unmount();

    const twoUnresolved = makeReview({
      threads: [
        makeThread({ id: "t1", isResolved: false }),
        makeThread({ id: "t2", isResolved: false }),
        makeThread({ id: "t3", isResolved: true }),
        makeThread({ id: "t4", isResolved: true }),
      ],
    });
    const small = renderWithData(<Inspector width={320} />, {
      review: twoUnresolved,
      session: makeSession(),
    });
    expect(small.container.querySelector('[data-discovery-hint="inbox-queue"]')).toBeNull();
  });

  it("switches to Inbox on CTA click and auto-retires the hint", () => {
    const { container } = renderWithData(<Inspector width={320} />, {
      review: threeUnresolvedReview(),
      session: makeSession(),
    });
    expect(container.querySelector('[data-discovery-hint="inbox-queue"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Switch to Inbox/ }));
    expect(useUi.getState().inspector.tab).toBe("inbox");
    expect(useUi.getState().dismissedHints).toContain("inbox-queue");

    fireEvent.click(screen.getByRole("tab", { name: /Conversation/ }));
    expect(useUi.getState().inspector.tab).toBe("convo");
    expect(container.querySelector('[data-discovery-hint="inbox-queue"]')).toBeNull();
  });

  it("hides when dismissed and persists dismissal", () => {
    const { container } = renderWithData(<Inspector width={320} />, {
      review: threeUnresolvedReview(),
      session: makeSession(),
    });
    expect(container.querySelector('[data-discovery-hint="inbox-queue"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss inbox tip" }));
    expect(container.querySelector('[data-discovery-hint="inbox-queue"]')).toBeNull();
    expect(useUi.getState().dismissedHints).toContain("inbox-queue");
  });

  it("hides when showDiscoveryHints is false", () => {
    resetUi({
      pr: fixtureRef,
      booted: true,
      inspector: { open: true, tab: "convo" },
      showDiscoveryHints: false,
    });
    const { container } = renderWithData(<Inspector width={320} />, {
      review: threeUnresolvedReview(),
      session: makeSession(),
    });
    expect(container.querySelector('[data-discovery-hint="inbox-queue"]')).toBeNull();
  });
});

describe("Inspector Artifacts tab", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, scope: "head" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("tab shows the newest count and is absent without the capability", () => {
    const newest = makeArtifactsPayload([makeArtifact({ key: "a" }), makeArtifact({ key: "b" })]);
    const on = renderWithData(<Inspector width={320} />, { artifacts: { newest } });
    const tab = screen.getByRole("tab", { name: "Artifacts, 2 artifacts" });
    expect(tab.textContent).toContain("2");
    fireEvent.click(tab);
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "artifacts" });
    on.unmount();
    queryClient.clear();

    const session = makeSession();
    renderWithData(<Inspector width={320} />, {
      session: { ...session, capabilities: { ...session.capabilities, artifacts: false } },
      artifacts: { newest },
    });
    expect(screen.queryByRole("tab", { name: /Artifacts/ })).toBeNull();
  });

  it("no count badge for a PR with no artifacts", () => {
    renderWithData(<Inspector width={320} />, {
      artifacts: { newest: makeArtifactsPayload([]) },
    });
    expect(screen.getByRole("tab", { name: "Artifacts" }).textContent).toBe("");
  });

  it("an Artifacts tab left selected falls back to Conversation without the capability", () => {
    resetUi({ pr: fixtureRef, booted: true, inspector: { open: true, tab: "artifacts" } });
    const session = makeSession();
    const { container } = renderWithData(<Inspector width={320} />, {
      session: { ...session, capabilities: { ...session.capabilities, artifacts: false } },
    });
    expect(container.querySelector("[data-conversation-pane]")).not.toBeNull();
    expect(screen.queryByRole("region", { name: "Artifacts" })).toBeNull();
  });

  it("panel state resets when the PR changes", async () => {
    const prB = testRef(8);
    const list = makeArtifactsPayload([
      makeArtifact({ key: "one", number: 1, selected: makeArtifactVersion({ title: "First" }) }),
      makeArtifact({ key: "two", number: 2, selected: makeArtifactVersion({ title: "Second" }) }),
    ]);
    resetUi({
      pr: fixtureRef,
      tabs: [fixtureRef, prB],
      booted: true,
      scope: "head",
      inspector: { open: true, tab: "artifacts" },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedAuth(makeAuth());
    seedSession(client, prB, makeSession());
    client.setQueryData(artifactsKey(prB, "head"), list);
    renderWithData(<Inspector width={320} />, { client, artifacts: { byScope: { head: list } } });

    await screen.findByRole("region", { name: "Open artifact" });
    expect(screen.getByRole("heading", { level: 4, name: "First" })).toBeTruthy();
    // While one is open the list is folded into the switcher; its popover lists the rows.
    fireEvent.click(screen.getByRole("button", { name: "Switch artifact: First, 1 of 2" }));
    const popover = await screen.findByRole("dialog", { name: "All artifacts" });
    fireEvent.click(within(popover).getByRole("button", { name: /Second/ }));
    // Another artifact opens in a reader of its own.
    expect(await screen.findByRole("heading", { level: 4, name: "Second" })).toBeTruthy();

    act(() => useUi.setState({ pr: prB }));
    await screen.findByRole("region", { name: "Open artifact" });
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 4, name: "First" })).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: "Switch artifact: First, 1 of 2" })).toBeTruthy();
  });
});
