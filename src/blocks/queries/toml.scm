; The captures are in docs/language-support.md.

(table "]" @open) @block.entry @body
(table_array_element "]]" @open) @block.entry @body

(inline_table) @block.object @body
(array) @block.array @body
(pair "=" . [(array) (inline_table)] @body) @block.entry
(pair "=" @open . (string) @body) @block.entry

; One side of a conflict can have opened a string that the other side closes.
((string) @misread (#match? @misread "\n(<<<<<<<|>>>>>>>) "))
