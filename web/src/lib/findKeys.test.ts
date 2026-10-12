import { describe, expect, it } from "vitest";
import { findKey, selectionQuery, type FindKeyEvent, type FindKeyState } from "./findKeys.ts";

const makeState = (overrides: Partial<FindKeyState> = {}): FindKeyState => ({
  activeModal: null,
  searchPanelOpen: false,
  hasPr: true,
  inCommitTab: false,
  activePanelKind: "diff",
  barOpen: false,
  ...overrides,
});

const makeEvent = (overrides: Partial<FindKeyEvent> = {}): FindKeyEvent => ({
  key: "f",
  metaKey: true,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  isComposing: false,
  defaultPrevented: false,
  ...overrides,
});

describe("findKey", () => {
  describe("gates table", () => {
    const gateCases: Array<{
      desc: string;
      state: Partial<FindKeyState>;
      event?: Partial<FindKeyEvent>;
      expected: "open" | "next" | "prev" | null;
    }> = [
      {
        desc: "all gates open -> open",
        state: {},
        expected: "open",
      },
      {
        desc: "defaultPrevented -> null",
        state: {},
        event: { defaultPrevented: true },
        expected: null,
      },
      {
        desc: "isComposing -> null",
        state: {},
        event: { isComposing: true },
        expected: null,
      },
      {
        desc: "activeModal: selector -> null",
        state: { activeModal: "selector" },
        expected: null,
      },
      {
        desc: "activeModal: settings -> null",
        state: { activeModal: "settings" },
        expected: null,
      },
      {
        desc: "activeModal: help -> null",
        state: { activeModal: "help" },
        expected: null,
      },
      {
        desc: "searchPanelOpen: true -> null",
        state: { searchPanelOpen: true },
        expected: null,
      },
      {
        desc: "hasPr: false -> null",
        state: { hasPr: false },
        expected: null,
      },
      {
        desc: "inCommitTab: true -> null",
        state: { inCommitTab: true },
        expected: null,
      },
      {
        desc: "activePanelKind: blob -> null",
        state: { activePanelKind: "blob" },
        expected: null,
      },
      {
        desc: "activePanelKind: undefined -> null",
        state: { activePanelKind: undefined },
        expected: null,
      },
    ];

    for (const c of gateCases) {
      it(c.desc, () => {
        const state = makeState(c.state);
        const event = makeEvent(c.event);
        expect(findKey(event, state)).toBe(c.expected);
      });
    }

    it("gates block ⌘G when barOpen is true", () => {
      const gEvent = makeEvent({ key: "g" });
      const barOpenState = makeState({ barOpen: true });
      expect(findKey(makeEvent({ key: "g", defaultPrevented: true }), barOpenState)).toBeNull();
      expect(findKey(makeEvent({ key: "g", isComposing: true }), barOpenState)).toBeNull();
      expect(findKey(gEvent, makeState({ barOpen: true, activeModal: "settings" }))).toBeNull();
      expect(findKey(gEvent, makeState({ barOpen: true, searchPanelOpen: true }))).toBeNull();
      expect(findKey(gEvent, makeState({ barOpen: true, hasPr: false }))).toBeNull();
      expect(findKey(gEvent, makeState({ barOpen: true, inCommitTab: true }))).toBeNull();
      expect(findKey(gEvent, makeState({ barOpen: true, activePanelKind: "blob" }))).toBeNull();
    });
  });

  describe("keys and modifiers table", () => {
    const keyCases: Array<{
      desc: string;
      event: Partial<FindKeyEvent>;
      barOpen?: boolean;
      expected: "open" | "next" | "prev" | null;
    }> = [
      {
        desc: "⌘F -> open",
        event: { key: "f", metaKey: true },
        expected: "open",
      },
      {
        desc: "Ctrl+F -> open",
        event: { key: "f", metaKey: false, ctrlKey: true },
        expected: "open",
      },
      {
        desc: "⌘F (uppercase key) -> open",
        event: { key: "F", metaKey: true },
        expected: "open",
      },
      {
        desc: "⌘⇧F stays null",
        event: { key: "f", metaKey: true, shiftKey: true },
        expected: null,
      },
      {
        desc: "⌘⇧F (uppercase key) stays null",
        event: { key: "F", metaKey: true, shiftKey: true },
        expected: null,
      },
      {
        desc: "Ctrl+Shift+F stays null",
        event: { key: "f", ctrlKey: true, shiftKey: true },
        expected: null,
      },
      {
        desc: "⌥⌘F stays null",
        event: { key: "f", metaKey: true, altKey: true },
        expected: null,
      },
      {
        desc: "Ctrl+Alt+F stays null",
        event: { key: "f", ctrlKey: true, altKey: true },
        expected: null,
      },
      {
        desc: "bare 'f' stays null",
        event: { key: "f", metaKey: false, ctrlKey: false },
        expected: null,
      },
      {
        desc: "⌘G when barOpen: false -> null",
        event: { key: "g", metaKey: true },
        barOpen: false,
        expected: null,
      },
      {
        desc: "Ctrl+G when barOpen: false -> null",
        event: { key: "g", ctrlKey: true },
        barOpen: false,
        expected: null,
      },
      {
        desc: "⌘G when barOpen: true -> next",
        event: { key: "g", metaKey: true },
        barOpen: true,
        expected: "next",
      },
      {
        desc: "Ctrl+G when barOpen: true -> next",
        event: { key: "g", ctrlKey: true },
        barOpen: true,
        expected: "next",
      },
      {
        desc: "⌘G (uppercase key without shift) when barOpen: true -> next",
        event: { key: "G", metaKey: true, shiftKey: false },
        barOpen: true,
        expected: "next",
      },
      {
        desc: "⌘⇧G when barOpen: true -> prev",
        event: { key: "g", metaKey: true, shiftKey: true },
        barOpen: true,
        expected: "prev",
      },
      {
        desc: "⌘⇧G (uppercase key with shift) when barOpen: true -> prev",
        event: { key: "G", metaKey: true, shiftKey: true },
        barOpen: true,
        expected: "prev",
      },
      {
        desc: "Ctrl+Shift+G when barOpen: true -> prev",
        event: { key: "g", ctrlKey: true, shiftKey: true },
        barOpen: true,
        expected: "prev",
      },
      {
        desc: "⌘⇧G when barOpen: false -> null",
        event: { key: "g", metaKey: true, shiftKey: true },
        barOpen: false,
        expected: null,
      },
      {
        desc: "⌥⌘G when barOpen: true -> null",
        event: { key: "g", metaKey: true, altKey: true },
        barOpen: true,
        expected: null,
      },
      {
        desc: "bare 'g' when barOpen: true -> null",
        event: { key: "g", metaKey: false, ctrlKey: false },
        barOpen: true,
        expected: null,
      },
      {
        desc: "unrelated ⌘K -> null",
        event: { key: "k", metaKey: true },
        expected: null,
      },
      {
        desc: "unrelated ⌘A -> null",
        event: { key: "a", metaKey: true },
        expected: null,
      },
    ];

    for (const c of keyCases) {
      it(c.desc, () => {
        const state = makeState({ barOpen: c.barOpen ?? false });
        const event = makeEvent(c.event);
        expect(findKey(event, state)).toBe(c.expected);
      });
    }
  });
});

