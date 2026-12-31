import { stopNow } from "./shownStop.ts";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useContext,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import type { AuthPayload, HistoryPolicy, LaunchPayload, SessionPayload } from "@purr/api-types";
import { LucideProvider } from "lucide-react";
import { css } from "styled-system/css";
import { Button, Text } from "@/ui";

import {
  cycleContext,
  ensureRangeView,
  expandAncestors,
  leaveDroppedCommitScope,
  moveCommit,
  moveFile,
  openPr,
  pruneScopeMemory,
  switchScope,
  putAwayComposer,
  toggleFolderView,
  toggleReviewed,
  toggleCurrentHunkReviewed,
  toggleFocusedHunkSymbol,
  toggleView,
  undoLastReview,
} from "./actions.ts";
import {
  ApiError,
  isCloneBusyError,
  isNetworkError,
  isOfflineError,
  isOwnershipError,
  isTransientError,
  DiscardedResponseError,
  isSnapshotChangedError,
} from "./api.ts";
import { queryClient } from "./queryClient.ts";
import {
  SNAPSHOT_CHANGED_NOTICE,
  SnapshotRefreshButton,
} from "./components/SnapshotChangedNotice.tsx";
import { JumpBar } from "./components/JumpBar.tsx";
import { KrakenLoadingLine, KrakenSplash } from "./components/KrakenLoader.tsx";
import { OpenTabRevisionsProvider, PrRevisionProvider } from "./components/PrRevisionProvider.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { MergeOperationsWithoutSession } from "./components/MergeBox.tsx";
import { ReviewBar } from "./components/ReviewBar.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { Toolbar } from "./components/Toolbar.tsx";
import { Help } from "./components/Help.tsx";
import { ImageLightbox } from "./components/ImageLightbox.tsx";
import { Keybar } from "./components/Keybar.tsx";
import { Landing } from "./components/Landing.tsx";
import { backToPlace, hasKeptPlace } from "./walk.ts";
import { GuideBar } from "./components/walk/GuideBar.tsx";
import { PrDock } from "./components/PrDock.tsx";
import { PrSelector } from "./components/PrSelector.tsx";
import { SessionTelemetry } from "./components/SessionTelemetry.tsx";
import { BottomDock } from "./components/BottomDock.tsx";
import { SettingsModal } from "./components/SettingsModal.tsx";
import { UsageNoticeDialog } from "./components/UsageNoticeDialog.tsx";
import {
  IdentityConfirmBanner,
  IdentityConfirmDialog,
} from "./components/IdentityConfirmNotice.tsx";
import {
  identityBannerActionsClass,
  identityBannerClass,
} from "./components/identityNoticeStyles.ts";
import { ActivePrActingContext } from "./queries/acting.ts";
import {
  servedByAnotherIdentity,
  useSignedOutRequirement,
  useSignInAuth,
  useSignInScreen,
} from "./queries/auth.ts";
import { onAccountRevisionChange } from "./lib/hostRevisions.ts";
import { useHostRevision } from "./queries/account.ts";
import { AccountsContext } from "./queries/hosts.ts";
import { IdentityWriteQuestion } from "./components/IdentityWriteQuestion.tsx";
import { OpenAsChoices, offersOpenAs, TabIdentityNotice } from "./components/TabIdentityNotice.tsx";
import {
  isResponseRefusal,
  patHintOf,
  ResponseRefusalText,
} from "./components/ResponseRefusal.tsx";
import { SignIn } from "./components/SignIn.tsx";
import { BusyAnnouncer } from "./components/Spinner.tsx";
import { CommitViewer } from "./components/CommitViewer.tsx";

const LazyRabbitHolePeek = lazy(() =>
  import("./components/RabbitHole.tsx").then((m) => ({ default: m.RabbitHolePeek })),
);
// Static, not lazy: as its own chunk the tour splits the modules it shares with App (actions and
// more) into separate chunks, which every tab then loads at a higher heap cost than its own code.
import { DemoTour } from "./components/DemoTour.tsx";
import { SameEditOffer } from "./components/SameEditOffer.tsx";
import { WalkNotice } from "./components/walk/WalkNotice.tsx";
import { WalkProvider } from "./components/walk/WalkProvider.tsx";
import { Toast } from "./components/Toast.tsx";
import { buildHash, isLegacyPrParam, parseHash, type HashLocation } from "./lib/hash.ts";
import { filesInScope, flatFileOrder, visibleFiles } from "./lib/files.ts";
import { activePanelStopRef } from "./lib/panels.ts";
import { filesUnderDir, underDir } from "./lib/folderView.ts";
import { usePurrEvents } from "./lib/events.ts";
import { markPrefetchedRangeScope } from "./lib/reviewDemand.ts";
import { usePaneResize, type UsePaneResizeResult } from "./lib/usePaneResize.ts";
import { isTypingTarget } from "./lib/keyTarget.ts";
import { activeFindPanelId } from "./lib/findSources.ts";
import {
  COMMAND_HANDLERS,
  runFindOpen,
  runLineComment,
  runLineNote,
} from "./lib/commandPalette.ts";
import { AiReadyContext, useAiProvider } from "./queries/ai.ts";
import { useSelectionOccurrences } from "./lib/selectionOccurrences.ts";
import { goBack, goForward, navigateUnreviewed } from "./reviewNavigation.ts";
import { isFetchedScope, rangeViewOf, sinceScopeOf } from "./lib/scope.ts";
import { findController } from "./lib/findController.ts";
import {
  canRunShortcutScope,
  hasBlockingOverlay,
  matchesShortcut,
  resolveFindCommand,
  resolveReviewNavCommand,
  useDocumentShortcuts,
  type ShortcutId,
} from "./lib/shortcuts.ts";
import { toggleChangedSymbolsMenu } from "./components/ChangedSymbolsMenu.tsx";
import {
  cachedSession,
  closeTab as closeTabCache,
  prKey,
  LAUNCH_TIMEOUT_MS,
  useLaunch,
  useClone,
  useReview,
  handleAccountRevisionChange,
  useSession,
} from "./queries.ts";
import { persistGlobal, readGlobal } from "./lib/uiState.ts";
import {
  bootstrapDiscoveryState,
  buildShortcutGateSnapshot,
  closeActiveModal,
  closePanelById,
  closeRabbitHole,
  dialogOpen,
  dropTab,
  effectiveRabbitHolePlacement,
  onTabClose,
  openCommandPalette,
  openExclusiveModal,
  setActivePanelLocation,
  setActivePanelPath,
  setInspectorTab,
  setView,
  adoptPrDetails,
  showLanding,
  toast,
  toggleBlameGutter,
  toggleCommentsCollapsed,
  toggleConversation,
  toggleExclusiveModal,
  toggleInbox,
  toggleSessionsMenu,
  toggleSidebar,
  useUi,
  type LaunchTarget,
  type UiState,
  closeSearch,
  dockOccupant,
  openSearch,
} from "./store.ts";
import { hashPrText, resolvePr } from "./queries/resolve.ts";
import { useTourFollow } from "./tourChange.ts";

import { hasDetails, prLabel, prMention, type PrTab } from "./lib/prRef.ts";
/**
 * A hash change within the open PR (a link to another of its files, back or
 * forward): its scope and view, then its file or folder when the PR shows it,
 * by the same rule the boot pick follows. Before the tab has booted, the boot
 * pick reads this same hash.
 */
const followWithinPr = (next: ReturnType<typeof parseHash>): void => {
  const state = useUi.getState();
  const scope = next.commit ?? "head";
  if (scope !== state.scope) switchScope(scope);
  if (next.view && next.view !== state.view) setView(next.view);
  const session = state.pr ? cachedSession(queryClient, state.pr) : undefined;
  if (!state.booted || !session) return;
  const { valid, validDir } = placesIn(session, useUi.getState());
  const dir = validDir(next.dir);
  const path = valid(next.file);
  if (dir !== null) {
    const within = path !== null && underDir(path, dir) ? path : null;
    if (within !== null || dir !== state.dir) setActivePanelLocation(within ?? state.path, dir);
  } else if (path !== null && (path !== state.path || state.dir !== null)) {
    setActivePanelPath(path);
  } else {
    return;
  }
  const landed = useUi.getState().path;
  if (landed) expandAncestors(landed);
};

/**
 * Opens a PR a link named, with the link's scope. `openPr` stashes the tab being
 * left (see `stashActive`), which is what keeps ITS place; this scope goes to the
 * tab being OPENED — through `switchScope` like every other scope change. A
 * just-opened tab isn't booted, so this only sets the scope and leaves the file
 * pick to `useFileBoot` (which honours the same hash's `file=`/`dir=`) — and
 * there is nothing to record for the newly-opened tab's previous scope, which it
 * never had.
 */
const openLinkedPr = (ref: PrTab, link: HashLocation): void => {
  openPr(ref);
  if (link.view) setView(link.view);
  // A LEGACY `commit=overview` link names the head scope and the Conversation pane: it
  // outranks the tab's saved scope like any other `commit=`.
  const scope = link.commit ?? (link.conversation ? "head" : null);
  if (scope !== null) switchScope(scope);
  if (link.conversation) useUi.setState({ conversationOpen: true });
};

