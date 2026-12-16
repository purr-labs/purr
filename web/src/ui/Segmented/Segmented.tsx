import type { ReactNode } from "react";
import { sva } from "styled-system/css";

const segmentedRecipe = sva({
  slots: ["root", "item"],
  base: {
    root: {
      display: "inline-flex",
      alignItems: "center",
      background: "control.bg",
      borderRadius: "md",
      paddingBlock: "px",
      paddingInline: "px",
      border: "none",
      boxSizing: "border-box",
    },
    item: {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      border: "none",
      background: "transparent",
      font: "[inherit]",
      // Items have a fixed height, so a label that wrapped would spill out of
      // the raised thumb; a tight row wraps the whole control instead.
      whiteSpace: "nowrap",
      color: "text.quiet",
      cursor: "pointer",
      "&:hover": {
        color: "text",
      },
      // An option that must stay focusable while inert is aria-disabled instead; it looks the same.
      '&:disabled, &[aria-disabled="true"]': {
        opacity: "[0.55]",
        cursor: "default",
      },
      '&[aria-pressed="true"], &[aria-checked="true"]': {
        background: "control.raised",
        color: "text",
        boxShadow: "segActive",
        fontWeight: "medium",
      },
    },
  },
  variants: {
    size: {
      default: {
        root: {
          height: "controlSm",
        },
        item: {
          height: "[22px]",
          paddingBlock: "0",
          paddingInline: "3.5",
          borderRadius: "control",
        },
      },
      mini: {
        root: {
          height: "[20px]",
          gap: "px",
        },
        item: {
          height: "[18px]",
          paddingBlock: "0",
          paddingInline: "3",
          borderRadius: "sm",
          fontSize: "small",
        },
      },
    },
    fullWidth: {
      true: {
        root: {
          display: "flex",
          width: "full",
        },
        item: {
          flex: "1",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    size: "default",
    fullWidth: false,
  },
});

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: ReactNode;
  /** The option's description (its `title`); for a disabled option, the reason. */
  tooltip?: string;
  disabled?: boolean;
  /**
   * A disabled option stays focusable (`aria-disabled`, not `disabled`), so a keyboard user
   * reaches it and hears its `tooltip`. Activating it does nothing.
   */
  focusableWhenDisabled?: boolean;
}

export interface SegmentedProps<T extends string = string> {
  value: T;
  onValueChange: (value: T) => void;
  options: ReadonlyArray<SegmentedOption<T>>;
  size?: "default" | "mini";
  fullWidth?: boolean;
  "aria-label"?: string;
  itemRole?: "button" | "radio";
}

export function Segmented<T extends string = string>({
  value,
  onValueChange,
  options,
  size = "default",
  fullWidth = false,
  "aria-label": ariaLabel,
  itemRole = "radio",
}: SegmentedProps<T>) {
  const classes = segmentedRecipe({ size, fullWidth });
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-size={size}
      data-full-width={fullWidth ? "" : undefined}
      className={classes.root}
    >
      {options.map((opt) => {
        const isSelected = opt.value === value;
        const inert = opt.disabled === true && opt.focusableWhenDisabled === true;
        return (
          <button
            key={opt.value}
            type="button"
            {...(itemRole === "radio" ? { role: "radio", "aria-checked": isSelected } : {})}
            aria-pressed={isSelected}
            disabled={opt.disabled === true && !inert}
            aria-disabled={inert || undefined}
            title={opt.tooltip}
            onClick={inert ? undefined : () => onValueChange(opt.value)}
            className={classes.item}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
