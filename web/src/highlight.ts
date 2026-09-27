// Highlighting has one owner: @purr/highlight (packages/highlight). The client
// uses it for text that is not a repo blob — markdown code fences, and the
// blob, commit and move views; diff rows take the server's per-blob output.
export { highlight, languageFor } from "@purr/highlight";
