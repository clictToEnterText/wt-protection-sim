import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type {
  BallisticsData,
  CrewVitalityConfig,
  CustomShotAngleConfig,
  DamagedModuleReport,
  DmNodeMeta,
  HoverInfo,
  MountPart,
  ProtectionMapStatus,
  ShellData,
  ShotSimulationResult,
  SimulationOptions,
  VehicleDmData,
  ViewMode,
  XrayFilterKey,
} from '../types';
import { XRAY_FILTER_ITEMS } from '../types';
import {
  evaluateHoverPoint,
  getArmorHeatmapColor,
  simulateShot,
  type RaycastMeshEntry,
} from '../sim/ballistics';
import {
  computeBvhWorldBbox,
  createBvhScene,
  updateBvhSceneTransforms,
  type BvhNodeInput,
  type BvhScene,
} from '../sim/bvh';
import {
  runProtectionMapPassBvh,
  WORKER_PM_PASS_SIZES,
  type ProtectionMapComputeParams,
  type ProtectionMapWorkerError,
  type ProtectionMapWorkerPassResult,
  type SerializedSimulationOptions,
  type WorkerNodeInitPayload,
} from '../sim/protectionMapWorker';

export interface SceneCallbacks {
  onHover: (info: HoverInfo | null) => void;
  onShot: (result: ShotSimulationResult) => void;
  onProtectionMapChange?: (status: ProtectionMapStatus) => void;
  onShotCleared?: () => void;
  onConsumedEraChange?: (consumedNodes: string[]) => void;
}

interface OfficialXrayStyle {
  color: number;
  translucent: boolean;
  opacity: number;
}

/**
 * 战雷官方 24 类 X-Ray 原版配色表（源自官方 config/gameparams.blk -> armorPartNamesGround.viewer_xray.p）
 * 统一用于高精度 xrayGroup 网格及 collisionGroup 回退内构网格
 */
function getInternalModuleColor(nodeName: string, meta?: DmNodeMeta): OfficialXrayStyle {
  const nl = nodeName.toLowerCase();
  const base = nl.replace(/_dm$/, '').replace(/_xray$/, '');
  const ac = (meta?.armorClass || '').toLowerCase();

  // 1. 车长周视镜（必须在 commander 乘员判定之前）
  if (nl.startsWith('commander_panoramic_sight')) {
    return { color: 0xb0e0e6, translucent: false, opacity: 0.98 };
  }

  // 2. 驾驶操纵装置（必须在 driver 乘员判定之前）
  if (nl.startsWith('driver_controls')) {
    return { color: 0x5fb4f5, translucent: false, opacity: 0.98 };
  }

  // 3. 车组成员
  if (
    base === 'driver' ||
    /^driver_\d+$/.test(base) ||
    nl.startsWith('driver_') ||
    base === 'gunner' ||
    /^gunner_\d+$/.test(base) ||
    nl.startsWith('gunner_') ||
    base === 'commander' ||
    /^commander_\d+$/.test(base) ||
    nl === 'commander_dm' ||
    nl === 'commander_xray' ||
    base === 'loader' ||
    /^loader_\d+$/.test(base) ||
    nl.startsWith('loader_') ||
    nl.startsWith('machine_gunner') ||
    nl.startsWith('radioman') ||
    meta?.category === 'crew'
  ) {
    return { color: 0xd2c7a6, translucent: false, opacity: 0.98 };
  }

  // 4. 固定弹药架外壳（柔和深灰红，与单发深红炮弹区分）
  if (nl.startsWith('ammo_rack_')) {
    return { color: 0x8a3a3a, translucent: false, opacity: 0.98 };
  }

  // 5. 弹药架 / 炮弹
  if (nl.startsWith('ammo_') || base === 'ammo' || meta?.category === 'ammo') {
    return { color: 0xcc0000, translucent: false, opacity: 0.98 };
  }

  // 6. 防护弹药隔舱 / 防火墙（官方深红）
  if (nl.startsWith('firewall_armor')) {
    return { color: 0xcc0000, translucent: false, opacity: 0.96 };
  }

  // 7. 油箱（官方亮橙）
  if (nl.startsWith('fuel_tank') || meta?.category === 'fuel') {
    return { color: 0xff9900, translucent: false, opacity: 0.98 };
  }

  // 8. 发动机（绿色）
  if (nl.startsWith('engine') || base === 'engine') {
    return { color: 0x4ba650, translucent: false, opacity: 0.98 };
  }

  // 9. 变速箱（浅绿）
  if (nl.startsWith('transmission') || base === 'transmission') {
    return { color: 0x7bbc5f, translucent: false, opacity: 0.98 };
  }

  // 10. 散热器（浅灰绿）
  if (nl.startsWith('radiator') || base === 'radiator') {
    return { color: 0xb9cdb0, translucent: false, opacity: 0.98 };
  }

  // 11. 高低机 / 耳轴 / 炮塔液压（天蓝；必须在 gun_ 武器判定前识别 gun_trunnion）
  if (
    nl.startsWith('drive_turret_v') ||
    nl.startsWith('gun_trunnion') ||
    nl.startsWith('turret_hydraulics')
  ) {
    return { color: 0x58a5ec, translucent: false, opacity: 0.98 };
  }

  // 12. 方向机（浅青蓝）
  if (nl.startsWith('drive_turret_h')) {
    return { color: 0x58c8ec, translucent: false, opacity: 0.98 };
  }

  // 13. 炮闩 / 炮管 / 机枪（亮珊瑚红）
  if (
    nl.startsWith('cannon_breech') ||
    (nl.startsWith('gun_barrel') && !nl.includes('armor')) ||
    nl.startsWith('mg_') ||
    (meta?.category === 'gun' && !nl.includes('armor'))
  ) {
    return { color: 0xee5050, translucent: false, opacity: 0.98 };
  }

  // 14. 观瞄设备 / 传感器（淡冰蓝）
  if (nl.startsWith('optic') || nl.startsWith('radar') || nl.startsWith('aps_sensor')) {
    return { color: 0x9fc5e8, translucent: false, opacity: 0.98 };
  }

  // 15. 自动装弹机（浅粉红）
  if (nl.startsWith('autoloader')) {
    return { color: 0xffc2cc, translucent: false, opacity: 0.98 };
  }

  // 16. 供电 / 滑环 / APU（亮黄绿）
  if (
    nl.startsWith('power_system') ||
    nl.startsWith('slip_ring') ||
    nl.startsWith('auxiliary_power_unit')
  ) {
    return { color: 0xa8f246, translucent: false, opacity: 0.98 };
  }

  // 17. 电子设备（淡紫）
  if (nl.startsWith('electronic_equipment')) {
    return { color: 0xe6ccff, translucent: false, opacity: 0.98 };
  }

  // 18. 火控系统（紫色）
  if (nl.startsWith('fire_control_system')) {
    return { color: 0xb980d1, translucent: false, opacity: 0.98 };
  }

  // 19. 电台（浅黄）
  if (nl.startsWith('radio_station')) {
    return { color: 0xfdfd94, translucent: false, opacity: 0.98 };
  }

  // 20. 防崩落衬层（米白）
  if (
    nl.startsWith('spall_liner') ||
    nl.startsWith('nbc_liner') ||
    ac.includes('aramide') ||
    ac.includes('nbc_liner') ||
    meta?.category === 'spall_liner' ||
    meta?.isSpallLiner
  ) {
    return { color: 0xf5f5dc, translucent: false, opacity: 0.92 };
  }

  // 21. 复合装甲 / 侧裙复合 / 内部隔板（淡青蓝半透明 opacity 0.55）
  if (
    nl.startsWith('composite_armor') ||
    nl.startsWith('ex_skirt_composite_armor') ||
    nl.startsWith('armoured_partition') ||
    nl.startsWith('ex_era_') ||
    meta?.category === 'composite'
  ) {
    return { color: 0xade0ff, translucent: true, opacity: 0.55 };
  }

  // 回退按大类
  if (meta?.category === 'engine') {
    return { color: 0x4ba650, translucent: false, opacity: 0.98 };
  }
  if (meta?.category === 'module') {
    return { color: 0xe6ccff, translucent: false, opacity: 0.98 };
  }
  return { color: 0x94a3b8, translucent: false, opacity: 0.96 };
}

function createOfficialXrayMaterial(nodeName: string, meta?: DmNodeMeta): THREE.MeshStandardMaterial {
  const style = getInternalModuleColor(nodeName, meta);
  return new THREE.MeshStandardMaterial({
    color: style.color,
    emissive: style.color,
    emissiveIntensity: 0.12,
    metalness: 0.2,
    roughness: 0.55,
    transparent: style.translucent,
    opacity: style.opacity,
    depthWrite: !style.translucent,
    side: THREE.DoubleSide,
  });
}

/**
 * 完全损毁本体材质（配件与乘员统一使用）：
 * 纯正深炭黑金属立体着色（核心 0x0c0f15 + 柔和冷灰蓝漫反射/高光 0x4b5d70），
 * 绝对不含任何红色 Fresnel 污染，轮廓红线由独立 BackSide 屏幕空间描边网格负责。
 */
function createDestroyedSolidBlackMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uBaseDark: { value: new THREE.Color(0x0c0f15) },
      uLitColor: { value: new THREE.Color(0x4b5d70) },
      uSpecColor: { value: new THREE.Color(0x88a0b8) },
    },
    vertexShader: `
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vViewDir = normalize(cameraPosition - worldPos.xyz);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uBaseDark;
      uniform vec3 uLitColor;
      uniform vec3 uSpecColor;
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      void main() {
        vec3 N = normalize(vNormalW);
        vec3 V = normalize(vViewDir);
        if (dot(N, V) < 0.0) N = -N;

        vec3 L1 = normalize(vec3(0.55, 0.78, 0.48));
        vec3 L2 = normalize(vec3(-0.62, 0.32, -0.58));
        float diff1 = max(dot(N, L1), 0.0);
        float diff2 = max(dot(N, L2), 0.0) * 0.42;
        float hemi = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);

        vec3 H1 = normalize(L1 + V);
        float spec = pow(max(dot(N, H1), 0.0), 26.0) * 0.34;
        float ndotv = clamp(dot(N, V), 0.0, 1.0);
        float coolRim = pow(1.0 - ndotv, 3.2) * 0.14;

        float shade = clamp(diff1 * 0.44 + diff2 * 0.24 + hemi * 0.15 + coolRim, 0.0, 0.68);
        vec3 col = mix(uBaseDark, uLitColor, shade) + uSpecColor * spec;
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    side: THREE.DoubleSide,
  });
}

/**
 * 完全损毁锐利纯红轮廓描边材质（Dedicated BackSide Constant-Screen-Width Outline）：
 * 顶点变换至裁剪空间后，沿屏幕空间法线外扩恒定像素宽度，输出纯净战雷亮红，绝不糊成红雾。
 */
function createDestroyedOutlineMaterial(width: number, height: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uResolution: { value: new THREE.Vector2(Math.max(1, width), Math.max(1, height)) },
      uOutlinePx: { value: 2.8 },
    },
    vertexShader: `
      uniform vec2 uResolution;
      uniform float uOutlinePx;
      void main() {
        vec3 inflatedPos = position + normal * 0.0028;
        vec4 clipPos = projectionMatrix * modelViewMatrix * vec4(inflatedPos, 1.0);
        vec3 viewNormal = normalize(normalMatrix * normal);
        vec4 clipNormal = projectionMatrix * vec4(viewNormal, 0.0);
        vec2 screenDir = clipNormal.xy;
        float len = length(screenDir);
        if (len > 1e-5) {
          screenDir /= len;
          vec2 offsetNdc = screenDir * (uOutlinePx * 2.0 / uResolution);
          clipPos.xy += offsetNdc * clipPos.w;
        }
        clipPos.z += 0.00008 * clipPos.w;
        gl_Position = clipPos;
      }
    `,
    fragmentShader: `
      void main() {
        gl_FragColor = vec4(1.0, 0.16, 0.16, 1.0);
      }
    `,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: true,
    transparent: true,
    toneMapped: false,
  });
}

/**
 * 幽灵半透明 X-Ray 车体轮廓着色器
 */
function createGhostHullMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uFillColor: { value: new THREE.Color(0x233447) },
      uEdgeColor: { value: new THREE.Color(0xaed9ff) },
    },
    vertexShader: `
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vViewDir = normalize(cameraPosition - worldPos.xyz);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uFillColor;
      uniform vec3 uEdgeColor;
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      void main() {
        float ndotv = abs(dot(normalize(vNormalW), normalize(vViewDir)));
        float edge = pow(clamp(1.0 - ndotv, 0.0, 1.0), 2.1);
        vec3 col = mix(uFillColor, uEdgeColor, edge);
        float alpha = mix(0.11, 0.58, edge);
        gl_FragColor = vec4(col, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
  });
}

/**
 * 创建 4 片十字梯形稳定尾翼（用于 APFSDS 与 HEAT-FS）
 */
function createCruciformFins(
  finMat: THREE.Material,
  baseZ: number,
  finLen: number,
  finSpan: number,
  hubR: number,
  thickness = 0.0035,
): THREE.Group {
  const finGroup = new THREE.Group();
  // 在 XY 平面绘制梯形再旋转到 YZ 平面（X->Z, Y->径向）
  const shape = new THREE.Shape();
  shape.moveTo(0, hubR * 0.85);
  shape.lineTo(finLen, hubR * 0.85);
  shape.lineTo(finLen * 0.68, finSpan);
  shape.lineTo(finLen * 0.06, finSpan);
  shape.closePath();

  const extrudeGeo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: false,
  });
  extrudeGeo.translate(0, 0, -thickness * 0.5);
  // 绕 Y 轴旋转 -90°：原 +X(长度) -> +Z，原 +Y(展长) -> +Y
  extrudeGeo.rotateY(-Math.PI / 2);

  for (let i = 0; i < 4; i++) {
    const fin = new THREE.Mesh(extrudeGeo, finMat);
    fin.rotation.z = (i * Math.PI) / 2;
    fin.position.z = baseZ;
    finGroup.add(fin);
  }
  return finGroup;
}

interface AnimatedRayItem {
  kind: ShotSimulationResult['rays'][number]['kind'];
  from: THREE.Vector3;
  to: THREE.Vector3;
  startTime: number;
  endTime: number;
  lengthScaleStart?: number;
  lengthScaleEnd?: number;
  speedRatio?: number;
  line: THREE.Line;
}

interface SpallRayRecord {
  kind: 'spall' | 'aphe';
  from: THREE.Vector3;
  to: THREE.Vector3;
  startTime: number;
  endTime: number;
}

interface FireEffectInstance {
  group: THREE.Group;
  hitTimeSec: number;
  radiusScale: number;
  outerFlames: { mesh: THREE.Mesh; baseScale: THREE.Vector3; phase: number; speed: number }[];
  innerFlames: { mesh: THREE.Mesh; baseScale: THREE.Vector3; phase: number; speed: number }[];
  embers: THREE.Points;
  emberPosAttr: THREE.BufferAttribute;
  emberCount: number;
  emberSeeds: Float32Array; // [angle, radius, speed, phase] per ember
}

interface FuelExplosionEffectInstance {
  startTimeSec: number;
  origin: THREE.Vector3;
  fireball: THREE.Mesh;
  core: THREE.Mesh;
  ring: THREE.Mesh;
  droplets: THREE.Points;
  dropletPosAttr: THREE.BufferAttribute;
  dropletVel: Float32Array; // vx, vy, vz per droplet
  dropletCount: number;
}

export class ProtectionScene {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private loader = new GLTFLoader();
  private callbacks: SceneCallbacks;

  private floorMesh: THREE.Mesh;
  private gridHelper: THREE.GridHelper;

  private vehicleRoot = new THREE.Group();
  private hullRoot = new THREE.Group();
  private turretPivotGroup = new THREE.Group();
  private gunPivotGroup = new THREE.Group();
  private visualMeshes: THREE.Mesh[] = [];
  private xrayMeshes: THREE.Mesh[] = [];
  private fxGroup = new THREE.Group();
  private hoverMarkerGroup = new THREE.Group();

  private collisionEntries: RaycastMeshEntry[] = [];
  private collisionMeshMap = new Map<string, THREE.Mesh>();
  private xrayMeshByBaseName = new Map<string, THREE.Mesh[]>();
  private bvhScene: BvhScene | null = null;

  private dmData: VehicleDmData | null = null;
  private ballistics: BallisticsData | null = null;
  private currentShell: ShellData | null = null;
  private distanceM = 500;
  private viewMode: ViewMode = 'analysis';
  private hideExternalArmor = false;
  private includeCameraPitch = false;
  private showingHitReplay = false;

  // 炮塔与火炮姿态角
  private turretYawDeg = 0;
  private gunPitchDeg = 0;

  // 新增配置状态
  private crewVitality: CrewVitalityConfig = { level: 0, qualification: 'basic' };
  private customAngle: CustomShotAngleConfig = { enabled: false, azimuthDeg: 0, elevationDeg: 0 };
  private xrayVisibleFilters = new Set<XrayFilterKey>(XRAY_FILTER_ITEMS.map((item) => item.key));
  private ammoDistributionEnabled = false;
  private emptyAmmoNodes = new Set<string>();
  private emptyAmmoBaseNames = new Set<string>();
  private loadedExplosiveShellCount?: number;
  private loadedExplosiveTntKg?: number;
  private playbackSpeed = 1.0;

  // ERA 爆反击穿消耗状态
  private keepConsumedEra = false;
  private consumedEraNodes = new Set<string>();

