# Plugin API 3.x 参考

这是面向插件作者的 TypeScript SDK 参考。安装、权限和打包步骤见
[插件开发指南](plugin-development.md)，完整业务例子见 [简化 ERP](../examples/plugins/simple-erp/README.md)。
权威实现为 `sdk/plugin/src/surface.ts`、`surface-ui.ts`、`data.ts` 和
`contracts/plugin-surface-api.v1.json`。SDK 是主仓内的 private 包，尚未发布到 npm；请固定
包含所用能力的 VibeTable commit，使用同一 checkout 的 CLI、SDK 和 Host。

页面绘制遵循[插件 UI 规范](plugin-ui.md)。SDK 提供展示快照及消息通道，插件自行实现布局、
控件、校验、焦点与状态展示；没有自动渲染组件库。

## 初始化与生命周期

```ts
import { createSurfaceClient, type SurfacePresentation } from "@vibetable/plugin-sdk";
const api = createSurfaceClient(window.name);
const context = await api.context.read();
function applyTheme(theme: SurfacePresentation) {
  document.documentElement.style.colorScheme = theme.mode;
  document.documentElement.dataset.theme = theme.mode;
  document.documentElement.dataset.density = theme.density;
  const style = document.documentElement.style;
  for (const key of Array.from({ length: style.length }, (_, i) => style.item(i))) {
    if (key.startsWith("--vt-plugin-")) style.removeProperty(key);
  }
  for (const [name, value] of Object.entries(theme.variables)) {
    style.setProperty(name, value);
  }
}
let receivedTheme = false;
const stopTheme = api.context.onChanged(theme => { receivedTheme = true; applyTheme(theme); });
const initial = await api.context.current();
if (!receivedTheme) applyTheme(initial);
window.addEventListener("pagehide", () => { stopTheme(); api.dispose(); }, { once: true });
```

必须在 Host 创建的隔离 frame 内运行，不能在普通浏览器直接连 PocketBase。`window.name` 是
Host 提供的 surface token；不能自己生成或跨页面共享。`context.read()` 返回授权上下文及展示
偏好；`context.current()` / `onChanged()` 只返回或监听主题、语言、密度等展示信息，不授予数据权限。

## 方法速查

| SDK 方法 | 返回值 / 用途 | 权限及注意事项 |
| --- | --- | --- |
| `context.read()` | `CommandContext` | Host 绑定的工作区、活动表、选择上下文；`surfacePhase` 为当前 surface 的宿主授权阶段（后台预热为 `background`，缺省 `foreground`） |
| `data.describe({accepts, collection?})` | `DataCatalog \| DataDescription` | 省略表时返回当前工作区业务表目录，指定表时返回字段元数据 |
| `data.query(request, signal?)` | `DataQueryPage & {rowGuards}` | 字段、筛选和排序按当前表的 Schema 验证 |
| `data.pages(request, signal?)` | 异步分页迭代器 | **本次新增 SDK 帮助方法**，不新增 Host 协议；自动管理继续页游标 |
| `data.releaseCursor(cursor)` | `Promise<void>` | 放弃手动分页时释放句柄 |
| `data.subscribe({collection}, listener, signal?)` | `{subscriptionId}` | 失效通知，不是数据；先订阅再查询 |
| `data.unsubscribe(subscriptionId)` | `Promise<void>` | 释放本页面订阅 |
| `data.versions(request, signal?)` | `DataVersions` | 一次事务批量读取 1–64 个业务表的精确版本，使用显式字段投影；不读行 |
| `data.openSnapshot(request, signal?)` | `DataSnapshot` | 一次事务物化 1–64 个来源的只读快照（行、rowGuard、#589 版本向量），关闭事务后才发句柄；`page`/`pages`（单来源网络页）/`readBatch`（跨来源批）/`close` |
| `mutation.preview(plan)` | `{planId, affectedCount}` | 单表 create/update/delete 计划；不会写入 |
| `mutation.submit(planId, signal?)` | `{status, taskId}` | 按冻结计划提交。删除记录或归档产物时请求原生确认。`status` 为 `succeeded` 或 `rejected` |
| `transaction.configure({declaration}, signal?)` | 配置回执或 null | 已安装声明与已确认模型；精确原生确认后登记持久保护规则 |
| `transaction.preview({plan, requestId?, refresh?}, signal?)` | `TransactionStatus` | 保存规范计划并签发业务 ID；显式 refresh 保留原 ID，更新影响边界并重新确认 |
| `transaction.submit({requestId}, signal?)` | `TransactionApplied \| TransactionUnknown \| null` | 单次原子提交，破坏性影响须原生确认；没有自动重试 |
| `transaction.status({requestId}, signal?)` | `TransactionStatus` | 当前授权下读取 prepared/applied/unknown；不触发提交 |
| `storage.get/set/delete(key, ...)` | JSON 值 / 完成回执 | `privateStorage`；工作区及插件私有设置，不能代替业务表 |
| `file.pickRead(options?)` | `ReadGrant \| null` | `pickRead`，调用 `read()` 得到字节；取消为 null |
| `file.pickWrite(options)` | `WriteGrant \| null` | `pickWrite`，调用 `write(bytes)`；不返回文件路径 |
| `attachments.list(target)` / `read(id)` | 附件引用 / 字节 | 稳定引用绑定工作区、记录、字段、当前存储成员及版本。替换后重新列举 |
| `attachments.previewChange(request)` | 写入预览或 null | 文件原生选择及行保护；后续调用 `mutation.submit` |
| `data.previewImport(request)` | `SurfaceIoTask<SurfaceImportPreview> \| null` | 原生选择 CSV/XLSX；预览有错误时没有 planId |
| `data.export(request)` | IO 任务或 null | 字段显式列举；格式 csv/xlsx；原生选择保存位置 |
| `tasks.list()` / `onChanged(listener)` | 本页面宿主任务投影 | 不含其它插件任务或批准能力 |
| `tasks.cancel(taskId)` | `{cancelRequested}` | 只表示请求已受理，不是取消终态 |
| `ui.notifications.show(text)` | 完成回执 | 纯文本提示，每条最多 500 字符 |
| `ui.navigation.back()` | `{navigated}` | 返回平台；false 表示离开被阻止 |
| `ui.navigation.openFieldProtection()` | `{navigated}` | 在当前前台应用页面打开宿主「设置 → 插件字段保护」，预选此插件 |
| `fieldProtection.status()` | `SurfaceFieldProtectionStatus` | 在前台读取宿主权威保护状态，包含当前声明字段及此插件全部持久保护的计数 |
| `ui.capabilities()` | 支持及不支持的方法列表 | 同步展示能力查询，不是权限查询 |
| `output.print(signal?)` | `{opened:true}` | 仅当前可见 application；表示已开预览，不表示打印成功 |
| `lifecycle.current()` / `onChanged(listener)` | `SurfacePhase \| undefined` / 取消函数 | 仅声明 `compatibility.surfaceLifecycle` 的插件会被后台预热；阶段由 Host 决定，插件只观察 |
| `lifecycle.whenForeground(signal?)` | `Promise<SurfacePhase>` | 等到用户打开页面；无超时，用 `AbortSignal` 取消；关闭后拒绝 `plugin_surface_closed` |
| `lifecycle.readyToActivate()` | void | **应用就绪握手**：首屏已渲染、可承接前台激活时调用一次；幂等、永不抛；仅 lifecycle 声明插件有效，旧 Host 静默；详见“后台预热生命周期” |
| `dispose()` | void | 关闭客户端，释放监听及句柄 |

