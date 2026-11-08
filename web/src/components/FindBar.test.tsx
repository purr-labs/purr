import { useEffect } from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { render, screen, fireEvent, act } from "@testing-library/react";
import type { DiffResponse } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { diffKey } from "../queries.ts";
import { useUi } from "../store.ts";
import { setActiveLocation } from "../lib/panels.ts";
import { resetUi, fixtureRef, seedSession, makeSession } from "../test/fixtures.tsx";
import { FindBar } from "./FindBar.tsx";
import { findController, disposeFindController } from "../lib/findController.ts";
import styles from "./PrDock.module.css";

const makeDiff = (
  path: string,
  lines: {
    type: "context" | "add" | "del";
    text: string;
    oldNumber: number | null;
    newNumber: number | null;
  }[],
): DiffResponse => ({
  revs: { left: "base", right: "head" },
  whitespaceOnly: false,
  files: [
    {
      path,
      oldPath: null,
      oldBlob: "old-blob",
      newBlob: "new-blob",
      displayPath: null,
      status: "modified",
      binary: false,
      additions: lines.filter((l) => l.type === "add").length,
      deletions: lines.filter((l) => l.type === "del").length,
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines,
        },
      ],
    },
  ],
});

const seed = (texts = ["needle"]) => {
  const session = makeSession();
  seedSession(queryClient, fixtureRef, session);
  useUi.setState({
    path: "src/a.ts",
    dir: null,
    panels: { active: "main", panels: [{ id: "main", path: "src/a.ts", dir: null }] },
  });
  const lines = texts.map((text, i) => ({
    type: "add" as const,
    text,
    oldNumber: null,
    newNumber: i + 1,
  }));
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", "head", "src/a.ts", 3, false),
    makeDiff("src/a.ts", lines),
  );
};

const commitDebounce = async () => {
  act(() => {
    vi.advanceTimersByTime(100);
  });
  await act(async () => {
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
      vi.advanceTimersByTime(16);
    });
  });
};

