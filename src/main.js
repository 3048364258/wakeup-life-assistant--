'use strict';
/* =========================================================================
 * 醒醒吧 · 主进程
 * 设计原则：
 *  1. 调度、鉴权、退出控制全部放在主进程。渲染层只负责画界面，不掌握任何权限。
 *  2. 响铃状态落盘（ring-pending.json）。强杀进程后下次启动能识别"逃逸"。
 *  3. 主进程定时器不受 Chromium 后台节流影响；睡眠用 powerMonitor 补响。
 *  4. 任何启动异常都要写日志 + 弹窗，绝不静默退出。
 * ========================================================================= */
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, dialog, session, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DEV = process.argv.includes('--dev');

/* ---------------- 路径与基础工具 ---------------- */
const USER_DIR = () => app.getPath('userData');
const P = {
  pending: () => path.join(USER_DIR(), 'ring-pending.json'),
  auth: () => path.join(USER_DIR(), 'auth.json'),
  prefs: () => path.join(USER_DIR(), 'prefs.json'),
  log: () => path.join(USER_DIR(), 'app.log')
};

function readJSON(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}
function writeJSON(file, val) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(val)); }
  catch (e) { log('写文件失败 ' + file + ' ' + e.message); }
}
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    const f = P.log();
    fs.appendFileSync(f, line);
    // 日志超过 256KB 时截断，避免无限增长
    if (fs.statSync(f).size > 256 * 1024) {
      const buf = fs.readFileSync(f, 'utf8').slice(-128 * 1024);
      fs.writeFileSync(f, buf);
    }
  } catch (e) { /* 日志失败不能拖垮程序 */ }
  if (DEV) console.log(line.trim());
}

process.on('uncaughtException', (e) => {
  log('未捕获异常: ' + (e && e.stack || e));
  try { dialog.showErrorBox('醒醒吧启动异常', String(e && e.message || e) + '\n\n日志：' + P.log()); } catch (_) {}
});
process.on('unhandledRejection', (e) => log('未处理的 Promise 拒绝: ' + (e && e.stack || e)));

/* ---------------- 密码（只在主进程持有哈希） ---------------- */
function hashPassword(pw, salt) {
  return crypto.scryptSync(String(pw), salt, 32).toString('hex');
}
function getAuth() {
  const a = readJSON(P.auth(), null);
  return a && a.salt && a.hash ? a : null;
}
function setPassword(pw) {
  const p = String(pw || '');
  if (!p) { try { fs.unlinkSync(P.auth()); } catch (e) {} return true; }
  const salt = crypto.randomBytes(16).toString('hex');
  writeJSON(P.auth(), { salt, hash: hashPassword(p, salt), setAt: Date.now() });
  return true;
}
function checkPassword(pw) {
  const a = getAuth();
  if (!a) return true;
  const h = Buffer.from(hashPassword(pw, a.salt), 'hex');
  const t = Buffer.from(a.hash, 'hex');
  return h.length === t.length && crypto.timingSafeEqual(h, t);
}

/* ---------------- 运行时状态 ---------------- */
let win = null, tray = null, quitting = false;
let ringActive = false, ringPreventQuit = true;
let alarms = [];                 // 由渲染层同步过来的闹钟快照
let lastFired = new Map();       // alarmId -> 时间戳
const onceFired = new Set();     // 只响一次的闹钟，本次运行已响过
// 启动时把"上一拍"往前推 90 秒：原版初始化为 Date.now()，于是 07:00:30 才打开程序、
// 而闹钟设在 07:00 时，at(07:00) < lastTick - 1000 恒不成立，这一整天就永久漏响。
// 往前推一个宽限窗口后，90 秒内刚错过的闹钟仍会补响。
let lastTick = Date.now() - 90 * 1000;
let snoozeTimer = null;
let currentAlarm = null;         // 正在响的闹钟，渲染进程崩溃重载后靠它重发
let bootFresh = true;            // 只有主进程启动后的第一次 runtime:info 才可能是"逃逸现场"
let recovered = false;           // pending 恢复只做一次
const queue = [];                // 响铃进行中时，被推迟的其它闹钟
const SNOOZE_MAX = 2;            // 主进程侧硬上限，与界面默认值一致
let pwFails = 0, pwLockUntil = 0; // 退出密码失败计数与锁定截止时间

