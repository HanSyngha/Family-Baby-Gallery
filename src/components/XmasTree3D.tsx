import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react';
import {
  AdditiveBlending,
  AmbientLight,
  CanvasTexture,
  CatmullRomCurve3,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  ExtrudeGeometry,
  Float32BufferAttribute,
  Group,
  HemisphereLight,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  PointLight,
  Raycaster,
  Scene,
  Shape,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  Texture,
  TextureLoader,
  TubeGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { api, type XmasOrnament } from '../api';
import styles from './XmasTreeModal.module.css';

// ── 공유 좌표계 (SVG viewBox "20 4 320 444" 기준) ──
const VB_X = 20;
const VB_W = 320;
const VB_Y = 4;
const VB_H = 444;
const CX = 180;
const SURFACE = 0.84;

export const AUTO_SPEED = (Math.PI * 2) / 50; // 50초에 한 바퀴
export const IDLE_BEFORE_AUTO_MS = 4000;

export function halfWidthAt(svgY: number): number {
  return Math.max(16, ((144 * (svgY - 56)) / 344) * SURFACE);
}

export function wrapAngle(a: number): number {
  let r = a % (Math.PI * 2);
  if (r > Math.PI) r -= Math.PI * 2;
  if (r <= -Math.PI) r += Math.PI * 2;
  return r;
}

/** 옛 장식(각도 없음)은 놓인 x로 정면 쪽 각도를 계산한다 */
export function ornamentAngle(o: XmasOrnament): number {
  if (typeof o.angle === 'number') return o.angle;
  const svgX = VB_X + o.x * VB_W;
  const hw = halfWidthAt(VB_Y + o.y * VB_H);
  if (hw <= 16) return wrapAngle(o.id * 2.39996);
  return Math.asin(Math.max(-1, Math.min(1, (svgX - CX) / hw)));
}

// ── 3D 월드 좌표 변환 (100 SVG 단위 = 1.0 월드 단위, viewBox 중심 svgY=226 → worldY=0) ──
const WORLD_HALF_H = VB_H / 200; // 2.22
const stageYToWorldY = (y: number) => WORLD_HALF_H - y * (VB_H / 100);
const worldYToStageY = (wy: number) => (WORLD_HALF_H - wy) / (VB_H / 100);

// 4단 원뿔 잎 (SVG 색감·비율과 맞춤)
const TIERS = [
  { apexY: 1.70, baseY: 0.48, radius: 0.64, top: 0x2f855a, bottom: 0x1e5c3e },
  { apexY: 1.10, baseY: -0.26, radius: 0.92, top: 0x2f855a, bottom: 0x1e5c3e },
  { apexY: 0.44, baseY: -0.98, radius: 1.18, top: 0x297a52, bottom: 0x184e34 },
  { apexY: -0.22, baseY: -1.74, radius: 1.40, top: 0x226c48, bottom: 0x13422b },
] as const;

function surfaceRadiusAt(worldY: number): number {
  let r = 0;
  for (const t of TIERS) {
    if (worldY <= t.apexY && worldY >= t.baseY) {
      const tr = t.radius * ((t.apexY - worldY) / (t.apexY - t.baseY));
      if (tr > r) r = tr;
    }
  }
  if (r === 0) {
    if (worldY > TIERS[0].apexY) return 0.16;
    return TIERS[TIERS.length - 1].radius * 0.9;
  }
  return Math.max(0.16, r);
}

const ORNAMENT_OFFSET = 0.15;
const SPRITE_BASE_SIZE = 0.52;

const BULB_COLORS = [0xffe57f, 0xff8a80, 0xfff59d, 0xffd54f, 0xffab91];

function makeGradientCone(
  radius: number,
  height: number,
  topHex: number,
  bottomHex: number,
): ConeGeometry {
  const geo = new ConeGeometry(radius, height, 20, 2, false);
  const pos = geo.attributes.position;
  const topCol = new Color(topHex);
  const botCol = new Color(bottomHex);
  const colors = new Float32Array(pos.count * 3);
  const halfH = height / 2;
  const c = new Color();
  for (let i = 0; i < pos.count; i++) {
    const t = Math.max(0, Math.min(1, (pos.getY(i) + halfH) / height));
    c.copy(botCol).lerp(topCol, t);
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new Float32BufferAttribute(colors, 3));
  return geo;
}

function makeStarGeometry(): ExtrudeGeometry {
  const shape = new Shape();
  const outer = 0.25;
  const inner = 0.105;
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = (i * Math.PI) / 5 + Math.PI / 2;
    const x = Math.cos(a) * r;
    const y = Math.sin(a) * r;
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  shape.closePath();
  const geo = new ExtrudeGeometry(shape, {
    depth: 0.06,
    bevelEnabled: true,
    bevelThickness: 0.018,
    bevelSize: 0.014,
    bevelSegments: 1,
  });
  geo.center();
  return geo;
}

function makeGlowTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 32);
    grad.addColorStop(0, 'rgba(255, 240, 160, 0.95)');
    grad.addColorStop(0.35, 'rgba(255, 224, 110, 0.45)');
    grad.addColorStop(1, 'rgba(255, 224, 110, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
  }
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  return tex;
}

