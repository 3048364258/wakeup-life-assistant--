/* ==================== 统一数据层 ==================== */
/* 所有模块（闹钟/习惯/专注/计划/成长）共享此存储与积分系统。
   设计约束：
   - 所有写入都必须能在 localStorage 满时被发现（不再静默吞异常）。
   - 历史记录有上限并会被压缩，避免长期使用后全量遍历卡顿。
   - 测试模式（test:true）不产生任何经验与成就。
   - 密码不再存这里（迁移到主进程哈希），这里只负责清理历史遗留明文。 */
(function (global) {
  'use strict';

  const KEYS = {
    alarms: 'wa.alarms',
    habits: 'wa.habits',
    habitLogs: 'wa.habitLogs',
    focus: 'wa.focus',
    plans: 'wa.plans',
    growth: 'wa.growth',
    history: 'wa.history',
    settings: 'wa.settings',
    pet: 'wa.pet',
    dreams: 'wa.dreams',
    races: 'wa.races',
    legacyAlarms: 'taskAlarm.alarms',
    legacySettings: 'taskAlarm.settings',
    legacyStats: 'taskAlarm.stats'
  };

  const HISTORY_MAX = 3000;   // 约等于 2~3 年正常使用
  const PET_XP_PER_LEVEL = 30;

  let lastError = '';
  function load(key, def) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : def; }
    catch (e) { console.warn('读取失败', key, e); return def; }
  }
  function save(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); return true; }
    catch (e) {
      lastError = '存储写入失败：' + (e && e.name === 'QuotaExceededError' ? '本地存储已满' : e.message);
      console.error(lastError);
      if (typeof global.__onStorageError === 'function') global.__onStorageError(lastError);
      return false;
    }
  }

  const defaultSettings = {
    ringtone: 'classic', volume: 80,
    snooze: true, snoozeMin: 5, snoozeMax: 2,
    autoLaunch: false,
    petEnabled: true, dreamEnabled: true, raceEnabled: true, adaptiveEnabled: true,
    skipAllowed: true,     // 允许"跳过此题（记一次失误）"，作为逃生阀
    missPenalty: true      // 强杀/未完成是否记为失败
  };

  /* ---------------- 宠物 ---------------- */
  const PET_CHAINS = {
    chick: [
      { minLevel: 1, art: '🥚', name: '神秘蛋', desc: '一切从这颗蛋开始' },
      { minLevel: 3, art: '🐥', name: '小鸡', desc: '破壳啦，叽叽喳喳' },
      { minLevel: 6, art: '🐔', name: '母鸡', desc: '每天准时打鸣叫你起床' },
      { minLevel: 12, art: '🦅', name: '雄鹰', desc: '展翅高飞，目光锐利' },
      { minLevel: 20, art: '🦚', name: '凤凰', desc: '涅槃重生，晨光之神' }
    ],
    cat: [
      { minLevel: 1, art: '🥚', name: '神秘蛋', desc: '一切从这颗蛋开始' },
      { minLevel: 3, art: '🐱', name: '小猫', desc: '软乎乎的小奶猫' },
      { minLevel: 6, art: '🐈', name: '花猫', desc: '开始独自巡视领地' },
      { minLevel: 12, art: '🐅', name: '老虎', desc: '威风凛凛的丛林之王' },
      { minLevel: 20, art: '🦁', name: '狮王', desc: '草原之上的王者' }
    ],
    dog: [
      { minLevel: 1, art: '🥚', name: '神秘蛋', desc: '一切从这颗蛋开始' },
      { minLevel: 3, art: '🐶', name: '小狗', desc: '摇着尾巴迎接你' },
      { minLevel: 6, art: '🐕', name: '猎犬', desc: '忠诚又敏捷的伙伴' },
      { minLevel: 12, art: '🐺', name: '狼王', desc: '带领族群的头狼' },
      { minLevel: 20, art: '🌟', name: '银月狼神', desc: '传说中的月下狼神' }
    ],
    dragon: [
      { minLevel: 1, art: '🥚', name: '神秘蛋', desc: '一切从这颗蛋开始' },
      { minLevel: 3, art: '🦎', name: '幼蜥', desc: '刚孵化的小家伙' },
      { minLevel: 6, art: '🦖', name: '暴龙', desc: '体型惊人，气势十足' },
      { minLevel: 12, art: '🐉', name: '东方龙', desc: '腾云驾雾的神兽' },
      { minLevel: 20, art: '🐲', name: '黄金龙', desc: '传说中的终极形态' }
    ]
  };

  function todayStr() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function defaultPet(species) {
    return {
      alive: true, name: '小醒', species: species || 'chick',
      hp: 70, bond: 0, exp: 0, level: 1, form: 0, fedDays: 0,
      born: todayStr(), lastFeed: '', lastDecay: todayStr(), sickUntil: 0, diedAt: '',
      critical: false, criticalDays: 0
    };
  }
  function levelFromExp(exp) { return Math.floor(Math.max(0, exp) / PET_XP_PER_LEVEL) + 1; }
  function formFromLevel(species, level) {
    const chain = PET_CHAINS[species] || PET_CHAINS.chick;
    let idx = 0;
    chain.forEach((f, i) => { if (level >= f.minLevel) idx = i; });
    return idx;
  }

  /* ---------------- 迁移 ---------------- */
  /* 闹钟结构清洗：从 v2 迁移过来、或被手工改坏的备份里，闹钟可能缺 repeat / task 字段。
     原版直接 a.repeat.length、a.task.type，缺字段就是首屏白屏。 */
  function normalizeAlarm(a, i) {
    if (!a || typeof a !== 'object') return null;
    const time = /^\d{1,2}:\d{2}$/.test(String(a.time || '')) ? String(a.time) : '07:00';
    const t = (a.task && typeof a.task === 'object') ? a.task : {};
    const stops = Array.isArray(t.scanStops)
      ? t.scanStops.filter(s => s && typeof s === 'object').map(s => ({ place: String(s.place || ''), code: String(s.code || '') })).filter(s => s.place && s.code)
      : [];
    const repeat = Array.isArray(a.repeat) ? a.repeat.map(Number).filter(v => v >= 0 && v <= 6) : [];
    return {
      id: String(a.id || ('a' + Date.now() + '_' + i)),
      time,
      label: String(a.label == null ? '闹钟' : a.label).slice(0, 16),
      enabled: a.enabled !== false,
      repeat: [...new Set(repeat)],
      vibrate: !!a.vibrate,
      task: {
        type: String(t.type || 'math'),
        difficulty: String(t.difficulty || 'easy'),
        count: Math.max(1, Math.min(20, Number(t.count) || 1)),
        timeLimit: Math.max(0, Math.min(120, Number(t.timeLimit) || 0)),
        customQ: String(t.customQ || ''),
        customA: String(t.customA || ''),
        scanStops: stops,
        scanStay: Math.max(0, Math.min(30, Number(t.scanStay) || 0))
      }
    };
  }

  function migrate() {
    if (!localStorage.getItem(KEYS.alarms)) {
      const old = load(KEYS.legacyAlarms, null);
      if (old && old.length) save(KEYS.alarms, old);
    }
    if (!localStorage.getItem(KEYS.settings)) {
      const os = load(KEYS.legacySettings, {});
      save(KEYS.settings, Object.assign({}, defaultSettings, os));
    }
    if (!localStorage.getItem(KEYS.history)) {
      const st = load(KEYS.legacyStats, {});
      if (st && st.history && st.history.length) save(KEYS.history, st.history);
    }
  }

  /* ---------------- 等级 ---------------- */
  function xpForLevel(level) { return level * 100; }
  function levelInfo(growth) {
    let total = Math.max(0, growth.xp || 0), level = 1, need = xpForLevel(level);
    while (total >= need && level < 99) { total -= need; level++; need = xpForLevel(level); }
    return { level, current: total, need, percent: Math.min(100, Math.round(total / need * 100)) };
  }

  /* ---------------- 成就 ---------------- */
  const ACHIEVEMENTS = [
    { id: 'first_wake', icon: '🌅', name: '第一缕阳光', desc: '首次完成任务关掉闹钟', check: c => c.wake >= 1 },
    { id: 'wake7', icon: '🔥', name: '七日不倒', desc: '连续早起 7 天', check: c => c.maxStreak >= 7 },
    { id: 'wake30', icon: '👑', name: '月度达人', desc: '连续早起 30 天', check: c => c.maxStreak >= 30 },
    { id: 'hell', icon: '😈', name: '地狱征服者', desc: '完成一次地狱难度任务', check: c => c.hellDone >= 1 },
    { id: 'habit5', icon: '✅', name: '习惯养成', desc: '任一习惯连续打卡 5 天', check: c => c.maxHabitStreak >= 5 },
    { id: 'habit20', icon: '🏆', name: '习惯大师', desc: '累计完成 20 次习惯打卡', check: c => c.habitTotal >= 20 },
    { id: 'focus4', icon: '⏳', name: '专注一小时', desc: '累计专注满 60 分钟', check: c => c.focusMin >= 60 },
    { id: 'focus12', icon: '🧘', name: '心流大师', desc: '累计专注满 12 小时', check: c => c.focusMin >= 720 },
    { id: 'plan10', icon: '📋', name: '执行力', desc: '完成 10 项带验证的计划', check: c => c.planDone >= 10 },
    { id: 'nocheat', icon: '🛡️', name: '光明磊落', desc: '零作弊完成 20 次任务', check: c => c.cleanDone >= 20 },
    { id: 'level5', icon: '⭐', name: '成长新星', desc: '达到 5 级', check: c => c.level >= 5 },
    { id: 'allround', icon: '💎', name: '全面开花', desc: '四个模块各至少完成一次', check: c => c.modules >= 4 },
    { id: 'pet_hatch', icon: '🐥', name: '破壳而出', desc: '把伙伴养到 3 级（孵化）', check: c => c.petLevel >= 3 },
    { id: 'pet_evolve', icon: '🐅', name: '进化之路', desc: '伙伴进化到第 3 形态', check: c => c.petStage >= 2 },
    { id: 'pet_final', icon: '🦚', name: '终极形态', desc: '伙伴进化到最终形态（20 级）', check: c => c.petLevel >= 20 },
    { id: 'pet_perfect', icon: '💚', name: '满分照顾', desc: '伙伴活力达到 100', check: c => c.petHp >= 100 },
    { id: 'dream10', icon: '🌙', name: '梦游诗人', desc: '记录 10 个梦境', check: c => c.dreams >= 10 },
    { id: 'speed30', icon: '⚡', name: '闪电起床', desc: '30 秒内零失误完成任务解锁', check: c => c.bestCleanRace > 0 && c.bestCleanRace <= 30 }
  ];

  function longestRun(sortedDates) {
    let best = 0, cur = 0, prev = null;
    sortedDates.forEach(d => {
      const dt = new Date(d + 'T00:00:00');
      if (prev && Math.round((dt - prev) / 86400000) === 1) cur++; else cur = 1;
      best = Math.max(best, cur);
      prev = dt;
    });
    return best;
  }

  function buildContext(data) {
    const wakeDays = new Set(data.history.filter(h => h.type === 'wake' && h.result === 'success').map(h => h.date));
    const sorted = [...wakeDays].sort();
    let maxHabitStreak = 0;
    Object.keys(data.habitLogs).forEach(hid => {
      const ds = Object.keys(data.habitLogs[hid]).filter(d => data.habitLogs[hid][d]).sort();
      maxHabitStreak = Math.max(maxHabitStreak, longestRun(ds));
    });
    const modules = new Set(data.history.filter(h => h.result === 'success' && !h.test).map(h => h.type));
    return {
      wake: sorted.length,
      maxStreak: longestRun(sorted),
      hellDone: data.history.filter(h => h.difficulty === 'hell' && h.result === 'success' && !h.cheated).length,
      maxHabitStreak,
      habitTotal: Object.values(data.habitLogs).reduce((s, log) => s + Object.values(log).filter(Boolean).length, 0),
      focusMin: Math.round(data.focus.reduce((s, f) => s + (f.minutes || 0), 0)),
      planDone: data.plans.filter(p => p.done && p.verified).length,
      cleanDone: data.history.filter(h => h.result === 'success' && !h.cheated && !h.test).length,
      level: levelInfo(data.growth).level,
      modules: modules.size,
      petStage: data.pet ? formFromLevel(data.pet.species, levelFromExp(data.pet.exp || 0)) : 0,
      petLevel: data.pet ? levelFromExp(data.pet.exp || 0) : 0,
      petHp: data.pet ? data.pet.hp : 0,
      dreams: data.dreams ? data.dreams.length : 0,
      bestRace: data.races && data.races.length ? Math.min.apply(null, data.races.map(r => r.seconds)) : 0,
      // 只认零失误的最快纪录：原版 speed30 奖励"快"，等于鼓励乱猜秒过，与"把人叫醒"背道而驰
      bestCleanRace: data.races && data.races.length
        ? Math.min.apply(null, data.races.filter(r => Number(r.errors || 0) === 0).map(r => r.seconds).concat([Infinity]))
        : 0
    };
  }

  /* ---------------- Store ---------------- */
  const Store = {
    data: null,
    lastError: '',
    HISTORY_MAX,

    init() {
      migrate();
      this.data = {
        alarms: load(KEYS.alarms, []),
        habits: load(KEYS.habits, []),
        habitLogs: load(KEYS.habitLogs, {}),
        focus: load(KEYS.focus, []),
        plans: load(KEYS.plans, []),
        growth: load(KEYS.growth, { xp: 0, level: 1, achievements: [] }),
        history: load(KEYS.history, []),
        settings: Object.assign({}, defaultSettings, load(KEYS.settings, {})),
        pet: load(KEYS.pet, null) || defaultPet(),
        dreams: load(KEYS.dreams, []),
        races: load(KEYS.races, [])
      };
      // 结构清洗：任何来源的脏数据都在这里被规整，而不是留给渲染层崩溃
      this.data.alarms = (Array.isArray(this.data.alarms) ? this.data.alarms : []).map(normalizeAlarm).filter(Boolean);
      if (!Array.isArray(this.data.habits)) this.data.habits = [];
      if (!this.data.habitLogs || typeof this.data.habitLogs !== 'object' || Array.isArray(this.data.habitLogs)) this.data.habitLogs = {};
      if (!Array.isArray(this.data.focus)) this.data.focus = [];
      if (!Array.isArray(this.data.plans)) this.data.plans = [];
      if (!Array.isArray(this.data.dreams)) this.data.dreams = [];
      if (!Array.isArray(this.data.races)) this.data.races = [];
      if (!this.data.growth || typeof this.data.growth !== 'object') this.data.growth = { xp: 0, level: 1, achievements: [] };
      if (!Array.isArray(this.data.growth.achievements)) this.data.growth.achievements = [];
      // 历史遗留明文密码：交给主进程哈希后立刻从本地抹掉
      if (this.data.settings.password) {
        const legacy = this.data.settings.password;
        delete this.data.settings.password;
        this.saveSettings();
        if (global.AlarmDesktop && global.AlarmDesktop.invoke) global.AlarmDesktop.invoke('auth:set', legacy);
      }
      if (!Array.isArray(this.data.history)) this.data.history = [];

      const p = this.data.pet;
      if (p && p.exp == null) {
        p.exp = (p.bond || 0) * PET_XP_PER_LEVEL;
        p.level = levelFromExp(p.exp);
        p.form = formFromLevel(p.species, p.level);
        if (!PET_CHAINS[p.species]) p.species = 'chick';
        this.savePet();
      }
      this.prune();
      return this.data;
    },

    persist(part) {
      if (part) return save(KEYS[part], this.data[part]);
      let ok = true;
      Object.keys(KEYS).forEach(k => { if (this.data[k] !== undefined && !k.startsWith('legacy')) ok = save(KEYS[k], this.data[k]) && ok; });
      return ok;
    },
    saveAlarms() { return save(KEYS.alarms, this.data.alarms); },
    saveHabits() { return save(KEYS.habits, this.data.habits); },
    saveHabitLogs() { return save(KEYS.habitLogs, this.data.habitLogs); },
    saveFocus() { return save(KEYS.focus, this.data.focus); },
    savePlans() { return save(KEYS.plans, this.data.plans); },
    saveSettings() { return save(KEYS.settings, this.data.settings); },
    saveGrowth() { return save(KEYS.growth, this.data.growth); },
    saveHistory() { return save(KEYS.history, this.data.history); },
    savePet() { return save(KEYS.pet, this.data.pet); },
    saveDreams() { return save(KEYS.dreams, this.data.dreams); },
    saveRaces() { return save(KEYS.races, this.data.races); },

    reset() {
      Object.keys(KEYS).forEach(k => { try { localStorage.removeItem(KEYS[k]); } catch (e) {} });
      this.init();
    },

    /* 历史裁剪：超出上限时丢弃最旧的记录，保证遍历成本可控 */
    prune() {
      const h = this.data.history;
      if (h.length > HISTORY_MAX) this.data.history = h.slice(-HISTORY_MAX);
      if (this.data.dreams.length > 300) this.data.dreams.length = 300;
      if (this.data.races.length > 300) this.data.races = this.data.races.slice(-300);
      if (this.data.focus.length > 5000) this.data.focus = this.data.focus.slice(-5000);
    },

    addXP(amount, reason) {
      const g = this.data.growth;
      const before = levelInfo(g).level;
      g.xp = (g.xp || 0) + amount;
      g.level = levelInfo(g).level;
      this.saveGrowth();
      this.checkAchievements();
      return { gained: amount, leveled: g.level > before, level: g.level, reason };
    },

    /* 记录事件。test:true 的事件不产生经验、不计入成就（修复"测试响铃刷经验"） */
    log(entry) {
      entry = Object.assign({}, entry);
      entry.date = entry.date || todayStr();
      entry.time = entry.time || new Date().toTimeString().slice(0, 5);
      this.data.history.push(entry);
      this.prune();
      this.saveHistory();
      if (entry.result === 'success' && !entry.test) {
        const xpMap = { wake: 20, habit: 8, focus: 15, plan: 10 };
        let gained = xpMap[entry.type] || 5;
        // 零失误奖励：原版只要"做完"就拿满经验，乱猜蒙对与认真答对同价。
        // 早起任务零失误额外 +5，让"认真做"比"蒙过去"更划算。
        const clean = entry.type === 'wake' && !entry.cheated && Number(entry.errors || 0) === 0;
        if (clean) { gained += 5; entry.cleanBonus = 5; }
        this.addXP(gained, entry.type);
      } else {
        this.checkAchievements();
      }
      return entry;
    },

    checkAchievements() {
      if (!this.data.growth.achievements) this.data.growth.achievements = [];
      const ctx = buildContext(this.data);
      const got = this.data.growth.achievements;
      const news = [];
      ACHIEVEMENTS.forEach(a => {
        if (!got.includes(a.id) && a.check(ctx)) { got.push(a.id); news.push(a); }
      });
      if (news.length) this.saveGrowth();
      return news;
    },

    getAchievements() {
      const got = this.data.growth.achievements || [];
      return ACHIEVEMENTS.map(a => Object.assign({}, a, { got: got.includes(a.id) }));
    },

    level() { return levelInfo(this.data.growth); },

    /* 当前连续早起（今天没记录则从昨天算），与"历史最长"区分开 */
    wakeStreak() {
      const days = new Set(this.data.history.filter(h => h.type === 'wake' && h.result === 'success').map(h => h.date));
      const d = new Date();
      const key = x => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
      if (!days.has(key(d))) d.setDate(d.getDate() - 1);
      let n = 0, guard = 0;
      while (days.has(key(d)) && guard++ < 3650) { n++; d.setDate(d.getDate() - 1); }
      return n;
    },

    weekCount(type) {
      const now = new Date();
      const monday = new Date(now);
      monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
      monday.setHours(0, 0, 0, 0);
      return this.data.history.filter(h => h.type === type && h.result === 'success' && !h.test && new Date(h.date + 'T00:00:00') >= monday).length;
    },

    /* ---------------- 宠物 ---------------- */
    PET_CHAINS, PET_XP_PER_LEVEL,
    petChain() { return PET_CHAINS[(this.data.pet && this.data.pet.species) || 'chick'] || PET_CHAINS.chick; },

    petInfo() {
      const p = this.data.pet;
      if (!p) return null;
      const chain = PET_CHAINS[p.species] || PET_CHAINS.chick;
      const level = levelFromExp(p.exp || 0);
      const form = formFromLevel(p.species, level);
      const cur = chain[form];
      const next = chain[form + 1] || null;
      const expInLevel = (p.exp || 0) - (level - 1) * PET_XP_PER_LEVEL;
      return {
        level, form, cur, next,
        exp: p.exp || 0, expInLevel,
        expNeed: PET_XP_PER_LEVEL,
        expPct: Math.min(100, Math.round(expInLevel / PET_XP_PER_LEVEL * 100)),
        nextLevelAt: next ? next.minLevel : null,
        isFinal: !next,
        chain
      };
    },

    /* 成功照顾；失败改为"重病"而不是永久死亡——惩罚要有出口才留得住用户 */
    petCare(success) {
      const p = this.data.pet;
      if (!p) return null;
      const today = todayStr();
      if (success) {
        const firstToday = p.lastFeed !== today;
        const wasCritical = p.hp <= 0 || p.critical;
        p.hp = Math.min(100, p.hp + (firstToday ? 14 : 6));
        let gained;
        if (firstToday) {
          p.bond += 1; p.fedDays += 1; p.lastFeed = today;
          gained = PET_XP_PER_LEVEL;
        } else {
          gained = 8;
        }
        const beforeLevel = levelFromExp(p.exp || 0);
        const beforeForm = formFromLevel(p.species, beforeLevel);
        p.exp = (p.exp || 0) + gained;
        p.level = levelFromExp(p.exp);
        p.form = formFromLevel(p.species, p.level);
        p.sickUntil = 0;
        if (wasCritical && p.hp >= 45) { p.critical = false; p.criticalDays = 0; }
        else if (wasCritical) { p.criticalDays = (p.criticalDays || 0) + 1; }
        this.savePet();
        this.checkAchievements();
        const chain = PET_CHAINS[p.species] || PET_CHAINS.chick;
        return {
          ok: true, evolved: p.form > beforeForm, leveled: p.level > beforeLevel,
          revived: wasCritical, gained,
          level: p.level, form: p.form, hp: p.hp,
          fromName: chain[beforeForm].name, toName: chain[p.form].name, toArt: chain[p.form].art
        };
      }
      p.hp = Math.max(0, p.hp - 26);
      p.sickUntil = Date.now() + 24 * 3600 * 1000;
      if (p.hp <= 0) { p.critical = true; p.criticalDays = (p.criticalDays || 0) + 1; }
      this.savePet();
      return { ok: false, critical: !!p.critical, hp: p.hp };
    },

    petTick() {
      const p = this.data.pet;
      if (!p) return;
      const today = todayStr();
      if (p.lastDecay === today) return;
      const gap = Math.max(0, Math.round((new Date(today + 'T00:00:00') - new Date(p.lastDecay + 'T00:00:00')) / 86400000));
      if (gap >= 2) {
        p.hp = Math.max(0, p.hp - (gap - 1) * 6);
        if (p.hp <= 0) { p.critical = true; }
      }
      p.lastDecay = today;
      this.savePet();
    },

    petAdopt(name, species) {
      const p = defaultPet(species);
      if (name) p.name = String(name).slice(0, 8);
      this.data.pet = p;
      this.savePet();
      return p;
    },

    petMood() {
      const p = this.data.pet;
      if (!p) return 'ok';
      if (p.hp <= 0) return 'sick';
      if (Date.now() < (p.sickUntil || 0)) return 'sick';
      if (p.hp >= 75) return 'happy';
      if (p.hp >= 45) return 'ok';
      return 'weak';
    },

    /* ---------------- 梦境 ---------------- */
    MOODS: [{ k: 'calm', n: '平静', i: '🌙' }, { k: 'happy', n: '开心', i: '✨' }, { k: 'weird', n: '离奇', i: '🌀' }, { k: 'scary', n: '惊险', i: '⚡' }],
    addDream(text, mood) {
      const t = String(text || '').trim();
      if (!t) return null;
      const d = {
        id: 'd' + Date.now() + Math.floor(Math.random() * 1000),
        date: todayStr(), time: new Date().toTimeString().slice(0, 5),
        text: t.slice(0, 300), mood: mood || 'calm'
      };
      this.data.dreams.unshift(d);
      if (this.data.dreams.length > 300) this.data.dreams.length = 300;
      this.saveDreams();
      this.checkAchievements();
      return d;
    },
    deleteDream(id) {
      this.data.dreams = this.data.dreams.filter(d => d.id !== id);
      this.saveDreams();
    },

    /* ---------------- 竞速 ---------------- */
    addRace(seconds, errors, difficulty) {
      if (!isFinite(seconds)) return;
      this.data.races.push({
        date: todayStr(), time: new Date().toTimeString().slice(0, 5),
        seconds: Math.max(1, Math.round(seconds)), errors: errors || 0, difficulty: difficulty || ''
      });
      if (this.data.races.length > 300) this.data.races = this.data.races.slice(-300);
      this.saveRaces();
    },
    yesterdayBest() {
      const y = new Date(); y.setDate(y.getDate() - 1);
      const key = y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0');
      const rs = this.data.races.filter(r => r.date === key);
      return rs.length ? Math.min.apply(null, rs.map(r => r.seconds)) : null;
    },
    bestRace() {
      return this.data.races.length ? Math.min.apply(null, this.data.races.map(r => r.seconds)) : null;
    },

    /* ---------------- 自适应难度 ---------------- */
    /* 关闭开关时返回 disabled，调用方必须回退到固定难度（修复"开关是摆设"） */
    adaptiveSuggestion() {
      if (this.data.settings.adaptiveEnabled === false) {
        return { key: 'medium', name: '中等', reason: '智能难度已关闭，使用固定强度', trend: 'steady', samples: 0, disabled: true };
      }
      const recent = this.data.history.filter(h => h.type === 'wake' && !h.test).slice(-7);
      const order = ['easy', 'medium', 'hard', 'hell'];
      const names = { easy: '简单', medium: '中等', hard: '困难', hell: '地狱' };
      if (recent.length < 3) {
        return { key: 'easy', name: '简单', reason: '数据积累中，先从小目标开始', trend: 'steady', samples: recent.length, score: 0 };
      }
      let score = 0;
      recent.forEach(h => {
        if (h.result !== 'success' || h.cheated) { score -= 2; return; }
        const err = h.errors || 0;
        if (err === 0) score += 1; else if (err <= 2) score += 0.4; else score -= 0.5;
        const race = this.data.races.filter(r => r.date === h.date).sort((a, b) => a.seconds - b.seconds)[0];
        if (race && race.seconds <= 45) score += 0.6;
        else if (race && race.seconds > 150) score -= 0.4;
      });
      const last = recent[recent.length - 1];
      if (last && last.result === 'fail') score -= 1.5;

      let idx = 1;
      if (score >= 5) idx = 3; else if (score >= 2.5) idx = 2; else if (score >= 0) idx = 1; else idx = 0;
      const trend = idx >= 2 && score >= 2.5 ? 'up' : idx <= 1 && score < 0 ? 'down' : 'steady';
      return {
        key: order[idx], name: names[order[idx]],
        reason: trend === 'up' ? '你最近又快又稳，是时候加点挑战了'
          : trend === 'down' ? '最近有点吃力，先把节奏调轻松些'
            : '状态稳定，保持当前强度就好',
        trend, samples: recent.length, score: Math.round(score * 10) / 10, disabled: false
      };
    },

    /* ---------------- 备份 ---------------- */
    exportAll() {
      const payload = { app: 'wakeup-life-assistant', version: 3, exportedAt: new Date().toISOString(), data: {} };
      Object.keys(KEYS).filter(k => !k.startsWith('legacy')).forEach(k => {
        if (this.data[k] !== undefined) payload.data[k] = this.data[k];
      });
      // 密码不在备份里，避免备份文件泄露凭据
      if (payload.data.settings) { const s = Object.assign({}, payload.data.settings); delete s.password; payload.data.settings = s; }
      return JSON.stringify(payload, null, 2);
    },

    importAll(text) {
      let obj;
      try { obj = JSON.parse(text); } catch (e) { return { ok: false, error: '不是合法的 JSON 文件' }; }
      if (!obj || obj.app !== 'wakeup-life-assistant' || !obj.data) return { ok: false, error: '不是本程序的备份文件' };
      const d = obj.data;
      // 逐项做类型校验。原版直接覆盖，导入一个字段类型不对的备份就会让整个界面崩掉。
      const isArr = v => Array.isArray(v);
      const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
      const guards = {
        alarms: isArr, habits: isArr, habitLogs: isObj, focus: isArr, plans: isArr,
        growth: isObj, history: isArr, settings: isObj, pet: isObj, dreams: isArr, races: isArr
      };
      const rejected = Object.keys(guards).filter(k => d[k] !== undefined && !guards[k](d[k]));
      if (rejected.length) return { ok: false, error: '备份字段类型不对：' + rejected.join('、') };
      Object.keys(guards).forEach(k => { if (d[k] !== undefined) this.data[k] = d[k]; });
      this.data.alarms = (this.data.alarms || []).map(normalizeAlarm).filter(Boolean);
      if (!Array.isArray(this.data.growth.achievements)) this.data.growth.achievements = [];
      this.data.settings = Object.assign({}, defaultSettings, this.data.settings || {});
      delete this.data.settings.password;
      this.prune();
      this.persist();
      return { ok: true };
    }
  };

  global.Store = Store;
  global.ACHIEVEMENTS = ACHIEVEMENTS;
})(window);
