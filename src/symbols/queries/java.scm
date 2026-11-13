(class_declaration
  name: (identifier) @name) @definition.class

(record_declaration
  name: (identifier) @name) @definition.class

(interface_declaration
  name: (identifier) @name) @definition.interface

(annotation_type_declaration
  name: (identifier) @name) @definition.interface

(enum_declaration
  name: (identifier) @name) @definition.enum

(enum_constant
  name: (identifier) @name) @definition.enumMember

(field_declaration
  (modifiers "static" "final")
  declarator: (variable_declarator
    name: (identifier) @name) @definition.constant)

(field_declaration
  declarator: (variable_declarator
    name: (identifier) @name) @definition.field)

(constant_declaration
  declarator: (variable_declarator
    name: (identifier) @name) @definition.constant)

(constructor_declaration
  name: (identifier) @name) @definition.method

(method_declaration
  name: (identifier) @name) @definition.method

(_
  (modifiers
    [
      "public"
      "protected"
      "private"
    ] @modifier)) @modifier.owner
