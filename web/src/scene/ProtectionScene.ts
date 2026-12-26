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
  InspectHoverInfo,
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
  computeCrewMaxHp,
  evaluateHoverPoint,
  getArmorHeatmapColor,
  isVolumetricComposite,
  simulateShot,
  traceSolidIntervals,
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

// Three.js 多 Pass 分层渲染层定义（X-Ray 筛选激活配件置顶覆盖外侧幽灵轮廓，且配件间正常 3D 遮挡）
const LAYER_BASE = 0;      // 背景、地面网格、非 X-Ray 模型、外侧幽灵车体轮廓
const LAYER_XRAY_TOP = 1;  // X-Ray 筛选激活内构配件、X-Ray 回退内构、损毁轮廓描边、命中回放接触高亮装甲/爆反/内衬
const LAYER_FX = 2;        // 弹道、破片、炮弹、火花、火球/冲击波、悬停标注与自定义射角引导

export interface SceneCallbacks {
  onHover: (info: HoverInfo | null) => void;
  onInspectHover?: (info: InspectHoverInfo | null) => void;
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

  // 21. 复合装甲 / 侧裙复合 / 内部隔板 / 爆反（淡青蓝半透明 opacity 0.55）
  if (
    nl.startsWith('composite_armor') ||
    nl.startsWith('ex_composite_armor') ||
    nl.startsWith('ex_skirt_composite_armor') ||
    nl.startsWith('armoured_partition') ||
    nl.startsWith('ex_era_') ||
    nl.startsWith('era_') ||
    nl.includes('_era_') ||
    meta?.isEra ||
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
  const mat = new THREE.MeshStandardMaterial({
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
  mat.userData.origTransparent = style.translucent;
  mat.userData.origOpacity = style.opacity;
  mat.userData.origDepthWrite = !style.translucent;
  return mat;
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
      uOpacity: { value: 1.0 },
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
      uniform float uOpacity;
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
        gl_FragColor = vec4(col, uOpacity);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    side: THREE.DoubleSide,
  });
}

/**
 * 完全损毁节点离屏轮廓 ID 掩码着色器（不受双面/翻转法线/硬边拆点影响，精确写入 nodeName 唯一 RGB ID）
 */
function createDestroyedIdMaterial(id: number): THREE.ShaderMaterial {
  const r = ((id & 0xff) / 255).toFixed(6);
  const g = (((id >> 8) & 0xff) / 255).toFixed(6);
  const b = (((id >> 16) & 0xff) / 255).toFixed(6);
  return new THREE.ShaderMaterial({
    vertexShader: `
      void main() {
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      void main() {
        gl_FragColor = vec4(${r}, ${g}, ${b}, 1.0);
      }
    `,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: true,
    toneMapped: false,
  });
}

/**
 * 屏幕空间损毁轮廓合成着色器（8方向内圈+12方向外圈抗锯齿，输出锐利连续的战雷纯红描边）
 */
function createDestroyedOutlineOverlayMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMask: { value: null },
      uTexelSize: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
      uOutlinePx: { value: 2.2 },
      uColor: { value: new THREE.Color(0xff2424) },
      uOpacity: { value: 1.0 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D uMask;
      uniform vec2 uTexelSize;
      uniform float uOutlinePx;
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;

      void main() {
        vec4 center = texture2D(uMask, vUv);
        float cActive = step(0.5, center.a);

        float edgeOuter = 0.0;
        float edgeSeam = 0.0;

        // 外轮廓环：采样 8 个方向（内外两层半径），确保任意细长炮管与乘员轮廓连续不断裂且减少片元采样开销
        vec2 rInner = uTexelSize * max(1.0, uOutlinePx * 0.52);
        vec2 rOuter = uTexelSize * max(1.5, uOutlinePx);
        for (int i = 0; i < 8; i++) {
          float ang = float(i) * 0.78539816; // 45°
          vec2 dir = vec2(cos(ang), sin(ang));
          vec4 sIn = texture2D(uMask, vUv + dir * rInner);
          if (cActive < 0.5) {
            if (sIn.a > 0.5) {
              edgeOuter = max(edgeOuter, 1.0);
            } else {
              vec4 sOut = texture2D(uMask, vUv + dir * rOuter);
              if (sOut.a > 0.5) {
                edgeOuter = max(edgeOuter, 0.85);
              }
            }
          } else {
            // 相邻两个不同完全损毁节点之间的内部轮廓分界（仅 1px 细线，避免糊成红块）
            if (sIn.a > 0.5 && length(sIn.rgb - center.rgb) > 0.002) {
              edgeSeam = max(edgeSeam, 0.82);
            }
          }
        }

        float alpha = (cActive < 0.5 ? edgeOuter : edgeSeam) * uOpacity;
        if (alpha <= 0.01) discard;
        gl_FragColor = vec4(uColor, alpha);
      }
    `,
    transparent: true,
    depthTest: false,
    depthWrite: false,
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
  private useXrayTopLayer = false;
  private replayXrayBlend = 0; // 0 = 完全外模实体, 1 = 完全 X-Ray 透视
  private layer0Test = new THREE.Layers();
  private replayBlendMatCache = new Map<THREE.Material, THREE.MeshStandardMaterial>();
  private replayBlendEraMatCache = new Map<THREE.Material, THREE.MeshStandardMaterial>();
  private readonly ghostBlendTargetColor = new THREE.Color(0x233447);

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

  // 共享材质：幽灵车体 + 完全损毁（纯黑质感体 + 离屏 ID 掩码锐利纯红轮廓合成）+ 轻/重伤 HSV 50°→0° + 消耗爆反焦黑态
  private ghostHullMat = createGhostHullMaterial();
  private destroyedSolidBlackMat = createDestroyedSolidBlackMaterial();
  private activeDestroyedHosts = new Map<THREE.Mesh, string>();
  private destroyedMaskRT: THREE.WebGLRenderTarget | null = null;
  private destroyedOccluderMat = new THREE.MeshBasicMaterial({
    colorWrite: false,
    depthWrite: true,
    depthTest: true,
    side: THREE.DoubleSide,
  });
  private destroyedIdMatCache = new Map<number, THREE.ShaderMaterial>();
  private destroyedOutlineOverlayMat = createDestroyedOutlineOverlayMaterial();
  private destroyedOutlineOverlayScene = new THREE.Scene();
  private destroyedOutlineOverlayCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private destroyedOutlineOverlayQuad: THREE.Mesh;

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

  // 命中回放专用：仅高亮本次弹道/破片实际接触的装甲板、复合甲、爆反与防崩落内衬
  private replayTouchedArmorPenMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x0284c7,
    emissiveIntensity: 0.28,
    roughness: 0.4,
    metalness: 0.18,
    transparent: true,
    opacity: 0.24,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  private replayTouchedArmorStopMat = new THREE.MeshStandardMaterial({
    color: 0xf87171,
    emissive: 0xdc2626,
    emissiveIntensity: 0.34,
    roughness: 0.4,
    metalness: 0.18,
    transparent: true,
    opacity: 0.38,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  private replayTouchedArmorFragMat = new THREE.MeshStandardMaterial({
    color: 0x7dd3fc,
    emissive: 0x0369a1,
    emissiveIntensity: 0.24,
    roughness: 0.45,
    metalness: 0.15,
    transparent: true,
    opacity: 0.24,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  private replayTouchedSpallLinerMat = new THREE.MeshStandardMaterial({
    color: 0xfde68a,
    emissive: 0xd97706,
    emissiveIntensity: 0.42,
    roughness: 0.45,
    metalness: 0.1,
    transparent: true,
    opacity: 0.5,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  private replayTouchedEraPenMat = new THREE.MeshStandardMaterial({
    color: 0x22c55e,
    emissive: 0x16a34a,
    emissiveIntensity: 0.38,
    roughness: 0.38,
    metalness: 0.18,
    transparent: true,
    opacity: 0.44,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  private replayTouchedEraTandemFragMat = new THREE.MeshStandardMaterial({
    color: 0xf59e0b,
    emissive: 0xd97706,
    emissiveIntensity: 0.42,
    roughness: 0.4,
    metalness: 0.16,
    transparent: true,
    opacity: 0.46,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  private hoveredMesh: THREE.Mesh | null = null;
  private hoveredPrevEmissiveHex = 0x000000;
  private hoveredPrevEmissiveIntensity = 0;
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
    this.destroyedOutlineOverlayQuad = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      this.destroyedOutlineOverlayMat,
    );
    this.destroyedOutlineOverlayQuad.frustumCulled = false;
    this.destroyedOutlineOverlayScene.add(this.destroyedOutlineOverlayQuad);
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

    // 车库灯光（含底部柔和补光以便车底清晰可见；启用全部图层确保 X-Ray Pass 2 完整受光产生立体阴影）
    const hemi = new THREE.HemisphereLight(0xe0ecff, 0x475569, 1.08);
    hemi.layers.enableAll();
    this.scene.add(hemi);

    const sunLight = new THREE.DirectionalLight(0xfff4e0, 1.85);
    sunLight.position.set(10, 15, 9);
    sunLight.layers.enableAll();
    this.scene.add(sunLight);

    const fillLight = new THREE.DirectionalLight(0x8ecae6, 0.72);
    fillLight.position.set(-10, 6, -8);
    fillLight.layers.enableAll();
    this.scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xfbbf24, 0.42);
    rimLight.position.set(-4, 5, 11);
    rimLight.layers.enableAll();
    this.scene.add(rimLight);

    const underLight = new THREE.DirectionalLight(0x94a3b8, 0.48);
    underLight.position.set(2, -10, 3);
    underLight.layers.enableAll();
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
    this.floorMesh.layers.set(LAYER_BASE);
    this.scene.add(this.floorMesh);

    this.gridHelper = new THREE.GridHelper(28, 28, 0x334155, 0x202937);
    this.gridHelper.position.y = -0.008;
    this.gridHelper.layers.set(LAYER_BASE);
    this.scene.add(this.gridHelper);

    this.layer0Test.set(LAYER_BASE);
    this.replayTouchedArmorPenMat.userData.baseOpacity = 0.24;
    this.replayTouchedArmorStopMat.userData.baseOpacity = 0.38;
    this.replayTouchedArmorFragMat.userData.baseOpacity = 0.24;
    this.replayTouchedSpallLinerMat.userData.baseOpacity = 0.5;
    this.replayTouchedEraPenMat.userData.baseOpacity = 0.44;
    this.replayTouchedEraTandemFragMat.userData.baseOpacity = 0.46;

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
    this.setObjectLayerRecursive(this.hoverMarkerGroup, LAYER_FX);

    this.renderer.domElement.dataset.xrayTopLayer = '0';
    this.renderer.domElement.dataset.replayXrayBlend = '0.00';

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
    this.syncProtectionMapCanvasSize(w, h);
    if (this.protectionMapEnabled) {
      this.clearProtectionMapCanvas();
      this.scheduleProtectionMapRefresh(120);
    }
  };

  private setObjectLayerRecursive(obj: THREE.Object3D, layer: number) {
    obj.traverse((child) => {
      child.layers.set(layer);
    });
  }

  /**
   * ballistics.ts 内部 new THREE.Raycaster() 默认仅检测 LAYER_BASE(0)，
   * 在 X-Ray/回放分层置顶期间临时为 collisionEntries 启用 layer 0 供射线检测，结束后恢复。
   */
  private withCollisionRaycastingLayer0<T>(fn: () => T): T {
    const changed: THREE.Mesh[] = [];
    for (const { mesh } of this.collisionEntries) {
      if (!mesh.layers.test(this.layer0Test)) {
        mesh.layers.enable(LAYER_BASE);
        changed.push(mesh);
      }
    }
    try {
      return fn();
    } finally {
      for (const mesh of changed) {
        mesh.layers.disable(LAYER_BASE);
      }
    }
  }

  private getRayFromClientPos(clientX: number, clientY: number): { origin: THREE.Vector3; dir: THREE.Vector3 } {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    const rc = new THREE.Raycaster();
    rc.layers.enableAll();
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
      rc.layers.enableAll();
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
    rc.layers.enableAll();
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
    // 严格模式隔离：仅防护分析模式允许左键发射炮弹
    if (this.viewMode !== 'analysis') return;
    if (!this.dmData || !this.ballistics || !this.currentShell) return;
    const ray = this.getShotRayFromEvent(ev.clientX, ev.clientY);
    if (!ray) return;
    const res = this.withCollisionRaycastingLayer0(() =>
      simulateShot(
        ray.origin,
        ray.dir,
        this.getActiveEntries(),
        this.dmData!,
        this.currentShell!,
        this.distanceM,
        this.ballistics!,
        false,
        this.buildSimulationOptions(),
      ),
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
    this.callbacks.onInspectHover?.(null);
  };

  private getCategoryLabelZh(meta: DmNodeMeta): string {
    const filterKey = this.classifyXrayFilterKey(meta.name, meta);
    const found = XRAY_FILTER_ITEMS.find((i) => i.key === filterKey);
    if (meta.category === 'armor' && !meta.isEra && !meta.isSpallLiner && !meta.name.includes('firewall_armor')) {
      return '车体/炮塔装甲';
    }
    if (meta.category === 'external' && !meta.isEra) {
      return '外部附加装甲/裙板';
    }
    if (meta.isEra) return '爆炸反应装甲 (ERA)';
    if (meta.isSpallLiner || meta.category === 'spall_liner') return '防崩落衬层';
    return found?.labelZh ?? '装甲部件';
  }

  private buildInspectDetails(meta: DmNodeMeta, mode: 'visual' | 'armor' | 'xray'): string[] {
    const details: string[] = [];
    const nl = meta.name.toLowerCase();

    if (meta.isEra) {
      const keQ = meta.genericArmorQuality ?? 1;
      const ceQ = meta.cumulativeArmorQuality ?? 1;
      const keCap = meta.genericEffectiveThicknessMax ? `，上限 ${Math.round(meta.genericEffectiveThicknessMax)}mm` : '';
      const ceCap = meta.cumulativeEffectiveThicknessMax ? `，上限 ${Math.round(meta.cumulativeEffectiveThicknessMax)}mm` : '';
      details.push(`动能算法：${Math.round(meta.thicknessMm)}mm × ${keQ} × 倾角倍率${keCap}`);
      details.push(`破甲算法：${Math.round(meta.thicknessMm)}mm × ${ceQ} × 倾角倍率${ceCap}`);
      const ke = meta.kineticProtectionEquivalent ?? 0;
      const ce = meta.cumulativeProtectionEquivalent ?? 0;
      const refParts: string[] = [];
      if (ke > 0) refParts.push(`KE ${Math.round(ke)}mm`);
      if (ce > 0) refParts.push(`CE ${Math.round(ce)}mm`);
      if (refParts.length > 0) {
        details.push(
          keQ < 0.5
            ? `外层软包（以破甲/防破片为主），标称参考 ${refParts.join(' / ')}`
            : `原厂标称参考：${refParts.join(' / ')}`,
        );
      }
      if (this.isEraConsumedByName(meta.name)) {
        details.push('当前状态：已击穿消耗（防护已失效）');
      }
    }

    if (meta.isSpallLiner || meta.category === 'spall_liner') {
      details.push('防崩落衬层：可拦截并显著衰减击穿装甲后产生的二次破片');
    }

    if (nl.startsWith('firewall_armor')) {
      details.push('防爆隔舱隔板：保持完整时可阻隔弹药泄压起火与火焰灌入战斗室');
    }

    if (meta.category === 'crew') {
      details.push('车组成员：全车存活乘员少于 2 人时载具丧失战斗力');
    } else if (meta.category === 'ammo') {
      const slot = this.dmData?.ammoConfig?.slots.find(
        (s) => s.nodeName === meta.name || s.chargeNodeName === meta.name,
      );
      if (slot) {
        const stageTag = slot.firstStage ? '待发弹药架' : `第 ${slot.stageIndex + 1} 级弹药架`;
        const capTag = slot.capacity > 0 ? ` · 容量 ${slot.capacity} 发` : '';
        details.push(`${stageTag}${capTag}`);
        if (slot.fatalExplosion === false) {
          details.push('防护弹药隔舱：配防爆泄压板，隔板完整时殉爆不致车组全灭');
        } else {
          details.push('非隔舱弹药：被击毁时存在致命弹药殉爆风险');
        }
      } else {
        details.push('车内弹药存储模块，受击可能触发起火或殉爆');
      }
    } else if (meta.category === 'fuel') {
      const spaceDesc = meta.isExternalFuel
        ? meta.fuelInHullInterior === false
          ? '外部油箱'
          : '车体油箱（外部燃料组）'
        : '内部油箱';
      const preset = meta.fireParamsPreset ? ` · 预设 ${meta.fireParamsPreset}` : '';
      const fpHp = meta.fireProtectionHp != null ? ` · 防火阈值 ${meta.fireProtectionHp} HP` : '';
      details.push(`${spaceDesc}${preset}${fpHp}`);
      const armorPow = (meta.hp * (this.ballistics?.fuelExplosionParams?.armorPowerK ?? 0.015)).toFixed(1);
      details.push(`爆燃穿透力约 ${armorPow}mm，隔板厚度高于此值可有效隔绝爆炸`);
    } else if (meta.category === 'engine' || nl.includes('transmission') || nl.includes('radiator')) {
      details.push('动力传动系统：受损影响机动，受高能穿甲或破片打击可能起火');
    } else if (nl.startsWith('autoloader')) {
      details.push('自动装弹机：受损将中断或延缓主炮装填');
    } else if (meta.category === 'gun') {
      details.push(nl.includes('breech') ? '主炮炮闩：受损可能导致无法开火或炸膛' : '武器火炮系统');
    } else if (nl.startsWith('drive_turret') || nl.includes('hydraulics')) {
      details.push('瞄准驱动机构：受损影响炮塔水平回转或火炮俯仰');
    } else if (nl.startsWith('optic_') || nl.includes('sight') || nl.includes('radar')) {
      details.push('观瞄与火控传感器');
    } else if (mode !== 'xray' && meta.createSecondaryShatters === false) {
      details.push('穿透时不产生二次破片');
    }

    if (mode === 'xray' && meta.restrainDamage > 0 && meta.category !== 'crew') {
      details.push(`破片衰减系数：${Math.round(meta.restrainDamage * 100)}%`);
    }

    return details;
  }

  private evaluateInspectHover(
    clientX: number,
    clientY: number,
  ): { info: InspectHoverInfo; hitMesh: THREE.Mesh | null } | null {
    if (!this.dmData) return null;
    const camRay = this.getRayFromClientPos(clientX, clientY);
    const mode = this.viewMode;
    if (mode === 'analysis') return null;

    if (mode === 'xray') {
      const targets: THREE.Mesh[] = [];
      for (const m of this.xrayMeshes) {
        if (m.visible && !m.userData.isDestroyedOutline) {
          targets.push(m);
        }
      }
      for (const { mesh, meta } of this.collisionEntries) {
        if (mesh.visible && meta.category !== 'helper') {
          targets.push(mesh);
        }
      }
      if (targets.length === 0) return null;

      const rc = new THREE.Raycaster(camRay.origin, camRay.dir, 0.002, 120);
      rc.layers.enableAll();
      const hits = rc.intersectObjects(targets, false);
      if (hits.length === 0) return null;

      const hit = hits[0];
      const hitMesh = hit.object as THREE.Mesh;
      let meta = hitMesh.userData.dmMeta as DmNodeMeta | undefined;
      if (!meta) {
        const base = this.getBaseName(hitMesh.name);
        meta =
          this.dmData.nodes[`${base}_dm`] ??
          this.dmData.nodes[base] ??
          Object.values(this.dmData.nodes).find((n) => this.getBaseName(n.name) === base);
      }
      if (!meta) return null;

      const worldNormal = new THREE.Vector3(0, 1, 0);
      if (hit.face) {
        worldNormal.copy(hit.face.normal).transformDirection(hitMesh.matrixWorld).normalize();
        if (worldNormal.dot(camRay.dir) > 0) worldNormal.negate();
      }
      const cosA = THREE.MathUtils.clamp(Math.abs(worldNormal.dot(camRay.dir)), 0.05, 1);
      const impactAngleDeg = Math.round(THREE.MathUtils.radToDeg(Math.acos(cosA)));
      const losThicknessMm = Math.round(meta.thicknessMm / Math.max(0.1, cosA));
      const quality = meta.genericArmorQuality || meta.armorQuality || 1.0;
      const effectiveRhaMm = Math.round(losThicknessMm * quality);
      const displayHp =
        meta.category === 'crew'
          ? computeCrewMaxHp(meta.hp, this.crewVitality)
          : Math.round(meta.hp);

      return {
        hitMesh,
        info: {
          mode: 'xray',
          screenX: clientX,
          screenY: clientY,
          worldPoint: [hit.point.x, hit.point.y, hit.point.z],
          worldNormal: [worldNormal.x, worldNormal.y, worldNormal.z],
          node: meta,
          categoryLabelZh: this.getCategoryLabelZh(meta),
          impactAngleDeg,
          isVolumetric: isVolumetricComposite(meta) || meta.variableThickness,
          chordMm: 0,
          losThicknessMm,
          effectiveRhaMm,
          displayHp,
          details: this.buildInspectDetails(meta, 'xray'),
        },
      };
    }

    // visual / armor 模式：基于装甲碰撞网格检视（保留外部裙板隐藏设置）
    const armorEntries = this.collisionEntries.filter((e) => {
      const m = e.meta;
      if (m.category === 'helper') return false;
      const isArmorLike =
        m.category === 'armor' ||
        m.category === 'composite' ||
        m.category === 'spall_liner' ||
        m.category === 'external' ||
        m.category === 'gun';
      if (!isArmorLike) return false;
      if (this.hideExternalArmor && (m.hidableInViewer || m.category === 'external')) return false;
      return true;
    });
    if (armorEntries.length === 0) return null;

    const intervals = this.withCollisionRaycastingLayer0(() =>
      traceSolidIntervals(camRay.origin, camRay.dir, armorEntries, 80, true),
    );
    if (intervals.length === 0) return null;
    const first = intervals[0];
    const meta = first.meta;
    const cosA = THREE.MathUtils.clamp(Math.abs(first.entryNormal.dot(camRay.dir)), 0.05, 1);
    const impactAngleDeg = Math.round(THREE.MathUtils.radToDeg(Math.acos(cosA)));
    const isVol = isVolumetricComposite(meta) || meta.variableThickness;
    const chordMm = Math.round(first.chordMm);
    const losThicknessMm = isVol && chordMm > 0
      ? chordMm
      : Math.round(meta.thicknessMm / Math.max(0.08, cosA));
    const quality = meta.genericArmorQuality || meta.armorQuality || 1.0;
    let effectiveRhaMm = Math.round(losThicknessMm * quality);
    if (meta.effectiveMaxMm && meta.effectiveMaxMm > 0) {
      effectiveRhaMm = Math.min(effectiveRhaMm, Math.round(meta.effectiveMaxMm));
    }

    return {
      hitMesh: this.collisionMeshMap.get(meta.name) ?? null,
      info: {
        mode,
        screenX: clientX,
        screenY: clientY,
        worldPoint: [first.entryPoint.x, first.entryPoint.y, first.entryPoint.z],
        worldNormal: [first.entryNormal.x, first.entryNormal.y, first.entryNormal.z],
        node: meta,
        categoryLabelZh: this.getCategoryLabelZh(meta),
        impactAngleDeg,
        isVolumetric: isVol,
        chordMm,
        losThicknessMm,
        effectiveRhaMm,
        displayHp: Math.round(meta.hp),
        details: this.buildInspectDetails(meta, mode),
      },
    };
  }

  private onPointerMove = (ev: PointerEvent) => {
    // 旋转（右键）或平移（中键）时跳过 Hover 射线检测
    if (ev.buttons & 2 || ev.buttons & 4) return;
    const now = performance.now();
    if (now - this.lastHoverTime < 28) return;
    this.lastHoverTime = now;

    if (!this.dmData) return;

    // 外模 / 装甲透视 / X-Ray 模式：悬停改为展示装甲/配件详情，不再做穿深与预期伤害计算
    if (this.viewMode !== 'analysis') {
      this.callbacks.onHover(null);
      this.lastHoverHitPoint = null;
      this.updateCustomAngleGuide(null);

      const inspected = this.evaluateInspectHover(ev.clientX, ev.clientY);
      if (!inspected) {
        this.impactRing.visible = false;
        this.normalLine.visible = false;
        this.setHoveredMesh(null);
        this.callbacks.onInspectHover?.(null);
        return;
      }

      const { info, hitMesh } = inspected;
      const p = new THREE.Vector3(...info.worldPoint);
      const n = new THREE.Vector3(...info.worldNormal).normalize();
      // 外模、装甲透视、X-Ray 三个模式下不显示炮弹落点小圆环，仅防护分析模式显示
      this.impactRing.visible = false;

      const linePts = [p.clone(), p.clone().addScaledVector(n, 0.3)];
      this.normalLine.geometry.setFromPoints(linePts);
      this.normalLine.visible = this.viewMode === 'armor';

      this.setHoveredMesh(this.viewMode === 'visual' ? null : hitMesh);
      this.callbacks.onInspectHover?.(info);
      return;
    }

    // 防护分析模式
    this.callbacks.onInspectHover?.(null);
    if (!this.ballistics || !this.currentShell) return;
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
    const info = this.withCollisionRaycastingLayer0(() =>
      evaluateHoverPoint(
        ray.origin,
        ray.dir,
        this.getActiveEntries(),
        this.dmData!,
        this.currentShell!,
        this.distanceM,
        this.ballistics!,
        ev.clientX,
        ev.clientY,
        this.buildSimulationOptions(),
      ),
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
      overpressure: 0x22c55e,
    };
    mat.color.setHex(colorMap[info.prediction]);
    this.impactRing.visible = true;

    const linePts = [p.clone(), p.clone().addScaledVector(n, 0.3)];
    this.normalLine.geometry.setFromPoints(linePts);
    this.normalLine.visible = false;

    this.lastHoverHitPoint = ray.hitPoint ? ray.hitPoint.clone() : p.clone();
    this.updateCustomAngleGuide(this.lastHoverHitPoint);

    this.setHoveredMesh(this.collisionMeshMap.get(info.primaryNode.name) ?? null);
    this.callbacks.onHover(info);
  };

  private setHoveredMesh(mesh: THREE.Mesh | null) {
    if (this.hoveredMesh === mesh) return;
    if (this.hoveredMesh) {
      const m = this.hoveredMesh.material as THREE.MeshStandardMaterial;
      if (m && m.emissive && !this.isSharedMaterial(m)) {
        m.emissive.setHex(this.hoveredPrevEmissiveHex);
        m.emissiveIntensity = this.hoveredPrevEmissiveIntensity;
      }
    }
    this.hoveredMesh = mesh;
    if (this.hoveredMesh && (this.viewMode === 'armor' || this.viewMode === 'xray')) {
      const m = this.hoveredMesh.material as THREE.MeshStandardMaterial;
      if (m && m.emissive && !this.isSharedMaterial(m)) {
        this.hoveredPrevEmissiveHex = m.emissive.getHex();
        this.hoveredPrevEmissiveIntensity = m.emissiveIntensity ?? 1;
        m.emissive.setHex(this.viewMode === 'armor' ? 0x4b3b0a : 0x3b82f6);
        m.emissiveIntensity = this.viewMode === 'armor' ? 0.9 : 0.65;
      }
    }
  }

  private isSharedMaterial(mat: THREE.Material): boolean {
    if (
      mat === this.ghostHullMat ||
      mat === this.destroyedSolidBlackMat ||
      mat === this.destroyedOccluderMat ||
      mat === this.destroyedOutlineOverlayMat ||
      mat === this.consumedEraMat ||
      mat === this.damagedMat ||
      mat === this.criticalOrangeMat ||
      mat === this.criticalRedMat ||
      mat === this.replayTouchedArmorPenMat ||
      mat === this.replayTouchedArmorStopMat ||
      mat === this.replayTouchedArmorFragMat ||
      mat === this.replayTouchedSpallLinerMat ||
      mat === this.replayTouchedEraPenMat ||
      mat === this.replayTouchedEraTandemFragMat
    ) {
      return true;
    }
    for (const m of this.replayBlendMatCache.values()) {
      if (m === mat) return true;
    }
    for (const m of this.replayBlendEraMatCache.values()) {
      if (m === mat) return true;
    }
    return false;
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
    this.setHoveredMesh(null);
    this.impactRing.visible = false;
    this.normalLine.visible = false;
    this.lastHoverHitPoint = null;
    this.updateCustomAngleGuide(null);
    this.callbacks.onHover(null);
    this.callbacks.onInspectHover?.(null);

    if (mode !== 'analysis') {
      if (this.showingHitReplay || this.activeShot) {
        this.disposeFxGroup();
        this.activeShot = null;
        this.showingHitReplay = false;
        this.replayXrayBlend = 0;
        this.animElapsedSec = 0;
        this.appliedDamageKeys.clear();
        this.appliedDamageReports.clear();
        this.resetXrayModuleColors();
        this.callbacks.onShotCleared?.();
      } else {
        this.showingHitReplay = false;
        this.replayXrayBlend = 0;
      }
    }
    this.applyVisibilityAndMaterials();
    this.syncProtectionMapOverlayVisibility();
    if (
      mode === 'analysis' &&
      this.protectionMapEnabled &&
      !this.showingHitReplay &&
      (wasReplay || this.pmStatus.progress < 1)
    ) {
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
    const shouldShow =
      this.viewMode === 'analysis' && this.protectionMapEnabled && !this.showingHitReplay;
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
    this.fuelExplosionFx = null;
  }

  private clearShotFXInternal(refreshPmIfEnabled: boolean) {
    this.disposeFxGroup();
    this.activeShot = null;
    this.showingHitReplay = false;
    this.replayXrayBlend = 0;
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
   * 精准判断节点是否属于爆炸反应装甲（ERA），覆盖 visual/xray/collision 命名规范与元数据标记
   */
  private isEraNodeName(nodeName: string, meta?: DmNodeMeta): boolean {
    if (meta?.isEra) return true;
    const nl = nodeName.toLowerCase();
    return (
      nl.startsWith('ex_era_') ||
      nl.startsWith('era_') ||
      nl.includes('_era_') ||
      /(^|_)era\d/.test(nl)
    );
  }

  private disposeReplayBlendMaterials() {
    for (const mat of this.replayBlendMatCache.values()) {
      mat.dispose();
    }
    this.replayBlendMatCache.clear();
    for (const mat of this.replayBlendEraMatCache.values()) {
      mat.dispose();
    }
    this.replayBlendEraMatCache.clear();
  }

  private getOrCreateReplayBlendMat(
    srcMat: THREE.MeshStandardMaterial,
    isEraVisual: boolean,
  ): THREE.MeshStandardMaterial {
    const cache = isEraVisual ? this.replayBlendEraMatCache : this.replayBlendMatCache;
    let mat = cache.get(srcMat);
    if (!mat) {
      mat = srcMat.clone();
      mat.userData.origColor = srcMat.color.clone();
      mat.userData.origEmissiveIntensity = srcMat.emissiveIntensity ?? 0;
      mat.transparent = true;
      mat.depthWrite = false;
      cache.set(srcMat, mat);
    }
    return mat;
  }

  private restoreXrayOpacityDefaults() {
    for (const m of this.xrayMeshes) {
      const defMat = m.userData.defaultMat as THREE.MeshStandardMaterial | undefined;
      if (defMat) {
        defMat.transparent = Boolean(defMat.userData.origTransparent ?? false);
        defMat.opacity = (defMat.userData.origOpacity as number | undefined) ?? 0.98;
        defMat.depthWrite = Boolean(defMat.userData.origDepthWrite ?? !defMat.transparent);
      }
    }
    for (const { mesh } of this.collisionEntries) {
      const fbMat = mesh.userData.xrayFallbackMat as THREE.MeshStandardMaterial | undefined;
      if (fbMat) {
        fbMat.transparent = Boolean(fbMat.userData.origTransparent ?? false);
        fbMat.opacity = (fbMat.userData.origOpacity as number | undefined) ?? 0.98;
        fbMat.depthWrite = Boolean(fbMat.userData.origDepthWrite ?? !fbMat.transparent);
      }
    }
    for (const dmgMat of [this.damagedMat, this.criticalOrangeMat, this.criticalRedMat]) {
      dmgMat.transparent = false;
      dmgMat.opacity = 1.0;
      dmgMat.depthWrite = true;
    }
    this.destroyedSolidBlackMat.uniforms.uOpacity.value = 1.0;
    this.destroyedSolidBlackMat.transparent = false;
    this.destroyedSolidBlackMat.depthWrite = true;
    this.destroyedOutlineOverlayMat.uniforms.uOpacity.value = 1.0;

    for (const hlMat of [
      this.replayTouchedArmorPenMat,
      this.replayTouchedArmorStopMat,
      this.replayTouchedArmorFragMat,
      this.replayTouchedSpallLinerMat,
      this.replayTouchedEraPenMat,
      this.replayTouchedEraTandemFragMat,
    ]) {
      hlMat.opacity = (hlMat.userData.baseOpacity as number | undefined) ?? hlMat.opacity;
    }
  }

  /**
   * 同步更新回放外模 -> X-Ray 过渡材质透明度与颜色（仅在 0 < blend < 1 时执行连续插值，稳定态还原默认材质属性）
   */
  private updateReplayBlendMaterials(blend: number) {
    const isReplayMode =
      this.viewMode === 'analysis' && this.showingHitReplay && this.activeShot !== null;

    if (!isReplayMode || blend <= 0 || blend >= 1) {
      this.restoreXrayOpacityDefaults();
      return;
    }

    // 外模主车体：opacity 1.0 -> 0.13，颜色平滑向幽灵车体靠拢
    for (const mat of this.replayBlendMatCache.values()) {
      const origColor = (mat.userData.origColor as THREE.Color | undefined) ?? this.ghostBlendTargetColor;
      const origEmissive = (mat.userData.origEmissiveIntensity as number | undefined) ?? 0;
      mat.transparent = true;
      mat.depthWrite = false;
      mat.opacity = THREE.MathUtils.lerp(1.0, 0.13, blend);
      mat.color.copy(origColor).lerp(this.ghostBlendTargetColor, blend * 0.85);
      mat.emissiveIntensity = origEmissive * (1 - blend);
    }

    // 独立 ERA 视觉块：加速淡出至 0，过渡完成后完全隐藏，不残留实体块或杂乱描线
    const eraT = Math.min(1, blend * 1.25);
    for (const mat of this.replayBlendEraMatCache.values()) {
      const origColor = (mat.userData.origColor as THREE.Color | undefined) ?? this.ghostBlendTargetColor;
      const origEmissive = (mat.userData.origEmissiveIntensity as number | undefined) ?? 0;
      mat.transparent = true;
      mat.depthWrite = false;
      mat.opacity = THREE.MathUtils.lerp(1.0, 0.0, eraT);
      mat.color.copy(origColor).lerp(this.ghostBlendTargetColor, eraT * 0.85);
      mat.emissiveIntensity = origEmissive * (1 - eraT);
    }

    if (blend > 0.08) {
      const u = THREE.MathUtils.clamp((blend - 0.08) / 0.92, 0, 1);
      const innerAlpha = u * u * (3 - 2 * u);

      for (const m of this.xrayMeshes) {
        if (!m.visible || m.userData.isDestroyedOutline) continue;
        const defMat = m.userData.defaultMat as THREE.MeshStandardMaterial | undefined;
        if (defMat) {
          const origOpacity = (defMat.userData.origOpacity as number | undefined) ?? 0.98;
          const origDepthWrite = Boolean(defMat.userData.origDepthWrite ?? true);
          defMat.transparent = true;
          defMat.opacity = origOpacity * innerAlpha;
          defMat.depthWrite = origDepthWrite;
        }
      }
      for (const { mesh } of this.collisionEntries) {
        if (!mesh.visible) continue;
        const fbMat = mesh.userData.xrayFallbackMat as THREE.MeshStandardMaterial | undefined;
        if (fbMat) {
          const origOpacity = (fbMat.userData.origOpacity as number | undefined) ?? 0.98;
          const origDepthWrite = Boolean(fbMat.userData.origDepthWrite ?? true);
          fbMat.transparent = true;
          fbMat.opacity = origOpacity * innerAlpha;
          fbMat.depthWrite = origDepthWrite;
        }
      }
      for (const dmgMat of [this.damagedMat, this.criticalOrangeMat, this.criticalRedMat]) {
        dmgMat.transparent = true;
        dmgMat.opacity = innerAlpha;
        dmgMat.depthWrite = true;
      }
      this.destroyedSolidBlackMat.uniforms.uOpacity.value = innerAlpha;
      this.destroyedSolidBlackMat.transparent = true;
      this.destroyedSolidBlackMat.depthWrite = true;
      this.destroyedOutlineOverlayMat.uniforms.uOpacity.value = innerAlpha;

      for (const hlMat of [
        this.replayTouchedArmorPenMat,
        this.replayTouchedArmorStopMat,
        this.replayTouchedArmorFragMat,
        this.replayTouchedSpallLinerMat,
        this.replayTouchedEraPenMat,
        this.replayTouchedEraTandemFragMat,
      ]) {
        const baseOp = (hlMat.userData.baseOpacity as number | undefined) ?? 0.35;
        hlMat.opacity = baseOp * innerAlpha;
      }
    } else {
      this.restoreXrayOpacityDefaults();
    }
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
      nl.startsWith('ex_composite_armor') ||
      nl.startsWith('ex_skirt_composite_armor') ||
      nl.startsWith('firewall_armor') ||
      nl.startsWith('armoured_partition') ||
      nl.startsWith('ex_era_') ||
      this.isEraNodeName(nodeName, meta) ||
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
      nl.startsWith('ex_composite_armor') ||
      nl.startsWith('ex_skirt_composite_armor') ||
      nl.startsWith('armoured_partition') ||
      nl.startsWith('ex_era_') ||
      this.isEraNodeName(meta.name, meta) ||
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
   * 登记/移除完全损毁节点，交由离屏 ID 掩码 + 屏幕空间轮廓着色器统一绘制锐利连续纯红描边
   */
  private attachDestroyedOutline(hostMesh: THREE.Mesh, nodeName: string) {
    this.activeDestroyedHosts.set(hostMesh, nodeName);
    this.renderer.domElement.dataset.activeDestroyedCount = String(this.activeDestroyedHosts.size);
  }

  private detachDestroyedOutline(hostMesh: THREE.Mesh) {
    this.activeDestroyedHosts.delete(hostMesh);
    this.renderer.domElement.dataset.activeDestroyedCount = String(this.activeDestroyedHosts.size);
  }

  private clearDestroyedOutlines() {
    this.activeDestroyedHosts.clear();
    this.renderer.domElement.dataset.activeDestroyedCount = '0';
  }

  private getOrCreateDestroyedIdMat(id: number): THREE.ShaderMaterial {
    let mat = this.destroyedIdMatCache.get(id);
    if (!mat) {
      mat = createDestroyedIdMaterial(id);
      this.destroyedIdMatCache.set(id, mat);
    }
    return mat;
  }

  private ensureDestroyedMaskTarget(): THREE.WebGLRenderTarget {
    const dbSize = new THREE.Vector2();
    this.renderer.getDrawingBufferSize(dbSize);
    const w = Math.max(1, Math.floor(dbSize.x));
    const h = Math.max(1, Math.floor(dbSize.y));
    if (!this.destroyedMaskRT || this.destroyedMaskRT.width !== w || this.destroyedMaskRT.height !== h) {
      this.destroyedMaskRT?.dispose();
      this.destroyedMaskRT = new THREE.WebGLRenderTarget(w, h, {
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: true,
        stencilBuffer: false,
        type: THREE.UnsignedByteType,
      });
    }
    this.destroyedOutlineOverlayMat.uniforms.uTexelSize.value.set(1 / w, 1 / h);
    this.destroyedOutlineOverlayMat.uniforms.uOutlinePx.value = THREE.MathUtils.clamp(
      2.2 * this.renderer.getPixelRatio(),
      2.0,
      4.4,
    );
    return this.destroyedMaskRT;
  }

  /**
   * 渲染离屏损毁节点 silhouette ID 掩码并向主帧缓冲叠加连续锐利纯红描边
   * - Intact 实心内构先写入深度，防止未可见的内部零件在实心壳体上糊出红线；
   * - Destroyed 节点使用 DoubleSide 唯一 nodeName ID，彻底免疫翻转法线、硬边撕裂与同成员多子网格接缝。
   */
  private renderDestroyedOutlinePass() {
    if (this.activeDestroyedHosts.size === 0) return;
    if (this.destroyedOutlineOverlayMat.uniforms.uOpacity.value <= 0.01) return;

    const visibleDestroyed: [THREE.Mesh, number][] = [];
    const nodeIdMap = new Map<string, number>();
    let nextId = 1;
    for (const [host, nodeName] of this.activeDestroyedHosts.entries()) {
      if (!host.visible || !host.layers.isEnabled(LAYER_XRAY_TOP)) continue;
      let id = nodeIdMap.get(nodeName);
      if (!id) {
        id = nextId++;
        nodeIdMap.set(nodeName, id);
      }
      visibleDestroyed.push([host, id]);
    }
    if (visibleDestroyed.length === 0) return;

    const rt = this.ensureDestroyedMaskTarget();
    const destroyedSet = new Set(visibleDestroyed.map(([m]) => m));

    const savedClearColor = new THREE.Color();
    this.renderer.getClearColor(savedClearColor);
    const savedClearAlpha = this.renderer.getClearAlpha();
    const savedBg = this.scene.background;
    const savedFog = this.scene.fog;
    const savedOverride = this.scene.overrideMaterial;
    const savedVis: [THREE.Object3D, boolean][] = [];
    const savedMats: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];

    try {
      this.scene.background = null;
      this.scene.fog = null;

      // 收集本帧处于 LAYER_XRAY_TOP 且非损毁的网格（回放半透明高亮装甲与半透明观瞄不参与遮挡）
      const intactOccludeMeshes: THREE.Mesh[] = [];
      const nonOccludeHideMeshes: THREE.Mesh[] = [];
      const inspectMesh = (m: THREE.Mesh) => {
        if (!m.visible || !m.layers.isEnabled(LAYER_XRAY_TOP)) return;
        if (destroyedSet.has(m)) return;
        const origOpacity =
          (m.userData.defaultMat as THREE.MeshStandardMaterial | undefined)?.userData?.origOpacity ??
          (m.userData.xrayFallbackMat as THREE.MeshStandardMaterial | undefined)?.userData?.origOpacity ??
          1.0;
        if (m.renderOrder >= 18 || origOpacity < 0.85) {
          nonOccludeHideMeshes.push(m);
        } else {
          intactOccludeMeshes.push(m);
        }
      };
      for (const m of this.xrayMeshes) inspectMesh(m);
      for (const { mesh } of this.collisionEntries) inspectMesh(mesh);

      for (const m of nonOccludeHideMeshes) {
        savedVis.push([m, m.visible]);
        m.visible = false;
      }

      // 绑定离屏 RT 并清零（ID=0 表示空白背景）
      this.renderer.setRenderTarget(rt);
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.clear(true, true, false);
      this.camera.layers.set(LAYER_XRAY_TOP);

      // Sub-pass A：先隐藏损毁网格，让完好实心内构写入 Z-Buffer 遮挡深度
      for (const [m] of visibleDestroyed) {
        savedVis.push([m, m.visible]);
        m.visible = false;
      }
      if (intactOccludeMeshes.length > 0) {
        this.scene.overrideMaterial = this.destroyedOccluderMat;
        this.renderer.render(this.scene, this.camera);
        this.scene.overrideMaterial = null;
      }

      // Sub-pass B：隐藏完好内构，仅以唯一 nodeName ID 双面绘制损毁网格
      for (const m of intactOccludeMeshes) {
        savedVis.push([m, m.visible]);
        m.visible = false;
      }
      for (const [m, id] of visibleDestroyed) {
        m.visible = true;
        savedMats.push([m, m.material]);
        m.material = this.getOrCreateDestroyedIdMat(id);
      }
      this.renderer.render(this.scene, this.camera);
    } finally {
      for (const [m, mat] of savedMats) {
        m.material = mat;
      }
      for (const [obj, vis] of savedVis) {
        obj.visible = vis;
      }
      this.scene.overrideMaterial = savedOverride;
      this.scene.background = savedBg;
      this.scene.fog = savedFog;
      this.renderer.setClearColor(savedClearColor, savedClearAlpha);
      this.renderer.setRenderTarget(null);
    }

    // Sub-pass C：将屏幕空间锐利红描边叠画至主帧缓冲（Pass 3 FX 特效之前）
    this.destroyedOutlineOverlayMat.uniforms.uMask.value = rt.texture;
    this.renderer.render(this.destroyedOutlineOverlayScene, this.destroyedOutlineOverlayCam);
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
    // 1. 高精度 X-Ray 模型上色 + 完全损毁时登记离屏 silhouette 纯红轮廓描边
    const xrayMeshes = this.xrayMeshByBaseName.get(base);
    if (xrayMeshes && xrayMeshes.length > 0) {
      for (const xm of xrayMeshes) {
        xm.material = targetMat;
        if (isDestroyed) {
          this.attachDestroyedOutline(xm, rep.node.name);
        } else {
          this.detachDestroyedOutline(xm);
        }
      }
    } else {
      for (const [xbase, list] of this.xrayMeshByBaseName.entries()) {
        // 避免 driver_dm 误匹配 driver_controls_xray
        const isValidPrefixMatch =
          xbase === base ||
          (xbase.startsWith(base + '_') && !(base.startsWith('driver') && xbase.startsWith('driver_controls'))) ||
          (base.startsWith(xbase + '_') && !(xbase.startsWith('driver') && base.startsWith('driver_controls')));
        if (isValidPrefixMatch) {
          for (const xm of list) {
            xm.material = targetMat;
            if (isDestroyed) {
              this.attachDestroyedOutline(xm, rep.node.name);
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
      const isReplayMode =
        this.viewMode === 'analysis' && this.showingHitReplay && this.activeShot !== null;
      const canShowXray =
        this.viewMode === 'xray' || (isReplayMode && this.replayXrayBlend > 0.08);
      colMesh.visible = canShowXray && filterVisible && !ammoEmpty;
      if (colMesh.visible) {
        this.setObjectLayerRecursive(colMesh, LAYER_XRAY_TOP);
      }
      if (isDestroyed) {
        this.attachDestroyedOutline(colMesh, rep.node.name);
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
    this.disposeReplayBlendMaterials();
    const sharedMats = new Set<THREE.Material>([
      this.ghostHullMat,
      this.destroyedSolidBlackMat,
      this.destroyedOccluderMat,
      this.destroyedOutlineOverlayMat,
      this.consumedEraMat,
      this.damagedMat,
      this.criticalOrangeMat,
      this.criticalRedMat,
      this.replayTouchedArmorPenMat,
      this.replayTouchedArmorStopMat,
      this.replayTouchedArmorFragMat,
      this.replayTouchedSpallLinerMat,
      this.replayTouchedEraPenMat,
      this.replayTouchedEraTandemFragMat,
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
      const baseVisKey = this.getBaseName(m.name);
      const visMeta = dm.nodes[`${baseVisKey}_dm`] ?? dm.nodes[baseVisKey];
      m.userData.isEraVisual = this.isEraNodeName(m.name, visMeta);
      m.material = visMat;
      this.setObjectLayerRecursive(m, LAYER_BASE);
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
      const nl = m.name.toLowerCase();
      m.userData.xrayFilterKey = filterKey;
      m.userData.isEraOrArmorXray =
        filterKey === 'armor_modules' ||
        filterKey === 'spall_liner' ||
        this.isEraNodeName(m.name, matchingMeta) ||
        matchingMeta?.category === 'armor' ||
        matchingMeta?.category === 'composite' ||
        matchingMeta?.category === 'spall_liner' ||
        matchingMeta?.isSpallLiner === true ||
        nl.startsWith('composite_armor') ||
        nl.startsWith('ex_composite_armor') ||
        nl.startsWith('spall_liner') ||
        nl.startsWith('nbc_liner');

      const defMat = createOfficialXrayMaterial(m.name, matchingMeta);
      m.userData.defaultMat = defMat;
      m.material = defMat;
      this.setObjectLayerRecursive(m, LAYER_BASE);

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
    const isReplayMode = mode === 'analysis' && this.showingHitReplay && this.activeShot !== null;
    const blend = isReplayMode ? this.replayXrayBlend : 0;
    const showReplayXray = isReplayMode && blend > 0.08;
    const isHitXray = mode === 'xray' || showReplayXray;
    this.useXrayTopLayer = isHitXray;

    // 收集命中回放中本次炮弹（含破片与串联前级）实际接触到的装甲板、复合甲、爆反与防崩落内衬节点集合
    const touchedArmorNames = new Set<string>();
    const layerPenMap = new Map<string, boolean>();
    const eraTandemMap = new Map<string, boolean>();
    if (isReplayMode && this.activeShot) {
      for (const name of this.activeShot.touchedArmorNodes ?? []) {
        touchedArmorNames.add(name);
      }
      for (const l of this.activeShot.layersHit) {
        const nl = l.node.name.toLowerCase();
        const isCosmeticExternal =
          nl.startsWith('ex_decor_') || nl.startsWith('track_') || nl.startsWith('wheel_');
        if (!isCosmeticExternal) {
          touchedArmorNames.add(l.node.name);
        }
        const prev = layerPenMap.get(l.node.name);
        // 若同一节点有多次命中记录，任一次未击穿则按阻挡高亮，否则按击穿高亮
        layerPenMap.set(l.node.name, prev === undefined ? l.penetrated : prev && l.penetrated);
      }
      for (const name of this.activeShot.spallLinerHitNodes ?? []) {
        touchedArmorNames.add(name);
      }
      for (const imp of this.activeShot.eraImpacts ?? []) {
        touchedArmorNames.add(imp.nodeName);
        if (imp.isTandemBypass) {
          eraTandemMap.set(imp.nodeName, true);
        }
      }
    }

    // 外观车体材质与图层切换（全部归入 LAYER_BASE 底层，不遮挡 LAYER_XRAY_TOP 内构）
    if (mode === 'visual' || (mode === 'analysis' && !isReplayMode) || (isReplayMode && blend <= 0)) {
      for (const m of this.visualMeshes) {
        m.visible = true;
        m.material = this.isEraConsumedByName(m.name) ? this.consumedEraMat : m.userData.solidMat;
        this.setObjectLayerRecursive(m, LAYER_BASE);
      }
    } else if (isReplayMode && blend > 0 && blend < 1) {
      // 击穿过渡期：外模平滑淡出并向幽灵色靠拢，独立 ERA 视觉网格加速淡出避免残留实体块
      for (const m of this.visualMeshes) {
        const srcMat = (
          this.isEraConsumedByName(m.name) ? this.consumedEraMat : m.userData.solidMat
        ) as THREE.MeshStandardMaterial;
        m.visible = true;
        m.material = this.getOrCreateReplayBlendMat(srcMat, Boolean(m.userData.isEraVisual));
        this.setObjectLayerRecursive(m, LAYER_BASE);
      }
    } else if (isReplayMode && blend >= 1) {
      // 完全进入回放 X-Ray：主车体切回极淡幽灵轮廓，隐藏独立 ERA 视觉网格（实际接触的 ERA 由 collisionEntries 高亮）
      for (const m of this.visualMeshes) {
        if (m.userData.isEraVisual) {
          m.visible = false;
        } else {
          m.visible = true;
          m.material = this.ghostHullMat;
        }
        this.setObjectLayerRecursive(m, LAYER_BASE);
      }
    } else if (mode === 'xray') {
      for (const m of this.visualMeshes) {
        m.visible = true;
        m.material = this.ghostHullMat;
        this.setObjectLayerRecursive(m, LAYER_BASE);
      }
    } else {
      for (const m of this.visualMeshes) {
        m.visible = false;
        this.setObjectLayerRecursive(m, LAYER_BASE);
      }
    }

    // X-Ray 高精度内构：应用 11 类筛选器 + 空弹药架隐藏规则 + 回放模式隐藏全部装甲/复合甲/内衬/爆反 X-Ray 网格
    for (const m of this.xrayMeshes) {
      if (m.userData.isDestroyedOutline) continue;
      const outline = m.userData.destroyedOutlineMesh as THREE.Mesh | undefined;
      if (!isHitXray) {
        m.visible = false;
        this.setObjectLayerRecursive(m, LAYER_BASE);
        if (outline) {
          outline.visible = false;
          outline.layers.set(LAYER_BASE);
        }
        continue;
      }
      const filterKey = m.userData.xrayFilterKey as XrayFilterKey | undefined;
      // 命中回放模式下：所有装甲模块、复合甲、爆反（ERA）、防崩落内衬 X-Ray 网格强制隐藏，改由 collisionEntries 精确按接触高亮
      if (
        isReplayMode &&
        (m.userData.isEraOrArmorXray ||
          filterKey === 'armor_modules' ||
          filterKey === 'spall_liner')
      ) {
        m.visible = false;
        this.setObjectLayerRecursive(m, LAYER_BASE);
        if (outline) {
          outline.visible = false;
          outline.layers.set(LAYER_BASE);
        }
        continue;
      }
      const filterVisible = !filterKey || this.xrayVisibleFilters.has(filterKey);
      const ammoEmpty = this.ammoDistributionEnabled && this.isEmptyAmmoNode(m.name);
      m.visible = filterVisible && !ammoEmpty;
      const targetLayer = m.visible ? LAYER_XRAY_TOP : LAYER_BASE;
      this.setObjectLayerRecursive(m, targetLayer);
      if (outline) {
        outline.visible = m.visible;
        outline.layers.set(targetLayer);
      }
    }

    let replayVisibleArmorCount = 0;
    let replayHiddenArmorCount = 0;

    // Collision / DM 网格
    for (const { mesh, meta } of this.collisionEntries) {
      const outline = mesh.userData.destroyedOutlineMesh as THREE.Mesh | undefined;
      if (meta.category === 'helper') {
        mesh.visible = false;
        this.setObjectLayerRecursive(mesh, LAYER_BASE);
        if (outline) {
          outline.visible = false;
          outline.layers.set(LAYER_BASE);
        }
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
          this.setObjectLayerRecursive(mesh, LAYER_BASE);
          if (outline) {
            outline.visible = false;
            outline.layers.set(LAYER_BASE);
          }
          continue;
        }
        if (this.hideExternalArmor && (meta.hidableInViewer || meta.category === 'external')) {
          mesh.visible = false;
          this.setObjectLayerRecursive(mesh, LAYER_BASE);
          if (outline) {
            outline.visible = false;
            outline.layers.set(LAYER_BASE);
          }
          continue;
        }
        mesh.visible = true;
        mesh.renderOrder = 0;
        this.setObjectLayerRecursive(mesh, LAYER_BASE);
        if (outline) {
          outline.visible = false;
          outline.layers.set(LAYER_BASE);
        }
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

      if (isReplayMode) {
        const filterKey = mesh.userData.xrayFilterKey as XrayFilterKey | undefined;
        const isEra = meta.isEra === true || this.isEraNodeName(meta.name, meta);
        const isArmorOrLiner =
          meta.category === 'armor' ||
          meta.category === 'composite' ||
          meta.category === 'spall_liner' ||
          meta.category === 'external' ||
          isEra ||
          meta.isSpallLiner === true ||
          filterKey === 'armor_modules' ||
          filterKey === 'spall_liner';

        if (isArmorOrLiner) {
          const isTouched = touchedArmorNames.has(meta.name);
          if (!isTouched) {
            mesh.visible = false;
            this.setObjectLayerRecursive(mesh, LAYER_BASE);
            if (outline) {
              outline.visible = false;
              outline.layers.set(LAYER_BASE);
            }
            replayHiddenArmorCount++;
            continue;
          }
          replayVisibleArmorCount++;
          if (!showReplayXray) {
            // 炮弹尚在飞向实体坦克阶段，暂隐藏接触高亮装甲，待击穿过渡显现
            mesh.visible = false;
            this.setObjectLayerRecursive(mesh, LAYER_BASE);
            if (outline) {
              outline.visible = false;
              outline.layers.set(LAYER_BASE);
            }
            continue;
          }
          mesh.visible = true;
          mesh.renderOrder = 18;
          this.setObjectLayerRecursive(mesh, LAYER_XRAY_TOP);
          if (outline) {
            outline.visible = false;
            outline.layers.set(LAYER_BASE);
          }
          if (meta.category === 'spall_liner' || meta.isSpallLiner) {
            mesh.material = this.replayTouchedSpallLinerMat;
          } else if (isEra) {
            if (layerPenMap.has(meta.name) && layerPenMap.get(meta.name) === false) {
              mesh.material = this.replayTouchedArmorStopMat;
            } else if (eraTandemMap.get(meta.name) || !layerPenMap.has(meta.name)) {
              mesh.material = this.replayTouchedEraTandemFragMat;
            } else {
              mesh.material = this.replayTouchedEraPenMat;
            }
          } else if (layerPenMap.has(meta.name)) {
            mesh.material = layerPenMap.get(meta.name)
              ? this.replayTouchedArmorPenMat
              : this.replayTouchedArmorStopMat;
          } else {
            mesh.material = this.replayTouchedArmorFragMat;
          }
          continue;
        }
      }

      if (isHitXray) {
        const isInternal = this.isCollisionInternalForXray(meta);
        if (!isInternal) {
          mesh.visible = false;
          this.setObjectLayerRecursive(mesh, LAYER_BASE);
          if (outline) {
            outline.visible = false;
            outline.layers.set(LAYER_BASE);
          }
          continue;
        }
        const base = this.getBaseName(meta.name);
        const hasXray = this.xrayMeshByBaseName.has(base);
        if (hasXray) {
          mesh.visible = false;
          this.setObjectLayerRecursive(mesh, LAYER_BASE);
          if (outline) {
            outline.visible = false;
            outline.layers.set(LAYER_BASE);
          }
          continue;
        }

        const filterKey = mesh.userData.xrayFilterKey as XrayFilterKey | undefined;
        const filterVisible = !filterKey || this.xrayVisibleFilters.has(filterKey);
        const ammoEmpty = this.ammoDistributionEnabled && this.isEmptyAmmoNode(meta.name);
        mesh.visible = filterVisible && !ammoEmpty;
        mesh.renderOrder = 0;
        const targetLayer = mesh.visible ? LAYER_XRAY_TOP : LAYER_BASE;
        this.setObjectLayerRecursive(mesh, targetLayer);

        const dmgRep = this.appliedDamageReports.get(meta.name);
        if (dmgRep) {
          mesh.material = this.getDamageMaterial(dmgRep);
          if (outline) {
            outline.visible = mesh.visible && dmgRep.status === 'destroyed';
            outline.layers.set(targetLayer);
          }
        } else if (meta.isEra && this.isEraConsumedByName(meta.name)) {
          mesh.material = this.consumedEraMat;
          if (outline) {
            outline.visible = false;
            outline.layers.set(LAYER_BASE);
          }
        } else {
          if (mesh.userData.xrayFallbackMat) {
            mesh.material = mesh.userData.xrayFallbackMat;
          }
          if (outline) {
            outline.visible = false;
            outline.layers.set(LAYER_BASE);
          }
        }
        continue;
      }

      // `visual` 或射击前的 `analysis`（以及回放初始飞行态）：隐藏碰撞网格，保持可射线检测
      mesh.visible = false;
      mesh.renderOrder = 0;
      this.setObjectLayerRecursive(mesh, LAYER_BASE);
      if (outline) {
        outline.visible = false;
        outline.layers.set(LAYER_BASE);
      }
    }

    // 同步过渡期材质透明度/颜色或还原稳定态默认不透明度
    this.updateReplayBlendMaterials(blend);

    // 同步轻量可视化调试属性，便于端到端回归验证回放显隐、分层渲染与外模->X-Ray过渡逻辑
    this.renderer.domElement.dataset.viewMode = mode;
    this.renderer.domElement.dataset.showingReplay = isReplayMode ? '1' : '0';
    this.renderer.domElement.dataset.replayVisibleArmor = String(replayVisibleArmorCount);
    this.renderer.domElement.dataset.replayHiddenArmor = String(replayHiddenArmorCount);
    this.renderer.domElement.dataset.xrayTopLayer = this.useXrayTopLayer ? '1' : '0';
    this.renderer.domElement.dataset.replayXrayBlend = blend.toFixed(2);
    this.renderer.domElement.dataset.activeDestroyedCount = String(this.activeDestroyedHosts.size);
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

  private createFuelExplosionEffect(
    point: [number, number, number],
    startTimeSec: number,
  ): FuelExplosionEffectInstance {
    const origin = new THREE.Vector3(point[0], point[1], point[2]);

    const fireball = new THREE.Mesh(
      new THREE.SphereGeometry(1, 20, 16),
      new THREE.MeshBasicMaterial({
        color: 0xf97316,
        transparent: true,
        opacity: 0.36,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    fireball.position.copy(origin);
    fireball.scale.setScalar(0.06);
    fireball.visible = false;
    fireball.renderOrder = 990;
    this.fxGroup.add(fireball);

    const core = new THREE.Mesh(
      new THREE.SphereGeometry(1, 16, 12),
      new THREE.MeshBasicMaterial({
        color: 0xffedd5,
        transparent: true,
        opacity: 0.4,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    core.position.copy(origin);
    core.scale.setScalar(0.04);
    core.visible = false;
    core.renderOrder = 991;
    this.fxGroup.add(core);

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.95, 0.025, 8, 28),
      new THREE.MeshBasicMaterial({
        color: 0xfbbf24,
        transparent: true,
        opacity: 0.28,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    ring.position.copy(origin);
    ring.rotation.x = Math.PI / 2;
    ring.scale.setScalar(0.08);
    ring.visible = false;
    ring.renderOrder = 989;
    this.fxGroup.add(ring);

    const dropletCount = 28;
    const dropletPos = new Float32Array(dropletCount * 3);
    const dropletVel = new Float32Array(dropletCount * 3);
    for (let i = 0; i < dropletCount; i++) {
      const phi = ((i * 2.399963) % (Math.PI * 2));
      const u = ((i * 0.6180339) % 1) * 1.4 - 0.35; // 偏向上半球飞溅
      const cosTheta = THREE.MathUtils.clamp(u, -0.5, 0.98);
      const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
      const spd = 0.9 + ((i * 0.371) % 1) * 1.2;
      dropletVel[i * 3] = sinTheta * Math.cos(phi) * spd;
      dropletVel[i * 3 + 1] = cosTheta * spd + 0.35;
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
        color: 0xfb923c,
        size: 0.036,
        sizeAttenuation: true,
        transparent: true,
        opacity: 0.48,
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
    this.replayXrayBlend = 0; // 开火初期保持实体外模，击穿瞬间再平滑过渡至 X-Ray 透视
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

    // 6. 瞬态燃油爆炸特效（已移除 3D 火焰/余烬持续燃烧粒子动画，起火概率保留于命中面板明细）
    if (res.fuelExplosionTriggered && res.fuelExplosionPoint) {
      const expTime = res.fuelExplosionTimeSec ?? res.impactTimeSec;
      this.fuelExplosionFx = this.createFuelExplosionEffect(res.fuelExplosionPoint, expTime);
    }

    // 将回放特效组所有叶节点归入 LAYER_FX 顶层
    this.setObjectLayerRecursive(this.fxGroup, LAYER_FX);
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

    // 0. 炮弹击穿过程平滑过渡：实体外模 (0.00) -> X-Ray 透视 (1.00)
    const blendStart = impactTime - 0.03;
    const blendEnd = impactTime + 0.32;
    let nextBlend: number;
    if (elapsedSec <= blendStart) {
      nextBlend = 0;
    } else if (elapsedSec >= blendEnd) {
      nextBlend = 1;
    } else {
      const t = (elapsedSec - blendStart) / Math.max(1e-4, blendEnd - blendStart);
      nextBlend = t * t * (3 - 2 * t);
    }
    if (Math.abs(nextBlend - this.replayXrayBlend) > 1e-4) {
      const prevBlend = this.replayXrayBlend;
      this.replayXrayBlend = nextBlend;
      const crossedZero = (prevBlend <= 0) !== (nextBlend <= 0);
      const crossedShow = (prevBlend > 0.08) !== (nextBlend > 0.08);
      const crossedFull = (prevBlend >= 1) !== (nextBlend >= 1);
      if (crossedZero || crossedShow || crossedFull) {
        this.applyVisibilityAndMaterials();
      } else {
        this.updateReplayBlendMaterials(nextBlend);
        this.renderer.domElement.dataset.replayXrayBlend = nextBlend.toFixed(2);
      }
    }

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

    // 7. 燃油爆炸瞬态爆燃提示（柔和克制，不遮挡车内乘员与受击模块）
    if (this.fuelExplosionFx) {
      const fx = this.fuelExplosionFx;
      const DURATION = 0.92;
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
        fx.fireball.scale.setScalar(0.06 + eased * 0.52);
        (fx.fireball.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.36 * (1 - u * u));

        const coreU = Math.min(1, dt / 0.52);
        fx.core.visible = coreU < 1;
        fx.core.scale.setScalar(0.05 + (1 - Math.pow(1 - coreU, 2.5)) * 0.27);
        (fx.core.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.4 * (1 - coreU));

        const ringU = Math.min(1, dt / 0.65);
        fx.ring.visible = ringU < 1;
        fx.ring.scale.setScalar(0.1 + (1 - Math.pow(1 - ringU, 2.2)) * 0.82);
        (fx.ring.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.28 * (1 - ringU));

        fx.droplets.visible = true;
        const posArr = fx.dropletPosAttr.array as Float32Array;
        const g = 2.6;
        for (let i = 0; i < fx.dropletCount; i++) {
          const vx = fx.dropletVel[i * 3];
          const vy = fx.dropletVel[i * 3 + 1];
          const vz = fx.dropletVel[i * 3 + 2];
          posArr[i * 3] = fx.origin.x + vx * dt;
          posArr[i * 3 + 1] = Math.max(0.02, fx.origin.y + vy * dt - 0.5 * g * dt * dt);
          posArr[i * 3 + 2] = fx.origin.z + vz * dt;
        }
        fx.dropletPosAttr.needsUpdate = true;
        (fx.droplets.material as THREE.PointsMaterial).opacity = Math.max(0, 0.48 * (1 - u));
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

    if (this.useXrayTopLayer) {
      const savedBg = this.scene.background;
      this.renderer.autoClear = false;
      try {
        this.renderer.clear(true, true, true);

        // Pass 1：渲染底层背景、地面网格与外侧幽灵车体轮廓（或过渡淡出中的外模）
        this.camera.layers.set(LAYER_BASE);
        this.renderer.render(this.scene, this.camera);

        // Pass 2 & Pass 3 临时清空 scene.background，避免 Three.js WebGLBackground 触发 forceClear 抹掉 Pass 1 颜色缓冲
        this.scene.background = null;

        // 清深度、保留颜色缓冲：让筛选激活的 X-Ray 内构配件彻底覆盖外侧幽灵车壳与描线，且内构间正常 3D 遮挡
        this.renderer.clearDepth();

        // Pass 2：渲染完整受光的 X-Ray 内构配件与回放接触高亮装甲/爆反/内衬
        this.camera.layers.set(LAYER_XRAY_TOP);
        this.renderer.render(this.scene, this.camera);

        // Pass 2b：离屏 silhouette ID 掩码叠加完全损毁节点（含乘员）锐利纯红轮廓描边
        this.renderDestroyedOutlinePass();

        // 清深度、保留颜色缓冲：确保前景特效与悬停标注始终清晰置于最上层
        this.renderer.clearDepth();

        // Pass 3：渲染弹道、破片、炮弹、火球/冲击波与悬停标注
        this.camera.layers.set(LAYER_FX);
        this.renderer.render(this.scene, this.camera);
      } finally {
        // 立刻恢复背景、全部图层与默认 autoClear，避免影响 Raycaster 或其他视角逻辑
        this.scene.background = savedBg;
        this.camera.layers.enableAll();
        this.renderer.autoClear = true;
      }
    } else {
      this.renderer.autoClear = true;
      this.camera.layers.enableAll();
      this.renderer.render(this.scene, this.camera);
    }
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
    this.disposeReplayBlendMaterials();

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
    this.destroyedOccluderMat.dispose();
    this.destroyedOutlineOverlayMat.dispose();
    this.destroyedOutlineOverlayQuad.geometry.dispose();
    for (const idMat of this.destroyedIdMatCache.values()) {
      idMat.dispose();
    }
    this.destroyedIdMatCache.clear();
    this.destroyedMaskRT?.dispose();
    this.destroyedMaskRT = null;
    this.consumedEraMat.dispose();
    this.damagedMat.dispose();
    this.criticalOrangeMat.dispose();
    this.criticalRedMat.dispose();
    this.replayTouchedArmorPenMat.dispose();
    this.replayTouchedArmorStopMat.dispose();
    this.replayTouchedArmorFragMat.dispose();
    this.replayTouchedSpallLinerMat.dispose();
    this.replayTouchedEraPenMat.dispose();
    this.replayTouchedEraTandemFragMat.dispose();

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
