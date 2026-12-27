import { plainQuery } from "@purr/search-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { beginNav, currentNav, resetNav } from "../navTransaction.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { createPaneFind, displayedBlocks, MAX_FIND_MATCHES, type PaneFind } from "./paneFind.ts";

/** What a reveal showed: whether its text was still in the page, and which paragraph it was in. */
interface Shown {
  readonly connected: boolean;
  readonly paragraph: number;
}

let root: HTMLElement;
let find: PaneFind<number>;
let detach: () => void;
let shown: Shown[];

const render = (): void => {
  root.innerHTML = "<p>retry</p><p>retry</p><p>retry</p>";
};
const attach = (): void => {
  detach = find.attach({
    id: "a",
    root,
    scroller: root.parentElement!,
    top: () => 0,
    reveal: ({ startContainer }) =>
      shown.push({
        connected: startContainer.isConnected,
        paragraph: [...root.children].indexOf(startContainer.parentElement!),
      }),
    locate: (block, blocks) => ({
      match: { block, start: 0 },
      origin: blocks[block]!.range({ start: 0, end: 5 }),
      around: () => null,
      item: null,
    }),
  });
};
const goTo = (block: number): void =>
  find.reveal({ locator: fixtureRef.locator, id: "a", to: block, spec: plainQuery("retry") });
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 120));

beforeEach(() => {
  resetUi({ pr: fixtureRef });
  const scroller = document.createElement("div");
  root = document.createElement("div");
  scroller.append(root);
  document.body.append(scroller);
  render();
  shown = [];
  find = createPaneFind<number>({
    blocks: (searched) => displayedBlocks(searched, "a"),
    touches: () => true,
    opensOnOthers: true,
  });
  attach();
});
afterEach(() => {
  find.leave();
  detach();
  resetNav();
  document.body.replaceChildren();
});

describe("more matches than are kept", () => {
  const dense = `<p>${"retry ".repeat(MAX_FIND_MATCHES + 5)}</p>`;

  /** The paragraph the current match is in, and what is marked. */
  const now = () => {
    const { all, current } = find.ranges();
    const inside = current?.startContainer.parentElement;
    return { paragraph: inside ? [...root.children].indexOf(inside) : -1, marks: all.length };
  };
  const type = async (query: string): Promise<void> => {
    find.open();
    find.typed(plainQuery(query));
    await settle();
  };

  it("keeps the first, and says there are more", async () => {
    root.innerHTML = dense;
    await type("retry");
    expect(find.getSnapshot()).toMatchObject({ capped: true, current: 0 });
    expect(now()).toEqual({ paragraph: 0, marks: MAX_FIND_MATCHES });
  });

  it("keeps the one gone to, and those before it in their order", async () => {
    root.innerHTML = `${dense}<p>retry</p><p>retry</p>`;
    goTo(2);
    await settle();
    expect(shown).toEqual([{ connected: true, paragraph: 2 }]);
    expect(find.getSnapshot()).toMatchObject({ capped: true, current: MAX_FIND_MATCHES - 1 });
    expect(now()).toEqual({ paragraph: 2, marks: MAX_FIND_MATCHES });
    // From the last one it wraps to the first, and back.
    find.next();
    expect(now().paragraph).toBe(0);
    expect(find.getSnapshot().current).toBe(0);
    find.prev();
    expect(now().paragraph).toBe(2);
    find.prev();
    expect(now().paragraph).toBe(0);
    expect(find.getSnapshot().current).toBe(MAX_FIND_MATCHES - 2);
  });

  it.each<[string, () => void]>([
    ["goes", () => root.firstElementChild!.remove()],
    ["arrives", () => root.prepend(document.createElement("p"), "retry")],
    [
      "goes as the text is written again",
      () => {
        root.innerHTML = root.innerHTML.replace("<p>before</p>", "");
      },
    ],
  ])("stays on it when a block before it %s", async (_name, change) => {
    root.innerHTML = `<p>before</p>${dense}<p>one retry</p><p>retry two</p><p>retry</p>${dense}`;
    const target = (): Element => [...root.children].find((p) => p.textContent === "retry two")!;
    goTo(3);
    await settle();
    expect(now().paragraph).toBe(3);
    change();
    await settle();
    expect(find.getSnapshot().capped).toBe(true);
    expect(find.ranges().current?.startContainer.parentElement).toBe(target());
  });

  it.each([
    ["few", ""],
    ["more than are kept", dense],
  ])("stays on one of equal blocks when some before it go, of %s", async (_name, rest) => {
    root.innerHTML = "<p>retry</p>".repeat(8) + rest;
    const target = root.children[3]!;
    goTo(3);
    await settle();
    root.firstElementChild!.remove();
    root.firstElementChild!.remove();
    await settle();
    expect(find.ranges().current?.startContainer.parentElement).toBe(target);
  });

  it("types from the place it is at, not from the beginning", async () => {
    root.innerHTML = `${dense}<p>deep retry x</p>${dense}`;
    goTo(1);
    await settle();
    // `goTo` lands on "deep"'s block; typing starts from there.
    await type("e");
    expect(now().paragraph).toBe(1);
    expect(find.getSnapshot().capped).toBe(true);
  });

  it("says nothing of a limit that is only reached", async () => {
    root.innerHTML = `<p>${"retry ".repeat(MAX_FIND_MATCHES)}</p>`;
    find.open();
    find.typed(plainQuery("retry"));
    await settle();
    expect(find.getSnapshot().capped).toBe(false);
  });
});

