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

export interface SceneCallbacks {
  onHover: (info: HoverInfo | null) => void;
  onShot: (result: ShotSimulationResult) => void;
}

/**
 * 机械配件完全损坏材质：红底黑边（鲜明饱满红核心 + 锐利纯黑轮廓描边，绝不发黑发灰）
 */
function createDestroyedModuleRedBlackOutlineMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uCoreColor: { value: new THREE.Color(0xdc2626) },
      uOutlineColor: { value: new THREE.Color(0x050507) },
      uLightDir: { value: new THREE.Vector3(0.55, 0.78, 0.48).normalize() },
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
      uniform vec3 uCoreColor;
      uniform vec3 uOutlineColor;
      uniform vec3 uLightDir;
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      void main() {
        vec3 N = normalize(vNormalW);
        vec3 V = normalize(vViewDir);
        if (dot(N, V) < 0.0) N = -N;
        float ndotv = clamp(dot(N, V), 0.0, 1.0);
        float diff = clamp(dot(N, normalize(uLightDir)) * 0.5 + 0.5, 0.0, 1.0);
        vec3 litRed = uCoreColor * (0.94 + 0.34 * diff);
        float edge = smoothstep(0.55, 0.78, 1.0 - ndotv);
        vec3 col = mix(litRed, uOutlineColor, edge);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    side: THREE.DoubleSide,
  });
}

/**
 * 乘员专属昏迷材质：黑底红边（深炭黑核心 0x111318 + 鲜红边缘轮廓 0xff2b2b）
 */
function createKnockedOutCrewMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uCoreColor: { value: new THREE.Color(0x111318) },
      uRimColor: { value: new THREE.Color(0xff2b2b) },
      uRimPower: { value: 1.65 },
      uRimIntensity: { value: 2.3 },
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
      uniform vec3 uCoreColor;
      uniform vec3 uRimColor;
      uniform float uRimPower;
      uniform float uRimIntensity;
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      void main() {
        vec3 N = normalize(vNormalW);
        vec3 V = normalize(vViewDir);
        float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
        float rim = pow(clamp(1.0 - ndotv, 0.0, 1.0), uRimPower);
        vec3 col = mix(uCoreColor, uRimColor * uRimIntensity, smoothstep(0.16, 0.86, rim));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    side: THREE.DoubleSide,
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
  headMesh?: THREE.Mesh;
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
  private visualGroup: THREE.Group | null = null;
  private xrayGroup: THREE.Group | null = null;
  private collisionGroup: THREE.Group | null = null;
  private fxGroup = new THREE.Group();
  private hoverMarkerGroup = new THREE.Group();

  private collisionEntries: RaycastMeshEntry[] = [];
  private collisionMeshMap = new Map<string, THREE.Mesh>();
  private xrayMeshByBaseName = new Map<string, THREE.Mesh[]>();

  private dmData: VehicleDmData | null = null;
  private ballistics: BallisticsData | null = null;
  private currentShell: ShellData | null = null;
  private distanceM = 500;
  private viewMode: ViewMode = 'analysis';
  private hideExternalArmor = false;
  private includeCameraPitch = false;
  private showingHitReplay = false;

  // 新增配置状态
  private crewVitality: CrewVitalityConfig = { level: 0, qualification: 'basic' };
  private customAngle: CustomShotAngleConfig = { enabled: false, azimuthDeg: 0, elevationDeg: 0 };
  private xrayVisibleFilters = new Set<XrayFilterKey>(XRAY_FILTER_ITEMS.map((item) => item.key));
  private ammoDistributionEnabled = false;
  private emptyAmmoNodes = new Set<string>();
  private emptyAmmoBaseNames = new Set<string>();
  private playbackSpeed = 1.0;

  // 共享材质：幽灵车体 + 机械配件受损组（红底黑边）+ 乘员受损组（黑底红边）
  private ghostHullMat = createGhostHullMaterial();
  private destroyedModuleMat = createDestroyedModuleRedBlackOutlineMaterial();
  private criticalModuleMat = new THREE.MeshStandardMaterial({
    color: 0xea580c,
    emissive: 0x9a3412,
    emissiveIntensity: 0.45,
    roughness: 0.42,
    metalness: 0.24,
    side: THREE.DoubleSide,
  });
  private damagedModuleMat = new THREE.MeshStandardMaterial({
    color: 0xfacc15,
    emissive: 0x854d0e,
    emissiveIntensity: 0.38,
    roughness: 0.42,
    metalness: 0.22,
    side: THREE.DoubleSide,
  });

  private crewKnockedOutMat = createKnockedOutCrewMaterial();
  private crewCriticalMat = new THREE.MeshStandardMaterial({
    color: 0xf97316,
    emissive: 0xc2410c,
    emissiveIntensity: 0.52,
    roughness: 0.42,
    metalness: 0.16,
    side: THREE.DoubleSide,
  });
  private crewDamagedMat = new THREE.MeshStandardMaterial({
    color: 0xfde047,
    emissive: 0xa16207,
    emissiveIntensity: 0.42,
    roughness: 0.42,
    metalness: 0.16,
    side: THREE.DoubleSide,
  });

  private hoveredMesh: THREE.Mesh | null = null;
  private lastHoverHitPoint: THREE.Vector3 | null = null;

  // 动画播放状态
  private activeShot: ShotSimulationResult | null = null;
  private lastAnimFrameMs = 0;
  private animElapsedSec = 0;
  private animRays: AnimatedRayItem[] = [];
  private projectileMesh: THREE.Group | null = null;
  private penSparkMesh: THREE.Mesh | null = null;
  private impactGlowMesh: THREE.Mesh | null = null;
  private apheCoreMesh: THREE.Mesh | null = null;
  private shockwaveMesh: THREE.Mesh | null = null;
  private appliedDamageKeys = new Set<string>();
  private appliedDamageReports = new Map<string, DamagedModuleReport>();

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
    this.camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 160);
    this.camera.position.set(6.4, 2.2, 4.6);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.18;
    container.appendChild(this.renderer.domElement);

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

    this.bindEvents();
    this.animate();
  }

  private bindEvents() {
    const dom = this.renderer.domElement;
    dom.addEventListener('pointermove', this.onPointerMove);
    dom.addEventListener('pointerdown', this.onPointerDown);
    dom.addEventListener('pointerleave', this.onPointerLeave);
    dom.addEventListener('contextmenu', this.onContextMenu);
    window.addEventListener('resize', this.onResize);
  }

  private onContextMenu = (ev: MouseEvent) => {
    ev.preventDefault();
  };

  private onResize = () => {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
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
    };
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
  }

  public setShell(shell: ShellData) {
    this.currentShell = shell;
  }

  public setDistance(dist: number) {
    this.distanceM = dist;
  }

  public setViewMode(mode: ViewMode) {
    this.viewMode = mode;
    if (mode !== 'analysis') {
      this.showingHitReplay = false;
    }
    this.applyVisibilityAndMaterials();
  }

  public setHideExternalArmor(hide: boolean) {
    this.hideExternalArmor = hide;
    this.applyVisibilityAndMaterials();
  }

  public setIncludeCameraPitch(include: boolean) {
    this.includeCameraPitch = include;
  }

  public setCrewVitality(cfg: CrewVitalityConfig): void {
    this.crewVitality = { ...cfg };
  }

  public setCustomShotAngle(cfg: CustomShotAngleConfig): void {
    this.customAngle = { ...cfg };
    this.updateCustomAngleGuide(this.customAngle.enabled ? this.lastHoverHitPoint : null);
  }

  public setXrayFilter(enabledKeys: Set<XrayFilterKey>): void {
    this.xrayVisibleFilters = new Set(enabledKeys);
    this.applyVisibilityAndMaterials();
  }

  public setAmmoLoadout(enabled: boolean, emptyNodeNames: Set<string>): void {
    this.ammoDistributionEnabled = enabled;
    this.emptyAmmoNodes = new Set(emptyNodeNames);
    this.emptyAmmoBaseNames = new Set(Array.from(emptyNodeNames, (n) => this.getBaseName(n)));
    this.applyVisibilityAndMaterials();
  }

  public setPlaybackSpeed(speed: number): void {
    this.playbackSpeed = Math.max(0.1, Math.min(4.0, speed));
  }

  public replayLastShot() {
    if (this.activeShot) {
      this.startShotReplay(this.activeShot);
    }
  }

  public clearShotFX() {
    while (this.fxGroup.children.length > 0) {
      const c = this.fxGroup.children.pop()!;
      this.fxGroup.remove(c);
    }
    this.animRays = [];
    this.projectileMesh = null;
    this.penSparkMesh = null;
    this.impactGlowMesh = null;
    this.apheCoreMesh = null;
    this.shockwaveMesh = null;
    this.activeShot = null;
    this.showingHitReplay = false;
    this.animElapsedSec = 0;
    this.appliedDamageKeys.clear();
    this.appliedDamageReports.clear();
    this.resetXrayModuleColors();
    this.applyVisibilityAndMaterials();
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
      ac.includes('nbc_liner')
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
      ac.includes('nbc_liner')
    ) {
      return true;
    }

    if (
      meta.category === 'crew' ||
      meta.category === 'ammo' ||
      meta.category === 'fuel' ||
      meta.category === 'engine' ||
      meta.category === 'module' ||
      meta.category === 'composite'
    ) {
      return true;
    }

    if (meta.category === 'gun' && !nl.includes('armor')) {
      return true;
    }

    return false;
  }

  private createXrayFallbackMaterial(filterKey: XrayFilterKey): THREE.MeshStandardMaterial {
    let color = 0x7b8794;
    let transparent = false;
    let opacity = 0.96;

    switch (filterKey) {
      case 'fuel':
        color = 0x2f8f66; // 醒目深青绿油箱
        break;
      case 'powerplant':
        color = 0x46769b; // 散热器 / 动力
        break;
      case 'optics':
      case 'electronics':
        color = 0x8c734b; // 观瞄 / 电台 / 电子设备
        break;
      case 'weapons':
        color = 0x8a95a6; // 火炮 / 机枪
        break;
      case 'armor_modules':
      case 'spall_liner':
        color = 0x3b6ea5; // 隔板 / 复合装甲半透明
        transparent = true;
        opacity = 0.38;
        break;
      case 'ammo':
      case 'autoloader':
        color = 0xd99b26; // 弹药
        break;
      case 'crew':
        color = 0x8b95a2;
        break;
      case 'aiming_drives':
        color = 0x7a8694;
        break;
    }

    return new THREE.MeshStandardMaterial({
      color,
      roughness: 0.46,
      metalness: 0.32,
      transparent,
      opacity,
      depthWrite: !transparent,
      side: THREE.DoubleSide,
    });
  }

  private getDamageMaterial(rep: DamagedModuleReport): THREE.Material {
    if (rep.node.category === 'crew') {
      return rep.status === 'destroyed'
        ? this.crewKnockedOutMat
        : rep.status === 'critical'
          ? this.crewCriticalMat
          : this.crewDamagedMat;
    }
    return rep.status === 'destroyed'
      ? this.destroyedModuleMat
      : rep.status === 'critical'
        ? this.criticalModuleMat
        : this.damagedModuleMat;
  }

  private resetXrayModuleColors() {
    if (this.xrayGroup) {
      this.xrayGroup.traverse((o) => {
        if ((o as THREE.Mesh).isMesh && o.userData.defaultMat) {
          (o as THREE.Mesh).material = o.userData.defaultMat;
        }
      });
    }
    for (const { mesh } of this.collisionEntries) {
      if (mesh.userData.defaultColMat) {
        mesh.material = mesh.userData.defaultColMat;
      }
    }
  }

  private applyDamageVisualToNode(rep: DamagedModuleReport) {
    this.appliedDamageReports.set(rep.node.name, rep);
    const targetMat = this.getDamageMaterial(rep);

    const base = this.getBaseName(rep.node.name);
    // 1. 高精度 X-Ray 模型上色
    const xrayMeshes = this.xrayMeshByBaseName.get(base);
    if (xrayMeshes && xrayMeshes.length > 0) {
      for (const xm of xrayMeshes) {
        xm.material = targetMat;
      }
    } else {
      for (const [xbase, list] of this.xrayMeshByBaseName.entries()) {
        if (xbase === base || xbase.startsWith(base + '_') || base.startsWith(xbase + '_')) {
          for (const xm of list) xm.material = targetMat;
        }
      }
    }

    // 2. 若缺失对应 _xray 网格，则为回退渲染的 collision DM 网格应用受损材质
    const colMesh = this.collisionMeshMap.get(rep.node.name);
    if (colMesh && (!xrayMeshes || xrayMeshes.length === 0)) {
      colMesh.material = targetMat;
      const filterKey = colMesh.userData.xrayFilterKey as XrayFilterKey | undefined;
      const filterVisible = !filterKey || this.xrayVisibleFilters.has(filterKey);
      const ammoEmpty = this.ammoDistributionEnabled && this.isEmptyAmmoNode(rep.node.name);
      colMesh.visible = filterVisible && !ammoEmpty;
    }
  }

  public async loadVehicle(dm: VehicleDmData) {
    this.clearShotFX();
    this.dmData = dm;
    this.collisionEntries = [];
    this.collisionMeshMap.clear();
    this.xrayMeshByBaseName.clear();
    this.hoveredMesh = null;
    this.lastHoverHitPoint = null;
    this.updateCustomAngleGuide(null);

    while (this.vehicleRoot.children.length > 0) {
      this.vehicleRoot.remove(this.vehicleRoot.children[0]);
    }
    this.visualGroup = null;
    this.xrayGroup = null;
    this.collisionGroup = null;

    const base = `/data/${dm.id}`;
    const [colGltf, visGltf, xrGltf] = await Promise.all([
      this.loader.loadAsync(`${base}/collision.glb`),
      this.loader.loadAsync(`${base}/visual.glb`),
      this.loader.loadAsync(`${base}/xray.glb`),
    ]);

    // 1. 外观模型
    const paintColor =
      dm.nation === 'germany' ? 0x5c6469 : dm.id.includes('m1a2') ? 0xb49c73 : 0x5a6849;
    const visMat = new THREE.MeshStandardMaterial({
      color: paintColor,
      roughness: 0.64,
      metalness: 0.22,
      side: THREE.DoubleSide,
    });

    this.visualGroup = visGltf.scene;
    this.visualGroup.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        m.geometry.computeVertexNormals();
        m.userData.solidMat = visMat;
        m.material = visMat;
      }
    });
    this.vehicleRoot.add(this.visualGroup);

    // 2. X-Ray 高精度内构模型
    this.xrayGroup = xrGltf.scene;
    this.xrayGroup.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        m.geometry.computeVertexNormals();
        const baseKey = this.getBaseName(m.name);
        const matchingMeta = dm.nodes[`${baseKey}_dm`] ?? dm.nodes[baseKey];
        const filterKey = this.classifyXrayFilterKey(m.name, matchingMeta);
        m.userData.xrayFilterKey = filterKey;

        let color = 0x7b8794;
        let isTranslucent = false;
        if (filterKey === 'crew') {
          color = 0x8b95a2;
        } else if (filterKey === 'ammo' || filterKey === 'autoloader') {
          color = 0xd99b26;
        } else if (filterKey === 'powerplant') {
          color = 0x58768f;
        } else if (filterKey === 'fuel') {
          color = 0x2f8f66;
        } else if (filterKey === 'armor_modules' || filterKey === 'spall_liner') {
          color = 0x3b6ea5;
          isTranslucent = true;
        } else if (filterKey === 'optics' || filterKey === 'electronics') {
          color = 0x8c734b;
        } else if (filterKey === 'weapons') {
          color = 0x8a95a6;
        } else if (filterKey === 'aiming_drives') {
          color = 0x7a8694;
        }

        const defMat = new THREE.MeshStandardMaterial({
          color,
          roughness: 0.45,
          metalness: 0.35,
          transparent: isTranslucent,
          opacity: isTranslucent ? 0.36 : 0.96,
          depthWrite: !isTranslucent,
          side: THREE.DoubleSide,
        });
        m.userData.defaultMat = defMat;
        m.material = defMat;

        let arr = this.xrayMeshByBaseName.get(baseKey);
        if (!arr) {
          arr = [];
          this.xrayMeshByBaseName.set(baseKey, arr);
        }
        arr.push(m);
      }
    });
    this.vehicleRoot.add(this.xrayGroup);

    // 3. Collision / DM 网格（并为所有非外装甲/内部隔板生成 X-Ray 回退材质与 11 类筛选标签）
    this.collisionGroup = colGltf.scene;
    this.collisionGroup.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        m.geometry.computeVertexNormals();
        const meta = dm.nodes[m.name];
        if (!meta) {
          m.visible = false;
          return;
        }
        m.userData.dmMeta = meta;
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
          m.userData.xrayFallbackMat = this.createXrayFallbackMaterial(filterKey);
        }
      }
    });
    this.vehicleRoot.add(this.collisionGroup);

    this.applyVisibilityAndMaterials();
    this.resetCamera();
  }

  private applyVisibilityAndMaterials() {
    if (!this.visualGroup || !this.xrayGroup || !this.collisionGroup) return;

    const mode = this.viewMode;
    const isHitXray = mode === 'xray' || (mode === 'analysis' && this.showingHitReplay);

    // 外观车体材质切换
    if (mode === 'visual' || (mode === 'analysis' && !this.showingHitReplay)) {
      this.visualGroup.visible = true;
      this.visualGroup.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).material = o.userData.solidMat;
      });
    } else if (isHitXray) {
      this.visualGroup.visible = true;
      this.visualGroup.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).material = this.ghostHullMat;
      });
    } else {
      this.visualGroup.visible = false;
    }

    // X-Ray 高精度内构：应用 11 类筛选器 + 空弹药架隐藏规则
    this.xrayGroup.visible = isHitXray;
    if (isHitXray) {
      this.xrayGroup.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) {
          const m = o as THREE.Mesh;
          const filterKey = m.userData.xrayFilterKey as XrayFilterKey | undefined;
          const filterVisible = !filterKey || this.xrayVisibleFilters.has(filterKey);
          const ammoEmpty = this.ammoDistributionEnabled && this.isEmptyAmmoNode(m.name);
          m.visible = filterVisible && !ammoEmpty;
        }
      });
    }

    // Collision / DM 网格
    this.collisionGroup.visible = true;
    for (const { mesh, meta } of this.collisionEntries) {
      if (meta.category === 'helper') {
        mesh.visible = false;
        continue;
      }

      const isArmorPlate =
        meta.category === 'armor' ||
        meta.category === 'composite' ||
        meta.category === 'external' ||
        meta.category === 'gun';

      if (mode === 'armor') {
        if (!isArmorPlate) {
          mesh.visible = false;
          continue;
        }
        if (this.hideExternalArmor && (meta.hidableInViewer || meta.category === 'external')) {
          mesh.visible = false;
          continue;
        }
        mesh.visible = true;
        const mat = mesh.userData.defaultColMat as THREE.MeshStandardMaterial;
        mat.color.setHex(getArmorHeatmapColor(meta.thicknessMm, meta.category));
        mat.transparent = false;
        mat.opacity = 1.0;
        mat.depthWrite = true;
        mesh.material = mat;
        continue;
      }

      if (isHitXray) {
        const isInternal = this.isCollisionInternalForXray(meta);
        if (!isInternal) {
          mesh.visible = false;
          continue;
        }
        const base = this.getBaseName(meta.name);
        const hasXray = this.xrayMeshByBaseName.has(base);
        if (hasXray) {
          mesh.visible = false;
          continue;
        }

        const filterKey = mesh.userData.xrayFilterKey as XrayFilterKey | undefined;
        const filterVisible = !filterKey || this.xrayVisibleFilters.has(filterKey);
        const ammoEmpty = this.ammoDistributionEnabled && this.isEmptyAmmoNode(meta.name);
        mesh.visible = filterVisible && !ammoEmpty;

        const dmgRep = this.appliedDamageReports.get(meta.name);
        if (dmgRep) {
          mesh.material = this.getDamageMaterial(dmgRep);
        } else if (mesh.userData.xrayFallbackMat) {
          mesh.material = mesh.userData.xrayFallbackMat;
        }
        continue;
      }

      // `visual` 或射击前的 `analysis`：隐藏碰撞网格，保持可射线检测
      mesh.visible = false;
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

  private startShotReplay(res: ShotSimulationResult) {
    while (this.fxGroup.children.length > 0) {
      const c = this.fxGroup.children.pop()!;
      this.fxGroup.remove(c);
    }
    this.animRays = [];
    this.appliedDamageKeys.clear();
    this.appliedDamageReports.clear();
    this.resetXrayModuleColors();

    this.activeShot = res;
    this.showingHitReplay = true;
    this.lastAnimFrameMs = performance.now();
    this.animElapsedSec = 0;
    this.applyVisibilityAndMaterials();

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

    // 3. 轨迹与破片动画射线
    const colorByKind: Record<ShotSimulationResult['rays'][number]['kind'], number> = {
      incoming: 0xfef08a,
      penetrating: 0x38bdf8,
      ricochet: 0x7dd3fc,
      spall: 0xff8c1a,
      aphe: 0xffb703,
      overpressure: 0xff4d00,
    };

    const sparkHeadGeo = new THREE.SphereGeometry(0.016, 6, 6);
    const sparkHeadMat = new THREE.MeshBasicMaterial({ color: 0xfff3b0, depthTest: false });
    const apheHeadMat = new THREE.MeshBasicMaterial({ color: 0xff5400, depthTest: false });

    for (const r of res.rays) {
      const from = new THREE.Vector3(...r.from);
      const to = new THREE.Vector3(...r.to);
      const geo = new THREE.BufferGeometry().setFromPoints([from.clone(), from.clone()]);
      const mat = new THREE.LineBasicMaterial({
        color: colorByKind[r.kind],
        transparent: true,
        opacity: r.kind === 'spall' || r.kind === 'aphe' ? 0.92 : 0.95,
        depthTest: false,
      });
      const line = new THREE.Line(geo, mat);
      line.visible = false;
      line.renderOrder = r.kind === 'spall' || r.kind === 'aphe' ? 960 : 970;
      this.fxGroup.add(line);

      let headMesh: THREE.Mesh | undefined;
      if (r.kind === 'spall' || r.kind === 'aphe') {
        headMesh = new THREE.Mesh(sparkHeadGeo, r.kind === 'aphe' ? apheHeadMat : sparkHeadMat);
        headMesh.visible = false;
        headMesh.renderOrder = 975;
        this.fxGroup.add(headMesh);
      }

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
        headMesh,
      });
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

    // 1. 更新弹道与破片射线，同时定位当前驱动 3D 炮弹的轨迹段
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
        if (item.headMesh) item.headMesh.visible = false;
        continue;
      }

      const dur = Math.max(0.02, item.endTime - item.startTime);
      const u = Math.min(1, (elapsedSec - item.startTime) / dur);
      const curTip = new THREE.Vector3().lerpVectors(item.from, item.to, u);

      let tailStart = item.from;
      if ((item.kind === 'spall' || item.kind === 'aphe') && u < 1) {
        tailStart = new THREE.Vector3().lerpVectors(item.from, item.to, Math.max(0, u - 0.55));
      }
      item.line.geometry.setFromPoints([tailStart, curTip]);
      item.line.visible = true;

      if (item.headMesh) {
        item.headMesh.position.copy(curTip);
        item.headMesh.visible = true;
      }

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
  }

  private animate = () => {
    if (this.disposed) return;
    this.animFrameId = requestAnimationFrame(this.animate);
    this.controls.update();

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
    const dom = this.renderer.domElement;
    dom.removeEventListener('pointermove', this.onPointerMove);
    dom.removeEventListener('pointerdown', this.onPointerDown);
    dom.removeEventListener('pointerleave', this.onPointerLeave);
    dom.removeEventListener('contextmenu', this.onContextMenu);
    window.removeEventListener('resize', this.onResize);
    this.controls.dispose();
    this.renderer.dispose();
    if (dom.parentElement === this.container) {
      this.container.removeChild(dom);
    }
  }
}
