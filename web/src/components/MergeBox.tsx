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

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Menu } from "@base-ui/react";

import {
  deleteHeadBranch,
  disableAutoMerge,
  enableAutoMerge,
  mergePullRequest,
} from "../actions.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { autoMergeKey, deleteBranchKey, mergeKey, useInflight } from "../lib/inflight.ts";
import {
  autoMergeRequestFor,
  headMovedUnderEditor,
  initialMergeBoxUi,
  mergeBoxView,
  mergeRequestFor,
  type MergeBoxUi,
  type MergeBoxView,
} from "../lib/mergeBox.ts";
import {
  AUTO_MERGE_REQUIREMENTS_NOTE,
  CANCEL,
  COMMIT_MESSAGE_LABEL,
  COMMIT_TITLE_LABEL,
  DELETE_BRANCH_BUTTON,
  DISABLE_AUTO_MERGE_BUTTON,
  RESET_TO_DEFAULT,
} from "../lib/mergeCopy.ts";
import { mergeBoxKey, useChecks, useMergeBox, useSession, useStatus } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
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
const MethodMenu = ({
  view,
  onPick,
  disabled,
}: {
  view: MergeBoxView;
  onPick: (method: MergeBoxView["selected"]) => void;
  disabled: boolean;
}): ReactNode => {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    return pushDismissible(() => setOpen(false));
  }, [open]);

  // A repo with one allowed method has nothing to choose between — GitHub hides
  // the caret entirely rather than opening a one-row menu.
  if (view.methods.length < 2) return null;

  const pick = (method: MergeBoxView["selected"]): void => {
    setOpen(false);
    onPick(method);
  };

  return (
    <div className={styles["merge-method-menu"]}>
      <Menu.Root open={open} onOpenChange={setOpen}>
        <Menu.Trigger
          type="button"
          className={`btn ${styles["merge-caret"]}`}
          aria-haspopup="menu"
          aria-label="Choose a merge method"
          disabled={disabled}
        >
          ▾
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="bottom" align="end" sideOffset={4}>
            <Menu.Popup
              className={styles["merge-method-list"]}
              role="menu"
              aria-label="Merge method"
            >
              {view.methods.map((row) => (
                <Menu.Item
                  key={row.method}
                  className={styles["merge-method-option"]}
                  role="menuitem"
                  aria-checked={row.selected}
                  onClick={() => pick(row.method)}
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

/**
 * The box's own component state, plus the derived flags the view-model needs.
 *
 * `refetching` rides in from the caller rather than being read here: the box query
 * is already owned by `MergeBox` (one `useQuery` per box, not two), and Confirm's
 * re-arm has to key off THAT query's settle, not a second subscription to it.
 */
const useMergeBoxUi = (
  refetching: boolean,
): {
  ui: MergeBoxUi;
  set: (patch: Partial<MergeBoxUi>) => void;
  expand: (headRefOid: string) => void;
  collapse: () => void;
} => {
  const [own, setOwn] = useState(initialMergeBoxUi);
  const pr = useUi((state) => state.pr);
  const mergeBusy = useInflight(pr ? mergeKey(pr) : null);
  const autoMergeBusy = useInflight(pr ? autoMergeKey(pr) : null);
  const busy = mergeBusy || autoMergeBusy;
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
  const expand = (headRefOid: string): void => {
    setOwn((current) => ({
      ...current,
      expanded: true,
      armed: false,
      openedForHeadOid: headRefOid,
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
  const collapse = (): void => {
    if (armTimer.current !== null) clearTimeout(armTimer.current);
    setOwn((current) => ({ ...current, expanded: false, armed: false }));
  };

  return {
    ui: { ...own, busy, online, headMoved, refetching },
    set: (patch) => setOwn((current) => ({ ...current, ...patch })),
    expand,
    collapse,
  };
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
  const checks = useChecks().data;
  const status = useStatus().data;
  const deleting = useInflight(pr ? deleteBranchKey(pr) : null);
  const autoMergeBusy = useInflight(pr ? autoMergeKey(pr) : null);

  // `m`'s destination. A nonce, not a boolean: switching to a tab whose pane is
  // already open must not steal the keyboard (see `mergeFocusNonce` in store.ts).
  const focusNonce = useUi((state) => state.mergeFocusNonce);
  const startRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (focusNonce > 0) startRef.current?.focus();
  }, [focusNonce]);

  // The poller's state wins over the session's snapshot, exactly as the header's
  // own status chip does — that is what lets a merge (or someone else's) flip
  // this box without a session rebuild.
  const prState = checks?.prState ?? session?.pr.state ?? "OPEN";
  const query = useMergeBox({ open: conversationOpen });
  const payload = query.data;
  // `isFetching`, not `isLoading`: a REFETCH of an already-loaded box is exactly
  // the case Confirm must not be live through (§4.3).
  const { ui, set, expand, collapse } = useMergeBoxUi(query.isFetching);

  // Refetch when the poller's `updatedAt` moves: a push, a check, a base merge,
  // anything that could change mergeability. Never on the 30s loop itself — the
  // box read costs a real GraphQL call (§4.1).
  const updatedAt = status?.updatedAt;
  const lastSeen = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (updatedAt === undefined || pr === null) return;
    if (lastSeen.current !== undefined && lastSeen.current !== updatedAt) {
      void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    }
    lastSeen.current = updatedAt;
  }, [updatedAt, pr]);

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
  //   * the gate stopped allowing a merge, so the user must re-read the strip.
  const stale =
    ui.headMoved ||
    (payload !== undefined && !payload.canMerge) ||
    (payload !== undefined && headMovedUnderEditor(payload, ui));
  useEffect(() => {
    if (stale) collapse();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `collapse` is stable in effect; re-running on its identity would loop
  }, [stale]);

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
        : mergeBoxView(payload, ui, {
            owner: pr.owner,
            repo: pr.repo,
            number: pr.number,
            commitCount: session.commits.length,
            // The poller's state, preferred over the payload's: the moment a merge
            // lands the two disagree for as long as the box's own refetch takes,
            // and offering **Squash and merge** on a PR the header already shows as
            // merged is the wrong side of that gap to be on.
            observedPrState: prState,
          }),
    [payload, session, pr, ui, prState],
  );

  if (pr === null || view === null || payload === undefined) {
    // A merged/closed PR whose box query is disabled still deserves the strip,
    // but it comes from the timeline and the header chip rather than from here —
    // rendering a half box would be worse than rendering none.
    return query.error ? (
      <div className="merge-box merge-box-error" role="status">
        <span>
          Couldn&apos;t load the merge box
          {query.error instanceof Error ? ` — ${query.error.message}` : ""}.
        </span>
        <button type="button" className="btn" onClick={() => void query.refetch()}>
          Retry
        </button>
      </div>
    ) : null;
  }

  const confirm = async (): Promise<void> => {
    try {
      if (view.isAutoMerge) {
        await enableAutoMerge(autoMergeRequestFor(payload, ui));
      } else {
        await mergePullRequest(mergeRequestFor(payload, ui));
      }
      collapse();
    } catch {
      // `mergePullRequest`/`enableAutoMerge` already toasted and invalidated the box.
      // The editor deliberately stays expanded with the user's text: a refusal is a
      // state they may want to act on, not a reason to lose what they wrote (§4.3).
    }
  };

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
          <span className="merge-auto-merge-sub">{AUTO_MERGE_REQUIREMENTS_NOTE}</span>
        </div>
      )}
      {view.staleNotice !== null && (
        <div className="merge-note merge-stale">{view.staleNotice}</div>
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

      {view.kind === "merge" && view.canDisableAutoMerge && (
        <div className="merge-actions">
          <button
            type="button"
            className="btn merge-disable-auto"
            disabled={autoMergeBusy}
            onClick={() => void disableAutoMerge()}
          >
            <ButtonProgress
              busy={autoMergeBusy}
              idleLabel={DISABLE_AUTO_MERGE_BUTTON}
              busyLabel="Disabling…"
            />
          </button>
        </div>
      )}

      {view.kind === "merge" && (payload.autoMerge === null || payload.canMerge) && (
        <>
          {/* Step 1. Expands only — nothing here sends a request. */}
          <div className="merge-actions">
            <Tooltip content={view.disabledReason ?? view.explainer}>
              <button
                type="button"
                className="btn btn-primary merge-start"
                ref={startRef}
                disabled={!view.canStart}
                onClick={() => expand(payload.headRefOid)}
              >
                {view.buttonLabel}
              </button>
            </Tooltip>
            <MethodMenu view={view} disabled={ui.busy} onPick={(method) => set({ method })} />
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

          {ui.expanded && (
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
              {/* Step 2, LAST in the DOM and at the bottom of the expanded
                  editor — never where step 1 was. The second click of a
                  double-click lands in the title input above, not here. */}
              <div className="merge-confirm-row">
                <button
                  type="button"
                  className="btn btn-primary merge-confirm"
                  aria-label={view.confirmAccessibleName}
                  // `aria-disabled` (not `disabled`) during the arming window:
                  // the button must not visibly flicker between disabled and
                  // enabled states 300ms apart, and the click is refused by the
                  // handler regardless.
                  aria-disabled={!view.canConfirm}
                  onClick={() => {
                    if (!view.canConfirm) return;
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
                    idleLabel={view.confirmLabel}
                    busyLabel={view.isAutoMerge ? "Enabling…" : "Merging…"}
                  />
                </button>
                <button type="button" className="btn btn-ghost" onClick={collapse}>
                  {CANCEL}
                </button>
                <span className="merge-target">{view.targetLine}</span>
                {view.stackMergeNumbers !== null && (
                  <span className="merge-stack-numbers">{view.stackMergeNumbers}</span>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
};
