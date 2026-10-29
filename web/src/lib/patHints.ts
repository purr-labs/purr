export const patHintMessage = (hint: string): string =>
  hint === "repository access"
    ? "This token may not have access to this repository."
    : `This token may be missing the “${hint}” permission.`;
