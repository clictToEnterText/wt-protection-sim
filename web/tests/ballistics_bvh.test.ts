import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  computeEffectiveArmorMm,
  evaluateHoverPoint,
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

      // 使用高爆装药 APHE (88mm PzGr 39) 从右低侧贯穿底甲命中 T-90M 车体前右油箱 r_01_dm（中心距驾驶员 0.70m，距车长 2.21m > rOuter=1.89m）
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
      assert.ok(
        resAphe.damagedModules.some((m) => m.node.name === 'driver_dm' && m.cause === 'fuel_explosion'),
        '紧贴 r_01_dm 的驾驶员应受到 fuel_explosion 伤害',
      );
      // 距离改用油箱中心 + 平方衰减后，2.21m 外的车长不应被无故跨车体爆死，仅昏迷 1 人故为 penetrated
      assert.equal(resAphe.outcome, 'penetrated', `期望仅驾驶员受波及 penetrated，实际 ${resAphe.outcome}`);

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

      // 直接验证 computeEffectiveArmorMm 数学合同（严格遵循 WT .blk: thickness * slopeEffect * quality，仅受 *EffectiveThicknessMax 封顶）
      const intactCe0 = computeEffectiveArmorMm(eraNode, bk18m, 0, ballistics, 20, {});
      assert.equal(
        intactCe0.effectiveMm,
        300,
        `完好 Relict 0° 对 3BK18M 应为 20×1×15=300mm，实际: ${intactCe0.effectiveMm}`,
      );
      const intactCe60 = computeEffectiveArmorMm(eraNode, bk18m, 60, ballistics, 20, {});
      assert.ok(
        intactCe60.effectiveMm >= 550 && intactCe60.effectiveMm <= 650,
        `完好 Relict 60° 对 3BK18M 等效应在 550-650mm（受 cumulativeEffectiveThicknessMax=650 封顶），实际: ${intactCe60.effectiveMm}`,
      );
      const bm60Shell = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');
      const intactKe70 = computeEffectiveArmorMm(eraNode, bm60Shell, 70, ballistics, 20, {});
      assert.equal(
        intactKe70.effectiveMm,
        300,
        `完好 Relict 70° 对 3BM60 应按 genericArmorQuality=6.7 达 genericEffectiveThicknessMax=300mm（不被静态参考值 250mm 提前截断），实际: ${intactKe70.effectiveMm}`,
      );
      const softBagNode = t90mRig.dmData.nodes.ex_era_hull_16_dm;
      assert.ok(softBagNode?.isEra);
      const softBagKe0 = computeEffectiveArmorMm(softBagNode, bm60Shell, 0, ballistics, 30, {});
      assert.equal(
        softBagKe0.effectiveMm,
        3,
        `侧裙外层软包 0° 动能等效为 30×1×0.1=3mm（非固定 20mm），实际: ${softBagKe0.effectiveMm}`,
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
      assert.ok(
        res.touchedArmorNodes && res.touchedArmorNodes.length > 0,
        '应记录本次实际接触的装甲/内衬节点 touchedArmorNodes',
      );
      const totalArmorAndLinerCount = Object.values(t90mRig.dmData.nodes).filter(
        (n) =>
          n.category === 'armor' ||
          n.category === 'composite' ||
          n.category === 'spall_liner' ||
          n.category === 'external' ||
          n.isEra ||
          n.isSpallLiner,
      ).length;
      assert.ok(
        res.touchedArmorNodes.length < totalArmorAndLinerCount * 0.25,
        `touchedArmorNodes (${res.touchedArmorNodes.length}) 应远小于全车装甲与内衬总数 (${totalArmorAndLinerCount})`,
      );
      assert.ok(
        res.touchedArmorNodes.some((n) => n.startsWith('spall_liner')),
        'touchedArmorNodes 应包含实际接触的 spall_liner 节点',
      );
    });
  });

  describe('R5: 超压悬停统一文案 & 校准后的燃油爆炸隔板阻挡与乘员生命力', () => {
    const m44Rig = loadVehicleTestRig('us_m44');

    it('超压场景下 evaluateHoverPoint 统一显示绿色“能够击穿”，而实际发射仍结算“超压击毁”', () => {
      m44Rig.setPose(0, 0);
      const he155 = requireShell('155mm_m107', '155mm_m45_user_cannon');
      const origin = new THREE.Vector3(6.5, 1.35, 0);
      const dir = new THREE.Vector3(-1, 0, 0);

      const shot = simulateShot(origin, dir, m44Rig.entries, m44Rig.dmData, he155, 100, ballistics);
      assert.ok(shot);
      assert.equal(shot.outcome, 'destroyed_overpressure', `实际发射应结算超压击毁，实际: ${shot.outcome}`);

      const hover = evaluateHoverPoint(
        origin,
        dir,
        m44Rig.entries,
        m44Rig.dmData,
        he155,
        100,
        ballistics,
        640,
        400,
      );
      assert.ok(hover);
      assert.equal(hover.prediction, 'penetrate', `超压悬停应统一为 penetrate，实际: ${hover.prediction}`);
      assert.equal(hover.predictionText, '能够击穿', `超压悬停标题应为“能够击穿”，实际: ${hover.predictionText}`);
      assert.ok(hover.expectedDamageLabels.length > 0, '超压悬停仍应列出预期受损乘员与模块');
    });

    it('M1A2 外部/引擎室油箱爆燃被 9mm/10mm 装甲隔板完全阻挡，不伤战斗室乘员且不误判燃油爆炸击毁', () => {
      m1a2Rig.setPose(0, 0);
      const bk18m = requireShell('125mm_3bk_18m', '125mm_2a46_m5_t_90m_user_cannon');
      // 射向 M1A2 后部动力舱内油箱 fuel_tank_04_dm (背后有 10mm firewall_armor_04_dm，而 400HP 油箱爆燃穿深仅 6.0mm)
      const origin = new THREE.Vector3(-2.3, 0.93, -4.5);
      const dir = new THREE.Vector3(0, 0, 1);
      const res = simulateShot(origin, dir, m1a2Rig.entries, m1a2Rig.dmData, bk18m, 100, ballistics);
      assert.ok(res);
      const fuelBlastCrewHits = res.damagedModules.filter(
        (m) => m.node.category === 'crew' && m.cause === 'fuel_explosion',
      );
      assert.equal(
        fuelBlastCrewHits.length,
        0,
        `M1A2 动力舱油箱爆燃穿深 6mm 应被 10mm 防火墙完全挡住，不应造成乘员燃油爆炸伤害`,
      );
      assert.notEqual(
        res.outcome,
        'destroyed_fuel',
        `M1A2 被隔板隔绝的油箱爆燃绝不应误判为 destroyed_fuel，实际: ${res.outcome}`,
      );
    });

    it('T-90M 前右/中右油箱无隔板爆燃：基于中心距+平方衰减，r_01 仅波及驾驶员，r_02 白板击毁2人而满级王牌车长存活', () => {
      t90mRig.setPose(0, 0);
      const bk18m = requireShell('125mm_3bk_18m', '125mm_2a46_m5_t_90m_user_cannon');
      const emptyAmmo = new Set(Object.keys(t90mRig.dmData.nodes).filter((k) => k.startsWith('ammo_')));

      // 1) r_01_dm (center ≈ [2.23, 0.91, 0.65]): 距 driver 0.70m, 距 commander 2.21m (> rOuter=1.89m)
      const resR01Stock = simulateShot(
        new THREE.Vector3(2.23, 4.0, 0.65),
        new THREE.Vector3(0, -1, 0),
        t90mRig.entries,
        t90mRig.dmData,
        bk18m,
        100,
        ballistics,
        false,
        { emptyAmmoNodes: emptyAmmo, crewVitality: { level: 0, qualification: 'basic' } },
      );
      assert.ok(resR01Stock);
      assert.equal(resR01Stock.fuelExplosionTriggered, true, '白板车组下前右油箱应触发燃油爆炸');
      assert.equal(
        resR01Stock.crewKnockedOut,
        1,
        `中心距+平方衰减下 r_01_dm 仅波及紧邻驾驶员(0.70m)，2.21m 外车长不应受损，实际昏迷: ${resR01Stock.crewKnockedOut}`,
      );
      assert.equal(resR01Stock.outcome, 'penetrated');

      // 2) r_02_dm (center ≈ [1.17, 0.95, 0.60]): 距 driver 0.92m, 距 commander 1.21m (平方衰减后伤害 ≈ 71.3), 距 gunner 1.68m (≈ 6.8)
      const originR02 = new THREE.Vector3(1.17, 4.0, 0.6);
      const resStock = simulateShot(
        originR02,
        new THREE.Vector3(0, -1, 0),
        t90mRig.entries,
        t90mRig.dmData,
        bk18m,
        100,
        ballistics,
        false,
        { emptyAmmoNodes: emptyAmmo, crewVitality: { level: 0, qualification: 'basic' } },
      );
      assert.ok(resStock);
      assert.equal(resStock.fuelExplosionTriggered, true);
      assert.equal(
        resStock.crewKnockedOut,
        2,
        `白板 40HP 车组在 r_02_dm 爆燃下驾驶员(137.5)与车长(71.3)应昏迷，炮手(6.8)存活，实际昏迷: ${resStock.crewKnockedOut}`,
      );
      assert.equal(resStock.outcome, 'destroyed_fuel', `白板车组应判定为 destroyed_fuel，实际: ${resStock.outcome}`);

      const resAce = simulateShot(
        originR02,
        new THREE.Vector3(0, -1, 0),
        t90mRig.entries,
        t90mRig.dmData,
        bk18m,
        100,
        ballistics,
        false,
        { emptyAmmoNodes: emptyAmmo, crewVitality: { level: 5, qualification: 'ace' } },
      );
      assert.ok(resAce);
      assert.equal(resAce.fuelExplosionTriggered, true, '王牌车组下油箱同样发生爆燃');
      assert.equal(
        resAce.crewKnockedOut,
        1,
        `满级王牌 80HP 车组仅驾驶员昏迷，车长(71.3伤<80HP)应幸存，实际昏迷: ${resAce.crewKnockedOut}`,
      );
      assert.equal(
        resAce.outcome,
        'penetrated',
        `满级王牌车组存活 >=2 人时不应误判 destroyed_fuel，应为 penetrated，实际: ${resAce.outcome}`,
      );
    });
  });

  describe('R6: 出口层不产破片、爆反接触过滤与油箱官方吸片模型', () => {
    it('需求 5: 3BM60 贯穿车体两层侧甲时，入口板产生破片，穿出车体的最后一层出口装甲不生成破片', () => {
      t90mRig.setPose(0, 0);
      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');
      // 从车体右侧穿入、贯穿车体内部并从左侧穿出
      const origin = new THREE.Vector3(0.4, 1.05, 4.5);
      const dir = new THREE.Vector3(0, 0, -1);
      const res = simulateShot(origin, dir, t90mRig.entries, t90mRig.dmData, bm60, 100, ballistics);
      assert.ok(res);
      const penLayers = res.layersHit.filter((l) => l.penetrated);
      assert.ok(penLayers.length >= 2, `应至少击穿入口与出口 2 层装甲，实际: ${penLayers.length}`);

      const mainPenLayers = penLayers.filter(
        (l) => !l.node.name.startsWith('ex_decor_') && !l.node.name.startsWith('track_') && !l.node.name.startsWith('wheel_'),
      );
      assert.ok(mainPenLayers.length >= 2, `应至少击穿入口与出口 2 层主装甲，实际: ${mainPenLayers.length}`);

      const lastPenLayer = mainPenLayers[mainPenLayers.length - 1];
      assert.ok(
        !lastPenLayer.generatedSpall,
        `穿出车体的最后一层出口装甲 (${lastPenLayer.node.name}) 不应生成破片`,
      );
      assert.ok(
        mainPenLayers.slice(0, -1).some((l) => l.generatedSpall === true),
        '入口侧装甲板应正常生成车内二次破片',
      );
    });

    it('需求 6: touchedArmorNodes 精确记录主弹道/串联绕过命中的爆反，不误加入未接触爆反', () => {
      t90mRig.setPose(0, 0);
      const atgm = requireShell('125mm_9m_119m1', '125mm_2a46_m5_t_90m_user_cannon');
      const eraEntry = t90mRig.entries.find((e) => e.meta.isEra && e.meta.name.includes('ex_era_turret_'));
      assert.ok(eraEntry, 'T-90M 应包含炮塔 ERA 节点');
      const box = new THREE.Box3().setFromObject(eraEntry.mesh);
      const center = box.getCenter(new THREE.Vector3());
      // 从车体正前方朝该炮塔爆反块中心射击
      const origin = new THREE.Vector3(center.x + 5.0, center.y, center.z);
      const dir = new THREE.Vector3(-1, 0, 0);

      const res = simulateShot(origin, dir, t90mRig.entries, t90mRig.dmData, atgm, 100, ballistics);
      assert.ok(res);
      assert.ok(res.eraImpacts.length >= 1, '9M119M1 命中炮塔爆反区应记录 eraImpacts');
      for (const imp of res.eraImpacts) {
        assert.ok(
          res.touchedArmorNodes.includes(imp.nodeName),
          `touchedArmorNodes 应包含实际接触的爆反 ${imp.nodeName}`,
        );
      }
      const totalEraNodes = Object.values(t90mRig.dmData.nodes).filter((n) => n.isEra).length;
      const touchedEraCount = res.touchedArmorNodes.filter((n) => t90mRig.dmData.nodes[n]?.isEra).length;
      assert.ok(
        touchedEraCount > 0 && touchedEraCount < totalEraNodes * 0.15,
        `仅应记录少量接触爆反 (${touchedEraCount}/${totalEraNodes})，未接触爆反绝不加入`,
      );
    });

    it('需求 8: 油箱按官方 armorThrough=12mm+壳体强力吸收绝大多数次生破片，并遵循 stopChanceOnDeadPart', () => {
      const bm60 = requireShell('125mm_3bm60', '125mm_2a46_m5_t_90m_user_cannon');
      // 合成靶场：x=0 处 40mm 装甲板，x=-0.55 处满血油箱(armorThickness=2, armorThrough=12, armorQuality=0.45, stopChanceOnDeadPart=0, hp=400)
      const plateGeo = new THREE.BoxGeometry(0.04, 2.5, 2.5);
      const plateMesh = new THREE.Mesh(plateGeo);
      plateMesh.name = 'body_front_dm';
      plateMesh.position.set(0, 0, 0);
      plateMesh.updateMatrixWorld(true);

      const fuelGeo = new THREE.BoxGeometry(0.45, 1.8, 1.8);
      const fuelMesh = new THREE.Mesh(fuelGeo);
      fuelMesh.name = 'fuel_tank_01_dm';
      fuelMesh.position.set(-0.55, 0, 0);
      fuelMesh.updateMatrixWorld(true);

      const plateMeta = {
        name: 'body_front_dm',
        displayName: 'Front Plate',
        category: 'armor' as const,
        armorClass: 'tank_rolled_homogeneous_armor',
        thicknessMm: 40,
        armorQuality: 1.0,
        genericArmorQuality: 1.0,
        cumulativeArmorQuality: 1.0,
        explosiveArmorQuality: 1.0,
        secondaryShatterArmorQuality: 1.0,
        shatterDamageMult: 1.0,
        genericDamageMult: 1.0,
        hp: 500,
        armorThroughMm: 40,
        restrainDamage: 0,
        stopChanceOnDeadPart: 1.0,
        createSecondaryShatters: true,
        hidableInViewer: false,
        ignoreSolidDimension: false,
        isComposite: false,
        isEra: false,
        isSpallLiner: false,
        bbox: [-0.02, -1.25, -1.25, 0.02, 1.25, 1.25] as [number, number, number, number, number, number],
      };
      const fuelMeta = {
        name: 'fuel_tank_01_dm',
        displayName: 'Fuel Tank',
        category: 'fuel' as const,
        armorClass: 'tank_structural_steel',
        thicknessMm: 2.0,
        armorQuality: 0.45,
        genericArmorQuality: 0.45,
        cumulativeArmorQuality: 0.45,
        explosiveArmorQuality: 0.45,
        secondaryShatterArmorQuality: 0.45,
        shatterDamageMult: 1.0,
        genericDamageMult: 1.0,
        hp: 400,
        armorThroughMm: 12.0,
        restrainDamage: 0,
        stopChanceOnDeadPart: 0.0,
        createSecondaryShatters: false,
        hidableInViewer: true,
        ignoreSolidDimension: false,
        isComposite: false,
        isEra: false,
        isSpallLiner: false,
        bbox: [-0.225, -0.9, -0.9, 0.225, 0.9, 0.9] as [number, number, number, number, number, number],
      };
      const synDm = {
        ...t90mRig.dmData,
        vehicleId: 'syn_fuel_absorb',
        displayName: 'Synthetic Fuel Absorb Rig',
        bboxMin: [-2, -2, -2] as [number, number, number],
        bboxMax: [2, 2, 2] as [number, number, number],
        nodes: { body_front_dm: plateMeta, fuel_tank_01_dm: fuelMeta },
      };
      const entries = [
        { mesh: plateMesh, meta: plateMeta },
        { mesh: fuelMesh, meta: fuelMeta },
      ];
      const res = simulateShot(
        new THREE.Vector3(2.0, 0, 0),
        new THREE.Vector3(-1, 0, 0),
        entries,
        synDm as unknown as DmData,
        bm60,
        100,
        ballistics,
      );
      assert.ok(res);
      const spallRays = res.rays.filter((r) => r.kind === 'spall');
      assert.ok(spallRays.length >= 60, `40mm 钢板后应产生大量次生破片，实际: ${spallRays.length}`);

      // 油箱位于 x ∈ [-0.775, -0.325]；被油箱截断的破片终点 x >= -0.78，穿过油箱的破片终点 x < -0.85
      const stoppedByFuel = spallRays.filter((r) => r.to[0] >= -0.79).length;
      const passedFuel = spallRays.filter((r) => r.to[0] < -0.85).length;
      const absorbRatio = stoppedByFuel / spallRays.length;
      assert.ok(
        absorbRatio >= 0.75,
        `官方 armorThrough=12mm 油箱应吸收 >=75% 次生破片，实际吸收 ${stoppedByFuel}/${spallRays.length} (${(absorbRatio * 100).toFixed(1)}%), 穿透 ${passedFuel}`,
      );
      const fuelReport = res.damagedModules.find((m) => m.node.name === 'fuel_tank_01_dm');
      assert.ok(fuelReport && fuelReport.damageDealt > 0, '油箱吸收破片时仍应正常结算自身受损');
    });
  });

  describe('R7: 碎甲弹（HESH）超压判定校准', () => {
    const tigerRig = loadVehicleTestRig('germ_pzkpfw_vi_ausf_h1_tiger');
    const m44Rig = loadVehicleTestRig('us_m44');

    it('105mm M393A2 碎甲弹命中虎式 100mm 首上与 82mm 侧面仅产生内壁崩落破片，不触发超压', () => {
      tigerRig.setPose(0, 0);
      const hesh105 = requireShell('105mm_m393a2', '105mm_m68_user_cannon');

      // 1) 命中虎式首上 100mm 垂直装甲 (y ≈ 1.40, z ≈ 0.35 避开炮盾下方顶盖溅射)
      const frontRes = simulateShot(
        new THREE.Vector3(6.0, 1.4, 0.35),
        new THREE.Vector3(-1, 0, 0),
        tigerRig.entries,
        tigerRig.dmData,
        hesh105,
        100,
        ballistics,
      );
      assert.ok(frontRes);
      assert.ok(
        frontRes.layersHit.some((l) => l.penetrated),
        '127mm HESH 应能崩落击穿虎式 100mm 首上',
      );
      assert.equal(
        frontRes.overpressureBreachNode,
        undefined,
        `HESH 命中 100mm 首上不应触发超压（外部爆炸穿深仅 ~38mm），实际: ${frontRes.overpressureBreachNode}`,
      );
      assert.notEqual(frontRes.outcome, 'destroyed_overpressure');
      assert.ok(
        frontRes.rays.some((r) => r.kind === 'spall'),
        'HESH 击穿主装甲后应正常生成内壁崩落破片',
      );

      // 2) 命中虎式车体侧面 82mm 装甲
      const sideRes = simulateShot(
        new THREE.Vector3(0.0, 1.35, 5.0),
        new THREE.Vector3(0, 0, -1),
        tigerRig.entries,
        tigerRig.dmData,
        hesh105,
        100,
        ballistics,
      );
      assert.ok(sideRes);
      assert.ok(
        sideRes.layersHit.some((l) => l.penetrated),
        '127mm HESH 应能崩落击穿虎式 82mm 侧甲',
      );
      assert.equal(
        sideRes.overpressureBreachNode,
        undefined,
        `HESH 命中 82mm 侧甲不应触发超压，实际: ${sideRes.overpressureBreachNode}`,
      );
      assert.notEqual(sideRes.outcome, 'destroyed_overpressure');
    });

    it('105mm M393A2 碎甲弹直击虎式 25mm 顶盖或 M44 敞篷车时，外部 38mm 爆炸穿深正确触发超压', () => {
      tigerRig.setPose(0, 0);
      const hesh105 = requireShell('105mm_m393a2', '105mm_m68_user_cannon');

      // 1) 从上方垂直命中虎式 25mm 车体前顶盖 / 炮塔顶盖
      const roofRes = simulateShot(
        new THREE.Vector3(1.5, 5.0, 0.35),
        new THREE.Vector3(0, -1, 0),
        tigerRig.entries,
        tigerRig.dmData,
        hesh105,
        100,
        ballistics,
      );
      assert.ok(roofRes);
      assert.ok(
        roofRes.overpressureBreachNode,
        `HESH 外部 38mm 爆炸穿深直击虎式 25mm 顶盖应触发超压，实际结果: ${roofRes.outcome}`,
      );
      assert.equal(roofRes.outcome, 'destroyed_overpressure');

      // 2) 命中 M44 敞篷车
      m44Rig.setPose(0, 0);
      const openTopRes = simulateShot(
        new THREE.Vector3(6.5, 1.35, 0),
        new THREE.Vector3(-1, 0, 0),
        m44Rig.entries,
        m44Rig.dmData,
        hesh105,
        100,
        ballistics,
      );
      assert.ok(openTopRes);
      assert.ok(openTopRes.overpressureBreachNode, 'HESH 命中敞篷车应触发超压');
      assert.equal(openTopRes.outcome, 'destroyed_overpressure');
    });
  });
});
