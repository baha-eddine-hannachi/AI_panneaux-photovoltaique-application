import { Canvas, useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { CameraControls, ContactShadows, Edges, Environment, Html, Lightformer, PerformanceMonitor } from "@react-three/drei";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import type { PanelState } from "@pv/shared";

/** What the scene needs to draw one instant. Live data and incident replay use the same shape. */
export interface SceneData {
  state: PanelState;
  v: number;
  i: number;
  g: number;
  t: number;
  p: number;
  lossPct: number;
}
export type Selection = { kind: "string"; index: number } | { kind: "junction" } | null;
export type Preset = "front" | "side" | "top";
export interface SceneHandle {
  goTo: (p: Preset) => void;
}

const COLS = 6,
  ROWS = 10,
  CELL = 0.152,
  GAP = 0.008;
const PANEL_W = COLS * (CELL + GAP) + 0.04,
  PANEL_H = ROWS * (CELL + GAP) + 0.04;
const TILT = THREE.MathUtils.degToRad(30); // tilt from horizontal
const PANEL_POS = new THREE.Vector3(0, 0.95, 0),
  PANEL_ROT = new THREE.Euler(-Math.PI / 2 + TILT, 0, 0);
const TARGET = new THREE.Vector3(0, 0.85, 0);
const PRESETS: Record<Preset, [number, number, number]> = { front: [0, 1.9, 3.1], side: [3.3, 1.4, 0.4], top: [0.01, 4.2, 0.9] };
const STATE_TINT: Record<PanelState, string> = {
  normal: "#22C55E",
  dust: "#F59E0B",
  partial_shading: "#F59E0B",
  short_circuit: "#EF4444",
  offline: "#64748B",
  unknown: "#64748B",
};
const CELL_BASE = new THREE.Color("#1B2E5E"),
  CELL_DARK = new THREE.Color("#05070D"),
  CELL_GREY = new THREE.Color("#4B5563");
const toWorld = (local: THREE.Vector3) => local.clone().applyEuler(PANEL_ROT).add(PANEL_POS);
const damp = THREE.MathUtils.damp;

/** Shaded cells: the left bypass string (columns 0-1) and part of the middle one, below a moving edge. */
function shadeAmount(col: number, row: number, edge: number) {
  if (col > 2) return 0;
  const startRow = col === 2 ? edge + 3 : edge;
  return row >= startRow ? 1 : row >= startRow - 1 ? 0.45 : 0;
}

function dustTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d")!;
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < 900; k++) {
    const x = rnd() * 256,
      y = rnd() * 256,
      r = 1 + rnd() * (k < 60 ? 22 : 5),
      a = 0.05 + rnd() * (k < 60 ? 0.12 : 0.35);
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, `rgba(150,120,80,${a})`);
    grad.addColorStop(1, "rgba(150,120,80,0)");
    g.fillStyle = grad;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }
  // heavier soiling settles on the lower edge
  const edge = g.createLinearGradient(0, 200, 0, 256);
  edge.addColorStop(0, "rgba(140,110,70,0)");
  edge.addColorStop(1, "rgba(140,110,70,0.55)");
  g.fillStyle = edge;
  g.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function Sky({ g }: { g: number }) {
  const mat = useRef<THREE.ShaderMaterial>(null);
  const uniforms = useMemo(() => ({ top: { value: new THREE.Color("#0B1220") }, bottom: { value: new THREE.Color("#1E293B") } }), []);
  const dayTop = useMemo(() => new THREE.Color("#3B82C4"), []),
    dayBottom = useMemo(() => new THREE.Color("#CFE3F2"), []);
  const nightTop = useMemo(() => new THREE.Color("#0B1220"), []),
    nightBottom = useMemo(() => new THREE.Color("#1E293B"), []);
  const tmp = useMemo(() => new THREE.Color(), []);
  useFrame((_, dt) => {
    const k = THREE.MathUtils.clamp(g / 700, 0, 1);
    uniforms.top.value.lerp(tmp.copy(nightTop).lerp(dayTop, k), 1 - Math.exp(-4 * dt));
    uniforms.bottom.value.lerp(tmp.copy(nightBottom).lerp(dayBottom, k), 1 - Math.exp(-4 * dt));
  });
  return (
    <mesh scale={40}>
      <sphereGeometry args={[1, 32, 16]} />
      <shaderMaterial
        ref={mat}
        side={THREE.BackSide}
        depthWrite={false}
        uniforms={uniforms}
        vertexShader="varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }"
        fragmentShader="uniform vec3 top; uniform vec3 bottom; varying vec3 vP; void main(){ float h = clamp(vP.y * 0.5 + 0.5, 0.0, 1.0); gl_FragColor = vec4(mix(bottom, top, smoothstep(0.45, 1.0, h)), 1.0); }"
      />
    </mesh>
  );
}

