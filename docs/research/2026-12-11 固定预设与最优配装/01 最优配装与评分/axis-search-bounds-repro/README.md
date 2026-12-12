# 复核方法

**首版主线**　读 axis-search-bounds.md 和 bounds-notes.md。对固定代表预设与当前增益配置使用一份权重。U0、U1、U2 是同一目标的不同上界。clock 目录保留独立的时序对照实验。

正文为 axis-search-bounds.md。只读 [研究分支 96201230](https://github.com/Yun-Shan/ffxiv-gearing-calc/tree/96201230f2560a33c9853df7ed8a3b53cbce6230) 的 TypeScript、二进制数据及 docs/research 内的两份原归档。脚本会执行指定来源的程序，请使用可信检出。本包不含仓库副本。

实测 Linux、Python 3.12、NumPy 2.3.5、SciPy 1.17.0、Node 24.24.0 和 g++（C++17，支持有符号 128 位整数），保留 Python 断言。解压本包后在 run.py 所在目录执行。

```bash
python3 -B run.py /path/to/ffxiv-gearing-calc
```

也可在检出路径后继续传入战士包和全职业包，顺序如下。程序核对数据和两个包的 SHA-256。在执行目录创建 axis-repro- 随机结果子目录，重建中间文件，逐项比对 expected。Node 版本与浮点环境改变可能影响非整数诊断，请先检查日志和精确字段。计时项仅验证算法校验和，不要求速度相同。

```bash
python3 -B run.py /path/to/checkout /path/to/战士2.47完整装备池复核包.zip /path/to/全职业同轴配装复核包.zip
```

| 输出 | 内容 |
|---|---|
| jobs.json | 21 职速度扫描、每职业两档的食物列表。保留精确食后速度，支配要求其余相关属性的比例和上限逐维不减 |
| war.json、aa-n.json | 相同 11 件实物、对调手镯与戒指魔晶石。有理数评分、原生两次模拟及逐行对照 |
| compression.json、bench.json | 21 职固定模板精确加权复算、战士 459 面板的 Node 重复小测试，计时单位为微秒每面板 |
| food240.json | 战士 2.40 固定装备和镶嵌，完整食物、原预处理和原自动候选的比较 |
| phase.json、pair-node.json | 同一学者轴，使用相位临界点积分、覆盖长度闭式、两套实物和上游每击伤害 |
| bound21.json、bound459.json、bound-full.json | 对 21 职小域、原 459 行以及扩池全部 18,918 行的三层上界测试。先做上界排序和提前终止，再离线全量评分复核。原理见 bounds-notes.md |
| clock/expected | 16 职固定起手的长样本与 5 职短样本，单独运行见 clock/README.md。其子程序也在总脚本内执行 |
| recert.json | 战士 2.47 四种食物域重复复核。含每种食物的保守替换见证、候选数、状态数和返回的实物选择。索引按原 domain.json 中 slots 顺序。扩池复用原可行下界，不能用于推断冷启动性能 |

war-recert.py 只在临时目录重建 domain.json 与 domain.txt。沿用原始 C++、价格与评分函数，把整数核对程序的输入根路径和食物个数断言调整为 420。原始 17 条价格阈值不变。complete.txt 与 wide.txt 在新建的结果目录生成，前者为经过价格剪枝、关闭末端分数剪枝的 18,918 行，后者为稍放宽末端阈值的 542 行。检查 18,918 行时会全量计算一次真分，Python 有理数复核本身不做生产性能承诺。
