# VibeTable PR 影响范围与全量门禁对照

2026 年 12 月 4 日。影子计划用于衡量采用定向门禁的影响。当前 PR 的 CodeQL、quick、prepare、14 个分片、24 个资格阶段和 `required` 仍然全量执行。合并与发布继续使用现有门禁。

## 如何观察新 PR

`CI impact shadow` 是 CI 工作流中的独立只读 job，单向等待 `required` 后采集同一 run、同一 attempt 的结果。它不参与 `required` 或 CD 的依赖，失败会留下诊断。报告记录当前合并预览的两个父提交，以及 PR 三点差异和实际合并差异的路径并集；重命名两端和删除文件都计入。日常观测使用 base 提交中的映射。首次引入观测器的同仓 PR 使用原有全量策略作为比较基准，外部 PR 在 base 已有观测器后开始取样。

影响规则位于 `qa/ci_impact.py`。规则只对核对过的源码、调用方及其测试缩减计划；共享协议、数据权威或隔离、恢复更新、依赖、CI、发布、未知路径和空差异均按全量估算。阶段与产品分区复用 `qa/release_eligibility.py`，场景按当前 manifest 的能力标签选择。每个计划保留版本及源码包检查，包内工具、真实产品旅程等依赖会引入候选。prepare 的小规模 workbench 和五个 `release.smoke` 旅程与各专项分片分别计量。当前只计算将要选择的检查，使用同一轮实际全量 CI 作参照。

每轮将 `attempts.json` 和 `comparison.json` 保存在 `ci-impact-shadow-<attempt>` artifact，GitHub job summary 展示选择与差异。影子 job 运行时自己的耗时和整次 workflow 的最终结论还未产生。要补齐最终数据，在能访问该仓库的 gh 环境运行下列命令，输入该轮下载的 `attempts.json`。若运行被关闭 PR 的事件取消或 API 无法提供完整证据，该次数据保留为缺口。

```powershell
uv run python -m qa.ci_impact_observe --refresh build/ci-impact-shadow/attempts.json --output-dir build/ci-impact-shadow/final
```

#644 的首次影子任务实际占用 Windows runner 46 秒。同步到 #635 后，data-io 分片失败，影子任务占用 75 秒。采集时 GitHub 尚未提供该 job 的日志，报告将其标为归因未明。运行结束后用上面的命令刷新，报告识别出 S02 的基础设施超时、S35 的原生文件选择器失败，以及由上游失败引起的 `required` 失败。统计漏检时应使用刷新后的结果。[首次影子任务](https://github.com/FelixJI/VibeTable/actions/runs/47320332066/job/145049047733) · [失败轮次](https://github.com/FelixJI/VibeTable/actions/runs/47343185526/job/145087069821)

## 最近 30 天的汇总

现有每周 CI 定时任务同时运行只读的 `impact-history`。它不依赖 PR 的代码执行环境，不参与 required 或 CD。单次 PR 影子报告与周报保留 35 天。执行下列命令可手工采集，或直接重放保存的输入。

```powershell
$env:GITHUB_REPOSITORY = 'FelixJI/VibeTable'
uv run --frozen python -m qa.ci_impact_history
uv run --frozen python -m qa.ci_impact_history --input build/ci-impact-history/history.json
```

周报从已完成的 PR CI 中排除整体 skipped 的运行，按 run 和 attempt 读取对应的影子 artifact。只读取压缩包内单个受限大小的 attempts.json。核对仓库、run、attempt 和 head 后，向 GitHub 刷新 job 与失败证据。过期、缺失或无法核对的报告计入 unavailable。历史路径使用当前规则重算，legacy_full 仍保留原全量基线。报告只用于观测。

- `history.json` 保存可离线回放的输入。`report.json` 包含回退原因及具体路径、Windows runner 时间、取消时完成的检查、同一 run 重跑转绿的 job 和证据缺口。`summary.md` 给出汇总。重跑转绿只说明结果发生变化，不能据此认定根因。GitHub 有时给沿用任务分配新 job ID 和 attempt 编号。重跑开始前已完成的任务标为 carried_forward，保留门禁证据且不重复累计时间。
- `quick` 记录从 run 启动至快速任务成功或失败的时间。`first_failure` 记录首个非聚合任务失败的时间。缺少 run 起点时从最早可计量的任务开始计算。成功耗时只取证据完整的首轮。真实门禁与整轮结论不符的情况单列。
- 合批模拟只取有 quick 实测的普通 PR，每个 PR 取最近一次符合条件的首轮成功样本。按 UTC 日分组，比较逐 PR 全量成本与逐 PR 快速检查加当日一次平均全量成本。只模拟 PR 侧，不包含 main、集成冲突和额外重跑。缺少快速层实测时不估算净收益。
- 12 月 18 日补入已核对的 Go 导入匹配、查询计数及对应测试。该路径仍预测完整 Go、跨栈契约和全部产品场景。未知文件、共享协议和敏感路径继续回退全量。[近期结果与并行边界](../ci-acceleration-plan.md)另列。

