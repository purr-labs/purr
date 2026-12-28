import { flushSync } from "react-dom";

import {
  cycleContext,
  moveCommit,
  moveFile,
  refresh,
  sessionOffers,
  shownLineBeside,
  toastLostPlace,
  toggleCurrentHunkReviewed,
  toggleFocusedHunkSymbol,
  toggleFolderView,
  toggleReviewed,
  toggleView,
  toggleWhitespace,
  toggleWrap,
  undoLastReview,
} from "../actions.ts";
import { toggleChangedSymbolsMenu } from "../components/ChangedSymbolsMenu.tsx";
import { isGoneKey } from "./gonePath.ts";
import { openComposer } from "../components/DiffPane.tsx";
import { actingChoicesOf, hasPendingWrites } from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { goBack, goForward, navigateUnreviewed } from "../reviewNavigation.ts";
import {
  closeActiveModal,
  isSide,
  openExclusiveModal,
  openFileComposer,
  openHelpTab,
  openNoteForm,
  setIdentityMenuOpenFor,
  setInspectorTab,
  setShowDiscoveryHints,
  setShowKeybar,
  showLanding,
  toast,
  toggleBlameGutter,
  toggleCommentsCollapsed,
  toggleConversation,
  toggleHideReviewed,
  toggleInbox,
  toggleSessionsMenu,
  toggleShowRemoved,
  toggleSidebar,
  triggerRabbitHoleFromActiveCode,
  useUi,
  openSearch,
} from "../store.ts";
import { conversationFind } from "./conversationFind.ts";
import { findController } from "./findController.ts";
import { selectionQuery } from "./findKeys.ts";
import { activeFindPanelId } from "./findSources.ts";
import { codeSelection } from "./lineSelection.ts";
import { parseRemovalKey } from "./removals.ts";
import {
  formatChord,
  SHORTCUTS,
  type HelpSectionTitle,
  type ShortcutGateSnapshot,
  type ShortcutId,
  type ShortcutScope,
} from "./shortcuts.ts";

/**
 * Canonical Command Palette registry (`AGENTS.md` §5: one source of truth).
 *
 * Every shortcut in `SHORTCUTS` must either:
 * 1. Be mapped in `COMMAND_HANDLERS` below,
 * 2. Be explicitly listed in `NON_PALETTE_SHORTCUTS` (widget-local / pointer keys), or
 * 3. Carry `help: { aliasOf: ... }` in `SHORTCUTS`.
 *
 * Commands without a dedicated keyboard shortcut live in `STANDALONE_COMMANDS`.
 *
 * `verifyCommandRegistry()` enforces both shortcut exhaustiveness and standalone
 * ID uniqueness/non-collision so adding a shortcut or standalone command fails
 * tests immediately if misconfigured.
 */

type StandaloneCommandBase = {
  readonly id: string;
  readonly section: HelpSectionTitle;
  readonly order: number;
  readonly title: string;
  readonly detail?: string;
  readonly keywords?: readonly string[];
  /** True when the command opens or switches `activeModal` itself instead of closing the selector first. */
  readonly modalAction?: boolean;
  /**
   * Whether the palette lists the command at all (default: always). A command
   * of a feature that is absent (the identity switch with one identity) is
   * not shown, rather than shown unavailable.
   */
  readonly listed?: () => boolean;
  readonly run: () => void | Promise<void>;
};

export type StandaloneCommandSpec =
  | (StandaloneCommandBase & {
      readonly scope: ShortcutScope;
      readonly available?: never;
      readonly unavailableHint?: never;
    })
  | (StandaloneCommandBase & {
      readonly scope?: never;
      readonly available: (gate: ShortcutGateSnapshot) => boolean;
      readonly unavailableHint?: (gate: ShortcutGateSnapshot) => string | undefined;
    });

/** Whether the PR on screen has another identity its tab may switch to. */
const activeTabHasIdentityChoices = (): boolean => {
  const { pr } = useUi.getState();
  return pr !== null && actingChoicesOf(pr).length > 0;
};

/** Whether the PR on screen has a write still pending. */
const activeTabWriting = (): boolean => {
  const { pr } = useUi.getState();
  return pr !== null && hasPendingWrites(pr);
};

/** Opens the identity chip menu of the PR on screen (the chip owns the menu). */
const openActiveIdentityMenu = (): void => {
  const { pr } = useUi.getState();
  if (pr !== null) setIdentityMenuOpenFor(prKey(pr));
};

