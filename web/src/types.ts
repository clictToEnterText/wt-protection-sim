export type ViewMode = 'visual' | 'armor' | 'xray' | 'analysis';

export type NodeCategory =
  | 'armor'
  | 'composite'
  | 'external'
  | 'crew'
  | 'ammo'
  | 'fuel'
  | 'engine'
  | 'module'
  | 'gun'
  | 'helper';

export interface DmNodeMeta {
  name: string;
  labelZh: string;
  labelEn: string;
  group: string;
  category: NodeCategory;
  armorClass: string;
  armorClassZh: string;
  armorClassEn: string;
  thicknessMm: number;
  armorThroughMm: number;
  variableThickness: boolean;
  effectiveMaxMm: number | null;
  hp: number;
  armorQuality: number;
  genericArmorQuality: number;
  cumulativeArmorQuality: number;
  explosionArmorQuality: number;
  ricochetAngle: number;
  allowRicochet?: boolean;
  createSecondaryShatters: boolean;
  hidableInViewer: boolean;
  pressureDamageMult: number;
  genericDamageMult: number;
  triCount: number;
  bbox: [number, number, number, number, number, number];
}

export interface VehicleDmData {
  id: string;
  modelName: string;
  nameZh: string;
  nameEn: string;
  nation: string;
  era: string;
  massKg: number;
  vehicleType: string;
  isOpenTop: boolean;
  minRoofMm: number;
  crewCount: number;
  defaultShellId: string;
  bbox: [number, number, number, number, number, number];
  stats: {
    collision: { nodes: number; verts: number; tris: number; bytes: number };
    visual: { nodes: number; verts: number; tris: number; bytes: number };
    xray: { nodes: number; verts: number; tris: number; bytes: number };
    categories: Record<string, number>;
  };
  nodes: Record<string, DmNodeMeta>;
}

export interface VehicleManifestItem {
  id: string;
  nameZh: string;
  nameEn: string;
  nation: string;
  era: string;
  isOpenTop: boolean;
  crewCount: number;
  defaultShellId: string;
  bbox: [number, number, number, number, number, number];
}

export interface ManifestData {
  version: number;
  vehicles: VehicleManifestItem[];
  shellCount: number;
}

export type PenKind = 'aphe' | 'kinetic' | 'subcaliber' | 'apfsds' | 'heat' | 'hesh' | 'he';

export interface ShellData {
  id: string;
  bulletName: string;
  labelZh: string;
  labelEn: string;
  weaponId: string;
  weaponLabelZh: string;
  weaponLabelEn: string;
  bulletType: string;
  penKind: PenKind;
  caliberMm: number;
  damageCaliberMm: number;
  ballisticCaliberMm?: number;
  massKg: number;
  damageMassKg: number;
  speedMs: number;
  cx: number;
  explosiveType: string;
  explosiveMassKg: number;
  tntEquivalentKg: number;
  explodeArmorPowerMm: number;
  explodeRadiusM: [number, number];
  fuseDelayDistM: number;
  explodeThresholdMm: number;
  cumulativePenMm: number;
  cumulativeDistM: number;
  armorPowerTable: [number, number][];
  demarre: {
    k: number;
    speedPow: number;
    massPow: number;
    caliberPow: number;
  } | null;
  lanzOdermatt?: {
    material: string;
    workingLengthMm: number;
    density: number;
    frustumLengthMm: number;
  } | null;
  ricochetPreset: string;
  slopeEffectPreset: string;
  normalizationPreset: string;
  secondaryShattersPreset: string;
  hasShatter: boolean;
}

export interface BallisticsData {
  shells: ShellData[];
  ricochetPresets: Record<string, any>;
  slopeEffectPresets: Record<string, any>;
  secondaryShattersPresets: Record<string, any>;
  normalizationAngleModifier?: Record<string, [number, number]>;
  ricochetProbabilityModifier?: Record<string, [number, number]>;
  penetrationByExplosiveMassModifier: { mod?: [number, number][] };
  kineticEnergyToDamage: Record<string, [number, number]>;
  explosiveTables?: {
    types: Record<string, { strengthEquivalent?: number; brisanceEquivalent?: number }>;
    splash: Record<string, any>;
    pressure: Record<string, any>;
    pressureOpen: Record<string, any>;
    shatters: Record<string, any>;
  };
}

export interface HoverLayerInfo {
  node: DmNodeMeta;
  nominalMm: number;
  chordMm: number;
  isVolumetric: boolean;
  impactAngleDeg: number;
  losThicknessMm: number;
  effectiveMm: number;
  quality: number;
  ricochetProb: number;
}

export interface HoverInfo {
  screenX: number;
  screenY: number;
  worldPoint: [number, number, number];
  worldNormal: [number, number, number];
  primaryNode: DmNodeMeta;
  layers: HoverLayerInfo[];
  impactAngleDeg: number;
  attackAzimuthDeg: number;
  totalEffectiveMm: number;
  shellPenAtDistMm: number;
  heSplashPenMm: number;
  ricochetProb: number;
  expectedDamageLabels: string[];
  prediction: 'penetrate' | 'marginal' | 'ricochet' | 'non_pen' | 'overpressure';
  predictionText: string;
}

export type ShotOutcome =
  | 'destroyed_crew'
  | 'destroyed_ammo'
  | 'destroyed_overpressure'
  | 'penetrated'
  | 'ricochet'
  | 'non_penetration';

export interface DamagedModuleReport {
  node: DmNodeMeta;
  damageDealt: number;
  remainingHp: number;
  status: 'destroyed' | 'critical' | 'damaged';
  cause: 'direct' | 'spall' | 'aphe_burst' | 'overpressure';
  hitTimeSec: number;
}

export interface ShotRayVisual {
  from: [number, number, number];
  to: [number, number, number];
  kind: 'incoming' | 'penetrating' | 'ricochet' | 'spall' | 'aphe' | 'overpressure';
  startTimeSec: number;
  endTimeSec: number;
}

export interface ShotSimulationResult {
  id: number;
  timestamp: number;
  shell: ShellData;
  distanceM: number;
  impactSpeedMs: number;
  initialPenMm: number;
  heSplashPenMm: number;
  impactPoint: [number, number, number];
  impactNormal: [number, number, number];
  impactAngleDeg: number;
  attackAzimuthDeg: number;
  totalEffectiveMm: number;
  ricochetProb: number;
  outcome: ShotOutcome;
  outcomeTitleZh: string;
  outcomeDetailZh: string;
  layersHit: {
    node: DmNodeMeta;
    nominalMm: number;
    chordMm: number;
    angleDeg: number;
    effectiveMm: number;
    quality: number;
    penBeforeMm: number;
    penAfterMm: number;
    penetrated: boolean;
    ricocheted: boolean;
  }[];
  apheDetonationPoint?: [number, number, number];
  apheDetonationTimeSec?: number;
  overpressureCenter?: [number, number, number];
  overpressureRadiusM?: number;
  overpressureBreachNode?: string;
  damagedModules: DamagedModuleReport[];
  crewKnockedOut: number;
  totalCrew: number;
  rays: ShotRayVisual[];
  totalAnimDurationSec: number;
}
