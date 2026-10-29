import { describe, expect, expectTypeOf, it } from "vitest";
import { QueryClient, useQuery } from "@tanstack/react-query";
import { defineQuery, type StreamDef, type QueryDef } from "./define.ts";

describe("defineQuery compile types", () => {
  it("stream definitions retain their distinct type and plain definitions remain typed", () => {
    const stream = defineQuery({
      class: "snapshot",
      account: "local",
      stream: true,
      queryKey: ["stream-type-test"] as const,
      queryFn: () => Promise.resolve({ page: 1 }),
    });
    const plain = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["plain-type-test"] as const,
      queryFn: () => Promise.resolve("ok"),
    });
    expectTypeOf(stream).toMatchTypeOf<
      StreamDef<{ page: number }, Error, readonly ["stream-type-test"]>
    >();
    expectTypeOf(plain).toMatchTypeOf<QueryDef<string, Error, readonly ["plain-type-test"]>>();
    // @ts-expect-error a plain query is not a stream
    const notStream: StreamDef = plain;
    expect(notStream).toBeDefined();
  });

  it("supports explicit generics in the planned order: <TQueryFnData, TKey, TAttempt = void>", () => {
    const explicitDef = defineQuery<string, readonly ["probe"], { token: string }>({
      class: "snapshot",
      account: "viewer",
      queryKey: ["probe"] as const,
      captureAttempt: () => ({ token: "xyz" }),
      onAdopt: ({ attempt, next }) => {
        expectTypeOf(attempt).toEqualTypeOf<{ token: string }>();
        expectTypeOf(next).toEqualTypeOf<string>();
      },
      queryFn: () => Promise.resolve("payload"),
    });

    expectTypeOf(explicitDef).toMatchTypeOf<
      QueryDef<string, Error, readonly ["probe"], { token: string }>
    >();

    const twoArgDef = defineQuery<number, readonly ["two-args"]>({
      class: "live",
      account: "github",
      queryKey: ["two-args"] as const,
      queryFn: () => Promise.resolve(42),
    });

    expectTypeOf(twoArgDef).toMatchTypeOf<QueryDef<number, Error, readonly ["two-args"]>>();
  });

  it("rejects unplanned arbitrary meta input", () => {
    defineQuery({
      class: "snapshot",
      account: "viewer",
      queryKey: ["meta-test"] as const,
      queryFn: () => Promise.resolve("ok"),
      // @ts-expect-error unplanned extra meta property must be rejected
      meta: { account: "local", terminal: null },
    });
  });

  it("wrong-key data is rejected", () => {
    const itemDef = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["item", "123"] as const,
      queryFn: () => Promise.resolve({ id: "123", name: "widget", count: 42 }),
    });

    const client = new QueryClient();

    // Valid data matches queryFn return type
    client.setQueryData(itemDef.queryKey, { id: "123", name: "widget", count: 42 });

    // @ts-expect-error Wrong-key data with incorrect field types must be rejected
    client.setQueryData(itemDef.queryKey, { id: 123, name: "widget", count: "wrong" });

    // @ts-expect-error Primitive string not assignable to object payload
    client.setQueryData(itemDef.queryKey, "not an object");

    const retrieved = client.getQueryData(itemDef.queryKey);
    expectTypeOf(retrieved).toEqualTypeOf<
      { id: string; name: string; count: number } | undefined
    >();
  });

  it("selected observer data is typed by select", () => {
    const itemDef = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["item-select", "123"] as const,
      queryFn: () => Promise.resolve({ id: "123", name: "widget", count: 42 }),
    });

    function DummyComponent() {
      // Unselected data has queryFn return type
      const unselected = useQuery(itemDef);
      expectTypeOf(unselected.data).toEqualTypeOf<
        { id: string; name: string; count: number } | undefined
      >();

      // Selected data has return type of selector
      const selected = useQuery({
        ...itemDef,
        select: (data) => data.name.toUpperCase(),
      });
      expectTypeOf(selected.data).toEqualTypeOf<string | undefined>();

      const selectedCount = useQuery({
        ...itemDef,
        select: (data) => data.count > 0,
      });
      expectTypeOf(selectedCount.data).toEqualTypeOf<boolean | undefined>();
    }

    expect(DummyComponent).toBeDefined();
  });
});
