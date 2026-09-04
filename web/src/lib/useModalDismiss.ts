// Registers a modal's close as the current TOPMOST dismissible for Escape
// (`dismissStack.ts`) for exactly as long as it is `activeModal` — shared by
// all three modal surfaces (`SettingsModal`, `Help`, `PrSelector`'s
// `dialog` variant) so a future fourth can't forget the wiring the way the
// first two did (C1, whole-batch review): `PrSelector`/`Help` each handled
// Escape in their OWN bubble-phase listener (the finder's own input
// `onKeyDown`; `App.tsx`'s global keymap for Help), so ANY other
// already-open dismissible — a tooltip, the merge box's editor-collapse —
// consumed the SAME Escape first, at document CAPTURE with
// `stopPropagation`, and the modal never even saw the keystroke.
// `SettingsModal` already did this correctly (`pushDismissible`, inline);
// this is that same wiring, pulled out once so it can't be forgotten again.
import { useEffect, useRef } from "react";

import { closeActiveModal, useUi, type ModalKind } from "../store.ts";
import { pushDismissible } from "./dismissStack.ts";

/**
 * `onEscape`, if given, overrides the default `closeActiveModal` — the
 * finder needs its own two-stage Escape (clear the query first; only close
 * once it's already empty) and is still responsible for eventually calling
 * `closeActiveModal` itself once there's nothing left to clear.
 *
 * Kept behind a REF, not an effect dependency: the finder's own `onEscape`
 * closes over `query`, a fresh function identity every keystroke, and
 * re-registering on the shared stack that often would re-push this entry to
 * the top each time — harmless in the common case (nothing else opens while
 * a backdropped modal is up) but needless churn for no benefit, and a real
 * ordering risk if it ever isn't. The ref means the effect only
 * (re)registers when this modal's own open/closed state actually changes.
 */
export const useModalDismiss = (
  which: ModalKind,
  enabled: boolean,
  onEscape?: () => void,
): void => {
  const isActive = useUi((state) => state.activeModal === which) && enabled;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!isActive) return undefined;
    return pushDismissible(() => {
      const escape = onEscapeRef.current;
      if (escape) escape();
      else closeActiveModal();
    });
  }, [isActive]);
};
