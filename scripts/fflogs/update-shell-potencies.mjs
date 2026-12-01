import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { clientVersion, createClientCorrections } from "./shell-catalog/client-corrections.mjs";
import { loadShell } from "./shell-catalog/load-shell.mjs";

const revision = "573e6ac0343127d44d897b1b4dca453fb311da94";
const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({
  options: {
    source: { type: "string", default: resolve(root, ".tmp/fflogs/xivintheshell") },
    check: { type: "boolean" },
  },
});
const repository = resolve(values.source);
const git = (...args) => execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim();
if (git("rev-parse", "HEAD") !== revision || git("status", "--porcelain", "--untracked-files=no")) {
  throw new Error(`请将 XIV in the Shell 检出为未修改的 ${revision}。`);
}

const registrations = new Map();
function register(jobs, key, unlockLevel, params, kind) {
  for (const job of Array.isArray(jobs) ? jobs : [jobs]) {
    if (!registrations.has(job)) registrations.set(job, new Map());
    const skills = registrations.get(job);
    // Match Skills.setSkill. DNC's final technical finish definition
    // intentionally replaces its earlier registration.
    skills.set(key, { key, unlockLevel, params, kind });
  }
}

const {
  ACTIONS, TRAITS, LevelSync, CURRENT_GAME_COMBAT_PATCH: combatPatch, GameState,
  getBasePotency, hasUnlockedTrait, actionsByJob, captures, sourceSkillAliases: aliases,
} = await loadShell(resolve(repository, "src"));
for (const registration of captures) register(...registration);
const levels = Object.values(LevelSync).filter(Number.isSafeInteger).sort((a, b) => a - b);
if (levels.join("/") !== "70/80/90/100") throw new Error("XIV in the Shell 的同步等级变更，需要核对支持口径。");
const client = createClientCorrections();
const dynamicState = new Error("威力取决于战斗状态");
function stateless(job, level) {
  const only = (fields) => new Proxy(fields, {
    get(target, key) {
      if (!Object.hasOwn(target, key)) throw dynamicState;
      return target[key];
    },
  });
  return only({ job, config: only({ level }), hasTraitUnlocked: (trait) => {
    if (!Object.hasOwn(TRAITS, trait)) throw new Error(`XIV in the Shell 特性 ${trait} 未知。`);
    return hasUnlockedTrait(trait, level);
  } });
}

