; The captures are in docs/language-support.md.

(schema_definition "{" @open "}" @close) @block.entry
(schema_extension "{" @open "}" @close) @block.entry
(_ (fields_definition "{" @open "}" @close)) @block.entry
(_ (input_fields_definition "{" @open "}" @close)) @block.entry
(_ (enum_values_definition "{" @open "}" @close)) @block.entry
(union_type_definition (name) @open (union_member_types) @body) @block.entry
(union_type_extension (name) @open (union_member_types) @body) @block.entry

(operation_definition (selection_set "{" @open "}" @close)) @block.entry
(operation_definition . (selection_set "{" @open "}" @close)) @block.scope
(fragment_definition (selection_set "{" @open "}" @close)) @block.entry
(inline_fragment (selection_set "{" @open "}" @close)) @block.entry
(field (selection_set "{" @open "}" @close)) @block.entry

; What is in parentheses: the name is on the same line.
(field_definition (arguments_definition "(" @open ")" @close) @block.entry @body)
(directive_definition (arguments_definition "(" @open ")" @close) @block.entry @body)
(operation_definition (variable_definitions "(" @open ")" @close) @block.entry @body)
(field (arguments "(" @open ")" @close) @block.entry @body)
(directive (arguments "(" @open ")" @close) @block.entry @body)

(object_value) @block.object @body
(list_value) @block.array @body
(argument (value [(object_value) (list_value)] @body)) @block.entry
(object_field (value [(object_value) (list_value)] @body)) @block.entry
