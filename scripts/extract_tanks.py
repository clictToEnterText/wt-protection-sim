"""
Extract War Thunder vehicle models (Visual, X-Ray, Collision/DM), armor & DM metadata,
localization, and ballistics/shell data into frontend-ready glTF (.glb) + JSON assets.

Strictly reads ONLY from workspace `game_backup/` and `data/vromfs/`.
NEVER touches the original game installation directory.
"""
from __future__ import annotations

import csv
import json
import math
import os
import re
import shutil
import struct
import sys
import types
import lzma
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------------------
# Headless shims so tools/Dagor-Asset-Explorer runs without PyQt5/PIL/pylzma
# ---------------------------------------------------------------------------
_m_lzma = types.ModuleType("pylzma")
_m_lzma.decompress = lzma.decompress
_m_lzma.compress = lzma.compress
sys.modules["pylzma"] = _m_lzma

_qt = types.ModuleType("PyQt5")
_qt.__path__ = []
_qtc = types.ModuleType("PyQt5.QtCore")
_qtw = types.ModuleType("PyQt5.QtWidgets")


class _Dummy:
    ExistingFiles = 0

    def __init__(self, *a, **k):
        pass


class _Sig:
    def __init__(self, *a, **k):
        pass

    def emit(self, *a, **k):
        pass

    def connect(self, *a, **k):
        pass


_qtc.QDir = _Dummy
_qtc.Qt = _Dummy
_qtc.QObject = _Dummy
_qtc.pyqtSignal = lambda *a, **k: _Sig()
_qtw.QFileDialog = _Dummy
_qtw.QDialog = _Dummy
sys.modules["PyQt5"] = _qt
sys.modules["PyQt5.QtCore"] = _qtc
sys.modules["PyQt5.QtWidgets"] = _qtw

_pil = types.ModuleType("PIL")
_pil.__path__ = []
_pil_img = types.ModuleType("PIL.Image")
_pil_chops = types.ModuleType("PIL.ImageChops")
_pil_chops.invert = lambda x: x
sys.modules["PIL"] = _pil
sys.modules["PIL.Image"] = _pil_img
sys.modules["PIL.ImageChops"] = _pil_chops

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools" / "Dagor-Asset-Explorer" / "src" / "dae"))
sys.path.insert(0, str(ROOT / "scripts"))

import util.log as dlog

dlog.log = lambda *a, **k: None

from parse.gameres import GameResourcePack
from collres_v3 import parse_collres_v3, _apply_tmatrix


# ---------------------------------------------------------------------------
# Minimal pure-Python glTF 2.0 Binary (.glb) writer
# ---------------------------------------------------------------------------
def write_glb(out_path: Path, meshes_data: list[dict[str, Any]]) -> dict[str, int]:
    """
    meshes_data: list of {
      "name": str,
      "positions": list[tuple[float, float, float]],  # already converted to Three.js RH Y-up
      "indices": list[int],                           # flat triangle indices (len = 3 * num_tris)
    }
    Writes a compact, valid glTF 2.0 .glb with flat/vertex positions + indices + named nodes.
    """
    bin_chunks = bytearray()
    buffer_views = []
    accessors = []
    gltf_meshes = []
    gltf_nodes = []
    scene_nodes = []

    total_verts = 0
    total_tris = 0

    def pad4():
        rem = len(bin_chunks) % 4
        if rem:
            bin_chunks.extend(b"\x00" * (4 - rem))

    for item in meshes_data:
        positions = item["positions"]
        indices = item["indices"]
        if not positions or not indices:
            continue

        name = item["name"]
        total_verts += len(positions)
        total_tris += len(indices) // 3

        # Positions buffer (FLOAT VEC3)
        pad4()
        pos_ofs = len(bin_chunks)
        min_v = [float("inf"), float("inf"), float("inf")]
        max_v = [float("-inf"), float("-inf"), float("-inf")]
        for x, y, z in positions:
            if not (math.isfinite(x) and math.isfinite(y) and math.isfinite(z)):
                x, y, z = 0.0, 0.0, 0.0
            if x < min_v[0]: min_v[0] = x
            if y < min_v[1]: min_v[1] = y
            if z < min_v[2]: min_v[2] = z
            if x > max_v[0]: max_v[0] = x
            if y > max_v[1]: max_v[1] = y
            if z > max_v[2]: max_v[2] = z
            bin_chunks.extend(struct.pack("<3f", x, y, z))
        pos_len = len(bin_chunks) - pos_ofs
        pos_bv_idx = len(buffer_views)
        buffer_views.append({
            "buffer": 0,
            "byteOffset": pos_ofs,
            "byteLength": pos_len,
            "target": 34962,  # ARRAY_BUFFER
        })
        pos_acc_idx = len(accessors)
        accessors.append({
            "bufferView": pos_bv_idx,
            "componentType": 5126,  # FLOAT
            "count": len(positions),
            "type": "VEC3",
            "min": [round(v, 6) for v in min_v],
            "max": [round(v, 6) for v in max_v],
        })

        # Indices buffer (UNSIGNED_SHORT if < 65536 else UNSIGNED_INT)
        pad4()
        idx_ofs = len(bin_chunks)
        use_u16 = len(positions) < 65535
        if use_u16:
            bin_chunks.extend(struct.pack(f"<{len(indices)}H", *indices))
            comp_type = 5123  # UNSIGNED_SHORT
        else:
            bin_chunks.extend(struct.pack(f"<{len(indices)}I", *indices))
            comp_type = 5125  # UNSIGNED_INT
        idx_len = len(bin_chunks) - idx_ofs
        idx_bv_idx = len(buffer_views)
        buffer_views.append({
            "buffer": 0,
            "byteOffset": idx_ofs,
            "byteLength": idx_len,
            "target": 34963,  # ELEMENT_ARRAY_BUFFER
        })
        idx_acc_idx = len(accessors)
        accessors.append({
            "bufferView": idx_bv_idx,
            "componentType": comp_type,
            "count": len(indices),
            "type": "SCALAR",
        })

        mesh_idx = len(gltf_meshes)
        gltf_meshes.append({
            "name": name,
            "primitives": [{
                "attributes": {"POSITION": pos_acc_idx},
                "indices": idx_acc_idx,
                "mode": 4,  # TRIANGLES
            }],
        })
        node_idx = len(gltf_nodes)
        gltf_nodes.append({"name": name, "mesh": mesh_idx})
        scene_nodes.append(node_idx)

    pad4()
    gltf = {
        "asset": {"version": "2.0", "generator": "wt-protection-sim extractor"},
        "scene": 0,
        "scenes": [{"nodes": scene_nodes}],
        "nodes": gltf_nodes,
        "meshes": gltf_meshes,
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(bin_chunks)}],
    }

    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    while len(json_bytes) % 4 != 0:
        json_bytes += b" "

    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_chunks)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(struct.pack("<3I", 0x46546C67, 2, total_len))  # glTF header
        f.write(struct.pack("<2I", len(json_bytes), 0x4E4F534A))  # JSON chunk
        f.write(json_bytes)
        f.write(struct.pack("<2I", len(bin_chunks), 0x004E4942))  # BIN chunk
        f.write(bin_chunks)

    return {"nodes": len(gltf_nodes), "verts": total_verts, "tris": total_tris, "bytes": total_len}


# ---------------------------------------------------------------------------
# Coordinate conversion: Dagor LH (+X fwd, +Y up, +Z right/left) -> glTF/Three.js RH (+X fwd, +Y up, -Z)
# Negating Z flips handedness, so we swap triangle winding (a, b, c) -> (a, c, b).
# ---------------------------------------------------------------------------
def dagor_to_gltf_pos(v: tuple[float, float, float]) -> tuple[float, float, float]:
    return (float(v[0]), float(v[1]), float(-v[2]))


def extract_dynmodel_meshes(
    grp: GameResourcePack,
    res_name: str,
    skeleton_name: str,
    lod: int = 0,
    clip_bbox: tuple[float, ...] | None = None,
) -> list[dict[str, Any]]:
    dyn = grp.getResourceByName(res_name)
    ske = None
    try:
        ske = grp.getResourceByName(skeleton_name)
    except Exception:
        ske = None
    if ske is not None:
        dyn.setGeomNodeTree(ske)
    dyn.computeData()
    actual_lod = min(lod, max(0, dyn.lodCount - 1))
    mdl = dyn.getModel(actual_lod)

    # Optional sanity clip box (with generous 1.2m margin) to ignore misplaced skinned tracks/antennas
    # that lack skin-palette weights in DAE's static export.
    out: list[dict[str, Any]] = []
    for obj in mdl:
        if obj.faceCount == 0:
            continue
        parent_bone = ske.getNodeByName(obj.name) if (ske is not None and not obj.skinned) else None

        # Remap referenced vertices to local compact buffer per object
        vert_map: dict[int, int] = {}
        local_pos: list[tuple[float, float, float]] = []
        local_idx: list[int] = []

        for f in obj.faces:
            # Flip winding when negating Z: (f[0], f[2], f[1])
            for vi in (f[0], f[2], f[1]):
                mapped = vert_map.get(vi)
                if mapped is None:
                    v = mdl.getVertex(vi, parentBone=parent_bone)
                    mapped = len(local_pos)
                    vert_map[vi] = mapped
                    local_pos.append(dagor_to_gltf_pos(v))
                local_idx.append(mapped)

        if not local_pos:
            continue

        # Filter out broken skinned sub-meshes whose vertices blow way outside the vehicle bounds
        if obj.skinned and clip_bbox is not None:
            bx0, by0, bz0, bx1, by1, bz1 = clip_bbox
            # Note clip_bbox is in Dagor coords; glTF Z is negated so [-bz1, -bz0]
            margin = 1.2
            xs = [p[0] for p in local_pos]
            ys = [p[1] for p in local_pos]
            zs = [p[2] for p in local_pos]
            if (
                min(ys) < by0 - margin
                or max(ys) > by1 + 2.0
                or min(xs) < bx0 - margin
                or max(xs) > bx1 + margin
                or min(zs) < -bz1 - margin
                or max(zs) > -bz0 + margin
            ):
                continue

        out.append({"name": obj.name, "positions": local_pos, "indices": local_idx})
    return out


