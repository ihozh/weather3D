// Field-boundary (USDA CSB) geometry shared by the browser and the offline
// mesh builder (scripts/build-csb-mesh.mjs), so a prebuilt mesh is exactly
// what the browser would have computed from the GeoJSON itself.
//
// Mesh data layout, per crop group:
//   points          Float32Array  x,z pairs (scene units, y is 0)
//   ringLengths     Uint32Array   number of points in each ring
//   ringIndexCounts Uint32Array   number of triangle indices of each ring
//   indices         Uint16Array   triangle indices, local to their ring

const MAGIC = 0x31425343; // "CSB1", little-endian

function simplifyRing(ring, project, simplifyStep, minPointDistance) {
  if (ring.length <= simplifyStep + 2) return ring;

  const sampled = ring.filter((_, index) => index % simplifyStep === 0);
  const lastPoint = ring[ring.length - 1];
  const firstPoint = sampled[0];

  if (firstPoint && (lastPoint[0] !== firstPoint[0] || lastPoint[1] !== firstPoint[1])) {
    sampled.push(lastPoint);
  }

  const simplified = [];
  let previous = null;

  sampled.forEach(([lon, lat], index) => {
    const world = project(lon, lat);
    if (
      index === 0 ||
      index === sampled.length - 1 ||
      !previous ||
      Math.hypot(world.x - previous.x, world.z - previous.z) >= minPointDistance
    ) {
      simplified.push([lon, lat]);
      previous = world;
    }
  });

  if (simplified.length < 4) return ring;
  return simplified;
}

function geometryRings(geometry) {
  if (geometry.type === "Polygon") return geometry.coordinates;
  if (geometry.type === "MultiPolygon") return geometry.coordinates.flat();
  return [];
}

/**
 * Turn CSB GeoJSON features into triangulated mesh data.
 *
 * options: bounds, terrainWidth, terrainDepth, simplifyStep, minPointDistance,
 *          includeCrop(cropName) -> boolean
 * three:   { Shape, ShapeUtils, Vector2 } from three.js
 */
export function buildCsbMesh(features, options, three) {
  const { bounds, terrainWidth, terrainDepth, simplifyStep, minPointDistance, includeCrop } = options;
  const { Shape, ShapeUtils, Vector2 } = three;
  const lonSpan = bounds.east - bounds.west;
  const latSpan = bounds.north - bounds.south;
  const project = (lon, lat) => ({
    x: ((lon - bounds.west) / lonSpan - 0.5) * terrainWidth,
    z: (0.5 - (lat - bounds.south) / latSpan) * terrainDepth,
  });

  const byCrop = new Map();

  features.forEach((feature) => {
    if (!feature.geometry) return;
    const crop = feature.properties?.crop_name ?? "Unknown";
    if (!includeCrop(crop)) return;
    if (!byCrop.has(crop)) {
      byCrop.set(crop, { points: [], ringLengths: [], ringIndexCounts: [], indices: [] });
    }
    const group = byCrop.get(crop);

    geometryRings(feature.geometry).forEach((ring) => {
      const simplified = simplifyRing(ring, project, simplifyStep, minPointDistance);
      if (simplified.length < 4) return;

      // Same steps THREE.ShapeGeometry takes for a hole-free shape.
      const shape = new Shape(
        simplified.slice(0, -1).map(([lon, lat]) => {
          const p = project(lon, lat);
          return new Vector2(p.x, p.z);
        }),
      );
      let vertices = shape.extractPoints(12).shape;
      if (ShapeUtils.isClockWise(vertices) === false) vertices = vertices.reverse();
      if (vertices.length > 65535) throw new Error(`CSB ring too large: ${vertices.length} points`);
      const faces = ShapeUtils.triangulateShape(vertices, []);

      vertices.forEach((vertex) => group.points.push(vertex.x, vertex.y));
      faces.forEach((face) => group.indices.push(face[0], face[1], face[2]));
      group.ringLengths.push(vertices.length);
      group.ringIndexCounts.push(faces.length * 3);
    });
  });

  return {
    terrain: { width: terrainWidth, depth: terrainDepth },
    groups: [...byCrop.entries()].map(([crop, group]) => ({
      crop,
      points: new Float32Array(group.points),
      ringLengths: new Uint32Array(group.ringLengths),
      ringIndexCounts: new Uint32Array(group.ringIndexCounts),
      indices: new Uint16Array(group.indices),
    })),
  };
}

