import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { css } from "styled-system/css";

import { dismissToast, useUi } from "../store.ts";

const toastClass = css({
  position: "fixed",
  bottom: "6",
  // oxlint-disable-next-line @pandacss/prefer-token -- viewport centering offset, not a spacing token
  left: "[50%]",
  transform: "[translateX(-50%)]",
  background: "text",
  color: "bg",
  paddingBlock: "4",
  paddingInline: "6",
  borderRadius: "full",
  zIndex: "toast",
  display: "inline-flex",
  alignItems: "center",
  gap: "5",
});

const toastActionClass = css({
  paddingBlock: "0",
  paddingInline: "0",
  border: "none",
  background: "transparent",
  color: "inherit",
  font: "[inherit]",
  fontWeight: "semibold",
  textDecoration: "underline",
  cursor: "pointer",
});

/**
 * Portaled to <body>: `#root` is an isolated stacking context and sheets
 * portal out of it, so a toast inside the app's tree would paint under any
 * open sheet — including the failure a sheet's own action reports.
 */
export const Toast = (): ReactNode => {
  const current = useUi((state) => state.toast);
  if (current === null) return null;
  const { message, action } = current;
  return createPortal(
    <div className={toastClass} role="status">
      {message}
      {action && (
        <button
          type="button"
          className={toastActionClass}
          onClick={() => {
            action.run();
            dismissToast();
          }}
        >
          {action.label}
        </button>
      )}
    </div>,
    document.body,
  );
};
