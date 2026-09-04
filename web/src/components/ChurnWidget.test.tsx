import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ChurnPayload } from "@purr/api-types";

import { ChurnWidget } from "./ChurnWidget.tsx";

const findWidget = (container: HTMLElement): HTMLElement => {
  const widget = container.querySelector<HTMLElement>(".churn-widget");
  if (!widget) throw new Error("churn widget not found");
  return widget;
};

describe("ChurnWidget", () => {
  it("shows the +/- totals and is keyboard-focusable", () => {
    const { container } = render(<ChurnWidget additions={12} deletions={4} />);
    expect(screen.getByText("+12")).toBeTruthy();
    expect(screen.getByText("−4")).toBeTruthy();
    expect(findWidget(container).tabIndex).toBe(0);
  });

  it("does not render the tooltip until hovered or focused", () => {
    render(<ChurnWidget additions={12} deletions={4} />);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("without a breakdown, shows a simple additions/deletions tooltip", () => {
    const { container } = render(<ChurnWidget additions={3} deletions={1} />);
    fireEvent.mouseEnter(findWidget(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("Additions");
    expect(tooltip.textContent).toContain("Deletions");
    expect(tooltip.textContent).not.toContain("Generated");
  });

  it("notes when the single file is generated", () => {
    const { container } = render(<ChurnWidget additions={3000} deletions={5} generated />);
    fireEvent.mouseEnter(findWidget(container));
    expect(screen.getByRole("tooltip").textContent).toContain("Generated file");
  });

  it("with a breakdown, shows the hand-written vs generated split", () => {
    const breakdown: ChurnPayload = {
      handwritten: { additions: 10, deletions: 2 },
      generated: {
        additions: 300,
        deletions: 0,
        totalFiles: 1,
        files: [{ path: "pnpm-lock.yaml", additions: 300, deletions: 0 }],
      },
    };
    const { container } = render(
      <ChurnWidget additions={310} deletions={2} breakdown={breakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("Hand-written");
    expect(tooltip.textContent).toContain("Generated");
    expect(tooltip.textContent).toContain("pnpm-lock.yaml");
  });

  it("caps a breakdown's generated file list at 10 with a +N more line", () => {
    const files = Array.from({ length: 14 }, (_, i) => ({
      path: `gen/file-${i}.min.js`,
      additions: 1,
      deletions: 0,
    }));
    const breakdown: ChurnPayload = {
      handwritten: { additions: 0, deletions: 0 },
      generated: { additions: 14, deletions: 0, totalFiles: 14, files },
    };
    const { container } = render(
      <ChurnWidget additions={14} deletions={0} breakdown={breakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.querySelectorAll(".churn-tooltip-files li")).toHaveLength(10);
    expect(tooltip.textContent).toContain("+4 more");
  });

  it("dismisses the tooltip on Escape", () => {
    const { container } = render(<ChurnWidget additions={1} deletions={0} />);
    fireEvent.mouseEnter(findWidget(container));
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("gives each instance its own tooltip id, so multiple widgets never collide", () => {
    render(
      <>
        <ChurnWidget additions={1} deletions={0} />
        <ChurnWidget additions={2} deletions={0} />
      </>,
    );
    const widgets = document.querySelectorAll<HTMLElement>(".churn-widget");
    expect(widgets).toHaveLength(2);
    fireEvent.mouseEnter(widgets[0]!);
    fireEvent.mouseEnter(widgets[1]!);
    const tooltips = screen.getAllByRole("tooltip");
    expect(tooltips).toHaveLength(2);
    expect(tooltips[0]!.id).not.toBe(tooltips[1]!.id);
  });
});
