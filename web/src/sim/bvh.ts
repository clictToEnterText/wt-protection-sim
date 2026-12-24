import type { DmNodeMeta } from '../types';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface BlasTree {
  positions: Float32Array;
  indices: Uint32Array;
  triCount: number;
  triOrder: Uint32Array;
  nodeBounds: Float32Array; // 6 floats per node: minX, minY, minZ, maxX, maxY, maxZ
  nodeLeft: Int32Array; // internal: left child; leaf: start offset in triOrder
  nodeRight: Int32Array; // internal: right child; leaf: -1
  nodeCount: Int32Array; // internal: 0; leaf: tri count (> 0)
  bvhNodeCount: number;
  localMin: [number, number, number];
  localMax: [number, number, number];
}

export interface BvhNodeInstance {
  name: string;
  meta: DmNodeMeta;
  blas: BlasTree;
  matrixWorld: Float32Array;
  invMatrixWorld: Float32Array;
  worldMinX: number;
  worldMinY: number;
  worldMinZ: number;
  worldMaxX: number;
  worldMaxY: number;
  worldMaxZ: number;
}

export interface TlasTree {
  instances: BvhNodeInstance[];
  order: Uint32Array;
  nodeBounds: Float32Array;
  nodeLeft: Int32Array;
  nodeRight: Int32Array;
  nodeCount: Int32Array;
  bvhNodeCount: number;
}

export interface BvhScene {
  instances: BvhNodeInstance[];
  nameToIndex: Map<string, number>;
  tlas: TlasTree;
}

export interface BvhSolidIntervalHit {
  entryPoint: Vec3;
  exitPoint: Vec3;
  entryNormal: Vec3;
  entryDist: number;
  exitDist: number;
  chordMm: number;
  meta: DmNodeMeta;
}

export interface BvhNodeInput {
  meta: DmNodeMeta;
  positions: Float32Array;
  indices?: Uint32Array | Uint16Array | null;
  matrixWorld?: ArrayLike<number>;
}

const MAX_LEAF_TRIS = 4;
const MAX_LEAF_INSTS = 2;
const RAY_T_MIN = 0.002;
const SEAM_DEDUP_DIST = 0.002;
const EPS = 1e-8;
const BARY_EPS = 0;

function isVolumetricCompositeNode(node: DmNodeMeta): boolean {
  if (node.category !== 'composite') return false;
  if (node.thicknessMm <= 25 && !node.variableThickness) return false;
  const ac = (node.armorClass || '').toLowerCase();
  if (
    (ac.includes('rha') || ac.includes('cha') || ac.includes('structural')) &&
    !node.variableThickness &&
    node.thicknessMm < 50
  ) {
    return false;
  }
  return true;
}

function isArmorPlateNode(meta: DmNodeMeta): boolean {
  return (
    meta.category === 'armor' ||
    meta.category === 'composite' ||
    meta.category === 'external' ||
    meta.category === 'spall_liner'
  );
}

/**
 * Invert a column-major 4x4 matrix (`m` -> `out`). Falls back to identity if singular.
 */
export function invertMatrix4(out: Float32Array, m: ArrayLike<number>): boolean {
  const n11 = m[0], n21 = m[1], n31 = m[2], n41 = m[3];
  const n12 = m[4], n22 = m[5], n32 = m[6], n42 = m[7];
  const n13 = m[8], n23 = m[9], n33 = m[10], n43 = m[11];
  const n14 = m[12], n24 = m[13], n34 = m[14], n44 = m[15];

  const t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43 - n23 * n32 * n44 + n22 * n33 * n44;
  const t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43 + n13 * n32 * n44 - n12 * n33 * n44;
  const t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43 - n13 * n22 * n44 + n12 * n23 * n44;
  const t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34;

  const det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14;
  if (Math.abs(det) < 1e-14) {
    out.fill(0);
    out[0] = 1;
    out[5] = 1;
    out[10] = 1;
    out[15] = 1;
    return false;
  }

  const detInv = 1 / det;
  out[0] = t11 * detInv;
  out[1] = (n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44 - n21 * n33 * n44) * detInv;
  out[2] = (n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44 + n21 * n32 * n44) * detInv;
  out[3] = (n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43 - n21 * n32 * n43) * detInv;

  out[4] = t12 * detInv;
  out[5] = (n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44 + n11 * n33 * n44) * detInv;
  out[6] = (n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44 - n11 * n32 * n44) * detInv;
  out[7] = (n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43 + n11 * n32 * n43) * detInv;

  out[8] = t13 * detInv;
  out[9] = (n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44 - n11 * n23 * n44) * detInv;
  out[10] = (n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44 + n11 * n22 * n44) * detInv;
  out[11] = (n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43 - n11 * n22 * n43) * detInv;

  out[12] = t14 * detInv;
  out[13] = (n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34 + n11 * n23 * n34) * detInv;
  out[14] = (n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34 - n11 * n22 * n34) * detInv;
  out[15] = (n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33 + n11 * n22 * n33) * detInv;
  return true;
}

/**
 * Build a static local-space Bottom-Level Acceleration Structure (BLAS) over triangles of one node.
 */
