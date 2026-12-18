# 质量门禁

VibeTable 是仅支持 Windows 10/11 的桌面产品，同时包含 Python、Vue/TypeScript、Go 和 Windows/.NET。所有 GitHub 门禁统一在 Windows runner 上执行；单一必需检查覆盖从静态质量到真实发布构建/产品 smoke 的完整资格链，避免只测前端和 Python 就误判为可发布。

## PR 与 main 必需门禁

`plan` 完成后，`quick` 和 `prepare` 并行。可用 `uv run --frozen python -m qa.next --quick` 本地执行快速检查，覆盖 Ruff、版本与源码包、Go 格式与 vet、Grid 类型、Python/Web/.NET/Go 契约及一项 Go race 并发写入测试。快速层不产生候选资格报告。`required` 同时要求快速检查、完整候选分片及 CodeQL 成功。[CI 加速方案](ci-acceleration-plan.md)记录测量方法与并行边界。

PR 不强制附截图，包括 WPF/Web 可见改动；截图仅在有助于说明问题或用户明确要求时提供。既有自动化测试的截图证据仍按场景契约采集，行为验证和 CI 门禁保持不变。

`.github/workflows/ci.yml` 在 `pull_request` 和 `main` push 上运行单一 `required` job。workflow 只负责固定工具链和编排入口；项目阶段由 `.ci/project.json` 与 `scripts/automation_project.py` 定义，并依次 fail closed：

| 阶段 | 覆盖 |
|---|---|
| `bootstrap` | 锁定 Python、Node、Go 与 .NET 依赖及项目所需工具 |
| `quality` | 版本/包契约、Ruff、Pyright、mypy、Python 覆盖率、全部声明的 Node 项目、Go format/vet/test/build、.NET tests |
| `e2e` | 执行 `pr-e2e`，构建真实包并运行 `release.smoke` 产品场景与工作台资格检查 |
| `release_build` | 构建真实 Windows x64 离线发布包及 identity/checksum/SBOM |
| `release_smoke` | 并行执行 `qa/next.py --lane` 后聚合，覆盖 Go race、sidecar、升级/故障注入、WPF/WebView2 产品 E2E、包契约和最终只读 smoke |

