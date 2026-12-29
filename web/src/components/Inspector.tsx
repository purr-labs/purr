import { lazy, Suspense, useEffect, useMemo, type ReactNode, type RefObject } from "react";
import { FileStack, MessageCircleQuestion, Route, X } from "lucide-react";
import { css, cx, sva } from "styled-system/css";

import { Button, IconButton, Kbd, Text, Tooltip } from "@/ui";
import { shouldShowInboxQueueHint } from "../lib/discovery.ts";
import { resolveDrafts } from "../lib/drafts.ts";
import { inboxProgress } from "../lib/inbox.ts";
import { shortcutText, withShortcut } from "../lib/shortcuts.ts";
import { useNotes, useReview, useSession } from "../queries.ts";
import { useAiReady } from "../queries/ai.ts";
import { useArtifactsNewest } from "../queries/artifacts.ts";
import { prKey } from "../queries/keys.ts";
import { useCapability } from "../queries/session.ts";
import { dismissDiscoveryHint, setInspectorTab, useUi, type InspectorTab } from "../store.ts";
import { ArtifactsPanel } from "./artifacts/ArtifactsPanel.tsx";
import { ConversationFindButton } from "./ConversationFindBar.tsx";
import { ConversationPane, conversationAriaLabel } from "./ConversationPane.tsx";
import { InboxPanel } from "./InboxPanel.tsx";
import { NotesPanel } from "./NotesPanel.tsx";
import { CommentDiscussionIcon, InboxIcon, NoteIcon } from "./icons.tsx";

const LazyRabbitHoleInspectorPanel = lazy(() =>
  import("./RabbitHole.tsx").then((m) => ({ default: m.RabbitHoleInspectorPanel })),
);

const LazyExplainPanel = lazy(() =>
  import("./ai/ExplainPanel.tsx").then((m) => ({ default: m.ExplainPanel })),
);

const inspectorRecipe = sva({
  slots: ["insp", "strip", "icontabs", "stripAction", "tab", "badge", "badgeQuiet", "rabbitDot"],
  base: {
    insp: {
      flex: "none",
      display: "flex",
      flexDirection: "column",
      minHeight: "[0]",
      minWidth: "[0]",
      borderLeftWidth: "1px",
      borderLeftStyle: "solid",
      borderLeftColor: "hairline",
      background: "bg.sunken",
      outline: "[none]",
    },
    strip: {
      position: "relative",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      height: "[30px]",
      flex: "none",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
      background: "bg.sunken",
    },
    icontabs: {
      display: "flex",
      alignItems: "center",
      gap: "1",
    },
    // Out of the row, so the tabs stay centred and still as it comes and goes.
    stripAction: {
      position: "absolute",
      right: "3",
    },
    tab: {
      width: "[30px]",
      height: "controlSm",
      borderRadius: "sm",
      display: "grid",
      placeItems: "center",
      color: "text.muted",
      position: "relative",
      background: "transparent",
      borderWidth: "0",
      cursor: "pointer",
      padding: "0",
      "&:hover": {
        color: "text",
        background: "control.hover",
      },
      '&[aria-selected="true"]': {
        color: "accent",
      },
      '&[aria-selected="true"]::after': {
        content: '""',
        position: "absolute",
        left: "3.5",
        right: "3.5",
        // oxlint-disable-next-line @pandacss/prefer-token -- -4px bottom offset sits on tab bar hairline
        bottom: "[-4px]",
        // oxlint-disable-next-line @pandacss/prefer-token -- 2px indicator height
        height: "[2px]",
        background: "accent",
        // oxlint-disable-next-line @pandacss/prefer-token -- 1px active indicator radius
        borderRadius: "[1px]",
      },
    },
    badge: {
      position: "absolute",
      top: "px",
      right: "px",
      fontSize: "2xs",
      fontWeight: "semibold",
      background: "red",
      color: "red.fg",
      borderRadius: "control",
      paddingBlock: "0",
      paddingInline: "1.5",
      lineHeight: "[12px]",
    },
    badgeQuiet: {
      background: "text.muted",
    },
    rabbitDot: {
      position: "absolute",
      top: "1",
      right: "1",
      width: "[6px]",
      height: "[6px]",
      borderRadius: "full",
      background: "accent",
    },
  },
});

