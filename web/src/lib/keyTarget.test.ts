import { describe, expect, it } from "vitest";

import { isTypingTarget } from "./keyTarget.ts";

describe("isTypingTarget", () => {
  it("is true for text fields, textareas, selects and editable content", () => {
    for (const type of ["text", "search", "email", "number", "password", "url", "tel", "date"]) {
      expect(isTypingTarget({ tagName: "INPUT", type }), type).toBe(true);
    }
    expect(isTypingTarget({ tagName: "INPUT" }), "no type means text").toBe(true);
    expect(isTypingTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isTypingTarget({ tagName: "SELECT" })).toBe(true);
    expect(isTypingTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
  });

  it("is false for inputs that take no text, so shortcuts work after a click on one", () => {
    for (const type of [
      "checkbox",
      "radio",
      "button",
      "submit",
      "reset",
      "file",
      "range",
      "color",
    ]) {
      expect(isTypingTarget({ tagName: "INPUT", type }), type).toBe(false);
    }
    expect(isTypingTarget({ tagName: "INPUT", type: "CHECKBOX" }), "case-insensitive").toBe(false);
  });

  it("is false for everything else", () => {
    expect(isTypingTarget(null)).toBe(false);
    expect(isTypingTarget({ tagName: "DIV" })).toBe(false);
    expect(isTypingTarget({ tagName: "BUTTON", type: "button" })).toBe(false);
  });

  it("is false for readOnly textareas and inputs, so shortcuts work on locked fields", () => {
    expect(isTypingTarget({ tagName: "TEXTAREA", readOnly: true })).toBe(false);
    expect(isTypingTarget({ tagName: "INPUT", readOnly: true })).toBe(false);
    expect(isTypingTarget({ tagName: "INPUT", type: "text", readOnly: true })).toBe(false);

    const area = document.createElement("textarea");
    area.readOnly = true;
    expect(isTypingTarget(area)).toBe(false);

    const input = document.createElement("input");
    input.readOnly = true;
    expect(isTypingTarget(input)).toBe(false);
  });

  it("reads a real element the same way", () => {
    const box = document.createElement("input");
    box.type = "checkbox";
    const field = document.createElement("input");
    expect(isTypingTarget(box)).toBe(false);
    expect(isTypingTarget(field)).toBe(true);
    expect(isTypingTarget(document.createElement("textarea"))).toBe(true);
  });
});
