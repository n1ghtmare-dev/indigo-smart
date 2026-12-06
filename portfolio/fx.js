// Эффекты поверх сцены (2D-холст):
//  1) загрузка — «спидометр»: дуга из делений плавно набирает 0→100%;
//  2) вспышка — дуга сжимается, деления разлетаются осколками, волна, свет;
//     из вспышки выпрыгивает желешка (jelly.js);
//  3) сборка — из желешки летят искры к элементам интерфейса,
//     и каждый проявляется, когда до него долетают кусочки.
// Обычный скрипт (не модуль): стартует сразу, пока грузится three.js.
(() => {
  const Q = new URLSearchParams(location.search);
  const num = (k) => { const v = parseFloat(Q.get(k)); return Number.isFinite(v) ? v : null; };
  // Отладка для скриншотов без видеокарты: один застывший кадр.
  const DBG = { t: num('t'), loader: num('loader'), burst: num('burst'), asm: num('asm') };
  const FROZEN = Object.values(DBG).some((v) => v !== null);
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Уровень качества по железу: 0 — слабое, 1 — среднее, 2 — мощное.
  // jelly.js уточнит его по видеокарте и подстроит по реальному FPS.
  // ?q=low|mid|high — принудительно (для проверки).
  const QUALITY = (() => {
    const forcedName = Q.get('q');
    const forced = ['low', 'mid', 'high'].indexOf(forcedName);
    if (forced >= 0) return { tier: forced, forced: true };
    const n = navigator, mem = n.deviceMemory || 4, cores = n.hardwareConcurrency || 4;
    const saveData = !!(n.connection && n.connection.saveData);
    const small = Math.min(screen.width, screen.height) < 500;
    let tier = 2;
    if (mem <= 4 || cores <= 4 || small) tier = 1;
    if (mem <= 2 || cores <= 2 || saveData) tier = 0;
    return { tier, forced: false };
  })();
  window.__QUALITY = QUALITY;
  document.documentElement.dataset.q = ['low', 'mid', 'high'][QUALITY.tier];
  const GLOW = [0, 0.5, 1][QUALITY.tier];   // shadowBlur — дорогой на слабых
  const DENSITY = [0.4, 0.7, 1][QUALITY.tier];

  const loader = document.getElementById('loader');
  const numEl = document.getElementById('lnum');
  const labelEl = document.getElementById('llabel');

  const cv = document.createElement('canvas');
  cv.className = 'fx';
  document.body.appendChild(cv);
  const g = cv.getContext('2d');
  let W = 0, H = 0, cx = 0, cy = 0, R = 0;
  function size() {
    const dpr = Math.min(devicePixelRatio || 1, [1, 1.5, 2][QUALITY.tier]);
    W = innerWidth; H = innerHeight;
    cv.width = W * dpr; cv.height = H * dpr;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    cx = W / 2; cy = H / 2;
    R = Math.max(92, Math.min(176, Math.min(W, H) * 0.2));
  }
  size();
  addEventListener('resize', size);

  // Детерминированный «случай»: одинаковые осколки в живом и отладочном режиме.
  const rng = (s) => () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const easeOut3 = (x) => 1 - Math.pow(1 - clamp(x), 3);
  const easeInOut3 = (x) => (x = clamp(x), x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

  // Цвет по дуге: голубой → индиго → розовый (как перелив желешки).
  const STOPS = [[122, 215, 255], [143, 155, 255], [229, 139, 255]];
  const mixColor = (f) => {
    const k = clamp(f) * 2, i = Math.min(1, Math.floor(k)), u = k - i;
    return STOPS[i].map((v, j) => Math.round(v + (STOPS[i + 1][j] - v) * u));
  };
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  // ---------- Дуга-спидометр ----------
  const N = 96, A0 = Math.PI * 0.75, SWEEP = Math.PI * 1.5;
  const TICKS = Array.from({ length: N }, (_, i) => {
    const f = i / (N - 1);
    return { f, a: A0 + SWEEP * f, c: mixColor(f) };
  });

  function drawGauge(p, flare, shrink) {
    const r = R * shrink, len = R * 0.12, head = p * (N - 1);
    g.save();
    g.globalCompositeOperation = 'lighter';
    g.lineCap = 'round';

    // Тонкие направляющие дуги.
    g.lineWidth = 1;
    g.strokeStyle = 'rgba(150,170,255,0.10)';
    g.beginPath(); g.arc(cx, cy, r + len * 0.9, A0, A0 + SWEEP); g.stroke();
    g.beginPath(); g.arc(cx, cy, r - len * 1.7, A0, A0 + SWEEP); g.stroke();

    // Светящаяся линия прогресса снаружи — одна, с тенью-свечением.
    if (p > 0.001) {
      const hc = mixColor(p);
      g.shadowColor = rgba(hc, 0.9);
      g.shadowBlur = 16 * GLOW;
      g.lineWidth = 2.5;
      // Градиент вдоль дуги — тот же, что у делений (если браузер умеет конический).
      if (g.createConicGradient) {
        const cg = g.createConicGradient(A0, cx, cy);
        const span = SWEEP / (Math.PI * 2);
        STOPS.forEach((c, i) => cg.addColorStop(span * i / 2, rgba(c, 0.95)));
        cg.addColorStop(Math.min(1, span + 0.001), rgba(STOPS[2], 0.95));
        g.strokeStyle = cg;
      } else g.strokeStyle = rgba(hc, 0.95);
      g.beginPath(); g.arc(cx, cy, r + len * 0.9, A0, A0 + SWEEP * p); g.stroke();
      g.shadowBlur = 0;
    }

    // Деления: горят до «головы», у головы — длиннее и ярче.
    g.lineWidth = 2;
    for (let i = 0; i < N; i++) {
      const tk = TICKS[i];
      const lit = clamp(head - i + 1);
      const near = Math.max(0, 1 - Math.abs(i - head) / 3);
      const l = len * (1 + near * 0.55);
      let c = tk.c, a = lit > 0 ? 0.28 + 0.72 * lit : 0.11;
      if (lit <= 0) c = [150, 170, 255];
      if (flare > 0) { c = c.map((v) => Math.round(v + (255 - v) * flare)); a = Math.max(a, flare); }
      const cs = Math.cos(tk.a), sn = Math.sin(tk.a);
      g.strokeStyle = rgba(c, a);
      g.beginPath();
      g.moveTo(cx + cs * (r - l), cy + sn * (r - l));
      g.lineTo(cx + cs * r, cy + sn * r);
      g.stroke();
    }

    // Мягкий огонёк на голове.
    if (p > 0.001 && p < 0.999) {
      const a = A0 + SWEEP * p, hx = cx + Math.cos(a) * (r - len / 2), hy = cy + Math.sin(a) * (r - len / 2);
      const gr = g.createRadialGradient(hx, hy, 0, hx, hy, 34);
      gr.addColorStop(0, rgba(mixColor(p), 0.55));
      gr.addColorStop(1, rgba(mixColor(p), 0));
      g.fillStyle = gr;
      g.fillRect(hx - 34, hy - 34, 68, 68);
    }
    g.restore();
  }

  // ---------- Вспышка и осколки ----------
  const FLASH_AT = 0.14; // сжатие до этого момента, затем взрыв
  const burstRand = rng(20261206);
  const SHARDS = TICKS.map((tk) => ({
    a: tk.a + (burstRand() - 0.5) * 0.25,
    v: (520 + burstRand() * 1100),
    spin: (burstRand() - 0.5) * 7,
    len: 1 + burstRand() * 0.8,
    life: 0.75 + burstRand() * 0.6,
    c: tk.c,
  }));
  const SPARKS = Array.from({ length: Math.round(80 * DENSITY) }, () => ({
    a: burstRand() * Math.PI * 2,
    v: 280 + burstRand() * 1700,
    life: 0.45 + burstRand() * 0.55,
    s: 0.8 + burstRand() * 1.8,
    c: mixColor(burstRand()),
  }));
  const DRAG = 2.4;
  const travel = (v, t, k = DRAG) => v * (1 - Math.exp(-k * t)) / k; // путь с затуханием
  const speedAt = (v, t, k = DRAG) => v * Math.exp(-k * t);

  function drawBurst(b) {
    const scale = R / 150;
    if (b < FLASH_AT) {
      // Затаить дыхание: дуга сжимается и белеет.
      const k = easeOut3(b / FLASH_AT);
      drawGauge(1, k, 1 - 0.07 * k);
      return;
    }
    const t = b - FLASH_AT;
    g.save();
    g.globalCompositeOperation = 'lighter';
    g.lineCap = 'round';

    // Вспышка: короткий белый всплеск, переходящий в голубое свечение.
    const fa = t < 0.05 ? t / 0.05 : Math.exp(-(t - 0.05) * 5);
    if (fa > 0.003) {
      const fr = R * (0.7 + t * 3.2);
      const gr = g.createRadialGradient(cx, cy, 0, cx, cy, fr);
      gr.addColorStop(0, `rgba(255,255,255,${fa})`);
      gr.addColorStop(0.18, `rgba(235,245,255,${0.9 * fa})`);
      gr.addColorStop(0.45, `rgba(150,190,255,${0.45 * fa})`);
      gr.addColorStop(1, 'rgba(120,110,255,0)');
      g.fillStyle = gr;
      g.fillRect(cx - fr, cy - fr, fr * 2, fr * 2);
    }

    // Ударная волна.
    if (t < 0.85) {
      const k = t / 0.85;
      g.strokeStyle = `rgba(190,215,255,${0.7 * Math.pow(1 - k, 2)})`;
      g.lineWidth = 1 + 7 * (1 - k);
      g.beginPath(); g.arc(cx, cy, R * (1 + easeOut3(k) * 4.2), 0, Math.PI * 2); g.stroke();
    }

    // Осколки-деления: летят наружу, вращаются, тянут шлейф по скорости.
    const len0 = R * 0.12;
    for (const s of SHARDS) {
      if (t > s.life) continue;
      const fade = Math.pow(1 - t / s.life, 1.6);
      const d = R + travel(s.v * scale, t);
      const x = cx + Math.cos(s.a) * d, y = cy + Math.sin(s.a) * d;
      const streak = speedAt(s.v * scale, t) * 0.035 + len0 * s.len * 0.6;
      const ang = s.a + s.spin * t * t;
      g.strokeStyle = rgba(s.c, fade);
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x - Math.cos(ang) * streak, y - Math.sin(ang) * streak);
      g.stroke();
    }
    // Искры из центра.
    for (const s of SPARKS) {
      if (t > s.life) continue;
      const fade = 1 - t / s.life;
      const d = travel(s.v * scale, t, 3);
      g.fillStyle = rgba(s.c, fade);
      g.beginPath();
      g.arc(cx + Math.cos(s.a) * d, cy + Math.sin(s.a) * d, s.s, 0, Math.PI * 2);
      g.fill();
    }
    g.restore();
  }
  const BURST_END = FLASH_AT + 1.45;

  // ---------- Сборка интерфейса из искр ----------
  let asm = null;
  function buildAssembly(origin) {
    const els = [...document.querySelectorAll('[data-reveal]')];
    const r = rng(777);
    const items = els.map((el, k) => {
      const box = el.getBoundingClientRect();
      const delay = k * 0.085;
      const count = Math.round(clamp(box.width * box.height / 2600, 10, 32) * DENSITY);
      const parts = Array.from({ length: count }, () => {
        const tx = box.left + r() * box.width, ty = box.top + r() * box.height;
        const mx = (origin.x + tx) / 2, my = (origin.y + ty) / 2;
        const dx = tx - origin.x, dy = ty - origin.y, dl = Math.hypot(dx, dy) || 1;
        const bend = (r() - 0.5) * dl * 0.7;
        return {
          sx: origin.x + (r() - 0.5) * origin.r, sy: origin.y + (r() - 0.5) * origin.r,
          kx: mx - dy / dl * bend, ky: my + dx / dl * bend,
          tx, ty,
          start: delay + r() * 0.18,
          dur: 0.7 + r() * 0.4,
          c: mixColor(r()),
          s: 1.2 + r() * 1.6,
        };
      });
      return { el, delay, revealAt: delay + 0.62, parts, shown: false };
    });
    const end = Math.max(...items.map((it) => Math.max(...it.parts.map((p) => p.start + p.dur)))) + 0.25;
    return { items, end };
  }
  const bez = (a, k, b, u) => (1 - u) * (1 - u) * a + 2 * (1 - u) * u * k + u * u * b;

  function drawAssembly(t) {
    g.save();
    g.globalCompositeOperation = 'lighter';
    g.lineCap = 'round';
    for (const it of asm.items) {
      if (!it.shown && t >= it.revealAt) { it.shown = true; it.el.classList.add('in'); }
      for (const p of it.parts) {
        const u0 = (t - p.start) / p.dur;
        if (u0 <= 0 || u0 >= 1.25) continue;
        const u = easeInOut3(Math.min(1, u0));
        const ub = easeInOut3(Math.max(0, Math.min(1, u0) - 0.1));
        const x = bez(p.sx, p.kx, p.tx, u), y = bez(p.sy, p.ky, p.ty, u);
        const xb = bez(p.sx, p.kx, p.tx, ub), yb = bez(p.sy, p.ky, p.ty, ub);
        // Появляется у желешки, ярче всего в полёте, гаснет вспышкой на месте.
        const a = u0 < 1 ? Math.min(1, u0 * 5) : 1 - (u0 - 1) / 0.25;
        g.shadowColor = rgba(p.c, 0.9);
        g.shadowBlur = 10 * GLOW;
        // Шлейф сужается к хвосту: два штриха — широкий тусклый и тонкий яркий.
        g.strokeStyle = rgba(p.c, a * 0.35);
        g.lineWidth = p.s * 2.2;
        g.beginPath(); g.moveTo(xb, yb); g.lineTo(x, y); g.stroke();
        g.strokeStyle = `rgba(255,255,255,${a * 0.85})`;
        g.lineWidth = p.s * 0.8;
        g.beginPath(); g.moveTo((x + xb) / 2, (y + yb) / 2); g.lineTo(x, y); g.stroke();
        g.fillStyle = rgba(p.c, a);
        g.beginPath(); g.arc(x, y, p.s * (u0 >= 1 ? 1.2 + (u0 - 1) * 10 : 1.3), 0, Math.PI * 2); g.fill();
      }
    }
    g.restore();
  }

  // ---------- Прогресс загрузки: всегда плавный ----------
  // Цель мягко ползёт к 90%, после сигнала готовности — дотягивается до 100%
  // с затуханием; показанное значение плавно догоняет цель. Минимум 1.6 с,
  // чтобы спидометр успели увидеть даже при загрузке из кэша.
  const MIN = 1.6, SOFT = (s) => 0.9 * (1 - Math.exp(-s / 1.15));
  let readyAt = null, shown = 0, startFinal = null;
  function target(s) {
    if (readyAt === null || s < Math.max(readyAt, MIN)) return SOFT(s);
    if (startFinal === null) startFinal = { s, from: SOFT(s) };
    const k = easeOut3((s - startFinal.s) / 0.7);
    return startFinal.from + (1 - startFinal.from) * k;
  }
  const LABELS = [[0, 'загрузка сцены'], [0.3, 'шейдеры'], [0.55, 'сборка стекла'], [0.8, 'калибровка глаз'], [1, 'привет']];
  let lastLabel = '';
  function setNumber(p) {
    numEl.textContent = String(Math.round(p * 100));
    const label = LABELS.filter(([f]) => p >= f - 1e-6).pop()[1];
    if (label !== lastLabel) {
      lastLabel = label;
      labelEl.textContent = label;
      labelEl.classList.remove('swap');
      void labelEl.offsetWidth; // перезапуск анимации смены подписи
      labelEl.classList.add('swap');
    }
  }

  // ---------- Главный цикл ----------
  let phase = 'load', burstStart = 0, asmStart = 0, last = performance.now(), introSent = false;
  const t0 = performance.now();
  function startBurst(now) {
    phase = 'burst';
    burstStart = now;
    loader.classList.add('is-burst');
  }
  function loop(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    g.clearRect(0, 0, W, H);
    if (phase === 'load') {
      const s = (now - t0) / 1000;
      shown += (target(s) - shown) * (1 - Math.exp(-dt * 7));
      if (target(s) >= 1 && shown > 0.996) shown = 1;
      setNumber(shown);
      drawGauge(shown, 0, 1);
      if (shown >= 1) startBurst(now);
    } else if (phase === 'burst') {
      const b = (now - burstStart) / 1000;
      if (!introSent && b >= FLASH_AT) {
        introSent = true;
        loader.classList.add('is-clear');
        window.__startIntro ? window.__startIntro() : noGLReveal();
      }
      drawBurst(b);
      if (b > BURST_END) { phase = 'idle'; loader.classList.add('is-gone'); }
    }
    if (asm && phase !== 'load') {
      const t = (now - asmStart) / 1000;
      drawAssembly(t);
      if (t > asm.end) { asm = null; phase = 'done'; cv.remove(); return; } // всё собрано — холст не нужен
    }
    // В простое (вспышка кончилась, сборка ещё не началась) цикл спит;
    // assemble() разбудит его.
    if (phase === 'load' || phase === 'burst' || asm) requestAnimationFrame(loop);
    else looping = false;
  }
  let looping = true;

  function noGLReveal() {
    document.body.classList.add('is-revealed');
    revealAll();
  }
  function revealAll() {
    document.querySelectorAll('[data-reveal]').forEach((el) => el.classList.add('in'));
  }

  // Публичный интерфейс для jelly.js.
  window.__fx = {
    ready() { if (readyAt === null) readyAt = (performance.now() - t0) / 1000; },
    noGL() { this.ready(); },
    assemble(at) {
      if (calm) { revealAll(); return; }
      const o = window.__jellyScreen ? window.__jellyScreen() : { x: cx, y: cy, r: 60 };
      asm = buildAssembly(o);
      if (at != null) { g.clearRect(0, 0, W, H); drawAssembly(at); return; } // отладочный кадр
      asmStart = performance.now();
      if (phase === 'load') phase = 'idle'; // на всякий случай: сборка не ждёт загрузку
      if (!looping) { looping = true; last = performance.now(); requestAnimationFrame(loop); }
    },
    revealAll,
  };

  // Нижние секции проявляются при прокрутке.
  const io = new IntersectionObserver((es) => es.forEach((e) => {
    if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
  }), { threshold: 0.15 });
  addEventListener('DOMContentLoaded', () => document.querySelectorAll('[data-scroll]').forEach((el) => io.observe(el)));

  // Страховка: если сцена так и не сообщила о готовности (сломалась или
  // повисла), через 8 с загрузка всё равно завершается и контент проявляется.
  if (!FROZEN) setTimeout(() => { if (readyAt === null) window.__fx.ready(); }, 8000);

  if (!FROZEN) { requestAnimationFrame(loop); return; }

  // ----- Отладочные кадры -----
  document.body.classList.add('notrans');
  if (DBG.loader !== null) { setNumber(DBG.loader); drawGauge(DBG.loader, 0, 1); }
  else if (DBG.burst !== null) {
    setNumber(1);
    loader.classList.add('is-burst');
    if (DBG.burst >= FLASH_AT) loader.classList.add('is-clear');
    drawBurst(DBG.burst);
  } else {
    loader.classList.add('is-burst', 'is-clear', 'is-gone');
  }
})();
