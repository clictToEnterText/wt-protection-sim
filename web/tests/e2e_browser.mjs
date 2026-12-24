import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(WEB_DIR, 'dist');
const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function startStaticServer(rootDir) {
  const server = http.createServer((req, res) => {
    const reqUrl = (req.url || '/').split('?')[0];
    let relPath = decodeURIComponent(reqUrl);
    if (relPath === '/') relPath = '/index.html';
    const fullPath = path.resolve(rootDir, '.' + relPath);
    if (!fullPath.startsWith(rootDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(fullPath).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

async function connectEdgeCdp(url, userDataDir) {
  if (!fs.existsSync(EDGE_PATH)) {
    throw new Error(`未找到 Edge 浏览器: ${EDGE_PATH}`);
  }
  const args = [
    '--headless=new',
    '--disable-gpu-sandbox',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-webgl',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--window-size=1440,900',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    url,
  ];
  const proc = spawn(EDGE_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrText = '';
  proc.stderr.on('data', (d) => {
    stderrText += d.toString();
  });

  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  let debugPort = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Edge 提前退出 (${proc.exitCode}): ${stderrText}`);
    }
    if (fs.existsSync(portFile)) {
      const lines = fs.readFileSync(portFile, 'utf-8').trim().split(/\r?\n/);
      const p = Number(lines[0]);
      if (Number.isFinite(p) && p > 0) {
        debugPort = p;
        break;
      }
    }
    const m = stderrText.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) {
      debugPort = Number(m[1]);
      break;
    }
    await sleep(100);
  }
  if (!debugPort) {
    throw new Error(`等待 Edge DevTools 端口超时: ${stderrText}`);
  }

  let pageTarget = null;
  const tDeadline = Date.now() + 10000;
  while (Date.now() < tDeadline) {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = await res.json();
    pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (pageTarget) break;
    await sleep(100);
  }
  if (!pageTarget) {
    throw new Error('未找到 Edge Page CDP 目标');
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const runtimeErrors = [];

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      } else {
        resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params?.exceptionDetails;
      runtimeErrors.push(
        `Runtime.exceptionThrown: ${details?.text || ''} ${details?.exception?.description || ''}`,
      );
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      runtimeErrors.push(`console.error: ${txt}`);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, 15000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('DOM.enable');

  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `页面执行异常: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`,
      );
    }
    return res.result?.value;
  };

  const waitFor = async (fnExpr, timeoutMs = 15000, desc = '条件') => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await evaluate(`(${fnExpr})()`);
      if (val) return val;
      await sleep(100);
    }
    throw new Error(`等待超时 (${timeoutMs}ms): ${desc}`);
  };

  const dispatchClick = async (x, y) => {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    });
    await sleep(40);
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  };

  const dispatchMove = async (x, y) => {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    });
  };

  return { proc, ws, send, evaluate, waitFor, dispatchClick, dispatchMove, runtimeErrors };
}

async function main() {
  assert.ok(fs.existsSync(path.join(DIST_DIR, 'index.html')), '缺少 web/dist/index.html，请先构建');
  const { server, port } = await startStaticServer(DIST_DIR);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-edge-'));
  const baseUrl = `http://127.0.0.1:${port}/`;
  let cdp = null;

  try {
    cdp = await connectEdgeCdp(baseUrl, tmpDir);
    const { evaluate, waitFor, dispatchClick, dispatchMove, runtimeErrors } = cdp;

    // 1. 等待页面初始化与 4 辆载具切换栏就绪
    try {
      await waitFor(
        `() => {
          const tabs = document.querySelectorAll('.wt-vehicle-tab');
          const canvas = document.querySelector('.viewport-container canvas');
          return tabs.length === 4 && canvas && canvas.width > 100;
        }`,
        15000,
        '页面主框架与 WebGL 画布加载',
      );
    } catch (e) {
      const diag = await evaluate(`({
        readyState: document.readyState,
        title: document.title,
        tabsCount: document.querySelectorAll('.wt-vehicle-tab').length,
        canvases: Array.from(document.querySelectorAll('canvas')).map((c) => ({ w: c.width, h: c.height })),
        bodyText: document.body?.innerText?.slice(0, 400) || '',
      })`);
      throw new Error(`${e.message}\nDOM诊断: ${JSON.stringify(diag)}\nErrors: ${runtimeErrors.join(' | ')}`);
    }

    const vehicleLabels = await evaluate(
      `Array.from(document.querySelectorAll('.wt-vehicle-tab')).map((el) => el.textContent.trim())`,
    );
    assert.equal(vehicleLabels.length, 4, `载具按钮数应为 4，实际: ${vehicleLabels.join(', ')}`);
    assert.ok(vehicleLabels.includes('T-90M'), `载具栏应包含 T-90M，实际: ${vehicleLabels.join(', ')}`);
    console.log('[E2E] 1. 载具切换栏就绪:', vehicleLabels.join(' | '));

    // 切换至 T-90M
    await evaluate(`
      (() => {
        const btn = Array.from(document.querySelectorAll('.wt-vehicle-tab')).find((b) => b.textContent.trim() === 'T-90M');
        if (!btn) throw new Error('找不到 T-90M 按钮');
        btn.click();
      })()
    `);

    await waitFor(
      `() => {
        const meta = document.querySelector('.wt-vehicle-meta')?.textContent || '';
        const selects = document.querySelectorAll('select.wt-select');
        const weaponOpts = selects[0] ? Array.from(selects[0].options).map((o) => o.textContent.trim()) : [];
        return meta.includes('T-90M') && weaponOpts.some((t) => t.includes('2A46M-5 (T-90M)'));
      }`,
      15000,
      '切换并加载 T-90M 模型与武器列表',
    );

    const weaponAndShellInfo = await evaluate(`
      (() => {
        const selects = document.querySelectorAll('select.wt-select');
        const weapons = Array.from(selects[0].options).map((o) => o.textContent.trim());
        const shells = Array.from(selects[1].options).map((o) => ({ value: o.value, text: o.textContent.trim() }));
        return { weapons, shells };
      })()
    `);
    const count2a46 = weaponAndShellInfo.weapons.filter((w) => w.includes('2A46M-5')).length;
    assert.equal(count2a46, 1, `125mm 2A46M-5 炮管应仅出现 1 次，实际: ${weaponAndShellInfo.weapons.join(', ')}`);
    const shellTexts = weaponAndShellInfo.shells.map((s) => s.text).join(' | ');
    assert.ok(shellTexts.includes('3BM60'), `炮弹列表应含 3BM60: ${shellTexts}`);
    assert.ok(shellTexts.includes('3BK18M'), `炮弹列表应含 3BK18M: ${shellTexts}`);
    assert.ok(shellTexts.includes('9M119M1') && shellTexts.includes('串联破甲'), `炮弹列表应含 9M119M1 [串联破甲]: ${shellTexts}`);
    console.log('[E2E] 2. T-90M 武器去重与炮弹验证通过');

    // 切换至正面镜头并获取画布包围盒
    await evaluate(`
      (() => {
        const btn = Array.from(document.querySelectorAll('.wt-cam-grid button')).find((b) => b.textContent.trim() === '正面');
        btn?.click();
      })()
    `);
    await sleep(450);

    const canvasRect = await evaluate(`
      (() => {
        const r = document.querySelector('.viewport-container').getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      })()
    `);
    const centerX = Math.round(canvasRect.left + canvasRect.width * 0.5);
    const centerY = Math.round(canvasRect.top + canvasRect.height * 0.52);

    // 2. R1: 先单发射击进入 Hit-Cam 回放，再不点"返回外观"直接点击"防御分布图"
    await dispatchClick(centerX, centerY);
    await waitFor(
      `() => Boolean(document.querySelector('.wt-hitcam-box'))`,
      8000,
      '单发命中进入 Hit-Cam 回放',
    );

    // 不点击返回外观，直接点击“防御分布图”
    await evaluate(`document.querySelector('[data-testid="protmap-toggle-btn"]').click()`);
    await waitFor(
      `() => {
        const card = document.querySelector('[data-testid="protmap-status-card"]');
        const elapsed = document.querySelector('[data-testid="protmap-elapsed"]');
        return Boolean(card && elapsed && !card.textContent.includes('扫描中'));
      }`,
      8000,
      '防御分布图扫描完成',
    );

    const pmInspect = await evaluate(`
      (() => {
        const elapsedText = document.querySelector('[data-testid="protmap-elapsed"]')?.textContent || '';
        const pmCanvas = Array.from(document.querySelectorAll('.viewport-container canvas')).find((c) => c.style.zIndex === '4');
        if (!pmCanvas) return { found: false };
        const style = getComputedStyle(pmCanvas);
        const ctx = pmCanvas.getContext('2d');
        const img = ctx.getImageData(0, 0, pmCanvas.width, pmCanvas.height).data;
        let colored = 0;
        for (let i = 0; i < img.length; i += 16) {
          if (img[i + 3] > 20 && (img[i] > 30 || img[i + 1] > 30)) colored++;
        }
        return {
          found: true,
          display: style.display,
          width: pmCanvas.width,
          height: pmCanvas.height,
          colored,
          elapsedText,
        };
      })()
    `);
    assert.ok(pmInspect.found, '未找到防御分布图叠加层 pmCanvas');
    assert.notEqual(pmInspect.display, 'none', '防御分布图开启后 pmCanvas 不应隐藏');
    assert.ok(pmInspect.width > 0 && pmInspect.height > 0);
    assert.ok(pmInspect.colored > 50, `pmCanvas 应包含非透明着色像素，采样数: ${pmInspect.colored}`);
    const elapsedMatch = pmInspect.elapsedText.match(/(\d+)\s*ms/);
    assert.ok(elapsedMatch, `未能解析耗时: ${pmInspect.elapsedText}`);
    const elapsedMs = Number(elapsedMatch[1]);
    assert.ok(elapsedMs < 5000, `防御分布图耗时应 < 5000ms，实际 ${elapsedMs}ms`);
    console.log(`[E2E] 3. R1 单发回放直开防御分布图通过: ${elapsedMs}ms, coloredSamples=${pmInspect.colored}`);

    // 3. R2: 炮塔方向角与高低机俯仰角控制 + limitsTable 钳制
    const setReactInput = async (testId, val) => {
      await evaluate(`
        (() => {
          const el = document.querySelector('[data-testid="${testId}"]');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, '${val}');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        })()
      `);
    };

    await setReactInput('turret-yaw-input', '170');
    await setReactInput('gun-pitch-input', '-6');
    await sleep(150);

    const clampCheck = await evaluate(`
      (() => ({
        yaw: document.querySelector('[data-testid="turret-yaw-input"]').value,
        pitch: document.querySelector('[data-testid="gun-pitch-input"]').value,
        hint: document.querySelector('[data-testid="gun-pitch-limit-hint"]')?.textContent || '',
      }))()
    `);
    assert.equal(clampCheck.yaw, '170');
    assert.equal(Number(clampCheck.pitch), -3, `|yaw|=170° 时最小俯角应钳制为 -3°，实际: ${clampCheck.pitch}`);
    assert.ok(clampCheck.hint.includes('-3°'), `应显示受限提示，实际: ${clampCheck.hint}`);

    // 偏转 90° 俯仰 +10°，等待防御分布图自动重算完成
    await setReactInput('turret-yaw-input', '90');
    await setReactInput('gun-pitch-input', '10');
    await sleep(250);
    await waitFor(
      `() => {
        const card = document.querySelector('[data-testid="protmap-status-card"]');
        const elapsed = document.querySelector('[data-testid="protmap-elapsed"]');
        return Boolean(card && elapsed && !card.textContent.includes('扫描中'));
      }`,
      8000,
      '炮塔偏转后防御分布图自动刷新完成',
    );
    const rotElapsed = await evaluate(`document.querySelector('[data-testid="protmap-elapsed"]')?.textContent || ''`);
    console.log(`[E2E] 4. R2 炮塔旋转(170°钳制=-3°, 90°/+10°)及分布图刷新通过: ${rotElapsed}`);

    // 点击回正 (0°/0°)
    await evaluate(`document.querySelector('[data-testid="turret-pose-reset"]').click()`);
    await sleep(150);
    const resetCheck = await evaluate(`
      ({
        yaw: document.querySelector('[data-testid="turret-yaw-input"]').value,
        pitch: document.querySelector('[data-testid="gun-pitch-input"]').value,
      })
    `);
    assert.equal(resetCheck.yaw, '0');
    assert.equal(resetCheck.pitch, '0');

    // 关闭防御分布图以便直观验证单发 ERA/内衬/油箱命中
    await evaluate(`document.querySelector('[data-testid="protmap-toggle-btn"]').click()`);
    await sleep(150);

    // 4. R4: Relict 爆反首发消耗、同点第 2 发失效、以及 9M119M1 串联绕过
    await evaluate(`
      (() => {
        const btn = Array.from(document.querySelectorAll('.wt-cam-grid button')).find((b) => b.textContent.trim() === '正面');
        btn?.click();
      })()
    `);
    await sleep(650);

    // 选中 125mm_3bk_18m
    await evaluate(`
      (() => {
        const sel = document.querySelectorAll('select.wt-select')[1];
        const opt = Array.from(sel.options).find((o) => o.textContent.includes('3BK18M'));
        if (!opt) throw new Error('未找到 3BK18M 选项');
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()
    `);
    await evaluate(`document.querySelector('[data-testid="reset-damage-state-btn"]').click()`);
    await sleep(150);

    // 在正面车体首上与炮塔脸颊区域探测可触发 Relict ERA 的靶点（先试探，找到后重置损伤再做 1/2 发对比）
    let eraPoint = null;
    for (const dy of [-0.04, 0.02, 0.07, -0.08, 0.11]) {
      for (const dx of [-0.09, 0.09, -0.05, 0.05, -0.13, 0.13]) {
        if (eraPoint) break;
        const px = Math.round(canvasRect.left + canvasRect.width * (0.5 + dx));
        const py = Math.round(canvasRect.top + canvasRect.height * (0.5 + dy));
        await dispatchClick(px, py);
        await sleep(160);
        const eraTxt = await evaluate(`document.querySelector('[data-testid="era-impacts-section"]')?.textContent || ''`);
        if (eraTxt.includes('等效削减')) {
          eraPoint = { px, py, eraTxt };
        }
      }
    }
    assert.ok(eraPoint, '正面视角未找到可触发 Relict 爆反作用明细的瞄准点');
    console.log(`[E2E] 锁定 Relict ERA 靶点 (${eraPoint.px}, ${eraPoint.py})`);

    // 重置损伤与爆反状态，再对同一靶点执行干净的第 1 发 & 第 2 发对比
    await evaluate(`document.querySelector('[data-testid="reset-damage-state-btn"]').click()`);
    await sleep(150);

    // 第 1 发射击 (3BK18M)
    await dispatchClick(eraPoint.px, eraPoint.py);
    await waitFor(
      `() => Boolean(document.querySelector('[data-testid="era-impacts-section"]'))`,
      6000,
      '3BK18M 首发射击命中 ERA',
    );
    const eraShot1 = await evaluate(`
      ({
        section: document.querySelector('[data-testid="era-impacts-section"]').textContent,
        consumedCount: document.querySelector('[data-testid="consumed-era-count"]').textContent,
      })
    `);
    assert.ok(eraShot1.section.includes('等效削减'), `首发射应显示等效削减: ${eraShot1.section}`);
    assert.ok(
      eraShot1.section.includes('首次击穿消耗') || eraShot1.section.includes('爆反拦截'),
      `首发射 ERA 状态异常: ${eraShot1.section}`,
    );
    assert.ok(!eraShot1.consumedCount.includes('已消耗 0 块'), `已消耗爆反计数应 > 0: ${eraShot1.consumedCount}`);

    // 第 2 发射击同一像素点 (验证爆反已消耗失效)
    await dispatchClick(eraPoint.px, eraPoint.py);
    await waitFor(
      `() => (document.querySelector('[data-testid="era-impacts-section"]')?.textContent || '').includes('已消耗失效')`,
      6000,
      '3BK18M 同点第 2 发射击观测到爆反已消耗失效',
    );

    // 切换 9M119M1 并重置爆反，验证串联破甲绕过
    await evaluate(`
      (() => {
        const sel = document.querySelectorAll('select.wt-select')[1];
        const opt = Array.from(sel.options).find((o) => o.textContent.includes('9M119M1'));
        if (!opt) throw new Error('未找到 9M119M1 选项');
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()
    `);
    await waitFor(
      `() => Boolean(document.querySelector('[data-testid="tandem-shell-badge"]'))`,
      3000,
      '串联破甲标识显示',
    );
    await evaluate(`document.querySelector('[data-testid="reset-damage-state-btn"]').click()`);
    await sleep(150);
    await dispatchClick(eraPoint.px, eraPoint.py);
    await waitFor(
      `() => (document.querySelector('[data-testid="era-impacts-section"]')?.textContent || '').includes('串联绕过')`,
      6000,
      '9M119M1 观测到串联绕过',
    );
    console.log('[E2E] 5. R4 Relict 爆反消耗与 9M119M1 串联绕过验证通过');

    // 5. R3 & R4: 切换侧面视角并用 3BM60 射击车体侧前（含 spall_liner 与油箱），验证起火/燃油爆炸分析与内衬拦截
    await evaluate(`
      (() => {
        const sel = document.querySelectorAll('select.wt-select')[1];
        const opt = Array.from(sel.options).find((o) => o.textContent.includes('3BM60'));
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        const sideBtn = Array.from(document.querySelectorAll('.wt-cam-grid button')).find((b) => b.textContent.trim() === '侧面');
        sideBtn?.click();
      })()
    `);
    await sleep(450);

    let sawFireAnalysis = false;
    let sawSpallLiner = false;
    let fireText = '';
    let spallText = '';

    // 侧面视角下，扫描前部至中部车体区域以触发油箱起火分析与内衬拦截
    for (const dx of [0.10, 0.06, 0.02, -0.02, 0.14]) {
      for (const dy of [0.06, 0.02, -0.02]) {
        if (sawFireAnalysis && sawSpallLiner) break;
        const px = Math.round(canvasRect.left + canvasRect.width * (0.5 + dx));
        const py = Math.round(canvasRect.top + canvasRect.height * (0.5 + dy));
        await dispatchClick(px, py);
        await sleep(180);
        const state = await evaluate(`
          ({
            fire: document.querySelector('[data-testid="fire-fuel-analysis"]')?.textContent || '',
            fireVal: document.querySelector('[data-testid="fire-probability-val"]')?.textContent || '',
            explVal: document.querySelector('[data-testid="fuel-explosion-probability-val"]')?.textContent || '',
            liner: document.querySelector('[data-testid="spall-liner-badge"]')?.textContent || '',
          })
        `);
        if (state.fire && state.fireVal.includes('%') && state.explVal.includes('%')) {
          sawFireAnalysis = true;
          fireText = `${state.fireVal} / ${state.explVal}`;
        }
        if (state.liner && state.liner.includes('防崩落内衬拦截破片')) {
          sawSpallLiner = true;
          spallText = state.liner;
        }
      }
    }
    assert.ok(sawFireAnalysis, '未在侧面车体命中中观测到 [data-testid="fire-fuel-analysis"]');
    assert.ok(sawSpallLiner, '未在侧面车体命中中观测到 [data-testid="spall-liner-badge"]');
    console.log(`[E2E] 6. R3/R4 起火燃油爆炸(${fireText}) 与防崩落内衬(${spallText}) 验证通过`);

    // 6. 验证全程无任何 console.error 或未捕获运行期异常
    assert.equal(
      runtimeErrors.length,
      0,
      `浏览器存在未捕获异常或 console.error:\n${runtimeErrors.join('\n')}`,
    );
    console.log('[E2E ALL PASS] 无头 Edge 浏览器 E2E 全流程验证通过（0 控制台异常）');
  } finally {
    try {
      cdp?.ws?.close();
    } catch {}
    try {
      if (cdp?.proc && cdp.proc.exitCode === null) {
        cdp.proc.kill('SIGTERM');
      }
    } catch {}
    try {
      server.close();
    } catch {}
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error('[E2E FAIL]', err);
  process.exit(1);
});