/* ---------------- 是否便携版（决定自启是否可信） ---------------- */
function isPortable() {
  try {
    const exe = process.execPath.toLowerCase();
    const tmp = (process.env.TEMP || process.env.TMP || '').toLowerCase();
    return !!tmp && exe.startsWith(tmp);
  } catch (e) { return false; }
}

/* ---------------- 窗口 ---------------- */
function createWindow() {
  const prefs = readJSON(P.prefs(), {});
  const bounds = prefs.bounds || {};
  win = new BrowserWindow({
    width: bounds.width || 520,
    height: bounds.height || 900,
    x: bounds.x, y: bounds.y,
    minWidth: 420, minHeight: 620,
    title: '醒醒吧 · 自律生活助手',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    backgroundColor: '#f4f5fb',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 关键：隐藏到托盘后不能让定时器被节流，否则闹钟会晚响甚至不响
      backgroundThrottling: false,
      devTools: DEV
    }
  });

  // 默认菜单必须移除，否则自带 Ctrl+R 重载、Ctrl+Shift+I 开发者工具
  Menu.setApplicationMenu(null);

  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => { win.show(); win.focus(); });

  // 关闭 = 最小化到托盘（后台继续计时）；响铃期间不允许藏窗口
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    if (ringActive && ringPreventQuit) {
      notifyBlocked('任务未完成，不能关闭窗口');
      return;
    }
    win.hide();
    if (tray && !win.__tipShown) {
      try { tray.displayBalloon({ title: '醒醒吧', content: '已缩到托盘，闹钟仍会在后台响。右键托盘图标可退出。' }); } catch (_) {}
      win.__tipShown = true;
    }
  });

  win.on('resize', saveBounds);
  win.on('move', debounce(saveBounds, 600));
  win.on('closed', () => { win = null; });

  // 拦截刷新 / 开发者工具快捷键（双保险：devTools 已关 + 菜单已移除）
  win.webContents.on('before-input-event', (e, input) => {
    const ctrl = input.control || input.meta;
    const k = (input.key || '').toLowerCase();
    const block = (ctrl && (k === 'r' || k === 'u')) || k === 'f5' || k === 'f12' || (ctrl && input.shift && (k === 'i' || k === 'j' || k === 'c'));
    if (block) { e.preventDefault(); log('拦截快捷键 ' + (input.key || '')); }
  });

  // 右键菜单里带「重新载入 / 查看网页源代码」，是比快捷键更省事的一条绕过路径。
  // 响铃时重新载入 = 任务状态清零，所以整个上下文菜单一律禁掉。
  win.webContents.on('context-menu', (e) => { e.preventDefault(); });
  // 任何导航/开新窗口都拒掉，避免把页面换成"看起来像完成了"的界面
  win.webContents.on('will-navigate', (e) => { e.preventDefault(); log('拦截导航 ' + (e.url || '')); });
  try { win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); } catch (_) {}

  // 页面加载完成（含渲染进程崩溃后的重载）：如果主进程认为还在响铃，就重发一次。
  // 否则用户面对的是一个既没有任务、又锁死不能退出的死局。
  win.webContents.on('did-finish-load', () => {
    if (ringActive && currentAlarm) sendFire(0);
  });

  // 渲染进程崩了要能自愈，而不是留个白窗口
  win.webContents.on('render-process-gone', (e, details) => {
    log('渲染进程退出: ' + JSON.stringify(details));
    if (details.reason !== 'clean-exit' && !quitting) {
      dialog.showMessageBox({ type: 'error', title: '界面进程异常', message: '界面进程崩溃，正在重新加载。', buttons: ['好'] })
        .then(() => { if (win) win.reload(); });
    }
  });
}

