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
