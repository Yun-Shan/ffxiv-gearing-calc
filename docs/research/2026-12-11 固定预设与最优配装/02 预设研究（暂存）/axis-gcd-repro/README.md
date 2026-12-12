# 预设轴合并测试复算

**研究暂存**　CSV 保留 3,189 行原始测试标签与开发判定。首版固定一条代表轴和一份权重，不按 CSV 为同一预设生成多份权重。下文分类用于复现实验，不能用作生产筛选或配装排除依据。

先读 axis-gcd-audit.md，筛选 axis-gcd-presets.csv 的开发判定和时长。D 需要逐档看完整差异。E 要先核实模拟器告警。C 需要预设作者核对战斗中时间偏移、有效落地和持续伤害。B 是复用已有慢档时间表的测试结果，只有作者确定使用此表才可套用。表格中各项数字按该行速度范围的顺序排列。警告列包含原始英文。若实物仅一套，不能根据实物对照判断同档有无差异。

在 Linux、Python 3.12 和 Node 24.24.0 下验证。依赖 Python 标准库、Node 内置模块和 [研究分支 96201230](https://github.com/Yun-Shan/ffxiv-gearing-calc/tree/96201230f2560a33c9853df7ed8a3b53cbce6230) 的受信任源码及归档。使用 Node 的 TypeScript 加载钩子。脚本检查二进制数据和两个研究归档的 SHA-256，在新目录中复算。保留 Python 断言。全部输出约 230 MiB。该包只包含本次分析程序、报告和复算结果，不含项目或模拟器源码副本。

```bash
python3 -B run.py /path/to/ffxiv-gearing-calc
```

可选在上述路径后另加《战士2.47完整装备池复核包.zip》《全职业同轴配装复核包.zip》两个归档的路径。默认读取检出目录 docs/research。版本不同时浮点时间和告警可能变化。程序会比对全部 expected 结果与 CSV。

| 文件 | 内容 |
|---|---|
| sweep.mjs、audit.py | 所有标签独立运行。每个职业、大档、标签分别对齐同档的控制点和实物，比较逐段跳数、动作及时序 |
| fixed.mjs | 绝枪和机工每档互换固定输入时间表，以自身回放检验，记录每个方向的失败详情。记录的技能调用时间与最终技能起手时间可能不同 |
| endpoint.mjs | 绝枪 120 秒同套装备四种食物的原生模拟，随后用 fixed.mjs 交叉回放 |
| secondary-speed.mjs、strict5.mjs | 21 职副速度扫描与另五职三 GCD 片段的时钟检查。后者只复算了部分时钟，不执行完整 Shell 模拟 |
| index.py | 按时长汇总、产生见证明细和可筛选表 |
| expected/result*.json | 逐职业、预设标签、GCD、细档的差异。control 为单独改变速度，real 为实物面板，cross 为实物与其对应控制点的差异。counts 依次为 GCD 起手、GCD 伤害落地、直接命中总数、普攻、召唤物、DoT 总跳数 |
| expected/raw*.ndjson.input.json | 控制组数值、每档速度区间与具体实物。无数字后缀对应 125 秒 |
| expected/fixed*.json | from 为时间表来源，fail 列出失败的目标，late.start、late.ready 为微秒。4food 是 2.45 四份不同食物 |
| expected/witness.json | 用于复核文中例子的原始行。按顺序为技能 ID、名称、种类、起手／快照／落地微秒、威力、攻击类型、必暴、必直、特殊缩放、暴击率加成、直击率加成、增伤倍率、DoT 信息、状态名、特殊伤害钩子标记 |
