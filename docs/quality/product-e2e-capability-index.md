# 产品 E2E 能力索引

> 本文件由 `tests/e2e/pocketbase_product_scenarios.json` 确定性生成；
> 请运行 `uv run python scripts/generate_product_e2e_capability_index.py --write` 更新，
> 不要手工编辑。这里的 capability 是 E2E selector tag，不等同于 Host/runtime 广告能力；
> 本索引只描述 manifest 声明的覆盖范围，不代表某次运行已通过。

## 当前声明范围

- 场景：57
- 唯一能力：79
- 场景—能力关联：156
- `release.smoke` 场景：5

## 能力到场景

| 能力 | 场景 |
|---|---|
| `attachment.history` | <code>07-attachment-history</code>（附件全生命周期与历史恢复）、<code>12-backup-consistency</code>（工作区快照恢复一致性） |
| `attachment.search` | <code>18-workspace-search</code>（内容、文件关联与统一搜索闭环） |
| `audit.ledger` | <code>12-backup-consistency</code>（工作区快照恢复一致性） |
| `calendar.lifecycle` | <code>21-calendar-date-move</code>（Calendar 日期拖动持久化） |
| `content.named-revision` | <code>07-attachment-history</code>（附件全生命周期与历史恢复） |
| `content.record` | <code>18-workspace-search</code>（内容、文件关联与统一搜索闭环）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合） |
| `contract.diagnostics` | <code>03-schema-errors</code>（前端与服务端 typed diagnostic）、<code>06-relation-fanout</code>（双向关联字段编辑、冻结计划与重开） |
| `data-import.atomic` | <code>09-atomic-import-scale</code>（粘贴或导入中途失败无半提交）、<code>36-backend-import-exit</code>（运行中导入遇 Python 退出仍保留 Host 状态） |
| `data-io.interop` | <code>35-data-io-interoperability</code>（数据互操作代表矩阵） |
| `data-io.round-trip` | <code>04-json-round-trip</code>（JSON 编辑、筛选、粘贴、导入与导出不变） |
| `data.json` | <code>04-json-round-trip</code>（JSON 编辑、筛选、粘贴、导入与导出不变） |
| `file-document.identity` | <code>41-file-document-operations</code>（文件排序分页与外部身份确认） |
| `file-document.native-operations` | <code>42-file-document-native-operations</code>（FileDocument真实Windows打开预览与拖出） |
| `file-history.branches` | <code>43-file-revision-leaves</code>（文件autosave正式分支与叶子恢复激活）、<code>44-file-restore-crash</code>（真实Restore提交断点崩溃与同UUID冷恢复） |
| `file-history.capacity` | <code>40-file-history-capacity</code>（合法容量边界真实冷打开资格） |
| `file-history.diff` | <code>14-document-diff</code>（真实文件历史版本比较）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合） |
| `file-history.query` | <code>18-workspace-search</code>（内容、文件关联与统一搜索闭环）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合）、<code>41-file-document-operations</code>（文件排序分页与外部身份确认） |
| `formula.collections` | <code>37-collection-formula-journey</code>（集合公式完整来源与独立值对照）、<code>38-calculation-chain-journey</code>（三表计算链的查询、来源和导出一致性）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合） |
| `formula.lifecycle` | <code>37-collection-formula-journey</code>（集合公式完整来源与独立值对照）、<code>38-calculation-chain-journey</code>（三表计算链的查询、来源和导出一致性） |
| `formula.recalculation` | <code>05-formula-lifecycle</code>（常用公式界面、重算重开与迁移回滚） |
| `gallery.lifecycle` | <code>19-gallery-lifecycle</code>（Gallery 创建、重开与冲突恢复） |
| `grid.state` | <code>33-host-grid-presentation</code>（Host 网格呈现与命令快捷方式保存和恢复） |
| `history.restore` | <code>07-attachment-history</code>（附件全生命周期与历史恢复）、<code>12-backup-consistency</code>（工作区快照恢复一致性）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合）、<code>43-file-revision-leaves</code>（文件autosave正式分支与叶子恢复激活）、<code>44-file-restore-crash</code>（真实Restore提交断点崩溃与同UUID冷恢复） |
| `host.commands` | <code>33-host-grid-presentation</code>（Host 网格呈现与命令快捷方式保存和恢复） |
| `kanban.lifecycle` | <code>20-kanban-lane-drag</code>（Kanban 单选泳道拖拽持久化） |
| `legacy-layout.preservation` | <code>16-dashboard-lifecycle</code>（旧 Dashboard/Interface 副本保全与插件替代）、<code>46-dashboard-native-output</code>（旧布局受控导出与插件原生打印） |
| `legacy-layout.retired` | <code>17-interface-lifecycle</code>（旧 Interface 拒绝与代码插件业务页面） |
| `lookup.aggregation` | <code>37-collection-formula-journey</code>（集合公式完整来源与独立值对照）、<code>38-calculation-chain-journey</code>（三表计算链的查询、来源和导出一致性）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合） |
| `lookup.definition-read` | <code>26-lookup-definition-read</code>（Lookup 持久定义读取） |
| `lookup.export` | <code>34-relation-lookup-data-io</code>（Relation 导入与 Lookup 文本导出）、<code>38-calculation-chain-journey</code>（三表计算链的查询、来源和导出一致性） |
| `lookup.source-pagination` | <code>29-lookup-source-pagination</code>（Lookup 来源分页读取）、<code>38-calculation-chain-journey</code>（三表计算链的查询、来源和导出一致性） |
| `mutation.authority` | <code>20-kanban-lane-drag</code>（Kanban 单选泳道拖拽持久化）、<code>21-calendar-date-move</code>（Calendar 日期拖动持久化）、<code>22-timeline-date-move</code>（Timeline 单日期拖动持久化） |
| `mutation.conflict` | <code>08-stale-conflict</code>（两次过期编辑显示明确冲突） |
| `offline.start` | <code>01-offline-first-start</code>（干净数据目录离线首次启动） |
| `plugin.action.lifecycle` | <code>17-interface-lifecycle</code>（旧 Interface 拒绝与代码插件业务页面） |
| `plugin.application.lifecycle` | <code>16-dashboard-lifecycle</code>（旧 Dashboard/Interface 副本保全与插件替代）、<code>17-interface-lifecycle</code>（旧 Interface 拒绝与代码插件业务页面） |
| `plugin.application.print` | <code>46-dashboard-native-output</code>（旧布局受控导出与插件原生打印） |
| `plugin.applications` | <code>48-plugin-applications</code>（完整插件应用与同UUID冷重启生命周期）、<code>49-plugin-application-security</code>（完整插件应用真实安全壳与renderer恢复）、<code>50-plugin-headless-budget</code>（无界面插件原生执行预算）、<code>51-plugin-application-commit-unknown</code>（完整应用原生中止与提交回执未知）、<code>53-record-manager</code>（无 Worker 记录管理应用完整用户路径） |
| `plugin.attachments` | <code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务）、<code>55-plugin-surface-outputs</code>（插件有界模板产物保存、归档与原样重印）、<code>58-plugin-integration-evidence</code>（普通事务并发争用与实际数据集 T01 产物闭环） |
| `plugin.data-io` | <code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务）、<code>53-record-manager</code>（无 Worker 记录管理应用完整用户路径） |
| `plugin.datasets` | <code>57-plugin-datasets</code>（三表一致数据集、逐分汇总与同源原生导出）、<code>58-plugin-integration-evidence</code>（普通事务并发争用与实际数据集 T01 产物闭环） |
| `plugin.document-diff` | <code>14-document-diff</code>（真实文件历史版本比较）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合）、<code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务） |
| `plugin.document-review` | <code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务） |
| `plugin.files` | <code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务） |
| `plugin.headless` | <code>50-plugin-headless-budget</code>（无界面插件原生执行预算） |
| `plugin.isolation` | <code>49-plugin-application-security</code>（完整插件应用真实安全壳与renderer恢复） |
| `plugin.lifecycle` | <code>48-plugin-applications</code>（完整插件应用与同UUID冷重启生命周期）、<code>54-plugin-models</code>（插件受控三表建模、手动映射与无损升级）、<code>56-plugin-transactions</code>（插件三表原子提交、余额保护与原结果恢复）、<code>57-plugin-datasets</code>（三表一致数据集、逐分汇总与同源原生导出） |
| `plugin.models` | <code>54-plugin-models</code>（插件受控三表建模、手动映射与无损升级）、<code>56-plugin-transactions</code>（插件三表原子提交、余额保护与原结果恢复）、<code>57-plugin-datasets</code>（三表一致数据集、逐分汇总与同源原生导出） |
| `plugin.mutation` | <code>11-plugin-mutation</code>（插件安装、重启与执行清理）、<code>47-plugin-surface-api</code>（无 Worker 插件真实页面读写）、<code>51-plugin-application-commit-unknown</code>（完整应用原生中止与提交回执未知）、<code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务）、<code>53-record-manager</code>（无 Worker 记录管理应用完整用户路径） |
| `plugin.network-gateway` | <code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务） |
| `plugin.output.artifacts` | <code>55-plugin-surface-outputs</code>（插件有界模板产物保存、归档与原样重印）、<code>58-plugin-integration-evidence</code>（普通事务并发争用与实际数据集 T01 产物闭环） |
| `plugin.output.print` | <code>48-plugin-applications</code>（完整插件应用与同UUID冷重启生命周期） |
| `plugin.subscriptions` | <code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务）、<code>53-record-manager</code>（无 Worker 记录管理应用完整用户路径） |
| `plugin.surface-api` | <code>47-plugin-surface-api</code>（无 Worker 插件真实页面读写）、<code>48-plugin-applications</code>（完整插件应用与同UUID冷重启生命周期）、<code>50-plugin-headless-budget</code>（无界面插件原生执行预算）、<code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务）、<code>53-record-manager</code>（无 Worker 记录管理应用完整用户路径）、<code>54-plugin-models</code>（插件受控三表建模、手动映射与无损升级）、<code>55-plugin-surface-outputs</code>（插件有界模板产物保存、归档与原样重印）、<code>56-plugin-transactions</code>（插件三表原子提交、余额保护与原结果恢复）、<code>57-plugin-datasets</code>（三表一致数据集、逐分汇总与同源原生导出）、<code>58-plugin-integration-evidence</code>（普通事务并发争用与实际数据集 T01 产物闭环） |
| `plugin.transactions` | <code>56-plugin-transactions</code>（插件三表原子提交、余额保护与原结果恢复）、<code>57-plugin-datasets</code>（三表一致数据集、逐分汇总与同源原生导出）、<code>58-plugin-integration-evidence</code>（普通事务并发争用与实际数据集 T01 产物闭环） |
| `plugin.ui-services` | <code>52-plugin-capability-services</code>（无 Worker 插件文件与完整能力服务） |
| `preset.conflict` | <code>19-gallery-lifecycle</code>（Gallery 创建、重开与冲突恢复） |
| `realtime.reconnect` | <code>10-sse-reconnect</code>（SSE 断线重连且不重复应用） |
| `record-document-link.lifecycle` | <code>18-workspace-search</code>（内容、文件关联与统一搜索闭环）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合） |
| `relation.import` | <code>34-relation-lookup-data-io</code>（Relation 导入与 Lookup 文本导出） |
| `relation.integrity-inspection` | <code>31-relation-pair-inspection</code>（关系完整性只读分页检查） |
| `relation.pair-edit` | <code>06-relation-fanout</code>（双向关联字段编辑、冻结计划与重开） |
| `relation.preview` | <code>28-relation-delta-preview</code>（关系预览、选择器写入与重开） |
| `relation.search` | <code>27-relation-target-search</code>（关系目标搜索） |
| `relation.write` | <code>28-relation-delta-preview</code>（关系预览、选择器写入与重开） |
| `release.smoke` | <code>01-offline-first-start</code>（干净数据目录离线首次启动）、<code>02-all-field-schema</code>（Schema v2 字段家族与稳定身份）、<code>08-stale-conflict</code>（两次过期编辑显示明确冲突）、<code>16-dashboard-lifecycle</code>（旧 Dashboard/Interface 副本保全与插件替代）、<code>45-common-field-display</code>（常用字段显示、重开与快照恢复旅程） |
| `replica.conflict` | <code>24-directory-replica-conflict</code>（双端目录副本冲突与败方恢复） |
| `replica.recovery` | <code>23-directory-replica-recovery</code>（目录副本释放、重开与进程恢复）、<code>24-directory-replica-conflict</code>（双端目录副本冲突与败方恢复） |
| `schema.query` | <code>16-dashboard-lifecycle</code>（旧 Dashboard/Interface 副本保全与插件替代）、<code>30-query-snapshot-validation</code>（查询快照只读校验） |
| `schema.v2` | <code>02-all-field-schema</code>（Schema v2 字段家族与稳定身份）、<code>03-schema-errors</code>（前端与服务端 typed diagnostic）、<code>05-formula-lifecycle</code>（常用公式界面、重算重开与迁移回滚）、<code>06-relation-fanout</code>（双向关联字段编辑、冻结计划与重开）、<code>45-common-field-display</code>（常用字段显示、重开与快照恢复旅程）、<code>54-plugin-models</code>（插件受控三表建模、手动映射与无损升级） |
| `snapshot.package` | <code>15-workspace-snapshot-package</code>（工作区切换与快照包） |
| `snapshot.restore` | <code>12-backup-consistency</code>（工作区快照恢复一致性） |
| `timeline.lifecycle` | <code>22-timeline-date-move</code>（Timeline 单日期拖动持久化） |
| `workspace-search.query` | <code>18-workspace-search</code>（内容、文件关联与统一搜索闭环）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合） |
| `workspace-search.rebuild` | <code>12-backup-consistency</code>（工作区快照恢复一致性）、<code>18-workspace-search</code>（内容、文件关联与统一搜索闭环）、<code>39-file-workflow-combination</code>（同包同UUID计算链与文件全流程组合） |
| `workspace.calendar` | <code>32-shared-work-calendar</code>（工作区共享工作日历） |
| `workspace.lifecycle` | <code>01-offline-first-start</code>（干净数据目录离线首次启动）、<code>10-sse-reconnect</code>（SSE 断线重连且不重复应用）、<code>15-workspace-snapshot-package</code>（工作区切换与快照包）、<code>23-directory-replica-recovery</code>（目录副本释放、重开与进程恢复） |
| `workspace.protection` | <code>13-protection-policy</code>（工作区保护策略与仓库验证）、<code>23-directory-replica-recovery</code>（目录副本释放、重开与进程恢复）、<code>24-directory-replica-conflict</code>（双端目录副本冲突与败方恢复） |
| `workspace.recovery` | <code>44-file-restore-crash</code>（真实Restore提交断点崩溃与同UUID冷恢复）、<code>49-plugin-application-security</code>（完整插件应用真实安全壳与renderer恢复）、<code>51-plugin-application-commit-unknown</code>（完整应用原生中止与提交回执未知） |

