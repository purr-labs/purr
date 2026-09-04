import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { Help, SECTIONS } from "./Help.tsx";

const read = (name: string): string => readFileSync(join(dirname(__filename), name), "utf-8");

const appSource = read("../App.tsx");
const diffPaneSource = read("./DiffPane.tsx");
const commitRailSource = read("./CommitRail.tsx");
const inboxSource = read("./InboxPanel.tsx");

/**
 * Every documented key, paired with a check that it corresponds to a REAL
 * binding in the source that actually implements it — not just a `dt` this
 * component happens to render. Two entries went stale in a previous batch (a
 * rename on one side, a removed binding on the other) and nothing caught it
 * until a human noticed; this is the regression guard for that. Matched
 * against literal snippets from the handler's own source rather than a
 * parallel fixture, so a rename on the handler's side fails this test
 * instead of leaving the two silently drifting apart again.
 */
const BINDING_CHECKS: Record<string, () => boolean> = {
  "⌘K": () =>
    appSource.includes('event.key.toLowerCase() === "k"') &&
    appSource.includes("selectorOpen: !state.selectorOpen"),
  "?": () => appSource.includes('"?": () => useUi.setState'),
  "j / k": () =>
    appSource.includes("j: () => moveFile(1)") && appSource.includes("k: () => moveFile(-1)"),
  "] / [": () =>
    appSource.includes('"]": () => moveCommit(1)') &&
    appSource.includes('"[": () => moveCommit(-1)'),
  "⇧click a commit": () => commitRailSource.includes("selectCommit(commit.oid, event.shiftKey)"),
  r: () => appSource.includes("r: toggleReviewed"),
  a: () => appSource.includes("a: markAllInScope"),
  v: () => appSource.includes("v: toggleView"),
  f: () => appSource.includes("f: toggleFolderView"),
  w: () => appSource.includes("w: toggleWhitespace"),
  x: () => appSource.includes("x: cycleContext"),
  "/": () => appSource.includes('"/": () => document.getElementById("file-filter")'),
  "drag / ⇧click line numbers": () =>
    diffPaneSource.includes("beginLineSelection(path, side, line, event.shiftKey)"),
  c: () => appSource.includes("c: () => {"),
  "⌘↵ in a comment box": () =>
    (diffPaneSource.match(/event\.key === "Enter" && \(event\.metaKey \|\| event\.ctrlKey\)/g)
      ?.length ?? 0) > 0,
  l: () => appSource.includes("l: () => {"),
  i: () => appSource.includes("i: toggleInbox"),
  "n / p": () => inboxSource.includes('case "n":') && inboxSource.includes('case "p":'),
  "o / ↵": () => inboxSource.includes('case "o":') && inboxSource.includes('case "Enter":'),
  e: () => inboxSource.includes('case "e":'),
  "⌘↵ elsewhere": () =>
    appSource.includes('(event.metaKey || event.ctrlKey) && event.key === "Enter"') &&
    appSource.includes("drawerOpen: true"),
  s: () => appSource.includes("s: () => useUi.setState((state) => ({ searchPanelOpen"),
  d: () => appSource.includes("d: toggleConversation"),
};

describe("Help", () => {
  beforeEach(() => resetUi());

  it("renders nothing when closed", () => {
    render(<Help />);
    expect(screen.queryByText("Keyboard")).toBeNull();
  });

  it("renders every section as its own titled group, in order", () => {
    useUi.setState({ helpOpen: true });
    render(<Help />);
    expect(
      screen.getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent),
    ).toEqual(SECTIONS.map((section) => section.title));
  });

  it("renders every documented key and its description", () => {
    useUi.setState({ helpOpen: true });
    render(<Help />);
    for (const section of SECTIONS) {
      for (const [key, description] of section.keys) {
        expect(screen.getByText(key)).toBeTruthy();
        expect(screen.getByText(description)).toBeTruthy();
      }
    }
  });

  it("documents no stale key — every entry maps to a real binding in the handler it claims", () => {
    const allKeys = SECTIONS.flatMap((section) => section.keys.map(([key]) => key));
    const undocumented = allKeys.filter((key) => !(key in BINDING_CHECKS));
    expect(undocumented, "add a BINDING_CHECKS entry for every new key").toEqual([]);
    for (const key of allKeys) {
      expect(BINDING_CHECKS[key]!(), `"${key}" has no matching binding in source`).toBe(true);
    }
  });
});
