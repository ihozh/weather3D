#!/usr/bin/env python3
"""Clip USDA NASS Crop Sequence Boundaries to a region from scripts/regions.json.

Reads the national CSB file geodatabase, keeps fields that intersect the
region bounds, names each field by its CDL class for the chosen year (the CSB
attribute table already carries one CDL code per year), and writes a compact
GeoJSON with a single `crop_name` property, which is all the frontend reads.

Requires geopandas + pyogrio (not part of requirements-hrrr.txt; this is a
one-off local data-prep step, not something the VPS runs):

    .venv/bin/python -m pip install geopandas pyogrio
    .venv/bin/python scripts/prepare-region-csb.py --region longisland
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_GDB = ROOT / "NationalCSB_2018-2025_rev23" / "CSB1825.gdb"
DEFAULT_CDL_LEGEND = ROOT / "2025_30m_cdls" / "2025_30m_cdls.tif.vat.dbf"
PRECISION = 5  # decimal places kept for lon/lat (~1 m)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--region", required=True, help="Region id from scripts/regions.json.")
    parser.add_argument("--gdb", type=Path, default=DEFAULT_GDB, help="National CSB file geodatabase.")
    parser.add_argument("--layer", default="national1825", help="Layer name inside the geodatabase.")
    parser.add_argument("--year", type=int, default=2025, help="CDL year column to use for crop names.")
    parser.add_argument(
        "--cdl-legend",
        type=Path,
        default=DEFAULT_CDL_LEGEND,
        help="CDL raster attribute table (.vat.dbf) mapping class codes to names.",
    )
    parser.add_argument(
        "--simplify-m",
        type=float,
        default=5.0,
        help="Simplification tolerance in metres (applied in the source projection). 0 disables.",
    )
    parser.add_argument("--out", type=Path, help="Output GeoJSON. Default: csb_out from regions.json.")
    return parser.parse_args()


def load_region(region_id: str) -> dict:
    regions = json.loads((ROOT / "scripts" / "regions.json").read_text())["regions"]
    for region in regions:
        if region["id"] == region_id:
            return region
    known = ", ".join(region["id"] for region in regions)
    raise SystemExit(f"Unknown region '{region_id}'. Known: {known}")


def round_coords(value):
    if isinstance(value, (int, float)):
        return round(value, PRECISION)
    return [round_coords(item) for item in value]


def main() -> None:
    args = parse_args()

    import geopandas as gpd
    import pyogrio
    from shapely.geometry import box, mapping

    region = load_region(args.region)
    bounds = region["bounds"]
    out_path = args.out or ROOT / region["csb_out"]
    aoi = box(bounds["west"], bounds["south"], bounds["east"], bounds["north"])

    legend = pyogrio.read_dataframe(args.cdl_legend)
    class_names = dict(zip(legend["Value"].astype(int), legend["Class_Name"]))

    source_crs = pyogrio.read_info(args.gdb, layer=args.layer)["crs"]
    aoi_source = gpd.GeoSeries([aoi], crs=4326).to_crs(source_crs)
    print(f"Reading {args.gdb.name}:{args.layer} for {region['id']}")
    fields = gpd.read_file(
        args.gdb,
        layer=args.layer,
        bbox=tuple(aoi_source.total_bounds),
        engine="pyogrio",
    )

    if args.simplify_m > 0:
        fields["geometry"] = fields.geometry.simplify(args.simplify_m, preserve_topology=True)

    fields = fields.to_crs(4326)
    fields = fields[fields.intersects(aoi) & ~fields.geometry.is_empty].copy()

    column = f"CDL{args.year}"
    codes = fields[column].astype("Int64")
    fields["crop_name"] = [
        class_names.get(int(code), "Unknown") if code is not None and code == code else "No Data"
        for code in codes
    ]

    features = [
        {
            "type": "Feature",
            "properties": {"crop_name": crop_name},
            "geometry": {
                "type": geometry.geom_type,
                "coordinates": round_coords(mapping(geometry)["coordinates"]),
            },
        }
        for crop_name, geometry in zip(fields["crop_name"], fields.geometry)
    ]

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        json.dumps({"type": "FeatureCollection", "features": features}, separators=(",", ":")),
        encoding="utf-8",
    )

    print(f"Wrote {len(features)} fields to {out_path} ({out_path.stat().st_size / 1024:.0f} KB)")
    for crop_name, count in fields["crop_name"].value_counts().items():
        print(f"  {count:5d}  {crop_name}")


if __name__ == "__main__":
    main()