/**
 * Routes to the PR the location hash asks for: the one owner of that question, at boot and on
 * every navigation. Within the open PR it follows the hash's file, folder, scope and view
 * (`followWithinPr`); any other PR opens at once, by its tab or else by the link's locator alone
 * (the tab loads like any whose session builds, and takes the PR's details from it).
 *
 * A legacy `owner/repo/number` link is the one thing only the server can name. At boot it is
 * read behind the splash, as the launch is: the route is unsettled until it answers, and
 * the reader has nothing to act on meanwhile. Later it is read with the screen left as it is,
 * and its answer applies only while the location still holds the link as asked: a navigation
 * meanwhile rewrites the location (`useHashSync`), or fires a newer route, and drops it. One that
 * leaves the location alone (Settings, a commit opened on its own) does not; that window is a
 * localhost read of milliseconds, right after the reader changed the URL themselves.
 *
 * The answer replaces the link's history entry with the PR's locator, in place, so Back leaves
 * the PR, and routes it as any locator link, its file and view included. A failed read says why
 * and changes nothing else; at boot the landing replaces the link's entry.
 *
 * The returned controller owns a legacy read: aborting it (a newer route, or the route's owner
 * unmounting) drops the answer, leaving `pendingLink` for the next owner to route. The reading
 * itself runs on, filling the shared query cache.
 */
const routeToHash = (): AbortController | null => {
  const asked = location.hash;
  const next = parseHash(asked);
  // A boot link still being read is the route until a newer one replaces it.
  const bootPending = useUi.getState().pendingLink !== null;
  if (next.pr === null || !isLegacyPrParam(next.pr)) {
    if (bootPending) useUi.setState({ pendingLink: null });
    routeToPr(next.pr === null ? null : { locator: next.pr }, next);
    return null;
  }
  if (bootPending) useUi.setState({ pendingLink: asked });
  const reading = new AbortController();
  const { signal } = reading;
  const settle = (): void => {
    reading.abort();
    if (useUi.getState().pendingLink === asked) useUi.setState({ pendingLink: null });
  };
  // A boot link that opens nothing leaves no entry to come Back to: the landing takes its place.
  const refuse = (reason: string): void => {
    if (bootPending) history.replaceState(null, "", " ");
    settle();
    toast(`Could not open the link: ${reason}`);
  };
  void resolvePr(hashPrText(next.pr)).then(
    (result) => {
      if (signal.aborted || location.hash !== asked) return;
      if (!result.ref) {
        refuse(result.reason);
        return;
      }
      settle();
      const canonical = new URLSearchParams(asked.slice(1));
      canonical.set("pr", result.ref.locator);
      history.replaceState(null, "", `#${canonical.toString()}`);
      routeToPr(result.ref, next);
    },
    (error: unknown) => {
      if (signal.aborted || location.hash !== asked) return;
      refuse(error instanceof Error ? error.message : String(error));
    },
  );
  return reading;
};

/**
 * Shows the PR a link names (`ref`, null for the landing): within the open PR, the link's place
 * in it; any other PR, its tab (by the details already known, if any).
 */
const routeToPr = (ref: PrTab | null, link: HashLocation): void => {
  if (ref !== null && hasDetails(ref)) adoptPrDetails(ref);
  const { pr, tabs } = useUi.getState();
  if ((ref?.locator ?? null) === (pr?.locator ?? null)) followWithinPr(link);
  else if (ref === null) showLanding();
  else openLinkedPr(tabs.find((tab) => tab.locator === ref.locator) ?? ref, link);
};

/**
 * Routes on user navigation: browser back/forward and manual `#pr=` edits fire `hashchange`
 * (pushState/replaceState never do). A boot link the server must read routes the same way, once,
 * on mount. Each route replaces the reading before it, and unmounting ends the one in flight.
 */
const useHashRoute = (): void => {
  useEffect(() => {
    let reading: AbortController | null = null;
    const route = (): void => {
      reading?.abort();
      reading = routeToHash();
    };
    if (useUi.getState().pendingLink !== null) route();
    window.addEventListener("hashchange", route);
    return () => {
      window.removeEventListener("hashchange", route);
      reading?.abort();
    };
  }, []);
};

/**
 * The one session failure that fixes itself: `clone_busy` means the repo's
 * history download is in its final fetch and holds the clone, so nothing was
 * attempted and the very same build works once that fetch ends. Poll the clone
 * route (which is cheap, in-memory, and answers while the fetch runs) and retry
 * the build ONCE per PR when it reports the finisher done.
 *
 * Once, not "until it works": a second `clone_busy` means something else has the
 * lane, and the view below already offers Try again. The retry set is keyed per
 * PR, so a different tab hitting the same download still gets its own.
 */
export const useCloneBusyRetry = (): void => {
  const pr = useUi((state) => state.pr);
  const session = useSession();
  const busy = session.data === undefined && isCloneBusyError(session.error);
  // A tab known by its locator alone learns its repo, and whose it is, from the refusal itself.
  const refused = session.error instanceof ApiError ? session.error.payload : {};
  const busyRepo = typeof refused.repo === "string" ? refused.repo : null;
  const busyHost = typeof refused.host === "string" ? refused.host : undefined;
  const clone = useClone(pr?.host ?? busyHost, pr?.repoPath ?? busyRepo, busy);
  const done =
    clone.data !== undefined && !(clone.data.state === "deepening" && clone.data.finishing);
  const retried = useRef(new Set<string>());
  useEffect(() => {
    if (!busy || !pr || !done) return;
    const key = pr.locator;
    if (retried.current.has(key)) return;
    retried.current.add(key);
    void session.refetch();
    // `session` is deliberately not a dependency — its identity changes on every
    // render, and the retry-once set (not the dependency list) is what makes
    // this fire exactly once. Same shape as `useSessionErrorEscape` below.
  }, [busy, done, pr]);
};

/**
 * The escape hatch for a PR that genuinely CANNOT be opened — a bad `#pr=` edit,
 * a deleted PR, a ref gh rejects: once the session query errors with nothing
 * cached, fall back to the landing with a toast instead of a dead screen. The
 * hash is replaced, not pushed — bouncing off a broken PR is not a navigation.
 *
 * A TRANSIENT failure is explicitly excluded, and that exclusion is the whole
 * reason this hook is careful. Relaunching purr while GitHub (or purr's own
 * server) is unreachable used to close the active restored tab, which activated
 * its neighbour, whose session failed for the same reason, which closed that
 * too — cascading through the entire restored strip until `tabs` was empty. The
 * store's persistence subscription then wrote that empty strip to durable
 * storage, so the saved session was destroyed: reconnecting and relaunching gave
 * you the landing and nothing else. Being offline must never be read as a verdict
 * on a PR. The tab stays, and renders a retry (see `PrUnavailable` below).
 *
 * Belt and braces on top of that, and INDEPENDENT of the classification: at most
 * ONE tab is closed per pass. Closing a tab activates its neighbour, so if that
 * neighbour's session fails too, the failure is systemic wearing a per-PR
 * disguise — no classification is ever going to be perfect, and the cost of
 * getting it wrong is the whole strip. The rest stay as retryable tabs, and the
 * latch reopens as soon as any session succeeds, so a genuinely bad deep link
 * later in the session still bounces.
 *
 * A ref is also only ever escaped once, so a reopen that fails again cannot loop.
 */
export const useSessionErrorEscape = (): void => {
  const pr = useUi((state) => state.pr);
  const session = useSession();
  const failed = pr !== null && session.isError && session.data === undefined;
  // A PR another window owns (or one this server is letting go) is not a
  // verdict on the PR either: the tab stays and names why.
  const transient =
    isTransientError(session.error) ||
    isOwnershipError(session.error) ||
    session.error instanceof DiscardedResponseError ||
    isSnapshotChangedError(session.error) ||
    (session.error instanceof ApiError &&
      (session.error.status === 401 ||
        session.error.code === "signed-out" ||
        session.error.code === "account-changed" ||
        session.error.code === "account-unverified" ||
        session.error.code === "snapshot-changed" ||
        session.error.code === "sso-required" ||
        session.error.code === "org-restricted" ||
        session.error.code === "not-found-or-inaccessible" ||
        session.error.code === "forbidden" ||
        session.error.code === "local-copy-gone" ||
        // The tab's pinned identity is signed out (its keychain refused, say):
        // the tab stays on it and offers Try again or another identity.
        session.error.code === "identity-signed-out")) ||
    (typeof session.error === "object" &&
      session.error !== null &&
      (("code" in session.error &&
        ((session.error as { code?: unknown }).code === "signed-out" ||
          (session.error as { code?: unknown }).code === "account-changed" ||
          (session.error as { code?: unknown }).code === "account-unverified" ||
          (session.error as { code?: unknown }).code === "snapshot-changed")) ||
        ("status" in session.error && (session.error as { status?: unknown }).status === 401)));
  const message = session.error?.message ?? "unknown error";
  const escaped = useRef(new Set<string>());
  const closedInPass = useRef(false);
  // Any session that loads means the app is functional again, which ends the pass.
  const recovered = session.data !== undefined;
  useEffect(() => {
    if (recovered) closedInPass.current = false;
  }, [recovered]);
  useEffect(() => {
    if (!failed || !pr || transient) return;
    const key = pr.locator;
    // Closed since this render (followed elsewhere): nothing is left to escape.
    if (!useUi.getState().tabs.some((tab) => tab.locator === key)) return;
    if (escaped.current.has(key)) return;
    if (closedInPass.current) return;
    escaped.current.add(key);
    closedInPass.current = true;
    toast(`Could not open ${prMention(pr)}: ${message}`);
    history.replaceState(null, "", " ");
    dropTab(pr);
  }, [failed, transient, pr, message]);
};