插件可在 `permissions.fieldProtection` 中声明模型字段，契约为
`vibetable.plugin-field-protection.v1`，字段列表为 `[{entity, field}]`。默认关闭保护。
管理员在宿主设置中选择实际表字段并启用，之后只有保护所属的插件安装可通过已授权的写入操作修改。
宿主设置也支持解除旧绑定或卸载插件留下的保护。SDK 返回的
`currentProtectedCount` 统计当前安装和映射，`activeProtectionCount` 还包括仍生效的旧记录。

## 查询与分页

模型配置 `model.configure({mode: "map"})` 由原生 Host 分页读取表摘要，每页最多 32 项，且完整响应
（包括模型声明和继续页信息）按生产 JSON 编码不得超过 1 MiB；单项无法容纳时明确拒绝。选中表后，
才按该表的 `schemaRevision` 分页读取字段摘要。每页保持 1 MiB 消息预算，并重新核对工作区、
安装及所选表结构。此目录不提供给插件 frame；结构变化后须重新配置。实际提交的完成回执经
请求、安装、模型和完成范围校验后保留成功，切换工作区不会把旧任务通知给新工作区。

安装并启用插件，即信任它通过正式 API 访问当前工作区登记的普通业务表，包括其它插件创建的表以及后来增加的表和字段。旧包的 `permissions.data` 仅供兼容读取。模型绑定提供业务语义，字段写保护、行守卫和事务规则继续约束写入。

先协商 `accepts: ["vibetable.plugin-data.v2"]`，用元数据的 `collection` 和 `fieldId` 查询。
显示名不保证唯一，不能直接作为查询标识符。示例 ERP 会检查显示名唯一后映射为稳定 ID。

```ts
const metadata = await api.data.describe({
  accepts: ["vibetable.plugin-data.v2"], collection,
});
if (!("fields" in metadata)) throw new Error("未收到字段元数据");
const query = {
  contract: "vibetable.plugin-query.v2" as const,
  collection, fields: ["id", priceFieldId],
  filters: [{ field: priceFieldId, operator: "gte" as const, value: 0 }],
  pageSize: 200,
};
for await (const page of api.data.pages(query, abortController.signal)) {
  if (!page.complete) throw new Error("计算字段未就绪，不能报告完整结果");
  consume(page.items, page.rowGuards);
}
```

`pages()` 惰性请求每一页，开始迭代时复制查询参数，继续页保持相同条件；正常耗尽、`break`、
消费代码抛错和查询因取消退出时释放剩余游标。清理失败也会抛错，SDK 保留句柄直到显式释放或客户端关闭。
它不聚合、不重试、不保证跨表快照；`complete` 保留 Host 原义，由业务决定是否接受不完整计算值。
手动调用 `iterator.next()` 的代码也必须在放弃时 `await iterator.return()`；推荐 `for await`。

`query()` 单页最多 200 条。`totalRows` 是表总行数，`filteredRows` 是筛选后行数，`items.length`
只是当前页条数。`ids` 最多 200 个；继续页使用 opaque 单次游标，不允许把游标存成持久分页位置。
排序、筛选能力以字段的 `sortable` / `filterOperators` 为准。computed 值包含 `{state,value,fresh}`；
关联值是原始 ID，不自动展开其它表。

## 保存订单：单表原子写入

以下 `orders`、`productFieldId` 等必须来自业务表元数据，金额按非负安全整数“分”保存。

```ts
const quantity = 2;
const unitPriceCents = 1299;
const amountCents = quantity * unitPriceCents;
if (!Number.isSafeInteger(amountCents)) throw new Error("金额超出精确范围");
const preview = await api.mutation.preview({
  contract: "vibetable.surface-mutation-plan.v1",
  collection: orders.collection, schemaRevision: orders.schemaRevision,
  operations: [{ kind: "create", values: {
    [productFieldId]: productId, [customerFieldId]: customerId,
    [quantityFieldId]: quantity, [priceFieldId]: unitPriceCents,
    [totalFieldId]: amountCents,
  } }],
});
const outcome = await api.mutation.submit(preview.planId);
if (outcome.status === "rejected") return; // 保留表单，不显示“保存成功”
// 成功后重新查询权威数据，不从本地猜测新记录 ID。
```

