import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type {
  BallisticsData,
  DamagedModuleReport,
  DmNodeMeta,
  HoverInfo,
  ShellData,
  ShotSimulationResult,
  VehicleDmData,
  ViewMode,
} from '../types';
import {
  evaluateHoverPoint,
  getArmorHeatmapColor,
  getInternalModuleColor,
  simulateShot,
  type RaycastMeshEntry,
} from '../sim/ballistics';

export interface SceneCallbacks {
  onHover: (info: HoverInfo | null) => void;
  onShot: (result: ShotSimulationResult) => void;
}

/**
 * War Thunder Destroyed Module / Crew Shader:
 * Pitch-black interior core with intense glowing red Fresnel rim outline (黑底红边, matching Image 5!).
 */
function createDestroyedBlackRedRimMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uCoreColor: { value: new THREE.Color(0x050608) },
      uRimColor: { value: new THREE.Color(0xff2626) },
      uRimPower: { value: 1.75 },
      uRimIntensity: { value: 2.4 },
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
        float ndotv = abs(dot(normalize(vNormalW), normalize(vViewDir)));
        float rim = pow(clamp(1.0 - ndotv, 0.0, 1.0), uRimPower);
        vec3 col = mix(uCoreColor, uRimColor * uRimIntensity, clamp(rim * 1.25, 0.0, 1.0));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
    side: THREE.DoubleSide,
  });
}

