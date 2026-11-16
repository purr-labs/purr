import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ChurnPayload } from "@purr/api-types";

import { ChurnIndicator } from "./ChurnIndicator.tsx";

const baseChurn: ChurnPayload = {
  handwritten: { additions: 120, deletions: 45 },
  generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
  suffixes: [],
};

/** The indicator span itself (not its text), for hover/focus events. */
const findIndicator = (container: HTMLElement): HTMLElement => {
  const indicator = container.querySelector<HTMLElement>("[data-churn-indicator]");
  if (!indicator) throw new Error("churn indicator not found");
  return indicator;
};

describe("ChurnIndicator", () => {
  it("shows the hand-written totals and no generated note when nothing is generated", () => {
    render(<ChurnIndicator churn={baseChurn} />);
    expect(screen.getByText("+120")).toBeTruthy();
    expect(screen.getByText("−45")).toBeTruthy();
    expect(screen.queryByText(/gen\)/)).toBeNull();
  });

  it("does not render the tooltip until hovered or focused", () => {
    render(<ChurnIndicator churn={baseChurn} />);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows totals-only tooltip content on hover when there are no generated files", () => {
    const { container } = render(<ChurnIndicator churn={baseChurn} />);
    fireEvent.mouseEnter(findIndicator(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("Hand-written");
    expect(tooltip.textContent).not.toContain("Generated");
  });

  it("dismisses the tooltip on mouse leave", () => {
    const { container } = render(<ChurnIndicator churn={baseChurn} />);
    const indicator = findIndicator(container);
    fireEvent.mouseEnter(indicator);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.mouseLeave(indicator);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("dismisses the tooltip on Escape (WCAG 1.4.13 hoverable-content dismissal)", () => {
    const { container } = render(<ChurnIndicator churn={baseChurn} />);
    fireEvent.mouseEnter(findIndicator(container));
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("is keyboard-focusable and shows the tooltip on focus, described via aria-describedby", () => {
    const { container } = render(<ChurnIndicator churn={baseChurn} />);
    const indicator = findIndicator(container);
    expect(indicator.tabIndex).toBe(0);
    fireEvent.focus(indicator);
    const tooltip = screen.getByRole("tooltip");
    expect(indicator.getAttribute("aria-describedby")).toBe(tooltip.id);
    fireEvent.blur(indicator);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("notes generated churn compactly (no misleading sign) and breaks it down per file", () => {
    const churn: ChurnPayload = {
      handwritten: { additions: 120, deletions: 45 },
      generated: {
        additions: 3100,
        deletions: 100,
        totalFiles: 2,
        files: [
          { path: "pnpm-lock.yaml", additions: 3000, deletions: 50 },
          { path: "dist/bundle.js", additions: 100, deletions: 50 },
        ],
      },
      suffixes: [],
    };
    const { container } = render(<ChurnIndicator churn={churn} />);
    // The note sums additions+deletions under one number, so it drops the
    // "+" sign rather than misleadingly presenting a mixed quantity as a
    // pure addition.
    expect(screen.getByText(/gen\)/).textContent).toBe(" (3.2k gen)");
    fireEvent.mouseEnter(findIndicator(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("Generated");
    expect(tooltip.textContent).toContain("pnpm-lock.yaml");
    expect(tooltip.textContent).toContain("dist/bundle.js");
  });

  it("caps the generated file list at 10 with a +N more line", () => {
    const files = Array.from({ length: 14 }, (_, i) => ({
      path: `gen/file-${i}.min.js`,
      additions: 1,
      deletions: 0,
    }));
    const churn: ChurnPayload = {
      handwritten: { additions: 0, deletions: 0 },
      generated: { additions: 14, deletions: 0, totalFiles: 14, files },
      suffixes: [],
    };
    const { container } = render(<ChurnIndicator churn={churn} />);
    fireEvent.mouseEnter(findIndicator(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.querySelectorAll("[data-churn-files] li")).toHaveLength(10);
    expect(tooltip.textContent).toContain("+4 more");
  });

  it("uses the server's uncapped totalFiles for '+N more', not the (already-capped) files list length", () => {
    // The server caps `files` at 50; `totalFiles` is what stays accurate.
    const files = Array.from({ length: 50 }, (_, i) => ({
      path: `gen/file-${i}.min.js`,
      additions: 1,
      deletions: 0,
    }));
    const churn: ChurnPayload = {
      handwritten: { additions: 0, deletions: 0 },
      generated: { additions: 200, deletions: 0, totalFiles: 200, files },
      suffixes: [],
    };
    const { container } = render(<ChurnIndicator churn={churn} />);
    fireEvent.mouseEnter(findIndicator(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.querySelectorAll("[data-churn-files] li")).toHaveLength(10);
    // 200 total, 10 shown → 190 more, not 40 (which `files.length - 10` would give).
    expect(tooltip.textContent).toContain("+190 more");
  });

  it("renders plus and minus spans in handwritten and generated rows within body-portaled churn tooltip", () => {
    const churn: ChurnPayload = {
      handwritten: { additions: 10, deletions: 5 },
      generated: {
        additions: 20,
        deletions: 4,
        totalFiles: 1,
        files: [{ path: "gen.js", additions: 20, deletions: 4 }],
      },
      suffixes: [],
    };
    const { container } = render(<ChurnIndicator churn={churn} />);
    fireEvent.mouseEnter(findIndicator(container));
    const tooltip = document.body.querySelector("[data-churn-tooltip]");
    expect(tooltip).toBeTruthy();
    const rows = tooltip!.querySelectorAll("[data-churn-row]");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector("[data-churn-plus]")?.textContent).toBe("+10");
    expect(rows[0]!.querySelector("[data-churn-minus]")?.textContent).toBe("−5");
    expect(rows[1]!.querySelector("[data-churn-plus]")?.textContent).toBe("+20");
    expect(rows[1]!.querySelector("[data-churn-minus]")?.textContent).toBe("−4");
  });
});