/**
 * Whether an answer leaves open what the window shows: what purr was started on, or, with nothing
 * to open, whether to ask for a sign-in, which no server says before it has started.
 */
const isUndecided = ({ launch, hosts }: LaunchPayload): boolean =>
  launch.kind === "pending" ||
  (launch.kind !== "open" && hosts.every(({ state }) => state.phase === "loading"));

/** What the route takes of the launch. */
const routeOf = (answer: LaunchPayload) => ({
  launch: answer.launch,
  undecided: isUndecided(answer),
});

const historyPolicyOf = ({ historyPolicy }: LaunchPayload): HistoryPolicy => historyPolicy;

/** Whether the keyboard is in a field with text in it. There is nothing to lose in an empty one. */
const isTyping = (): boolean => {
  const field = document.activeElement;
  return (
    (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
    isTypingTarget(field) &&
    field.value !== ""
  );
};

/**
 * Leaving a field, or emptying it, is told by the click, the key or the edit that did it, after the
 * page has answered that: `focusout` comes as a row is pressed, before the click that opens it.
 */
const onFieldLeft = (tell: () => void): (() => void) => {
  const events = ["click", "keyup", "input"] as const;
  for (const event of events) document.addEventListener(event, tell);
  return () => {
    for (const event of events) document.removeEventListener(event, tell);
  };
};
const neverTold = (): (() => void) => () => {};

/**
 * Resolves the top-level route when the URL carries no `pr`: the server says what purr was started
 * on (`LaunchPayload.launch`), at once or as it learns it, and `launchTarget` what has become of
 * that, so that navigating back to the landing later never re-opens it. Returns true once the route
 * is settled (a PR is open, or the landing should show).
 *
 * Settled is not done with the launch: while a sign-in is waited for, or a server that could not
 * start, the window is shown and the launch still opens once it can, unless the reader has gone
 * somewhere else by then. It waits for a dialog they have open, and for a field they are typing in.
 *
 * A RESTORED active tab (see `restoredActiveTab`) does not settle this: `purr
 * <pr>` naming a PR on the command line is a fresh, explicit instruction and
 * outranks where the last session left off, so that PR still becomes active — with every other
 * restored tab left open beside it. An explicit `#pr=` in the URL is different: that IS the user's
 * destination, and it settles the route outright, whatever purr was started on.
 */
const usePrRoute = (): boolean => {
  const pr = useUi((state) => state.pr);
  const target = useUi((state) => state.launchTarget);
  // A boot link the server is reading (`routeToHash`) is the route's one owner while it is: the
  // hash keeps naming the link (its `commit=` included) until the PR it names opens.
  const linkPending = useUi((state) => state.pendingLink !== null);
  const { data, error } = useLaunch(routeOf);
  const launch = data?.launch;
  // An answer refused, of a purr that is gone, is none yet: the event stream has it asked again.
  const failed = error !== null && !(error instanceof DiscardedResponseError);
  const waiting = data === undefined ? !failed : data.undecided;

  // Once settled, the route stays settled: a later link, or a launch looked up again, is waited for
  // with the view in place. A launch on another PR waits for that PR to be the one shown, keeping
  // the splash until then: settling sooner would mount the landing or the sign-in screen (no PR
  // yet) for a commit, and a launch can open a local change, which needs no account.
  const [wasSettled, setWasSettled] = useState(false);
  const settled =
    wasSettled ||
    (!linkPending &&
      (target !== "wanted" ||
        (!waiting && (launch?.kind !== "open" || launch.ref.locator === pr?.locator))));
  if (settled !== wasSettled) setWasSettled(settled);

  const dialog = useUi((state) => state.launchTarget !== "done" && dialogOpen(state));
  const typing = useSyncExternalStore(target === "done" ? neverTold : onFieldLeft, isTyping);
  // Behind the splash there is no dialog on screen, whatever the keyboard asked for.
  const busy = (settled || pr !== null) && (dialog || typing);

  const noAnswerSaid = useRef(false);
  const sayNoAnswer = useCallback((): void => {
    // Said out loud, because silently ignoring the launch argument would otherwise look
    // like purr had forgotten it. Whatever was restored stands.
    if (!noAnswerSaid.current) {
      toast("Could not ask purr which PR it opened — showing your saved tabs.");
    }
    noAnswerSaid.current = true;
  }, []);

  // The splash waits no longer than this, however far the server is. Once the window is shown
  // there is no hurry.
  useEffect(() => {
    if (!waiting || settled || target !== "wanted") return undefined;
    const timer = setTimeout(() => {
      useUi.setState({ launchTarget: "late" });
      sayNoAnswer();
    }, LAUNCH_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [waiting, settled, target, sayNoAnswer]);

  useEffect(() => {
    // As it is now: Strict Mode runs this twice for one render.
    const { launchTarget: current } = useUi.getState();
    if (current === "done" || waiting) return;
    const become = (launchTarget: LaunchTarget): void => useUi.setState({ launchTarget });
    if (launch === undefined) {
      become("late");
      sayNoAnswer();
    } else if (launch.kind === "sign-in") {
      // Once an account can act, the same launch goes on to open its PR.
      become("wanted");
    } else if (launch.kind === "host-failed") {
      // Tried again, the server may still open it.
      become("wanted");
      sayNoAnswer();
    } else if (current === "late") {
      become("done");
    } else if (launch.kind === "open") {
      if (!busy) openPr(launch.ref);
    } else {
      become("done");
      if (launch.kind === "failed") toast(`Could not open ${launch.target}: ${launch.message}`);
      // `none`, and `add-server`, which no launch comes to yet: there is nothing to open.
    }
  }, [launch, waiting, busy, sayNoAnswer]);
  // Publishing it to the store is what actually gates the PR-scoped queries
  // (`useRoutedPr` in queries.ts). A restored tab is provisional until it is
  // known what purr was started on, and until then its session — a synchronous
  // git clone on the server, for a repo `purr <pr>` may be about to override —
  // must not be requested.
  useEffect(() => {
    if (settled) useUi.setState({ routeSettled: true });
  }, [settled]);
  // While it isn't known yet, nothing renders — so neither the landing nor a
  // restored tab flashes before the fast path gets its say.
  //
  // Deliberately NOT `|| pr !== null`: that reported a restored tab as settled
  // immediately, which is exactly the premature-session bug above.
  return settled;
};

/**
 * Keeps the active scope's range view loaded: a shift-click selection, a
 * `commit=a..b` deep link, a stash-restored tab, and a session refetch (which
 * drops the client-merged `ranges`) all funnel through here — whenever the
 * current scope is a range the cached session doesn't have, fetch it.
 * `ensureRangeView` itself dedupes in-flight fetches and falls back to the
 * head scope when the range no longer names PR commits.
 */
const useRangeScope = (): void => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const session = useSession().data;
  // The since scope is also PREFETCHED, whether or not it's selected: the rail
  // entry shows that scope's churn and file counts, and both live in its view.
  // One extra `/range` call per session, and it re-runs after a refresh drops
  // the cached views (same trigger as the active scope's own fetch).
  const since = sinceScopeOf(session);
  useEffect(() => {
    if (!pr || !session) return;
    ensureRangeView(pr, scope);
    markPrefetchedRangeScope(pr, since);
    if (since !== null) ensureRangeView(pr, since);
  }, [pr, scope, session, since]);
};

/**
 * Honors a LEGACY overview-scope deep link (`commit=overview`, from when the
 * Conversation was a scope): `parseHash` already reads it as the head scope, so
 * all that is left is opening the pane the link was really asking for. Once, on
 * mount — a later toggle must stick.
 */
const useLegacyConversationLink = (): void => {
  useEffect(() => {
    if (parseHash(location.hash).conversation) useUi.setState({ conversationOpen: true });
  }, []);
};

/**
 * Puts the keyboard in the Conversation pane when an explicit gesture opens it,
 * so it can be scrolled without reaching for the mouse. Closing needs no
 * counterpart: the focused column unmounts, which returns focus to the document
 * — where every global binding lives anyway.
 *
 * Keyed on `conversationFocusNonce` rather than on `conversationOpen`: that flag
 * is the ACTIVE TAB's, so switching to a PR whose pane is open would otherwise
 * read as an open and yank focus out of the diff the user was reading.
 */
const useConversationFocus = (paneRef: RefObject<HTMLElement | null>): void => {
  const nonce = useUi((state) => state.conversationFocusNonce);
  useEffect(() => {
    // Zero is the initial value, not a gesture — a pane that boots open (the
    // default) must not take the keyboard from the diff.
    if (nonce > 0) paneRef.current?.focus();
  }, [nonce, paneRef]);
};

/**
 * The files a PR tab can show (its scope, filter and sort), and which of a
 * requested file or folder is one of them. The one rule both the boot pick and
 * an in-place hash change follow.
 */
const placesIn = (
  session: SessionPayload,
  {
    scope,
    filter,
    hideReviewed,
    fileSort,
    fileSortDirection,
    groupByDirectory,
  }: Pick<
    UiState,
    "scope" | "filter" | "hideReviewed" | "fileSort" | "fileSortDirection" | "groupByDirectory"
  >,
) => {
  const files = flatFileOrder(
    visibleFiles(filesInScope(session, scope), filter, hideReviewed, fileSort, fileSortDirection),
    groupByDirectory,
  );
  return {
    files,
    valid: (candidate: string | null): string | null =>
      candidate !== null && files.some((file) => file.path === candidate) ? candidate : null,
    validDir: (candidate: string | null): string | null =>
      candidate !== null && (candidate === "" || filesUnderDir(files, candidate).length > 0)
        ? candidate
        : null,
  };
};

/**
 * Picks the file to open once the session has loaded, honoring the URL hash,
 * then the PR's restored file/folder (a reopened PR — or a relaunched purr —
 * keeps its place; see `snapshotForNewTab`), then the first unreviewed file.
 */
const useFileBoot = (): void => {
  const session = useSession().data;
  const review = useReview();
  // The review query settling (data OR error) is enough to boot — a GitHub
  // failure must not leave the app stuck before its first file pick.
  const reviewSettled = review.data !== undefined || review.isError;
  const booted = useUi((state) => state.booted);
  useEffect(() => {
    if (booted || !session || !reviewSettled) return;
    // Scope memory restored from the durable store was recorded against a
    // session that may since have been force-pushed, and the restore itself can
    // only check panel ids (nothing had loaded yet). This is the first moment a
    // real commit list exists to check it against.
    pruneScopeMemory(session);
    // A restored or linked commit scope may name a commit a force-push dropped;
    // leave it before the scope is read below, so the restored file still boots.
    leaveDroppedCommitScope(session);
    const {
      scope,
      filter,
      hideReviewed,
      fileSort,
      fileSortDirection,
      groupByDirectory,
      path: restored,
      dir: restoredDir,
      panels,
    } = useUi.getState();
    const restoredStop = activePanelStopRef(panels);
    // A fetched-scope deep link (`commit=a..b`, `commit=since:abc`) boots once
    // its view has loaded (`useRangeScope`
    // fetches it; the merge re-fires this effect), so the hash's `file=` and
    // `dir=` resolve against the range's real file list instead of an empty one.
    if (isFetchedScope(scope) && rangeViewOf(session, scope) === undefined) return;
    const { file: requested, dir: requestedDir } = parseHash(location.hash);
    const { files, valid, validDir } = placesIn(session, {
      scope,
      filter,
      hideReviewed,
      fileSort,
      fileSortDirection,
      groupByDirectory,
    });
    // Folder view: the hash's `dir=` wins; a hash with only `file=` (an old
    // link, or a plain single-file link) means single-file view; a hash with
    // neither falls back to the restored panel layout's own folder view.
    const dir = validDir(requestedDir) ?? (requested !== null ? null : validDir(restoredDir));
    if (dir !== null) {
      const inDir = filesUnderDir(files, dir);
      const within = (candidate: string | null): string | null =>
        candidate !== null && underDir(candidate, dir) ? candidate : null;
      const path =
        within(valid(requested)) ??
        within(valid(restored)) ??
        inDir.find((file) => !file.reviewed)?.path ??
        inDir[0]?.path ??
        null;
      // The hash has no word for a stop: its page is all files there.
      const stop = dir === "" && restoredDir === "" ? restoredStop : undefined;
      const at = stopNow({ scope, path, stop });
      setActivePanelLocation(path, stop === undefined || at !== undefined ? dir : null, at);
      useUi.setState({ booted: true });
      if (path) expandAncestors(path);
      return;
    }
    const path =
      valid(requested) ??
      valid(restored) ??
      files.find((file) => !file.reviewed)?.path ??
      files[0]?.path ??
      null;
    setActivePanelPath(path);
    useUi.setState({ booted: true });
    if (path) expandAncestors(path);
  }, [booted, session, reviewSettled]);
};

/**
 * Leaves a commit scope the session no longer has once the view is booted:
 * a re-read session that dropped it, or a background tab (which keeps its
 * scope and `booted`) activated after a force-push. Before paint, so the
 * empty scope never shows.
 */
const useDroppedScopeExit = (): void => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const booted = useUi((state) => state.booted);
  useLayoutEffect(() => {
    if (booted && session) leaveDroppedCommitScope(session);
  }, [booted, session, scope]);
};

/** Keeps the location hash in step, so a view can be bookmarked or shared. */
const useHashSync = (settled: boolean): void => {
  const pr = useUi((state) => state.pr);
  const booted = useUi((state) => state.booted);
  const path = useUi((state) => state.path);
  const dir = useUi((state) => state.dir);
  const scope = useUi((state) => state.scope);
  const view = useUi((state) => state.view);
  useEffect(() => {
    // Within a PR, wait for the initial file pick so the hash isn't clobbered.
    if (!settled || (pr !== null && !booted)) return;
    const hash = buildHash(pr, pr ? path : null, pr ? scope : "head", view, pr ? dir : null);
    if (hash === location.hash.slice(1)) return;
    const url = hash ? `#${hash}` : " ";
    // A PR-level change is a navigation — a new history entry, so browser
    // back/forward moves between PRs and the landing. Within one PR the hash
    // just tracks state in place.
    if (parseHash(location.hash).pr === (pr?.locator ?? null)) history.replaceState(null, "", url);
    else history.pushState(null, "", url);
  }, [settled, pr, booted, path, dir, scope, view]);
};

const PR_OR_COMMIT_SHORTCUT_ACTIONS: ReadonlyArray<
  readonly [ShortcutId, () => void | Promise<void>]
> = [
  ["pr.toggleView", toggleView],
  ["pr.search", () => openSearch()],
  ["pr.focusFileFilter", () => document.getElementById("file-filter")?.focus()],
  ["pr.nextFile", () => moveFile(1)],
  ["pr.prevFile", () => moveFile(-1)],
];

const PR_SHORTCUT_ACTIONS: ReadonlyArray<readonly [ShortcutId, () => void | Promise<void>]> = [
  ["pr.toggleSidebar", toggleSidebar],
  ["pr.toggleConversation", toggleConversation],
  ["pr.toggleInbox", toggleInbox],
  ["pr.openReviewBar", () => COMMAND_HANDLERS["pr.openReviewBar"].run()],
  ["pr.nextScope", () => moveCommit(1)],
  ["pr.prevScope", () => moveCommit(-1)],
  ["pr.undoReview", () => undoLastReview()],
  ["pr.toggleFolderView", toggleFolderView],
  ["pr.toggleCommentsCollapsed", toggleCommentsCollapsed],
];

const CODE_SHORTCUT_ACTIONS: ReadonlyArray<readonly [ShortcutId, () => void | Promise<void>]> = [
  ["pr.toggleBlameGutter", toggleBlameGutter],
];

const DIFF_OR_COMMIT_SHORTCUT_ACTIONS: ReadonlyArray<
  readonly [ShortcutId, () => void | Promise<void>]
> = [
  ["pr.cycleContext", cycleContext],
  ["pr.toggleHunkSymbol", toggleFocusedHunkSymbol],
];

const DIFF_SHORTCUT_ACTIONS: ReadonlyArray<readonly [ShortcutId, () => void | Promise<void>]> = [
  ["pr.toggleReviewed", toggleReviewed],
  ["pr.toggleHunkReviewed", toggleCurrentHunkReviewed],
  ["pr.commentLine", runLineComment],
  ["pr.noteLine", runLineNote],
];

/**
 * Central document keyboard dispatcher, routed through `lib/shortcuts.ts`.
 */
const useKeyboard = (ready: boolean, signedOut: boolean): void => {
  useDocumentShortcuts((event: KeyboardEvent): void => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    const typing = isTypingTarget(target);
    const ui = useUi.getState();
    // Behind the splash (a boot link still being read) the reader has nothing to act on.
    if (ui.pr === null && !ui.routeSettled) return;
    const gate = buildShortcutGateSnapshot(ui, { prReady: ready, signedOut });

    if (
      matchesShortcut(event, "global.finder") &&
      !signedOut &&
      canRunShortcutScope("anywhere", event, gate)
    ) {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (ui.activeModal === "selector") {
        if (ui.selectorCommandMode) {
          openExclusiveModal("selector");
        } else {
          closeActiveModal();
        }
      } else {
        openExclusiveModal("selector");
      }
      return;
    }

    if (
      matchesShortcut(event, "global.commands") &&
      !signedOut &&
      canRunShortcutScope("anywhere", event, gate)
    ) {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (ui.activeModal === "selector") {
        if (ui.selectorCommandMode) {
          closeActiveModal();
        } else {
          openCommandPalette();
        }
      } else {
        openCommandPalette();
      }
      return;
    }

    {
      const pid = activeFindPanelId(ui);
      const findCommand = resolveFindCommand(
        event,
        target,
        gate,
        Boolean(pid && ui.find[pid]?.open),
      );
      if (findCommand !== null) {
        event.preventDefault();
        if (findCommand === "open") {
          runFindOpen();
        } else if (pid) {
          const controller = findController(pid);
          if (findCommand === "next") controller.next();
          else controller.prev();
        }
        return;
      }
    }

    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing) return;
      // 1. Inside a specific panel's FindBar: close that panel's FindBar.
      const findBarEl = target?.closest<HTMLElement>("[data-find-bar]");
      if (findBarEl) {
        const barPid = findBarEl.dataset.findBar;
        if (barPid) {
          event.preventDefault();
          findController(barPid).close();
        }
        return;
      }
      // 2. Typing in any other field (`#file-filter`, Dashboard filter, etc.):
      //    blur the input without wiping selections or closing distant panels.
      if (typing) {
        target?.blur();
        return;
      }
      // 3. Diff-local transient state (`lineSelection`, `noteForm`, `blamePanelOpen`):
      //    peel first without kicking the Inspector off Inbox/Notes or closing FindBar.
      //    A note form of a trace that search covers can't be seen: it is left as it is.
      const occupant = dockOccupant(ui);
      const noteForm =
        occupant === "search" && ui.noteForm?.panelId === "rabbit-hole" ? null : ui.noteForm;
      if (ui.lineSelection !== null || noteForm !== null || ui.blamePanelOpen) {
        // Handled: the find bar's own listener would close it on the same press.
        event.preventDefault();
        useUi.setState({
          lineSelection: null,
          ...(noteForm !== null ? { noteForm: null } : {}),
          blamePanelOpen: false,
        });
        return;
      }
      // 4. Active surface's FindBar (`DiffPane`, `BlobPane`, or `CommitViewer`).
      const activePid = activeFindPanelId(ui);
      if (activePid && ui.find[activePid]?.open) {
        event.preventDefault();
        findController(activePid).close();
        return;
      }
      // 5. The bottom dock's visible occupant (Escape inside search never gets here: the panel
      //    closes itself).
      if (occupant === "search") {
        event.preventDefault();
        closeSearch();
        return;
      }
      if (occupant === "rabbit") {
        event.preventDefault();
        closeRabbitHole();
        return;
      }
      // 6. A commit tab: a floating trace, then the pinned snapshot sidebar (never mutating hidden
      //    PR inspector/drawer flags).
      if (ui.activeCommit !== null) {
        if (ui.rabbitHole !== null) {
          closeRabbitHole();
          return;
        }
        if (!hasBlockingOverlay(gate) && ui.activeCommit.blob) {
          closePanelById(ui.activeCommit.blob.id);
        }
        return;
      }
      // 7. A floating trace peels before the Inspector's tab resets.
      if (
        ui.rabbitHole !== null &&
        effectiveRabbitHolePlacement(ui.rabbitHolePlacement, ui.pr !== null, false) !== "inspector"
      ) {
        closeRabbitHole();
        return;
      }
      // 8. PR Inspector sub-tabs (Inbox / Notes / Rabbit Hole -> Conversation) and remaining panel flags.
      const isClosing =
        (ui.inspector.open && ui.inspector.tab !== "convo") ||
        ui.drawerOpen ||
        ui.notesPanelOpen ||
        ui.inboxOpen;
      if (ui.inspector.open && ui.inspector.tab !== "convo") {
        setInspectorTab("convo");
      }
      useUi.setState({
        drawerOpen: false,
        notesPanelOpen: false,
        inboxOpen: false,
      });
      // 9. Nothing was open: back to the place where the reader left the path of a walkthrough.
      if (!isClosing && !hasBlockingOverlay(gate) && hasKeptPlace()) {
        event.preventDefault();
        if (!putAwayComposer()) backToPlace();
      }
      return;
    }

    if (matchesShortcut(event, "global.settings") && canRunShortcutScope("anywhere", event, gate)) {
      if (event.defaultPrevented) return;
      event.preventDefault();
      toggleExclusiveModal("settings");
      return;
    }

    if (matchesShortcut(event, "global.help") && canRunShortcutScope("global", event, gate)) {
      event.preventDefault();
      toggleExclusiveModal("help");
      return;
    }

    if (
      matchesShortcut(event, "global.sessions") &&
      !signedOut &&
      canRunShortcutScope("global", event, gate) &&
      (ui.sessionsMenuOpen ? ui.activeModal === null : !hasBlockingOverlay(gate))
    ) {
      event.preventDefault();
      toggleSessionsMenu();
      return;
    }

    if (event.defaultPrevented) return;

    if (
      matchesShortcut(event, "pr.changedSymbols") &&
      (ready || gate.inCommitTab) &&
      !signedOut &&
      (Boolean(target?.closest("[data-symbols-menu]")) ||
        (!typing && !target?.closest("[data-search-panel]") && !hasBlockingOverlay(gate)))
    ) {
      if (toggleChangedSymbolsMenu()) {
        event.preventDefault();
      }
      return;
    }

    // The panel refuses the review shortcuts, but `s` still goes back to its input.
    if (
      !typing &&
      target?.closest("[data-search-panel]") &&
      matchesShortcut(event, "pr.search") &&
      !hasBlockingOverlay(gate)
    ) {
      event.preventDefault();
      openSearch();
      return;
    }

    if (canRunShortcutScope("prOrCommit", event, gate)) {
      for (const [id, action] of PR_OR_COMMIT_SHORTCUT_ACTIONS) {
        if (matchesShortcut(event, id)) {
          event.preventDefault();
          void action();
          return;
        }
      }
    }

    const navCommand = resolveReviewNavCommand(event, target, gate);
    if (navCommand !== null) {
      event.preventDefault();
      if (navCommand === "next") void navigateUnreviewed(1, { repeat: event.repeat });
      else if (navCommand === "prev") void navigateUnreviewed(-1, { repeat: event.repeat });
      else if (navCommand === "back") void goBack();
      else void goForward();
      return;
    }

    if (canRunShortcutScope("code", event, gate)) {
      for (const [id, action] of CODE_SHORTCUT_ACTIONS) {
        if (matchesShortcut(event, id)) {
          event.preventDefault();
          void action();
          return;
        }
      }
    }

    if (canRunShortcutScope("diffOrCommit", event, gate)) {
      for (const [id, action] of DIFF_OR_COMMIT_SHORTCUT_ACTIONS) {
        if (matchesShortcut(event, id)) {
          event.preventDefault();
          void action();
          return;
        }
      }
    }

    if (canRunShortcutScope("diff", event, gate)) {
      for (const [id, action] of DIFF_SHORTCUT_ACTIONS) {
        if (matchesShortcut(event, id)) {
          event.preventDefault();
          void action();
          return;
        }
      }
    }

    if (canRunShortcutScope("pr", event, gate)) {
      for (const [id, action] of PR_SHORTCUT_ACTIONS) {
        if (matchesShortcut(event, id)) {
          event.preventDefault();
          void action();
          return;
        }
      }
    }
  });
};

