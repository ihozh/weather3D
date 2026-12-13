// Frontend → backend configuration.
//
// Override at runtime by setting window.WEATHER3D_API_BASE (and optionally
// WEATHER3D_DATA_BASE) BEFORE main.js loads, e.g. in index.html:
//
//   <script>
//     window.WEATHER3D_API_BASE = "https://weather3d.example.com/api/hrrr";
//     window.WEATHER3D_DATA_BASE = "https://weather3d.example.com/data";
//   </script>
//
// When unset, falls back to same-origin relative paths so a single VPS that
// serves both the frontend and the data files works out of the box.

import { activeRegion } from "./regions.js";

const globalScope = typeof window !== "undefined" ? window : {};

function trimTrailingSlash(value) {
  return typeof value === "string" ? value.replace(/\/+$/, "") : value;
}

export const config = {
  weatherApiBase:
    trimTrailingSlash(globalScope.WEATHER3D_API_BASE) ?? "./data/weather/hrrr",
  dataBase: trimTrailingSlash(globalScope.WEATHER3D_DATA_BASE) ?? "./data",
};

function joinPath(base, path) {
  return `${base}/${path.replace(/^\/+/, "")}`;
}

// The default region keeps the legacy weather location (WEATHER3D_API_BASE);
// other regions live under <dataBase>/regions/<id>/weather/hrrr.
const weatherBase = activeRegion.weatherPath
  ? joinPath(config.dataBase, activeRegion.weatherPath)
  : config.weatherApiBase;

export function weatherUrl(path) {
  return joinPath(weatherBase, path);
}

export function dataUrl(path) {
  return joinPath(config.dataBase, path);
}

export function csbUrl() {
  return dataUrl(activeRegion.csbPath);
}

export function waterUrl() {
  return dataUrl(activeRegion.waterPath);
}

export function csbMeshUrl() {
  return dataUrl(activeRegion.csbMeshPath);
}

export function waterMaskUrl() {
  return dataUrl(activeRegion.waterMaskPath);
}
