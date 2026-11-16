import type { HTMLAttributes, ReactNode } from "react";
import { X } from "lucide-react";
import { css, cva } from "styled-system/css";

export type ChipTone = "default" | "tint" | "warning" | "danger";
export type ChipSize = "sm" | "inherit";

const chipRecipe = cva({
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
        background: "[color-mix(in srgb, {colors.accent} 14%, transparent)]",
        color: "accent",
      },
      warning: {
        background: "[color-mix(in srgb, {colors.yellow} 14%, transparent)]",
        borderColor: "[color-mix(in srgb, {colors.yellow} 40%, transparent)]",
        color: "yellow",
      },
      danger: {
        background: "[color-mix(in srgb, {colors.red} 14%, transparent)]",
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
  },
  defaultVariants: {
    tone: "default",
    size: "sm",
    mono: false,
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
  onRemove?: () => void;
  children?: ReactNode;
}

export function Chip({
  tone = "default",
  size = "sm",
  mono = false,
  onRemove,
  children,
  ...rest
}: ChipProps) {
  return (
    <span data-tone={tone} data-size={size} className={chipRecipe({ tone, size, mono })} {...rest}>
      {children}
      {onRemove && (
        <button
          type="button"
          aria-label="Remove"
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
