import { describe, expect, it } from "vitest";
import type { TimelinePotencyContext } from "../potency-context.ts";
import type { FflogsCast, FflogsDamage, FflogsStatus, FflogsTimeline } from "../report.ts";
import { shellSkillPotency } from "../shell-potencies.ts";
import { buildStatusIndex } from "../status-windows.ts";
import { UnreplayableReportError } from "../unreplayable-report.ts";
import { castForHit, damageSnapshot } from "./ranged-events.ts";
import { createRangedPotency } from "./ranged.ts";

const cast = (abilityId: number, timestamp: number, packetId = timestamp): FflogsCast => ({
  abilityId, timestamp, completedAt: timestamp, packetId, sourceId: 1,
});
const hit = (abilityId: number, timestamp: number, overrides: Partial<FflogsDamage> = {}): FflogsDamage => ({
  abilityId, timestamp, sourceId: 1, targetId: 4, hitType: 1,
  directHit: false, tick: false, simulated: false, ...overrides,
});
const state = (abilityId: number, timestamp: number, targetId = 1, overrides: Partial<FflogsStatus> = {}): FflogsStatus => ({
  abilityId, timestamp, sourceId: 1, targetId, type: "applybuff", ...overrides,
});

function fixture(jobId: "BRD" | "MCH" | "DNC", level: number, fields: Partial<FflogsTimeline> = {}) {
  const actor = { id: 1, type: "Player", name: "Selected", jobId };
  const timeline: FflogsTimeline = {
    reportCode: "local-test-fixture", reportStartTime: 0,
    fight: { id: 2, name: "Fixture", encounterId: 1001, startTime: 0, endTime: 100_000, combatStartTime: 0,
      friendlyPlayerIds: [1, 2], enemyActorIds: [4, 5] },
    actor, actors: [actor, { id: 3, type: "Pet", name: "Automaton Queen", petOwner: 1, gameId: 10490 }],
    ownedActorIds: [1, 3], abilities: [], partyCombatantInfo: [],
    casts: [], statuses: [], damage: [], deaths: [], targetability: [], ...fields,
  };
  const warnings: string[] = [];
  const active = buildStatusIndex(timeline);
  const context: TimelinePotencyContext = {
    timeline, level, note: (message) => { warnings.push(message); },
    castFor: (event) => castForHit(timeline.casts, event),
    ownStatus: (id, event, targetId = 1) =>
      active(id, targetId, event.targetInstance, damageSnapshot(event), true, 1)?.stacks ?? 0,
    statusAt: (id, targetId, point, instance) => active(id, targetId, instance, point, true, 1)?.stacks ?? 0,
  };
  const adjust = createRangedPotency(context);
  return { warnings, apply(event: FflogsDamage) {
    const skill = shellSkillPotency(jobId, level, event.abilityId);
    return adjust(event, skill, skill?.base);
  } };
}

describe("Bard timeline potency", () => {
  it("reads the resource before the consuming action's same-time reset", () => {
    const song = cast(3559, 1000);
    const pitch = cast(7404, 8500);
    const apex = cast(16496, 12_000);
    const program = fixture("BRD", 100, { casts: [song, pitch, apex], gaugeUpdates: [
      { timestamp: 8000, order: 1, data1: 23, data2: 0x28030b99, data3: 0x4f00, data4: 0 },
      { timestamp: 8500, order: 2, data1: 23, data2: 0x28000821, data3: 0x4f00, data4: 0 },
      { timestamp: 11_000, order: 3, data1: 23, data2: 0x64010b99, data3: 0x4f00, data4: 0 },
      { timestamp: 12_000, order: 4, data1: 23, data2: 0x00, data3: 0x4f00, data4: 0 },
    ] });
    expect(program.apply(hit(pitch.abilityId, 9300, { packetId: pitch.packetId }))).toEqual({ base: 360, multiplier: 1 });
    expect(program.apply(hit(apex.abilityId, 13_000, { packetId: apex.packetId }))).toEqual({ base: 700, multiplier: 1 });
    expect(program.warnings).toHaveLength(0);
  });

  it("conditions Pitch Perfect on a usable stack and leaves the observed hit amount out of the estimate", () => {
    const pitch = cast(7404, 7200);
    const wide = cast(36974, 11_000);
    const program = fixture("BRD", 70, { casts: [cast(3559, 1000), pitch, wide], statuses: [
      state(125, 500, 1, { sourceId: 2 }),
      state(128, 10_000),
      state(2217, 11_000, 1, { sourceId: 2 }),
    ] });
    const pitchHit = hit(7404, 8000, { packetId: pitch.packetId, amount: 1 });
    // Two independent 80% ticks have conditional expected potency 180.
    expect(program.apply(pitchHit)?.base).toBeCloseTo(180);
    expect(program.apply({ ...pitchHit, amount: 1_000_000 })?.base).toBeCloseTo(180);
    expect(program.apply(hit(36974, 12_000, { packetId: wide.packetId }))).toEqual({ base: 220, multiplier: 1 });
    expect(program.warnings.some((message) => message.includes("诗心"))).toBe(true);
  });

  it("weights Radiant Finale from distinct own songs and weights DoTs at application", () => {
    const encore = cast(36977, 50_500);
    const program = fixture("BRD", 100, {
      casts: [cast(3559, 1000), cast(114, 15_000), cast(116, 35_000), cast(25785, 50_000), encore],
      statuses: [state(125, 30_000, 1, { duration: 20_000 }), state(2964, 50_300, 1)],
    });
    expect(program.apply(hit(36977, 52_000, { packetId: encore.packetId })))
      .toEqual({ base: 1100, multiplier: 1.06 });
    expect(program.apply(hit(1_001_200, 52_000, { tick: true, snapshotTime: 48_000 })))
      .toEqual({ base: 20, multiplier: 1.15, speedScaled: true });
  });
});

