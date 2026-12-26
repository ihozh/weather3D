#!/usr/bin/env python3
"""Build browser-ready 2 m temperature and humidity grids from prepared HRRR frames."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

# name in the frame file -> (name in the output, scale applied before rounding)
FIELDS = {
    "temperature_2m": ("temperature_c10", 10.0),  # tenths of a degree Celsius
    "humidity_2m": ("humidity_pct", 1.0),  # whole percent
}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Create browser surface-field JSON from HRRR frames.")
    parser.add_argument(
        "--frames",
        type=Path,
        nargs="+",
        required=True,
        help="Prepared HRRR NPZ frames, in forecast-hour order.",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("data/weather/hrrr/surface.json"),
        help="Output surface-field JSON.",
    )
    return parser.parse_args()


def fill_water_from_land(values: np.ndarray, land: np.ndarray) -> np.ndarray:
    """Give every water grid point the value of its nearest land point.

    Air over water is often much warmer or colder (and more humid) than over
    land. The browser only draws land, but it interpolates between grid
    points, so water points next to the coast would bleed onto the shore.
    """
    if land.all() or not land.any():
        return values
    land_rows, land_cols = np.nonzero(land)
    water_rows, water_cols = np.nonzero(~land)
    distance = (water_rows[:, None] - land_rows[None, :]) ** 2 + (
        water_cols[:, None] - land_cols[None, :]
    ) ** 2
    nearest = np.argmin(distance, axis=1)
    filled = values.copy()
    filled[water_rows, water_cols] = values[land_rows[nearest], land_cols[nearest]]
    return filled


def frame_payload(path: Path) -> dict | None:
    frame = np.load(path)
    if any(name not in frame.files for name in FIELDS):
        return None
    land = frame["land_mask"][0] >= 0.5 if "land_mask" in frame.files else None
    payload: dict = {"source": str(path)}
    for name, (out_name, scale) in FIELDS.items():
        # One level, rows south to north.
        values = np.nan_to_num(frame[name].astype("float32")[0], nan=0.0)
        if land is not None:
            values = fill_water_from_land(values, land)
        payload["shape"] = {"y": int(values.shape[0]), "x": int(values.shape[1])}
        payload[out_name] = np.round(values * scale).astype("int32").reshape(-1).tolist()
    return payload


def main() -> None:
    args = parse_args()
    frames = [frame_payload(path) for path in args.frames]
    if any(frame is None for frame in frames):
        # Frames prepared without the 2 m fields: leave no stale file behind.
        args.out.unlink(missing_ok=True)
        print("Frames carry no 2 m temperature/humidity; skipped", args.out)
        return
    payload = {"schema": "hrrr-surface/v0", "frames": frames}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(payload, separators=(",", ":")) + "\n", encoding="utf-8")
    temps = [np.array(frame["temperature_c10"]) / 10 for frame in frames]
    print(
        "Wrote",
        args.out,
        "temperature C",
        [(float(t.min()), float(t.max())) for t in temps],
        "humidity %",
        [(min(frame["humidity_pct"]), max(frame["humidity_pct"])) for frame in frames],
    )


if __name__ == "__main__":
    main()
