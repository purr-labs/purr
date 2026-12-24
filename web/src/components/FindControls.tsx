import type { ComponentProps, ReactNode, RefObject } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { css, cva } from "styled-system/css";
import { IconButton } from "@/ui";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";
import { matchesShortcut, withShortcut, type ShortcutId } from "../lib/shortcuts.ts";
import { Tooltip } from "./Tooltip.tsx";

const rowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
});

const inputRecipe = cva({
  base: {
    background: "bg",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "hairline",
    borderRadius: "sm",
    color: "text",
    fontSize: "caption",
    paddingBlock: "1.5",
    paddingInline: "3",
    outline: "[none]",
    "&:focus": {
      borderColor: "accent",
    },
  },
  variants: {
    compact: {
      // From nothing up to what the count leaves: in a narrow pane the count is what matters.
      true: { flex: "[1 1 0px]", minWidth: "[60px]" },
      false: { minWidth: "[140px]" },
    },
  },
});

const countRecipe = cva({
  base: {
    color: "text.muted",
    fontSize: "caption",
    whiteSpace: "nowrap",
    paddingBlock: "0",
    paddingInline: "2",
  },
  variants: {
    compact: {
      true: { overflow: "hidden", textOverflow: "ellipsis" },
      false: {},
    },
  },
});

const buttonsRecipe = cva({
  base: { display: "flex", alignItems: "center", flex: "none" },
  variants: {
    compact: {
      // The buttons' own padding keeps them apart.
      true: { gap: "0" },
      false: { gap: "3" },
    },
  },
});

/** What a find bar's row holds: the query, its count, previous, next and close. */
export const FindControls = ({
  compact = false,
  inputRef,
  input,
  composing = false,
  count,
  countTitle,
  stepShortcuts,
  onNext,
  onPrev,
  onClose,
}: {
  /** Fills a pane's width, however narrow, rather than taking the room it needs. */
  compact?: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  input: Omit<ComponentProps<"input">, "ref" | "className" | "onKeyDown">;
  /** The bar's own record of an unfinished composition, beside the event's. */
  composing?: boolean;
  count: string;
  countTitle?: string | undefined;
  /** The shortcuts the step buttons' tooltips name. */
  stepShortcuts: { readonly next: ShortcutId; readonly prev: ShortcutId };
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}): ReactNode => (
  <div className={rowClass}>
    <input
      {...NO_AUTOCORRECT}
      placeholder="Find — /regex/ for a regex"
      {...input}
      ref={inputRef}
      className={inputRecipe({ compact })}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || composing) return;
        if (matchesShortcut(e, "findBar.prev")) {
          e.preventDefault();
          onPrev();
        } else if (matchesShortcut(e, "findBar.next")) {
          e.preventDefault();
          onNext();
        }
      }}
    />
    <span
      role="status"
      aria-live="polite"
      className={countRecipe({ compact })}
      title={countTitle ?? count}
    >
      {count}
    </span>
    <div className={buttonsRecipe({ compact })}>
      <Tooltip content={withShortcut("Previous match", stepShortcuts.prev)}>
        <IconButton
          variant="ghost"
          aria-label="Previous match"
          icon={<ChevronUp size={16} />}
          onClick={onPrev}
        />
      </Tooltip>
      <Tooltip content={withShortcut("Next match", stepShortcuts.next)}>
        <IconButton
          variant="ghost"
          aria-label="Next match"
          icon={<ChevronDown size={16} />}
          onClick={onNext}
        />
      </Tooltip>
      <IconButton
        variant="ghost"
        aria-label="Close find"
        icon={<X size={16} />}
        onClick={onClose}
      />
    </div>
  </div>
);
