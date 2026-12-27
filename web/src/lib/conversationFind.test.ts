import { plainQuery } from "@purr/search-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  conversationBlocks,
  createConversationFind,
  type ConversationFind,
} from "./conversationFind.ts";
import { displayedBlocks, FIND_EXPAND_EVENT, MAX_FIND_MATCHES } from "./paneFind.ts";
import { cancelNav } from "../navTransaction.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { matchTexts, TextMatchError, type TextMatches } from "./textMatch.ts";

const item = (name: string, html: string): string =>
  `<div data-conversation-item="${name}">${html}</div>`;

/** A scroller holding the searched root, as in the pane. */
const makeRoot = (html: string): HTMLElement => {
  const scroller = document.createElement("div");
  const root = document.createElement("div");
  root.innerHTML = html;
  scroller.append(root);
  document.body.append(scroller);
  return root;
};

const texts = (html: string): string[] =>
  conversationBlocks(makeRoot(html)).map(({ text }) => text);

const rect = (top: number, height = 10): DOMRect => new DOMRect(0, top, 100, height);

/** Enough turns for an inline answer to land. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const nextFrame = (): Promise<void> =>
  new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });

const paragraphs = (...lines: string[]): string => lines.map((line) => `<p>${line}</p>`).join("");

/** Gives each block, by its text, a top edge; every block is 10px high. */
const layOut = (tops: Record<string, number>): void => {
  const boxOf = function (this: Range): DOMRect {
    return rect(tops[this.startContainer.textContent ?? ""]!);
  };
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(boxOf);
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only its length is read
    return [boxOf.call(this)] as unknown as DOMRectList;
  });
};

let find: ConversationFind;
const reveal = vi.fn<(range: Range) => void>();

const start = async (html: string, query: string): Promise<HTMLElement> => {
  const root = makeRoot(html);
  find.attach(root, reveal);
  find.open();
  find.typed(plainQuery(query));
  await settle();
  return root;
};

beforeEach(() => {
  find = createConversationFind();
});