function saveBounds() {
  if (!win || win.isDestroyed()) return;
  const prefs = readJSON(P.prefs(), {});
  const b = win.getBounds();
  if (win.isMaximized() || win.isMinimized()) return;
  prefs.bounds = b;
  writeJSON(P.prefs(), prefs);
}
function debounce(fn, ms) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function showWindow() {
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

/* ---------------- 托盘 ---------------- */
function createTray() {
  let img = null;
  const png = path.join(__dirname, 'assets', 'tray.png');
  const ico = path.join(__dirname, 'assets', 'icon.ico');
  if (fs.existsSync(png)) img = nativeImage.createFromPath(png);
  if ((!img || img.isEmpty()) && fs.existsSync(ico)) img = nativeImage.createFromPath(ico).resize({ width: 16, height: 16 });
  if (!img || img.isEmpty()) img = nativeImage.createEmpty();
  tray = new Tray(img);
  tray.setToolTip('醒醒吧 · 自律生活助手');
  updateTrayMenu();
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
}

function updateTrayMenu() {
  if (!tray) return;
  const locked = ringActive && ringPreventQuit;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开主界面', click: showWindow },
    { label: locked ? '任务进行中 · 已锁定' : '退出程序', enabled: !locked, click: requestExit },
    { type: 'separator' },
    { label: '版本 ' + app.getVersion(), enabled: false }
  ]));
}

/* ---------------- 退出流程（唯一入口） ---------------- */
function notifyBlocked(msg) {
  if (win) {
    win.webContents.send('quit:blocked', msg || '任务进行中，无法退出');
    win.setAlwaysOnTop(true);
    win.flashFrame(true);
    showWindow();
    setTimeout(() => { if (win) { win.flashFrame(false); win.setAlwaysOnTop(false); } }, 2500);
  }
}

function requestExit() {
  if (ringActive && ringPreventQuit) { notifyBlocked(); return; }
  if (!getAuth()) { doQuit(); return; }
  showWindow();
  if (win) win.webContents.send('request:exit'); else doQuit();
}

function doQuit() {
  quitting = true;
  clearTimeout(snoozeTimer);
  try { if (tray) tray.destroy(); } catch (_) {}
  app.quit();
}

/* ---------------- 闹钟调度（主进程，不吃节流） ---------------- */
function todayAt(hhmm, base) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return null;
  const d = new Date(base);
  d.setHours(+m[1], +m[2], 0, 0);
  return d.getTime();
}

/**
 * 每秒执行一次。用"跨过时间点"判断而不是"当前分钟相等"，
 * 这样即使某一拍没跑到（GC、睡眠、系统繁忙），也不会永久漏响。
 */
function tick(graceMs) {
  const now = Date.now();
  const day = new Date(now).getDay();
  const grace = graceMs || 90 * 1000;

  for (const a of alarms) {
    if (!a || !a.enabled) continue;
    if (onceFired.has(a.id)) continue;
    if (Array.isArray(a.repeat) && a.repeat.length && !a.repeat.includes(day)) continue;

    const at = todayAt(a.time, now);
    if (at == null) continue;
    if (!(at > lastTick - 1000 && at <= now)) continue;   // 本次 tick 是否跨过了这个时间点
    // 太久之前的不补，避免中午补响早上。
    // 注意：原版在这里写了 lastTick = now，会让同一轮循环里后面的闹钟全部漏判。
    if (now - at > grace) continue;

    if (now - (lastFired.get(a.id) || 0) < 60 * 1000) continue; // 同一分钟不重复
    lastFired.set(a.id, now);

    if (ringActive) { if (!queue.find(q => q.id === a.id)) queue.push(a); continue; }
    fireAlarm(a, Math.round((now - at) / 1000));
    markOnce(a);
  }
  lastTick = now;
}

// "仅响一次"的闹钟：响过就停用，界面和调度两侧都改
function markOnce(a) {
  if (Array.isArray(a.repeat) && a.repeat.length) return;
  onceFired.add(a.id);
  if (win) win.webContents.send('alarm:disable', a.id);
}

