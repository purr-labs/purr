// A command as a person types it, as the words purr starts it with. No shell reads it, so nothing
// in it is expanded; quotes only keep a word with spaces in one piece. A backslash is itself, as
// Windows paths need.

/** The words of `command`; null when a quote is not closed, or there is a line break in it. */
export const wordsOf = (command: string): string[] | null => {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (const char of command.trim()) {
    if (/[\0\r\n]/.test(char)) return null;
    if (quote !== null) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (quote !== null) return null;
  if (word !== null) words.push(word);
  return words;
};
