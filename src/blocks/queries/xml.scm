; The captures are in docs/language-support.md.

(element . (STag) @open (ETag) @close .) @block.entry
(element . (EmptyElemTag "/>" @close) @open) @block.entry
; What kind of file it is, which says as little as the outer brackets of JSON.
(document root: (element . (STag) @open (ETag) @close .) @block.scope)
