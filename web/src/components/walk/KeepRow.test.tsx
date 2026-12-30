import { cleanup, render } from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { KeepRow } from "./KeepRow.tsx";

const ROW = 20;
const VIEW = { top: 100, height: 200 };

const List = ({ rows, current }: { rows: readonly string[]; current?: string }): ReactNode => {
  const list = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  return (
    <KeepRow list={list} room={room} of={rows}>
      <div ref={list} data-list="">
        {rows.map((id) => (
          <div key={id} data-walk-row={id} data-current={id === current ? "" : undefined} />
        ))}
        <div ref={room} />
      </div>
    </KeepRow>
  );
};

const listOf = (): HTMLElement => document.querySelector<HTMLElement>("[data-list]")!;
/** Where a row is on screen: rows are of one height, below each other. */
const topOf = (id: string): number => {
  const at = [...listOf().children].findIndex((row) => row.getAttribute("data-walk-row") === id);
  return VIEW.top + at * ROW - listOf().scrollTop;
};

/** The elements that were measured. */
let measured: Element[] = [];

beforeEach(() => {
  measured = [];
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    measured.push(this);
    const list = listOf();
    if (this === list) return new DOMRect(0, VIEW.top, 300, VIEW.height);
    const at = [...list.children].indexOf(this);
    return new DOMRect(0, VIEW.top + at * ROW - list.scrollTop, 300, ROW);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const names = (n: number): string[] => Array.from({ length: n }, (_, at) => `row-${String(at)}`);

it("keeps the row the reader is at, and measures no other", () => {
  const rows = names(1000);
  const { rerender } = render(<List rows={rows} current="row-503" />);
  listOf().scrollTop = 500 * ROW;
  const before = topOf("row-503");
  rerender(<List rows={["new", ...rows]} current="row-503" />);
  expect(topOf("row-503")).toBe(before);
  const its = measured.filter((one) => one.hasAttribute("data-walk-row"));
  expect(new Set(its).size).toBe(1);
});

it("keeps the first row in sight once the reader scrolled away from theirs, by a few looks", () => {
  const rows = names(1000);
  const { rerender } = render(<List rows={rows} current="row-3" />);
  listOf().scrollTop = 500 * ROW + 7;
  const before = topOf("row-500");
  rerender(<List rows={["new", ...rows]} current="row-3" />);
  expect(topOf("row-500")).toBe(before);
  expect(measured.length).toBeLessThan(20);
});

it("leaves a list at its start as it is, when the reader is at none of its rows", () => {
  const { rerender } = render(<List rows={names(50)} />);
  rerender(<List rows={["new", ...names(50)]} />);
  expect(listOf().scrollTop).toBe(0);
});
