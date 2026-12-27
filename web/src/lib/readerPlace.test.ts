import { describe, expect, it } from "vitest";

import {
  INITIAL_PLACE,
  cutPlace,
  isPaneScrollKey,
  step,
  type HeldPlace,
  type PlaceEvent,
  type PlaceState,
} from "./readerPlace.ts";

/** Runs events in order from `from`, returning the final state and every command. */
const run = (
  events: [PlaceEvent, number][],
  from: PlaceState = INITIAL_PLACE,
): { state: PlaceState; commands: string[] } => {
  let state = from;
  const commands: string[] = [];
  for (const [event, now] of events) {
    const next = step(state, event, now);
    state = next.state;
    commands.push(next.command);
  }
  return { state, commands };
};

const placed: PlaceState = { ...INITIAL_PLACE, hasPlace: true };

describe("readerPlace", () => {
  it("captures on a reader scroll and on focus while no session is open", () => {
    expect(run([[{ kind: "scroll", scrollTop: 100 }, 0]]).commands).toEqual(["capture"]);
    expect(run([[{ kind: "focus" }, 0]]).commands).toEqual(["capture"]);
  });

  it("records a capture as having a place", () => {
    expect(run([[{ kind: "captured" }, 0]]).state.hasPlace).toBe(true);
  });

  it("an intent opens a session and aligns; one with no place centres the focused line", () => {
    const opened = run([[{ kind: "intent", windowMs: 600 }, 1000]], placed);
    expect(opened.commands).toEqual(["align"]);
    expect(opened.state.session).toEqual({ until: 1600 });
    expect(run([[{ kind: "intent", windowMs: 600 }, 0]]).commands).toEqual(["centre-focus"]);
  });

  it("a second intent extends the session, never shortens it", () => {
    const { state } = run(
      [
        [{ kind: "intent", windowMs: 4000 }, 0],
        [{ kind: "intent", windowMs: 600 }, 100],
      ],
      placed,
    );
    expect(state.session).toEqual({ until: 4000 });
  });

  it("content changes align during a session and capture outside one", () => {
    expect(
      run(
        [
          [{ kind: "intent", windowMs: 600 }, 0],
          [{ kind: "content-resized" }, 100],
        ],
        placed,
      ).commands,
    ).toEqual(["align", "align"]);
    expect(run([[{ kind: "content-resized" }, 0]], placed).commands).toEqual(["capture"]);
  });

  it("during a session, the pane's own scroll and the browser's clamp to shrunken content leave it open", () => {
    const { state, commands } = run(
      [
        [{ kind: "intent", windowMs: 4000 }, 0],
        [{ kind: "aligned", scrollTop: 500 }, 1],
        [{ kind: "scroll", scrollTop: 500 }, 100],
        [{ kind: "scroll", scrollTop: 420, clamped: true }, 200],
      ],
      placed,
    );
    expect(commands).toEqual(["align", "none", "none", "none"]);
    expect(state.session).not.toBeNull();
  });

  it("any other scroll during a session ends it and re-captures: focus or find took the reader there", () => {
    const { state, commands } = run(
      [
        [{ kind: "intent", windowMs: 4000 }, 0],
        [{ kind: "awaiting-data" }, 0],
        [{ kind: "aligned", scrollTop: 500 }, 1],
        [{ kind: "scroll", scrollTop: 1400 }, 100],
        [{ kind: "tick" }, 116],
        [{ kind: "data-arrived", windowMs: 600 }, 200],
      ],
      placed,
    );
    expect(commands).toEqual(["align", "none", "none", "capture", "none", "none"]);
    expect(state.session).toBeNull();
  });

  it("a gesture ends the session; the scroll that follows re-captures", () => {
    expect(
      run(
        [
          [{ kind: "intent", windowMs: 4000 }, 0],
          [{ kind: "gesture" }, 100],
          [{ kind: "scroll", scrollTop: 900 }, 110],
        ],
        placed,
      ).commands,
    ).toEqual(["align", "none", "capture"]);
  });

  it("every event closes a lapsed session first: a later keyboard scroll re-captures (the stale-capture bug)", () => {
    const { commands, state } = run(
      [
        [{ kind: "intent", windowMs: 600 }, 0],
        [{ kind: "aligned", scrollTop: 500 }, 16],
        // No frame ran after convergence; the reader scrolls by keyboard later.
        [{ kind: "scroll", scrollTop: 3500 }, 5000],
      ],
      placed,
    );
    expect(commands.at(-1)).toBe("capture");
    expect(state.session).toBeNull();
  });

  it("the pane's own write is not a reader scroll, so the place keeps its intended offsets (the rounding bug)", () => {
    const events: [PlaceEvent, number][] = [];
    let t = 0;
    for (let i = 0; i < 6; i++) {
      events.push([{ kind: "intent", windowMs: 600 }, t]);
      events.push([{ kind: "aligned", scrollTop: 1000 + (i % 2) }, t + 16]);
      events.push([{ kind: "tick" }, t + 700]);
      // The scroll event the write causes, after the session lapsed.
      events.push([{ kind: "scroll", scrollTop: 1000 + (i % 2) }, t + 710]);
      t += 1000;
    }
    const { commands } = run(events, placed);
    expect(commands.filter((c) => c === "capture")).toEqual([]);
  });

  it("ticks align while the session is open and close it once the window passes", () => {
    const { commands, state } = run(
      [
        [{ kind: "intent", windowMs: 600 }, 0],
        [{ kind: "tick" }, 300],
        [{ kind: "tick" }, 700],
      ],
      placed,
    );
    expect(commands).toEqual(["align", "align", "none"]);
    expect(state.session).toBeNull();
  });

  it("a focus click during a session re-captures: the reader chose a new place", () => {
    expect(
      run(
        [
          [{ kind: "intent", windowMs: 4000 }, 0],
          [{ kind: "focus" }, 100],
        ],
        placed,
      ).commands,
    ).toEqual(["align", "capture"]);
  });

  it("extend opens or renews a session without aligning (a drag frame: its re-wrap is aligned when the observer sees it)", () => {
    const opened = run([[{ kind: "extend", windowMs: 600 }, 1000]], placed);
    expect(opened.commands).toEqual(["none"]);
    expect(opened.state.session).toEqual({ until: 1600 });
    const renewed = run(
      [
        [{ kind: "intent", windowMs: 600 }, 0],
        [{ kind: "extend", windowMs: 600 }, 500],
        [{ kind: "content-resized" }, 900],
      ],
      placed,
    );
    expect(renewed.commands).toEqual(["align", "none", "align"]);
    expect(renewed.state.session).toEqual({ until: 1100 });
  });

  it("a settled idle resize captures only while no session is open (I3)", () => {
    expect(run([[{ kind: "settled" }, 0]], placed).commands).toEqual(["capture"]);
    expect(
      run(
        [
          [{ kind: "intent", windowMs: 4000 }, 0],
          [{ kind: "settled" }, 16],
        ],
        placed,
      ).commands,
    ).toEqual(["align", "none"]);
  });

  it("data that arrives after its session lapsed is aligned, if the reader has not moved since (I2)", () => {
    const late = run(
      [
        [{ kind: "intent", windowMs: 4000 }, 0],
        [{ kind: "awaiting-data" }, 0],
        [{ kind: "data-arrived", windowMs: 600 }, 5000],
      ],
      placed,
    );
    expect(late.commands.at(-1)).toBe("align");
    // It opens a short window, so the rows that land with it are aligned too.
    expect(late.state.session).not.toBeNull();
    expect(late.state.awaitingData).toBe(false);
  });

  it("data that arrives inside its session is left to the session", () => {
    const { commands, state } = run(
      [
        [{ kind: "intent", windowMs: 4000 }, 0],
        [{ kind: "awaiting-data" }, 0],
        [{ kind: "data-arrived", windowMs: 600 }, 1000],
      ],
      placed,
    );
    expect(commands.at(-1)).toBe("none");
    expect(state.awaitingData).toBe(false);
  });

  it("the reader moving on (a gesture, a scroll, a focus) cancels the wait for data", () => {
    for (const moved of [
      { kind: "gesture" },
      { kind: "focus" },
      { kind: "scroll", scrollTop: 900 },
    ] as const) {
      const { commands } = run(
        [
          [{ kind: "intent", windowMs: 4000 }, 0],
          [{ kind: "awaiting-data" }, 0],
          [moved, 4500],
          [{ kind: "data-arrived", windowMs: 600 }, 5000],
        ],
        placed,
      );
      expect(commands.at(-1), moved.kind).toBe("none");
    }
  });

  // Any change to a file's code-row model (context spliced around a hidden
  // thread, a diff refetched after a push) is the machine's to hold: the
  // rows moved under the reader.
  it("a row-model change opens a session and aligns, with no focus centring when there is no place", () => {
    const opened = run([[{ kind: "rows-changed", windowMs: 600 }, 1000]], placed);
    expect(opened.commands).toEqual(["align"]);
    expect(opened.state.session).toEqual({ until: 1600, withRows: true });
    const nowhere = run([[{ kind: "rows-changed", windowMs: 600 }, 1000]]);
    expect(nowhere.commands).toEqual(["none"]);
    expect(nowhere.state.session).toBeNull();
  });

  it("a row-model change inside a session renews it and aligns at the next frame (a change of equal height resizes nothing)", () => {
    const { state, commands } = run(
      [
        [{ kind: "intent", windowMs: 600 }, 0],
        [{ kind: "rows-changed", windowMs: 600 }, 500],
      ],
      placed,
    );
    expect(commands).toEqual(["align", "align-next-frame"]);
    expect(state.session).toEqual({ until: 1100, withRows: true });
  });

  it("changed rows are awaited through a dock's hold and any later intent, until the frames converge", () => {
    const { state } = run(
      [
        [{ kind: "rows-changed", windowMs: 600 }, 0],
        [{ kind: "hold", windowMs: 600, scrollTop: 0 }, 100],
        [{ kind: "extend", windowMs: 600 }, 200],
        [{ kind: "intent", windowMs: 600 }, 300],
      ],
      placed,
    );
    expect(state.session).toEqual({ until: 900, withRows: true });
    expect(step(state, { kind: "converged" }, 400).state.session).toEqual({ until: 900 });
  });

  it("the reader's gesture ends a row-model session like any other", () => {
    const { state } = run(
      [
        [{ kind: "rows-changed", windowMs: 600 }, 0],
        [{ kind: "gesture" }, 100],
      ],
      placed,
    );
    expect(state.session).toBeNull();
  });

  it("navigation clears the place and the session", () => {
    const { state } = run(
      [
        [{ kind: "intent", windowMs: 4000 }, 0],
        [{ kind: "navigate" }, 100],
      ],
      placed,
    );
    expect(state).toEqual({ ...INITIAL_PLACE, cancellations: 1 });
  });

  it("a viewport that changed height goes back to the held position, in a hold only", () => {
    const resized: PlaceEvent = { kind: "viewport-resized", withContent: false };
    const held = run(
      [
        [hold(40), 0],
        [resized, 100],
        [resized, 700],
      ],
      placed,
    );
    expect(held.commands).toEqual(["none", "hold-position", "none"]);
    expect(
      run(
        [
          [{ kind: "intent", windowMs: 600 }, 0],
          [resized, 9],
        ],
        placed,
      ).commands,
    ).toEqual(["align", "none"]);
  });
});