function Sun({ g }: { g: number }) {
  const light = useRef<THREE.DirectionalLight>(null),
    sun = useRef<THREE.MeshBasicMaterial>(null);
  useFrame((_, dt) => {
    const k = THREE.MathUtils.clamp(g / 1000, 0, 1.2);
    if (light.current) light.current.intensity = damp(light.current.intensity, 0.15 + 2.6 * k, 4, dt);
    if (sun.current) sun.current.color.setRGB(1, 0.85 + 0.15 * Math.min(1, k), 0.45 + 0.4 * Math.min(1, k)).multiplyScalar(0.25 + 0.75 * Math.min(1, k));
  });
  return (
    <group>
      <directionalLight ref={light} position={[2.5, 6, 4]} castShadow shadow-mapSize={[1024, 1024]} shadow-bias={-0.0004}>
        <orthographicCamera attach="shadow-camera" args={[-3, 3, 3, -3, 0.5, 20]} />
      </directionalLight>
      <mesh position={[6, 12, 9]}>
        <sphereGeometry args={[0.7, 24, 12]} />
        <meshBasicMaterial ref={sun} toneMapped={false} />
      </mesh>
    </group>
  );
}

function Structure() {
  const alu = <meshStandardMaterial color="#9CA3AF" metalness={0.8} roughness={0.35} />;
  const lowEdge = toWorld(new THREE.Vector3(0, -PANEL_H / 2 + 0.12, -0.02)),
    highEdge = toWorld(new THREE.Vector3(0, PANEL_H / 2 - 0.12, -0.02));
  return (
    <group>
      {[-0.38, 0.38].map((x) => (
        <group key={x}>
          <mesh position={[x, lowEdge.y / 2, lowEdge.z]} castShadow>
            {<boxGeometry args={[0.04, lowEdge.y, 0.04]} />}
            {alu}
          </mesh>
          <mesh position={[x, highEdge.y / 2, highEdge.z]} castShadow>
            {<boxGeometry args={[0.04, highEdge.y, 0.04]} />}
            {alu}
          </mesh>
          <mesh position={[x, 0.02, (lowEdge.z + highEdge.z) / 2]} castShadow>
            {<boxGeometry args={[0.05, 0.04, Math.abs(highEdge.z - lowEdge.z) + 0.2]} />}
            {alu}
          </mesh>
        </group>
      ))}
      <mesh position={[0, -0.002, 0]} rotation-x={-Math.PI / 2} receiveShadow>
        <circleGeometry args={[3.2, 48]} />
        <meshStandardMaterial color="#334155" roughness={1} />
      </mesh>
    </group>
  );
}

