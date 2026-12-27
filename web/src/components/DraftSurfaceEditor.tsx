import { useMemo, type ReactNode } from "react";
import { Copy, CornerUpRight, Trash2 } from "lucide-react";
import { cx, sva } from "styled-system/css";
import { button } from "styled-system/recipes";

import { Button, HStack, IconButton, Text, Tooltip, Wrap } from "@/ui";
import {
  addConversationComment,
  discardDraft,
  jumpToDraft,
  replyToThread,
  replyToThreadFromInbox,
  updateComment,
  updateConversationComment,
  updateSubmittedReview,
} from "../actions.ts";
import {
  findEditableCommentTarget,
  type ConversationDraftEntry,
  type EditDraftEntry,
  type PostingEditDraftEntry,
  type ReplyDraftEntry,
  type ResolvedDraft,
} from "../lib/drafts.ts";
import { conversationCommentKey, editCommentKey, replyKey, useInflight } from "../lib/inflight.ts";
import { shortcutText } from "../lib/shortcuts.ts";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { useReview, useSession } from "../queries.ts";
import { selectDescribedPr, useUi, type ComposerTarget } from "../store.ts";
import { copyCommentMarkdown } from "./CommentControls.tsx";
import { Composer, FileComposer, useComposerDraft } from "./DiffPane.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { ButtonProgress } from "./Spinner.tsx";
import { ActingAs } from "./ActingAs.tsx";

const draftSurfaceRecipe = sva({
  slots: ["card", "header", "discardBtn"],
  base: {
    card: {
      display: "flex",
      flexDirection: "column",
      gap: "3",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "yellow",
      borderRadius: "card",
      background: "bg.raised",
      boxShadow: "commentCard",
      paddingBlock: "4",
      paddingInline: "4.5",
      fontFamily: "sans",
      maxWidth: "[820px]",
      transform: "[translate(0)]",
    },
    header: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: "2",
      color: "text.muted",
      fontSize: "small",
    },
    discardBtn: {
      "&:hover:not(:disabled)": {
        color: "red",
      },
    },
  },
});

const draftSurfaceClasses = draftSurfaceRecipe();

const SurfaceDraftHeader = ({
  label,
  jumpLabel = "Open in diff",
  draftKey,
  busy,
  onCopy,
  onJump,
  onDelete,
}: {
  label: string;
  jumpLabel?: string;
  draftKey: string;
  busy: boolean;
  onCopy: () => void;
  /** Absent when the draft has nowhere to open (a refused edit whose comment was posted). */
  onJump?: () => void;
  onDelete: () => void;
}): ReactNode => (
  <header className={draftSurfaceClasses.header}>
    <Text mono size="small" tone="muted">
      {label}
    </Text>
    <HStack gap="2" justify="end">
      {onJump && (
        <Tooltip content={jumpLabel}>
          <IconButton
            variant="ghost"
            size="sm"
            icon={<CornerUpRight size={13} aria-hidden="true" />}
            aria-label={jumpLabel}
            onClick={onJump}
          />
        </Tooltip>
      )}
      <Tooltip content="Copy markdown">
        <IconButton
          variant="ghost"
          size="sm"
          icon={<Copy size={13} aria-hidden="true" />}
          aria-label="Copy draft"
          onClick={onCopy}
        />
      </Tooltip>
      <Tooltip content="Delete draft">
        <button
          type="button"
          className={cx(
            button({ variant: "ghost", size: "sm", icon: true }),
            draftSurfaceClasses.discardBtn,
          )}
          aria-label="Delete draft"
          data-draft-key={draftKey}
          disabled={busy}
          onClick={onDelete}
        >
          <Trash2 size={13} aria-hidden="true" />
        </button>
      </Tooltip>
    </HStack>
  </header>
);

