# `wt-protection-sim` 项目上下文交接文档

> 新会话启动后，先阅读本文件与 `TODO.md` 即可 100% 接手项目，无需回顾旧对话历史。

## 1. 项目目标与协作方式
- **目标**：1:1 复刻《战争雷霆》（War Thunder）游戏内「防护分析（Protection Analysis）」本地 Web 3D 应用，并在完全还原游戏内击穿、等效、后效与毁伤机制的基础上扩展新功能（后续再扩全载具并打包网页版）。
- **协作方式**：用户为产品负责人（负责提需求、截图对照与验收），技术设计、拆包还原、代码实现、构建与浏览器 E2E 验收全部由 AI 独立推进。

## 2. 严格安全红线（防止触发反作弊）
- 本机原游戏目录：`E:\Steam\steamapps\common\War Thunder`
- **绝对禁止**向原游戏目录写入、修改或删除任何文件。
- 如需补充新载具 `.grp` 模型，**必须先确认 `aces.exe`、`BEService`、`EasyAntiCheat` 等游戏与反作弊进程未运行**，再以只读方式复制到工作区 `game_backup/` 中进行操作。

## 3. 本机环境与工具路径（Windows PowerShell 5.1）
> Shell 默认 `PATH` 不含以下目录，执行命令前需显式指定或临时注入 `PATH`：
- **工作区根目录**：`c:\Users\PC\.gemini\antigravity\scratch\wt-protection-sim`
- **Python 3.12**（已装 `zstandard`）：`C:\Users\PC\AppData\Local\Programs\Python\Python312\python.exe`
- **Node.js / npm**：`C:\Program Files\nodejs\`
- **Git**：`C:\Program Files\Git\cmd\`
- **VROMFS 解包工具**：`tools/wt_ext_cli/wt_ext_cli.exe`（v0.6.6）
- **Dagor 模型解析库**：`tools/Dagor-Asset-Explorer/`

## 4. 目录结构与核心文件
- `game_backup/`（gitignored）：游戏资产只读备份（`aces.vromfs.bin`、`char.vromfs.bin`、`lang.vromfs.bin`、`grp_hdr.vromfs.bin`，以及 4 辆坦克 `.grp`：虎式 H1、M1A2、M44、T-90M）。
- `data/vromfs/`（gitignored）：已解包的 JSON/CSV 官方配置：
  - `data/vromfs/aces/aces.vromfs.bin_u/`（载具 `.blk`、火炮炮弹 `.blk`、`gamedata/damage_model/*.blk`、`config/damagemodel.blk`、`config/fireparams.blk`、`config/gameparams.blk`、`config/protectionmap.blk`）
  - `data/vromfs/char/char.vromfs.bin_u/config/crew_skills.blk`（乘员生命力技能）
  - `data/vromfs/lang/lang.vromfs.bin_u/lang/`（中英文本地化）
- `scripts/`：离线数据提取与校验管线
  - `scripts/collres_v3.py`：Dagor `CollisionResource` v3 (`0xACE50003`) 字节级精确二进制解码器
  - `scripts/extract_tanks.py`：提取 `collision.glb`、`visual.glb`、`xray.glb`、`dm.json`、`ballistics.json`、`manifest.json` 到 `data/extracted/`（需同步至 `web/public/data/`）
  - `scripts/verify_extracted.py`：校验提取产物与 `web/public/data/` 的 SHA-256 一致性与数据契约
- `web/`：前端 3D 应用（Vite 6 + React 19 + TypeScript 5.7 + Three.js 0.172）
  - `web/src/types.ts`：前后端/弹道/场景共享数据结构契约
  - `web/src/sim/bvh.ts`：双层 BVH 射线加速结构
  - `web/src/sim/protectionMapWorker.ts`：防御分布图独立 Web Worker（`32×32 → 128×128`，~0.2s 出图）
  - `web/src/sim/ballistics.ts`：官方弹道穿深（DeMarre/Lanz-Odermatt）、跳弹、转正、体积复合装甲、爆反（Relict KE/CE 与串联弹）、防崩落内衬、双架构二次破片、多层装甲逐层起破片、APHE/HE 超压、防护弹药隔舱泄压、起火概率与燃油爆炸引擎
  - `web/src/scene/ProtectionScene.ts`：Three.js 3D 视口、官方 24 类 X-Ray 配色、纯黑+锐利纯红 BackSide 描边、6 类炮弹模型与钢针侵蚀减速慢放、炮塔/高低机姿态旋转、防御分布图叠加画布、全向球面视角（支持车底）
  - `web/src/App.tsx` & `web/src/styles.css`：战雷军工风格 HUD（左侧分析面板、弹药资料卡、X-Ray 11 类筛选、弹药配置、炮塔姿态、乘员生命力、指定入射角、防御分布图、Hit-Cam 毁伤与起火/燃油爆炸明细）
  - `web/tests/`：18 项 Node 单元测试 + 无头 Edge 浏览器 E2E 脚本（`e2e_browser.mjs`）

## 5. 当前已接入载具与核心能力（Git `main` 最新状态）
- **4 辆已提取载具**：
  1. `germ_pzkpfw_vi_ausf_h1_tiger`（虎式 H1，含 `PzGr.` 超压 APHE vs `PzGr. 39` 无超压对照）
  2. `us_m1a2_abrams`（M1A2 艾布拉姆斯，含首下复合装甲、外部油箱+后方 9mm 装甲钢逐层起破片、防护弹药隔舱泄压）
  3. `us_m44`（M44 155mm 敞篷榴弹炮，含敞篷超压与分装弹药）
  4. `ussr_t_90m`（T-90M 突破-3，含内外油箱、防崩落内衬 `spall_liner`、化石 Relict 爆反、装弹机、`125mm 9M119M1` 串联弹）
- **31 发测试炮弹**（覆盖 8 门主炮与 APFSDS / APHE / APCBC / APCR / HEAT-FS / HESH / HE / 串联导弹）。
- **键位规范**：右键旋转视角、左键发射炮弹（仅防护分析模式，见 `TODO.md`）、滚轮缩放、中键平移。

## 6. 常用命令速查
```powershell
# 1. 重新提取数据并同步至前端 + 校验一致性
C:\Users\PC\AppData\Local\Programs\Python\Python312\python.exe scripts\extract_tanks.py
Copy-Item -Path data\extracted\* -Destination web\public\data\ -Recurse -Force
C:\Users\PC\AppData\Local\Programs\Python\Python312\python.exe scripts\verify_extracted.py

# 2. 启动前端开发服务器 (http://127.0.0.1:5173/)
$env:PATH = "C:\Program Files\nodejs;" + $env:PATH
cd web; npm run dev

# 3. 类型检查、生产构建与全量单测 / 浏览器 E2E
$env:PATH = "C:\Program Files\nodejs;" + $env:PATH
cd web; npx tsc --noEmit; npm run build; node --test tests\*.test.ts; node tests\e2e_browser.mjs
```

## 7. 下一步待办
详见根目录 `TODO.md`。
