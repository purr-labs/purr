import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { css } from "styled-system/css";

import { dismissToast, useUi, type UiState } from "../store.ts";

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

/** Clear of the bar of a walkthrough, and of the hints below it. */
const aboveGuideBar = ({ guideBarHeight }: UiState): number | undefined =>
  guideBarHeight === 0 ? undefined : guideBarHeight + 42;

/**
 * Portaled to <body>: `#root` is an isolated stacking context and sheets
 * portal out of it, so a toast inside the app's tree would paint under any
 * open sheet — including the failure a sheet's own action reports.
 */
export const Toast = (): ReactNode => {
  const current = useUi((state) => state.toast);
  const bottom = useUi(aboveGuideBar);
  if (current === null) return null;
  const { message, action } = current;
  return createPortal(
    <div className={toastClass} style={{ bottom }} role="status">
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