const ReplySurfaceDraftEditor = ({
  resolved,
  entry,
  fromInbox,
  onClose,
}: {
  resolved: ResolvedDraft;
  entry: ReplyDraftEntry;
  fromInbox?: boolean;
  onClose: () => void;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const mention = useMentionAutocomplete();
  const review = useReview().data;
  const thread = review?.threads.find((t) => t.id === entry.threadId);
  const draft = useComposerDraft(entry.key, mention.textareaRef);
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  const busy = useInflight(replyKey(entry.threadId)) || attach.uploading;
  // A tab still opening keeps the draft editable, locally, and sends nothing until it is described.
  const writable = useUi(selectDescribedPr) !== null;

  const send = async (resolve: boolean): Promise<void> => {
    // First: a tab still opening sends nothing and leaves the draft exactly as it is.
    if (!writable) return;
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      onClose();
      return;
    }
    draft.submitting(body);
    const outcome =
      thread && (fromInbox || resolve)
        ? await replyToThreadFromInbox(thread, body, { resolve })
        : await replyToThread(entry.threadId, body);
    if (outcome.posted && outcome.closes) onClose();
  };

  const cancel = (): void => {
    draft.cancel();
    onClose();
  };

  const canResolve = Boolean(thread && !thread.isResolved && thread.viewerCanResolve);

  return (
    <div data-draft-editor="" className={draftSurfaceClasses.card}>
      <SurfaceDraftHeader
        label={resolved.locationLabel}
        draftKey={entry.key}
        busy={busy}
        onCopy={() => {
          const raw = mention.textareaRef.current?.value ?? draft.initial;
          if (raw.trim()) copyCommentMarkdown(raw);
        }}
        onJump={() => jumpToDraft(resolved)}
        onDelete={() => {
          discardDraft(entry.key);
          onClose();
        }}
      />
      <MarkdownEditor
        placeholder="Reply…"
        autoFocus
        readOnly={busy}
        defaultValue={draft.initial || entry.text}
        onBlur={draft.onBlur}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        onSubmit={() => {
          if (!busy) void send(false);
        }}
        onCancel={() => {
          if (!busy) cancel();
        }}
      />
      <Wrap gap="4" justify="end" align="center">
        <ActingAs pr={pr} />
        <Button onClick={cancel} disabled={busy}>
          Cancel
        </Button>
        <Button
          variant={canResolve ? "default" : "primary"}
          disabled={busy || !writable}
          aria-busy={busy || undefined}
          onClick={() => void send(false)}
        >
          <ButtonProgress busy={busy} idleLabel="Reply" busyLabel="Replying…" />
        </Button>
        {canResolve && (
          <Button
            variant="primary"
            disabled={busy || !writable}
            aria-busy={busy || undefined}
            onClick={() => void send(true)}
          >
            <ButtonProgress busy={busy} idleLabel="Reply & resolve" busyLabel="Replying…" />
          </Button>
        )}
      </Wrap>
    </div>
  );
};

