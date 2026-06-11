import * as THREE from "three";
import { GLTFLoader, ImprovedNoise } from "three/examples/jsm/Addons.js";
import {  MeshBasicNodeMaterial } from "three/webgpu";
import {
  Fn,
  If,
  Loop,
  Break,
  uniform,
  texture,
  texture3D,
  positionLocal,
  cameraPosition,
  modelWorldMatrixInverse,
  vec2,
  vec3,
  vec4,
  float,
  clamp,
  mix,
  pow,
  sin,
  abs,
  length,
  normalize,
  max,
  min,
  smoothstep,
  Discard,
} from "three/tsl";

export default function Flame(scene) {
  // ── NOISE TEXTURE ─────────────────────────────────────────────────────
  function createNoise3D(size = 64) {
    const data = new Uint8Array(size * size * size);
    const p = new ImprovedNoise();
    let i = 0;
    for (let z = 0; z < size; z++)
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++)
          data[i++] = Math.floor(
            128 + 127 * p.noise((x / size) * 4, (y / size) * 4, (z / size) * 4),
          );
    const t = new THREE.Data3DTexture(data, size, size, size);
    t.format = THREE.RedFormat;
    t.minFilter = t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
    t.unpackAlignment = 1;
    t.needsUpdate = true;
    return t;
  }
  const noiseTex = createNoise3D(64);
  const noiseNode = texture3D(noiseTex);

  // ── TSL HELPERS ───────────────────────────────────────────────────────
  const hitBox = (orig, dir) => {
    const inv = float(1.0).div(dir);
    const t0 = vec3(-0.5).sub(orig).mul(inv);
    const t1 = vec3(0.5).sub(orig).mul(inv);
    return vec2(
      max(max(min(t0.x, t1.x), min(t0.y, t1.y)), min(t0.z, t1.z)),
      min(min(max(t0.x, t1.x), max(t0.y, t1.y)), max(t0.z, t1.z)),
    );
  };

  const sn = (uv) => texture(noiseNode, uv).r;

  const spiky = (uv, freq) => {
    const n = sn(uv.mul(freq));
    const v = abs(n.mul(2.0).sub(1.0));
    return float(1.0).sub(v);
  };

  const spikyLayer = (uv) => {
    const a = spiky(uv, 1.0);
    const b = spiky(uv, 2.3).mul(0.6);
    const c = spiky(uv, 5.1).mul(0.3);
    return clamp(a.mul(b.add(0.4)).mul(c.add(0.7)), 0.0, 1.0);
  };

  const density = (p, time) => {
    const h = clamp(p.y.add(0.5), 0.0, 1.0);
    const spd = time;

    const uv0 = vec3(
      p.x.mul(0.9),
      p.y.mul(0.7).sub(spd.mul(0.38)),
      p.z.mul(0.9),
    ).add(0.5);
    const uv1 = vec3(
      p.x.mul(1.9),
      p.y.mul(1.4).sub(spd.mul(0.7)),
      p.z.mul(1.9),
    ).add(0.5);
    const uv2 = vec3(
      p.x.mul(4.0),
      p.y.mul(2.8).sub(spd.mul(1.2)),
      p.z.mul(4.0),
    ).add(0.5);
    const uv3 = vec3(
      p.x.mul(8.0),
      p.y.mul(5.5).sub(spd.mul(1.9)),
      p.z.mul(8.0),
    ).add(0.5);

    const n = clamp(
      sn(uv0)
        .add(sn(uv1).mul(0.55))
        .add(sn(uv2).mul(0.28))
        .add(sn(uv3).mul(0.14))
        .div(1.97)
        .sub(0.05),
      0.0,
      1.0,
    );

    const baseW = float(0.28);
    const profile = baseW
      .mul(pow(float(1.0).sub(h), 0.55))
      .add(float(0.05).mul(sin(h.mul(3.14159))));
    const r = length(p.xz);

    const sUV = vec3(
      p.x.mul(3.5),
      p.y.mul(2.8).sub(spd.mul(1.3)),
      p.z.mul(3.5),
    ).add(0.5);
    const sUV2 = vec3(
      p.x.mul(1.6),
      p.y.mul(1.4).sub(spd.mul(0.8)),
      p.z.mul(1.6),
    ).add(0.5);
    const spikeVal = spikyLayer(sUV).mul(0.65).add(spikyLayer(sUV2).mul(0.35));

    const heightScale = smoothstep(0.0, 0.15, h).mul(smoothstep(1.0, 0.4, h));
    const boundary = profile.add(float(0.3).mul(spikeVal).mul(heightScale));

    const edge = clamp(boundary.sub(r).div(0.012), 0.0, 1.0);
    const core = clamp(profile.mul(0.55).sub(r).div(0.04), 0.0, 1.0);
    const finalEdge = max(edge, core);

    const tipZone = smoothstep(0.5, 1.0, h);
    const tUV1 = vec3(
      p.x.mul(3.0),
      p.y.mul(2.2).sub(spd.mul(1.5)),
      p.z.mul(3.0),
    ).add(0.5);
    const tUV2 = vec3(
      p.x.mul(6.0),
      p.y.mul(4.5).sub(spd.mul(2.2)),
      p.z.mul(6.0),
    ).add(0.5);
    const tipSpike = spikyLayer(tUV1).mul(0.6).add(spikyLayer(tUV2).mul(0.4));
    const cutoff = mix(0.0, 0.55, tipZone);
    const tipMask = smoothstep(cutoff, cutoff.add(0.2), tipSpike);
    const tipBlend = mix(1.0, tipMask, tipZone);

    const rise = smoothstep(0.0, 0.1, h);
    const tipFade = pow(float(1.0).sub(h), 0.28);

    return n.mul(finalEdge).mul(rise).mul(tipFade).mul(tipBlend);
  };

  const fireColor = (d, h) => {
    const heat = clamp(d.mul(float(1.0).sub(h.mul(0.55))).mul(1.8), 0.0, 1.0);

    const ember = vec3(0.02, 0.0, 0.35);
    const red = vec3(0.0, 0.12, 0.85);
    const orange = vec3(0.0, 0.55, 1.0);
    const yellow = vec3(0.65, 0.92, 1.0);

    const cond2 = mix(orange, yellow, heat.sub(0.55).div(0.45));
    const cond1 = heat
      .lessThan(0.55)
      .select(mix(red, orange, heat.sub(0.25).div(0.3)), cond2);
    return heat.lessThan(0.25).select(mix(ember, red, heat.div(0.25)), cond1);
  };

  // ── ONE shared time uniform ───────────────────────────────────────────
  const uTime = uniform(0);

  // ── SHADER: Fn() with NO inputs — reads uTime from outer scope ────────
  // This is the key fix: no inputs = WebGPU compiles this shader exactly ONCE
  const fireShaderNode = Fn(() => {
    const vRayOrigin = modelWorldMatrixInverse.mul(
      vec4(cameraPosition, 1.0),
    ).xyz;
    const dir = normalize(positionLocal.sub(vRayOrigin));
    const bounds = hitBox(vRayOrigin, dir);

    If(bounds.x.greaterThanEqual(bounds.y), () => {
      Discard();
    });

    const tNear = max(bounds.x, 0.0);
    const tFar = bounds.y;
    const STEPS = 32;
    const stepSize = tFar.sub(tNear).div(float(STEPS));

    const pos = vRayOrigin.add(dir.mul(tNear.add(stepSize.mul(0.5)))).toVar();
    const dPos = dir.mul(stepSize);
    const col = vec3(0.0).toVar();
    const transmit = float(1.0).toVar();

    Loop(STEPS, () => {
      const d = density(pos, uTime); // uTime from outer scope — no input needed
      If(d.greaterThan(0.004), () => {
        const h = clamp(pos.y.add(0.5), 0.0, 1.0);
        const alpha = clamp(d.mul(stepSize).mul(28.0), 0.0, 1.0);
        col.addAssign(transmit.mul(alpha).mul(fireColor(d, h)).mul(2.4));
        transmit.mulAssign(float(1.0).sub(alpha.mul(0.84)));
      });
      pos.addAssign(dPos);
      If(transmit.lessThan(0.004), () => {
        Break();
      });
    });

    const a = float(1.0).sub(transmit);
    If(a.lessThan(0.01), () => {
      Discard();
    });

    return vec4(col, a);
  });

  // ── ONE shared material — built once, used by all 32 torches ─────────
  const sharedFireMat = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  sharedFireMat.colorNode = fireShaderNode(); // called once, no args

  // ── TORCH FACTORY — no uniforms, no material args ─────────────────────
  function createTorch(loadedModel) {
    const torchGroup = new THREE.Group();

    // Same shared material for every torch — zero per-torch shader cost
    const fireMesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      sharedFireMat,
    );
    fireMesh.scale.set(0.8, 2.0, 0.8);
    fireMesh.position.y = 3.2;
    torchGroup.add(fireMesh);

    const torchBody = loadedModel.clone();
    torchBody.scale.set(3, 3, 3);
    torchGroup.add(torchBody);
    torchGroup.scale.set(3, 3, 3);
    torchGroup.position.y = 4.65;
    return torchGroup;
  }

  // ── LIGHTS: only 4 instead of 32 — biggest FPS win ───────────────────
  // 4 lights spread along the corridor give enough glow without 32x cost.
  // Each covers a range of torches using a larger distance value.
  function createCorridorLights() {
    const positions = [
      { x: 2, z: 0 }, // front right
      { x: -2, z: 0 }, // front left
      { x: 2, z: -20 }, // back right
      { x: -2, z: -20 }, // back left
    ];
    const lights = [];
    positions.forEach(({ x, z }) => {
      const light = new THREE.PointLight(0x0077ff, 40.0, 50); // higher intensity + range covers multiple torches
      light.position.set(x, 5.0, z);
      scene.add(light);
      lights.push(light);
    });
    return lights;
  }
  const corridorLights = createCorridorLights();

  const loader = new GLTFLoader();
  loader.load("/outdoor_torch.glb", (gltf) => {
    const torchAsset = gltf.scene;
    torchAsset.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });

    const totalRows = 16;
    const columnSpacing = 20.0;
    const rowSpacing = 10;

    for (let col = 0; col < 2; col++) {
      for (let row = 0; row < totalRows; row++) {
        // createTorch takes only the model now — no uniforms, no material creation
        const torchGroup = createTorch(torchAsset);
        const posX = (col - 0.5) * columnSpacing;
        const posZ = -row * rowSpacing;
        torchGroup.position.set(posX, -35.61, posZ + 140.0);
        scene.add(torchGroup);
      }
    }
  });

  function flameAnimate(t) {
    // ── Single uniform write — all 32 fire meshes update for free ────
    uTime.value = t;

    // ── Flicker the 4 corridor lights independently ───────────────────
    // corridorLights.forEach((light, i) => {
    //   const offset = i * 2.5; // stagger flicker phase per light
    //   light.intensity =
    //     38.0 +
    //     Math.sin(t * 8.1 + offset) * 6.0 +
    //     Math.sin(t * 14.7 + offset) * 3.0;
    // });
  }
  return { flameAnimate };
}
