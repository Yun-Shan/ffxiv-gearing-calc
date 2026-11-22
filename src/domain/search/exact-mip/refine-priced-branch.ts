import type { ProofChoice } from "./single-gcd-priced-dp.ts";
import type { RawFactorInterval } from "./single-gcd-signature-bound.ts";

/** Tighten a validated price branch without dropping any selection at or above cutoff. */
export function refinePricedBranch(
  originalSlots: readonly (readonly ProofChoice[])[], originalClasses: readonly (readonly RawFactorInterval[])[],
  prices: readonly number[], cutoff: number, maxima: readonly number[], spend: (work: number) => void,
) {
  let slots = originalSlots, classes = originalClasses;
  for (let pass = 0; pass < 5; pass++) {
    const scores = slots.map(slot => {
      spend(slot.length * prices.length);
      return slot.map(({ v }) => v.reduce((sum, raw, axis) => sum + raw * prices[axis]!, 0));
    });
    const slotSupports = scores.map(entries => entries.reduce((max, score) => Math.max(max, score), -Infinity));
    const factorSupports = classes.map((entries, axis) => {
      const price = prices[axis]!;
      spend(entries.length);
      return entries.reduce((max, entry) => Math.max(max, entry.q - price * (price >= 0 ? entry.min : entry.max)), -Infinity);
    });
    const upper = [...slotSupports, ...factorSupports].reduce((sum, support) => sum + support, 0);
    if (upper < cutoff) return;
    let changed = false;
    slots = slots.map((slot, i) => {
      const kept = slot.filter((_, j) => upper - slotSupports[i]! + scores[i]![j]! >= cutoff);
      changed ||= slot.length !== kept.length;
      return kept;
    });
    if (slots.some(slot => slot.length === 0)) return;
    classes = classes.map((entries, axis) => {
      const price = prices[axis]!;
      const required = cutoff - upper + factorSupports[axis]!;
      let bits = 1n;
      for (const slot of slots) {
        spend(slot.length);
        const offsets = new Set(slot.map(choice => choice.v[axis]!));
        spend(offsets.size * Math.ceil((maxima[axis]! + 1) / 32));
        let next = 0n;
        for (const offset of offsets) next |= bits << BigInt(offset);
        bits = next;
      }
      const reachable = bits.toString(2);
      const result: RawFactorInterval[] = [];
      for (const entry of entries) {
        spend(entry.max - entry.min + 1);
        let start: number | undefined;
        for (let raw = entry.min; raw <= entry.max + 1; raw++) {
          if (raw <= entry.max && reachable[reachable.length - 1 - raw] === "1" && entry.q - price * raw >= required) {
            start ??= raw;
          } else {
            if (raw <= entry.max) changed = true;
            if (start !== undefined) result.push({ ...entry, min: start, max: raw - 1 });
            start = undefined;
          }
        }
      }
      return result;
    });
    if (classes.some(entries => entries.length === 0)) return;
    if (!changed) break;
  }
  return { slots, classes };
}
