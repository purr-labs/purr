// A search result opening its artifact at its match: through the action the search calls, the
// panel, the reader and its find.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import {
  excerptAround,
  matchSpans,
  parseSearchQuery,
  plainQuery,
  splitLines,
  type SearchQuerySpec,
} from "@purr/search-query";
import {
  ARTIFACT_VERSION_GONE_CODE,
  type ArtifactContentPayload,
  type ArtifactSummary,
} from "@purr/api-types";

import { escapeHtml } from "@purr/highlight";
import { openDiscussionResult } from "../../actions.ts";
import { artifactFind } from "../../lib/artifactFind.ts";
import { ARTIFACT_MARKDOWN_PREVIEW_CHARS } from "../../lib/artifacts.ts";
import { cancelNav } from "../../navTransaction.ts";
import { artifactContentKey, artifactsKey } from "../../queries/keys.ts";
import { queryClient } from "../../queryClient.ts";
import { openArtifact, useUi } from "../../store.ts";
import {
  fixtureRef,
  makeArtifact,
  makeArtifactVersion,
  makeArtifactsPayload,
  makeAuth,
  renderWithData,
  resetUi,
} from "../../test/fixtures.tsx";
import { ArtifactsPanel } from "./ArtifactsPanel.tsx";
import { seedAuth } from "../../test/hosts.ts";

/** One artifact per body, each with the version `f:<key>`. */
let bodies: Record<string, string>;
let client: QueryClient;
let unmount: () => void = () => {};

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
const isHtml = (key: string): boolean => key.startsWith("html");
const fingerprintOf = (key: string): string => `f:${key}`;
const rowOf = (key: string, number: number): ArtifactSummary => {
  const version = makeArtifactVersion({ fingerprint: fingerprintOf(key), title: `Title ${key}` });
  return makeArtifact({
    key,
    number,
    format: isHtml(key) ? "html" : "markdown",
    selected: version,
    newest: version,
  });
};
const contentOf = (key: string): ArtifactContentPayload => {
  const base = { key, fingerprint: fingerprintOf(key), version: 1, tooLarge: false } as const;
  return isHtml(key)
    ? { ...base, format: "html", source: bodies[key]!, previewToken: "tok" }
    : { ...base, format: "markdown", body: bodies[key]! };
};
const arrive = (key: string): void =>
  act(
    () =>
      void client.setQueryData(
        artifactContentKey(fixtureRef, key, fingerprintOf(key), null),
        contentOf(key),
      ),
  );

/** The panel over `held`, whose content is there but for that of `late`. */
const show = (held: Record<string, string>, late: readonly string[] = []): void => {
  bodies = held;
  seedAuth(makeAuth());
  const keys = Object.keys(held);
  ({ unmount } = renderWithData(<ArtifactsPanel />, {
    client,
    artifacts: {
      byScope: { head: makeArtifactsPayload(keys.map((key, i) => rowOf(key, i + 1))) },
      content: keys.filter((key) => !late.includes(key)).map(contentOf),
    },
  }));
};

/** Matches a regex in this thread: jsdom has no workers. */
const stubWorker = (): void => {
  vi.stubGlobal(
    "Worker",
    class extends EventTarget {
      postMessage({ query, texts }: { query: SearchQuerySpec; texts: string[] }): void {
        queueMicrotask(() => {
          const parsed = parseSearchQuery(query);
          texts.forEach((text, index) =>
            this.dispatchEvent(
              new MessageEvent("message", { data: { index, spans: matchSpans(parsed, text) } }),
            ),
          );
          this.dispatchEvent(new MessageEvent("message", { data: { done: true } }));
        });
      }
      terminate(): void {}
    },
  );
};

