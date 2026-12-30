// How a reader comes to a walkthrough: the switch to it, what is there before there is one, and how
// it goes while one is written. That is under the list, so nothing it says moves a stop.
import { MoreHorizontal, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { css } from "styled-system/css";

import {
  IconButton,
  MenuItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRoot,
  MenuTrigger,
  Segmented,
  Text,
} from "@/ui";
import { failureToast } from "../../actions.ts";
import { WALKTHROUGH } from "../../ask.ts";
import { keepFocus } from "../../lib/keepFocus.ts";
import type { WalkState } from "../../lib/walkState.ts";
import { ALL, type Block, type Offer, type Telling } from "../../lib/walkTelling.ts";
import { useDeleteAllAi, type AiOwner } from "../../queries/ai.ts";
import { useUi } from "../../store.ts";
import { useWalkView } from "../../walk.ts";
import {
  keepWalk,
  letGoOfWalk,
  noteShownWhy,
  perform,
  pickSidebar,
  useTelling,
  useWalkOwner,
} from "../../walkWriting.ts";
import { LoadingLine } from "../Spinner.tsx";
import { OfferButton } from "./OfferButton.tsx";
import { WalkSidebar } from "./WalkSidebar.tsx";

/* ------------------------------------------------------------ the switch and its menu */

const switchClass = css({
  flex: "none",
  display: "flex",
  alignItems: "center",
  gap: "2",
  paddingBlock: "3",
  paddingInline: "4",
});

const segmentsClass = css({
  flex: "[1]",
  minWidth: "[0]",
  display: "flex",
  "& > *": { flex: "[1]" },
});

const menuLayerClass = css({ zIndex: "popoverLayer" });

const SIDEBAR_MODES = [
  { value: "files", label: "Files" },
  { value: "walk", label: "Walkthrough" },
] as const satisfies readonly { value: WalkState["mode"]; label: string }[];

/** Which list the sidebar has. */
export const SidebarSwitch = ({ mode }: { mode: WalkState["mode"] }): ReactNode => {
  const owner = useWalkOwner();
  const { menu } = useTelling();
  return (
    <div className={switchClass} onMouseDown={keepFocus}>
      <div className={segmentsClass}>
        <Segmented
          aria-label="Sidebar"
          fullWidth
          value={mode}
          options={SIDEBAR_MODES}
          onValueChange={pickSidebar}
        />
      </div>
      {owner !== null && menu !== null && <WalkMenu owner={owner} {...menu} />}
    </div>
  );
};

/** What else can be done with a walkthrough there is, or that was begun. */
const WalkMenu = ({
  owner,
  canWrite,
  canDelete,
}: NonNullable<Telling["menu"]> & { owner: AiOwner }): ReactNode => {
  const scope = useUi((state) => state.scope);
  const remove = useDeleteAllAi(owner, WALKTHROUGH, scope);
  return (
    <MenuRoot>
      <MenuTrigger
        render={
          <IconButton
            variant="ghost"
            size="sm"
            icon={<MoreHorizontal size={14} aria-hidden="true" />}
            aria-label="More about this walkthrough"
          />
        }
      />
      <MenuPortal>
        <MenuPositioner side="bottom" align="end" sideOffset={4} className={menuLayerClass}>
          <MenuPopup tone="pop">
            <MenuItem
              icon={<RefreshCw size={14} aria-hidden="true" />}
              label="Write a new one"
              disabled={!canWrite}
              onClick={() => perform({ does: "begin", subject: ALL })}
            />
            <MenuItem
              tone="danger"
              icon={<Trash2 size={14} aria-hidden="true" />}
              label="Delete"
              disabled={!canDelete || remove.isPending}
              onClick={() => {
                letGoOfWalk();
                remove.mutate(undefined, {
                  onError: (reason) => {
                    keepWalk(scope);
                    failureToast("Couldn't delete the walkthrough", reason);
                  },
                });
              }}
            />
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
  );
};

/* ------------------------------------------------------------ what is said in it */

const startClass = css({
  flex: "[1]",
  minHeight: "[0]",
  overflowY: "auto",
  display: "flex",
  flexDirection: "column",
  alignItems: "stretch",
  gap: "5",
  paddingBlock: "5",
  paddingInline: "5",
});

const promiseClass = css({
  fontSize: "title",
  lineHeight: "[1.45]",
  textWrap: "pretty",
  overflowWrap: "anywhere",
});

const wideClass = css({ display: "grid" });

const statusClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3",
  fontSize: "small",
  lineHeight: "[1.45]",
  overflowWrap: "anywhere",
});

/** Under the list, of the same height whatever it says next. */
const footClass = css({
  flex: "none",
  boxSizing: "border-box",
  paddingBlock: "4",
  paddingInline: "5",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
});

const rowClass = css({ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "2" });

/** One line, cut at its end: paths go by in it, and what is under it stays where it is. */
const lineClass = css({
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
});

/** Framed for who was led here from the notice, also with the mouse. */
const reasonClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3",
  _focus: {
    outlineWidth: "2px",
    outlineStyle: "solid",
    outlineColor: "accent",
    outlineOffset: "3",
    borderRadius: "xs",
  },
});

/** One thing that is said, with what can be done about it; `main` is what to do first of all. */
const Said = ({ block, main }: { block: Block; main: Offer | null }): ReactNode => {
  const { kind, text, offers } = block;
  const isStart = kind === "start";
  return (
    <div className={statusClass} data-walk-said={kind}>
      {kind === "busy" || kind === "running" ? (
        <LoadingLine text={text} size="sm" inline />
      ) : isStart ? (
        <p className={promiseClass}>{text}</p>
      ) : kind === "end" ? (
        <Reason end={block} />
      ) : (
        <Text role={kind === "problem" ? "alert" : "status"}>{text}</Text>
      )}
      {kind === "running" && (
        <>
          <div className={lineClass} title={block.far}>
            {block.far}
          </div>
          {block.hint !== null && <Text tone="muted">{block.hint}</Text>}
        </>
      )}
      {offers.length > 0 && (
        <div className={isStart ? wideClass : rowClass}>
          {offers.map((offer) => (
            <OfferButton
              key={offer.label}
              offer={offer}
              isMain={offer === main}
              size={isStart ? "md" : "sm"}
            />
          ))}
        </div>
      )}
    </div>
  );
};

/** Why one ended, which who asked for it is led to. */
const Reason = ({
  end: { its, title, text, isWanted },
}: {
  end: Extract<Block, { kind: "end" }>;
}): ReactNode => {
  const reason = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isWanted) return;
    reason.current?.focus();
    noteShownWhy(its);
  }, [isWanted, its]);
  return (
    <div ref={reason} tabIndex={-1} className={reasonClass}>
      {title !== null && <Text weight="semibold">{title}</Text>}
      <Text role={title === null ? "status" : "alert"}>{text}</Text>
    </div>
  );
};

/** The sidebar of a walkthrough: the way to get one, or its list with how it goes under it. */
export const WalkColumn = (): ReactNode => {
  const walk = useWalkView();
  const { blocks, main } = useTelling();
  const said = blocks.map((block) => <Said key={block.key} block={block} main={main} />);
  if (walk === null) {
    return (
      <div className={startClass} data-walk-next="">
        {said}
      </div>
    );
  }
  return (
    <>
      <WalkSidebar key={walk.view.walk.id} view={walk.view} isCurrent={walk.isCurrent} />
      {said.map((one) => (
        <div key={one.key} className={footClass} data-walk-next="" onMouseDown={keepFocus}>
          {one}
        </div>
      ))}
    </>
  );
};