try {
  localStorage.removeItem("purr.railHeight");
} catch {
  // Ignore blocked/unavailable localStorage
}

const SIDEBAR_WIDTH_DEFAULT = 260;
const SIDEBAR_WIDTH_MIN = 200;
const SIDEBAR_WIDTH_MAX = 600;

/** Commits/files vertical split of the sidebar, in percent of its height. */
const SIDEBAR_SPLIT_DEFAULT = 40;
const SIDEBAR_SPLIT_MIN = 15;
const SIDEBAR_SPLIT_MAX = 70;
const SIDEBAR_SPLIT_STEP = 4;

const INSPECTOR_WIDTH_DEFAULT = 320;
const INSPECTOR_WIDTH_MIN = 280;
const INSPECTOR_WIDTH_MAX = 1400;

/**
 * The width the dock (`.content`) always keeps, however wide the side columns
 * are dragged. Both columns are `flex: none` and `.content` is `flex: 1` with a
 * zero basis, so without this the two of them at their absolute maxima
 * (600 + 720 = 1320) squeeze the diff to nothing and then overflow the page
 * horizontally — measured at 1280x800 before this: `scrollWidth` 1332,
 * `.content` width 0. `styles.css` also clips `.layout` on the x axis, so even
 * a viewport too narrow for both minimums can't produce a page-level
 * horizontal scrollbar.
 */
