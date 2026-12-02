import { RawStats } from "@xivgear/xivmath/geartypes";
import { finalizeStats } from "@xivgear/xivmath/xivstats";
import { getClassJobStats, getLevelStats } from "@xivgear/xivmath/xivconstants";
import { warSpec } from "@xivgear/sims/tank/war/war_sheet_sim";
import { schNewSheetSpec } from "@xivgear/sims/healer/sch_sheet_sim";
import { mnkSpec } from "@xivgear/sims/melee/mnk/mnk_sim";
import { drgSpec } from "@xivgear/sims/melee/drg/drg_sim";
import { samSpec } from "@xivgear/sims/melee/sam/sam_lv100_sim";
import { dncDtSheetSpec } from "@xivgear/sims/ranged/dnc_sim";
import { mchSheetSpec } from "@xivgear/sims/ranged/mch/mch_sheet_sim";

const specs = {
  WAR: warSpec,
  SCH: schNewSheetSpec,
  MNK: mnkSpec,
  DRG: drgSpec,
  SAM: samSpec,
  MCH: mchSheetSpec,
  DNC: dncDtSheetSpec,
};

export async function sampleProfile(profile, level, modifiers, perturbations) {
  const { jobId, main, crit, dhit, det, tenacity, speed, wd, delay } = profile;
  const job = {
    ...getClassJobStats(jobId),
    jobStatMultipliers: {
      hp: modifiers.hp,
      strength: modifiers.STR,
      dexterity: modifiers.DEX,
      mind: modifiers.MND,
      intelligence: modifiers.INT,
      vitality: modifiers.VIT,
    },
  };
  const levelStats = getLevelStats(level);
  const isSpell = job.combatRole === "Healer" || job.combatRole === "Caster";
  const sim = specs[jobId].makeNewSimInstance();
  if (sim.buffManager.enabledBuffs.some((buff) => buff.job !== jobId)) {
    throw new Error(`The ${jobId} calibration must contain only its own buffs.`);
  }
  const samples = [];
  for (const [critDelta, dhDelta, detDelta] of perturbations) {
    const stats = finalizeStats(new RawStats({
      [job.mainStat]: main,
      crit: crit + critDelta,
      dhit: dhit + dhDelta,
      determination: det + detDelta,
      tenacity: tenacity ?? levelStats.baseSubStat,
      piety: levelStats.baseMainStat,
      skillspeed: isSpell ? levelStats.baseSubStat : speed,
      spellspeed: isSpell ? speed : levelStats.baseSubStat,
      wdPhys: wd,
      wdMag: isSpell ? wd : Math.floor(wd / 2),
      weaponDelay: delay,
    }), {}, level, levelStats, jobId, job, 0, new RawStats());
    // The reference panel already contains the main stat. The simulated
    // records receive no other job's buffs and use no medicine.
    const set = {
      computedStats: stats,
      results: { computedStats: stats },
      getItemInSlot: (slot) => slot === "Weapon" ? {} : null,
    };
    samples.push(await sim.simulateSimple(set));
  }
  return samples;
}
