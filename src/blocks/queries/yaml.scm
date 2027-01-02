; The captures are in docs/language-support.md.

(flow_mapping) @block.object @body
(flow_sequence) @block.array @body
(flow_pair value: (flow_node [(flow_mapping) (flow_sequence)] @body)) @block.entry
(block_mapping_pair value: (flow_node [(flow_mapping) (flow_sequence)] @body)) @block.entry

(block_mapping_pair ":" @open value: (block_node) @body) @block.entry
(block_mapping_pair ":" @open
  value: (flow_node [(plain_scalar) (double_quote_scalar) (single_quote_scalar)]) @body) @block.entry

; An item's first line says which one it is, as in `- name: Build`. But `- metadata:` and `- "a": {`
; open a part of the item, and would seem to hold the other parts too. And `- &a` and a `-` with the
; first key below it say nothing.
(block_sequence_item "-" @open (block_node (block_mapping)) @body) @block.entry
(block_sequence_item "-" @open
  (block_node . (block_mapping
    . (block_mapping_pair value: (block_node [(block_mapping) (block_sequence)])))) @body) @block.object
((block_sequence_item "-" @open
  (block_node . (block_mapping
    . (block_mapping_pair value: (flow_node [(flow_mapping) (flow_sequence)] @_part)))) @body) @block.object
  (#match? @_part "\n"))
(block_sequence_item "-" @open (block_node . [(anchor) (tag)] (block_mapping)) @body) @block.object
((block_sequence_item "-" @open (block_node (block_mapping)) @body) @block.object
  (#match? @block.object "^-[ \t]*(#[^\n]*)?\r?\n"))
(block_sequence_item "-" @open (block_node (block_sequence)) @body) @block.array
; `- |` says nothing.
(block_sequence_item "-" @open (block_node (block_scalar)) @body) @block.scope
(block_sequence_item "-" @open
  (flow_node [(plain_scalar) (double_quote_scalar) (single_quote_scalar)]) @body) @block.scope
