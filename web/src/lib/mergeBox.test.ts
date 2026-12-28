// The merge box's pure view-model (`lib/mergeBox.ts`) and its copy
// (`lib/mergeCopy.ts`) — the layer between the server's facts and the DOM.
// No React, no fetch: every case here is a payload plus a UI state in, a view out.
//
// The load-bearing assertions are the DISABLED ones. This view-model is the last
// thing before an irreversible action's button, and the server re-checks its own
// gate regardless (§3.7) — so what matters here is that no combination of UI state
// makes `canConfirm` true when it should not be, and that the reason is always
// stated rather than left for the user to infer.

import { describe, expect, it } from "vitest";

import {
  autoMergeRequestFor,
  bypassConsentValid,
  editorValues,
  initialMergeBoxUi,
  mergeBoxView,
  mergeRequestFor,
  operationNotices,
  selectedMethod,
  snapshotStillValid,
  type MergeBoxUi,
} from "./mergeBox.ts";
import {
  BYPASS_BUTTON,
  BYPASS_CONFIRM,
  CONFIRM_MERGE_WHEN_READY,
  ENQUEUE_EXPLAINER,
  MERGE_WHEN_READY,
  QUEUED_HEADLINE,
  QUEUE_WRITES_MESSAGES,
  WHEN_READY_EXPLAINER,
  WILL_QUEUE_WHEN_READY,
  MERGE_DISABLED_HERE,
  MERGE_METHOD_COPY,
  NO_WRITE_ACCESS,
  OFFLINE_MERGE_DISABLED,
  OUT_OF_DATE_HEADLINE,
  bypassScopeLine,
  checkCountsText,
  mergeFailed,
  mergeStripCopy,
  outOfDateDetail,
  outcomeUnknown,
  queueBehindDetail,
  queuedDetail,
  stackTopLayerNote,
  stackWhenReady,
} from "./mergeCopy.ts";
import { makeMergeBox, mergePrContext, restingMergeUi } from "../test/fixtures.tsx";
import type {
  MergeBoxPayload,
  MergeGate,
  MergeOperationView,
  MergeStackInfo,
  MergeStartOffer,
} from "@purr/api-types";

/** A stack whose bottom layer (#1005) and #1099 are unmerged below this PR
 * (#7, position 3) — the default `merging`/`blockedBy` here describe #7 as
 * clear to merge; individual tests override `blockedBy`/`merging` as needed. */
const makeStack = (overrides: Partial<MergeStackInfo> = {}): MergeStackInfo => ({
  number: 42,
  size: 3,
  position: 3,
  baseRefName: "master",
  merging: [1005, 1099, 7],
  blockedBy: [],
  complete: true,
  mergeSet: [1005, 1099, 7].map((n) => ({
    number: n,
    nodeId: `PR_${n}`,
    headOid: `${n}`.padEnd(40, "0"),
  })),
  ...overrides,
});

const view = (
  payload = makeMergeBox(),
  ui: Partial<MergeBoxUi> = {},
  pr: Parameters<typeof mergeBoxView>[2] = mergePrContext,
  operations: MergeOperationView[] = [],
): ReturnType<typeof mergeBoxView> => mergeBoxView(payload, restingMergeUi(ui), pr, operations);

/** What step 1 records for an offer — the fixture box offers `merge` as `pin-merge`. */
const captured = (
  action: MergeStartOffer["action"] = "merge",
  pin = `pin-${action}`,
): MergeBoxUi["snapshot"] => ({ prKey: "octo/purr#7", action, pin });

describe("the split button's own state", () => {
  it("is live on a CLEAN PR with write access, online, nothing in flight", () => {
    const box = view();
    expect(box.kind).toBe("merge");
    expect(box.canStart).toBe(true);
    expect(box.disabledReason).toBeNull();
    expect(box.presentation?.buttonLabel).toBe("Squash and merge");
  });

  it("never allows Confirm before step 1 has been taken", () => {
    // Step 1 only expands; it sends nothing. So a collapsed box has no sender at
    // all, regardless of everything else being ready.
    expect(view().canConfirm).toBe(false);
    expect(
      view(makeMergeBox(), { expanded: true, armed: true, snapshot: captured() }).canConfirm,
    ).toBe(true);
  });

  it("never allows Confirm inside the arming window", () => {
    // §3.1's belt and braces for a touchpad reporting two clicks around a layout
    // shift: expanded but not yet armed cannot send.
    expect(view(makeMergeBox(), { expanded: true, armed: false }).canConfirm).toBe(false);
  });

  it("never allows Confirm when the head moved under the open editor (M21)", () => {
    // The dedicated view-model case for `canConfirm`'s `!headMovedUnderEditor` term.
    // The component-level tests exercise it through a real refetch, which also trips
    // the collapse effect — so a mutant that deleted only this term survived them:
    // the box collapsed for other reasons and the assertion never reached Confirm.
    // Here the UI state says "expanded, armed, and opened for a DIFFERENT head",
    // which is precisely the combination the term exists to refuse.
    const moved = mergeBoxView(
      makeMergeBox({ headRefOid: "b".repeat(40) }),
      restingMergeUi({ expanded: true, armed: true, openedForHeadOid: "a".repeat(40) }),
      mergePrContext,
    );
    expect(moved.canConfirm).toBe(false);
    expect(moved.disabledReason).toMatch(/New commits since this box was opened/);
    // Step 1 stays live: pressing it again is how the user accepts the new head.
    expect(moved.canStart).toBe(true);
  });

  it("allows Confirm once the editor is reopened on the CURRENT head", () => {
    // The other direction, so the case above cannot pass by disabling everything.
    const current = mergeBoxView(
      makeMergeBox({ headRefOid: "b".repeat(40) }),
      restingMergeUi({
        expanded: true,
        armed: true,
        openedForHeadOid: "b".repeat(40),
        snapshot: captured(),
      }),
      mergePrContext,
    );
    expect(current.canConfirm).toBe(true);
    expect(current.disabledReason).toBeNull();
  });

  it("never allows Confirm while a merge is already in flight", () => {
    // The same fact `runExclusive` enforces, read by the button — so "busy" and
    // "a duplicate is impossible" cannot disagree (§3.2).
    expect(view(makeMergeBox(), { expanded: true, armed: true, busy: true }).canConfirm).toBe(
      false,
    );
    expect(view(makeMergeBox(), { busy: true }).canStart).toBe(false);
  });

  it("disables both steps offline, with GitHub's own reason stated", () => {
    const box = view(makeMergeBox(), { expanded: true, armed: true, online: false });
    expect(box.canStart).toBe(false);
    expect(box.canConfirm).toBe(false);
    expect(box.disabledReason).toBe(OFFLINE_MERGE_DISABLED);
  });

  it("disables both steps when the head moved under the open editor", () => {
    // §3.4: the box was computed for a head that is no longer current, so its
    // commit count, default message and status strip all describe the wrong thing.
    const box = view(makeMergeBox(), { expanded: true, armed: true, headMoved: true });
    expect(box.canConfirm).toBe(false);
    expect(box.staleNotice).toMatch(/New commits since this box was opened/);
    expect(box.disabledReason).toBe(box.staleNotice);
  });

  it("refuses every gate the server refuses, and says which", () => {
    const refusing: MergeGate[] = ["blocked", "behind", "dirty", "unknown", "draft"];
    for (const gate of refusing) {
      const box = view(makeMergeBox({ gate, canMerge: false }), { expanded: true, armed: true });
      expect(box.canStart, gate).toBe(false);
      expect(box.canConfirm, gate).toBe(false);
      expect(box.disabledReason, gate).not.toBeNull();
    }
  });

  it("stays enabled on UNSTABLE, as GitHub does, with the checks warning kept", () => {
    // A failing NON-required check is `UNSTABLE`; a failing REQUIRED one makes the
    // state `BLOCKED` instead. Refusing here would be stricter than GitHub in a way
    // users would read as purr being broken.
    const box = view(
      makeMergeBox({
        gate: "unstable",
        mergeStateStatus: "UNSTABLE",
        checkCounts: { success: 3, failure: 1, pending: 2 },
      }),
      { expanded: true, armed: true, snapshot: captured() },
    );
    expect(box.canConfirm).toBe(true);
    expect(box.strip.headline).toBe("Some checks were not successful");
    expect(box.strip.detail).toContain("1 failing, 2 pending checks");
    expect(box.strip.tone).toBe("warning");
  });
});

