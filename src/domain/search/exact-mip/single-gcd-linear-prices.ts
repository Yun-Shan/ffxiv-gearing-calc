const PRICE_SCALE = 1_000_000_000;
export const priceNames = Array.from({ length: 7 }, (_, i) => "p" + i);

export type PriceInterval = { min: number; max: number; q: number };
type PriceIntervals = readonly (readonly PriceInterval[])[];

/** Minimize the sum of the proposed slot and factor supports over continuous prices. */
export function priceProblem(slots: readonly (readonly (readonly number[])[])[], maximumPrice?: number) {
  const slotNames = slots.map((_, i) => "e" + i);
  const factorNames = priceNames.map((_, i) => "g" + i);
  const lines = ["Minimize", " obj: " + [...slotNames, ...factorNames].join(" + "), "Subject To"];
  for (const [i, slot] of slots.entries()) {
    for (const [k, v] of slot.entries()) {
      const terms = v.flatMap((x, axis) => x ? [" - " + x + " " + priceNames[axis]] : []);
      lines.push(" s" + i + "_" + k + ": " + slotNames[i] + terms.join("") + " >= 0");
    }
  }
  const base = lines.join("\n");
  const bounds = ["Bounds", ...[...slotNames, ...factorNames].map(name => " " + name + " free"),
    ...priceNames.map(name => maximumPrice === undefined ? " " + name + " free"
      : ` -${maximumPrice} <= ${name} <= ${maximumPrice}`), "End"];
  return (classes: PriceIntervals) => {
    const factors: string[] = [];
    for (const [i, entries] of classes.entries()) {
      for (const [k, entry] of entries.entries()) {
        for (const x of new Set([entry.min, entry.max])) {
          factors.push(" c" + i + "_" + k + "_" + x + ": " + factorNames[i] +
            (x ? " + " + x + " " + priceNames[i] : "") + " >= " + entry.q / PRICE_SCALE);
        }
      }
    }
    return [base, ...factors, ...bounds].join("\n");
  };
}

export function safePrices(proposed: number[] | undefined, classes: PriceIntervals, maximums: readonly number[]) {
  const prices = proposed?.map(value => Math.round(value * PRICE_SCALE));
  if (!prices || prices.length !== maximums.length || !prices.every(Number.isSafeInteger)) return;
  // Each bound combines a constant number of signed partial sums and differences.
  const magnitude = classes.reduce((sum, entries, axis) => sum +
    BigInt(Math.abs(prices[axis]!)) * BigInt(maximums[axis]!) +
    BigInt(entries.reduce((max, entry) => Math.max(max, Math.abs(entry.q)), 0)), 0n);
  if (8n * magnitude > BigInt(Number.MAX_SAFE_INTEGER)) return;
  return prices;
}
