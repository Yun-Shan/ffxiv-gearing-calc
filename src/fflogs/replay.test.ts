import { describe, expect, it, vi } from "vitest";
import type { JobId } from "../domain/types.ts";
import type { FflogsDamage, FflogsStatus, FflogsTimeline } from "./report.ts";
import { buildRotationReplay } from "./replay.ts";
import { analyzeFflogsTimeline } from "./analyze.ts";
import type { HitFactors } from "./stat-factors.ts";

// Fixed test weights isolate hit-rate replay from combo, resource and
// falloff selection, which the timeline potency resolver tests separately.
vi.mock("./timeline-potency.ts", () => {
  const ordinary = new Set([
    7, 9, 31, 53, 54, 70, 75, 88, 141, 3549, 15989, 16474, 16476, 16498, 25792, 25865, 34678, 36982,
    1_000_118, 1_000_189, 1_000_749, 1_000_861,
  ]);
  return {
    createTimelinePotencyResolver: (timeline: FflogsTimeline) => {
      const resourceEstimates: string[] = [];
      return {
        weightBasis: timeline.reportCode === "factorized00001" ? "factorized" : "potency",
        weight({ abilityId }: FflogsDamage) {
          if (timeline.reportCode === "factorized00001") return 1;
          if (ordinary.has(abilityId)) return 100;
          if (abilityId === 3547) {
            resourceEstimates.push("估计斗气消耗技的测试威力");
            return 500;
          }
          if (abilityId === 120) return 0;
          throw new Error(`缺少技能 ${abilityId} 的威力资料。`);
        },
        warnings: () => [],
        resourceEstimates: () => [...resourceEstimates],
      };
    },
  };
});

const anchor: HitFactors = {
  critRate: 0.2, critMultiplier: 1.5, directRate: 0.4, detMultiplier: 1, autoDirectBonus: 0.1,
};

function hit(abilityId: number, timestamp = 1_000, values: Partial<FflogsDamage> = {}): FflogsDamage {
  return {
    abilityId, timestamp, snapshotTime: timestamp, sourceId: 1, targetId: 2,
    amount: 100, hitType: 1, directHit: false, tick: false, simulated: false, ...values,
  };
}

function status(abilityId: number, timestamp: number, values: Partial<FflogsStatus> = {}): FflogsStatus {
  return { abilityId, type: "applybuff", timestamp, sourceId: 1, targetId: 1, ...values };
}

function timeline(
  jobId: JobId, damage: FflogsDamage[], statuses: FflogsStatus[] = [],
  options: Partial<FflogsTimeline> = {},
): FflogsTimeline {
  const actor = { id: 1, name: "Player", type: "Player", jobId };
  return {
    reportCode: "mockReport00001", reportStartTime: 0,
    fight: {
      id: 1, name: "Mock fight", encounterId: 1, startTime: 0, endTime: 1_000_000,
      combatStartTime: 100, friendlyPlayerIds: [1, 9], enemyActorIds: [2, 3],
    },
    actor, actors: [actor, { id: 4, name: "Summon", type: "Pet", petOwner: 1 }],
    ownedActorIds: [4], statuses, damage, casts: [], abilities: [],
    partyCombatantInfo: [], deaths: [], targetability: [], ...options,
  };
}

