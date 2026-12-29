import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemo, type ReactNode } from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type {
  ArtifactSearchBody,
  ArtifactSearchMatch,
  ArtifactSearchPayload,
  ArtifactsPayload,
  ReviewPayload,
  SessionPayload,
} from "@purr/api-types";
import { matchSpans, parseSearchQuery, plainQuery } from "@purr/search-query";

import type { openDiscussionResult } from "../actions.ts";
import { resetAccountRevisionForTests } from "../test/hosts.ts";
import { conversationDraftKey, reviewBodyDraftKey } from "../lib/drafts.ts";
import { selectSearch } from "../lib/searchTabs.ts";
import type { TextMatchJob } from "../lib/textMatchWorker.ts";
import { readGlobal } from "../lib/uiState.ts";
import { useDiscussionSearch } from "../lib/useDiscussionSearch.ts";
import { queryClient } from "../queryClient.ts";
import { actingKey, adoptActing, installPrScope } from "../queries/acting.ts";
import { artifactsNewestKey, reviewKey, resolvePrKey } from "../queries/keys.ts";
import { openSearch, openTab, updateSearch, useUi } from "../store.ts";
import {
  capabilitiesWithout,
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
  makeArtifactVersion,
  makeComment,
  makeConversationComment,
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
import { layOutResults, ROW_PX, scrollList } from "../test/resultList.ts";
import { DiscussionResults } from "./DiscussionResults.tsx";
import { StaticMarkdown } from "./DiscussionPreview.tsx";
import { SearchPanel } from "./SearchPanel.tsx";

/** Tells every live `ResizeObserver` that what it observes changed size. */
const resized = new Set<() => void>();

/** Reports every element as `width` wide, as soon as it is observed. */
const stubSizes = (width: number): void => {
  resized.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      live = false;
      readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element): void {
        this.live = true;
        const entry = { target, contentRect: new DOMRect(0, 0, width, 200) };
        const report = (): void => {
          if (!this.live) return;
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only what is read
          act(() => this.callback([entry as unknown as ResizeObserverEntry], this as never));
        };
        resized.add(report);
        queueMicrotask(report);
      }
      unobserve(): void {}
      disconnect(): void {
        this.live = false;
      }
    },
  );
};

interface Request {
  path: string;
  body: string;
}
let requests: Request[] = [];
let searchArtifacts: (body: ArtifactSearchBody) => Promise<ArtifactSearchPayload>;
let loadArtifacts: (body: ArtifactSearchBody) => Promise<ArtifactSearchPayload>;

const nothing: ArtifactSearchPayload = { matches: [], total: 0, notSearched: [] };
const asked = (end: string): Request[] => requests.filter(({ path }) => path.endsWith(end));

const answering =
  (incarnation: string | null) =>
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(input instanceof Request ? input.url : input, "http://localhost").pathname;
    const body = typeof init?.body === "string" ? init.body : "";
    requests.push({ path, body });
    const respond = (payload: unknown, status = 200): Response =>
      new Response(JSON.stringify(payload), {
        status,
        headers: {
          "content-type": "application/json",
          ...(incarnation && { "x-purr-account": "r", "x-purr-incarnation": incarnation }),
        },
      });
    if (path.endsWith("/artifacts/search")) return respond(await searchArtifacts(JSON.parse(body)));
    if (path.endsWith("/artifacts/load")) return respond(await loadArtifacts(JSON.parse(body)));
    return respond({ error: "not in this test" }, 400);
  };

