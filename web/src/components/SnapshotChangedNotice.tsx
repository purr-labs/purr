import { type ReactNode } from "react";
import { refresh } from "../actions.ts";
import { Button, type ButtonSize, type ButtonVariant } from "../ui/Button/Button.tsx";

export const SNAPSHOT_CHANGED_NOTICE = "Refreshed in another window";

export interface SnapshotRefreshButtonProps {
  className?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  onClick?: () => void;
}

export const SnapshotRefreshButton = ({
  className,
  variant = "ghost",
  size = "sm",
  onClick,
}: SnapshotRefreshButtonProps): ReactNode => {
  const handleClick = onClick ?? (() => void refresh());
  if (className) {
    return (
      <button type="button" className={className} onClick={handleClick}>
        Refresh
      </button>
    );
  }
  return (
    <Button variant={variant} size={size} onClick={handleClick}>
      Refresh
    </Button>
  );
};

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
