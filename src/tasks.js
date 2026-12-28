/* ==================== 任务引擎 ==================== */
/* 生成题目、校验答案、播放铃声。
   设计原则（v3 重构重点）：
   1. 屏幕上不得出现答案。所有"照着抄"的题型都已改造。
   2. 不存在任何"点一下就算过"的旁路（旧版扫码题的位移检测是假的，已删除）。
   3. 超时惩罚有上限，不会把用户锁死在界面里。
   4. 语音朗读题在桌面端不可用（Electron 没有 Chromium 的语音服务密钥），已移除，
      而不是降级成"把答案显示出来让你抄"。 */
(function (global) {
  'use strict';

  const rnd = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
  const pick = arr => arr[rnd(0, arr.length - 1)];
  const shuffle = arr => {
    for (let i = arr.length - 1; i > 0; i--) { const j = rnd(0, i);[arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // 严格归一：去空白、全角转半角、大小写
  const norm = s => String(s == null ? '' : s)
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, '')
    .toLowerCase();
  // 宽松归一：再额外去掉标点，用于自定义问答（"是的。"与"是的"应判对）
  const normLoose = s => norm(s).replace(/[，。、；：！？""''（）()《》·—\-~,.!?;:'"()\[\]]/g, '');

  const TYPES = {
    math: { ic: '🧮', name: '数学计算', desc: '答对算式' },
    tap: { ic: '👆', name: '连续点击', desc: '点够次数' },
    memory: { ic: '🧠', name: '记忆序列', desc: '记住高亮顺序' },
    type: { ic: '⌨️', name: '记忆复述', desc: '看几秒后凭记忆输入' },
    custom: { ic: '✍️', name: '自定义问答', desc: '自己出题' },
    hold: { ic: '💪', name: '长按蓄力', desc: '按住不松手' },
    maze: { ic: '🌀', name: '迷宫逃脱', desc: '走出迷宫' },
    scan: { ic: '📷', name: '离线口令', desc: '到指定地点取口令' }
  };

  const DIFFS = {
    easy: { n: '简单', mathMax: 20, ops: ['+', '-'], tap: 12, memLen: 3, recallLen: 2, revealMs: 4000, holdMs: 2000, maze: 5 },
    medium: { n: '中等', mathMax: 50, ops: ['+', '-', '×'], tap: 20, memLen: 4, recallLen: 3, revealMs: 3000, holdMs: 3500, maze: 7 },
    hard: { n: '困难', mathMax: 99, ops: ['+', '-', '×', '÷'], tap: 30, memLen: 5, recallLen: 4, revealMs: 2200, holdMs: 5000, maze: 9 },
    hell: { n: '地狱', mathMax: 999, ops: ['+', '-', '×', '÷', '²'], tap: 40, memLen: 6, recallLen: 6, revealMs: 1600, holdMs: 7000, maze: 11 }
  };
  const DIFF_KEYS = ['easy', 'medium', 'hard', 'hell'];
  const EXTRA_LIMIT = 3;          // 超时最多加练 3 题，之后不再加，避免无限循环

  const WORD_POOL = {
    2: ['起床', '晨跑', '喝水', '刷牙', '读书', '早睡', '加油', '清醒', '拉开', '窗帘'],
    3: ['新的一天', '按时吃饭', '保持热爱', '行动力强', '早睡早起'],
    4: ['今天也要努力', '自律给我自由', '坚持就是胜利', '一日之计在于晨'],
    6: ['新的一天从早起开始', '行动胜于一切空想', '保持热爱奔赴山海', '努力的人总是幸运']
  };

  function makeChoices(ans) {
    const set = new Set([ans]);
    let guard = 0;
    while (set.size < 4 && guard++ < 300) {
      const delta = rnd(-9, 9);
      const v = ans + delta;
      if (v >= 0 && v !== ans) set.add(v);
    }
    let pad = 1;
    while (set.size < 4) { set.add(ans + 100 + pad); pad++; }
    return shuffle([...set]);
  }

  /* ---------------- 出题 ---------------- */
  function makeQuestion(task) {
    const cfg = DIFFS[task.difficulty] || DIFFS.easy;
    switch (task.type) {
      case 'tap': {
        // 原版目标数固定（简单恒为 12），点几天就形成肌肉记忆，闭着眼也能点完。
        // 目标数随机化 + 最短耗时门槛，让"无意识连点"过不了关。
        const base = cfg.tap;
        const target = base + rnd(0, Math.max(2, Math.round(base * 0.25)));
        const minMs = Math.max(5000, Math.round(base * 550));
        return { kind: 'tap', mode: 'tap', target, minMs, hint: `点够 ${target} 次，且全程不少于 ${Math.round(minMs / 1000)} 秒` };
      }

      case 'memory': {
        const seq = shuffle(Array.from({ length: cfg.memLen }, (_, i) => i));
        return { kind: 'memory', mode: 'memory', seq, hint: '记住高亮顺序，再依次点回来（错一步要重来）' };
      }

      case 'type': {
        const len = cfg.recallLen;
        const bucket = WORD_POOL[len] ? len : (len <= 2 ? 2 : len <= 3 ? 3 : len <= 4 ? 4 : 6);
        const text = pick(WORD_POOL[bucket]);
        return {
          kind: 'type', mode: 'recall', text,
          answer: text, revealMs: cfg.revealMs,
          hint: `只有 ${(cfg.revealMs / 1000).toFixed(1)} 秒记忆时间，之后要凭记忆打出来`
        };
      }

      case 'custom':
        if (!task.customQ || !task.customA) {
          return { kind: 'custom', mode: 'invalid', text: '这个闹钟的自定义题目没有设置完整', hint: '回主界面编辑该闹钟，填写问题与答案' };
        }
        return { kind: 'custom', mode: 'input', text: task.customQ, answer: task.customA, loose: true, hint: '输入你设定的答案' };

      case 'hold':
        return { kind: 'hold', mode: 'hold', needMs: cfg.holdMs, hint: '按住按钮不松手，直到进度满格' };

      case 'maze':
        return Object.assign({ kind: 'maze', mode: 'maze', hint: '用方向键或方向按钮走到终点' }, makeMaze(cfg.maze));

      case 'scan': {
        const stops = (task.scanStops || []).filter(s => s && s.place && s.code);
        if (!stops.length) {
          return { kind: 'scan', mode: 'invalid', text: '这个闹钟没有配置有效的地点口令', hint: '回主界面编辑该闹钟，填写地点与口令' };
        }
        return {
          kind: 'scan', mode: 'scan',
          stops: stops.map(s => ({ place: String(s.place), code: String(s.code) })),
          minStay: Math.max(0, Number(task.scanStay) || 0),
          hint: stops.length > 1 ? `依次前往 ${stops.length} 个地点，输入各自的口令` : '前往该地点，输入便签上的口令'
        };
      }

      case 'math':
      default: {
        const op = pick(cfg.ops);
        if (task.difficulty === 'easy') {
          let a = rnd(1, cfg.mathMax), b = rnd(1, cfg.mathMax);
          if (op === '-' && a < b) { const t = a; a = b; b = t; }
          const ans = op === '+' ? a + b : a - b;
          return { kind: 'math', mode: 'choice', text: `${a} ${op} ${b} = ?`, choices: makeChoices(ans), answer: String(ans), hint: '选出正确答案' };
        }
        let a, b, ans, label;
        if (op === '÷') { ans = rnd(2, 12); b = rnd(2, 12); a = ans * b; label = `${a} ÷ ${b} = ?`; }
        else if (op === '×') { a = rnd(2, task.difficulty === 'hell' ? 20 : 12); b = rnd(2, task.difficulty === 'hell' ? 12 : 9); ans = a * b; label = `${a} × ${b} = ?`; }
        else if (op === '²') { a = rnd(3, 15); ans = a * a; label = `${a}² = ?`; }
        else if (op === '+') { a = rnd(10, cfg.mathMax); b = rnd(10, cfg.mathMax); ans = a + b; label = `${a} + ${b} = ?`; }
        else { a = rnd(Math.floor(cfg.mathMax / 2), cfg.mathMax); b = rnd(1, a); ans = a - b; label = `${a} - ${b} = ?`; }
        return { kind: 'math', mode: 'input', text: label, answer: String(ans), hint: '输入答案后提交' };
      }
    }
  }

  /* ---------------- 迷宫（DFS 回溯，保证起点到终点连通） ---------------- */
  function makeMaze(size) {
    size = Math.max(5, size | 0);
    if (size % 2 === 0) size++;
    const H = size, W = size;
    const grid = Array.from({ length: H }, () => Array(W).fill(1));
    const start = { x: 1, y: 1 };
    grid[1][1] = 0;
    const stack = [start];
    const dirs = [[0, -2], [2, 0], [0, 2], [-2, 0]];
    while (stack.length) {
      const cur = stack[stack.length - 1];
      const opts = shuffle(dirs.slice())
        .map(([dx, dy]) => [cur.x + dx, cur.y + dy, dx, dy])
        .filter(([nx, ny]) => nx > 0 && ny > 0 && nx < W - 1 && ny < H - 1 && grid[ny][nx] === 1);
      if (!opts.length) { stack.pop(); continue; }
      const [nx, ny, dx, dy] = opts[0];
      grid[ny - dy / 2][nx - dx / 2] = 0;
      grid[ny][nx] = 0;
      stack.push({ x: nx, y: ny });
    }
    const gx = W - 2, gy = H - 2;
    grid[gy][gx] = 2;
    return { grid, player: { x: 1, y: 1 }, goal: { x: gx, y: gy } };
  }

  /* ---------------- 判定 ---------------- */
  function answerMatches(q, input) {
    if (!q) return false;
    const a = q.loose ? normLoose(q.answer) : norm(q.answer);
    const b = q.loose ? normLoose(input) : norm(input);
    if (!b) return false;
    return a === b;
  }

  /* ---------------- 声音 ---------------- */
  let audioCtx = null, ringTimer = null;
  function getCtx() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }
  function beep(freq, dur, type, vol, when) {
    try {
      const c = getCtx(), t = c.currentTime + (when || 0);
      const o = c.createOscillator(), g = c.createGain();
      o.type = type || 'sine';
      o.frequency.setValueAtTime(freq, t);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(vol, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(c.destination);
      o.start(t); o.stop(t + dur + 0.05);
    } catch (e) { /* 音频失败不影响任务 */ }
  }
  const PATTERNS = {
    classic: [[660, 0.22, 'sine'], [0, 0.1], [660, 0.22, 'sine'], [0, 0.1], [880, 0.36, 'sine'], [0, 0.5]],
    chime: [[1046, 0.16, 'sine'], [1318, 0.16, 'sine'], [1568, 0.34, 'sine'], [0, 0.55]],
    alarm: [[880, 0.14, 'square'], [660, 0.14, 'square'], [880, 0.14, 'square'], [660, 0.14, 'square'], [0, 0.3]]
  };
  function playRingtone(settings, onVibrate) {
    stopRingtone();
    const pat = PATTERNS[settings.ringtone] || PATTERNS.classic;
    const vol = Math.max(0.02, Math.min(0.9, settings.volume / 100 * 0.5));
    const cycle = () => {
      let t = 0;
      pat.forEach(([f, d, ty]) => { if (f) beep(f, d, ty || 'sine', vol, t); t += d; });
      // 桌面端没有振动马达，navigator.vibrate 存在但会报 "Blocked call"，
      // 只在真的有触摸设备时调用，避免控制台噪音
      if (onVibrate && navigator.vibrate && (navigator.maxTouchPoints || 0) > 0) {
        try { navigator.vibrate([220, 120, 220]); } catch (e) {}
      }
    };
    cycle();
    const total = pat.reduce((s, x) => s + x[1], 0);
    ringTimer = setInterval(cycle, Math.max(1, total) * 1000);
  }
  function playPreview(settings) {
    const pat = PATTERNS[settings.ringtone] || PATTERNS.classic;
    let t = 0;
    pat.forEach(([f, d, ty]) => { if (f) beep(f, d, ty || 'sine', Math.max(0.02, settings.volume / 100 * 0.4), t); t += d; });
  }
  function stopRingtone() { if (ringTimer) { clearInterval(ringTimer); ringTimer = null; } }
  function unlockAudio() { try { getCtx(); } catch (e) {} }

  /* 语音识别可用性：Electron 内通常不可用，编辑器据此隐藏该题型 */
  function speechSupported() {
    return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  global.TaskEngine = {
    TYPES, DIFFS, DIFF_KEYS, EXTRA_LIMIT,
    rnd, pick, esc, norm, normLoose, shuffle,
    makeQuestion, makeMaze, answerMatches,
    playRingtone, playPreview, stopRingtone, unlockAudio, speechSupported
  };
})(window);
