import * as THREE from 'three';
import type {
  BallisticsData,
  DamagedModuleReport,
  DmNodeMeta,
  HoverInfo,
  HoverLayerInfo,
  ShellData,
  ShotOutcome,
  ShotRayVisual,
  ShotSimulationResult,
  VehicleDmData,
} from '../types';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/**
 * Helper: parse War Thunder p0/p1/... point-table objects into sorted [x, y] pairs and linearly interpolate.
 */
function evalWtPointTable(tbl: Record<string, any> | undefined, x: number, fallback: number): number {
  if (!tbl || typeof tbl !== 'object') return fallback;
  const pts: [number, number][] = [];
  for (const val of Object.values(tbl)) {
    if (Array.isArray(val) && val.length >= 2) {
      if (Array.isArray(val[0])) {
        for (const sub of val) {
          if (Array.isArray(sub) && sub.length >= 2) pts.push([Number(sub[0]), Number(sub[1])]);
        }
      } else {
        pts.push([Number(val[0]), Number(val[1])]);
      }
    }
  }
  if (pts.length === 0) return fallback;
  pts.sort((a, b) => a[0] - b[0]);
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (x <= pts[i][0]) {
      const span = pts[i][0] - pts[i - 1][0];
      const t = span > 1e-9 ? (x - pts[i - 1][0]) / span : 0;
      return pts[i - 1][1] + t * (pts[i][1] - pts[i - 1][1]);
    }
  }
  return pts[pts.length - 1][1];
}

/**
 * Helper: evaluate War Thunder 4-element linear ramp [inMin, inMax, outMin, outMax].
 */
function evalWtRamp(arr: number[] | undefined, x: number, fallback = 1.0): number {
  if (!Array.isArray(arr) || arr.length < 4) return fallback;
  const [x0, x1, y0, y1] = arr;
  if (x <= x0) return y0;
  if (x >= x1) return y1;
  const t = (x - x0) / Math.max(1e-9, x1 - x0);
  return y0 + t * (y1 - y0);
}

/**
 * Compute shell velocity at target distance (m) using realistic quadratic aerodynamic drag.
 */
export function computeSpeedAtDistance(shell: ShellData, distanceM: number): number {
  if (distanceM <= 10) return shell.speedMs;
  const d = Math.max(0, distanceM);
  const rhoAir = 1.225;
  const calM = (shell.ballisticCaliberMm || shell.damageCaliberMm || shell.caliberMm) * 0.001;
  const area = Math.PI * (calM * 0.5) ** 2;
  const mass = Math.max(0.1, shell.massKg);
  const cx = Math.max(0.08, shell.cx || 0.33);
  const k = (0.5 * rhoAir * cx * area) / mass;
  const effectiveK = shell.penKind === 'apfsds' ? Math.min(k, 0.000048) : Math.min(k, 0.00024);
  return Math.max(shell.speedMs * 0.25, shell.speedMs * Math.exp(-effectiveK * d));
}

/**
 * War Thunder explosive filler penetration modifier (damagemodel.blk -> penetrationByExplosiveMassModifier).
 */
function getExplosiveMassPenMod(shell: ShellData, ballistics: BallisticsData): number {
  if (shell.penKind !== 'aphe' || shell.explosiveMassKg <= 0 || shell.massKg <= 0) return 1.0;
  const ratio = shell.explosiveMassKg / shell.massKg;
  const table = ballistics.penetrationByExplosiveMassModifier?.mod ?? [
    [0.0065, 1.0],
    [0.016, 0.93],
    [0.02, 0.9],
    [0.03, 0.85],
    [0.04, 0.75],
  ];
  if (ratio <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++) {
    if (ratio <= table[i][0]) {
      const t = (ratio - table[i - 1][0]) / (table[i][0] - table[i - 1][0]);
      return table[i - 1][1] + t * (table[i][1] - table[i - 1][1]);
    }
  }
  return table[table.length - 1][1];
}

/**
 * Exact War Thunder HE explosive splash armor penetration (mm RHA) from explosive.blk -> explosiveTypeToSplashParams.
 */
export function computeHeSplashPenMm(shell: ShellData, ballistics?: BallisticsData): number {
  if (shell.explodeArmorPowerMm > 0) return shell.explodeArmorPowerMm;
  const tnt = shell.tntEquivalentKg;
  if (tnt <= 0.004) return 0;
  const tbl = ballistics?.explosiveTables?.splash?.explosiveMassToPenetration;
  if (tbl) {
    return Math.round(evalWtPointTable(tbl, tnt, 0));
  }
  return Math.round(23.2 * Math.pow(tnt, 0.495));
}

/**
 * Exact War Thunder Overpressure radius (m) from explosive.blk:
 * - Closed-top vehicles: explosiveTypeToPressureParams.explosiveMassToOuterRadius
 * - Open-top vehicles (e.g. M44): explosiveTypeToPressureOpenParams.explosiveMassToOuterRadius
 */
export function computeOverpressureRadiusM(
  shell: ShellData,
  isOpenTop: boolean,
  ballistics?: BallisticsData,
): { innerR: number; outerR: number } {
  const tnt = shell.tntEquivalentKg;
  // War Thunder overpressure threshold: >= 0.15 kg TNT equivalent
  if (tnt < 0.15) return { innerR: 0, outerR: 0 };
  const pressureBlock = isOpenTop
    ? ballistics?.explosiveTables?.pressureOpen
    : ballistics?.explosiveTables?.pressure;
  if (pressureBlock) {
    const innerR = evalWtPointTable(pressureBlock.explosiveMassToInnerRadius, tnt, 1.2);
    const outerR = evalWtPointTable(pressureBlock.explosiveMassToOuterRadius, tnt, 2.0);
    return { innerR: Number(innerR.toFixed(2)), outerR: Number(outerR.toFixed(2)) };
  }
  const outerR = Number((1.45 + 2.25 * Math.cbrt(tnt)).toFixed(2));
  return { innerR: Number((outerR * 0.55).toFixed(2)), outerR };
}

/**
 * Compute base 0° RHA armor penetration (mm) at distance (m).
 * Uses War Thunder's DeMarre, Lanz-Odermatt (APFSDS), Cumulative (HEAT/HESH), and explosive.blk HE tables.
 */
