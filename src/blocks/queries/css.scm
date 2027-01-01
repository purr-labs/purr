; The captures are in docs/language-support.md.

(rule_set (block) @body) @block.entry
(media_statement (block) @body) @block.entry
(supports_statement (block) @body) @block.entry
; In SCSS, an `@else` here has lost its `@if`.
((at_rule (at_keyword) @_keyword (block) @body) @block.entry
  (#not-eq? @_keyword "@else"))
(keyframes_statement (keyframe_block_list) @body) @block.entry
(keyframe_block (block) @body) @block.entry

; A string that has lost a quote can have braces in it: in one that is right, a backslash is before
; each line break.
((string_value) @misread (#match? @misread "[^\\\\\r]\r?\n"))
; The marks of a conflict are read as part of a selector, or as a statement that isn't understood.
([(selectors) (ERROR)] @misread (#match? @misread "(^|\n)(<<<<<<<|>>>>>>>)( |\n)"))