/** Shows the Conversation tab, then opens its find bar. */
const openConversationFind = (): void => {
  // The tab's focus on the pane has to land before the bar takes it.
  flushSync(() => setInspectorTab("convo"));
  conversationFind.open();
};

export const STANDALONE_COMMANDS = [
  {
    id: "nav.dashboard",
    section: "Navigation",
    order: 5,
    title: "Go to PR dashboard",
    keywords: ["browse", "dashboard", "home", "landing", "prs", "list"],
    available: (gate: ShortcutGateSnapshot) => !gate.signedOut && (gate.hasPr || gate.inCommitTab),
    unavailableHint: (gate: ShortcutGateSnapshot) =>
      gate.signedOut ? "Sign in first" : "Already on PR dashboard",
    run: showLanding,
  },
  {
    id: "help.openGuide",
    section: "Global",
    order: 41,
    title: "Open purr Guide",
    keywords: ["guide", "onboarding", "learn", "rebase", "tutorial", "how it works"],
    modalAction: true,
    available: () => true,
    run: () => openHelpTab("guide"),
  },
  {
    id: "help.whatsNew",
    section: "Global",
    order: 42,
    title: "Open What's new",
    keywords: ["whats new", "release", "changelog", "updates", "features"],
    modalAction: true,
    available: () => true,
    run: () => openHelpTab("whats-new"),
  },
  {
    id: "ui.toggleKeybar",
    section: "Global",
    order: 55,
    title: "Toggle shortcut hint bar",
    keywords: ["keybar", "status bar", "footer", "hints", "shortcuts"],
    available: (gate: ShortcutGateSnapshot) => !gate.signedOut,
    unavailableHint: () => "Sign in first",
    run: () => setShowKeybar(!useUi.getState().showKeybar),
  },
  {
    id: "ui.toggleDiscoveryHints",
    section: "Global",
    order: 56,
    title: "Toggle contextual workflow hints",
    keywords: ["hints", "tips", "onboarding", "whispers", "hide", "show"],
    available: (gate: ShortcutGateSnapshot) => !gate.signedOut,
    unavailableHint: () => "Sign in first",
    run: () => setShowDiscoveryHints(!useUi.getState().showDiscoveryHints),
  },
  {
    id: "pr.refresh",
    section: "Global",
    order: 85,
    title: "Refresh pull request",
    keywords: ["refresh", "sync", "fetch", "reload", "update"],
    scope: "pr",
    run: () => refresh(),
  },
  {
    id: "pr.switchIdentity",
    section: "Global",
    order: 86,
    title: "Switch this tab's identity…",
    keywords: ["identity", "account", "user", "login", "switch", "as", "github"],
    // Listed only with a choice; then unavailable while the PR has a write
    // in flight, like the chip itself (`pendingWritesFilter`).
    listed: activeTabHasIdentityChoices,
    available: (gate: ShortcutGateSnapshot) => !gate.signedOut && gate.hasPr && !activeTabWriting(),
    unavailableHint: (gate: ShortcutGateSnapshot) =>
      gate.signedOut
        ? "Sign in first"
        : !gate.hasPr
          ? "Open a pull request first"
          : "Wait for this PR's writes to finish",
    run: openActiveIdentityMenu,
  },
  {
    id: "conversation.find",
    section: "Global",
    order: 71,
    title: "Find in conversation",
    keywords: ["find", "search", "conversation", "description", "comments", "timeline"],
    scope: "pr",
    run: openConversationFind,
  },
  {
    id: "pr.openArtifacts",
    section: "Global",
    order: 72,
    title: "Open artifacts",
    keywords: ["artifacts", "reports", "documents", "attachments", "inspector"],
    scope: "pr",
    // Listed only where the PR's provider serves artifacts, as the Inspector tab is.
    listed: () => sessionOffers("artifacts"),
    run: () => setInspectorTab("artifacts"),
  },
  {
    id: "pr.toggleHideReviewed",
    section: "Files & diff",
    order: 15,
    title: "Toggle hide reviewed files",
    keywords: ["hide", "reviewed", "viewed", "filter", "files"],
    scope: "pr",
    run: toggleHideReviewed,
  },
  {
    id: "pr.toggleWrap",
    section: "Files & diff",
    order: 45,
    title: "Toggle line wrap",
    keywords: ["wrap", "lines", "horizontal", "scroll"],
    scope: "diffOrCommit",
    run: toggleWrap,
  },
  {
    id: "pr.toggleWhitespace",
    section: "Files & diff",
    order: 46,
    title: "Toggle hide whitespace changes",
    keywords: ["whitespace", "spaces", "indent", "ignore", "hide"],
    scope: "prOrCommit",
    run: toggleWhitespace,
  },
  {
    id: "pr.toggleRemoved",
    section: "Files & diff",
    order: 47,
    title: "Toggle removed lines",
    keywords: ["removed", "deleted", "since", "review", "hide", "show"],
    scope: "pr",
    run: toggleShowRemoved,
  },
] as const satisfies readonly StandaloneCommandSpec[];