export function buildNodeBlas(
  positions: Float32Array,
  indicesInput?: Uint32Array | Uint16Array | null,
): BlasTree {
  const vertCount = Math.floor(positions.length / 3);
  let indices: Uint32Array;
  if (indicesInput && indicesInput.length >= 3) {
    indices = indicesInput instanceof Uint32Array ? indicesInput : new Uint32Array(indicesInput);
  } else {
    const usable = vertCount - (vertCount % 3);
    indices = new Uint32Array(usable);
    for (let i = 0; i < usable; i++) indices[i] = i;
  }

  const triCount = Math.floor(indices.length / 3);
  if (triCount === 0 || vertCount === 0) {
    return {
      positions,
      indices,
      triCount: 0,
      triOrder: new Uint32Array(0),
      nodeBounds: new Float32Array(0),
      nodeLeft: new Int32Array(0),
      nodeRight: new Int32Array(0),
      nodeCount: new Int32Array(0),
      bvhNodeCount: 0,
      localMin: [0, 0, 0],
      localMax: [0, 0, 0],
    };
  }

  const triBounds = new Float32Array(triCount * 6);
  const triCentroids = new Float32Array(triCount * 3);
  const triOrder = new Uint32Array(triCount);

  let gMinX = Infinity, gMinY = Infinity, gMinZ = Infinity;
  let gMaxX = -Infinity, gMaxY = -Infinity, gMaxZ = -Infinity;

  for (let t = 0; t < triCount; t++) {
    triOrder[t] = t;
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;

    const x0 = positions[i0], y0 = positions[i0 + 1], z0 = positions[i0 + 2];
    const x1 = positions[i1], y1 = positions[i1 + 1], z1 = positions[i1 + 2];
    const x2 = positions[i2], y2 = positions[i2 + 1], z2 = positions[i2 + 2];

    const minX = Math.min(x0, x1, x2);
    const minY = Math.min(y0, y1, y2);
    const minZ = Math.min(z0, z1, z2);
    const maxX = Math.max(x0, x1, x2);
    const maxY = Math.max(y0, y1, y2);
    const maxZ = Math.max(z0, z1, z2);

    const bBase = t * 6;
    triBounds[bBase] = minX;
    triBounds[bBase + 1] = minY;
    triBounds[bBase + 2] = minZ;
    triBounds[bBase + 3] = maxX;
    triBounds[bBase + 4] = maxY;
    triBounds[bBase + 5] = maxZ;

    const cBase = t * 3;
    triCentroids[cBase] = (minX + maxX) * 0.5;
    triCentroids[cBase + 1] = (minY + maxY) * 0.5;
    triCentroids[cBase + 2] = (minZ + maxZ) * 0.5;

    if (minX < gMinX) gMinX = minX;
    if (minY < gMinY) gMinY = minY;
    if (minZ < gMinZ) gMinZ = minZ;
    if (maxX > gMaxX) gMaxX = maxX;
    if (maxY > gMaxY) gMaxY = maxY;
    if (maxZ > gMaxZ) gMaxZ = maxZ;
  }

  const maxNodes = Math.max(1, triCount * 2);
  const nodeBounds = new Float32Array(maxNodes * 6);
  const nodeLeft = new Int32Array(maxNodes);
  const nodeRight = new Int32Array(maxNodes);
  const nodeCount = new Int32Array(maxNodes);
  let nextNodeIdx = 0;

  const buildSubtree = (start: number, end: number): number => {
    const nodeIdx = nextNodeIdx++;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

    for (let i = start; i < end; i++) {
      const t = triOrder[i];
      const bBase = t * 6;
      if (triBounds[bBase] < minX) minX = triBounds[bBase];
      if (triBounds[bBase + 1] < minY) minY = triBounds[bBase + 1];
      if (triBounds[bBase + 2] < minZ) minZ = triBounds[bBase + 2];
      if (triBounds[bBase + 3] > maxX) maxX = triBounds[bBase + 3];
      if (triBounds[bBase + 4] > maxY) maxY = triBounds[bBase + 4];
      if (triBounds[bBase + 5] > maxZ) maxZ = triBounds[bBase + 5];

      const cBase = t * 3;
      const cx = triCentroids[cBase];
      const cy = triCentroids[cBase + 1];
      const cz = triCentroids[cBase + 2];
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    const nb = nodeIdx * 6;
    nodeBounds[nb] = minX;
    nodeBounds[nb + 1] = minY;
    nodeBounds[nb + 2] = minZ;
    nodeBounds[nb + 3] = maxX;
    nodeBounds[nb + 4] = maxY;
    nodeBounds[nb + 5] = maxZ;

    const count = end - start;
    if (count <= MAX_LEAF_TRIS) {
      nodeLeft[nodeIdx] = start;
      nodeRight[nodeIdx] = -1;
      nodeCount[nodeIdx] = count;
      return nodeIdx;
    }

    const spanX = cMaxX - cMinX;
    const spanY = cMaxY - cMinY;
    const spanZ = cMaxZ - cMinZ;
    let axis = 0;
    if (spanY > spanX && spanY >= spanZ) axis = 1;
    else if (spanZ > spanX && spanZ >= spanY) axis = 2;

    const cSpan = axis === 0 ? spanX : axis === 1 ? spanY : spanZ;
    let mid = (start + end) >> 1;

    if (cSpan > 1e-6) {
      const splitVal =
        axis === 0 ? (cMinX + cMaxX) * 0.5 : axis === 1 ? (cMinY + cMaxY) * 0.5 : (cMinZ + cMaxZ) * 0.5;
      let i = start;
      let j = end - 1;
      while (i <= j) {
        while (i <= j && triCentroids[triOrder[i] * 3 + axis] < splitVal) i++;
        while (i <= j && triCentroids[triOrder[j] * 3 + axis] >= splitVal) j--;
        if (i < j) {
          const tmp = triOrder[i];
          triOrder[i] = triOrder[j];
          triOrder[j] = tmp;
          i++;
          j--;
        }
      }
      if (i > start && i < end) {
        mid = i;
      }
    }

    nodeCount[nodeIdx] = 0;
    const leftIdx = buildSubtree(start, mid);
    const rightIdx = buildSubtree(mid, end);
    nodeLeft[nodeIdx] = leftIdx;
    nodeRight[nodeIdx] = rightIdx;
    return nodeIdx;
  };

  buildSubtree(0, triCount);

  return {
    positions,
    indices,
    triCount,
    triOrder,
    nodeBounds: nodeBounds.subarray(0, nextNodeIdx * 6),
    nodeLeft: nodeLeft.subarray(0, nextNodeIdx),
    nodeRight: nodeRight.subarray(0, nextNodeIdx),
    nodeCount: nodeCount.subarray(0, nextNodeIdx),
    bvhNodeCount: nextNodeIdx,
    localMin: [gMinX, gMinY, gMinZ],
    localMax: [gMaxX, gMaxY, gMaxZ],
  };
}

function updateInstanceWorldAabb(inst: BvhNodeInstance): void {
  const { blas, matrixWorld } = inst;
  if (blas.triCount === 0) {
    inst.worldMinX = inst.worldMaxX = matrixWorld[12];
    inst.worldMinY = inst.worldMaxY = matrixWorld[13];
    inst.worldMinZ = inst.worldMaxZ = matrixWorld[14];
    return;
  }

  const lMin = blas.localMin;
  const lMax = blas.localMax;
  const cx = (lMin[0] + lMax[0]) * 0.5;
  const cy = (lMin[1] + lMax[1]) * 0.5;
  const cz = (lMin[2] + lMax[2]) * 0.5;
  const ex = (lMax[0] - lMin[0]) * 0.5;
  const ey = (lMax[1] - lMin[1]) * 0.5;
  const ez = (lMax[2] - lMin[2]) * 0.5;

  const m0 = matrixWorld[0], m1 = matrixWorld[1], m2 = matrixWorld[2];
  const m4 = matrixWorld[4], m5 = matrixWorld[5], m6 = matrixWorld[6];
  const m8 = matrixWorld[8], m9 = matrixWorld[9], m10 = matrixWorld[10];

  const wx = m0 * cx + m4 * cy + m8 * cz + matrixWorld[12];
  const wy = m1 * cx + m5 * cy + m9 * cz + matrixWorld[13];
  const wz = m2 * cx + m6 * cy + m10 * cz + matrixWorld[14];

  const rx = Math.abs(m0) * ex + Math.abs(m4) * ey + Math.abs(m8) * ez;
  const ry = Math.abs(m1) * ex + Math.abs(m5) * ey + Math.abs(m9) * ez;
  const rz = Math.abs(m2) * ex + Math.abs(m6) * ey + Math.abs(m10) * ez;

  inst.worldMinX = wx - rx;
  inst.worldMinY = wy - ry;
  inst.worldMinZ = wz - rz;
  inst.worldMaxX = wx + rx;
  inst.worldMaxY = wy + ry;
  inst.worldMaxZ = wz + rz;
}

/**
 * Build a lightweight Top-Level Acceleration Structure (TLAS) over node world AABBs.
 * Typically takes < 0.15ms for <= 500 vehicle collision nodes.
 */
export function buildTlas(instances: BvhNodeInstance[], ignoreHelpers = true): TlasTree {
  const active: number[] = [];
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i];
    if (inst.blas.triCount === 0) continue;
    if (ignoreHelpers && inst.meta.category === 'helper') continue;
    updateInstanceWorldAabb(inst);
    active.push(i);
  }

  const countTotal = active.length;
  if (countTotal === 0) {
    return {
      instances,
      order: new Uint32Array(0),
      nodeBounds: new Float32Array(0),
      nodeLeft: new Int32Array(0),
      nodeRight: new Int32Array(0),
      nodeCount: new Int32Array(0),
      bvhNodeCount: 0,
    };
  }

  const order = new Uint32Array(active);
  const centroids = new Float32Array(instances.length * 3);
  for (let k = 0; k < countTotal; k++) {
    const idx = order[k];
    const inst = instances[idx];
    const cBase = idx * 3;
    centroids[cBase] = (inst.worldMinX + inst.worldMaxX) * 0.5;
    centroids[cBase + 1] = (inst.worldMinY + inst.worldMaxY) * 0.5;
    centroids[cBase + 2] = (inst.worldMinZ + inst.worldMaxZ) * 0.5;
  }

  const maxNodes = Math.max(1, countTotal * 2);
  const nodeBounds = new Float32Array(maxNodes * 6);
  const nodeLeft = new Int32Array(maxNodes);
  const nodeRight = new Int32Array(maxNodes);
  const nodeCount = new Int32Array(maxNodes);
  let nextNodeIdx = 0;

  const buildSubtree = (start: number, end: number): number => {
    const nodeIdx = nextNodeIdx++;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

    for (let i = start; i < end; i++) {
      const idx = order[i];
      const inst = instances[idx];
      if (inst.worldMinX < minX) minX = inst.worldMinX;
      if (inst.worldMinY < minY) minY = inst.worldMinY;
      if (inst.worldMinZ < minZ) minZ = inst.worldMinZ;
      if (inst.worldMaxX > maxX) maxX = inst.worldMaxX;
      if (inst.worldMaxY > maxY) maxY = inst.worldMaxY;
      if (inst.worldMaxZ > maxZ) maxZ = inst.worldMaxZ;

      const cBase = idx * 3;
      const cx = centroids[cBase];
      const cy = centroids[cBase + 1];
      const cz = centroids[cBase + 2];
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    const nb = nodeIdx * 6;
    nodeBounds[nb] = minX;
    nodeBounds[nb + 1] = minY;
    nodeBounds[nb + 2] = minZ;
    nodeBounds[nb + 3] = maxX;
    nodeBounds[nb + 4] = maxY;
    nodeBounds[nb + 5] = maxZ;

    const count = end - start;
    if (count <= MAX_LEAF_INSTS) {
      nodeLeft[nodeIdx] = start;
      nodeRight[nodeIdx] = -1;
      nodeCount[nodeIdx] = count;
      return nodeIdx;
    }

    const spanX = cMaxX - cMinX;
    const spanY = cMaxY - cMinY;
    const spanZ = cMaxZ - cMinZ;
    let axis = 0;
    if (spanY > spanX && spanY >= spanZ) axis = 1;
    else if (spanZ > spanX && spanZ >= spanY) axis = 2;

    const cSpan = axis === 0 ? spanX : axis === 1 ? spanY : spanZ;
    let mid = (start + end) >> 1;

    if (cSpan > 1e-6) {
      const splitVal =
        axis === 0 ? (cMinX + cMaxX) * 0.5 : axis === 1 ? (cMinY + cMaxY) * 0.5 : (cMinZ + cMaxZ) * 0.5;
      let i = start;
      let j = end - 1;
      while (i <= j) {
        while (i <= j && centroids[order[i] * 3 + axis] < splitVal) i++;
        while (i <= j && centroids[order[j] * 3 + axis] >= splitVal) j--;
        if (i < j) {
          const tmp = order[i];
          order[i] = order[j];
          order[j] = tmp;
          i++;
          j--;
        }
      }
      if (i > start && i < end) {
        mid = i;
      }
    }

    nodeCount[nodeIdx] = 0;
    const leftIdx = buildSubtree(start, mid);
    const rightIdx = buildSubtree(mid, end);
    nodeLeft[nodeIdx] = leftIdx;
    nodeRight[nodeIdx] = rightIdx;
    return nodeIdx;
  };

  buildSubtree(0, countTotal);

  return {
    instances,
    order,
    nodeBounds: nodeBounds.subarray(0, nextNodeIdx * 6),
    nodeLeft: nodeLeft.subarray(0, nextNodeIdx),
    nodeRight: nodeRight.subarray(0, nextNodeIdx),
    nodeCount: nodeCount.subarray(0, nextNodeIdx),
    bvhNodeCount: nextNodeIdx,
  };
}

