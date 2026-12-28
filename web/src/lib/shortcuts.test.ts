import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  buildHelpSections,
  canRunShortcutScope,
  createSequenceTracker,
  formatChord,
  KEYBAR_ENTRIES,
  KEYBAR_MAX_ITEMS,
  keybarItems,
  matchesChord,
  matchesShortcut,
  pageReservedAccelerators,
  resolveFindCommand,
  resolveReviewNavCommand,
  SHORTCUTS,
  shortcutText,
  verifyKeybarEntries,
  verifyShortcutRegistry,
  withShortcut,
  type KeybarContext,
  type ShortcutDefinition,
  type ShortcutGateSnapshot,
} from "./shortcuts.ts";

const currentDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(currentDir, "..");
const repoRoot = resolve(webSrcDir, "../..");

const walkNonTestSources = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "test") continue;
      out.push(...walkNonTestSources(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
};

const openGate: ShortcutGateSnapshot = {
  signedOut: false,
  activeModal: null,
  drawerOpen: false,
  lightboxOpen: false,
  sessionsMenuOpen: false,
  prReady: true,
  hasPr: true,
  inCommitTab: false,
  activePanelKind: "diff",
};

const bare = (key: string, shiftKey = false) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey,
});

describe("shortcut registry & collision infrastructure", () => {
  it("verifies the live SHORTCUTS registry has zero overlapping-scope chord collisions", () => {
    expect(() => verifyShortcutRegistry(SHORTCUTS)).not.toThrow();
  });

  it("every ShortcutId in SHORTCUTS is referenced by non-test runtime code outside shortcuts.ts (zero dead entries)", () => {
    const shortcutsFile = resolve(currentDir, "shortcuts.ts");
    const sources = walkNonTestSources(webSrcDir).filter((f) => f !== shortcutsFile);
    const combinedRuntimeSource = [
      ...sources.map((f) => readFileSync(f, "utf8")),
      // Include `resolveFindCommand` and `resolveReviewNavCommand` inside `shortcuts.ts`
      readFileSync(shortcutsFile, "utf8").slice(
        readFileSync(shortcutsFile, "utf8").indexOf("export const resolveFindCommand"),
      ),
    ].join("\n");

    const deadIds = Object.keys(SHORTCUTS).filter(
      (id) => !combinedRuntimeSource.includes(`"${id}"`),
    );
    expect(
      deadIds,
      "Every registered ShortcutId must be wired into a real runtime handler or helper",
    ).toEqual([]);
  });

  it("rejects duplicate chords in overlapping scopes (e.g. anywhere vs editor, pr vs diff)", () => {
    const anywhereVsEditor: Record<string, ShortcutDefinition> = {
      "global.finder": {
        scope: "anywhere",
        chords: [{ mod: true, key: "k" }],
        help: { section: "Global", description: "open finder", order: 1 },
      },
      "editor.link": {
        scope: "editor",
        chords: [{ mod: true, key: "k" }],
        help: { section: "Comments", description: "insert link", order: 2 },
      },
    };
    expect(() => verifyShortcutRegistry(anywhereVsEditor)).toThrow(/Shortcut collision/);

    const prVsDiff: Record<string, ShortcutDefinition> = {
      "pr.refresh": {
        scope: "pr",
        chords: [{ shift: true, key: "R" }],
        help: { section: "Global", description: "refresh", order: 1 },
      },
      "diff.hunkReview": {
        scope: "diff",
        chords: [{ shift: true, key: "R" }],
        help: { section: "Files & diff", description: "hunk review", order: 2 },
      },
    };
    expect(() => verifyShortcutRegistry(prVsDiff)).toThrow(/Shortcut collision/);
  });

  it("allows intentional mnemonic reuse across strictly disjoint scopes (inbox vs diff, browse vs pr)", () => {
    const disjoint: Record<string, ShortcutDefinition> = {
      "diff.next": {
        scope: "diff",
        chords: [{ key: "n" }],
        help: { section: "Review navigation", description: "next unreviewed", order: 1 },
      },
      "inbox.next": {
        scope: "inbox",
        chords: [{ key: "n" }],
        help: { section: "Inbox", description: "next thread", order: 1 },
      },
      "browse.copy": {
        scope: "browse",
        chords: [{ key: "y" }],
        help: { section: "PR dashboard", description: "copy link", order: 1 },
      },
      "inbox.copy": {
        scope: "inbox",
        chords: [{ key: "y" }],
        help: { section: "Inbox", description: "copy thread link", order: 2 },
      },
    };
    expect(() => verifyShortcutRegistry(disjoint)).not.toThrow();
  });

  it("stays 100% in sync with desktop/src/menu.rs RESERVED list with zero filter exemptions", () => {
    const menuRs = readFileSync(resolve(repoRoot, "desktop/src/menu.rs"), "utf8");
    const reservedBlock = menuRs.match(/const RESERVED:\s*\[&str;\s*\d+\]\s*=\s*\[([\s\S]*?)\];/);
    expect(reservedBlock).not.toBeNull();
    const rustReserved = new Set(
      [...(reservedBlock![1] ?? "").matchAll(/"([^"]+)"/g)].map((m) =>
        m[1]!.replace(/\\\\/g, "\\").toLowerCase(),
      ),
    );

    const webReserved = pageReservedAccelerators();
    for (const chord of webReserved) {
      expect(
        rustReserved.has(chord.toLowerCase()),
        `desktop/src/menu.rs RESERVED must include "${chord}" so GTK/Windows menus cannot steal it`,
      ).toBe(true);
    }

    const acceleratorMatches = [
      ...menuRs.matchAll(/accelerator:\s*(?:if\s+MACOS\s*\{[^}]*\}|\s*Some\("([^"]+)"\))/g),
    ];
    for (const match of acceleratorMatches) {
      const accel = match[1];
      if (!accel) continue;
      expect(webReserved.map((c) => c.toLowerCase())).not.toContain(accel.toLowerCase());
    }
  });

  it("drives multi-key sequences (`g r`) via SequenceTracker with timeout expiry and modifier guards", () => {
    const tracker = createSequenceTracker(1000);

    // Normal `g` then `r` within 1s matches
    expect(tracker.match(bare("g"), "browse.groupByRepo", 100)).toBe(false);
    expect(tracker.match(bare("r"), "browse.groupByRepo", 500)).toBe(true);

    // Expired `g` (>1s) does not fire on `r`
    expect(tracker.match(bare("g"), "browse.groupByRepo", 1000)).toBe(false);
    expect(tracker.match(bare("r"), "browse.groupByRepo", 2500)).toBe(false);

    // Intervening unrelated key resets `g`
    expect(tracker.match(bare("g"), "browse.groupByRepo", 3000)).toBe(false);
    expect(tracker.match(bare("j"), "browse.groupByRepo", 3100)).toBe(false);
    expect(tracker.match(bare("r"), "browse.groupByRepo", 3200)).toBe(false);
  });

  it("formats chords consistently for macOS vs Windows/Linux", () => {
    expect(shortcutText("global.finder", "MacIntel")).toBe("⌘K");
    expect(shortcutText("global.finder", "Linux x86_64")).toBe("Ctrl+K");
    expect(shortcutText("global.finder", "Win32")).toBe("Ctrl+K");

    expect(withShortcut("Hide sidebar", "pr.toggleSidebar", "MacIntel")).toBe("Hide sidebar (⌘\\)");
    expect(withShortcut("Hide sidebar", "pr.toggleSidebar", "Win32")).toBe(
      "Hide sidebar (Ctrl+\\)",
    );

    expect(shortcutText("browse.selectRange", "MacIntel")).toBe("⇧X");
    expect(shortcutText("browse.selectRange", "Win32")).toBe("Shift+X");

    // Beside x (diff context) and r (file reviewed), a bare X or R would read as those keys.
    expect(shortcutText("pr.toggleHunkSymbol", "MacIntel")).toBe("⇧X");
    expect(shortcutText("pr.toggleHunkSymbol", "Win32")).toBe("Shift+X");
    expect(shortcutText("pr.toggleHunkSymbol", "Linux x86_64")).toBe("Shift+X");
    expect(shortcutText("pr.toggleHunkReviewed", "MacIntel")).toBe("⇧R");
    expect(shortcutText("pr.toggleHunkReviewed", "Win32")).toBe("Shift+R");

    expect(shortcutText("pr.changedSymbols", "MacIntel")).toBe("⇧⌘O");
    expect(shortcutText("pr.changedSymbols", "Linux x86_64")).toBe("Ctrl+Shift+O");

    expect(shortcutText("filter.matchCase", "MacIntel")).toBe("⌥C");
    expect(shortcutText("filter.matchCase", "Linux x86_64")).toBe("Alt+C");

    expect(formatChord({ alt: true, shift: true, key: "ArrowUp" }, "MacIntel")).toBe("⌥⇧↑");
    expect(formatChord({ alt: true, shift: true, key: "ArrowUp" }, "Win32")).toBe("Alt+Shift+↑");

    const pcHelp = buildHelpSections(undefined, "Linux x86_64");
    const globalKeys = pcHelp.find((s) => s.title === "Global")?.keys.map(([k]) => k) ?? [];
    expect(globalKeys).toContain("Ctrl+K");
    expect(globalKeys).toContain("Ctrl+\\");
  });

  it("enforces exact modifier matching, Option dead-key code fallback, AltGraph exemption, and IME guard", () => {
    expect(
      matchesShortcut(
        { key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "global.finder",
      ),
    ).toBe(false);
    expect(
      matchesShortcut(
        { key: "b", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "editor.bold",
      ),
    ).toBe(false);
    expect(
      matchesShortcut(
        { key: "ç", code: "KeyC", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
        "filter.matchCase",
      ),
    ).toBe(true);
    expect(
      matchesShortcut(
        {
          key: "[",
          metaKey: false,
          ctrlKey: true,
          altKey: true,
          shiftKey: false,
          getModifierState: (k) => k === "AltGraph",
        },
        "pr.prevScope",
      ),
    ).toBe(true);
    expect(
      matchesChord(
        {
          key: "j",
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          isComposing: true,
        },
        { key: "j" },
      ),
    ).toBe(false);
  });

  it("resolves find and review-nav commands with unified overlay, readiness, typing, and inbox gates", () => {
    const fEv = { key: "f", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const gEv = { key: "g", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const prevEv = { key: "g", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };

    expect(resolveFindCommand(fEv, null, openGate, false)).toBe("open");
    expect(resolveFindCommand(gEv, null, openGate, false)).toBeNull();
    expect(resolveFindCommand(gEv, null, openGate, true)).toBe("next");
    expect(resolveFindCommand(prevEv, null, openGate, true)).toBe("prev");

    // Blocked when session not ready (`prReady: false`), signedOut, sessionsMenuOpen, or typing outside FindBar
    expect(resolveFindCommand(fEv, null, { ...openGate, prReady: false }, false)).toBeNull();
    expect(resolveFindCommand(fEv, null, { ...openGate, signedOut: true }, false)).toBeNull();
    expect(
      resolveFindCommand(fEv, null, { ...openGate, sessionsMenuOpen: true }, false),
    ).toBeNull();

    const outsideInput = document.createElement("input");
    expect(resolveFindCommand(fEv, outsideInput, openGate, false)).toBeNull();

    const findBarWrap = document.createElement("div");
    findBarWrap.dataset.findBar = "main";
    const findInput = document.createElement("input");
    findBarWrap.appendChild(findInput);
    expect(resolveFindCommand(fEv, findInput, openGate, true)).toBe("open");
    expect(resolveFindCommand(gEv, findInput, openGate, true)).toBe("next");

    // The conversation's find input lets ⌘F through, and nothing else.
    const conversationBar = document.createElement("div");
    conversationBar.dataset.paneFind = "";
    const conversationInput = document.createElement("input");
    conversationBar.appendChild(conversationInput);
    expect(resolveFindCommand(fEv, conversationInput, openGate, true)).toBe("open");
    expect(resolveFindCommand(gEv, conversationInput, openGate, true)).toBeNull();

    // Review navigation: n/p yield to [data-inbox-panel], while g/G and pr shortcuts stay live!
    const inbox = document.createElement("div");
    inbox.dataset.inboxPanel = "";
    const inboxBtn = document.createElement("button");
    inbox.appendChild(inboxBtn);

    expect(resolveReviewNavCommand(bare("n"), null, openGate)).toBe("next");
    expect(resolveReviewNavCommand(bare("p"), null, openGate)).toBe("prev");
    expect(resolveReviewNavCommand(bare("n"), inbox, openGate)).toBeNull();
    expect(resolveReviewNavCommand(bare("p"), inboxBtn, openGate)).toBeNull();
    expect(resolveReviewNavCommand(bare("g"), inboxBtn, openGate)).toBe("back");
    expect(resolveReviewNavCommand(bare("G", true), inbox, openGate)).toBe("forward");
    expect(
      resolveReviewNavCommand(bare("n"), null, { ...openGate, activePanelKind: "blob" }),
    ).toBeNull();
    expect(
      resolveReviewNavCommand(bare("p"), null, { ...openGate, activePanelKind: "blob" }),
    ).toBeNull();
    expect(resolveReviewNavCommand(bare("g"), null, { ...openGate, activePanelKind: "blob" })).toBe(
      "back",
    );
    expect(
      resolveReviewNavCommand(bare("G", true), null, { ...openGate, activePanelKind: "blob" }),
    ).toBe("forward");
    expect(resolveReviewNavCommand(bare("g"), null, { ...openGate, inCommitTab: true })).toBe(
      "back",
    );
    expect(
      resolveReviewNavCommand(bare("G", true), null, { ...openGate, inCommitTab: true }),
    ).toBeNull();
    expect(resolveReviewNavCommand(bare("n"), null, { ...openGate, inCommitTab: true })).toBeNull();

    // `pr` scope stays live inside `[data-inbox-panel]` so `i`, `d`, `s`, `⌘\` work
    expect(canRunShortcutScope("pr", { ...bare("i"), target: inbox }, openGate)).toBe(true);
    expect(
      canRunShortcutScope(
        "pr",
        { ...bare("i"), target: inbox },
        { ...openGate, sessionsMenuOpen: true },
      ),
    ).toBe(false);
    expect(canRunShortcutScope("prOrCommit", bare("v"), { ...openGate, inCommitTab: true })).toBe(
      true,
    );
    expect(canRunShortcutScope("prOrCommit", bare("s"), { ...openGate, inCommitTab: true })).toBe(
      true,
    );
    expect(
      canRunShortcutScope(
        "code",
        { key: "F12", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
        { ...openGate, activePanelKind: "blob" },
      ),
    ).toBe(true);
    expect(
      canRunShortcutScope(
        "code",
        { key: "F12", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
        { ...openGate, prReady: false, hasPr: false, inCommitTab: true },
      ),
    ).toBe(true);
    expect(resolveFindCommand(fEv, null, { ...openGate, activePanelKind: "blob" }, false)).toBe(
      "open",
    );
    expect(
      resolveFindCommand(
        fEv,
        null,
        { ...openGate, prReady: false, hasPr: false, inCommitTab: true },
        false,
      ),
    ).toBe("open");

    expect(
      canRunShortcutScope("diffOrCommit", bare("x"), {
        ...openGate,
        prReady: false,
        hasPr: false,
        inCommitTab: true,
        activePanelKind: "diff",
      }),
    ).toBe(true);
    expect(
      canRunShortcutScope("diffOrCommit", bare("x"), {
        ...openGate,
        prReady: false,
        hasPr: false,
        inCommitTab: true,
        activePanelKind: "blob",
      }),
    ).toBe(false);
  });

  it("verifies global.commands formatting and derives all Keybar contexts cleanly from SHORTCUTS", () => {
    expect(shortcutText("global.commands", "MacIntel")).toBe("⇧⌘P");
    expect(shortcutText("global.commands", "Linux x86_64")).toBe("Ctrl+Shift+P");
    expect(shortcutText("global.commands", "Win32")).toBe("Ctrl+Shift+P");

    expect(() => verifyKeybarEntries(SHORTCUTS, KEYBAR_ENTRIES)).not.toThrow();

    const contexts: readonly KeybarContext[] = [
      "browse",
      "diff",
      "diffSelection",
      "removedSelection",
      "removal",
      "commit",
      "inbox",
      "rabbitHole",
      "help",
    ];
    for (const ctx of contexts) {
      const items = keybarItems(ctx, "MacIntel");
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThanOrEqual(KEYBAR_MAX_ITEMS);
    }

    expect(keybarItems("diff", "MacIntel")[0]).toEqual({
      id: "pr.nextUnreviewed",
      keys: ["n", "p"],
      label: "Next unreviewed",
    });
    expect(keybarItems("diff", "MacIntel")[1]).toEqual({
      id: "pr.toggleReviewed",
      keys: ["r"],
      label: "Mark file",
      subId: "pr.toggleHunkReviewed",
      subKey: "⇧R",
      subLabel: "hunk",
    });
    expect(keybarItems("browse", "Linux x86_64").find((i) => i.id === "global.commands")).toEqual({
      id: "global.commands",
      keys: ["Ctrl+Shift+P"],
      label: "Commands",
    });

    expect(() =>
      verifyKeybarEntries(SHORTCUTS, {
        ...KEYBAR_ENTRIES,
        help: Array.from({ length: KEYBAR_MAX_ITEMS + 1 }, (_, idx) => ({
          id: idx === 0 ? "global.commands" : "global.finder",
          label: "Overflow",
        })),
      }),
    ).toThrow(/max 6/);
  });
});

describe("the docked search panel", () => {
  it.each(["pr", "prOrCommit", "code", "diff", "diffOrCommit", "definitionPeek"] as const)(
    "is no place for a %s shortcut",
    (scope) => {
      const panel = document.createElement("div");
      panel.dataset.searchPanel = "";
      const inside = panel.appendChild(document.createElement("div"));
      const outside = document.createElement("div");
      const press = (target: HTMLElement): boolean =>
        canRunShortcutScope(scope, { ...bare("x"), target }, openGate);
      expect(press(outside)).toBe(true);
      expect(press(inside)).toBe(false);
    },
  );
});
