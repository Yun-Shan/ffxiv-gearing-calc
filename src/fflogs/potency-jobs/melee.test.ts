import { describe, expect, it } from "vitest";
import type { TimelinePotencyContext } from "../potency-context.ts";
import type { FflogsCast, FflogsDamage, FflogsStatus, FflogsTimeline } from "../report.ts";
import { buildRotationReplay } from "../replay.ts";
import { shellSkillPotency } from "../shell-potencies.ts";
import { buildStatusIndex } from "../status-windows.ts";
import { createMeleePotency } from "./melee.ts";

const actor = 1;
const enemy = 404;

function cast(abilityId: number, at: number): FflogsCast {
  return { abilityId, timestamp: at, completedAt: at, sourceId: actor, targetId: enemy, packetId: at, order: at };
}

function hit(abilityId: number, at: number, override: Partial<FflogsDamage> = {}): FflogsDamage {
  return {
    abilityId, sourceId: actor, targetId: enemy, timestamp: at + 500, snapshotTime: at,
    packetId: at, order: at + 500, snapshotOrder: at, directHit: false,
    tick: false, simulated: false, hitType: 1, ...override,
  };
}

function status(id: number, type: FflogsStatus["type"], timestamp: number, sourceId = actor): FflogsStatus {
  return { abilityId: 1_000_000 + id, type, timestamp, sourceId, targetId: actor, order: timestamp };
}

function fixture(
  jobId: FflogsTimeline["actor"]["jobId"],
  level: number,
  events: Partial<FflogsTimeline> = {},
) {
  const timeline: FflogsTimeline = {
    actor: { id: actor, type: "Player", name: "A", jobId },
    reportCode: "test", reportStartTime: Date.UTC(2026, 6, 1),
    fight: {
      id: 1, name: "Test", encounterId: 0, startTime: 0, endTime: 99_000, combatStartTime: 1000,
      friendlyPlayerIds: [actor, 2], enemyActorIds: [enemy],
    },
    abilities: [], actors: [], ownedActorIds: [], partyCombatantInfo: [],
    casts: [], damage: [], statuses: [], deaths: [], targetability: [],
    ...events,
  };
  const active = buildStatusIndex(timeline);
  const notes: string[] = [];
  const context: TimelinePotencyContext = {
    timeline, level, note: (message) => notes.push(message),
    castFor: (event) => timeline.casts.find((cast) => cast.packetId === event.packetId &&
      cast.abilityId === event.abilityId && cast.sourceId === event.sourceId),
    statusAt: (id, target, point, instance) => active(id, target, instance, point, false, actor)?.stacks ?? 0,
    ownStatus: (id, event, target = actor) => active(id, target, undefined, {
      timestamp: event.snapshotTime ?? event.timestamp,
      order: event.snapshotOrder ?? event.order,
    }, false, actor)?.stacks ?? 0,
  };
  const lookup = createMeleePotency(context);
  return {
    timeline,
    resolve: (event: FflogsDamage, base?: number) =>
      lookup(event, shellSkillPotency(jobId, level, event.abilityId), base),
    notes,
  };
}