const IDENTITY_M4 = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

/**
 * Create a complete two-level BVH scene (per-node BLAS + initial TLAS).
 */
export function createBvhScene(nodes: BvhNodeInput[], ignoreHelpers = true): BvhScene {
  const instances: BvhNodeInstance[] = [];
  const nameToIndex = new Map<string, number>();

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const blas = buildNodeBlas(n.positions, n.indices);
    const matrixWorld = new Float32Array(16);
    if (n.matrixWorld && n.matrixWorld.length >= 16) {
      matrixWorld.set(n.matrixWorld as ArrayLike<number>);
    } else {
      matrixWorld.set(IDENTITY_M4);
    }
    const invMatrixWorld = new Float32Array(16);
    invertMatrix4(invMatrixWorld, matrixWorld);

    const inst: BvhNodeInstance = {
      name: n.meta.name,
      meta: n.meta,
      blas,
      matrixWorld,
      invMatrixWorld,
      worldMinX: 0,
      worldMinY: 0,
      worldMinZ: 0,
      worldMaxX: 0,
      worldMaxY: 0,
      worldMaxZ: 0,
    };
    updateInstanceWorldAabb(inst);
    nameToIndex.set(inst.name, instances.length);
    instances.push(inst);
  }

  const tlas = buildTlas(instances, ignoreHelpers);
  return { instances, nameToIndex, tlas };
}

