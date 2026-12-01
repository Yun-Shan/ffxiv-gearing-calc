import { describe, expect, it } from "vitest";
import type { JobId } from "../domain/types.ts";
import type { FflogsCast, FflogsDamage, FflogsStatus, FflogsTimeline } from "./report.ts";
import { createTimelinePotencyResolver } from "./timeline-potency.ts";

const hit = (abilityId: number, extra: Partial<FflogsDamage> = {}): FflogsDamage => ({
  sourceId: 1, targetId: 2, abilityId, timestamp: 500, snapshotTime: 150,
  tick: false, simulated: false, directHit: false, ...extra,
});
const cast = (targetId: number): FflogsCast => ({
  sourceId: 1, targetId, abilityId: 34678, packetId: 4, timestamp: 150, completedAt: 150,
});
const buff = (id: number, sourceId: number): FflogsStatus => ({
  type: "applybuff", timestamp: 110, sourceId, targetId: 1, abilityId: 1_000_000 + id, duration: 1000,
});
function timeline(jobId: JobId, damage: FflogsDamage[], casts: FflogsCast[] = [], statuses: FflogsStatus[] = []): FflogsTimeline {
  return {
    actor: { id: 1, type: "Player", jobId, name: jobId },
    fight: { id: 1, name: "", encounterId: 0, startTime: 0, combatStartTime: 0, endTime: 10_000,
      enemyActorIds: [2, 3], friendlyPlayerIds: [1, 4] },
    combatantInfo: { skillSpeed: 420, spellSpeed: 420, auras: [] },
    reportCode: "timeline-test", reportStartTime: 0, actors: [], ownedActorIds: [],
    abilities: [], partyCombatantInfo: [], deaths: [], targetability: [], casts, statuses, damage,
  };
}

describe("XIV in the Shell timeline weights", () => {
  it("uses the cast target and each landed target, even with identical or missing damage amounts", () => {
    const hits = [hit(34678, { packetId: 4 }), hit(34678, { packetId: 4, targetId: 3 })];
    const primary = createTimelinePotencyResolver(timeline("PCT", hits, [cast(3)]), 100);
    expect(primary.weight(hits[0]!)).toBeCloseTo(560 * 0.3);
    expect(primary.weight(hits[1]!)).toBe(560);
    const unspecified = createTimelinePotencyResolver(timeline("PCT", hits, [cast(-1)]), 100);
    for (const blow of hits) expect(unspecified.weight(blow)).toBeCloseTo(560 * 0.65);
    expect(unspecified.warnings()).toHaveLength(1);
  });

  it("uses the owner's Starry Muse at snapshot time and applies it once", () => {
    const blows = [hit(34650), hit(34650, { snapshotTime: 60, hitType: 2, directHit: true, amount: 1234567 })];
    const own = createTimelinePotencyResolver(timeline("PCT", blows, [], [buff(3685, 4), buff(3685, 1)]), 100);
    expect(blows.map(own.weight)).toEqual([490 * 1.05, 490]);
    const other = createTimelinePotencyResolver(timeline("PCT", blows, [], [buff(3685, 4)]), 100);
    expect(blows.map(other.weight)).toEqual([490, 490]);
  });

  it("uses the skill potency for each DoT tick and observes the level trait", () => {
    const event = hit(1_001_895, { tick: true, simulated: true, expectedAmount: 99999, amount: 0 });
    const data = timeline("SCH", [event]);
    data.combatantInfo = { auras: [] };
    expect(createTimelinePotencyResolver(data, 80).weight(event)).toBe(70);
    expect(createTimelinePotencyResolver(data, 100).weight(event)).toBe(85);
  });

  it("selects the reported combo for the synced level and rejects missing special-job skills", () => {
    const blows = [hit(37), hit(37, { bonusPercent: 60 })];
    const resolver = createTimelinePotencyResolver(timeline("WAR", blows), 70);
    expect(blows.map(resolver.weight)).toEqual([100, 250]);
    expect(() => resolver.weight(hit(900_000))).toThrow(/WAR 70 级动作 900000/);
    expect(() => createTimelinePotencyResolver(timeline("WAR", []), 75)).toThrow(/75 级资料/);
  });

  it("factors a common multiplier without reporting arbitrary weights as potency", () => {
    expect(createTimelinePotencyResolver(timeline("RDM", []), 100).weightBasis).toBe("factorized");
  });

  it.each([
    ["DRG" as const, 90, 25772, [undefined, 28, 61, 66], [140, 140, 300, 300]],
    ["SAM" as const, 70, 7481, [undefined, 33, 67, 72], [150, 150, 360, 360]],
    ["MNK" as const, 100, 66, [undefined, 0, 14, 14], [420, 420, 420, 420]],
  ])("assumes correct positionals while preserving the reported combo for %s", (job, level, ability, bonuses, expected) => {
    const blows = bonuses.map((bonusPercent) => hit(ability, { bonusPercent }));
    const resolver = createTimelinePotencyResolver(timeline(job, blows), level);
    expect(blows.map(resolver.weight)).toEqual(expected);
  });

  it("uses the correct empowered positional even with no recorded positional bonus", () => {
    const charge = { ...cast(2), abilityId: 66, packetId: 1, timestamp: 50, completedAt: 50 };
    const spend = { ...cast(2), abilityId: 36947, packetId: 2 };
    for (const bonusPercent of [undefined, 0, 11]) {
      const blow = hit(36947, { packetId: 2, bonusPercent });
      const resolver = createTimelinePotencyResolver(timeline("MNK", [blow], [charge, spend]), 100);
      expect(resolver.weight(blow)).toBe(520);
    }
  });
});
