// `@types/markdown-it-footnote` is written against `@types/markdown-it` 14, whose
// `StateInline`/`Token` differ from markdown-it 15's own bundled types (the ones
// `markdown.ts` uses), so it cannot be passed to `md.use`. This declares the
// plugin against markdown-it 15's types instead.
declare module "markdown-it-footnote" {
  import type { MarkdownIt } from "markdown-it";
  const footnotePlugin: (md: MarkdownIt) => void;
  export default footnotePlugin;
}
