import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import type { BallisticsData, DmNodeMeta, MountPart, VehicleDmData } from '../../src/types.ts';
import { type BvhNodeInput, type BvhScene, createBvhScene, updateBvhSceneTransforms } from '../../src/sim/bvh.ts';
import type { RaycastMeshEntry } from '../../src/sim/ballistics.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PUBLIC_DATA_DIR = path.resolve(__dirname, '../../public/data');

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
}

interface GltfJson {
  accessors: GltfAccessor[];
  bufferViews: GltfBufferView[];
  meshes: {
    name?: string;
    primitives: {
      attributes: Record<string, number>;
      indices?: number;
      mode?: number;
    }[];
  }[];
  nodes: {
    name?: string;
    mesh?: number;
  }[];
}

function parseGlbMeshes(glbPath: string): Map<string, { positions: Float32Array; indices: Uint32Array | null }> {
  const buf = fs.readFileSync(glbPath);
  const magic = buf.readUInt32LE(0);
  if (magic !== 0x46546c67) {
    throw new Error(`非法 GLB 文件头: ${glbPath}`);
  }
  const jsonLen = buf.readUInt32LE(12);
  const jsonType = buf.readUInt32LE(16);
  if (jsonType !== 0x4e4f534a) {
    throw new Error(`缺少 GLB JSON chunk: ${glbPath}`);
  }
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf-8')) as GltfJson;

  const binHeaderOffset = 20 + jsonLen;
  const binLen = buf.readUInt32LE(binHeaderOffset);
  const binType = buf.readUInt32LE(binHeaderOffset + 4);
  if (binType !== 0x004e4942) {
    throw new Error(`缺少 GLB BIN chunk: ${glbPath}`);
  }
  const binOffset = binHeaderOffset + 8;
  const binBuf = buf.subarray(binOffset, binOffset + binLen);

  const readVec3Positions = (accessorIdx: number): Float32Array => {
    const acc = gltf.accessors[accessorIdx];
    const bv = gltf.bufferViews[acc.bufferView!];
    const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : 12;
    const out = new Float32Array(acc.count * 3);
    for (let i = 0; i < acc.count; i++) {
      const off = start + i * stride;
      out[i * 3] = binBuf.readFloatLE(off);
      out[i * 3 + 1] = binBuf.readFloatLE(off + 4);
      out[i * 3 + 2] = binBuf.readFloatLE(off + 8);
    }
    return out;
  };

  const readIndices = (accessorIdx: number): Uint32Array => {
    const acc = gltf.accessors[accessorIdx];
    const bv = gltf.bufferViews[acc.bufferView!];
    const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const compSize = acc.componentType === 5125 ? 4 : acc.componentType === 5123 ? 2 : 1;
    const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : compSize;
    const out = new Uint32Array(acc.count);
    for (let i = 0; i < acc.count; i++) {
      const off = start + i * stride;
      if (acc.componentType === 5125) {
        out[i] = binBuf.readUInt32LE(off);
      } else if (acc.componentType === 5123) {
        out[i] = binBuf.readUInt16LE(off);
      } else {
        out[i] = binBuf.readUInt8(off);
      }
    }
    return out;
  };

  const result = new Map<string, { positions: Float32Array; indices: Uint32Array | null }>();
  for (const node of gltf.nodes) {
    if (node.mesh === undefined || !node.name) continue;
    const mesh = gltf.meshes[node.mesh];
    if (!mesh || mesh.primitives.length === 0) continue;
    const prim = mesh.primitives[0];
    const posIdx = prim.attributes.POSITION;
    if (posIdx === undefined) continue;
    const positions = readVec3Positions(posIdx);
    const indices = prim.indices !== undefined ? readIndices(prim.indices) : null;
    result.set(node.name, { positions, indices });
  }
  return result;
}

export interface VehicleTestRig {
  dmData: VehicleDmData;
  vehicleRoot: THREE.Group;
  hullRoot: THREE.Group;
  turretPivotGroup: THREE.Group;
  gunPivotGroup: THREE.Group;
  entries: RaycastMeshEntry[];
  entryByName: Map<string, RaycastMeshEntry>;
  bvhScene: BvhScene;
  setPose: (yawDeg: number, pitchDeg: number) => void;
}

export function loadBallisticsData(): BallisticsData {
  return JSON.parse(
    fs.readFileSync(path.join(PUBLIC_DATA_DIR, 'ballistics.json'), 'utf-8'),
  ) as BallisticsData;
}

