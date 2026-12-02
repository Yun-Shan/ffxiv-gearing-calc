import { describe, expect, it } from "vitest";
import type { JobId } from "../domain/types.ts";
import { createCasterAutoPotency } from "./caster-auto.ts";
import type { TimelinePotencyContext } from "./potency-context.ts";
import type { FflogsActor, FflogsCombatantInfo } from "./report.ts";

function fixture(
  jobId: "SCH" | "PCT", level: number, encounterId: number, combatantInfo?: FflogsCombatantInfo,
  party: readonly (JobId | "LimitBreak" | undefined)[] = [],
) {
  const notes: string[] = [];
  const actor = { jobId, id: 1, type: "Player", name: "A" };
  const partyActors: FflogsActor[] = party.map((other, index) => ({
    id: index + 2, type: "Player", name: String(index + 2),
    ...(other === "LimitBreak" ? { subType: other } : { jobId: other }),
  }));
  const context: TimelinePotencyContext = {
    timeline: {
      actor, combatantInfo, reportCode: "test", reportStartTime: 0,
      fight: {
        id: 1, name: "Test", encounterId, startTime: 0, endTime: 30_000, combatStartTime: 0,
        friendlyPlayerIds: [actor.id, ...partyActors.map(({ id }) => id)], enemyActorIds: [404],
      },
      actors: [actor, ...partyActors], abilities: [], ownedActorIds: [], partyCombatantInfo: [],
      casts: [], damage: [], statuses: [], deaths: [], targetability: [],
    },
    level, note: (message) => notes.push(message),
    ownStatus: () => 0, statusAt: () => 0, castFor: () => undefined,
  };
  return { potency: createCasterAutoPotency(context), notes };
}

describe("physical auto attacks on the SCH and PCT magic potency scale", () => {
  it("uses the synced SCH caster panel and the verified i345 codex weapon values", () => {
    const { potency, notes } = fixture("SCH", 70, 1073, {
      level: 70, strength: 277, mind: 1317, determination: 983, skillSpeed: 364, auras: [],
    }, ["WAR", "VPR", "MCH", "SMN"]);
    expect(notes).toEqual([]);
    // STR 264 and MND 1255 without the five-role bonus. Physical 103 base
    // damage / 882 base damage at 100 magic potency.
    expect(potency()).toBeCloseTo(100 * 103 / 882, 12);
    expect(potency()).toBeCloseTo(100 * 103 / 882, 12);
    expect(notes).toEqual(["法系自动攻击按副本同步后的参考主手换算。"]);
  });

  it("reproduces the physical damage floor on PCT at level 100", () => {
    const { potency } = fixture("PCT", 100, 1079, {
      level: 100, strength: 231, intelligence: 5167, determination: 2221, skillSpeed: 420, auras: [],
    }, ["SCH", "WAR", "NIN", "DNC"]);
    expect(potency()).toBeCloseTo(100 / 6970, 12);
    expect(potency()).toBeGreaterThan(0);
  });

  it("uses the same neutral loadout for missing and wrong-level panels", () => {
    const missing = fixture("PCT", 70, 1073);
    const wrongLevel = fixture("PCT", 70, 1073, { level: 100, strength: 234, intelligence: 6800, auras: [] });
    expect(wrongLevel.potency()).toEqual(missing.potency());
    expect(missing.potency()).toBeGreaterThan(3);
    expect(missing.potency()).toBeLessThan(5);
    expect(missing.notes).toContain("法系自动攻击缺少完整同步面板，缺失属性采用该等级及副本的无小队加成基准。");
  });

  it("normalizes solo, four-role and five-role panels to the same damage scale", () => {
    const stats = { level: 70, determination: 983, skillSpeed: 364, auras: [] };
    const solo = fixture("SCH", 70, 1073, { ...stats, strength: 264, mind: 1255 });
    const fourRoles = fixture("SCH", 70, 1073, { ...stats, strength: 274, mind: 1305 },
      ["SCH", "GNB", "WAR", "NIN", "SAM", "PCT", "RDM"]);
    const fiveRoles = fixture("SCH", 70, 1073, { ...stats, strength: 277, mind: 1317 },
      ["WHM", "GNB", "WAR", "NIN", "VPR", "BRD", "PCT", "LimitBreak", "LimitBreak"]);
    expect(fourRoles.potency()).toBe(solo.potency());
    expect(fiveRoles.potency()).toBe(solo.potency());
    expect(fiveRoles.notes).toEqual(["法系自动攻击按副本同步后的参考主手换算。"]);
  });

  it("uses integer preimages to distinguish an otherwise unknown party role", () => {
    const stats = { level: 70, determination: 983, skillSpeed: 364, auras: [] };
    const unbuffed = fixture("SCH", 70, 1073, { ...stats, strength: 269, mind: 1287 });
    // MND 1312 cannot be observed after a 1% bonus. It can after a 2% bonus.
    const twoRoles = fixture("SCH", 70, 1073, { ...stats, strength: 274, mind: 1312 }, [undefined]);
    expect(twoRoles.potency()).toBe(unbuffed.potency());
    expect(twoRoles.notes).toEqual(["法系自动攻击按副本同步后的参考主手换算。"]);
  });

  it("uses the unbuffed duty reference for ambiguous or incompatible attack panels", () => {
    const stats = { level: 70, determination: 983, skillSpeed: 364, auras: [] };
    const neutral = fixture("SCH", 70, 1073, stats);
    const ambiguous = fixture("SCH", 70, 1073, { ...stats, strength: 274, mind: 1305 }, [undefined]);
    const invalid = fixture("SCH", 70, 1073, { ...stats, strength: 272, mind: 1317 }, ["WAR", "MNK", "DNC", "RDM"]);
    const note = "同步面板的小队职能加成无法还原，法系自动攻击采用无小队加成的主属性基准。";
    expect(ambiguous.potency()).toEqual(neutral.potency());
    expect(invalid.potency()).toEqual(neutral.potency());
    expect(ambiguous.notes).toContain(note);
    expect(invalid.notes).toContain(note);
  });

  it("does not use tincture-inflated attack from a medicated panel", () => {
    const first = fixture("SCH", 100, 1085, {
      level: 100, strength: 417, mind: 6837, determination: 3012, skillSpeed: 420, auras: [],
    }, ["WAR", "NIN", "BRD", "PCT"]);
    const medicated = {
      level: 100, strength: 417, determination: 3012, skillSpeed: 420, auras: [{ abilityId: 1_000_049 }],
    };
    const second = fixture("SCH", 100, 1085, { ...medicated, mind: 7382 });
    const third = fixture("SCH", 100, 1085, { ...medicated, mind: 9999 });
    expect(second.potency()).toEqual(third.potency());
    expect(second.potency() / first.potency()).toBeGreaterThan(0.9);
    expect(second.potency() / first.potency()).toBeLessThan(1.1);
    expect(second.notes.some((note) => note.includes("爆发药"))).toBe(true);
  });
});
