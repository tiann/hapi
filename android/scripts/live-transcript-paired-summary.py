#!/usr/bin/env python3
"""Compare two Compose host builds on one device; no app receipt is a presentation timestamp."""

import argparse
import json
import math
import re
from collections import defaultdict
from pathlib import Path
from statistics import median


def percentile(values, p):
    if not values:
        return "—"
    return f"{sorted(values)[math.ceil(p * len(values)) - 1] / 1_000_000:.2f}"


def summarize(directory, control="rc1"):
    pairs = defaultdict(dict)
    for path in directory.glob("pair-*.json"):
        match = re.fullmatch(rf"pair-(\d+)-({control}|current)\.json", path.name)
        if not match:
            raise ValueError(f"Unexpected capture name: {path.name}")
        index, arm = match.groups()
        record = json.loads(path.read_text())
        if record["arm"] != arm or arm in pairs[int(index)]:
            raise ValueError(f"Wrong or duplicate arm: {path.name}")
        pairs[int(index)][arm] = record
    arms = (control, "current")
    if not pairs or any(set(pair) != set(arms) for pair in pairs.values()):
        raise ValueError(f"Each numbered pair must contain both {control} and current")

    keys = ("api", "device", "refreshRateHz", "windowWidthPx", "windowHeightPx", "rows", "intervalMs", "boundary")
    baseline = pairs[min(pairs)][control]
    data = defaultdict(list)
    first_content = defaultdict(list)
    for number, pair in sorted(pairs.items()):
        for arm, record in pair.items():
            if any(record[key] != baseline[key] for key in keys) or any(
                record.get(key) != baseline.get(key) for key in ("interactiveTailLink", "liveCodeFence")
            ):
                raise ValueError(f"Device or workload differs in pair {number}, arm {arm}")
            phases = {p["phase"]: p for p in record["phases"]}
            for phase, expected in {"cold_window": [1], "live_tail": list(range(2, 34))}.items():
                info = phases[phase]
                publications = dict(info["publications"])
                receipts = {r[0]: (r[1], r[2]) for r in info["receipts"]}
                if list(publications) != expected or expected[-1] not in receipts or set(receipts) - set(publications):
                    raise ValueError(f"Missing inputs or final draw: {number}/{arm}/{phase}")
                frames = info["frames"]
                if not frames or receipts[expected[-1]][1] != frames[-1][0]:
                    raise ValueError(f"Frame range did not end at the last draw: {number}/{arm}/{phase}")
                if phase == "cold_window" and "firstContentDraw" in info:
                    draw_ns, vsync_ns = info["firstContentDraw"]
                    if draw_ns < publications[1] or not any(f[0] == vsync_ns for f in frames):
                        raise ValueError(f"First content missing from cold-frame range: {number}/{arm}")
                    first_content[arm].append(draw_ns - publications[1])
                data[phase, arm].append((frames, len(receipts), len(expected),
                                        [receipt - publications[revision] for revision, (receipt, _) in receipts.items()]))

    print(f'{len(pairs)} pairs · {baseline["device"]} API {baseline["api"]} · '
          f'{baseline["windowWidthPx"]}×{baseline["windowHeightPx"]} px · {baseline["rows"]} rows · '
          f'{baseline["refreshRateHz"]} Hz · {baseline["intervalMs"]} ms stream cadence')
    print("Same production Compose list and instrumentation, offline fixture. Receipt time is not screen presentation.")
    if "interactiveTailLink" in baseline:
        print(f'Interactive tail link: {baseline["interactiveTailLink"]}')
    if "liveCodeFence" in baseline:
        print(f'Live code fence: {baseline["liveCodeFence"]}')
    if first_content:
        if any(len(first_content[arm]) != len(pairs) for arm in arms):
            raise ValueError("First-content samples must be present in both arms of every pair")
        for arm in arms:
            print(f"{arm} median input→first content draw (ms): {median(first_content[arm]) / 1_000_000:.2f}")
        deltas = [now - before for before, now in zip(first_content[control], first_content["current"], strict=True)]
        print(f"Paired first-draw delta (current − control): median {median(deltas) / 1_000_000:+.2f} ms; "
              f"current faster in {sum(delta < 0 for delta in deltas)}/{len(deltas)} pairs")
    print("phase | arm | window frames | observed inputs | missed deadlines | p95 total (ms) | p95 layout (ms) | p95 draw (ms) | median input→receipt (ms) | dropped reports")
    for phase in ("cold_window", "live_tail"):
        for arm in arms:
            rows = data[phase, arm]
            frames = [f for run, _, _, _ in rows for f in run]
            times = [ns for _, _, _, values in rows for ns in values]
            deadlines = [f for f in frames if f[4] > 0 and f[1] >= 0]
            missed = sum(f[1] > f[4] for f in deadlines)
            print(f"{phase} | {arm} | {len(frames)} | {sum(r[1] for r in rows)}/{sum(r[2] for r in rows)} | {missed}/{len(deadlines)} | "
                  + " | ".join(percentile([f[i] for f in frames if f[i] >= 0], .95) for i in (1, 2, 3))
                  + f" | {median(times) / 1_000_000:.2f} | {sum(f[5] for f in frames)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--control", choices=("rc1", "rc2", "rc3", "previous"), default="rc1")
    args = parser.parse_args()
    try:
        summarize(args.directory, args.control)
    except (OSError, KeyError, ValueError, TypeError) as error:
        parser.error(str(error))
