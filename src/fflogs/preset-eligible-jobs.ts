import type { JobId } from "../domain/types.ts";

// First PvE action with an intrinsic critical/direct-hit effect on this job's
// outgoing damage. The action IDs and synced-level audit are in 绝境战榜单取样.md.
const firstSpecialActionLevel = new Map<JobId, number>([
  ["WAR", 6],  // Berserk
  ["SCH", 66], // Chain Stratagem
  ["MNK", 1],  // Bootshine's Opo-opo Form bonus
  ["DRG", 6],  // Life Surge
  ["SAM", 50], // Midare Setsugekka
  ["BRD", 40], // Army's Paeon
  ["MCH", 10], // Reassemble
  ["DNC", 62], // Devilment
  ["PCT", 50], // Hammer Stamp
]);

export function isPresetEligibleJob(jobId: JobId, level: number): boolean {
  const requiredLevel = firstSpecialActionLevel.get(jobId);
  return requiredLevel !== undefined && level >= requiredLevel;
}