const DOCK_MIN_WIDTH = 320;

/** Each resize handle is a 6px flex item — see `.sidebar-resize-handle`. */
const RESIZE_HANDLE_WIDTH = 6;

/**
 * How wide a side column may be right now: its own absolute maximum, capped by
 * the space actually available once the dock's minimum, the drag handles and
 * `reserved` (whatever the OTHER side column needs) are accounted for. Never
 * below `min` — a viewport with no room for the minimums is `.layout`'s clip to
 * absorb, not something to express as a negative width.
 *
 * The sidebar is budgeted first and only reserves the Conversation pane's
 * MINIMUM; the pane is then budgeted against the sidebar's real width. That
 * ordering is what keeps the two from depending on each other circularly, while
 * still letting the pane use every pixel the sidebar didn't take.
 */
export const columnBudget = ({
  viewport,
  absoluteMax,
  min,
  reserved,
  handles,
}: {
  viewport: number;
  absoluteMax: number;
  min: number;
  reserved: number;
  handles: number;
}): number => Math.max(min, Math.min(absoluteMax, viewport - DOCK_MIN_WIDTH - handles - reserved));

/**
 * The width the layout actually has, re-rendering on resize — the side columns'
 * budgets are computed from it, so a window the user drags narrower has to
 * shrink them (and one dragged wider gives back what they asked for).
 *
 * `documentElement.clientWidth`, not `window.innerWidth`: the latter counts the
 * vertical scrollbar, which is ~15px the layout does not have — measured at
 * 1024, that came straight out of the dock's guaranteed minimum. jsdom reports 0
 * for `clientWidth` (it has no layout engine), so `innerWidth` is the fallback
 * there and in any other zero-height context.
 */