const inspectorClasses = inspectorRecipe();

const inboxHintSlotClass = css({
  paddingBlockStart: "4",
  paddingInline: "4",
  flex: "none",
});

const inboxHintCardClass = css({
  paddingBlock: "4",
  paddingInline: "4",
  borderRadius: "control",
  background: "bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  fontSize: "caption",
  lineHeight: "[1.4]",
  color: "text.muted",
  display: "flex",
  flexDirection: "column",
  gap: "3",
});

const inboxHintTopRowClass = css({
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "space-between",
  gap: "3",
});

const inboxHintTextClass = css({
  flex: "[1]",
  minWidth: "[0]",
});

const inboxHintActionsClass = css({
  display: "flex",
  alignItems: "center",
});

/**
 * The Artifacts tab, with the number of the PR's artifacts (discovery's newest list) as a quiet
 * badge. Mounted only where the PR's provider serves artifacts, so nothing is read elsewhere.
 */
const ArtifactsTab = ({ selected }: { selected: boolean }): ReactNode => {
  const count = useArtifactsNewest().data?.artifacts.length ?? 0;
  return (
    <Tooltip content="Artifacts — reports and documents attached to this PR">
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        aria-label={`Artifacts${count > 0 ? `, ${count} artifact${count === 1 ? "" : "s"}` : ""}`}
        className={inspectorClasses.tab}
        onClick={() => setInspectorTab("artifacts")}
      >
        <FileStack size={16} aria-hidden="true" />
        {count > 0 && (
          <span className={cx(inspectorClasses.badge, inspectorClasses.badgeQuiet)}>{count}</span>
        )}
      </button>
    </Tooltip>
  );
};

/** The Explain tab: there once AI is set up, or while it says how to. */
const ExplainTab = ({ selected }: { selected: boolean }): ReactNode =>
  useAiReady() || selected ? (
    <Tooltip content="Explain — answers about lines you ask AI about">
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        aria-label="Explain"
        className={inspectorClasses.tab}
        onClick={() => setInspectorTab("explain")}
      >
        <MessageCircleQuestion size={16} aria-hidden="true" />
      </button>
    </Tooltip>
  ) : null;

export interface InspectorProps {
  width?: number;
  paneRef?: RefObject<HTMLElement | null>;
}

