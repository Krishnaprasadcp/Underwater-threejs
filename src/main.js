import * as THREE from "three";
import {
  WebGPURenderer,
  MeshStandardNodeMaterial,
  MeshPhysicalNodeMaterial,
  VolumeNodeMaterial,
  RenderPipeline,
  MeshBasicNodeMaterial,
} from "three/webgpu";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { ImprovedNoise } from "three/examples/jsm/math/ImprovedNoise.js";
import { godrays } from "three/examples/jsm/tsl/display/GodraysNode.js";
import { bilateralBlur } from "three/examples/jsm/tsl/display/BilateralBlurNode.js";
import {
  Fn,
  positionLocal,
  positionWorld,
  cameraPosition,
  time,
  vec2,
  vec3,
  sin,
  mix,
  color,
  float,
  dot,
  normalWorld,
  texture,
  screenUV,
  pass,
  texture3D,
  frameId,
  uniform,
  min,
  perspectiveDepthToViewZ,
  cameraNear,
  cameraFar,
  instanceIndex,
} from "three/tsl";
import Stats from "stats.js";
import { FlyControls, TransformControls } from "three/examples/jsm/Addons.js";
import Flame from "./flame";

// ─────────────────────────────────────────────
// Renderer
// ─────────────────────────────────────────────
const canvas = document.createElement("canvas");
document.body.appendChild(canvas);

const renderer = new WebGPURenderer({
  canvas,
  antialias: true,
  powerPreference: "high-performance",
});
await renderer.init();
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x00060f);

const stats = new Stats();
stats.showPanel(0);
document.body.appendChild(stats.dom);

const camera = new THREE.PerspectiveCamera(
  55,
  window.innerWidth / window.innerHeight,
  0.1,
  200,
);
camera.position.set(0, 10, 150);
scene.add(camera);

const flyControls = new FlyControls(camera, renderer.domElement);
flyControls.movementSpeed = 10;
flyControls.lookSpeed = 0.1;
flyControls.rollSpeed = 0.1;
flyControls.autoForward = false;
flyControls.dragToLook = false;

// ─────────────────────────────────────────────
// Lights
// The god-ray point light MUST be a PointLight (godrays() requires it)
// Position it above the water surface
// ─────────────────────────────────────────────
const ambient = new THREE.AmbientLight(0x204060, 3.5);
scene.add(ambient);

const sunLightPos = new THREE.Vector3(0, 18, 4);

// Visible sphere so godrays has an occluder source to raymarch from
const sunSphereMat = new THREE.MeshBasicMaterial({ color: 0x88ccff });
const sunSphere = new THREE.Mesh(
  new THREE.SphereGeometry(0.6, 16, 16),
  sunSphereMat,
);
sunSphere.position.copy(sunLightPos);
scene.add(sunSphere);
sunSphere.castShadow = false;
sunSphere.receiveShadow = false;

// The actual light used by godrays — warm white so shaft color is natural sunlight
// (the post tint in composite turns them blue for underwater look)
const godRayLight = new THREE.PointLight(0xffffff, 2000);
godRayLight.position.copy(sunLightPos);
godRayLight.castShadow = true;
godRayLight.shadow.bias = -0.00001;
godRayLight.shadow.mapSize.set(2048, 2048);
scene.add(godRayLight);

// Directional light from above to illuminate seabed and plants
const sunFillLight = new THREE.DirectionalLight(0x66aaff, 2.5);
sunFillLight.position.set(10, 20, 10);
scene.add(sunFillLight);

// Soft fill from below
const fillLight = new THREE.PointLight(0x004488, 5.0, 100);
fillLight.position.set(0, -20, 0);
scene.add(fillLight);

const listener = new THREE.AudioListener();
camera.add(listener);

const sound = new THREE.Audio(listener);

export let isSceneStarted = false;
const startScreen = document.getElementById("start-screen");
const startBtn = document.getElementById("start-btn");
const loadingContainer = document.getElementById("loading-container");
const loadingBar = document.getElementById("loading-bar");
const loadingText = document.getElementById("loading-text");

THREE.DefaultLoadingManager.onProgress = function ( url, itemsLoaded, itemsTotal ) {
  if (loadingBar && loadingText) {
      const progress = (itemsLoaded / itemsTotal) * 100;
      loadingBar.style.width = progress + '%';
      loadingText.innerText = `Loading Assets... ${Math.round(progress)}%`;
  }
};

THREE.DefaultLoadingManager.onLoad = function ( ) {
  if (loadingContainer && startBtn) {
      loadingContainer.style.display = 'none';
      startBtn.style.display = 'inline-flex';
  }
};

if (startBtn) {
  startBtn.addEventListener("click", () => {
    isSceneStarted = true;
    startScreen.style.opacity = "0";
    setTimeout(() => {
      startScreen.style.display = "none";
    }, 800);

    if (sound.buffer && !sound.isPlaying) {
      sound.play();
    }
  });
}

const audioLoader = new THREE.AudioLoader();

audioLoader.load("/bgAudio.mp3", (buffer) => {
  sound.setBuffer(buffer);
  sound.setLoop(true);
  sound.setVolume(0.5);
  if (isSceneStarted && !sound.isPlaying) {
    sound.play();
  }
});

// ─────────────────────────────────────────────
// Caustic texture
// ─────────────────────────────────────────────
const causticMap = new THREE.TextureLoader().load("/Caustic_Free.jpg");
causticMap.wrapS = causticMap.wrapT = THREE.RepeatWrapping;
causticMap.colorSpace = THREE.SRGBColorSpace;

// ─────────────────────────────────────────────
// TRIPLANAR CAUSTICS — HORIZONTAL ONLY (XZ plane)
// FIX: Only sample causticMap using world XZ coords.
// No YZ or XY sampling → removes all vertical stripes.
// Two layers scrolling in opposite directions → interference pattern.
// ─────────────────────────────────────────────
const triplanarCaustics = Fn(({ causticTex, worldScale, speed, intensity }) => {
  const xz = positionWorld.xz.mul(worldScale);
  const t1 = time.mul(speed);
  const t2 = time.mul(speed.negate().mul(0.7));

  // Layer 1: scrolls one direction
  const uv1 = xz.add(t1);
  // Layer 2: scrolls opposite with slight Y offset to break symmetry
  const uv2 = xz.add(vec2(t2, t2.mul(0.6)));

  const c1 = texture(causticTex, uv1).r;
  const c2 = texture(causticTex, uv2).r;

  // min() of two layers → sharp bright caustic lines (physically accurate)
  const caustic = min(c1, c2).mul(2.2).clamp(0, 1);

  // Only on upward-facing surfaces — zero on walls/vertical faces
  const upWeight = normalWorld.y.clamp(0, 1).pow(0.8);

  return color(0x00ccff).mul(caustic).mul(upWeight).mul(intensity);
});