interface PanelProps {
  data: SceneData;
  reduced: boolean;
  selected: Selection;
  onSelect: (s: Selection) => void;
  keepAlive: () => void;
}
function Panel({ data, reduced, selected, onSelect, keepAlive }: PanelProps) {
  const cells = useRef<THREE.InstancedMesh>(null),
    frameMat = useRef<THREE.MeshStandardMaterial>(null),
    glass = useRef<THREE.MeshPhysicalMaterial>(null);
  const dust = useRef<THREE.MeshStandardMaterial>(null),
    shadow = useRef<THREE.Mesh>(null),
    shadowMat = useRef<THREE.MeshBasicMaterial>(null);
  const glow = useRef<THREE.MeshBasicMaterial>(null),
    outline = useRef<THREE.LineBasicMaterial>(null),
    stringBox = useRef<(THREE.LineBasicMaterial | null)[]>([]);
  const jbMat = useRef<THREE.MeshStandardMaterial>(null);
  const dustTex = useMemo(dustTexture, []);
  const amounts = useRef({ shade: 0, dust: 0, short: 0, offline: 0, normal: 0, edge: 3 });
  const tint = useMemo(() => new THREE.Color(), []),
    tmp = useMemo(() => new THREE.Color(), []),
    grey = useMemo(() => new THREE.Color("#94A3B8"), []);
  const dummy = useMemo(() => new THREE.Object3D(), []);
  const cellColors = useRef(Array.from({ length: COLS * ROWS }, () => CELL_BASE.clone()));
  const [hover, setHover] = useState<string | null>(null);
  const sel = selected?.kind === "string" ? selected.index : -1;

  useEffect(() => {
    const m = cells.current;
    if (!m) return;
    for (let k = 0; k < COLS * ROWS; k++) {
      const c = k % COLS,
        r = Math.floor(k / COLS);
      dummy.position.set((c - (COLS - 1) / 2) * (CELL + GAP), (r - (ROWS - 1) / 2) * (CELL + GAP), 0.012);
      dummy.updateMatrix();
      m.setMatrixAt(k, dummy.matrix);
      m.setColorAt(k, CELL_BASE);
    }
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }, [dummy]);
  useEffect(() => {
    document.body.style.cursor = hover ? "pointer" : "";
    return () => {
      document.body.style.cursor = "";
    };
  }, [hover]);

  useFrame(({ clock }, dt) => {
    const a = amounts.current,
      s = data.state,
      rate = reduced ? 1e3 : 3;
    const goal = {
      shade: s === "partial_shading" ? 1 : 0,
      dust: s === "dust" ? THREE.MathUtils.clamp(data.lossPct / 30, 0.35, 1) : 0,
      short: s === "short_circuit" ? 1 : 0,
      offline: s === "offline" || s === "unknown" ? 1 : 0,
      normal: s === "normal" ? 1 : 0,
    };
    let moving = false;
    for (const k of ["shade", "dust", "short", "offline", "normal"] as const) {
      a[k] = damp(a[k], goal[k], rate, dt);
      if (Math.abs(a[k] - goal[k]) > 0.004) moving = true;
      else a[k] = goal[k];
    }
    const time = clock.elapsedTime;
    // Moving shadow edge (rows), e.g. a pole's shadow drifting across the left strings.
    a.edge = reduced ? 3 : 3 + Math.sin(time * 0.35) * 1.2;
    const pulse = reduced ? 1 : 0.55 + 0.45 * Math.sin(time * 6);

    tint.set(STATE_TINT[s]);
    if (frameMat.current) {
      frameMat.current.color.lerp(tmp.set("#B8C0CC").lerp(grey, a.offline), 0.2);
      frameMat.current.emissive.lerp(tint, 0.15);
      frameMat.current.emissiveIntensity = 0.06 * a.normal + 0.7 * a.short * pulse + 0.25 * (a.shade + a.dust) * 0.5;
    }
    if (glow.current) {
      glow.current.color.lerp(tint, 0.15);
      glow.current.opacity = 0.06 * a.normal + 0.4 * a.short * pulse + 0.1 * Math.max(a.shade, a.dust);
    }
    if (glass.current) {
      glass.current.roughness = 0.04 + 0.5 * a.dust;
      glass.current.clearcoat = 1 - 0.8 * a.dust;
      glass.current.opacity = 0.18 + 0.15 * a.dust;
    }
    if (dust.current) dust.current.opacity = 0.85 * a.dust;
    if (shadow.current && shadowMat.current) {
      shadowMat.current.opacity = 0.55 * a.shade;
      const rowsCovered = ROWS - a.edge;
      shadow.current.scale.set(1, rowsCovered / ROWS, 1);
      shadow.current.position.y = -PANEL_H / 2 + (rowsCovered * (CELL + GAP)) / 2 + 0.02;
    }
    stringBox.current.forEach((mat, k) => {
      if (!mat) return;
      if (k === sel) {
        mat.color.set("#60A5FA");
        mat.opacity = 1;
      } else {
        mat.color.set("#FBBF24");
        mat.opacity = k === 0 ? a.shade * (0.6 + 0.4 * pulse) : 0;
      }
    });
    if (outline.current) outline.current.opacity = a.offline;
    if (jbMat.current) {
      jbMat.current.emissive.set("#EF4444");
      jbMat.current.emissiveIntensity = 1.4 * a.short * pulse;
    }

    const m = cells.current;
    if (m) {
      for (let k = 0; k < COLS * ROWS; k++) {
        const c = k % COLS,
          r = Math.floor(k / COLS),
          col = cellColors.current[k]!;
        tmp
          .copy(CELL_BASE)
          .lerp(CELL_DARK, shadeAmount(c, r, Math.round(a.edge)) * a.shade * 0.85)
          .lerp(CELL_GREY, a.offline * 0.7);
        tmp.lerp(tint.clone().multiplyScalar(0.6), a.short * 0.35 * pulse);
        col.lerp(tmp, reduced ? 1 : 0.25);
        m.setColorAt(k, col);
      }
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    if (moving || a.shade > 0 || a.short > 0) keepAlive();
  });

  const clickCells = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    if (e.instanceId !== undefined) onSelect({ kind: "string", index: Math.floor((e.instanceId % COLS) / 2) });
  };
  const stringW = 2 * (CELL + GAP),
    stringH = ROWS * (CELL + GAP);

  return (
    <group position={PANEL_POS} rotation={PANEL_ROT}>
      {/* back sheet */}
      <mesh position={[0, 0, -0.012]} castShadow receiveShadow>
        <boxGeometry args={[PANEL_W, PANEL_H, 0.02]} />
        <meshStandardMaterial color="#E5E7EB" roughness={0.8} />
      </mesh>
      {/* cells (6 x 10), clickable by bypass-diode string */}
      <instancedMesh
        ref={cells}
        args={[undefined, undefined, COLS * ROWS]}
        castShadow
        onClick={clickCells}
        onPointerOver={(e) => {
          e.stopPropagation();
          setHover("cells");
        }}
        onPointerOut={() => setHover(null)}
      >
        <boxGeometry args={[CELL, CELL, 0.006]} />
        <meshStandardMaterial roughness={0.35} metalness={0.25} />
      </instancedMesh>
      {/* busbars */}
      {Array.from({ length: COLS }, (_, c) => (
        <mesh key={c} position={[(c - (COLS - 1) / 2) * (CELL + GAP), 0, 0.0158]}>
          <boxGeometry args={[0.004, PANEL_H - 0.06, 0.001]} />
          <meshStandardMaterial color="#CBD5E1" metalness={0.9} roughness={0.3} />
        </mesh>
      ))}
      {/* shading mask */}
      <mesh ref={shadow} position={[-(COLS / 2 - 1.5) * (CELL + GAP), 0, 0.03]}>
        <planeGeometry args={[3 * (CELL + GAP) + 0.02, PANEL_H - 0.04]} />
        <meshBasicMaterial ref={shadowMat} color="#020617" transparent opacity={0} depthWrite={false} />
      </mesh>
      {/* bypass-diode string highlight (left string while shaded, selected string on click) */}
      {[0, 1, 2].map((k) => (
        <lineSegments key={k} position={[(k - 1) * stringW, 0, 0.034]}>
          <edgesGeometry args={[new THREE.PlaneGeometry(stringW - 0.004, stringH - 0.004)]} />
          <lineBasicMaterial
            ref={(m) => {
              stringBox.current[k] = m;
            }}
            color="#FBBF24"
            transparent
            opacity={0}
            depthWrite={false}
          />
        </lineSegments>
      ))}
      {/* glass with reflection, then soiling overlay */}
      <mesh position={[0, 0, 0.022]}>
        <planeGeometry args={[PANEL_W - 0.03, PANEL_H - 0.03]} />
        <meshPhysicalMaterial
          ref={glass}
          color="#DDE7F5"
          transparent
          opacity={0.18}
          roughness={0.04}
          metalness={0}
          clearcoat={1}
          clearcoatRoughness={0.05}
          envMapIntensity={1.4}
          depthWrite={false}
        />
      </mesh>
      <mesh position={[0, 0, 0.026]}>
        <planeGeometry args={[PANEL_W - 0.03, PANEL_H - 0.03]} />
        <meshStandardMaterial ref={dust} map={dustTex} transparent opacity={0} depthWrite={false} roughness={1} />
      </mesh>
      {/* aluminium frame + state glow */}
      {(
        [
          [0, PANEL_H / 2, PANEL_W + 0.03, 0.035],
          [0, -PANEL_H / 2, PANEL_W + 0.03, 0.035],
          [PANEL_W / 2, 0, 0.035, PANEL_H],
          [-PANEL_W / 2, 0, 0.035, PANEL_H],
        ] as const
      ).map(([x, y, w, h], k) => (
        <mesh key={k} position={[x, y, 0.012]} castShadow>
          <boxGeometry args={[w, h, 0.045]} />
          <meshStandardMaterial
            ref={k === 0 ? frameMat : undefined}
            color="#B8C0CC"
            metalness={0.85}
            roughness={0.3}
            emissive="#22C55E"
            emissiveIntensity={0.06}
          />
        </mesh>
      ))}
      <mesh position={[0, 0, -0.03]}>
        <planeGeometry args={[PANEL_W + 0.08, PANEL_H + 0.08]} />
        <meshBasicMaterial ref={glow} color="#22C55E" transparent opacity={0.06} depthWrite={false} toneMapped={false} />
      </mesh>
      {/* offline: grey outline */}
      <lineSegments position={[0, 0, 0.04]}>
        <edgesGeometry args={[new THREE.PlaneGeometry(PANEL_W + 0.04, PANEL_H + 0.04)]} />
        <lineBasicMaterial ref={outline} color="#94A3B8" transparent opacity={0} />
      </lineSegments>
      {/* junction box on the back, clickable */}
      <mesh
        position={[0, PANEL_H / 2 - 0.2, -0.045]}
        castShadow
        onClick={(e) => {
          e.stopPropagation();
          onSelect({ kind: "junction" });
        }}
        onPointerOver={(e) => {
          e.stopPropagation();
          setHover("jb");
        }}
        onPointerOut={() => setHover(null)}
      >
        <boxGeometry args={[0.14, 0.1, 0.045]} />
        <meshStandardMaterial ref={jbMat} color={selected?.kind === "junction" ? "#60A5FA" : "#111827"} roughness={0.6} />
        {selected?.kind === "junction" && <Edges color="#60A5FA" />}
      </mesh>
    </group>
  );
}