/** Opens the result on line `line` of `key`, as search answers it. */
const open = (key: string, line: number, query: string | SearchQuerySpec = "retry"): void => {
  const spec = typeof query === "string" ? plainQuery(query) : query;
  const lines = splitLines(bodies[key]!);
  const [span] = matchSpans(parseSearchQuery(spec), lines[line - 1]!, 1);
  const excerpt = excerptAround(lines[line - 1]!, span!);
  const { text, ...match } = excerptAround(lines[line - 1]!, span!, 400);
  act(() =>
    openDiscussionResult(
      {
        id: "row",
        line,
        more: 0,
        excerpt,
        source: {
          id: `artifact:${key}`,
          group: "artifacts",
          body: excerpt.text,
          target: {
            kind: "artifact",
            key,
            fingerprint: fingerprintOf(key),
            line,
            span: span!,
            context: { from: line, lines: [text], match },
          },
          author: null,
          ownerLogin: null,
          at: null,
          badges: [],
          location: null,
        },
      },
      spec,
    ),
  );
};
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

const reader = (): HTMLElement => screen.getByRole("region", { name: "Open artifact" });
const bar = (): HTMLElement | null => screen.queryByRole("search", { name: "Find in artifact" });
const marks = (kind: string): number => document.querySelectorAll(`[data-match="${kind}"]`).length;

/**
 * jsdom has no layout: every character of the reader's text lies 10px below the one before it, so
 * each match has a place of its own. `above` more pixels lie over all of it.
 */
let above = 0;
let resized: Set<(entries: readonly unknown[]) => void>;
const pixelOf = (range: Range): number => {
  const before = document.createRange();
  before.setStart(reader(), 0);
  before.setEnd(range.startContainer, range.startOffset);
  return above + before.toString().length * 10;
};
/** What is at the reader's top: the text the current match and all before it end with. */
const landedOn = (): string => {
  const { current } = artifactFind.ranges();
  if (!current) return "nothing";
  expect(reader().scrollTop).toBe(pixelOf(current));
  const line = current.startContainer.textContent ?? "";
  return `${line.slice(0, current.startOffset)}[${current.toString()}]`.split("\n").at(-1)!;
};

beforeEach(() => {
  resetUi({ pr: fixtureRef, booted: true, scope: "head" });
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
  above = 0;
  resized = new Set();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: (entries: readonly unknown[]) => void) {}
      // The browser's first report comes in the frame after.
      observe(): void {
        resized.add(this.callback);
        queueMicrotask(() => resized.has(this.callback) && this.callback([]));
      }
      unobserve(): void {}
      disconnect(): void {
        resized.delete(this.callback);
      }
    },
  );
  const box = function (this: Range): DOMRect {
    const shown = document.querySelector('[aria-label="Open artifact"]');
    if (!shown?.contains(this.startContainer)) return new DOMRect();
    return new DOMRect(0, pixelOf(this) - shown.scrollTop, 40, 10);
  };
  Object.assign(Range.prototype, {
    getBoundingClientRect: box,
    getClientRects(this: Range) {
      return [box.call(this)];
    },
  });
});
afterEach(() => {
  unmount();
  artifactFind.leave();
  vi.unstubAllGlobals();
  queryClient.clear();
});

const EVERY = "retry a\n\nretry b\n\nretry c\n\nretry d";

