#!/usr/bin/env python3
"""Summarize paired transcript JSONL, keeping input and frame metrics separate."""

import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
from statistics import median


def quantile(values, share):
    return sorted(values)[math.ceil(len(values) * share) - 1] if values else None


def show(value):
    return "—" if value is None else f"{value:.2f}"


def summarize(path):
    arms = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    if not arms or any(arm["schemaVersion"] != 1 for arm in arms):
        raise ValueError("expected nonempty paired transcript schema v1")
    pairs = defaultdict(dict)
    hosts = {"compose_lazy_column_basic_text", "android_view_recycler_view_text_view"}
    config = ("scope", "clock", "device", "api", "viewportWidthPx", "viewportHeightPx", "density",
              "fontScale", "refreshRateHz", "fontSp", "rowHorizontalPaddingDp", "rowVerticalPaddingDp",
              "selectable", "streamIntervalMs")
    for arm in arms:
        pair, host = arm["pair"], arm["host"]
        if host not in hosts or host in pairs[pair]:
            raise ValueError(f"unexpected or duplicate arm {pair}/{host}")
        if any(arm[key] != arms[0][key] for key in config):
            raise ValueError("device, viewport or workload configuration changed")
        if arm.get("composePayloadScrollPolicy") != arms[0].get("composePayloadScrollPolicy"):
            raise ValueError("Compose payload scroll policy changed")
        if arm.get("tailInteractiveLink") != arms[0].get("tailInteractiveLink"):
            raise ValueError("Interactive tail link configuration changed")
        pairs[pair][host] = arm
    series = defaultdict(list)
    for i, pair in sorted(pairs.items()):
        if set(pair) != hosts or {arm["order"] for arm in pair.values()} != {1, 2}:
            raise ValueError(f"pair {i} is incomplete")
        comparable_phases = None
        for host, arm in pair.items():
            phases = arm["phases"]
            shape = [
                (p["phase"], [(e["revision"], e["rowId"], e["rows"], e["bodyUtf16Length"], e.get("expectedPosition"))
                              for e in p["events"]], p["target"]["lines"])
                for p in phases
            ]
            if comparable_phases is not None and shape != comparable_phases:
                raise ValueError(f"pair {i} replayed different inputs or final text lines")
            comparable_phases = shape
            columns = arm["frameColumns"]
            for p in phases:
                frames = [dict(zip(columns, frame, strict=True)) for frame in p["frames"]]
                total = [f["totalNs"] / 1e6 for f in frames if f["totalNs"] >= 0]
                deadlines = [f for f in frames if f["deadlineNs"] > 0 and f["totalNs"] >= 0]
                anchor_deltas = [abs(e["target"]["topPx"] - e["expectedTopPx"]) for e in p["events"]
                                 if e.get("expectedTopPx") is not None and e.get("target") is not None]
                target_vsyncs = {e.get("drawVsyncNs") for e in p["events"] if e.get("drawVsyncNs") is not None}
                frames_without_checkpoint = sum(f["vsyncNs"] not in target_vsyncs for f in frames)
                series[(p["phase"], host)].append((
                    p["lastPublishToDrawMs"], total, sum(f["totalNs"] > f["deadlineNs"] for f in deadlines),
                    len(deadlines), len(frames), frames_without_checkpoint,
                    p["observedTargetDraws"], len(p["events"]), p["droppedReportsSinceShell"],
                    p["target"]["visibleRows"], max(anchor_deltas) if anchor_deltas else None,
                ))
    print(f'{len(pairs)} pairs · {arms[0]["device"]} API {arms[0]["api"]} · {arms[0]["refreshRateHz"]} Hz · '
          f'{arms[0]["viewportWidthPx"]}×{arms[0]["viewportHeightPx"]} px')
    print(arms[0]["scope"])
    print(f'Compose payload scroll policy: {arms[0].get("composePayloadScrollPolicy", "legacy_unlabelled")}')
    if "tailInteractiveLink" in arms[0]:
        print(f'Interactive tail link: {arms[0]["tailInteractiveLink"]}')
    print("Synthetic hosts, not full product or visual parity. Draw checkpoints are host-specific; compare like-for-like Window metrics.")
    for arm in pairs[min(pairs)].values():
        print(f'{arm["host"]}: {arm["drawObservedBoundary"]}')
    print("phase | host | last input→checkpoint median (ms) | Window frame p95 (ms) | Window frames | without target checkpoint | over deadline | observed/inputs | max dropped reports | visible rows | max anchor drift (px)")
    for (phase, host), rows in series.items():
        end, frames, misses, deadlines, total_frames, without_checkpoint, observed, sent, dropped, visible, drift = zip(*rows)
        anchor = max((d for d in drift if d is not None), default="—")
        values = [frame for sample in frames for frame in sample]
        print(f"{phase} | {host} | {show(median(end))} | {show(quantile(values, 0.95))}"
              f" | {sum(total_frames)} | {sum(without_checkpoint)} | {sum(misses)}/{sum(deadlines)} | {sum(observed)}/{sum(sent)} | {max(dropped)} | {min(visible)}–{max(visible)} | {anchor}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("frames", type=Path)
    args = parser.parse_args()
    try:
        summarize(args.frames)
    except (ValueError, OSError, KeyError, TypeError) as error:
        parser.error(str(error))