function fireAlarm(a, lateSec, opts) {
  opts = opts || {};
  if (ringActive) { if (!queue.find(q => q.id === a.id)) queue.push(a); return; }
  ringActive = true;
  ringPreventQuit = true;
  currentAlarm = a;
  updateTrayMenu();
  // 先落盘，再响。顺序反了就等于没防住强杀。
  // 贪睡次数也记在 pending 里：进程重启后次数不能清零，否则每次重启都能白拿 2 次贪睡。
  const prev = readJSON(P.pending(), null);
  writeJSON(P.pending(), {
    alarmId: a.id, startedAt: (prev && prev.startedAt) || Date.now(), label: a.label || '',
    snoozeCount: opts.snoozeCount != null ? opts.snoozeCount : ((prev && prev.snoozeCount) || 0),
    snoozedUntil: 0
  });
  showWindow();
  sendFire(lateSec);
  log(`响铃 ${a.id} ${a.time} late=${lateSec}s`);
}

// 把"开始响铃"推给渲染层。窗口可能还没加载完（刚创建、或崩溃后重载中），
// 这时消息会丢；did-finish-load 会补发一次。
function sendFire(lateSec) {
  if (!win || win.isDestroyed() || !currentAlarm) return;
  try {
    win.setAlwaysOnTop(true);
    win.webContents.send('alarm:fire', { alarm: currentAlarm, lateSec: lateSec || 0 });
    win.flashFrame(true);
  } catch (e) { log('推送响铃失败: ' + e.message); }
}

function clearPending() {
  try { fs.unlinkSync(P.pending()); } catch (_) {}
}

/* 启动/重载后的 pending 恢复。
   原版只在渲染层无脑记一次失败，于是"贪睡期间关掉程序"这条路径既丢了闹钟、又被算成逃逸，
   而"贪睡期间正常退出"同样被算成逃逸。这里按 pending 的实际状态分别处理：
   - 还在贪睡窗口内 → 按剩余时间重新排程，闹钟不会丢；
   - 贪睡已过但没超过 1 小时 → 立刻补响；
   - 早就过期 → 交由渲染层记一次失败。 */
function recoverPending() {
  const p = readJSON(P.pending(), null);
  if (!p) return;
  if (p.escapeReported) { clearPending(); log('逃逸现场已记录过，清理 pending'); return; }
  const now = Date.now();
  const a = alarms.find(x => x.id === p.alarmId);
  if (!a || !a.enabled) { clearPending(); log('pending 对应的闹钟已不存在或已停用，丢弃'); return; }
  const until = Number(p.snoozedUntil) || 0;
  const count = Number(p.snoozeCount) || 0;
  if (until > now) {
    const left = until - now;
    log(`恢复贪睡排程，还剩 ${Math.round(left / 1000)}s，已用 ${count} 次`);
    scheduleSnooze(a, left, count);
    return;
  }
  if (until && now - until <= 60 * 60 * 1000) {
    log('贪睡已到期，立即补响');
    fireAlarm(a, Math.round((now - until) / 1000), { snoozeCount: count });
    markOnce(a);
    return;
  }
  // 真正的逃逸：保留 pending 不动，渲染层读 runtime:info 时会记失败
  log('检测到未完成的响铃现场，保留 pending 交由渲染层记失败');
}

function scheduleSnooze(a, ms, count) {
  clearTimeout(snoozeTimer);
  ringActive = false;
  updateTrayMenu();
  snoozeTimer = setTimeout(() => {
    const live = alarms.find(x => x.id === a.id) || a;
    if (!live.enabled) { clearPending(); log('贪睡到期但闹钟已停用，放弃'); return; }
    fireAlarm(live, 0, { snoozeCount: count });
    markOnce(live);
  }, ms);
}