const pad4 = (length) => (4 - (length % 4)) % 4;

/** Serialize mesh data to one ArrayBuffer (little-endian). */
export function encodeCsbMesh(mesh) {
  const header = new TextEncoder().encode(
    JSON.stringify({
      terrain: mesh.terrain,
      groups: mesh.groups.map((group) => ({
        crop: group.crop,
        points: group.points.length,
        rings: group.ringLengths.length,
        indices: group.indices.length,
      })),
    }),
  );
  const headerBytes = header.length + pad4(header.length);
  let size = 8 + headerBytes;
  mesh.groups.forEach((group) => {
    size += group.points.byteLength + group.ringLengths.byteLength + group.ringIndexCounts.byteLength;
    size += group.indices.byteLength + pad4(group.indices.byteLength);
  });

  const buffer = new ArrayBuffer(size);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, headerBytes, true);
  bytes.set(header, 8);
  let offset = 8 + headerBytes;
  const write = (array) => {
    bytes.set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), offset);
    offset += array.byteLength + pad4(array.byteLength);
  };
  mesh.groups.forEach((group) => {
    write(group.points);
    write(group.ringLengths);
    write(group.ringIndexCounts);
    write(group.indices);
  });
  return buffer;
}

/** Inverse of encodeCsbMesh. The typed arrays are views into `buffer`. */
export function decodeCsbMesh(buffer) {
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== MAGIC) throw new Error("Not a CSB mesh file");
  const headerBytes = view.getUint32(4, true);
  const header = JSON.parse(
    new TextDecoder().decode(new Uint8Array(buffer, 8, headerBytes)).replace(/\0+$/, "").trimEnd(),
  );
  let offset = 8 + headerBytes;
  const read = (Type, length) => {
    const array = new Type(buffer, offset, length);
    offset += array.byteLength + pad4(array.byteLength);
    return array;
  };
  return {
    terrain: header.terrain,
    groups: header.groups.map((group) => ({
      crop: group.crop,
      points: read(Float32Array, group.points),
      ringLengths: read(Uint32Array, group.rings),
      ringIndexCounts: read(Uint32Array, group.rings),
      indices: read(Uint16Array, group.indices),
    })),
  };
}

/**
 * Expand mesh data into flat arrays ready for BufferGeometry:
 * fill positions (xyz), fill triangle indices, and outline segments (xyz pairs).
 * scaleX/scaleZ rescale a mesh built for a different terrain size.
 */
export function expandCsbGroup(group, scaleX = 1, scaleZ = 1) {
  const pointCount = group.points.length / 2;
  const positions = new Float32Array(pointCount * 3);
  for (let i = 0; i < pointCount; i += 1) {
    positions[i * 3] = group.points[i * 2] * scaleX;
    positions[i * 3 + 2] = group.points[i * 2 + 1] * scaleZ;
  }

  const indices = new Uint32Array(group.indices.length);
  const segments = new Float32Array(pointCount * 6);
  let pointOffset = 0;
  let indexOffset = 0;
  for (let ring = 0; ring < group.ringLengths.length; ring += 1) {
    const length = group.ringLengths[ring];
    const indexCount = group.ringIndexCounts[ring];
    for (let i = 0; i < indexCount; i += 1) {
      indices[indexOffset + i] = group.indices[indexOffset + i] + pointOffset;
    }
    for (let i = 0; i < length; i += 1) {
      const from = (pointOffset + i) * 3;
      const to = (pointOffset + ((i + 1) % length)) * 3;
      const target = (pointOffset + i) * 6;
      segments[target] = positions[from];
      segments[target + 2] = positions[from + 2];
      segments[target + 3] = positions[to];
      segments[target + 5] = positions[to + 2];
    }
    pointOffset += length;
    indexOffset += indexCount;
  }
  return { positions, indices, segments };
}
