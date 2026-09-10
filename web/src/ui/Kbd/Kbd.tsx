import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import styles from "./Kbd.module.css";

export type KbdVariant = "tooltip" | "subtle" | "plain";

export interface KbdProps extends HTMLAttributes<HTMLElement> {
  variant?: KbdVariant;
  children?: ReactNode;
  className?: string;
}

export function Kbd({ variant = "tooltip", className, children, ...rest }: KbdProps) {
  return (
    <kbd className={cx(styles["kbd"], styles[variant], className)} {...rest}>
      {children}
    </kbd>
  );
}