/**
 * Update all instance world matrices in place and rebuild TLAS (zero BLAS rebuild).
 */
export function updateBvhSceneTransforms(
  scene: BvhScene,
  matricesFlat: Float32Array | ArrayLike<number>[],
  ignoreHelpers = true,
): TlasTree {
  const count = scene.instances.length;
  if (matricesFlat instanceof Float32Array) {
    for (let i = 0; i < count; i++) {
      const off = i * 16;
      if (off + 16 > matricesFlat.length) break;
      const inst = scene.instances[i];
      inst.matrixWorld.set(matricesFlat.subarray(off, off + 16));
      invertMatrix4(inst.invMatrixWorld, inst.matrixWorld);
    }
  } else {
    for (let i = 0; i < count && i < matricesFlat.length; i++) {
      const mat = matricesFlat[i];
      if (!mat || mat.length < 16) continue;
      const inst = scene.instances[i];
      inst.matrixWorld.set(mat);
      invertMatrix4(inst.invMatrixWorld, inst.matrixWorld);
    }
  }

  scene.tlas = buildTlas(scene.instances, ignoreHelpers);
  return scene.tlas;
}

/**
 * Compute live world-space bounding box of active collision nodes in the BVH scene.
 */
export function computeBvhWorldBbox(
  scene: BvhScene,
  activeMask?: Uint8Array | null,
  ignoreHelpers = true,
): [number, number, number, number, number, number] {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let any = false;

  for (let i = 0; i < scene.instances.length; i++) {
    if (activeMask && activeMask[i] === 0) continue;
    const inst = scene.instances[i];
    if (inst.blas.triCount === 0) continue;
    if (ignoreHelpers && inst.meta.category === 'helper') continue;
    any = true;
    if (inst.worldMinX < minX) minX = inst.worldMinX;
    if (inst.worldMinY < minY) minY = inst.worldMinY;
    if (inst.worldMinZ < minZ) minZ = inst.worldMinZ;
    if (inst.worldMaxX > maxX) maxX = inst.worldMaxX;
    if (inst.worldMaxY > maxY) maxY = inst.worldMaxY;
    if (inst.worldMaxZ > maxZ) maxZ = inst.worldMaxZ;
  }

  if (!any) return [0, 0, 0, 0, 0, 0];
  return [minX, minY, minZ, maxX, maxY, maxZ];
}