const hold = (scrollTop: number): PlaceEvent => ({ kind: "hold", windowMs: 600, scrollTop });

describe("the held position", () => {
  const after = (...events: PlaceEvent[]): number | null =>
    run([[hold(40), 0], ...events.map((event): [PlaceEvent, number] => [event, 5000])], placed)
      .state.heldTop;

  it("is the first one, until something moves the text", () => {
    expect(after(hold(30))).toBe(40);
    for (const event of [
      { kind: "scroll", scrollTop: 9 },
      { kind: "content-resized" },
      { kind: "followed", scrollTop: 9 },
      { kind: "release" },
      { kind: "navigate" },
      { kind: "restore-begin", windowMs: 100 },
    ] as const) {
      expect(after(event), event.kind).toBeNull();
      expect(after(event, { kind: "restore-cancel" }, hold(30)), event.kind).toBe(30);
    }
  });

  it("follows the content within a hold", () => {
    const { state } = run(
      [
        [hold(40), 0],
        [{ kind: "followed", scrollTop: 90 }, 10],
      ],
      placed,
    );
    expect(state.heldTop).toBe(90);
  });
});

describe("cutPlace", () => {
  const line = (n: number, offsetTop: number) => ({
    key: `RIGHT:${n}`,
    sectionPath: null,
    offsetTop,
  });
  const place: HeldPlace = {
    focusLine: "RIGHT:3",
    focusedOffsetTop: 40,
    focusedInView: true,
    focusedSectionPath: null,
    thread: { id: "t", sectionPath: null, offsetTop: 20 },
    visibleSectionPath: "a.ts",
    sectionOffsetTop: -10,
    anchors: [line(1, 0), line(2, 20), line(3, 40)],
  };
  const keys = (cut: HeldPlace): string[] => cut.anchors.map(({ key }) => key);

  it("covers a line that starts exactly at the pane's end, not one partly showing", () => {
    const atEdge = cutPlace(place, 40);
    expect(keys(atEdge)).toEqual(["RIGHT:1", "RIGHT:2"]);
    expect(atEdge).toMatchObject({ focusCovered: true, focusedInView: false });
    const partly = cutPlace(place, 41);
    expect(partly).toEqual(place);
  });

  it("keeps no line, thread or section when all start below the end", () => {
    const cut = cutPlace({ ...place, sectionOffsetTop: 0 }, 10, 15);
    expect(cut).toMatchObject({ anchors: [], visibleSectionPath: null, focusCovered: true });
    expect(cut.thread).toBeUndefined();
  });

  it("moves every offset by what the document's end took", () => {
    const cut = cutPlace(place, 200, 100);
    expect(cut.anchors.map(({ offsetTop }) => offsetTop)).toEqual([100, 120, 140]);
    expect(cut).toMatchObject({ focusedOffsetTop: 140, sectionOffsetTop: 90, focusedInView: true });
    expect(cut.thread?.offsetTop).toBe(120);
    expect(keys(cutPlace(place, 115, 100))).toEqual(["RIGHT:1"]);
  });

  it("puts lines that moved above the pane last, and doesn't hold a focused line there", () => {
    const cut = cutPlace(place, 200, -30);
    expect(keys(cut)).toEqual(["RIGHT:3", "RIGHT:1", "RIGHT:2"]);
    expect(cut.focusedInView).toBe(true);
    const gone = cutPlace(place, 200, -50);
    expect(gone.focusedInView).toBe(false);
    expect(gone.focusCovered).toBeUndefined();
  });

  it("counts a line that moved under the sticky headers as above the pane", () => {
    const cut = cutPlace({ ...place, stickyPx: 20 }, 200, -10);
    expect(keys(cut)).toEqual(["RIGHT:3", "RIGHT:1", "RIGHT:2"]);
    expect(cut.focusedInView).toBe(true);
    expect(cutPlace({ ...place, stickyPx: 20 }, 200, -30).focusedInView).toBe(false);
  });

  it("moves the next file's header and a line under the headers, and drops what is not shown", () => {
    const headers = {
      ...place,
      nextSection: { path: "b.ts", offsetTop: 60 },
      covered: line(9, -5),
    };
    expect(cutPlace(headers, 200, 10)).toMatchObject({
      nextSection: { path: "b.ts", offsetTop: 70 },
      covered: { key: "RIGHT:9", offsetTop: 5 },
    });
    expect(cutPlace(headers, 60).nextSection).toBeUndefined();
  });

  it("leaves the place whole, so a pane that grows again shows all of it", () => {
    cutPlace(place, 10);
    expect(cutPlace(place, 500)).toEqual(place);
  });

  it("covers no line that was out of view already, and uncovers none", () => {
    const away = { ...place, focusedInView: false, focusedOffsetTop: 900 };
    expect(cutPlace(away, 100).focusCovered).toBeUndefined();
    expect(cutPlace(cutPlace(place, 30), 500).focusCovered).toBe(true);
  });
});