# ---------------------------------------------------------------------------
# Localization loader (UTF-8 CSV with ';' delimiter, strip zero-width spaces)
# ---------------------------------------------------------------------------
def load_lang_csv(path: Path) -> dict[str, dict[str, str]]:
    res: dict[str, dict[str, str]] = {}
    if not path.exists():
        return res
    with open(path, "r", encoding="utf-8-sig", errors="replace") as f:
        reader = csv.reader(f, delimiter=";", quotechar='"')
        header = next(reader, None)
        if not header:
            return res
        en_idx = 1
        zh_idx = 10
        for i, col in enumerate(header):
            c = col.strip("<>").lower()
            if c == "english":
                en_idx = i
            elif c == "chinese":
                zh_idx = i
        for row in reader:
            if not row or len(row) <= max(en_idx, zh_idx):
                continue
            key = row[0]
            en = row[en_idx].replace("\u200b", "").replace("\t", " ").strip()
            zh = row[zh_idx].replace("\u200b", "").replace("\t", " ").strip()
            res[key] = {"en": en, "zh": zh or en}
    return res


# ---------------------------------------------------------------------------
# Parse DamageParts recursively with exact War Thunder property inheritance
# ---------------------------------------------------------------------------
DM_PROP_KEYS = {
    "armorClass",
    "armorThickness",
    "armorThrough",
    "hp",
    "variableThickness",
    "armorEffectiveThicknessMax",
    "genericEffectiveThicknessMax",
    "cumulativeEffectiveThicknessMax",
    "secondaryShatterEffectiveThicknessMax",
    "shatterEffectiveThicknessMax",
    "explosionEffectiveThicknessMax",
    "hidableInViewer",
    "createSecondaryShatters",
    "stopChanceOnDeadPart",
    "restrainDamage",
    "genericDamageMult",
    "cumulativeDamageMult",
    "explosionDamageMult",
    "shatterDamageMult",
    "ShatterDamageMult",
    "pressureDamageMult",
    "armorQuality",
    "genericArmorQuality",
    "genericLongRodArmorQuality",
    "cumulativeArmorQuality",
    "explosionArmorQuality",
    "explosiveFormedProjectileArmorQuality",
    "secondaryShatterArmorQuality",
    "shatterArmorQuality",
    "allowRicochet",
    "ignoreSolidDimension",
    "fireProtectionHp",
    "fireParamsPreset",
    "isComposite",
    "kineticProtectionEquivalent",
    "cumulativeProtectionEquivalent",
    "tandemPrechargeArmorQuality",
}


def flatten_damage_parts(dm_root: dict[str, Any]) -> dict[str, dict[str, Any]]:
    parts: dict[str, dict[str, Any]] = {}

    def walk(block: dict[str, Any], inherited: dict[str, Any], group_path: list[str]):
        cur = dict(inherited)
        # First pass: collect scalar/config overrides at this block level
        for k, v in block.items():
            if not isinstance(v, dict):
                if k in DM_PROP_KEYS:
                    cur[k] = v
        # Second pass: recurse into child blocks
        for k, v in block.items():
            if not isinstance(v, dict):
                continue
            if k.endswith("_dm"):
                part_props = dict(cur)
                for pk, pv in v.items():
                    if not isinstance(pv, dict):
                        part_props[pk] = pv
                part_props["group"] = group_path[0] if group_path else "other"
                part_props["groupPath"] = "/".join(group_path)
                parts[k] = part_props
            else:
                walk(v, cur, group_path + [k])

    walk(dm_root, {}, [])
    return parts


def classify_dm_node(name: str, group: str, armor_class: str, props: dict[str, Any]) -> str:
    """
    Classify each CollNode into high-level viewer categories:
      - 'crew'
      - 'ammo'
      - 'fuel'
      - 'engine' (engine / transmission / radiator / APU)
      - 'spall_liner' (aramid / NBC spall liner)
      - 'module' (cannon_breech / autoloader / turret drives / optics / electronics)
      - 'gun' (gun_barrel*)
      - 'composite' (composite armor blocks / NERA / ERA)
      - 'external' (tracks / wheels / shields / decor / hidable skirts)
      - 'armor' (main hull / turret / mantlet armor plates)
    """
    nl = name.lower()
    gl = group.lower()
    ac = (armor_class or "").lower()

    if gl == "crew" or any(nl.startswith(p) for p in ("driver_dm", "gunner", "loader", "commander_dm", "machine_gunner", "radioman")):
        return "crew"
    if gl == "ammo" or nl.startswith("ammo_"):
        return "ammo"
    if "fuel_tank" in nl or gl.startswith("fuel_tanks"):
        return "fuel"
    if nl in ("engine_dm", "transmission_dm") or nl.startswith("radiator") or "auxiliary_power_unit" in nl or gl in ("power_block", "apu_power_bock"):
        return "engine"
    if "spall_liner" in nl or gl == "hull_spall_liner" or ac in ("armour_aramide_fabric", "nbc_liner_tank"):
        return "spall_liner"
    if (
        gl in ("cannon_breech", "equipment_body_turret", "optics", "commander_panoramic_sight")
        or "cannon_breech" in nl
        or "autoloader" in nl
        or "drive_turret" in nl
        or "turret_hydraulics" in nl
        or "slip_ring" in nl
        or "fire_control" in nl
        or "electronic_equipment" in nl
        or "radio_station" in nl
        or "power_system" in nl
        or "driver_controls" in nl
        or "commander_panoramic_sight" in nl
        or nl.startswith("optic_")
    ):
        return "module"
    if nl.startswith("gun_barrel") and "armor" not in nl:
        return "gun"
    if (
        "composite" in nl
        or "composite" in ac
        or "ner" in ac
        or ac.startswith("era_")
        or "_era_" in ac
        or nl.startswith("ex_era")
        or "chobham" in ac
        or "textolite" in ac
    ):
        return "composite"
    if (
        nl.startswith("wheel_")
        or nl.startswith("track_")
        or gl in ("chassis", "tracks", "body_shields", "body_side_screens", "body_screens", "hull_grille", "turret_grille", "net", "turret_net")
        or nl.startswith("ex_decor")
        or nl.startswith("ex_lantern")
        or nl.startswith("ex_mortar")
        or props.get("hidableInViewer") is True
    ):
        return "external"
    if nl.startswith("cls_") or nl.startswith("emtr_"):
        return "helper"
    return "armor"


# Chinese + English readable part name helpers
PART_LABELS_ZH = {
    "body_front_dm": ("车体前部装甲", "Hull Front"),
    "body_top_dm": ("车体顶部装甲", "Hull Roof"),
    "body_side_dm": ("车体侧面装甲", "Hull Side"),
    "body_back_dm": ("车体后部装甲", "Hull Rear"),
    "body_bottom_dm": ("车体底部装甲", "Hull Floor"),
    "superstructure_front_dm": ("战斗室前部装甲", "Superstructure Front"),
    "superstructure_side_dm": ("战斗室侧面装甲", "Superstructure Side"),
    "superstructure_back_dm": ("战斗室后部装甲", "Superstructure Rear"),
    "superstructure_top_dm": ("战斗室顶部装甲", "Superstructure Roof"),
    "superstructure_bottom_dm": ("战斗室底部装甲", "Superstructure Floor"),
    "turret_front_dm": ("炮塔正面装甲", "Turret Front"),
    "turret_side_dm": ("炮塔侧面装甲", "Turret Side"),
    "turret_back_dm": ("炮塔后部装甲", "Turret Rear"),
    "turret_top_dm": ("炮塔顶部装甲", "Turret Roof"),
    "turret_bottom_dm": ("炮塔底部装甲", "Turret Bottom"),
    "turret_commander_dm": ("车长指挥塔", "Commander's Cupola"),
    "gun_mask_dm": ("主炮炮盾", "Gun Mantlet"),
    "gun_mask_01_dm": ("主炮炮盾组件", "Gun Mantlet Component"),
    "gun_barrel_dm": ("主炮炮管", "Cannon Barrel"),
    "gun_barrel_armor_dm": ("炮管防盾", "Gun Barrel Armor"),
    "cannon_breech_dm": ("炮闩", "Cannon Breech"),
    "engine_dm": ("发动机", "Engine"),
    "transmission_dm": ("变速箱", "Transmission"),
    "driver_dm": ("驾驶员", "Driver"),
    "gunner_dm": ("炮手", "Gunner"),
    "commander_dm": ("车长", "Commander"),
    "loader_dm": ("装填手", "Loader"),
    "machine_gunner_dm": ("机电员/机枪手", "Machine Gunner"),
    "drive_turret_h_dm": ("炮塔水平方向机", "Horizontal Turret Drive"),
    "drive_turret_v_dm": ("火炮高低机", "Vertical Targeting Drive"),
    "driver_controls_dm": ("驾驶操控装置", "Driver Controls"),
    "fire_control_system_dm": ("火控系统", "Fire Control System"),
    "electronic_equipment_dm": ("电子设备", "Electronic Equipment"),
    "power_system_dm": ("动力/供电系统", "Power System"),
    "radio_station_dm": ("无线电台", "Radio"),
    "turret_hydraulics_dm": ("炮塔液压系统", "Turret Hydraulics"),
    "optic_gun_dm": ("炮手瞄准镜", "Gunner Optics"),
    "autoloader_dm": ("自动装弹机", "Autoloader"),
    "autoloader_01_dm": ("自动装弹机组件", "Autoloader Component"),
    "auxiliary_power_unit_dm": ("辅助动力单元 (APU)", "Auxiliary Power Unit"),
    "commander_panoramic_sight_dm": ("车长周视瞄准镜", "Commander Panoramic Sight"),
    "gun_trunnion_dm": ("火炮耳轴", "Gun Trunnion"),
}

