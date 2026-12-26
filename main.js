import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import {
  region,
  terrainWidth,
  terrainDepth,
  windVolumeBaseY,
  windVolumeHeight,
  segmentsX,
  segmentsZ,
  elevationZoom,
  satelliteZoom,
  useNaipImagery,
  detailSatelliteZoom,
  detailLonSpan,
  detailLatSpan,
  csbSimplifyStep,
  csbMinPointDistance,
  mesonetStations,
} from "./src/constants.js";
import {
  setTerrainSampler,
  clamp,
  clamp01,
  fract,
  seededNoise,
  tileKey,
  lonLatToTile,
  lonLatToTileFloat,
  loadImageWithTimeout,
  sampleTerrarium,
  elevationToSceneHeight,
  proceduralElevation,
  terrainColor,
  smoothHeights,
  makeLinearCanvasTexture,
  mapProjection,
} from "./src/utils.js";
import { weatherUrl, csbUrl, csbMeshUrl, waterUrl, waterMaskUrl } from "./src/config.js";
import { buildCsbMesh, decodeCsbMesh, expandCsbGroup } from "./src/csb-geometry.js";
import { activeRegion, regions } from "./src/regions.js";

const container = document.getElementById("terrainContainer");
const statusText = document.getElementById("terrainStatus");
const weatherStatusText = document.getElementById("weatherStatus");

let terrainSampler = null;
let satelliteTexture = null;
let vectorWaterMaskTexture = null;
let vectorWaterRoughnessTexture = null;
let waterNormalTexture = null;
let terrainMesh = null;
let detailPatch = null;
let detailPatchKey = "";
let detailPatchLoading = false;
let detailCheckTimer = 0;
let controls = null;
let camera = null;
let renderer = null;
let scene = null;
let skyLight = null;
let sunLight = null;
let fillLight = null;
let skySunPosition = new THREE.Vector3();
let skyDome = null;
let skyDomeMaterial = null;
let pmremGenerator = null;
let envRenderTarget = null;
let envBakeTimer = 0;
let lastBakedSunDir = new THREE.Vector3();
let composer = null;
let bloomPass = null;
const horizonColor = new THREE.Color(0x6da4d8);
const skyZenithColor = new THREE.Color(0x0b2a55);
const sunTintColor = new THREE.Color();
let directionLabels = null;
let stationLayer = null;
let csbLayer = null;
let csbLayerLoading = false;
let cloudLayer = null;
let windLayer = null;
let windAnimationEnabled = false;
let windFlowSystem = null;
let windVolume = null;
let cloudVolumeMaterial = null;
let cloudAnimationStart = performance.now();
let weatherFrameTimes = null;
// The two forecast frames being shown: their file suffixes, and the index of
// the first one among the cycle's prepared frames.
let weatherFramePair = { suffixes: ["f01", "f02"], index: 0 };
// Prepared frames of the loaded cycle, in time order: { suffix, timeMs }.
let weatherFrames = [];
let weatherCycleId = null;
let weatherReloading = false;
let currentWeatherAlpha = 0;
let selectedWeatherTimeMs = null;
let weatherTimeSlider = null;
let weatherTimeLabel = null;
let precipitationLayer = null;
let precipitationSystem = null;
let rainFlowSystem = null;
let rainPreview = null;
let rainLayerRebuildTimer = 0;
// 2 m temperature / humidity of the two shown frames, and which one is drawn
// on the ground: "temperature", "humidity" or null.
let surfaceData = null;
let surfaceMode = "temperature";
let lastFrameTime = performance.now();

// The cloud volume is raymarched into a half-resolution buffer and composited
// back over the scene: a quarter of the pixels to march, and clouds are soft
// enough that the upscale is not noticeable.
const CLOUD_LAYER = 1;
let cloudHalfRes = null;

boot();

async function boot() {
  setupRegionUi();
  setupScene();
  await loadWeatherManifest();
  statusText.textContent = "Loading DEM + satellite + water";

  const demPromise = loadTerrariumSampler(region, elevationZoom).catch((error) => {
    console.warn("DEM tiles failed; using procedural fallback.", error);
    return {
      sample: (lon, lat) => proceduralElevation(lon, lat),
      min: 0,
      max: 55,
      source: "fallback",
    };
  });

  const satellitePromise = (useNaipImagery
    ? loadNaipTexture(region, { width: 3072, height: 1240, statusPrefix: "Loading NAIP imagery" })
    : loadSatelliteTexture(region, satelliteZoom, {
        width: 2048, height: 1380, statusPrefix: "Loading overview satellite",
      })
  ).catch((error) => {
    console.warn("Satellite texture failed; using terrain colors.", error);
    return null;
  });

  const waterPromise = demPromise.then(async (dem) => {
    terrainSampler = dem;
    setTerrainSampler(dem);
    try {
      await loadDetailedWaterMask();
    } catch (error) {
      console.warn("Detailed water mask unavailable.", error);
    }
  });

  const [demResult, satelliteResult] = await Promise.all([demPromise, satellitePromise, waterPromise]);
  terrainSampler = demResult;
  setTerrainSampler(terrainSampler);
  satelliteTexture = satelliteResult;
  statusText.textContent = terrainSampler.source === "fallback"
    ? "Fallback terrain"
    : (satelliteTexture
      ? (useNaipImagery ? "Overview DEM + NAIP imagery" : "Overview DEM + satellite texture")
      : "Real DEM terrain");

  buildTerrain();
  if (!satelliteTexture) addWaterPlane();
  addRegionFrame();
  stationLayer = addMesonetStations();

  const [csbResult, cloudResult, windResult, rainResult, surfaceResult] = await Promise.all([
    // The field mesh is several megabytes: fetched only once it is switched on.
    document.getElementById("toggleCsbLayer")?.checked ? addCsbBoundaryLayer() : null,
    addHrrrCloudPreviewLayer(),
    addHrrrWindPreviewLayer(),
    loadRainPreview(),
    loadSurfaceFields(),
  ]);
  setSurfaceData(surfaceResult);
  csbLayer = csbResult;
  cloudLayer = cloudResult;
  windLayer = windResult;
  rainPreview = rainResult;
  if (windVolume) applyCloudWindProfile(windVolume);
  precipitationLayer = addWeatherParticleLayer();

  addScaleLabels();
  bindControls();
  updateCropLayerVisibility();
  resize();
  animate();
  startWeatherAutoRefresh();
}

async function loadWeatherManifest() {
  if (!weatherStatusText) return;

  try {
    const response = await fetch(weatherUrl("latest.json"), { cache: "no-store" });
    if (!response.ok) throw new Error(`HRRR manifest request failed: ${response.status}`);

    const latest = await response.json();
    const statuses = latest.frame_status ?? [];
    const preparedCount = statuses.filter((status) => status === "prepared").length;
    const plannedCount = statuses.filter((status) => status === "planned").length;
    const cycleLabel = latest.cycle_utc.slice(5, 13).replace("T", " ");
    await loadWeatherFrameTimes(latest);

    if (preparedCount > 0) {
      weatherStatusText.textContent = `HRRR ${cycleLabel} ready (${preparedCount} frames)`;
    } else if (plannedCount > 0) {
      weatherStatusText.textContent = `HRRR ${cycleLabel} planned`;
    } else {
      weatherStatusText.textContent = `HRRR ${cycleLabel} manifest`;
    }
  } catch (error) {
    console.warn("Weather manifest unavailable.", error);
    weatherStatusText.textContent = "HRRR volume pending";
  }
}

async function loadWeatherFrameTimes(latest) {
  if (!latest?.manifest) return;

  try {
    const response = await fetch(weatherUrl(latest.manifest), { cache: "no-store" });
    if (!response.ok) throw new Error(`HRRR frame manifest request failed: ${response.status}`);
    const manifest = await response.json();
    const frames = (manifest.frames ?? [])
      .filter((frame) => frame.status === "prepared" && frame.valid_time_utc)
      .sort((a, b) => a.forecast_hour - b.forecast_hour);
    if (frames.length < 2) return;
    weatherFrames = frames.map((frame) => ({
      suffix: `f${String(frame.forecast_hour).padStart(2, "0")}`,
      timeMs: Date.parse(frame.valid_time_utc),
    }));
    weatherCycleId = manifest.cycle_id ?? latest.cycle_id ?? null;
    const index = currentWeatherFrameIndex();
    weatherFramePair = {
      suffixes: [weatherFrames[index].suffix, weatherFrames[index + 1].suffix],
      index,
    };
    weatherFrameTimes = {
      startMs: weatherFrames[index].timeMs,
      endMs: weatherFrames[index + 1].timeMs,
    };
    // null follows the clock; dragging the time slider pins a time instead.
    selectedWeatherTimeMs = null;
    syncWeatherTimeControl();
    updateWeatherAlpha();
  } catch (error) {
    console.warn("Weather frame times unavailable.", error);
  }
}

// A cycle carries more frames than the two shown at once: the pair around
// the current time is the one to show. Returns the index of its first frame.
function currentWeatherFrameIndex() {
  const now = Date.now();
  let index = 0;
  while (index < weatherFrames.length - 2 && weatherFrames[index + 1].timeMs <= now) {
    index += 1;
  }
  return index;
}

function syncWeatherTimeControl() {
  if (!weatherFrameTimes || !weatherTimeSlider) return;

  const duration = Math.max(1, weatherFrameTimes.endMs - weatherFrameTimes.startMs);
  const timeMs = selectedWeatherTimeMs ?? clamp(Date.now(), weatherFrameTimes.startMs, weatherFrameTimes.endMs);
  const progress = clamp((timeMs - weatherFrameTimes.startMs) / duration, 0, 1);
  weatherTimeSlider.value = Math.round(progress * Number(weatherTimeSlider.max)).toString();
  updateWeatherTimeLabel(timeMs);
}

const weatherTimeFormatter = new Intl.DateTimeFormat(undefined, {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
let weatherTimeLabelMinute = -1;

// Called every frame; the label only shows minutes, so only touch the DOM
// when the minute changes.
function updateWeatherTimeLabel(timeMs = selectedWeatherTimeMs) {
  if (!weatherTimeLabel || !timeMs) return;
  const minute = Math.floor(timeMs / 60000);
  if (minute === weatherTimeLabelMinute) return;
  weatherTimeLabelMinute = minute;
  weatherTimeLabel.textContent = weatherTimeFormatter.format(new Date(timeMs));
}

function setupScene() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  scene.fog = new THREE.FogExp2(0x0a0f18, 0.0018);

  camera = new THREE.PerspectiveCamera(48, 1, 0.1, 4000);
  camera.position.set(0, 150, 210);
  camera.up.set(0, 1, 0);

  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.95;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  // The terrain is static and the sun drifts slowly: redraw the shadow map
  // when the sun has moved a little, not every frame (see updateShadowMap).
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  container.appendChild(renderer.domElement);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.target.set(0, 0, 0);
  controls.maxDistance = 320;
  controls.minDistance = 16;
  controls.maxPolarAngle = Math.PI * 0.47;
  controls.addEventListener("change", clampCameraToTerrain);
  // "change" also fires while damping glides the camera after release.
  controls.addEventListener("change", markInteraction);
  ["pointerdown", "pointermove", "wheel", "keydown", "input", "touchstart"].forEach((type) => {
    window.addEventListener(type, markInteraction, { passive: true });
  });

  addSkyDome();

  pmremGenerator = new THREE.PMREMGenerator(renderer);
  pmremGenerator.compileEquirectangularShader();

  skyLight = new THREE.HemisphereLight(0xa8c8ee, 0x1a1a14, 0.55);
  scene.add(skyLight);

  sunLight = new THREE.DirectionalLight(0xffe4b7, 2.6);
  sunLight.target.position.set(18, 0, -22);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.left = -150;
  sunLight.shadow.camera.right = 150;
  sunLight.shadow.camera.top = 120;
  sunLight.shadow.camera.bottom = -120;
  sunLight.shadow.camera.near = 20;
  sunLight.shadow.camera.far = 340;
  sunLight.shadow.bias = -0.00018;
  sunLight.shadow.normalBias = 0.04;
  sunLight.shadow.radius = 2.2;
  scene.add(sunLight);
  scene.add(sunLight.target);

  fillLight = new THREE.DirectionalLight(0x9fc8ff, 0.28);
  fillLight.position.set(120, 70, -135);
  scene.add(fillLight);

  scene.add(new THREE.AmbientLight(0x6b7a85, 0.18));
  updateAtmosphere(0);
  refreshEnvironment(true);
  setupComposer();

  window.addEventListener("resize", resize);
  directionLabels = {
    north: document.querySelector(".map-direction.north"),
    south: document.querySelector(".map-direction.south"),
    east: document.querySelector(".map-direction.east"),
    west: document.querySelector(".map-direction.west"),
  };
}

function clampCameraToTerrain() {
  if (!controls || !camera) return;
  const halfW = terrainWidth * 0.55;
  const halfD = terrainDepth * 0.55;
  controls.target.x = clamp(controls.target.x, -halfW, halfW);
  controls.target.z = clamp(controls.target.z, -halfD, halfD);
  controls.target.y = clamp(controls.target.y, 0, 24);
  if (camera.position.y < 2) camera.position.y = 2;
}

function setupComposer() {
  const { clientWidth, clientHeight } = container;
  const width = Math.max(clientWidth, 1);
  const height = Math.max(clientHeight, 1);

  composer = new EffectComposer(renderer);
  composer.setPixelRatio(renderer.getPixelRatio());
  composer.setSize(width, height);

  const renderPass = new RenderPass(scene, camera);
  composer.addPass(renderPass);

  bloomPass = new UnrealBloomPass(
    new THREE.Vector2(width, height),
    0.18,
    0.55,
    0.92,
  );
  composer.addPass(bloomPass);

  const smaaPass = new SMAAPass(width * renderer.getPixelRatio(), height * renderer.getPixelRatio());
  composer.addPass(smaaPass);

  composer.addPass(new OutputPass());
}

function addSkyDome() {
  const radius = 1600;
  const geometry = new THREE.SphereGeometry(radius, 64, 48);
  skyDomeMaterial = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
    uniforms: {
      zenithColor: { value: skyZenithColor.clone() },
      horizonColor: { value: horizonColor.clone() },
      sunDirection: { value: new THREE.Vector3(0, 1, 0) },
      sunColor: { value: new THREE.Color(0xffd9a8) },
    },
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 zenithColor;
      uniform vec3 horizonColor;
      uniform vec3 sunDirection;
      uniform vec3 sunColor;
      varying vec3 vWorldPos;

      void main() {
        vec3 dir = normalize(vWorldPos);
        float upper = smoothstep(-0.18, 0.45, dir.y);
        float gradient = pow(clamp(dir.y, 0.0, 1.0), 0.55);
        vec3 skyCol = mix(horizonColor, zenithColor, gradient);
        vec3 col = mix(vec3(0.0), skyCol, upper);
        float sunDot = max(dot(dir, normalize(sunDirection)), 0.0);
        col += sunColor * pow(sunDot, 320.0) * 0.22 * upper;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  skyDome = new THREE.Mesh(geometry, skyDomeMaterial);
  skyDome.renderOrder = -10;
  skyDome.frustumCulled = false;
  scene.add(skyDome);
}

const lastShadowSunDir = new THREE.Vector3();
let shadowRefreshTimer = 0;
// cos(0.1 degrees): shadows shift by far less than a pixel in between.
const SHADOW_SUN_COS = 0.9999985;

function updateShadowMap(delta) {
  shadowRefreshTimer += delta;
  // The periodic refresh picks up objects added after start-up (terrain,
  // stations) without every caller having to remember to ask for one.
  if (shadowRefreshTimer < 2 && lastShadowSunDir.dot(skySunPosition) > SHADOW_SUN_COS) return;
  shadowRefreshTimer = 0;
  lastShadowSunDir.copy(skySunPosition);
  renderer.shadowMap.needsUpdate = true;
}

function refreshEnvironment(force = false) {
  if (!pmremGenerator || !skyDome || !scene) return;
  if (!force && lastBakedSunDir.dot(skySunPosition) > 0.997) return;

  const previousTarget = envRenderTarget;
  // The screen-space cloud quad must not be baked into the environment map.
  const cloudQuad = cloudHalfRes?.quad;
  const cloudQuadVisible = cloudQuad?.visible ?? false;
  if (cloudQuad) cloudQuad.visible = false;
  envRenderTarget = pmremGenerator.fromScene(scene, 0.04);
  if (cloudQuad) cloudQuad.visible = cloudQuadVisible;
  scene.environment = envRenderTarget.texture;
  lastBakedSunDir.copy(skySunPosition);
  if (previousTarget) previousTarget.dispose();
}

function updateAtmosphere(timeSeconds) {
  if (!sunLight || !skyLight || !fillLight) return;

  const pulse = Math.sin(timeSeconds * 0.035);
  const elevation = 28 + pulse * 7;
  const azimuth = 126 + Math.sin(timeSeconds * 0.021) * 12;
  const phi = THREE.MathUtils.degToRad(90 - elevation);
  const theta = THREE.MathUtils.degToRad(azimuth);
  skySunPosition.setFromSphericalCoords(1, phi, theta).normalize();

  sunLight.position.copy(skySunPosition).multiplyScalar(190);
  sunLight.intensity = 2.6 + Math.max(0, pulse) * 0.9;
  skyLight.intensity = 0.62 + (1 - Math.max(0, pulse)) * 0.22;
  fillLight.intensity = 0.32 + (1 - Math.max(0, pulse)) * 0.14;

  const sunHeight = Math.max(0, skySunPosition.y);
  const warmth = 1 - sunHeight;
  sunTintColor.setRGB(
    1.0,
    0.86 + sunHeight * 0.12,
    0.7 + sunHeight * 0.22,
  );
  sunLight.color.copy(sunTintColor);

  const horizonElevationMix = clamp01(sunHeight * 1.4);
  horizonColor.setRGB(
    0.32 + horizonElevationMix * 0.18 + warmth * 0.18,
    0.50 + horizonElevationMix * 0.16 + warmth * 0.06,
    0.74 + horizonElevationMix * 0.10 - warmth * 0.08,
  );
  skyZenithColor.setRGB(
    0.03 + horizonElevationMix * 0.04,
    0.10 + horizonElevationMix * 0.06,
    0.28 + horizonElevationMix * 0.10,
  );

  if (skyDomeMaterial) {
    skyDomeMaterial.uniforms.horizonColor.value.copy(horizonColor);
    skyDomeMaterial.uniforms.zenithColor.value.copy(skyZenithColor);
    skyDomeMaterial.uniforms.sunDirection.value.copy(skySunPosition);
    skyDomeMaterial.uniforms.sunColor.value.copy(sunTintColor);
  }

  if (cloudVolumeMaterial?.uniforms?.lightDir) {
    cloudVolumeMaterial.uniforms.lightDir.value.copy(skySunPosition);
  }
  if (cloudVolumeMaterial?.uniforms?.skyColor) {
    cloudVolumeMaterial.uniforms.skyColor.value.copy(horizonColor);
  }
  if (cloudVolumeMaterial?.uniforms?.sunColor) {
    cloudVolumeMaterial.uniforms.sunColor.value.copy(sunTintColor);
  }
}

function buildTerrain() {
  const columns = segmentsX + 1;
  const rows = segmentsZ + 1;
  const geometry = new THREE.PlaneGeometry(
    terrainWidth,
    terrainDepth,
    segmentsX,
    segmentsZ,
  );
  geometry.rotateX(-Math.PI / 2);

  const positions = geometry.attributes.position;
  const uvs = geometry.attributes.uv;
  const heightValues = new Array(positions.count);
  const colors = [];

  for (let i = 0; i < positions.count; i += 1) {
    const x = positions.getX(i);
    const z = positions.getZ(i);
    const { lon, lat } = mapProjection.toGeo(x, z);
    const meters = terrainSampler.sample(lon, lat);
    heightValues[i] = elevationToSceneHeight(meters);
  }

  smoothHeights(heightValues, columns, rows, 5);

  for (let i = 0; i < positions.count; i += 1) {
    const x = positions.getX(i);
    const z = positions.getZ(i);
    const { lon, lat, u, v } = mapProjection.toGeo(x, z);
    const meters = terrainSampler.sample(lon, lat);
    positions.setY(i, heightValues[i]);
    uvs.setXY(i, u, v);

    const color = terrainColor(u, v, meters);
    colors.push(color.r, color.g, color.b);
  }

  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  uvs.needsUpdate = true;
  geometry.computeVertexNormals();

  if (!waterNormalTexture) waterNormalTexture = buildWaterNormalTexture();
  const material = satelliteTexture
    ? new THREE.MeshPhysicalMaterial({
        map: satelliteTexture,
        roughnessMap: vectorWaterRoughnessTexture ?? null,
        roughness: 0.92,
        metalness: 0,
        envMapIntensity: 0.42,
        clearcoatMap: vectorWaterMaskTexture ?? null,
        clearcoat: 0.72,
        clearcoatRoughnessMap: vectorWaterRoughnessTexture ?? null,
        clearcoatRoughness: 0.34,
        clearcoatNormalMap: waterNormalTexture,
        clearcoatNormalScale: new THREE.Vector2(0.28, 0.28),
        specularIntensityMap: vectorWaterMaskTexture ?? null,
        specularIntensity: 0.55,
        specularColor: 0xc8d8e6,
        color: 0xffffff,
      })
    : new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.84,
        metalness: 0,
        envMapIntensity: 0.5,
        color: 0xffffff,
      });

  if (vectorWaterMaskTexture) surfaceUniforms.surfaceSeaMask.value = vectorWaterMaskTexture;
  applySurfaceTint(material);
  terrainMesh = new THREE.Mesh(geometry, material);
  terrainMesh.receiveShadow = true;
  scene.add(terrainMesh);
}

