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
  secondaryShatterEffectiveThicknessMax?: number | null;
  hp: number;
  armorQuality: number;
  genericArmorQuality: number;
  cumulativeArmorQuality: number;
  explosionArmorQuality: number;
  secondaryShatterArmorQuality?: number;
  restrainDamage: number;
  stopChanceOnDeadPart: number;
  ignoreSolidDimension?: boolean;
  ricochetAngle: number;
  allowRicochet?: boolean;
  createSecondaryShatters: boolean;
  hidableInViewer: boolean;
  pressureDamageMult: number;
  genericDamageMult: number;
  cumulativeDamageMult?: number;
  explosionDamageMult?: number;
  shatterDamageMult?: number;
  triCount: number;
  bbox: [number, number, number, number, number, number];
}

export interface AmmoRackSlot {
  nodeName: string;
  chargeNodeName?: string;
  capacity: number;
  stageIndex: number;
  firstStage: boolean;
  fatalExplosion: boolean;
  fatalFire: boolean;
}

export interface VehicleAmmoConfigMeta {
  weaponId: string;
  maxAmmo: number;
  recommendedAmmo: number;
  removeLoadedAmmo: boolean;
  isTwoPiece: boolean;
  slots: AmmoRackSlot[];
}

export type XrayFilterKey =
  | 'armor_modules'
  | 'spall_liner'
  | 'weapons'
  | 'autoloader'
  | 'ammo'
  | 'powerplant'
  | 'crew'
  | 'fuel'
  | 'optics'
  | 'aiming_drives'
  | 'electronics';

export const XRAY_FILTER_ITEMS: { key: XrayFilterKey; labelZh: string }[] = [
  { key: 'armor_modules', labelZh: '装甲模块' },
  { key: 'spall_liner', labelZh: '防崩落衬层' },
  { key: 'weapons', labelZh: '武器系统' },
  { key: 'autoloader', labelZh: '装弹机' },
  { key: 'ammo', labelZh: '弹药' },
  { key: 'powerplant', labelZh: '动力装置' },
  { key: 'crew', labelZh: '车组成员' },
  { key: 'fuel', labelZh: '燃料' },
  { key: 'optics', labelZh: '观瞄与传感器' },
  { key: 'aiming_drives', labelZh: '武器瞄准机构' },
  { key: 'electronics', labelZh: '电子设备' },
];

export type CrewQualification = 'basic' | 'expert' | 'ace';

export interface CrewVitalityConfig {
  level: number; // 0..5 (0.5 step)
  qualification: CrewQualification; // basic(+0) | expert(+3) | ace(+5)
}

export interface CustomShotAngleConfig {
  enabled: boolean;
  azimuthDeg: number;   // -180..180 (0=正前, 90=右侧, -90=左侧, 180=正后)
  elevationDeg: number; // -45..85 (正值=俯射, 负值=仰射)
}

export interface SimulationOptions {
  crewVitality?: CrewVitalityConfig;
  emptyAmmoNodes?: Set<string>;
  /** 当前弹药配置中携带的高爆战斗部炮弹（HE/HEAT/HESH）数量与总TNT当量(kg)，用于防护弹药隔舱判定 */
  loadedExplosiveShellCount?: number;
  loadedExplosiveTntKg?: number;
}

export interface ProtectionMapStatus {
  active: boolean;
  computing: boolean;
  progress: number; // 0..1
  greenRatio: number;
  yellowRatio: number;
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
  closedCompartmentParts?: string[];
  ammoConfig?: VehicleAmmoConfigMeta;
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

export interface ShellShatterSegment {
  angles: [number, number];
  countPortion: number;
  radiusScale: number;
  penetrationScale: number;
  damageScale: number;
}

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
  hasPressureDamage?: boolean;
  explodeArmorPowerMm: number;
  explodeRadiusM: [number, number];
  fuseDelayDistM: number;
  explodeThresholdMm: number;
  cumulativePenMm: number;
  cumulativeDistM: number;
  cumulativeDamage?: number;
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
  useRealShatters?: boolean;
  shatterCountPortion?: number;
  shatterSegments?: ShellShatterSegment[];
  breachConeAngleDeg?: number;
  modelName?: string;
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
  damageModelParams?: {
    armorFragmentsThicknessThreshold: number;
    armorFragmentsPierceThreshold: number;
    shatterProbeDist: number;
    minSecondaryShatterAngleFromArmor: number;
    maxShatterEffectiveMult: number;
    armorDensity: number;
    armorResistance: number;
  };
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
  | 'ammo_blowout'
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
  lengthScaleStart?: number;
  lengthScaleEnd?: number;
  speedRatio?: number;
  spallWaveIndex?: number;
}

export interface ShotSimulationResult {
  id: number;
  timestamp: number;
  shell: ShellData;
  distanceM: number;
  impactSpeedMs: number;
  initialPenMm: number;
  heSplashPenMm: number;
  impactTimeSec: number;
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
    generatedSpall?: boolean;
  }[];
  apheDetonationPoint?: [number, number, number];
  apheDetonationTimeSec?: number;
  overpressureCenter?: [number, number, number];
  overpressureRadiusM?: number;
  overpressureStartTimeSec?: number;
  overpressureBreachNode?: string;
  spallWavesCount?: number;
  crewMaxHp?: number;
  ammoBlowoutTriggered?: boolean;
  ammoBlowoutDetailZh?: string;
  damagedModules: DamagedModuleReport[];
  crewKnockedOut: number;
  totalCrew: number;
  rays: ShotRayVisual[];
  totalAnimDurationSec: number;
}
