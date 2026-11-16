import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button, IconButton } from "./Button.tsx";

describe("Button primitive (Panda recipe, sealed API)", () => {
  it("renders standard button with default variant and type='button'", () => {
    render(<Button>Click me</Button>);
    const btn = screen.getByRole("button", { name: "Click me" });
    expect(btn.getAttribute("type")).toBe("button");
    expect(btn.getAttribute("data-variant")).toBe("default");
    expect(btn.getAttribute("data-size")).toBe("md");
    expect(btn.classList.contains("ui-btn")).toBe(true);
  });

  it("applies all typed recipe variants (primary, ghost, quiet, verdict, danger)", () => {
    const { rerender } = render(<Button variant="primary">Primary</Button>);
    let btn = screen.getByRole("button", { name: "Primary" });
    expect(btn.getAttribute("data-variant")).toBe("primary");
    expect(btn.className).toContain("ui-btn--variant_primary");

    rerender(<Button variant="ghost">Ghost</Button>);
    btn = screen.getByRole("button", { name: "Ghost" });
    expect(btn.getAttribute("data-variant")).toBe("ghost");
    expect(btn.className).toContain("ui-btn--variant_ghost");

    rerender(<Button variant="quiet">Quiet</Button>);
    btn = screen.getByRole("button", { name: "Quiet" });
    expect(btn.getAttribute("data-variant")).toBe("quiet");
    expect(btn.className).toContain("ui-btn--variant_quiet");

    rerender(<Button variant="verdict">Verdict</Button>);
    btn = screen.getByRole("button", { name: "Verdict" });
    expect(btn.getAttribute("data-variant")).toBe("verdict");
    expect(btn.className).toContain("ui-btn--variant_verdict");

    rerender(<Button variant="danger">Danger</Button>);
    btn = screen.getByRole("button", { name: "Danger" });
    expect(btn.getAttribute("data-variant")).toBe("danger");
    expect(btn.className).toContain("ui-btn--variant_danger");
  });

  it("renders IconButton with aria-label and icon slot", () => {
    render(<IconButton aria-label="Settings" icon={<span data-testid="icon-svg">⚙</span>} />);

    const btn = screen.getByRole("button", { name: "Settings" });
    expect(btn.className).toContain("ui-btn--icon_true");
    expect(btn.querySelector("[data-button-icon]")).not.toBeNull();
    expect(screen.getByTestId("icon-svg")).toBeDefined();
  });

  it("handles pressed state via aria-pressed", () => {
    render(<Button pressed>Toggle</Button>);
    const btn = screen.getByRole("button", { name: "Toggle" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
  });

  it("supports sm and xs pill sizes", () => {
    const { rerender } = render(<Button size="sm">Small</Button>);
    let btn = screen.getByRole("button", { name: "Small" });
    expect(btn.getAttribute("data-size")).toBe("sm");
    expect(btn.className).toContain("ui-btn--size_sm");

    rerender(
      <Button variant="ghost" size="xs" shape="pill" aria-label="Help">
        ?
      </Button>,
    );
    btn = screen.getByRole("button", { name: "Help" });
    expect(btn.getAttribute("data-size")).toBe("xs");
    expect(btn.className).toContain("ui-btn--size_xs");
    expect(btn.className).toContain("ui-btn--shape_pill");
  });
});