function buildWaterNormalTexture() {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  const imageData = ctx.createImageData(size, size);
  const data = imageData.data;

  const height = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let h = 0;
      h += Math.sin(x * 0.18 + Math.cos(y * 0.07) * 1.3) * 0.5;
      h += Math.cos(y * 0.24 + Math.sin(x * 0.11) * 1.7) * 0.35;
      h += Math.sin((x + y) * 0.07) * 0.15;
      h += (Math.random() - 0.5) * 0.06;
      height[y * size + x] = h;
    }
  }

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const dx = height[y * size + xp] - height[y * size + xm];
      const dy = height[yp * size + x] - height[ym * size + x];
      const nx = -dx;
      const ny = -dy;
      const nz = 2.0;
      const len = Math.hypot(nx, ny, nz);
      const idx = (y * size + x) * 4;
      data[idx + 0] = Math.round((nx / len * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((ny / len * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((nz / len * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(imageData, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(80, 28);
  texture.colorSpace = THREE.NoColorSpace;
  texture.anisotropy = renderer ? renderer.capabilities.getMaxAnisotropy() : 1;
  return texture;
}


async function loadTerrariumSampler(bounds, z) {
  const minTile = lonLatToTile(bounds.west, bounds.north, z);
  const maxTile = lonLatToTile(bounds.east, bounds.south, z);
  const tiles = new Map();
  const tasks = [];

  for (let x = minTile.x; x <= maxTile.x; x += 1) {
    for (let y = minTile.y; y <= maxTile.y; y += 1) {
      tasks.push(
        loadTerrariumTile(z, x, y).then((tile) => {
          tiles.set(tileKey(x, y), tile);
        }),
      );
    }
  }

  await Promise.all(tasks);

  const samples = [];
  for (let i = 0; i <= 48; i += 1) {
    for (let j = 0; j <= 32; j += 1) {
      const lon = bounds.west + (bounds.east - bounds.west) * (i / 48);
      const lat = bounds.south + (bounds.north - bounds.south) * (j / 32);
      samples.push(sampleTerrarium(tiles, z, lon, lat));
    }
  }

  const min = Math.min(...samples);
  const max = Math.max(...samples);

  return {
    min,
    max,
    source: "aws-terrarium",
    sample: (lon, lat) => sampleTerrarium(tiles, z, lon, lat),
  };
}

async function loadTerrariumTile(z, x, y) {
  const image = await loadImageWithTimeout(
    `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`,
    12000,
  );

  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(image, 0, 0);
  const imageData = context.getImageData(0, 0, image.width, image.height);

  return {
    x,
    y,
    width: image.width,
    height: image.height,
    data: imageData.data,
  };
}

async function loadSatelliteTexture(bounds, z, options = {}) {
  const minTile = lonLatToTile(bounds.west, bounds.north, z);
  const maxTile = lonLatToTile(bounds.east, bounds.south, z);
  const canvas = document.createElement("canvas");
  canvas.width = options.width ?? 2048;
  canvas.height = options.height ?? 1380;
  const context = canvas.getContext("2d");

  context.fillStyle = "#263522";
  context.fillRect(0, 0, canvas.width, canvas.height);

  const west = lonLatToTileFloat(bounds.west, bounds.north, z).x;
  const east = lonLatToTileFloat(bounds.east, bounds.south, z).x;
  const north = lonLatToTileFloat(bounds.west, bounds.north, z).y;
  const south = lonLatToTileFloat(bounds.east, bounds.south, z).y;

  const tasks = [];
  let loaded = 0;
  const totalTiles = (maxTile.x - minTile.x + 1) * (maxTile.y - minTile.y + 1);

  for (let x = minTile.x; x <= maxTile.x; x += 1) {
    for (let y = minTile.y; y <= maxTile.y; y += 1) {
      tasks.push(
        loadSatelliteTile(z, x, y).then((image) => {
          const dx = ((x - west) / (east - west)) * canvas.width;
          const dy = ((y - north) / (south - north)) * canvas.height;
          const dw = (1 / (east - west)) * canvas.width;
          const dh = (1 / (south - north)) * canvas.height;
          context.drawImage(image, dx, dy, dw, dh);
          loaded += 1;
          const prefix = options.statusPrefix ?? "Loading satellite";
          statusText.textContent = `${prefix} ${loaded}/${totalTiles}`;
        }),
      );
    }
  }

  await Promise.all(tasks);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  return texture;
}

async function loadNaipTexture(bounds, options = {}) {
  const width = options.width ?? 3072;
  const height = options.height ?? 1240;
  const params = new URLSearchParams({
    bbox: `${bounds.west},${bounds.south},${bounds.east},${bounds.north}`,
    bboxSR: "4326",
    imageSR: "4326",
    size: `${width},${height}`,
    format: "jpgpng",
    f: "image",
  });

  statusText.textContent = options.statusPrefix ?? "Loading NAIP imagery";

  try {
    const image = await loadImageWithTimeout(
      `https://tnmaccess.nationalmap.gov/arcgis/rest/services/Orthoimagery/USGSNAIPImagery/ImageServer/exportImage?${params.toString()}`,
      22000,
    );
    return imageToTexture(image);
  } catch (error) {
    console.warn("USGS NAIP imagery failed; falling back to Esri World Imagery.", error);
    return loadSatelliteTexture(bounds, satelliteZoom, {
      width: 2048,
      height: 1380,
      statusPrefix: "Loading fallback satellite",
    });
  }
}

function imageToTexture(image) {
  const texture = new THREE.Texture(image);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  return texture;
}

async function loadSatelliteTile(z, x, y) {
  return loadImageWithTimeout(
    `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
    12000,
  );
}

function addWaterPlane() {
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(terrainWidth, terrainDepth, 1, 1).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({
      color: 0x2f7f8d,
      transparent: true,
      opacity: 0.24,
      roughness: 0.28,
      metalness: 0.02,
    }),
  );
  water.position.y = 0.35;
  scene.add(water);
}

// `?waterMask=rebuild` ignores the prebuilt mask, regenerates it from the
// water GeoJSON + DEM, and leaves it in the page for
// scripts/build-water-mask.sh to save.
const rebuildWaterMask = new URLSearchParams(window.location.search).get("waterMask") === "rebuild";

async function loadDetailedWaterMask() {
  if (!rebuildWaterMask) {
    try {
      const image = await loadImageWithTimeout(waterMaskUrl(), 20000);
      const texture = new THREE.Texture(image);
      texture.colorSpace = THREE.NoColorSpace;
      texture.wrapS = THREE.ClampToEdgeWrapping;
      texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.minFilter = THREE.LinearFilter;
      texture.magFilter = THREE.LinearFilter;
      texture.needsUpdate = true;
      vectorWaterMaskTexture = texture;
      vectorWaterRoughnessTexture = texture;
      return;
    } catch (error) {
      console.warn("Prebuilt water mask unavailable; building it from GeoJSON.", error);
    }
  }

  try {
    const response = await fetch(waterUrl());
    if (!response.ok) throw new Error(`USA Detailed Water Bodies request failed: ${response.status}`);
    const geojson = await response.json();
    const canvas = createDetailedWaterMaskCanvas(geojson);
    const texture = makeLinearCanvasTexture(canvas);
    vectorWaterMaskTexture = texture;
    vectorWaterRoughnessTexture = texture;

    // Never export a mask made from the procedural fallback terrain.
    if (rebuildWaterMask && terrainSampler?.source !== "fallback") {
      const holder = document.createElement("script");
      holder.type = "application/json";
      holder.id = "waterMaskExport";
      holder.textContent = canvas.toDataURL("image/png");
      document.body.appendChild(holder);
    }
  } catch (error) {
    console.warn("USA Detailed Water Bodies mask unavailable.", error);
  }
}

function enqueueConnected(row, column, columns, rows, cells, connected, queue) {
  if (row < 0 || row >= rows || column < 0 || column >= columns) return;
  const index = row * columns + column;
  if (!cells[index] || connected[index]) return;
  connected[index] = 1;
  queue.push(index);
}

function isSwampFeature(feature) {
  const ftype = feature?.properties?.FTYPE ?? "";
  return ftype.includes("Swamp") || ftype.includes("Marsh");
}

// One opaque image carries both masks: red = water mask, green = roughness.
// (clearcoatMap reads red, the roughness maps read green, and
// specularIntensityMap reads alpha, which is 255 everywhere.)
function createDetailedWaterMaskCanvas(geojson) {
  const width = 2048;
  const height = Math.round(width * ((region.north - region.south) / (region.east - region.west)));
  const inlandSmoothCanvas = document.createElement("canvas");
  const inlandRoughCanvas = document.createElement("canvas");
  const alphaCanvas = document.createElement("canvas");
  const coastalCanvas = document.createElement("canvas");
  const roughnessCanvas = document.createElement("canvas");
  [inlandSmoothCanvas, inlandRoughCanvas, alphaCanvas, coastalCanvas, roughnessCanvas]
    .forEach((canvas) => { canvas.width = width; canvas.height = height; });

  const inlandSmoothContext = inlandSmoothCanvas.getContext("2d");
  inlandSmoothContext.fillStyle = "black";
  inlandSmoothContext.fillRect(0, 0, width, height);
  inlandSmoothContext.fillStyle = "white";

  const inlandRoughContext = inlandRoughCanvas.getContext("2d");
  inlandRoughContext.fillStyle = "black";
  inlandRoughContext.fillRect(0, 0, width, height);
  inlandRoughContext.fillStyle = "white";

  (geojson.features ?? []).forEach((feature) => {
    const target = isSwampFeature(feature) ? inlandRoughContext : inlandSmoothContext;
    drawWaterMaskFeature(target, feature, width, height);
  });

  const coastalContext = coastalCanvas.getContext("2d");
  coastalContext.fillStyle = "black";
  coastalContext.fillRect(0, 0, width, height);
  coastalContext.fillStyle = "white";
  drawConnectedCoastalWaterMask(coastalContext, width, height);

  const alphaContext = alphaCanvas.getContext("2d");
  alphaContext.fillStyle = "black";
  alphaContext.fillRect(0, 0, width, height);
  alphaContext.drawImage(inlandSmoothCanvas, 0, 0);
  alphaContext.drawImage(inlandRoughCanvas, 0, 0);
  alphaContext.drawImage(coastalCanvas, 0, 0);

  alphaContext.save();
  alphaContext.globalCompositeOperation = "lighter";
  alphaContext.filter = "blur(1px)";
  alphaContext.drawImage(alphaCanvas, 0, 0);
  alphaContext.restore();

  buildWaterMaterialMasks({
    inlandSmoothCanvas,
    inlandRoughCanvas,
    coastalCanvas,
    alphaCanvas,
    roughnessCanvas,
  });

  return roughnessCanvas;
}

function buildWaterMaterialMasks({
  inlandSmoothCanvas,
  inlandRoughCanvas,
  coastalCanvas,
  alphaCanvas,
  roughnessCanvas,
}) {
  const width = alphaCanvas.width;
  const height = alphaCanvas.height;
  const opts = { willReadFrequently: true };
  const smoothData = inlandSmoothCanvas.getContext("2d", opts).getImageData(0, 0, width, height).data;
  const roughData = inlandRoughCanvas.getContext("2d", opts).getImageData(0, 0, width, height).data;
  const coastalData = coastalCanvas.getContext("2d", opts).getImageData(0, 0, width, height).data;
  const waterData = alphaCanvas.getContext("2d", opts).getImageData(0, 0, width, height).data;
  const roughnessContext = roughnessCanvas.getContext("2d");
  const roughnessImage = roughnessContext.createImageData(width, height);

  for (let i = 0; i < waterData.length; i += 4) {
    const smoothInland = smoothData[i] / 255;
    const roughInland = roughData[i] / 255;
    const coastal = coastalData[i] / 255;
    const materialWater = clamp(coastal * 0.78 + smoothInland * 0.78 + roughInland * 0.55, 0, 1);
    const roughness = Math.round(THREE.MathUtils.lerp(236, 58, materialWater));

    roughnessImage.data[i] = waterData[i];
    roughnessImage.data[i + 1] = roughness;
    roughnessImage.data[i + 2] = 0;
    roughnessImage.data[i + 3] = 255;
  }

  roughnessContext.putImageData(roughnessImage, 0, 0);
}

function drawWaterMaskFeature(context, feature, width, height) {
  const geometry = feature.geometry;
  if (!geometry) return;
  const polygons =
    geometry.type === "Polygon"
      ? [geometry.coordinates]
      : geometry.type === "MultiPolygon"
        ? geometry.coordinates
        : [];

  polygons.forEach((polygon) => {
    if (!Array.isArray(polygon) || polygon.length === 0) return;
    context.beginPath();
    polygon.forEach((ring) => {
      ring.forEach(([lon, lat], index) => {
        const { x, y } = lonLatToMaskPixel(lon, lat, width, height);
        if (index === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      });
      context.closePath();
    });
    context.fill("evenodd");
  });
}

function drawConnectedCoastalWaterMask(context, width, height) {
  if (!terrainSampler) return;

  const columns = 640;
  const rows = 320;
  const cells = new Uint8Array(columns * rows);
  const connected = new Uint8Array(columns * rows);
  const queue = [];

  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const lon = region.west + (region.east - region.west) * ((column + 0.5) / columns);
      const lat = region.south + (region.north - region.south) * ((row + 0.5) / rows);
      const elevation = terrainSampler.sample(lon, lat);
      const coastalBand = lat < region.south + 0.22;
      const bayBand = lon < -87.62 && lon > -88.38 && lat < 30.78;
      const threshold = coastalBand ? 2.8 : bayBand ? 1.7 : 0.55;
      if (elevation <= threshold) cells[row * columns + column] = 1;
    }
  }

  for (let column = 0; column < columns; column += 1) {
    enqueueConnected(0, column, columns, rows, cells, connected, queue);
  }

  while (queue.length > 0) {
    const index = queue.shift();
    const row = Math.floor(index / columns);
    const column = index - row * columns;
    enqueueConnected(row - 1, column, columns, rows, cells, connected, queue);
    enqueueConnected(row + 1, column, columns, rows, cells, connected, queue);
    enqueueConnected(row, column - 1, columns, rows, cells, connected, queue);
    enqueueConnected(row, column + 1, columns, rows, cells, connected, queue);
  }

  context.fillStyle = "white";
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      if (!connected[row * columns + column]) continue;
      const lon0 = region.west + (region.east - region.west) * (column / columns);
      const lon1 = region.west + (region.east - region.west) * ((column + 1) / columns);
      const lat0 = region.south + (region.north - region.south) * (row / rows);
      const lat1 = region.south + (region.north - region.south) * ((row + 1) / rows);
      const p0 = lonLatToMaskPixel(lon0, lat1, width, height);
      const p1 = lonLatToMaskPixel(lon1, lat0, width, height);
      context.fillRect(p0.x, p0.y, Math.max(1, p1.x - p0.x), Math.max(1, p1.y - p0.y));
    }
  }
}

function lonLatToMaskPixel(lon, lat, width, height) {
  return {
    x: ((lon - region.west) / (region.east - region.west)) * width,
    y: (1 - (lat - region.south) / (region.north - region.south)) * height,
  };
}

function addRegionFrame() {
  const points = [
    new THREE.Vector3(-terrainWidth / 2, 2.5, -terrainDepth / 2),
    new THREE.Vector3(terrainWidth / 2, 2.5, -terrainDepth / 2),
    new THREE.Vector3(terrainWidth / 2, 2.5, terrainDepth / 2),
    new THREE.Vector3(-terrainWidth / 2, 2.5, terrainDepth / 2),
    new THREE.Vector3(-terrainWidth / 2, 2.5, -terrainDepth / 2),
  ];
  scene.add(
    new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(points),
      new THREE.LineBasicMaterial({ color: 0x8fd3ff }),
    ),
  );
}

// Stations are drawn in three calls however many there are: instanced
// markers, instanced masts, and every name label from one atlas texture.
function addMesonetStations() {
  const group = new THREE.Group();
  const placed = mesonetStations.map((station) => ({
    station,
    p: mapProjection.toWorld(station.lon, station.lat),
  }));
  const matrix = new THREE.Matrix4();

  const addInstances = (items, geometry, color, yOffset) => {
    if (items.length === 0) return;
    const mesh = new THREE.InstancedMesh(
      geometry,
      new THREE.MeshStandardMaterial({ color }),
      items.length,
    );
    items.forEach(({ p }, index) => {
      mesh.setMatrixAt(index, matrix.makeTranslation(p.x, p.y + yOffset, p.z));
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.castShadow = true;
    group.add(mesh);
  };

  addInstances(
    placed.filter(({ station }) => station.status === "archive"),
    new THREE.ConeGeometry(1.15, 2.6, 3),
    0xff4d3d,
    1.5,
  );
  addInstances(
    placed.filter(({ station }) => station.status !== "archive"),
    new THREE.SphereGeometry(1.05, 18, 12),
    0x2f86ff,
    1.5,
  );
  addInstances(placed, new THREE.CylinderGeometry(0.12, 0.18, 5.5, 10), 0xf4d35e, 3.1);

  if (placed.length > 0) group.add(createStationLabels(placed));

  scene.add(group);
  return group;
}

// Field mesh data: the prebuilt binary when the region has one, otherwise
// computed here from the GeoJSON with the very same code that prebuilds it.
async function loadCsbMesh() {
  try {
    const response = await fetch(csbMeshUrl());
    if (!response.ok) throw new Error(`CSB mesh request failed: ${response.status}`);
    return decodeCsbMesh(await response.arrayBuffer());
  } catch (error) {
    console.warn("Prebuilt CSB mesh unavailable; building it from GeoJSON.", error);
  }

  const response = await fetch(csbUrl());
  if (!response.ok) throw new Error(`CSB GeoJSON request failed: ${response.status}`);
  const geojson = await response.json();
  return buildCsbMesh(
    geojson.features ?? [],
    {
      bounds: region,
      terrainWidth,
      terrainDepth,
      simplifyStep: csbSimplifyStep,
      minPointDistance: csbMinPointDistance,
      // Fields outside the region's crop categories are never shown.
      includeCrop: (cropName) => cropCategory(cropName) !== "other",
    },
    THREE,
  );
}

async function addCsbBoundaryLayer() {
  const layer = new THREE.Group();
  layer.name = "USDA CSB field boundaries";

  try {
    const mesh = await loadCsbMesh();
    // A mesh prebuilt for another terrain size only needs a linear rescale.
    const scaleX = terrainWidth / mesh.terrain.width;
    const scaleZ = terrainDepth / mesh.terrain.depth;

    // Crops that share a legend category share its colours too, so each
    // category is drawn as one fill mesh and one outline mesh.
    const merged = new Map();
    mesh.groups.forEach((group) => {
      const cropName = group.crop;
      const category = cropCategory(cropName);
      const fill = cropFillColor(cropName);
      const line = cropBoundaryColor(cropName);
      const key = `${category}|${fill}|${line}`;
      if (!merged.has(key)) merged.set(key, { category, fill, line, parts: [] });
      merged.get(key).parts.push(expandCsbGroup(group, scaleX, scaleZ));
    });

    merged.forEach(({ category, fill, line, parts }) => {
      const total = (field) => parts.reduce((sum, part) => sum + part[field].length, 0);
      const positions = new Float32Array(total("positions"));
      const indices = new Uint32Array(total("indices"));
      const segments = new Float32Array(total("segments"));
      let positionOffset = 0;
      let indexOffset = 0;
      let segmentOffset = 0;
      parts.forEach((part) => {
        const vertexOffset = positionOffset / 3;
        positions.set(part.positions, positionOffset);
        for (let i = 0; i < part.indices.length; i += 1) {
          indices[indexOffset + i] = part.indices[i] + vertexOffset;
        }
        segments.set(part.segments, segmentOffset);
        positionOffset += part.positions.length;
        indexOffset += part.indices.length;
        segmentOffset += part.segments.length;
      });

      const cropGroup = new THREE.Group();
      cropGroup.name = `CSB ${category}`;
      cropGroup.userData.cropCategory = category;

      if (indices.length > 0) {
        const fillGeometry = new THREE.BufferGeometry();
        fillGeometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        fillGeometry.setIndex(new THREE.BufferAttribute(indices, 1));
        cropGroup.add(
          new THREE.Mesh(
            fillGeometry,
            new THREE.MeshBasicMaterial({
              color: fill,
              transparent: true,
              opacity: 0.36,
              side: THREE.DoubleSide,
              depthWrite: false,
              polygonOffset: true,
              polygonOffsetFactor: -2,
              polygonOffsetUnits: -2,
            }),
          ),
        );
      }

      if (segments.length > 0) {
        const lineGeometry = new THREE.BufferGeometry();
        lineGeometry.setAttribute("position", new THREE.BufferAttribute(segments, 3));
        cropGroup.add(
          new THREE.LineSegments(
            lineGeometry,
            new THREE.LineBasicMaterial({
              color: line,
              transparent: true,
              opacity: 1,
              depthTest: false,
            }),
          ),
        );
      }

      cropGroup.position.y = 0.38;
      layer.add(cropGroup);
    });

    if (mesh.groups.length === 0) layer.userData.empty = true;
  } catch (error) {
    console.warn("CSB boundary layer failed.", error);
    layer.userData.error = error.message;
  }

  scene.add(layer);
  return layer;
}

function regionCropCategory(cropName) {
  const name = cropName.toLowerCase();
  return activeRegion.cropCategories.find((category) =>
    category.match.some((keyword) => name.includes(keyword)),
  );
}

function cropBoundaryColor(cropName) {
  const regionCategory = regionCropCategory(cropName);
  if (regionCategory) return regionCategory.line;
  if (cropName.includes("Cotton")) return 0xf4fbff;
  if (cropName.includes("Peanuts")) return 0xffc14a;
  if (cropName.includes("Soybeans")) return 0x2ee06a;
  if (cropName.includes("Corn")) return 0xffe04f;
  if (cropName.includes("Sorghum")) return 0xff9f43;
  if (cropName.includes("Hay") || cropName.includes("Pasture") || cropName.includes("Grassland")) return 0xd4ff62;
  if (cropName.includes("Forest")) return 0x43d169;
  if (cropName.includes("Wetlands")) return 0x58e3cc;
  if (cropName.includes("Water")) return 0x61b8ff;
  if (cropName.includes("Developed")) return 0xff6868;
  return 0xffffb8;
}

function cropFillColor(cropName) {
  const regionCategory = regionCropCategory(cropName);
  if (regionCategory) return regionCategory.fill;
  if (cropName.includes("Cotton")) return 0xbfddea;
  if (cropName.includes("Peanuts")) return 0xc6882f;
  if (cropName.includes("Soybeans")) return 0x278a45;
  if (cropName.includes("Corn")) return 0xc9a62f;
  if (cropName.includes("Sorghum")) return 0xb06b2e;
  if (cropName.includes("Hay") || cropName.includes("Pasture") || cropName.includes("Grassland")) return 0x89a83e;
  if (cropName.includes("Forest")) return 0x245d34;
  if (cropName.includes("Wetlands")) return 0x367d74;
  if (cropName.includes("Water")) return 0x2e6f9e;
  if (cropName.includes("Developed")) return 0xa04747;
  return 0xb6b16a;
}

function cropCategory(cropName) {
  return regionCropCategory(cropName)?.id ?? "other";
}

const STATION_LABEL_WIDTH = 384;
const STATION_LABEL_HEIGHT = 96;

// All station names share one atlas (one row each) and one instanced,
// camera-facing quad, so the labels cost a single draw call.
function createStationLabels(placed) {
  const count = placed.length;
  const canvas = document.createElement("canvas");
  canvas.width = STATION_LABEL_WIDTH;
  canvas.height = STATION_LABEL_HEIGHT * count;
  const context = canvas.getContext("2d");
  context.font = "700 32px Inter, Arial, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.lineWidth = 8;
  context.strokeStyle = "rgba(0, 0, 0, 0.82)";
  placed.forEach(({ station }, row) => {
    const y = STATION_LABEL_HEIGHT * (row + 0.5);
    context.fillStyle = station.status === "archive" ? "#ffded8" : "#e7f2ff";
    context.strokeText(station.name, canvas.width / 2, y);
    context.fillText(station.name, canvas.width / 2, y);
  });

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;

  const centers = placed.map(({ p }) => new THREE.Vector3(p.x, p.y + 7.1, p.z));
  const order = centers.map((_, index) => index);
  const centerAttribute = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3);
  const rowAttribute = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
  const writeOrder = () => {
    order.forEach((station, slot) => {
      centerAttribute.setXYZ(slot, centers[station].x, centers[station].y, centers[station].z);
      // The canvas is flipped on upload, so row 0 is the top of the atlas.
      rowAttribute.setX(slot, count - 1 - station);
    });
    centerAttribute.needsUpdate = true;
    rowAttribute.needsUpdate = true;
  };
  writeOrder();

  const quad = new THREE.PlaneGeometry(1, 1);
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(quad.index);
  geometry.setAttribute("position", quad.getAttribute("position"));
  geometry.setAttribute("uv", quad.getAttribute("uv"));
  geometry.setAttribute("labelCenter", centerAttribute);
  geometry.setAttribute("labelRow", rowAttribute);
  geometry.instanceCount = count;

  const material = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        map: { value: null },
        labelScale: { value: new THREE.Vector2(18, 4.5) },
        labelRows: { value: count },
      },
    ]),
    vertexShader: `
      attribute vec3 labelCenter;
      attribute float labelRow;
      uniform vec2 labelScale;
      uniform float labelRows;
      varying vec2 vLabelUv;
      #include <common>
      #include <fog_pars_vertex>
      void main() {
        vLabelUv = vec2(uv.x, (labelRow + uv.y) / labelRows);
        vec4 mvPosition = modelViewMatrix * vec4(labelCenter, 1.0);
        mvPosition.xy += position.xy * labelScale;
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }
    `,
    fragmentShader: `
      uniform sampler2D map;
      varying vec2 vLabelUv;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        gl_FragColor = texture2D(map, vLabelUv);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }
    `,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    fog: true,
  });
  material.uniforms.map.value = texture;

  const labels = new THREE.Mesh(geometry, material);
  labels.frustumCulled = false;
  // After the field layers (also drawn without depth test), before the clouds.
  labels.renderOrder = 1;

  // Overlapping labels blend correctly only when drawn far to near.
  const view = new THREE.Vector3();
  const depths = new Float32Array(count);
  labels.onBeforeRender = (_renderer, _scene, camera) => {
    centers.forEach((center, index) => {
      depths[index] = view.copy(center).applyMatrix4(camera.matrixWorldInverse).z;
    });
    let sorted = true;
    for (let slot = 1; slot < count && sorted; slot += 1) {
      sorted = depths[order[slot - 1]] <= depths[order[slot]];
    }
    if (sorted) return;
    order.sort((a, b) => depths[a] - depths[b]);
    writeOrder();
  };
  return labels;
}

async function addHrrrCloudPreviewLayer() {
  const group = new THREE.Group();
  group.name = "HRRR cloud preview";

  try {
    showVolumeCloud(group, await loadCloudVolume());
  } catch (volumeError) {
    console.warn("HRRR volume cloud unavailable; using cloud deck preview.", volumeError);
    await addCloudDeckPreview(group);
  }

  return group;
}

function showVolumeCloud(group, volume) {
  addVolumeCloud(group, volume);
  scene.add(group);
  if (weatherStatusText) {
    const { x, y, z } = volume.meta.shape;
    weatherStatusText.textContent = `${weatherStatusText.textContent} · volume ${x}x${y}x${z}`;
  }
}

async function addCloudDeckPreview(group) {
  try {
    const response = await fetch(weatherUrl("cloud-preview.json"), { cache: "no-store" });
    if (!response.ok) throw new Error(`HRRR cloud preview request failed: ${response.status}`);
    const preview = await response.json();
    const puffs = preview.puffs ?? [];

    addCloudDecks(group, puffs);

    scene.add(group);
    if (weatherStatusText && puffs.length > 0) {
      weatherStatusText.textContent = `${weatherStatusText.textContent} · ${puffs.length} puffs`;
    }
  } catch (error) {
    console.warn("HRRR cloud preview unavailable; using placeholder clouds.", error);
    addPlaceholderClouds(group);
    scene.add(group);
  }
}

async function loadCloudVolume() {
  async function loadCloudFrame(name) {
    const metaResponse = await fetch(weatherUrl(`volume/${name}.json`), {
      cache: "no-store",
    });
    if (!metaResponse.ok) throw new Error(`HRRR volume metadata request failed: ${metaResponse.status}`);
    const meta = await metaResponse.json();
    // "no-cache" revalidates with the server: unchanged data costs a 304
    // instead of a full download, and new hourly data is never stale.
    const dataResponse = await fetch(weatherUrl(`volume/${meta.data}`), { cache: "no-cache" });
    if (!dataResponse.ok) throw new Error(`HRRR volume request failed: ${dataResponse.status}`);
    const bytes = new Uint8Array(await dataResponse.arrayBuffer());
    const channelCount = meta.channels?.length ?? 1;
    const expected = meta.shape.x * meta.shape.y * meta.shape.z * channelCount;
    if (bytes.length !== expected) {
      throw new Error(`HRRR volume size mismatch: ${bytes.length} bytes for ${expected} voxels`);
    }

    const texture = new THREE.Data3DTexture(bytes, meta.shape.x, meta.shape.y, meta.shape.z);
    texture.format = channelCount === 2 ? THREE.RGFormat : THREE.RedFormat;
    texture.type = THREE.UnsignedByteType;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.unpackAlignment = 1;
    texture.needsUpdate = true;
    // Lowest and highest level holding any cloud. Bytes of 0 or 1 are below
    // the shader's density cutoff for both channels.
    const levelSize = meta.shape.x * meta.shape.y * channelCount;
    let minLevel = -1;
    let maxLevel = -1;
    for (let level = 0; level < meta.shape.z; level += 1) {
      const start = level * levelSize;
      const end = start + levelSize;
      let occupied = false;
      for (let index = start; index < end; index += 1) {
        if (bytes[index] > 1) {
          occupied = true;
          break;
        }
      }
      if (!occupied) continue;
      if (minLevel < 0) minLevel = level;
      maxLevel = level;
    }
    return { meta, texture, empty: minLevel < 0, minLevel, maxLevel };
  }

  const [frame0, frame1] = await Promise.all([
    loadCloudFrame(`cloud-water-${weatherFramePair.suffixes[0]}`),
    loadCloudFrame(`cloud-water-${weatherFramePair.suffixes[1]}`).catch((error) => {
      console.warn("Second HRRR cloud volume unavailable; falling back to the first only.", error);
      return null;
    }),
  ]);
  const second = frame1 ?? frame0;
  return {
    meta: frame0.meta,
    texture0: frame0.texture,
    texture1: second.texture,
    // Clear sky in both frames: the raymarch would only ever find nothing.
    empty: frame0.empty && second.empty,
    minLevel: Math.min(
      frame0.empty ? Infinity : frame0.minLevel,
      second.empty ? Infinity : second.minLevel,
    ),
    maxLevel: Math.max(frame0.maxLevel, second.maxLevel),
  };
}

function addVolumeCloud(group, volume) {
  const boxHeight = 78;
  const geometry = new THREE.BoxGeometry(terrainWidth, boxHeight, terrainDepth);
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.BackSide,
    uniforms: {
      volumeMap0: { value: volume.texture0 },
      volumeMap1: { value: volume.texture1 },
      boxSize: { value: new THREE.Vector3(terrainWidth, boxHeight, terrainDepth) },
      steps: { value: 128 },
      density: { value: 5.4 },
      threshold: { value: 0.012 },
      edgeFade: { value: 0.13 },
      verticalFade: { value: 0.08 },
      lightDir: { value: new THREE.Vector3(-0.55, 0.72, 0.36).normalize() },
      skyColor: { value: new THREE.Color(0x6da4d8) },
      sunColor: { value: new THREE.Color(0xfff0cc) },
      cloudTime: { value: 0 },
      cloudWindProfile: { value: createEmptyCloudWindProfile() },
      cloudWindLayerCount: { value: 0 },
      cloudWindMap: { value: null },
      cloudYRange: { value: new THREE.Vector2(-boxHeight / 2, boxHeight / 2) },
      hasCloudWindVolume: { value: false },
      cloudAlpha: { value: 0 },
      cloudAdvectionSeconds: { value: 0 },
      cloudMotionScale: { value: 0.0000018 },
    },
    vertexShader: `
      varying vec3 vOrigin;
      varying vec3 vDirection;

      void main() {
        vec4 localCamera = inverse(modelMatrix) * vec4(cameraPosition, 1.0);
        vOrigin = localCamera.xyz;
        vDirection = position - vOrigin;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      precision highp float;
      precision highp sampler3D;

      uniform sampler3D volumeMap0;
      uniform sampler3D volumeMap1;
      uniform vec3 boxSize;
      uniform int steps;
      uniform float density;
      uniform float threshold;
      uniform float edgeFade;
      uniform float verticalFade;
      uniform vec3 lightDir;
      uniform vec3 skyColor;
      uniform vec3 sunColor;
      uniform float cloudTime;
      uniform vec2 cloudWindProfile[40];
      uniform int cloudWindLayerCount;
      uniform sampler3D cloudWindMap;
      uniform vec2 cloudYRange;
      uniform bool hasCloudWindVolume;
      uniform float cloudAlpha;
      uniform float cloudAdvectionSeconds;
      uniform float cloudMotionScale;

      varying vec3 vOrigin;
      varying vec3 vDirection;

      vec2 hitBox(vec3 origin, vec3 direction) {
        vec3 boxMin = -boxSize * 0.5;
        vec3 boxMax = boxSize * 0.5;
        vec3 invDirection = 1.0 / direction;
        vec3 tMinTemp = (boxMin - origin) * invDirection;
        vec3 tMaxTemp = (boxMax - origin) * invDirection;
        vec3 tMin = min(tMinTemp, tMaxTemp);
        vec3 tMax = max(tMinTemp, tMaxTemp);
        float t0 = max(max(tMin.x, tMin.y), tMin.z);
        float t1 = min(min(tMax.x, tMax.y), tMax.z);
        return vec2(t0, t1);
      }

      vec2 windAt(vec3 localUv) {
        float heightRatio = clamp(localUv.y, 0.0, 0.999);
        vec3 windCoord = vec3(localUv.x, 1.0 - localUv.z, heightRatio);
        if (hasCloudWindVolume) {
          // One fetch: (u, v) of the first frame in rg, of the second in ba.
          vec4 packed = texture(cloudWindMap, windCoord);
          return mix(vec2(packed.r, -packed.g), vec2(packed.b, -packed.a), cloudAlpha);
        }
        if (cloudWindLayerCount > 0) {
          int layerIndex = int(floor(heightRatio * float(cloudWindLayerCount)));
          layerIndex = clamp(layerIndex, 0, 39);
          return cloudWindProfile[layerIndex];
        }
        return vec2(0.0);
      }

      float hash31(vec3 p) {
        return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453123);
      }

      float valueNoise(vec3 p) {
        vec3 i = floor(p);
        vec3 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float n000 = hash31(i + vec3(0.0, 0.0, 0.0));
        float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
        float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
        float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
        float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
        float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
        float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
        float n111 = hash31(i + vec3(1.0, 1.0, 1.0));
        float nx00 = mix(n000, n100, f.x);
        float nx10 = mix(n010, n110, f.x);
        float nx01 = mix(n001, n101, f.x);
        float nx11 = mix(n011, n111, f.x);
        float nxy0 = mix(nx00, nx10, f.y);
        float nxy1 = mix(nx01, nx11, f.y);
        return mix(nxy0, nxy1, f.z);
      }

      vec3 edgeFadeForUv(vec3 localUv) {
        float edgeX = smoothstep(0.0, edgeFade, localUv.x) * smoothstep(0.0, edgeFade, 1.0 - localUv.x);
        float edgeZ = smoothstep(0.0, edgeFade, localUv.z) * smoothstep(0.0, edgeFade, 1.0 - localUv.z);
        return vec3(edgeX * edgeZ, edgeX, edgeZ);
      }

      vec2 sampleCloudMap(sampler3D map, vec3 localUv, vec2 drift) {
        localUv.x = localUv.x - drift.x;
        localUv.z = localUv.z - drift.y;
        float horizontalFade = edgeFadeForUv(localUv).x;
        if (localUv.x < 0.0 || localUv.x > 1.0 || localUv.z < 0.0 || localUv.z > 1.0) {
          return vec2(0.0);
        }
        float heightRatio = clamp(localUv.y, 0.0, 0.999);
        vec3 texCoord = vec3(localUv.x, 1.0 - localUv.z, heightRatio);
        return texture(map, texCoord).rg * horizontalFade;
      }

      vec2 sampleCloud(vec3 localPosition) {
        vec3 localUv = localPosition / boxSize + 0.5;
        vec2 wind = windAt(localUv);
        vec2 forwardDrift = wind * cloudAlpha * cloudAdvectionSeconds * cloudMotionScale;
        vec2 backwardDrift = -wind * (1.0 - cloudAlpha) * cloudAdvectionSeconds * cloudMotionScale;
        vec2 fromF01 = sampleCloudMap(volumeMap0, localUv, forwardDrift);
        vec2 fromF02 = sampleCloudMap(volumeMap1, localUv, backwardDrift);
        return mix(fromF01, fromF02, cloudAlpha);
      }

      float cloudMask(vec3 localPosition) {
        vec3 uvw = localPosition / boxSize + 0.5;
        float edgeX = smoothstep(0.0, edgeFade, uvw.x) * smoothstep(0.0, edgeFade, 1.0 - uvw.x);
        float edgeZ = smoothstep(0.0, edgeFade, uvw.z) * smoothstep(0.0, edgeFade, 1.0 - uvw.z);
        float base = smoothstep(0.0, verticalFade, uvw.y);
        float top = smoothstep(0.0, verticalFade * 1.7, 1.0 - uvw.y);
        return edgeX * edgeZ * base * top;
      }

      void main() {
        vec3 rayDirection = normalize(vDirection);
        vec2 bounds = hitBox(vOrigin, rayDirection);
        if (bounds.x > bounds.y) discard;
        bounds.x = max(bounds.x, 0.0);

        float rayLength = bounds.y - bounds.x;
        float stepLength = rayLength / float(steps);
        vec3 stepVector = rayDirection * stepLength;

        // Only the steps inside the height band that holds cloud are taken.
        // Step positions are unchanged, so the result is identical to
        // marching the whole box; the skipped steps would all read zero.
        float firstStep = 0.0;
        float lastStep = float(steps);
        if (abs(rayDirection.y) > 0.00001) {
          float ta = (cloudYRange.x - vOrigin.y) / rayDirection.y;
          float tb = (cloudYRange.y - vOrigin.y) / rayDirection.y;
          float bandStart = max(min(ta, tb), bounds.x);
          float bandEnd = min(max(ta, tb), bounds.y);
          if (bandStart >= bandEnd) discard;
          firstStep = floor((bandStart - bounds.x) / stepLength);
          lastStep = min(lastStep, ceil((bandEnd - bounds.x) / stepLength) + 1.0);
        } else if (vOrigin.y < cloudYRange.x || vOrigin.y > cloudYRange.y) {
          discard;
        }
        int stepCount = int(lastStep - firstStep);
        vec3 position = vOrigin + rayDirection * (bounds.x + stepLength * firstStep);

        vec3 color = vec3(0.0);
        float alpha = 0.0;

        for (int i = 0; i < 160; i++) {
          if (i >= stepCount) break;
          vec2 rawDensity = sampleCloud(position);

          // Below these cutoffs both water and ice evaluate to zero, so skip
          // the noise and shading work for empty space.
          if (rawDensity.r > threshold || rawDensity.g > threshold * 0.46) {
            float heightTint = clamp(position.y / boxSize.y + 0.5, 0.0, 1.0);
            float detail = valueNoise(position * 0.075 + vec3(cloudTime * 0.012, 0.0, -cloudTime * 0.009));
            float fine = valueNoise(position * 0.22 + vec3(11.7, cloudTime * 0.006, 4.1));
            float breakup = clamp(0.72 + detail * 0.42 + fine * 0.18, 0.45, 1.22);
            float water = max(rawDensity.r - threshold, 0.0) / max(1.0 - threshold, 0.001);
            float ice = max(rawDensity.g - threshold * 0.46, 0.0) / max(1.0 - threshold * 0.46, 0.001);
            water = pow(water, 0.68) * breakup;
            ice = pow(ice, 0.78) * (0.74 + detail * 0.38);
            float cloud = (water * 1.05 + ice * 0.55) * cloudMask(position);

            if (cloud > 0.001) {
              vec2 shadeSample = sampleCloud(position + lightDir * 3.6);
              float shadeDensity = rawDensity.r + rawDensity.g * 0.58;
              float shadeProbe = shadeSample.r + shadeSample.g * 0.58;
              float shade = clamp(0.74 + (shadeDensity - shadeProbe) * 1.42, 0.44, 1.12);
              vec3 ambientSky = mix(skyColor * 0.55, vec3(1.0), 0.45);
              vec3 sunLit = mix(vec3(1.0), sunColor, 0.65);
              vec3 waterColor = mix(ambientSky * 0.78, sunLit, shade);
              vec3 iceColor = mix(ambientSky * 0.92, vec3(1.0), shade * 0.92 + heightTint * 0.12);
              float iceMix = clamp(ice / max(water + ice, 0.001), 0.0, 1.0);
              vec3 cloudColor = mix(waterColor, iceColor, iceMix);
              float silver = pow(clamp(dot(normalize(lightDir), normalize(-rayDirection)), 0.0, 1.0), 5.0);
              cloudColor += silver * sunColor * 0.18;
              float sampleAlpha = 1.0 - exp(-cloud * density * stepLength / 40.0);
              sampleAlpha *= 1.0 - alpha;
              color += cloudColor * sampleAlpha;
              alpha += sampleAlpha;
              if (alpha > 0.92) break;
            }
          }

          position += stepVector;
        }

        if (alpha < 0.012) discard;
        gl_FragColor = vec4(color, alpha);
      }
    `,
  });
  cloudVolumeMaterial = material;

  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.y = boxHeight * 0.56;
  mesh.renderOrder = 8;
  mesh.visible = !volume.empty;
  if (!volume.empty) {
    // Local-space height band that contains every cloudy level. Linear
    // filtering spreads a level half a texel past its neighbours' centres,
    // hence the -0.5 / +1.5.
    const levels = volume.meta.shape.z;
    const bottom = clamp01((volume.minLevel - 0.5) / levels);
    const top = clamp01((volume.maxLevel + 1.5) / levels);
    material.uniforms.cloudYRange.value.set((bottom - 0.5) * boxHeight, (top - 0.5) * boxHeight);
  }
  group.add(mesh);
  setupHalfResClouds(group, mesh);
}

// Half-resolution clouds: the cloud box moves to its own layer so the main
// pass skips it, is rendered alone into a small target each frame, and a
// screen-filling quad blends that target into the scene at the cloud's place
// in the draw order.
function setupHalfResClouds(group, mesh) {
  mesh.layers.set(CLOUD_LAYER);
  // Store the shader's (colour, alpha) untouched; blending happens once, when
  // the quad is composited, exactly as it did for the full-resolution mesh.
  mesh.material.blending = THREE.NoBlending;

  const target = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
  });

  const quad = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { cloudMap: { value: target.texture } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: `
        precision highp float;
        uniform sampler2D cloudMap;
        varying vec2 vUv;
        void main() {
          vec4 cloud = texture2D(cloudMap, vUv);
          if (cloud.a < 0.004) discard;
          gl_FragColor = cloud;
        }
      `,
    }),
  );
  quad.frustumCulled = false;
  quad.renderOrder = mesh.renderOrder;
  quad.visible = mesh.visible;
  group.add(quad);

  cloudHalfRes = { group, mesh, quad, target };
  resizeHalfResClouds();
}

function resizeHalfResClouds() {
  if (!cloudHalfRes || !renderer) return;
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  cloudHalfRes.target.setSize(
    Math.max(1, Math.round(size.x / 2)),
    Math.max(1, Math.round(size.y / 2)),
  );
}

const cloudClearColor = new THREE.Color();
function renderHalfResClouds() {
  if (!cloudHalfRes) return;
  const { group, mesh, quad, target } = cloudHalfRes;
  quad.visible = mesh.visible;
  if (!group.visible || !mesh.visible) return;

  const previousTarget = renderer.getRenderTarget();
  const previousBackground = scene.background;
  const previousClearAlpha = renderer.getClearAlpha();
  renderer.getClearColor(cloudClearColor);

  scene.background = null;
  renderer.setClearColor(0x000000, 0);
  renderer.setRenderTarget(target);
  renderer.clear();
  camera.layers.set(CLOUD_LAYER);
  renderer.render(scene, camera);
  camera.layers.set(0);

  renderer.setRenderTarget(previousTarget);
  renderer.setClearColor(cloudClearColor, previousClearAlpha);
  scene.background = previousBackground;
}

async function addHrrrWindPreviewLayer() {
  const group = new THREE.Group();
  group.name = "HRRR wind flow";
  group.visible = false;

  try {
    windVolume = await loadWindVolume();
    applyCloudWindProfile(windVolume);
    addWindVolumeTrails(group, windVolume);
    scene.add(group);
    return group;
  } catch (error) {
    console.warn("HRRR wind volume unavailable.", error);
    scene.add(group);
    return group;
  }
}

async function loadWindVolume() {
  async function loadWindFrame(name) {
    const metaResponse = await fetch(weatherUrl(`wind-volume/${name}.json`), {
      cache: "no-store",
    });
    if (!metaResponse.ok) throw new Error(`HRRR wind volume metadata request failed: ${metaResponse.status}`);
    const meta = await metaResponse.json();
    const count = meta.shape.x * meta.shape.y * meta.shape.z;

    async function loadComponent(component) {
      const response = await fetch(weatherUrl(`wind-volume/${meta.components[component]}`), {
        cache: "no-cache",
      });
      if (!response.ok) throw new Error(`HRRR wind ${component} request failed: ${response.status}`);
      const buffer = await response.arrayBuffer();
      let values;
      if (meta.dtype === "int16") {
        // Quantized int16 (value = stored * scale); see build-wind-volume.py.
        const stored = new Int16Array(buffer);
        const scale = meta.scales?.[component] ?? 1;
        values = new Float32Array(stored.length);
        for (let index = 0; index < stored.length; index += 1) values[index] = stored[index] * scale;
      } else {
        values = new Float32Array(buffer);
      }
      if (values.length !== count) throw new Error(`HRRR wind ${component} size mismatch`);
      return values;
    }

    const [u, v, w] = await Promise.all(["u", "v", "w"].map(loadComponent));
    return {
      meta,
      u,
      v,
      w,
    };
  }

  const [frame0, loadedFrame1] = await Promise.all([
    loadWindFrame(`wind-${weatherFramePair.suffixes[0]}`),
    loadWindFrame(`wind-${weatherFramePair.suffixes[1]}`).catch((error) => {
      console.warn("Second HRRR wind volume unavailable; falling back to the first only.", error);
      return null;
    }),
  ]);
  const frame1 = loadedFrame1 ?? frame0;
  const speedP95 = Math.max(frame0.meta.speed_p95_ms, frame1.meta.speed_p95_ms);

  return {
    meta: {
      ...frame0.meta,
      speed_p95_ms: speedP95,
      speed_max_ms: Math.max(frame0.meta.speed_max_ms, frame1.meta.speed_max_ms),
    },
    frame0,
    frame1,
    windTexture: createPackedWindTexture(frame0, frame1),
  };
}

// Horizontal wind of both forecast frames in one RGBA texture (u0, v0, u1, v1)
// so the cloud shader needs a single fetch per sample instead of four.
function createPackedWindTexture(frame0, frame1) {
  const { x, y, z } = frame0.meta.shape;
  const count = x * y * z;
  if (frame1.u.length !== count || frame1.v.length !== count) return null;
  const packed = new Float32Array(count * 4);
  for (let index = 0; index < count; index += 1) {
    packed[index * 4] = frame0.u[index];
    packed[index * 4 + 1] = frame0.v[index];
    packed[index * 4 + 2] = frame1.u[index];
    packed[index * 4 + 3] = frame1.v[index];
  }
  const texture = new THREE.Data3DTexture(packed, x, y, z);
  texture.format = THREE.RGBAFormat;
  texture.type = THREE.FloatType;
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
  return texture;
}

function addWindVolumeTrails(group, volume) {
  const samples = [];
  const columns = 8;
  const rows = 4;
  const levels = volume.meta.shape.z;
  const halfWidth = terrainWidth * 0.5;
  const halfDepth = terrainDepth * 0.5;
  const p95 = Math.max(1, volume.meta.speed_p95_ms * 0.52);

  for (let k = 0; k < levels; k += 1) {
    for (let j = 0; j < rows; j += 1) {
      for (let i = 0; i < columns; i += 1) {
        const u = (i + 0.5 + seededNoise(i * 19.1 + j * 7.2 + k) * 0.34) / columns;
        const v = (j + 0.5 + seededNoise(i * 5.7 + j * 17.2 + k) * 0.34) / rows;
        const z = levels <= 1 ? 0 : k / (levels - 1);
        const baseX = (u - 0.5) * terrainWidth;
        const baseY = windVolumeBaseY + z * windVolumeHeight;
        const baseZ = (0.5 - v) * terrainDepth;
        const seedWind = sampleWindVolume(volume, baseX, baseY, baseZ);
        const seedSpeed = Math.hypot(seedWind.x, seedWind.z);
        const speedFactor = clamp(seedSpeed / p95, 0, 1.8);
        const copies = 1 + Math.floor(speedFactor * 1.65);

        for (let copy = 0; copy < copies; copy += 1) {
          const scatterSeed = i * 31.7 + j * 47.3 + k * 13.9 + copy * 91.1;
          const scatterRadius = copy === 0 ? 0 : 0.28 + speedFactor * 0.42;
          samples.push({
            x: baseX + (seededNoise(scatterSeed) * 2 - 1) * terrainWidth / columns * scatterRadius,
            y: baseY + (seededNoise(scatterSeed + 5.2) * 2 - 1) * windVolumeHeight / levels * scatterRadius * 0.55,
            z: baseZ + (seededNoise(scatterSeed + 11.4) * 2 - 1) * terrainDepth / rows * scatterRadius,
            heightRatio: z,
            levelIndex: k,
            levelHpa: volume.meta.levels_hpa?.[k] ?? null,
            seedSpeed,
            speedFactor,
            phase: seededNoise(i * 11.7 + j * 29.3 + k * 3.1 + copy * 7.7),
            offsetX: seededNoise(i * 13.1 + k + copy * 4.9) * 2 - 1,
            offsetZ: seededNoise(j * 17.4 + k + copy * 8.3) * 2 - 1,
            halfWidth,
            halfDepth,
          });
        }
      }
    }
  }

  // All trails share one LineSegments object (one draw call). Per-trail
  // colour and opacity are baked into vertex colours: with additive blending
  // "colour * opacity" is exactly what a per-line opacity produced.
  const trailLength = 34;
  const segmentCount = trailLength - 1;
  const verticesPerTrail = segmentCount * 2;
  const positions = new Float32Array(samples.length * verticesPerTrail * 3);
  const colors = new Float32Array(samples.length * verticesPerTrail * 3);

  samples.forEach((sample, index) => {
    const opacity = clamp(0.24 + sample.speedFactor * 0.42 + sample.heightRatio * 0.12, 0.26, 0.86);
    const color = windHeightColor(sample.heightRatio);
    const base = index * verticesPerTrail * 3;
    for (let vertex = 0; vertex < verticesPerTrail; vertex += 1) {
      colors[base + vertex * 3] = color.r * opacity;
      colors[base + vertex * 3 + 1] = color.g * opacity;
      colors[base + vertex * 3 + 2] = color.b * opacity;
    }
  });

  const geometry = new THREE.BufferGeometry();
  const positionAttribute = new THREE.BufferAttribute(positions, 3);
  positionAttribute.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute("position", positionAttribute);
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  const lines = new THREE.LineSegments(
    geometry,
    new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  lines.frustumCulled = false;
  lines.renderOrder = 12;
  group.add(lines);

  windFlowSystem = {
    volume,
    samples,
    positions,
    positionAttribute,
    trailPoints: new Float32Array(trailLength * 3),
    trailLength,
    startedAt: performance.now(),
  };
}

function updateWindAnimation() {
  if (!windAnimationEnabled || !windFlowSystem) return;
  updateWeatherAlpha();
  const elapsed = (performance.now() - windFlowSystem.startedAt) / 1000;
  const { samples, positions, trailPoints, trailLength } = windFlowSystem;
  const segmentCount = trailLength - 1;
  const floatsPerTrail = segmentCount * 6;
  const halfWidth = terrainWidth * 0.5;
  const halfDepth = terrainDepth * 0.5;
  const speedScale = Math.max(1, windFlowSystem.volume.meta.speed_p95_ms * 0.52);
  const maxJump = terrainWidth * 0.32;

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    const wind = sampleWindVolume(windFlowSystem.volume, sample.x, sample.y, sample.z);
    const speed = Math.hypot(wind.x, wind.z);
    const speedFactor = clamp(speed / speedScale, 0.12, 1.6);
    const cycle = 7 + speedFactor * 18;
    const trailStepSeconds = 0.1 + speedFactor * 0.7;
    const headTime = (elapsed + sample.phase * cycle) % cycle;
    const phaseAngle = sample.phase * Math.PI * 2;
    const bob = Math.sin(elapsed * 0.9 + sample.phase * 6.28) * 0.28;
    let visible = true;
    let previousX = 0;
    let previousZ = 0;

    for (let step = 0; step < trailLength; step += 1) {
      const t = Math.max(0, headTime - step * trailStepSeconds);
      const xCurved = sample.x + wind.x * t + sample.offsetX * 0.5 + Math.sin(t * 0.72 + phaseAngle) * 0.7;
      const zCurved = sample.z + wind.z * t + sample.offsetZ * 0.5 + Math.cos(t * 0.53 + phaseAngle) * 0.45;
      const y = sample.y + wind.y * t + bob;

      if (
        xCurved < -halfWidth || xCurved > halfWidth
        || zCurved < -halfDepth || zCurved > halfDepth
        || y < windVolumeBaseY - 4 || y > windVolumeBaseY + windVolumeHeight + 8
        || (step > 0 && Math.hypot(xCurved - previousX, zCurved - previousZ) > maxJump)
      ) {
        visible = false;
        break;
      }
      previousX = xCurved;
      previousZ = zCurved;

      trailPoints[step * 3] = xCurved;
      trailPoints[step * 3 + 1] = y;
      trailPoints[step * 3 + 2] = zCurved;
    }

    const base = index * floatsPerTrail;
    if (!visible) {
      // Collapse the trail to zero-length segments, which draw nothing.
      positions.fill(0, base, base + floatsPerTrail);
      continue;
    }
    for (let segment = 0; segment < segmentCount; segment += 1) {
      const from = segment * 3;
      const to = base + segment * 6;
      positions[to] = trailPoints[from];
      positions[to + 1] = trailPoints[from + 1];
      positions[to + 2] = trailPoints[from + 2];
      positions[to + 3] = trailPoints[from + 3];
      positions[to + 4] = trailPoints[from + 4];
      positions[to + 5] = trailPoints[from + 5];
    }
  }
  windFlowSystem.positionAttribute.needsUpdate = true;

  if (statusText) {
    const text = `3D wind volume trails | ${windFlowSystem.volume.meta.shape.z} pressure layers | ${weatherFramePair.suffixes.join("/").toUpperCase()} interpolated`;
    if (statusText.textContent !== text) statusText.textContent = text;
  }
}

function windHeightColor(heightRatio) {
  const low = new THREE.Color(0x67f3ff);
  const mid = new THREE.Color(0x4d8dff);
  const high = new THREE.Color(0xe6d5ff);
  if (heightRatio < 0.55) {
    return low.lerp(mid, heightRatio / 0.55);
  }
  return mid.lerp(high, (heightRatio - 0.55) / 0.45);
}

const windSampleScratch = { x: 0, y: 0, z: 0 };
function sampleWindVolume(volume, x, y, z, out = windSampleScratch) {
  const shape = volume.meta.shape;
  const ux = clamp(x / terrainWidth + 0.5, 0, 0.999);
  const uy = clamp((y - windVolumeBaseY) / windVolumeHeight, 0, 0.999);
  const uz = clamp(0.5 - z / terrainDepth, 0, 0.999);
  const ix = Math.floor(ux * shape.x);
  const iy = Math.floor(uz * shape.y);
  const iz = Math.floor(uy * shape.z);
  const index = iz * shape.y * shape.x + iy * shape.x + ix;
  const alpha = currentWeatherAlpha;
  const u = THREE.MathUtils.lerp(volume.frame0.u[index], volume.frame1.u[index], alpha);
  const v = THREE.MathUtils.lerp(volume.frame0.v[index], volume.frame1.v[index], alpha);
  const w = THREE.MathUtils.lerp(volume.frame0.w[index], volume.frame1.w[index], alpha);
  out.x = u * 0.52;
  out.y = -w * 0.52;
  out.z = -v * 0.52;
  return out;
}

function addCloudDecks(group, puffs) {
  if (puffs.length === 0) return;

  const bands = [
    puffs.filter((puff) => puff.height_m < 4200),
    puffs.filter((puff) => puff.height_m >= 4200 && puff.height_m < 5600),
    puffs.filter((puff) => puff.height_m >= 5600),
  ].filter((band) => band.length > 0);

  bands.forEach((band, index) => {
    const texture = createCloudDeckTexture(band, index);
    const opacity = [0.72, 0.6, 0.48][index] ?? 0.48;
    const material = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      opacity,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: true,
    });
    const geometry = new THREE.PlaneGeometry(terrainWidth, terrainDepth, 1, 1);
    geometry.rotateX(-Math.PI / 2);
    const mesh = new THREE.Mesh(geometry, material);
    const meanHeight = band.reduce((sum, puff) => sum + puff.height_m, 0) / band.length;
    mesh.position.y = 16 + meanHeight * 0.0105 + index * 1.8;
    mesh.renderOrder = 5 + index;
    group.add(mesh);
  });
}

function createCloudDeckTexture(puffs, bandIndex) {
  const size = 1024;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  puffs.forEach((puff, index) => {
    const { u, v } = mapProjection.toUv(puff.lon, puff.lat);
    const x = u * size;
    const y = (1 - v) * size;
    const rx = Math.max(36, (puff.radius_km / 310) * size);
    const ry = Math.max(24, (puff.depth_km / 130) * size);
    const alpha = Math.min(0.56, 0.2 + puff.density * 85);
    const angle = seededNoise(index * 18.37 + bandIndex * 3.1) * Math.PI;
    drawCloudLobe(ctx, x, y, rx, ry, angle, alpha);

    for (let i = 0; i < 7; i += 1) {
      const offsetAngle = seededNoise(index * 41.2 + i * 9.3) * Math.PI * 2;
      const distance = seededNoise(index * 5.9 + i * 13.4) * rx * 0.72;
      const lx = x + Math.cos(offsetAngle) * distance;
      const ly = y + Math.sin(offsetAngle) * distance * 0.55;
      const scale = 0.34 + seededNoise(index * 2.4 + i * 7.7) * 0.48;
      drawCloudLobe(ctx, lx, ly, rx * scale, ry * scale, angle + i * 0.31, alpha * 0.38);
    }
  });

  erodeCloudTexture(ctx, size, bandIndex);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

function drawCloudLobe(ctx, x, y, rx, ry, angle, alpha) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.scale(rx, ry);
  const gradient = ctx.createRadialGradient(0, 0, 0.02, 0, 0, 1);
  gradient.addColorStop(0, `rgba(255,255,255,${alpha})`);
  gradient.addColorStop(0.34, `rgba(248,252,255,${alpha * 0.74})`);
  gradient.addColorStop(0.72, `rgba(238,245,250,${alpha * 0.24})`);
  gradient.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(0, 0, 1, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function erodeCloudTexture(ctx, size, seedOffset) {
  const image = ctx.getImageData(0, 0, size, size);
  const data = image.data;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const index = (y * size + x) * 4;
      const alpha = data[index + 3] / 255;
      if (alpha <= 0) continue;

      const n1 = cloudValueNoise(x * 0.018, y * 0.018, seedOffset);
      const n2 = cloudValueNoise(x * 0.052 + 17.3, y * 0.052 - 8.1, seedOffset + 11);
      const breakup = 0.62 + n1 * 0.52 - n2 * 0.28;
      const newAlpha = Math.max(0, Math.min(1, alpha * breakup));
      const shade = 235 + Math.floor(n1 * 20);
      data[index] = shade;
      data[index + 1] = Math.min(255, shade + 4);
      data[index + 2] = 255;
      data[index + 3] = Math.floor(newAlpha * 255);
    }
  }

  ctx.putImageData(image, 0, 0);
}

function cloudValueNoise(x, y, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = seededNoise(ix * 12.9898 + iy * 78.233 + seed * 19.19);
  const b = seededNoise((ix + 1) * 12.9898 + iy * 78.233 + seed * 19.19);
  const c = seededNoise(ix * 12.9898 + (iy + 1) * 78.233 + seed * 19.19);
  const d = seededNoise((ix + 1) * 12.9898 + (iy + 1) * 78.233 + seed * 19.19);
  return THREE.MathUtils.lerp(
    THREE.MathUtils.lerp(a, b, sx),
    THREE.MathUtils.lerp(c, d, sx),
    sy,
  );
}


function addPlaceholderClouds(group) {
  const texture = createCloudDeckTexture(
    [
      { lon: -87.8, lat: 30.72, height_m: 4200, density: 0.0028, radius_km: 40, depth_km: 20 },
      { lon: -87.2, lat: 30.92, height_m: 4600, density: 0.0022, radius_km: 34, depth_km: 18 },
      { lon: -86.7, lat: 30.66, height_m: 3800, density: 0.0024, radius_km: 38, depth_km: 16 },
    ],
    0,
  );
  const cloudMaterial = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    opacity: 0.62,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const geometry = new THREE.PlaneGeometry(terrainWidth, terrainDepth, 1, 1);
  geometry.rotateX(-Math.PI / 2);
  const cloud = new THREE.Mesh(geometry, cloudMaterial);
  cloud.position.y = 62;
  cloud.renderOrder = 5;
  group.add(cloud);
}

// True when either forecast frame has a rainy cell. Uses the same cutoff as
// rainParticleCells (strength 0.014 of 255).
function rainPreviewHasRain() {
  return (rainPreview?.frames ?? []).some((frame) => frame.values.some((value) => value > 3));
}

function addWeatherParticleLayer() {
  const group = new THREE.Group();
  group.name = "HRRR precipitation particles";

  // Dry forecast: skip the particle and streak buffers entirely instead of
  // submitting ~290k vertices for the shaders to discard.
  if (!rainPreviewHasRain()) {
    precipitationSystem = null;
    scene.add(group);
    return group;
  }

  const seedData = createRainParticleSeeds(150000);
  const { positions, speeds, phases, sizes, rainHints } = seedData;

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("basePosition", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("speed", new THREE.BufferAttribute(speeds, 1));
  geometry.setAttribute("phase", new THREE.BufferAttribute(phases, 1));
  geometry.setAttribute("size", new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute("rainHint", new THREE.BufferAttribute(rainHints, 1));

  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    uniforms: {
      time: { value: 0 },
      opacity: { value: 2.25 },
      baseY: { value: 1.2 },
      topY: { value: 50 },
      wind: { value: new THREE.Vector2(-0.7, 0.28) },
      color: { value: new THREE.Color(0xd8ecff) },
      rainMap0: { value: rainPreview?.texture0 ?? createEmptyRainTexture() },
      rainMap1: { value: rainPreview?.texture1 ?? createEmptyRainTexture() },
      rainAlpha: { value: 0 },
    },
    vertexShader: `
      attribute vec3 basePosition;
      attribute float speed;
      attribute float phase;
      attribute float size;
      attribute float rainHint;

      uniform float time;
      uniform float baseY;
      uniform float topY;
      uniform vec2 wind;
      uniform sampler2D rainMap0;
      uniform sampler2D rainMap1;
      uniform float rainAlpha;

      varying float vFall;
      varying float vMist;
      varying float vRain;
      varying float vHeightFade;

      void main() {
        vec2 baseRainUv = vec2(basePosition.x / ${terrainWidth.toFixed(1)} + 0.5, 0.5 - basePosition.z / ${terrainDepth.toFixed(1)});
        float rainSeed = max(texture2D(rainMap0, baseRainUv).r, texture2D(rainMap1, baseRainUv).r);
        rainSeed = max(rainSeed, rainHint);
        float fall = fract(phase + time * speed * (0.28 + rainSeed * 0.34));
        float rainTopY = mix(14.0, topY, smoothstep(0.03, 0.72, rainSeed));
        vec3 position = basePosition;
        position.y = mix(rainTopY, baseY, fall);
        position.x += wind.x * fall * 12.0;
        position.z += wind.y * fall * 12.0;

        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vec2 rainUv = vec2(position.x / ${terrainWidth.toFixed(1)} + 0.5, 0.5 - position.z / ${terrainDepth.toFixed(1)});
        float rain0 = texture2D(rainMap0, rainUv).r;
        float rain1 = texture2D(rainMap1, rainUv).r;
        vRain = max(mix(rain0, rain1, rainAlpha), rainHint * 0.82);
        if (vRain < 0.012 || rainSeed < 0.012) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          gl_PointSize = 0.0;
          vFall = fall;
          vMist = 0.0;
          return;
        }
        gl_PointSize = size * (460.0 / max(70.0, -mvPosition.z)) * (1.04 + vRain * 1.25);
        gl_Position = projectionMatrix * mvPosition;
        vFall = fall;
        vMist = smoothstep(0.0, 0.22, fall) * smoothstep(1.0, 0.72, fall) * smoothstep(0.02, 0.16, vRain);
        vHeightFade = smoothstep(rainTopY, baseY, position.y);
      }
    `,
    fragmentShader: `
      precision highp float;

      uniform vec3 color;
      uniform float opacity;

      varying float vFall;
      varying float vMist;
      varying float vRain;
      varying float vHeightFade;

      void main() {
        vec2 uv = gl_PointCoord - vec2(0.5);
        float streak = smoothstep(0.095, 0.0, abs(uv.x)) * smoothstep(0.64, -0.02, abs(uv.y));
        float core = smoothstep(0.046, 0.0, abs(uv.x)) * smoothstep(0.56, 0.0, abs(uv.y));
        float alpha = max(streak * 0.76, core) * opacity * vMist * (0.7 + vRain * 2.05);
        if (alpha < 0.006) discard;
        vec3 tint = mix(color * 0.7, vec3(1.0), pow(1.0 - vFall, 2.0) * 0.12);
        gl_FragColor = vec4(tint, alpha);
      }
    `,
  });

  const particles = new THREE.Points(geometry, material);
  particles.frustumCulled = false;
  particles.renderOrder = 11;
  group.add(particles);
  const streakMaterial = addRainStreakLayer(group);
  addRainFieldTrails(group);
  scene.add(group);

  precipitationSystem = { material, streakMaterial };
  return group;
}

function addRainFieldTrails(group) {
  const cells = rainParticleCells();
  if (cells.length === 0) return;

  const samples = [];
  const cumulative = [];
  let total = 0;
  cells.forEach((cell) => {
    total += cell.weight;
    cumulative.push(total);
  });

  const count = Math.min(760, Math.max(180, Math.round(cells.length * 1.8)));
  for (let i = 0; i < count; i += 1) {
    const seed = i * 23.71;
    const pick = seededNoise(seed + 5.3) * total;
    let low = 0;
    let high = cumulative.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (cumulative[mid] < pick) low = mid + 1;
      else high = mid;
    }
    const cell = cells[low] ?? cells[0];
    const u = (cell.x + seededNoise(seed + 1.1)) / cell.width;
    const v = (cell.y + seededNoise(seed + 2.2)) / cell.height;
    samples.push({
      x: (u - 0.5) * terrainWidth,
      z: (0.5 - v) * terrainDepth,
      strength: cell.strength,
      topRatio: cell.topRatio ?? 0.45,
      phase: seededNoise(seed + 7.7),
      drift: seededNoise(seed + 13.3) * 2 - 1,
      speed: 0.72 + seededNoise(seed + 19.9) * 0.82 + cell.strength * 0.55,
    });
  }

  const trailLength = 22;
  const segmentCount = trailLength - 1;
  // All rain trails share one LineSegments object (one draw call); what used
  // to be per-trail uniforms are per-vertex attributes.
  const verticesPerTrail = segmentCount * 2;
  const vertexCount = samples.length * verticesPerTrail;
  const positions = new Float32Array(vertexCount * 3);
  const fades = new Float32Array(vertexCount);
  const opacities = new Float32Array(vertexCount);
  const topYs = new Float32Array(vertexCount);
  const colors = new Float32Array(vertexCount * 3);
  const lightColor = new THREE.Color(0x8edcff);
  const heavyColor = new THREE.Color(0xf7fdff);
  const trailColor = new THREE.Color();

  samples.forEach((sample, index) => {
    const opacity = clamp(0.62 + sample.strength * 1.05, 0.66, 1.35);
    const topY = clamp(8 + sample.strength * 14, 10, 22);
    trailColor.copy(lightColor).lerp(heavyColor, clamp(sample.strength, 0, 1) * 0.48);
    const base = index * verticesPerTrail;
    for (let step = 0; step < segmentCount; step += 1) {
      fades[base + step * 2] = Math.pow(1 - step / segmentCount, 1.35);
      fades[base + step * 2 + 1] = Math.pow(1 - (step + 1) / segmentCount, 1.35);
    }
    for (let vertex = 0; vertex < verticesPerTrail; vertex += 1) {
      opacities[base + vertex] = opacity;
      topYs[base + vertex] = topY;
      colors[(base + vertex) * 3] = trailColor.r;
      colors[(base + vertex) * 3 + 1] = trailColor.g;
      colors[(base + vertex) * 3 + 2] = trailColor.b;
    }
  });

  const geometry = new THREE.BufferGeometry();
  const positionAttribute = new THREE.BufferAttribute(positions, 3);
  positionAttribute.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute("position", positionAttribute);
  geometry.setAttribute("fade", new THREE.BufferAttribute(fades, 1));
  geometry.setAttribute("trailOpacity", new THREE.BufferAttribute(opacities, 1));
  geometry.setAttribute("trailTopY", new THREE.BufferAttribute(topYs, 1));
  geometry.setAttribute("trailColor", new THREE.BufferAttribute(colors, 3));

  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      baseY: { value: 1.4 },
    },
    vertexShader: `
      uniform float baseY;

      attribute float fade;
      attribute float trailOpacity;
      attribute float trailTopY;
      attribute vec3 trailColor;
      varying float vAlpha;
      varying float vHeightFade;
      varying vec3 vColor;

      void main() {
        vAlpha = trailOpacity * fade;
        vColor = trailColor;
        vHeightFade = smoothstep(trailTopY, baseY, position.y);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      precision highp float;

      varying float vAlpha;
      varying float vHeightFade;
      varying vec3 vColor;

      void main() {
        float topFadeIn = pow(vHeightFade, 2.4);
        float alpha = vAlpha * topFadeIn;
        if (alpha < 0.018) discard;
        gl_FragColor = vec4(vColor, alpha);
      }
    `,
  });

  const lines = new THREE.LineSegments(geometry, material);
  lines.frustumCulled = false;
  lines.renderOrder = 13;
  group.add(lines);

  rainFlowSystem = {
    samples,
    positions,
    positionAttribute,
    trailLength,
    startedAt: performance.now(),
    wind: new THREE.Vector2(-0.7, 0.28),
  };
}

function addRainStreakLayer(group) {
  const seedData = createRainParticleSeeds(70000);
  const segmentCount = seedData.speeds.length;
  const positions = new Float32Array(segmentCount * 2 * 3);
  const speeds = new Float32Array(segmentCount * 2);
  const phases = new Float32Array(segmentCount * 2);
  const rainHints = new Float32Array(segmentCount * 2);
  const lineEnds = new Float32Array(segmentCount * 2);

  for (let i = 0; i < segmentCount; i += 1) {
    for (let end = 0; end < 2; end += 1) {
      const sourceIndex = i * 3;
      const targetIndex = i * 2 + end;
      positions[targetIndex * 3] = seedData.positions[sourceIndex];
      positions[targetIndex * 3 + 1] = seedData.positions[sourceIndex + 1];
      positions[targetIndex * 3 + 2] = seedData.positions[sourceIndex + 2];
      speeds[targetIndex] = seedData.speeds[i];
      phases[targetIndex] = seedData.phases[i];
      rainHints[targetIndex] = seedData.rainHints[i];
      lineEnds[targetIndex] = end;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("basePosition", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("speed", new THREE.BufferAttribute(speeds, 1));
  geometry.setAttribute("phase", new THREE.BufferAttribute(phases, 1));
  geometry.setAttribute("rainHint", new THREE.BufferAttribute(rainHints, 1));
  geometry.setAttribute("lineEnd", new THREE.BufferAttribute(lineEnds, 1));

  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      time: { value: 0 },
      opacity: { value: 1.05 },
      baseY: { value: 1.0 },
      topY: { value: 22 },
      wind: { value: new THREE.Vector2(-0.7, 0.28) },
      headColor: { value: new THREE.Color(0xeaf6ff) },
      tailColor: { value: new THREE.Color(0x7ec2ff) },
      rainMap0: { value: rainPreview?.texture0 ?? createEmptyRainTexture() },
      rainMap1: { value: rainPreview?.texture1 ?? createEmptyRainTexture() },
      rainAlpha: { value: 0 },
    },
    vertexShader: `
      attribute vec3 basePosition;
      attribute float speed;
      attribute float phase;
      attribute float rainHint;
      attribute float lineEnd;

      uniform float time;
      uniform float baseY;
      uniform float topY;
      uniform vec2 wind;
      uniform sampler2D rainMap0;
      uniform sampler2D rainMap1;
      uniform float rainAlpha;

      varying float vAlpha;
      varying float vHeightFade;
      varying float vLine;
      varying float vIntensity;

      void main() {
        vec2 baseRainUv = vec2(basePosition.x / ${terrainWidth.toFixed(1)} + 0.5, 0.5 - basePosition.z / ${terrainDepth.toFixed(1)});
        float rain0 = texture2D(rainMap0, baseRainUv).r;
        float rain1 = texture2D(rainMap1, baseRainUv).r;
        float rain = max(mix(rain0, rain1, rainAlpha), rainHint * 0.9);
        float fall = pow(fract(phase + time * speed * (0.46 + rain * 0.5)), 0.62);
        float rainTopY = mix(10.0, topY, smoothstep(0.04, 0.72, rain));
        float streakLength = 0.08 + rain * 0.28;
        vec3 position = basePosition;
        position.y = mix(rainTopY, baseY, fall) + lineEnd * streakLength;
        position.x += wind.x * fall * 2.4 - lineEnd * wind.x * 0.04;
        position.z += wind.y * fall * 2.4 - lineEnd * wind.y * 0.04;

        if (rain < 0.012 || position.y > rainTopY + 8.0) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          vAlpha = 0.0;
          return;
        }

        float groundEmphasis = 1.0 - smoothstep(baseY + 0.5, baseY + 6.0, position.y);
        float topFadeIn = pow(smoothstep(rainTopY, rainTopY - 16.0, position.y), 2.4);
        float verticalProfile = mix(0.22, 1.0, groundEmphasis) * topFadeIn;
        vAlpha = smoothstep(0.025, 0.28, rain) * (0.32 + rain * 1.05) * verticalProfile;
        vHeightFade = smoothstep(rainTopY, baseY, position.y);
        vLine = lineEnd;
        vIntensity = rain;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      precision highp float;

      uniform vec3 headColor;
      uniform vec3 tailColor;
      uniform float opacity;

      varying float vAlpha;
      varying float vHeightFade;
      varying float vLine;
      varying float vIntensity;

      void main() {
        float tailFade = pow(1.0 - vLine, 1.6);
        float alpha = opacity * vAlpha * tailFade;
        if (alpha < 0.008) discard;
        vec3 color = mix(tailColor, headColor, pow(1.0 - vLine, 0.45));
        color += vec3(0.08, 0.10, 0.12) * vIntensity * tailFade;
        gl_FragColor = vec4(color, alpha);
      }
    `,
  });

  const lines = new THREE.LineSegments(geometry, material);
  lines.frustumCulled = false;
  lines.renderOrder = 12;
  group.add(lines);
  return material;
}

function createRainParticleSeeds(count) {
  const positions = new Float32Array(count * 3);
  const speeds = new Float32Array(count);
  const phases = new Float32Array(count);
  const sizes = new Float32Array(count);
  const rainHints = new Float32Array(count);
  // With no rain anywhere, seed zero-strength particles: the shaders hide
  // them, so a dry forecast shows no rain at all.
  const rainCells = rainParticleCells();
  const cells = rainCells.length > 0
    ? rainCells
    : [{ x: 0, y: 0, width: 1, height: 1, strength: 0, weight: 1 }];
  const cumulative = [];
  let total = 0;

  cells.forEach((cell) => {
    total += cell.weight;
    cumulative.push(total);
  });

  for (let i = 0; i < count; i += 1) {
    const seed = i * 17.17;
    const pick = seededNoise(seed + 31.7) * total;
    let low = 0;
    let high = cumulative.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (cumulative[mid] < pick) low = mid + 1;
      else high = mid;
    }
    const cell = cells[low] ?? cells[0];
    const u = (cell.x + seededNoise(seed + 1.3)) / cell.width;
    const v = (cell.y + seededNoise(seed + 2.7)) / cell.height;
    positions[i * 3] = (u - 0.5) * terrainWidth;
    positions[i * 3 + 1] = 14 + seededNoise(seed + 4.1) * 128;
    positions[i * 3 + 2] = (0.5 - v) * terrainDepth;
    speeds[i] = 0.95 + seededNoise(seed + 8.9) * 1.4 + cell.strength * 0.9;
    phases[i] = seededNoise(seed + 13.4);
    sizes[i] = 8 + cell.strength * 34 + seededNoise(seed + 19.2) * 10;
    rainHints[i] = cell.strength;
  }

  return { positions, speeds, phases, sizes, rainHints };
}

function rainParticleCells() {
  // Cells that have rain in the selected time. Empty means "no rain" (or no
  // rain data), and callers must draw nothing.
  const frames = rainPreview?.frames ?? [];
  if (frames.length === 0) return [];
  const frame0 = frames[0];
  const frame1 = frames[1] ?? frame0;
  const width = frame0.shape.x;
  const height = frame0.shape.y;
  const cells = [];

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const strength0 = (frame0.values[index] ?? 0) / 255;
      const strength1 = (frame1.values[index] ?? 0) / 255;
      const strength = THREE.MathUtils.lerp(strength0, strength1, currentWeatherAlpha);
      if (strength <= 0.014) continue;
      const top0 = (frame0.top?.[index] ?? 0) / 255;
      const top1 = (frame1.top?.[index] ?? 0) / 255;
      cells.push({
        x,
        y,
        width,
        height,
        strength,
        topRatio: THREE.MathUtils.lerp(top0, top1, currentWeatherAlpha),
        weight: 0.05 + strength * strength * 3.8,
      });
    }
  }

  return cells;
}

async function loadRainPreview() {
  try {
    const response = await fetch(weatherUrl("rain-preview.json"), { cache: "no-store" });
    if (!response.ok) throw new Error(`HRRR rain preview request failed: ${response.status}`);
    const payload = await response.json();
    // One rain frame per forecast frame of the cycle, in the same order.
    const rainFrames = payload.frames ?? [];
    const frame0 = rainFrames[weatherFramePair.index] ?? rainFrames[0];
    if (!frame0) throw new Error("HRRR rain preview has no frames");
    const frame1 = rainFrames[weatherFramePair.index + 1] ?? frame0;
    return {
      texture0: createRainPreviewTexture(frame0),
      texture1: createRainPreviewTexture(frame1),
      topTexture0: createRainTopTexture(frame0),
      topTexture1: createRainTopTexture(frame1),
      frames: [frame0, frame1],
    };
  } catch (error) {
    console.warn("HRRR rain preview unavailable.", error);
    return null;
  }
}

function createRainPreviewTexture(frame) {
  const width = frame.shape.x;
  const height = frame.shape.y;
  const values = new Uint8Array(frame.values);
  const texture = new THREE.DataTexture(values, width, height, THREE.RedFormat, THREE.UnsignedByteType);
  texture.colorSpace = THREE.NoColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

function createRainTopTexture(frame) {
  const width = frame.shape.x;
  const height = frame.shape.y;
  const values = new Uint8Array(frame.top ?? new Array(width * height).fill(0));
  const texture = new THREE.DataTexture(values, width, height, THREE.RedFormat, THREE.UnsignedByteType);
  texture.colorSpace = THREE.NoColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

function createEmptyRainTexture() {
  const texture = new THREE.DataTexture(new Uint8Array([0]), 1, 1, THREE.RedFormat, THREE.UnsignedByteType);
  texture.colorSpace = THREE.NoColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function cropToggleInputs() {
  return [...document.querySelectorAll("#cropGroup input[data-crop-category]")];
}

// Fill in everything in the page chrome that depends on the active region:
// document title, region switcher, and the per-crop toggles.
function setupRegionUi() {
  document.title = activeRegion.title;
  container.setAttribute("aria-label", `3D terrain model of the ${activeRegion.name} region`);

  const select = document.getElementById("regionSelect");
  if (select) {
    select.replaceChildren(
      ...Object.values(regions).map((entry) => {
        const option = document.createElement("option");
        option.value = entry.id;
        option.textContent = entry.name;
        option.selected = entry.id === activeRegion.id;
        return option;
      }),
    );
    select.addEventListener("change", () => {
      const url = new URL(window.location.href);
      url.searchParams.set("region", select.value);
      window.location.assign(url);
    });
  }

  const stationLabel = document.getElementById("stationNetworkLabel");
  if (stationLabel) stationLabel.textContent = `${activeRegion.stationNetwork} stations`;

  const cropGroup = document.getElementById("cropGroup");
  if (cropGroup) {
    cropGroup.replaceChildren(
      ...activeRegion.cropCategories.map((category) => {
        const row = document.createElement("label");
        row.className = "control-row";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = true;
        input.dataset.cropCategory = category.id;
        const text = document.createElement("span");
        const swatch = document.createElement("i");
        swatch.style.background = category.swatch;
        text.append(swatch, category.label);
        row.append(input, text);
        return row;
      }),
    );
  }
}

function addScaleLabels() {
  const label = document.querySelector(".map-label") || document.createElement("div");
  label.className = "map-label";
  label.textContent = `${activeRegion.stationNetwork} coordinates | ${mesonetStations.length} stations`;
  document.body.appendChild(label);
}

function bindControls() {
  const toolPanel = document.getElementById("toolPanel");
  const toolPanelToggle = document.getElementById("toolPanelToggle");
  weatherTimeSlider = document.getElementById("weatherTimeSlider");
  weatherTimeLabel = document.getElementById("weatherTimeLabel");
  syncWeatherTimeControl();

  toolPanelToggle.addEventListener("click", () => {
    const collapsed = !toolPanel.classList.contains("is-collapsed");
    toolPanel.classList.toggle("is-collapsed", collapsed);
    toolPanelToggle.setAttribute("aria-expanded", String(!collapsed));
    toolPanelToggle.setAttribute("aria-label", collapsed ? "Expand toolbar" : "Collapse toolbar");
    const body = toolPanel.querySelector(".tool-panel-body");
    if (body) {
      body.toggleAttribute("inert", collapsed);
      body.setAttribute("aria-hidden", String(collapsed));
    }
  });

  document.getElementById("viewOverview").addEventListener("click", () => {
    setCamera([0, 150, 210], [0, 0, 0]);
  });

  document.getElementById("viewLow").addEventListener("click", () => {
    setCamera(activeRegion.lowView.position, activeRegion.lowView.target, [0, 1, 0]);
    scheduleDetailPatchCheck();
  });

  document.getElementById("viewTop").addEventListener("click", () => {
    setCamera([0, 230, 6], [0, 0, 0]);
  });

  document.getElementById("toggleStations").addEventListener("change", (event) => {
    if (stationLayer) stationLayer.visible = event.target.checked;
  });

  document.getElementById("toggleCsbLayer").addEventListener("change", async (event) => {
    const toggle = event.target;
    if (toggle.checked && !csbLayer && !csbLayerLoading) {
      csbLayerLoading = true;
      try {
        csbLayer = await addCsbBoundaryLayer();
      } finally {
        csbLayerLoading = false;
      }
    }
    if (csbLayer) csbLayer.visible = toggle.checked;
    updateCropLayerVisibility();
  });

  document.getElementById("toggleCloudLayer").addEventListener("change", (event) => {
    if (cloudLayer) cloudLayer.visible = event.target.checked;
  });

  // Temperature and humidity share the ground, so only one shows at a time.
  const surfaceToggles = {
    temperature: document.getElementById("toggleTemperature"),
    humidity: document.getElementById("toggleHumidity"),
  };
  Object.entries(surfaceToggles).forEach(([mode, input]) => {
    input?.addEventListener("change", () => {
      if (input.checked) {
        Object.values(surfaceToggles).forEach((other) => {
          if (other && other !== input) other.checked = false;
        });
      }
      setSurfaceMode(input.checked ? mode : null);
    });
  });

  document.getElementById("togglePrecipLayer").addEventListener("change", (event) => {
    if (precipitationLayer) precipitationLayer.visible = event.target.checked;
  });

  document.getElementById("toggleWindLayer").addEventListener("change", (event) => {
    windAnimationEnabled = event.target.checked;
    if (windLayer) {
      windLayer.visible = event.target.checked;
    }
    if (!event.target.checked && statusText) {
      statusText.textContent = "Overview DEM + satellite texture";
    }
  });

  weatherTimeSlider?.addEventListener("input", (event) => {
    if (!weatherFrameTimes) return;
    const slider = event.target;
    const progress = Number(slider.value) / Math.max(1, Number(slider.max));
    selectedWeatherTimeMs = weatherFrameTimes.startMs
      + progress * (weatherFrameTimes.endMs - weatherFrameTimes.startMs);
    updateWeatherTimeLabel(selectedWeatherTimeMs);
    updateWeatherAlpha();
    if (windVolume) applyCloudWindProfile(windVolume);
    scheduleRainLayerRebuild();
    scheduleIsolineLabels();
  });

  cropToggleInputs().forEach((input) => {
    input.addEventListener("change", () => {
      updateCropLayerVisibility();
    });
  });

  controls.addEventListener("change", scheduleDetailPatchCheck);
}

const WEATHER_CHECK_MS = 60000;
// Every this many checks, ask the server whether a newer cycle is out.
const WEATHER_CYCLE_CHECK_EVERY = 5;

// Keeps an open page current: follows the clock, moves on to the next pair
// of frames when the hour turns, and picks up each new hourly cycle.
function startWeatherAutoRefresh() {
  let checks = 0;
  const check = async () => {
    if (document.hidden || weatherReloading) return;
    checks += 1;
    weatherReloading = true;
    try {
      const following = selectedWeatherTimeMs === null;
      let reload = weatherFrames.length >= 2 && currentWeatherFrameIndex() !== weatherFramePair.index;
      if (!reload && checks % WEATHER_CYCLE_CHECK_EVERY === 0) reload = await newerWeatherCycleReady();
      if (reload) {
        await reloadWeather();
      } else if (following) {
        // The blend between the two frames has moved on with the clock.
        syncWeatherTimeControl();
        if (windVolume) applyCloudWindProfile(windVolume);
        rebuildIsolineLabels();
        if (checks % WEATHER_CYCLE_CHECK_EVERY === 0 && rainPreviewHasRain()) rebuildRainLayer();
      }
    } catch (error) {
      console.warn("Weather refresh failed; keeping the current data.", error);
    } finally {
      weatherReloading = false;
    }
  };
  window.setInterval(check, WEATHER_CHECK_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    // Back from a hidden tab: look for a new cycle right away.
    checks = WEATHER_CYCLE_CHECK_EVERY - 1;
    check();
  });
}

async function newerWeatherCycleReady() {
  const response = await fetch(weatherUrl("latest.json"), { cache: "no-store" });
  if (!response.ok) return false;
  const latest = await response.json();
  if (!latest.cycle_id || latest.cycle_id === weatherCycleId) return false;
  if ((latest.frame_status ?? []).some((status) => status !== "prepared")) return false;
  // The rain preview is the last file the pipeline writes for a cycle: once
  // it belongs to the new cycle, every other file does too.
  const rainResponse = await fetch(weatherUrl("rain-preview.json"), { cache: "no-store" });
  if (!rainResponse.ok) return false;
  const rain = await rainResponse.json();
  return (rain.frames ?? []).every(
    (frame) => !frame.source || frame.source.includes(`/${latest.cycle_id}/`),
  );
}

// Load the frames for the current time and swap them in. Everything is
// downloaded first; if any of it fails the scene keeps what it shows and the
// next check tries again.
async function reloadWeather() {
  const previous = {
    frames: weatherFrames,
    cycleId: weatherCycleId,
    pair: weatherFramePair,
    times: weatherFrameTimes,
    status: weatherStatusText?.textContent,
  };

  let cloud;
  let wind;
  let rain;
  let surface;
  try {
    await loadWeatherManifest();
    [cloud, wind, rain, surface] = await Promise.all([
      loadCloudVolume(),
      loadWindVolume(),
      loadRainPreview(),
      loadSurfaceFields(),
    ]);
    if (!rain) throw new Error("HRRR rain preview unavailable");
  } catch (error) {
    weatherFrames = previous.frames;
    weatherCycleId = previous.cycleId;
    weatherFramePair = previous.pair;
    weatherFrameTimes = previous.times;
    if (weatherStatusText && previous.status) weatherStatusText.textContent = previous.status;
    [cloud?.texture0, cloud?.texture1, wind?.windTexture].forEach((texture) => texture?.dispose());
    throw error;
  }

  // From here to the end nothing awaits, so no frame is drawn half-swapped.
  const checked = (id, fallback) => document.getElementById(id)?.checked ?? fallback;

  if (cloudLayer) {
    scene.remove(cloudLayer);
    disposeObjectTree(cloudLayer);
  }
  if (cloudVolumeMaterial) {
    cloudVolumeMaterial.uniforms.volumeMap0.value?.dispose();
    cloudVolumeMaterial.uniforms.volumeMap1.value?.dispose();
  }
  cloudHalfRes?.target.dispose();
  cloudHalfRes = null;
  cloudVolumeMaterial = null;
  const cloudVisible = checked("toggleCloudLayer", cloudLayer?.visible ?? true);
  cloudLayer = new THREE.Group();
  cloudLayer.name = "HRRR cloud preview";
  showVolumeCloud(cloudLayer, cloud);
  cloudLayer.visible = cloudVisible;

  if (windLayer) {
    scene.remove(windLayer);
    disposeObjectTree(windLayer);
  }
  windVolume?.windTexture?.dispose();
  windFlowSystem = null;
  windVolume = wind;
  const windVisible = checked("toggleWindLayer", windLayer?.visible ?? false);
  windLayer = new THREE.Group();
  windLayer.name = "HRRR wind flow";
  addWindVolumeTrails(windLayer, windVolume);
  windLayer.visible = windVisible;
  scene.add(windLayer);

  if (rainPreview) {
    [rainPreview.texture0, rainPreview.texture1, rainPreview.topTexture0, rainPreview.topTexture1]
      .forEach((texture) => texture?.dispose());
  }
  rainPreview = rain;
  setSurfaceData(surface);

  updateWeatherAlpha();
  applyCloudWindProfile(windVolume);
  rebuildRainLayer();
  syncWeatherTimeControl();
}

// ---- 2 m temperature / humidity ------------------------------------------
// The field is mixed into the ground materials' base colour (terrain and
// detail patch alike), so it follows the relief exactly and adds no geometry.

const SURFACE_FIELDS = {
  temperature: {
    key: "temperature_c10",
    // Blue (cold) to red (warm).
    stops: ["#313695", "#74add1", "#ffffbf", "#f46d43", "#a50026"],
    // Stored as tenths of a degree Celsius; shown in Fahrenheit.
    toDisplay: (stored) => (stored / 10) * 1.8 + 32,
    // The range follows the data so local contrasts show, never narrower
    // than this many degrees.
    minSpan: 8,
    lineStep: 2,
    lineText: (level) => `${level}°`,
    label: (value) => `${Math.round(value)}°F (${Math.round((value - 32) / 1.8)}°C)`,
  },
  humidity: {
    key: "humidity_pct",
    // Brown (dry) to teal (humid).
    stops: ["#8c510a", "#d8b365", "#f5f5f5", "#5ab4ac", "#01665e"],
    toDisplay: (stored) => stored,
    fixedRange: [0, 100],
    lineStep: 5,
    lineText: (level) => `${level}%`,
    label: (value) => `${Math.round(value)}%`,
  },
};
const SURFACE_OPACITY = 0.5;

function createSurfaceTexture(bytes, width, height) {
  const texture = new THREE.DataTexture(bytes, width, height, THREE.RedFormat, THREE.UnsignedByteType);
  texture.colorSpace = THREE.NoColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

// Shared by every ground material, so one update reaches them all.
const surfaceUniforms = {
  surfaceMap0: { value: createSurfaceTexture(new Uint8Array([0]), 1, 1) },
  surfaceMap1: { value: createSurfaceTexture(new Uint8Array([0]), 1, 1) },
  surfaceBlend: { value: 0 },
  surfaceOpacity: { value: 0 },
  surfaceStops: { value: SURFACE_FIELDS.temperature.stops.map((hex) => new THREE.Color(hex)) },
  contourOpacity: { value: 1 },
  // Red channel is 1 over the sea (the region's water mask); the field is
  // only drawn on land.
  surfaceSeaMask: { value: createSurfaceTexture(new Uint8Array([0]), 1, 1) },
  // Display values (degrees F, percent) at texture values 0 and 1.
  surfaceRange: { value: new THREE.Vector2(0, 1) },
  // Spacing of the isolines, in display units.
  surfaceStep: { value: 1 },
};

function applySurfaceTint(material) {
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, surfaceUniforms);
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vSurfaceUv;")
      .replace(
        "#include <project_vertex>",
        `#include <project_vertex>
        vec4 surfaceWorld = modelMatrix * vec4(transformed, 1.0);
        vSurfaceUv = vec2(
          surfaceWorld.x / ${terrainWidth.toFixed(1)} + 0.5,
          0.5 - surfaceWorld.z / ${terrainDepth.toFixed(1)}
        );`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
        varying vec2 vSurfaceUv;
        uniform float contourOpacity;
        uniform sampler2D surfaceSeaMask;
        uniform vec2 surfaceRange;
        uniform float surfaceStep;
        uniform sampler2D surfaceMap0;
        uniform sampler2D surfaceMap1;
        uniform float surfaceBlend;
        uniform float surfaceOpacity;
        uniform vec3 surfaceStops[5];`,
      )
      .replace(
        "#include <map_fragment>",
        `#include <map_fragment>
        float surfaceLand = 1.0 - smoothstep(0.35, 0.65, texture2D(surfaceSeaMask, vSurfaceUv).r);
        if (surfaceOpacity > 0.0 && surfaceLand > 0.0) {
          float surfaceValue = mix(
            texture2D(surfaceMap0, vSurfaceUv).r,
            texture2D(surfaceMap1, vSurfaceUv).r,
            surfaceBlend
          );
          float surfaceScaled = clamp(surfaceValue, 0.0, 1.0) * 4.0;
          vec3 surfaceColor = surfaceStops[0];
          surfaceColor = mix(surfaceColor, surfaceStops[1], clamp(surfaceScaled, 0.0, 1.0));
          surfaceColor = mix(surfaceColor, surfaceStops[2], clamp(surfaceScaled - 1.0, 0.0, 1.0));
          surfaceColor = mix(surfaceColor, surfaceStops[3], clamp(surfaceScaled - 2.0, 0.0, 1.0));
          surfaceColor = mix(surfaceColor, surfaceStops[4], clamp(surfaceScaled - 3.0, 0.0, 1.0));
          diffuseColor.rgb = mix(diffuseColor.rgb, surfaceColor, surfaceOpacity * surfaceLand);

          // Isolines of the shown field: a thin line every surfaceStep, a
          // stronger one every fifth.
          if (contourOpacity > 0.0) {
            float minorLevel = mix(surfaceRange.x, surfaceRange.y, surfaceValue) / surfaceStep;
            float majorLevel = minorLevel / 5.0;
            float minorWidth = max(fwidth(minorLevel), 0.00001);
            float majorWidth = max(fwidth(majorLevel), 0.00001);
            // Distance to the nearest line in pixels; lines fade out where
            // they would sit closer together than a few pixels.
            float minorLine = (1.0 - smoothstep(0.0, 1.0, abs(fract(minorLevel - 0.5) - 0.5) / minorWidth))
              * (1.0 - smoothstep(0.2, 0.5, minorWidth));
            float majorLine = (1.0 - smoothstep(0.0, 1.5, abs(fract(majorLevel - 0.5) - 0.5) / majorWidth))
              * (1.0 - smoothstep(0.2, 0.5, majorWidth));
            float contour = max(minorLine * 0.5, majorLine * 0.85) * contourOpacity * surfaceLand;
            // Dark lines on the pale middle of the colour scale, light elsewhere.
            float surfaceLuma = dot(surfaceColor, vec3(0.2126, 0.7152, 0.0722));
            vec3 lineColor = vec3(1.0 - smoothstep(0.4, 0.6, surfaceLuma));
            diffuseColor.rgb = mix(diffuseColor.rgb, lineColor, contour);
          }
        }`,
      );
  };
}

async function loadSurfaceFields() {
  try {
    const response = await fetch(weatherUrl("surface.json"), { cache: "no-store" });
    if (!response.ok) throw new Error(`HRRR surface fields request failed: ${response.status}`);
    const payload = await response.json();
    // One frame per forecast frame of the cycle, in the same order.
    const frames = payload.frames ?? [];
    const frame0 = frames[weatherFramePair.index] ?? frames[0];
    if (!frame0) throw new Error("HRRR surface fields have no frames");
    return { frames: [frame0, frames[weatherFramePair.index + 1] ?? frame0] };
  } catch (error) {
    console.warn("HRRR temperature/humidity unavailable.", error);
    return null;
  }
}

// The sea part of the water mask, read back once for label placement and
// for the colour range. u runs west to east, v south to north.
let seaMaskPixels = null;
function isSeaAt(u, v) {
  const image = vectorWaterMaskTexture?.image;
  if (!image) return false;
  if (!seaMaskPixels) {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = Math.max(1, Math.round((512 * image.height) / image.width));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    seaMaskPixels = context.getImageData(0, 0, canvas.width, canvas.height);
  }
  const { width, height, data } = seaMaskPixels;
  const px = Math.min(width - 1, Math.max(0, Math.floor(u * width)));
  const py = Math.min(height - 1, Math.max(0, Math.floor((1 - v) * height)));
  return data[(py * width + px) * 4] > 127;
}

function setSurfaceData(data) {
  surfaceData = data;
  refreshSurfaceLayer();
}

function setSurfaceMode(mode) {
  surfaceMode = mode;
  refreshSurfaceLayer();
}

// Rebuild the two textures and the legend for the selected field.
function refreshSurfaceLayer() {
  const legend = document.getElementById("surfaceLegend");
  const field = SURFACE_FIELDS[surfaceMode];
  if (!field || !surfaceData) {
    surfaceUniforms.surfaceOpacity.value = 0;
    if (legend) legend.hidden = true;
    removeIsolineLabels();
    return;
  }

  const frames = surfaceData.frames.map((frame) => frame[field.key].map(field.toDisplay));
  const { x: width, y: height } = surfaceData.frames[0].shape;
  let [low, high] = field.fixedRange ?? [Infinity, -Infinity];
  if (!field.fixedRange) {
    // Only land is drawn, so only land sets the range (the sea is often far
    // warmer or colder and would flatten the colours on land).
    const land = frames[0].map((_, index) => !isSeaAt(
      ((index % width) + 0.5) / width,
      (Math.floor(index / width) + 0.5) / height,
    ));
    const useAll = !land.some(Boolean);
    frames.forEach((values) => values.forEach((value, index) => {
      if (!useAll && !land[index]) return;
      if (value < low) low = value;
      if (value > high) high = value;
    }));
    low = Math.floor(low);
    high = Math.ceil(high);
    const missing = field.minSpan - (high - low);
    if (missing > 0) {
      low -= Math.floor(missing / 2);
      high += Math.ceil(missing / 2);
    }
  }

  ["surfaceMap0", "surfaceMap1"].forEach((name, index) => {
    const bytes = Uint8Array.from(frames[index], (value) => Math.round(clamp01((value - low) / (high - low)) * 255));
    surfaceUniforms[name].value.dispose();
    surfaceUniforms[name].value = createSurfaceTexture(bytes, width, height);
  });
  surfaceUniforms.surfaceStops.value = field.stops.map((hex) => new THREE.Color(hex));
  surfaceUniforms.surfaceOpacity.value = SURFACE_OPACITY;
  surfaceUniforms.surfaceRange.value.set(low, high);
  surfaceUniforms.surfaceStep.value = field.lineStep;
  rebuildIsolineLabels();

  if (legend) {
    legend.hidden = false;
    document.getElementById("surfaceLegendBar").style.background = `linear-gradient(90deg, ${field.stops.join(", ")})`;
    document.getElementById("surfaceLegendMin").textContent = field.label(low);
    document.getElementById("surfaceLegendMid").textContent = field.label((low + high) / 2);
    document.getElementById("surfaceLegendMax").textContent = field.label(high);
  }
}

// ---- Numbers on the isolines ----------------------------------------------
// The shader draws the lines; their numbers are found here on the same grid
// and drawn as one Points object (a single draw call) from a small atlas.

const ISOLINE_LABEL_PX = 30;
const ISOLINE_LABEL_MAX = 90;
let isolineLabels = null;
let isolineLabelTimer = 0;

function scheduleIsolineLabels() {
  window.clearTimeout(isolineLabelTimer);
  isolineLabelTimer = window.setTimeout(rebuildIsolineLabels, 80);
}

function removeIsolineLabels() {
  if (!isolineLabels) return;
  scene.remove(isolineLabels);
  isolineLabels.geometry.dispose();
  isolineLabels.material.uniforms.atlas.value.dispose();
  isolineLabels.material.dispose();
  isolineLabels = null;
}

// Where each line level crosses the grid, thinned so numbers keep apart.
function findIsolineLabelSpots(values, width, height, step) {
  const sameLevelGap = Math.max(8, width * 0.16);
  const anyLevelGap = Math.max(4, width * 0.07);
  const margin = 2;
  const spots = [];

  const consider = (x, y, from, to) => {
    // A steep change packs the lines too tightly to carry a number.
    if (Math.abs(to - from) > step * 1.5) return null;
    const first = Math.ceil(Math.min(from, to) / step);
    const last = Math.floor(Math.max(from, to) / step);
    if (first > last || from === to) return null;
    const level = first * step;
    return { level, along: (level - from) / (to - from), x, y };
  };
  const accept = (x, y, level) => {
    if (spots.length >= ISOLINE_LABEL_MAX) return;
    if (x < margin || y < margin || x > width - 1 - margin || y > height - 1 - margin) return;
    if (isSeaAt((x + 0.5) / width, (y + 0.5) / height)) return;
    for (const spot of spots) {
      const gap = spot.level === level ? sameLevelGap : anyLevelGap;
      if (Math.hypot(spot.x - x, spot.y - y) < gap) return;
    }
    spots.push({ x, y, level });
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const here = values[y * width + x];
      if (x + 1 < width) {
        const crossing = consider(x, y, here, values[y * width + x + 1]);
        if (crossing) accept(x + crossing.along, y, crossing.level);
      }
      if (y + 1 < height) {
        const crossing = consider(x, y, here, values[(y + 1) * width + x]);
        if (crossing) accept(x, y + crossing.along, crossing.level);
      }
    }
  }
  return spots;
}

function createIsolineAtlas(levels, format) {
  const cell = 128;
  const canvas = document.createElement("canvas");
  canvas.width = cell * levels.length;
  canvas.height = cell;
  const context = canvas.getContext("2d");
  context.font = "700 52px system-ui, -apple-system, 'Segoe UI', sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.lineJoin = "round";
  levels.forEach((level, index) => {
    const x = cell * index + cell / 2;
    context.lineWidth = 12;
    context.strokeStyle = "rgba(6, 14, 20, 0.9)";
    context.strokeText(format(level), x, cell / 2);
    context.fillStyle = "#ffffff";
    context.fillText(format(level), x, cell / 2);
  });
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function rebuildIsolineLabels() {
  removeIsolineLabels();
  const field = SURFACE_FIELDS[surfaceMode];
  if (!field || !surfaceData || !scene || surfaceUniforms.contourOpacity.value === 0) return;

  // The field as the shader blends it right now, in display units.
  const { x: width, y: height } = surfaceData.frames[0].shape;
  const first = surfaceData.frames[0][field.key];
  const second = surfaceData.frames[1][field.key];
  const blend = currentWeatherAlpha;
  const values = new Float32Array(width * height);
  for (let index = 0; index < values.length; index += 1) {
    values[index] = field.toDisplay(first[index] + (second[index] - first[index]) * blend);
  }

  const spots = findIsolineLabelSpots(values, width, height, field.lineStep);
  if (spots.length === 0) return;
  const levels = [...new Set(spots.map((spot) => spot.level))].sort((a, b) => a - b);

  const positions = new Float32Array(spots.length * 3);
  const cells = new Float32Array(spots.length);
  spots.forEach((spot, index) => {
    // Grid values sit at cell centres; rows run south to north.
    const x = ((spot.x + 0.5) / width - 0.5) * terrainWidth;
    const z = (0.5 - (spot.y + 0.5) / height) * terrainDepth;
    const { lon, lat } = mapProjection.toGeo(x, z);
    positions[index * 3] = x;
    positions[index * 3 + 1] = mapProjection.heightAt(lon, lat) + 0.5;
    positions[index * 3 + 2] = z;
    cells[index] = levels.indexOf(spot.level);
  });

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("cell", new THREE.BufferAttribute(cells, 1));
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      atlas: { value: createIsolineAtlas(levels, field.lineText) },
      cellCount: { value: levels.length },
      pointSize: { value: ISOLINE_LABEL_PX * renderer.getPixelRatio() },
    },
    vertexShader: `
      attribute float cell;
      uniform float pointSize;
      varying float vCell;
      void main() {
        vCell = cell;
        gl_PointSize = pointSize;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D atlas;
      uniform float cellCount;
      varying float vCell;
      void main() {
        vec2 uv = vec2((vCell + gl_PointCoord.x) / cellCount, 1.0 - gl_PointCoord.y);
        vec4 texel = texture2D(atlas, uv);
        if (texel.a < 0.05) discard;
        gl_FragColor = texel;
      }
    `,
  });
  isolineLabels = new THREE.Points(geometry, material);
  isolineLabels.frustumCulled = false;
  // Above the ground and fields, below the clouds.
  isolineLabels.renderOrder = 4;
  scene.add(isolineLabels);
}

function scheduleRainLayerRebuild() {
  window.clearTimeout(rainLayerRebuildTimer);
  rainLayerRebuildTimer = window.setTimeout(rebuildRainLayer, 80);
}

function rebuildRainLayer() {
  if (!precipitationLayer) return;
  const visible = document.getElementById("togglePrecipLayer")?.checked ?? precipitationLayer.visible;
  scene.remove(precipitationLayer);
  disposeObjectTree(precipitationLayer);
  precipitationSystem = null;
  rainFlowSystem = null;
  precipitationLayer = addWeatherParticleLayer();
  precipitationLayer.visible = visible;
}

function disposeObjectTree(root) {
  root.traverse((object) => {
    object.geometry?.dispose?.();
    if (Array.isArray(object.material)) {
      object.material.forEach((material) => material.dispose?.());
    } else {
      object.material?.dispose?.();
    }
  });
}

function createEmptyCloudWindProfile() {
  return Array.from({ length: 40 }, () => new THREE.Vector2(0, 0));
}

function applyCloudWindProfile(volume) {
  if (!cloudVolumeMaterial?.uniforms?.cloudWindProfile) return;
  const profile = createLayerMeanWindProfile(volume);
  cloudVolumeMaterial.uniforms.cloudWindProfile.value = profile;
  cloudVolumeMaterial.uniforms.cloudWindLayerCount.value = profile.length;
  cloudVolumeMaterial.uniforms.cloudWindMap.value = volume.windTexture;
  cloudVolumeMaterial.uniforms.hasCloudWindVolume.value = Boolean(volume.windTexture);
}

function createLayerMeanWindProfile(volume) {
  const shape = volume.frame0.meta.shape;
  const profile = createEmptyCloudWindProfile();
  const layerCells = shape.x * shape.y;
  const layerCount = Math.min(shape.z, profile.length);
  const alpha = currentWeatherAlpha;

  for (let iz = 0; iz < layerCount; iz += 1) {
    let sumU = 0;
    let sumV = 0;
    const base = iz * layerCells;
    for (let index = 0; index < layerCells; index += 1) {
      sumU += THREE.MathUtils.lerp(volume.frame0.u[base + index], volume.frame1.u[base + index], alpha);
      sumV += THREE.MathUtils.lerp(volume.frame0.v[base + index], volume.frame1.v[base + index], alpha);
    }
    const meanU = sumU / layerCells;
    const meanV = sumV / layerCells;
    profile[iz].set(meanU, -meanV);
  }

  return profile;
}

function updateCloudAnimation() {
  if (!cloudVolumeMaterial?.uniforms?.cloudTime) return;
  const elapsed = (performance.now() - cloudAnimationStart) / 1000;
  const alpha = updateWeatherAlpha();
  cloudVolumeMaterial.uniforms.cloudTime.value = elapsed;
  cloudVolumeMaterial.uniforms.cloudAlpha.value = alpha;
  cloudVolumeMaterial.uniforms.cloudAdvectionSeconds.value = weatherFrameDurationSeconds();
}

function updateWeatherParticles() {
  if (!precipitationSystem?.material?.uniforms) return;

  const elapsed = (performance.now() - cloudAnimationStart) / 1000;
  precipitationSystem.material.uniforms.time.value = elapsed;
  precipitationSystem.material.uniforms.rainAlpha.value = currentWeatherAlpha;
  if (precipitationSystem.streakMaterial?.uniforms) {
    precipitationSystem.streakMaterial.uniforms.time.value = elapsed;
    precipitationSystem.streakMaterial.uniforms.rainAlpha.value = currentWeatherAlpha;
  }

  if (windVolume) {
    const wind = sampleWindVolume(windVolume, 0, windVolumeBaseY + windVolumeHeight * 0.38, 0);
    precipitationSystem.material.uniforms.wind.value.set(
      clamp(wind.x * 0.34, -2.4, 2.4),
      clamp(wind.z * 0.34, -2.4, 2.4),
    );
    if (precipitationSystem.streakMaterial?.uniforms?.wind) {
      precipitationSystem.streakMaterial.uniforms.wind.value.set(
        clamp(wind.x * 0.26, -1.8, 1.8),
        clamp(wind.z * 0.26, -1.8, 1.8),
      );
    }
    if (rainFlowSystem) {
      rainFlowSystem.wind.set(clamp(wind.x * 0.24, -1.6, 1.6), clamp(wind.z * 0.24, -1.6, 1.6));
    }
  }

  updateRainFieldAnimation();
}

function updateRainFieldAnimation() {
  if (!rainFlowSystem) return;

  const elapsed = (performance.now() - rainFlowSystem.startedAt) / 1000;
  const halfWidth = terrainWidth * 0.5;
  const halfDepth = terrainDepth * 0.5;
  const wind = rainFlowSystem.wind;
  const trailLength = rainFlowSystem.trailLength;
  const tailDivisor = Math.max(1, trailLength - 1);
  const samples = rainFlowSystem.samples;
  const positions = rainFlowSystem.positions;
  const floatsPerTrail = (trailLength - 1) * 6;
  const baseY = 1.4;

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    const base = index * floatsPerTrail;
    const topY = clamp(8 + sample.strength * 14, 10, 22);
    const span = topY - baseY;
    const head = topY - ((elapsed * sample.speed * 15 + sample.phase * span) % span);
    const trailRise = 0.6 + sample.strength * 1.8;
    const phaseBase = elapsed * 1.7 + sample.phase * 6.28;
    let visible = true;

    for (let step = 0; step < trailLength; step += 1) {
      const tail = step / tailDivisor;
      const y = head + tail * trailRise;
      const curve = Math.sin(phaseBase + tail * 1.4) * 0.05;
      const x = sample.x - wind.x * tail * 0.18 + sample.drift * curve;
      const z = sample.z - wind.y * tail * 0.18 + curve * 0.2;

      if (x < -halfWidth || x > halfWidth || z < -halfDepth || z > halfDepth) {
        visible = false;
        break;
      }

      if (step > 0) {
        const prevOffset = base + (step - 1) * 6 + 3;
        positions[prevOffset] = x;
        positions[prevOffset + 1] = y;
        positions[prevOffset + 2] = z;
      }
      if (step < trailLength - 1) {
        const offset = base + step * 6;
        positions[offset] = x;
        positions[offset + 1] = y;
        positions[offset + 2] = z;
      }
    }

    // Collapse an off-map trail to zero-length segments, which draw nothing.
    if (!visible) positions.fill(0, base, base + floatsPerTrail);
  }

  rainFlowSystem.positionAttribute.needsUpdate = true;
}

