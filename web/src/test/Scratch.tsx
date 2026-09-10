import type { ReactNode } from "react";
import styles from "./Scratch.module.css";

export function Scratch({ children }: { children?: ReactNode }) {
  return (
    <div data-testid="scratch-box" className={styles["scratch-box"]}>
      {children}
    </div>
  );
}