CI 使用 `windows-latest` 与最小 `contents: read` 权限。PR 的同编号陈旧运行可以取消，`main` 运行使用唯一 run id，绝不互相取消。PR 会完整执行 release build/smoke，但不会上传正式候选；只有 `main` push 会把与 source SHA 绑定的固定名 `release-candidate` 保留 14 天。完整矩阵以严格分支保护要求的 `required` check 为权威；此设计参考 GitHub 官方文档（[status checks](https://docs.github.com/en/pull-requests/reference/status-checks) 与 [workflow artifacts](https://docs.github.com/en/actions/concepts/workflows-and-actions/workflow-artifacts)）。

本地改动先运行最小相关测试；涉及 PocketBase migration、mutation kernel、WPF/WebView2 生命周期、打包布局、升级、发布 identity、权限边界或原生文件能力时，合并前还应本地执行 `uv run python qa/next.py --ci --json-report build/qa/report.json`，并保留 QA 证据。

## CD

发布资格以当前候选的 lane 聚合门禁为权威：`qa/release_eligibility.py` 的聚合强制同一候选的十四个 lane 报告（core、quality、race-a 至 race-h、resilience、data-io、file-io、release）齐全、全部 stage 返回码为零、commit/artifactHashes/sourceHash/releaseCandidate 与当前候选一致，三个产品 E2E 分片（`product-e2e`、`product-e2e-data-io`、`product-e2e-file-io`）对当前 manifest 精确、不重复覆盖，smoke 必须携带 required-passed 的 WebView2 证据。Python、contracts、tooling、.NET 和 Web 检查在独立的 quality lane 执行，Go 与开发包构建/smoke 留在 core；24 个必需阶段不变。聚合成功且 quick 和 CodeQL 全部通过后 required 才通过；CD 只发布触发它的成功 main CI、同 source 的定稿候选。

版本 PR 质量段与 CD 发布前运行的 `uv run python scripts/automation_project.py release-evidence` 只核对[当前证据](e2e-performance.md#当前产品-e2e-证据)文档的一致性与真实性：source SHA、run、契约版本、结果与 manifest 引用必须相互一致，历史样本可以诚实保留 gap/changed，不要求文档差距为零，但谎报闭合或伪造覆盖仍会失败；该检查只比对文档元数据、可追溯 source 与差距声明，不访问 GitHub 验证 run 成功与否。生成器的 `--require-closed-evidence` 保留为可显式调用的严格审计选项。新增或变更场景后，建议尽快用成功主干样本刷新当前证据，不能只清空差距声明或重跑旧提交。

`.github/workflows/cd.yml` 有两个入口，但不重建候选：

1. 手动运行并选择 `patch`、`minor` 或 `major`，创建或刷新唯一的 `automation/release` 版本/changelog PR。
2. 该 PR 合并后，成功的 `main` CI 触发 publish job；它只下载触发运行上传的同一 source SHA 候选，验证 release plan 与资产身份，生成 provenance/SBOM attestation，然后直接发布正式、非草稿 Release 并同步镜像。

普通 `main` push 没有匹配 release plan 时，CD 作为成功哨兵退出而不发布。稳定版本基线同时考虑当前版本、稳定 tag 和已发布正式 Release；若已有稳定 tag 但没有正式 Release，则继续升到下一语义化版本，不删除或复用受保护 tag。不得手工提升版本、打正式 tag 或创建 Release。

## 当前阈值评价

- Python 85%：对核心 backend 合理，保持。
- .NET 覆盖率由 `.ci/project.json` 的 `quality.dotnet_coverage.projects` 集中管理。`uv run python qa/next.py --stage dotnet` 调用项目专属 `qa.dotnet_coverage`，使用固定 `coverlet.collector` 在测试会话结束时同步收集；旧 `/p:CollectCoverage=true` MSBuild 模式不再是质量入口。一次 solution 测试为 Desktop、Contracts、PreviewHost、Workspace、Infrastructure 与 DocumentDiff.OpenXml 分别提供唯一程序集 Include、runsettings 和本次独立结果目录。每份报告必须由该测试项目成功 TRX 的 collector 附件绑定，且恰含预期程序集；使用原始 covered/valid 整数逐程序集比较 line/branch 门槛，不先舍入、不跨程序集平均。测试非零退出、collector 错误、缺失或错绑报告均失败。新增 Coverlet 测试项目若未进入 source/test/solution 双向 inventory，质量入口会 fail closed。Contracts 只排除中央清单逐文件登记、由既有 generator 拥有且经 `scripts/automation_project.py contracts` 做 freshness/兼容性检查的 `Generated/*.g.cs`；排除模式、清单与磁盘中的生成文件闭集保持校验。全部手写源码仍进入分母，不增加 `SkipAutoProps`、属性排除或报告合并。
- Go 覆盖率由 `.ci/project.json` 的 `quality.go_coverage.groups` 集中管理。`core` 与
  `authority` 使用互不重叠的 `-coverpkg`、测试包清单、profile、JSON 报告和
  line/branch/diff 阈值；未知字段、空清单、重复或跨组重叠包、非法路径、缺失阈值及空
  line/branch 分母都会 fail closed。分析器固定按产品目标 `windows/amd64` 解析 build
  constraints，不把 `!windows` 源码计入分母。authority 组覆盖 `filehistory`、`restore`、
  `query`、`mutation` 与 Go `productrpc` adapter，并用 `./...` 汇集自测、跨包接口测试和
  integration 对这些包的覆盖。普通 Go 门禁与 authority 覆盖均从 `go list ./...` 发现完整包集，
  app 每阶段构建一次测试二进制，按实际发现的 Test、Example 和 Fuzz 默认 seed 分成至多两个
  Windows Job worker，保留默认包内并发，核对每项恰好一次开始及通过或明确跳过。自定义 TestMain
  或诊断环境变量会拒绝调度。两个 worker 共用一个从首次启动前开始的 10 分钟截止时间，
  并须证明各自 Job 为空。随后才按 Go 默认包并行运行其余包。余包和覆盖 core 的命令仅对既有
  Windows TempDir 清理失败判据重试一次。authority 在所有部分通过后合并 count profile，由原报告器
  计算阈值。两个进程分别初始化，覆盖计数可与单进程不同。每个测试包仍使用默认 10 分钟，
  两个完整阶段各有 15 分钟预算，包含发现、构建、所有测试及适用的报告。
  产品 E2E 仍由独立门禁执行。差异覆盖率以所选基线与当前 HEAD 的 Git merge-base 提交为准，
  报告记录该固定提交；保留工作区及未跟踪 Go 文件的差异，不计入仅在后续 main 上出现的改动。
- Web：现阶段以全量 Vitest + typecheck + production build 为主；建议后续在覆盖率稳定后按核心 service/store 设置增量阈值，不宜立即用全局高阈值阻断 UI 重构。
- Go race：价值高且成本显著。当前 GitHub PR 与 main 的完整 release smoke 会执行 `race-a` 至 `race-h`
  八条 lane；本地最小反馈可按改动风险只运行相关 Go 测试。普通包先分片再编译，app/workspacev2/integration 从同一 race 二进制发现并分配命名测试。每条 lane 以一个
  package worker 串行执行，避免无关进程挤占公式墙钟预算；八条 lane 并行，包内逐测试独立进程，不减少测试或关闭 race detector。
- 产品 E2E：必须作为发布证据，但依赖真实 Windows/WebView2 桌面会话，不伪装成 Ubuntu 单元门禁。
- 涉及真实系统剪贴板的产品 E2E 场景只在隔离环境执行：GitHub hosted runner 原生满足；本机复跑必须显式设置
  `VIBETABLE_NATIVE_CLIPBOARD_TESTS=1`（与 .NET 隔离剪贴板测试同一开关），且仅在剪贴板为空的专用隔离桌面上使用。
  未满足时场景在任何剪贴板探针或 bridge 请求之前 fail closed，不读写本机真实剪贴板。首次原生写入前由锁定
  Python ctypes 探针验证剪贴板全格式为空（对齐 .NET 隔离测试的 `ClipboardTextRestore.CaptureAsync`
  契约）；每次写入前后都用 `GetClipboardSequenceNumber` 与精确文本（不做空白归一）确认归属，收尾只清除
  已确认归属的状态。隔离桌面上探针与 Host 写不是事务：Host 写超时/失败可能已落地或在途，此时不因一时
  观察到空剪贴板而宣称已结算，保留内容并把 cleanup 记为不确定/失败；外部改动同样保留未知数据并如实
  失败。探针输出仅含布尔值、格式计数、序列号与错误标签，不携带剪贴板内容。

2026-07-31 的同机全量基线中，优化后的 Go race 覆盖 46 个有测试包、582 个命名
测试和 3 个无命名测试包，耗时 16.57 分钟；此前逐测试重复编译的远端基线为
69.12 分钟。若同规格 runner 连续三次超过 25 分钟，应先检查 package worker、
Go build cache 与临时二进制清理，不得通过跳过测试或放宽 race 门禁恢复速度。

历史基线：2026-08-04 在同机启用三个 package worker，并让 QA 继承 Go 默认 build cache 后，
完整 race 阶段为 815.219 秒（13.59 分钟），较两个 worker 报告的 994.422 秒下降
18.02%。该次覆盖 46 个有测试包、575 个当前源码命名测试和 3 个无命名测试包；
两个报告对应不同源码提交，数量只用于证明当次完整枚举，不能作为测试删减比较。

2026-08-24 的 authority 覆盖率基线使用最终四包 `-coverpkg` 和 `./...` 测试驱动采样
四份完整 profile；较低两份原始计数均为 line 4111/5502（74.72%）、branch
2104/3388（62.10%）。本机命令最终仅触发稳定性台账 V-06 已登记的随机 Windows
`TempDir RemoveAll` 清理错误，业务断言与 profile 均已完成；合并资格仍由 GitHub
`required` 的干净 runner 判定。门槛按较低样本减 1 个百分点后向下取整，固定为 line
73、branch 61；本次没有四包源码 diff，空 diff 的 100% 不作为实测基线，继续采用策略
阈值 90。

## 产品 E2E 稳定性与性能预算

产品 E2E 结果会记录场景总耗时、每次 WebView2 bridge 往返、`requestType`、稳定错误码、未完成请求，以及历史抽屉从点击到首屏时间。以下规则用于源码冻结与发布门禁：

当前 manifest 声明的场景、E2E selector tag 与双向映射由
[产品 E2E 能力索引](quality/product-e2e-capability-index.md)确定性生成。该索引不等同于
Host/runtime capability，也不表示场景已通过；只有与候选 source SHA 绑定的 `required` 产品报告
才是本次运行的通过证据。

`resilience` lane 会在 QA 临时目录清理前，把最新 `product-e2e-report.json` 交接到
`build/automation/lane-evidence/resilience`，并随 `ci-lane-resilience` artifact 上传；失败运行在报告
已经生成且可读取时还会附带有界的失败场景与 runtime 日志，不复制 workspace 数据库或无关通过
场景产物。成功 stage 若缺少有效的通过报告或复制失败，lane 会 fail closed 并保留 QA 临时证据。

- 任意未预期的 `operation.failed` 或场景结束时仍 pending 的 bridge 请求，直接判定场景失败；不能再用“稍后轮询成功”掩盖中途错误。
- 普通历史查询以 p95 500ms 为告警线、单次 2s 为硬上限；历史抽屉首屏以 p95 750ms 为告警线、单次 2s 为硬上限。
- sidecar 故障注入后的读取属于恢复性能：允许在宿主内等待最多 3s，但只重试仍由恢复控制器处理的 `history.queryRequested` 等幂等读取。`query.page` 已由 Go Product owner 处理，请求绑定原会话代际；转发不可用时直接失败，禁止重放到新 owner。写入、恢复应用等操作禁止自动重试。
- Node 驱动的防挂死时限默认为 180s，S35 为 480s，S39 的 seed 串行运行 S38 和 S14 后还要恢复修订，时限为 360s，resume 保持 180s；场景总耗时包含建表、导入、截图和故障注入，应与同场景历史基线比较，不能拿它替代用户交互延迟。
- 在累计至少 10 次同规格 Windows runner 数据前，p95 预算先作为报告/告警项；零 bridge 失败与零 pending 立即作为硬门禁。连续三次 p95 超线或相对稳定基线上升 50% 时再升级为阻断项。

当前实测基线与解释见 [E2E 性能基线](e2e-performance.md)。

冲突、校验失败等预期业务拒绝也必须携带原始 `requestId`。测试可以接受预期的
`table.editRejected`，但不能接受无法与请求关联的响应；后者会被视为 pending，
用于防止异步桥接层悄悄丢失完成信号。
