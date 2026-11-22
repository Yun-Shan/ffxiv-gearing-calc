import type { prepareExactMipModel } from "./model-preparation.ts";
import type { FactorClass, FactorGroup } from "./types.ts";

type Prepared = Pick<NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>, "groups" | "model" | "weaponAttribute">;

/** When physical weapon damage is constant, its relative factor is determined by the chosen main class. */
export function fixedWeaponPriceGroups(
  { groups, model, weaponAttribute }: Prepared, checkActive: () => void,
): FactorGroup[] | undefined {
  const main = groups.find(group => group.name === "main");
  if (main?.classes[0]?.auxiliary === undefined) return;
  const fixed = model.finalMinimums[weaponAttribute]!;
  if (!Number.isSafeInteger(fixed) || fixed < 0 || fixed !== model.finalMaximums[weaponAttribute]) return;
  const weapon = groups.find(group => group.name === "weapon");
  const relation = model.rows.find(row => row.name === "weapon_total_sum");
  if (!weapon || relation?.sense !== "=" || relation.rhs !== 0 || relation.terms.get("weapon_relative") !== 1 ||
      relation.terms.get(model.finalVariables[weaponAttribute]!) !== -1) return;

  const weaponScores = new Map<number, number>();
  for (const [index, entry] of weapon.classes.entries()) {
    if ((index & 511) === 0) checkActive();
    if (entry.min !== entry.max || !Number.isSafeInteger(entry.min) || !Number.isSafeInteger(entry.q) ||
        entry.auxiliary !== undefined || weaponScores.has(entry.min)) return;
    weaponScores.set(entry.min, entry.q);
  }
  let terms = 2;
  const classes: FactorClass[] = [];
  for (const [index, entry] of main.classes.entries()) {
    if ((index & 511) === 0) checkActive();
    const addition = entry.auxiliary;
    if (addition === undefined || !Number.isSafeInteger(addition) || !Number.isSafeInteger(entry.q) ||
        (relation.terms.get(entry.variable) ?? 0) !== -addition) return;
    if (addition !== 0) terms++;
    const coordinate = fixed + addition;
    const weaponQ = weaponScores.get(coordinate);
    if (!Number.isSafeInteger(coordinate) || weaponQ === undefined || !Number.isSafeInteger(entry.q + weaponQ)) return;
    // Add the two scores after their original, independent rounding operations.
    classes.push({ ...entry, auxiliary: undefined, q: entry.q + weaponQ });
  }
  if (relation.terms.size !== terms) return;
  return groups.map(group => {
    if (group === main) return { ...main, classes };
    if (group !== weapon) return group;
    return { ...weapon, classes: [{ min: fixed, max: fixed, q: 0, value: 1, variable: "fixed_weapon_price" }] };
  });
}
