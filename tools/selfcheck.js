#!/usr/bin/env node
/* 自检脚本：不依赖任何第三方库。
   1. 语法检查（node --check）
   2. DOM id 交叉校验：app.js 里 $('x') 必须真的存在于 index.html
   3. index.html 重复 id 检查
   4. IPC 通道一致性：preload 放行的通道必须与 main.js 实际注册的一致
   5. 死函数扫描
   6. tasks.js / data.js 单元测试（带最小 DOM 桩）
*/
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const read = f => fs.readFileSync(path.join(SRC, f), 'utf8');

let fail = 0, pass = 0;
const ok = (m) => { pass++; console.log('  \u2713 ' + m); };
const bad = (m) => { fail++; console.log('  \u2717 ' + m); };
function section(t) { console.log('\n' + t); }

/* ---------- 1. 语法 ---------- */
section('[1] 语法检查');
for (const f of ['main.js', 'preload.js', 'data.js', 'tasks.js', 'app.js']) {
  try { execFileSync(process.execPath, ['--check', path.join(SRC, f)], { stdio: 'pipe' }); ok(f); }
  catch (e) { bad(f + ' 语法错误\n' + String(e.stderr || e.message)); }
}

/* ---------- 2. 首屏启动（真实执行 app.js） ---------- */
section('[2] 首屏启动');
const appjs = read('app.js');
const html = read('index.html');
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"|'id':"([^"]+)"/g)].map(m => m[1] || m[2]));
// 上面正则兼容不了两种写法，直接取 id="..." 即可
const idsInHtml = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));

function makeEl(id) {
  const el = {
    id, dataset: {}, style: {}, value: '', textContent: '', innerHTML: '',
    disabled: false, files: [], children: [],
    classList: { _s: new Set(), add(...c) { c.forEach(x => this._s.add(x)); }, remove(...c) { c.forEach(x => this._s.delete(x)); }, toggle(c, f) { f === undefined ? (this._s.has(c) ? this._s.delete(c) : this._s.add(c)) : (f ? this._s.add(c) : this._s.delete(c)); }, contains: c => el.classList._s.has(c) },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute: () => null,
    appendChild() {}, remove() {}, focus() {}, blur() {}, click() {},
    querySelector: () => null, querySelectorAll: () => [],
    closest: () => null,
    getContext: () => ({ drawImage() {}, getImageData: () => ({ data: [] }) }),
    play: () => Promise.resolve(), width: 0, height: 0, videoWidth: 0, srcObject: null
  };
  return el;
}
const missingIds = [];
const doc = {
  getElementById(id) {
    if (!idsInHtml.has(id)) { missingIds.push(id); return null; }
    return makeEl(id);
  },
  createElement: (t) => makeEl('<' + t + '>'),
  querySelectorAll: () => [],
  querySelector: () => null,
  addEventListener() {}, removeEventListener() {},
  body: makeEl('body')
};
const store = new Map();
const localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k)
};
const timers = [];
const win = {
  localStorage, document: doc,
  addEventListener() {}, removeEventListener() {},
  setTimeout: (fn) => { timers.push(fn); return 1; },
  clearTimeout() {}, setInterval: () => 2, clearInterval() {},
  requestAnimationFrame: () => 3, cancelAnimationFrame() {},
  navigator: { vibrate() {} },
  Notification: { permission: 'denied', requestPermission() {} },
  AudioContext: function () { return { state: 'running', resume() {}, currentTime: 0, createOscillator: () => ({ connect() {}, start() {}, stop() {}, frequency: { setValueAtTime() {} } }), createGain: () => ({ connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }), destination: {} }; }
};
win.window = win;

// 关键：让 window 就是 vm 的全局对象，这样 tasks.js 的 window.TaskEngine 才能被
// app.js 以裸标识符访问到（浏览器里也是如此）
win.performance = { now: () => 0 };
win.Blob = class { constructor() {} };
win.URL = { createObjectURL: () => 'blob:', revokeObjectURL() {} };
win.FileReader = class { readAsText() {} };
win.confirm = () => false;
win.alert = () => {};
win.console = console;
win.window = win;
win.globalThis = win;
const bootCtx = vm.createContext(win);