function drainQueue() {
  if (ringActive || !queue.length) return;
  const a = queue.shift();
  lastFired.set(a.id, Date.now());
  fireAlarm(a, 0);
  markOnce(a);
}
/* ---------------- 单实例 ---------------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    log('启动 version=' + app.getVersion() + ' portable=' + isPortable());

    // 只允许摄像头/麦克风，其余权限一律拒绝
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
      cb(permission === 'media');
    });
    session.defaultSession.setPermissionCheckHandler((wc, permission) => permission === 'media');

    createWindow();
    createTray();

    // 睡眠/唤醒：醒来立刻补一次，grace 放宽到 1 小时（合盖一晚也能被叫醒）
    try {
      powerMonitor.on('resume', () => { log('系统唤醒，补响检查'); setTimeout(() => tick(60 * 60 * 1000), 1500); });
      powerMonitor.on('unlock-screen', () => setTimeout(() => tick(60 * 1000), 800));
    } catch (e) { log('powerMonitor 不可用: ' + e.message); }

    setInterval(() => tick(), 1000);
  });

  app.on('before-quit', (e) => {
    if (!quitting) {
      // 任何绕过 IPC 的退出（系统关机除外）都要过这一关
      if (ringActive && ringPreventQuit) { e.preventDefault(); notifyBlocked(); return; }
    }
  });

  app.on('window-all-closed', () => { /* 托盘常驻 */ });
  app.on('activate', () => { if (!win) createWindow(); else showWindow(); });
  app.on('session-end', () => log('系统关机/注销'));
}

/* ---------------- IPC ---------------- */
ipcMain.on('alarms:sync', (e, list) => {
  alarms = Array.isArray(list) ? list : [];
  log('同步闹钟 ' + alarms.length + ' 个');
  // 闹钟表第一次同步上来之后才能做 pending 恢复（需要按 id 找到闹钟）
  if (!recovered) { recovered = true; try { recoverPending(); } catch (err) { log('恢复 pending 失败: ' + err.message); } }
});

// 只接受"进入响铃"。原版允许渲染层发 {active:false} 直接解除主进程的退出锁，
// 这等于把防作弊的钥匙交还给页面。解除只能走 ring:finished / ring:failed，
// 而这两条路径在渲染层都对应"任务真的做完了"或"如实记了失败"。
ipcMain.on('ring:state', (e, s) => {
  if (!s || !s.active) return;
  ringActive = true;
  ringPreventQuit = s.preventQuit !== false;
  updateTrayMenu();
});

ipcMain.on('ring:finished', () => {
  ringActive = false;
  currentAlarm = null;
  clearTimeout(snoozeTimer); snoozeTimer = null;
  clearPending();
  updateTrayMenu();
  drainQueue();
});

ipcMain.on('ring:failed', (e, reason) => {
  ringActive = false;
  currentAlarm = null;
  clearTimeout(snoozeTimer); snoozeTimer = null;
  clearPending();
  log('记录失败: ' + (reason || ''));
  updateTrayMenu();
  drainQueue();
});

// 贪睡交给主进程做：渲染层 setTimeout 在页面重载后就没了。
// 次数账本由主进程持有并落盘，渲染层无法通过刷新/重启来重置贪睡额度。
ipcMain.handle('ring:snooze', (e, minutes) => {
  const m = Math.max(1, Math.min(30, Number(minutes) || 5));
  const p = readJSON(P.pending(), null);
  const used = Number(p && p.snoozeCount) || 0;
  if (used >= SNOOZE_MAX) return { ok: false, reason: 'limit', left: 0 };
  const a = alarms.find(x => x.id === (p && p.alarmId)) || currentAlarm;
  if (!a) return { ok: false, reason: 'no-alarm' };
  const until = Date.now() + m * 60 * 1000;
  writeJSON(P.pending(), {
    alarmId: a.id, startedAt: (p && p.startedAt) || Date.now(), label: a.label || '',
    snoozeCount: used + 1, snoozedUntil: until
  });
  currentAlarm = a;
  scheduleSnooze(a, m * 60 * 1000, used + 1);
  log(`贪睡 ${m} 分钟（已用 ${used + 1}/${SNOOZE_MAX}）`);
  return { ok: true, until, left: SNOOZE_MAX - (used + 1), used: used + 1 };
});