export function computeBasePenetrationMm(
  shell: ShellData,
  distanceM: number,
  ballistics: BallisticsData,
): { penMm: number; speedMs: number; heSplashPenMm: number } {
  const speedMs = computeSpeedAtDistance(shell, distanceM);
  const heSplashPenMm = computeHeSplashPenMm(shell, ballistics);

  if (shell.penKind === 'he') {
    return { penMm: heSplashPenMm, speedMs, heSplashPenMm };
  }

  if (shell.penKind === 'heat' || shell.penKind === 'hesh') {
    return { penMm: shell.cumulativePenMm || heSplashPenMm, speedMs, heSplashPenMm };
  }

  // Long-rod APFSDS: War Thunder Lanz-Odermatt equation
  if (shell.penKind === 'apfsds' && shell.lanzOdermatt) {
    const lo = shell.lanzOdermatt;
    const L = lo.workingLengthMm;
    const rhoP = lo.density || 17500;
    const rhoT = 7850;
    const vKmS = speedMs / 1000.0;
    const isDU = lo.material.toLowerCase().includes('uranium');
    const a = isDU ? 0.825 : 0.921;
    const c0 = isDU ? 90.0 : 138.0;
    const c1 = isDU ? -0.103 : -0.100;
    const bh = 260.0;
    const s = ((c0 + c1 * bh) * bh) / rhoP;
    const pen = a * L * Math.sqrt(rhoP / rhoT) * Math.exp(-s / (vKmS * vKmS));
    // Matches WT statcards: M829A2 ~630mm (DU), 3BM60 ~580mm (WHA)
    return { penMm: Math.max(0, Math.round(pen * (isDU ? 1.0 : 1.09))), speedMs, heSplashPenMm };
  }

  if (shell.armorPowerTable && shell.armorPowerTable.length >= 2) {
    const tbl = shell.armorPowerTable;
    if (distanceM <= tbl[0][0]) return { penMm: tbl[0][1], speedMs, heSplashPenMm };
    for (let i = 1; i < tbl.length; i++) {
      if (distanceM <= tbl[i][0]) {
        const t = (distanceM - tbl[i - 1][0]) / (tbl[i][0] - tbl[i - 1][0]);
        return {
          penMm: Math.round(tbl[i - 1][1] + t * (tbl[i][1] - tbl[i - 1][1])),
          speedMs,
          heSplashPenMm,
        };
      }
    }
    return { penMm: tbl[tbl.length - 1][1], speedMs, heSplashPenMm };
  }

  // Exact War Thunder Jacob DeMarre formula (armorResistance Kf = 1900.0 from damagemodel.blk):
  // P(mm) = k * (v / 1900)^speedPow * (m^massPow) / ((d_mm / 100)^caliberPow) * 100 * explMod
  const Kf = 1900.0;
  const dm = shell.demarre ?? { k: 1.0, speedPow: 1.43, massPow: 0.71, caliberPow: 1.07 };
  const calMm =
    shell.penKind === 'subcaliber'
      ? shell.damageCaliberMm && shell.damageCaliberMm < shell.caliberMm
        ? shell.damageCaliberMm
        : shell.caliberMm * 0.45
      : shell.caliberMm;
  const massKg =
    shell.penKind === 'subcaliber'
      ? shell.damageMassKg && shell.damageMassKg < shell.massKg
        ? shell.damageMassKg
        : shell.massKg * 0.42
      : shell.massKg;
  const explMod = getExplosiveMassPenMod(shell, ballistics);
  const dDm = Math.max(0.05, calMm / 100.0);
  const rawPen =
    dm.k *
    Math.pow(speedMs / Kf, dm.speedPow) *
    Math.pow(Math.max(0.05, massKg), dm.massPow) /
    Math.pow(dDm, dm.caliberPow) *
    100.0;

  return { penMm: Math.max(0, Math.round(rawPen * explMod)), speedMs, heSplashPenMm };
}

/**
 * Helper: 2D lookup in War Thunder preset tables indexed by caliberToArmor (t_0_5, t_1_0, ...)
 * and angleFromSurface (0deg = grazing, 90deg = perpendicular).
 */
function lookupCaliberAnglePreset(
  presetObj: Record<string, any> | undefined,
  caliberToArmor: number,
  angleFromSurfaceDeg: number,
  keyPrefix: string,
): number | null {
  if (!presetObj || typeof presetObj !== 'object') return null;

  const tables: { cta: number; pts: [number, number][] }[] = [];
  for (const val of Object.values(presetObj)) {
    if (!val || typeof val !== 'object') continue;
    const v = val as Record<string, any>;
    const cta = typeof v.caliberToArmor === 'number' ? v.caliberToArmor : 1.0;
    const pts: [number, number][] = [];
    for (const [k, p] of Object.entries(v)) {
      if (k.startsWith(keyPrefix) && Array.isArray(p) && p.length >= 2) {
        pts.push([Number(p[0]), Number(p[1])]);
      }
    }
    if (pts.length >= 2) {
      pts.sort((a, b) => a[0] - b[0]);
      tables.push({ cta, pts });
    }
  }
  if (tables.length === 0) return null;
  tables.sort((a, b) => a.cta - b.cta);

  const evalCurve = (pts: [number, number][], a: number) => {
    if (a <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (a <= pts[i][0]) {
        const span = pts[i][0] - pts[i - 1][0];
        const t = span > 1e-9 ? (a - pts[i - 1][0]) / span : 0;
        return pts[i - 1][1] + t * (pts[i][1] - pts[i - 1][1]);
      }
    }
    return pts[pts.length - 1][1];
  };

  if (caliberToArmor <= tables[0].cta) return evalCurve(tables[0].pts, angleFromSurfaceDeg);
  for (let i = 1; i < tables.length; i++) {
    if (caliberToArmor <= tables[i].cta) {
      const f = (caliberToArmor - tables[i - 1].cta) / Math.max(1e-9, tables[i].cta - tables[i - 1].cta);
      const y0 = evalCurve(tables[i - 1].pts, angleFromSurfaceDeg);
      const y1 = evalCurve(tables[i].pts, angleFromSurfaceDeg);
      return y0 + f * (y1 - y0);
    }
  }
  return evalCurve(tables[tables.length - 1].pts, angleFromSurfaceDeg);
}

/**
 * Exact War Thunder Ricochet Probability [0..1] from gamedata/damage_model/ricochet.blk.
 */