const layoutWidth = (): number => document.documentElement.clientWidth || window.innerWidth;

/**
 * How wide a vertical scrollbar's appear/disappear flip can move
 * `clientWidth` (Chrome's classic scrollbar measures ~15px; a little
 * headroom above that without opening the door to a genuine small window
 * resize being mistaken for one — real window drags tend to move by more
 * than this in a single frame, and even one that doesn't keeps moving the
 * SAME direction, which the guard below lets through unconditionally).
 */
const SCROLLBAR_FLIP_MAX_PX = 20;

/**
 * The flip guard's state, threaded through `settleViewportWidth` and
 * `resyncViewportWidth`:
 *
 * - `committed` — the width the layout is actually budgeted from.
 * - `lastDelta` — the previous observation's signed change; a flip is
 *   recognized by reversing it.
 * - `held` — the raw width a flip was caught AT, i.e. what the DOM says while
 *   `committed` deliberately disagrees with it. `null` when the two agree,
 *   which is the normal state.
 * - `abandoned` — the `committed` width the last re-sync moved away from. Never
 *   re-adopted, which is what stops two widths that genuinely alternate from
 *   being chased back and forth (see `resyncViewportWidth`).
 */
type ViewportSettle = {
  committed: number;
  lastDelta: number;
  held: number | null;
  abandoned: number | null;
};

/**
 * Belt-and-braces for the #11 shaking bug, guarding the
 * `ResizeObserver`-driven half of `useViewportWidth`. The braces are
 * structural and live in `styles.css`: `html`/`body`/`#root` are
 * `overflow: hidden`, so the DOCUMENT can never scroll and a document
 * scrollbar can never appear — and that scrollbar was the one thing that
 * moved `document.documentElement`'s `clientWidth` with no `resize` event.
 * This function covers the general shape of the hazard regardless: a
 * `clientWidth` flipping by a scrollbar's width, `columnBudget` re-clamping
 * from it, and THAT layout change flipping it back, forever.
 *
 * The signature of a flip (as opposed to a real layout change) is: it is
 * scrollbar-sized (`SCROLLBAR_FLIP_MAX_PX`), and it immediately reverses the
 * previous observer-driven delta. A single flip is indistinguishable from a
 * real small change and is let through — only the REVERSAL is caught, which
 * is what converges this within two observations: the first commits (there
 * is nothing yet to reverse), the second is recognized as undoing the first
 * and is dropped, and holding the committed width stops forcing further
 * layout changes, so nothing keeps the scrollbar flipping after that.
 *
 * A pure function (not a ref-closing callback) so the convergence itself is
 * unit-testable without standing up a real `ResizeObserver`.
 */
export const settleViewportWidth = (state: ViewportSettle, raw: number): ViewportSettle => {
  const delta = raw - state.committed;
  if (
    delta !== 0 &&
    Math.abs(delta) <= SCROLLBAR_FLIP_MAX_PX &&
    state.lastDelta !== 0 &&
    Math.sign(delta) === -Math.sign(state.lastDelta)
  ) {
    // A flip: remember its direction (so a THIRD flip is still caught) and the
    // raw width it was caught at — that is what tells `resyncViewportWidth`
    // `committed` is now deliberately out of step with the DOM — but don't
    // commit it: the previously committed width holds.
    return { committed: state.committed, lastDelta: delta, held: raw, abandoned: state.abandoned };
  }
  // A committed observation is a fresh start: `committed` agrees with the DOM
  // again, and whatever an earlier episode abandoned is history.
  return { committed: raw, lastDelta: delta, held: null, abandoned: null };
};

/**
 * The other half of the guard. A hold leaves `committed` behind the live width
 * on purpose — but nothing in `settleViewportWidth` ever catches it up if no
 * further observation arrives, so the side columns would go on being budgeted
 * from a width the DOM no longer has, indefinitely. (Measured under a 20-cycle
 * rapid Conversation-pane toggle: the same "reopen" landed at two different
 * real widths, ~15px apart, because a held value never re-synced.)
 *
 * Called only with a width the caller measured UNCHANGED across two consecutive
 * frames: a width that has stopped moving means the flip is over, so adopting
 * it cannot be feeding one. `lastDelta` carries over rather than being cleared,
 * so if adopting it DOES immediately reverse, that reversal is still recognized
 * as a flip and held; and the width we moved away from is recorded as
 * `abandoned` and never re-adopted, so two widths that genuinely alternate
 * settle on one of them instead of trading places forever.
 */
export const resyncViewportWidth = (state: ViewportSettle, stable: number): ViewportSettle => {
  if (state.held === null) return state;
  // The DOM came back to the width we were already budgeting from: nothing to
  // adopt, and no disagreement left to track.
  if (stable === state.committed) return { ...state, held: null };
  // We just left this width during this same unresolved episode. Going back is
  // the first step of the loop this guard exists to prevent, so stay put — a
  // budget stale by a scrollbar's width beats a shaking one.
  //
  // This refusal has no expiry, deliberately: if the ONLY thing that ever fires
  // again is the observer, and it keeps reporting the width we abandoned, the
  // budget stays ~15px stale for good. Letting it expire is what would re-open
  // the ping-pong, so it does not. Nothing else needs it to: any non-flip
  // observation clears `abandoned` (see `settleViewportWidth`), a real `resize`
  // resets the whole guard, and with the document unable to scroll at all there
  // is no scrollbar-sized flip left to get into this state from.
  if (stable === state.abandoned) return state;
  return { committed: stable, lastDelta: state.lastDelta, held: null, abandoned: state.committed };
};

const useViewportWidth = (): number => {
  const [width, setWidth] = useState(layoutWidth);
  // The observer's own settle state, independent of React state/renders —
  // it has to see every raw measurement, including ones the guard drops,
  // which never reach `setWidth`/`width` at all.
  const settleRef = useRef<ViewportSettle>({
    committed: width,
    lastDelta: 0,
    held: null,
    abandoned: null,
  });
  useEffect(() => {
    const commit = (next: ViewportSettle): void => {
      const changed = next.committed !== settleRef.current.committed;
      settleRef.current = next;
      if (changed) setWidth(next.committed);
    };
    // Arms the re-sync `resyncViewportWidth` documents: measure the live width
    // on two consecutive frames and, only if it did not move between them, let
    // the guard adopt it. Deliberately no self-retry — a width that is still
    // moving is still producing observations, and every one of those re-arms
    // this, so a width oscillating every single frame can't spin an
    // animation-frame loop of its own here.
    let resyncFrame = 0;
    const scheduleResync = (): void => {
      cancelAnimationFrame(resyncFrame);
      resyncFrame = requestAnimationFrame(() => {
        const first = layoutWidth();
        resyncFrame = requestAnimationFrame(() => {
          if (layoutWidth() !== first) return;
          commit(resyncViewportWidth(settleRef.current, first));
        });
      });
    };
    const onResize = (): void => {
      // A real window resize is a deliberate, discrete user action — never a
      // scrollbar flip — so it always wins outright and resets the guard's
      // memory of the last delta, rather than risking a genuine resize right
      // after a caught flip being mistaken for its reversal.
      const next = layoutWidth();
      cancelAnimationFrame(resyncFrame);
      settleRef.current = { committed: next, lastDelta: 0, held: null, abandoned: null };
      setWidth(next);
    };
    window.addEventListener("resize", onResize);
    // A resize between the first render and this effect (or a stored width from
    // a wider window) still gets caught.
    onResize();
    // …and so is the layout width changing without a window resize: a vertical
    // scrollbar appearing once the content is laid out takes ~15px off it, and
    // fires no `resize` event. Measured at 1024 without this, the dock ended up
    // 305px against a 320px minimum. Routed through `settleViewportWidth` so a
    // scrollbar FLIP (as opposed to that one-off appearance) can't feed back
    // into the layout and reopen itself — see #11 and that function's comment.
    const observer = new ResizeObserver(() => {
      const next = settleViewportWidth(settleRef.current, layoutWidth());
      commit(next);
      // A hold is the one case where the guard is knowingly out of step with
      // the DOM — the case that needs catching up once things settle.
      if (next.held !== null) scheduleResync();
    });
    observer.observe(document.documentElement);
    return () => {
      window.removeEventListener("resize", onResize);
      cancelAnimationFrame(resyncFrame);
      observer.disconnect();
    };
  }, []);
  return width;
};

/** `CSSProperties` plus the custom properties the sidebar's inline
 * `style` sets — a typed alternative to an `as CSSProperties` assertion,
 * which would silently widen away any real typo in the rest of the object. */
type SidebarStyle = CSSProperties & { "--sidebar-width": string; "--sidebar-split": string };

/**
 * The sidebar's width drag handle (right edge, dragged horizontally) —
 * see `lib/usePaneResize.ts`. Measures against `sidebarRef` (the `<aside>`),
 * and persists as global display pref (purr.sidebarWidth, 200–600, default 260).
 *
 * Plus the commits/files split divider (horizontal, dragged vertically),
 * persisted as purr.sidebarSplit (15–70, default 40).
 */