export type StandaloneCommandId = (typeof STANDALONE_COMMANDS)[number]["id"];
export type PaletteCommandId = ShortcutId | StandaloneCommandId;

export interface PaletteCommand {
  readonly id: PaletteCommandId;
  readonly section: HelpSectionTitle;
  readonly title: string;
  readonly detail?: string;
  readonly keywords?: readonly string[];
  readonly chordsText: (platform?: string) => readonly string[];
  readonly available: (gate: ShortcutGateSnapshot) => boolean;
  readonly unavailableHint?: string;
  /** Whether the palette lists the command at all; absent means always. */
  readonly listed?: () => boolean;
  readonly run: () => void | Promise<void>;
}

interface CommandHandlerEntry {
  readonly title: string;
  readonly detail?: string;
  readonly keywords?: readonly string[];
  /** True when the command opens or switches `activeModal` itself instead of closing the selector first. */
  readonly modalAction?: boolean;
  /** Whether the palette lists the command at all (default: always); see `StandaloneCommandBase`. */
  readonly listed?: () => boolean;
  readonly run: () => void | Promise<void>;
}

export const runLineComment = (): void => {
  const { focusLine, path } = useUi.getState();
  const lineSelection = codeSelection(useUi.getState().lineSelection);
  if (lineSelection && path && lineSelection.path === path) {
    openComposer(lineSelection.side, lineSelection.head);
    return;
  }
  if (!focusLine) {
    toast("Click a line first");
    return;
  }
  if (parseRemovalKey(focusLine)) {
    if (path === null) return;
    // Of a file All changes no longer has, no line can.
    const isGone = isGoneKey(path);
    const beside = isGone ? null : shownLineBeside(path, focusLine);
    toast(
      "Removed lines can't have comments",
      beside
        ? {
            label: `Comment on ${beside.side === "LEFT" ? "old " : ""}line ${beside.line}`,
            run: () =>
              beside.isShown() ? openComposer(beside.side, beside.line, path) : toastLostPlace(),
          }
        : isGone
          ? undefined
          : { label: "Comment on the file", run: () => openFileComposer(path) },
    );
    return;
  }
  const [side, line] = focusLine.split(":");
  if (!side || !isSide(side) || !line) return;
  openComposer(side, Number(line));
};

export const runLineNote = (): void => {
  const { focusLine } = useUi.getState();
  if (!focusLine) {
    toast("Click a line first");
    return;
  }
  if (parseRemovalKey(focusLine)) {
    toast("Removed lines can't have notes");
    return;
  }
  const [side, line] = focusLine.split(":");
  if (!side || !isSide(side) || !line) return;
  openNoteForm(side, Number(line));
};

export const runFindOpen = (): void => {
  const ui = useUi.getState();
  const pid = activeFindPanelId(ui);
  if (!pid) return;
  const controller = findController(pid);
  const root = document.querySelector(
    `[data-panel-id="${pid}"] [data-diff-root], [data-panel-id="${pid}"] [data-find-root], [data-find-root][data-panel-id="${pid}"]`,
  );
  const query = selectionQuery(window.getSelection(), root) ?? undefined;
  controller.open(query);
};