function Sparks({ active, reduced, keepAlive }: { active: boolean; reduced: boolean; keepAlive: () => void }) {
  const N = 70,
    pts = useRef<THREE.Points>(null);
  const origin = useMemo(() => toWorld(new THREE.Vector3(0, PANEL_H / 2 - 0.2, -0.08)), []);
  const state = useMemo(() => ({ pos: new Float32Array(N * 3), vel: new Float32Array(N * 3), life: new Float32Array(N) }), []);
  const geo = useMemo(() => {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(state.pos, 3));
    return g;
  }, [state]);
  useFrame((_, dt) => {
    if (!pts.current) return;
    pts.current.visible = active && !reduced;
    if (!active || reduced) return;
    for (let k = 0; k < N; k++) {
      state.life[k]! -= dt;
      if (state.life[k]! <= 0) {
        state.pos.set([origin.x, origin.y, origin.z], k * 3);
        state.vel.set([(Math.random() - 0.5) * 1.6, Math.random() * 1.4, -Math.random() * 1.2], k * 3);
        state.life[k] = 0.25 + Math.random() * 0.5;
      }
      state.vel[k * 3 + 1]! -= 4.5 * dt;
      for (let j = 0; j < 3; j++) state.pos[k * 3 + j]! += state.vel[k * 3 + j]! * dt;
    }
    geo.attributes.position!.needsUpdate = true;
    keepAlive();
  });
  return (
    <points ref={pts} geometry={geo}>
      <pointsMaterial color="#FDE68A" size={0.025} sizeAttenuation toneMapped={false} />
    </points>
  );
}

