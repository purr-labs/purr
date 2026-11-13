// The merge box: GitHub's Conversation-tab merge box, as this pane's sticky
// footer. See §2/§3 of `docs/superpowers/specs/2026-09-02-merge-design.md`.
//
// Merge is the one irreversible, publicly visible action purr takes, so this
// component's job is as much about what it makes HARD as what it makes possible:
//
//   * Step 1 (the split button) only expands. It sends nothing.
//   * Confirm renders at the BOTTOM of the expanded editor, never at the
//     coordinates step 1 occupied — so a double-click's second click lands in the
//     commit title input, not on Confirm. This is GitHub's own layout and the
//     primary defence; `MergeBox.test.tsx` asserts the DOM order that encodes it.
//   * A 300ms arming window ignores Confirm clicks right after expansion, for
//     touchpads that report two clicks around a layout shift.
//   * `runExclusive(mergeKey)` makes a duplicate request impossible regardless.
//
// Every decision about whether a merge MAY happen lives elsewhere:
// `lib/mergeBox.ts` for what to render, and the server's own gate — re-evaluated
// against a fresh GitHub read before the mutation — for whether to allow it.
// Nothing here is load-bearing for safety on its own.

import { useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { ChevronDown } from "lucide-react";
import { Menu } from "@base-ui/react";
import { useQueryClient } from "@tanstack/react-query";

import type { MergeOperationView, UpdateBranchMethod } from "@purr/api-types";

import {
  acknowledgeMergeOperation,
  deleteHeadBranch,
  dequeueFromMergeQueue,
  disableAutoMerge,
  enableAutoMerge,
  mergePullRequest,
  rebaseStack,
  refresh,
  updateBranch,
} from "../actions.ts";
import { ApiError } from "../api.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { newClientToken } from "../lib/mergeOperations.ts";
import {
  autoMergeKey,
  deleteBranchKey,
  dequeueKey,
  mergeKey,
  rebaseStackKey,
  refreshKey,
  updateBranchKey,
  useInflight,
} from "../lib/inflight.ts";
import {
  autoMergeRequestFor,
  headMovedUnderEditor,
  initialMergeBoxUi,
  mergeBoxView,
  bypassConsentValid,
  mergeRequestFor,
  operationNotices,
  snapshotStillValid,
  type MergeBoxUi,
  type MergeBoxView,
  type MergeConfirmSnapshot,
  type MergeOperationNotice,
} from "../lib/mergeBox.ts";
import {
  CANCEL,
  COMMIT_MESSAGE_LABEL,
  COMMIT_TITLE_LABEL,
  DELETE_BRANCH_BUTTON,
  REMOVE_FROM_QUEUE,
  DISMISS,
  MERGE_METHOD_COPY,
  REBASE_STACK_BUTTON,
  REBASE_STACK_BUSY,
  REFRESH_STALE_BUSY,
  REFRESH_STALE_BUTTON,
  UPDATE_BRANCH_BUSY,
  RESET_TO_DEFAULT,
  UPDATE_BRANCH_METHOD_COPY,
} from "../lib/mergeCopy.ts";
import {
  mergeBoxKey,
  useChecks,
  useMergeBox,
  useMergeOperations,
  useSession,
  useStatus,
} from "../queries.ts";
import { useUi } from "../store.ts";
import { useGithubReachable } from "./OfflineIndicator.tsx";
import { ButtonProgress } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./MergeBox.module.css";

/**
 * How long after expansion Confirm ignores clicks (§3.1). Long enough to absorb a
 * double-click's second click (a typical OS double-click threshold is ~500ms, but
 * the *second* click of one lands within ~100–200ms of the first), short enough
 * that a deliberate click is never swallowed — the user has to read the commit
 * message the editor just revealed, which takes longer than this either way.
 */
export const MERGE_ARMING_MS = 300;

/**
 * The method chooser: GitHub's caret menu, one row per repo-allowed method with
 * its explainer. Roving focus via arrow keys, `aria-haspopup="menu"`, and Escape
 * through the shared dismiss stack — so Escape peels this menu off before it
 * reaches the box's own collapse (the safe direction: one layer at a time).
 */
interface MethodMenuOption<T extends string> {
  key: T;
  title: string;
  explainer: string;
  selected: boolean;
}

const MethodMenu = <T extends string>({
  options,
  onPick,
  disabled,
  triggerAriaLabel = "Choose a merge method",
  menuAriaLabel = "Merge method",
}: {
  options: readonly MethodMenuOption<T>[];
  onPick: (key: T) => void;
  disabled: boolean;
  triggerAriaLabel?: string;
  menuAriaLabel?: string;
}): ReactNode => {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    return pushDismissible(() => setOpen(false));
  }, [open]);

  // If there's only one option, GitHub hides the caret entirely rather than opening a one-row menu.
  if (options.length < 2) return null;

  const pick = (key: T): void => {
    setOpen(false);
    onPick(key);
  };

  return (
    <div className={styles["merge-method-menu"]}>
      <Menu.Root open={open} onOpenChange={setOpen}>
        <Menu.Trigger
          type="button"
          className={`btn ${styles["merge-caret"]}`}
          aria-haspopup="menu"
          aria-label={triggerAriaLabel}
          disabled={disabled}
        >
          <ChevronDown size={14} aria-hidden="true" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="bottom" align="end" sideOffset={4}>
            <Menu.Popup
              className={styles["merge-method-list"]}
              role="menu"
              aria-label={menuAriaLabel}
            >
              {options.map((row) => (
                <Menu.Item
                  key={row.key}
                  className={styles["merge-method-option"]}
                  role="menuitem"
                  aria-checked={row.selected}
                  onClick={() => pick(row.key)}
                >
                  <span className={styles["merge-method-title"]}>{row.title}</span>
                  <span className={styles["merge-method-explainer"]}>{row.explainer}</span>
                </Menu.Item>
              ))}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
};

