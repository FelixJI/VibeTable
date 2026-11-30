"""Plugin package lifecycle adapter tests."""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path

import pytest

from backend.infrastructure.plugin_package_lifecycle import LocalPluginPackageLifecycle


def _write_plugin(root: Path) -> None:
    worker = root / "dist" / "workers" / "read.js"
    worker.parent.mkdir(parents=True)
    (root / "manifest.json").write_text(
        json.dumps(
            {
                "$schema": "vibetable.plugin-manifest.v1",
                "pluginId": "com.example.reader",
                "version": "1.0.0",
                "displayName": {"en": "Reader"},
                "compatibility": {
                    "minHostVersion": "0.5.1",
                    "pluginApi": "1.x",
                },
                "permissions": {
                    "data": [],
                    "files": [],
                    "privateStorage": False,
                },
                "actions": [
                    {
                        "actionId": "read",
                        "displayName": {"en": "Read"},
                        "mode": "local",
                        "risk": "read",
                        "workerEntry": "dist/workers/read.js",
                    }
                ],
                "ui": {"customViews": []},
            }
        ),
        encoding="utf-8",
    )
    worker.write_text("export async function run() {}", encoding="utf-8")


def test_local_lifecycle_inspects_retains_and_discards_package(tmp_path: Path) -> None:
    source = tmp_path / "reader"
    _write_plugin(source)
    lifecycle = LocalPluginPackageLifecycle(tmp_path / "cache")

    inspected = lifecycle.inspect(str(source))
    retained_location = lifecycle.retain(
        source_location=inspected.source_location,
        expected_hash=inspected.package_hash,
    )
    retained = Path(retained_location)
    retained_inspection = lifecycle.inspect(retained_location)
    digest = bytes.fromhex(inspected.package_hash.removeprefix("sha256:"))
    compact = base64.b32encode(digest).rstrip(b"=").decode("ascii").lower()

    assert inspected.source_type == "local-folder"
    assert retained_inspection.source_type == "package"
    assert retained_inspection.package_hash == inspected.package_hash
    assert retained.name == f"{compact}.vtplugin"
    assert lifecycle.retained_location(inspected.package_hash) == retained_location
    assert lifecycle.is_available(inspected.package_hash)

    lifecycle.discard(inspected.package_hash)

    assert not lifecycle.is_available(inspected.package_hash)


@pytest.mark.parametrize("invalid_hash", ["ab" * 32, "sha256:" + "AB" * 32, "sha256:01"])
def test_noncanonical_identity_cannot_name_a_retained_package(
    tmp_path: Path, invalid_hash: str
) -> None:
    lifecycle = LocalPluginPackageLifecycle(tmp_path / "cache")
    with pytest.raises(ValueError, match="invalid retained package identity"):
        lifecycle.retained_location(invalid_hash)


@pytest.mark.skipif(os.name != "nt", reason="Windows junction and case-insensitive filesystem")
def test_current_cache_rejects_junction_ancestors_and_supports_case(
    tmp_path: Path,
) -> None:
    import _winapi

    source = tmp_path / "reader"
    _write_plugin(source)
    expected = tmp_path / "original"
    real = LocalPluginPackageLifecycle(expected / "cache")
    inspected = real.inspect(str(source))
    member = Path(real.retain(source_location=str(source), expected_hash=inspected.package_hash))
    assert LocalPluginPackageLifecycle(expected / "CACHE").is_available(inspected.package_hash)
    alias = tmp_path / "relocated"
    _winapi.CreateJunction(str(expected), str(alias))
    linked = LocalPluginPackageLifecycle(alias / "cache")
    with pytest.raises(ValueError, match="reparse"):
        linked.is_available(inspected.package_hash)
    with pytest.raises(ValueError, match="reparse"):
        linked.discard(inspected.package_hash)
    with pytest.raises(ValueError, match="reparse"):
        linked.retain(source_location=str(source), expected_hash=inspected.package_hash)
    assert member.is_file()


def test_current_cache_surfaces_unlink_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    package_hash = "sha256:" + "ab" * 32
    lifecycle = LocalPluginPackageLifecycle(tmp_path)
    member = Path(lifecycle.retained_location(package_hash))
    member.write_bytes(b"synthetic")

    def denied(path: Path, *, missing_ok: bool = False) -> None:
        assert path == member
        raise PermissionError("synthetic sharing violation")

    monkeypatch.setattr(Path, "unlink", denied)
    with pytest.raises(PermissionError, match="sharing violation"):
        lifecycle.discard(package_hash)
    assert member.read_bytes() == b"synthetic"


def test_local_lifecycle_retains_package_under_deep_windows_cache_path(tmp_path: Path) -> None:
    source = tmp_path / "reader"
    _write_plugin(source)
    cache = tmp_path
    while len(str(cache.resolve())) + len("\\deep") <= 233:
        cache /= "deep"
    remaining = 233 - len(str(cache.resolve())) - 1
    if remaining > 0:
        cache /= "x" * remaining
    lifecycle = LocalPluginPackageLifecycle(cache)
    inspected = lifecycle.inspect(str(source))

    retained_location = lifecycle.retain(
        source_location=inspected.source_location,
        expected_hash=inspected.package_hash,
    )

    digest = bytes.fromhex(inspected.package_hash.removeprefix("sha256:"))
    compact = base64.b32encode(digest).rstrip(b"=").decode("ascii").lower()
    assert len(compact) == 52
    assert len(str((cache / ".tmp-0000000000000000.vtplugin").resolve())) > 260
    assert len(str((cache / ("f" * 64 + ".vtplugin")).resolve())) > 260
    assert len(str((cache / f"{compact}.vtplugin").resolve())) > 260
    if os.name == "nt":
        assert retained_location.startswith("\\\\?\\")
    assert lifecycle.is_available(inspected.package_hash)
    assert lifecycle.inspect(retained_location).package_hash == inspected.package_hash
    assert not any(Path(retained_location).parent.glob(".tmp-*.vtplugin"))