ARMOR_CLASS_LABELS = {
    "RHA_tank": ("轧制均质装甲", "Rolled Homogeneous Armor (RHA)"),
    "RHA_tank_modern": ("现代轧制均质装甲", "Modern RHA"),
    "CHA_tank": ("铸造均质装甲", "Cast Homogeneous Armor (CHA)"),
    "CHA_tank_modern": ("现代铸造均质装甲", "Modern CHA"),
    "tank_structural_steel": ("结构钢", "Structural Steel"),
    "tank_steel_wheels": ("负重轮结构钢", "Wheel Structural Steel"),
    "tank_traks": ("履带", "Tracks"),
    "tank_barrel": ("炮管钢", "Gun Barrel Steel"),
    "armor_tank_engine": ("发动机部件", "Engine Block"),
    "steel_tankman": ("车组成员", "Crew Member"),
    "optics_tank": ("光学观瞄设备", "Optics"),
    "armored_glass": ("防弹玻璃", "Bulletproof Glass"),
    "tank_rubber_screens": ("橡胶侧裙", "Rubber-Fabric Screen"),
    "tank_rubber_fabric_screens": ("橡胶侧裙", "Rubber-Fabric Screen"),
    "t_90_rubber_fabric_screens": ("橡胶织物侧裙", "Rubber-Fabric Screen"),
    "aluminum_armor_5083": ("5083 铝合金装甲", "5083 Aluminum Alloy"),
    "aluminium": ("铝合金", "Aluminum"),
    "composite_armor_hull": ("车体复合装甲", "Composite Hull Armor"),
    "composite_armor_turret": ("炮塔复合装甲", "Composite Turret Armor"),
    "composite_armor_hull_us_m1a2": ("M1A2 车体复合装甲", "M1A2 Composite Hull Armor"),
    "composite_armor_turret_us_m1a2": ("M1A2 贫铀复合炮塔装甲", "M1A2 DU Composite Turret Armor"),
    "t_72b_turrert_composite_armor": ("炮塔复合装甲 (T-72B/T-90)", "Turret Composite Armor"),
    "nera_us_m1a2": ("非爆炸反应复合层 (NERA)", "NERA Composite Array"),
    "ERA_Relict": ("爆炸反应装甲 (化石/Relict)", "Relict ERA"),
    "armour_aramide_fabric": ("芳纶防崩落内衬", "Aramid Spall Liner"),
    "nbc_liner_tank": ("三防防崩落内衬", "NBC Spall Liner"),
    "spaced_armor_air": ("间隔装甲空气层", "Spaced Armor Air Gap"),
    "grille_structural_steel": ("格栅装甲", "Slat / Grille Armor"),
    "grille_air": ("格栅空气间隙", "Grille Air Gap"),
    "RHAHH_tank": ("高硬度轧制装甲 (HHS)", "High Hardness Rolled Armor"),
    "RHAHH_tank_modern": ("现代高硬度轧制装甲 (HHS)", "Modern High Hardness Armor"),
}


def humanize_dm_name(name: str) -> tuple[str, str]:
    if name in PART_LABELS_ZH:
        return PART_LABELS_ZH[name]
    nl = name.lower()
    if nl.startswith("ammo_"):
        return ("弹药架", "Ammunition Rack")
    if nl.startswith("fuel_tank"):
        return ("油箱", "Fuel Tank")
    if nl.startswith("radiator"):
        return ("散热器", "Radiator")
    if nl.startswith("wheel_"):
        return ("负重轮/诱导轮", "Road Wheel")
    if nl.startswith("track_"):
        return ("履带", "Track")
    if nl.startswith("optic_"):
        return ("观察镜/观瞄装置", "Optics")
    if nl.startswith("loader_"):
        return ("装填手", "Loader")
    if nl.startswith("gunner_"):
        return ("炮手", "Gunner")
    if nl.startswith("machine_gunner_"):
        return ("机枪手/副炮手", "Machine Gunner")
    if nl.startswith("gun_barrel_"):
        return ("副武器/机枪管", "Secondary Barrel")
    if nl.startswith("gun_mask"):
        return ("炮盾装甲", "Gun Mantlet")
    if nl.startswith("composite_armor_hull"):
        return ("车体复合装甲模块", "Hull Composite Armor")
    if nl.startswith("composite_armor_turret"):
        return ("炮塔复合装甲模块", "Turret Composite Armor")
    if nl.startswith("turret_") and "front" in nl:
        return ("炮塔前部装甲", "Turret Front")
    if nl.startswith("turret_") and "side" in nl:
        return ("炮塔侧面装甲", "Turret Side")
    if nl.startswith("turret_") and "back" in nl:
        return ("炮塔后部装甲", "Turret Rear")
    if nl.startswith("turret_") and "top" in nl:
        return ("炮塔顶部装甲", "Turret Roof")
    if nl.startswith("turret_") and "bottom" in nl:
        return ("炮塔底部装甲", "Turret Floor")
    if nl.startswith("spall_liner"):
        return ("防崩落内衬", "Spall Liner")
    if nl.startswith("ex_era_hull"):
        return ("车体爆炸反应装甲 (化石)", "Hull ERA (Relict)")
    if nl.startswith("ex_era_turret"):
        return ("炮塔爆炸反应装甲 (化石)", "Turret ERA (Relict)")
    if nl.startswith("ex_era"):
        return ("爆炸反应装甲模块", "ERA Module")
    if nl.startswith("autoloader"):
        return ("自动装弹机", "Autoloader")
    if nl.startswith("auxiliary_power_unit"):
        return ("辅助动力单元 (APU)", "Auxiliary Power Unit")
    if nl.startswith("commander_panoramic_sight"):
        return ("车长周视瞄准镜", "Commander Panoramic Sight")
    if nl.startswith("turret_hydraulics"):
        return ("炮塔液压系统", "Turret Hydraulics")
    if nl.startswith("ex_composite_armor"):
        return ("炮塔防RPG格栅网", "Turret Slat Net")
    if nl.startswith("ex_armor_body"):
        return ("车体附加装甲/裙板", "Hull Add-on Armor / Skirt")
    if nl.startswith("ex_armor_turret"):
        return ("炮塔附加装甲", "Turret Add-on Armor")
    if nl.startswith("ex_armor"):
        return ("附加装甲", "Add-on Armor")
    if nl.startswith("ex_decor"):
        return ("外部附件/工具箱", "External Equipment")
    if nl.startswith("cannon_breech"):
        return ("炮闩组件", "Cannon Breech Component")
    if nl.startswith("drive_turret_h"):
        return ("炮塔水平方向机", "Horizontal Turret Drive")
    if nl.startswith("drive_turret_v"):
        return ("火炮高低机", "Vertical Targeting Drive")
    if nl.startswith("body_"):
        return ("车体装甲", "Hull Armor")
    if nl.startswith("superstructure_"):
        return ("战斗室装甲", "Superstructure Armor")
    if nl.startswith("shield_"):
        return ("火炮防盾", "Gun Shield")
    clean = name.replace("_dm", "").replace("_", " ").title()
    return (clean, clean)


def humanize_armor_class(ac: str) -> tuple[str, str]:
    if ac in ARMOR_CLASS_LABELS:
        return ARMOR_CLASS_LABELS[ac]
    acl = ac.lower()
    if "composite" in acl or "nera" in acl or "chobham" in acl:
        return (f"复合装甲 ({ac})", f"Composite Armor ({ac})")
    if "rha" in acl:
        return (f"轧制均质装甲 ({ac})", f"RHA ({ac})")
    if "cha" in acl:
        return (f"铸造均质装甲 ({ac})", f"CHA ({ac})")
    if "era" in acl:
        return (f"爆炸反应装甲 ({ac})", f"ERA ({ac})")
    if "alum" in acl:
        return (f"铝合金装甲 ({ac})", f"Aluminum Armor ({ac})")
    return (ac, ac)