describe("permission, the kill switch and lifecycle", () => {
  it("renders read-only with GitHub's copy for a viewer without write access", () => {
    const box = view(makeMergeBox({ writeAccess: false }));
    expect(box.kind).toBe("read-only");
    expect(box.notice).toBe(NO_WRITE_ACCESS);
    expect(box.canStart).toBe(false);
    // The strip still says what the branch state is — the box informs, it just
    // offers nothing (§2).
    expect(box.strip.headline).toBe("This branch has no conflicts with the base branch");
  });

  it("renders read-only for PURR_NO_MERGE, ahead of every other reason", () => {
    // A machine that doesn't merge doesn't merge — this outranks even being
    // offline, because it is not going to change on reconnect.
    const box = view(makeMergeBox({ mergeDisabled: true }), { online: false });
    expect(box.kind).toBe("read-only");
    expect(box.notice).toBe(MERGE_DISABLED_HERE);
    expect(box.disabledReason).toBe(MERGE_DISABLED_HERE);
  });

  it("renders the post-merge state from the payload's own prState", () => {
    const box = view(makeMergeBox({ prState: "MERGED", gate: "merged", canMerge: false }));
    expect(box.kind).toBe("post-merge");
    expect(box.strip.headline).toBe("Pull request successfully merged and closed");
    expect(box.strip.detail).toContain("the widgets branch can be safely deleted");
    expect(box.branch).toEqual({ kind: "button", label: "Delete branch" });
    // No stale warning after a merge — the head moving is no longer the user's
    // problem.
    expect(
      view(makeMergeBox({ prState: "MERGED", gate: "merged" }), { headMoved: true }).staleNotice,
    ).toBeNull();
  });

  it("shows no target-changed notice under a merged box", () => {
    const merged = makeMergeBox({ prState: "MERGED", gate: "merged", canMerge: false });
    expect(view(merged, { targetChanged: true }).targetChangedNotice).toBeNull();
    expect(view(makeMergeBox(), { targetChanged: true }).targetChangedNotice).not.toBeNull();
  });

  it("renders a closed PR read-only rather than as a disabled merge button", () => {
    // Offering a greyed-out "Squash and merge" would suggest a gesture purr has
    // none for; reopening is a PR edit, outside the sanctioned scope.
    const box = view(makeMergeBox({ prState: "CLOSED", gate: "closed", canMerge: false }));
    expect(box.kind).toBe("read-only");
    expect(box.strip.headline).toBe("This pull request is closed");
    expect(
      view(makeMergeBox({ prState: "CLOSED", gate: "closed", canMerge: false }), {
        headMoved: true,
      }).staleNotice,
    ).toBeNull();
  });

  it("derives canRefreshStaleHead only for online actionable boxes with poller headMoved", () => {
    expect(view(makeMergeBox(), { headMoved: true, online: true }).canRefreshStaleHead).toBe(true);
    expect(view(makeMergeBox(), { headMoved: true, online: false }).canRefreshStaleHead).toBe(
      false,
    );
    expect(
      view(makeMergeBox({ headRefOid: "b".repeat(40) }), {
        headMoved: false,
        openedForHeadOid: "a".repeat(40),
        online: true,
      }).canRefreshStaleHead,
    ).toBe(false);
    expect(
      view(makeMergeBox({ writeAccess: false }), { headMoved: true, online: true }).staleNotice,
    ).toBeNull();
  });

  it("gives an admin the same refusal as anyone else — no bypass in v1", () => {
    const box = view(
      makeMergeBox({ gate: "blocked", canMerge: false, viewerCanMergeAsAdmin: true }),
      { expanded: true, armed: true },
    );
    expect(box.canConfirm).toBe(false);
  });
});

describe("the method chooser", () => {
  it("offers exactly the repo-allowed methods, with GitHub's explainers", () => {
    const box = view(makeMergeBox({ methods: ["MERGE", "REBASE"], defaultMethod: "MERGE" }));
    expect(box.methods.map((row) => row.method)).toEqual(["MERGE", "REBASE"]);
    expect(box.methods.find((row) => row.method === "MERGE")?.explainer).toBe(
      "All commits from this branch will be added to the base branch via a merge commit.",
    );
    expect(box.selected).toBe("MERGE");
  });

  it("spells the commit count out, singular for one commit", () => {
    expect(view().explainer).toContain("The 1 commit from this branch");
    expect(view(makeMergeBox(), {}, { ...mergePrContext, commitCount: 3 }).explainer).toContain(
      "The 3 commits from this branch",
    );
  });

  it("defaults to GitHub's own per-viewer memory", () => {
    expect(view().selected).toBe("SQUASH");
    expect(selectedMethod(makeMergeBox({ defaultMethod: "REBASE" }), restingMergeUi())).toBe(
      "REBASE",
    );
  });

  it("ignores a selection the repo no longer allows", () => {
    // Repo settings can change under an open box; sending the stale pick would 409
    // with "not allowed on this repository".
    const payload = makeMergeBox({ methods: ["MERGE"], defaultMethod: "MERGE" });
    expect(selectedMethod(payload, restingMergeUi({ method: "SQUASH" }))).toBe("MERGE");
  });

  it("labels Confirm per method, and names the PR in its accessible name", () => {
    for (const method of ["MERGE", "SQUASH", "REBASE"] as const) {
      const box = view(makeMergeBox(), { method, expanded: true, armed: true });
      expect(box.presentation?.confirmLabel).toBe(MERGE_METHOD_COPY[method].confirm);
      // §3.6 + a11y: purr's tab strip shows many PRs, so the confirm's accessible
      // name has to say which one this is.
      expect(box.presentation?.confirmAccessibleName).toContain("#7");
      expect(box.presentation?.confirmAccessibleName).toContain("into main");
    }
  });

  it("states the target in words under Confirm", () => {
    expect(view().targetLine).toBe("widgets → main in octo/purr");
  });
});

