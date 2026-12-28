/* ==================== 应用主逻辑 ==================== */
(function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const pad = n => String(n).padStart(2, '0');
  const rnd = TaskEngine.rnd, esc = TaskEngine.esc, norm = TaskEngine.norm;
  const TYPES = TaskEngine.TYPES, DIFFS = TaskEngine.DIFFS, DIFF_KEYS = TaskEngine.DIFF_KEYS;
  const WEEK = [{ v: 1, t: '一' }, { v: 2, t: '二' }, { v: 3, t: '三' }, { v: 4, t: '四' }, { v: 5, t: '五' }, { v: 6, t: '六' }, { v: 0, t: '日' }];
  const dateKey = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const todayKey = () => dateKey(new Date());

  Store.init();
  const D = Store.data;

  /* ==================== 通用 UI ==================== */
  let toastTimer;
  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }
  function openMask(id) { $(id).classList.add('show'); }
  function closeMask(id) { if (id) $(id).classList.remove('show'); else document.querySelectorAll('.mask.show').forEach(m => m.classList.remove('show')); }
  document.querySelectorAll('.mask').forEach(m => m.addEventListener('click', e => { if (e.target === m && m.id !== 'password-mask') closeMask(m.id); }));

  /* ==================== 视图路由 ==================== */
  let currentView = 'alarm';
  function switchView(v) {
    currentView = v;
    document.querySelectorAll('.view').forEach(el => el.classList.add('hide'));
    $('view-' + v).classList.remove('hide');
    document.querySelectorAll('#tabbar button').forEach(b => b.classList.toggle('sel', b.dataset.v === v));
    if (v === 'habit') renderHabits();
    if (v === 'focus') renderFocusStats();
    if (v === 'plan') renderPlans();
    if (v === 'me') renderGrowth();
    if (v === 'pet') renderPet();
    window.scrollTo(0, 0);
  }
  $('tabbar').addEventListener('click', e => {
    const b = e.target.closest('button[data-v]'); if (b) switchView(b.dataset.v);
  });

  /* ==================== 时钟 & 提醒 ==================== */
  /* 注意：闹钟调度已整体移入主进程（main.js）。
     渲染层被隐藏到托盘后，Chromium 会把定时器节流到 1 次/分钟，
     用它来判定"到点没到点"必然漏响。这里只负责画时钟。 */
  let lastClock = '';
  function updateClock() {
    const d = new Date();
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    if (hm !== lastClock) {
      lastClock = hm;
      $('clock-time').innerHTML = pad(d.getHours()) + ':' + pad(d.getMinutes()) + '<span class="sec">:' + pad(d.getSeconds()) + '</span>';
    }
    const dateStr = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 · 星期${['日', '一', '二', '三', '四', '五', '六'][d.getDay()]}`;
    if ($('clock-date').textContent !== dateStr) $('clock-date').textContent = dateStr;
    const h = d.getHours();
    const greet = h < 6 ? '夜深了，早点休息～' : h < 11 ? '早上好，先完成任务再赖床' : h < 14 ? '中午好，别忘了吃饭' : h < 18 ? '下午好，保持专注' : '晚上好，辛苦啦';
    if ($('clock-greet').textContent !== greet) $('clock-greet').textContent = greet;
    checkHabitReminders(d);
  }

  // 闹钟数据变更后必须同步给主进程，否则主进程还在按旧表响铃
  function syncAlarms() {
    if (window.AlarmDesktop && window.AlarmDesktop.send) window.AlarmDesktop.send('alarms:sync', D.alarms);
  }
  // 注意：这里必须是 Store.saveAlarms()。v3 原版写成 persistAlarms() 自调用，
  // 导致开关/保存/删除闹钟、仅响一次自动停用全部抛 RangeError，闹钟再也同步不到主进程。
  function persistAlarms() { Store.saveAlarms(); syncAlarms(); }

  const reminded = {};
  function checkHabitReminders(d) {
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    D.habits.forEach(h => {
      if (!h.remind || h.remind !== hm) return;
      const key = h.id + '_' + todayKey() + '_' + hm;
      if (reminded[key]) return;
      reminded[key] = true;
      const done = D.habitLogs[h.id] && D.habitLogs[h.id][todayKey()];
      if (done) return;
      toast('该打卡啦：' + h.name);
      // 原版只有 2.2 秒的 toast，等于没提醒。改为系统通知。
      try {
        if (window.Notification && Notification.permission === 'granted') {
          new Notification('醒醒吧 · 习惯提醒', { body: '该打卡啦：' + h.name, silent: false });
        }
      } catch (e) {}
    });
  }

  /* ==================== 闹钟模块 ==================== */
  function renderAlarms() {
    $('alarm-count').textContent = D.alarms.length + ' 个';
    const list = $('alarm-list');
    if (!D.alarms.length) {
      list.innerHTML = '<div class="empty"><div class="emoji">⏰</div><h3>还没有闹钟</h3><p>点下方「添加闹钟」，设一个必须完成任务才能关闭的闹钟吧</p></div>';
      return;
    }
    const sorted = [...D.alarms].sort((a, b) => a.time.localeCompare(b.time));
    list.innerHTML = sorted.map(a => {
      const t = TYPES[a.task.type] || TYPES.math;
      const isAdaptive = a.task.difficulty === 'adaptive';
      const diff = isAdaptive ? { n: '智能' } : (DIFFS[a.task.difficulty] || DIFFS.easy);
      const rep = a.repeat.length ? a.repeat.slice().sort((x, y) => x - y).map(v => '周' + WEEK.find(w => w.v === v).t).join(' ') : '仅响一次';
      const dc = isAdaptive ? 'purple' : a.task.difficulty === 'easy' ? 'green' : a.task.difficulty === 'hell' ? 'red' : 'amber';
      const stops = (a.task.scanStops || []).filter(s => s && s.place);
      const routeTag = (a.task.type === 'scan' && stops.length > 1) ? `<span class="tag gray">${stops.length} 个地点</span>` : '';
      return `<div class="alarm ${a.enabled ? 'on' : 'disabled'}" data-id="${a.id}">
        <div class="time-big">${a.time}</div>
        <div class="meta"><div class="label">${esc(a.label) || '闹钟'}</div>
          <div class="sub"><span class="tag">${t.ic} ${t.name}</span><span class="tag ${dc}">${isAdaptive ? '🧠 ' : ''}${diff.n}</span><span class="tag gray">${a.task.count}关</span>${a.task.timeLimit ? `<span class="tag gray">限时${a.task.timeLimit}s</span>` : ''}${routeTag}</div>
          <div class="sub" style="margin-top:6px">${rep}</div></div>
        <div class="actions"><button class="mini-edit" data-act="edit">✎</button><div class="switch ${a.enabled ? 'on' : ''}" data-act="toggle"><div class="knob"></div></div></div>
      </div>`;
    }).join('');
    list.querySelectorAll('.alarm').forEach(el => el.addEventListener('click', e => {
      const a = D.alarms.find(x => x.id === el.dataset.id); if (!a) return;
      const act = e.target.closest('[data-act]');
      if (act && act.dataset.act === 'toggle') { a.enabled = !a.enabled; persistAlarms(); renderAlarms(); toast(a.enabled ? '闹钟已开启' : '闹钟已关闭'); }
      else openAlarmEditor(a.id);
    }));
  }

  function freshAlarm() {
    return {
      id: 'a' + Date.now() + Math.floor(Math.random() * 1000),
      time: '07:00', label: '起床', enabled: true, repeat: [1, 2, 3, 4, 5], vibrate: true,
      task: { type: 'math', difficulty: 'easy', count: 3, timeLimit: 0, customQ: '', customA: '', scanStops: [], scanStay: 0 }
    };
  }
  const genCode = () => String(Math.floor(1000 + Math.random() * 9000));
  // 旧版只有 scanCodes（地点名），且把地点名当口令，等于把答案写在脸上。
  // 迁移时给每个地点生成一个独立口令，并在编辑页显示出来让用户抄到便签上。
  function normalizeStops(task) {
    if (Array.isArray(task.scanStops) && task.scanStops.length) return task.scanStops;
    const legacy = Array.isArray(task.scanCodes) ? task.scanCodes.filter(Boolean) : (task.scanCode ? [task.scanCode] : []);
    task.scanStops = legacy.map(p => ({ place: String(p), code: genCode() }));
    return task.scanStops;
  }

  // 通用编辑表单构造
  function buildAlarmForm(a) {
    const t = a.task;
    const typeOpts = Object.keys(TYPES).map(k => `<div class="type-opt ${t.type === k ? 'sel' : ''}" data-type="${k}"><div class="ic">${TYPES[k].ic}</div><div class="nm">${TYPES[k].name}</div></div>`).join('');
    const dayOpts = WEEK.map(w => `<div class="day ${a.repeat.includes(w.v) ? 'sel' : ''}" data-day="${w.v}">${w.t}</div>`).join('');
    const diffOpts = DIFF_KEYS.map((k, i) => `<button class="${t.difficulty === k ? 'sel d' + (i + 1) : ''}" data-diff="${k}">${DIFFS[k].n}</button>`).join('');
    const adaptiveSel = t.difficulty === 'adaptive';
    const sugg = Store.adaptiveSuggestion();
    normalizeStops(t);
    return `
      <div class="field"><label>时间</label><input type="time" class="time-input" id="ef-time" value="${a.time}"></div>
      <div class="field"><label>标签</label><input type="text" class="text-input" id="ef-label" value="${esc(a.label)}" placeholder="例如：起床、晨跑" maxlength="16"></div>
      <div class="field"><label>重复（一个都不选 = 仅响一次，响完自动关闭）</label><div class="days" id="ef-days">${dayOpts}</div></div>
      <div class="field"><label>关闭任务 · 类型</label><div class="type-grid" id="ef-types">${typeOpts}</div></div>
      <div class="field hide" id="ef-custom"><label>自定义问题与答案</label><input type="text" class="text-input" id="ef-cq" value="${esc(t.customQ)}" placeholder="问题" style="margin-bottom:8px"><input type="text" class="text-input" id="ef-ca" value="${esc(t.customA)}" placeholder="正确答案"></div>
      <div class="field hide" id="ef-scan">
        <label>地点与口令</label>
        <div id="ef-stops"></div>
        <button type="button" class="btn btn-light" id="ef-stop-add" style="width:100%;height:40px;margin-top:8px">+ 添加一个地点</button>
        <p class="field-hint">口令<b>不会</b>出现在响铃界面上。请把口令写在便签或做成二维码贴到对应地点，只有走到现场才看得到。</p>
        <div class="field" style="margin-top:10px"><label>到达后停留确认（秒，0 为不要求）</label><div class="stepper"><button type="button" id="ef-stay-minus">−</button><div class="val"><span id="ef-stay">${t.scanStay || 0}</span> <small>秒</small></div><button type="button" id="ef-stay-plus">+</button></div></div>
      </div>
      <div class="field"><label>难度</label><div class="seg" id="ef-diff">${diffOpts}</div>
        <button class="adaptive-opt ${adaptiveSel ? 'sel' : ''}" id="ef-adaptive"><span>🧠 智能难度</span><small>自动跟随表现 · 当前建议：${sugg.disabled ? '已关闭' : sugg.name}</small></button>
      </div>
      <div class="field"><label>需要完成的数量</label><div class="stepper"><button type="button" id="ef-minus">−</button><div class="val"><span id="ef-count">${t.count}</span> <small>关</small></div><button type="button" id="ef-plus">+</button></div></div>
      <div class="field"><label>每题限时</label><div class="range-wrap"><input type="range" id="ef-limit" min="0" max="120" step="10" value="${t.timeLimit}"><div class="range-val" id="ef-limit-val">${t.timeLimit ? t.timeLimit + '秒' : '不限'}</div></div>
        <p class="field-hint">限时是对每一道题单独计时。超时会追加练习题，但最多追加 ${TaskEngine.EXTRA_LIMIT} 题，不会无限加。</p></div>
      <div class="check-row"><div><div class="t">响铃振动</div><div class="d">部分设备支持；桌面端无振动马达时无效</div></div><div class="switch ${a.vibrate ? 'on' : ''}" id="ef-vibrate"><div class="knob"></div></div></div>
    `;
  }

  let editing = null, editKind = null, editDraft = null;
  function openAlarmEditor(id) {
    editKind = 'alarm';
    editing = id || null;
    const a = id ? D.alarms.find(x => x.id === id) : freshAlarm();
    editDraft = JSON.parse(JSON.stringify(a));
    $('edit-title').innerHTML = `<span>${id ? '编辑' : '添加'}</span>闹钟`;
    $('edit-body').innerHTML = buildAlarmForm(editDraft);
    $('edit-delete').classList.toggle('hide', !id);
    bindAlarmForm();
    openMask('edit-mask');
  }
  function bindAlarmForm() {
    const t = editDraft.task;
    const refreshTypeExtras = () => {
      $('ef-custom').classList.toggle('hide', t.type !== 'custom');
      $('ef-scan').classList.toggle('hide', t.type !== 'scan');
    };
    refreshTypeExtras();
    $('ef-types').querySelectorAll('[data-type]').forEach(el => el.addEventListener('click', () => {
      t.type = el.dataset.type;
      $('ef-types').querySelectorAll('.type-opt').forEach(x => x.classList.toggle('sel', x === el));
      refreshTypeExtras();
    }));
    $('ef-days').querySelectorAll('[data-day]').forEach(el => el.addEventListener('click', () => {
      const v = +el.dataset.day, i = editDraft.repeat.indexOf(v);
      if (i >= 0) editDraft.repeat.splice(i, 1); else editDraft.repeat.push(v);
      el.classList.toggle('sel');
    }));
    $('ef-diff').querySelectorAll('[data-diff]').forEach(el => el.addEventListener('click', () => {
      t.difficulty = el.dataset.diff;
      $('ef-diff').querySelectorAll('[data-diff]').forEach(x => x.classList.remove('sel'));
      $('ef-adaptive').classList.remove('sel');
      el.classList.add('sel', 'd' + (DIFF_KEYS.indexOf(t.difficulty) + 1));
    }));
    $('ef-adaptive').addEventListener('click', () => {
      t.difficulty = 'adaptive';
      $('ef-diff').querySelectorAll('[data-diff]').forEach(x => x.classList.remove('sel'));
      $('ef-adaptive').classList.add('sel');
    });
    $('ef-minus').addEventListener('click', () => { t.count = Math.max(1, t.count - 1); $('ef-count').textContent = t.count; });
    $('ef-plus').addEventListener('click', () => { t.count = Math.min(20, t.count + 1); $('ef-count').textContent = t.count; });
    $('ef-stay-minus').addEventListener('click', () => { t.scanStay = Math.max(0, (t.scanStay || 0) - 1); $('ef-stay').textContent = t.scanStay; });
    $('ef-stay-plus').addEventListener('click', () => { t.scanStay = Math.min(30, (t.scanStay || 0) + 1); $('ef-stay').textContent = t.scanStay; });

    // 地点口令是列表，不再是"用顿号分隔的一串字"
    const renderStops = () => {
      const box = $('ef-stops'); if (!box) return;
      const list = t.scanStops || (t.scanStops = []);
      box.innerHTML = list.length ? list.map((s, i) => `
        <div class="stop-row">
          <input class="text-input stop-place" data-i="${i}" value="${esc(s.place || '')}" placeholder="地点：卫生间" maxlength="12" aria-label="第 ${i + 1} 个地点">
          <input class="text-input stop-code" data-i="${i}" value="${esc(s.code || '')}" placeholder="口令：如 7351" maxlength="12" aria-label="第 ${i + 1} 个地点的口令">
          <button type="button" class="stop-del" data-i="${i}" aria-label="删除第 ${i + 1} 个地点">×</button>
        </div>`).join('') : '<p class="field-hint" style="margin:0">还没有地点。点下面按钮添加一个。</p>';
      box.querySelectorAll('.stop-place').forEach(el => el.addEventListener('input', () => { list[+el.dataset.i].place = el.value; }));
      box.querySelectorAll('.stop-code').forEach(el => el.addEventListener('input', () => { list[+el.dataset.i].code = el.value; }));
      box.querySelectorAll('.stop-del').forEach(el => el.addEventListener('click', () => { list.splice(+el.dataset.i, 1); renderStops(); }));
    };
    renderStops();
    $('ef-stop-add').addEventListener('click', () => {
      if ((t.scanStops || []).length >= 8) { toast('最多 8 个地点'); return; }
      t.scanStops.push({ place: '', code: genCode() });
      renderStops();
    });
    $('ef-limit').addEventListener('input', e => { t.timeLimit = +e.target.value; $('ef-limit-val').textContent = t.timeLimit ? t.timeLimit + '秒' : '不限'; });
    $('ef-vibrate').addEventListener('click', () => { editDraft.vibrate = !editDraft.vibrate; $('ef-vibrate').classList.toggle('on', editDraft.vibrate); });
  }
  function saveAlarmEditor() {
    const a = editDraft, t = a.task;
    a.time = $('ef-time').value || a.time;
    a.label = $('ef-label').value.trim() || '闹钟';
    t.customQ = $('ef-cq') ? $('ef-cq').value.trim() : '';
    t.customA = $('ef-ca') ? $('ef-ca').value.trim() : '';

    // 保存前校验：宁可不给保存，也不要在响铃时把人锁死在界面里
    if (t.type === 'custom' && (!t.customQ || !t.customA)) {
      toast('自定义问答必须同时填写问题和答案'); return;
    }
    if (t.type === 'scan') {
      t.scanStops = (t.scanStops || []).map(s => ({ place: String(s.place || '').trim(), code: String(s.code || '').trim() }))
        .filter(s => s.place && s.code);
      if (!t.scanStops.length) { toast('至少设置一个「地点 + 口令」'); return; }
    }
    delete t.scanCodes; delete t.scanCode;
    t.count = Math.max(1, Math.min(20, Number(t.count) || 1));

    if (editing) { const i = D.alarms.findIndex(x => x.id === editing); if (i >= 0) D.alarms[i] = a; }
    else D.alarms.push(a);
    persistAlarms(); renderAlarms(); closeMask('edit-mask');
    toast(a.repeat.length ? '闹钟已保存' : '闹钟已保存（仅响一次，响完自动关闭）');
  }

  $('add-alarm-btn').addEventListener('click', () => openAlarmEditor(null));
  $('edit-save').addEventListener('click', () => {
    if (editKind === 'alarm') saveAlarmEditor();
    else if (editKind === 'habit') saveHabitEditor();
    else if (editKind === 'plan') savePlanEditor();
  });
  $('edit-cancel').addEventListener('click', () => closeMask('edit-mask'));
  $('edit-delete').addEventListener('click', () => {
    if (!confirm('确定删除吗？')) return;
    if (editKind === 'alarm') D.alarms = D.alarms.filter(x => x.id !== editing), persistAlarms(), renderAlarms();
    else if (editKind === 'habit') { D.habits = D.habits.filter(x => x.id !== editing); delete D.habitLogs[editing]; Store.saveHabits(); Store.saveHabitLogs(); renderHabits(); }
    else if (editKind === 'plan') D.plans = D.plans.filter(x => x.id !== editing), Store.savePlans(), renderPlans();
    closeMask('edit-mask'); toast('已删除');
  });

  /* ==================== 设置 ==================== */
  const desktop = () => window.AlarmDesktop && window.AlarmDesktop.isElectron;
  async function refreshAuthState() {
    const el = $('s-pwd-state'); if (!el) return;
    let enabled = false;
    if (desktop()) { try { enabled = (await window.AlarmDesktop.invoke('auth:status')).enabled; } catch (e) {} }
    el.textContent = enabled ? '已设置退出密码（无法查看，只能重设）' : '未设置，任何能碰到这台电脑的人都能关掉程序';
    el.className = 'field-hint' + (enabled ? ' ok' : ' warn');
    $('s-pwd-clear').disabled = !enabled;
  }
  async function refreshAutoLaunch() {
    const row = $('s-autolaunch-row');
    const sw = $('s-autolaunch');
    const note = $('s-autolaunch-note');
    if (!desktop()) { row.classList.add('hide'); return; }
    row.classList.remove('hide');
    let st = { supported: false, enabled: false, reason: '不支持的平台' };
    try { st = await window.AlarmDesktop.invoke('autolaunch:status'); } catch (e) { st = { supported: false, enabled: false, reason: e.message }; }
    sw.classList.toggle('on', !!st.enabled);
    sw.setAttribute('aria-checked', String(!!st.enabled));
    sw.classList.toggle('disabled', !st.supported);
    if (note) {
      note.textContent = st.supported
        ? (st.enabled ? '已写入系统启动项' : '当前未开启')
        : (st.reason === 'portable'
          ? '便携版每次启动都会解压到临时目录，系统启动项会失效，因此本版本不支持开机自启。请使用安装版。'
          : '当前环境不支持开机自启：' + (st.reason || '未知原因'));
      note.className = 'field-hint' + (st.supported ? '' : ' warn');
    }
  }

  function openSettings() {
    const s = D.settings;
    $('s-volume').value = s.volume; $('s-vol-val').textContent = s.volume + '%';
    $('s-snooze').classList.toggle('on', !!s.snooze);
    $('s-snooze').setAttribute('aria-checked', String(!!s.snooze));
    $('s-snooze-min').classList.toggle('hide', !s.snooze);
    $('s-snooze-min').querySelectorAll('button').forEach(b => b.classList.toggle('sel', +b.dataset.v === s.snoozeMin));
    $('s-ringtone').querySelectorAll('button').forEach(b => b.classList.toggle('sel', b.dataset.v === s.ringtone));
    $('s-pwd-input').value = '';
    refreshAuthState();
    refreshAutoLaunch();
    ['petEnabled', 'dreamEnabled', 'raceEnabled', 'adaptiveEnabled'].forEach(k => {
      const el = $('s-' + k);
      if (el) { el.classList.toggle('on', s[k] !== false); el.setAttribute('aria-checked', String(s[k] !== false)); }
    });
    if ($('s-runtime')) {
      const rt = window.__runtime || {};
      $('s-runtime').textContent = desktop()
        ? `版本 ${rt.version || '—'} · 数据目录 ${rt.dataPath || '由主进程管理'}${rt.portable ? ' · 便携模式' : ''}`
        : '浏览器预览模式：数据保存在 localStorage';
    }
    openMask('settings-mask');
  }
  $('settings-btn').addEventListener('click', openSettings);
  $('s-close').addEventListener('click', () => { Store.saveSettings(); closeMask('settings-mask'); toast('设置已保存'); });

  // 密码：只在主进程里算哈希，这里永远是明文过一下 IPC 就丢
  $('s-pwd-set').addEventListener('click', async () => {
    const pw = $('s-pwd-input').value.trim();
    if (!pw) { toast('请输入新密码'); return; }
    if (pw.length < 4) { toast('密码至少 4 位'); return; }
    if (!desktop()) { toast('浏览器预览模式无法设置密码'); return; }
    try {
      await window.AlarmDesktop.invoke('auth:set', pw);
      $('s-pwd-input').value = '';
      await refreshAuthState();
      toast('退出密码已更新');
    } catch (e) { toast('设置失败：' + e.message); }
  });
  $('s-pwd-clear').addEventListener('click', async () => {
    if (!confirm('取消退出密码后，任何人点击托盘「退出」就能关掉程序。确定？')) return;
    try {
      await window.AlarmDesktop.invoke('auth:set', '');
      await refreshAuthState();
      toast('已取消退出密码');
    } catch (e) { toast('操作失败：' + e.message); }
  });
  $('s-volume').addEventListener('input', e => { D.settings.volume = +e.target.value; $('s-vol-val').textContent = D.settings.volume + '%'; Store.saveSettings(); });
  $('s-snooze').addEventListener('click', () => { D.settings.snooze = !D.settings.snooze; $('s-snooze').classList.toggle('on', D.settings.snooze); $('s-snooze-min').classList.toggle('hide', !D.settings.snooze); Store.saveSettings(); });
  $('s-snooze-min').querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
    D.settings.snoozeMin = +b.dataset.v; $('s-snooze-min').querySelectorAll('button').forEach(x => x.classList.remove('sel')); b.classList.add('sel'); Store.saveSettings();
  }));
  $('s-ringtone').querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
    D.settings.ringtone = b.dataset.v; $('s-ringtone').querySelectorAll('button').forEach(x => x.classList.remove('sel')); b.classList.add('sel'); Store.saveSettings(); TaskEngine.playPreview(D.settings);
  }));
  $('s-autolaunch').addEventListener('click', async () => {
    if (!desktop()) return;
    if ($('s-autolaunch').classList.contains('disabled')) { toast('当前版本（便携版）不支持开机自启'); return; }
    const on = !$('s-autolaunch').classList.contains('on');
    try {
      const r = await window.AlarmDesktop.invoke('autolaunch:set', on);
      if (!r.ok) { toast('设置失败：' + (r.reason === 'portable' ? '便携版不支持' : r.reason)); }
      else toast(r.enabled ? '已开启开机自启' : '已关闭开机自启');
      await refreshAutoLaunch();   // 以系统实际状态为准，不再自己骗自己
    } catch (e) { toast('设置失败：' + e.message); }
  });
  ['petEnabled', 'dreamEnabled', 'raceEnabled', 'adaptiveEnabled'].forEach(k => {
    const el = $('s-' + k);
    if (el) el.addEventListener('click', () => {
      const on = !el.classList.contains('on');
      el.classList.toggle('on', on); el.setAttribute('aria-checked', String(on));
      D.settings[k] = on; Store.saveSettings();
      toast('已' + (on ? '开启' : '关闭'));
    });
  });

  /* 备份：换电脑、重装系统时不至于一切归零 */
  $('s-export').addEventListener('click', () => {
    try {
      const json = Store.exportAll();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const d = new Date();
      a.href = url;
      a.download = `醒醒吧-备份-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      toast('已导出备份（在下载目录）');
    } catch (e) { toast('导出失败：' + e.message); }
  });
  $('s-import').addEventListener('click', () => $('s-import-file').click());
  $('s-import-file').addEventListener('change', e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const r = Store.importAll(String(reader.result || ''));
      if (!r.ok) { toast('导入失败：' + r.error); return; }
      toast('导入成功，正在重新加载');
      setTimeout(() => location.reload(), 600);
    };
    reader.onerror = () => toast('读取文件失败');
    reader.readAsText(f);
    e.target.value = '';
  });

  $('s-reset').addEventListener('click', () => {
    if (!confirm('清空所有数据？闹钟、习惯、计划、记录全部删除，不可恢复。建议先导出备份。')) return;
    Store.reset(); location.reload();
  });

  /* ==================== 退出（渲染层无权直接退出） ==================== */
  /* 旧版把 quit() 直接暴露给页面，Console 一行就能关掉程序；
     现在退出必须经过主进程，主进程自己判断是否响铃、是否有密码。 */
  let quitAttempts = 0;
  async function requestExit() {
    if (!desktop()) { toast('浏览器预览模式无法退出'); return; }
    try {
      const r = await window.AlarmDesktop.invoke('quit:request');
      if (r.blocked) { onQuitBlocked('任务进行中，无法退出'); return; }
      if (r.needPassword) { openPasswordDialog(); return; }
    } catch (e) { toast('退出失败：' + e.message); }
  }
  function openPasswordDialog() {
    $('pwd-input').value = '';
    openMask('password-mask');
    setTimeout(() => $('pwd-input').focus(), 100);
  }
  function onQuitBlocked(msg) {
    quitAttempts++;
    toast(msg || '任务进行中，无法退出 🔒');
    // 尝试强退也是作弊行为，超过 3 次记一次失败
    if (quitAttempts >= 3 && window.markRingCheat) {
      quitAttempts = 0;
      window.markRingCheat('反复尝试强行退出');
    }
  }
  $('pwd-cancel').addEventListener('click', () => closeMask('password-mask'));
  $('pwd-ok').addEventListener('click', async () => {
    const pw = $('pwd-input').value;
    if (!desktop()) return;
    try {
      const r = await window.AlarmDesktop.invoke('quit:submit', pw);
      if (r.ok) { closeMask('password-mask'); return; }
      if (r.blocked) { closeMask('password-mask'); onQuitBlocked('任务进行中，密码也不管用'); return; }
      if (r.locked) { toast(`密码错误次数过多，请 ${r.retryIn} 秒后再试`); $('pwd-input').value = ''; return; }
      toast(r.left != null ? `密码错误，还可以再试 ${r.left} 次` : '密码错误');
      $('pwd-input').classList.add('shake');
      setTimeout(() => $('pwd-input').classList.remove('shake'), 400);
    } catch (e) { toast('验证失败：' + e.message); }
  });
  $('pwd-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('pwd-ok').click(); });

  if (desktop()) {
    window.AlarmDesktop.on('request:exit', openPasswordDialog);
    window.AlarmDesktop.on('quit:blocked', (msg) => onQuitBlocked(msg));
  }

  /* ==================== 响铃 & 任务解锁 ==================== */
  /* timer 只用于"每题倒计时"，stayTimer 只用于"停留确认"，
     旧版两者共用一个字段，导致倒计时把停留计时器清掉、人从停留界面被踢走。 */
  const ring = {
    active: false, source: null, alarm: null, questions: [], idx: 0, errors: 0,
    timer: null, stayTimer: null, test: false, cheated: false, answered: false,
    tapCount: 0, scanStream: null, scanRaf: null, startTime: 0,
    appliedDifficulty: '', taskCfg: null, adaptiveInfo: null,
    scanRoute: [], scanStep: 0, extraAdded: 0, errorExtra: 0, snoozeCount: 0,
    movelessTimer: null, mastTimer: null, tapTimer: null, mazeKey: null
  };

  /* 响铃期间把底层界面整体 inert。
     原版只靠全屏遮罩，键盘 Tab 仍能走到下面的「清空数据」「取消退出密码」「删除闹钟」，
     等于给防作弊开了一扇门：响铃时清空数据，连失败记录一起删掉。 */
  function setAppInert(on) {
    const app = document.querySelector('.app');
    if (app) { if (on) app.setAttribute('inert', ''); else app.removeAttribute('inert'); }
    document.querySelectorAll('.mask').forEach(m => { if (on) m.setAttribute('inert', ''); else m.removeAttribute('inert'); });
    if (document.body) document.body.classList.toggle('ringing', !!on);
  }

  /* 累计失误达到阈值就加练一题。
     原版答错只记数、没有任何代价：4 选 1 的选择题可以穷举，填空题可以狂猜，
     这对"把人叫醒"毫无作用。失误加练让乱试的成本随失误线性上升。 */
  const ERROR_EXTRA_EVERY = 3;   // 每累计 3 次失误加练一题
  const ERROR_EXTRA_LIMIT = 3;   // 整个响铃最多因失误加练 3 题
  function penalizeErrors() {
    if (ring.errors <= 0 || ring.errors % ERROR_EXTRA_EVERY !== 0) return;
    if (ring.errorExtra >= ERROR_EXTRA_LIMIT) return;
    ring.errorExtra++;
    ring.questions.push(TaskEngine.makeQuestion(ring.taskCfg));
    $('r-prog').textContent = `${ring.idx + 1}/${ring.questions.length}`;
    toast(`失误 ${ring.errors} 次，加练一题（还剩 ${ERROR_EXTRA_LIMIT - ring.errorExtra} 次）`);
  }

  function randomTaskConfig() {
    const types = Object.keys(TYPES).filter(k => k !== 'custom' && k !== 'scan' && k !== 'read');
    return {
      type: types[rnd(0, types.length - 1)],
      difficulty: DIFF_KEYS[rnd(0, 3)],
      count: rnd(1, 3), timeLimit: 0,
      customQ: '', customA: '', scanStops: [], scanStay: 0
    };
  }
  // adaptive 时按引擎建议替换；引擎关闭时必须回退到固定难度（旧版忽略了开关）
  function resolveDifficulty(cfg) {
    if (cfg.difficulty !== 'adaptive') return cfg;
    const s = Store.adaptiveSuggestion();
    ring.adaptiveInfo = s;
    return Object.assign({}, cfg, { difficulty: s.disabled ? 'medium' : s.key });
  }

  /* 渲染层异常必须能落到主进程日志：preload 回调里抛出的错，
     页面自己的 window.onerror 抓不到，不落日志就只能靠猜。 */
  function reportErr(where, e) {
    const msg = where + ' 异常: ' + ((e && e.stack) || e);
    try { console.error(msg); } catch (_) {}
    try { if (desktop()) window.AlarmDesktop.send('app:log', msg); } catch (_) {}
  }

  /* 响铃界面的呈现：标题、贪睡按钮、锁定底层、播放铃声、上报主进程、渲染第一题 */
  function presentRing(source, opts, title) {
    $('r-label').textContent = title;
    $('r-done-title').textContent = source === 'focus' ? '专注有效！' : source === 'habit' ? '验证通过！' : source === 'plan' ? '待办完成！' : '任务完成！';
    // 防御：这段结构曾被 updateSnoozeButton 的 innerHTML 重写删掉过节点。
    // 宁可少写一次文字，也不能因为一个装饰性节点让整次响铃起不来。
    const sm = $('r-snooze-min');
    if (sm) sm.textContent = D.settings.snoozeMin;
    // 测试响铃是预览，贪睡没有意义；测试贪睡会走渲染层定时器，页面一重载就丢，
    // 反而让主进程一直以为"响铃中"而锁死退出。测试一律不提供贪睡。
    const canSnooze = !!(D.settings.snooze && source === 'alarm' && !ring.test);
    $('r-snooze').classList.toggle('hide', !canSnooze);
    $('r-locked').classList.toggle('hide', !canSnooze);
    $('r-skip').classList.toggle('hide', D.settings.skipAllowed === false && !ring.test);
    updateSnoozeButton();

    $('ring').classList.add('show');
    $('r-done').classList.add('hide');
    $('r-task-card').classList.remove('hide');
    setAppInert(true);
    if (opts.lateSec > 5) toast(`闹钟晚响了 ${opts.lateSec} 秒（可能是刚从睡眠恢复）`);

    TaskEngine.playRingtone(D.settings, source === 'alarm' && ring.alarm && ring.alarm.vibrate);
    // 只上报"进入响铃"。解除锁定只能走 ring:finished / ring:failed，
    // 渲染层不再有任何单方面解锁主进程的能力。
    if (desktop()) window.AlarmDesktop.send('ring:state', { active: true, preventQuit: true, source });
    safeRenderQuestion();
  }

  /* 题目渲染失败绝不能把人卡在空白卡片上：先换一道最稳的题重试，
     连兜底都失败就放行（ring:failed 只解除主进程锁定，不会替用户记失败）。 */
  function safeRenderQuestion() {
    try { renderQuestion(); return; }
    catch (e) {
      reportErr('renderQuestion', e);
      ring.taskCfg = { type: 'math', difficulty: 'easy', count: 1, timeLimit: 0, customQ: '', customA: '', scanStops: [], scanStay: 0 };
      ring.appliedDifficulty = 'easy';
      ring.questions = [TaskEngine.makeQuestion(ring.taskCfg)];
      ring.idx = 0; ring.answered = false;
      try { renderQuestion(); }
      catch (e2) {
        reportErr('renderQuestion 兜底', e2);
        stopRingMedia();
        ring.active = false;
        $('ring').classList.remove('show');
        setAppInert(false);
        if (desktop()) window.AlarmDesktop.send('ring:failed', '题目渲染失败');
        toast('题目初始化失败，本次响铃已放行（未计入记录）');
      }
    }
  }

  function startRing(source, opts) {
    opts = opts || {};
    if (ring.active) return;              // 防重入：响铃中又来一次只会毁掉当前状态
    stopRingMedia();
    ring.active = true;
    ring.source = source; ring.test = !!opts.test;
    ring.idx = 0; ring.errors = 0; ring.cheated = false; ring.answered = false;
    ring.startTime = Date.now(); ring.adaptiveInfo = null;
    ring.extraAdded = 0; ring.errorExtra = 0; ring.scanStep = 0;
    ring.snoozeCount = opts.snoozed ? (opts.snoozeCount || 0) : 0;

    let title = '';
    try {
      let taskCfg;
      if (source === 'focus') {
        taskCfg = opts.task || randomTaskConfig();
        title = '专注完成';
        $('r-time').textContent = opts.minutes + ':00';
        ring.alarm = null;
      } else if (source === 'habit' || source === 'plan') {
        taskCfg = opts.task || randomTaskConfig();
        title = source === 'habit' ? '习惯验证' : '待办验证';
        const d = new Date(); $('r-time').textContent = pad(d.getHours()) + ':' + pad(d.getMinutes());
        ring.alarm = null;
      } else {
        const a = opts.alarm;
        ring.alarm = a;
        taskCfg = a.task;
        title = a.label || '闹钟';
        $('r-time').textContent = a.time;
      }
      taskCfg = resolveDifficulty(taskCfg);
      ring.appliedDifficulty = taskCfg.difficulty;
      ring.taskCfg = taskCfg;
      const count = Math.max(1, Math.min(20, taskCfg.count || 1));
      ring.questions = Array.from({ length: count }, () => TaskEngine.makeQuestion(taskCfg));
    } catch (e) {
      // 响铃绝不能"半开"：active 已置位但界面没出来，等于把人锁死、只能强杀，
      // 而强杀又会被记成逃逸。这里退到一道最稳的题，保证界面一定出得来。
      reportErr('startRing', e);
      ring.taskCfg = { type: 'math', difficulty: 'easy', count: 1, timeLimit: 0, customQ: '', customA: '', scanStops: [], scanStay: 0 };
      ring.appliedDifficulty = 'easy';
      ring.questions = [TaskEngine.makeQuestion(ring.taskCfg)];
      if (!title) title = (opts.alarm && opts.alarm.label) || '闹钟';
    }

    try { presentRing(source, opts, title); }
    catch (e) {
      reportErr('presentRing', e);
      try {
        $('ring').classList.add('show');
        $('r-done').classList.add('hide');
        $('r-task-card').classList.remove('hide');
        setAppInert(true);
      } catch (_) {}
      safeRenderQuestion();
    }
  }

  function updateSnoozeButton() {
    const btn = $('r-snooze');
    const max = Math.max(0, Number(D.settings.snoozeMax || 0));
    const left = Math.max(0, max - ring.snoozeCount);
    const min = Math.max(1, Number(D.settings.snoozeMin) || 5);
    btn.disabled = left <= 0;
    btn.classList.toggle('disabled', left <= 0);
    // #r-snooze-min 必须一直留在按钮里。旧版这里用 btn.innerHTML 整体重写，
    // 第一次响铃结束就把它删掉了；第二次响铃 presentRing 取不到这个节点直接抛错，
    // 结果是"响铃状态已置位、界面却不出现"——用户被锁死，只能强杀，还会被记成逃逸。
    btn.innerHTML = `😴 贪睡 <span id="r-snooze-min">${min}</span> 分钟`
      + (left > 0 ? `<span class="snooze-left">剩 ${left} 次</span>` : '<span class="snooze-left">已用完</span>');
    $('r-locked').textContent = left > 0 ? '🔒 完成任务解锁' : '🔒 只能靠完成任务解锁了';
  }

  function stopRingMedia() {
    TaskEngine.stopRingtone();
    clearInterval(ring.timer); ring.timer = null;
    clearInterval(ring.stayTimer); ring.stayTimer = null;
    clearInterval(ring.tapTimer); ring.tapTimer = null;
    // 记忆复述题的隐藏倒计时也必须停：跳过/放弃时不会走 nextQuestion，
    // 不清就会留一个永远在跑的 interval。
    clearInterval(ring.recallTimer); ring.recallTimer = null;
    clearTimeout(ring.movelessTimer); ring.movelessTimer = null;
    if (ring.mazeKey) { document.removeEventListener('keydown', ring.mazeKey); ring.mazeKey = null; }
    stopSpeech();
    stopScan();
  }
  function stopSpeech() {
    if (ring.speechRec) {
      try { ring.speechRec.onresult = ring.speechRec.onerror = ring.speechRec.onend = null; ring.speechRec.stop(); } catch (e) {}
      ring.speechRec = null;
    }
    if (ring.speechStop) { ring.speechStop(); ring.speechStop = null; }
  }
  function renderQuestion() {
    const q = ring.questions[ring.idx];
    const t = TYPES[q.kind] || TYPES.math;
    $('r-kind-ic').textContent = t.ic; $('r-kind').textContent = t.name;
    $('r-prog').textContent = `${ring.idx + 1}/${ring.questions.length}`;
    $('r-pbar').style.width = (ring.idx / ring.questions.length * 100) + '%';
    const area = $('r-question');
    if (q.mode === 'input') {
      area.innerHTML = `<div class="qtext">${esc(q.text)}</div><div class="qhint">${esc(q.hint || '')}</div><div class="answer-row"><input class="answer-input" id="r-ans" type="text" autocomplete="off" placeholder="输入答案"><button class="btn-go" id="r-submit">提交</button></div>`;
      $('r-submit').addEventListener('click', submitAnswer);
      $('r-ans').addEventListener('keydown', e => { if (e.key === 'Enter') submitAnswer(); });
      setTimeout(() => { const el = $('r-ans'); if (el) el.focus(); }, 120);
    } else if (q.mode === 'choice') {
      area.innerHTML = `<div class="qtext">${esc(q.text)}</div><div class="qhint">${esc(q.hint || '')}</div><div class="choices">${q.choices.map((c, i) => `<button class="choice" data-i="${i}">${c}</button>`).join('')}</div>`;
      area.querySelectorAll('.choice').forEach(b => b.addEventListener('click', () => checkAnswer(String(q.choices[+b.dataset.i]), b)));
    } else if (q.mode === 'tap') {
      ring.tapCount = 0;
      const needMs = Math.max(0, Number(q.minMs) || 0);
      const t0 = Date.now();
      const label = () => {
        const left = needMs ? Math.max(0, Math.ceil((needMs - (Date.now() - t0)) / 1000)) : 0;
        $('r-tap-count').textContent = `${ring.tapCount} / ${q.target}` + (left > 0 ? ` · 还需 ${left} 秒` : '');
      };
      area.innerHTML = `<div class="qtext" id="r-tap-count">0 / ${q.target}</div><div class="qhint">${esc(q.hint || '')}</div><div class="tap-zone" id="r-tap-zone" role="button" tabindex="0" aria-label="连续点击"><div class="big">👆</div><div>点我点我点我</div></div>`;
      const tap = () => {
        if (ring.answered || !ring.active) return;   // 防连点越界，避免一次点击跳两题
        ring.tapCount++;
        const timeOk = !needMs || (Date.now() - t0) >= needMs;
        if (ring.tapCount >= q.target && timeOk) { ring.answered = true; clearInterval(ring.tapTimer); ring.tapTimer = null; nextQuestion(); return; }
        if (ring.tapCount >= q.target && !timeOk) toast('点够了，但太快了——继续点满时间');
        label();
      };
      const zone = $('r-tap-zone');
      zone.addEventListener('pointerdown', tap);
      zone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tap(); } });
      // 点够次数但时间没到时，光靠点击刷新会让人以为卡住了，这里每秒刷新一次剩余秒数
      clearInterval(ring.tapTimer);
      ring.tapTimer = setInterval(() => { if (!ring.active || ring.answered) { clearInterval(ring.tapTimer); ring.tapTimer = null; return; } label(); }, 500);
    } else if (q.mode === 'memory') {
      area.innerHTML = `<div class="qhint">${esc(q.hint || '')}</div><div class="seq-box" id="r-seq">${Array.from({ length: q.seq.length }, (_, i) => `<div class="cell" data-i="${i}" role="button" tabindex="0">${i + 1}</div>`).join('')}</div>`;
      playMemory(q);
    } else if (q.mode === 'recall') {
      renderRecall(q);
    } else if (q.mode === 'invalid') {
      renderInvalid(q);
    } else if (q.mode === 'hold') {
      area.innerHTML = `<div class="qhint">${esc(q.hint || '')}</div><div class="hold-zone" id="r-hold"><div class="hold-fill" id="r-hold-fill"></div><span id="r-hold-label">按住这里不松手</span></div>`;
      bindHold(q);
    } else if (q.mode === 'maze') {
      renderMaze(q);
    } else if (q.mode === 'scan') {
      renderScan(q);
    }
    startCountdown();
  }
  /* 记忆复述题：先展示 N 秒，然后隐藏，凭记忆输入。
     旧版"文字挑战"把题目和输入框放在同一屏，照着抄就能过，等于没验证。 */
  function renderRecall(q) {
    const area = $('r-question');
    area.innerHTML = `<div class="qhint">${esc(q.hint || '')}</div>
      <div class="recall-card">
        <div class="recall-word" id="r-recall-word">${esc(q.text)}</div>
        <div class="recall-mask hide" id="r-recall-mask">${'●'.repeat(Math.max(3, q.text.length))}</div>
        <div class="recall-timer" id="r-recall-timer"></div>
      </div>
      <div class="answer-row hide" id="r-recall-row">
        <input class="answer-input" id="r-ans" type="text" autocomplete="off" spellcheck="false" placeholder="凭记忆输入刚才的内容">
        <button class="btn-go" id="r-submit">提交</button>
      </div>`;
    const word = $('r-recall-word'), mask = $('r-recall-mask'), timerEl = $('r-recall-timer');
    let left = Math.max(0.6, (q.revealMs || 3000) / 1000);
    timerEl.textContent = left.toFixed(1) + 's';
    clearInterval(ring.recallTimer);
    ring.recallTimer = setInterval(() => {
      left -= 0.1;
      timerEl.textContent = Math.max(0, left).toFixed(1) + 's';
      if (left > 0) return;
      clearInterval(ring.recallTimer); ring.recallTimer = null;
      word.classList.add('hide');
      mask.classList.remove('hide');
      timerEl.textContent = '已隐藏，凭记忆输入';
      $('r-recall-row').classList.remove('hide');
      const el = $('r-ans'); if (el) el.focus();
    }, 100);
    $('r-submit').addEventListener('click', submitAnswer);
    $('r-ans').addEventListener('keydown', e => { if (e.key === 'Enter') submitAnswer(); });
  }

  /* 无效题目（旧数据/配置损坏）：给出明确出口，绝不把人锁在界面里 */
  function renderInvalid(q) {
    const area = $('r-question');
    area.innerHTML = `<div class="qtext">${esc(q.text)}</div>
      <div class="qhint">${esc(q.hint || '')}</div>
      <div class="invalid-box">
        <p>这道题配置有问题，答对是不可能的。跳过会记一次失误。</p>
        <button class="btn btn-primary" id="r-invalid-skip" style="width:100%;height:48px">跳过此题（记失误）</button>
      </div>`;
    $('r-invalid-skip').addEventListener('click', () => {
      if (ring.answered) return;
      ring.answered = true; ring.errors++;
      toast('已跳过，记一次失误'); nextQuestion();
    });
  }

  function playMemory(q) {
    const token = ring.qToken;
    const cells = [...document.querySelectorAll('#r-seq .cell')];
    cells.forEach(c => c.classList.remove('show', 'picked', 'wrong'));
    let i = 0, p = 0, locked = true;
    const step = () => {
      if (token !== ring.qToken || !ring.active) return;   // 题目已切换，停止旧动画
      if (i >= q.seq.length) {
        cells.forEach(c => { c.textContent = '?'; c.classList.remove('show'); });
        locked = false;
        return;
      }
      const c = cells[q.seq[i]];
      if (c) c.classList.add('show');
      setTimeout(() => {
        if (token !== ring.qToken) return;
        if (c) c.classList.remove('show');
        i++;
        setTimeout(step, 170);
      }, 620);
    };
    const pickCell = idx => {
      if (locked || ring.answered || token !== ring.qToken) return;
      const c = cells[idx];
      if (!c || c.classList.contains('picked')) return;
      if (idx === q.seq[p]) {
        c.classList.add('picked'); p++;
        if (p === q.seq.length) { ring.answered = true; nextQuestion(); }
      } else {
        ring.errors++;
        c.classList.add('wrong');
        setTimeout(() => c.classList.remove('wrong'), 320);
        // 旧版答错不清空进度，等于可以免费乱试；这里必须从头再来
        p = 0;
        cells.forEach(x => x.classList.remove('picked'));
        toast('顺序错了，从头再来');
        penalizeErrors();
      }
    };
    cells.forEach((c, idx) => {
      c.addEventListener('click', () => pickCell(idx));
      c.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickCell(idx); } });
    });
    setTimeout(step, 500);
  }

  function bindHold(q) {
    const zone = $('r-hold'), fill = $('r-hold-fill'), label = $('r-hold-label');
    let startTime = 0, raf = null, done = false;
    const stop = () => { if (raf) { cancelAnimationFrame(raf); raf = null; } };
    const reset = () => { stop(); startTime = 0; if (fill) fill.style.width = '0%'; if (label) label.textContent = '按住这里不松手'; };
    const begin = e => {
      if (done || ring.answered || startTime) return;   // 防重复 pointerdown 起两个动画循环
      e.preventDefault();
      startTime = performance.now();
      const tick = () => {
        if (ring.answered) { stop(); return; }
        const pct = Math.min(100, (performance.now() - startTime) / q.needMs * 100);
        if (fill) fill.style.width = pct + '%';
        if (label) label.textContent = pct >= 100 ? '完成！' : Math.round(pct) + '%';
        if (pct >= 100) { done = true; ring.answered = true; stop(); nextQuestion(); return; }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    };
    const end = () => {
      if (done) return;
      const elapsed = startTime ? performance.now() - startTime : 0;
      reset();
      if (elapsed > 0 && elapsed < q.needMs) toast('松手太早，重来');
    };
    zone.addEventListener('pointerdown', begin);
    zone.addEventListener('pointerup', end);
    zone.addEventListener('pointerleave', end);
    zone.addEventListener('pointercancel', end);
  }

  function renderMaze(q) {
    const grid = q.grid, cellPx = 22;
    const token = ring.qToken;
    $('r-question').innerHTML = `<div class="qhint">${esc(q.hint || '')}</div>
      <div class="maze-wrap"><div class="maze" style="grid-template-columns:repeat(${grid[0].length},${cellPx}px)">${grid.map((row, y) => row.map((v, x) => `<div class="mcell ${v === 1 ? 'wall' : ''} ${v === 2 ? 'goal' : ''} ${x === q.player.x && y === q.player.y ? 'player' : ''}" data-x="${x}" data-y="${y}"></div>`).join('')).join('')}</div></div>
      <div class="maze-pad"><button data-d="up" aria-label="上">↑</button><button data-d="left" aria-label="左">←</button><button data-d="down" aria-label="下">↓</button><button data-d="right" aria-label="右">→</button></div>`;
    const move = (dx, dy) => {
      // token 变了说明这道题已经结束，残留回调一律作废
      if (ring.answered || !ring.active || token !== ring.qToken) return;
      const nx = q.player.x + dx, ny = q.player.y + dy;
      if (nx < 0 || ny < 0 || ny >= grid.length || nx >= grid[0].length || grid[ny][nx] === 1) return;
      const wasGoal = grid[ny][nx] === 2;
      q.player.x = nx; q.player.y = ny;
      $('r-question').querySelectorAll('.mcell').forEach(c => c.classList.toggle('player', +c.dataset.x === nx && +c.dataset.y === ny));
      if (wasGoal) { ring.answered = true; toast('走出来了！'); nextQuestion(); }
    };
    $('r-question').querySelectorAll('.maze-pad button').forEach(b => b.addEventListener('click', () => {
      const d = b.dataset.d;
      if (d === 'up') move(0, -1); else if (d === 'down') move(0, 1); else if (d === 'left') move(-1, 0); else move(1, 0);
    }));
    const keyHandler = e => {
      if (token !== ring.qToken || !ring.active) { document.removeEventListener('keydown', keyHandler); if (ring.mazeKey === keyHandler) ring.mazeKey = null; return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); move(0, -1); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); move(0, 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); move(-1, 0); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); move(1, 0); }
    };
    if (ring.mazeKey) document.removeEventListener('keydown', ring.mazeKey);
    ring.mazeKey = keyHandler;
    document.addEventListener('keydown', keyHandler);
  }

  /* 离线口令：只显示地点，口令不在屏幕上。
     v2 的"位移检测"在桌面端从未生效（调用时 video.videoWidth 还是 0，
     deviceorientation 桌面也不存在），8 秒后还会冒出一个"我已走到地点"按钮直接放行，
     实际上把扫码题做成了送分题。这里删掉整套假检测，不装作有。 */
  function renderScan(q) {
    ring.scanRoute = q.stops.slice();
    ring.scanStep = 0;
    renderScanStep(q);
  }

  function renderScanStep(q) {
    const area = $('r-question');
    const route = ring.scanRoute, step = ring.scanStep, stop = route[step];
    if (!stop) { nextQuestion(); return; }
    const multi = route.length > 1;
    const progress = multi
      ? `<div class="scan-route"><span>第 ${step + 1} / ${route.length} 站</span><div class="route-dots">${route.map((_, i) => `<i class="${i < step ? 'done' : i === step ? 'cur' : ''}"></i>`).join('')}</div></div>`
      : '';
    area.innerHTML = `${progress}
      <div class="qtext" style="font-size:22px">前往「${esc(stop.place)}」</div>
      <div class="qhint">口令不会显示在屏幕上，到现场看便签或二维码。</div>
      <div class="scan-box"><video class="scan-video" id="r-scan-video" autoplay muted playsinline></video><div class="scan-cover" id="r-scan-cover">正在打开摄像头…</div></div>
      <div class="answer-row"><input class="answer-input" id="r-scan-input" type="text" autocomplete="off" placeholder="输入现场口令"><button class="btn-go" id="r-scan-submit">确认</button></div>
      ${q.minStay ? `<div class="qhint">通过后需在原地停留 ${q.minStay} 秒</div>` : ''}`;

    const input = $('r-scan-input'), btn = $('r-scan-submit');
    const pass = () => {
      stopScan();
      if (q.minStay > 0) confirmStay(q, () => advanceScan(q));
      else advanceScan(q);
    };
    const submit = () => {
      if (ring.answered || !ring.active) return;
      if (!input.value.trim()) { toast('请输入口令'); return; }
      if (TaskEngine.norm(input.value) === TaskEngine.norm(stop.code)) {
        ring.answered = true; btn.disabled = true; toast('口令正确'); pass();
      } else {
        ring.errors++;
        input.classList.add('shake');
        setTimeout(() => { input.classList.remove('shake'); input.value = ''; }, 400);
        toast('口令不对，再看看便签');
        penalizeErrors();
      }
    };
    btn.addEventListener('click', submit);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    setTimeout(() => { if (input) input.focus(); }, 100);
    startScanner(stop, () => { if (!ring.answered && ring.active) { ring.answered = true; toast('扫码成功'); pass(); } });
  }

  function confirmStay(q, done) {
    const area = $('r-question');
    const sec = Math.max(1, q.minStay);
    area.innerHTML = `<div class="qtext">留在原地别动</div>
      <div class="stay-ring"><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="52" class="stay-track"/><circle cx="60" cy="60" r="52" class="stay-arc" id="r-stay-arc"/></svg><div class="stay-num" id="r-stay-num">${sec}</div></div>
      <div class="qhint">停留结束才算这一站完成</div>`;
    const arc = $('r-stay-arc'), num = $('r-stay-num');
    const C = 2 * Math.PI * 52;
    arc.style.strokeDasharray = C;
    let left = sec;
    clearInterval(ring.stayTimer);
    ring.stayTimer = setInterval(() => {
      left--;
      if (num) num.textContent = Math.max(0, left);
      arc.style.strokeDashoffset = C * (1 - (sec - left) / sec);
      if (left <= 0) { clearInterval(ring.stayTimer); ring.stayTimer = null; done(); }
    }, 1000);
  }

  function advanceScan(q) {
    if (ring.scanStep < ring.scanRoute.length - 1) {
      ring.scanStep++;
      // 必须复位 answered。原版只在 nextQuestion 里复位，于是第 1 站提交后
      // ring.answered 一直是 true，第 2 站的 submit()/扫码回调全部被"已作答"守卫挡掉，
      // 多地点路线根本走不完——用户被永久锁在响铃界面里。
      ring.answered = false;
      ring.qToken = (ring.qToken || 0) + 1;
      renderScanStep(q);
    }
    else { toast('全部地点完成'); nextQuestion(); }
  }

  function startScanner(stop, onCode) {
    const video = $('r-scan-video'), cover = $('r-scan-cover');
    const fail = (msg) => {
      if (cover) { cover.textContent = msg; cover.classList.remove('hide'); }
      if (video) video.classList.add('hide');
    };
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return fail('此环境没有摄像头接口，请手动输入便签上的口令');
    }
    // 有些环境 getUserMedia 既不成功也不失败（驱动卡住），3 秒没画面就给明确提示
    const watchdog = setTimeout(() => {
      if (ring.active && cover && !cover.classList.contains('hide')) {
        fail('摄像头未就绪，请手动输入便签上的口令');
      }
    }, 3000);
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then(stream => {
      clearTimeout(watchdog);
      if (!ring.active) { stream.getTracks().forEach(t => t.stop()); return; }
      ring.scanStream = stream;
      if (video) { video.srcObject = stream; video.play().catch(() => {}); }
      if (cover) cover.classList.add('hide');
      if (!window.BarcodeDetector) {
        if (cover) { cover.textContent = '此环境没有二维码解码器，请手动输入口令'; cover.classList.remove('hide'); }
        return;
      }
      const detector = new BarcodeDetector({ formats: ['qr_code', 'code_128'] });
      const loop = async () => {
        if (!ring.active || !$('r-scan-video')) return;
        try {
          const codes = await detector.detect(video);
          if (codes && codes.length && TaskEngine.norm(codes[0].rawValue || '') === TaskEngine.norm(stop.code)) { onCode(); return; }
        } catch (e) { /* 单帧识别失败继续 */ }
        ring.scanRaf = requestAnimationFrame(loop);
      };
      loop();
    }).catch(err => {
      clearTimeout(watchdog);
      fail('摄像头打不开（' + ((err && err.name) || '未知错误') + '），请手动输入口令');
    });
  }

  function stopScan() {
    if (ring.scanStream) { try { ring.scanStream.getTracks().forEach(t => t.stop()); } catch (e) {} ring.scanStream = null; }
    if (ring.scanRaf) { cancelAnimationFrame(ring.scanRaf); ring.scanRaf = null; }
  }

  function startCountdown() {
    clearInterval(ring.timer); ring.timer = null;
    const q = ring.questions[ring.idx];
    const limit = (ring.taskCfg && ring.taskCfg.timeLimit) || 0;
    const box = $('r-countdown');
    // 扫码题要走路，限时没有意义；无效题不参与计时
    if (!limit || !q || q.mode === 'invalid' || q.mode === 'scan') { box.classList.add('hide'); return; }
    box.classList.remove('hide');
    let remain = limit;
    const num = $('r-cd-num'), bar = $('r-cd-bar');
    num.textContent = remain; bar.style.width = '100%'; num.classList.remove('warn');
    ring.timer = setInterval(() => {
      remain--;
      num.textContent = Math.max(0, remain);
      num.classList.toggle('warn', remain <= 10);
      bar.style.width = Math.max(0, remain / limit * 100) + '%';
      if (remain > 0) return;
      clearInterval(ring.timer); ring.timer = null;
      ring.errors++;
      // 旧版无限加题：限时 10 秒的迷宫题可以让人永远出不来
      if (ring.extraAdded < TaskEngine.EXTRA_LIMIT) {
        ring.extraAdded++;
        ring.questions.push(TaskEngine.makeQuestion(ring.taskCfg));
        toast(`超时！加练一题（本次还剩 ${TaskEngine.EXTRA_LIMIT - ring.extraAdded} 次）`);
      } else {
        toast('超时，这题直接跳过');
      }
      ring.answered = true;
      setTimeout(nextQuestion, 900);
    }, 1000);
  }

  function submitAnswer() { const inp = $('r-ans'); if (inp) checkAnswer(inp.value, inp); }
  function checkAnswer(val, el) {
    if (!ring.active || ring.answered) return;   // 已作答/已结束，忽略重复提交
    const q = ring.questions[ring.idx];
    if (!q) return;
    if (TaskEngine.answerMatches(q, val)) {
      ring.answered = true;
      if (el) el.classList.add('ok');
      clearInterval(ring.timer); ring.timer = null;
      toast('答对了');
      setTimeout(nextQuestion, 420);
    } else {
      ring.errors++;
      if (el) {
        el.classList.add('shake');
        setTimeout(() => { el.classList.remove('shake'); if (el.tagName === 'INPUT') el.value = ''; }, 450);
      }
      toast('不对哦，再想想');
      penalizeErrors();
    }
  }

  function nextQuestion() {
    clearInterval(ring.timer); ring.timer = null;
    clearInterval(ring.stayTimer); ring.stayTimer = null;
    clearInterval(ring.recallTimer); ring.recallTimer = null;
    clearInterval(ring.tapTimer); ring.tapTimer = null;
    // 迷宫题的 keydown 监听器必须在这里摘掉。原版只在"题目区里没有迷宫"时才自清理，
    // 于是每做一道迷宫题就残留一个监听器；它们都绑在 document 上、都能改旧迷宫对象，
    // 旧迷宫走到终点就会直接调用 nextQuestion()，把当前这道题白白跳过去——防作弊形同虚设。
    if (ring.mazeKey) { document.removeEventListener('keydown', ring.mazeKey); ring.mazeKey = null; }
    stopSpeech(); stopScan();
    ring.qToken = (ring.qToken || 0) + 1;
    ring.answered = false;
    ring.idx++;
    if (ring.idx >= ring.questions.length) showDone(); else safeRenderQuestion();
  }

  function showDone() {
    stopRingMedia();
    ring.snoozeCount = 0;
    $('r-pbar').style.width = '100%';
    $('r-task-card').classList.add('hide');
    $('r-done').classList.remove('hide');
    const t = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    const cleanBonus = !ring.test && ring.errors === 0 && (ring.source === 'alarm' || ring.source === 'wake');
    $('r-done-sub').textContent = ring.test
      ? `测试完成，共 ${ring.questions.length} 关 · 失误 ${ring.errors} 次（测试模式不计入记录）`
      : `共闯 ${ring.questions.length} 关 · 失误 ${ring.errors} 次 · ${t} 解锁` + (cleanBonus ? ' · 零失误 +5 经验' : '');

    const isWake = ring.source === 'alarm' || ring.source === 'wake';
    const seconds = Math.max(1, Math.round((Date.now() - ring.startTime) / 1000));
    let raceInfo = null, petInfo = null;

    if (ring.test) {
      // 旧版这里记成了 habit + success，等于"点测试就刷 8 点经验"。
      // 测试必须完全无副作用。
      Store.log({ type: 'test', result: 'success', errors: ring.errors, test: true, source: 'test' });
    } else if (isWake) {
      Store.log({ type: 'wake', result: 'success', difficulty: ring.taskCfg.difficulty, errors: ring.errors, cheated: false, source: 'alarm' });
      if (D.settings.raceEnabled) Store.addRace(seconds, ring.errors, ring.taskCfg.difficulty);
      if (D.settings.petEnabled) petInfo = Store.petCare(true);
      const yb = Store.yesterdayBest();
      if (yb != null) raceInfo = { seconds, yesterday: yb, diff: seconds - yb };
    }

    const extras = $('r-done-extras');
    let html = '';
    if (!ring.test && isWake) {
      if (raceInfo) {
        const faster = raceInfo.diff < 0;
        html += `<div class="done-race">⚡ 本次 ${fmtSec(raceInfo.seconds)} · 昨天 ${fmtSec(raceInfo.yesterday)} · <b style="color:${faster ? 'var(--green)' : 'var(--orange)'}">${faster ? '快了 ' + fmtSec(-raceInfo.diff) : '慢了 ' + fmtSec(raceInfo.diff)}</b></div>`;
      } else if (D.settings.raceEnabled) {
        html += `<div class="done-race">⚡ 本次用时 ${fmtSec(seconds)}，明天来挑战自己</div>`;
      }
      if (petInfo && petInfo.evolved) html += `<div class="done-pet evolve">${petInfo.toArt} ${D.pet.name} 进化成了「${petInfo.toName}」！达到了 ${petInfo.level} 级</div>`;
      else if (petInfo && petInfo.leveled) html += `<div class="done-pet">⬆️ ${D.pet.name} 升到了 ${petInfo.level} 级，活力 ${petInfo.hp}/100</div>`;
      else if (petInfo && petInfo.revived) html += `<div class="done-pet evolve">💚 ${D.pet.name} 被你救回来了，活力 ${petInfo.hp}/100</div>`;
      else if (petInfo) html += `<div class="done-pet">💚 ${D.pet.name} 很开心，活力 ${petInfo.hp}/100</div>`;
      if (ring.adaptiveInfo && !ring.adaptiveInfo.disabled) html += `<div class="done-adapt">🎯 智能难度：${ring.adaptiveInfo.name}（${ring.adaptiveInfo.reason}）</div>`;
    }
    if (!ring.test && isWake && D.settings.dreamEnabled) {
      html += `<div class="dream-entry"><div class="de-title">🌙 醒来前，梦见了什么？<span>可选</span></div>
        <div class="de-moods">${Store.MOODS.map(m => `<button data-mood="${m.k}">${m.i} ${m.n}</button>`).join('')}</div>
        <textarea id="r-dream-input" class="dream-input" placeholder="记下这个梦，存进你的梦境手账…" maxlength="300"></textarea>
        <button class="btn btn-primary" id="r-dream-save" style="width:100%;height:44px;margin-top:8px">存入梦境手账</button></div>`;
    }
    extras.innerHTML = html;
    extras.classList.toggle('hide', !html);
    $('r-done').classList.toggle('has-extras', !!html);
    if (html && $('r-dream-save')) bindDreamEntry();

    const news = Store.checkAchievements();
    if (news.length) toast('解锁成就：' + news[0].name + ' ' + news[0].icon);
    renderHomeStats();
    if (desktop()) window.AlarmDesktop.send('ring:finished');
  }

  function fmtSec(s) {
    s = Math.max(0, Math.round(s));
    const m = Math.floor(s / 60), r = s % 60;
    return m > 0 ? m + '分' + (r ? r + '秒' : '') : r + '秒';
  }

  function bindDreamEntry() {
    let mood = 'calm';
    document.querySelectorAll('.de-moods button').forEach(b => b.addEventListener('click', () => {
      mood = b.dataset.mood;
      document.querySelectorAll('.de-moods button').forEach(x => x.classList.toggle('sel', x === b));
    }));
    $('r-dream-save').addEventListener('click', () => {
      const txt = $('r-dream-input').value;
      if (!txt.trim()) { toast('写点什么再存吧'); return; }
      Store.addDream(txt, mood);
      toast('已存入梦境手账 🌙');
      $('r-dream-input').value = '';
      $('r-dream-save').textContent = '已保存 ✓';
      $('r-dream-save').disabled = true;
    });
  }

  $('r-finish').addEventListener('click', () => {
    const source = ring.source, hid = pendingHabitId, pid = pendingPlanId, wasTest = ring.test;
    $('ring').classList.remove('show'); ring.active = false; stopRingMedia(); setAppInert(false);
    if (desktop()) window.AlarmDesktop.send('ring:finished');
    if (source === 'focus') finishFocusSession();
    else if (source === 'habit' && hid && !wasTest) {
      if (!D.habitLogs[hid]) D.habitLogs[hid] = {};
      D.habitLogs[hid][todayKey()] = true; Store.saveHabitLogs();
      const h = D.habits.find(x => x.id === hid);
      Store.log({ type: 'habit', result: 'success', habitId: hid, name: h ? h.name : '' });
      pendingHabitId = null; renderHabits(); renderHomeStats(); toast('验证通过，打卡成功 +8 经验');
    } else if (source === 'plan' && pid && !wasTest) {
      const p = D.plans.find(x => x.id === pid);
      if (p) { p.done = true; p.verified = true; Store.savePlans(); Store.log({ type: 'plan', result: 'success', text: p.text, verified: true }); }
      pendingPlanId = null; renderPlans(); renderHomeStats(); toast('验证通过，待办完成 +10 经验');
    }
  });

  /* 贪睡：有次数上限，且重新响铃由主进程负责（渲染层的 setTimeout 靠不住） */
  $('r-snooze').addEventListener('click', async () => {
    if (!ring.active) return;
    const max = Math.max(0, Number(D.settings.snoozeMax || 0));
    if (ring.snoozeCount >= max) { toast('贪睡次数已用完，只能完成任务'); return; }
    if (!desktop() || ring.test) { toast('当前模式不支持贪睡'); return; }
    // 先问主进程，主进程有一份独立的次数账本（写在 ring-pending.json 里）。
    // 只有主进程确认放行才收起界面——否则一旦主进程拒绝，界面已经关了，人就锁死了。
    let r = null;
    try { r = await window.AlarmDesktop.invoke('ring:snooze', D.settings.snoozeMin); }
    catch (e) { toast('贪睡失败：' + e.message); return; }
    if (!r || !r.ok) {
      toast(r && r.reason === 'limit' ? '贪睡次数已用完，只能完成任务' : '贪睡失败，请重试');
      if (r && r.reason === 'limit') updateSnoozeButton();
      return;
    }
    ring.snoozeCount++;
    if (typeof r.left === 'number') D.settings.snoozeMax = ring.snoozeCount + r.left;
    stopRingMedia();
    $('ring').classList.remove('show');
    ring.active = false;
    setAppInert(false);
    toast(`已贪睡 ${D.settings.snoozeMin} 分钟，还剩 ${Math.max(0, Math.max(0, Number(D.settings.snoozeMax || 0)) - ring.snoozeCount)} 次`);
  });

  /* 逃生阀：任何时候都能走，但必须如实记一次失败。
     旧版没有这条路，用户唯一的"退出"是强杀进程，而强杀又不留痕——两头都错。 */
  $('r-skip').addEventListener('click', () => {
    if (!ring.active) return;
    if (ring.test) { markCheat('测试中跳过'); return; }
    if (!confirm('跳过会记为一次失败：连击中断、不加经验、伙伴活力下降。确定跳过？')) return;
    markCheat('用户主动跳过任务');
  });

  // 放弃 / 被判定为作弊：结束当前响铃并如实记录
  function markCheat(reason) {
    if (!ring.active) return;
    ring.cheated = true;
    const src = ring.source;
    const type = { focus: 'focus', habit: 'habit', plan: 'plan' }[src] || 'wake';
    if (!ring.test) {
      Store.log({ type, result: 'fail', reason: reason || '中途放弃', cheated: true, source: src });
      if (D.settings.petEnabled && type === 'wake') {
        const res = Store.petCare(false);
        if (res && res.critical) setTimeout(() => toast('💔 ' + D.pet.name + ' 病得很重，连续早起可以救回来'), 600);
      }
    }
    pendingHabitId = null; pendingPlanId = null;
    stopRingMedia();
    ring.active = false;
    $('ring').classList.remove('show');
    setAppInert(false);
    if (desktop()) window.AlarmDesktop.send('ring:failed', reason || '');
    renderHomeStats();
    toast('已记录为失败，连击中断');
  }
  window.markRingCheat = markCheat;

  /* ==================== 首页统计 ==================== */
  function renderHomeStats() {
    const lv = Store.level();
    $('st-streak').innerHTML = Store.wakeStreak() + '<small> 天</small>';
    $('st-week').innerHTML = Store.weekCount('wake') + '<small> 次</small>';
    $('st-level').innerHTML = lv.level + '<small> 级</small>';
    // 首页宠物小徽标
    const badge = $('home-pet');
    if (badge) {
      if (!D.settings.petEnabled) { badge.classList.add('hide'); }
      else {
        badge.classList.remove('hide');
        const p = D.pet, mood = Store.petMood();
        const info = Store.petInfo();
        badge.innerHTML = `<span class="hp-emoji">${p.alive ? info.cur.art : MOOD_FACE.dead}</span><span class="hp-info"><b>${esc(p.name)} <em class="hp-lv">Lv.${info.level}</em></b><small>${p.alive ? info.cur.name + ' · ' + MOOD_TEXT[mood] : MOOD_TEXT[mood]}</small></span>`;
        badge.onclick = () => switchView('pet');
      }
    }
  }

  /* ==================== 习惯模块 ==================== */
  function habitStreak(id) {
    const log = D.habitLogs[id] || {};
    const d = new Date();
    if (!log[todayKey()]) d.setDate(d.getDate() - 1);
    let n = 0;
    while (log[dateKey(d)]) { n++; d.setDate(d.getDate() - 1); }
    return n;
  }
  function renderHabits() {
    const done = D.habits.filter(h => D.habitLogs[h.id] && D.habitLogs[h.id][todayKey()]).length;
    $('habit-count').textContent = D.habits.length + ' 项';
    const totalChecks = D.habits.reduce((s, h) => s + Object.values(D.habitLogs[h.id] || {}).filter(Boolean).length, 0);
    $('habit-summary').innerHTML = `<div class="hs"><div class="n">${done}/${D.habits.length}</div><div class="l">今日完成</div></div><div class="hs"><div class="n">${totalChecks}</div><div class="l">累计打卡</div></div><div class="hs"><div class="n">${D.habits.length ? Math.max(...D.habits.map(h => habitStreak(h.id))) : 0}</div><div class="l">最长连续</div></div>`;
    const list = $('habit-list');
    if (!D.habits.length) { list.innerHTML = '<div class="empty"><div class="emoji">✅</div><h3>还没有习惯</h3><p>添加喝水、阅读、运动等习惯，每天打卡积累改变</p></div>'; return; }
    list.innerHTML = D.habits.map((h) => {
      const isDone = !!(D.habitLogs[h.id] && D.habitLogs[h.id][todayKey()]);
      const st = habitStreak(h.id);
      return `<div class="habit ${isDone ? 'done' : ''}" data-id="${h.id}">
        <div class="hic">${h.icon || '💧'}</div>
        <div class="hmeta"><div class="hname">${esc(h.name)}</div><div class="hsub">${st > 0 ? `<span class="streak-flame">🔥 ${st} 天</span>` : '<span>今天开始</span>'}${h.remind ? `<span>· 提醒 ${h.remind}</span>` : ''}</div></div>
        <div class="hcheck" data-act="check">${isDone ? '✓' : ''}</div>
      </div>`;
    }).join('');
    list.querySelectorAll('.habit').forEach(el => {
      el.addEventListener('click', e => {
        const h = D.habits.find(x => x.id === el.dataset.id);
        if (e.target.closest('[data-act="check"]')) { toggleHabit(h); return; }
        openHabitEditor(h.id);
      });
    });
  }
  function toggleHabit(h) {
    if (!D.habitLogs[h.id]) D.habitLogs[h.id] = {};
    const k = todayKey();
    if (D.habitLogs[h.id][k]) {
      D.habitLogs[h.id][k] = false; Store.saveHabitLogs(); renderHabits(); toast('已取消打卡'); return;
    }
    if (h.verify) {
      // 需要完成任务才能打卡
      startRing('habit', { task: h.task, test: false, habitId: h.id });
      pendingHabitId = h.id;
      return;
    }
    D.habitLogs[h.id][k] = true;
    Store.saveHabitLogs();
    Store.log({ type: 'habit', result: 'success', habitId: h.id, name: h.name });
    renderHabits(); renderHomeStats(); toast('打卡成功 +8 经验');
  }
  let pendingHabitId = null;
  function buildHabitForm(h) {
    const remindOpts = ['', '07:00', '08:00', '12:00', '18:00', '21:00'];
    return `<div class="field"><label>习惯名称</label><input type="text" class="text-input" id="hf-name" value="${esc(h.name)}" placeholder="例如：喝 8 杯水" maxlength="16"></div>
      <div class="field"><label>图标</label><div class="seg" id="hf-icons">${['💧', '📚', '🏃', '🧘', '🥗', '💊'].map(ic => `<button type="button" data-ic="${ic}" class="${h.icon === ic ? 'sel' : ''}">${ic}</button>`).join('')}</div></div>
      <div class="field"><label>提醒时间（可选）</label><select class="text-input" id="hf-remind">${remindOpts.map(t => `<option value="${t}" ${h.remind === t ? 'selected' : ''}>${t || '不提醒'}</option>`).join('')}</select></div>
      <div class="check-row"><div><div class="t">打卡需完成任务</div><div class="d">勾选后，每天打卡要先完成一个小任务</div></div><div class="switch ${h.verify ? 'on' : ''}" id="hf-verify"><div class="knob"></div></div></div>
      <div class="field" id="hf-task-wrap"><label>验证任务</label><div class="type-grid" id="hf-task-type">${['math', 'tap', 'type', 'hold'].map(k => `<div class="type-opt ${h.task.type === k ? 'sel' : ''}" data-type="${k}" role="button" tabindex="0"><div class="ic">${TYPES[k].ic}</div><div class="nm">${TYPES[k].name}</div></div>`).join('')}</div></div>`;
  }
  function openHabitEditor(id) {
    editKind = 'habit'; editing = id || null;
    editDraft = id ? JSON.parse(JSON.stringify(D.habits.find(x => x.id === id))) : { id: 'h' + Date.now(), name: '', icon: '💧', remind: '', verify: false, task: { type: 'math', difficulty: 'easy', count: 1, timeLimit: 0 } };
    $('edit-title').innerHTML = `<span>${id ? '编辑' : '添加'}</span>习惯`;
    $('edit-body').innerHTML = buildHabitForm(editDraft);
    $('edit-delete').classList.toggle('hide', !id);
    $('hf-icons').querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
      editDraft.icon = b.dataset.ic; $('hf-icons').querySelectorAll('button').forEach(x => x.classList.toggle('sel', x === b));
    }));
    $('hf-verify').addEventListener('click', () => {
      editDraft.verify = !editDraft.verify;
      $('hf-verify').classList.toggle('on', editDraft.verify);
      $('hf-task-wrap').classList.toggle('hide', !editDraft.verify);
    });
    $('hf-task-wrap').classList.toggle('hide', !editDraft.verify);
    $('hf-task-type').querySelectorAll('[data-type]').forEach(el => el.addEventListener('click', () => {
      editDraft.task.type = el.dataset.type;
      $('hf-task-type').querySelectorAll('.type-opt').forEach(x => x.classList.toggle('sel', x === el));
    }));
    openMask('edit-mask');
  }
  function saveHabitEditor() {
    const h = editDraft;
    h.name = $('hf-name').value.trim();
    if (!h.name) { toast('请输入习惯名称'); return; }
    h.remind = $('hf-remind').value;
    if (editing) { const i = D.habits.findIndex(x => x.id === editing); if (i >= 0) D.habits[i] = h; }
    else D.habits.push(h);
    Store.saveHabits(); renderHabits(); closeMask('edit-mask'); toast('习惯已保存');
  }
  $('add-habit-btn').addEventListener('click', () => openHabitEditor(null));

  /* ==================== 专注模块 ==================== */
  let focusState = { minutes: 25, remain: 25 * 60, timer: null, running: false };
  const CIRC = 2 * Math.PI * 104;
  function updateFocusUI() {
    const total = focusState.minutes * 60, remain = focusState.remain;
    $('focus-time').textContent = pad(Math.floor(remain / 60)) + ':' + pad(remain % 60);
    $('focus-arc').style.strokeDashoffset = CIRC * (1 - remain / total);
    $('focus-label').textContent = focusState.running ? '专注中，别分心' : (remain < total ? '已暂停' : '准备开始');
    $('focus-start').textContent = focusState.running ? '暂停' : (remain < total ? '继续' : '开始专注');
    $('focus-abandon').classList.toggle('hide', !focusState.running && remain === total);
  }
  function tickFocus() {
    if (!focusState.running) return;
    focusState.remain--;
    if (focusState.remain <= 0) {
      focusState.running = false; clearInterval(focusState.timer);
      $('focus-label').textContent = '时间到！';
      toast('专注时间到，完成任务来确认');
      startRing('focus', { minutes: focusState.minutes, task: randomTaskConfig() });
      return;
    }
    updateFocusUI();
  }
  $('focus-presets').addEventListener('click', e => {
    const b = e.target.closest('button[data-m]'); if (!b) return;
    if (focusState.running) { toast('专注中不能切换时长'); return; }
    focusState.minutes = +b.dataset.m; focusState.remain = focusState.minutes * 60;
    $('focus-presets').querySelectorAll('button').forEach(x => x.classList.toggle('sel', x === b));
    updateFocusUI();
  });
  $('focus-start').addEventListener('click', () => {
    focusState.running = !focusState.running;
    if (focusState.running) focusState.timer = setInterval(tickFocus, 1000);
    else clearInterval(focusState.timer);
    updateFocusUI();
  });
  $('focus-abandon').addEventListener('click', () => {
    if (!confirm('放弃本次专注？将记录为失败。')) return;
    focusState.running = false; clearInterval(focusState.timer);
    focusState.remain = focusState.minutes * 60;
    Store.log({ type: 'focus', result: 'fail', reason: '主动放弃', minutes: 0 });
    updateFocusUI(); renderFocusStats(); toast('已放弃，本次不计入统计');
  });
  function finishFocusSession() {
    D.focus.push({ id: 'f' + Date.now(), date: todayKey(), minutes: focusState.minutes });
    Store.saveFocus();
    // 记录成功事件：加经验 + 写入历史（供"全面开花"等成就与统计使用）
    Store.log({ type: 'focus', result: 'success', minutes: focusState.minutes });
    focusState.remain = focusState.minutes * 60; focusState.running = false;
    updateFocusUI(); renderFocusStats(); renderHomeStats();
    toast('专注记录成功 +15 经验');
  }
  function renderFocusStats() {
    const total = D.focus.reduce((s, f) => s + f.minutes, 0);
    const today = D.focus.filter(f => f.date === todayKey()).reduce((s, f) => s + f.minutes, 0);
    $('focus-stats').innerHTML = `<div class="fs"><div class="n">${today}<small> 分</small></div><div class="l">今日专注</div></div><div class="fs"><div class="n">${D.focus.length}<small> 次</small></div><div class="l">累计次数</div></div><div class="fs"><div class="n">${total}<small> 分</small></div><div class="l">累计时长</div></div>`;
  }

  /* ==================== 计划模块 ==================== */
  function renderPlans() {
    const d = new Date();
    $('plan-date').textContent = `${d.getMonth() + 1}月${d.getDate()}日 · ${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]}`;
    const today = D.plans.filter(p => p.date === todayKey());
    const done = today.filter(p => p.done).length;
    $('plan-progress').innerHTML = `<div class="pp-top"><span>今日进度</span><span>${done} / ${today.length}</span></div><div class="pp-bar"><i style="width:${today.length ? done / today.length * 100 : 0}%"></i></div>`;
    const list = $('plan-list');
    if (!today.length) { list.innerHTML = '<div class="empty"><div class="emoji">▤</div><h3>今天还没有计划</h3><p>添加待办，重要的事可以设为"需完成任务才能划掉"</p></div>'; return; }
    list.innerHTML = today.map(p => `<div class="plan ${p.done ? 'done' : ''}" data-id="${p.id}">
      <div class="pcheck" data-act="check">${p.done ? '✓' : ''}</div>
      <div class="ptext">${esc(p.text)}${p.locked ? ' <span class="plock">🔒</span>' : ''}</div>
      <button class="pdel" data-act="del">×</button>
    </div>`).join('');
    list.querySelectorAll('.plan').forEach(el => el.addEventListener('click', e => {
      const p = D.plans.find(x => x.id === el.dataset.id);
      const act = e.target.closest('[data-act]');
      if (act && act.dataset.act === 'del') { D.plans = D.plans.filter(x => x.id !== p.id); Store.savePlans(); renderPlans(); return; }
      if (act && act.dataset.act === 'check') { togglePlan(p); return; }
      openPlanEditor(p.id);
    }));
  }
  function togglePlan(p) {
    if (p.done) { p.done = false; p.verified = false; Store.savePlans(); renderPlans(); return; }
    if (p.locked) {
      startRing('plan', { task: randomTaskConfig(), test: false });
      pendingPlanId = p.id;
      return;
    }
    p.done = true; p.verified = true; Store.savePlans();
    Store.log({ type: 'plan', result: 'success', text: p.text, verified: false });
    renderPlans(); renderHomeStats(); toast('完成一项 +10 经验');
  }
  let pendingPlanId = null;
  function openPlanEditor(id) {
    editKind = 'plan'; editing = id || null;
    editDraft = id ? JSON.parse(JSON.stringify(D.plans.find(x => x.id === id))) : { id: 'p' + Date.now(), text: '', date: todayKey(), done: false, locked: false, verified: false };
    $('edit-title').innerHTML = `<span>${id ? '编辑' : '添加'}</span>待办`;
    $('edit-body').innerHTML = `<div class="field"><label>待办内容</label><input type="text" class="text-input" id="pf-text" value="${esc(editDraft.text)}" placeholder="要做什么？" maxlength="40"></div>
      <div class="check-row"><div><div class="t">需完成任务才能划掉</div><div class="d">给重要的事加一道验证</div></div><div class="switch ${editDraft.locked ? 'on' : ''}" id="pf-locked"><div class="knob"></div></div></div>`;
    $('edit-delete').classList.toggle('hide', !id);
    $('pf-locked').addEventListener('click', () => { editDraft.locked = !editDraft.locked; $('pf-locked').classList.toggle('on', editDraft.locked); });
    openMask('edit-mask');
  }
  function savePlanEditor() {
    editDraft.text = $('pf-text').value.trim();
    if (!editDraft.text) { toast('请输入待办内容'); return; }
    if (editing) { const i = D.plans.findIndex(x => x.id === editing); if (i >= 0) D.plans[i] = editDraft; }
    else D.plans.push(editDraft);
    Store.savePlans(); renderPlans(); closeMask('edit-mask'); toast('已保存');
  }
  $('add-plan-btn').addEventListener('click', () => openPlanEditor(null));

  /* ==================== 虚拟生命 ==================== */
  const MOOD_FACE = { happy: '😄', ok: '🙂', weak: '😷', sick: '🤒', dead: '💀' };
  const MOOD_TEXT = { happy: '活力满满', ok: '状态不错', weak: '有点虚弱', sick: '生病了，快早起照顾它', dead: '已经离开' };
  const SPECIES_LABEL = { chick: '🐥 小鸡', cat: '🐱 猫', dog: '🐶 狗', dragon: '🐉 龙' };
  function renderPet() {
    if (!D.settings.petEnabled) {
      $('pet-view-body').innerHTML = '<div class="empty"><div class="emoji">🥚</div><h3>虚拟生命未开启</h3><p>在设置里打开「虚拟生命陪伴」，养一只小家伙陪你早起</p></div>';
      return;
    }
    const p = D.pet, mood = Store.petMood();
    if (!p.alive) {
      const chain = Store.petChain(), finalForm = chain[chain.length - 1];
      $('pet-view-body').innerHTML = `<div class="pet-dead">
        <div class="pet-big">${MOOD_FACE.dead}</div>
        <h2>${esc(p.name)} 离开了</h2>
        <p>它陪了你 ${p.fedDays} 天，到达 ${p.level || 1} 级、${esc((chain[p.form] || finalForm).name)}。生命只有一次，不能复活。</p>
        <div class="pet-adopt">
          <div class="field"><label>给它取个名字</label><input type="text" class="text-input" id="pa-name" value="小醒" maxlength="8"></div>
          <div class="field"><label>选择血脉（不同血脉进化成不同的伙伴）</label><div class="seg seg-species" id="pa-species">
            ${Object.keys(SPECIES_LABEL).map(k => `<button data-v="${k}" class="${k === 'chick' ? 'sel' : ''}">${SPECIES_LABEL[k]}</button>`).join('')}</div></div>
          <div class="species-preview" id="pa-preview"></div>
          <button class="btn btn-primary" id="pa-ok" style="width:100%;height:48px">领养新伙伴</button>
        </div></div>`;
      let sp = 'chick';
      const renderPreview = () => {
        const c = Store.PET_CHAINS[sp];
        $('pa-preview').innerHTML = `<div class="pv-label">进化路线</div><div class="pv-chain">${c.map(f => `<span class="pv-form">${f.art}<small>${f.name}</small></span>`).join('<i>›</i>')}</div>`;
      };
      renderPreview();
      $('pa-species').querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
        sp = b.dataset.v; $('pa-species').querySelectorAll('button').forEach(x => x.classList.toggle('sel', x === b));
        renderPreview();
      }));
      $('pa-ok').addEventListener('click', () => {
        Store.petAdopt($('pa-name').value.trim() || '小醒', sp);
        toast('一颗新的蛋来到了你身边 🥚'); renderPet(); renderHomeStats();
      });
      return;
    }
    const info = Store.petInfo();
    const hpColor = p.hp >= 70 ? 'var(--green)' : p.hp >= 40 ? 'var(--orange)' : 'var(--red)';
    const levelTitle = info.level < 3 ? '蛋' : info.level < 6 ? '幼年' : info.level < 12 ? '成长' : info.level < 20 ? '成熟' : '究极';
    // 进化链图鉴
    const chainHtml = info.chain.map((f, i) => {
      const reached = i <= info.form;
      const isCur = i === info.form;
      return `<div class="ev-node ${reached ? 'reached' : 'locked'} ${isCur ? 'current' : ''}">
        <div class="ev-art">${reached ? f.art : '❔'}</div>
        <div class="ev-name">${reached ? f.name : '???'}</div>
        <div class="ev-lv">${f.minLevel} 级</div>
        ${isCur ? '<div class="ev-tag">当前</div>' : ''}
      </div>`;
    }).join('<div class="ev-link"></div>');
    const tipText = info.isFinal
      ? `🏆 ${esc(p.name)} 已进化到最终形态「${info.cur.name}」，这是陪伴的顶点。`
      : `再升到 <b>${info.nextLevelAt} 级</b>就能进化成「${info.next.name}」${info.next.desc ? '· ' + info.next.desc : ''}。每天第一次按时完成任务即可升级。`;

    $('pet-view-body').innerHTML = `<div class="pet-stage mood-${mood}">
      <div class="pet-halo"></div>
      <div class="pet-level-badge">Lv.${info.level}</div>
      <div class="pet-big">${info.cur.art}</div>
      <div class="pet-face">${MOOD_FACE[mood]}</div>
    </div>
    <div class="pet-info">
      <div class="pet-name">${esc(p.name)} <span class="pet-stage-tag">${info.cur.name}</span></div>
      <div class="pet-mood">${MOOD_TEXT[mood]} · ${esc(info.cur.desc)}</div>
      <div class="pet-bars">
        <div class="pet-bar-row"><span>等级</span><div class="pb"><i style="width:${info.expPct}%;background:var(--primary)"></i></div><b>${info.expInLevel}/${info.expNeed}</b></div>
        <div class="pet-bar-row"><span>活力</span><div class="pb"><i style="width:${p.hp}%;background:${hpColor}"></i></div><b>${p.hp}</b></div>
      </div>
    </div>
    <div class="section-head" style="margin:24px 4px 12px"><h2>进化图鉴</h2><span class="count">${info.form + 1} / ${info.chain.length} 形态 · ${levelTitle}</span></div>
    <div class="evo-chain">${chainHtml}</div>
    <div class="pet-evo-tip">${tipText}</div>
    <div class="pet-tips">
      <div class="pet-tip-item"><span>📅</span><div><b>${p.fedDays} 天</b><small>被好好照顾</small></div></div>
      <div class="pet-tip-item"><span>🌅</span><div><b>${Store.wakeStreak()} 天</b><small>连续早起</small></div></div>
      <div class="pet-tip-item"><span>🎂</span><div><b>${p.born}</b><small>来到你身边</small></div></div>
    </div>
    <div class="pet-note">每天第一次按时完成任务，${esc(p.name)} 就升一级并积攒进化能量。赖床、跳过或中途放弃会让它生病掉活力；活力耗尽会重病，但连续早起可以把它救回来——惩罚有出口，才留得住人。</div>`;
  }

  /* ==================== 成长模块 ==================== */
  function renderGrowth() {
    const lv = Store.level(), achs = Store.getAchievements();
    $('level-card').innerHTML = `<div class="lc-top"><div class="lc-badge">${lv.level}</div><div><div class="lc-name">等级 ${lv.level} · ${lv.level < 3 ? '新手' : lv.level < 6 ? '进阶' : lv.level < 10 ? '高手' : '大师'}</div><div class="lc-xp">经验 ${lv.current} / ${lv.need}</div></div></div><div class="lc-bar"><i style="width:${lv.percent}%"></i></div><div class="lc-tip">再获得 ${lv.need - lv.current} 经验即可升级</div>`;
    $('ach-count').textContent = achs.filter(a => a.got).length + ' / ' + achs.length;
    $('ach-list').innerHTML = achs.map(a => `<div class="ach ${a.got ? 'got' : ''}"><div class="aic">${a.icon}</div><div class="anm">${a.name}</div><div class="ads">${a.desc}</div></div>`).join('');
    renderCalendar(); renderCharts();
    renderDreams(); renderRacePanel(); renderAdaptivePanel();
  }

  function renderDreams() {
    const box = $('dream-list'), count = $('dream-count');
    const list = D.dreams || [];
    count.textContent = list.length + ' 个';
    if (!list.length) { box.innerHTML = '<div class="empty small"><p>还没有梦境记录。完成任务后随手记下，日积月累就是一本私人梦境手账。</p></div>'; return; }
    const moodMap = {};
    Store.MOODS.forEach(m => moodMap[m.k] = m);
    box.innerHTML = list.map(d => {
      const m = moodMap[d.mood] || moodMap.calm;
      return `<div class="dream-item" data-id="${d.id}">
        <div class="di-mood">${m.i}</div>
        <div class="di-body"><div class="di-date">${d.date} ${d.time} · ${m.n}</div><div class="di-text">${esc(d.text)}</div></div>
        <button class="di-del" data-id="${d.id}">×</button>
      </div>`;
    }).join('');
    box.querySelectorAll('.di-del').forEach(b => b.addEventListener('click', () => {
      Store.deleteDream(b.dataset.id); renderDreams(); toast('已删除');
    }));
  }

  function renderRacePanel() {
    const box = $('race-panel');
    const races = D.races || [];
    if (!races.length) { box.innerHTML = '<div class="empty small"><p>还没有竞速记录。每次解锁都会计时，和「昨天的自己」比一比。</p></div>'; return; }
    const best = Store.bestRace(), yb = Store.yesterdayBest();
    const recent = races.slice(-10);
    const max = Math.max.apply(null, recent.map(r => r.seconds));
    box.innerHTML = `<div class="race-summary">
        <div class="rs"><div class="n">${fmtSec(best)}</div><div class="l">最快纪录</div></div>
        <div class="rs"><div class="n">${yb != null ? fmtSec(yb) : '—'}</div><div class="l">昨天最佳</div></div>
        <div class="rs"><div class="n">${races.length}</div><div class="l">累计竞速</div></div>
      </div>
      <div class="race-bars">${recent.map(r => `<div class="rb-wrap" title="${r.date} ${r.seconds}秒"><div class="rb" style="height:${Math.max(8, r.seconds / max * 100)}%"></div></div>`).join('')}</div>`;
  }

  function renderAdaptivePanel() {
    const box = $('adaptive-panel');
    if (!D.settings.adaptiveEnabled) { box.innerHTML = '<div class="empty small"><p>开启智能难度后，这里会根据你最近的表现推荐刚刚好的挑战强度。</p></div>'; return; }
    const s = Store.adaptiveSuggestion();
    const arrow = s.trend === 'up' ? '↗ 加码' : s.trend === 'down' ? '↘ 减压' : '→ 保持';
    box.innerHTML = `<div class="adaptive-card">
      <div class="ad-main"><div class="ad-label">当前建议难度</div><div class="ad-difficulty d-${s.key}">${s.name}</div><button class="ad-trend ${s.trend}" id="ad-apply" title="一键把建议难度「${s.name}」应用到所有闹钟">${arrow}</button></div>
      <div class="ad-reason">${s.reason}</div>
      <div class="ad-samples">基于最近 ${s.samples} 次闯关表现${s.score != null ? ' · 表现分 ' + s.score : ''}</div>
      <div class="ad-hint">点按「${arrow}」可一键把建议难度应用到所有闹钟；也可在编辑闹钟时单独选择「智能难度」自动跟随</div>
    </div>`;
    $('ad-apply').addEventListener('click', () => {
      if (!D.alarms.length) { toast('还没有闹钟可以应用'); return; }
      D.alarms.forEach(a => { a.task.difficulty = s.key; });
      persistAlarms(); renderAlarms();
      toast(`已把 ${D.alarms.length} 个闹钟难度设为「${s.name}」`);
    });
  }
  function renderCalendar() {
    const today = new Date();
    const cells = [];
    const start = new Date(today); start.setDate(today.getDate() - 34);
    const startDow = (start.getDay() + 6) % 7;
    for (let i = 0; i < startDow; i++) cells.push('<div class="cal-cell blank"></div>');
    for (let i = 0; i < 35; i++) {
      const d = new Date(start); d.setDate(start.getDate() + i);
      const k = dateKey(d);
      const wake = D.history.some(h => h.date === k && h.type === 'wake' && h.result === 'success');
      const habits = D.habits.filter(h => D.habitLogs[h.id] && D.habitLogs[h.id][k]).length;
      const focus = D.focus.some(f => f.date === k);
      const level = wake ? 3 : focus || habits >= 2 ? 2 : habits === 1 ? 1 : 0;
      const isToday = k === todayKey();
      cells.push(`<div class="cal-cell ${level ? 'l' + level : ''}" style="${isToday ? 'outline:2px solid var(--primary)' : ''}" title="${k}">${d.getDate()}</div>`);
    }
    $('calendar').innerHTML = `<div class="cal-head">${['一', '二', '三', '四', '五', '六', '日'].map(x => `<span>${x}</span>`).join('')}</div><div class="cal-grid">${cells.join('')}</div>`;
  }
  function renderCharts() {
    // 近 7 天任务完成柱状图
    const days = [], counts = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(); d.setDate(d.getDate() - i);
      days.push(['日', '一', '二', '三', '四', '五', '六'][d.getDay()]);
      counts.push(D.history.filter(h => h.date === dateKey(d) && h.result === 'success').length);
    }
    const max = Math.max(1, ...counts);
    $('charts').innerHTML = `
      <div class="chart-card"><h4>近 7 天完成次数</h4><div class="chart-bars">${days.map((d, i) => `<div class="chart-bar-wrap"><div class="chart-bar" style="height:${counts[i] / max * 100}%"></div><div class="chart-bar-lbl">${d}</div></div>`).join('')}</div></div>
      <div class="chart-card"><h4>数据总览</h4>
        <div class="metric-row"><span>成功完成任务</span><span class="mv">${D.history.filter(h => h.result === 'success').length} 次</span></div>
        <div class="metric-row"><span>失败 / 放弃</span><span class="mv">${D.history.filter(h => h.result === 'fail').length} 次</span></div>
        <div class="metric-row"><span>累计经验</span><span class="mv">${D.growth.xp} XP</span></div>
        <div class="metric-row"><span>习惯打卡</span><span class="mv">${Object.values(D.habitLogs).reduce((s, l) => s + Object.values(l).filter(Boolean).length, 0)} 次</span></div>
        <div class="metric-row"><span>专注总时长</span><span class="mv">${D.focus.reduce((s, f) => s + f.minutes, 0)} 分钟</span></div>
        <div class="metric-row"><span>已解锁成就</span><span class="mv">${D.growth.achievements.length} / ${Store.getAchievements().length}</span></div>
      </div>`;
  }

  /* ==================== 启动 ==================== */
  $('test-btn').addEventListener('click', () => {
    const a = D.alarms.find(x => x.enabled) || (function () { const f = freshAlarm(); f.task.count = 1; return f; })();
    startRing('alarm', { alarm: a, test: true });
  });
  document.addEventListener('click', () => TaskEngine.unlockAudio(), { once: true });

  // 无障碍：用 div 冒充的按钮也要能 Tab 聚焦、Enter/空格触发
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const t = e.target.closest && e.target.closest('[role="button"][tabindex]');
    if (t) { e.preventDefault(); t.click(); }
  });

  if (window.Notification && Notification.permission === 'default') {
    try { Notification.requestPermission(); } catch (e) {}
  }

  if (desktop()) {
    // 到点由主进程通知。渲染层被隐藏、被节流都不影响。
    window.AlarmDesktop.on('alarm:fire', (payload) => {
      const src = payload && payload.alarm;
      const a = (src && D.alarms.find(x => x.id === src.id)) || src;
      if (!a) return;
      // 主进程在"任务完成"时就放行了排队闹钟，此时这里可能还停在完成页。
      // 原版 startRing 见到 ring.active 就直接 return，于是第二个闹钟被静默吞掉。
      // 这里先把完成页正常收尾（结算习惯/待办/专注），再开始新的响铃。
      if (ring.active && !$('r-done').classList.contains('hide')) {
        try { $('r-finish').click(); } catch (e) { /* 收尾失败也不能吞掉闹钟 */ }
      }
      startRing('alarm', { alarm: a, lateSec: (payload && payload.lateSec) || 0 });
    });
    // 仅响一次的闹钟，响完自动停用
    window.AlarmDesktop.on('alarm:disable', (id) => {
      const a = D.alarms.find(x => x.id === id);
      if (a && a.enabled) {
        a.enabled = false; persistAlarms(); renderAlarms();
        toast('「' + (a.label || '闹钟') + '」是仅响一次，已自动关闭');
      }
    });

    // 顺序很重要：先同步闹钟表（主进程据此做 pending 恢复：贪睡重排程 / 立即补响 / 判定逃逸），
    // 再读 runtime:info。反过来的话，主进程可能还没恢复完就把"贪睡中"误判成逃逸。
    window.AlarmDesktop.send('alarms:sync', D.alarms);

    window.AlarmDesktop.invoke('runtime:info').then(info => {
      window.__runtime = info || {};
      // 只有主进程"刚启动"的那一次才可能是逃逸现场。
      // 渲染进程崩溃重载时主进程还活着、响铃状态是它自己维护的，
      // 原版这里无条件判失败，会把一次崩溃记成"你逃了"，还会留下一个锁死无法退出的程序。
      if (info && info.fresh && info.pending && D.settings.missPenalty !== false) {
        Store.log({ type: 'wake', result: 'fail', reason: '响铃期间程序被强行结束', cheated: true, source: 'crash' });
        if (D.settings.petEnabled) Store.petCare(false);
        renderHomeStats();
        setTimeout(() => toast('检测到上次响铃被强行中断，已记为失败'), 900);
      }
    }).catch(() => {});
  }

  Store.petTick();
  renderAlarms(); renderHomeStats(); renderHabits(); renderFocusStats(); renderPlans(); updateFocusUI(); renderPet();
  updateClock(); setInterval(updateClock, 1000);
})();
