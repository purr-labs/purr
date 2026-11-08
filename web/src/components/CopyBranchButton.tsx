import { Copy } from "lucide-react";

import { copyToClipboard } from "../lib/clipboard.ts";
import { toast } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";

/** A small copy icon for a branch name, styled like the commit-hash copy button. */
export const CopyBranchButton = ({ branch }: { branch: string }) => (
  <Tooltip content="Copy branch name">
    <button
      type="button"
      className="commit-copy"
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
