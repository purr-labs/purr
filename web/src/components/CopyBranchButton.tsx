import { Copy } from "lucide-react";
import { css } from "styled-system/css";

import { copyToClipboard } from "../lib/clipboard.ts";
import { toast } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";

const copyBranchBtnClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  verticalAlign: "middle",
  border: "none",
  background: "transparent",
  color: "inherit",
  cursor: "pointer",
  paddingBlock: "px",
  paddingInline: "1",
  borderRadius: "xs",
  lineHeight: "[1]",
  opacity: "[0.6]",
  "&:hover, &:focus-visible": {
    opacity: "[1]",
    background: "control.bg",
    color: "text",
  },
});

/** A small copy icon for a branch name, styled like the commit-hash copy button. */
export const CopyBranchButton = ({ branch }: { branch: string }) => (
  <Tooltip content="Copy branch name">
    <button
      type="button"
      className={copyBranchBtnClass}
      aria-label={`Copy branch name ${branch}`}
      onClick={(event) => {
        event.stopPropagation();
        void copyToClipboard(branch).then((copied) =>
          toast(copied ? "Copied" : "Could not copy branch name"),
        );
      }}
    >
      <Copy size={11} aria-hidden="true" />
    </button>
  </Tooltip>
);
