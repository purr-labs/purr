import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  COMMAND_HANDLERS,
  filterPaletteCommands,
  NON_PALETTE_SHORTCUTS,
  PALETTE_COMMANDS,
  STANDALONE_COMMANDS,
  verifyCommandRegistry,
} from "./commandPalette.ts";
import {
  DISCOVERY_HINTS,
  GUIDE_CARDS,
  hasUnseenReleases,
  isDiscoveryHintId,
  isHelpTab,
  MAX_VISIBLE_RELEASES,
  mergeSeenReleaseIds,
  RELEASES,
  resolveInitialSeenReleaseIds,
  shouldShowCommitSteppingHint,
  shouldShowGuidePill,
  shouldShowInboxQueueHint,
  shouldShowRebaseCarryOverHint,
  shouldShowTabIdentityHint,
  unseenReleases,
  visibleReleases,
  type ReleaseHighlight,
} from "./discovery.ts";
import { SHORTCUTS, type ShortcutGateSnapshot } from "./shortcuts.ts";
import { loadUiState, readGlobal, resetUiState } from "./uiState.ts";
import { actingKey } from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import {
  bootstrapDiscoveryState,
  buildShortcutGateSnapshot,
  closeActiveModal,
  dismissDiscoveryHint,
  markGuideSeen,
  markReleasesSeen,
  openCommandPalette,
  openExclusiveModal,
  openHelpTab,
  resetDiscoveryHints,
  setShowDiscoveryHints,
  setShowKeybar,
  useUi,
} from "../store.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";

const diffGate: ShortcutGateSnapshot = {
  signedOut: false,
  activeModal: "selector",
  drawerOpen: false,
  lightboxOpen: false,
  sessionsMenuOpen: false,
  prReady: true,
  hasPr: true,
  inCommitTab: false,
  activePanelKind: "diff",
};

const browseGate: ShortcutGateSnapshot = {
  ...diffGate,
  prReady: false,
  hasPr: false,
  activePanelKind: undefined,
};

const commitGate: ShortcutGateSnapshot = {
  ...diffGate,
  prReady: false,
  hasPr: false,
  inCommitTab: true,
  activePanelKind: "diff",
};