# ---------------------------------------------------------------------------
# Shell & ballistics extraction from unpacked aces.vromfs
# ---------------------------------------------------------------------------
def parse_bullet_entry(
    bullet: dict[str, Any],
    weapon_id: str,
    weapon_label_zh: str,
    weapon_label_en: str,
    explosives: dict[str, Any],
    lang_weapons: dict[str, dict[str, str]],
) -> dict[str, Any]:
    merged = {**bullet, **bullet["rocket"]} if isinstance(bullet.get("rocket"), dict) else bullet
    bname = bullet.get("bulletName") or merged.get("bulletName") or "unknown"
    btype = str(merged.get("bulletType", "ap_tank"))
    caliber_m = float(merged.get("caliber") or bullet.get("caliber") or 0.075)
    speed = float(merged.get("speed") or merged.get("startSpeed") or merged.get("endSpeed") or 800.0)
    mass = float(merged.get("mass") or 5.0)
    cx = float(merged.get("Cx") or merged.get("dragCx") or 0.35)
    expl_type = str(merged.get("explosiveType", "") or "")
    expl_mass = float(merged.get("explosiveMass", 0.0) or 0.0)
    expl_types_map = explosives.get("explosiveTypes", explosives)
    tnt_mult = 1.0
    if expl_type and expl_type in expl_types_map and isinstance(expl_types_map[expl_type], dict):
        tnt_mult = float(expl_types_map[expl_type].get("strengthEquivalent", 1.0))
    tnt_kg = expl_mass * tnt_mult

    # Extract penetration parameters: either DeMarre / Lanz-Odermatt or explicit armorpower table or cumulativeDamage
    dmg = merged.get("damage", {})
    kin = dmg.get("kinetic", {}) if isinstance(dmg, dict) else {}
    cum = merged.get("cumulativeDamage", {}) if isinstance(merged.get("cumulativeDamage"), dict) else {}
    armorpower = merged.get("armorpower", {}) if isinstance(merged.get("armorpower"), dict) else {}

    # Compute base 0m / 0deg penetration (mm RHA) using WT's exact formulas when kinetic block uses DeMarre or Lanz-Odermatt
    ap_table: list[list[float]] = []
    for k, v in armorpower.items():
        m = re.match(r"ArmorPower(\d+)m", k)
        if m and isinstance(v, list) and len(v) >= 2:
            ap_table.append([float(v[1]), float(v[0])])
    ap_table.sort(key=lambda x: x[0])

    # Calculate War Thunder DeMarre or Lanz-Odermatt parameters
    demarre = None
    if "demarrePenetrationK" in kin:
        demarre = {
            "k": float(kin.get("demarrePenetrationK", 1.0)),
            "speedPow": float(kin.get("demarreSpeedPow", 1.43)),
            "massPow": float(kin.get("demarreMassPow", 0.71)),
            "caliberPow": float(kin.get("demarreCaliberPow", 1.07)),
        }
    lanz = None
    if "lanzOdermattWorkingLength" in kin or "lanzOdermattMaterial" in kin:
        lanz = {
            "material": str(kin.get("lanzOdermattMaterial", "tungsten")),
            "workingLengthMm": float(kin.get("lanzOdermattWorkingLength", 500.0)),
            "density": float(kin.get("lanzOdermattDensity", 17500.0)),
            "frustumLengthMm": float(kin.get("lanzOdermattFrustumLength", 0.0)),
        }

    # Look up localized shell name
    loc = lang_weapons.get(f"weapons/{weapon_id}/{bname}") or lang_weapons.get(bname) or {}
    label_en = loc.get("en") or bname
    label_zh = loc.get("zh") or label_en

    # Pressure / Overpressure parameters for HE / HEAT / HESH
    explode_armor_power = float(merged.get("explodeArmorPower", 0.0))
    explode_radius = merged.get("explodeRadius", [0.0, 0.0])
    shatter_dmg = dmg.get("shatter", {}) if isinstance(dmg, dict) else {}
    fuse_delay = float(merged.get("fuseDelayDist", 0.0))
    explode_thresh = float(merged.get("explodeTreshold", 0.0))

    cum_pen = float(cum.get("armorPower", 0.0)) if cum else 0.0

    pen_kind = "kinetic"
    if "he_frag" in btype or btype in ("smoke_tank",):
        pen_kind = "he"
    elif btype in ("hesh_tank",):
        pen_kind = "hesh"
    elif cum_pen > 0 and ("heat" in btype or "atgm" in btype):
        pen_kind = "heat"
    elif "apds_fs" in btype or lanz is not None:
        pen_kind = "apfsds"
    elif "apds" in btype or "apcr" in btype:
        pen_kind = "subcaliber"
    elif tnt_kg > 0.005:
        pen_kind = "aphe"

    penetrator_mass = float(merged.get("damageMass", mass))
    penetrator_caliber = float(merged.get("damageCaliber", caliber_m))
    ballistic_caliber = float(merged.get("ballisticCaliber", penetrator_caliber))
    has_pressure_damage = bool(merged.get("pressureDamage") or bullet.get("pressureDamage"))
    cum_dmg = float(cum.get("damage", 0.0)) if cum else 0.0

    # Resolve official secondary shatters preset (HEAT/HESH/ATGM use cumulativeSecondaryShattersPreset)
    sec_preset = merged.get("secondaryShattersPreset", "ap")
    cum_sec_preset = merged.get("cumulativeSecondaryShattersPreset") or (cum.get("secondaryShattersPreset") if cum else None)
    if pen_kind == "hesh":
        sec_preset = cum_sec_preset or "hesh"
    elif pen_kind == "heat":
        sec_preset = cum_sec_preset or ("heat_fs" if "heat_fs" in btype else "heat")

    # Parse RealShatters angle segments from damage.shatter
    raw_segs = shatter_dmg.get("segment") if isinstance(shatter_dmg, dict) else None
    shatter_segments: list[dict[str, Any]] = []
    if isinstance(raw_segs, dict):
        raw_segs = [raw_segs]
    if isinstance(raw_segs, list):
        for seg in raw_segs:
            if not isinstance(seg, dict):
                continue
            ang = seg.get("angles", [0.0, 180.0])
            shatter_segments.append({
                "angles": [float(ang[0]), float(ang[1])] if isinstance(ang, list) and len(ang) >= 2 else [0.0, 180.0],
                "countPortion": float(seg.get("countPortion", 1.0)),
                "radiusScale": float(seg.get("radiusScale", 1.0)),
                "penetrationScale": float(seg.get("penetrationScale", 1.0)),
                "damageScale": float(seg.get("damageScale", 1.0)),
            })

    shatter_cfg = merged.get("shatterDamage", {}) if isinstance(merged.get("shatterDamage"), dict) else {}
    breach_cone = float(shatter_cfg.get("breachConeAngle", 45.0))
    model_name_str = str(merged.get("gbufferModelName") or merged.get("modelName") or "")

    is_tandem = "tandem" in btype.lower()
    on_hit_fire_mult = cum.get("onHitChanceMultFire")
    if on_hit_fire_mult is None:
        on_hit_fire_mult = merged.get("onHitChanceMultFire")
    if on_hit_fire_mult is None:
        on_hit_fire_mult = bullet.get("onHitChanceMultFire")

    on_hit_expl_fuel_mult = cum.get("onHitChanceMultExplFuel")
    if on_hit_expl_fuel_mult is None:
        on_hit_expl_fuel_mult = merged.get("onHitChanceMultExplFuel")
    if on_hit_expl_fuel_mult is None:
        on_hit_expl_fuel_mult = bullet.get("onHitChanceMultExplFuel")

    entry: dict[str, Any] = {
        "id": f"{weapon_id}__{bname}",
        "bulletName": bname,
        "labelZh": label_zh,
        "labelEn": label_en,
        "weaponId": weapon_id,
        "weaponLabelZh": weapon_label_zh,
        "weaponLabelEn": weapon_label_en,
        "bulletType": btype,
        "penKind": pen_kind,
        "caliberMm": round(caliber_m * 1000.0, 2),
        "damageCaliberMm": round(penetrator_caliber * 1000.0, 2),
        "ballisticCaliberMm": round(ballistic_caliber * 1000.0, 2),
        "massKg": mass,
        "damageMassKg": penetrator_mass,
        "speedMs": speed,
        "cx": cx,
        "explosiveType": expl_type,
        "explosiveMassKg": expl_mass,
        "tntEquivalentKg": round(tnt_kg, 4),
        "hasPressureDamage": has_pressure_damage,
        "explodeArmorPowerMm": explode_armor_power,
        "explodeRadiusM": explode_radius if isinstance(explode_radius, list) else [explode_radius, explode_radius],
        "fuseDelayDistM": fuse_delay,
        "explodeThresholdMm": explode_thresh,
        "cumulativePenMm": cum_pen,
        "cumulativeDistM": float(cum.get("distance", 0.0)) if cum else 0.0,
        "cumulativeDamage": cum_dmg,
        "armorPowerTable": ap_table,
        "demarre": demarre,
        "lanzOdermatt": lanz,
        "ricochetPreset": merged.get("ricochetPreset", "default"),
        "slopeEffectPreset": merged.get("slopeEffectPreset", "ap"),
        "normalizationPreset": merged.get("normalizationPreset", "default"),
        "secondaryShattersPreset": sec_preset,
        "hasShatter": bool(shatter_dmg),
        "useRealShatters": bool(shatter_dmg.get("useRealShatters", False)) if isinstance(shatter_dmg, dict) else False,
        "shatterCountPortion": float(shatter_dmg.get("countPortion", 1.0)) if isinstance(shatter_dmg, dict) else 1.0,
        "shatterSegments": shatter_segments,
        "breachConeAngleDeg": breach_cone,
        "modelName": model_name_str,
    }
    if is_tandem:
        entry["isTandem"] = True
    if on_hit_fire_mult is not None:
        entry["onHitChanceMultFire"] = float(on_hit_fire_mult)
    if on_hit_expl_fuel_mult is not None:
        entry["onHitChanceMultExplFuel"] = float(on_hit_expl_fuel_mult)
    return entry


def load_weapon_shells(
    weapons_dir: Path,
    weapon_specs: list[tuple[str, str, str, list[str] | None]],
    explosives: dict[str, Any],
    lang_weapons: dict[str, dict[str, str]],
) -> list[dict[str, Any]]:
    shells: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for wfile, w_zh, w_en, wanted_names in weapon_specs:
        p = weapons_dir / wfile
        if not p.exists():
            print(f"  [WARN] Missing weapon file: {p}")
            continue
        data = json.loads(p.read_text(encoding="utf-8"))
        wid = p.stem

        # Collect top-level "bullet" + all bullet blocks inside ammo modifications
        candidates: list[dict[str, Any]] = []
        if isinstance(data.get("bullet"), dict):
            candidates.append(data["bullet"])
        elif isinstance(data.get("bullet"), list):
            candidates.extend(b for b in data["bullet"] if isinstance(b, dict))

        for k, v in data.items():
            if isinstance(v, dict) and "bullet" in v:
                b = v["bullet"]
                if isinstance(b, dict):
                    candidates.append(b)
                elif isinstance(b, list):
                    candidates.extend(x for x in b if isinstance(x, dict))

        for b in candidates:
            bname = b.get("bulletName")
            if not bname:
                continue
            if wanted_names is not None and bname not in wanted_names:
                continue
            sid = f"{wid}__{bname}"
            if sid in seen_ids:
                continue
            seen_ids.add(sid)
            shells.append(parse_bullet_entry(b, wid, w_zh, w_en, explosives, lang_weapons))

    return shells