function rayAabbIntersectBox(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  invDx: number,
  invDy: number,
  invDz: number,
  bMinX: number,
  bMinY: number,
  bMinZ: number,
  bMaxX: number,
  bMaxY: number,
  bMaxZ: number,
  tMin: number,
  tMax: number,
): boolean {
  let tNear = tMin;
  let tFar = tMax;

  if (Math.abs(dx) <= 1e-12) {
    if (ox < bMinX - 1e-9 || ox > bMaxX + 1e-9) return false;
  } else {
    const tx1 = (bMinX - ox) * invDx;
    const tx2 = (bMaxX - ox) * invDx;
    const txMin = tx1 < tx2 ? tx1 : tx2;
    const txMax = tx1 > tx2 ? tx1 : tx2;
    if (txMin > tNear) tNear = txMin;
    if (txMax < tFar) tFar = txMax;
    if (tNear > tFar) return false;
  }

  if (Math.abs(dy) <= 1e-12) {
    if (oy < bMinY - 1e-9 || oy > bMaxY + 1e-9) return false;
  } else {
    const ty1 = (bMinY - oy) * invDy;
    const ty2 = (bMaxY - oy) * invDy;
    const tyMin = ty1 < ty2 ? ty1 : ty2;
    const tyMax = ty1 > ty2 ? ty1 : ty2;
    if (tyMin > tNear) tNear = tyMin;
    if (tyMax < tFar) tFar = tyMax;
    if (tNear > tFar) return false;
  }

  if (Math.abs(dz) <= 1e-12) {
    if (oz < bMinZ - 1e-9 || oz > bMaxZ + 1e-9) return false;
  } else {
    const tz1 = (bMinZ - oz) * invDz;
    const tz2 = (bMaxZ - oz) * invDz;
    const tzMin = tz1 < tz2 ? tz1 : tz2;
    const tzMax = tz1 > tz2 ? tz1 : tz2;
    if (tzMin > tNear) tNear = tzMin;
    if (tzMax < tFar) tFar = tzMax;
    if (tNear > tFar) return false;
  }

  return tNear <= tFar;
}

function rayAabbIntersect(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  invDx: number,
  invDy: number,
  invDz: number,
  bounds: Float32Array,
  nb: number,
  tMin: number,
  tMax: number,
): boolean {
  return rayAabbIntersectBox(
    ox,
    oy,
    oz,
    dx,
    dy,
    dz,
    invDx,
    invDy,
    invDz,
    bounds[nb],
    bounds[nb + 1],
    bounds[nb + 2],
    bounds[nb + 3],
    bounds[nb + 4],
    bounds[nb + 5],
    tMin,
    tMax,
  );
}

// Reusable traversal stacks (safe in single-threaded JS / Web Worker event loop)
const tlasStack = new Int32Array(1024);
const blasStack = new Int32Array(1024);

interface RawNodeHit {
  t: number;
  nx: number;
  ny: number;
  nz: number;
}

/**
 * Trace ray through Two-Level BVH and pair entry/exit faces per CollNode identically to `traceSolidIntervals`.
 */