export const COMMAND_HANDLERS = {
  "global.finder": {
    title: "Jump to pull request",
    keywords: ["open", "pr", "switch", "find", "finder"],
    modalAction: true,
    run: () => openExclusiveModal("selector"),
  },
  "global.help": {
    title: "Open Help & Keyboard shortcuts",
    keywords: ["help", "guide", "shortcuts", "whats new", "changelog"],
    modalAction: true,
    run: () => openExclusiveModal("help"),
  },
  "global.settings": {
    title: "Open Settings",
    keywords: ["settings", "preferences", "theme", "color", "keybar"],
    modalAction: true,
    run: () => openExclusiveModal("settings"),
  },
  "global.sessions": {
    title: "Switch open sessions",
    keywords: ["tabs", "sessions", "prs", "switch", "reorder"],
    run: toggleSessionsMenu,
  },
  "pr.toggleSidebar": {
    title: "Toggle sidebar",
    keywords: ["sidebar", "commits", "files", "hide", "show"],
    run: toggleSidebar,
  },
  "pr.toggleConversation": {
    title: "Toggle conversation pane",
    keywords: ["conversation", "description", "timeline", "merge", "inspector"],
    run: toggleConversation,
  },
  "pr.search": {
    title: "Search PR diff or repo",
    keywords: ["search", "grep", "repo", "diff"],
    run: () => openSearch(),
  },
  "pr.openReviewBar": {
    title: "Open review bar",
    keywords: ["review", "submit", "approve", "request changes", "bar"],
    // The review bar submits a pending review: absent where the provider has none, and its
    // shortcut opens nothing there.
    listed: () => sessionOffers("batchedReview"),
    run: () => {
      if (sessionOffers("batchedReview")) useUi.setState({ drawerOpen: true });
    },
  },
  "pr.nextFile": {
    title: "Next file",
    keywords: ["next", "file", "down"],
    run: () => moveFile(1),
  },
  "pr.prevFile": {
    title: "Previous file",
    keywords: ["previous", "prev", "file", "up"],
    run: () => moveFile(-1),
  },
  "pr.nextScope": {
    title: "Next commit / scope",
    keywords: ["commit", "scope", "since", "rebase", "next"],
    run: () => moveCommit(1),
  },
  "pr.prevScope": {
    title: "Previous commit / scope",
    keywords: ["commit", "scope", "since", "rebase", "previous"],
    run: () => moveCommit(-1),
  },
  "pr.nextUnreviewed": {
    title: "Next unreviewed change",
    keywords: ["unreviewed", "next", "jump", "unread"],
    run: () => navigateUnreviewed(1),
  },
  "pr.prevUnreviewed": {
    title: "Previous unreviewed change",
    keywords: ["unreviewed", "previous", "prev", "jump", "unread"],
    run: () => navigateUnreviewed(-1),
  },
  "pr.goBack": {
    title: "Jump back",
    keywords: ["back", "history", "navigation"],
    run: () => goBack(),
  },
  "pr.goForward": {
    title: "Jump forward",
    keywords: ["forward", "history", "navigation"],
    run: () => goForward(),
  },
  "pr.toggleReviewed": {
    title: "Toggle file reviewed",
    keywords: ["reviewed", "viewed", "mark", "check"],
    run: toggleReviewed,
  },
  "pr.toggleHunkReviewed": {
    title: "Toggle hunk or selection reviewed",
    keywords: ["hunk", "range", "selection", "reviewed", "mark"],
    run: toggleCurrentHunkReviewed,
  },
  "pr.undoReview": {
    title: "Undo last review action",
    keywords: ["undo", "revert", "mark", "resolve"],
    run: () => undoLastReview(),
  },
  "pr.toggleView": {
    title: "Toggle split / unified diff view",
    keywords: ["split", "unified", "side-by-side", "diff", "view"],
    run: toggleView,
  },
  "pr.toggleFolderView": {
    title: "Toggle folder document view",
    keywords: ["folder", "document", "all files", "single"],
    run: toggleFolderView,
  },
  "pr.toggleBlameGutter": {
    title: "Toggle commit heatmap gutter",
    keywords: ["blame", "git", "history", "heatmap", "gutter"],
    run: toggleBlameGutter,
  },
  "pr.toggleCommentsCollapsed": {
    title: "Collapse or expand comment threads",
    keywords: ["comments", "threads", "collapse", "expand", "fold"],
    run: toggleCommentsCollapsed,
  },
  "pr.cycleContext": {
    title: "Cycle diff context lines",
    keywords: ["context", "lines", "expand", "full"],
    run: cycleContext,
  },
  "pr.toggleHunkSymbol": {
    title: "Expand or collapse focused hunk's symbol",
    keywords: ["symbol", "fold", "expand", "collapse", "function"],
    run: toggleFocusedHunkSymbol,
  },
  "pr.focusFileFilter": {
    title: "Filter files",
    keywords: ["filter", "files", "path"],
    run: () => document.getElementById("file-filter")?.focus(),
  },
  "pr.changedSymbols": {
    title: "Changed symbols in this file",
    keywords: ["symbols", "outline", "functions", "methods", "classes"],
    run: () => {
      toggleChangedSymbolsMenu();
    },
  },
  "pr.rabbitHole": {
    title: "Trace value flow",
    keywords: [
      "value",
      "trace",
      "flow",
      "dataflow",
      "rabbit",
      "hole",
      "call",
      "caller",
      "callee",
      "origin",
      "sink",
    ],
    run: () => {
      triggerRabbitHoleFromActiveCode();
    },
  },
  "pr.findOpen": {
    title: "Find in active pane",
    keywords: ["find", "search", "pane", "text"],
    run: runFindOpen,
  },
  "pr.commentLine": {
    title: "Comment on focused line or range",
    keywords: ["comment", "review", "line", "composer"],
    run: runLineComment,
  },
  "pr.noteLine": {
    title: "Add private note on focused line",
    keywords: ["note", "private", "line", "reminder"],
    run: runLineNote,
  },
  "pr.toggleInbox": {
    title: "Toggle Review Inbox",
    keywords: ["inbox", "threads", "feedback", "queue", "resolve"],
    run: toggleInbox,
  },
} as const satisfies Partial<Record<ShortcutId, CommandHandlerEntry>>;

