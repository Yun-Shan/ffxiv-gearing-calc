import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { assertOptimizationConfig } from "../../../src/domain/config-validation.ts";
import { calculateFixedGearset } from "../../../src/domain/fixed-gearset.ts";
import { calculationJobLevelFor, gearOptionsFor, slotsForJob } from "../../../src/domain/gear-options.ts";
import { addStatsForJob } from "../../../src/domain/job-stats.ts";
import { jobSchemas } from "../../../src/domain/jobs.ts";
import { attributeIndex, attributeStats } from "../../../src/domain/optimizer/context.ts";
import { foodsFor, foodStatsForJob } from "../../../src/domain/optimizer/candidates/foods.ts";
import { forcedValueForSlot, makeGearCandidates } from "../../../src/domain/optimizer/candidates/gear-candidates.ts";
import { forcedMateriaCapacity, highestMateriaGrade, materiaAttributeStats, materiaForGrade } from "../../../src/domain/optimizer/candidates/materia-rules.ts";
import { regularMateriaMelds } from "../../../src/domain/optimizer/candidates/materia-enumeration.ts";
import { fixedCustomEquipmentMelds } from "../../../src/domain/custom-gear-parameters.ts";
import { applyFood, calculateBaseStats, calculateEffects, concretizeGearStats, effectiveGearSyncLevel, getSpeedStat } from "../../../src/domain/rules.ts";
import { createIntegerDamageFactorEvaluator } from "../../../src/domain/search/equipped-effects.ts";
import { forcedGearId } from "../../../src/domain/types.ts";

function meldIdentity(melds) {
  return melds.map(({ stat, grade, value }) => [stat, grade, value])
    .sort((left, right) => left[0].localeCompare(right[0]) || left[1] - right[1] || left[2] - right[2]);
}

function fixedEquipment({ id, slot, melds }, config, calculationLevel) {
  const forced = forcedValueForSlot(config, slot);
  const catalog = gearOptionsFor(config, slot).find((candidate) => candidate.id === id);
  assert.ok(catalog, `装备 ${id} 超出已配置的候选范围`);
  assert.equal(forcedGearId(forced) ?? id, id, `装备 ${id} 不满足强制装备限制`);
  // The public candidate planner validates lock kind, slot count, and positions,
  // including stored locks whose materia effects are disabled by sync.
  if (typeof forced === "object") {
    const candidates = makeGearCandidates(catalog, slot, config, new Map());
    assert.ok(candidates.length > 0, `装备 ${id} 的锁定配置没有候选`);
  }
  if (catalog.customParameters || catalog.resistanceWeaponAdjust) {
    const baseStats = concretizeGearStats(catalog.stats, jobSchemas[config.jobId]);
    const customStats = {};
    for (const { stat, grade, value } of melds) {
      assert.equal(grade, 0);
      customStats[stat] = (customStats[stat] ?? baseStats[stat] ?? 0) + value;
    }
    const forcedCustomStats = forced && typeof forced === "object" && "customStats" in forced
      ? forced.customStats : undefined;
    const expected = fixedCustomEquipmentMelds(catalog, config.jobId, forcedCustomStats ?? customStats);
    assert.deepEqual(meldIdentity(melds), meldIdentity(expected),
      `装备 ${id} 的${forcedCustomStats === undefined ? "自定义" : "固定"}参数不符`);
    if (catalog.resistanceWeaponAdjust && forcedCustomStats === undefined) {
      const adjustment = makeGearCandidates(catalog, slot, config, new Map())[0]?.equipment.resistanceWeaponAdjust;
      assert.ok(adjustment, `装备 ${id} 缺少义军武器参数约束`);
      for (const { stat, value } of melds) {
        assert.ok(value <= (adjustment.statMaximums?.[stat] ?? adjustment.maxEachStat),
          `装备 ${id} 的 ${stat} 分配超过搜索上限`);
      }
    }
    return { id, materias: [], customStats };
  }

  const fixedMelds = forced && typeof forced === "object" && "melds" in forced ? forced.melds : undefined;
  const ordered = [...melds].sort(fixedMelds
    ? (left, right) => left.slotIndex - right.slotIndex
    : (left, right) => right.grade - left.grade);
  const synced = effectiveGearSyncLevel(catalog, calculationLevel, config.sync) !== undefined;
  assert.equal(ordered.length, synced ? 0 : forcedMateriaCapacity(catalog),
    `装备 ${id} 的镶嵌孔数不符`);
  const automaticStats = materiaAttributeStats(config.jobId);
  const materias = ordered.map(({ stat, value, grade, slotIndex }, index) => {
    const fixed = fixedMelds?.[index];
    if (fixedMelds) assert.equal(slotIndex, index);
    if (fixed) {
      assert.deepEqual({ stat, value, grade }, { stat: fixed.stat, value: fixed.value, grade: fixed.grade });
    } else {
      assert.ok(automaticStats.includes(stat), `装备 ${id} 的魔晶石属性 ${stat} 不在自动候选中`);
      assert.equal(grade, highestMateriaGrade(catalog.level, index <= catalog.materiaSlots));
      assert.equal(value, materiaForGrade(stat, grade).value);
    }
    return [stat, grade];
  });
  if (fixedMelds === undefined) {
    const resolved = { ...catalog, stats: concretizeGearStats(catalog.stats, jobSchemas[config.jobId]) };
    const candidates = regularMateriaMelds(resolved, config.jobId, config, calculationLevel);
    const actual = meldIdentity(melds);
    assert.ok(candidates.some((candidate) => isDeepStrictEqual(meldIdentity(candidate), actual)),
      `装备 ${id} 的自动镶嵌不在搜索候选中`);
  }
  return { id, materias };
}