# ---------------------------------------------------------------------------
# Main Tank Extractor
# ---------------------------------------------------------------------------
TANKS_CONFIG = [
    {
        "id": "germ_pzkpfw_vi_ausf_h1_tiger",
        "grp": "game_backup/content/base/res/tanks/germ_pzkpfw_vi_ausf_h1_tiger.grp",
        "blk": "data/vromfs/aces/aces.vromfs.bin_u/gamedata/units/tankmodels/germ_pzkpfw_vi_ausf_h1_tiger.blk",
        "modelName": "pzkpfw_VI_ausf_h1_tiger",
        "nameZh": "虎式 H1 重型坦克",
        "nameEn": "Tiger H1",
        "nation": "germany",
        "era": "WWII (BR 5.7)",
        "isOpenTop": False,
        "visualLod": 1,
        "mainWeaponId": "88mm_kwk36_user_cannon",
        "recommendedAmmo": 23,
        "defaultShellId": "88mm_kwk36_user_cannon__88mm_pzgr",
    },
    {
        "id": "us_m1a2_abrams",
        "grp": "game_backup/content/base/res/tanks/usa_m1a2_abrams.grp",
        "blk": "data/vromfs/aces/aces.vromfs.bin_u/gamedata/units/tankmodels/us_m1a2_abrams.blk",
        "modelName": "m1a2_abrams",
        "nameZh": "M1A2 艾布拉姆斯主战坦克",
        "nameEn": "M1A2 Abrams",
        "nation": "usa",
        "era": "Modern MBT (BR 12.7)",
        "isOpenTop": False,
        "visualLod": 1,
        "mainWeaponId": "120mm_m256_m1a2_user_cannon",
        "recommendedAmmo": 20,
        "defaultShellId": "120mm_m256_m1a2_user_cannon__120mm_m829a2",
    },
    {
        "id": "us_m44",
        "grp": "game_backup/content/base/res/tanks/usa_m44.grp",
        "blk": "data/vromfs/aces/aces.vromfs.bin_u/gamedata/units/tankmodels/us_m44.blk",
        "modelName": "m44",
        "nameZh": "M44 155毫米自行榴弹炮 (敞篷)",
        "nameEn": "M44 155mm SPH (Open-Top)",
        "nation": "usa",
        "era": "Cold War SPH (BR 4.0)",
        "isOpenTop": True,
        "visualLod": 1,
        "mainWeaponId": "155mm_m45_user_cannon",
        "recommendedAmmo": 24,
        "defaultShellId": "155mm_m45_user_cannon__155mm_m107",
    },
    {
        "id": "ussr_t_90m",
        "grp": "game_backup/content/base/res/tanks/ussr_t_90m.grp",
        "blk": "data/vromfs/aces/aces.vromfs.bin_u/gamedata/units/tankmodels/ussr_t_90m_2020.blk",
        "modelName": "t_90m",
        "nameZh": "T-90M 突破-3 主战坦克",
        "nameEn": "T-90M Proryv-3",
        "nation": "ussr",
        "era": "Modern MBT (BR 12.0)",
        "isOpenTop": False,
        "visualLod": 1,
        "mainWeaponId": "125mm_2a46_m5_t_90m_user_cannon",
        "recommendedAmmo": 23,
        "defaultShellId": "125mm_2a46_m5_t_90m_user_cannon__125mm_3bm60",
    },
]

CURATED_WEAPONS = [
    ("88mm_kwk36_user_cannon.blk", "88mm KwK36 (虎式 H1)", "88mm KwK36 (Tiger H1)", ["88mm_pzrg_39", "88mm_pzgr", "88mm_sprgr", "88mm_grhl39", "88mm_pzrg_40"]),
    ("85mm_zis_s_53_user_cannon.blk", "85mm ZIS-S-53 (T-34-85)", "85mm ZIS-S-53 (T-34-85)", ["85mm_br_365a", "85mm_br_365k", "85mm_br_365p", "85mm_o_365k"]),
    ("76mm_m1_user_cannon.blk", "76mm M1 (谢尔曼/M18)", "76mm M1 (M4A3/M18)", ["76mm_m62", "76mm_m79", "76mm_m93", "76mm_m42a1"]),
    ("122mm_d25t_user_cannon.blk", "122mm D-25T (IS-2)", "122mm D-25T (IS-2)", ["122mm_br_471", "122mm_br_471b", "122mm_of_471"]),
    ("155mm_m45_user_cannon.blk", "155mm M45 (M44 榴弹炮)", "155mm M45 (M44 SPH)", ["155mm_m107", "155mm_m110"]),
    ("120mm_m256_m1a2_user_cannon.blk", "120mm M256 (M1A2)", "120mm M256 (M1A2)", ["120mm_m829a2", "120mm_m829", "120mm_m830a1", "120mm_m830", "120mm_m908"]),
    ("125mm_2a46_m5_t_90m_user_cannon.blk", "125mm 2A46M-5 (T-90M)", "125mm 2A46M-5 (T-90M)", ["125mm_3bm60", "125mm_3bm42_2", "125mm_3bk_18m", "125mm_3of_26", "125mm_9m_119m1", "125mm_3of_82"]),
    ("105mm_m68_user_cannon.blk", "105mm M68 (M60/豹1)", "105mm M68 (L7/M68)", ["105mm_m735", "105mm_m456", "105mm_m393a2", "105mm_m728"]),
]


def parse_ammo_stowages(blk: dict[str, Any], weapon_id: str, recommended_ammo: int) -> dict[str, Any]:
    ammo_stowages = blk.get("ammoStowages", {})
    ammo1 = ammo_stowages.get("ammo1", {}) if isinstance(ammo_stowages, dict) else {}

    # Main cannon max bullets from commonWeapons
    max_ammo = 0
    cw = blk.get("commonWeapons", {})
    weapons = cw.get("Weapon", []) if isinstance(cw, dict) else []
    if isinstance(weapons, dict):
        weapons = [weapons]
    for w in weapons:
        if isinstance(w, dict) and w.get("trigger") == "gunner0" and "bullets" in w:
            max_ammo = int(w["bullets"])
            break

    remove_loaded = bool(ammo1.get("removeLoadedAmmo", False))
    default_fatal_expl = bool(ammo1.get("fatalExplosion", True))
    default_fatal_fire = bool(ammo1.get("fatalFire", True))

    raw_shells = ammo1.get("shells", [])
    if isinstance(raw_shells, dict):
        raw_shells = [raw_shells]
    elif not isinstance(raw_shells, list):
        raw_shells = []

    raw_charges = ammo1.get("charges", [])
    if isinstance(raw_charges, dict):
        raw_charges = [raw_charges]
    elif not isinstance(raw_charges, list):
        raw_charges = []

    charge_nodes: list[str] = []
    for ch_stage in raw_charges:
        if not isinstance(ch_stage, dict):
            continue
        for k, v in ch_stage.items():
            if k.endswith("_dm") and isinstance(v, dict):
                charge_nodes.append(k)

    slots: list[dict[str, Any]] = []
    total_cap = 0
    for stage_idx, stage in enumerate(raw_shells):
        if not isinstance(stage, dict):
            continue
        first_stage = bool(stage.get("firstStage", False))
        fatal_expl = bool(stage.get("fatalExplosion", default_fatal_expl))
        fatal_fire = bool(stage.get("fatalFire", default_fatal_fire))
        for k, v in stage.items():
            if k.endswith("_dm") and isinstance(v, dict):
                cap = int(v.get("count", 1))
                total_cap += cap
                slot: dict[str, Any] = {
                    "nodeName": k,
                    "capacity": cap,
                    "stageIndex": stage_idx,
                    "firstStage": first_stage,
                    "fatalExplosion": fatal_expl,
                    "fatalFire": fatal_fire,
                }
                if len(slots) < len(charge_nodes):
                    slot["chargeNodeName"] = charge_nodes[len(slots)]
                slots.append(slot)

    if max_ammo <= 0:
        max_ammo = total_cap

    return {
        "weaponId": weapon_id,
        "maxAmmo": max_ammo,
        "recommendedAmmo": min(recommended_ammo, max_ammo),
        "removeLoadedAmmo": remove_loaded,
        "isTwoPiece": len(charge_nodes) > 0,
        "slots": slots,
    }


HULL_ONLY_GROUPS = {
    "hull_front_composite_armor",
    "hull",
    "hull_spall_liner",
    "fuel_tanks",
    "fuel_tanks_exterior",
    "power_block",
    "apu_power_bock",
    "chassis",
    "tracks",
    "hull_grille",
    "hull_grille_armor",
    "era_hull_front_main",
    "era_hull_front_driver",
    "relict_era_hull_inner",
    "relict_era_hull_side_bag",
    "body_side_screens",
    "body_screens",
    "side_skirts",
    "ex_armor_era_side_addition",
    "ex_armor_era_hull_driver",
    "decor",
}

TURRET_ONLY_GROUPS = {
    "turret_net",
    "turret_grille",
    "turret_grille_armor",
    "era_turret_front",
    "hull_turret_spaced_armor",
    "commander_panoramic_sight",
    "net",
}


def get_skeleton_world_pivot(ske: Any, bone_name: str, fallback: tuple[float, float, float]) -> list[float]:
    if ske is not None:
        nd = ske.getNodeByName(bone_name)
        if nd is not None and hasattr(nd, "wtm"):
            wtm = nd.wtm
            return [round(float(wtm[0][3]), 4), round(float(wtm[1][3]), 4), round(float(-wtm[2][3]), 4)]
    return [round(fallback[0], 4), round(fallback[1], 4), round(fallback[2], 4)]


def resolve_bone_mount(ske: Any, obj_name: str, is_xray: bool = False) -> str | None:
    if ske is None:
        return None
    base = obj_name[:-3] if obj_name.endswith("_dm") else obj_name
    candidates = [obj_name, base]
    if is_xray:
        candidates.append(base + "_xray")
    for cand in candidates:
        nd = ske.getNodeByName(cand)
        if nd is not None:
            cur = nd
            while cur is not None:
                bn = getattr(cur, "name", "")
                if bn == "bone_gun":
                    return "gun"
                if bn == "bone_turret":
                    return "turret"
                cur = getattr(cur, "parent", None)
            return "hull"
    return None


