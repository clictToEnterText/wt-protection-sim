import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  Crosshair,
  Eye,
  Flame,
  Info,
  Layers,
  Play,
  RotateCcw,
  Shield,
  X,
} from 'lucide-react';
import { ProtectionScene } from './scene/ProtectionScene';
import {
  computeBasePenetrationMm,
  computeOverpressureRadiusM,
  computePenetrationMatrix,
  getRicochetSummaryAngles,
} from './sim/ballistics';
import type {
  BallisticsData,
  HoverInfo,
  ManifestData,
  ShellData,
  ShotSimulationResult,
  VehicleDmData,
  ViewMode,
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

const CAUSE_LABEL = {
  direct: '弹体直射',
  spall: '二次破片',
  aphe_burst: '装药引爆',
  overpressure: '超压冲击波',
};

const SHORT_VEHICLE_NAME: Record<string, string> = {
  germ_pzkpfw_vi_ausf_h1_tiger: '虎式 H1',
  us_m1a2_abrams: 'M1A2',
  us_m44: 'M44 敞篷',
};

export function App() {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<ProtectionScene | null>(null);

  const [manifest, setManifest] = useState<ManifestData | null>(null);
  const [ballistics, setBallistics] = useState<BallisticsData | null>(null);
  const [activeVehicleId, setActiveVehicleId] = useState<string>('');
  const [vehicleDm, setVehicleDm] = useState<VehicleDmData | null>(null);
  const [loadingText, setLoadingText] = useState<string>('正在加载战争雷霆资产数据...');

  const [viewMode, setViewMode] = useState<ViewMode>('analysis');
  const [selectedWeaponId, setSelectedWeaponId] = useState<string>('');
  const [selectedShellId, setSelectedShellId] = useState<string>('');
  const [distanceM, setDistanceM] = useState<number>(500);
  const [hideExternal, setHideExternal] = useState<boolean>(false);
  const [includeCameraPitch, setIncludeCameraPitch] = useState<boolean>(false);
  const [showShellCard, setShowShellCard] = useState<boolean>(false);

  const [hoverInfo, setHoverInfo] = useState<HoverInfo | null>(null);
  const [lastShot, setLastShot] = useState<ShotSimulationResult | null>(null);

  useEffect(() => {
    if (!viewportRef.current) return;
    const ps = new ProtectionScene(viewportRef.current, {
      onHover: (info) => setHoverInfo(info),
      onShot: (res) => setLastShot(res),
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
    (async () => {
      try {
        const res = await fetch(`/data/${activeVehicleId}/dm.json`);
        const dm = (await res.json()) as VehicleDmData;
        if (cancelled) return;
        setVehicleDm(dm);
        await sceneRef.current!.loadVehicle(dm);
        if (cancelled) return;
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

  useEffect(() => {
    if (activeShell) sceneRef.current?.setShell(activeShell);
  }, [activeShell]);

  useEffect(() => {
    sceneRef.current?.setDistance(distanceM);
  }, [distanceM]);

  useEffect(() => {
    sceneRef.current?.setViewMode(viewMode);
  }, [viewMode]);

  useEffect(() => {
    sceneRef.current?.setHideExternalArmor(hideExternal);
  }, [hideExternal]);

  useEffect(() => {
    sceneRef.current?.setIncludeCameraPitch(includeCameraPitch);
  }, [includeCameraPitch]);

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

  // Floating tooltip position (offset to bottom-right of crosshair just like WT Images 1, 2, 3, 5)
  const hoverBoxStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!hoverInfo) return undefined;
    const w = 268;
    const h = 260;
    const left = Math.min(window.innerWidth - w - 16, hoverInfo.screenX + 24);
    const top = Math.min(window.innerHeight - h - 42, Math.max(58, hoverInfo.screenY + 18));
    return { left, top };
  }, [hoverInfo]);

  const crosshairColor = useMemo(() => {
    if (!hoverInfo) return '#cbd5e1';
    switch (hoverInfo.prediction) {
      case 'penetrate':
        return '#22f03a';
      case 'marginal':
        return '#facc15';
      case 'ricochet':
        return '#94a3b8';
      case 'overpressure':
        return '#fb923c';
      default:
        return '#f04438';
    }
  }, [hoverInfo]);

  const outcomeClass = useMemo(() => {
    if (!lastShot) return '';
    if (lastShot.outcome.startsWith('destroyed')) return 'destroyed';
    return lastShot.outcome;
  }, [lastShot]);

  return (
    <div className="app-root">
      {/* 3D WebGL Viewport */}
      <div
        className={`viewport-container ${!hoverInfo ? 'default-cursor' : ''}`}
        ref={viewportRef}
      />

      {/* War Thunder Aiming Crosshair (+) at Cursor */}
      {hoverInfo && (
        <div
          className="wt-crosshair"
          style={{
            left: hoverInfo.screenX,
            top: hoverInfo.screenY,
            color: crosshairColor,
          }}
        />
      )}

      {/* Top View Mode Tabs */}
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
      </div>

      {/* Left War Thunder Protection Analysis Panel (1:1 Style from Images 1, 3, 5) */}
      <div className="wt-left-panel">
        <div className="wt-panel-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <ChevronLeft size={17} /> 防护分析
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
              {s.labelZh} [{s.penKind.toUpperCase()}]
            </option>
          ))}
        </select>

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

        {/* Action Buttons */}
        <button
          className={`wt-btn ${showShellCard ? 'primary' : ''}`}
          onClick={() => setShowShellCard((s) => !s)}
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

        <label className="wt-checkbox-row">
          <input
            type="checkbox"
            checked={hideExternal}
            onChange={(e) => setHideExternal(e.target.checked)}
          />
          <span>隐藏外部裙板与附加件</span>
        </label>

        <label className="wt-checkbox-row">
          <input
            type="checkbox"
            checked={includeCameraPitch}
            onChange={(e) => setIncludeCameraPitch(e.target.checked)}
          />
          <span>垂直入射角包含镜头角度</span>
        </label>

        {/* Camera Presets */}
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
        </div>
        <button
          className="wt-btn"
          style={{ marginTop: 6, marginBottom: 0 }}
          onClick={() => sceneRef.current?.resetCamera()}
        >
          <RotateCcw size={13} /> 重置镜头
        </button>
      </div>

      {/* War Thunder Shell Statcard Popover (Image 4 1:1 Replica!) */}
      {showShellCard && activeShell && shellCalc && (
        <div className="wt-shell-card">
          <div className="wt-shell-card-head">
            <div>
              <div className="wt-shell-card-name">{activeShell.labelZh}</div>
              <div className="wt-shell-card-type">{PEN_KIND_DESC[activeShell.penKind]}</div>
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

      {/* Floating War Thunder Protection Readout Box (1:1 Style from Images 1, 2, 3, 5!) */}
      {hoverInfo && (
        <div className="wt-hover-box" style={hoverBoxStyle}>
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
                {hoverInfo.primaryNode.labelZh} · {hoverInfo.primaryNode.armorClassZh} (系数{' '}
                {(hoverInfo.layers[0]?.quality ?? 1).toFixed(2)})
              </div>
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

      {/* Compact Post-Shot Hit-Cam Details (Top-Right, only after firing!) */}
      {lastShot && (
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
            <div style={{ fontWeight: 700, fontSize: 14 }}>{lastShot.outcomeTitleZh}</div>
            <div style={{ fontSize: 11.5, color: '#dbeafe', marginTop: 2 }}>
              {lastShot.outcomeDetailZh}
            </div>
          </div>

          <div style={{ fontSize: 11.5, color: '#cbd5e1', marginBottom: 8, lineHeight: 1.55 }}>
            <div>
              弹药：{lastShot.shell.labelZh}（{lastShot.distanceM}米 · 穿深 {lastShot.initialPenMm}mm）
            </div>
            <div>
              入射角：{Math.round(lastShot.impactAngleDeg)}° · 方位角：{lastShot.attackAzimuthDeg}° · 跳弹率：
              {Math.round(lastShot.ricochetProb * 100)}%
            </div>
            <div>
              前向总等效装甲：<strong>{lastShot.totalEffectiveMm} 毫米</strong>
            </div>
          </div>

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
                <div style={{ fontWeight: 600 }}>{l.node.labelZh}</div>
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
            </span>
          </div>
          <div style={{ maxHeight: 200, overflowY: 'auto' }}>
            {lastShot.damagedModules.length === 0 ? (
              <div style={{ fontSize: 11.5, color: '#94a3b8' }}>无内部模块受损</div>
            ) : (
              lastShot.damagedModules.map((dm) => (
                <div className="wt-mod-item" key={dm.node.name}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{dm.node.labelZh}</div>
                    <div style={{ fontSize: 10.5, color: '#94a3b8' }}>
                      {CAUSE_LABEL[dm.cause]} · -{dm.damageDealt} HP
                    </div>
                  </div>
                  <span className={`wt-pill ${dm.status}`}>
                    {dm.status === 'destroyed' ? '完全损坏' : dm.status === 'critical' ? '重创' : '受损'}
                  </span>
                </div>
              ))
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
        <span style={{ color: '#22f03a', fontWeight: 600 }}>左键单击：发射炮弹</span>
        <span>右键拖拽：转动视角</span>
        <span>滚轮：缩放</span>
        <span>按住滚轮：平移视角</span>
      </div>

      {loadingText && <div className="loading-overlay">{loadingText}</div>}
    </div>
  );
}

export default App;
