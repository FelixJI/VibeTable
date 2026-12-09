# 字段描述 Product catalog 准入资格

## 当前组合与历史边界

现有 PR293 将本地 catalog 准入、字段描述 Go owner 和快照 Go owner 合并为完整 schema.query 只读意图。
当前组合为 19 Go / 82 Python / 2 Host，共 103，field.settings.describe 已在本地改为 Go owner。
以下准入阶段和主干同步阶段记录描述当时的 Python owner，不是最终组合状态；保留原验证与失败证据。
最终组合产品资格和交付状态见 [字段描述](field-settings-describe.md) 与 [快照校验](query-validate-snapshot.md)。

## 准入阶段意图与边界

`field.settings.describe` 已是公开的只读 typed 入口，但原来依赖 Host 的 `Workspace` 分类固定走
Python，未纳入 Product 的封闭 owner/audience policy。Python 的历史排除集合也把它称作
Workspace catalog 项；实际 Workspace RPC registry、policy 和 59 方法 manifest 均不包含它。

本切片只把此方法纳入 Product catalog，新增 `workspace` scope、`rendererPublic` audience、
`schema.query` capabilityId 和 `read` effect，该阶段 owner 仍为 `pythonBff`。
`schema.query` 与既有 schema 描述/读取能力对应；这是新声明，不是从 Workspace manifest 复制的旧值。

Host 使用正常的 Product policy 准入，缺失 policy、非公开 audience 或不可用 transport owner 时拒绝。
Python 参数模型、业务 handler、现有 sidecar REST 及有效请求的返回语义保持原契约。
另外五个历史 Field typed 入口继续原路由；真实 Workspace manifest 无需扩展。

这项变更独立完成封闭策略覆盖。Go owner 迁移还必须完成 producer、Python 专属执行路径退役、
无 fallback 的 Host 接线、真实新构建字段助手场景和 fresh CI，不能引用本项作为 Go 执行资格。

## 验证记录

实施基线：`main@187390c7250a4c1896f7b2c78c83d5cdc80f91f4`。

- Product catalog 的新增 case 必须由生成器产生，并使用完整字段描述结果契约；其余 case 的输入与结果语义保持不变。
- 生成的 Product manifest、Python/Go/TypeScript 适配和 inventory 必须一致；Go 注册集合保持原样。
- 聚焦 Python、Host、Go、Web 验证结果见下表；保留首轮失败，不把定向复验写成全组重跑通过。
- 独立 Standards/Spec 的完整源码及最终测试/文档增量均无遗留发现；最终 fresh CI、squash 和合并后 CI/CD 尚待完成。

本项不改变 UI 表现，不声称新增 Go 端产品场景已完成。

## 本地结果

复用已有 uv 环境、固定 .NET 10.0.400、Node 24.19.0、Go 与依赖缓存。
新 worktree 只执行一次 `dotnet restore desktop/tests/VibeTable.Desktop.Tests/VibeTable.Desktop.Tests.csproj --locked-mode --artifacts-path build/dotnet`，通过；未改依赖或 lock。

| 范围 | 结果 |
| --- | --- |
| Python Product catalog/policy/inventory、Workspace manifest、PocketBase Product 适配 | 68 passed，2.23s |
| 三个正式生成器的新进程 `--check` | 全部通过 |
| 4 个相关 Python 文件 Ruff check/format | 通过 |
| CI 声明的 backend Pyright 范围 | 0 errors |
| Host 首组六类 | 109 passed / 1 failed / 0 skipped；657ms |
| 修正后的 Host invoker 类及新增覆盖的 Product manifest 类 | 20 passed / 0 failed/skipped；200ms |
| Go 首组 capability / dispatcher | capability 失败于旧总数102；dispatcher 通过0.703s |
| 修正后的 Go capability 包 | 通过0.210s，完整 Python descriptor 与原15个Go集合均成立 |
| Web generated capability 与 hostBridge | 2 files / 35 tests passed，1.64s |

Python 命令：

```text
uv run --frozen --no-sync python -m pytest tests/contract/test_product_contracts.py tests/contract/test_product_rpc_capability_policy.py tests/contract/test_product_runtime_inventory.py tests/contract/test_workspace_rpc_capability_manifest.py tests/backend/adapters/test_pocketbase_product_rpc.py -q --no-cov
uv run --frozen --no-sync python -m contracts.v2.generate_product_rpc_catalog --check
uv run --frozen --no-sync python -m contracts.v2.product_rpc_capability_policy --check
uv run --frozen --no-sync python -m contracts.v2.generate_workspace_rpc_capability_manifest --check
```

