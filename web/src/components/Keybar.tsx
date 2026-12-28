import { Fragment, useEffect, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { css } from "styled-system/css";

import { Kbd } from "@/ui";
import { COMMAND_HANDLERS } from "../lib/commandPalette.ts";
import {
  keybarItems,
  shortcutText,
  type KeybarContext,
  type ShortcutId,
} from "../lib/shortcuts.ts";
import { isRemovalKey } from "../lib/removals.ts";
import { offerClientUndoToast } from "../lib/undoStack.ts";
import { bumpUndoIntentToken } from "../lib/undoToken.ts";
import { useAuth } from "../queries.ts";
import {
  openCommandPalette,
  openExclusiveModal,
  openHelpTab,
  setShowKeybar,
  useUi,
} from "../store.ts";

const CONTEXT_LABELS: Readonly<Record<KeybarContext, string>> = {
  browse: "Dashboard",
  diff: "Diff",
  diffSelection: "Selection",
  removedSelection: "Selection",
  removal: "Diff",
  commit: "Commit",
  inbox: "Inbox",
  rabbitHole: "Value Flow",
  help: "Help",
};

const keybarClass = css({
  height: "iconXs",
  minHeight: "iconXs",
  flex: "none",
  background: "bg.sunken",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
  paddingInline: "3.5",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "4",
  fontSize: "small",
  lineHeight: "[1.2]",
  color: "text.muted",
  overflow: "hidden",
  userSelect: "none",
});

const leftClusterClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3.5",
  minWidth: "[0]",
  overflow: "hidden",
});

const contextPillClass = css({
  fontWeight: "semibold",
  color: "text",
  whiteSpace: "nowrap",
  flex: "none",
});

const separatorClass = css({
  width: "[1px]",
  height: "[12px]",
  background: "hairline",
  flex: "none",
});

const itemsListClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  minWidth: "[0]",
  overflow: "hidden",
});

const hintItemClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1.5",
  whiteSpace: "nowrap",
  flex: "none",
  color: "text.muted",
  fontSize: "small",
  lineHeight: "[1.2]",
});

const actionButtonClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1.5",
  whiteSpace: "nowrap",
  flex: "none",
  background: "transparent",
  border: "none",
  paddingBlock: "px",
  paddingInline: "1.5",
  borderRadius: "sm",
  cursor: "pointer",
  font: "[inherit]",
  fontSize: "small",
  lineHeight: "[1.2]",
  color: "text.muted",
  transition: "[none]",
  "&:hover": {
    background: "control.hover",
    color: "text",
  },
});

const subHintClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  color: "text.muted",
});

const rightClusterClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  flex: "none",
});

const dismissButtonClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  background: "transparent",
  border: "none",
  paddingBlock: "px",
  paddingInline: "1",
  borderRadius: "sm",
  cursor: "pointer",
  color: "text.muted",
  transition: "[none]",
  "&:hover": {
    background: "control.hover",
    color: "text",
  },
});

const isCommandHandlerId = (id: ShortcutId): id is keyof typeof COMMAND_HANDLERS =>
  Object.hasOwn(COMMAND_HANDLERS, id);

const isActionableKeybarItem = (id: ShortcutId): boolean =>
  id === "global.commands" || id === "browse.focusFilter" || isCommandHandlerId(id);

const runKeybarAction = (id: ShortcutId): void => {
  if (id === "global.commands") {
    openCommandPalette();
    return;
  }
  if (id === "browse.focusFilter") {
    document.querySelector<HTMLElement>('[aria-label="Filter visible pull requests"]')?.focus();
    return;
  }
  if (isCommandHandlerId(id)) {
    void COMMAND_HANDLERS[id].run();
  }
};

const handleOpenHelp = (): void => {
  if (!useUi.getState().guideSeen) {
    openHelpTab("guide");
  } else {
    openExclusiveModal("help");
  }
};

const handleDismiss = (): void => {
  const currentPr = useUi.getState().pr;
  setShowKeybar(false);
  offerClientUndoToast({
    prKey: currentPr ? currentPr.locator : "__global__",
    text: "Shortcut bar hidden — re-enable in Settings",
    token: bumpUndoIntentToken(),
    targetKey: "keybar:visibility",
    run: () => {
      setShowKeybar(true);
      return Promise.resolve();
    },
  });
};

