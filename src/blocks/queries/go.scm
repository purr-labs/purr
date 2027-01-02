; @block.<kind> is the node the block starts at, @body the node that holds its brackets (or its
; body, when it has none). Of two patterns with the same body, the one that starts first wins,
; then the one written later.

(function_declaration name: (_) @name body: (block) @body) @block.function
(method_declaration name: (_) @name body: (block) @body) @block.method
(func_literal body: (block) @body) @block.callback
(short_var_declaration
  left: (expression_list . (identifier) @name .)
  right: (expression_list . (func_literal body: (block) @body) .)) @block.function
; With an anchor, a long list of names is not looked through once for each of them.
(var_spec
  . name: (identifier) @name
  value: (expression_list . (func_literal body: (block) @body) .)) @block.function
(assignment_statement
  left: (expression_list . (_) @name .)
  right: (expression_list . (func_literal body: (block) @body) .)) @block.function

(if_statement consequence: (block) @body) @block.if
(if_statement
  "else" @block.else
  alternative: (block) @body) @else.in
(if_statement
  "else" @block.else
  alternative: (if_statement consequence: (block) @body)) @else.in

(for_statement body: (block) @body) @block.loop

(expression_switch_statement) @block.switch @body
(type_switch_statement) @block.switch @body
(select_statement) @block.switch @body
(expression_case ":" . (_) @body) @block.case
(type_case ":" . (_) @body) @block.case
(communication_case ":" . (_) @body) @block.case
(default_case ":" . (_) @body) @block.case

(composite_literal
  type: [(type_identifier) (qualified_type) (generic_type) (map_type) (struct_type)]
  body: (literal_value) @body) @block.object
(composite_literal
  type: [(slice_type) (array_type) (implicit_length_array_type)]
  body: (literal_value) @body) @block.array
; An element that leaves its type out, as in `[]T{{…}}`.
(literal_element (literal_value) @body @block.object)
(keyed_element (literal_element (literal_value) @body @block.object))