/**
 * War Thunder Ghost X-Ray Hull Shader:
 * Translucent dark slate hull with crisp light-blue/white Fresnel edge outline (matching Images 2 & 5!).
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

interface AnimatedRayItem {
  kind: ShotSimulationResult['rays'][number]['kind'];
  from: THREE.Vector3;
  to: THREE.Vector3;
  startTime: number;
  endTime: number;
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

  // Shared materials
  private ghostHullMat = createGhostHullMaterial();
  private destroyedMat = createDestroyedBlackRedRimMaterial();
  private criticalMat = new THREE.MeshStandardMaterial({
    color: 0xe52521,
    emissive: 0x7f1111,
    emissiveIntensity: 0.45,
    roughness: 0.42,
    metalness: 0.2,
    side: THREE.DoubleSide,
  });
  private damagedMat = new THREE.MeshStandardMaterial({
    color: 0xfacc15,
    emissive: 0x854d0e,
    emissiveIntensity: 0.38,
    roughness: 0.42,
    metalness: 0.2,
    side: THREE.DoubleSide,
  });

  private hoveredMesh: THREE.Mesh | null = null;

  // Animation playback state
  private activeShot: ShotSimulationResult | null = null;
  private animStartMs = 0;
  private animRays: AnimatedRayItem[] = [];
  private projectileMesh: THREE.Group | null = null;
  private impactGlowMesh: THREE.Mesh | null = null;
  private apheCoreMesh: THREE.Mesh | null = null;
  private shockwaveMesh: THREE.Mesh | null = null;
  private appliedDamageKeys = new Set<string>();

  // Pointer & hover state
  private lastHoverTime = 0;
  private animFrameId = 0;
  private disposed = false;

  // Hover indicator objects
  private impactRing: THREE.Mesh;
  private normalLine: THREE.Line;

  constructor(container: HTMLElement, callbacks: SceneCallbacks) {
    this.container = container;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    // Bright subtle daylight hangar sky-slate backdrop inspired by WT outdoor hangar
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
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.target.set(0.3, 1.35, 0);

    // EXACT USER-REQUESTED MOUSE MAPPING:
    // Left-click: fire shell (disabled on OrbitControls)
    // Right-drag: rotate camera
    // Middle-drag (hold scroll wheel): pan camera
    // Scroll wheel: zoom
    this.controls.mouseButtons = {
      LEFT: null as unknown as THREE.MOUSE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.ROTATE,
    };

    // Studio outdoor hangar lighting
    const hemi = new THREE.HemisphereLight(0xe0ecff, 0x2a333f, 1.05);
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

    // Concrete hangar pad + subtle tactical grid
    const floorGeo = new THREE.CircleGeometry(16, 48);
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x1a212b,
      roughness: 0.9,
      metalness: 0.08,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.02;
    this.scene.add(floor);

    const grid = new THREE.GridHelper(28, 28, 0x334155, 0x202937);
    grid.position.y = -0.008;
    this.scene.add(grid);

    this.scene.add(this.vehicleRoot);
    this.scene.add(this.fxGroup);
    this.scene.add(this.hoverMarkerGroup);

    // Subtle 3D surface impact ring (2D crosshair + is rendered in HUD!)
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

    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0.3, 0),
    ]);
    const lineMat = new THREE.LineBasicMaterial({ color: 0xfef08a, depthTest: false, transparent: true, opacity: 0.65 });
    this.normalLine = new THREE.Line(lineGeo, lineMat);
    this.normalLine.renderOrder = 999;
    this.normalLine.visible = false;
    this.hoverMarkerGroup.add(this.normalLine);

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

  private getRayFromEvent(ev: PointerEvent): { origin: THREE.Vector3; dir: THREE.Vector3 } {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((ev.clientX - rect.left) / rect.width) * 2 - 1,
      -((ev.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const rc = new THREE.Raycaster();
    rc.setFromCamera(ndc, this.camera);
    return { origin: rc.ray.origin.clone(), dir: rc.ray.direction.clone() };
  }

  private getActiveEntries(): RaycastMeshEntry[] {
    if (!this.hideExternalArmor) return this.collisionEntries;
    return this.collisionEntries.filter((e) => !e.meta.hidableInViewer && e.meta.category !== 'external');
  }

  /**
   * Compute firing ray:
   * - First raycast from camera through mouse cursor to locate exact target point P on vehicle.
   * - When `includeCameraPitch` is false (WT default, matching Images 1 & 3!), fire horizontally
   *   along camera's XZ azimuth toward P (so M1A2 UFP is hit at true horizontal 83° -> 100% ricochet,
   *   and M1A2 LFP is hit at ~40-42° -> ~382mm equivalent!).
   * - When `includeCameraPitch` is true, fire along the exact 3D camera ray.
   */
  private getShotRayFromEvent(ev: PointerEvent): { origin: THREE.Vector3; dir: THREE.Vector3 } | null {
    const camRay = this.getRayFromEvent(ev);
    if (this.includeCameraPitch) return camRay;

    const entries = this.getActiveEntries();
    const meshes = entries.filter((e) => e.meta.category !== 'helper').map((e) => e.mesh);
    const rc = new THREE.Raycaster(camRay.origin, camRay.dir, 0.01, 50);
    const hits = rc.intersectObjects(meshes, false);
    if (hits.length === 0) return null;

    const hitPt = hits[0].point;
    const horizDir = new THREE.Vector3(camRay.dir.x, 0, camRay.dir.z);
    if (horizDir.lengthSq() < 1e-4) {
      return camRay; // looking straight down from top
    }
    horizDir.normalize();
    const shotOrigin = hitPt.clone().addScaledVector(horizDir, -10.0);
    return { origin: shotOrigin, dir: horizDir };
  }

  private onPointerDown = (ev: PointerEvent) => {
    // Left click = immediate shot simulation & slow-mo penetration replay!
    if (ev.button !== 0) return;
    if (!this.dmData || !this.ballistics || !this.currentShell) return;
    const ray = this.getShotRayFromEvent(ev);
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
    );
    if (res) {
      this.startShotReplay(res);
      this.callbacks.onShot(res);
    }
  };

  private onPointerLeave = () => {
    this.impactRing.visible = false;
    this.normalLine.visible = false;
    this.setHoveredMesh(null);
    this.callbacks.onHover(null);
  };

  private onPointerMove = (ev: PointerEvent) => {
    // Skip hover raycast while rotating (right button) or panning (middle button)
    if (ev.buttons & 2 || ev.buttons & 4) return;
    const now = performance.now();
    if (now - this.lastHoverTime < 28) return;
    this.lastHoverTime = now;

    if (!this.dmData || !this.ballistics || !this.currentShell) return;
    const ray = this.getShotRayFromEvent(ev);
    if (!ray) {
      this.impactRing.visible = false;
      this.normalLine.visible = false;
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
    );

    if (!info) {
      this.impactRing.visible = false;
      this.normalLine.visible = false;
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
    this.impactGlowMesh = null;
    this.apheCoreMesh = null;
    this.shockwaveMesh = null;
    this.activeShot = null;
    this.showingHitReplay = false;
    this.appliedDamageKeys.clear();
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
    // Front 3/4 slightly elevated hangar angle
    this.camera.position.set(cx + 6.4, cy + 1.15, cz + 4.2);
    this.controls.update();
  }

  public setCameraPreset(preset: 'front' | 'side' | 'rear' | 'top' | 'iso') {
    if (!this.dmData) return;
    const bb = this.dmData.bbox;
    const cx = (bb[0] + bb[3]) * 0.5;
    const cy = (bb[1] + bb[4]) * 0.5;
    const cz = (bb[2] + bb[5]) * 0.5;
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
      case 'iso':
      default:
        this.camera.position.set(cx + 6.4, cy + 1.15, cz + 4.2);
        break;
    }
    this.controls.update();
  }

  private getBaseName(nodeName: string): string {
    return nodeName.replace(/_dm$/, '').replace(/_xray$/, '');
  }

  private resetXrayModuleColors() {
    if (this.xrayGroup) {
      this.xrayGroup.traverse((o) => {
        if ((o as THREE.Mesh).isMesh && o.userData.defaultMat) {
          (o as THREE.Mesh).material = o.userData.defaultMat;
        }
      });
    }
    for (const { mesh, meta } of this.collisionEntries) {
      if (meta.category === 'crew' || meta.category === 'ammo' || meta.category === 'fuel' || meta.category === 'engine' || meta.category === 'module') {
        if (mesh.userData.defaultColMat) {
          mesh.material = mesh.userData.defaultColMat;
        }
      }
    }
  }

  private applyDamageVisualToNode(rep: DamagedModuleReport) {
    const targetMat =
      rep.status === 'destroyed'
        ? this.destroyedMat
        : rep.status === 'critical'
          ? this.criticalMat
          : this.damagedMat;

    const base = this.getBaseName(rep.node.name);
    // 1. Highlight high-detail X-Ray 3D mesh(es) (crew silhouettes, breech, engine, ammo!)
    const xrayMeshes = this.xrayMeshByBaseName.get(base);
    if (xrayMeshes && xrayMeshes.length > 0) {
      for (const xm of xrayMeshes) {
        xm.material = targetMat;
      }
    } else {
      // Fallback fuzzy prefix match (e.g. ammo_body_03_dm -> ammo_body_03_xray or fuel_tank_01)
      for (const [xbase, list] of this.xrayMeshByBaseName.entries()) {
        if (xbase === base || xbase.startsWith(base + '_') || base.startsWith(xbase + '_')) {
          for (const xm of list) xm.material = targetMat;
        }
      }
    }

    // 2. Also highlight collision DM mesh if no matching X-Ray mesh exists
    const colMesh = this.collisionMeshMap.get(rep.node.name);
    if (colMesh && (!xrayMeshes || xrayMeshes.length === 0)) {
      colMesh.material = targetMat;
      colMesh.visible = true;
    }
  }

  public async loadVehicle(dm: VehicleDmData) {
    this.clearShotFX();
    this.dmData = dm;
    this.collisionEntries = [];
    this.collisionMeshMap.clear();
    this.xrayMeshByBaseName.clear();
    this.hoveredMesh = null;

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

    // 1. Visual Outer Model (authentic military camo base tone per nation)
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

    // 2. X-Ray High-Detail Internal Modules (WT muted metallic gray-steel default so damaged Yellow/Red/Black-Red pop!)
    this.xrayGroup = xrGltf.scene;
    this.xrayGroup.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        m.geometry.computeVertexNormals();
        const nl = m.name.toLowerCase();
        let color = 0x7b8794;
        if (nl.includes('commander') || nl.includes('gunner') || nl.includes('driver') || nl.includes('loader') || nl.includes('machine_gunner')) {
          color = 0x8b95a2; // neutral metallic gray-blue crew until hit (then yellow/red/black-red rim!)
        } else if (nl.includes('ammo')) {
          color = 0xb8860b; // subtle brass/gold ammo racks
        } else if (nl.includes('engine') || nl.includes('transmission') || nl.includes('radiator')) {
          color = 0x64748b;
        } else if (nl.includes('fuel')) {
          color = 0x4b6e5d;
        } else if (nl.includes('composite')) {
          color = 0x3b82f6;
        } else if (nl.includes('breech') || nl.includes('drive_') || nl.includes('optic') || nl.includes('fire_control')) {
          color = 0x7a8694;
        }
        const defMat = new THREE.MeshStandardMaterial({
          color,
          roughness: 0.45,
          metalness: 0.35,
          transparent: nl.includes('composite'),
          opacity: nl.includes('composite') ? 0.35 : 0.96,
          side: THREE.DoubleSide,
        });
        m.userData.defaultMat = defMat;
        m.material = defMat;

        const baseKey = this.getBaseName(m.name);
        let arr = this.xrayMeshByBaseName.get(baseKey);
        if (!arr) {
          arr = [];
          this.xrayMeshByBaseName.set(baseKey, arr);
        }
        arr.push(m);
      }
    });
    this.vehicleRoot.add(this.xrayGroup);

    // 3. Collision / DM Meshes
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

    // Visual Outer Hull:
    // - In `visual` or `analysis` BEFORE firing -> clean solid exterior (like Images 1 & 3!)
    // - In `xray` or `analysis` DURING/AFTER shot replay -> Ghost Hull Fresnel Outline (like Images 2 & 5!)
    // - In `armor` -> hidden (armor heatmap collision plates shown instead)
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

    // X-Ray high-detail internal meshes visible in `xray` and Hit-Cam replay!
    this.xrayGroup.visible = isHitXray;

    // Collision / DM meshes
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
        // Keep armor plates hidden visually (Ghost Visual Hull + X-Ray internals shine cleanly!),
        // except damaged internal DM modules that lack an xray.glb counterpart.
        if (isArmorPlate) {
          mesh.visible = false;
        } else {
          const base = this.getBaseName(meta.name);
          const hasXray = this.xrayMeshByBaseName.has(base);
          mesh.visible = !hasXray && this.appliedDamageKeys.has(meta.name);
        }
        continue;
      }

      // `visual` or `analysis` (pre-shot): collision meshes are invisible visually, 100% raycastable!
      mesh.visible = false;
    }
  }

  /**
   * Build a 3D projectile mesh (fin-stabilized APFSDS dart or full-caliber AP/HE warhead)
   * that flies in and penetrates/bounces during slow-motion replay!
   */
  private createProjectileModel(shell: ShellData): THREE.Group {
    const g = new THREE.Group();
    if (shell.penKind === 'apfsds') {
      const rod = new THREE.Mesh(
        new THREE.CylinderGeometry(0.016, 0.018, 0.58, 10),
        new THREE.MeshStandardMaterial({ color: 0xe2e8f0, emissive: 0xfef08a, emissiveIntensity: 0.65, metalness: 0.85, roughness: 0.2 }),
      );
      rod.rotation.x = Math.PI / 2;
      g.add(rod);
      const tip = new THREE.Mesh(
        new THREE.ConeGeometry(0.016, 0.1, 10),
        new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xfde047, emissiveIntensity: 0.9 }),
      );
      tip.rotation.x = Math.PI / 2;
      tip.position.z = 0.34;
      g.add(tip);
    } else {
      const r = Math.max(0.028, Math.min(0.068, shell.caliberMm * 0.00045));
      const body = new THREE.Mesh(
        new THREE.CylinderGeometry(r, r, r * 4.2, 12),
        new THREE.MeshStandardMaterial({ color: 0xf59e0b, emissive: 0xea580c, emissiveIntensity: 0.65, metalness: 0.6, roughness: 0.3 }),
      );
      body.rotation.x = Math.PI / 2;
      g.add(body);
      const nose = new THREE.Mesh(
        new THREE.ConeGeometry(r, r * 2.1, 12),
        new THREE.MeshStandardMaterial({ color: 0xfef08a, emissive: 0xf59e0b, emissiveIntensity: 0.85 }),
      );
      nose.rotation.x = Math.PI / 2;
      nose.position.z = r * 3.15;
      g.add(nose);
    }
    return g;
  }

  private startShotReplay(res: ShotSimulationResult) {
    // Clear previous FX objects cleanly
    while (this.fxGroup.children.length > 0) {
      const c = this.fxGroup.children.pop()!;
      this.fxGroup.remove(c);
    }
    this.animRays = [];
    this.appliedDamageKeys.clear();
    this.resetXrayModuleColors();

    this.activeShot = res;
    this.showingHitReplay = true;
    this.animStartMs = performance.now();
    this.applyVisibilityAndMaterials();

    // 1. 3D Projectile Model
    this.projectileMesh = this.createProjectileModel(res.shell);
    this.projectileMesh.renderOrder = 995;
    this.fxGroup.add(this.projectileMesh);

    // 2. Impact Penetration / Ricochet Flash on Armor Face (glowing cyan-green/orange ring like Image 5!)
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

    // 3. Animated Rays (incoming tracer, penetrating core, ricochet bounce, flying glowing spall & APHE needles!)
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
        line,
        headMesh,
      });
    }

    // 4. APHE Internal Detonation Core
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

    // 5. Overpressure Shockwave Sphere
    if (res.overpressureCenter && res.overpressureRadiusM && res.overpressureRadiusM > 0) {
      this.shockwaveMesh = new THREE.Mesh(
        new THREE.SphereGeometry(1, 28, 20),
        new THREE.MeshBasicMaterial({
          color: 0xff5a1f,
          transparent: true,
          opacity: 0.28,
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
    const elapsedSec = (performance.now() - this.animStartMs) / 1000;
    const shot = this.activeShot;
    const T_IMPACT = 0.26;

    // 1. Update animated rays (spall streaks shoot outward cleanly in slow motion!)
    let projPos: THREE.Vector3 | null = null;
    let projDir: THREE.Vector3 | null = null;

    for (const item of this.animRays) {
      if (elapsedSec < item.startTime) {
        item.line.visible = false;
        if (item.headMesh) item.headMesh.visible = false;
        continue;
      }
      const dur = Math.max(0.02, item.endTime - item.startTime);
      const u = Math.min(1, (elapsedSec - item.startTime) / dur);
      const curTip = new THREE.Vector3().lerpVectors(item.from, item.to, u);

      // For spall/APHE streaks: show a glowing streak tail that stretches out and stays visible like Image 2 & 5!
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

      // Drive 3D projectile position along incoming -> penetrating or ricochet rays
      if (item.kind === 'incoming' || item.kind === 'penetrating' || item.kind === 'ricochet') {
        if (elapsedSec >= item.startTime && (elapsedSec <= item.endTime || !projPos)) {
          projPos = curTip;
          projDir = item.to.clone().sub(item.from).normalize();
        }
      }
    }

    // Position 3D projectile
    if (this.projectileMesh) {
      if (projPos && projDir && (!shot.apheDetonationTimeSec || elapsedSec < shot.apheDetonationTimeSec)) {
        this.projectileMesh.visible = true;
        this.projectileMesh.position.copy(projPos);
        this.projectileMesh.lookAt(projPos.clone().add(projDir));
      } else {
        this.projectileMesh.visible = false;
      }
    }

    // Impact glow ring on armor face
    if (this.impactGlowMesh) {
      this.impactGlowMesh.visible = elapsedSec >= T_IMPACT;
      if (this.impactGlowMesh.visible) {
        const pulse = 1 + 0.15 * Math.sin((elapsedSec - T_IMPACT) * 8);
        this.impactGlowMesh.scale.setScalar(pulse);
      }
    }

    // APHE detonation core flash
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

    // Overpressure shockwave expansion pulse
    if (this.shockwaveMesh && shot.overpressureRadiusM) {
      if (elapsedSec >= T_IMPACT) {
        this.shockwaveMesh.visible = true;
        const dt = elapsedSec - T_IMPACT;
        const cycle = (dt % 2.2) / 2.2;
        const eased = 1 - Math.pow(1 - Math.min(1, cycle * 1.4), 3);
        const maxR = Math.min(4.8, shot.overpressureRadiusM);
        this.shockwaveMesh.scale.setScalar(Math.max(0.15, eased * maxR));
        const mat = this.shockwaveMesh.material as THREE.MeshBasicMaterial;
        mat.opacity = Math.max(0.05, 0.28 * (1 - cycle * 0.82));
      } else {
        this.shockwaveMesh.visible = false;
      }
    }

    // Dynamically trigger Yellow / Red / Black-Red-Rim damage on each X-Ray module at its exact hitTimeSec!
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
