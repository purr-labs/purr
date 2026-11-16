import type { HTMLAttributes, ReactNode, Ref } from "react";
import { cva } from "styled-system/css";

export type TextElement = "span" | "div" | "p" | "strong" | "code" | "label";
export type TextSize = "small" | "caption" | "code" | "body";
export type TextWeight = "normal" | "medium" | "semibold";
export type TextTone = "default" | "muted" | "accent" | "success" | "danger" | "warning" | "done";

const textRecipe = cva({
  base: {},
  variants: {
    size: {
      small: { fontSize: "small" },
      caption: { fontSize: "caption" },
      code: { fontSize: "code" },
      body: { fontSize: "body" },
    },
    weight: {
      normal: { fontWeight: "normal" },
      medium: { fontWeight: "medium" },
      semibold: { fontWeight: "semibold" },
    },
    tone: {
      default: { color: "text" },
      muted: { color: "text.muted" },
      accent: { color: "accent" },
      success: { color: "green" },
      danger: { color: "red" },
      warning: { color: "yellow" },
      done: { color: "purple" },
    },
    mono: {
      true: { fontFamily: "mono" },
      false: {},
    },
    truncate: {
      true: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        minWidth: "[0]",
      },
      false: {},
    },
    tabular: {
      true: { fontVariantNumeric: "tabular-nums" },
      false: {},
    },
  },
  defaultVariants: {
    size: "body",
    tone: "default",
    mono: false,
    truncate: false,
    tabular: false,
  },
});

export interface TextProps extends Omit<
  HTMLAttributes<HTMLElement>,
  "className" | "style" | "color"
> {
  as?: TextElement;
  size?: TextSize;
  weight?: TextWeight;
  tone?: TextTone;
  mono?: boolean;
  truncate?: boolean;
  tabular?: boolean;
  htmlFor?: string;
  children?: ReactNode;
  ref?: Ref<any>;
}

export function Text({
  as: Component = "span",
  size = "body",
  weight,
  tone = "default",
  mono = false,
  truncate = false,
  tabular = false,
  children,
  ...rest
}: TextProps) {
  return (
    <Component
      data-size={size}
      data-tone={tone}
      data-weight={weight}
      data-mono={mono ? "" : undefined}
      data-truncate={truncate ? "" : undefined}
      data-tabular={tabular ? "" : undefined}
      className={textRecipe({ size, weight, tone, mono, truncate, tabular })}
      {...rest}
    >
      {children}
    </Component>
  );
}
