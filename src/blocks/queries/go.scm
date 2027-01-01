; The captures are in docs/language-support.md.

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
; A labelled one starts at its label.
(labeled_statement (for_statement body: (block) @body)) @block.loop

(expression_switch_statement "{" @open "}" @close) @block.switch @body
(type_switch_statement "{" @open "}" @close) @block.switch @body
(select_statement "{" @open "}" @close) @block.switch @body
; The first ends with its last statement, the second with the braces that are all of it.
([(expression_case ":" @open (statement_list))
  (type_case ":" @open (statement_list))
  (communication_case ":" @open (statement_list))
  (default_case ":" @open (statement_list))] @block.case @body)
([(expression_case ":" (statement_list . (block "{" @open "}" @close) .))
  (type_case ":" (statement_list . (block "{" @open "}" @close) .))
  (communication_case ":" (statement_list . (block "{" @open "}" @close) .))
  (default_case ":" (statement_list . (block "{" @open "}" @close) .))] @block.case @body)

(labeled_statement (block) @body) @block.block
; Braces that are a statement.
(statement_list (block) @block.scope @body)

; A named type starts at its name: `type` can be that of a whole list of them.
(type_spec type: (struct_type (field_declaration_list) @body)) @block.class
(struct_type (field_declaration_list) @body) @block.class
(type_spec type: (interface_type "{" @open "}" @close) @body) @block.class
(interface_type "{" @open "}" @close) @block.class @body

(composite_literal
  type: [(type_identifier) (qualified_type) (generic_type) (map_type) (struct_type)]
  body: (literal_value) @body) @block.object
(composite_literal
  type: [(slice_type) (array_type) (implicit_length_array_type)]
  body: (literal_value) @body) @block.array
; An element that leaves its type out, as in `[]T{{…}}`.
(literal_element (literal_value) @body @block.object)
(keyed_element (literal_element (literal_value) @body @block.object))
