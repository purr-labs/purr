import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Menu } from "@base-ui/react";
import { Copy } from "lucide-react";
import type { FileView } from "@purr/api-types";
import { CopyError, copyTextWhenReady, copyToClipboard } from "../lib/clipboard.ts";
import { cx } from "../lib/cx.ts";
import { scopeRevs } from "../lib/scope.ts";
import { cachedSession, patchQuery, rawQuery } from "../queries.ts";
import { toast, useUi } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./JumpBar.module.css";

export interface CopyFileMenuProps {
  file: FileView | null;
  path: string;
  triggerClassName?: string;
  variant?: "jumpbar" | "section";
}

export const CopyFileMenu = ({
  file,
  path,
  triggerClassName,
  variant = "jumpbar",
}: CopyFileMenuProps): ReactNode => {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();

  const hasNew = file !== null && file.status !== "removed";
  const hasOld = file !== null && file.status !== "added" && file.status !== "copied";
  const hasPatch = file !== null;

  const newPath = file?.path ?? path;
  const oldPath = file
    ? file.status === "renamed"
      ? file.oldPath
      : file.oldPath || file.path
    : path;

  const copyPath = async (): Promise<void> => {
    const copied = await copyToClipboard(path);
    toast(copied ? "Path copied" : "Could not copy path");
  };

  const copyRawVersion = (targetPath: string, side: "head" | "base"): void => {
    const promise = (async (): Promise<string> => {
      const state = useUi.getState();
      const pr = state.pr;
      if (!pr) throw new CopyError("Could not copy");
      const session = cachedSession(queryClient, pr);
      if (!session) throw new CopyError("Could not copy");
      const revs = scopeRevs(session, state.scope);
      const rev = side === "head" ? revs?.head : revs?.base;
      if (!rev) throw new CopyError("Could not copy");

      const bytes = await queryClient.fetchQuery(
        rawQuery(pr, session.snapshotId ?? "unbound", targetPath, rev),
      );
      if (bytes.includes(0)) throw new CopyError("Binary file — cannot copy as text");
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new CopyError("Not UTF-8 text — cannot copy");
      }
    })();

    const successToast = side === "head" ? "New version copied" : "Old version copied";
    void copyTextWhenReady(promise)
      .then((copied) => {
        toast(copied ? successToast : "Could not copy");
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "Could not copy";
        toast(message);
      });
  };

  const copyPatch = (): void => {
    const promise = (async (): Promise<string> => {
      const state = useUi.getState();
      const pr = state.pr;
      if (!pr) throw new CopyError("Could not copy patch");
      const session = cachedSession(queryClient, pr);
      if (!session) throw new CopyError("Could not copy patch");
      const scope = state.scope;

      const result = await queryClient.fetchQuery(
        patchQuery(pr, session.snapshotId ?? "unbound", scope, path),
      );
      if (result.binary) throw new CopyError("Binary file — no text patch");
      if (result.patch === null) {
        throw new CopyError("No changes to this file in this view");
      }
      return result.patch;
    })();

    void copyTextWhenReady(promise)
      .then((copied) => {
        toast(copied ? "Patch copied" : "Could not copy patch");
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "Could not copy patch";
        toast(message);
      });
  };

  return (
    <Menu.Root open={open} onOpenChange={setOpen}>
      <Tooltip content="Copy…">
        <Menu.Trigger
          className={
            triggerClassName ??
            (variant === "section" ? "file-comment-button" : cx("btn btn-quiet", styles["jb-copy"]))
          }
          aria-label="Copy…"
        >
          <Copy size={12} aria-hidden="true" />
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        <Menu.Positioner side="bottom" align="start" sideOffset={4}>
          <Menu.Popup className={styles["jb-menu"]} role="menu">
            <Menu.Item className={styles["jb-menu-item"]} onClick={() => void copyPath()}>
              <span>Copy path</span>
            </Menu.Item>
            {hasNew && (
              <Menu.Item
                className={styles["jb-menu-item"]}
                onClick={() => copyRawVersion(newPath, "head")}
              >
                <span>Copy new version</span>
              </Menu.Item>
            )}
            {hasOld && (
              <Menu.Item
                className={styles["jb-menu-item"]}
                onClick={() => copyRawVersion(oldPath, "base")}
              >
                <span>Copy old version</span>
              </Menu.Item>
            )}
            {hasPatch && (
              <Menu.Item className={styles["jb-menu-item"]} onClick={() => copyPatch()}>
                <span>Copy patch</span>
              </Menu.Item>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