afterEach(() => {
  find.close();
  reveal.mockReset();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("displayedBlocks", () => {
  it("reads across bold, links and inline code as one block", () => {
    const root = makeRoot(item("a", "<p>re<strong>try</strong> <code>limit</code></p>"));
    const [block, ...rest] = conversationBlocks(root);
    expect(rest).toEqual([]);
    expect(block?.text).toBe("retry limit");
    expect(block?.item).toBe("a");
    expect(block?.range({ start: 0, end: 11 }).toString()).toBe("retry limit");
  });

  it("keeps blocks apart, so a match never runs from one into the next", async () => {
    expect(texts(item("a", "<p>retry</p><p>limit</p>"))).toEqual(["retry", "limit"]);
    expect(texts(item("a", "<ul><li>one<ul><li>two</li></ul>three</li></ul>"))).toEqual([
      "one",
      "two",
      "three",
    ]);
    await start(item("a", "<p>retry</p><p>limit</p>"), "retry limit");
    expect(find.getSnapshot().matches).toEqual([]);
  });

  it("maps offsets after an astral character", () => {
    const [block] = conversationBlocks(makeRoot(item("a", "<p>🙂 retry</p>")));
    expect(block?.range({ start: 3, end: 8 }).toString()).toBe("retry");
  });

  it("collapses whitespace as displayed, outside pre", () => {
    const root = makeRoot(item("a", "<p>\n  retry\n  the <b> limit</b> </p><pre>a\n  b</pre>"));
    const [paragraph, pre] = conversationBlocks(root);
    expect(paragraph?.text).toBe("retry the limit");
    expect(paragraph?.range({ start: 6, end: 15 }).toString()).toBe("the  limit");
    expect(pre?.text).toBe("a\n  b");
    expect(pre?.range({ start: 4, end: 5 }).toString()).toBe("b");
  });

  it("keeps a word's edge where only the layout shows one", () => {
    const [block] = conversationBlocks(
      makeRoot(
        item(
          "a",
          "<div data-find-parts>pushed 2 commits<button>show</button><span>now</span></div>",
        ),
      ),
    );
    expect(block?.text).toBe("pushed 2 commits now");
    expect(block?.range({ start: 9, end: 20 }).toString()).toBe("commitsshownow");
    expect(block?.range({ start: 17, end: 20 }).toString()).toBe("now");
    expect(texts(item("a", "<p>retry<br>limit</p>"))).toEqual(["retry limit"]);
  });

  it("leaves out controls, editors, hidden and decorative text, and anything outside an item", () => {
    expect(
      texts(
        item(
          "a",
          "<p>kept</p><textarea>no</textarea><div contenteditable>no</div><button>no</button>" +
            "<span aria-hidden='true'>no</span><p hidden>no</p><div data-md-editor>no</div>",
        ) + "<div>artifacts</div><div data-conversation-reply>as @me</div>",
      ),
    ).toEqual(["kept"]);
  });

  it("reads what a control holds marked data-find-text", () => {
    expect(texts(item("a", "<p><button>x <i data-find-text>abc</i></button></p>"))).toEqual([
      "abc",
    ]);
  });

  it("reads collapsed content", () => {
    expect(
      texts(
        item(
          "a",
          "<details><summary>More</summary>inner</details>" +
            "<ul data-find-collapsed hidden><li>row</li></ul>",
        ),
      ),
    ).toEqual(["More", "inner", "row"]);
  });

  it("reads all of a root given as one item", () => {
    const root = makeRoot("<p>one</p><p>two</p>");
    expect(conversationBlocks(root)).toEqual([]);
    expect(displayedBlocks(root, "doc").map((block) => [block.item, block.text])).toEqual([
      ["doc", "one"],
      ["doc", "two"],
    ]);
  });
});

describe("conversation find", () => {
  it("goes to each match by its own range, and wraps both ways", async () => {
    await start(item("a", `<pre>retry${"\n".repeat(400)}retry</pre>`), "retry");
    expect(find.getSnapshot()).toMatchObject({ current: 0 });
    expect(find.getSnapshot().matches).toHaveLength(2);
    expect(reveal).toHaveBeenCalledOnce();
    find.next();
    expect(reveal.mock.lastCall?.[0].startOffset).toBe(405);
    expect(find.getSnapshot().current).toBe(1);
    expect(find.ranges().current).toBe(find.ranges().all[1]);
    find.next();
    expect(find.getSnapshot().current).toBe(0);
    find.prev();
    expect(find.getSnapshot().current).toBe(1);
  });

  it("starts at the first match at or after the block at the top of the pane", async () => {
    // Four blocks of 10px; the pane's top edge crosses the third.
    layOut({ "retry 1": -20, "retry 2": -10, none: -5, "retry 3": 5 });
    await start(item("a", paragraphs("retry 1", "retry 2", "none", "retry 3")), "retry");
    expect(find.getSnapshot().current).toBe(2);
  });

  it("counts a block behind the pane's sticky header as out of sight", async () => {
    const root = makeRoot(item("x", paragraphs("a retry", "b retry", "c retry")));
    const header = document.createElement("div");
    header.setAttribute("data-conversation-head", "");
    header.getBoundingClientRect = () => rect(0, 15);
    root.before(header);
    layOut({ "a retry": 0, "b retry": 10, "c retry": 20 });
    find.attach(root, reveal);
    find.open();
    find.typed(plainQuery("retry"));
    await settle();
    expect(find.ranges().current?.startContainer.textContent).toBe("b retry");
  });

  it("finds the top of the pane past a closed details, whatever rects its text has", async () => {
    // Chrome puts the hidden text where the content after the details is.
    layOut({ start: -50, More: -40, Inner: 5, "hidden retry": 5, "gone by": -15, "a retry": 5 });
    const html =
      paragraphs("start") +
      "<details id='outer'><summary>More</summary>" +
      "<details><summary>Inner</summary><p>hidden retry</p></details></details>" +
      paragraphs("gone by", "a retry");
    vi.spyOn(HTMLDetailsElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLDetailsElement,
    ) {
      return rect(this.id === "outer" ? -40 : 5);
    });
    await start(item("a", html), "retry");
    expect(find.ranges().current?.startContainer.textContent).toBe("a retry");
  });

  describe("typing on", () => {
    const names = ["a ret", "b retr", "c retry", "d retry"];
    /** The search starts at "b"; revealing a match puts it lower, with "a" back in view. */
    const begin = async (): Promise<HTMLElement> => {
      layOut({ "a ret": -10, "b retr": 0, "c retry": 10, "d retry": 20 });
      const root = await start(item("x", paragraphs(...names)), "r");
      expect(shownName()).toBe("b retr");
      layOut({ "a ret": 5, "b retr": 15, "c retry": 25, "d retry": 35 });
      return root;
    };
    const pressed = (): Event => new Event("pointerdown", { bubbles: true });
    const keyed = (key: string): Event => new KeyboardEvent("keydown", { key, bubbles: true });
    const shownName = (): string | null | undefined =>
      find.ranges().current?.startContainer.textContent;
    const type = async (query: string): Promise<void> => {
      find.typed(plainQuery(query));
      await settle();
    };

    it("searches from where the search started, not from the pane's top after a reveal", async () => {
      const root = await begin();
      // The reveal's own scroll is not the reader's.
      root.parentElement!.dispatchEvent(new Event("scroll"));
      await type("re");
      expect(shownName()).toBe("b retr");
      await type("retry");
      expect(shownName()).toBe("c retry");
      await type("ret");
      expect(shownName()).toBe("b retr");
    });

    it("finds the match at the pane's top, with more before it than are kept", async () => {
      const many = "retry ".repeat(MAX_FIND_MATCHES + 1).trim();
      layOut({ [many]: -500, "retry here": 0, "retry below": 20 });
      await start(item("a", paragraphs(many, "retry here", "retry below")), "retry");
      expect(find.getSnapshot().capped).toBe(true);
      expect(reveal.mock.lastCall![0].startContainer.textContent).toBe("retry here");
    });

    it("searches from the match last stepped to", async () => {
      await begin();
      find.next();
      find.next();
      expect(shownName()).toBe("c retry");
      await type("re");
      expect(shownName()).toBe("c retry");
    });

    it.each([
      ["wheel", new WheelEvent("wheel", { deltaY: -40 })],
      ["touch", new Event("touchmove")],
      ["scrollbar", new Event("pointerdown")],
      ["key", new KeyboardEvent("keydown", { key: "PageUp" })],
    ])("searches from the pane's top once the reader scrolls (%s)", async (_name, input) => {
      const root = await begin();
      root.parentElement!.dispatchEvent(input);
      root.parentElement!.dispatchEvent(new Event("scroll"));
      await type("re");
      expect(shownName()).toBe("a ret");
    });

    it.each<[string, (pane: HTMLElement, bar: HTMLElement) => void]>([
      ["a press in the bar", (_, bar) => bar.dispatchEvent(pressed())],
      ["a key typed in the bar", (_, bar) => bar.dispatchEvent(keyed("End"))],
      ["a sideways wheel", (pane) => pane.dispatchEvent(new WheelEvent("wheel", { deltaX: 40 }))],
      [
        "a wheel that scrolled nothing, long before",
        (pane) => {
          pane.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
          const now = performance.now();
          vi.spyOn(performance, "now").mockReturnValue(now + 1_000);
        },
      ],
      [
        "a wheel before the last reveal",
        (pane) => {
          pane.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
          find.next();
          find.prev();
        },
      ],
    ])("keeps its start when the pane corrects itself after %s", async (_name, input) => {
      const root = await begin();
      const pane = root.parentElement!;
      const bar = document.createElement("input");
      pane.prepend(bar);
      input(pane, bar);
      pane.dispatchEvent(new Event("scroll"));
      await type("re");
      expect(shownName()).toBe("b retr");
    });
  });

  it("searches again when only an option changes, and not for an equal query", async () => {
    await start(item("a", "<p>retry Retry</p>"), "Retry");
    expect(find.getSnapshot().matches).toHaveLength(2);
    const cased = { ...plainQuery("Retry"), matchCase: true };
    find.typed(cased);
    await settle();
    expect(find.getSnapshot()).toMatchObject({ query: cased, answered: cased });
    expect(find.getSnapshot().matches.map(({ span }) => span)).toEqual([{ start: 6, end: 11 }]);
    vi.mocked(matchTexts).mockClear();
    find.typed({ ...cased });
    await settle();
    expect(matchTexts).not.toHaveBeenCalled();
  });

  describe("revealItem", () => {
    const target = { locator: fixtureRef.locator, item: "b" };
    beforeEach(() => resetUi({ pr: fixtureRef }));

    it("still goes to the item when matching fails, and stops watching", async () => {
      const root = makeRoot(item("a", "<p>retry</p>") + item("b", "<p>retry</p>"));
      find.attach(root, reveal);
      vi.mocked(matchTexts).mockRejectedValueOnce(new TextMatchError("no worker"));
      find.revealItem({ ...target, spec: plainQuery("/retry/") });
      await nextFrame();
      await settle();
      expect(find.getSnapshot()).toMatchObject({ open: false, marked: "b" });
      expect(reveal).toHaveBeenCalledOnce();
      vi.mocked(matchTexts).mockClear();
      root.firstElementChild!.append("more");
      await nextFrame();
      expect(matchTexts).not.toHaveBeenCalled();
    });

    it("goes to an item's first match past the ones kept", async () => {
      const root = makeRoot(
        item("a", `<p>${"retry ".repeat(MAX_FIND_MATCHES + 1)}</p>`) +
          item("b", "<p>no</p><p>say retry retry</p>"),
      );
      find.attach(root, reveal);
      vi.mocked(matchTexts).mockClear();
      find.revealItem({ locator: fixtureRef.locator, item: "b", spec: plainQuery("retry") });
      await nextFrame();
      await settle();
      expect(find.getSnapshot()).toMatchObject({ open: true, capped: true });
      // One answer, which alone says whether time ran out.
      expect(matchTexts).toHaveBeenCalledOnce();
      expect(reveal.mock.lastCall?.[0]).toMatchObject({ startOffset: 4, endOffset: 9 });
    });

    it("keeps the reader's own search when it only scrolls", async () => {
      await start(item("a", "<p>retry</p>") + item("b", "<p>other</p>"), "retry");
      find.revealItem({ ...target, spec: null });
      await nextFrame();
      await settle();
      expect(reveal.mock.lastCall![0].toString()).toBe("other");
      expect(find.getSnapshot()).toMatchObject({ open: true, marked: null });
      expect(find.getSnapshot().matches).toHaveLength(1);
    });

    it("answers the reader's query after a reveal is given up", async () => {
      await start(item("a", "<p>retry</p>") + item("b", "<p>other</p>"), "other");
      // The reveal takes over from a query still being answered, and is itself never answered.
      vi.mocked(matchTexts)
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockImplementationOnce(() => new Promise(() => {}));
      find.typed(plainQuery("retry"));
      find.revealItem({ ...target, spec: plainQuery("other") });
      await nextFrame();
      cancelNav();
      await settle();
      await nextFrame();
      await settle();
      expect(find.getSnapshot().answered?.text).toBe("retry");
      expect(find.getSnapshot().matches).toMatchObject([{ item: "a" }]);
    });

    it("does nothing for another pull request", async () => {
      find.attach(makeRoot(item("b", "<p>retry</p>")), reveal);
      find.revealItem({ ...target, locator: "other", spec: plainQuery("retry") });
      await nextFrame();
      await settle();
      expect(reveal).not.toHaveBeenCalled();
    });
  });

  describe("a slow answer to a typed query", () => {
    /** Types a query answered only by the returned call: "b", then "c", the reader at "a". */
    const typeSlowly = async (): Promise<[pane: HTMLElement, answer: () => Promise<void>]> => {
      layOut({ "a one": 0, "b two": 10, "c two": 20 });
      const root = await start(item("x", paragraphs("a one", "b two", "c two")), "one");
      reveal.mockClear();
      let answer = (_found: TextMatches): void => {};
      vi.mocked(matchTexts).mockImplementationOnce(
        () => new Promise((resolve) => (answer = resolve)),
      );
      find.typed(plainQuery("/two/"));
      return [
        root.parentElement!,
        async () => {
          answer({ spans: [[], [{ start: 2, end: 5 }], [{ start: 2, end: 5 }]], timedOut: false });
          await settle();
        },
      ];
    };

    it("leaves a reader who scrolled meanwhile there, on the first match from there", async () => {
      const [pane, answer] = await typeSlowly();
      pane.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
      pane.dispatchEvent(new Event("scroll"));
      layOut({ "a one": -20, "b two": -10, "c two": 0 });
      find.next();
      expect(find.ranges().current?.toString()).toBe("one");
      await answer();
      expect(reveal).not.toHaveBeenCalled();
      expect(find.getSnapshot().matches).toHaveLength(2);
      expect(find.ranges().all).toHaveLength(2);
      expect(find.getSnapshot().current).toBe(1);
      find.typed(plainQuery("two"));
      await settle();
      expect(reveal).toHaveBeenCalledOnce();
    });

    it("goes to the match when only the pane itself scrolled", async () => {
      const [pane, answer] = await typeSlowly();
      pane.dispatchEvent(new Event("scroll"));
      await answer();
      expect(reveal).toHaveBeenCalledOnce();
      expect(find.getSnapshot().current).toBe(0);
    });
  });

  it("ignores a step while a typed query waits for its answer", async () => {
    await start(item("a", "<p>retry one</p><p>retry two</p>"), "retry");
    reveal.mockClear();
    let answer = (_found: TextMatches): void => {};
    vi.mocked(matchTexts).mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)),
    );
    find.typed(plainQuery("/two/"));
    find.next();
    expect(find.getSnapshot().current).toBe(0);
    expect(reveal).not.toHaveBeenCalled();
    answer({ spans: [[], [{ start: 6, end: 9 }]], timedOut: false });
    await settle();
    expect(find.ranges().current?.toString()).toBe("two");
    expect(reveal).toHaveBeenCalledOnce();
  });

  it("forgets a query typed before a detach: the next pane stays where it was restored", async () => {
    vi.mocked(matchTexts).mockImplementationOnce(() => new Promise(() => {}));
    const root = makeRoot(item("a", "<p>retry</p>"));
    const detach = find.attach(root, reveal);
    find.open();
    find.typed(plainQuery("retry"));
    detach();
    find.attach(root, reveal);
    await settle();
    expect(find.getSnapshot().current).toBe(0);
    expect(reveal).not.toHaveBeenCalled();
  });

  it("has no answer once detached, also after one with no matches", async () => {
    const detach = find.attach(makeRoot(item("a", "<p>limit</p>")), reveal);
    find.open();
    find.typed(plainQuery("retry"));
    expect(find.getSnapshot().answered).toBeNull();
    await settle();
    expect(find.getSnapshot()).toMatchObject({ answered: plainQuery("retry"), matches: [] });
    detach();
    expect(find.getSnapshot().answered).toBeNull();
  });

  it("goes to the match of a query typed before the pane was there", async () => {
    find.open();
    find.typed(plainQuery("retry"));
    find.attach(makeRoot(item("a", "<p>retry</p>")), reveal);
    await settle();
    expect(reveal).toHaveBeenCalledOnce();
  });

  it("reads again only for changes to items", async () => {
    const root = await start(item("a", "<p>retry</p>") + "<div id='reply'>draft</div>", "retry");
    const before = find.ranges();
    const reply = root.querySelector("#reply")!;
    reply.firstChild!.nodeValue = "retry";
    reply.append("more");
    reply.setAttribute("hidden", "");
    root.append(document.createElement("div"));
    await settle();
    await nextFrame();
    await settle();
    expect(find.ranges()).toBe(before);

    root.insertAdjacentHTML("beforeend", item("b", "<p>retry</p>"));
    await vi.waitFor(() => expect(find.getSnapshot().matches).toHaveLength(2));
    root.lastElementChild!.remove();
    await vi.waitFor(() => expect(find.getSnapshot().matches).toHaveLength(1));
  });

  it("keeps the range of text a change left alone", async () => {
    const root = await start(item("a", "<p>retry</p><p>retry</p>"), "retry");
    const [first, second] = find.ranges().all;
    root.querySelector("p")!.textContent = "a retry";
    await vi.waitFor(() => expect(find.ranges().all[0]).not.toBe(first));
    expect(find.ranges().all[0]!.toString()).toBe("retry");
    expect(find.ranges().all[1]).toBe(second);
  });

  it("keeps the current match, and the reader's place, when a comment arrives above it", async () => {
    const root = await start(item("b", "<p>retry one</p><p>retry two</p>"), "retry");
    find.next();
    reveal.mockClear();
    root.insertAdjacentHTML("afterbegin", item("a", "<p>retry retry</p>"));
    await vi.waitFor(() => expect(find.getSnapshot().matches).toHaveLength(4));
    expect(find.getSnapshot().current).toBe(3);
    expect(find.ranges().current?.startContainer.textContent).toBe("retry two");
    expect(reveal).not.toHaveBeenCalled();
  });

  it("keeps the same one of many matches in an item, by its block and place in it", async () => {
    const lines = Array.from({ length: 50 }, () => "retry retry");
    const root = await start(item("x", "<p>retry</p>") + item("a", paragraphs(...lines)), "retry");
    for (let i = 0; i < 62; i++) find.next();
    const kept = find.ranges().current;
    expect(find.getSnapshot()).toMatchObject({ current: 62, matches: { length: 101 } });
    root.insertAdjacentHTML("afterbegin", item("new", "<p>retry</p>"));
    await vi.waitFor(() => expect(find.getSnapshot().matches).toHaveLength(102));
    expect(find.getSnapshot().current).toBe(63);
    expect(find.ranges().current).toBe(kept);
  });

  it("steps from the matches shown while a changed page waits to be read", async () => {
    const root = await start(item("b", "<p>retry one</p><p>retry two</p>"), "retry");
    root.querySelector("p")!.append("x");
    await settle();
    find.next();
    expect(find.getSnapshot().current).toBe(1);
    await nextFrame();
    await settle();
    expect(find.getSnapshot().current).toBe(1);
  });

  it("treats text directly in a closed details as hidden: not at the pane's top, opened to reveal", async () => {
    layOut({ start: -50, More: -40, "bare retry": 5, "gone by": -15, "a retry": 5 });
    vi.spyOn(HTMLDetailsElement.prototype, "getBoundingClientRect").mockReturnValue(rect(-40));
    const root = await start(
      item(
        "a",
        paragraphs("start") +
          "<details><summary>More</summary>bare retry</details>" +
          paragraphs("gone by", "a retry"),
      ),
      "retry",
    );
    const details = root.querySelector("details")!;
    expect(find.ranges().current?.startContainer.textContent).toBe("a retry");
    expect(details.open).toBe(false);
    find.prev();
    expect(find.ranges().current?.startContainer.textContent).toBe("bare retry");
    expect(details.open).toBe(true);
  });

  it("opens collapsed content around a match before revealing it", async () => {
    const root = makeRoot(
      item(
        "a",
        "<details><summary>retry</summary><p>retry</p></details>" +
          "<ul data-find-collapsed hidden><li>retry</li></ul>",
      ),
    );
    const list = root.querySelector("ul")!;
    root.addEventListener(FIND_EXPAND_EVENT, () => list.removeAttribute("hidden"));
    const details = root.querySelector("details")!;
    const seen: [boolean, boolean][] = [];
    find.attach(root, () => seen.push([details.open, list.hasAttribute("hidden")]));
    find.open();
    find.typed(plainQuery("retry"));
    await settle();
    find.next();
    find.next();
    // The summary shows already; its details open for what is inside.
    expect(seen).toEqual([
      [false, true],
      [true, true],
      [true, false],
    ]);
  });

  it("never applies the answer to an older query, a closed bar or a detached pane", async () => {
    const answers: ((found: TextMatches) => void)[] = [];
    const signals: AbortSignal[] = [];
    const late = (): void => {
      vi.mocked(matchTexts).mockImplementationOnce((_query, _texts, options) => {
        signals.push(options!.signal!);
        return new Promise((resolve) => answers.push(resolve));
      });
    };
    const found: TextMatches = { spans: [[{ start: 0, end: 5 }]], timedOut: true };
    const root = makeRoot(item("a", "<p>retry</p>"));
    const detach = find.attach(root, reveal);
    find.open();
    late();
    find.typed(plainQuery("/r/"));
    late();
    find.typed(plainQuery("/re/"));
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    answers[0]!(found);
    await settle();
    expect(find.getSnapshot()).toMatchObject({ matches: [], timedOut: false });
    find.close();
    expect(signals[1]!.aborted).toBe(true);
    answers[1]!(found);
    late();
    find.open();
    detach();
    expect(signals[2]!.aborted).toBe(true);
    answers[2]!(found);
    await settle();
    expect(find.getSnapshot()).toMatchObject({ matches: [], timedOut: false });
    expect(reveal).not.toHaveBeenCalled();
  });

  it("reads again when the page changes before the answer, and still goes to the match", async () => {
    const root = makeRoot(item("a", "<p>a long retry</p>"));
    find.attach(root, reveal);
    find.open();
    vi.mocked(matchTexts).mockImplementationOnce(() => {
      const answer = Promise.resolve({ spans: [[{ start: 7, end: 12 }]], timedOut: false });
      // Just ahead of the answer, so the observer hasn't been told when it lands.
      void answer.then(() => (root.querySelector("p")!.firstChild!.nodeValue = "retry"));
      return answer;
    });
    find.typed(plainQuery("retry"));
    await vi.waitFor(() => expect(find.getSnapshot().current).toBe(0));
    expect(find.ranges().current?.toString()).toBe("retry");
    expect(reveal).toHaveBeenCalledOnce();
  });

  it("says when time ran out and when matching failed", async () => {
    vi.mocked(matchTexts).mockResolvedValueOnce({
      spans: [[{ start: 0, end: 5 }]],
      timedOut: true,
    });
    await start(item("a", "<p>retry</p>"), "/a/");
    expect(find.getSnapshot()).toMatchObject({ timedOut: true, failed: false, current: 0 });
    vi.mocked(matchTexts).mockRejectedValueOnce(new TextMatchError("no worker"));
    find.typed(plainQuery("/b/"));
    await settle();
    expect(find.getSnapshot()).toMatchObject({
      timedOut: false,
      failed: true,
      matches: [],
      current: -1,
    });
  });

  it("watches the page only while attached and open", () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const detach = find.attach(makeRoot(item("a", "<p>retry</p>")), reveal);
    find.typed(plainQuery("retry"));
    expect(observe).not.toHaveBeenCalled();
    expect(matchTexts).not.toHaveBeenCalledWith(plainQuery("retry"), ["retry"], expect.anything());
    find.open();
    expect(observe).toHaveBeenCalledOnce();
    find.close();
    expect(disconnect).toHaveBeenCalledOnce();
    find.open();
    detach();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  it("asks for the focus each time it is opened", () => {
    find.open();
    find.open();
    expect(find.getSnapshot()).toMatchObject({ open: true, focusSeq: 2 });
  });
});
