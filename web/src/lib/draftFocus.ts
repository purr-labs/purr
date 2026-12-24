// The focus a jump to an unsent draft owes its editor. The diff can take seconds to show it, and
// by then the reader may be typing elsewhere: from the jump on, any key, input or focus of theirs
// withdraws it. The editor asks as it mounts, and the jump gives it to one already mounted.
import type { NavOutcome } from "../navTransaction.ts";
import { composerDraftKey, useUi, type UiState } from "../store.ts";
import { focusMountedDraft } from "./drafts.ts";

interface Claim {
  readonly key: string;
  /** The composers as the jump left them; null until it opened the draft's place. */
  opened: string | null;
  /** The reader has moved on, or the editor has the focus. */
  over: boolean;
  readonly listening: AbortController;
}

let claim: Claim | null = null;

const openComposers = ({ composer, fileComposerPath, replyTo }: UiState): string =>
  JSON.stringify([composer && composerDraftKey(composer), fileComposerPath, replyTo]);

const finish = (mine: Claim): void => {
  mine.over = true;
  mine.listening.abort();
};

const drop = (mine: Claim): void => {
  finish(mine);
  if (claim === mine) claim = null;
};

// A composer opened or closed since is the reader's, whatever the jump was owed.
useUi.subscribe((state) => {
  if (claim && claim.opened !== null && openComposers(state) !== claim.opened) drop(claim);
});

export interface DraftFocus {
  /** The jump has opened the draft's place: an editor that mounts there takes the focus. */
  opened: () => void;
  /** The jump is over: focuses the draft's editor inside `within` if it is mounted already. */
  settled: (outcome: NavOutcome, within: string) => void;
}

/** Starts a jump to the draft `key`, in place of any before it. */
export const claimDraftFocus = (key: string): DraftFocus => {
  if (claim) drop(claim);
  const mine: Claim = { key, opened: null, over: false, listening: new AbortController() };
  claim = mine;
  const from = document.activeElement;
  const options = { capture: true, signal: mine.listening.signal };
  // A key held since the jump only repeats it.
  // oxlint-disable-next-line purr/shortcut-discipline -- no shortcut: it handles no key, only notes that one was pressed
  document.addEventListener("keydown", ({ repeat }) => !repeat && finish(mine), options);
  document.addEventListener("input", () => finish(mine), options);
  // Once what the jump was asked from has closed (the review drawer), a focus that moves can be the
  // one it gives back; the reader's own then starts with a press or a key.
  const asked = (): boolean => from?.isConnected ?? false;
  document.addEventListener("focusin", () => asked() && finish(mine), options);
  document.addEventListener("pointerdown", () => !asked() && finish(mine), options);
  return {
    opened: () => {
      if (claim === mine) mine.opened = openComposers(useUi.getState());
    },
    settled: (outcome, within) => {
      if (outcome === "cancelled") finish(mine);
      else if (!mine.over) {
        const pr = useUi.getState().pr?.locator ?? null;
        if (focusMountedDraft(key, pr, within)) finish(mine);
      }
      // An editor still to mount asks for itself.
      if (mine.opened === null) drop(mine);
    },
  };
};

/** Whether a composer that mounts takes the focus: not one a jump opened for a reader since gone. */
export const composerTakesFocus = (): boolean => !(claim?.opened != null && claim.over);

/** Whether a jump under way is owed the focus by the draft `key`'s editor. */
export const jumpAwaitsDraft = (key: string): boolean =>
  claim !== null && claim.key === key && claim.opened !== null && !claim.over;
