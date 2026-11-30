"""Production conflict error shared by the Go-owned plugin catalog adapter."""

from __future__ import annotations

from backend.application.plugin_registry import PluginStoreConflictError

__all__ = ["PluginStoreConflictError"]
