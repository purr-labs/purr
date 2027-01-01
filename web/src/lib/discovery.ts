import type { ReviewSummary } from "@purr/api-types";
import type { ShortcutId } from "./shortcuts.ts";

/**
 * Canonical feature discovery registry (`AGENTS.md` §5: one source of truth).
 *
 * All contextual hints, Guide cards, and What's New release highlights live here:
 * - Zero raw shortcut strings in prose — every key references `ShortcutId` so
 *   UI surfaces render `<Kbd>` badges via `shortcutText()` (`lib/shortcuts.ts`).
 * - Zero `localStorage` usage — persistence state lives in `GlobalUiState`
 *   (`lib/uiState.ts`) via `store.ts`.
 */

/* ----------------------------------------------------------- contextual hints */

export const DISCOVERY_HINT_IDS = [
  "commit-stepping",
  "inbox-queue",
  "rebase-carryover",
  "tab-identity",
] as const;

export type DiscoveryHintId = (typeof DISCOVERY_HINT_IDS)[number];

export const isDiscoveryHintId = (value: unknown): value is DiscoveryHintId =>
  typeof value === "string" && (DISCOVERY_HINT_IDS as readonly string[]).includes(value);

export interface DiscoveryHintSpec {
  readonly id: DiscoveryHintId;
  readonly title: string;
  readonly body: string;
  readonly shortcutIds: readonly ShortcutId[];
}

export const DISCOVERY_HINTS: Readonly<Record<DiscoveryHintId, DiscoveryHintSpec>> = {
  "commit-stepping": {
    id: "commit-stepping",
    title: "Step commit by commit",
    body: "Reviews stay blob-keyed — untouched files keep their marks across commits.",
    shortcutIds: ["pr.prevScope", "pr.nextScope"],
  },
  "inbox-queue": {
    id: "inbox-queue",
    title: "Work through feedback as a queue",
    body: "Switch to the Review Inbox to step unresolved threads, reply, and resolve in one pass.",
    shortcutIds: ["pr.toggleInbox", "inbox.resolve"],
  },
  "rebase-carryover": {
    id: "rebase-carryover",
    title: "Review carried across rewrite",
    body: "Unchanged lines stayed reviewed after the push; jump to any changed items in All changes.",
    shortcutIds: ["pr.nextUnreviewed"],
  },
  "tab-identity": {
    id: "tab-identity",
    title: "Switch this tab's identity",
    body: "Click the GitHub chip in the toolbar to view or review this PR as another identity.",
    shortcutIds: [],
  },
};

export interface CommitSteppingHintInput {
  readonly commitCount: number;
  readonly scope: string;
  readonly dismissedHints: readonly DiscoveryHintId[];
  readonly hasSteppedCommit?: boolean;
  readonly showDiscoveryHints?: boolean;
}

export const shouldShowCommitSteppingHint = ({
  commitCount,
  scope,
  dismissedHints,
  hasSteppedCommit = false,
  showDiscoveryHints = true,
}: CommitSteppingHintInput): boolean =>
  showDiscoveryHints &&
  commitCount >= 3 &&
  scope === "head" &&
  !hasSteppedCommit &&
  !dismissedHints.includes("commit-stepping");

export interface InboxQueueHintInput {
  readonly inspectorTab: "convo" | "inbox" | "notes";
  readonly unresolvedCount: number;
  readonly dismissedHints: readonly DiscoveryHintId[];
  readonly hasOpenedInbox?: boolean;
  readonly showDiscoveryHints?: boolean;
}

export const shouldShowInboxQueueHint = ({
  inspectorTab,
  unresolvedCount,
  dismissedHints,
  hasOpenedInbox = false,
  showDiscoveryHints = true,
}: InboxQueueHintInput): boolean =>
  showDiscoveryHints &&
  inspectorTab === "convo" &&
  unresolvedCount >= 3 &&
  !hasOpenedInbox &&
  !dismissedHints.includes("inbox-queue");

export interface RebaseCarryOverHintInput {
  readonly scope: string;
  readonly summary: Pick<ReviewSummary, "carryOver" | "reviewed">;
  readonly dismissedHints: readonly DiscoveryHintId[];
  readonly showDiscoveryHints?: boolean;
}