更新操作形态为 `{kind:"update", primaryKey, expectedDigest, values}`，删除为
`{kind:"delete", primaryKey, expectedDigest}`。`expectedDigest` 必须取自最近查询的
`page.rowGuards[primaryKey]`，不能本地计算。它是 Go 的既有并发保护契约。计划每次 1–1000 个
操作，覆盖单表；任一冲突整批失败。跨表业务使用下述 transaction 能力；外部服务使用单独配置的服务连接，业务表通过上述数据 API 访问。

`planId` 绑定当前页面和精确计划且一次消费，插件不能传 `approved`。用户拒绝不写入；
`plugin_commit_unknown` 表示未获得可确认结果，可能已经写入，必须核对记录与任务，不能自动重放。

## 跨表事务与恢复

manifest 的 `permissions.transactions` 声明闭集业务规则，引用已经由 `model.configure` 完成绑定的
logical 实体及字段。`transaction.configure({declaration}, signal?)` 必须传入与已安装 manifest
完全相同的声明；Host 原生窗口展示规则、绑定及保护后果，经确认并验证现有数据后才持久登记。
每个声明最多 205 条规则，可用 `unique`、`reference`、`conservation`、`balance`、`state`、`sameTarget`、`groupSameTarget`、`atMostOne`、`parentFreeze`、`reservationBalance`、`reversalBalance`、`allocationBalance`、`settlementBalance` 和 `changeEvidence`。
`sameTarget` 和 `balance.currentWhen` 的有界关系路径见[插件逻辑模型](plugin-model.md)；`parentFreeze`、`reservationBalance`、`reversalBalance`、`allocationBalance`、`settlementBalance` 与 `changeEvidence` 的固定结构、权威阶段/用途路径与数量不变量同样见[插件逻辑模型](plugin-model.md)。登记后普通编辑、导入、撤销和关系联动也受保护，插件停用或卸载不解除保护。`reversalBalance` 保护无来源退回的原行归属与确认累计量，失败通过 `transaction.reversal_invalid`、`transaction.reversal_mismatch` 或 `transaction.reversal_exceeded` 明确返回 not-committed；数量格式错误继续使用既有 decimal 错误。

`decimals` 指定 `{entity,field,storage,scale,digits}`，可选 `sign` 为 `nonnegative` 或 `positive`，可选 `nullable:true` 表示仅显式 null 合法（不得用于求和/预算字段）。省略时接受有符号数。`decimalText` 绑定 Text，值使用规范十进制
字符串；`integerUnits` 绑定整数 Number，值为安全整数最小单位。scale 为 0–18，digits 为
1–38，且 scale 不大于 digits；拒绝超精度、溢出、隐式舍入及 null 代零。普通小数 Number
不能当作可无损恢复的精确金额。

```ts
const prepared = await api.transaction.preview({ plan: {
  contract: "vibetable.transaction-plan.v1", modelId: "orders",
  operations: [
    { entity: "headers", kind: "create", tempId: "head", values: { number: "SYNTHETIC-001" } },
    { entity: "lines", kind: "create", tempId: "line", values: {
      header: { entity: "headers", tempId: "head" }, amount: "0.30",
    } },
  ],
} });
if (prepared.status !== "prepared") return;
// 在提交前保存业务 requestId；重开后用原 ID 查询，不生成替代请求。
await api.storage.set("pending-transaction", prepared.requestId);
const result = await api.transaction.submit({ requestId: prepared.requestId }, signal);
if (result?.status === "applied") consume(result.newIds, result.receipt);
```

完整类型从 SDK 导出的 `TransactionDeclaration`、`TransactionRule`、`TransactionPlan` 和
`TransactionStatus` 读取。新建用 `(entity,tempId)` 引用同一计划里的新行，支持循环关系；已有
关联用记录 ID。update/delete/archive/restore 必须提供 `recordId` 和查询得到的 `expectedDigest`。
整份消息至多 1 MiB、计划至多 1000 操作；派生写、规则读取及结果另有权威总预算，超限整笔拒绝。
不会静默拆成多个单表提交。prepared 返回权威 `effects`（含双向关联派生行）、提交前
`dataRevisions` 和 `previewRevision`；effects 包含实际表/记录/操作、结构修订和已有行的
`expectedDigest`。Host 原生确认显示各表操作数量及完整显式和派生操作明细，插件不能自行批准或
调用 Host-only `transaction.commit`。

`transaction.preview({plan,requestId})` 只核对原计划，规范化输入不同报 `transaction.input_conflict`；
用户显式调用 `transaction.preview({plan,requestId,refresh:true})`，才在原请求仍有效且未成功时
刷新同一计划的影响边界；保留原 ID 与新建 ID 映射，推进 `previewRevision`，之后必须重新原生确认。
Host 将确认的版本传给 commit，Go 在同一业务事务内核对该版本、effects 和 dataRevisions；
变化报 `transaction.plan_stale`，整笔拒绝。SDK 不自动刷新；影响预览不替代提交时的完整余额等规则检查。
旧 ID 缺失或恢复围栏失效返回 `unknown`，不会重新签发。`transaction.status({requestId}, signal?)`
在当前授权下返回 `prepared`、原 `applied`（包含稳定 `newIds` 和逐表逐行回执）或 `unknown`。
同一安装的模型与规则仅追加定义，并保留原先涉及的物理绑定时，可按原 ID 查询已应用回执。升级前的待提交计划须重新预览并确认。
关闭再开、丢失 acknowledgement 或收到 `plugin_commit_unknown` 后只查询原 ID；SDK 从不自动
重试 submit，不以 `unknown` 换 key 补交。用户拒绝确认返回 null；迟到取消和后续通知失败不撤回
已确认成功。每次 Host task 独立于持久业务 requestId，任务列表不会把并发操作合并成一个任务。