/**
 * The commit message editor — a plain input and a plain textarea, deliberately
 * NOT `MarkdownEditor`: a commit message is not Markdown, so mention
 * autocomplete, attachment paste and a preview tab would all be lies about what
 * the text becomes (§1.2).
 */
const CommitMessageEditor = ({
  editor,
  onEdit,
  onReset,
}: {
  editor: NonNullable<MergeBoxView["editor"]>;
  onEdit: (patch: { headline?: string; body?: string }) => void;
  onReset: () => void;
}): ReactNode => (
  <div className="merge-editor">
    <label className="merge-editor-field">
      <span className="merge-editor-label">{COMMIT_TITLE_LABEL}</span>
      <input
        type="text"
        className="merge-commit-title"
        value={editor.headline}
        onChange={(event) => onEdit({ headline: event.target.value })}
      />
    </label>
    <label className="merge-editor-field">
      <span className="merge-editor-label">{COMMIT_MESSAGE_LABEL}</span>
      <textarea
        className="merge-commit-body"
        rows={4}
        value={editor.body}
        onChange={(event) => onEdit({ body: event.target.value })}
      />
    </label>
    {editor.dirty && (
      <button type="button" className="btn btn-ghost btn-sm merge-reset" onClick={onReset}>
        {RESET_TO_DEFAULT}
      </button>
    )}
  </div>
);

interface BranchWriteRowProps {
  notice: { headline: string | null; lines: string[] };
  disabled: boolean;
  busy: boolean;
  idleLabel: string;
  busyLabel: string;
  onClick: () => void;
  caretMenu?: React.ReactNode;
}

const BranchWriteRow = ({
  notice,
  disabled,
  busy,
  idleLabel,
  busyLabel,
  onClick,
  caretMenu,
}: BranchWriteRowProps) => (
  <div className="merge-branch-write">
    {notice.headline !== null && (
      <div className="merge-strip merge-strip-neutral">
        <strong className="merge-strip-headline">{notice.headline}</strong>
        {notice.lines.map((line) => (
          <span key={line} className="merge-strip-detail">
            {line}
          </span>
        ))}
      </div>
    )}
    <div className="merge-actions">
      <button type="button" className="btn merge-start" disabled={disabled} onClick={onClick}>
        <ButtonProgress busy={busy} idleLabel={idleLabel} busyLabel={busyLabel} />
      </button>
      {caretMenu}
    </div>
  </div>
);

