import { gameData } from "../domain/data.ts";
import { jobLevelModifiers, jobSchemas } from "../domain/jobs.ts";
import { concretizeGearStats, effectiveGearSyncLevel, getGearStatCap } from "../domain/rules.ts";
import type { Gear, GearSlot, JobId, JobSchema, LevelModifier, SyncTarget } from "../domain/types.ts";
import type { TimelinePotencyContext } from "./potency-context.ts";
import { statusId } from "./status-windows.ts";
import { ultimateBoard } from "./ultimate-encounters.ts";

type Caster = "SCH" | "PCT";
type Weapon = { physical: number; magical: number; delayMs: number };
type Reference = { strength: number; magicAttack: number; weapon: Weapon };

const anchorSlots = ["weapon", "head", "body", "hands", "legs", "feet", "earrings", "necklace", "bracelet", "ring"] as const;
const references = new Map<string, Reference>();
const physicalRanged = new Set<JobId>(["BRD", "MCH", "DNC"]);

function neutralReference(jobId: Caster, level: number, itemLevel: number | undefined): Reference {
  const key = `${jobId}/${level}/${itemLevel}`;
  const cached = references.get(key);
  if (cached) return cached;
  const job = jobSchemas[jobId];
  const { main } = jobLevelModifiers[level]!;
  const sync: SyncTarget | undefined = itemLevel === undefined ? undefined : { kind: "itemLevel", value: itemLevel };
  type Candidate = { gear: Gear; level: number | undefined; main: number; strength: number };
  const bySlot = new Map<GearSlot, Candidate[]>();
  for (const index of gameData.gearIndexesByMainStat[job.mainStat]) {
    const gear = gameData.gears[index]!;
    if (!gear.jobs.includes(jobId)) continue;
    const stats = concretizeGearStats(gear.stats, job);
    const syncedLevel = effectiveGearSyncLevel(gear, level, sync);
    const syncedMain = syncedLevel === undefined ? stats[job.mainStat] ?? 0
      : Math.min(stats[job.mainStat] ?? 0, getGearStatCap(gear, job.mainStat, syncedLevel));
    if (!syncedMain) continue;
    const strength = stats.STR === undefined ? 0 : syncedLevel === undefined ? stats.STR
      : Math.min(stats.STR, getGearStatCap(gear, "STR", syncedLevel));
    const slot = bySlot.get(gear.slot) ?? [];
    slot.push({ gear, level: syncedLevel, main: syncedMain, strength });
    bySlot.set(gear.slot, slot);
  }
  const selection = anchorSlots.flatMap((slot) => {
    const candidates = bySlot.get(slot)?.sort((a, b) => b.main - a.main ||
      (b.gear.weaponDamage ?? 0) - (a.gear.weaponDamage ?? 0) || a.gear.id - b.gear.id);
    const first = candidates?.[0];
    if (!first) throw new Error(`法系自动攻击的 ${jobId} ${level} 级参考装备缺少槽位 ${slot}。`);
    if (slot !== "ring") return [first];
    if (!first.gear.unique) return [first, first];
    const second = candidates!.find(({ gear }) => gear.id !== first.gear.id);
    if (!second) throw new Error(`法系自动攻击缺少 ${jobId} ${level} 级参考戒指。`);
    return [first, second];
  });
  const mainHand = selection[0]!;
  const delayMs = mainHand.gear.stats.DLY;
  const magical = mainHand.gear.stats.MDMG ?? mainHand.gear.weaponDamage;
  // Lumina SCH books and PCT brushes have equal base physical and magical
  // weapon damage across the relevant tiers. The gear catalogue projects MDMG.
  const physical = mainHand.gear.stats.PDMG ?? magical;
  if (!delayMs || !magical || !physical) throw new Error(`参考武器 ${mainHand.gear.id} 缺少武器伤害或攻击间隔。`);
  const syncedPhysical = mainHand.level === undefined ? physical
    : Math.min(physical, getGearStatCap(mainHand.gear, "PDMG", mainHand.level));
  const syncedMagical = mainHand.level === undefined ? magical
    : Math.min(magical, getGearStatCap(mainHand.gear, "MDMG", mainHand.level));
  const neutralStrength = Math.floor(main * job.statModifiers.STR! / 100);
  const neutralMagicAttack = Math.floor(main * job.statModifiers[job.mainStat]! / 100);
  const reference = {
    strength: neutralStrength + selection.reduce((sum, item) => sum + item.strength, 0),
    magicAttack: neutralMagicAttack + selection.reduce((sum, item) => sum + item.main, 0),
    weapon: { physical: syncedPhysical, magical: syncedMagical, delayMs },
  };
  references.set(key, reference);
  return reference;
}

function partyBonusRange(timeline: TimelinePotencyContext["timeline"]): readonly [number, number] | undefined {
  const actors = new Map(timeline.actors.map((actor) => [actor.id, actor]));
  actors.set(timeline.actor.id, timeline.actor);
  const members = [...new Set(timeline.fight.friendlyPlayerIds)]
    .filter((id) => actors.get(id)?.subType !== "LimitBreak");
  if (!members.includes(timeline.actor.id) || members.length > 8) return undefined;
  if (members.length === 1) return [0, 0];

  // Duty parties gain one percentage point for each distinct role, up to five.
  // The equipment schema uses the same DEX group for ranged and some melee jobs.
  const roles = new Set<string>();
  let unknown = 0;
  for (const id of members) {
    const jobId = actors.get(id)?.jobId;
    const job = jobId && jobSchemas[jobId];
    if (!job || job.isLimitedJob) {
      unknown++;
      continue;
    }
    roles.add(physicalRanged.has(job.id) ? "ranged" :
      job.role === "str" || job.role === "dex" ? "melee" : job.role);
  }
  return [roles.size, Math.min(5, roles.size + unknown)];
}