## 一致数据集与精确汇总

API 3.x 增量能力 `vibetable.plugin-dataset.v1` 提供同一短事务中的 1–3 表只读投影。
需要该能力的 manifest 可声明 `compatibility.dataset: "vibetable.plugin-dataset.v1"`；SDK
`dataset.open` 协商精确 contract，不兼容的 Host 明确报 `plugin_api_unsupported`。Host 产品版本
不用于推断该能力是否存在。通过登记的业务表和显式 canonical 字段 ID 打开数据集，结果仅包含请求的投影。

```ts
const dataset = await api.dataset.open({
  contract: "vibetable.plugin-dataset.v1",
  sources: [{
    query: { contract: "vibetable.plugin-query.v2", collection, fields: ["id", amountFieldId] },
    groupBy: [],
    sums: [{ field: amountFieldId, storage: "decimalText", scale: 2, digits: 38 }],
  }],
}, signal);
try {
  const total = await dataset.summary(collection, signal);
  const firstPage = await dataset.page(collection, 0, 200, signal);
  // 展示 firstPage 与 total；用户点击保存时仍使用这个 dataset。
  const saved = await dataset.export(collection, "合成明细.csv", signal);
  // null 是原生选址取消；成功回执包含同一 datasetId、versions 和 rowsWritten。
} finally {
  await dataset.release();
}
```

源查询复用既有 filters/sorts/ids，不接受 cursor/pageSize、SQL、join 或新查询 DSL；分组和
求和字段必须出现在投影中。关系返回原始 ID，本地公式递归核对有效依赖。跨表公式、lookup、关系路径计算及 computed 筛选报
`plugin_dataset_computed_unsupported` 或既有 computed unsupported 错误，不回退原始 label。

金额与受保护事务共用整数系数：`decimalText` 保存定标十进制文本，`integerUnits` 保存安全
整数最小单位，scale≤18、digits≤38；汇总始终返回定标字符串。null、0、未知文本、空白未分配和
computed pending 分别计数；有未知、未分配或 pending 时 `value:null/complete:false`，不伪造完整 0。
分组键包含 `state/value`，因此 null 与空白组不同。明细仍保留原值或 computed freshness envelope。
`page.complete`/source `complete` 表示投影中的计算值就绪，是否已读完分页由 `nextOffset:null`
判断；`dataset.summary` 顶层和内层 `summary.complete` 一致，表示计算与精确汇总均已知。
行读取完整但金额含未知文本时，汇总的两个完整性标记均为 false，金额保持 null。
每个 source 的 `computedFields` 由 Go 权威字段定义给出 canonical ID，Host/SDK 原样提供。
CSV 仅对这些字段解封 computed envelope；普通 JSON 即使含 `fresh`、`value` 或 `state` 属性，
仍完整序列化为 JSON，不通过对象形状推断字段类型。

全部源合计最多 2000 行、每源 16 字段/8 汇总/2 分组字段。SQLite 在数据跨驱动前量测投影字节；
完整 Go JSON（范围、版本、明细和分组汇总）还必须≤512 KiB，超限拒绝开集，不返回截断的完整结果。
Host 按桥接 JSON 的实际编码为每页预留回包空间。多字节内容可能使每页少于请求行数，调用方沿 `nextOffset` 继续读取。单行、摘要或校验请求超过帧预算时，开集返回 `plugin_dataset_limit`。
Host 每页面最多 2 个（后台预热帧每帧 1 个，4 帧合计不超过全局）、全局最多 8 个快照，5 分钟到期；每页最多 200 行。每次 page/summary/export
均由 Go 核验安装、业务表和字段及全部来源版本；并发 CRUD、schema、clock 或 computed 变化报
`plugin_dataset_stale`。请明确标记旧展示失效，并由用户显式重开数据集，不拼接新旧页。

CSV 直接消费同一不可变数据集，继续使用 `files:["pickWrite"]` 的原生选择及原子文件替换，保存前
再验当前版本和权限；取消/提交前失败不改原文件。保留原始金额字符串，不把它转为浮点。现有
单表 `data.export` 保持原有 CSV/XLSX 与 DataIO 任务语义。

使用既有 `data.subscribe` 对最多三个来源有界订阅以标记失效；退出时取消订阅并 release。
`dataset.pages(collection)` 是消费型 async generator，在耗尽、break、取消及消费者异常的 finally
中释放整个数据集；需要边分页边保留总览/导出时使用显式 `page` 并在最后 release。`api.dispose`
和 Host 页面离开/重挂载/撤权会回收资源，取消后的晚响应不能重新登记到新页面。

`examples/plugins/transaction-conformance` 与 S57 以同一 SDK/CLI/Host/Go 组合串联公开建模、受保护
三表提交、两表各 201 行、精确汇总和同源原生 CSV；独立 Python CSV/Decimal 读取器逐行对账。
S57 只在受控真实桌面 runner 执行，本地合同测试不替代真实桌面结果。

## 批量版本核对：data.versions

API 3.x 增量能力 `vibetable.plugin-data-versions.v1` 在**同一个权威事务**内完成当前安装校验
（action/entry 绑定和安装修订）、来源登记以及每来源的 canonical 表/数据版本，
最多 64 个来源（现有 40 表场景单批完成）。它只读元数据：不读业务行、不翻 dataset 页、不碰游标；
版本未变时不产生额外读取，因此适合插件在复用已加载数据前一次核对“是否仍然一致”。
旧 Host 明确报 `plugin_api_unsupported`；权限、损坏或身份失败保留各自错误码，不回退到其它解析路径。

