import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { rolldown } from "rolldown";

// The source checkout stays outside the application bundle. Only cast/recast
// metadata and speed status modifiers are exported, with the upstream license.
const work = resolve(".tmp/fflogs");
const repo = resolve(work, "xivanalysis");
const revision = "45333826d4092f32833938c04bfbbff63125411f";
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
if (git("rev-parse", "HEAD") !== revision || git("status", "--porcelain", "--untracked-files=no")) {
  throw new Error(`请将 .tmp/fflogs/xivanalysis 检出为未修改的 ${revision}。`);
}
const src = resolve(repo, "src");
const input = resolve(work, "gcd-source.mjs");
await writeFile(input, `import {root} from 'data/ACTIONS/root';
import {layers} from 'data/ACTIONS/layers';
import {root as statuses} from 'data/STATUSES/root';
export {Attribute} from 'event';
export {statuses};
export const actions = {...root};
for (const {data} of layers) for (const [name, changes] of Object.entries(data)) {
  actions[name] = {...actions[name], ...changes};
}\n`);
const bundle = await rolldown({ input, platform: "node", external: ["lodash"],
  treeshake: { moduleSideEffects: false }, resolve: { alias: {
  data: resolve(src, "data"), utilities: resolve(src, "utilities"), event: resolve(src, "event.ts"),
} } });
const compiled = resolve(work, "gcd-source-bundle.mjs");
try { await bundle.write({ file: compiled, format: "esm" }); } finally { await bundle.close(); }
const { actions, statuses, Attribute } = await import(pathToFileURL(compiled).href);
const groups = new Map();
for (const action of Object.values(actions)) {
  if (!action.onGcd) continue;
  const speed = action.speedAttribute === Attribute.SKILL_SPEED ? "SKS" :
    action.speedAttribute === Attribute.SPELL_SPEED ? "SPS" : "fixed";
  const recast = action.gcdRecast ?? action.cooldown ?? 2500;
  const cast = action.castTime ?? 0;
  if (!(action.id > 0 && recast > 0 && cast >= 0)) throw new Error("xivanalysis 动作数据无效。");
  const key = JSON.stringify([speed, recast, cast]);
  if (!groups.has(key)) groups.set(key, new Set());
  groups.get(key).add(action.id);
}
const output = [
  `// 由 scripts/fflogs/update-gcd-actions.mjs 生成。xivanalysis ${revision}。`,
  "export const gcdActions = new Map<number, { speed: string; recast: number; cast: number }>();",
  "function add(speed: string, recast: number, cast: number, ids: number[]) {",
  "  const action = { speed, recast, cast };",
  "  for (const id of ids) gcdActions.set(id, action);",
  "}",
];
for (const [key, ids] of groups) {
  const [speed, recast, cast] = JSON.parse(key);
  output.push(`add("${speed}", ${recast}, ${cast}, [${[...ids].sort((a, b) => a - b).join(", ")}]);`);
}
output.push("export const speedStatusModifiers = new Map<number, number>([");
for (const { id, speedModifier } of Object.values(statuses)) {
  if (speedModifier !== undefined) output.push(`  [${id}, ${speedModifier}],`);
}
output.push("]);", "");
await writeFile("src/fflogs/gcd-actions.generated.ts", output.join("\n"));
await writeFile("src/fflogs/xivanalysis-LICENSE.txt", await readFile(resolve(repo, "LICENSE")));