describe("FindBar", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, scope: "head" });
    useUi.setState({
      panels: { active: "main", panels: [{ id: "main", path: "src/a.ts", dir: null }] },
    });
    queryClient.clear();
    disposeFindController("main");
  });

  afterEach(() => {
    vi.useRealTimers();
    disposeFindController("main");
    queryClient.clear();
  });

  it("the input renders the draft at once and the count follows the committed query", async () => {
    vi.useFakeTimers();
    seed();
    render(<FindBar panelId="main" />);
    act(() => findController("main").open());
    const input = screen.getByLabelText("Find in pane");
    expect(input).toBeInstanceOf(HTMLInputElement);
    if (!(input instanceof HTMLInputElement)) throw new Error("not HTMLInputElement");
    fireEvent.change(input, { target: { value: "needle" } });
    expect(input.value).toBe("needle");
    expect(screen.getByRole("status").textContent).toBe("");
    await commitDebounce();
    expect(screen.getByRole("status").textContent).toBe("1 of 1");
  });

  it("a selection prefill into an open bar is selected after the value is in the input", () => {
    seed();
    render(<FindBar panelId="main" />);
    act(() => findController("main").open("needle"));
    act(() => findController("main").open("other"));
    const input = screen.getByLabelText("Find in pane");
    expect(input).toBeInstanceOf(HTMLInputElement);
    if (!(input instanceof HTMLInputElement)) throw new Error("not HTMLInputElement");
    expect(input.value).toBe("other");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(5);
  });

  it("Enter with a pending draft lands on its first match without stepping past it", () => {
    seed(["x", "needle", "needle"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open());
    const input = screen.getByLabelText("Find in pane");
    fireEvent.change(input, { target: { value: "needle" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useUi.getState().find.main!.current?.line).toBe(2);
  });

  it("the input opts out of autocorrect, auto-capitalisation and spellcheck", () => {
    seed();
    render(<FindBar panelId="main" />);
    act(() => findController("main").open());
    const input = screen.getByLabelText("Find in pane");
    expect(input.getAttribute("autocorrect")).toBe("off");
    expect(input.getAttribute("autocapitalize")).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");
  });

  it("the icon buttons use the ghost variant", () => {
    seed();
    render(<FindBar panelId="main" />);
    act(() => findController("main").open());
    expect(screen.getByLabelText("Next match").className).toMatch(/btn-ghost/);
  });

  it("when open, the input takes focus and its text is selected", () => {
    seed(["target"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open("target"));
    const input = screen.getByRole("textbox", { name: "Find in pane" });
    expect(input).toBeInstanceOf(HTMLInputElement);
    if (!(input instanceof HTMLInputElement)) throw new Error("not HTMLInputElement");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(6);

    act(() => findController("main").open("target"));
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(6);
  });

  it("typing debounces (fake timers, 100 ms) into the snapshot query, then selects first match", async () => {
    vi.useFakeTimers();
    seed(["match one here"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open());
    const input = screen.getByRole("textbox", { name: "Find in pane" });

    fireEvent.change(input, { target: { value: "match" } });

    expect(findController("main").getSnapshot().query).toBe("");

    act(() => {
      vi.advanceTimersByTime(99);
    });
    expect(findController("main").getSnapshot().query).toBe("");

    await commitDebounce();
    expect(findController("main").getSnapshot().query).toBe("match");
    expect(findController("main").getSnapshot().current?.line).toBe(1);
  });

  it("the count reads 3 of 17, No matches, 10000+ when capped, and · 2 files not loaded", () => {
    const session = makeSession();
    seedSession(queryClient, fixtureRef, session);
    useUi.setState({
      path: "src/a.ts",
      dir: null,
      panels: setActiveLocation(useUi.getState().panels, "src/a.ts", null),
    });

    // 1. 17 matches, 3rd selected
    const lines = Array.from({ length: 17 }, (_, i) => ({
      type: "add" as const,
      text: `line ${i + 1} target`,
      oldNumber: null,
      newNumber: i + 1,
    }));
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/a.ts", 3, false),
      makeDiff("src/a.ts", lines),
    );

    render(<FindBar panelId="main" />);
    act(() => findController("main").open("target"));
    act(() => findController("main").next());
    act(() => findController("main").next());
    const countEl = screen.getByRole("status");
    expect(countEl.textContent).toBe("3 of 17");

    // 2. No matches
    act(() => findController("main").open("nomatch"));
    expect(countEl.textContent).toBe("No matches");

    // A /regex/ query counts its matches; an invalid one says so.
    act(() => findController("main").open(String.raw`/line 1\d? /`));
    expect(countEl.textContent).toBe("1 of 9");
    act(() => findController("main").open("/line (/"));
    expect(countEl.textContent).toBe("Invalid regex");
    expect(countEl.getAttribute("title")).toMatch(/^Invalid regex: /);
    act(() => findController("main").open(String.raw`/target\nline/`));
    expect(countEl.textContent).toBe("Can't match \\n");
    expect(countEl.getAttribute("title")).toBe(
      "Find matches one line at a time, so \\n never matches.",
    );

    // 3. Unloaded files note: folder view with 2 unloaded files
    const multiSession = makeSession({
      headFiles: [
        {
          path: "src/a.ts",
          oldPath: "src/a.ts",
          blob: "blob-a",
          generated: false,
          status: "modified",
          additions: 1,
          deletions: 0,
          reviewed: false,
        },
        {
          path: "src/b.ts",
          oldPath: "src/b.ts",
          blob: "blob-b",
          generated: false,
          status: "modified",
          additions: 1,
          deletions: 0,
          reviewed: false,
        },
        {
          path: "src/c.ts",
          oldPath: "src/c.ts",
          blob: "blob-c",
          generated: false,
          status: "modified",
          additions: 1,
          deletions: 0,
          reviewed: false,
        },
      ],
    });
    seedSession(queryClient, fixtureRef, multiSession);
    act(() => {
      useUi.setState({
        dir: "",
        path: "src/a.ts",
        panels: setActiveLocation(useUi.getState().panels, "src/a.ts", ""),
      });
      findController("main").open("nomatch");
    });
    expect(countEl.textContent).toBe("No matches · 2 files not loaded");

    // 4. 10000+ when capped
    const hugeLines = Array.from({ length: 10005 }, (_, i) => ({
      type: "add" as const,
      text: `line ${i + 1} needle`,
      oldNumber: null,
      newNumber: i + 1,
    }));
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/a.ts", 3, false),
      makeDiff("src/a.ts", hugeLines),
    );
    act(() => {
      useUi.setState({
        dir: null,
        path: "src/a.ts",
        panels: setActiveLocation(useUi.getState().panels, "src/a.ts", null),
      });
      findController("main").open("needle");
    });
    expect(countEl.textContent).toBe("10000+");
  });

  it("Enter / Shift+Enter / F3 / Shift+F3 step, and nothing happens while nativeEvent.isComposing", () => {
    seed(["hit 1", "hit 2"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open("hit"));
    const input = screen.getByRole("textbox", { name: "Find in pane" });

    expect(findController("main").getSnapshot().current?.line).toBe(1);

    // When composing, Enter does nothing
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(findController("main").getSnapshot().current?.line).toBe(1);

    // Enter steps to second match
    fireEvent.keyDown(input, { key: "Enter" });
    expect(findController("main").getSnapshot().current?.line).toBe(2);

    // Enter steps to first match (wrapping)
    fireEvent.keyDown(input, { key: "Enter" });
    expect(findController("main").getSnapshot().current?.line).toBe(1);

    // Shift+Enter steps back to second match
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(findController("main").getSnapshot().current?.line).toBe(2);

    // F3 steps forward (wrapping to line 1)
    fireEvent.keyDown(input, { key: "F3" });
    expect(findController("main").getSnapshot().current?.line).toBe(1);

    // Shift+F3 steps backward (to line 2)
    fireEvent.keyDown(input, { key: "F3", shiftKey: true });
    expect(findController("main").getSnapshot().current?.line).toBe(2);
  });

  it("the up and down buttons step; × closes", () => {
    seed(["target 1", "target 2"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open("target"));

    const nextBtn = screen.getByRole("button", { name: "Next match" });
    const prevBtn = screen.getByRole("button", { name: "Previous match" });
    const closeBtn = screen.getByRole("button", { name: "Close find" });

    expect(findController("main").getSnapshot().current?.line).toBe(1);

    // Next steps 1 -> 2
    fireEvent.click(nextBtn);
    expect(findController("main").getSnapshot().current?.line).toBe(2);

    // Next wraps 2 -> 1
    fireEvent.click(nextBtn);
    expect(findController("main").getSnapshot().current?.line).toBe(1);

    // Prev wraps 1 -> 2
    fireEvent.click(prevBtn);
    expect(findController("main").getSnapshot().current?.line).toBe(2);

    fireEvent.click(closeBtn);
    expect(findController("main").getSnapshot().open).toBe(false);
  });

  it("Escape (fired on document) closes through the dismiss stack", () => {
    seed(["needle"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open("needle"));
    expect(findController("main").getSnapshot().open).toBe(true);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(findController("main").getSnapshot().open).toBe(false);
  });

  it('"Search whole file…" appears only with a query, and calls openSearchSheet({ query, path: current?.section ?? activePath })', () => {
    const session = makeSession({
      headFiles: [
        {
          path: "src/active.ts",
          oldPath: "src/active.ts",
          blob: "blob-a",
          generated: false,
          status: "modified",
          additions: 1,
          deletions: 0,
          reviewed: false,
        },
        {
          path: "src/custom.ts",
          oldPath: "src/custom.ts",
          blob: "blob-c",
          generated: false,
          status: "modified",
          additions: 1,
          deletions: 0,
          reviewed: false,
        },
      ],
    });
    seedSession(queryClient, fixtureRef, session);
    useUi.setState({
      path: "src/active.ts",
      dir: "",
      panels: setActiveLocation(useUi.getState().panels, "src/active.ts", ""),
    });

    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/custom.ts", 3, false),
      makeDiff("src/custom.ts", [
        { type: "add", text: "searchterm here", oldNumber: null, newNumber: 5 },
      ]),
    );

    render(<FindBar panelId="main" />);
    act(() => findController("main").open(""));
    expect(screen.queryByRole("button", { name: "Search whole file…" })).toBeNull();

    act(() => findController("main").open("searchterm"));
    const searchBtn = screen.getByRole("button", { name: "Search whole file…" });
    expect(searchBtn).toBeTruthy();

    fireEvent.click(searchBtn);
    expect(useUi.getState().searchMode).toBe("context");
    expect(useUi.getState().searchPanelOpen).toBe(true);
    expect(useUi.getState().searchPrefill).toEqual({
      query: "searchterm",
      path: "src/custom.ts",
    });
  });

  it("the bottom inset class/var updates on open and on a wrap/view change", () => {
    seed(["abc"]);
    useUi.setState({ view: "unified", wrap: true });

    let wrapperNode: HTMLDivElement | null = null;
    const Harness = ({ split }: { split?: boolean }) => (
      <div
        className={styles.panel}
        ref={(el) => {
          wrapperNode = el;
        }}
      >
        <div
          data-diff-root
          ref={(el) => {
            if (el) {
              Object.defineProperty(el, "offsetWidth", { value: 500, configurable: true });
              Object.defineProperty(el, "clientWidth", { value: 486, configurable: true });
              Object.defineProperty(el, "offsetHeight", { value: 600, configurable: true });
              Object.defineProperty(el, "clientHeight", { value: 588, configurable: true });
            }
          }}
        >
          {split && (
            <div
              data-split-strip
              ref={(el) => {
                if (el) {
                  Object.defineProperty(el, "offsetHeight", { value: 16, configurable: true });
                }
              }}
            />
          )}
        </div>
        <FindBar panelId="main" />
      </div>
    );

    const { rerender } = render(<Harness />);
    act(() => findController("main").open("abc"));

    expect(wrapperNode!.style.getPropertyValue("--find-inset-right")).toBe("14px");
    expect(wrapperNode!.style.getPropertyValue("--find-inset-bottom")).toBe("12px");

    const barNode = screen.getByRole("search");
    Object.defineProperty(barNode, "offsetHeight", { value: 44, configurable: true });

    rerender(<Harness split />);
    act(() => {
      useUi.setState({ view: "split" });
    });

    expect(wrapperNode!.style.getPropertyValue("--find-inset-bottom")).toBe("16px");
    expect(wrapperNode!.style.getPropertyValue("--find-bar-h")).toBe("44px");
  });

  it("Enter at 50 ms while debounce is pending flushes and does not step", () => {
    vi.useFakeTimers();
    seed(["match 1", "match 2"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open(""));
    const input = screen.getByRole("textbox", { name: "Find in pane" });

    fireEvent.change(input, { target: { value: "match" } });

    act(() => {
      vi.advanceTimersByTime(50);
    });

    fireEvent.keyDown(input, { key: "Enter" });

    expect(findController("main").getSnapshot().query).toBe("match");
    expect(findController("main").getSnapshot().current?.line).toBe(1);
  });

  it("--find-bar-h updates when query goes from empty to non-empty", async () => {
    seed(["needle"]);
    let roCb: (() => void) | undefined;
    class StubRO {
      constructor(cb: () => void) {
        roCb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubRO);
    let wrapperNode: HTMLDivElement | null = null;
    const Harness = () => (
      <div
        className={styles.panel}
        ref={(el) => {
          wrapperNode = el;
        }}
      >
        <div data-diff-root />
        <FindBar panelId="main" />
      </div>
    );

    render(<Harness />);
    act(() => findController("main").open(""));
    const barNode = screen.getByRole("search");

    Object.defineProperty(barNode, "offsetHeight", { value: 36, configurable: true });
    act(() => {
      roCb?.();
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(wrapperNode!.style.getPropertyValue("--find-bar-h")).toBe("36px");

    Object.defineProperty(barNode, "offsetHeight", { value: 64, configurable: true });
    act(() => {
      findController("main").open("needle");
      roCb?.();
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

    expect(wrapperNode!.style.getPropertyValue("--find-bar-h")).toBe("64px");
  });

  it("with an empty query, Enter does nothing", () => {
    seed(["foo"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open(""));
    const input = screen.getByRole("textbox", { name: "Find in pane" });

    fireEvent.keyDown(input, { key: "Enter" });
    expect(findController("main").getSnapshot().current).toBeNull();
    expect(findController("main").getSnapshot().query).toBe("");
  });

  it("clearing the input and pressing Enter at 50 ms clears query and current", () => {
    vi.useFakeTimers();
    seed(["match 1", "match 2"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open("match"));
    const input = screen.getByRole("textbox", { name: "Find in pane" });

    expect(findController("main").getSnapshot().query).toBe("match");
    expect(findController("main").getSnapshot().current?.line).toBe(1);

    fireEvent.change(input, { target: { value: "" } });

    act(() => {
      vi.advanceTimersByTime(50);
    });

    fireEvent.keyDown(input, { key: "Enter" });

    expect(findController("main").getSnapshot().query).toBe("");
    expect(findController("main").getSnapshot().current).toBeNull();
  });

  it("role='search' has accessible name reflecting panel path", () => {
    seed(["foo"]);
    const { unmount } = render(<FindBar panelId="main" />);
    act(() => findController("main").open(""));
    expect(screen.getByRole("search", { name: "Find in src/a.ts" })).toBeDefined();
    unmount();

    act(() => {
      useUi.setState({
        path: null,
        panels: { active: "main", panels: [{ id: "main", path: null, dir: null }] },
      });
    });
    render(<FindBar panelId="main" />);
    expect(screen.getByRole("search", { name: "Find in pane" })).toBeDefined();
  });

  it("after typing and waiting for debounce, the first Enter moves to the second match", async () => {
    vi.useFakeTimers();
    seed(["target 1", "target 2", "target 3"]);
    render(<FindBar panelId="main" />);
    act(() => findController("main").open(""));
    const input = screen.getByRole("textbox", { name: "Find in pane" });

    fireEvent.change(input, { target: { value: "target" } });
    await commitDebounce();

    expect(findController("main").getSnapshot().query).toBe("target");
    expect(findController("main").getSnapshot().current?.line).toBe(1);
    expect(screen.getByRole("status").textContent).toBe("1 of 3");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(findController("main").getSnapshot().current?.line).toBe(2);
    expect(screen.getByRole("status").textContent).toBe("2 of 3");
  });

  it("measures the open padding before the pane's passive effects run (the first reveal)", () => {
    // The pane renders before the bar in the panel, so its reveal effect runs
    // first among passive effects: the padding must already be there.
    let seen: string | null = null;
    const PaneEffects = () => {
      useEffect(() => {
        seen =
          document
            .querySelector<HTMLElement>("[data-testid=find-wrap]")
            ?.style.getPropertyValue("--find-pane-h") ?? null;
      });
      return null;
    };
    act(() => findController("main").open(""));
    render(
      <div data-testid="find-wrap" className={styles.panel}>
        <div data-diff-root />
        <PaneEffects />
        <FindBar panelId="main" />
      </div>,
    );
    expect(seen).not.toBe("");
    expect(seen).not.toBeNull();
  });

  it("--find-pane-h is set from [data-diff-root] clientHeight and updated on resize", async () => {
    seed(["needle"]);
    let roCb: (() => void) | undefined;
    class StubRO {
      constructor(cb: () => void) {
        roCb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubRO);
    let wrapperNode: HTMLDivElement | null = null;
    let diffNode: HTMLDivElement | null = null;

    const Harness = () => (
      <div
        className={styles.panel}
        ref={(el) => {
          wrapperNode = el;
        }}
      >
        <div
          data-diff-root
          ref={(el) => {
            if (el) {
              diffNode = el;
              Object.defineProperty(el, "clientHeight", { value: 500, configurable: true });
            }
          }}
        />
        <FindBar panelId="main" />
      </div>
    );

    render(<Harness />);
    act(() => findController("main").open("needle"));
    expect(wrapperNode!.style.getPropertyValue("--find-pane-h")).toBe("500px");

    Object.defineProperty(diffNode!, "clientHeight", { value: 750, configurable: true });
    act(() => {
      roCb?.();
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(wrapperNode!.style.getPropertyValue("--find-pane-h")).toBe("750px");
  });

  it("pads half a pane while finding, never less than a held tail, in diff.css", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../styles/diff.css"),
      "utf-8",
    ).replace(/\s+/g, " ");
    expect(css).toContain(
      ".diff.find-open .diff-document { padding-bottom: max( var(--find-bar-h, 64px), calc(var(--find-pane-h, 0px) / 2), var(--find-tail, 0px) ); }",
    );
    expect(css).toContain(".diff .diff-document { padding-bottom: var(--find-tail, 0px); }");
  });
});