const plantSway = Fn(({ speed, strength }) => {
  const pos = positionLocal;

  // Pseudo-random values per instance based on world position
  // We use fract(sin(dot(pos, magic_numbers)) * large_number)
  const rand1 = sin(dot(positionWorld.xz, vec2(12.9898, 78.233)))
    .mul(43758.5453)
    .fract();
  const rand2 = sin(dot(positionWorld.zx, vec2(39.346, 11.135)))
    .mul(23421.631)
    .fract();

  // Randomize speed per plant (from 0.7x to 1.3x)
  const randomSpeed = speed.mul(rand1.mul(0.6).add(0.7));
  const t = time.mul(randomSpeed);

  // Sway more at top, zero at base
  const heightFactor = pos.y.max(0).clamp(0, 2).mul(0.5);

  // Phase offset using world position
  const phase = positionWorld.xz.mul(0.15);

  // Randomize direction and scale of sway per plant
  // rand2 is 0 to 1 -> map to -0.5 to 1.5 to create directional bias
  const dirBiasX = rand2.mul(2.0).sub(0.5);
  const dirBiasZ = rand1.mul(2.0).sub(0.5);

  const swayX = sin(t.add(phase.x))
    .mul(strength)
    .mul(heightFactor)
    .mul(dirBiasX);
  const swayZ = sin(t.mul(1.1).add(phase.y))
    .mul(strength)
    .mul(heightFactor)
    .mul(dirBiasZ);

  return vec3(pos.x.add(swayX), pos.y, pos.z.add(swayZ));
});

// ─────────────────────────────────────────────
// FISH ANIMATION (Procedural TSL)
// ─────────────────────────────────────────────
const fishWiggle = Fn(({ speed, strength, waveLength }) => {
  const pos = positionLocal;

  // Use instanceIndex so each fish wiggles out of phase
  const t = time.mul(speed).add(instanceIndex.toFloat().mul(0.1));

  // Create a sine wave that travels along the Z axis of the fish.
  // We scale the wiggle by pos.z so the tail bends more than the head.
  // (Assuming the model is oriented along Z, which is standard for GLB).
  const bendFactor = pos.z.abs().add(0.2); // Prevents head from being completely stiff
  const wiggle = sin(t.add(pos.z.mul(waveLength)))
    .mul(strength)
    .mul(bendFactor);

  return vec3(pos.x.add(wiggle), pos.y, pos.z);
});