describe("the commit message editor", () => {
  it("appears only after step 1", () => {
    expect(view().editor).toBeNull();
    expect(view(makeMergeBox(), { expanded: true })?.editor).not.toBeNull();
  });

  it("defaults to GitHub's own per-method message, verbatim", () => {
    // purr never recomputes GitHub's title/message matrix — it displays what
    // `viewerMergeHeadlineText(mergeType:)` returned (§1.2).
    expect(view(makeMergeBox(), { expanded: true, method: "SQUASH" }).editor).toEqual({
      headline: "Add widgets (#7)",
      body: "Co-authored-by: someone <s@s>",
      dirty: false,
    });
    expect(view(makeMergeBox(), { expanded: true, method: "MERGE" }).editor).toEqual({
      headline: "Merge pull request #7 from octo/widgets",
      body: "Adds **widgets**.",
      dirty: false,
    });
  });

  it("has no editor for REBASE at all", () => {
    // Its commits keep their own messages and the mutation ignores both fields.
    expect(view(makeMergeBox(), { expanded: true, method: "REBASE" }).editor).toBeNull();
  });

  it("keeps per-method edits separate, and marks the edited method dirty", () => {
    const ui = restingMergeUi({
      expanded: true,
      method: "SQUASH",
      edits: { SQUASH: { headline: "my own subject" } },
    });
    const payload = makeMergeBox();
    expect(editorValues(payload, ui, "SQUASH")).toEqual({
      headline: "my own subject",
      // Only the edited field is overridden; the untouched one keeps GitHub's.
      body: "Co-authored-by: someone <s@s>",
      dirty: true,
    });
    // Switching method re-defaults, because that method was never edited (§1.2).
    expect(editorValues(payload, ui, "MERGE")?.dirty).toBe(false);
    expect(editorValues(payload, ui, "MERGE")?.headline).toBe(
      "Merge pull request #7 from octo/widgets",
    );
  });

  it("counts an edit as dirty even when it happens to match the default", () => {
    // Dirty means "the user typed here", which is what keeps a method switch from
    // discarding deliberate work that coincidentally equals GitHub's text.
    const ui = restingMergeUi({
      expanded: true,
      edits: { SQUASH: { headline: "Add widgets (#7)" } },
    });
    expect(editorValues(makeMergeBox(), ui, "SQUASH")?.dirty).toBe(true);
  });
});

describe("what gets sent (WYSIWYG — §1.2/§3.3)", () => {
  it("sends the BOX's head oid, never anything else", () => {
    const payload = makeMergeBox({ headRefOid: "b".repeat(40) });
    expect(mergeRequestFor(payload, restingMergeUi(), "tok-1").expectedHeadOid).toBe(
      "b".repeat(40),
    );
  });

  it("sends the displayed message even when the user never touched it", () => {
    // Omitting it would let GitHub recompute its default at merge time, which
    // differs from the shown text if the PR title changed in between.
    const request = mergeRequestFor(makeMergeBox(), restingMergeUi({ method: "SQUASH" }), "tok-1");
    expect(request.commitHeadline).toBe("Add widgets (#7)");
    expect(request.commitBody).toBe("Co-authored-by: someone <s@s>");
  });

  it("sends the EDITED message when the user changed it", () => {
    const request = mergeRequestFor(
      makeMergeBox(),
      restingMergeUi({
        method: "MERGE",
        edits: { MERGE: { headline: "mine", body: "also mine" } },
      }),
      "tok-1",
    );
    expect(request.commitHeadline).toBe("mine");
    expect(request.commitBody).toBe("also mine");
  });

  it("omits both message fields for REBASE", () => {
    const request = mergeRequestFor(makeMergeBox(), restingMergeUi({ method: "REBASE" }), "tok-1");
    expect(request.method).toBe("REBASE");
    expect("commitHeadline" in request).toBe(false);
    expect("commitBody" in request).toBe(false);
  });

  it("only asks for a branch deletion the box actually offered", () => {
    // A stale checkbox state (the repo turned on auto-delete, or the head is a
    // fork's) must not become a request purr's server then has to refuse.
    const checked = restingMergeUi({ deleteBranch: true });
    expect(mergeRequestFor(makeMergeBox(), checked, "tok-1").deleteBranch).toBe(true);
    const fork = makeMergeBox({
      branchDeletion: {
        automatic: false,
        offered: false,
        headRefDeleted: false,
        fork: true,
        defaultBranch: false,
      },
    });
    expect(mergeRequestFor(fork, checked, "tok-1").deleteBranch).toBe(false);
  });
});

describe("the branch affordance (§1.7)", () => {
  it("offers an UNCHECKED checkbox by default", () => {
    // GitHub's own post-merge UI is a button, not an automatic deletion, so opt-in
    // is the faithful default.
    expect(view().branch).toEqual({
      kind: "checkbox",
      label: "Delete branch after merging",
      checked: false,
    });
  });

  it("replaces the checkbox with a note when the repo deletes the branch itself", () => {
    const box = view(
      makeMergeBox({
        branchDeletion: {
          automatic: true,
          offered: false,
          headRefDeleted: false,
          fork: false,
          defaultBranch: false,
        },
      }),
    );
    expect(box.branch).toEqual({
      kind: "note",
      text: "GitHub will delete widgets after merging (repository setting).",
    });
  });

  it("offers nothing for a fork head", () => {
    expect(
      view(
        makeMergeBox({
          branchDeletion: {
            automatic: false,
            offered: false,
            headRefDeleted: false,
            fork: true,
            defaultBranch: false,
          },
        }),
      ).branch,
    ).toBeNull();
  });

  it("says the branch is gone once it is", () => {
    const box = view(
      makeMergeBox({
        prState: "MERGED",
        gate: "merged",
        branchDeletion: {
          automatic: false,
          offered: false,
          headRefDeleted: true,
          fork: false,
          defaultBranch: false,
        },
      }),
    );
    expect(box.branch).toEqual({ kind: "note", text: "widgets was deleted." });
  });
});