beforeEach(() => {
  requests = [];
  searchArtifacts = () => Promise.resolve(nothing);
  loadArtifacts = () => Promise.resolve(nothing);
  stubSizes(800);
  vi.stubGlobal("fetch", vi.fn(answering(null)));
  // Every match 240px down its preview, which moves as that scrolls; jsdom has no layout.
  const rect = (): DOMRect => {
    const scroller = document.querySelector("[data-preview-scroller]");
    return new DOMRect(10, 240 - (scroller?.scrollTop ?? 0), 40, 20);
  };
  Object.assign(Range.prototype, {
    getClientRects: () => [rect()],
    getBoundingClientRect: rect,
  });
  resetUi({ path: null, searchMode: "discussion" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const activated = vi.fn<typeof openDiscussionResult>();

const show = ({
  query = "retry",
  body = "",
  session = {},
  review = {},
  notes = [],
  artifacts = [],
  list = {},
}: {
  query?: string;
  body?: string;
  session?: Partial<SessionPayload>;
  review?: Partial<ReviewPayload>;
  notes?: Parameters<typeof makeNotes>[0];
  artifacts?: ArtifactsPayload["artifacts"];
  list?: Partial<ArtifactsPayload>;
} = {}): void => {
  activated.mockReset();
  openSearch();
  updateSearch({ query });
  const made = makeSession(session);
  renderWithData(<SearchPanel onActivate={activated} />, {
    client: queryClient,
    session: { ...made, pr: { ...made.pr, body } },
    review: makeReview(review),
    notes: makeNotes(notes),
    artifacts: { newest: makeArtifactsPayload(artifacts, list) },
  });
};

const setReview = (review: Partial<ReviewPayload>): void =>
  act(() => {
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview(review));
  });

const input = (): HTMLElement => screen.getByRole("combobox");
const rows = (): HTMLElement[] => screen.queryAllByRole("option");
const selected = (): string | null =>
  rows().find((row) => row.getAttribute("aria-selected") === "true")?.textContent ?? null;
const rowWith = (text: string): Promise<HTMLElement> =>
  waitFor(() => {
    const row = rows().find(({ textContent }) => textContent?.includes(text));
    if (!row) throw new Error(`no row with ${text}`);
    return row;
  });
const preview = (): HTMLElement => screen.getByRole("region", { name: "Preview" });
const press = (key: string, modifiers = {}): void => {
  fireEvent.keyDown(input(), { key, ...modifiers });
};

const comment = (id: string, body: string, minute = 0) =>
  makeConversationComment({
    id,
    body,
    createdAt: `2026-08-30T00:${String(minute).padStart(2, "0")}:00Z`,
  });

const matchOf = (overrides: Partial<ArtifactSearchMatch> = {}): ArtifactSearchMatch => ({
  key: "art1",
  fingerprint: makeArtifactVersion().fingerprint,
  line: 12,
  span: { start: 0, end: 5 },
  excerpt: { text: "retry in artifact", start: 0, end: 5, partial: false },
  context: {
    from: 11,
    lines: ["<iframe src='https://example.com'></iframe>", "retry in artifact", "after"],
    match: { start: 0, end: 5, partial: false },
  },
  ...overrides,
});

describe("the Discussion mode", () => {
  it("is the fourth mode in a PR", () => {
    show();
    const modes = within(screen.getByRole("group", { name: "Search lines" }));
    expect(modes.getAllByRole("radio").map(({ textContent }) => textContent)).toEqual([
      "Changed lines",
      "+ Context",
      "Whole tree",
      "Discussion",
    ]);
    expect(modes.getByRole("radio", { name: "Discussion" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("isn't offered in a commit tab, where a remembered one acts as Changed lines", () => {
    const commit = { repoPath: "octo/lib", oid: "c0ffee", parent: "p", tab: "t1" };
    resetUi({ path: null, searchMode: "discussion", activeCommit: commit, commitTabs: [commit] });
    show();
    expect(screen.queryByRole("radio", { name: "Discussion" })).toBeNull();
    const changed = screen.getByRole("radio", { name: "Changed lines" });
    expect(changed.getAttribute("aria-pressed")).toBe("true");
    expect(useUi.getState().searchMode).toBe("discussion");
    expect(asked("/artifacts/search")).toEqual([]);
  });

  it("hides the revision menu and file filters, and gives their values back", async () => {
    useUi.setState({ searchMode: "diff" });
    show({ query: "" });
    act(() => updateSearch({ include: "src/", exclude: "dist" }));
    expect(screen.getByRole("button", { name: /^Search revision/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Discussion" }));
    expect(readGlobal().searchMode).toBe("discussion");
    expect(screen.queryByRole("button", { name: /^Search revision/ })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Files to include" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Changed lines" }));
    const field = (name: string) => screen.getByRole<HTMLInputElement>("textbox", { name }).value;
    expect(field("Files to include")).toBe("src/");
    expect(field("Files to exclude")).toBe("dist");
  });

  it("lists rows under their groups, with badges and an excerpt; notes say Private", async () => {
    show({
      body: "retry: description",
      review: {
        conversation: [comment("1", "first\nplease retry it, retry")],
        threads: [
          makeThread({ isResolved: true, comments: [makeComment({ body: "retry: thread" })] }),
        ],
      },
      notes: [makeNote({ name: "retry: note" })],
    });
    await rowWith("retry: note");
    expect(
      screen.getAllByRole("group").flatMap((group) => {
        const inside = within(group).queryAllByRole("option");
        return inside.length > 0 ? [[group.getAttribute("aria-label"), inside.length]] : [];
      }),
    ).toEqual([
      ["Description", 1],
      ["Conversation", 1],
      ["Review threads", 1],
      ["Notes", 1],
    ]);
    const [, inConversation, inThread, inNotes] = rows();
    expect(inConversation!.textContent).toContain("octocat");
    expect(inConversation!.textContent).toContain("+1 more");
    expect(inConversation!.querySelector("mark")!.textContent).toBe("retry");
    expect(inThread!.textContent).toContain("Resolved");
    expect(inThread!.textContent).toContain("src/widget.ts:3");
    expect(inNotes!.textContent).toContain("Private");
  });

  it("shows local rows while artifacts load, and holds the selection when theirs arrive", async () => {
    let answer!: (payload: ArtifactSearchPayload) => void;
    searchArtifacts = () => new Promise((resolve) => (answer = resolve));
    show({
      body: "retry: description",
      notes: [makeNote({ name: "retry: note" })],
      artifacts: [makeArtifact()],
    });
    await rowWith("retry: note");
    expect(screen.getByText(/Still loading: artifacts/)).toBeTruthy();
    press("ArrowDown");
    await waitFor(() => expect(selected()).toContain("retry: note"));
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    answer({ ...nothing, matches: [matchOf()], total: 1 });
    await rowWith("retry in artifact");
    expect(rows()).toHaveLength(3);
    expect(selected()).toContain("retry: note");
    expect(screen.queryByText(/Still loading/)).toBeNull();
  });

  describe("where the list is scrolled to", () => {
    const tenComments = Array.from({ length: 10 }, (_, i) => comment(`${i}`, `retry ${i}`, i));
    const show10 = async (
      artifacts: Parameters<typeof show>[0] = {},
    ): Promise<ReturnType<typeof layOutResults>> => {
      const layout = layOutResults(100);
      show({ review: { conversation: tenComments }, ...artifacts });
      await rowWith("retry 9");
      await waitFor(() => expect(selected()).toContain("retry 0"));
      return layout;
    };

    it.each([
      ["the first row of a list scrolled slightly", 0, 10],
      ["a row cut by the list's top edge", 1, 30],
      ["a row cut by the list's bottom edge", 6, 30],
    ])("a double-click on %s lands on it: the list doesn't move", async (_name, at, top) => {
      const list = (await show10()).list();
      press("ArrowDown");
      press("ArrowDown");
      scrollList(list, top);
      const row = rows()[at]!;
      fireEvent.click(row, { detail: 1 });
      expect(row.getAttribute("aria-selected")).toBe("true");
      expect(list.scrollTop).toBe(top);
      fireEvent.doubleClick(row, { detail: 2 });
      expect(activated.mock.calls[0]![0].id).toBe(`comment:${at}`);
      press("ArrowDown");
      press("ArrowUp");
      expect(list.scrollTop).toBeLessThanOrEqual(at * ROW_PX);
      expect(list.scrollTop + 100).toBeGreaterThanOrEqual((at + 1) * ROW_PX);
    });

    it("starts at the top again for another text, after a click", async () => {
      const list = (await show10()).list();
      scrollList(list, 100);
      fireEvent.click(rows()[9]!);
      act(() => updateSearch({ query: "retr" }));
      await waitFor(() => expect(selected()).toContain("retry 0"));
      expect(list.scrollTop).toBe(0);
    });

    describe("when artifact rows arrive above the selected note", () => {
      const arrive = async (before: (list: HTMLElement) => void): Promise<HTMLElement> => {
        let answer!: (payload: ArtifactSearchPayload) => void;
        searchArtifacts = () => new Promise((resolve) => (answer = resolve));
        const layout = await show10({
          notes: [makeNote({ name: "retry: note" })],
          artifacts: [makeArtifact()],
        });
        await waitFor(() => expect(answer).toBeTypeOf("function"));
        scrollList(layout.list(), 120);
        fireEvent.click(rows()[10]!);
        before(layout.list());
        const matches = [21, 22, 23].map((line) => matchOf({ line }));
        answer({ ...nothing, matches, total: 3 });
        await rowWith("retry in artifact");
        expect(selected()).toContain("retry: note");
        return layout.list();
      };

      it("keeps it in view", async () => {
        // Its last row is now the fourteenth.
        expect((await arrive(() => {})).scrollTop).toBe(14 * ROW_PX - 100);
      });

      it("leaves the list alone if the reader had scrolled away", async () => {
        expect((await arrive((list) => scrollList(list, 40))).scrollTop).toBe(40);
      });

      it("leaves the list alone while as much of it shows as before", async () => {
        // Cut by the bottom edge, and pressed there: a second press must find it.
        const layout = await show10();
        const list = layout.list();
        scrollList(list, 30);
        fireEvent.click(rows()[6]!);
        setReview({ conversation: [...tenComments, comment("10", "retry 10", 10)] });
        await rowWith("retry 10");
        expect(list.scrollTop).toBe(30);
      });
    });

    it("keeps the selected row in view as the panel shrinks, unless the reader scrolled away", async () => {
      const layout = await show10();
      const list = layout.list();
      fireEvent.click(rows()[4]!);
      const shrink = (height: number): void => {
        layout.height = height;
        for (const report of resized) report();
      };
      shrink(70);
      expect(list.scrollTop).toBe(5 * ROW_PX - 70);
      scrollList(list, 100);
      shrink(40);
      expect(list.scrollTop).toBe(100);
    });
  });

  it("selects the nearest row when the selected comment is deleted; Enter opens that one, once", async () => {
    const [a, b, c] = [
      comment("a", "retry a", 1),
      comment("b", "retry b", 2),
      comment("c", "retry c", 3),
    ];
    show({ review: { conversation: [a, b, c] } });
    fireEvent.click(await rowWith("retry b"));
    await waitFor(() => expect(selected()).toContain("retry b"));
    setReview({ conversation: [a, c] });
    await waitFor(() => expect(selected()).toContain("retry c"));
    press("Enter");
    expect(activated).toHaveBeenCalledOnce();
    expect(activated.mock.calls[0]![0].id).toBe("comment:c");
    expect(activated.mock.calls[0]!.slice(1)).toEqual([
      { text: "retry", matchCase: false, wholeWord: false, regex: false },
      { split: false },
    ]);
    setReview({ conversation: [a] });
    await waitFor(() => expect(selected()).toContain("retry a"));
  });

  it("follows a queued comment to the id GitHub gives it", async () => {
    const a = comment("a", "retry a", 1);
    const z = comment("z", "retry z", 9);
    show({
      review: {
        conversation: [a, { ...comment("local:1", "retry queued", 5), local: true }, z],
      },
    });
    fireEvent.click(await rowWith("retry queued"));
    setReview({ conversation: [a, comment("IC_9", "retry queued", 5), z] });
    await waitFor(() => expect(selectSearch(useUi.getState())!.selected).toBe("comment:IC_9"));
    expect(selected()).toContain("retry queued");
  });

  it("starts at the first row when a query typed before a tab switch is searched after it", async () => {
    show({
      body: "retry: description",
      review: { conversation: [comment("a", "retry other", 1)] },
    });
    fireEvent.click(await rowWith("retry other"));
    fireEvent.change(input(), { target: { value: "retr" } });
    act(() => openTab(testRef(42)));
    act(() => openTab(fixtureRef));
    await rowWith("retry other");
    await waitFor(() => expect(selected()).toContain("description"));
  });

  it("waits for a remembered artifact result, and drops the selection for another text", async () => {
    let answer!: (payload: ArtifactSearchPayload) => void;
    searchArtifacts = () => new Promise((resolve) => (answer = resolve));
    const id = `artifact:art1:${matchOf().fingerprint}:12`;
    openSearch();
    updateSearch({ selected: id, selectedFor: "retry" });
    show({ body: "retry: other description", artifacts: [makeArtifact()] });
    await rowWith("description");
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    expect(selected()).toBeNull();
    answer({ ...nothing, matches: [matchOf()], total: 1 });
    await waitFor(() => expect(selected()).toContain("retry in artifact"));
    fireEvent.change(input(), { target: { value: "other" } });
    await waitFor(() => expect(selected()).toContain("description"));
  });

  it("changes nothing outside its own tab's search as the selection moves", async () => {
    const shared = () => ({ ...useUi.getState(), searches: null });
    const scrolls = vi.fn();
    Object.assign(Element.prototype, { scrollIntoView: scrolls });
    show({ review: { conversation: [comment("c1", "retry one"), comment("c2", "retry two", 1)] } });
    await rowWith("retry two");
    await waitFor(() => expect(selected()).toContain("retry one"));
    act(() => input().focus());
    const before = shared();
    press("ArrowDown");
    expect(selected()).toContain("retry two");
    await waitFor(() => expect(preview().textContent).toContain("retry two"));
    expect(shared()).toEqual(before);
    expect(scrolls).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input());
  });

  it("keeps the focus in the input, and opens on double-click and once on a modified click", async () => {
    show({ review: { conversation: [comment("a", "retry a"), comment("b", "retry b", 1)] } });
    act(() => input().focus());
    const row = await rowWith("retry b");
    expect(row.tabIndex).toBe(-1);
    expect(fireEvent.mouseDown(row)).toBe(false);
    fireEvent.click(row, { detail: 1 });
    expect(document.activeElement).toBe(input());
    expect(activated).not.toHaveBeenCalled();
    fireEvent.doubleClick(await rowWith("retry b"));
    expect(activated.mock.calls.map(([{ id }, , options]) => [id, options])).toEqual([
      ["comment:b", { split: false }],
    ]);
    fireEvent.click(row, { detail: 1, metaKey: true });
    fireEvent.click(row, { detail: 2, metaKey: true });
    fireEvent.doubleClick(row, { metaKey: true });
    expect(activated).toHaveBeenCalledTimes(2);
    expect(activated.mock.calls[1]![2]).toEqual({ split: true });
    press("Enter", { metaKey: true });
    expect(activated).toHaveBeenCalledTimes(3);
  });

  it("opens nothing while a new query settles", async () => {
    show({ review: { conversation: [comment("a", "retry other")] } });
    await rowWith("retry other");
    fireEvent.change(input(), { target: { value: "other" } });
    press("Enter");
    fireEvent.doubleClick(await rowWith("retry other"));
    expect(activated).not.toHaveBeenCalled();
    await waitFor(() => {
      press("Enter");
      expect(activated).toHaveBeenCalledOnce();
    });
  });

  it("changes no row on a keystroke, and renders the list once for an arrow key", async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what React's `memo` returns
    const list = vi.spyOn(DiscussionResults as unknown as { type: () => ReactNode }, "type");
    const many = Array.from({ length: 30 }, (_, n) => comment(`c${n}`, `retry ${n}`, n));
    show({ review: { conversation: many } });
    await rowWith("retry 29");
    await waitFor(() => expect(selected()).toContain("retry 0"));
    const changed: Node[] = [];
    const observer = new MutationObserver((records) =>
      changed.push(...records.map(({ target }) => target)),
    );
    const listbox = screen.getByRole("listbox");
    observer.observe(listbox, { subtree: true, childList: true, attributes: true });
    list.mockClear();
    fireEvent.change(input(), { target: { value: "retry 1" } });
    await act(() => Promise.resolve());
    expect(listbox.getAttribute("aria-disabled")).toBe("true");
    expect(new Set(changed)).toEqual(new Set([listbox]));
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(rows()[3]!, { metaKey: true, detail: 1 });
    fireEvent.doubleClick(rows()[3]!);
    press("Enter");
    expect(activated).not.toHaveBeenCalled();
    expect(selected()).toContain("retry 0");

    await waitFor(() => expect(rows()).toHaveLength(11));
    await waitFor(() => expect(selected()).toContain("retry 1"));
    expect(screen.getByRole("listbox").getAttribute("aria-disabled")).toBeNull();
    list.mockClear();
    press("ArrowDown");
    expect(selected()).toContain("retry 10");
    expect(list).toHaveBeenCalledOnce();
  });

  it("applies the toggles", async () => {
    show({ review: { conversation: [comment("a", "Retry"), comment("b", "retrying", 1)] } });
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Whole word" }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Match case" }));
    expect(await screen.findByText("No matches")).toBeTruthy();
  });

  it("lists the acting identity's own review text and unsent drafts, and sends neither", async () => {
    useUi.setState({
      drafts: {
        [conversationDraftKey()]: "retry: my secret draft",
        [reviewBodyDraftKey(null)]: "retry: my overall text",
        [reviewBodyDraftKey("other")]: "retry: another identity's",
      },
    });
    show({ notes: [makeNote({ name: "retry: my note" })], artifacts: [makeArtifact()] });
    await rowWith("retry: my note");
    await waitFor(() => expect(asked("/artifacts/search")).toHaveLength(1));
    expect(rows().map(({ textContent }) => textContent)).toEqual([
      expect.stringContaining("my secret draft"),
      expect.stringContaining("my overall text"),
      expect.stringContaining("my note"),
    ]);
    const keys = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map(({ queryKey }) => queryKey),
    );
    for (const text of [keys, JSON.stringify(requests), JSON.stringify(readGlobal())]) {
      expect(text).not.toMatch(/secret|overall text|my note/);
    }
  });
});

/** A regex worker that answers, or breaks, when told to. */
const heldWorker = (): ((breaks?: "breaks") => void)[] => {
  const answers: ((breaks?: "breaks") => void)[] = [];
  vi.stubGlobal(
    "Worker",
    class extends EventTarget {
      postMessage({ query, texts }: TextMatchJob): void {
        answers.push((breaks) => {
          if (breaks) {
            this.dispatchEvent(new ErrorEvent("error", { message: "broken" }));
            return;
          }
          const parsed = parseSearchQuery(query);
          texts.forEach((text, index) => {
            const data = { index, spans: matchSpans(parsed, text) };
            this.dispatchEvent(new MessageEvent("message", { data }));
          });
          this.dispatchEvent(new MessageEvent("message", { data: { done: true } }));
        });
      }
      terminate(): void {}
    },
  );
  return answers;
};

/** Binds the open PR to an identity, as its acting answer does. */
const bind = (identity: string, incarnation: string, revision = "r"): void => {
  const acting = {
    identityKey: identity,
    login: identity,
    revision,
    notice: null,
    choices: [],
    scopes: { repo: { key: "o/r", label: "o/r" }, owner: { key: "o", label: "o" } },
  };
  queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, acting, incarnation));
};

const COUNT = /^\d+ results?$/;
const LOCAL_LOADING = /Still loading: .*comments, notes and drafts/;

describe("rows belong to what is asked", () => {
  it("matches a comment edited meanwhile against its new text", async () => {
    const answers = heldWorker();
    const kept = comment("b", "retry kept", 1);
    show({ query: "/retry/", review: { conversation: [comment("a", "retry old"), kept] } });
    await waitFor(() => expect(answers).toHaveLength(1));
    setReview({ conversation: [comment("a", "now retry new"), kept] });
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => answers[0]!());
    expect(rows()).toEqual([]);
    await act(async () => answers[1]!());
    await rowWith("now retry new");

    // Now with an answer shown: the unchanged row stays, the edited one doesn't, and neither opens.
    setReview({ conversation: [comment("a", "retry third"), kept] });
    await waitFor(() => expect(answers.length).toBeGreaterThan(2));
    expect(rows().map(({ textContent }) => textContent)).toEqual([
      expect.stringContaining("retry kept"),
    ]);
    fireEvent.doubleClick(rows()[0]!);
    press("Enter");
    expect(activated).not.toHaveBeenCalled();
    await act(async () => answers.at(-1)!());
    await rowWith("retry third");
  });

  it("shows nothing matched under another identity of the same PR", async () => {
    const uninstall = installPrScope();
    try {
      queryClient.setQueryData(resolvePrKey("locator", fixtureRef.locator), { ref: fixtureRef });
      bind("one", "i1");
      vi.stubGlobal("fetch", vi.fn(answering("i1")));
      const answers = heldWorker();
      useUi.setState({
        drafts: {
          [reviewBodyDraftKey("one")]: "retry by one",
          [reviewBodyDraftKey("two")]: "retry by two",
        },
      });
      show({ query: "/retry/", body: "retry: description" });
      await waitFor(() => expect(answers.length).toBeGreaterThan(0));
      await act(async () => answers.at(-1)!());
      await rowWith("retry by one");
      const before = answers.length;
      act(() => bind("two", "i2"));
      // The worker holds the new answer, so only the old rows could be here.
      await waitFor(() => expect(rows()).toEqual([]));
      await waitFor(() => expect(answers.length).toBeGreaterThan(before));
      await act(async () => answers.at(-1)!());
      await rowWith("retry by two");
      expect(rows()).toHaveLength(2);
    } finally {
      uninstall();
      resetAccountRevisionForTests();
    }
  });
});

