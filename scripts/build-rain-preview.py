#!/usr/bin/env python3
"""Build compact rain masks from prepared HRRR rain_water fields."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Create browser rain mask JSON from HRRR rain_water.")
    parser.add_argument("--frame0", type=Path, required=True, help="Prepared HRRR F01 NPZ frame.")
    parser.add_argument("--frame1", type=Path, required=True, help="Prepared HRRR F02 NPZ frame.")
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("data/weather/hrrr/rain-preview.json"),
        help="Output rain preview JSON.",
    )
    return parser.parse_args()


# Rain water mixing ratio (kg/kg) mapped to display strength on a fixed log
# scale, so the same amount of rain always looks the same. Roughly:
# 1e-5 ~ drizzle (0.1 mm/h), 1e-4 ~ light-to-moderate rain, 1e-3 ~ downpour.
RAIN_MIN = 1.0e-5
RAIN_MAX = 1.0e-3
# Weakest visible rain still gets this strength so drizzle is not invisible.
MIN_STRENGTH = 0.18
# Only rain in the lowest part of the atmosphere counts as rain at the ground;
# rain water that exists only aloft (virga, or cloud interior) is ignored.
NEAR_SURFACE_MIN_HPA = 850.0


def frame_payload(path: Path) -> dict:
    frame = np.load(path)
    rain = frame["rain_water"].astype("float32")
    levels = frame["levels"].astype("float32")
    rain = np.nan_to_num(rain, nan=0.0, posinf=0.0, neginf=0.0)

    near_surface_levels = levels >= NEAR_SURFACE_MIN_HPA
    if not near_surface_levels.any():
        near_surface_levels = levels == levels.max()
    surface_rain = rain[near_surface_levels].max(axis=0)
    raining = surface_rain >= RAIN_MIN

    log_span = np.log10(RAIN_MAX / RAIN_MIN)
    intensity = np.log10(np.maximum(surface_rain, RAIN_MIN) / RAIN_MIN) / log_span
    intensity = np.clip(intensity, 0.0, 1.0)
    normalized = np.where(raining, MIN_STRENGTH + (1.0 - MIN_STRENGTH) * intensity, 0.0)

    # Height of the rain shaft: the highest level that still carries rain,
    # only where rain actually reaches the near-surface layer.
    active = (rain >= RAIN_MIN) & raining[None, :, :]
    level_indices = np.arange(rain.shape[0], dtype="float32")[:, None, None]
    rain_top = np.where(active, level_indices, -1).max(axis=0)
    top_ratio = np.where(rain_top >= 0, rain_top / max(1, rain.shape[0] - 1), 0.0)
    return {
        "source": str(path),
        "shape": {"y": int(surface_rain.shape[0]), "x": int(surface_rain.shape[1])},
        "scale": RAIN_MAX,
        "rain_min": RAIN_MIN,
        "near_surface_min_hpa": NEAR_SURFACE_MIN_HPA,
        "max": float(surface_rain.max()),
        "positive_cells": int(np.count_nonzero(raining)),
        "levels_hpa": levels.astype(float).tolist(),
        "height_source": "rain_water_top",
        "values": np.round(normalized * 255).astype("uint8").reshape(-1).tolist(),
        "top": np.round(top_ratio * 255).astype("uint8").reshape(-1).tolist(),
    }


def main() -> None:
    args = parse_args()
    payload = {
        "schema": "hrrr-rain-preview/u8-v0",
        "frames": [frame_payload(args.frame0), frame_payload(args.frame1)],
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(payload, separators=(",", ":")) + "\n", encoding="utf-8")
    print(
        "Wrote",
        args.out,
        "frames",
        [frame["shape"] for frame in payload["frames"]],
        "positive",
        [frame["positive_cells"] for frame in payload["frames"]],
    )


if __name__ == "__main__":
    main()
