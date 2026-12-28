import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import type { FileView } from "@purr/api-types";
import { css, cva } from "styled-system/css";
import { Menu } from "@/ui";
import { isGoneKey, shownPath } from "../lib/gonePath.ts";
import { CopyError, copyTextWhenReady, copyToClipboard } from "../lib/clipboard.ts";
import { scopeRevs } from "../lib/scope.ts";
import { cachedSession, patchQuery, rawQuery } from "../queries.ts";
import { toast, useUi } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";

const copyTriggerRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flex: "none",
    padding: "0",
    border: "none",
    background: "transparent",
    color: "text.muted",
    cursor: "pointer",
  },
  variants: {
    variant: {
      jumpbar: {
        width: "[20px]",
        height: "[20px]",
        borderRadius: "sm",
        "&:hover": {
          background: "control.bg",
          color: "text",
        },
      },
      section: {
        width: "iconXs",
        height: "iconXs",
        borderRadius: "smAlt",
        fontSize: "body",
        "&:hover": {
          background: "bg.sunken",
        },
      },
    },
  },
  defaultVariants: {
    variant: "jumpbar",
  },
});

const copyMenuPopupClass = css({
  borderRadius: "md",
  padding: "2",
  minWidth: "[220px]",
  maxHeight: "[360px]",
  overflowY: "auto",
  zIndex: "hovercard",
  fontSize: "caption",
  color: "text",
  outline: "[none]",
});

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

  // Of a gone file there is no version or patch in the view: only where it was.
  const isGone = isGoneKey(path);
  const hasNew = !isGone && file !== null && file.status !== "removed";
  const hasOld = !isGone && file !== null && file.status !== "added" && file.status !== "copied";
  const hasPatch = !isGone && file !== null;

  const newPath = file?.path ?? path;
  const oldPath = file
    ? file.status === "renamed"
      ? file.oldPath
      : file.oldPath || file.path
    : path;

  const copyPath = async (): Promise<void> => {
    const copied = await copyToClipboard(shownPath(path));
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
          className={triggerClassName ?? copyTriggerRecipe({ variant })}
          aria-label="Copy…"
        >
          <Copy size={12} aria-hidden="true" />
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        <Menu.Positioner side="bottom" align="start" sideOffset={4}>
          <Menu.Popup className={copyMenuPopupClass} role="menu">
            <Menu.Item onClick={() => void copyPath()}>
              <span>Copy path</span>
            </Menu.Item>
            {hasNew && (
              <Menu.Item onClick={() => copyRawVersion(newPath, "head")}>
                <span>Copy new version</span>
              </Menu.Item>
            )}
            {hasOld && (
              <Menu.Item onClick={() => copyRawVersion(oldPath, "base")}>
                <span>Copy old version</span>
              </Menu.Item>
            )}
            {hasPatch && (
              <Menu.Item onClick={() => copyPatch()}>
                <span>Copy patch</span>
              </Menu.Item>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