describe("command palette registry", () => {
  beforeEach(() => resetUi());

  it("exhaustively accounts for every non-alias ShortcutId in SHORTCUTS", () => {
    expect(() => verifyCommandRegistry()).not.toThrow();

    const nonPaletteIds: ReadonlySet<string> = NON_PALETTE_SHORTCUTS;
    for (const [id, def] of Object.entries(SHORTCUTS)) {
      if ("aliasOf" in def.help) continue;
      const inHandlers = id in COMMAND_HANDLERS;
      const inNonPalette = nonPaletteIds.has(id);
      expect(inHandlers !== inNonPalette).toBe(true);
    }
  });

  it("derives chords from SHORTCUTS for macOS and PC platforms", () => {
    const toggleView = PALETTE_COMMANDS.find((cmd) => cmd.id === "pr.toggleView");
    const changedSymbols = PALETTE_COMMANDS.find((cmd) => cmd.id === "pr.changedSymbols");
    expect(toggleView?.chordsText("MacIntel")).toEqual(["v"]);
    expect(changedSymbols?.chordsText("MacIntel")).toEqual(["⇧⌘O"]);
    expect(changedSymbols?.chordsText("Linux x86_64")).toEqual(["Ctrl+Shift+O"]);
  });

  it("filters commands with leading '>' stripped and sorts available before unavailable", () => {
    const onBrowse = filterPaletteCommands("> split", browseGate);
    expect(onBrowse.length).toBeGreaterThan(0);
    expect(onBrowse[0]?.id).toBe("pr.toggleView");
    expect(onBrowse[0]?.available(browseGate)).toBe(false);
    expect(onBrowse[0]?.unavailableHint).toBe("Open a pull request first");

    const allOnBrowse = filterPaletteCommands("> ", browseGate);
    const firstUnavailableIdx = allOnBrowse.findIndex((c) => !c.available(browseGate));
    expect(firstUnavailableIdx).toBeGreaterThan(0);
    for (let i = 0; i < firstUnavailableIdx; i++) {
      expect(allOnBrowse[i]?.available(browseGate)).toBe(true);
    }
    for (let i = firstUnavailableIdx; i < allOnBrowse.length; i++) {
      expect(allOnBrowse[i]?.available(browseGate)).toBe(false);
    }

    const onCommit = filterPaletteCommands("toggle", commitGate);
    const commitViewIdx = onCommit.findIndex((c) => c.id === "pr.toggleView");
    const prFolderIdx = onCommit.findIndex((c) => c.id === "pr.toggleFolderView");
    expect(commitViewIdx).toBeGreaterThanOrEqual(0);
    expect(prFolderIdx).toBeGreaterThan(commitViewIdx);
    expect(onCommit[commitViewIdx]?.available(commitGate)).toBe(true);
    expect(onCommit[prFolderIdx]?.available(commitGate)).toBe(false);
  });

  it("executes real commands and closes/swaps selector cleanly", async () => {
    openCommandPalette();
    expect(useUi.getState().activeModal).toBe("selector");
    expect(useUi.getState().selectorInitialQuery).toBe("> ");

    const helpCmd = filterPaletteCommands("> help", diffGate).find((c) => c.id === "global.help");
    expect(helpCmd).toBeDefined();
    await helpCmd?.run();
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().selectorInitialQuery).toBe("");

    openCommandPalette();
    const sidebarBefore = useUi.getState().sidebarOpen;
    const sidebarCmd = filterPaletteCommands("sidebar", diffGate).find(
      (c) => c.id === "pr.toggleSidebar",
    );
    await sidebarCmd?.run();
    expect(useUi.getState().activeModal).toBeNull();
    expect(useUi.getState().sidebarOpen).toBe(!sidebarBefore);
  });

  it("hides and shows the lines a push removed", async () => {
    const [removed] = filterPaletteCommands("removed", diffGate);
    expect(removed).toMatchObject({ id: "pr.toggleRemoved", title: "Toggle removed lines" });
    expect(removed!.available(diffGate)).toBe(true);
    expect(removed!.available(browseGate)).toBe(false);
    const before = useUi.getState().showRemoved;
    await removed!.run();
    expect(useUi.getState().showRemoved).toBe(!before);
    await removed!.run();
    expect(useUi.getState().showRemoved).toBe(before);
  });

  it("includes standalone non-shortcut commands with empty chordsText, proper gating, and clean execution", async () => {
    expect(STANDALONE_COMMANDS.length).toBeGreaterThanOrEqual(7);

    const dashboard = PALETTE_COMMANDS.find((c) => c.id === "nav.dashboard");
    const whitespace = PALETTE_COMMANDS.find((c) => c.id === "pr.toggleWhitespace");
    const guide = PALETTE_COMMANDS.find((c) => c.id === "help.openGuide");
    const hideReviewed = PALETTE_COMMANDS.find((c) => c.id === "pr.toggleHideReviewed");
    expect(dashboard).toBeDefined();
    expect(whitespace).toBeDefined();
    expect(guide).toBeDefined();
    expect(hideReviewed).toBeDefined();

    expect(dashboard?.chordsText("MacIntel")).toEqual([]);
    expect(whitespace?.chordsText("Linux x86_64")).toEqual([]);
    expect(guide?.chordsText()).toEqual([]);

    // On Browse: Go to PR dashboard is unavailable with contextual hint; signed-out reports "Sign in first"
    const browseDashboard = filterPaletteCommands("dashboard", browseGate).find(
      (c) => c.id === "nav.dashboard",
    );
    expect(browseDashboard?.available(browseGate)).toBe(false);
    expect(browseDashboard?.unavailableHint).toBe("Already on PR dashboard");

    const signedOutGate: ShortcutGateSnapshot = { ...browseGate, signedOut: true };
    const signedOutDashboard = filterPaletteCommands("dashboard", signedOutGate).find(
      (c) => c.id === "nav.dashboard",
    );
    expect(signedOutDashboard?.available(signedOutGate)).toBe(false);
    expect(signedOutDashboard?.unavailableHint).toBe("Sign in first");

    // In PR or Commit tab: Go to PR dashboard is available and clears pr + activeCommit via showLanding
    const diffDashboard = filterPaletteCommands("dashboard", diffGate).find(
      (c) => c.id === "nav.dashboard",
    );
    expect(diffDashboard?.available(diffGate)).toBe(true);

    const commitDashboard = filterPaletteCommands("dashboard", commitGate).find(
      (c) => c.id === "nav.dashboard",
    );
    expect(commitDashboard?.available(commitGate)).toBe(true);

    useUi.setState({
      pr: fixtureRef,
      tabs: [fixtureRef],
      activeCommit: { repoPath: "octo/purr", oid: "abc", tab: "c1" },
    });
    openCommandPalette();
    await diffDashboard?.run();
    expect(useUi.getState().activeModal).toBeNull();
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().activeCommit).toBeNull();

    // Open Purr Guide opens Help on the guide tab
    openCommandPalette();
    const guideCmd = filterPaletteCommands("guide", browseGate).find(
      (c) => c.id === "help.openGuide",
    );
    expect(guideCmd?.available(browseGate)).toBe(true);
    await guideCmd?.run();
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().helpInitialTab).toBe("guide");

    // Toggle hide reviewed files flips hideReviewed cleanly
    resetUi({ pr: fixtureRef, hideReviewed: false });
    openCommandPalette();
    const hideCmd = filterPaletteCommands("hide reviewed", diffGate).find(
      (c) => c.id === "pr.toggleHideReviewed",
    );
    expect(hideCmd?.available(diffGate)).toBe(true);
    await hideCmd?.run();
    expect(useUi.getState().hideReviewed).toBe(true);
    expect(useUi.getState().activeModal).toBeNull();
  });

  it("the switch command opens the chip menu and is listed only with two identities", async () => {
    expect(() => verifyCommandRegistry()).not.toThrow();

    queryClient.clear();
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], identityMenuOpenFor: null });

    // No acting answer yet: unlisted
    expect(
      filterPaletteCommands("> switch", diffGate).find((c) => c.id === "pr.switchIdentity"),
    ).toBeUndefined();

    // One identity (choices empty): unlisted
    queryClient.setQueryData(actingKey(fixtureRef), {
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      previousRevision: null,
      notice: null,
      choices: [],
    });
    expect(
      filterPaletteCommands("> switch", diffGate).find((c) => c.id === "pr.switchIdentity"),
    ).toBeUndefined();

    // Two identities: listed, available, and running it opens the chip menu
    queryClient.setQueryData(actingKey(fixtureRef), {
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      previousRevision: null,
      notice: null,
      choices: [{ identityKey: "u-hubot", login: "hubot" }],
    });
    const switchCmd = filterPaletteCommands("> switch", diffGate).find(
      (c) => c.id === "pr.switchIdentity",
    );
    expect(switchCmd).toBeDefined();
    expect(switchCmd?.available(diffGate)).toBe(true);
    expect(switchCmd?.chordsText()).toEqual([]);

    openCommandPalette();
    await switchCmd?.run();
    expect(useUi.getState().activeModal).toBeNull();
    expect(useUi.getState().identityMenuOpenFor).toBe(prKey(fixtureRef));

    // Pending write on this PR: still listed, unavailable with the writes-in-flight hint
    let finishWrite: (() => void) | undefined;
    const pendingMutation = queryClient.getMutationCache().build(queryClient, {
      mutationKey: ["pr", prKey(fixtureRef), "comment"],
      mutationFn: () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        }),
    });
    const run = pendingMutation.execute(undefined);
    await Promise.resolve();
    try {
      const busyCmd = filterPaletteCommands("> switch", diffGate).find(
        (c) => c.id === "pr.switchIdentity",
      );
      expect(busyCmd).toBeDefined();
      expect(busyCmd?.available(diffGate)).toBe(false);
      expect(busyCmd?.unavailableHint).toBe("Wait for this PR's writes to finish");
    } finally {
      finishWrite?.();
      await run;
      queryClient.clear();
    }
  });
});

