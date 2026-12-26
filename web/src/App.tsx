import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Compass,
  Crosshair,
  Eye,
  Filter,
  Flame,
  Heart,
  Info,
  Layers,
  Package,
  Play,
  Radar,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldCheck,
  X,
} from 'lucide-react';
import { ProtectionScene } from './scene/ProtectionScene';
import {
  computeBasePenetrationMm,
  computeCrewMaxHp,
  computeEmptyAmmoNodes,
  computeOverpressureRadiusM,
  computePenetrationMatrix,
  getRicochetSummaryAngles,
} from './sim/ballistics';
import { XRAY_FILTER_ITEMS } from './types';
import type {
  BallisticsData,
  CrewQualification,
  CrewVitalityConfig,
  CustomShotAngleConfig,
  HoverInfo,
  InspectHoverInfo,
  ManifestData,
  ProtectionMapStatus,
  ShellData,
  ShotSimulationResult,
  TurretLimits,
  VehicleDmData,
  ViewMode,
  XrayFilterKey,
} from './types';

const PEN_KIND_DESC: Record<ShellData['penKind'], string> = {
  apfsds: 'APFSDS - 尾翼稳定脱壳穿甲弹',
  aphe: 'APCBC / APHE - 装药被帽穿甲弹',
  kinetic: 'AP - 实心穿甲弹',
  subcaliber: 'APCR / APDS - 次口径穿甲弹',
  heat: 'HEAT-FS - 尾翼稳定破甲弹',
  hesh: 'HESH - 碎甲弹',
  he: 'HE - 高爆榴弹',
};

const PEN_KIND_SHORT: Record<ShellData['penKind'], string> = {
  apfsds: 'APFSDS',
  aphe: 'APHE',
  kinetic: 'AP',
  subcaliber: 'APCR',
  heat: 'HEAT-FS',
  hesh: 'HESH',
  he: 'HE',
};

const CAUSE_LABEL = {
  direct: '弹体直射',
  spall: '二次破片',
  aphe_burst: '装药引爆',
  overpressure: '超压冲击波',
  fuel_explosion: '燃油爆炸',
};

const VIEW_MODE_TITLE_ZH: Record<ViewMode, string> = {
  visual: '外观检视',
  armor: '装甲透视',
  xray: 'X-Ray 内构',
  analysis: '防护分析',
};

const SHORT_VEHICLE_NAME: Record<string, string> = {
  germ_pzkpfw_vi_ausf_h1_tiger: '虎式 H1',
  us_m1a2_abrams: 'M1A2',
  us_m44: 'M44 敞篷',
  ussr_t_90m: 'T-90M',
};

function getEffectiveTurretBounds(
  limits: TurretLimits | undefined,
  yawDeg: number
): {
  yawMin: number;
  yawMax: number;
  pitchMin: number;
  pitchMax: number;
  basePitchMin: number;
  basePitchMax: number;
  isPitchRestricted: boolean;
} {
  const yawMin = limits?.yawMin ?? -180;
  const yawMax = limits?.yawMax ?? 180;
  const basePitchMin = limits?.pitchMin ?? -8;
  const basePitchMax = limits?.pitchMax ?? 20;
  const clampedYaw = Math.max(yawMin, Math.min(yawMax, yawDeg));

  let pitchMin = basePitchMin;
  let pitchMax = basePitchMax;

  if (limits?.limitsTable && limits.limitsTable.length > 0) {
    const matched = limits.limitsTable.filter((row) => {
      const lo = Math.min(row[0], row[1]);
      const hi = Math.max(row[0], row[1]);
      return clampedYaw >= lo - 1e-4 && clampedYaw <= hi + 1e-4;
    });
    if (matched.length > 0) {
      const candMin = Math.max(...matched.map((r) => r[2]));
      const candMax = Math.min(...matched.map((r) => r[3]));
      if (candMin <= candMax) {
        pitchMin = candMin;
        pitchMax = candMax;
      } else {
        pitchMin = matched[0][2];
        pitchMax = matched[0][3];
      }
    }
  }

  return {
    yawMin,
    yawMax,
    pitchMin,
    pitchMax,
    basePitchMin,
    basePitchMax,
    isPitchRestricted:
      Math.abs(pitchMin - basePitchMin) > 0.05 || Math.abs(pitchMax - basePitchMax) > 0.05,
  };
}

interface YawRestrictedZone {
  startDeg: number;
  endDeg: number;
  pitchMin: number;
  pitchMax: number;
  startRatio: number;
  endRatio: number;
}

function formatCompactDeg(deg: number, signed = false): string {
  const rounded = Math.round(deg * 100) / 100;
  const numStr = Object.is(rounded, -0) ? '0' : String(rounded);
  if (signed && rounded > 0) return `+${numStr}°`;
  return `${numStr}°`;
}

function getTrackSegmentInset(
  startRatio: number,
  endRatio: number
): { left: string; right: string } {
  const s = Math.max(0, Math.min(1, startRatio));
  const e = Math.max(s, Math.min(1, endRatio));
  return {
    left: s <= 0.0005 ? '0px' : `calc(6px + (100% - 12px) * ${s.toFixed(6)})`,
    right: e >= 0.9995 ? '0px' : `calc(6px + (100% - 12px) * ${(1 - e).toFixed(6)})`,
  };
}

function getTrackMarkerLeft(ratio: number): string {
  const r = Math.max(0, Math.min(1, ratio));
  return `calc(6px + (100% - 12px) * ${r.toFixed(6)})`;
}

function getYawRestrictedZones(limits: TurretLimits | undefined): YawRestrictedZone[] {
  if (!limits?.limitsTable || limits.limitsTable.length === 0) return [];
  const yawMin = limits.yawMin;
  const yawMax = limits.yawMax;
  const yawSpan = yawMax - yawMin;
  if (yawSpan <= 1e-4) return [];

  const rawPoints: number[] = [yawMin, yawMax];
  for (const row of limits.limitsTable) {
    const lo = Math.max(yawMin, Math.min(yawMax, Math.min(row[0], row[1])));
    const hi = Math.max(yawMin, Math.min(yawMax, Math.max(row[0], row[1])));
    rawPoints.push(lo, hi);
  }
  rawPoints.sort((a, b) => a - b);

  const pts: number[] = [];
  for (const p of rawPoints) {
    if (pts.length === 0 || p - pts[pts.length - 1] > 1e-3) {
      pts.push(p);
    }
  }

  const zones: YawRestrictedZone[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const startDeg = pts[i];
    const endDeg = pts[i + 1];
    if (endDeg - startDeg <= 1e-3) continue;
    const mid = (startDeg + endDeg) / 2;
    const bounds = getEffectiveTurretBounds(limits, mid);
    if (!bounds.isPitchRestricted) continue;

    const prev = zones[zones.length - 1];
    if (
      prev &&
      Math.abs(prev.endDeg - startDeg) <= 0.05 &&
      Math.abs(prev.pitchMin - bounds.pitchMin) <= 0.05 &&
      Math.abs(prev.pitchMax - bounds.pitchMax) <= 0.05
    ) {
      prev.endDeg = endDeg;
      prev.endRatio = (endDeg - yawMin) / yawSpan;
    } else {
      zones.push({
        startDeg,
        endDeg,
        pitchMin: bounds.pitchMin,
        pitchMax: bounds.pitchMax,
        startRatio: (startDeg - yawMin) / yawSpan,
        endRatio: (endDeg - yawMin) / yawSpan,
      });
    }
  }

  return zones;
}

function formatYawRestrictedRanges(zones: YawRestrictedZone[]): string {
  if (zones.length === 0) return '';
  const merged: { startDeg: number; endDeg: number }[] = [];
  for (const z of zones) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(prev.endDeg - z.startDeg) <= 0.05) {
      prev.endDeg = z.endDeg;
    } else {
      merged.push({ startDeg: z.startDeg, endDeg: z.endDeg });
    }
  }
  return merged
    .map((r) => `${formatCompactDeg(r.startDeg, true)}~${formatCompactDeg(r.endDeg, true)}`)
    .join('、');
}

function clampTurretPose(
  yawDeg: number,
  pitchDeg: number,
  limits?: TurretLimits
): { yawDeg: number; pitchDeg: number } {
  const bounds = getEffectiveTurretBounds(limits, yawDeg);
  const clampedYaw = Math.max(
    bounds.yawMin,
    Math.min(bounds.yawMax, Math.round(yawDeg * 10) / 10)
  );
  const effBounds = getEffectiveTurretBounds(limits, clampedYaw);
  const clampedPitch = Math.max(
    effBounds.pitchMin,
    Math.min(effBounds.pitchMax, Math.round(pitchDeg * 100) / 100)
  );
  return { yawDeg: clampedYaw, pitchDeg: clampedPitch };
}

const ALL_XRAY_KEYS: XrayFilterKey[] = XRAY_FILTER_ITEMS.map((item) => item.key);

// 拆包自官方原版 X-Ray 内构分类配色
const XRAY_FILTER_COLORS: Record<XrayFilterKey, string> = {
  armor_modules: '#ADE0FF',
  spall_liner: '#F5F5DC',
  weapons: '#EE5050',
  autoloader: '#FFC2CC',
  ammo: '#CC0000',
  powerplant: '#4BA650',
  crew: '#D2C7A6',
  fuel: '#FF9900',
  optics: '#9FC5E8',
  aiming_drives: '#58A5EC',
  electronics: '#B980D1',
};

const PLAYBACK_SPEEDS = [0.5, 1.0, 2.0] as const;

function formatNodeDisplayLabel(node: { name: string; labelZh: string }): string {
  const n = node.name.toLowerCase();
  if (n.startsWith('firewall_armor')) {
    if (n.includes('_01')) return '防护弹药隔舱 (炮塔尾舱)';
    if (n.includes('_02') || n.includes('_03')) return '防护弹药隔舱 (车体弹药箱)';
    if (n.includes('_04')) return '动力舱防火隔板';
    return '防护弹药隔舱';
  }
  return node.labelZh;
}

function isBlowoutBulkheadNode(nodeName: string): boolean {
  const n = nodeName.toLowerCase();
  return (
    n.startsWith('firewall_armor_01') ||
    n.startsWith('firewall_armor_02') ||
    n.startsWith('firewall_armor_03')
  );
}

const QUALIFICATION_OPTIONS: { value: CrewQualification; label: string }[] = [
  { value: 'basic', label: '白板' },
  { value: 'expert', label: '专家 (+3)' },
  { value: 'ace', label: '王牌 (+5)' },
];

function createFullAmmoCounts(
  nativeShells: ShellData[],
  maxAmmo: number,
  preferredShellId?: string
): Record<string, number> {
  const counts: Record<string, number> = {};
  if (nativeShells.length === 0) return counts;
  const primary =
    nativeShells.find((s) => s.id === preferredShellId) ?? nativeShells[0];
  for (const s of nativeShells) {
    counts[s.id] = s.id === primary.id ? maxAmmo : 0;
  }
  return counts;
}

