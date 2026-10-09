import type { ComponentPropsWithoutRef, ReactNode } from "react";
import styles from "./notice.module.css";

export const Notice = ({
  children,
  className,
  ...props
}: ComponentPropsWithoutRef<"div">): ReactNode => (
  <div className={className ? `${styles.notice} ${className}` : styles.notice} {...props}>
    {children}
  </div>
);

export default Notice;