export const Inspector = ({ width, paneRef }: InspectorProps = {}): ReactNode => {
  const storedTab: InspectorTab = useUi((state) => state.inspector.tab);
  const artifactsOffered = useCapability("artifacts");
  // A tab left on Artifacts shows Conversation for a PR whose provider has none.
  const activeTab: InspectorTab =
    storedTab === "artifacts" && !artifactsOffered ? "convo" : storedTab;
  const pr = useUi((state) => state.pr);
  const showDiscoveryHints = useUi((state) => state.showDiscoveryHints);
  const dismissedHints = useUi((state) => state.dismissedHints);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const scope = useUi((state) => state.scope);
  const hasRabbitHole = useUi((state) => state.rabbitHole !== null);
  const review = useReview().data;
  const session = useSession().data;
  const notes = useNotes().data;

  useEffect(() => {
    if (activeTab === "inbox" && !dismissedHints.includes("inbox-queue")) {
      dismissDiscoveryHint("inbox-queue");
    }
  }, [activeTab, dismissedHints]);

  const conversationCount = review?.conversation?.length ?? 0;
  const unresolvedCount = inboxProgress(review?.threads ?? []).unresolved;
  const showInboxHint =
    activeTab === "convo" &&
    shouldShowInboxQueueHint({
      inspectorTab: "convo",
      unresolvedCount,
      dismissedHints,
      showDiscoveryHints,
    });
  const draftCount = useMemo(
    () => resolveDrafts(drafts, review ?? undefined, session ?? undefined, scope, draftMeta).length,
    [drafts, draftMeta, review, session, scope],
  );
  const notesCount = notes?.notes?.length ?? 0;

  return (
    <aside
      data-inspector=""
      className={inspectorClasses.insp}
      aria-label="Inspector"
      tabIndex={-1}
      ref={paneRef}
      style={width !== undefined ? { width: `${width}px` } : undefined}
    >
      <div className={inspectorClasses.strip}>
        <div className={inspectorClasses.icontabs} role="tablist" aria-label="Inspector tabs">
          <Tooltip content={withShortcut("Conversation", "pr.toggleConversation")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "convo"}
              aria-label={conversationAriaLabel(conversationCount)}
              className={inspectorClasses.tab}
              onClick={() => setInspectorTab("convo")}
            >
              <CommentDiscussionIcon />
              {conversationCount > 0 && (
                <span className={cx(inspectorClasses.badge, inspectorClasses.badgeQuiet)}>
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
              className={inspectorClasses.tab}
              onClick={() => setInspectorTab("inbox")}
            >
              <InboxIcon />
              {unresolvedCount > 0 ? (
                <span className={inspectorClasses.badge}>{unresolvedCount}</span>
              ) : (
                draftCount > 0 && (
                  <span className={cx(inspectorClasses.badge, inspectorClasses.badgeQuiet)}>
                    {draftCount}
                  </span>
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
              className={inspectorClasses.tab}
              onClick={() => setInspectorTab("notes")}
            >
              <NoteIcon />
              {notesCount > 0 && (
                <span className={cx(inspectorClasses.badge, inspectorClasses.badgeQuiet)}>
                  {notesCount}
                </span>
              )}
            </button>
          </Tooltip>
          <Tooltip content={withShortcut("Value flow — trace symbol flow", "pr.rabbitHole")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "rabbit"}
              aria-label="Value flow"
              className={inspectorClasses.tab}
              onClick={() => setInspectorTab("rabbit")}
            >
              <Route size={16} aria-hidden="true" />
              {hasRabbitHole && (
                <span
                  className={inspectorClasses.rabbitDot}
                  data-rabbit-active-dot=""
                  aria-hidden="true"
                />
              )}
            </button>
          </Tooltip>
          {artifactsOffered && <ArtifactsTab selected={activeTab === "artifacts"} />}
          <ExplainTab selected={activeTab === "explain"} />
        </div>
        {activeTab === "convo" && (
          <div className={inspectorClasses.stripAction}>
            <ConversationFindButton />
          </div>
        )}
      </div>

      {showInboxHint && (
        <div className={inboxHintSlotClass}>
          <div data-discovery-hint="inbox-queue" className={inboxHintCardClass}>
            <div className={inboxHintTopRowClass}>
              <span className={inboxHintTextClass}>
                <Text as="strong" size="caption" weight="semibold">
                  {unresolvedCount} unresolved threads
                </Text>{" "}
                — triage them one by one with <Kbd>{shortcutText("pr.toggleInbox")}</Kbd>.
              </span>
              <IconButton
                variant="ghost"
                size="xs"
                aria-label="Dismiss inbox tip"
                onClick={() => dismissDiscoveryHint("inbox-queue")}
                icon={<X size={12} aria-hidden="true" />}
              />
            </div>
            <div className={inboxHintActionsClass}>
              <Button size="sm" onClick={() => setInspectorTab("inbox")}>
                Switch to Inbox <Kbd>{shortcutText("pr.toggleInbox")}</Kbd>
              </Button>
            </div>
          </div>
        </div>
      )}

      {activeTab === "convo" && <ConversationPane inInspector />}
      {activeTab === "inbox" && (
        <InboxPanel open={true} inInspector onClose={() => setInspectorTab("convo")} />
      )}
      {activeTab === "notes" && (
        <NotesPanel open={true} inInspector onClose={() => setInspectorTab("convo")} />
      )}
      {activeTab === "artifacts" && pr && <ArtifactsPanel key={prKey(pr)} />}
      {activeTab === "rabbit" && (
        <Suspense fallback={null}>
          <LazyRabbitHoleInspectorPanel />
        </Suspense>
      )}
      {activeTab === "explain" && pr && (
        <Suspense fallback={null}>
          <LazyExplainPanel key={prKey(pr)} pr={pr} />
        </Suspense>
      )}
    </aside>
  );
};
