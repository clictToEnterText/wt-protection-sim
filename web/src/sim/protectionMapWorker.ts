import type {
  BallisticsData,
  CrewVitalityConfig,
  DmNodeMeta,
  ShellData,
  SimulationOptions,
  VehicleDmData,
} from '../types';
import {
  type BvhScene,
  type Vec3,
  createBvhScene,
  traceFirstHitBvh,
  traceSolidIntervalsBvh,
  updateBvhSceneTransforms,
} from './bvh.ts';
import {
  computeBasePenetrationMm,
  evaluateProtectionMapPointBvh,
} from './ballistics.ts';

export interface SerializedSimulationOptions {
  crewVitality?: CrewVitalityConfig;
  emptyAmmoNodes?: string[];
  loadedExplosiveShellCount?: number;
  loadedExplosiveTntKg?: number;
  consumedEraNodes?: string[];
}

export interface WorkerNodeInitPayload {
  meta: DmNodeMeta;
  positions: Float32Array;
  indices: Uint32Array | null;
  matrixWorld: Float32Array;
}

export interface ProtectionMapComputeParams {
  rectX0: number;
  rectY0: number;
  rectW: number;
  rectH: number;
  viewW: number;
  viewH: number;
  cameraMatrixWorld: Float64Array | Float32Array;
  projectionMatrixInverse: Float64Array | Float32Array;
  cameraPos: [number, number, number];
  distanceM: number;
  simOptions?: SerializedSimulationOptions;
  customDir: [number, number, number] | null;
  useCamPitch: boolean;
  activeNodeMask?: Uint8Array | null;
}

export type ProtectionMapWorkerRequest =
  | {
      type: 'initVehicle';
      vehicleId: string;
      dmData: VehicleDmData;
      ballistics: BallisticsData;
      nodes: WorkerNodeInitPayload[];
    }
  | {
      type: 'updateTransforms';
      vehicleId: string;
      matrices: Float32Array;
    }
  | ({
      type: 'computeMap';
      jobId: number;
      vehicleId: string;
      shellId: string;
    } & ProtectionMapComputeParams);

export interface ProtectionMapWorkerPassResult {
  type: 'passResult';
  jobId: number;
  passIndex: number;
  gridSize: number;
  rgba: Uint8ClampedArray;
  greenRatio: number;
  yellowRatio: number;
  hitCount: number;
  computing: boolean;
  progress: number;
  elapsedMs: number;
}

export interface ProtectionMapWorkerError {
  type: 'error';
  jobId?: number;
  message: string;
}

export const WORKER_PM_PASS_SIZES = [32, 128] as const;

export function deserializeSimulationOptions(
  raw?: SerializedSimulationOptions,
): SimulationOptions | undefined {
  if (!raw) return undefined;
  return {
    crewVitality: raw.crewVitality,
    emptyAmmoNodes: raw.emptyAmmoNodes ? new Set(raw.emptyAmmoNodes) : undefined,
    loadedExplosiveShellCount: raw.loadedExplosiveShellCount,
    loadedExplosiveTntKg: raw.loadedExplosiveTntKg,
    consumedEraNodes: raw.consumedEraNodes ? new Set(raw.consumedEraNodes) : undefined,
  };
}

function buildEffectiveMask(
  bvhScene: BvhScene,
  activeNodeMask?: Uint8Array | null,
  emptyAmmoNodes?: Set<string>,
): Uint8Array {
  const count = bvhScene.instances.length;
  const mask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (activeNodeMask && activeNodeMask[i] === 0) {
      mask[i] = 0;
      continue;
    }
    const inst = bvhScene.instances[i];
    if (inst.meta.category === 'helper') {
      mask[i] = 0;
      continue;
    }
    if (emptyAmmoNodes && emptyAmmoNodes.has(inst.name)) {
      mask[i] = 0;
      continue;
    }
    mask[i] = 1;
  }
  return mask;
}

/**
 * Unproject NDC `(ndcX, ndcY, 0.5)` through `projectionMatrixInverse` and `cameraMatrixWorld`
 * identically to `THREE.Raycaster.setFromCamera(coords, perspectiveCamera)`.
 */