```ts
const request = {
  contract: "vibetable.plugin-data-versions.v1" as const,
  sources: entities.map(entity => ({
    collection: entity.collection,
    // 显式传入该实体实际复用的字段投影；字段被移除时整批失败。
    fields: ["id", ...entity.fieldIds],
  })),
};
const before = await api.data.versions(request, signal);
const rows = await loadRows(request.sources, signal); // 使用同一批绑定和投影读取业务行
const after = await api.data.versions({ ...request, versions: before.versions }, signal);
if (after.stale!.length) throw new Error("读取期间来源已变化，请重新读取");
// 只有前后核对通过才保存 rows 及 after.versions。之后每次复用前再原样回传。
```

- `versions` 按来源 collection 键入。每来源包含 `schemaRevision`、`dataRevision`、`clockPeriod` 和
  `computed`。数据和公式定义版本使用非负 JS 安全整数（≤ 2^53−1）。`computed` 始终是对象，
  只包含投影中的计算字段，键为 canonical 字段 ID。dataset 仍按物理字段名返回计算元数据。
  可用 `sameDataVersion` 深比较。同一投影的回传值须来自上一轮 `data.versions`，各键齐全且值非 null。
- `versions` 省略时只读取；传入时回复额外带 `stale`（与传入版本不同的来源列表）。失败不返回部分结果。
- 每来源 1–64 个字段、ID ≤128 字节。重复 JSON 成员、重复 collection 或字段、关系路径（含 `.`）、
  键名大小写不符、未知键、超限或不完整的 prior 版本在**任何读取之前**整批报 `plugin_capability_invalid`。
- 来源必须是当前工作区的业务表。未知投影字段报 `plugin_read_denied`。Lookup 和跨表公式报 `plugin_query_computed_unsupported`。缺少表或版本元数据报 `plugin_query_failed`，旧安装修订报 `plugin_cursor_stale`。
  投影公式尚未就绪或缺少有效的定义版本时，整批报 `plugin_query_failed`；读取方可在计算完成后重新核对。
- 整批固定一次公式求值时刻并共享依赖图缓存。`clockPeriod` 只反映投影中公式及其同表依赖引用的时钟。
  单个来源没有时钟引用时为 `""`。

## 连接用户配置的外部服务

插件在设置页调用 `client.services.configure({name, origin})`。宿主向用户显示插件和目标服务，确认后返回 `serviceId` 以及规范化的 `origin`。同一插件安装在同一工作区可复用已确认的配置。要连接另一个 origin，请配置一个新名称。服务可以是用户指定的本机或局域网 HTTP 地址，也可以是通过正常证书验证的 HTTPS 地址。

在插件的凭据输入流程中调用 `client.secrets.set({serviceId, name, value})`，仅保存它返回的 `secretRef`。按相同名称更新凭据，或用 `client.secrets.delete({serviceId, secretRef})` 删除。宿主使用 Windows 当前用户保护凭据，并在向已确认的服务发请求时注入指定头。凭据用作 HTTP 头，允许 1 至 8192 个可打印 ASCII 字符。设置界面用密码输入框，提交后清空输入。普通插件设置只需保存服务引用和凭据引用。

```ts
const response = await client.network.request({
  serviceId,
  url: new URL("/reports", origin).href,
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: { secretRef, prefix: "Bearer " },
  },
  body: new TextEncoder().encode(JSON.stringify(report)),
}, { signal });
try {
  for await (const bytes of response.body) {
    consumeBytes(response.status, bytes);
  }
} finally {
  await response.close();
}
```

`status` 和 `headers` 是 HTTP 响应。插件可以读取错误响应的正文，并按自己的协议处理状态码。响应体按需提供 `Uint8Array`，多字节字符和事件都有可能跨块。需要文本时对同一个 `TextDecoder` 使用 `decode(bytes, {stream:true})`，流结束后再调用一次 `decode()`。重定向由插件处理，每次新请求都校验目标服务。上传最多 16 MiB，响应最多 32 MiB，每个 surface 同时最多 2 个请求。默认整次超时为 30 秒，可用 `timeoutMs` 指定至多 120 秒。

取消、退出迭代或关闭响应会终止本地传输。已发送的写请求可能已在服务端生效；远端任务的状态、查询或停止由插件按服务协议处理。旧宿主会返回 `plugin_api_unsupported`。

## 插件读取文档版本差异

在已安装且启用的插件页面中，`client.documentDiff.open` 接受当前工作区文件历史中的 `documentId`、`historicalRevisionId` 和 `effectiveRevisionId`。插件可以单独发起比较，内置比较窗口可以保持关闭。结果中的 `coverage`、`fidelity` 和 `warnings` 描述本次比较能覆盖的内容。旧宿主返回 `plugin_api_unsupported` 时，插件应提示该能力不可用。

```ts
const { sessionId } = await client.documentDiff.open({
  documentId, historicalRevisionId, effectiveRevisionId,
});
try {
  let cursor: string | null = null;
  do {
    const page = await client.documentDiff.page({ sessionId, cursor, limit: 50 });
    for (const change of page.changes) {
      const context = await client.documentDiff.context({
        sessionId, changeId: change.changeId, side: "after",
      });
      if (context.status === "available") {
        showText(context.text, context.truncated);
      } else {
        showMissingContext(context.reason);
      }
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
} finally {
  await client.documentDiff.close({ sessionId });
}
```

