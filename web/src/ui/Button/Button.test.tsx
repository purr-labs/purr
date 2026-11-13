import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button, IconButton } from "./Button.tsx";

describe("Button primitive", () => {
  it("renders standard button with default variant", () => {
    render(<Button>Click me</Button>);
    const btn = screen.getByRole("button", { name: "Click me" });
    expect(btn.classList.contains("btn")).toBe(true);
    expect(btn.getAttribute("type")).toBe("button");
  });

  it("applies primary, ghost, and quiet variants", () => {
    const { rerender } = render(<Button variant="primary">Primary</Button>);
    let btn = screen.getByRole("button", { name: "Primary" });
    expect(btn.classList.contains("btn-primary")).toBe(true);

    rerender(<Button variant="ghost">Ghost</Button>);
    btn = screen.getByRole("button", { name: "Ghost" });
    expect(btn.classList.contains("btn-ghost")).toBe(true);

    rerender(<Button variant="quiet">Quiet</Button>);
    btn = screen.getByRole("button", { name: "Quiet" });
    expect(btn.classList.contains("btn-quiet")).toBe(true);

    rerender(<Button variant="verdict">Verdict</Button>);
    btn = screen.getByRole("button", { name: "Verdict" });
    expect(btn.classList.contains("btn-verdict")).toBe(true);

    rerender(<Button variant="danger">Danger</Button>);
    btn = screen.getByRole("button", { name: "Danger" });
    expect(btn.classList.contains("btn-danger")).toBe(true);
  });

  it("renders IconButton with aria-label and icon styling", () => {
    render(<IconButton aria-label="Settings" icon={<span data-testid="icon-svg">⚙</span>} />);

    const btn = screen.getByRole("button", { name: "Settings" });
    expect(btn.classList.contains("btn-icon-btn")).toBe(true);
    expect(screen.getByTestId("icon-svg")).toBeDefined();
  });

  it("handles pressed state via aria-pressed", () => {
    render(<Button pressed>Toggle</Button>);
    const btn = screen.getByRole("button", { name: "Toggle" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
  });

  it("applies small size class when size='sm'", () => {
    render(<Button size="sm">Small</Button>);
    const btn = screen.getByRole("button", { name: "Small" });
    expect(btn.classList.contains("btn-sm")).toBe(true);
  });
});
