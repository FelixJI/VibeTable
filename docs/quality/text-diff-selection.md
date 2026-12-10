# #656 纯文本差异选型与测量

## 口径

2026-12-10 在同一台 Windows 11 x64（10.0.26340）、Intel Core i9-14900KF 主机运行，使用项目固定的 .NET SDK 10.0.401、运行时 10.0.12、Release x64。接受预算为单次比较 ≤2,000 ms，子进程峰值工作集 ≤256 MiB。

每个算法、规模及场景启动 3 个独立子进程，逐个运行。每个进程从相同规则生成 3,000 或 10,000 行的旧文本及新文本，包含中文、非 BMP 字符、ASCII 和空格，统一使用 LF。计时前执行 16 次带已知结果断言的 60 行混合比较。计时涵盖一次比较调用，结束后读取 Windows `PeakWorkingSet64`，该值包括进程启动、输入和预热开销。计时和峰值读数都在质量校验及 JSON 输出之前。父进程在 15 秒终止该样本并记录超时。

基线取 `7e22f738`，改进版取 #656 的本地 Release 构建。基线和改进版均从同一 UTF-8 内容的可重开内存流调用公共 `DocumentDiffEngine.CompareAsync`，包含字节判等、解码、行差异以及 DTO 构造。生产协调器还要物化修订、确认输入稳定、写入变更索引和交付分页或报告，这些桌面端成本在本次测量范围之外。DiffPlex 从等价 Unicode 字符串调用 `CreateLineDiffs`，使用区分空白与大小写的行比较，计入分词、对齐和原生差异块构造。其结果中没有产品 DTO、片段截断、警告、覆盖语义或可取消的公开比较入口。读取 DiffPlex 的原生块和输入行来校验质量的时间在双方计时之外。

