; The captures are in docs/language-support.md.

(section_name "]" @head) @section.entry.1
(comment) @section.comment

; `berths]` has lost its `[`, and what it starts would be taken for more of the section before it.
((setting_name) @misread (#match? @misread "^[^[]*\\]$"))
; A section can be on one side of a conflict only.
((setting_name) @misread (#match? @misread "^(<<<<<<<|>>>>>>>)( |$)"))
; `[e]` can be one more line of the value of `c` in `c =`, and then starts nothing.
((document) @misread
  (#match? @misread "(^|\n)[^\\s;#\\[][^\n]*\n([ \t;#][^\n]*\n|\r?\n)*[ \t]+\\["))
