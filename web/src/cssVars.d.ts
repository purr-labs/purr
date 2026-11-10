// Lets a component set a CSS custom property through `style` without a cast,
// e.g. `style={{ "--rail": color }}`: React's own `CSSProperties` has no key
// for `--*` names. This is the augmentation the React typings document for it.
import "react";

declare module "react" {
  interface CSSProperties {
    [property: `--${string}`]: string | number | undefined;
  }
}