export type CommandShortcutId = keyof typeof COMMAND_HANDLERS;

/**
 * Shortcuts that are strictly local to a widget, inline input, or pointer target
 * and intentionally excluded from the workspace Command Palette.
 */
export const NON_PALETTE_SHORTCUTS: ReadonlySet<ShortcutId> = new Set<ShortcutId>([
  "global.commands",
  "finder.widenScope",
  "finder.narrowScope",
  "sessions.moveUp",
  "sessions.moveDown",
  "sessions.removeFromGroup",
  "sessions.joinGroupAbove",
  "sessions.prevRow",
  "sessions.nextRow",
  "filter.matchCase",
  "filter.regex",
  "pr.definitionPeek",
  "pr.findNext",
  "pr.findPrev",
  "editor.bold",
  "editor.italic",
  "editor.submit",
  "inbox.next",
  "inbox.prev",
  "inbox.open",
  "inbox.resolve",
  "inbox.copyLink",
  "browse.focusFilter",
  "browse.nextRow",
  "browse.prevRow",
  "browse.selectRow",
  "browse.selectRange",
  "browse.groupByRepo",
  "browse.copyLink",
  "browse.openRow",
]);

const isShortcutId = (key: string): key is ShortcutId => Object.hasOwn(SHORTCUTS, key);

export const verifyCommandRegistry = (): void => {
  for (const id of Object.keys(SHORTCUTS)) {
    if (!isShortcutId(id)) continue;
    const def = SHORTCUTS[id];
    const inHandlers = Object.hasOwn(COMMAND_HANDLERS, id);
    const inNonPalette = NON_PALETTE_SHORTCUTS.has(id);

    if ("aliasOf" in def.help) {
      if (inHandlers || inNonPalette) {
        throw new Error(
          `Alias shortcut "${id}" must not be registered in COMMAND_HANDLERS or NON_PALETTE_SHORTCUTS`,
        );
      }
      continue;
    }

    if (inHandlers && inNonPalette) {
      throw new Error(
        `Shortcut "${id}" cannot appear in both COMMAND_HANDLERS and NON_PALETTE_SHORTCUTS`,
      );
    }
    if (!inHandlers && !inNonPalette) {
      throw new Error(
        `Shortcut "${id}" is missing from web/src/lib/commandPalette.ts — add it to COMMAND_HANDLERS or NON_PALETTE_SHORTCUTS`,
      );
    }
  }

  const standaloneSeen = new Set<string>();
  for (const spec of STANDALONE_COMMANDS) {
    const id: string = spec.id;
    if (isShortcutId(id)) {
      throw new Error(`Standalone command "${id}" collides with a ShortcutId in SHORTCUTS`);
    }
    if (standaloneSeen.has(id)) {
      throw new Error(`Duplicate standalone command "${id}" in STANDALONE_COMMANDS`);
    }
    standaloneSeen.add(id);
  }
};

