// Real Mermaid through the frame's runtime, its SVG then through purr's production sanitizer, with
// the prose sanitizer's global DOMPurify hooks registered (they must not touch Mermaid's output).
// Mermaid renders against the global document, so the runtime runs in a window shell over it whose
// parent is this window; the frame's isolation itself is checked in Chrome.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import mermaid from "mermaid";
// Import production prose sanitizer and markdown parser FIRST so all prose
// DOMPurify hooks are registered before Mermaid runs.
import { markdown } from "../markdown.ts";
import { sanitizeHtml } from "../lib/sanitizeHtml.ts";
import { buildThemeVariables, sanitizeMermaidSvg } from "../lib/mermaid.ts";
import type { FrameReply } from "../lib/mermaidFrameProtocol.ts";
import { startMermaidFrame } from "./runtime.ts";

/** Renders `source` with real Mermaid through the runtime, and answers its reply. */
const renderThroughRuntime = async (source: string): Promise<FrameReply> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a window shell: the runtime reads only its parent, document and addEventListener
  const shell = {
    parent: window,
    document,
    addEventListener: (type: string, listener: EventListener) =>
      window.addEventListener(type, listener),
  } as unknown as Window;
  startMermaidFrame(shell, mermaid);
  const { port1, port2 } = new MessageChannel();
  try {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "purr-mermaid-port" },
        source: window,
        ports: [port2],
      }),
    );
    const reply = new Promise<FrameReply>((resolve) => {
      port1.addEventListener("message", (event: MessageEvent<FrameReply>) => resolve(event.data));
      port1.start();
    });
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port1.postMessage({
      type: "purr-mermaid-render",
      id: 1,
      source,
      themeVariables: buildThemeVariables("light"),
    });
    return await reply;
  } finally {
    port1.close();
    port2.close();
  }
};

describe("real Mermaid integration with production prose sanitizer", () => {
  const originalGetBBox = Object.getOwnPropertyDescriptor(SVGElement.prototype, "getBBox");
  const originalGetComputedTextLength = Object.getOwnPropertyDescriptor(
    SVGElement.prototype,
    "getComputedTextLength",
  );

  beforeEach(() => {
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

    const reply = await renderThroughRuntime(source);
    expect(reply).toHaveProperty("svg");
    const svg = sanitizeMermaidSvg("svg" in reply ? reply.svg : "");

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