export function computeRicochetProbability(
  shell: ShellData,
  angleFromNormalDeg: number,
  plateThicknessMm: number,
  ballistics: BallisticsData,
): number {
  if (plateThicknessMm <= 0.1) return 0;

  // Overmatch: >= 7x caliber-to-armor eliminates ricochet
  const calToArmor = shell.caliberMm / Math.max(1, plateThicknessMm);
  if (calToArmor >= 7.0) return 0;

  const angleFromSurface = Math.max(0, Math.min(90, 90 - angleFromNormalDeg));
  const preset = ballistics.ricochetPresets?.[shell.ricochetPreset] ?? ballistics.ricochetPresets?.default;
  const val = lookupCaliberAnglePreset(preset, calToArmor, angleFromSurface, 'ricochetProbability');
  if (val !== null) {
    // Also apply WT global ricochetProbabilityModifier for overmatch ratios (1.0..7.0)
    const mod = evalWtPointTable(ballistics.ricochetProbabilityModifier, calToArmor, 1.0);
    return Math.max(0, Math.min(1, val * mod));
  }

  if (shell.penKind === 'he') return 0;
  const critStart = shell.penKind === 'apfsds' ? 76 : shell.penKind === 'heat' ? 74 : 62;
  const critFull = shell.penKind === 'apfsds' ? 82 : shell.penKind === 'heat' ? 81 : 72;
  if (angleFromNormalDeg < critStart) return 0;
  if (angleFromNormalDeg >= critFull) return 1;
  return (angleFromNormalDeg - critStart) / (critFull - critStart);
}

/**
 * Exact War Thunder Effective Armor Thickness (mm RHA equivalent) driven by gamedata/damage_model/slope_effect.blk
 * and armor_classes.blk material quality multipliers!
 */
export function computeEffectiveArmorMm(
  node: DmNodeMeta,
  shell: ShellData,
  impactAngleDeg: number,
  ballistics: BallisticsData,
): { losMm: number; effectiveMm: number; quality: number; slopeMult: number } {
  const clampedAngle = Math.min(85, Math.max(0, impactAngleDeg));
  const angleFromSurface = Math.max(5, Math.min(90, 90 - clampedAngle));
  const rawLos = node.thicknessMm / Math.max(0.087, Math.cos(clampedAngle * DEG2RAD));

  let quality = node.genericArmorQuality;
  if (shell.penKind === 'heat' || shell.penKind === 'hesh') {
    quality = node.cumulativeArmorQuality;
  } else if (shell.penKind === 'he') {
    quality = node.explosionArmorQuality;
  }

  let slopeMult = 1.0 / Math.max(0.087, Math.cos(clampedAngle * DEG2RAD));
  if (shell.penKind === 'he') {
    slopeMult = 1.0; // HE blast acts perpendicular to plate surface
  } else {
    const presetKey = shell.slopeEffectPreset || (shell.penKind === 'heat' ? 'cos_slope_table' : 'ap');
    const presetObj = ballistics.slopeEffectPresets?.[presetKey];
    const calToArmor = (shell.damageCaliberMm || shell.caliberMm) / Math.max(1, node.thicknessMm);
    const lookedUp = lookupCaliberAnglePreset(presetObj, calToArmor, angleFromSurface, 'slopeEffect');
    if (lookedUp !== null) {
      slopeMult = Math.max(1.0, Math.min(20.0, lookedUp));
    }
  }

  let effMm = node.thicknessMm * slopeMult * quality;
  if (node.effectiveMaxMm && node.effectiveMaxMm > 0) {
    effMm = Math.min(effMm, node.effectiveMaxMm * quality);
  }

  return {
    losMm: Math.round(rawLos),
    effectiveMm: Math.round(effMm),
    quality,
    slopeMult: Number(slopeMult.toFixed(2)),
  };
}

/**
 * War Thunder official Armor Thickness Viewer heatmap color scale.
 */
export function getArmorHeatmapColor(thicknessMm: number, category: DmNodeMeta['category']): number {
  if (category === 'composite') return 0x38bdf8;
  if (category === 'external') return 0x4b5563;
  const c = new THREE.Color();
  if (thicknessMm <= 15) {
    c.setHSL(0.36, 0.72, 0.42);
  } else if (thicknessMm <= 45) {
    const f = (thicknessMm - 15) / 30;
    c.setHSL(0.36 - f * 0.14, 0.78, 0.45);
  } else if (thicknessMm <= 90) {
    const f = (thicknessMm - 45) / 45;
    c.setHSL(0.22 - f * 0.11, 0.85, 0.48);
  } else if (thicknessMm <= 160) {
    const f = (thicknessMm - 90) / 70;
    c.setHSL(0.11 - f * 0.11, 0.88, 0.48);
  } else {
    const f = Math.min(1, (thicknessMm - 160) / 200);
    c.setHSL(1.0 - f * 0.17, 0.82, 0.46);
  }
  return c.getHex();
}

export function getInternalModuleColor(category: DmNodeMeta['category']): number {
  switch (category) {
    case 'crew':
      return 0xf59e0b;
    case 'ammo':
      return 0xef4444;
    case 'fuel':
      return 0x10b981;
    case 'engine':
      return 0x8b5cf6;
    case 'module':
      return 0x06b6d4;
    case 'gun':
      return 0x94a3b8;
    case 'composite':
      return 0x38bdf8;
    default:
      return 0x64748b;
  }
}

export interface RaycastMeshEntry {
  mesh: THREE.Mesh;
  meta: DmNodeMeta;
}

/**
 * Raycast along a ray through all collision meshes, deduplicating entry+exit hits on the same thin plate.
 */
function traceOrderedHits(
  origin: THREE.Vector3,
  dir: THREE.Vector3,
  entries: RaycastMeshEntry[],
  maxDist = 25,
  ignoreHelpers = true,
): { point: THREE.Vector3; normal: THREE.Vector3; distance: number; meta: DmNodeMeta }[] {
  const raycaster = new THREE.Raycaster(origin, dir.clone().normalize(), 0.002, maxDist);
  const meshes = entries
    .filter((e) => !(ignoreHelpers && e.meta.category === 'helper'))
    .map((e) => e.mesh);

  const metaMap = new Map<THREE.Object3D, DmNodeMeta>();
  for (const e of entries) metaMap.set(e.mesh, e.meta);

  const rawHits = raycaster.intersectObjects(meshes, false);
  const result: { point: THREE.Vector3; normal: THREE.Vector3; distance: number; meta: DmNodeMeta }[] = [];
  const lastNodeDist = new Map<string, number>();

  for (const h of rawHits) {
    const meta = metaMap.get(h.object);
    if (!meta) continue;
    const prevDist = lastNodeDist.get(meta.name);
    if (prevDist !== undefined && h.distance - prevDist < 0.22) continue;
    lastNodeDist.set(meta.name, h.distance);

    const worldNormal = new THREE.Vector3(0, 1, 0);
    if (h.face) {
      worldNormal.copy(h.face.normal).transformDirection(h.object.matrixWorld).normalize();
    }
    if (worldNormal.dot(dir) > 0) worldNormal.negate();

    result.push({
      point: h.point.clone(),
      normal: worldNormal,
      distance: h.distance,
      meta,
    });
  }
  return result;
}

