#!/usr/bin/env node
// Pre-triangulate a region's CSB field boundaries so the browser does not
// have to parse the GeoJSON and run earcut on every page load.
//
//   node scripts/build-csb-mesh.mjs            # every region
//   node scripts/build-csb-mesh.mjs longisland
//
// Reads <data>/<csbPath>, writes <data>/<csbMeshPath> (see src/regions.js).
// Rebuild after changing a region's bounds, terrain size, crop categories or
// field data. Uses the same code as the browser fallback (src/csb-geometry.js).
import { readFile, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { Shape, ShapeUtils, Vector2 } from "three";
import { regions } from "../src/regions.js";
import { buildCsbMesh, encodeCsbMesh } from "../src/csb-geometry.js";
import { csbSimplifyStep, csbMinPointDistance } from "../src/constants.js";

const wanted = process.argv.slice(2);
for (const id of wanted) {
  if (!regions[id]) {
    console.error(`Unknown region '${id}'. Known: ${Object.keys(regions).join(", ")}`);
    process.exit(2);
  }
}

for (const region of Object.values(regions)) {
  if (wanted.length > 0 && !wanted.includes(region.id)) continue;

  const source = new URL(`../data/${region.csbPath}`, import.meta.url);
  const target = new URL(`../data/${region.csbMeshPath}`, import.meta.url);
  const geojson = JSON.parse(await readFile(source, "utf8"));

  const mesh = buildCsbMesh(
    geojson.features ?? [],
    {
      bounds: region.bounds,
      terrainWidth: region.terrainWidth,
      terrainDepth: region.terrainDepth,
      simplifyStep: csbSimplifyStep,
      minPointDistance: csbMinPointDistance,
      includeCrop: (crop) => {
        const name = crop.toLowerCase();
        return region.cropCategories.some((category) =>
          category.match.some((keyword) => name.includes(keyword)),
        );
      },
    },
    { Shape, ShapeUtils, Vector2 },
  );

  const buffer = Buffer.from(encodeCsbMesh(mesh));
  await writeFile(target, buffer);
  const rings = mesh.groups.reduce((sum, group) => sum + group.ringLengths.length, 0);
  const points = mesh.groups.reduce((sum, group) => sum + group.points.length / 2, 0);
  console.log(
    `${region.id}: ${mesh.groups.length} crops, ${rings} rings, ${points} points -> ` +
      `${region.csbMeshPath} (${(buffer.length / 1024).toFixed(0)} KB, ` +
      `${(gzipSync(buffer).length / 1024).toFixed(0)} KB gzipped)`,
  );
}
