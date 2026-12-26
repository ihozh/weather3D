#!/usr/bin/env bash
# Build browser-ready HRRR assets for every region in scripts/regions.json.
#
# The latest HRRR cycle is downloaded and decoded once (the GRIB subset covers
# all of CONUS), and every region is cropped from that single decode.
#
# Env:
#   REGIONS            space-separated region ids to build (default: all)
#   FORECAST_HOURS     default "1 2 3". The cycle is published about 1.6 h
#                      after its nominal time and replaced an hour later,
#                      so three frames are needed to always bracket "now".
#   LATEST_LOOKBACK    default 12
#   CLEAN_HRRR_GRIB    default 1 (delete raw GRIB after processing)
#   KEEP_HRRR_CYCLES   default 2 (processed cycle dirs kept per region)
set -euo pipefail

cd "$(dirname "$0")/.."

FORECAST_HOURS="${FORECAST_HOURS:-1 2 3}"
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

ONLY_ARGS=()
if [ -n "${REGIONS}" ]; then
  # shellcheck disable=SC2206
  ONLY_ARGS=(--only ${REGIONS})
fi

${PYTHON_BIN} scripts/prepare-hrrr-clouds.py \
  --latest \
  --latest-lookback "${LATEST_LOOKBACK}" \
  --fxx ${FORECAST_HOURS} \
  --regions-file scripts/regions.json \
  ${ONLY_ARGS[@]+"${ONLY_ARGS[@]}"}

# The first region's output directory holds the shared GRIB download.
FIRST_OUT="$(printf "%s\n" "${REGION_LINES}" | head -n 1 | cut -d " " -f 2)"
GRIB_ROOT="${FIRST_OUT}/grib"
CYCLE="$(${PYTHON_BIN} -c 'import json, sys; print(json.load(open(sys.argv[1]))["cycle_id"])' "${FIRST_OUT}/latest.json")"

while read -r REGION_ID OUT WEST SOUTH EAST NORTH; do
  echo "==> Region ${REGION_ID} -> ${OUT}"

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

  RAIN_FRAMES=()
  for FXX in ${FORECAST_HOURS}; do
    RAIN_FRAMES+=("${OUT}/${CYCLE}/f$(printf "%02d" "${FXX}").npz")
  done
  ${PYTHON_BIN} scripts/build-surface-fields.py \
    --frames "${RAIN_FRAMES[@]}" \
    --out "${OUT}/surface.json"

  # Keep the rain preview last: the browser takes it as the sign that every
  # file of the new cycle has been written.
  ${PYTHON_BIN} scripts/build-rain-preview.py \
    --frames "${RAIN_FRAMES[@]}" \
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