/**
 * The box's own component state, plus the derived flags the view-model needs.
 *
 * `refetching` rides in from the caller rather than being read here: the box query
 * is already owned by `MergeBox` (one `useQuery` per box, not two), and Confirm's
 * re-arm has to key off THAT query's settle, not a second subscription to it.
 */
const useMergeBoxUi = (
  refetching: boolean,
  busy: boolean,
): {
  ui: MergeBoxUi;
  set: (patch: Partial<MergeBoxUi>) => void;
  expand: (headRefOid: string, snapshot: MergeConfirmSnapshot) => void;
  collapse: () => void;
  retarget: () => void;
} => {
  const [own, setOwn] = useState(initialMergeBoxUi);
  const online = useGithubReachable();
  const headMoved = useStatus().data?.headMoved ?? false;

  // The arming window: a timer, not a timestamp compared at click time, so the
  // button's `aria-disabled` genuinely flips when it becomes live (a comparison
  // would leave the DOM claiming "disabled" until some unrelated re-render).
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (armTimer.current !== null) clearTimeout(armTimer.current);
    },
    [],
  );

  // Records the head the editor is being opened FOR (§3.4). Everything the
  // expanded editor shows — the commit count, the default message, the strip —
  // describes this oid, so it is the only one Confirm may send, and a refetch that
  // comes back describing a different one has to shut the editor.
  // It also captures the offer being confirmed (async-merge §4.1): Confirm sends
  // that pin, and stops being live the moment the server's offer moves off it.
  const expand = (headRefOid: string, snapshot: MergeConfirmSnapshot): void => {
    setOwn((current) => ({
      ...current,
      expanded: true,
      armed: false,
      openedForHeadOid: headRefOid,
      snapshot,
      targetChanged: false,
    }));
    if (armTimer.current !== null) clearTimeout(armTimer.current);
    armTimer.current = setTimeout(() => {
      setOwn((current) => ({ ...current, armed: true }));
    }, MERGE_ARMING_MS);
  };

  // Collapsing keeps `edits` — the user's typed commit message survives a
  // cancel, a stale-head collapse, and a switch to the review drawer (§3.1/§3.4).
  // It also keeps `openedForHeadOid`, deliberately: the head-moved notice has to
  // outlive the collapse it caused, and only a fresh `expand` may clear it.
  // Bypass consent never survives a collapse (async-merge §4.3): edits do,
  // consent does not.
  const collapse = (): void => {
    if (armTimer.current !== null) clearTimeout(armTimer.current);
    setOwn((current) => ({
      ...current,
      expanded: false,
      armed: false,
      snapshot: null,
      bypassConsentPin: null,
    }));
  };

  // The confirmation no longer describes what the server offers (§4.1): shut it
  // and say why, without waiting for a reread that may never come.
  const retarget = (): void => {
    collapse();
    setOwn((current) => ({ ...current, targetChanged: true }));
  };

  return {
    // oxlint-disable-next-line purr/query-definitions -- MergeBoxUi component state, not a query definition
    ui: { ...own, busy, online, headMoved, refetching },
    set: (patch) => setOwn((current) => ({ ...current, ...patch })),
    expand,
    collapse,
    retarget,
  };
};

const NO_OPERATIONS: MergeOperationView[] = [];

/**
 * The operation notice (async-merge §4.4) — inside the box, or standing on its
 * own while there is no box to sit in. Focusable (`tabIndex={-1}`) so focus can
 * land on it when it replaces the start button the user was on.
 */
const MergeOperationNoticeView = ({
  notice,
  noticeRef,
}: {
  notice: MergeOperationNotice;
  noticeRef?: Ref<HTMLDivElement>;
}): ReactNode => (
  <div
    className={`merge-note merge-op merge-op-${notice.tone}`}
    role={notice.role}
    tabIndex={-1}
    ref={noticeRef}
  >
    <span className="merge-op-text">{notice.text}</span>
    {notice.lines.map((line) => (
      <span key={line} className="merge-op-line">
        {line}
      </span>
    ))}
    {notice.link !== null && (
      <a className="merge-op-link" href={notice.link} target="_blank" rel="noreferrer">
        Open on GitHub
      </a>
    )}
    {notice.dismissible && (
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => void acknowledgeMergeOperation(notice.op)}
      >
        {DISMISS}
      </button>
    )}
  </div>
);