  // 共享材质：幽灵车体 + 完全损毁（纯黑质感体 + 锐利 1.85px 纯红 BackSide 轮廓描边）+ 轻/重伤 HSV 50°→0° + 消耗爆反焦黑态
  private ghostHullMat = createGhostHullMaterial();
  private destroyedSolidBlackMat = createDestroyedSolidBlackMaterial();
  private destroyedOutlineMat: THREE.ShaderMaterial;
  private activeDestroyedOutlines = new Set<THREE.Mesh>();

  private consumedEraMat = new THREE.MeshStandardMaterial({
    color: 0x1e1b18,
    emissive: 0x3b1508,
    emissiveIntensity: 0.35,
    roughness: 0.88,
    metalness: 0.15,
    side: THREE.DoubleSide,
  });

  private damagedMat = new THREE.MeshStandardMaterial({
    color: 0xfacc15,
    emissive: 0xca8a04,
    emissiveIntensity: 0.38,
    roughness: 0.44,
    metalness: 0.18,
    side: THREE.DoubleSide,
  });
  private criticalOrangeMat = new THREE.MeshStandardMaterial({
    color: 0xf97316,
    emissive: 0xc2410c,
    emissiveIntensity: 0.46,
    roughness: 0.42,
    metalness: 0.2,
    side: THREE.DoubleSide,
  });
  private criticalRedMat = new THREE.MeshStandardMaterial({
    color: 0xef4444,
    emissive: 0xb91c1c,
    emissiveIntensity: 0.5,
    roughness: 0.42,
    metalness: 0.2,
    side: THREE.DoubleSide,
  });

  private hoveredMesh: THREE.Mesh | null = null;
  private lastHoverHitPoint: THREE.Vector3 | null = null;

  // 动画播放状态
  private activeShot: ShotSimulationResult | null = null;
  private lastAnimFrameMs = 0;
  private animElapsedSec = 0;
  private animRays: AnimatedRayItem[] = [];
  private spallRays: SpallRayRecord[] = [];
  private spallLinesMesh: THREE.LineSegments | null = null;
  private spallPosAttr: THREE.BufferAttribute | null = null;
  private spallColorAttr: THREE.BufferAttribute | null = null;
  private spallHeadsPoints: THREE.Points | null = null;
  private spallHeadPosAttr: THREE.BufferAttribute | null = null;
  private projectileMesh: THREE.Group | null = null;
  private penSparkMesh: THREE.Mesh | null = null;
  private impactGlowMesh: THREE.Mesh | null = null;
  private apheCoreMesh: THREE.Mesh | null = null;
  private shockwaveMesh: THREE.Mesh | null = null;
  private fireEffects: FireEffectInstance[] = [];
  private fuelExplosionFx: FuelExplosionEffectInstance | null = null;
  private appliedDamageKeys = new Set<string>();
  private appliedDamageReports = new Map<string, DamagedModuleReport>();

  // 当前视角防御分布图（Protection Map）叠加层与 Web Worker + BVH 状态
  private pmCanvas: HTMLCanvasElement;
  private pmCtx: CanvasRenderingContext2D | null;
  private pmOffscreen: HTMLCanvasElement;
  private pmOffscreenCtx: CanvasRenderingContext2D | null;
  private protectionMapEnabled = false;
  private pmWorker: Worker | null = null;
  private pmWorkerVehicleId = '';
  private pmWorkerNodes: WorkerNodeInitPayload[] = [];
  private vehicleLoadToken = 0;
  private activePmJobId = 0;
  private pmActiveRect: { x0: number; y0: number; w: number; h: number } | null = null;
  private pmFallbackTimer: number | null = null;
  private pmCameraDebounceTimer: number | null = null;
  private isOrbitDragging = false;
  private pmCameraDirty = false;
  private pmLastCamPos = new THREE.Vector3();
  private pmLastCamTarget = new THREE.Vector3();
  private pmLastCamQuat = new THREE.Quaternion();
  private pmLastNotifyMs = 0;
  private pmStatus: ProtectionMapStatus = {
    active: false,
    computing: false,
    progress: 0,
    greenRatio: 0,
    yellowRatio: 0,
  };
  private pmCorner = new THREE.Vector3();

  // 指针与渲染循环状态
  private lastHoverTime = 0;
  private animFrameId = 0;
  private disposed = false;

  // Hover 3D 指示器（含自定义入射角虚线与方向箭头）
  private impactRing: THREE.Mesh;
  private normalLine: THREE.Line;
  private customAngleLine: THREE.Line;
  private customAngleArrow: THREE.Mesh;

