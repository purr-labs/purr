import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Sheet, SheetHead, SheetKeys } from "./Sheet.tsx";

describe("Sheet primitive", () => {
  it("renders with data-surface='sheet' and variant classes when open", () => {
    render(
      <Sheet open onOpenChange={() => {}} variant="help" aria-label="Help">
        <SheetHead title="Help Modal" />
        <div>Sheet body</div>
      </Sheet>,
    );

    const dialog = screen.getByRole("dialog", { name: "Help" });
    expect(dialog.getAttribute("data-surface")).toBe("sheet");
    expect(dialog.classList.contains("sheet")).toBe(true);
    expect(dialog.classList.contains("help")).toBe(true);
    expect(screen.getByText("Help Modal")).toBeDefined();
  });

  it("integrates with dismiss stack on Escape", () => {
    const handleOpenChange = vi.fn();
    render(
      <Sheet open onOpenChange={handleOpenChange} dismiss="stack" aria-label="Sheet">
        <div>Body</div>
      </Sheet>,
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(handleOpenChange).toHaveBeenCalledWith(false);
  });

  it("renders SheetHead close button and SheetKeys footer", () => {
    const handleClose = vi.fn();
    render(
      <Sheet open onOpenChange={() => {}} aria-label="Sheet">
        <SheetHead title="Title" onClose={handleClose} />
        <div>Body</div>
        <SheetKeys>
          <span>⌘K to close</span>
        </SheetKeys>
      </Sheet>,
    );

    const closeBtn = screen.getByRole("button", { name: "Close" });
    fireEvent.click(closeBtn);
    expect(handleClose).toHaveBeenCalledTimes(1);
    expect(screen.getByText("⌘K to close")).toBeDefined();
  });

  it("restores focus to previous active element on close", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const { rerender } = render(
      <Sheet open onOpenChange={() => {}} aria-label="Modal">
        <button type="button">Inside</button>
      </Sheet>,
    );

    rerender(
      <Sheet open={false} onOpenChange={() => {}} aria-label="Modal">
        <button type="button">Inside</button>
      </Sheet>,
    );

    expect(document.activeElement).toBe(trigger);
    document.body.removeChild(trigger);
  });
});

describe("Sheet variant surfaces", () => {
  it("settings variant leaves no top padding for the sticky header to pin flush", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "Sheet.module.css"),
      "utf-8",
    );
    const block = /\.settings\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(block).toMatch(/padding:\s*0 16px 16px/);
    expect(block).toMatch(/overflow-y:\s*auto/);
  });
});
