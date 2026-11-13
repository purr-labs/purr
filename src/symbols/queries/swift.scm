(protocol_declaration
  name: (type_identifier) @name) @definition.interface

(class_declaration
  name: (type_identifier) @name
  body: (enum_class_body)) @definition.enum

(class_declaration
  name: [(type_identifier) (user_type)] @name) @definition.class

(enum_entry
  (simple_identifier) @name) @definition.enumMember

(class_body
  (property_declaration
    name: (pattern
      bound_identifier: (simple_identifier) @name)) @definition.field)

(enum_class_body
  (property_declaration
    name: (pattern
      bound_identifier: (simple_identifier) @name)) @definition.field)

(protocol_body
  (protocol_property_declaration
    name: (pattern
      bound_identifier: (simple_identifier) @name)) @definition.field)

(source_file
  (property_declaration
    name: (pattern
      bound_identifier: (simple_identifier) @name)) @definition.constant)

(function_declaration
  name: (simple_identifier) @name
  (#set! outline.methodLike)) @definition.function

(protocol_function_declaration
  name: (simple_identifier) @name) @definition.method

(init_declaration
  "init" @name) @definition.method

(typealias_declaration
  name: (type_identifier) @name) @definition.type

(_
  (modifiers
    (visibility_modifier) @modifier)) @modifier.owner