describe("cancellations", () => {
  const cancelling: PlaceEvent[] = [
    { kind: "gesture" },
    { kind: "release" },
    { kind: "navigate" },
    { kind: "restore-begin", windowMs: 1000 },
  ];

  it("rise with whatever takes the reader's place away, with or without a session", () => {
    for (const event of cancelling) {
      expect(run([[event, 0]], placed).state.cancellations, event.kind).toBe(1);
      const live = run(
        [
          [{ kind: "extend", windowMs: 600 }, 0],
          [event, 10],
        ],
        placed,
      );
      expect(live.state.cancellations, event.kind).toBe(1);
    }
  });

  it("rise with a scroll that ends a session, not with one outside a session or the browser's clamp", () => {
    const scrolled = (scroll: PlaceEvent, at: number): number =>
      run(
        [
          [{ kind: "extend", windowMs: 600 }, 0],
          [scroll, at],
        ],
        placed,
      ).state.cancellations;
    expect(scrolled({ kind: "scroll", scrollTop: 900 }, 100)).toBe(1);
    expect(scrolled({ kind: "scroll", scrollTop: 900 }, 5000)).toBe(0);
    expect(scrolled({ kind: "scroll", scrollTop: 900, clamped: true }, 100)).toBe(0);
  });

  it("never fall, whatever follows, and don't rise when a session runs out", () => {
    const { state } = run(
      [
        [{ kind: "gesture" }, 0],
        [{ kind: "navigate" }, 10],
        [{ kind: "captured" }, 20],
        [{ kind: "restore-begin", windowMs: 1000 }, 30],
        [{ kind: "gesture" }, 40],
        [{ kind: "extend", windowMs: 600 }, 50],
        [{ kind: "tick" }, 5000],
      ],
      placed,
    );
    expect(state.cancellations).toBe(4);
    expect(state.session).toBeNull();
  });
});