Host 两次均使用 `dotnet test desktop/tests/VibeTable.Desktop.Tests/VibeTable.Desktop.Tests.csproj --configuration Release --no-restore --artifacts-path build/dotnet`，
首轮 filter 为 `FullyQualifiedName~ProductDataRpcRegistryTests|FullyQualifiedName~ProductRpcRouteSelectorTests|FullyQualifiedName~WebMessageRouterTests|FullyQualifiedName~WorkspaceSessionEnvelopeFilterTests|FullyQualifiedName~ProductDataRequestControllerTests|FullyQualifiedName~HostProductRpcInvokerTests`；
修正后 filter 为 `FullyQualifiedName~HostProductRpcInvokerTests|FullyQualifiedName~ProductRpcCapabilityManifestTests`。

Go 在 sidecar 执行 `go test ./internal/contracts/productcapabilities ./internal/productrpc`，修正后只执行
`go test ./internal/contracts/productcapabilities`。Web 在 desktop/web-grid 执行
`npm run test -- src/contracts/generated/productRpcCapabilities.test.ts src/bridge/hostBridge.test.ts`。

Host 首次失败来自旧测试仍以 describe 作为无 Product policy 的遗留入口：新实现正确拒绝，Python WriteCount 为0而旧预期为1。
修正将遗留入口改为仍支持的 recycleBin.list，保留 WriteCount=1，并新增 describe 缺 policy 不发送及完整有效结果成功的契约。
Go 首次失败来自 catalog 总数断言仍为102；修正为103并验证新增 descriptor 的全部字段，原 Go owner 集合不变。

额外将 Pyright 扩展到 catalog generator 时出现4处旧函数类型错误；对 HEAD 原文件执行同一检查也为相同4错。
这些不在本次新增 import/result spec 行，未混入独立类型修复，也未把该扩展检查写成通过。

catalog 首次生成存在旧派生 owner 集合与新排除集合的自举依赖；本地一次进程加载旧模块后调用原生成器完成准入，
随后正式 policy 生成和三个独立新进程检查通过。没有放宽生产差集守卫或手工编辑派生物。
解析比较证实其余102个 case 仅原生成器的信封编号顺延，嵌套 ID、输入、结果、schema及错误语义均不变。

本地日志保存在 `build/admit-*` 与 `build/field-settings-catalog-*`；不提交缓存或构建物。
本项未重建或运行完整产品包，完整构建/E2E 门禁由最终 PR fresh CI 执行，仍为待完成。
## 同步已合并 Lookup 主线后的增量验证

本段基于原准入提交 `67414ddda53f63ea5b2298a2b5d0379eff60e8e9` 正常合入
`main@f1fb4a2a906fc1e2d0e3518cea7dde062d18946e`。前述 15 Go 历史结果保持为来源证据；
当前闭集由正式 policy 生成器确认为 **17 Go / 84 Python / 2 WPF Host，总数 103**。
新增的两个 Go owner 是 main 已交付的 `lookup.query`、`lookup.valuePage`；
`field.settings.describe` 仍为 Python/read/workspace/rendererPublic/schema.query。
与该 main 比较，`sidecar/internal/app` 没有差异，未引入字段描述 Go adapter，也未修改其他五个遗留 typed 入口。

仅出现两个冲突：Go 派生 owner map 由正式生成器重建；Python owner 数量断言从两侧历史数字合成为84。
Host 自动合并保留 Field Product policy 准入及两类 Lookup Go 路由覆盖。没有重新构建环境或完整产品包。

本次命令与结果（复用既有 UV、Go、.NET cache 和已完成 locked restore）：

