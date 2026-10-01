import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { Profiler, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { notesKey, reviewKey, sessionKey } from "../queries.ts";
import { emptyNotes, emptyReview, fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";

/**
 * `useDeferredValue`'s deferred render, held back: while `lagging`, it answers
 * `null`, as React does in the urgent render before the deferred one commits.
 * Only a real scheduler shows that window; this makes it a test input.
 */
const deferred = vi.hoisted(() => ({ lagging: false }));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    // Only the body's own deferred diff (a DiffResponse, or null before one).
    useDeferredValue: (value: unknown, initialValue?: unknown): unknown =>
      deferred.lagging &&
      (value === null || (typeof value === "object" && "whitespaceOnly" in value))
        ? null
        : react.useDeferredValue(value, initialValue),
  };
});

const { FileDiffBody } = await import("./DiffPane.tsx");

const prKey = "octo/purr#7";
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
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [{ type: "add", oldNumber: null, newNumber: 1, text: "a new line" }],
        },
      ],
    },
  ],
};

describe("FileDiffBody deferRows", () => {
  let client: QueryClient;
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  beforeEach(() => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef), emptyNotes);
    client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, true], diff);
  });
  afterEach(() => {
    deferred.lagging = false;
    cleanup();
  });

  // A folder section showing rows (it was the active one, so not deferred)
  // that stops being active before its deferred render lands must keep its
  // rows: swapping them for the loading placeholder changes its height.
  it("never swaps rows it already shows back to the loading placeholder", () => {
    deferred.lagging = true;
    const loading = <div data-testid="loading" />;
    const { rerender } = render(
      <FileDiffBody path="src/widget.ts" active={true} deferRows={false} loading={loading} />,
      { wrapper },
    );
    expect(document.querySelector("tr[data-right-key='RIGHT:1']")).toBeTruthy();
    rerender(
      <FileDiffBody path="src/widget.ts" active={false} deferRows={true} loading={loading} />,
    );
    expect(document.querySelector("[data-testid='loading']")).toBeNull();
    expect(document.querySelector("tr[data-right-key='RIGHT:1']")).toBeTruthy();
  });

  // Single-file view never defers; a diff change must not cost it a second,
  // deferred render of the whole body.
  it("a body that does not defer renders once per diff change", async () => {
    let commits = 0;
    render(
      <Profiler id="body" onRender={() => commits++}>
        <FileDiffBody path="src/widget.ts" active={true} />
      </Profiler>,
      { wrapper },
    );
    commits = 0;
    await act(async () => {
      client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, true], {
        ...diff,
        files: [{ ...diff.files[0]!, additions: 2 }],
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(commits).toBe(1);
  });

  it("still holds a deferred body's first rows until its deferred render", () => {
    deferred.lagging = true;
    const loading = <div data-testid="loading" />;
    render(
      <FileDiffBody path="src/widget.ts" active={false} deferRows={true} loading={loading} />,
      {
        wrapper,
      },
    );
    expect(document.querySelector("[data-testid='loading']")).toBeTruthy();
  });
});