function unbuffedStat(value: number | undefined, partyBonus: number): number | undefined {
  if (value === undefined) return undefined;
  const preimage = Math.ceil(value * 100 / (100 + partyBonus));
  return Math.floor(preimage * (100 + partyBonus) / 100) === value ? preimage : undefined;
}

function unbuffedAttackPanel(
  timeline: TimelinePotencyContext["timeline"],
  strength: number | undefined,
  magicAttack: number | undefined,
) {
  if (strength === undefined && magicAttack === undefined) return undefined;
  const bonusRange = partyBonusRange(timeline);
  if (!bonusRange) return undefined;
  let match: { strength: number | undefined; magicAttack: number | undefined } | undefined;
  for (let bonus = bonusRange[0]; bonus <= bonusRange[1]; bonus++) {
    // XivGear 3515071 xivstats.ts applies floor to both party-scaled stats.
    const preimage = { strength: unbuffedStat(strength, bonus), magicAttack: unbuffedStat(magicAttack, bonus) };
    if ((strength !== undefined && preimage.strength === undefined) ||
        (magicAttack !== undefined && preimage.magicAttack === undefined)) continue;
    if (match) return undefined;
    match = preimage;
  }
  return match;
}

/** Convert one landed physical auto attack to the job's unbuffed magic potency scale. */
function autoMagicPotency(
  job: JobSchema, level: LevelModifier, weapon: Weapon,
  strength: number, magicAttack: number, determination: number, skillSpeed: number,
) {
  // XivGear 3515071 xivmath.ts: autoAttackModifier / mainStatMulti /
  // baseDamageFull. Use integers through the physical and magical rounding points.
  const attack = (stat: number) => Math.max(0, 100 + Math.trunc(level.ap * (stat - level.main) / level.main));
  const det = level.detTrunc * Math.floor((1000 + 140 * (determination - level.main) / level.det) / level.detTrunc);
  const speed = 1000 + Math.floor(130 * (skillSpeed - level.sub) / level.div);
  const weaponBonus = (stat: "STR" | JobSchema["mainStat"]) => Math.floor(level.main * job.statModifiers[stat]! / 1000);
  const aaWeapon = Math.floor((weapon.physical + weaponBonus("STR")) * weapon.delayMs / 3000);
  const magicWeapon = weapon.magical + weaponBonus(job.mainStat);
  const power = Math.floor(90 * attack(strength) / 100);
  const autoAfterDet = Math.floor(power * det / 1000);
  const autoAfterWeapon = Math.floor(autoAfterDet * aaWeapon / 100);
  const autoDamage = Math.max(1, Math.floor(autoAfterWeapon * speed / 1000) + 1);
  const magicAttackWithDet = Math.floor(attack(magicAttack) * det / 1000);
  const magicDamagePer100 = Math.floor(Math.floor(magicAttackWithDet * magicWeapon / 100) * job.traitDamageMultiplier);
  if (magicDamagePer100 <= 0) throw new Error("法系自动攻击缺少可用的魔法伤害参照。");
  return 100 * autoDamage / magicDamagePer100;
}

export function createCasterAutoPotency(context: TimelinePotencyContext): () => number {
  let cached: number | undefined;
  return () => {
    if (cached !== undefined) return cached;
    const { timeline, level } = context;
    const jobId = timeline.actor.jobId;
    if (jobId !== "SCH" && jobId !== "PCT") throw new Error("此职业未配置法系自动攻击转换。");
    const mods = jobLevelModifiers[level];
    if (!mods) throw new Error(`缺少 ${level} 级法系自动攻击换算参数。`);
    const duty = ultimateBoard.find((entry) => entry.encounterId === timeline.fight.encounterId && entry.level === level);
    const reference = neutralReference(jobId, level, duty?.itemLevelSync);
    const panel = timeline.combatantInfo?.level === level ? timeline.combatantInfo : undefined;
    const medicated = panel?.auras.some(({ abilityId }) => statusId(abilityId) === 49);
    const panelStrength = medicated ? undefined : panel?.strength;
    const panelMagicAttack = medicated ? undefined : jobId === "SCH" ? panel?.mind : panel?.intelligence;
    const attack = unbuffedAttackPanel(timeline, panelStrength, panelMagicAttack);
    const determination = panel?.determination;
    const skillSpeed = panel?.skillSpeed;
    context.note("法系自动攻击按副本同步后的参考主手换算。");
    if (medicated) context.note("开场面板含爆发药状态，法系自动攻击换算采用无药力量和魔法主属性基准。");
    if (!attack && (panelStrength !== undefined || panelMagicAttack !== undefined))
      context.note("同步面板的小队职能加成无法还原，法系自动攻击采用无小队加成的主属性基准。");
    if (panelStrength === undefined || panelMagicAttack === undefined || determination === undefined || skillSpeed === undefined)
      context.note("法系自动攻击缺少完整同步面板，缺失属性采用该等级及副本的无小队加成基准。");
    cached = autoMagicPotency(jobSchemas[jobId], mods, reference.weapon,
      attack?.strength ?? reference.strength, attack?.magicAttack ?? reference.magicAttack,
      determination ?? mods.main, skillSpeed ?? mods.sub);
    return cached;
  };
}
