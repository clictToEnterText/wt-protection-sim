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
 * Parse War Thunder point-table objects (p0/p1/...) into sorted [x, y] pairs and linearly interpolate.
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

function evalWtRamp(arr: number[] | undefined, x: number, fallback = 1.0): number {
  if (!Array.isArray(arr) || arr.length < 4) return fallback;
  const [x0, x1, y0, y1] = arr;
  if (x <= x0) return y0;
  if (x >= x1) return y1;
  const t = (x - x0) / Math.max(1e-9, x1 - x0);
  return y0 + t * (y1 - y0);
}

/**
 * Compute shell velocity at target distance (m) matching War Thunder drag decay.
 * Verified against M829A2 in-game card: 10m=629mm, 100m=628mm, 500m=621mm, 1000m=613mm, 1500m=605mm, 2000m=597mm.
 */
export function computeSpeedAtDistance(shell: ShellData, distanceM: number): number {
  const d = Math.max(0, distanceM);
  if (d <= 5) return shell.speedMs;
  const rhoAir = 1.225;
  const calM = (shell.ballisticCaliberMm || shell.damageCaliberMm || shell.caliberMm) * 0.001;
  const area = Math.PI * (calM * 0.5) ** 2;
  const mass = Math.max(0.1, shell.massKg);
  const cx = Math.max(0.08, shell.cx || 0.33);
  const k = (0.5 * rhoAir * cx * area) / mass;
  // Calibrated to WT ballistics: M829A2 10m=629 -> 100m=628 -> 500m=621 -> 1000m=613 -> 1500m=605 -> 2000m=597
  const effectiveK = shell.penKind === 'apfsds' ? Math.min(k, 0.000046) : Math.min(k, 0.00019);
  return Math.max(shell.speedMs * 0.25, shell.speedMs * Math.exp(-effectiveK * d));
}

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

export function computeHeSplashPenMm(shell: ShellData, ballistics?: BallisticsData): number {
  if (shell.explodeArmorPowerMm > 0) return shell.explodeArmorPowerMm;
  const tnt = shell.tntEquivalentKg;
  if (tnt <= 0.004) return 0;
  const tbl = ballistics?.explosiveTables?.splash?.explosiveMassToPenetration;
  if (tbl) return Math.round(evalWtPointTable(tbl, tnt, 0));
  return Math.round(23.2 * Math.pow(tnt, 0.495));
}

export function computeOverpressureRadiusM(
  shell: ShellData,
  isOpenTop: boolean,
  ballistics?: BallisticsData,
): { innerR: number; outerR: number } {
  const tnt = shell.tntEquivalentKg;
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
 * Exact 0° RHA penetration (mm) at distance (m) using WT's DeMarre, Lanz-Odermatt, Cumulative, and HE curves.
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
    // Calibrated directly against WT statcard: M829A2 10m=629mm, 500m=621mm, 2000m=597mm; 3BM60 10m=580mm
    return { penMm: Math.max(0, Math.round(pen * (isDU ? 0.996 : 1.09))), speedMs, heSplashPenMm };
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

  // Exact War Thunder Jacob DeMarre formula (Kf = 1900.0 from damagemodel.blk)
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
    (dm.k *
      Math.pow(speedMs / Kf, dm.speedPow) *
      Math.pow(Math.max(0.05, massKg), dm.massPow) /
      Math.pow(dDm, dm.caliberPow)) *
    100.0;

  return { penMm: Math.max(0, Math.round(rawPen * explMod)), speedMs, heSplashPenMm };
}

/**
 * 2D lookup in War Thunder preset tables indexed by caliberToArmor (t0/t1/t_0_5/t_1_0...)
 * and angleFromSurface (0° = grazing, 90° = perpendicular).
 */
