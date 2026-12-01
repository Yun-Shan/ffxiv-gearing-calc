# 实战回放威力目录

目录通过 XIV in the Shell `573e6ac0343127d44d897b1b4dca453fb311da94` 的技能注册函数生成。当前快照覆盖 21 个常规战斗职业和 70、80、90、100 四个同步档。生成器调用上游等级和特性判定，保留基础、连击、身位、功力、后续目标衰减和动作解锁等级。暴击、直击、自身增伤和时间轴状态由回放层处理。 [上游 7.5 源码](https://github.com/xivintheshell/xivintheshell/tree/573e6ac0343127d44d897b1b4dca453fb311da94/src/Game)

```powershell
git clone https://github.com/xivintheshell/xivintheshell .tmp/fflogs/xivintheshell
git -C .tmp/fflogs/xivintheshell checkout --detach 573e6ac0343127d44d897b1b4dca453fb311da94
node scripts/fflogs/update-shell-potencies.mjs
node scripts/fflogs/update-shell-potencies.mjs --check
node --test scripts/fflogs/shell-catalog/client-corrections.test.mjs
npm exec -- vitest run src/fflogs/shell-potencies.test.ts
```

已有检出可通过 `--source <path>` 指定。生成和比较只需固定的上游检出及本仓库 Node 依赖。生成器在应用每个修正前校验原始技能 ID、等级或数值，声明的任何修正无法匹配时即失败。

## 客户端核对

2026 年 12 月 2 日通过 `ffxiv-mcp-lumina` 在国服游戏版本 `2026.11.03.0000.0000` 核对 WAR、SCH、MNK、DRG、SAM、BRD、MCH、DNC、PCT 的 344 个不同 `Action` 行。查询 `Name`、`ClassJobLevel`、`ClassJob`、`ClassJobCategory`、`ActionCategory` 和 `IsPvP`。`ClassJob.Abbreviation` 查询得到这九职行号，对应 `21, 28, 20, 22, 34, 23, 31, 38, 42`。解锁等级差异及吟游诗人的两个旧动作 ID 见 `client-corrections.mjs`。角色动作的更正同时用于其他注册同一 Action 行的职业。

MCP 的 `ActionTransient.Description` 返回显示文本，等级条件宏里的值不会出现在它的响应中。重核时使用同版本客户端的 `game/sqpack`，从 Lumina 的中文 `ActionTransient` 原始表读取指定行的第 0 列，再用 `ReadOnlySeString.ToMacroString()` 查看原始分支。生产生成器使用下表的验证结果。

```csharp
var raw = new GameData(sqpack).Excel.GetRawSheet("ActionTransient", Language.ChineseSimplified);
var row = new ExcelSheet<RawRow>(raw).GetRow(actionId);
Console.WriteLine(((ReadOnlySeString)row.ReadColumn(0)).ToMacroString());
```

`gnum68` 取当前 `ClassJob` 行，`gnum72` 取战斗同步等级。表中的技能 ID 同时是 `ActionTransient` 行号。

| 职业与行 | 客户端分支 |
| --- | --- |
| WAR 7387 | 94 级前 400，94 级起 420 |
| SCH 17870 | 64 至 71 级 180，72 至 81 级 200，82 级起 220 |
| MNK 25769 | 90 至 93 级 1400，94 级起 1500，后续目标降低 35% |
| DRG 75 | 76 级前 170，76 级起 230 |
| DRG 87 | 76 级前连击 210，76 级起连击 250 |
| DRG 25772 | 86 至 93 级基础、身位、连击、连击身位依次为 100、140、260、300，94 级起为 140、180、300、340 |
| BRD 25784 | 解锁起 700，后续目标降低 50% |
| MCH 36981 | `Action.ClassJobLevel` 为 96，解锁起 660，后续目标降低 25% |
| PCT 34663 | 90 至 93 级 830，94 级起 940，后续目标降低 65% |
| DNC 15998 与 PCT 35347 | 启动舞步与转化绘灵的按钮没有伤害。实际伤害动作保留各自的威力和衰减 |

对九职同步档逐项核对有数值的基础、连击、身位、功力与范围衰减，共比对 933 项，生成后全部一致。舞者零至二步标准舞与零至四步技巧舞按各自的八个伤害 ID 对照成功次数，全部降低后续目标 60%。武僧的功力和身位分支与目录一致，六合星导脚每档斗气加 80 威力。回放另用技能描述中明确的跳伤数值，核对行包括 SCH 17865、16540、37012，DRG 88、25772，SAM 7489，BRD 7406、7407 和 MCH 7418、16499。BRD 7404、16496、36977 的资源依赖威力保留为动态，职业回放按资源处理。

客户端逐字段对照仅涵盖上述九职的四个同步档。跨版本的历史日志、其他职业的客户端分支、无法从技能描述复原的战斗状态、服务器事件匹配和实际触发频率需要各自的回放验证。
