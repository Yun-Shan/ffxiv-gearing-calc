import type { ModelRow } from "../core/model-types.ts";
import type { GcdSpeedRange } from "../search-types.ts";
import type { buildLinearAttributeModel } from "./attribute-model.ts";
import type { ExactMipOptions } from "./types.ts";

type Model = Pick<NonNullable<ReturnType<typeof buildLinearAttributeModel>>, "finalVariables" |
  "gcdChoiceRanges" | "gcdChoiceVariables" | "ranges" | "rows">;
type Options = Pick<ExactMipOptions, "attributeIds" | "constraints" | "speedAttributeId">;

function matchesRow(
  row: ModelRow | undefined, sense: ModelRow["sense"], rhs: number, terms: readonly (readonly [string, number])[],
): boolean {
  return row?.sense === sense && row.rhs === rhs && row.terms.size === terms.length &&
    terms.every(([variable, coefficient]) => row.terms.get(variable) === coefficient);
}

/** The disjoint union of final integer speeds allowed by the original model. */
export function variableGcdSpeedRanges(
  options: Options, model: Model, speedAttribute: number, checkActive: () => void,
): GcdSpeedRange[] | undefined {
  checkActive();
  const { gcdChoiceRanges: ranges, gcdChoiceVariables: variables, rows } = model;
  const constraints = options.constraints;
  const choices = constraints?.gcdChoices;
  const speedId = options.attributeIds[speedAttribute];
  const speedVariable = model.finalVariables[speedAttribute];
  if (speedId === undefined || speedVariable === undefined ||
    (options.speedAttributeId !== undefined && options.speedAttributeId !== speedId) ||
    ranges.length !== variables.length || (choices === undefined ? ranges.length !== 0
      : ranges.length === 0 || ranges.length > choices.length || choices.some(gcd => !Number.isFinite(gcd) || gcd <= 0))) return;

  const ordinary = model.ranges.get(speedAttribute);
  const lower = ordinary?.min === undefined ? undefined : Math.ceil(ordinary.min);
  const upper = ordinary?.max === undefined ? undefined : Math.floor(ordinary.max);
  if ((lower === undefined ? constraints?.speedMin !== undefined : !Number.isSafeInteger(lower) ||
    !matchesRow(rows.find(row => row.name === `attribute_range_${speedAttribute}_min`), ">=", lower, [[speedVariable, 1]])) ||
    (upper === undefined ? constraints?.speedMax !== undefined : !Number.isSafeInteger(upper) ||
    !matchesRow(rows.find(row => row.name === `attribute_range_${speedAttribute}_max`), "<=", upper, [[speedVariable, 1]])) ||
    (constraints?.gcd !== undefined && (lower === undefined || upper === undefined))) return;

  const min = Math.max(0, lower ?? 0);
  const max = upper ?? Number.MAX_SAFE_INTEGER;
  if (choices === undefined) return min <= max ? [{ min, max }] : [];

  const lowerTerms: [string, number][] = [[speedVariable, 1]];
  const upperTerms: [string, number][] = [[speedVariable, 1]];
  const clipped: GcdSpeedRange[] = [];
  for (const [index, range] of ranges.entries()) {
    if ((index & 4095) === 0) checkActive();
    if (!Number.isSafeInteger(range.min) || !Number.isSafeInteger(range.max) || range.min < 0 || range.min > range.max) return;
    const variable = variables[index]!;
    if (range.min !== 0) lowerTerms.push([variable, -range.min]);
    if (range.max !== 0) upperTerms.push([variable, -range.max]);
    const first = Math.max(min, range.min);
    const last = Math.min(max, range.max);
    if (first <= last) clipped.push({ min: first, max: last });
  }
  if (!matchesRow(rows.find(row => row.name === "choose_gcd_choice"), "=", 1, variables.map(variable => [variable, 1])) ||
    !matchesRow(rows.find(row => row.name === "gcd_choice_speed_min"), ">=", 0, lowerTerms) ||
    !matchesRow(rows.find(row => row.name === "gcd_choice_speed_max"), "<=", 0, upperTerms)) return;

  const union: GcdSpeedRange[] = [];
  for (const range of clipped.sort((a, b) => a.min - b.min || a.max - b.max)) {
    const previous = union.at(-1);
    if (previous && range.min - 1 <= previous.max) previous.max = Math.max(previous.max, range.max);
    else union.push(range);
  }
  return union;
}

/** Distance to a nonempty, sorted, disjoint union for successive nondecreasing speeds. */
export function ascendingSpeedDistance(ranges: readonly GcdSpeedRange[]): (value: number) => number {
  let index = 0;
  return value => {
    while (index + 1 < ranges.length && value > ranges[index]!.max) index++;
    const { min, max } = ranges[index]!;
    const distance = Math.max(0, min - value, value - max);
    const previous = ranges[index - 1];
    return previous === undefined ? distance : Math.min(distance, value - previous.max);
  };
}