const EditSurfaceDraftEditor = ({
  resolved,
  entry,
  onClose,
}: {
  resolved: ResolvedDraft;
  entry: EditDraftEntry;
  onClose: () => void;
}): ReactNode => {
  const mention = useMentionAutocomplete();
  const review = useReview().data;
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const target = useMemo(
    () =>
      review
        ? findEditableCommentTarget(entry.commentId, review, session ?? undefined, scope)
        : null,
    [entry.commentId, review, session, scope],
  );
  const draft = useComposerDraft(entry.key, mention.textareaRef, {
    baseline: target?.body,
  });
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  const busy = useInflight(editCommentKey(entry.commentId)) || attach.uploading;
  // A tab still opening keeps the draft editable, locally, and sends nothing until it is described.
  const writable = useUi(selectDescribedPr) !== null;

  // A comment the viewer can no longer edit (its provider edits none of its kind, or the right
  // was lost) keeps its draft to copy or discard, and saves nothing.
  const locked = target !== null && !target.viewerCanUpdate;

  const save = async (): Promise<void> => {
    // First: a tab still opening sends nothing and leaves the draft exactly as it is.
    if (!writable || locked) return;
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!target || !body) {
      draft.discard();
      onClose();
      return;
    }
    draft.submitting(body);
    const saved =
      body === target.body
        ? true
        : target.kind === "thread"
          ? await updateComment(entry.commentId, body)
          : target.kind === "conversation"
            ? await updateConversationComment(entry.commentId, body)
            : await updateSubmittedReview(entry.commentId, body);
    if (saved) onClose();
  };

  const cancel = (): void => {
    draft.cancel();
    onClose();
  };

  const isConvoTarget = target?.kind === "conversation" || target?.kind === "review";

  return (
    <div data-draft-editor="" className={draftSurfaceClasses.card}>
      <SurfaceDraftHeader
        label={resolved.locationLabel}
        jumpLabel={isConvoTarget ? "Open in conversation" : "Open in diff"}
        draftKey={entry.key}
        busy={busy}
        onCopy={() => {
          const raw = mention.textareaRef.current?.value ?? draft.initial;
          if (raw.trim()) copyCommentMarkdown(raw);
        }}
        onJump={() => jumpToDraft(resolved)}
        onDelete={() => {
          discardDraft(entry.key);
          onClose();
        }}
      />
      <MarkdownEditor
        autoFocus
        readOnly={busy}
        defaultValue={draft.initial || entry.text}
        onBlur={draft.onBlur}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        onSubmit={() => {
          if (!busy) void save();
        }}
        onCancel={() => {
          if (!busy) cancel();
        }}
      />
      <Wrap gap="4" justify="end" align="center">
        {locked && (
          <Text size="small" tone="muted" data-draft-locked="">
            This can't be edited here: copy the text or discard the draft.
          </Text>
        )}
        <Button onClick={cancel} disabled={busy}>
          Cancel
        </Button>
        <Tooltip content={shortcutText("editor.submit")}>
          <Button
            variant="primary"
            disabled={busy || !target || !writable || locked}
            aria-busy={busy || undefined}
            onClick={() => void save()}
          >
            <ButtonProgress busy={busy} idleLabel="Save" busyLabel="Saving…" />
          </Button>
        </Tooltip>
      </Wrap>
    </div>
  );
};

const ConversationSurfaceDraftEditor = ({
  resolved,
  entry,
  onClose,
}: {
  resolved: ResolvedDraft;
  entry: ConversationDraftEntry;
  onClose: () => void;
}): ReactNode => {
  const mention = useMentionAutocomplete();
  const pr = useUi((state) => state.pr);
  const draft = useComposerDraft(entry.key, mention.textareaRef);
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  const busy = useInflight(pr ? conversationCommentKey(pr) : null) || attach.uploading;
  // A tab still opening keeps the draft editable, locally, and sends nothing until it is described.
  const writable = useUi(selectDescribedPr) !== null;

  const send = async (): Promise<void> => {
    // First: a tab still opening sends nothing and leaves the draft exactly as it is.
    if (!writable) return;
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      onClose();
      return;
    }
    draft.submitting(body);
    if (await addConversationComment(body)) onClose();
  };

  const cancel = (): void => {
    draft.cancel();
    onClose();
  };

  return (
    <div data-draft-editor="" className={draftSurfaceClasses.card}>
      <SurfaceDraftHeader
        label={resolved.locationLabel}
        jumpLabel="Open in conversation"
        draftKey={entry.key}
        busy={busy}
        onCopy={() => {
          const raw = mention.textareaRef.current?.value ?? draft.initial;
          if (raw.trim()) copyCommentMarkdown(raw);
        }}
        onJump={() => jumpToDraft(resolved)}
        onDelete={() => {
          discardDraft(entry.key);
          onClose();
        }}
      />
      <MarkdownEditor
        placeholder="Leave a comment on this PR…"
        autoFocus
        readOnly={busy}
        defaultValue={draft.initial || entry.text}
        onBlur={draft.onBlur}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        onSubmit={() => {
          if (!busy) void send();
        }}
        onCancel={() => {
          if (!busy) cancel();
        }}
      />
      <Wrap gap="4" justify="end" align="center">
        <ActingAs pr={pr} />
        <Button onClick={cancel} disabled={busy}>
          Cancel
        </Button>
        <Tooltip content={shortcutText("editor.submit")}>
          <Button
            variant="primary"
            disabled={busy || !writable}
            aria-busy={busy || undefined}
            onClick={() => void send()}
          >
            <ButtonProgress busy={busy} idleLabel="Comment" busyLabel="Commenting…" />
          </Button>
        </Tooltip>
      </Wrap>
    </div>
  );
};