function updateWeatherAlpha() {
  const frameDurationMs = weatherFrameTimes
    ? Math.max(1, weatherFrameTimes.endMs - weatherFrameTimes.startMs)
    : 3600000;
  const nowMs = selectedWeatherTimeMs ?? Date.now();
  const rawAlpha = weatherFrameTimes
    ? (nowMs - weatherFrameTimes.startMs) / frameDurationMs
    : 0;
  currentWeatherAlpha = clamp(rawAlpha, 0, 1);
  surfaceUniforms.surfaceBlend.value = currentWeatherAlpha;
  if (weatherFrameTimes && weatherTimeLabel) {
    updateWeatherTimeLabel(clamp(nowMs, weatherFrameTimes.startMs, weatherFrameTimes.endMs));
  }
  return currentWeatherAlpha;
}

function weatherFrameDurationSeconds() {
  if (!weatherFrameTimes) return 3600;
  return Math.max(1, weatherFrameTimes.endMs - weatherFrameTimes.startMs) / 1000;
}

function updateCropLayerVisibility() {
  if (!csbLayer) return;
  const enabled = new Set(
    cropToggleInputs()
      .filter((input) => input.checked)
      .map((input) => input.dataset.cropCategory),
  );

  csbLayer.children.forEach((child) => {
    const category = child.userData.cropCategory ?? "other";
    child.visible = enabled.has(category);
  });
}

