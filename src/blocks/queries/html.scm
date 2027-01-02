; The captures are in docs/language-support.md.

; Later patterns win, so those with an end tag come after those without. Each starts at the first
; child: one that goes on looking for its tag costs time in everything inside the element.

; An element without its end tag is no block: the grammar has a `<p>` go on past a `</li>` that isn't
; there, where HTML ends it. And it can have taken the end tag of one around it, but not if it is one
; of these, which can go without.
((element . (start_tag (tag_name) @misread.unclosed) @open) @block.entry @body
  (#not-match? @misread.unclosed "^([hH][tT][mM][lL]|[hH][eE][aA][dD]|[bB][oO][dD][yY]|[pP]|[lL][iI]|[dD][tT]|[dD][dD]|[cC][aA][pP][tT][iI][oO][nN]|[cC][oO][lL][gG][rR][oO][uU][pP]|[tT][hH][eE][aA][dD]|[tT][bB][oO][dD][yY]|[tT][fF][oO][oO][tT]|[tT][rR]|[tT][dD]|[tT][hH]|[rR][bB]|[rR][pP]|[rR][tT]|[oO][pP][tT][iI][oO][nN]|[oO][pP][tT][gG][rR][oO][uU][pP])$"))
; These never have one.
((element . (start_tag (tag_name) @_name ">" @close) @open) @block.entry
  (#match? @_name "^([aA][rR][eE][aA]|[bB][aA][sS][eE]|[bB][aA][sS][eE][fF][oO][nN][tT]|[bB][gG][sS][oO][uU][nN][dD]|[bB][rR]|[cC][oO][lL]|[eE][mM][bB][eE][dD]|[fF][rR][aA][mM][eE]|[hH][rR]|[iI][mM][gG]|[iI][nN][pP][uU][tT]|[lL][iI][nN][kK]|[mM][eE][tT][aA]|[pP][aA][rR][aA][mM]|[sS][oO][uU][rR][cC][eE]|[tT][rR][aA][cC][kK]|[wW][bB][rR])$"))
(element . (self_closing_tag "/>" @close) @open) @block.entry
(_ . (start_tag) @open (end_tag) @close .) @block.entry

; `<html>` and `<body>` say nothing of where a reader is, and neither do these without attributes:
; what lays out the page, and what is part of a sentence.
((element . (start_tag) @open (end_tag) @close .) @block.scope
  (#match? @open "^<(([hH][tT][mM][lL]|[bB][oO][dD][yY])[\\s>]|([dD][iI][vV]|[sS][pP][aA][nN]|[aA]|[aA][bB][bB][rR]|[bB]|[bB][iI][gG]|[cC][iI][tT][eE]|[cC][oO][dD][eE]|[dD][eE][lL]|[dD][fF][nN]|[eE][mM]|[iI]|[iI][nN][sS]|[kK][bB][dD]|[mM][aA][rR][kK]|[qQ]|[sS]|[sS][aA][mM][pP]|[sS][mM][aA][lL][lL]|[sS][tT][rR][iI][kK][eE]|[sS][tT][rR][oO][nN][gG]|[sS][uU][bB]|[sS][uU][pP]|[tT][tT]|[uU]|[vV][aA][rR]|[pP]|[uU][lL]|[oO][lL]|[lL][iI]|[dD][lL]|[dD][tT]|[dD][dD]|[tT][aA][bB][lL][eE]|[tT][bB][oO][dD][yY]|[tT][rR]|[tT][dD]|[tT][hH])\\s*>)"))

; With one end tag too many, another has ended an element too early. A paragraph can't be in another,
; so its end tag is never another's.
((erroneous_end_tag (erroneous_end_tag_name) @misread)
  (#not-match? @misread "^([pP]|[bB][rR])$"))

; A browser reads tags as text in these. In `<noscript>` it does too, but only where scripts run.
((element . (start_tag (tag_name) @_name)) @text
  (#match? @_name "^([tT][eE][xX][tT][aA][rR][eE][aA]|[tT][iI][tT][lL][eE]|[iI][fF][rR][aA][mM][eE]|[nN][oO][eE][mM][bB][eE][dD]|[nN][oO][fF][rR][aA][mM][eE][sS]|[xX][mM][pP])$"))
; And it reads all of the file after this one as text.
((start_tag (tag_name) @misread)
  (#match? @misread "^[pP][lL][aA][iI][nN][tT][eE][xX][tT]$"))
