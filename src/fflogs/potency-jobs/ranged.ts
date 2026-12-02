import type { PotencyOverride, TimelinePotencyContext } from "../potency-context.ts";
import type { FflogsDamage } from "../report.ts";
import type { ShellPotencySkill } from "../shell-potencies.ts";
import { createBardPotency } from "./bard.ts";
import { createDancerPotency } from "./dancer.ts";
import { createMachinistPotency } from "./machinist.ts";

export type RangedPotency = (
  event: FflogsDamage, skill: ShellPotencySkill | undefined, standard: number | undefined,
) => PotencyOverride | undefined;

export function createRangedPotency(context: TimelinePotencyContext): RangedPotency {
  switch (context.timeline.actor.jobId) {
    case "BRD": return createBardPotency(context);
    case "MCH": return createMachinistPotency(context);
    case "DNC": return createDancerPotency(context);
    default: return () => undefined;
  }
}