describe("queue and auto-merge", () => {
  it("replaces the split button with the queue banner", () => {
    const box = view(makeMergeBox({ queueTarget: true }));
    expect(box.kind).toBe("queue");
    expect(box.queueNotice).toBe("This repository merges main through a merge queue");
    expect(box.canStart).toBe(false);
    expect(box.canConfirm).toBe(false);
  });

  it("adds the position when the PR is already queued", () => {
    const box = view(
      makeMergeBox({ queueTarget: true, inQueue: { position: 3, state: "QUEUED" } }),
    );
    expect(box.strip.detail).toContain("Position 3 in the main merge queue");
  });

  it("reports auto-merge without blocking a manual merge", () => {
    const box = view(
      makeMergeBox({
        autoMerge: { enabledAt: "2026-09-01T00:00:00Z", mergeMethod: "SQUASH", login: "alice" },
      }),
      { expanded: true, armed: true, snapshot: captured() },
    );
    expect(box.autoMergeNotice).toBe("Auto-merge enabled by alice (squash)");
    expect(box.canConfirm).toBe(true);
  });

  it("offers Enable auto-merge when blocked and viewer can enable auto-merge", () => {
    const box = view(
      makeMergeBox({
        canMerge: false,
        gate: "blocked",
        startActions: [offer("enable_auto_merge")],
      }),
    );
    expect(box.presentation?.route).toBe("auto");
    expect(box.presentation?.buttonLabel).toBe("Enable auto-merge");
    expect(box.presentation?.confirmLabel).toBe("Confirm auto-merge");
    expect(box.canStart).toBe(true);
    expect(box.disabledReason).toBe(null);
  });

  it("enables confirm and generates auto-merge request body when expanded", () => {
    const payload = makeMergeBox({
      canMerge: false,
      gate: "blocked",
      startActions: [offer("enable_auto_merge")],
    });
    const ui = restingMergeUi({
      expanded: true,
      armed: true,
      snapshot: captured("enable_auto_merge"),
    });
    const box = mergeBoxView(payload, ui, mergePrContext);
    expect(box.canConfirm).toBe(true);
    const req = autoMergeRequestFor(payload, ui);
    expect(req).toEqual({
      action: "enable_auto_merge",
      // The pin step 1 captured.
      pin: "pin-enable_auto_merge",
      method: "SQUASH",
      expectedHeadOid: payload.headRefOid,
      commitHeadline: "Add widgets (#7)",
      commitBody: "Co-authored-by: someone <s@s>",
    });
  });

  it("reports canDisableAutoMerge when auto-merge is active", () => {
    const box = view(
      makeMergeBox({
        autoMerge: { enabledAt: "2026-09-01T00:00:00Z", mergeMethod: "SQUASH", login: "alice" },
        cancelActions: ["disable_auto_merge"],
      }),
    );
    expect(box.canDisableAutoMerge).toBe(true);
  });
});

describe("the copy itself (§1.3)", () => {
  const stripInput = {
    baseRefName: "main",
    headRefName: "widgets",
    counts: { failure: 0, pending: 0 },
    blocked: null,
  };

  it("has a headline for every gate, including the derived ones", () => {
    const gates: MergeGate[] = [
      "clean",
      "has_hooks",
      "unstable",
      "blocked",
      "behind",
      "dirty",
      "unknown",
      "draft",
      "merged",
      "closed",
    ];
    for (const gate of gates) {
      expect(mergeStripCopy(gate, stripInput).headline, gate).toBeTruthy();
    }
  });

  it("reads HAS_HOOKS exactly like CLEAN, as GitHub does", () => {
    expect(mergeStripCopy("has_hooks", stripInput)).toEqual(mergeStripCopy("clean", stripInput));
  });

  it("says the base branch by name for BEHIND, and points at conflicts for DIRTY", () => {
    expect(mergeStripCopy("behind", stripInput).detail).toBe(
      "Merge the latest changes from main into this branch.",
    );
    expect(mergeStripCopy("dirty", stripInput).headline).toBe(
      "This branch has conflicts that must be resolved",
    );
  });

  it("spells out each BLOCKED reason", () => {
    const blockedWith = (blocked: Parameters<typeof mergeStripCopy>[1]["blocked"]) =>
      mergeStripCopy("blocked", { ...stripInput, blocked });
    expect(blockedWith({ kind: "review_required", requiredApprovals: 2 })).toMatchObject({
      headline: "Review required",
      detail: "At least 2 approving reviews are required by reviewers with write access.",
    });
    expect(blockedWith({ kind: "review_required", requiredApprovals: 1 }).detail).toContain(
      "1 approving review is required",
    );
    // A ruleset-imposed requirement has no readable count — said without a number
    // rather than guessed.
    expect(blockedWith({ kind: "review_required", requiredApprovals: null }).detail).toContain(
      "At least one approving review",
    );
    expect(blockedWith({ kind: "changes_requested", count: 2 }).detail).toBe(
      "2 reviews requesting changes.",
    );
    expect(blockedWith({ kind: "checks_failing", count: 1 }).detail).toBe("1 failing check.");
    expect(blockedWith({ kind: "checks_pending", count: 3 }).detail).toBe("3 pending checks.");
    // Everything purr cannot enumerate points at GitHub rather than guessing.
    expect(blockedWith({ kind: "other" })).toMatchObject({ headline: "Merging is blocked" });
    expect(blockedWith({ kind: "other" }).detail).toContain("see the pull request on GitHub");
  });

  it("omits a zero count from the checks line", () => {
    expect(checkCountsText({ failure: 2, pending: 0 })).toBe("2 failing checks");
    expect(checkCountsText({ failure: 0, pending: 1 })).toBe("1 pending checks");
    expect(checkCountsText({ failure: 1, pending: 2 })).toBe("1 failing, 2 pending checks");
  });
});

