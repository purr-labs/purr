import { useRef } from "react";

export interface PressProps {
  onPointerDown: () => void;
  onKeyDown: () => void;
}

/**
 * For a control whose words can change under the hand: `isAsSaid` is false once, for a press that
 * began when the control said something else than `said`. The props go on the control, or on what is
 * around it.
 */
export const usePress = <Said>(
  said: Said,
  isSame: (one: Said, other: Said) => boolean = Object.is,
): { props: PressProps; isAsSaid: () => boolean } => {
  const pressed = useRef<{ said: Said } | null>(null);
  const begin = (): void => {
    pressed.current = { said };
  };
  return {
    props: { onPointerDown: begin, onKeyDown: begin },
    isAsSaid: () => {
      const began = pressed.current;
      pressed.current = null;
      return began === null || isSame(began.said, said);
    },
  };
};
