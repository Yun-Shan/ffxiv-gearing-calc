# 配装器预设研究第二轮复算

**历史实验**　首版只对给定代表预设搜索装备，每条预设在当前配置下使用一份权重，只算本人实际期望 DPS。下文含跨循环试验和已退出首版目标的归因对照。它们仅用于复核旧结果。旧食物池、自动重排与增益对照均按原始输入保留。

输入取自 [codex/axis-search-research 的 96201230](https://github.com/Yun-Shan/ffxiv-gearing-calc/tree/96201230f2560a33c9853df7ed8a3b53cbce6230)。本包只含新实验和检查结果。运行前请使用自己信任的该提交检出目录。运行器核对游戏数据和两个 ZIP 的 SHA-256，读取仓库中的 TypeScript，解开归档，并编译运行归档中的 C++ 和执行部分 Python。仓库源码不被改动。无需获取玩家日志或联网。

在本包解压后的目录执行，实测环境为 Linux、Node 24.24.0、Python 3.12.16、NumPy 2.3.5 和支持 C++17 的 g++。使用 Python 默认的断言。输出写在当前目录下新建的 axis-repro- 随机目录中。更换 Node 或浮点环境可能使逐项 JSON 比较报告细微差异，参照精确分数字段定位。

```bash
python3 -B run.py /path/to/ffxiv-gearing-calc
```

默认读取该检出目录 docs/research 下的战士 2.47 完整装备池复核包和全职业同轴配装复核包。也可以显式指定这两个 ZIP，顺序与下例相同。

```bash
python3 -B run.py /path/to/ffxiv-gearing-calc /path/to/war.zip /path/to/roster.zip
```

| 输出，与 expected 中的同名文件比对 | 可检查的内容 |
|---|---|
| rotation-results.json | 四治疗满镶 20 套交叉检查，区分原生标签、固定窗、固定点与警告。由 check-rotations.py 及 rotations.mjs 生成 |
| meld-results.json | 学者和贤者的逐槽卷积、所有自动孔、不同相位、支配前后对照及学者合成队友。由 compare.py、melds.mjs 与 rotations.mjs 生成 |
| war-results.json | 战士固定物品跨档、普攻差异、原生与压缩总分核对。由 enumerate.py 及 war.mjs 生成。full 为个人分，self 为撤去外辅 |
| attribution-results.json | 战士 2.47 原候选重证。nobuff.py 对公开比值及撤外援分别构造整数界。denominator_mismatch 表示模拟器伤害补偿有取整、归因比值按公开实数式计算，另从四种命中结果直接展开核对。两个模型都未对拍线上 FF Logs |
| food-results.json | 2.40 战士全锁装备下的食物目录、预处理与自动池比较，由 food-test.mjs 生成 |
| blm-exact.json | 480 秒黑魔单孔 49 种选择、逐击整数和、原生告警与末段动作记录，由 blm-exact.mjs 生成 |

复算枚举的全集按各个测试条件分别定义。高性能正式实现应避免逐套重放。读表时请将每项的职业、物品范围、食物、计分时间和触发假设与报告对齐。身份计数按候选生成器中的各槽选项，不展开同一部位普通孔的排列。打包测试重跑的六份结果均与 expected 一致，未测试 Windows 原生 g++ 或浏览器。