## 场景到能力

| 场景 | 标题 | 需求 | 能力 |
|---|---|---|---|
| <code>01-offline-first-start</code> | 干净数据目录离线首次启动 | 真实发布包在独立数据目录启动，WPF、WebView2、renderer 与 PocketBase sidecar 就绪；Python backend 仅固定平台能力按需启动，插件不启动 Node，普通首启不启动 Python；renderer 不直接外联，VibeTable 自有进程仅使用 loopback。 | `workspace.lifecycle`、`offline.start`、`release.smoke` |
| <code>02-all-field-schema</code> | Schema v2 字段家族与稳定身份 | 宿主创建空表并分配不透明表身份；通过统一 Field Settings v2 能力、计划和应用创建全部普通字段家族，附件字段设置保留大小和缩略图限制，移除受保护开关；同类型显示变更不改变字段身份；select label/color 修改不改记录内 optionId；Ctrl+Z 只撤销数据编辑、不撤销字段；停用与恢复经过回收站，renderer 无法调用旧通用 schema 写入口。 | `schema.v2`、`release.smoke` |
| <code>03-schema-errors</code> | 前端与服务端 typed diagnostic | 统一字段抽屉在本地阻止无效草稿；服务端拒绝无效 v2 字段意图并返回稳定错误码；旧 schema.validate 路由在 renderer 边界不可达。 | `schema.v2`、`contract.diagnostics` |
| <code>04-json-round-trip</code> | JSON 编辑、筛选、粘贴、导入与导出不变 | JSON 值经结构化编辑、剪贴板粘贴、host picker 导入和导出后，与权威查询做规范化深比较并保持完全一致。 | `data.json`、`data-io.round-trip` |
| <code>05-formula-lifecycle</code> | 常用公式界面、重算重开与迁移回滚 | 通过正式公式编辑器创建金额、条件分类、Unicode 文本、错误提示及日期增减→到期天数/状态→TEXT 链，TODAY/NOW 可预览保存；预览、网格、排序筛选、CSV 与关闭重开结果一致，断网可用；空表字段按冻结计划直接完成类型转换，不启动 shadow migration，并保持 fieldId 与公开 physicalName 不变；非空表启动真实 shadow migration，copying 阶段故障后回滚并保留旧字段身份、类型和值。 | `schema.v2`、`formula.recalculation` |
| <code>06-relation-fanout</code> | 双向关联字段编辑、冻结计划与重开 | 从真实字段设置修改两端名称、基数、显示字段与共享 setNull/restrict 策略，冻结计划展示两端并原子应用；重开后定义和链接身份保持。many→one 多链接冲突及公共 cascade 输入明确拒绝且不改变两端权威状态；内部迁移 cascade 能力保留。 | `schema.v2`、`relation.pair-edit`、`contract.diagnostics` |
| <code>07-attachment-history</code> | 附件全生命周期与历史恢复 | 通过 host picker 上传、另存为和替换附件，列表提供无专用票据的逻辑定位，验证实际预览产物字节长度与 SHA-256、另存为落盘字节；历史恢复后通过真实 UI 移除附件，核对权威字段为空且已保存副本不变；保留历史抽屉的 Workspace 恢复，并经公开 Product 桥接预览和应用另一修订，核对预览不改当前附件、五字段返回及恢复后的附件身份和长度。单记录历史抽屉完成命名修订创建、比较、恢复、更新指针；通过 UI 关闭并重开工作区后核对列表和记录状态，再经 UI 删除并刷新确认。 | `attachment.history`、`history.restore`、`content.named-revision` |
| <code>08-stale-conflict</code> | 两次过期编辑显示明确冲突 | 两个基于同一旧版本的编辑中，后提交者看到可操作的显式冲突，且不会静默覆盖。 | `mutation.conflict`、`release.smoke` |
| <code>09-atomic-import-scale</code> | 粘贴或导入中途失败无半提交 | 1,000 行单事务导入在中途故障后，业务记录、审计、幂等键和 outbox 均严格为零。 | `data-import.atomic` |
| <code>10-sse-reconnect</code> | SSE 断线重连且不重复应用 | 真实 sidecar 断开后 UI 自动追赶且事件只应用一次；精确终止打包 BFF 后通过 workspace 关闭/重开恢复，轮换 session epoch，并拒绝旧 epoch 写入。 | `realtime.reconnect`、`workspace.lifecycle` |
| <code>11-plugin-mutation</code> | 插件安装、重启与执行清理 | 插件安装明确告知当前工作区业务数据的信任范围。普通创建和选中行文本规范化直接提交，实际删除仍可由宿主拒绝或取消；原生文件选择和未知字段拒绝可验证；新隔离执行链不启动 Node 或 Python 插件执行器，异常与未知提交不重放。真实 Host 重启后 catalog/audit 可读，缺本机包明确失败；旧 Worker 包拒绝执行且原身份、私有设置、审计和包原件可保全导出。 | `plugin.mutation` |
| <code>12-backup-consistency</code> | 工作区快照恢复一致性 | 从当前版本界面创建并恢复工作区快照；恢复后业务数据、附件和行历史精确回到快照权威状态，同时保留快照之后产生的不可回滚审计记录与外部 ledger 链；派生搜索 generation 必须失效并重建后重新命中恢复附件。 | `snapshot.restore`、`attachment.history`、`history.restore`、`workspace-search.rebuild`、`audit.ledger` |
| <code>13-protection-policy</code> | 工作区保护策略与仓库验证 | 通过真实 Settings UI 执行 repository.verify、读取并更新 retention policy、预览 cleanup，并仅在计划确认为零删除时一次性执行 retention.apply；过期 policy revision 必须稳定拒绝，direct workspace 不伪造 replica，Apply 必须返回零删除数与零回收字节数。 | `workspace.protection` |
| <code>14-document-diff</code> | 真实文件历史版本比较 | 通过 host-only picker 导入真实 TXT 历史版本并以 restore 验证无变化会话，再经真实 upgrade 建立含77组插入/删除/替换的合成修订；从 FileRevisionTree 执行唯一 V2 session/page 路由，核对首屏≤50项、完整before/after oracle、分类计数与稳定标识、关闭后的会话过期和产物清理、effective CAS 的 stale 失败，以及 renderer 原始 materializeDiffPair 请求被拒绝。 同包 XLSX 格式/内容语料核对全部3/11组独立oracle、工作表/单元格位置、公式与缓存独立及缓存未重算警告；两sheet、10004实际稀疏cell、XFD1048576跨度和20万字共享串比较75处变化，首屏有界、完整分页稳定ID、原件及历史只读、关闭过期清理和真实截图。在仅加载首屏时导出 HTML 和 JSON，核对全部 77 条的顺序及来源版本；区分 XLSX 的公式与缓存值变化。随后通过同包受限 Worker 核对 DOCX 合同金额由 100 万元变为 120 万元的段落位置，比较基础字符/段落格式和已有修订副本，精确核对3组格式/结构变化与0组归一化变化、覆盖提示、具体位置与安全渲染、权威修订和有效指针不变及关闭清理，并记录经身份核对的 Job 成员内存采样。经真实安装入口安装由正式 SDK 构建的合成插件；关闭内置比较时由插件独立打开正式 TXT 修订对，分页核对完整内置 JSON 导出的顺序、位置、片段和覆盖提示，在同一插件会话中关闭内置窗口后读取超过摘要长度的两侧原文及 Unicode 安全限长结果，再核对插件关闭后的会话失效与产物清理。 | `file-history.diff`、`plugin.document-diff` |
| <code>15-workspace-snapshot-package</code> | 工作区切换与快照包 | 通过真实 Workspace Center 创建并打开第二个工作区，再由 switcher 完成工作区切换并拒绝旧 session epoch；在已安装 API 3.x 插件（含 current/rollback 修订、私有设置与已完成模型绑定）的源工作区通过真实 Snapshot UI 创建、open-as-new、导出与导入快照包为新 UUID，损坏快照包必须稳定失败；真实冷启动后导入工作区保留插件安装修订、设置与模型审计语义且不复制本机包，经真实升级入口恢复后私有设置与模型修订语义正确，且源工作区保全。 | `workspace.lifecycle`、`snapshot.package` |
| <code>16-dashboard-lifecycle</code> | 旧 Dashboard/Interface 副本保全与插件替代 | 旧 Dashboard/Interface：本次独立工作区由真实Host建立业务表后正常退出，离线测试seed写入三个旧集合与未知/损坏payload；重开检测逐项诊断、取消和受控导出原始定义，采用record-manager读取原业务表；前后核对稳定ID、字段、记录、附件、审计与revision，重复检测导出不写旧定义。 | `legacy-layout.preservation`、`plugin.application.lifecycle`、`schema.query`、`release.smoke` |
| <code>17-interface-lifecycle</code> | 旧 Interface 拒绝与代码插件业务页面 | 直接旧Interface/dashboard请求明确拒绝；真实record-manager安装、概览、列表导航、确认式创建/更新/规范化、订阅刷新、删除拒绝/批准和禁用再启用，保持既有业务记录身份。 | `legacy-layout.retired`、`plugin.application.lifecycle`、`plugin.action.lifecycle` |
| <code>18-workspace-search</code> | 内容、文件关联与统一搜索闭环 | 通过真实内容 UI 配置并编辑 ContentProfile 记录，经 host picker 导入 Markdown/JSON 文件并验证 FileDocument 元数据 AND/OR；建立显式 RecordDocumentLink，unlink 后显示 broken 并修复到另一文档，固定 V1 与跟随当前的关联在升级和恢复后分别核对实际打开字节，精确重启 sidecar 后重开仍一致；统一搜索重建后由键盘查询 records/files/attachments、metadata/content/current/history，并对 stale open 显式重解析；经 host picker 导入独立 OOXML fixtures，DOCX 跨 run 中文、XLSX 引用共享字符串/缓存公式和 PPTX 真实顺序/备注均可命中，未引用字符串不可命中，有限覆盖提示可见并从结果打开正确文件；将现有 DOCX 与发布 PDF、模拟签章扫描 PDF 归组，人工确认签章依据和检索代表，重启后分别定位，解除归组保留三份文件。 | `workspace-search.query`、`workspace-search.rebuild`、`content.record`、`file-history.query`、`record-document-link.lifecycle`、`attachment.search` |
| <code>19-gallery-lifecycle</code> | Gallery 创建、重开与冲突恢复 | 通过真实 Tables UI 创建并配置 Gallery，展示两条权威记录与空封面占位；离开后重新进入并选择持久视图；竞争保存造成 preset CAS 冲突，显式重载后采用权威获胜 revision 且仍保持 Gallery。 | `gallery.lifecycle`、`preset.conflict` |
| <code>20-kanban-lane-drag</code> | Kanban 单选泳道拖拽持久化 | 通过真实 Tables UI 创建并配置以单选字段分组的 Kanban；泳道显示 label 但拖拽只提交稳定 optionId，host 权威提交后移动卡片；刷新以及离开 Tables 后重开仍保持移动结果。 | `kanban.lifecycle`、`mutation.authority` |
| <code>21-calendar-date-move</code> | Calendar 日期拖动持久化 | 通过真实 Tables UI 创建 date 字段并配置 Calendar；把权威记录拖到目标日期后只经既有 mutation authority 提交，刷新以及离开 Tables 后重开仍保持目标日期。 | `calendar.lifecycle`、`mutation.authority` |
| <code>22-timeline-date-move</code> | Timeline 单日期拖动持久化 | 通过真实 Tables UI 创建 date 字段并配置无结束字段的 Timeline；把权威 point 记录拖到目标日期后只经既有 mutation authority 提交，刷新以及离开 Tables 后重开仍保持目标日期。 | `timeline.lifecycle`、`mutation.authority` |
| <code>23-directory-replica-recovery</code> | 目录副本释放、重开与进程恢复 | 通过真实 Workspace Center 创建目录镜像工作区，并在真实 Tables UI 写入表与记录；公开释放活动缓存后以同一 workspace UUID 重开，等待 database.opened，再以单次 query.page 与 replica.status 验证目录副本；精确终止 sidecar 并等待同 session 的 replacement database.opened，最后以单次查询和状态读取证明数据与副本状态保持一致。 | `workspace.lifecycle`、`workspace.protection`、`replica.recovery` |
| <code>24-directory-replica-conflict</code> | 双端目录副本冲突与败方恢复 | 两个真实 packaged Host 使用独立 local-data 与目录副本，从同一表行 seed 分叉；正常关闭后仅交换公开副本 payload，稳定重开后在 Conflict Center 选择 replica，preview 有效计划并 apply 同一 planId；query.page 验证选中的远端 marker；正常关闭并重启 Host 后验证同一行与 revision、同一 conflictId 已解决状态，公开 snapshot.list 与 UI previewRestore 证明败方 recoverySnapshotIds 仍可达；冲突解决后经正常 workspace.close 新建的 protection 及重启期间后续保护点必须公开 ready/verified 并完成本地副本发布。 | `replica.conflict`、`replica.recovery`、`workspace.protection` |
| <code>26-lookup-definition-read</code> | Lookup 持久定义读取 | 通过真实字段规划创建关联与 Lookup，再经打包 Product 桥接读取持久定义，核对目标字段、关系路径和输出类型，并与 schema.describe 的 Lookup revision 保持一致。 | `lookup.definition-read` |
| <code>27-relation-target-search</code> | 关系目标搜索 | 真实关系编辑器验证目标搜索的50/51分页、Unicode、空结果与清空恢复；不提交关联写入。 | `relation.search` |
| <code>28-relation-delta-preview</code> | 关系预览、选择器写入与重开 | 真实多值关系预览与取消保持权威只读；通过选择器提交多值增删、单值更换/清空与新建目标，验证 Lookup 刷新和工作区重开后的稳定身份与值；合成 CT-001/城轨一期案例覆盖编号与名称搜索、两关系独立显示、网格/Picker/卡片、更名刷新保留草稿、双向配置与离线重开，并保存截图。 | `relation.preview`、`relation.write` |
| <code>29-lookup-source-pagination</code> | Lookup 来源分页读取 | 通过真实字段规划与既有 mutation 建立101条关联来源，打开Lookup来源面板核对首100条，真实点击加载更多后核对101条唯一Unicode来源与分页耗尽，并比较两表权威记录及schema/data revision保持不变。 | `lookup.source-pagination` |
| <code>30-query-snapshot-validation</code> | 查询快照只读校验 | 真实 Product bridge 校验 query.page 生成的快照，覆盖省略与传入当前查询的有效结果、query_changed、实际 mutation 后的 application_write 和字段变更后的 schema_changed；逐次比较权威记录与 revision，校验过程保持零写入。 | `schema.query` |
| <code>31-relation-pair-inspection</code> | 关系完整性只读分页检查 | 通过真实字段设置检查101条来源与一个反向目标，跨两页累计端点进度且不把覆盖完整误报为健康；检查前后权威记录与revision零写入保持，页间实际mutation后续页拒绝并提示重新检查，重新检查可完成。 | `relation.integrity-inspection` |
| <code>32-shared-work-calendar</code> | 工作区共享工作日历 | 通过真实设置页保存工作区假日，首页和实际网格日期编辑器显示相同已确认规则；创建并打开B证明隔离，再正常重开A证明PB持久化，清除规则仍推进revision。S24目录副本消费证据待独立实现合入后追加。 | `workspace.calendar` |
| <code>33-host-grid-presentation</code> | Host 网格呈现与命令快捷方式保存和恢复 | 第一真实 Host 通过关键词、密度、列宽拖动、排序、冻结、隐藏和完整 OR/空值过滤控件保存，经正常退出后第二真实 Host 使用相同 local-data 与 workspace UUID 从既有工作区卡片选择原表；两阶段分别保留 CDP、control、readiness 和 lifecycle 证据，并由 Host get 与真实 UI 核对完整呈现状态恢复。 通过真实管理UI创建、编辑与执行导出及HTTPS快捷方式；原生确认取消不启动浏览器；跨工作区及第二Host重开保留定义，实际导出CSV并核对内容，再从UI删除。 | `grid.state`、`host.commands` |
| <code>34-relation-lookup-data-io</code> | Relation 导入与 Lookup 文本导出 | 复用固定 corpus，先通过真实 Host 文件选择授权与公开 Product bridge 按唯一 Code 导入稳定关系 ID，拒绝无匹配和非唯一匹配；CSV 导出 Lookup 的中文、公式样文本与空关系，排除计算列导入并拒绝直接写入，核对拒绝及导出前后两端权威记录和 revision 不变。再从真实 UI 验证来源列冲突会阻止导入，显式指定关系映射后重新预检，确认忽略未映射列才可写入，随后选取 Lookup 列导出，独立读取 CSV 与 XLSX 产物核对中文、公式样文本（字符串而非公式）与稳定关系 ID，确认 UI 导出不改变两端权威记录。 | `relation.import`、`lookup.export` |
| <code>35-data-io-interoperability</code> | 数据互操作代表矩阵 | 从冻结语料出发，真实工具栏导入 UTF-8 BOM CSV 的 NFC/NFD、Emoji/ZWJ、CJK、RTL 与 locale-case 代表值及日期文本，一次真实取消保持权威与 revision 不变，重新选择后确认；XLSX 原生日期/毫秒与公式样文本经同一 UI 导入，CSV 与 XLSX 导出独立读文件核对码点、日期 wire 文本与字符串单元格；源与目标使用 CJK+NFD+Emoji 文件名，至少一条超过 260 字符的路径经真实 Host 授权导入；导出前后权威行与 schema/data revision 保持不变。 | `data-io.interop` |
| <code>36-backend-import-exit</code> | 运行中导入遇 Python 退出仍保留 Host 状态 | 真实 1,000 行导入在 Go 首条未提交记录后精确终止 Python，Host 仍可查询 aborted/业务结果待核实快照，不伪报零写入或自动重放，UI 离开忙碌状态。 | `data-import.atomic` |
| <code>37-collection-formula-journey</code> | 集合公式完整来源与独立值对照 | 真实公式工作台选择来源表与字段，创建 SUMIF、COUNTIF、去重拼接和日期区间公式；165 条合成来源覆盖 0/1/160 匹配，与独立 JavaScript oracle 及同条件 Lookup 对照，验证来源进入退出、删除、金额与日期窗口变化、稳定身份重命名、CSV 导出和工作区重开。 | `formula.collections`、`formula.lifecycle`、`lookup.aggregation` |
| <code>38-calculation-chain-journey</code> | 三表计算链的查询、来源和导出一致性 | 201条纯合成来源经真实CSV导入，覆盖199/1/0匹配；从可见编辑器创建条件SUM Lookup、第二层Formula及第三表集合Formula，编辑来源值和已保存公式后对照独立oracle；通过可见字段编辑器创建跨表Relation、关系SUM Lookup及依赖Formula，目标字段重命名后保持稳定身份和链值。对第三表计算值真实筛选排序，核对完整结果计数与网格顺序；条件Lookup来源面板翻页逐条核对全部199项；CSV/XLSX与同快照oracle逐值及顺序一致且公式样文本不可执行，计算列保持只读。经WorkspaceCenter关闭重开后恢复同一身份、计算值和视图；沿用runner无外网与进程清理门禁。 | `formula.collections`、`formula.lifecycle`、`lookup.aggregation`、`lookup.source-pagination`、`lookup.export` |
| <code>39-file-workflow-combination</code> | 同包同UUID计算链与文件全流程组合 | 同一发布包内同一workspace UUID先跑完整S38三表计算链与完整S14真实文件比较，再经真实内容UI把DOCX/XLSX两个合格文档链接到计算主表合同甲记录，并从关联卡真实点击查看文件版本进入对应文档版本树；中文当前/历史内容搜索真实点击并按目标文档与修订定位；从真实版本树祖先节点“恢复为新版本”，恢复后文件列表、有效指针、物化字节与不可变历史一致，两文档全部当前命中只能绑定新恢复修订且必须保留正文正向命中，无需手工重建索引；恢复前后对比0组差异，恢复前打开的有效修订比较以sessionExpired拒绝继续；首Host正常退出后第二真实Host同manifest UUID冷重开，独立字面oracle（甲199/994/2982/2983、乙1/7/21/22、丙0/0/0/1、首行金额4）与稳定字段身份、持久筛选两行降序、同两文件当前/物化及记录链接全部对齐，再核对两文档当前正文命中绑定恢复修订且升级时旧词不再冒充当前。 | `formula.collections`、`lookup.aggregation`、`file-history.diff`、`plugin.document-diff`、`file-history.query`、`workspace-search.query`、`workspace-search.rebuild`、`content.record`、`record-document-link.lifecycle`、`history.restore` |
| <code>40-file-history-capacity</code> | 合法容量边界真实冷打开资格 | test-only Go producer 在全新合成root下生成近限（9,980文档/9,990修订）与最大链深4096两个合法FileHistory工作区（绑定真实claim/fence/LastSessionEpoch的desktop-runtime-authority）；每个scale由独立真实Host冷启动经正常连接/注册/打开UI路径接入同UUID工作区，无手改registry/SQL；真实RPC queryDocuments首页与readTree全链各≤2s、冷打开≤30s冻结预算，全部formal链在真实WebView完整绘制first/effective行且aria-current成功、无栈错误；producer分别测量Go TotalAlloc，UI仅记录耗时不宣称内核峰值；两scale均status与lifecycle通过才组合通过。 | `file-history.capacity` |
| <code>41-file-document-operations</code> | 文件排序分页与外部身份确认 | 真实Host picker导入一项，再由同UUID工作区正常启动watcher扫描100项不同内容合成文件；真实文件UI100/后页的原始document.listLoaded与独立纳秒时间降序/documentId并列顺序、101项路径全集及字面bytes对齐，不靠store去重掩盖漏重。同名不同内容保留不同身份；外部rename/move/copy须经真实pending用户确认，移动保持documentId/effective/history，复制生成新身份且源不变；旧missing删除确认以稳定stale码原子拒绝并保留当前路径/内容/pending。丢失状态经Host picker重连后保持身份/路径、追加formal、不可变历史与新字面bytes一致。不包含OS打开/预览/拖出。 | `file-history.query`、`file-document.identity` |
| <code>42-file-document-native-operations</code> | FileDocument真实Windows打开预览与拖出 | 真实FileDocument picker导入合成TXT并核manifest UUID/documentId/path/effective与字面bytes；真实UI拖出由生产DoDragDrop与FileDrop到本次合成drop目标，Copy核相关operationId/source/path及实际目标bytes，Escape取消不冒充Copy；真实默认打开观察TXT对应新进程/窗口；独立固定纯文本、无脚本/外联的合成HTML经真实picker导入，按真实capability调用系统Preview Handler并观察独立host的COM DoPreview结果。无默认打开或HTML预览handler时明确能力失败，禁止Fake成功或修改系统关联/COM注册；TXT与HTML的原导入源、物化字节、完整元数据与有效修订均保持。不覆盖排序分页/版本叶子。 | `file-document.native-operations` |
| <code>43-file-revision-leaves</code> | 文件autosave正式分支与叶子恢复激活 | 真实Host picker导入formal V1，同UUID正常关闭/外部保存/重开两次由真实startup watcher追加autosave；真实树从首autosave升级formal V2生成兄弟分支，分别从非当前叶子恢复为新formal V3与设为当前分支，核parent/effective/ordinal/formal/source、旧修订全对象不变及独立字面物化bytes；再次同UUID重开核权威树和列表有效指针。不用上传替代叶子恢复，不声称覆盖Restore异常或崩溃。 | `history.restore`、`file-history.branches` |
| <code>44-file-restore-crash</code> | 真实Restore提交断点崩溃与同UUID冷恢复 | 合成TXT经真实picker导入并经既有picker RPC契约准备较新formal fixture后（真实UI升级独立由S43验收），从所选历史修订真实UI Restore；暂停并原样释放唯一outbound envelope，在该operation的持久head/receipt、prepared intent与applied材料化日志均独立匹配后，终止本次唯一verified sidecar及其自有Host作用域，核崩溃后持久状态未被自动重启恢复且全部自有进程与端口退出。第二正常Host重开同UUID，验证只恢复一条新formal Restore、parent/source/ordinal、旧历史和字面bytes保持、intent收敛及journal清理；相同旧请求被拒绝、不再追加。崩溃前保留干净renderer及仅此Restore在途的bridge检查点，不把同进程Close/Open或故障seam单测当真实崩溃资格。 | `history.restore`、`file-history.branches`、`workspace.recovery` |
| <code>45-common-field-display</code> | 常用字段显示、重开与快照恢复旅程 | 独立场景执行常用字段显示完整旅程：进度百分比与起止边界保持原值；评分预设预检解释非法样本并阻止应用且零写入；电话、布尔自定义文字、时间毫秒与瞬间时区/精度按保存配置渲染；select改名停用保留稳定optionId与多选原始顺序；富文本为有界纯文本摘要不执行脚本；正常关闭重开后同workspace UUID递增session epoch并恢复显示参数与原值；Snapshot捕获规范显示配置，可见变更后真实恢复；新建Gallery卡片与网格显示一致。全程不唤醒按需Worker。 | `schema.v2`、`release.smoke` |
| <code>46-dashboard-native-output</code> | 旧布局受控导出与插件原生打印 | 旧布局JSON保存取消不改已有文件、renderer内容/路径伪造拒绝、Host权威快照受控结算；新代码插件真实WebView2原生打印仅报告opened，取消/导航后隔离内容和清理边界通过。 | `legacy-layout.preservation`、`plugin.application.print` |
| <code>47-plugin-surface-api</code> | 无 Worker 插件真实页面读写 | 旧 Worker 包明确拒绝安装，以真实manifest.v2安装和实际隔离frame通过公开SDK读取550条200/200/150记录、保存私设、编辑草稿并经Host任务和Go直接提交，记录真实页面、Host任务、审计及权威结果。场景11继续覆盖破坏性确认、拒绝、取消、重开与旧包保全。 | `plugin.surface-api`、`plugin.mutation` |
| <code>48-plugin-applications</code> | 完整插件应用与同UUID冷重启生命周期 | 真实WPF安装无Worker包，两同名插件独立scope、同一插件双合成workspace独立installation/私设/业务行、旧token/未消费file grant/表拒绝且新scope正常；原workspace升级卸载不改另一workspace；三hash页、长期70调用、headless完成失败取消与回收；第二冷Host同UUID新epoch核破坏性操作的原生键鼠确认、旧数据声明变更无需权限增量审批的升级、失败保快照、禁用撤权、缺包恢复及卸载业务记录保留；当前应用原生打印opened-only与body/portal白名单；真实预览PDF首末行/多页、取消afterprint后再打印、原生预览期间导航快照不泄漏平台。 | `plugin.applications`、`plugin.lifecycle`、`plugin.surface-api`、`plugin.output.print` |
| <code>49-plugin-application-security</code> | 完整插件应用真实安全壳与renderer恢复 | 同包真实WebView2 CSP跨插件脚本/fetch/内联/编码穿越、顶层导航、伪造消息与宿主对象拒绝；合成死循环后真实WPF SendInput停止与同env恢复、旧renderer释放和token拒绝；真实renderer崩溃自动恢复且数据保留；实际明暗主题、受控GitHub runner系统高对比及finally恢复、125%内容scale与实际DPI观察；截图记录真实WebView应用及恢复侧栏，原生菜单SendInput、系统对比度回执与CPU前后进程另存原始证据。 | `plugin.applications`、`plugin.isolation`、`workspace.recovery` |
| <code>50-plugin-headless-budget</code> | 无界面插件原生执行预算 | 真实合成模块不finish并持续timer，在实际frame创建后的两分钟原生预算到期后撤权和恢复；隐藏frame被释放、旧token拒绝、原生界面仍可操作；应用页面不设总寿命。 | `plugin.applications`、`plugin.headless`、`plugin.surface-api` |
| <code>51-plugin-application-commit-unknown</code> | 完整应用原生中止与提交回执未知 | 同包真实插件无前序记录写入，在既有Go after_record合成barrier处无通用权限确认地启动唯一创建操作；Native SendInput停止并确认生产恢复封token后释放barrier，新renderer保留Host unknown并独立读取权威数据，不误报回滚、不重放、不恢复旧token。 | `plugin.applications`、`plugin.mutation`、`workspace.recovery` |
| <code>52-plugin-capability-services</code> | 无 Worker 插件文件与完整能力服务 | 独立file-io场景在合成工作区以真实SDK编译无Worker应用；Job-owned原生picker取消/选择和SendInput精确确认拒绝/批准，普通文件逐字节读写、普通附件添加和导入预览任务直接提交，并经真实 SDK 读取完整 1 MiB 附件、显式字段CSV导出实际落盘；无 data 声明且 read 风险的插件读取启用后新增表，创建、修改、删除记录及写入合法自关系、非法批次零提交、范围内单调失效通知、任务成功和批准前取消零提交、context/通知/返回、拒绝退休的 surface token、跨 surface 原生文件 grant 和旧附件 ID，稳定附件引用在另一启用插件中可读、移除后失效。受控 loopback 服务验证原生精确 origin 审批、非 AI 二进制 POST、64 KiB 分块及 16/32 MiB 上限、取消/超时/迭代早退真实关闭、POST 不重放、跨 origin 或跨插件凭据隔离及删除撤销。同包安装独立文档审查应用，关闭内置比较后分批分析合成 DOCX 的金额、日期、条款及纯格式变动，核对 Dify 输入和原生报告中实际的 14 pt 字号。受控 Dify v1 覆盖阻塞和 UTF-8 分块流式响应、流提前结束、2 秒超时、HTTP 200 业务失败、非法 JSON、无效来源、空结果、部分完成、本地取消与远端停止回执丢失。工作流在旧版本上运行时从正式桥接推进当前修订，拒绝迟到建议。原生报告重开后仍可定位原版本来源，禁用插件后仍能使用内置比较。真实打印保持48、unknown保持51独立门禁；非受控CI不得打开本场景原生对话框。 | `plugin.surface-api`、`plugin.mutation`、`plugin.files`、`plugin.attachments`、`plugin.data-io`、`plugin.subscriptions`、`plugin.ui-services`、`plugin.network-gateway`、`plugin.document-diff`、`plugin.document-review` |
| <code>53-record-manager</code> | 无 Worker 记录管理应用完整用户路径 | 同一WPF/WebView2包在独立合成工作区安装真实记录管理源码构建包，核对三页路由与权威总数、创建/修改、无需通用权限确认的批量规范化、外部失效刷新、真实CSV原生选址与落盘、重开、受控删除拒绝及批准、禁用恢复与持久记录。保留52原能力门禁；沿既有Host-owned进程清理及证据归档，无静态demo替代。 | `plugin.applications`、`plugin.surface-api`、`plugin.mutation`、`plugin.data-io`、`plugin.subscriptions` |
| <code>54-plugin-models</code> | 插件受控三表建模、手动映射与无损升级 | 真实WPF/WebView2合成插件经原生精确计划确认创建三表及原生关系，重复初始化保持canonical身份；原生映射异名逻辑字段至已有表，未映射和升级待确认期间均可读取普通业务表及用户扩展字段；确认增量字段后重开恢复持久绑定，frame 仍不能请求内部建模目录。 | `plugin.surface-api`、`plugin.models`、`plugin.lifecycle`、`schema.v2` |
| <code>55-plugin-surface-outputs</code> | 插件有界模板产物保存、归档与原样重印 | 真实WPF/WebView2中的合成插件通过公开SDK生成普通及大于1MiB的XLSX，原生选址落盘、Host确认归档；重开页面读取不可变原产物并原样重印，新模板生成新实例，超出32MiB明确拒绝。独立ZIP/XML读取器核对文件内容与字节一致，保存和重印不改变业务字段。 | `plugin.surface-api`、`plugin.output.artifacts`、`plugin.attachments` |
| <code>56-plugin-transactions</code> | 插件三表原子提交、余额保护与原结果恢复 | 真实WPF/WebView2合成插件通过公开 SDK 和原生确认登记规则，普通三表计划预览零写入并直接提交，同requestId重复提交及重开查询返回原结果，新增占用超过余额整笔拒绝且不留下孤儿行；缺失requestId明确unknown。并发、撤权及丢回执故障由同契约Go/Host测试补足。 | `plugin.surface-api`、`plugin.transactions`、`plugin.models`、`plugin.lifecycle` |
| <code>57-plugin-datasets</code> | 三表一致数据集、逐分汇总与同源原生导出 | 固定组合的真实WPF/WebView2应用公开SDK建模及受保护事务提交头、行、分配，产生两表各201行，分页明细与精确汇总同源；原生取消与保存后由独立CSV读取器逐行对账，并发改动明确stale、显式刷新、重挂载释放资源。 | `plugin.surface-api`、`plugin.datasets`、`plugin.transactions`、`plugin.models`、`plugin.lifecycle` |
| <code>58-plugin-integration-evidence</code> | 普通事务并发争用与实际数据集 T01 产物闭环 | 同一真实WPF/WebView2工作区经公开SDK建立余额10合成头，两个各申请 8 的独立请求在任一提交前均已准备，并发提交无需权限确认。精确匹配提交回执与预览效果，恰好一个成功，另一个明确未提交或计划失效，权威查询占用8剩余2无孤儿行。同一路径打开同版本三表数据集，从真实canonical行生成T01模板产物，原生取消/保存、归档普通file字段、关闭重开、重印及改数后重印由独立解析器对账行、精确金额、完整版本与不可变原版本。 | `plugin.surface-api`、`plugin.transactions`、`plugin.datasets`、`plugin.output.artifacts`、`plugin.attachments` |
