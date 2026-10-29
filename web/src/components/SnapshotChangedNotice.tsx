import { type ReactNode } from "react";
import { refresh } from "../actions.ts";

export const SNAPSHOT_CHANGED_NOTICE = "Refreshed in another window";

export interface SnapshotRefreshButtonProps {
  className?: string;
  onClick?: () => void;
}

export const SnapshotRefreshButton = ({
  className = "btn btn-xs btn-ghost",
  onClick,
}: SnapshotRefreshButtonProps): ReactNode => (
  <button type="button" className={className} onClick={onClick ?? (() => void refresh())}>
    Refresh
  </button>
);

export interface SnapshotNoticeContentProps {
  action?: boolean;
  btnClassName?: string;
  onRefresh?: () => void;
}

export const SnapshotNoticeContent = ({
  action = false,
  btnClassName,
  onRefresh,
}: SnapshotNoticeContentProps): ReactNode => (
  <>
    <span>{SNAPSHOT_CHANGED_NOTICE}</span>
    {action ? (
      <>
        {" "}
        <SnapshotRefreshButton className={btnClassName} onClick={onRefresh} />
      </>
    ) : null}
  </>
);