`before` 对应历史版本，`after` 对应有效版本。上下文返回实际读取的 `revisionId` 和变更位置。对于按行定位的文本，`sourceRange.startLine` 从零开始，`lineCount` 是该侧变更涉及的完整行数，即使返回的文本在第一行内截断也可定位。其他来源使用结构位置，`sourceRange` 为 `null`。需要更长原文时，可指定 `maxCharacters`（默认 4096，上限 8192），并检查 `truncated`。所选侧缺失或提供方无法读取原文时，使用返回的状态和原因展示结果。页面关闭或宿主会话失效后，丢弃旧句柄和游标，再用正式修订引用发起比较。`changeId` 只在当前会话内标识变更；保存报告时，一并记录文档、两侧实际修订、来源位置以及本次取用的上下文。

## 多来源只读快照：data.openSnapshot

API 3.x 增量能力 `vibetable.plugin-snapshot.v1`（私有 wire `snapshot.open` / `snapshot.page` /
`snapshot.readBatch` / `snapshot.release`，Host→Go `snapshot.validate`）。它解决“40 个来源要一个读取点”的问题：Go 在**一个**
只读事务内固定求值时刻，逐来源按 Schema 读取精确投影（含 ids/filters/sorts）、行身份与 rowGuard，
产出与 `data.versions` 逐字相同的版本向量；**事务关闭之后** Host 才发出句柄。之后每一页/每一批都来自这份
有界内存快照，不会混入更新行，也不会因为单纯数据写入而失效。

```ts
const snapshot = await api.data.openSnapshot({
  contract: "vibetable.plugin-snapshot.v1" as const,
  sources: entities.map(entity => ({
    // 普通 data.query 请求，去掉 cursor/pageSize；投影、ids、filters、sorts 原样生效。
    query: { contract: "vibetable.plugin-query.v2" as const, collection: entity.collection, fields: entity.fieldIds },
  })),
}, signal);
try {
  // 跨来源按批读取：每批一次授权校验，返回若干来源 chunk、完整版本向量与明确的下一位置。
  let next: DataSnapshotPosition | null = null;
  do {
    const batch = await snapshot.readBatch(next, signal); // {snapshotId, chunks, next, versions}
    for (const chunk of batch.chunks) { /* chunk.collection / chunk.items / chunk.rowGuards */ }
    next = batch.next;
  } while (next !== null);
} finally { await snapshot.close(); }
```

- 快照句柄：`snapshot.versions`（按 collection 键入的 #589 向量）、`snapshot.sources`（每来源 `collection`、
  `fields`、`computedFields`、`filteredRows`、`totalRows`、`complete`）、`snapshot.expiresAt`。
  `page(collection, offset?, pageSize?, signal?)` 取单来源一页（pageSize 1–200，默认 200），每页一次授权往返；
  `pages(signal?)` 是单来源网络页的顺序迭代（按请求顺序逐来源逐页调用 `page`，不把 chunk 当作新页），
  耗尽/提前 break/取消/消费者异常都在 finally 关闭句柄；`readBatch(next?, signal?)` 跨来源取一批（见下），
  句柄保持打开，每批一次授权往返；`close()` 幂等、共享在途释放，
  失败保留所有权以便重试，Host 回报 stale 时本地丢弃所有权。`api.dispose` 与页面离开/撤权会回收句柄。
- 每页回执：`{snapshotId, collection, items, rowGuards, nextOffset, versions, complete}`。`items` 的键恰好
  等于投影字段；`versions` 是读取点的完整向量原样中继（SDK 逐页用 `sameDataVersion` 全量核对）；
  `rowGuards` 与 `data.query` 同一契约（按行 id 键入的不透明摘要）：只要插件**现行**可读 `id`，就按页/批行键入，投影是否含 `id` 无关；
  不可读时为 `{}`；`items` 永远不会多出未投影的 `id`。
  SDK 对回执做 fail-closed 校验：身份回显、字段顺序、行键集合、`nextOffset` 恰好前进 `items.length`、非 null 的 `nextOffset` 必须
  仍小于 `filteredRows`、最后一页恰好到达 `filteredRows`、`versions` 的键集合恰等于请求的来源集合，任何不一致报
  `plugin_transport_failed`；`rowGuards` 只接受字符串摘要、键数不超过本页行数、投影含 `id` 时每个键都是本页某一行的
  `id`（允许只覆盖部分行），否则同样报 `plugin_transport_failed`。
  调用方已取消（或 surface 已关闭）之后才到达的页/批回执 SDK 一律不交付：本地丢弃该句柄并向 Host 发释放，
  报 `plugin_cancel_requested`（关闭时 `plugin_surface_closed`），之后该句柄的调用直接报 `plugin_snapshot_stale`。
- 每批回执（`DataSnapshotBatch`，导出类型 `DataSnapshotChunk` / `DataSnapshotPosition` / `DataSnapshotBatch`）：
  `{snapshotId, chunks, next, versions}`。`chunks` 从 `next` 指向的位置起按请求顺序连续铺满来源（空来源作为零行
  chunk 保留；chunk 形状 `{collection, items, rowGuards, nextOffset, complete}` 与页相同，`rowGuards` 按 chunk 行过滤），
  整批合计 ≤200 行、整批承载内容（每个 chunk 的两个容器与固定成员、每行的 item/守卫成员/分隔符）按 bridge 实际编码 ≤256 KiB，且整条回复（含 envelope 与版本向量）不超 1 MiB 帧——字节预算属于整批，
  跨来源边界同样生效，只有整批的第一个 chunk 与第一行
  无条件返回，因此放不下 chunk 或下一行的来源整段留给下一批。`next` 是下一次调用必须原样回传的精确位置
  （`{collection, offset}`），全部来源读完为 `null`；一批可以在来源边界结束（预算用尽），SDK 不假定批次最大化。
  SDK 先在本地校验位置形状（未知 collection 同样报 `plugin_capability_invalid`，不发起 wire）；Host 侧对位置的
  校验发生在该批 `snapshot.validate` 之后（未知 collection 报 `plugin_read_denied`）且不丢句柄。SDK 对回执
  fail-closed：chunk 必须从请求位置起逐来源铺满（无跳过）、中途截断的 chunk 必须是最后一个且非空、总行数
  ≤200、`next` 必须等于由 chunk 推导出的位置、`versions` 全量 `sameDataVersion` 核对，否则 `plugin_transport_failed`。
  已交付的批次整体归调用者持有。
