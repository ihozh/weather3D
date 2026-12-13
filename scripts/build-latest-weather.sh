#!/usr/bin/env bash
# Build browser-ready HRRR assets for every region in scripts/regions.json.
#
# The first region finds the latest HRRR cycle and downloads the GRIB subset
# (the download covers all of CONUS, so it is region-independent). Every later
# region reuses that same GRIB file and only re-crops it.
#
# Env:
#   REGIONS            space-separated region ids to build (default: all)
#   FORECAST_HOURS     default "1 2"
#   LATEST_LOOKBACK    default 12
#   CLEAN_HRRR_GRIB    default 1 (delete raw GRIB after processing)
#   KEEP_HRRR_CYCLES   default 2 (processed cycle dirs kept per region)
set -euo pipefail

cd "$(dirname "$0")/.."

FORECAST_HOURS="${FORECAST_HOURS:-1 2}"
LATEST_LOOKBACK="${LATEST_LOOKBACK:-12}"
# Prefer the project venv if it exists; otherwise fall back to system python3.
if [ -z "${PYTHON_BIN:-}" ]; then
  if [ -x ".venv/bin/python" ]; then
    PYTHON_BIN=".venv/bin/python"
  else
    PYTHON_BIN="python3"
  fi
fi
CLEAN_HRRR_GRIB="${CLEAN_HRRR_GRIB:-1}"
KEEP_HRRR_CYCLES="${KEEP_HRRR_CYCLES:-2}"
REGIONS="${REGIONS:-}"

# One line per region: "<id> <weather_out> <west> <south> <east> <north>"
REGION_LINES="$(REGIONS="${REGIONS}" ${PYTHON_BIN} - <<'PY'
import json, os, sys
wanted = os.environ.get("REGIONS", "").split()
regions = json.load(open("scripts/regions.json"))["regions"]
known = [r["id"] for r in regions]
for name in wanted:
    if name not in known:
        sys.exit(f"Unknown region '{name}'. Known: {', '.join(known)}")
for r in regions:
    if wanted and r["id"] not in wanted:
        continue
    b = r["bounds"]
    print(r["id"], r["weather_out"], b["west"], b["south"], b["east"], b["north"])
PY
)"

if [ -z "${REGION_LINES}" ]; then
  echo "No regions to build." >&2
  exit 1
fi

CYCLE=""
GRIB_ROOT=""
SOURCE_MANIFEST=""

while read -r REGION_ID OUT WEST SOUTH EAST NORTH; do
  echo "==> Region ${REGION_ID} -> ${OUT}"

  if [ -z "${CYCLE}" ]; then
    ${PYTHON_BIN} scripts/prepare-hrrr-clouds.py \
      --latest \
      --latest-lookback "${LATEST_LOOKBACK}" \
      --fxx ${FORECAST_HOURS} \
      --region "${WEST}" "${SOUTH}" "${EAST}" "${NORTH}" \
      --out "${OUT}"
    CYCLE="$(${PYTHON_BIN} -c 'import json, sys; print(json.load(open(sys.argv[1]))["cycle_id"])' "${OUT}/latest.json")"
    GRIB_ROOT="${OUT}/grib"
    SOURCE_MANIFEST="${OUT}/${CYCLE}/manifest.json"
  else
    # Reuse the GRIB files the first region downloaded for this cycle.
    LOCAL_GRIB_ARGS=()
    while read -r HOUR GRIB_PATH; do
      LOCAL_GRIB_ARGS+=(--local-grib "${HOUR}=${GRIB_PATH}")
    done < <(${PYTHON_BIN} -c '
import json, sys
for frame in json.load(open(sys.argv[1]))["frames"]:
    print(frame["forecast_hour"], frame["source_grib"])
' "${SOURCE_MANIFEST}")

    ${PYTHON_BIN} scripts/prepare-hrrr-clouds.py \
      --date "${CYCLE}" \
      --fxx ${FORECAST_HOURS} \
      --region "${WEST}" "${SOUTH}" "${EAST}" "${NORTH}" \
      --out "${OUT}" \
      "${LOCAL_GRIB_ARGS[@]}"
  fi

  for FXX in ${FORECAST_HOURS}; do
    FRAME="${OUT}/${CYCLE}/f$(printf "%02d" "${FXX}").npz"

    if [ ! -f "${FRAME}" ]; then
      echo "Missing prepared frame: ${FRAME}" >&2
      exit 1
    fi

    ${PYTHON_BIN} scripts/build-cloud-volume.py \
      --frame "${FRAME}" \
      --out-dir "${OUT}/volume" \
      --name "cloud-water-f$(printf "%02d" "${FXX}")"

    ${PYTHON_BIN} scripts/build-wind-volume.py \
      --frame "${FRAME}" \
      --out-dir "${OUT}/wind-volume" \
      --name "wind-f$(printf "%02d" "${FXX}")"
  done

  FIRST_FXX="$(printf "%02d" "$(printf "%s\n" ${FORECAST_HOURS} | head -n 1)")"
  SECOND_FXX="$(printf "%02d" "$(printf "%s\n" ${FORECAST_HOURS} | tail -n 1)")"
  ${PYTHON_BIN} scripts/build-rain-preview.py \
    --frame0 "${OUT}/${CYCLE}/f${FIRST_FXX}.npz" \
    --frame1 "${OUT}/${CYCLE}/f${SECOND_FXX}.npz" \
    --out "${OUT}/rain-preview.json"

  if [ "${KEEP_HRRR_CYCLES}" -gt 0 ]; then
    OLD_CYCLES="$(find "${OUT}" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*' \
      | sort -r \
      | tail -n +"$((KEEP_HRRR_CYCLES + 1))")"
    if [ -n "${OLD_CYCLES}" ]; then
      printf "%s\n" "${OLD_CYCLES}" | xargs rm -rf
    fi
  fi

  echo "Built browser weather assets for ${REGION_ID}, HRRR cycle ${CYCLE}"
done <<< "${REGION_LINES}"

if [ "${CLEAN_HRRR_GRIB}" = "1" ] && [ -n "${GRIB_ROOT}" ]; then
  rm -rf "${GRIB_ROOT}"
fi