const makeMockSelection = (
  anchorNode: Node | null,
  focusNode: Node | null,
  text: string,
  isCollapsed = false,
): Selection =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal Selection test double
  ({
    anchorNode,
    focusNode,
    isCollapsed,
    toString: () => text,
  }) as unknown as Selection;

describe("selectionQuery", () => {
  const container = document.createElement("div");
  const diffRoot = document.createElement("div");
  diffRoot.className = "diff";
  container.appendChild(diffRoot);

  const table = document.createElement("table");
  diffRoot.appendChild(table);

  const tr1 = document.createElement("tr");
  const tdNum1 = document.createElement("td");
  tdNum1.className = "num";
  tdNum1.textContent = "1";
  const tdCode1 = document.createElement("td");
  tdCode1.className = "code";
  tdCode1.setAttribute("data-code-cell", "");
  const textNode1 = document.createTextNode("first line text content");
  tdCode1.appendChild(textNode1);
  tr1.append(tdNum1, tdCode1);

  const tr2 = document.createElement("tr");
  const tdNum2 = document.createElement("td");
  tdNum2.className = "num";
  tdNum2.textContent = "2";
  const tdCode2 = document.createElement("td");
  tdCode2.className = "code";
  tdCode2.setAttribute("data-code-cell", "");
  const textNode2 = document.createTextNode("second line text content");
  tdCode2.appendChild(textNode2);
  tr2.append(tdNum2, tdCode2);

  const trSplit = document.createElement("tr");
  const tdNum3L = document.createElement("td");
  tdNum3L.className = "num";
  tdNum3L.textContent = "3";
  const tdCode3L = document.createElement("td");
  tdCode3L.className = "code";
  tdCode3L.setAttribute("data-code-cell", "");
  const textNode3L = document.createTextNode("left cell content");
  tdCode3L.appendChild(textNode3L);

  const tdNum3R = document.createElement("td");
  tdNum3R.className = "num";
  tdNum3R.textContent = "3";
  const tdCode3R = document.createElement("td");
  tdCode3R.className = "code";
  tdCode3R.setAttribute("data-code-cell", "");
  const textNode3R = document.createTextNode("right cell content");
  tdCode3R.appendChild(textNode3R);
  trSplit.append(tdNum3L, tdCode3L, tdNum3R, tdCode3R);

  table.append(tr1, tr2, trSplit);

  const outsideDiv = document.createElement("div");
  const outsideText = document.createTextNode("outside text");
  outsideDiv.appendChild(outsideText);
  container.appendChild(outsideDiv);

  it("inside one code cell -> text", () => {
    const sel = makeMockSelection(textNode1, textNode1, "first");
    expect(selectionQuery(sel, diffRoot)).toBe("first");
  });

  it("from a split row's left cell into its right cell -> null", () => {
    const sel = makeMockSelection(textNode3L, textNode3R, "split text");
    expect(selectionQuery(sel, diffRoot)).toBeNull();
  });

  it("across two rows -> null", () => {
    const sel = makeMockSelection(textNode1, textNode2, "multi-row text");
    expect(selectionQuery(sel, diffRoot)).toBeNull();
  });

  it("outside the diff -> null", () => {
    const selOutside = makeMockSelection(outsideText, outsideText, "outside");
    expect(selectionQuery(selOutside, diffRoot)).toBeNull();

    const selStraddle = makeMockSelection(textNode1, outsideText, "straddling");
    expect(selectionQuery(selStraddle, diffRoot)).toBeNull();
  });

  it("201 characters -> null", () => {
    const sel = makeMockSelection(textNode1, textNode1, "a".repeat(201));
    expect(selectionQuery(sel, diffRoot)).toBeNull();
  });

  it("1 character -> text", () => {
    const sel = makeMockSelection(textNode1, textNode1, "x");
    expect(selectionQuery(sel, diffRoot)).toBe("x");
  });

  it("200 characters -> text", () => {
    const text200 = "a".repeat(200);
    const sel = makeMockSelection(textNode1, textNode1, text200);
    expect(selectionQuery(sel, diffRoot)).toBe(text200);
  });

  it("0 characters -> null", () => {
    const sel = makeMockSelection(textNode1, textNode1, "");
    expect(selectionQuery(sel, diffRoot)).toBeNull();
  });

  it("contains newline -> null", () => {
    const sel = makeMockSelection(textNode1, textNode1, "hello\nworld");
    expect(selectionQuery(sel, diffRoot)).toBeNull();
  });

  it("collapsed selection -> null", () => {
    const sel = makeMockSelection(textNode1, textNode1, "", true);
    expect(selectionQuery(sel, diffRoot)).toBeNull();
  });

  it("null selection -> null", () => {
    expect(selectionQuery(null, diffRoot)).toBeNull();
  });

  it("null diffRoot -> null", () => {
    const sel = makeMockSelection(textNode1, textNode1, "text");
    expect(selectionQuery(sel, null)).toBeNull();
  });

  it("inside gutter cell (td.num) -> null", () => {
    const sel = makeMockSelection(tdNum1.firstChild, tdNum1.firstChild, "1");
    expect(selectionQuery(sel, diffRoot)).toBeNull();
  });
});