def extract_turret_limits(blk: dict[str, Any]) -> dict[str, Any]:
    cw = blk.get("commonWeapons", {})
    weapons = cw.get("Weapon", []) if isinstance(cw, dict) else []
    if isinstance(weapons, dict):
        weapons = [weapons]
    for w in weapons:
        if isinstance(w, dict) and w.get("trigger") == "gunner0":
            lim = w.get("limits", {}) if isinstance(w.get("limits"), dict) else {}
            yaw = lim.get("yaw", [-180.0, 180.0])
            pitch = lim.get("pitch", [-5.0, 20.0])
            res: dict[str, Any] = {
                "yawMin": float(yaw[0]) if isinstance(yaw, list) and len(yaw) >= 2 else -180.0,
                "yawMax": float(yaw[1]) if isinstance(yaw, list) and len(yaw) >= 2 else 180.0,
                "pitchMin": float(pitch[0]) if isinstance(pitch, list) and len(pitch) >= 2 else -5.0,
                "pitchMax": float(pitch[1]) if isinstance(pitch, list) and len(pitch) >= 2 else 20.0,
            }
            raw_table = w.get("limitsTable")
            table_rows: list[list[float]] = []
            if isinstance(raw_table, dict):
                for _, row in raw_table.items():
                    if isinstance(row, list) and len(row) >= 4:
                        table_rows.append([float(row[0]), float(row[1]), float(row[2]), float(row[3])])
            elif isinstance(raw_table, list):
                for row in raw_table:
                    if isinstance(row, list) and len(row) >= 4:
                        table_rows.append([float(row[0]), float(row[1]), float(row[2]), float(row[3])])
            if table_rows:
                res["limitsTable"] = table_rows
            return res
    return {"yawMin": -180.0, "yawMax": 180.0, "pitchMin": -5.0, "pitchMax": 20.0}


def classify_dm_mount_part(
    name: str,
    dm: dict[str, Any],
    ske: Any,
    xske: Any,
    turret_pivot: list[float],
    node_bbox: list[float],
    model_name: str,
) -> str:
    # Tier 1: Deterministic skeleton ancestor chain (visual & xray skeletons)
    m1 = resolve_bone_mount(ske, name, is_xray=False)
    if m1 is not None:
        return m1
    m2 = resolve_bone_mount(xske, name, is_xray=True)
    if m2 is not None:
        return m2

    # Tier 2: Deterministic DamageParts group & explicit DM node rules
    nl = name.lower()
    grp = str(dm.get("group", "other"))

    if nl.startswith("cls_gun"):
        return "gun"
    if nl.startswith("cls_turret"):
        return "turret"
    if nl.startswith("cls_body"):
        return "hull"

    if nl.startswith("gun_mask") or nl.startswith("gun_barrel_armor") or nl.startswith("cannon_breech") or nl.startswith("gun_barrel"):
        return "gun"

    if (
        nl.startswith("autoloader")
        or nl.startswith("commander_panoramic_sight")
        or nl.startswith("turret_commander")
        or nl.startswith("drive_turret_h")
        or nl.startswith("drive_turret_v")
        or nl.startswith("fire_control_system")
        or nl.startswith("radio_station")
        or nl.startswith("optic_turret_")
        or nl.startswith("optic_gun")
    ):
        return "turret"

    if grp == "ex_armor_era_hull_turret":
        return "turret" if nl.startswith("ex_armor_turret") else "hull"

    if grp in TURRET_ONLY_GROUPS:
        return "turret"

    if grp in HULL_ONLY_GROUPS:
        return "hull"

    if grp == "ammo":
        if nl.startswith("ammo_turret") and model_name != "m44":
            return "turret"
        return "hull"

    if grp == "optics":
        if nl.startswith("optic_body") and node_bbox[1] > turret_pivot[1] + 0.25:
            return "turret"
        if "turret" in nl:
            return "turret"
        return "hull"

    if grp == "turret":
        # Legacy hull bulkheads / tubs in Tiger & Abrams sometimes live in 'turret' group
        if node_bbox[4] <= turret_pivot[1] or ((node_bbox[3] - node_bbox[0]) > 4.5 and node_bbox[1] < turret_pivot[1] - 0.3):
            return "hull"
        return "turret"

    if grp in ("hull_RHA", "hull_CHA", "rha_plates"):
        if nl.startswith("turret_") and node_bbox[1] >= turret_pivot[1]:
            return "turret"
        return "hull"

    if grp == "mask":
        if nl.startswith("ex_armor_body"):
            return "hull"
        if nl.startswith("turret_") and node_bbox[1] >= turret_pivot[1]:
            return "turret"
        return "hull"

    if nl.startswith("turret_hydraulics"):
        return "turret" if node_bbox[1] >= turret_pivot[1] else "hull"

    if nl.startswith("turret_") and node_bbox[1] >= turret_pivot[1]:
        return "turret"

    return "hull"


def parse_damage_effects_rules(raw_rules: Any) -> list[dict[str, Any]]:
    if isinstance(raw_rules, dict):
        raw_rules = [raw_rules]
    if not isinstance(raw_rules, list):
        return []
    out: list[dict[str, Any]] = []
    for r in raw_rules:
        if not isinstance(r, dict):
            continue
        fire_v = float(r.get("fire", 0.0) or 0.0)
        expl_v = float(r.get("expl", 0.0) or 0.0)
        full_expl_v = r.get("full_expl")
        if fire_v <= 0.0 and expl_v <= 0.0 and (full_expl_v is None or float(full_expl_v) <= 0.0):
            continue
        dt_raw = r.get("damageType", [])
        if isinstance(dt_raw, str):
            dt_list = [dt_raw]
        elif isinstance(dt_raw, list):
            dt_list = [str(x) for x in dt_raw]
        else:
            dt_list = []
        rule: dict[str, Any] = {
            "damageType": dt_list,
            "damageMin": float(r.get("damage", 0.0) or 0.0),
            "fire": fire_v,
            "expl": expl_v,
        }
        if full_expl_v is not None:
            rule["fullExpl"] = float(full_expl_v)
        if "notDamageType" in r and r["notDamageType"] is not None:
            rule["notDamageType"] = str(r["notDamageType"])
        out.append(rule)
    return out


def parse_damage_effects(blk: dict[str, Any]) -> list[dict[str, Any]]:
    de_root = blk.get("DamageEffects", {})
    if not isinstance(de_root, dict):
        return []
    parts = de_root.get("part", [])
    if isinstance(parts, dict):
        parts = [parts]
    if not isinstance(parts, list):
        return []
    result: list[dict[str, Any]] = []
    for p in parts:
        if not isinstance(p, dict):
            continue
        raw_names = p.get("name", [])
        if isinstance(raw_names, str):
            part_names = [raw_names]
        elif isinstance(raw_names, list):
            part_names = [str(x) for x in raw_names]
        else:
            continue
        on_hit = parse_damage_effects_rules(p.get("onHit"))
        on_kill = parse_damage_effects_rules(p.get("onKill"))
        if not on_hit and not on_kill:
            continue
        result.append({
            "partNames": part_names,
            "onHit": on_hit,
            "onKill": on_kill,
        })
    return result


def extract_fire_presets(aces_dir: Path) -> dict[str, Any]:
    fp_path = aces_dir / "config" / "fireparams.blk"
    if not fp_path.exists():
        return {}
    data = json.loads(fp_path.read_text(encoding="utf-8"))
    presets = data.get("presets", {})
    if not isinstance(presets, dict):
        return {}
    out: dict[str, Any] = {}
    for k, v in presets.items():
        if not isinstance(v, dict) or k.startswith("ship_"):
            continue
        mft = v.get("maxFireTime", [20.0, 30.0])
        if not isinstance(mft, list) or len(mft) < 2:
            mft = [20.0, 30.0]
        item: dict[str, Any] = {
            "damage": float(v.get("damage", 0.05)),
            "isDamageRelative": bool(v.get("isDamageRelative", True)),
            "maxFireTime": [float(mft[0]), float(mft[1])],
        }
        if "extinguishChance" in v:
            item["extinguishChance"] = float(v["extinguishChance"])
        if "extinguisherEffective" in v:
            item["extinguisherEffective"] = bool(v["extinguisherEffective"])
        if "radiusScale" in v:
            item["radiusScale"] = float(v["radiusScale"])
        elif isinstance(v.get("radiusScales"), list) and v["radiusScales"]:
            rs = [float(x) for x in v["radiusScales"]]
            item["radiusScale"] = round(sum(rs) / len(rs), 4)
        out[k] = item
    return out


def extract_default_fuel_damage_effects(aces_dir: Path) -> dict[str, Any] | None:
    models_dir = aces_dir / "gamedata" / "units" / "tankmodels"
    for fname in ("ussr_t_90a.blk", "us_m1a2_abrams.blk"):
        p = models_dir / fname
        if not p.exists():
            continue
        blk = json.loads(p.read_text(encoding="utf-8"))
        for pe in parse_damage_effects(blk):
            if any("fuel_tank" in pn for pn in pe["partNames"]):
                return pe
    return None


def sync_extracted_to_public(src_root: Path, dst_root: Path) -> None:
    if dst_root.exists():
        shutil.rmtree(dst_root)
    shutil.copytree(src_root, dst_root)


