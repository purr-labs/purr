; The captures are in docs/language-support.md.

; The grammar has a node for the sections of `#` headings only, which goes on past an underlined one.
; A heading in a list or a quote has the indent of the next line in it too.
(atx_heading (atx_h1_marker) (inline)? @head) @section.entry.1
(atx_heading (atx_h2_marker) (inline)? @head) @section.entry.2
(atx_heading (atx_h3_marker) (inline)? @head) @section.entry.3
(atx_heading (atx_h4_marker) (inline)? @head) @section.entry.4
(atx_heading (atx_h5_marker) (inline)? @head) @section.entry.5
(atx_heading (atx_h6_marker) (inline)? @head) @section.entry.6
(setext_heading (paragraph) @head (setext_h1_underline)) @section.entry.1
(setext_heading (paragraph) @head (setext_h2_underline)) @section.entry.2
[(block_quote) (list_item)] @section.apart

(fenced_code_block
  . (fenced_code_block_delimiter) @open
  (fenced_code_block_delimiter) @close .) @block.scope

; The `=======` of a conflict would underline what is above it.
([(inline) (code_fence_content) (html_block) (pipe_table_cell) (minus_metadata)] @misread
  (#match? @misread "(^|\n)<<<<<<< "))
