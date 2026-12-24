#!/usr/bin/env python3
"""
离线提取数据契约校验脚本（独立黑盒校验，只读 data/extracted/ 与 web/public/data/）。
绝不访问或修改原游戏目录。
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
EXTRACTED_DIR = ROOT / "data" / "extracted"
PUBLIC_DATA_DIR = ROOT / "web" / "public" / "data"

EXPECTED_VEHICLE_IDS = [
    "germ_pzkpfw_vi_ausf_h1_tiger",
    "us_m1a2_abrams",
    "us_m44",
    "ussr_t_90m",
]

VALID_CATEGORIES = {
    "armor",
    "composite",
    "spall_liner",
    "external",
    "crew",
    "ammo",
    "fuel",
    "engine",
    "module",
    "gun",
    "helper",
}

VALID_MOUNT_PARTS = {"hull", "turret", "gun"}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def collect_rel_files(base_dir: Path) -> dict[str, Path]:
    assert base_dir.is_dir(), f"目录不存在: {base_dir}"
    return {
        p.relative_to(base_dir).as_posix(): p
        for p in sorted(base_dir.rglob("*"))
        if p.is_file()
    }


def load_json(path: Path) -> Any:
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def verify_sync() -> None:
    ext_files = collect_rel_files(EXTRACTED_DIR)
    pub_files = collect_rel_files(PUBLIC_DATA_DIR)

    assert set(ext_files.keys()) == set(pub_files.keys()), (
        f"文件集合不一致:\n"
        f"  仅在 data/extracted: {sorted(set(ext_files) - set(pub_files))}\n"
        f"  仅在 web/public/data: {sorted(set(pub_files) - set(ext_files))}"
    )

    mismatched: list[str] = []
    for rel, ext_path in ext_files.items():
        pub_path = pub_files[rel]
        if sha256_file(ext_path) != sha256_file(pub_path):
            mismatched.append(rel)

    assert not mismatched, f"SHA-256 字节级不一致的文件: {mismatched}"
    print(f"[PASS] SHA-256 同步校验通过: 共 {len(ext_files)} 个文件完全一致")


def verify_manifest_and_ballistics() -> None:
    manifest = load_json(EXTRACTED_DIR / "manifest.json")
    ballistics = load_json(EXTRACTED_DIR / "ballistics.json")

    vehicles = manifest.get("vehicles", [])
    vehicle_ids = [v["id"] for v in vehicles]
    assert len(vehicles) == 4, f"期望 4 辆载具，实际 {len(vehicles)}: {vehicle_ids}"
    for vid in EXPECTED_VEHICLE_IDS:
        assert vid in vehicle_ids, f"manifest.json 缺少载具 {vid}"
        for fname in ("dm.json", "collision.glb", "visual.glb", "xray.glb"):
            assert (EXTRACTED_DIR / vid / fname).is_file(), f"缺少文件: {vid}/{fname}"

    shells = ballistics.get("shells", [])
    assert manifest.get("shellCount") == len(shells), (
        f"manifest.shellCount ({manifest.get('shellCount')}) != len(shells) ({len(shells)})"
    )
    shell_ids = [s["id"] for s in shells]
    assert len(shell_ids) == len(set(shell_ids)), "ballistics.json 存在重复的 shell.id"

    # 校验 firePresets / defaultFuelDamageEffects / fuelExplosionParams
    fire_presets = ballistics.get("firePresets")
    assert isinstance(fire_presets, dict) and len(fire_presets) > 0, "缺少 firePresets"
    for preset_name in ("fuel_internal", "fuel_exterior"):
        assert preset_name in fire_presets, f"firePresets 缺少 {preset_name}"
        preset = fire_presets[preset_name]
        assert isinstance(preset.get("damage"), (int, float))
        assert isinstance(preset.get("isDamageRelative"), bool)
        assert isinstance(preset.get("maxFireTime"), list) and len(preset["maxFireTime"]) == 2

    default_fuel_de = ballistics.get("defaultFuelDamageEffects")
    assert isinstance(default_fuel_de, dict), "缺少 defaultFuelDamageEffects"
    assert len(default_fuel_de.get("partNames", [])) > 0, "defaultFuelDamageEffects.partNames 为空"
    assert len(default_fuel_de.get("onHit", [])) > 0, "defaultFuelDamageEffects.onHit 为空"
    assert len(default_fuel_de.get("onKill", [])) > 0, "defaultFuelDamageEffects.onKill 为空"

    fuel_expl = ballistics.get("fuelExplosionParams")
    assert isinstance(fuel_expl, dict), "缺少 fuelExplosionParams"
    for key in ("rangeK", "hitPowerK", "armorPowerK", "selfSealingTreshold"):
        assert key in fuel_expl, f"fuelExplosionParams 缺少 {key}"

    # 校验仅 1 个 125mm 2A46M-5 (T-90M) 炮管（无重复）
    weapons_by_id: dict[str, str] = {}
    for s in shells:
        weapons_by_id[s["weaponId"]] = s["weaponLabelEn"]

    t90m_weapons = [
        (wid, lbl)
        for wid, lbl in weapons_by_id.items()
        if "2a46" in wid.lower() or "2a46" in lbl.lower()
    ]
    assert t90m_weapons == [("125mm_2a46_m5_t_90m_user_cannon", "125mm 2A46M-5 (T-90M)")], (
        f"125mm 2A46M-5 炮管列表不符合预期（存在重复或命名不匹配）: {t90m_weapons}"
    )

    # 校验 T-90M 关键弹种字段
    by_bullet = {s["bulletName"]: s for s in shells if s["weaponId"] == "125mm_2a46_m5_t_90m_user_cannon"}
    assert "125mm_9m_119m1" in by_bullet, "缺少 125mm_9m_119m1"
    atgm = by_bullet["125mm_9m_119m1"]
    assert atgm.get("isTandem") is True, f"9M119M1 isTandem 应为 True，实际: {atgm.get('isTandem')}"
    assert atgm.get("cumulativePenMm") == 850.0, f"9M119M1 cumulativePenMm={atgm.get('cumulativePenMm')}"
    assert atgm.get("speedMs") == 470.0, f"9M119M1 speedMs={atgm.get('speedMs')}"
    assert atgm.get("onHitChanceMultFire") == 25.0, f"9M119M1 onHitChanceMultFire={atgm.get('onHitChanceMultFire')}"

    assert "125mm_3bk_18m" in by_bullet, "缺少 125mm_3bk_18m"
    heat = by_bullet["125mm_3bk_18m"]
    assert heat.get("onHitChanceMultExplFuel") == 0.3, f"3BK18M onHitChanceMultExplFuel={heat.get('onHitChanceMultExplFuel')}"
    assert heat.get("onHitChanceMultFire") == 35.0, f"3BK18M onHitChanceMultFire={heat.get('onHitChanceMultFire')}"

    assert "125mm_3bm60" in by_bullet, "缺少 125mm_3bm60"
    apfsds = by_bullet["125mm_3bm60"]
    assert apfsds.get("onHitChanceMultExplFuel") == 0.1, f"3BM60 onHitChanceMultExplFuel={apfsds.get('onHitChanceMultExplFuel')}"

    print(f"[PASS] manifest.json 与 ballistics.json 校验通过（{len(vehicles)} 辆载具, {len(shells)} 发炮弹）")


def verify_articulation_common(vid: str, dm: dict[str, Any], require_limits_table: bool = False) -> None:
    art = dm.get("articulation")
    assert isinstance(art, dict), f"{vid} 缺少 articulation"
    for key in ("turretPivot", "gunPivot", "turretLimits", "visualMounts", "xrayMounts"):
        assert key in art, f"{vid}.articulation 缺少 {key}"

    assert isinstance(art["turretPivot"], list) and len(art["turretPivot"]) == 3
    assert isinstance(art["gunPivot"], list) and len(art["gunPivot"]) == 3
    limits = art["turretLimits"]
    for k in ("yawMin", "yawMax", "pitchMin", "pitchMax"):
        assert isinstance(limits.get(k), (int, float)), f"{vid}.turretLimits 缺少数值 {k}"
    if require_limits_table:
        lt = limits.get("limitsTable")
        assert isinstance(lt, list) and len(lt) > 0, f"{vid}.turretLimits 缺少 limitsTable"
        for row in lt:
            assert isinstance(row, list) and len(row) == 4

    assert isinstance(art["visualMounts"], dict) and len(art["visualMounts"]) > 0
    assert isinstance(art["xrayMounts"], dict) and len(art["xrayMounts"]) > 0
    for mp in list(art["visualMounts"].values()) + list(art["xrayMounts"].values()):
        assert mp in VALID_MOUNT_PARTS, f"{vid} 非法 mountPart: {mp}"


def verify_nodes_common(vid: str, dm: dict[str, Any]) -> None:
    nodes = dm.get("nodes", {})
    assert len(nodes) > 0, f"{vid} nodes 为空"
    for name, node in nodes.items():
        assert node.get("category") in VALID_CATEGORIES, f"{vid}.{name} 非法 category: {node.get('category')}"
        assert node.get("mountPart") in VALID_MOUNT_PARTS, f"{vid}.{name} 非法 mountPart: {node.get('mountPart')}"
        assert isinstance(node.get("bbox"), list) and len(node["bbox"]) == 6


def verify_t90m() -> None:
    dm = load_json(EXTRACTED_DIR / "ussr_t_90m" / "dm.json")
    verify_articulation_common("ussr_t_90m", dm, require_limits_table=True)
    verify_nodes_common("ussr_t_90m", dm)

    nodes: dict[str, dict[str, Any]] = dm["nodes"]
    art = dm["articulation"]

    # 关键挂载分类校验（防回归：车体复合装甲内旧命名 turret_04/05_front_dm 必须为 hull）
    assert nodes["turret_04_front_dm"]["mountPart"] == "hull", "turret_04_front_dm 应为 hull"
    assert nodes["turret_05_front_dm"]["mountPart"] == "hull", "turret_05_front_dm 应为 hull"
    assert nodes["gun_mask_dm"]["mountPart"] == "gun", "gun_mask_dm 应为 gun"
    assert nodes["gun_barrel_02_dm"]["mountPart"] == "gun", "gun_barrel_02_dm 应为 gun"
    assert nodes["gun_barrel_01_dm"]["mountPart"] == "turret", "gun_barrel_01_dm 应为 turret"

    for i in range(23, 31):
        ammo_key = f"ammo_body_{i:02d}_dm"
        assert ammo_key in nodes, f"缺少 {ammo_key}"
        assert nodes[ammo_key]["mountPart"] == "hull", f"{ammo_key} 应为 hull"

    assert nodes["autoloader_dm"]["mountPart"] == "turret", "autoloader_dm 应为 turret"
    assert art["xrayMounts"].get("autoloader_xray") == "turret", "autoloader_xray 应为 turret"
    assert nodes["autoloader_dm"]["mountPart"] == art["xrayMounts"].get("autoloader_xray")

    # spall_liner 节点校验
    spall_liners = [n for n in nodes.values() if n.get("category") == "spall_liner"]
    assert len(spall_liners) >= 10, f"spall_liner 节点数量过少: {len(spall_liners)}"
    assert all(n.get("isSpallLiner") is True for n in spall_liners), "spall_liner 节点缺少 isSpallLiner=True"

    # ERA_Relict 校验
    era_nodes = [n for n in nodes.values() if n.get("isEra") is True]
    assert len(era_nodes) > 0, "ussr_t_90m 缺少 isEra 节点"
    relict_full = [
        n
        for n in era_nodes
        if n.get("armorClass") == "ERA_Relict"
        and n.get("genericEffectiveThicknessMax") == 300.0
        and n.get("cumulativeEffectiveThicknessMax") == 650.0
    ]
    assert len(relict_full) > 0, (
        "缺少具备 genericEffectiveThicknessMax=300 与 cumulativeEffectiveThicknessMax=650 的 ERA_Relict 节点"
    )

    # 油箱与备件履带防误判校验
    fuel_nodes = [n for n in nodes.values() if n.get("category") == "fuel"]
    assert len(fuel_nodes) == 3, f"T-90M 应有 3 个 fuel 节点，实际 {len(fuel_nodes)}"
    for fn in fuel_nodes:
        assert fn.get("fuelInHullInterior") is True, f"{fn['name']} fuelInHullInterior 应为 True"
        assert fn.get("fireParamsPreset") == "fuel_exterior", (
            f"{fn['name']} fireParamsPreset={fn.get('fireParamsPreset')}"
        )

    for decor_key in ("ex_decor_17_dm", "ex_decor_18_dm"):
        assert decor_key in nodes, f"缺少 {decor_key}"
        assert nodes[decor_key]["category"] != "fuel", f"{decor_key} 不应被误分类为 fuel"

    print(
        f"[PASS] ussr_t_90m/dm.json 校验通过（nodes={len(nodes)}, spall_liner={len(spall_liners)}, "
        f"ERA={len(era_nodes)}, fuel={len(fuel_nodes)}）"
    )


def verify_legacy_vehicles() -> None:
    for vid in ("germ_pzkpfw_vi_ausf_h1_tiger", "us_m1a2_abrams", "us_m44"):
        dm = load_json(EXTRACTED_DIR / vid / "dm.json")
        verify_articulation_common(vid, dm, require_limits_table=(vid != "us_m44"))
        verify_nodes_common(vid, dm)

        damage_effects = dm.get("damageEffects")
        assert isinstance(damage_effects, list) and len(damage_effects) > 0, f"{vid} 缺少 damageEffects"
        for part in damage_effects:
            assert isinstance(part.get("partNames"), list) and len(part["partNames"]) > 0
            assert isinstance(part.get("onHit"), list)
            assert isinstance(part.get("onKill"), list)

        fuel_nodes = [n for n in dm["nodes"].values() if n.get("category") == "fuel"]
        assert len(fuel_nodes) >= 2, f"{vid} 油箱节点数量异常: {len(fuel_nodes)}"
        for fn in fuel_nodes:
            assert isinstance(fn.get("isExternalFuel"), bool), f"{vid}.{fn['name']} 缺少 isExternalFuel"
            assert isinstance(fn.get("fuelInHullInterior"), bool), f"{vid}.{fn['name']} 缺少 fuelInHullInterior"
            assert isinstance(fn.get("fireParamsPreset"), str) and fn["fireParamsPreset"], (
                f"{vid}.{fn['name']} 缺少 fireParamsPreset"
            )
            assert isinstance(fn.get("fireProtectionHp"), (int, float)), (
                f"{vid}.{fn['name']} 缺少 fireProtectionHp"
            )

        print(f"[PASS] {vid}/dm.json 向后兼容校验通过（damageEffects={len(damage_effects)}, fuel={len(fuel_nodes)}）")


def main() -> int:
    verify_sync()
    verify_manifest_and_ballistics()
    verify_t90m()
    verify_legacy_vehicles()
    print("[ALL PASS] 离线提取数据契约全部校验通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
