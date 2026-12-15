import { afterEach, beforeEach, describe, expect, it } from "vitest";
// Import production prose sanitizer and markdown parser FIRST so all prose
// DOMPurify hooks are registered before Mermaid runs.
import { markdown } from "../markdown.ts";
import { sanitizeHtml } from "./sanitizeHtml.ts";
import { clearMermaidCache, renderMermaidDiagram } from "./mermaid.ts";

describe("real Mermaid integration with production prose sanitizer", () => {
  const originalGetBBox = Object.getOwnPropertyDescriptor(SVGElement.prototype, "getBBox");
  const originalGetComputedTextLength = Object.getOwnPropertyDescriptor(
    SVGElement.prototype,
    "getComputedTextLength",
  );

  beforeEach(() => {
    clearMermaidCache();
    // jsdom does not implement SVG text layout metrics; stub minimal geometry
    // so Mermaid's real flowchart renderer completes end-to-end.
    Object.defineProperty(SVGElement.prototype, "getBBox", {
      configurable: true,
      value: () => ({ x: 0, y: 0, width: 80, height: 24 }),
    });
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      configurable: true,
      value: () => 60,
    });
  });

  afterEach(() => {
    if (originalGetBBox === undefined) {
      Reflect.deleteProperty(SVGElement.prototype, "getBBox");
    } else {
      Object.defineProperty(SVGElement.prototype, "getBBox", originalGetBBox);
    }
    if (originalGetComputedTextLength === undefined) {
      Reflect.deleteProperty(SVGElement.prototype, "getComputedTextLength");
    } else {
      Object.defineProperty(
        SVGElement.prototype,
        "getComputedTextLength",
        originalGetComputedTextLength,
      );
    }
    document.body.innerHTML = "";
  });

  it("preserves root SVG id, flowchart classes, custom node fill, and inline styles after prose hooks are registered", async () => {
    // Exercise prose sanitizer first to confirm hooks are active.
    expect(sanitizeHtml('<div style="color:red">hi</div>')).toBe("<div>hi</div>");
    expect(markdown("10. tenth item").html).toContain('<ol start="10">');

    const source = [
      "graph TD",
      "  A[Start Node] --> B[End Node]",
      "  style A fill:#f9f,stroke:#333,stroke-width:2px",
    ].join("\n");

    const svg = await renderMermaidDiagram(source, {
      effective: "light",
      family: "github-light",
    });

    const host = document.createElement("div");
    host.innerHTML = svg;
    const rootSvg = host.querySelector("svg");
    expect(rootSvg).not.toBeNull();
    expect(rootSvg?.getAttribute("id")).toMatch(/^purr-mermaid-/);
    expect(rootSvg?.getAttribute("class")).toContain("flowchart");
    expect(host.querySelectorAll("[style]").length).toBeGreaterThan(0);
    expect(svg).toContain("#f9f");
    expect(svg).toContain("Start Node");
    expect(svg).toContain("End Node");

    // Prose sanitizer remains unaffected after Mermaid ran.
    expect(sanitizeHtml('<span style="color:blue">nope</span>')).toBe("<span>nope</span>");
  });
});