export const shouldShowRebaseCarryOverHint = ({
  scope,
  summary,
  dismissedHints,
  showDiscoveryHints = true,
}: RebaseCarryOverHintInput): boolean => {
  if (!showDiscoveryHints) return false;
  if (scope !== "head") return false;
  if (dismissedHints.includes("rebase-carryover")) return false;
  if (summary.carryOver === null) return false;
  return (
    summary.carryOver.keptLines > 0 ||
    (summary.carryOver.keptChecks ?? 0) > 0 ||
    summary.reviewed > 0
  );
};

export interface TabIdentityHintInput {
  readonly hasChoices: boolean;
  readonly dismissedHints: readonly DiscoveryHintId[];
  readonly showDiscoveryHints?: boolean;
}

export const shouldShowTabIdentityHint = ({
  hasChoices,
  dismissedHints,
  showDiscoveryHints = true,
}: TabIdentityHintInput): boolean =>
  showDiscoveryHints && hasChoices && !dismissedHints.includes("tab-identity");

/* ------------------------------------------------------------------ Help tabs */

export const HELP_TABS = ["guide", "shortcuts", "whats-new"] as const;

export type HelpTab = (typeof HELP_TABS)[number];

export const isHelpTab = (value: unknown): value is HelpTab =>
  typeof value === "string" && (HELP_TABS as readonly string[]).includes(value);

/* ----------------------------------------------------------------- Guide cards */

export type GuideTryActionId = "next-unreviewed" | "toggle-inbox";

export interface GuideCardSpec {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly shortcutIds: readonly ShortcutId[];
  readonly secondaryShortcutIds?: readonly ShortcutId[];
  readonly diagram?: readonly string[];
  readonly tryAction?: {
    readonly id: GuideTryActionId;
    readonly label: string;
  };
}

export const GUIDE_CARDS: readonly GuideCardSpec[] = [
  {
    id: "commits-and-rebase",
    title: "Commit-by-commit & rebase survival",
    summary: "Reviewed state is keyed by git blob, not PR head.",
    body: "Step through individual commits or switch to Since my review. Untouched files keep their marks across pushes and rebases; only changed blobs need re-reading.",
    shortcutIds: ["pr.prevScope", "pr.nextScope"],
    diagram: ["All changes", "Since my review", "Commit 1 -> Commit 2 -> Commit 3"],
  },
  {
    id: "speed-loop",
    title: "The unreviewed speed loop",
    summary: "Jump straight to what you haven't read yet.",
    body: "Move to the next or previous unreviewed change across files, mark a whole file or hunk reviewed, and step backward with universal undo.",
    shortcutIds: ["pr.nextUnreviewed", "pr.toggleReviewed", "pr.undoReview"],
    secondaryShortcutIds: ["pr.toggleHunkReviewed"],
    tryAction: { id: "next-unreviewed", label: "Jump to next unreviewed" },
  },
  {
    id: "code-intel",
    title: "Code navigation & moved code",
    summary: "Jump to definitions, inspect changed symbols, and read local git blame.",
    body: "Peek any identifier's definition (with split-open), browse changed symbols in the active file, toggle the local commit heatmap gutter, or compare [MOVED] code blocks side by side.",
    shortcutIds: ["pr.definitionPeek", "pr.changedSymbols", "pr.toggleBlameGutter"],
  },
  {
    id: "current-block",
    title: "See which block you're in",
    summary: "Keep its opening lines in view, and point at it to see where it ends.",
    body: "As you scroll, the lines that open the blocks you're in, such as a function, an if or a loop, stay under the hunk's header. A hunk that starts inside blocks shows them above its first line, though one already on screen when you first open a file or folder can show none until you come back to it. Click one to go to it; Back returns to the line you were reading. Point at a line of code and a thin line runs from the start of its block to the end. Both work in TypeScript, JavaScript, JSX, Python and Go. Pin opening lines and Show the current block in Settings turn them off.",
    shortcutIds: ["pr.goBack", "global.settings"],
  },
  {
    id: "inbox-and-notes",
    title: "Review Inbox & private line notes",
    summary: "Clear feedback thread by thread and keep private reminders.",
    body: "Open the Review Inbox to step through unresolved threads as a queue, reply, and resolve & advance in one stroke. Drop private line notes locally on any line without posting to GitHub.",
    shortcutIds: ["pr.toggleInbox", "inbox.resolve", "pr.noteLine"],
    tryAction: { id: "toggle-inbox", label: "Open Review Inbox" },
  },
  {
    id: "rabbit-hole",
    title: "Value flow tracing",
    summary: "Follow where a changed value goes or came from without losing diff context.",
    body: "Trace any identifier Down into callees, fields, and collections or Up to callers (or ⌥⇧Click in code). Review changed statements in place, filter to Unreviewed hops, and auto-expand paths leading to PR changes.",
    shortcutIds: ["pr.rabbitHole", "pr.definitionPeek"],
    diagram: ["Origin (Up)", "Appearances in scope", "Callees & sinks (Down)"],
  },
];

