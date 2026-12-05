import pytest

from qa.ci_impact import CODEQL_LANGUAGES, plan_for_paths
from qa.product_scenario_manifest import load_scenarios
from qa.release_eligibility import PRODUCT_E2E_STAGES, REQUIRED_STAGES, product_e2e_partition

_MANIFEST = load_scenarios()
_IMPORT = "backend/application/import_service.py"
_IMPORT_TEST = "tests/backend/application/test_import_service.py"
_EXPORT = "backend/application/export_service.py"
_FORMULA = "sidecar/internal/formula/collection_runtime.go"


def test_ordinary_docs_need_source_contract_only() -> None:
    plan = plan_for_paths(["README.md", "docs/source-reading-guide.md"])
    assert plan.mode == "scoped"
    assert plan.stages == ("version", "package")
    assert not plan.candidate
    assert not plan.scenarios
    assert not plan.prepare_scenarios
    assert not plan.codeql


@pytest.mark.parametrize(
    "path",
    [
        "AGENTS.md",
        "LICENSE",
        "docs/RECOVERY.md",
        "docs/quality/product-e2e-capability-index.md",
        "docs/quality/capability-matrix.md",
        "docs/e2e-performance.md",
        "docs/quality/stabilization-ledger.md",
        "docs/research/archive/legacy-source/MainWindow.xaml.cs",
        "qa/ci_impact.py",
        ".github/workflows/ci.yml",
        "scripts/automation_project.py",
        "desktop/web-grid/package-lock.json",
        "sdk/plugin/package.json",
        "backend/contracts/data_io.py",
        "contracts/v2/host-bridge-message-catalog.json",
        "desktop/src/VibeTable.Desktop/Services/UpdateRecoveryWatchdog.cs",
        "desktop/src/VibeTable.Desktop/Services/PluginWebViewResourceHost.cs",
        "sidecar/internal/mutation/apply.go",
        "sidecar/internal/objectrepo/kopia.go",
        "tools/recovery-tools/go.mod",
        "tests/e2e/pocketbase_product_scenarios.json",
        "tests/contract/test_feature_not_yet_reviewed.py",
        "sidecar/internal/formula/new_writer.go",
        "sdk/plugin/src/new_feature.ts",
        "sdk/plugin/src/surface-ui.ts",
        "sdk/plugin/src/surface-output.ts",
        "desktop/src/VibeTable.Desktop/Services/HostGridStateStore.cs",
        "docs/../README.md",
    ],
)
def test_sensitive_and_unknown_paths_force_full_plan_even_with_known_path(path: str) -> None:
    plan = plan_for_paths(["README.md", path])
    assert plan.mode == "full"
    assert plan.stages == REQUIRED_STAGES
    assert plan.scenarios == tuple(item.id for item in _MANIFEST)
    assert plan.codeql == CODEQL_LANGUAGES
    assert plan.candidate


def test_release_and_unavailable_diff_remain_full() -> None:
    assert plan_for_paths(["README.md"], release_pr=True).mode == "full"
    assert plan_for_paths([]).mode == "full"


@pytest.mark.parametrize(
    "path", [_IMPORT, _IMPORT_TEST, _EXPORT, "tests/backend/adapters/test_plugin_data_io.py"]
)
def test_python_data_io_covers_direct_and_cross_stack_consumers(path: str) -> None:
    plan = plan_for_paths([path])
    assert plan.mode == "scoped"
    assert {
        "04-json-round-trip",
        "09-atomic-import-scale",
        "33-host-grid-presentation",
        "34-relation-lookup-data-io",
        "35-data-io-interoperability",
        "36-backend-import-exit",
        "37-collection-formula-journey",
        "38-calculation-chain-journey",
        "52-plugin-capability-services",
        "53-record-manager",
    } <= set(plan.scenarios)
    assert {"version", "package", "contracts", "python", *PRODUCT_E2E_STAGES} == set(plan.stages)
    assert plan.codeql == ("python",)
    assert plan.candidate


