import { QueryClient } from "@tanstack/react-query";
import { describe, it } from "vitest";
import { defineQuery } from "./define.ts";

describe("canonical query keys", () => {
  it("carry their answer type into QueryClient reads and writes", () => {
    const def = defineQuery({
      class: "live",
      account: "local",
      queryKey: ["typed"] as const,
      queryFn: async () => 7,
    });
    const client = new QueryClient();
    if (false as boolean) {
      const result = client.getQueryData(def.queryKey);
      const numeric: number | undefined = result;
      void numeric;
      void result;
      // @ts-expect-error the key carries numeric data, not a string
      const wrong: string | undefined = result;
      void wrong;
      // @ts-expect-error the query's data is numeric
      client.setQueryData(def.queryKey, "not a number");
    }
  });
});
