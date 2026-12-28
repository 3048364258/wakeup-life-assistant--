'use strict';
/* 真机运行时验证：用真实 Electron 加载真实 main.js / preload.js / index.html，
   通过真实 DOM、真实 IPC、真实主进程调度走一遍关键路径，
   验证 tools/selfcheck.js（纯 Node 桩）覆盖不到的行为。

   用法：
     set WA_RUNTIME_DIR=<临时目录>
     npx electron tools/verify_runtime.js --phase=1
     npx electron tools/verify_runtime.js --phase=2
   阶段一结束时不走正常退出流程（process.exit 硬杀），模拟"响铃中被强杀"；
   阶段二在同一数据目录重新启动，验证逃逸判定与不死锁。
   数据目录被重定向到临时目录，不会碰用户真实数据。 */
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const TMP = process.env.WA_RUNTIME_DIR;
if (!TMP) { console.error('缺少 WA_RUNTIME_DIR'); process.exit(2); }
fs.mkdirSync(TMP, { recursive: true });
app.setPath('userData', TMP);

const OUT = path.join(TMP, 'runtime-report.json');
const results = [];
const ok = (name, detail) => results.push({ name, pass: true, detail: detail || '' });
const bad = (name, detail) => results.push({ name, pass: false, detail: detail || '' });
const info = (name, detail) => results.push({ name, pass: true, skip: true, detail: detail || '' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const logText = () => { try { return fs.readFileSync(path.join(TMP, 'app.log'), 'utf8'); } catch (_) { return ''; } };
const pendingFile = () => path.join(TMP, 'ring-pending.json');
const readPending = () => { try { return JSON.parse(fs.readFileSync(pendingFile(), 'utf8')); } catch (_) { return null; } };
const pad = n => String(n).padStart(2, '0');

let win = null;
let T = null;
const js = code => win.webContents.executeJavaScript(code, true);

const PAGE_HELPERS = `
window.__errs = [];
window.addEventListener('error', e => window.__errs.push('error: ' + ((e.error && e.error.stack) || e.message)));
window.addEventListener('unhandledrejection', e => window.__errs.push('rejection: ' + ((e.reason && e.reason.stack) || e.reason)));
window.__t = {
  cell() { const m = document.querySelector('#r-question .mcell.player'); return m ? { x: +m.dataset.x, y: +m.dataset.y } : null; },
  grid() {
    const cells = [...document.querySelectorAll('#r-question .mcell')];
    if (!cells.length) return null;
    const W = Math.max(...cells.map(c => +c.dataset.x)) + 1;
    const g = [];
    cells.forEach(c => { g[+c.dataset.y] = g[+c.dataset.y] || []; g[+c.dataset.y][+c.dataset.x] = c.classList.contains('wall') ? 1 : (c.classList.contains('goal') ? 2 : 0); });
    return { W, H: g.length, g };
  },
  path() {
    const G = this.grid(), s = this.cell(); if (!G || !s) return null;
    const key = (x, y) => x + ',' + y, prev = new Map(), q = [[s.x, s.y]];
    prev.set(key(s.x, s.y), null);
    const D = [[0, -1, 'ArrowUp'], [0, 1, 'ArrowDown'], [-1, 0, 'ArrowLeft'], [1, 0, 'ArrowRight']];
    while (q.length) {
      const [x, y] = q.shift();
      if (G.g[y][x] === 2) {
        const out = []; let k = key(x, y);
        while (prev.get(k)) { const p = prev.get(k); out.unshift(p.dir); k = key(p.x, p.y); }
        return out;
      }
      for (const [dx, dy, dir] of D) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || ny >= G.H || nx >= G.W || G.g[ny][nx] === 1) continue;
        if (prev.has(key(nx, ny))) continue;
        prev.set(key(nx, ny), { x, y, dir }); q.push([nx, ny]);
      }
    }
    return null;
  },
  press(dir) { document.dispatchEvent(new KeyboardEvent('keydown', { key: dir, bubbles: true, cancelable: true })); },
  waitFor(sel, ms) { return new Promise((res, rej) => { const t0 = Date.now(); (function loop() { if (document.querySelector(sel)) return res(true); if (Date.now() - t0 > (ms || 4000)) return rej(new Error('timeout ' + sel)); setTimeout(loop, 60); })(); }); },
  ringState() {
    const appEl = document.querySelector('.app');
    const masks = [...document.querySelectorAll('.mask')];
    return {
      shown: document.getElementById('ring').classList.contains('show'),
      appInert: !!appEl && appEl.hasAttribute('inert'),
      masksInert: masks.length > 0 && masks.every(m => m.hasAttribute('inert')),
      bodyRinging: document.body.classList.contains('ringing'),
      hasMaze: !!document.querySelector('#r-question .maze'),
      pointer: appEl ? getComputedStyle(appEl).pointerEvents : ''
    };
  },
  diag() {
    const g = id => { const el = document.getElementById(id); return el ? el.className + ' | ' + (el.textContent || '').trim().slice(0, 60) : '(missing)'; };
    return {
      errs: window.__errs.slice(-6),
      ring: g('ring'), card: g('r-task-card'), done: g('r-done'), prog: g('r-prog'),
      label: g('r-label'), kind: g('r-kind'), toast: g('toast'),
      q: (document.getElementById('r-question').innerHTML || '').slice(0, 120)
    };
  }
};
true;
`;

async function boot() {
  T = require(path.join(ROOT, 'src', 'main.js')).__test;
  for (let i = 0; i < 80 && !win; i++) { await sleep(250); win = BrowserWindow.getAllWindows()[0]; }
  if (!win) throw new Error('主进程没有创建窗口');
  await new Promise(r => win.webContents.once('did-finish-load', r));
  await sleep(700);
  await js(PAGE_HELPERS);
}

function writeReport() {
  let prev = { results: [] };
  try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (_) {}
  const all = (prev.results || []).concat(results);
  fs.writeFileSync(OUT, JSON.stringify({
    when: new Date().toISOString(),
    total: all.length,
    pass: all.filter(r => r.pass).length,
    fail: all.filter(r => !r.pass).length,
    results: all
  }, null, 2));
  console.log('=== 运行时验证（本阶段） ===');
  results.forEach(r => console.log((r.pass ? (r.skip ? '[SKIP] ' : '[ OK ] ') : '[FAIL] ') + r.name + (r.detail && !r.pass ? ' :: ' + r.detail : '')));
  console.log(`本阶段 ${results.filter(r => r.pass).length} 通过 / ${results.filter(r => !r.pass).length} 失败`);
}

/* ============ 阶段一：正常路径 + 强杀 ============ */
async function phase1() {
  await boot();

  /* 1. 暴露面 */
  const s = await js(`(() => { const A = window.AlarmDesktop || {}; return { has: typeof A, keys: Object.keys(A), quit: typeof A.quit, ipc: typeof window.ipcRenderer, require: typeof window.require, process: typeof window.process }; })()`);
  if (s.has === 'object' && s.quit === 'undefined' && s.ipc === 'undefined' && s.require === 'undefined' && s.process === 'undefined') {
    ok('preload 只暴露白名单：无 quit() / ipcRenderer / require / process');
  } else bad('preload 暴露面异常', JSON.stringify(s));

  /* 2. 首屏 */
  const home = await js(`(() => ({ title: document.title, alarmList: !!document.getElementById('alarm-list'), tabs: document.querySelectorAll('#tabbar [data-v]').length, growth: Store.data.growth, pet: !!Store.data.pet, ringing: document.body.classList.contains('ringing') }))()`);
  if (home.alarmList && home.tabs >= 4 && home.growth && typeof home.growth.xp === 'number' && home.pet) {
    ok('首屏渲染正常，养成数据（等级/经验/宠物）已初始化');
  } else bad('首屏渲染异常', JSON.stringify(home));
  if (!home.ringing) ok('未响铃时底层界面不处于锁定态'); else bad('未响铃却处于锁定态');

  /* 3. 真实 UI 建闹钟（回归 persistAlarms 自递归崩溃） */
  const created = await js(`(async () => {
    try {
      document.getElementById('add-alarm-btn').click();
      await window.__t.waitFor('#ef-time', 3000);
      const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
      set('ef-time', '06:30'); set('ef-label', '运行时验证');
      document.querySelector('#ef-types [data-type="maze"]').click();
      document.getElementById('ef-minus').click(); document.getElementById('ef-minus').click();
      document.getElementById('edit-save').click();
      await new Promise(r => setTimeout(r, 300));
      const saved = JSON.parse(localStorage.getItem('wa.alarms') || '[]');
      return { count: saved.length, alarm: saved[0] || null, maskOpen: document.getElementById('edit-mask').classList.contains('show') };
    } catch (e) { return { threw: String(e && e.stack || e) }; }
  })()`);
  if (created.threw) bad('UI 保存闹钟抛异常', created.threw);
  else if (created.count === 1 && created.alarm && created.alarm.task && created.alarm.task.type === 'maze' && !created.maskOpen) {
    ok('真实 UI 保存闹钟成功，persistAlarms 不再无限递归（原版此处必崩）');
  } else bad('UI 保存闹钟结果异常', JSON.stringify(created));

  await sleep(300);
  if (/同步闹钟 1 个/.test(logText())) ok('闹钟快照已同步到主进程，主进程按新表调度');
  else bad('闹钟未同步到主进程', logText().slice(-300));

  /* 4. 主进程真实调度触发响铃 */
  const base = await js(`Store.data.alarms[0]`);
  const now = new Date();
  const fireNow = Object.assign({}, base, {
    time: pad(now.getHours()) + ':' + pad(now.getMinutes()),
    enabled: true, repeat: [now.getDay()]
  });
  T.resetState();
  T.setAlarms([fireNow]);
  T.fireAlarm(fireNow, 0);
  await sleep(1400);

  const rs = await js(`window.__t.ringState()`);
  if (rs.shown && rs.hasMaze) ok('主进程 fireAlarm → 真实页面弹出响铃并渲染迷宫题');
  else bad('响铃未正确弹出', JSON.stringify(rs));
  if (rs.appInert && rs.masksInert && rs.bodyRinging) ok('响铃期间底层界面与全部弹层被 inert 锁定（无法清空数据/删闹钟/取消密码）');
  else bad('响铃期间底层界面未锁定', JSON.stringify(rs));
  if (rs.pointer === 'none') ok('CSS 兜底：锁定期间底层 pointer-events:none');
  else info('CSS 兜底未生效（inert 已生效）', rs.pointer);

  const p0 = readPending();
  if (p0 && p0.alarmId === fireNow.id) ok('响铃现场先落盘（ring-pending.json），强杀可被检出');
  else bad('响铃现场未落盘', JSON.stringify(p0));

  const quitReq = await js(`window.AlarmDesktop.invoke('quit:request')`);
  if (quitReq && quitReq.blocked === true) ok('响铃期间退出请求被主进程拦截（密码也不管用）');
  else bad('响铃期间退出未被拦截', JSON.stringify(quitReq));

  const submitBlocked = await js(`window.AlarmDesktop.invoke('quit:submit', 'whatever')`);
  if (submitBlocked && submitBlocked.blocked === true) ok('响铃期间即使提交退出密码也被拒绝');
  else bad('响铃期间退出密码未被拒绝', JSON.stringify(submitBlocked));

  /* 5. 迷宫：单步精确 + 走通 */
  const b4 = await js(`({ hist: Store.data.history.length, xp: Store.data.growth.xp })`);
  const step1 = await js(`(async () => {
    const p = window.__t.path(); if (!p) return { err: 'no path', grid: window.__t.grid() };
    const b = window.__t.cell(); window.__t.press(p[0]);
    await new Promise(r => setTimeout(r, 150));
    const a = window.__t.cell();
    return { dir: p[0], dist: Math.abs(a.x - b.x) + Math.abs(a.y - b.y), len: p.length };
  })()`);
  if (step1.err) bad('迷宫路径求解失败', JSON.stringify(step1));
  else if (step1.dist === 1) ok('一次按键只走一格（旧版残留监听器会一次走两格/跳题）');
  else bad('一次按键位移异常', JSON.stringify(step1));

  const solved = await js(`(async () => {
    const p = window.__t.path(); if (!p) return { err: 'no path after first step' };
    for (const d of p) { window.__t.press(d); await new Promise(r => setTimeout(r, 70)); }
    await new Promise(r => setTimeout(r, 400));
    return { done: !document.getElementById('r-done').classList.contains('hide'), sub: document.getElementById('r-done-sub').textContent };
  })()`);
  if (solved.done) ok('迷宫走通后进入完成页', solved.sub); else bad('迷宫走通后未进入完成页', JSON.stringify(solved));

  /* 6. 完成收尾 */
  await js(`document.getElementById('r-finish').click()`);
  await sleep(800);
  const af = await js(`(() => { const a = document.querySelector('.app'); return { shown: document.getElementById('ring').classList.contains('show'), inert: a.hasAttribute('inert'), ringing: document.body.classList.contains('ringing'), hist: Store.data.history.length, xp: Store.data.growth.xp, last: Store.data.history[Store.data.history.length - 1] }; })()`);
  if (!af.shown && !af.inert && !af.ringing) ok('完成后响铃层关闭、底层界面解锁');
  else bad('完成后未正确解锁', JSON.stringify(af));
  if (af.hist === b4.hist + 1 && af.last && af.last.type === 'wake' && af.last.result === 'success') ok('真实完成记入 wake 成功历史');
  else bad('完成记录异常', JSON.stringify(af));
  if (af.xp > b4.xp) ok('真实完成获得经验（' + b4.xp + ' → ' + af.xp + '）');
  else bad('真实完成未获得经验', JSON.stringify({ b4, af }));
  if (!readPending()) ok('完成后响铃现场标记被清除（不会被误判为强杀）');
  else bad('完成后 pending 未清除', JSON.stringify(readPending()));

  const snoozeNode = await js(`!!document.getElementById('r-snooze-min')`);
  if (snoozeNode) ok('贪睡按钮里的 #r-snooze-min 节点在第一次响铃后仍然存在（回归：innerHTML 重写删节点）');
  else bad('#r-snooze-min 被 innerHTML 重写删掉，下一次响铃会锁死用户');

  /* 7. 第二次响铃：上一轮的监听器/定时器必须已清理 */
  T.resetState();
  T.setAlarms([fireNow]);
  T.fireAlarm(fireNow, 0);
  await sleep(1200);
  const second = await js(`(async () => {
    const diag = window.__t.diag();
    if (!document.getElementById('ring').classList.contains('show')) return { err: 'second ring 未显示', diag };
    if (!document.querySelector('#r-question .maze')) return { err: 'second ring 未渲染迷宫', diag };
    const p = window.__t.path(); if (!p) return { err: 'no path', diag };
    const b = window.__t.cell(); window.__t.press(p[0]);
    await new Promise(r => setTimeout(r, 150));
    const a = window.__t.cell();
    return { dist: Math.abs(a.x - b.x) + Math.abs(a.y - b.y), shown: document.getElementById('ring').classList.contains('show'), diag };
  })()`);
  if (second.err) bad('第二次响铃未能正常渲染', JSON.stringify(second));
  else if (second.dist === 1 && second.shown) ok('第二次响铃依然单步精确：上一轮键盘监听器已彻底清理');
  else bad('第二次响铃出现监听器叠加', JSON.stringify(second));

  /* 8. 贪睡：主进程记账 + 贪睡窗口内不判逃逸 */
  const snoozeCfg = await js(`({ snooze: !!Store.data.settings.snooze, max: Store.data.settings.snoozeMax })`);
  const before = readPending();
  const snoozeRes = await js(`(async () => { document.getElementById('r-snooze').click(); await new Promise(r => setTimeout(r, 600)); return { shown: document.getElementById('ring').classList.contains('show') }; })()`);
  const pSnooze = readPending();
  if (pSnooze && Number(pSnooze.snoozedUntil) > Date.now() && Number(pSnooze.snoozeCount) === 1) {
    ok('贪睡由主进程记账并落盘（次数不可靠刷新重置）', 'count=' + pSnooze.snoozeCount);
  } else bad('贪睡未由主进程记账', JSON.stringify({ before, pSnooze, snoozeCfg }));
  if (!snoozeRes.shown) ok('贪睡后响铃层收起，等待主进程重新响铃');
  else bad('贪睡后响铃层未收起', JSON.stringify(snoozeRes));
  const info2 = await js(`window.AlarmDesktop.invoke('runtime:info')`);
  if (info2 && info2.snoozing === true && !info2.pending) ok('贪睡窗口内重启不会被判为逃逸（闹钟不丢、不记失败）');
  else bad('贪睡窗口内被误判为逃逸', JSON.stringify(info2));
  const quitInSnooze = await js(`window.AlarmDesktop.invoke('quit:request')`);
  if (quitInSnooze && !quitInSnooze.blocked) ok('贪睡期间允许正常退出（不再把人锁死）');
  else bad('贪睡期间退出被误拦', JSON.stringify(quitInSnooze));

  /* 9. 最后一次：响铃中不做任何操作，直接硬杀进程 */
  T.resetState();
  T.setAlarms([fireNow]);
  T.fireAlarm(fireNow, 0);
  await sleep(1200);
  const lastState = await js(`window.__t.ringState()`);
  const lastDiag = await js(`window.__t.diag()`);
  if (lastState.shown) ok('（准备）第二次响铃已弹出，下一步硬杀进程模拟逃逸');
  else bad('（准备）硬杀前响铃未弹出', JSON.stringify({ lastState, lastDiag }));
  const pk = readPending();
  if (pk && pk.alarmId === fireNow.id && !pk.snoozedUntil) ok('（准备）逃逸现场 pending 已落盘且不含贪睡标记');
  else bad('（准备）pending 状态不符合逃逸场景', JSON.stringify(pk));

  /* 10. 全程渲染层必须零异常。
     注意：presentRing/renderQuestion 现在有兜底，界面照样能出来。
     如果只断言"界面出来了"，就会把真 bug 掩盖成绿灯，所以这里单独查日志。 */
  const errLines = logText().split('\n').filter(l => /\[renderer\].*异常/.test(l));
  if (!errLines.length) ok('全程渲染层零异常：没有任何一次响铃是靠兜底路径救回来的');
  else bad('渲染层出现异常（响铃靠兜底才起来）', errLines.join(' | '));
  const pageErrs = await js(`window.__errs.slice(0, 5)`);
  if (!pageErrs.length) ok('页面未捕获到 error / unhandledrejection');
  else bad('页面捕获到未处理异常', JSON.stringify(pageErrs));

  writeReport();
  process.exit(0);   // 硬杀：不走 before-quit / ring:finished，pending 留在磁盘上
}

/* ============ 阶段二：重启后判定逃逸 ============ */
async function phase2() {
  await boot();
  const r = await js(`(() => ({ crash: Store.data.history.filter(h => h.source === 'crash').length, ringShown: document.getElementById('ring').classList.contains('show'), ringing: document.body.classList.contains('ringing'), pendingLeft: !!window.__runtime && !!window.__runtime.pending }))()`);
  if (r.crash === 1) ok('强杀后重启：上次未完成的响铃被如实记为失败');
  else bad('强杀后重启未记失败', JSON.stringify(r));
  if (!r.ringShown && !r.ringing) ok('强杀后重启不会卡在响铃态（无死锁，界面可用）');
  else bad('强杀后重启卡在响铃态', JSON.stringify(r));

  const info3 = await js(`window.AlarmDesktop.invoke('runtime:info')`);
  if (info3 && !info3.pending) ok('逃逸只记一次：再次读取 runtime:info 不重复记失败');
  else bad('逃逸现场未打标，可能重复记失败', JSON.stringify(info3));

  const again = await js(`Store.data.history.filter(h => h.source === 'crash').length`);
  if (again === 1) ok('重复读取后失败记录仍为 1 条');
  else bad('失败记录被重复写入', 'count=' + again);

  writeReport();
  process.exit(0);
}

app.whenReady().then(() => {
  const arg = process.argv.find(a => a.startsWith('--phase='));
  const phase = arg ? arg.split('=')[1] : '1';
  (phase === '2' ? phase2() : phase1()).catch(e => {
    bad('运行时验证脚本异常', String(e && e.stack || e));
    writeReport();
    process.exit(1);
  });
});
