#!/usr/bin/env python3
"""
Prepare cropped HRRR cloud fields for the South Alabama digital twin.

The first milestone is intentionally modest: confirm the run time, forecast
hours, variables, bounding box, and output manifest before wiring this into a
server job. Use --dry-run to validate the request without network access.
"""

from __future__ import annotations

import argparse
import math
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional


DEFAULT_REGION = {
    "west": -88.75,
    "south": 30.14,
    "east": -85.65,
    "north": 31.40,
}

DEFAULT_FORECAST_HOURS = [1, 2]

# HRRR pressure-level product names vary by Herbie/cfgrib normalization, so the
# manifest keeps both display names and GRIB search fragments.
VARIABLES = {
    "cloud_water": {
        "grib_search": r":CLMR:",
        "aliases": ["clmr", "clwmr", "qcloud", "cloud_mixing_ratio"],
        "units": "kg kg-1",
    },
    "cloud_ice": {
        "grib_search": r":CIMIXR:",
        "aliases": ["cimixr", "icmr", "cice", "qice", "ice_mixing_ratio", "unknown"],
        "units": "kg kg-1",
    },
    "rain_water": {
        "grib_search": r":RWMR:",
        "aliases": ["rwmr", "qrain", "rain_mixing_ratio"],
        "units": "kg kg-1",
    },
    "u_wind": {
        "grib_search": r":UGRD:",
        "aliases": ["u", "u_wind", "ugrd"],
        "units": "m s-1",
    },
    "v_wind": {
        "grib_search": r":VGRD:",
        "aliases": ["v", "v_wind", "vgrd"],
        "units": "m s-1",
    },
    "vertical_velocity": {
        "grib_search": r":VVEL:",
        "aliases": ["w", "vvel", "vertical_velocity"],
        "units": "Pa s-1",
    },
}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Download and crop HRRR cloud/wind fields for the 3D weather twin.",
    )
    parser.add_argument(
        "--date",
        help="UTC model cycle as YYYY-MM-DDTHH, YYYY-MM-DD HH, or YYYYMMDDHH. Defaults to current UTC hour.",
    )
    parser.add_argument(
        "--latest",
        action="store_true",
        help="Find the latest available HRRR PRS cycle by searching backward from current UTC hour.",
    )
    parser.add_argument(
        "--latest-lookback",
        type=int,
        default=12,
        help="Hours to search backward when --latest is used.",
    )
    parser.add_argument(
        "--fxx",
        nargs="+",
        type=int,
        default=DEFAULT_FORECAST_HOURS,
        help="Forecast hours to prepare. Default: 1 2.",
    )
    parser.add_argument(
        "--region",
        nargs=4,
        type=float,
        metavar=("WEST", "SOUTH", "EAST", "NORTH"),
        default=[
            DEFAULT_REGION["west"],
            DEFAULT_REGION["south"],
            DEFAULT_REGION["east"],
            DEFAULT_REGION["north"],
        ],
        help="Crop bounds in lon/lat. Default: South Alabama Mesonet extent.",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("data/weather/hrrr"),
        help="Output root for manifests and cropped frames.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print and write the manifest without downloading HRRR data.",
    )
    parser.add_argument(
        "--download-only",
        action="store_true",
        help="Download matching GRIB messages but skip crop/packing.",
    )
    parser.add_argument(
        "--local-grib",
        action="append",
        default=[],
        metavar="FXX=PATH",
        help="Pack an already-downloaded GRIB file for a forecast hour, e.g. --local-grib 1=/tmp/hrrr.grib2.",
    )
    return parser.parse_args()


