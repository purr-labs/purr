import { afterEach, describe, expect, it } from "vitest";

import { chunkRanges } from "./largeDiff.ts";
import type { CapturedContext } from "./panels.ts";
import { holdsReaderAnchor, isPinned } from "./pin.ts";

const el = (html: string): HTMLElement => {
  const div = document.createElement("div");
  div.innerHTML = html;
  document.body.append(div);
  return div;
};

/** A row fixture, parsed inside a real `<tbody>` — a bare `<tr>` outside table
 * context does not parse the way a chunk's rows actually live in the DOM. */
const chunk = (html: string): HTMLElement => {
  const table = document.createElement("table");
  const tbody = document.createElement("tbody");
  tbody.innerHTML = html;
  table.append(tbody);
  document.body.append(table);
  return tbody;
};

afterEach(() => {
  // Focus and appended fixtures must not leak between tests: `isPinned`'s
  // whole first branch is about what currently holds focus.
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  document.body.innerHTML = "";
});

describe("isPinned", () => {
  it("an element holding nothing pin-worthy is not pinned", () => {
    expect(isPinned(el("<span>hello</span>"))).toBe(false);
  });

  it("pins an element that holds focus", () => {
    const host = el('<button id="b">x</button>');
    host.querySelector<HTMLButtonElement>("#b")!.focus();
    expect(isPinned(host)).toBe(true);
  });

  it("does not treat the document body itself as focus held inside", () => {
    // jsdom's activeElement defaults to <body> when nothing else has focus —
    // that must not make every element in the document look pinned.
    expect(document.activeElement).toBe(document.body);
    expect(isPinned(el("<span>hello</span>"))).toBe(false);
  });

  // One test per `data-pin` source ("Pins derived from the DOM"). These fixtures
  // mirror exactly what DiffPane.tsx renders for each source.
  it("pins the composer (a comment-card draft carrying data-pin)", () => {
    expect(
      isPinned(chunk('<tr><td><div class="comment-card draft" data-pin=""></div></td></tr>')),
    ).toBe(true);
  });

  it("pins the note form", () => {
    expect(isPinned(el('<div class="comment-card draft note-form" data-pin=""></div>'))).toBe(true);
  });

  it("pins an open edit draft", () => {
    expect(isPinned(el('<div class="comment-card" data-pin="true"></div>'))).toBe(true);
  });

  it("does not pin a closed (non-editing) comment card", () => {
    expect(isPinned(el('<div class="comment-card"></div>'))).toBe(false);
  });

  it("pins the reply box", () => {
    expect(isPinned(el('<div class="reply-box" data-pin=""></div>'))).toBe(true);
  });

  it("pins the focused row", () => {
    expect(isPinned(chunk('<tr data-pin="true"></tr>'))).toBe(true);
  });

  it("pins the flashed row", () => {
    expect(isPinned(chunk('<tr class="note-flash" data-pin="true"></tr>'))).toBe(true);
  });

  it("pins the open blame popover's host", () => {
    expect(
      isPinned(el('<button class="blame-button" data-blame-open="true" data-pin="true"></button>')),
    ).toBe(true);
  });

  it("does not pin a blame trigger whose popover is closed", () => {
    expect(isPinned(el('<button class="blame-button"></button>'))).toBe(false);
  });
});

const ranges = chunkRanges(
  Array.from({ length: 100 }, (_, i) => ({ left: null, right: i + 101 })), // RIGHT:101..200
);

const place = (partial: Partial<CapturedContext>): CapturedContext => ({
  focusLine: null,
  focusedOffsetTop: null,
  focusedInView: false,
  focusedSectionPath: null,
  anchors: [],
  ...partial,
});

describe("holdsReaderAnchor", () => {
  it("holds the row under the headers while no row is on screen", () => {
    const covered = { key: "RIGHT:160", sectionPath: "a.ts", offsetTop: 0 };
    expect(holdsReaderAnchor(el("<div></div>"), "a.ts", ranges, place({ covered }))).toBe(true);
    expect(holdsReaderAnchor(el("<div></div>"), "b.ts", ranges, place({ covered }))).toBe(false);
  });

  it("holds nothing with no captured place", () => {
    expect(holdsReaderAnchor(el("<div></div>"), "a.ts", ranges, null)).toBe(false);
  });

  it("holds the place's focus line, scoped to its section", () => {
    expect(
      holdsReaderAnchor(el("<div></div>"), "a.ts", ranges, place({ focusLine: "RIGHT:140" })),
    ).toBe(true);
    expect(
      holdsReaderAnchor(
        el("<div></div>"),
        "a.ts",
        ranges,
        place({ focusLine: "RIGHT:140", focusedSectionPath: "b.ts" }),
      ),
    ).toBe(false);
    expect(
      holdsReaderAnchor(el("<div></div>"), "a.ts", ranges, place({ focusLine: "RIGHT:999" })),
    ).toBe(false);
  });

  it("holds an anchor in range, scoped to its section", () => {
    expect(
      holdsReaderAnchor(
        el("<div></div>"),
        "a.ts",
        ranges,
        place({ anchors: [{ key: "RIGHT:160", sectionPath: "a.ts", offsetTop: 0 }] }),
      ),
    ).toBe(true);
    expect(
      holdsReaderAnchor(
        el("<div></div>"),
        "a.ts",
        ranges,
        place({ anchors: [{ key: "RIGHT:160", sectionPath: "b.ts", offsetTop: 0 }] }),
      ),
    ).toBe(false);
  });

  it("holds an open thread card by id, scoped to its section", () => {
    const withThread = el('<div data-thread-id="T_1"></div>');
    expect(
      holdsReaderAnchor(
        withThread,
        "a.ts",
        ranges,
        place({ thread: { id: "T_1", sectionPath: null, offsetTop: 0 } }),
      ),
    ).toBe(true);
    const withoutThread = el("<div></div>");
    expect(
      holdsReaderAnchor(
        withoutThread,
        "a.ts",
        ranges,
        place({ thread: { id: "T_1", sectionPath: null, offsetTop: 0 } }),
      ),
    ).toBe(false);
  });
});
