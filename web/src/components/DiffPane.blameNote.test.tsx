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

/** A blame route answering each request with `answer(rev)`; `revs` lists the revs asked. */
const blameRoute = (
  answer: (rev: string) => { status: number; body: unknown },
): { asked: () => number; revs: () => string[] } => {
  let asked = 0;
  const revs: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/blame")) return Promise.resolve(new Response("{}", { status: 404 }));
      asked++;
      const rev = new URL(url, "http://purr.test").searchParams.get("rev") ?? "";
      revs.push(rev);
      const { status, body } = answer(rev);
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }),
  );
  return { asked: () => asked, revs: () => revs };
};

/** Shows `data` as the file's diff. */
const setDiff = (data: unknown): void => {
  client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), data);
};

/** The file `status`d, with a LEFT side the server says commit `base-commit` holds. */
const withLeft = (status: "modified" | "removed"): unknown => ({
  ...diff,
  files: [
    {
      ...diff.files[0]!,
      status,
      leftCommit: "base-commit",
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: status === "removed" ? 0 : 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "one" },
            { type: "del", oldNumber: 2, newNumber: null, text: "two" },
          ],
        },
      ],
    },
  ],
});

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
    setDiff(diff);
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
    expect(document.querySelector(`[data-blame-oid="${"a".repeat(40)}"]`)).toBeTruthy();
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

  it("a side that fails gets its own note and Retry; a side refused gets none, and Retry asks only for the failed side", async () => {
    let leftFailing = true;
    const route = blameRoute((rev) =>
      rev === "head-sha"
        ? {
            status: 400,
            body: { error: "src/widget.ts is too large to blame whole (6000000 bytes)" },
          }
        : leftFailing
          ? { status: 500, body: { error: "git blame failed" } }
          : { status: 200, body: { ...blamed, rev: "base-commit" } },
    );
    setDiff(withLeft("modified"));
    act(() => useUi.setState({ blameGutterOpen: true }));
    render(<DiffPane />, { wrapper });
    const refused = await blameNote(
      "Couldn't load blame (new side): src/widget.ts is too large to blame whole (6000000 bytes)",
    );
    const failed = await blameNote("Couldn't load blame (old side): git blame failed");
    expect(within(refused).queryByRole("button")).toBeNull();
    const before = route.revs().filter((rev) => rev === "head-sha").length;
    leftFailing = false;
    fireEvent.click(within(failed).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(/\(old side\)/)).toBeNull());
    // The refused side is not asked again.
    expect(route.revs().filter((rev) => rev === "head-sha")).toHaveLength(before);
    expect(screen.getByText(/\(new side\)/)).toBeTruthy();
  });

  it("a deleted file is blamed on its old side only: no note for a new side it doesn't have", async () => {
    const route = blameRoute((rev) =>
      rev === "head-sha"
        ? { status: 400, body: { error: "fatal: no such path 'src/widget.ts' in head-sha" } }
        : { status: 200, body: { ...blamed, rev: "base-commit" } },
    );
    setDiff(withLeft("removed"));
    act(() => useUi.setState({ blameGutterOpen: true }));
    render(<DiffPane />, { wrapper });
    await waitFor(() => expect(route.revs()).toContain("base-commit"));
    await waitFor(() =>
      expect(document.querySelector(`[data-blame-oid="${"a".repeat(40)}"]`)).toBeTruthy(),
    );
    expect(route.revs()).not.toContain("head-sha");
    expect(screen.queryByText(/Couldn't load blame/)).toBeNull();
  });

  it("moving to a file the session says is deleted never blames its new side, even while the last file's diff still shows", async () => {
    const revs: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/blame")) {
          revs.push(new URL(url, "http://purr.test").searchParams.get("rev") ?? "");
          return Promise.resolve(new Response(JSON.stringify(blamed), { status: 200 }));
        }
        // The next file's diff never answers: the last file's stays shown in its place.
        if (url.includes("/diff")) return new Promise<Response>(() => undefined);
        return Promise.resolve(new Response("{}", { status: 404 }));
      }),
    );
    const session = makeSession();
    client.setQueryData(sessionKey(fixtureRef), {
      ...session,
      headFiles: [
        ...session.headFiles,
        { ...session.headFiles[0]!, path: "src/gone.ts", status: "removed" },
      ],
    });
    act(() => useUi.setState({ blameGutterOpen: true }));
    render(<DiffPane />, { wrapper });
    await waitFor(() => expect(revs).toContain("head-sha"));
    revs.length = 0;
    act(() => useUi.setState({ path: "src/gone.ts" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(revs).toEqual([]);
  });

  it("a view with no blame column (a binary file) shows no blame note", async () => {
    const route = blameRoute(() => ({ status: 500, body: { error: "git blame failed" } }));
    setDiff({ ...diff, files: [{ ...diff.files[0]!, binary: true, hunks: [] }] });
    act(() => useUi.setState({ blameGutterOpen: true }));
    render(<DiffPane />, { wrapper });
    await waitFor(() => expect(route.asked()).toBeGreaterThan(0));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByText(/Couldn't load blame/)).toBeNull();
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