const useSidebarResize = (
  sidebarRef: RefObject<HTMLElement | null>,
  maxWidth: number,
): { style: SidebarStyle; widthHandle: UsePaneResizeResult; splitHandle: UsePaneResizeResult } => {
  // Both handles paint themselves mid-drag (see `onLive`): the two values are
  // nothing but these CSS variables on the `<aside>` `sidebarRef` already
  // points at, so a drag writes that one property directly and React commits
  // the same value once, on pointerup.
  const width = usePaneResize({
    axis: "column",
    stored: readGlobal().sidebarWidth,
    persist: (sidebarWidth) => persistGlobal({ sidebarWidth }),
    defaultValue: SIDEBAR_WIDTH_DEFAULT,
    min: SIDEBAR_WIDTH_MIN,
    max: maxWidth,
    targetRef: sidebarRef,
    fromPointer: (clientX, rect) => clientX - rect.left,
    onLive: (value) => sidebarRef.current?.style.setProperty("--sidebar-width", `${value}px`),
  });
  const split = usePaneResize({
    axis: "row",
    stored: readGlobal().sidebarSplit,
    persist: (sidebarSplit) => persistGlobal({ sidebarSplit }),
    defaultValue: SIDEBAR_SPLIT_DEFAULT,
    min: SIDEBAR_SPLIT_MIN,
    max: SIDEBAR_SPLIT_MAX,
    step: SIDEBAR_SPLIT_STEP,
    targetRef: sidebarRef,
    fromPointer: (clientY, rect) => ((clientY - rect.top) / rect.height) * 100,
    onLive: (value) => sidebarRef.current?.style.setProperty("--sidebar-split", `${value}%`),
  });
  // Memoized so a re-render that leaves both values alone hands `Sidebar` the
  // same object: the style prop used to be a fresh literal every render, which
  // invalidated the whole (un-memoized) sidebar subtree on every App render.
  const style = useMemo(
    (): SidebarStyle => ({
      "--sidebar-width": `${width.value}px`,
      "--sidebar-split": `${split.value}%`,
    }),
    [width.value, split.value],
  );
  return { style, widthHandle: width, splitHandle: split };
};

/** How long a cold auto-clone stays on the plain "may clone" hint before the
 * more specific one below takes over — long enough that a warm session (no
 * clone at all) never sees it flash by. */
const CLONE_HINT_DELAY_MS = 5000;

/**
 * The tab's "still building" view for a session that has not resolved yet
 * (`session.data === undefined`, no error). The server exposes no build
 * stage for this — `POST /api/pr/open` only resolves the ref, and the
 * session-building `GET …/session` route returns nothing until it is
 * fully done or failed (see src/engine.ts / src/sessions.ts) — so there is
 * no real progress to report. What IS knowable from here is elapsed time:
 * a session that is still building 5s in is very likely the cold-clone
 * case (a warm one resolves near-instantly), so the hint swaps to name
 * that explicitly rather than leaving the same generic line up for the
 * full duration of a minute-long clone.
 */
/** Exported for its own focused test (App.part*.test.tsx) — the 5s hint swap is
 * exercised directly with fake timers rather than through the full
 * session-build flow, which would need a hanging fetch plus every other
 * query the app boots with just to reach this view. */
const prLoadingClass = css({
  display: "flex",
  flex: "[1]",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "[safe center]",
  gap: "loadingGap",
  minHeight: "[0]",
  overflowY: "auto",
  padding: "6",
  color: "text",
});

const prLoadingHintClass = css({
  color: "text.muted",
  fontSize: "caption",
});

const layoutClass = css({
  display: "flex",
  flex: "[1]",
  minHeight: "[0]",
  overflowX: "clip",
});

const contentClass = css({
  flex: "[1]",
  display: "flex",
  flexDirection: "column",
  minWidth: "[0]",
});

const colResizeHandleClass = css({
  flex: "none",
  width: "[6px]",
  cursor: "col-resize",
  background: "transparent",
  "&:hover, &:active": {
    background: "accent",
    opacity: "[0.4]",
  },
});

