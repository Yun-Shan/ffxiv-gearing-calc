# 复审复算入口

对应 [2026-12-12 复审稿 D1–D8](../权重表通用性与首版文档审阅（2026-12-12复审）.md#new)。从包含本目录的仓库检出运行。实验基线为 `96201230f2560a33c9853df7ed8a3b53cbce6230`，所需归档和游戏数据见[上级目录](../README.md)。只运行可信的固定版本代码。无需 FF Logs 凭据。

以下示例在项目根使用同一 PowerShell 会话，直接读取 [01 上界目录](../01%20最优配装与评分/axis-search-bounds-repro/)和 [02 时序目录](../02%20预设研究（暂存）/axis-gcd-repro/)。目录校验按相对路径排序，对路径的 UTF-8 编码、零字节和文件 SHA-256 的原始字节依次求 SHA-256。旧 ZIP 输入仍按原归档校验。Python 使用 3.11 以上，保持断言开启。候选及直接求解在 Node 26.13.1 复跑。完整上界复现另需支持有符号 128 位整数的 g++。依赖及环境见各子目录说明。

**时序实验请使用 Node 24.24.0。** 原归档加载器使用 `stripTypeScriptTypes` 的 `transform` 模式。实测 Node 26.13.1 在这一步报错，Node 24.24.0 通过五组回放和标签统计核对。以下示例在 PATH 中查找对应版本。若未加入 PATH，可直接将 `$timingNode` 设为本机该版本 node.exe 的完整路径。

## 直接验证

```powershell
$reviewRoot = (Resolve-Path -LiteralPath 'docs/research/2026-12-11 固定预设与最优配装').Path
$review = Join-Path $reviewRoot '04 复审复算'
$bounds = Join-Path $reviewRoot '01 最优配装与评分/axis-search-bounds-repro'
$gcd = Join-Path $reviewRoot '02 预设研究（暂存）/axis-gcd-repro'
node "$review/candidates/verify.mjs"
python -B -X utf8 "$review/buffs.py" .
python -B -X utf8 "$review/scores/verify.py" docs/research $bounds
$timingNode = Get-Command node -All -CommandType Application | Where-Object { (& $_.Source --version) -eq 'v24.24.0' } | Select-Object -First 1 -ExpandProperty Source
if (-not $timingNode) { throw '请为 $timingNode 指定 Node 24.24.0 的可执行文件路径' }
python -B -X utf8 "$review/timing/run.py" . $gcd $timingNode
```

- 第一条由仓库领域入口重建 420 份食物，比较自动与指定食物、两种武器间隔与支配开关，输出可与 `candidates/results.json` 对照。指定食物通过领域配置传入。脚本调用 `python` 读战士包内 JSON。
- 第二条读战士包，输出技巧、探戈、表项数、A 与 B 的精确 DPS、分差。两张面板取自战士旧版 459 行投影中的零基行 301 和 133，按归档 100 击切换数值增益。
- 第三条读取 JSON，独立核对 21 职与战士 459 行，见 `scores/README.md`。第四条重算五组同档实物及原有统计，见 `timing/README.md`。

## 复算扩池投影并交给 HiGHS

以下操作写工作目录，请用新的目录名。先从原上界包重新产生两个文件。两者均按归档原顺序和末尾换行校验，Windows 换行归一到 LF。

```powershell
$repoRoot = (Get-Location).Path
$workPath = (New-Item -ItemType Directory -Path ".tmp/review-$(New-Guid)" -ErrorAction Stop).FullName
Push-Location $workPath
try {
    python -B -X utf8 -c "import os,sys,runpy; os.environ.update(TMP=os.getcwd(),TEMP=os.getcwd(),TMPDIR=os.getcwd()); sys.argv=sys.argv[1:]; runpy.run_path(sys.argv[0],run_name='__main__')" "$bounds/war-recert.py" $repoRoot "$repoRoot/docs/research/战士2.47完整装备池复核包.zip"
    if ($LASTEXITCODE -ne 0) { throw '战士投影复算失败' }
} finally {
    Pop-Location
}
python -B -X utf8 "$review/scores/verify.py" docs/research $bounds --complete "$workPath/complete.txt"
python -B -X utf8 "$review/highs/run.py" --repo . --bounds $bounds --wide "$workPath/wide.txt" --out "$workPath/highs"
```

对照 `scores/expected.json`、`highs/expected.json`。前者用 18,918 行做离线核查，后者读取 542 行边际输入并用模型求解。两条路径的工作量不能相加成一次生产搜索。直接求解另需 NumPy 和 SciPy，见 `highs/README.md`。

## 复审稿末尾的交叉验证

`cross.py` 与复审稿内脚本一致。沿用上一步生成的 `complete.txt`，在本次工作目录内单独提取两份归档。脚本会写入 `compression.json`，末行显示核对的面板数和冠军行号。

```powershell
$cross = (New-Item -ItemType Directory -Path "$workPath/cross" -ErrorAction Stop).FullName
python -B -X utf8 -m zipfile -e docs/research/全职业同轴配装复核包.zip "$cross/roster"
python -B -X utf8 -m zipfile -e docs/research/战士2.47完整装备池复核包.zip "$cross/war"
Push-Location $cross
try {
    python -B -X utf8 "$review/cross.py" "$bounds/compress.py" ./roster ./war "$workPath/complete.txt"
} finally {
    Pop-Location
}
```