export function traceSolidIntervalsBvh(
  origin: Vec3,
  dir: Vec3,
  tlasOrScene: TlasTree | BvhScene,
  maxDist = 35,
  ignoreHelpers = true,
  activeMask?: Uint8Array | null,
): BvhSolidIntervalHit[] {
  const tlas = 'tlas' in tlasOrScene ? tlasOrScene.tlas : tlasOrScene;
  if (tlas.bvhNodeCount === 0) return [];

  const dLen = Math.sqrt(dir.x * dir.x + dir.y * dir.y + dir.z * dir.z);
  if (dLen < 1e-12) return [];
  const invLen = 1 / dLen;
  const dx = dir.x * invLen;
  const dy = dir.y * invLen;
  const dz = dir.z * invLen;

  const ox = origin.x;
  const oy = origin.y;
  const oz = origin.z;

  const invDx = Math.abs(dx) > 1e-12 ? 1 / dx : 0;
  const invDy = Math.abs(dy) > 1e-12 ? 1 / dy : 0;
  const invDz = Math.abs(dz) > 1e-12 ? 1 / dz : 0;

  const byNode = new Map<string, { meta: DmNodeMeta; hits: RawNodeHit[] }>();

  let tlasTop = 0;
  tlasStack[tlasTop++] = 0;

  while (tlasTop > 0) {
    const tNode = tlasStack[--tlasTop];
    if (
      !rayAabbIntersect(
        ox,
        oy,
        oz,
        dx,
        dy,
        dz,
        invDx,
        invDy,
        invDz,
        tlas.nodeBounds,
        tNode * 6,
        RAY_T_MIN,
        maxDist,
      )
    ) {
      continue;
    }

    const cnt = tlas.nodeCount[tNode];
    if (cnt === 0) {
      if (tlasTop + 2 <= tlasStack.length) {
        tlasStack[tlasTop++] = tlas.nodeLeft[tNode];
        tlasStack[tlasTop++] = tlas.nodeRight[tNode];
      }
      continue;
    }

    const start = tlas.nodeLeft[tNode];
    const end = start + cnt;
    for (let k = start; k < end; k++) {
      const instIdx = tlas.order[k];
      if (activeMask && activeMask[instIdx] === 0) continue;
      const inst = tlas.instances[instIdx];
      if (ignoreHelpers && inst.meta.category === 'helper') continue;

      // Fast world AABB reject for individual leaf instance
      if (
        !rayAabbIntersectBox(
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          invDx,
          invDy,
          invDz,
          inst.worldMinX,
          inst.worldMinY,
          inst.worldMinZ,
          inst.worldMaxX,
          inst.worldMaxY,
          inst.worldMaxZ,
          RAY_T_MIN,
          maxDist,
        )
      ) {
        continue;
      }

      const blas = inst.blas;
      if (blas.bvhNodeCount === 0) continue;

      // Transform world ray into node local space without normalizing localDir -> parameter `t` equals world distance!
      const inv = inst.invMatrixWorld;
      const lox = inv[0] * ox + inv[4] * oy + inv[8] * oz + inv[12];
      const loy = inv[1] * ox + inv[5] * oy + inv[9] * oz + inv[13];
      const loz = inv[2] * ox + inv[6] * oy + inv[10] * oz + inv[14];

      const ldx = inv[0] * dx + inv[4] * dy + inv[8] * dz;
      const ldy = inv[1] * dx + inv[5] * dy + inv[9] * dz;
      const ldz = inv[2] * dx + inv[6] * dy + inv[10] * dz;

      const lInvDx = Math.abs(ldx) > 1e-12 ? 1 / ldx : 0;
      const lInvDy = Math.abs(ldy) > 1e-12 ? 1 / ldy : 0;
      const lInvDz = Math.abs(ldz) > 1e-12 ? 1 / ldz : 0;

      const mw = inst.matrixWorld;
      const pos = blas.positions;
      const idxArr = blas.indices;
      const triOrder = blas.triOrder;

      let blasTop = 0;
      blasStack[blasTop++] = 0;

      while (blasTop > 0) {
        const bNode = blasStack[--blasTop];
        if (
          !rayAabbIntersect(
            lox,
            loy,
            loz,
            ldx,
            ldy,
            ldz,
            lInvDx,
            lInvDy,
            lInvDz,
            blas.nodeBounds,
            bNode * 6,
            RAY_T_MIN,
            maxDist,
          )
        ) {
          continue;
        }

        const bCnt = blas.nodeCount[bNode];
        if (bCnt === 0) {
          if (blasTop + 2 <= blasStack.length) {
            blasStack[blasTop++] = blas.nodeLeft[bNode];
            blasStack[blasTop++] = blas.nodeRight[bNode];
          }
          continue;
        }

        const bStart = blas.nodeLeft[bNode];
        const bEnd = bStart + bCnt;
        for (let ti = bStart; ti < bEnd; ti++) {
          const triIdx = triOrder[ti] * 3;
          const i0 = idxArr[triIdx] * 3;
          const i1 = idxArr[triIdx + 1] * 3;
          const i2 = idxArr[triIdx + 2] * 3;

          const v0x = pos[i0], v0y = pos[i0 + 1], v0z = pos[i0 + 2];
          const e1x = pos[i1] - v0x, e1y = pos[i1 + 1] - v0y, e1z = pos[i1 + 2] - v0z;
          const e2x = pos[i2] - v0x, e2y = pos[i2 + 1] - v0y, e2z = pos[i2 + 2] - v0z;

          // Exact THREE.Ray.intersectTriangle (double-sided) without invDet pre-rounding
          const lnx = e1y * e2z - e1z * e2y;
          const lny = e1z * e2x - e1x * e2z;
          const lnz = e1x * e2y - e1y * e2x;

          let DdN = ldx * lnx + ldy * lny + ldz * lnz;
          let sign: number;
          if (DdN > 0) {
            sign = 1;
          } else if (DdN < 0) {
            sign = -1;
            DdN = -DdN;
          } else {
            continue;
          }

          const diffx = lox - v0x;
          const diffy = loy - v0y;
          const diffz = loz - v0z;

          const qx = diffy * e2z - diffz * e2y;
          const qy = diffz * e2x - diffx * e2z;
          const qz = diffx * e2y - diffy * e2x;
          const DdQxE2 = sign * (ldx * qx + ldy * qy + ldz * qz);
          if (DdQxE2 < 0) continue;

          const ex = e1y * diffz - e1z * diffy;
          const ey = e1z * diffx - e1x * diffz;
          const ez = e1x * diffy - e1y * diffx;
          const DdE1xQ = sign * (ldx * ex + ldy * ey + ldz * ez);
          if (DdE1xQ < 0) continue;

          if (DdQxE2 + DdE1xQ > DdN) continue;

          const QdN = -sign * (diffx * lnx + diffy * lny + diffz * lnz);
          if (QdN < 0) continue;

          const t = QdN / DdN;
          if (t < RAY_T_MIN || t > maxDist) continue;

          let wnx = mw[0] * lnx + mw[4] * lny + mw[8] * lnz;
          let wny = mw[1] * lnx + mw[5] * lny + mw[9] * lnz;
          let wnz = mw[2] * lnx + mw[6] * lny + mw[10] * lnz;
          const nLen = Math.hypot(wnx, wny, wnz);
          if (nLen > 1e-12) {
            wnx /= nLen;
            wny /= nLen;
            wnz /= nLen;
          } else {
            wnx = 0;
            wny = 1;
            wnz = 0;
          }
          if (wnx * dx + wny * dy + wnz * dz > 0) {
            wnx = -wnx;
            wny = -wny;
            wnz = -wnz;
          }

          let bucket = byNode.get(inst.name);
          if (!bucket) {
            bucket = { meta: inst.meta, hits: [] };
            byNode.set(inst.name, bucket);
          }
          bucket.hits.push({ t, nx: wnx, ny: wny, nz: wnz });
        }
      }
    }
  }

  if (byNode.size === 0) return [];

  const intervals: BvhSolidIntervalHit[] = [];

  for (const { meta, hits } of byNode.values()) {
    if (hits.length > 1) {
      hits.sort((a, b) => a.t - b.t);
    }

    // Deduplicate coplanar triangle seam hits (< 2mm apart)
    const filtered: RawNodeHit[] = [];
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      if (filtered.length > 0 && h.t - filtered[filtered.length - 1].t < SEAM_DEDUP_DIST) continue;
      filtered.push(h);
    }

    const isSolidVolume = isVolumetricCompositeNode(meta) || meta.variableThickness;
    const isPlate = isArmorPlateNode(meta);
    const maxPairMm = isSolidVolume
      ? 1400
      : isPlate
        ? meta.thicknessMm <= 20
          ? 120
          : 280
        : 1200;

    let idx = 0;
    while (idx < filtered.length) {
      const hIn = filtered[idx];
      let hOut = hIn;
      let chordMm = 0;

      if (idx + 1 < filtered.length) {
        const nextDistMm = (filtered[idx + 1].t - hIn.t) * 1000;
        if (nextDistMm <= maxPairMm) {
          hOut = filtered[idx + 1];
          chordMm = nextDistMm;
          idx += 2;
        } else {
          idx += 1;
        }
      } else {
        idx += 1;
      }

      intervals.push({
        entryPoint: {
          x: ox + dx * hIn.t,
          y: oy + dy * hIn.t,
          z: oz + dz * hIn.t,
        },
        exitPoint: {
          x: ox + dx * hOut.t,
          y: oy + dy * hOut.t,
          z: oz + dz * hOut.t,
        },
        entryNormal: { x: hIn.nx, y: hIn.ny, z: hIn.nz },
        entryDist: hIn.t,
        exitDist: hOut.t,
        chordMm,
        meta,
      });
    }
  }

  intervals.sort((a, b) => a.entryDist - b.entryDist);
  return intervals;
}

