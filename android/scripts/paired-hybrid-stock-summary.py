#!/usr/bin/env python3
"""Summarize the paired hybrid stock JSONL (frames-hybrid-stock.jsonl).

Both hosts render the same stock TranscriptMessageContent rows over the same
window and viewport; the only horizontal metric is the hardware window
FrameMetrics frame set. Draw checkpoints are the same row-root wrapper in both
arms, so publish→draw columns are diagnostics per arm, not a cross-host race.
"""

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


def band(values):
    real = [v for v in values if v is not None]
    if not real:
        return "—", "—"
    return min(real), max(real)


def summarize(path, *, pair_details=False):
    arms = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    if not arms or any(arm["schemaVersion"] != 1 for arm in arms):
        raise ValueError("expected nonempty paired hybrid stock schema v1")
    compose = "compose_lazy_column_stock_content"
    native = "android_view_recycler_view_hybrid_stock"
    hosts = {compose, native}
    config = ("scope", "clock", "device", "api", "viewportWidthPx", "viewportHeightPx", "density",
              "fontScale", "refreshRateHz", "viewportMaxWidthDp", "viewportMaxHeightDp",
              "rowHorizontalPaddingDp", "drawObservedBoundary")
    pairs = defaultdict(dict)
    for arm in arms:
        pair, host = arm["pair"], arm["host"]
        if host not in hosts or host in pairs[pair]:
            raise ValueError(f"unexpected or duplicate arm {pair}/{host}")
        if any(arm[key] != arms[0][key] for key in config):
            raise ValueError("device, viewport or workload configuration changed")
        pairs[pair][host] = arm
    series = defaultdict(list)
    for i, pair in sorted(pairs.items()):
        if set(pair) != hosts or {arm["order"] for arm in pair.values()} != {1, 2}:
            raise ValueError(f"pair {i} is incomplete")
        shape = None
        for host, arm in pair.items():
            phases = arm["phases"]
            arm_shape = [
                (p["phase"], [(e["name"], e["rowKey"], e["revision"], e["rows"]) for e in p["events"]])
                for p in phases
            ]
            if shape is not None and arm_shape != shape:
                raise ValueError(f"pair {i} replayed a different window")
            shape = arm_shape
            columns = arm["frameColumns"]
            for p in phases:
                frames = [dict(zip(columns, frame, strict=True)) for frame in p["frames"]]
                total = [f["totalNs"] / 1e6 for f in frames if f["totalNs"] >= 0]
                deadlines = [f for f in frames if f["deadlineNs"] > 0 and f["totalNs"] >= 0]
                event = p["events"][0]
                ink = event.get("inkBands") or []
                target = p.get("target")
                series[(p["phase"], host)].append((
                    p["publishToDrawMs"], p["applyToDrawMs"], total,
                    sum(f["totalNs"] > f["deadlineNs"] for f in deadlines), len(deadlines),
                    len(frames), p["droppedReportsSinceShell"],
                    target.get("visibleRows") if isinstance(target, dict) else None,
                    min(ink) if ink else None, event.get("drawHeightPx"),
                ))
    paired = defaultdict(list)
    detail = []
    for i, pair in sorted(pairs.items()):
        by_host = {host: {p["phase"]: p for p in arm["phases"]} for host, arm in pair.items()}
        for phase, cp in by_host[compose].items():
            np = by_host[native][phase]
            def metrics(host, phase_record):
                frames = [dict(zip(pair[host]["frameColumns"], frame, strict=True)) for frame in phase_record["frames"]]
                if not frames or any(f["totalNs"] < 0 for f in frames):
                    raise ValueError(f"pair {i}/{host}/{phase} has no complete Window frames")
                return len(frames), quantile([f["totalNs"] / 1e6 for f in frames], .95)
            cn, cq = metrics(compose, cp)
            nn, nq = metrics(native, np)
            ct, nt = cp["target"], np["target"]
            if any(ct[k] != nt[k] for k in ("position", "fullyVisible", "atTail")):
                raise ValueError(f"pair {i}/{phase} landed on inequivalent targets")
            offset = abs(nt["topPx"] - ct["topPx"])
            paired[phase].append((nn - cn, nq - cq, offset))
            if pair_details:
                detail.append((i, phase, cn, nn, cq, nq, offset))
    print(f'{len(pairs)} pairs · {arms[0]["device"]} API {arms[0]["api"]} · {arms[0]["refreshRateHz"]} Hz · '
          f'{arms[0]["viewportWidthPx"]}×{arms[0]["viewportHeightPx"]} px')
    print(arms[0]["scope"])
    print("Same stock cards, attachments and send rows on both hosts; content is prepared before the timers.")
    print("phase | host | publish→draw median (ms) | apply→draw median (ms) | Window frames | "
          "Window frame p95 (ms) | over deadline | dropped reports | visible rows | min ink band | draw height (px)")
    for (phase, host), rows in sorted(series.items()):
        publish, apply_ms, frames, misses, deadlines, count, dropped, visible, ink, height = zip(*rows)
        values = [frame for sample in frames for frame in sample]
        visible_lo, visible_hi = band(visible)
        height_lo, height_hi = band(height)
        ink_values = [v for v in ink if v is not None]
        print(f"{phase} | {host} | {show(median(publish))} | {show(median(apply_ms))} | {sum(count)}"
              f" | {show(quantile(values, 0.95))} | {sum(misses)}/{sum(deadlines)} | {max(dropped)}"
              f" | {visible_lo}–{visible_hi} | {min(ink_values) if ink_values else '—'}"
              f" | {height_lo}–{height_hi}")
    print("Paired delta: native − Compose (negative is less); target top is an absolute viewport error.")
    print("phase | frame count delta < / = / > 0 (pairs) | median per-pair Window p95 delta (ms) | max target top delta (px)")
    for phase, samples in sorted(paired.items()):
        counts, durations, offsets = zip(*samples)
        print(f"{phase} | {sum(c < 0 for c in counts)} / {sum(c == 0 for c in counts)} / {sum(c > 0 for c in counts)}"
              f" | {median(durations):+.2f} | {max(offsets)}")
    if pair_details:
        print("pair | phase | Compose / native frames | Compose / native Window p95 (ms) | target top delta (px)")
        for i, phase, cn, nn, cq, nq, offset in detail:
            print(f"{i} | {phase} | {cn} / {nn} | {cq:.2f} / {nq:.2f} | {offset}")
    print("Small samples and emulator runs validate the harness, not the framework decision; "
          "no timing budget is a gate in the producing test.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("frames", type=Path)
    parser.add_argument("--pair-details", action="store_true", help="show individual paired observations")
    args = parser.parse_args()
    try:
        summarize(args.frames, pair_details=args.pair_details)
    except (ValueError, OSError, KeyError, TypeError) as error:
        parser.error(str(error))
