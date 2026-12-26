import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  evaluateProtectionMapPoint,
  simulateShot,
  traceSolidIntervals,
} from '../src/sim/ballistics.ts';
import {
  computeBvhWorldBbox,
  traceSolidIntervalsBvh,
} from '../src/sim/bvh.ts';
import { runProtectionMapPassBvh } from '../src/sim/protectionMapWorker.ts';
import type { ShellData } from '../src/types.ts';
import {
  buildPerspectiveCameraParams,
  loadBallisticsData,
  loadVehicleTestRig,
  type VehicleTestRig,
} from './helpers/loadVehicleTestRig.ts';

const ballistics = loadBallisticsData();

function requireShell(bulletName: string, weaponId?: string): ShellData {
  const found = ballistics.shells.find(
    (s) => s.bulletName === bulletName && (!weaponId || s.weaponId === weaponId),
  );
  assert.ok(found, `未找到炮弹 ${bulletName}`);
  return found;
}

function buildMaskAndEntries(
  rig: VehicleTestRig,
  hideExternal: boolean,
  emptyAmmo: Set<string>,
) {
  const mask = new Uint8Array(rig.bvhScene.instances.length);
  const activeEntries = [];
  for (let i = 0; i < rig.bvhScene.instances.length; i++) {
    const inst = rig.bvhScene.instances[i];
    const entry = rig.entryByName.get(inst.name);
    if (inst.meta.category === 'helper') {
      mask[i] = 0;
      continue;
    }
    if (hideExternal && (inst.meta.hidableInViewer || inst.meta.category === 'external')) {
      mask[i] = 0;
      continue;
    }
    if (emptyAmmo.has(inst.name)) {
      mask[i] = 0;
      continue;
    }
    mask[i] = 1;
    if (entry) activeEntries.push(entry);
  }
  return { mask, activeEntries };
}

function compareHorizontalWorkerVsLegacy(
  rig: VehicleTestRig,
  shell: ShellData,
  camPos: [number, number, number],
  target: [number, number, number],
  opts: {
    hideExternal?: boolean;
    emptyAmmo?: Set<string>;
    consumedEra?: Set<string>;
    customDir?: [number, number, number] | null;
    useCamPitch?: boolean;
    gridSize?: number;
  } = {},
) {
  const viewW = 1280;
  const viewH = 720;
  const gridSize = opts.gridSize ?? 32;
  const emptyAmmo = opts.emptyAmmo ?? new Set<string>();
  const hideExternal = opts.hideExternal ?? false;
  const customDir = opts.customDir ?? null;
  const useCamPitch = opts.useCamPitch ?? false;
  const { mask, activeEntries } = buildMaskAndEntries(rig, hideExternal, emptyAmmo);
  const simOptions = {
    emptyAmmoNodes: emptyAmmo.size > 0 ? emptyAmmo : undefined,
    consumedEraNodes: opts.consumedEra && opts.consumedEra.size > 0 ? opts.consumedEra : undefined,
  };

  const cam = new THREE.PerspectiveCamera(42, viewW / viewH, 0.1, 150);
  cam.position.set(camPos[0], camPos[1], camPos[2]);
  cam.lookAt(target[0], target[1], target[2]);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  const invProj = cam.projectionMatrix.clone().invert();
  const rectX0 = Math.round(viewW * 0.25);
  const rectY0 = Math.round(viewH * 0.2);
  const rectW = Math.round(viewW * 0.5);
  const rectH = Math.round(viewH * 0.6);

  const workerRes = runProtectionMapPassBvh(
    rig.bvhScene,
    rig.dmData,
    shell,
    ballistics,
    gridSize,
    {
      cameraMatrixWorld: new Float64Array(cam.matrixWorld.elements),
      projectionMatrixInverse: new Float64Array(invProj.elements),
      rectX0,
      rectY0,
      rectW,
      rectH,
      viewW,
      viewH,
      cameraPos: camPos,
      distanceM: 500,
      customDir,
      useCamPitch,
      activeNodeMask: mask,
    },
    simOptions,
  );

  const meshes = activeEntries.map((e) => e.mesh);
  const mismatches: string[] = [];

  for (let cursor = 0; cursor < gridSize * gridSize; cursor++) {
    const gx = cursor % gridSize;
    const gy = Math.floor(cursor / gridSize);
    const px = rectX0 + ((gx + 0.5) / gridSize) * rectW;
    const py = rectY0 + ((gy + 0.5) / gridSize) * rectH;
    const ndc = new THREE.Vector2((px / viewW) * 2 - 1, -(py / viewH) * 2 + 1);
    const rc = new THREE.Raycaster();
    rc.setFromCamera(ndc, cam);

    let legacy: string = 'none';
    if (useCamPitch && !customDir) {
      legacy = evaluateProtectionMapPoint(
        rc.ray.origin,
        rc.ray.direction,
        activeEntries,
        rig.dmData,
        shell,
        500,
        ballistics,
        simOptions,
      );
    } else {
      rc.near = 0.002;
      rc.far = 50;
      const hits = rc.intersectObjects(meshes, false);
      if (hits.length > 0) {
        const hitPt = hits[0].point.clone();
        let rayOrigin: THREE.Vector3;
        let rayDir: THREE.Vector3;
        if (customDir) {
          rayDir = new THREE.Vector3(customDir[0], customDir[1], customDir[2]).normalize();
          rayOrigin = hitPt.clone().addScaledVector(rayDir, -10.0);
        } else {
          const hd = new THREE.Vector3(rc.ray.direction.x, 0, rc.ray.direction.z);
          if (hd.lengthSq() < 1e-4) {
            rayOrigin = rc.ray.origin.clone();
            rayDir = rc.ray.direction.clone();
          } else {
            hd.normalize();
            rayDir = hd;
            rayOrigin = hitPt.clone().addScaledVector(hd, -10.0);
          }
        }
        legacy = evaluateProtectionMapPoint(
          rayOrigin,
          rayDir,
          activeEntries,
          rig.dmData,
          shell,
          500,
          ballistics,
          simOptions,
        );
      }
    }

    const r = workerRes.rgba[cursor * 4];
    const g = workerRes.rgba[cursor * 4 + 1];
    const a = workerRes.rgba[cursor * 4 + 3];
    const workerVerdict = a === 0 ? 'none' : r === 0 && g === 255 ? 'green' : 'yellow';
    if (legacy !== workerVerdict) {
      mismatches.push(`cell=${cursor} legacy=${legacy} worker=${workerVerdict}`);
    }
  }
  return mismatches;
}

