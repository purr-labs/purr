import { useMemo, type ReactNode } from "react";
import { Copy, CornerUpRight, Trash2 } from "lucide-react";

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
  type ReplyDraftEntry,
  type ResolvedDraft,
} from "../lib/drafts.ts";
import { conversationCommentKey, editCommentKey, replyKey, useInflight } from "../lib/inflight.ts";
import { shortcutText } from "../lib/shortcuts.ts";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { useReview, useSession } from "../queries.ts";
import { useUi, type ComposerTarget } from "../store.ts";
import { copyCommentMarkdown } from "./CommentControls.tsx";
import { Composer, FileComposer, useComposerDraft } from "./DiffPane.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { ButtonProgress } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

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
  onJump: () => void;
  onDelete: () => void;
}): ReactNode => (
  <header>
    <span className="mono">{label}</span>
    <span className="btn-row btn-row-tight">
      <Tooltip content={jumpLabel}>
        <button
          type="button"
          className="btn btn-ghost btn-icon-btn draft-banner-action"
          aria-label={jumpLabel}
          onClick={onJump}
        >
          <CornerUpRight size={13} aria-hidden="true" />
        </button>
      </Tooltip>
      <Tooltip content="Copy markdown">
        <button
          type="button"
          className="btn btn-ghost btn-icon-btn draft-banner-action"
          aria-label="Copy draft"
          onClick={onCopy}
        >
          <Copy size={13} aria-hidden="true" />
        </button>
      </Tooltip>
      <Tooltip content="Delete draft">
        <button
          type="button"
          className="btn btn-ghost btn-icon-btn draft-banner-discard"
          aria-label="Delete draft"
          data-draft-key={draftKey}
          disabled={busy}
          onClick={onDelete}
        >
          <Trash2 size={13} aria-hidden="true" />
        </button>
      </Tooltip>
    </span>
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
  const mention = useMentionAutocomplete();
  const review = useReview().data;
  const thread = review?.threads.find((t) => t.id === entry.threadId);
  const draft = useComposerDraft(entry.key, mention.textareaRef);
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  draft.bindUpload(attach);
  const busy = useInflight(replyKey(entry.threadId)) || attach.uploading;

  const send = async (resolve: boolean): Promise<void> => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      onClose();
      return;
    }
    draft.submitting(body);
    const ok =
      thread && (fromInbox || resolve)
        ? await replyToThreadFromInbox(thread, body, { resolve })
        : await replyToThread(entry.threadId, body);
    if (ok) {
      draft.sent();
      onClose();
    }
  };

  const cancel = (): void => {
    draft.cancel();
    onClose();
  };

  const canResolve = Boolean(thread && !thread.isResolved && thread.viewerCanResolve);

  return (
    <div className="comment-card draft">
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
      <div className="btn-row">
        <button type="button" className="btn" onClick={cancel} disabled={busy}>
          Cancel
        </button>
        <button
          type="button"
          className={canResolve ? "btn" : "btn btn-primary"}
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void send(false)}
        >
          <ButtonProgress busy={busy} idleLabel="Reply" busyLabel="Replying…" />
        </button>
        {canResolve && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void send(true)}
          >
            <ButtonProgress busy={busy} idleLabel="Reply & resolve" busyLabel="Replying…" />
          </button>
        )}
      </div>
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
  draft.bindUpload(attach);
  const busy = useInflight(editCommentKey(entry.commentId)) || attach.uploading;

  const save = async (): Promise<void> => {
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
    if (saved) {
      draft.sent();
      onClose();
    }
  };

  const cancel = (): void => {
    draft.cancel();
    onClose();
  };

  const isConvoTarget = target?.kind === "conversation" || target?.kind === "review";

  return (
    <div className="comment-card draft">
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
      <div className="btn-row">
        <button type="button" className="btn" onClick={cancel} disabled={busy}>
          Cancel
        </button>
        <Tooltip content={shortcutText("editor.submit")}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !target}
            aria-busy={busy || undefined}
            onClick={() => void save()}
          >
            <ButtonProgress busy={busy} idleLabel="Save" busyLabel="Saving…" />
          </button>
        </Tooltip>
      </div>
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
  draft.bindUpload(attach);
  const busy = useInflight(pr ? conversationCommentKey(pr) : null) || attach.uploading;

  const send = async (): Promise<void> => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      onClose();
      return;
    }
    draft.submitting(body);
    if (await addConversationComment(body)) {
      draft.sent();
      onClose();
    }
  };

  const cancel = (): void => {
    draft.cancel();
    onClose();
  };

  return (
    <div className="comment-card draft">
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
      <div className="btn-row">
        <button type="button" className="btn" onClick={cancel} disabled={busy}>
          Cancel
        </button>
        <Tooltip content={shortcutText("editor.submit")}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void send()}
          >
            <ButtonProgress busy={busy} idleLabel="Comment" busyLabel="Commenting…" />
          </button>
        </Tooltip>
      </div>
    </div>
  );
};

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
    default:
      return <ConversationSurfaceDraftEditor resolved={resolved} entry={entry} onClose={onClose} />;
  }
};
