import { readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { compileFunction } from "node:vm";
import { parse } from "@babel/parser";
import { rolldown } from "rolldown";

const jobs = [
  "PLD", "WAR", "DRK", "GNB", "WHM", "SCH", "AST", "SGE",
  "MNK", "DRG", "NIN", "SAM", "RPR", "VPR", "BRD", "MCH", "DNC",
  "BLM", "SMN", "RDM", "PCT",
];
const factories = { makeSpell: "spell", makeWeaponskill: "weaponskill", makeAbility: "ability" };

function instrumentSkillFactories(text) {
  const ast = parse(text, { sourceType: "module", plugins: ["typescript"] });
  const insertions = [];
  for (const statement of ast.program.body) {
    const fn = statement.type === "ExportNamedDeclaration" && statement.declaration;
    if (fn?.type === "FunctionDeclaration" && fn.id && Object.hasOwn(factories, fn.id.name)) {
      const kind = factories[fn.id.name];
      insertions.push([fn.body.start + 1, `\n  capture(jobs, name, unlockLevel, params, "${kind}");\n`]);
    }
  }
  if (insertions.length !== Object.keys(factories).length)
    throw new Error("XIV in the Shell 注册函数与导出插桩不一致。");
  for (const [position, addition] of insertions.sort(([a], [b]) => b - a)) {
    text = text.slice(0, position) + addition + text.slice(position);
  }
  // Skill registration happens in the modules that import this one. This
  // snapshot therefore preserves only the explicit aliases from Skills.ts.
  return 'import { capture } from "shell-catalog:record";\n' + text +
    "\nexport const sourceSkillAliases = [...skillIdMap];\n";
}

function retainMonkPositionals(text) {
  const property = "positional: undefined,";
  if (text.split(property).length !== 2)
    throw new Error("XIV in the Shell 武僧身位声明与导出插桩不一致。");
  // The generic simulator must still see 'undefined'. Its Monk modifier uses
  // two different positional potencies depending on the current Fury.
  return text.replace(property, "cataloguePositional: params.positional, " + property);
}

/** Execute the pinned skill declarations without starting the shell UI or simulator. */
export async function loadShell(src) {
  const entry = "shell-catalog:entry";
  const collector = "shell-catalog:record";
  const moduleId = (kind) => "\0" + kind;
  const jsImport = (path) => JSON.stringify(resolve(src, path).split(sep).join("/"));
  const entryCode = [
    `export { ACTIONS, TRAITS } from ${jsImport("Game/Data/index.ts")};`,
    `export { getBasePotency, sourceSkillAliases } from ${jsImport("Game/Skills.ts")};`,
    `export { LevelSync } from ${jsImport("Game/Common.ts")};`,
    `export { CURRENT_GAME_COMBAT_PATCH } from ${jsImport("Controller/Common.ts")};`,
    `export { GameState } from ${jsImport("Game/GameState.ts")};`,
    `export { hasUnlockedTrait } from ${jsImport("utilities.ts")};`,
    `export { captures } from "${collector}";`,
    ...jobs.flatMap((job) => [
      `import ${jsImport(`Game/Jobs/${job}.ts`)};`,
      `import { ${job}_ACTIONS } from ${jsImport(`Game/Data/Jobs/${job}.ts`)};`,
    ]),
    `export const actionsByJob = { ${jobs.map((job) => `${job}: ${job}_ACTIONS`).join(", ")} };`,
    `import ${jsImport("Game/Jobs/RoleActions.ts")};`,
  ].join("\n");
  const placeholder = `new Proxy(Object.create(null), {
    get(_, field) { throw new Error("不应在生成威力目录时调用 " + String(field)); },
  })`;
  const mocks = new Map([
    [entry, entryCode],
    [collector, `export const captures = [];
      export function capture(...args) { captures.push(args); }`],
    ["Localization", `export const localize = (parts) => parts.en;
      export const localizeResourceType = ${placeholder};
      export const localizeSkillName = ${placeholder};`],
    ["ColorTheme", "export const MarkerColor = new Proxy({}, { get: (_, key) => String(key) });"],
    ["StatusDisplay", `export const StatusPropsGenerator = ${placeholder};`],
    ["Skills", `export const SkillButtonViewInfo = ${placeholder};`],
    ["Controller", `export const controller = ${placeholder};`],
    ["Record", `export const ActionNode = ${placeholder}; export const skillNode = ${placeholder};`],
    ["seedrandom", 'export default function () { throw new Error("威力目录不执行战斗模拟"); }'],
    ...jobs.map((job) => [`Job:${job}`, `export const ${job}StatusPropsGenerator = ${placeholder};`]),
  ]);
  const bundle = await rolldown({
    input: entry,
    platform: "node",
    treeshake: false,
    plugins: [{
      name: "shell-potency-registration",
      resolveId(id, importer) {
        if (mocks.has(id)) return moduleId(id);
        if (!importer || !id.startsWith(".")) return;
        const path = relative(src, resolve(dirname(importer), id)).split(sep).join("/");
        if (path === "Controller/Controller") return moduleId("Controller");
        if (path === "Controller/Record") return moduleId("Record");
        if (path.startsWith("Components/") && mocks.has(path.slice("Components/".length))) {
          return moduleId(path.split("/").at(-1));
        }
        const jobView = /^Components\/Jobs\/([A-Z]{3})$/.exec(path);
        if (jobView) return moduleId(`Job:${jobView[1]}`);
      },
      load(id) {
        if (id.startsWith("\0")) return mocks.get(id.slice(1));
      },
      async transform(_code, id) {
        const path = relative(src, id).split(sep).join("/");
        if (path === "Game/Skills.ts") {
          return { code: instrumentSkillFactories(await readFile(id, "utf8")), moduleType: "ts" };
        }
        if (path === "Game/Jobs/MNK.ts") {
          return { code: retainMonkPositionals(await readFile(id, "utf8")), moduleType: "ts" };
        }
      },
    }],
  });
  try {
    const { output } = await bundle.generate({ format: "cjs", codeSplitting: false });
    if (output.length !== 1 || output[0].type !== "chunk" || output[0].imports.length) {
      throw new Error("XIV in the Shell 威力目录导出必须独立运行。");
    }
    const run = compileFunction(output[0].code, ["exports", "module", "window", "localStorage"]);
    const module = { exports: {} };
    run(module.exports, module, { location: { hostname: "" } }, { length: 0, getItem: () => null });
    return module.exports;
  } finally {
    await bundle.close();
  }
}
