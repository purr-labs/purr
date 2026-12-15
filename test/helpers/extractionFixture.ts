// A loop extracted into a helper declared above its caller (design
// 2026-12-09 §1): `git diff`'s own alignment of it is what both whitespace
// modes must show. Synthetic.

export const EXTRACTION_BEFORE: readonly string[] = [
  "const run = (",
  "  req,",
  "  res",
  ") => {",
  "  const body = parse(req);",
  "  return wrap({",
  "    req,",
  "    res,",
  "    handler: async () => {",
  "      const ids = await resolve(body);",
  "      const done = [];",
  "      for (const id of ids) {",
  "        try {",
  "          done.push(await work(id));",
  "        } catch (error) {",
  "          report(id, error);",
  "        }",
  "      }",
  "      return done;",
  "    },",
  "  });",
  "};",
];

export const EXTRACTION_AFTER: readonly string[] = [
  "const each = async (",
  "  ids,",
  "  fn",
  ") => {",
  "  const done = [];",
  "  for (const id of ids) {",
  "    try {",
  "      done.push(await fn(id));",
  "    } catch (error) {",
  "      report(id, error);",
  "    }",
  "  }",
  "  return done;",
  "};",
  "",
  "const run = (",
  "  req,",
  "  res",
  ") => {",
  "  const body = parse(req);",
  "  return wrap({",
  "    req,",
  "    res,",
  "    handler: async () => each(await resolve(body), work),",
  "  });",
  "};",
];

export const text = (items: readonly string[]): string => items.join("\n") + "\n";