## 20 次历史回放（12 月 4 日规则）

以下表格记录当时的策略。用 12 月 18 日的规则重放同一份输入时，#643 从全量回退变为专项命中，仍检出 Go 差异覆盖率失败。定向 12 次，全量 8 次，可省 3,418.68 runner 分钟，潜在漏检和归因未明各 1 条。

样本覆盖 15 个 PR、20 个不同的 run/attempt，含 10 次成功和 10 次失败。除了 #625–#631 的首轮成功记录，还单独纳入 #625–#628 后续 run 的第 1 次失败尝试，以及发布、插件、多栈变更和已知故障对照。#643 的 base 是另一个开发分支。每条变更范围通过历史 checkout、PR head、当时的 base 和合并预览核实；同一个 PR 的最终文件列表不能替代早期尝试。冻结数据保留每个 job 的平台标签、起止时间、结论、ID 和失败证据来源。[回放输入](ci-impact-shadow-attempts.json)

| 预测 | 尝试数 | 实测 Windows runner 分钟 | 预计可整项省去的 job 分钟 |
|---|---:|---:|---:|
| 定向 | 11 | 4,963.00 | 3,404.93 |
| 全量 | 9 | 4,422.30 | 0.00 |
| 合计 | 20 | 9,385.30 | 3,404.93（36.28%） |

427 条原始 job 记录中有 426 条可计执行时间，1 条 skipped。#626 的 prepare 失败，后续矩阵没有实例化；按实际记录计费时间，不外推 14 个分片。这里的分钟是已结束 Windows job 的执行时间之和，包含 job 内的 setup，排除启动前排队；不是账单金额或端到端墙钟降幅。混合分片只要还有一项需要执行就全额保留，候选成本保守计算。历史没有影子 job 或未来拆出的快速检查实测开销，所以 36.28% 是这个特选样本的可移除整项工作量，不能作为净提速承诺。首次有效反馈时间需待实际拆分检查后测量。

| 分类 | 证据数 | 解释 |
|---|---:|---|
| 定向计划能覆盖 | 2 | #625 的 S35 原生文件选择器超时；#626 在 prepare 的 `release.smoke` 中 S08 失败。[S35](https://github.com/FelixJI/VibeTable/actions/runs/47130106637/job/144351882565) · [S08](https://github.com/FelixJI/VibeTable/actions/runs/47177835661/job/144509442941) |
| 全量回退覆盖 | 4 | #599 的 S42、#613 的 S39、#638 的 Python 质量测试及 #643 的 Go 差异覆盖率。它们不能证明定向选择的召回率。[S42](https://github.com/FelixJI/VibeTable/actions/runs/46159174356/job/141027736138) · [S39](https://github.com/FelixJI/VibeTable/actions/runs/46318678318/job/141527551323) · [Python](https://github.com/FelixJI/VibeTable/actions/runs/47048245587/job/144142013073) · [Go](https://github.com/FelixJI/VibeTable/actions/runs/47260073695/job/144813705777) |
| 潜在漏检 | 1 | #628 修改 Python 导出与测试，定向计划会省去 Go race。当轮 `race-a` 的 `TestInvoiceAuthorityTypedScopeAndContractRelations` 检出了 PocketBase 连接池未释放；日志未证明 Python 改动导致此断言失败，也未显示 race detector 告警。[失败 job](https://github.com/FelixJI/VibeTable/actions/runs/47228628458/job/144700006664) |
| 归因未明 | 1 | #634 的 file-io 在产出阶段报告前超时，无法确定具体测试或场景。[失败 job](https://github.com/FelixJI/VibeTable/actions/runs/47143109249/job/144396410472) |
| 基础设施 / 上游派生 | 4 / 10 | 分开计入 runner/下载/执行器故障与 `required` 对上游失败的传播。成功样本只支持成本估算。 |

#628 的 `race-a` 在同一合并预览 `9969b138` 上重跑了同一个 Go 测试并通过。该 PR 只改动 Python 导出服务及两份 Python 测试。Go 测试在独立进程中创建和清理 PocketBase，未调用导出服务。本次保留该条潜在漏检记录，继续观察 Go 夹具的清理失败；现有证据不足以为 Python 导出路径增加 Go race 依赖。[同提交重跑](https://github.com/FelixJI/VibeTable/actions/runs/47228628458/job/144738022061) · [PR 文件](https://github.com/FelixJI/VibeTable/pull/628/files)

## 用当前策略重放历史输入

在仓库工作树中运行以下命令。历史输入与失败证据已冻结，无需下载发布附件、CI artifact 或登录 GitHub。可在 `comparison.json` 中逐个查看阶段、语言、场景、每个 job 的时间与处理方式。

```powershell
uv run python -m qa.ci_impact_replay --input docs/research/ci-impact-shadow-attempts.json --json-report build/ci-impact-shadow/historical.json
```