describe("FFLogs rotation replay", () => {
  it("checks the fixed duty level even when the chosen player did not upload a panel", () => {
    const data = timeline("BLM", [hit(141)]);
    data.fight = { ...data.fight, encounterId: 1073 };
    const reference = { criticalHit: 1386, directHit: 448, determination: 633 };
    expect(analyzeFflogsTimeline(data, { reference })).toMatchObject({ level: 70, levelSource: "encounter" });
    expect(() => analyzeFflogsTimeline(data, { level: 100, reference })).toThrow(/同步等级/);
    expect(() => analyzeFflogsTimeline(data, { level: NaN, reference })).toThrow(/正整数/);
    data.combatantInfo = { level: 100, auras: [] };
    expect(() => analyzeFflogsTimeline(data, { reference })).toThrow(/绝境战/);
  });
  it("weights valid enemy hits independently of the reported damage amount", () => {
    const rotation = buildRotationReplay(timeline("DRK", [
      hit(9, 1_000, { amount: 0 }),
      hit(7, 1_001, { amount: 150, hitType: 2 }),
      hit(7, 1_002, { amount: 125, directHit: true }),
      hit(7, 1_003, { amount: 187.5, hitType: 2, directHit: true, sourceId: 4 }),
      hit(9, 1_004, { amount: 999, sourceId: 9 }),
      hit(9, 1_005, { amount: 999, targetId: 9 }),
      hit(200, 1_006, { amount: 999 }),
      ...[0, 7, 10, 14].map((hitType) => hit(999_999, 1_007, { amount: 999, hitType })),
      hit(120, 1_008, { amount: 999 }),
      hit(9, 1_009, { amount: 0, hitType: 4 }),
      hit(9, 1_010, { amount: 0, hitType: 20 }),
    ]), 100);
    const changed = { critRate: 0.35, critMultiplier: 1.65, directRate: 0.5, detMultiplier: 1.1, autoDirectBonus: 0.2 };
    expect(rotation.prepare(anchor).expectedDamage(changed)).toBeCloseTo(600 * 1.1 * (1 + 0.35 * 0.65) * 1.125, 10);
    expect(rotation.expectedDamage(changed, anchor)).toBe(rotation.prepare(anchor).expectedDamage(changed));
    expect(rotation.observedRates).toEqual({ critN: 3, critK: 1, directN: 3, directK: 1 });
    expect(rotation.diagnostics).toMatchObject({ damageEvents: 6, totalPotency: 600, petDamageEvents: 1, ignoredTargets: 1,
      excludedLimitBreak: 1, excludedNonLandedHits: 4, zeroPotencyEvents: 1 });
    expect(rotation.modifiesCritical).toBe(false);
    expect(rotation.modifiesDirectHit).toBe(false);
  });

  it("caps its own rate changes and excludes outside rate effects from observed hits", () => {
    const damage = [
      hit(15989, 250),
      hit(15989, 500, { targetInstance: 2 }),
      hit(15989, 600, { targetInstance: 3 }),
    ];
    const own = status(1_001_825, 300);
    const party = [
      status(1_000_786, 100, { sourceId: 8 }),
      status(1_000_786, 200, { sourceId: 9 }),
      status(1_001_825, 350, { sourceId: 10 }),
      status(1_001_221, 400, { sourceId: 8, type: "applydebuff", targetId: 2, targetInstance: 2 }),
    ];
    const rotation = buildRotationReplay(timeline("DNC", damage, [own, ...party]), 100);
    const withoutParty = buildRotationReplay(timeline("DNC", damage, [own]), 100);
    const stats = { ...anchor, critRate: 0.65, directRate: 0.95 };
    expect(rotation.expectedDamage(stats, stats)).toBeCloseTo(100 * (1.325 * 1.2375 + 2 * 1.425 * 1.25), 10);
    expect(rotation.expectedDamage(stats, stats)).toBe(withoutParty.expectedDamage(stats, stats));
    expect(rotation.observedRates).toEqual({ critN: 0, critK: 0, directN: 1, directK: 0 });
    expect(withoutParty.observedRates).toEqual({ critN: 1, critK: 0, directN: 1, directK: 0 });
  });

  it("applies a self-sourced enemy debuff to pet hits only on the affected instance", () => {
    const rotation = buildRotationReplay(timeline("SCH", [
      hit(25865, 1_000, { sourceId: 4, targetInstance: 2 }),
      hit(25865, 1_000, { sourceId: 4, targetInstance: 3 }),
      hit(25865, 1_000, { sourceId: 5, targetInstance: 2 }),
    ], [
      status(1_001_221, 200, { type: "applydebuff", targetId: 2, targetInstance: 2 }),
      status(1_001_221, 200, { sourceId: 9, type: "applydebuff", targetId: 2, targetInstance: 3 }),
    ]), 100);
    expect(rotation.expectedDamage(anchor, anchor)).toBeCloseTo(100 * (1.15 + 1.1) * 1.1, 10);
    expect(rotation.diagnostics).toMatchObject({ damageEvents: 2, petDamageEvents: 2, criticalBuffEvents: 1 });
  });

  it("does not infer ownership of a pull probability aura with no recorded source", () => {
    const rotation = buildRotationReplay(timeline("DNC", [hit(15989, 1_000), hit(15989, 2_000)], [
      status(1_001_825, 1_500, { sourceId: 9, type: "removebuff" }),
    ], {
      partyCombatantInfo: [{ actorId: 1, info: { auras: [{ abilityId: 1_001_825 }] } }],
    }), 100);
    expect(rotation.expectedDamage(anchor, anchor)).toBeCloseTo(200 * 1.1 * 1.1, 10);
    expect(rotation.observedRates).toEqual({ critN: 1, critK: 0, directN: 1, directK: 0 });
  });

  it("reweights guaranteed hits with additive DET/direct compensation and rounded crit buffs", () => {
    const rotation = buildRotationReplay(timeline("DNC", [
      hit(25792, 1_000, { amount: 260, hitType: 2, directHit: true }),
    ], [status(1_001_825, 200)]), 100);
    const changed = { ...anchor, critMultiplier: 1.607, detMultiplier: 1.05, autoDirectBonus: 0.14 };
    const output = rotation.prepare(anchor);
    expect(output.expectedDamage(anchor)).toBeCloseTo(100 * 1.1 * 1.5 * 1.1 * 1.25 * 1.05, 10);
    expect(output.expectedDamage(changed)).toBeCloseTo(100 * 1.19 * 1.607 * 1.121 * 1.25 * 1.05, 10);
    expect(rotation.diagnostics).toMatchObject({ guaranteedCritical: 1, guaranteedDirect: 1, mismatchedGuarantees: 0 });
  });

  it("reserves Reassemble for the first eligible weaponskill, across AoE, despite different landing times", () => {
    const rotation = buildRotationReplay(timeline("MCH", [
      hit(36982, 600, { hitType: 2, directHit: true }),
      hit(16498, 2_000, { snapshotTime: 1_000, packetId: 15, hitType: 2, directHit: true }),
      hit(16498, 2_600, { snapshotTime: 1_000, packetId: 15, targetId: 3, hitType: 2, directHit: true }),
      hit(16498, 3_000, { snapshotTime: 2_500, packetId: 16 }),
      hit(1_000_861, 3_200, { snapshotTime: undefined, tick: true }),
    ], [status(1_000_851, 100)]), 100);
    expect(rotation.diagnostics).toMatchObject({
      guaranteedCritical: 3, guaranteedDirect: 3, forbiddenCritical: 1, forbiddenDirect: 1,
      missingDotSnapshots: 0, mismatchedGuarantees: 0,
    });
    expect(rotation.observedRates).toEqual({ critN: 1, critK: 0, directN: 1, directK: 0 });
  });

  it("uses incoming event order for Life Surge and excludes its effect from the DoT", () => {
    const rotation = buildRotationReplay(timeline("DRG", [
      hit(75, 900, { snapshotTime: 600, snapshotOrder: 1 }),
      hit(88, 2_500, { snapshotTime: 1_000, snapshotOrder: 3, hitType: 2 }),
      hit(88, 2_800, { snapshotTime: 1_000, snapshotOrder: 5 }),
      hit(1_000_118, 2_900, { snapshotTime: 1_000, snapshotOrder: 3, tick: true }),
    ], [
      status(1_000_116, 600, { order: 2 }),
      status(1_000_116, 1_000, { order: 4, type: "removebuff" }),
    ]), 90);
    expect(rotation.diagnostics).toMatchObject({ guaranteedCritical: 1, guaranteedDirect: 0, mismatchedGuarantees: 0 });
    expect(rotation.observedRates).toEqual({ critN: 2, critK: 0, directN: 3, directK: 0 });
  });

  it("uses pull auras and treats an early first removal as a pre-pull stance", () => {
    const input = timeline("MNK", [
      hit(53, 400, { hitType: 2 }),
      hit(53, 2_400, { hitType: 2 }),
      hit(53, 4_400),
      hit(54, 4_800, { snapshotTime: undefined }),
    ], [
      status(1_000_107, 2_000, { type: "removebuff" }),
      status(1_002_513, 4_000, { type: "removebuff" }),
      status(1_000_110, 45_000, { type: "removebuff" }),
    ], { partyCombatantInfo: [{ actorId: 1, info: { auras: [{ abilityId: 1_000_107 }, { abilityId: 1_000_049 }] } }] });
    const rotation = buildRotationReplay(input, 90);
    expect(rotation.diagnostics).toMatchObject({
      guaranteedCritical: 2, mismatchedGuarantees: 0, includesChakra: false, missingHitSnapshots: 1,
    });
    expect(rotation.diagnostics.warnings).toContain("武僧缺少可估计的斗气消耗，当前结果使用固定动作数。");
    expect(rotation.diagnostics.warnings).toContain("1 次直接伤害缺少快照，按落地时间计算增益。");
  });

  it("distinguishes Inner Release's two weaponskills from the lower-level Berserk", () => {
    const rotation = buildRotationReplay(timeline("WAR", [
      hit(31, 1_000, { hitType: 2, directHit: true }),
      hit(31, 20_000),
      hit(3549, 30_000, { hitType: 2, directHit: true }),
      hit(3549, 40_000),
    ], [status(1_000_086, 100), status(1_001_177, 19_000), status(1_001_177, 35_000, { type: "removebuff" })]), 70);
    expect(rotation.diagnostics).toMatchObject({ guaranteedCritical: 2, guaranteedDirect: 2, mismatchedGuarantees: 0 });
    expect(rotation.observedRates).toEqual({ critN: 2, critK: 0, directN: 2, directK: 0 });
  });

  it("assigns simulated ticks the same potency with or without recorded amounts", () => {
    const rotation = buildRotationReplay(timeline("SCH", [
      hit(1_000_189, 2_500, { snapshotTime: 1_000, amount: 760, expectedAmount: 100, hitType: 2, directHit: true, tick: true, simulated: true }),
      hit(1_000_189, 3_000, { snapshotTime: undefined, expectedAmount: 100, tick: true, simulated: true }),
      hit(1_000_189, 3_100, { tick: true, simulated: true }),
      hit(1_000_189, 3_200, { amount: 0, expectedAmount: 900, hitType: 7, tick: true, simulated: true }),
    ], [
      status(1_001_221, 900, { type: "applydebuff", targetId: 2 }),
      status(1_001_221, 1_200, { type: "removedebuff", targetId: 2 }),
      status(1_001_825, 2_000, { sourceId: 9 }),
    ]), 70);
    expect(rotation.prepare(anchor).expectedDamage(anchor)).toBeCloseTo((115 + 110 + 110) * 1.1, 10);
    expect(rotation.diagnostics).toMatchObject({ simulatedTicks: 3, totalPotency: 300,
      missingDotSnapshots: 1, excludedNonLandedHits: 1 });
    expect(rotation.diagnostics.warnings).toHaveLength(1);
  });

  it("locates a ground DoT snapshot while ignoring a party debuff on the target", () => {
    const rotation = buildRotationReplay(timeline("DRK", [
      hit(1_000_749, 5_000, { snapshotTime: undefined, tick: true }),
      hit(1_000_749, 8_000, { snapshotTime: undefined, tick: true }),
    ], [
      status(1_000_786, 500, { sourceId: 8 }),
      status(1_000_786, 2_000, { sourceId: 8, type: "removebuff" }),
      status(1_001_221, 6_000, { sourceId: 9, type: "applydebuff", targetId: 2 }),
    ], { casts: [ { ...hit(3639, 1_000), completedAt: 1_000 } ] }), 100);
    expect(rotation.prepare(anchor).expectedDamage(anchor)).toBeCloseTo(200 * 1.1 * 1.1, 10);
    expect(rotation.diagnostics).toMatchObject({ criticalBuffEvents: 0, missingDotSnapshots: 0 });
  });

  it("fits identical coefficients when damage fields and party buffs change with a known panel", () => {
    const panel = { level: 100, criticalHit: 3038, directHit: 2100, determination: 2301, auras: [] };
    const own = status(1_001_825, 1_100);
    const hits = [
      hit(15989, 1_000, { amount: 4600 }),
      hit(15989, 1_200, { amount: 7400, hitType: 2 }),
      hit(25792, 1_300, { amount: 9200, hitType: 2, directHit: true }),
    ];
    const baseline = analyzeFflogsTimeline(timeline("DNC", hits, [own], { combatantInfo: panel }));
    const changed = analyzeFflogsTimeline(timeline("DNC", hits.map((event, index) => ({
      ...event, amount: index === 0 ? 0 : undefined, unmitigatedAmount: 22_000 + index,
      expectedAmount: 34_000 - index, guessAmount: 10, finalizedAmount: 1000, hitType: index === 0 ? 2 : event.hitType,
    })), [own, status(1_000_786, 200, { sourceId: 9 }),
      status(1_001_221, 300, { sourceId: 8, type: "applydebuff", targetId: 2 }),
    ], { combatantInfo: panel }));
    expect(changed.coefficients).toEqual(baseline.coefficients);
    expect(changed.diagnostics.totalPotency).toBe(baseline.diagnostics.totalPotency);
    expect(changed.observations.critN).toBeLessThan(baseline.observations.critN);
  });

  it("counts monk AoE once per action with the level-dependent chakra chance and preserves the anchor", () => {
    const input = timeline("MNK", [
      hit(70, 2_500, { packetId: 1 }),
      hit(70, 2_500, { packetId: 1, targetId: 3 }),
      hit(70, 2_500, { packetId: 1, targetId: 3 }),
      hit(53, 4_000, { snapshotOrder: 2, amount: 150, hitType: 2 }),
      hit(16476, 6_000),
      hit(3547, 6_500, { amount: 500 }),
    ], [
      status(1_000_110, 3_500),
      status(1_000_110, 4_000, { type: "removebuff", order: 3 }),
    ]);
    const lower = buildRotationReplay(input, 70);
    const higher = buildRotationReplay(input, 90);
    const critRate = 0.4;
    const next = { ...anchor, critRate };
    const rateDelta = (1 - (1 - critRate) ** 2) - (1 - (1 - anchor.critRate) ** 2);
    const target = (fixed: number, resourceChance: number) => fixed + resourceChance * rateDelta * (500 / 5) * 1.2 * 1.1;
    const fixed = (900 * 1.2 + 150) * 1.1;
    expect(lower.prepare(anchor).expectedDamage(anchor)).toBeCloseTo((900 * 1.1 + 150) * 1.1, 10);
    expect(lower.prepare(anchor).expectedDamage(next)).toBeCloseTo(target(fixed, 0.8), 10);
    expect(higher.prepare(anchor).expectedDamage(next)).toBeCloseTo(target(fixed, 1), 10);
    expect(lower.diagnostics).toMatchObject({
      includesChakra: true, guaranteedCritical: 1, chakraGeneratingActions: 1,
      chakraSpentActions: 1, sixSidedStarActions: 1,
      resourceEstimates: ["估计斗气消耗技的测试威力"],
    });
  });

  it("fails clearly for no qualifying damage or unsupported limited-job models", () => {
    expect(() => buildRotationReplay(timeline("BRD", []), 100)).toThrow("没有可分析的对敌伤害");
    expect(() => buildRotationReplay(timeline("BST", [hit(1)]), 50)).toThrow("驯兽师");
  });

  it("fails explicitly for a landed damage skill without potency data", () => {
    expect(() => buildRotationReplay(timeline("MNK", [hit(999_999)]), 100)).toThrow("缺少技能 999999 的威力资料");
  });

  it("keeps ordinary jobs factorized without claiming estimated potency", () => {
    const rotation = buildRotationReplay(timeline("BLM", [hit(141), hit(999_999)], [
      status(1_000_786, 200, { sourceId: 9 }),
    ], { reportCode: "factorized00001" }), 100);
    expect(rotation.expectedDamage(anchor, anchor)).toBeCloseTo(2 * 1.1 * 1.1, 10);
    expect(rotation.diagnostics).toMatchObject({ weightBasis: "factorized", damageEvents: 2, totalPotency: undefined });
    expect(rotation.observedRates).toEqual({ critN: 0, critK: 0, directN: 2, directK: 0 });
    expect(rotation.modifiesCritical).toBe(false);
    expect(rotation.modifiesDirectHit).toBe(false);
  });

  it("values one Enlightenment expenditure across both landed targets", () => {
    const input = timeline("MNK", [hit(70, 1_000),
      hit(16474, 2_000, { amount: 200, packetId: 12 }),
      hit(16474, 2_000, { amount: 200, packetId: 12, targetId: 3 })]);
    const rotation = buildRotationReplay(input, 90);
    expect(rotation.diagnostics).toMatchObject({ includesChakra: true, chakraSpentActions: 1 });
  });

  it("flags logs whose hit outcomes disagree with the current forced-hit ability model", () => {
    const rotation = buildRotationReplay(timeline("PCT", [hit(34678)]), 70);
    expect(rotation.diagnostics.mismatchedGuarantees).toBe(1);
    expect(rotation.diagnostics.warnings).toContain("1 次日志命中与当前 PvE 必暴或必直规则不一致。");
  });
});
