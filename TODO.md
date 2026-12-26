# 开发进度与后续可选优化清单

## 本轮已全部完成并验收通过
### 第一轮（原 4 项 TODO）
1. **模式隔离**：`visual` / `armor` / `xray` 禁止左键射击，左侧面板按模式隔离，悬停改为装甲/配件详情卡。
2. **命中回放接触过滤**：仅高亮炮弹/破片实际接触的装甲板、复合甲、爆反（ERA）与防崩落内衬。
3. **超压悬停统一文案**：悬停统一显示绿色 `能够击穿`，实际发射 Hit-Cam 仍保留 `超压击毁`。
4. **移除 3D 燃烧动画并校准燃油爆炸**：移除持续火焰/余烬粒子特效，接入 `damagemodel.blk` 隔板阻挡与乘员生命力。

### 第二轮（8 项需求）
1. 炮塔水平角与高低机俯仰角滑动条高亮标出俯仰受限区段与禁用段（基于 `limitsTable`）。
2. X-Ray 筛选配件三通道分层置顶渲染（`LAYER_BASE` → `clearDepth()` → `LAYER_XRAY_TOP` → `LAYER_FX`），覆盖外侧幽灵轮廓且配件间保持正常 3D 深度遮挡。
3. 移除外模 / 装甲透视 / X-Ray 三个模式下的炮弹落点小圆环（`impactRing`）。
4. 防护分析击穿过程平滑过渡：由实体外模淡出切换至 X-Ray 透视。
5. 贯穿车体最后一层出口装甲后不再生成/展示飞向车外的二次破片。
6. 命中回放接触过滤完整覆盖 `visualMeshes` / `xrayMeshes` / `collisionEntries` 中的爆反（ERA）。
7. Hit-Cam “起火与燃油爆炸分析”隐藏 0% 条目（全 0 时隐藏整张卡片）。
8. 油箱吸片按官方 `armor_classes.blk` / `damagemodel.blk` 校准：修复 `armorThroughMm` 重复乘材质系数 Bug（油箱等效 `12.9–14.7mm`），并按波前快照严格遵循 `stopChanceOnDeadPart`。

### 第三轮（3 项复检修复）
1. **爆反默认恢复与化石动能公式**：`keepConsumedEra` 默认改为 `false`（射击后自动恢复原漆）；移除 `ballistics.ts` 对 `kineticProtectionEquivalent` / `cumulativeProtectionEquivalent` 的错误钳制，严格按 `armorThickness × slopeEffect × quality`（上限 `*EffectiveThicknessMax`）计算；悬停详情卡展示真实公式与软包定位。
2. **X-Ray 光影与完全损毁红描边**：为车库 5 盏灯光开启 `layers.enableAll()` 彻底恢复 Pass 2 内构 3D 光影阴影；将 `BackSide` 法线外扩描边重构为**离屏 silhouette ID 掩码 + 8 方向屏幕空间轮廓合成**，修复乘员与炮管红描边断裂，并修复 `driver_dm` 误匹配 `driver_controls_xray`。
3. **燃油爆炸特效弱化与伤害校准**：大幅收敛火球/核心/冲击波环/液滴规模与时长（`0.92s`）；改为油箱中心距 + 二次平方衰减 + 隔板按比例衰减 + 单乘员取最大单源伤害（禁止多油箱线性叠加）。

## 当前验证状态
- `npx tsc --noEmit` & `vite build`：通过
- `node --test tests\*.test.ts`：**24/24 通过**
- `node tests\e2e_browser.mjs`：9 阶段全绿通过（0 控制台异常）
- 本地预览服务：`http://127.0.0.1:5173/`（未提交改动保存在工作区 8 个文件中）

## 后续可选改进（下次会话按需推进）
- `scripts/extract_tanks.py`：已补提 `genericLongRodArmorQuality` 与 `explosiveFormedProjectileArmorQuality`（与 `web/src/types.ts` 对齐，仅在 `.blk` 或 `armor_classes` 定义时写入）；待后续接入 T-80BVM / T-72B3 / Kontakt-5 时启用消费。
- 如需保留当前全部进度，可在终端审阅后执行 `git add` / `git commit`。
