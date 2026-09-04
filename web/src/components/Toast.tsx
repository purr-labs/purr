import type { ReactNode } from "react";

import { useUi } from "../store.ts";

export const Toast = (): ReactNode => {
  const message = useUi((state) => state.toast);
  return message === null ? null : <div className="toast">{message}</div>;
};
