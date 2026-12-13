#!/usr/bin/env bash
# Prebuild a region's water mask image so browsers do not have to download
# the water-body GeoJSON and rasterize it on every page load.
#
#   scripts/build-water-mask.sh              # every region
#   scripts/build-water-mask.sh longisland
#
# The mask is produced by the page itself (?waterMask=rebuild) in headless
# Chrome, so it is exactly what the browser would have computed. It depends
# on the water GeoJSON, the region bounds and the online DEM tiles; rebuild
# after changing any of them. One-off local step: needs Chrome and network.
#
# Env: CHROME_BIN (default: Google Chrome on macOS, else google-chrome), PORT.
set -euo pipefail

cd "$(dirname "$0")/.."

PORT="${PORT:-4189}"
if [ -z "${CHROME_BIN:-}" ]; then
  if [ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]; then
    CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  else
    CHROME_BIN="google-chrome"
  fi
fi

python3 -m http.server "${PORT}" >/dev/null 2>&1 &
SERVER_PID=$!
trap 'kill "${SERVER_PID}" 2>/dev/null || true' EXIT
sleep 1

# "<id> <output path>" per region, from the frontend's own region list.
node --input-type=module -e '
import { regions } from "./src/regions.js";
const wanted = process.argv.slice(1);
for (const id of wanted) {
  if (!regions[id]) { console.error(`Unknown region ${id}`); process.exit(2); }
}
for (const region of Object.values(regions)) {
  if (wanted.length === 0 || wanted.includes(region.id)) {
    console.log(region.id, `data/${region.waterMaskPath}`);
  }
}' "$@" | while read -r REGION_ID OUT; do
  echo "==> ${REGION_ID} -> ${OUT}"
  DOM_FILE="$(mktemp)"
  "${CHROME_BIN}" --headless=new --disable-gpu-sandbox --enable-unsafe-swiftshader \
    --use-angle=swiftshader --window-size=800,600 --virtual-time-budget=90000 \
    --dump-dom "http://localhost:${PORT}/?region=${REGION_ID}&waterMask=rebuild" \
    > "${DOM_FILE}" 2>/dev/null
  python3 - "${DOM_FILE}" "${OUT}" <<'PY'
import base64, pathlib, re, sys
dom = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")
match = re.search(r'id="waterMaskExport">data:image/png;base64,([A-Za-z0-9+/=]+)<', dom)
if not match:
    sys.exit("No water mask in the page (DEM tiles or water GeoJSON failed to load?)")
out = pathlib.Path(sys.argv[2])
out.parent.mkdir(parents=True, exist_ok=True)
out.write_bytes(base64.b64decode(match.group(1)))
print(f"Wrote {out} ({out.stat().st_size / 1024:.0f} KB)")
PY
  rm -f "${DOM_FILE}"
done