export function isWebGLAvailable(): boolean {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    return !!gl;
  } catch {
    return false;
  }
}

export interface XmasTree3DHandle {
  turnBy: (delta: number) => void;
  holdAutoRotate: (extraMs?: number) => void;
  hitTestFoliage: (clientX: number, clientY: number) => { x: number; y: number; angle: number } | null;
}

interface Props {
  ornaments: XmasOrnament[];
  justPlacedId: number | null;
  initialRot: number;
  canPlace: boolean;
  isDraggingSticker: boolean;
  onSelectOrnament: (o: XmasOrnament) => void;
  onPlaceAt: (x: number, y: number, angle: number) => void;
  onFallback: () => void;
}

interface OrnamentEntry {
  ornament: XmasOrnament;
  sprite: Sprite;
  angle: number;
  baseW: number;
  baseH: number;
  popStart: number | null;
}

const XmasTree3D = forwardRef<XmasTree3DHandle, Props>(function XmasTree3D(
  {
    ornaments,
    justPlacedId,
    initialRot,
    canPlace,
    isDraggingSticker,
    onSelectOrnament,
    onPlaceAt,
    onFallback,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const tagRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  // 최신 props를 rAF·이벤트 핸들러에서 바로 읽기 위한 ref
  const canPlaceRef = useRef(canPlace);
  canPlaceRef.current = canPlace;
  const isDraggingRef = useRef(isDraggingSticker);
  isDraggingRef.current = isDraggingSticker;
  const justPlacedRef = useRef(justPlacedId);
  justPlacedRef.current = justPlacedId;
  const onSelectRef = useRef(onSelectOrnament);
  onSelectRef.current = onSelectOrnament;
  const onPlaceRef = useRef(onPlaceAt);
  onPlaceRef.current = onPlaceAt;
  const onFallbackRef = useRef(onFallback);
  onFallbackRef.current = onFallback;

  // 회전·조작 상태
  const rotRef = useRef(initialRot);
  const lastTouchRef = useRef(0);
  const spinRef = useRef<{ x: number; startRot: number; moved: boolean; id: number } | null>(null);
  const tweenRef = useRef<{ from: number; to: number; start: number } | null>(null);

  // Three.js 런타임 핸들
  const engineRef = useRef<{
    camera: PerspectiveCamera;
    treeGroup: Group;
    ornamentGroup: Group;
    foliageMeshes: Mesh[];
    entries: Map<number, OrnamentEntry>;
    textureCache: Map<string, Texture>;
    loader: TextureLoader;
    raycaster: Raycaster;
    size: { w: number; h: number };
  } | null>(null);

  const hitTestFoliageImpl = (clientX: number, clientY: number) => {
    const host = hostRef.current;
    const eng = engineRef.current;
    if (!host || !eng) return null;
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;
    eng.treeGroup.updateMatrixWorld(true);
    eng.raycaster.setFromCamera(new Vector2(ndcX, ndcY), eng.camera);

    const hits = eng.raycaster.intersectObjects(eng.foliageMeshes, false);
    if (hits.length === 0) return null;

    const local = eng.treeGroup.worldToLocal(hits[0].point.clone());
    const angle = wrapAngle(Math.atan2(local.x, local.z));
    const x = Math.min(0.92, Math.max(0.08, (clientX - rect.left) / rect.width));
    const y = Math.min(0.88, Math.max(0.10, worldYToStageY(local.y)));
    return { x, y, angle };
  };

  useImperativeHandle(ref, () => ({
    turnBy(delta: number) {
      lastTouchRef.current = Date.now();
      tweenRef.current = {
        from: rotRef.current,
        to: rotRef.current + delta,
        start: performance.now(),
      };
    },
    holdAutoRotate(extraMs = 2500) {
      lastTouchRef.current = Date.now() + extraMs;
    },
    hitTestFoliage: hitTestFoliageImpl,
  }));

  // ── Three.js 씬 초기화 & rAF 루프 ──
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: 'low-power',
      });
    } catch {
      onFallbackRef.current();
      return;
    }

    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = SRGBColorSpace;

    const canvas = renderer.domElement;
    canvas.className = styles.treeCanvas;
    canvas.setAttribute('aria-hidden', 'true');
    host.insertBefore(canvas, host.firstChild);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      onFallbackRef.current();
    };
    canvas.addEventListener('webglcontextlost', onContextLost, false);

    const scene = new Scene();
    const camera = new PerspectiveCamera(23, VB_W / VB_H, 0.5, 40);
    camera.position.set(0, 0, 11.2);
    camera.lookAt(0, 0, 0);

    // 은은한 조명
    scene.add(new AmbientLight(0xffffff, 0.25));
    scene.add(new HemisphereLight(0xdff5e6, 0x0b2216, 0.85));

    const keyLight = new DirectionalLight(0xfff6dc, 1.25);
    keyLight.position.set(3.2, 4.8, 6.2);
    scene.add(keyLight);

    const rimLight = new DirectionalLight(0x9bd3e6, 0.42);
    rimLight.position.set(-4.0, 2.2, -4.5);
    scene.add(rimLight);

    const starLight = new PointLight(0xffe57f, 1.15, 4.2, 1.6);
    starLight.position.set(0, 1.88, 0.2);
    scene.add(starLight);

    // 회전하는 트리 그룹 (Y축만 회전)
    const treeGroup = new Group();
    treeGroup.rotation.y = rotRef.current;
    scene.add(treeGroup);

    // 눈 바닥
    const snowGeo = new CylinderGeometry(1.46, 1.54, 0.08, 24);
    const snowMat = new MeshStandardMaterial({
      color: 0xe6f5ee,
      roughness: 0.95,
      metalness: 0,
      transparent: true,
      opacity: 0.28,
    });
    const snowMesh = new Mesh(snowGeo, snowMat);
    snowMesh.position.y = -2.04;
    treeGroup.add(snowMesh);

    // 갈색 기둥
    const trunkGeo = new CylinderGeometry(0.21, 0.26, 0.62, 12);
    const trunkMat = new MeshStandardMaterial({
      color: 0x6b3e26,
      roughness: 0.9,
      metalness: 0.02,
    });
    const trunkMesh = new Mesh(trunkGeo, trunkMat);
    trunkMesh.position.y = -1.78;
    treeGroup.add(trunkMesh);

    // 4단 원뿔 잎
    const foliageMeshes: Mesh[] = [];
    const foliageMat = new MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.82,
      metalness: 0.04,
    });
    for (const tier of TIERS) {
      const h = tier.apexY - tier.baseY;
      const geo = makeGradientCone(tier.radius, h, tier.top, tier.bottom);
      const mesh = new Mesh(geo, foliageMat);
      mesh.position.y = (tier.apexY + tier.baseY) / 2;
      treeGroup.add(mesh);
      foliageMeshes.push(mesh);
    }

    // 둘레를 감는 금빛 가랜드
    const garlandPts: Vector3[] = [];
    const garlandTurns = 4.2;
    const garlandSamples = 84;
    for (let i = 0; i <= garlandSamples; i++) {
      const t = i / garlandSamples;
      const wy = 1.44 - t * 3.04;
      const a = t * Math.PI * 2 * garlandTurns;
      const drape = Math.sin(t * Math.PI * 2 * garlandTurns * 2) * 0.04;
      const r = surfaceRadiusAt(wy) + 0.03;
      garlandPts.push(new Vector3(Math.sin(a) * r, wy + drape, Math.cos(a) * r));
    }
    const garlandCurve = new CatmullRomCurve3(garlandPts);
    const garlandGeo = new TubeGeometry(garlandCurve, 96, 0.022, 5, false);
    const garlandMat = new MeshStandardMaterial({
      color: 0xf7d060,
      emissive: 0x8a6510,
      emissiveIntensity: 0.3,
      roughness: 0.35,
      metalness: 0.65,
    });
    const garlandMesh = new Mesh(garlandGeo, garlandMat);
    treeGroup.add(garlandMesh);

    // 반짝이는 전구 (InstancedMesh 2개로 드로우콜 최소화)
    const BULB_COUNT = 28;
    const bulbGeo = new SphereGeometry(0.036, 6, 6);
    const bulbMat = new MeshBasicMaterial({ color: 0xffffff });
    const bulbInst = new InstancedMesh(bulbGeo, bulbMat, BULB_COUNT);

    const haloGeo = new SphereGeometry(0.068, 6, 6);
    const haloMat = new MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
      blending: AdditiveBlending,
    });
    const haloInst = new InstancedMesh(haloGeo, haloMat, BULB_COUNT);

    const bulbBase: { pos: Vector3; phase: number; speed: number }[] = [];
    const dummy = new Object3D();
    const tmpCol = new Color();
    for (let i = 0; i < BULB_COUNT; i++) {
      const t = (i + 0.5) / BULB_COUNT;
      const wy = 1.46 - t * 3.04;
      const a = i * 2.3999632; // 황금각으로 골고루 배치
      const r = surfaceRadiusAt(wy) + 0.045;
      const pos = new Vector3(Math.sin(a) * r, wy, Math.cos(a) * r);
      bulbBase.push({ pos, phase: i * 1.37, speed: 1.8 + (i % 5) * 0.35 });

      dummy.position.copy(pos);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      bulbInst.setMatrixAt(i, dummy.matrix);
      haloInst.setMatrixAt(i, dummy.matrix);

      tmpCol.setHex(BULB_COLORS[i % BULB_COLORS.length]);
      bulbInst.setColorAt(i, tmpCol);
      haloInst.setColorAt(i, tmpCol);
    }
    bulbInst.instanceMatrix.needsUpdate = true;
    haloInst.instanceMatrix.needsUpdate = true;
    if (bulbInst.instanceColor) bulbInst.instanceColor.needsUpdate = true;
    if (haloInst.instanceColor) haloInst.instanceColor.needsUpdate = true;
    treeGroup.add(bulbInst);
    treeGroup.add(haloInst);

    // 꼭대기 빛나는 별
    const starGeo = makeStarGeometry();
    const starMat = new MeshStandardMaterial({
      color: 0xffe066,
      emissive: 0xf5b700,
      emissiveIntensity: 0.65,
      roughness: 0.25,
      metalness: 0.55,
    });
    const starMesh = new Mesh(starGeo, starMat);
    starMesh.position.set(0, 1.88, 0);
    treeGroup.add(starMesh);

    const glowTex = makeGlowTexture();
    const starGlowMat = new SpriteMaterial({
      map: glowTex,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      blending: AdditiveBlending,
    });
    const starGlow = new Sprite(starGlowMat);
    starGlow.position.set(0, 1.88, 0);
    starGlow.scale.set(0.92, 0.92, 1);
    treeGroup.add(starGlow);

    // 장식 스프라이트 그룹
    const ornamentGroup = new Group();
    treeGroup.add(ornamentGroup);

    const entries = new Map<number, OrnamentEntry>();
    const textureCache = new Map<string, Texture>();
    const loader = new TextureLoader();
    const raycaster = new Raycaster();
    const size = { w: 320, h: 444 };

    engineRef.current = {
      camera,
      treeGroup,
      ornamentGroup,
      foliageMeshes,
      entries,
      textureCache,
      loader,
      raycaster,
      size,
    };

    // 캔버스 크기 동기화
    const syncSize = () => {
      const rect = host.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      size.w = w;
      size.h = h;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    };
    syncSize();

    const ro = new ResizeObserver(syncSize);
    ro.observe(host);

    // rAF 루프 (visibilitychange 시 정지, prefers-reduced-motion 존중)
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    let raf = 0;
    let disposed = false;
    let prev = performance.now();
    const projVec = new Vector3();

    const renderFrame = (now: number) => {
      if (disposed) return;
      const dt = Math.min(0.1, (now - prev) / 1000);
      prev = now;

      // 회전 갱신
      const tw = tweenRef.current;
      if (tw) {
        const t = Math.min(1, (now - tw.start) / 600);
        const e = 1 - Math.pow(1 - t, 3);
        rotRef.current = tw.from + (tw.to - tw.from) * e;
        if (t >= 1) tweenRef.current = null;
      } else if (
        !reduceMotion &&
        !spinRef.current &&
        !isDraggingRef.current &&
        Date.now() - lastTouchRef.current > IDLE_BEFORE_AUTO_MS
      ) {
        rotRef.current = wrapAngle(rotRef.current + AUTO_SPEED * dt);
      }

      treeGroup.rotation.y = rotRef.current;

      // 전구 깜빡임 & 별 은은한 맥박
      if (!reduceMotion) {
        const sec = now * 0.001;
        for (let i = 0; i < BULB_COUNT; i++) {
          const b = bulbBase[i];
          const pulse = 0.78 + 0.34 * (0.5 + 0.5 * Math.sin(sec * b.speed + b.phase));
          dummy.position.copy(b.pos);
          dummy.scale.setScalar(pulse);
          dummy.updateMatrix();
          bulbInst.setMatrixAt(i, dummy.matrix);
          dummy.scale.setScalar(pulse * 1.15);
          dummy.updateMatrix();
          haloInst.setMatrixAt(i, dummy.matrix);
        }
        bulbInst.instanceMatrix.needsUpdate = true;
        haloInst.instanceMatrix.needsUpdate = true;

        const starPulse = 0.88 + 0.14 * Math.sin(sec * 2.1);
        starGlow.scale.set(starPulse, starPulse, 1);
        starGlowMat.opacity = 0.62 + 0.16 * Math.sin(sec * 2.1);
      }

      // 방금 단 장식 팝 애니메이션
      entries.forEach(entry => {
        if (entry.popStart !== null) {
          const t = Math.min(1, (now - entry.popStart) / 420);
          // easeOutBack
          const c1 = 1.70158;
          const c3 = c1 + 1;
          const s = 0.2 + 0.8 * (1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2));
          entry.sprite.scale.set(entry.baseW * s, entry.baseH * s, 1);
          if (t >= 1) {
            entry.popStart = null;
            entry.sprite.scale.set(entry.baseW, entry.baseH, 1);
          }
        }
      });

      // 앞·옆을 향한 스티커는 잎에 잘리지 않게(카메라를 향한 평면이 원뿔을 파고들어 반쪽이 잘렸다),
      // 뒤로 넘어간 스티커만 잎에 가려지게 깊이 검사를 켠다. 앞쪽일수록 나중에 그린다.
      entries.forEach(entry => {
        const facing = Math.cos(entry.angle + treeGroup.rotation.y);
        const mat = entry.sprite.material as SpriteMaterial;
        const wantDepth = facing < -0.2;
        if (mat.depthTest !== wantDepth) { mat.depthTest = wantDepth; mat.needsUpdate = true; }
        entry.sprite.renderOrder = wantDepth ? 0 : 10 + Math.round((facing + 1) * 50);
      });

      treeGroup.updateMatrixWorld(true);
      renderer.render(scene, camera);

      // 정면 장식 이름표 HTML 투영 (DOM 직접 갱신 → 리액트 리렌더 0회)
      const justId = justPlacedRef.current;
      entries.forEach((entry, id) => {
        const el = tagRefs.current.get(id);
        if (!el) return;
        const zFacing = Math.cos(entry.angle + rotRef.current);
        const show = zFacing > 0.72 || justId === id;
        if (!show) {
          if (el.style.display !== 'none') el.style.display = 'none';
          return;
        }
        entry.sprite.getWorldPosition(projVec);
        projVec.y -= entry.baseH * 0.48;
        projVec.project(camera);
        const px = (projVec.x * 0.5 + 0.5) * size.w;
        const py = (-projVec.y * 0.5 + 0.5) * size.h;
        if (el.style.display === 'none') el.style.display = 'flex';
        el.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, 0)`;
        el.style.zIndex = String(10 + Math.round(zFacing * 50));
      });

      raf = requestAnimationFrame(renderFrame);
    };

    const startLoop = () => {
      if (disposed || raf !== 0) return;
      prev = performance.now();
      raf = requestAnimationFrame(renderFrame);
    };
    const stopLoop = () => {
      if (raf !== 0) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    const onVisibility = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) startLoop();

    return () => {
      disposed = true;
      stopLoop();
      document.removeEventListener('visibilitychange', onVisibility);
      ro.disconnect();
      canvas.removeEventListener('webglcontextlost', onContextLost);

      // 텍스처·지오메트리·재질 정리
      entries.forEach(e => {
        e.sprite.material.dispose();
      });
      entries.clear();
      textureCache.forEach(tex => tex.dispose());
      textureCache.clear();
      glowTex.dispose();

      scene.traverse(obj => {
        const mesh = obj as Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material;
        if (Array.isArray(mat)) mat.forEach(m => m.dispose());
        else if (mat) mat.dispose();
      });

      renderer.dispose();
      if (canvas.parentNode === host) host.removeChild(canvas);
      engineRef.current = null;
    };
  }, []);

  // ── 장식 목록 변경 시 스프라이트 동기화 ──
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;

    const nextIds = new Set(ornaments.map(o => o.id));

    // 빠진 장식 제거
    eng.entries.forEach((entry, id) => {
      if (!nextIds.has(id)) {
        eng.ornamentGroup.remove(entry.sprite);
        entry.sprite.material.dispose();
        eng.entries.delete(id);
      }
    });

    // 새 장식 추가
    for (const o of ornaments) {
      const existing = eng.entries.get(o.id);
      if (existing) {
        existing.ornament = o;
        if (justPlacedId === o.id && existing.popStart === null) {
          existing.popStart = performance.now();
        }
        continue;
      }

      const angle = ornamentAngle(o);
      const wy = stageYToWorldY(o.y);
      const r = surfaceRadiusAt(wy) + ORNAMENT_OFFSET;
      const url = api.xmasStickerUrl(o.sticker);

      const mat = new SpriteMaterial({
        transparent: true,
        depthTest: true,
        depthWrite: false,
      });
      const sprite = new Sprite(mat);
      sprite.position.set(Math.sin(angle) * r, wy, Math.cos(angle) * r);
      sprite.scale.set(SPRITE_BASE_SIZE, SPRITE_BASE_SIZE, 1);
      sprite.userData.ornamentId = o.id;

      const entry: OrnamentEntry = {
        ornament: o,
        sprite,
        angle,
        baseW: SPRITE_BASE_SIZE,
        baseH: SPRITE_BASE_SIZE,
        popStart: justPlacedId === o.id ? performance.now() : null,
      };

      const applyTexture = (tex: Texture) => {
        if (!eng.entries.has(o.id)) return;
        mat.map = tex;
        mat.needsUpdate = true;
        const img = tex.image as { width?: number; height?: number } | undefined;
        if (img && img.width && img.height) {
          const aspect = img.width / img.height;
          if (aspect >= 1) {
            entry.baseW = SPRITE_BASE_SIZE;
            entry.baseH = SPRITE_BASE_SIZE / aspect;
          } else {
            entry.baseW = SPRITE_BASE_SIZE * aspect;
            entry.baseH = SPRITE_BASE_SIZE;
          }
          if (entry.popStart === null) {
            sprite.scale.set(entry.baseW, entry.baseH, 1);
          }
        }
      };

      const cached = eng.textureCache.get(url);
      if (cached) {
        applyTexture(cached);
      } else {
        eng.loader.load(url, tex => {
          if (!engineRef.current || !eng.entries.has(o.id)) {
            tex.dispose();
            return;
          }
          const already = eng.textureCache.get(url);
          if (already) {
            tex.dispose();
            applyTexture(already);
            return;
          }
          tex.colorSpace = SRGBColorSpace;
          eng.textureCache.set(url, tex);
          applyTexture(tex);
        });
      }

      eng.ornamentGroup.add(sprite);
      eng.entries.set(o.id, entry);
    }
  }, [ornaments, justPlacedId]);

  // ── 포인터 조작 (가로 회전 + 탭 raycast) ──
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    lastTouchRef.current = Date.now();
    tweenRef.current = null;
    spinRef.current = { x: e.clientX, startRot: rotRef.current, moved: false, id: e.pointerId };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = spinRef.current;
    if (!s || s.id !== e.pointerId) return;
    const dx = e.clientX - s.x;
    if (!s.moved && Math.abs(dx) < 8) return;
    if (!s.moved) {
      s.moved = true;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }
    const w = hostRef.current?.getBoundingClientRect().width || 300;
    rotRef.current = s.startRot + dx / (w * 0.42);
    lastTouchRef.current = Date.now();
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = spinRef.current;
    spinRef.current = null;
    lastTouchRef.current = Date.now();
    if (!s || s.moved) return;
    if ((e.target as HTMLElement).closest('button')) return;

    const host = hostRef.current;
    const eng = engineRef.current;
    if (!host || !eng) return;
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    eng.treeGroup.updateMatrixWorld(true);
    eng.raycaster.setFromCamera(new Vector2(ndcX, ndcY), eng.camera);

    const sprites = Array.from(eng.entries.values(), entry => entry.sprite);
    const spriteHits = eng.raycaster.intersectObjects(sprites, false);
    const foliageHits = eng.raycaster.intersectObjects(eng.foliageMeshes, false);
    const foliageDist = foliageHits.length > 0 ? foliageHits[0].distance : Infinity;

    // 1. 앞쪽에 보이는 장식을 눌렀으면 상세 팝업
    for (const hit of spriteHits) {
      const id = hit.object.userData.ornamentId as number | undefined;
      if (id === undefined) continue;
      const entry = eng.entries.get(id);
      if (!entry) continue;
      const zFacing = Math.cos(entry.angle + rotRef.current);
      if (zFacing > -0.15 && hit.distance <= foliageDist + 0.2) {
        onSelectRef.current(entry.ornament);
        return;
      }
    }

    // 2. 달기 가능할 때 잎을 눌렀으면 그 자리에 달기 (잎 밖이면 아무 일 없음)
    if (canPlaceRef.current && foliageHits.length > 0) {
      const local = eng.treeGroup.worldToLocal(foliageHits[0].point.clone());
      const angle = wrapAngle(Math.atan2(local.x, local.z));
      const x = Math.min(0.92, Math.max(0.08, (e.clientX - rect.left) / rect.width));
      const y = Math.min(0.88, Math.max(0.10, worldYToStageY(local.y)));
      onPlaceRef.current(x, y, angle);
    }
  };

  const onPointerCancel = () => {
    spinRef.current = null;
  };

  return (
    <div
      ref={hostRef}
      className={styles.tree3DHost}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      {/* 정면 장식 이름표 HTML 오버레이 (매 프레임 rAF에서 위치만 갱신) */}
      <div className={styles.tagLayer} aria-hidden="true">
        {ornaments.map(o => (
          <div
            key={o.id}
            ref={el => {
              if (el) tagRefs.current.set(o.id, el);
              else tagRefs.current.delete(o.id);
            }}
            className={`${styles.ornamentTag} ${styles.ornamentTag3D}`}
            style={{ display: 'none' }}
          >
            <span className={styles.ornamentName}>{o.userName}</span>
            {o.day > 0 && <span className={styles.ornamentDay}>설이 {o.day}일</span>}
          </div>
        ))}
      </div>
    </div>
  );
});

export default XmasTree3D;