// ─────────────────────────────────────────────
// FAKE GOD RAYS (Stylized Geometry Shafts)
// ─────────────────────────────────────────────
function createFakeGodRays() {
  const group = new THREE.Group();

  // Tapered cylinder: small top, wide bottom
  const rayGeo = new THREE.CylinderGeometry(0.2, 15.0, 80, 16, 1, true);
  rayGeo.translate(0, -50, 0); // Move pivot to the top so we can rotate from the surface

  const rayAlpha = Fn(() => {
    const pos = positionLocal;

    // Vertical fade: stronger at top (y=0), fades out as it goes deeper (y approaches -100)
    // Div(60.0) means it fades to zero by local y = -60 (which is world y = -60 since group is at y=0)
    const vertical = pos.y.abs().div(30.0).oneMinus().clamp(0, 1).pow(0.5);

    // Subtle movement/shimmer
    const shimmer = sin(time.mul(0.6).add(positionWorld.x.mul(0.1)))
      .mul(0.15)
      .add(0.85);

    // Fresnel-like fade on edges to simulate volumetric softness
    const viewDir = cameraPosition.sub(positionWorld).normalize();
    const fresnel = dot(normalWorld, viewDir).abs().pow(0.02);

    return vertical.mul(shimmer).mul(fresnel).mul(0.02);
  });

  const rayMat = new MeshBasicNodeMaterial({
    color: new THREE.Color(0xffffff),
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  rayMat.colorNode = color(0xccf0ff).mul(rayAlpha());

  for (let i = 0; i < 4; i++) {
    const ray = new THREE.Mesh(rayGeo, rayMat);
    ray.position.set(
      (Math.random() - 0.5) * 4,
      5.0, // Start slightly above water
      (Math.random() - 0.5) * 4,
    );

    // Make them point mostly straight down towards the statue
    ray.rotation.x = (Math.random() - 0.5) * 0.1;
    ray.rotation.z = (Math.random() - 0.5) * 0.1;

    // ray.scale.setScalar(0.8 + Math.random() * 1.5);
    group.add(ray);
  }

  // Move the entire group to be directly over the statue
  group.position.set(-2.382, 5, -10.944);

  return group;
}
const stylizedGodRays = createFakeGodRays();
scene.add(stylizedGodRays);

// ─────────────────────────────────────────────
// SEEDED PRNG — deterministic placement every load
// ─────────────────────────────────────────────
function mulberry32(seed) {
  let s = seed | 0;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─────────────────────────────────────────────
// FISH SCHOOL MANAGER
// ─────────────────────────────────────────────
export const fishSchools = [];

function loadFishSchool(url, count, config) {
  new GLTFLoader().load(url, (gltf) => {
    const meshes = [];
    gltf.scene.traverse((child) => {
      if (child.isMesh && child.geometry) meshes.push(child);
    });
    // Pick the largest mesh by vertex count
    const mesh = meshes.sort(
      (a, b) =>
        b.geometry.attributes.position.count -
        a.geometry.attributes.position.count,
    )[0];

    if (mesh) {
      const geometry = mesh.geometry;
      const material = new MeshStandardNodeMaterial();

      if (mesh.material.map) material.colorNode = texture(mesh.material.map);
      else material.color.copy(mesh.material.color);

      material.roughness = 0.5;

      // We apply the custom procedural swimming animation to the vertices
      material.positionNode = fishWiggle({
        speed: float(config.wiggleSpeed || 15.0),
        strength: float(config.wiggleStrength || 0.1),
        waveLength: float(config.waveLength || 2.0),
      });

      const instancedMesh = new THREE.InstancedMesh(geometry, material, count);
      instancedMesh.castShadow = true;
      instancedMesh.receiveShadow = true;

      const dummy = new THREE.Object3D();
      const fishData = [];
      const fishRng = mulberry32(config.seed || 12345);

      for (let i = 0; i < count; i++) {
        let x, y, z;
        if (config.type === "dense") {
          // Tight ball of fish
          x = config.centerX + (fishRng() - 0.5) * config.radius;
          y = config.centerY + (fishRng() - 0.5) * (config.radius * 0.4);
          z = config.centerZ + (fishRng() - 0.5) * config.radius;
        } else {
          // Scattered everywhere
          x = (fishRng() - 0.5) * 450;
          y = SEABED_Y + 3.0 + fishRng() * (Math.abs(SEABED_Y) - 8.0); // Spread across depth
          z = (fishRng() - 0.5) * 450;
        }

        // Clamp Y to be well below the surface
        y = Math.min(y, -3.0);

        const speed = config.baseSpeed + (fishRng() - 0.5) * config.speedVar;
        const scale = config.baseScale * (0.8 + fishRng() * 0.4);

        fishData.push({
          position: new THREE.Vector3(x, y, z),
          speed: speed,
          scale: scale,
          angleY: fishRng() * Math.PI * 2,
          targetAngleY: 0,
          turnTimer: fishRng() * 5,
        });

        dummy.position.set(x, y, z);
        dummy.scale.set(scale, scale, scale);
        dummy.rotation.y = fishData[i].angleY;
        dummy.updateMatrix();
        instancedMesh.setMatrixAt(i, dummy.matrix);
      }

      scene.add(instancedMesh);
      fishSchools.push({
        mesh: instancedMesh,
        data: fishData,
        config: config,
      });
    }
  });
}

// 1. Dense school of fish (like the reference picture)
// loadFishSchool("/underwater/school_of_fish.glb", 250, {
//   type: "dense",
//   centerX: 0,
//   centerY: -3,
//   centerZ: 0,
//   radius: 8.0,
//   baseScale: 0.8,
//   baseSpeed: 2.0,
//   speedVar: 0.5,
//   wiggleSpeed: 18.0,
//   wiggleStrength: 0.15,
//   waveLength: 3.0,
// });

// 2. Spread out Clown Fish
loadFishSchool("/clown_fish.glb", 100, {
  type: "scattered",
  baseScale: 1.8,
  baseSpeed: 1.5,
  speedVar: 0.5,
  wiggleSpeed: 12.0,
  wiggleStrength: 0.1,
  waveLength: 2.5,
  seed: 55123,
});

// 3. Spread out Rainbow Fish
loadFishSchool("/fish_rainbow_animated.glb", 120, {
  type: "scattered",
  baseScale: 2.2,
  baseSpeed: 1.8,
  speedVar: 0.6,
  wiggleSpeed: 14.0,
  wiggleStrength: 0.12,
  waveLength: 2.5,
  seed: 77321,
});

// ─────────────────────────────────────────────
// SEABED (Sandy ground with noise displacement)
// ─────────────────────────────────────────────
const SEABED_Y = -35;
const perlin = new ImprovedNoise();

const sandGeo = new THREE.PlaneGeometry(500, 500, 200, 200);
sandGeo.rotateX(-Math.PI / 2);
const sandPos = sandGeo.attributes.position;
// Store per-vertex height for rock placement later
const seabedHeights = new Map();
for (let i = 0; i < sandPos.count; i++) {
  const x = sandPos.getX(i),
    z = sandPos.getZ(i);
  const h =
    perlin.noise(x * 0.05, 0, z * 0.05) * 2.5 +
    perlin.noise(x * 0.15, 0, z * 0.15) * 1.0;
  sandPos.setY(i, h);
  seabedHeights.set(`${Math.round(x)},${Math.round(z)}`, h);
}
sandGeo.computeVertexNormals();

const sandMat = new MeshStandardNodeMaterial({
  color: 0x7a6545,
  roughness: 0.95,
  metalness: 0.0,
});
sandMat.emissiveNode = triplanarCaustics({
  causticTex: causticMap,
  worldScale: float(0.04),
  speed: float(0.02),
  intensity: float(0.2),
});

const sand = new THREE.Mesh(sandGeo, sandMat);
sand.position.y = SEABED_Y;
sand.receiveShadow = true;
scene.add(sand);

// ─────────────────────────────────────────────
// ROCKS — properly seated on the seabed
// ─────────────────────────────────────────────
function getSeabedHeight(x, z) {
  // Sample the perlin noise at the exact same frequency as the sand mesh
  return (
    perlin.noise(x * 0.05, 0, z * 0.05) * 2.5 +
    perlin.noise(x * 0.15, 0, z * 0.15) * 1.0
  );
}
const GLOBAL_ROCK_SCALE = 2.0;
function makeRock(wx, wz, scaleXZ, scaleY, rotY, seed) {
  const geo = new THREE.IcosahedronGeometry(1, 2);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i),
      y = pos.getY(i),
      z = pos.getZ(i);
    const n = perlin.noise(
      x * 1.8 + seed,
      y * 1.8 + seed * 0.7,
      z * 1.8 + seed * 1.3,
    );
    const len = Math.sqrt(x * x + y * y + z * z) || 1;
    const f = 1 + n * 0.4;
    pos.setXYZ(i, (x / len) * f, (y / len) * f, (z / len) * f);
  }
  geo.computeVertexNormals();

  const brightness = 0.15 + Math.random() * 0.1;
  const mat = new MeshStandardNodeMaterial({
    color: new THREE.Color().setHSL(0.58, 0.15, brightness),
    roughness: 0.88,
    metalness: 0.05,
  });
  mat.emissiveNode = triplanarCaustics({
    causticTex: causticMap,
    worldScale: float(0.16),
    speed: float(0.07),
    intensity: float(0.2),
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.rotation.y = rotY;

  // Sit the rock ON the seabed: SEABED_Y + noise height + half scale
  const groundH = getSeabedHeight(wx, wz);
  mesh.position.set(wx, SEABED_Y + groundH + scaleY * 0.45, wz);
  mesh.scale.set(
    scaleXZ * GLOBAL_ROCK_SCALE,
    scaleY * GLOBAL_ROCK_SCALE,
    scaleXZ * (0.85 + Math.random() * 0.3) * GLOBAL_ROCK_SCALE,
  );
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);
}

// Varied rock clusters
const rocks = [
  [-3.5, -2, 1.2, 0.9, 0.4, 10],
  [-2.5, -2, 1.0, 0.75, 1.1, 20],
  [4.0, 1.5, 1.5, 1.1, 1.2, 30],
  [-6.5, -4, 2.2, 1.7, 2.1, 40],
  [7.0, -5, 0.9, 0.7, 0.8, 50],
  [1.2, -7, 2.6, 2.0, 3.0, 60],
  [-8.0, 3, 1.5, 1.1, 0.2, 70],
  [5.5, 6, 1.8, 1.3, 1.9, 80],
  [-2.0, 5, 0.8, 0.6, 2.5, 90],
  [9.0, -1, 1.6, 1.2, 0.6, 100],
  [-5.0, -8, 2.9, 2.2, 1.4, 110],
  [2.0, 9, 0.7, 0.5, 3.3, 120],
  [-9.0, 7, 2.0, 1.5, 0.9, 130],
  [3.5, -3.5, 1.3, 0.9, 2.0, 140],
  [-4.0, 0.5, 0.6, 0.5, 0.7, 150],
];
const ROCK_SPACING = 2.5;
rocks.forEach(([x, z, sxz, sy, ry, seed]) =>
  makeRock(x * ROCK_SPACING, z * ROCK_SPACING, sxz, sy, ry, seed),
);

const plantPositions = [];
function isOverlapping(x, z, minDistance = 2.0) {
  for (const pos of plantPositions) {
    const dx = pos.x - x;
    const dz = pos.z - z;
    if (Math.sqrt(dx * dx + dz * dz) < minDistance) return true;
  }
  return false;
}

// ─────────────────────────────────────────────
// PLANTS — Instanced clovers on the seabed
// ─────────────────────────────────────────────
new GLTFLoader().load("/clovers_plants.glb", (gltf) => {
  const model = gltf.scene;
  let mesh = null;
  model.traverse((child) => {
    if (child.isMesh && !mesh) mesh = child;
  });

  if (mesh) {
    const geometry = mesh.geometry;
    const material = new MeshStandardNodeMaterial();
    if (mesh.material.map) material.colorNode = texture(mesh.material.map);
    else material.color.copy(mesh.material.color);

    material.roughness = 0.8;
    material.emissiveNode = triplanarCaustics({
      causticTex: causticMap,
      worldScale: float(0.16),
      speed: float(0.07),
      intensity: float(0.2),
    });
    material.positionNode = plantSway({
      speed: float(1.2),
      strength: float(0.15),
    });

    const count = 150;
    const instancedMesh = new THREE.InstancedMesh(geometry, material, count);
    const dummy = new THREE.Object3D();
    const rng = mulberry32(10001);

    for (let i = 0; i < count; i++) {
      let x, z;
      let tries = 0;
      do {
        x = (rng() - 0.5) * 460;
        z = (rng() - 0.5) * 460;
        tries++;
      } while ((isOverlapping(x, z, 3.0) || isNearStatue(x, z)) && tries < 10);

      plantPositions.push({ x, z });
      const h = getSeabedHeight(x, z);

      dummy.position.set(x, SEABED_Y + h, z);
      dummy.rotation.y = rng() * Math.PI * 2;
      const s = 1.0 + rng() * 1.5;
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      instancedMesh.setMatrixAt(i, dummy.matrix);
    }

    instancedMesh.receiveShadow = true;
    instancedMesh.castShadow = true;
    scene.add(instancedMesh);
  }
});

// ─────────────────────────────────────────────
// PLANTS 2 — Marine plants
// ─────────────────────────────────────────────
new GLTFLoader().load("/marine_plant.glb", (gltf) => {
  const model = gltf.scene;
  let mesh = null;
  model.traverse((child) => {
    if (child.isMesh && !mesh) mesh = child;
  });

  if (mesh) {
    const geometry = mesh.geometry;
    const material = new MeshStandardNodeMaterial();
    if (mesh.material.map) material.colorNode = texture(mesh.material.map);
    else material.color.copy(mesh.material.color);

    material.roughness = 0.7;
    material.emissiveNode = triplanarCaustics({
      causticTex: causticMap,
      worldScale: float(0.16),
      speed: float(0.07),
      intensity: float(0.2),
    });
    material.positionNode = plantSway({
      speed: float(1.0),
      strength: float(0.2),
    });

    const count = 600;
    const instancedMesh = new THREE.InstancedMesh(geometry, material, count);
    const dummy = new THREE.Object3D();
    const rng = mulberry32(20002);

    for (let i = 0; i < count; i++) {
      let x, z;
      let tries = 0;
      do {
        x = (rng() - 0.5) * 450;
        z = (rng() - 0.5) * 450;
        tries++;
      } while ((isOverlapping(x, z, 3.0) || isNearStatue(x, z)) && tries < 10);

      plantPositions.push({ x, z });
      const h = getSeabedHeight(x, z);

      dummy.position.set(x, SEABED_Y + h, z);
      //   dummy.rotation.y = rng() * Math.PI * 2;
      const s = 1.8 + rng() * 2.5;
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      instancedMesh.setMatrixAt(i, dummy.matrix);
    }

    instancedMesh.receiveShadow = true;
    instancedMesh.castShadow = true;
    scene.add(instancedMesh);
  }
});

// ─────────────────────────────────────────────
// PLANTS 3 — Vines
// ─────────────────────────────────────────────
new GLTFLoader().load("/vines1.glb", (gltf) => {
  const meshes = [];
  gltf.scene.traverse((child) => {
    if (child.isMesh && child.geometry) meshes.push(child);
  });
  const mesh = meshes.sort(
    (a, b) =>
      b.geometry.attributes.position.count -
      a.geometry.attributes.position.count,
  )[0];

  if (mesh) {
    const geometry = mesh.geometry;
    const material = new MeshStandardNodeMaterial();
    if (mesh.material.map) material.colorNode = texture(mesh.material.map);
    else material.color.copy(mesh.material.color);

    material.roughness = 0.8;
    material.emissiveNode = triplanarCaustics({
      causticTex: causticMap,
      worldScale: float(0.16),
      speed: float(0.07),
      intensity: float(0.2),
    });
    material.positionNode = plantSway({
      speed: float(0.8),
      strength: float(0.25),
    });

    const count = 200;
    const instancedMesh = new THREE.InstancedMesh(geometry, material, count);
    const dummy = new THREE.Object3D();
    const rng = mulberry32(30003);

    for (let i = 0; i < count; i++) {
      let x, z;
      let tries = 0;
      do {
        x = (rng() - 0.5) * 460;
        z = (rng() - 0.5) * 460;
        tries++;
      } while ((isOverlapping(x, z, 3.0) || isNearStatue(x, z)) && tries < 10);

      plantPositions.push({ x, z });
      const h = getSeabedHeight(x, z);

      dummy.position.set(x, SEABED_Y + h, z);
      dummy.rotation.y = rng() * Math.PI * 2;
      const s = 4.0 + rng() * 5.0;
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      instancedMesh.setMatrixAt(i, dummy.matrix);
    }

    instancedMesh.receiveShadow = true;
    instancedMesh.castShadow = true;
    scene.add(instancedMesh);
  }
});

// ─────────────────────────────────────────────
// PLANTS 4 — Plants 2
// ─────────────────────────────────────────────
new GLTFLoader().load("/plants2.glb", (gltf) => {
  const meshes = [];
  gltf.scene.traverse((child) => {
    if (child.isMesh && child.geometry) meshes.push(child);
  });
  const mesh = meshes.sort(
    (a, b) =>
      b.geometry.attributes.position.count -
      a.geometry.attributes.position.count,
  )[0];

  if (mesh) {
    const geometry = mesh.geometry;
    const material = new MeshStandardNodeMaterial();
    if (mesh.material.map) material.colorNode = texture(mesh.material.map);
    else material.color.copy(mesh.material.color);

    material.roughness = 0.8;
    material.emissiveNode = triplanarCaustics({
      causticTex: causticMap,
      worldScale: float(0.16),
      speed: float(0.07),
      intensity: float(0.2),
    });
    material.positionNode = plantSway({
      speed: float(1.0),
      strength: float(0.2),
    });

    const count = 250;
    const instancedMesh = new THREE.InstancedMesh(geometry, material, count);
    const dummy = new THREE.Object3D();
    const rng = mulberry32(40004);

    for (let i = 0; i < count; i++) {
      let x, z;
      let tries = 0;
      do {
        x = (rng() - 0.5) * 460;
        z = (rng() - 0.5) * 460;
        tries++;
      } while ((isOverlapping(x, z, 3.0) || isNearStatue(x, z)) && tries < 10);

      plantPositions.push({ x, z });
      const h = getSeabedHeight(x, z);

      dummy.position.set(x, SEABED_Y + h, z);
      dummy.rotation.y = rng() * Math.PI * 2;
      const s = 1.8 + rng() * 2.2;
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      instancedMesh.setMatrixAt(i, dummy.matrix);
    }

    instancedMesh.receiveShadow = true;
    instancedMesh.castShadow = true;
    scene.add(instancedMesh);
  }
});
const transformControl = new TransformControls(camera, renderer.domElement);
scene.add(transformControl.getHelper());
//Statue
new GLTFLoader().load("/Marianne_Statue.glb", (gltf) => {
  const model = gltf.scene;
  model.scale.set(22, 22, 22);
  // transformControl.attach(model);
  model.position.set(-2.382, -35.61, -10.944);
  model.rotation.y = -Math.PI * 0.5;
  scene.add(model);
});

// ─────────────────────────────────────────────
// STATUE MAGICAL PARTICLES
// ─────────────────────────────────────────────
const statueParticleGroup = new THREE.Group();
statueParticleGroup.position.set(-2.382, -35.61, -10.944);
scene.add(statueParticleGroup);

const STATUE_PARTICLE_COUNT = 800;
const stGeo = new THREE.BufferGeometry();
const stPos = new Float32Array(STATUE_PARTICLE_COUNT * 3);
const stPhase = new Float32Array(STATUE_PARTICLE_COUNT);
const stSpeed = new Float32Array(STATUE_PARTICLE_COUNT);
const stColor = new Float32Array(STATUE_PARTICLE_COUNT * 3);

const color1 = new THREE.Color(0xff00ff); // Magenta
const color2 = new THREE.Color(0xaa00ff); // Purple
const color3 = new THREE.Color(0x00ffff); // Cyan
const color4 = new THREE.Color(0x00ff88); // Green
const color5 = new THREE.Color(0xff6600); // Orange
const color6 = new THREE.Color(0xffff00); // Yellow
const magicColors = [color1, color2, color3, color4, color5, color6];

for (let i = 0; i < STATUE_PARTICLE_COUNT; i++) {
  const r = 1.0 + Math.random() * 5.0; // Swirl radius
  const theta = Math.random() * Math.PI * 2;
  stPos[i * 3] = Math.cos(theta) * r;
  stPos[i * 3 + 1] = Math.random() * 40.0; // Height (up to surface ~35)
  stPos[i * 3 + 2] = Math.sin(theta) * r;

  stPhase[i] = Math.random() * Math.PI * 2;
  stSpeed[i] = 1.5 + Math.random() * 3.5;

  // Pick a random color from the magic palette
  const c = magicColors[Math.floor(Math.random() * magicColors.length)];

  stColor[i * 3] = c.r;
  stColor[i * 3 + 1] = c.g;
  stColor[i * 3 + 2] = c.b;
}

stGeo.setAttribute("position", new THREE.BufferAttribute(stPos, 3));
stGeo.setAttribute("phase", new THREE.BufferAttribute(stPhase, 1));
stGeo.setAttribute("speed", new THREE.BufferAttribute(stSpeed, 1));
stGeo.setAttribute("color", new THREE.BufferAttribute(stColor, 3));

// Glowing colorful particles — sizeAttenuation: false so size is in pixels (screen-space),
// making them consistently visible regardless of camera distance to the statue.
const statueParticleMat = new THREE.PointsMaterial({
  size: 4, // pixels (screen-space, consistent at any depth)
  sizeAttenuation: false, // ← THIS was the bug: without this, size=10 world-units
  //   at y=-35 depth looks microscopic
  transparent: true,
  opacity: 0.95,
  vertexColors: true,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});
const statueParticles = new THREE.Points(stGeo, statueParticleMat);
statueParticleGroup.add(statueParticles);
new GLTFLoader().load("/the_sword_in_the_stone.glb", (gltf) => {
  const model = gltf.scene;
  model.scale.set(10, 10, 10);
  // transformControl.attach(model);
  model.position.set(0.684, SEABED_Y - 0.15, -1.354);
  model.rotation.y = -Math.PI * 0.3;
  scene.add(model);
});

// ─────────────────────────────────────────────
// MAGICAL SWORD PARTICLES
// ─────────────────────────────────────────────
const swordParticleGroup = new THREE.Group();
swordParticleGroup.position.set(0.684, SEABED_Y - 0.15, -1.354);
scene.add(swordParticleGroup);

const SWORD_PARTICLE_COUNT = 450;
const sGeo = new THREE.BufferGeometry();
const sPos = new Float32Array(SWORD_PARTICLE_COUNT * 3);
const sPhase = new Float32Array(SWORD_PARTICLE_COUNT);
const sSpeed = new Float32Array(SWORD_PARTICLE_COUNT);

for (let i = 0; i < SWORD_PARTICLE_COUNT; i++) {
  const r = Math.random() * 2.0;
  const theta = Math.random() * Math.PI * 2;
  sPos[i * 3] = Math.cos(theta) * r;
  sPos[i * 3 + 1] = Math.random() * 6.0;
  sPos[i * 3 + 2] = Math.sin(theta) * r;
  sPhase[i] = Math.random() * Math.PI * 2;
  sSpeed[i] = 0.5 + Math.random() * 1.5;
}

sGeo.setAttribute("position", new THREE.BufferAttribute(sPos, 3));
sGeo.setAttribute("phase", new THREE.BufferAttribute(sPhase, 1));
sGeo.setAttribute("speed", new THREE.BufferAttribute(sSpeed, 1));

// Glowing blue-green particles
const swordParticleMat = new THREE.PointsMaterial({
  color: 0x00ffff,
  size: 0.2,
  transparent: true,
  opacity: 0.8,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});
const swordParticles = new THREE.Points(sGeo, swordParticleMat);
swordParticleGroup.add(swordParticles);

// Add a glowing light at the sword's position
const swordLight = new THREE.PointLight(0x00ffff, 2.5, 8);
swordLight.position.set(0, 2.0, 0);
swordParticleGroup.add(swordLight);
transformControl.addEventListener("dragging-changed", (gltf) => {
  const pos = transformControl.object.position;
  console.log(pos.x, pos.y, pos.z);
});

const STATUE_POS = new THREE.Vector3(-2.382, -35.61, -10.944);

const STATUE_CLEAR_RADIUS = 60;
function isNearStatue(x, z, radius = STATUE_CLEAR_RADIUS) {
  const dx = x - STATUE_POS.x;
  const dz = z - STATUE_POS.z;

  return Math.sqrt(dx * dx + dz * dz) < radius;
}
// ─────────────────────────────────────────────
// WATER SURFACE (DoubleSide so it's visible from below)
// ─────────────────────────────────────────────
const waterVertNode = Fn(() => {
  const pos = positionLocal.xyz;
  const t = time.mul(0.5);
  const w1 = sin(dot(pos.xz, vec2(0.6, 0.8)).mul(0.25).add(t)).mul(0.45);
  const w2 = sin(dot(pos.xz, vec2(-0.8, 0.6)).mul(0.4).add(t.mul(1.3))).mul(
    0.28,
  );
  const w3 = sin(pos.x.add(pos.z).mul(1.2).add(t.mul(1.9))).mul(0.12);
  return vec3(pos.x, pos.y.add(w1).add(w2).add(w3), pos.z);
});

const waterColorNode = Fn(() => {
  const viewDir = cameraPosition.sub(positionWorld).normalize();
  // Use abs() so backfaces get proper fresnel
  const nDotV = dot(normalWorld, viewDir).abs().clamp(0.001, 1);
  const fresnel = float(1).sub(nDotV).pow(5); // Sharper fresnel curve

  // Deep oceanic teal for the surface base
  const topColor = color(0x004a6e);
  // Bright cyan/teal for the underside base
  const bottomColor = color(0x007799);

  const isBelow = cameraPosition.y.lessThan(positionWorld.y);
  const baseColor = isBelow.select(bottomColor, topColor);

  // When looking from above, fresnel reflects the bright sky
  const skyReflection = color(0x99ddff);
  // When looking from below, fresnel reflects the dark water depths
  const deepReflection = color(0x001133);

  const reflectionColor = isBelow.select(deepReflection, skyReflection);

  return mix(baseColor, reflectionColor, fresnel);
});

const waterEmissiveNode = Fn(() => {
  const isBelow = cameraPosition.y.lessThan(positionWorld.y);
  // Add a nice glowing blue emissive ONLY when looking from below
  return isBelow.select(color(0x002244), color(0x000000));
});

const waterGeo = new THREE.PlaneGeometry(500, 500, 256, 256);
waterGeo.rotateX(-Math.PI / 2);

const waterMat = new MeshPhysicalNodeMaterial({
  ior: 1.33,
  roughness: 0.03,
  metalness: 0,
  transparent: true,
  opacity: 0.85,
  side: THREE.DoubleSide,
});
waterMat.positionNode = waterVertNode();
waterMat.colorNode = waterColorNode();
waterMat.emissiveNode = waterEmissiveNode();

const water = new THREE.Mesh(waterGeo, waterMat);
water.position.y = 0;
scene.add(water);

// ─────────────────────────────────────────────
// 3D NOISE TEXTURE for volumetric fog
// ─────────────────────────────────────────────
function createNoise3D(size = 64) {
  const data = new Uint8Array(size * size * size);
  const p = new ImprovedNoise();
  let i = 0;
  for (let z = 0; z < size; z++)
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++)
        data[i++] =
          128 + 127 * p.noise((x / size) * 6, (y / size) * 6, (z / size) * 6);
  const t = new THREE.Data3DTexture(data, size, size, size);
  t.format = THREE.RedFormat;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}
const noiseTex3D = createNoise3D(64);

// ─────────────────────────────────────────────
// VOLUMETRIC FOG
// ─────────────────────────────────────────────
const LAYER_VOL = 10;
const volLayer = new THREE.Layers();
volLayer.disableAll();
volLayer.enable(LAYER_VOL);

const volMat = new VolumeNodeMaterial();
volMat.steps = 40;
volMat.offsetNode = frameId.toFloat().mul(0.618033).fract();

volMat.scatteringNode = Fn(({ positionRay }) => {
  const drift = vec3(time.mul(0.007), float(0), time.mul(0.011));
  const s1 = texture3D(noiseTex3D, positionRay.add(drift).fract(), 0).r;
  const s2 = texture3D(
    noiseTex3D,
    positionRay.mul(1.6).add(drift.mul(1.4)).fract(),
    0,
  ).r;
  const density = s1.mul(s2).mul(2.0);
  // Fade toward top of volume so fog doesn't "cap" at the water surface visually
  const yFade = positionRay.y.oneMinus().clamp(0, 1).pow(0.5);
  return color(0x001830).mul(density.mul(yFade));
});

const volMesh = new THREE.Mesh(
  new THREE.BoxGeometry(500, Math.abs(SEABED_Y) + 2, 500),
  volMat,
);
volMesh.position.y = SEABED_Y / 2; // y: -SEABED_Y to 0
volMesh.layers.disableAll();
volMesh.layers.enable(LAYER_VOL);
scene.add(volMesh);

// ─────────────────────────────────────────────
// PARTICLES — floating plankton / dust
// ─────────────────────────────────────────────
const PARTICLE_COUNT = 3000;
const pGeo = new THREE.BufferGeometry();
const pPos = new Float32Array(PARTICLE_COUNT * 3);
const pPhase = new Float32Array(PARTICLE_COUNT);
for (let i = 0; i < PARTICLE_COUNT; i++) {
  pPos[i * 3] = (Math.random() - 0.5) * 500;
  pPos[i * 3 + 1] = SEABED_Y + Math.random() * Math.abs(SEABED_Y);
  pPos[i * 3 + 2] = (Math.random() - 0.5) * 500;
  pPhase[i] = Math.random() * Math.PI * 2;
}
pGeo.setAttribute("position", new THREE.BufferAttribute(pPos, 3));
pGeo.setAttribute("phase", new THREE.BufferAttribute(pPhase, 1));

const particleMat = new THREE.PointsMaterial({
  color: 0x99ddff,
  size: 0.65,
  sizeAttenuation: false,
  transparent: true,
  opacity: 0.5,
  depthWrite: false,
});
const particles = new THREE.Points(pGeo, particleMat);
scene.add(particles);

//FlameSetup
const flame = Flame(scene);

// ─────────────────────────────────────────────
// SCREEN-SPACE UNDERWATER OVERLAY
// Only active when camera.y < 0 (underwater)
// Caustic shimmer: purely horizontal UV (no vertical tiling)
// ─────────────────────────────────────────────
const uCameraY = uniform(camera.position.y);
const uCameraPos = uniform(camera.position);

const underwaterOverlay = (sceneTexture, fogTexture) =>
  Fn(() => {
    const depth = uCameraY.negate().max(0);
    const amt = depth.div(Math.abs(SEABED_Y)).clamp(0, 1);

    // Radial vignette (darker at edges)
    const uv2 = screenUV.sub(0.5).mul(2.0);
    const vignette = uv2.dot(uv2).clamp(0, 1);

    // Distance fog: convert non-linear depth buffer to linear distance
    const nonLinearDepth = scenePassDepth.sample(screenUV);
    const viewZ = perspectiveDepthToViewZ(
      nonLinearDepth,
      cameraNear,
      cameraFar,
    );
    const distance = viewZ.negate();

    // Make water feel dense: fog starts closer (5 units) and gets opaque faster (150 units), using an exponential curve
    const distanceFog = distance.sub(5.0).div(150.0).clamp(0, 1).pow(1.5);

    // Combine vignette with distance fog
    const fogMix = amt.mul(vignette.mul(0.3).add(distanceFog)).clamp(0, 1);

    // Realistic depth colors: Cyan/Turquoise near surface, Dark Navy near seabed
    const deepColor = color(0x000814);
    const shallowColor = color(0x006699);
    const waterFogColor = mix(shallowColor, deepColor, amt);

    // ── Refraction (UV Distortion) ──
    const t = time.mul(1.5);
    const distortOffset = vec2(
      sin(screenUV.y.mul(10.0).add(t)).mul(0.003),
      sin(screenUV.x.mul(8.0).add(t.mul(0.8))).mul(0.003),
    ).mul(amt); // Only distort when underwater

    const distortedUV = screenUV.add(distortOffset);

    // Sample the scene color and fog with the new UV
    const distortedScene = sceneTexture.sample(distortedUV);
    const distortedFog = fogTexture.sample(distortedUV);

    const fogged = mix(distortedScene.add(distortedFog), waterFogColor, fogMix);

    // ── Caustic shimmer: HORIZONTAL bands only ──
    // Multiply U by a small number (wide), V by a large number (short) -> Horizontal Stripes!
    const cUV1 = vec2(
      screenUV.x.mul(0.3).add(time.mul(0.05)),
      screenUV.y.mul(3.0).add(time.mul(0.07)),
    );
    const cUV2 = vec2(
      screenUV.x.mul(0.28).sub(time.mul(0.06)),
      screenUV.y.mul(2.5).add(time.mul(0.05)),
    );
    const shimmer = min(
      texture(causticMap, cUV1).r,
      texture(causticMap, cUV2).r,
    )
      .mul(amt)
      .mul(0.22);

    return fogged.add(color(0x00aaff).mul(shimmer));
  })();

// ─────────────────────────────────────────────
// POST-PROCESSING PIPELINE
// Using Three.js built-in godrays() from GodraysNode.js
// (same API as the reference HTML you provided)
// ─────────────────────────────────────────────
const renderPipeline = new RenderPipeline(renderer);

const scenePass = pass(scene, camera);
const scenePassColor = scenePass.getTextureNode("output");
const scenePassDepth = scenePass.getTextureNode("depth");

// Volumetric fog depth link
volMat.depthNode = scenePassDepth;

// Volumetric pass (separate layer)
const volPass = pass(scene, camera, { depthBuffer: false, samples: 0 });
volPass.setLayers(volLayer);

// ── GOD RAYS ─────────────────────────────────
// godrays() takes: depth texture, camera, light (must be PointLight)
// This uses the actual Three.js raymarched implementation
const godraysPass = godrays(scenePassDepth, camera, godRayLight);
const godraysColor = godraysPass.getTextureNode();

// Blur the rays for a softer glow
const blurredGodRays = bilateralBlur(godraysColor).getTextureNode();

// ── COMPOSITE ────────────────────────────────

// 1. Scene + volumetric fog
const withFog = scenePass.add(volPass);

// 2. Underwater overlay FIRST — establishes the deep blue base.
//    Must happen before god rays so the blue tint isn't washed out.
const withUnderwater = underwaterOverlay(
  scenePass.getTextureNode(),
  volPass.getTextureNode(),
);

// 3. God rays — tinted blue so they match water, dimmed strongly when submerged.
//    Above water  → full intensity blue-tinted shafts (×1.4)
//    Underwater   → subtle dim shafts only (max ×0.25), not grey flooding
const underwaterAmt = uCameraY.negate().max(0).div(15.0).clamp(0, 1);
const rayScale = underwaterAmt.oneMinus().mul(1.4).add(underwaterAmt.mul(0.22));

const tintedRays = blurredGodRays
  .mul(color(0x3388bb)) // grey → deep cyan-blue
  .mul(rayScale);

const finalOutput = withUnderwater.add(tintedRays);

renderPipeline.outputNode = finalOutput;

// ─────────────────────────────────────────────
// RESIZE
// ─────────────────────────────────────────────
window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// ─────────────────────────────────────────────
// ANIMATE
// ─────────────────────────────────────────────
const timer = new THREE.Timer();

const animate = (elapsed) => {
  stats.begin();

  if (isSceneStarted) {
    flyControls.update(0.016);
  }

  // Apply bounds to camera position
  camera.position.x = Math.max(-250, Math.min(250, camera.position.x));
  camera.position.z = Math.max(-250, Math.min(250, camera.position.z));

  const seabedH = getSeabedHeight(camera.position.x, camera.position.z);
  const minHeight = SEABED_Y + seabedH + 1.0;
  camera.position.y = Math.max(minHeight, Math.min(10.0, camera.position.y));

  const t = (elapsed || 0) * 0.001;
  // Drift particles upward, wrap at surface
  const pos = particles.geometry.attributes.position;
  const phase = particles.geometry.attributes.phase;
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    const newY = pos.getY(i) + Math.sin(t + phase.getX(i)) * 0.001 + 0.0004;
    pos.setY(i, newY > 0.3 ? SEABED_Y + 0.2 + Math.random() * 0.3 : newY);
  }
  pos.needsUpdate = true;
  uCameraY.value = camera.position.y;

  // Update Fish Schools
  const dt = 0.016; // Approx delta time
  const dummy = new THREE.Object3D();
  for (const school of fishSchools) {
    for (let i = 0; i < school.data.length; i++) {
      const fd = school.data[i];

      // Randomly change target angle occasionally
      fd.turnTimer -= dt;
      if (fd.turnTimer <= 0) {
        fd.turnTimer = 2 + Math.random() * 5;
        fd.targetAngleY = fd.angleY + (Math.random() - 0.5) * 2.0;
      }

      // Smooth rotation
      let diff = fd.targetAngleY - fd.angleY;
      while (diff < -Math.PI) diff += Math.PI * 2;
      while (diff > Math.PI) diff -= Math.PI * 2;
      fd.angleY += diff * 0.01;

      // Move forward
      fd.position.x += Math.sin(fd.angleY) * fd.speed * dt;
      fd.position.z += Math.cos(fd.angleY) * fd.speed * dt;

      // Boundary check - wrap around
      if (fd.position.x > 250) fd.position.x = -250;
      if (fd.position.x < -250) fd.position.x = 250;
      if (fd.position.z > 250) fd.position.z = -250;
      if (fd.position.z < -250) fd.position.z = 250;

      dummy.position.copy(fd.position);
      dummy.rotation.y = fd.angleY;
      dummy.scale.set(fd.scale, fd.scale, fd.scale);
      dummy.updateMatrix();
      school.mesh.setMatrixAt(i, dummy.matrix);
    }
    school.mesh.instanceMatrix.needsUpdate = true;
  }

  // Update Sword Particles
  if (typeof swordParticles !== "undefined") {
    const sPosAttr = swordParticles.geometry.attributes.position;
    const sPhaseAttr = swordParticles.geometry.attributes.phase;
    const sSpeedAttr = swordParticles.geometry.attributes.speed;
    for (let i = 0; i < SWORD_PARTICLE_COUNT; i++) {
      let y = sPosAttr.getY(i);
      let speed = sSpeedAttr.getX(i);
      y += speed * dt;

      // reset when reaching top
      if (y > 8.0) {
        y = -0.5; // Start slightly below
        const r = Math.random() * 1.5;
        const theta = Math.random() * Math.PI * 2;
        sPosAttr.setX(i, Math.cos(theta) * r);
        sPosAttr.setZ(i, Math.sin(theta) * r);
      }

      // swirl
      const x = sPosAttr.getX(i);
      const z = sPosAttr.getZ(i);
      const r = Math.sqrt(x * x + z * z);
      const currentTheta = Math.atan2(z, x);
      const newTheta = currentTheta + dt * 1.5;

      sPosAttr.setX(i, Math.cos(newTheta) * r);
      sPosAttr.setZ(i, Math.sin(newTheta) * r);
      sPosAttr.setY(i, y);
    }
    sPosAttr.needsUpdate = true;
  }

  // Update Statue Particles
  if (typeof statueParticles !== "undefined") {
    const stPosAttr = statueParticles.geometry.attributes.position;
    const stPhaseAttr = statueParticles.geometry.attributes.phase;
    const stSpeedAttr = statueParticles.geometry.attributes.speed;
    for (let i = 0; i < STATUE_PARTICLE_COUNT; i++) {
      let y = stPosAttr.getY(i);
      let speed = stSpeedAttr.getX(i);
      y += speed * dt;

      // reset when reaching top
      if (y > 40.0) {
        y = -0.5; // Start slightly below statue base
        const r = 1.0 + Math.random() * 5.0;
        const theta = Math.random() * Math.PI * 2;
        stPosAttr.setX(i, Math.cos(theta) * r);
        stPosAttr.setZ(i, Math.sin(theta) * r);
      }

      // swirl
      const x = stPosAttr.getX(i);
      const z = stPosAttr.getZ(i);
      const r = Math.sqrt(x * x + z * z);
      const currentTheta = Math.atan2(z, x);
      const newTheta = currentTheta + dt * 0.8;

      stPosAttr.setX(i, Math.cos(newTheta) * r);
      stPosAttr.setZ(i, Math.sin(newTheta) * r);
      stPosAttr.setY(i, y);
    }
    stPosAttr.needsUpdate = true;
  }

  flame.flameAnimate(t);
  renderPipeline.render();
  stats.end();
};

renderer.setAnimationLoop(animate);
