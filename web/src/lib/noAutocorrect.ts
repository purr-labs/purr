// Spread onto text fields that take code, paths, logins or short labels.
// The desktop app's WebKit webview autocorrects and capitalises text fields
// by default, which rewrites identifiers as they are typed. Prose fields
// (comments, commit messages, notes) keep the system's corrections.
export const NO_AUTOCORRECT = {
  autoCorrect: "off",
  autoCapitalize: "off",
  spellCheck: false,
} as const;
