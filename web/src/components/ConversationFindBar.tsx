import type { ReactNode } from "react";
import { Search } from "lucide-react";
import { IconButton, Tooltip } from "@/ui";

import { conversationFind } from "../lib/conversationFind.ts";
import { PaneFindBar } from "./PaneFindBar.tsx";

/** The Conversation pane's find bar, while it is open. */
export const ConversationFindBar = (props: {
  onClose: () => void;
  /** The bar's height in the pane's header: called as it opens, and with 0 as it closes. */
  onHeight: (height: number) => void;
}): ReactNode => <PaneFindBar find={conversationFind} label="Find in conversation" {...props} />;

/** Opens the bar, or puts the focus back in it. */
export const ConversationFindButton = (): ReactNode => (
  <Tooltip content="Find in conversation">
    <IconButton
      variant="ghost"
      size="sm"
      icon={<Search size={16} aria-hidden="true" />}
      aria-label="Find in conversation"
      onClick={conversationFind.open}
    />
  </Tooltip>
);
