// Эффекты поверх сцены:
//  1) загрузка — «вайб сна»: две руки на GPU-композиторе плавно плывут навстречу
//     по мягкой дуге (пружинная инерция + поворот запястий + дымка и пылинки);
//  2) вспышка — в 100% пальцы касаются, мягкий пересвет пробуждения заливает кадр,
//     из света проявляется 3D-желешка (jelly.js);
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
  const GLOW = [0, 0.5, 1][QUALITY.tier];
  const DENSITY = [0.42, 0.72, 1][QUALITY.tier];

  const loader = document.getElementById('loader');
  const numEl = document.getElementById('lnum');
  const labelEl = document.getElementById('llabel');
  const hLeft = document.getElementById('hleft');
  const hRight = document.getElementById('hright');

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
    R = Math.max(92, Math.min(180, Math.min(W, H) * 0.22));
  }
  size();
  addEventListener('resize', size);

  // Детерминированный «случай»: одинаковые частицы в живом и отладочном режиме.
  const rng = (s) => () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const lerp = (a, b, u) => a + (b - a) * u;
  const easeOut3 = (x) => 1 - Math.pow(1 - clamp(x), 3);
  const easeInOut3 = (x) => (x = clamp(x), x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const easeInOutSine = (x) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(x));

  // Палитра сборки интерфейса (голубой → индиго → розовый, как перелив желешки).
  const STOPS = [[122, 215, 255], [143, 155, 255], [229, 139, 255]];
  const mixStops = (stops, f) => {
    const n = stops.length - 1, k = clamp(f) * n, i = Math.min(n - 1, Math.floor(k)), u = k - i;
    return stops[i].map((v, j) => Math.round(v + (stops[i + 1][j] - v) * u));
  };
  const mixColor = (f) => mixStops(STOPS, f);
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  // ---------- Спрайт мягкого свечения пылинок ----------
  const SPRITE_MOTE = (() => {
    const s = document.createElement('canvas');
    s.width = s.height = 24;
    const c = s.getContext('2d');
    const gr = c.createRadialGradient(12, 12, 0, 12, 12, 12);
    gr.addColorStop(0, 'rgba(240,252,255,1)');
    gr.addColorStop(0.35, 'rgba(155,220,255,0.55)');
    gr.addColorStop(1, 'rgba(80,150,255,0)');
    c.fillStyle = gr;
    c.fillRect(0, 0, 24, 24);
    return s;
  })();

  // Редкие аналоговые пылинки, медленно дрейфующие в синей дымке.
  const dustRand = rng(90911);
  const DREAM_DUST = Array.from({ length: Math.round(28 * DENSITY) }, () => ({
    nx: dustRand(),
    ny: dustRand(),
    s: 0.7 + dustRand() * 1.35,
    a: 0.14 + dustRand() * 0.36,
    phase: dustRand() * Math.PI * 2,
    freq: 0.35 + dustRand() * 0.85,
    vx: (dustRand() - 0.5) * 6,
    vy: -2 - dustRand() * 5,
  }));

  // Отслеживаем готовность картинок рук для плавного проявления (без рывка).
  let leftReadyAt = hLeft && hLeft.complete ? performance.now() : 0;
  let rightReadyAt = hRight && hRight.complete ? performance.now() : 0;
  if (hLeft && !leftReadyAt) hLeft.addEventListener('load', () => { leftReadyAt = performance.now(); }, { once: true });
  if (hRight && !rightReadyAt) hRight.addEventListener('load', () => { rightReadyAt = performance.now(); }, { once: true });

  // ---------- Хореография рук: мягкая дуга, поворот запястий, невесомое дыхание ----------
  function handLayout(p, time, extraScale = 1) {
    const narrow = W < 700;
    const baseScale = narrow
      ? clamp(W / 1120, 0.30, 0.56)
      : clamp(Math.min(W / 1580, H / 860), 0.48, 0.92);

    // Плавная нелинейная кривая сближения: мягкий разгон → невесомое парение →
    // лёгкое магнитное притяжение в конце перед самым касанием.
    const u = lerp(easeInOutSine(p), easeInOut3(p), 0.55);
    const zoom = lerp(0.94, 1.015, u) * extraScale;
    const imgScale = baseScale * zoom;
    const fxScale = baseScale * 1.8;

    const maxGap = narrow ? Math.min(W * 0.44, 215) : Math.min(W * 0.35, 380);
    const gap = maxGap * (1 - u);

    // Дугообразная траектория (sin(u * PI)): руки не едут по линейке, а
    // мягко всплывают навстречу друг другу, выравнивая кисти к моменту касания.
    const arc = Math.sin(u * Math.PI);
    const arcLift = (narrow ? 18 : 30) * arc;
    const sway = Math.pow(1 - u, 0.75) * (calm ? 0 : 1);
    const lSwayX = Math.sin(time * 0.62) * 5 * sway;
    const lSwayY = Math.cos(time * 0.48) * 9 * sway;
    const rSwayX = Math.sin(time * 0.56 + 2.1) * 5 * sway;
    const rSwayY = Math.cos(time * 0.45 + 1.3) * 9 * sway;

    const meetY = cy + (narrow ? H * 0.04 : H * 0.05);
    const dx = gap * 0.5;
    const dy = gap * 0.19;

    return {
      imgScale,
      fxScale,
      gap,
      lx: cx - dx + lSwayX,
      ly: meetY - dy * 0.45 - arcLift * 0.55 + lSwayY,
      rx: cx + dx + rSwayX,
      ry: meetY + dy * 0.85 - arcLift * 0.35 + rSwayY,
      // Запястья плавно разворачиваются навстречу друг другу по мере сближения.
      lRot: lerp(-0.08, 0.05, u) + Math.sin(time * 0.42) * 0.024 * sway,
      rRot: lerp(0.36, 0.16, u) + Math.cos(time * 0.39 + 1.1) * 0.024 * sway,
    };
  }

  function applyHandsDOM(lay, alpha, now) {
    if (hLeft) {
      const fi = FROZEN ? 1 : (leftReadyAt ? easeOut3((now - leftReadyAt) / 360) : 0);
      hLeft.style.opacity = String(clamp(alpha * 0.94 * fi));
      hLeft.style.transform = `translate3d(${lay.lx.toFixed(2)}px,${lay.ly.toFixed(2)}px,0) rotate(${lay.lRot.toFixed(4)}rad) scale(${lay.imgScale.toFixed(4)})`;
    }
    if (hRight) {
      const fi = FROZEN ? 1 : (rightReadyAt ? easeOut3((now - rightReadyAt) / 360) : 0);
      hRight.style.opacity = String(clamp(alpha * fi));
      hRight.style.transform = `translate3d(${lay.rx.toFixed(2)}px,${lay.ry.toFixed(2)}px,0) rotate(${lay.rRot.toFixed(4)}rad) scale(${lay.imgScale.toFixed(4)})`;
    }
  }

  // ---------- Отрисовка лёгкого свечения и пылинок на холсте ----------
  function drawDreamDust(time, alphaMul) {
    if (alphaMul <= 0.005) return;
    g.save();
    g.globalCompositeOperation = 'lighter';
    for (const d of DREAM_DUST) {
      const x = ((d.nx * W + d.vx * time) % W + W) % W;
      const y = ((d.ny * H + d.vy * time) % H + H) % H;
      const tw = 0.5 + 0.5 * Math.sin(time * d.freq + d.phase);
      const rDraw = d.s * 3.2;
      g.globalAlpha = clamp(d.a * tw * alphaMul);
      g.drawImage(SPRITE_MOTE, x - rDraw, y - rDraw, rDraw * 2, rDraw * 2);
    }
    g.globalAlpha = 1;
    g.restore();
  }

  function drawDreamGlow(lay, p, time, flare) {
    const mx = (lay.lx + lay.rx) * 0.5;
    const my = (lay.ly + lay.ry) * 0.5;
    const sc = lay.fxScale;
    const breath = calm ? 1 : (0.95 + 0.05 * Math.sin(time * 1.3));

    g.save();
    g.globalCompositeOperation = 'lighter';

    // Мягкий ореол на кончике светящегося пальца.
    const tipR = (28 + p * 34 + flare * 70) * sc * breath;
    const tipA = 0.16 + p * 0.24 + flare * 0.52;
    const gTip = g.createRadialGradient(lay.rx, lay.ry, 0, lay.rx, lay.ry, tipR);
    gTip.addColorStop(0, `rgba(245,253,255,${clamp(tipA)})`);
    gTip.addColorStop(0.32, `rgba(155,222,255,${clamp(tipA * 0.52)})`);
    gTip.addColorStop(1, 'rgba(80,155,245,0)');
    g.fillStyle = gTip;
    g.fillRect(lay.rx - tipR, lay.ry - tipR, tipR * 2, tipR * 2);

    // Нежный отсвет на кончике тёмной левой руки (растёт при сближении).
    const lGlowR = (26 + p * 44) * sc;
    const lGlowA = 0.05 + Math.pow(p, 1.6) * 0.34 + flare * 0.45;
    const gLeft = g.createRadialGradient(lay.lx, lay.ly, 0, lay.lx, lay.ly, lGlowR);
    gLeft.addColorStop(0, `rgba(215,245,255,${clamp(lGlowA)})`);
    gLeft.addColorStop(0.45, `rgba(105,185,255,${clamp(lGlowA * 0.45)})`);
    gLeft.addColorStop(1, 'rgba(60,130,230,0)');
    g.fillStyle = gLeft;
    g.fillRect(lay.lx - lGlowR, lay.ly - lGlowR, lGlowR * 2, lGlowR * 2);

    // Мягкий мостик света / галяция между пальцами перед касанием.
    const bridgeK = clamp((p - 0.42) / 0.58) + flare;
    if (bridgeK > 0.01) {
      const br = (36 + bridgeK * 98) * sc;
      const bg = g.createRadialGradient(mx, my, 0, mx, my, br);
      bg.addColorStop(0, `rgba(250,254,255,${clamp(bridgeK * 0.65)})`);
      bg.addColorStop(0.3, `rgba(170,228,255,${clamp(bridgeK * 0.36)})`);
      bg.addColorStop(0.7, `rgba(90,165,250,${clamp(bridgeK * 0.14)})`);
      bg.addColorStop(1, 'rgba(50,115,225,0)');
      g.fillStyle = bg;
      g.fillRect(mx - br, my - br, br * 2, br * 2);
    }
    g.restore();
  }

  function drawLoaderScene(p, time, now, flare) {
    const lay = handLayout(p, time, 1);
    applyHandsDOM(lay, 1, now);
    drawDreamGlow(lay, p, time, flare);
    drawDreamDust(time, 1);
  }

  // ---------- Вспышка пробуждения в 100% ----------
  const FLASH_AT = 0.18;
  const burstRand = rng(20261206);
  const SPARKS = Array.from({ length: Math.round(70 * DENSITY) }, () => ({
    a: burstRand() * Math.PI * 2,
    v: 180 + burstRand() * 1150,
    life: 0.55 + burstRand() * 0.75,
    s: 1.0 + burstRand() * 2.2,
  }));
  const DRAG = 2.1;
  const travel = (v, t, k = DRAG) => v * (1 - Math.exp(-k * t)) / k;

  function drawBurst(b, time, now) {
    const scale = R / 150;
    if (b < FLASH_AT) {
      const k = easeOut3(b / FLASH_AT);
      drawLoaderScene(1, time, now, k);
      return;
    }

    const t = b - FLASH_AT;
    const lay = handLayout(1, time, 1 + t * 0.055);
    const mx = (lay.lx + lay.rx) * 0.5;
    const my = (lay.ly + lay.ry) * 0.5;
    applyHandsDOM(lay, Math.exp(-t * 5.2), now);

    g.save();
    g.globalCompositeOperation = 'lighter';

    // Мягкий плёночный пересвет пробуждения.
    const fa = t < 0.06 ? t / 0.06 : Math.exp(-(t - 0.06) * 3.4);
    if (fa > 0.003) {
      const fr = Math.max(W, H) * (0.45 + easeOut3(Math.min(1, t / 0.8)) * 0.85);
      const gr = g.createRadialGradient(mx, my, 0, mx, my, fr);
      gr.addColorStop(0, `rgba(255,255,255,${fa})`);
      gr.addColorStop(0.24, `rgba(232,248,255,${0.92 * fa})`);
      gr.addColorStop(0.55, `rgba(135,205,255,${0.48 * fa})`);
      gr.addColorStop(1, 'rgba(65,135,235,0)');
      g.fillStyle = gr;
      g.fillRect(0, 0, W, H);
    }

    // Мягкая волна света.
    if (t < 1.0) {
      const k = t / 1.0;
      g.strokeStyle = `rgba(210,238,255,${0.48 * Math.pow(1 - k, 2.2)})`;
      g.lineWidth = 1.5 + 8 * (1 - k);
      g.beginPath(); g.arc(mx, my, R * (0.25 + easeOut3(k) * 5.4), 0, Math.PI * 2); g.stroke();
    }

    // Мягкие разлетающиеся пылинки света.
    for (const s of SPARKS) {
      if (t > s.life) continue;
      const fade = Math.pow(1 - t / s.life, 1.4);
      const d = travel(s.v * scale, t, 2.3);
      const x = mx + Math.cos(s.a) * d;
      const y = my + Math.sin(s.a) * d;
      const rDraw = s.s * 3.2;
      g.globalAlpha = clamp(fade * 0.9);
      g.drawImage(SPRITE_MOTE, x - rDraw, y - rDraw, rDraw * 2, rDraw * 2);
    }
    g.globalAlpha = 1;
    g.restore();
  }
  const BURST_END = FLASH_AT + 1.65;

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
        const a = u0 < 1 ? Math.min(1, u0 * 5) : 1 - (u0 - 1) / 0.25;
        g.shadowColor = rgba(p.c, 0.9);
        g.shadowBlur = 10 * GLOW;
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

  // ---------- Прогресс загрузки: пружинное сглаживание (никаких рывков и «линейности») ----------
  const MIN = 2.4, SOFT = (s) => 0.88 * easeInOutSine(Math.min(1, s / 2.2));
  let readyAt = null, shown = 0, vel = 0, startFinal = null;
  function target(s) {
    if (readyAt === null || s < Math.max(readyAt, MIN)) return SOFT(s);
    if (startFinal === null) startFinal = { s, from: SOFT(s) };
    const k = easeInOut3((s - startFinal.s) / 0.95);
    return startFinal.from + (1 - startFinal.from) * k;
  }
  const LABELS = [[0, 'загрузка сцены'], [0.3, 'шейдеры'], [0.55, 'сборка стекла'], [0.8, 'калибровка глаз'], [1, 'привет']];
  let lastLabel = '';
  function setNumber(p) {
    numEl.textContent = String(Math.round(p * 100));
    loader.style.setProperty('--p', clamp(p).toFixed(3));
    const label = LABELS.filter(([f]) => p >= f - 1e-6).pop()[1];
    if (label !== lastLabel) {
      lastLabel = label;
      labelEl.textContent = label;
      labelEl.classList.remove('swap');
      void labelEl.offsetWidth;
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
    // Жёсткий потолок dt = 33 мс, чтобы при компиляции шейдеров three.js руки не прыгали рывком.
    const dt = Math.min(0.033, Math.max(0.001, (now - last) / 1000));
    last = now;
    const elapsed = (now - t0) / 1000;
    g.clearRect(0, 0, W, H);
    if (phase === 'load') {
      const tgt = target(elapsed);
      // Критически демпфированная пружина 2-го порядка: шёлковое ускорение и торможение.
      const omega = 5.4;
      const force = (tgt - shown) * (omega * omega) - vel * (2 * omega);
      vel += force * dt;
      shown = clamp(shown + vel * dt);
      if (tgt >= 0.999 && shown > 0.996 && Math.abs(vel) < 0.08) shown = 1;
      setNumber(shown);
      drawLoaderScene(shown, elapsed, now, 0);
      if (shown >= 1) startBurst(now);
    } else if (phase === 'burst') {
      const b = (now - burstStart) / 1000;
      if (!introSent && b >= FLASH_AT) {
        introSent = true;
        loader.classList.add('is-clear');
        window.__startIntro ? window.__startIntro() : noGLReveal();
      }
      drawBurst(b, elapsed, now);
      if (b > BURST_END) { phase = 'idle'; loader.classList.add('is-gone'); }
    }
    if (asm && phase !== 'load') {
      const t = (now - asmStart) / 1000;
      drawAssembly(t);
      if (t > asm.end) { asm = null; phase = 'done'; cv.remove(); return; }
    }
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
      if (at != null) { g.clearRect(0, 0, W, H); drawAssembly(at); return; }
      asmStart = performance.now();
      if (phase === 'load') phase = 'idle';
      if (!looping) { looping = true; last = performance.now(); requestAnimationFrame(loop); }
    },
    revealAll,
  };

  // Нижние секции проявляются при прокрутке.
  const io = new IntersectionObserver((es) => es.forEach((e) => {
    if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
  }), { threshold: 0.15 });
  addEventListener('DOMContentLoaded', () => document.querySelectorAll('[data-scroll]').forEach((el) => io.observe(el)));

  // Страховка: если сцена так и не сообщила о готовности, через 8 с загрузка всё равно завершается.
  if (!FROZEN) setTimeout(() => { if (readyAt === null) window.__fx.ready(); }, 8000);

  if (!FROZEN) { requestAnimationFrame(loop); return; }

  // ----- Отладочные кадры -----
  document.body.classList.add('notrans');
  const now = performance.now();
  if (DBG.loader !== null) {
    setNumber(DBG.loader);
    drawLoaderScene(DBG.loader, 2.4, now, 0);
  } else if (DBG.burst !== null) {
    setNumber(1);
    loader.classList.add('is-burst');
    if (DBG.burst >= FLASH_AT) loader.classList.add('is-clear');
    drawBurst(DBG.burst, 2.4, now);
  } else {
    loader.classList.add('is-burst', 'is-clear', 'is-gone');
  }
})();
