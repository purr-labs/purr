import type { HTMLAttributes, ReactNode } from "react";
import { X } from "lucide-react";
import { cx } from "../../lib/cx.ts";
import styles from "./Chip.module.css";

export interface ChipProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: "default" | "tint";
  mono?: boolean;
  onRemove?: () => void;
  children?: ReactNode;
  className?: string;
}

export function Chip({
  tone = "default",
  mono = false,
  onRemove,
  className,
  children,
  ...rest
}: ChipProps) {
  return (
    <span
      className={cx(
        styles["chip"],
        mono && styles["mono"],
        tone === "tint" && styles["tint"],
        className,
      )}
      {...rest}
    >
      {children}
      {onRemove && (
        <button
          type="button"
          aria-label="Remove"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className={styles["remove-btn"]}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}

export interface PillProps extends HTMLAttributes<HTMLSpanElement> {
  count?: number | string;
  children?: ReactNode;
  className?: string;
}

export function Pill({ count, children, className, ...rest }: PillProps) {
  return (
    <span className={cx(styles["pill"], className)} {...rest}>
      {children ?? count}
    </span>
  );
}