- 每页和每批交付前，Host 重新核对会话、安装、句柄及有效期。Go 核对各来源的 schemaRevision，普通投影批量读取结构版本，计算投影同时核对依赖。结构变化返回 `plugin_snapshot_stale`，会话退休返回 `plugin_session_stale`。快照固定原始行、投影和对齐的 [id, digest] 守卫，后续行写入不会改变当前分页。当前 Host-only binding 为 null。旧模型序号使句柄失效，需要重新打开。
- 限制（在任何读取之前拒绝）：1–64 个来源、每来源 1–64 字段、ID ≤128 字节、ids ≤200、
  总行 ≤4096、语料编码 ≤512 KiB（items+rowGuards+versions）、每批 ≤200 行且整批（chunk 容器与固定成员 + items+rowGuards + 分隔符）≤256 KiB、每 surface 2 个句柄（后台预热帧 1 个）、全局 8 个、
  打开后 300 秒绝对过期。字节预算以 **bridge 实际编码**计量（默认 JSON 编码器把 CJK 与 HTML 敏感字符转义为
  `\uXXXX`，可达原始 JSON 的 6 倍；不改全局编码器）：Go 以原始字节数做内存上限，Host 以 Reply 的实际编码字节做权威
  判定，并且 open 时每一行连同其守卫都必须能单独放进一条 bridge 回复，否则整次 open 报 `plugin_snapshot_limit`。
  Host 在发布句柄前还以每次权威调用相同的编码预检该句柄的 validate 请求（插件 sources + 版本向量 + binding）能否放进 1 MiB 帧：
  放不下则整次 open 报 `plugin_snapshot_limit`，不发布句柄，预留配额归还。
  句柄限额（前台 2 个、后台预热帧 1 个）把在途 `snapshot.open` 也计入：Host 从开始物化即预留配额，发布句柄或
  失败/取消/关会话时归还，因此并发打开不会先让 Go 物化再被拒绝发布；每次准入都先清扫已过绝对过期的句柄，
  不等清理定时器。
  行/字节/句柄预算报 `plugin_snapshot_limit`；ids 超限报 `plugin_query_limit`；形状错误（未知键、重复来源、
  `$` 别名、关系路径、显式 null、来源 query 内出现 `cursor`/`pageSize`（SDK 本地以同一错误码先行拒绝，不上 wire）、
  open 带 versions / open 带 binding / validate 缺 versions / validate 缺 binding）报 `plugin_capability_invalid`。
  工作区和活动表上下文由 Host 绑定。当前安装可以读取所有登记业务表的显式投影，快照按与 data.versions 相同的规则检查计算依赖。
- 旧 Host 报 `plugin_api_unsupported`；SDK 不做任何本地模拟，离线宿主需显式 `snapshotAdapter`。
- 与 `data.versions` 的关系：`snapshot.versions` 深等于同一时刻、同一投影的 `data.versions` 回复；快照
  关闭后需要复用已加载数据时，仍按 `data.versions` 回传核对。

## 导出与任务

```ts
const task = await api.data.export({
  collection, fields: ["id", amountFieldId], format: "csv", suggestedName: "订单.csv",
});
if (task) {
  const result = await task.result(signal, progress => showProgress(progress));
  showMessage(`已导出 ${result.rowsWritten} 条：${result.outputDisplayName}`);
}
```

`task.status()` 读权威进度；`result()` 等待终态；`cancel()` 等待取消回执后继续跟踪终态，
可能最终仍成功。普通文件最多 1 MiB，数据 IO 来源/输出最多 32 MiB。更详细的附件、IO 授权
和预算见[开发指南](plugin-development.md)。

## 错误处理

| 情况 | 处理 |
| --- | --- |
| `plugin_read_denied` / `plugin_write_denied` | 检查当前安装、业务资源类别、字段和写入约束；不能回退内部接口 |
| `plugin_cursor_stale` / `query.cursor_stale` / `plugin_plan_stale` | 丢弃旧查询或计划，刷新后由用户重新操作 |
| `mutation.digest_conflict` | 记录被修改，刷新并保留用户意图，不强制覆盖 |
| `plugin_cancel_requested` | 显示取消；不得据此假设已完成的写入回滚 |
| `plugin_commit_unknown` | 阻止再次提交，核对权威数据和宿主任务 |
| `plugin_timeout` / `plugin_transport_failed` | 明确失败，不把缺失回执当成功，不自动重试写入 |
| `plugin_query_limit` / `plugin_concurrency_limit` | 缩小请求或释放资源；不绕过预算 |

取消信号主要用于正在执行的查询、提交、订阅和 IO 等待；不支持 signal 的方法不要伪造参数。
完整接口类型以 SDK 为准，Host 拒绝未知字段和未授权能力。


