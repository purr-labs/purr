import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import {
  KRAKEN_APPEAR_MS,
  KRAKEN_BOOT_STARTED_AT,
  KRAKEN_FRAMES,
  KRAKEN_LOOP_MS,
  KRAKEN_REST_FRAME,
  KRAKEN_RISE_MS,
  KrakenLoader,
  KrakenSplash,
} from "./KrakenLoader.tsx";

const here = dirname(__filename);
const sprite = readFileSync(join(here, "../assets/kraken-loader.svg"), "utf-8");
// vitest does not process CSS, so the animation and its reduced-motion branch
// are verified by reading the module's source, same as Spinner.test.tsx does.
const css = readFileSync(join(here, "KrakenLoader.module.css"), "utf-8");

const loader = (container: HTMLElement): HTMLElement => {
  const el = container.firstElementChild;
  if (!(el instanceof HTMLElement)) throw new Error("KrakenLoader rendered nothing");
  return el;
};

describe("KrakenLoader", () => {
  it("is decoration only: aria-hidden, like the Spinner it stands in for", () => {
    const { container } = render(<KrakenLoader />);
    expect(loader(container).getAttribute("aria-hidden")).toBe("true");
  });

  it("sizes itself from the `size` prop", () => {
    const { container } = render(<KrakenLoader size={48} />);
    expect(loader(container).style.getPropertyValue("--kraken-size")).toBe("48px");
  });

  it("hands the sprite and its timing to the stylesheet", () => {
    const { container } = render(<KrakenLoader />);
    const style = loader(container).style;
    expect(style.getPropertyValue("--kraken-sprite")).toMatch(/^url\(".*kraken-loader\.svg"\)$/);
    expect(style.getPropertyValue("--kraken-frames")).toBe(String(KRAKEN_FRAMES));
    expect(style.getPropertyValue("--kraken-loop")).toBe(`${KRAKEN_LOOP_MS}ms`);
    expect(style.getPropertyValue("--kraken-rest")).toBe(String(KRAKEN_REST_FRAME));
  });

  // The sprite is generated (design/loader/gen-kraken-loader.mjs); the frame
  // count lives here. If they drift, playback steps into a neighbouring cell
  // and the arm tears — pin them together.
  it("steps through exactly as many cells as the sprite holds", () => {
    const viewBox = /viewBox="0 0 (\d+) 32"/.exec(sprite);
    expect(viewBox).toBeTruthy();
    expect(Number(viewBox![1]) / 32).toBe(KRAKEN_FRAMES);
    expect(KRAKEN_REST_FRAME).toBeGreaterThanOrEqual(0);
    expect(KRAKEN_REST_FRAME).toBeLessThan(KRAKEN_FRAMES);
  });

  it("plays by stepping a transform (compositor-only), not by repainting", () => {
    expect(css).toMatch(
      /animation:\s*kraken-strip\s+var\(--kraken-loop\)\s+steps\(var\(--kraken-frames\)\)/,
    );
    expect(css).toMatch(/@keyframes kraken-strip\s*{\s*to\s*{\s*transform:\s*translateX\(-100%\)/);
  });

  it("holds the icon pose under prefers-reduced-motion instead of slithering", () => {
    const block = /@media \(prefers-reduced-motion: reduce\)\s*{([\s\S]*?)\n}/.exec(css)?.[1];
    expect(block).toBeTruthy();
    expect(block).toMatch(/animation:\s*none/);
    expect(block).toMatch(/var\(--kraken-rest\)/);
  });
});

describe("KrakenLoader timing", () => {
  afterEach(() => vi.restoreAllMocks());
  const prop = (container: HTMLElement, name: string): string =>
    loader(container).style.getPropertyValue(name);

  it("starts at the rise by default, so even a short wait sees the arm, not just bubbles", () => {
    const { container } = render(<KrakenLoader />);
    expect(prop(container, "--kraken-delay")).toBe(`-${KRAKEN_RISE_MS}ms`);
  });

  it("can start at the top of the loop instead, bubbles first", () => {
    const { container } = render(<KrakenLoader startAt="bubbles" />);
    expect(prop(container, "--kraken-delay")).toBe("0ms");
  });

  it("fades in only after a beat, so a load that finishes quickly never flashes it", () => {
    const { container } = render(<KrakenLoader />);
    expect(prop(container, "--kraken-appear")).toBe(`${KRAKEN_APPEAR_MS}ms`);
    expect(css).toMatch(/animation:\s*kraken-appear\s[^;]*var\(--kraken-appear\)\s+both/);
  });

  // A loader that replaces another mid-wait (the boot splash, handed from
  // main.tsx to App) must continue the same loop, not restart it or fade in
  // a second time.
  it("picks up where a wait that began earlier would be, rather than restarting", () => {
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    const { container } = render(<KrakenLoader since={9_500} />);
    expect(prop(container, "--kraken-delay")).toBe(`-${KRAKEN_RISE_MS + 500}ms`);
    expect(prop(container, "--kraken-appear")).toBe(`${KRAKEN_APPEAR_MS - 500}ms`);
  });
});

describe("KrakenSplash", () => {
  afterEach(() => vi.restoreAllMocks());

  it("announces startup, with the kraken inside the one live region", () => {
    render(<KrakenSplash />);
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Starting purr…");
    expect(status.querySelector('[style*="--kraken-sprite"]')).toBeTruthy();
  });

  it("times itself from boot, so each splash that takes over continues the same loop", () => {
    vi.spyOn(performance, "now").mockReturnValue(KRAKEN_BOOT_STARTED_AT + 2_000);
    const { container } = render(<KrakenSplash />);
    const el = container.querySelector<HTMLElement>('[style*="--kraken-sprite"]');
    expect(el?.style.getPropertyValue("--kraken-delay")).toBe(`-${KRAKEN_RISE_MS + 2_000}ms`);
  });
});
