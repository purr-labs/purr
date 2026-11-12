import { describe, expect, it } from "vitest";

import { placeTooltip, placeTooltipBeside } from "./useTooltip.ts";

describe("placeTooltipBeside", () => {
  const tooltipSize = { width: 360, height: 140 };
  const triggerRect = { top: 80, bottom: 110, left: 408, right: 908 };

  it("positions on right side when right side fits: left === anchor.right + 6, top === trigger.top", () => {
    const anchorRect = { top: 40, bottom: 340, left: 400, right: 960 };
    const viewport = { width: 1400, height: 900 };

    const pos = placeTooltipBeside(triggerRect, tooltipSize, anchorRect, viewport);
    expect(pos.left).toBe(anchorRect.right + 6);
    expect(pos.top).toBe(triggerRect.top);
    expect(pos.above).toBe(false);
    expect(pos.side).toBe("right");
  });

  it("flips to left side when right does not fit: left === anchor.left - width - 6", () => {
    const anchorRect = { top: 40, bottom: 340, left: 400, right: 980 };
    const viewport = { width: 1000, height: 900 };

    const pos = placeTooltipBeside(triggerRect, tooltipSize, anchorRect, viewport);
    expect(pos.left).toBe(anchorRect.left - tooltipSize.width - 6);
    expect(pos.top).toBe(triggerRect.top);
    expect(pos.above).toBe(false);
    expect(pos.side).toBe("left");
  });

  it("falls back to placeTooltip(trigger, size) when neither side fits", () => {
    const anchorRect = { top: 40, bottom: 340, left: 40, right: 660 };
    const viewport = { width: 700, height: 900 };

    const pos = placeTooltipBeside(triggerRect, tooltipSize, anchorRect, viewport);
    const fallback = placeTooltip(triggerRect, tooltipSize, viewport);
    expect(pos).toEqual(fallback);
  });

  it("clamps top into viewport: top clamps to innerHeight - height - 8 and minimum 8", () => {
    const anchorRect = { top: 40, bottom: 340, left: 400, right: 960 };
    const viewport = { width: 1400, height: 900 };

    // Near bottom: trigger.top = 850, clamped to 900 - 140 - 8 = 752
    const bottomTrigger = { top: 850, bottom: 880, left: 408, right: 908 };
    const posBottom = placeTooltipBeside(bottomTrigger, tooltipSize, anchorRect, viewport);
    expect(posBottom.top).toBe(viewport.height - tooltipSize.height - 8);

    // Near top: trigger.top = 2, clamped to 8
    const topTrigger = { top: 2, bottom: 32, left: 408, right: 908 };
    const posTop = placeTooltipBeside(topTrigger, tooltipSize, anchorRect, viewport);
    expect(posTop.top).toBe(8);
  });
});

describe("placeTooltip with gap and clampVertical", () => {
  it("places below with gap when room exists, clamps right overflow, flips above near bottom, and clamps tall cards", () => {
    const viewport = { width: 1200, height: 800 };
    const cardSize = { width: 380, height: 260 };
    const opts = { gap: 4, clampVertical: true };

    // 1. Plenty of room below and to the right
    expect(
      placeTooltip({ top: 100, bottom: 120, left: 200, right: 320 }, cardSize, viewport, opts),
    ).toEqual({ top: 124, left: 200, above: false });

    // 2. Near right edge: clamps left to 1200 - 380 - 8 = 812
    expect(
      placeTooltip({ top: 100, bottom: 120, left: 1020, right: 1180 }, cardSize, viewport, opts),
    ).toEqual({ top: 124, left: 812, above: false });

    // 3. Near bottom edge: flips above trigger to 650 - 260 - 4 = 386
    expect(
      placeTooltip({ top: 650, bottom: 670, left: 200, right: 320 }, cardSize, viewport, opts),
    ).toEqual({ top: 386, left: 200, above: true });

    // 4. Near both bottom and right edges: flips above AND clamps left
    expect(
      placeTooltip({ top: 650, bottom: 670, left: 1050, right: 1190 }, cardSize, viewport, opts),
    ).toEqual({ top: 386, left: 812, above: true });

    // 5. Tall card that fits neither below nor above: picks roomier side and clamps within 8px viewport margin
    expect(
      placeTooltip(
        { top: 240, bottom: 260, left: 200, right: 320 },
        { width: 380, height: 620 },
        viewport,
        opts,
      ),
    ).toEqual({ top: 172, left: 200, above: false });
  });
});