/**
 * An edit refused while its comment was being posted: not edited here. While the comment is
 * still queued it opens on the comment; once posted, its text is offered to copy.
 */
const PostingEditDraftCard = ({
  resolved,
  entry,
  onClose,
}: {
  resolved: ResolvedDraft;
  entry: PostingEditDraftEntry;
  onClose: () => void;
}): ReactNode => (
  <div data-draft-editor="" className={draftSurfaceClasses.card}>
    <SurfaceDraftHeader
      label={resolved.locationLabel}
      jumpLabel="Open on the comment"
      draftKey={entry.key}
      busy={false}
      onCopy={() => copyCommentMarkdown(entry.text)}
      {...(resolved.posted ? {} : { onJump: () => jumpToDraft(resolved) })}
      onDelete={() => {
        discardDraft(entry.key);
        onClose();
      }}
    />
    <Text size="small">{entry.text}</Text>
  </div>
);

export const DraftSurfaceEditor = ({
  resolved,
  fromInbox,
  onClose,
}: {
  resolved: ResolvedDraft;
  fromInbox?: boolean;
  onClose: () => void;
}): ReactNode => {
  const { entry } = resolved;
  const lineTarget = useMemo((): ComposerTarget | null => {
    if (entry.kind !== "line") return null;
    return {
      path: entry.path,
      side: entry.side,
      line: entry.line,
      ...(entry.startLine !== undefined ? { startLine: entry.startLine } : {}),
      ...(entry.startSide !== undefined ? { startSide: entry.startSide } : {}),
      ...(entry.meta?.rightStartLine !== undefined
        ? { rightStartLine: entry.meta.rightStartLine }
        : {}),
      ...(entry.meta?.leftEndLine !== undefined ? { leftEndLine: entry.meta.leftEndLine } : {}),
      ...(entry.meta?.revs !== undefined ? { revs: entry.meta.revs } : {}),
      draftKey: entry.key,
    };
  }, [entry]);

  switch (entry.kind) {
    case "line":
      return (
        <Composer
          target={lineTarget!}
          scopeOverride={entry.meta?.scope}
          oldPathOverride={entry.meta?.oldPath}
          headerLabel={resolved.locationLabel}
          onJump={() => jumpToDraft(resolved)}
          onDone={onClose}
          pinVisit={false}
        />
      );
    case "file":
      return (
        <FileComposer
          path={entry.path}
          draftKey={entry.key}
          scopeOverride={entry.meta?.scope}
          headerLabel={resolved.locationLabel}
          onJump={() => jumpToDraft(resolved)}
          onDone={onClose}
          pinVisit={false}
        />
      );
    case "reply":
      return (
        <ReplySurfaceDraftEditor
          resolved={resolved}
          entry={entry}
          fromInbox={fromInbox}
          onClose={onClose}
        />
      );
    case "edit":
      return <EditSurfaceDraftEditor resolved={resolved} entry={entry} onClose={onClose} />;
    case "posting-edit":
      return <PostingEditDraftCard resolved={resolved} entry={entry} onClose={onClose} />;
    default:
      return <ConversationSurfaceDraftEditor resolved={resolved} entry={entry} onClose={onClose} />;
  }
};
