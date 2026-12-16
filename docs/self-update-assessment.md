# 自我更新能力与安全边界

评估日期：2026-08-01
实现状态：Windows x64 便携包的成功更新、启动健康确认与健康探测失败自动回退已实现；
健康超时受控回退与新版进程真实异常退出 smoke 实现已加入；真实打包验收结果另行记录。

## 结论

VibeTable 已具备端到端的稳定版自我更新能力。用户可在“设置 → 关于 → 软件更新”
手动检查 GitHub Releases，查看当前版本到目标版本之间仍可取得的各版 Release 日志，
选择直连或常用 GitHub 下载代理，并在校验通过后退出、替换程序文件和重启。

该能力复用发布资产 `VibeTable-v<version>-win-x64.zip` 及其同名 `.sha256` 文件。
宿主从 GitHub 官方 REST API 读取版本元数据、资产地址和权威摘要。每次下载尝试使用同一通道获取 ZIP 与校验文件。

![软件更新设置界面](assets/screenshots/vibetable-self-update-settings.png)

> 截图使用隔离 mock Release 数据进行界面回归，不包含用户数据或真实本机路径。

## 更新流程

1. 宿主直连 `api.github.com/repos/FelixJI/VibeTable/releases`，忽略 draft、
   prerelease 和非三段数字 SemVer 的条目，并按语义版本选择最高稳定版。若列表接口遇到瞬时网络故障、5xx 或超时，宿主在有限预算内直连降级至 `api.github.com/repos/FelixJI/VibeTable/releases/latest`（最多短重试一次），始终保证元数据与权威 SHA-256 摘要仅来自 GitHub 官方 API。
2. 宿主要求目标 Release 包含名称精确匹配的 Windows x64 ZIP、同名 `.sha256`
   文件，以及 ZIP 的 GitHub asset 元数据 `sha256:<hex>` digest。
3. 设置页展示 `(当前版本, 目标版本]` 范围内每个已发布版本的标题、日期和 Release
   body。当前版本早于 GitHub 仍保留的历史或触发 `/releases/latest` 降级时，界面明确提示日志可能不完整。
4. 宿主按响应头超时与读空闲超时（而非短总时限）获取 `.sha256` 与 ZIP，避免慢速有效连接被误杀。默认“自动选择”按 `gh-proxy.com` → `ghfast.top` → GitHub 官方源串行回退；显式选择任一内置镜像（`gh-proxy.com`、`ghfast.top`、`ghproxy.net`）失败时自动回退至 GitHub 官方源；“GitHub 直连”仅直连，“自定义 HTTPS 代理”仅使用用户选定路径。任一源失败（网络/HTTP/超时/非安装包响应/中断/校验不符）会立即清理不完整残片再切源；取消请求会立即停止并清理残片，绝不继续切源。
   宿主严格校验校验文件只含一行
   `<64hex>  <精确 ZIP 文件名>`，先将其中摘要与 GitHub API digest 固定时间比较，
   再校验实际 ZIP。下载期间，设置页按已写入字节和 Release 声明的包大小显示百分比。下载达到 100% 后，界面显示校验与准备状态。校验失败时显示错误，可重新下载。
5. 校验通过后，ZIP 解压到应用安装目录的同级唯一 staging。解压器拒绝绝对路径、
   `..`、反斜线、符号链接、Windows 非法/ADS 文件名、大小写重复文件，以及超出
   文件数、下载大小或展开大小上限的包。
6. 新包中的单文件桌面宿主以内部 `--apply-update` 模式运行，等待旧进程退出。
   它先把旧的包拥有入口移到 staging 备份，再复制新入口；任一复制失败会移除
   已写入的新入口并恢复旧入口。成功后从原安装根重启应用，并保留 staging，直到
   完整 shell readiness 与只读工作区 Schema 健康探测确认新包可用。

## 用户数据保护

更新事务只允许触碰发布包契约中的三个根入口：

- `VibeTable.Next.exe`
- `release.json`
- `resources/`

工作区、偏好、活动记录、统一日志和其他运行时状态位于数据根：标准模式在
`%LOCALAPPDATA%\VibeTable`，便携模式在安装目录旁的 `data/`，均不在安装事务内
（`data/` 属于非包属主条目，更新同样不会触碰）。即使用户在便携包目录放置了其他文件，
更新器也不会枚举、移动、覆盖或删除这些未知根条目。源目录或目标目录出现重解析点时会拒绝更新，避免越过已验证
的目录边界。

## 代理与信任边界

- “GitHub 直连”不会把 ZIP 或校验文件 URL 交给第三方，且绝不自动切换至镜像。
- 默认“自动选择”仅将资产与校验文件下载路由至已验证内置镜像（`gh-proxy.com`、`ghfast.top`）并回退 GitHub 官方源；`ghproxy.net` 仅在用户显式选择时使用；设置页披露第三方可能看到完整下载 URL。
- 自定义代理必须是无账号、无 query、无 fragment 的 HTTPS 前缀，且与内置镜像/官方源保持隔离。
- 安装 RPC 不能提交 asset URL、digest、PID、staging 或目标路径；自定义代理只可通过
  受校验的 HTTPS 偏好设置，且宿主始终在其后追加 GitHub 返回的完整 asset URL。
  安装只使用宿主最近一次检查缓存的不可变候选。
- 当前信任根是 GitHub 官方 API 的 TLS 响应和 ZIP asset SHA-256 digest；同通道
  `.sha256` 文件提供传输一致性与发布资产配对检查。现有 Release
  尚未提供独立的代码签名/离线签名，因此仓库或 GitHub 发布权限失陷不在该校验的
  防护范围内。

## 适用范围与限制

- 只更新正式发布的 Windows x64 便携包；开发目录、缺失/损坏 `release.json`、
  版本身份不一致或不可写安装目录会显示“不可原地更新”，不会尝试替换。
- 当前不提供预览渠道、后台自动检查、断点续传或跨架构迁移。
- Release 工作流只保留最近若干已发布 Release；很旧版本仍能更新到最新版本，
  但界面只能展示 GitHub 当前保留的区间日志。
- 文件替换事务失败会自动恢复旧包；新程序启动后的 shell readiness、只读工作区
  `schema.list` 健康确认与延迟清理已经实现。真实打包 smoke 还会注册一个隔离的失效工作区，
  强制健康探测失败并核对 `workspaceHealthProbeFailed` terminal receipt、失败新版进程退出、
  旧包恢复及重新启动，以及未知安装根文件和外部用户数据不变。健康超时受控路径也会
  运行独立真实打包回退 smoke；新版进程真实崩溃路径由进程外 observer 持有精确进程句柄，
  触发固定 `Environment.FailFast` 请求，并把异常退出绑定到同一次回退 receipt。

## 回归覆盖

.NET 测试覆盖 SemVer 选择、draft/prerelease 过滤、ZIP 与 `.sha256` 资产必需、
同通道代理重写、校验文件格式及与 API digest 的交叉校验、
无更新结果、包身份、Zip Slip/ADS 拒绝、只替换包拥有入口、未知文件保留、复制失败
回滚和成功更新后的 cleanup 身份。release build 在 atomic publish 前依次运行真实打包成功更新、
`workspaceHealthProbeFailed` 自动回退、新版宿主受控退出自动回退、真实异常退出自动回退和
`healthTimeout` 受控回退 smoke；回退场景同时验证旧包恢复、restored shell readiness 和用户数据
边界。Web 测试覆盖代理保存、手动检查、两版本间多版日志、第三方披露和安装 RPC。