describe("isPaneScrollKey", () => {
  it("is true for the keys that scroll the pane", () => {
    for (const key of ["PageUp", "PageDown", "Home", "End", " ", "ArrowUp", "ArrowDown"]) {
      expect(isPaneScrollKey(key, { tagName: "DIV" }), key).toBe(true);
    }
    expect(isPaneScrollKey("a", { tagName: "DIV" })).toBe(false);
  });

  it("is false when the key goes to an editor, which scrolls itself", () => {
    for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) {
      expect(isPaneScrollKey("PageDown", { tagName }), tagName).toBe(false);
    }
    expect(isPaneScrollKey("PageDown", { tagName: "DIV", isContentEditable: true })).toBe(false);
  });

  it("still scrolls after a click on a checkbox, except for the Space that toggles it", () => {
    const box = { tagName: "INPUT", type: "checkbox" };
    for (const key of ["PageDown", "PageUp", "Home", "End", "ArrowDown", "ArrowUp"]) {
      expect(isPaneScrollKey(key, box), key).toBe(true);
    }
    expect(isPaneScrollKey(" ", box)).toBe(false);
    expect(isPaneScrollKey(" ", { tagName: "BUTTON", type: "button" })).toBe(false);
  });

  it("leaves a radio group's arrows to the radio", () => {
    const radio = { tagName: "INPUT", type: "radio" };
    expect(isPaneScrollKey("ArrowDown", radio)).toBe(false);
    expect(isPaneScrollKey("PageDown", radio)).toBe(true);
  });

  it("leaves a range slider every key that moves its value", () => {
    const slider = { tagName: "INPUT", type: "range" };
    for (const key of ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]) {
      expect(isPaneScrollKey(key, slider), key).toBe(false);
    }
  });
});

