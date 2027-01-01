; The captures are in docs/language-support.md.

; Of two patterns with one body, the one that starts first wins: the key.
(object) @block.object @body
(array) @block.array @body
(pair value: [(object) (array)] @body) @block.entry
