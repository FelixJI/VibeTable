"""Bounded evidence for a failed observation of the S11 native confirmation."""

from __future__ import annotations

import re
from collections.abc import Mapping

# Stopwatch readings from the observer, not durations since the input request.
# A timeout can occur between any two of these markers.
_STAGES = (
    "plugin-dispatch begin",
    "plugin-method entered",
    "plugin-hwnd parsed",
    "plugin-dpi begin",
    "plugin-dpi end",
    "plugin-encoding begin",
    "plugin-encoding end",
    "plugin-root begin",
    "plugin-element end",
    "plugin-root end",
    "plugin-tree begin",
    "plugin-tree end",
    "plugin-capture begin",
    "plugin-pixels end",
    "plugin-capture end",
    "plugin-serialize begin",
    "plugin-properties end",
    "plugin-json end",
    "plugin-serialize end",
)
_MARKER = re.compile(
    r"UIA_STAGE (plugin-[a-z]+ [a-z]+) elapsedMs=([0-9]{1,5})(?: count=[0-9]{1,3})?"
)


def observer_timing(stderr: str | bytes | None, timeout: float | None) -> dict[str, object]:
    """Keep only complete numeric markers. Never forward raw child output."""
    raw = (stderr or "")[:4096]
    text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else raw
    timing: dict[str, object] = {}
    if timeout is not None and 0 <= timeout <= 15:
        timing["uiaBudgetMs"] = round(timeout * 1000)
    stamps: dict[str, int] = {}
    last_index = -1
    # TimeoutExpired may cut WriteLine in the middle of a number.
    for line in text.split("\n")[:-1]:
        marker = _MARKER.fullmatch(line.removesuffix("\r"))
        if marker and marker[1] in _STAGES:
            name, value = marker[1], int(marker[2])
            # Preserve the observed order even when consecutive readings tie.
            index = _STAGES.index(name)
            if index <= last_index or value > 15_000:
                break
            stamps[name] = value
            last_index = index
    if stamps:
        timing["uiaStage"] = next(reversed(stamps))
        timing["uiaTimelineMs"] = stamps
    return retained_timing(timing)


def retained_timing(receipt: Mapping[str, object]) -> dict[str, object]:
    """Revalidate the file at the archive boundary, including older single-stage receipts."""
    result: dict[str, object] = {}
    budget = receipt.get("uiaBudgetMs")
    if type(budget) is int and 0 <= budget <= 15_000:
        result["uiaBudgetMs"] = budget
    stage = receipt.get("uiaStage")
    if not isinstance(stage, str) or stage not in _STAGES:
        return result
    result["uiaStage"] = stage
    stamps = receipt.get("uiaTimelineMs")
    if not isinstance(stamps, dict) or not stamps or len(stamps) > len(_STAGES):
        return result
    ordered: dict[str, int] = {}
    previous = 0
    for name in _STAGES:
        if name not in stamps:
            continue
        value = stamps[name]
        if type(value) is not int or not previous <= value <= 15_000:
            return result
        ordered[name] = value
        previous = value
    if len(ordered) == len(stamps) and next(reversed(ordered)) == stage:
        result["uiaTimelineMs"] = ordered
    return result