describe("restore phase", () => {
  const restoring = (now = 0): PlaceState =>
    step(placed, { kind: "restore-begin", windowMs: 1000 }, now).state;

  it("begins by aligning, and owns the place: focus, scroll and settling never re-capture", () => {
    expect(step(placed, { kind: "restore-begin", windowMs: 1000 }, 0).command).toBe("align");
    const state = restoring();
    expect(step(state, { kind: "focus" }, 10).command).toBe("none");
    expect(step(state, { kind: "scroll", scrollTop: 5 }, 10).command).toBe("none");
    expect(step(state, { kind: "settled" }, 10).command).toBe("none");
    expect(step(state, { kind: "content-resized" }, 10).command).toBe("align");
    expect(step(state, { kind: "tick" }, 10).command).toBe("align");
  });

  it("is done after enough frames with the anchor within half a pixel", () => {
    const { commands, state } = run(
      [
        [{ kind: "restore-error", px: 12 }, 10],
        [{ kind: "restore-error", px: 0.4 }, 20],
        [{ kind: "restore-error", px: 3 }, 30],
        [{ kind: "restore-error", px: 0.2 }, 40],
        [{ kind: "restore-error", px: -0.1 }, 50],
        [{ kind: "restore-error", px: 0 }, 60],
      ],
      restoring(),
    );
    expect(commands).toEqual(["align", "align", "align", "align", "align", "restored"]);
    expect(state.restore).toBeNull();
  });

  it("fails once its window passes without settling", () => {
    expect(step(restoring(), { kind: "restore-error", px: 9 }, 2000).command).toBe(
      "restore-failed",
    );
    expect(step(restoring(), { kind: "tick" }, 2000).command).toBe("restore-failed");
  });

  it("is ended by a gesture or a cancel, which close the session too", () => {
    for (const event of [{ kind: "gesture" }, { kind: "restore-cancel" }] as const) {
      const next = step(restoring(), event, 10).state;
      expect(next.restore).toBeNull();
      expect(next.session).toBeNull();
    }
  });
});

describe("release (a programmatic landing)", () => {
  it("ends a correction session without being a gesture", () => {
    const { state } = run(
      [
        [{ kind: "intent", windowMs: 1000 }, 0],
        [{ kind: "release" }, 10],
      ],
      placed,
    );
    expect(state.session).toBeNull();
    expect(state.hasPlace).toBe(true);
  });

  it("ends a running restore", () => {
    const { state } = run(
      [
        [{ kind: "restore-begin", windowMs: 4000 }, 0],
        [{ kind: "release" }, 10],
      ],
      placed,
    );
    expect(state.restore).toBeNull();
    expect(state.session).toBeNull();
  });
});
