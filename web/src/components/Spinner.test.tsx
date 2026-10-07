import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { BusyAnnouncer, ButtonProgress, LoadingLine, SkeletonRows, Spinner } from "./Spinner.tsx";

// Read the raw stylesheet the same way styles.test.ts does — vitest does not
// process CSS, so the reduced-motion branch (a `@media` override, not a JS
// code path) is verified by reading the source rather than rendering it.
const css = readFileSync(join(dirname(__filename), "../styles/base.css"), "utf-8");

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

  it("takes a replacement indicator: the glyph changes, the live region does not", () => {
    render(
      <LoadingLine text="Opening…" indicator={<span data-probe="glyph" aria-hidden="true" />} />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Opening…");
    expect(status.querySelector("[data-probe=glyph]")).toBeTruthy();
    expect(status.querySelector(".spinner")).toBeNull();
  });
});

describe("ButtonProgress", () => {
  it("shows the idle label visibly, no spinner, while not busy", () => {
    const { container } = render(
      <button>
        <ButtonProgress busy={false} idleLabel="Edit" busyLabel="Saving…" />
      </button>,
    );
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    expect(container.querySelector(".btn-progress-busy")).toBeNull();
    expect(container.textContent).toContain("Edit");
    expect(container.textContent).not.toContain("Saving…");
  });

  it("while busy: keeps idle label in layout for width, centers spinner, hides busy text from visible view, and calls announcer", () => {
    const { container } = render(
      <>
        <BusyAnnouncer />
        <button aria-busy="true">
          <ButtonProgress busy idleLabel="Edit" busyLabel="Saving…" />
        </button>
      </>,
    );
    // Accessible name reflects the busy action (via visually-hidden label)
    expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
    // Idle slot is kept in layout but hidden from accessible tree via aria-hidden="true"
    const idleSlot = container.querySelector(".btn-progress-slot:not(.btn-progress-busy)");
    expect(idleSlot).toBeTruthy();
    expect(idleSlot?.getAttribute("aria-hidden")).toBe("true");
    expect(idleSlot?.textContent).toContain("Edit");
    // Spinner is present in the busy slot
    const busySlot = container.querySelector(".btn-progress-busy");
    expect(busySlot).toBeTruthy();
    expect(busySlot?.querySelector("svg.spinner")).toBeTruthy();
    // Busy label text is in a visually-hidden span, not rendered visibly in normal layout
    expect(busySlot?.querySelector(".visually-hidden")?.textContent).toBe("Saving…");
    // BusyAnnouncer live region announces the busy label
    expect(screen.getByRole("status").textContent).toBe("Saving…");
  });

  it("reserves width via a CSS grid stack — both labels occupy the same grid cell", () => {
    expect(css).toMatch(/\.btn-progress\s*{[^}]*display:\s*inline-grid/);
    expect(css).toMatch(/\.btn-progress-slot\s*{[^}]*grid-area:\s*1 \/ 1/);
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

/** TWO independent `ButtonProgress`es sharing the SAME busy label (e.g. two
 * different comments both mid-edit) — each keeps its own id in the shared
 * store (a fresh `useId()` per instance), so `firstBusy`/`secondBusy` can
 * toggle independently to prove one finishing does not blank the region
 * while its identically-labeled twin is still going. */
const DuplicateLabelHarness = ({
  firstBusy,
  secondBusy,
}: {
  firstBusy: boolean;
  secondBusy: boolean;
}): ReactNode => (
  <>
    <BusyAnnouncer />
    <button>
      <ButtonProgress busy={firstBusy} idleLabel="Edit" busyLabel="Saving…" />
    </button>
    <button>
      <ButtonProgress busy={secondBusy} idleLabel="Edit" busyLabel="Saving…" />
    </button>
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

  it("dedupes two simultaneously busy buttons that share the SAME label — announced once, not stuttered", () => {
    render(<DuplicateLabelHarness firstBusy={true} secondBusy={true} />);
    expect(screen.getByRole("status").textContent).toBe("Saving…");
  });

  it("still joins DISTINCT labels even when one of them repeats elsewhere", () => {
    render(
      <>
        <BusyAnnouncer />
        <button>
          <ButtonProgress busy idleLabel="Edit" busyLabel="Saving…" />
        </button>
        <button>
          <ButtonProgress busy idleLabel="Edit" busyLabel="Saving…" />
        </button>
        <button>
          <ButtonProgress busy idleLabel="Reply" busyLabel="Replying…" />
        </button>
      </>,
    );
    // "Saving…" once (deduped), "Replying…" once (distinct) — never
    // "Saving…, Saving…, Replying…".
    expect(screen.getByRole("status").textContent).toBe("Saving…, Replying…");
  });

  it("keeps the region non-empty when one of two identically-labeled buttons finishes but its twin is still busy", () => {
    const { rerender } = render(<DuplicateLabelHarness firstBusy={true} secondBusy={true} />);
    expect(screen.getByRole("status").textContent).toBe("Saving…");

    // The FIRST button's own save lands; the SECOND's is still in flight —
    // dropping the first's entry from the shared store must not blank an
    // announcement the still-busy twin is equally entitled to.
    rerender(<DuplicateLabelHarness firstBusy={false} secondBusy={true} />);
    expect(screen.getByRole("status").textContent).toBe("Saving…");

    // And once the second settles too, the region genuinely empties.
    rerender(<DuplicateLabelHarness firstBusy={false} secondBusy={false} />);
    expect(screen.getByRole("status").textContent).toBe("");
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
