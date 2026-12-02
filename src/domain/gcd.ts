import type { JobId, LevelModifier } from "./types.ts";

export function combatGcdModifier(jobId: JobId, level: number, fallbackModifier = 100): number {
  switch (jobId) {
    case "MNK":
      // Greased Lightning and its three upgrades.
      if (level >= 76) return 80;
      if (level >= 40) return 85;
      return level >= 20 ? 90 : 95;
    case "NIN":
      return level >= 45 ? 85 : 100;
    case "SAM":
      // Fuka, including Enhanced Fugetsu and Fuka.
      if (level >= 78) return 87;
      return level >= 18 ? 90 : 100;
    case "VPR":
      return level >= 20 ? 85 : 100;
    default:
      return level >= 80 ? fallbackModifier : 100;
  }
}

/** Keep the base duration in milliseconds until applying the combat modifier. */
export function gcdCentisecondsForSpeed(
  speed: number,
  { sub, div }: Pick<LevelModifier, "sub" | "div">,
  modifier: number,
): number {
  const speedTier = Math.trunc(130 * (speed - sub) / div + 1e-7);
  const milliseconds = Math.trunc((1000 - speedTier) * 2500 / 1000 + 1e-7);
  return Math.trunc(milliseconds * modifier / 1000 + 1e-7);
}