function Beacon({ active, reduced }: { active: boolean; reduced: boolean }) {
  const light = useRef<THREE.PointLight>(null),
    mat = useRef<THREE.MeshStandardMaterial>(null);
  const pos = useMemo(() => toWorld(new THREE.Vector3(PANEL_W / 2 - 0.05, PANEL_H / 2 + 0.06, 0.02)), []);
  useFrame(({ clock }) => {
    const on = active ? (reduced ? 1 : 0.5 + 0.5 * Math.sin(clock.elapsedTime * 7)) : 0;
    if (light.current) light.current.intensity = 3 * on;
    if (mat.current) mat.current.emissiveIntensity = 0.15 + 2.5 * on;
  });
  return (
    <group position={pos}>
      <mesh>
        <cylinderGeometry args={[0.035, 0.035, 0.06, 16]} />
        <meshStandardMaterial ref={mat} color="#7F1D1D" emissive="#EF4444" emissiveIntensity={0.15} toneMapped={false} />
      </mesh>
      <pointLight ref={light} color="#EF4444" distance={2.5} intensity={0} />
    </group>
  );
}

/** Current flowing in the cable from the junction box to the inverter; speed proportional to I. */
function CurrentFlow({ i, reduced, keepAlive }: { i: number; reduced: boolean; keepAlive: () => void }) {
  const N = 14,
    mesh = useRef<THREE.InstancedMesh>(null),
    offset = useRef(0);
  const curve = useMemo(() => {
    const jb = toWorld(new THREE.Vector3(0, PANEL_H / 2 - 0.2, -0.07));
    return new THREE.CatmullRomCurve3([
      jb,
      jb.clone().add(new THREE.Vector3(0.35, -0.15, -0.15)),
      new THREE.Vector3(0.55, 0.05, jb.z - 0.1),
      new THREE.Vector3(1.25, 0.05, jb.z + 0.2),
      new THREE.Vector3(1.45, 0.2, jb.z + 0.2),
    ]);
  }, []);
  const tube = useMemo(() => new THREE.TubeGeometry(curve, 64, 0.008, 6), [curve]);
  const dummy = useMemo(() => new THREE.Object3D(), []);
  useFrame((_, dt) => {
    if (!mesh.current) return;
    const speed = THREE.MathUtils.clamp(i / 7, 0, 1.4) * 0.35;
    if (!reduced) offset.current = (offset.current + speed * dt) % 1;
    for (let k = 0; k < N; k++) {
      curve.getPointAt((k / N + offset.current) % 1, dummy.position);
      dummy.scale.setScalar(i > 0.05 ? 1 : 0.001);
      dummy.updateMatrix();
      mesh.current.setMatrixAt(k, dummy.matrix);
    }
    mesh.current.instanceMatrix.needsUpdate = true;
    if (speed > 0 && !reduced) keepAlive();
  });
  return (
    <group>
      <mesh geometry={tube} castShadow>
        <meshStandardMaterial color="#111827" roughness={0.7} />
      </mesh>
      <instancedMesh ref={mesh} args={[undefined, undefined, N]}>
        <sphereGeometry args={[0.014, 10, 8]} />
        <meshBasicMaterial color="#FBBF24" toneMapped={false} />
      </instancedMesh>
      <mesh position={[1.45, 0.2, curve.points[4]!.z]} castShadow>
        <boxGeometry args={[0.28, 0.36, 0.14]} />
        <meshStandardMaterial color="#E2E8F0" roughness={0.5} />
      </mesh>
    </group>
  );
}

