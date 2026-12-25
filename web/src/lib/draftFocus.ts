// The focus a jump to an unsent draft owes its editor. The diff can take seconds to show it, and
// by then the reader may be elsewhere: any key, input, press, scroll or focus of theirs since the
// jump withdraws it, and so does time.
//
// One rule, for the draft's own key (an unsaved note's is its `unfinishedNoteKey`): its editor takes the focus as it mounts in the diff while it
// is owed, and doesn't once it is withdrawn. One already mounted is given it as the jump ends.
import type { NavOutcome } from "../navTransaction.ts";
import { composerDraftKey, useUi, type UiState } from "../store.ts";
import { focusMountedDraft } from "./drafts.ts";

/**
 * How long after the jump settles its editor may still mount and take the focus. An outer limit
 * only, for a reader who has done nothing since: a jump can settle long before its diff has loaded
 * (a file's start is answered at once), so this has to outlast a slow diff, not a landing.
 */
const MOUNT_MS = 30_000;

interface Claim {
  readonly key: string;
  /** The PR and its open editors as the jump left them; null until it opened the draft's place. */
  opened: string | null;
  /** Aborted once nothing is owed: the reader has moved on, the editor has it, or time is up. */
  readonly owed: AbortController;
}

let claim: Claim | null = null;

const placeOf = ({ pr, composer, fileComposerPath, replyTo, noteForm }: UiState): string =>
  JSON.stringify([
    pr?.locator,
    composer && composerDraftKey(composer),
    fileComposerPath,
    replyTo,
    noteForm && [noteForm.path, noteForm.side, noteForm.line],
  ]);

const drop = (mine: Claim): void => {
  mine.owed.abort();
  if (claim === mine) claim = null;
};

// Another PR, or an editor opened or closed since, is the reader's.
useUi.subscribe((state) => {
  if (claim && claim.opened !== null && placeOf(state) !== claim.opened) drop(claim);
});

export interface DraftFocus {
  /** The jump has opened the draft's place. */
  opened: () => void;
  /** The jump is over: focuses the draft's editor inside `within` if it is mounted already. */
  settled: (outcome: NavOutcome, within: string) => void;
}

/**
 * Starts a jump to the draft `key`, in place of any before it. Called from the key or click that
 * asks for it, whose own press has come and gone.
 */
export const claimDraftFocus = (key: string): DraftFocus => {
  if (claim) drop(claim);
  const owed = new AbortController();
  const mine: Claim = { key, opened: null, owed };
  claim = mine;
  const { signal } = owed;
  const options = { capture: true, passive: true, signal };
  const withdraw = (): void => owed.abort();
  for (const type of ["input", "pointerdown", "wheel", "touchmove"]) {
    document.addEventListener(type, withdraw, options);
  }
  // A key held since the jump only repeats it.
  // oxlint-disable-next-line purr/shortcut-discipline -- no shortcut: it handles no key, only notes that one was pressed
  document.addEventListener("keydown", ({ repeat }) => !repeat && withdraw(), options);
  // Once what the jump was asked from has closed (the review drawer), the focus it gives back
  // isn't the reader's; theirs starts with a press or a key.
  const from = document.activeElement;
  document.addEventListener("focusin", () => from?.isConnected && withdraw(), options);
  return {
    opened: () => {
      if (claim === mine) mine.opened = placeOf(useUi.getState());
    },
    settled: (outcome, within) => {
      if (outcome === "cancelled") withdraw();
      if (signal.aborted) return;
      const pr = useUi.getState().pr?.locator ?? null;
      if (focusMountedDraft(key, pr, within) || mine.opened === null) {
        withdraw();
        return;
      }
      const timer = setTimeout(withdraw, MOUNT_MS);
      signal.addEventListener("abort", () => clearTimeout(timer));
    },
  };
};

/**
 * Whether the draft `key`'s editor takes the focus as it mounts in the diff: `byDefault`, unless a
 * jump to that very draft decides. The drawer's and the Inbox's editors are the reader's to open,
 * and don't ask.
 */
export const takesFocusOnMount = (key: string, byDefault: boolean): boolean =>
  claim?.key === key && claim.opened !== null ? !claim.owed.signal.aborted : byDefault;
