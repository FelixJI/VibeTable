"""Predict existing CI work from repository-relative Git paths for a shadow report."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from qa.product_scenario_manifest import load_scenarios, select_scenarios
from qa.release_eligibility import PRODUCT_E2E_STAGES, REQUIRED_STAGES, product_e2e_partition

CODEQL_LANGUAGES = ("actions", "csharp", "go", "javascript-typescript", "python")
_SOURCE_STAGES = ("version", "package")
_WEB = ("web-test", "web-build")
_GO = ("go-fmt", "go-vet", "go-test", "go-coverage", "go-race", "go-build", "sidecar-smoke")
_CANDIDATE_STAGES = frozenset(
    (
        *PRODUCT_E2E_STAGES,
        "smoke",
        "runtime-baseline",
        "fault-injection",
        "sidecar-smoke",
        "go-test",
        "go-race",
    )
)
_MANIFEST = tuple(load_scenarios())
_ALL_IDS = tuple(item.id for item in _MANIFEST)
_PARTITIONS = {stage: product_e2e_partition(_MANIFEST, stage) for stage in PRODUCT_E2E_STAGES}
_PREPARE_SMOKE = tuple(
    item.id for item in select_scenarios(_MANIFEST, capabilities=("release.smoke",))
)
_SOURCE_REASON = "每个 PR 都须检查 version 和 package 源码契约。"
_CANDIDATE_REASON = (
    "专项检查需要同一候选包；prepare 包含 PR workbench 和 release.smoke，"
    "package 还须校验真实包与归档。"
)
_GO_REASON = "go-test/go-race 须从同一候选包取得 Kopia 与 age。"


@dataclass(frozen=True)
class ImpactPlan:
    mode: Literal["full", "scoped"]
    stages: tuple[str, ...]
    scenarios: tuple[str, ...]
    codeql: tuple[str, ...]
    candidate: bool
    reasons: tuple[str, ...]
    prepare_scenarios: tuple[str, ...]


@dataclass(frozen=True)
class _Rule:
    reason: str
    paths: tuple[str, ...]
    stages: tuple[str, ...] = ()
    codeql: tuple[str, ...] = ()
    capabilities: tuple[str, ...] = ()
    all_scenarios: bool = False


# Consumers include host shortcuts, CSV from collection formulas, and plugin
# tasks as well as the direct import/export UI. Capability tags select whole
# journeys and include any future scenario tagged with the same capability.
_DATA_IO = (
    "data-io.round-trip",
    "data-import.atomic",
    "host.commands",
    "relation.import",
    "lookup.export",
    "data-io.interop",
    "formula.collections",
    "plugin.data-io",
)
_PLUGIN = (
    "plugin.application.lifecycle",
    "plugin.application.print",
    "plugin.mutation",
    "plugin.surface-api",
    "plugin.isolation",
    "plugin.lifecycle",
    "snapshot.package",
)
_GRID_DISPLAY = (
    "schema.v2",
    "grid.state",
    "kanban.lifecycle",
    "calendar.lifecycle",
    "timeline.lifecycle",
    "gallery.lifecycle",
    "formula.collections",
    "data-io.round-trip",
    "lookup.definition-read",
    "lookup.source-pagination",
    "relation.search",
    "relation.preview",
    "lookup.export",
    "relation.integrity-inspection",
)
_JS = ("javascript-typescript",)
_PY = ("python",)

# Only named, reviewed paths may reduce the plan. In particular, adding a
# *.go, *.ts, README or test alongside these files confers no exemption.
_RULES = (
    _Rule(
        "普通说明文档",
        (
            "README.md",
            "docs/README.md",
            "docs/cloud-source-import.md",
            "docs/plugin-ui.md",
            "docs/plugin-development.md",
            "docs/plugin-model.md",
            "docs/plugin-api.md",
            "docs/source-reading-guide.md",
            "docs/ci-acceleration-plan.md",
        ),
    ),
    _Rule(
        "Python 导入导出及 Host、Grid、关系与插件消费者",
        (
            "backend/application/import_service.py",
            "backend/application/export_service.py",
            "tests/backend/application/test_import_service.py",
            "tests/backend/application/test_export_service.py",
            "tests/backend/application/test_export_interoperability.py",
            "tests/backend/application/test_host_export_cleanup.py",
            "tests/backend/adapters/test_plugin_data_io.py",
            "tests/backend/adapters/test_pocketbase_data_io.py",
            "tests/backend/adapters/test_pocketbase_relation_io.py",
        ),
        ("python", "contracts"),
        _PY,
        _DATA_IO,
    ),
    _Rule(
        "BFF 旧布局诊断及旧副本的产品旅程",
        (
            "backend/application/insights_service.py",
            "tests/backend/application/test_insights_service.py",
            "tests/backend/application/test_insights_port_service.py",
        ),
        ("python", "contracts"),
        _PY,
        ("legacy-layout.preservation", "legacy-layout.retired"),
    ),
    _Rule(
        "Web 导入预检、映射、导出及导入管理",
        (
            "desktop/web-grid/src/components/panels/ImportPreviewPanel.vue",
            "desktop/web-grid/src/components/panels/ImportPreviewPanel.test.ts",
            "desktop/web-grid/src/components/panels/ImportRelationMapping.vue",
            "desktop/web-grid/src/components/panels/ImportRelationMapping.test.ts",
            "desktop/web-grid/src/components/panels/ExportLookupPanel.vue",
            "desktop/web-grid/src/components/panels/ExportLookupPanel.test.ts",
            "desktop/web-grid/src/components/import-management/ImportManagementView.vue",
            "desktop/web-grid/src/components/import-management/ImportManagementView.test.ts",
            "desktop/web-grid/src/components/import-management/SourceImportHistory.vue",
            "desktop/web-grid/src/components/import-management/SourceImportHistory.test.ts",
            "desktop/web-grid/src/components/import-management/importSources.ts",
            "desktop/web-grid/src/components/import-management/importSources.test.ts",
        ),
        _WEB,
        _JS,
        _DATA_IO,
    ),
    _Rule(
        "全局 Web 文案参与各产品界面和 UI 自动化定位",
        (
            "desktop/web-grid/src/i18n/locales/en-US.ts",
            "desktop/web-grid/src/i18n/locales/zh-CN.ts",
        ),
        _WEB,
        _JS,
        all_scenarios=True,
    ),
    _Rule(
        "网格字段显示与多视图",
        (
            "desktop/web-grid/src/grid/commonFieldDisplay.ts",
            "desktop/web-grid/src/grid/commonFieldDisplay.test.ts",
            "desktop/web-grid/src/components/grid/recordViewUtils.ts",
            "desktop/web-grid/src/components/grid/RecordAlternativeViews.test.ts",
        ),
        _WEB,
        _JS,
        _GRID_DISPLAY,
    ),
    # commonFieldDisplay uses the date parser. Keep its transitive callers
    # (computed values, relation labels and alternate views) on the date path.
    _Rule(
        "共享日期解析、关系标签、日历编辑与多视图",
        (
            "desktop/web-grid/src/grid/calendarDateValue.ts",
            "desktop/web-grid/src/grid/calendarDateValue.test.ts",
        ),
        _WEB,
        _JS,
        (*_GRID_DISPLAY, "offline.start", "workspace.calendar"),
    ),
    _Rule(
        "Web 日历展示与日期选取",
        (
            "desktop/web-grid/src/components/calendar/MonthNavigator.vue",
            "desktop/web-grid/src/components/calendar/MonthNavigator.test.ts",
            "desktop/web-grid/src/components/calendar/WorkCalendarMonth.vue",
            "desktop/web-grid/src/components/calendar/WorkCalendarMonth.test.ts",
            "desktop/web-grid/src/components/calendar/work-calendar.css",
        ),
        _WEB,
        _JS,
        (
            "offline.start",
            "workspace.calendar",
            "calendar.lifecycle",
            "timeline.lifecycle",
            "schema.v2",
        ),
    ),
    _Rule(
        "Web 文件列表、搜索、版本历史及原生打开",
        (
            "desktop/web-grid/src/components/files/DocumentList.vue",
            "desktop/web-grid/src/components/files/DocumentList.test.ts",
        ),
        _WEB,
        _JS,
        (
            "workspace-search.query",
            "file-history.diff",
            "file-history.capacity",
            "file-document.identity",
            "file-document.native-operations",
            "file-history.branches",
        ),
    ),
    _Rule(
        "SDK 展示与插件应用、快照及宿主消费者",
        (
            "sdk/plugin/src/display.ts",
            "sdk/plugin/tests/display.test.mjs",
        ),
        (*_WEB, "contracts", "dotnet"),
        _JS,
        _PLUGIN,
    ),
    _Rule(
        "记录管理示例与旧布局替代应用",
        (
            "examples/plugins/record-manager/src/app.ts",
            "examples/plugins/record-manager/src/audit.ts",
            "examples/plugins/record-manager/src/audit-action.ts",
            "examples/plugins/record-manager/src/records.ts",
            "examples/plugins/record-manager/tests/offline.test.mjs",
            "examples/plugins/record-manager/tests/sdk-exports.ts",
            "examples/plugins/record-manager/ui/index.html",
        ),
        _WEB,
        _JS,
        ("plugin.data-io", "plugin.application.lifecycle", "plugin.application.print"),
    ),
    _Rule(
        "Go 导入匹配与粘贴预检，覆盖 query、导入及跨栈消费者",
        (
            "sidecar/internal/importvalue/match.go",
            "sidecar/internal/importvalue/service.go",
            "sidecar/internal/importvalue/service_test.go",
            "sidecar/internal/importvalue/upsert_test.go",
            "sidecar/internal/query/match_counts.go",
            "sidecar/tests/integration/query_match_counts_test.go",
        ),
        (*_GO, "contracts", "workbench-qualification", "python", "dotnet", *_WEB),
        ("go",),
        all_scenarios=True,
    ),
    _Rule(
        "Go 公式计算、导出及完整 Go 质量检查",
        (
            "sidecar/internal/formula/collection_runtime.go",
            "sidecar/internal/formula/collection_runtime_test.go",
            "sidecar/internal/formula/collection_test.go",
            "sidecar/internal/formula/common_functions.go",
            "sidecar/internal/formula/common_functions_test.go",
            "sidecar/internal/formula/calendar_functions.go",
            "sidecar/internal/formula/calendar_functions_test.go",
        ),
        (*_GO, "contracts", "workbench-qualification"),
        ("go",),
        ("formula.lifecycle", "formula.recalculation", "formula.collections", "lookup.export"),
    ),
    _Rule(
        "Go 自动日期观测计数及其 schema/query/mutation 消费者",
        ("sidecar/internal/autodateobs/metrics.go",),
        (*_GO, "contracts"),
        ("go",),
        ("schema.v2", "schema.query", "mutation.authority", "contract.diagnostics"),
    ),
    _Rule(
        "WPF 原生外观、WebView2 及插件高对比度",
        (
            "desktop/src/VibeTable.Desktop/Services/HostAppearanceService.cs",
            "desktop/tests/VibeTable.Desktop.Tests/HostAppearanceServiceTests.cs",
        ),
        ("dotnet", "contracts", "web-test", "runtime-baseline", "smoke"),
        ("csharp",),
        ("offline.start", "plugin.isolation", "plugin.applications"),
    ),
    _Rule(
        "真实数据互操作旅程及独立工作簿 oracle",
        (
            "tests/e2e/data_io_workbook.py",
            "tests/e2e/test_data_io_workbook.py",
            "tests/e2e/test_data_io_interoperability.py",
        ),
        ("python",),
        _PY,
        ("data-io.interop",),
    ),
    _Rule(
        "数据互操作、关系导入与预检的 WebView2 驱动",
        (
            "tests/e2e/relation_lookup_data_io.mjs",
            "tests/e2e/data_io_interoperability.mjs",
            "tests/e2e/data_io_interoperability.test.mjs",
            "tests/e2e/source_import_journey.mjs",
            "tests/e2e/source_import_journey.test.mjs",
        ),
        ("python", "web-test"),
        _JS,
        ("data-io.interop", "relation.import"),
    ),
)
_RULE_BY_PATH = {path: rule for rule in _RULES for path in rule.paths}


def _full_reason(path: str) -> str:
    if path.startswith((".ci/", ".github/", "qa/", "scripts/", "tools/")):
        return "构建、工具、CI 或资格判定的跨域输入"
    if path.startswith(("contracts/", "backend/contracts/", "desktop/src/VibeTable.Contracts/")):
        return "共享协议或生成契约"
    if path.endswith((".lock", "-lock.json", "packages.lock.json", "go.mod", "go.sum")):
        return "依赖声明或锁文件"
    if path.startswith(
        (
            "sidecar/internal/mutation/",
            "sidecar/internal/workspacedb/",
            "sidecar/internal/workspacev2/",
            "sidecar/internal/writecoordinator/",
            "sidecar/internal/replica/",
            "sidecar/internal/restore/",
            "sidecar/internal/objectrepo/",
            "sidecar/internal/snapshot",
            "backend/adapters/pocketbase/",
        )
    ):
        return "数据权威、工作区恢复或其跨进程入口"
    if path.startswith(
        (
            "backend/infrastructure/plugin_",
            "sdk/plugin/src/surface",
            "desktop/src/VibeTable.Desktop/Services/Plugin",
            "desktop/src/VibeTable.Desktop/Services/Update",
        )
    ):
        return "插件通道、隔离或更新边界"
    return "未列入可缩减范围，保留全量门禁"


def fallback_paths(paths: Sequence[str]) -> dict[str, str]:
    """Group unmapped paths without interpreting human-facing plan text."""
    return {path: _full_reason(path) for path in sorted(set(paths)) if path not in _RULE_BY_PATH}


def plan_for_paths(paths: Sequence[str], *, release_pr: bool = False) -> ImpactPlan:
    """Plan existing stages only. Callers provide both endpoints of renames/copies."""
    reasons = [_SOURCE_REASON]
    stages: set[str] = set(_SOURCE_STAGES)
    codeql: set[str] = set()
    scenarios: set[str] = set()
    # Keep reasons bounded even for wide mechanical changes. Report one real
    # path per rule and preserve deterministic output for historical replay.
    observed: dict[str, list[str]] = {}
    full = release_pr or not paths
    if release_pr:
        reasons.append("发布 PR 须执行完整门禁。")
    if not paths:
        reasons.append("差异路径集为空，无法证明影响范围。")
    for path in sorted(set(paths)):
        rule = _RULE_BY_PATH.get(path)
        if rule is None:
            full = True
            reason = _full_reason(path)
        else:
            reason = rule.reason
            stages.update(rule.stages)
            codeql.update(rule.codeql)
            if rule.all_scenarios:
                scenarios.update(_ALL_IDS)
            elif rule.capabilities:
                scenarios.update(
                    s.id for s in select_scenarios(_MANIFEST, capabilities=rule.capabilities)
                )
        observed.setdefault(reason, []).append(path)
    reasons.extend(
        f"{reason}（{len(matched)} 个路径，例如 {matched[0]!r}）。"
        for reason, matched in observed.items()
    )
    if full:
        stages.update(REQUIRED_STAGES)
        codeql.update(CODEQL_LANGUAGES)
        scenarios.update(_ALL_IDS)
    stages.update(stage for stage, ids in _PARTITIONS.items() if scenarios.intersection(ids))
    candidate = bool(_CANDIDATE_STAGES.intersection(stages))
    if candidate:
        reasons.append(_CANDIDATE_REASON)
    if stages.intersection(("go-test", "go-race")):
        reasons.append(_GO_REASON)
    return ImpactPlan(
        mode="full" if full else "scoped",
        stages=tuple(stage for stage in REQUIRED_STAGES if stage in stages),
        scenarios=tuple(s for s in _ALL_IDS if s in scenarios),
        codeql=tuple(language for language in CODEQL_LANGUAGES if language in codeql),
        candidate=candidate,
        reasons=tuple(reasons),
        prepare_scenarios=_PREPARE_SMOKE if candidate else (),
    )