let bootErr = null;
try {
  vm.runInContext(read('data.js'), bootCtx);
  vm.runInContext(read('tasks.js'), bootCtx);
  vm.runInContext(appjs, bootCtx);
} catch (e) {
  bootErr = e;
}
if (bootErr) bad('首屏启动抛错：' + bootErr.message + '\n    ' + String(bootErr.stack || '').split('\n').slice(1, 4).join('\n    '));
else if (missingIds.length) bad('启动时访问了不存在的元素：' + [...new Set(missingIds)].join(', '));
else ok('app.js 在最小 DOM 上完成首屏渲染，全部元素引用有效');

const sIds = [...appjs.matchAll(/\$\('s-([A-Za-z]+)'\)/g)].map(m => 's-' + m[1]);
const sMissing = [...new Set(sIds)].filter(id => !idsInHtml.has(id));
if (sMissing.length) bad('设置页缺少元素：' + sMissing.join(', '));
else ok('设置页 ' + new Set(sIds).size + ' 个元素齐全');

/* ---------- 3. 重复 id ---------- */
section('[3] 重复 id');
const all = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
const dup = all.filter((v, i) => all.indexOf(v) !== i);
if (dup.length) bad('重复 id：' + [...new Set(dup)].join(', '));
else ok(`${all.length} 个 id 无重复`);