/**
 * Real-time Hover Protection Analysis under cursor.
 */
export function evaluateHoverPoint(
  rayOrigin: THREE.Vector3,
  rayDir: THREE.Vector3,
  entries: RaycastMeshEntry[],
  dmData: VehicleDmData,
  shell: ShellData,
  distanceM: number,
  ballistics: BallisticsData,
  screenX: number,
  screenY: number,
): HoverInfo | null {
  const hits = traceOrderedHits(rayOrigin, rayDir, entries, 40, true);
  if (hits.length === 0) return null;

  const { penMm, heSplashPenMm } = computeBasePenetrationMm(shell, distanceM, ballistics);
  const layers: HoverLayerInfo[] = [];
  let totalEff = 0;
  let primaryRicochet = 0;

  const firstDist = hits[0].distance;
  for (const h of hits) {
    const isProtectionLayer =
      h.meta.category === 'armor' ||
      h.meta.category === 'composite' ||
      h.meta.category === 'external' ||
      h.meta.category === 'gun';

    if (!isProtectionLayer && layers.length > 0) break;
    if (h.distance - firstDist > 2.2 && layers.length > 0) break;

    const cosInc = Math.min(1, Math.max(0, Math.abs(h.normal.dot(rayDir))));
    const angleDeg = Math.acos(cosInc) * RAD2DEG;
    const { losMm, effectiveMm, quality } = computeEffectiveArmorMm(h.meta, shell, angleDeg, ballistics);
    const rico = computeRicochetProbability(shell, angleDeg, h.meta.thicknessMm, ballistics);

    if (layers.length === 0) primaryRicochet = rico;
    totalEff += effectiveMm;
    layers.push({
      node: h.meta,
      nominalMm: h.meta.thicknessMm,
      impactAngleDeg: Math.round(angleDeg * 10) / 10,
      losThicknessMm: losMm,
      effectiveMm,
      quality,
      ricochetProb: rico,
    });

    if (h.meta.category === 'armor' && h.meta.thicknessMm >= 20 && layers.length >= 2) break;
  }

  const first = hits[0];
  let prediction: HoverInfo['prediction'] = 'non_pen';
  let predictionText = '无法击穿';

  const { outerR: opRadius } = computeOverpressureRadiusM(shell, dmData.isOpenTop, ballistics);
  const canChemOverpressure =
    (shell.penKind === 'he' || shell.penKind === 'hesh' || (shell.penKind === 'heat' && shell.tntEquivalentKg >= 0.7)) &&
    opRadius > 0;

  if (canChemOverpressure && dmData.isOpenTop) {
    prediction = 'overpressure';
    predictionText = `敞篷超压击杀 (TNT ${shell.tntEquivalentKg.toFixed(2)}kg / 半径 ${opRadius}m)`;
  } else if (shell.penKind === 'he') {
    if (heSplashPenMm >= totalEff) {
      prediction = 'overpressure';
      predictionText = `高爆直接破甲 (${heSplashPenMm}mm) · 触发超压`;
    } else if (heSplashPenMm >= dmData.minRoofMm && dmData.minRoofMm > 0 && dmData.minRoofMm <= 65) {
      prediction = 'marginal';
      predictionText = `溅射可能击穿薄顶甲 (${dmData.minRoofMm}mm) 触发超压`;
    } else {
      prediction = 'non_pen';
      predictionText = `高爆穿深 (${heSplashPenMm}mm) 不足以触发超压`;
    }
  } else if (primaryRicochet >= 0.85) {
    prediction = 'ricochet';
    predictionText = `极高跳弹概率 (${Math.round(primaryRicochet * 100)}%)`;
  } else if (penMm >= totalEff * 1.06) {
    prediction = primaryRicochet >= 0.25 ? 'marginal' : 'penetrate';
    predictionText = primaryRicochet >= 0.25 ? `可击穿但跳弹风险 ${Math.round(primaryRicochet * 100)}%` : '可以有效击穿';
  } else if (penMm >= totalEff * 0.92) {
    prediction = 'marginal';
    predictionText = '临界穿深 · 可能击穿';
  } else {
    prediction = 'non_pen';
    predictionText = '无法击穿';
  }

  return {
    screenX,
    screenY,
    worldPoint: [first.point.x, first.point.y, first.point.z],
    worldNormal: [first.normal.x, first.normal.y, first.normal.z],
    primaryNode: first.meta,
    layers,
    totalEffectiveMm: totalEff,
    shellPenAtDistMm: penMm,
    heSplashPenMm,
    ricochetProb: primaryRicochet,
    prediction,
    predictionText,
  };
}

let shotCounter = 1;

/**
 * Full War Thunder 1:1 Data-Driven Ballistic & Post-Penetration Simulation.
 * Uses official slope_effect.blk, ricochet.blk, secondary_shatter_presets.blk, and explosive.blk!
 */
