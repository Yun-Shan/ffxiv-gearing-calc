import { describe, expect, it } from "vitest";
import type { JobId } from "../domain/types.ts";
import { estimateTimelineGcd } from "./gcd.ts";
import type { FflogsCast, FflogsStatus, FflogsTimeline } from "./report.ts";

function timeline(
  jobId: JobId,
  level: number,
  casts: FflogsCast[],
  statuses: FflogsStatus[] = [],
): FflogsTimeline {
  const actor = { id: 1, jobId, name: "Benchmark", type: "Player" };
  return {
    reportCode: "test-benchmark",
    reportStartTime: 0,
    fight: {
      id: 1, name: "Benchmark", encounterId: 1073, startTime: 0, endTime: 100_000,
      combatStartTime: 0, friendlyPlayerIds: [actor.id], enemyActorIds: [2],
    },
    actor, actors: [actor], abilities: [], ownedActorIds: [],
    combatantInfo: { level, auras: [] }, partyCombatantInfo: [],
    casts, statuses, damage: [], deaths: [], targetability: [],
  };
}

function cast(abilityId: number, timestamp: number, castDuration?: number): FflogsCast {
  return { abilityId, sourceId: 1, targetId: 2, timestamp, completedAt: timestamp + (castDuration ?? 0), castDuration };
}

function status(abilityId: number, timestamp: number, applied = true): FflogsStatus {
  return { type: applied ? "applybuff" : "removebuff", abilityId, sourceId: 1, targetId: 1, timestamp };
}

describe("FFLogs 时间轴 GCD 盲估", () => {
  it("用聚集的起手间隔恢复普通 2.50 秒档", () => {
    const casts = Array.from({ length: 25 }, (_, i) => cast(9, i * 2500 + i % 2 * 40));
    expect(estimateTimelineGcd(timeline("PLD", 100, casts), 100)?.gcd).toBe(2.5);
  });

  it("恢复 70 级武僧受疾风迅雷影响的 2.12 秒档", () => {
    const casts = Array.from({ length: 25 }, (_, i) => cast(53, i * 2120 + i % 2 * 15));
    expect(estimateTimelineGcd(timeline("MNK", 70, casts), 70)?.gcd).toBe(2.12);
  });

  it("从咏唱时长恢复白魔档位，不受重复晚启动约 100 毫秒的影响", () => {
    const casts = Array.from({ length: 36 }, (_, i) =>
      cast(16533, 1000 + i * 2410, i < 12 ? 1111 : 1389));
    const statuses = [status(1000157, 100), status(1000157, 29_000, false)];
    expect(estimateTimelineGcd(timeline("WHM", 80, casts, statuses), 80)?.gcd).toBe(2.31);
  });

  it("从黑魔普通咏唱获取档位并滤除换极半咏唱", () => {
    const casts = Array.from({ length: 28 }, (_, i) => {
      const timestamp = i * 2500;
      return i % 3 === 0 ? cast(152, timestamp, 1700) : cast(3577, timestamp, 1942);
    });
    expect(estimateTimelineGcd(timeline("BLM", 100, casts), 100)?.gcd).toBe(2.42);
  });

  it("仅有加速窗时也能从绘灵咏唱反推出原档", () => {
    const casts = Array.from({ length: 15 }, (_, i) => cast(34650, 1000 + i * 1875, 1119));
    expect(estimateTimelineGcd(timeline("PCT", 100, casts, [status(1003689, 500)]), 100)?.gcd).toBe(2.48);
  });

  it("处理 70 级武士增强居合术前的基础咏唱与风花", () => {
    const casts = Array.from({ length: 18 }, (_, i) => cast(7487, 1000 + i * 2260, 1602));
    expect(estimateTimelineGcd(timeline("SAM", 70, casts, [status(1001299, 500)]), 70)?.gcd).toBe(2.22);
  });

  it("短瞬发时间轴保留未分档", () => {
    const casts = Array.from({ length: 6 }, (_, i) => cast(9, i * 2500));
    expect(estimateTimelineGcd(timeline("PLD", 100, casts), 100)).toBeUndefined();
  });
});
