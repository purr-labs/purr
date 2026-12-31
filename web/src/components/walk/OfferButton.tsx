// The button of one thing that is offered about walkthroughs, wherever that is.
import type { ReactNode } from "react";

import { Button } from "@/ui";
import { failureToast } from "../../actions.ts";
import type { Act, Offer } from "../../lib/walkTelling.ts";
import { useStopAiTurn, type AiOwner } from "../../queries/ai.ts";
import { perform, useWalkOwner } from "../../walkWriting.ts";
import { ButtonProgress } from "../Spinner.tsx";

interface Look {
  /** Whether it is the first thing to do where it is. */
  isMain?: boolean;
  size?: "sm" | "md";
}

const isClosing = ({ does }: Act): boolean => does === "closeEnd" || does === "closeStart";

export const OfferButton = ({
  offer: { label, act, isBusy = false },
  isMain = false,
  size = "md",
}: Look & { offer: Offer }): ReactNode => {
  const owner = useWalkOwner();
  if (act?.does === "stop") {
    return owner && <StopButton owner={owner} label={label} size={size} {...act} />;
  }
  return (
    <Button
      size={size}
      variant={isMain ? "primary" : act !== null && isClosing(act) ? "ghost" : "default"}
      disabled={act === null}
      onClick={() => {
        if (act !== null) perform(act);
      }}
    >
      {isBusy ? <ButtonProgress busy idleLabel={label} busyLabel="Starting…" /> : label}
    </Button>
  );
};

const StopButton = ({
  owner,
  conversation,
  turn,
  label,
  size,
}: Pick<Look, "size"> &
  Extract<Act, { does: "stop" }> & { owner: AiOwner; label: string }): ReactNode => {
  const stop = useStopAiTurn(owner, conversation);
  const isStopping = stop.variables === turn && (stop.isPending || stop.isSuccess);
  return (
    <Button
      size={size}
      disabled={isStopping}
      onClick={() =>
        stop.mutate(turn, {
          onError: (reason) => failureToast("Couldn't stop the walkthrough", reason),
        })
      }
    >
      <ButtonProgress busy={isStopping} idleLabel={label} busyLabel="Stopping…" />
    </Button>
  );
};
