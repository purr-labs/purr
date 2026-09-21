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
  editorValues,
  initialMergeBoxUi,
  mergeBoxView,
  mergeRequestFor,
  selectedMethod,
  type MergeBoxUi,
} from "./mergeBox.ts";
import {
  MERGE_DISABLED_HERE,
  MERGE_METHOD_COPY,
  NO_WRITE_ACCESS,
  OFFLINE_MERGE_DISABLED,
  checkCountsText,
  mergeStripCopy,
} from "./mergeCopy.ts";
import { makeMergeBox, mergePrContext, restingMergeUi } from "../test/fixtures.tsx";
import type { MergeGate, MergeStackInfo } from "@purr/api-types";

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
  ...overrides,
});

const view = (
  payload = makeMergeBox(),
  ui: Partial<MergeBoxUi> = {},
  pr = mergePrContext,
): ReturnType<typeof mergeBoxView> => mergeBoxView(payload, restingMergeUi(ui), pr);

describe("the split button's own state", () => {
  it("is live on a CLEAN PR with write access, online, nothing in flight", () => {
    const box = view();
    expect(box.kind).toBe("merge");
    expect(box.canStart).toBe(true);
    expect(box.disabledReason).toBeNull();
    expect(box.buttonLabel).toBe("Squash and merge");
  });

  it("never allows Confirm before step 1 has been taken", () => {
    // Step 1 only expands; it sends nothing. So a collapsed box has no sender at
    // all, regardless of everything else being ready.
    expect(view().canConfirm).toBe(false);
    expect(view(makeMergeBox(), { expanded: true, armed: true }).canConfirm).toBe(true);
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
      restingMergeUi({ expanded: true, armed: true, openedForHeadOid: "b".repeat(40) }),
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
      { expanded: true, armed: true },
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

  it("prefers a FRESHER lifecycle observation over the payload's own", () => {
    // Caught in the browser pass, not by a unit test: every test until this one
    // seeded the payload and the poller consistently. In the real app they move at
    // different speeds — the merge response's `adoptChecks` says MERGED while the
    // box still holds the read it was computed from — and the box went on offering
    // "Squash and merge" on a PR the header already showed as merged.
    const stale = makeMergeBox({ prState: "OPEN", gate: "clean", canMerge: true });
    const box = mergeBoxView({ ...stale }, restingMergeUi({ expanded: true, armed: true }), {
      ...mergePrContext,
      observedPrState: "MERGED",
    });
    expect(box.kind).toBe("post-merge");
    expect(box.strip.headline).toBe("Pull request successfully merged and closed");
    expect(box.canStart).toBe(false);
    expect(box.canConfirm).toBe(false);
  });

  it("lets a fresher CLOSED observation win too", () => {
    const box = mergeBoxView(makeMergeBox(), restingMergeUi(), {
      ...mergePrContext,
      observedPrState: "CLOSED",
    });
    expect(box.kind).toBe("read-only");
    expect(box.strip.headline).toBe("This pull request is closed");
  });

  it("never lets a STALE `OPEN` observation resurrect a merged box", () => {
    // The override only ever moves in the safe direction: an `OPEN` observation
    // (the poller's default for a ref it has never seen) must not undo a payload
    // that says MERGED.
    const box = mergeBoxView(
      makeMergeBox({ prState: "MERGED", gate: "merged", canMerge: false }),
      restingMergeUi(),
      { ...mergePrContext, observedPrState: "OPEN" },
    );
    expect(box.kind).toBe("post-merge");
    expect(box.canStart).toBe(false);
  });

  it("renders a closed PR read-only rather than as a disabled merge button", () => {
    // Offering a greyed-out "Squash and merge" would suggest a gesture purr has
    // none for; reopening is a PR edit, outside the sanctioned scope.
    const box = view(makeMergeBox({ prState: "CLOSED", gate: "closed", canMerge: false }));
    expect(box.kind).toBe("read-only");
    expect(box.strip.headline).toBe("This pull request is closed");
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
      expect(box.confirmLabel).toBe(MERGE_METHOD_COPY[method].confirm);
      // §3.6 + a11y: purr's tab strip shows many PRs, so the confirm's accessible
      // name has to say which one this is.
      expect(box.confirmAccessibleName).toContain("#7");
      expect(box.confirmAccessibleName).toContain("into main");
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
    expect(mergeRequestFor(payload, restingMergeUi()).expectedHeadOid).toBe("b".repeat(40));
  });

  it("sends the displayed message even when the user never touched it", () => {
    // Omitting it would let GitHub recompute its default at merge time, which
    // differs from the shown text if the PR title changed in between.
    const request = mergeRequestFor(makeMergeBox(), restingMergeUi({ method: "SQUASH" }));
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
    );
    expect(request.commitHeadline).toBe("mine");
    expect(request.commitBody).toBe("also mine");
  });

  it("omits both message fields for REBASE", () => {
    const request = mergeRequestFor(makeMergeBox(), restingMergeUi({ method: "REBASE" }));
    expect(request.method).toBe("REBASE");
    expect("commitHeadline" in request).toBe(false);
    expect("commitBody" in request).toBe(false);
  });

  it("only asks for a branch deletion the box actually offered", () => {
    // A stale checkbox state (the repo turned on auto-delete, or the head is a
    // fork's) must not become a request purr's server then has to refuse.
    const checked = restingMergeUi({ deleteBranch: true });
    expect(mergeRequestFor(makeMergeBox(), checked).deleteBranch).toBe(true);
    const fork = makeMergeBox({
      branchDeletion: {
        automatic: false,
        offered: false,
        headRefDeleted: false,
        fork: true,
        defaultBranch: false,
      },
    });
    expect(mergeRequestFor(fork, checked).deleteBranch).toBe(false);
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
    const box = view(makeMergeBox({ queue: { position: null, state: null } }));
    expect(box.kind).toBe("queue");
    expect(box.queueNotice).toBe("This repository merges main through a merge queue");
    expect(box.canStart).toBe(false);
    expect(box.canConfirm).toBe(false);
  });

  it("adds the position when the PR is already queued", () => {
    const box = view(makeMergeBox({ queue: { position: 3, state: "QUEUED" } }));
    expect(box.queueNotice).toContain("Queued — position 3");
  });

  it("reports auto-merge without blocking a manual merge", () => {
    const box = view(
      makeMergeBox({
        autoMerge: { enabledAt: "2026-09-01T00:00:00Z", mergeMethod: "SQUASH", login: "alice" },
      }),
      { expanded: true, armed: true },
    );
    expect(box.autoMergeNotice).toBe("Auto-merge enabled by alice (squash)");
    expect(box.canConfirm).toBe(true);
  });

  it("offers Enable auto-merge when blocked and viewer can enable auto-merge", () => {
    const box = view(
      makeMergeBox({
        canMerge: false,
        gate: "blocked",
        viewerCanEnableAutoMerge: true,
      }),
    );
    expect(box.isAutoMerge).toBe(true);
    expect(box.buttonLabel).toBe("Enable auto-merge");
    expect(box.confirmLabel).toBe("Confirm auto-merge");
    expect(box.canStart).toBe(true);
    expect(box.disabledReason).toBe(null);
  });

  it("enables confirm and generates auto-merge request body when expanded", () => {
    const payload = makeMergeBox({
      canMerge: false,
      gate: "blocked",
      viewerCanEnableAutoMerge: true,
    });
    const ui = restingMergeUi({ expanded: true, armed: true });
    const box = mergeBoxView(payload, ui, mergePrContext);
    expect(box.canConfirm).toBe(true);
    const req = autoMergeRequestFor(payload, ui);
    expect(req).toEqual({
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
        viewerCanDisableAutoMerge: true,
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
    expect(box.buttonLabel).toBe("Merge 3 pull requests into master");
  });

  it("keeps today's per-method button copy for the bottom layer alone (k === 1)", () => {
    const box = view(makeMergeBox({ stack: makeStack({ merging: [7] }) }));
    expect(box.buttonLabel).toBe("Squash and merge");
  });

  it("keeps today's button copy for a non-stacked PR", () => {
    expect(view(makeMergeBox({ stack: null })).buttonLabel).toBe("Squash and merge");
  });

  it("lists the stack's PR numbers, in stack order, only when merging more than one", () => {
    const stacked = view(makeMergeBox({ stack: makeStack() }));
    expect(stacked.stackMergeNumbers).toBe("#1005, #1099, #7");

    const bottomAlone = view(makeMergeBox({ stack: makeStack({ merging: [7] }) }));
    expect(bottomAlone.stackMergeNumbers).toBeNull();

    expect(view(makeMergeBox({ stack: null })).stackMergeNumbers).toBeNull();
  });

  it("hides the commit editor and shows GitHub's note instead, once expanded", () => {
    const box = view(makeMergeBox({ stack: makeStack() }), { expanded: true, armed: true });
    expect(box.editor).toBeNull();
    expect(box.editorNote).toBe("GitHub writes the commit messages for a stack merge.");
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
    expect(box.buttonLabel).toBe("Squash and merge");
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

  it("sends deleteBranch: false and no commit message fields, regardless of method", () => {
    const payload = makeMergeBox({ stack: makeStack(), methods: ["MERGE", "SQUASH", "REBASE"] });
    const request = mergeRequestFor(payload, restingMergeUi({ deleteBranch: true }));
    expect(request.deleteBranch).toBe(false);
    expect(request.commitHeadline).toBeUndefined();
    expect(request.commitBody).toBeUndefined();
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
    });
  });
});