verifyCommandRegistry();

const isScopeAvailable = (
  scope: ShortcutScope,
  gate: ShortcutGateSnapshot,
  allowSignedOut = false,
): boolean => {
  switch (scope) {
    case "anywhere":
    case "global":
      return allowSignedOut ? true : !gate.signedOut;
    case "pr":
      return !gate.signedOut && gate.prReady && !gate.inCommitTab;
    case "prOrCommit":
      return !gate.signedOut && (gate.inCommitTab || gate.prReady);
    case "code":
      return (
        !gate.signedOut &&
        (gate.inCommitTab ||
          (gate.prReady && (gate.activePanelKind === "diff" || gate.activePanelKind === "blob")))
      );
    case "diff":
      return (
        !gate.signedOut && gate.prReady && !gate.inCommitTab && gate.activePanelKind === "diff"
      );
    case "diffOrCommit":
      return (
        !gate.signedOut &&
        (gate.inCommitTab
          ? gate.activePanelKind !== "blob"
          : gate.prReady && gate.activePanelKind === "diff")
      );
    default:
      return false;
  }
};

const defaultUnavailableHint = (scope: ShortcutScope): string | undefined => {
  switch (scope) {
    case "anywhere":
    case "global":
      return undefined;
    case "pr":
    case "prOrCommit":
    case "code":
      return "Open a pull request first";
    case "diff":
    case "diffOrCommit":
      return "Open a diff first";
    default:
      return "Not available here";
  }
};

const contextualScopeHint = (
  scope: ShortcutScope,
  gate: ShortcutGateSnapshot,
): string | undefined => {
  if (gate.signedOut) return "Sign in first";
  if (gate.inCommitTab && (scope === "pr" || scope === "diff")) {
    return "Open a pull request first";
  }
  if ((gate.prReady || gate.inCommitTab) && (scope === "diff" || scope === "diffOrCommit")) {
    return "Focus a diff pane first";
  }
  return defaultUnavailableHint(scope);
};

const SECTION_RANK: Readonly<Record<HelpSectionTitle, number>> = {
  Global: 0,
  Navigation: 1,
  "Review navigation": 2,
  "Files & diff": 3,
  Comments: 4,
  Inbox: 5,
  "PR dashboard": 6,
};

const isCommandShortcutId = (key: string): key is CommandShortcutId =>
  Object.hasOwn(COMMAND_HANDLERS, key);

interface BuiltPaletteEntry {
  readonly section: HelpSectionTitle;
  readonly order: number;
  readonly command: PaletteCommand;
  readonly hint: (gate: ShortcutGateSnapshot) => string | undefined;
}

const wrapCommandRun = (
  modalAction: boolean | undefined,
  run: () => void | Promise<void>,
): (() => void | Promise<void>) => {
  return () => {
    if (!modalAction && useUi.getState().activeModal === "selector") {
      closeActiveModal();
    }
    return run();
  };
};