def parse_cycle(value: Optional[str]) -> datetime:
    if not value:
        now = datetime.now(timezone.utc)
        return now.replace(minute=0, second=0, microsecond=0)

    normalized = value.strip().replace("Z", "").replace("T", " ")
    formats = ["%Y-%m-%d %H", "%Y%m%d%H"]
    for fmt in formats:
        try:
            return datetime.strptime(normalized, fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            pass

    raise SystemExit(
        "--date must look like 2026-05-19T18, 2026-05-19 18, or 2026051918",
    )


def find_latest_cycle(lookback_hours: int, fxx: int, product: str) -> datetime:
    os.environ.setdefault("HERBIE_CONFIG_PATH", str(Path(".herbie_runtime").resolve()))
    try:
        from herbie import Herbie
    except ImportError as error:
        raise SystemExit("Herbie is required for --latest.") from error

    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    for offset in range(lookback_hours + 1):
        candidate = now - timedelta(hours=offset)
        naive_candidate = candidate.replace(tzinfo=None)
        try:
            hrrr = Herbie(naive_candidate, model="hrrr", product=product, fxx=fxx)
            if hrrr.grib and hrrr.idx:
                return candidate
            print(f"Skipping {candidate:%Y-%m-%dT%H}: missing GRIB/IDX")
            continue
        except Exception as error:
            print(f"Skipping {candidate:%Y-%m-%dT%H}: {error.__class__.__name__}")

    raise SystemExit(f"No HRRR {product} cycle found in the last {lookback_hours} hours.")


def region_from_args(values: list[float]) -> dict[str, float]:
    west, south, east, north = values
    if west >= east or south >= north:
        raise SystemExit("--region must be WEST SOUTH EAST NORTH")
    return {"west": west, "south": south, "east": east, "north": north}


def build_manifest(cycle: datetime, fxx: list[int], region: dict[str, float]) -> dict:
    cycle_id = cycle.strftime("%Y%m%d%H")
    return {
        "schema": "hrrr-cloud-frame-manifest/v0",
        "model": "hrrr",
        "product": "prs",
        "cycle_utc": cycle.strftime("%Y-%m-%dT%H:00:00Z"),
        "cycle_id": cycle_id,
        "region": region,
        "forecast_hours": fxx,
        "variables": VARIABLES,
        "frames": [
            {
                "forecast_hour": hour,
                "valid_time_utc": None,
                "path": f"{cycle_id}/f{hour:02d}.npz",
                "status": "planned",
            }
            for hour in fxx
        ],
        "notes": [
            "Dry-run manifests are planning artifacts until frame status is prepared.",
            "Output frames are intended to become float16 cropped volumes for web ingestion.",
        ],
    }


def write_manifest(manifest: dict, out_root: Path) -> Path:
    cycle_dir = out_root / manifest["cycle_id"]
    cycle_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = cycle_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    write_latest_pointer(manifest, out_root)
    return manifest_path


def write_latest_pointer(manifest: dict, out_root: Path) -> Path:
    latest_path = out_root / "latest.json"
    latest = {
        "schema": "hrrr-cloud-latest/v0",
        "cycle_utc": manifest["cycle_utc"],
        "cycle_id": manifest["cycle_id"],
        "manifest": f"{manifest['cycle_id']}/manifest.json",
        "region": manifest["region"],
        "forecast_hours": manifest["forecast_hours"],
        "frame_status": [frame["status"] for frame in manifest["frames"]],
    }
    latest_path.parent.mkdir(parents=True, exist_ok=True)
    latest_path.write_text(json.dumps(latest, indent=2) + "\n", encoding="utf-8")
    return latest_path


def grib_search_pattern() -> str:
    return "|".join(item["grib_search"] for item in VARIABLES.values())


def parse_local_gribs(values: list[str]) -> dict[int, Path]:
    local_gribs = {}
    for value in values:
        if "=" not in value:
            raise SystemExit("--local-grib entries must look like FXX=PATH")
        hour_text, path_text = value.split("=", 1)
        try:
            hour = int(hour_text)
        except ValueError as error:
            raise SystemExit("--local-grib forecast hour must be an integer") from error
        path = Path(path_text).expanduser()
        if not path.exists():
            raise SystemExit(f"Local GRIB file does not exist: {path}")
        local_gribs[hour] = path
    return local_gribs


def prepare_with_local_gribs(manifest: dict, out_root: Path, local_gribs: dict[int, Path]) -> dict:
    for frame in manifest["frames"]:
        hour = frame["forecast_hour"]
        if hour not in local_gribs:
            continue
        pack_grib_frame(local_gribs[hour], frame, manifest, out_root)
    return manifest


def prepare_with_herbie(manifest: dict, out_root: Path, download_only: bool) -> dict:
    os.environ.setdefault("HERBIE_CONFIG_PATH", str(Path(".herbie_runtime").resolve()))

    try:
        from herbie import Herbie
    except ImportError as error:
        raise SystemExit(
            "Herbie is required for downloads. Install herbie-data, xarray, cfgrib, and eccodes, "
            "or rerun with --dry-run.",
        ) from error

    cycle = datetime.strptime(manifest["cycle_id"], "%Y%m%d%H")
    search = grib_search_pattern()

    for frame in manifest["frames"]:
        hour = frame["forecast_hour"]
        hrrr = Herbie(cycle, model="hrrr", product=manifest["product"], fxx=hour)
        grib_path = Path(
            hrrr.download(
                search=search,
                save_dir=out_root / "grib",
            ),
        )
        frame["source_grib"] = str(grib_path)
        if download_only:
            frame["status"] = "downloaded"
            frame["note"] = "Downloaded matching GRIB messages; crop/packing skipped."
        else:
            pack_grib_frame(grib_path, frame, manifest, out_root)

    return manifest


def pack_grib_frame(grib_path: Path, frame: dict, manifest: dict, out_root: Path) -> None:
    try:
        import cfgrib
        import numpy as np
    except ImportError as error:
        raise SystemExit(
            "Packing requires numpy, xarray, cfgrib, and eccodes. "
            "Install them or rerun with --download-only.",
        ) from error

    datasets = cfgrib.open_datasets(
        grib_path,
        backend_kwargs={"indexpath": ""},
    )
    try:
        arrays, coords, dims = extract_frame_arrays(datasets, manifest["region"])
        output_path = out_root / frame["path"]
        output_path.parent.mkdir(parents=True, exist_ok=True)
        np.savez_compressed(
            output_path,
            **arrays,
            latitude=coords["latitude"].astype("float32"),
            longitude=coords["longitude"].astype("float32"),
            levels=coords["levels"].astype("float32"),
            variable_names=np.array(list(arrays.keys())),
        )

        frame["status"] = "prepared"
        frame["source_grib"] = str(grib_path)
        frame["shape"] = dims
        frame["dtype"] = "float16"
        frame["valid_time_utc"] = infer_valid_time(datasets)
    finally:
        for dataset in datasets:
            dataset.close()


# The HRRR grid is Lambert conformal, so its rows/columns are rotated against
# true north (about 6 degrees over South Alabama, 15 over Long Island). The
# frontend maps a volume straight onto the region's lon/lat rectangle, so every
# frame is resampled onto a regular lon/lat grid of roughly native resolution.
TARGET_CELL_KM = 3.0
# Native cells are read from a slightly larger box so every target cell has a
# real neighbour on all sides.
CROP_MARGIN_DEG = 0.3


def padded_region(region: dict[str, float]) -> dict[str, float]:
    return {
        "west": region["west"] - CROP_MARGIN_DEG,
        "south": region["south"] - CROP_MARGIN_DEG,
        "east": region["east"] + CROP_MARGIN_DEG,
        "north": region["north"] + CROP_MARGIN_DEG,
    }


def target_grid(region: dict[str, float]) -> tuple[Any, Any]:
    """Cell-centre lon/lat of the output grid; rows run south to north."""
    import numpy as np

    mid_lat = math.radians((region["south"] + region["north"]) / 2)
    width_km = (region["east"] - region["west"]) * 111.32 * math.cos(mid_lat)
    height_km = (region["north"] - region["south"]) * 110.57
    nx = max(2, round(width_km / TARGET_CELL_KM))
    ny = max(2, round(height_km / TARGET_CELL_KM))
    lon = region["west"] + (np.arange(nx) + 0.5) * (region["east"] - region["west"]) / nx
    lat = region["south"] + (np.arange(ny) + 0.5) * (region["north"] - region["south"]) / ny
    return np.meshgrid(lon, lat)


def nearest_source_index(source_lat: Any, source_lon: Any, target_lat: Any, target_lon: Any) -> Any:
    """Flat index of the nearest native cell for every target cell."""
    import numpy as np

    cos_lat = math.cos(math.radians(float(np.mean(target_lat))))
    sx = (source_lon.ravel() * cos_lat).astype("float32")
    sy = source_lat.ravel().astype("float32")
    tx = (target_lon.ravel() * cos_lat).astype("float32")
    ty = target_lat.ravel().astype("float32")

    nearest = np.empty(tx.size, dtype=np.int64)
    step = 512  # bounds the temporary distance matrix
    for start in range(0, tx.size, step):
        stop = start + step
        distance = (tx[start:stop, None] - sx[None, :]) ** 2 + (ty[start:stop, None] - sy[None, :]) ** 2
        nearest[start:stop] = np.argmin(distance, axis=1)
    return nearest


def grid_rotation(data_array: Any, source_lon: Any) -> Optional[Any]:
    """Angle (radians) between grid-relative and earth-relative winds per cell.

    Returns None when the GRIB already stores earth-relative components or is
    not on a Lambert conformal grid.
    """
    import numpy as np

    attrs = data_array.attrs
    if int(attrs.get("GRIB_uvRelativeToGrid", 0)) != 1:
        return None
    if str(attrs.get("GRIB_gridType", "")).lower() != "lambert":
        return None

    lat1 = math.radians(float(attrs.get("GRIB_Latin1InDegrees", 38.5)))
    lat2 = math.radians(float(attrs.get("GRIB_Latin2InDegrees", 38.5)))
    if abs(lat1 - lat2) < 1e-9:
        cone = math.sin(lat1)
    else:
        cone = math.log(math.cos(lat1) / math.cos(lat2)) / math.log(
            math.tan(math.pi / 4 + lat2 / 2) / math.tan(math.pi / 4 + lat1 / 2)
        )
    central_lon = float(attrs.get("GRIB_LoVInDegrees", 262.5))
    delta = ((source_lon - central_lon + 180.0) % 360.0) - 180.0
    return np.radians(cone * delta)


def extract_frame_arrays(datasets: list[Any], region: dict[str, float]) -> tuple[dict, dict, dict]:
    import numpy as np

    native = {}
    coords = None
    rotation = None
    crop_region = padded_region(region)

    for canonical_name, spec in VARIABLES.items():
        data_array = find_data_array(datasets, spec["aliases"])
        if data_array is None:
            continue

        cropped = crop_data_array(data_array, crop_region)
        normalized = normalize_data_array(cropped)
        native[canonical_name] = np.nan_to_num(
            normalized.values.astype("float32"), nan=0.0, posinf=0.0, neginf=0.0
        )

        if coords is None:
            coords = extract_coords(normalized)
        if canonical_name == "u_wind":
            rotation = grid_rotation(data_array, extract_coords(normalized)["longitude"])

    if not native:
        raise SystemExit("No requested HRRR variables were found in the GRIB file.")
    if coords is None:
        raise SystemExit("Unable to extract coordinates from cropped HRRR frame.")

    # Turn grid-relative winds into true east/north components before the
    # grid itself is straightened out.
    if rotation is not None and "u_wind" in native and "v_wind" in native:
        u_grid, v_grid = native["u_wind"], native["v_wind"]
        cos_a, sin_a = np.cos(rotation), np.sin(rotation)
        native["u_wind"] = u_grid * cos_a + v_grid * sin_a
        native["v_wind"] = -u_grid * sin_a + v_grid * cos_a

    target_lon, target_lat = target_grid(region)
    nearest = nearest_source_index(coords["latitude"], coords["longitude"], target_lat, target_lon)

    arrays = {}
    for canonical_name, values in native.items():
        flat = values.reshape(values.shape[0], -1)
        arrays[canonical_name] = flat[:, nearest].reshape(values.shape[0], *target_lat.shape).astype("float16")

    coords = {"latitude": target_lat, "longitude": target_lon, "levels": coords["levels"]}
    dims = {
        "z": int(coords["levels"].shape[0]),
        "y": int(target_lat.shape[0]),
        "x": int(target_lat.shape[1]),
        "grid": "regular_lonlat",
        "winds": "earth_relative" if rotation is not None else "as_stored",
        "variables_found": sorted(arrays.keys()),
        "variables_missing": sorted(set(VARIABLES) - set(arrays)),
    }
    return arrays, coords, dims


def find_data_array(datasets: list[Any], aliases: list[str]) -> Optional[Any]:
    wanted = {alias.lower() for alias in aliases}
    matches = []
    for dataset in datasets:
        for name, data_array in dataset.data_vars.items():
            candidates = {
                name.lower(),
                str(data_array.attrs.get("GRIB_shortName", "")).lower(),
                str(data_array.attrs.get("standard_name", "")).lower(),
                str(data_array.attrs.get("long_name", "")).lower(),
            }
            if candidates & wanted:
                matches.append(data_array)

    if not matches:
        return None

    matches.sort(key=data_array_priority, reverse=True)
    return matches[0]


def data_array_priority(data_array: Any) -> tuple[int, int]:
    type_of_level = str(data_array.attrs.get("GRIB_typeOfLevel", "")).lower()
    is_pressure_level = type_of_level == "isobaricinhpa"
    return (int(is_pressure_level), len(data_array.dims))


def crop_data_array(data_array: Any, region: dict[str, float]) -> Any:
    lon = data_array.coords.get("longitude")
    lat = data_array.coords.get("latitude")
    if lon is None or lat is None:
        raise SystemExit(f"{data_array.name} is missing latitude/longitude coordinates.")

    lon_values = lon
    if float(lon.max()) > 180:
        west = region["west"] % 360
        east = region["east"] % 360
    else:
        west = region["west"]
        east = region["east"]

    mask = (
        (lon_values >= west)
        & (lon_values <= east)
        & (lat >= region["south"])
        & (lat <= region["north"])
    )
    cropped = data_array.where(mask, drop=True)
    if 0 in cropped.shape:
        raise SystemExit(f"{data_array.name} crop is empty for the requested region.")
    return cropped


def normalize_data_array(data_array: Any) -> Any:
    y_dim, x_dim = horizontal_dims(data_array)
    vertical = vertical_dim(data_array, y_dim, x_dim)
    if vertical:
        return data_array.transpose(vertical, y_dim, x_dim)
    return data_array.expand_dims({"level": [0]}).transpose("level", y_dim, x_dim)


def horizontal_dims(data_array: Any) -> tuple[str, str]:
    lat = data_array.coords.get("latitude")
    if lat is not None and len(lat.dims) >= 2:
        return lat.dims[-2], lat.dims[-1]

    dims = data_array.dims
    if len(dims) < 2:
        raise SystemExit(f"{data_array.name} does not have horizontal dimensions.")
    return dims[-2], dims[-1]


def vertical_dim(data_array: Any, y_dim: str, x_dim: str) -> Optional[str]:
    for dim in data_array.dims:
        if dim not in {y_dim, x_dim}:
            return dim
    return None


def extract_coords(data_array: Any) -> dict:
    import numpy as np

    lat = data_array.coords["latitude"].values
    lon = data_array.coords["longitude"].values
    lon = np.where(lon > 180, lon - 360, lon)
    level_dim = data_array.dims[0]
    levels = data_array.coords[level_dim].values if level_dim in data_array.coords else np.array([0])
    return {"latitude": lat, "longitude": lon, "levels": levels}


def infer_valid_time(datasets: list[Any]) -> Optional[str]:
    for dataset in datasets:
        value = dataset.coords.get("valid_time")
        if value is not None:
            try:
                return str(value.values.astype("datetime64[s]")) + "Z"
            except AttributeError:
                return str(value.values)
    return None


def main() -> None:
    args = parse_args()
    cycle = (
        find_latest_cycle(args.latest_lookback, args.fxx[0], "prs")
        if args.latest
        else parse_cycle(args.date)
    )
    region = region_from_args(args.region)
    manifest = build_manifest(cycle, args.fxx, region)
    local_gribs = parse_local_gribs(args.local_grib)

    if args.dry_run:
        manifest["dry_run"] = True
    elif local_gribs:
        manifest = prepare_with_local_gribs(manifest, args.out, local_gribs)
    else:
        manifest = prepare_with_herbie(manifest, args.out, args.download_only)

    manifest_path = write_manifest(manifest, args.out)
    print(f"Cycle: {manifest['cycle_utc']}")
    print(f"Region: {region['west']}, {region['south']}, {region['east']}, {region['north']}")
    print(f"Forecast hours: {', '.join(str(hour) for hour in args.fxx)}")
    print(f"Variables: {', '.join(VARIABLES)}")
    print(f"Manifest: {manifest_path}")


if __name__ == "__main__":
    main()
