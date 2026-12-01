import { writeFile } from "node:fs/promises";
import { loadLocalEnv, requireLocalEnv } from "../local-env.mjs";
import { McpClient } from "../mcp-lumina/transport.mjs";

// FF Logs uses the Action sheet ID on direct damage, including transformed
// weaponskills whose Lumina IsPlayerAction flag is false.
loadLocalEnv();
const client = new McpClient({
  command: requireLocalEnv("FFXIV_MCP_LUMINA_COMMAND"),
  cwd: process.cwd(),
  environment: process.env,
});
try {
  await client.initialize();
  const sheet = (await client.callTool("describe_sheet", { sheet: "Action" })).value;
  const fields = ["ActionCategory", "ClassJobLevel", "IsPvP"];
  if (!sheet.gameVersion || !fields.every((key) => sheet.columns.some(({ name }) => name === key))) {
    throw new Error("Lumina Action 缺少战技分类字段或版本。");
  }
  const ids = [];
  const limitBreaks = [];
  const pageSize = 500;
  let read = 0;
  while (read < sheet.rowCount) {
    const page = (await client.callTool("list_rows", {
      sheet: "Action", offset: read, limit: pageSize, returnFields: fields.join(","),
    })).value;
    if (page.gameVersion !== sheet.gameVersion || !page.rows?.length) {
      throw new Error(`Action 资料在第 ${read} 行中断或更换版本。`);
    }
    for (const { rowId, fields: row } of page.rows) {
      if (!Number.isInteger(row.ActionCategory) || !Number.isInteger(row.ClassJobLevel) || typeof row.IsPvP !== "boolean") {
        throw new Error(`Action ${rowId} 分类字段不完整。`);
      }
      if (row.ActionCategory === 3 && row.ClassJobLevel > 0 && !row.IsPvP) ids.push(rowId);
      if (row.ActionCategory === 9 && !row.IsPvP) limitBreaks.push(rowId);
    }
    read += page.rows.length;
  }
  if (read !== sheet.rowCount || ids.length === 0 || new Set(ids).size !== ids.length) throw new Error("Action 行数或 ID 不一致。");
  function exportSet(name, values) {
    values.sort((a, b) => a - b);
    const lines = [];
    for (let i = 0; i < values.length; i += 18) lines.push("  " + values.slice(i, i + 18).join(", ") + ",");
    return `export const ${name}: ReadonlySet<number> = new Set([\n${lines.join("\n")}\n]);\n`;
  }
  await writeFile(new URL("../../src/fflogs/weaponskills.generated.ts", import.meta.url),
    `// 由 scripts/fflogs/update-weaponskills.mjs 生成。Lumina Action ${sheet.gameVersion}。\n` +
    exportSet("weaponskillIds", ids) + exportSet("limitBreakIds", limitBreaks));
  console.log(`${sheet.gameVersion} · ${read} 行 · ${ids.length} 个 PvE 战技。`);
} finally {
  client.close();
}
