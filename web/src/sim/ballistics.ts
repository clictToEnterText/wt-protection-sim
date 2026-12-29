import * as THREE from 'three';
import type {
  AmmoRackSlot,
  BallisticsData,
  CrewVitalityConfig,
  DamageEffectRule,
  DamagedModuleReport,
  DmNodeMeta,
  EraImpactReport,
  FireRiskReport,
  HoverInfo,
  HoverLayerInfo,
  PartDamageEffects,
  ShellData,
  ShotOutcome,
  ShotRayVisual,
  ShotSimulationResult,
  SimulationOptions,
  VehicleAmmoConfigMeta,
  VehicleDmData,
} from '../types';
import {
  type BvhScene,
  type BvhSolidIntervalHit,
  type TlasTree,
  type Vec3,
  traceFirstHitBvh,
  traceSolidIntervalsBvh,
} from './bvh.ts';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Official War Thunder Crew Vitality HP scaling:
 * baseHp (40) scales linearly up to 2.0x with Vitality level (0..5, 0.5 step) and qualification
 * (basic: +0, expert: +60, ace: +100; total max 200).
 * 0 basic = 40 HP | 5 basic = 60 HP | 5 expert = 72 HP | 5 ace = 80 HP.
 */
export function computeCrewMaxHp(baseHp: number, vitality?: CrewVitalityConfig): number {
  const base = Math.max(1, baseHp || 40);
  if (!vitality) return Math.round(base * 10) / 10;
  const lvl = clamp(vitality.level ?? 0, 0, 5);
  const specAdd =
    vitality.qualification === 'ace' ? 100 : vitality.qualification === 'expert' ? 60 : 0;
  const mult = 1.0 + (lvl * 20 + specAdd) / 200;
  return Math.round(base * mult * 10) / 10;
}

/**
 * Compute empty ammo rack node names according to War Thunder sequential rack fill order.
 * When enabled, fills slots sequentially by `slot.capacity` up to `rackRounds`,
 * and marks all remaining slots (plus two-piece `chargeNodeName`) as empty.
 */
export function computeEmptyAmmoNodes(
  ammoConfig: VehicleAmmoConfigMeta | undefined,
  totalLoaded: number,
  enabled: boolean,
): {
  emptyNodes: Set<string>;
  inRacks: number;
  inChamber: number;
  activeRackSlots: number;
  totalRackSlots: number;
} {
  if (!ammoConfig) {
    return {
      emptyNodes: new Set<string>(),
      inRacks: 0,
      inChamber: 0,
      activeRackSlots: 0,
      totalRackSlots: 0,
    };
  }
  const totalRackSlots = ammoConfig.slots.length;
  if (!enabled) {
    const inChamber = ammoConfig.maxAmmo > 0 ? 1 : 0;
    const inRacks = Math.max(0, ammoConfig.maxAmmo - inChamber);
    return {
      emptyNodes: new Set<string>(),
      inRacks,
      inChamber,
      activeRackSlots: totalRackSlots,
      totalRackSlots,
    };
  }

  const clamped = clamp(Math.round(totalLoaded), 0, ammoConfig.maxAmmo);
  const inChamber = clamped > 0 ? 1 : 0;
  const inRacks = Math.max(0, clamped - inChamber);
  const rackRounds = ammoConfig.removeLoadedAmmo ? Math.max(0, clamped - 1) : clamped;

  const emptyNodes = new Set<string>();
  let remaining = rackRounds;
  let activeRackSlots = 0;

  for (const slot of ammoConfig.slots) {
    const cap = Math.max(1, slot.capacity || 1);
    if (remaining > 0) {
      activeRackSlots++;
      remaining = Math.max(0, remaining - cap);
    } else {
      emptyNodes.add(slot.nodeName);
      if (slot.chargeNodeName) {
        emptyNodes.add(slot.chargeNodeName);
      }
    }
  }

  return {
    emptyNodes,
    inRacks,
    inChamber,
    activeRackSlots,
    totalRackSlots,
  };
}

/**
 * Distinguish true 3D volumetric composite/NERA blocks (e.g., 300-800mm NERA arrays)
 * from thin RHA bulkhead plates that happen to carry the `composite` category
 * (e.g., M1A2's 9mm `composite_armor_hull_02_dm` RHA bulkhead behind exterior fuel tanks).
 */