/* ----------------------------------------------------------------- What's New */

export const MAX_VISIBLE_RELEASES = 5;

export type ReleaseActionId = "open-commands";

export interface ReleaseHighlight {
  readonly id: string;
  readonly version: string;
  readonly date: string;
  readonly title: string;
  readonly description: string;
  readonly shortcutIds: readonly ShortcutId[];
  readonly actionLabel?: string;
  readonly actionId?: ReleaseActionId;
}

export const RELEASES: readonly ReleaseHighlight[] = [
  {
    id: "release-current-block",
    version: "0.10.0",
    date: "Jan 2027",
    title: "See which block you're in",
    description:
      "As you scroll, the lines that open the blocks you're in, such as a function, an if or a loop, stay under the hunk's header. A hunk that starts inside blocks shows them above its first line, though one already on screen when you first open a file or folder can show none until you come back to it. Click one to go to it; Back returns to the line you were reading. Point at a line and a thin line runs down its block. Turn them off with Pin opening lines and Show the current block in Settings.",
    shortcutIds: ["pr.goBack", "global.settings"],
  },
  {
    id: "release-discussion-search",
    version: "0.9.0",
    date: "Dec 2026",
    title: "Search the discussion",
    description:
      "Choose Discussion in the search panel to find text in the description, comments, reviews, artifacts, and your notes and drafts. Enter opens a result where it lives.",
    shortcutIds: ["pr.search"],
  },
  {
    id: "release-search-controls",
    version: "0.9.0",
    date: "Dec 2026",
    title: "Narrow a search",
    description:
      "Match case, whole words or a regular expression with the buttons in the search input, and choose the files to include and exclude under Files….",
    shortcutIds: ["pr.search"],
  },
  {
    id: "release-docked-search",
    version: "0.9.0",
    date: "Dec 2026",
    title: "Search beside the code you are reading",
    description:
      "Search now opens in a panel below the diff. Move through the results to preview each match with the lines around it; the diff stays where it is until you open one, and the panel stays open after.",
    shortcutIds: ["pr.search"],
  },
  {
    id: "release-conversation-find",
    version: "0.9.0",
    date: "Dec 2026",
    title: "Find in the conversation",
    description:
      "Search the description, comments and timeline from the find button at the top of the Conversation pane, and step through the matches. Collapsed parts are searched too.",
    shortcutIds: ["global.commands"],
  },
  {
    id: "release-pr-artifacts",
    version: "0.8.0",
    date: "Dec 2026",
    title: "PR artifacts",
    description:
      "Read the reports and documents attached to a pull request in the Inspector's Artifacts tab, grouped by the commit you are reviewing.",
    shortcutIds: ["global.commands"],
  },
  {
    id: "release-github-identities",
    version: "0.2.1",
    date: "Nov 2026",
    title: "Several GitHub identities",
    description:
      "Keep more than one GitHub identity in Settings and switch between them. purr now asks before using GitHub CLI's sign-in.",
    shortcutIds: ["global.settings"],
  },
  {
    id: "release-rabbit-hole",
    version: "0.2.1",
    date: "Nov 2026",
    title: "Value Flow — diff-native symbol tracing",
    description:
      "Trace values across functions, files, and collections (⇧F12 or ⌥⇧Click) in a bottom dock, floating pane, or Inspector tab while reviewing hunks and marking changes in place.",
    shortcutIds: ["pr.rabbitHole", "pr.definitionPeek"],
  },
  {
    id: "release-command-palette-keybar",
    version: "0.2.0",
    date: "Nov 2026",
    title: "Command Palette & Context Keybar",
    description:
      "Search and run any workspace action from the Command Palette, or open the PR finder and prefix with > for commands. A calm bottom keybar surfaces the top shortcuts for your active surface.",
    shortcutIds: ["global.commands", "global.finder"],
    actionLabel: "Open Command Palette",
    actionId: "open-commands",
  },
  {
    id: "release-unsent-drafts",
    version: "0.2.0",
    date: "Nov 2026",
    title: "Durable comment drafts across pushes",
    description:
      "Unsent comment drafts persist per PR across reloads and branch pushes, re-anchoring cleanly between the diff, Review Inbox, and Review bar.",
    shortcutIds: ["pr.commentLine", "pr.openReviewBar"],
  },
  {
    id: "release-symbol-outline-blame",
    version: "0.2.0",
    date: "Nov 2026",
    title: "Symbol outline, hunk folding & local blame",
    description:
      "Browse changed symbols in the active file, expand or fold the focused hunk's enclosing symbol, and inspect commit heatmaps offline from your local git cache.",
    shortcutIds: ["pr.changedSymbols", "pr.toggleHunkSymbol", "pr.toggleBlameGutter"],
  },
];