describe("between one query and the next", () => {
  const type = (value: string): void => {
    fireEvent.change(input(), { target: { value } });
  };
  const both = comment("b", "retry other", 1);
  const conversation = [comment("a", "retry one"), both, comment("c", "other two", 2)];

  it("keeps the list and preview, and the row that matches both, across a plain query", async () => {
    show({ review: { conversation } });
    fireEvent.click(await rowWith("retry other"));
    await waitFor(() => expect(preview().textContent).toContain("retry other"));
    const listbox = screen.getByRole("listbox");
    const pane = preview();
    const row = await rowWith("retry other");
    const seen: { rows: number; text: string }[] = [];
    const removed: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) removed.push(...record.removedNodes);
      seen.push({ rows: rows().length, text: document.body.textContent });
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    type("other");
    await rowWith("other two");
    observer.disconnect();
    expect(seen.filter(({ rows: count }) => count === 0)).toEqual([]);
    expect(seen.filter(({ text }) => text.includes("Searching…"))).toEqual([]);
    expect(removed.filter((node) => node.contains(listbox) || node.contains(pane))).toEqual([]);
    expect(screen.getByRole("listbox")).toBe(listbox);
    expect(preview()).toBe(pane);
    expect(await rowWith("retry other")).toBe(row);
    expect(rows()).toHaveLength(2);
  });

  it("holds comment and artifact rows, unusable and uncounted, until a regex answers", async () => {
    const answers = heldWorker();
    searchArtifacts = () => Promise.resolve({ ...nothing, matches: [matchOf()], total: 1 });
    show({ review: { conversation }, artifacts: [makeArtifact()] });
    await rowWith("retry in artifact");
    fireEvent.click(await rowWith("retry other"));
    await waitFor(() => expect(preview().textContent).toContain("retry other"));
    const shown = preview().querySelector("article");
    searchArtifacts = () => new Promise(() => {});
    type("/two/");
    await screen.findByText(LOCAL_LOADING);
    expect(rows()).toHaveLength(3);
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.getByRole("listbox").getAttribute("aria-disabled")).toBe("true");
    // Still previewed for the query it matched: only the comments wait for a worker.
    expect(preview().querySelector("article")).toBe(shown);
    expect(answers).toHaveLength(1);
    press("Enter");
    press("Enter", { ctrlKey: true });
    press("ArrowDown");
    fireEvent.doubleClick(rows()[0]!);
    fireEvent.click(rows()[0]!, { metaKey: true, detail: 1 });
    expect(activated).not.toHaveBeenCalled();
    expect(selected()).toContain("retry other");

    // A row whose text is gone can't be held.
    setReview({ conversation: conversation.slice(1) });
    await waitFor(() => expect(rows()).toHaveLength(2));
    await waitFor(() => expect(answers.length).toBeGreaterThan(1));
    await act(async () => answers.at(-1)!());
    await rowWith("other two");
    // The old query's artifact row goes with its comments.
    expect(rows()).toHaveLength(1);
    expect(screen.getByText("1 result")).toBeTruthy();
    expect(screen.getByText("Still loading: artifacts")).toBeTruthy();
  });

  it("forgets the rows of a query that was emptied or can't be searched", async () => {
    heldWorker();
    show({ review: { conversation } });
    await rowWith("retry one");
    type("");
    await waitFor(() => expect(rows()).toEqual([]));
    type("/two/");
    await screen.findByText(LOCAL_LOADING);
    expect(rows()).toEqual([]);
    type("retry");
    await rowWith("retry one");
    type("/(/");
    await waitFor(() => expect(rows()).toEqual([]));
    type("/two/");
    await screen.findByText(LOCAL_LOADING);
    expect(rows()).toEqual([]);
  });

  it("never counts artifact matches it has at once before the comments", async () => {
    const texts = ["retry a", "retry b", "other a", "other b", "other c", "other d"];
    searchArtifacts = ({ query }) =>
      Promise.resolve(
        query.text === "retry" ? { ...nothing, matches: [matchOf()], total: 1 } : nothing,
      );
    show({
      review: { conversation: texts.map((text, n) => comment(`c${n}`, text, n)) },
      artifacts: [makeArtifact()],
    });
    await screen.findByText("3 results");
    type("other");
    await screen.findByText("4 results");
    await waitFor(() => expect(screen.queryByText(/Still loading/)).toBeNull());
    const seen = new Set<string>();
    const observer = new MutationObserver(() => {
      seen.add(`${rows().length} rows, ${screen.queryByText(COUNT)?.textContent ?? "no count"}`);
    });
    const watch = { subtree: true, childList: true, characterData: true };
    observer.observe(document.body, watch);
    type("retry");
    await screen.findByText("3 results");
    observer.disconnect();
    expect(asked("/artifacts/search")).toHaveLength(2);
    // The last query's, as they were, may be seen on the way.
    seen.delete("4 rows, 4 results");
    expect([...seen]).toEqual(["3 rows, 3 results"]);

    // Nor when there are no earlier rows to hold.
    type("");
    await screen.findByText("Type to search.");
    seen.clear();
    observer.observe(document.body, watch);
    type("retry");
    await screen.findByText("3 results");
    observer.disconnect();
    seen.delete("0 rows, no count");
    expect([...seen]).toEqual(["3 rows, 3 results"]);
  });

  it("keeps saying there are no matches from one plain query without any to the next", async () => {
    show({ query: "nowhere", review: { conversation } });
    await screen.findByText("No matches");
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(document.body.textContent));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    type("nowhere else");
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    type("two");
    await rowWith("other two");
    observer.disconnect();
    expect(seen.filter((text) => text.includes("Searching…"))).toEqual([]);
  });

  it("stops the last query's artifact search", async () => {
    heldWorker();
    searchArtifacts = () => new Promise(() => {});
    show({ review: { conversation }, artifacts: [makeArtifact()] });
    await rowWith("retry one");
    await waitFor(() => expect(asked("/artifacts/search")).toHaveLength(1));
    const at = requests.findIndex(({ path }) => path.endsWith("/artifacts/search"));
    const signal = vi.mocked(fetch).mock.calls[at]![1]!.signal!;
    expect(signal.aborted).toBe(false);
    type("/two/");
    await screen.findByText(LOCAL_LOADING);
    expect(rows()).toHaveLength(2);
    await waitFor(() => expect(signal.aborted).toBe(true));
    // And doesn't ask it again to hold its rows.
    await waitFor(() => expect(asked("/artifacts/search").at(-1)!.body).toContain("/two/"));
    expect(asked("/artifacts/search")).toHaveLength(2);
  });

  it("holds no row for another tab, though its texts are the same", async () => {
    heldWorker();
    const Probe = ({ text }: { text: string }): ReactNode => {
      const query = useMemo(() => plainQuery(text), [text]);
      const found = useDiscussionSearch(query, true);
      return <output>{found.rows.map(({ id }) => id).join(" ")}</output>;
    };
    const other = testRef(42);
    const session = makeSession();
    const withBody = { ...session, pr: { ...session.pr, body: "retry" } };
    const { rerender } = renderWithData(<Probe text="retry" />, {
      client: queryClient,
      session: withBody,
    });
    seedSession(queryClient, other, withBody);
    const output = screen.getByRole("status");
    await waitFor(() => expect(output.textContent).toBe("description"));
    rerender(<Probe text="/r/" />);
    expect(output.textContent).toBe("description");
    act(() => openTab(other));
    expect(output.textContent).toBe("");
  });
});