export function isVolumetricComposite(node: DmNodeMeta): boolean {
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

export function isSpallLinerNode(meta: DmNodeMeta): boolean {
  return meta.category === 'spall_liner' || meta.isSpallLiner === true;
}

function isArmorPlate(meta: DmNodeMeta): boolean {
  return (
    meta.category === 'armor' ||
    meta.category === 'composite' ||
    meta.category === 'external' ||
    meta.category === 'spall_liner'
  );
}

function getFragSpeedScale(penKind: ShellData['penKind']): number {
  switch (penKind) {
    case 'heat':
      return 1.6;
    case 'apfsds':
      return 1.25;
    case 'hesh':
      return 0.65;
    case 'aphe':
    case 'kinetic':
    case 'subcaliber':
    default:
      return 0.95;
  }
}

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
export interface EffectiveArmorOptions {
  consumedEraNodes?: Set<string>;
  tandemPrechargeBypass?: boolean;
}

export function computeEffectiveArmorMm(
  node: DmNodeMeta,
  shell: ShellData,
  impactAngleDeg: number,
  ballistics: BallisticsData,
  chordMm?: number,
  options?: EffectiveArmorOptions,
): { losMm: number; effectiveMm: number; quality: number; slopeMult: number; isVolumetric: boolean } {
  const clampedAngle = Math.min(86, Math.max(0, impactAngleDeg));
  const angleFromSurface = Math.max(4, Math.min(90, 90 - clampedAngle));
  const cosInc = Math.max(0.07, Math.cos(clampedAngle * DEG2RAD));

  const isChemical = shell.penKind === 'heat' || shell.penKind === 'hesh';
  const isExplosion = shell.penKind === 'he';

  // Select armor material equivalent multiplier by shell damage type!
  // RHA = 1.00, Modern RHA = 1.01, CHA = 0.94, Structural Steel = 0.45, Aluminum 5083 = 0.32, Composite = specific KE/CE!
  let quality = node.genericArmorQuality;
  if (isChemical) {
    quality = node.cumulativeArmorQuality;
  } else if (isExplosion) {
    quality = node.explosionArmorQuality;
  }

  const effCapMm = isChemical
    ? (node.cumulativeEffectiveThicknessMax ?? node.effectiveMaxMm)
    : isExplosion
      ? node.effectiveMaxMm
      : (node.genericEffectiveThicknessMax ?? node.effectiveMaxMm);

  // Lookup official WT slopeEffect multiplier for homogeneous metal plates & ERA
  const effCaliberMm =
    shell.penKind === 'apfsds' || shell.penKind === 'subcaliber'
      ? shell.damageCaliberMm || shell.caliberMm * 0.25
      : shell.caliberMm;

  const computeSlopeMult = (normalPlateMm: number): number => {
    if (isExplosion) return 1.0;
    const calToArmor = effCaliberMm / Math.max(1, normalPlateMm);
    const presetKey = shell.slopeEffectPreset || (shell.penKind === 'heat' ? 'cos_slope_table' : 'ap');
    const presetObj = ballistics.slopeEffectPresets?.[presetKey];
    const looked = lookupCaliberAnglePreset(presetObj, calToArmor, angleFromSurface, 'slopeEffect');
    if (looked !== null) {
      return Math.max(1.0, Math.min(20.0, looked.value));
    }
    return 1.0 / cosInc;
  };

  // Special Case: Explosive Reactive Armor (ERA, e.g. Relict)
  if (node.isEra) {
    const rawLos = node.thicknessMm / cosInc;
    const slopeMult = computeSlopeMult(node.thicknessMm);

    // 1. Consumed ERA block: explosive charge spent -> reverts to thin steel backing
    if (options?.consumedEraNodes?.has(node.name)) {
      const backingQ = 0.45;
      const effMm = node.thicknessMm * backingQ * slopeMult;
      return {
        losMm: Math.round(rawLos),
        effectiveMm: Math.round(effMm),
        quality: backingQ,
        slopeMult: Number(slopeMult.toFixed(2)),
        isVolumetric: false,
      };
    }

    // 2. Tandem CE precharge consumes intact ERA block; main warhead faces precharge residual quality
    if (shell.isTandem === true && options?.tandemPrechargeBypass === true) {
      const preQ = node.tandemPrechargeArmorQuality ?? 2.0;
      const effMm = node.thicknessMm * preQ;
      return {
        losMm: Math.round(rawLos),
        effectiveMm: Math.round(effMm),
        quality: preQ,
        slopeMult: Number(slopeMult.toFixed(2)),
        isVolumetric: false,
      };
    }

    // 3. Single-stage CE (HEAT / HESH) — strictly follow WT .blk formula:
    //    thicknessMm * slopeEffect * cumulativeArmorQuality, capped by cumulativeEffectiveThicknessMax
    if (isChemical) {
      let effMm = node.thicknessMm * slopeMult * quality;
      if (effCapMm && effCapMm > 0) {
        effMm = Math.min(effMm, effCapMm);
      }
      return {
        losMm: Math.round(rawLos),
        effectiveMm: Math.round(effMm),
        quality,
        slopeMult: Number(slopeMult.toFixed(2)),
        isVolumetric: false,
      };
    }

    // 4. High Explosive splash
    if (isExplosion) {
      let effMm = node.thicknessMm * quality;
      if (effCapMm && effCapMm > 0) {
        effMm = Math.min(effMm, effCapMm);
      }
      return {
        losMm: Math.round(rawLos),
        effectiveMm: Math.round(effMm),
        quality,
        slopeMult: 1.0,
        isVolumetric: false,
      };
    }

    // 5. Kinetic (APFSDS / APHE / APCR / Kinetic) — strictly follow WT .blk formula:
    //    thicknessMm * slopeEffect * genericArmorQuality, capped ONLY by genericEffectiveThicknessMax
    //    (kineticProtectionEquivalent in tankmodels/*.blk is a static tooltip reference with 0 refs in damage_model/)
    let effMm = node.thicknessMm * slopeMult * quality;
    if (effCapMm && effCapMm > 0) {
      effMm = Math.min(effMm, effCapMm);
    }
    return {
      losMm: Math.round(rawLos),
      effectiveMm: Math.round(effMm),
      quality,
      slopeMult: Number(slopeMult.toFixed(2)),
      isVolumetric: false,
    };
  }

  // Case 1: True 3D Volumetric Composite / NERA solid block
  // (Thin RHA plates like M1A2 9mm `composite_armor_hull_02_dm` fall through to Case 2/3 plate physics!)
  if (isVolumetricComposite(node)) {
    const hasChord = chordMm !== undefined && chordMm > 8;
    const geomLosMm = hasChord ? chordMm : node.thicknessMm / cosInc;
    // Composite arrays already encode directional thickness via their 3D mesh chord length
    let effMm = geomLosMm * quality;
    if (effCapMm && effCapMm > 0) {
      effMm = Math.min(effMm, effCapMm);
    }
    return {
      losMm: Math.round(geomLosMm),
      effectiveMm: Math.round(effMm),
      quality,
      slopeMult: Number((1 / cosInc).toFixed(2)),
      isVolumetric: hasChord,
    };
  }

  const hasVolChord = node.variableThickness && chordMm !== undefined && chordMm > 4 && chordMm < 1200;
  const normalPlateMm = hasVolChord ? Math.max(node.thicknessMm * 0.5, chordMm * cosInc) : node.thicknessMm;
  const slopeMult = computeSlopeMult(normalPlateMm);

  if (hasVolChord) {
    // Chord already includes geometric 1/cos(angle); scale by WT slope ratio (slopeMult * cosInc)
    const slopeOverLos = isExplosion ? cosInc : Math.max(0.88, Math.min(2.2, slopeMult * cosInc));
    let effMm = chordMm * slopeOverLos * quality;
    if (effCapMm && effCapMm > 0) {
      effMm = Math.min(effMm, effCapMm);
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
  if (effCapMm && effCapMm > 0) {
    effMm = Math.min(effMm, effCapMm);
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
  if (category === 'spall_liner') return 0xf5f5dc;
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
    case 'spall_liner':
      return 0xf5f5dc;
    default:
      return 0x64748b;
  }
}

export interface RaycastMeshEntry {
  mesh: THREE.Mesh;
  meta: DmNodeMeta;
}

export type CollisionMeshEntry = RaycastMeshEntry;

export type ProtectionMapCellResult = 'green' | 'yellow' | 'none';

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
    const isSolidVolume = isVolumetricComposite(meta) || meta.variableThickness;
    let idx = 0;
    while (idx < list.length) {
      const hIn = list[idx];
      let hOut = hIn;
      let chordMm = 0;

      if (idx + 1 < list.length) {
        const nextDistMm = (list[idx + 1].distance - hIn.distance) * 1000;
        // For solid volumetric blocks (NERA composite or variableThickness), pair entry+exit up to 1.4m;
        // For thin armor plates / bulkheads (including 9mm composite_armor_hull_02_dm), only pair thin shells (<= 160-280mm)
        // so opposite hull/fuel-box walls don't get falsely paired into a 1.2m solid block!
        const maxPairMm = isSolidVolume
          ? 1400
          : isArmorPlate(meta)
            ? meta.thicknessMm <= 20
              ? 120
              : 280
            : 1200;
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
 * Compute secondary shatter / APHE fragment blocking thickness (mm) of an armor plate or bulkhead,
 * bounded by official `maxShatterEffectiveMult` (3.0) and `secondaryShatterArmorQuality`.
 */
function computeShatterPlateEff(
  iv: SolidIntervalHit,
  rayDir: THREE.Vector3,
  maxShatterEffMult: number,
): number {
  const cosInc = clamp(Math.abs(iv.entryNormal.dot(rayDir)), 0.08, 1.0);
  const losMult = Math.min(maxShatterEffMult, 1.0 / cosInc);
  const q = iv.meta.secondaryShatterArmorQuality ?? iv.meta.genericArmorQuality ?? 1.0;

  let eff: number;
  if (isVolumetricComposite(iv.meta) && iv.chordMm > 8) {
    eff = iv.chordMm * q;
  } else {
    eff = iv.meta.thicknessMm * losMult * q;
  }

  if (iv.meta.secondaryShatterEffectiveThicknessMax && iv.meta.secondaryShatterEffectiveThicknessMax > 0) {
    eff = Math.min(eff, iv.meta.secondaryShatterEffectiveThicknessMax);
  }
  if (iv.meta.effectiveMaxMm && iv.meta.effectiveMaxMm > 0) {
    eff = Math.min(eff, iv.meta.effectiveMaxMm * q);
  }
  return Math.max(0.5, eff);
}

/**
 * Real-time Hover Protection Analysis under cursor — runs lightweight ballistic preview
 * so Hover displays EXACT equivalent thickness, ricochet %, and 预期伤害 module list!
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
  options?: SimulationOptions,
): HoverInfo | null {
  const shotPreview = simulateShot(
    rayOrigin,
    rayDir,
    entries,
    dmData,
    shell,
    distanceM,
    ballistics,
    true,
    options,
  );
  if (!shotPreview) return null;

  const layers: HoverLayerInfo[] = shotPreview.layersHit.map((l) => ({
    node: l.node,
    nominalMm: l.nominalMm,
    chordMm: l.chordMm,
    isVolumetric: isVolumetricComposite(l.node) || l.node.variableThickness,
    impactAngleDeg: l.angleDeg,
    losThicknessMm: Math.round(
      l.chordMm > 0 ? l.chordMm : l.nominalMm / Math.max(0.08, Math.cos(l.angleDeg * DEG2RAD)),
    ),
    effectiveMm: l.effectiveMm,
    quality: l.quality,
    ricochetProb: l.ricocheted ? shotPreview.ricochetProb : 0,
  }));

  const primaryNode = shotPreview.layersHit[0]?.node ?? Object.values(dmData.nodes)[0];
  let prediction: HoverInfo['prediction'] = 'non_pen';
  let predictionText = '无法击穿';

  if (shotPreview.outcome === 'destroyed_overpressure') {
    // 与《战争雷霆》游戏内防护分析悬停卡片保持一致：可击穿并触发超压时顶部统一显示绿色“能够击穿”
    prediction = 'penetrate';
    predictionText = '能够击穿';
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

  // Deduplicated unique Chinese labels for "预期伤害"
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

export interface SolidIntervalHitLike {
  entryPoint: Vec3;
  exitPoint: Vec3;
  entryNormal: Vec3;
  entryDist: number;
  exitDist: number;
  chordMm: number;
  meta: DmNodeMeta;
}

export interface ArmorStackLayerResult {
  intervalIndex: number;
  meta: DmNodeMeta;
  angleDeg: number;
  effectiveMm: number;
  quality: number;
  ricochetProb: number;
  eraConsumedBefore: boolean;
  eraTandemBypass: boolean;
}

export interface ArmorStackEvalResult {
  totalEffectiveMm: number;
  primaryRicochetProb: number;
  hitAnyValid: boolean;
  layers: ArmorStackLayerResult[];
}

/**
 * Shared front-armor equivalent thickness & ricochet accumulator used identically by
 * Protection Map (main thread + BVH Worker), Hover preview, and single-shot simulation.
 */
export function evaluateArmorStackEquivalent(
  intervals: readonly SolidIntervalHitLike[],
  rayDir: Vec3,
  shell: ShellData,
  ballistics: BallisticsData,
  options?: SimulationOptions,
): ArmorStackEvalResult {
  const dLen = Math.hypot(rayDir.x, rayDir.y, rayDir.z) || 1;
  const dx = rayDir.x / dLen;
  const dy = rayDir.y / dLen;
  const dz = rayDir.z / dLen;

  let totalEffectiveMm = 0;
  let primaryRicochetProb = 0;
  let hitAnyValid = false;
  let firstValidEntryDist: number | null = null;
  let tandemPrechargeUsed = false;
  const layers: ArmorStackLayerResult[] = [];

  for (let i = 0; i < intervals.length; i++) {
    const iv = intervals[i];
    if (iv.meta.category === 'helper') continue;
    if (firstValidEntryDist === null) {
      firstValidEntryDist = iv.entryDist;
    }
    hitAnyValid = true;

    const isArmorLike = isArmorPlate(iv.meta) || iv.meta.category === 'gun';
    if (!isArmorLike) {
      // Entered interior module compartment — stop accumulating outer protection stack
      break;
    }
    if (iv.entryDist - firstValidEntryDist >= 1.8) {
      // Opposite hull/turret wall across hollow interior — do not add to frontal protection stack
      break;
    }

    const cosInc = clamp(
      Math.abs(iv.entryNormal.x * dx + iv.entryNormal.y * dy + iv.entryNormal.z * dz),
      0,
      1,
    );
    const angleDeg = Math.round(Math.acos(cosInc) * RAD2DEG * 10) / 10;

    const isEra = Boolean(iv.meta.isEra);
    const eraConsumedBefore = isEra && Boolean(options?.consumedEraNodes?.has(iv.meta.name));
    const eraTandemBypass =
      isEra && Boolean(shell.isTandem && !eraConsumedBefore && !tandemPrechargeUsed);
    if (eraTandemBypass) {
      tandemPrechargeUsed = true;
    }

    const eff = computeEffectiveArmorMm(
      iv.meta,
      shell,
      angleDeg,
      ballistics,
      iv.chordMm || undefined,
      {
        consumedEraNodes: options?.consumedEraNodes,
        tandemPrechargeBypass: eraTandemBypass,
      },
    );
    totalEffectiveMm += eff.effectiveMm;

    let ricoProb = 0;
    if (iv.meta.thicknessMm >= 5) {
      ricoProb = computeRicochetProbability(
        shell,
        angleDeg,
        iv.meta.thicknessMm,
        ballistics,
        iv.meta.allowRicochet ?? true,
      );
      if (ricoProb > primaryRicochetProb) {
        primaryRicochetProb = ricoProb;
      }
    }

    layers.push({
      intervalIndex: i,
      meta: iv.meta,
      angleDeg,
      effectiveMm: eff.effectiveMm,
      quality: eff.quality,
      ricochetProb: ricoProb,
      eraConsumedBefore,
      eraTandemBypass,
    });
  }

  return {
    totalEffectiveMm,
    primaryRicochetProb,
    hitAnyValid,
    layers,
  };
}

function evaluateProtectionMapFromIntervals(
  intervals: readonly SolidIntervalHitLike[],
  dir: Vec3,
  dmData: VehicleDmData,
  shell: ShellData,
  ballistics: BallisticsData,
  options: SimulationOptions | undefined,
  basePen: { penMm: number; heSplashPenMm: number },
  probeVertical: (origin: Vec3, probeDir: Vec3, maxDist: number) => SolidIntervalHitLike[],
): ProtectionMapCellResult {
  if (intervals.length === 0) return 'none';

  const { penMm: penAtDist, heSplashPenMm } = basePen;
  const firstHit = intervals[0];

  const DISPERSION = 0.05;
  const MIN_RICOCHET = 0.10;
  const MAX_RICOCHET = 0.60;

  // HE shell branch (overpressure & splash penetration)
  if (shell.penKind === 'he') {
    const heSplashPen = heSplashPenMm > 0 ? heSplashPenMm : computeHeSplashPenMm(shell, ballistics);
    if (dmData.isOpenTop && (shell.hasPressureDamage === true || shell.tntEquivalentKg >= 0.15)) {
      return 'green';
    }
    const dLen = Math.hypot(dir.x, dir.y, dir.z) || 1;
    const cos0 = clamp(
      Math.abs(
        (firstHit.entryNormal.x * dir.x +
          firstHit.entryNormal.y * dir.y +
          firstHit.entryNormal.z * dir.z) /
          dLen,
      ),
      0,
      1,
    );
    const angle0 = Math.round(Math.acos(cos0) * RAD2DEG * 10) / 10;
    const isFirstArmorLike = isArmorPlate(firstHit.meta) || firstHit.meta.category === 'gun';
    const firstEraConsumed =
      Boolean(firstHit.meta.isEra) && Boolean(options?.consumedEraNodes?.has(firstHit.meta.name));
    void firstEraConsumed;
    const firstArmorEff = isFirstArmorLike
      ? computeEffectiveArmorMm(
          firstHit.meta,
          shell,
          angle0,
          ballistics,
          firstHit.chordMm || undefined,
          { consumedEraNodes: options?.consumedEraNodes },
        ).effectiveMm
      : 0;

    if (heSplashPen * (1 - DISPERSION) >= firstArmorEff) return 'green';

    // Lightweight vertical splash overpressure check toward nearby roof / belly plates (e.g. turret face -> hull roof)
    if (
      (shell.hasPressureDamage === true || shell.tntEquivalentKg >= 0.15) &&
      heSplashPen >= 10 &&
      dmData.minRoofMm <= heSplashPen * 0.9
    ) {
      const splashOuterR = evalWtPointTable(
        ballistics.explosiveTables?.splash?.explosiveMassToOuterRadius,
        shell.tntEquivalentKg,
        1.8,
      );
      const probeLen = Math.min(1.6, Math.max(0.65, splashOuterR * 0.65));
      const blastOrigin: Vec3 = {
        x: firstHit.entryPoint.x + firstHit.entryNormal.x * 0.08,
        y: firstHit.entryPoint.y + firstHit.entryNormal.y * 0.08,
        z: firstHit.entryPoint.z + firstHit.entryNormal.z * 0.08,
      };
      const downHits = probeVertical(blastOrigin, { x: 0, y: -1, z: 0 }, probeLen);
      if (downHits.length > 0) {
        const target = downHits[0];
        if (target.meta.category === 'armor') {
          const attenPen =
            heSplashPen * Math.max(0.3, 1 - target.entryDist / Math.max(1.2, splashOuterR * 1.4));
          const targetEff = target.meta.thicknessMm * (target.meta.explosionArmorQuality || 1.0);
          if (targetEff <= attenPen * 0.9) return 'green';
        }
      }
      // Also probe upward if impacting near lower hull / belly
      const midY = (dmData.bbox[1] + dmData.bbox[4]) * 0.5;
      if (firstHit.entryPoint.y < midY) {
        const upHits = probeVertical(blastOrigin, { x: 0, y: 1, z: 0 }, probeLen);
        if (upHits.length > 0) {
          const target = upHits[0];
          if (target.meta.category === 'armor') {
            const attenPen =
              heSplashPen * Math.max(0.3, 1 - target.entryDist / Math.max(1.2, splashOuterR * 1.4));
            const targetEff = target.meta.thicknessMm * (target.meta.explosionArmorQuality || 1.0);
            if (targetEff <= attenPen * 0.9) return 'green';
          }
        }
      }
    }

    if (heSplashPen * (1 + DISPERSION) >= firstArmorEff) return 'yellow';
    return 'none';
  }

  // Kinetic / APFSDS / APHE / HEAT / HESH branch
  const stack = evaluateArmorStackEquivalent(intervals, dir, shell, ballistics, options);
  if (!stack.hitAnyValid) return 'none';

  const lowerPen = penAtDist * (1 - DISPERSION);
  const upperPen = penAtDist * (1 + DISPERSION);

  if (stack.primaryRicochetProb >= MAX_RICOCHET) return 'none';
  if (lowerPen >= stack.totalEffectiveMm && stack.primaryRicochetProb < MIN_RICOCHET) return 'green';
  if (upperPen >= stack.totalEffectiveMm && stack.primaryRicochetProb < MAX_RICOCHET) return 'yellow';
  return 'none';
}

/**
 * High-speed War Thunder Protection Map evaluator (following config/protectionmap.blk & damagemodel.blk).
 * Performs a single solid-interval raycast with zero fragment simulation so 96x96 ~ 128x128 grids
 * complete in hundreds of milliseconds.
 */
export function evaluateProtectionMapPoint(
  rayOrigin: THREE.Vector3,
  rayDir: THREE.Vector3,
  entries: CollisionMeshEntry[],
  dmData: VehicleDmData,
  shell: ShellData,
  distanceM: number,
  ballistics: BallisticsData,
  options?: SimulationOptions,
): ProtectionMapCellResult {
  const dir = rayDir.clone().normalize();
  const emptyAmmoNodes = options?.emptyAmmoNodes;
  const activeEntries =
    emptyAmmoNodes && emptyAmmoNodes.size > 0
      ? entries.filter((e) => !emptyAmmoNodes.has(e.meta.name))
      : entries;

  const intervals = traceSolidIntervals(rayOrigin, dir, activeEntries, 35, true);
  if (intervals.length === 0) return 'none';

  const basePen = computeBasePenetrationMm(shell, distanceM, ballistics);
  return evaluateProtectionMapFromIntervals(
    intervals,
    dir,
    dmData,
    shell,
    ballistics,
    options,
    basePen,
    (origin, probeDir, maxDist) =>
      traceSolidIntervals(
        new THREE.Vector3(origin.x, origin.y, origin.z),
        new THREE.Vector3(probeDir.x, probeDir.y, probeDir.z),
        activeEntries,
        maxDist,
        true,
      ),
  );
}

/**
 * BVH-accelerated Protection Map point evaluator for Web Worker and Node tests.
 * Shares 100% identical armor-stack & HE splash logic with `evaluateProtectionMapPoint`.
 */
export function evaluateProtectionMapPointBvh(
  rayOrigin: Vec3,
  rayDir: Vec3,
  bvhSceneOrTlas: BvhScene | TlasTree,
  dmData: VehicleDmData,
  shell: ShellData,
  distanceM: number,
  ballistics: BallisticsData,
  options?: SimulationOptions,
  activeMask?: Uint8Array | null,
  precomputedBasePen?: { penMm: number; heSplashPenMm: number },
  pretracedIntervals?: BvhSolidIntervalHit[],
): ProtectionMapCellResult {
  const dLen = Math.hypot(rayDir.x, rayDir.y, rayDir.z) || 1;
  const dir: Vec3 = { x: rayDir.x / dLen, y: rayDir.y / dLen, z: rayDir.z / dLen };
  const emptyAmmoNodes = options?.emptyAmmoNodes;

  const filterEmpty = (hits: BvhSolidIntervalHit[]): BvhSolidIntervalHit[] => {
    if (!emptyAmmoNodes || emptyAmmoNodes.size === 0 || activeMask) return hits;
    return hits.filter((h) => !emptyAmmoNodes.has(h.meta.name));
  };

  const intervals =
    pretracedIntervals ??
    filterEmpty(traceSolidIntervalsBvh(rayOrigin, dir, bvhSceneOrTlas, 35, true, activeMask));
  if (intervals.length === 0) return 'none';

  const basePen = precomputedBasePen ?? computeBasePenetrationMm(shell, distanceM, ballistics);
  return evaluateProtectionMapFromIntervals(
    intervals,
    dir,
    dmData,
    shell,
    ballistics,
    options,
    basePen,
    (origin, probeDir, maxDist) =>
      filterEmpty(traceSolidIntervalsBvh(origin, probeDir, bvhSceneOrTlas, maxDist, true, activeMask)),
  );
}

export { traceFirstHitBvh, traceSolidIntervalsBvh };

function isFlammableModule(meta: DmNodeMeta): boolean {
  if (
    meta.category === 'ammo' ||
    meta.category === 'crew' ||
    meta.category === 'armor' ||
    meta.category === 'composite' ||
    meta.category === 'spall_liner' ||
    meta.category === 'external' ||
    meta.category === 'helper'
  ) {
    return false;
  }
  if (meta.category === 'fuel' || meta.category === 'engine') return true;
  if (meta.fireParamsPreset) return true;
  const n = meta.name;
  return (
    n.includes('transmission') ||
    n.includes('drive_turret') ||
    n.includes('turret_hydraulics') ||
    n.includes('radiator') ||
    n.includes('auxiliary_power_unit') ||
    n.includes('power_system')
  );
}

function findDamageEffectsForPart(
  nodeName: string,
  meta: DmNodeMeta,
  dmData: VehicleDmData,
  ballistics: BallisticsData,
): PartDamageEffects | undefined {
  if (dmData.damageEffects) {
    for (const entry of dmData.damageEffects) {
      if (entry.partNames.includes(nodeName)) {
        return entry;
      }
    }
  }
  if (meta.category === 'fuel') {
    return ballistics.defaultFuelDamageEffects;
  }
  return undefined;
}

function selectOnHitRulesForDamageType(
  rules: DamageEffectRule[] | undefined,
  damageType: string,
): DamageEffectRule[] {
  if (!rules || rules.length === 0) return [];
  const exact = rules.filter(
    (r) =>
      r.notDamageType !== damageType &&
      Array.isArray(r.damageType) &&
      r.damageType.includes(damageType),
  );
  if (exact.length > 0) return exact;
  if (damageType === 'secondaryShatter') {
    const genericFallback = rules.filter(
      (r) =>
        r.notDamageType !== 'secondaryShatter' &&
        Array.isArray(r.damageType) &&
        r.damageType.includes('generic'),
    );
    if (genericFallback.length > 0) return genericFallback;
  }
  return rules.filter(
    (r) =>
      r.notDamageType !== damageType &&
      (!Array.isArray(r.damageType) || r.damageType.length === 0),
  );
}

function selectOnKillRule(
  rules: DamageEffectRule[] | undefined,
  damageType: string,
): DamageEffectRule | undefined {
  if (!rules || rules.length === 0) return undefined;
  const exact = rules.find(
    (r) =>
      r.notDamageType !== 'overheat' &&
      r.notDamageType !== damageType &&
      Array.isArray(r.damageType) &&
      r.damageType.includes(damageType),
  );
  if (exact) return exact;
  if (damageType === 'secondaryShatter') {
    const gen = rules.find(
      (r) =>
        r.notDamageType !== 'overheat' &&
        r.notDamageType !== 'secondaryShatter' &&
        Array.isArray(r.damageType) &&
        r.damageType.includes('generic'),
    );
    if (gen) return gen;
  }
  return rules.find(
    (r) =>
      r.notDamageType !== 'overheat' &&
      r.notDamageType !== damageType &&
      (!Array.isArray(r.damageType) || r.damageType.length === 0),
  );
}

let shotCounter = 1;

/**
 * Full 1:1 War Thunder Ballistic, Multi-Layer Spall, Internal Shatter Absorption,
 * Crew Vitality, Dynamic Ammo Racks, Forced Ricochet, APHE Overpressure & Hit-Cam Timeline Engine.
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
  options?: SimulationOptions,
): ShotSimulationResult | null {
  const dir = rayDir.clone().normalize();
  const emptyAmmoNodes = options?.emptyAmmoNodes;
  const activeEntries =
    emptyAmmoNodes && emptyAmmoNodes.size > 0
      ? entries.filter((e) => !emptyAmmoNodes.has(e.meta.name))
      : entries;

  const intervals = traceSolidIntervals(rayOrigin, dir, activeEntries, 40, true);
  if (intervals.length === 0) return null;

  const { penMm: initialPenMm, speedMs: impactSpeedMs, heSplashPenMm } = computeBasePenetrationMm(
    shell,
    distanceM,
    ballistics,
  );
  const firstHit = intervals[0];
  const attackAzimuthDeg = computeAttackAzimuthDeg(dir);
  const rays: ShotRayVisual[] = [];

  // Crew max HP from official vitality formula
  const sampleCrewNode = Object.values(dmData.nodes).find((n) => n.category === 'crew');
  const crewMaxHp = computeCrewMaxHp(sampleCrewNode?.hp ?? 40, options?.crewVitality);

  // Closed compartment parts set for official APHE overpressure check
  const closedCompartmentSet = new Set<string>(dmData.closedCompartmentParts ?? []);
  const isClosedCompartmentPart = (meta: DmNodeMeta): boolean => {
    if (closedCompartmentSet.size > 0) {
      return closedCompartmentSet.has(meta.name);
    }
    return (
      meta.category === 'crew' ||
      meta.name.includes('driver_controls') ||
      meta.name.includes('drive_turret') ||
      meta.name.includes('radio')
    );
  };

  // Unified slow-motion Hit-Cam timeline constants (default 1.0x => ~2.4..3.6s total)
  const T_IMPACT = 0.58;
  const startPt = firstHit.entryPoint.clone().addScaledVector(dir, -3.4);
  rays.push({
    from: [startPt.x, startPt.y, startPt.z],
    to: [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z],
    kind: 'incoming',
    startTimeSec: 0,
    endTimeSec: T_IMPACT,
    lengthScaleStart: 1.0,
    lengthScaleEnd: 1.0,
    speedRatio: 1.0,
  });

  const computeRodLengthScale = (penMm: number): number => {
    if (shell.penKind !== 'apfsds') return 1.0;
    return clamp(0.18 + 0.82 * (Math.max(0, penMm) / Math.max(1, initialPenMm)), 0.18, 1.0);
  };
  const computeSpeedRatio = (penMm: number): number => {
    return clamp(Math.sqrt(clamp(Math.max(0, penMm) / Math.max(1, initialPenMm), 0.05, 1.0)), 0.22, 1.0);
  };

  const hpState = new Map<
    string,
    { meta: DmNodeMeta; hp: number; maxHp: number; cause: DamagedModuleReport['cause']; hitTimeSec: number }
  >();

  const getOrInitRec = (meta: DmNodeMeta, cause: DamagedModuleReport['cause'], hitTimeSec: number) => {
    let rec = hpState.get(meta.name);
    if (!rec) {
      const maxHp =
        meta.category === 'crew'
          ? computeCrewMaxHp(meta.hp, options?.crewVitality)
          : Math.max(1, meta.hp || 100);
      rec = { meta, hp: maxHp, maxHp, cause, hitTimeSec };
      hpState.set(meta.name, rec);
    }
    return rec;
  };

  /**
   * Apply already-multiplied final damage to an internal module.
   * Returns actual damage applied (for closedCompartment >= 1.0 threshold checks).
   */
  const applyModuleDamage = (
    meta: DmNodeMeta,
    finalDmg: number,
    cause: DamagedModuleReport['cause'],
    hitTimeSec: number,
  ): number => {
    if (finalDmg <= 0) return 0;
    if (emptyAmmoNodes?.has(meta.name)) return 0;
    const isInternal =
      meta.category === 'crew' ||
      meta.category === 'ammo' ||
      meta.category === 'fuel' ||
      meta.category === 'engine' ||
      meta.category === 'module' ||
      meta.category === 'gun';
    if (!isInternal) return 0;
    const rec = getOrInitRec(meta, cause, hitTimeSec);
    rec.hitTimeSec = Math.min(rec.hitTimeSec, hitTimeSec);
    const prevHp = rec.hp;
    rec.hp = Math.max(0, rec.hp - finalDmg);
    if (cause === 'overpressure' || cause === 'aphe_burst' || cause === 'fuel_explosion') {
      rec.cause = cause;
    } else if (cause === 'direct' && rec.cause === 'spall') {
      rec.cause = 'direct';
    }
    return Math.max(finalDmg > 0 ? Math.min(finalDmg, Math.max(prevHp, 1)) : 0, prevHp - rec.hp);
  };

  const entryByName = new Map<string, RaycastMeshEntry>();
  for (const e of activeEntries) {
    entryByName.set(e.meta.name, e);
  }

  const getEntryWorldCenter = (m: DmNodeMeta): THREE.Vector3 => {
    const c = new THREE.Vector3(
      (m.bbox[0] + m.bbox[3]) * 0.5,
      (m.bbox[1] + m.bbox[4]) * 0.5,
      (m.bbox[2] + m.bbox[5]) * 0.5,
    );
    const entry = entryByName.get(m.name);
    if (entry?.mesh?.matrixWorld) {
      c.applyMatrix4(entry.mesh.matrixWorld);
    }
    return c;
  };

  const liveBbox: [number, number, number, number, number, number] = [
    dmData.bbox[0],
    dmData.bbox[1],
    dmData.bbox[2],
    dmData.bbox[3],
    dmData.bbox[4],
    dmData.bbox[5],
  ];
  if (activeEntries.length > 0) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const corner = new THREE.Vector3();
    for (const e of activeEntries) {
      if (e.meta.category === 'helper') continue;
      const b = e.meta.bbox;
      const mw = e.mesh.matrixWorld;
      const cx = (b[0] + b[3]) * 0.5;
      const cy = (b[1] + b[4]) * 0.5;
      const cz = (b[2] + b[5]) * 0.5;
      const ex = (b[3] - b[0]) * 0.5;
      const ey = (b[4] - b[1]) * 0.5;
      const ez = (b[5] - b[2]) * 0.5;
      corner.set(cx, cy, cz).applyMatrix4(mw);
      const els = mw.elements;
      const rx = Math.abs(els[0]) * ex + Math.abs(els[4]) * ey + Math.abs(els[8]) * ez;
      const ry = Math.abs(els[1]) * ex + Math.abs(els[5]) * ey + Math.abs(els[9]) * ez;
      const rz = Math.abs(els[2]) * ex + Math.abs(els[6]) * ey + Math.abs(els[10]) * ez;
      if (corner.x - rx < minX) minX = corner.x - rx;
      if (corner.y - ry < minY) minY = corner.y - ry;
      if (corner.z - rz < minZ) minZ = corner.z - rz;
      if (corner.x + rx > maxX) maxX = corner.x + rx;
      if (corner.y + ry > maxY) maxY = corner.y + ry;
      if (corner.z + rz > maxZ) maxZ = corner.z + rz;
    }
    if (Number.isFinite(minX)) {
      liveBbox[0] = minX;
      liveBbox[1] = minY;
      liveBbox[2] = minZ;
      liveBbox[3] = maxX;
      liveBbox[4] = maxY;
      liveBbox[5] = maxZ;
    }
  }

  interface PartFireAccum {
    meta: DmNodeMeta;
    worldCenter: THREE.Vector3;
    hitTimeSec: number;
    totalDamage: number;
    survivalFire: number;
    survivalExpl: number;
    highestSingleTierMin: number;
    hadDirectHit: boolean;
    dominantDamageType: string;
    cumulFireMult: number;
    cumulExplMult: number;
  }

  const fireAccumMap = new Map<string, PartFireAccum>();
  const selfSealMinFuelDmg = ballistics.fuelExplosionParams?.selfSealingTreshold?.[0] ?? 5.0;

  const mapCauseToDamageType = (cause: DamagedModuleReport['cause']): string => {
    if (cause === 'spall' || cause === 'aphe_burst') return 'secondaryShatter';
    if (cause === 'overpressure') return 'explosion';
    if (shell.penKind === 'apfsds' || shell.penKind === 'subcaliber') return 'genericLongRod';
    if (shell.penKind === 'heat' || shell.penKind === 'hesh') return 'cumulative';
    if (shell.penKind === 'he') return 'explosion';
    return 'generic';
  };

  const recordFlammableHit = (
    meta: DmNodeMeta,
    rawDmg: number,
    cause: DamagedModuleReport['cause'],
    hitTimeSec: number,
    multFire: number,
    multExpl: number,
  ) => {
    if (rawDmg <= 0 || !isFlammableModule(meta)) return;
    if (emptyAmmoNodes?.has(meta.name)) return;

    const damageType = mapCauseToDamageType(cause);
    let accum = fireAccumMap.get(meta.name);
    if (!accum) {
      accum = {
        meta,
        worldCenter: getEntryWorldCenter(meta),
        hitTimeSec,
        totalDamage: 0,
        survivalFire: 1.0,
        survivalExpl: 1.0,
        highestSingleTierMin: -1,
        hadDirectHit: false,
        dominantDamageType: damageType,
        cumulFireMult: multFire,
        cumulExplMult: multExpl,
      };
      fireAccumMap.set(meta.name, accum);
    }

    accum.totalDamage += rawDmg;
    accum.hitTimeSec = Math.min(accum.hitTimeSec, hitTimeSec);
    if (cause === 'direct') {
      accum.hadDirectHit = true;
      accum.dominantDamageType = damageType;
      accum.cumulFireMult = multFire;
      accum.cumulExplMult = multExpl;
    } else if (!accum.hadDirectHit) {
      accum.dominantDamageType = damageType;
      accum.cumulFireMult = multFire;
      accum.cumulExplMult = multExpl;
    }

    const effects = findDamageEffectsForPart(meta.name, meta, dmData, ballistics);
    if (!effects) return;

    if (meta.category === 'fuel' && rawDmg < selfSealMinFuelDmg) {
      return;
    }

    const matchingRules = selectOnHitRulesForDamageType(effects.onHit, damageType);
    let bestRule: DamageEffectRule | undefined;
    for (const r of matchingRules) {
      if (r.damageMin <= rawDmg && (!bestRule || r.damageMin >= bestRule.damageMin)) {
        bestRule = r;
      }
    }
    if (bestRule) {
      const pFire = clamp((bestRule.fire || 0) * multFire, 0, 1);
      const pExpl = meta.category === 'fuel' ? clamp((bestRule.expl || 0) * multExpl, 0, 1) : 0;
      accum.survivalFire *= 1 - pFire;
      accum.survivalExpl *= 1 - pExpl;
      accum.highestSingleTierMin = Math.max(accum.highestSingleTierMin, bestRule.damageMin);
    }
  };

  let spallLinerAbsorbedCount = 0;
  const spallLinerHitSet = new Set<string>();
  const touchedArmorSet = new Set<string>();
  const eraImpacts: EraImpactReport[] = [];

  // Track breached blowout-panel / ammo-compartment firewalls (e.g. M1A2 firewall_armor_01..03_dm)
  const breachedFirewalls = new Set<string>();
  const isFirewallNode = (name: string): boolean => name.includes('firewall_armor');

  // Entries for shatter / APHE fragment tracing: all non-helper, non-empty-ammo meshes (including armor walls so rays stop at hull walls!)
  const shatterEntries = activeEntries.filter((e) => e.meta.category !== 'helper');
  const maxShatterEffMult = ballistics.damageModelParams?.maxShatterEffectiveMult ?? 3.0;
  const minSpallThickMm = ballistics.damageModelParams?.armorFragmentsThicknessThreshold ?? 3.3;
  const shatterProbeDist = ballistics.damageModelParams?.shatterProbeDist ?? 0.1;
  const armorDensity = ballistics.damageModelParams?.armorDensity ?? 7700;
  const fragSpeedScale = getFragSpeedScale(shell.penKind);

  /**
   * Trace a single secondary shatter or APHE burst fragment ray with exact WT penetration
   * consumption, material-quality internal resistance, zero-absorption pass-through on
   * already-destroyed parts, and armor bulkhead truncation.
   */
  const traceFragmentRay = (
    origin: THREE.Vector3,
    sDir: THREE.Vector3,
    maxDist: number,
    initialFragPenMm: number,
    initialFragDmg: number,
    cause: 'spall' | 'aphe_burst',
    startTimeSec: number,
    speedScale: number,
    shatterFireMult = 1.0,
    shatterExplMult = 1.0,
    deadPartsBeforeBurst?: ReadonlySet<string>,
  ): { endPt: THREE.Vector3; hitClosedPart: boolean } => {
    const shHits = traceSolidIntervals(origin, sDir, shatterEntries, maxDist, true);
    let endPt = origin.clone().addScaledVector(sDir, Math.min(2.6, maxDist * 0.72));
    let fragPenMm = initialFragPenMm;
    let fragDmg = initialFragDmg;
    let hitClosedPart = false;
    let stopped = false;
    let lastExitDist = 0;

    for (const iv of shHits) {
      // Ignore immediate self-intersection with the spalling exit face (< 1.5 cm)
      if (iv.entryDist < 0.015) continue;

      const tHit = startTimeSec + Math.max(0.03, (iv.entryDist * 0.52) / Math.max(0.35, speedScale));

      if (isSpallLinerNode(iv.meta)) {
        spallLinerHitSet.add(iv.meta.name);
        touchedArmorSet.add(iv.meta.name);
        const linerPenCost = Math.min(
          6.0,
          Math.max(2.5, (iv.meta.thicknessMm || 20) * (iv.meta.secondaryShatterArmorQuality ?? 0.3)),
        );
        if (fragPenMm <= 7.0 || fragPenMm < linerPenCost) {
          spallLinerAbsorbedCount++;
          endPt = iv.entryPoint;
          stopped = true;
          break;
        }
        fragPenMm -= linerPenCost;
        const restrain = clamp(iv.meta.restrainDamage ?? 0.2, 0, 0.85);
        fragDmg *= Math.max(0.15, 1.0 - restrain) * 0.55;
        endPt = iv.exitPoint;
        lastExitDist = Math.max(lastExitDist, iv.exitDist);
        if (fragPenMm <= 0.2 || fragDmg < 1.5) {
          spallLinerAbsorbedCount++;
          stopped = true;
          break;
        }
        continue;
      }

      if (isArmorPlate(iv.meta) || iv.meta.category === 'gun' || iv.meta.isEra === true) {
        const nl = iv.meta.name.toLowerCase();
        if (
          iv.meta.isEra === true ||
          (isArmorPlate(iv.meta) &&
            (nl.startsWith('firewall_armor') || nl.startsWith('armoured_partition')))
        ) {
          touchedArmorSet.add(iv.meta.name);
        }
        if (iv.meta.category === 'gun') {
          const gunFragDmg = fragDmg * (iv.meta.shatterDamageMult ?? 1.0);
          const dealt = applyModuleDamage(
            iv.meta,
            gunFragDmg,
            cause,
            tHit,
          );
          recordFlammableHit(iv.meta, gunFragDmg, cause, tHit, shatterFireMult, shatterExplMult);
          if (dealt >= 1.0 && isClosedCompartmentPart(iv.meta)) hitClosedPart = true;
        }
        const plateEff = computeShatterPlateEff(iv, sDir, maxShatterEffMult);
        if (fragPenMm < plateEff) {
          endPt = iv.entryPoint;
          stopped = true;
          break;
        }
        // Fragment penetrated an armor firewall bulkhead -> mark firewall breached
        if (isFirewallNode(iv.meta.name)) {
          breachedFirewalls.add(iv.meta.name);
        }
        fragPenMm -= plateEff;
        fragDmg *= Math.max(0.35, 1.0 - plateEff / Math.max(plateEff + 1, initialFragPenMm * 1.15));
        endPt = iv.exitPoint;
        lastExitDist = Math.max(lastExitDist, iv.exitDist);
        if (fragPenMm <= 0.2 || fragDmg < 1.5) {
          stopped = true;
          break;
        }
      } else {
        // Internal module (crew, driver_controls, fuel_tank, engine, transmission, ammo, etc.)
        const shatterMult = iv.meta.shatterDamageMult ?? 1.0;
        const existingRec = hpState.get(iv.meta.name);
        const isAlreadyDestroyedNow = existingRec !== undefined && existingRec.hp <= 0.1;
        // All fragments in a single spall wave / APHE burst arrive simultaneously:
        // a module that was intact when the burst started still physically absorbs this burst's shatters
        // regardless of section iteration order; once destroyed BEFORE a later burst, stopChanceOnDeadPart applies!
        const wasDeadBeforeBurst = deadPartsBeforeBurst
          ? deadPartsBeforeBurst.has(iv.meta.name)
          : isAlreadyDestroyedNow;

        // Official War Thunder secondary shatter resistance for internal modules:
        // 1) Outer shell cost: thicknessMm * shellQ * angleMult (clamped to [1, maxShatterEffMult])
        // 2) Interior pass-through RHA equivalent: armorThroughMm directly (already RHA mm, NOT multiplied by quality!)
        // 3) Clamped by secondaryShatterEffectiveThicknessMax when specified (e.g. steel_tankman = 1.0mm)
        const cosInc = clamp(Math.abs(iv.entryNormal.dot(sDir)), 0.25, 1.0);
        const angleMult = clamp(1.0 / cosInc, 1.0, maxShatterEffMult);
        const shellQ = iv.meta.secondaryShatterArmorQuality ?? iv.meta.armorQuality ?? 0.45;
        const shellCost = (iv.meta.thicknessMm || 0) * shellQ * angleMult;
        const throughCost = iv.meta.armorThroughMm ?? 3.0;
        let penCost = Math.max(0.5, shellCost + throughCost);
        if (
          iv.meta.secondaryShatterEffectiveThicknessMax != null &&
          iv.meta.secondaryShatterEffectiveThicknessMax > 0
        ) {
          penCost = Math.min(penCost, iv.meta.secondaryShatterEffectiveThicknessMax);
        }

        if (isAlreadyDestroyedNow) {
          if (cause === 'aphe_burst' && isClosedCompartmentPart(iv.meta) && fragDmg * shatterMult >= 1.0) {
            hitClosedPart = true;
          }
        } else {
          const dmgToApply = fragDmg * shatterMult;
          const dealt = applyModuleDamage(iv.meta, dmgToApply, cause, tHit);
          recordFlammableHit(iv.meta, dmgToApply, cause, tHit, shatterFireMult, shatterExplMult);
          if (dealt >= 1.0 && isClosedCompartmentPart(iv.meta)) {
            hitClosedPart = true;
          }
        }

        if (wasDeadBeforeBurst) {
          const stopChance = iv.meta.stopChanceOnDeadPart ?? 1.0;
          let deadPartBlocks = false;
          if (stopChance >= 1.0) {
            deadPartBlocks = true;
          } else if (stopChance > 0) {
            const seed =
              Math.sin(
                sDir.x * 12.9898 +
                  sDir.y * 78.233 +
                  sDir.z * 37.719 +
                  iv.entryPoint.x * 19.13 +
                  iv.entryPoint.y * 43.7 +
                  iv.entryPoint.z * 61.3 +
                  iv.meta.name.length * 7.13,
              ) * 43758.5453;
            const rand01 = seed - Math.floor(seed);
            deadPartBlocks = rand01 < stopChance;
          }

          if (!deadPartBlocks) {
            // Part already destroyed before this burst with stopChanceOnDeadPart = 0 (e.g. fuel_tank) lets fragments pass freely
            lastExitDist = Math.max(lastExitDist, iv.exitDist);
            continue;
          }
        }

        const penBeforeModule = fragPenMm;
        fragPenMm -= penCost;

        // Strictly apply official restrainDamage only (0.0 for driver_controls, fuel_tank & crew; 0.5..0.7 for engine/transmission/breech)
        if (iv.meta.restrainDamage > 0) {
          fragDmg *= Math.max(0.15, 1.0 - clamp(iv.meta.restrainDamage, 0, 0.85));
        }

        if (fragPenMm <= 0 || fragDmg < 1.5) {
          const embedFrac = clamp(penBeforeModule / Math.max(0.5, penCost), 0.15, 0.85);
          endPt = iv.entryPoint.clone().lerp(iv.exitPoint, embedFrac);
          stopped = true;
          break;
        }
        endPt = iv.exitPoint;
        lastExitDist = Math.max(lastExitDist, iv.exitDist);
      }
    }

    if (!stopped && shHits.length > 0) {
      // Fragment passed through internal parts without hitting a stopping wall: extend along remaining range
      const penFrac = clamp(fragPenMm / Math.max(0.5, initialFragPenMm), 0.38, 1.0);
      const freeDist = Math.min(maxDist, Math.max(lastExitDist + 0.35, maxDist * penFrac));
      endPt = origin.clone().addScaledVector(sDir, freeDist);
    }

    return { endPt, hitClosedPart };
  };

  /**
   * Check whether a thick armor firewall (>= 25mm total effective plate thickness across >=10mm plates)
   * completely isolates an overpressure source from a crew member (e.g. engine bay vs fighting compartment).
   */
  const isBlockedByFirewall = (fromPt: THREE.Vector3, toPt: THREE.Vector3): boolean => {
    const delta = toPt.clone().sub(fromPt);
    const dist = delta.length();
    if (dist < 0.05) return false;
    const probeDir = delta.divideScalar(dist);
    const hits = traceSolidIntervals(fromPt, probeDir, shatterEntries, dist - 0.04, true);
    let firewallThickMm = 0;
    for (const h of hits) {
      if (h.entryDist < 0.02) continue;
      if (isArmorPlate(h.meta) && h.meta.thicknessMm >= 10) {
        firewallThickMm += h.meta.thicknessMm * (h.meta.explosionArmorQuality || 1.0);
        if (firewallThickMm >= 25) return true;
      }
    }
    return false;
  };

  const layersHit: ShotSimulationResult['layersHit'] = [];
  let remPen = initialPenMm;
  let totalFrontEffectiveMm = 0;
  let didRicochet = false;
  let penetratedMainArmor = false;
  let fuseArmed = false;
  let fuseArmPoint: THREE.Vector3 | null = null;
  let fuseArmTime = T_IMPACT;
  let apheDetonated = false;
  let lastPoint = firstHit.entryPoint.clone();
  let curTime = T_IMPACT;
  let damageMultAfterRestrain = 1.0;
  let interiorStartPoint: THREE.Vector3 | null = null;

  const cos0 = clamp(Math.abs(firstHit.entryNormal.dot(dir)), 0, 1);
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
  let overpressureStartTimeSec: number | undefined;
  let overpressureBreachNode: string | undefined;
  let overpressureTriggered = false;
  let apheDetonationPoint: [number, number, number] | undefined;
  let apheDetonationTimeSec: number | undefined;
  let spallWavesCount = 0;
  let totalSpallRaysEmitted = 0;
  const maxTotalSpallRays = previewOnly ? 32 : 220;

  const { outerR: opOuterR } = computeOverpressureRadiusM(shell, dmData.isOpenTop, ballistics);

  /**
   * Emit one complete secondary shatter wave from `exitPoint` using the official preset
   * (supports both Architecture A `section0/1/2` + `byNormal`, and Architecture B
   * `section_shellShatters*` + `section_armorShatters*`).
   */
  const emitSpallWave = (
    iv: SolidIntervalHit,
    residualPen: number,
    plateNominalMm: number,
    plateEffMm: number,
    waveTimeSec: number,
  ) => {
    const waveIndex = spallWavesCount++;
    const preset =
      ballistics.secondaryShattersPresets?.[shell.secondaryShattersPreset] ??
      ballistics.secondaryShattersPresets?.ap ??
      ballistics.secondaryShattersPresets?.default;
    if (!preset) return;

    // Determine spall cone axis: official `byNormal: true` (e.g. HESH) aligns along inward plate normal!
    let coneAxis = dir.clone();
    if (preset.byNormal === true) {
      const inwardNormal = iv.entryNormal.clone().negate().normalize();
      if (inwardNormal.dot(dir) < 0.05) {
        inwardNormal.addScaledVector(dir, 0.15).normalize();
      }
      coneAxis = inwardNormal;
    }

    const origin = iv.exitPoint.clone().addScaledVector(coneAxis, 0.03);
    const upRef = Math.abs(coneAxis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const right = new THREE.Vector3().crossVectors(coneAxis, upRef).normalize();
    const up = new THREE.Vector3().crossVectors(right, coneAxis).normalize();

    interface PreparedSection {
      minAngDeg: number;
      maxAngDeg: number;
      rawCount: number;
      maxDist: number;
      penStart: number;
      penEnd: number;
      dmgStart: number;
      dmgEnd: number;
      fireMult: number;
      explMult: number;
    }

    const sections: PreparedSection[] = [];
    const presetKeys = Object.keys(preset);
    const isArchB = presetKeys.some(
      (k) => k.startsWith('section_shellShatters') || k.startsWith('section_armorShatters'),
    );

    if (isArchB) {
      // Architecture B: separate shell shatters & armor plug shatters pools
      const shellMassKg = Math.max(0.05, shell.damageMassKg || shell.massKg);
      const totalShellCount = evalWtRamp(preset.shellMassToShatterCount, shellMassKg, 20);
      const shellPenMult = evalWtRamp(
        preset.residualPenetrationToShellShatterPenetrationMult ??
          preset.residualArmorPenetrationToShatterPenetrationMult,
        residualPen,
        0.8,
      );
      const shellDmgMult = evalWtRamp(
        preset.residualPenetrationToShellShatterDamageMult ??
          preset.residualArmorPenetrationToShatterDamageMult,
        residualPen,
        0.8,
      );

      const dEffM =
        (shell.penKind === 'apfsds' || shell.penKind === 'subcaliber'
          ? shell.damageCaliberMm || shell.caliberMm * 0.35
          : shell.caliberMm) * 0.001;
      const tEffM = clamp(plateEffMm * 0.001, 0.003, 0.4);
      const armorPlugMassKg = Math.PI * (dEffM * 0.5) * (dEffM * 0.5) * tEffM * armorDensity;
      const totalArmorCount = evalWtRamp(preset.armorMassToShatterCount, armorPlugMassKg, 15);
      const armorPenMult = evalWtRamp(
        preset.residualPenetrationToArmorShatterPenetrationMult ??
          preset.residualArmorPenetrationToShatterPenetrationMult,
        residualPen,
        0.8,
      );
      const armorDmgMult = evalWtRamp(
        preset.residualPenetrationToArmorShatterDamageMult ??
          preset.residualArmorPenetrationToShatterDamageMult,
        residualPen,
        0.8,
      );

      for (const k of presetKeys) {
        if (!k.startsWith('section_shellShatters') && !k.startsWith('section_armorShatters')) continue;
        const sec = preset[k];
        if (!sec?.shatter) continue;
        const sh = sec.shatter;
        const isShellPool = k.startsWith('section_shellShatters') || sh.shellShatter === true;
        const poolTotal = isShellPool ? totalShellCount : totalArmorCount;
        const penMult = isShellPool ? shellPenMult : armorPenMult;
        const dmgMult = isShellPool ? shellDmgMult : armorDmgMult;
        const portion = typeof sh.countPortion === 'number' ? sh.countPortion : 0.35;
        const rawCount = Math.max(1, Math.round(poolTotal * portion));
        const [minAngDeg, maxAngDeg] = sec.angles ?? [0, 25];
        const penArr = Array.isArray(sh.penetration) ? sh.penetration : [Number(sh.penetration ?? 8), Number(sh.penetration ?? 6)];
        const dmgArr = Array.isArray(sh.damage) ? sh.damage : [Number(sh.damage ?? 15), Number(sh.damage ?? 12)];

        sections.push({
          minAngDeg,
          maxAngDeg,
          rawCount,
          maxDist: Math.min(6.0, sh.distance ?? 4.0),
          penStart: Number(penArr[0]) * penMult,
          penEnd: Number(penArr[1] ?? penArr[0]) * penMult,
          dmgStart: Number(dmgArr[0]) * dmgMult,
          dmgEnd: Number(dmgArr[1] ?? dmgArr[0]) * dmgMult,
          fireMult: typeof sh.onHitChanceMultFire === 'number' ? sh.onHitChanceMultFire : 1.0,
          explMult: typeof sh.onHitChanceMultExplFuel === 'number' ? sh.onHitChanceMultExplFuel : 1.0,
        });
      }
    } else {
      // Architecture A: section0 / section1 / section2
      const effCalMm =
        shell.penKind === 'apfsds' || shell.penKind === 'subcaliber'
          ? shell.damageCaliberMm || shell.caliberMm * 0.25
          : shell.caliberMm;
      const calToArmor = effCalMm / Math.max(1, plateNominalMm);
      const cntMult =
        evalWtRamp(preset.residualArmorPenetrationToShatterCountMult, residualPen, 0.8) *
        evalWtRamp(preset.caliberToArmorToShatterCountMult, calToArmor, 0.9);
      const penMult = evalWtRamp(preset.residualArmorPenetrationToShatterPenetrationMult, residualPen, 0.8);
      const dmgMult = evalWtRamp(preset.residualArmorPenetrationToShatterDamageMult, residualPen, 0.8);

      const secKeys = presetKeys.filter((k) => /^section\d+$/.test(k)).sort();
      for (const k of secKeys) {
        const sec = preset[k];
        if (!sec?.shatter) continue;
        const sh = sec.shatter;
        const rawCount = Math.max(1, Math.round((sh.count ?? 10) * cntMult));
        const [minAngDeg, maxAngDeg] = sec.angles ?? [0, 25];
        const penArr = Array.isArray(sh.penetration) ? sh.penetration : [Number(sh.penetration ?? 8), Number(sh.penetration ?? 6)];
        const dmgArr = Array.isArray(sh.damage) ? sh.damage : [Number(sh.damage ?? 15), Number(sh.damage ?? 12)];

        sections.push({
          minAngDeg,
          maxAngDeg,
          rawCount,
          maxDist: Math.min(6.0, sh.distance ?? 3.8),
          penStart: Number(penArr[0]) * penMult,
          penEnd: Number(penArr[1] ?? penArr[0]) * penMult,
          dmgStart: Number(dmgArr[0]) * dmgMult,
          dmgEnd: Number(dmgArr[1] ?? dmgArr[0]) * dmgMult,
          fireMult: typeof sh.onHitChanceMultFire === 'number' ? sh.onHitChanceMultFire : 1.0,
          explMult: typeof sh.onHitChanceMultExplFuel === 'number' ? sh.onHitChanceMultExplFuel : 1.0,
        });
      }
    }

    if (sections.length === 0) return;

    // Distribute per-wave ray budget matching authentic WT fragment counts:
    // Wave 0 (main backplate) up to 108 authentic rays (20 in previewOnly); subsequent waves up to 56; global cap 220.
    const remainingBudget = Math.max(0, maxTotalSpallRays - totalSpallRaysEmitted);
    if (remainingBudget <= 0) return;
    const waveBudget = Math.min(remainingBudget, previewOnly ? 20 : waveIndex === 0 ? 108 : 56);
    const totalTheoretical = sections.reduce((acc, s) => acc + s.rawCount, 0);
    const budgetScale = totalTheoretical > waveBudget ? waveBudget / Math.max(1, totalTheoretical) : 1.0;

    const deadPartsBeforeWave = new Set<string>();
    for (const [partName, rec] of hpState.entries()) {
      if (rec.hp <= 0.1) deadPartsBeforeWave.add(partName);
    }

    const GOLDEN_ANGLE = 2.399963229728653;
    let secIdx = 0;
    for (const sec of sections) {
      secIdx++;
      const traceCount =
        budgetScale >= 0.999
          ? sec.rawCount
          : Math.max(2, Math.min(sec.rawCount, Math.round(sec.rawCount * budgetScale)));
      const rawRatio = sec.rawCount / Math.max(1, traceCount);
      // Only apply lightweight compensation when theoretical count exceeds sampled ray count;
      // at ~1:1 sampling (e.g. 106/106 for M829A2), weight stays 1.0 for authentic per-fragment damage accumulation!
      const maxWeightCap = sec.maxAngDeg > 28 ? 1.45 : 1.85;
      const effectiveWeight =
        rawRatio <= 1.02
          ? 1.0
          : Math.min(maxWeightCap, 1.0 + Math.sqrt(Math.max(0, rawRatio - 1.0)) * 0.55);

      const cosMin = Math.cos(sec.minAngDeg * DEG2RAD);
      const cosMax = Math.cos(sec.maxAngDeg * DEG2RAD);
      const sectionPhase = waveIndex * 1.6180339 + secIdx * 0.7853981;

      for (let s = 0; s < traceCount; s++) {
        const frac = (s + 0.5) / traceCount;
        // Uniform solid-angle Golden-angle Fibonacci spiral within spherical cone annulus [minAngDeg, maxAngDeg]
        const cosAng = cosMin + frac * (cosMax - cosMin);
        const ang = Math.acos(clamp(cosAng, -1, 1));
        const theta = (s + 0.5) * GOLDEN_ANGLE + sectionPhase;
        const sDir = coneAxis
          .clone()
          .multiplyScalar(Math.cos(ang))
          .addScaledVector(right, Math.sin(ang) * Math.cos(theta))
          .addScaledVector(up, Math.sin(ang) * Math.sin(theta))
          .normalize();

        const fragPen = sec.penStart + frac * (sec.penEnd - sec.penStart);
        const fragDmg = (sec.dmgStart + frac * (sec.dmgEnd - sec.dmgStart)) * effectiveWeight;

        const { endPt } = traceFragmentRay(
          origin,
          sDir,
          sec.maxDist,
          fragPen,
          fragDmg,
          'spall',
          waveTimeSec,
          fragSpeedScale,
          sec.fireMult,
          sec.explMult,
          deadPartsBeforeWave,
        );

        const rayLen = origin.distanceTo(endPt);
        totalSpallRaysEmitted++;
        rays.push({
          from: [origin.x, origin.y, origin.z],
          to: [endPt.x, endPt.y, endPt.z],
          kind: 'spall',
          startTimeSec: waveTimeSec,
          endTimeSec: waveTimeSec + Math.max(0.28, (rayLen * 0.52) / fragSpeedScale),
          spallWaveIndex: waveIndex,
        });
      }
    }
  };

  // -------------------------------------------------------------------------
  // Case A: Pure HE Detonation & Official explosive.blk Overpressure
  // -------------------------------------------------------------------------
  if (shell.penKind === 'he') {
    const eff0 = computeEffectiveArmorMm(
      firstHit.meta,
      shell,
      firstAngleDeg,
      ballistics,
      firstHit.chordMm || undefined,
      { consumedEraNodes: options?.consumedEraNodes },
    );
    if (firstHit.meta.isEra) {
      touchedArmorSet.add(firstHit.meta.name);
      eraImpacts.push({
        nodeName: firstHit.meta.name,
        labelZh: firstHit.meta.labelZh,
        effectiveReductionMm: eff0.effectiveMm,
        consumedBeforeHit: Boolean(options?.consumedEraNodes?.has(firstHit.meta.name)),
        consumedAfterHit: true,
        isTandemBypass: false,
      });
    }
    totalFrontEffectiveMm = eff0.effectiveMm;
    const penDirect = heSplashPenMm >= eff0.effectiveMm;
    if (penDirect && isFirewallNode(firstHit.meta.name)) {
      breachedFirewalls.add(firstHit.meta.name);
    }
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
    overpressureStartTimeSec = T_IMPACT;

    if (dmData.isOpenTop && opOuterR > 0) {
      let hitExposedCrew = 0;
      for (const node of Object.values(dmData.nodes)) {
        if (emptyAmmoNodes?.has(node.name)) continue;
        if (node.category !== 'crew' || node.pressureDamageMult <= 0) continue;
        const c = getEntryWorldCenter(node);
        const dist = c.distanceTo(firstHit.entryPoint);
        if (dist <= opOuterR) {
          hitExposedCrew++;
          const tHit = T_IMPACT + 0.12 + dist * 0.18;
          applyModuleDamage(node, Math.max(40, crewMaxHp * 1.2), 'overpressure', tHit);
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
          if (emptyAmmoNodes?.has(node.name)) continue;
          if (node.category === 'ammo' || node.category === 'module' || node.category === 'gun' || node.category === 'fuel' || node.category === 'engine') {
            const dist = getEntryWorldCenter(node).distanceTo(firstHit.entryPoint);
            if (dist <= opOuterR * 0.55) {
              const opDmg = 160 * (node.explosionDamageMult ?? 1.0);
              const tHit = T_IMPACT + 0.14 + dist * 0.18;
              applyModuleDamage(node, opDmg, 'overpressure', tHit);
              recordFlammableHit(node, opDmg, 'overpressure', tHit, 1.0, 1.0);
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
          const sh = traceSolidIntervals(
            blastOrigin,
            sdir,
            activeEntries,
            Math.min(2.6, Math.max(0.8, splashOuterR)),
            true,
          );
          if (sh.length > 0) {
            const target = sh[0];
            const attenPen =
              heSplashPenMm * Math.max(0.25, 1 - target.entryDist / Math.max(1.2, splashOuterR * 1.4));
            if (
              target.meta.category === 'armor' &&
              attenPen >= target.meta.thicknessMm * target.meta.explosionArmorQuality
            ) {
              breached = true;
              if (isFirewallNode(target.meta.name)) {
                breachedFirewalls.add(target.meta.name);
              }
              overpressureBreachNode = `${target.meta.labelZh} (${target.meta.thicknessMm}mm)`;
              rays.push({
                from: [blastOrigin.x, blastOrigin.y, blastOrigin.z],
                to: [target.entryPoint.x, target.entryPoint.y, target.entryPoint.z],
                kind: 'overpressure',
                startTimeSec: T_IMPACT,
                endTimeSec: T_IMPACT + 0.28,
              });
              break;
            }
          }
        }
      }

      if (breached) {
        overpressureTriggered = true;
        for (const node of Object.values(dmData.nodes)) {
          if (emptyAmmoNodes?.has(node.name)) continue;
          if (node.category !== 'crew' || node.pressureDamageMult <= 0) continue;
          const c = getEntryWorldCenter(node);
          const dist = c.distanceTo(firstHit.entryPoint);
          if (dist <= opOuterR) {
            const tHit = T_IMPACT + 0.16 + dist * 0.18;
            applyModuleDamage(node, Math.max(40, crewMaxHp * 1.2), 'overpressure', tHit);
            rays.push({
              from: [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z],
              to: [c.x, c.y, c.z],
              kind: 'overpressure',
              startTimeSec: T_IMPACT + 0.06,
              endTimeSec: tHit,
            });
          }
        }
      } else if (
        firstHit.meta.category === 'gun' ||
        firstHit.meta.category === 'external' ||
        firstHit.meta.category === 'module' ||
        firstHit.meta.category === 'fuel' ||
        firstHit.meta.category === 'engine'
      ) {
        const heDirectDmg = 100 * (firstHit.meta.explosionDamageMult ?? 1.0);
        applyModuleDamage(
          firstHit.meta,
          heDirectDmg,
          'direct',
          T_IMPACT,
        );
        recordFlammableHit(
          firstHit.meta,
          heDirectDmg,
          'direct',
          T_IMPACT,
          shell.onHitChanceMultFire ?? 1.0,
          shell.onHitChanceMultExplFuel ?? 1.0,
        );
      }
    }
  } else {
    // -----------------------------------------------------------------------
    // Case B: Kinetic (AP / APHE / APCR / APDS / APFSDS) & Chemical (HEAT / HESH)
    // -----------------------------------------------------------------------
    const hasApheFuse =
      shell.penKind === 'aphe' ||
      (shell.penKind === 'kinetic' && shell.explosiveMassKg > 0 && (shell.fuseDelayDistM || 0) > 0);
    const fuseDist = Math.max(0.45, Math.min(1.45, shell.fuseDelayDistM || 1.15));

    const hasFullVehicleInterior = entries.some(
      (e) =>
        e.meta.category === 'crew' ||
        e.meta.category === 'engine' ||
        e.meta.category === 'ammo',
    );
    const isInternalOrMainStructure = (meta: DmNodeMeta): boolean => {
      if (meta.category === 'helper') return false;
      const nl = meta.name.toLowerCase();
      if (nl.startsWith('ex_decor_') || nl.startsWith('track_') || nl.startsWith('wheel_')) {
        return false;
      }
      // Internal vehicle modules (crew / ammo / fuel / engine / module / gun)
      if (!isArmorPlate(meta)) return true;
      // Exterior add-ons & ERA bolted to outer faces are not interior structure
      if (meta.category === 'external' || meta.isEra === true) return false;
      return true;
    };

    let enteredInterior = false;
    let lastSpallExitPoint: THREE.Vector3 | null = null;
    let tandemPrechargeUsed = false;

    for (let i = 0; i < intervals.length; i++) {
      const iv = intervals[i];

      // If APHE fuse is already armed and the detonation point lies BEFORE this interval, stop main ray here!
      if (fuseArmed && fuseArmPoint) {
        const distToEntry = iv.entryPoint.clone().sub(fuseArmPoint).dot(dir);
        if (distToEntry >= fuseDist) {
          break;
        }
      }

      const cosInc = clamp(Math.abs(iv.entryNormal.dot(dir)), 0, 1);
      const angleDeg = Math.round(Math.acos(cosInc) * RAD2DEG * 10) / 10;
      const isEra = Boolean(iv.meta.isEra);
      const eraConsumedBefore = isEra && Boolean(options?.consumedEraNodes?.has(iv.meta.name));
      const eraTandemBypass =
        isEra && Boolean(shell.isTandem && !eraConsumedBefore && !tandemPrechargeUsed);
      if (eraTandemBypass) {
        tandemPrechargeUsed = true;
      }

      const eff = computeEffectiveArmorMm(
        iv.meta,
        shell,
        angleDeg,
        ballistics,
        iv.chordMm || undefined,
        {
          consumedEraNodes: options?.consumedEraNodes,
          tandemPrechargeBypass: eraTandemBypass,
        },
      );
      const ricoProb = computeRicochetProbability(
        shell,
        angleDeg,
        iv.meta.thicknessMm,
        ballistics,
        iv.meta.allowRicochet ?? true,
      );

      const isPlate = isArmorPlate(iv.meta);
      const isArmorLike = isPlate || iv.meta.category === 'gun' || isEra;

      // Forced Ricochet check on exterior armor before main penetration
      if (isArmorLike && iv.meta.thicknessMm >= 5 && !penetratedMainArmor && ricoProb >= 0.5) {
        didRicochet = true;
        if (isEra) {
          touchedArmorSet.add(iv.meta.name);
          eraImpacts.push({
            nodeName: iv.meta.name,
            labelZh: iv.meta.labelZh,
            effectiveReductionMm: eff.effectiveMm,
            consumedBeforeHit: eraConsumedBefore,
            consumedAfterHit: eraConsumedBefore,
            isTandemBypass: false,
          });
        }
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
          endTimeSec: curTime + 0.95,
          lengthScaleStart: 1.0,
          lengthScaleEnd: 1.0,
          speedRatio: 0.72,
        });
        break;
      }

      if (isArmorLike) {
        if (isEra) {
          touchedArmorSet.add(iv.meta.name);
          eraImpacts.push({
            nodeName: iv.meta.name,
            labelZh: iv.meta.labelZh,
            effectiveReductionMm: eff.effectiveMm,
            consumedBeforeHit: eraConsumedBefore,
            consumedAfterHit: true,
            isTandemBypass: eraTandemBypass,
          });
        }
        const penBefore = Math.round(remPen);
        const canPen = remPen >= eff.effectiveMm;
        const penAfter = canPen ? Math.max(0, Math.round(remPen - eff.effectiveMm)) : 0;

        // Accumulate front protection stack thickness (before entering interior modules)
        if (!enteredInterior && iv.entryDist - firstHit.entryDist < 1.8) {
          totalFrontEffectiveMm += eff.effectiveMm;
        }

        const layerRecord: ShotSimulationResult['layersHit'][number] = {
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
        };
        layersHit.push(layerRecord);

        const lenStart = computeRodLengthScale(penBefore);
        const lenEnd = computeRodLengthScale(penAfter);
        const speedBefore = computeSpeedRatio(penBefore);
        const speedAfter = computeSpeedRatio(penAfter);

        const gapDist = lastPoint.distanceTo(iv.entryPoint);
        const solidDist = iv.entryPoint.distanceTo(iv.exitPoint);

        if (canPen) {
          if (gapDist > 0.025 && solidDist > 0.015) {
            // Segment 1: free-flight gap to plate entry (constant rod length & current speed)
            const gapDt = Math.max(0.04, (gapDist * 0.34) / Math.max(0.28, speedBefore));
            rays.push({
              from: [lastPoint.x, lastPoint.y, lastPoint.z],
              to: [iv.entryPoint.x, iv.entryPoint.y, iv.entryPoint.z],
              kind: 'penetrating',
              startTimeSec: curTime,
              endTimeSec: curTime + gapDt,
              lengthScaleStart: lenStart,
              lengthScaleEnd: lenStart,
              speedRatio: speedBefore,
            });
            curTime += gapDt;

            // Segment 2: eroding penetration through solid plate/composite block
            const solidDt = Math.max(0.06, (solidDist * 0.42) / Math.max(0.28, speedAfter));
            rays.push({
              from: [iv.entryPoint.x, iv.entryPoint.y, iv.entryPoint.z],
              to: [iv.exitPoint.x, iv.exitPoint.y, iv.exitPoint.z],
              kind: 'penetrating',
              startTimeSec: curTime,
              endTimeSec: curTime + solidDt,
              lengthScaleStart: lenStart,
              lengthScaleEnd: lenEnd,
              speedRatio: speedAfter,
            });
            curTime += solidDt;
          } else {
            const travelDist = lastPoint.distanceTo(iv.exitPoint);
            const dt = Math.max(0.05, (travelDist * 0.38) / Math.max(0.28, speedAfter));
            if (travelDist > 0.004) {
              rays.push({
                from: [lastPoint.x, lastPoint.y, lastPoint.z],
                to: [iv.exitPoint.x, iv.exitPoint.y, iv.exitPoint.z],
                kind: 'penetrating',
                startTimeSec: curTime,
                endTimeSec: curTime + dt,
                lengthScaleStart: lenStart,
                lengthScaleEnd: lenEnd,
                speedRatio: speedAfter,
              });
            }
            curTime += dt;
          }
          lastPoint = iv.exitPoint.clone();
        } else {
          // Non-penetration: rod partially embeds into volumetric block & erodes to stop
          const embedFrac = solidDist > 0.01 ? clamp(penBefore / Math.max(1, eff.effectiveMm), 0.15, 0.9) : 0;
          const stopPt =
            embedFrac > 0 ? iv.entryPoint.clone().lerp(iv.exitPoint, embedFrac) : iv.entryPoint.clone();
          const stopDist = lastPoint.distanceTo(stopPt);
          const dt = Math.max(0.08, (stopDist * 0.42) / 0.28);
          if (stopDist > 0.004) {
            rays.push({
              from: [lastPoint.x, lastPoint.y, lastPoint.z],
              to: [stopPt.x, stopPt.y, stopPt.z],
              kind: 'penetrating',
              startTimeSec: curTime,
              endTimeSec: curTime + dt,
              lengthScaleStart: lenStart,
              lengthScaleEnd: computeRodLengthScale(0),
              speedRatio: 0.22,
            });
          }
          curTime += dt;
          lastPoint = stopPt;
        }

        if (iv.meta.category === 'gun') {
          const gunDmg = Math.min(220, Math.max(45, penBefore * 0.7)) * (iv.meta.genericDamageMult || 1.0);
          applyModuleDamage(iv.meta, gunDmg, 'direct', curTime);
        }

        if (!canPen) {
          remPen = 0;
          break;
        }

        remPen = penAfter;
        // Record breached blowout-panel / ammo-compartment firewall armor when penetrated by main shell
        if (isFirewallNode(iv.meta.name)) {
          breachedFirewalls.add(iv.meta.name);
        }
        if (iv.meta.category === 'armor' || iv.meta.category === 'composite') {
          penetratedMainArmor = true;
          if (!interiorStartPoint) {
            interiorStartPoint = iv.exitPoint.clone();
          }
        }

        // Arm APHE / explosive-AP fuse once plate thickness meets fuse sensitivity threshold
        if (
          hasApheFuse &&
          !fuseArmed &&
          iv.meta.thicknessMm >= Math.max(5, shell.explodeThresholdMm || 14)
        ) {
          fuseArmed = true;
          fuseArmPoint = iv.exitPoint.clone();
          fuseArmTime = curTime;
        }

        // Multi-layer Secondary Shatters: trigger an independent spall wave at EVERY qualifying plate exit,
        // EXCEPT when exiting the vehicle's final rear/side armor wall into outside air!
        let hasSubsequentMainStructure = false;
        for (let j = i + 1; j < intervals.length; j++) {
          if (isInternalOrMainStructure(intervals[j].meta)) {
            hasSubsequentMainStructure = true;
            break;
          }
        }
        const isExitPlateToExterior =
          !hasSubsequentMainStructure &&
          (enteredInterior ||
            layersHit.length >= 2 ||
            (hasFullVehicleInterior && (!dmData.isOpenTop || iv.meta.category === 'external')));

        const plateMaxThick = Math.max(iv.meta.thicknessMm, eff.effectiveMm);
        const farEnoughFromPrevSpall =
          !lastSpallExitPoint || iv.exitPoint.distanceTo(lastSpallExitPoint) > shatterProbeDist;
        const canEmitWave =
          isPlate &&
          !isSpallLinerNode(iv.meta) &&
          !isExitPlateToExterior &&
          iv.meta.createSecondaryShatters === true &&
          plateMaxThick >= minSpallThickMm &&
          farEnoughFromPrevSpall &&
          (remPen > 2 || shell.penKind === 'hesh') &&
          !apheDetonated;

        if (canEmitWave) {
          lastSpallExitPoint = iv.exitPoint.clone();
          layerRecord.generatedSpall = true;
          emitSpallWave(iv, Math.max(remPen, shell.penKind === 'hesh' ? 60 : 0), iv.meta.thicknessMm, eff.effectiveMm, curTime);
        }

        // HESH plastic explosive detonates on exterior plate face and spalls inner wall; no solid core continues inside
        if (shell.penKind === 'hesh' && penetratedMainArmor) {
          break;
        }
      } else {
        // Internal Module penetrated by main projectile / HEAT jet
        enteredInterior = true;
        if (!interiorStartPoint) {
          interiorStartPoint = iv.entryPoint.clone();
        }

        const penBefore = remPen;
        const lenStart = computeRodLengthScale(penBefore);

        // Compute internal module penetration cost
        let throughCost: number;
        const isHeavyBlock =
          iv.meta.category === 'engine' ||
          iv.meta.name.includes('cannon_breech') ||
          iv.meta.name.includes('engine') ||
          iv.meta.name.includes('transmission');
        if (iv.meta.ignoreSolidDimension) {
          throughCost = Math.max(1.0, iv.meta.armorThroughMm || 3.5);
        } else if (isHeavyBlock) {
          const effBlockMm = iv.chordMm > 4 ? Math.min(iv.chordMm, iv.meta.thicknessMm) : iv.meta.thicknessMm;
          throughCost = Math.max(
            iv.meta.armorThroughMm || 15,
            effBlockMm * (iv.meta.genericArmorQuality || 0.45) * 0.85,
          );
        } else {
          throughCost = Math.max(2.0, iv.meta.armorThroughMm || 5.0);
        }

        const penAfter = Math.max(0, remPen - throughCost);
        const lenEnd = computeRodLengthScale(penAfter);
        const speedRatio = computeSpeedRatio(penAfter);

        const travelDist = lastPoint.distanceTo(iv.entryPoint);
        const dt = Math.max(0.05, (travelDist * 0.38) / Math.max(0.28, speedRatio));
        if (travelDist > 0.004) {
          rays.push({
            from: [lastPoint.x, lastPoint.y, lastPoint.z],
            to: [iv.entryPoint.x, iv.entryPoint.y, iv.entryPoint.z],
            kind: 'penetrating',
            startTimeSec: curTime,
            endTimeSec: curTime + dt,
            lengthScaleStart: lenStart,
            lengthScaleEnd: lenEnd,
            speedRatio,
          });
        }
        curTime += dt;
        lastPoint = iv.entryPoint.clone();

        // Direct damage calculation by projectile physics
        let finalDirectDmg: number;
        if (shell.penKind === 'heat') {
          const jetBaseDmg = shell.cumulativeDamage || 350;
          const inDist = interiorStartPoint ? iv.entryPoint.distanceTo(interiorStartPoint) : 0;
          const maxJetDist = Math.max(1.5, shell.cumulativeDistM || 3.5);
          const distAtten = clamp(1.0 - (inDist / maxJetDist) * 0.65, 0.25, 1.0);
          finalDirectDmg =
            jetBaseDmg * distAtten * damageMultAfterRestrain * (iv.meta.cumulativeDamageMult ?? 1.0);
        } else {
          const curSpeedRatio = Math.sqrt(clamp(penBefore / Math.max(1, initialPenMm), 0.05, 1.0));
          const curSpeedMs = impactSpeedMs * curSpeedRatio;
          const dmgMassKg = shell.damageMassKg || shell.massKg;
          const keJoules = 0.5 * dmgMassKg * curSpeedMs * curSpeedMs;
          const rawKeDmg = evalWtPointTable(ballistics.kineticEnergyToDamage, keJoules, 180);
          finalDirectDmg = rawKeDmg * damageMultAfterRestrain * (iv.meta.genericDamageMult || 1.0);
        }

        applyModuleDamage(iv.meta, finalDirectDmg, 'direct', curTime);
        recordFlammableHit(
          iv.meta,
          finalDirectDmg,
          'direct',
          curTime,
          shell.onHitChanceMultFire ?? 1.0,
          shell.onHitChanceMultExplFuel ?? 1.0,
        );

        // Apply post-module damage restraint (e.g. engine/transmission/cannon_breech 0.5..0.7)
        if (iv.meta.restrainDamage > 0) {
          damageMultAfterRestrain = Math.max(
            0.15,
            damageMultAfterRestrain * (1.0 - clamp(iv.meta.restrainDamage, 0, 0.85)),
          );
        }

        remPen = penAfter;
        if (remPen <= 2) break;
      }

      if (fuseArmed && fuseArmPoint) {
        const distFromArm = iv.exitPoint.clone().sub(fuseArmPoint).dot(dir);
        if (distFromArm >= fuseDist) break;
      }
    }

    // Official War Thunder Chemical Overpressure (HEAT / HESH):
    // HESH spalling penetration (e.g. 127mm) NEVER triggers overpressure by itself!
    // Overpressure ONLY triggers when:
    //  1) shell detonates (!didRicochet) with pressureDamage enabled & opOuterR > 0, AND
    //  2) either target is open-top, OR the exterior HE splash penetration (heSplashPenMm, e.g. ~38mm for 105mm HESH)
    //     actually penetrates ALL intervening armor plates and reaches a closedCompartmentPart inside the fighting compartment.
    if (
      (shell.penKind === 'heat' || shell.penKind === 'hesh') &&
      !didRicochet &&
      shell.hasPressureDamage === true &&
      opOuterR > 0
    ) {
      if (dmData.isOpenTop) {
        let hitExposedCrew = 0;
        for (const node of Object.values(dmData.nodes)) {
          if (emptyAmmoNodes?.has(node.name)) continue;
          if (node.category !== 'crew' || node.pressureDamageMult <= 0) continue;
          const c = getEntryWorldCenter(node);
          const dist = c.distanceTo(firstHit.entryPoint);
          if (dist <= opOuterR) {
            hitExposedCrew++;
            const tHit = T_IMPACT + 0.14 + dist * 0.18;
            applyModuleDamage(node, Math.max(40, crewMaxHp * 1.2), 'overpressure', tHit);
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
          overpressureCenter = [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z];
          overpressureRadiusM = opOuterR;
          overpressureStartTimeSec = T_IMPACT;
          overpressureBreachNode = '敞篷战斗室（无顶盖密封防护）';
        }
      } else if (heSplashPenMm > 0) {
        const splashOuterR = evalWtPointTable(
          ballistics.explosiveTables?.splash?.explosiveMassToOuterRadius,
          shell.tntEquivalentKg,
          1.8,
        );
        const blastOrigin = firstHit.entryPoint.clone().addScaledVector(firstHit.entryNormal, 0.06);
        const maxProbeDist = Math.min(2.4, Math.max(0.8, splashOuterR));
        const probeCnt = previewOnly ? 16 : 36;
        const probeDirs: THREE.Vector3[] = [dir.clone()];
        for (let i = 0; i < probeCnt; i++) {
          const phi = Math.acos(1 - (2 * (i + 0.5)) / probeCnt);
          const theta = Math.PI * (1 + Math.sqrt(5)) * i;
          probeDirs.push(
            new THREE.Vector3(
              Math.sin(phi) * Math.cos(theta),
              Math.cos(phi),
              Math.sin(phi) * Math.sin(theta),
            ).normalize(),
          );
        }

        let breached = false;
        let breachPoint: THREE.Vector3 = firstHit.entryPoint.clone();
        let breachTargetPoint: THREE.Vector3 = firstHit.entryPoint.clone();
        let breachPlateMeta: DmNodeMeta | null = null;

        for (const sdir of probeDirs) {
          const sh = traceSolidIntervals(blastOrigin, sdir, activeEntries, maxProbeDist, false);
          if (sh.length === 0) continue;

          let remSplashPen = -1;
          let lastBreachedPlate: DmNodeMeta | null = null;
          let lastBreachedExit: THREE.Vector3 | null = null;

          for (const h of sh) {
            if (h.meta.category === 'helper') continue;
            if (remSplashPen < 0) {
              const atten = Math.max(0.25, 1 - h.entryDist / Math.max(1.2, splashOuterR * 1.4));
              remSplashPen = heSplashPenMm * atten;
            }
            if (isArmorPlate(h.meta)) {
              const plateExpEff = h.meta.thicknessMm * (h.meta.explosionArmorQuality || 1.0);
              remSplashPen -= plateExpEff;
              if (remSplashPen < 0) break;
              lastBreachedPlate = h.meta;
              lastBreachedExit = h.exitPoint.clone();
              continue;
            }
            if (isClosedCompartmentPart(h.meta) && remSplashPen >= 0) {
              breached = true;
              breachPlateMeta = lastBreachedPlate ?? h.meta;
              breachPoint = lastBreachedExit ?? h.entryPoint.clone();
              breachTargetPoint = h.entryPoint.clone();
              if (lastBreachedPlate && isFirewallNode(lastBreachedPlate.name)) {
                breachedFirewalls.add(lastBreachedPlate.name);
              }
              break;
            }
          }
          if (breached) break;
        }

        if (breached) {
          let opCrewHit = 0;
          for (const node of Object.values(dmData.nodes)) {
            if (emptyAmmoNodes?.has(node.name)) continue;
            if (node.category !== 'crew' || node.pressureDamageMult <= 0) continue;
            const c = getEntryWorldCenter(node);
            const dist = c.distanceTo(firstHit.entryPoint);
            if (dist <= opOuterR && (isClosedCompartmentPart(node) || !isBlockedByFirewall(breachPoint, c))) {
              opCrewHit++;
              const tHit = T_IMPACT + 0.16 + dist * 0.18;
              applyModuleDamage(node, Math.max(40, crewMaxHp * 1.2), 'overpressure', tHit);
              rays.push({
                from: [breachPoint.x, breachPoint.y, breachPoint.z],
                to: [c.x, c.y, c.z],
                kind: 'overpressure',
                startTimeSec: T_IMPACT + 0.06,
                endTimeSec: tHit,
              });
            }
          }
          if (opCrewHit > 0) {
            overpressureTriggered = true;
            overpressureCenter = [firstHit.entryPoint.x, firstHit.entryPoint.y, firstHit.entryPoint.z];
            overpressureRadiusM = opOuterR;
            overpressureStartTimeSec = T_IMPACT;
            overpressureBreachNode = breachPlateMeta
              ? `${breachPlateMeta.labelZh} (${breachPlateMeta.thicknessMm}mm)`
              : '爆炸冲击波侵入战斗室';
            rays.push({
              from: [blastOrigin.x, blastOrigin.y, blastOrigin.z],
              to: [breachTargetPoint.x, breachTargetPoint.y, breachTargetPoint.z],
              kind: 'overpressure',
              startTimeSec: T_IMPACT,
              endTimeSec: T_IMPACT + 0.24,
            });
          }
        }
      }
    }

      // APHE Internal Explosive Detonation + Exact Shatter Absorption + Official PressureDamage Check!
      if (fuseArmed && fuseArmPoint && !didRicochet) {
        apheDetonated = true;
        const lastProjDist = Math.max(0, lastPoint.clone().sub(fuseArmPoint).dot(dir));
        const actualFuseDist = remPen <= 2 ? Math.min(fuseDist, lastProjDist) : fuseDist;
        const detPt = fuseArmPoint.clone().addScaledVector(dir, Math.max(0.12, actualFuseDist));
        detPt.x = clamp(detPt.x, liveBbox[0] + 0.16, liveBbox[3] - 0.16);
        detPt.y = clamp(detPt.y, liveBbox[1] + 0.22, liveBbox[4] - 0.16);
        detPt.z = clamp(detPt.z, liveBbox[2] + 0.16, liveBbox[5] - 0.16);
        apheDetonationPoint = [detPt.x, detPt.y, detPt.z];

      const flyFrom = lastProjDist < actualFuseDist ? lastPoint : fuseArmPoint;
      const flyDist = flyFrom.distanceTo(detPt);
      const curSpeed = computeSpeedRatio(remPen);
      const flyDt = Math.max(0.12, (flyDist * 0.38) / Math.max(0.28, curSpeed));
      const detTime =
        lastProjDist < actualFuseDist
          ? curTime + flyDt
          : Math.max(fuseArmTime + 0.12, curTime);
      apheDetonationTimeSec = detTime;

      if (flyDist > 0.015 && lastProjDist < actualFuseDist) {
        rays.push({
          from: [flyFrom.x, flyFrom.y, flyFrom.z],
          to: [detPt.x, detPt.y, detPt.z],
          kind: 'penetrating',
          startTimeSec: curTime,
          endTimeSec: detTime,
          lengthScaleStart: 1.0,
          lengthScaleEnd: 1.0,
          speedRatio: curSpeed,
        });
      }

      const apheTbl = ballistics.explosiveTables?.shatters?.aphe_sc;
      const burstRadius = Math.min(
        3.6,
        evalWtPointTable(
          apheTbl?.explosiveMassToRadius,
          shell.tntEquivalentKg,
          1.8 + shell.tntEquivalentKg * 5,
        ),
      );
      const burstPen = evalWtPointTable(apheTbl?.explosiveMassToPenetration, shell.tntEquivalentKg, 10);
      const burstDmg = evalWtPointTable(apheTbl?.explosiveMassToDamage, shell.tntEquivalentKg, 14);
      const totalBodyShatters = evalWtPointTable(
        apheTbl?.bodyMassToShattersCount,
        Math.max(0.5, shell.massKg),
        120,
      );
      const burstRays = previewOnly ? 20 : 56;
      const burstWeight = Math.min(2.1, 1.0 + Math.sqrt(Math.max(0, totalBodyShatters / burstRays - 1)) * 0.65);

      const deadPartsBeforeAphe = new Set<string>();
      for (const [partName, rec] of hpState.entries()) {
        if (rec.hp <= 0.1) deadPartsBeforeAphe.add(partName);
      }

      let apheHitClosedPart = false;
      for (let b = 0; b < burstRays; b++) {
        const phi = Math.acos(1 - (2 * (b + 0.5)) / burstRays);
        const theta = Math.PI * (1 + Math.sqrt(5)) * b;
        // Slightly bias APHE shrapnel forward along residual projectile momentum
        const bDir = new THREE.Vector3(
          Math.sin(phi) * Math.cos(theta),
          Math.cos(phi),
          Math.sin(phi) * Math.sin(theta),
        )
          .addScaledVector(dir, 0.2)
          .normalize();

        const { endPt: bEnd, hitClosedPart } = traceFragmentRay(
          detPt,
          bDir,
          burstRadius,
          burstPen,
          burstDmg * burstWeight,
          'aphe_burst',
          detTime,
          fragSpeedScale,
          1.0,
          1.0,
          deadPartsBeforeAphe,
        );
        if (hitClosedPart) apheHitClosedPart = true;

        const rayLen = detPt.distanceTo(bEnd);
        rays.push({
          from: [detPt.x, detPt.y, detPt.z],
          to: [bEnd.x, bEnd.y, bEnd.z],
          kind: 'aphe',
          startTimeSec: detTime,
          endTimeSec: detTime + Math.max(0.28, (rayLen * 0.52) / fragSpeedScale),
        });
      }

      // Also check direct close-range blast wave shock on closedCompartmentParts (within 0.65m without thick firewall)
      if (!apheHitClosedPart && shell.hasPressureDamage === true) {
        for (const node of Object.values(dmData.nodes)) {
          if (emptyAmmoNodes?.has(node.name)) continue;
          if (!isClosedCompartmentPart(node)) continue;
          const c = getEntryWorldCenter(node);
          if (c.distanceTo(detPt) <= 0.65 && !isBlockedByFirewall(detPt, c)) {
            const dealt = applyModuleDamage(
              node,
              15 * (node.explosionDamageMult ?? 1.0),
              'aphe_burst',
              detTime + 0.06,
            );
            if (dealt >= 1.0) {
              apheHitClosedPart = true;
              break;
            }
          }
        }
      }

      // Official War Thunder APHE Overpressure trigger:
      // Requires shell.hasPressureDamage === true AND (>=1.0 dmg to closedCompartmentParts OR open-top)
      if (shell.hasPressureDamage === true && (apheHitClosedPart || dmData.isOpenTop)) {
        const pressureBlock = dmData.isOpenTop
          ? ballistics.explosiveTables?.pressureOpen
          : ballistics.explosiveTables?.pressure;
        const tableOuterR = pressureBlock
          ? evalWtPointTable(pressureBlock.explosiveMassToOuterRadius, shell.tntEquivalentKg, 2.2)
          : opOuterR;
        const effectiveOuterR = dmData.isOpenTop
          ? Math.max(1.5, tableOuterR, opOuterR)
          : Math.max(2.2, tableOuterR, opOuterR);

        let opCrewHit = 0;
        for (const node of Object.values(dmData.nodes)) {
          if (emptyAmmoNodes?.has(node.name)) continue;
          if (node.category !== 'crew' || node.pressureDamageMult <= 0) continue;
          const c = getEntryWorldCenter(node);
          const dist = c.distanceTo(detPt);
          if (dist <= effectiveOuterR && !isBlockedByFirewall(detPt, c)) {
            opCrewHit++;
            const tHit = detTime + dist * 0.18;
            applyModuleDamage(node, Math.max(40, crewMaxHp * 1.2), 'overpressure', tHit);
            rays.push({
              from: [detPt.x, detPt.y, detPt.z],
              to: [c.x, c.y, c.z],
              kind: 'overpressure',
              startTimeSec: detTime,
              endTimeSec: tHit,
            });
          }
        }

        if (opCrewHit > 0) {
          overpressureTriggered = true;
          overpressureCenter = [detPt.x, detPt.y, detPt.z];
          overpressureRadiusM = Number(effectiveOuterR.toFixed(2));
          overpressureStartTimeSec = detTime;
          overpressureBreachNode = 'APHE 装药车内引爆触发超压';
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Fire Probability Calculation & Calibrated Fuel Explosion Simulation
  // Strictly uses damagemodel.blk: fuelExplosionRangeK, fuelExplosionHitPowerK,
  // fuelExplosionArmorPowerK + exact 3D armor bulkhead barrier tracing.
  // ---------------------------------------------------------------------------
  /**
   * Trace armor bulkheads between a detonating fuel tank and a target point,
   * summing effective explosion-resistant thickness (thicknessMm * explosionArmorQuality).
   * Unlike the high-explosive overpressure check (>=10mm / >=25mm), fuel blasts have
   * official armorPower = hp * fuelExplosionArmorPowerK (~3.75mm exterior / 6.0mm interior),
   * so 9mm M1A2 hull fuel cell walls & 10mm engine firewalls completely block fuel blasts
   * while 5mm thin bulkheads (e.g. Tiger H1 / M44) are breached with attenuation.
   */
  const computeFuelBlastBarrierEffMm = (
    fromCenter: THREE.Vector3,
    toPt: THREE.Vector3,
    sourceFuelNodeName: string,
  ): number => {
    const delta = toPt.clone().sub(fromCenter);
    const dist = delta.length();
    if (dist < 0.04) return 0;
    const probeDir = delta.divideScalar(dist);
    const hits = traceSolidIntervals(fromCenter, probeDir, shatterEntries, dist - 0.03, true);
    let barrierEffMm = 0;
    for (const h of hits) {
      if (h.entryDist < 0.015) continue;
      if (h.meta.name === sourceFuelNodeName) continue;
      if (isArmorPlate(h.meta) && h.meta.thicknessMm > 0) {
        barrierEffMm += h.meta.thicknessMm * (h.meta.explosionArmorQuality || 1.0);
      }
    }
    return barrierEffMm;
  };

  const fireRisks: FireRiskReport[] = [];
  let totalFireSurvival = 1.0;
  let totalFuelExplSurvival = 1.0;
  let fireTriggered = false;
  let fuelExplosionTriggered = false;
  let fuelExplosionBlockedByArmor = false;
  let fuelExplosionPoint: [number, number, number] | undefined;
  let fuelExplosionTimeSec: number | undefined;
  let fuelExplosionTriggerPartLabel: string | undefined;

  const fuelParams = ballistics.fuelExplosionParams;
  const fuelRangeKMin = fuelParams?.rangeK?.[0] ?? 0.15;
  const fuelRangeKMax = fuelParams?.rangeK?.[1] ?? 0.3;
  const fuelHitPowerK = fuelParams?.hitPowerK ?? 0.55;
  const fuelArmorPowerK = fuelParams?.armorPowerK ?? 0.015;

  const triggeredFuelBlasts: {
    meta: DmNodeMeta;
    center: THREE.Vector3;
    timeSec: number;
    riskReport: FireRiskReport;
  }[] = [];

  for (const accum of fireAccumMap.values()) {
    const effects = findDamageEffectsForPart(accum.meta.name, accum.meta, dmData, ballistics);
    const rec = hpState.get(accum.meta.name);
    const partHp = rec ? rec.hp : accum.meta.hp;

    let survivalFire = accum.survivalFire;
    let survivalExpl = accum.survivalExpl;
    let onKillFireProb = 0;

    if (effects) {
      // Cumulative fragment cluster threshold stepping (apply each newly crossed tier ONCE)
      const matchingOnHit = selectOnHitRulesForDamageType(effects.onHit, accum.dominantDamageType)
        .filter(
          (r) =>
            r.damageMin > accum.highestSingleTierMin &&
            r.damageMin <= accum.totalDamage &&
            (accum.meta.category !== 'fuel' || accum.totalDamage >= selfSealMinFuelDmg),
        )
        .sort((a, b) => a.damageMin - b.damageMin);

      const seenTiers = new Set<number>();
      for (const tierRule of matchingOnHit) {
        if (seenTiers.has(tierRule.damageMin)) continue;
        seenTiers.add(tierRule.damageMin);
        const pTierFire = clamp((tierRule.fire || 0) * accum.cumulFireMult, 0, 1);
        const pTierExpl =
          accum.meta.category === 'fuel'
            ? clamp((tierRule.expl || 0) * accum.cumulExplMult, 0, 1)
            : 0;
        survivalFire *= 1 - pTierFire;
        survivalExpl *= 1 - pTierExpl;
      }

      // On-Kill rule applied ONCE when part is destroyed
      if (partHp <= 0.1) {
        const killRule = selectOnKillRule(effects.onKill, accum.dominantDamageType);
        if (killRule) {
          onKillFireProb = clamp(killRule.fire || 0, 0, 1);
          const pKillExpl =
            accum.meta.category === 'fuel' ? clamp(killRule.expl || 0, 0, 1) : 0;
          survivalFire *= 1 - onKillFireProb;
          survivalExpl *= 1 - pKillExpl;
        }
      }
    }

    const fireProtHp = accum.meta.fireProtectionHp ?? 5.0;
    const fireProb =
      accum.totalDamage < fireProtHp ? 0 : Number(clamp(1 - survivalFire, 0, 1).toFixed(4));
    const fuelExplProb =
      accum.meta.category === 'fuel' && accum.totalDamage >= selfSealMinFuelDmg
        ? Number(clamp(1 - survivalExpl, 0, 1).toFixed(4))
        : 0;

    const partTriggeredFire = fireProb >= 0.35 || (partHp <= 0.1 && onKillFireProb > 0);
    const partReachedExplThreshold =
      accum.meta.category === 'fuel' &&
      (fuelExplProb >= 0.25 || (partHp <= 0.1 && fuelExplProb > 0));

    if (partTriggeredFire) fireTriggered = true;

    totalFireSurvival *= 1 - fireProb;
    if (accum.meta.category === 'fuel') {
      totalFuelExplSurvival *= 1 - fuelExplProb;
    }

    const riskReport: FireRiskReport = {
      nodeName: accum.meta.name,
      labelZh: accum.meta.labelZh,
      category: accum.meta.category,
      isExternalFuel: Boolean(accum.meta.isExternalFuel),
      fuelInHullInterior: accum.meta.fuelInHullInterior,
      fireParamsPreset: accum.meta.fireParamsPreset ?? null,
      fireProb,
      fuelExplProb,
      triggeredFire: partTriggeredFire,
      triggeredFuelExpl: false,
      worldCenter: [accum.worldCenter.x, accum.worldCenter.y, accum.worldCenter.z],
      hitTimeSec: Number(accum.hitTimeSec.toFixed(3)),
    };
    fireRisks.push(riskReport);

    if (partReachedExplThreshold) {
      const blastT = Math.max(T_IMPACT + 0.08, accum.hitTimeSec + 0.08);
      triggeredFuelBlasts.push({
        meta: accum.meta,
        center: accum.worldCenter,
        timeSec: blastT,
        riskReport,
      });
    }
  }

  // Apply Calibrated Fuel Explosion Blast Damage to unshielded crew within official range:
  // - Distance measured from exploding fuel tank center (not inflated AABB box surface)
  // - Steep quadratic falloff outside rInner (rather than flat linear reach)
  // - Non-stacking: each crew member receives only the single strongest fuel blast (no multi-tank sum)
  let fuelBlastHitCrewCount = 0;
  let fuelBlastTotalCrewDamage = 0;
  if (triggeredFuelBlasts.length > 0) {
    const crewNodes = Object.values(dmData.nodes).filter(
      (n) => n.category === 'crew' && n.pressureDamageMult > 0 && !emptyAmmoNodes?.has(n.name),
    );

    const bestBlastPerCrew = new Map<
      string,
      {
        node: DmNodeMeta;
        crewCenter: THREE.Vector3;
        blast: (typeof triggeredFuelBlasts)[number];
        dmg: number;
        tHit: number;
      }
    >();

    for (const blast of triggeredFuelBlasts) {
      const fuelPower = Math.max(100, blast.meta.hp || 250);
      const scale = Math.cbrt(fuelPower);
      const rInner = Math.max(0.45, fuelRangeKMin * scale);
      const rOuter = Math.max(rInner + 0.35, fuelRangeKMax * scale);
      const hitPower = fuelPower * fuelHitPowerK;
      const armorPowerMm = fuelPower * fuelArmorPowerK;

      let thisBlastCrewDmg = 0;
      let anyBlockedByArmor = false;
      let anyUnblockedCrewInRange = false;

      for (const node of crewNodes) {
        const crewCenter = getEntryWorldCenter(node);
        const distCenter = crewCenter.distanceTo(blast.center);
        if (distCenter >= rOuter) continue;

        const barrierEffMm = computeFuelBlastBarrierEffMm(blast.center, crewCenter, blast.meta.name);
        if (barrierEffMm >= armorPowerMm) {
          anyBlockedByArmor = true;
          continue;
        }

        anyUnblockedCrewInRange = true;
        const falloffT = clamp((rOuter - distCenter) / (rOuter - rInner), 0, 1);
        const distFalloff = distCenter <= rInner ? 1.0 : falloffT * falloffT;
        const barrierRetention =
          barrierEffMm > 0 ? clamp(1.0 - barrierEffMm / armorPowerMm, 0.05, 1.0) : 1.0;
        const blastDmg = hitPower * distFalloff * barrierRetention * (node.explosionDamageMult ?? 1.0);

        if (blastDmg >= 1.0) {
          const tHit = blast.timeSec + 0.08 + distCenter * 0.12;
          thisBlastCrewDmg = Math.max(thisBlastCrewDmg, blastDmg);
          const prev = bestBlastPerCrew.get(node.name);
          if (!prev || blastDmg > prev.dmg) {
            bestBlastPerCrew.set(node.name, { node, crewCenter, blast, dmg: blastDmg, tHit });
          }
        }
      }

      blast.riskReport.blastCrewDamage = Math.round(thisBlastCrewDmg);
      if (thisBlastCrewDmg > 0) {
        blast.riskReport.triggeredFuelExpl = true;
        blast.riskReport.blockedByArmor = false;
        if (!fuelExplosionTriggered || blast.timeSec < (fuelExplosionTimeSec ?? Infinity)) {
          fuelExplosionTriggered = true;
          fuelExplosionPoint = [blast.center.x, blast.center.y, blast.center.z];
          fuelExplosionTimeSec = Number(blast.timeSec.toFixed(3));
          fuelExplosionTriggerPartLabel = blast.meta.labelZh;
        }
      } else if (!anyUnblockedCrewInRange && anyBlockedByArmor) {
        // Fuel tank detonated/deflagrated inside an armored cell (e.g. M1A2 9mm front fuel box / 10mm engine firewall)
        blast.riskReport.triggeredFuelExpl = false;
        blast.riskReport.blockedByArmor = true;
        fuelExplosionBlockedByArmor = true;
      }
    }

    for (const hit of bestBlastPerCrew.values()) {
      applyModuleDamage(hit.node, hit.dmg, 'fuel_explosion', hit.tHit);
      fuelBlastTotalCrewDamage += hit.dmg;
      fuelBlastHitCrewCount++;
      rays.push({
        from: [hit.blast.center.x, hit.blast.center.y, hit.blast.center.z],
        to: [hit.crewCenter.x, hit.crewCenter.y, hit.crewCenter.z],
        kind: 'overpressure',
        startTimeSec: hit.blast.timeSec,
        endTimeSec: hit.tHit,
      });
    }
  }

  fireRisks.sort(
    (a, b) =>
      Number(b.triggeredFuelExpl) - Number(a.triggeredFuelExpl) ||
      Number(b.triggeredFire) - Number(a.triggeredFire) ||
      b.fuelExplProb - a.fuelExplProb ||
      b.fireProb - a.fireProb,
  );

  const fireProbability = Number(clamp(1 - totalFireSurvival, 0, 1).toFixed(4));
  const fuelExplosionProbability = Number(clamp(1 - totalFuelExplSurvival, 0, 1).toFixed(4));

  // Assemble damaged module reports
  const damagedModules: DamagedModuleReport[] = [];
  let crewKnockedOut = 0;
  const destroyedAmmoNodes: DmNodeMeta[] = [];

  for (const rec of hpState.values()) {
    const dealt = Math.round(rec.maxHp - rec.hp);
    if (dealt <= 0) continue;
    const ratio = rec.hp / Math.max(1, rec.maxHp);
    const status: DamagedModuleReport['status'] =
      rec.hp <= 0.1 ? 'destroyed' : ratio < 0.45 ? 'critical' : 'damaged';
    if (rec.meta.category === 'crew' && status === 'destroyed') crewKnockedOut++;
    if (rec.meta.category === 'ammo' && status === 'destroyed') destroyedAmmoNodes.push(rec.meta);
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

  // ---------------------------------------------------------------------------
  // Exact War Thunder Protected Ammo Compartment (Blowout Panels / firewall_armor_*)
  // ---------------------------------------------------------------------------
  const ammoSlotByNode = new Map<string, AmmoRackSlot>();
  if (dmData.ammoConfig?.slots) {
    for (const slot of dmData.ammoConfig.slots) {
      ammoSlotByNode.set(slot.nodeName, slot);
      if (slot.chargeNodeName) {
        ammoSlotByNode.set(slot.chargeNodeName, slot);
      }
    }
  }

  const isFirewallBreached = (fwName: string): boolean => {
    if (breachedFirewalls.has(fwName)) return true;
    if (layersHit.some((l) => l.node.name === fwName && l.penetrated)) return true;
    const fwRec = hpState.get(fwName);
    if (fwRec && fwRec.hp <= 0.1) return true;
    return false;
  };

  let fatalAmmoUnprotected = false;
  let fatalAmmoFirewallBreached = false;
  let breachedFirewallLabels: string[] = [];
  let fatalAmmoExplosiveBreach = false;
  let detTntKgUsed = 0;
  let ammoBlowoutTriggered = false;
  let ammoBlowoutDetailZh: string | undefined;

  if (destroyedAmmoNodes.length > 0) {
    const loadedExplosiveTntKg = Math.max(0, options?.loadedExplosiveTntKg ?? 0);
    const loadedExplosiveShellCount = Math.max(0, options?.loadedExplosiveShellCount ?? 0);
    const avgSingleTnt =
      loadedExplosiveShellCount > 0 ? loadedExplosiveTntKg / loadedExplosiveShellCount : 0;
    // Official ammoStowageDetonatePortion ≈ 0.25; 1-2 shells below 4.39kg each won't breach 38.48mm firewall
    const detTnt = Math.max(
      loadedExplosiveTntKg * 0.25,
      loadedExplosiveShellCount > 0 && loadedExplosiveShellCount <= 2 ? avgSingleTnt : 0,
    );

    for (const ammoNode of destroyedAmmoNodes) {
      const slot = ammoSlotByNode.get(ammoNode.name);
      if (!slot || slot.fatalExplosion !== false) {
        // Unprotected ammo rack (e.g. Tiger H1, M44) -> immediate fatal ammo detonation
        fatalAmmoUnprotected = true;
        break;
      }

      // Protected blowout ammo compartment (fatalExplosion === false, e.g. M1A2 turret/hull bustle)
      let requiredFirewalls: string[] = [];
      if (ammoNode.name.includes('ammo_turret')) {
        requiredFirewalls = ['firewall_armor_01_dm'];
      } else if (ammoNode.name.includes('ammo_body')) {
        requiredFirewalls = ['firewall_armor_02_dm', 'firewall_armor_03_dm'];
      } else {
        requiredFirewalls = Array.from(breachedFirewalls);
      }

      const hitBrokenFws = requiredFirewalls.filter((fw) => isFirewallBreached(fw));
      if (hitBrokenFws.length > 0) {
        fatalAmmoFirewallBreached = true;
        breachedFirewallLabels = hitBrokenFws;
      } else if (loadedExplosiveShellCount > 0 && detTnt >= 4.39) {
        fatalAmmoExplosiveBreach = true;
        detTntKgUsed = detTnt;
      } else {
        ammoBlowoutTriggered = true;
        ammoBlowoutDetailZh = '防护弹药隔舱完整，弹药泄压起火未危及车组成员';
      }
    }

    // Any fatal ammo trigger overrides safe blowout
    if (fatalAmmoUnprotected || fatalAmmoFirewallBreached || fatalAmmoExplosiveBreach) {
      ammoBlowoutTriggered = false;
      ammoBlowoutDetailZh = undefined;
    }
  }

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
  } else if (fatalAmmoUnprotected) {
    outcome = 'destroyed_ammo';
    outcomeTitleZh = '弹药殉爆';
    outcomeDetailZh = `击穿装甲并引爆车内弹药架（${crewKnockedOut}/${totalCrew} 乘员昏迷）`;
  } else if (fatalAmmoFirewallBreached) {
    outcome = 'destroyed_ammo';
    outcomeTitleZh = '弹药殉爆 (隔舱隔板已被击穿)';
    outcomeDetailZh = `防爆隔板（${breachedFirewallLabels.join(' / ')}）被击穿导致泄压失效，火焰与冲击波灌入战斗室引发致命殉爆`;
  } else if (fatalAmmoExplosiveBreach) {
    outcome = 'destroyed_ammo';
    outcomeTitleZh = '弹药殉爆 (高爆装药击穿隔板)';
    outcomeDetailZh = `隔舱内大量高爆战斗部殉爆（估算同时起爆 ${detTntKgUsed.toFixed(2)}kg TNT ≥ 4.39kg），冲击波穿破防爆隔板引发致命殉爆`;
  } else if (
    fuelExplosionTriggered &&
    fuelBlastHitCrewCount > 0 &&
    crewKnockedOut >= Math.max(1, totalCrew - 1)
  ) {
    outcome = 'destroyed_fuel';
    outcomeTitleZh = '燃油爆炸击毁';
    outcomeDetailZh = `命中${fuelExplosionTriggerPartLabel ?? '油箱'}引发油箱爆燃爆炸（燃油爆炸概率 ${Math.round(fuelExplosionProbability * 100)}%，总乘员伤害 ${Math.round(fuelBlastTotalCrewDamage)}），爆轰冲击波波及战斗室（${crewKnockedOut}/${totalCrew} 乘员昏迷）`;
  } else if (crewKnockedOut >= Math.max(1, totalCrew - 1)) {
    outcome = 'destroyed_crew';
    outcomeTitleZh = '车组全灭';
    outcomeDetailZh = `击穿装甲并导致 ${crewKnockedOut}/${totalCrew} 名乘员丧失战斗力`;
  } else if (ammoBlowoutTriggered) {
    outcome = 'ammo_blowout';
    outcomeTitleZh = '弹药泄压起火 (隔舱生效)';
    outcomeDetailZh = ammoBlowoutDetailZh ?? '防护弹药隔舱完整，弹药泄压起火未危及车组成员';
  } else if (penetratedMainArmor || damagedModules.length > 0) {
    outcome = 'penetrated';
    outcomeTitleZh = '能够击穿';
    if (fuelExplosionTriggered && fuelBlastHitCrewCount > 0) {
      outcomeDetailZh = `击穿装甲并引发${fuelExplosionTriggerPartLabel ?? '油箱'}爆燃，波及 ${fuelBlastHitCrewCount} 名乘员（${crewKnockedOut}/${totalCrew} 乘员昏迷，车组仍可作战）`;
    } else if (fuelExplosionBlockedByArmor) {
      outcomeDetailZh = `击穿装甲，命中 ${damagedModules.length} 个内部模块（油箱爆燃被装甲隔板阻挡，未危及战斗室乘员）`;
    } else {
      outcomeDetailZh =
        damagedModules.length > 0
          ? `击穿装甲，命中 ${damagedModules.length} 个内部模块（${crewKnockedOut} 名乘员昏迷）`
          : '击穿装甲，未命中关键内部模块';
    }
  } else {
    outcome = 'non_penetration';
    outcomeTitleZh = '无法击穿';
    const stoppedLayer = layersHit[layersHit.length - 1];
    outcomeDetailZh = stoppedLayer
      ? `在「${stoppedLayer.node.labelZh}」受阻（等效 ${stoppedLayer.effectiveMm}mm > 剩余穿深 ${stoppedLayer.penBeforeMm}mm）`
      : '装甲抵御本次射击';
  }

  let maxTime = 1.9;
  for (const r of rays) maxTime = Math.max(maxTime, r.endTimeSec);
  if (overpressureTriggered && overpressureStartTimeSec !== undefined) {
    maxTime = Math.max(maxTime, overpressureStartTimeSec + 1.65);
  }
  if (fuelExplosionTriggered && fuelExplosionTimeSec !== undefined) {
    maxTime = Math.max(maxTime, fuelExplosionTimeSec + 1.55);
  } else if (fireTriggered) {
    maxTime = Math.max(maxTime, T_IMPACT + 1.6);
  }
  const totalAnimDurationSec = Number((maxTime + 0.45).toFixed(2));

  for (const l of layersHit) {
    const nl = l.node.name.toLowerCase();
    const isCosmeticExternal =
      nl.startsWith('ex_decor_') || nl.startsWith('track_') || nl.startsWith('wheel_');
    if (l.node.isEra === true || (isArmorPlate(l.node) && !isCosmeticExternal)) {
      touchedArmorSet.add(l.node.name);
    }
  }
  for (const imp of eraImpacts) {
    touchedArmorSet.add(imp.nodeName);
  }

  return {
    id: previewOnly ? 0 : shotCounter++,
    timestamp: Date.now(),
    shell,
    distanceM,
    impactSpeedMs: Math.round(impactSpeedMs),
    initialPenMm,
    heSplashPenMm,
    impactTimeSec: T_IMPACT,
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
    overpressureStartTimeSec,
    overpressureBreachNode,
    spallWavesCount,
    crewMaxHp,
    ammoBlowoutTriggered: ammoBlowoutTriggered || undefined,
    ammoBlowoutDetailZh,
    damagedModules,
    crewKnockedOut,
    totalCrew,
    rays,
    totalAnimDurationSec,
    fireProbability,
    fuelExplosionProbability,
    fireTriggered,
    fuelExplosionTriggered,
    fuelExplosionBlockedByArmor: fuelExplosionBlockedByArmor || undefined,
    fuelExplosionPoint,
    fuelExplosionTimeSec,
    fireRisks,
    eraImpacts: eraImpacts.length > 0 ? eraImpacts : undefined,
    spallLinerAbsorbedCount,
    spallLinerHitNodes: spallLinerHitSet.size > 0 ? Array.from(spallLinerHitSet) : undefined,
    touchedArmorNodes: touchedArmorSet.size > 0 ? Array.from(touchedArmorSet) : undefined,
  };
}
