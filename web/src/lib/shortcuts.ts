import { useEffect, useRef } from "react";
import type { ProviderCapabilities, ProviderCapability } from "@purr/api-types";
import { hasOpenExternalModal, hasOpenInteractiveOverlay } from "../ui/surface.ts";
import { isTypingTarget } from "./keyTarget.ts";

/**
 * Canonical keyboard shortcut infrastructure (`AGENTS.md` §5: one source of truth).
 *
 * Every keyboard shortcut in Purr's web UI is declared once in `SHORTCUTS`:
 * - Runtime handlers match events via `matchesShortcut` (single chords) or
 *   `SequenceTracker.match` (timed multi-key sequences like `g r`).
 * - Tooltips, `<Kbd>` badges, and `Help.tsx` (`buildHelpSections`) derive their
 *   labels from `SHORTCUTS` via `shortcutText` / `withShortcut` (enforced by
 *   `purr/shortcut-discipline` in `lint/purr-plugin.mjs`).
 * - Context & overlay gating (`canRunShortcutScope`, `resolveFindCommand`,
 *   `resolveReviewNavCommand`) lives in one place backed by `ui/surface.ts`.
 * - `verifyShortcutRegistry()` runs at module load and throws immediately if two
 *   shortcuts in overlapping scopes claim the same normalized chord.
 */

export type ShortcutScope =
  | "anywhere"
  | "global"
  | "pr"
  | "prOrCommit"
  | "code"
  | "diff"
  | "diffOrCommit"
  | "inbox"
  | "rabbitHole"
  | "browse"
  | "editor"
  | "fileFilter"
  | "findBar"
  | "definitionPeek"
  | "searchSheet"
  | "sessionsMenu"
  | "finderInput";

export type HelpSectionTitle =
  | "Global"
  | "Navigation"
  | "Review navigation"
  | "Files & diff"
  | "Comments"
  | "Inbox"
  | "PR dashboard";

export type KeyChord =
  | {
      readonly kind?: "single";
      /** Platform primary modifier: `⌘` on macOS, `Ctrl` on Windows/Linux (accepts `metaKey || ctrlKey`). */
      readonly mod?: boolean;
      /** `⌥` on macOS, `Alt` on Windows/Linux. */
      readonly alt?: boolean;
      /** `⇧` / `Shift`. */
      readonly shift?: boolean;
      /** `event.key` value (ASCII letters matched case-insensitively when modified). */
      readonly key: string;
      /** Render `⇧X` instead of bare uppercase `X` when paired with an unshifted twin (`g / ⇧G`, `x / ⇧X`). */
      readonly shiftGlyph?: boolean;
    }
  | {
      readonly kind: "sequence";
      readonly keys: readonly [string, string];
    };

export interface HelpEntrySpec {
  readonly section: HelpSectionTitle;
  readonly description: string;
  /** Optional contextual qualifier appended to the formatted key in Help (e.g. `"in the inbox"`, `"elsewhere"`). */
  readonly contextSuffix?: string;
  /** Pair this shortcut on the same Help `<dt>` row after `pairAfter` (e.g. `j / k`, `g / ⇧G`, `⌘G / ⇧⌘G`). */
  readonly pairAfter?: string;
  /** Ordering rank within `section`. */
  readonly order: number;
  /** A capability this shortcut exists for: Help lists it only where the provider offers it. */
  readonly requires?: ProviderCapability;
  /** What the shortcut does instead where the provider does not offer `capability`. */
  readonly without?: { readonly capability: ProviderCapability; readonly description: string };
}

export interface ShortcutDefinition {
  readonly scope: ShortcutScope;
  readonly chords: readonly [KeyChord, ...KeyChord[]];
  /** Every shortcut must either appear in Help (`HelpEntrySpec`) or name the primary shortcut it aliases. */
  readonly help: HelpEntrySpec | { readonly aliasOf: string };
}

export interface ShortcutEventLike {
  readonly key: string;
  readonly code?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing?: boolean;
  readonly defaultPrevented?: boolean;
  readonly nativeEvent?: { readonly isComposing?: boolean };
  getModifierState?: (keyArg: "AltGraph") => boolean;
}

const isAsciiLetter = (key: string): boolean => /^[a-zA-Z]$/.test(key);

export const isNonApplePlatform = (platform?: string): boolean => {
  const value = platform ?? (typeof navigator !== "undefined" ? navigator.platform : "");
  return /^(?:Win|Linux)/i.test(value);
};

const KEY_GLYPHS_APPLE: Readonly<Record<string, string>> = {
  Enter: "↵",
  Backspace: "⌫",
  Tab: "⇥",
  Escape: "esc",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  " ": "Space",
};

const KEY_GLYPHS_PC: Readonly<Record<string, string>> = {
  Enter: "↵",
  Backspace: "Backspace",
  Tab: "Tab",
  Escape: "Esc",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  " ": "Space",
};

export const formatChord = (chord: KeyChord, platform?: string): string => {
  if (chord.kind === "sequence") {
    return chord.keys.join(" ");
  }
  const pc = isNonApplePlatform(platform);
  const glyphs = pc ? KEY_GLYPHS_PC : KEY_GLYPHS_APPLE;
  const mappedKey = glyphs[chord.key];

  if (!chord.mod && !chord.alt) {
    if (isAsciiLetter(chord.key)) {
      if (chord.shift) {
        const upper = chord.key.toUpperCase();
        return chord.shiftGlyph ? `${pc ? "Shift+" : "⇧"}${upper}` : upper;
      }
      return chord.key.toLowerCase();
    }
    if (chord.shift) {
      return `${pc ? "Shift+" : "⇧"}${mappedKey ?? chord.key}`;
    }
    return mappedKey ?? chord.key;
  }

  const keyPart = mappedKey ?? (isAsciiLetter(chord.key) ? chord.key.toUpperCase() : chord.key);

  if (pc) {
    const parts: string[] = [];
    if (chord.mod) parts.push("Ctrl");
    if (chord.alt) parts.push("Alt");
    if (chord.shift) parts.push("Shift");
    parts.push(keyPart);
    return parts.join("+");
  }

  let out = "";
  if (chord.alt) out += "⌥";
  if (chord.shift) out += "⇧";
  if (chord.mod) out += "⌘";
  out += keyPart;
  return out;
};

/** Normalized signature of a chord for collision & desktop-menu checks. */
export const normalizeChordSignature = (chord: KeyChord): string => {
  if (chord.kind === "sequence") {
    return `seq:${chord.keys.join(">")}`;
  }
  const mods: string[] = [];
  if (chord.mod) mods.push("mod");
  if (chord.alt) mods.push("alt");
  const isLetter = isAsciiLetter(chord.key);
  const keyNorm = isLetter ? chord.key.toLowerCase() : chord.key;
  const shifted =
    Boolean(chord.shift) ||
    (isLetter && chord.key === chord.key.toUpperCase() && !chord.mod && !chord.alt);
  if (shifted) mods.push("shift");
  return `${mods.join("+")}${mods.length > 0 ? "+" : ""}${keyNorm}`;
};

