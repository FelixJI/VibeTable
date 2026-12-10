# 插件完整能力服务产品 QA

`52-plugin-capability-services` 是 file-io lane 的独立合成旅程。它编译仓库真实 Plugin SDK、经正常 packer 产生 manifest.v2 包，安装到本次新工作区，并在已退役 NodePluginWorkerAdapter 的真实 WPF/WebView2 中执行。它不依赖 48 的打印阶段；48 原生打印和 51 unknown 提交回执继续是独立必需门禁。

在受控 Windows CI 新包上执行：

```powershell
$env:GITHUB_ACTIONS = "true"
$env:CI = "true"
uv run --frozen --no-sync python tests/e2e/product_e2e_runner.py --package-root VibeTable.Next --evidence-root build/qa/483-capability-services --scenario 52-plugin-capability-services
```

正式资格仍由 `uv run python qa/next.py --ci` 和 required check 判定。不得为了本机调查设置上述标记并启动真实系统 UI。

场景安装无 `permissions.data`、动作声明为 `risk:"read"` 的插件，查询活动表及安装后新建的业务表。未知字段仍被拒绝，非法混合计划产生零写入。普通更新、创建和自关系更新经预览提交后核对 Go 行。含删除的计划由原生窗口确认，分别验证拒绝、等待确认时取消任务均保留原行，以及批准后恰好删除目标行。

文件选择先取消，再验证读取、一次性文件 grant 和保存内容。附件经原生选择后暂存并提交，SDK 分块读回完整 1 MiB。第二个已启用插件能重新列举并读取同一附件，删除后旧引用失效。原 surface token、跨页面原生文件 grant 和旧临时附件 ID 均被拒绝。CSV 导入预览并提交两条实际业务记录；导出只含所选列，结果中断后沿原任务恢复，并核对实际 CSV 内容。

场景还覆盖上下文、通知、任务列表与取消、返回和订阅的单调失效通知。退订后以新订阅的真实送达为观察点，核实旧监听器未再收到事件。两个 surface 各创建并释放 12 个 SDK 客户端，每轮监听器数量回到基线 1。辅助合同通过漏调 `dispose` 验证计数断言能识别泄漏。场景 51 单独覆盖提交回执未知。

原生 picker 沿既有文件宿主入口走真实 Windows 对话框。只有 E2E controls 中精确 `native-dialog` 且两个 CI 标记均为 `true`，才进入既有 dialog；普通控制缺失/空和非 CI 哨兵继续拒绝。picker 请求是闭集 kind/action，不接受路径。父 runner 从自身 Job 验证 Host，观察器复核 Host PID、`#32770`、闭集标题及通向 VibeTable 的 owner 链；仅观察固定文件名编辑框与接受/取消控件。在每次 SendInput 前再次检查归属、前景、遮挡与编辑焦点，输入只来自本次合成 controls 的四个固定文件。失败时只能再次验证并取消同一 owned dialog；最终 Job cleanup 回收自有进程。没有 UIA Invoke、自动批准、系统设置或打印机操作。

成功证据 `52-capability-services.json` 包含 SDK 回执、真实原生观测、逐阶段 Go query 结果、附件内容及实际导出 CSV；另有 picker/原生确认截图、最终页面和 Playwright trace。门禁对缺失必需证据 fail closed，失败保留固定的 picker 诊断，不归档工作区数据库或任意目录。

本机辅助合同/编译不能证明 Windows dialog 的实际 UIA 控件可见性、真实 SendInput 交付或产品全链完成。若特定 WebView2/Windows runner 的 filename 控件 ID/窗口链不同，本场景明确失败并保留诊断，不回退为测试路径选择或伪造成功；需以受控 CI 的真实观测修正。字段/附件边界的权威反例仍由 Host/Go/SDK 合同与独立审阅共同验收；普通附件本场景不替代约 1 MiB 附件包体边界回归。
