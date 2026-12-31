<div align="center">

# VibeTable

**离线优先的通用建表与文件管理桌面工具**

把灵活表格、附件与文档版本、工作区恢复和插件执行放进一个 Windows 本地应用。

[![CI](https://github.com/FelixJI/VibeTable/actions/workflows/ci.yml/badge.svg)](https://github.com/FelixJI/VibeTable/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/FelixJI/VibeTable?display_name=tag&sort=semver)](https://github.com/FelixJI/VibeTable/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D4?logo=windows11&logoColor=white)](#系统要求)
[![License](https://img.shields.io/github/license/FelixJI/VibeTable)](LICENSE)

[下载](https://github.com/FelixJI/VibeTable/releases/latest) ·
[快速开始](#快速开始) ·
[源码导读](docs/source-reading-guide.md) ·
[插件开发](docs/plugin-development.md) ·
[API 参考](docs/plugin-api.md) ·
[质量门禁](docs/quality-gates.md)

</div>

VibeTable 将 WPF/WebView2 界面、Python BFF 和固定版本的 PocketBase sidecar 一起打包。
数据存储、实时更新、文档版本管理与插件执行都在本机完成，不依赖在线数据库。

> [!IMPORTANT]
> VibeTable 仅支持 Windows 10/11 x64。项目不提供 Linux 或 macOS 客户端，也不把非
> Windows 平台纳入产品兼容性承诺。

## 产品界面

下图由仓库的 WPF/WebView2 产品 E2E 从当前发布包直接截取，使用真实 PocketBase sidecar
和 Python 后端，不是设计稿或静态 mock。

![VibeTable 深色表格界面](docs/assets/screenshots/vibetable-table-dark.png)

<details>
<summary>查看建表与字段约束界面</summary>

![VibeTable 深色建表界面](docs/assets/screenshots/vibetable-create-table-dark.png)

</details>

## 核心能力

| 能力 | 说明 |
| --- | --- |
| 自由建表 | 动态发现本地数据表，在应用内创建、删除表和字段，并配置字段约束 |
| 表格交互 | 查询、筛选、排序、批量粘贴，以及 CSV/Excel 导入导出 |
| 文件管理 | 附件上传、预览、恢复，git-like 本地内容存储和 OpenXML 文档比对 |
| 文档工作区 | 文档版本、发布、修订历史，以及与业务记录的本地关联 |
| 实时更新 | 本地 sidecar SSE 更新、断线续传和事件去重 |
| 版本与恢复 | 工作区级 Snapshot、文件修订树、完整性验证和可审计恢复 |
| 插件应用 | API 3.x 隔离页面支持授权查询、实时失效通知、带行保护的写入计划、导入导出与宿主界面服务；保存由 Host 确认，支持本地包、开发目录和公开的 GitHub / Codeberg Release |

### 在文件页切换目录

点「当前目录」后输入编号或路径，核对完整路径后按 Enter 进入，按 Esc 取消。
也可以直接打开文件列表上方的子目录，点向上箭头返回上级。切换目录会保留筛选条件并清空选中项。
「全部文件」汇总各目录中的文件，「工作区根目录」只列出根目录中的文件。这两个位置都会将新导入的文件放在根目录。
要归档到指定目录，请先进入该目录再导入或粘贴。

### 从台账一列新建文件夹

在「文件」中选好上级目录，点「新建文件夹」。输入一个名称后按 Enter 可直接进入新目录。
要为多份合同准备目录，可以把表格里的一列编号粘贴进来，也可以点「批量输入」，每行写一个名称。

- 每次最多 500 项。点「核对清单」，核实上级路径、可创建数量及跳过的行。编号 `001` 保留前导零。
- 确认后只创建可用的同级目录，仍停留在原处。可以直接把原件放入工作区 `files` 下对应的文件夹。
- 如果提示结果不确定，先重新核对。仅在磁盘上或仅在清单中的同名目录会单独标出。
  已有内容会保留。若上级目录只在清单中，系统会在确认前提示还要在磁盘上创建这段路径。

### 核对并撤销批量粘贴

选中合同台账里准备更新的记录，从起始单元格按 `Ctrl+V`。预览按粘贴行和目标列的顺序列出字段及前后值。日期时间按实际保存的毫秒精度显示，更细的部分会截去。引号内保留编号两端的空格，空值和空字符串分开显示。未变化的行会跳过，越过选区或字段值有误时请取消并修正。

覆盖已有记录后，点「完成」回到表格，按一次 `Ctrl+Z` 可整批恢复。撤销限当前工作区会话和表格，最长 1 小时，本地服务最多保留最近 50 批。切表、重新打开工作区或手动刷新可能清空撤销历史。若预览提示不能整批撤销，请先确认原值。需要再次应用时重新粘贴。

连续粘贴后，每按一次 `Ctrl+Z` 就撤销最近一批。例如先整理两条编号，再给第一条加上前缀。第一次按 `Ctrl+Z` 只去掉前缀，第二次恢复两条编号原来的大小写和空格。

如果其他操作改动了本批覆盖的记录，即使又改回相同内容，整批撤销仍会停止。请刷新表格后查看记录历史，核对并选择需要恢复的内容。若提示写入结果尚未确认，也请先刷新核实，避免重复提交。

### 核实新建或复制的表

如果创建或复制后没有明确结果，先点「核实结果」。此操作只读取当前工作区的表目录。关闭弹窗后，可从侧栏、窄窗口中的表格上方或按 `Ctrl+N` 返回核实。核实成功会更新目录，保留你当前打开的页面。

若读完目录仍不能确认，请打开表核对字段和内容。仅凭同名无法确认是本次创建的表。自行核对后可点「已自行核对，结束提示」。切换工作区或退出后不会保留提示，返回原工作区时请先查表，避免重复创建。

### 从原件建立台账

先收到合同、签收单或照片时，在可写工作区的「文件」中选中 1 至 100 份原件，点「生成台账」。
核对名称、工作区相对路径和版本后，输入新表名，点「创建台账」。每份原件按预览顺序生成一行，
附带一条固定到登记版本的「来源」引用。可直接填写备注、添加字段和筛选记录。

例如 `华东/HT-001.json` 和 `华南/HT-001.json` 会分别登记。选中记录，点「关联文档」可打开当时的版本。
在原件的「被记录引用」里可按登记路径认出对应记录。原件改名、移动或升级不会自动改写登记值。
登记列和备注一样可以编辑。核对原文时以记录中固定的修订为准。

支持 PDF、DOCX、XLSX、PPTX、TXT、Markdown（MD）、JSON、CSV、PNG 和 JPEG（JPG、JPEG）。
若文件在预览期间已变化，请刷新列表后重新选择。若无法确认是否已创建，请先在表格页核对新表名，
必要时重新打开同一工作区再查看，避免重复建表。

### 整理一列合同编号

在同一列可编辑的纯文本中拖选需要处理的格子，点表格上方的「整理文本」。可直接去首尾空白、转大写或转小写。预览只列出会更改的格子，序号按选区内的显示顺序计算。空值和空字符串会跳过，只含空白的文本仍会参与处理。如果任何结果会清空原文，请调整选区或脚本。

选「自定义脚本」，输入 `index.padStart(2, "0") + "-" + value.trim().toUpperCase()`，第一条 `"  ht-001  "` 会预览为 `"01-HT-001"`。`value` 是原文，`index` 是从 1 开始的非空格子序号文本。脚本沿用下方文件改名的 JavaScript 字符串方法和限制，不能访问文件或其他列。

一次最多预览 10,000 格，实际更改不能超过 1,000 格。空值和未变化的格子不计入更改上限。确认时会重新核对记录，数据过期、不符合字段要求或无法整批撤销时不会写入。完成后回到表格可按一次 `Ctrl+Z` 恢复整批原值。

### 批量整理扫描件和同名档案

在「文件」中选中同一文件夹的 2 至 500 个原件，点「批量改名」。即使从「全部文件」搜索，
也会在各原件所在的同一目录改名。跨目录集中归档时，先剪切，再选目标文件夹，点「核对清单」。

- 点「添加序号 001-」按清单顺序编号。点「加上来源目录名」可把 `东岸/记录.txt` 和
  `西岸/记录.txt` 分别命名为 `东岸-记录.txt`、`西岸-记录.txt`，根目录的原件保留原名。
- 点「自定义脚本」可组合规则。例如 `index.padStart(3, "0") + "-" + stem.replaceAll("草稿", "定稿")`
  会把清单中的第一件 `草稿合同.PDF` 预填为 `001-定稿合同.PDF`。
- 每次都从原名生成。可撤回刚才的填入，或在清单里逐项修改。确认前核对目录和扩展名，
  若有重名或占用，先改正提示的行。点击确认才执行整批操作，取消不会改动文件。

脚本只接受 JavaScript 字符串表达式的有限子集。变量 `stem` 为不含最后扩展名的原名，
`folder` 为上一级文件夹名（根目录为空），`index` 为从 1 开始的序号文本。
可用双引号字符串、`+` 以及 `trim()`、`toUpperCase()`、`toLowerCase()`、
`replaceAll("旧", "新")` 和 `padStart(3, "0")`。脚本最多 512 个 UTF-16 代码单元，计算中每个字符串最多 1024 个。
替换时查找文本不能为空，替换文本不支持 JS 的特殊替换模式。脚本只能生成名称，不能读取内容或执行系统命令。
文件扩展名始终保留。仅改变大小写的结果需要再调整。

### 按编号把原件关联到台账

例如表中合同编号为 `HT-001`，工作区内有一份 `签收/HT-001.pdf`。

1. 在表格中显示合同编号这类普通文本列，筛选要核对的记录。点「查看关联原件」→「按编号关联原件」。
2. 选择「编号列」。一次核对整份查询结果（最多 500 条）与工作区内全部在用原件，忽略文件页筛选。
   去掉文件名的最后一个扩展名后，编号须与其完全一致，大小写、空格和前导零都算在内。
3. 在「可关联」中核对路径并勾选，选好「关联角色」和「版本方式」。需要保留签收时的版本时选「固定此修订」，
   希望今后看到最新版时选「跟随当前」。点「核对已选项」，检查清单后确认，每批最多 100 条。

已有引用的记录会单独列出。查询内重复的编号、同名的多份原件或缺少原件时，先核对台账和路径。
确认只会新增引用，记录字段、文件和历史版本保持原样。遇到变动提示时，刷新关联原件重新核对。
如果无法确认写入结果，先刷新并查看记录中已有的引用，避免重复提交。

### 只知道旧名时找回原件

在「文件」页输入旧文件名或工作区内的相对路径，再点「查曾用路径」。
普通搜索仍按现名查找。旧址已有另一份同名文件时，也可以用曾用路径查到移走的原件。
查询覆盖整个工作区的现存文件，忽略当前文件夹和列表筛选。按变动时间和当前位置辨认原件，
点「定位原件」查看当前文件和相关记录，再用「返回文件列表」回到原筛选。

选中文件后，点详情里的「路径记录」查看它历次变动之前和之后的位置。
恢复快照或恢复已删除文件引起的位置变化会单独标明。需要核对当时使用的内容时，
请从记录打开固定版本，或查看文件的版本历史。路径记录只反映工作区中可核实的变化，
不包含导入前的电脑路径。若仍有更早记录，可继续翻查。提示历史不完整时，不能据此断定文件从未移动。

### 核对表格记录使用的合同版本

在表格中筛选要交接的记录，点「查看关联原件」→「核对固定版」。
例如两个签收记录引用同一份合同，甲固定在 V1，乙跟随当前版。合同更新到 V2 后，
文件列表里仍只有一份原件。核对窗口会列出甲的记录、引用用途、路径和两个版本。
点「打开固定版」可以只读核实当初使用的 V1。核对不会更新引用或替换磁盘文件。

交付签收时用过的文件时，在核对窗口或记录的固定引用旁点「导出固定版…」。
选择工作区和副本目录之外的文件夹，核实回执中的文件名，例如 `合同 (V1).pdf`。
文件名使用当前名称、固定版标识和该版的文件类型。未正式编号的修订用 `r` 加序号，
没有序号时用 `rev-` 加修订 ID。重名时不覆盖已有文件，可改选其他目录。
导出的文件独立于工作区，后续修改不会写回原件。跟随当前版的引用没有固定版导出入口。

一次交付多份时，在「核对固定版」中勾选本页的引用，点「核对导出」。
逐项核对记录、原件路径和固定版号。同一原件的同一版本会列出所有勾选的记录，
只导出一份副本。可返回清单调整选择，换页或关闭窗口会清空勾选。
确认后点「选择文件夹并导出」。同批文件重名时分开导出，目标已有同名项时换一个文件夹。
如果中途停止，先按回执逐份核实目标文件夹。已导出的副本会保留，未导出的不会自动重试。

核对覆盖表格条件命中的全部记录，忽略文件页上的搜索和目录筛选。
清单从表格可见列取识别信息，略过长文本编辑器中的正文。可用记录 ID 区分同名记录。
同一份原件用于多处时逐条列出直接引用。跟随当前版、固定在当前版的引用不列入差异。
原件或固定修订不可用时会标明，避免拿当前版代替。没有引用的记录可从「查看无引用记录」单独查找。

### 用插件构建简化 ERP

[简化 ERP 示例](examples/plugins/simple-erp/README.md)提供商品、客户、单商品订单三个页面：
新增与编辑、列表搜索、订单价格快照和整数分金额计算、状态变更、宿主确认及 CSV 导出。
准备三张业务表并配置 manifest 的真实表 ID 后，可构建安装；数据仍由工作区 PocketBase 管理。
示例不自动扣库存，也不承诺跨表原子事务；每表最多 1000 条，超过上限明确拒绝截断展示。

插件作者可从 [API 方法与错误参考](docs/plugin-api.md)、[ERP 业务代码](examples/plugins/simple-erp/src/erp.ts)
和[界面入口](examples/plugins/simple-erp/src/app.ts)开始。SDK 新增 `data.pages()` 异步迭代接口，
在分页耗尽、提前退出或失败时自动释放剩余游标；没有新增数据库或通用 RPC 通道。

[插件 UI 规范](docs/plugin-ui.md)统一主题 token、密度、布局、字段校验和状态反馈。
ERP 示例已应用首次主题及动态切换、字段错误定位、草稿离开确认和持续的未知结果警示。

## 快速开始

### 使用发布包

1. 打开 [Releases](https://github.com/FelixJI/VibeTable/releases/latest)，下载
   `VibeTable-v<版本>-win-x64.zip` 及同名 `.sha256` 文件。
2. 用 `Get-FileHash <ZIP路径> -Algorithm SHA256` 计算摘要，并与 `.sha256` 文件核对。
3. 解压 ZIP，运行 `VibeTable.Next.exe`。
4. 首次启动后创建工作区；程序会在用户数据目录保存设备状态和工作区注册信息，不会把业务数据写进程序目录。

发布包是完整的 Windows x64 离线包，运行时不需要安装 Python、Node.js、Go 或 .NET SDK。

### 从文件建第一张表

1. 打开「数据表 → 导入管理」，选择「CSV 文件」或「Excel 工作簿」，选好本地文件后点「新建数据表」。
2. 核对表名、列名和前 5 条记录。Excel 仅读取保存时选中的工作表。所有列均按文本导入，
   图书编号等带前导零的值请先在 Excel 中保存为文本。
3. 点「预检」，如遇重名可改表名后再预检。点「确认并新建」后，在导入管理中展开结果，点表名进入新表。

每次最多 1,000 条记录。确认前可取消，确认后分批写入。若中途停止，请先查看已提交的数量。
详见[文件要求与导入结果](docs/cloud-source-import.md)。

### 从源码运行

先安装[系统要求](#系统要求)中的开发工具，再在 PowerShell 中执行：

```powershell
git clone https://github.com/FelixJI/VibeTable.git
Set-Location VibeTable

# 只读检查 bootstrap 前置；失败时显示稳定检查码、实际路径/版本与修复提示
python scripts/automation_project.py doctor --profile minimum

uv sync --frozen --group dev --group build

Push-Location desktop/web-grid
npm ci
Pop-Location

uv run python scripts/dev.py
```

完成依赖与仓库托管工具恢复后，可运行完整工具链检查：

```powershell
uv run python scripts/automation_project.py doctor --profile full
```

`doctor` 全程只读，不安装或下载工具、不执行依赖恢复，也不修改 lock、registry 或用户配置。
`minimum` 只判断当前机器能否执行仓库 bootstrap；`full` 只判断完整质量与构建所需的工具链
是否就绪，不检查 `node_modules`、NuGet/Python 包、WebView2 Runtime、真实构建、CI 或发布资格。

`scripts/dev.py` 会构建 Go sidecar、Vue 前端和 WPF 宿主，然后由宿主管理 Python BFF 与
PocketBase 子进程。默认开发数据位于 `.dev-data/pocketbase/`。

如果你第一次接触这个多栈仓库，请从[面向初学者的源码阅读指南](docs/source-reading-guide.md)
开始；它提供启动链、两条真实请求链和分方向阅读路线。

## 架构

```mermaid
flowchart LR
    Web["Vue 3 / TypeScript<br/>Web grid"]
    Host[".NET 10 WPF<br/>WebView2 host"]
    BFF["Python 3.14+<br/>BFF / JSON-RPC"]
    Sidecar["Go sidecar<br/>PocketBase / SQLite"]
    Workspace["Workspace<br/>records · files · revisions · snapshots"]

    Web -- "typed WebView2 messages" --> Host
    Host -- "stdio JSON-RPC" --> BFF
    Host -- "private loopback HTTP" --> Sidecar
    BFF -- "PocketBase API" --> Sidecar
    Sidecar --> Workspace
```

三个边界决定了代码应放在哪里：

- **PocketBase 是唯一业务数据权威**：前端不切换 authority，Python BFF 不直接持有 SQLite 写入路径。
- **WPF 是本机能力与生命周期 owner**：它管理 WebView2、Python BFF、PocketBase sidecar、会话凭证和 path grant。
- **跨进程调用使用闭集契约**：请求、响应、错误、取消和 session/epoch 语义都在边界处验证。

完整入口、authority 和验证索引见[跨进程 seam 索引](docs/architecture/interprocess-seams.md)。

## 仓库地图

| 路径 | 职责 | 推荐入口 |
| --- | --- | --- |
| `desktop/web-grid/` | Vue 3、TypeScript、Pinia、Tabulator 用户界面 | `src/main.ts`、`src/bridge/hostBridge.ts` |
| `desktop/src/` | WPF/WebView2 宿主、本机能力、进程与 workspace 生命周期 | `VibeTable.Desktop/App.xaml.cs`、`Services/ProductionWorkspaceRuntime.cs` |
| `backend/` | Python BFF、stdio JSON-RPC、导入导出、插件和 PocketBase adapter | `__main__.py`、`rpc/` |
| `sidecar/` | Go/PocketBase 数据权威、workspace v2、文件修订与 Snapshot | `cmd/vibetable-pb/main.go`、`internal/workspacev2/` |
| `contracts/` | 跨栈 JSON catalog、schema 与 fixtures | `v1/`、`v2/`、`schema-v2/` |
| `sdk/plugin/` | TypeScript 插件 SDK | `src/index.ts` |
| `examples/plugins/` | 可运行的插件示例 | `normalize-text/`、`data-overview/` |
| `scripts/`、`qa/` | 开发编排、构建、版本和发布资格门禁 | `dev.py`、`build_next.py`、`qa/next.py` |

## 系统要求

源码开发需要：

| 工具 | 仓库约束 |
| --- | --- |
| 操作系统 | Windows 10/11 x64 |
| Python | 3.14+，依赖统一由 `uv` 和 `uv.lock` 管理 |
| Node.js | 26.10.0；允许 26.x，见 `.nvmrc` 与各 `package.json` |
| .NET SDK | 10.0.401，见 `global.json` |
| Go | 1.27.3，见 `sidecar/go.mod` |
| WebView2 Runtime | Windows 桌面界面运行必需 |

Go、Node.js 和 Python 构建工具只用于源码开发与打包；正式发布包不会在运行时从网络下载组件。

### 常用字段显示

右键列头打开“字段设置”。电话号码复用文本，保留 `+`、前导零和分机（例如 `+86 010-0012 ext.03`），不强制国家格式。
进度复用数字 ratio：`0.125` 显示 `12.5%`，`1.5` 显示 `150%`。显示起点/目标默认为 `0/1`，仅控制条宽；文字始终是原值百分比，负值与超出目标的值保留并提示。起点和目标必须有限、起点小于目标且跨度可表示为有限数，非法配置拒绝保存。编辑输入按原值保存：输入 `0.125`，不重复乘除 100。修改显示范围不增加值域约束，也不改写已有值。

评分默认 `0–5` 整数，上限可设为 `1–10` 的整数，显式开启“仅限整数”与 `0–上限` 值域。`0` 显示空星与 `0/5`，未填写显示 `—`。已有 `1.5` 等不兼容值会在保存前给出样本并拒绝应用，不自动取整或丢弃。切换到其他显示预设不会自动移除已经明确开启的值约束，可在高级设置中修改。

日期保持日历日期，不随显示时区跨天；日期时间与系统自动日期支持系统、UTC 或合法 IANA 时区及显示精度，自动日期仍只读。单选/多选按稳定 ID 对应标签和颜色显示，多值保留原顺序，停用选项保留标签并标记，未知选项回退 ID。布尔文字区分未填、否、是；富文本与多行仅显示安全的有界纯文本摘要。网址仅通过宿主既有 http/https 外部打开路径，邮箱目前用于显示与复制，不启动邮件客户端。显示配置持久化于工作区，网格、记录卡片与预览共用格式规则；排序、筛选、公式和默认导出使用原值。旧配置未提供新参数时采用默认，未知预设拒绝保存，前端安全显示原值。

## 开发与验证

先运行与你改动最接近的命令：

```powershell
# Python 后端与契约
uv run pytest

# Web grid
Push-Location desktop/web-grid
npm run test
npm run build
Pop-Location

# .NET
dotnet test desktop/VibeTable.Desktop.sln --configuration Release

# Go sidecar
Push-Location sidecar
go test ./...
Pop-Location
```

完整 Windows 发布资格门禁：

```powershell
uv run python qa/next.py --ci --json-report build/qa/report.json
```

该门禁还覆盖 Go race、真实 sidecar 集成、升级与故障注入、WPF/WebView2 产品 E2E、打包矩阵和最终只读 smoke。分层策略、覆盖率阈值及适用场景见[质量门禁说明](docs/quality-gates.md)。

## 数据目录与工作区身份

正式运行时按「数据模式」选择唯一的数据根（data root）：

- **标准模式**（默认）：`%LOCALAPPDATA%\VibeTable/`；
- **便携模式**：程序目录下的 `data/`。在设置 → 常规 → 数据与存储中开关便携模式后，
  下次启动会在任何组件打开文件前自动迁移全部数据并切换目录；迁移可安全中断并在下次启动
  续传。便携模式下删除程序文件夹即删除全部数据，且程序目录必须可写（不可写时启动会明确
  报错并退出，不会把文件散落到别处）。

数据根内的固定布局：`shell/`（设备级 Shell 状态、工作区注册表与程序管理的默认工作区）、
`activity/`（镜像活动副本）、`logs/`（desktop、sidecar、backend 三组件统一日志，按 5 MB/文件
滚动、7 天/50 MB 目录上限自动清理）、`webview2-user-data/`（渲染缓存）。日志在设置 → 关于 →
当前运行信息中可展开查看并一键复制脱敏的错误相关内容。

每个工作区使用永久稳定的 UUID，并独立拥有数据库、可见文件、文件修订树、审计账本和
Snapshot。创建时可以选择：

- **程序管理的默认位置**：`<数据根>\shell\workspaces\<workspaceId>/`，固定采用可靠本机磁盘的直接模式；
- **其他位置**：由系统目录选择器授权，可按 provider 能力使用直接或镜像模式。镜像模式会在本机保留活动副本，再把经过验证的恢复仓库同步到所选位置。

路径不是工作区身份。位置离线时注册项仍会保留；重新定位必须核对
`.vibetable/workspace.json` 中的 UUID，不会通过创建同名空目录替代原工作区。进一步阅读
[恢复说明](docs/RECOVERY.md)和[镜像工作区说明](docs/workspace-smb-mirrored.md)。

## 构建与发布

生成并校验本地完整离线包：

```powershell
uv run python scripts/build_next.py --release
uv run python qa/package_check.py dist/VibeTable.Next
```

展开包输出到 `dist/VibeTable.Next/`；正式 Release 资产由项目自动化整理为：

- `VibeTable-v<版本>-win-x64.zip`
- `VibeTable-v<版本>-win-x64.zip.sha256`
- `build-identity.json`
- `SBOM.spdx.json`

唯一版本来源是 `backend/_version.py`，版本与 changelog 只通过发布自动化更新。PR 与 `main`
push 的 CI 会执行质量门禁、真实发布构建和 smoke；手动运行 CD 只负责创建或刷新唯一的版本与
changelog PR。不要直接编辑多个版本源、手打正式 tag 或手建 Release。

应用内更新会读取 GitHub Releases，并支持 GitHub 直连、预置代理或自定义 HTTPS 通道；更新事务只替换程序目录内的三个包属主条目（`VibeTable.Next.exe`、`release.json`、`resources/`），不会触碰数据根（包括便携模式的 `data/`）。详细边界见[自我更新能力说明](docs/self-update-assessment.md)。

## 文档

- [面向初学者的源码阅读指南](docs/source-reading-guide.md)
- [跨进程 seam 索引](docs/architecture/interprocess-seams.md)
- [质量门禁说明](docs/quality-gates.md)
- [插件开发、打包与 Release 网址安装](docs/plugin-development.md)
- [Plugin API 3.x 参考与调用示例](docs/plugin-api.md)
- [插件 UI 规范：主题、布局、表单与状态反馈](docs/plugin-ui.md)
- [简化 ERP：商品、客户、订单](examples/plugins/simple-erp/README.md)
- [架构决策记录](docs/adr/)
- [全部文档索引](docs/README.md)

## 参与贡献

欢迎提交 Issue 和 Pull Request。开始较大改动前，建议先阅读[源码导读](docs/source-reading-guide.md)
和[质量门禁](docs/quality-gates.md)，明确修改所属的进程边界，并先运行最小相关测试。

提交信息使用 `<type>(<scope>): <简体中文动词短语>`；PR 请说明背景与根因、变更内容、影响与风险，以及实际执行的验证命令和结果。截图按需提供，不作为 PR 的必需交付项。

## License

Copyright (c) 2026 Felix Ji. 本项目基于 [MIT License](LICENSE) 发布。

仓库中捆绑或引用的第三方组件仍遵循各自许可证；相关许可证文件随对应组件保留。
