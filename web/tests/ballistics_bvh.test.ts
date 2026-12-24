import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  computeEffectiveArmorMm,
  evaluateProtectionMapPoint,
  evaluateProtectionMapPointBvh,
  simulateShot,
  traceFirstHitBvh,
} from '../src/sim/ballistics.ts';
import { WORKER_PM_PASS_SIZES, runProtectionMapPassBvh } from '../src/sim/protectionMapWorker.ts';
import type { DmNodeMeta, ShellData, VehicleDmData } from '../src/types.ts';
import {
  buildPerspectiveCameraParams,
  loadBallisticsData,
  loadVehicleTestRig,
} from './helpers/loadVehicleTestRig.ts';

const ballistics = loadBallisticsData();

function requireShell(bulletName: string, weaponId?: string): ShellData {
  const found = ballistics.shells.find(
    (s) => s.bulletName === bulletName && (!weaponId || s.weaponId === weaponId),
  );
  assert.ok(found, `未找到炮弹 ${bulletName}`);
  return found;
}

describe('M2 核心仿真黑盒测试（R1 BVH / R2 炮塔俯仰 / R3 起火燃油爆炸 / R4 T-90M 爆反内衬）', () => {
  const m1a2Rig = loadVehicleTestRig('us_m1a2_abrams');
  const t90mRig = loadVehicleTestRig('ussr_t_90m');

  describe('R1: BVH 防御分布图等效一致性与性能 (< 5s)', () => {
    it('evaluateProtectionMapPointBvh 与 evaluateProtectionMapPoint 在 M1A2 与 T-90M 密集网格采样点 100% 一致', () => {
      const m829a2 = requireShell('120mm_m829a2', '120mm_m256_m1a2_user_cannon');
      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');
      const bk18m = requireShell('125mm_3bk_18m', '125mm_2a46_m5_t_90m_user_cannon');

      const cases = [
        { name: 'M1A2 vs M829A2', rig: m1a2Rig, shell: m829a2 },
        { name: 'T-90M vs 3BM60', rig: t90mRig, shell: bm60 },
        { name: 'T-90M vs 3BK18M', rig: t90mRig, shell: bk18m },
      ];

      for (const tc of cases) {
        const origin = new THREE.Vector3(8.5, 1.55, 2.2);
        let checked = 0;
        let nonEmpty = 0;
        for (let iy = 0; iy < 7; iy++) {
          const ty = 0.4 + iy * 0.36;
          for (let iz = 0; iz < 11; iz++) {
            const tz = -1.7 + iz * 0.34;
            const target = new THREE.Vector3(0.5, ty, tz);
            const dir = target.sub(origin).normalize();

            const legacy = evaluateProtectionMapPoint(
              origin,
              dir,
              tc.rig.entries,
              tc.rig.dmData,
              tc.shell,
              500,
              ballistics,
            );
            const bvh = evaluateProtectionMapPointBvh(
              { x: origin.x, y: origin.y, z: origin.z },
              { x: dir.x, y: dir.y, z: dir.z },
              tc.rig.bvhScene.tlas,
              tc.rig.dmData,
              tc.shell,
              500,
              ballistics,
            );
            assert.equal(
              bvh,
              legacy,
              `${tc.name} 采样点 (${iy}, ${iz}) BVH=${bvh} 与原生=${legacy} 不一致`,
            );
            checked++;
            if (bvh !== 'none') nonEmpty++;
          }
        }
        assert.equal(checked, 77);
        assert.ok(nonEmpty > 20, `${tc.name} 命中载具样本过少: ${nonEmpty}`);
      }
    });

    it('runProtectionMapPassBvh 完成 32×32 + 128×128 完整分辨率计算总耗时远小于 5000ms', () => {
      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');
      const m829a2 = requireShell('120mm_m829a2', '120mm_m256_m1a2_user_cannon');

      for (const [label, rig, shell] of [
        ['ussr_t_90m', t90mRig, bm60],
        ['us_m1a2_abrams', m1a2Rig, m829a2],
      ] as const) {
        const cam = buildPerspectiveCameraParams([7.2, 2.2, 4.4], [0.5, 1.35, 0], 1280, 720);
        const t0 = performance.now();
        let lastHitCount = 0;
        let lastGreen = 0;
        let lastYellow = 0;
        for (const gridSize of WORKER_PM_PASS_SIZES) {
          const pass = runProtectionMapPassBvh(rig.bvhScene, rig.dmData, shell, ballistics, gridSize, {
            ...cam,
            distanceM: 500,
            customDir: null,
            useCamPitch: true,
          });
          lastHitCount = pass.hitCount;
          lastGreen = pass.greenRatio;
          lastYellow = pass.yellowRatio;
        }
        const elapsedMs = performance.now() - t0;
        assert.ok(lastHitCount > 1000, `${label} 128x128 有效命中格数过少: ${lastHitCount}`);
        assert.ok(lastGreen + lastYellow > 0.1, `${label} 有效着色比例过低`);
        assert.ok(
          elapsedMs < 5000,
          `${label} 32x32 + 128x128 防御分布图耗时 ${elapsedMs.toFixed(1)}ms 超过 5000ms`,
        );
        console.log(
          `  [R1 性能] ${label} (32x32+128x128): ${elapsedMs.toFixed(1)} ms, hits=${lastHitCount}, green=${(lastGreen * 100).toFixed(1)}%, yellow=${(lastYellow * 100).toFixed(1)}%`,
        );
      }
    });
  });

  describe('R2: 炮塔水平偏转与火炮高低机俯仰同步', () => {
    it('T-90M 炮塔右转 +90° 且火炮抬高 +12° 后，原正前炮管射线脱靶，新侧方抬升射线命中炮管与炮盾', () => {
      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');
      const turretPivot = t90mRig.dmData.articulation!.turretPivot;
      const gunPivot = t90mRig.dmData.articulation!.gunPivot;

      // 0°/0° 归零状态：从正前方向下俯视一点射向炮管中段 (X=3.5, Y=1.71, Z=0)
      t90mRig.setPose(0, 0);
      const barrelProbeOrigin = new THREE.Vector3(3.5, 4.5, 0);
      const barrelProbeDir = new THREE.Vector3(0, -1, 0);
      const hitBarrel0 = traceFirstHitBvh(
        { x: barrelProbeOrigin.x, y: barrelProbeOrigin.y, z: barrelProbeOrigin.z },
        { x: barrelProbeDir.x, y: barrelProbeDir.y, z: barrelProbeDir.z },
        t90mRig.bvhScene.tlas,
        20,
        true,
      );
      assert.ok(hitBarrel0);
      assert.equal(
        t90mRig.bvhScene.tlas.instances[hitBarrel0.instanceIndex].meta.name,
        'gun_barrel_dm',
        '归零姿态正前上方垂向射线应命中 gun_barrel_dm',
      );

      // 0°/0° 正前方射向炮盾中心
      const maskOrigin0 = new THREE.Vector3(6.0, gunPivot[1], 0);
      const maskDir0 = new THREE.Vector3(-1, 0, 0);
      const shot0 = simulateShot(
        maskOrigin0,
        maskDir0,
        t90mRig.entries,
        t90mRig.dmData,
        bm60,
        500,
        ballistics,
      );
      assert.ok(shot0);
      const hitNames0 = shot0.layersHit.map((l) => l.node.name);
      assert.ok(
        hitNames0.includes('gun_barrel_dm') || hitNames0.includes('gun_mask_dm'),
        `归零姿态正前射线应命中炮管/炮盾，实际: ${hitNames0.join(',')}`,
      );

      // 右转 +90° (向 +Z) 且火炮抬高 +12°
      t90mRig.setPose(90, 12);

      // 原正前方 X=3.5 处应不再有炮管
      const hitBarrelOldPos = traceFirstHitBvh(
        { x: barrelProbeOrigin.x, y: barrelProbeOrigin.y, z: barrelProbeOrigin.z },
        { x: barrelProbeDir.x, y: barrelProbeDir.y, z: barrelProbeDir.z },
        t90mRig.bvhScene.tlas,
        20,
        true,
      );
      const oldHitName = hitBarrelOldPos
        ? t90mRig.bvhScene.tlas.instances[hitBarrelOldPos.instanceIndex].meta.name
        : null;
      assert.notEqual(
        oldHitName,
        'gun_barrel_dm',
        '炮塔右转 +90° 后原正前位置不应再命中 gun_barrel_dm',
      );

      // 计算旋转 +90° 偏航（向 +Z）并抬高 +12° 后的炮管世界坐标中心（原局部炮管在 x=3.5 处）
      // turretPivot 处旋转 -90°(Y): 本地 (dx, dy, dz) -> 世界 (tx - dz, ty + dy, tz + dx)
      const localBarrelR = 3.5 - gunPivot[0];
      const elevRad = THREE.MathUtils.degToRad(12);
      const rotatedLocalX = (gunPivot[0] - turretPivot[0]) + localBarrelR * Math.cos(elevRad);
      const rotatedWorldY = gunPivot[1] + localBarrelR * Math.sin(elevRad);
      const rotatedWorldX = turretPivot[0];
      const rotatedWorldZ = turretPivot[2] + rotatedLocalX;

      // 从上方垂直打向新侧方抬高位置 (rotatedWorldX, rotatedWorldY)
      const hitBarrelNewPos = traceFirstHitBvh(
        { x: rotatedWorldX, y: rotatedWorldY + 3.0, z: rotatedWorldZ },
        { x: 0, y: -1, z: 0 },
        t90mRig.bvhScene.tlas,
        20,
        true,
      );
      assert.ok(hitBarrelNewPos);
      assert.equal(
        t90mRig.bvhScene.tlas.instances[hitBarrelNewPos.instanceIndex].meta.name,
        'gun_barrel_dm',
        `炮塔右转 +90° 抬高 +12° 后新侧方抬升位置 (${rotatedWorldX.toFixed(2)}, ${rotatedWorldY.toFixed(2)}, ${rotatedWorldZ.toFixed(2)}) 应命中 gun_barrel_dm`,
      );

      // 从侧方迎面沿抬升 +12° 炮管轴线射向旋转后的炮盾/耳轴
      const maskWorldCenter = new THREE.Vector3(
        turretPivot[0],
        gunPivot[1] + 0.1 * Math.sin(elevRad),
        turretPivot[2] + (gunPivot[0] - turretPivot[0]) + 0.35,
      );
      const sideOrigin = new THREE.Vector3(
        maskWorldCenter.x,
        maskWorldCenter.y + 0.15,
        maskWorldCenter.z + 5.0,
      );
      const sideDir = maskWorldCenter.clone().sub(sideOrigin).normalize();
      const shotRotated = simulateShot(
        sideOrigin,
        sideDir,
        t90mRig.entries,
        t90mRig.dmData,
        bm60,
        500,
        ballistics,
      );
      assert.ok(shotRotated);
      const hitNamesRot = shotRotated.layersHit.map((l) => l.node.name);
      assert.ok(
        hitNamesRot.includes('gun_barrel_dm') || hitNamesRot.includes('gun_mask_dm'),
        `旋转后侧方射击应命中炮管或炮盾，实际: ${hitNamesRot.join(',')}`,
      );

      // 恢复姿态以免影响后续测试
      t90mRig.setPose(0, 0);
    });
  });

  describe('R3: 起火概率计算、破片阶梯去重与燃油爆炸模拟', () => {
    it('T-90M 与 M1A2 油箱命中后产生可追溯起火与燃油爆炸概率，并受弹药倍率影响', () => {
      t90mRig.setPose(0, 0);
      m1a2Rig.setPose(0, 0);

      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');
      const bk18m = requireShell('125mm_3bk_18m', '125mm_2a46_m5_t_90m_user_cannon');
      const pzgr39 = requireShell('88mm_pzrg_39', '88mm_kwk36_user_cannon');

      // 命中 T-90M 右前油箱 fuel_tank_exterior_r_01_dm (center ≈ [2.23, 0.91, 0.65])
      // 1) 由上方穿透车体顶甲直射右前油箱，对比 3BM60 (0.1x) 与 3BK18M (0.3x) 燃油爆炸概率倍率
      const t90TopFuelOrigin = new THREE.Vector3(2.23, 4.0, 0.65);
      const t90TopFuelDir = new THREE.Vector3(0, -1, 0);

      const resBm60 = simulateShot(
        t90TopFuelOrigin,
        t90TopFuelDir,
        t90mRig.entries,
        t90mRig.dmData,
        bm60,
        100,
        ballistics,
      );
      assert.ok(resBm60);
      const t90FuelRiskBm60 = resBm60.fireRisks.find(
        (r) => r.nodeName === 'fuel_tank_exterior_r_01_dm',
      );
      assert.ok(t90FuelRiskBm60, '3BM60 命中应记录 fuel_tank_exterior_r_01_dm 风险');
      assert.ok(resBm60.fireProbability > 0, '3BM60 击中油箱起火概率应 > 0');
      assert.ok(resBm60.fuelExplosionProbability > 0, '3BM60 击中油箱燃油爆炸概率应 > 0');
      assert.equal(t90FuelRiskBm60.fireParamsPreset, 'fuel_exterior');
      assert.equal(t90FuelRiskBm60.fuelInHullInterior, true);

      const resBk18 = simulateShot(
        t90TopFuelOrigin,
        t90TopFuelDir,
        t90mRig.entries,
        t90mRig.dmData,
        bk18m,
        100,
        ballistics,
      );
      assert.ok(resBk18);
      const t90FuelRiskBk18 = resBk18.fireRisks.find(
        (r) => r.nodeName === 'fuel_tank_exterior_r_01_dm',
      );
      assert.ok(t90FuelRiskBk18, '3BK18M 命中应记录 fuel_tank_exterior_r_01_dm 风险');
      assert.ok(
        t90FuelRiskBk18.fuelExplProb > t90FuelRiskBm60.fuelExplProb,
        `HEAT (0.3 倍率) 燃油爆炸概率 (${t90FuelRiskBk18.fuelExplProb}) 应显著高于 APFSDS (0.1 倍率: ${t90FuelRiskBm60.fuelExplProb})`,
      );
      assert.ok(resBk18.fireTriggered, 'HEAT 命中油箱应触发起火');

      // 使用高爆装药 APHE (88mm PzGr 39) 从右低侧贯穿底甲命中 T-90M 车体油箱（规避弹药盘殉爆优先级，聚焦燃油爆炸）
      const apheOrigin = new THREE.Vector3(2.23, 0.68, 4.5);
      const apheDir = new THREE.Vector3(0, 0, -1);
      const resAphe = simulateShot(
        apheOrigin,
        apheDir,
        t90mRig.entries,
        t90mRig.dmData,
        pzgr39,
        100,
        ballistics,
        false,
        { emptyAmmoNodes: new Set(Object.keys(t90mRig.dmData.nodes).filter((k) => k.startsWith('ammo_'))) },
      );
      assert.ok(resAphe);
      assert.equal(resAphe.fuelExplosionTriggered, true, '致命穿透油箱且无弹药殉爆时应触发燃油爆炸');
      assert.ok(resAphe.fuelExplosionPoint, '应输出 fuelExplosionPoint');
      assert.equal(resAphe.outcome, 'destroyed_fuel', `期望 destroyed_fuel，实际 ${resAphe.outcome}`);

      // M1A2 车后动力与内油箱 (fuel_tank_04_dm, x≈-2.3, y≈0.93, z≈-0.36)
      const m1FuelOrigin = new THREE.Vector3(-2.3, 0.93, -4.5);
      const m1FuelDir = new THREE.Vector3(0, 0, 1);
      const resM1 = simulateShot(
        m1FuelOrigin,
        m1FuelDir,
        m1a2Rig.entries,
        m1a2Rig.dmData,
        bk18m,
        100,
        ballistics,
      );
      assert.ok(resM1);
      assert.ok(resM1.fireProbability > 0);
      assert.ok(resM1.fuelExplosionProbability > 0);
    });

    it('fireProtectionHp 阈值与破片簇累计阶梯去重：低伤擦伤不起火，且多发微弱破片不重复累乘高阶梯', () => {
      const boxGeom = new THREE.BoxGeometry(1.0, 1.0, 1.0);
      const plateGeom = new THREE.BoxGeometry(0.05, 2.0, 2.0);
      const mat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });

      const plateMeta: DmNodeMeta = {
        name: 'front_plate_dm',
        labelZh: '测试装甲板',
        labelEn: 'Test Plate',
        group: 'hull',
        category: 'armor',
        armorClass: 'tank_RHA',
        armorClassZh: '均质钢',
        armorClassEn: 'RHA',
        thicknessMm: 40,
        armorThroughMm: 40,
        variableThickness: false,
        effectiveMaxMm: null,
        hp: 200,
        armorQuality: 1,
        genericArmorQuality: 1,
        cumulativeArmorQuality: 1,
        explosionArmorQuality: 1,
        restrainDamage: 0,
        stopChanceOnDeadPart: 0,
        ricochetAngle: 75,
        createSecondaryShatters: true,
        hidableInViewer: false,
        pressureDamageMult: 0,
        genericDamageMult: 1,
        triCount: 12,
        bbox: [-0.025, -1, -1, 0.025, 1, 1],
      };

      const fuelMeta: DmNodeMeta = {
        name: 'fuel_tank_01_dm',
        labelZh: '测试油箱',
        labelEn: 'Test Fuel Tank',
        group: 'fuel_tanks',
        category: 'fuel',
        armorClass: 'tank_structural_steel',
        armorClassZh: '结构钢',
        armorClassEn: 'Structural Steel',
        thicknessMm: 2,
        armorThroughMm: 10,
        variableThickness: false,
        effectiveMaxMm: null,
        hp: 250,
        armorQuality: 0.45,
        genericArmorQuality: 0.45,
        cumulativeArmorQuality: 0.45,
        explosionArmorQuality: 0.45,
        restrainDamage: 0,
        stopChanceOnDeadPart: 0,
        ricochetAngle: 60,
        createSecondaryShatters: false,
        hidableInViewer: true,
        pressureDamageMult: 0,
        genericDamageMult: 1,
        triCount: 12,
        bbox: [-1.6, -0.5, -0.5, -0.6, 0.5, 0.5],
        fireParamsPreset: 'fuel_internal',
        fireProtectionHp: 15,
        isExternalFuel: false,
        fuelInHullInterior: true,
      };

      const plateMesh = new THREE.Mesh(plateGeom, mat);
      plateMesh.position.set(0, 0, 0);
      const fuelMesh = new THREE.Mesh(boxGeom, mat);
      fuelMesh.position.set(-1.1, 0, 0);
      plateMesh.updateMatrixWorld(true);
      fuelMesh.updateMatrixWorld(true);

      const highHpFuelMeta: DmNodeMeta = { ...fuelMeta, hp: 5000 };
      const synthDm: VehicleDmData = {
        id: 'synth_fuel_test',
        modelName: 'synth',
        nameZh: '测试车',
        nameEn: 'Synth',
        nation: 'ussr',
        era: 'test',
        massKg: 40000,
        vehicleType: 'tank',
        isOpenTop: false,
        minRoofMm: 30,
        crewCount: 1,
        defaultShellId: '',
        damageEffects: [
          {
            partNames: ['fuel_tank_01_dm'],
            onHit: [
              { damageType: ['generic', 'genericLongRod', 'secondaryShatter'], damageMin: 5, fire: 0.01, expl: 0 },
              { damageType: ['generic', 'genericLongRod', 'secondaryShatter'], damageMin: 200, fire: 0.35, expl: 0.25 },
            ],
            onKill: [{ damageType: [], damageMin: 0, fire: 1.0, expl: 0 }],
          },
        ],
        bbox: [-2, -1, -1, 1, 1, 1],
        stats: {
          collision: { nodes: 2, verts: 0, tris: 24, bytes: 0 },
          visual: { nodes: 0, verts: 0, tris: 0, bytes: 0 },
          xray: { nodes: 0, verts: 0, tris: 0, bytes: 0 },
          categories: { armor: 1, fuel: 1 },
        },
        nodes: {
          front_plate_dm: plateMeta,
          fuel_tank_01_dm: highHpFuelMeta,
        },
      };

      // 场景 A: 将 fireProtectionHp 设为极高值 (9999) 验证门控抑制起火
      const highThreshFuelMeta: DmNodeMeta = { ...highHpFuelMeta, fireProtectionHp: 9999 };
      const highThreshDm: VehicleDmData = {
        ...synthDm,
        nodes: { front_plate_dm: plateMeta, fuel_tank_01_dm: highThreshFuelMeta },
      };
      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');
      const m79 = requireShell('76mm_m79', '76mm_m1_user_cannon');
      const resSuppressed = simulateShot(
        new THREE.Vector3(3, 0, 0),
        new THREE.Vector3(-1, 0, 0),
        [
          { mesh: plateMesh, meta: plateMeta },
          { mesh: fuelMesh, meta: highThreshFuelMeta },
        ],
        highThreshDm,
        bm60,
        100,
        ballistics,
      );
      assert.ok(resSuppressed);
      assert.equal(resSuppressed.fireProbability, 0, '累计伤害低于 fireProtectionHp 时起火概率应被钳制为 0');

      // 场景 B: 40mm 装甲后放置高 HP (5000) 油箱，76mm M79 擦过油箱上方产生多根低伤破片 (单根 <200，总伤 >=200)
      // 跨入 damageMin=200 (expl=0.25) 阶梯时应仅计入一次，fuelExplProb 必须严格等于 0.25（而非 1-(1-0.25)^N）
      const offCenterRes = simulateShot(
        new THREE.Vector3(3, 0.58, 0),
        new THREE.Vector3(-1, 0, 0),
        [
          { mesh: plateMesh, meta: plateMeta },
          { mesh: fuelMesh, meta: highHpFuelMeta },
        ],
        synthDm,
        m79,
        100,
        ballistics,
      );
      assert.ok(offCenterRes);
      const risk = offCenterRes.fireRisks.find((r) => r.nodeName === 'fuel_tank_01_dm');
      assert.ok(risk, '破片命中油箱应生成 fireRisk');
      assert.ok(risk.fireProb > 0.35 && risk.fireProb < 0.85, `起火概率应合理受控，实际: ${risk.fireProb}`);
      assert.equal(
        risk.fuelExplProb,
        0.25,
        `累计跨越 damageMin=200 阶梯应严格仅应用一次 (0.25)，实际: ${risk.fuelExplProb}`,
      );
    });
  });

  describe('R4: T-90M 爆反 (Relict) KE/CE/串联削减消耗与防崩落内衬 (Spall Liner)', () => {
    it('Relict 爆反对 3BK18M 首发射削减 ~600-650mm、消耗后退化 <40mm，且 9M119M1 串联实现 bypass', () => {
      t90mRig.setPose(0, 0);
      const bk18m = requireShell('125mm_3bk_18m', '125mm_2a46_m5_t_90m_user_cannon');
      const atgm9m119 = requireShell('125mm_9m_119m1', '125mm_2a46_m5_t_90m_user_cannon');

      const eraNode = t90mRig.dmData.nodes.ex_era_turret_04_dm;
      assert.ok(eraNode?.isEra);

      // 直接验证 computeEffectiveArmorMm 数学合同
      const intactCe = computeEffectiveArmorMm(eraNode, bk18m, 0, ballistics, 20, {});
      assert.ok(
        intactCe.effectiveMm >= 550 && intactCe.effectiveMm <= 650,
        `完好 Relict 对 3BK18M 等效应在 550-650mm，实际: ${intactCe.effectiveMm}`,
      );

      const consumedCe = computeEffectiveArmorMm(eraNode, bk18m, 0, ballistics, 20, {
        consumedEraNodes: new Set([eraNode.name]),
      });
      assert.ok(
        consumedCe.effectiveMm < 40,
        `已消耗 Relict 等效厚度应退化 < 40mm，实际: ${consumedCe.effectiveMm}`,
      );

      const tandemCe = computeEffectiveArmorMm(eraNode, atgm9m119, 0, ballistics, 20, {
        tandemPrechargeBypass: true,
      });
      assert.ok(
        tandemCe.effectiveMm < 100,
        `9M119M1 串联绕过首层 Relict 等效厚度应 < 100mm，实际: ${tandemCe.effectiveMm}`,
      );

      // 在真实 T-90M 碰撞网格上射向 ex_era_turret_04_dm 中心 [1.38, 1.79, 0.88]
      const eraOrigin = new THREE.Vector3(6.5, 1.79, 0.88);
      const eraDir = new THREE.Vector3(-1, 0, 0);

      // 1) 3BK18M 首发射
      const shotBk1 = simulateShot(
        eraOrigin,
        eraDir,
        t90mRig.entries,
        t90mRig.dmData,
        bk18m,
        100,
        ballistics,
      );
      assert.ok(shotBk1);
      const impBk1 = shotBk1.eraImpacts?.find((e) => e.nodeName === 'ex_era_turret_04_dm');
      assert.ok(impBk1, `首发射击应命中 ex_era_turret_04_dm，实际 layers: ${shotBk1.layersHit.map((l) => l.node.name).join(',')}`);
      assert.equal(impBk1.consumedBeforeHit, false);
      assert.equal(impBk1.consumedAfterHit, true);
      assert.equal(impBk1.isTandemBypass, false);
      assert.ok(impBk1.effectiveReductionMm >= 550 && impBk1.effectiveReductionMm <= 650);

      // 2) 消耗后第 2 发同一射线
      const shotBk2 = simulateShot(
        eraOrigin,
        eraDir,
        t90mRig.entries,
        t90mRig.dmData,
        bk18m,
        100,
        ballistics,
        false,
        { consumedEraNodes: new Set(['ex_era_turret_04_dm']) },
      );
      assert.ok(shotBk2);
      const impBk2 = shotBk2.eraImpacts?.find((e) => e.nodeName === 'ex_era_turret_04_dm');
      assert.ok(impBk2);
      assert.equal(impBk2.consumedBeforeHit, true);
      assert.ok(
        impBk2.effectiveReductionMm < 40,
        `第2发射击同一已消耗 ERA 削减值应 < 40mm，实际: ${impBk2.effectiveReductionMm}`,
      );

      // 3) 9M119M1 串联破甲弹命中完好 Relict
      const shotTandem = simulateShot(
        eraOrigin,
        eraDir,
        t90mRig.entries,
        t90mRig.dmData,
        atgm9m119,
        100,
        ballistics,
      );
      assert.ok(shotTandem);
      const impTandem = shotTandem.eraImpacts?.find((e) => e.nodeName === 'ex_era_turret_04_dm');
      assert.ok(impTandem);
      assert.equal(impTandem.isTandemBypass, true, '9M119M1 应触发 isTandemBypass=true');
      assert.ok(impTandem.effectiveReductionMm < 100, `串联绕过等效消耗应 < 100mm，实际: ${impTandem.effectiveReductionMm}`);
      const eraLayerTandem = shotTandem.layersHit.find((l) => l.node.name === 'ex_era_turret_04_dm');
      assert.equal(eraLayerTandem?.penetrated, true, '9M119M1 应击穿首层 Relict');
    });

    it('3BM60 命中 T-90M 侧/前装甲时 spall_liner 不截断主弹穿深堆叠，并拦截吸收二次破片', () => {
      t90mRig.setPose(0, 0);
      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');

      // 从车体右侧斜前方穿过侧甲与 spall_liner_03_dm (z=+0.9982) 射向车体内部
      const origin = new THREE.Vector3(1.1, 1.08, 4.5);
      const dir = new THREE.Vector3(-0.15, 0, -1).normalize();
      const res = simulateShot(
        origin,
        dir,
        t90mRig.entries,
        t90mRig.dmData,
        bm60,
        100,
        ballistics,
      );
      assert.ok(res);

      const linerLayerIdx = res.layersHit.findIndex((l) => l.node.category === 'spall_liner');
      assert.ok(linerLayerIdx >= 0, `layersHit 应包含 spall_liner，实际: ${res.layersHit.map((l) => l.node.name).join(',')}`);
      assert.equal(res.layersHit[linerLayerIdx].penetrated, true, 'spall_liner 应被穿甲弹直接穿透');
      assert.ok(res.layersHit[linerLayerIdx].effectiveMm <= 10, 'spall_liner 不应提供高主甲等效');
      assert.ok(
        res.layersHit.length > linerLayerIdx + 1 || res.rays.some((r) => r.kind === 'penetrating'),
        'spall_liner 不应截断主弹后续路径',
      );

      assert.ok(
        (res.spallLinerAbsorbedCount ?? 0) > 0,
        `穿过 spall_liner 时应记录拦截破片数量 > 0，实际: ${res.spallLinerAbsorbedCount}`,
      );
      assert.ok(
        res.spallLinerHitNodes && res.spallLinerHitNodes.some((n) => n.startsWith('spall_liner')),
        `应记录命中的 spall_liner 节点，实际: ${res.spallLinerHitNodes?.join(',')}`,
      );
    });
  });
});
