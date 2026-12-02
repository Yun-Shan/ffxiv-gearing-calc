import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { rolldown } from "rolldown";

const directory = dirname(fileURLToPath(import.meta.url));
const root = resolve(directory, "../../..");
const work = join(root, ".tmp", "job-coefficients");
const xivgear = join(work, "xivgear");
const ama = join(work, "ama-source");
const { values: options } = parseArgs({
  options: {
    python: { type: "string", default: "python" },
    check: { type: "boolean", default: false },
    write: { type: "boolean", default: false },
  },
});
if (options.check && options.write) throw new Error("Use either --check or --write.");

function checkCheckout(path, revision) {
  const git = (args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  if (git(["rev-parse", "HEAD"]) !== revision || git(["status", "--porcelain", "--untracked-files=no"])) {
    throw new Error(`Expected a clean calibration source at ${revision} in ${path}`);
  }
}

checkCheckout(xivgear, "3515071d29985aae7e8fbd9ae795d546d72a2ef5");
checkCheckout(ama, "5e92eebf4318bc69e5feff599e9a8fcc9acd252c");
for (const [jobId, expected] of [
  ["BRD", "86df164ed85c73ea3b3aec23527ed9c8fe47bb5f8fe0ec9a9fad88c412c9d79e"],
  ["PCT", "d3356562bd9368140612ac4c92d0af52c43d246e7aec6b460c771a5fd354f4bb"],
]) {
  const data = await readFile(join(work, `${jobId}-rotation.csv`));
  if (createHash("sha256").update(data).digest("hex") !== expected) {
    throw new Error(`Unexpected rotation CSV contents for ${jobId}`);
  }
}

await mkdir(work, { recursive: true });
globalThis.__FFXIV_GENERATED_DATA_BINARY__ = await readFile(join(root, "src/data/generated-data.bin"));
const { gameData } = await import("../../../src/domain/data.ts");
const { calculateEffects, calculateGcdTier, getSpeedStat } = await import("../../../src/domain/rules.ts");

const xivgearProfiles = [
  { jobId: "WAR", gcd: 2.50, main: 6795, crit: 3595, dhit: 1230, det: 3146, speed: 420, wd: 158, delay: 3.36, tenacity: 676 },
  { jobId: "WAR", gcd: 2.45, main: 6795, crit: 3605, dhit: 1014, det: 3042, speed: 784, wd: 158, delay: 3.36, tenacity: 622 },
  { jobId: "SCH", gcd: 2.40, main: 6820, crit: 3354, dhit: 906, det: 3165, speed: 1214, wd: 158, delay: 3.12 },
  { jobId: "SCH", gcd: 2.31, main: 6820, crit: 3414, dhit: 690, det: 2527, speed: 2008, wd: 158, delay: 3.12 },
  { jobId: "MNK", gcd: 1.94, main: 6815, crit: 3605, dhit: 1955, det: 2128, speed: 959, wd: 158, delay: 2.56 },
  { jobId: "MNK", gcd: 1.93, main: 6815, crit: 3611, dhit: 1699, det: 2247, speed: 1090, wd: 158, delay: 2.56 },
  { jobId: "DRG", gcd: 2.50, main: 6838, crit: 3605, dhit: 2036, det: 2586, speed: 420, wd: 158, delay: 2.80 },
  { jobId: "SAM", gcd: 2.14, main: 6827, crit: 3605, dhit: 1847, det: 2506, speed: 689, wd: 158, delay: 2.64 },
  { jobId: "SAM", gcd: 2.08, main: 6827, crit: 3665, dhit: 1659, det: 2069, speed: 1254, wd: 158, delay: 2.64 },
  { jobId: "MCH", gcd: 2.50, main: 6838, crit: 3585, dhit: 1877, det: 2765, speed: 420, wd: 158, delay: 2.64 },
  { jobId: "DNC", gcd: 2.50, main: 6516, crit: 3585, dhit: 1877, det: 2765, speed: 420, wd: 158, delay: 3.12 },
];

const amaProfiles = [
  { jobId: "BRD", gcd: 2.50, main: 6838, crit: 3585, dhit: 1877, det: 2765, speed: 420, wd: 158, delay: 3.04 },
  { jobId: "BRD", gcd: 2.49, main: 6838, crit: 3585, dhit: 1823, det: 2765, speed: 474, wd: 158, delay: 3.04 },
  { jobId: "BRD", gcd: 2.48, main: 6838, crit: 3585, dhit: 1769, det: 2765, speed: 528, wd: 158, delay: 3.04 },
  { jobId: "PCT", gcd: 2.50, main: 6838, crit: 3548, dhit: 2230, det: 2449, speed: 420, wd: 158, delay: 2.96 },
  { jobId: "PCT", gcd: 2.49, main: 6838, crit: 3548, dhit: 2176, det: 2449, speed: 474, wd: 158, delay: 2.96 },
  { jobId: "PCT", gcd: 2.48, main: 6838, crit: 3548, dhit: 2122, det: 2449, speed: 528, wd: 158, delay: 2.96 },
];

const level = 100;
for (const { jobId, gcd, speed } of [...xivgearProfiles, ...amaProfiles]) {
  const job = gameData.jobSchemas[jobId];
  const got = calculateGcdTier({ [getSpeedStat(job)]: speed }, job, level);
  if (got !== gcd) throw new Error(`Expected ${jobId} GCD ${gcd}, got ${got}`);
}

// Supply the same absolute stat perturbations to both simulation engines.
const training = [];
for (const critical of [-216, -108, 0, 108, 216]) {
  for (const direct of [-216, -108, 0, 108, 216]) {
    for (const det of [-108, 0, 108]) training.push([critical, direct, det]);
  }
}
const holdout = [];
for (const critical of [-270, -54, 162, 270]) {
  for (const direct of [-162, -54, 54, 162]) holdout.push([critical, direct, -critical - direct]);
}
const perturbations = [[0, 0, 0], ...training, ...holdout];
// Chakra thresholds can change the Monk's action mix. Fit the relative
// damage on comparable gear budgets, using the same ±1 materia budget
// offsets as the FF Logs fitter and the original independent holdout.
const monkPerturbations = [[0, 0, 0], ...training.map(([critical, directHit, det]) =>
  [critical, directHit, det / 2 - critical - directHit]), ...holdout];

function replaceCalibratedModel(source, before, after, model) {
  if (source.split(before).length !== 2) throw new Error(`Unexpected ${model} simulator source.`);
  return source.replace(before, after);
}

function soloJobModel(code, id, transformed) {
  const path = id.replaceAll("\\", "/");
  if (path.endsWith("/sims/src/melee/mnk/mnk_sim.ts")) {
    // Keep both intrinsic Chakra sources. Remove the simulator's separate
    // estimated Chakra from the other seven players' GCDs.
    const solo = replaceCalibratedModel(code,
      /\s+const meditativeBhChakra = usedAbility\.buffs\.find\(buff => buff\.statusId === MeditativeBrotherhood\.statusId\)\s+\/\/[^\r\n]+\s+\? \.2 \* 7 \* \(this\.timeToExecuteNGcds\(1\) \/ 2\.5\)\s+: 0;\s+this\.gauge\.gainChakra\(probableChakraGain \+ brotherhoodChakra \+ meditativeBhChakra\);/,
      "\n            this.gauge.gainChakra(probableChakraGain + brotherhoodChakra);", "Monk");
    transformed.add("MNK");
    return solo;
  }
  if (path.endsWith("/sims/src/ranged/dnc_sim.ts")) {
    // XIV in the Shell DNC.ts grants 5 Esprit per basic GCD, 10 per
    // procced GCD, and 50 for Tillana. Dawn and Saber each cost 50.
    // Preserve the source model's combo/proc mix and solve its GCD and
    // Esprit totals together. In this model, with x Saber and a=(cf-x)/3,
    // there are 2a basic GCDs and a+4 proc GCDs.
    code = replaceCalibratedModel(code, "const Esprit = 420;", "", "Dancer Esprit");
    const solo = replaceCalibratedModel(code, "const SaberTotal = Esprit / 50 - 1;",
      "const SaberTotal = (20 * cf + 120) / 170;", "Dancer Saber Dance");
    transformed.add("DNC");
    return solo;
  }
}

async function sampleXivgear() {
  const packages = ["core", "sims", "xivmath", "util", "data-api-client", "i18n"];
  const transformed = new Set();
  const bundle = await rolldown({
    input: join(directory, "xivgear.mjs"),
    platform: "node",
    plugins: [{ name: "solo-coefficient-calibration", transform: (code, id) => soloJobModel(code, id, transformed) }],
    resolve: {
      alias: Object.fromEntries(packages.map((pkg) => [
        `@xivgear/${pkg}`, join(xivgear, "packages", pkg, "src"),
      ])),
    },
  });
  const output = join(work, "xivgear-sampler.mjs");
  try {
    await bundle.write({ file: output, format: "esm" });
  } finally {
    await bundle.close();
  }
  if (!transformed.has("MNK") || !transformed.has("DNC")) {
    throw new Error("The solo Monk and Dancer calibration transforms must both have been applied.");
  }
  const { sampleProfile } = await import(pathToFileURL(output).href);
  const consoleMethods = ["debug", "info", "log", "warn"];
  const originalMethods = consoleMethods.map((method) => console[method]);
  try {
    for (const method of consoleMethods) console[method] = () => {};
    const reports = [];
    for (const profile of xivgearProfiles) {
      const { statModifiers } = gameData.jobSchemas[profile.jobId];
      const points = profile.jobId === "MNK" ? monkPerturbations : perturbations;
      reports.push(await sampleProfile(profile, level, statModifiers, points));
    }
    return reports;
  } finally {
    consoleMethods.forEach((method, index) => { console[method] = originalMethods[index]; });
  }
}

function sampleAma() {
  const run = spawnSync(options.python, ["-B", join(directory, "ama.py")], {
    input: JSON.stringify({ source: ama, work, profiles: amaProfiles, level, perturbations }),
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(run.stderr || `Ama sampler failed (${run.status})`);
  return JSON.parse(run.stdout);
}

function minimize(loss) {
  let min = 0;
  let max = 4;
  for (let i = 0; i < 40; i++) {
    const left = (2 * min + max) / 3;
    const right = (min + 2 * max) / 3;
    if (loss(left) < loss(right)) max = right;
    else min = left;
  }
  return (min + max) / 2;
}

function fit(profile, samples) {
  const pointsToSample = profile.jobId === "MNK" ? monkPerturbations : perturbations;
  if (samples.length !== pointsToSample.length || samples.some((damage) => !(damage > 0 && Number.isFinite(damage)))) {
    throw new Error(`Invalid simulation samples for ${profile.jobId}/${profile.gcd}`);
  }
  const job = gameData.jobSchemas[profile.jobId];
  const [center, ...points] = samples.map((damage, index) => {
    const [crit, directHit, det] = pointsToSample[index];
    const effects = calculateEffects({
      stats: { CRT: profile.crit + crit, DHT: profile.dhit + directHit, DET: profile.det + det },
      job, level, weaponDamage: profile.wd, clanIndex: 0,
    });
    return {
      damage,
      logDamage: Math.log(damage),
      logBase: Math.log(effects.detDamage),
      critGain: effects.crtChance * (effects.crtDamage - 1),
      dhGain: effects.dhtChance * 0.25,
    };
  });
  const logProxy = (point, critical, directHit) =>
    point.logBase + Math.log1p(critical * point.critGain) + Math.log1p(directHit * point.dhGain);
  const residual = (point, critical, directHit) =>
    logProxy(point, critical, directHit) - logProxy(center, critical, directHit) -
    (point.logDamage - center.logDamage);
  const train = points.slice(0, training.length);
  const test = points.slice(training.length);
  const sumSquaredError = (cases, critical, directHit) =>
    cases.reduce((sum, point) => sum + residual(point, critical, directHit) ** 2, 0);
  const rmsePercent = (critical, directHit) =>
    100 * Math.sqrt(sumSquaredError(test, critical, directHit) / test.length);
  const selectionLossPercent = (critical, directHit) => {
    const best = Math.max(...test.map((point) => point.damage));
    const pick = test.reduce((left, right) =>
      logProxy(left, critical, directHit) >= logProxy(right, critical, directHit) ? left : right);
    return 100 * (1 - pick.damage / best);
  };

  let critical = 1;
  let directHit = 1;
  for (let i = 0; i < 6; i++) {
    critical = minimize((value) => sumSquaredError(train, value, directHit));
    if (!["SCH", "MNK", "DRG", "SAM"].includes(profile.jobId)) {
      directHit = minimize((value) => sumSquaredError(train, critical, value));
    }
  }
  critical = Math.round(critical * 10_000) / 10_000;
  directHit = Math.round(directHit * 10_000) / 10_000;
  const baseRMSE = rmsePercent(1, 1);
  const correctedRMSE = rmsePercent(critical, directHit);
  return {
    preset: { jobId: profile.jobId, level, gcd: profile.gcd, critical, directHit,
      ...(correctedRMSE >= baseRMSE ? { neutralPreferred: true } : {}) },
    baseRMSE,
    correctedRMSE,
    baseSelectionLoss: selectionLossPercent(1, 1),
    correctedSelectionLoss: selectionLossPercent(critical, directHit),
  };
}

const reports = [
  ...(await sampleXivgear()).map((samples, index) => fit(xivgearProfiles[index], samples)),
  ...sampleAma().map((samples, index) => fit(amaProfiles[index], samples)),
];
const runtime = reports.map(({ preset }) => preset);
if (options.write) {
  const header = `import type { DamageCoefficients, JobId } from "./types.ts";

export interface JobCoefficientPreset extends DamageCoefficients {
  readonly jobId: JobId;
  readonly level: number;
  readonly gcd: number;
  readonly neutralPreferred?: true;
}

// 由 scripts/experiments/job-coefficients/calibrate.mjs --write 生成。
/** 7.5 系列满级单体循环的装备收益校准，依据与复现见 docs/research/职业系数预设.md。 */
export const jobCoefficientPresets: readonly JobCoefficientPreset[] = [
`;
  const rows = runtime.map(({ jobId, level, gcd, critical, directHit, neutralPreferred }) =>
    `  { jobId: "${jobId}", level: ${level}, gcd: ${gcd.toFixed(2)}, critical: ${critical}, directHit: ${directHit}` +
    (neutralPreferred ? ", neutralPreferred: true" : "") + " },");
  await writeFile(join(root, "src/domain/jobCoefficientPresets.ts"), header + rows.join("\n") + "\n];\n");
}
if (options.check) {
  const { jobCoefficientPresets } = await import("../../../src/domain/jobCoefficientPresets.ts");
  if (JSON.stringify(runtime) !== JSON.stringify(jobCoefficientPresets)) {
    throw new Error("Checked-in presets do not match the calibration");
  }
}
console.log(JSON.stringify(reports, null, 2));