/**
 * The operation notice with no PR open to put it in (async-merge spec §3.6): a
 * tab whose session can't be built — GitHub unreachable after a restart — still
 * shows a persisted unknown outcome or failure, from the session-free merge read.
 */
export const MergeOperationsWithoutSession = (): ReactNode => {
  const pr = useUi((state) => state.pr);
  const query = useMergeOperations({ open: true });
  const notice = pr === null ? null : operationNotices(query.data?.operations ?? NO_OPERATIONS, pr);
  if (pr === null || notice === null) return null;
  return (
    <section className="merge-box merge-box-standalone" aria-label={`Merge #${pr.number}`}>
      <MergeOperationNoticeView notice={notice} />
    </section>
  );
};

/**
 * The Conversation pane's sticky footer. Renders nothing until the box query has
 * something to show OR the PR is already merged (in which case the post-merge
 * state comes entirely from `useChecks` — there is nothing left to ask GitHub).
 */
export const MergeBox = (): ReactNode => {
  const pr = useUi((state) => state.pr);
  const conversationOpen = useUi((state) => state.conversationOpen);
  const drawerOpen = useUi((state) => state.drawerOpen);
  const session = useSession().data;
  const status = useStatus().data;
  const checks = useChecks().data;
  const deleting = useInflight(pr ? deleteBranchKey(pr) : null);
  const mergeBusy = useInflight(pr ? mergeKey(pr) : null);
  const autoMergeBusy = useInflight(pr ? autoMergeKey(pr) : null);
  const dequeueBusy = useInflight(pr ? dequeueKey(pr) : null);
  const updateBusy = useInflight(pr ? updateBranchKey(pr) : null);
  const rebaseBusy = useInflight(pr ? rebaseStackKey(pr) : null);
  const refreshing = useInflight(pr ? refreshKey(pr) : null);
  const branchWriteBusy = mergeBusy || autoMergeBusy || updateBusy || rebaseBusy || refreshing;
  const [updateMethod, setUpdateMethod] = useState<UpdateBranchMethod>("MERGE");

  // `m`'s destination. A nonce, not a boolean: switching to a tab whose pane is
  // already open must not steal the keyboard (see `mergeFocusNonce` in store.ts).
  const focusNonce = useUi((state) => state.mergeFocusNonce);
  const startRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (focusNonce > 0) startRef.current?.focus();
  }, [focusNonce]);

  const query = useMergeBox({ open: conversationOpen });
  const box = query.data?.box ?? undefined;
  const payload = useMemo(
    () =>
      box && checks?.prState === "MERGED"
        ? { ...box, prState: "MERGED" as const, gate: "merged" as const }
        : box,
    [box, checks?.prState],
  );
  const operations = query.data?.operations ?? NO_OPERATIONS;
  // `isFetching`, not `isLoading`: a REFETCH of an already-loaded box is exactly
  // the case Confirm must not be live through (§4.3). `branchWriteBusy` is the
  // single shared busy fact across merge, auto-merge, update-branch, rebase-stack,
  // and session refresh so every button in the box agrees.
  const { ui, set, expand, collapse, retarget } = useMergeBoxUi(query.isFetching, branchWriteBusy);

  // Refetch when the poller's `updatedAt` moves: a push, a check, a base merge,
  // anything that could change mergeability. Never on the 30s loop itself — the
  // box read costs a real GraphQL call (§4.1).
  const boxClient = useQueryClient();
  const updatedAt = status?.updatedAt;
  const lastSeen = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (updatedAt === undefined || pr === null) return;
    if (lastSeen.current !== undefined && lastSeen.current !== updatedAt) {
      void boxClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    }
    lastSeen.current = updatedAt;
  }, [updatedAt, pr, boxClient]);

  // The merge queue and auto-merge move without touching `updatedAt` (a position
  // change, an ejection, auto-merge cancelled elsewhere): the poller reports
  // them as an opaque `queueRevision` on the status payload, and a change
  // refetches the box (async-merge §3.10). What counts as a change is the
  // server's decision, made once, alongside its `queue` activity events.
  // `null` = a status with no revision yet; the first revision after it is a
  // change too (the box may have been read before the first queue batch).
  const queueKey = status === undefined ? undefined : (status.queueRevision ?? null);
  /** `undefined` until the first status is seen: that one is the baseline. */
  const lastQueueKey = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (queueKey === undefined || pr === null) return;
    if (lastQueueKey.current !== undefined && lastQueueKey.current !== queueKey) {
      void boxClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    }
    lastQueueKey.current = queueKey;
  }, [queueKey, pr, boxClient]);

  // §3.4: a head that moved under an open editor collapses it back to step 1,
  // keeping the edited text. Three separate ways that can happen, and the middle
  // one is the one this box originally missed:
  //
  //   * the poller reports drift (`ui.headMoved`);
  //   * the box's own payload came back describing a DIFFERENT head than the one
  //     the editor was opened for — after a 409 `head_moved` and its refetch, the
  //     poller may report no drift at all, because the failed mutation reseeded
  //     its baseline. Without this, Confirm stayed live and the second click
  //     merged a head whose diff was never in the session;
  const stale = ui.headMoved || (payload !== undefined && headMovedUnderEditor(payload, ui));
  useEffect(() => {
    if (stale) collapse();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `collapse` is stable in effect; re-running on its identity would loop
  }, [stale]);

  // The server stopped offering the confirmed action, or offers it under a
  // different pin (async-merge §4.1): the confirmation describes something that
  // is no longer on offer, so it shuts and says the target changed.
  const confirmStale =
    payload !== undefined &&
    ui.expanded &&
    ui.snapshot !== null &&
    !snapshotStillValid(payload, ui.snapshot);
  useEffect(() => {
    if (confirmStale) retarget();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above
  }, [confirmStale]);

  // Bypass consent lapses with its offer — a changed blocker re-pins it — even
  // while collapsed (§4.3); and with any head change, pin or no pin.
  const consentLapsed =
    payload !== undefined && ui.bypassConsentPin !== null && !bypassConsentValid(payload, ui);
  useEffect(() => {
    if (consentLapsed) set({ bypassConsentPin: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `set` is stable in effect
  }, [consentLapsed]);
  const headRefOid = payload?.headRefOid;
  const consentHead = useRef(headRefOid);
  useEffect(() => {
    if (consentHead.current !== undefined && consentHead.current !== headRefOid) {
      set({ bypassConsentPin: null });
    }
    consentHead.current = headRefOid;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above
  }, [headRefOid]);

  // §2: only one big-action surface is armed at a time. Opening the review
  // drawer collapses an expanded merge box (the edited text is kept in state).
  useEffect(() => {
    if (drawerOpen) collapse();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above
  }, [drawerOpen]);

  // Escape collapses the confirm step before it closes anything else — the safe
  // direction — via the shared stack, so it peels this layer off first.
  useEffect(() => {
    if (!ui.expanded) return undefined;
    return pushDismissible(collapse);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above
  }, [ui.expanded]);

  const view = useMemo(
    () =>
      payload === undefined || session === undefined || pr === null
        ? null
        : mergeBoxView(
            payload,
            ui,
            {
              owner: pr.owner,
              repo: pr.repo,
              number: pr.number,
              commitCount: session.commits.length,
              queueEstimateSeconds: status?.queueEstimateSeconds ?? null,
            },
            operations,
          ),
    [payload, session, pr, ui, operations],
  );

  // When a running op's notice replaces the start button the user was on, focus
  // follows it rather than dropping to the document (§4.4). Read during render,
  // while the start button is still mounted: by the effect it is gone.
  const noticeRef = useRef<HTMLDivElement | null>(null);
  const startWasFocused = useRef(false);
  // oxlint-disable-next-line react-hooks/refs -- a DOM fact captured before the commit removes the button
  startWasFocused.current =
    startRef.current !== null && document.activeElement === startRef.current;
  const startHidden = view?.startHidden ?? false;
  useEffect(() => {
    if (startHidden && startWasFocused.current) noticeRef.current?.focus();
  }, [startHidden]);

  if (pr === null || view === null || payload === undefined) {
    // No box to render. The op records outlive it: an unknown outcome or a
    // failure still has to be seen (and dismissed) when GitHub can't be asked
    // for a fresh box (§3.6). A failed read — thrown, or answered as
    // `boxError` — says so with Retry. A merged/closed PR whose box query is
    // disabled gets nothing here: its strip comes from the timeline and the
    // header chip, and a half box would be worse than none.
    const notice = pr === null ? null : operationNotices(operations, pr);
    const boxError = query.data?.boxError?.error ?? null;
    const failure =
      boxError ?? (query.error ? (query.error instanceof Error ? query.error.message : "") : null);
    if (notice === null && failure === null) return null;
    const error =
      failure === null ? null : (
        <div className="merge-box-error" role="status">
          <span>Couldn&apos;t load the merge box{failure === "" ? "" : ` — ${failure}`}.</span>
          <button type="button" className="btn" onClick={() => void query.refetch()}>
            Retry
          </button>
        </div>
      );
    return (
      <section className="merge-box" aria-label={pr === null ? "Merge" : `Merge #${pr.number}`}>
        {notice !== null && <MergeOperationNoticeView notice={notice} />}
        {error}
      </section>
    );
  }

  const confirm = async (): Promise<void> => {
    try {
      if (view.presentation?.route === "auto") {
        await enableAutoMerge(autoMergeRequestFor(payload, ui));
      } else {
        await mergePullRequest(mergeRequestFor(payload, ui, newClientToken()));
      }
      collapse();
    } catch (error) {
      // `mergePullRequest`/`enableAutoMerge` already toasted and invalidated the box.
      // The editor deliberately stays expanded with the user's text: a refusal is a
      // state they may want to act on, not a reason to lose what they wrote (§4.3).
      // Except `confirm_changed`: the confirmation no longer matches the offer, so
      // it shuts NOW — not when a reread lands, which may never happen (§4.1).
      if (error instanceof ApiError && error.code === "confirm_changed") retarget();
    }
  };

  const splitShown =
    !view.startHidden &&
    view.kind === "merge" &&
    (view.selectedAction !== null || view.bypass.offered || payload.autoMerge === null);
  const bypassShown =
    !view.startHidden && view.bypass.offered && (view.kind === "merge" || view.kind === "queue");
  const presentation = view.presentation;

  return (
    <section className="merge-box" aria-label={`Merge #${pr.number}`}>
      <div className={`merge-strip merge-strip-${view.strip.tone}`} role="status">
        <strong className="merge-strip-headline">{view.strip.headline}</strong>
        {view.strip.detail !== null && (
          <span className="merge-strip-detail">{view.strip.detail}</span>
        )}
      </div>

      {view.autoMergeNotice !== null && (
        <div className="merge-note merge-auto-merge">
          <span>{view.autoMergeNotice}</span>
          {view.autoMergeDetail !== null && (
            <span className="merge-auto-merge-sub">{view.autoMergeDetail}</span>
          )}
        </div>
      )}
      {view.staleNotice !== null && (
        <div className={`merge-note merge-stale ${styles["merge-stale-row"]}`}>
          <span>{view.staleNotice}</span>
          {view.canRefreshStaleHead && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={refreshing}
              onClick={() => void refresh(pr)}
            >
              <ButtonProgress
                busy={refreshing}
                idleLabel={REFRESH_STALE_BUTTON}
                busyLabel={REFRESH_STALE_BUSY}
              />
            </button>
          )}
        </div>
      )}
      {view.targetChangedNotice !== null && (
        <div className="merge-note merge-stale" role="status">
          {view.targetChangedNotice}
        </div>
      )}
      {view.operationNotice !== null && (
        <MergeOperationNoticeView notice={view.operationNotice} noticeRef={noticeRef} />
      )}
      {view.notice !== null && <div className="merge-note merge-locked">{view.notice}</div>}
      {view.queueNotice !== null && (
        <div className="merge-note merge-queue">{view.queueNotice}</div>
      )}

      {view.kind === "post-merge" && view.branch?.kind === "button" && (
        <div className="merge-actions">
          <button
            type="button"
            className="btn"
            disabled={deleting}
            onClick={() => void deleteHeadBranch()}
          >
            <ButtonProgress
              busy={deleting}
              idleLabel={DELETE_BRANCH_BUTTON}
              busyLabel="Deleting…"
            />
          </button>
        </div>
      )}
      {view.kind === "post-merge" && view.branch?.kind === "note" && (
        <div className="merge-note">{view.branch.text}</div>
      )}

      {view.canDisableAutoMerge && (
        <div className="merge-actions">
          <button
            type="button"
            className="btn merge-disable-auto"
            disabled={autoMergeBusy}
            onClick={() => void disableAutoMerge()}
          >
            <ButtonProgress
              busy={autoMergeBusy}
              idleLabel={view.disableAutoMergeLabel}
              busyLabel="Disabling…"
            />
          </button>
        </div>
      )}
      {view.canDequeue && (
        <div className="merge-actions">
          {/* Immediate, no confirm step — GitHub's own Remove from queue (§4.7). */}
          <button
            type="button"
            className="btn merge-dequeue"
            disabled={dequeueBusy}
            onClick={() => void dequeueFromMergeQueue()}
          >
            <ButtonProgress
              busy={dequeueBusy}
              idleLabel={REMOVE_FROM_QUEUE}
              busyLabel="Removing…"
            />
          </button>
        </div>
      )}

      {view.updateBranch !== null && (
        <BranchWriteRow
          notice={view.updateBranch}
          disabled={branchWriteBusy}
          busy={updateBusy}
          idleLabel={UPDATE_BRANCH_METHOD_COPY[updateMethod].button}
          busyLabel={UPDATE_BRANCH_BUSY}
          onClick={() => void updateBranch(updateMethod, payload).catch(() => {})}
          caretMenu={
            <MethodMenu
              options={[
                {
                  key: "MERGE",
                  title: UPDATE_BRANCH_METHOD_COPY.MERGE.title,
                  explainer: UPDATE_BRANCH_METHOD_COPY.MERGE.explainer,
                  selected: updateMethod === "MERGE",
                },
                {
                  key: "REBASE",
                  title: UPDATE_BRANCH_METHOD_COPY.REBASE.title,
                  explainer: UPDATE_BRANCH_METHOD_COPY.REBASE.explainer,
                  selected: updateMethod === "REBASE",
                },
              ]}
              disabled={branchWriteBusy}
              onPick={(method) => setUpdateMethod(method)}
              triggerAriaLabel="Choose an update method"
              menuAriaLabel="Update method"
            />
          }
        />
      )}

      {view.stackRebase !== null && (
        <BranchWriteRow
          notice={view.stackRebase}
          disabled={branchWriteBusy}
          busy={rebaseBusy}
          idleLabel={REBASE_STACK_BUTTON}
          busyLabel={REBASE_STACK_BUSY}
          onClick={() => void rebaseStack(payload).catch(() => {})}
        />
      )}

      {bypassShown && (
        <label className="merge-bypass">
          <input
            type="checkbox"
            checked={view.bypass.checked}
            onChange={(event) => {
              // Toggling while expanded shuts the confirmation and restarts its
              // arming: the user confirms what the button now says (§4.3).
              if (ui.expanded) collapse();
              const offer = payload.startActions.find((start) => start.action === "bypass_merge");
              set({ bypassConsentPin: event.target.checked ? (offer?.pin ?? null) : null });
            }}
          />
          {view.bypass.label}
        </label>
      )}

      {splitShown &&
        (() => {
          const hasCaret = (presentation?.caret ?? true) && view.methods.length >= 2;
          const startBtn = (
            <button
              type="button"
              className={`btn ${presentation?.danger ? "btn-danger" : "btn-primary"}${
                hasCaret ? " merge-start" : ""
              }`}
              ref={startRef}
              // `view.canStart` already folds in `!ui.busy`, which covers merge,
              // auto-merge, update-branch, rebase-stack, and session refresh.
              disabled={!view.canStart}
              onClick={() => {
                if (view.selectedAction === null) return;
                // Step 1 captures the offer; Confirm sends its pin (§4.1).
                const offer = payload.startActions.find(
                  (start) => start.action === view.selectedAction,
                );
                if (offer === undefined) return;
                expand(payload.headRefOid, {
                  prKey: `${pr.owner}/${pr.repo}#${pr.number}`,
                  action: offer.action,
                  pin: offer.pin,
                });
              }}
            >
              {presentation?.buttonLabel ?? MERGE_METHOD_COPY[view.selected].button}
            </button>
          );
          return (
            <>
              {/* Step 1. Expands only — nothing here sends a request. */}
              <div className="merge-actions">
                {view.disabledReason !== null ? (
                  <Tooltip content={view.disabledReason}>{startBtn}</Tooltip>
                ) : (
                  startBtn
                )}
                {hasCaret && (
                  <MethodMenu
                    options={view.methods.map((row) => ({
                      key: row.method,
                      title: row.title,
                      explainer: row.explainer,
                      selected: row.selected,
                    }))}
                    disabled={ui.busy}
                    onPick={(method) => set({ method })}
                  />
                )}
              </div>
              <div className="merge-explainer">{view.explainer}</div>

              {view.branch?.kind === "checkbox" && (
                <label className="merge-delete-branch">
                  <input
                    type="checkbox"
                    checked={view.branch.checked}
                    onChange={(event) => set({ deleteBranch: event.target.checked })}
                  />
                  {view.branch.label}
                </label>
              )}
              {view.branch?.kind === "note" && <div className="merge-note">{view.branch.text}</div>}

              {ui.expanded && presentation !== null && (
                <div className="merge-expanded">
                  {view.editor !== null && (
                    <CommitMessageEditor
                      editor={view.editor}
                      onEdit={(patch) =>
                        set({
                          edits: {
                            ...ui.edits,
                            [view.selected]: { ...ui.edits[view.selected], ...patch },
                          },
                        })
                      }
                      onReset={() => set({ edits: { ...ui.edits, [view.selected]: {} } })}
                    />
                  )}
                  {view.editorNote !== null && (
                    <div className="merge-note merge-stack-note">{view.editorNote}</div>
                  )}
                  {view.bypass.scopeLine !== null && (
                    <div className="merge-note merge-bypass-scope">{view.bypass.scopeLine}</div>
                  )}
                  {/* Step 2, LAST in the DOM and at the bottom of the expanded
                  editor — never where step 1 was. The second click of a
                  double-click lands in the title input above, not here. */}
                  <div className="merge-confirm-row">
                    <button type="button" className="btn btn-ghost" onClick={collapse}>
                      {CANCEL}
                    </button>
                    <span className="merge-target">{view.targetLine}</span>
                    {view.stackMergeNumbers !== null && (
                      <span className="merge-stack-numbers">{view.stackMergeNumbers}</span>
                    )}
                    {/* Confirm is the LAST button in the box (§4.6). */}
                    <button
                      type="button"
                      className={`btn ${presentation.danger ? "btn-danger" : "btn-primary"} merge-confirm`}
                      aria-label={presentation.confirmAccessibleName}
                      // `aria-disabled` (not `disabled`) during the arming window:
                      // the button must not visibly flicker between disabled and
                      // enabled states 300ms apart, and the click is refused by the
                      // handler regardless. Once armed, `data-blocked` dims the
                      // button when a real blocker (offline, empty title, refetch)
                      // keeps confirmation unavailable.
                      aria-disabled={!view.canConfirm || branchWriteBusy}
                      data-blocked={
                        ui.armed && !view.canConfirm && !branchWriteBusy ? "true" : undefined
                      }
                      onClick={() => {
                        if (!view.canConfirm || branchWriteBusy) return;
                        void confirm();
                      }}
                    >
                      {/* `ButtonProgress`, not a bare ternary: it carries the spinner AND
                      registers with `busyAnnouncer`, so a screen-reader user hears
                      that an irreversible action is running rather than watching a
                      label they cannot see change. Of every button in purr, this is
                      the one where that matters most. */}
                      <ButtonProgress
                        busy={ui.busy}
                        idleLabel={presentation.confirmLabel}
                        busyLabel={presentation.route === "auto" ? "Enabling…" : "Merging…"}
                      />
                    </button>
                  </div>
                </div>
              )}
            </>
          );
        })()}
    </section>
  );
};