describe("a Markdown artifact opened from a result", () => {
  it("shows the row's match, every match marked and that one current, and leaves the focus", async () => {
    show({ one: "first", two: EVERY });
    const search = document.createElement("input");
    document.body.append(search);
    search.focus();
    open("two", 5);
    await waitFor(() => expect(bar()?.textContent).toContain("3 of 4"));
    act(() => resized.forEach((report) => report([])));
    expect(landedOn()).toBe("[retry]");
    expect(artifactFind.ranges().current?.startContainer.textContent).toBe("retry c");
    expect([marks("match"), marks("current")]).toEqual([4, 1]);
    expect(document.activeElement).toBe(search);
    search.remove();
  });

  it("steps, and searches what is typed in the bar", async () => {
    show({ two: EVERY });
    open("two", 5);
    await waitFor(() => expect(bar()?.textContent).toContain("3 of 4"));
    fireEvent.click(within(bar()!).getByRole("button", { name: /Next/ }));
    expect(bar()!.textContent).toContain("4 of 4");
    expect(artifactFind.ranges().current?.startContainer.textContent).toBe("retry d");
    landedOn();
    fireEvent.change(within(bar()!).getByRole("textbox"), { target: { value: "retry b" } });
    await waitFor(() => expect(bar()!.textContent).toContain("1 of 1"));
    expect(landedOn()).toBe("[retry b]");
  });

  it.each<[string, SearchQuerySpec, number, string]>([
    ["match case", { ...plainQuery("Retry"), matchCase: true }, 2, "retry [Retry]"],
    ["whole word", { ...plainQuery("retry"), wholeWord: true }, 1, "retrying [retry]"],
  ])("keeps the search's own %s", async (_name, spec, line, expected) => {
    show({ two: "retrying retry\nretry Retry" });
    open("two", line, spec);
    await waitFor(() => expect(bar()?.textContent).toMatch(/\d of \d/));
    expect(artifactFind.getSnapshot().query).toEqual(spec);
    expect(landedOn()).toBe(expected);
  });

  it("goes to a regex's match, read line by line as search reads it", async () => {
    stubWorker();
    show({ two: "say one\nretry two\n\n```\nretry(1)\nretry(2)\n```" });
    const spec = { ...plainQuery("^retry.*$"), regex: true };
    open("two", 2, spec);
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 3"));
    expect(landedOn()).toBe("[retry two]");
    open("two", 6, spec);
    await waitFor(() => expect(bar()?.textContent).toContain("3 of 3"));
    expect(landedOn()).toBe("[retry(2)]");
  });

  it("goes to where the match is in a line longer than its excerpt, past the prefix", async () => {
    stubWorker();
    show({ two: "a".repeat(ARTIFACT_MARKDOWN_PREVIEW_CHARS + 6_000) });
    open("two", 1, { ...plainQuery("a$"), regex: true });
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 1"));
    expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
    expect(artifactFind.ranges().current).toMatchObject({
      startOffset: ARTIFACT_MARKDOWN_PREVIEW_CHARS + 5_999,
      endOffset: ARTIFACT_MARKDOWN_PREVIEW_CHARS + 6_000,
    });
  });

  it("outlines the block of a match that isn't displayed, for a moment, beside the others' marks", async () => {
    show({ two: "retry a\n\n[the docs](http://retry.example)\n\nretry b" });
    open("two", 3);
    await waitFor(() => expect(bar()?.textContent).toContain("of 2"));
    const docs = screen.getByRole("link", { name: "the docs" });
    act(() => resized.forEach((report) => report([])));
    expect(reader().scrollTop).toBe(topOf(docs));
    expect([marks("match"), marks("place")]).toEqual([2, 1]);
    await waitFor(() => expect(marks("place")).toBe(0), { timeout: 3000 });
    expect(marks("match")).toBe(2);
  });

  it("outlines it without a bar when nothing displayed matches", async () => {
    show({ two: "one\n\n[the docs](http://retry.example)" });
    open("two", 3);
    await waitFor(() => expect(artifactFind.ranges().marked).toBeTruthy());
    await settle();
    act(() => resized.forEach((report) => report([])));
    expect(marks("place")).toBe(1);
    expect(bar()).toBeNull();
    expect(reader().scrollTop).toBe(topOf(screen.getByRole("link", { name: "the docs" })));
  });

  it("shows all of a long body for a match past its prefix, and only then", async () => {
    const filler = "word word word\n\n".repeat(ARTIFACT_MARKDOWN_PREVIEW_CHARS / 16 + 10);
    show({ near: `retry\n\n${filler}retry`, far: `retry\n\n${filler}retry` });
    open("near", 1);
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 1"));
    expect(screen.getByRole("button", { name: /^Show all/ })).toBeTruthy();
    open("far", splitLines(bodies.far!).length);
    await waitFor(() => expect(bar()?.textContent).toContain("2 of 2"), { timeout: 8000 });
    expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
    landedOn();
  }, 30_000);

  it("opens the details around the match", async () => {
    show({ two: "<details>\n<summary>s</summary>\n\nretry\n\n</details>" });
    open("two", 4);
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 1"));
    expect(document.querySelector("details")?.open).toBe(true);
  });

  it("leaves Compare for the Markdown", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
        if (!urlOf(url).endsWith("/asset-urls")) return new Promise<Response>(() => {});
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
        const { urls } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          urls: string[];
        };
        const minted = urls.map((held) => ({ kind: "minted", url: `/api/asset/${held.at(-1)}` }));
        return Promise.resolve(Response.json({ urls: minted }));
      }),
    );
    const image = (last: number): string =>
      `![shot](https://github.com/user-attachments/assets/aaaaaaaa-0000-0000-0000-00000000000${last})`;
    show({ two: `## Before\n\n${image(1)}\n\n## After\n\n${image(2)}\n\nretry` });
    const compare = await screen.findByRole("radio", { name: "Compare" });
    await waitFor(() => expect(compare.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(compare);
    expect(compare.getAttribute("aria-checked")).toBe("true");
    open("two", 9);
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 1"));
    expect(compare.getAttribute("aria-checked")).toBe("false");
    landedOn();
    // Compare has no text to find in.
    fireEvent.click(compare);
    expect(bar()).toBeNull();
  });
});

