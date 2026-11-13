(namespace_definition
  name: (namespace_name) @name) @definition.namespace

(interface_declaration
  name: (name) @name) @definition.interface

(trait_declaration
  name: (name) @name) @definition.class

(enum_declaration
  name: (name) @name) @definition.enum

(enum_case
  name: (name) @name) @definition.enumMember

(class_declaration
  name: (name) @name) @definition.class

(property_declaration
  (property_element
    name: (variable_name
      (name) @name)) @definition.field)

(const_declaration
  (const_element
    (name) @name) @definition.constant)

(function_call_expression
  function: (name) @_fn
  (#eq? @_fn "define")
  arguments: (arguments
    .
    (argument
      [(string) (encapsed_string)] @name))) @definition.constant

(method_declaration
  name: (name) @name) @definition.method

(function_definition
  name: (name) @name) @definition.function

(visibility_modifier) @modifier
