; The captures are in docs/language-support.md.

; Later patterns win, so those with an end tag come after those without. Each starts at the first
; child: one that goes on looking for its tag costs time in everything inside the element.

; An element that has lost its end tag can have taken that of one around it. These can go without.
((element . (start_tag (tag_name) @misread.unclosed) @open) @block.entry @body
  (#not-match? @misread.unclosed "^([hH][tT][mM][lL]|[bB][oO][dD][yY]|[pP]|[lL][iI]|[dD][tT]|[dD][dD]|[tT][rR]|[tT][dD]|[tT][hH]|[rR][bB]|[rR][pP]|[rR][tT]|[oO][pP][tT][gG][rR][oO][uU][pP]|[cC][oO][lL][gG][rR][oO][uU][pP])$"))
(element . (start_tag) @open) @block.entry @body
; These never have one.
((element . (start_tag (tag_name) @_name ">" @close) @open) @block.entry
  (#match? @_name "^([aA][rR][eE][aA]|[bB][aA][sS][eE]|[bB][aA][sS][eE][fF][oO][nN][tT]|[bB][gG][sS][oO][uU][nN][dD]|[bB][rR]|[cC][oO][lL]|[eE][mM][bB][eE][dD]|[fF][rR][aA][mM][eE]|[hH][rR]|[iI][mM][gG]|[iI][nN][pP][uU][tT]|[lL][iI][nN][kK]|[mM][eE][tT][aA]|[pP][aA][rR][aA][mM]|[sS][oO][uU][rR][cC][eE]|[tT][rR][aA][cC][kK]|[wW][bB][rR])$"))
(element . (self_closing_tag "/>" @close) @open) @block.entry
(_ . (start_tag) @open (end_tag) @close .) @block.entry

; `<html>` and `<body>` say nothing of where a reader is, and neither do these without attributes.
((element . (start_tag) @open) @block.scope @body
  (#match? @open "^<(([hH][tT][mM][lL]|[bB][oO][dD][yY])[\\s>]|([dD][iI][vV]|[sS][pP][aA][nN]|[pP]|[uU][lL]|[oO][lL]|[lL][iI]|[dD][lL]|[dD][tT]|[dD][dD]|[tT][aA][bB][lL][eE]|[tT][bB][oO][dD][yY]|[tT][rR]|[tT][dD]|[tT][hH])\\s*>)"))
((element . (start_tag) @open (end_tag) @close .) @block.scope
  (#match? @open "^<(([hH][tT][mM][lL]|[bB][oO][dD][yY])[\\s>]|([dD][iI][vV]|[sS][pP][aA][nN]|[pP]|[uU][lL]|[oO][lL]|[lL][iI]|[dD][lL]|[dD][tT]|[dD][dD]|[tT][aA][bB][lL][eE]|[tT][bB][oO][dD][yY]|[tT][rR]|[tT][dD]|[tT][hH])\\s*>)"))

; With one end tag too many, another has ended an element too early. A paragraph can't be in another,
; so its end tag is never another's.
((erroneous_end_tag (erroneous_end_tag_name) @misread)
  (#not-match? @misread "^([pP]|[bB][rR])$"))