/** The pixel where `element`'s text begins. */
const topOf = (element: Element): number => {
  const range = document.createRange();
  range.selectNodeContents(element);
  return pixelOf(range);
};

describe("an HTML artifact opened from a result", () => {
  const PAGE = "<!doctype html>\r\n<p>retry</p>\r\n\r\n<p>retry</p>\r\n<i>retry</i>";

  it("opens in Source at the line, whatever the setting, and tells the preview nothing", async () => {
    useUi.setState({ artifactPreviewByDefault: true });
    show({ html1: PAGE });
    // Opened by the tab itself, it follows the setting.
    expect(await screen.findByTitle("Artifact: Title html1")).toBeTruthy();
    open("html1", 4);
    await waitFor(() => expect(bar()?.textContent).toContain("2 of 3"));
    expect(landedOn()).toBe("<p>[retry]");
    expect(document.querySelector("iframe")).toBeNull();
    expect(useUi.getState().artifactPreviewByDefault).toBe(true);
    // The preview has no text to find in.
    fireEvent.click(screen.getByRole("radio", { name: "Preview" }));
    expect(bar()).toBeNull();
    expect(document.querySelector("iframe")!.src).not.toContain("retry");
  });

  it("goes to its match again once its highlighting is known, and leaves the text as it is", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: RequestInfo | URL) =>
        urlOf(url).endsWith("/highlight/snippets")
          ? Promise.resolve(
              Response.json({
                snippets: [{ status: "ok", lines: splitLines(PAGE).map((l) => escapeHtml(l)) }],
              }),
            )
          : new Promise<Response>(() => {}),
      ),
    );
    show({ html1: PAGE, one: "retry" });
    const highlighted = (): Element | null =>
      document.querySelector("[data-artifact-source][data-highlighted]");
    open("html1", 4);
    await waitFor(() => expect(highlighted()).toBeTruthy());
    open("one", 1);
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 1"));
    open("html1", 4);
    await waitFor(() => expect(highlighted()).toBeTruthy());
    const line = highlighted()!.querySelector("code")!.firstChild;
    await waitFor(() => expect(bar()?.textContent).toContain("2 of 3"));
    await settle();
    expect(reader().scrollTop).toBeGreaterThan(0);
    expect(landedOn()).toBe("<p>[retry]");
    expect(highlighted()!.querySelector("code")!.firstChild).toBe(line);
  });

  it("opens in Source also when the reader scrolled before it arrived, and follows the setting once opened another way", async () => {
    useUi.setState({ artifactPreviewByDefault: true });
    show({ html1: PAGE, html2: PAGE }, ["html2"]);
    open("html2", 2);
    await settle();
    fireEvent.wheel(reader(), { deltaY: 40 });
    arrive("html2");
    expect((await screen.findByRole("radio", { name: "Source" })).ariaChecked).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /^Switch artifact/ }));
    const all = await screen.findByRole("dialog", { name: "All artifacts" });
    fireEvent.click(within(all).getByRole("button", { name: /Title html2/ }));
    expect(await screen.findByTitle("Artifact: Title html2")).toBeTruthy();
  });
});

