# 如何离线复算

**复核范围**　这是使用早期 17 份食物域的战士实验。首版按 21 个普通职业统一规划，使用固定预设和一份权重。不同增益配置分次复算。绝境日志筛选只用于开发选样。

本目录的 `README.md` 是审查正文。`results.json`、`import-results.json`、`replay-results.json` 是已跑出的数据，可以直接查看。没有附带游戏数据、原始日志或上游模拟器副本。脚本从固定分支读取这些材料，无需 FFLogs 授权。

## 环境

使用 Yun-Shan/ffxiv-gearing-calc 的 `96201230f2560a33c9853df7ed8a3b53cbce6230` 工作树。以下命令在仓库根目录运行。临时工作目录由命令创建。输入研究包按 SHA-256 核对。原始材料和项目源码只读，脚本在新临时目录解包和复算。

本次环境为 Linux x64、Python 3.12.16、NumPy 2.3.5、SciPy 1.17.0、Node 24.24.0、g++ 14.2。完整实验需要 NumPy、SciPy 和支持有符号 128 位整数的 C++20 编译器，Linux 的 900 秒投影另开启未定义行为检查。Python 请保留断言。Node 原生回放使用 `registerHooks` 和 `stripTypeScriptTypes`，建议使用这次测试过的 Node 版本。不同平台的 LP 提议、投影数量、并列实物和耗时可能变化，优先核对精确分数、身份数和覆盖条件。

## 命令

在 Bash 中先设置脚本目录和临时输出位置。

```bash
review="docs/research/2026-12-11 固定预设与最优配装/03 早期复核与反例/axis-search-recheck"
mkdir -p .tmp
export TMPDIR="$PWD/.tmp"
```

只比较两套实物、旧签名冲突、队伍属性和时钟，使用 Python 标准库即可。

```bash
python -B -X utf8 "$review"/recheck.py docs/research/战士2.47完整装备池复核包.zip
```

重跑 125 秒三种场景的上界、计数、原投影 HiGHS、收紧投影 HiGHS、弱起点压力。日志与全职业两个选项读取已归档的结果和元数据，重算去重统计和预设数量，不采集新日志。

```bash
python -B -X utf8 "$review"/recheck.py docs/research/战士2.47完整装备池复核包.zip --full --stress --logs docs/research/FFLogs绝境长轴筛选复核包.zip --roster docs/research/全职业同轴配装复核包.zip
```

给原版 `strict-gcd.mjs` 五个合成输入，包括食物到期反例。此项断言**复现当前错误行为**，日后修复应将食物到期用例预期改为证据不足或按已知新面板拒绝。

```bash
python -B -X utf8 "$review"/check-import.py .
```

以 `loader.mjs` 加载归档内的固定版 XIVGear TypeScript 源码。加载器只适配这一版包路径、扩展名和类型导入。`replay.mjs` 调用项目固定验装、按实际族群重组属性、执行 WAR 原生预设。`check-replay.py` 用有理数重算每一击和时序，带 `--solve` 时还重做 900 秒的两个全域检查。去掉此选项只运行回放。测试读取归档内的原生模拟器，未重新安装归档中的 tsx，也不是浏览器端的生产实现。

```bash
python -B -X utf8 "$review"/check-replay.py . --solve
```

## 解读

- `results.json` 的 `base`、`tech_only`、`clan4` 各存两套装备的精确分和下界复核。`stress` 的 `HiGHS_tight` 含实际块宽。`original_checker_rejects_short_block` 为真说明原报告复核器不支持末块变短。
- `replay-results.json` 的 `fixedDefaultSTR` 记录固定配装入口直接返回的默认族群力量。`stats` 是按本次实际族群重建的有效面板。`fixedDefaultPerSecond` 为原产品旧指标，不可与轴 DPS 直接相减。
- `long_search` 的求解起点为 A。为独立覆盖第二名，另一条上界路径用 B 作较低门槛。并列时后端可能返回另一套相同面板的实物。原生回放覆盖 A、B 两个具体见证，未遍历全部并列装备。
- 本次还在隔离副本重跑了归档 3 次日志主核与 `qualify_perspectives.py`、`finalize_eligibility.py`。这些完整日志复算命令在分支 FFLogs 复核包的 `复算说明.md` 中，未封装进本包。建议按原说明仅提取其 `.tmp/ultimate-long` 子目录，避免覆盖源码树内的报告。
- 本包输出是复核记录，不能当成新的通用求解库或与求解器完全独立的形式化验证器。仅覆盖本报告的规则与版本。
