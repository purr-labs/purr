import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { CourtVerdict } from "../lib/court.ts";

import { CourtIndicator } from "./CourtIndicator.tsx";

const verdict = (overrides: Partial<CourtVerdict> = {}): CourtVerdict => ({
  side: "author",
  who: [],
  reason: "no_reviewers",
  why: "No reviewers requested yet.",
  headline: "your court",
  yours: true,
  ...overrides,
});

describe("CourtIndicator", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the chip with the verdict's headline text", () => {
    render(<CourtIndicator verdict={verdict({ headline: "carol's court" })} />);
    expect(screen.getByText("carol's court")).toBeTruthy();
  });

  it("is hidden outright for side: 'nobody' (merged/closed)", () => {
    const { container } = render(
      <CourtIndicator verdict={verdict({ side: "nobody", reason: "merged", headline: "" })} />,
    );
    expect(container.querySelector("[data-court-chip]")).toBeNull();
  });

  it("carries data-yours='true' only when the verdict is the viewer's own", () => {
    const mine = render(<CourtIndicator verdict={verdict({ yours: true })} />);
    expect(mine.container.querySelector('[data-court-chip][data-yours="true"]')).toBeTruthy();
    mine.unmount();

    const notMine = render(<CourtIndicator verdict={verdict({ yours: false })} />);
    expect(notMine.container.querySelector("[data-court-chip]")).toBeTruthy();
    expect(notMine.container.querySelector('[data-yours="true"]')).toBeNull();
  });

  it("shows the capitalized headline and the why-line in its tooltip", () => {
    vi.useFakeTimers();
    render(
      <CourtIndicator
        verdict={verdict({ headline: "carol's court", why: "carol requested changes 2h ago." })}
      />,
    );
    fireEvent.mouseEnter(screen.getByText("carol's court"));
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("Carol's court");
    expect(tooltip.textContent).toContain("carol requested changes 2h ago.");
  });

  // F8 (adversarial review): `<Tooltip>` only wires focus/tabIndex for a
  // natively-focusable child or one already carrying an explicit
  // `tabIndex` — a bare `<span>` trigger like this chip got neither, so
  // the "why" behind it was mouse-only.
  it("is keyboard-focusable, and focus opens the tooltip (F8)", () => {
    vi.useFakeTimers();
    render(<CourtIndicator verdict={verdict({ headline: "carol's court" })} />);
    const chip = screen.getByText("carol's court");
    expect(chip.getAttribute("tabindex")).toBe("0");
    fireEvent.focus(chip);
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });
});