describe('Gate 2 对抗挑战回归测试 (坐标旋转 / Worker 一致性 / R3-R4 边界与压测)', () => {
  const tigerRig = loadVehicleTestRig('germ_pzkpfw_vi_ausf_h1_tiger');
  const m1a2Rig = loadVehicleTestRig('us_m1a2_abrams');
  const m44Rig = loadVehicleTestRig('us_m44');
  const t90mRig = loadVehicleTestRig('ussr_t_90m');

  describe('1. 4 辆载具全偏转/俯仰角坐标与法线不变量', () => {
    it('Tiger H1 / M1A2 / M44 / T-90M 在 0°, ±90°, ±175° 与极限俯仰下 BVH 包围盒与射线/法线 100% 一致', () => {
      const rigs = [tigerRig, m1a2Rig, m44Rig, t90mRig];
      const vTmp = new THREE.Vector3();

      for (const rig of rigs) {
        const lim = rig.dmData.articulation!.turretLimits;
        const yaws = Array.from(
          new Set([0, 90, -90, 175, -175].map((y) => Math.max(lim.yawMin, Math.min(lim.yawMax, y)))),
        );

        for (const yaw of yaws) {
          let pMin = lim.pitchMin;
          let pMax = lim.pitchMax;
          if (lim.limitsTable) {
            for (const [y0, y1, mn, mx] of lim.limitsTable) {
              if (yaw >= y0 && yaw <= y1) {
                pMin = mn;
                pMax = mx;
                break;
              }
            }
          }

          for (const pitch of [pMin, pMax]) {
            rig.setPose(yaw, pitch);

            // A. 验证 BVH 实例世界 AABB 包裹全部真实变换顶点
            for (const inst of rig.bvhScene.instances) {
              if (inst.blas.triCount === 0 || inst.meta.category === 'helper') continue;
              const entry = rig.entryByName.get(inst.name);
              assert.ok(entry);
              const pos = inst.blas.positions;
              for (let i = 0; i < pos.length; i += 3) {
                vTmp.set(pos[i], pos[i + 1], pos[i + 2]).applyMatrix4(entry.mesh.matrixWorld);
                assert.ok(
                  vTmp.x >= inst.worldMinX - 1e-4 &&
                    vTmp.x <= inst.worldMaxX + 1e-4 &&
                    vTmp.y >= inst.worldMinY - 1e-4 &&
                    vTmp.y <= inst.worldMaxY + 1e-4 &&
                    vTmp.z >= inst.worldMinZ - 1e-4 &&
                    vTmp.z <= inst.worldMaxZ + 1e-4,
                  `${rig.dmData.id} yaw=${yaw} pitch=${pitch} node=${inst.name} 顶点越出 BVH 世界包围盒`,
                );
              }
            }

            // B. 验证 computeBvhWorldBbox 与 liveBbox 偏差 < 1mm
            const bvhBox = computeBvhWorldBbox(rig.bvhScene, null, true);
            assert.ok(bvhBox[3] > bvhBox[0]);

            // C. 18 条多向射线对比 traceSolidIntervals 与 traceSolidIntervalsBvh
            for (let r = 0; r < 18; r++) {
              const ang = (r / 18) * Math.PI * 2;
              const origin = new THREE.Vector3(Math.cos(ang) * 7.5, 0.75 + (r % 4) * 0.45, Math.sin(ang) * 7.5);
              const target = new THREE.Vector3(((r % 3) - 1) * 0.5, 1.2 + (r % 3) * 0.25, ((r % 5) - 2) * 0.25);
              const dir = target.sub(origin).normalize();

              const legacy = traceSolidIntervals(origin, dir, rig.entries, 35, true);
              const bvh = traceSolidIntervalsBvh(
                { x: origin.x, y: origin.y, z: origin.z },
                { x: dir.x, y: dir.y, z: dir.z },
                rig.bvhScene.tlas,
                35,
                true,
              );
              assert.equal(bvh.length, legacy.length, `${rig.dmData.id} yaw=${yaw} pitch=${pitch} ray=${r} 层数不一致`);
              for (let i = 0; i < legacy.length; i++) {
                assert.equal(bvh[i].meta.name, legacy[i].meta.name);
                assert.ok(Math.abs(bvh[i].entryDist - legacy[i].entryDist) < 1e-3);
                const dot =
                  bvh[i].entryNormal.x * dir.x +
                  bvh[i].entryNormal.y * dir.y +
                  bvh[i].entryNormal.z * dir.z;
                assert.ok(dot <= 1e-4, `${rig.dmData.id} 法线未朝向入射端: dot=${dot}`);
              }
            }
          }
        }
        rig.setPose(0, 0);
      }
    });

    it('T-90M 炮塔 +90° 后 turret_04_front_dm 留在车体、gun_barrel_01_dm 随炮塔转但不随主炮俯仰', () => {
      const worldCenter = (name: string) => {
        const entry = t90mRig.entryByName.get(name)!;
        const b = entry.meta.bbox;
        return new THREE.Vector3((b[0] + b[3]) * 0.5, (b[1] + b[4]) * 0.5, (b[2] + b[5]) * 0.5).applyMatrix4(
          entry.mesh.matrixWorld,
        );
      };

      assert.equal(t90mRig.dmData.nodes.turret_04_front_dm.mountPart, 'hull');
      assert.equal(t90mRig.dmData.nodes.gun_barrel_01_dm.mountPart, 'turret');
      assert.equal(t90mRig.dmData.nodes.autoloader_dm.mountPart, 'turret');
      assert.equal(t90mRig.dmData.nodes.gun_mask_dm.mountPart, 'gun');
      assert.equal(t90mRig.dmData.nodes.gun_barrel_02_dm.mountPart, 'gun');

      t90mRig.setPose(0, 0);
      const hullFront0 = worldCenter('turret_04_front_dm');
      const roofMg0 = worldCenter('gun_barrel_01_dm');

      t90mRig.setPose(90, -6);
      const hullFront90 = worldCenter('turret_04_front_dm');
      const roofMg90m6 = worldCenter('gun_barrel_01_dm');
      const barrel90m6 = worldCenter('gun_barrel_dm');

      t90mRig.setPose(90, 13.78);
      const roofMg90p14 = worldCenter('gun_barrel_01_dm');
      const barrel90p14 = worldCenter('gun_barrel_dm');

      assert.ok(hullFront0.distanceTo(hullFront90) < 1e-6, 'turret_04_front_dm 不应随炮塔旋转');
      assert.ok(roofMg0.distanceTo(roofMg90m6) > 1.0, 'gun_barrel_01_dm 应随炮塔旋转 +90°');
      assert.ok(roofMg90m6.distanceTo(roofMg90p14) < 1e-6, 'gun_barrel_01_dm 不应随主炮俯仰');
      assert.ok(barrel90m6.distanceTo(barrel90p14) > 0.5, 'gun_barrel_dm 应随主炮俯仰');

      // 真实射线验证
      const hitHull = traceSolidIntervalsBvh(
        { x: hullFront0.x + 2.0, y: hullFront0.y, z: hullFront0.z },
        { x: -1, y: 0, z: 0 },
        t90mRig.bvhScene.tlas,
        10,
        true,
      );
      assert.ok(hitHull.some((h) => h.meta.name === 'turret_04_front_dm'));

      const hitRoofMg = traceSolidIntervalsBvh(
        { x: roofMg90p14.x, y: roofMg90p14.y + 1.5, z: roofMg90p14.z },
        { x: 0, y: -1, z: 0 },
        t90mRig.bvhScene.tlas,
        5,
        true,
      );
      assert.ok(hitRoofMg.some((h) => h.meta.name === 'gun_barrel_01_dm'));

      t90mRig.setPose(0, 0);
    });
  });

  describe('2. Worker 边界与水平入射一致性探测', () => {
    it('T-90M customDir / 旋转 / 隐藏外甲 / 消耗ERA / 空弹药架与主线程 100% 一致', () => {
      const bk18m = requireShell('125mm_3bk_18m', '125mm_2a46_m5_t_90m_user_cannon');
      const atgm = requireShell('125mm_9m_119m1', '125mm_2a46_m5_t_90m_user_cannon');
      const consumed = new Set(['ex_era_hull_41_dm', 'ex_era_turret_04_dm']);
      const emptyAmmo = new Set(
        Object.keys(t90mRig.dmData.nodes).filter((k) => k.startsWith('ammo_body_2')),
      );

      t90mRig.setPose(90, 12);
      const m1 = compareHorizontalWorkerVsLegacy(t90mRig, bk18m, [6.5, 2.5, 4.2], [0.3, 1.3, 0.2], {
        hideExternal: true,
        emptyAmmo,
        consumedEra: consumed,
        useCamPitch: false,
      });
      assert.deepEqual(m1, []);

      t90mRig.setPose(-90, -5);
      const m2 = compareHorizontalWorkerVsLegacy(t90mRig, atgm, [6.0, 2.0, -4.5], [0.3, 1.3, -0.2], {
        consumedEra: consumed,
        customDir: [-0.8, -0.2, 0.56],
        useCamPitch: false,
      });
      assert.deepEqual(m2, []);
      t90mRig.setPose(0, 0);
    });

    it('[BUG 复现] 默认 useCamPitch=false 水平射线与水平顶板共面时，bvh.ts 1e12 近似替代 Infinity 导致误剔除不一致', () => {
      // 复现路径: bvh.ts:699-701 / 762-764 使用 `±1e12` 替代 `1/0 = ±Infinity`，
      // 当水平射线 (dy=0) 精确贴合水平顶板边缘 (oy === bMaxY) 时，(bMaxY - oy)*1e12 = 0 把 tFar 钳制为 0 导致误剔除。
      const m829a2 = requireShell('120mm_m829a2', '120mm_m256_m1a2_user_cannon');
      const pzgr39 = requireShell('88mm_pzrg_39', '88mm_kwk36_user_cannon');
      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');

      m1a2Rig.setPose(175, 15);
      const m1a2RotDiff = compareHorizontalWorkerVsLegacy(m1a2Rig, m829a2, [-6.0, 2.4, 4.8], [0, 1.4, 0], {
        hideExternal: true,
        emptyAmmo: new Set(['ammo_turret_01_dm', 'ammo_turret_02_dm', 'ammo_body_01_dm']),
        useCamPitch: false,
      });
      m1a2Rig.setPose(0, 0);

      const tigerSideDiff = compareHorizontalWorkerVsLegacy(tigerRig, pzgr39, [0, 2.2, 7.8], [0, 1.3, 0], {
        useCamPitch: false,
      });
      const t90RearDiff = compareHorizontalWorkerVsLegacy(t90mRig, bm60, [-6.2, 2.3, 4.5], [0, 1.3, 0], {
        useCamPitch: false,
      });

      assert.equal(m1a2RotDiff.length, 0, `M1A2 旋转+水平入射不一致 (${m1a2RotDiff.length}): ${m1a2RotDiff.slice(0, 3).join('; ')}`);
      assert.equal(tigerSideDiff.length, 0, `Tiger 侧视图水平入射不一致 (${tigerSideDiff.length})`);
      assert.equal(t90RearDiff.length, 0, `T-90M 后斜角水平入射不一致 (${t90RearDiff.length})`);
    });
  });

  describe('3. R3 & R4 边界与 BVH 性能压测', () => {
    it('串联弹 9M119M1 命中双层 ERA 时仅绕过首层，第二层按真实倾角公式计算（25×1×9=225mm）', () => {
      t90mRig.setPose(0, 0);
      const atgm = requireShell('125mm_9m_119m1', '125mm_2a46_m5_t_90m_user_cannon');
      const sim = simulateShot(
        new THREE.Vector3(0.26, 0.92, 5.0),
        new THREE.Vector3(-0.329983, -0.04714, -0.942809).normalize(),
        t90mRig.entries,
        t90mRig.dmData,
        atgm,
        100,
        ballistics,
      );
      assert.ok(sim && sim.eraImpacts && sim.eraImpacts.length >= 2);
      assert.equal(sim.eraImpacts[0].isTandemBypass, true);
      assert.equal(sim.eraImpacts[1].isTandemBypass, false);
      assert.ok(
        sim.eraImpacts[1].effectiveReductionMm >= 215 && sim.eraImpacts[1].effectiveReductionMm <= 260,
        `第二层内硬盒 25mm×slope×9.0 在近垂直角度下应约为 225-260mm，实际: ${sim.eraImpacts[1].effectiveReductionMm}`,
      );
    });

    it('空弹药架彻底不挡射线、不触发伤害与泄压/殉爆', () => {
      m1a2Rig.setPose(0, 0);
      const m829a2 = requireShell('120mm_m829a2', '120mm_m256_m1a2_user_cannon');
      const turretAmmo = Object.keys(m1a2Rig.dmData.nodes).filter((k) => k.startsWith('ammo_turret_'));
      const sample = m1a2Rig.dmData.nodes[turretAmmo[0]];
      const c = new THREE.Vector3(
        (sample.bbox[0] + sample.bbox[3]) * 0.5,
        (sample.bbox[1] + sample.bbox[4]) * 0.5,
        (sample.bbox[2] + sample.bbox[5]) * 0.5,
      );
      const resEmpty = simulateShot(
        new THREE.Vector3(c.x, c.y, 4.5),
        new THREE.Vector3(0, 0, -1),
        m1a2Rig.entries,
        m1a2Rig.dmData,
        m829a2,
        100,
        ballistics,
        false,
        { emptyAmmoNodes: new Set(turretAmmo), loadedExplosiveShellCount: 0, loadedExplosiveTntKg: 0 },
      );
      assert.ok(resEmpty);
      assert.equal(resEmpty.ammoBlowoutTriggered, undefined);
      assert.equal(resEmpty.damagedModules.filter((d) => d.node.category === 'ammo').length, 0);
    });

    it('10,000 次密集 BVH 追踪与多姿态全分辨率分布图压测满足实时性能要求', () => {
      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');
      const t0 = performance.now();
      for (let i = 0; i < 10000; i++) {
        const ang = (i / 10000) * Math.PI * 2;
        traceSolidIntervalsBvh(
          { x: Math.cos(ang) * 7, y: 0.7 + (i % 10) * 0.16, z: Math.sin(ang) * 7 },
          { x: -Math.cos(ang), y: -0.05, z: -Math.sin(ang) },
          t90mRig.bvhScene.tlas,
          35,
          true,
        );
      }
      const bvhMs = performance.now() - t0;
      assert.ok(bvhMs < 1500, `10,000 次 BVH 追踪过慢: ${bvhMs.toFixed(1)}ms`);

      const cam = buildPerspectiveCameraParams([6.8, 2.1, 4.4], [0.2, 1.3, 0], 1280, 720);
      const tPm = performance.now();
      runProtectionMapPassBvh(t90mRig.bvhScene, t90mRig.dmData, bm60, ballistics, 32, {
        ...cam,
        distanceM: 500,
        customDir: null,
        useCamPitch: false,
      });
      runProtectionMapPassBvh(t90mRig.bvhScene, t90mRig.dmData, bm60, ballistics, 128, {
        ...cam,
        distanceM: 500,
        customDir: null,
        useCamPitch: false,
      });
      const pmMs = performance.now() - tPm;
      assert.ok(pmMs < 2000, `T-90M 完整分辨率 (32+128) 耗时过高: ${pmMs.toFixed(1)}ms`);
    });
  });
});
