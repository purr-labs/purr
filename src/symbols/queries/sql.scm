(create_table
  (object_reference
    name: (identifier) @name)) @definition.type

(column_definition
  name: (identifier) @name) @definition.field

(create_view
  (object_reference
    name: (identifier) @name)) @definition.type

(create_materialized_view
  (object_reference
    name: (identifier) @name)) @definition.type

(create_function
  (object_reference
    name: (identifier) @name)) @definition.function

(create_procedure
  (object_reference
    name: (identifier) @name)) @definition.function

(create_index
  column: (identifier) @name) @definition.constant
