import { describe, expect, it } from "vitest";
import { selectionQuery } from "./findKeys.ts";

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