```text
uv run --frozen --no-sync pytest tests/contract/test_product_contracts.py tests/contract/test_product_rpc_capability_policy.py tests/contract/test_product_runtime_inventory.py tests/contract/test_workspace_rpc_capability_manifest.py tests/backend/adapters/test_pocketbase_product_rpc.py -q --no-cov
# 69 passed，1.96s
uv run --frozen --no-sync python -m contracts.v2.product_rpc_capability_policy
uv run --frozen --no-sync python -m contracts.v2.product_rpc_capability_policy --check
uv run --frozen --no-sync python -m contracts.v2.generate_product_rpc_catalog --check
uv run --frozen --no-sync python -m contracts.v2.generate_workspace_rpc_capability_manifest --check
# 全部 EXIT 0
uv run --frozen --no-sync pyright --venvpath <共享环境父目录> backend
# 0 errors
uv run --frozen --no-sync ruff check tests/contract/test_product_rpc_capability_policy.py
uv run --frozen --no-sync ruff format --check tests/contract/test_product_rpc_capability_policy.py
# 通过
```

Host 使用：

```text
dotnet test desktop/tests/VibeTable.Desktop.Tests/VibeTable.Desktop.Tests.csproj --configuration Release --no-restore --artifacts-path build/dotnet --filter "FullyQualifiedName~ProductRpcRouteSelectorTests|FullyQualifiedName~WebMessageRouterTests|FullyQualifiedName~HostProductRpcInvokerTests|FullyQualifiedName~ProductRpcCapabilityManifestTests"
# 67 passed / 0 failed / 0 skipped，223ms
```

Go 在 sidecar 目录使用：

```text
go test ./internal/contracts/productcapabilities ./internal/productrpc
# capability 0.202s PASS；dispatcher 0.697s PASS
go vet ./internal/contracts/productcapabilities ./internal/productrpc
# EXIT 0
```

两份相关 Go capability 文件的 gofmt 检查和 git diff --check 通过。
精确日志为 `build/catalog-main-sync-{generate,python,host,go,vet,pyright}.log`。
本次定向检查没有失败；不替代历史首次 Host/Go/Pyright 失败记录。
原 PR293 CI `34214690110` 的 core 在外层30秒 Node契约 wrapper 超时失败，也保持失败证据；
本次同步没有修改 Node timeout 或下载/更新逻辑，最终 fresh CI、合并和合并后状态仍待完成。

## 自动编号

`autoNumber` 是只读字符串字段，步长固定为 1。前缀最多 64 个 Unicode 字符且不能包含 NUL 或换行；起点范围为 1 到 9007199254740991，最小补零宽度范围为 1 到 16。起点创建后固定；前缀、补零宽度、前缀/日期/序号的拼接顺序和可选 `yyyyMMdd` 日期段可以修改。日期取当前记录最近一次创建审计的 UTC 日期，预览与保存使用同一来源，缺少有效创建审计时拒绝启用日期段。

`order` 决定前缀、日期和序号的顺序。可选的 `separators` 数组最多容纳两个连接符，每个最多 8 个 Unicode 字符，禁止 NUL 和换行。跳过空前缀与未启用的日期后，按顺序把连接符放在相邻段之间。例：`HT`、`20261209`、`0007` 配合 `["/", "-"]` 显示为 `HT/20261209-0007`。旧设置默认为直接拼接。

字段变更预览默认保留 5 分钟，抽屉显示本地截止时刻。到期后可用当前草稿重新预览。

修改编号格式须预览并确认，在同一事务内重格式化已有编号，保留各记录序号和分配高水位。最终值冲突或写入失败会整体回滚；成功后写入业务审计、推进行版本并更新同表公式及跨表查找。允许改名、退役、恢复和按现有备份/依赖规则清除，不允许文本转换、手工覆盖编号或重置序号。

编号状态属于当前工作区、表和字段，随 PocketBase 快照保存。已有记录按 `id asc` 回填，预览展示数量、顺序和有限样例并冻结数据 revision；关闭预览不写入字段或编号。新增记录与高水位在同一事务提交，重放不消耗编号，失败整体回滚，删除不降低高水位。退役字段继续为新记录发号，恢复只恢复可见性。

缺失或损坏的编号状态会阻止写入，并在共享快照恢复校验边界拒绝，不根据现存最大值重建状态。恢复旧快照恢复的是该时间点的整个工作区及高水位；新工作区副本独立继续发号，编号不保证跨副本唯一。若所有较大编号已经删除，结构合法但被人为调低的高水位无法仅凭该数据库镜像辨别。

CSV 或源数据中的原编号若需保留，应映射普通文本；写入只读编号列会明确报错。新记录省略编号列时重新生成本地编号。复制与原值导出保留字符串和前导零，Formula 与 Lookup 按文本消费。
