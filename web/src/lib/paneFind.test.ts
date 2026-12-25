import { plainQuery } from "@purr/search-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { beginNav, currentNav, resetNav } from "../navTransaction.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { createPaneFind, displayedBlocks, type PaneFind } from "./paneFind.ts";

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

  it("ends even when every change of the bar changes the page", async () => {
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
    expect(outcome.mock.calls).toEqual([["landed"]]);
    expect(shown).toHaveLength(1);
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