export function App() {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<ProtectionScene | null>(null);

  const [manifest, setManifest] = useState<ManifestData | null>(null);
  const [ballistics, setBallistics] = useState<BallisticsData | null>(null);
  const [activeVehicleId, setActiveVehicleId] = useState<string>('');
  const [vehicleDm, setVehicleDm] = useState<VehicleDmData | null>(null);
  const [vehicleReadySeq, setVehicleReadySeq] = useState<number>(0);
  const [loadingText, setLoadingText] = useState<string>('正在加载战争雷霆资产数据...');

  const [viewMode, setViewMode] = useState<ViewMode>('analysis');
  const [selectedWeaponId, setSelectedWeaponId] = useState<string>('');
  const [selectedShellId, setSelectedShellId] = useState<string>('');
  const [distanceM, setDistanceM] = useState<number>(500);
  const [hideExternal, setHideExternal] = useState<boolean>(false);
  const [includeCameraPitch, setIncludeCameraPitch] = useState<boolean>(false);
  const [showShellCard, setShowShellCard] = useState<boolean>(false);

  // 1. X-Ray 11 类内构筛选
  const [xrayFilter, setXrayFilter] = useState<Set<XrayFilterKey>>(
    () => new Set(ALL_XRAY_KEYS)
  );
  const [showXrayDropdown, setShowXrayDropdown] = useState<boolean>(false);

  // 2. 弹药配置面板
  const [showAmmoPanel, setShowAmmoPanel] = useState<boolean>(false);
  const [ammoLoadoutEnabled, setAmmoLoadoutEnabled] = useState<boolean>(true);
  const [ammoCounts, setAmmoCounts] = useState<Record<string, number>>({});

  // 3. 指定角度入射
  const [customShotAngle, setCustomShotAngle] = useState<CustomShotAngleConfig>({
    enabled: false,
    azimuthDeg: 0,
    elevationDeg: 0,
  });

  // 4. 车组成员生命力 (Vitality)
  const [crewVitality, setCrewVitality] = useState<CrewVitalityConfig>({
    level: 0,
    qualification: 'basic',
  });

  // 5. 动画慢放倍率
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(1.0);

  // 6. 防御分布图实时状态
  const [protectionMapStatus, setProtectionMapStatus] = useState<ProtectionMapStatus>({
    active: false,
    computing: false,
    progress: 0,
    greenRatio: 0,
    yellowRatio: 0,
  });

  // 7. 炮塔方向角 & 火炮高低机俯仰角
  const [turretYawDeg, setTurretYawDeg] = useState<number>(0);
  const [gunPitchDeg, setGunPitchDeg] = useState<number>(0);

  // 8. 爆反击穿消耗保留 & 已消耗爆反节点
  const [keepConsumedEra, setKeepConsumedEra] = useState<boolean>(false);
  const [consumedEraNodes, setConsumedEraNodes] = useState<string[]>([]);

  const [hoverInfo, setHoverInfo] = useState<HoverInfo | null>(null);
  const [inspectHover, setInspectHover] = useState<InspectHoverInfo | null>(null);
  const [lastShot, setLastShot] = useState<ShotSimulationResult | null>(null);

  useEffect(() => {
    if (!viewportRef.current) return;
    const ps = new ProtectionScene(viewportRef.current, {
      onHover: (info) => setHoverInfo(info),
      onInspectHover: (info) => setInspectHover(info),
      onShot: (res) => setLastShot(res),
      onProtectionMapChange: (status: ProtectionMapStatus) => setProtectionMapStatus(status),
      onShotCleared: () => setLastShot(null),
      onConsumedEraChange: (nodes: string[]) => setConsumedEraNodes(nodes),
    });
    sceneRef.current = ps;
    return () => {
      ps.dispose();
      sceneRef.current = null;
    };
  }, []);

  // Load manifest + official ballistics tables
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [mRes, bRes] = await Promise.all([
          fetch('/data/manifest.json'),
          fetch('/data/ballistics.json'),
        ]);
        const mData = (await mRes.json()) as ManifestData;
        const bData = (await bRes.json()) as BallisticsData;
        if (cancelled) return;
        setManifest(mData);
        setBallistics(bData);
        sceneRef.current?.setBallistics(bData);
        if (mData.vehicles.length > 0) {
          const first = mData.vehicles[0];
          setActiveVehicleId(first.id);
          const defShell =
            bData.shells.find((s) => s.id === first.defaultShellId) ?? bData.shells[0];
          if (defShell) {
            setSelectedWeaponId(defShell.weaponId);
            setSelectedShellId(defShell.id);
          }
        }
      } catch (e) {
        console.error(e);
        setLoadingText('加载数据失败，请查看控制台');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Load selected vehicle 3D models & DM metadata
  useEffect(() => {
    if (!activeVehicleId || !sceneRef.current) return;
    let cancelled = false;
    setLoadingText('正在加载 3D 外模、体积装甲碰撞网格与 X-Ray 内构...');
    setLastShot(null);
    setHoverInfo(null);
    setInspectHover(null);
    setConsumedEraNodes([]);
    (async () => {
      try {
        const res = await fetch(`/data/${activeVehicleId}/dm.json`);
        const dm = (await res.json()) as VehicleDmData;
        if (cancelled) return;
        setVehicleDm(dm);
        const initPose = clampTurretPose(0, 0, dm.articulation?.turretLimits);
        setTurretYawDeg(initPose.yawDeg);
        setGunPitchDeg(initPose.pitchDeg);
        await sceneRef.current!.loadVehicle(dm);
        if (cancelled) return;
        if (initPose.yawDeg !== 0 || initPose.pitchDeg !== 0) {
          sceneRef.current!.setTurretPose(initPose.yawDeg, initPose.pitchDeg);
        }
        setVehicleReadySeq((n) => n + 1);
        setLoadingText('');
      } catch (e) {
        console.error(e);
        setLoadingText('加载载具 3D 模型失败');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeVehicleId]);

  const weaponsList = useMemo(() => {
    if (!ballistics) return [];
    const map = new Map<string, { weaponId: string; label: string; shells: ShellData[] }>();
    for (const s of ballistics.shells) {
      let entry = map.get(s.weaponId);
      if (!entry) {
        entry = { weaponId: s.weaponId, label: s.weaponLabelZh, shells: [] };
        map.set(s.weaponId, entry);
      }
      entry.shells.push(s);
    }
    return Array.from(map.values());
  }, [ballistics]);

  const currentWeaponShells = useMemo(() => {
    return weaponsList.find((w) => w.weaponId === selectedWeaponId)?.shells ?? [];
  }, [weaponsList, selectedWeaponId]);

  const activeShell = useMemo(() => {
    if (!ballistics) return null;
    return ballistics.shells.find((s) => s.id === selectedShellId) ?? ballistics.shells[0] ?? null;
  }, [ballistics, selectedShellId]);

  // 当前被测载具主炮的原生弹种（用于弹药配置面板）
  const vehicleNativeShells = useMemo(() => {
    const weaponId = vehicleDm?.ammoConfig?.weaponId;
    if (!ballistics || !weaponId) return [];
    return ballistics.shells.filter((s) => s.weaponId === weaponId);
  }, [ballistics, vehicleDm]);

  // 切换载具时自动初始化该载具默认弹药配置（满弹 maxAmmo）
  useEffect(() => {
    if (!vehicleDm?.ammoConfig || vehicleNativeShells.length === 0) {
      setAmmoCounts({});
      return;
    }
    setAmmoCounts(
      createFullAmmoCounts(
        vehicleNativeShells,
        vehicleDm.ammoConfig.maxAmmo,
        vehicleDm.defaultShellId
      )
    );
  }, [vehicleDm?.id, vehicleDm?.ammoConfig?.maxAmmo, vehicleNativeShells]);

  const totalAmmoLoaded = useMemo(() => {
    let sum = 0;
    for (const s of vehicleNativeShells) {
      sum += ammoCounts[s.id] ?? 0;
    }
    return sum;
  }, [vehicleNativeShells, ammoCounts]);

  const ammoCalc = useMemo(() => {
    return computeEmptyAmmoNodes(vehicleDm?.ammoConfig, totalAmmoLoaded, ammoLoadoutEnabled);
  }, [vehicleDm?.ammoConfig, totalAmmoLoaded, ammoLoadoutEnabled]);

  // 统计当前弹药配置中携带的高爆战斗部（HE / HEAT / HESH）数量与总 TNT 当量
  const explosiveAmmoInfo = useMemo(() => {
    let count = 0;
    let totalTntKg = 0;
    for (const s of vehicleNativeShells) {
      if (s.penKind === 'he' || s.penKind === 'heat' || s.penKind === 'hesh') {
        const c = ammoCounts[s.id] ?? 0;
        if (c > 0) {
          count += c;
          totalTntKg += c * (s.tntEquivalentKg ?? 0);
        }
      }
    }
    return {
      count,
      totalTntKg: Math.round(totalTntKg * 1000) / 1000,
    };
  }, [vehicleNativeShells, ammoCounts]);

  const crewMaxHp = useMemo(() => {
    return computeCrewMaxHp(40, crewVitality);
  }, [crewVitality]);

  // 同步所有状态至 3D 场景
  useEffect(() => {
    if (activeShell) sceneRef.current?.setShell(activeShell);
  }, [activeShell, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setDistance(distanceM);
  }, [distanceM, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setViewMode(viewMode);
    if (viewMode !== 'analysis') {
      setShowShellCard(false);
    }
    if (viewMode !== 'xray' && viewMode !== 'analysis') {
      setShowXrayDropdown(false);
      setShowAmmoPanel(false);
    }
  }, [viewMode, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setHideExternalArmor(hideExternal);
  }, [hideExternal, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setIncludeCameraPitch(includeCameraPitch);
  }, [includeCameraPitch, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setXrayFilter(xrayFilter);
  }, [xrayFilter, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setAmmoLoadout(
      ammoLoadoutEnabled,
      ammoCalc.emptyNodes,
      explosiveAmmoInfo
    );
  }, [ammoLoadoutEnabled, ammoCalc, explosiveAmmoInfo, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setCrewVitality(crewVitality);
  }, [crewVitality, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setCustomShotAngle(customShotAngle);
  }, [customShotAngle, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setPlaybackSpeed(playbackSpeed);
  }, [playbackSpeed, vehicleReadySeq]);

  useEffect(() => {
    sceneRef.current?.setKeepConsumedEra(keepConsumedEra);
  }, [keepConsumedEra, vehicleReadySeq]);

  const shellCalc = useMemo(() => {
    if (!activeShell || !ballistics) return null;
    const atDist = computeBasePenetrationMm(activeShell, distanceM, ballistics);
    const at100m = computeBasePenetrationMm(activeShell, 100, ballistics);
    const op = computeOverpressureRadiusM(activeShell, vehicleDm?.isOpenTop ?? false, ballistics);
    const rico = getRicochetSummaryAngles(activeShell, ballistics);
    const matrix = computePenetrationMatrix(activeShell, ballistics);
    return { atDist, at100m, op, rico, matrix };
  }, [activeShell, ballistics, distanceM, vehicleDm]);

  const handleSelectVehicle = (vid: string) => {
    setActiveVehicleId(vid);
    setTurretYawDeg(0);
    setGunPitchDeg(0);
    setConsumedEraNodes([]);
    const v = manifest?.vehicles.find((x) => x.id === vid);
    if (v?.defaultShellId && ballistics) {
      const sh = ballistics.shells.find((s) => s.id === v.defaultShellId);
      if (sh) {
        setSelectedWeaponId(sh.weaponId);
        setSelectedShellId(sh.id);
      }
    }
  };

  const handleSelectWeapon = (wid: string) => {
    setSelectedWeaponId(wid);
    const w = weaponsList.find((x) => x.weaponId === wid);
    if (w && w.shells.length > 0) {
      setSelectedShellId(w.shells[0].id);
    }
  };

  // X-Ray 筛选切换处理
  const handleToggleXrayKey = (key: XrayFilterKey) => {
    setXrayFilter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleResetXrayFilter = () => {
    setXrayFilter(new Set(ALL_XRAY_KEYS));
  };

  const handleClearXrayFilter = () => {
    setXrayFilter(new Set());
  };

  // 弹药数量变更（约束总和 <= maxAmmo）
  const handleSetShellAmmoCount = (shellId: string, desired: number) => {
    const maxAmmo = vehicleDm?.ammoConfig?.maxAmmo ?? 0;
    if (maxAmmo <= 0) return;
    setAmmoCounts((prev) => {
      let otherSum = 0;
      for (const s of vehicleNativeShells) {
        if (s.id !== shellId) otherSum += prev[s.id] ?? 0;
      }
      const maxAllowed = Math.max(0, maxAmmo - otherSum);
      const clamped = Math.max(0, Math.min(maxAllowed, Math.round(desired)));
      if ((prev[shellId] ?? 0) === clamped) return prev;
      return { ...prev, [shellId]: clamped };
    });
  };

  // 快捷设置总备弹量（推荐 / 满弹 / 空弹）
  const handleApplyAmmoPreset = (targetTotal: number) => {
    const ammoCfg = vehicleDm?.ammoConfig;
    if (!ammoCfg || vehicleNativeShells.length === 0) return;
    const clampedTarget = Math.max(0, Math.min(ammoCfg.maxAmmo, targetTotal));
    const primary =
      vehicleNativeShells.find((s) => s.id === vehicleDm.defaultShellId) ??
      vehicleNativeShells[0];

    setAmmoLoadoutEnabled(true);
    setAmmoCounts((prev) => {
      const next: Record<string, number> = {};
      let currentSum = 0;
      for (const s of vehicleNativeShells) {
        const v = prev[s.id] ?? 0;
        next[s.id] = v;
        currentSum += v;
      }

      if (clampedTarget === 1) {
        for (const s of vehicleNativeShells) {
          next[s.id] = s.id === primary.id ? Math.min(1, ammoCfg.maxAmmo) : 0;
        }
        return next;
      }

      if (currentSum > clampedTarget) {
        let excess = currentSum - clampedTarget;
        // 先从非主弹从后往前削减，最后削减主弹
        const ordered = [
          ...vehicleNativeShells.filter((s) => s.id !== primary.id).reverse(),
          primary,
        ];
        for (const s of ordered) {
          if (excess <= 0) break;
          const take = Math.min(next[s.id], excess);
          next[s.id] -= take;
          excess -= take;
        }
      } else if (currentSum < clampedTarget) {
        next[primary.id] += clampedTarget - currentSum;
      }
      return next;
    });
  };

  const handleResetAmmoConfig = () => {
    if (!vehicleDm?.ammoConfig || vehicleNativeShells.length === 0) return;
    setAmmoCounts(
      createFullAmmoCounts(
        vehicleNativeShells,
        vehicleDm.ammoConfig.maxAmmo,
        vehicleDm.defaultShellId
      )
    );
  };

  // 指定角度输入安全钳制
  const handleUpdateAzimuth = (val: number) => {
    if (Number.isNaN(val)) return;
    const clamped = Math.max(-180, Math.min(180, Math.round(val)));
    setCustomShotAngle((prev) => ({ ...prev, azimuthDeg: clamped }));
  };

  const handleUpdateElevation = (val: number) => {
    if (Number.isNaN(val)) return;
    const clamped = Math.max(-45, Math.min(85, Math.round(val)));
    setCustomShotAngle((prev) => ({ ...prev, elevationDeg: clamped }));
  };

  // 切换防御分布图
  const handleToggleProtectionMap = (explicitNext?: boolean) => {
    const next =
      typeof explicitNext === 'boolean' ? explicitNext : !protectionMapStatus.active;
    if (next && lastShot) {
      sceneRef.current?.clearShotFX();
      setLastShot(null);
    }
    setProtectionMapStatus((prev) => ({
      ...prev,
      active: next,
      computing: next,
      progress: 0,
    }));
    sceneRef.current?.setProtectionMapEnabled(next);
  };

  // 炮塔水平方向角 & 火炮高低机俯仰角控制
  const turretLimits = vehicleDm?.articulation?.turretLimits;
  const effectiveTurretBounds = useMemo(
    () => getEffectiveTurretBounds(turretLimits, turretYawDeg),
    [turretLimits, turretYawDeg]
  );
  const yawRestrictedZones = useMemo(
    () => getYawRestrictedZones(turretLimits),
    [turretLimits]
  );
  const yawRestrictedRangeSummary = useMemo(
    () => formatYawRestrictedRanges(yawRestrictedZones),
    [yawRestrictedZones]
  );
  const yawZeroRatio = useMemo(() => {
    const span = effectiveTurretBounds.yawMax - effectiveTurretBounds.yawMin;
    if (span <= 1e-4 || effectiveTurretBounds.yawMin >= 0 || effectiveTurretBounds.yawMax <= 0) {
      return null;
    }
    return (0 - effectiveTurretBounds.yawMin) / span;
  }, [effectiveTurretBounds.yawMin, effectiveTurretBounds.yawMax]);
  const pitchTrackGeometry = useMemo(() => {
    const { basePitchMin, basePitchMax, pitchMin, pitchMax } = effectiveTurretBounds;
    const span = basePitchMax - basePitchMin;
    if (span <= 1e-4) {
      return {
        lowerBlockedEndRatio: 0,
        upperBlockedStartRatio: 1,
        allowedStartRatio: 0,
        allowedEndRatio: 1,
        zeroRatio: null as number | null,
      };
    }
    const lowerBlockedEndRatio =
      pitchMin > basePitchMin + 0.05 ? Math.max(0, Math.min(1, (pitchMin - basePitchMin) / span)) : 0;
    const upperBlockedStartRatio =
      pitchMax < basePitchMax - 0.05 ? Math.max(0, Math.min(1, (pitchMax - basePitchMin) / span)) : 1;
    const zeroRatio =
      basePitchMin < 0 && basePitchMax > 0 ? (0 - basePitchMin) / span : null;
    return {
      lowerBlockedEndRatio,
      upperBlockedStartRatio,
      allowedStartRatio: lowerBlockedEndRatio,
      allowedEndRatio: upperBlockedStartRatio,
      zeroRatio,
    };
  }, [effectiveTurretBounds]);

  const handleUpdateTurretYaw = (val: number) => {
    if (Number.isNaN(val)) return;
    const clamped = clampTurretPose(val, gunPitchDeg, turretLimits);
    setTurretYawDeg(clamped.yawDeg);
    setGunPitchDeg(clamped.pitchDeg);
    sceneRef.current?.setTurretPose(clamped.yawDeg, clamped.pitchDeg);
  };

  const handleUpdateGunPitch = (val: number) => {
    if (Number.isNaN(val)) return;
    const clamped = clampTurretPose(turretYawDeg, val, turretLimits);
    setTurretYawDeg(clamped.yawDeg);
    setGunPitchDeg(clamped.pitchDeg);
    sceneRef.current?.setTurretPose(clamped.yawDeg, clamped.pitchDeg);
  };

  const handleResetTurretPose = () => {
    const clamped = clampTurretPose(0, 0, turretLimits);
    setTurretYawDeg(clamped.yawDeg);
    setGunPitchDeg(clamped.pitchDeg);
    sceneRef.current?.setTurretPose(clamped.yawDeg, clamped.pitchDeg);
  };

  const handleResetDamageState = () => {
    sceneRef.current?.resetDamageState();
    setConsumedEraNodes([]);
    setLastShot(null);
  };

  // Floating tooltip position (offset to bottom-right of crosshair just like WT Images 1, 2, 3, 5)
  const hoverBoxStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!hoverInfo) return undefined;
    const w = 268;
    const h = isBlowoutBulkheadNode(hoverInfo.primaryNode.name) ? 296 : 260;
    const left = Math.min(window.innerWidth - w - 16, hoverInfo.screenX + 24);
    const top = Math.min(window.innerHeight - h - 42, Math.max(58, hoverInfo.screenY + 18));
    return { left, top };
  }, [hoverInfo]);

  const inspectBoxStyle = useMemo<React.CSSProperties>(() => {
    if (!inspectHover) return { display: 'none' };
    const w = 282;
    const h = 230;
    const left = Math.min(window.innerWidth - w - 16, Math.max(305, inspectHover.screenX + 20));
    const top = Math.min(window.innerHeight - h - 42, Math.max(58, inspectHover.screenY + 18));
    return { left, top };
  }, [inspectHover]);

  const crosshairColor = useMemo(() => {
    if (!hoverInfo) return '#cbd5e1';
    switch (hoverInfo.prediction) {
      case 'penetrate':
      case 'overpressure':
        return '#22f03a';
      case 'marginal':
        return '#facc15';
      case 'ricochet':
        return '#94a3b8';
      default:
        return '#f04438';
    }
  }, [hoverInfo]);

  const isAmmoBlowout = useMemo(() => {
    if (!lastShot) return false;
    return lastShot.outcome === 'ammo_blowout' || lastShot.ammoBlowoutTriggered === true;
  }, [lastShot]);

  const outcomeClass = useMemo(() => {
    if (!lastShot) return '';
    if (lastShot.outcome === 'ammo_blowout') return 'ammo_blowout';
    if (lastShot.outcome === 'destroyed_fuel') return 'destroyed_fuel';
    if (lastShot.outcome.startsWith('destroyed')) return 'destroyed';
    if (lastShot.ammoBlowoutTriggered) return 'ammo_blowout';
    return lastShot.outcome;
  }, [lastShot]);

  const ammoConfig = vehicleDm?.ammoConfig;
  const hasBlowoutPanels = useMemo(() => {
    return ammoConfig?.slots.some((s) => !s.fatalExplosion) ?? false;
  }, [ammoConfig]);
  const ammoSummaryText = ammoConfig
    ? totalAmmoLoaded === 0
      ? `0/${ammoConfig.maxAmmo}`
      : `${ammoCalc.inRacks}+${ammoCalc.inChamber}/${ammoConfig.maxAmmo}`
    : '';
  const isOverRecommended =
    ammoConfig != null && totalAmmoLoaded > ammoConfig.recommendedAmmo;
  const isAnalysisMode = viewMode === 'analysis';
  const showXrayFilterTool = viewMode === 'xray' || isAnalysisMode;
  const showAmmoConfigTool = viewMode === 'xray' || isAnalysisMode;
  const showHideExternalToggle = viewMode === 'armor' || isAnalysisMode;
  const vehicleMainGunName =
    vehicleNativeShells[0]?.weaponLabelZh ?? `${vehicleDm?.nameZh ?? ''} 主炮`;

  return (
    <div className="app-root">
      {/* 3D WebGL Viewport */}
      <div
        className={`viewport-container ${!(isAnalysisMode && hoverInfo) ? 'default-cursor' : ''}`}
        ref={viewportRef}
      />

      {/* War Thunder Aiming Crosshair (+) at Cursor — 仅防护分析模式显示 */}
      {isAnalysisMode && hoverInfo && (
        <div
          className="wt-crosshair"
          style={{
            left: hoverInfo.screenX,
            top: hoverInfo.screenY,
            color: crosshairColor,
          }}
        />
      )}

      {/* Top View Mode Tabs + Replay & Slow-Mo Speed Controls */}
      <div className="top-mode-bar">
        <button
          className={`mode-tab ${viewMode === 'visual' ? 'active' : ''}`}
          onClick={() => setViewMode('visual')}
        >
          <Eye size={13} /> 外模
        </button>
        <button
          className={`mode-tab ${viewMode === 'armor' ? 'active' : ''}`}
          onClick={() => setViewMode('armor')}
        >
          <Shield size={13} /> 装甲透视
        </button>
        <button
          className={`mode-tab ${viewMode === 'xray' ? 'active' : ''}`}
          onClick={() => setViewMode('xray')}
        >
          <Layers size={13} /> X-Ray 内构
        </button>
        <button
          className={`mode-tab ${viewMode === 'analysis' ? 'active' : ''}`}
          onClick={() => setViewMode('analysis')}
        >
          <Crosshair size={13} /> 防护分析
        </button>

        {isAnalysisMode && (
          <>
            <div className="top-bar-divider" />

            {lastShot && (
              <button
                className="top-replay-btn"
                onClick={() => sceneRef.current?.replayLastShot()}
                title="重播上次命中动画"
              >
                <Play size={12} /> 重播
              </button>
            )}

            <div className="top-speed-group" title="命中动画慢放倍率">
              {PLAYBACK_SPEEDS.map((spd) => (
                <button
                  key={spd}
                  className={`top-speed-btn ${playbackSpeed === spd ? 'active' : ''}`}
                  onClick={() => setPlaybackSpeed(spd)}
                >
                  {spd.toFixed(1)}×
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Left War Thunder Panel (内容按当前视图模式严格隔离) */}
      <div className="wt-left-panel" data-testid="wt-left-panel" data-view-mode={viewMode}>
        <div className="wt-panel-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <ChevronLeft size={17} /> {VIEW_MODE_TITLE_ZH[viewMode]}
          </span>
          {vehicleDm && (
            <span style={{ fontSize: 11, color: '#a6b7c9', fontWeight: 500 }}>
              {vehicleDm.era}
            </span>
          )}
        </div>

        {/* Target Vehicle Switcher */}
        <div className="wt-section-label">测试目标载具</div>
        <div className="wt-vehicle-tabs">
          {manifest?.vehicles.map((v) => (
            <button
              key={v.id}
              className={`wt-vehicle-tab ${v.id === activeVehicleId ? 'active' : ''}`}
              onClick={() => handleSelectVehicle(v.id)}
              title={v.nameZh}
            >
              {SHORT_VEHICLE_NAME[v.id] ?? v.nameEn}
            </button>
          ))}
        </div>
        {vehicleDm && (
          <div className="wt-vehicle-meta">
            <span>
              {vehicleDm.nameZh} · {vehicleDm.crewCount} 乘员
            </span>
            {vehicleDm.isOpenTop && <span className="wt-badge-opentop">敞篷·超压</span>}
          </div>
        )}

        {/* 1. X-Ray 11 类内构筛选下拉菜单（战争雷霆图二风格） */}
        {showXrayFilterTool && (
          <div className="wt-xray-filter-wrap">
            <button
              className={`wt-tool-bar-btn ${showXrayDropdown ? 'open' : ''}`}
              onClick={() => setShowXrayDropdown((v) => !v)}
            >
              <span className="wt-tool-bar-left">
                <Filter size={13} />
                <span>内构筛选条件</span>
              </span>
              <span className="wt-tool-bar-right">
                <span className="wt-filter-count">
                  ({xrayFilter.size > 0 ? `+${xrayFilter.size}` : '0'})
                </span>
                {showXrayDropdown ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </span>
            </button>

            {showXrayDropdown && (
              <div className="wt-xray-dropdown">
                <div className="wt-xray-dropdown-actions">
                  <button className="wt-xray-reset-btn" onClick={handleResetXrayFilter}>
                    重置
                  </button>
                  <button className="wt-xray-clear-btn" onClick={handleClearXrayFilter}>
                    清空
                  </button>
                </div>
                <div className="wt-xray-checklist">
                  {XRAY_FILTER_ITEMS.map((item) => {
                    const checked = xrayFilter.has(item.key);
                    return (
                      <label
                        key={item.key}
                        className={`wt-xray-check-item ${checked ? 'checked' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleXrayKey(item.key)}
                        />
                        <span
                          className="wt-xray-color-dot"
                          style={{ backgroundColor: XRAY_FILTER_COLORS[item.key] }}
                          aria-hidden="true"
                        />
                        <span>{item.labelZh}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 2. 弹药配置条形入口（仅 X-Ray 内构与防护分析模式显示） */}
        {showAmmoConfigTool && ammoConfig && (
          <button
            className={`wt-tool-bar-btn wt-ammo-entry-btn ${showAmmoPanel ? 'open' : ''}`}
            onClick={() => {
              setShowAmmoPanel((prev) => {
                const next = !prev;
                if (next) setShowShellCard(false);
                return next;
              });
            }}
          >
            <span className="wt-tool-bar-left">
              <Package size={13} />
              <span>弹药配置</span>
            </span>
            <span className="wt-tool-bar-right">
              <span
                className={`wt-ammo-entry-val ${
                  !ammoLoadoutEnabled ? 'muted' : isOverRecommended ? 'warn' : 'ok'
                }`}
              >
                {ammoSummaryText}
              </span>
              {showAmmoPanel ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </span>
          </button>
        )}

        {/* 仅在防护分析（analysis）模式下显示攻击来源、炮弹、距离、防御分布图与弹药参数卡 */}
        {isAnalysisMode && (
          <>
            {/* Attack Source: Weapon & Shell */}
            <div className="wt-section-label">攻击来源（火炮 / 载具）</div>
            <select
              className="wt-select"
              value={selectedWeaponId}
              onChange={(e) => handleSelectWeapon(e.target.value)}
            >
              {weaponsList.map((w) => (
                <option key={w.weaponId} value={w.weaponId}>
                  {w.label}
                </option>
              ))}
            </select>

            <div className="wt-section-label">炮弹</div>
            <select
              className="wt-select"
              value={selectedShellId}
              onChange={(e) => setSelectedShellId(e.target.value)}
            >
              {currentWeaponShells.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.labelZh} [{s.penKind.toUpperCase()}
                  {s.isTandem ? '·串联破甲' : ''}]
                </option>
              ))}
            </select>

            {activeShell?.isTandem && (
              <div className="wt-shell-tandem-line" data-testid="tandem-shell-badge">
                <span className="wt-tandem-badge">串联破甲</span>
                <span className="wt-tandem-desc">前级预装药可穿透首层爆反</span>
              </div>
            )}

            {/* Distance Slider with - / + */}
            <div className="wt-section-label">距离</div>
            <div className="wt-dist-row">
              <button
                className="wt-step-btn"
                onClick={() => setDistanceM((d) => Math.max(10, d - 50))}
              >
                -
              </button>
              <input
                className="wt-slider"
                type="range"
                min={10}
                max={2000}
                step={10}
                value={distanceM}
                onChange={(e) => setDistanceM(Number(e.target.value))}
              />
              <button
                className="wt-step-btn"
                onClick={() => setDistanceM((d) => Math.min(2000, d + 50))}
              >
                +
              </button>
              <span className="wt-dist-val">{distanceM}米</span>
            </div>

            {/* Penetration Power Line */}
            {shellCalc && (
              <div className="wt-pen-summary">
                <span style={{ color: '#a6b7c9' }}>穿甲威力:</span>
                <span className="val">{shellCalc.atDist.penMm} 毫米</span>
              </div>
            )}

            {/* 防御分布图切换按钮与实时状态条（还原战争雷霆左侧面板） */}
            <button
              className={`wt-protmap-btn ${protectionMapStatus.active ? 'active' : ''}`}
              data-testid="protmap-toggle-btn"
              onClick={() => handleToggleProtectionMap()}
            >
              <span className="wt-protmap-btn-left">
                <Radar size={14} />
                <span>防御分布图</span>
              </span>
              <span className="wt-protmap-status-tag">
                <span className={`wt-protmap-dot ${protectionMapStatus.active ? 'on' : ''}`} />
                {protectionMapStatus.active ? '已开启' : '未开启'}
              </span>
            </button>

            {protectionMapStatus.active && (
              <div className="wt-protmap-card" data-testid="protmap-status-card">
                {protectionMapStatus.computing ? (
                  <div className="wt-protmap-progress-wrap">
                    <div className="wt-protmap-progress-head">
                      <span>正在计算当前视角防护分布</span>
                      <span className="wt-protmap-pct" data-testid="protmap-progress-text">
                        扫描中 {Math.round(Math.min(1, Math.max(0, protectionMapStatus.progress)) * 100)}%
                        {typeof protectionMapStatus.elapsedMs === 'number' &&
                        protectionMapStatus.elapsedMs > 0
                          ? ` · ${protectionMapStatus.elapsedMs}ms`
                          : ''}
                      </span>
                    </div>
                    <div className="wt-protmap-bar-track">
                      <div
                        className="wt-protmap-bar-fill"
                        style={{
                          width: `${Math.round(
                            Math.min(1, Math.max(0, protectionMapStatus.progress)) * 100
                          )}%`,
                        }}
                      />
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="wt-protmap-legend">
                      <div className="wt-protmap-legend-item">
                        <span className="wt-protmap-swatch green" />
                        <span>
                          绿 = 稳定击穿{' '}
                          <strong className="wt-protmap-ratio">
                            ({Math.round(protectionMapStatus.greenRatio * 100)}%)
                          </strong>
                        </span>
                      </div>
                      <div className="wt-protmap-legend-item">
                        <span className="wt-protmap-swatch yellow" />
                        <span>
                          黄 = 概率击穿{' '}
                          <strong className="wt-protmap-ratio">
                            ({Math.round(protectionMapStatus.yellowRatio * 100)}%)
                          </strong>
                        </span>
                      </div>
                      <div className="wt-protmap-legend-item">
                        <span className="wt-protmap-swatch none" />
                        <span>无色 = 无法击穿/跳弹</span>
                      </div>
                    </div>
                    <div className="wt-protmap-foot">
                      <span>
                        旋转镜头后自动重算
                        {typeof protectionMapStatus.elapsedMs === 'number' && (
                          <strong className="wt-protmap-elapsed" data-testid="protmap-elapsed">
                            {' '}
                            · 耗时 {protectionMapStatus.elapsedMs}ms
                          </strong>
                        )}
                      </span>
                      <button
                        className="wt-protmap-refresh-btn"
                        onClick={() => sceneRef.current?.refreshProtectionMap()}
                        title="重新计算当前视角防御分布图"
                      >
                        <RefreshCw size={11} /> 重算
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Action Buttons */}
            <button
              className={`wt-btn ${showShellCard ? 'primary' : ''}`}
              onClick={() => {
                setShowShellCard((prev) => {
                  const next = !prev;
                  if (next) setShowAmmoPanel(false);
                  return next;
                });
              }}
            >
              <Info size={14} /> {showShellCard ? '隐藏弹药参数卡' : '查看弹药参数卡（穿深表/跳弹角）'}
            </button>

            {lastShot && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
                <button
                  className="wt-btn primary"
                  onClick={() => sceneRef.current?.replayLastShot()}
                >
                  <Play size={13} /> 重播动画
                </button>
                <button
                  className="wt-btn"
                  onClick={() => {
                    sceneRef.current?.clearShotFX();
                    setLastShot(null);
                  }}
                >
                  返回外观
                </button>
              </div>
            )}
          </>
        )}

        {showHideExternalToggle && (
          <label className="wt-checkbox-row">
            <input
              type="checkbox"
              checked={hideExternal}
              onChange={(e) => setHideExternal(e.target.checked)}
            />
            <span>隐藏外部裙板与附加件</span>
          </label>
        )}

        {isAnalysisMode && (
          <label className="wt-checkbox-row">
            <input
              type="checkbox"
              checked={includeCameraPitch}
              onChange={(e) => setIncludeCameraPitch(e.target.checked)}
            />
            <span style={{ opacity: customShotAngle.enabled ? 0.55 : 1 }}>
              垂直入射角包含镜头角度
            </span>
          </label>
        )}

        {/* 3. 炮塔与火炮姿态控制卡 */}
        <div
          className={`wt-subcard wt-turret-pose-card ${
            turretYawDeg !== 0 || gunPitchDeg !== 0 ? 'active' : ''
          }`}
          data-testid="turret-pose-card"
        >
          <div className="wt-turret-head">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
              <Crosshair size={13} style={{ color: '#e6a82e' }} />
              炮塔与火炮姿态
            </span>
            <button
              type="button"
              className="wt-turret-reset-btn"
              data-testid="turret-pose-reset"
              aria-label="回正炮塔与火炮姿态"
              onClick={handleResetTurretPose}
            >
              <RotateCcw size={11} />
              回正 (0°/0°)
            </button>
          </div>

          <div className="wt-angle-body">
            {/* 炮塔水平方向角 */}
            <div className="wt-angle-field">
              <div className="wt-angle-label-row">
                <span>炮塔水平方向角</span>
                <span className="wt-angle-input-wrap">
                  <input
                    className="wt-num-input"
                    data-testid="turret-yaw-input"
                    aria-label="炮塔水平方向角"
                    type="number"
                    min={effectiveTurretBounds.yawMin}
                    max={effectiveTurretBounds.yawMax}
                    step={1}
                    value={turretYawDeg}
                    onChange={(e) => handleUpdateTurretYaw(Number(e.target.value))}
                  />
                  <span>°</span>
                </span>
              </div>
              <div
                className="wt-turret-slider-wrap"
                title={
                  yawRestrictedZones.length > 0
                    ? `俯仰受限区间：${yawRestrictedRangeSummary}`
                    : undefined
                }
              >
                <div className="wt-turret-slider-track" aria-hidden="true">
                  {yawZeroRatio !== null && (
                    <span
                      className="wt-turret-zero-tick"
                      style={{ left: getTrackMarkerLeft(yawZeroRatio) }}
                    />
                  )}
                  {yawRestrictedZones.map((zone) => {
                    const inset = getTrackSegmentInset(zone.startRatio, zone.endRatio);
                    const isCurrentInZone =
                      turretYawDeg >= zone.startDeg - 0.05 &&
                      turretYawDeg <= zone.endDeg + 0.05;
                    return (
                      <span
                        key={`${zone.startDeg}_${zone.endDeg}`}
                        className={`wt-turret-zone-restricted ${isCurrentInZone ? 'active' : ''}`}
                        data-testid="turret-yaw-restricted-zone"
                        style={{ left: inset.left, right: inset.right }}
                      />
                    );
                  })}
                </div>
                <input
                  className={`wt-slider wt-turret-range ${
                    effectiveTurretBounds.isPitchRestricted ? 'in-restricted' : ''
                  }`}
                  data-testid="turret-yaw-slider"
                  aria-label="炮塔水平方向角滑块"
                  type="range"
                  min={effectiveTurretBounds.yawMin}
                  max={effectiveTurretBounds.yawMax}
                  step={1}
                  value={turretYawDeg}
                  onChange={(e) => handleUpdateTurretYaw(Number(e.target.value))}
                />
              </div>
              {yawRestrictedZones.length > 0 && (
                <div
                  className="wt-turret-zone-legend"
                  data-testid="turret-yaw-restricted-legend"
                  title={yawRestrictedZones
                    .map(
                      (z) =>
                        `${formatCompactDeg(z.startDeg, true)}~${formatCompactDeg(z.endDeg, true)}: ${formatCompactDeg(z.pitchMin)}~${formatCompactDeg(z.pitchMax)}`
                    )
                    .join('；')}
                >
                  <span className="wt-turret-zone-swatch restricted" aria-hidden="true" />
                  <span className="wt-turret-zone-legend-text">
                    俯仰受限区: {yawRestrictedRangeSummary}
                  </span>
                </div>
              )}
              <div className="wt-quick-chip-row cols-4">
                {[
                  { deg: 0, label: '0°正前' },
                  { deg: 30, label: '+30°' },
                  { deg: 90, label: '+90°正侧' },
                  { deg: 180, label: '180°正后' },
                ].map((btn) => {
                  const outOfRange =
                    btn.deg < effectiveTurretBounds.yawMin ||
                    btn.deg > effectiveTurretBounds.yawMax;
                  return (
                    <button
                      type="button"
                      key={btn.deg}
                      disabled={outOfRange}
                      title={outOfRange ? '超出该载具水平射界' : undefined}
                      className={`wt-chip-btn ${turretYawDeg === btn.deg ? 'active' : ''}`}
                      onClick={() => handleUpdateTurretYaw(btn.deg)}
                    >
                      {btn.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 火炮高低机俯仰角 */}
            <div className="wt-angle-field">
              <div className="wt-angle-label-row">
                <span>火炮高低机俯仰角</span>
                <span className="wt-angle-input-wrap">
                  <input
                    className="wt-num-input"
                    data-testid="gun-pitch-input"
                    aria-label="火炮高低机俯仰角"
                    type="number"
                    min={effectiveTurretBounds.pitchMin}
                    max={effectiveTurretBounds.pitchMax}
                    step="any"
                    value={gunPitchDeg}
                    onChange={(e) => handleUpdateGunPitch(Number(e.target.value))}
                  />
                  <span>°</span>
                </span>
              </div>
              <div
                className="wt-turret-slider-wrap"
                title={
                  effectiveTurretBounds.isPitchRestricted
                    ? `当前允许俯仰范围 ${formatCompactDeg(effectiveTurretBounds.pitchMin)} ~ ${formatCompactDeg(effectiveTurretBounds.pitchMax)}（基准 ${formatCompactDeg(effectiveTurretBounds.basePitchMin)} ~ ${formatCompactDeg(effectiveTurretBounds.basePitchMax)}）`
                    : `俯仰范围 ${formatCompactDeg(effectiveTurretBounds.basePitchMin)} ~ ${formatCompactDeg(effectiveTurretBounds.basePitchMax)}`
                }
              >
                <div className="wt-turret-slider-track wt-pitch-slider-track" aria-hidden="true">
                  {effectiveTurretBounds.isPitchRestricted && (
                    <span
                      className="wt-turret-zone-allowed"
                      style={getTrackSegmentInset(
                        pitchTrackGeometry.allowedStartRatio,
                        pitchTrackGeometry.allowedEndRatio
                      )}
                    />
                  )}
                  {pitchTrackGeometry.lowerBlockedEndRatio > 0 && (
                    <span
                      className="wt-turret-zone-disabled lower"
                      data-testid="gun-pitch-disabled-zone"
                      style={getTrackSegmentInset(0, pitchTrackGeometry.lowerBlockedEndRatio)}
                    />
                  )}
                  {pitchTrackGeometry.upperBlockedStartRatio < 1 && (
                    <span
                      className="wt-turret-zone-disabled upper"
                      data-testid="gun-pitch-disabled-zone"
                      style={getTrackSegmentInset(pitchTrackGeometry.upperBlockedStartRatio, 1)}
                    />
                  )}
                  {pitchTrackGeometry.zeroRatio !== null && (
                    <span
                      className="wt-turret-zero-tick"
                      style={{ left: getTrackMarkerLeft(pitchTrackGeometry.zeroRatio) }}
                    />
                  )}
                </div>
                <input
                  className={`wt-slider wt-turret-range ${
                    effectiveTurretBounds.isPitchRestricted ? 'in-restricted' : ''
                  }`}
                  data-testid="gun-pitch-slider"
                  aria-label="火炮高低机俯仰角滑块"
                  type="range"
                  min={effectiveTurretBounds.basePitchMin}
                  max={effectiveTurretBounds.basePitchMax}
                  step={0.01}
                  value={gunPitchDeg}
                  onChange={(e) => {
                    const raw = Number(e.target.value);
                    if (Number.isNaN(raw)) return;
                    const clamped = clampTurretPose(turretYawDeg, raw, turretLimits);
                    if (Math.abs(clamped.pitchDeg - raw) > 1e-6) {
                      e.currentTarget.value = String(clamped.pitchDeg);
                    }
                    handleUpdateGunPitch(clamped.pitchDeg);
                  }}
                />
              </div>
              {effectiveTurretBounds.isPitchRestricted && (
                <div className="wt-turret-limit-hint" data-testid="gun-pitch-limit-hint">
                  <span className="wt-turret-zone-swatch disabled" aria-hidden="true" />
                  <span>
                    当前偏转角俯仰受限: {effectiveTurretBounds.pitchMin}° ~{' '}
                    {effectiveTurretBounds.pitchMax}°（原 {effectiveTurretBounds.basePitchMin}° ~{' '}
                    {effectiveTurretBounds.basePitchMax}°）
                  </span>
                </div>
              )}
              <div className="wt-quick-chip-row cols-3">
                {[
                  { deg: effectiveTurretBounds.pitchMin, label: '最小俯角', key: 'min' },
                  { deg: 0, label: '0°水平', key: 'zero' },
                  { deg: effectiveTurretBounds.pitchMax, label: '最大仰角', key: 'max' },
                ].map((btn) => {
                  const outOfRange =
                    btn.deg < effectiveTurretBounds.pitchMin - 1e-4 ||
                    btn.deg > effectiveTurretBounds.pitchMax + 1e-4;
                  const isActive = Math.abs(gunPitchDeg - btn.deg) < 0.05;
                  return (
                    <button
                      type="button"
                      key={btn.key}
                      disabled={outOfRange}
                      title={outOfRange ? '当前炮塔偏转角下不可水平' : `${btn.deg}°`}
                      className={`wt-chip-btn ${isActive ? 'active' : ''}`}
                      onClick={() => handleUpdateGunPitch(btn.deg)}
                    >
                      {btn.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* 仅防护分析模式显示：爆反击穿消耗保留、指定角度入射与车组成员生命力 */}
        {isAnalysisMode && (
          <>
            {/* 4. 爆反击穿消耗控制 */}
            <div
              className={`wt-subcard wt-era-card ${consumedEraNodes.length > 0 ? 'active' : ''}`}
              data-testid="era-control-card"
            >
              <div className="wt-era-head">
                <label className="wt-checkbox-row" style={{ padding: 0 }}>
                  <input
                    type="checkbox"
                    data-testid="keep-consumed-era-toggle"
                    aria-label="爆反击穿消耗保留"
                    checked={keepConsumedEra}
                    onChange={(e) => setKeepConsumedEra(e.target.checked)}
                  />
                  <span style={{ fontWeight: 600 }}>爆反击穿消耗保留</span>
                </label>
                <span className="wt-era-count-badge" data-testid="consumed-era-count">
                  已消耗 {consumedEraNodes.length} 块
                </span>
              </div>
              <button
                type="button"
                className="wt-btn wt-era-reset-btn"
                data-testid="reset-damage-state-btn"
                onClick={handleResetDamageState}
              >
                <RotateCcw size={12} /> 重置爆反/损伤
              </button>
            </div>

            {/* 5. 指定角度入射控制块 */}
            <div className={`wt-subcard ${customShotAngle.enabled ? 'active' : ''}`}>
              <label className="wt-checkbox-row" style={{ padding: 0 }}>
                <input
                  type="checkbox"
                  checked={customShotAngle.enabled}
                  onChange={(e) =>
                    setCustomShotAngle((prev) => ({ ...prev, enabled: e.target.checked }))
                  }
                />
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
                  <Compass size={13} style={{ color: '#e6a82e' }} />
                  指定角度入射
                </span>
              </label>

              {customShotAngle.enabled && (
                <div className="wt-angle-body">
                  {/* 水平方位角 */}
                  <div className="wt-angle-field">
                    <div className="wt-angle-label-row">
                      <span>水平方位角</span>
                      <span className="wt-angle-input-wrap">
                        <input
                          className="wt-num-input"
                          type="number"
                          min={-180}
                          max={180}
                          value={customShotAngle.azimuthDeg}
                          onChange={(e) => handleUpdateAzimuth(Number(e.target.value))}
                        />
                        <span>°</span>
                      </span>
                    </div>
                    <input
                      className="wt-slider"
                      type="range"
                      min={-180}
                      max={180}
                      step={1}
                      value={customShotAngle.azimuthDeg}
                      onChange={(e) => handleUpdateAzimuth(Number(e.target.value))}
                    />
                    <div className="wt-quick-chip-row cols-4">
                      {[
                        { deg: 0, label: '0°正前' },
                        { deg: 30, label: '30°摆角' },
                        { deg: 90, label: '90°正侧' },
                        { deg: 180, label: '180°正后' },
                      ].map((btn) => (
                        <button
                          key={btn.deg}
                          className={`wt-chip-btn ${
                            customShotAngle.azimuthDeg === btn.deg ? 'active' : ''
                          }`}
                          onClick={() => handleUpdateAzimuth(btn.deg)}
                        >
                          {btn.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 垂直俯仰角 */}
                  <div className="wt-angle-field">
                    <div className="wt-angle-label-row">
                      <span>垂直俯仰角</span>
                      <span className="wt-angle-input-wrap">
                        <input
                          className="wt-num-input"
                          type="number"
                          min={-45}
                          max={85}
                          value={customShotAngle.elevationDeg}
                          onChange={(e) => handleUpdateElevation(Number(e.target.value))}
                        />
                        <span>°</span>
                      </span>
                    </div>
                    <input
                      className="wt-slider"
                      type="range"
                      min={-45}
                      max={85}
                      step={1}
                      value={customShotAngle.elevationDeg}
                      onChange={(e) => handleUpdateElevation(Number(e.target.value))}
                    />
                    <div className="wt-quick-chip-row cols-3">
                      {[
                        { deg: 0, label: '0°平射' },
                        { deg: 20, label: '+20°俯射' },
                        { deg: -15, label: '-15°仰射' },
                      ].map((btn) => (
                        <button
                          key={btn.deg}
                          className={`wt-chip-btn ${
                            customShotAngle.elevationDeg === btn.deg ? 'active' : ''
                          }`}
                          onClick={() => handleUpdateElevation(btn.deg)}
                        >
                          {btn.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* 6. 车组成员生命力 (Vitality) 升级配置 */}
            <div className="wt-subcard wt-vitality-card" data-testid="crew-vitality-card">
              <div className="wt-vitality-head">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
                  <Heart size={13} style={{ color: '#f87171' }} />
                  车组成员生命力
                </span>
                <span className={`wt-hp-badge ${crewMaxHp > 40 ? 'boosted' : ''}`}>
                  HP: {crewMaxHp} / 40 ({Math.round((crewMaxHp / 40) * 100)}%)
                </span>
              </div>

              <div className="wt-vitality-slider-row">
                <span className="wt-mini-label">等级</span>
                <input
                  className="wt-slider"
                  type="range"
                  min={0}
                  max={5}
                  step={0.5}
                  value={crewVitality.level}
                  onChange={(e) =>
                    setCrewVitality((prev) => ({ ...prev, level: Number(e.target.value) }))
                  }
                />
                <span className="wt-vitality-lvl">{crewVitality.level.toFixed(1)} / 5.0</span>
              </div>

              <div className="wt-qual-seg">
                {QUALIFICATION_OPTIONS.map((q) => (
                  <button
                    key={q.value}
                    className={`wt-qual-btn ${crewVitality.qualification === q.value ? 'active' : ''}`}
                    onClick={() =>
                      setCrewVitality((prev) => ({ ...prev, qualification: q.value }))
                    }
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}

        {/* Camera Presets (含车底快捷视角) */}
        <div className="wt-section-label">快捷视角</div>
        <div className="wt-cam-grid">
          <button className="wt-btn" onClick={() => sceneRef.current?.setCameraPreset('front')}>
            正面
          </button>
          <button className="wt-btn" onClick={() => sceneRef.current?.setCameraPreset('side')}>
            侧面
          </button>
          <button className="wt-btn" onClick={() => sceneRef.current?.setCameraPreset('rear')}>
            背面
          </button>
          <button className="wt-btn" onClick={() => sceneRef.current?.setCameraPreset('top')}>
            俯视
          </button>
          <button className="wt-btn" onClick={() => sceneRef.current?.setCameraPreset('bottom')}>
            车底
          </button>
        </div>
        <button
          className="wt-btn"
          style={{ marginTop: 6, marginBottom: 0 }}
          onClick={() => sceneRef.current?.resetCamera()}
        >
          <RotateCcw size={13} /> 重置镜头
        </button>
      </div>

      {/* 2. 弹药配置浮层面板（严格还原战争雷霆图三深蓝军工 HUD 风格） */}
      {showAmmoPanel && ammoConfig && (
        <div className="wt-ammo-popover">
          <div className="wt-ammo-header">
            <div className="wt-ammo-title-group">
              <div className="wt-ammo-gun-name">{vehicleMainGunName}</div>
              <div className={`wt-ammo-rec-line ${isOverRecommended ? 'warn' : ''}`}>
                {isOverRecommended ? (
                  <>
                    <AlertTriangle size={12} />
                    <span>超出推荐携带量 {ammoConfig.recommendedAmmo}</span>
                  </>
                ) : (
                  <span>推荐携带量 {ammoConfig.recommendedAmmo}</span>
                )}
              </div>
            </div>

            <div className="wt-ammo-header-right">
              <span className="wt-ammo-rack-counter">
                弹药架内 <strong>{ammoCalc.inRacks}/{ammoConfig.maxAmmo}</strong>
              </span>
              <button
                className="wt-step-btn"
                onClick={handleResetAmmoConfig}
                title="重置为满弹配置"
              >
                <RotateCcw size={12} />
              </button>
              <button
                className="wt-step-btn"
                onClick={() => setShowAmmoPanel(false)}
                title="关闭弹药配置"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          <div className="wt-ammo-card-grid">
            {vehicleNativeShells.map((s) => {
              const count = ammoCounts[s.id] ?? 0;
              const maxAmmo = ammoConfig.maxAmmo;
              const pct = maxAmmo > 0 ? Math.min(100, (count / maxAmmo) * 100) : 0;
              return (
                <div
                  key={s.id}
                  className={`wt-ammo-card ${count > 0 ? 'has-ammo' : ''}`}
                >
                  <div className="wt-ammo-card-top">
                    <div className="wt-ammo-card-title-wrap">
                      <span className="wt-ammo-card-name" title={s.labelZh}>
                        {s.labelZh}
                      </span>
                      <span className={`wt-shell-type-badge kind-${s.penKind}`}>
                        {PEN_KIND_SHORT[s.penKind]}
                      </span>
                    </div>
                    <span className="wt-ammo-card-count">
                      {count}/{maxAmmo}
                    </span>
                  </div>

                  <div className="wt-ammo-slider-row">
                    <button
                      className="wt-step-btn"
                      onClick={() => handleSetShellAmmoCount(s.id, count - 1)}
                      disabled={count <= 0}
                    >
                      -
                    </button>
                    <input
                      className="wt-ammo-slider"
                      type="range"
                      min={0}
                      max={maxAmmo}
                      step={1}
                      value={count}
                      style={{ '--ammo-pct': `${pct}%` } as React.CSSProperties}
                      onChange={(e) => handleSetShellAmmoCount(s.id, Number(e.target.value))}
                    />
                    <button
                      className="wt-step-btn"
                      onClick={() => handleSetShellAmmoCount(s.id, count + 1)}
                      disabled={totalAmmoLoaded >= maxAmmo}
                    >
                      +
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="wt-ammo-footer">
            <div className="wt-ammo-footer-top">
              <label className="wt-checkbox-row" style={{ padding: 0 }}>
                <input
                  type="checkbox"
                  checked={ammoLoadoutEnabled}
                  onChange={(e) => setAmmoLoadoutEnabled(e.target.checked)}
                />
                <span>当前配置弹药分布</span>
              </label>
              <span className="wt-ammo-total-readout">{ammoSummaryText}</span>
            </div>

            <div className="wt-ammo-presets-row">
              <button
                className="wt-btn wt-ammo-preset-btn"
                onClick={() => handleApplyAmmoPreset(ammoConfig.recommendedAmmo)}
              >
                待发/推荐 ({ammoConfig.recommendedAmmo})
              </button>
              <button
                className="wt-btn wt-ammo-preset-btn"
                onClick={() => handleApplyAmmoPreset(ammoConfig.maxAmmo)}
              >
                满弹 ({ammoConfig.maxAmmo})
              </button>
              <button
                className="wt-btn wt-ammo-preset-btn"
                onClick={() => handleApplyAmmoPreset(1)}
              >
                空弹(1发)
              </button>
            </div>

            {hasBlowoutPanels && explosiveAmmoInfo.count > 0 && (
              <div
                className={`wt-ammo-blowout-warn ${
                  explosiveAmmoInfo.count >= 5 || explosiveAmmoInfo.totalTntKg >= 10 ? 'high' : ''
                }`}
              >
                <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  已装填 <strong>{explosiveAmmoInfo.count}</strong> 发高爆战斗部（总 TNT{' '}
                  <strong>{explosiveAmmoInfo.totalTntKg.toFixed(1)}kg</strong>
                  ），大量同时殉爆可能破坏防爆隔舱
                </span>
              </div>
            )}

            <div className="wt-ammo-note">
              启用后，内构预览与防护分析均按当前装填顺序仅显示/判定已携带的弹药架。
            </div>
          </div>
        </div>
      )}

      {/* War Thunder Shell Statcard Popover (Image 4 1:1 Replica + APHE Overpressure Tag) */}
      {showShellCard && activeShell && shellCalc && (
        <div className="wt-shell-card">
          <div className="wt-shell-card-head">
            <div>
              <div className="wt-shell-card-name">{activeShell.labelZh}</div>
              <div className="wt-shell-card-type">{PEN_KIND_DESC[activeShell.penKind]}</div>
              {activeShell.isTandem && (
                <div className="wt-shell-op-tag" style={{ marginRight: 6 }}>
                  <Shield size={12} />
                  <span>串联破甲 (可绕过首层爆反)</span>
                </div>
              )}
              {activeShell.hasPressureDamage === true && activeShell.penKind === 'aphe' && (
                <div className="wt-shell-op-tag">
                  <Flame size={12} />
                  <span>可触发超压 (装药超压)</span>
                </div>
              )}
            </div>
            <button
              className="wt-step-btn"
              onClick={() => setShowShellCard(false)}
              title="关闭"
            >
              <X size={13} />
            </button>
          </div>

          <div className="wt-shell-hero-grid">
            <div className="wt-shell-hero-box">
              <div className="big">{Math.round(activeShell.speedMs)} m/s</div>
              <div className="sub">出膛速度</div>
            </div>
            <div className="wt-shell-hero-box">
              <div className="big">{shellCalc.at100m.penMm} 毫米</div>
              <div className="sub">穿深 | 100米</div>
            </div>
          </div>

          <div className="wt-shell-specs">
            <div>
              <strong>{activeShell.caliberMm} 毫米</strong> - 口径
              {activeShell.damageCaliberMm && activeShell.damageCaliberMm < activeShell.caliberMm
                ? `（弹芯 ${activeShell.damageCaliberMm} 毫米）`
                : ''}
            </div>
            <div>
              <strong>{activeShell.massKg} 千克</strong> - 弹头质量
            </div>
            {activeShell.tntEquivalentKg > 0 && (
              <div style={{ color: '#fdba74' }}>
                <strong>{activeShell.tntEquivalentKg.toFixed(3)} 千克</strong> - TNT 当量
                {shellCalc.op.outerR > 0
                  ? `（高爆破甲 ${shellCalc.atDist.heSplashPenMm}mm / 超压半径 ${shellCalc.op.outerR}m）`
                  : ''}
              </div>
            )}
          </div>

          {shellCalc.rico && (
            <>
              <div className="wt-section-label" style={{ marginTop: 2 }}>
                入射角 / 跳弹几率
              </div>
              <div className="wt-rico-bar">
                <div>{shellCalc.rico.deg0}° - 0%</div>
                <div>{shellCalc.rico.deg50}° - 50%</div>
                <div style={{ color: '#fca5a5' }}>{shellCalc.rico.deg100}° - 100%</div>
              </div>
            </>
          )}

          <div className="wt-section-label">
            穿甲威力（入射角 / 距离）
          </div>
          <table className="wt-pen-table">
            <thead>
              <tr>
                <th>-</th>
                {shellCalc.matrix.distances.map((d) => (
                  <th key={d}>{d}米</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shellCalc.matrix.rows.map((row) => (
                <tr key={row.angleDeg}>
                  <td style={{ color: '#a6b7c9', fontWeight: 600 }}>{row.angleDeg}°</td>
                  {row.values.map((v, i) => (
                    <td key={i}>{v} 毫米</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Floating War Thunder Protection Readout Box (仅防护分析模式) */}
      {isAnalysisMode && hoverInfo && (
        <div className="wt-hover-box" data-testid="wt-analysis-hover-box" style={hoverBoxStyle}>
          <div className={`wt-hover-title ${hoverInfo.prediction}`}>
            {hoverInfo.predictionText}
          </div>
          <div className="wt-hover-line">入射角: {hoverInfo.impactAngleDeg}°</div>
          <div className="wt-hover-line">攻击方位角: {hoverInfo.attackAzimuthDeg}°</div>

          {hoverInfo.prediction === 'ricochet' || hoverInfo.ricochetProb >= 0.98 ? (
            <div className="wt-hover-line">
              跳弹几率: {Math.round(hoverInfo.ricochetProb * 100)}%
            </div>
          ) : (
            <>
              <div className="wt-hover-line">
                对指定弹种的等效装甲厚度: <strong>{hoverInfo.totalEffectiveMm}毫米</strong>
              </div>
              <div className="wt-hover-sub">
                {formatNodeDisplayLabel(hoverInfo.primaryNode)} · {hoverInfo.primaryNode.armorClassZh} (系数{' '}
                {(hoverInfo.layers[0]?.quality ?? 1).toFixed(2)})
              </div>
              {isBlowoutBulkheadNode(hoverInfo.primaryNode.name) && (
                <div className="wt-hover-firewall-tip">
                  <ShieldCheck size={12} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>若隔板保持完整，弹药殉爆不会危及战斗室乘员</span>
                </div>
              )}
              {hoverInfo.ricochetProb >= 0.05 && (
                <div className="wt-hover-line" style={{ color: '#7dd3fc' }}>
                  跳弹几率: {Math.round(hoverInfo.ricochetProb * 100)}%
                </div>
              )}
            </>
          )}

          {hoverInfo.expectedDamageLabels.length > 0 && hoverInfo.prediction !== 'ricochet' && (
            <div className="wt-expected-list">
              <div style={{ color: '#cbd5e1', marginBottom: 2 }}>预期伤害:</div>
              {hoverInfo.expectedDamageLabels.map((lbl) => (
                <div key={lbl}>· {lbl}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Floating War Thunder Armor / X-Ray Module Inspection Card (外模 / 装甲透视 / X-Ray 模式) */}
      {!isAnalysisMode && inspectHover && (
        <div className="wt-hover-box wt-inspect-box" data-testid="wt-inspect-hover-box" style={inspectBoxStyle}>
          <div className="wt-inspect-head">
            <div className="wt-inspect-title">{formatNodeDisplayLabel(inspectHover.node)}</div>
            <span className="wt-inspect-cat-badge">{inspectHover.categoryLabelZh}</span>
          </div>

          <div className="wt-hover-line">
            材质: <strong>{inspectHover.node.armorClassZh}</strong>
            {inspectHover.mode !== 'xray' && (
              <span style={{ color: '#94a3b8' }}>
                {' '}
                (系数 {(inspectHover.node.genericArmorQuality || inspectHover.node.armorQuality || 1).toFixed(2)})
              </span>
            )}
          </div>

          {inspectHover.mode === 'xray' ? (
            <>
              <div className="wt-hover-line">
                {inspectHover.node.category === 'crew' ? '乘员生命值: ' : '模块耐久: '}
                <strong>{inspectHover.displayHp} HP</strong>
              </div>
              {inspectHover.node.category !== 'crew' && inspectHover.node.thicknessMm > 0 && (
                <div className="wt-hover-line">
                  标称厚度: <strong>{inspectHover.node.thicknessMm} 毫米</strong>
                  {inspectHover.node.armorThroughMm > 0 &&
                  inspectHover.node.armorThroughMm !== inspectHover.node.thicknessMm ? (
                    <span style={{ color: '#94a3b8' }}>
                      {' '}
                      (穿行阻力 {inspectHover.node.armorThroughMm} 毫米)
                    </span>
                  ) : null}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="wt-hover-line">
                {inspectHover.isVolumetric && inspectHover.chordMm > 0 ? (
                  <>
                    体积穿行厚度: <strong>{inspectHover.chordMm} 毫米</strong>
                    <span style={{ color: '#94a3b8' }}> (标称 {inspectHover.node.thicknessMm} 毫米)</span>
                  </>
                ) : (
                  <>
                    标称厚度: <strong>{inspectHover.node.thicknessMm} 毫米</strong>
                  </>
                )}
              </div>
              <div className="wt-hover-line">视线入射角: {inspectHover.impactAngleDeg}°</div>
              <div className="wt-hover-line">
                等效均质钢厚度: <strong>{inspectHover.effectiveRhaMm} 毫米</strong>
                {!inspectHover.isVolumetric && inspectHover.losThicknessMm !== inspectHover.node.thicknessMm && (
                  <span style={{ color: '#94a3b8' }}> (几何穿深 {inspectHover.losThicknessMm} 毫米)</span>
                )}
              </div>
            </>
          )}

          {inspectHover.details.length > 0 && (
            <div className="wt-inspect-details">
              {inspectHover.details.map((line, i) => (
                <div key={i} className="wt-inspect-detail-line">
                  · {line}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Compact Post-Shot Hit-Cam Details (Top-Right, only after firing in analysis mode!) */}
      {isAnalysisMode && lastShot && (
        <div className="wt-hitcam-box">
          <div className="wt-panel-header" style={{ fontSize: 13.5, paddingBottom: 7, marginBottom: 8 }}>
            <span>命中详情 (Hit-Cam)</span>
            <button
              className="wt-step-btn"
              onClick={() => {
                sceneRef.current?.clearShotFX();
                setLastShot(null);
              }}
              title="关闭并返回外观"
            >
              <X size={13} />
            </button>
          </div>

          <div className={`wt-hit-verdict ${outcomeClass}`}>
            {outcomeClass === 'ammo_blowout' ? (
              <>
                <div className="wt-hit-verdict-title ammo_blowout">
                  <Flame size={14} />
                  <span>弹药泄压起火 (隔舱防护生效)</span>
                </div>
                <div style={{ fontSize: 11.5, color: '#fef3c7', marginTop: 3 }}>
                  {lastShot.ammoBlowoutDetailZh ||
                    lastShot.outcomeDetailZh ||
                    '防护弹药隔舱保持完整，弹药泄压起火未危及车组成员'}
                </div>
              </>
            ) : outcomeClass === 'destroyed_fuel' ? (
              <>
                <div className="wt-hit-verdict-title destroyed_fuel">
                  <Flame size={14} />
                  <span>{lastShot.outcomeTitleZh || '燃油爆炸击毁'}</span>
                  <span className="wt-fuel-verdict-badge">燃油爆炸击毁</span>
                </div>
                <div style={{ fontSize: 11.5, color: '#ffedd5', marginTop: 3 }}>
                  {lastShot.outcomeDetailZh}
                </div>
              </>
            ) : (
              <>
                <div style={{ fontWeight: 700, fontSize: 14 }}>{lastShot.outcomeTitleZh}</div>
                <div style={{ fontSize: 11.5, color: '#dbeafe', marginTop: 2 }}>
                  {lastShot.outcomeDetailZh}
                </div>
              </>
            )}
          </div>

          {isAmmoBlowout &&
            (outcomeClass !== 'ammo_blowout' ||
              (lastShot.outcomeDetailZh &&
                lastShot.ammoBlowoutDetailZh &&
                lastShot.outcomeDetailZh !== lastShot.ammoBlowoutDetailZh)) && (
              <div className="wt-blowout-banner">
                <ShieldCheck size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  {outcomeClass !== 'ammo_blowout'
                    ? `弹药泄压起火 (隔舱防护生效)：${
                        lastShot.ammoBlowoutDetailZh ||
                        '防护弹药隔舱保持完整，弹药泄压起火未危及车组成员'
                      }`
                    : lastShot.outcomeDetailZh}
                </span>
              </div>
            )}

          <div style={{ fontSize: 11.5, color: '#cbd5e1', marginBottom: 8, lineHeight: 1.55 }}>
            <div>
              弹药：{lastShot.shell.labelZh}
              {lastShot.shell.isTandem ? ' [串联破甲]' : ''}（{lastShot.distanceM}米 · 穿深{' '}
              {lastShot.initialPenMm}mm）
            </div>
            <div>
              入射角：{Math.round(lastShot.impactAngleDeg)}° · 方位角：{lastShot.attackAzimuthDeg}° · 跳弹率：
              {Math.round(lastShot.ricochetProb * 100)}%
            </div>
            <div>
              前向总等效装甲：<strong>{lastShot.totalEffectiveMm} 毫米</strong>
              {lastShot.spallWavesCount && lastShot.spallWavesCount > 0
                ? ` · 破片波次 ${lastShot.spallWavesCount}`
                : ''}
            </div>
          </div>

          {((lastShot.spallLinerAbsorbedCount ?? 0) > 0 ||
            (lastShot.spallLinerHitNodes?.length ?? 0) > 0) && (
            <div className="wt-spall-liner-banner" data-testid="spall-liner-badge">
              <ShieldCheck size={14} style={{ flexShrink: 0 }} />
              <span>
                防崩落内衬拦截破片: <strong>{lastShot.spallLinerAbsorbedCount ?? 0}</strong> 束
                {lastShot.spallLinerHitNodes && lastShot.spallLinerHitNodes.length > 0
                  ? `（${lastShot.spallLinerHitNodes.length} 块内衬受击）`
                  : ''}
              </span>
            </div>
          )}

          {lastShot.eraImpacts && lastShot.eraImpacts.length > 0 && (
            <div className="wt-era-impacts-wrap" data-testid="era-impacts-section">
              <div className="wt-section-label">
                爆反作用明细 ({lastShot.eraImpacts.length})
              </div>
              <div className="wt-era-impacts-list">
                {lastShot.eraImpacts.map((imp, idx) => {
                  const statusLabel = imp.isTandemBypass
                    ? '串联绕过'
                    : imp.consumedBeforeHit
                      ? '已消耗失效'
                      : imp.consumedAfterHit
                        ? '首次击穿消耗'
                        : '爆反拦截';
                  const statusCls = imp.isTandemBypass
                    ? 'tandem'
                    : imp.consumedBeforeHit
                      ? 'consumed'
                      : imp.consumedAfterHit
                        ? 'fresh'
                        : 'intact';
                  return (
                    <div className="wt-era-impact-item" key={`${imp.nodeName}-${idx}`}>
                      <div>
                        <div style={{ fontWeight: 600 }}>{imp.labelZh}</div>
                        <div style={{ fontSize: 10.5, color: '#94a3b8' }}>
                          等效削减 {Math.round(imp.effectiveReductionMm)}mm
                        </div>
                      </div>
                      <span className={`wt-era-status-tag ${statusCls}`}>{statusLabel}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {(() => {
            const visibleFireRisks = lastShot.fireRisks.filter((fr) => {
              const firePct = Math.round(fr.fireProb * 100);
              const explPct = Math.round(fr.fuelExplProb * 100);
              return (
                firePct > 0 ||
                explPct > 0 ||
                fr.triggeredFire ||
                fr.triggeredFuelExpl ||
                Boolean(fr.blockedByArmor)
              );
            });
            const totalFirePct = Math.round(lastShot.fireProbability * 100);
            const totalFuelExplPct = Math.round(lastShot.fuelExplosionProbability * 100);
            const shouldShowFireCard =
              visibleFireRisks.length > 0 ||
              totalFirePct > 0 ||
              totalFuelExplPct > 0 ||
              lastShot.fireTriggered ||
              lastShot.fuelExplosionTriggered ||
              Boolean(lastShot.fuelExplosionBlockedByArmor);
            if (!shouldShowFireCard) return null;

            return (
              <div className="wt-fire-analysis-card" data-testid="fire-fuel-analysis">
                <div className="wt-fire-analysis-head">
                  <Flame size={13} style={{ color: '#fb923c' }} />
                  <span>起火与燃油爆炸分析</span>
                </div>

                <div className="wt-fire-summary-row">
                  <div className="wt-fire-metric">
                    <span>
                      起火概率:{' '}
                      <strong data-testid="fire-probability-val">
                        {totalFirePct}%
                      </strong>
                    </span>
                    <span
                      className={`wt-fire-status-badge ${
                        lastShot.fireTriggered ? 'triggered' : 'safe'
                      }`}
                    >
                      {lastShot.fireTriggered ? '已起火' : '未起火'}
                    </span>
                  </div>
                  <div className="wt-fire-metric">
                    <span>
                      燃油爆炸概率:{' '}
                      <strong data-testid="fuel-explosion-probability-val">
                        {totalFuelExplPct}%
                      </strong>
                    </span>
                    <span
                      className={`wt-fire-status-badge ${
                        lastShot.fuelExplosionTriggered
                          ? 'expl'
                          : lastShot.fuelExplosionBlockedByArmor
                            ? 'blocked'
                            : 'safe'
                      }`}
                    >
                      {lastShot.fuelExplosionTriggered
                        ? '燃油爆炸'
                        : lastShot.fuelExplosionBlockedByArmor
                          ? '隔板阻挡'
                          : '未引爆'}
                    </span>
                  </div>
                </div>

                {visibleFireRisks.length > 0 && (
                  <div className="wt-fire-risk-list">
                    {visibleFireRisks.map((fr) => {
                      const firePct = Math.round(fr.fireProb * 100);
                      const explPct = Math.round(fr.fuelExplProb * 100);
                      const showFirePct = firePct > 0 || fr.triggeredFire;
                      const showExplPct =
                        explPct > 0 || fr.triggeredFuelExpl || Boolean(fr.blockedByArmor);
                      const spaceTag =
                        fr.category === 'fuel'
                          ? fr.fuelInHullInterior === false
                            ? '车体外置油箱'
                            : '车体内部油箱'
                          : '动力起火';
                      const tagText = fr.fireParamsPreset
                        ? `${spaceTag} · ${fr.fireParamsPreset}`
                        : spaceTag;
                      return (
                        <div className="wt-fire-risk-item" key={fr.nodeName}>
                          <div className="wt-fire-risk-left">
                            <div style={{ fontWeight: 600 }}>
                              {formatNodeDisplayLabel({ name: fr.nodeName, labelZh: fr.labelZh })}
                            </div>
                            <span className="wt-fire-risk-tag">{tagText}</span>
                          </div>
                          <div className="wt-fire-risk-right">
                            {showFirePct && (
                              <span
                                className={`wt-fire-risk-pct ${fr.triggeredFire ? 'hot' : ''}`}
                              >
                                起火 {firePct}%
                              </span>
                            )}
                            {showExplPct && (
                              <span
                                className={`wt-fire-risk-pct ${
                                  fr.triggeredFuelExpl
                                    ? 'expl'
                                    : fr.blockedByArmor
                                      ? 'blocked'
                                      : ''
                                }`}
                              >
                                {fr.blockedByArmor
                                  ? explPct > 0
                                    ? `油爆 ${explPct}% (隔板阻挡)`
                                    : '油爆被隔板阻挡'
                                  : `油爆 ${explPct}%`}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}

          {lastShot.overpressureBreachNode && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '5px 8px',
                marginBottom: 8,
                background: 'rgba(249, 115, 22, 0.2)',
                border: '1px solid rgba(249, 115, 22, 0.5)',
                fontSize: 11.5,
                color: '#fdba74',
              }}
            >
              <Flame size={14} />
              <span>超压路径：{lastShot.overpressureBreachNode}</span>
            </div>
          )}

          <div className="wt-section-label">穿过装甲层级 ({lastShot.layersHit.length})</div>
          {lastShot.layersHit.map((l, idx) => (
            <div className="wt-layer-item" key={`${l.node.name}-${idx}`}>
              <div>
                <div className="wt-layer-name-row">
                  <span style={{ fontWeight: 600 }}>{formatNodeDisplayLabel(l.node)}</span>
                  {l.generatedSpall === true && (
                    <span className="wt-spall-badge">产破片</span>
                  )}
                </div>
                <div style={{ fontSize: 10.5, color: '#94a3b8' }}>
                  {l.chordMm > 0 ? `体积穿行 ${l.chordMm}mm` : `板厚 ${l.nominalMm}mm`} × 系数
                  {l.quality.toFixed(2)} · {Math.round(l.angleDeg)}°
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div
                  style={{
                    fontWeight: 700,
                    color: l.ricocheted ? '#94a3b8' : l.penetrated ? '#4ade80' : '#f87171',
                  }}
                >
                  等效 {l.effectiveMm}mm
                </div>
                <div style={{ fontSize: 10.5, color: '#94a3b8' }}>
                  {l.ricocheted ? '强制跳弹' : l.penetrated ? `剩余 ${l.penAfterMm}mm` : '未击穿'}
                </div>
              </div>
            </div>
          ))}

          <div className="wt-section-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>毁伤内构 ({lastShot.damagedModules.length})</span>
            <span>
              乘员昏迷 {lastShot.crewKnockedOut}/{lastShot.totalCrew}
              {lastShot.crewMaxHp ? ` (${lastShot.crewMaxHp}HP)` : ''}
            </span>
          </div>
          <div style={{ maxHeight: 200, overflowY: 'auto' }}>
            {lastShot.damagedModules.length === 0 ? (
              <div style={{ fontSize: 11.5, color: '#94a3b8' }}>无内部模块受损</div>
            ) : (
              lastShot.damagedModules.map((dm) => {
                const isCrew = dm.node.category === 'crew';
                const statusText = isCrew
                  ? dm.status === 'destroyed'
                    ? '昏迷'
                    : dm.status === 'critical'
                      ? '重伤'
                      : '轻伤'
                  : dm.status === 'destroyed'
                    ? '完全损坏'
                    : dm.status === 'critical'
                      ? '重创'
                      : '受损';
                const pillClass =
                  dm.status === 'destroyed'
                    ? isCrew
                      ? 'crew-ko'
                      : 'destroyed'
                    : dm.status;

                return (
                  <div className="wt-mod-item" key={dm.node.name}>
                    <div>
                      <div style={{ fontWeight: 600 }}>{formatNodeDisplayLabel(dm.node)}</div>
                      <div style={{ fontSize: 10.5, color: '#94a3b8' }}>
                        {CAUSE_LABEL[dm.cause]} · -{dm.damageDealt} HP
                      </div>
                    </div>
                    <span className={`wt-pill ${pillClass}`}>{statusText}</span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Bottom Controls Bar (Exact Mouse Bindings!) */}
      <div className="wt-bottom-bar">
        {viewMode === 'armor' && (
          <>
            <span>薄</span>
            <div className="heatmap-gradient" />
            <span>厚</span>
            <span>|</span>
          </>
        )}
        {isAnalysisMode ? (
          <span style={{ color: '#22f03a', fontWeight: 600 }}>左键单击：发射炮弹</span>
        ) : (
          <span style={{ color: '#7dd3fc', fontWeight: 600 }}>
            鼠标悬停：查看装甲 / 内构详情（仅防护分析模式可射击）
          </span>
        )}
        <span>右键拖拽：转动视角（可自由旋转至车底仰视）</span>
        <span>滚轮：缩放</span>
        <span>按住滚轮：平移视角</span>
      </div>

      {loadingText && <div className="loading-overlay">{loadingText}</div>}
    </div>
  );
}

export default App;
