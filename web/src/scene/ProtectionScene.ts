import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type {
  BallisticsData,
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

export class ProtectionScene {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private loader = new GLTFLoader();
  private callbacks: SceneCallbacks;

  // Groups for the loaded vehicle
  private vehicleRoot = new THREE.Group();
  private visualGroup: THREE.Group | null = null;
  private xrayGroup: THREE.Group | null = null;
  private collisionGroup: THREE.Group | null = null;
  private fxGroup = new THREE.Group();
  private hoverMarkerGroup = new THREE.Group();

  private collisionEntries: RaycastMeshEntry[] = [];
  private collisionMeshMap = new Map<string, THREE.Mesh>();
  private dmData: VehicleDmData | null = null;
  private ballistics: BallisticsData | null = null;
  private currentShell: ShellData | null = null;
  private distanceM = 500;
  private viewMode: ViewMode = 'analysis';
  private hideExternalArmor = false;
  private showInternalXray = true;

  private hoveredMesh: THREE.Mesh | null = null;
  private damagedHighlightNames = new Map<string, 'destroyed' | 'critical' | 'damaged'>();

  // Animated FX state (overpressure shockwave pulse + impact ring)
  private shockwaveMesh: THREE.Mesh | null = null;
  private shockwaveMaxRadius = 0;
  private shockwaveStart = 0;

  // Pointer tracking to distinguish click vs orbit drag
  private pointerDownPos = { x: 0, y: 0 };
  private isPointerDown = false;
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
    this.scene.background = new THREE.Color(0x0d1218);
    this.scene.fog = new THREE.FogExp2(0x0d1218, 0.022);

    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    this.camera = new THREE.PerspectiveCamera(42, w / h, 0.1, 150);
    this.camera.position.set(6.2, 3.1, 5.8);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 2.4;
    this.controls.maxDistance = 24;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.target.set(0.3, 1.35, 0);

    // Hangar lighting
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.95);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfff7ed, 1.65);
    keyLight.position.set(9, 14, 8);
    this.scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0x7dd3fc, 0.75);
    fillLight.position.set(-10, 6, -9);
    this.scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xfbbf24, 0.45);
    rimLight.position.set(-4, 5, 11);
    this.scene.add(rimLight);

    // Hangar floor + tactical grid
    const grid = new THREE.GridHelper(26, 26, 0x334155, 0x1e293b);
    grid.position.y = -0.01;
    this.scene.add(grid);

    const floorGeo = new THREE.CircleGeometry(14, 48);
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x111720,
      roughness: 0.92,
      metalness: 0.1,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.02;
    this.scene.add(floor);

    this.scene.add(this.vehicleRoot);
    this.scene.add(this.fxGroup);
    this.scene.add(this.hoverMarkerGroup);

    // Hover impact reticle
    const ringGeo = new THREE.RingGeometry(0.055, 0.095, 24);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x22c55e,
      side: THREE.DoubleSide,
      depthTest: false,
      transparent: true,
      opacity: 0.95,
    });
    this.impactRing = new THREE.Mesh(ringGeo, ringMat);
    this.impactRing.renderOrder = 999;
    this.impactRing.visible = false;
    this.hoverMarkerGroup.add(this.impactRing);

    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0.4, 0),
    ]);
    const lineMat = new THREE.LineBasicMaterial({ color: 0xfef08a, depthTest: false });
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
    dom.addEventListener('pointerup', this.onPointerUp);
    dom.addEventListener('pointerleave', this.onPointerLeave);
    window.addEventListener('resize', this.onResize);
  }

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

  private onPointerDown = (ev: PointerEvent) => {
    if (ev.button !== 0) return;
    this.isPointerDown = true;
    this.pointerDownPos = { x: ev.clientX, y: ev.clientY };
  };

  private onPointerUp = (ev: PointerEvent) => {
    if (ev.button !== 0 || !this.isPointerDown) return;
    this.isPointerDown = false;
    const dx = ev.clientX - this.pointerDownPos.x;
    const dy = ev.clientY - this.pointerDownPos.y;
    // Only fire on crisp click (drag distance < 5px)
    if (Math.hypot(dx, dy) < 5 && this.dmData && this.ballistics && this.currentShell) {
      const { origin, dir } = this.getRayFromEvent(ev);
      const res = simulateShot(
        origin,
        dir,
        this.getActiveEntries(),
        this.dmData,
        this.currentShell,
        this.distanceM,
        this.ballistics,
      );
      if (res) {
        this.renderShotFX(res);
        this.callbacks.onShot(res);
      }
    }
  };

  private onPointerLeave = () => {
    this.isPointerDown = false;
    this.impactRing.visible = false;
    this.normalLine.visible = false;
    this.setHoveredMesh(null);
    this.callbacks.onHover(null);
  };

  private onPointerMove = (ev: PointerEvent) => {
    if (this.isPointerDown) return;
    const now = performance.now();
    if (now - this.lastHoverTime < 22) return;
    this.lastHoverTime = now;

    if (!this.dmData || !this.ballistics || !this.currentShell) return;
    const { origin, dir } = this.getRayFromEvent(ev);
    const info = evaluateHoverPoint(
      origin,
      dir,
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

    // Update hover reticle color based on penetration prediction
    const p = new THREE.Vector3(...info.worldPoint);
    const n = new THREE.Vector3(...info.worldNormal).normalize();
    this.impactRing.position.copy(p).addScaledVector(n, 0.015);
    this.impactRing.lookAt(p.clone().add(n));
    const mat = this.impactRing.material as THREE.MeshBasicMaterial;
    const colorMap: Record<HoverInfo['prediction'], number> = {
      penetrate: 0x22c55e,
      marginal: 0xf59e0b,
      ricochet: 0x38bdf8,
      non_pen: 0xef4444,
      overpressure: 0xf97316,
    };
    mat.color.setHex(colorMap[info.prediction]);
    this.impactRing.visible = true;

    const linePts = [p.clone(), p.clone().addScaledVector(n, 0.35)];
    this.normalLine.geometry.setFromPoints(linePts);
    this.normalLine.visible = true;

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
    if (this.hoveredMesh && (this.viewMode === 'armor' || this.viewMode === 'analysis')) {
      const m = this.hoveredMesh.material as THREE.MeshStandardMaterial;
      if (m.emissive) m.emissive.setHex(0x3b2f0b);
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
    this.applyVisibilityAndMaterials();
  }

  public setHideExternalArmor(hide: boolean) {
    this.hideExternalArmor = hide;
    this.applyVisibilityAndMaterials();
  }

  public setShowInternalXray(show: boolean) {
    this.showInternalXray = show;
    this.applyVisibilityAndMaterials();
  }

  public clearShotFX() {
    while (this.fxGroup.children.length > 0) {
      const c = this.fxGroup.children.pop()!;
      this.fxGroup.remove(c);
    }
    this.shockwaveMesh = null;
    this.damagedHighlightNames.clear();
    this.applyVisibilityAndMaterials();
  }

  public resetCamera() {
    if (!this.dmData) return;
    const bb = this.dmData.bbox;
    const cx = (bb[0] + bb[3]) * 0.5;
    const cy = (bb[1] + bb[4]) * 0.5;
    const cz = (bb[2] + bb[5]) * 0.5;
    this.controls.target.set(cx, cy, cz);
    this.camera.position.set(cx + 5.8, cy + 1.8, cz + 5.4);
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
        this.camera.position.set(cx + 7.4, cy + 0.6, cz);
        break;
      case 'rear':
        this.camera.position.set(cx - 7.4, cy + 0.8, cz);
        break;
      case 'side':
        this.camera.position.set(cx, cy + 0.7, cz + 7.6);
        break;
      case 'top':
        this.camera.position.set(cx + 1.8, cy + 8.5, cz + 1.8);
        break;
      case 'iso':
      default:
        this.camera.position.set(cx + 5.8, cy + 1.8, cz + 5.4);
        break;
    }
    this.controls.update();
  }

  public async loadVehicle(dm: VehicleDmData) {
    this.clearShotFX();
    this.dmData = dm;
    this.collisionEntries = [];
    this.collisionMeshMap.clear();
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

    // 1. Visual Outer Model (clean metallic olive/feldgrau/tan hangar paint per nation)
    const paintColor =
      dm.nation === 'germany' ? 0x5c6368 : dm.id.includes('m1a2') ? 0xb59c76 : 0x566347;
    const visMat = new THREE.MeshStandardMaterial({
      color: paintColor,
      roughness: 0.62,
      metalness: 0.25,
      side: THREE.DoubleSide,
    });
    const visGhostMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      roughness: 0.5,
      metalness: 0.1,
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
      side: THREE.FrontSide,
    });

    this.visualGroup = visGltf.scene;
    this.visualGroup.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        m.geometry.computeVertexNormals();
        m.userData.solidMat = visMat;
        m.userData.ghostMat = visGhostMat;
        m.material = visMat;
      }
    });
    this.vehicleRoot.add(this.visualGroup);

    // 2. X-Ray High-Detail Internal Modules
    this.xrayGroup = xrGltf.scene;
    this.xrayGroup.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        m.geometry.computeVertexNormals();
        const nl = m.name.toLowerCase();
        let color = 0x64748b;
        if (nl.includes('commander') || nl.includes('gunner') || nl.includes('driver') || nl.includes('loader') || nl.includes('machine_gunner')) {
          color = 0xf59e0b;
        } else if (nl.includes('ammo')) {
          color = 0xef4444;
        } else if (nl.includes('engine') || nl.includes('transmission') || nl.includes('radiator')) {
          color = 0x8b5cf6;
        } else if (nl.includes('fuel')) {
          color = 0x10b981;
        } else if (nl.includes('composite')) {
          color = 0x38bdf8;
        } else if (nl.includes('breech') || nl.includes('drive_') || nl.includes('optic') || nl.includes('fire_control')) {
          color = 0x06b6d4;
        }
        m.material = new THREE.MeshStandardMaterial({
          color,
          roughness: 0.4,
          metalness: 0.3,
          emissive: color,
          emissiveIntensity: 0.18,
          side: THREE.DoubleSide,
        });
      }
    });
    this.vehicleRoot.add(this.xrayGroup);

    // 3. Collision / DM Meshes (each CollNode retains its exact DM metadata!)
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
        m.material = new THREE.MeshStandardMaterial({
          color: getArmorHeatmapColor(meta.thicknessMm, meta.category),
          roughness: 0.55,
          metalness: 0.15,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1,
        });
      }
    });
    this.vehicleRoot.add(this.collisionGroup);

    this.applyVisibilityAndMaterials();
    this.resetCamera();
  }

  private applyVisibilityAndMaterials() {
    if (!this.visualGroup || !this.xrayGroup || !this.collisionGroup) return;

    const mode = this.viewMode;

    // Visual outer mesh handling
    if (mode === 'visual') {
      this.visualGroup.visible = true;
      this.visualGroup.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).material = o.userData.solidMat;
      });
    } else if (mode === 'xray') {
      this.visualGroup.visible = true;
      this.visualGroup.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).material = o.userData.ghostMat;
      });
    } else {
      this.visualGroup.visible = false;
    }

    // X-Ray high-detail internal modules
    this.xrayGroup.visible = mode === 'xray' || (mode === 'analysis' && this.showInternalXray);

    // Collision / DM nodes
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
      const isInternal = !isArmorPlate;
      const mat = mesh.material as THREE.MeshStandardMaterial;

      if (mode === 'visual') {
        // Keep collision invisible visually, still raycastable by Three.js Raycaster!
        mesh.visible = false;
        continue;
      }

      if (mode === 'xray') {
        // Show damaged DM internals brightly; otherwise let xray.glb shine
        const dmgStatus = this.damagedHighlightNames.get(meta.name);
        if (dmgStatus) {
          mesh.visible = true;
          mat.color.setHex(dmgStatus === 'destroyed' ? 0xef4444 : dmgStatus === 'critical' ? 0xf97316 : 0xfacc15);
          mat.emissive.setHex(dmgStatus === 'destroyed' ? 0x991b1b : 0x7c2d12);
          mat.transparent = false;
          mat.opacity = 1.0;
          mat.depthWrite = true;
        } else {
          mesh.visible = false;
        }
        continue;
      }

      if (mode === 'armor') {
        if (isInternal) {
          mesh.visible = false;
          continue;
        }
        if (this.hideExternalArmor && (meta.hidableInViewer || meta.category === 'external')) {
          mesh.visible = false;
          continue;
        }
        mesh.visible = true;
        mat.color.setHex(getArmorHeatmapColor(meta.thicknessMm, meta.category));
        mat.emissive.setHex(0x000000);
        mat.transparent = false;
        mat.opacity = 1.0;
        mat.depthWrite = true;
        continue;
      }

      // Mode === 'analysis': Translucent armor shell + vivid internal modules & damaged highlights!
      if (isArmorPlate) {
        if (this.hideExternalArmor && (meta.hidableInViewer || meta.category === 'external')) {
          mesh.visible = false;
          continue;
        }
        mesh.visible = true;
        mat.color.setHex(getArmorHeatmapColor(meta.thicknessMm, meta.category));
        mat.emissive.setHex(0x000000);
        mat.transparent = true;
        mat.opacity = this.showInternalXray ? 0.36 : 0.85;
        mat.depthWrite = !this.showInternalXray;
      } else {
        const dmgStatus = this.damagedHighlightNames.get(meta.name);
        if (dmgStatus) {
          mesh.visible = true;
          mat.color.setHex(dmgStatus === 'destroyed' ? 0xef4444 : dmgStatus === 'critical' ? 0xf97316 : 0xfacc15);
          mat.emissive.setHex(dmgStatus === 'destroyed' ? 0xb91c1c : 0x9a3412);
          mat.transparent = false;
          mat.opacity = 1.0;
          mat.depthWrite = true;
        } else {
          mesh.visible = !this.showInternalXray;
          mat.color.setHex(getInternalModuleColor(meta.category));
          mat.emissive.setHex(0x000000);
          mat.transparent = false;
          mat.opacity = 0.9;
          mat.depthWrite = true;
        }
      }
    }
  }

  private renderShotFX(res: ShotSimulationResult) {
    this.clearShotFX();

    // Highlight damaged DM modules directly inside the 3D tank!
    for (const dm of res.damagedModules) {
      this.damagedHighlightNames.set(dm.node.name, dm.status);
    }
    this.applyVisibilityAndMaterials();

    const colorByKind: Record<ShotSimulationResult['rays'][number]['kind'], number> = {
      incoming: 0xfef08a,
      penetrating: 0x22c55e,
      ricochet: 0x38bdf8,
      spall: 0xf97316,
      aphe: 0xef4444,
      overpressure: 0xff5500,
    };

    for (const r of res.rays) {
      const p0 = new THREE.Vector3(...r.from);
      const p1 = new THREE.Vector3(...r.to);

      if (r.kind === 'incoming' || r.kind === 'penetrating' || r.kind === 'ricochet') {
        // Thick glowing cylinder beam for primary shell trajectory
        const dist = p0.distanceTo(p1);
        if (dist > 0.01) {
          const cylGeo = new THREE.CylinderGeometry(0.018, 0.018, dist, 8);
          const cylMat = new THREE.MeshBasicMaterial({
            color: colorByKind[r.kind],
            transparent: true,
            opacity: 0.92,
            depthTest: false,
          });
          const cyl = new THREE.Mesh(cylGeo, cylMat);
          cyl.position.copy(p0).add(p1).multiplyScalar(0.5);
          cyl.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), p1.clone().sub(p0).normalize());
          cyl.renderOrder = 950;
          this.fxGroup.add(cyl);
        }
      } else {
        const geo = new THREE.BufferGeometry().setFromPoints([p0, p1]);
        const mat = new THREE.LineBasicMaterial({
          color: colorByKind[r.kind],
          transparent: true,
          opacity: r.kind === 'overpressure' ? 0.95 : 0.78,
          depthTest: false,
        });
        const line = new THREE.Line(geo, mat);
        line.renderOrder = 940;
        this.fxGroup.add(line);
      }
    }

    // Impact flash sphere
    const impMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.085, 16, 16),
      new THREE.MeshBasicMaterial({ color: 0xfef08a, depthTest: false }),
    );
    impMesh.position.set(...res.impactPoint);
    impMesh.renderOrder = 980;
    this.fxGroup.add(impMesh);

    // APHE internal explosion core
    if (res.apheDetonationPoint) {
      const core = new THREE.Mesh(
        new THREE.SphereGeometry(0.22, 18, 18),
        new THREE.MeshBasicMaterial({
          color: 0xff3b00,
          transparent: true,
          opacity: 0.8,
          depthTest: false,
        }),
      );
      core.position.set(...res.apheDetonationPoint);
      core.renderOrder = 970;
      this.fxGroup.add(core);
    }

    // Chemical Overpressure expanding shockwave sphere!
    if (res.overpressureCenter && res.overpressureRadiusM && res.overpressureRadiusM > 0) {
      const sw = new THREE.Mesh(
        new THREE.SphereGeometry(1, 28, 20),
        new THREE.MeshBasicMaterial({
          color: 0xff5a1f,
          transparent: true,
          opacity: 0.24,
          wireframe: false,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      sw.position.set(...res.overpressureCenter);
      sw.scale.setScalar(0.2);
      sw.renderOrder = 920;
      this.fxGroup.add(sw);
      this.shockwaveMesh = sw;
      this.shockwaveMaxRadius = Math.min(4.8, res.overpressureRadiusM);
      this.shockwaveStart = performance.now();
    }
  }

  private animate = () => {
    if (this.disposed) return;
    this.animFrameId = requestAnimationFrame(this.animate);
    this.controls.update();

    // Animate Overpressure shockwave expansion pulse
    if (this.shockwaveMesh && this.shockwaveMaxRadius > 0) {
      const elapsed = (performance.now() - this.shockwaveStart) / 1000;
      const cycle = (elapsed % 2.4) / 2.4; // smooth repeating pulse
      const eased = 1 - Math.pow(1 - Math.min(1, cycle * 1.4), 3);
      const r = Math.max(0.15, eased * this.shockwaveMaxRadius);
      this.shockwaveMesh.scale.setScalar(r);
      const mat = this.shockwaveMesh.material as THREE.MeshBasicMaterial;
      mat.opacity = Math.max(0.05, 0.28 * (1 - cycle * 0.8));
    }

    this.renderer.render(this.scene, this.camera);
  };

  public dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.animFrameId);
    const dom = this.renderer.domElement;
    dom.removeEventListener('pointermove', this.onPointerMove);
    dom.removeEventListener('pointerdown', this.onPointerDown);
    dom.removeEventListener('pointerup', this.onPointerUp);
    dom.removeEventListener('pointerleave', this.onPointerLeave);
    window.removeEventListener('resize', this.onResize);
    this.controls.dispose();
    this.renderer.dispose();
    if (dom.parentElement === this.container) {
      this.container.removeChild(dom);
    }
  }
}
