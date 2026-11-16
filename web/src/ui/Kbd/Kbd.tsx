import type { HTMLAttributes, ReactNode } from "react";
import { cva } from "styled-system/css";

export type KbdVariant = "tooltip" | "subtle" | "plain";

const kbdRecipe = cva({
  base: {
    display: "inline-block",
  },
  variants: {
    variant: {
      tooltip: {
        fontFamily: "mono",
        fontSize: "small",
        paddingBlock: "0",
        paddingInline: "2",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "border.muted",
        borderRadius: "sm",
        background: "bg.sunken",
        color: "accent",
        whiteSpace: "nowrap",
      },
      subtle: {
        fontFamily: "[inherit]",
        fontSize: "small",
        color: "text.muted",
        background: "hairline.soft",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "hairline",
        borderRadius: "sm",
        paddingBlock: "px",
        paddingInline: "2",
      },
      plain: {
        font: "[inherit]",
        color: "inherit",
      },
    },
  },
  defaultVariants: {
    variant: "tooltip",
  },
});

export interface KbdProps extends Omit<HTMLAttributes<HTMLElement>, "className" | "style"> {
  variant?: KbdVariant;
  children?: ReactNode;
}

export function Kbd({ variant = "tooltip", children, ...rest }: KbdProps) {
  return (
    <kbd data-variant={variant} className={kbdRecipe({ variant })} {...rest}>
      {children}
    </kbd>
  );
}