function unprojectCameraRayDir(
  ndcX: number,
  ndcY: number,
  camX: number,
  camY: number,
  camZ: number,
  pInv: Float64Array | Float32Array,
  camMw: Float64Array | Float32Array,
): Vec3 {
  const vx = pInv[0] * ndcX + pInv[4] * ndcY + pInv[8] * 0.5 + pInv[12];
  const vy = pInv[1] * ndcX + pInv[5] * ndcY + pInv[9] * 0.5 + pInv[13];
  const vz = pInv[2] * ndcX + pInv[6] * ndcY + pInv[10] * 0.5 + pInv[14];
  const vw = pInv[3] * ndcX + pInv[7] * ndcY + pInv[11] * 0.5 + pInv[15];
  const invW = Math.abs(vw) > 1e-12 ? 1 / vw : 1;
  const cx = vx * invW;
  const cy = vy * invW;
  const cz = vz * invW;

  const wx = camMw[0] * cx + camMw[4] * cy + camMw[8] * cz + camMw[12];
  const wy = camMw[1] * cx + camMw[5] * cy + camMw[9] * cz + camMw[13];
  const wz = camMw[2] * cx + camMw[6] * cy + camMw[10] * cz + camMw[14];

  const dx = wx - camX;
  const dy = wy - camY;
  const dz = wz - camZ;
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  const invLen = 1 / len;
  return { x: dx * invLen, y: dy * invLen, z: dz * invLen };
}

