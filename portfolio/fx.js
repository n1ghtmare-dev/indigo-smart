// Эффекты поверх сцены (2D-холст):
//  1) загрузка — «вайб сна»: тёмная силуэтная рука в синей дымке тянется навстречу
//     светящейся руке из чистого света (35мм-зерно, мягкое гало, редкие пылинки);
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
  const GLOW = [0, 0.5, 1][QUALITY.tier];
  const DENSITY = [0.42, 0.72, 1][QUALITY.tier];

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

  // Палитра сборки интерфейса (голубой → индиго → розовый, как перелив желешки).
  const STOPS = [[122, 215, 255], [143, 155, 255], [229, 139, 255]];
  const mixStops = (stops, f) => {
    const n = stops.length - 1, k = clamp(f) * n, i = Math.min(n - 1, Math.floor(k)), u = k - i;
    return stops[i].map((v, j) => Math.round(v + (stops[i + 1][j] - v) * u));
  };
  const mixColor = (f) => mixStops(STOPS, f);
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  // ---------- Плёночное зерно 35мм (одна лёгкая плитка 128×128) ----------
  const GRAIN_TILE = (() => {
    const s = document.createElement('canvas');
    s.width = s.height = 128;
    const c = s.getContext('2d');
    const img = c.createImageData(128, 128);
    const d = img.data;
    const r = rng(35035);
    for (let i = 0; i < d.length; i += 4) {
      const v = Math.floor(r() * 255);
      d[i] = v;
      d[i + 1] = Math.min(255, v + 12);
      d[i + 2] = Math.min(255, v + 28);
      d[i + 3] = 255;
    }
    c.putImageData(img, 0, 0);
    return s;
  })();
  let grainPat = null;
  try { grainPat = g.createPattern(GRAIN_TILE, 'repeat'); } catch {}

  function drawFilmGrain(time, alphaMul) {
    if (!grainPat || alphaMul <= 0.005 || QUALITY.tier === 0) return;
    // Сдвиг ~16 кадров/с, как живая 35мм-плёнка.
    const step = calm ? 0 : Math.floor(time * 16);
    const ox = (step * 47) % 128;
    const oy = (step * 83) % 128;
    g.save();
    g.globalCompositeOperation = 'soft-light';
    g.globalAlpha = 0.045 * alphaMul;
    g.translate(-ox, -oy);
    g.fillStyle = grainPat;
    g.fillRect(ox, oy, W + 128, H + 128);
    g.restore();
  }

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

  // ---------- Реалистичные руки сна (тёмная тень слева + чистый свет справа) ----------
  const HANDS = {
    left: {
      src: 'hand-left.webp',
      tipX: 0.9217,
      tipY: 0.3902,
      img: new Image(),
      ready: false,
      readyAt: 0,
    },
    right: {
      src: 'hand-right.webp',
      tipX: 0.1489,
      tipY: 0.4009,
      img: new Image(),
      ready: false,
      readyAt: 0,
    },
  };

  let renderFrozen = null;
  for (const key of ['left', 'right']) {
    const h = HANDS[key];
    h.img.decoding = 'async';
    h.img.onload = () => {
      h.ready = true;
      h.readyAt = performance.now();
      if (FROZEN && renderFrozen) renderFrozen();
    };
    h.img.src = h.src;
  }

  // Редкие аналоговые пылинки, медленно дрейфующие в синей дымке.
  const dustRand = rng(90911);
  const DREAM_DUST = Array.from({ length: Math.round(34 * DENSITY) }, () => ({
    nx: dustRand(),
    ny: dustRand(),
    s: 0.7 + dustRand() * 1.4,
    a: 0.14 + dustRand() * 0.38,
    phase: dustRand() * Math.PI * 2,
    freq: 0.35 + dustRand() * 0.85,
    vx: (dustRand() - 0.5) * 6,
    vy: -2 - dustRand() * 5,
  }));

  // ---------- Композиция рук: тёмная сверху-слева, светящаяся снизу-справа ----------
  function handLayout(p, time) {
    const narrow = W < 700;
    const imgScale = narrow
      ? clamp(W / 1120, 0.30, 0.56)
      : clamp(Math.min(W / 1580, H / 860), 0.48, 0.92);
    const fxScale = imgScale * 1.8;
    const maxGap = narrow ? Math.min(W * 0.38, 185) : Math.min(W * 0.30, 320);
    const prog = clamp(p);
    const gap = maxGap * Math.pow(1 - prog, 1.08);
    // Медленное невесомое покачивание, как во сне.
    const sway = (1 - prog * 0.85) * (calm ? 0 : 1);
    const lSwayX = Math.sin(time * 0.65) * 4 * sway;
    const lSwayY = Math.cos(time * 0.52) * 7 * sway;
    const rSwayX = Math.sin(time * 0.58 + 2.0) * 4 * sway;
    const rSwayY = Math.cos(time * 0.48 + 1.3) * 7 * sway;

    const meetY = cy + (narrow ? H * 0.04 : H * 0.05);
    const dx = gap * 0.5;
    // Правая рука мягко поднимается чуть снизу, левая тянется слегка сверху.
    const dy = gap * 0.14;

    return {
      imgScale,
      fxScale,
      gap,
      lx: cx - dx + lSwayX,
      ly: meetY - dy * 0.35 + lSwayY,
      rx: cx + dx + rSwayX,
      ry: meetY + dy * 0.65 + rSwayY,
      lRot: 0.06 + Math.sin(time * 0.45) * 0.02 * sway,
      rRot: 0.24 + Math.cos(time * 0.42 + 1.1) * 0.02 * sway,
    };
  }

  // ---------- Отрисовка сцены сна ----------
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

  function drawHandImage(h, isRight, x, y, rot, imgScale, alpha, flare) {
    if (!h.ready || alpha <= 0.005) return;
    const fadeIn = FROZEN ? 1 : clamp((performance.now() - h.readyAt) / 260);
    const a = alpha * easeOut3(fadeIn);
    if (a <= 0.005) return;
    const iw = h.img.naturalWidth || 920;
    const ih = h.img.naturalHeight || 427;

    g.save();
    g.translate(x, y);
    g.rotate(rot);
    g.scale(imgScale, imgScale);

    if (isRight) {
      // Светящаяся рука из чистого света: читаемый силуэт пальцев + усиление в момент касания.
      g.globalCompositeOperation = 'source-over';
      g.globalAlpha = clamp(a);
      g.drawImage(h.img, -h.tipX * iw, -h.tipY * ih, iw, ih);

      if (flare > 0.02) {
        g.globalCompositeOperation = 'lighter';
        g.globalAlpha = clamp(a * flare * 0.6);
        g.drawImage(h.img, -h.tipX * iw, -h.tipY * ih, iw, ih);
      }
    } else {
      // Тёмная человеческая рука в синей дымке.
      g.globalCompositeOperation = 'source-over';
      g.globalAlpha = clamp(a * 0.94);
      g.drawImage(h.img, -h.tipX * iw, -h.tipY * ih, iw, ih);
    }
    g.restore();
  }

  function drawDreamGlow(lay, p, time, flare) {
    const mx = (lay.lx + lay.rx) * 0.5;
    const my = (lay.ly + lay.ry) * 0.5;
    const sc = lay.fxScale;
    const breath = calm ? 1 : (0.94 + 0.06 * Math.sin(time * 1.4));

    g.save();
    g.globalCompositeOperation = 'lighter';

    // Широкое мягкое гало от светящейся правой руки, освещающее синий туман и левую руку.
    const rAura = (230 + p * 85 + flare * 120) * sc * breath;
    const rxCenter = lay.rx + 70 * lay.imgScale;
    const ryCenter = lay.ry + 25 * lay.imgScale;
    const gRight = g.createRadialGradient(rxCenter, ryCenter, 0, rxCenter, ryCenter, rAura);
    gRight.addColorStop(0, `rgba(210,245,255,${clamp((0.26 + p * 0.14 + flare * 0.35))})`);
    gRight.addColorStop(0.35, `rgba(115,195,255,${clamp((0.16 + p * 0.10 + flare * 0.2))})`);
    gRight.addColorStop(0.7, `rgba(55,125,230,${clamp((0.06 + p * 0.05))})`);
    gRight.addColorStop(1, 'rgba(30,80,190,0)');
    g.fillStyle = gRight;
    g.fillRect(rxCenter - rAura, ryCenter - rAura, rAura * 2, rAura * 2);

    // Мягкий ореол на кончике светящегося пальца (не съедает контур).
    const tipR = (28 + p * 32 + flare * 68) * sc;
    const tipA = 0.16 + p * 0.24 + flare * 0.5;
    const gTip = g.createRadialGradient(lay.rx, lay.ry, 0, lay.rx, lay.ry, tipR);
    gTip.addColorStop(0, `rgba(245,253,255,${clamp(tipA)})`);
    gTip.addColorStop(0.32, `rgba(155,222,255,${clamp(tipA * 0.52)})`);
    gTip.addColorStop(1, 'rgba(80,155,245,0)');
    g.fillStyle = gTip;
    g.fillRect(lay.rx - tipR, lay.ry - tipR, tipR * 2, tipR * 2);

    // Нежный отсвет на кончике тёмной левой руки (тем сильнее, чем ближе светящаяся рука).
    const lGlowR = (28 + p * 46) * sc;
    const lGlowA = (0.06 + Math.pow(p, 1.5) * 0.34 + flare * 0.45);
    const gLeft = g.createRadialGradient(lay.lx, lay.ly, 0, lay.lx, lay.ly, lGlowR);
    gLeft.addColorStop(0, `rgba(215,245,255,${clamp(lGlowA)})`);
    gLeft.addColorStop(0.45, `rgba(105,185,255,${clamp(lGlowA * 0.45)})`);
    gLeft.addColorStop(1, 'rgba(60,130,230,0)');
    g.fillStyle = gLeft;
    g.fillRect(lay.lx - lGlowR, lay.ly - lGlowR, lGlowR * 2, lGlowR * 2);

    // Мягкий мостик света / галяция между пальцами по мере сближения (без жёсткой «молнии»).
    const bridgeK = clamp((p - 0.45) / 0.55) + flare;
    if (bridgeK > 0.01) {
      const br = (36 + bridgeK * 95) * sc;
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

  function drawLoaderScene(p, time, flare) {
    const lay = handLayout(p, time);
    drawDreamGlow(lay, p, time, flare);
    drawHandImage(HANDS.left, false, lay.lx, lay.ly, lay.lRot, lay.imgScale, 1, flare);
    drawHandImage(HANDS.right, true, lay.rx, lay.ry, lay.rRot, lay.imgScale, 1, flare);
    drawDreamDust(time, 1);
    drawFilmGrain(time, 1);
  }

  // ---------- Вспышка пробуждения в 100% ----------
  const FLASH_AT = 0.18;
  const burstRand = rng(20261206);
  const SPARKS = Array.from({ length: Math.round(70 * DENSITY) }, () => ({
    a: burstRand() * Math.PI * 2,
    v: 180 + burstRand() * 1150,
    life: 0.55 + burstRand() * 0.75,
    s: 1.0 + burstRand() * 2.2,
    c: mixStops([[245, 253, 255], [160, 225, 255], [135, 175, 255]], burstRand()),
  }));
  const DRAG = 2.1;
  const travel = (v, t, k = DRAG) => v * (1 - Math.exp(-k * t)) / k;

  function drawBurst(b, time) {
    const scale = R / 150;
    const lay = handLayout(1, time);
    const mx = (lay.lx + lay.rx) * 0.5;
    const my = (lay.ly + lay.ry) * 0.5;

    if (b < FLASH_AT) {
      const k = easeOut3(b / FLASH_AT);
      drawLoaderScene(1, time, k);
      return;
    }

    const t = b - FLASH_AT;
    const fadeHands = Math.exp(-t * 5.2);
    if (fadeHands > 0.01) {
      drawHandImage(HANDS.left, false, lay.lx, lay.ly, lay.lRot, lay.imgScale * (1 + t * 0.05), fadeHands, 1);
      drawHandImage(HANDS.right, true, lay.rx, lay.ry, lay.rRot, lay.imgScale * (1 + t * 0.05), fadeHands, 1);
    }

    g.save();
    g.globalCompositeOperation = 'lighter';

    // Мягкий плёночный пересвет — белый свет пробуждения заливает кадр и плавно тает.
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

    drawFilmGrain(time, Math.exp(-t * 4.5));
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

  // ---------- Прогресс загрузки: всегда плавный ----------
  const MIN = 2.0, SOFT = (s) => 0.9 * (1 - Math.exp(-s / 1.3));
  let readyAt = null, shown = 0, startFinal = null;
  function target(s) {
    if (readyAt === null || s < Math.max(readyAt, MIN)) return SOFT(s);
    if (startFinal === null) startFinal = { s, from: SOFT(s) };
    const k = easeOut3((s - startFinal.s) / 0.75);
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
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const elapsed = (now - t0) / 1000;
    g.clearRect(0, 0, W, H);
    if (phase === 'load') {
      shown += (target(elapsed) - shown) * (1 - Math.exp(-dt * 6.5));
      if (target(elapsed) >= 1 && shown > 0.996) shown = 1;
      setNumber(shown);
      drawLoaderScene(shown, elapsed, 0);
      if (shown >= 1) startBurst(now);
    } else if (phase === 'burst') {
      const b = (now - burstStart) / 1000;
      if (!introSent && b >= FLASH_AT) {
        introSent = true;
        loader.classList.add('is-clear');
        window.__startIntro ? window.__startIntro() : noGLReveal();
      }
      drawBurst(b, elapsed);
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
  renderFrozen = () => {
    g.clearRect(0, 0, W, H);
    if (DBG.loader !== null) {
      setNumber(DBG.loader);
      drawLoaderScene(DBG.loader, 2.4, 0);
    } else if (DBG.burst !== null) {
      setNumber(1);
      loader.classList.add('is-burst');
      if (DBG.burst >= FLASH_AT) loader.classList.add('is-clear');
      drawBurst(DBG.burst, 2.4);
    } else {
      loader.classList.add('is-burst', 'is-clear', 'is-gone');
    }
  };
  renderFrozen();
})();
