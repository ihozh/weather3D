import { activeRegion } from "./regions.js";

// Region-dependent values come from the active region (see src/regions.js).
export const region = activeRegion.bounds;

export const terrainWidth = activeRegion.terrainWidth;
export const terrainDepth = activeRegion.terrainDepth;
export const windVolumeBaseY = 12;
export const windVolumeHeight = 150;
export const segmentsX = 260;
export const segmentsZ = 176;
export const elevationZoom = 9;
export const satelliteZoom = 10;
export const useNaipImagery = false;
export const detailSatelliteZoom = 14;
export const detailLonSpan = 0.14;
export const detailLatSpan = 0.1;
export const elevationScale = 0.006;
export const bathymetryScale = 0.002;
export const csbSimplifyStep = 6;
export const csbMinPointDistance = 0.45;

export const mesonetStations = activeRegion.stations;
