/** The first of the numbers below `count` that `isPast` holds for, as it does for all after it. */
export const firstPast = (count: number, isPast: (index: number) => boolean): number => {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (isPast(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
};