function Labels({ data, fmt, portal }: { data: SceneData; fmt: (v: number, d?: number) => string; portal?: React.RefObject<HTMLElement | null> }) {
  const L = (label: string, value: string, pos: [number, number, number]) => (
    <Html position={pos} center zIndexRange={[20, 0]} pointerEvents="none" portal={portal as React.RefObject<HTMLElement>}>
      <div className="num whitespace-nowrap rounded-md border border-border bg-card/90 px-2 py-1 text-xs text-fg shadow">
        <span className="text-fg-muted">{label} </span>
        {value}
      </div>
    </Html>
  );
  const tl = toWorld(new THREE.Vector3(-PANEL_W / 2 - 0.18, PANEL_H / 2 - 0.1, 0.05)),
    tr = toWorld(new THREE.Vector3(PANEL_W / 2 + 0.18, PANEL_H / 2 - 0.1, 0.05));
  const bl = toWorld(new THREE.Vector3(-PANEL_W / 2 - 0.18, -PANEL_H / 2 + 0.25, 0.05)),
    br = toWorld(new THREE.Vector3(PANEL_W / 2 + 0.18, -PANEL_H / 2 + 0.25, 0.05));
  return (
    <>
      {L("V", `${fmt(data.v, 1)} V`, tl.toArray())}
      {L("I", `${fmt(data.i, 2)} A`, tr.toArray())}
      {L("P", `${fmt(data.p, 1)} W`, bl.toArray())}
      {L("T", `${fmt(data.t, 1)} °C`, br.toArray())}
    </>
  );
}

/** Keeps rendering while something moves; `frameloop="demand"` lets the GPU idle otherwise. */
function useKeepAlive() {
  const invalidate = useThree((s) => s.invalidate);
  return () => invalidate();
}
function Effects(props: { data: SceneData; reduced: boolean; selected: Selection; onSelect: (s: Selection) => void }) {
  const keepAlive = useKeepAlive();
  const invalidate = useThree((s) => s.invalidate);
  useEffect(() => {
    invalidate();
  }, [props.data, props.selected, invalidate]);
  return (
    <>
      <Panel {...props} keepAlive={keepAlive} />
      <Sparks active={props.data.state === "short_circuit"} reduced={props.reduced} keepAlive={keepAlive} />
      <Beacon active={props.data.state === "short_circuit"} reduced={props.reduced} />
      <CurrentFlow i={props.data.state === "offline" ? 0 : props.data.i} reduced={props.reduced} keepAlive={keepAlive} />
    </>
  );
}