开票事务可在同一 `transaction.preview` 计划中创建原始票面、内部 signed 归属和关联金额兑现事件，
由 `transaction.submit` 一次确认并原子提交；不会先保存超预算的中间归属。实际票面登记可以独立于内部归属，
缺来源/原蓝或异常票面不会被自动截断或改写。更正须同计划创建新证据、绑定 owner.latestEvidence 并修改事实，
回执的 changeSetId 可关联既有原生审计前后值；SDK 不提供另一套可写历史。
`plugin_commit_unknown` 或丢失确认仍只查询原 requestId 的 `transaction.status`，不自动重放登记、兑现或更正。

自然内部归属的 changeEvidence 可声明 `allowInsert:true`：原始票头/票面先保存，再普通新增 allocation，无须创建更正事件；原生审计照常记录。该开关不放宽既有归属的更改/删除/重绑，也不放宽票面行新增或其它守卫。

`sameTarget` 可用 `skipEmptyRightEnd:true` 与既有左端选项对称处理合同末端未知；双方已知冲突仍拒。申请来源的 allocationBalance 可用 `requireCompleteWhenAllocated:true`，有来源时须完整覆盖父四维。配合 `requireCompleteWhen` 可要求命中全部父行条件时至少有一个来源，例如已确认红字申请的每一行。actual allocation 继续允许部分归属。

state.relationCases 为不同来源角色声明必填/可空/禁止关系；groupSameTarget 按整票分组比较已知合同，related单层继承，reference单向校验不污染组。二者都在原生最终图执行，写入/历史恢复不能绕过。

## 后台预热生命周期：compatibility.surfaceLifecycle

合同 `vibetable.plugin-surface-lifecycle.v1`（公开合同见 `contracts/plugin-surface-api.v1.json` 的 `lifecycle` 节）。
只有 `manifest.v2`（`pluginApi: "3.x"`）可以声明 `compatibility.surfaceLifecycle: "vibetable.plugin-surface-lifecycle.v1"`，
其它取值（包括布尔、空串或未知版本）都是 `version_incompatible`；未声明的插件保持原有手动入口，Host 不会预加载。

声明后，Host 在工作区就绪后用现有隔离 session 在后台预热该插件声明的 application 页面：帧隐藏、不可聚焦、
不进入 Tab 序、不换页、不抢焦点、不阻塞主界面，同时最多 4 个；切换工作区、禁用、卸载或失败时释放。
渲染层只对目录投影为 `surfacePhase: "background"` 的 token 隐藏挂载：超出上限的入口、不返回该字段的旧 Host 以及
已提升的 token 都保持普通手动入口，不会以全权限被隐藏挂载。
原生停止插件或恢复渲染器时，宿主先撤销旧 token。重建后，当前工作区会话内的应用只在用户点击后打开。重新打开工作区或正常启动主程序后，后台预热恢复。
**只读由 Host 按 surface token 强制，不是前端标志**：后台阶段仅允许 `request.cancel`、`context.read`、`model.read`
和单份快照的 `snapshot.open/page/readBatch/release`，其余方法一律返回 `plugin_surface_background`；
受信父页的 `tasks.cancel`、`notification.show`、`navigation.back` 同样拒绝，沙箱无 `allow-modals`，不会弹窗。

插件通过两种方式观察阶段：`context.read()` 的 `surfacePhase`（Go 授权）和受信父页的 `lifecycleChanged`。
```typescript
const phase = api.lifecycle.current() ?? (await api.context.read()).surfacePhase;
const stop = api.lifecycle.onChanged((phase) => { if (phase === "foreground") renderEditable(); });
await api.lifecycle.whenForeground(signal); // 用户已打开页面；关闭后为 plugin_surface_closed
```
阶段单向：用户点击入口时，该次点击的 `plugin.action.describe` 先绑定活动集合，再把已预热的同一 surface token 原位提升并投递 `foreground`——
同一帧、同一会话直接成为可见页面，不换发 token、不重载；因此提升瞬间的在途后台读取可能报 `plugin_snapshot_stale`，应重新读取；
离开前台时 Host 退租 token，再次预热会换发新的 `background` token，前台页面永不被降级。SDK 的相位按会话单调：`foreground` 之后
忽略重复或更早的 `lifecycleChanged`，迟到的 `context.read()` 回复也不会把相位退回 `background`。`whenForeground` 没有超时
（预热可能持续数小时），请传入 `AbortSignal`；取消在 `context.read()` 在途时同样立即生效。旧 Host 不返回 `surfacePhase`
也不会预热，SDK 归一化为 `foreground`。

**应用就绪握手 `api.lifecycle.readyToActivate()`**（与 transport `ready` 分离，后者只表示消息通道就位）。transport `ready` 时插件往往还没渲染完，
宿主不能据此复用预热帧。插件在首屏渲染完成、能承接前台激活后调用一次：
```typescript
await renderFirstView();          // 数据准备、首屏绘制完成
api.lifecycle.readyToActivate(); // 幂等、永不抛；重复调用无副作用
```
技术含义：SDK 向受信父页投递 `vibetable.plugin-surface.v1` `event=readyToActivate`（仅 Shell 本地消费，**不转发 WPF 宿主**，宿主的 surface 事件仍为
`ready | close | action`）。SDK 只在宿主宣布过 `lifecycleChanged` 之后才投递，未声明 lifecycle 的旧宿主永远收不到；过早调用会延迟到首次宣布。
消费端效果：点击入口时，**只有发过该信号的预热帧**才会被原位提升（同一帧、同一会话、不重载、单次 describe）；未发信号的帧（仍在加载、
启动失败、或插件从未调用）点击时先被确定性关闭一次，再经正常可见路径重新打开——每次点击最多一次重开，有界，与旧版视口行为一致。
前台页面绑定打开时确认的安装、修订及 token。目录重读保留同一绑定时，页面继续运行。安装、修订或 token 变化时回到平台，后继应用需要用户重新点击。点击期间发现原安装已升级或 token 被撤销时，该次打开结束。
