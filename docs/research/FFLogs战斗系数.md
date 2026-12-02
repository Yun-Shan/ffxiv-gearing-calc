# FFLogs 战斗系数

职业系数描述给定职业、等级、GCD 与战斗循环下，改动暴击和直击属性会怎样影响自己的期望伤害。每次分析固定实际施法、目标、本职业增益和阶段时序，在同一份日志内比较附近的副属性面板。它适用于配装的局部排序。排行榜的 rDPS 用于选样，拟合目标是角色和所属宠物的对敌伤害。

## 单场分析

在单职业或联合条件中打开「职业系数 → 从 FFLogs 导入」，输入报告链接或报告编号。带 `fight`、`source` 的链接会预选战斗与角色。导入后可以看到实战档是由角色面板算出还是由时间轴估计，也可展开查看同步面板来源、拟合误差和诊断。档位与当前搜索条件不一致时可手选适用档。先加入系数组，再确认条件。

CLI 在项目根目录运行，使用支持 TypeScript 类型剥离的 Node。已有个人令牌使用 `user` 端点，应用令牌使用 `client` 端点。`FFLOGS_TOKEN_FILE` 或仓库根目录的 `fflogs-access-token.txt` 提供认证。浏览器单独使用公开客户端授权，持有本地令牌的用户可以读取该令牌有权限访问的报告。[FFLogs API 与授权](https://www.fflogs.com/api/docs)

```powershell
node scripts/fflogs/analyze.mjs 'https://www.fflogs.com/reports/<报告编号>#fight=16&source=68' --endpoint user --level 100
node scripts/fflogs/analyze.mjs --timeline .tmp/fflogs/timeline.json --level 70 --reference 1386,448,633
npm run test:fflogs
```

`--timeline` 接受 `normalizeFflogsTimeline` 输出的 JSON。`--reference` 依次为同步后的暴击、直击、信念，适用于缺少面板或希望比较指定面板的情况。未提供同步等级时，优先使用本人日志或已核对的绝境战同步等级。其他战斗缺少本人等级时需要指定。输出包含系数、实战 GCD、估档样本量、参考面板、属性变化情形以及留出点误差。

## 从动作时间轴计算威力

1. 对同一报告版本读完事件分页，按角色、宠物归属、包号、目标实例及快照时刻关联实际施放与命中。每次命中只取一次，持续伤害按实际跳数计。极限技、对友伤害和未命中的记录排除。技能权重独立于日志伤害数值，包括 FFLogs 为持续伤害生成的期望伤害字段。[FFLogs Report](https://www.fflogs.com/v2-api-docs/ff/report.doc.html)
2. 逐次使用固定版本 XIV in the Shell 的技能威力，并用客户端 ActionTransient 的等级分支校正同步等级下的差异。所有带身位奖励的动作统一按身位正确计算。日志里的奖励百分比用于识别连击是否成立，例如 90 级樱花缭乱断连时按背面 140 威力，连击时按背面 300 威力。武僧功力等职业资源仍按施放、状态、上传者可见的量谱与职业机制还原。范围攻击按实际目标数应用衰减，缺少主目标标识时将主目标增量均分到同一动作的各目标。状态转移和实际落点决定持续伤害、宠物与特殊技能的威力。物理职业使用职业自动攻击威力，自动攻击与持续伤害按相应速度属性修正。学者和绘灵法师的普攻基于力量、魔法技能基于精神或智力，须先换算成同一威力尺度。换算使用同步主属性与参考主手，缺少的属性取该等级及副本的基准，不从命中金额倒推。可输出的威力档为 70、80、90、100 级。[XIV in the Shell 源码](https://github.com/xivintheshell/xivintheshell/tree/573e6ac0343127d44d897b1b4dca453fb311da94/src/Game) · [XIVAnalysis 身位判断](https://github.com/xivanalysis/xivanalysis/blob/45333826d4092f32833938c04bfbbff63125411f/src/parser/core/modules/Positionals.tsx)
3. 只叠加角色自己施加、且影响自己或所属宠物输出的职业增益。自己的连环计按敌人及实例匹配，自身的必暴、必直、禁止暴直、概率增益分别结算一次。队友团辅、药水与副本增伤不提供威力倍率。实际日志仍保留玩家在当时队伍里打出的动作，估算基础暴直面板时剔除受对应概率增益影响的命中。对所有技能均共享通常暴直期望的职业，公共因子可直接约去，系数为 1、1。[官方职业指南](https://na.finalfantasyxiv.com/jobguide/battle/)
4. 武僧按同步等级的斗气特性、实际战技和斗气消耗技能威力估算暴击变化带来的额外消耗。范围战技按至少一个目标暴击计算。没有上传者量谱时，部分动作的精确资源不可观测，分析以职业状态和动作约束估计并显示诊断。拟合不会重新排整场战斗的循环。[武僧官方指南](https://na.finalfantasyxiv.com/jobguide/monk/)
5. 信念、暴击率、暴击伤害和直击率用领域整数公式。必直额外收益按直击属性产生并与信念相加。在参考面板附近扰动三项属性，以相对对数伤害拟合系数，约束至 0–10 并保留四位小数。若某项属性对整条时间轴始终是普通公共乘数，该项精确固定为 1。训练面板和留出面板分别按取整后的三项属性去重，两组互斥。留出面板维持总属性预算，报告均方根误差、最大误差，以及评分选中方案相对最佳方案的损失。小样本面板或旧补丁动作会带来额外不确定性。

学者和绘灵法师换算普攻时，优先从实际同步面板还原无小队加成的力量和魔法主属性。按五类队伍职能每类 1% 的取整规则反解，剔除极限技伪角色。资料不足时用同副本的无队伍加成参考装备并记录诊断。已复核的 67 份法系面板均能唯一还原，换用同副本参考面板时，四位小数的系数全数一致。[官方队伍职能加成说明](https://na.finalfantasyxiv.com/lodestone/topics/detail/330f2b280067d69d85b17831c66712a499e97484) · [XIVGear 面板公式](https://github.com/xiv-gear-planner/gear-planner/blob/3515071d29985aae7e8fbd9ae795d546d72a2ef5/packages/xivmath/src/xivstats.ts#L508-L515)

三份本人武僧量谱确认暴击斗气与强化义结金兰可以在同一次战技里各贡献一档。施放确认时计入暴击斗气，在实际落地附近计入义结金兰的固定斗气，五档及十档上限分别处理。对这三场的 31 次六合星导脚用本人量谱逐次复核，遮蔽量谱后有 22 次完全复原，余下使用当时能确认的最低斗气并标记估计。对团队资源的处理保留已执行的动作和可核实的资源状态，仅计算本人暴击变化对收益的影响。

对七场绝境战九个职业的全部 4,837 份入选角色时间轴做了逐人复核，共 3,965,008 次有效命中。固定每名角色实际用于拟合的参考面板，删除命中金额、FFLogs 估算金额及预期暴直率字段，另一次移除队友施加的状态和开场光环。武僧、龙骑士和武士有 121,150 次命中可以在保持连击或资源条件的同时翻转观测到的身位结果。各组改写均复现了原累计威力、命中诊断及四位小数系数。对同一份最终缓存离线重新择样与拟合，运行时预设、逐人来源与生成摘要的 SHA-256 全部一致。[样本、误差与校验值](绝境战系数样本/README.md)

## 面板与 GCD

本人同步面板优先。没有本人暴击或直击面板时，分别从至少 30 次无对应增益、无强制结果的本人命中估算概率，以 Wilson 95% 区间得到属性范围。样本不足时使用可见的同场同步面板。信念不能从命中率推断，使用同场面板中位数。批处理还可使用同副本职业组的已有实测面板，并记录提供参考的具体报告。组合区间端点重新拟合，输出的是面板变化情形下的系数范围。

非上传者常缺少技速或咏速。估档以 XIVAnalysis 的 GCD 动作、状态和 45 毫秒动作间隔分桶为基础，先消除每个动作当时的临时加速和特殊复唱长度。日志有可靠的开始咏唱时长时，优先拟合整数速度档。瞬发动作使用主峰附近的观测间隔。样本不足或主峰不集中时标记为未知。最后与领域共用同一实战 GCD 公式，按同步等级计入武僧、忍者、武士、蝰蛇剑士的常驻加速。手动选择、线上估档、搜索和分享回填采用同一口径。[XIVAnalysis 原算法](https://github.com/xivanalysis/xivanalysis/blob/45333826d4092f32833938c04bfbbff63125411f/src/reportSources/legacyFflogs/eventAdapter/speedStat.ts)

更新动作资料与运行盲估复核时使用以下命令。盲估先隐藏已知的本人速度，再与其准确面板档逐个比较。保留整个分布以便查看偏差，按读条时长和按起手间隔的结果可分别统计。

```powershell
git clone https://github.com/xivanalysis/xivanalysis .tmp/fflogs/xivanalysis
git -C .tmp/fflogs/xivanalysis checkout --detach 45333826d4092f32833938c04bfbbff63125411f
git clone https://github.com/xivintheshell/xivintheshell .tmp/fflogs/xivintheshell
git -C .tmp/fflogs/xivintheshell checkout --detach 573e6ac0343127d44d897b1b4dca453fb311da94
node scripts/fflogs/update-shell-potencies.mjs --check
node scripts/fflogs/update-gcd-actions.mjs
node scripts/fflogs/update-weaponskills.mjs
node scripts/fflogs/check-gcd-estimates.mjs --include-instant-uploaders --output .tmp/fflogs/gcd-check.json
```

生成战技表需要项目的 Lumina MCP 配置。实战预设的取样、分档和留一人验证见[绝境战样本与复现命令](绝境战系数样本/README.md)。战斗缓存留在本地，运行时预设和可复查的样本来源分别生成。

## 2026-12-01 盲测

对缓存和三场完整日志中的 489 个已知速度面板隐藏速度字段，再从动作恢复实战档。489 个均能分档，447 个完全一致，其余 42 个相差 0.01 秒。首次调校使用过的 93 个面板之外，396 个面板中 361 个完全一致，396 个都在 0.01 秒内。结果用于估计非上传者的分档不确定性，实际日志仍可能因动作稀少、掉线或持续卡 GCD 而难以估计。

| 观测方法 | 可比面板 | 完全一致 | 相差至多 0.01 秒 |
| --- | ---: | ---: | ---: |
| 咏唱时长 | 142 | 142 | 142 |
| 动作间隔 | 347 | 305 | 347 |

其中 347 个面板来自实际提取时间轴的排名角色，321 个完全一致。其余来自保留完整队友施放的宽范围缓存和三场完整战斗。用 `--fixture <完整战斗前缀>` 可将同结构的 `-report.json` 和 `-events.json` 加入上述复核。窄范围缓存仅验证采集时指定的角色。对同一批 514 场、561 个角色分别用原投影和窄投影回放，动作数、实战 GCD、两个系数、命中计数及诊断全部一致。

当前发布样本的诊断和参考面板变化情形见[预设来源数据](绝境战系数样本/sources.generated.json)。
