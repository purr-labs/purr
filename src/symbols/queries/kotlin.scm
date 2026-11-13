(class_declaration
  "interface"
  (type_identifier) @name) @definition.interface

(class_declaration
  (type_identifier) @name
  (enum_class_body)) @definition.enum

(class_declaration
  (type_identifier) @name) @definition.class

(object_declaration
  (type_identifier) @name) @definition.class

(enum_entry
  (simple_identifier) @name) @definition.enumMember

(primary_constructor
  (class_parameter
    (binding_pattern_kind)
    (simple_identifier) @name
    (#set! outline.partial)) @definition.field)

(class_body
  (property_declaration
    (variable_declaration
      (simple_identifier) @name)) @definition.field)

(enum_class_body
  (property_declaration
    (variable_declaration
      (simple_identifier) @name)) @definition.field)

(source_file
  (property_declaration
    (variable_declaration
      (simple_identifier) @name)) @definition.constant)

(function_declaration
  (simple_identifier) @name
  (#set! outline.methodLike)) @definition.function

(type_alias
  (type_identifier) @name) @definition.type

(_
  (modifiers
    (visibility_modifier) @modifier)) @modifier.owner
