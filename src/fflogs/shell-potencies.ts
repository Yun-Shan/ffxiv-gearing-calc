import type { JobId } from "../domain/types.ts";
import rawCatalogue from "./shell-potencies.generated.json" with { type: "json" };

export type ShellPotencyLevel = 70 | 80 | 90 | 100;
export const shellPotencyLevels = Object.freeze(rawCatalogue.levels) as readonly ShellPotencyLevel[];
export const shellPotencySource = Object.freeze({
  revision: rawCatalogue.revision,
  combatPatch: rawCatalogue.combatPatch,
  clientVersion: rawCatalogue.clientVersion,
});

export interface ShellPotencySkill {
  readonly actionId: number;
  readonly key: string;
  readonly unlockLevel: number;
  readonly kind: "auto" | "weaponskill" | "spell" | "ability";
  readonly base?: number;
  readonly combo?: number;
  readonly positional?: number;
  readonly comboPositional?: number;
  readonly comboResource?: string;
  readonly comboResourceValue?: number;
  /** Optional potency change governed by Monk's named Fury resource. */
  readonly resourceName?: string;
  readonly resourcePotency?: number;
  readonly resourcePositional?: number;
  readonly position?: "flank" | "rear";
  readonly falloff?: number;
  readonly aspect?: string;
  /** Time from skill confirmation to application, in seconds. */
  readonly applicationDelay?: number;
  /** The base value depends on battle state and is absent from the catalogue. */
  readonly dynamic?: true;
  /** The Shell registers an additional job modifier function for this action. */
  readonly hasStateModifiers?: true;
}

type Variant = Pick<ShellPotencySkill,
  "base" | "combo" | "positional" | "comboPositional" | "resourcePotency" | "resourcePositional" | "dynamic">;
type Skill = Omit<ShellPotencySkill, keyof Variant | "actionId"> & {
  readonly variants: Readonly<Partial<Record<ShellPotencyLevel, Variant>>>;
};
const jobs = rawCatalogue.jobs as Readonly<Partial<Record<JobId, Readonly<Record<string, Skill>>>>>;
const declaredIds = rawCatalogue.idsByJob as Readonly<Partial<Record<JobId, Readonly<Record<string, number>>>>>;
const jobLevels = new Map<JobId, Map<ShellPotencyLevel, {
  byId: ReadonlyMap<number, ShellPotencySkill>;
  byKey: ReadonlyMap<string, ShellPotencySkill>;
}>>();

export function hasShellPotencyLevel(level: number): level is ShellPotencyLevel {
  return shellPotencyLevels.some((item) => item === level);
}

function jobSkills(jobId: JobId, level: number) {
  if (!hasShellPotencyLevel(level) || !Object.hasOwn(jobs, jobId)) return undefined;
  let byLevel = jobLevels.get(jobId);
  if (!byLevel) {
    byLevel = new Map();
    jobLevels.set(jobId, byLevel);
  }
  const known = byLevel.get(level);
  if (known) return known;
  const byId = new Map<number, ShellPotencySkill>();
  const byKey = new Map<string, ShellPotencySkill>();
  for (const [id, { variants, ...metadata }] of Object.entries(jobs[jobId]!)) {
    const previousLevel = shellPotencyLevels.findLast((candidate) =>
      candidate <= level && variants[candidate] !== undefined);
    if (previousLevel === undefined) continue;
    const skill = Object.freeze({ ...metadata, ...variants[previousLevel], actionId: Number(id) });
    byId.set(skill.actionId, skill);
    if (!byKey.has(skill.key) || declaredIds[jobId]?.[skill.key] === skill.actionId) byKey.set(skill.key, skill);
  }
  const index = { byId, byKey };
  byLevel.set(level, index);
  return index;
}

export function shellSkillPotency(jobId: JobId, level: number, actionId: number): ShellPotencySkill | undefined {
  return jobSkills(jobId, level)?.byId.get(actionId);
}

export function shellSkillPotencyByKey(jobId: JobId, level: number, key: string): ShellPotencySkill | undefined {
  return jobSkills(jobId, level)?.byKey.get(key);
}

/** The Shell's action ID, including pet and other indirectly triggered actions. */
export function shellActionIdByKey(jobId: JobId, key: string): number | undefined {
  const declared = declaredIds[jobId];
  return declared && Object.hasOwn(declared, key) ? declared[key] : undefined;
}
