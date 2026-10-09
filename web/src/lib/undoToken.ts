let undoIntentToken = 0;

export const getUndoIntentToken = (): number => undoIntentToken;

export const bumpUndoIntentToken = (): number => ++undoIntentToken;

export const resetUndoIntentToken = (): void => {
  undoIntentToken = 0;
};
