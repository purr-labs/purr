((jsx_element
  open_tag: (jsx_opening_element name: (_) @_opened) @open
  close_tag: (jsx_closing_element name: (_) @_closed) @close) @block.element
  (#eq? @_opened @_closed))
; A fragment.
(jsx_element
  open_tag: (jsx_opening_element !name) @open
  close_tag: (jsx_closing_element !name) @close) @block.element
(jsx_self_closing_element name: (_) "/>" @close) @block.element @open
