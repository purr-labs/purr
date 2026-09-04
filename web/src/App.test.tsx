import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BootPayload } from "@purr/api-types";

import { emptyComments, fixtureRef, makeSession, resetUi } from "./test/fixtures.tsx";
import { commentsKey, sessionKey } from "./queries.ts";
import { useUi } from "./store.ts";
import { App } from "./App.tsx";

const renderApp = (boot: BootPayload): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], boot);
  client.setQueryData(["recent-prs"], { prs: [] });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(commentsKey(fixtureRef), emptyComments);
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
};

describe("App routing", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("shows the landing when the server pre-opened nothing", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(screen.getByText(/No pull request open/)).toBeDefined());
    expect(useUi.getState().pr).toBeNull();
  });

  it("navigates into the PR the server pre-opened at launch", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(screen.getByText("Add widgets")).toBeDefined();
  });
});

const changeHash = (hash: string): void => {
  history.replaceState(null, "", hash || " ");
  fireEvent(window, new HashChangeEvent("hashchange"));
};

describe("selector shortcut", () => {
  beforeEach(() => resetUi({ pr: null, booted: false, selectorOpen: false }));

  it("toggles on plain ⌘K but leaves extra-modifier combos to the browser", async () => {
    // Inside a PR view — on the landing the inline selector consumes the flag.
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    fireEvent.keyDown(document.body, { key: "k", metaKey: true, shiftKey: true });
    expect(useUi.getState().selectorOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, altKey: true });
    expect(useUi.getState().selectorOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "K", metaKey: true });
    expect(useUi.getState().selectorOpen).toBe(true);
  });
});

describe("hash navigation", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));
  afterEach(() => {
    history.replaceState(null, "", " ");
  });

  it("re-routes into a PR and back to the landing on hashchange", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(screen.getByText(/No pull request open/)).toBeDefined());

    changeHash("#pr=octo/purr/7");
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(screen.getByText("Add widgets")).toBeDefined();

    changeHash("");
    await waitFor(() => expect(useUi.getState().pr).toBeNull());
    expect(screen.getByText(/No pull request open/)).toBeDefined();
  });

  it("falls back to the landing with a toast when a PR cannot be opened", async () => {
    // No session is seeded for this ref, and the fetch behind it fails.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("gh exploded")));
    try {
      resetUi({ pr: { owner: "bad", repo: "repo", number: 1 }, booted: false });
      renderApp({ initialPr: null });
      await waitFor(() => expect(useUi.getState().pr).toBeNull());
      expect(screen.getByText(/Could not open bad\/repo#1/).textContent).toContain("gh exploded");
      expect(screen.getByText(/No pull request open/)).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
