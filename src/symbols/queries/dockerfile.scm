(arg_instruction
  name: (unquoted_string) @name) @definition.constant

(from_instruction
  as: (image_alias) @name) @definition.stage

(from_instruction
  !as
  (image_spec) @name) @definition.stage