const matchesBareStep = (event: ShortcutEventLike, expectedKey: string): boolean => {
  if (event.isComposing || event.nativeEvent?.isComposing) return false;
  const altGraph = event.getModifierState?.("AltGraph") ?? false;
  if (!altGraph && (event.metaKey || event.ctrlKey || event.altKey)) return false;
  if (isAsciiLetter(expectedKey)) {
    const isUpper = expectedKey === expectedKey.toUpperCase();
    if (isUpper) {
      return (
        event.key === expectedKey ||
        (event.shiftKey && event.key.toLowerCase() === expectedKey.toLowerCase())
      );
    }
    return event.key === expectedKey.toLowerCase() && !event.shiftKey;
  }
  return event.key === expectedKey && !event.shiftKey;
};

export const matchesChord = (event: ShortcutEventLike, chord: KeyChord): boolean => {
  if (chord.kind === "sequence") return false;
  if (event.isComposing || event.nativeEvent?.isComposing) return false;

  const isLetter = isAsciiLetter(chord.key);

  if (chord.mod) {
    if (!(event.metaKey || event.ctrlKey)) return false;
    if (event.altKey !== Boolean(chord.alt)) return false;
    if (event.shiftKey !== Boolean(chord.shift)) return false;
    return isLetter ? event.key.toLowerCase() === chord.key.toLowerCase() : event.key === chord.key;
  }

  if (chord.alt) {
    if (!event.altKey || event.metaKey || event.ctrlKey) return false;
    if (event.shiftKey !== Boolean(chord.shift)) return false;
    if (isLetter) {
      if (event.key.toLowerCase() === chord.key.toLowerCase()) return true;
      return event.code === `Key${chord.key.toUpperCase()}`;
    }
    return event.key === chord.key;
  }

  // Bare keypress: leave Ctrl/Meta/Alt combos to the browser/OS, except AltGraph
  // on international layouts where characters like `[` or `]` report ctrl+alt.
  const altGraph = event.getModifierState?.("AltGraph") ?? false;
  if (!altGraph && (event.metaKey || event.ctrlKey || event.altKey)) return false;

  if (isLetter) {
    if (chord.shift) {
      const upper = chord.key.toUpperCase();
      return (
        event.key === upper ||
        (event.shiftKey && event.key.toLowerCase() === chord.key.toLowerCase())
      );
    }
    return event.key === chord.key.toLowerCase() && !event.shiftKey;
  }

  // Shifted punctuation like `?` produces `event.key === "?"` with `shiftKey: true`
  // on US layouts and `shiftKey: false` in some synthetic events or layouts.
  if (chord.key.length === 1 && !chord.shift && chord.key !== " ") {
    return event.key === chord.key;
  }

  return event.key === chord.key && event.shiftKey === Boolean(chord.shift);
};