function scheduleDetailPatchCheck() {
  window.clearTimeout(detailCheckTimer);
  detailCheckTimer = window.setTimeout(checkDetailPatch, 450);
}

async function checkDetailPatch() {
  if (detailPatchLoading || !terrainSampler) return;

  const distance = camera.position.distanceTo(controls.target);
  if (distance > 90) {
    if (statusText.textContent.startsWith("Detail satellite")) {
      statusText.textContent = "Overview DEM + satellite texture";
    }
    return;
  }

  const center = mapProjection.toGeo(controls.target.x, controls.target.z);
  const quantizedLon = Math.round(center.lon / 0.04) * 0.04;
  const quantizedLat = Math.round(center.lat / 0.03) * 0.03;
  const bounds = clampDetailBounds(quantizedLon, quantizedLat);
  const key = `${bounds.west.toFixed(3)},${bounds.south.toFixed(3)},${bounds.east.toFixed(3)},${bounds.north.toFixed(3)}`;
  if (key === detailPatchKey) return;

  detailPatchLoading = true;
  detailPatchKey = key;

  try {
    const texture = useNaipImagery
      ? await loadNaipTexture(bounds, {
          width: 2048,
          height: 1460,
          statusPrefix: "Loading detail NAIP",
        })
      : await loadSatelliteTexture(bounds, detailSatelliteZoom, {
          width: 2048,
          height: 1365,
          statusPrefix: "Loading detail satellite",
        });
    if (detailPatch) {
      scene.remove(detailPatch);
      detailPatch.geometry.dispose();
      detailPatch.material.map?.dispose();
      detailPatch.userData.cropMasks?.forEach((tex) => tex.dispose?.());
      detailPatch.material.dispose();
    }
    detailPatch = buildDetailPatch(bounds, texture);
    scene.add(detailPatch);
    statusText.textContent = useNaipImagery
      ? "Detail NAIP imagery"
      : `Detail satellite zoom ${detailSatelliteZoom}`;
  } catch (error) {
    console.warn("Detail satellite patch failed.", error);
    statusText.textContent = "Overview DEM + satellite texture";
    detailPatchKey = "";
  } finally {
    detailPatchLoading = false;
  }
}

