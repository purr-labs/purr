import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { BusyAnnouncer, ButtonProgress, LoadingLine, SkeletonRows, Spinner } from "./Spinner.tsx";

// Read the raw stylesheet the same way styles.test.ts does — vitest does not
// process CSS, so the reduced-motion branch (a `@media` override, not a JS
// code path) is verified by reading the source rather than rendering it.
const css = readFileSync(join(dirname(__filename), "../styles.css"), "utf-8");

describe("Spinner", () => {
  it("renders an aria-hidden SVG glyph — decoration only, never a standalone status", () => {
    const { container } = render(<Spinner />);
    const svg = container.querySelector("svg.spinner");
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
  });

  it("sizes via a size-specific class, defaulting to md", () => {
    const { container: def } = render(<Spinner />);
    expect(def.querySelector(".spinner-md")).toBeTruthy();
    const { container: sm } = render(<Spinner size="sm" />);
    expect(sm.querySelector(".spinner-sm")).toBeTruthy();
    const { container: lg } = render(<Spinner size="lg" />);
    expect(lg.querySelector(".spinner-lg")).toBeTruthy();
  });

  it("spins via a CSS animation on the arc, not a JS timer", () => {
    expect(css).toMatch(/\.spinner-arc\s*{[^}]*animation:\s*spinner-spin/);
  });

  it("falls back to a subtle opacity pulse under prefers-reduced-motion", () => {
    const reducedMotionBlock = /@media \(prefers-reduced-motion: reduce\)\s*{([^{}]*{[^}]*})+/.exec(
      css,
    )?.[0];
    expect(reducedMotionBlock).toBeTruthy();
    // At least one reduced-motion block retargets the spinner's own arc to
    // the pulse keyframe instead of the spin one.
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) {\s*\.spinner-arc\s*{\s*animation:\s*spinner-pulse/,
    );
  });
});

describe("LoadingLine", () => {
  it("is the one live region a screen reader announces — role=status, aria-live=polite", () => {
    render(<LoadingLine text="Loading…" />);
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("Loading…");
  });

  it("renders exactly the text passed in — the live region's announced text, unchanged", () => {
    render(<LoadingLine text="Loading review data…" />);
    expect(screen.getByRole("status").textContent).toBe("Loading review data…");
  });

  it("hides its own spinner glyph from the accessible tree", () => {
    const { container } = render(<LoadingLine text="Loading…" />);
    expect(container.querySelector("svg[aria-hidden='true']")).toBeTruthy();
  });

  it("merges a caller's className onto its own, preserving existing layout classes", () => {
    const { container } = render(<LoadingLine text="Loading…" className="empty" />);
    const status = container.querySelector(".loading-line");
    expect(status?.classList.contains("empty")).toBe(true);
  });
});

describe("ButtonProgress", () => {
  it("shows the idle label, hides the busy one from the accessible tree, while not busy", () => {
    const { container } = render(
      <button>
        <ButtonProgress busy={false} idleLabel="Edit" busyLabel="Saving…" />
      </button>,
    );
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    const busySlot = container.querySelector(".btn-progress-busy");
    expect(busySlot?.getAttribute("aria-hidden")).toBe("true");
  });

  it("shows the busy label, hides the idle one from the accessible tree, while busy", () => {
    const { container } = render(
      <button>
        <ButtonProgress busy idleLabel="Edit" busyLabel="Saving…" />
      </button>,
    );
    expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
    const idleSlot = container.querySelector(".btn-progress-slot:not(.btn-progress-busy)");
    expect(idleSlot?.getAttribute("aria-hidden")).toBe("true");
  });

  it("renders a spinner glyph beside the busy label", () => {
    const { container } = render(
      <button>
        <ButtonProgress busy idleLabel="Edit" busyLabel="Saving…" />
      </button>,
    );
    expect(container.querySelector(".btn-progress-busy svg.spinner")).toBeTruthy();
  });

  it("reserves width via a CSS grid stack — both labels occupy the same grid cell", () => {
    expect(css).toMatch(/\.btn-progress\s*{[^}]*display:\s*inline-grid/);
    expect(css).toMatch(/\.btn-progress-slot\s*{[^}]*grid-area:\s*1 \/ 1/);
    // The inactive slot keeps its layout box (`visibility: hidden`, not
    // `display: none`) so the grid's own column stays sized to the wider
    // of the two labels even while only one paints.
    expect(css).toMatch(/\.btn-progress-slot\[aria-hidden="true"\]\s*{[^}]*visibility:\s*hidden/);
  });
});

/** A busy `ButtonProgress` alongside the shared `BusyAnnouncer` — the pair
 * every announcer test below re-renders with a different `busy`. */
const BusyHarness = ({ busy }: { busy: boolean }): ReactNode => (
  <>
    <BusyAnnouncer />
    <button>
      <ButtonProgress busy={busy} idleLabel="Edit" busyLabel="Saving…" />
    </button>
  </>
);

/** Same pairing, but the button itself can unmount — for the "clears on
 * unmount mid-mutation" case, where toggling `busy` alone can't reproduce
 * the thing being tested (the button going away entirely). */
const UnmountableBusyHarness = ({ mounted }: { mounted: boolean }): ReactNode => (
  <>
    <BusyAnnouncer />
    {mounted && (
      <button>
        <ButtonProgress busy idleLabel="Reply" busyLabel="Replying…" />
      </button>
    )}
  </>
);

describe("BusyAnnouncer — the shared live region ButtonProgress writes into", () => {
  it("is visually hidden but a live region — present for assistive tech, invisible on screen", () => {
    const { container } = render(<BusyAnnouncer />);
    const region = screen.getByRole("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.className).toContain("visually-hidden");
    expect(container.querySelector(".visually-hidden")).toBeTruthy();
  });

  it("carries the busy label while a ButtonProgress is busy, and empties once it isn't", () => {
    const { rerender } = render(<BusyHarness busy={false} />);
    expect(screen.getByRole("status").textContent).toBe("");

    rerender(<BusyHarness busy={true} />);
    expect(screen.getByRole("status").textContent).toBe("Saving…");

    rerender(<BusyHarness busy={false} />);
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("clears its announcement if the busy button unmounts mid-mutation", () => {
    const { rerender } = render(<UnmountableBusyHarness mounted={true} />);
    expect(screen.getByRole("status").textContent).toBe("Replying…");

    rerender(<UnmountableBusyHarness mounted={false} />);
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("joins two simultaneously busy buttons rather than dropping either", () => {
    render(
      <>
        <BusyAnnouncer />
        <button>
          <ButtonProgress busy idleLabel="Reply" busyLabel="Replying…" />
        </button>
        <button>
          <ButtonProgress busy idleLabel="×" busyLabel="removing…" />
        </button>
      </>,
    );
    const text = screen.getByRole("status").textContent;
    expect(text).toContain("Replying…");
    expect(text).toContain("removing…");
  });
});

describe("SkeletonRows", () => {
  it("renders the requested number of decorative rows, hidden from the accessible tree", () => {
    const { container } = render(<SkeletonRows count={4} />);
    expect(container.querySelectorAll(".skeleton-row")).toHaveLength(4);
    expect(container.querySelector(".skeleton-rows")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("gives each row one bar per configured column width", () => {
    const { container } = render(<SkeletonRows count={2} widths={[10, 20, 30]} />);
    const rows = container.querySelectorAll(".skeleton-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelectorAll(".skeleton-bar")).toHaveLength(3);
  });
});
