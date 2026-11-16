import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { css } from "styled-system/css";

const noticeClass = css({
  paddingBlock: "3",
  paddingInline: "5",
  fontSize: "small",
  color: "text.muted",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "border.muted",
});

export type NoticeProps = Omit<ComponentPropsWithoutRef<"div">, "className" | "style">;

export const Notice = ({ children, ...props }: NoticeProps): ReactNode => (
  <div data-notice="" className={noticeClass} {...props}>
    {children}
  </div>
);