describe("stacked PRs (§5.4)", () => {
  it("labels the button with the pull-request count and the STACK's own base, when merging more than one", () => {
    const box = view(makeMergeBox({ stack: makeStack() }));
    expect(box.presentation?.buttonLabel).toBe("Merge 3 pull requests into master");
  });

  it("keeps today's per-method button copy for the bottom layer alone (k === 1)", () => {
    const box = view(makeMergeBox({ stack: makeStack({ merging: [7] }) }));
    expect(box.presentation?.buttonLabel).toBe("Squash and merge");
  });

  it("keeps today's button copy for a non-stacked PR", () => {
    expect(view(makeMergeBox({ stack: null })).presentation?.buttonLabel).toBe("Squash and merge");
  });

  it("lists the stack's PR numbers, in stack order, only when merging more than one", () => {
    const stacked = view(makeMergeBox({ stack: makeStack() }));
    expect(stacked.stackMergeNumbers).toBe("#1005, #1099, #7");

    const bottomAlone = view(makeMergeBox({ stack: makeStack({ merging: [7] }) }));
    expect(bottomAlone.stackMergeNumbers).toBeNull();

    expect(view(makeMergeBox({ stack: null })).stackMergeNumbers).toBeNull();
  });

  it("shows the commit editor with the top-layer note once expanded (async-merge §4.2)", () => {
    const box = view(makeMergeBox({ stack: makeStack() }), { expanded: true, armed: true });
    expect(box.editor).not.toBeNull();
    expect(box.editorNote).toBe(
      "Applies to #7's commit. #1005, #1099 merge with GitHub's default messages.",
    );
  });

  it("shows neither the editor nor its note before step 1 is pressed", () => {
    const box = view(makeMergeBox({ stack: makeStack() }));
    expect(box.editor).toBeNull();
    expect(box.editorNote).toBeNull();
  });

  it("hides the delete-branch checkbox for a stacked PR, even if the server ever sent one", () => {
    // `branchDeletion.offered` is always false for a stack per the server contract
    // (`MergeBranchDeletion.reason: "stack"`) — this pins the view-model's OWN
    // guarantee, not just the server's, against a fixture that gets that wrong.
    const box = view(
      makeMergeBox({
        stack: makeStack(),
        branchDeletion: {
          automatic: false,
          offered: true,
          headRefDeleted: false,
          fork: false,
          defaultBranch: false,
        },
      }),
    );
    expect(box.branch).toBeNull();
  });

  it("renders byte-identical to today's view for a non-stacked payload", () => {
    // The one guard against this feature leaking into the ordinary box: every
    // field mergeBoxView produces for `stack: null` must be exactly what it
    // produced before this feature existed.
    const box = view(makeMergeBox({ stack: null }), { expanded: true, armed: true });
    expect(box.editor).not.toBeNull();
    expect(box.editorNote).toBeNull();
    expect(box.stackMergeNumbers).toBeNull();
    expect(box.presentation?.buttonLabel).toBe("Squash and merge");
    expect(box.branch).toEqual({
      kind: "checkbox",
      label: "Delete branch after merging",
      checked: false,
    });
  });

  it("shows the FIRST (lowest-position) blocker's reason in the strip, GitHub-style", () => {
    const box = view(
      makeMergeBox({
        gate: "blocked",
        canMerge: false,
        blocked: { kind: "stack_layer_blocked" },
        stack: makeStack({
          blockedBy: [
            { number: 1005, position: 1, reason: "closed" },
            { number: 1099, position: 2, reason: "draft" },
          ],
        }),
      }),
    );
    expect(box.strip.headline).toBe("Blocked by #1005 · closed (+1 more)");
    expect(box.strip.detail).toBeNull();
  });

  it("omits the '(+N more)' suffix for a single blocker", () => {
    const box = view(
      makeMergeBox({
        gate: "blocked",
        canMerge: false,
        blocked: { kind: "stack_layer_blocked" },
        stack: makeStack({
          blockedBy: [{ number: 1099, position: 2, reason: "blocked" }],
        }),
      }),
    );
    expect(box.strip.headline).toBe("Blocked by #1099 · changes requested or checks failing");
  });

  it("maps behind/dirty to 'conflicts', matching the words the ordinary gate copy uses", () => {
    for (const [reason, word] of [
      ["behind", "conflicts"],
      ["dirty", "conflicts"],
      ["draft", "draft"],
      ["closed", "closed"],
    ] as const) {
      const box = view(
        makeMergeBox({
          gate: "blocked",
          canMerge: false,
          blocked: { kind: "stack_layer_blocked" },
          stack: makeStack({ blockedBy: [{ number: 1005, position: 1, reason }] }),
        }),
      );
      expect(box.strip.headline, reason).toBe(`Blocked by #1005 · ${word}`);
    }
  });

  it("states the blocked reason as the disabled reason on the split button", () => {
    const box = view(
      makeMergeBox({
        gate: "blocked",
        canMerge: false,
        blocked: { kind: "stack_layer_blocked" },
        stack: makeStack({ blockedBy: [{ number: 1005, position: 1, reason: "closed" }] }),
      }),
    );
    expect(box.canStart).toBe(false);
    expect(box.disabledReason).toBe("Blocked by #1005 · closed");
  });

  it("sends deleteBranch: false, and commit message fields except for REBASE", () => {
    const payload = makeMergeBox({ stack: makeStack(), methods: ["MERGE", "SQUASH", "REBASE"] });
    const request = mergeRequestFor(payload, restingMergeUi({ deleteBranch: true }), "tok-1");
    expect(request.deleteBranch).toBe(false);
    expect(request.commitHeadline).toBe("Add widgets (#7)");
    const rebase = mergeRequestFor(payload, restingMergeUi({ method: "REBASE" }), "tok-1");
    expect(rebase.commitHeadline).toBeUndefined();
    expect(rebase.commitBody).toBeUndefined();
  });
});

describe("initialMergeBoxUi", () => {
  it("starts collapsed, unarmed, unedited and opted OUT of deletion", () => {
    expect(initialMergeBoxUi()).toEqual({
      method: null,
      expanded: false,
      edits: {},
      deleteBranch: false,
      armed: false,
      // No head pinned until step 1 is actually pressed (§3.4).
      openedForHeadOid: null,
      // Nothing captured, no bypass consent (async-merge §4.1, §4.3).
      snapshot: null,
      bypassConsentPin: null,
      targetChanged: false,
    });
  });
});

/* ------------------- offered actions, bypass consent, snapshot, notices (async-merge §4) */

const offer = (action: MergeStartOffer["action"], pin = `pin-${action}`): MergeStartOffer => ({
  action,
  pin,
});
const blockedBox = (over: Partial<MergeBoxPayload> = {}): MergeBoxPayload =>
  makeMergeBox({
    gate: "blocked",
    canMerge: false,
    mergeStateStatus: "BLOCKED",
    blocked: { kind: "review_required", requiredApprovals: 1 },
    startActions: [offer("bypass_merge", "pin-a")],
    ...over,
  });
const op = (over: Partial<MergeOperationView> = {}): MergeOperationView => ({
  opId: "op1",
  locator: "L1",
  number: 7,
  revision: "r1",
  clientToken: "tok",
  state: "pending",
  origin: "ours",
  startedAt: "2026-10-05T12:00:00Z",
  requested: { action: "merge", method: "SQUASH", bypass: false },
  target: "main",
  layers: null,
  acked: false,
  ...over,
});

describe("confirmation snapshot (§4.1)", () => {
  it("is invalid when the captured action's pin changes with the same head", () => {
    const payload = makeMergeBox({ startActions: [offer("merge", "pin-2")] });
    expect(
      snapshotStillValid(payload, { prKey: "octo/purr#7", action: "merge", pin: "pin-1" }),
    ).toBe(false);
    expect(
      snapshotStillValid(payload, { prKey: "octo/purr#7", action: "merge", pin: "pin-2" }),
    ).toBe(true);
  });
  it("is invalid when the captured action is no longer offered", () => {
    const payload = makeMergeBox({ startActions: [] });
    expect(
      snapshotStillValid(payload, { prKey: "octo/purr#7", action: "merge", pin: "pin-merge" }),
    ).toBe(false);
  });
  it("keeps Confirm disarmed until the snapshot matches the selected action", () => {
    const payload = makeMergeBox({ startActions: [offer("merge", "pin-2")] });
    const stale = view(payload, {
      expanded: true,
      armed: true,
      snapshot: { prKey: "octo/purr#7", action: "merge", pin: "pin-1" },
    });
    expect(stale.canConfirm).toBe(false);
    const fresh = view(payload, {
      expanded: true,
      armed: true,
      snapshot: { prKey: "octo/purr#7", action: "merge", pin: "pin-2" },
    });
    expect(fresh.canConfirm).toBe(true);
  });
});

