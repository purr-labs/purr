// The diff's blame column says when its blame couldn't be read, as the file view does: an empty
// column alone looks like blame still loading, or like a file nobody wrote.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { diffKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { useUi } from "../store.ts";
import { emptyNotes, emptyReview, fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { DiffPane } from "./DiffPane.tsx";

const diff = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
      displayPath: "src/widget.ts",
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: [
            { type: "add", oldNumber: null, newNumber: 1, text: "one" },
            { type: "add", oldNumber: null, newNumber: 2, text: "two" },
          ],
        },
      ],
    },
  ],
};

const blamed = {
  path: "src/widget.ts",
  rev: "head-sha",
  from: 1,
  to: 2,
  history: "full",
  lines: [1, 2].map((line) => ({
    line,
    oid: "a".repeat(40),
    short: "aaaaaaa",
    author: "octo",
    authorTime: "2026-01-01T00:00:00Z",
    summary: "a change",
  })),
};

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

/** A blame route answering each request with `answer()`. */
const blameRoute = (answer: () => { status: number; body: unknown }): { asked: () => number } => {
  let asked = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/blame")) return Promise.resolve(new Response("{}", { status: 404 }));
      asked++;
      const { status, body } = answer();
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }),
  );
  return { asked: () => asked };
};

/** The blame column's note saying `text`: the notice holding it (other banners have Retry too). */
const blameNote = async (text: string): Promise<HTMLElement> =>
  (await screen.findByText(text)).parentElement!;

describe("the diff's blame column", () => {
  beforeEach(() => {
    client = new QueryClient({
      // The app's own quick retries of a server failure, without their waits.
      defaultOptions: { queries: { retryDelay: 0, staleTime: Infinity } },
    });
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diff);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("says why its blame failed, and Retry reads it again", async () => {
    let failing = true;
    const route = blameRoute(() =>
      failing
        ? { status: 500, body: { error: "git blame failed" } }
        : { status: 200, body: blamed },
    );
    act(() => useUi.setState({ blameGutterOpen: true }));
    render(<DiffPane />, { wrapper });
    const note = await blameNote("Couldn't load blame: git blame failed");
    const failures = route.asked();
    failing = false;
    fireEvent.click(within(note).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(route.asked()).toBe(failures + 1));
    await waitFor(() => expect(screen.queryByText(/Couldn't load blame/)).toBeNull());
    expect(document.querySelector("td.blame-col:not(.empty)")).toBeTruthy();
  });

  it("names a refusal, such as a file too large to blame, with no Retry that can't help", async () => {
    blameRoute(() => ({
      status: 400,
      body: { error: "src/widget.ts is too large to blame whole (6000000 bytes)" },
    }));
    act(() => useUi.setState({ blameGutterOpen: true }));
    render(<DiffPane />, { wrapper });
    const note = await blameNote(
      "Couldn't load blame: src/widget.ts is too large to blame whole (6000000 bytes)",
    );
    expect(within(note).queryByRole("button")).toBeNull();
  });

  it("closing the column takes its note with it", async () => {
    blameRoute(() => ({ status: 500, body: { error: "git blame failed" } }));
    act(() => useUi.setState({ blameGutterOpen: true }));
    render(<DiffPane />, { wrapper });
    await screen.findByText("Couldn't load blame: git blame failed");
    act(() => useUi.setState({ blameGutterOpen: false }));
    expect(screen.queryByText(/Couldn't load blame/)).toBeNull();
  });
});
