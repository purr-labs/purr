(object_type_definition
  (name) @name) @definition.type

(object_type_extension
  (name) @name) @definition.type

(input_object_type_definition
  (name) @name) @definition.type

(input_object_type_extension
  (name) @name) @definition.type

(scalar_type_definition
  (name) @name) @definition.type

(scalar_type_extension
  (name) @name) @definition.type

(union_type_definition
  (name) @name) @definition.type

(union_type_extension
  (name) @name) @definition.type

(interface_type_definition
  (name) @name) @definition.interface

(interface_type_extension
  (name) @name) @definition.interface

(enum_type_definition
  (name) @name) @definition.enum

(enum_type_extension
  (name) @name) @definition.enum

(field_definition
  (name) @name) @definition.field

(input_fields_definition
  (input_value_definition
    (name) @name) @definition.field)

(enum_value_definition
  (enum_value
    (name) @name)) @definition.enumMember

(operation_definition
  (name) @name) @definition.function

(fragment_definition
  (fragment_name
    (name) @name)) @definition.function
