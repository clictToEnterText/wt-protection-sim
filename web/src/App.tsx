import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Eye,
  Flame,
  Layers,
  RotateCcw,
  Shield,
  Target,
  Trash2,
} from 'lucide-react';
import { ProtectionScene } from './scene/ProtectionScene';
import { computeBasePenetrationMm, computeOverpressureRadiusM } from './sim/ballistics';
import type {
  BallisticsData,
  HoverInfo,
  ManifestData,
  ShellData,
  ShotSimulationResult,
  VehicleDmData,
  ViewMode,
} from './types';

const PEN_KIND_LABEL: Record<ShellData['penKind'], string> = {
  aphe: 'APHE / APCBC 装药穿甲弹',
  kinetic: 'AP 实心穿甲弹',
  subcaliber: 'APCR / APDS 次口径穿甲弹',
  apfsds: 'APFSDS 尾翼稳定脱壳穿甲弹',
  heat: 'HEAT-FS 破甲弹',
  hesh: 'HESH 碎甲弹',
  he: 'HE 高爆榴弹',
};

const CAUSE_LABEL = {
  direct: '弹体直射',
  spall: '二次破片',
  aphe_burst: '装药引爆',
  overpressure: '超压冲击波',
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
  const [selectedShellId, setSelectedShellId] = useState<string>('');
  const [distanceM, setDistanceM] = useState<number>(500);
  const [hideExternal, setHideExternal] = useState<boolean>(false);
  const [showInternalXray, setShowInternalXray] = useState<boolean>(true);

  const [hoverInfo, setHoverInfo] = useState<HoverInfo | null>(null);
  const [lastShot, setLastShot] = useState<ShotSimulationResult | null>(null);

  // Initialize Three.js viewport once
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

  // Load manifest + ballistics on startup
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
          setSelectedShellId(first.defaultShellId || bData.shells[0]?.id || '');
        }
      } catch (e) {
        console.error(e);
        setLoadingText('加载数据失败，请检查控制台日志');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Load active vehicle 3D models & DM metadata
  useEffect(() => {
    if (!activeVehicleId || !sceneRef.current) return;
    let cancelled = false;
    setLoadingText('正在加载 3D 外模、装甲碰撞网格与 X-Ray 内构...');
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

  const activeShell = useMemo(() => {
    if (!ballistics) return null;
    return ballistics.shells.find((s) => s.id === selectedShellId) ?? ballistics.shells[0] ?? null;
  }, [ballistics, selectedShellId]);

  // Sync parameters into Three.js scene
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
    sceneRef.current?.setShowInternalXray(showInternalXray);
  }, [showInternalXray]);

  const shellPreview = useMemo(() => {
    if (!activeShell || !ballistics) return null;
    const base = computeBasePenetrationMm(activeShell, distanceM, ballistics);
    const op = computeOverpressureRadiusM(activeShell, vehicleDm?.isOpenTop ?? false, ballistics);
    return { ...base, op };
  }, [activeShell, ballistics, distanceM, vehicleDm]);

  const shellsByWeapon = useMemo(() => {
    if (!ballistics) return [];
    const groups = new Map<string, { label: string; shells: ShellData[] }>();
    for (const s of ballistics.shells) {
      let g = groups.get(s.weaponId);
      if (!g) {
        g = { label: s.weaponLabelZh, shells: [] };
        groups.set(s.weaponId, g);
      }
      g.shells.push(s);
    }
    return Array.from(groups.values());
  }, [ballistics]);

  const handleSelectVehicle = (vid: string) => {
    setActiveVehicleId(vid);
    const v = manifest?.vehicles.find((x) => x.id === vid);
    if (v?.defaultShellId) {
      setSelectedShellId(v.defaultShellId);
    }
  };

  // Clamp floating tooltip within window bounds
  const tooltipStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!hoverInfo) return undefined;
    const w = 290;
    const h = 230;
    const left = Math.min(window.innerWidth - w - 16, hoverInfo.screenX + 18);
    const top = Math.min(window.innerHeight - h - 16, Math.max(16, hoverInfo.screenY - 24));
    return { left, top };
  }, [hoverInfo]);

  const outcomeClass = useMemo(() => {
    if (!lastShot) return '';
    if (lastShot.outcome.startsWith('destroyed')) return 'destroyed';
    return lastShot.outcome;
  }, [lastShot]);

  return (
    <div className="app-root">
      {/* 3D WebGL Viewport */}
      <div className="viewport-container" ref={viewportRef} />

      {/* Top View Mode Bar */}
      <div className="top-bar">
        <div className="brand-badge">
          <Shield size={16} />
          <span>WT 防护分析</span>
        </div>
        <button
          className={`mode-btn ${viewMode === 'visual' ? 'active' : ''}`}
          onClick={() => setViewMode('visual')}
        >
          <Eye size={14} /> 外模
        </button>
        <button
          className={`mode-btn ${viewMode === 'armor' ? 'active' : ''}`}
          onClick={() => setViewMode('armor')}
        >
          <Shield size={14} /> 装甲透视
        </button>
        <button
          className={`mode-btn ${viewMode === 'xray' ? 'active' : ''}`}
          onClick={() => setViewMode('xray')}
        >
          <Layers size={14} /> X-Ray 内构
        </button>
        <button
          className={`mode-btn ${viewMode === 'analysis' ? 'active' : ''}`}
          onClick={() => setViewMode('analysis')}
        >
          <Crosshair size={14} /> 防护分析
        </button>
      </div>

      {/* Left Control Panel: Vehicle Selector + Shell Selector + Display Options */}
      <div className="side-panel left">
        <div className="card">
          <div className="card-title">
            <span>目标载具 ({manifest?.vehicles.length ?? 0})</span>
            {vehicleDm && (
              <span style={{ fontSize: 11, color: '#94a3b8' }}>
                {Math.round(vehicleDm.massKg / 1000)}t · {vehicleDm.crewCount}乘员
              </span>
            )}
          </div>
          <div className="vehicle-list">
            {manifest?.vehicles.map((v) => (
              <button
                key={v.id}
                className={`vehicle-item ${v.id === activeVehicleId ? 'active' : ''}`}
                onClick={() => handleSelectVehicle(v.id)}
              >
                <div className="vehicle-item-top">
                  <span>{v.nameZh}</span>
                  {v.isOpenTop && <span className="tag tag-opentop">敞篷·易超压</span>}
                </div>
                <div className="vehicle-item-sub">
                  <span>{v.nameEn}</span>
                  <span>{v.era}</span>
                </div>
              </button>
            ))}
          </div>
        </div>

        <div className="card">
          <div className="card-title">
            <span>模拟攻击弹药</span>
            {activeShell && <span className="tag tag-kind">{activeShell.caliberMm}mm</span>}
          </div>

          <div className="field-label">
            <span>火炮与弹种</span>
          </div>
          <select
            className="select-input"
            value={selectedShellId}
            onChange={(e) => setSelectedShellId(e.target.value)}
          >
            {shellsByWeapon.map((g) => (
              <optgroup key={g.label} label={g.label}>
                {g.shells.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.labelZh} [{s.penKind.toUpperCase()}]
                  </option>
                ))}
              </optgroup>
            ))}
          </select>

          <div className="field-label">
            <span>模拟交战距离</span>
            <span className="field-value">{distanceM} m</span>
          </div>
          <input
            className="slider-input"
            type="range"
            min={10}
            max={2000}
            step={10}
            value={distanceM}
            onChange={(e) => setDistanceM(Number(e.target.value))}
          />

          {activeShell && shellPreview && (
            <>
              <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 6 }}>
                {PEN_KIND_LABEL[activeShell.penKind]}
              </div>
              <div className="shell-stats-grid">
                <div className="stat-box">
                  <div className="k">{distanceM}m 垂直穿深</div>
                  <div className="v" style={{ color: '#e6a82e' }}>
                    {shellPreview.penMm} mm
                  </div>
                </div>
                <div className="stat-box">
                  <div className="k">着靶速度</div>
                  <div className="v">{Math.round(shellPreview.speedMs)} m/s</div>
                </div>
                <div className="stat-box">
                  <div className="k">TNT 当量</div>
                  <div className="v" style={{ color: activeShell.tntEquivalentKg >= 0.15 ? '#fb923c' : '#94a3b8' }}>
                    {activeShell.tntEquivalentKg > 0 ? `${activeShell.tntEquivalentKg.toFixed(2)} kg` : '无装药'}
                  </div>
                </div>
                <div className="stat-box">
                  <div className="k">超压 / 高爆破甲</div>
                  <div className="v" style={{ color: shellPreview.op.outerR > 0 ? '#f97316' : '#94a3b8' }}>
                    {shellPreview.op.outerR > 0
                      ? `${shellPreview.heSplashPenMm}mm / ${shellPreview.op.outerR}m`
                      : '无超压'}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="card">
          <div className="card-title">
            <span>视图与快捷视角</span>
          </div>
          <label className="toggle-row">
            <span>隐藏外部附加件 / 履带 / 裙板</span>
            <input
              type="checkbox"
              checked={hideExternal}
              onChange={(e) => setHideExternal(e.target.checked)}
            />
          </label>
          <label className="toggle-row">
            <span>防护分析中透视 X-Ray 内构</span>
            <input
              type="checkbox"
              checked={showInternalXray}
              onChange={(e) => setShowInternalXray(e.target.checked)}
            />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 5, marginTop: 8 }}>
            <button className="action-btn" onClick={() => sceneRef.current?.setCameraPreset('front')}>
              正面
            </button>
            <button className="action-btn" onClick={() => sceneRef.current?.setCameraPreset('side')}>
              侧面
            </button>
            <button className="action-btn" onClick={() => sceneRef.current?.setCameraPreset('rear')}>
              背面
            </button>
            <button className="action-btn" onClick={() => sceneRef.current?.setCameraPreset('top')}>
              俯视
            </button>
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
            <button className="action-btn" onClick={() => sceneRef.current?.resetCamera()}>
              <RotateCcw size={13} /> 重置视角
            </button>
            <button
              className="action-btn"
              onClick={() => {
                sceneRef.current?.clearShotFX();
                setLastShot(null);
              }}
            >
              <Trash2 size={13} /> 清除弹道
            </button>
          </div>
        </div>
      </div>

      {/* Right Panel: Hit-Cam & Shot Damage Analysis */}
      <div className="side-panel right">
        <div className="card">
          <div className="card-title">
            <span>射击模拟与毁伤回放 (Hit-Cam)</span>
            <Target size={14} />
          </div>

          {!lastShot ? (
            <div style={{ color: '#94a3b8', lineHeight: 1.6, fontSize: 12 }}>
              <p style={{ margin: '0 0 8px' }}>
                <strong style={{ color: '#eef2f6' }}>左键单击</strong> 坦克任意装甲表面，沿当前观察视角发射模拟炮弹。
              </p>
              <p style={{ margin: '0 0 6px' }}>• 悬停实时查看部位名称、装甲厚度、材质系数、入射角与等效厚度。</p>
              <p style={{ margin: '0 0 6px' }}>• 弹道引擎直接读取游戏解包的官方倾角效应、跳弹、二次破片与超压参数表。</p>
              <p style={{ margin: 0 }}>
                • <span style={{ color: '#fb923c' }}>推荐测试：</span>切换至 <strong>M44 敞篷榴弹炮</strong>，选用{' '}
                <strong>155mm M107 高爆弹</strong> 或 <strong>85mm O-365K</strong> 测试敞篷超压秒杀效果！
              </p>
            </div>
          ) : (
            <div>
              <div className={`outcome-banner ${outcomeClass}`}>
                <div className="outcome-title">{lastShot.outcomeTitleZh}</div>
                <div className="outcome-desc">{lastShot.outcomeDetailZh}</div>
              </div>

              <div className="shell-stats-grid" style={{ marginBottom: 10 }}>
                <div className="stat-box">
                  <div className="k">炮弹 / 距离</div>
                  <div className="v" style={{ fontSize: 12 }}>
                    {lastShot.shell.labelZh} · {lastShot.distanceM}m
                  </div>
                </div>
                <div className="stat-box">
                  <div className="k">入射角 / 跳弹率</div>
                  <div className="v" style={{ fontSize: 12 }}>
                    {lastShot.impactAngleDeg}° / {Math.round(lastShot.ricochetProb * 100)}%
                  </div>
                </div>
              </div>

              {lastShot.overpressureBreachNode && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '6px 8px',
                    marginBottom: 8,
                    borderRadius: 5,
                    background: 'rgba(249, 115, 22, 0.16)',
                    border: '1px solid rgba(249, 115, 22, 0.45)',
                    fontSize: 11.5,
                    color: '#fdba74',
                  }}
                >
                  <Flame size={14} />
                  <span>超压侵入路径：{lastShot.overpressureBreachNode}</span>
                </div>
              )}

              <div className="field-label" style={{ marginTop: 6 }}>
                <span>穿过装甲层级 ({lastShot.layersHit.length})</span>
                <span>等效 / 穿深</span>
              </div>
              <div style={{ maxHeight: 165, overflowY: 'auto', marginBottom: 8 }}>
                {lastShot.layersHit.map((l, idx) => (
                  <div className="layer-row" key={`${l.node.name}-${idx}`}>
                    <div>
                      <div style={{ fontWeight: 600 }}>{l.node.labelZh}</div>
                      <div style={{ fontSize: 10.5, color: '#94a3b8' }}>
                        {l.nominalMm}mm {l.node.armorClassZh} · {l.angleDeg}°
                      </div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div
                        style={{
                          fontWeight: 700,
                          color: l.ricocheted ? '#38bdf8' : l.penetrated ? '#4ade80' : '#f87171',
                        }}
                      >
                        {l.effectiveMm}mm / {l.penBeforeMm}mm
                      </div>
                      <div style={{ fontSize: 10.5, color: '#94a3b8' }}>
                        {l.ricocheted ? '跳弹' : l.penetrated ? `剩余 ${l.penAfterMm}mm` : '未击穿'}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="field-label">
                <span>毁伤内部模块 ({lastShot.damagedModules.length})</span>
                <span>
                  乘员昏迷 {lastShot.crewKnockedOut}/{lastShot.totalCrew}
                </span>
              </div>
              <div style={{ maxHeight: 220, overflowY: 'auto' }}>
                {lastShot.damagedModules.length === 0 ? (
                  <div style={{ fontSize: 11.5, color: '#64748b', padding: '4px 0' }}>无内部模块受损</div>
                ) : (
                  lastShot.damagedModules.map((dm) => (
                    <div className="module-row" key={dm.node.name}>
                      <div>
                        <div style={{ fontWeight: 600 }}>{dm.node.labelZh}</div>
                        <div style={{ fontSize: 10.5, color: '#94a3b8' }}>
                          {CAUSE_LABEL[dm.cause]} · 损伤 -{dm.damageDealt} HP
                        </div>
                      </div>
                      <span className={`status-pill status-${dm.status}`}>
                        {dm.status === 'destroyed' ? '摧毁' : dm.status === 'critical' ? '重创' : '受损'}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Hover Floating Armor Inspector Tooltip */}
      {hoverInfo && (
        <div className="hover-tooltip" style={tooltipStyle}>
          <div className="hover-header">{hoverInfo.primaryNode.labelZh}</div>
          <div className="hover-material">
            {hoverInfo.primaryNode.armorClassZh} (系数 {hoverInfo.layers[0]?.quality.toFixed(2)}) ·{' '}
            <code>{hoverInfo.primaryNode.name}</code>
          </div>
          <div className="hover-kv">
            <span className="k">基础厚度</span>
            <span className="v">{hoverInfo.primaryNode.thicknessMm} mm</span>
          </div>
          <div className="hover-kv">
            <span className="k">入射角 (法线夹角)</span>
            <span className="v">{hoverInfo.layers[0]?.impactAngleDeg ?? 0}°</span>
          </div>
          <div className="hover-kv">
            <span className="k">当前视角等效厚度</span>
            <span className="v" style={{ color: '#e6a82e' }}>
              {hoverInfo.totalEffectiveMm} mm
              {hoverInfo.layers.length > 1 ? ` (共 ${hoverInfo.layers.length} 层)` : ''}
            </span>
          </div>
          <div className="hover-kv">
            <span className="k">
              炮弹穿深 ({distanceM}m)
            </span>
            <span className="v">{hoverInfo.shellPenAtDistMm} mm</span>
          </div>
          {hoverInfo.ricochetProb > 0.01 && (
            <div className="hover-kv">
              <span className="k">跳弹概率</span>
              <span className="v" style={{ color: '#38bdf8' }}>
                {Math.round(hoverInfo.ricochetProb * 100)}%
              </span>
            </div>
          )}
          <div className={`hover-verdict verdict-${hoverInfo.prediction}`}>{hoverInfo.predictionText}</div>
        </div>
      )}

      {/* Bottom Legend & Controls Bar */}
      <div className="bottom-hud">
        <div className="heatmap-bar">
          <span>薄</span>
          <div className="heatmap-gradient" />
          <span>厚 (200mm+)</span>
        </div>
        <span>|</span>
        <span>左键拖拽：旋转视角</span>
        <span>滚轮：缩放</span>
        <span>右键拖拽：平移</span>
        <span style={{ color: '#e6a82e', fontWeight: 600 }}>左键单击：模拟开火</span>
      </div>

      {/* Loading Overlay */}
      {loadingText && (
        <div className="loading-overlay">
          <div>{loadingText}</div>
        </div>
      )}
    </div>
  );
}
export default App;
