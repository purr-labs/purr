// To who waited for what is new: why there is no more of it. The reason itself is in the sidebar.
import type { ReactNode } from "react";

import { Text } from "@/ui";
import { useTelling } from "../../walkWriting.ts";
import { OfferButton } from "./OfferButton.tsx";

/** Nothing once the reader closed that, or while there is nothing to see. */
export const WhyShort = (): ReactNode => {
  const why = useTelling().short?.why ?? null;
  return (
    why && (
      <>
        {why.text !== null && <Text role="alert">{why.text}</Text>}
        <OfferButton offer={why.offer} />
      </>
    )
  );
};
