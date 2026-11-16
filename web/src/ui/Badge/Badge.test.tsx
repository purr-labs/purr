import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Badge, type BadgeTone, type BadgeVariant } from "./Badge.tsx";

describe("Badge primitive", () => {
  it("renders span with default attributes", () => {
    render(<Badge data-testid="badge">open</Badge>);
    const el = screen.getByTestId("badge");
    expect(el.tagName.toLowerCase()).toBe("span");
    expect(el.hasAttribute("data-badge")).toBe(true);
    expect(el.getAttribute("data-tone")).toBe("neutral");
    expect(el.getAttribute("data-variant")).toBe("subtle");
    expect(el.getAttribute("data-size")).toBe("sm");
    expect(el.textContent).toBe("open");
    expect(el.className.length).toBeGreaterThan(0);
  });

  it("supports all tones and variants", () => {
    const tones: BadgeTone[] = ["neutral", "accent", "success", "danger", "warning", "done"];
    const variants: BadgeVariant[] = ["subtle", "outline", "solid"];

    const { rerender } = render(<Badge data-testid="badge">status</Badge>);
    const seenClasses = new Set<string>();

    for (const variant of variants) {
      for (const tone of tones) {
        rerender(
          <Badge tone={tone} variant={variant} data-testid="badge">
            {`${variant}-${tone}`}
          </Badge>,
        );
        const el = screen.getByTestId("badge");
        expect(el.getAttribute("data-tone")).toBe(tone);
        expect(el.getAttribute("data-variant")).toBe(variant);
        seenClasses.add(el.className);
      }
    }

    expect(seenClasses.size).toBe(tones.length * variants.length);
  });

  it("supports md size and mono font", () => {
    const { rerender } = render(
      <Badge size="md" mono data-testid="badge">
        v2.5.0
      </Badge>,
    );
    const mdEl = screen.getByTestId("badge");
    expect(mdEl.getAttribute("data-size")).toBe("md");
    const mdMonoClass = mdEl.className;

    rerender(
      <Badge size="sm" data-testid="badge">
        v2.5.0
      </Badge>,
    );
    expect(screen.getByTestId("badge").className).not.toBe(mdMonoClass);
  });
});
