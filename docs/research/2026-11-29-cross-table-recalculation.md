# 跨表条件聚合重算

用户改动一条来源记录后，要等多久才能读到完整、正确的下游结果？VibeTable 的三表基准覆盖条件 SUM Lookup、公式和下游 SUMIF。基线 `17f9a1c1` 上，1 万和 5 万来源行的单次观测分别为 7.58 秒和 69.19 秒，均含修改、任务处理和全部 1,000 行结果校验。5 万行样本记录了 2,989 次 Lookup 匹配查询，值得优先验证重复查找占用的时间。两次观测分别属于不同规模，不能据此估算 P95 或用户点击后的首帧延迟。[三表基准与独立结果校验](../../sidecar/tests/integration/calculation_chain_qualification_test.go)

## 成熟实现如何减少工作

| 实现 | 优化单位 | 对 VibeTable 的启示 |
|---|---|---|
| Excel | 按依赖关系标记需要重算的单元格。Microsoft 365 的 SUMIFS 等条件聚合还会复用同一来源范围的字符串搜索索引。 | 分别衡量一次编辑影响多少下游记录，以及处理这些记录需要访问多少次来源表。两者可以独立优化。[智能重算](https://learn.microsoft.com/en-us/office/vba/excel/concepts/excel-performance/excel-improving-calculation-performance) · [条件聚合索引](https://learn.microsoft.com/en-us/office/vba/excel/concepts/excel-performance/excel-performance-and-limit-improvements) |
| Grist | `LookupMapColumn` 维护查找键到来源行的映射，并记录哪些调用者依赖这些键。键变化后，映射和受影响的调用者随之更新。 | 若以后按键缩小重算范围，需要覆盖记录从旧键移入新键的情况，以及原先没有匹配、随后得到首个匹配的查询。[Grist 的查找映射和失效实现](https://github.com/gristlabs/grist-core/blob/main/sandbox/grist/lookup.py) |
| HyperFormula | 对逐行扩大的范围，依赖图可以复用较短范围的节点，再用新增行组合出 SUM、COUNT 等聚合结果。 | 可复用的单位应由运算语义决定。对本仓的任意条件，优先验证完全相同的输入能否共享一次匹配；部分重叠条件还需要另外证明聚合顺序、空值和去重语义。[范围依赖图](https://handsontable.com/docs/hyperformula/guide/dependency-graph.html) |

## 本仓的取舍与验证

现有条件 Lookup 已能在一次批量调用内合并相同操作数，后台物化入口却在一个 PocketBase 事务中逐条调用计算器。可以先保留全部待重算行，减少它们读取同一来源的重复工作。若采用事务内复用，须明确哪些来源在该事务中稳定，限制保留的数据量，并验证下一次来源修改会得到新结果。若改为持久化搜索索引，应检查实际生成谓词能否命中索引，以及索引维护增加的写入成本。SQLite 的表达式索引要求查询表达式与索引定义相匹配。[条件查询分组](../../sidecar/internal/lookup/condition.go) · [物化入口](../../sidecar/internal/mutation/clock.go) · [SQLite 表达式索引](https://www.sqlite.org/expridx.html)

按行缩小失效范围是另一项设计决策。当前依赖水印按表推进，后台任务会刷新受影响表的全部记录。即使某行的数值预期不变，跳过该行也可能使读取端持续判定其结果过期。验收时应保留基准对“修改后先拒绝旧结果、任务完成后逐行匹配独立计算值”的断言，并同时报告整次耗时和匹配查询次数。查询次数只能说明重复请求的规模；要判断每次查找走了哪些索引，应查看实际 SQL 的查询计划。[任务游标与水印](../../sidecar/internal/jobs/fanout.go) · [计算值新鲜度校验](../../sidecar/internal/relatedcomputation/reader.go) · [SQLite 查询计划](https://www.sqlite.org/eqp.html)

## 本轮验证

后台派生写事务为单个数值型条件 Lookup 复用相同操作数的聚合结果。键包含计算所在表、字段和按规则顺序投影的操作数。每个批次最多保留 256 个标量，编码后的操作数超过 1 KiB 时按原路径计算。来源是本次写入表、同时计算多个 Lookup 或读取明细时均走原路径。版本水印在同一事务内按字段读取，写入每个结果时仍绑定该记录自己的行版本。

在同一台 Windows 机器按既有三表资格入口运行，两种规模都核对修改后的全部 1,000 行。每个规模的完整重算仅计时一次。查询数为 DBX 回调，匹配数包含该基准识别的匹配 SQL。

| 来源行数 | 完整重算，改前 → 改后 | 匹配查询，改前 → 改后 | 全部查询回调，改前 → 改后 |
|---:|---:|---:|---:|
| 10,000 | 7.58 → 6.25 秒 | 2,067 → 1,671 | 53,393 → 37,893 |
| 50,000 | 69.19 → 47.79 秒 | 2,989 → 2,311 | 56,159 → 39,813 |

5 万行的完整重算仍有明显等待。这里测的是修改后全部结果重新可查的时间；桌面输入响应和其他产品的耗时需要各自测量。复跑时在 sidecar 目录分别将 VIBETABLE_CALCULATION_SOURCE_ROWS 设为 10000 和 50000，执行 `go test -p 2 ./tests/integration -run '^TestCalculationChainQualification$' -timeout 30m -count=1 -v`，读取 source-edit-fanout-complete-query 样本。批次边界的回归覆盖同一字段两种操作数、重复行与下一事务重新匹配。[生产入口回归](../../sidecar/tests/integration/calculation_chain_changes_test.go)