/* ---------- 4. IPC 一致性 ---------- */
section('[4] IPC 通道一致性');
const preload = read('preload.js');
const mainjs = read('main.js');
const list = (name) => {
  const m = new RegExp(`const ${name} = \\[([^\\]]+)\\]`).exec(preload);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]) : [];
};
const SEND = list('SEND'), INVOKE = list('INVOKE'), LISTEN = list('LISTEN');
const mainOn = new Set([...mainjs.matchAll(/ipcMain\.(?:on|handle)\('([^']+)'/g)].map(m => m[1]));
const mainSend = new Set([...mainjs.matchAll(/(?:webContents|win\.webContents)\.send\('([^']+)'/g)].map(m => m[1]));
SEND.forEach(c => mainOn.has(c) ? ok('send  ' + c) : bad('send  ' + c + ' 主进程未注册'));
INVOKE.forEach(c => mainOn.has(c) ? ok('invoke ' + c) : bad('invoke ' + c + ' 主进程未注册'));
LISTEN.forEach(c => mainSend.has(c) ? ok('listen ' + c) : bad('listen ' + c + ' 主进程从未发送'));

// 渲染层实际用到的通道也要在白名单里
const usedCh = [...appjs.matchAll(/AlarmDesktop\.(?:send|invoke|on)\('([^']+)'/g)].map(m => m[1]);
const allowed = new Set([...SEND, ...INVOKE, ...LISTEN]);
const notAllowed = [...new Set(usedCh)].filter(c => !allowed.has(c));
if (notAllowed.length) bad('渲染层用了未放行的通道：' + notAllowed.join(', '));
else ok(`${new Set(usedCh).size} 个渲染层通道全部在白名单内`);

// 旧的裸 quit 接口必须彻底消失
if (/AlarmDesktop\.quit\b/.test(appjs)) bad('仍存在可绕过主进程的 AlarmDesktop.quit()');
else ok('渲染层已无直接退出接口');

/* ---------- 5. 死函数 ---------- */
section('[5] 死函数扫描');
const allSrc = ['app.js', 'data.js', 'tasks.js', 'main.js', 'preload.js'].map(read).join('\n');
const defs = [...appjs.matchAll(/^\s*function ([A-Za-z_$][\w$]*)\s*\(/gm)].map(m => m[1]);
const dead = defs.filter(name => (allSrc.match(new RegExp('\\b' + name + '\\b', 'g')) || []).length <= 1);
if (dead.length) bad('疑似定义未使用：' + dead.join(', '));
else ok(`${defs.length} 个函数全部有引用`);

/* ---------- 6. 单元测试 ---------- */
section('[6] 单元测试');

function makeSandbox(extra) {
  const store = new Map();
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k)
  };
  const noop = () => {};
  const el = () => ({
    style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop, appendChild: noop, focus: noop, querySelector: () => null,
    querySelectorAll: () => [], setAttribute: noop, getContext: () => ({ drawImage: noop, getImageData: () => ({ data: [] }) }),
    width: 0, height: 0, videoWidth: 0
  });
  const document = {
    getElementById: () => el(), createElement: () => el(), querySelectorAll: () => [],
    querySelector: () => null, addEventListener: noop, body: el()
  };
  const window = { localStorage, document, addEventListener: noop, AudioContext: function () { return { state: 'running', resume: noop, currentTime: 0, createOscillator: el, createGain: el, destination: {} }; } };
  window.window = window;
  Object.assign(window, extra || {});
  const ctx = vm.createContext({ window, document, localStorage, console, setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, JSON, performance: { now: () => Date.now() }, navigator: {}, Blob: class {}, URL: {} });
  ctx.globalThis = ctx;
  return ctx;
}

/* tasks.js */
const tctx = makeSandbox();
vm.runInContext(read('tasks.js'), tctx);
const TE = tctx.window.TaskEngine;

if (TE) ok('tasks.js 加载成功'); else bad('tasks.js 加载失败');

// 数学题答案必须与算式一致
let mathBad = 0;
for (const diff of ['easy', 'medium', 'hard', 'hell']) {
  for (let i = 0; i < 300; i++) {
    const q = TE.makeQuestion({ type: 'math', difficulty: diff });
    const expr = q.text.replace('=', '').replace('?', '').trim()
      .replace('×', '*').replace('÷', '/').replace('²', '**2');
    // 只校验加减乘除与平方，避免 eval 语义差异
    const val = Number(Function('return ' + expr)());
    if (String(val) !== q.answer) { mathBad++; if (mathBad < 3) console.log('    样例：', q.text, '=>', q.answer, '期望', val); }
  }
}
if (mathBad) bad(`数学题答案错误 ${mathBad} 次 / 1200`); else ok('1200 道数学题答案全对（四档难度）');

// 选择题：4 个选项、互不相同、包含正确答案
let choiceBad = 0;
for (let i = 0; i < 300; i++) {
  const q = TE.makeQuestion({ type: 'math', difficulty: 'easy' });
  if (q.choices.length !== 4 || new Set(q.choices).size !== 4 || !q.choices.map(String).includes(q.answer)) choiceBad++;
}
if (choiceBad) bad(`选择题选项异常 ${choiceBad} 次`); else ok('选择题恒为 4 个不重复选项且含正确答案');

// 记忆题序列必须是 0..n-1 的排列
let memBad = 0;
for (let i = 0; i < 200; i++) {
  const q = TE.makeQuestion({ type: 'memory', difficulty: 'hard' });
  const s = [...q.seq].sort((a, b) => a - b).join(',');
  if (s !== '0,1,2,3,4') memBad++;
}
if (memBad) bad(`记忆序列异常 ${memBad} 次`); else ok('记忆序列恒为合法排列');

// 迷宫：终点必须可达（BFS）
function reachable(q) {
  const g = q.grid, H = g.length, W = g[0].length;
  const seen = new Set([q.player.x + ',' + q.player.y]);
  const qq = [[q.player.x, q.player.y]];
  while (qq.length) {
    const [x, y] = qq.shift();
    if (g[y][x] === 2) return true;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy, k = nx + ',' + ny;
      if (nx < 0 || ny < 0 || ny >= H || nx >= W || seen.has(k) || g[ny][nx] === 1) continue;
      seen.add(k); qq.push([nx, ny]);
    }
  }
  return false;
}
let mazeBad = 0;
for (const diff of ['easy', 'medium', 'hard', 'hell']) {
  for (let i = 0; i < 40; i++) if (!reachable(TE.makeQuestion({ type: 'maze', difficulty: diff }))) mazeBad++;
}
if (mazeBad) bad(`迷宫不可达 ${mazeBad} 次 / 160`); else ok('160 个随机迷宫起点均可达终点');

// 题目结构检查：题干不能等于答案，提示不能带答案
let leak = 0;
for (const diff of ['easy', 'medium', 'hard', 'hell']) {
  for (let i = 0; i < 100; i++) {
    const q = TE.makeQuestion({ type: 'math', difficulty: diff });
    if (q.mode !== 'input') continue;
    if (TE.norm(q.text) === TE.norm(q.answer)) leak++;
    if ((q.hint || '').includes(q.answer)) leak++;
  }
}
if (leak) bad(`数学题把答案写在了题干/提示里 ${leak} 次`); else ok('数学题干与提示均不含答案（400 题）');

// 记忆复述题：答案允许等于题面，但必须带 revealMs 让界面先藏起来
const rc = TE.makeQuestion({ type: 'type', difficulty: 'hard' });
if (rc.mode === 'recall' && rc.revealMs > 0) ok(`记忆复述题带隐藏倒计时（${rc.revealMs}ms），界面不会一直显示答案`);
else bad('记忆复述题缺少 revealMs，答案会一直显示');

// 自定义题缺配置 -> invalid，而不是 __UNSET__ 死锁
const custom = TE.makeQuestion({ type: 'custom', customQ: '', customA: '' });
if (custom.mode === 'invalid') ok('自定义题缺配置返回 invalid（可跳过，不会卡死）');
else bad('自定义题缺配置仍返回 ' + custom.mode);

// 扫码题：无配置 -> invalid；有配置 -> 口令不出现在题面
const scanEmpty = TE.makeQuestion({ type: 'scan', scanStops: [] });
if (scanEmpty.mode === 'invalid') ok('扫码题无配置返回 invalid'); else bad('扫码题无配置处理错误');
const scanOk = TE.makeQuestion({ type: 'scan', scanStops: [{ place: '卫生间', code: '7351' }] });
if (scanOk.mode === 'scan' && !JSON.stringify(scanOk.stops).includes('7351') === false) {
  // 口令在 stops 里（渲染层需要校验），但题面 hint 不能包含
  const leaked = (scanOk.hint || '').includes('7351');
  if (leaked) bad('扫码题 hint 泄露口令'); else ok('扫码题口令不进入提示文案');
} else bad('扫码题结构异常');

// 判题：全角、空格、标点
if (TE.answerMatches({ answer: '42' }, '４２')) ok('全角数字可正确判定');
else bad('全角数字判定失败');
if (TE.answerMatches({ answer: '是的', loose: true }, '是的。')) ok('自定义题忽略句末标点');
else bad('自定义题标点容错失败');
if (!TE.answerMatches({ answer: 'abc' }, 'abd')) ok('错误答案不会被误判为正确');
else bad('判题出现误判');

/* data.js */
section('[7] 数据层单元测试');
const dctx = makeSandbox();
vm.runInContext(read('data.js'), dctx);
const Store = dctx.window.Store;
Store.init();
const D = Store.data;

const xp0 = D.growth.xp;
Store.log({ type: 'habit', result: 'success', test: true });
if (D.growth.xp === xp0) ok('测试模式不产生经验（旧版刷经验漏洞已堵）');
else bad('测试模式仍在加经验');

Store.log({ type: 'wake', result: 'success', errors: 2 });
if (D.growth.xp === xp0 + 20) ok('正常完成 +20 经验（有失误不加零失误奖励）'); else bad('经验计算错误：' + D.growth.xp);

const xp1 = D.growth.xp;
Store.log({ type: 'wake', result: 'success', errors: 0 });
if (D.growth.xp === xp1 + 25) ok('零失误完成 +25 经验（认真做比蒙过去更划算）'); else bad('零失误奖励未生效：' + D.growth.xp);

// 脏数据清洗：v2 迁移过来 / 手工改坏的闹钟不能把首屏搞崩
// 必须用独立沙箱：Store 是单例，复用它会把后面测试的 data 引用换掉
function freshStore() {
  const c = makeSandbox();
  vm.runInContext(read('data.js'), c);
  const S = c.window.Store;
  S.init();
  return { S, D: S.data };
}
{
  const { S, D: D2 } = freshStore();
  D2.alarms = [
    { id: 'x1', time: '07:00' },                                    // 缺 repeat / task
    { id: 'x2', time: '乱码', label: 123, repeat: '周一', task: null },
    null,
    { id: 'x3', time: '6:30', repeat: [1, 1, 9, 'a'], task: { type: 'scan', scanStops: [{ place: '卫生间' }, null, { place: '厨房', code: '11' }], count: 999 } }
  ];
  S.saveAlarms();
  S.init();
  const A = S.data.alarms;
  const okShape = A.length === 3
    && Array.isArray(A[0].repeat) && A[0].task && A[0].task.type === 'math'
    && A[1].time === '07:00' && A[1].label === '123'
    && A[2].repeat.join(',') === '1' && A[2].task.count === 20 && A[2].task.scanStops.length === 1;
  if (okShape) ok('脏闹钟被清洗成合法结构（缺字段/非法时间/非法重复日/越界数量）');
  else bad('脏闹钟清洗失败：' + JSON.stringify(A));
}

// 导入类型校验
{
  const bad = Store.importAll(JSON.stringify({ app: 'wakeup-life-assistant', data: { alarms: 'not-an-array' } }));
  if (bad.ok === false && /类型不对/.test(bad.error || '')) ok('字段类型非法的备份被拒绝，而不是导入后崩溃');
  else bad('非法字段类型未被拒绝');
}

// speed30 成就只认零失误
{
  const { S, D: D2 } = freshStore();
  D2.races = [{ date: '2026-01-01', seconds: 12, errors: 3 }];
  S.checkAchievements();
  const got = S.getAchievements().find(a => a.id === 'speed30');
  if (got && got.got === false) ok('speed30 成就不再奖励"乱猜秒过"（要求零失误）');
  else bad('speed30 仍可由有失误的纪录解锁');
  D2.races.push({ date: '2026-01-02', seconds: 20, errors: 0 });
  S.checkAchievements();
  const got2 = S.getAchievements().find(a => a.id === 'speed30');
  if (got2 && got2.got === true) ok('零失误 30 秒内完成可解锁 speed30');
  else bad('零失误纪录未能解锁 speed30');
}

// 历史裁剪
for (let i = 0; i < Store.HISTORY_MAX + 50; i++) D.history.push({ type: 'wake', result: 'success', date: '2020-01-01' });
Store.prune();
if (D.history.length === Store.HISTORY_MAX) ok(`历史记录裁剪到上限 ${Store.HISTORY_MAX} 条`);
else bad('历史裁剪失败：' + D.history.length);

// 自适应开关
D.settings.adaptiveEnabled = false;
if (Store.adaptiveSuggestion().disabled === true) ok('关闭智能难度后引擎返回 disabled（调用方会回退固定难度）');
else bad('关闭智能难度后引擎仍在给建议');
D.settings.adaptiveEnabled = true;
if (Store.adaptiveSuggestion().disabled === false) ok('开启后引擎恢复工作');
else bad('引擎无法恢复');

// 导出 / 导入
const dump = Store.exportAll();
if (!/"app": "wakeup-life-assistant"/.test(dump)) bad('导出格式不正确');
else ok('导出备份格式正确');
const imported = Store.importAll(dump);
if (imported.ok) ok('导入备份成功'); else bad('导入失败：' + imported.error);
if (Store.importAll('{"a":1}').ok === false) ok('非法备份被拒绝'); else bad('非法备份未被拒绝');

// 宠物：不会永久死亡
D.pet = { alive: true, name: 't', species: 'chick', hp: 20, exp: 0, level: 1, form: 0, fedDays: 0, born: '2026-01-01', lastFeed: '', lastDecay: '2026-01-01', sickUntil: 0, diedAt: '', critical: false, criticalDays: 0 };
Store.petCare(false); Store.petCare(false);
if (D.pet.alive === true && D.pet.critical === true) ok('宠物重病但未永久死亡（可被连续早起救回）');
else bad('宠物死亡逻辑异常');

/* ---------- 8. 主进程调度 ---------- */
section('[8] 主进程调度');

const os = require('os');
const userDir = path.join(os.tmpdir(), 'wa-selfcheck-' + process.pid);
fs.rmSync(userDir, { recursive: true, force: true });
fs.mkdirSync(userDir, { recursive: true });

const sent = [];
function FakeWin() { this.webContents = { on() {}, send: (ch) => sent.push(ch) }; }
['loadFile', 'once', 'on', 'show', 'focus', 'hide', 'flashFrame', 'setAlwaysOnTop', 'restore'].forEach(m => { FakeWin.prototype[m] = function () {}; });
FakeWin.prototype.isMinimized = () => false;
FakeWin.prototype.isDestroyed = () => false;
FakeWin.prototype.isMaximized = () => false;
FakeWin.prototype.getBounds = () => ({ x: 0, y: 0, width: 520, height: 900 });

const electronStub = {
  app: {
    getPath: () => userDir, getVersion: () => '3.0.0-test',
    requestSingleInstanceLock: () => true, whenReady: () => ({ then: () => {} }),
    on() {}, quit() {}, setLoginItemSettings() {}, getLoginItemSettings: () => ({ openAtLogin: false })
  },
  BrowserWindow: FakeWin,
  Tray: function () { this.setToolTip = () => {}; this.setContextMenu = () => {}; this.on = () => {}; this.destroy = () => {}; this.displayBalloon = () => {}; },
  Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
  ipcMain: { H: {}, on(ch, fn) { this.H[ch] = fn; }, handle(ch, fn) { this.H[ch] = fn; } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true, resize: () => ({ isEmpty: () => true }) }), createEmpty: () => ({}) },
  dialog: { showErrorBox() {}, showMessageBox: () => ({ then: () => {} }) },
  session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
  powerMonitor: { on() {} }
};

const mainSrc = read('main.js');
const mainModule = { exports: {} };
try {
  const fn = new Function('require', 'module', 'exports', '__dirname', '__filename', 'process', 'console',
    'setInterval', 'setTimeout', 'clearTimeout', 'clearInterval', mainSrc);
  fn((n) => (n === 'electron' ? electronStub : require(n)), mainModule, mainModule.exports,
    path.join(ROOT, 'src'), path.join(ROOT, 'src', 'main.js'), process, console,
    () => 0, () => 0, () => {}, () => {});
  ok('main.js 可在 Node 中加载（Electron API 已打桩）');
} catch (e) {
  bad('main.js 加载失败：' + e.message);
}
const T = mainModule.exports.__test || {};
const fires = () => sent.filter(c => c === 'alarm:fire').length;
const hhmm = d => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
const NOW = new Date();
const day = NOW.getDay();
const at = T.todayAt ? T.todayAt(hhmm(NOW), NOW) : Date.now();
const pendingFile = path.join(userDir, 'ring-pending.json');
const writePending = (obj) => fs.writeFileSync(pendingFile, JSON.stringify(obj));
const readPending = () => { try { return JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch (e) { return null; } };

function setup(alarm, tickAt) {
  T.resetState();
  sent.length = 0;
  T.setAlarms([alarm]);
  T.resetTick(tickAt === undefined ? at - 5000 : tickAt);
}

// 1) 跨过时间点即响
setup({ id: 'a1', time: hhmm(NOW), label: 't', enabled: true, repeat: [day] });
T.tick();
if (fires() === 1) ok('到点触发（按"跨过时间点"判定，不依赖整分钟轮询）');
else bad('到点未触发');

// 2) 同一分钟不重复
T.resetTick(at - 5000); T.tick();
if (fires() === 1) ok('同一分钟不会重复响铃'); else bad('同一分钟重复触发');

// 3) 响铃状态落盘
if (fs.existsSync(pendingFile)) ok('响铃状态已落盘 ring-pending.json（强杀可追溯）');
else bad('响铃没有落盘，强杀仍无法追溯');

// 4) 完成任务后清掉 pending
const fin = electronStub.ipcMain.H['ring:finished'];
if (fin) { fin(); if (!fs.existsSync(pendingFile)) ok('任务完成后 pending 被清除'); else bad('任务完成后 pending 残留'); }
else bad('未注册 ring:finished');

// 5) 太早不补响
setup({ id: 'a2', time: hhmm(new Date(NOW - 10 * 60000)), label: 'old', enabled: true, repeat: [day] },
  T.todayAt(hhmm(new Date(NOW - 10 * 60000)), NOW) - 5000);
T.tick();
if (fires() === 0) ok('错过 10 分钟的闹钟不会突然炸响（90 秒宽限）'); else bad('过期闹钟被误补响');

// 6) 睡眠唤醒后补响
setup({ id: 'a5', time: hhmm(new Date(NOW - 10 * 60000)), label: 'sleep', enabled: true, repeat: [day] },
  T.todayAt(hhmm(new Date(NOW - 10 * 60000)), NOW) - 5000);
T.tick(60 * 60 * 1000);
if (fires() === 1) ok('睡眠/唤醒后能补响（1 小时宽限）'); else bad('唤醒后未补响');

// 7) 星期不匹配
setup({ id: 'a3', time: hhmm(NOW), label: 'x', enabled: true, repeat: [(day + 3) % 7] });
T.tick();
if (fires() === 0) ok('非重复日不触发'); else bad('非重复日误触发');

// 8) 仅响一次
setup({ id: 'a4', time: hhmm(NOW), label: 'once', enabled: true, repeat: [] });
T.tick();
const dis = sent.filter(c => c === 'alarm:disable').length;
if (dis === 1) ok('"仅响一次"响后自动停用（旧版会天天响）'); else bad('"仅响一次"未自动停用');

// 9) 响铃中到点的另一个闹钟会排队，而不是被丢弃
setup({ id: 'q1', time: hhmm(NOW), label: 'q1', enabled: true, repeat: [day] });
T.tick();                                  // 第一个触发
T.setAlarms([
  { id: 'q1', time: hhmm(NOW), label: 'q1', enabled: true, repeat: [day] },
  { id: 'q2', time: hhmm(NOW), label: 'q2', enabled: true, repeat: [day] }
]);
T.resetTick(at - 60000);
T.tick();
const beforeDrain = fires();
if (electronStub.ipcMain.H['ring:finished']) electronStub.ipcMain.H['ring:finished']();
if (fires() > beforeDrain) ok('响铃中撞点的第二个闹钟进入队列，而不是被吞掉');
else bad('第二个闹钟被丢弃');

/* ---------- 9. 本轮修复回归 ---------- */
section('[9] 本轮修复回归');

// 9.1 任务引擎：tap 题必须带最短耗时门槛，且目标数不再固定
{
  let minMsOk = true, varied = false, first = null;
  for (let i = 0; i < 60; i++) {
    const q = TE.makeQuestion({ type: 'tap', difficulty: 'easy' });
    if (!(q.minMs >= 5000)) minMsOk = false;
    if (first === null) first = q.target; else if (q.target !== first) varied = true;
  }
  if (minMsOk) ok('tap 题带最短耗时门槛（肌肉记忆连点无法秒过）'); else bad('tap 题缺少 minMs');
  if (varied) ok('tap 题目标数随机化'); else bad('tap 题目标数仍然固定');
}

// 9.2 源码级断言：这些是渲染层交互逻辑，没有 Electron 无法真跑，用源码约束锁住
{
  const must = [
    [/function persistAlarms\(\)\s*\{\s*Store\.saveAlarms\(\);\s*syncAlarms\(\);\s*\}/, 'persistAlarms 不再自递归（v3 原版是无限递归，开关/保存闹钟必崩）'],
    [/removeEventListener\('keydown',\s*ring\.mazeKey\)/, '迷宫题 keydown 监听器会被摘除（否则残留监听器可跳题）'],
    [/ring\.answered = false;\s*\n\s*ring\.qToken[\s\S]{0,80}renderScanStep/, '多地点扫码换站时复位 answered（否则第 2 站无法提交，永久卡死）'],
    [/function setAppInert\([\s\S]{0,400}setAttribute\('inert'/, '响铃期间底层界面被设为 inert（挡住清空数据/删闹钟/取消密码）'],
    [/function penalizeErrors\([\s\S]{0,400}ring\.questions\.push/, '累计失误会加练题目（乱试不再零成本）'],
    [/info\.fresh && info\.pending/, '只有主进程刚启动时才判定逃逸（渲染进程崩溃不再误记失败）'],
    [/if \(ring\.active && !\$\('r-done'\)\.classList\.contains\('hide'\)\)/, '排队闹钟会抢占完成页（不再被静默吞掉）'],
    [/const canSnooze = !!\(D\.settings\.snooze && source === 'alarm' && !ring\.test\)/, '测试响铃不提供贪睡（避免主进程锁死退出）']
  ];
  must.forEach(([re, label]) => { if (re.test(appjs)) ok(label); else bad('缺少修复：' + label); });
  if (/send\('ring:state',\s*\{\s*active:\s*false/.test(appjs)) bad('渲染层仍能单方面解锁主进程');
  else ok('渲染层不再发送"解除响铃"状态');
  if (/context-menu/.test(mainjs) && /will-navigate/.test(mainjs)) ok('右键菜单与页面导航已被拦截（Reload 绕过路径关闭）');
  else bad('未拦截右键菜单/导航');
  if (/did-finish-load/.test(mainjs) && /sendFire\(0\)/.test(mainjs)) ok('渲染进程重载后主进程会重发响铃（不再死锁）');
  else bad('缺少渲染进程重载后的响铃重发');
  if (/let lastTick = Date\.now\(\) - 90 \* 1000/.test(mainjs)) ok('启动时回溯 90 秒（刚错过时间点的闹钟不再永久漏响）');
  else bad('启动漏响未修复');
}

// 9.3 主进程：锁定方向、贪睡账本、pending 恢复、tick 副作用
{
  const H = electronStub.ipcMain.H;
  const alarm = { id: 's1', time: hhmm(NOW), label: 's', enabled: true, repeat: [day] };

  // 渲染层不能解锁
  T.resetState();
  T.setAlarms([alarm]);
  T.fireAlarm(alarm, 0);
  H['ring:state'](null, { active: false, preventQuit: false });
  if (T.state().ringActive === true) ok('渲染层发 {active:false} 无法解除主进程锁定');
  else bad('渲染层仍能解除主进程锁定');

  // 贪睡次数由主进程记账，第 3 次必须被拒
  const s1 = H['ring:snooze'](null, 1);
  const s2 = H['ring:snooze'](null, 1);
  const s3 = H['ring:snooze'](null, 1);
  if (s1.ok && s2.ok && !s3.ok && s3.reason === 'limit') ok('贪睡由主进程记账，第 3 次被拒（刷新/重启无法重置额度）');
  else bad('贪睡上限未由主进程强制：' + JSON.stringify([s1, s2, s3]));

  // 贪睡期间退出后重启：应重新排程而不是丢闹钟、也不是记逃逸
  T.resetState();
  T.setAlarms([alarm]);
  writePending({ alarmId: 's1', startedAt: Date.now(), snoozeCount: 1, snoozedUntil: Date.now() + 60000 });
  T.recoverPending();
  if (T.state().ringActive === false && fs.existsSync(pendingFile)) ok('贪睡期间重启：按剩余时间重新排程，闹钟不丢');
  else bad('贪睡恢复失败');

  // 贪睡已到期但未超 1 小时：立即补响
  T.resetState();
  T.setAlarms([alarm]);
  sent.length = 0;
  writePending({ alarmId: 's1', startedAt: Date.now() - 300000, snoozeCount: 1, snoozedUntil: Date.now() - 5000 });
  T.recoverPending();
  if (fires() === 1) ok('贪睡到期后重启：立即补响');
  else bad('贪睡到期未补响');

  // 逃逸现场只报一次
  T.resetState();
  T.setAlarms([alarm]);
  writePending({ alarmId: 's1', startedAt: Date.now() - 99999999, snoozeCount: 0, snoozedUntil: 0 });
  const i1 = H['runtime:info']();
  T.resetState();
  T.setAlarms([alarm]);
  writePending({ alarmId: 's1', startedAt: Date.now() - 99999999, snoozeCount: 0, snoozedUntil: 0, escapeReported: true });
  const i2 = H['runtime:info']();
  if (i1.pending && i1.fresh === true && !i2.pending) ok('逃逸现场只会被记一次失败（不会每次开机重复记）');
  else bad('逃逸重复记录：' + JSON.stringify([i1.pending, i2.pending]));

  // tick：过期闹钟不应影响同一轮里后面的闹钟
  T.resetState();
  sent.length = 0;
  const oldT = hhmm(new Date(NOW - 10 * 60000));
  T.setAlarms([
    { id: 'o1', time: oldT, label: 'old', enabled: true, repeat: [day] },
    { id: 'o2', time: hhmm(NOW), label: 'now', enabled: true, repeat: [day] }
  ]);
  T.resetTick(at - 700000);
  T.tick();
  if (fires() === 1) ok('同一轮里过期闹钟不再污染后续闹钟的判定（tick 内 lastTick 副作用已去）');
  else bad('过期闹钟导致同轮闹钟漏判，fires=' + fires());

  // 退出密码限流
  T.resetState();
  electronStub.ipcMain.H['auth:set'](null, 'abcd');
  let wrongs = 0, locked = false;
  for (let i = 0; i < 6; i++) {
    const r = H['quit:submit'](null, 'nope');
    if (r.locked) { locked = true; break; }
    if (r.wrong) wrongs++;
  }
  if (wrongs === 5 && locked) ok('退出密码连续错 5 次后锁定 30 秒（不能无限试）');
  else bad('退出密码无限流：wrongs=' + wrongs + ' locked=' + locked);
  electronStub.ipcMain.H['auth:set'](null, '');
}

console.log('\n' + '─'.repeat(46));
console.log(fail === 0 ? `全部通过：${pass} 项` : `失败 ${fail} 项 / 通过 ${pass} 项`);
process.exit(fail === 0 ? 0 : 1);
