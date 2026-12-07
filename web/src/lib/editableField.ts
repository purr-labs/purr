/**
 * Whether the reader may change a field's text now: not read-only (a composer locks itself while
 * it posts) and not disabled. Anything that writes into a field for the reader (an @mention, a
 * quoted reply) asks this first, so a locked field's text stays what was sent.
 */
export const isEditableField = (field: HTMLTextAreaElement): boolean =>
  !field.readOnly && !field.disabled;