/**
 * Fast closest-hit BVH query for camera-ray background culling & hit-point picking.
 */
export function traceFirstHitBvh(
  origin: Vec3,
  dir: Vec3,
  tlasOrScene: TlasTree | BvhScene,
  maxDist = 50,
  ignoreHelpers = true,
  activeMask?: Uint8Array | null,
): { dist: number; point: Vec3; instanceIndex: number } | null {
  const tlas = 'tlas' in tlasOrScene ? tlasOrScene.tlas : tlasOrScene;
  if (tlas.bvhNodeCount === 0) return null;

  const dLen = Math.sqrt(dir.x * dir.x + dir.y * dir.y + dir.z * dir.z);
  if (dLen < 1e-12) return null;
  const invLen = 1 / dLen;
  const dx = dir.x * invLen;
  const dy = dir.y * invLen;
  const dz = dir.z * invLen;

  const ox = origin.x;
  const oy = origin.y;
  const oz = origin.z;

  const invDx = Math.abs(dx) > 1e-12 ? 1 / dx : 0;
  const invDy = Math.abs(dy) > 1e-12 ? 1 / dy : 0;
  const invDz = Math.abs(dz) > 1e-12 ? 1 / dz : 0;

  let closestT = maxDist;
  let hitInst = -1;

  let tlasTop = 0;
  tlasStack[tlasTop++] = 0;

  while (tlasTop > 0) {
    const tNode = tlasStack[--tlasTop];
    if (
      !rayAabbIntersect(
        ox,
        oy,
        oz,
        dx,
        dy,
        dz,
        invDx,
        invDy,
        invDz,
        tlas.nodeBounds,
        tNode * 6,
        RAY_T_MIN,
        closestT,
      )
    ) {
      continue;
    }

    const cnt = tlas.nodeCount[tNode];
    if (cnt === 0) {
      if (tlasTop + 2 <= tlasStack.length) {
        tlasStack[tlasTop++] = tlas.nodeLeft[tNode];
        tlasStack[tlasTop++] = tlas.nodeRight[tNode];
      }
      continue;
    }

    const start = tlas.nodeLeft[tNode];
    const end = start + cnt;
    for (let k = start; k < end; k++) {
      const instIdx = tlas.order[k];
      if (activeMask && activeMask[instIdx] === 0) continue;
      const inst = tlas.instances[instIdx];
      if (ignoreHelpers && inst.meta.category === 'helper') continue;
      const blas = inst.blas;
      if (blas.bvhNodeCount === 0) continue;

      if (
        !rayAabbIntersectBox(
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          invDx,
          invDy,
          invDz,
          inst.worldMinX,
          inst.worldMinY,
          inst.worldMinZ,
          inst.worldMaxX,
          inst.worldMaxY,
          inst.worldMaxZ,
          RAY_T_MIN,
          closestT,
        )
      ) {
        continue;
      }

      const inv = inst.invMatrixWorld;
      const lox = inv[0] * ox + inv[4] * oy + inv[8] * oz + inv[12];
      const loy = inv[1] * ox + inv[5] * oy + inv[9] * oz + inv[13];
      const loz = inv[2] * ox + inv[6] * oy + inv[10] * oz + inv[14];

      const ldx = inv[0] * dx + inv[4] * dy + inv[8] * dz;
      const ldy = inv[1] * dx + inv[5] * dy + inv[9] * dz;
      const ldz = inv[2] * dx + inv[6] * dy + inv[10] * dz;

      const lInvDx = Math.abs(ldx) > 1e-12 ? 1 / ldx : 0;
      const lInvDy = Math.abs(ldy) > 1e-12 ? 1 / ldy : 0;
      const lInvDz = Math.abs(ldz) > 1e-12 ? 1 / ldz : 0;

      const pos = blas.positions;
      const idxArr = blas.indices;
      const triOrder = blas.triOrder;

      let blasTop = 0;
      blasStack[blasTop++] = 0;

      while (blasTop > 0) {
        const bNode = blasStack[--blasTop];
        if (
          !rayAabbIntersect(
            lox,
            loy,
            loz,
            ldx,
            ldy,
            ldz,
            lInvDx,
            lInvDy,
            lInvDz,
            blas.nodeBounds,
            bNode * 6,
            RAY_T_MIN,
            closestT,
          )
        ) {
          continue;
        }

        const bCnt = blas.nodeCount[bNode];
        if (bCnt === 0) {
          if (blasTop + 2 <= blasStack.length) {
            blasStack[blasTop++] = blas.nodeLeft[bNode];
            blasStack[blasTop++] = blas.nodeRight[bNode];
          }
          continue;
        }

        const bStart = blas.nodeLeft[bNode];
        const bEnd = bStart + bCnt;
        for (let ti = bStart; ti < bEnd; ti++) {
          const triIdx = triOrder[ti] * 3;
          const i0 = idxArr[triIdx] * 3;
          const i1 = idxArr[triIdx + 1] * 3;
          const i2 = idxArr[triIdx + 2] * 3;

          const v0x = pos[i0], v0y = pos[i0 + 1], v0z = pos[i0 + 2];
          const e1x = pos[i1] - v0x, e1y = pos[i1 + 1] - v0y, e1z = pos[i1 + 2] - v0z;
          const e2x = pos[i2] - v0x, e2y = pos[i2 + 1] - v0y, e2z = pos[i2 + 2] - v0z;

          const lnx = e1y * e2z - e1z * e2y;
          const lny = e1z * e2x - e1x * e2z;
          const lnz = e1x * e2y - e1y * e2x;

          let DdN = ldx * lnx + ldy * lny + ldz * lnz;
          let sign: number;
          if (DdN > 0) {
            sign = 1;
          } else if (DdN < 0) {
            sign = -1;
            DdN = -DdN;
          } else {
            continue;
          }

          const diffx = lox - v0x;
          const diffy = loy - v0y;
          const diffz = loz - v0z;

          const qx = diffy * e2z - diffz * e2y;
          const qy = diffz * e2x - diffx * e2z;
          const qz = diffx * e2y - diffy * e2x;
          const DdQxE2 = sign * (ldx * qx + ldy * qy + ldz * qz);
          if (DdQxE2 < 0) continue;

          const ex = e1y * diffz - e1z * diffy;
          const ey = e1z * diffx - e1x * diffz;
          const ez = e1x * diffy - e1y * diffx;
          const DdE1xQ = sign * (ldx * ex + ldy * ey + ldz * ez);
          if (DdE1xQ < 0) continue;

          if (DdQxE2 + DdE1xQ > DdN) continue;

          const QdN = -sign * (diffx * lnx + diffy * lny + diffz * lnz);
          if (QdN < 0) continue;

          const t = QdN / DdN;
          if (t >= RAY_T_MIN && t < closestT) {
            closestT = t;
            hitInst = instIdx;
          }
        }
      }
    }
  }

  if (hitInst < 0) return null;
  return {
    dist: closestT,
    point: {
      x: ox + dx * closestT,
      y: oy + dy * closestT,
      z: oz + dz * closestT,
    },
    instanceIndex: hitInst,
  };
}