const buildCommandEntries = (): readonly BuiltPaletteEntry[] => {
  const entries: BuiltPaletteEntry[] = [];

  for (const key of Object.keys(COMMAND_HANDLERS)) {
    if (!isCommandShortcutId(key)) continue;
    const spec: CommandHandlerEntry = COMMAND_HANDLERS[key];
    const def = SHORTCUTS[key];
    const section: HelpSectionTitle = "section" in def.help ? def.help.section : "Global";
    const order = "order" in def.help ? def.help.order : 999;
    const description = "description" in def.help ? def.help.description : undefined;
    const allowSignedOut = key === "global.settings" || key === "global.help";
    const unavailableHint = defaultUnavailableHint(def.scope);
    const available = (gate: ShortcutGateSnapshot): boolean =>
      isScopeAvailable(def.scope, gate, allowSignedOut);
    entries.push({
      section,
      order,
      command: {
        id: key,
        section,
        title: spec.title,
        ...(description ? { detail: description } : {}),
        ...(spec.keywords ? { keywords: spec.keywords } : {}),
        chordsText: (platform?: string) => def.chords.map((chord) => formatChord(chord, platform)),
        available,
        ...(unavailableHint ? { unavailableHint } : {}),
        ...(spec.listed ? { listed: spec.listed } : {}),
        run: wrapCommandRun(spec.modalAction, spec.run),
      },
      hint: (gate: ShortcutGateSnapshot) =>
        available(gate) ? undefined : contextualScopeHint(def.scope, gate),
    });
  }

  for (const rawSpec of STANDALONE_COMMANDS) {
    const spec: StandaloneCommandSpec = rawSpec;
    const scope = spec.scope;
    const available =
      scope !== undefined
        ? (gate: ShortcutGateSnapshot): boolean => isScopeAvailable(scope, gate)
        : spec.available;
    const defaultHint = scope !== undefined ? defaultUnavailableHint(scope) : undefined;
    const hint =
      scope !== undefined
        ? (gate: ShortcutGateSnapshot): string | undefined =>
            available(gate) ? undefined : contextualScopeHint(scope, gate)
        : (gate: ShortcutGateSnapshot): string | undefined =>
            available(gate) ? undefined : spec.unavailableHint?.(gate);
    entries.push({
      section: spec.section,
      order: spec.order,
      command: {
        id: rawSpec.id,
        section: spec.section,
        title: spec.title,
        ...(spec.detail ? { detail: spec.detail } : {}),
        ...(spec.keywords ? { keywords: spec.keywords } : {}),
        chordsText: () => [],
        available,
        ...(defaultHint ? { unavailableHint: defaultHint } : {}),
        ...(spec.listed ? { listed: spec.listed } : {}),
        run: wrapCommandRun(spec.modalAction, spec.run),
      },
      hint,
    });
  }

  entries.sort((a, b) => {
    const secDiff = SECTION_RANK[a.section] - SECTION_RANK[b.section];
    if (secDiff !== 0) return secDiff;
    return a.order - b.order;
  });

  return entries;
};

const BUILT_COMMAND_ENTRIES = buildCommandEntries();

export const PALETTE_COMMANDS: readonly PaletteCommand[] = BUILT_COMMAND_ENTRIES.map(
  (entry) => entry.command,
);

const COMMAND_HINT_BY_ID: Readonly<
  Record<string, (gate: ShortcutGateSnapshot) => string | undefined>
> = Object.fromEntries(BUILT_COMMAND_ENTRIES.map((entry) => [entry.command.id, entry.hint]));

const matchScore = (cmd: PaletteCommand, normalized: string, tokens: readonly string[]): number => {
  const title = cmd.title.toLowerCase();
  const section = cmd.section.toLowerCase();
  const detail = (cmd.detail ?? "").toLowerCase();
  const keywords = (cmd.keywords ?? []).join(" ").toLowerCase();
  const haystack = `${title} ${section} ${detail} ${keywords}`;

  for (const token of tokens) {
    if (!haystack.includes(token)) return -1;
  }

  let score = 1;
  if (title === normalized) score += 100;
  else if (title.startsWith(normalized)) score += 50;
  else if (title.includes(normalized)) score += 25;
  else if (tokens.every((t) => title.includes(t))) score += 15;
  else if (keywords.includes(normalized)) score += 10;
  return score;
};

/**
 * Filters and ranks `PALETTE_COMMANDS` for `query` (stripping any leading `>`),
 * keeping available commands ahead of unavailable commands so users on Browse
 * or Commit views still discover PR/diff actions and their shortcuts.
 */
export const filterPaletteCommands = (
  query: string,
  gate: ShortcutGateSnapshot,
): PaletteCommand[] => {
  const normalized = query.trim().replace(/^>\s*/, "").trim().toLowerCase();
  const tokens = normalized ? normalized.split(/\s+/).filter(Boolean) : [];

  const matched: Array<{ cmd: PaletteCommand; available: boolean; score: number; index: number }> =
    [];

  for (let i = 0; i < PALETTE_COMMANDS.length; i++) {
    const cmd = PALETTE_COMMANDS[i]!;
    if (cmd.listed && !cmd.listed()) continue;
    const score = tokens.length === 0 ? 1 : matchScore(cmd, normalized, tokens);
    if (score < 0) continue;
    const available = cmd.available(gate);
    const hint = available ? undefined : COMMAND_HINT_BY_ID[cmd.id]?.(gate);
    const resolved: PaletteCommand = available
      ? cmd
      : { ...cmd, ...(hint ? { unavailableHint: hint } : {}) };
    matched.push({ cmd: resolved, available, score, index: i });
  }

  matched.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    return a.index - b.index;
  });

  return matched.map((m) => m.cmd);
};
