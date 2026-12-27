import type { HTMLAttributes, ReactNode } from "react";
import { X } from "lucide-react";
import { css, cva } from "styled-system/css";

export type ChipTone = "default" | "tint" | "warning" | "danger";
export type ChipSize = "sm" | "inherit";

export const chipRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    height: "[18px]",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "transparent",
    borderRadius: "full",
    paddingBlock: "0",
    paddingInline: "3.5",
    whiteSpace: "nowrap",
    boxSizing: "border-box",
  },
  variants: {
    tone: {
      default: {
        background: "control.bg",
        color: "text.muted",
      },
      tint: {
        background: "[color-mix(in srgb, {colors.accent} 14%, {colors.bg})]",
        color: "accent",
      },
      warning: {
        background: "[color-mix(in srgb, {colors.yellow} 14%, {colors.bg})]",
        borderColor: "[color-mix(in srgb, {colors.yellow} 40%, transparent)]",
        color: "yellow",
      },
      danger: {
        background: "[color-mix(in srgb, {colors.red} 14%, {colors.bg})]",
        borderColor: "[color-mix(in srgb, {colors.red} 40%, transparent)]",
        color: "red",
      },
    },
    size: {
      sm: {
        fontSize: "small",
      },
      inherit: {
        font: "[inherit]",
      },
    },
    mono: {
      false: {
        fontFamily: "[inherit]",
      },
      true: {
        fontFamily: "mono",
        fontSize: "small",
      },
    },
    // A pill in a row that must not grow: it may shrink below its content (its text child
    // truncates) and clips what does not fit.
    truncate: {
      false: {},
      true: {
        minWidth: "[0]",
        overflow: "hidden",
      },
    },
    // The pill of a control that wraps it (a menu trigger): it steps onto
    // `control.hover` with full ink on hover, and while its menu is open.
    interactive: {
      false: {},
      true: {
        cursor: "pointer",
        "*:not(:disabled) > &:hover, [data-popup-open] > &": {
          background: "control.hover",
          color: "text",
        },
        ":disabled > &": {
          cursor: "default",
        },
      },
    },
  },
  defaultVariants: {
    tone: "default",
    size: "sm",
    mono: false,
    truncate: false,
    interactive: false,
  },
});

const removeBtnClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  border: "none",
  background: "transparent",
  color: "inherit",
  cursor: "pointer",
  paddingBlock: "0",
  paddingInlineStart: "1",
  paddingInlineEnd: "0",
  lineHeight: "[1]",
});

const pillClass = css({
  display: "inline-block",
  paddingBlock: "0",
  paddingInline: "3",
  borderRadius: "full",
  background: "pillBg",
  fontVariantNumeric: "tabular-nums",
  color: "inherit",
});

export interface ChipProps extends Omit<HTMLAttributes<HTMLSpanElement>, "className" | "style"> {
  tone?: ChipTone;
  size?: ChipSize;
  mono?: boolean;
  /** The pill inside a control (a menu trigger): hover and open states. */
  interactive?: boolean;
  /** Let the pill shrink below its content, for a text child that truncates. */
  truncate?: boolean;
  onRemove?: () => void;
  /** What the button of `onRemove` is called, where one chip of several goes. */
  removeLabel?: string;
  children?: ReactNode;
}

export function Chip({
  tone = "default",
  size = "sm",
  mono = false,
  interactive = false,
  truncate = false,
  onRemove,
  removeLabel = "Remove",
  children,
  ...rest
}: ChipProps) {
  return (
    <span
      data-tone={tone}
      data-size={size}
      className={chipRecipe({ tone, size, mono, truncate, interactive })}
      {...rest}
    >
      {children}
      {onRemove && (
        <button
          type="button"
          aria-label={removeLabel}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className={removeBtnClass}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}

export interface PillProps extends Omit<HTMLAttributes<HTMLSpanElement>, "className" | "style"> {
  count?: number | string;
  children?: ReactNode;
}

export function Pill({ count, children, ...rest }: PillProps) {
  return (
    <span data-pill="" className={pillClass} {...rest}>
      {children ?? count}
    </span>
  );
}