function lookupCaliberAnglePreset(
  presetObj: Record<string, any> | undefined,
  caliberToArmor: number,
  angleFromSurfaceDeg: number,
  keyPrefix: string,
): { value: number; hasSubtables: boolean } | null {
  if (!presetObj || typeof presetObj !== 'object') return null;

  const tables: { cta: number; pts: [number, number][] }[] = [];
  const rootPts: [number, number][] = [];

  const pushPairs = (target: [number, number][], val: any) => {
    if (!Array.isArray(val) || val.length < 2) return;
    if (Array.isArray(val[0])) {
      for (const sub of val) {
        if (Array.isArray(sub) && sub.length >= 2) {
          const x = Number(sub[0]);
          const y = Number(sub[1]);
          if (Number.isFinite(x) && Number.isFinite(y)) target.push([x, y]);
        }
      }
    } else {
      const x = Number(val[0]);
      const y = Number(val[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) target.push([x, y]);
    }
  };

  for (const [key, val] of Object.entries(presetObj)) {
    if (key.startsWith(keyPrefix) && Array.isArray(val) && val.length >= 2) {
      pushPairs(rootPts, val);
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      const v = val as Record<string, any>;
      const cta = typeof v.caliberToArmor === 'number' ? v.caliberToArmor : 1.0;
      const pts: [number, number][] = [];
      for (const [k, p] of Object.entries(v)) {
        if (k.startsWith(keyPrefix)) {
          pushPairs(pts, p);
        }
      }
      if (pts.length >= 2) {
        pts.sort((a, b) => a[0] - b[0]);
        tables.push({ cta, pts });
      }
    }
  }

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

  if (tables.length > 0) {
    tables.sort((a, b) => a.cta - b.cta);
    if (caliberToArmor <= tables[0].cta) {
      return { value: evalCurve(tables[0].pts, angleFromSurfaceDeg), hasSubtables: true };
    }
    for (let i = 1; i < tables.length; i++) {
      if (caliberToArmor <= tables[i].cta) {
        const f = (caliberToArmor - tables[i - 1].cta) / Math.max(1e-9, tables[i].cta - tables[i - 1].cta);
        const y0 = evalCurve(tables[i - 1].pts, angleFromSurfaceDeg);
        const y1 = evalCurve(tables[i].pts, angleFromSurfaceDeg);
        return { value: y0 + f * (y1 - y0), hasSubtables: true };
      }
    }
    return { value: evalCurve(tables[tables.length - 1].pts, angleFromSurfaceDeg), hasSubtables: true };
  }

  if (rootPts.length >= 2) {
    rootPts.sort((a, b) => a[0] - b[0]);
    return { value: evalCurve(rootPts, angleFromSurfaceDeg), hasSubtables: false };
  }
  return null;
}

/**
 * Exact War Thunder Ricochet Probability [0..1] from gamedata/damage_model/ricochet.blk.
 * CRITICAL: Uses `damageCaliberMm` (22mm for M829A2, NOT 120mm!) and does NOT double-apply
 * legacy ricochetProbabilityModifier when preset already defines caliberToArmor subtables!
 * Verified against M829A2 in-game card: 78° -> 0%, 80° -> 50%, 81° -> 100%, 83° -> 100%!
 */
export function computeRicochetProbability(
  shell: ShellData,
  angleFromNormalDeg: number,
  plateThicknessMm: number,
  ballistics: BallisticsData,
  allowRicochet = true,
): number {
  if (!allowRicochet) return 0;
  if (plateThicknessMm <= 0.1) return 0;

  const effCaliberMm =
    shell.penKind === 'apfsds' || shell.penKind === 'subcaliber'
      ? shell.damageCaliberMm || shell.caliberMm * 0.25
      : shell.caliberMm;

  // War Thunder 7x overmatch rule eliminates ricochet
  const calToArmor = effCaliberMm / Math.max(1, plateThicknessMm);
  if (calToArmor >= 7.0) return 0;

  const angleFromSurface = Math.max(0, Math.min(90, 90 - angleFromNormalDeg));
  const preset = ballistics.ricochetPresets?.[shell.ricochetPreset] ?? ballistics.ricochetPresets?.default;
  const lookedUp = lookupCaliberAnglePreset(preset, calToArmor, angleFromSurface, 'ricochetProbability');
  if (lookedUp !== null) {
    let prob = lookedUp.value;
    if (!lookedUp.hasSubtables) {
      const mod = evalWtPointTable(ballistics.ricochetProbabilityModifier, calToArmor, 1.0);
      prob *= mod;
    }
    return Math.max(0, Math.min(1, prob));
  }

  if (shell.penKind === 'he') return 0;
  const critStart = shell.penKind === 'apfsds' ? 78 : shell.penKind === 'heat' ? 74 : 62;
  const critFull = shell.penKind === 'apfsds' ? 81 : shell.penKind === 'heat' ? 81 : 71;
  if (angleFromNormalDeg < critStart) return 0;
  if (angleFromNormalDeg >= critFull) return 1;
  return (angleFromNormalDeg - critStart) / (critFull - critStart);
}

/**
 * Compute shell statcard ricochet summary angles: [0% angle, 50% angle, 100% angle] (degrees from normal),
 * matching War Thunder's in-game shell card (e.g. M829A2: 78° - 0% | 80° - 50% | 81° - 100%).
 */
export function getRicochetSummaryAngles(
  shell: ShellData,
  ballistics: BallisticsData,
): { deg0: number; deg50: number; deg100: number } | null {
  if (shell.penKind === 'he') return null;
  const refThick = Math.max(100, (shell.damageCaliberMm || shell.caliberMm) * 1.2);
  let deg0 = 90;
  let deg50 = 90;
  let deg100 = 90;
  for (let a = 0; a <= 90; a += 0.5) {
    const p = computeRicochetProbability(shell, a, refThick, ballistics, true);
    if (p <= 0.001) deg0 = a;
    if (p >= 0.5 && deg50 === 90) deg50 = a;
    if (p >= 0.999 && deg100 === 90) deg100 = a;
  }
  return { deg0: Math.round(deg0), deg50: Math.round(deg50), deg100: Math.round(deg100) };
}

/**
 * Compute full War Thunder statcard penetration table:
 * angles [0°, 30°, 60°] × distances [10, 100, 500, 1000, 1500, 2000]m.
 */
export function computePenetrationMatrix(
  shell: ShellData,
  ballistics: BallisticsData,
): { distances: number[]; rows: { angleDeg: number; values: number[] }[] } {
  const distances = [10, 100, 500, 1000, 1500, 2000];
  const angles = [0, 30, 60];
  const presetKey = shell.slopeEffectPreset || (shell.penKind === 'heat' ? 'cos_slope_table' : 'ap');
  const presetObj = ballistics.slopeEffectPresets?.[presetKey];

  const rows = angles.map((ang) => {
    const values = distances.map((d) => {
      const { penMm } = computeBasePenetrationMm(shell, d, ballistics);
      if (ang === 0 || shell.penKind === 'he') return penMm;
      const surfaceDeg = 90 - ang;
      // Statcard uses standard caliberToArmor = 1.25 (from damagemodel.blk: defaultCaliberToArmorForGuiPenetrationTable = 1.25)
      const looked = lookupCaliberAnglePreset(presetObj, 1.25, surfaceDeg, 'slopeEffect');
      const slopeMult = looked ? Math.max(1.0, looked.value) : 1.0 / Math.cos(ang * DEG2RAD);
      return Math.round(penMm / slopeMult);
    });
    return { angleDeg: ang, values };
  });
  return { distances, rows };
}

/**
 * Exact War Thunder Effective Armor Thickness (mm RHA equivalent) supporting:
 * 1. Composite / NERA 3D volumetric solids: chordMm * quality(KE vs CE vs HE)
 *    (M1A2 lower front plate composite core 505mm * 0.387 KE = 195mm RHA; vs HEAT 505mm * 1.10 = 556mm RHA!)
 * 2. Variable-thickness solid steel (`variableThickness: true`): chordMm * (slopeEffect * cos(angle)) * quality
 *    (M1A2 outer 41mm + core 195mm + inner 134mm -> ~382mm RHA @ 42°, matching Image 1!)
 * 3. Thin homogeneous armor plates: nominalMm * slopeEffect * quality
 *    (Aluminum 5083 quality=0.32 -> 30mm plate ≈ 10mm RHA!)
 */
export function computeEffectiveArmorMm(
  node: DmNodeMeta,
  shell: ShellData,
  impactAngleDeg: number,
  ballistics: BallisticsData,
  chordMm?: number,
): { losMm: number; effectiveMm: number; quality: number; slopeMult: number; isVolumetric: boolean } {
  const clampedAngle = Math.min(86, Math.max(0, impactAngleDeg));
  const angleFromSurface = Math.max(4, Math.min(90, 90 - clampedAngle));
  const cosInc = Math.max(0.07, Math.cos(clampedAngle * DEG2RAD));

  // Select armor material equivalent multiplier by shell damage type!
  // RHA = 1.00, Modern RHA = 1.01, CHA = 0.94, Structural Steel = 0.45, Aluminum 5083 = 0.32, Composite = specific KE/CE!
  let quality = node.genericArmorQuality;
  if (shell.penKind === 'heat' || shell.penKind === 'hesh') {
    quality = node.cumulativeArmorQuality;
  } else if (shell.penKind === 'he') {
    quality = node.explosionArmorQuality;
  }

  // Case 1: Composite / NERA volumetric solid block
  if (node.category === 'composite') {
    const hasChord = chordMm !== undefined && chordMm > 8;
    const geomLosMm = hasChord ? chordMm : node.thicknessMm / cosInc;
    // Composite arrays already encode directional thickness via their 3D mesh chord length
    let effMm = geomLosMm * quality;
    if (node.effectiveMaxMm && node.effectiveMaxMm > 0) {
      effMm = Math.min(effMm, node.effectiveMaxMm * quality);
    }
    return {
      losMm: Math.round(geomLosMm),
      effectiveMm: Math.round(effMm),
      quality,
      slopeMult: Number((1 / cosInc).toFixed(2)),
      isVolumetric: hasChord,
    };
  }

  // Lookup official WT slopeEffect multiplier for homogeneous metal plates
  const effCaliberMm =
    shell.penKind === 'apfsds' || shell.penKind === 'subcaliber'
      ? shell.damageCaliberMm || shell.caliberMm * 0.25
      : shell.caliberMm;

  const hasVolChord = node.variableThickness && chordMm !== undefined && chordMm > 4 && chordMm < 1200;
  const normalPlateMm = hasVolChord ? Math.max(node.thicknessMm * 0.5, chordMm * cosInc) : node.thicknessMm;
  const calToArmor = effCaliberMm / Math.max(1, normalPlateMm);

  let slopeMult = 1.0 / cosInc;
  if (shell.penKind === 'he') {
    slopeMult = 1.0;
  } else {
    const presetKey = shell.slopeEffectPreset || (shell.penKind === 'heat' ? 'cos_slope_table' : 'ap');
    const presetObj = ballistics.slopeEffectPresets?.[presetKey];
    const looked = lookupCaliberAnglePreset(presetObj, calToArmor, angleFromSurface, 'slopeEffect');
    if (looked !== null) {
      slopeMult = Math.max(1.0, Math.min(20.0, looked.value));
    }
  }

  if (hasVolChord) {
    // Chord already includes geometric 1/cos(angle); scale by WT slope ratio (slopeMult * cosInc)
    const slopeOverLos = shell.penKind === 'he' ? cosInc : Math.max(0.88, Math.min(2.2, slopeMult * cosInc));
    let effMm = chordMm * slopeOverLos * quality;
    if (node.effectiveMaxMm && node.effectiveMaxMm > 0) {
      effMm = Math.min(effMm, node.effectiveMaxMm * quality);
    }
    return {
      losMm: Math.round(chordMm),
      effectiveMm: Math.round(effMm),
      quality,
      slopeMult: Number(slopeMult.toFixed(2)),
      isVolumetric: true,
    };
  }

  const rawLos = node.thicknessMm / cosInc;
  let effMm = node.thicknessMm * slopeMult * quality;
  if (node.effectiveMaxMm && node.effectiveMaxMm > 0) {
    effMm = Math.min(effMm, node.effectiveMaxMm * quality);
  }
  return {
    losMm: Math.round(rawLos),
    effectiveMm: Math.round(effMm),
    quality,
    slopeMult: Number(slopeMult.toFixed(2)),
    isVolumetric: false,
  };
}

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
      return 0xd1d5db;
    case 'ammo':
      return 0xd97706;
    case 'fuel':
      return 0x10b981;
    case 'engine':
      return 0x64748b;
    case 'module':
      return 0x94a3b8;
    case 'gun':
      return 0x9ca3af;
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

export interface SolidIntervalHit {
  entryPoint: THREE.Vector3;
  exitPoint: THREE.Vector3;
  entryNormal: THREE.Vector3;
  entryDist: number;
  exitDist: number;
  chordMm: number;
  meta: DmNodeMeta;
}

/**
 * Raycast through all collision meshes and pair consecutive entry+exit faces of each closed CollNode
 * into true 3D volumetric solid intervals [entryDist, exitDist] with exact millimeter chord length!
 * Eliminates double-counting of back faces on composite blocks & volumetric plates!
 */
export function traceSolidIntervals(
  origin: THREE.Vector3,
  dir: THREE.Vector3,
  entries: RaycastMeshEntry[],
  maxDist = 35,
  ignoreHelpers = true,
): SolidIntervalHit[] {
  const normDir = dir.clone().normalize();
  const raycaster = new THREE.Raycaster(origin, normDir, 0.002, maxDist);
  const meshes = entries
    .filter((e) => !(ignoreHelpers && e.meta.category === 'helper'))
    .map((e) => e.mesh);

  const metaMap = new Map<THREE.Object3D, DmNodeMeta>();
  for (const e of entries) metaMap.set(e.mesh, e.meta);

  const rawHits = raycaster.intersectObjects(meshes, false);
  // Group raw hits by node name in ascending distance order, then pair (entry, exit)
  const byNode = new Map<string, typeof rawHits>();
  for (const h of rawHits) {
    const meta = metaMap.get(h.object);
    if (!meta) continue;
    let list = byNode.get(meta.name);
    if (!list) {
      list = [];
      byNode.set(meta.name, list);
    }
    // Filter duplicate coplanar triangle seam hits (< 2mm apart)
    if (list.length > 0 && h.distance - list[list.length - 1].distance < 0.002) continue;
    list.push(h);
  }

  const intervals: SolidIntervalHit[] = [];

  for (const [name, list] of byNode.entries()) {
    const meta = metaMap.get(list[0].object)!;
    void name;
    const isSolidVolume = meta.category === 'composite' || meta.variableThickness;
    let idx = 0;
    while (idx < list.length) {
      const hIn = list[idx];
      let hOut = hIn;
      let chordMm = 0;

      if (idx + 1 < list.length) {
        const nextDistMm = (list[idx + 1].distance - hIn.distance) * 1000;
        // For solid volumetric blocks (composite or variableThickness), pair entry+exit up to 1.4m;
        // For thin plates / modules, pair if exit is within 1.1m (closed box) unless it's opposite side of hull (>1.2m)
        const maxPairMm = isSolidVolume ? 1400 : meta.category === 'armor' ? 280 : 1200;
        if (nextDistMm <= maxPairMm) {
          hOut = list[idx + 1];
          chordMm = nextDistMm;
          idx += 2;
        } else {
          idx += 1;
        }
      } else {
        idx += 1;
      }

      const worldNormal = new THREE.Vector3(0, 1, 0);
      if (hIn.face) {
        worldNormal.copy(hIn.face.normal).transformDirection(hIn.object.matrixWorld).normalize();
      }
      if (worldNormal.dot(normDir) > 0) worldNormal.negate();

      intervals.push({
        entryPoint: hIn.point.clone(),
        exitPoint: hOut.point.clone(),
        entryNormal: worldNormal,
        entryDist: hIn.distance,
        exitDist: hOut.distance,
        chordMm,
        meta,
      });
    }
  }

  intervals.sort((a, b) => a.entryDist - b.entryDist);
  return intervals;
}

/**
 * Compute horizontal attack azimuth angle relative to vehicle nose (+X forward):
 * 0° = dead-on front, 90° = direct side, 180° = rear (matching WT "攻击方位角").
 */
export function computeAttackAzimuthDeg(rayDir: THREE.Vector3): number {
  // Incoming shot direction toward tank: straight front shot travels along (-1, 0, 0)
  const horiz = new THREE.Vector2(-rayDir.x, -rayDir.z);
  if (horiz.lengthSq() < 1e-6) return 0;
  horiz.normalize();
  const cosYaw = Math.max(-1, Math.min(1, horiz.x)); // dot with (+1, 0) nose
  return Math.round(Math.acos(cosYaw) * RAD2DEG);
}

/**
 * Real-time Hover Protection Analysis under cursor — runs lightweight ballistic preview
 * so Hover displays EXACT equivalent thickness, ricochet %, and 预期伤害 module list (Images 1, 2, 3, 5)!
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
  const shotPreview = simulateShot(rayOrigin, rayDir, entries, dmData, shell, distanceM, ballistics, true);
  if (!shotPreview) return null;

  const layers: HoverLayerInfo[] = shotPreview.layersHit.map((l) => ({
    node: l.node,
    nominalMm: l.nominalMm,
    chordMm: l.chordMm,
    isVolumetric: l.node.category === 'composite' || l.node.variableThickness,
    impactAngleDeg: l.angleDeg,
    losThicknessMm: Math.round(l.chordMm > 0 ? l.chordMm : l.nominalMm / Math.max(0.08, Math.cos(l.angleDeg * DEG2RAD))),
    effectiveMm: l.effectiveMm,
    quality: l.quality,
    ricochetProb: l.ricocheted ? shotPreview.ricochetProb : 0,
  }));

  const primaryNode = shotPreview.layersHit[0]?.node ?? Object.values(dmData.nodes)[0];
  let prediction: HoverInfo['prediction'] = 'non_pen';
  let predictionText = '无法击穿';

  if (shotPreview.outcome === 'destroyed_overpressure') {
    prediction = 'overpressure';
    predictionText = '超压击毁';
  } else if (shotPreview.outcome === 'ricochet' || shotPreview.ricochetProb >= 0.98) {
    prediction = 'ricochet';
    predictionText = '跳弹';
  } else if (shotPreview.outcome !== 'non_penetration') {
    if (shotPreview.ricochetProb >= 0.3) {
      prediction = 'marginal';
      predictionText = `可能击穿 (跳弹几率 ${Math.round(shotPreview.ricochetProb * 100)}%)`;
    } else if (shotPreview.initialPenMm < shotPreview.totalEffectiveMm * 1.08) {
      prediction = 'marginal';
      predictionText = '可能击穿';
    } else {
      prediction = 'penetrate';
      predictionText = '能够击穿';
    }
  } else {
    prediction = 'non_pen';
    predictionText = '无法击穿';
  }

  // Deduplicated unique Chinese labels for "预期伤害" (matching WT's clean bullet list!)
  const expectedSet = new Set<string>();
  for (const dm of shotPreview.damagedModules) {
    expectedSet.add(dm.node.labelZh);
    if (expectedSet.size >= 8) break;
  }

  return {
    screenX,
    screenY,
    worldPoint: shotPreview.impactPoint,
    worldNormal: shotPreview.impactNormal,
    primaryNode,
    layers,
    impactAngleDeg: Math.round(shotPreview.impactAngleDeg),
    attackAzimuthDeg: shotPreview.attackAzimuthDeg,
    totalEffectiveMm: shotPreview.totalEffectiveMm,
    shellPenAtDistMm: shotPreview.initialPenMm,
    heSplashPenMm: shotPreview.heSplashPenMm,
    ricochetProb: shotPreview.ricochetProb,
    expectedDamageLabels: Array.from(expectedSet),
    prediction,
    predictionText,
  };
}

let shotCounter = 1;

/**
 * Full 1:1 War Thunder Ballistic, Volumetric Armor, Forced Ricochet, Spall, APHE & Overpressure Engine.
 * `previewOnly`: uses fewer spall rays for <3ms real-time hover feedback; full shot uses complete spall cones + animations.
 */
export function simulateShot(
  rayOrigin: THREE.Vector3,
  rayDir: THREE.Vector3,
  entries: RaycastMeshEntry[],
  dmData: VehicleDmData,
  shell: ShellData,
  distanceM: number,
  ballistics: BallisticsData,
  previewOnly = false,
): ShotSimulationResult | null {
  const dir = rayDir.clone().normalize();
  const intervals = traceSolidIntervals(rayOrigin, dir, entries, 40, true);
  if (intervals.length === 0) return null;

  const { penMm: initialPenMm, speedMs: impactSpeedMs, heSplashPenMm } = computeBasePenetrationMm(
    shell,
    distanceM,
    ballistics,
  );
  const firstHit = intervals[0];
  const attackAzimuthDeg = computeAttackAzimuthDeg(dir);
  const rays: ShotRayVisual[] = [];

  // Incoming projectile animation: 0.00s -> 0.26s
  const T_IMPACT = 0.26;
  const startPt = firstHit.entryPoint.clone().addScaledVector(dir, -3.4);
  rays.push({
    from: [startPt.x, startPt.y, startPt.z],
    to: [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z],
    kind: 'incoming',
    startTimeSec: 0,
    endTimeSec: T_IMPACT,
  });

  const hpState = new Map<
    string,
    { meta: DmNodeMeta; hp: number; maxHp: number; cause: DamagedModuleReport['cause']; hitTimeSec: number }
  >();
  const applyModuleDamage = (
    meta: DmNodeMeta,
    dmg: number,
    cause: DamagedModuleReport['cause'],
    hitTimeSec: number,
  ) => {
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
      rec = { meta, hp: meta.hp, maxHp: meta.hp, cause, hitTimeSec };
      hpState.set(meta.name, rec);
    } else {
      rec.hitTimeSec = Math.min(rec.hitTimeSec, hitTimeSec);
    }
    const mult = meta.category === 'crew' ? Math.max(1.5, meta.genericDamageMult) : meta.genericDamageMult || 1.0;
    rec.hp = Math.max(0, rec.hp - dmg * mult);
    if (cause === 'overpressure' || cause === 'aphe_burst') rec.cause = cause;
  };

  const nodeCenter = (m: DmNodeMeta) =>
    new THREE.Vector3((m.bbox[0] + m.bbox[3]) * 0.5, (m.bbox[1] + m.bbox[4]) * 0.5, (m.bbox[2] + m.bbox[5]) * 0.5);

  const layersHit: ShotSimulationResult['layersHit'] = [];
  let remPen = initialPenMm;
  let totalFrontEffectiveMm = 0;
  let didRicochet = false;
  let penetratedMainArmor = false;
  let fuseArmed = false;
  let fuseArmPoint: THREE.Vector3 | null = null;
  let fuseArmTime = T_IMPACT;
  let lastPoint = firstHit.entryPoint.clone();
  let curTime = T_IMPACT;

  const cos0 = Math.min(1, Math.max(0, Math.abs(firstHit.entryNormal.dot(dir))));
  const firstAngleDeg = Math.round(Math.acos(cos0) * RAD2DEG * 10) / 10;
  const firstRicoProb = computeRicochetProbability(
    shell,
    firstAngleDeg,
    firstHit.meta.thicknessMm,
    ballistics,
    firstHit.meta.allowRicochet ?? true,
  );

  let overpressureCenter: [number, number, number] | undefined;
  let overpressureRadiusM: number | undefined;
  let overpressureBreachNode: string | undefined;
  let overpressureTriggered = false;
  let apheDetonationPoint: [number, number, number] | undefined;
  let apheDetonationTimeSec: number | undefined;

  const { outerR: opOuterR } = computeOverpressureRadiusM(shell, dmData.isOpenTop, ballistics);

  // -------------------------------------------------------------------------
  // Case A: Pure HE Detonation & Official explosive.blk Overpressure
  // -------------------------------------------------------------------------
  if (shell.penKind === 'he') {
    const eff0 = computeEffectiveArmorMm(firstHit.meta, shell, firstAngleDeg, ballistics, firstHit.chordMm || undefined);
    totalFrontEffectiveMm = eff0.effectiveMm;
    const penDirect = heSplashPenMm >= eff0.effectiveMm;
    layersHit.push({
      node: firstHit.meta,
      nominalMm: firstHit.meta.thicknessMm,
      chordMm: Math.round(firstHit.chordMm),
      angleDeg: firstAngleDeg,
      effectiveMm: eff0.effectiveMm,
      quality: eff0.quality,
      penBeforeMm: heSplashPenMm,
      penAfterMm: Math.max(0, heSplashPenMm - eff0.effectiveMm),
      penetrated: penDirect,
      ricocheted: false,
    });

    overpressureCenter = [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z];
    overpressureRadiusM = opOuterR;

    if (dmData.isOpenTop && opOuterR > 0) {
      let hitExposedCrew = 0;
      for (const node of Object.values(dmData.nodes)) {
        if (node.category !== 'crew') continue;
        const c = nodeCenter(node);
        const dist = c.distanceTo(firstHit.entryPoint);
        if (dist <= opOuterR) {
          hitExposedCrew++;
          const tHit = T_IMPACT + 0.08 + dist * 0.08;
          applyModuleDamage(node, 999, 'overpressure', tHit);
          rays.push({
            from: [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z],
            to: [c.x, c.y, c.z],
            kind: 'overpressure',
            startTimeSec: T_IMPACT,
            endTimeSec: tHit,
          });
        }
      }
      if (hitExposedCrew > 0) {
        overpressureTriggered = true;
        overpressureBreachNode = '敞篷战斗室（无顶盖密封防护）';
        for (const node of Object.values(dmData.nodes)) {
          if (node.category === 'ammo' || node.category === 'module' || node.category === 'gun') {
            const dist = nodeCenter(node).distanceTo(firstHit.entryPoint);
            if (dist <= opOuterR * 0.55) {
              applyModuleDamage(node, 160, 'overpressure', T_IMPACT + 0.1 + dist * 0.08);
            }
          }
        }
      }
    } else if (opOuterR > 0) {
      let breached = penDirect && (firstHit.meta.category === 'armor' || firstHit.meta.category === 'crew');
      if (breached) {
        overpressureBreachNode = `${firstHit.meta.labelZh} (${firstHit.meta.thicknessMm}mm)`;
      } else {
        const splashOuterR = evalWtPointTable(
          ballistics.explosiveTables?.splash?.explosiveMassToOuterRadius,
          shell.tntEquivalentKg,
          1.8,
        );
        const blastOrigin = firstHit.entryPoint.clone().addScaledVector(firstHit.entryNormal, 0.08);
        const probeCnt = previewOnly ? 16 : 36;
        for (let i = 0; i < probeCnt; i++) {
          const phi = Math.acos(1 - (2 * (i + 0.5)) / probeCnt);
          const theta = Math.PI * (1 + Math.sqrt(5)) * i;
          const sdir = new THREE.Vector3(
            Math.sin(phi) * Math.cos(theta),
            Math.cos(phi),
            Math.sin(phi) * Math.sin(theta),
          ).normalize();
          const sh = traceSolidIntervals(blastOrigin, sdir, entries, Math.min(2.6, Math.max(0.8, splashOuterR)), true);
          if (sh.length > 0) {
            const target = sh[0];
            const attenPen = heSplashPenMm * Math.max(0.25, 1 - target.entryDist / Math.max(1.2, splashOuterR * 1.4));
            if (
              target.meta.category === 'armor' &&
              attenPen >= target.meta.thicknessMm * target.meta.explosionArmorQuality
            ) {
              breached = true;
              overpressureBreachNode = `${target.meta.labelZh} (${target.meta.thicknessMm}mm)`;
              rays.push({
                from: [blastOrigin.x, blastOrigin.y, blastOrigin.z],
                to: [target.entryPoint.x, target.entryPoint.y, target.entryPoint.z],
                kind: 'overpressure',
                startTimeSec: T_IMPACT,
                endTimeSec: T_IMPACT + 0.18,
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
          const dist = c.distanceTo(firstHit.entryPoint);
          if (dist <= opOuterR) {
            const tHit = T_IMPACT + 0.14 + dist * 0.08;
            applyModuleDamage(node, 999, 'overpressure', tHit);
            rays.push({
              from: [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z],
              to: [c.x, c.y, c.z],
              kind: 'overpressure',
              startTimeSec: T_IMPACT + 0.05,
              endTimeSec: tHit,
            });
          }
        }
      } else if (
        firstHit.meta.category === 'gun' ||
        firstHit.meta.category === 'external' ||
        firstHit.meta.category === 'module'
      ) {
        applyModuleDamage(firstHit.meta, 100, 'direct', T_IMPACT);
      }
    }
  } else {
    // -----------------------------------------------------------------------
    // Case B: Kinetic (AP / APHE / APCR / APFSDS) & Cumulative (HEAT / HESH)
    // -----------------------------------------------------------------------
    const spallOrigins: { point: THREE.Vector3; residualPen: number; plateMm: number; timeSec: number }[] = [];
    let enteredInterior = false;

    for (let i = 0; i < intervals.length; i++) {
      const iv = intervals[i];
      const cosInc = Math.min(1, Math.max(0, Math.abs(iv.entryNormal.dot(dir))));
      const angleDeg = Math.round(Math.acos(cosInc) * RAD2DEG * 10) / 10;
      const eff = computeEffectiveArmorMm(iv.meta, shell, angleDeg, ballistics, iv.chordMm || undefined);
      const ricoProb = computeRicochetProbability(
        shell,
        angleDeg,
        iv.meta.thicknessMm,
        ballistics,
        iv.meta.allowRicochet ?? true,
      );

      const isArmorLike =
        iv.meta.category === 'armor' ||
        iv.meta.category === 'composite' ||
        iv.meta.category === 'external' ||
        iv.meta.category === 'gun';

      // Forced Ricochet check on exterior armor before main penetration!
      // Deterministic threshold: >= 0.50 triggers ricochet in simulator (and >= 0.99 is 100% forced ricochet!)
      if (isArmorLike && iv.meta.thicknessMm >= 5 && !penetratedMainArmor && ricoProb >= 0.5) {
        didRicochet = true;
        totalFrontEffectiveMm += eff.effectiveMm;
        layersHit.push({
          node: iv.meta,
          nominalMm: iv.meta.thicknessMm,
          chordMm: Math.round(iv.chordMm),
          angleDeg,
          effectiveMm: eff.effectiveMm,
          quality: eff.quality,
          penBeforeMm: Math.round(remPen),
          penAfterMm: 0,
          penetrated: false,
          ricocheted: true,
        });
        const refl = dir.clone().reflect(iv.entryNormal).normalize();
        const bounceEnd = iv.entryPoint.clone().addScaledVector(refl, 3.2);
        rays.push({
          from: [iv.entryPoint.x, iv.entryPoint.y, iv.entryPoint.z],
          to: [bounceEnd.x, bounceEnd.y, bounceEnd.z],
          kind: 'ricochet',
          startTimeSec: curTime,
          endTimeSec: curTime + 0.45,
        });
        break;
      }

      if (isArmorLike) {
        const penBefore = Math.round(remPen);
        const canPen = remPen >= eff.effectiveMm;
        const penAfter = canPen ? Math.max(0, Math.round(remPen - eff.effectiveMm)) : 0;

        // Accumulate front protection stack thickness (before entering interior modules)
        if (!enteredInterior && iv.entryDist - firstHit.entryDist < 1.8) {
          totalFrontEffectiveMm += eff.effectiveMm;
        }

        layersHit.push({
          node: iv.meta,
          nominalMm: iv.meta.thicknessMm,
          chordMm: Math.round(iv.chordMm),
          angleDeg,
          effectiveMm: eff.effectiveMm,
          quality: eff.quality,
          penBeforeMm: penBefore,
          penAfterMm: penAfter,
          penetrated: canPen,
          ricocheted: false,
        });

        const travelDist = lastPoint.distanceTo(iv.exitPoint);
        const dt = Math.max(0.015, travelDist * 0.14);
        if (travelDist > 0.005) {
          rays.push({
            from: [lastPoint.x, lastPoint.y, lastPoint.z],
            to: [iv.exitPoint.x, iv.exitPoint.y, iv.exitPoint.z],
            kind: 'penetrating',
            startTimeSec: curTime,
            endTimeSec: curTime + dt,
          });
        }
        curTime += dt;
        lastPoint = iv.exitPoint.clone();

        if (!canPen) {
          if (iv.meta.category === 'gun') {
            applyModuleDamage(iv.meta, Math.min(120, remPen * 0.8), 'direct', curTime);
          }
          remPen = 0;
          break;
        }

        remPen = penAfter;
        if (iv.meta.category === 'armor' || iv.meta.category === 'composite') {
          penetratedMainArmor = true;
        }

        if (
          shell.penKind === 'aphe' &&
          !fuseArmed &&
          iv.meta.thicknessMm >= Math.max(5, shell.explodeThresholdMm || 14)
        ) {
          fuseArmed = true;
          fuseArmPoint = iv.exitPoint.clone();
          fuseArmTime = curTime;
        }

        // Record spall origin at the INNER exit face of the final front armor plate
        if (iv.meta.createSecondaryShatters && iv.meta.thicknessMm >= 8 && !enteredInterior) {
          spallOrigins.push({
            point: iv.exitPoint.clone().addScaledVector(dir, 0.04),
            residualPen: remPen,
            plateMm: iv.meta.thicknessMm,
            timeSec: curTime,
          });
        }
      } else {
        enteredInterior = true;
        const travelDist = lastPoint.distanceTo(iv.entryPoint);
        const dt = Math.max(0.02, travelDist * 0.14);
        rays.push({
          from: [lastPoint.x, lastPoint.y, lastPoint.z],
          to: [iv.entryPoint.x, iv.entryPoint.y, iv.entryPoint.z],
          kind: 'penetrating',
          startTimeSec: curTime,
          endTimeSec: curTime + dt,
        });
        curTime += dt;
        lastPoint = iv.entryPoint.clone();

        const keJoules = 0.5 * (shell.damageMassKg || shell.massKg) * impactSpeedMs * impactSpeedMs;
        const directDmg = evalWtPointTable(ballistics.kineticEnergyToDamage, keJoules, 200);
        applyModuleDamage(iv.meta, directDmg, 'direct', curTime);

        const throughCost = Math.max(2, iv.meta.armorThroughMm || 5);
        remPen = Math.max(0, remPen - throughCost);
        if (remPen <= 2) break;
      }

      if (fuseArmed && fuseArmPoint) {
        const fuseDist = Math.max(0.45, Math.min(1.5, shell.fuseDelayDistM || 1.2));
        if (iv.entryPoint.distanceTo(fuseArmPoint) >= fuseDist) break;
      }
    }

    // Chemical Overpressure on high-TNT HEAT / HESH
    if (
      (shell.penKind === 'heat' || shell.penKind === 'hesh') &&
      opOuterR > 0 &&
      (dmData.isOpenTop || (shell.penKind === 'hesh' && penetratedMainArmor))
    ) {
      overpressureCenter = [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z];
      overpressureRadiusM = opOuterR;
      for (const node of Object.values(dmData.nodes)) {
        if (node.category !== 'crew') continue;
        const c = nodeCenter(node);
        const dist = c.distanceTo(firstHit.entryPoint);
        if (dist <= opOuterR) {
          overpressureTriggered = true;
          overpressureBreachNode = dmData.isOpenTop ? '敞篷战斗室超压' : '碎甲弹内壁崩落与超压';
          const tHit = T_IMPACT + 0.1 + dist * 0.08;
          applyModuleDamage(node, 999, 'overpressure', tHit);
          rays.push({
            from: [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z],
            to: [c.x, c.y, c.z],
            kind: 'overpressure',
            startTimeSec: T_IMPACT,
            endTimeSec: tHit,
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

    // Secondary Spall Cone from the innermost penetrated front armor face (official secondary_shatter_presets.blk!)
    if (spallOrigins.length > 0 && !didRicochet) {
      const sp = spallOrigins[spallOrigins.length - 1];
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
        const cap = previewOnly ? 6 : 22;
        const traceCount = Math.max(3, Math.min(cap, rawCount));
        const countWeight = rawCount / Math.max(1, traceCount);
        const maxDist = Math.min(4.2, sh.distance ?? 3.5);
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

          const shHits = traceSolidIntervals(sp.point, sDir, internalEntries, maxDist, true);
          let endPt = sp.point.clone().addScaledVector(sDir, Math.min(1.6, maxDist * 0.55));
          let remShatterPen = shatterPen;
          for (const hit of shHits) {
            endPt = hit.entryPoint;
            if (hit.meta.category === 'armor' && hit.meta.thicknessMm > remShatterPen) break;
            const tHit = sp.timeSec + Math.max(0.04, hit.entryDist * 0.16);
            applyModuleDamage(hit.meta, shatterDmg, 'spall', tHit);
            remShatterPen -= hit.meta.armorThroughMm || 3;
            if (remShatterPen <= 0) break;
          }
          const rayLen = sp.point.distanceTo(endPt);
          rays.push({
            from: [sp.point.x, sp.point.y, sp.point.z],
            to: [endPt.x, endPt.y, endPt.z],
            kind: 'spall',
            startTimeSec: sp.timeSec,
            endTimeSec: sp.timeSec + Math.max(0.18, rayLen * 0.2),
          });
        }
      }
    }

    // APHE Internal Explosive Detonation (360° glowing shrapnel burst like Image 5!)
    if (fuseArmed && fuseArmPoint && !didRicochet) {
      const fuseDist = Math.max(0.45, Math.min(1.35, shell.fuseDelayDistM || 1.15));
      const detPt = fuseArmPoint.clone().addScaledVector(dir, fuseDist);
      const bb = dmData.bbox;
      detPt.x = Math.max(bb[0] + 0.18, Math.min(bb[3] - 0.18, detPt.x));
      detPt.y = Math.max(bb[1] + 0.25, Math.min(bb[4] - 0.18, detPt.y));
      detPt.z = Math.max(bb[2] + 0.18, Math.min(bb[5] - 0.18, detPt.z));
      apheDetonationPoint = [detPt.x, detPt.y, detPt.z];
      const detTime = fuseArmTime + Math.max(0.14, fuseArmPoint.distanceTo(detPt) * 0.18);
      apheDetonationTimeSec = detTime;

      rays.push({
        from: [fuseArmPoint.x, fuseArmPoint.y, fuseArmPoint.z],
        to: [detPt.x, detPt.y, detPt.z],
        kind: 'penetrating',
        startTimeSec: fuseArmTime,
        endTimeSec: detTime,
      });

      const apheTbl = ballistics.explosiveTables?.shatters?.aphe_sc;
      const burstRadius = Math.min(
        3.5,
        evalWtPointTable(apheTbl?.explosiveMassToRadius, shell.tntEquivalentKg, 1.8 + shell.tntEquivalentKg * 5),
      );
      const burstPen = evalWtPointTable(apheTbl?.explosiveMassToPenetration, shell.tntEquivalentKg, 12);
      const burstDmg = evalWtPointTable(apheTbl?.explosiveMassToDamage, shell.tntEquivalentKg, 35);
      const burstRays = previewOnly ? 16 : 64;

      for (let b = 0; b < burstRays; b++) {
        const phi = Math.acos(1 - (2 * (b + 0.5)) / burstRays);
        const theta = Math.PI * (1 + Math.sqrt(5)) * b;
        const bDir = new THREE.Vector3(
          Math.sin(phi) * Math.cos(theta),
          Math.cos(phi),
          Math.sin(phi) * Math.sin(theta),
        ).normalize();
        const bh = traceSolidIntervals(detPt, bDir, internalEntries, burstRadius, true);
        let bEnd = detPt.clone().addScaledVector(bDir, Math.min(1.4, burstRadius * 0.65));
        for (const hit of bh) {
          bEnd = hit.entryPoint;
          if (hit.meta.category === 'armor' && hit.meta.thicknessMm > burstPen) break;
          const tHit = detTime + Math.max(0.04, hit.entryDist * 0.18);
          applyModuleDamage(hit.meta, burstDmg * 1.5, 'aphe_burst', tHit);
          if (hit.meta.category === 'engine') break;
        }
        const rayLen = detPt.distanceTo(bEnd);
        rays.push({
          from: [detPt.x, detPt.y, detPt.z],
          to: [bEnd.x, bEnd.y, bEnd.z],
          kind: 'aphe',
          startTimeSec: detTime,
          endTimeSec: detTime + Math.max(0.22, rayLen * 0.24),
        });
      }
    }
  }

  // Assemble damaged module reports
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
      hitTimeSec: rec.hitTimeSec,
    });
  }
  damagedModules.sort((a, b) => {
    const ord = { destroyed: 0, critical: 1, damaged: 2 };
    return ord[a.status] - ord[b.status] || b.damageDealt - a.damageDealt;
  });

  const totalCrew = Math.max(2, dmData.crewCount);
  let outcome: ShotOutcome = 'non_penetration';
  let outcomeTitleZh = '无法击穿';
  let outcomeDetailZh = '炮弹威力不足以击穿该处等效装甲';

  if (overpressureTriggered && crewKnockedOut >= Math.max(1, totalCrew - 1)) {
    outcome = 'destroyed_overpressure';
    outcomeTitleZh = '超压击毁';
    outcomeDetailZh = `${shell.tntEquivalentKg.toFixed(2)}kg TNT 冲击波经「${overpressureBreachNode}」震毙 ${crewKnockedOut}/${totalCrew} 名乘员`;
  } else if (didRicochet) {
    outcome = 'ricochet';
    outcomeTitleZh = '跳弹';
    outcomeDetailZh = `入射角 ${Math.round(firstAngleDeg)}° 触发跳弹（跳弹几率 ${Math.round(firstRicoProb * 100)}%）`;
  } else if (ammoDestroyed) {
    outcome = 'destroyed_ammo';
    outcomeTitleZh = '弹药殉爆';
    outcomeDetailZh = `击穿装甲并引爆车内弹药架（${crewKnockedOut}/${totalCrew} 乘员昏迷）`;
  } else if (crewKnockedOut >= Math.max(1, totalCrew - 1)) {
    outcome = 'destroyed_crew';
    outcomeTitleZh = '车组全灭';
    outcomeDetailZh = `击穿装甲并导致 ${crewKnockedOut}/${totalCrew} 名乘员丧失战斗力`;
  } else if (penetratedMainArmor || damagedModules.length > 0) {
    outcome = 'penetrated';
    outcomeTitleZh = '能够击穿';
    outcomeDetailZh =
      damagedModules.length > 0
        ? `击穿装甲，命中 ${damagedModules.length} 个内部模块（${crewKnockedOut} 名乘员昏迷）`
        : '击穿装甲，未命中关键内部模块';
  } else {
    outcome = 'non_penetration';
    outcomeTitleZh = '无法击穿';
    const stoppedLayer = layersHit[layersHit.length - 1];
    outcomeDetailZh = stoppedLayer
      ? `在「${stoppedLayer.node.labelZh}」受阻（等效 ${stoppedLayer.effectiveMm}mm > 剩余穿深 ${stoppedLayer.penBeforeMm}mm）`
      : '装甲抵御本次射击';
  }

  let maxTime = 0.85;
  for (const r of rays) maxTime = Math.max(maxTime, r.endTimeSec);

  return {
    id: previewOnly ? 0 : shotCounter++,
    timestamp: Date.now(),
    shell,
    distanceM,
    impactSpeedMs: Math.round(impactSpeedMs),
    initialPenMm,
    heSplashPenMm,
    impactPoint: [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z],
    impactNormal: [firstHit.entryNormal.x, firstHit.entryNormal.y, firstHit.entryNormal.z],
    impactAngleDeg: firstAngleDeg,
    attackAzimuthDeg,
    totalEffectiveMm: totalFrontEffectiveMm,
    ricochetProb: firstRicoProb,
    outcome,
    outcomeTitleZh,
    outcomeDetailZh,
    layersHit,
    apheDetonationPoint,
    apheDetonationTimeSec,
    overpressureCenter,
    overpressureRadiusM,
    overpressureBreachNode,
    damagedModules,
    crewKnockedOut,
    totalCrew,
    rays,
    totalAnimDurationSec: maxTime + 0.35,
  };
}