export function checkSinglePressureFood(config, result) {
  const candidate = foodsFor(config).find((food) =>
    food.id === result.id && food.level === result.level &&
    isDeepStrictEqual(food.stats, result.stats) && isDeepStrictEqual(food.statRates, result.statRates),
  );
  assert.ok(candidate, "食物不在搜索候选中");
  return candidate;
}

function nonzeroStats(stats) {
  return Object.fromEntries(Object.entries(stats).filter(([, value]) => value !== 0));
}

export function assertPressureConfig(config, variablePressure = false) {
  if (!variablePressure && (!Array.isArray(config?.gcdChoices) || config.gcdChoices.length !== 1)) {
    throw new Error("单职业压力验收需要一个 GCD 档位");
  }
  assertOptimizationConfig(config);
  if (variablePressure && config.gcdChoices?.length === 1) {
    throw new Error("单职业多档或不限 GCD 压力验收需要至少两个 GCD 档位或省略档位列表");
  }
}

export function checkSinglePressureResult(config, result) {
  assertPressureConfig(config);
  return checkPressureResult(config, result);
}

export function checkVariablePressureResult(config, result) {
  assertPressureConfig(config, true);
  return checkPressureResult(config, result);
}

/** Recalculate the returned loadout outside the measured search interval. */
function checkPressureResult(config, result) {
  const food = checkSinglePressureFood(config, result.food);
  const level = calculationJobLevelFor(config);
  assert.equal(result.calculationLevel, level, "计算等级不满足指定同步");
  const gear = [...result.gear];
  assert.deepEqual(gear.map(({ slot }) => slot).sort(), slotsForJob(config.jobId).sort(), "配装槽位不符");
  // The fixed input assigns its first and second rings in input order.
  gear.sort((left, right) => Number(left.slot === "ring2") - Number(right.slot === "ring2"));
  const fixed = calculateFixedGearset({
    jobId: config.jobId,
    jobLevel: config.sync?.kind === "jobLevel" ? config.sync.value : level,
    sync: config.sync,
    gears: gear.map((item) => fixedEquipment(item, config, level)),
    foodId: result.food.id,
  });
  const returnedStats = new Map(gear.map(({ slot, finalStats }) => [slot, finalStats]));
  for (const { id, slot, finalStats } of fixed.gear) {
    // Custom parameter candidates and fixed input may store an explicit zero differently.
    assert.deepEqual(nonzeroStats(returnedStats.get(slot)), nonzeroStats(finalStats),
      `装备 ${id} 的最终属性与重算值不符`);
  }
  const schema = jobSchemas[config.jobId];
  const base = calculateBaseStats(schema, level, config.clanIndex);
  // The share input has no clan field. Reuse its physical gear validation, then
  // apply the configured clan to the verified gear and food using domain rules.
  const unbuffed = addStatsForJob(schema, base, ...fixed.gear.map(({ finalStats }) => finalStats));
  const applicableFood = foodStatsForJob(food, config.jobId);
  const stats = applyFood(unbuffed, applicableFood.stats, applicableFood.statRates);
  const weaponStat = schema.mainStat === "INT" || schema.mainStat === "MND" ? "MDMG" : "PDMG";
  const effects = calculateEffects({
    stats, job: schema, level, weaponDamage: stats[weaponStat] ?? 0, clanIndex: config.clanIndex,
    damageCoefficientGroups: config.damageCoefficientGroups,
  });
  assert.deepEqual(stats, result.stats);
  assert.deepEqual(effects, result.effects);
  if (config.gcdChoices !== undefined) assert.ok(config.gcdChoices.includes(effects.gcd), "GCD 不满足指定档位");
  assert.equal(result.gcdTier, effects.gcd);
  const speedStat = getSpeedStat(schema);
  if (config.speedMin !== undefined) assert.ok(stats[speedStat] >= config.speedMin, `${speedStat} 不满足速度下限`);
  if (config.speedMax !== undefined) assert.ok(stats[speedStat] <= config.speedMax, `${speedStat} 不满足速度上限`);
  if (config.minTenacity !== undefined) assert.ok(stats.TEN >= config.minTenacity);
  if (config.toughnessMinPercent !== undefined)
    assert.ok(Math.round(effects.tenMitigation * 1000) >= Math.round(config.toughnessMinPercent * 10));
  if (config.maximizeTenacity) {
    assert.ok(Number.isSafeInteger(result.maximumTenacity), "最高坚韧结果缺少原始整数值");
    assert.equal(stats.TEN, result.maximumTenacity, "坚韧未达到证明的最大值");
  }
  const damagePerSecond = effects.damage / effects.gcd;
  assert.equal(result.damagePerSecond, damagePerSecond);
  assert.equal(result.score, config.objective === "dps" ? damagePerSecond : effects.damage);

  const total = attributeStats.map((stat) => (stats[stat] ?? 0) - (base[stat] ?? 0));
  const factors = createIntegerDamageFactorEvaluator(config.jobId, level, attributeIndex, config.clanIndex)(total);
  assert.ok(factors);
  assert.equal(factors.gcdCentiseconds, Math.round(effects.gcd * 100));
  let numerator = [factors.weaponDamage, factors.mainStat, factors.determination, factors.tenacity,
    factors.critical, factors.directHit].reduce((product, factor) => product * BigInt(factor), 1n);
  let denominator = config.objective === "dps" ? BigInt(factors.gcdCentiseconds) : 1n;
  // Independent cross-tier reference in the legacy objective units.
  const group = config.damageCoefficientGroups?.find(group => group.gcdChoices.includes(effects.gcd));
  if (group) {
    const weighted = (factor, base, weight) => 10000n * BigInt(base) +
      BigInt(Math.round(weight * 10000)) * BigInt(factor - base);
    numerator = numerator / BigInt(factors.critical) / BigInt(factors.directHit) *
      weighted(factors.critical, 1_000_000, group.critical) * weighted(factors.directHit, 4000, group.directHit);
    denominator *= 10000n ** 2n;
  }
  assert.ok(numerator > 0n && denominator > 0n);
  return {
    exactObjective: { numerator: String(numerator), denominator: String(denominator) },
    ...(config.maximizeTenacity ? { maximumTenacity: result.maximumTenacity } : {}),
  };
}