def test_candidate_smoke_is_distinct_from_lane_selections() -> None:
    plan = plan_for_paths(["tests/e2e/test_data_io_workbook.py"])
    assert plan.prepare_scenarios == tuple(
        item.id for item in _MANIFEST if "release.smoke" in item.capabilities
    )
    assert plan.scenarios == ("35-data-io-interoperability",)
    assert set(PRODUCT_E2E_STAGES).intersection(plan.stages) == {"product-e2e-data-io"}
    assert plan.candidate


def test_web_preview_and_shared_locales_cover_all_product_ui() -> None:
    plan = plan_for_paths(
        [
            "desktop/web-grid/src/components/panels/ImportPreviewPanel.vue",
            "desktop/web-grid/src/components/panels/ImportPreviewPanel.test.ts",
            "desktop/web-grid/src/i18n/locales/en-US.ts",
            "desktop/web-grid/src/i18n/locales/zh-CN.ts",
        ]
    )
    assert plan.mode == "scoped"
    assert plan.scenarios == tuple(item.id for item in _MANIFEST)
    assert {"web-test", "web-build"} <= set(plan.stages)
    assert plan.codeql == ("javascript-typescript",)


@pytest.mark.parametrize(
    ("path", "stage", "scenario", "language"),
    [
        (
            "sdk/plugin/src/display.ts",
            "web-test",
            "52-plugin-capability-services",
            "javascript-typescript",
        ),
        (
            "examples/plugins/record-manager/src/records.ts",
            "web-test",
            "53-record-manager",
            "javascript-typescript",
        ),
        (
            "desktop/src/VibeTable.Desktop/Services/HostAppearanceService.cs",
            "dotnet",
            "49-plugin-application-security",
            "csharp",
        ),
        (_FORMULA, "go-race", "38-calculation-chain-journey", "go"),
        ("sidecar/internal/autodateobs/metrics.go", "go-test", "02-all-field-schema", "go"),
        (
            "desktop/web-grid/src/components/files/DocumentList.vue",
            "web-test",
            "42-file-document-native-operations",
            "javascript-typescript",
        ),
        (
            "desktop/web-grid/src/components/calendar/MonthNavigator.vue",
            "web-test",
            "32-shared-work-calendar",
            "javascript-typescript",
        ),
    ],
)
def test_consumers_select_their_own_product_partitions(
    path: str, stage: str, scenario: str, language: str
) -> None:
    plan = plan_for_paths([path])
    assert plan.mode == "scoped"
    assert plan.candidate
    assert stage in plan.stages
    assert language in plan.codeql
    assert scenario in plan.scenarios
    assert {s for s in PRODUCT_E2E_STAGES if s in plan.stages} == {
        s
        for s in PRODUCT_E2E_STAGES
        if set(product_e2e_partition(_MANIFEST, s)).intersection(plan.scenarios)
    }


def test_mixed_go_python_changes_are_a_stable_union() -> None:
    go = plan_for_paths([_FORMULA])
    assert {"go-test", "go-race", "go-build"} <= set(go.stages)
    assert go.candidate
    assert any("Kopia" in reason and "age" in reason for reason in go.reasons)
    python = plan_for_paths([_IMPORT])
    mixed = plan_for_paths([_IMPORT, _FORMULA])
    assert mixed == plan_for_paths([_FORMULA, _IMPORT, _FORMULA])
    assert set(mixed.stages) == set(go.stages) | set(python.stages)
    assert set(mixed.scenarios) == set(go.scenarios) | set(python.scenarios)
    assert mixed.codeql == ("go", "python")


def test_shared_date_display_keeps_relation_lookup_and_alternative_views() -> None:
    display = plan_for_paths(["desktop/web-grid/src/grid/commonFieldDisplay.ts"])
    date_value = plan_for_paths(["desktop/web-grid/src/grid/calendarDateValue.ts"])
    assert {
        "19-gallery-lifecycle",
        "20-kanban-lane-drag",
        "21-calendar-date-move",
        "22-timeline-date-move",
        "26-lookup-definition-read",
        "27-relation-target-search",
        "29-lookup-source-pagination",
        "34-relation-lookup-data-io",
        "45-common-field-display",
    } <= set(display.scenarios)
    assert {*display.scenarios, "32-shared-work-calendar"} <= set(date_value.scenarios)
