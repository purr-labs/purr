import type { ReactNode } from "react";

import { dismissToast, useUi } from "../store.ts";

export const Toast = (): ReactNode => {
  const current = useUi((state) => state.toast);
  if (current === null) return null;
  const { message, action } = current;
  return (
    <div className="toast">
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
    </div>
  );
};
