import { expect, test } from "vitest";
import {
  hasShellPotencyLevel, shellActionIdByKey, shellPotencyLevels, shellPotencySource, shellSkillPotency, shellSkillPotencyByKey,
} from "./shell-potencies.ts";

test("uses the Shell's level traits to resolve a synced spell", () => {
  expect(shellPotencySource).toEqual({
    revision: "573e6ac0343127d44d897b1b4dca453fb311da94", combatPatch: "7.5", clientVersion: "2026.11.03.0000.0000",
  });
  expect(shellPotencyLevels.map((level) => shellSkillPotency("PCT", level, 34650)?.base)).toEqual([310, 380, 420, 490]);
  expect(shellSkillPotency("PCT", 80, 34679)).toBeUndefined();
  expect(hasShellPotencyLevel(60)).toBe(false);
  expect(shellSkillPotency("PCT", 60, 34650)).toBeUndefined();
});

test.each([
  ["WAR", 7387, [400, 400, 400, 420]],
  ["SCH", 17870, [180, 200, 220, 220]],
  ["MNK", 25769, [undefined, undefined, 1400, 1500]],
  ["DRG", 75, [170, 230, 230, 230]],
  ["BRD", 25784, [undefined, undefined, 700, 700]],
] as const)("uses client base potency branches for %s action %d", (job, id, expected) => {
  expect(shellPotencyLevels.map((level) => shellSkillPotency(job, level, id)?.base)).toEqual(expected);
});

test("uses the client branches for synced Dragoon combo and positional potency", () => {
  expect(shellPotencyLevels.map((level) => shellSkillPotency("DRG", level, 87)?.combo)).toEqual([210, 250, 250, 250]);
  expect(shellSkillPotency("DRG", 80, 25772)).toBeUndefined();
  expect(shellSkillPotency("DRG", 90, 25772)).toMatchObject({ base: 100, positional: 140, combo: 260, comboPositional: 300 });
  expect(shellSkillPotency("DRG", 100, 25772)).toMatchObject({ base: 140, positional: 180, combo: 300, comboPositional: 340 });
});

test.each([
  ["SAM", 36968, 100, 1100],
  ["BRD", 16495, 76, 200],
  ["MCH", 16499, 72, 50],
  ["MCH", 36981, 96, 660],
  ["PCT", 34677, 96, 1100],
] as const)("respects the client unlock level for %s action %d", (job, id, unlockLevel, base) => {
  for (const level of shellPotencyLevels.filter((level) => level < unlockLevel)) {
    expect(shellSkillPotency(job, level, id)).toBeUndefined();
  }
  const first = shellPotencyLevels.find((level) => level >= unlockLevel)!;
  expect(shellSkillPotency(job, first, id)).toMatchObject({ unlockLevel, base });
});

test.each([
  [16003, [360, 360, 360, 360]],
  [16191, [540, 540, 540, 540]],
  [16192, [800, 800, 800, 850]],
  [16004, [350, 350, 350, 350]],
  [16193, [540, 540, 540, 540]],
  [16194, [720, 720, 720, 720]],
  [16195, [900, 900, 900, 900]],
  [16196, [1200, 1200, 1200, 1300]],
] as const)("retains Dancer finish %d for the matching number of successful steps", (id, expected) => {
  const skills = shellPotencyLevels.map((level) => shellSkillPotency("DNC", level, id));
  expect(skills.map((skill) => skill?.base)).toEqual(expected);
  expect(skills.map((skill) => skill?.falloff)).toEqual([0.6, 0.6, 0.6, 0.6]);
});

test("uses the client secondary-target reduction on the damaging Pictomancer actions", () => {
  expect(shellSkillPotency("PCT", 90, 34663)).toMatchObject({ base: 830, falloff: 0.65 });
  expect(shellSkillPotency("PCT", 100, 34663)).toMatchObject({ base: 940, falloff: 0.65 });
  expect(shellSkillPotency("PCT", 100, 34677)?.falloff).toBe(0.7);
  expect(shellSkillPotency("PCT", 100, 35347)?.falloff).toBeUndefined();
  expect(shellSkillPotency("DNC", 100, 15998)?.falloff).toBeUndefined();
});

test("retains synced combo, positional and fury potencies from the skill declarations", () => {
  expect(shellSkillPotency("SAM", 70, 7481)).toMatchObject({
    base: 100, combo: 310, positional: 150, comboPositional: 360,
    comboResource: "GEKKO_READY", comboResourceValue: 1, position: "rear",
  });
  expect(shellSkillPotency("MNK", 90, 56)).toMatchObject({
    base: 270, positional: 330, position: "flank", resourceName: "COEURLS_FURY",
    resourcePotency: 420, resourcePositional: 480,
  });
  expect(shellSkillPotency("MNK", 100, 36947)).toMatchObject({ base: 310, positional: 370, resourcePotency: 460 });
});

test("keeps action aliases and same-name skills scoped, with real projectile autos and pet IDs", () => {
  expect(shellSkillPotency("BRD", 70, 106)).toMatchObject({ key: "QUICK_NOCK", base: 110, falloff: 0 });
  expect(shellSkillPotencyByKey("BRD", 70, "WIDE_VOLLEY")).toMatchObject({ actionId: 36974, unlockLevel: 25 });
  expect(shellSkillPotency("BRD", 70, 111)).toBeUndefined();
  expect(shellSkillPotency("BRD", 70, 8)).toMatchObject({ key: "ATTACK", base: 80, kind: "auto" });
  expect(shellActionIdByKey("MCH", "ARM_PUNCH")).toBe(16504);
  expect(shellSkillPotency("SMN", 90, 11428)).toBeUndefined();
  expect(shellSkillPotency("SMN", 90, 25836)).toMatchObject({ key: "MOUNTAIN_BUSTER", base: 150 });
  expect(shellSkillPotency("RDM", 100, 45961)?.base).toBe(shellSkillPotencyByKey("RDM", 100, "ENCHANTED_ZWERCHHAU")?.base);
  expect(shellSkillPotencyByKey("RDM", 100, "ENCHANTED_ZWERCHHAU")?.actionId).toBe(7528);
});

test("exposes a battle-state-dependent base without substituting zero", () => {
  expect(shellSkillPotency("BRD", 90, 16496)).toMatchObject({ key: "APEX_ARROW", dynamic: true });
  expect(shellSkillPotency("BRD", 90, 16496)?.base).toBeUndefined();
});
