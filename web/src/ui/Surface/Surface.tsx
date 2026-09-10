import type { ElementType, HTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "../../lib/cx.ts";
import type { SurfaceKind } from "../surface.ts";
import styles from "./Surface.module.css";

export type SurfaceTone = "pop" | "card";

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
      className={cx(styles["surface"], styles[tone], className)}
      {...rest}
    >
      {children}
    </Component>
  );
}