export function loadVehicleTestRig(vehicleId: string): VehicleTestRig {
  const dmData = JSON.parse(
    fs.readFileSync(path.join(PUBLIC_DATA_DIR, vehicleId, 'dm.json'), 'utf-8'),
  ) as VehicleDmData;
  const rawMeshes = parseGlbMeshes(path.join(PUBLIC_DATA_DIR, vehicleId, 'collision.glb'));

  const turretPivot = dmData.articulation?.turretPivot ?? [0, 0, 0];
  const gunPivot = dmData.articulation?.gunPivot ?? [0, 0, 0];

  const vehicleRoot = new THREE.Group();
  const hullRoot = new THREE.Group();
  const turretPivotGroup = new THREE.Group();
  const gunPivotGroup = new THREE.Group();

  turretPivotGroup.position.set(turretPivot[0], turretPivot[1], turretPivot[2]);
  gunPivotGroup.position.set(
    gunPivot[0] - turretPivot[0],
    gunPivot[1] - turretPivot[1],
    gunPivot[2] - turretPivot[2],
  );
  turretPivotGroup.add(gunPivotGroup);
  vehicleRoot.add(hullRoot, turretPivotGroup);

  const sharedMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
  const entries: RaycastMeshEntry[] = [];
  const entryByName = new Map<string, RaycastMeshEntry>();
  const bvhInputs: BvhNodeInput[] = [];

  for (const [name, geomData] of rawMeshes.entries()) {
    const meta: DmNodeMeta | undefined = dmData.nodes[name];
    if (!meta) continue;

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(geomData.positions, 3));
    if (geomData.indices) {
      geom.setIndex(new THREE.BufferAttribute(geomData.indices, 1));
    }
    geom.computeVertexNormals();
    geom.computeBoundingBox();

    const mesh = new THREE.Mesh(geom, sharedMat);
    mesh.name = name;
    mesh.userData.dmMeta = meta;

    const mountPart: MountPart = meta.mountPart ?? 'hull';
    if (mountPart === 'gun') {
      mesh.position.set(-gunPivot[0], -gunPivot[1], -gunPivot[2]);
      gunPivotGroup.add(mesh);
    } else if (mountPart === 'turret') {
      mesh.position.set(-turretPivot[0], -turretPivot[1], -turretPivot[2]);
      turretPivotGroup.add(mesh);
    } else {
      hullRoot.add(mesh);
    }

    const entry: RaycastMeshEntry = { mesh, meta };
    entries.push(entry);
    entryByName.set(name, entry);
  }

  vehicleRoot.updateMatrixWorld(true);

  for (const { mesh, meta } of entries) {
    const geomData = rawMeshes.get(meta.name)!;
    bvhInputs.push({
      meta,
      positions: geomData.positions,
      indices: geomData.indices,
      matrixWorld: mesh.matrixWorld.elements,
    });
  }

  const bvhScene = createBvhScene(bvhInputs, true);

  const setPose = (yawDeg: number, pitchDeg: number): void => {
    turretPivotGroup.rotation.y = -THREE.MathUtils.degToRad(yawDeg);
    gunPivotGroup.rotation.z = THREE.MathUtils.degToRad(pitchDeg);
    vehicleRoot.updateMatrixWorld(true);

    const matrices: ArrayLike<number>[] = bvhScene.instances.map((inst) => {
      const entry = entryByName.get(inst.name);
      return entry ? entry.mesh.matrixWorld.elements : inst.matrixWorld;
    });
    updateBvhSceneTransforms(bvhScene, matrices, true);
  };

  return {
    dmData,
    vehicleRoot,
    hullRoot,
    turretPivotGroup,
    gunPivotGroup,
    entries,
    entryByName,
    bvhScene,
    setPose,
  };
}

export function buildPerspectiveCameraParams(
  camPos: [number, number, number],
  target: [number, number, number],
  viewW = 1280,
  viewH = 720,
): {
  cameraMatrixWorld: Float32Array;
  projectionMatrixInverse: Float32Array;
  rectX0: number;
  rectY0: number;
  rectW: number;
  rectH: number;
  viewW: number;
  viewH: number;
  cameraPos: [number, number, number];
} {
  const cam = new THREE.PerspectiveCamera(42, viewW / viewH, 0.1, 150);
  cam.position.set(camPos[0], camPos[1], camPos[2]);
  cam.lookAt(target[0], target[1], target[2]);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  const invProj = cam.projectionMatrix.clone().invert();
  return {
    cameraMatrixWorld: new Float32Array(cam.matrixWorld.elements),
    projectionMatrixInverse: new Float32Array(invProj.elements),
    rectX0: Math.round(viewW * 0.25),
    rectY0: Math.round(viewH * 0.2),
    rectW: Math.round(viewW * 0.5),
    rectH: Math.round(viewH * 0.6),
    viewW,
    viewH,
    cameraPos: camPos,
  };
}