export const visibleReleases = (
  releases: readonly ReleaseHighlight[] = RELEASES,
): readonly ReleaseHighlight[] => releases.slice(0, MAX_VISIBLE_RELEASES);

/**
 * Releases not yet seen by the user.
 *
 * When `seenReleaseIds === null` (brand-new user before baseline seeding),
 * returns `[]` so first-run surfaces show the calm `"Guide"` pill rather than
 * unread changelog badges. Once initialized to an array, any release ID absent
 * from `seenReleaseIds` is returned as unseen.
 */
export const unseenReleases = (
  seenReleaseIds: readonly string[] | null,
  releases: readonly ReleaseHighlight[] = RELEASES,
): readonly ReleaseHighlight[] => {
  if (seenReleaseIds === null) return [];
  const seen = new Set(seenReleaseIds);
  return visibleReleases(releases).filter((release) => !seen.has(release.id));
};

export const hasUnseenReleases = (
  seenReleaseIds: readonly string[] | null,
  releases: readonly ReleaseHighlight[] = RELEASES,
): boolean => unseenReleases(seenReleaseIds, releases).length > 0;

export const shouldShowGuidePill = (guideSeen: boolean, showDiscoveryHints = true): boolean =>
  showDiscoveryHints && !guideSeen;

/**
 * Computes the initial `seenReleaseIds` array on boot when it is `null`:
 * - Brand-new user (`!hasPriorGlobalState`): baseline-seed to all current
 *   releases so they see the calm `"Guide"` pill without changelog noise.
 * - Existing user (`hasPriorGlobalState`): seed to `[]` so current releases
 *   surface as unseen on `?`.
 */
export const resolveInitialSeenReleaseIds = ({
  seenReleaseIds,
  hasPriorGlobalState,
  releases = RELEASES,
}: {
  readonly seenReleaseIds: readonly string[] | null;
  readonly hasPriorGlobalState: boolean;
  readonly releases?: readonly ReleaseHighlight[];
}): string[] => {
  if (seenReleaseIds !== null) return [...seenReleaseIds];
  if (hasPriorGlobalState) return [];
  return releases.map((release) => release.id);
};

export const mergeSeenReleaseIds = (
  seenReleaseIds: readonly string[] | null,
  idsToMark: readonly string[] = RELEASES.map((release) => release.id),
): string[] => {
  const seen = new Set(seenReleaseIds ?? []);
  for (const id of idsToMark) {
    if (id.trim()) seen.add(id);
  }
  return Array.from(seen);
};
