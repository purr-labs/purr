import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { DiffSizeStat } from "./DiffSizeStat.tsx";

describe("DiffSizeStat", () => {
  it("renders nothing when additions and deletions are absent", () => {
    const { container } = render(<DiffSizeStat />);
    expect(container.firstChild).toBeNull();
  });

  it("renders additions, deletions, file count, and size tier badge", () => {
    render(<DiffSizeStat additions={120} deletions={45} changedFiles={4} />);
    const el = screen.getByLabelText("120 additions, 45 deletions, 4 files, Medium diff");
    expect(el.getAttribute("data-diff-size-tier")).toBe("M");
    expect(el.textContent).toContain("+120");
    expect(el.textContent).toContain("−45");
    expect(el.textContent).toContain("4f");
    expect(el.textContent).toContain("M");
  });

  it("omits inline file count when showFiles is false", () => {
    render(<DiffSizeStat additions={1200} deletions={300} changedFiles={18} showFiles={false} />);
    const el = screen.getByLabelText("1,200 additions, 300 deletions, 18 files, Extra large diff");
    expect(el.getAttribute("data-diff-size-tier")).toBe("XL");
    expect(el.textContent).not.toContain("18f");
    expect(el.textContent).toContain("+1200");
    expect(el.textContent).toContain("−300");
    expect(el.textContent).toContain("XL");
  });
});