describe("what the answer leaves out", () => {
  it("says comments are still being matched, for a first answer and for a changed text", async () => {
    const answers = heldWorker();
    searchArtifacts = () => Promise.resolve({ ...nothing, matches: [matchOf()], total: 1 });
    const kept = comment("a", "retry kept");
    show({ query: "/retry/", review: { conversation: [kept] }, artifacts: [makeArtifact()] });
    await rowWith("retry in artifact");
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.getByText(LOCAL_LOADING)).toBeTruthy();
    await act(async () => answers.at(-1)!());
    await rowWith("retry kept");
    expect(screen.queryByText(LOCAL_LOADING)).toBeNull();

    setReview({ conversation: [kept, comment("b", "retry new", 1)] });
    await screen.findByText(LOCAL_LOADING);
    expect(rows()).toHaveLength(2);
    await act(async () => answers.at(-1)!());
    await rowWith("retry new");
    expect(screen.queryByText(LOCAL_LOADING)).toBeNull();
  });

  it("never says so for plain text, which is matched at once", async () => {
    show({ review: { conversation: [comment("a", "retry one"), comment("b", "other", 1)] } });
    await rowWith("retry one");
    const seen: string[] = [];
    const observer = new MutationObserver(() => seen.push(document.body.textContent));
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    fireEvent.change(input(), { target: { value: "other" } });
    await rowWith("other");
    observer.disconnect();
    expect(seen).not.toHaveLength(0);
    expect(seen.filter((text) => text.includes("Still loading"))).toEqual([]);
  });

  it("counts answers of the account's previous revision as still loading", async () => {
    const uninstall = installPrScope();
    try {
      queryClient.setQueryData(resolvePrKey("locator", fixtureRef.locator), { ref: fixtureRef });
      bind("one", "i1");
      vi.stubGlobal("fetch", vi.fn(answering("i1")));
      show({ body: "retry: description", artifacts: [version("a")] });
      await rowWith("retry: description");
      await waitFor(() => expect(screen.queryByText(/Still loading/)).toBeNull());
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise<Response>(() => {})),
      );
      // The same binding: a new one retires the old answers, so none could stand in.
      act(() => bind("one", "i1", "r2"));
      expect(await screen.findByText(/Still loading: the description,.*artifacts/)).toBeTruthy();
      expect(rows().map(({ textContent }) => textContent)).toEqual([
        expect.stringContaining("retry: description"),
      ]);
    } finally {
      uninstall();
      resetAccountRevisionForTests();
    }
  });

  const FP = makeArtifactVersion().fingerprint;
  const version = (key: string) =>
    makeArtifact({ key, newest: makeArtifactVersion({ title: key }) });
  const left = (key: string, reason: ArtifactSearchPayload["notSearched"][number]["reason"]) => ({
    key,
    fingerprint: FP,
    reason,
  });

  it("offers Load for an artifact purr doesn't hold, and says what it couldn't load", async () => {
    searchArtifacts = () => Promise.resolve({ ...nothing, notSearched: [left("a", "not-held")] });
    loadArtifacts = searchArtifacts;
    show({ artifacts: [version("a")] });
    expect(await screen.findByText("1 artifact not searched")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(await screen.findByText(/1 artifact couldn't be loaded/)).toBeTruthy();
    expect(asked("/artifacts/load")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Load" })).toBeNull();
    expect(document.activeElement).toBe(input());
  });

  it("never offers Load for one that is too large", async () => {
    searchArtifacts = () => Promise.resolve({ ...nothing, notSearched: [left("a", "too-large")] });
    show({ artifacts: [version("a")] });
    expect(await screen.findByText(/1 artifact is too large to search/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load" })).toBeNull();
  });

  it("keeps Load after a load fails", async () => {
    searchArtifacts = () => Promise.resolve({ ...nothing, notSearched: [left("a", "not-held")] });
    loadArtifacts = () => Promise.reject(new Error("no network"));
    show({ artifacts: [version("a")] });
    fireEvent.click(await screen.findByRole("button", { name: "Load" }));
    expect(await screen.findByText(/Loading artifacts failed/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Load" })).toBeTruthy();
  });

  it("offers Try again after a timeout, for versions it didn't reach too", async () => {
    searchArtifacts = () =>
      Promise.resolve({ ...nothing, timedOut: true, notSearched: [left("a", "not-reached")] });
    show({ artifacts: [version("a")] });
    expect(await screen.findByText(/The regex took too long/)).toBeTruthy();
    expect(screen.queryByText(/couldn't be loaded|not searched$/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Load" })).toBeNull();
    searchArtifacts = () => Promise.resolve(nothing);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(/The regex took too long/)).toBeNull());
    expect(asked("/artifacts/search")).toHaveLength(2);
    expect(asked("/artifacts/load")).toEqual([]);
  });

  it("offers Load again when Try again, after a Load ran out of time, finds versions not held", async () => {
    searchArtifacts = () => Promise.resolve({ ...nothing, notSearched: [left("a", "not-held")] });
    loadArtifacts = () =>
      Promise.resolve({ ...nothing, timedOut: true, notSearched: [left("a", "not-reached")] });
    show({ artifacts: [version("a")] });
    fireEvent.click(await screen.findByRole("button", { name: "Load" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Load" })).toBeTruthy();
    expect(screen.queryByText(/couldn't be loaded/)).toBeNull();
  });

  it("replaces Try again by what is loading while artifacts are searched again", async () => {
    searchArtifacts = () => Promise.resolve({ ...nothing, timedOut: true });
    show({ artifacts: [version("a")] });
    const button = await screen.findByRole("button", { name: "Try again" });
    let answer!: (payload: ArtifactSearchPayload) => void;
    searchArtifacts = () => new Promise((resolve) => (answer = resolve));
    button.focus();
    fireEvent.click(button);
    expect(await screen.findByText("Still loading: artifacts")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText(/The regex took too long/)).toBeNull();
    expect(document.activeElement).toBe(input());
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    answer({ ...nothing, timedOut: true });
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("replaces Try again by what is loading while comments are matched again", async () => {
    const answers = heldWorker();
    show({ query: "/retry/", review: { conversation: [comment("a", "retry one")] } });
    await waitFor(() => expect(answers.length).toBeGreaterThan(0));
    await act(async () => answers.at(-1)!("breaks"));
    const button = await screen.findByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    expect(screen.getByText(LOCAL_LOADING)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText(/couldn't be searched/)).toBeNull();
    expect(document.activeElement).toBe(input());
    await act(async () => answers.at(-1)!());
    await rowWith("retry one");
    expect(screen.queryByText(LOCAL_LOADING)).toBeNull();
  });

  it("says a review is offline, its timeline failed and a thread is cut short", async () => {
    show({
      review: {
        offline: true,
        timelineError: "boom",
        threads: [makeThread({ commentsTruncated: true })],
      },
      artifacts: [version("a")],
      list: { truncated: true },
    });
    expect(await screen.findByText(/Offline: comments and threads/)).toBeTruthy();
    expect(screen.getByText(/The timeline couldn't be loaded/)).toBeTruthy();
    expect(screen.getByText(/1 thread has more comments/)).toBeTruthy();
    expect(screen.getByText(/The artifact list is incomplete/)).toBeTruthy();
  });

  it("says a source failed, and that one is out of date", async () => {
    show();
    const failed = {
      error: new Error("no"),
      status: "error" as const,
      fetchStatus: "idle" as const,
    };
    act(() => {
      queryClient
        .getQueryCache()
        .find({ queryKey: reviewKey(fixtureRef) })!
        .setState(failed);
      queryClient
        .getQueryCache()
        .find({ queryKey: artifactsNewestKey(fixtureRef) })!
        .setState({ ...failed, data: undefined });
    });
    expect(await screen.findByText(/Comments and threads may be out of date/)).toBeTruthy();
    expect(screen.getByText(/Artifacts couldn't be loaded/)).toBeTruthy();
  });

  it("says when artifact matches are capped", async () => {
    searchArtifacts = () => Promise.resolve({ ...nothing, matches: [matchOf()], total: 900 });
    show({ artifacts: [makeArtifact()] });
    expect(await screen.findByText(/first 1 of 900 artifact matches/)).toBeTruthy();
    expect(screen.getByText("900 results")).toBeTruthy();
  });

  it("asks nothing about artifacts where the provider has none", async () => {
    show({
      body: "retry",
      session: { capabilities: capabilitiesWithout("artifacts") },
      artifacts: [version("a")],
      list: { truncated: true },
    });
    await rowWith("retry");
    expect(requests.filter(({ path }) => path.includes("artifact"))).toEqual([]);
    expect(screen.queryByText(/artifact/i)).toBeNull();
  });

  it("reads no source again when it opens, already loaded", async () => {
    useUi.setState({ searchMode: "diff" });
    show({ query: "", artifacts: [version("a")] });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    requests = [];
    fireEvent.click(screen.getByRole("radio", { name: "Discussion" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(requests).toEqual([]);
  });
});

describe("the preview", () => {
  it("shows the whole thread, the matched comment highlighted and in view", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 400, 100),
    );
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    const comments = ["retry one", "retry **two**", "retry three"].map((body, i) =>
      makeComment({ id: `C${i}`, body }),
    );
    show({ review: { threads: [makeThread({ comments })] } });
    fireEvent.click(await rowWith("**two**"));
    await waitFor(() => {
      const marked = [...preview().querySelectorAll("[data-match='current']")].map(
        (mark) => mark.closest("article")!.textContent,
      );
      expect(marked).toEqual([expect.stringContaining("retry two")]);
    });
    expect(preview().querySelectorAll("article")).toHaveLength(3);
    expect(preview().querySelectorAll("[data-match='match']")).toHaveLength(1);
    expect(within(preview()).getByRole("group", { name: "Text" }).scrollTop).toBe(200);
    expect(scrolled).not.toHaveBeenCalled();
    // The Conversation pane's find reads these: the preview has none.
    expect(preview().querySelector("[data-conversation-item]")).toBeNull();
  });

  it("asks for nothing: images, mentions, task boxes and attachments are inert", async () => {
    show({
      review: {
        conversation: [
          comment("a", "retry"),
          comment(
            "b",
            [
              "retry @octocat #12 ![a **cat**](https://example.com/cat.png)",
              "- [ ] open",
              "- [x] done",
              "",
              "https://github.com/user-attachments/assets/0000-1111",
              "![shot](https://github.com/user-attachments/assets/2222-3333)",
              '<picture><source srcset="https://example.com/dark.png"><img src="/x.png" alt="raw" srcset="https://example.com/2x.png 2x"></picture>',
              '<input type="checkbox"> raw box',
              "",
              "<img src=https://example.com/none.png><iframe src=https://example.com></iframe>",
              "```mermaid\ngraph TD\n```",
              "```ts\nconst a = 1;\n```",
            ].join("\n"),
            1,
          ),
        ],
      },
    });
    await rowWith("@octocat");
    await waitFor(() => expect(preview().textContent).toContain("retry"));
    requests = [];
    // An image starts loading as soon as it is parsed with an address, even if replaced at once.
    const parsed = vi.spyOn(Element.prototype, "innerHTML", "set");
    press("ArrowDown");
    await waitFor(() => expect(preview().textContent).toContain("Image: a cat"));
    const shownHtml = parsed.mock.calls.map(([html]) => html).filter((html) => /<img/.test(html));
    expect(shownHtml).not.toHaveLength(0);
    expect(shownHtml.filter((html) => /<(img|source)[^>]*\ssrc(set)?=/.test(html))).toEqual([]);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(requests).toEqual([]);
    expect(preview().textContent).toContain("Image: shot");
    expect(preview().textContent).toContain("Image: raw");
    expect(
      preview().querySelectorAll("img, picture, source, iframe, [src], [srcset]"),
    ).toHaveLength(0);
    const boxes = within(preview()).getAllByRole<HTMLInputElement>("checkbox");
    expect(boxes.map(({ disabled, checked }) => [disabled, checked])).toEqual([
      [true, false],
      [true, true],
      [true, false],
    ]);
  });

  it("shows the source of a match only a link address holds, and not of a displayed one", async () => {
    show({
      review: {
        conversation: [
          comment("a", "see [the docs](https://example.com/retry)"),
          comment("b", "plain retry", 1),
        ],
      },
    });
    const source = await waitFor(() => screen.getByRole("note", { name: "Match in the source" }));
    expect(source.textContent).toContain("[the docs](https://example.com/retry)");
    expect(source.querySelector("mark")!.textContent).toBe("retry");
    press("ArrowDown");
    await waitFor(() => expect(preview().textContent).toContain("plain retry"));
    await waitFor(() => expect(preview().querySelector("[data-match='current']")).toBeTruthy());
    expect(screen.queryByRole("note", { name: "Match in the source" })).toBeNull();
  });

  it("opens a collapsed section that holds the match", async () => {
    show({
      body: "<details><summary>More</summary>\n\nretry inside\n\n</details>",
    });
    await waitFor(() => expect(preview().querySelector("details")?.open).toBe(true));
    expect(screen.queryByRole("note", { name: "Match in the source" })).toBeNull();
  });

  it("shows a note as written", async () => {
    show({ notes: [makeNote({ name: "look", note: "**retry**  <b>later</b>" })] });
    await waitFor(() => expect(preview().textContent).toContain("**retry**  <b>later</b>"));
    await waitFor(() => expect(preview().querySelector("[data-match='current']")).toBeTruthy());
  });

  it("shows an artifact's source lines as text, numbered, and no iframe", async () => {
    searchArtifacts = () => Promise.resolve({ ...nothing, matches: [matchOf()], total: 1 });
    show({ artifacts: [makeArtifact()] });
    await rowWith("retry in artifact");
    const matched = await waitFor(() => {
      const line = preview().querySelector("[data-preview-match]");
      if (!line) throw new Error("no matched line");
      return line;
    });
    expect(matched.getAttribute("data-preview-line")).toBe("12");
    expect(matched.querySelector("mark")!.textContent).toBe("retry");
    expect(preview().textContent).toContain("<iframe src='https://example.com'></iframe>");
    expect(document.querySelector("iframe")).toBeNull();
    expect(preview().textContent).toContain("Report");
  });

  it("sets a location in the code font, and no other heading or badge", async () => {
    const inCodeFont = (element: Element): boolean =>
      element.closest('[class*="ff_mono"]') !== null;
    show({
      body: "retry: description",
      review: {
        threads: [
          makeThread({ isResolved: true, comments: [makeComment({ id: "t1", body: "retry" })] }),
        ],
      },
      artifacts: [makeArtifact()],
    });
    const heading = await waitFor(() => within(preview()).getByText("Description"));
    expect(inCodeFont(heading)).toBe(false);
    press("ArrowDown");
    const location = await waitFor(() => within(preview()).getByText("src/widget.ts:3"));
    expect(inCodeFont(location)).toBe(true);
    expect(inCodeFont(within(preview()).getByText("Resolved"))).toBe(false);
  });

  it("renders nothing while the panel is too narrow for it", async () => {
    stubSizes(0);
    show({ body: "retry in the description" });
    await rowWith("retry in the description");
    await act(() => new Promise((resolve) => setTimeout(resolve, 120)));
    expect(preview().textContent).not.toContain("retry");
  });

  it("keeps the page's address when a footnote is clicked", () => {
    const before = location.hash;
    renderWithData(<StaticMarkdown text={"text[^1]\n\n[^1]: the note"} />);
    const link = document.querySelector("a[href^='#user-content-fn-']")!;
    expect(fireEvent.click(link)).toBe(false);
    expect(location.hash).toBe(before);
  });
});
