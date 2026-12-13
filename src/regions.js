// Region registry. The active region is chosen once per page load from the
// `?region=<id>` URL parameter; switching regions is a page navigation.
//
// The pipeline side of each region (HRRR crop bounds + output directory)
// lives in scripts/regions.json. Keep `bounds` identical in both files.

const cropPalette = {
  corn: { label: "Corn", match: ["corn"], swatch: "#ffd34d", line: 0xffe04f, fill: 0xc9a62f },
  cotton: { label: "Cotton", match: ["cotton"], swatch: "#d9f0ff", line: 0xf4fbff, fill: 0xbfddea },
  peanuts: { label: "Peanuts", match: ["peanuts"], swatch: "#f5c56b", line: 0xffc14a, fill: 0xc6882f },
  soybeans: { label: "Soybeans", match: ["soybeans"], swatch: "#4db15f", line: 0x2ee06a, fill: 0x278a45 },
  pasture: {
    label: "Pasture / hay",
    match: ["hay", "pasture", "grassland"],
    swatch: "#b9d772",
    line: 0xd4ff62,
    fill: 0x89a83e,
  },
  potatoes: { label: "Potatoes", match: ["potatoes"], swatch: "#d9a066", line: 0xf0b878, fill: 0xa8743c },
  rye: { label: "Rye", match: ["rye"], swatch: "#e8dc8a", line: 0xf5ea9a, fill: 0xb5a850 },
  orchard: {
    label: "Vineyard / orchard",
    match: ["grapes", "peaches", "apples", "christmas trees"],
    swatch: "#c084fc",
    line: 0xd4a5ff,
    fill: 0x8250b8,
  },
};

function crops(...ids) {
  return ids.map((id) => ({ id, ...cropPalette[id] }));
}

export const regions = {
  alabama: {
    id: "alabama",
    name: "South Alabama",
    title: "South Alabama Agricultural Digital Twin",
    stationNetwork: "South Alabama Mesonet",
    bounds: { west: -88.75, south: 30.14, east: -85.65, north: 31.4 },
    // ~297 km x 139 km on the ground; true aspect ratio.
    terrainWidth: 230,
    terrainDepth: 108,
    // Paths are relative to the data base; `weather: null` means the legacy
    // default location (WEATHER3D_API_BASE, i.e. data/weather/hrrr).
    weatherPath: null,
    csbPath: "csb-mesonet-crops.geojson",
    // Prebuilt from csbPath by scripts/build-csb-mesh.mjs.
    csbMeshPath: "csb-mesonet-crops.mesh.bin",
    waterPath: "water/usa-detailed-water-bodies.geojson",
    // Prebuilt from waterPath + DEM by scripts/build-water-mask.sh.
    waterMaskPath: "water/water-mask.png",
    cropCategories: crops("corn", "cotton", "peanuts", "soybeans", "pasture"),
    lowView: { position: [-76, 20, 29], target: [-66, 2, -23] },
    stations: [
      { name: "Agricola", lat: 30.82, lon: -88.5, status: "active" },
      { name: "Andalusia", lat: 31.29, lon: -86.5, status: "active" },
      { name: "Atmore", lat: 31.02, lon: -87.4, status: "active" },
      { name: "Bay Minette", lat: 30.89, lon: -87.8, status: "active" },
      { name: "Castleberry", lat: 31.30, lon: -87.0, status: "active" },
      { name: "Dixie", lat: 31.16, lon: -86.7, status: "active" },
      { name: "Elberta", lat: 30.41, lon: -87.6, status: "active" },
      { name: "Fairhope", lat: 30.54, lon: -87.9, status: "active" },
      { name: "Florala", lat: 31.00, lon: -86.3, status: "active" },
      { name: "Foley", lat: 30.37, lon: -87.6, status: "active" },
      { name: "Gasque", lat: 30.24, lon: -87.9, status: "active" },
      { name: "Geneva", lat: 31.06, lon: -85.8, status: "active" },
      { name: "Jay", lat: 30.95, lon: -87.2, status: "active" },
      { name: "Kinston", lat: 31.22, lon: -86.2, status: "active" },
      { name: "Leakesville", lat: 31.18, lon: -88.6, status: "active" },
      { name: "Loxley", lat: 30.64, lon: -87.7, status: "active" },
      { name: "Mobile DR", lat: 30.56, lon: -88.1, status: "active" },
      { name: "Mobile USAW", lat: 30.69, lon: -88.2, status: "active" },
      { name: "Saraland", lat: 30.83, lon: -88.1, status: "active" },
    ],
  },

  longisland: {
    id: "longisland",
    name: "Long Island",
    title: "Long Island Agricultural Digital Twin",
    stationNetwork: "NYS Mesonet",
    bounds: { west: -74.06, south: 40.5, east: -71.8, north: 41.2 },
    // ~190 km x 78 km on the ground; keep the true aspect ratio.
    terrainWidth: 230,
    terrainDepth: 94,
    weatherPath: "regions/longisland/weather/hrrr",
    csbPath: "regions/longisland/csb-crops.geojson",
    csbMeshPath: "regions/longisland/csb-crops.mesh.bin",
    waterPath: "regions/longisland/water-bodies.geojson",
    waterMaskPath: "regions/longisland/water-mask.png",
    cropCategories: crops("corn", "potatoes", "rye", "orchard", "pasture"),
    // Low oblique view over the North Fork farmland.
    lowView: { position: [34, 20, 36], target: [44, 2, -16] },
    // NYS Mesonet standard-network sites inside the bounds
    // (coordinates from api.nysmesonet.org, 2026-12).
    stations: [
      { name: "Brooklyn", lat: 40.6318, lon: -73.9537, status: "active" },
      { name: "Bronx", lat: 40.8725, lon: -73.8935, status: "active" },
      { name: "Manhattan", lat: 40.7675, lon: -73.9645, status: "active" },
      { name: "Queens", lat: 40.7343, lon: -73.8159, status: "active" },
      { name: "Wantagh", lat: 40.6551, lon: -73.5062, status: "active" },
      { name: "Stony Brook", lat: 40.9191, lon: -73.1317, status: "active" },
      { name: "Southold", lat: 41.0401, lon: -72.4659, status: "active" },
    ],
  },
};

export const defaultRegionId = "alabama";

function readRegionId() {
  if (typeof window === "undefined" || !window.location) return defaultRegionId;
  const requested = new URLSearchParams(window.location.search).get("region");
  const id = (requested ?? "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(regions, id) ? id : defaultRegionId;
}

export const activeRegion = regions[readRegionId()];