describe("discovery hints, guide cards, and release highlights", () => {
  it("validates DiscoveryHintId and HelpTab guards", () => {
    expect(isDiscoveryHintId("commit-stepping")).toBe(true);
    expect(isDiscoveryHintId("inbox-queue")).toBe(true);
    expect(isDiscoveryHintId("rebase-carryover")).toBe(true);
    expect(isDiscoveryHintId("tab-identity")).toBe(true);
    expect(isDiscoveryHintId("unknown")).toBe(false);

    expect(isHelpTab("guide")).toBe(true);
    expect(isHelpTab("shortcuts")).toBe(true);
    expect(isHelpTab("whats-new")).toBe(true);
    expect(isHelpTab("other")).toBe(false);

    for (const card of GUIDE_CARDS) {
      expect(card.shortcutIds.length).toBeGreaterThan(0);
      for (const sid of card.shortcutIds) {
        expect(sid in SHORTCUTS).toBe(true);
      }
    }
    for (const hint of Object.values(DISCOVERY_HINTS)) {
      for (const sid of hint.shortcutIds) {
        expect(sid in SHORTCUTS).toBe(true);
      }
    }
  });

  it("gates contextual hints accurately", () => {
    expect(
      shouldShowCommitSteppingHint({ commitCount: 3, scope: "head", dismissedHints: [] }),
    ).toBe(true);
    expect(
      shouldShowCommitSteppingHint({ commitCount: 2, scope: "head", dismissedHints: [] }),
    ).toBe(false);
    expect(
      shouldShowCommitSteppingHint({ commitCount: 4, scope: "abc123", dismissedHints: [] }),
    ).toBe(false);
    expect(
      shouldShowCommitSteppingHint({
        commitCount: 4,
        scope: "head",
        dismissedHints: [],
        hasSteppedCommit: true,
      }),
    ).toBe(false);
    expect(
      shouldShowCommitSteppingHint({
        commitCount: 4,
        scope: "head",
        dismissedHints: ["commit-stepping"],
      }),
    ).toBe(false);

    expect(
      shouldShowInboxQueueHint({ inspectorTab: "convo", unresolvedCount: 3, dismissedHints: [] }),
    ).toBe(true);
    expect(
      shouldShowInboxQueueHint({ inspectorTab: "convo", unresolvedCount: 2, dismissedHints: [] }),
    ).toBe(false);
    expect(
      shouldShowInboxQueueHint({ inspectorTab: "inbox", unresolvedCount: 5, dismissedHints: [] }),
    ).toBe(false);
    expect(
      shouldShowInboxQueueHint({
        inspectorTab: "convo",
        unresolvedCount: 5,
        dismissedHints: [],
        hasOpenedInbox: true,
      }),
    ).toBe(false);
    expect(
      shouldShowInboxQueueHint({
        inspectorTab: "convo",
        unresolvedCount: 5,
        dismissedHints: ["inbox-queue"],
      }),
    ).toBe(false);

    const baseCarryOver = {
      oldTips: ["old1"],
      head: "head1",
      mode: "commits" as const,
      matched: 1,
      unmatched: 0,
      keptLines: 4,
      lostLines: 1,
      at: "2026-11-01T00:00:00Z",
    };
    expect(
      shouldShowRebaseCarryOverHint({
        scope: "head",
        summary: { carryOver: baseCarryOver, reviewed: 1 },
        dismissedHints: [],
      }),
    ).toBe(true);
    expect(
      shouldShowRebaseCarryOverHint({
        scope: "abc123",
        summary: { carryOver: baseCarryOver, reviewed: 1 },
        dismissedHints: [],
      }),
    ).toBe(false);
    expect(
      shouldShowRebaseCarryOverHint({
        scope: "head",
        summary: { carryOver: null, reviewed: 3 },
        dismissedHints: [],
      }),
    ).toBe(false);
    expect(
      shouldShowRebaseCarryOverHint({
        scope: "head",
        summary: { carryOver: { ...baseCarryOver, keptLines: 0 }, reviewed: 0 },
        dismissedHints: [],
      }),
    ).toBe(false);
    expect(
      shouldShowRebaseCarryOverHint({
        scope: "head",
        summary: { carryOver: baseCarryOver, reviewed: 1 },
        dismissedHints: ["rebase-carryover"],
      }),
    ).toBe(false);

    // showDiscoveryHints: false suppresses all contextual hints and the Guide pill
    expect(
      shouldShowCommitSteppingHint({
        commitCount: 4,
        scope: "head",
        dismissedHints: [],
        showDiscoveryHints: false,
      }),
    ).toBe(false);
    expect(
      shouldShowInboxQueueHint({
        inspectorTab: "convo",
        unresolvedCount: 5,
        dismissedHints: [],
        showDiscoveryHints: false,
      }),
    ).toBe(false);
    expect(
      shouldShowRebaseCarryOverHint({
        scope: "head",
        summary: { carryOver: baseCarryOver, reviewed: 1 },
        dismissedHints: [],
        showDiscoveryHints: false,
      }),
    ).toBe(false);
    expect(shouldShowTabIdentityHint({ hasChoices: true, dismissedHints: [] })).toBe(true);
    expect(shouldShowTabIdentityHint({ hasChoices: false, dismissedHints: [] })).toBe(false);
    expect(shouldShowTabIdentityHint({ hasChoices: true, dismissedHints: ["tab-identity"] })).toBe(
      false,
    );
    expect(
      shouldShowTabIdentityHint({
        hasChoices: true,
        dismissedHints: [],
        showDiscoveryHints: false,
      }),
    ).toBe(false);
    expect(shouldShowGuidePill(false, false)).toBe(false);
  });

  it("baseline-seeds brand-new users calmly while alerting existing users and new releases", () => {
    expect(visibleReleases().length).toBeLessThanOrEqual(MAX_VISIBLE_RELEASES);
    expect(RELEASES.length).toBeGreaterThanOrEqual(5);
    // Newest first: each release is prepended on top of the ones before it.
    expect(RELEASES[0]?.id).toBe("release-discussion-search");
    expect(RELEASES[0]?.version).toBe("0.9.0");
    expect(RELEASES[1]?.id).toBe("release-search-controls");
    expect(RELEASES[2]?.id).toBe("release-docked-search");
    expect(RELEASES[3]?.id).toBe("release-conversation-find");
    expect(RELEASES[4]?.id).toBe("release-pr-artifacts");
    expect(RELEASES[5]?.id).toBe("release-github-identities");
    expect(RELEASES[6]?.id).toBe("release-rabbit-hole");
    expect(GUIDE_CARDS.some((c) => c.id === "rabbit-hole")).toBe(true);

    // Brand-new user (`seenReleaseIds === null`, `!hasPriorGlobalState`):
    // no unseen badge, Guide pill is shown, and baseline seed captures current releases.
    expect(unseenReleases(null)).toEqual([]);
    expect(hasUnseenReleases(null)).toBe(false);
    expect(shouldShowGuidePill(false)).toBe(true);
    const brandNewSeed = resolveInitialSeenReleaseIds({
      seenReleaseIds: null,
      hasPriorGlobalState: false,
    });
    expect(brandNewSeed).toEqual(RELEASES.map((r) => r.id));
    expect(hasUnseenReleases(brandNewSeed)).toBe(false);

    // Later upgrade adds a new release ID on top of the baseline-seeded array -> dot appears!
    const futureReleases: ReleaseHighlight[] = [
      {
        id: "release-future-next",
        version: "0.3.0",
        date: "Dec 2026",
        title: "Future feature",
        description: "New capability",
        shortcutIds: ["global.commands"],
      },
      ...RELEASES,
    ];
    expect(unseenReleases(brandNewSeed, futureReleases).map((r) => r.id)).toEqual([
      "release-future-next",
    ]);
    expect(hasUnseenReleases(brandNewSeed, futureReleases)).toBe(true);

    // Existing user upgrading before seenReleaseIds existed (`hasPriorGlobalState: true`):
    const existingSeed = resolveInitialSeenReleaseIds({
      seenReleaseIds: null,
      hasPriorGlobalState: true,
    });
    expect(existingSeed).toEqual([]);
    expect(hasUnseenReleases(existingSeed)).toBe(true);
    // Only the visible (newest) releases are ever announced.
    expect(unseenReleases(existingSeed).map((r) => r.id)).toEqual(
      visibleReleases().map((r) => r.id),
    );

    const marked = mergeSeenReleaseIds(existingSeed);
    expect(hasUnseenReleases(marked)).toBe(false);
    expect(shouldShowGuidePill(true)).toBe(false);
  });
});