describe("bypass (§4.3)", () => {
  it("is offered only when the server offers bypass_merge, and unchecked by default", () => {
    expect(view(makeMergeBox()).bypass.offered).toBe(false);
    const v = view(blockedBox());
    expect(v.bypass).toMatchObject({ offered: true, checked: false });
    expect(v.selectedAction).toBe(null);
    expect(v.presentation).toBeNull();
  });
  it("loses consent when only the blocker changes, even while collapsed", () => {
    const before = blockedBox();
    const checked: Partial<MergeBoxUi> = { bypassConsentPin: "pin-a" };
    expect(bypassConsentValid(before, restingMergeUi(checked))).toBe(true);
    const after = blockedBox({
      blocked: { kind: "changes_requested", count: 1 },
      startActions: [offer("bypass_merge", "pin-b")],
    });
    expect(bypassConsentValid(after, restingMergeUi(checked))).toBe(false);
    const v = view(after, checked);
    expect(v.bypass.checked).toBe(false);
    expect(v.selectedAction).not.toBe("bypass_merge");
  });
  it("valid consent selects bypass_merge: danger, its labels and the blocker as scope", () => {
    const v = view(blockedBox(), { bypassConsentPin: "pin-a", expanded: true });
    expect(v.selectedAction).toBe("bypass_merge");
    expect(v.presentation?.danger).toBe(true);
    expect(v.presentation?.buttonLabel).toBe(BYPASS_BUTTON);
    expect(v.presentation?.confirmLabel).toBe(BYPASS_CONFIRM);
    expect(v.bypass.scopeLine).toBe(bypassScopeLine("Review required"));
  });
  it("on a mergeable PR whose target has a queue, the scope line says it skips the queue", () => {
    const payload = makeMergeBox({
      queueTarget: true,
      startActions: [offer("bypass_merge", "pin-q")],
    });
    expect(view(payload, { bypassConsentPin: "pin-q" }).bypass.scopeLine).toBe(
      bypassScopeLine(null),
    );
  });
});

describe("presentation per action (§4.2)", () => {
  it("merge, bypass and ordinary auto-merge all show the caret and the method editor", () => {
    const merge = view(makeMergeBox(), { expanded: true, method: "SQUASH" });
    expect(merge.editor).not.toBeNull();
    const bypass = view(blockedBox(), {
      expanded: true,
      method: "SQUASH",
      bypassConsentPin: "pin-a",
    });
    expect(bypass.editor).not.toBeNull();
    const auto = view(
      makeMergeBox({
        canMerge: false,
        gate: "blocked",
        startActions: [offer("enable_auto_merge")],
      }),
      {
        expanded: true,
        method: "SQUASH",
      },
    );
    expect(auto.selectedAction).toBe("enable_auto_merge");
    expect(auto.editor).not.toBeNull();
  });
  it("auto-merge's request carries the edited text and its own pin", () => {
    const payload = makeMergeBox({
      canMerge: false,
      gate: "blocked",
      startActions: [offer("enable_auto_merge", "pin-auto")],
    });
    const request = autoMergeRequestFor(
      payload,
      restingMergeUi({ method: "SQUASH", edits: { SQUASH: { headline: "mine" } } }),
    );
    expect(request).toMatchObject({
      action: "enable_auto_merge",
      pin: "pin-auto",
      commitHeadline: "mine",
    });
  });
  it("a stack with lower layers shows the editor with the top-layer note", () => {
    const v = view(makeMergeBox({ stack: makeStack() }), { expanded: true, method: "SQUASH" });
    expect(v.editor).not.toBeNull();
    expect(v.editorNote).toBe(stackTopLayerNote(7, [1005, 1099]));
  });
  it("a bottom-layer stack bypass on a queued target still shows the method editor", () => {
    const stack = makeStack({
      merging: [7],
      mergeSet: [{ number: 7, nodeId: "PR_7", headOid: "7".padEnd(40, "0") }],
    });
    const payload = blockedBox({ stack, queueTarget: true });
    const v = view(payload, { expanded: true, method: "MERGE", bypassConsentPin: "pin-a" });
    expect(v.editor).not.toBeNull();
  });
});

describe("what a confirm sends (§3.4, §4.1)", () => {
  it("sends the snapshot's pin and the token, and bypass: true only for bypass_merge", () => {
    const payload = blockedBox();
    const ui = restingMergeUi({
      bypassConsentPin: "pin-a",
      snapshot: { prKey: "octo/purr#7", action: "bypass_merge", pin: "pin-a" },
    });
    expect(mergeRequestFor(payload, ui, "tok-9")).toMatchObject({
      action: "bypass_merge",
      pin: "pin-a",
      clientToken: "tok-9",
      bypass: true,
    });
    const plain = mergeRequestFor(makeMergeBox(), restingMergeUi(), "tok-9");
    expect(plain.action).toBe("merge");
    expect(plain).not.toHaveProperty("bypass");
  });
  it("sends edited and unedited SQUASH text for a stacked PR", () => {
    const payload = makeMergeBox({ stack: makeStack() });
    expect(mergeRequestFor(payload, restingMergeUi({ method: "SQUASH" }), "t")).toMatchObject({
      commitHeadline: "Add widgets (#7)",
    });
    const edited = mergeRequestFor(
      payload,
      restingMergeUi({ method: "SQUASH", edits: { SQUASH: { headline: "mine" } } }),
      "t",
    );
    expect(edited.commitHeadline).toBe("mine");
  });
});

