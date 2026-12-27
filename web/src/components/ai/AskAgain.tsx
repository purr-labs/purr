// Asking a question once more: about where its code is now, or of who answers now.
import type { ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import type { AiConversation, AiPlacesPayload } from "@purr/api-types";

import { Button, Flex, Text } from "@/ui";
import { refresh } from "../../actions.ts";
import { askAgain } from "../../ask.ts";
import { askSubjectOf, placeName } from "../../lib/aiPlaces.ts";
import { aiErrorText, isViewChanged, usePlacesNow, type AiOwner } from "../../queries/ai.ts";
import { ButtonProgress } from "../Spinner.tsx";

export const AskAgain = ({
  owner,
  conversation: { subject: saved, question, scope },
  isOlder,
}: {
  owner: AiOwner;
  conversation: AiConversation;
  /** Whether it is about an earlier version. */
  isOlder: boolean;
}): ReactNode => {
  const { places, ...rest } = askSubjectOf(saved);
  const { data, error, refetch } = usePlacesNow(owner, places, scope);
  const again = useMutation({
    networkMode: "always",
    mutationFn: ({ view, places: found }: AiPlacesPayload) => {
      const kept = found.flatMap((one) => ("place" in one ? [one.place] : []));
      return askAgain({ places: kept, ...rest }, question, view);
    },
  });
  if (error !== null) {
    return (
      <Flex css={{ alignItems: "center", gap: "3" }}>
        <Text size="caption" tone="danger" role="alert">
          {aiErrorText(error)}
        </Text>
        <Button size="sm" onClick={() => void refetch()}>
          Try again
        </Button>
      </Flex>
    );
  }
  const namesOf = (why: "changed" | "unknown"): string[] =>
    places.flatMap((place, index) => {
      const found = data?.places[index];
      if (found === undefined || !("lost" in found) || found.lost !== why) return [];
      const { folder, lines } = placeName(place);
      return [`${folder}${lines}`];
    });
  const changed = namesOf("changed");
  const unread = namesOf("unknown");
  if (places.length > 0 && changed.length + unread.length === places.length) {
    return <span>Select the lines to ask about them again.</span>;
  }
  const without = [
    ...(changed.length > 0
      ? [
          `Without ${changed.join(", ")}, which ${changed.length === 1 ? "is" : "are"} no longer there.`,
        ]
      : []),
    ...(unread.length > 0
      ? [`Without ${unread.join(", ")}, whose earlier version can no longer be read.`]
      : []),
  ];
  return (
    <>
      {without.length > 0 && <span>{without.join(" ")}</span>}
      {again.error !== null && (
        <Text size="caption" tone="danger" role="alert">
          {aiErrorText(again.error)}
        </Text>
      )}
      <Flex css={{ gap: "3" }}>
        <Button
          size="sm"
          disabled={data === undefined || again.isPending}
          onClick={() => data && again.mutate(data)}
        >
          <ButtonProgress
            busy={again.isPending}
            idleLabel={isOlder ? "Ask again about the current code" : "Ask again"}
            busyLabel="Asking…"
          />
        </Button>
        {isViewChanged(again.error) && (
          <Button size="sm" onClick={() => void refresh()}>
            Refresh
          </Button>
        )}
      </Flex>
    </>
  );
};
