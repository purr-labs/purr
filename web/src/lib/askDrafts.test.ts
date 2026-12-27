import { describe, expect, it } from "vitest";

import {
  askedBy,
  canAsk,
  EMPTY_ASK,
  EMPTY_DRAFT,
  withDraft,
  withoutPlace,
  withPlace,
  type AskDraft,
} from "./askDrafts.ts";

const REVS = { left: "a", right: "b" };
const at = (line: number) => ({ path: "src/a.ts", right: { from: line, to: line }, revs: REVS });

const draftOf = (count: number): AskDraft =>
  Array.from({ length: count }, (_, index) => at(index + 1)).reduce(
    (draft, place) => withPlace(draft, place, "head", ""),
    EMPTY_DRAFT,
  );

describe("withPlace", () => {
  it("adds lines, and what was typed about them on a line of its own", () => {
    const one = withPlace(EMPTY_DRAFT, at(1), "c:1", " Is this safe? ");
    expect(one).toEqual({ text: "Is this safe?", places: [at(1)], scope: "c:1" });
    expect(withPlace({ ...one, text: "Is this safe?\n" }, at(2), "head", "And this?")).toEqual({
      text: "Is this safe?\nAnd this?",
      places: [at(1), at(2)],
      scope: "c:1",
    });
    expect(withPlace(one, at(2), "head", "").text).toBe("Is this safe?");
  });

  it("does not add the same lines twice, but keeps what was typed", () => {
    const one = withPlace(EMPTY_DRAFT, at(1), "head", "Why?");
    const same = { revs: { right: "b", left: "a" }, right: { to: 1, from: 1 }, path: "src/a.ts" };
    expect(withPlace(one, same, "head", "Really?")).toEqual({ ...one, text: "Why?\nReally?" });
    // The same numbers in another version are other lines.
    expect(
      withPlace(one, { ...at(1), revs: { left: "a", right: "c" } }, "head", "").places,
    ).toHaveLength(2);
  });

  it("takes 20 places, and past that nothing", () => {
    const full = draftOf(20);
    expect(full.places).toHaveLength(20);
    expect(withPlace(full, at(21), "head", "More")).toBe(full);
    expect(withPlace(full, at(20), "head", "More").text).toBe("More");
  });
});

it("without any place left it is about the whole change again", () => {
  const two = withPlace(withPlace(EMPTY_DRAFT, at(1), "c:1", "Why?"), at(2), "c:1", "");
  const one = withoutPlace(two, at(1));
  expect(one).toEqual({ text: "Why?", places: [at(2)], scope: "c:1" });
  expect(withoutPlace({ ...one, apart: "older" }, at(2))).toEqual({
    text: "Why?",
    places: [],
    scope: null,
  });
});

it("there is something to ask with text or lines, never with lines that are lost", () => {
  expect(canAsk(EMPTY_DRAFT, [])).toBe(false);
  expect(canAsk({ ...EMPTY_DRAFT, text: " \n" }, [])).toBe(false);
  expect(canAsk({ ...EMPTY_DRAFT, text: "Why?" }, [])).toBe(true);
  expect(canAsk(draftOf(2), [false, false])).toBe(true);
  expect(canAsk({ ...draftOf(2), text: "Why?" }, [false, true])).toBe(false);
});

it("two drafts ask the same when their text, lines and view are", () => {
  const draft = { ...draftOf(2), text: "Why?" };
  expect(askedBy({ ...draft, text: " Why?\n", apart: "over" })).toBe(askedBy(draft));
  expect(askedBy({ ...draft, text: "Why not?" })).not.toBe(askedBy(draft));
  expect(askedBy({ ...draft, scope: "c:1" })).not.toBe(askedBy(draft));
  expect(askedBy(withoutPlace(draft, at(1)))).not.toBe(askedBy(draft));
});

it("keeps a draft for each question, and none that says nothing", () => {
  const some = withDraft(EMPTY_ASK, "c1", { ...EMPTY_DRAFT, text: "Why?" });
  const both = withDraft(some, "", draftOf(1));
  expect(Object.keys(both.drafts)).toEqual(["c1", ""]);
  expect(withDraft(both, "c1", EMPTY_DRAFT).drafts).toEqual({ "": draftOf(1) });
});