export const SHORTCUTS = {
  "global.finder": {
    scope: "anywhere",
    chords: [{ mod: true, key: "k" }],
    help: {
      section: "Global",
      description:
        "open another pull request — or paste a PR URL, owner/repo#N, or type > for commands",
      order: 10,
    },
  },
  "global.commands": {
    scope: "anywhere",
    chords: [{ shift: true, mod: true, key: "p" }],
    help: {
      section: "Global",
      description: "command palette — search and run any action",
      order: 15,
    },
  },
  "finder.widenScope": {
    scope: "finderInput",
    chords: [{ key: "Backspace" }],
    help: {
      section: "Global",
      description:
        "in the PR finder, on an empty box: widen the scope chip — repo → owner → everywhere",
      order: 20,
    },
  },
  "finder.narrowScope": {
    scope: "finderInput",
    chords: [{ key: "Tab" }],
    help: {
      section: "Global",
      description: "in the PR finder, on a highlighted row: narrow the chip to that row's repo",
      order: 30,
    },
  },
  "global.help": {
    scope: "global",
    chords: [{ key: "?" }],
    help: {
      section: "Global",
      description: "this help",
      order: 40,
    },
  },
  "global.settings": {
    scope: "anywhere",
    chords: [{ mod: true, key: "," }],
    help: {
      section: "Global",
      description: "settings — theme and color vision",
      order: 50,
    },
  },
  "global.sessions": {
    scope: "global",
    chords: [{ key: "t" }],
    help: {
      section: "Global",
      description: "sessions menu — switch between open pull requests, close one, or reorder them",
      order: 60,
    },
  },
  "pr.toggleSidebar": {
    scope: "pr",
    chords: [{ mod: true, key: "\\" }],
    help: {
      section: "Global",
      description: "show or hide the sidebar",
      order: 65,
    },
  },
  "pr.toggleConversation": {
    scope: "pr",
    chords: [{ key: "d" }],
    help: {
      section: "Global",
      description: "conversation pane — the PR description, comments and timeline, beside the diff",
      order: 70,
    },
  },
  "pr.search": {
    scope: "prOrCommit",
    chords: [{ key: "s" }],
    help: {
      section: "Global",
      description:
        "search the PR diff or the repo in a panel below the diff — arrow keys preview, Enter opens",
      order: 80,
    },
  },
  "search.openResult": {
    scope: "searchSheet",
    chords: [{ key: "Enter" }],
    help: { aliasOf: "pr.search" },
  },
  "search.openResultSplit": {
    scope: "searchSheet",
    chords: [{ mod: true, key: "Enter" }],
    help: { aliasOf: "pr.search" },
  },
  "pr.openReviewBar": {
    scope: "pr",
    chords: [{ mod: true, key: "Enter" }],
    help: {
      section: "Global",
      contextSuffix: "elsewhere",
      description: "open the review bar",
      order: 90,
      requires: "batchedReview",
    },
  },

  // Navigation
  "pr.nextFile": {
    scope: "prOrCommit",
    chords: [{ key: "j" }],
    help: {
      section: "Navigation",
      description: "next / previous file, or stop in a walkthrough",
      order: 10,
    },
  },
  "pr.prevFile": {
    scope: "prOrCommit",
    chords: [{ key: "k" }],
    help: {
      section: "Navigation",
      pairAfter: "pr.nextFile",
      description: "next / previous file, or stop in a walkthrough",
      order: 11,
    },
  },
  "pr.nextScope": {
    scope: "pr",
    chords: [{ key: "]" }],
    help: {
      section: "Navigation",
      description:
        "next / previous scope — All changes, Since my review, then each commit (from a range: jump to its last / first commit)",
      order: 20,
    },
  },
  "pr.prevScope": {
    scope: "pr",
    chords: [{ key: "[" }],
    help: {
      section: "Navigation",
      pairAfter: "pr.nextScope",
      description:
        "next / previous scope — All changes, Since my review, then each commit (from a range: jump to its last / first commit)",
      order: 21,
    },
  },
  "sessions.moveUp": {
    scope: "sessionsMenu",
    chords: [{ alt: true, shift: true, key: "ArrowUp" }],
    help: {
      section: "Navigation",
      description:
        "move the focused session up / down in the sessions menu — the order is remembered",
      order: 40,
    },
  },
  "sessions.moveDown": {
    scope: "sessionsMenu",
    chords: [{ alt: true, shift: true, key: "ArrowDown" }],
    help: {
      section: "Navigation",
      pairAfter: "sessions.moveUp",
      description:
        "move the focused session up / down in the sessions menu — the order is remembered",
      order: 41,
    },
  },
  "sessions.removeFromGroup": {
    scope: "sessionsMenu",
    chords: [{ alt: true, shift: true, key: "ArrowLeft" }],
    help: {
      section: "Navigation",
      description: "remove focused session from group",
      order: 50,
    },
  },
  "sessions.joinGroupAbove": {
    scope: "sessionsMenu",
    chords: [{ alt: true, shift: true, key: "ArrowRight" }],
    help: {
      section: "Navigation",
      description: "join focused session to group above",
      order: 60,
    },
  },
  "sessions.prevRow": {
    scope: "sessionsMenu",
    chords: [{ key: "ArrowUp" }],
    help: {
      section: "Navigation",
      description: "next / previous session (↵ opens it)",
      order: 70,
    },
  },
  "sessions.nextRow": {
    scope: "sessionsMenu",
    chords: [{ key: "ArrowDown" }],
    help: {
      section: "Navigation",
      pairAfter: "sessions.prevRow",
      contextSuffix: "in the sessions menu",
      description: "next / previous session (↵ opens it)",
      order: 71,
    },
  },

  // Review navigation
  "pr.nextUnreviewed": {
    scope: "diff",
    chords: [{ key: "n" }],
    help: {
      section: "Review navigation",
      description: "next / previous unreviewed change — continues into the next file, or stop",
      order: 10,
    },
  },
  "pr.prevUnreviewed": {
    scope: "diff",
    chords: [{ key: "p" }],
    help: {
      section: "Review navigation",
      pairAfter: "pr.nextUnreviewed",
      contextSuffix: "in the diff",
      description: "next / previous unreviewed change — continues into the next file, or stop",
      order: 11,
    },
  },
  "pr.goBack": {
    scope: "pr",
    chords: [{ key: "g" }],
    help: {
      section: "Review navigation",
      description:
        "back / forward through the places jumps took you (n / p, notes, search, the inbox…)",
      order: 20,
    },
  },
  "pr.goForward": {
    scope: "pr",
    chords: [{ shift: true, key: "G", shiftGlyph: true }],
    help: {
      section: "Review navigation",
      pairAfter: "pr.goBack",
      description:
        "back / forward through the places jumps took you (n / p, notes, search, the inbox…)",
      order: 21,
    },
  },

  // Bound only where the reader left the path of a walkthrough, and after everything else that
  // Escape closes: the app's Escape ladder runs it last.
  "pr.backToPlace": {
    scope: "pr",
    chords: [{ key: "Escape" }],
    help: {
      section: "Review navigation",
      description: "back to your place in the walkthrough, once nothing is open to close",
      order: 22,
    },
  },

  // Files & diff
  "pr.toggleReviewed": {
    scope: "diff",
    chords: [{ key: "r" }],
    help: {
      section: "Files & diff",
      description: "toggle reviewed; in a walkthrough, mark the file and go on",
      order: 10,
    },
  },
  "pr.toggleHunkReviewed": {
    scope: "diff",
    chords: [{ shift: true, key: "R", shiftGlyph: true }],
    help: {
      section: "Files & diff",
      description: "toggle hunk or selected lines reviewed",
      order: 20,
    },
  },
  "pr.undoReview": {
    scope: "pr",
    chords: [{ key: "u" }],
    help: {
      section: "Files & diff",
      description:
        "undo your last action — review marks, checks, or resolved threads (again to go further back)",
      order: 30,
    },
  },
  "pr.toggleView": {
    scope: "prOrCommit",
    chords: [{ key: "v" }],
    help: {
      section: "Files & diff",
      description: "unified / split",
      order: 40,
    },
  },
  "pr.toggleFolderView": {
    scope: "pr",
    chords: [{ key: "f" }],
    help: {
      section: "Files & diff",
      description: "single file / folder document view (off on a stop, a page of files already)",
      order: 50,
    },
  },
  "pr.toggleBlameGutter": {
    scope: "code",
    chords: [{ key: "b" }],
    help: {
      section: "Files & diff",
      description: "toggle commit heatmap gutter",
      order: 60,
    },
  },
  "pr.toggleCommentsCollapsed": {
    scope: "pr",
    chords: [{ key: "h" }],
    help: {
      section: "Files & diff",
      description: "collapse every comment thread / expand the unresolved ones",
      order: 70,
    },
  },
  "pr.cycleContext": {
    scope: "diffOrCommit",
    chords: [{ key: "x" }],
    help: {
      section: "Files & diff",
      description: "cycle diff context (3 / 12 / all lines)",
      order: 80,
    },
  },
  "pr.toggleHunkSymbol": {
    scope: "diffOrCommit",
    chords: [{ shift: true, key: "X", shiftGlyph: true }],
    help: {
      section: "Files & diff",
      description: "expand or collapse the focused hunk's symbol",
      order: 90,
    },
  },
  "pr.foldRowActivate": {
    scope: "diffOrCommit",
    chords: [{ key: "Enter" }, { key: " " }],
    help: { aliasOf: "pr.toggleHunkSymbol" },
  },
  "pr.focusFileFilter": {
    scope: "prOrCommit",
    chords: [{ key: "/" }],
    help: {
      section: "Files & diff",
      description: "filter files",
      order: 100,
    },
  },
  "filter.matchCase": {
    scope: "fileFilter",
    chords: [{ alt: true, key: "c" }],
    help: {
      section: "Files & diff",
      description: "match case / regular expression in file filter",
      order: 105,
    },
  },
  "filter.regex": {
    scope: "fileFilter",
    chords: [{ alt: true, key: "r" }],
    help: {
      section: "Files & diff",
      pairAfter: "filter.matchCase",
      contextSuffix: "in file filter",
      description: "match case / regular expression in file filter",
      order: 106,
    },
  },
  "pr.changedSymbols": {
    scope: "diffOrCommit",
    chords: [{ shift: true, mod: true, key: "o" }],
    help: {
      section: "Files & diff",
      description: "changed symbols in this file",
      order: 110,
    },
  },
  "pr.definitionPeek": {
    scope: "code",
    chords: [{ key: "F12" }],
    help: {
      section: "Files & diff",
      description: "peek definition of an identifier",
      order: 130,
    },
  },
  "pr.rabbitHole": {
    scope: "code",
    chords: [{ shift: true, key: "F12" }],
    help: {
      section: "Files & diff",
      description: "trace value flow across files (or ⌥⇧Click)",
      order: 135,
    },
  },
  "rabbit.next": {
    scope: "rabbitHole",
    chords: [{ key: "ArrowDown" }, { key: "j" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.prev": {
    scope: "rabbitHole",
    chords: [{ key: "ArrowUp" }, { key: "k" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.expand": {
    scope: "rabbitHole",
    chords: [{ key: "ArrowRight" }, { key: "l" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.collapse": {
    scope: "rabbitHole",
    chords: [{ key: "ArrowLeft" }, { key: "h" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.markReviewed": {
    scope: "rabbitHole",
    chords: [{ key: "r" }, { shift: true, key: "R", shiftGlyph: true }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.nextUnreviewed": {
    scope: "rabbitHole",
    chords: [{ key: "n" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.prevUnreviewed": {
    scope: "rabbitHole",
    chords: [{ key: "p" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.comment": {
    scope: "rabbitHole",
    chords: [{ key: "c" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.note": {
    scope: "rabbitHole",
    chords: [{ key: "m" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.reRoot": {
    scope: "rabbitHole",
    chords: [{ key: "t" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.open": {
    scope: "rabbitHole",
    chords: [{ key: "Enter" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "rabbit.openSplit": {
    scope: "rabbitHole",
    chords: [{ mod: true, key: "Enter" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "peek.findUses": {
    scope: "definitionPeek",
    chords: [{ key: "s" }],
    help: { aliasOf: "pr.definitionPeek" },
  },
  "peek.open": {
    scope: "definitionPeek",
    chords: [{ key: "Enter" }],
    help: { aliasOf: "pr.definitionPeek" },
  },
  "peek.openSplit": {
    scope: "definitionPeek",
    chords: [{ mod: true, key: "Enter" }],
    help: { aliasOf: "pr.definitionPeek" },
  },
  "peek.rabbitHole": {
    scope: "definitionPeek",
    chords: [{ key: "r" }],
    help: { aliasOf: "pr.rabbitHole" },
  },
  "pr.findOpen": {
    scope: "code",
    chords: [{ mod: true, key: "f" }],
    help: {
      section: "Files & diff",
      description: "find in the pane",
      order: 140,
    },
  },
  "pr.findNext": {
    scope: "code",
    chords: [{ mod: true, key: "g" }],
    help: {
      section: "Files & diff",
      description: "next / previous match",
      order: 150,
    },
  },
  "pr.findPrev": {
    scope: "code",
    chords: [{ shift: true, mod: true, key: "g" }],
    help: {
      section: "Files & diff",
      pairAfter: "pr.findNext",
      description: "next / previous match",
      order: 151,
    },
  },
  "findBar.next": {
    scope: "findBar",
    chords: [{ key: "Enter" }, { key: "F3" }],
    help: { aliasOf: "pr.findNext" },
  },
  "findBar.prev": {
    scope: "findBar",
    chords: [
      { shift: true, key: "Enter" },
      { shift: true, key: "F3" },
    ],
    help: { aliasOf: "pr.findPrev" },
  },

  // Comments
  "pr.commentLine": {
    scope: "diff",
    chords: [{ key: "c" }],
    help: {
      section: "Comments",
      description: "comment on the focused line or selected range",
      order: 10,
    },
  },
  "editor.bold": {
    scope: "editor",
    chords: [{ mod: true, key: "b" }],
    help: {
      section: "Comments",
      description: "bold / italic in a comment box",
      order: 15,
    },
  },
  "editor.italic": {
    scope: "editor",
    chords: [{ mod: true, key: "i" }],
    help: {
      section: "Comments",
      pairAfter: "editor.bold",
      description: "bold / italic in a comment box",
      order: 16,
    },
  },
  "editor.submit": {
    scope: "editor",
    chords: [{ mod: true, key: "Enter" }],
    help: {
      section: "Comments",
      contextSuffix: "in a comment box",
      description:
        "submit it — the line/file composer adds to (or starts) a pending review; Add single comment posts immediately; a reply, an edit, or the conversation box posts right away",
      without: {
        capability: "batchedReview",
        description:
          "submit it — the line/file composer posts a single comment; a reply, an edit, or the conversation box posts right away",
      },
      order: 20,
    },
  },
  "pr.noteLine": {
    scope: "diff",
    chords: [{ key: "l" }],
    help: {
      section: "Comments",
      description: "note the focused line",
      order: 30,
    },
  },

  // Inbox
  "pr.toggleInbox": {
    scope: "pr",
    chords: [{ key: "i" }],
    help: {
      section: "Inbox",
      description: "review inbox — respond to feedback thread by thread",
      order: 10,
    },
  },
  "inbox.next": {
    scope: "inbox",
    chords: [{ key: "n" }],
    help: {
      section: "Inbox",
      description: "next / previous thread",
      order: 20,
    },
  },
  "inbox.prev": {
    scope: "inbox",
    chords: [{ key: "p" }],
    help: {
      section: "Inbox",
      pairAfter: "inbox.next",
      description: "next / previous thread",
      order: 21,
    },
  },
  "inbox.open": {
    scope: "inbox",
    chords: [{ key: "o" }, { key: "Enter" }],
    help: {
      section: "Inbox",
      description: "open the thread's line in the diff (⌘ splits)",
      order: 30,
    },
  },
  "inbox.openSplit": {
    scope: "inbox",
    chords: [
      { mod: true, key: "o" },
      { mod: true, key: "Enter" },
    ],
    help: { aliasOf: "inbox.open" },
  },
  "inbox.resolve": {
    scope: "inbox",
    chords: [{ key: "e" }],
    help: {
      section: "Inbox",
      description: "resolve / unresolve (resolving advances to the next)",
      order: 40,
    },
  },
  "inbox.copyLink": {
    scope: "inbox",
    chords: [{ key: "y" }],
    help: {
      section: "Inbox",
      contextSuffix: "in the inbox",
      description: "copy a link to the active thread",
      order: 50,
    },
  },

  // PR dashboard
  "browse.focusFilter": {
    scope: "browse",
    chords: [{ key: "/" }],
    help: {
      section: "PR dashboard",
      contextSuffix: "in the dashboard",
      description: "focus the dashboard's filter box",
      order: 10,
    },
  },
  "browse.nextRow": {
    scope: "browse",
    chords: [{ key: "j" }, { key: "ArrowDown" }],
    help: {
      section: "PR dashboard",
      description: "next / previous row",
      order: 20,
    },
  },
  "browse.prevRow": {
    scope: "browse",
    chords: [{ key: "k" }, { key: "ArrowUp" }],
    help: {
      section: "PR dashboard",
      pairAfter: "browse.nextRow",
      contextSuffix: "in the dashboard",
      description: "next / previous row",
      order: 21,
    },
  },
  "browse.selectRow": {
    scope: "browse",
    chords: [{ key: "x" }],
    help: {
      section: "PR dashboard",
      description: "select row / extend selection",
      order: 30,
    },
  },
  "browse.selectRange": {
    scope: "browse",
    chords: [{ shift: true, key: "X", shiftGlyph: true }],
    help: {
      section: "PR dashboard",
      pairAfter: "browse.selectRow",
      description: "select row / extend selection",
      order: 31,
    },
  },
  "browse.groupByRepo": {
    scope: "browse",
    chords: [{ kind: "sequence", keys: ["g", "r"] }],
    help: {
      section: "PR dashboard",
      description: "toggle group by repo",
      order: 40,
    },
  },
  "browse.copyLink": {
    scope: "browse",
    chords: [{ key: "y" }],
    help: {
      section: "PR dashboard",
      description: "copy a link to the active row",
      order: 50,
    },
  },
  "browse.openRow": {
    scope: "browse",
    chords: [{ key: "Enter" }],
    help: {
      section: "PR dashboard",
      description: "open the active row (⇧ opens it in the background)",
      order: 60,
    },
  },
  "browse.openRowBackground": {
    scope: "browse",
    chords: [{ shift: true, key: "Enter", shiftGlyph: true }],
    help: { aliasOf: "browse.openRow" },
  },
} as const satisfies Record<string, ShortcutDefinition>;

export type ShortcutId = keyof typeof SHORTCUTS;

/**
 * Which scopes can be live on the same keystroke. Any two shortcuts whose
 * scopes overlap MUST NOT share a normalized chord signature.
 */
export const scopesOverlap = (a: ShortcutScope, b: ShortcutScope): boolean => {
  if (a === b) return true;
  if (a === "anywhere" || b === "anywhere") return true;

  const pair = (x: ShortcutScope, y: ShortcutScope): boolean =>
    (a === x && b === y) || (a === y && b === x);

  if (a === "global" || b === "global") {
    const other = a === "global" ? b : a;
    return (
      other !== "editor" &&
      other !== "fileFilter" &&
      other !== "findBar" &&
      other !== "finderInput" &&
      other !== "searchSheet" &&
      other !== "rabbitHole"
    );
  }

  if (
    pair("pr", "prOrCommit") ||
    pair("pr", "code") ||
    pair("pr", "diff") ||
    pair("pr", "diffOrCommit") ||
    pair("prOrCommit", "code") ||
    pair("prOrCommit", "diff") ||
    pair("prOrCommit", "diffOrCommit") ||
    pair("code", "diff") ||
    pair("code", "diffOrCommit") ||
    pair("diff", "diffOrCommit")
  ) {
    return true;
  }

  return false;
};

export const verifyShortcutRegistry = (
  registry: Readonly<Record<string, ShortcutDefinition>> = SHORTCUTS,
): void => {
  const entries = Object.entries(registry);
  for (let i = 0; i < entries.length; i++) {
    const [idA, defA] = entries[i]!;
    if ("aliasOf" in defA.help && !(defA.help.aliasOf in registry)) {
      throw new Error(`Shortcut "${idA}" aliases unknown shortcut "${defA.help.aliasOf}"`);
    }
    if (!("aliasOf" in defA.help) && defA.help.pairAfter && !(defA.help.pairAfter in registry)) {
      throw new Error(`Shortcut "${idA}" pairs after unknown shortcut "${defA.help.pairAfter}"`);
    }
    const sigsA = defA.chords.map(normalizeChordSignature);
    if (new Set(sigsA).size !== sigsA.length) {
      throw new Error(`Shortcut "${idA}" declares duplicate chords`);
    }
    for (let j = i + 1; j < entries.length; j++) {
      const [idB, defB] = entries[j]!;
      if (!scopesOverlap(defA.scope, defB.scope)) continue;
      for (const chordA of defA.chords) {
        const sigA = normalizeChordSignature(chordA);
        for (const chordB of defB.chords) {
          if (sigA === normalizeChordSignature(chordB)) {
            throw new Error(
              `Shortcut collision between "${idA}" (${defA.scope}) and "${idB}" (${defB.scope}) on chord "${sigA}"`,
            );
          }
        }
      }
    }
  }
};

verifyShortcutRegistry();

/** Returns the formatted primary chord of `id` (e.g. `"⌘K"` on macOS, `"Ctrl+K"` on Linux/Windows). */
export const shortcutText = (id: ShortcutId, platform?: string): string =>
  formatChord(SHORTCUTS[id].chords[0], platform);

/* ----------------------------------------------------------- context keybar */

export type KeybarContext =
  | "browse"
  | "diff"
  | "walk"
  | "diffSelection"
  | "commit"
  | "inbox"
  | "rabbitHole"
  | "help";

export interface KeybarItemSpec {
  readonly id: ShortcutId;
  /** Optional paired shortcut displayed on the same keycap group (e.g. `j` / `k`, `n` / `p`). */
  readonly pairId?: ShortcutId;
  readonly label: string;
  /** Optional secondary shortcut shown inline (e.g. `⇧↵ background`, `⇧R hunk`, `⌘O split`). */
  readonly subId?: ShortcutId;
  readonly subLabel?: string;
}

export interface KeybarItem {
  readonly id: ShortcutId;
  readonly keys: readonly string[];
  readonly label: string;
  readonly subId?: ShortcutId;
  readonly subKey?: string;
  readonly subLabel?: string;
}

export const KEYBAR_MAX_ITEMS = 6;

/**
 * Canonical per-surface Keybar hints, derived 100% from `SHORTCUTS` so keycaps
 * stay accurate across macOS / Linux / Windows and never drift from handlers.
 */
export const KEYBAR_ENTRIES: Readonly<Record<KeybarContext, readonly KeybarItemSpec[]>> = {
  browse: [
    { id: "browse.nextRow", pairId: "browse.prevRow", label: "Move" },
    {
      id: "browse.openRow",
      label: "Open PR",
      subId: "browse.openRowBackground",
      subLabel: "background",
    },
    { id: "global.finder", label: "Jump to PR" },
    { id: "global.commands", label: "Commands" },
    { id: "browse.focusFilter", label: "Filter" },
    { id: "browse.groupByRepo", label: "Group by repo" },
  ],
  diff: [
    { id: "pr.nextUnreviewed", pairId: "pr.prevUnreviewed", label: "Next unreviewed" },
    {
      id: "pr.toggleReviewed",
      label: "Mark file",
      subId: "pr.toggleHunkReviewed",
      subLabel: "hunk",
    },
    { id: "pr.nextScope", pairId: "pr.prevScope", label: "Step commits" },
    { id: "pr.definitionPeek", label: "Peek definition" },
    { id: "pr.toggleInbox", label: "Inbox" },
    { id: "global.commands", label: "Commands" },
  ],
  walk: [
    {
      id: "pr.toggleReviewed",
      label: "Mark file and go on",
      subId: "pr.toggleHunkReviewed",
      subLabel: "hunk",
    },
    { id: "pr.nextFile", pairId: "pr.prevFile", label: "Next stop" },
    { id: "pr.nextUnreviewed", pairId: "pr.prevUnreviewed", label: "Next unreviewed" },
    { id: "pr.goBack", pairId: "pr.goForward", label: "Back / forward" },
    { id: "pr.definitionPeek", label: "Peek definition" },
    { id: "global.commands", label: "Commands" },
  ],
  diffSelection: [
    { id: "pr.toggleHunkReviewed", label: "Mark range" },
    { id: "pr.commentLine", label: "Comment" },
    { id: "pr.noteLine", label: "Note" },
  ],
  commit: [
    { id: "pr.nextFile", pairId: "pr.prevFile", label: "Next file" },
    { id: "pr.toggleView", label: "Split / unified" },
    { id: "pr.definitionPeek", label: "Peek definition" },
    { id: "pr.search", label: "Search" },
    { id: "global.commands", label: "Commands" },
  ],
  inbox: [
    { id: "inbox.next", pairId: "inbox.prev", label: "Next thread" },
    { id: "inbox.open", label: "Show in diff", subId: "inbox.openSplit", subLabel: "split" },
    { id: "inbox.resolve", label: "Resolve" },
    { id: "inbox.copyLink", label: "Copy link" },
  ],
  rabbitHole: [
    { id: "rabbit.next", pairId: "rabbit.prev", label: "Step" },
    { id: "rabbit.expand", pairId: "rabbit.collapse", label: "Expand / fold" },
    { id: "rabbit.markReviewed", label: "Mark reviewed" },
    { id: "rabbit.nextUnreviewed", pairId: "rabbit.prevUnreviewed", label: "Unreviewed" },
    { id: "rabbit.open", label: "Open in diff", subId: "rabbit.openSplit", subLabel: "split" },
    { id: "rabbit.reRoot", label: "Trace from here" },
  ],
  help: [
    { id: "global.commands", label: "Run command" },
    { id: "global.finder", label: "Open PR" },
  ],
};

export const verifyKeybarEntries = (
  registry: Readonly<Record<string, ShortcutDefinition>> = SHORTCUTS,
  entries: Readonly<Record<KeybarContext, readonly KeybarItemSpec[]>> = KEYBAR_ENTRIES,
): void => {
  for (const [context, items] of Object.entries(entries)) {
    if (items.length > KEYBAR_MAX_ITEMS) {
      throw new Error(
        `Keybar context "${context}" has ${items.length} items (max ${KEYBAR_MAX_ITEMS})`,
      );
    }
    const seen = new Set<string>();
    for (const item of items) {
      if (!(item.id in registry)) {
        throw new Error(`Keybar "${context}" references unknown shortcut "${item.id}"`);
      }
      if (seen.has(item.id)) {
        throw new Error(`Keybar "${context}" repeats shortcut "${item.id}"`);
      }
      seen.add(item.id);
      if (item.pairId && !(item.pairId in registry)) {
        throw new Error(`Keybar "${context}" references unknown pairId "${item.pairId}"`);
      }
      if (item.subId && !(item.subId in registry)) {
        throw new Error(`Keybar "${context}" references unknown subId "${item.subId}"`);
      }
    }
  }
};

verifyKeybarEntries();

/** Resolves a `KeybarContext`'s formatted keycaps and labels directly from `SHORTCUTS`. */
export const keybarItems = (context: KeybarContext, platform?: string): KeybarItem[] =>
  KEYBAR_ENTRIES[context].map((spec) => ({
    id: spec.id,
    keys: spec.pairId
      ? [shortcutText(spec.id, platform), shortcutText(spec.pairId, platform)]
      : [shortcutText(spec.id, platform)],
    label: spec.label,
    ...(spec.subId
      ? {
          subId: spec.subId,
          subKey: shortcutText(spec.subId, platform),
          ...(spec.subLabel ? { subLabel: spec.subLabel } : {}),
        }
      : {}),
  }));

/** Formats `"Label (shortcut)"` from the canonical registry — the only way tooltips advertise keys. */
export const withShortcut = (label: string, id: ShortcutId, platform?: string): string =>
  `${label} (${shortcutText(id, platform)})`;

/** Matches an event against any single-stroke chord registered for `id`. */
export const matchesShortcut = (event: ShortcutEventLike, id: ShortcutId): boolean =>
  SHORTCUTS[id].chords.some((chord) => matchesChord(event, chord));

export interface SequenceTracker {
  /** Advances the tracker for `event` and returns true when `id`'s sequence completes. */
  match: (event: ShortcutEventLike, id: ShortcutId, now?: number) => boolean;
  /** Clears any armed prefix (e.g. when focus enters an input or a surface closes). */
  reset: () => void;
}

const DEFAULT_SEQUENCE_TIMEOUT_MS = 1000;

/**
 * Stateful matcher for multi-key sequences declared in `SHORTCUTS` (such as
 * `"browse.groupByRepo"`'s `g r`), expiring stale prefixes after `timeoutMs`.
 */
export const createSequenceTracker = (
  timeoutMs: number = DEFAULT_SEQUENCE_TIMEOUT_MS,
): SequenceTracker => {
  let pending: { id: ShortcutId; firstKey: string; at: number } | null = null;

  return {
    reset(): void {
      pending = null;
    },
    match(event: ShortcutEventLike, id: ShortcutId, now: number = Date.now()): boolean {
      const chords: readonly KeyChord[] = SHORTCUTS[id].chords;
      const seq = chords.find(
        (c): c is Extract<KeyChord, { kind: "sequence" }> => c.kind === "sequence",
      );
      if (!seq) return false;
      const [first, second] = seq.keys;

      if (pending && pending.id === id && now - pending.at <= timeoutMs) {
        pending = null;
        if (matchesBareStep(event, second)) return true;
      } else {
        pending = null;
      }

      if (matchesBareStep(event, first)) {
        pending = { id, firstKey: first, at: now };
      }
      return false;
    },
  };
};

/**
 * Every accelerator the native desktop menu (`desktop/src/menu.rs`) must
 * leave alone because the page handles it (CmdOrCtrl combos and F-keys).
 */
export const pageReservedAccelerators = (): string[] => {
  const out = new Set<string>();
  const defs: readonly ShortcutDefinition[] = Object.values(SHORTCUTS);
  for (const def of defs) {
    for (const chord of def.chords) {
      if (chord.kind === "sequence") continue;
      if (chord.mod) {
        const parts = ["CmdOrCtrl"];
        if (chord.alt) parts.push("Alt");
        if (chord.shift) parts.push("Shift");
        parts.push(isAsciiLetter(chord.key) ? chord.key.toUpperCase() : chord.key);
        out.add(parts.join("+"));
      } else if (/^F\d+$/.test(chord.key)) {
        const parts: string[] = [];
        if (chord.alt) parts.push("Alt");
        if (chord.shift) parts.push("Shift");
        parts.push(chord.key);
        out.add(parts.join("+"));
      }
    }
  }
  return [...out].toSorted();
};

const SECTION_ORDER: readonly HelpSectionTitle[] = [
  "Global",
  "Navigation",
  "Review navigation",
  "Files & diff",
  "Comments",
  "Inbox",
  "PR dashboard",
];

interface PointerHelpEntry {
  readonly section: HelpSectionTitle;
  readonly order: number;
  readonly key: (platform?: string) => string;
  readonly description: string;
}

const POINTER_HELP_ENTRIES: readonly PointerHelpEntry[] = [
  {
    section: "Navigation",
    order: 30,
    key: (p) => `${isNonApplePlatform(p) ? "Shift+" : "⇧"}click a commit`,
    description: "select a range of commits, viewed as one combined diff",
  },
  {
    section: "Review navigation",
    order: 30,
    key: () => "N left",
    description:
      "in a hunk header: how many of its lines are left to review — click to jump to the first",
  },
  {
    section: "Files & diff",
    order: 120,
    key: (p) => `drag / ${isNonApplePlatform(p) ? "Shift+" : "⇧"}click line numbers`,
    description: "select a range of lines for a comment or review mark",
  },
];

export interface HelpSection {
  title: HelpSectionTitle;
  keys: Array<[string, string]>;
}

const formatHelpChords = (id: ShortcutId, def: ShortcutDefinition, platform?: string): string => {
  if (id === "pr.definitionPeek") {
    const modClick = isNonApplePlatform(platform) ? "Ctrl+click" : "⌘click";
    return `${modClick} / ${formatChord(def.chords[0], platform)}`;
  }
  if (id === "inbox.open") {
    return def.chords.map((c) => formatChord(c, platform)).join(" / ");
  }
  return formatChord(def.chords[0], platform);
};

const isShortcutId = (key: string): key is ShortcutId => Object.hasOwn(SHORTCUTS, key);

/** Builds the Help sheet's sections directly from `SHORTCUTS` so Help can never drift. */
/**
 * Help's sections, for a provider offering `capabilities` (none known: every capability
 * declared false). A shortcut for a feature the provider lacks is left out, and one that does
 * something else without it says what.
 */
export const buildHelpSections = (
  capabilities: ProviderCapabilities | undefined,
  platform?: string,
): HelpSection[] => {
  const offered = (capability: ProviderCapability): boolean => capabilities?.[capability] === true;
  const byId = new Map<string, HelpEntrySpec & { id: ShortcutId; def: ShortcutDefinition }>();
  const pairedInto = new Map<
    string,
    Array<{ id: ShortcutId; def: ShortcutDefinition; spec: HelpEntrySpec }>
  >();

  for (const id of Object.keys(SHORTCUTS)) {
    if (!isShortcutId(id)) continue;
    const def: ShortcutDefinition = SHORTCUTS[id];
    if ("aliasOf" in def.help) continue;
    const spec = def.help;
    if (spec.pairAfter) {
      const list = pairedInto.get(spec.pairAfter) ?? [];
      list.push({ id, def, spec });
      pairedInto.set(spec.pairAfter, list);
    } else if (!spec.requires || offered(spec.requires)) {
      const description =
        spec.without && !offered(spec.without.capability)
          ? spec.without.description
          : spec.description;
      byId.set(id, { ...spec, description, id, def });
    }
  }

  return SECTION_ORDER.map((section) => {
    const rows: Array<{ order: number; key: string; description: string }> = [];

    for (const entry of byId.values()) {
      if (entry.section !== section) continue;
      const followers = pairedInto.get(entry.id) ?? [];
      const parts = [
        formatHelpChords(entry.id, entry.def, platform),
        ...followers.map((f) => formatHelpChords(f.id, f.def, platform)),
      ];
      const suffix =
        followers.find((f) => f.spec.contextSuffix)?.spec.contextSuffix ?? entry.contextSuffix;
      const keyLabel = suffix ? `${parts.join(" / ")} ${suffix}` : parts.join(" / ");
      rows.push({
        order: entry.order,
        key: keyLabel,
        description: entry.description,
      });
    }

    for (const pointer of POINTER_HELP_ENTRIES) {
      if (pointer.section !== section) continue;
      rows.push({
        order: pointer.order,
        key: pointer.key(platform),
        description: pointer.description,
      });
    }

    rows.sort((a, b) => a.order - b.order);
    return {
      title: section,
      keys: rows.map((r) => [r.key, r.description]),
    };
  });
};

/* --------------------------------------------------- unified surface gating */

export interface ShortcutGateSnapshot {
  readonly signedOut?: boolean;
  readonly activeModal: unknown;
  readonly drawerOpen: boolean;
  readonly lightboxOpen: boolean;
  readonly sessionsMenuOpen?: boolean;
  readonly prReady: boolean;
  readonly hasPr: boolean;
  readonly inCommitTab: boolean;
  readonly activePanelKind: string | undefined;
}

/**
 * True when a modal/sheet outside `activeModal` (`ReviewBar`, `ImageLightbox`,
 * `MoveComparison`, `UsageNoticeDialog`) is open — blocking
 * `toggleExclusiveModal` (`⌘K`, `⌘,`, `?`) so dialogs never stack.
 */
export const hasNonExclusiveModal = (state: ShortcutGateSnapshot): boolean =>
  state.drawerOpen || state.lightboxOpen || hasOpenExternalModal();

/**
 * True when any interactive overlay (modal, sheet, popover, menu, `SessionsMenu`,
 * `DefinitionPeek`, `ScopeMenu`) is open and owns the keyboard over the workspace.
 */
export const hasBlockingOverlay = (state: ShortcutGateSnapshot): boolean =>
  state.activeModal !== null ||
  Boolean(state.sessionsMenuOpen) ||
  hasNonExclusiveModal(state) ||
  hasOpenInteractiveOverlay();

/**
 * Central scope gate: decides whether a shortcut in `scope` is permitted to
 * fire for `event` given `state`.
 */
export const canRunShortcutScope = (
  scope: ShortcutScope,
  event: ShortcutEventLike & { readonly target?: EventTarget | null },
  state: ShortcutGateSnapshot,
): boolean => {
  const target = event.target instanceof HTMLElement ? event.target : null;
  const typing = isTypingTarget(target);
  // The search panel is no modal, but the keys pressed in it aren't the diff's.
  const inSearch = Boolean(target?.closest("[data-search-panel]"));

  switch (scope) {
    case "anywhere":
      return !hasNonExclusiveModal(state);

    case "global":
      if (typing || hasNonExclusiveModal(state)) return false;
      return true;

    case "prOrCommit": {
      if (state.signedOut || typing || inSearch || hasBlockingOverlay(state)) return false;
      return state.inCommitTab || state.prReady;
    }

    case "pr": {
      if (state.signedOut || typing || inSearch || hasBlockingOverlay(state)) return false;
      return state.prReady && !state.inCommitTab;
    }

    case "code": {
      if (state.signedOut || typing || inSearch || hasBlockingOverlay(state)) return false;
      return (
        state.inCommitTab ||
        (state.prReady && (state.activePanelKind === "diff" || state.activePanelKind === "blob"))
      );
    }

    case "diff": {
      if (!canRunShortcutScope("pr", event, state)) return false;
      return state.activePanelKind === "diff";
    }

    case "diffOrCommit": {
      if (state.signedOut || typing || inSearch || hasBlockingOverlay(state)) return false;
      if (state.inCommitTab) return state.activePanelKind !== "blob";
      return state.prReady && state.activePanelKind === "diff";
    }

    case "inbox": {
      if (state.signedOut || typing || hasBlockingOverlay(state)) return false;
      return Boolean(target?.closest("[data-inbox-panel]"));
    }

    case "rabbitHole": {
      if (state.signedOut || typing || hasBlockingOverlay(state)) return false;
      return Boolean(target?.closest("[data-rabbit-hole]"));
    }

    case "browse": {
      if (state.signedOut || hasBlockingOverlay(state)) return false;
      if (state.hasPr || state.inCommitTab) return false;
      if (target?.closest("[data-session-ledger]")) return false;
      return true;
    }

    default:
      return !state.signedOut && !typing && !inSearch && !hasBlockingOverlay(state);
  }
};

export type FindShortcutCommand = "open" | "next" | "prev";

/**
 * Resolves `⌘F`, `⌘G`, and `⇧⌘G` for the active diff panel.
 * Allowed inside `[data-find-bar]`'s own input (so `⌘F` refocuses and `⌘G` steps), `⌘F` also
 * inside a prose pane's find input (it finds in the code wherever it is pressed),
 * blocked when typing in any other input or when any overlay/modal is open.
 */
export const resolveFindCommand = (
  event: ShortcutEventLike,
  target: Element | null,
  state: ShortcutGateSnapshot,
  barOpen: boolean,
): FindShortcutCommand | null => {
  if (event.defaultPrevented || event.isComposing || event.nativeEvent?.isComposing) return null;
  if (state.signedOut || hasBlockingOverlay(state)) return null;
  if (!(
    state.inCommitTab ||
    (state.prReady && (state.activePanelKind === "diff" || state.activePanelKind === "blob"))
  )) {
    return null;
  }
  const htmlTarget = target instanceof HTMLElement ? target : null;
  const inPaneFind = Boolean(htmlTarget?.closest("[data-pane-find]"));
  if (isTypingTarget(htmlTarget) && !htmlTarget?.closest("[data-find-bar]") && !inPaneFind) {
    return null;
  }

  if (matchesShortcut(event, "pr.findOpen")) return "open";
  if (!barOpen || inPaneFind) return null;
  if (matchesShortcut(event, "pr.findNext")) return "next";
  if (matchesShortcut(event, "pr.findPrev")) return "prev";
  return null;
};

export type ReviewNavCommand = "next" | "prev" | "back" | "forward";

/**
 * Resolves `n`, `p`, `g`, and `⇧G` in the diff.
 * `n` and `p` yield to `[data-inbox-panel]` (which uses `n`/`p` to step threads),
 * while `g` and `⇧G` stay active there so jumping from Inbox and pressing `g`
 * goes back as expected.
 */
export const resolveReviewNavCommand = (
  event: ShortcutEventLike,
  target: Element | null,
  state: ShortcutGateSnapshot,
): ReviewNavCommand | null => {
  if (event.defaultPrevented || event.isComposing || event.nativeEvent?.isComposing) return null;
  const htmlTarget = target instanceof HTMLElement ? target : null;
  if (state.inCommitTab) {
    if (
      canRunShortcutScope("prOrCommit", { ...event, target: htmlTarget ?? target }, state) &&
      matchesShortcut(event, "pr.goBack")
    ) {
      return "back";
    }
    return null;
  }
  if (!canRunShortcutScope("pr", { ...event, target: htmlTarget ?? target }, state)) {
    return null;
  }
  const command: ReviewNavCommand | null = matchesShortcut(event, "pr.nextUnreviewed")
    ? "next"
    : matchesShortcut(event, "pr.prevUnreviewed")
      ? "prev"
      : matchesShortcut(event, "pr.goBack")
        ? "back"
        : matchesShortcut(event, "pr.goForward")
          ? "forward"
          : null;
  if (!command) return null;
  if (command === "next" || command === "prev") {
    if (state.activePanelKind !== "diff") return null;
    if (target?.closest("[data-inbox-panel]")) return null;
    return command;
  }
  if (state.activePanelKind !== "diff" && state.activePanelKind !== "blob") {
    return null;
  }
  return command;
};

/**
 * Approved hook for attaching a `document` keydown listener from surfaces whose
 * bindings cannot live on a focused child element (`App`, `PrBrowser`,
 * `DefinitionPeek`, `DiffPane`). Enforced by `purr/shortcut-discipline`.
 */
export const useDocumentShortcuts = (
  handler: (event: KeyboardEvent) => void,
  options?: { enabled?: boolean; capture?: boolean },
): void => {
  const enabled = options?.enabled ?? true;
  const capture = options?.capture ?? false;
  const ref = useRef(handler);
  ref.current = handler;

  useEffect(() => {
    if (!enabled) return undefined;
    const listener = (event: KeyboardEvent): void => {
      ref.current(event);
    };
    document.addEventListener("keydown", listener, capture);
    return () => {
      document.removeEventListener("keydown", listener, capture);
    };
  }, [enabled, capture]);
};