describe("durable uiState & store discovery wiring", () => {
  beforeEach(() => resetUi());
  afterEach(() => resetUiState());

  it("validates discovery fields in uiState.readGlobal()", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              global: {
                showKeybar: false,
                showDiscoveryHints: false,
                dismissedHints: ["commit-stepping", "invalid-hint", "commit-stepping"],
                guideSeen: true,
                seenReleaseIds: ["r1", "", 42, "r1"],
              },
              prs: {},
            }),
          ),
        ),
      ),
    );
    try {
      await loadUiState();
      expect(readGlobal()).toMatchObject({
        showKeybar: false,
        showDiscoveryHints: false,
        dismissedHints: ["commit-stepping"],
        guideSeen: true,
        seenReleaseIds: ["r1"],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("manages discovery store state, modals, and persistence helpers", () => {
    expect(useUi.getState().showKeybar).toBe(true);
    setShowKeybar(false);
    expect(useUi.getState().showKeybar).toBe(false);
    expect(readGlobal().showKeybar).toBe(false);

    expect(useUi.getState().showDiscoveryHints).toBe(true);
    setShowDiscoveryHints(false);
    expect(useUi.getState().showDiscoveryHints).toBe(false);
    expect(readGlobal().showDiscoveryHints).toBe(false);

    dismissDiscoveryHint("inbox-queue");
    dismissDiscoveryHint("inbox-queue");
    expect(useUi.getState().dismissedHints).toEqual(["inbox-queue"]);
    expect(readGlobal().dismissedHints).toEqual(["inbox-queue"]);

    resetDiscoveryHints();
    expect(useUi.getState().dismissedHints).toEqual([]);
    expect(readGlobal().dismissedHints).toEqual([]);

    bootstrapDiscoveryState();
    expect(useUi.getState().seenReleaseIds).toEqual(RELEASES.map((r) => r.id));
    expect(useUi.getState().guideSeen).toBe(false);

    markGuideSeen();
    expect(useUi.getState().guideSeen).toBe(true);

    useUi.setState({ seenReleaseIds: [] });
    markReleasesSeen();
    expect(useUi.getState().seenReleaseIds).toEqual(RELEASES.map((r) => r.id));

    openCommandPalette();
    expect(useUi.getState().activeModal).toBe("selector");
    expect(useUi.getState().selectorInitialQuery).toBe("> ");

    openExclusiveModal("selector");
    expect(useUi.getState().selectorInitialQuery).toBe("");

    openHelpTab("whats-new");
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().helpInitialTab).toBe("whats-new");

    closeActiveModal();
    expect(useUi.getState().activeModal).toBeNull();
    expect(useUi.getState().helpInitialTab).toBeNull();
    expect(useUi.getState().selectorInitialQuery).toBe("");
    expect(useUi.getState().selectorCommandMode).toBe(false);

    const gate = buildShortcutGateSnapshot(useUi.getState(), {
      prReady: true,
      signedOut: false,
      activeModalOverride: null,
    });
    expect(gate.activeModal).toBeNull();
    expect(gate.prReady).toBe(true);
    expect(gate.signedOut).toBe(false);
    expect(gate.inCommitTab).toBe(false);

    useUi.setState({
      activeCommit: { repoPath: "octo/purr", oid: "abc", tab: "c1" },
      commitBlobPanelId: "blob-1",
      commitActiveSurface: "blob",
      activeModal: "selector",
    });
    const commitBlobGate = buildShortcutGateSnapshot(useUi.getState(), {
      prReady: false,
      signedOut: false,
    });
    expect(commitBlobGate.activeModal).toBe("selector");
    expect(commitBlobGate.inCommitTab).toBe(true);
    expect(commitBlobGate.activePanelKind).toBe("blob");
  });
});