export const Keybar = (): ReactNode => {
  const showKeybar = useUi((state) => state.showKeybar);
  const activeModal = useUi((state) => state.activeModal);
  const activeCommit = useUi((state) => state.activeCommit);
  const pr = useUi((state) => state.pr);
  const inspector = useUi((state) => state.inspector);
  const lineSelection = useUi((state) => state.lineSelection);
  const isOnRemoval = useUi(({ focusLine }) => focusLine !== null && isRemovalKey(focusLine));
  const hasRabbitHole = useUi((state) => state.rabbitHole !== null);
  const authQuery = useAuth();
  const signedOut = authQuery.data?.state === "signed-out";

  const [inboxFocused, setInboxFocused] = useState(false);
  const [rabbitHoleFocused, setRabbitHoleFocused] = useState(false);

  useEffect(() => {
    if (!inspector.open) {
      setInboxFocused(false);
      return undefined;
    }
    const sync = (target: EventTarget | null): void => {
      const inside = target instanceof Element && Boolean(target.closest("[data-inbox-panel]"));
      setInboxFocused((prev) => (prev === inside ? prev : inside));
    };
    sync(document.activeElement);
    const onFocusIn = (event: FocusEvent): void => sync(event.target);
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [inspector.open]);

  useEffect(() => {
    if (!hasRabbitHole) {
      setRabbitHoleFocused(false);
      return undefined;
    }
    const sync = (target: EventTarget | null): void => {
      const inside = target instanceof Element && Boolean(target.closest("[data-rabbit-hole]"));
      setRabbitHoleFocused((prev) => (prev === inside ? prev : inside));
    };
    sync(document.activeElement);
    const onFocusIn = (event: FocusEvent): void => sync(event.target);
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [hasRabbitHole]);

  if (signedOut || !showKeybar) return null;

  const context: KeybarContext =
    activeModal === "help"
      ? "help"
      : hasRabbitHole &&
          (rabbitHoleFocused ||
            (pr !== null && activeCommit === null && inspector.open && inspector.tab === "rabbit"))
        ? "rabbitHole"
        : activeCommit !== null
          ? "commit"
          : pr === null
            ? "browse"
            : (inspector.open && inspector.tab === "inbox") || inboxFocused
              ? "inbox"
              : lineSelection === null
                ? isOnRemoval
                  ? "removal"
                  : "diff"
                : lineSelection.removal === undefined
                  ? "diffSelection"
                  : "removedSelection";

  const items = keybarItems(context);
  const helpChord = shortcutText("global.help");

  return (
    <footer data-keybar="" aria-label="Keyboard shortcut hints" className={keybarClass}>
      <div className={leftClusterClass}>
        <span data-keybar-context={context} className={contextPillClass}>
          {CONTEXT_LABELS[context]}
        </span>
        <span aria-hidden="true" className={separatorClass} />
        <div className={itemsListClass}>
          {items.map((item) => {
            const keyCaps = (
              <>
                {item.keys.map((key, idx) => (
                  <Fragment key={`${item.id}-key-${idx}`}>
                    {idx > 0 && <span aria-hidden="true">/</span>}
                    <Kbd variant="subtle" aria-hidden="true">
                      {key}
                    </Kbd>
                  </Fragment>
                ))}
              </>
            );

            const body = (
              <>
                {keyCaps}
                <span>{item.label}</span>
                {item.subKey && item.subLabel && (
                  <span className={subHintClass} aria-hidden="true">
                    (<Kbd variant="subtle">{item.subKey}</Kbd> {item.subLabel})
                  </span>
                )}
              </>
            );

            if (isActionableKeybarItem(item.id)) {
              return (
                <button
                  key={item.id}
                  type="button"
                  className={actionButtonClass}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => runKeybarAction(item.id)}
                >
                  {body}
                </button>
              );
            }

            return (
              <span key={item.id} className={hintItemClass}>
                {body}
              </span>
            );
          })}
        </div>
      </div>

      <div className={rightClusterClass}>
        <button
          type="button"
          className={actionButtonClass}
          onMouseDown={(event) => event.preventDefault()}
          onClick={handleOpenHelp}
        >
          <Kbd variant="subtle" aria-hidden="true">
            {helpChord}
          </Kbd>
          <span>Guide &amp; keys</span>
        </button>
        <button
          type="button"
          className={dismissButtonClass}
          aria-label="Hide shortcut bar"
          onMouseDown={(event) => event.preventDefault()}
          onClick={handleDismiss}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    </footer>
  );
};
