// A button under an answer that asks for more of it.
import type { ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import type { AiStarted } from "@purr/api-types";

import { Button, Flex, Text } from "@/ui";
import { aiErrorText } from "../../queries/ai.ts";
import { ButtonProgress } from "../Spinner.tsx";

export const AskOn = ({
  label,
  note,
  ask,
}: {
  label: string;
  /** What it does, where the label does not say it all. */
  note?: string;
  ask: () => Promise<AiStarted>;
}): ReactNode => {
  const { mutate, error, isPending } = useMutation({ networkMode: "always", mutationFn: ask });
  return (
    <Flex css={{ alignItems: "center", justifyContent: "space-between", gap: "3" }}>
      {error !== null ? (
        <Text size="caption" tone="danger" role="alert">
          {aiErrorText(error)}
        </Text>
      ) : (
        note !== undefined && (
          <Text size="caption" tone="muted">
            {note}
          </Text>
        )
      )}
      <Button size="sm" disabled={isPending} onClick={() => mutate()}>
        <ButtonProgress busy={isPending} idleLabel={label} busyLabel="Asking…" />
      </Button>
    </Flex>
  );
};