describe("Machinist timeline potency", () => {
  it("uses the recorded Wildfire stack count and the level 78 trait", () => {
    const statuses = [
      state(1_000_861, 1200, 4, { type: "applydebuff" }),
      state(1_000_861, 9000, 4, { type: "applydebuffstack", stack: 5 }),
      state(1_000_861, 9500, 4, { type: "applydebuffstack", stack: 6, sourceId: 2 }),
    ];
    const event = hit(1_000_861, 11_200, { tick: true, expectedAmount: 1 });
    expect(fixture("MCH", 70, { statuses }).apply(event)).toEqual({ base: 500, speedScaled: false });
    expect(fixture("MCH", 80, { statuses }).apply(event)).toEqual({ base: 1200, speedScaled: false });
  });

  it("uses same-target landed weaponskill packets when the Wildfire stack is absent", () => {
    const field = { damage: [
      hit(36978, 1100, { packetId: 10, amount: 1 }),
      hit(36978, 1200, { packetId: 10, amount: 99 }),
      hit(16498, 2300, { targetId: 5 }),
      hit(7411, 3300, { hitType: 10 }),
      hit(7413, 5300),
      hit(7411, 8800),
    ], statuses: [state(861, 1000, 4, { type: "applydebuff" })], casts: [cast(16766, 8000)] };
    expect(fixture("MCH", 70, field).apply(hit(1_000_861, 10_000, { tick: true }))?.base).toBe(200);
  });

  it("scales robot actions from Battery Gauge and ignores repeated targets of a battery-generating tool", () => {
    const fields = {
      casts: [cast(16500, 1000), cast(25788, 2000), cast(7413, 3000), cast(16501, 5000)],
      damage: [hit(16500, 1340, { packetId: 1000 }), hit(25788, 2400, { packetId: 2000 }),
        hit(25788, 2600, { targetId: 5, packetId: 2000 }),
        hit(7413, 5200, { packetId: 3000, snapshotTime: 3000, bonusPercent: 61 }),
        hit(16504, 10_500, { sourceId: 3, sourceInstance: 2 })],
    };
    expect(fixture("MCH", 100, fields).apply(hit(17206, 9000, { sourceId: 3, sourceInstance: 2 })))
      .toEqual({ base: 213, speedScaled: false });
  });

  it("credits a successful cast confirmation before a disappearing target can cancel the landing", () => {
    const cleanShot = cast(7413, 3000);
    const immune = cast(16500, 3500);
    const { apply, warnings } = fixture("MCH", 100, {
      casts: [cast(16500, 1000), cast(25788, 2000), cleanShot, immune, cast(16501, 5000)],
      damage: [hit(16500, 1340, { packetId: 1000 }), hit(25788, 2400, { packetId: 2000 })],
      damageConfirmations: [
        { ...cleanShot, targetId: 4, hitType: 1, bonusPercent: 61, unpaired: true },
        { ...immune, targetId: 4, hitType: 10, unpaired: true },
      ],
    });
    expect(apply(hit(17206, 9000, { sourceId: 3, sourceInstance: 2 }))?.base).toBe(213);
    expect(warnings).toHaveLength(0);
  });

  it("adds Overheated potency only to single-target weaponskills", () => {
    const program = fixture("MCH", 100, { statuses: [state(2688, 1000)] });
    expect(program.apply(hit(36978, 2000))?.base).toBe(260);
    expect(program.apply(hit(16497, 2000))).toBeUndefined();
    expect(program.apply(hit(1_001_205, 2000, { tick: true }))).toEqual({ base: 120, falloff: 0, speedScaled: true });
  });

  it("reports an unsupported auto attack only for the selected player's own Queen", () => {
    const program = fixture("MCH", 90);
    expect(() => program.apply(hit(870, 5000, { sourceId: 3 }))).toThrow(UnreplayableReportError);
    expect(program.apply(hit(870, 5000, { sourceId: 5 }))).toBeUndefined();
  });
});

describe("Dancer timeline potency", () => {
  it("takes each step count from the actual finishing action and ignores another dancer's buff", () => {
    const program = fixture("DNC", 90, { statuses: [
      state(1821, 1000, 1, { extraAbilityId: 16191 }),
      state(1821, 1250, 1, { extraAbilityId: 16192, sourceId: 2 }),
      state(1822, 2000, 1, { extraAbilityId: 33217 }),
      state(1821, 4500, 1, { extraAbilityId: 16192, type: "refreshbuff" }),
    ] });
    expect(program.apply(hit(7, 1500))?.multiplier).toBeCloseTo(1.02);
    expect(program.apply(hit(25792, 3000))?.multiplier).toBeCloseTo(1.02 * 1.03);
    expect(program.apply(hit(25792, 4700))?.multiplier).toBeCloseTo(1.05 * 1.03);
  });
});
