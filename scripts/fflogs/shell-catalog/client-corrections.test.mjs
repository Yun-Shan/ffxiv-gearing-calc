import assert from "node:assert/strict";
import test from "node:test";
import { createClientCorrections } from "./client-corrections.mjs";

test("refuses drift in an upstream identity, availability or potency value", () => {
  const client = createClientCorrections();
  const registration = { key: "EXCAVATOR", unlockLevel: 90, params: {} };
  assert.throws(() => client.correctAction("MCH", 123, registration), /MCH\/EXCAVATOR.*36981.*123/);
  assert.throws(() => client.correctAction("MCH", 36981, { ...registration, unlockLevel: 95 }), /MCH\/EXCAVATOR.*90.*95/);
  assert.equal(client.correctAction("MCH", 36981, registration).registration.unlockLevel, 96);
  assert.throws(() => client.correctPotency("DRG", 87, 70, { combo: 200 }), /DRG\/87\/70.*220.*200/);
  assert.deepEqual(client.correctPotency("DRG", 87, 70, { combo: 220 }), { combo: 210 });
  assert.throws(() => client.assertComplete(), /未匹配上游技能或同步档位/);
});
