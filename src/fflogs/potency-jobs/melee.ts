import type { PotencyOverride, TimelinePotencyContext } from "../potency-context.ts";
import type { FflogsDamage } from "../report.ts";
import type { ShellPotencySkill } from "../shell-potencies.ts";
import { monkActionPotencyBonuses } from "./melee-monk.ts";

// Action power and state modifiers follow XIV in the Shell 573e6ac (Game/Jobs and Game/Potency).
// Status and damage IDs also match Lumina Status / ActionTransient and FFLogs 7.5 timelines.
const surgingTempest = [[2677, 1.10]] as const;
const riddleOfFireAndBrotherhood = [[1181, 1.15], [1185, 1.05]] as const;
const dragoonDamageBuffs = [[2720, 1.10], [1864, 1.10], [3177, 1.15]] as const;

function selfDamageMultiplier(
  context: TimelinePotencyContext,
  event: FflogsDamage,
  buffs: readonly (readonly [number, number])[],
) {
  return buffs.reduce((value, [id, factor]) => context.ownStatus(id, event) ? value * factor : value, 1);
}

function dotPotency(
  context: TimelinePotencyContext,
  event: FflogsDamage,
  base: number,
  multiplier: number,
  name: string,
): PotencyOverride {
  if (event.snapshotTime === undefined) {
    context.note(`${name}跳伤缺少施加快照，按无自身增伤估算`);
    multiplier = 1;
  }
  return { base, multiplier, speedScaled: true };
}

export function createMeleePotency(context: TimelinePotencyContext): (
  event: FflogsDamage, skill: ShellPotencySkill | undefined, standard: number | undefined,
) => PotencyOverride | undefined {
  const { level, timeline: { actor } } = context;
  const monkBonus = actor.jobId === "MNK" ? monkActionPotencyBonuses(context) : undefined;
  return (event, skill, standard) => {
    // These jobs' counterattacks, mirage and afterimages are player hits in FFLogs.
    if (event.sourceId !== actor.id) return undefined;
    const ability = event.abilityId;
    const tick = event.tick || event.simulated;
    switch (actor.jobId) {
      case "WAR": {
        const multiplier = selfDamageMultiplier(context, event, surgingTempest);
        if (!tick && (ability === 1_000_089 || ability === 1_003_832 || ability === 44 || ability === 36923)) {
          // Vengeance / Damnation are damage records here, not the defensive casts.
          return { base: 55, multiplier };
        }
        return { multiplier };
      }
      case "MNK": {
        const multiplier = selfDamageMultiplier(context, event, riddleOfFireAndBrotherhood);
        const bonus = !tick && standard !== undefined ? monkBonus?.(event, skill, standard) ?? 0 : 0;
        return bonus && standard !== undefined ? { base: standard + bonus, multiplier } : { multiplier };
      }
      case "DRG": {
        const multiplier = selfDamageMultiplier(context, event, dragoonDamageBuffs);
        if (tick && (ability === 1_000_118 || ability === 88))
          return dotPotency(context, event, 40, multiplier, "樱花怒放");
        if (tick && (ability === 1_002_719 || ability === 25772))
          return dotPotency(context, event, 45, multiplier, "樱花缭乱");
        if (!tick && ability === 90 && standard !== undefined && context.ownStatus(1870, event))
          return { base: standard + (level >= 76 ? 150 : 100), multiplier };
        return { multiplier };
      }
      case "SAM": {
        const multiplier = context.ownStatus(1298, event) ? (level >= 78 ? 1.13 : 1.10) : 1;
        if (tick && (ability === 1_001_228 || ability === 7489))
          return dotPotency(context, event, level >= 94 ? 50 : 45, multiplier, "彼岸花");
        if (!tick && ability === 7486 && standard !== undefined && context.ownStatus(1236, event))
          return { base: standard + (level >= 94 ? 170 : 160), multiplier };
        return { multiplier };
      }
      default:
        return undefined;
    }
  };
}
