// Messages between purr and its Mermaid render frame are untrusted both ways: only the exact
// shapes below are read, and anything else is dropped.

import { describe, expect, it } from "vitest";
import { isFrameHello, parseFrameReply, parseFrameRequest } from "./mermaidFrameProtocol.ts";

const request = {
  type: "purr-mermaid-render",
  id: 3,
  source: "flowchart LR\n A-->B",
  themeVariables: { darkMode: false, fontSize: "13px", lineWidth: 2 },
};

describe("a render request", () => {
  it("is read in its exact shape", () => {
    expect(parseFrameRequest(request)).toEqual(request);
  });

  it.each([
    ["an extra field", { ...request, extra: 1 }],
    ["a fractional id", { ...request, id: 1.5 }],
    ["a NaN id", { ...request, id: Number.NaN }],
    ["a string id", { ...request, id: "3" }],
    ["a non-string source", { ...request, source: 1 }],
    ["a nested theme value", { ...request, themeVariables: { a: { b: 1 } } }],
    ["an array of theme variables", { ...request, themeVariables: [] }],
    ["another type", { ...request, type: "purr-mermaid-result" }],
    ["no object", "purr-mermaid-render"],
    ["null", null],
  ])("is dropped with %s", (_name, data) => {
    expect(parseFrameRequest(data)).toBeNull();
  });
});

describe("a reply", () => {
  it("is read with an svg or an error", () => {
    const svg = { type: "purr-mermaid-result", id: 1, svg: "<svg/>" };
    const error = { type: "purr-mermaid-result", id: 1, error: "Parse error" };
    expect(parseFrameReply(svg)).toEqual(svg);
    expect(parseFrameReply(error)).toEqual(error);
  });

  it.each([
    ["both svg and error", { type: "purr-mermaid-result", id: 1, svg: "<svg/>", error: "x" }],
    ["neither", { type: "purr-mermaid-result", id: 1 }],
    ["a non-string svg", { type: "purr-mermaid-result", id: 1, svg: 1 }],
    ["an error over 500 chars", { type: "purr-mermaid-result", id: 1, error: "x".repeat(501) }],
    ["an extra field", { type: "purr-mermaid-result", id: 1, svg: "", more: true }],
    ["an infinite id", { type: "purr-mermaid-result", id: Infinity, svg: "" }],
  ])("is dropped with %s", (_name, data) => {
    expect(parseFrameReply(data)).toBeNull();
  });

  it("keeps an error of exactly 500 chars", () => {
    const error = { type: "purr-mermaid-result", id: 1, error: "x".repeat(500) };
    expect(parseFrameReply(error)).toEqual(error);
  });
});

describe("the handshake", () => {
  it("knows ready and port by their exact shape", () => {
    expect(isFrameHello({ type: "purr-mermaid-ready" }, "purr-mermaid-ready")).toBe(true);
    expect(isFrameHello({ type: "purr-mermaid-port" }, "purr-mermaid-port")).toBe(true);
    expect(isFrameHello({ type: "purr-mermaid-ready", x: 1 }, "purr-mermaid-ready")).toBe(false);
    expect(isFrameHello({ type: "purr-mermaid-port" }, "purr-mermaid-ready")).toBe(false);
    expect(isFrameHello(null, "purr-mermaid-ready")).toBe(false);
  });
});