function Rig({ autoRotate, reduced, controls }: { autoRotate: boolean; reduced: boolean; controls: React.RefObject<CameraControls | null> }) {
  useFrame((st, dt) => {
    if (autoRotate && !reduced && controls.current) {
      controls.current.azimuthAngle += dt * 0.25;
      st.invalidate();
    }
  });
  return null;
}

/** `labelLayer`: a DOM node owned by the parent for the floating labels. drei's default target is torn down
 *  before the labels on unmount (React 19), which throws "removeChild"; a parent-owned layer avoids it. */
export interface PanelSceneProps {
  data: SceneData;
  autoRotate: boolean;
  selected: Selection;
  onSelect: (s: Selection) => void;
  fmt: (v: number, d?: number) => string;
  ariaLabel: string;
  labelLayer?: React.RefObject<HTMLDivElement | null>;
}
const PanelScene = forwardRef<SceneHandle, PanelSceneProps>(function PanelScene({ data, autoRotate, selected, onSelect, fmt, ariaLabel, labelLayer }, ref) {
  const controls = useRef<CameraControls>(null);
  const [dpr, setDpr] = useState(Math.min(2, window.devicePixelRatio || 1));
  const reduced = useMemo(() => matchMedia("(prefers-reduced-motion: reduce)").matches, []);
  useImperativeHandle(
    ref,
    () => ({
      goTo: (p) => {
        const [x, y, z] = PRESETS[p];
        void controls.current?.setLookAt(x, y, z, TARGET.x, TARGET.y, TARGET.z, !reduced);
      },
    }),
    [reduced],
  );
  return (
    <div role="img" aria-label={ariaLabel} className="h-full w-full">
      <Canvas
        shadows
        dpr={dpr}
        frameloop="demand"
        camera={{ position: PRESETS.front, fov: 40, near: 0.1, far: 100 }}
        gl={{ antialias: true, powerPreference: "high-performance" }}
        onPointerMissed={() => onSelect(null)}
      >
        <PerformanceMonitor onDecline={() => setDpr(1)} onIncline={() => setDpr(Math.min(2, window.devicePixelRatio || 1))} />
        <Sky g={data.state === "offline" ? 0 : data.g} />
        <ambientLight intensity={0.35} />
        <hemisphereLight args={["#CFE3F2", "#334155", 0.35]} />
        <Sun g={data.state === "offline" ? 0 : data.g} />
        {/* Local environment (no network download): soft studio light for the glass reflections. */}
        <Environment resolution={128} frames={1}>
          <Lightformer form="rect" intensity={2} position={[0, 4, 3]} scale={[6, 2, 1]} />
          <Lightformer form="rect" intensity={0.8} position={[-4, 2, -2]} scale={[3, 3, 1]} color="#BFDBFE" />
          <Lightformer form="ring" intensity={1.5} position={[4, 3, 2]} scale={1.5} color="#FDE68A" />
        </Environment>
        <Structure />
        <Effects data={data} reduced={reduced} selected={selected} onSelect={onSelect} />
        <Labels data={data} fmt={fmt} portal={labelLayer} />
        <ContactShadows position={[0, 0.001, 0]} opacity={0.45} scale={6} blur={2.4} far={2} frames={1} />
        <CameraControls ref={controls} minDistance={1.6} maxDistance={7} minPolarAngle={0.05} maxPolarAngle={Math.PI / 2 - 0.06} makeDefault />
        <Rig autoRotate={autoRotate} reduced={reduced} controls={controls} />
        <TargetInit controls={controls} />
      </Canvas>
    </div>
  );
});
function TargetInit({ controls }: { controls: React.RefObject<CameraControls | null> }) {
  useEffect(() => {
    const [x, y, z] = PRESETS.front;
    void controls.current?.setLookAt(x, y, z, TARGET.x, TARGET.y, TARGET.z, false);
  }, [controls]);
  return null;
}
export default PanelScene;
