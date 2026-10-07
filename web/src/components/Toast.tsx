import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { dismissToast, useUi } from "../store.ts";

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
    <div className="toast" role="status">
      {message}
      {action && (
        <button
          type="button"
          className="toast-action"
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