export const SessionLoadingView = ({ pr }: { pr: PrTab }): ReactNode => {
  const [pastDelay, setPastDelay] = useState(false);
  useEffect(() => {
    setPastDelay(false);
    const timer = window.setTimeout(() => setPastDelay(true), CLONE_HINT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [pr.locator]);
  // Under `eager` the first open really is a whole-repository clone, and
  // "cloning the repo" is the honest thing to say. Under every other policy it
  // is a fetch of just this PR's commits — usually a second or two even on a
  // large repo — with the rest arriving afterwards. One that takes longer is
  // past that fetch, or not at it yet, and the hint stops naming it.
  //
  // `undefined` is its own case, not "not eager": a server from before this
  // feature (or one with no background downloads wired in) reports no policy at
  // all, and it really does clone the whole repository here — promising it
  // "fetches only this PR's commits" would be describing a different program.
  const policy = useLaunch(historyPolicyOf).data;
  const shallowFirst = policy !== undefined && policy !== "eager";
  // A slow open may be waiting for a download that holds this repo's clone.
  const clone = useClone(pr.host, pr.repoPath ?? null, shallowFirst && pastDelay).data;
  const slowHint =
    clone?.state === "deepening"
      ? "purr is also downloading this repo's full history, and this PR may have to wait for that. You can stop the download in Settings → Storage."
      : "Still opening — reading this PR's commits and what they changed.";
  return (
    <main data-pr-loading="" className={prLoadingClass} aria-busy="true">
      <KrakenLoadingLine text={`Opening ${prMention(pr)}…`} startAt="bubbles" />
      <p data-pr-loading-hint="" className={prLoadingHintClass}>
        {shallowFirst
          ? pastDelay
            ? slowHint
            : "Fetching this PR's commits — the repo's full history downloads afterwards."
          : pastDelay
            ? "Cloning the repo — first open of a repo can take a minute."
            : "First open of a repo may clone it in the background."}
      </p>
    </main>
  );
};

/**
 * The default account's sign-in need while another identity can act: a notice
 * in the identity banners' anatomy, whose action opens Settings, where the
 * identity signs in again. It names the tab's identity only when another
 * identity serves the PR on screen.
 */
const DefaultSignInNotice = ({ auth }: { auth: AuthPayload }): ReactNode => {
  const login = auth.identities?.find((identity) => identity.status === "needs-sign-in")?.login;
  const acting = useContext(ActivePrActingContext)?.acting;
  const serving = servedByAnotherIdentity(acting, useHostRevision(auth.host))
    ? acting?.login
    : null;
  const several = (useContext(AccountsContext)?.hosts.length ?? 0) > 1;
  const on = several ? ` on ${auth.host}` : "";
  return (
    <div role="status" className={identityBannerClass} data-default-sign-in="">
      <Text as="span" size="caption">
        {login === undefined
          ? `purr's default account${on} is signed out.`
          : `purr's default account @${login}${on} is signed out.`}
        {serving == null ? "" : ` This tab keeps working as @${serving}.`}
      </Text>
      <div className={identityBannerActionsClass}>
        <Button size="sm" onClick={() => openExclusiveModal("settings")}>
          Sign in
        </Button>
      </div>
    </div>
  );
};

const AiReadyProvider = ({ children }: { children: ReactNode }): ReactNode => {
  const { data } = useAiProvider();
  return <AiReadyContext value={data?.provider != null}>{children}</AiReadyContext>;
};

/**
 * The app, below the one observer of the active PR's revision its PR hooks
 * read, the one observation of every open tab's revision, that of whether AI
 * is set up and that of the walkthrough on screen.
 */
export const App = (): ReactNode => (
  <PrRevisionProvider>
    <OpenTabRevisionsProvider>
      <AiReadyProvider>
        <WalkProvider>
          <AppView />
        </WalkProvider>
      </AiReadyProvider>
    </OpenTabRevisionsProvider>
  </PrRevisionProvider>
);

const AppView = (): ReactNode => {
  useEffect(() => {
    const offAccount = onAccountRevisionChange(handleAccountRevisionChange);
    const offTabClose = onTabClose((closedPr) => closeTabCache(prKey(closedPr)));
    return () => {
      offAccount();
      offTabClose();
    };
  }, []);
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const selectorOpen = useUi((state) => state.activeModal === "selector");
  const inspectorOpen = useUi((state) => state.inspector.open);
  const hasRabbitHole = useUi((state) => state.rabbitHole !== null);
  const sidebarOpen = useUi((state) => state.sidebarOpen);
  const settled = usePrRoute();
  const session = useSession();
  // Every answer a session read adopts names its PR (`sessionQuery`'s `onAdopt`), for any tab.
  // An answer already cached when the tab opened was adopted before the tab existed: the tab
  // takes its details from it here.
  const sessionRef = session.data?.ref;
  useEffect(() => {
    if (sessionRef) adoptPrDetails(sessionRef);
  }, [sessionRef]);
  const auth = useSignInAuth();
  // The default account's sign-out replaces the view only when no other identity serves it.
  const signInScreen = useSignInScreen(auth, session.error);
  // The notice stands on the screen's own requirement: no sign-in asked of a change that needs
  // none, nor of one still opening.
  const signedOutRequirement = useSignedOutRequirement(auth);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const viewport = useViewportWidth();
  // Budgeted before the pane so the two can't chase each other: the sidebar
  // reserves only the pane's minimum (and only while it is open), and the pane
  // then gets whatever the sidebar actually left.
  const sidebarMax = columnBudget({
    viewport,
    absoluteMax: SIDEBAR_WIDTH_MAX,
    min: SIDEBAR_WIDTH_MIN,
    reserved: inspectorOpen ? INSPECTOR_WIDTH_MIN : 0,
    handles: inspectorOpen ? 2 * RESIZE_HANDLE_WIDTH : RESIZE_HANDLE_WIDTH,
  });
  const {
    style: sidebarStyle,
    widthHandle,
    splitHandle,
  } = useSidebarResize(sidebarRef, sidebarMax);
  // The Inspector column's own drag handle, on its LEFT edge — so the
  // pointer's distance from the pane's right edge IS the width it asks for,
  // and (see `direction`) ArrowRight moves that edge right, narrowing it.
  const inspectorRef = useRef<HTMLElement | null>(null);
  const inspectorHandle = usePaneResize({
    axis: "column",
    stored: readGlobal().inspectorWidth ?? readGlobal().conversationWidth,
    persist: (inspectorWidth) => persistGlobal({ inspectorWidth }),
    defaultValue: INSPECTOR_WIDTH_DEFAULT,
    min: INSPECTOR_WIDTH_MIN,
    max: columnBudget({
      viewport,
      absoluteMax: INSPECTOR_WIDTH_MAX,
      min: INSPECTOR_WIDTH_MIN,
      reserved: widthHandle.value,
      handles: 2 * RESIZE_HANDLE_WIDTH,
    }),
    targetRef: inspectorRef,
    fromPointer: (clientX, rect) => rect.right - clientX,
    direction: "reverse",
    // Same live path as the sidebar: the value is only this pane's width.
    onLive: (value) => {
      if (inspectorRef.current) inspectorRef.current.style.width = `${value}px`;
    },
  });
  useHashRoute();
  useCloneBusyRetry();
  useTourFollow();
  useSessionErrorEscape();
  useRangeScope();
  useLegacyConversationLink();
  useFileBoot();
  useDroppedScopeExit();
  useHashSync(settled);
  useKeyboard(pr !== null && session.data !== undefined, signInScreen);
  useConversationFocus(inspectorRef);
  usePurrEvents();
  useSelectionOccurrences();
  useEffect(() => {
    bootstrapDiscoveryState();
    try {
      localStorage.removeItem("purr.railHeight");
    } catch {
      // Ignore blocked/unavailable localStorage
    }
  }, []);
  // Navigation focus management: move focus to Browse heading on entry to Browse,
  // or to the selected PR tab when navigating into a review.
  const prevPrRef = useRef<PrTab | null>(pr);
  useEffect(() => {
    if (prevPrRef.current !== pr) {
      if (pr === null && prevPrRef.current !== null) {
        document.querySelector<HTMLElement>("[data-browse-heading]")?.focus();
      } else if (pr !== null && prevPrRef.current === null) {
        document.querySelector<HTMLElement>('[data-focus-fallback="sessions-trigger"]')?.focus();
      }
      prevPrRef.current = pr;
    }
  }, [pr]);

  // Unsettled with no PR is the one true "nothing to show yet" state (the
  // launch racing a restored tab, see `usePrRoute`'s own doc) — every
  // OTHER combination renders one of the four branches below, always
  // wrapped in the SAME shared chrome (`Toolbar`, `SessionTelemetry`, `Toast`, `BusyAnnouncer`,
  // `Help`, `SettingsModal`, the finder dialog) so none of the four can
  // forget one.
  if (pr === null && !settled) return <KrakenSplash />;

  const panelId = "active-pr-panel";
  // The PR error view below: the open failed (a discarded answer is read again, not shown).
  const errorView =
    !signInScreen &&
    activeCommit === null &&
    pr !== null &&
    session.data === undefined &&
    session.isError &&
    !(session.error instanceof DiscardedResponseError);
  // It is offering "Open as @x" (which holds the chip hint back).
  const openAsShown = errorView && offersOpenAs(session.error);

  const content: ReactNode = signInScreen ? (
    <SignIn host={auth?.host} />
  ) : activeCommit !== null ? (
    <CommitViewer
      key={`${activeCommit.tab}:${activeCommit.repoPath}@${activeCommit.oid}^${activeCommit.parent ?? ""}`}
      commit={activeCommit}
    />
  ) : pr === null ? (
    <Landing />
  ) : errorView ? (
    <main
      data-pr-loading=""
      className={prLoadingClass}
      role="alert"
      id={panelId}
      aria-label={pr ? prLabel(pr) : undefined}
    >
      <p>Could not open {prMention(pr)}</p>
      <p data-pr-loading-hint="" className={prLoadingHintClass}>
        {session.error instanceof ApiError && session.error.code === "local-copy-gone" ? (
          "purr's local copy of this PR is gone"
        ) : isSnapshotChangedError(session.error) ? (
          SNAPSHOT_CHANGED_NOTICE
        ) : isCloneBusyError(session.error) ? (
          // Not a failure and not an offline: this repo's history download is
          // in its final fetch and holds the clone. `useCloneBusyRetry`
          // above is already watching for that to end, so this line explains
          // a wait rather than asking for anything.
          "This repo's history download is finishing and is using the clone — this PR will open as soon as it does. You can stop the download in Settings → Storage."
        ) : isOwnershipError(session.error) ? (
          (session.error?.message ?? "This PR is open in another purr window.")
        ) : isResponseRefusal(session.error) ? (
          <ResponseRefusalText error={session.error} />
        ) : isOfflineError(session.error) || isNetworkError(session.error) ? (
          "GitHub is unreachable. Your open tabs are safe — retry once you are back online."
        ) : (
          ((session.error as Error | null)?.message ?? "unknown error")
        )}
      </p>
      {patHintOf(session.error) !== null && (
        <p data-pr-loading-hint="" className={prLoadingHintClass}>
          {patHintOf(session.error)}
        </p>
      )}
      {(session.error instanceof ApiError && session.error.code === "local-copy-gone") ||
      isSnapshotChangedError(session.error) ? (
        <SnapshotRefreshButton variant="default" size="md" />
      ) : (
        <OpenAsChoices
          pr={pr}
          offer={offersOpenAs(session.error)}
          ssoRequired={session.error instanceof ApiError && session.error.code === "sso-required"}
        >
          <Button onClick={() => void session.refetch()}>Try again</Button>
        </OpenAsChoices>
      )}
      <MergeOperationsWithoutSession />
    </main>
  ) : session.data === undefined || !hasDetails(pr) ? (
    // A tab whose session is still building (a cold auto-clone can take tens of
    // seconds) shows a lightweight loading view instead of empty PR chrome —
    // the tab strip stays fully interactive, so other tabs (and ⌘K) keep
    // working while the build runs.
    <main
      data-pr-loading=""
      className={prLoadingClass}
      id={panelId}
      aria-label={pr ? prLabel(pr) : undefined}
    >
      <SessionLoadingView pr={pr} />
      {/* A session that never finishes building must not hide a persisted
            merge outcome either (async-merge spec §3.6). */}
      <MergeOperationsWithoutSession />
    </main>
  ) : (
    <main
      data-layout=""
      className={layoutClass}
      id={panelId}
      aria-label={pr ? prLabel(pr) : undefined}
    >
      {sidebarOpen && (
        <>
          <Sidebar
            sidebarRef={sidebarRef}
            style={sidebarStyle}
            splitHandleProps={splitHandle.handleProps}
          />
          <div
            data-resize-handle="sidebar"
            className={colResizeHandleClass}
            aria-label="Resize the sidebar"
            title="Drag to resize (double-click to reset)"
            {...widthHandle.handleProps}
          />
        </>
      )}
      <section data-content="" className={contentClass}>
        <JumpBar />
        {/* Keyed per PR: each tab gets its own Dockview instance, restored
              from its serialized layout when the tab is (re)activated. */}
        <PrDock key={pr.locator} prKey={pr.locator} />
        <GuideBar />
        <BottomDock />
      </section>
      {/* The Inspector is PR-level, so it sits OUTSIDE `.content`: the
            dock stays a diff-only surface, and toggling this column never
            touches a panel's file. */}
      {inspectorOpen && (
        <>
          <div
            data-resize-handle="inspector"
            className={colResizeHandleClass}
            aria-label="Resize the inspector"
            title="Drag to resize (double-click to reset)"
            {...inspectorHandle.handleProps}
          />
          <Inspector key={pr.locator} width={inspectorHandle.value} paneRef={inspectorRef} />
        </>
      )}
    </main>
  );

  return (
    <LucideProvider strokeWidth={1.5} absoluteStrokeWidth>
      <Toolbar />
      <IdentityConfirmBanner />
      {!signInScreen &&
        auth?.state === "signed-out" &&
        signedOutRequirement === "needs-account" && <DefaultSignInNotice auth={auth} />}
      <TabIdentityNotice openAsShown={openAsShown} />
      {!signInScreen && <DemoTour />}
      <SessionTelemetry />
      {content}
      <Keybar />
      {pr !== null && activeCommit === null && <ReviewBar />}
      {(pr !== null || activeCommit !== null) && hasRabbitHole && (
        <Suspense fallback={null}>
          <LazyRabbitHolePeek />
        </Suspense>
      )}
      <SameEditOffer />
      {pr !== null && activeCommit === null && <WalkNotice />}
      <Toast />
      <BusyAnnouncer />
      <Help />
      <SettingsModal />
      <UsageNoticeDialog />
      <IdentityConfirmDialog />
      <IdentityWriteQuestion />
      {selectorOpen && <PrSelector variant="dialog" />}
      <ImageLightbox />
    </LucideProvider>
  );
};