describe("going on from there", () => {
  it("moves to another result in the open artifact without loading or rendering it again", async () => {
    show({ two: EVERY });
    open("two", 1);
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 4"));
    const text = screen.getByText("retry a");
    open("two", 7);
    await waitFor(() => expect(bar()?.textContent).toContain("4 of 4"));
    landedOn();
    expect(screen.getByText("retry a")).toBe(text);
    const asked = vi.mocked(fetch).mock.calls.map(([input]) => urlOf(input));
    expect(asked.filter((url) => url.includes("/content"))).toEqual([]);
  });

  it("waits for the content of another artifact, without the last one's bar", async () => {
    show({ one: EVERY, two: EVERY }, ["two"]);
    open("one", 3);
    await waitFor(() => expect(bar()?.textContent).toContain("2 of 4"));
    open("two", 5);
    await settle();
    expect(bar()).toBeNull();
    arrive("two");
    await waitFor(() => expect(bar()?.textContent).toContain("3 of 4"));
    landedOn();
  });

  it.each<[string, () => void]>([
    ["scrolling", () => fireEvent.wheel(reader(), { deltaY: 40 })],
    ["another navigation", () => act(() => cancelNav())],
    [
      "picking another artifact",
      () => fireEvent.click(screen.getByRole("button", { name: "Next artifact" })),
    ],
  ])("never lands after %s while it waits", async (_name, leave) => {
    show({ one: "first", two: EVERY, three: "third" }, ["two"]);
    open("two", 7);
    await settle();
    leave();
    arrive("two");
    await settle();
    expect(artifactFind.getSnapshot()).toMatchObject({ open: false, destination: null });
    expect(reader().scrollTop).toBe(0);
    expect(bar()).toBeNull();
  });

  it("never lands after another PR is opened while it waits", async () => {
    show({ one: "first", two: EVERY }, ["two"]);
    open("two", 7);
    await settle();
    act(() => useUi.setState({ pr: { ...fixtureRef, locator: "L2" } }));
    await settle();
    expect(artifactFind.getSnapshot().destination).toBeNull();
  });

  it("never lands after leaving the tab while it waits", async () => {
    show({ one: "first", two: EVERY }, ["two"]);
    open("two", 7);
    await settle();
    unmount();
    await settle();
    expect(artifactFind.getSnapshot().destination).toBeNull();
    show({ one: "first", two: EVERY });
    await settle();
    expect(bar()).toBeNull();
  });

  it("keeps the match in its place when content arrives above it, until the reader scrolls", async () => {
    show({ two: EVERY });
    open("two", 5);
    await waitFor(() => expect(bar()?.textContent).toContain("3 of 4"));
    const before = reader().scrollTop;
    above = 200;
    act(() => resized.forEach((report) => report([])));
    expect(reader().scrollTop).toBe(before + 200);
    fireEvent.wheel(reader(), { deltaY: 1 });
    above = 500;
    act(() => resized.forEach((report) => report([])));
    expect(reader().scrollTop).toBe(before + 200);
  });

  describe("in details, when an image's address arrives", () => {
    const BODY =
      "![shot](https://github.com/user-attachments/assets/aaaaaaaa-0000-0000-0000-000000000001)\n\n" +
      "<details>\n<summary>s</summary>\n\nretry\n\n</details>";
    /** Opens the result; what it returns lets the address arrive, which renders the text again. */
    const landInside = async (): Promise<() => Promise<void>> => {
      let mint = (): void => {};
      const minted = new Promise<Response>((resolve) => {
        const urls = [{ kind: "minted", url: "/api/asset/1" }];
        mint = () => resolve(Response.json({ urls }));
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((url: RequestInfo | URL) =>
          urlOf(url).endsWith("/asset-urls") ? minted : new Promise<Response>(() => {}),
        ),
      );
      show({ two: BODY });
      open("two", 6);
      await waitFor(() => expect(bar()?.textContent).toContain("1 of 1"));
      const before = document.querySelector("details")!;
      expect(before.open).toBe(true);
      return async () => {
        mint();
        await waitFor(() => expect(before.isConnected).toBe(false));
        await settle();
      };
    };

    it("opens them again around the match, still in its place", async () => {
      const arriveNow = await landInside();
      above = 70;
      await arriveNow();
      expect(document.querySelector("details")!.open).toBe(true);
      landedOn();
    });

    it("leaves them closed once the reader has acted", async () => {
      const arriveNow = await landInside();
      const summary = document.querySelector("summary")!;
      fireEvent.pointerDown(summary);
      document.querySelector("details")!.open = false;
      await arriveNow();
      expect(document.querySelector("details")!.open).toBe(false);
    });
  });

  it.each<[string, () => void]>([
    ["the bar", () => fireEvent.keyDown(within(bar()!).getByRole("textbox"), { key: "Escape" })],
    ["the reader's find", () => act(() => artifactFind.leave())],
  ])("closing %s lets the pane go", async (_name, close) => {
    show({ two: EVERY });
    open("two", 5);
    await waitFor(() => expect(bar()).toBeTruthy());
    expect(reader().style.overflowAnchor).toBe("none");
    const top = reader().scrollTop;
    close();
    await settle();
    expect(reader().style.overflowAnchor).toBe("");
    expect(resized.size).toBe(0);
    above = 90;
    act(() => resized.forEach((report) => report([])));
    expect(reader().scrollTop).toBe(top);
  });

  it.each<[string, () => void]>([
    ["scrolls", () => fireEvent.wheel(reader(), { deltaY: 1 })],
    ["leaves it", () => act(() => artifactFind.leave())],
  ])("holds a place without a match past its mark, until the reader %s", async (_name, end) => {
    show({ two: "one\n\n[the docs](http://retry.example)" });
    open("two", 3);
    await waitFor(() => expect(marks("place")).toBe(1));
    await waitFor(() => expect(marks("place")).toBe(0), { timeout: 3000 });
    const top = reader().scrollTop;
    above = 60;
    act(() => resized.forEach((report) => report([])));
    expect(reader().scrollTop).toBe(top + 60);
    end();
    expect(reader().style.overflowAnchor).toBe("");
    expect(resized.size).toBe(0);
    above = 0;
    act(() => resized.forEach((report) => report([])));
    expect(reader().scrollTop).toBe(top + 60);
  });

  it.each<[string, () => void]>([
    ["the bar", () => fireEvent.keyDown(within(bar()!).getByRole("textbox"), { key: "Escape" })],
    ["the reader", () => fireEvent.click(screen.getByRole("button", { name: "Close artifact" }))],
    ["the tab", () => unmount()],
  ])("closing %s takes the marks away", async (_name, close) => {
    show({ one: "retry", two: EVERY });
    open("two", 5);
    await waitFor(() => expect(marks("match")).toBe(4));
    close();
    await settle();
    expect(bar()).toBeNull();
    expect(marks("match")).toBe(0);
    expect(artifactFind.getSnapshot().open).toBe(false);
  });

  it("closing the bar leaves the reader open, with the focus where its keys scroll", async () => {
    show({ two: EVERY });
    open("two", 5);
    await waitFor(() => expect(bar()).toBeTruthy());
    fireEvent.keyDown(within(bar()!).getByRole("textbox"), { key: "Escape" });
    expect(document.activeElement).toBe(reader());
  });

  it("has no bar for an artifact opened another way", async () => {
    show({ one: "retry one", two: EVERY });
    open("two", 5);
    await waitFor(() => expect(bar()).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Previous artifact" }));
    expect(await screen.findByText("retry one")).toBeTruthy();
    expect(bar()).toBeNull();
  });

  it("has no bar for the same artifact opened from its card", async () => {
    show({ two: EVERY });
    open("two", 5);
    await waitFor(() => expect(bar()).toBeTruthy());
    act(() => void openArtifact("two"));
    await settle();
    expect(bar()).toBeNull();
  });

  it("has no bar when the version is gone, only its notice", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ code: ARTIFACT_VERSION_GONE_CODE, error: "gone" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
        ),
      ),
    );
    show({ one: EVERY, two: EVERY }, ["two"]);
    client.setQueryDefaults(artifactsKey(fixtureRef, "head"), { enabled: false });
    open("one", 1);
    await waitFor(() => expect(bar()).toBeTruthy());
    open("two", 5);
    expect(await screen.findByText("The version that matched is no longer available")).toBeTruthy();
    expect(bar()).toBeNull();
    expect(artifactFind.getSnapshot().destination).toBeNull();
  });
});
