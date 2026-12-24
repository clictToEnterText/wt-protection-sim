import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BallisticsData,
  DmNodeMeta,
  ManifestData,
  MountPart,
  NodeCategory,
  VehicleDmData,
} from '../src/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DATA_DIR = path.resolve(__dirname, '../public/data');

const VALID_CATEGORIES = new Set<NodeCategory>([
  'armor',
  'composite',
  'spall_liner',
  'external',
  'crew',
  'ammo',
  'fuel',
  'engine',
  'module',
  'gun',
  'helper',
]);

const VALID_MOUNT_PARTS = new Set<MountPart>(['hull', 'turret', 'gun']);

function readJson<T>(relPath: string): T {
  const fullPath = path.join(PUBLIC_DATA_DIR, relPath);
  assert.ok(fs.existsSync(fullPath), `缺少公开数据文件: ${relPath}`);
  return JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as T;
}

describe('web/public/data 黑盒数据契约校验', () => {
  const manifest = readJson<ManifestData>('manifest.json');
  const ballistics = readJson<BallisticsData>('ballistics.json');

  it('manifest.json 应包含全部 4 辆载具并关联完整资源文件', () => {
    assert.equal(manifest.version, 1);
    assert.equal(manifest.vehicles.length, 4);
    assert.equal(manifest.shellCount, ballistics.shells.length);

    const ids = manifest.vehicles.map((v) => v.id);
    for (const expectedId of [
      'germ_pzkpfw_vi_ausf_h1_tiger',
      'us_m1a2_abrams',
      'us_m44',
      'ussr_t_90m',
    ]) {
      assert.ok(ids.includes(expectedId), `manifest 缺少 ${expectedId}`);
      for (const asset of ['dm.json', 'collision.glb', 'visual.glb', 'xray.glb']) {
        const assetPath = path.join(PUBLIC_DATA_DIR, expectedId, asset);
        assert.ok(fs.existsSync(assetPath), `缺少资产 ${expectedId}/${asset}`);
        assert.ok(fs.statSync(assetPath).size > 0, `资产文件为空 ${expectedId}/${asset}`);
      }
    }
  });

  it('ballistics.json 应包含 R3 起火/燃油爆炸可追溯参数及唯一 T-90M 125mm 炮弹', () => {
    assert.ok(ballistics.firePresets && Object.keys(ballistics.firePresets).length > 0);
    assert.ok(ballistics.firePresets.fuel_internal);
    assert.ok(ballistics.firePresets.fuel_exterior);
    assert.ok(ballistics.defaultFuelDamageEffects);
    assert.ok(ballistics.defaultFuelDamageEffects.partNames.length > 0);
    assert.ok(ballistics.defaultFuelDamageEffects.onHit.length > 0);
    assert.ok(ballistics.defaultFuelDamageEffects.onKill.length > 0);

    assert.ok(ballistics.fuelExplosionParams);
    assert.equal(ballistics.fuelExplosionParams.rangeK.length, 2);
    assert.ok(ballistics.fuelExplosionParams.hitPowerK > 0);
    assert.ok(ballistics.fuelExplosionParams.armorPowerK > 0);
    assert.equal(ballistics.fuelExplosionParams.selfSealingTreshold.length, 2);

    const weapon2a46Ids = new Set(
      ballistics.shells
        .filter((s) => s.weaponId.includes('2a46') || s.weaponLabelEn.includes('2A46'))
        .map((s) => s.weaponId),
    );
    assert.deepEqual([...weapon2a46Ids], ['125mm_2a46_m5_t_90m_user_cannon']);

    const t90mShells = new Map(
      ballistics.shells
        .filter((s) => s.weaponId === '125mm_2a46_m5_t_90m_user_cannon')
        .map((s) => [s.bulletName, s]),
    );
    assert.equal(t90mShells.size, 6);

    const atgm = t90mShells.get('125mm_9m_119m1');
    assert.ok(atgm);
    assert.equal(atgm.isTandem, true);
    assert.equal(atgm.cumulativePenMm, 850);
    assert.equal(atgm.speedMs, 470);
    assert.equal(atgm.onHitChanceMultFire, 25.0);

    const heat = t90mShells.get('125mm_3bk_18m');
    assert.ok(heat);
    assert.equal(heat.onHitChanceMultExplFuel, 0.3);
    assert.equal(heat.onHitChanceMultFire, 35.0);

    const apfsds = t90mShells.get('125mm_3bm60');
    assert.ok(apfsds);
    assert.equal(apfsds.onHitChanceMultExplFuel, 0.1);
  });

  it('全部 4 辆载具 dm.json 应满足 VehicleDmData 契约、articulation 与油箱/DamageEffects 要求', () => {
    for (const v of manifest.vehicles) {
      const dm = readJson<VehicleDmData>(`${v.id}/dm.json`);
      assert.equal(dm.id, v.id);
      assert.equal(dm.defaultShellId, v.defaultShellId);
      assert.ok(dm.articulation, `${v.id} 缺少 articulation`);
      assert.equal(dm.articulation.turretPivot.length, 3);
      assert.equal(dm.articulation.gunPivot.length, 3);
      assert.ok(dm.articulation.turretLimits.yawMin < dm.articulation.turretLimits.yawMax);
      assert.ok(dm.articulation.turretLimits.pitchMin < dm.articulation.turretLimits.pitchMax);
      assert.ok(Object.keys(dm.articulation.visualMounts).length > 0);
      assert.ok(Object.keys(dm.articulation.xrayMounts).length > 0);

      assert.ok(Array.isArray(dm.damageEffects) && dm.damageEffects.length > 0, `${v.id} 缺少 damageEffects`);

      const nodes = Object.values(dm.nodes) as DmNodeMeta[];
      assert.ok(nodes.length > 0);
      for (const node of nodes) {
        assert.ok(VALID_CATEGORIES.has(node.category), `${v.id}.${node.name} 非法 category`);
        assert.ok(node.mountPart && VALID_MOUNT_PARTS.has(node.mountPart), `${v.id}.${node.name} 非法 mountPart`);
        assert.equal(node.bbox.length, 6);
        if (node.category === 'fuel') {
          assert.equal(typeof node.isExternalFuel, 'boolean');
          assert.equal(typeof node.fuelInHullInterior, 'boolean');
          assert.ok(typeof node.fireParamsPreset === 'string' && node.fireParamsPreset.length > 0);
          assert.equal(typeof node.fireProtectionHp, 'number');
        }
      }
    }
  });

  it('ussr_t_90m/dm.json 应准确包含炮塔/车体/火炮挂载、spall_liner、ERA_Relict 与 3 个车体内部油箱', () => {
    const dm = readJson<VehicleDmData>('ussr_t_90m/dm.json');
    assert.ok(dm.articulation?.turretLimits.limitsTable && dm.articulation.turretLimits.limitsTable.length > 0);

    assert.equal(dm.nodes.turret_04_front_dm?.mountPart, 'hull');
    assert.equal(dm.nodes.turret_05_front_dm?.mountPart, 'hull');
    assert.equal(dm.nodes.gun_mask_dm?.mountPart, 'gun');
    assert.equal(dm.nodes.gun_barrel_02_dm?.mountPart, 'gun');
    assert.equal(dm.nodes.gun_barrel_01_dm?.mountPart, 'turret');
    assert.equal(dm.nodes.autoloader_dm?.mountPart, 'turret');
    assert.equal(dm.articulation?.xrayMounts.autoloader_xray, 'turret');

    for (let i = 23; i <= 30; i += 1) {
      const key = `ammo_body_${String(i).padStart(2, '0')}_dm`;
      assert.equal(dm.nodes[key]?.mountPart, 'hull', `${key} 应挂载在 hull`);
    }

    const spallLiners = Object.values(dm.nodes).filter((n) => n.category === 'spall_liner');
    assert.ok(spallLiners.length >= 10);
    assert.ok(spallLiners.every((n) => n.isSpallLiner === true));

    const eraRelict300_650 = Object.values(dm.nodes).filter(
      (n) =>
        n.isEra === true &&
        n.armorClass === 'ERA_Relict' &&
        n.genericEffectiveThicknessMax === 300 &&
        n.cumulativeEffectiveThicknessMax === 650,
    );
    assert.ok(eraRelict300_650.length > 0, '缺少 genericMax=300 & cumulativeMax=650 的 ERA_Relict 节点');

    const fuels = Object.values(dm.nodes).filter((n) => n.category === 'fuel');
    assert.equal(fuels.length, 3);
    for (const fuel of fuels) {
      assert.equal(fuel.fuelInHullInterior, true);
      assert.equal(fuel.fireParamsPreset, 'fuel_exterior');
    }

    assert.ok(dm.nodes.ex_decor_17_dm && dm.nodes.ex_decor_17_dm.category !== 'fuel');
    assert.ok(dm.nodes.ex_decor_18_dm && dm.nodes.ex_decor_18_dm.category !== 'fuel');
  });
});