describe("operation notices (§4.4)", () => {
  it("shows ours pending as background merging, adopted as in progress, observed as nothing", () => {
    expect(view(makeMergeBox(), {}, mergePrContext, [op()]).operationNotice?.role).toBe("status");
    expect(
      view(makeMergeBox(), {}, mergePrContext, [
        op({
          origin: "adopted",
          adopted: { method: "MERGE", action: "direct_merge", bypass: false },
          detectedAt: "2026-10-05T12:00:00Z",
        }),
      ]).operationNotice?.text,
    ).toMatch(/already in progress/);
    expect(
      view(makeMergeBox(), {}, mergePrContext, [op({ state: "merged", origin: "observed" })])
        .operationNotice,
    ).toBeNull();
  });
  it("hides the start actions under an active op but keeps Disable auto-merge", () => {
    const payload = makeMergeBox({
      autoMerge: { enabledAt: "x", mergeMethod: "SQUASH", login: null },
      cancelActions: ["disable_auto_merge"],
    });
    const v = view(payload, {}, mergePrContext, [op()]);
    expect(v.canStart).toBe(false);
    expect(v.canDisableAutoMerge).toBe(true);
  });
  it("failed and unknown are alerts and dismissible; acknowledged ones show nothing", () => {
    const failed = view(makeMergeBox(), {}, mergePrContext, [
      op({ state: "failed", result: { message: "nope" } }),
    ]).operationNotice;
    expect(failed).toMatchObject({ role: "alert", dismissible: true, text: mergeFailed("nope") });
    const moved = view(makeMergeBox(), {}, mergePrContext, [
      op({ state: "failed", result: { message: "moved", code: "repository-moved" } }),
    ]).operationNotice;
    expect(moved).toMatchObject({
      role: "alert",
      dismissible: true,
      text: "This repository has moved — reopen the pull request",
    });
    const rateLimited = view(makeMergeBox(), {}, mergePrContext, [
      op({ state: "failed", result: { message: "rate limit", code: "rate-limited" } }),
    ]).operationNotice;
    expect(rateLimited).toMatchObject({
      role: "alert",
      dismissible: true,
      text: "GitHub rate limit reached — try again later",
    });
    const url = "https://ghe.example:8443/octo/purr/pull/7";
    const unknown = view(makeMergeBox(), {}, { ...mergePrContext, url }, [
      op({ state: "outcome_unknown" }),
    ]).operationNotice;
    expect(unknown).toMatchObject({ role: "alert", dismissible: true, text: outcomeUnknown(7) });
    // The PR's page as the caller knows it (GitHub's URL, or built on the origin), never guessed.
    expect(unknown?.link).toBe(url);
    expect(
      view(makeMergeBox(), {}, mergePrContext, [op({ state: "outcome_unknown" })]).operationNotice
        ?.link,
    ).toBeNull();
    expect(
      view(makeMergeBox(), {}, mergePrContext, [op({ state: "failed", acked: true })])
        .operationNotice,
    ).toBeNull();
  });
  it("the notice for an unknown server names no server and links nowhere", () => {
    const url = "https://github.com/octo/purr/pull/12";
    const unknown = op({
      state: "outcome_unknown",
      number: 12,
      url: "https://ghe.example/octo/purr/pull/12",
    });
    const pr = { locator: "L1", number: 12, url };
    const notice = operationNotices([{ ...unknown, serverUnknown: true }], pr);
    expect(notice?.text).toBe(
      "Couldn't confirm whether #12 merged. purr doesn't know which server this merge was on. Dismissing it applies to #12 of this name on every server.",
    );
    expect(notice?.link).toBeNull(); // even though pr.url is set
    expect(notice).toMatchObject({ role: "alert", dismissible: true });
    // The flag alone decides: the same operation without it links to its own page.
    expect(operationNotices([unknown], pr)?.link).toBe("https://ghe.example/octo/purr/pull/12");
  });
  it("operationNotices works without a box", () => {
    const notice = operationNotices([op({ state: "outcome_unknown" })], {
      locator: "L1",
      number: 7,
    });
    expect(notice?.text).toBe(outcomeUnknown(7));
  });
});