describe("melee timeline potency", () => {
  it("weights each landed WAR counter and auto attack with the owner's Surging Tempest", () => {
    const { resolve } = fixture("WAR", 100, {
      statuses: [status(2677, "applybuff", 50, 2), status(2677, "applybuff", 1000)],
    });
    expect(resolve(hit(7, 500))).toEqual({ multiplier: 1 });
    expect(resolve(hit(7, 1200))).toEqual({ multiplier: 1.10 });
    expect(resolve(hit(1_000_089, 1300))).toEqual({ base: 55, multiplier: 1.10 });
    expect(resolve(hit(1_003_832, 1300, { amount: 8400 }))).toEqual({ base: 55, multiplier: 1.10 });
    expect(resolve(hit(1_003_832, 1300, { amount: 100 }))).toEqual({ base: 55, multiplier: 1.10 });
    expect(resolve(hit(1_003_832, 1300, { sourceId: 2 }))).toBeUndefined();
  });

  it("uses the DRG DoT snapshot for all three own boosts and does not treat Dragon's Eye as a boost", () => {
    const { resolve, notes } = fixture("DRG", 100, {
      statuses: [
        status(2720, "applybuff", 100), status(1864, "applybuff", 200),
        status(3177, "applybuff", 250), status(1863, "applybuff", 260),
        status(3557, "applybuff", 300), status(1870, "applybuff", 350),
        status(3177, "removebuff", 450), status(1864, "removebuff", 500),
      ],
    });
    const spring = hit(1_002_719, 400, { tick: true, simulated: true });
    expect(resolve(spring)).toEqual({ base: 45, speedScaled: true, multiplier: 1.10 * 1.10 * 1.15 });
    expect(resolve(hit(1_000_118, 550, { tick: true }))).toEqual({ base: 40, speedScaled: true, multiplier: 1.10 });
    expect(resolve(hit(90, 400), 200)).toEqual({ base: 350, multiplier: 1.10 * 1.10 * 1.15 });
    expect(resolve(hit(7399, 550), 380)).toEqual({ multiplier: 1.10 });
    expect(resolve({ ...spring, snapshotTime: undefined })).toEqual({ base: 45, speedScaled: true, multiplier: 1 });
    expect(notes).toEqual(["樱花缭乱跳伤缺少施加快照，按无自身增伤估算"]);
  });

  it("uses the pre-mastery DRG Piercing Talon enhancement at level 70", () => {
    const { resolve } = fixture("DRG", 70, {
      statuses: [status(1870, "applybuff", 1000), status(1870, "removebuff", 2000)],
    });
    expect(resolve(hit(90, 1500), 150)).toEqual({ base: 250, multiplier: 1 });
    expect(resolve(hit(90, 2250), 150)).toEqual({ multiplier: 1 });
  });

  it.each([
    { level: 70, boost: 1.10, tick: 45, enpi: 260 },
    { level: 80, boost: 1.13, tick: 45, enpi: 260 },
    { level: 100, boost: 1.13, tick: 50, enpi: 270 },
  ])("uses SAM damage and Enpi traits at level $level", ({ level, boost, tick, enpi }) => {
    const { resolve } = fixture("SAM", level, {
      statuses: [
        status(1298, "applybuff", 100), status(1236, "applybuff", 200), status(1236, "removebuff", 400),
        status(1299, "applybuff", 500),
      ],
    });
    expect(resolve(hit(7486, 300), 100)).toEqual({ base: enpi, multiplier: boost });
    expect(resolve(hit(7486, 500), 100)).toEqual({ multiplier: boost });
    expect(resolve(hit(1_001_228, 350, { tick: true, simulated: true })))
      .toEqual({ base: tick, multiplier: boost, speedScaled: true });
    expect(resolve(hit(7489, 350), 200)).toEqual({ multiplier: boost });
  });

  it("tracks MNK Fury once per cast and adds it after positional selection", () => {
    const { resolve } = fixture("MNK", 100, {
      casts: [
        cast(74, 1000), cast(36945, 2000), cast(36945, 3000),
        cast(74, 4000), cast(36945, 5000), cast(61, 6000), cast(36946, 7000),
        cast(66, 8000), cast(36947, 9000), cast(36947, 10_000), cast(36947, 11_000),
      ],
      statuses: [
        status(2513, "applybuff", 900), status(2513, "removebuff", 1400),
        status(1181, "applybuff", 1500), status(1185, "applybuff", 1600), status(2687, "applybuff", 1650),
      ],
    });
    const multiplier = 1.15 * 1.05;
    expect(resolve(hit(36945, 2000), 260)).toEqual({ base: 460, multiplier });
    expect(resolve(hit(36945, 2000, { targetId: enemy + 1 }), 260)).toEqual({ base: 460, multiplier });
    expect(resolve(hit(36945, 3000), 260)).toEqual({ multiplier });
    expect(resolve(hit(36945, 5000), 260)).toEqual({ multiplier });
    expect(resolve(hit(36946, 7000), 340)).toEqual({ base: 540, multiplier });
    expect(resolve(hit(36947, 9000), 370)).toEqual({ base: 520, multiplier });
    expect(resolve(hit(36947, 10_000), 310)).toEqual({ base: 460, multiplier });
    expect(resolve(hit(36947, 11_000), 370)).toEqual({ multiplier });
    expect(resolve(hit(7, 2000))).toEqual({ multiplier });
  });

  it.each([107, 110, 2513])("raises Arm of the Destroyer potency only with own Opo-opo access via %i", (form) => {
    const { resolve } = fixture("MNK", 70, {
      statuses: [status(form, "applybuff", 500, 2), status(form, "applybuff", 1500), status(form, "removebuff", 2250)],
    });
    expect(resolve(hit(62, 1000), 110)).toEqual({ multiplier: 1 });
    expect(resolve(hit(62, 2000), 110)).toEqual({ base: 120, multiplier: 1 });
    expect(resolve(hit(62, 2500), 110)).toEqual({ multiplier: 1 });
  });

  it("uses the pre-cast uploader gauge for Six-sided Star", () => {
    const { resolve, notes } = fixture("MNK", 100, {
      casts: [cast(16476, 2000)],
      gaugeUpdates: [
        { timestamp: 1700, order: 1700, data1: 0x00060014, data2: 0, data3: 0, data4: 0 },
        { timestamp: 1800, order: 1800, data1: 0x000f0014, data2: 0, data3: 0, data4: 0 },
        { timestamp: 2000, order: 1999, data1: 0x00000014, data2: 0, data3: 0, data4: 0 },
      ],
    });
    expect(resolve(hit(16476, 2000), 780)).toEqual({ base: 1260, multiplier: 1 });
    expect(notes).toEqual([]);
  });

  it("credits only confirmed chakra when the uploader gauge is absent", () => {
    const { resolve, notes } = fixture("MNK", 100, {
      casts: [cast(3547, 1000), cast(36945, 2000), cast(16476, 3000), cast(36945, 5000), cast(16476, 6000)],
      damage: [
        hit(36945, 2000, { hitType: 2 }), hit(36945, 2000, { hitType: 2, targetInstance: 2 }),
        hit(36945, 5000),
      ],
      statuses: [status(1182, "applybuff", 4500)],
    });
    expect(resolve(hit(16476, 3000), 780)).toEqual({ base: 860, multiplier: 1 });
    expect(notes).toEqual([]);
    expect(resolve(hit(16476, 6000), 780)).toEqual({ base: 860, multiplier: 1 });
    expect(notes).toEqual(["武僧六合星导脚的斗气记录不完整，按可确定的最低斗气计算"]);
  });

  it("credits the critical hit and later Brotherhood gain separately and refunds once after Six-sided Star", () => {
    const { resolve } = fixture("MNK", 100, {
      casts: [cast(3547, 1000), cast(36945, 2000), cast(16476, 4000), cast(16476, 9000)],
      damage: [
        hit(36945, 2000, { hitType: 2 }),
        hit(16476, 4000, { hitType: 2 }),
      ],
      statuses: [status(1182, "applybuff", 1500), status(1182, "removebuff", 7500)],
    });
    expect(resolve(hit(16476, 4000), 780)).toEqual({ base: 940, multiplier: 1 });
    expect(resolve(hit(16476, 9000), 780)).toEqual({ base: 860, multiplier: 1 });
  });

  it("loses a Deep Meditation gain if the gauge was full at the critical hit snapshot", () => {
    // Reproduces 9d6qpQDWwgCLYPy8 #5 packet 15840: the spender comes
    // between a critical Fire's Reply snapshot and its damage landing.
    const { resolve, notes } = fixture("MNK", 100, {
      casts: [cast(36942, 500), cast(36950, 1000), cast(3547, 1600), cast(16476, 3500)],
      damage: [hit(36950, 1000, { timestamp: 2400, hitType: 2 })],
    });
    expect(resolve(hit(16476, 3500), 780)).toEqual({ multiplier: 1 });
    expect(notes).toEqual([]);
  });

  it("preserves the full melee damage model after amounts disappear and foreign buffs are added", () => {
    const { timeline } = fixture("MNK", 100, {
      casts: [cast(74, 1000), cast(36945, 2000), cast(66, 3000), cast(36947, 4000)],
      damage: [
        hit(74, 1000, { amount: 9120, unmitigatedAmount: 9120 }),
        hit(36945, 2000, { hitType: 2, amount: 52179 }),
        hit(66, 3000, { bonusPercent: 14, amount: 50000 }),
        hit(36947, 4000, { bonusPercent: 11, amount: 812 }),
      ],
      statuses: [status(2513, "applybuff", 900), status(1181, "applybuff", 1500)],
    });
    const anchor = { critRate: 0.25, critMultiplier: 1.55, directRate: 0.3, detMultiplier: 1.1, autoDirectBonus: 0.1 };
    const original = buildRotationReplay(timeline, 100);
    const changed = buildRotationReplay({
      ...timeline,
      damage: timeline.damage.map(({ amount, unmitigatedAmount, ...event }) => event),
      statuses: [
        status(1185, "applybuff", 100, 2), status(786, "applybuff", 100, 2),
        status(1825, "applybuff", 100, 2), status(49, "applybuff", 100),
        ...timeline.statuses,
      ],
    }, 100);
    expect(original.diagnostics.damageEvents).toBe(4);
    expect(changed.diagnostics.totalPotency).toBe(original.diagnostics.totalPotency);
    for (const factors of [anchor, { ...anchor, critRate: 0.2, directRate: 0.45 }]) {
      expect(changed.expectedDamage(factors, anchor)).toBe(original.expectedDamage(factors, anchor));
    }
  });
});