function clampDetailBounds(centerLon, centerLat) {
  const halfLon = detailLonSpan / 2;
  const halfLat = detailLatSpan / 2;
  let west = centerLon - halfLon;
  let east = centerLon + halfLon;
  let south = centerLat - halfLat;
  let north = centerLat + halfLat;

  if (west < region.west) {
    east += region.west - west;
    west = region.west;
  }
  if (east > region.east) {
    west -= east - region.east;
    east = region.east;
  }
  if (south < region.south) {
    north += region.south - south;
    south = region.south;
  }
  if (north > region.north) {
    south -= north - region.north;
    north = region.north;
  }

  return {
    west: clamp(west, region.west, region.east),
    east: clamp(east, region.west, region.east),
    south: clamp(south, region.south, region.north),
    north: clamp(north, region.south, region.north),
  };
}

function buildDetailPatch(bounds, texture) {
  const southwest = mapProjection.toWorld(bounds.west, bounds.south);
  const northeast = mapProjection.toWorld(bounds.east, bounds.north);
  const width = Math.abs(northeast.x - southwest.x);
  const depth = Math.abs(northeast.z - southwest.z);
  const geometry = new THREE.PlaneGeometry(width, depth, 80, 54);
  geometry.rotateX(-Math.PI / 2);

  const positions = geometry.attributes.position;
  const uvs = geometry.attributes.uv;
  const centerX = (southwest.x + northeast.x) / 2;
  const centerZ = (southwest.z + northeast.z) / 2;
  const heightValues = new Array(positions.count);
  const columns = 81;
  const rows = 55;

  for (let i = 0; i < positions.count; i += 1) {
    const x = positions.getX(i) + centerX;
    const z = positions.getZ(i) + centerZ;
    const { lon, lat } = mapProjection.toGeo(x, z);
    const { u, v } = mapProjection.toUv(lon, lat, bounds);
    heightValues[i] = mapProjection.heightAt(lon, lat) + 0.09;
    uvs.setXY(i, u, v);
  }

  smoothHeights(heightValues, columns, rows, 3);

  for (let i = 0; i < positions.count; i += 1) {
    positions.setY(i, heightValues[i]);
  }

  geometry.computeVertexNormals();
  uvs.needsUpdate = true;

  const lonRange = region.east - region.west;
  const latRange = region.north - region.south;
  const offsetX = (bounds.west - region.west) / lonRange;
  const offsetY = (bounds.south - region.south) / latRange;
  const repeatX = (bounds.east - bounds.west) / lonRange;
  const repeatY = (bounds.north - bounds.south) / latRange;

  const cropMask = (sourceTexture) => {
    if (!sourceTexture) return null;
    const clone = sourceTexture.clone();
    clone.needsUpdate = true;
    clone.offset.set(offsetX, offsetY);
    clone.repeat.set(repeatX, repeatY);
    return clone;
  };

  if (!waterNormalTexture) waterNormalTexture = buildWaterNormalTexture();
  const clearcoatMap = cropMask(vectorWaterMaskTexture);
  const clearcoatRoughnessMap = cropMask(vectorWaterRoughnessTexture);
  const specularIntensityMap = cropMask(vectorWaterMaskTexture);
  const roughnessMap = cropMask(vectorWaterRoughnessTexture);

  const material = new THREE.MeshPhysicalMaterial({
    map: texture,
    roughnessMap,
    roughness: 0.92,
    metalness: 0,
    envMapIntensity: 0.42,
    clearcoatMap,
    clearcoat: clearcoatMap ? 0.72 : 0.08,
    clearcoatRoughnessMap,
    clearcoatRoughness: 0.34,
    clearcoatNormalMap: waterNormalTexture,
    clearcoatNormalScale: new THREE.Vector2(0.28, 0.28),
    specularIntensityMap,
    specularIntensity: specularIntensityMap ? 0.55 : 1.0,
    specularColor: 0xc8d8e6,
    color: 0xffffff,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  applySurfaceTint(material);
  const patch = new THREE.Mesh(geometry, material);
  patch.position.set(centerX, 0, centerZ);
  patch.receiveShadow = true;
  patch.userData.cropMasks = [clearcoatMap, clearcoatRoughnessMap, specularIntensityMap, roughnessMap].filter(Boolean);
  return patch;
}

function setCamera(position, target, up = [0, 1, 0]) {
  camera.up.set(...up);
  camera.position.set(...position);
  controls.target.set(...target);
  camera.lookAt(controls.target);
  controls.update();
}

function resize() {
  if (!renderer || !camera) return;
  const { clientWidth, clientHeight } = container;
  camera.aspect = clientWidth / clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(clientWidth, clientHeight, false);
  if (composer) {
    composer.setSize(clientWidth, clientHeight);
  }
  resizeHalfResClouds();
  updateDirectionLabels();
}

// While nobody is interacting the scene only drifts slowly, so draw it at
// about 30 fps; any input brings back the display's full rate at once.
const IDLE_AFTER_MS = 1500;
const IDLE_FRAME_MS = 1000 / 30;
let lastInteractionTime = performance.now();

function markInteraction() {
  lastInteractionTime = performance.now();
}

// Rain drops and wind trails move several times their own width per frame at
// 30 fps, which reads as flicker, so they keep the full frame rate.
function fastAnimationVisible() {
  return Boolean((precipitationSystem && precipitationLayer?.visible) || windLayer?.visible);
}

function animate() {
  requestAnimationFrame(animate);
  const now = performance.now();
  // The 2 ms slack keeps a 60 Hz display on every second frame despite
  // timer jitter.
  if (
    now - lastInteractionTime > IDLE_AFTER_MS &&
    now - lastFrameTime < IDLE_FRAME_MS - 2 &&
    !fastAnimationVisible()
  ) {
    return;
  }
  const delta = (now - lastFrameTime) / 1000;
  lastFrameTime = now;
  updateAtmosphere((now - cloudAnimationStart) / 1000);

  envBakeTimer += delta;
  if (envBakeTimer > 2.5) {
    envBakeTimer = 0;
    refreshEnvironment(false);
  }

  updateShadowMap(delta);
  controls.update();
  updateDirectionLabels();
  updateCloudAnimation();
  updateWeatherParticles();
  updateWindAnimation();
  renderHalfResClouds();
  if (composer) {
    composer.render();
  } else {
    renderer.render(scene, camera);
  }
}

function updateDirectionLabels() {
  if (!directionLabels || !camera || !container) return;
  const { clientWidth: width, clientHeight: height } = container;
  if (!width || !height) return;

  const center = worldToScreen(0, 0, 0, width, height);
  const directions = {
    north: worldToScreen(0, 0, -terrainDepth * 0.48, width, height),
    south: worldToScreen(0, 0, terrainDepth * 0.48, width, height),
    east: worldToScreen(terrainWidth * 0.48, 0, 0, width, height),
    west: worldToScreen(-terrainWidth * 0.48, 0, 0, width, height),
  };
  const radius = Math.min(width, height) * 0.46;
  const margin = 28;

  Object.entries(directions).forEach(([key, point]) => {
    const label = directionLabels[key];
    if (!label) return;
    let dx = point.x - center.x;
    let dy = point.y - center.y;
    const length = Math.hypot(dx, dy);
    if (length < 0.001) return;
    dx /= length;
    dy /= length;
    const left = clamp(width * 0.5 + dx * radius, margin, width - margin).toFixed(1);
    const top = clamp(height * 0.5 + dy * radius, margin, height - margin).toFixed(1);
    // Skip the style writes (and the layout they trigger) while the camera is still.
    const placement = `${left},${top}`;
    if (label.dataset.placement === placement) return;
    label.dataset.placement = placement;
    label.style.left = `${left}px`;
    label.style.top = `${top}px`;
  });
}

const worldToScreenScratch = new THREE.Vector3();
function worldToScreen(x, y, z, width, height) {
  const projected = worldToScreenScratch.set(x, y, z).project(camera);
  return {
    x: (projected.x * 0.5 + 0.5) * width,
    y: (-projected.y * 0.5 + 0.5) * height,
  };
}