describe("accessible confirm names (§4.6)", () => {
  it("name the intent, the method, the PR and the target", () => {
    const bypass = view(blockedBox(), { bypassConsentPin: "pin-a", method: "SQUASH" });
    expect(bypass.presentation?.confirmAccessibleName).toMatch(/bypass/i);
    expect(bypass.presentation?.confirmAccessibleName).toMatch(/squash/i);
    expect(bypass.presentation?.confirmAccessibleName).toMatch(/#7 into main/);
    const auto = view(
      makeMergeBox({
        canMerge: false,
        gate: "blocked",
        startActions: [offer("enable_auto_merge")],
      }),
    );
    expect(auto.presentation?.confirmAccessibleName).toMatch(/auto-merge/i);
  });
});

describe("one target everywhere (async-merge §3.1)", () => {
  it("an upper layer's target line and confirm name both say where the stack lands", () => {
    const payload = makeMergeBox({
      baseRefName: "feature-1",
      effectiveTarget: "main",
      stack: makeStack({ baseRefName: "main" }),
    });
    const v = view(payload, { expanded: true });
    expect(v.targetLine).toBe("widgets → main in octo/purr");
    expect(v.presentation?.confirmAccessibleName).toMatch(/into main$/);
  });
});

describe("cancellations are never blocked by a merge in flight (async-merge §3.2)", () => {
  it("keeps Disable auto-merge while the merge request itself is still running", () => {
    const payload = makeMergeBox({
      autoMerge: { enabledAt: "x", mergeMethod: "SQUASH", login: null },
      cancelActions: ["disable_auto_merge"],
    });
    expect(view(payload, { busy: true }, mergePrContext, [op()]).canDisableAutoMerge).toBe(true);
    expect(view(payload, { busy: true, online: false }).canDisableAutoMerge).toBe(false);
  });
});

describe("an incomplete stack picture (async-merge §3.1)", () => {
  it("says GitHub didn't return the whole stack, in the strip and as the disabled reason", () => {
    const v = view(makeMergeBox({ stack: makeStack({ complete: false }), startActions: [] }));
    expect(v.strip.headline).toBe("GitHub didn't return the whole stack — merge it on GitHub");
    expect(v.canStart).toBe(false);
    expect(v.disabledReason).toBe(v.strip.headline);
  });
});

describe("the queue banner's target (async-merge §3.1)", () => {
  it("names where the stack lands, not the layer's own base", () => {
    const v = view(
      makeMergeBox({
        baseRefName: "feature-1",
        queueTarget: true,
        stack: makeStack({ baseRefName: "main" }),
        startActions: [],
      }),
    );
    expect(v.queueNotice).toBe("This repository merges main through a merge queue");
  });
});

/* --------------------------------------------- the merge queue (async-merge §4.7, PR 2) */

describe("merge queue presentation", () => {
  const queued = { queueTarget: true };
  it("a mergeable PR on a queued target merges when ready by enqueueing: no caret, editor or branch box", () => {
    const v = view(makeMergeBox({ ...queued, startActions: [offer("enqueue")] }), {
      expanded: true,
      deleteBranch: true,
    });
    expect(v.selectedAction).toBe("enqueue");
    expect(v.kind).toBe("merge");
    expect(v.presentation?.buttonLabel).toBe(MERGE_WHEN_READY);
    expect(v.presentation?.confirmLabel).toBe(CONFIRM_MERGE_WHEN_READY);
    expect(v.explainer).toBe(ENQUEUE_EXPLAINER);
    expect(v.presentation?.caret).toBe(false);
    expect(v.editor).toBeNull();
    expect(v.branch).toBeNull();
    expect(v.queueNotice).toBeNull();
  });
  it("a blocked or behind PR arms merge when ready", () => {
    const v = view(
      makeMergeBox({
        ...queued,
        gate: "behind",
        canMerge: false,
        startActions: [offer("merge_when_ready")],
      }),
    );
    expect(v.selectedAction).toBe("merge_when_ready");
    expect(v.explainer).toBe(WHEN_READY_EXPLAINER);
    expect(v.strip.detail).toBe(queueBehindDetail("main"));
  });
  it("a stack enqueue names the layers and says the queue writes the messages", () => {
    const v = view(
      makeMergeBox({ ...queued, stack: makeStack(), startActions: [offer("enqueue")] }),
      { expanded: true },
    );
    expect(v.presentation?.buttonLabel).toBe(stackWhenReady(3));
    expect(v.editorNote).toBe(QUEUE_WRITES_MESSAGES);
  });
  it("in the queue: a neutral queued strip with position and estimate, and Remove from queue", () => {
    const v = view(
      makeMergeBox({
        ...queued,
        inQueue: { position: 2, state: "QUEUED" },
        startActions: [],
        cancelActions: ["dequeue"],
      }),
      {},
      { ...mergePrContext, queueEstimateSeconds: 610 },
    );
    expect(v.strip).toEqual({
      headline: QUEUED_HEADLINE,
      detail: queuedDetail(2, "main", 610),
      tone: "neutral",
    });
    expect(v.canDequeue).toBe(true);
    expect(v.canStart).toBe(false);
  });
  it("merge when ready armed: says it will queue when ready, and cancels with Cancel", () => {
    const v = view(
      makeMergeBox({
        ...queued,
        gate: "blocked",
        canMerge: false,
        autoMerge: { enabledAt: "x", mergeMethod: null, login: "alice" },
        cancelActions: ["disable_auto_merge"],
        startActions: [],
      }),
    );
    expect(v.autoMergeNotice).toBe(WILL_QUEUE_WHEN_READY);
    expect(v.disableAutoMergeLabel).toBe("Cancel");
  });
  it("what a queue confirm sends: no method, no text, no deletion", () => {
    const enqueue = mergeRequestFor(
      makeMergeBox({ ...queued, startActions: [offer("enqueue", "pin-q")] }),
      restingMergeUi({ deleteBranch: true, snapshot: captured("enqueue", "pin-q") }),
      "t",
    );
    expect(enqueue).toEqual({
      action: "enqueue",
      pin: "pin-q",
      clientToken: "t",
      expectedHeadOid: "a".repeat(40),
      deleteBranch: false,
    });
    const ready = autoMergeRequestFor(
      makeMergeBox({
        ...queued,
        canMerge: false,
        startActions: [offer("merge_when_ready", "pin-r")],
      }),
      restingMergeUi({ snapshot: captured("merge_when_ready", "pin-r") }),
    );
    expect(ready).toEqual({
      action: "merge_when_ready",
      pin: "pin-r",
      expectedHeadOid: "a".repeat(40),
    });
  });
});

describe("queue copy", () => {
  it("omits the parts GitHub didn't give", () => {
    expect(queuedDetail(3, "main", null)).toBe("Position 3 in the main merge queue");
    expect(queuedDetail(null, "main", null)).toBe("In the main merge queue");
    expect(queuedDetail(1, "main", 61)).toBe("Position 1 in the main merge queue · about 2 min");
  });
});

describe("queue confirms carry no text (async-merge §4.7)", () => {
  it("a blank title left from an earlier edit never blocks an editorless confirm", () => {
    const v = view(
      makeMergeBox({
        queueTarget: true,
        startActions: [offer("enqueue", "pin-q")],
      }),
      {
        expanded: true,
        armed: true,
        edits: { SQUASH: { headline: "" } },
        snapshot: captured("enqueue", "pin-q"),
      },
    );
    expect(v.canConfirm).toBe(true);
    expect(v.disabledReason).toBeNull();
  });

  describe("updateBranch row view", () => {
    it("is null when updateBranchOffered is false", () => {
      const v = view(makeMergeBox({ updateBranchOffered: false }));
      expect(v.updateBranch).toBeNull();
    });

    it("is null when offline even if updateBranchOffered is true", () => {
      const v = view(makeMergeBox({ updateBranchOffered: true }), { online: false });
      expect(v.updateBranch).toBeNull();
    });

    it("is null on a box the poller already saw merged, before the box re-reads", () => {
      // MergeBox overrides prState from the poller; the stale offer must not show.
      const v = view(
        makeMergeBox({ updateBranchOffered: true, prState: "MERGED", gate: "merged" }),
      );
      expect(v.updateBranch).toBeNull();
    });

    it("has headline null and lines empty when gate is behind", () => {
      const v = view(
        makeMergeBox({ updateBranchOffered: true, gate: "behind", baseRefName: "main" }),
      );
      expect(v.updateBranch).toEqual({ headline: null, lines: [] });
    });

    it("has headline and lines populated when gate is not behind", () => {
      const v = view(
        makeMergeBox({ updateBranchOffered: true, gate: "clean", baseRefName: "main" }),
      );
      expect(v.updateBranch).toEqual({
        headline: OUT_OF_DATE_HEADLINE,
        lines: [outOfDateDetail("main")],
      });
    });
  });

  describe("stackRebase row view", () => {
    it("is null when stackRebase is null", () => {
      const v = view(makeMergeBox({ stackRebase: null }));
      expect(v.stackRebase).toBeNull();
    });

    it("is null when offline even if stackRebase is non-null", () => {
      const v = view(
        makeMergeBox({
          stackRebase: { behind: [{ number: 1, baseRefName: "main" }], pin: "p" },
        }),
        { online: false },
      );
      expect(v.stackRebase).toBeNull();
    });

    it("is null on a box the poller already saw merged, before the box re-reads", () => {
      const v = view(
        makeMergeBox({
          stackRebase: { behind: [{ number: 1, baseRefName: "main" }], pin: "p" },
          prState: "MERGED",
          gate: "merged",
        }),
      );
      expect(v.stackRebase).toBeNull();
    });

    it("has headline and lines populated when behind has entries", () => {
      const v = view(
        makeMergeBox({
          stackRebase: {
            behind: [
              { number: 1, baseRefName: "main" },
              { number: 2, baseRefName: "b1" },
              { number: 3, baseRefName: "b2" },
              { number: 4, baseRefName: "b3" },
            ],
            pin: "p",
          },
        }),
      );
      expect(v.stackRebase).toEqual({
        headline: "This stack is not linear",
        lines: [
          "#1 is behind main.",
          "#2 is behind b1.",
          "#3 is behind b2.",
          "and 1 more",
          expect.stringContaining("temporary copy"),
        ],
      });
    });
  });
});
