import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createConversationFind,
  displayedBlocks,
  FIND_EXPAND_EVENT,
  paintMatches,
  type ConversationFind,
} from "./conversationFind.ts";
import { matchTexts, TextMatchError, type TextMatches } from "./textMatch.ts";

vi.mock("./textMatch.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./textMatch.ts")>();
  return { ...actual, matchTexts: vi.fn(actual.matchTexts) };
});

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

const texts = (html: string): string[] => displayedBlocks(makeRoot(html)).map(({ text }) => text);

const rect = (top: number, height = 10): DOMRect => new DOMRect(0, top, 100, height);

/** Enough turns for an inline answer to land. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const nextFrame = (): Promise<void> =>
  new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });

let find: ConversationFind;
const reveal = vi.fn<(range: Range) => void>();

const start = async (html: string, query: string): Promise<HTMLElement> => {
  const root = makeRoot(html);
  find.attach(root, reveal);
  find.open();
  find.typed(query);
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
    const [block, ...rest] = displayedBlocks(root);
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
    const [block] = displayedBlocks(makeRoot(item("a", "<p>🙂 retry</p>")));
    expect(block?.range({ start: 3, end: 8 }).toString()).toBe("retry");
  });

  it("collapses whitespace as displayed, outside pre", () => {
    const root = makeRoot(item("a", "<p>\n  retry\n  the <b> limit</b> </p><pre>a\n  b</pre>"));
    const [paragraph, pre] = displayedBlocks(root);
    expect(paragraph?.text).toBe("retry the limit");
    expect(paragraph?.range({ start: 6, end: 15 }).toString()).toBe("the  limit");
    expect(pre?.text).toBe("a\n  b");
    expect(pre?.range({ start: 4, end: 5 }).toString()).toBe("b");
  });

  it("keeps a word's edge where only the layout shows one", () => {
    const [block] = displayedBlocks(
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
    expect(displayedBlocks(root)).toEqual([]);
    expect(displayedBlocks(root, "doc").map((block) => [block.item, block.text])).toEqual([
      ["doc", "one"],
      ["doc", "two"],
    ]);
  });
});

describe("paintMatches", () => {
  class HighlightStub extends Set<AbstractRange> {
    priority = 0;
  }
  const stubHighlights = (): Map<string, HighlightStub> => {
    const registry = new Map<string, HighlightStub>();
    vi.stubGlobal("Highlight", HighlightStub);
    vi.stubGlobal("CSS", { highlights: registry });
    return registry;
  };
  const range = (): Range => document.createRange();

  it("keeps several names painted, and undoes only its own", () => {
    const registry = stubHighlights();
    vi.spyOn(navigator, "vendor", "get").mockReturnValue("Google Inc.");
    const [a, b, c] = [range(), range(), range()];
    const undoOne = paintMatches("one", [a, b], b);
    const undoTwo = paintMatches("two", [c], null);
    expect([...registry.get("one")!]).toEqual([a, b]);
    expect([...registry.get("one-current")!]).toEqual([b]);
    expect(registry.get("one-current")!.priority).toBeGreaterThan(registry.get("one")!.priority);
    undoOne();
    expect([...registry.keys()]).toEqual(["two", "two-current"]);
    // Painted again before the older paint is undone.
    const undoNewer = paintMatches("two", [a], a);
    undoTwo();
    expect([...registry.get("two")!]).toEqual([a]);
    undoNewer();
    expect(registry.size).toBe(0);
  });

  it("leaves painting to the overlay on WebKit, which mispaints highlights on macOS", () => {
    const registry = stubHighlights();
    vi.spyOn(navigator, "vendor", "get").mockReturnValue("Apple Computer, Inc.");
    paintMatches("one", [range()], null);
    expect(registry.size).toBe(0);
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
    const tops = new Map([
      ["retry 1", -20],
      ["retry 2", -10],
      ["none", -5],
      ["retry 3", 5],
    ]);
    const boxOf = function (this: Range): DOMRect {
      return rect(tops.get(this.toString())!);
    };
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(boxOf);
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only its length is read
      return [boxOf.call(this)] as unknown as DOMRectList;
    });
    const html = [...tops.keys()].map((text) => `<p>${text}</p>`).join("");
    await start(item("a", html), "retry");
    expect(find.getSnapshot().current).toBe(2);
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

  it("steps from the matches shown while a changed page waits to be read", async () => {
    const root = await start(item("b", "<p>retry one</p><p>retry two</p>"), "retry");
    root.append("x");
    await settle();
    find.next();
    expect(find.getSnapshot().current).toBe(1);
    await nextFrame();
    await settle();
    expect(find.getSnapshot().current).toBe(1);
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
    find.typed("retry");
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
    find.typed("/r/");
    late();
    find.typed("/re/");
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
    find.typed("retry");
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
    find.typed("/b/");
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
    find.typed("retry");
    expect(observe).not.toHaveBeenCalled();
    expect(matchTexts).not.toHaveBeenCalledWith("retry", ["retry"], expect.anything());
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
