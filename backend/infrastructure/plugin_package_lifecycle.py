"""Local filesystem adapter for the plugin package lifecycle seam."""

from __future__ import annotations

import base64
import os
import re
import shutil
import stat
import uuid
from pathlib import Path

from backend.application.plugin_package_lifecycle import (
    PluginPackageInspection,
    PluginPackageLifecycle,
)
from backend.contracts.plugin import PluginManifest
from backend.infrastructure.plugin_package import inspect_plugin_package, pack_plugin


def _compact_package_digest(package_hash: str) -> str:
    """Return the fixed lowercase Base32 cache segment for one package hash."""

    if not re.fullmatch(r"sha256:[0-9a-f]{64}", package_hash):
        raise ValueError("invalid retained package identity")
    digest = package_hash[7:]
    # Lowercase Base32 retains all digest bits while keeping long Windows
    # cache paths shorter than their hexadecimal equivalent.
    return base64.b32encode(bytes.fromhex(digest)).rstrip(b"=").decode("ascii").lower()


def _filesystem_package_path(path: Path) -> Path:
    """Return a filesystem-safe absolute path without weakening package identity."""

    raw = str(path)
    if os.name != "nt" or raw.startswith("\\\\?\\") or len(raw) < 260:
        return path
    if raw.startswith("\\\\"):
        return Path(f"\\\\?\\UNC\\{raw[2:]}")
    return Path(f"\\\\?\\{raw}")


class LocalPluginPackageLifecycle(PluginPackageLifecycle):
    """Own content-addressed package caching and filesystem cleanup."""

    def __init__(self, cache_root: Path) -> None:
        self._cache_root = Path(os.path.abspath(cache_root))

    def inspect(self, source_location: str) -> PluginPackageInspection:
        source = Path(source_location).resolve()
        inspected = inspect_plugin_package(source)
        return PluginPackageInspection(
            source_type="local-folder" if source.is_dir() else "package",
            source_location=str(source),
            package_hash=inspected.package_hash,
            manifest=PluginManifest.model_validate(inspected.manifest),
        )

    def retained_location(self, package_hash: str) -> str:
        """Derive the content-addressed cache path for one package hash."""

        return str(self._cache_destination(package_hash))

    def _cache_destination(self, package_hash: str) -> Path:
        raw = self._cache_root / f"{_compact_package_digest(package_hash)}.vtplugin"
        destination = _filesystem_package_path(raw)
        # Inspect the lexical chain before following any component. A copied
        # workspace may contain a link at the member, cache root or its parents.
        for component in (*reversed(destination.parents), destination):
            try:
                info = component.lstat()
            except FileNotFoundError:
                break
            if stat.S_ISLNK(info.st_mode) or (
                getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            ):
                raise ValueError("retained plugin cache contains a link or reparse point")
        return destination

    def retain(self, *, source_location: str, expected_hash: str) -> str:
        destination = self._cache_destination(expected_hash)
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.is_file():
            if inspect_plugin_package(destination).package_hash != expected_hash:
                raise ValueError("retained plugin package failed integrity verification")
            return str(destination)

        temporary = destination.with_name(f".tmp-{uuid.uuid4().hex[:16]}.vtplugin")
        filesystem_temporary = _filesystem_package_path(temporary)
        filesystem_temporary.touch(exist_ok=False)
        try:
            source = Path(source_location).resolve()
            if source.is_dir():
                retained_hash = pack_plugin(source, filesystem_temporary)
            else:
                shutil.copyfile(source, filesystem_temporary)
                retained_hash = inspect_plugin_package(filesystem_temporary).package_hash
            if retained_hash != expected_hash:
                raise ValueError("retained plugin package hash does not match the plan")
            filesystem_temporary.replace(destination)
        finally:
            filesystem_temporary.unlink(missing_ok=True)
        return str(destination)

    def is_available(self, package_hash: str) -> bool:
        return self._cache_destination(package_hash).is_file()

    def discard(self, package_hash: str) -> None:
        self._cache_destination(package_hash).unlink(missing_ok=True)


__all__ = ["LocalPluginPackageLifecycle"]