候选取 NuGet 官方 `DiffPlex 1.9.0`，下载自官方 CDN。实际包的 nuspec 声明 Apache-2.0，源码 commit 为 `3cb6415c331a0af2f2686154cb77169ef29b63ce`，选用其无传递依赖的 `net6.0` 程序集。官方源码实现使用 Myers 最短编辑序列的双向对角线搜索。QA 项目锁定该版本。[NuGet 包](https://www.nuget.org/packages/DiffPlex/1.9.0)，[对应版本算法实现](https://github.com/mmanela/diffplex/blob/3cb6415c331a0af2f2686154cb77169ef29b63ce/DiffPlex/Differ.cs)

## 数据与质量

| 场景 | 预设组数 | 预设新增 / 删除行 |
| --- | ---: | ---: |
| `insert` | 3 | 6 / 0 |
| `delete` | 3 | 0 / 6 |
| `edit` | 3 | 6 / 6 |
| `mixed` | 15 | 10 / 10 |
| `rewrite` | 1 | 3,000 / 3,000 或 10,000 / 10,000 |
| `repeated` | 15 | 10 / 10 |
| `dense-repeated` | 750 或 2,500 | 2,250 / 2,250 或 7,500 / 7,500 |

单类增删改覆盖开头、中间和末尾邻近位置，混合用例将插入、删除和替换分布在文档各处。重复用例的旧内容按 17 行循环，稀疏用例使用相同混合编辑，稠密用例保持每组 4 行中的第一行并替换其余 3 行。全改用例由两组完全不同的行组成。

逐组检查旧侧 0 基行号、变更类别、两侧变更文字和完整结果回放，对显式省略的片段另校验文本前缀。三个版本各完成 42 个样本，均未超时。

| 实现 | 两种规模的稀疏编辑（30 次） | 两种规模的全改和稠密重复（12 次） |
| --- | --- | --- |
| 基线 | 全部 `Changed`，无行数、定位或片段 | 同样全部 `Changed`，触发 `4,000,000` 个 LCS 单元格上限 |
| DiffPlex | 组数、行号、类别、片段和增删行数全部精确匹配，完整回放通过 | 仍精确匹配。全改各 1 组；稠密重复分别 750 和 2,500 组，完整回放通过 |
| 改进版 | 组数、行号、类别、片段和增删行数全部精确匹配，完整回放通过，覆盖为 `Covered` | 全部 `Changed`，增删行数未知、零组，覆盖为 `NotCovered` 且 `truncated=true`，同时返回 `PartialCoverage` 和 `ResultTruncated` |

以改进版为例，3,000 行单类用例在旧侧索引 1、1500、2997 全部定位准确。混合用例在 187、375、562 分别找到插入、删除和替换，其中索引 562 的删除片段为 `原始行 00562  文件比较 🧪 data`，插入片段为 `新内容 00562-00000  edited 🧩`。10,000 行混合用例对应的前三个索引为 625、1250、1875。

## 耗时与峰值工作集

表内每格依次为 3 次耗时中位数 / 最大耗时（ms）/ 最大峰值工作集（MiB）。

| 旧文本行数 | 场景 | 基线 | DiffPlex 核 | 改进版 |
| ---: | --- | ---: | ---: | ---: |
| 3000 | insert | 0.630 / 0.646 / 36.320 | 1.347 / 1.378 / 30.676 | 1.394 / 1.409 / 35.742 |
| 3000 | delete | 0.659 / 0.686 / 36.031 | 1.434 / 1.474 / 30.582 | 1.544 / 1.548 / 35.758 |
| 3000 | edit | 0.684 / 0.717 / 36.113 | 1.400 / 1.426 / 30.516 | 1.439 / 1.463 / 35.750 |
| 3000 | mixed | 0.675 / 0.788 / 36.082 | 1.366 / 1.418 / 30.723 | 1.545 / 1.555 / 35.520 |
| 3000 | rewrite | 0.734 / 0.756 / 37.062 | 16.006 / 16.452 / 31.832 | 2.145 / 2.171 / 36.473 |
| 3000 | repeated | 0.627 / 0.628 / 36.059 | 1.206 / 1.219 / 30.438 | 1.451 / 1.472 / 35.465 |
| 3000 | dense-repeated | 0.645 / 0.654 / 37.082 | 23.573 / 23.663 / 31.887 | 2.410 / 2.469 / 37.047 |
| 10000 | insert | 1.566 / 1.682 / 39.418 | 8.679 / 8.689 / 35.531 | 3.478 / 3.673 / 38.188 |
| 10000 | delete | 1.653 / 1.704 / 39.219 | 8.437 / 8.704 / 35.277 | 3.638 / 4.306 / 38.316 |
| 10000 | edit | 1.641 / 1.651 / 39.227 | 9.428 / 9.914 / 35.285 | 3.770 / 3.787 / 38.020 |
| 10000 | mixed | 1.631 / 1.722 / 39.398 | 9.648 / 9.900 / 35.473 | 2.747 / 2.968 / 38.156 |
| 10000 | rewrite | 1.818 / 1.827 / 42.812 | 161.452 / 162.685 / 43.484 | 3.391 / 3.393 / 42.402 |
| 10000 | repeated | 1.709 / 1.996 / 39.367 | 8.819 / 8.883 / 34.051 | 3.473 / 3.806 / 38.133 |
| 10000 | dense-repeated | 1.710 / 1.858 / 43.223 | 200.966 / 201.057 / 39.371 | 3.581 / 3.719 / 42.762 |

## 选择

采用内置的有界行对齐。小输入保留既有 LCS 和相同行的选择顺序。超过矩阵上限时先裁去共同首尾，剩余区间适合小矩阵时仍用 LCS，否则使用有界 Myers 搜索。搜索按 128 个插入或删除操作、250,000 次行比较设限并检查取消，耗尽预算时返回显式的覆盖状态和警告。

改进版在所有样本的最大耗时为 4.306 ms，最大峰值为 42.762 MiB，两项均低于预算；它让基线原本无法定位的稀疏编辑恢复精确细节。DiffPlex 的全改和稠密重复样本也都低于 2 秒、256 MiB 的接受预算，最大耗时为 201.057 ms，最大峰值为 43.484 MiB，并能完整定位压力用例。直接接入其公开 API 需要另外解决 in-process 取消与工作量上界，以及产品片段、覆盖、警告和分页输出。此次选择保留产品的有界执行、取消语义和现有输出契约，并接受大范围全改或稠密重复可能只报告文件已变化。测量支持该主机、这批合成输入和本次算法入口的判断。

## 复测

从包含 [QA 测量入口](../../qa/text-diff-selection/Program.cs) 的仓库根目录运行。设 `$baselineTree` 和 `$improvedTree` 为两份源代码的绝对路径，`$dotnet` 为项目 SDK 10.0.401 的 `dotnet` 命令或绝对路径。基线源代码需检出 `7e22f738`。使用独立的开发输出及包缓存。

```powershell
$root = (Get-Location).Path
$run = Join-Path $root 'build/qa/text-diff-selection'
$feed = (New-Item -ItemType Directory -Force (Join-Path $run 'feed')).FullName
$env:NUGET_PACKAGES = (New-Item -ItemType Directory -Force (Join-Path $run 'nuget')).FullName
curl.exe --fail --show-error --silent -o (Join-Path $feed 'DiffPlex.1.9.0.nupkg') https://globalcdn.nuget.org/packages/diffplex.1.9.0.nupkg
if ($LASTEXITCODE) { throw '获取官方 DiffPlex 包失败' }

$project = 'desktop/src/VibeTable.Workspace/VibeTable.Workspace.csproj'
$harness = 'qa/text-diff-selection/TextDiffSelection.csproj'
$built = @{}
foreach ($target in @(
    @{ Label = 'baseline'; Tree = $baselineTree },
    @{ Label = 'improved'; Tree = $improvedTree }
)) {
    $workspaceOut = Join-Path $run "$($target.Label)-workspace"
    $harnessOut = Join-Path $run "$($target.Label)-harness"
    & $dotnet build (Join-Path $target.Tree $project) -c Release --artifacts-path $workspaceOut --source $feed
    if ($LASTEXITCODE) { throw "Workspace 构建失败 $($target.Label)" }
    $workspace = Join-Path $workspaceOut 'bin/VibeTable.Workspace/release/VibeTable.Workspace.dll'
    & $dotnet build $harness -c Release --artifacts-path $harnessOut --source $feed "-p:WorkspaceDll=$workspace"
    if ($LASTEXITCODE) { throw "QA 构建失败 $($target.Label)" }
    $built[$target.Label] = Join-Path $harnessOut 'bin/TextDiffSelection/release/TextDiffSelection.dll'
}

& $dotnet $built.baseline matrix baseline workspace | Set-Content -Encoding utf8 (Join-Path $run 'baseline.jsonl')
& $dotnet $built.baseline matrix diffplex diffplex | Set-Content -Encoding utf8 (Join-Path $run 'diffplex.jsonl')
& $dotnet $built.improved matrix improved workspace | Set-Content -Encoding utf8 (Join-Path $run 'improved.jsonl')
```

若要单独核对产品对 10,000 行稠密重复的预算行为，可在上述构建后运行以下两条命令。基线返回 `Changed` 且没有详细结果，改进版返回本记录所列的覆盖状态和警告。

```powershell
& $dotnet $built.baseline sample baseline workspace dense-repeated 10000 1
& $dotnet $built.improved sample improved workspace dense-repeated 10000 1
```

JSONL 每行记录同一次独立进程样本，含超时或错误、计时、峰值工作集、覆盖、截断、组数、定位、片段匹配和回放结果。每个场景最多保留前 6 组的行号及两侧样例，完整组参与匹配统计。
