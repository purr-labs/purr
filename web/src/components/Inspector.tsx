import { useMemo, type ReactNode, type RefObject } from "react";

import { resolveDrafts } from "../lib/drafts.ts";
import { inboxProgress } from "../lib/inbox.ts";
import { withShortcut } from "../lib/shortcuts.ts";
import { useNotes, useReview, useSession } from "../queries.ts";
import { setInspectorTab, useUi, type InspectorTab } from "../store.ts";
import { cx } from "../lib/cx.ts";
import { ConversationPane, conversationAriaLabel } from "./ConversationPane.tsx";
import { InboxPanel } from "./InboxPanel.tsx";
import { NotesPanel } from "./NotesPanel.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { CommentDiscussionIcon, InboxIcon, NoteIcon } from "./icons.tsx";
import styles from "./Inspector.module.css";

export interface InspectorProps {
  width?: number;
  paneRef?: RefObject<HTMLElement | null>;
}

export const Inspector = ({ width, paneRef }: InspectorProps = {}): ReactNode => {
  const activeTab: InspectorTab = useUi((state) => state.inspector.tab);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const scope = useUi((state) => state.scope);
  const review = useReview().data;
  const session = useSession().data;
  const notes = useNotes().data;

  const conversationCount = review?.conversation?.length ?? 0;
  const unresolvedCount = inboxProgress(review?.threads ?? []).unresolved;
  const draftCount = useMemo(
    () => resolveDrafts(drafts, review ?? undefined, session ?? undefined, scope, draftMeta).length,
    [drafts, draftMeta, review, session, scope],
  );
  const notesCount = notes?.notes?.length ?? 0;

  return (
    <aside
      className={cx("insp inspector-pane conversation-pane", styles["insp"])}
      aria-label="Inspector"
      tabIndex={-1}
      ref={paneRef}
      style={width !== undefined ? { width: `${width}px` } : undefined}
    >
      <div
        className={cx("icontabs insp-tabs", styles["icontabs"])}
        role="tablist"
        aria-label="Inspector tabs"
      >
        <Tooltip content={withShortcut("Conversation", "pr.toggleConversation")}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "convo"}
            aria-label={conversationAriaLabel(conversationCount)}
            className={cx(
              "insp-tab",
              activeTab === "convo" && "on",
              styles["insp-tab"],
              activeTab === "convo" && styles["on"],
            )}
            onClick={() => setInspectorTab("convo")}
          >
            <CommentDiscussionIcon />
            {conversationCount > 0 && (
              <span className={cx("n quiet", styles["n"], styles["quiet"])}>
                {conversationCount}
              </span>
            )}
          </button>
        </Tooltip>
        <Tooltip content={withShortcut("Review inbox", "pr.toggleInbox")}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "inbox"}
            aria-label={`Review inbox${unresolvedCount > 0 ? `, ${unresolvedCount} unresolved` : ""}${draftCount > 0 ? `, ${draftCount} draft${draftCount === 1 ? "" : "s"}` : ""}`}
            className={cx(
              "insp-tab",
              activeTab === "inbox" && "on",
              styles["insp-tab"],
              activeTab === "inbox" && styles["on"],
            )}
            onClick={() => setInspectorTab("inbox")}
          >
            <InboxIcon />
            {unresolvedCount > 0 ? (
              <span className={cx("n", styles["n"])}>{unresolvedCount}</span>
            ) : (
              draftCount > 0 && (
                <span className={cx("n quiet", styles["n"], styles["quiet"])}>{draftCount}</span>
              )
            )}
          </button>
        </Tooltip>
        <Tooltip content="Notes — your line notes across every commit and file">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "notes"}
            aria-label={`Notes${notesCount > 0 ? `, ${notesCount} note${notesCount === 1 ? "" : "s"}` : ""}`}
            className={cx(
              "insp-tab",
              activeTab === "notes" && "on",
              styles["insp-tab"],
              activeTab === "notes" && styles["on"],
            )}
            onClick={() => setInspectorTab("notes")}
          >
            <NoteIcon />
            {notesCount > 0 && (
              <span className={cx("n quiet", styles["n"], styles["quiet"])}>{notesCount}</span>
            )}
          </button>
        </Tooltip>
      </div>

      {activeTab === "convo" && (
        <ConversationPane className={cx("insp-convo", styles["insp-convo"])} />
      )}
      {activeTab === "inbox" && (
        <InboxPanel
          open={true}
          className={cx("insp-inbox", styles["insp-inbox"])}
          onClose={() => setInspectorTab("convo")}
        />
      )}
      {activeTab === "notes" && (
        <NotesPanel
          open={true}
          className={cx("insp-notes", styles["insp-notes"])}
          onClose={() => setInspectorTab("convo")}
        />
      )}
    </aside>
  );
};