function potency(state, property, identity) {
  if (property === undefined) return undefined;
  if (Array.isArray(property) && !property.some(([trait]) => state.hasTraitUnlocked(trait))) {
    throw new Error(`${identity} 在同步等级 ${state.config.level} 缺少威力。`);
  }
  try {
    const value = getBasePotency(state, property);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${identity} 的威力无效。`);
    return value;
  } catch (error) {
    if (error === dynamicState) return undefined;
    throw error;
  }
}

function serializeSkill(job, level, registration, id) {
  const { key, unlockLevel, params, kind } = registration;
  const identity = `${job} ${key} (${id})`;
  const state = stateless(job, level);
  const positionals = params.cataloguePositional ?? params.positional;
  const base = potency(state, params.potency ?? 0, identity);
  const combo = potency(state, params.combo?.potency, identity);
  const positional = potency(state, positionals?.potency, identity);
  const comboPositional = potency(state, positionals?.comboPotency, identity);
  const resourcePotency = potency(state, params.ball?.potency, identity);
  const resourcePositional = potency(state, positionals?.ballPotency, identity);
  if (params.falloff !== undefined && !(params.falloff >= 0 && params.falloff <= 1) ||
      positionals !== undefined && !["flank", "rear"].includes(positionals.location) ||
      params.combo !== undefined && (typeof params.combo.resource !== "string" || !Number.isInteger(params.combo.resourceValue))) {
    throw new Error(`${identity} 的衰减、连击或身位规则无效。`);
  }
  return {
    key, unlockLevel, kind,
    variant: client.correctPotency(job, id, level, {
      base, combo, positional, comboPositional, resourcePotency, resourcePositional,
      ...(base === undefined && { dynamic: true }),
    }),
    comboResource: params.combo?.resource, comboResourceValue: params.combo?.resourceValue,
    resourceName: params.ball?.rsc,
    position: positionals?.location, falloff: params.falloff, aspect: params.aspect,
    applicationDelay: params.applicationDelay,
    ...(params.jobPotencyModifiers && { hasStateModifiers: true }),
  };
}

const jobs = Object.keys(actionsByJob);
if (jobs.length !== 21) throw new Error(`需要 21 个常规职业，XIV in the Shell 提供了 ${jobs.length}。`);
const catalogue = {};
const idsByJob = {};
for (const job of jobs) {
  const jobActions = actionsByJob[job];
  const registered = registrations.get(job);
  if (!jobActions || !registered?.size) throw new Error(`XIV in the Shell 未提供 ${job} 的技能。`);
  const actions = new Map();
  const correctedIds = new Map();
  const correctedRegistrations = new Map();
  function add(id, skill) {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error(`${job} 技能 ${skill.key} 的 ID 无效。`);
    const previous = actions.get(id);
    if (previous && previous.key !== skill.key) throw new Error(`${job} 的技能 ID ${id} 存在冲突。`);
    actions.set(id, skill);
  }
  for (const skill of registered.values()) {
    if (!Number.isSafeInteger(skill.unlockLevel) || skill.unlockLevel < 1) {
      throw new Error(`${job} 技能 ${skill.key} 缺少解锁等级。`);
    }
    const declaredId = (jobActions[skill.key] ?? ACTIONS[skill.key])?.id;
    const { id, registration } = client.correctAction(job, declaredId, skill);
    if (id !== undefined) add(id, registration);
    if (id !== declaredId) correctedIds.set(skill.key, id);
    if (registration !== skill) correctedRegistrations.set(skill.key, registration);
  }
  for (const [id, key] of aliases) {
    // This map also contains exceptions for names used by several jobs. Prefer
    // that job's own ID in those cases, and only include genuine extra aliases.
    const overlapping = ACTIONS[key]?.id === id || jobs.some((other) => actionsByJob[other][key]?.id === id);
    if (!overlapping && registered.has(key)) add(id, correctedRegistrations.get(key) ?? registered.get(key));
  }
  const auto = { key: "ATTACK", unlockLevel: 1, kind: "auto", params: {
    potency: GameState.prototype.jobSpecificAutoBasePotency.call({ job }),
  } };
  // In 7.5, FF Logs sends the ranged auto as the Shot Action row (8).
  const autoId = job === "BRD" || job === "MCH" ? 8 : 7;
  add(autoId, auto);
  catalogue[job] = {};
  idsByJob[job] = Object.fromEntries(Object.entries(jobActions).flatMap(([key, action]) =>
    action.id === undefined ? [] : [[key, correctedIds.get(key) ?? action.id]]));
  for (const [id, skill] of [...actions.entries()].sort(([a], [b]) => a - b)) {
    const activeLevels = levels.filter((level) => level >= skill.unlockLevel);
    const first = activeLevels[0];
    if (first === undefined) throw new Error(`${job} 技能 ${skill.key} 超出支持等级。`);
    const { variant: firstVariant, ...metadata } = serializeSkill(job, first, skill, id);
    const variants = { [first]: firstVariant };
    let previous = JSON.stringify(firstVariant);
    for (const level of activeLevels.slice(1)) {
      const { variant } = serializeSkill(job, level, skill, id);
      const encoded = JSON.stringify(variant);
      if (encoded !== previous) variants[level] = variant;
      previous = encoded;
    }
    catalogue[job][id] = { ...metadata, variants };
  }
}
client.assertComplete();

const render = () => [
  "{",
  `  "revision": ${JSON.stringify(revision)},`,
  `  "combatPatch": ${JSON.stringify(combatPatch)},`,
  `  "clientVersion": ${JSON.stringify(clientVersion)},`,
  `  "levels": ${JSON.stringify(levels)},`,
  '  "idsByJob": {',
  Object.entries(idsByJob).map(([job, actions]) => `    "${job}": ${JSON.stringify(actions)}`).join(",\n"),
  "  },",
  '  "jobs": {',
  Object.entries(catalogue).map(([job, skills]) => [
    `    "${job}": {`,
    Object.entries(skills).map(([id, byLevel]) => `      "${id}": ${JSON.stringify(byLevel)}`).join(",\n"),
    "    }",
  ].join("\n")).join(",\n"),
  "  }",
  "}",
  "",
].join("\n");
const output = new URL("../../src/fflogs/shell-potencies.generated.json", import.meta.url);
const licensePath = new URL("../../src/fflogs/shell-potencies-LICENSE.txt", import.meta.url);
const rendered = render();
const license = await readFile(resolve(repository, "LICENSE"), "utf8");
if (values.check) {
  if (await readFile(output, "utf8") !== rendered || await readFile(licensePath, "utf8") !== license) {
    throw new Error("XIV in the Shell 威力目录或许可与当前生成结果不一致。");
  }
} else {
  await writeFile(output, rendered);
  await writeFile(licensePath, license);
}
const actions = Object.values(catalogue).flatMap((skills) => Object.values(skills));
const dynamic = Object.entries(catalogue).flatMap(([job, skills]) => Object.entries(skills).flatMap(([id, skill]) => {
  const active = levels.filter((level) =>
    Object.entries(skill.variants).findLast(([candidate]) => Number(candidate) <= level)?.[1].dynamic);
  return active.length ? [`${job} ${skill.key} (${id}) 等级 ${active.join("/")}`] : [];
}));
console.log(`XIV in the Shell ${revision} · ${combatPatch} · ${jobs.length} 职业 · ${actions.length} 项技能 · ${dynamic.length} 项动态威力。`);
for (const entry of dynamic) console.log(entry);
