import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { parseFflogsReportReference, readFflogsReport, readFflogsFightTimeline } from "../../src/fflogs/report.ts";
import { createCliClient } from "./credentials.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  timeline: { type: "string" }, fight: { type: "string" }, actor: { type: "string" },
  level: { type: "string" }, reference: { type: "string" }, endpoint: { type: "string", default: "user" },
} });
let timeline;
if (values.timeline) {
  timeline = JSON.parse(await readFile(values.timeline, "utf8"));
} else {
  if (!positionals[0]) throw new Error("请提供 FFLogs 报告链接及战斗、角色编号，或 --timeline <时间轴.json>。");
  const ref = parseFflogsReportReference(positionals[0]);
  const client = await createCliClient(values.endpoint);
  const report = await readFflogsReport(client, ref.reportCode);
  const fight = values.fight ?? ref.fightId;
  const fightId = fight === "last" ? report.fights.at(-1)?.id : Number(fight);
  const actorId = Number(values.actor ?? ref.actorId);
  if (!fightId || !actorId) throw new Error("请在链接中指定 fight/source 或传入 --fight 和 --actor。");
  timeline = await readFflogsFightTimeline(client, report, fightId, actorId);
}
globalThis.__FFXIV_GENERATED_DATA_BINARY__ = await readFile(new URL("../../src/data/generated-data.bin", import.meta.url));
const { analyzeFflogsTimeline } = await import("../../src/fflogs/analyze.ts");
const reference = values.reference?.split(",").map(Number);
if (reference && reference.length !== 3) throw new Error("--reference 接受三个同步属性整数：暴击,直击,信念。");
const result = analyzeFflogsTimeline(timeline, {
  level: values.level ? Number(values.level) : undefined,
  reference: reference ? { criticalHit: reference[0], directHit: reference[1], determination: reference[2] } : undefined,
});
console.log(JSON.stringify(result, null, 2));