export function runProtectionMapPassBvh(
  bvhScene: BvhScene,
  dmData: VehicleDmData,
  shell: ShellData,
  ballistics: BallisticsData,
  gridSize: number,
  params: ProtectionMapComputeParams,
  simOptions?: SimulationOptions,
  precomputedBasePen?: { penMm: number; heSplashPenMm: number },
): {
  rgba: Uint8ClampedArray;
  hitCount: number;
  greenCount: number;
  yellowCount: number;
  greenRatio: number;
  yellowRatio: number;
} {
  const totalCells = gridSize * gridSize;
  const rgba = new Uint8ClampedArray(totalCells * 4);
  const effectiveMask = buildEffectiveMask(
    bvhScene,
    params.activeNodeMask,
    simOptions?.emptyAmmoNodes,
  );
  const basePen =
    precomputedBasePen ?? computeBasePenetrationMm(shell, params.distanceM, ballistics);

  const camOrigin: Vec3 = {
    x: params.cameraPos[0],
    y: params.cameraPos[1],
    z: params.cameraPos[2],
  };

  let normCustomDir: Vec3 | null = null;
  if (params.customDir) {
    const cLen = Math.hypot(params.customDir[0], params.customDir[1], params.customDir[2]) || 1;
    normCustomDir = {
      x: params.customDir[0] / cLen,
      y: params.customDir[1] / cLen,
      z: params.customDir[2] / cLen,
    };
  }

  let hitCount = 0;
  let greenCount = 0;
  let yellowCount = 0;

  const invGrid = 1 / gridSize;
  const viewW = Math.max(1, params.viewW);
  const viewH = Math.max(1, params.viewH);

  for (let cursor = 0; cursor < totalCells; cursor++) {
    const gx = cursor % gridSize;
    const gy = Math.floor(cursor / gridSize);

    const px = params.rectX0 + (gx + 0.5) * invGrid * params.rectW;
    const py = params.rectY0 + (gy + 0.5) * invGrid * params.rectH;
    const ndcX = (px / viewW) * 2 - 1;
    const ndcY = -(py / viewH) * 2 + 1;

    const camDir = unprojectCameraRayDir(
      ndcX,
      ndcY,
      camOrigin.x,
      camOrigin.y,
      camOrigin.z,
      params.projectionMatrixInverse,
      params.cameraMatrixWorld,
    );

    let verdict: 'green' | 'yellow' | 'none' = 'none';

    if (params.useCamPitch && !normCustomDir) {
      // Single-pass BVH: detects background and supplies all intervals directly
      const intervals = traceSolidIntervalsBvh(
        camOrigin,
        camDir,
        bvhScene.tlas,
        50,
        true,
        effectiveMask,
      );
      if (intervals.length === 0) continue;
      hitCount++;
      verdict = evaluateProtectionMapPointBvh(
        camOrigin,
        camDir,
        bvhScene.tlas,
        dmData,
        shell,
        params.distanceM,
        ballistics,
        simOptions,
        effectiveMask,
        basePen,
        intervals,
      );
    } else {
      const firstHit = traceFirstHitBvh(
        camOrigin,
        camDir,
        bvhScene.tlas,
        50,
        true,
        effectiveMask,
      );
      if (!firstHit) continue;
      hitCount++;

      let rayOrigin: Vec3;
      let rayDir: Vec3;
      if (normCustomDir) {
        rayDir = normCustomDir;
        rayOrigin = {
          x: firstHit.point.x - rayDir.x * 10.0,
          y: firstHit.point.y - rayDir.y * 10.0,
          z: firstHit.point.z - rayDir.z * 10.0,
        };
      } else {
        const horizLenSq = camDir.x * camDir.x + camDir.z * camDir.z;
        if (horizLenSq < 1e-4) {
          rayOrigin = camOrigin;
          rayDir = camDir;
        } else {
          const invHLen = 1 / Math.sqrt(horizLenSq);
          rayDir = { x: camDir.x * invHLen, y: 0, z: camDir.z * invHLen };
          rayOrigin = {
            x: firstHit.point.x - rayDir.x * 10.0,
            y: firstHit.point.y,
            z: firstHit.point.z - rayDir.z * 10.0,
          };
        }
      }

      verdict = evaluateProtectionMapPointBvh(
        rayOrigin,
        rayDir,
        bvhScene.tlas,
        dmData,
        shell,
        params.distanceM,
        ballistics,
        simOptions,
        effectiveMask,
        basePen,
      );
    }

    const offset = cursor * 4;
    if (verdict === 'green') {
      greenCount++;
      rgba[offset] = 0;
      rgba[offset + 1] = 255;
      rgba[offset + 2] = 40;
      rgba[offset + 3] = 184;
    } else if (verdict === 'yellow') {
      yellowCount++;
      rgba[offset] = 255;
      rgba[offset + 1] = 235;
      rgba[offset + 2] = 0;
      rgba[offset + 3] = 184;
    }
  }

  const denom = Math.max(1, hitCount);
  return {
    rgba,
    hitCount,
    greenCount,
    yellowCount,
    greenRatio: greenCount / denom,
    yellowRatio: yellowCount / denom,
  };
}

// ---------------------------------------------------------------------------
// Dedicated Web Worker Runtime Loop
// ---------------------------------------------------------------------------
const isDedicatedWorker =
  typeof document === 'undefined' &&
  typeof self !== 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function' &&
  typeof (globalThis as { process?: unknown }).process === 'undefined';