  constructor(container: HTMLElement, callbacks: SceneCallbacks) {
    this.container = container;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x141b24);
    this.scene.fog = new THREE.FogExp2(0x141b24, 0.018);

    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    this.destroyedOutlineMat = createDestroyedOutlineMaterial(w, h);
    this.camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 160);
    this.camera.position.set(6.4, 2.2, 4.6);

    const computedPos = window.getComputedStyle(container).position;
    if (computedPos === 'static') {
      container.style.position = 'relative';
    }

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.18;
    container.appendChild(this.renderer.domElement);

    // 防御分布图 1:1 只读叠加画布
    this.pmCanvas = document.createElement('canvas');
    this.pmCanvas.style.position = 'absolute';
    this.pmCanvas.style.inset = '0';
    this.pmCanvas.style.width = '100%';
    this.pmCanvas.style.height = '100%';
    this.pmCanvas.style.pointerEvents = 'none';
    this.pmCanvas.style.zIndex = '4';
    this.pmCanvas.style.display = 'none';
    container.appendChild(this.pmCanvas);
    this.pmCtx = this.pmCanvas.getContext('2d');
    this.syncProtectionMapCanvasSize(w, h);

    this.pmOffscreen = document.createElement('canvas');
    this.pmOffscreenCtx = this.pmOffscreen.getContext('2d');

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 2.2;
    this.controls.maxDistance = 24;
    // 解除上半球限制，允许自由旋转至车底仰视检查与射击
    this.controls.minPolarAngle = 0.02;
    this.controls.maxPolarAngle = Math.PI * 0.98;
    this.controls.target.set(0.3, 1.35, 0);

    // 鼠标键位映射：左键射击、右键旋转、中键平移、滚轮缩放
    this.controls.mouseButtons = {
      LEFT: null as unknown as THREE.MOUSE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.ROTATE,
    };

    // 车库灯光（含底部柔和补光以便车底清晰可见）
    const hemi = new THREE.HemisphereLight(0xe0ecff, 0x475569, 1.08);
    this.scene.add(hemi);

    const sunLight = new THREE.DirectionalLight(0xfff4e0, 1.85);
    sunLight.position.set(10, 15, 9);
    this.scene.add(sunLight);

    const fillLight = new THREE.DirectionalLight(0x8ecae6, 0.72);
    fillLight.position.set(-10, 6, -8);
    this.scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xfbbf24, 0.42);
    rimLight.position.set(-4, 5, 11);
    this.scene.add(rimLight);

    const underLight = new THREE.DirectionalLight(0x94a3b8, 0.48);
    underLight.position.set(2, -10, 3);
    this.scene.add(underLight);

    // 地面停机坪与网格（FrontSide，车底视角下自动隐藏）
    const floorGeo = new THREE.CircleGeometry(16, 48);
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x1a212b,
      roughness: 0.9,
      metalness: 0.08,
      side: THREE.FrontSide,
    });
    this.floorMesh = new THREE.Mesh(floorGeo, floorMat);
    this.floorMesh.rotation.x = -Math.PI / 2;
    this.floorMesh.position.y = -0.02;
    this.scene.add(this.floorMesh);

    this.gridHelper = new THREE.GridHelper(28, 28, 0x334155, 0x202937);
    this.gridHelper.position.y = -0.008;
    this.scene.add(this.gridHelper);

    this.scene.add(this.vehicleRoot);
    this.scene.add(this.fxGroup);
    this.scene.add(this.hoverMarkerGroup);

    // Hover 表面落点圆环
    const ringGeo = new THREE.RingGeometry(0.035, 0.06, 20);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x22c55e,
      side: THREE.DoubleSide,
      depthTest: false,
      transparent: true,
      opacity: 0.85,
    });
    this.impactRing = new THREE.Mesh(ringGeo, ringMat);
    this.impactRing.renderOrder = 999;
    this.impactRing.visible = false;
    this.hoverMarkerGroup.add(this.impactRing);

    // 装甲法线指示线
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0.3, 0),
    ]);
    const lineMat = new THREE.LineBasicMaterial({
      color: 0xfef08a,
      depthTest: false,
      transparent: true,
      opacity: 0.65,
    });
    this.normalLine = new THREE.Line(lineGeo, lineMat);
    this.normalLine.renderOrder = 999;
    this.normalLine.visible = false;
    this.hoverMarkerGroup.add(this.normalLine);

    // 自定义入射角 3D 高亮虚线 + 箭头圆锥
    const customLineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0, 2.4),
    ]);
    const customLineMat = new THREE.LineDashedMaterial({
      color: 0x38bdf8,
      dashSize: 0.14,
      gapSize: 0.08,
      transparent: true,
      opacity: 0.92,
      depthTest: false,
    });
    this.customAngleLine = new THREE.Line(customLineGeo, customLineMat);
    this.customAngleLine.computeLineDistances();
    this.customAngleLine.renderOrder = 998;
    this.customAngleLine.visible = false;
    this.hoverMarkerGroup.add(this.customAngleLine);

    const arrowGeo = new THREE.ConeGeometry(0.042, 0.15, 12);
    arrowGeo.rotateX(Math.PI / 2); // 尖端朝向局部 +Z
    const arrowMat = new THREE.MeshBasicMaterial({
      color: 0x7dd3fc,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
    });
    this.customAngleArrow = new THREE.Mesh(arrowGeo, arrowMat);
    this.customAngleArrow.renderOrder = 999;
    this.customAngleArrow.visible = false;
    this.hoverMarkerGroup.add(this.customAngleArrow);

    this.pmLastCamPos.copy(this.camera.position);
    this.pmLastCamTarget.copy(this.controls.target);
    this.pmLastCamQuat.copy(this.camera.quaternion);

    this.initProtectionMapWorker();
    this.bindEvents();
    this.animate();
  }

  private initProtectionMapWorker() {
    if (typeof Worker === 'undefined') {
      this.pmWorker = null;
      return;
    }
    try {
      const worker = new Worker(new URL('../sim/protectionMapWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (ev: MessageEvent<ProtectionMapWorkerPassResult | ProtectionMapWorkerError>) => {
        const msg = ev.data;
        if (!msg || this.disposed) return;

        if (msg.type === 'error') {
          if (msg.jobId !== undefined && msg.jobId !== this.activePmJobId) return;
          console.warn('[ProtectionMapWorker] error:', msg.message);
          this.pmWorker?.terminate();
          this.pmWorker = null;
          if (this.protectionMapEnabled && !this.showingHitReplay && this.bvhScene) {
            this.refreshProtectionMap();
          } else if (this.pmStatus.computing) {
            this.pmStatus = { ...this.pmStatus, computing: false };
            this.emitProtectionMapStatus(true);
          }
          return;
        }

        if (msg.type === 'passResult') {
          if (
            msg.jobId !== this.activePmJobId ||
            !this.protectionMapEnabled ||
            this.showingHitReplay ||
            !this.pmActiveRect
          ) {
            return;
          }
          this.renderProtectionMapRgba(msg.rgba, msg.gridSize, this.pmActiveRect);
          this.pmStatus = {
            active: true,
            computing: msg.computing,
            progress: msg.progress,
            greenRatio: msg.greenRatio,
            yellowRatio: msg.yellowRatio,
            elapsedMs: msg.elapsedMs,
          };
          this.emitProtectionMapStatus(true);
        }
      };
      worker.onerror = (err) => {
        console.warn('[ProtectionMapWorker] worker runtime error, falling back to local BVH:', err);
        this.pmWorker?.terminate();
        this.pmWorker = null;
        if (this.disposed) return;
        if (this.pmStatus.computing) {
          if (this.protectionMapEnabled && !this.showingHitReplay && this.bvhScene) {
            this.refreshProtectionMap();
          } else {
            this.pmStatus = { ...this.pmStatus, computing: false };
            this.emitProtectionMapStatus(true);
          }
        }
      };
      this.pmWorker = worker;
    } catch {
      this.pmWorker = null;
    }
  }

  private bindEvents() {
    const dom = this.renderer.domElement;
    dom.addEventListener('pointermove', this.onPointerMove);
    dom.addEventListener('pointerdown', this.onPointerDown);
    dom.addEventListener('pointerleave', this.onPointerLeave);
    dom.addEventListener('contextmenu', this.onContextMenu);
    this.controls.addEventListener('start', this.onControlsStart);
    this.controls.addEventListener('end', this.onControlsEnd);
    window.addEventListener('resize', this.onResize);
  }

  private onControlsStart = () => {
    this.isOrbitDragging = true;
    this.pmCameraDirty = true;
    this.cancelProtectionMapDebounce();
  };

  private onControlsEnd = () => {
    this.isOrbitDragging = false;
    this.pmCameraDirty = true;
  };

  private onContextMenu = (ev: MouseEvent) => {
    ev.preventDefault();
  };

  private onResize = () => {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.destroyedOutlineMat.uniforms.uResolution.value.set(Math.max(1, w), Math.max(1, h));
    this.syncProtectionMapCanvasSize(w, h);
    if (this.protectionMapEnabled) {
      this.clearProtectionMapCanvas();
      this.scheduleProtectionMapRefresh(120);
    }
  };

  private getRayFromClientPos(clientX: number, clientY: number): { origin: THREE.Vector3; dir: THREE.Vector3 } {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    const rc = new THREE.Raycaster();
    rc.setFromCamera(ndc, this.camera);
    return { origin: rc.ray.origin.clone(), dir: rc.ray.direction.clone() };
  }

  private isEmptyAmmoNode(nodeName: string): boolean {
    if (!this.ammoDistributionEnabled || this.emptyAmmoNodes.size === 0) return false;
    const nl = nodeName.toLowerCase();
    // 保留固定弹药架框架，仅隐藏空的单发/成组弹药节点
    if (nl.includes('ammo_rack_')) return false;
    return this.emptyAmmoNodes.has(nodeName) || this.emptyAmmoBaseNames.has(this.getBaseName(nodeName));
  }

  private getActiveEntries(): RaycastMeshEntry[] {
    return this.collisionEntries.filter((e) => {
      if (this.hideExternalArmor && (e.meta.hidableInViewer || e.meta.category === 'external')) {
        return false;
      }
      if (this.ammoDistributionEnabled && this.isEmptyAmmoNode(e.meta.name)) {
        return false;
      }
      return true;
    });
  }

  private buildSimulationOptions(): SimulationOptions {
    return {
      crewVitality: this.crewVitality,
      emptyAmmoNodes: this.ammoDistributionEnabled ? this.emptyAmmoNodes : undefined,
      loadedExplosiveShellCount: this.loadedExplosiveShellCount,
      loadedExplosiveTntKg: this.loadedExplosiveTntKg,
      consumedEraNodes:
        this.keepConsumedEra && this.consumedEraNodes.size > 0
          ? this.consumedEraNodes
          : undefined,
    };
  }

  private buildSerializedSimulationOptions(): SerializedSimulationOptions {
    return {
      crewVitality: this.crewVitality,
      emptyAmmoNodes: this.ammoDistributionEnabled ? Array.from(this.emptyAmmoNodes) : undefined,
      loadedExplosiveShellCount: this.loadedExplosiveShellCount,
      loadedExplosiveTntKg: this.loadedExplosiveTntKg,
      consumedEraNodes:
        this.keepConsumedEra && this.consumedEraNodes.size > 0
          ? Array.from(this.consumedEraNodes)
          : undefined,
    };
  }

  private buildActiveNodeMask(): Uint8Array {
    const mask = new Uint8Array(this.collisionEntries.length);
    for (let i = 0; i < this.collisionEntries.length; i++) {
      const e = this.collisionEntries[i];
      if (e.meta.category === 'helper') {
        mask[i] = 0;
        continue;
      }
      if (this.hideExternalArmor && (e.meta.hidableInViewer || e.meta.category === 'external')) {
        mask[i] = 0;
        continue;
      }
      if (this.ammoDistributionEnabled && this.isEmptyAmmoNode(e.meta.name)) {
        mask[i] = 0;
        continue;
      }
      mask[i] = 1;
    }
    return mask;
  }

  private getCustomAngleDir(): THREE.Vector3 {
    const az = THREE.MathUtils.degToRad(this.customAngle.azimuthDeg);
    const el = THREE.MathUtils.degToRad(this.customAngle.elevationDeg);
    return new THREE.Vector3(
      -Math.cos(el) * Math.cos(az),
      -Math.sin(el),
      -Math.cos(el) * Math.sin(az),
    ).normalize();
  }

  private updateCustomAngleGuide(hitPt: THREE.Vector3 | null) {
    if (!this.customAngle.enabled || !hitPt) {
      this.customAngleLine.visible = false;
      this.customAngleArrow.visible = false;
      return;
    }
    const dir = this.getCustomAngleDir();
    const startPt = hitPt.clone().addScaledVector(dir, -2.4);
    this.customAngleLine.geometry.setFromPoints([startPt, hitPt.clone()]);
    this.customAngleLine.computeLineDistances();
    this.customAngleLine.visible = true;

    this.customAngleArrow.position.copy(hitPt).addScaledVector(dir, -0.22);
    this.customAngleArrow.lookAt(hitPt);
    this.customAngleArrow.visible = true;
  }

  /**
   * 计算发射射线：
   * - 启用自定义入射角时：先通过相机射线确定载具上的瞄准落点 hitPt，再按 azimuthDeg/elevationDeg 构造入射方向
   * - 未启用自定义入射角时：若处于车底仰视（camera.y < 0.15）或启用含俯仰角模式，直接使用完整 3D 相机射线；否则采用战雷默认水平射角
   */
  private getShotRayFromEvent(
    clientX: number,
    clientY: number,
  ): { origin: THREE.Vector3; dir: THREE.Vector3; hitPoint?: THREE.Vector3 } | null {
    const camRay = this.getRayFromClientPos(clientX, clientY);

    if (this.customAngle.enabled) {
      const entries = this.getActiveEntries();
      const meshes = entries.filter((e) => e.meta.category !== 'helper').map((e) => e.mesh);
      const rc = new THREE.Raycaster(camRay.origin, camRay.dir, 0.01, 50);
      const hits = rc.intersectObjects(meshes, false);
      if (hits.length === 0) return null;

      const hitPt = hits[0].point.clone();
      const dir = this.getCustomAngleDir();
      const origin = hitPt.clone().addScaledVector(dir, -10.0);
      return { origin, dir, hitPoint: hitPt };
    }

    if (this.includeCameraPitch || this.camera.position.y < 0.15) {
      return camRay;
    }

    const entries = this.getActiveEntries();
    const meshes = entries.filter((e) => e.meta.category !== 'helper').map((e) => e.mesh);
    const rc = new THREE.Raycaster(camRay.origin, camRay.dir, 0.01, 50);
    const hits = rc.intersectObjects(meshes, false);
    if (hits.length === 0) return null;

    const hitPt = hits[0].point.clone();
    const horizDir = new THREE.Vector3(camRay.dir.x, 0, camRay.dir.z);
    if (horizDir.lengthSq() < 1e-4) {
      return camRay;
    }
    horizDir.normalize();
    const shotOrigin = hitPt.clone().addScaledVector(horizDir, -10.0);
    return { origin: shotOrigin, dir: horizDir, hitPoint: hitPt };
  }

  private onPointerDown = (ev: PointerEvent) => {
    if (ev.button !== 0) return;
    if (!this.dmData || !this.ballistics || !this.currentShell) return;
    const ray = this.getShotRayFromEvent(ev.clientX, ev.clientY);
    if (!ray) return;
    const res = simulateShot(
      ray.origin,
      ray.dir,
      this.getActiveEntries(),
      this.dmData,
      this.currentShell,
      this.distanceM,
      this.ballistics,
      false,
      this.buildSimulationOptions(),
    );
    if (res) {
      if (this.keepConsumedEra && res.eraImpacts && res.eraImpacts.length > 0) {
        let changed = false;
        for (const imp of res.eraImpacts) {
          if (imp.consumedAfterHit && !this.consumedEraNodes.has(imp.nodeName)) {
            this.consumedEraNodes.add(imp.nodeName);
            changed = true;
          }
        }
        if (changed) {
          this.callbacks.onConsumedEraChange?.(Array.from(this.consumedEraNodes));
        }
      }
      this.startShotReplay(res);
      this.callbacks.onShot(res);
    }
  };

  private onPointerLeave = () => {
    this.impactRing.visible = false;
    this.normalLine.visible = false;
    this.lastHoverHitPoint = null;
    this.updateCustomAngleGuide(null);
    this.setHoveredMesh(null);
    this.callbacks.onHover(null);
  };

  private onPointerMove = (ev: PointerEvent) => {
    // 旋转（右键）或平移（中键）时跳过 Hover 射线检测
    if (ev.buttons & 2 || ev.buttons & 4) return;
    const now = performance.now();
    if (now - this.lastHoverTime < 28) return;
    this.lastHoverTime = now;

    if (!this.dmData || !this.ballistics || !this.currentShell) return;
    const ray = this.getShotRayFromEvent(ev.clientX, ev.clientY);
    if (!ray) {
      this.impactRing.visible = false;
      this.normalLine.visible = false;
      this.lastHoverHitPoint = null;
      this.updateCustomAngleGuide(null);
      this.setHoveredMesh(null);
      this.callbacks.onHover(null);
      return;
    }
    const info = evaluateHoverPoint(
      ray.origin,
      ray.dir,
      this.getActiveEntries(),
      this.dmData,
      this.currentShell,
      this.distanceM,
      this.ballistics,
      ev.clientX,
      ev.clientY,
      this.buildSimulationOptions(),
    );

    if (!info) {
      this.impactRing.visible = false;
      this.normalLine.visible = false;
      this.lastHoverHitPoint = null;
      this.updateCustomAngleGuide(null);
      this.setHoveredMesh(null);
      this.callbacks.onHover(null);
      return;
    }

    const p = new THREE.Vector3(...info.worldPoint);
    const n = new THREE.Vector3(...info.worldNormal).normalize();
    this.impactRing.position.copy(p).addScaledVector(n, 0.015);
    this.impactRing.lookAt(p.clone().add(n));
    const mat = this.impactRing.material as THREE.MeshBasicMaterial;
    const colorMap: Record<HoverInfo['prediction'], number> = {
      penetrate: 0x22c55e,
      marginal: 0xfacc15,
      ricochet: 0x94a3b8,
      non_pen: 0xef4444,
      overpressure: 0xf97316,
    };
    mat.color.setHex(colorMap[info.prediction]);
    this.impactRing.visible = true;

    const linePts = [p.clone(), p.clone().addScaledVector(n, 0.3)];
    this.normalLine.geometry.setFromPoints(linePts);
    this.normalLine.visible = this.viewMode === 'armor';

    this.lastHoverHitPoint = ray.hitPoint ? ray.hitPoint.clone() : p.clone();
    this.updateCustomAngleGuide(this.lastHoverHitPoint);

    this.setHoveredMesh(this.collisionMeshMap.get(info.primaryNode.name) ?? null);
    this.callbacks.onHover(info);
  };

  private setHoveredMesh(mesh: THREE.Mesh | null) {
    if (this.hoveredMesh === mesh) return;
    if (this.hoveredMesh) {
      const m = this.hoveredMesh.material as THREE.MeshStandardMaterial;
      if (m.emissive) m.emissive.setHex(0x000000);
    }
    this.hoveredMesh = mesh;
    if (this.hoveredMesh && this.viewMode === 'armor') {
      const m = this.hoveredMesh.material as THREE.MeshStandardMaterial;
      if (m.emissive) m.emissive.setHex(0x3a2e08);
    }
  }

  public setBallistics(b: BallisticsData) {
    this.ballistics = b;
    this.pmWorkerVehicleId = '';
    this.syncWorkerVehicle();
    if (this.protectionMapEnabled) {
      this.refreshProtectionMap();
    }
  }

  public setShell(shell: ShellData) {
    this.currentShell = shell;
    if (this.protectionMapEnabled) {
      this.refreshProtectionMap();
    }
  }

  public setDistance(dist: number) {
    this.distanceM = dist;
    if (this.protectionMapEnabled) {
      this.scheduleProtectionMapRefresh(80);
    }
  }

  public setViewMode(mode: ViewMode) {
    const wasReplay = this.showingHitReplay;
    this.viewMode = mode;
    if (mode !== 'analysis') {
      this.showingHitReplay = false;
    }
    this.applyVisibilityAndMaterials();
    this.syncProtectionMapOverlayVisibility();
    if (this.protectionMapEnabled && !this.showingHitReplay && (wasReplay || this.pmStatus.progress < 1)) {
      this.refreshProtectionMap();
    }
  }

  public setHideExternalArmor(hide: boolean) {
    this.hideExternalArmor = hide;
    this.applyVisibilityAndMaterials();
    if (this.protectionMapEnabled) {
      this.refreshProtectionMap();
    }
  }

  public setIncludeCameraPitch(include: boolean) {
    this.includeCameraPitch = include;
    if (this.protectionMapEnabled) {
      this.refreshProtectionMap();
    }
  }

  public setCrewVitality(cfg: CrewVitalityConfig): void {
    this.crewVitality = { ...cfg };
    if (this.protectionMapEnabled) {
      this.scheduleProtectionMapRefresh(80);
    }
  }

  public setCustomShotAngle(cfg: CustomShotAngleConfig): void {
    this.customAngle = { ...cfg };
    this.updateCustomAngleGuide(this.customAngle.enabled ? this.lastHoverHitPoint : null);
    if (this.protectionMapEnabled) {
      this.scheduleProtectionMapRefresh(80);
    }
  }

  public setTurretPose(yawDeg: number, pitchDeg: number): void {
    if (this.activeShot !== null || this.showingHitReplay) {
      this.clearShotFXInternal(false);
      this.callbacks.onShotCleared?.();
    }

    this.turretYawDeg = yawDeg;
    this.gunPitchDeg = pitchDeg;

    this.turretPivotGroup.rotation.y = -THREE.MathUtils.degToRad(yawDeg);
    this.gunPivotGroup.rotation.z = THREE.MathUtils.degToRad(pitchDeg);
    this.vehicleRoot.updateMatrixWorld(true);

    // 同步更新 BVH 与 Worker 变换矩阵（零 BLAS 重建）
    if (this.bvhScene && this.dmData && this.collisionEntries.length > 0) {
      const matrices = new Float32Array(this.collisionEntries.length * 16);
      for (let i = 0; i < this.collisionEntries.length; i++) {
        const elem = this.collisionEntries[i].mesh.matrixWorld.elements;
        matrices.set(elem, i * 16);
        if (this.pmWorkerNodes[i]) {
          this.pmWorkerNodes[i].matrixWorld.set(elem);
        }
      }
      updateBvhSceneTransforms(this.bvhScene, matrices, true);
      if (this.pmWorker && this.pmWorkerVehicleId === this.dmData.id) {
        this.pmWorker.postMessage({
          type: 'updateTransforms',
          vehicleId: this.dmData.id,
          matrices,
        });
      }
    }

    // 清除可能悬浮在旧姿态位置的 hover 指示
    this.impactRing.visible = false;
    this.normalLine.visible = false;
    this.lastHoverHitPoint = null;
    this.updateCustomAngleGuide(null);
    this.setHoveredMesh(null);
    this.callbacks.onHover(null);

    if (this.protectionMapEnabled) {
      this.scheduleProtectionMapRefresh(80);
    }
  }

  public setKeepConsumedEra(keep: boolean): void {
    this.keepConsumedEra = keep;
    if (!keep && this.consumedEraNodes.size > 0) {
      this.consumedEraNodes.clear();
      this.applyVisibilityAndMaterials();
      this.callbacks.onConsumedEraChange?.([]);
      if (this.protectionMapEnabled) {
        this.scheduleProtectionMapRefresh(80);
      }
    }
  }

  public resetDamageState(): void {
    const hadConsumed = this.consumedEraNodes.size > 0;
    const wasReplay = this.activeShot !== null || this.showingHitReplay;
    this.consumedEraNodes.clear();
    this.clearShotFXInternal(false);
    if (wasReplay) {
      this.callbacks.onShotCleared?.();
    }
    if (hadConsumed) {
      this.callbacks.onConsumedEraChange?.([]);
    }
    if (this.protectionMapEnabled) {
      this.refreshProtectionMap();
    }
  }

  public setXrayFilter(enabledKeys: Set<XrayFilterKey>): void {
    this.xrayVisibleFilters = new Set(enabledKeys);
    this.applyVisibilityAndMaterials();
  }

  public setAmmoLoadout(
    enabled: boolean,
    emptyNodeNames: Set<string>,
    explosiveInfo?: { count: number; totalTntKg: number },
  ): void {
    this.ammoDistributionEnabled = enabled;
    this.emptyAmmoNodes = new Set(emptyNodeNames);
    this.emptyAmmoBaseNames = new Set(Array.from(emptyNodeNames, (n) => this.getBaseName(n)));
    this.loadedExplosiveShellCount = explosiveInfo?.count;
    this.loadedExplosiveTntKg = explosiveInfo?.totalTntKg;
    this.applyVisibilityAndMaterials();
    if (this.protectionMapEnabled) {
      this.scheduleProtectionMapRefresh(80);
    }
  }

  public setProtectionMapEnabled(enabled: boolean): void {
    if (this.protectionMapEnabled === enabled) {
      if (enabled && !this.pmStatus.computing && this.pmStatus.progress < 1) {
        if (this.showingHitReplay) {
          this.clearShotFXInternal(false);
          this.callbacks.onShotCleared?.();
        }
        this.refreshProtectionMap();
      }
      return;
    }
    this.protectionMapEnabled = enabled;
    this.cancelProtectionMapDebounce();
    this.cancelFallbackTimer();
    if (!enabled) {
      this.activePmJobId++;
      this.pmActiveRect = null;
      this.clearProtectionMapCanvas();
      this.pmCanvas.style.display = 'none';
      this.pmStatus = {
        active: false,
        computing: false,
        progress: 0,
        greenRatio: 0,
        yellowRatio: 0,
      };
      this.emitProtectionMapStatus(true);
      return;
    }
    if (this.showingHitReplay) {
      this.clearShotFXInternal(false);
      this.callbacks.onShotCleared?.();
    }
    this.syncProtectionMapOverlayVisibility();
    this.refreshProtectionMap();
  }

  private cancelFallbackTimer() {
    if (this.pmFallbackTimer !== null) {
      window.clearTimeout(this.pmFallbackTimer);
      this.pmFallbackTimer = null;
    }
  }

  private syncWorkerVehicle() {
    if (!this.pmWorker || !this.dmData || !this.ballistics || this.pmWorkerNodes.length === 0) {
      return;
    }
    if (this.pmWorkerVehicleId === this.dmData.id) {
      return;
    }
    this.pmWorkerVehicleId = this.dmData.id;
    this.pmWorker.postMessage({
      type: 'initVehicle',
      vehicleId: this.dmData.id,
      dmData: this.dmData,
      ballistics: this.ballistics,
      nodes: this.pmWorkerNodes,
    });
  }

  public refreshProtectionMap(): void {
    this.cancelProtectionMapDebounce();
    this.cancelFallbackTimer();
    if (!this.protectionMapEnabled) return;

    if (this.showingHitReplay) {
      this.clearShotFXInternal(false);
      this.callbacks.onShotCleared?.();
    }

    this.syncProtectionMapOverlayVisibility();
    this.clearProtectionMapCanvas();

    if (!this.dmData || !this.ballistics || !this.currentShell || !this.bvhScene || this.pmWorkerNodes.length === 0) {
      this.activePmJobId++;
      this.pmActiveRect = null;
      this.pmStatus = {
        active: true,
        computing: false,
        progress: 0,
        greenRatio: 0,
        yellowRatio: 0,
      };
      this.emitProtectionMapStatus(true);
      return;
    }

    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    if (w <= 0 || h <= 0) return;

    this.syncProtectionMapCanvasSize(w, h);
    this.camera.updateMatrixWorld(true);
    this.camera.updateProjectionMatrix();
    this.vehicleRoot.updateMatrixWorld(true);

    const activeMask = this.buildActiveNodeMask();
    const rect = this.computeVehicleScreenRect(w, h, activeMask);
    if (!rect || rect.w < 4 || rect.h < 4) {
      this.activePmJobId++;
      this.pmActiveRect = null;
      this.pmStatus = {
        active: true,
        computing: false,
        progress: 1,
        greenRatio: 0,
        yellowRatio: 0,
      };
      this.emitProtectionMapStatus(true);
      return;
    }

    const jobId = ++this.activePmJobId;
    this.pmActiveRect = rect;

    this.pmLastCamPos.copy(this.camera.position);
    this.pmLastCamTarget.copy(this.controls.target);
    this.pmLastCamQuat.copy(this.camera.quaternion);
    this.pmCameraDirty = false;

    this.pmStatus = {
      active: true,
      computing: true,
      progress: 0,
      greenRatio: 0,
      yellowRatio: 0,
    };
    this.emitProtectionMapStatus(true);

    const customDirVec = this.customAngle.enabled ? this.getCustomAngleDir() : null;
    const params: ProtectionMapComputeParams = {
      rectX0: rect.x0,
      rectY0: rect.y0,
      rectW: rect.w,
      rectH: rect.h,
      viewW: w,
      viewH: h,
      cameraMatrixWorld: new Float64Array(this.camera.matrixWorld.elements),
      projectionMatrixInverse: new Float64Array(this.camera.projectionMatrixInverse.elements),
      cameraPos: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      distanceM: this.distanceM,
      simOptions: this.buildSerializedSimulationOptions(),
      customDir: customDirVec ? [customDirVec.x, customDirVec.y, customDirVec.z] : null,
      useCamPitch: this.includeCameraPitch || this.camera.position.y < 0.15,
      activeNodeMask: activeMask,
    };

    if (this.pmWorker && this.pmWorkerNodes.length > 0) {
      this.syncWorkerVehicle();
      if (this.pmWorkerVehicleId === this.dmData.id) {
        this.pmWorker.postMessage({
          type: 'computeMap',
          jobId,
          vehicleId: this.dmData.id,
          shellId: this.currentShell.id,
          ...params,
        });
        return;
      }
    }

    // Fallback: 无 Worker 环境使用本地同步 BVH 分两遍扫描
    if (!this.bvhScene) return;
    const bvhScene = this.bvhScene;
    const dmData = this.dmData;
    const shell = this.currentShell;
    const ballistics = this.ballistics;
    const simOptions = this.buildSimulationOptions();
    const tStart = performance.now();
    const totalAllPasses =
      WORKER_PM_PASS_SIZES[0] * WORKER_PM_PASS_SIZES[0] +
      WORKER_PM_PASS_SIZES[1] * WORKER_PM_PASS_SIZES[1];

    const pass0 = runProtectionMapPassBvh(
      bvhScene,
      dmData,
      shell,
      ballistics,
      WORKER_PM_PASS_SIZES[0],
      params,
      simOptions,
    );
    if (jobId !== this.activePmJobId || this.disposed || !this.protectionMapEnabled) return;
    this.renderProtectionMapRgba(pass0.rgba, WORKER_PM_PASS_SIZES[0], rect);
    this.pmStatus = {
      active: true,
      computing: true,
      progress: (WORKER_PM_PASS_SIZES[0] * WORKER_PM_PASS_SIZES[0]) / totalAllPasses,
      greenRatio: pass0.greenRatio,
      yellowRatio: pass0.yellowRatio,
      elapsedMs: Math.round(performance.now() - tStart),
    };
    this.emitProtectionMapStatus(true);

    this.pmFallbackTimer = window.setTimeout(() => {
      this.pmFallbackTimer = null;
      if (
        jobId !== this.activePmJobId ||
        this.disposed ||
        !this.protectionMapEnabled ||
        this.showingHitReplay
      ) {
        return;
      }
      const pass1 = runProtectionMapPassBvh(
        bvhScene,
        dmData,
        shell,
        ballistics,
        WORKER_PM_PASS_SIZES[1],
        params,
        simOptions,
      );
      if (jobId !== this.activePmJobId || this.disposed || !this.protectionMapEnabled) return;
      this.renderProtectionMapRgba(pass1.rgba, WORKER_PM_PASS_SIZES[1], rect);
      this.pmStatus = {
        active: true,
        computing: false,
        progress: 1,
        greenRatio: pass1.greenRatio,
        yellowRatio: pass1.yellowRatio,
        elapsedMs: Math.round(performance.now() - tStart),
      };
      this.emitProtectionMapStatus(true);
    }, 0);
  }

  private syncProtectionMapCanvasSize(w: number, h: number) {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const targetW = Math.max(1, Math.round(w * dpr));
    const targetH = Math.max(1, Math.round(h * dpr));
    if (this.pmCanvas.width !== targetW || this.pmCanvas.height !== targetH) {
      this.pmCanvas.width = targetW;
      this.pmCanvas.height = targetH;
    }
    if (this.pmCtx) {
      this.pmCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  private syncProtectionMapOverlayVisibility() {
    const shouldShow = this.protectionMapEnabled && !this.showingHitReplay;
    this.pmCanvas.style.display = shouldShow ? 'block' : 'none';
  }

  private clearProtectionMapCanvas() {
    if (!this.pmCtx) return;
    this.pmCtx.save();
    this.pmCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.pmCtx.clearRect(0, 0, this.pmCanvas.width, this.pmCanvas.height);
    this.pmCtx.restore();
  }

  private cancelProtectionMapDebounce() {
    if (this.pmCameraDebounceTimer !== null) {
      window.clearTimeout(this.pmCameraDebounceTimer);
      this.pmCameraDebounceTimer = null;
    }
  }

  private scheduleProtectionMapRefresh(delayMs: number) {
    this.cancelProtectionMapDebounce();
    if (!this.protectionMapEnabled) return;
    this.pmCameraDebounceTimer = window.setTimeout(() => {
      this.pmCameraDebounceTimer = null;
      if (this.showingHitReplay || !this.protectionMapEnabled || this.disposed) {
        return;
      }
      this.refreshProtectionMap();
    }, delayMs);
  }

  private emitProtectionMapStatus(force: boolean) {
    if (!this.callbacks.onProtectionMapChange) return;
    const now = performance.now();
    if (!force && now - this.pmLastNotifyMs < 75) return;
    this.pmLastNotifyMs = now;
    this.callbacks.onProtectionMapChange({ ...this.pmStatus });
  }

  /**
   * 基于实时 hullRoot / turretPivotGroup / gunPivotGroup 世界 AABB 投影至屏幕空间，
   * 求紧贴当前姿态车体的 2D 包围矩形（外扩 12px 边距）
   */
  private computeVehicleScreenRect(
    viewW: number,
    viewH: number,
    activeMask?: Uint8Array | null,
  ): { x0: number; y0: number; w: number; h: number } | null {
    if (!this.dmData) return null;
    const bb = this.bvhScene
      ? computeBvhWorldBbox(this.bvhScene, activeMask, true)
      : this.dmData.bbox;
    if (bb[0] === 0 && bb[3] === 0 && bb[1] === 0 && bb[4] === 0) {
      return null;
    }
    const xs = [bb[0], bb[3]];
    const ys = [bb[1], bb[4]];
    const zs = [bb[2], bb[5]];

    // 若相机就在车体包围盒内，退化为全视口采样
    const cp = this.camera.position;
    if (
      cp.x >= bb[0] &&
      cp.x <= bb[3] &&
      cp.y >= bb[1] &&
      cp.y <= bb[4] &&
      cp.z >= bb[2] &&
      cp.z <= bb[5]
    ) {
      return { x0: 0, y0: 0, w: viewW, h: viewH };
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let validCorners = 0;

    for (let ix = 0; ix < 2; ix++) {
      for (let iy = 0; iy < 2; iy++) {
        for (let iz = 0; iz < 2; iz++) {
          this.pmCorner.set(xs[ix], ys[iy], zs[iz]).project(this.camera);
          if (this.pmCorner.z > 1.05) continue;
          const sx = (this.pmCorner.x * 0.5 + 0.5) * viewW;
          const sy = (-this.pmCorner.y * 0.5 + 0.5) * viewH;
          if (sx < minX) minX = sx;
          if (sy < minY) minY = sy;
          if (sx > maxX) maxX = sx;
          if (sy > maxY) maxY = sy;
          validCorners++;
        }
      }
    }

    if (validCorners === 0) return null;
    const margin = 12;
    const x0 = Math.max(0, Math.floor(minX - margin));
    const y0 = Math.max(0, Math.floor(minY - margin));
    const x1 = Math.min(viewW, Math.ceil(maxX + margin));
    const y1 = Math.min(viewH, Math.ceil(maxY + margin));
    return { x0, y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
  }

  private renderProtectionMapRgba(
    rgba: Uint8ClampedArray,
    gridSize: number,
    rect: { x0: number; y0: number; w: number; h: number },
  ) {
    if (!this.pmCtx || !this.pmOffscreenCtx) return;
    if (this.pmOffscreen.width !== gridSize || this.pmOffscreen.height !== gridSize) {
      this.pmOffscreen.width = gridSize;
      this.pmOffscreen.height = gridSize;
    }
    const imgData = new ImageData(new Uint8ClampedArray(rgba), gridSize, gridSize);
    this.pmOffscreenCtx.putImageData(imgData, 0, 0);

    this.clearProtectionMapCanvas();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    this.pmCtx.save();
    this.pmCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.pmCtx.imageSmoothingEnabled = true;
    this.pmCtx.imageSmoothingQuality = 'high';
    this.pmCtx.filter = 'blur(1.2px)';
    this.pmCtx.drawImage(this.pmOffscreen, rect.x0, rect.y0, rect.w, rect.h);
    this.pmCtx.filter = 'none';
    this.pmCtx.restore();
  }

  public setPlaybackSpeed(speed: number): void {
    this.playbackSpeed = Math.max(0.1, Math.min(4.0, speed));
  }

  public replayLastShot() {
    if (this.activeShot) {
      this.startShotReplay(this.activeShot);
    }
  }

  private disposeFxGroup() {
    const children = [...this.fxGroup.children];
    this.fxGroup.clear();
    for (const c of children) {
      c.traverse((obj) => {
        const meshLike = obj as THREE.Mesh | THREE.Line | THREE.LineSegments | THREE.Points;
        if (meshLike.geometry) {
          meshLike.geometry.dispose();
        }
        if (meshLike.material) {
          if (Array.isArray(meshLike.material)) {
            for (const m of meshLike.material) m.dispose();
          } else {
            meshLike.material.dispose();
          }
        }
      });
    }
    this.animRays = [];
    this.spallRays = [];
    this.spallLinesMesh = null;
    this.spallPosAttr = null;
    this.spallColorAttr = null;
    this.spallHeadsPoints = null;
    this.spallHeadPosAttr = null;
    this.projectileMesh = null;
    this.penSparkMesh = null;
    this.impactGlowMesh = null;
    this.apheCoreMesh = null;
    this.shockwaveMesh = null;
    this.fireEffects = [];
    this.fuelExplosionFx = null;
  }

  private clearShotFXInternal(refreshPmIfEnabled: boolean) {
    this.disposeFxGroup();
    this.activeShot = null;
    this.showingHitReplay = false;
    this.animElapsedSec = 0;
    this.appliedDamageKeys.clear();
    this.appliedDamageReports.clear();
    this.resetXrayModuleColors();
    this.applyVisibilityAndMaterials();
    this.syncProtectionMapOverlayVisibility();
    if (refreshPmIfEnabled && this.protectionMapEnabled) {
      this.refreshProtectionMap();
    }
  }

  public clearShotFX() {
    this.clearShotFXInternal(true);
  }

  public resetCamera() {
    if (!this.dmData) return;
    const bb = this.dmData.bbox;
    const cx = (bb[0] + bb[3]) * 0.5;
    const cy = (bb[1] + bb[4]) * 0.5;
    const cz = (bb[2] + bb[5]) * 0.5;
    this.controls.target.set(cx, cy, cz);
    this.camera.position.set(cx + 6.4, cy + 1.15, cz + 4.2);
    this.controls.update();
    if (this.protectionMapEnabled) {
      this.clearProtectionMapCanvas();
      this.pmCameraDirty = true;
    }
  }

  public setCameraPreset(preset: 'front' | 'angle' | 'side' | 'rear' | 'top' | 'bottom'): void {
    if (!this.dmData) return;
    const bb = this.dmData.bbox;
    const cx = (bb[0] + bb[3]) * 0.5;
    const cy = (bb[1] + bb[4]) * 0.5;
    const cz = (bb[2] + bb[5]) * 0.5;
    const sx = bb[3] - bb[0];
    const sy = bb[4] - bb[1];
    const sz = bb[5] - bb[2];
    const radius = Math.max(3.6, Math.hypot(sx, sy, sz) * 0.55);

    this.controls.target.set(cx, cy, cz);
    switch (preset) {
      case 'front':
        this.camera.position.set(cx + 7.6, cy + 0.15, cz + 0.12);
        break;
      case 'rear':
        this.camera.position.set(cx - 7.6, cy + 0.6, cz);
        break;
      case 'side':
        this.camera.position.set(cx, cy + 0.6, cz + 7.8);
        break;
      case 'top':
        this.camera.position.set(cx + 1.8, cy + 8.5, cz + 1.8);
        break;
      case 'bottom':
        this.camera.position.set(cx + radius * 0.65, -radius * 0.85, cz + radius * 0.65);
        break;
      case 'angle':
      default:
        this.camera.position.set(cx + 6.4, cy + 1.15, cz + 4.2);
        break;
    }
    this.controls.update();
    if (this.protectionMapEnabled) {
      this.clearProtectionMapCanvas();
      this.pmCameraDirty = true;
    }
  }

  private getBaseName(nodeName: string): string {
    return nodeName.replace(/_dm$/, '').replace(/_xray$/, '');
  }

  /**
   * 官方 11 类 X-Ray 内构筛选精确映射（作用于 xrayGroup 与 collisionGroup 回退内构）
   */
  private classifyXrayFilterKey(nodeName: string, meta?: DmNodeMeta): XrayFilterKey {
    const nl = nodeName.toLowerCase();
    const base = this.getBaseName(nl);
    const ac = (meta?.armorClass || '').toLowerCase();

    if (
      nl.startsWith('spall_liner') ||
      nl.startsWith('nbc_liner') ||
      ac.includes('aramide') ||
      ac.includes('nbc_liner') ||
      meta?.category === 'spall_liner' ||
      meta?.isSpallLiner
    ) {
      return 'spall_liner';
    }

    if (
      nl.startsWith('optic_') ||
      nl.startsWith('commander_panoramic_sight') ||
      nl.startsWith('radar') ||
      nl.startsWith('aps_sensor')
    ) {
      return 'optics';
    }

    if (
      nl.startsWith('composite_armor') ||
      nl.startsWith('ex_skirt_composite_armor') ||
      nl.startsWith('firewall_armor') ||
      nl.startsWith('armoured_partition') ||
      nl.startsWith('ex_era_') ||
      nl.startsWith('gun_trunnion')
    ) {
      return 'armor_modules';
    }

    if (nl.startsWith('autoloader')) {
      return 'autoloader';
    }

    if (nl.startsWith('ammo_')) {
      return 'ammo';
    }

    if (nl.startsWith('fuel_tank')) {
      return 'fuel';
    }

    if (
      nl.startsWith('engine') ||
      nl.startsWith('transmission') ||
      nl.startsWith('radiator') ||
      nl.startsWith('auxiliary_power_unit') ||
      nl.startsWith('driver_controls')
    ) {
      return 'powerplant';
    }

    if (
      nl.startsWith('drive_turret') ||
      nl.startsWith('turret_hydraulics') ||
      nl.startsWith('slip_ring')
    ) {
      return 'aiming_drives';
    }

    if (
      nl.startsWith('fire_control_system') ||
      nl.startsWith('electronic_equipment') ||
      nl.startsWith('power_system') ||
      nl.startsWith('radio_station')
    ) {
      return 'electronics';
    }

    if (
      (nl.startsWith('gun_barrel') && !nl.includes('armor')) ||
      nl.startsWith('cannon_breech') ||
      nl.startsWith('mg_')
    ) {
      return 'weapons';
    }

    if (
      base === 'driver' ||
      /^driver_\d+$/.test(base) ||
      base === 'commander' ||
      /^commander_\d+$/.test(base) ||
      nl.startsWith('gunner') ||
      nl.startsWith('loader') ||
      nl.startsWith('machine_gunner') ||
      nl.startsWith('radioman') ||
      meta?.category === 'crew'
    ) {
      return 'crew';
    }

    if (meta) {
      switch (meta.category) {
        case 'ammo':
          return 'ammo';
        case 'fuel':
          return 'fuel';
        case 'engine':
          return 'powerplant';
        case 'gun':
          return 'weapons';
        case 'composite':
          return 'armor_modules';
        case 'module':
          return 'electronics';
        default:
          return 'armor_modules';
      }
    }
    return 'armor_modules';
  }

  /**
   * 判断 collisionGroup 节点是否属于非外装甲内构/内部隔板（缺失 _xray 时在 X-Ray 中回退渲染）
   */
  private isCollisionInternalForXray(meta: DmNodeMeta): boolean {
    if (meta.category === 'helper') return false;
    const nl = meta.name.toLowerCase();
    const ac = (meta.armorClass || '').toLowerCase();

    if (
      nl.startsWith('firewall_armor') ||
      nl.startsWith('composite_armor') ||
      nl.startsWith('ex_skirt_composite_armor') ||
      nl.startsWith('armoured_partition') ||
      nl.startsWith('ex_era_') ||
      nl.startsWith('gun_trunnion') ||
      nl.startsWith('spall_liner') ||
      nl.startsWith('nbc_liner') ||
      ac.includes('aramide') ||
      ac.includes('nbc_liner') ||
      meta.isSpallLiner
    ) {
      return true;
    }

    if (
      meta.category === 'crew' ||
      meta.category === 'ammo' ||
      meta.category === 'fuel' ||
      meta.category === 'engine' ||
      meta.category === 'module' ||
      meta.category === 'composite' ||
      meta.category === 'spall_liner'
    ) {
      return true;
    }

    if (meta.category === 'gun' && !nl.includes('armor')) {
      return true;
    }

    return false;
  }

  /**
   * 为完全损毁的网格附着共享 geometry 的 BackSide 锐利纯红描边子网格
   */
  private attachDestroyedOutline(hostMesh: THREE.Mesh) {
    let outline = hostMesh.userData.destroyedOutlineMesh as THREE.Mesh | undefined;
    if (!outline) {
      outline = new THREE.Mesh(hostMesh.geometry, this.destroyedOutlineMat);
      outline.name = `${hostMesh.name}_destroyed_outline`;
      outline.userData.isDestroyedOutline = true;
      outline.raycast = () => {};
      outline.renderOrder = 25;
      hostMesh.add(outline);
      hostMesh.userData.destroyedOutlineMesh = outline;
    }
    outline.visible = hostMesh.visible;
    this.activeDestroyedOutlines.add(outline);
  }

  private detachDestroyedOutline(hostMesh: THREE.Mesh) {
    const outline = hostMesh.userData.destroyedOutlineMesh as THREE.Mesh | undefined;
    if (!outline) return;
    outline.removeFromParent();
    hostMesh.userData.destroyedOutlineMesh = undefined;
    this.activeDestroyedOutlines.delete(outline);
  }

  private clearDestroyedOutlines() {
    for (const outline of this.activeDestroyedOutlines) {
      const parent = outline.parent as THREE.Mesh | null;
      if (parent && parent.userData.destroyedOutlineMesh === outline) {
        parent.userData.destroyedOutlineMesh = undefined;
      }
      outline.removeFromParent();
    }
    this.activeDestroyedOutlines.clear();
  }

  /**
   * 遵循官方 damagemodelhits.blk HSV 50°→0° 渐进受损色与图三/图四完全损毁纯黑质感体
   */
  private getDamageMaterial(rep: DamagedModuleReport): THREE.Material {
    if (rep.status === 'destroyed') {
      return this.destroyedSolidBlackMat;
    }
    if (rep.status === 'critical') {
      const maxHp =
        rep.node.category === 'crew'
          ? (this.activeShot?.crewMaxHp ?? Math.max(1, rep.node.hp))
          : Math.max(1, rep.node.hp);
      const hpRatio = rep.remainingHp / maxHp;
      return hpRatio < 0.25 ? this.criticalRedMat : this.criticalOrangeMat;
    }
    return this.damagedMat;
  }

  private resetXrayModuleColors() {
    this.clearDestroyedOutlines();
    for (const m of this.xrayMeshes) {
      if (m.userData.defaultMat) {
        m.material = m.userData.defaultMat;
      }
    }
    for (const { mesh } of this.collisionEntries) {
      if (mesh.userData.defaultColMat) {
        mesh.material = mesh.userData.defaultColMat;
      }
    }
  }

  private isEraConsumedByName(nodeName: string): boolean {
    if (!this.keepConsumedEra || this.consumedEraNodes.size === 0) return false;
    if (this.consumedEraNodes.has(nodeName)) return true;
    const base = this.getBaseName(nodeName);
    if (this.consumedEraNodes.has(base) || this.consumedEraNodes.has(`${base}_dm`)) return true;
    return false;
  }

  private mountMeshToArticulation(
    mesh: THREE.Mesh,
    mountPart: MountPart,
    turretPivot: [number, number, number],
    gunPivot: [number, number, number],
  ) {
    if (mountPart === 'gun') {
      this.gunPivotGroup.add(mesh);
      mesh.position.set(-gunPivot[0], -gunPivot[1], -gunPivot[2]);
    } else if (mountPart === 'turret') {
      this.turretPivotGroup.add(mesh);
      mesh.position.set(-turretPivot[0], -turretPivot[1], -turretPivot[2]);
    } else {
      this.hullRoot.add(mesh);
      mesh.position.set(0, 0, 0);
    }
  }

  private applyDamageVisualToNode(rep: DamagedModuleReport) {
    this.appliedDamageReports.set(rep.node.name, rep);
    const targetMat = this.getDamageMaterial(rep);
    const isDestroyed = rep.status === 'destroyed';

    const base = this.getBaseName(rep.node.name);
    // 1. 高精度 X-Ray 模型上色 + 完全损毁时挂接 1.85px 锐利纯红轮廓描边
    const xrayMeshes = this.xrayMeshByBaseName.get(base);
    if (xrayMeshes && xrayMeshes.length > 0) {
      for (const xm of xrayMeshes) {
        xm.material = targetMat;
        if (isDestroyed) {
          this.attachDestroyedOutline(xm);
        } else {
          this.detachDestroyedOutline(xm);
        }
      }
    } else {
      for (const [xbase, list] of this.xrayMeshByBaseName.entries()) {
        if (xbase === base || xbase.startsWith(base + '_') || base.startsWith(xbase + '_')) {
          for (const xm of list) {
            xm.material = targetMat;
            if (isDestroyed) {
              this.attachDestroyedOutline(xm);
            } else {
              this.detachDestroyedOutline(xm);
            }
          }
        }
      }
    }

    // 2. 若缺失对应 _xray 网格，则为回退渲染的 collision DM 网格应用受损材质与描边
    const colMesh = this.collisionMeshMap.get(rep.node.name);
    if (colMesh && (!xrayMeshes || xrayMeshes.length === 0)) {
      colMesh.material = targetMat;
      const filterKey = colMesh.userData.xrayFilterKey as XrayFilterKey | undefined;
      const filterVisible = !filterKey || this.xrayVisibleFilters.has(filterKey);
      const ammoEmpty = this.ammoDistributionEnabled && this.isEmptyAmmoNode(rep.node.name);
      colMesh.visible = filterVisible && !ammoEmpty;
      if (isDestroyed) {
        this.attachDestroyedOutline(colMesh);
      } else {
        this.detachDestroyedOutline(colMesh);
      }
    }
  }

  public async loadVehicle(dm: VehicleDmData) {
    const loadToken = ++this.vehicleLoadToken;
    this.activePmJobId++;
    this.cancelProtectionMapDebounce();
    this.cancelFallbackTimer();
    this.clearShotFXInternal(false);
    const hadConsumed = this.consumedEraNodes.size > 0;
    this.consumedEraNodes.clear();
    if (hadConsumed) {
      this.callbacks.onConsumedEraChange?.([]);
    }

    this.dmData = dm;
    this.turretYawDeg = 0;
    this.gunPitchDeg = 0;
    this.collisionEntries = [];
    this.collisionMeshMap.clear();
    this.xrayMeshByBaseName.clear();
    this.visualMeshes = [];
    this.xrayMeshes = [];
    this.bvhScene = null;
    this.pmWorkerNodes = [];
    this.pmWorkerVehicleId = '';
    this.hoveredMesh = null;
    this.lastHoverHitPoint = null;
    this.updateCustomAngleGuide(null);

    // 释放上一台载具的几何体与非共享材质
    const sharedMats = new Set<THREE.Material>([
      this.ghostHullMat,
      this.destroyedSolidBlackMat,
      this.destroyedOutlineMat,
      this.consumedEraMat,
      this.damagedMat,
      this.criticalOrangeMat,
      this.criticalRedMat,
    ]);
    const disposedGeos = new Set<THREE.BufferGeometry>();
    const disposedMats = new Set<THREE.Material>();
    this.vehicleRoot.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (m.geometry && !disposedGeos.has(m.geometry)) {
        disposedGeos.add(m.geometry);
        m.geometry.dispose();
      }
      if (m.material) {
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of mats) {
          if (!sharedMats.has(mat) && !disposedMats.has(mat)) {
            disposedMats.add(mat);
            mat.dispose();
          }
        }
      }
    });
    while (this.vehicleRoot.children.length > 0) {
      this.vehicleRoot.remove(this.vehicleRoot.children[0]);
    }

    const base = `/data/${dm.id}`;
    const [colGltf, visGltf, xrGltf] = await Promise.all([
      this.loader.loadAsync(`${base}/collision.glb`),
      this.loader.loadAsync(`${base}/visual.glb`),
      this.loader.loadAsync(`${base}/xray.glb`),
    ]);
    if (loadToken !== this.vehicleLoadToken || this.disposed) return;

    // 0. 构建车体 / 炮塔 / 火炮三维枢纽层级
    const turretPivot = dm.articulation?.turretPivot ?? [0, 1.5, 0];
    const gunPivot = dm.articulation?.gunPivot ?? [1.0, 1.8, 0];
    this.hullRoot = new THREE.Group();
    this.turretPivotGroup = new THREE.Group();
    this.turretPivotGroup.position.set(turretPivot[0], turretPivot[1], turretPivot[2]);
    this.turretPivotGroup.rotation.y = -THREE.MathUtils.degToRad(this.turretYawDeg);
    this.gunPivotGroup = new THREE.Group();
    this.gunPivotGroup.position.set(
      gunPivot[0] - turretPivot[0],
      gunPivot[1] - turretPivot[1],
      gunPivot[2] - turretPivot[2],
    );
    this.gunPivotGroup.rotation.z = THREE.MathUtils.degToRad(this.gunPitchDeg);
    this.turretPivotGroup.add(this.gunPivotGroup);
    this.vehicleRoot.add(this.hullRoot, this.turretPivotGroup);

    // 1. 外观模型（含苏联 4BO 暗橄榄绿涂装）
    const paintColor =
      dm.nation === 'ussr'
        ? 0x4b5842
        : dm.nation === 'germany'
          ? 0x5c6469
          : dm.id.includes('m1a2')
            ? 0xb49c73
            : 0x5a6849;
    const visMat = new THREE.MeshStandardMaterial({
      color: paintColor,
      roughness: 0.64,
      metalness: 0.22,
      side: THREE.DoubleSide,
    });

    const visList: THREE.Mesh[] = [];
    visGltf.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        visList.push(obj as THREE.Mesh);
      }
    });
    for (const m of visList) {
      m.geometry.computeVertexNormals();
      m.userData.solidMat = visMat;
      m.material = visMat;
      const mountPart: MountPart = dm.articulation?.visualMounts?.[m.name] ?? 'hull';
      this.mountMeshToArticulation(m, mountPart, turretPivot, gunPivot);
      this.visualMeshes.push(m);
    }

    // 2. X-Ray 高精度内构模型（严格应用官方 24 类原版配色表）
    const xrayList: THREE.Mesh[] = [];
    xrGltf.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        xrayList.push(obj as THREE.Mesh);
      }
    });
    for (const m of xrayList) {
      m.geometry.computeVertexNormals();
      const baseKey = this.getBaseName(m.name);
      const matchingMeta = dm.nodes[`${baseKey}_dm`] ?? dm.nodes[baseKey];
      const filterKey = this.classifyXrayFilterKey(m.name, matchingMeta);
      m.userData.xrayFilterKey = filterKey;

      const defMat = createOfficialXrayMaterial(m.name, matchingMeta);
      m.userData.defaultMat = defMat;
      m.material = defMat;

      const mountPart: MountPart =
        dm.articulation?.xrayMounts?.[m.name] ?? matchingMeta?.mountPart ?? 'hull';
      this.mountMeshToArticulation(m, mountPart, turretPivot, gunPivot);
      this.xrayMeshes.push(m);

      let arr = this.xrayMeshByBaseName.get(baseKey);
      if (!arr) {
        arr = [];
        this.xrayMeshByBaseName.set(baseKey, arr);
      }
      arr.push(m);
    }

    // 3. Collision / DM 网格（并为所有非外装甲/内部隔板生成官方 24 类 X-Ray 回退材质与 11 类筛选标签）
    const colList: THREE.Mesh[] = [];
    colGltf.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        colList.push(obj as THREE.Mesh);
      }
    });
    for (const m of colList) {
      m.geometry.computeVertexNormals();
      const meta = dm.nodes[m.name];
      if (!meta) {
        m.visible = false;
        continue;
      }
      m.userData.dmMeta = meta;
      this.mountMeshToArticulation(m, meta.mountPart ?? 'hull', turretPivot, gunPivot);
      this.collisionEntries.push({ mesh: m, meta });
      this.collisionMeshMap.set(meta.name, m);

      const colMat = new THREE.MeshStandardMaterial({
        color: getArmorHeatmapColor(meta.thicknessMm, meta.category),
        roughness: 0.55,
        metalness: 0.15,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      m.userData.defaultColMat = colMat;
      m.material = colMat;

      if (this.isCollisionInternalForXray(meta)) {
        const filterKey = this.classifyXrayFilterKey(meta.name, meta);
        m.userData.xrayFilterKey = filterKey;
        m.userData.xrayFallbackMat = createOfficialXrayMaterial(meta.name, meta);
      }
    }

    this.vehicleRoot.updateMatrixWorld(true);

    // 4. 构建本地双层 BVH 与 Worker 节点负载
    const bvhInputs: BvhNodeInput[] = [];
    const workerNodes: WorkerNodeInitPayload[] = [];
    for (const { mesh, meta } of this.collisionEntries) {
      const posAttr = mesh.geometry.getAttribute('position');
      const vCount = posAttr ? posAttr.count : 0;
      const positions = new Float32Array(vCount * 3);
      if (posAttr) {
        for (let i = 0; i < vCount; i++) {
          positions[i * 3] = posAttr.getX(i);
          positions[i * 3 + 1] = posAttr.getY(i);
          positions[i * 3 + 2] = posAttr.getZ(i);
        }
      }
      const indexAttr = mesh.geometry.getIndex();
      let indices: Uint32Array | null = null;
      if (indexAttr && indexAttr.count >= 3) {
        indices = new Uint32Array(indexAttr.count);
        for (let i = 0; i < indexAttr.count; i++) {
          indices[i] = indexAttr.getX(i);
        }
      }
      const matrixWorld = new Float32Array(mesh.matrixWorld.elements);
      bvhInputs.push({ meta, positions, indices, matrixWorld });
      workerNodes.push({ meta, positions, indices, matrixWorld });
    }
    this.bvhScene = createBvhScene(bvhInputs, true);
    this.pmWorkerNodes = workerNodes;
    this.syncWorkerVehicle();

    this.applyVisibilityAndMaterials();
    this.resetCamera();
    if (this.protectionMapEnabled) {
      this.refreshProtectionMap();
    }
  }

  private applyVisibilityAndMaterials() {
    if (!this.dmData) return;

    const mode = this.viewMode;
    const isHitXray = mode === 'xray' || (mode === 'analysis' && this.showingHitReplay);

    // 外观车体材质切换（含消耗爆反焦黑态）
    if (mode === 'visual' || (mode === 'analysis' && !this.showingHitReplay)) {
      for (const m of this.visualMeshes) {
        m.visible = true;
        m.material = this.isEraConsumedByName(m.name) ? this.consumedEraMat : m.userData.solidMat;
      }
    } else if (isHitXray) {
      for (const m of this.visualMeshes) {
        m.visible = true;
        m.material = this.ghostHullMat;
      }
    } else {
      for (const m of this.visualMeshes) {
        m.visible = false;
      }
    }

    // X-Ray 高精度内构：应用 11 类筛选器 + 空弹药架隐藏规则 + 同步损毁描边可见性
    for (const m of this.xrayMeshes) {
      if (m.userData.isDestroyedOutline) continue;
      if (!isHitXray) {
        m.visible = false;
        const outline = m.userData.destroyedOutlineMesh as THREE.Mesh | undefined;
        if (outline) outline.visible = false;
        continue;
      }
      const filterKey = m.userData.xrayFilterKey as XrayFilterKey | undefined;
      const filterVisible = !filterKey || this.xrayVisibleFilters.has(filterKey);
      const ammoEmpty = this.ammoDistributionEnabled && this.isEmptyAmmoNode(m.name);
      m.visible = filterVisible && !ammoEmpty;
      const outline = m.userData.destroyedOutlineMesh as THREE.Mesh | undefined;
      if (outline) {
        outline.visible = m.visible;
      }
    }

    // Collision / DM 网格
    for (const { mesh, meta } of this.collisionEntries) {
      const outline = mesh.userData.destroyedOutlineMesh as THREE.Mesh | undefined;
      if (meta.category === 'helper') {
        mesh.visible = false;
        if (outline) outline.visible = false;
        continue;
      }

      const isArmorPlate =
        meta.category === 'armor' ||
        meta.category === 'composite' ||
        meta.category === 'spall_liner' ||
        meta.category === 'external' ||
        meta.category === 'gun';

      if (mode === 'armor') {
        if (!isArmorPlate) {
          mesh.visible = false;
          if (outline) outline.visible = false;
          continue;
        }
        if (this.hideExternalArmor && (meta.hidableInViewer || meta.category === 'external')) {
          mesh.visible = false;
          if (outline) outline.visible = false;
          continue;
        }
        mesh.visible = true;
        if (outline) outline.visible = false;
        if (meta.isEra && this.isEraConsumedByName(meta.name)) {
          mesh.material = this.consumedEraMat;
        } else {
          const mat = mesh.userData.defaultColMat as THREE.MeshStandardMaterial;
          mat.color.setHex(getArmorHeatmapColor(meta.thicknessMm, meta.category));
          mat.transparent = false;
          mat.opacity = 1.0;
          mat.depthWrite = true;
          mesh.material = mat;
        }
        continue;
      }

      if (isHitXray) {
        const isInternal = this.isCollisionInternalForXray(meta);
        if (!isInternal) {
          mesh.visible = false;
          if (outline) outline.visible = false;
          continue;
        }
        const base = this.getBaseName(meta.name);
        const hasXray = this.xrayMeshByBaseName.has(base);
        if (hasXray) {
          mesh.visible = false;
          if (outline) outline.visible = false;
          continue;
        }

        const filterKey = mesh.userData.xrayFilterKey as XrayFilterKey | undefined;
        const filterVisible = !filterKey || this.xrayVisibleFilters.has(filterKey);
        const ammoEmpty = this.ammoDistributionEnabled && this.isEmptyAmmoNode(meta.name);
        mesh.visible = filterVisible && !ammoEmpty;

        const dmgRep = this.appliedDamageReports.get(meta.name);
        if (dmgRep) {
          mesh.material = this.getDamageMaterial(dmgRep);
          if (outline) {
            outline.visible = mesh.visible && dmgRep.status === 'destroyed';
          }
        } else if (meta.isEra && this.isEraConsumedByName(meta.name)) {
          mesh.material = this.consumedEraMat;
          if (outline) outline.visible = false;
        } else {
          if (mesh.userData.xrayFallbackMat) {
            mesh.material = mesh.userData.xrayFallbackMat;
          }
          if (outline) outline.visible = false;
        }
        continue;
      }

      // `visual` 或射击前的 `analysis`：隐藏碰撞网格，保持可射线检测
      mesh.visible = false;
      if (outline) outline.visible = false;
    }
  }

  /**
   * 6 类不同炮弹精细 3D 模型（全部沿局部 +Z 前进，原点位于弹尾，支持 APFSDS 杆体穿甲前端侵蚀变短）
   */
  private createProjectileModel(shell: ShellData): THREE.Group {
    const g = new THREE.Group();
    const bt = (shell.bulletType || '').toLowerCase();
    const kind = shell.penKind;

    // 1. APFSDS（尾翼稳定脱壳穿甲弹）：细长钨/贫铀穿甲杆 + 4 片梯形十字尾翼 + 可独立缩短 rodGroup + 炽热锥尖
    if (kind === 'apfsds' || bt.includes('apds_fs') || bt.includes('apfsds')) {
      const workLenMm = shell.lanzOdermatt?.workingLengthMm ?? 620;
      const totalLen = THREE.MathUtils.clamp(0.42 + (workLenMm / 1000) * 0.48, 0.55, 0.75);
      const rodR = THREE.MathUtils.clamp((shell.damageCaliberMm || 25) * 0.00052, 0.011, 0.016);
      const isDU = (shell.lanzOdermatt?.material || '').toLowerCase().includes('uranium');

      const rodBaseZ = 0.095;
      const tipLen = 0.085;
      const rodLen = Math.max(0.32, totalLen - rodBaseZ - tipLen);

      const metalMat = new THREE.MeshStandardMaterial({
        color: isDU ? 0x94a3b8 : 0xcbd5e1,
        emissive: 0x334155,
        emissiveIntensity: 0.25,
        metalness: 0.88,
        roughness: 0.22,
      });
      const finMat = new THREE.MeshStandardMaterial({
        color: 0x64748b,
        emissive: 0x1e293b,
        emissiveIntensity: 0.2,
        metalness: 0.78,
        roughness: 0.34,
        side: THREE.DoubleSide,
      });
      const grooveMat = new THREE.MeshStandardMaterial({
        color: 0x334155,
        metalness: 0.85,
        roughness: 0.4,
      });
      const tipMat = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        emissive: 0xfde047,
        emissiveIntensity: 1.05,
        metalness: 0.4,
        roughness: 0.18,
      });

      // 尾部曳光辉光
      const tracer = new THREE.Mesh(
        new THREE.SphereGeometry(rodR * 0.85, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0xff5500 }),
      );
      tracer.position.z = -0.008;
      g.add(tracer);

      // 尾翼底座与 4 片十字梯形尾翼（不随侵蚀缩放畸变）
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(rodR * 1.12, rodR * 1.18, rodBaseZ, 12), finMat);
      hub.rotation.x = Math.PI / 2;
      hub.position.z = rodBaseZ * 0.5;
      g.add(hub);
      g.add(createCruciformFins(finMat, 0.0, rodBaseZ * 0.96, 0.056, rodR * 1.05, 0.0038));

      // 可独立沿 Z 轴缩放侵蚀变短的穿甲杆主体
      const rodGroup = new THREE.Group();
      rodGroup.position.z = rodBaseZ;
      const rodMesh = new THREE.Mesh(new THREE.CylinderGeometry(rodR * 0.94, rodR, rodLen, 12), metalMat);
      rodMesh.rotation.x = Math.PI / 2;
      rodMesh.position.z = rodLen * 0.5;
      rodGroup.add(rodMesh);

      // 弹托啮合槽环
      for (const frac of [0.34, 0.42, 0.5]) {
        const ring = new THREE.Mesh(new THREE.CylinderGeometry(rodR * 1.08, rodR * 1.08, 0.014, 12), grooveMat);
        ring.rotation.x = Math.PI / 2;
        ring.position.z = rodLen * frac;
        rodGroup.add(ring);
      }
      g.add(rodGroup);

      // 炽热高亮锥尖（独立挂载在杆端，缩短杆身时不压扁锥尖）
      const tipMesh = new THREE.Mesh(new THREE.ConeGeometry(rodR * 0.96, tipLen, 12), tipMat);
      tipMesh.rotation.x = Math.PI / 2;
      tipMesh.position.z = rodBaseZ + rodLen + tipLen * 0.5;
      g.add(tipMesh);

      g.userData = {
        kind: 'apfsds',
        rodGroup,
        tipMesh,
        tipMat,
        rodBaseZ,
        rodLen,
        tipLen,
        noseZ: totalLen,
      };
      return g;
    }

    // 2. HEAT-FS（破甲弹）：全口径弹体 + 前端细长压电引信探针 + 尾部 4 片十字稳定尾翼 + 暗绿/黄黑涂装
    if (kind === 'heat' || bt.includes('heat')) {
      const r = THREE.MathUtils.clamp(shell.caliberMm * 0.00046, 0.032, 0.062);
      const oliveMat = new THREE.MeshStandardMaterial({
        color: 0x3b4d36,
        emissive: 0x1a2617,
        emissiveIntensity: 0.25,
        metalness: 0.45,
        roughness: 0.45,
      });
      const finMat = new THREE.MeshStandardMaterial({
        color: 0x334155,
        metalness: 0.65,
        roughness: 0.38,
        side: THREE.DoubleSide,
      });
      const yellowBandMat = new THREE.MeshStandardMaterial({
        color: 0xeab308,
        emissive: 0x854d0e,
        emissiveIntensity: 0.4,
        roughness: 0.35,
      });
      const blackBandMat = new THREE.MeshStandardMaterial({
        color: 0x18181b,
        metalness: 0.35,
        roughness: 0.4,
      });
      const probeMat = new THREE.MeshStandardMaterial({
        color: 0xcbd5e1,
        emissive: 0xfef08a,
        emissiveIntensity: 0.5,
        metalness: 0.85,
        roughness: 0.2,
      });

      // 尾杆 + 4 片稳定尾翼
      const tailBoom = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.36, r * 0.4, 0.11, 10), finMat);
      tailBoom.rotation.x = Math.PI / 2;
      tailBoom.position.z = 0.055;
      g.add(tailBoom);
      g.add(createCruciformFins(finMat, 0.0, 0.1, r * 1.45, r * 0.34, 0.0045));

      // 主战斗部弹体
      const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r * 0.96, 0.22, 16), oliveMat);
      body.rotation.x = Math.PI / 2;
      body.position.z = 0.22;
      g.add(body);

      // 黄黑破甲涂装环
      const bandBlack = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.03, r * 1.03, 0.024, 16), blackBandMat);
      bandBlack.rotation.x = Math.PI / 2;
      bandBlack.position.z = 0.27;
      g.add(bandBlack);
      const bandYellow = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.035, r * 1.035, 0.024, 16), yellowBandMat);
      bandYellow.rotation.x = Math.PI / 2;
      bandYellow.position.z = 0.296;
      g.add(bandYellow);

      // 锥形收口肩部
      const shoulder = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.28, r, 0.09, 16), oliveMat);
      shoulder.rotation.x = Math.PI / 2;
      shoulder.position.z = 0.375;
      g.add(shoulder);

      // 前端细长压电引信探针（standoff probe）
      const probe = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.15, r * 0.19, 0.19, 10), probeMat);
      probe.rotation.x = Math.PI / 2;
      probe.position.z = 0.515;
      g.add(probe);

      const piezoTip = new THREE.Mesh(
        new THREE.ConeGeometry(r * 0.2, 0.04, 10),
        new THREE.MeshStandardMaterial({ color: 0xfbbf24, emissive: 0xf59e0b, emissiveIntensity: 0.9 }),
      );
      piezoTip.rotation.x = Math.PI / 2;
      piezoTip.position.z = 0.625;
      g.add(piezoTip);

      g.userData = { kind: 'heat', noseZ: 0.645 };
      return g;
    }

    // 3. HESH（碎甲弹）：粗短弹体 + 钝圆扁平软弹头（塑性炸药帽，暗黄/浅黄）
    if (kind === 'hesh' || bt.includes('hesh')) {
      const r = THREE.MathUtils.clamp(shell.caliberMm * 0.00048, 0.036, 0.064);
      const bodyMat = new THREE.MeshStandardMaterial({
        color: 0x3f4c59,
        metalness: 0.58,
        roughness: 0.42,
      });
      const bandMat = new THREE.MeshStandardMaterial({
        color: 0xb87333,
        metalness: 0.78,
        roughness: 0.28,
      });
      const squashCapMat = new THREE.MeshStandardMaterial({
        color: 0xd4a017,
        emissive: 0x854d0e,
        emissiveIntensity: 0.42,
        roughness: 0.55,
        metalness: 0.12,
      });
      const paleYellowRingMat = new THREE.MeshStandardMaterial({
        color: 0xfef08a,
        emissive: 0xca8a04,
        emissiveIntensity: 0.45,
        roughness: 0.4,
      });

      const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r * 0.95, 0.22, 16), bodyMat);
      body.rotation.x = Math.PI / 2;
      body.position.z = 0.11;
      g.add(body);

      const driveBand = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.04, r * 1.04, 0.025, 16), bandMat);
      driveBand.rotation.x = Math.PI / 2;
      driveBand.position.z = 0.05;
      g.add(driveBand);

      const yellowStripe = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.02, r * 1.02, 0.022, 16), paleYellowRingMat);
      yellowStripe.rotation.x = Math.PI / 2;
      yellowStripe.position.z = 0.205;
      g.add(yellowStripe);

      // 钝圆扁平塑性炸药软帽
      const squashCap = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.55), squashCapMat);
      squashCap.rotation.x = Math.PI / 2;
      squashCap.scale.set(1.0, 0.65, 1.0); // 沿局部 Z 压扁成典型碎甲弹钝圆头
      squashCap.position.z = 0.218;
      g.add(squashCap);

      g.userData = { kind: 'hesh', noseZ: 0.218 + r * 0.65 };
      return g;
    }

    // 4. HE（高爆榴弹）：流线型橄榄绿弹体 + 黄色高爆色环 + 顶部黄铜瞬发引信头
    if (kind === 'he' || bt.includes('he_frag') || bt === 'he') {
      const r = THREE.MathUtils.clamp(shell.caliberMm * 0.00048, 0.034, 0.068);
      const oliveMat = new THREE.MeshStandardMaterial({
        color: 0x4d5d3b,
        emissive: 0x1f2b14,
        emissiveIntensity: 0.28,
        metalness: 0.42,
        roughness: 0.48,
      });
      const yellowRingMat = new THREE.MeshStandardMaterial({
        color: 0xfacc15,
        emissive: 0xa16207,
        emissiveIntensity: 0.55,
        roughness: 0.32,
      });
      const copperMat = new THREE.MeshStandardMaterial({
        color: 0xc26d2d,
        metalness: 0.8,
        roughness: 0.28,
      });
      const brassFuseMat = new THREE.MeshStandardMaterial({
        color: 0xf59e0b,
        emissive: 0xd97706,
        emissiveIntensity: 0.72,
        metalness: 0.85,
        roughness: 0.22,
      });

      const boatTail = new THREE.Mesh(new THREE.CylinderGeometry(r, r * 0.84, 0.06, 16), oliveMat);
      boatTail.rotation.x = Math.PI / 2;
      boatTail.position.z = 0.03;
      g.add(boatTail);

      const driveBand = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.04, r * 1.04, 0.024, 16), copperMat);
      driveBand.rotation.x = Math.PI / 2;
      driveBand.position.z = 0.078;
      g.add(driveBand);

      const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 0.26, 16), oliveMat);
      body.rotation.x = Math.PI / 2;
      body.position.z = 0.19;
      g.add(body);

      const heBand = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.03, r * 1.03, 0.032, 16), yellowRingMat);
      heBand.rotation.x = Math.PI / 2;
      heBand.position.z = 0.295;
      g.add(heBand);

      const ogive = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.28, r, 0.16, 16), oliveMat);
      ogive.rotation.x = Math.PI / 2;
      ogive.position.z = 0.4;
      g.add(ogive);

      const fuse = new THREE.Mesh(new THREE.ConeGeometry(r * 0.29, 0.075, 12), brassFuseMat);
      fuse.rotation.x = Math.PI / 2;
      fuse.position.z = 0.517;
      g.add(fuse);

      g.userData = { kind: 'he', noseZ: 0.555 };
      return g;
    }

    // 5. Subcaliber（APCR / APDS）：轻合金浅灰线轴形弹托外轮廓 + 前端高亮暗银钨合金次口径硬芯尖头
    if (kind === 'subcaliber' || bt.includes('apcr') || bt.includes('apds')) {
      const r = THREE.MathUtils.clamp(shell.caliberMm * 0.00046, 0.032, 0.058);
      const coreR = r * 0.46;

      const alloyMat = new THREE.MeshStandardMaterial({
        color: 0xcbd5e1,
        emissive: 0x334155,
        emissiveIntensity: 0.24,
        metalness: 0.72,
        roughness: 0.28,
      });
      const waistMat = new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        metalness: 0.72,
        roughness: 0.34,
      });
      const coreMat = new THREE.MeshStandardMaterial({
        color: 0x64748b,
        emissive: 0x475569,
        emissiveIntensity: 0.35,
        metalness: 0.92,
        roughness: 0.16,
      });
      const coreTipMat = new THREE.MeshStandardMaterial({
        color: 0xf1f5f9,
        emissive: 0xfde047,
        emissiveIntensity: 0.75,
        metalness: 0.85,
        roughness: 0.16,
      });

      const tracer = new THREE.Mesh(
        new THREE.SphereGeometry(r * 0.34, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0xff5a1f }),
      );
      tracer.position.z = -0.01;
      g.add(tracer);

      // 线轴形轻合金弹托（后法兰 + 收腰 + 前法兰）
      const rearFlange = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 0.055, 16), alloyMat);
      rearFlange.rotation.x = Math.PI / 2;
      rearFlange.position.z = 0.0275;
      g.add(rearFlange);

      const waist = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.72, r * 0.72, 0.115, 16), waistMat);
      waist.rotation.x = Math.PI / 2;
      waist.position.z = 0.1125;
      g.add(waist);

      const frontFlange = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.98, r, 0.055, 16), alloyMat);
      frontFlange.rotation.x = Math.PI / 2;
      frontFlange.position.z = 0.1975;
      g.add(frontFlange);

      // 突出前部的暗银钨合金次口径硬芯 + 高亮尖头
      const coreShaft = new THREE.Mesh(new THREE.CylinderGeometry(coreR, coreR * 1.1, 0.125, 14), coreMat);
      coreShaft.rotation.x = Math.PI / 2;
      coreShaft.position.z = 0.2875;
      g.add(coreShaft);

      const coreTip = new THREE.Mesh(new THREE.ConeGeometry(coreR, 0.085, 14), coreTipMat);
      coreTip.rotation.x = Math.PI / 2;
      coreTip.position.z = 0.3925;
      g.add(coreTip);

      g.userData = { kind: 'subcaliber', noseZ: 0.435 };
      return g;
    }

    // 6. APHE / Kinetic（APCBC / APHE / AP）：粗壮钢灰全口径弹体 + 铜色弹带 + 被帽风帽尖锥 + 尾部红橙曳光
    const r = THREE.MathUtils.clamp(shell.caliberMm * 0.00048, 0.032, 0.064);
    const steelMat = new THREE.MeshStandardMaterial({
      color: 0x475569,
      emissive: 0x1e293b,
      emissiveIntensity: 0.28,
      metalness: 0.78,
      roughness: 0.3,
    });
    const copperMat = new THREE.MeshStandardMaterial({
      color: 0xb87333,
      emissive: 0x7c2d12,
      emissiveIntensity: 0.25,
      metalness: 0.82,
      roughness: 0.26,
    });
    const apCapMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      metalness: 0.84,
      roughness: 0.24,
    });
    const windscreenMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      emissive: 0xf59e0b,
      emissiveIntensity: 0.48,
      metalness: 0.72,
      roughness: 0.22,
    });

    // 尾部红色/橙色曳光辉光
    const baseTracer = new THREE.Mesh(
      new THREE.SphereGeometry(r * 0.48, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0xff4d00 }),
    );
    baseTracer.position.z = -0.012;
    g.add(baseTracer);

    // 粗壮钢灰全口径弹体
    const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r * 0.97, 0.27, 16), steelMat);
    body.rotation.x = Math.PI / 2;
    body.position.z = 0.135;
    g.add(body);

    // 铜色弹带
    const drivingBand = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.045, r * 1.045, 0.028, 16), copperMat);
    drivingBand.rotation.x = Math.PI / 2;
    drivingBand.position.z = 0.065;
    g.add(drivingBand);

    // 前部被帽层
    const apCap = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.74, r, 0.07, 16), apCapMat);
    apCap.rotation.x = Math.PI / 2;
    apCap.position.z = 0.305;
    g.add(apCap);

    // 风帽尖锥
    const windscreen = new THREE.Mesh(new THREE.ConeGeometry(r * 0.74, 0.145, 16), windscreenMat);
    windscreen.rotation.x = Math.PI / 2;
    windscreen.position.z = 0.4125;
    g.add(windscreen);

    g.userData = { kind: 'aphe', noseZ: 0.485 };
    return g;
  }

  private createFireEffect(worldCenter: [number, number, number], hitTimeSec: number, radiusScale: number): FireEffectInstance {
    const group = new THREE.Group();
    group.position.set(worldCenter[0], worldCenter[1], worldCenter[2]);
    group.visible = false;
    group.renderOrder = 985;

    const s = THREE.MathUtils.clamp(radiusScale, 0.7, 1.65);
    const outerFlames: FireEffectInstance['outerFlames'] = [];
    const innerFlames: FireEffectInstance['innerFlames'] = [];

    const outerOffsets: [number, number, number, number, number][] = [
      [0, 0.14 * s, 0, 0.16 * s, 0.42 * s],
      [-0.08 * s, 0.11 * s, 0.06 * s, 0.12 * s, 0.34 * s],
      [0.09 * s, 0.12 * s, -0.05 * s, 0.12 * s, 0.36 * s],
      [0.02 * s, 0.13 * s, 0.08 * s, 0.11 * s, 0.31 * s],
    ];
    for (let i = 0; i < outerOffsets.length; i++) {
      const [ox, oy, oz, rad, h] = outerOffsets[i];
      const coneGeo = new THREE.ConeGeometry(rad, h, 8);
      const coneMat = new THREE.MeshBasicMaterial({
        color: 0xff4500,
        transparent: true,
        opacity: 0.76,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const mesh = new THREE.Mesh(coneGeo, coneMat);
      mesh.position.set(ox, oy, oz);
      mesh.rotation.y = (i * Math.PI) / 3;
      mesh.renderOrder = 985;
      group.add(mesh);
      outerFlames.push({
        mesh,
        baseScale: new THREE.Vector3(1, 1, 1),
        phase: i * 1.4,
        speed: 14 + i * 2.7,
      });
    }

    const innerOffsets: [number, number, number, number, number][] = [
      [0, 0.1 * s, 0, 0.09 * s, 0.26 * s],
      [-0.04 * s, 0.08 * s, 0.03 * s, 0.07 * s, 0.21 * s],
      [0.05 * s, 0.09 * s, -0.03 * s, 0.07 * s, 0.22 * s],
    ];
    for (let i = 0; i < innerOffsets.length; i++) {
      const [ox, oy, oz, rad, h] = innerOffsets[i];
      const coneGeo = new THREE.ConeGeometry(rad, h, 8);
      const coneMat = new THREE.MeshBasicMaterial({
        color: 0xffb703,
        transparent: true,
        opacity: 0.9,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const mesh = new THREE.Mesh(coneGeo, coneMat);
      mesh.position.set(ox, oy, oz);
      mesh.rotation.y = i * 1.1;
      mesh.renderOrder = 986;
      group.add(mesh);
      innerFlames.push({
        mesh,
        baseScale: new THREE.Vector3(1, 1, 1),
        phase: i * 2.1 + 0.5,
        speed: 18 + i * 3.1,
      });
    }

    // 上升余烬粒子
    const emberCount = 28;
    const emberPos = new Float32Array(emberCount * 3);
    const emberSeeds = new Float32Array(emberCount * 4);
    for (let i = 0; i < emberCount; i++) {
      const seed = (i * 1.6180339) % 1;
      const seed2 = ((i + 7) * 0.754877) % 1;
      emberSeeds[i * 4] = seed * Math.PI * 2;
      emberSeeds[i * 4 + 1] = (0.04 + seed2 * 0.14) * s;
      emberSeeds[i * 4 + 2] = 0.75 + seed * 0.85;
      emberSeeds[i * 4 + 3] = (i / emberCount);
    }
    const emberGeo = new THREE.BufferGeometry();
    const emberPosAttr = new THREE.BufferAttribute(emberPos, 3);
    emberPosAttr.setUsage(THREE.DynamicDrawUsage);
    emberGeo.setAttribute('position', emberPosAttr);
    const emberMat = new THREE.PointsMaterial({
      color: 0xffcf48,
      size: 0.044 * Math.max(0.85, s),
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.9,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const embers = new THREE.Points(emberGeo, emberMat);
    embers.frustumCulled = false;
    embers.renderOrder = 987;
    group.add(embers);

    this.fxGroup.add(group);
    return {
      group,
      hitTimeSec,
      radiusScale: s,
      outerFlames,
      innerFlames,
      embers,
      emberPosAttr,
      emberCount,
      emberSeeds,
    };
  }

  private createFuelExplosionEffect(
    point: [number, number, number],
    startTimeSec: number,
  ): FuelExplosionEffectInstance {
    const origin = new THREE.Vector3(point[0], point[1], point[2]);

    const fireball = new THREE.Mesh(
      new THREE.SphereGeometry(1, 22, 18),
      new THREE.MeshBasicMaterial({
        color: 0xff6a00,
        transparent: true,
        opacity: 0.9,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    fireball.position.copy(origin);
    fireball.scale.setScalar(0.08);
    fireball.visible = false;
    fireball.renderOrder = 990;
    this.fxGroup.add(fireball);

    const core = new THREE.Mesh(
      new THREE.SphereGeometry(1, 18, 14),
      new THREE.MeshBasicMaterial({
        color: 0xfff3b0,
        transparent: true,
        opacity: 0.96,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    core.position.copy(origin);
    core.scale.setScalar(0.06);
    core.visible = false;
    core.renderOrder = 991;
    this.fxGroup.add(core);

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.95, 0.055, 10, 32),
      new THREE.MeshBasicMaterial({
        color: 0xffb703,
        transparent: true,
        opacity: 0.85,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    ring.position.copy(origin);
    ring.rotation.x = Math.PI / 2;
    ring.scale.setScalar(0.1);
    ring.visible = false;
    ring.renderOrder = 989;
    this.fxGroup.add(ring);

    const dropletCount = 64;
    const dropletPos = new Float32Array(dropletCount * 3);
    const dropletVel = new Float32Array(dropletCount * 3);
    for (let i = 0; i < dropletCount; i++) {
      const phi = ((i * 2.399963) % (Math.PI * 2));
      const u = ((i * 0.6180339) % 1) * 1.4 - 0.35; // 偏向上半球飞溅
      const cosTheta = THREE.MathUtils.clamp(u, -0.5, 0.98);
      const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
      const spd = 1.6 + ((i * 0.371) % 1) * 2.4;
      dropletVel[i * 3] = sinTheta * Math.cos(phi) * spd;
      dropletVel[i * 3 + 1] = cosTheta * spd + 0.6;
      dropletVel[i * 3 + 2] = sinTheta * Math.sin(phi) * spd;
      dropletPos[i * 3] = origin.x;
      dropletPos[i * 3 + 1] = origin.y;
      dropletPos[i * 3 + 2] = origin.z;
    }
    const dropletGeo = new THREE.BufferGeometry();
    const dropletPosAttr = new THREE.BufferAttribute(dropletPos, 3);
    dropletPosAttr.setUsage(THREE.DynamicDrawUsage);
    dropletGeo.setAttribute('position', dropletPosAttr);
    const droplets = new THREE.Points(
      dropletGeo,
      new THREE.PointsMaterial({
        color: 0xff8800,
        size: 0.065,
        sizeAttenuation: true,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    droplets.frustumCulled = false;
    droplets.visible = false;
    droplets.renderOrder = 992;
    this.fxGroup.add(droplets);

    return {
      startTimeSec,
      origin,
      fireball,
      core,
      ring,
      droplets,
      dropletPosAttr,
      dropletVel,
      dropletCount,
    };
  }

  private startShotReplay(res: ShotSimulationResult) {
    this.cancelProtectionMapDebounce();
    this.disposeFxGroup();
    this.appliedDamageKeys.clear();
    this.appliedDamageReports.clear();
    this.resetXrayModuleColors();

    // 若防御分布图当前正在显示或计算，暂停分布图任务并隐藏覆盖层，保证 3D 命中回放无遮挡
    if (this.pmStatus.computing) {
      this.activePmJobId++;
      this.cancelFallbackTimer();
      this.pmStatus = {
        ...this.pmStatus,
        computing: false,
      };
      this.emitProtectionMapStatus(true);
    }

    this.activeShot = res;
    this.showingHitReplay = true;
    this.lastAnimFrameMs = performance.now();
    this.animElapsedSec = 0;
    this.applyVisibilityAndMaterials();
    this.syncProtectionMapOverlayVisibility();

    // 1. 精细 3D 炮弹模型
    this.projectileMesh = this.createProjectileModel(res.shell);
    this.projectileMesh.renderOrder = 995;
    this.fxGroup.add(this.projectileMesh);

    // 1b. 穿甲受阻减速火花团（贴合弹头前端随减速增强亮度）
    this.penSparkMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.055, 10, 10),
      new THREE.MeshBasicMaterial({
        color: 0xffd166,
        transparent: true,
        opacity: 0.9,
        depthTest: false,
      }),
    );
    this.penSparkMesh.visible = false;
    this.penSparkMesh.renderOrder = 996;
    this.fxGroup.add(this.penSparkMesh);

    // 2. 装甲表面命中/跳弹辉光环
    const impColor =
      res.outcome === 'ricochet'
        ? 0x7dd3fc
        : res.outcome === 'non_penetration'
          ? 0xf87171
          : 0x22d3ee;
    this.impactGlowMesh = new THREE.Mesh(
      new THREE.RingGeometry(0.02, 0.14, 24),
      new THREE.MeshBasicMaterial({
        color: impColor,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
      }),
    );
    const impP = new THREE.Vector3(...res.impactPoint);
    const impN = new THREE.Vector3(...res.impactNormal).normalize();
    this.impactGlowMesh.position.copy(impP).addScaledVector(impN, 0.02);
    this.impactGlowMesh.lookAt(impP.clone().add(impN));
    this.impactGlowMesh.visible = false;
    this.impactGlowMesh.renderOrder = 985;
    this.fxGroup.add(this.impactGlowMesh);

    // 3. 主弹道射线（独立 Line） + 密集破片锥束（1 次 Draw Call LineSegments + 1 次 Draw Call Points）
    const colorByKind: Record<ShotSimulationResult['rays'][number]['kind'], number> = {
      incoming: 0xfef08a,
      penetrating: 0x38bdf8,
      ricochet: 0x7dd3fc,
      spall: 0xff8c1a,
      aphe: 0xffb703,
      overpressure: 0xff4d00,
    };

    for (const r of res.rays) {
      const from = new THREE.Vector3(...r.from);
      const to = new THREE.Vector3(...r.to);

      if (r.kind === 'spall' || r.kind === 'aphe') {
        this.spallRays.push({
          kind: r.kind,
          from,
          to,
          startTime: r.startTimeSec,
          endTime: r.endTimeSec,
        });
        continue;
      }

      const geo = new THREE.BufferGeometry().setFromPoints([from.clone(), from.clone()]);
      const mat = new THREE.LineBasicMaterial({
        color: colorByKind[r.kind],
        transparent: true,
        opacity: 0.95,
        depthTest: false,
      });
      const line = new THREE.Line(geo, mat);
      line.visible = false;
      line.renderOrder = 970;
      this.fxGroup.add(line);

      this.animRays.push({
        kind: r.kind,
        from,
        to,
        startTime: r.startTimeSec,
        endTime: r.endTimeSec,
        lengthScaleStart: r.lengthScaleStart,
        lengthScaleEnd: r.lengthScaleEnd,
        speedRatio: r.speedRatio,
        line,
      });
    }

    // 3b. 合并全部 spall / aphe 破片至单个动态 LineSegments（2段/条，顶点色亮黄白→炽金黄→鲜红渐变）
    if (this.spallRays.length > 0) {
      const count = this.spallRays.length;
      const posArr = new Float32Array(count * 4 * 3);
      const colArr = new Float32Array(count * 4 * 3);
      const spallGeo = new THREE.BufferGeometry();
      this.spallPosAttr = new THREE.BufferAttribute(posArr, 3);
      this.spallPosAttr.setUsage(THREE.DynamicDrawUsage);
      this.spallColorAttr = new THREE.BufferAttribute(colArr, 3);
      this.spallColorAttr.setUsage(THREE.DynamicDrawUsage);
      spallGeo.setAttribute('position', this.spallPosAttr);
      spallGeo.setAttribute('color', this.spallColorAttr);
      spallGeo.setDrawRange(0, 0);

      const spallMat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.92,
        depthTest: false,
      });
      this.spallLinesMesh = new THREE.LineSegments(spallGeo, spallMat);
      this.spallLinesMesh.frustumCulled = false;
      this.spallLinesMesh.renderOrder = 962;
      this.fxGroup.add(this.spallLinesMesh);

      // 飞行中的炽热破片前沿火星粒子（1 次 Draw Call）
      const headArr = new Float32Array(count * 3);
      const headGeo = new THREE.BufferGeometry();
      this.spallHeadPosAttr = new THREE.BufferAttribute(headArr, 3);
      this.spallHeadPosAttr.setUsage(THREE.DynamicDrawUsage);
      headGeo.setAttribute('position', this.spallHeadPosAttr);
      headGeo.setDrawRange(0, 0);

      const headMat = new THREE.PointsMaterial({
        color: 0xfff3a0,
        size: 0.048,
        sizeAttenuation: true,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
      });
      this.spallHeadsPoints = new THREE.Points(headGeo, headMat);
      this.spallHeadsPoints.frustumCulled = false;
      this.spallHeadsPoints.renderOrder = 975;
      this.fxGroup.add(this.spallHeadsPoints);
    }

    // 4. APHE 车内爆心火球
    if (res.apheDetonationPoint) {
      this.apheCoreMesh = new THREE.Mesh(
        new THREE.SphereGeometry(0.24, 18, 18),
        new THREE.MeshBasicMaterial({
          color: 0xff5a00,
          transparent: true,
          opacity: 0.85,
          depthTest: false,
        }),
      );
      this.apheCoreMesh.position.set(...res.apheDetonationPoint);
      this.apheCoreMesh.visible = false;
      this.apheCoreMesh.renderOrder = 980;
      this.fxGroup.add(this.apheCoreMesh);
    } else {
      this.apheCoreMesh = null;
    }

    // 5. 超压红色冲击波球体（单次播放）
    if (res.overpressureCenter && res.overpressureRadiusM && res.overpressureRadiusM > 0) {
      this.shockwaveMesh = new THREE.Mesh(
        new THREE.SphereGeometry(1, 28, 20),
        new THREE.MeshBasicMaterial({
          color: 0xef4444,
          transparent: true,
          opacity: 0.55,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      this.shockwaveMesh.position.set(...res.overpressureCenter);
      this.shockwaveMesh.scale.setScalar(0.05);
      this.shockwaveMesh.visible = false;
      this.shockwaveMesh.renderOrder = 920;
      this.fxGroup.add(this.shockwaveMesh);
    } else {
      this.shockwaveMesh = null;
    }

    // 6. R3 起火特效（多层闪烁火焰 + 上升余烬粒子）
    if (res.fireRisks && res.fireRisks.length > 0) {
      for (const fr of res.fireRisks) {
        if (!fr.triggeredFire) continue;
        const preset = fr.fireParamsPreset
          ? this.ballistics?.firePresets?.[fr.fireParamsPreset]
          : undefined;
        const radiusScale = preset?.radiusScale ?? 1.0;
        this.fireEffects.push(this.createFireEffect(fr.worldCenter, fr.hitTimeSec, radiusScale));
      }
    }

    // 7. R3 燃油爆炸特效（快速膨胀橙白火球 + 冲击波环 + 飞溅燃烧液滴 + 持续火焰）
    if (res.fuelExplosionTriggered && res.fuelExplosionPoint) {
      const expTime = res.fuelExplosionTimeSec ?? res.impactTimeSec;
      this.fuelExplosionFx = this.createFuelExplosionEffect(res.fuelExplosionPoint, expTime);
      const hasFireNearPoint = this.fireEffects.some(
        (fe) =>
          fe.group.position.distanceToSquared(
            new THREE.Vector3(
              res.fuelExplosionPoint![0],
              res.fuelExplosionPoint![1],
              res.fuelExplosionPoint![2],
            ),
          ) < 0.04,
      );
      if (!hasFireNearPoint) {
        this.fireEffects.push(this.createFireEffect(res.fuelExplosionPoint, expTime + 0.15, 1.35));
      }
    }
  }

  private updateShotAnimation() {
    if (!this.activeShot) return;

    const now = performance.now();
    const dtSec = Math.min(0.1, Math.max(0, (now - this.lastAnimFrameMs) / 1000));
    this.lastAnimFrameMs = now;
    this.animElapsedSec += dtSec * this.playbackSpeed;
    const elapsedSec = this.animElapsedSec;

    const shot = this.activeShot;
    const impactTime = shot.impactTimeSec ?? 0.58;

    // 1. 更新主弹道射线，同时定位当前驱动 3D 炮弹的轨迹段
    let projPos: THREE.Vector3 | null = null;
    let projDir: THREE.Vector3 | null = null;
    let activeProjItem: AnimatedRayItem | null = null;
    let activeProjU = 0;
    let lastProjEndTime = 0;

    for (const item of this.animRays) {
      if (item.kind === 'incoming' || item.kind === 'penetrating' || item.kind === 'ricochet') {
        lastProjEndTime = Math.max(lastProjEndTime, item.endTime);
      }

      if (elapsedSec < item.startTime) {
        item.line.visible = false;
        continue;
      }

      const dur = Math.max(0.02, item.endTime - item.startTime);
      const u = Math.min(1, (elapsedSec - item.startTime) / dur);
      const curTip = new THREE.Vector3().lerpVectors(item.from, item.to, u);

      item.line.geometry.setFromPoints([item.from, curTip]);
      item.line.visible = true;

      if (item.kind === 'incoming' || item.kind === 'penetrating' || item.kind === 'ricochet') {
        const isCurrentWindow = elapsedSec >= item.startTime && elapsedSec <= item.endTime;
        const shouldTake =
          isCurrentWindow ||
          !activeProjItem ||
          (elapsedSec > item.endTime && activeProjItem.endTime <= item.endTime);

        if (shouldTake) {
          projPos = curTip;
          const segVec = item.to.clone().sub(item.from);
          if (segVec.lengthSq() > 1e-8) {
            projDir = segVec.normalize();
          }
          activeProjItem = item;
          activeProjU = u;
        }
      }
    }

    // 1b. 1 次 Draw Call 动态更新密集圆锥破片渐变流光（核心亮黄白 0xfff3a0 -> 中段金黄 0xffb703 -> 尖端鲜红 0xff2a1a）
    if (this.spallLinesMesh && this.spallPosAttr && this.spallColorAttr && this.spallRays.length > 0) {
      const posArr = this.spallPosAttr.array as Float32Array;
      const colArr = this.spallColorAttr.array as Float32Array;
      const headArr = this.spallHeadPosAttr ? (this.spallHeadPosAttr.array as Float32Array) : null;

      let vWrite = 0;
      let headWrite = 0;

      for (let i = 0; i < this.spallRays.length; i++) {
        const sr = this.spallRays[i];
        if (elapsedSec < sr.startTime) continue;

        const dur = Math.max(0.02, sr.endTime - sr.startTime);
        const u = Math.min(1, (elapsedSec - sr.startTime) / dur);

        // 高速飞行期渲染饱满炽热拖尾段；完全展开后保留完整圆锥扇面并柔和渐隐至展示态
        const tailU = u < 1 ? Math.max(0, u - 0.62) : 0;
        const midU = (tailU + u) * 0.5;
        const postFade =
          u < 1 ? 1.0 : Math.max(0.54, 1.0 - Math.min(1, (elapsedSec - sr.endTime) / 0.75) * 0.46);

        const fx = sr.from.x;
        const fy = sr.from.y;
        const fz = sr.from.z;
        const dx = sr.to.x - fx;
        const dy = sr.to.y - fy;
        const dz = sr.to.z - fz;

        const tx = fx + dx * tailU;
        const ty = fy + dy * tailU;
        const tz = fz + dz * tailU;

        const mx = fx + dx * midU;
        const my = fy + dy * midU;
        const mz = fz + dz * midU;

        const hx = fx + dx * u;
        const hy = fy + dy * u;
        const hz = fz + dz * u;

        // 顶点色三段渐变：核心亮黄白 0xfff3a0 -> 中段金黄 0xffb703 -> 尖端鲜红 0xff2a1a
        const cTailR = 1.0 * postFade;
        const cTailG = 0.953 * postFade;
        const cTailB = 0.627 * postFade;

        const cMidR = 1.0 * postFade;
        const cMidG = (sr.kind === 'aphe' ? 0.64 : 0.718) * postFade;
        const cMidB = 0.012 * postFade;

        const cHeadR = 1.0 * postFade;
        const cHeadG = 0.165 * postFade;
        const cHeadB = 0.102 * postFade;

        // 子段 1：tail -> mid
        const p0 = vWrite * 3;
        posArr[p0] = tx;
        posArr[p0 + 1] = ty;
        posArr[p0 + 2] = tz;
        colArr[p0] = cTailR;
        colArr[p0 + 1] = cTailG;
        colArr[p0 + 2] = cTailB;

        posArr[p0 + 3] = mx;
        posArr[p0 + 4] = my;
        posArr[p0 + 5] = mz;
        colArr[p0 + 3] = cMidR;
        colArr[p0 + 4] = cMidG;
        colArr[p0 + 5] = cMidB;

        // 子段 2：mid -> head
        posArr[p0 + 6] = mx;
        posArr[p0 + 7] = my;
        posArr[p0 + 8] = mz;
        colArr[p0 + 6] = cMidR;
        colArr[p0 + 7] = cMidG;
        colArr[p0 + 8] = cMidB;

        posArr[p0 + 9] = hx;
        posArr[p0 + 10] = hy;
        posArr[p0 + 11] = hz;
        colArr[p0 + 9] = cHeadR;
        colArr[p0 + 10] = cHeadG;
        colArr[p0 + 11] = cHeadB;

        vWrite += 4;

        // 仅在高速飞行阶段显示炽热破片头部火星
        if (headArr && u < 1) {
          const hp = headWrite * 3;
          headArr[hp] = hx;
          headArr[hp + 1] = hy;
          headArr[hp + 2] = hz;
          headWrite++;
        }
      }

      this.spallLinesMesh.geometry.setDrawRange(0, vWrite);
      this.spallPosAttr.needsUpdate = true;
      this.spallColorAttr.needsUpdate = true;

      if (this.spallHeadsPoints && this.spallHeadPosAttr) {
        this.spallHeadsPoints.geometry.setDrawRange(0, headWrite);
        this.spallHeadPosAttr.needsUpdate = true;
      }
    }

    // 2. 更新 3D 炮弹姿态 + APFSDS 杆体穿甲侵蚀变短与受阻火花亮度
    if (this.projectileMesh) {
      const detonated =
        shot.apheDetonationTimeSec !== undefined && elapsedSec >= shot.apheDetonationTimeSec;
      const finishedFlight = lastProjEndTime > 0 && elapsedSec > lastProjEndTime + 0.14;

      if (projPos && projDir && !detonated && !finishedFlight) {
        const ud = this.projectileMesh.userData;
        let curNoseZ = (ud.noseZ as number) || 0.45;
        const isPenetrating = activeProjItem?.kind === 'penetrating';
        const speedRatio = activeProjItem?.speedRatio ?? 1.0;

        if (ud.kind === 'apfsds' && ud.rodGroup && ud.tipMesh) {
          let lenScale = 1.0;
          if (isPenetrating && activeProjItem) {
            const s0 = activeProjItem.lengthScaleStart ?? 1.0;
            const s1 = activeProjItem.lengthScaleEnd ?? s0;
            lenScale = THREE.MathUtils.clamp(THREE.MathUtils.lerp(s0, s1, activeProjU), 0.18, 1.0);
          } else if (activeProjItem?.kind === 'ricochet') {
            lenScale = activeProjItem.lengthScaleStart ?? 0.85;
          }

          const rodGroup = ud.rodGroup as THREE.Group;
          const tipMesh = ud.tipMesh as THREE.Mesh;
          const tipMat = ud.tipMat as THREE.MeshStandardMaterial;
          const rodBaseZ = ud.rodBaseZ as number;
          const rodLen = ud.rodLen as number;
          const tipLen = ud.tipLen as number;

          // 只缩短杆身长度，保持尾部十字尾翼不畸变，前端持续被装甲磨短
          rodGroup.scale.z = lenScale;
          tipMesh.position.z = rodBaseZ + rodLen * lenScale + tipLen * 0.5;
          curNoseZ = rodBaseZ + rodLen * lenScale + tipLen;

          // 穿甲受阻减速时增强炽热锥尖亮度
          const resistBoost = isPenetrating ? Math.max(0, 1.0 - speedRatio) * 1.9 + 0.55 : 0;
          tipMat.emissiveIntensity = 1.05 + resistBoost;
        }

        // 将弹头前端对齐当前轨迹点 projPos，杆尾与尾翼自然拖曳在后方
        this.projectileMesh.visible = true;
        this.projectileMesh.position.copy(projPos).addScaledVector(projDir, -curNoseZ);
        this.projectileMesh.lookAt(projPos.clone().add(projDir));

        // 穿甲受阻减速冲击火花团
        if (this.penSparkMesh) {
          if (isPenetrating && elapsedSec <= (activeProjItem?.endTime ?? 0)) {
            const resist = THREE.MathUtils.clamp(1.0 - speedRatio, 0, 1);
            const flicker = 0.85 + 0.3 * Math.sin(elapsedSec * 55);
            this.penSparkMesh.visible = true;
            this.penSparkMesh.position.copy(projPos);
            this.penSparkMesh.scale.setScalar((0.75 + resist * 1.35) * flicker);
            const sparkMat = this.penSparkMesh.material as THREE.MeshBasicMaterial;
            sparkMat.color.setHex(resist > 0.35 ? 0xfff3b0 : 0xffa94d);
            sparkMat.opacity = Math.min(1.0, 0.55 + resist * 0.45);
          } else {
            this.penSparkMesh.visible = false;
          }
        }
      } else {
        this.projectileMesh.visible = false;
        if (this.penSparkMesh) this.penSparkMesh.visible = false;
      }
    }

    // 3. 装甲表面命中辉光环（严格使用 shot.impactTimeSec）
    if (this.impactGlowMesh) {
      this.impactGlowMesh.visible = elapsedSec >= impactTime;
      if (this.impactGlowMesh.visible) {
        const pulse = 1 + 0.15 * Math.sin((elapsedSec - impactTime) * 8);
        this.impactGlowMesh.scale.setScalar(pulse);
      }
    }

    // 4. APHE 车内爆心闪光
    if (this.apheCoreMesh && shot.apheDetonationTimeSec !== undefined) {
      if (elapsedSec >= shot.apheDetonationTimeSec) {
        const dt = elapsedSec - shot.apheDetonationTimeSec;
        this.apheCoreMesh.visible = dt < 0.7;
        const s = 0.2 + Math.min(1.6, dt * 4.5);
        this.apheCoreMesh.scale.setScalar(s);
        const mat = this.apheCoreMesh.material as THREE.MeshBasicMaterial;
        mat.opacity = Math.max(0, 0.85 * (1 - dt / 0.7));
      } else {
        this.apheCoreMesh.visible = false;
      }
    }

    // 5. 超压红色冲击波：严格单次扩张并平滑衰减隐藏，绝不循环
    if (this.shockwaveMesh && shot.overpressureRadiusM) {
      const startT = shot.overpressureStartTimeSec ?? impactTime;
      const DURATION = 1.6;
      if (elapsedSec < startT || elapsedSec > startT + DURATION) {
        this.shockwaveMesh.visible = false;
      } else {
        this.shockwaveMesh.visible = true;
        const u = Math.min(1, Math.max(0, (elapsedSec - startT) / DURATION));
        const eased = 1 - Math.pow(1 - u, 2.2);
        const maxR = Math.min(4.8, shot.overpressureRadiusM);
        this.shockwaveMesh.scale.setScalar(Math.max(0.08, eased * maxR));
        const mat = this.shockwaveMesh.material as THREE.MeshBasicMaterial;
        mat.opacity = Math.max(0, 0.55 * (1 - u));
      }
    }

    // 6. 按准确 hitTimeSec 触发各模块/乘员受损变色（配件红底黑边 vs 乘员黑底红边）
    for (const dm of shot.damagedModules) {
      if (elapsedSec >= dm.hitTimeSec && !this.appliedDamageKeys.has(dm.node.name)) {
        this.appliedDamageKeys.add(dm.node.name);
        this.applyDamageVisualToNode(dm);
      }
    }

    // 7. R3 起火闪烁火焰与上升余烬动画
    for (const fe of this.fireEffects) {
      if (elapsedSec < fe.hitTimeSec) {
        fe.group.visible = false;
        continue;
      }
      fe.group.visible = true;
      const t = elapsedSec - fe.hitTimeSec;
      const grow = Math.min(1, t / 0.22);

      for (const fl of fe.outerFlames) {
        const wave = 0.84 + 0.26 * Math.sin(t * fl.speed + fl.phase) + 0.1 * Math.cos(t * (fl.speed * 0.63));
        fl.mesh.scale.set(
          fl.baseScale.x * (0.92 + 0.12 * Math.cos(t * fl.speed * 0.8 + fl.phase)) * grow,
          fl.baseScale.y * wave * grow,
          fl.baseScale.z * (0.92 + 0.12 * Math.sin(t * fl.speed * 0.7 + fl.phase)) * grow,
        );
        const mat = fl.mesh.material as THREE.MeshBasicMaterial;
        mat.opacity = 0.62 + 0.2 * Math.sin(t * fl.speed * 1.1 + fl.phase);
      }
      for (const fl of fe.innerFlames) {
        const wave = 0.82 + 0.3 * Math.sin(t * fl.speed + fl.phase);
        fl.mesh.scale.set(fl.baseScale.x * grow, fl.baseScale.y * wave * grow, fl.baseScale.z * grow);
      }

      const arr = fe.emberPosAttr.array as Float32Array;
      for (let i = 0; i < fe.emberCount; i++) {
        const ang = fe.emberSeeds[i * 4];
        const rad = fe.emberSeeds[i * 4 + 1];
        const spd = fe.emberSeeds[i * 4 + 2];
        const ph = fe.emberSeeds[i * 4 + 3];
        const life = (t * spd + ph) % 1.0;
        const sway = Math.sin(t * 6.0 + i) * 0.045 * fe.radiusScale;
        arr[i * 3] = Math.cos(ang + t * 1.2) * rad * (0.7 + life * 0.8) + sway;
        arr[i * 3 + 1] = 0.06 * fe.radiusScale + life * 0.92 * fe.radiusScale;
        arr[i * 3 + 2] = Math.sin(ang + t * 1.2) * rad * (0.7 + life * 0.8) - sway;
      }
      fe.emberPosAttr.needsUpdate = true;
    }

    // 8. R3 燃油爆炸：快速膨胀橙白火球 + 径向冲击波环 + 燃烧液滴飞溅
    if (this.fuelExplosionFx) {
      const fx = this.fuelExplosionFx;
      const DURATION = 1.45;
      if (elapsedSec < fx.startTimeSec || elapsedSec > fx.startTimeSec + DURATION) {
        fx.fireball.visible = false;
        fx.core.visible = false;
        fx.ring.visible = false;
        fx.droplets.visible = false;
      } else {
        const dt = elapsedSec - fx.startTimeSec;
        const u = Math.min(1, dt / DURATION);
        const eased = 1 - Math.pow(1 - u, 3.0);

        fx.fireball.visible = true;
        fx.fireball.scale.setScalar(0.1 + eased * 1.25);
        (fx.fireball.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.9 * (1 - u * u));

        const coreU = Math.min(1, dt / 0.85);
        fx.core.visible = coreU < 1;
        fx.core.scale.setScalar(0.08 + (1 - Math.pow(1 - coreU, 2.5)) * 0.82);
        (fx.core.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.95 * (1 - coreU));

        const ringU = Math.min(1, dt / 0.95);
        fx.ring.visible = ringU < 1;
        fx.ring.scale.setScalar(0.14 + (1 - Math.pow(1 - ringU, 2.2)) * 2.0);
        (fx.ring.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.85 * (1 - ringU));

        fx.droplets.visible = true;
        const posArr = fx.dropletPosAttr.array as Float32Array;
        const g = 3.2;
        for (let i = 0; i < fx.dropletCount; i++) {
          const vx = fx.dropletVel[i * 3];
          const vy = fx.dropletVel[i * 3 + 1];
          const vz = fx.dropletVel[i * 3 + 2];
          posArr[i * 3] = fx.origin.x + vx * dt;
          posArr[i * 3 + 1] = Math.max(0.02, fx.origin.y + vy * dt - 0.5 * g * dt * dt);
          posArr[i * 3 + 2] = fx.origin.z + vz * dt;
        }
        fx.dropletPosAttr.needsUpdate = true;
        (fx.droplets.material as THREE.PointsMaterial).opacity = Math.max(0, 0.95 * (1 - u));
      }
    }
  }

  private animate = () => {
    if (this.disposed) return;
    this.animFrameId = requestAnimationFrame(this.animate);
    this.controls.update();

    // 防御分布图相机联动：仅在拖动结束且 OrbitControls 阻尼收敛至 1e-6 后触发 120ms 防抖刷新
    if (this.protectionMapEnabled) {
      const moved =
        this.camera.position.distanceToSquared(this.pmLastCamPos) > 1e-6 ||
        this.controls.target.distanceToSquared(this.pmLastCamTarget) > 1e-6 ||
        1 - Math.abs(this.camera.quaternion.dot(this.pmLastCamQuat)) > 1e-6;

      if (moved) {
        this.pmLastCamPos.copy(this.camera.position);
        this.pmLastCamTarget.copy(this.controls.target);
        this.pmLastCamQuat.copy(this.camera.quaternion);
        this.pmCameraDirty = true;
        this.cancelProtectionMapDebounce();

        if (this.pmStatus.computing || this.pmStatus.progress > 0) {
          this.activePmJobId++;
          this.cancelFallbackTimer();
          this.clearProtectionMapCanvas();
          this.pmStatus = {
            active: true,
            computing: false,
            progress: 0,
            greenRatio: 0,
            yellowRatio: 0,
          };
          this.emitProtectionMapStatus(true);
        } else {
          this.clearProtectionMapCanvas();
        }
      } else if (this.pmCameraDirty && !this.isOrbitDragging && !this.showingHitReplay) {
        this.pmCameraDirty = false;
        this.scheduleProtectionMapRefresh(120);
      }
    }

    // 相机转至地面以下时自动隐藏地面与网格，保证车底视角无遮挡
    const belowGround = this.camera.position.y < 0.05;
    this.floorMesh.visible = !belowGround;
    this.gridHelper.visible = !belowGround;

    this.updateShotAnimation();
    this.renderer.render(this.scene, this.camera);
  };

  public dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.animFrameId);
    this.cancelProtectionMapDebounce();
    this.cancelFallbackTimer();
    this.activePmJobId++;
    if (this.pmWorker) {
      this.pmWorker.terminate();
      this.pmWorker = null;
    }
    this.clearDestroyedOutlines();
    this.disposeFxGroup();

    const dom = this.renderer.domElement;
    dom.removeEventListener('pointermove', this.onPointerMove);
    dom.removeEventListener('pointerdown', this.onPointerDown);
    dom.removeEventListener('pointerleave', this.onPointerLeave);
    dom.removeEventListener('contextmenu', this.onContextMenu);
    this.controls.removeEventListener('start', this.onControlsStart);
    this.controls.removeEventListener('end', this.onControlsEnd);
    window.removeEventListener('resize', this.onResize);

    this.ghostHullMat.dispose();
    this.destroyedSolidBlackMat.dispose();
    this.destroyedOutlineMat.dispose();
    this.consumedEraMat.dispose();
    this.damagedMat.dispose();
    this.criticalOrangeMat.dispose();
    this.criticalRedMat.dispose();

    this.controls.dispose();
    this.renderer.dispose();
    if (dom.parentElement === this.container) {
      this.container.removeChild(dom);
    }
    if (this.pmCanvas.parentElement === this.container) {
      this.container.removeChild(this.pmCanvas);
    }
  }
}