describe("a reveal whose bar changes the page as it opens", () => {
  /** Runs `change` each time the find tells of the bar, the first time or every time. */
  const whenTold = (change: () => void, always = false): void => {
    let done = false;
    find.subscribe(() => {
      if (!find.getSnapshot().open || (done && !always)) return;
      done = true;
      change();
    });
  };

  it("goes to the match in the text that replaced what was read", async () => {
    whenTold(render);
    goTo(2);
    const outcome = vi.fn();
    void currentNav()!.done.then(outcome);
    await settle();
    expect(shown).toEqual([{ connected: true, paragraph: 2 }]);
    expect(find.getSnapshot()).toMatchObject({ open: true, current: 2, destination: null });
    expect(outcome.mock.calls).toEqual([["landed"]]);
  });

  it("goes to it in a pane that was attached again", async () => {
    whenTold(() => {
      detach();
      render();
      attach();
    });
    goTo(2);
    await settle();
    expect(shown).toEqual([{ connected: true, paragraph: 2 }]);
  });

  it("fails, and goes nowhere, when every change of the bar changes the page", async () => {
    // Its own publishing would call it again within itself.
    let inside = false;
    whenTold(() => {
      if (inside) return;
      inside = true;
      render();
      inside = false;
    }, true);
    goTo(2);
    const outcome = vi.fn();
    void currentNav()!.done.then(outcome);
    await settle();
    expect(outcome.mock.calls).toEqual([["failed"]]);
    expect(shown).toEqual([]);
    expect(find.getSnapshot().open).toBe(true);
  });

  it("fails on a second change, and leaves the bar on the first match from the top", async () => {
    goTo(1);
    await settle();
    expect(shown.splice(0)).toHaveLength(1);
    let changes = 0;
    find.subscribe(() => {
      if (find.getSnapshot().destination || changes === 2) return;
      changes++;
      render();
    });
    goTo(2);
    const outcome = vi.fn();
    void currentNav()!.done.then(outcome);
    await settle();
    expect(changes).toBe(2);
    expect(outcome.mock.calls).toEqual([["failed"]]);
    expect(shown).toEqual([]);
    expect(find.getSnapshot()).toMatchObject({ open: true, current: 0 });
    expect(find.ranges().all.map((range) => range.toString())).toEqual(["retry", "retry", "retry"]);
  });

  it("gives up for a navigation begun before it is read again", async () => {
    whenTold(render);
    find.subscribe(() => {
      if (!find.getSnapshot().open || shown.length > 0) return;
      queueMicrotask(() => {
        if (currentNav()?.kind === "jump") beginNav("step", { record: false, departure: null });
      });
    });
    goTo(2);
    await settle();
    expect(shown).toEqual([]);
    expect(find.getSnapshot().destination).toBeNull();
  });
});