if (isDedicatedWorker) {
  let activeVehicleId = '';
  let bvhScene: BvhScene | null = null;
  let dmData: VehicleDmData | null = null;
  let ballistics: BallisticsData | null = null;
  let shellMap = new Map<string, ShellData>();
  let latestJobId = 0;
  let pendingPass1Timer: ReturnType<typeof setTimeout> | null = null;

  const postWorkerMessage = (
    msg: ProtectionMapWorkerPassResult | ProtectionMapWorkerError,
    transfer?: Transferable[],
  ) => {
    (self as unknown as { postMessage: (m: unknown, t?: Transferable[]) => void }).postMessage(
      msg,
      transfer ?? [],
    );
  };

  self.onmessage = (ev: MessageEvent<ProtectionMapWorkerRequest>) => {
    const msg = ev.data;
    if (!msg) return;

    try {
      if (msg.type === 'initVehicle') {
        if (pendingPass1Timer !== null) {
          clearTimeout(pendingPass1Timer);
          pendingPass1Timer = null;
        }
        latestJobId++;
        activeVehicleId = msg.vehicleId;
        dmData = msg.dmData;
        ballistics = msg.ballistics;
        shellMap = new Map<string, ShellData>();
        for (const sh of msg.ballistics.shells) {
          shellMap.set(sh.id, sh);
        }
        bvhScene = createBvhScene(msg.nodes, true);
        return;
      }

      if (msg.type === 'updateTransforms') {
        if (!bvhScene || msg.vehicleId !== activeVehicleId) return;
        updateBvhSceneTransforms(bvhScene, msg.matrices, true);
        return;
      }

      if (msg.type === 'computeMap') {
        latestJobId = msg.jobId;
        if (pendingPass1Timer !== null) {
          clearTimeout(pendingPass1Timer);
          pendingPass1Timer = null;
        }

        if (!bvhScene || !dmData || !ballistics || msg.vehicleId !== activeVehicleId) {
          postWorkerMessage({
            type: 'error',
            jobId: msg.jobId,
            message: 'Worker vehicle scene not initialized',
          });
          return;
        }

        const shell = shellMap.get(msg.shellId);
        if (!shell) {
          postWorkerMessage({
            type: 'error',
            jobId: msg.jobId,
            message: `Unknown shellId: ${msg.shellId}`,
          });
          return;
        }

        const tStart = performance.now();
        const simOptions = deserializeSimulationOptions(msg.simOptions);
        const basePen = computeBasePenetrationMm(shell, msg.distanceM, ballistics);
        const totalAllPasses =
          WORKER_PM_PASS_SIZES[0] * WORKER_PM_PASS_SIZES[0] +
          WORKER_PM_PASS_SIZES[1] * WORKER_PM_PASS_SIZES[1];

        // Pass 0: 32x32 quick preview
        const pass0 = runProtectionMapPassBvh(
          bvhScene,
          dmData,
          shell,
          ballistics,
          WORKER_PM_PASS_SIZES[0],
          msg,
          simOptions,
          basePen,
        );

        if (msg.jobId !== latestJobId) return;

        postWorkerMessage(
          {
            type: 'passResult',
            jobId: msg.jobId,
            passIndex: 0,
            gridSize: WORKER_PM_PASS_SIZES[0],
            rgba: pass0.rgba,
            greenRatio: pass0.greenRatio,
            yellowRatio: pass0.yellowRatio,
            hitCount: pass0.hitCount,
            computing: true,
            progress: (WORKER_PM_PASS_SIZES[0] * WORKER_PM_PASS_SIZES[0]) / totalAllPasses,
            elapsedMs: Math.round(performance.now() - tStart),
          },
          [pass0.rgba.buffer],
        );

        // Yield once to allow newer computeMap/updateTransforms messages to cancel stale Pass 1
        const currentScene = bvhScene;
        const currentDm = dmData;
        const currentBallistics = ballistics;
        pendingPass1Timer = setTimeout(() => {
          pendingPass1Timer = null;
          if (msg.jobId !== latestJobId) return;

          try {
            const pass1 = runProtectionMapPassBvh(
              currentScene,
              currentDm,
              shell,
              currentBallistics,
              WORKER_PM_PASS_SIZES[1],
              msg,
              simOptions,
              basePen,
            );

            if (msg.jobId !== latestJobId) return;

            postWorkerMessage(
              {
                type: 'passResult',
                jobId: msg.jobId,
                passIndex: 1,
                gridSize: WORKER_PM_PASS_SIZES[1],
                rgba: pass1.rgba,
                greenRatio: pass1.greenRatio,
                yellowRatio: pass1.yellowRatio,
                hitCount: pass1.hitCount,
                computing: false,
                progress: 1,
                elapsedMs: Math.round(performance.now() - tStart),
              },
              [pass1.rgba.buffer],
            );
          } catch (err) {
            postWorkerMessage({
              type: 'error',
              jobId: msg.jobId,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }, 0);
      }
    } catch (err) {
      postWorkerMessage({
        type: 'error',
        jobId: 'jobId' in msg ? msg.jobId : undefined,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