def extract_tank(
    cfg: dict[str, Any],
    armor_classes: dict[str, Any],
    out_root: Path,
) -> dict[str, Any]:
    tid = cfg["id"]
    model_name = cfg["modelName"]
    grp_path = ROOT / cfg["grp"]
    blk_path = ROOT / cfg["blk"]
    out_dir = out_root / tid
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"\n>>> Extracting [{tid}] ({cfg['nameZh']}) ...")
    grp = GameResourcePack(str(grp_path))
    blk = json.loads(blk_path.read_text(encoding="utf-8"))

    ske = None
    xske = None
    try:
        ske = grp.getResourceByName(model_name + "_skeleton")
    except Exception:
        ske = None
    try:
        xske = grp.getResourceByName(model_name + "_xray_skeleton")
    except Exception:
        xske = None

    turret_pivot = get_skeleton_world_pivot(ske, "bone_turret", (0.0, 1.5, 0.0))
    gun_pivot = get_skeleton_world_pivot(ske, "bone_gun", (1.0, 1.8, 0.0))
    turret_limits = extract_turret_limits(blk)

    # Parse external fuel declaration from blk.fuelTanks
    fuel_tanks_ext_set: set[str] = set()
    raw_fuel_tanks = blk.get("fuelTanks", {})
    if isinstance(raw_fuel_tanks, dict):
        for _, fv in raw_fuel_tanks.items():
            if isinstance(fv, dict) and fv.get("external") is True and fv.get("part"):
                fuel_tanks_ext_set.add(str(fv["part"]))

    # 1. Parse CollisionResource v3
    col_res = grp.getResourceByName(model_name + "_collision")
    col = parse_collres_v3(col_res.getBin().read())
    assert col["bytesRead"] == col["bytesTotal"], f"Collision byte mismatch for {tid}"

    # 2. Parse DamageParts & merge with armor_classes.blk
    dm_parts = flatten_damage_parts(blk.get("DamageParts", {}))

    coll_meshes: list[dict[str, Any]] = []
    nodes_meta: dict[str, dict[str, Any]] = {}
    matched_dm = 0
    category_counts: dict[str, int] = {}

    for nd in col["nodes"]:
        if not nd["tris"]:
            continue
        name = nd["name"]
        # Transform local verts by authoredTm into Dagor model space, then to glTF RH Y-up
        tm = nd["authoredTm"]
        pos_gltf = [dagor_to_gltf_pos(_apply_tmatrix(tm, v)) for v in nd["verts"]]
        idx_gltf: list[int] = []
        for a, b, c in nd["tris"]:
            # Swap winding for Z negation
            idx_gltf.extend((a, c, b))

        coll_meshes.append({"name": name, "positions": pos_gltf, "indices": idx_gltf})

        # Compute world-space AABB in glTF coords
        xs = [p[0] for p in pos_gltf]
        ys = [p[1] for p in pos_gltf]
        zs = [p[2] for p in pos_gltf]
        node_bbox = [min(xs), min(ys), min(zs), max(xs), max(ys), max(zs)]

        dm = dm_parts.get(name)
        if dm is not None:
            matched_dm += 1
        else:
            dm = {}

        ac_name = dm.get("armorClass", "RHA_tank")
        ac_def = armor_classes.get(ac_name, {})
        thickness = float(dm.get("armorThickness", ac_def.get("armorThickness", 5.0)))
        armor_through = float(dm.get("armorThrough", ac_def.get("armorThrough", thickness)))
        hp = float(dm.get("hp", 100.0))
        quality = float(dm.get("armorQuality", ac_def.get("armorQuality", 1.0)))
        generic_q = float(dm.get("genericArmorQuality", ac_def.get("genericArmorQuality", quality)))
        cum_q = float(dm.get("cumulativeArmorQuality", ac_def.get("cumulativeArmorQuality", quality)))
        expl_q = float(dm.get("explosionArmorQuality", ac_def.get("explosionArmorQuality", quality)))
        group = dm.get("group", "other")
        cat = classify_dm_node(name, group, ac_name, dm)
        category_counts[cat] = category_counts.get(cat, 0) + 1

        lbl_zh, lbl_en = humanize_dm_name(name)
        ac_zh, ac_en = humanize_armor_class(ac_name)

        sec_shatter_q = float(
            dm.get(
                "secondaryShatterArmorQuality",
                ac_def.get("secondaryShatterArmorQuality", ac_def.get("shatterArmorQuality", quality)),
            )
        )
        sec_shatter_max = dm.get("secondaryShatterEffectiveThicknessMax")
        if sec_shatter_max is None:
            sec_shatter_max = ac_def.get("secondaryShatterEffectiveThicknessMax")
        shatter_dmg_mult = float(
            dm.get(
                "shatterDamageMult",
                dm.get(
                    "ShatterDamageMult",
                    ac_def.get("shatterDamageMult", ac_def.get("ShatterDamageMult", 1.0)),
                ),
            )
        )

        generic_eff_max = dm.get("genericEffectiveThicknessMax")
        if generic_eff_max is None:
            generic_eff_max = dm.get("armorEffectiveThicknessMax")
        if generic_eff_max is None:
            generic_eff_max = ac_def.get("genericEffectiveThicknessMax") or ac_def.get("armorEffectiveThicknessMax")

        cum_eff_max = dm.get("cumulativeEffectiveThicknessMax")
        if cum_eff_max is None:
            cum_eff_max = ac_def.get("cumulativeEffectiveThicknessMax")
        if cum_eff_max is None:
            cum_eff_max = dm.get("armorEffectiveThicknessMax") or ac_def.get("armorEffectiveThicknessMax")

        mount_part = classify_dm_mount_part(name, dm, ske, xske, turret_pivot, node_bbox, model_name)

        is_era = ac_name.lower().startswith("era_") or name.lower().startswith("ex_era")
        is_spall_liner = cat == "spall_liner"
        kin_eq = dm.get("kineticProtectionEquivalent", ac_def.get("kineticProtectionEquivalent"))
        cum_eq = dm.get("cumulativeProtectionEquivalent", ac_def.get("cumulativeProtectionEquivalent"))
        tandem_q = dm.get("tandemPrechargeArmorQuality", ac_def.get("tandemPrechargeArmorQuality"))
        generic_long_rod_q = dm.get("genericLongRodArmorQuality", ac_def.get("genericLongRodArmorQuality"))
        efp_q = dm.get("explosiveFormedProjectileArmorQuality", ac_def.get("explosiveFormedProjectileArmorQuality"))
        fire_preset = dm.get("fireParamsPreset")
        fire_prot_hp = dm.get("fireProtectionHp")

        node_entry: dict[str, Any] = {
            "name": name,
            "labelZh": lbl_zh,
            "labelEn": lbl_en,
            "group": group,
            "category": cat,
            "mountPart": mount_part,
            "armorClass": ac_name,
            "armorClassZh": ac_zh,
            "armorClassEn": ac_en,
            "thicknessMm": thickness,
            "armorThroughMm": armor_through,
            "variableThickness": bool(dm.get("variableThickness", False)),
            "effectiveMaxMm": float(generic_eff_max) if generic_eff_max is not None else None,
            "genericEffectiveThicknessMax": float(generic_eff_max) if generic_eff_max is not None else None,
            "cumulativeEffectiveThicknessMax": float(cum_eff_max) if cum_eff_max is not None else None,
            "secondaryShatterEffectiveThicknessMax": float(sec_shatter_max) if sec_shatter_max is not None else None,
            "hp": hp,
            "armorQuality": quality,
            "genericArmorQuality": generic_q,
            "cumulativeArmorQuality": cum_q,
            "explosionArmorQuality": expl_q,
            "secondaryShatterArmorQuality": sec_shatter_q,
            "restrainDamage": float(dm.get("restrainDamage", ac_def.get("restrainDamage", 0.0))),
            "stopChanceOnDeadPart": float(dm.get("stopChanceOnDeadPart", ac_def.get("stopChanceOnDeadPart", 1.0))),
            "ignoreSolidDimension": bool(dm.get("ignoreSolidDimension", ac_def.get("ignoreSolidDimension", False))),
            "ricochetAngle": float(ac_def.get("ricochetAngle", 70.0)),
            "allowRicochet": bool(dm.get("allowRicochet", ac_def.get("allowRicochet", True))),
            "createSecondaryShatters": bool(dm.get("createSecondaryShatters", ac_def.get("createSecondaryShatters", True))),
            "hidableInViewer": bool(dm.get("hidableInViewer", ac_def.get("hidableInViewer", False))),
            "pressureDamageMult": float(dm.get("pressureDamageMult", 1.0 if cat == "crew" else 0.0)),
            "genericDamageMult": float(dm.get("genericDamageMult", ac_def.get("genericDamageMult", 1.0))),
            "cumulativeDamageMult": float(dm.get("cumulativeDamageMult", ac_def.get("cumulativeDamageMult", 1.0))),
            "explosionDamageMult": float(dm.get("explosionDamageMult", ac_def.get("explosionDamageMult", 1.0))),
            "shatterDamageMult": shatter_dmg_mult,
            "triCount": len(nd["tris"]),
            "bbox": [round(v, 4) for v in node_bbox],
        }
        if is_era:
            node_entry["isEra"] = True
        if kin_eq is not None:
            node_entry["kineticProtectionEquivalent"] = float(kin_eq)
        if cum_eq is not None:
            node_entry["cumulativeProtectionEquivalent"] = float(cum_eq)
        if tandem_q is not None:
            node_entry["tandemPrechargeArmorQuality"] = float(tandem_q)
        if generic_long_rod_q is not None:
            node_entry["genericLongRodArmorQuality"] = float(generic_long_rod_q)
        if efp_q is not None:
            node_entry["explosiveFormedProjectileArmorQuality"] = float(efp_q)
        if is_spall_liner:
            node_entry["isSpallLiner"] = True
        if fire_preset is not None:
            node_entry["fireParamsPreset"] = str(fire_preset)
        if fire_prot_hp is not None:
            node_entry["fireProtectionHp"] = float(fire_prot_hp)
        if cat == "fuel":
            node_entry["isExternalFuel"] = bool(
                name in fuel_tanks_ext_set or group == "fuel_tanks_exterior" or fire_preset == "fuel_exterior"
            )

        nodes_meta[name] = node_entry

    # Compute geometric hull armor envelope to classify fuelInHullInterior
    main_hull_names = {
        "body_side_dm",
        "body_front_dm",
        "body_back_dm",
        "body_bottom_dm",
        "body_top_dm",
        "superstructure_front_dm",
        "superstructure_back_dm",
        "superstructure_side_dm",
    }
    hull_env_nodes = [
        n for n in nodes_meta.values()
        if n["name"] in main_hull_names and n["mountPart"] == "hull" and n["category"] == "armor" and not n["hidableInViewer"]
    ]
    if not any(n["name"] == "body_side_dm" for n in hull_env_nodes):
        hull_env_nodes = [
            n for n in nodes_meta.values()
            if n["mountPart"] == "hull" and n["category"] == "armor" and not n["hidableInViewer"] and not n["name"].startswith("ex_armor")
        ]
    if hull_env_nodes:
        hx0 = min(n["bbox"][0] for n in hull_env_nodes)
        hy0 = min(n["bbox"][1] for n in hull_env_nodes)
        hz0 = min(n["bbox"][2] for n in hull_env_nodes)
        hx1 = max(n["bbox"][3] for n in hull_env_nodes)
        hy1 = max(n["bbox"][4] for n in hull_env_nodes)
        hz1 = max(n["bbox"][5] for n in hull_env_nodes)
        for n in nodes_meta.values():
            if n["category"] == "fuel":
                fx0, fy0, fz0, fx1, fy1, fz1 = n["bbox"]
                inside = (
                    fx0 >= hx0 - 0.05
                    and fx1 <= hx1 + 0.05
                    and fz0 >= hz0 - 0.05
                    and fz1 <= hz1 + 0.05
                    and fy0 >= hy0 - 0.15
                    and fy1 <= hy1 + 0.15
                )
                n["fuelInHullInterior"] = bool(inside)

    col_stats = write_glb(out_dir / "collision.glb", coll_meshes)
    print(f"  [collision.glb] {col_stats['nodes']} nodes ({matched_dm} matched DM), {col_stats['tris']} tris, {col_stats['bytes']/1024:.1f} KB")
    print(f"    categories: {category_counts}")

    # 3. Extract Visual Outer Mesh
    vis_meshes = extract_dynmodel_meshes(
        grp, model_name, model_name + "_skeleton", lod=cfg.get("visualLod", 1), clip_bbox=col["bbox"]
    )
    vis_stats = write_glb(out_dir / "visual.glb", vis_meshes)
    print(f"  [visual.glb]    {vis_stats['nodes']} nodes, {vis_stats['tris']} tris, {vis_stats['bytes']/1024:.1f} KB")

    # 4. Extract X-Ray Internal Mesh
    xray_meshes = extract_dynmodel_meshes(
        grp, model_name + "_xray", model_name + "_xray_skeleton", lod=0, clip_bbox=col["bbox"]
    )
    xray_stats = write_glb(out_dir / "xray.glb", xray_meshes)
    print(f"  [xray.glb]      {xray_stats['nodes']} nodes, {xray_stats['tris']} tris, {xray_stats['bytes']/1024:.1f} KB")

    visual_mounts = {m["name"]: (resolve_bone_mount(ske, m["name"], is_xray=False) or "hull") for m in vis_meshes}
    xray_mounts = {m["name"]: (resolve_bone_mount(xske, m["name"], is_xray=True) or "hull") for m in xray_meshes}

    # Convert root bbox to glTF coords
    bx0, by0, bz0, bx1, by1, bz1 = col["bbox"]
    gltf_bbox = [round(bx0, 4), round(by0, 4), round(-bz1, 4), round(bx1, 4), round(by1, 4), round(-bz0, 4)]

    # Detect open-top / crew overpressure vulnerability
    crew_nodes = [n for n in nodes_meta.values() if n["category"] == "crew"]
    roof_armor = [
        n["thicknessMm"]
        for n in nodes_meta.values()
        if n["category"] == "armor" and ("top" in n["name"] or "roof" in n["name"])
    ]
    min_roof_mm = min(roof_armor) if roof_armor else 0.0

    # Parse MetaParts.closed_fightning_compartment for exact WT overpressure triggering
    meta_parts = blk.get("MetaParts", {}) if isinstance(blk.get("MetaParts"), dict) else {}
    closed_comp = meta_parts.get("closed_fightning_compartment", {}) if isinstance(meta_parts.get("closed_fightning_compartment"), dict) else {}
    raw_comp_parts = closed_comp.get("part", [])
    if isinstance(raw_comp_parts, str):
        closed_compartment_parts = [raw_comp_parts]
    elif isinstance(raw_comp_parts, list):
        closed_compartment_parts = [str(p) for p in raw_comp_parts]
    else:
        closed_compartment_parts = []

    ammo_config = parse_ammo_stowages(blk, cfg["mainWeaponId"], cfg.get("recommendedAmmo", 20))
    damage_effects = parse_damage_effects(blk)

    dm_payload = {
        "id": tid,
        "modelName": model_name,
        "nameZh": cfg["nameZh"],
        "nameEn": cfg["nameEn"],
        "nation": cfg["nation"],
        "era": cfg["era"],
        "massKg": float(blk.get("mass", 0.0)),
        "vehicleType": blk.get("type", "typeMediumTank"),
        "isOpenTop": cfg["isOpenTop"],
        "minRoofMm": min_roof_mm,
        "crewCount": len(crew_nodes),
        "defaultShellId": cfg["defaultShellId"],
        "closedCompartmentParts": closed_compartment_parts,
        "ammoConfig": ammo_config,
        "articulation": {
            "turretPivot": turret_pivot,
            "gunPivot": gun_pivot,
            "turretLimits": turret_limits,
            "visualMounts": visual_mounts,
            "xrayMounts": xray_mounts,
        },
        "damageEffects": damage_effects,
        "bbox": gltf_bbox,
        "stats": {
            "collision": col_stats,
            "visual": vis_stats,
            "xray": xray_stats,
            "categories": category_counts,
        },
        "nodes": nodes_meta,
    }
    (out_dir / "dm.json").write_text(json.dumps(dm_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    return {
        "id": tid,
        "nameZh": cfg["nameZh"],
        "nameEn": cfg["nameEn"],
        "nation": cfg["nation"],
        "era": cfg["era"],
        "isOpenTop": cfg["isOpenTop"],
        "crewCount": len(crew_nodes),
        "defaultShellId": cfg["defaultShellId"],
        "bbox": gltf_bbox,
        "stats": dm_payload["stats"],
    }


def main():
    aces = ROOT / "data" / "vromfs" / "aces" / "aces.vromfs.bin_u"
    lang_dir = ROOT / "data" / "vromfs" / "lang" / "lang.vromfs.bin_u" / "lang"
    out_root = ROOT / "data" / "extracted"
    public_root = ROOT / "web" / "public" / "data"
    out_root.mkdir(parents=True, exist_ok=True)

    print("Loading armor_classes.blk, damagemodel.blk, fireparams.blk, explosive.blk, slope_effect.blk, ricochet.blk, secondary_shatter_presets.blk ...")
    dm_dir = aces / "gamedata" / "damage_model"
    armor_classes = json.loads((dm_dir / "armor_classes.blk").read_text(encoding="utf-8"))
    damagemodel = json.loads((aces / "config" / "damagemodel.blk").read_text(encoding="utf-8"))
    explosives = json.loads((dm_dir / "explosive.blk").read_text(encoding="utf-8"))
    slope_effect = json.loads((dm_dir / "slope_effect.blk").read_text(encoding="utf-8"))
    ricochet_presets = json.loads((dm_dir / "ricochet.blk").read_text(encoding="utf-8"))
    secondary_shatters = json.loads((dm_dir / "secondary_shatter_presets.blk").read_text(encoding="utf-8"))
    fire_presets = extract_fire_presets(aces)
    default_fuel_de = extract_default_fuel_damage_effects(aces)
    lang_weapons = load_lang_csv(lang_dir / "units_weaponry.csv")

    # Extract all configured vehicles
    manifest_vehicles = []
    for cfg in TANKS_CONFIG:
        manifest_vehicles.append(extract_tank(cfg, armor_classes, out_root))

    # Extract curated test shells & global WT ballistics presets
    weapons_dir = aces / "gamedata" / "weapons" / "groundmodels_weapons"
    shells = load_weapon_shells(weapons_dir, CURATED_WEAPONS, explosives, lang_weapons)
    print(f"\n>>> Extracted {len(shells)} test shells across {len(CURATED_WEAPONS)} cannons.")

    # Export exact War Thunder damage model tables verbatim
    ballistics: dict[str, Any] = {
        "shells": shells,
        "ricochetPresets": ricochet_presets or damagemodel.get("ricochetPresets", {}),
        "slopeEffectPresets": slope_effect,
        "secondaryShattersPresets": secondary_shatters or damagemodel.get("secondaryShatters", {}),
        "normalizationAngleModifier": damagemodel.get("normalizationAngleModifier", {}),
        "ricochetProbabilityModifier": damagemodel.get("ricochetProbabilityModifier", {}),
        "penetrationByExplosiveMassModifier": damagemodel.get("penetrationByExplosiveMassModifier", {}),
        "kineticEnergyToDamage": damagemodel.get("kineticEnergyToDamage", {}),
        "firePresets": fire_presets,
        "fuelExplosionParams": {
            "rangeK": [float(x) for x in damagemodel.get("fuelExplosionRangeK", [0.15, 0.3])[:2]],
            "hitPowerK": float(damagemodel.get("fuelExplosionHitPowerK", 0.55)),
            "armorPowerK": float(damagemodel.get("fuelExplosionArmorPowerK", 0.015)),
            "selfSealingTreshold": [float(x) for x in damagemodel.get("selfSealingTanksTreshold", [5.0, 0.3])[:2]],
        },
        "damageModelParams": {
            "armorFragmentsThicknessThreshold": float(damagemodel.get("armorFragmentsThicknessThreshold", 3.3)),
            "armorFragmentsPierceThreshold": float(damagemodel.get("armorFragmentsPierceThreshold", 90.0)),
            "shatterProbeDist": float(damagemodel.get("shatterProbeDist", 0.1)),
            "minSecondaryShatterAngleFromArmor": float(damagemodel.get("minSecondaryShatterAngleFromArmor", 15.0)),
            "maxShatterEffectiveMult": float(damagemodel.get("maxShatterEffectiveMult", 3.0)),
            "armorDensity": float(damagemodel.get("armorDensity", 7700.0)),
            "armorResistance": float(damagemodel.get("armorResistance", 1900.0)),
        },
        "explosiveTables": {
            "types": explosives.get("explosiveTypes", {}),
            "splash": explosives.get("explosiveTypeToSplashParams", {}),
            "pressure": explosives.get("explosiveTypeToPressureParams", {}),
            "pressureOpen": explosives.get("explosiveTypeToPressureOpenParams", {}),
            "shatters": explosives.get("explosiveTypeToShattersParams", {}),
        },
    }
    if default_fuel_de is not None:
        ballistics["defaultFuelDamageEffects"] = default_fuel_de
    (out_root / "ballistics.json").write_text(json.dumps(ballistics, ensure_ascii=False, indent=2), encoding="utf-8")

    manifest = {
        "version": 1,
        "vehicles": manifest_vehicles,
        "shellCount": len(shells),
    }
    (out_root / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    sync_extracted_to_public(out_root, public_root)
    print(f"\nALL DONE! Output directory: {out_root} (synced to {public_root})")


if __name__ == "__main__":
    main()