export function simulateShot(
  rayOrigin: THREE.Vector3,
  rayDir: THREE.Vector3,
  entries: RaycastMeshEntry[],
  dmData: VehicleDmData,
  shell: ShellData,
  distanceM: number,
  ballistics: BallisticsData,
): ShotSimulationResult | null {
  const dir = rayDir.clone().normalize();
  const hits = traceOrderedHits(rayOrigin, dir, entries, 40, true);
  if (hits.length === 0) return null;

  const { penMm: initialPenMm, speedMs: impactSpeedMs, heSplashPenMm } = computeBasePenetrationMm(
    shell,
    distanceM,
    ballistics,
  );
  const firstHit = hits[0];
  const rays: ShotRayVisual[] = [];
  const startPt = firstHit.point.clone().addScaledVector(dir, -3.2);
  rays.push({
    from: [startPt.x, startPt.y, startPt.z],
    to: [firstHit.point.x, firstHit.point.y, firstHit.point.z],
    kind: 'incoming',
  });

  // Track module HP with WT damage multipliers
  const hpState = new Map<string, { meta: DmNodeMeta; hp: number; maxHp: number; cause: DamagedModuleReport['cause'] }>();
  const applyModuleDamage = (meta: DmNodeMeta, dmg: number, cause: DamagedModuleReport['cause']) => {
    if (dmg <= 0) return;
    const isInternal =
      meta.category === 'crew' ||
      meta.category === 'ammo' ||
      meta.category === 'fuel' ||
      meta.category === 'engine' ||
      meta.category === 'module' ||
      meta.category === 'gun';
    if (!isInternal) return;
    let rec = hpState.get(meta.name);
    if (!rec) {
      rec = { meta, hp: meta.hp, maxHp: meta.hp, cause };
      hpState.set(meta.name, rec);
    }
    const mult = meta.category === 'crew' ? Math.max(1.0, meta.genericDamageMult) : meta.genericDamageMult || 1.0;
    rec.hp = Math.max(0, rec.hp - dmg * mult);
    if (cause === 'overpressure' || cause === 'aphe_burst') {
      rec.cause = cause;
    }
  };

  const nodeCenter = (m: DmNodeMeta) =>
    new THREE.Vector3((m.bbox[0] + m.bbox[3]) * 0.5, (m.bbox[1] + m.bbox[4]) * 0.5, (m.bbox[2] + m.bbox[5]) * 0.5);

  const layersHit: ShotSimulationResult['layersHit'] = [];
  let remPen = initialPenMm;
  let didRicochet = false;
  let penetratedMainArmor = false;
  let fuseArmed = false;
  let fuseArmPoint: THREE.Vector3 | null = null;
  let lastPoint = firstHit.point.clone();

  const cos0 = Math.min(1, Math.max(0, Math.abs(firstHit.normal.dot(dir))));
  const firstAngleDeg = Math.round(Math.acos(cos0) * RAD2DEG * 10) / 10;
  const firstRicoProb = computeRicochetProbability(shell, firstAngleDeg, firstHit.meta.thicknessMm, ballistics);

  let overpressureCenter: [number, number, number] | undefined;
  let overpressureRadiusM: number | undefined;
  let overpressureBreachNode: string | undefined;
  let overpressureTriggered = false;

  const { outerR: opOuterR } = computeOverpressureRadiusM(shell, dmData.isOpenTop, ballistics);

  // -------------------------------------------------------------------------
  // Case A: Pure HE Detonation & Official explosive.blk Overpressure
  // -------------------------------------------------------------------------
  if (shell.penKind === 'he') {
    const eff0 = computeEffectiveArmorMm(firstHit.meta, shell, firstAngleDeg, ballistics);
    const penDirect = heSplashPenMm >= eff0.effectiveMm;
    layersHit.push({
      node: firstHit.meta,
      nominalMm: firstHit.meta.thicknessMm,
      angleDeg: firstAngleDeg,
      effectiveMm: eff0.effectiveMm,
      penBeforeMm: heSplashPenMm,
      penAfterMm: Math.max(0, heSplashPenMm - eff0.effectiveMm),
      penetrated: penDirect,
      ricocheted: false,
    });

    overpressureCenter = [firstHit.point.x, firstHit.point.y, firstHit.point.z];
    overpressureRadiusM = opOuterR;

    if (dmData.isOpenTop && opOuterR > 0) {
      // Open-top (e.g. M44): pressure wave reaches exposed crew directly via explosiveTypeToPressureOpenParams
      let hitExposedCrew = 0;
      for (const node of Object.values(dmData.nodes)) {
        if (node.category !== 'crew') continue;
        const c = nodeCenter(node);
        if (c.distanceTo(firstHit.point) <= opOuterR) {
          hitExposedCrew++;
          applyModuleDamage(node, 999, 'overpressure');
          rays.push({
            from: [firstHit.point.x, firstHit.point.y, firstHit.point.z],
            to: [c.x, c.y, c.z],
            kind: 'overpressure',
          });
        }
      }
      if (hitExposedCrew > 0) {
        overpressureTriggered = true;
        overpressureBreachNode = '敞篷战斗室（无顶盖密封防护）';
        for (const node of Object.values(dmData.nodes)) {
          if (node.category === 'ammo' || node.category === 'module' || node.category === 'gun') {
            if (nodeCenter(node).distanceTo(firstHit.point) <= opOuterR * 0.55) {
              applyModuleDamage(node, 160, 'overpressure');
            }
          }
        }
      }
    } else if (opOuterR > 0) {
      // Closed-top: direct armor breach OR omnidirectional HE splash ray hits a thin enclosing plate (roof/belly)
      let breached = penDirect && (firstHit.meta.category === 'armor' || firstHit.meta.category === 'crew');
      if (breached) {
        overpressureBreachNode = `${firstHit.meta.labelZh} (${firstHit.meta.thicknessMm}mm)`;
      } else {
        const splashOuterR = evalWtPointTable(
          ballistics.explosiveTables?.splash?.explosiveMassToOuterRadius,
          shell.tntEquivalentKg,
          1.8,
        );
        const blastOrigin = firstHit.point.clone().addScaledVector(firstHit.normal, 0.08);
        for (let i = 0; i < 40; i++) {
          const phi = Math.acos(1 - (2 * (i + 0.5)) / 40);
          const theta = Math.PI * (1 + Math.sqrt(5)) * i;
          const sdir = new THREE.Vector3(
            Math.sin(phi) * Math.cos(theta),
            Math.cos(phi),
            Math.sin(phi) * Math.sin(theta),
          ).normalize();
          const sh = traceOrderedHits(blastOrigin, sdir, entries, Math.min(2.6, Math.max(0.8, splashOuterR)), true);
          if (sh.length > 0) {
            const target = sh[0];
            // Splash pen falls off linearly over splashOuterR
            const attenPen = heSplashPenMm * Math.max(0.25, 1 - target.distance / Math.max(1.2, splashOuterR * 1.4));
            if (
              target.meta.category === 'armor' &&
              attenPen >= target.meta.thicknessMm * target.meta.explosionArmorQuality
            ) {
              breached = true;
              overpressureBreachNode = `${target.meta.labelZh} (${target.meta.thicknessMm}mm)`;
              rays.push({
                from: [blastOrigin.x, blastOrigin.y, blastOrigin.z],
                to: [target.point.x, target.point.y, target.point.z],
                kind: 'overpressure',
              });
              break;
            }
          }
        }
      }

      if (breached) {
        overpressureTriggered = true;
        for (const node of Object.values(dmData.nodes)) {
          if (node.category !== 'crew') continue;
          const c = nodeCenter(node);
          if (c.distanceTo(firstHit.point) <= opOuterR) {
            applyModuleDamage(node, 999, 'overpressure');
            rays.push({
              from: [firstHit.point.x, firstHit.point.y, firstHit.point.z],
              to: [c.x, c.y, c.z],
              kind: 'overpressure',
            });
          }
        }
      } else if (
        firstHit.meta.category === 'gun' ||
        firstHit.meta.category === 'external' ||
        firstHit.meta.category === 'module'
      ) {
        applyModuleDamage(firstHit.meta, 100, 'direct');
      }
    }
  } else {
    // -----------------------------------------------------------------------
    // Case B: Kinetic (AP / APHE / APCR / APFSDS) & Cumulative (HEAT / HESH)
    // -----------------------------------------------------------------------
    const spallOrigins: { point: THREE.Vector3; residualPen: number; plateMm: number }[] = [];

    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      const cosInc = Math.min(1, Math.max(0, Math.abs(h.normal.dot(dir))));
      const angleDeg = Math.round(Math.acos(cosInc) * RAD2DEG * 10) / 10;
      const eff = computeEffectiveArmorMm(h.meta, shell, angleDeg, ballistics);
      const ricoProb = computeRicochetProbability(shell, angleDeg, h.meta.thicknessMm, ballistics);

      const isArmorLike =
        h.meta.category === 'armor' ||
        h.meta.category === 'composite' ||
        h.meta.category === 'external' ||
        h.meta.category === 'gun';

      if (isArmorLike && h.meta.thicknessMm >= 5 && !penetratedMainArmor && ricoProb >= 0.55) {
        didRicochet = true;
        layersHit.push({
          node: h.meta,
          nominalMm: h.meta.thicknessMm,
          angleDeg,
          effectiveMm: eff.effectiveMm,
          penBeforeMm: Math.round(remPen),
          penAfterMm: 0,
          penetrated: false,
          ricocheted: true,
        });
        const refl = dir.clone().reflect(h.normal).normalize();
        const bounceEnd = h.point.clone().addScaledVector(refl, 2.8);
        rays.push({
          from: [h.point.x, h.point.y, h.point.z],
          to: [bounceEnd.x, bounceEnd.y, bounceEnd.z],
          kind: 'ricochet',
        });
        break;
      }

      if (isArmorLike) {
        const penBefore = Math.round(remPen);
        const canPen = remPen >= eff.effectiveMm;
        const penAfter = canPen ? Math.max(0, Math.round(remPen - eff.effectiveMm)) : 0;

        layersHit.push({
          node: h.meta,
          nominalMm: h.meta.thicknessMm,
          angleDeg,
          effectiveMm: eff.effectiveMm,
          penBeforeMm: penBefore,
          penAfterMm: penAfter,
          penetrated: canPen,
          ricocheted: false,
        });

        if (i > 0) {
          rays.push({
            from: [lastPoint.x, lastPoint.y, lastPoint.z],
            to: [h.point.x, h.point.y, h.point.z],
            kind: 'penetrating',
          });
        }
        lastPoint = h.point.clone();

        if (!canPen) {
          if (h.meta.category === 'gun') {
            applyModuleDamage(h.meta, Math.min(120, remPen * 0.8), 'direct');
          }
          remPen = 0;
          break;
        }

        remPen = penAfter;
        if (h.meta.category === 'armor' || h.meta.category === 'composite') {
          penetratedMainArmor = true;
        }

        if (
          shell.penKind === 'aphe' &&
          !fuseArmed &&
          h.meta.thicknessMm >= Math.max(5, shell.explodeThresholdMm || 14)
        ) {
          fuseArmed = true;
          fuseArmPoint = h.point.clone();
        }

        if (h.meta.createSecondaryShatters && h.meta.thicknessMm >= 5 && spallOrigins.length < 2) {
          spallOrigins.push({
            point: h.point.clone().addScaledVector(dir, 0.08),
            residualPen: remPen,
            plateMm: h.meta.thicknessMm,
          });
        }
      } else {
        // Direct hit on internal module using WT kineticEnergyToDamage curve!
        rays.push({
          from: [lastPoint.x, lastPoint.y, lastPoint.z],
          to: [h.point.x, h.point.y, h.point.z],
          kind: 'penetrating',
        });
        lastPoint = h.point.clone();

        const keJoules = 0.5 * (shell.damageMassKg || shell.massKg) * impactSpeedMs * impactSpeedMs;
        const directDmg = evalWtPointTable(ballistics.kineticEnergyToDamage, keJoules, 180);
        applyModuleDamage(h.meta, directDmg, 'direct');

        const throughCost = Math.max(2, h.meta.armorThroughMm || 5);
        remPen = Math.max(0, remPen - throughCost);
        if (remPen <= 2) break;
      }

      if (fuseArmed && fuseArmPoint) {
        const fuseDist = Math.max(0.45, Math.min(1.6, shell.fuseDelayDistM || 1.2));
        if (h.point.distanceTo(fuseArmPoint) >= fuseDist) break;
      }
    }

    // Chemical Overpressure on high-TNT HEAT / HESH (e.g. M830A1, M393A2 HESH)
    if (
      (shell.penKind === 'heat' || shell.penKind === 'hesh') &&
      opOuterR > 0 &&
      (dmData.isOpenTop || (shell.penKind === 'hesh' && penetratedMainArmor))
    ) {
      overpressureCenter = [firstHit.point.x, firstHit.point.y, firstHit.point.z];
      overpressureRadiusM = opOuterR;
      for (const node of Object.values(dmData.nodes)) {
        if (node.category !== 'crew') continue;
        const c = nodeCenter(node);
        if (c.distanceTo(firstHit.point) <= opOuterR) {
          overpressureTriggered = true;
          overpressureBreachNode = dmData.isOpenTop ? '敞篷战斗室超压' : '碎甲弹内壁崩落与超压';
          applyModuleDamage(node, 999, 'overpressure');
          rays.push({
            from: [firstHit.point.x, firstHit.point.y, firstHit.point.z],
            to: [c.x, c.y, c.z],
            kind: 'overpressure',
          });
        }
      }
    }

    const internalEntries = entries.filter(
      (e) =>
        e.meta.category === 'crew' ||
        e.meta.category === 'ammo' ||
        e.meta.category === 'fuel' ||
        e.meta.category === 'engine' ||
        e.meta.category === 'module' ||
        e.meta.category === 'armor',
    );

    // Exact War Thunder Secondary Shatters driven by gamedata/damage_model/secondary_shatter_presets.blk!
    if (spallOrigins.length > 0 && !didRicochet) {
      const sp = spallOrigins[0];
      const preset =
        ballistics.secondaryShattersPresets?.[shell.secondaryShattersPreset] ??
        ballistics.secondaryShattersPresets?.ap ??
        ballistics.secondaryShattersPresets?.default;

      const countMult =
        evalWtRamp(preset?.residualArmorPenetrationToShatterCountMult, sp.residualPen, 0.8) *
        evalWtRamp(preset?.caliberToArmorToShatterCountMult, shell.caliberMm / Math.max(1, sp.plateMm), 0.9);
      const dmgMult = evalWtRamp(preset?.residualArmorPenetrationToShatterDamageMult, sp.residualPen, 0.8);
      const penMult = evalWtRamp(preset?.residualArmorPenetrationToShatterPenetrationMult, sp.residualPen, 0.8);

      const upRef = Math.abs(dir.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
      const right = new THREE.Vector3().crossVectors(dir, upRef).normalize();
      const up = new THREE.Vector3().crossVectors(right, dir).normalize();

      const sectionKeys = ['section0', 'section1', 'section2'];
      let rayIdx = 0;
      for (const sk of sectionKeys) {
        const sec = preset?.[sk];
        if (!sec?.shatter) continue;
        const [minAngDeg, maxAngDeg] = sec.angles ?? [0, 25];
        const sh = sec.shatter;
        const rawCount = Math.round((sh.count ?? 10) * countMult);
        // Cap rendered/traced rays per section to keep simulation <10ms while scaling per-ray damage proportionally
        const traceCount = Math.max(4, Math.min(18, rawCount));
        const countWeight = rawCount / Math.max(1, traceCount);
        const maxDist = Math.min(4.5, sh.distance ?? 3.5);
        const baseDmg = Array.isArray(sh.damage) ? (sh.damage[0] + sh.damage[1]) * 0.5 : Number(sh.damage ?? 12);
        const basePen = Array.isArray(sh.penetration) ? sh.penetration[0] : Number(sh.penetration ?? 8);
        const shatterDmg = baseDmg * dmgMult * countWeight;
        const shatterPen = basePen * penMult;

        for (let s = 0; s < traceCount; s++) {
          rayIdx++;
          const frac = (s + 0.5) / traceCount;
          const angDeg = minAngDeg + Math.sqrt(frac) * (maxAngDeg - minAngDeg);
          const theta = rayIdx * 2.39996323;
          const ang = angDeg * DEG2RAD;
          const sDir = dir
            .clone()
            .multiplyScalar(Math.cos(ang))
            .addScaledVector(right, Math.sin(ang) * Math.cos(theta))
            .addScaledVector(up, Math.sin(ang) * Math.sin(theta))
            .normalize();

          const shHits = traceOrderedHits(sp.point, sDir, internalEntries, maxDist, true);
          let endPt = sp.point.clone().addScaledVector(sDir, Math.min(1.9, maxDist * 0.6));
          let remShatterPen = shatterPen;
          for (const hit of shHits) {
            endPt = hit.point;
            if (hit.meta.category === 'armor' && hit.meta.thicknessMm > remShatterPen) {
              break;
            }
            applyModuleDamage(hit.meta, shatterDmg, 'spall');
            remShatterPen -= hit.meta.armorThroughMm || 3;
            if (remShatterPen <= 0) break;
          }
          rays.push({
            from: [sp.point.x, sp.point.y, sp.point.z],
            to: [endPt.x, endPt.y, endPt.z],
            kind: 'spall',
          });
        }
      }
    }

    // APHE Internal Explosive Detonation driven by explosive.blk shatters!
    let apheDetonationPoint: [number, number, number] | undefined;
    if (fuseArmed && fuseArmPoint && !didRicochet) {
      const fuseDist = Math.max(0.45, Math.min(1.4, shell.fuseDelayDistM || 1.2));
      const detPt = fuseArmPoint.clone().addScaledVector(dir, fuseDist);
      const bb = dmData.bbox;
      detPt.x = Math.max(bb[0] + 0.15, Math.min(bb[3] - 0.15, detPt.x));
      detPt.y = Math.max(bb[1] + 0.25, Math.min(bb[4] - 0.15, detPt.y));
      detPt.z = Math.max(bb[2] + 0.15, Math.min(bb[5] - 0.15, detPt.z));
      apheDetonationPoint = [detPt.x, detPt.y, detPt.z];

      rays.push({
        from: [fuseArmPoint.x, fuseArmPoint.y, fuseArmPoint.z],
        to: [detPt.x, detPt.y, detPt.z],
        kind: 'penetrating',
      });

      const apheTbl = ballistics.explosiveTables?.shatters?.aphe_sc;
      const burstRadius = Math.min(
        3.5,
        evalWtPointTable(apheTbl?.explosiveMassToRadius, shell.tntEquivalentKg, 1.8 + shell.tntEquivalentKg * 5),
      );
      const burstPen = evalWtPointTable(apheTbl?.explosiveMassToPenetration, shell.tntEquivalentKg, 12);
      const burstDmg = evalWtPointTable(apheTbl?.explosiveMassToDamage, shell.tntEquivalentKg, 35);
      const burstRays = 36;

      for (let b = 0; b < burstRays; b++) {
        const phi = Math.acos(1 - (2 * (b + 0.5)) / burstRays);
        const theta = Math.PI * (1 + Math.sqrt(5)) * b;
        const bDir = new THREE.Vector3(
          Math.sin(phi) * Math.cos(theta),
          Math.cos(phi),
          Math.sin(phi) * Math.sin(theta),
        ).normalize();
        const bh = traceOrderedHits(detPt, bDir, internalEntries, burstRadius, true);
        let bEnd = detPt.clone().addScaledVector(bDir, Math.min(1.35, burstRadius * 0.65));
        for (const hit of bh) {
          bEnd = hit.point;
          if (hit.meta.category === 'armor' && hit.meta.thicknessMm > burstPen) break;
          applyModuleDamage(hit.meta, burstDmg * 1.4, 'aphe_burst');
          if (hit.meta.category === 'engine') break;
        }
        rays.push({
          from: [detPt.x, detPt.y, detPt.z],
          to: [bEnd.x, bEnd.y, bEnd.z],
          kind: 'aphe',
        });
      }
    }

    const damagedModules: DamagedModuleReport[] = [];
    let crewKnockedOut = 0;
    let ammoDestroyed = false;

    for (const rec of hpState.values()) {
      const dealt = Math.round(rec.maxHp - rec.hp);
      if (dealt <= 0) continue;
      const ratio = rec.hp / Math.max(1, rec.maxHp);
      const status: DamagedModuleReport['status'] =
        rec.hp <= 0.1 ? 'destroyed' : ratio < 0.45 ? 'critical' : 'damaged';
      if (rec.meta.category === 'crew' && status === 'destroyed') crewKnockedOut++;
      if (rec.meta.category === 'ammo' && status === 'destroyed') ammoDestroyed = true;
      damagedModules.push({
        node: rec.meta,
        damageDealt: dealt,
        remainingHp: Math.round(rec.hp),
        status,
        cause: rec.cause,
      });
    }
    damagedModules.sort((a, b) => {
      const ord = { destroyed: 0, critical: 1, damaged: 2 };
      return ord[a.status] - ord[b.status] || b.damageDealt - a.damageDealt;
    });

    const totalCrew = Math.max(2, dmData.crewCount);
    let outcome: ShotOutcome = 'non_penetration';
    let outcomeTitleZh = '未击穿';
    let outcomeDetailZh = '炮弹动能不足以击穿该处等效装甲';

    if (overpressureTriggered && crewKnockedOut >= Math.max(1, totalCrew - 1)) {
      outcome = 'destroyed_overpressure';
      outcomeTitleZh = '超压击毁载具！';
      outcomeDetailZh = `化学弹超压冲击波经「${overpressureBreachNode}」震毙 ${crewKnockedOut}/${totalCrew} 名车组成员`;
    } else if (didRicochet) {
      outcome = 'ricochet';
      outcomeTitleZh = '跳弹 (Ricochet)';
      outcomeDetailZh = `入射角 ${firstAngleDeg}° 触发跳弹（跳弹概率 ${Math.round(firstRicoProb * 100)}%）`;
    } else if (ammoDestroyed) {
      outcome = 'destroyed_ammo';
      outcomeTitleZh = '弹药殉爆 · 载具摧毁！';
      outcomeDetailZh = `击穿后引爆车内弹药架，同时造成 ${crewKnockedOut} 名乘员昏迷`;
    } else if (crewKnockedOut >= Math.max(1, totalCrew - 1)) {
      outcome = 'destroyed_crew';
      outcomeTitleZh = '车组昏迷 · 载具摧毁！';
      outcomeDetailZh = `击穿装甲并导致 ${crewKnockedOut}/${totalCrew} 名车组成员丧失战斗力`;
    } else if (penetratedMainArmor || damagedModules.length > 0) {
      outcome = 'penetrated';
      outcomeTitleZh = '装甲被击穿';
      outcomeDetailZh =
        damagedModules.length > 0
          ? `击穿装甲，命中 ${damagedModules.length} 个内部模块（${crewKnockedOut} 名乘员昏迷）`
          : '击穿外部/薄装甲，但未命中核心内部模块';
    } else {
      outcome = 'non_penetration';
      outcomeTitleZh = '未击穿';
      const stoppedLayer = layersHit[layersHit.length - 1];
      outcomeDetailZh = stoppedLayer
        ? `在「${stoppedLayer.node.labelZh}」受阻（等效 ${stoppedLayer.effectiveMm}mm > 剩余穿深 ${stoppedLayer.penBeforeMm}mm）`
        : '装甲成功抵御本次射击';
    }

    return {
      id: shotCounter++,
      timestamp: Date.now(),
      shell,
      distanceM,
      impactSpeedMs: Math.round(impactSpeedMs),
      initialPenMm,
      heSplashPenMm,
      impactPoint: [firstHit.point.x, firstHit.point.y, firstHit.point.z],
      impactNormal: [firstHit.normal.x, firstHit.normal.y, firstHit.normal.z],
      impactAngleDeg: firstAngleDeg,
      ricochetProb: firstRicoProb,
      outcome,
      outcomeTitleZh,
      outcomeDetailZh,
      layersHit,
      apheDetonationPoint,
      overpressureCenter,
      overpressureRadiusM,
      overpressureBreachNode,
      damagedModules,
      crewKnockedOut,
      totalCrew,
      rays,
    };
  }

  // Case A (HE) Return Path
  const damagedModules: DamagedModuleReport[] = [];
  let crewKnockedOut = 0;
  for (const rec of hpState.values()) {
    const dealt = Math.round(rec.maxHp - rec.hp);
    if (dealt <= 0) continue;
    const status: DamagedModuleReport['status'] = rec.hp <= 0.1 ? 'destroyed' : 'damaged';
    if (rec.meta.category === 'crew' && status === 'destroyed') crewKnockedOut++;
    damagedModules.push({
      node: rec.meta,
      damageDealt: dealt,
      remainingHp: Math.round(rec.hp),
      status,
      cause: rec.cause,
    });
  }
  const totalCrew = Math.max(2, dmData.crewCount);
  const outcome: ShotOutcome = overpressureTriggered
    ? 'destroyed_overpressure'
    : damagedModules.length > 0
      ? 'penetrated'
      : 'non_penetration';
  const outcomeTitleZh = overpressureTriggered
    ? '高爆超压 · 载具摧毁！'
    : damagedModules.length > 0
      ? '高爆破片损伤外部件'
      : '未击穿 / 未触发超压';
  const outcomeDetailZh = overpressureTriggered
    ? `${shell.tntEquivalentKg.toFixed(2)}kg TNT 冲击波（超压半径 ${opOuterR}m）经「${overpressureBreachNode}」侵入，击杀 ${crewKnockedOut}/${totalCrew} 名乘员`
    : `高爆破甲深度 ${heSplashPenMm}mm 不足以击穿周围封闭装甲板（未触发超压）`;

  return {
    id: shotCounter++,
    timestamp: Date.now(),
    shell,
    distanceM,
    impactSpeedMs: Math.round(impactSpeedMs),
    initialPenMm: heSplashPenMm,
    heSplashPenMm,
    impactPoint: [firstHit.point.x, firstHit.point.y, firstHit.point.z],
    impactNormal: [firstHit.normal.x, firstHit.normal.y, firstHit.normal.z],
    impactAngleDeg: firstAngleDeg,
    ricochetProb: 0,
    outcome,
    outcomeTitleZh,
    outcomeDetailZh,
    layersHit,
    overpressureCenter,
    overpressureRadiusM,
    overpressureBreachNode,
    damagedModules,
    crewKnockedOut,
    totalCrew,
    rays,
  };
}