ipcMain.handle('quit:request', () => {
  if (ringActive && ringPreventQuit) return { blocked: true };
  return { needPassword: !!getAuth() };
});
ipcMain.handle('quit:submit', (e, pw) => {
  if (ringActive && ringPreventQuit) return { ok: false, blocked: true };
  // 密码错误限流：4 位密码只有一万种，无限次重试等于没有密码。
  // 连续错 5 次锁 30 秒，足够让"顺手试几次"这条路失效。
  if (Date.now() < pwLockUntil) return { ok: false, locked: true, retryIn: Math.ceil((pwLockUntil - Date.now()) / 1000) };
  if (!checkPassword(pw)) {
    pwFails++;
    if (pwFails >= 5) { pwLockUntil = Date.now() + 30 * 1000; pwFails = 0; log('退出密码连续错误 5 次，锁定 30 秒'); }
    return { ok: false, wrong: true, left: Math.max(0, 5 - pwFails) };
  }
  pwFails = 0; pwLockUntil = 0;
  setTimeout(doQuit, 120);
  return { ok: true };
});
ipcMain.handle('auth:set', (e, pw) => { setPassword(pw); return { ok: true, enabled: !!getAuth() }; });
ipcMain.handle('auth:status', () => ({ enabled: !!getAuth() }));

ipcMain.handle('autolaunch:set', (e, on) => {
  if (isPortable()) return { ok: false, reason: 'portable' };
  try {
    app.setLoginItemSettings({ openAtLogin: !!on, path: process.execPath, args: [] });
    const real = app.getLoginItemSettings().openAtLogin;
    return { ok: real === !!on, enabled: real };
  } catch (err) { return { ok: false, reason: err.message }; }
});
ipcMain.handle('autolaunch:status', () => {
  if (isPortable()) return { supported: false, enabled: false, reason: 'portable' };
  try { return { supported: true, enabled: !!app.getLoginItemSettings().openAtLogin }; }
  catch (e) { return { supported: false, enabled: false, reason: e.message }; }
});

ipcMain.handle('runtime:info', () => {
  const pending = readJSON(P.pending(), null);
  const now = Date.now();
  // 贪睡窗口内的 pending 不是逃逸现场：闹钟已经排程，不该记失败
  const escaped = pending && !pending.escapeReported && !(Number(pending.snoozedUntil) > now);
  if (escaped) {
    // 立刻打标。否则这个 pending 会一直留在磁盘上，每次开机都重复记一次失败。
    try { writeJSON(P.pending(), Object.assign({}, pending, { escapeReported: true })); } catch (_) {}
  }
  const info = {
    version: app.getVersion(),
    portable: isPortable(),
    dataPath: USER_DIR(),
    pending: escaped ? pending : null,
    snoozing: !!(pending && Number(pending.snoozedUntil) > now),
    fresh: bootFresh
  };
  bootFresh = false;   // 只发一次：之后的调用来自渲染进程重载，不能再判逃逸
  return info;
});

ipcMain.on('app:log', (e, msg) => log('[renderer] ' + msg));

/* 自检钩子：只在被 tools/selfcheck.js 以模块方式加载时使用，不影响 Electron 运行 */
module.exports.__test = {
  tick: (grace) => tick(grace),
  setAlarms: (list) => { alarms = list; },
  resetTick: (t) => { lastTick = t; },
  resetState: () => {
    onceFired.clear(); lastFired.clear(); queue.length = 0;
    ringActive = false; currentAlarm = null; recovered = false; bootFresh = true;
    pwFails = 0; pwLockUntil = 0;
    clearTimeout(snoozeTimer); snoozeTimer = null;
    clearPending();
  },
  state: () => ({ ringActive, queued: queue.length, fired: [...onceFired], snoozeCount: Number((readJSON(P.pending(), null) || {}).snoozeCount) || 0 }),
  todayAt,
  recoverPending: () => recoverPending(),
  fireAlarm: (a, late) => fireAlarm(a, late || 0),
  SNOOZE_MAX
};
