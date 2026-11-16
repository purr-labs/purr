import type { ElementType, HTMLAttributes, ReactNode, Ref } from "react";
import { cva, cx } from "styled-system/css";
import type { SurfaceKind } from "../surface.ts";

export type SurfaceTone = "pop" | "card";

const surfaceRecipe = cva({
  base: {
    boxSizing: "border-box",
    background: "bg.raised",
    borderWidth: "1px",
    borderStyle: "solid",
  },
  variants: {
    tone: {
      pop: {
        borderColor: "hairline",
        borderRadius: "lg",
        boxShadow: "pop",
      },
      card: {
        borderColor: "border",
        borderRadius: "card",
        boxShadow: "card",
      },
    },
  },
  defaultVariants: {
    tone: "pop",
  },
});

export interface SurfaceProps extends HTMLAttributes<HTMLElement> {
  kind: SurfaceKind;
  tone?: SurfaceTone;
  as?: ElementType;
  children?: ReactNode;
  className?: string;
  ref?: Ref<any>;
}

export function Surface({
  kind,
  tone = "pop",
  as: Component = "div",
  className,
  children,
  ref,
  ...rest
}: SurfaceProps) {
  return (
    <Component
      ref={ref}
      data-surface={kind}
      data-tone={tone}
      className={cx(surfaceRecipe({ tone }), className)}
      {...rest}
    >
      {children}
    </Component>
  );
}
